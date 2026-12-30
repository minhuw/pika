use std::collections::BTreeSet;

use pika_core::catalog;
use pika_core::memory_search::{
    ARCHIVAL, BOT_SCOPE_KIND, CATEGORIES, MemoryNote, MemoryScope, MemorySearchQuery, MemorySource,
    PINNED, PROJECT_SCOPE_KIND, ROOM_SCOPE_KIND, TIERS, USER_SCOPE_KEY,
    load_memory_search_inputs_for_scopes, normalize_repository, project_scope_from_key,
    resolve_target_scope, search_memory_notes_in_scopes, search_memory_with_extra,
};
use pika_core::redact::{scrub_cut_text, scrub_text};
use pika_core::traits::{Clock, IdGen, Meta, MetaRead, MetaReadExt, MetaTx, RowCursor, SqlRow, SqlVal};
use pika_core::util::{self, format_iso_ms};
use pika_core::{decode_sql_row, sql_params};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Value, json};

use crate::api_error::ApiError;
use crate::ws_hub::{RoomMemberError, check_room_member_tx, member_rooms_tx};

pub const LIMIT_LINES: usize = 200;
pub const MAX_ARCHIVAL_NOTES_PER_SCOPE: usize = 500;
pub use pika_core::memory_search::{
    PROJECT_LIMIT_BYTES as PROJECT_MEMORY_LIMIT_BYTES, ROOM_LIMIT_BYTES as ROOM_MEMORY_LIMIT_BYTES,
    USER_LIMIT_BYTES as USER_MEMORY_LIMIT_BYTES,
};
const MAX_TITLE: usize = 120;
const MAX_HOOK: usize = 150;
const MAX_BODY: usize = 8192;
pub const MAX_MEMORY_TITLE_CHARS: usize = MAX_TITLE;
pub const MAX_MEMORY_HOOK_CHARS: usize = MAX_HOOK;
pub const MAX_MEMORY_BODY_BYTES: usize = MAX_BODY;
const MAX_REASON: usize = 500;
const MAX_SESSION_ID: usize = 256;
const MAX_USED: usize = 50;

pub const LEASE_TTL_MS: i64 = 15 * 60_000;
pub const AUTO_COOLDOWN_MS: i64 = 4 * 3_600_000;
pub const AUTO_DAILY_LIMIT: i64 = 3;
pub const DREAM_SESSION_LIMIT: usize = 20;
pub const MAX_CHANGES: usize = 50;
pub const MAX_SOURCES: usize = 20;
const MAX_SUMMARY: usize = 1000;
const DAY_MS: i64 = 86_400_000;

const AGENT: &str = "agent";
const DREAM: &str = "dream";
const OWNER: &str = "owner";
const OUTCOMES: [&str; 3] = ["completed", "aborted", "failed"];

fn iso<S: Serializer>(ms: &i64, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(&format_iso_ms(*ms))
}

fn iso_opt<S: Serializer>(ms: &Option<i64>, s: S) -> Result<S::Ok, S::Error> {
    match ms {
        Some(ms) => iso(ms, s),
        None => s.serialize_none(),
    }
}

#[derive(Debug, Clone)]
pub struct MemoryError {
    pub status: u16,
    pub error: ApiError,
}

impl std::fmt::Display for MemoryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "memory error {}", self.status)
    }
}

impl std::error::Error for MemoryError {}

impl MemoryError {
    fn from_api(error: ApiError) -> Self {
        let status = error.status;
        Self { status, error }
    }

    fn from_tx(err: anyhow::Error) -> Self {
        err.downcast::<Self>().unwrap_or_else(Self::from_err)
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::from_api(ApiError::new(400, "bad_request").with_message(message))
    }

    pub fn not_found() -> Self {
        Self::from_api(ApiError::new(404, "not_found"))
    }

    pub fn revision_conflict(note: &MemoryNote) -> Self {
        Self::from_api(ApiError::new(409, "revision_conflict").with_details(json!({ "note": note })))
    }

    pub fn dream_revision_conflict(note: &MemoryNote, change: usize) -> Self {
        Self::from_api(
            ApiError::new(409, "revision_conflict")
                .with_details(json!({ "note": note, "change": change })),
        )
    }

    pub fn memory_full(full: &Overfull) -> Self {
        let mut details = json!({
            "budget": "per_scope",
            "indexBytes": full.bytes,
            "indexLines": full.lines,
            "limitBytes": full.scope.limit_bytes(),
            "limitLines": LIMIT_LINES,
            "scope": full.scope,
        });
        match full.scope.kind.as_str() {
            USER_SCOPE_KEY => details["project"] = Value::Null,
            ROOM_SCOPE_KIND => {}
            _ => details["project"] = json!(full.scope),
        }
        Self::from_api(ApiError::new(422, "memory_full").with_details(details))
    }

    pub fn dream_busy(expires_at: i64) -> Self {
        Self::from_api(
            ApiError::new(409, "dream_busy")
                .with_details(json!({ "expiresAt": format_iso_ms(expires_at) })),
        )
    }

    pub fn dream_not_due(reason: &'static str, retry_at: Option<i64>) -> Self {
        Self::from_api(ApiError::new(409, "dream_not_due").with_details(json!({
            "reason": reason,
            "retryAt": retry_at.map(format_iso_ms),
        })))
    }

    pub fn lease_lost() -> Self {
        Self::from_api(ApiError::new(409, "lease_lost"))
    }

    pub fn already_reverted() -> Self {
        Self::from_api(ApiError::new(409, "already_reverted"))
    }

    pub fn revert_conflict(notes: Vec<String>) -> Self {
        Self::from_api(ApiError::new(409, "revert_conflict").with_details(json!({ "notes": notes })))
    }

    pub fn from_err(err: anyhow::Error) -> Self {
        Self::from_api(ApiError::new(500, "internal_error").with_message(err.to_string()))
    }
}

#[derive(Debug, Clone)]
pub struct Overfull {
    pub bytes: usize,
    pub lines: usize,
    pub scope: MemoryScope,
}

fn to_json_value<T: Serialize>(val: &T) -> Result<Value, MemoryError> {
    serde_json::to_value(val).map_err(|e| MemoryError::from_err(e.into()))
}

fn scope_from_cursor(c: &mut RowCursor<'_>) -> anyhow::Result<MemoryScope> {
    Ok(MemoryScope {
        key: c.take()?,
        kind: c.take()?,
        label: c.take()?,
    })
}

fn map_core_err(e: pika_core::CoreError) -> MemoryError {
    match e {
        pika_core::CoreError::BadRequest(msg) => MemoryError::bad_request(msg),
        pika_core::CoreError::NotFound(_) => MemoryError::not_found(),
        other => MemoryError::from_err(anyhow::Error::new(other)),
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ViewMode {
    #[default]
    Full,
    Index,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct ArchivalCounts {
    pub user: usize,
    pub project: usize,
    pub room: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Index {
    pub index: String,
    pub index_bytes: usize,
    pub index_lines: usize,
}

impl Index {
    pub fn new(groups: &[(MemoryScope, Vec<MemoryNote>)]) -> Self {
        let index = render_index(groups);
        Self {
            index_bytes: index.len(),
            index_lines: index.lines().count(),
            index,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub scopes: Vec<MemoryScope>,
    pub notes: Vec<MemoryNote>,
    #[serde(flatten)]
    pub index: Index,
    pub tiers: bool,
    pub archival_count: usize,
    pub archival_counts: ArchivalCounts,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedNote {
    pub id: String,
    pub revision: i64,
    pub category: String,
    pub title: String,
    pub hook: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomView {
    pub scope: MemoryScope,
    #[serde(flatten)]
    pub index: Index,
    pub limit_bytes: usize,
    pub limit_lines: usize,
    pub archival_count: usize,
    pub notes: Vec<PinnedNote>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Written {
    pub note: MemoryNote,
    #[serde(flatten)]
    pub index: Index,
    pub scope_index_bytes: usize,
    pub scope_index_lines: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeSummary {
    #[serde(flatten)]
    pub scope: MemoryScope,
    pub note_count: i64,
    pub pinned_count: i64,
    pub archival_count: i64,
    pub index_bytes: usize,
    pub index_lines: usize,
    pub limit_bytes: usize,
    pub limit_lines: usize,
    #[serde(serialize_with = "iso_opt")]
    pub updated_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Revision {
    pub revision: i64,
    pub action: String,
    pub category: String,
    pub tier: String,
    pub title: String,
    pub hook: String,
    pub body: String,
    #[serde(serialize_with = "iso")]
    pub at: i64,
    pub device_id: Option<String>,
    pub session_id: Option<String>,
    pub reason: Option<String>,
    pub provenance: String,
    pub sources: Vec<MemorySource>,
    pub batch_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveNoteRequest {
    pub id: Option<String>,
    pub expected_revision: i64,
    #[serde(default)]
    pub scope_key: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub room: Option<String>,
    #[serde(default)]
    pub project_name: Option<String>,
    pub session_id: Option<String>,
    pub category: String,
    #[serde(default)]
    pub tier: Option<String>,
    pub title: String,
    pub hook: String,
    #[serde(default)]
    pub body: String,
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgetNoteRequest {
    pub expected_revision: i64,
    #[serde(default)]
    pub scope_key: Option<String>,
    #[serde(default)]
    pub project_name: Option<String>,
    pub session_id: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsedNotesRequest {
    pub ids: Vec<String>,
    #[serde(default)]
    pub scope_key: Option<String>,
    #[serde(default)]
    pub project_name: Option<String>,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Leased {
    pub id: String,
    pub from_seq: i64,
    pub to_seq: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Lease {
    pub id: String,
    pub scope: MemoryScope,
    pub mode: String,
    pub device_id: String,
    pub session_id: Option<String>,
    #[serde(serialize_with = "iso")]
    pub granted_at: i64,
    #[serde(serialize_with = "iso")]
    pub expires_at: i64,
    #[serde(serialize_with = "iso_opt")]
    pub released_at: Option<i64>,
    pub outcome: Option<String>,
    #[serde(skip)]
    pub sessions: Vec<Leased>,
}

impl Lease {
    fn live(&self, now: i64) -> bool {
        self.released_at.is_none() && self.expires_at > now
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DreamSession {
    pub id: String,
    pub title: Option<String>,
    pub project: Option<String>,
    pub from_seq: i64,
    pub to_seq: i64,
    #[serde(serialize_with = "iso")]
    pub last_at: i64,
}

#[derive(Debug, Serialize)]
pub struct Granted {
    pub lease: Lease,
    pub sessions: Vec<DreamSession>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchChange {
    pub note_id: String,
    pub revision: i64,
    pub action: String,
    pub title: String,
    pub created: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Batch {
    pub id: String,
    pub lease_id: String,
    pub scope: MemoryScope,
    pub mode: String,
    #[serde(serialize_with = "iso")]
    pub at: i64,
    pub device_id: String,
    pub session_id: Option<String>,
    pub dream_session_id: Option<String>,
    pub commit_id: Option<String>,
    pub summary: Option<String>,
    pub sessions: Vec<String>,
    pub changes: Vec<BatchChange>,
    #[serde(serialize_with = "iso_opt")]
    pub reverted_at: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct Committed {
    pub batch: Batch,
    #[serde(flatten)]
    pub index: Index,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DreamLeaseRequest {
    pub scope_key: String,
    #[serde(default)]
    pub project_name: Option<String>,
    pub session_id: Option<String>,
    pub mode: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DreamReleaseRequest {
    pub outcome: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DreamCommitRequest {
    pub commit_id: Option<String>,
    pub dream_session_id: Option<String>,
    pub summary: Option<String>,
    #[serde(default)]
    pub sessions: Vec<String>,
    #[serde(default)]
    pub changes: Vec<DreamChange>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum DreamChange {
    Save(DreamSaveChange),
    Forget(DreamForgetChange),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DreamSaveChange {
    pub id: Option<String>,
    pub expected_revision: i64,
    pub scope: String,
    pub category: String,
    #[serde(default)]
    pub tier: Option<String>,
    pub title: String,
    pub hook: String,
    #[serde(default)]
    pub body: String,
    pub reason: Option<String>,
    #[serde(default)]
    pub sources: Vec<MemorySource>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DreamForgetChange {
    pub id: String,
    pub expected_revision: i64,
    pub reason: Option<String>,
    #[serde(default)]
    pub sources: Vec<MemorySource>,
}

fn category_rank(category: &str) -> usize {
    CATEGORIES
        .iter()
        .position(|c| *c == category)
        .unwrap_or(CATEGORIES.len())
}

fn one_line(s: &str) -> String {
    s.replace(['\r', '\n'], " ")
}

pub fn render_index(groups: &[(MemoryScope, Vec<MemoryNote>)]) -> String {
    let mut scopes: Vec<&(MemoryScope, Vec<MemoryNote>)> = groups.iter().collect();
    scopes.sort_by_key(|(scope, _)| scope.kind != USER_SCOPE_KEY);
    let mut out = String::new();
    for (scope, notes) in scopes {
        let mut notes: Vec<&MemoryNote> = notes
            .iter()
            .filter(|n| n.deleted_at.is_none() && n.tier == PINNED)
            .collect();
        if notes.is_empty() {
            continue;
        }
        notes.sort_by(|a, b| {
            (category_rank(&a.category), &a.category, a.created_at, &a.id).cmp(&(
                category_rank(&b.category),
                &b.category,
                b.created_at,
                &b.id,
            ))
        });
        match scope.kind.as_str() {
            USER_SCOPE_KEY => out.push_str("# User memory\n"),
            BOT_SCOPE_KIND => out.push_str(&format!("# Bot memory: {}\n", one_line(&scope.label))),
            ROOM_SCOPE_KIND => out.push_str(&format!("# Room memory: {}\n", one_line(&scope.label))),
            _ => out.push_str(&format!("# Project memory: {}\n", one_line(&scope.label))),
        }
        let mut category = None;
        for note in notes {
            if category != Some(&note.category) {
                out.push_str(&format!("## {}\n", note.category));
                category = Some(&note.category);
            }
            out.push_str(&format!(
                "- {} \u{2014} {} [{}]\n",
                one_line(&note.title),
                one_line(&note.hook),
                note.id
            ));
        }
    }
    out
}

fn stored_scope(r: &dyn MetaRead, scope: MemoryScope) -> anyhow::Result<MemoryScope> {
    let resolved_key = if scope.kind == PROJECT_SCOPE_KIND && !scope.key.starts_with("project:") {
        let rebound = catalog::resolve_project_key_rebind(r, &scope.key)?;
        if let Some(proj_id) = catalog::resolve_legacy_physical_project_id(r, &rebound)? {
            let logical_key = format!("project:{proj_id}");
            let has_logical = r.exists(
                "SELECT 1 FROM memory_scopes WHERE key = ?1 LIMIT 1",
                sql_params!(logical_key.as_str()),
            )?;
            let has_physical = if has_logical {
                false
            } else {
                r.exists(
                    "SELECT 1 FROM memory_scopes WHERE key = ?1 LIMIT 1",
                    sql_params!(rebound.as_str()),
                )?
            };
            if has_physical { rebound } else { logical_key }
        } else {
            rebound
        }
    } else {
        scope.key.clone()
    };
    let existing_label = r.query_scalar::<String>(
        "SELECT label FROM memory_scopes WHERE key = ?1",
        sql_params!(&resolved_key),
    )?;
    let label = match existing_label {
        Some(l) => l,
        None if scope.kind == PROJECT_SCOPE_KIND => {
            if let Some(proj_id) = resolved_key.strip_prefix("project:") {
                r.query_scalar::<Option<String>>(
                    "SELECT name FROM projects WHERE id = ?1",
                    sql_params!(proj_id),
                )?
                .flatten()
                .filter(|n| !n.is_empty())
                .unwrap_or(scope.label)
            } else {
                scope.label
            }
        }
        None if scope.kind == BOT_SCOPE_KIND => {
            if let Some(bot_id) = resolved_key.strip_prefix("bot:") {
                r.query_scalar::<String>(
                    "SELECT slug FROM bots WHERE bot_id = ?1",
                    sql_params!(bot_id),
                )?
                .filter(|s| !s.is_empty())
                .unwrap_or(scope.label)
            } else {
                scope.label
            }
        }
        None => scope.label,
    };
    Ok(MemoryScope {
        key: resolved_key,
        label,
        ..scope
    })
}

fn request_scopes(
    r: &dyn MetaRead,
    project: Option<MemoryScope>,
) -> anyhow::Result<Vec<MemoryScope>> {
    let mut out = vec![stored_scope(r, MemoryScope::user())?];
    if let Some(p) = project {
        out.push(stored_scope(r, p)?);
    }
    Ok(out)
}

fn room_scopes(
    r: &dyn MetaRead,
    device_id: &str,
    session_id: Option<&str>,
    now_ms: i64,
) -> anyhow::Result<Vec<MemoryScope>> {
    let Some(sid) = session_id else {
        return Ok(Vec::new());
    };
    let rooms = member_rooms_tx(r, sid, device_id, now_ms)?.unwrap_or_default();
    rooms
        .into_iter()
        .map(|name| stored_scope(r, MemoryScope::room(&name)))
        .collect()
}

fn reached_scopes(
    r: &dyn MetaRead,
    device_id: &str,
    project: Option<MemoryScope>,
    session_id: Option<&str>,
    now_ms: i64,
) -> anyhow::Result<Vec<MemoryScope>> {
    let mut scopes = request_scopes(r, project)?;
    scopes.extend(room_scopes(r, device_id, session_id, now_ms)?);
    Ok(scopes)
}

fn resolve_agent_room_target(
    r: &dyn MetaRead,
    device_id: &str,
    session_id: Option<&str>,
    room: Option<&str>,
    now_ms: i64,
) -> anyhow::Result<MemoryScope> {
    let Some(session) = session_id else {
        return Err(MemoryError::bad_request("scope room needs sessionId").into());
    };
    let not_owner = || MemoryError::bad_request(format!("session {session} belongs to another device"));
    let Some(room) = room else {
        let rooms = match member_rooms_tx(r, session, device_id, now_ms)? {
            Ok(rooms) => rooms,
            Err(_) => return Err(not_owner().into()),
        };
        return match rooms.as_slice() {
            [] => Err(MemoryError::bad_request(format!(
                "session {session} is not a member of any room"
            ))
            .into()),
            [name] => Ok(MemoryScope::room(name)),
            _ => Err(MemoryError::bad_request(format!(
                "session {session} is in several rooms; name one of them in room: {}",
                rooms.join(", ")
            ))
            .into()),
        };
    };
    let Some(name) = util::room_name(room) else {
        return Err(
            MemoryError::bad_request("room must be 1 to 64 characters of [A-Za-z0-9._-]").into(),
        );
    };
    match check_room_member_tx(r, name, session, device_id, now_ms)? {
        Ok(()) => Ok(MemoryScope::room(name)),
        Err(RoomMemberError::UnknownRoom) => {
            Err(MemoryError::bad_request(format!("there is no room {name}")).into())
        }
        Err(RoomMemberError::NotMember) => Err(MemoryError::bad_request(format!(
            "session {session} is not a member of room {name}"
        ))
        .into()),
        Err(RoomMemberError::NotOwner) => Err(not_owner().into()),
    }
}

const NOTE_SELECT: &str = "SELECT n.id, n.category, n.title, n.hook, n.body, n.provenance, n.revision,
    n.created_at, n.updated_at, n.deleted_at, n.node_id, n.session_id, s.key, s.kind, s.label,
    n.sources, n.last_used_at, n.tier
    FROM memory_notes n JOIN memory_scopes s ON s.key = n.scope_key";

const INDEX_ORDER: &str = "ORDER BY CASE n.category WHEN 'user' THEN 0 WHEN 'feedback' THEN 1
    WHEN 'project' THEN 2 WHEN 'reference' THEN 3 ELSE 4 END, n.category, n.created_at, n.id";

fn note_from_row(r: &SqlRow) -> anyhow::Result<MemoryNote> {
    decode_sql_row!(r => MemoryNote {
        id,
        category,
        title,
        hook,
        body,
        provenance,
        revision,
        created_at,
        updated_at,
        deleted_at,
        device_id,
        session_id,
        scope: scope_from_cursor,
        sources: RowCursor::json_or_default,
        last_used_at,
        tier,
    })
}

fn get_note(r: &dyn MetaRead, id: &str) -> anyhow::Result<Option<MemoryNote>> {
    let sql = format!("{NOTE_SELECT} WHERE n.id = ?1");
    r.query_opt_map(&sql, sql_params!(id), note_from_row)
}

fn scope_notes(r: &dyn MetaRead, key: &str, pinned_only: bool) -> anyhow::Result<Vec<MemoryNote>> {
    let tier_cond = if pinned_only { " AND n.tier = 'pinned'" } else { "" };
    let sql = format!("{NOTE_SELECT} WHERE n.scope_key = ?1 AND n.deleted_at IS NULL{tier_cond} {INDEX_ORDER}");
    r.query_map(&sql, sql_params!(key), note_from_row)
}

fn live_notes(r: &dyn MetaRead, key: &str) -> anyhow::Result<Vec<MemoryNote>> {
    scope_notes(r, key, false)
}

fn pinned_notes(r: &dyn MetaRead, key: &str) -> anyhow::Result<Vec<MemoryNote>> {
    scope_notes(r, key, true)
}

fn archival_count(r: &dyn MetaRead, key: &str) -> anyhow::Result<usize> {
    let count = r.query_count(
        "SELECT COUNT(*) FROM memory_notes WHERE scope_key = ?1 AND deleted_at IS NULL AND tier = 'archival'",
        sql_params!(key),
    )?;
    Ok(count.max(0) as usize)
}

fn load_groups(
    r: &dyn MetaRead,
    scopes: Vec<MemoryScope>,
    pinned_only: bool,
) -> anyhow::Result<Vec<(MemoryScope, Vec<MemoryNote>)>> {
    scopes
        .into_iter()
        .map(|scope| {
            let notes = scope_notes(r, &scope.key, pinned_only)?;
            Ok((scope, notes))
        })
        .collect()
}

fn scrubbed(s: &str, trim: bool) -> String {
    let s = scrub_text(s);
    if trim {
        s.trim().to_owned()
    } else {
        s.into_owned()
    }
}

fn check_revision(expected: i64) -> Result<(), MemoryError> {
    if expected < 0 {
        return Err(MemoryError::bad_request(
            "expectedRevision must be a non-negative integer",
        ));
    }
    Ok(())
}

fn validate_reason(reason: Option<&str>) -> Result<Option<String>, MemoryError> {
    let reason = reason
        .map(|r| scrubbed(r, true))
        .filter(|r| !r.is_empty());
    if reason.as_ref().is_some_and(|r| r.chars().count() > MAX_REASON) {
        return Err(MemoryError::bad_request(format!(
            "reason must be at most {MAX_REASON} characters"
        )));
    }
    Ok(reason)
}

fn validate_session_id(id: Option<&str>) -> Result<Option<String>, MemoryError> {
    let id = id.filter(|id| !id.is_empty());
    if id.is_some_and(|id| id.len() > MAX_SESSION_ID || id.chars().any(char::is_control)) {
        return Err(MemoryError::bad_request(format!(
            "sessionId must be at most {MAX_SESSION_ID} bytes without control characters"
        )));
    }
    Ok(id.map(str::to_owned))
}

fn parse_tier(tier: Option<&str>) -> Result<Option<String>, MemoryError> {
    let Some(tier) = tier else {
        return Ok(None);
    };
    if !TIERS.contains(&tier) {
        return Err(MemoryError::bad_request(format!(
            "tier must be one of {}",
            TIERS.join(", ")
        )));
    }
    Ok(Some(tier.to_owned()))
}

struct Fields {
    category: String,
    tier: Option<String>,
    title: String,
    hook: String,
    body: String,
}

fn validate_fields(
    category: &str,
    tier: Option<&str>,
    title: &str,
    hook: &str,
    body: &str,
) -> Result<Fields, MemoryError> {
    if !CATEGORIES.contains(&category) {
        return Err(MemoryError::bad_request(format!(
            "category must be one of {}",
            CATEGORIES.join(", ")
        )));
    }
    let tier = parse_tier(tier)?;
    let title = scrubbed(title, true);
    if title.is_empty() || title.chars().count() > MAX_TITLE {
        return Err(MemoryError::bad_request(format!(
            "title must be 1 to {MAX_TITLE} characters"
        )));
    }
    let hook = scrubbed(hook, true);
    if hook.is_empty() || hook.chars().count() > MAX_HOOK || hook.contains(['\n', '\r']) {
        return Err(MemoryError::bad_request(format!(
            "hook must be one line of 1 to {MAX_HOOK} characters"
        )));
    }
    let body = scrubbed(body, false);
    if body.len() > MAX_BODY {
        return Err(MemoryError::bad_request(format!(
            "body must be at most {MAX_BODY} bytes"
        )));
    }
    Ok(Fields {
        category: category.to_owned(),
        tier,
        title,
        hook,
        body,
    })
}

fn unique_hex_id(
    tx: &dyn MetaRead,
    id_gen: &dyn IdGen,
    table: &str,
    byte_offset: usize,
) -> anyhow::Result<String> {
    let sql = format!("SELECT 1 FROM {table} WHERE id = ?1");
    loop {
        let bytes = id_gen.random_u128().to_be_bytes();
        let id = hex::encode(&bytes[byte_offset..16]);
        if !tx.exists(&sql, sql_params!(&id))? {
            return Ok(id);
        }
    }
}

fn new_note_id(tx: &dyn MetaRead, id_gen: &dyn IdGen) -> anyhow::Result<String> {
    unique_hex_id(tx, id_gen, "memory_notes", 10)
}

fn new_dream_id(tx: &dyn MetaRead, id_gen: &dyn IdGen, table: &str) -> anyhow::Result<String> {
    unique_hex_id(tx, id_gen, table, 8)
}

struct Author<'a> {
    device: Option<&'a str>,
    session_id: Option<String>,
    provenance: &'a str,
    sources: Vec<MemorySource>,
    batch_id: Option<&'a str>,
    reason: Option<String>,
    now: i64,
}

fn record_note(
    tx: &mut dyn MetaTx,
    note: &MemoryNote,
    action: &str,
    author: &Author<'_>,
) -> anyhow::Result<()> {
    tx.execute(
        "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)
         ON CONFLICT (key) DO UPDATE SET updated_at = excluded.updated_at",
        sql_params!(&note.scope.key, &note.scope.kind, &note.scope.label, note.updated_at),
    )?;
    let sources_json = serde_json::to_string(&note.sources)?;
    tx.execute(
        "INSERT OR REPLACE INTO memory_notes
         (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, deleted_at, node_id, session_id, sources, last_used_at, tier)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
        sql_params!(
            &note.id,
            &note.scope.key,
            &note.category,
            &note.title,
            &note.hook,
            &note.body,
            &note.provenance,
            note.revision,
            note.created_at,
            note.updated_at,
            note.deleted_at,
            note.device_id.as_deref(),
            note.session_id.as_deref(),
            &sources_json,
            note.last_used_at,
            &note.tier,
        ),
    )?;
    tx.execute(
        "INSERT INTO memory_revisions
         (note_id, revision, action, category, title, hook, body, at, node_id, session_id, reason, provenance, sources, batch_id, tier)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
        sql_params!(
            &note.id,
            note.revision,
            action,
            &note.category,
            &note.title,
            &note.hook,
            &note.body,
            note.updated_at,
            note.device_id.as_deref(),
            note.session_id.as_deref(),
            author.reason.as_deref(),
            &note.provenance,
            &sources_json,
            author.batch_id,
            &note.tier,
        ),
    )?;
    Ok(())
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Size {
    bytes: usize,
    lines: usize,
}

impl Size {
    fn overgrown(self, before: Size, limit_bytes: usize) -> bool {
        (self.bytes > limit_bytes && self.bytes > before.bytes)
            || (self.lines > LIMIT_LINES && self.lines > before.lines)
    }
}

fn scope_part_size(r: &dyn MetaRead, scope: &MemoryScope) -> anyhow::Result<Size> {
    let text = render_index(&[(scope.clone(), pinned_notes(r, &scope.key)?)]);
    Ok(Size {
        bytes: text.len(),
        lines: text.lines().count(),
    })
}

struct Measured {
    scope: MemoryScope,
    size: Size,
    archival: usize,
}

struct Budget(Vec<Measured>);

impl Budget {
    fn measure(r: &dyn MetaRead, scopes: Vec<MemoryScope>) -> anyhow::Result<Self> {
        scopes
            .into_iter()
            .map(|scope| {
                let size = scope_part_size(r, &scope)?;
                let archival = archival_count(r, &scope.key)?;
                Ok(Measured {
                    scope,
                    size,
                    archival,
                })
            })
            .collect::<anyhow::Result<Vec<_>>>()
            .map(Self)
    }

    fn check(&self, r: &dyn MetaRead) -> anyhow::Result<()> {
        for Measured {
            scope,
            size: before,
            ..
        } in &self.0
        {
            let now_sz = scope_part_size(r, scope)?;
            if now_sz.overgrown(*before, scope.limit_bytes()) {
                return Err(MemoryError::memory_full(&Overfull {
                    bytes: now_sz.bytes,
                    lines: now_sz.lines,
                    scope: scope.clone(),
                })
                .into());
            }
        }
        for Measured {
            scope,
            archival: before_archival,
            ..
        } in &self.0
        {
            let cur = archival_count(r, &scope.key)?;
            if cur > MAX_ARCHIVAL_NOTES_PER_SCOPE && cur > *before_archival {
                return Err(MemoryError::bad_request(format!(
                    "archival limit reached ({MAX_ARCHIVAL_NOTES_PER_SCOPE} notes per scope); forget obsolete archival notes first"
                ))
                .into());
            }
        }
        Ok(())
    }
}

fn written_response(
    tx: &dyn MetaRead,
    note: MemoryNote,
    project: Option<MemoryScope>,
) -> anyhow::Result<Written> {
    let scopes = if note.scope.kind == ROOM_SCOPE_KIND || note.scope.kind == BOT_SCOPE_KIND {
        vec![note.scope.clone()]
    } else {
        request_scopes(tx, project)?
    };
    let groups = load_groups(tx, scopes, true)?;
    let index = Index::new(&groups);
    let scope_size = groups
        .iter()
        .find(|(s, _)| s.key == note.scope.key)
        .map(|group| {
            let text = render_index(std::slice::from_ref(group));
            Size {
                bytes: text.len(),
                lines: text.lines().count(),
            }
        })
        .unwrap_or_default();
    Ok(Written {
        note,
        index,
        scope_index_bytes: scope_size.bytes,
        scope_index_lines: scope_size.lines,
    })
}

#[allow(clippy::too_many_arguments)]
fn put_note(
    tx: &mut dyn MetaTx,
    id_gen: &dyn IdGen,
    target: MemoryScope,
    id: Option<&str>,
    expected: i64,
    fields: Fields,
    author: &Author<'_>,
) -> anyhow::Result<MemoryNote> {
    let note = match id {
        Some(id) => {
            let Some(current) = get_note(tx, id)?
                .filter(|n| n.deleted_at.is_none() && n.scope.key == target.key)
            else {
                return Err(MemoryError::not_found().into());
            };
            if current.revision != expected {
                return Err(MemoryError::revision_conflict(&current).into());
            }
            let tier = fields.tier.unwrap_or_else(|| current.tier.clone());
            MemoryNote {
                category: fields.category,
                tier,
                title: fields.title,
                hook: fields.hook,
                body: fields.body,
                provenance: author.provenance.to_owned(),
                sources: author.sources.clone(),
                revision: current.revision + 1,
                updated_at: author.now,
                device_id: author.device.map(str::to_owned),
                session_id: author.session_id.clone(),
                ..current
            }
        }
        None => {
            if expected != 0 {
                return Err(MemoryError::bad_request("a new note needs expectedRevision 0").into());
            }
            MemoryNote {
                id: new_note_id(tx, id_gen)?,
                scope: target,
                category: fields.category,
                tier: fields.tier.unwrap_or_else(|| PINNED.to_owned()),
                title: fields.title,
                hook: fields.hook,
                body: fields.body,
                provenance: author.provenance.to_owned(),
                sources: author.sources.clone(),
                revision: 1,
                created_at: author.now,
                updated_at: author.now,
                deleted_at: None,
                device_id: author.device.map(str::to_owned),
                session_id: author.session_id.clone(),
                last_used_at: None,
            }
        }
    };
    record_note(tx, &note, "save", author)?;
    Ok(note)
}

fn remove_note(
    tx: &mut dyn MetaTx,
    id: &str,
    expected: i64,
    scopes: &[MemoryScope],
    author: &Author<'_>,
) -> anyhow::Result<MemoryNote> {
    let Some(current) = get_note(tx, id)?
        .filter(|n| n.deleted_at.is_none())
        .filter(|n| scopes.iter().any(|s| s.key == n.scope.key))
    else {
        return Err(MemoryError::not_found().into());
    };
    if current.revision != expected {
        return Err(MemoryError::revision_conflict(&current).into());
    }
    let note = MemoryNote {
        provenance: author.provenance.to_owned(),
        sources: author.sources.clone(),
        revision: current.revision + 1,
        updated_at: author.now,
        deleted_at: Some(author.now),
        device_id: author.device.map(str::to_owned),
        session_id: author.session_id.clone(),
        ..current
    };
    record_note(tx, &note, "forget", author)?;
    Ok(note)
}

// =========================================================================
// Public handlers (Agent + Owner)
// =========================================================================

#[allow(clippy::too_many_arguments)]
pub fn handle_view_memory<M: Meta>(
    meta: &M,
    device_id: &str,
    now_ms: i64,
    scope_key: Option<&str>,
    project_name: Option<&str>,
    session_id: Option<&str>,
    mode: ViewMode,
) -> Result<Value, MemoryError> {
    let project_opt = project_scope_from_key(scope_key, project_name).map_err(map_core_err)?;
    let session = validate_session_id(session_id)?;
    let view = meta
        .read(|r| {
            let mut scopes = request_scopes(r, project_opt)?;
            let rooms = room_scopes(r, device_id, session.as_deref(), now_ms)?;
            let (notes, index) = match mode {
                ViewMode::Full => {
                    let mut groups = load_groups(r, scopes.clone(), false)?;
                    let index = Index::new(&groups);
                    groups.extend(load_groups(r, rooms.clone(), false)?);
                    (groups.into_iter().flat_map(|(_, notes)| notes).collect(), index)
                }
                ViewMode::Index => (Vec::new(), Index::new(&load_groups(r, scopes.clone(), true)?)),
            };
            scopes.extend(rooms);
            let mut archival_counts = ArchivalCounts::default();
            for scope in &scopes {
                let count = archival_count(r, &scope.key)?;
                match scope.kind.as_str() {
                    USER_SCOPE_KEY => archival_counts.user = count,
                    ROOM_SCOPE_KIND => archival_counts.room += count,
                    _ => archival_counts.project = count,
                }
            }
            let archival_count =
                archival_counts.user + archival_counts.project + archival_counts.room;
            Ok(View {
                scopes,
                notes,
                index,
                tiers: true,
                archival_count,
                archival_counts,
            })
        })
        .map_err(MemoryError::from_err)?;
    to_json_value(&view)
}

pub fn handle_rooms_memory<M: Meta>(
    meta: &M,
    device_id: &str,
    now_ms: i64,
    session_id: Option<&str>,
) -> Result<Value, MemoryError> {
    let session = validate_session_id(session_id)?
        .ok_or_else(|| MemoryError::bad_request("sessionId is required"))?;
    let rooms = meta
        .read(|r| {
            let room_list = room_scopes(r, device_id, Some(&session), now_ms)?;
            let groups = load_groups(r, room_list, true)?;
            let mut out = Vec::with_capacity(groups.len());
            for group in groups {
                let index = Index::new(std::slice::from_ref(&group));
                let (scope, notes) = group;
                out.push(RoomView {
                    limit_bytes: scope.limit_bytes(),
                    limit_lines: LIMIT_LINES,
                    archival_count: archival_count(r, &scope.key)?,
                    notes: notes
                        .into_iter()
                        .map(|n| PinnedNote {
                            id: n.id,
                            revision: n.revision,
                            category: n.category,
                            title: n.title,
                            hook: n.hook,
                        })
                        .collect(),
                    scope,
                    index,
                });
            }
            Ok(out)
        })
        .map_err(MemoryError::from_err)?;
    Ok(json!({ "rooms": rooms }))
}

#[allow(clippy::too_many_arguments)]
pub fn handle_search_memory<M: Meta>(
    meta: &M,
    device_id: &str,
    now_ms: i64,
    query_str: &str,
    scope_key: Option<&str>,
    project_name: Option<&str>,
    session_id: Option<&str>,
    scope: Option<&str>,
    category: Option<&str>,
    tier: Option<&str>,
    limit: Option<usize>,
) -> Result<Value, MemoryError> {
    let session = validate_session_id(session_id)?;
    let q = MemorySearchQuery {
        q: query_str,
        scope_key,
        project_name,
        scope,
        category,
        tier,
        limit,
    };
    let res = meta
        .read(|r| {
            let extra = room_scopes(r, device_id, session.as_deref(), now_ms)?;
            Ok(search_memory_with_extra(r, &q, &extra))
        })
        .map_err(MemoryError::from_err)?
        .map_err(map_core_err)?;
    to_json_value(&res)
}

#[allow(clippy::too_many_arguments)]
pub fn handle_search_memory_in_scopes<M: Meta>(
    meta: &M,
    authorized_scopes: &[MemoryScope],
    query_str: &str,
    scope: Option<&str>,
    category: Option<&str>,
    tier: Option<&str>,
    limit: Option<usize>,
) -> Result<Value, MemoryError> {
    let q = MemorySearchQuery {
        q: query_str,
        scope_key: None,
        project_name: None,
        scope,
        category,
        tier,
        limit,
    };
    let res = meta
        .read(|r| Ok(search_memory_notes_in_scopes(r, authorized_scopes, &q)))
        .map_err(MemoryError::from_err)?
        .map_err(map_core_err)?;
    to_json_value(&res)
}

pub fn handle_save_note<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    device_id: &str,
    provenance: &str,
    req: SaveNoteRequest,
) -> Result<Value, MemoryError> {
    check_revision(req.expected_revision)?;
    let fields = validate_fields(
        &req.category,
        req.tier.as_deref(),
        &req.title,
        &req.hook,
        &req.body,
    )?;
    let reason = validate_reason(req.reason.as_deref())?;
    let session_id = validate_session_id(req.session_id.as_deref())?;

    let req_scope = req.scope.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let req_scope_key = req
        .scope_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let req_room = req.room.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let is_room = req_scope == Some(ROOM_SCOPE_KIND)
        || req_scope_key == Some(ROOM_SCOPE_KIND)
        || req_scope_key.is_some_and(|k| k.starts_with("room:"));

    if req_room.is_some() && !is_room {
        return Err(MemoryError::bad_request("only scope room takes room"));
    }

    let (non_room_target, room_arg) = if is_room {
        if req_scope.is_some_and(|s| s != ROOM_SCOPE_KIND) {
            return Err(MemoryError::bad_request(
                "scope must be user, project, or room",
            ));
        }
        let key_room = match req_scope_key.and_then(|k| k.strip_prefix("room:")) {
            Some("") => return Err(MemoryError::bad_request("invalid scopeKey")),
            other => other,
        };
        if let (Some(kr), Some(rr)) = (key_room, req_room)
            && util::normalize_room_name(kr) != util::normalize_room_name(rr)
        {
            return Err(MemoryError::bad_request("room and scopeKey disagree"));
        }
        (None, req_room.or(key_room).map(str::to_owned))
    } else {
        if req_scope.is_some_and(|s| {
            s != USER_SCOPE_KEY && s != PROJECT_SCOPE_KIND && s != BOT_SCOPE_KIND
        }) {
            return Err(MemoryError::bad_request(
                "scope must be user, project, bot, or room",
            ));
        }
        let target_raw = if req_scope == Some(USER_SCOPE_KEY) && req_scope_key.is_none() {
            let _ = project_scope_from_key(None, req.project_name.as_deref())
                .map_err(map_core_err)?;
            MemoryScope::user()
        } else {
            let sk = req_scope_key
                .ok_or_else(|| MemoryError::bad_request("scopeKey is required"))?;
            resolve_target_scope(sk, req.project_name.as_deref()).map_err(map_core_err)?
        };
        (Some(target_raw), None)
    };

    let now = clock.now_ms();
    let written = meta
        .tx(|tx| {
            let (target_raw, project_opt) = match non_room_target {
                Some(t) => {
                    let proj = (t.kind != USER_SCOPE_KEY).then(|| t.clone());
                    (t, proj)
                }
                None => {
                    let target_room = if provenance == OWNER {
                        let raw = room_arg.as_deref().ok_or_else(|| {
                            anyhow::Error::from(MemoryError::bad_request("room is required"))
                        })?;
                        let name = util::room_name(raw).ok_or_else(|| {
                            anyhow::Error::from(MemoryError::bad_request(
                                "room must be 1 to 64 characters of [A-Za-z0-9._-]",
                            ))
                        })?;
                        MemoryScope::room(name)
                    } else {
                        resolve_agent_room_target(
                            tx,
                            device_id,
                            session_id.as_deref(),
                            room_arg.as_deref(),
                            now,
                        )?
                    };
                    (target_room, None)
                }
            };
            let project = project_opt.map(|p| stored_scope(tx, p)).transpose()?;
            let target = stored_scope(tx, target_raw)?;
            let budget = Budget::measure(tx, vec![target.clone()])?;
            let author = Author {
                device: Some(device_id),
                session_id,
                provenance,
                sources: Vec::new(),
                batch_id: None,
                reason,
                now,
            };
            let note = put_note(
                tx,
                id_gen,
                target,
                req.id.as_deref(),
                req.expected_revision,
                fields,
                &author,
            )?;
            budget.check(tx)?;
            written_response(tx, note, project)
        })
        .map_err(MemoryError::from_tx)?;
    to_json_value(&written)
}

pub fn handle_forget_note<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    device_id: &str,
    id: &str,
    req: ForgetNoteRequest,
) -> Result<Value, MemoryError> {
    check_revision(req.expected_revision)?;
    let reason = validate_reason(req.reason.as_deref())?;
    let session_id = validate_session_id(req.session_id.as_deref())?;
    let project_opt =
        project_scope_from_key(req.scope_key.as_deref(), req.project_name.as_deref())
            .map_err(map_core_err)?;

    let now = clock.now_ms();
    let written = meta
        .tx(|tx| {
            let project = project_opt.map(|p| stored_scope(tx, p)).transpose()?;
            let scopes =
                reached_scopes(tx, device_id, project.clone(), session_id.as_deref(), now)?;
            let author = Author {
                device: Some(device_id),
                session_id,
                provenance: AGENT,
                sources: Vec::new(),
                batch_id: None,
                reason,
                now,
            };
            let note = remove_note(tx, id, req.expected_revision, &scopes, &author)?;
            written_response(tx, note, project)
        })
        .map_err(MemoryError::from_tx)?;
    to_json_value(&written)
}

/// Renders pinned notes (title, hook, id, and scrubbed body) for exactly `scopes`, capped at
/// 16 KiB with note bodies truncated on a char boundary (`RFC-014` pinned auto-inject).
pub fn render_pinned_memory_in_scopes(
    r: &dyn MetaRead,
    scopes: &[MemoryScope],
) -> anyhow::Result<String> {
    const CAP: usize = 16 * 1024;
    let mut out = String::new();
    for raw_scope in scopes {
        if out.len() >= CAP {
            break;
        }
        let scope = stored_scope(r, raw_scope.clone())?;
        let mut notes: Vec<MemoryNote> = pinned_notes(r, &scope.key)?;
        if notes.is_empty() {
            continue;
        }
        notes.sort_by(|a, b| {
            (category_rank(&a.category), &a.category, a.created_at, &a.id).cmp(&(
                category_rank(&b.category),
                &b.category,
                b.created_at,
                &b.id,
            ))
        });
        let heading = match scope.kind.as_str() {
            USER_SCOPE_KEY => "# User memory\n".to_owned(),
            BOT_SCOPE_KIND => format!("# Bot memory: {}\n", one_line(&scope.label)),
            ROOM_SCOPE_KIND => format!("# Room memory: {}\n", one_line(&scope.label)),
            _ => format!("# Project memory: {}\n", one_line(&scope.label)),
        };
        if out.len() + heading.len() > CAP {
            break;
        }
        out.push_str(&heading);
        let mut category: Option<String> = None;
        for note in &notes {
            if out.len() >= CAP {
                break;
            }
            if category.as_deref() != Some(note.category.as_str()) {
                out.push_str(&format!("## {}\n", scrubbed(&note.category, true)));
                category = Some(note.category.clone());
            }
            let header = format!(
                "- {} \u{2014} {} [{}]\n",
                scrubbed(&note.title, true),
                scrubbed(&note.hook, true),
                note.id
            );
            if out.len() + header.len() > CAP {
                break;
            }
            out.push_str(&header);
            let body = scrubbed(&note.body, false);
            let remaining = CAP.saturating_sub(out.len());
            if body.len() <= remaining {
                out.push_str(&body);
                if !body.is_empty() && !body.ends_with('\n') {
                    out.push('\n');
                }
            } else {
                let cut = util::cut_bytes(&body, remaining.saturating_sub(1).max(1));
                out.push_str(cut);
                break;
            }
        }
    }
    Ok(out)
}

/// Like [`handle_view_memory`] but restricted to exactly the caller-authorized `scopes`
/// (`RFC-014` node-turn verify: never widening to user/room scopes).
pub fn handle_view_memory_in_scopes<M: Meta>(
    meta: &M,
    scopes: &[MemoryScope],
    mode: ViewMode,
) -> Result<Value, MemoryError> {
    let view = meta
        .read(|r| {
            let mut stored: Vec<MemoryScope> = Vec::with_capacity(scopes.len());
            for s in scopes {
                stored.push(stored_scope(r, s.clone())?);
            }
            let (notes, index) = match mode {
                ViewMode::Full => {
                    let full = load_groups(r, stored.clone(), false)?;
                    let idx = Index::new(&load_groups(r, stored.clone(), true)?);
                    (
                        full.into_iter().flat_map(|(_, notes)| notes).collect(),
                        idx,
                    )
                }
                ViewMode::Index => (Vec::new(), Index::new(&load_groups(r, stored.clone(), true)?)),
            };
            let mut archival_counts = ArchivalCounts::default();
            for scope in &stored {
                let count = archival_count(r, &scope.key)?;
                match scope.kind.as_str() {
                    USER_SCOPE_KEY => archival_counts.user = count,
                    ROOM_SCOPE_KIND => archival_counts.room += count,
                    BOT_SCOPE_KIND => archival_counts.project += count,
                    _ => archival_counts.project = count,
                }
            }
            let archival_total =
                archival_counts.user + archival_counts.project + archival_counts.room;
            Ok(View {
                scopes: stored,
                notes,
                index,
                tiers: true,
                archival_count: archival_total,
                archival_counts,
            })
        })
        .map_err(MemoryError::from_err)?;
    to_json_value(&view)
}

/// Forgets a note strictly within the caller-authorized `scopes` (`RFC-014` node-turn verify).
#[allow(clippy::too_many_arguments)]
pub fn handle_forget_note_in_scope<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    device_id: &str,
    id: &str,
    scopes: &[MemoryScope],
    expected_revision: i64,
    reason: Option<String>,
    session_id: Option<String>,
) -> Result<Value, MemoryError> {
    check_revision(expected_revision)?;
    let reason = validate_reason(reason.as_deref())?;
    let session_id = validate_session_id(session_id.as_deref())?;
    let now = clock.now_ms();
    let written = meta
        .tx(|tx| {
            let mut stored: Vec<MemoryScope> = Vec::with_capacity(scopes.len());
            for s in scopes {
                stored.push(stored_scope(tx, s.clone())?);
            }
            let author = Author {
                device: Some(device_id),
                session_id,
                provenance: AGENT,
                sources: Vec::new(),
                batch_id: None,
                reason,
                now,
            };
            let note = remove_note(tx, id, expected_revision, &stored, &author)?;
            let project = (note.scope.kind == PROJECT_SCOPE_KIND)
                .then(|| note.scope.clone());
            written_response(tx, note, project)
        })
        .map_err(MemoryError::from_tx)?;
    to_json_value(&written)
}

pub fn handle_owner_delete_note<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id: &str,
) -> Result<Value, MemoryError> {
    let now = clock.now_ms();
    let written = meta
        .tx(|tx| {
            let Some(current) = get_note(tx, id)?.filter(|n| n.deleted_at.is_none()) else {
                return Err(MemoryError::not_found().into());
            };
            let author = Author {
                device: None,
                session_id: None,
                provenance: OWNER,
                sources: Vec::new(),
                batch_id: None,
                reason: Some("owner".to_owned()),
                now,
            };
            let note = MemoryNote {
                provenance: OWNER.to_owned(),
                sources: Vec::new(),
                revision: current.revision + 1,
                updated_at: now,
                deleted_at: Some(now),
                device_id: None,
                session_id: None,
                ..current
            };
            record_note(tx, &note, "forget", &author)?;
            let project = if note.scope.kind == USER_SCOPE_KEY {
                None
            } else {
                Some(note.scope.clone())
            };
            written_response(tx, note, project)
        })
        .map_err(MemoryError::from_tx)?;
    to_json_value(&written)
}

pub fn handle_used_notes<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    device_id: &str,
    req: UsedNotesRequest,
) -> Result<Value, MemoryError> {
    if req.ids.len() > MAX_USED {
        return Err(MemoryError::bad_request(format!(
            "ids must hold at most {MAX_USED} note ids"
        )));
    }
    let session_id = validate_session_id(req.session_id.as_deref())?;
    let project_opt =
        project_scope_from_key(req.scope_key.as_deref(), req.project_name.as_deref())
            .map_err(map_core_err)?;
    let now = clock.now_ms();
    let distinct: BTreeSet<String> = req.ids.into_iter().collect();

    let used = meta
        .tx(|tx| {
            let project = project_opt.map(|p| stored_scope(tx, p)).transpose()?;
            let scopes = reached_scopes(tx, device_id, project, session_id.as_deref(), now)?;
            let keys: Vec<&str> = scopes.iter().map(|s| s.key.as_str()).collect();
            let keys_json = serde_json::to_string(&keys)?;
            let mut count = 0usize;
            for id in distinct {
                count += tx.execute(
                    "UPDATE memory_notes SET last_used_at = ?2
                     WHERE id = ?1 AND deleted_at IS NULL AND scope_key IN (SELECT value FROM json_each(?3))",
                    &[
                        SqlVal::Text(id),
                        SqlVal::Int(now),
                        SqlVal::Text(keys_json.clone()),
                    ],
                )?;
            }
            Ok(count)
        })
        .map_err(MemoryError::from_err)?;
    Ok(json!({ "used": used }))
}

// =========================================================================
// Dreaming
// =========================================================================

const LEASE_SELECT: &str = "SELECT l.id, l.mode, l.node_id, l.session_id, l.granted_at, l.expires_at, l.released_at,
    l.outcome, l.sessions, s.key, s.kind, s.label
    FROM memory_dream_leases l JOIN memory_scopes s ON s.key = l.scope_key";

fn lease_from_row(r: &SqlRow) -> anyhow::Result<Lease> {
    decode_sql_row!(r => Lease {
        id,
        mode,
        device_id,
        session_id,
        granted_at,
        expires_at,
        released_at,
        outcome,
        sessions: RowCursor::json_or_default,
        scope: scope_from_cursor,
    })
}

fn load_lease(r: &dyn MetaRead, id: &str) -> anyhow::Result<Option<Lease>> {
    let sql = format!("{LEASE_SELECT} WHERE l.id = ?1");
    r.query_opt_map(&sql, sql_params!(id), lease_from_row)
}

fn held_lease(r: &dyn MetaRead, device: &str, id: &str, now: i64) -> anyhow::Result<Lease> {
    load_lease(r, id)?
        .filter(|l| l.device_id == device && l.live(now))
        .ok_or_else(|| MemoryError::lease_lost().into())
}

const SCOPE_REPOSITORIES_SQL: &str = "WITH RECURSIVE repos(repository) AS (
     SELECT MIN(repository) FROM sessions WHERE repository IS NOT NULL
     UNION ALL
     SELECT (SELECT MIN(repository) FROM sessions WHERE repository IS NOT NULL AND repository > repos.repository)
     FROM repos WHERE repos.repository IS NOT NULL
 )
 SELECT repository FROM repos WHERE repository IS NOT NULL";

/// The sessions of a scope with entries past their checkpoint, without the children: those whose
/// link entry names a parent, and those whose link is missing, whatever their parent column says.
/// A dream reads them in the agent scope, so the set of sessions hidden there is left out. That set
/// is a whole statement with as many `UNION` terms as a Durable Object accepts: it stands alone in
/// its parentheses.
macro_rules! scope_sessions_sql {
    ($filter:literal, $limit:literal) => {
        concat!(
            "SELECT s.id, s.title, s.project, s.last_at, s.entry_count - 1 AS to_seq, COALESCE(c.seq, -1) AS checkpoint
             FROM sessions s
             LEFT JOIN memory_checkpoints c ON c.scope_key = ?1 AND c.session_id = s.id
             WHERE ",
            $filter,
            " AND s.entry_count > 0
               AND (s.entry_count - 1) > COALESCE(c.seq, -1)
               AND (s.is_child_link = 0 OR (s.parent_session_id IS NULL AND s.link IS NOT NULL))
               AND s.id NOT IN (",
            pika_core::private_session_sql!(hidden_ids),
            ")
             ORDER BY s.last_at, s.id
             LIMIT ",
            $limit
        )
    };
}

const SCOPE_PROJECT_KEY_SESSIONS_SQL: &str =
    scope_sessions_sql!("s.project_key = ?1 AND s.project_id_explicit = 0", "?2");
const SCOPE_LOGICAL_PROJECT_ID_SESSIONS_SQL: &str =
    scope_sessions_sql!("s.project_id = ?2", "?3");
const SCOPE_LOGICAL_PROJECT_KEY_SESSIONS_SQL: &str =
    scope_sessions_sql!("s.project_key = ?2 AND s.project_id_explicit = 0", "?3");
const SCOPE_LOCAL_SESSIONS_SQL: &str = scope_sessions_sql!(
    "s.node_id = ?2 AND s.project = ?3 AND s.project_id_explicit = 0",
    "?4"
);
const SCOPE_REPO_ONE_SESSIONS_SQL: &str = scope_sessions_sql!(
    "s.repository IS NOT NULL AND s.repository = ?2 AND s.project_id_explicit = 0",
    "?3"
);
const SCOPE_REPO_MANY_SESSIONS_SQL: &str = scope_sessions_sql!(
    "s.repository IS NOT NULL AND s.repository IN (SELECT value FROM json_each(?2)) AND s.project_id_explicit = 0",
    "?3"
);

fn dream_session_from_row(r: &SqlRow) -> anyhow::Result<DreamSession> {
    let title = r.get_opt_str(1)?.map(|t| scrub_cut_text(t).into_owned());
    let checkpoint = r.get_i64(5)?;
    Ok(DreamSession {
        id: r.get_str(0)?.to_owned(),
        title,
        project: r.get_opt_str(2)?.map(str::to_owned),
        last_at: r.get_i64(3)?,
        from_seq: checkpoint + 1,
        to_seq: r.get_i64(4)?,
    })
}

fn collect_repo_sessions(
    r: &dyn MetaRead,
    checkpoint_scope_key: &str,
    phys_repo_key: &str,
    url: &str,
    limit: i64,
    by_id: &mut std::collections::BTreeMap<String, DreamSession>,
) -> anyhow::Result<()> {
    for row in r.query(
        SCOPE_LOGICAL_PROJECT_KEY_SESSIONS_SQL,
        &[
            SqlVal::Text(checkpoint_scope_key.to_owned()),
            SqlVal::Text(phys_repo_key.to_owned()),
            SqlVal::Int(limit),
        ],
    )? {
        let ds = dream_session_from_row(&row)?;
        by_id.insert(ds.id.clone(), ds);
    }
    let raw_repos = r.query(SCOPE_REPOSITORIES_SQL, &[])?;
    let mut matched = Vec::new();
    for row in raw_repos {
        let raw = row.get_str(0)?.to_owned();
        if normalize_repository(&raw).as_deref() == Some(url) {
            matched.push(raw);
        }
    }
    let legacy_rows = match matched.as_slice() {
        [] => Vec::new(),
        [single] => r.query(
            SCOPE_REPO_ONE_SESSIONS_SQL,
            &[
                SqlVal::Text(checkpoint_scope_key.to_owned()),
                SqlVal::Text(single.clone()),
                SqlVal::Int(limit),
            ],
        )?,
        many => {
            let json = serde_json::to_string(many)?;
            r.query(
                SCOPE_REPO_MANY_SESSIONS_SQL,
                &[
                    SqlVal::Text(checkpoint_scope_key.to_owned()),
                    SqlVal::Text(json),
                    SqlVal::Int(limit),
                ],
            )?
        }
    };
    for row in legacy_rows {
        let ds = dream_session_from_row(&row)?;
        by_id.entry(ds.id.clone()).or_insert(ds);
    }
    Ok(())
}

fn scope_sessions(r: &dyn MetaRead, key: &str) -> anyhow::Result<Vec<DreamSession>> {
    let limit = DREAM_SESSION_LIMIT as i64;
    if let Some(proj_id) = key.strip_prefix("project:") {
        let mut by_id: std::collections::BTreeMap<String, DreamSession> =
            std::collections::BTreeMap::new();
        // 1. Sessions explicitly bound to this logical Project ID (M:N shared repos, multi-repo
        //    Projects, and zero-repo/non-Git directories alike).
        for row in r.query(
            SCOPE_LOGICAL_PROJECT_ID_SESSIONS_SQL,
            &[
                SqlVal::Text(key.to_owned()),
                SqlVal::Text(proj_id.to_owned()),
                SqlVal::Int(limit),
            ],
        )? {
            let ds = dream_session_from_row(&row)?;
            by_id.insert(ds.id.clone(), ds);
        }
        // 2. Legacy unbound sessions (`project_id_explicit = 0`) strictly from physical keys
        //    owned by this Project as legacy default or sole linked Project. Explicitly bound
        //    other-project and Unscoped transcripts are strictly excluded.
        let physical_keys = catalog::resolve_legacy_physical_keys_for_project(r, proj_id)?;
        for phys_key in &physical_keys {
            if let Some(url) = phys_key.strip_prefix("repo:") {
                collect_repo_sessions(r, key, phys_key, url, limit, &mut by_id)?;
            } else {
                for row in r.query(
                    SCOPE_LOGICAL_PROJECT_KEY_SESSIONS_SQL,
                    &[
                        SqlVal::Text(key.to_owned()),
                        SqlVal::Text(phys_key.clone()),
                        SqlVal::Int(limit),
                    ],
                )? {
                    let ds = dream_session_from_row(&row)?;
                    by_id.insert(ds.id.clone(), ds);
                }
            }
        }
        let mut out: Vec<DreamSession> = by_id.into_values().collect();
        out.sort_by(|a, b| a.last_at.cmp(&b.last_at).then_with(|| a.id.cmp(&b.id)));
        out.truncate(DREAM_SESSION_LIMIT);
        return Ok(out);
    }
    if let Some(url) = key.strip_prefix("repo:") {
        let mut by_id: std::collections::BTreeMap<String, DreamSession> =
            std::collections::BTreeMap::new();
        collect_repo_sessions(r, key, key, url, limit, &mut by_id)?;
        let mut out: Vec<DreamSession> = by_id.into_values().collect();
        out.sort_by(|a, b| a.last_at.cmp(&b.last_at).then_with(|| a.id.cmp(&b.id)));
        out.truncate(DREAM_SESSION_LIMIT);
        return Ok(out);
    }
    if util::is_canonical_local_project_key(key) {
        return r
            .query(
                SCOPE_PROJECT_KEY_SESSIONS_SQL,
                &[SqlVal::Text(key.to_owned()), SqlVal::Int(limit)],
            )?
            .iter()
            .map(dream_session_from_row)
            .collect();
    }
    if let Some((project, device)) = key
        .strip_prefix("local:")
        .and_then(|rest| rest.rsplit_once('@'))
    {
        return r
            .query(
                SCOPE_LOCAL_SESSIONS_SQL,
                &[
                    SqlVal::Text(key.to_owned()),
                    SqlVal::Text(device.to_owned()),
                    SqlVal::Text(project.to_owned()),
                    SqlVal::Int(limit),
                ],
            )?
            .iter()
            .map(dream_session_from_row)
            .collect();
    }
    Ok(Vec::new())
}

pub fn handle_acquire_dream_lease<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    device_id: &str,
    req: DreamLeaseRequest,
) -> Result<Value, MemoryError> {
    let auto = match req.mode.as_str() {
        "auto" => true,
        "manual" => false,
        _ => return Err(MemoryError::bad_request("mode must be auto or manual")),
    };
    let session_id = validate_session_id(req.session_id.as_deref())?;
    let scope_raw =
        project_scope_from_key(Some(&req.scope_key), req.project_name.as_deref())
            .map_err(map_core_err)?
            .ok_or_else(|| {
                MemoryError::bad_request("scopeKey must be a project key (repo:... or local:...)")
            })?;

    let now = clock.now_ms();
    let granted = meta
        .tx(|tx| {
            let scope = stored_scope(tx, scope_raw)?;
            let busy: Option<i64> = tx
                .query_scalar(
                    "SELECT MAX(expires_at) FROM memory_dream_leases WHERE scope_key = ?1 AND released_at IS NULL AND expires_at > ?2",
                    sql_params!(&scope.key, now),
                )?
                .flatten();
            if let Some(expires_at) = busy {
                return Err(MemoryError::dream_busy(expires_at).into());
            }
            if auto {
                let completed: Option<i64> = tx
                    .query_scalar(
                        "SELECT MAX(released_at) FROM memory_dream_leases WHERE scope_key = ?1 AND outcome = 'completed'",
                        sql_params!(&scope.key),
                    )?
                    .flatten();
                if let Some(retry_at) = completed
                    .map(|at| at + AUTO_COOLDOWN_MS)
                    .filter(|retry_at| now < *retry_at)
                {
                    return Err(MemoryError::dream_not_due("cooldown", Some(retry_at)).into());
                }
                let today = now - now.rem_euclid(DAY_MS);
                let granted = tx.query_count(
                    "SELECT COUNT(*) FROM memory_dream_leases l
                     WHERE l.scope_key = ?1 AND l.mode = 'auto' AND l.granted_at >= ?2
                       AND (l.outcome IS NOT 'aborted' OR EXISTS (SELECT 1 FROM memory_dream_batches b WHERE b.lease_id = l.id))",
                    sql_params!(&scope.key, today),
                )?;
                if granted >= AUTO_DAILY_LIMIT {
                    return Err(MemoryError::dream_not_due("quota", Some(today + DAY_MS)).into());
                }
            }
            let sessions = scope_sessions(tx, &scope.key)?;
            if auto && sessions.is_empty() {
                return Err(MemoryError::dream_not_due("no_activity", None).into());
            }
            tx.execute(
                "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)
                 ON CONFLICT (key) DO NOTHING",
                sql_params!(&scope.key, &scope.kind, &scope.label, now),
            )?;
            let lease_id = new_dream_id(tx, id_gen, "memory_dream_leases")?;
            let leased_sessions: Vec<Leased> = sessions
                .iter()
                .map(|s| Leased { id: s.id.clone(), from_seq: s.from_seq, to_seq: s.to_seq })
                .collect();
            let lease = Lease {
                id: lease_id,
                scope,
                mode: req.mode,
                device_id: device_id.to_owned(),
                session_id,
                granted_at: now,
                expires_at: now + LEASE_TTL_MS,
                released_at: None,
                outcome: None,
                sessions: leased_sessions,
            };
            let sessions_json = serde_json::to_string(&lease.sessions)?;
            tx.execute(
                "INSERT INTO memory_dream_leases (id, scope_key, mode, node_id, session_id, granted_at, expires_at, sessions)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                sql_params!(
                    &lease.id,
                    &lease.scope.key,
                    &lease.mode,
                    &lease.device_id,
                    lease.session_id.as_deref(),
                    lease.granted_at,
                    lease.expires_at,
                    &sessions_json,
                ),
            )?;
            Ok(Granted { lease, sessions })
        })
        .map_err(MemoryError::from_tx)?;
    to_json_value(&granted)
}

pub fn handle_renew_dream_lease<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    device_id: &str,
    lease_id: &str,
) -> Result<Value, MemoryError> {
    let now = clock.now_ms();
    let lease = meta
        .tx(|tx| {
            let lease = held_lease(tx, device_id, lease_id, now)?;
            let expires_at = now + LEASE_TTL_MS;
            tx.execute(
                "UPDATE memory_dream_leases SET expires_at = ?2 WHERE id = ?1",
                &[SqlVal::Text(lease_id.to_owned()), SqlVal::Int(expires_at)],
            )?;
            Ok(Lease {
                expires_at,
                ..lease
            })
        })
        .map_err(MemoryError::from_tx)?;
    Ok(json!({ "lease": lease }))
}

pub fn handle_release_dream_lease<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    device_id: &str,
    lease_id: &str,
    req: DreamReleaseRequest,
) -> Result<Value, MemoryError> {
    if !OUTCOMES.contains(&req.outcome.as_str()) {
        return Err(MemoryError::bad_request(format!(
            "outcome must be one of {}",
            OUTCOMES.join(", ")
        )));
    }
    let now = clock.now_ms();
    let lease = meta
        .tx(|tx| {
            let Some(lease) = load_lease(tx, lease_id)?.filter(|l| l.device_id == device_id) else {
                return Err(MemoryError::lease_lost().into());
            };
            if lease.released_at.is_some() {
                return Ok(lease);
            }
            tx.execute(
                "UPDATE memory_dream_leases SET released_at = ?2, outcome = ?3 WHERE id = ?1",
                &[
                    SqlVal::Text(lease_id.to_owned()),
                    SqlVal::Int(now),
                    SqlVal::Text(req.outcome.clone()),
                ],
            )?;
            Ok(Lease {
                released_at: Some(now),
                outcome: Some(req.outcome),
                ..lease
            })
        })
        .map_err(MemoryError::from_tx)?;
    Ok(json!({ "lease": lease }))
}

fn validate_commit_id(id: Option<&str>) -> Result<Option<String>, MemoryError> {
    match id {
        Some(s)
            if s.is_empty()
                || s.len() > 64
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') =>
        {
            Err(MemoryError::bad_request(
                "commitId must be 1 to 64 characters of [A-Za-z0-9_-]",
            ))
        }
        other => Ok(other.map(str::to_owned)),
    }
}

const BATCH_SELECT: &str = "SELECT b.id, b.lease_id, b.mode, b.at, b.node_id, b.session_id, b.dream_session_id,
    b.summary, b.sessions, b.changes, b.reverted_at, s.key, s.kind, s.label, b.commit_id
    FROM memory_dream_batches b JOIN memory_scopes s ON s.key = b.scope_key";

fn batch_from_row(r: &SqlRow) -> anyhow::Result<Batch> {
    decode_sql_row!(r => Batch {
        id,
        lease_id,
        mode,
        at,
        device_id,
        session_id,
        dream_session_id,
        summary,
        sessions: RowCursor::json_or_default,
        changes: RowCursor::json_or_default,
        reverted_at,
        scope: scope_from_cursor,
        commit_id,
    })
}

fn load_batch(r: &dyn MetaRead, id: &str) -> anyhow::Result<Option<Batch>> {
    let sql = format!("{BATCH_SELECT} WHERE b.id = ?1");
    r.query_opt_map(&sql, sql_params!(id), batch_from_row)
}

fn committed_batch(
    r: &dyn MetaRead,
    device: &str,
    lease_id: &str,
    commit_id: &str,
) -> anyhow::Result<Option<Batch>> {
    let sql = format!(
        "{BATCH_SELECT} WHERE b.lease_id = ?1 AND b.commit_id = ?2 AND b.node_id = ?3"
    );
    r.query_opt_map(&sql, sql_params!(lease_id, commit_id, device), batch_from_row)
}

fn check_sources(
    r: &dyn MetaRead,
    sources: &[MemorySource],
    min: usize,
    change_idx: usize,
) -> anyhow::Result<()> {
    if sources.len() < min || sources.len() > MAX_SOURCES {
        return Err(MemoryError::bad_request(format!(
            "changes[{change_idx}]: sources must be {min} to {MAX_SOURCES} entries"
        ))
        .into());
    }
    if sources.is_empty() {
        return Ok(());
    }
    let unique_ids: Vec<String> = sources
        .iter()
        .map(|s| s.session_id.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let mut entry_counts: std::collections::HashMap<String, i64> =
        std::collections::HashMap::with_capacity(unique_ids.len());
    for chunk in catalog::chunk_params(&unique_ids, 0, 1) {
        let ph = catalog::placeholders(1, chunk.len());
        let params: Vec<SqlVal> = chunk.iter().cloned().map(SqlVal::Text).collect();
        let sql = format!("SELECT id, entry_count FROM sessions WHERE id IN ({ph})");
        for row in r.query(&sql, &params)? {
            entry_counts.insert(row.get_str(0)?.to_owned(), row.get_i64(1)?);
        }
    }
    for source in sources {
        let valid = entry_counts
            .get(&source.session_id)
            .is_some_and(|&ec| source.seq >= 0 && source.seq < ec);
        if !valid {
            return Err(MemoryError::bad_request(format!(
                "changes[{change_idx}]: source {}#{} names no entry of a recorded session",
                source.session_id, source.seq
            ))
            .into());
        }
    }
    Ok(())
}

fn wrap_change_err(change_idx: usize, err: MemoryError) -> MemoryError {
    let msg = (!err.error.message.is_empty()).then(|| err.error.message.clone());
    if err.status == 400 {
        return MemoryError::bad_request(format!(
            "changes[{change_idx}]: {}",
            msg.unwrap_or_else(|| "bad request".to_owned())
        ));
    }
    if err.status == 404 {
        return MemoryError::bad_request(format!(
            "changes[{change_idx}]: no live note with this id in the user scope or the lease's scope"
        ));
    }
    err
}

fn map_dream_note_err(
    r: &dyn MetaRead,
    note_id: Option<&str>,
    change_idx: usize,
    err: anyhow::Error,
) -> anyhow::Error {
    match err.downcast::<MemoryError>() {
        Ok(me) if me.status == 409 => {
            if let Some(n) = note_id.and_then(|id| get_note(r, id).ok().flatten()) {
                MemoryError::dream_revision_conflict(&n, change_idx).into()
            } else {
                me.into()
            }
        }
        Ok(me) => wrap_change_err(change_idx, me).into(),
        Err(other) => other,
    }
}

fn check_forgotten_conflict(
    r: &dyn MetaRead,
    note_id: &str,
    project_key: &str,
    change_idx: usize,
) -> anyhow::Result<()> {
    if let Some(n) = get_note(r, note_id)?
        && n.deleted_at.is_some()
        && (n.scope.key == USER_SCOPE_KEY || n.scope.key == project_key)
    {
        return Err(MemoryError::dream_revision_conflict(&n, change_idx).into());
    }
    Ok(())
}

pub fn handle_commit_dream_lease<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    device_id: &str,
    lease_id: &str,
    req: DreamCommitRequest,
) -> Result<Value, MemoryError> {
    let commit_id = validate_commit_id(req.commit_id.as_deref())?;
    let now = clock.now_ms();

    let committed = meta
        .tx(|tx| {
            if let Some(cid) = &commit_id
                && let Some(batch) = committed_batch(tx, device_id, lease_id, cid)?
            {
                let index = Index::new(&load_groups(
                    tx,
                    request_scopes(tx, Some(batch.scope.clone()))?,
                    true,
                )?);
                return Ok(Committed { batch, index });
            }

            let lease = held_lease(tx, device_id, lease_id, now)?;
            if req.sessions.is_empty() && req.changes.is_empty() {
                return Err(
                    MemoryError::bad_request("a commit needs sessions or changes").into(),
                );
            }
            if req.changes.len() > MAX_CHANGES {
                return Err(MemoryError::bad_request(format!(
                    "a commit has at most {MAX_CHANGES} changes"
                ))
                .into());
            }
            let dream_session_id =
                validate_session_id(req.dream_session_id.as_deref()).map_err(|_| {
                    anyhow::Error::from(MemoryError::bad_request(
                        "dreamSessionId must be at most 256 bytes without control characters",
                    ))
                })?;
            let summary = req
                .summary
                .as_deref()
                .map(|s| scrubbed(s, true))
                .filter(|s| !s.is_empty());
            if summary
                .as_ref()
                .is_some_and(|s| s.chars().count() > MAX_SUMMARY)
            {
                return Err(MemoryError::bad_request(format!(
                    "summary must be at most {MAX_SUMMARY} characters"
                ))
                .into());
            }

            let mut seen = BTreeSet::new();
            let mut sessions = Vec::new();
            for session in req.sessions {
                let Some(leased) = lease.sessions.iter().find(|l| l.id == session) else {
                    return Err(MemoryError::bad_request(format!(
                        "session {session} is not in the lease"
                    ))
                    .into());
                };
                if seen.insert(session) {
                    sessions.push(leased.clone());
                }
            }

            let batch_id = new_dream_id(tx, id_gen, "memory_dream_batches")?;
            let project = stored_scope(tx, lease.scope.clone())?;
            let scopes = request_scopes(tx, Some(project.clone()))?;
            let budget = Budget::measure(tx, scopes.clone())?;
            let mut changes = Vec::new();

            for (i, change) in req.changes.into_iter().enumerate() {
                let mut author = Author {
                    device: Some(device_id),
                    session_id: dream_session_id.clone().or_else(|| lease.session_id.clone()),
                    provenance: DREAM,
                    sources: Vec::new(),
                    batch_id: Some(&batch_id),
                    reason: None,
                    now,
                };

                let note = match change {
                    DreamChange::Save(save) => {
                        check_revision(save.expected_revision)
                            .map_err(|e| wrap_change_err(i, e))?;
                        let fields = validate_fields(
                            &save.category,
                            save.tier.as_deref(),
                            &save.title,
                            &save.hook,
                            &save.body,
                        )
                        .map_err(|e| wrap_change_err(i, e))?;
                        author.reason = validate_reason(save.reason.as_deref())
                            .map_err(|e| wrap_change_err(i, e))?;
                        check_sources(tx, &save.sources, 1, i)?;
                        author.sources = save.sources;
                        let target = match save.scope.as_str() {
                            "user" => stored_scope(tx, MemoryScope::user())?,
                            "project" => project.clone(),
                            _ => {
                                return Err(MemoryError::bad_request(format!(
                                    "changes[{i}]: scope must be user or project"
                                ))
                                .into());
                            }
                        };
                        if let Some(id) = &save.id {
                            check_forgotten_conflict(tx, id, &project.key, i)?;
                        }
                        put_note(
                            tx,
                            id_gen,
                            target,
                            save.id.as_deref(),
                            save.expected_revision,
                            fields,
                            &author,
                        )
                        .map_err(|e| map_dream_note_err(tx, save.id.as_deref(), i, e))?
                    }
                    DreamChange::Forget(forget) => {
                        check_revision(forget.expected_revision)
                            .map_err(|e| wrap_change_err(i, e))?;
                        author.reason = validate_reason(forget.reason.as_deref())
                            .map_err(|e| wrap_change_err(i, e))?;
                        check_sources(tx, &forget.sources, 0, i)?;
                        author.sources = forget.sources;
                        check_forgotten_conflict(tx, &forget.id, &project.key, i)?;
                        remove_note(
                            tx,
                            &forget.id,
                            forget.expected_revision,
                            &scopes,
                            &author,
                        )
                        .map_err(|e| map_dream_note_err(tx, Some(&forget.id), i, e))?
                    }
                };

                let action = if note.deleted_at.is_some() {
                    "forget"
                } else {
                    "save"
                };
                changes.push(BatchChange {
                    note_id: note.id,
                    revision: note.revision,
                    action: action.to_owned(),
                    title: note.title,
                    created: action == "save" && note.revision == 1,
                });
            }

            budget.check(tx)?;
            let index = Index::new(&load_groups(tx, scopes, true)?);

            // A session deleted or hidden since the grant does not fail the commit, but its
            // checkpoint stays: the agent scope may have refused the dream its entries.
            let mut kept = Vec::new();
            for leased in sessions {
                if tx.exists("SELECT 1 FROM sessions WHERE id = ?1", sql_params!(&leased.id))?
                    && !catalog::is_session_hidden(tx, &leased.id)?
                {
                    kept.push(leased);
                }
            }
            for leased in &kept {
                tx.execute(
                    "INSERT INTO memory_checkpoints (scope_key, session_id, seq) VALUES (?1, ?2, ?3)
                     ON CONFLICT (scope_key, session_id) DO UPDATE SET seq = MAX(seq, excluded.seq)",
                    sql_params!(&project.key, &leased.id, leased.to_seq),
                )?;
            }

            let batch = Batch {
                id: batch_id,
                lease_id: lease.id,
                scope: project,
                mode: lease.mode,
                at: now,
                device_id: device_id.to_owned(),
                session_id: lease.session_id,
                dream_session_id,
                commit_id,
                summary,
                sessions: kept.into_iter().map(|l| l.id).collect(),
                changes,
                reverted_at: None,
            };
            let sessions_json = serde_json::to_string(&batch.sessions)?;
            let changes_json = serde_json::to_string(&batch.changes)?;
            tx.execute(
                "INSERT INTO memory_dream_batches
                 (id, lease_id, scope_key, mode, at, node_id, session_id, dream_session_id, summary, sessions, changes, commit_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                sql_params!(
                    &batch.id,
                    &batch.lease_id,
                    &batch.scope.key,
                    &batch.mode,
                    batch.at,
                    &batch.device_id,
                    batch.session_id.as_deref(),
                    batch.dream_session_id.as_deref(),
                    batch.summary.as_deref(),
                    &sessions_json,
                    &changes_json,
                    batch.commit_id.as_deref(),
                ),
            )?;
            Ok(Committed { batch, index })
        })
        .map_err(MemoryError::from_tx)?;

    to_json_value(&committed)
}

// =========================================================================
// Owner routes
// =========================================================================

pub fn handle_owner_scopes<M: Meta>(meta: &M) -> Result<Value, MemoryError> {
    let summaries = meta
        .read(|r| {
            let rows = r.query(
                "SELECT s.key, s.kind, s.label, s.updated_at
                 FROM memory_scopes s ORDER BY s.kind != 'user', s.kind = 'room', s.label, s.key",
                &[],
            )?;
            if rows.is_empty() {
                return Ok(Vec::new());
            }
            let pinned_sql =
                format!("{NOTE_SELECT} WHERE n.deleted_at IS NULL AND n.tier = 'pinned' {INDEX_ORDER}");
            let mut pinned_by_scope: std::collections::HashMap<String, Vec<MemoryNote>> =
                std::collections::HashMap::new();
            for note in r.query_map(&pinned_sql, &[], note_from_row)? {
                pinned_by_scope
                    .entry(note.scope.key.clone())
                    .or_default()
                    .push(note);
            }
            let mut archival_by_scope: std::collections::HashMap<String, i64> =
                std::collections::HashMap::new();
            for row in r.query(
                "SELECT scope_key, COUNT(*) FROM memory_notes \
                 WHERE deleted_at IS NULL AND tier = 'archival' GROUP BY scope_key",
                &[],
            )? {
                archival_by_scope.insert(row.get_str(0)?.to_owned(), row.get_i64(1)?);
            }

            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let scope = MemoryScope {
                    key: row.get_str(0)?.to_owned(),
                    kind: row.get_str(1)?.to_owned(),
                    label: row.get_str(2)?.to_owned(),
                };
                let updated_at = row.get_opt_i64(3)?;
                let pinned = pinned_by_scope.remove(&scope.key).unwrap_or_default();
                let pinned_count = pinned.len() as i64;
                let archival_count = archival_by_scope.get(&scope.key).copied().unwrap_or(0);
                let note_count = pinned_count + archival_count;
                let rendered = render_index(&[(scope.clone(), pinned)]);
                out.push(ScopeSummary {
                    limit_bytes: scope.limit_bytes(),
                    scope,
                    note_count,
                    pinned_count,
                    archival_count,
                    index_bytes: rendered.len(),
                    index_lines: rendered.lines().count(),
                    limit_lines: LIMIT_LINES,
                    updated_at,
                });
            }
            Ok(out)
        })
        .map_err(MemoryError::from_err)?;
    Ok(json!({ "scopes": summaries }))
}

pub fn handle_owner_scope_notes<M: Meta>(meta: &M, key: &str) -> Result<Value, MemoryError> {
    let notes = meta
        .read(|r| {
            if !r.exists("SELECT 1 FROM memory_scopes WHERE key = ?1", sql_params!(key))? {
                return Ok(None);
            }
            live_notes(r, key).map(Some)
        })
        .map_err(MemoryError::from_err)?
        .ok_or_else(MemoryError::not_found)?;
    Ok(json!({ "notes": notes }))
}

pub fn handle_list_revisions<M: Meta>(meta: &M, note_id: &str) -> Result<Value, MemoryError> {
    let revisions = meta
        .read(|r| {
            if get_note(r, note_id)?.is_none() {
                return Ok(None);
            }
            let revs = r.query_map(
                "SELECT revision, action, category, title, hook, body, at, node_id, session_id, reason, provenance, sources, batch_id, tier
                 FROM memory_revisions WHERE note_id = ?1 ORDER BY revision ASC LIMIT 500",
                sql_params!(note_id),
                |row| {
                    decode_sql_row!(row => Revision {
                        revision,
                        action,
                        category,
                        title,
                        hook,
                        body,
                        at,
                        device_id,
                        session_id,
                        reason,
                        provenance,
                        sources: RowCursor::json_or_default,
                        batch_id,
                        tier,
                    })
                },
            )?;
            Ok(Some(revs))
        })
        .map_err(MemoryError::from_err)?
        .ok_or_else(MemoryError::not_found)?;
    Ok(json!({ "revisions": revisions }))
}

pub fn handle_list_batches<M: Meta>(meta: &M, scope_key: &str) -> Result<Value, MemoryError> {
    let batches = meta
        .read(|r| {
            if !r.exists("SELECT 1 FROM memory_scopes WHERE key = ?1", sql_params!(scope_key))? {
                return Ok(None);
            }
            let sql = format!(
                "{BATCH_SELECT} WHERE b.scope_key = ?1 ORDER BY b.at DESC, b.id DESC LIMIT 500"
            );
            r.query_map(&sql, sql_params!(scope_key), batch_from_row).map(Some)
        })
        .map_err(MemoryError::from_err)?
        .ok_or_else(MemoryError::not_found)?;
    Ok(json!({ "batches": batches }))
}

pub fn handle_revert_batch<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    batch_id: &str,
) -> Result<Value, MemoryError> {
    let now = clock.now_ms();
    let batch = meta
        .tx(|tx| {
            let Some(batch) = load_batch(tx, batch_id)? else {
                return Err(MemoryError::not_found().into());
            };
            if batch.reverted_at.is_some() {
                return Err(MemoryError::already_reverted().into());
            }

            let mut touched: Vec<(String, bool, i64, i64)> = Vec::new();
            for change in &batch.changes {
                match touched.iter_mut().find(|(id, ..)| *id == change.note_id) {
                    Some((.., last)) => *last = (*last).max(change.revision),
                    None => touched.push((
                        change.note_id.clone(),
                        change.created,
                        change.revision - 1,
                        change.revision,
                    )),
                }
            }

            let mut current = Vec::new();
            let mut changed = Vec::new();
            for (id, created, before, last) in touched {
                match get_note(tx, &id)? {
                    Some(n) if n.revision == last => current.push((n, created, before)),
                    _ => changed.push(id),
                }
            }
            if !changed.is_empty() {
                return Err(MemoryError::revert_conflict(changed).into());
            }

            let author = Author {
                device: None,
                session_id: None,
                provenance: OWNER,
                sources: Vec::new(),
                batch_id: None,
                reason: None,
                now,
            };
            for (n, created, before) in current {
                let revision = n.revision + 1;
                let restored = if created {
                    MemoryNote {
                        deleted_at: n.deleted_at.or(Some(now)),
                        ..n
                    }
                } else {
                    let prior = tx
                        .query_opt(
                            "SELECT category, title, hook, body, tier FROM memory_revisions WHERE note_id = ?1 AND revision = ?2",
                            &[SqlVal::Text(n.id.clone()), SqlVal::Int(before)],
                        )?
                        .ok_or_else(|| anyhow::anyhow!("missing prior revision for {}", n.id))?;
                    MemoryNote {
                        category: prior.get_str(0)?.to_owned(),
                        title: prior.get_str(1)?.to_owned(),
                        hook: prior.get_str(2)?.to_owned(),
                        body: prior.get_str(3)?.to_owned(),
                        tier: prior.get_str(4)?.to_owned(),
                        deleted_at: None,
                        ..n
                    }
                };
                let restored = MemoryNote {
                    provenance: OWNER.to_owned(),
                    sources: Vec::new(),
                    revision,
                    updated_at: now,
                    device_id: None,
                    session_id: None,
                    ..restored
                };
                record_note(tx, &restored, "revert", &author)?;
            }

            tx.execute(
                "UPDATE memory_dream_batches SET reverted_at = ?2 WHERE id = ?1",
                &[SqlVal::Text(batch.id.clone()), SqlVal::Int(now)],
            )?;
            Ok(Batch {
                reverted_at: Some(now),
                ..batch
            })
        })
        .map_err(MemoryError::from_tx)?;

    Ok(json!({ "batch": batch }))
}

// =========================================================================
// Cloud Conversation Scoped Memory Helpers (RFC-010 §4.3.3)
// =========================================================================

/// Maximum number of `user`-scope notes returned by `GET /__internal/cloud-conv/memory`.
pub const CLOUD_MEMORY_MAX_NOTES: usize = 20;
/// Maximum total serialized JSON byte size returned by `GET /__internal/cloud-conv/memory`.
pub const CLOUD_MEMORY_MAX_BYTES: usize = 64 * 1024;

const CLOUD_PROVENANCE: &str = "cloud";

/// Reads `user`-scope memory notes inside an existing transaction (`RFC-010` §4.3.3).
///
/// Strictly locked to `scope_key = 'user'` and `deleted_at IS NULL` (never returns any
/// `project:*` scope notes), bounded to `<= 20` notes AND `<= 64 KiB` total serialized JSON.
pub fn read_cloud_user_memory_bounded_tx(
    r: &dyn MetaRead,
    query: Option<&str>,
) -> Result<Value, MemoryError> {
    read_cloud_scoped_memory_bounded_tx(r, &MemoryScope::user(), query)
}

/// Reads memory notes STRICTLY within `target_scope` inside an existing transaction (`RFC-014`
/// §4.1, `RFC-016` Phase A).
///
/// NEVER loads `"user"` notes when `target_scope` is `bot:<botId>`, `project:<id>`, or
/// `room:<room>`, and bounds output to `<= 20` notes AND `<= 64 KiB` total serialized JSON.
pub fn read_cloud_scoped_memory_bounded_tx(
    r: &dyn MetaRead,
    target_scope: &MemoryScope,
    query: Option<&str>,
) -> Result<Value, MemoryError> {
    let scope = stored_scope(r, target_scope.clone()).map_err(MemoryError::from_err)?;
    let trimmed_query = query.map(str::trim).filter(|q| !q.is_empty());
    let candidates: Vec<MemoryNote> = if let Some(q_str) = trimmed_query {
        let search_q = MemorySearchQuery {
            q: q_str,
            scope_key: None,
            project_name: None,
            scope: Some(scope.kind.as_str()),
            category: None,
            tier: None,
            limit: Some(CLOUD_MEMORY_MAX_NOTES),
        };
        let search_resp =
            search_memory_notes_in_scopes(r, std::slice::from_ref(&scope), &search_q)
                .map_err(map_core_err)?;
        let mut out = Vec::with_capacity(search_resp.notes.len());
        for note in search_resp.notes {
            if note.scope.key == scope.key && note.deleted_at.is_none() {
                out.push(note);
            }
        }
        out
    } else {
        let (_scopes, mut notes) =
            load_memory_search_inputs_for_scopes(r, std::slice::from_ref(&scope))
                .map_err(map_core_err)?;
        notes.retain(|n| n.scope.key == scope.key && n.deleted_at.is_none());
        // Prioritize pinned notes first, then most recently updated.
        notes.sort_by(|a, b| {
            let a_pinned = a.tier != PINNED;
            let b_pinned = b.tier != PINNED;
            (a_pinned, std::cmp::Reverse(a.updated_at), &a.id).cmp(&(
                b_pinned,
                std::cmp::Reverse(b.updated_at),
                &b.id,
            ))
        });
        notes
    };

    let mut selected: Vec<Value> = Vec::new();
    let mut truncated = false;
    // Account for envelope overhead: `{"scope":"<key>","notes":[...],"truncated":true}`
    let base_overhead = serde_json::to_vec(&json!({
        "scope": &scope.key,
        "notes": [],
        "truncated": true,
    }))
    .map_err(|e| MemoryError::from_err(e.into()))?
    .len();
    let mut approx_bytes = base_overhead;

    for note in candidates {
        if selected.len() >= CLOUD_MEMORY_MAX_NOTES {
            truncated = true;
            break;
        }
        let item = json!({
            "id": note.id,
            "category": note.category,
            "tier": note.tier,
            "title": note.title,
            "hook": note.hook,
            "body": note.body,
            "updatedAt": format_iso_ms(note.updated_at),
        });
        let item_bytes = serde_json::to_vec(&item)
            .map_err(|e| MemoryError::from_err(e.into()))?
            .len();
        let extra = item_bytes + usize::from(!selected.is_empty());
        if approx_bytes + extra > CLOUD_MEMORY_MAX_BYTES {
            if selected.is_empty() {
                // Single note exceeds 64 KiB: cut its body cleanly so at least one item fits.
                let fixed_item = json!({
                    "id": note.id,
                    "category": note.category,
                    "tier": note.tier,
                    "title": note.title,
                    "hook": note.hook,
                    "body": "",
                    "updatedAt": format_iso_ms(note.updated_at),
                });
                let fixed_len = serde_json::to_vec(&fixed_item)
                    .map_err(|e| MemoryError::from_err(e.into()))?
                    .len();
                let budget = CLOUD_MEMORY_MAX_BYTES.saturating_sub(base_overhead + fixed_len + 64);
                // Conservative UTF-8 + JSON escaping headroom (worst-case ~2x for typical text; verify below).
                let mut body_limit = budget / 2;
                loop {
                    let cut_body = scrub_cut_text(util::cut_bytes(&note.body, body_limit));
                    let candidate = json!({
                        "id": note.id,
                        "category": note.category,
                        "tier": note.tier,
                        "title": note.title,
                        "hook": note.hook,
                        "body": cut_body,
                        "updatedAt": format_iso_ms(note.updated_at),
                    });
                    let env_val = json!({
                        "scope": &scope.key,
                        "notes": [&candidate],
                        "truncated": true,
                    });
                    let total_len = serde_json::to_vec(&env_val)
                        .map_err(|e| MemoryError::from_err(e.into()))?
                        .len();
                    if total_len <= CLOUD_MEMORY_MAX_BYTES || body_limit == 0 {
                        if total_len <= CLOUD_MEMORY_MAX_BYTES {
                            selected.push(candidate);
                        }
                        break;
                    }
                    body_limit /= 2;
                }
            }
            truncated = true;
            break;
        }
        approx_bytes += extra;
        selected.push(item);
    }

    Ok(json!({
        "scope": scope.key,
        "notes": selected,
        "truncated": truncated,
    }))
}

/// Creates a brand-new `user`-scope `archival` memory note from a Cloud Conversation inside an
/// existing transaction (`RFC-010` §4.3.3).
///
/// Strictly create-only: `scope = "user"`, `tier = "archival"`, `provenance = "cloud"`,
/// `node_id = CLOUD_NODE_ID`. Caller MUST enforce the `cloud_memory_saves` dedup, hourly rate
/// limit, `MAX_CLOUD_ARCHIVAL_NOTES` cap, and `private_memory` latch in the same transaction.
#[allow(clippy::too_many_arguments)]
pub fn create_cloud_archival_note_tx(
    tx: &mut dyn MetaTx,
    id_gen: &dyn IdGen,
    now_ms: i64,
    session_id: &str,
    category: Option<&str>,
    title: &str,
    hook: Option<&str>,
    body: &str,
) -> Result<MemoryNote, MemoryError> {
    create_cloud_archival_note_in_scope_tx(
        tx,
        id_gen,
        now_ms,
        session_id,
        &MemoryScope::user(),
        category,
        title,
        hook,
        body,
    )
}

/// Creates a brand-new `archival` memory note strictly inside `target_scope` from a Cloud
/// Conversation inside an existing transaction (`RFC-014` §4.1, `RFC-016` Phase A).
///
/// Ensures the `memory_scopes` row exists for `target_scope` and inserts into `target_scope.key`
/// with `tier = "archival"`, `provenance = "cloud"`, `node_id = CLOUD_NODE_ID`.
#[allow(clippy::too_many_arguments)]
pub fn create_cloud_archival_note_in_scope_tx(
    tx: &mut dyn MetaTx,
    id_gen: &dyn IdGen,
    now_ms: i64,
    session_id: &str,
    target_scope: &MemoryScope,
    category: Option<&str>,
    title: &str,
    hook: Option<&str>,
    body: &str,
) -> Result<MemoryNote, MemoryError> {
    let eff_category = category
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(USER_SCOPE_KEY);
    let fallback_hook: String;
    let eff_hook = match hook.map(str::trim).filter(|s| !s.is_empty()) {
        Some(h) => h,
        None => {
            let cleaned = one_line(&scrubbed(title, true));
            fallback_hook = cleaned.chars().take(MAX_HOOK).collect();
            &fallback_hook
        }
    };

    let fields = validate_fields(eff_category, Some(ARCHIVAL), title, eff_hook, body)?;
    let validated_session_id = validate_session_id(Some(session_id))?;

    let target = stored_scope(tx, target_scope.clone()).map_err(MemoryError::from_err)?;
    let before_archival = archival_count(tx, &target.key).map_err(MemoryError::from_err)?;
    if before_archival >= MAX_ARCHIVAL_NOTES_PER_SCOPE {
        return Err(MemoryError::from_api(
            ApiError::new(422, "archival_limit_reached").with_message(format!(
                "archival limit reached ({MAX_ARCHIVAL_NOTES_PER_SCOPE} notes per scope)"
            )),
        ));
    }

    let author = Author {
        device: Some(catalog::CLOUD_NODE_ID),
        session_id: validated_session_id,
        provenance: CLOUD_PROVENANCE,
        sources: Vec::new(),
        batch_id: None,
        reason: Some("cloud_conversation".to_owned()),
        now: now_ms,
    };

    put_note(tx, id_gen, target, None, 0, fields, &author).map_err(MemoryError::from_tx)
}
