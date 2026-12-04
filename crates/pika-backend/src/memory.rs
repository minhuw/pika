use std::collections::BTreeSet;

use pika_core::catalog;
use pika_core::memory_search::{
    ARCHIVAL, CATEGORIES, MemoryNote, MemoryScope, MemorySearchQuery, MemorySource, PINNED,
    TIERS, USER_SCOPE_KEY, normalize_repository, project_scope_with_key, search_memory,
};
use pika_core::redact::{scrub_cut_text, scrub_text};
use pika_core::traits::{Clock, IdGen, Meta, MetaRead, MetaTx, SqlRow, SqlVal};
use pika_core::util::{self, format_iso_ms};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Value, json};


pub const LIMIT_BYTES: usize = 8192;
pub const LIMIT_LINES: usize = 200;
pub const MAX_ARCHIVAL_NOTES_PER_SCOPE: usize = 500;
const MAX_TITLE: usize = 120;
const MAX_HOOK: usize = 150;
const MAX_BODY: usize = 8192;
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
    pub body: Value,
}

impl std::fmt::Display for MemoryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "memory error {}", self.status)
    }
}

impl std::error::Error for MemoryError {}

impl MemoryError {
    fn from_tx(err: anyhow::Error) -> Self {
        err.downcast::<Self>().unwrap_or_else(Self::from_err)
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: 400,
            body: json!({ "error": "bad_request", "message": message.into() }),
        }
    }

    pub fn not_found() -> Self {
        Self {
            status: 404,
            body: json!({ "error": "not_found" }),
        }
    }

    pub fn revision_conflict(note: &MemoryNote) -> Self {
        Self {
            status: 409,
            body: json!({ "error": "revision_conflict", "note": note }),
        }
    }

    pub fn dream_revision_conflict(note: &MemoryNote, change: usize) -> Self {
        Self {
            status: 409,
            body: json!({ "error": "revision_conflict", "note": note, "change": change }),
        }
    }

    pub fn memory_full(full: &Overfull) -> Self {
        Self {
            status: 422,
            body: json!({
                "error": "memory_full",
                "budget": "per_scope",
                "indexBytes": full.bytes,
                "indexLines": full.lines,
                "limitBytes": LIMIT_BYTES,
                "limitLines": LIMIT_LINES,
                "project": full.project,
            }),
        }
    }

    pub fn dream_busy(expires_at: i64) -> Self {
        Self {
            status: 409,
            body: json!({ "error": "dream_busy", "expiresAt": format_iso_ms(expires_at) }),
        }
    }

    pub fn dream_not_due(reason: &'static str, retry_at: Option<i64>) -> Self {
        Self {
            status: 409,
            body: json!({
                "error": "dream_not_due",
                "reason": reason,
                "retryAt": retry_at.map(format_iso_ms),
            }),
        }
    }

    pub fn lease_lost() -> Self {
        Self {
            status: 409,
            body: json!({ "error": "lease_lost" }),
        }
    }

    pub fn already_reverted() -> Self {
        Self {
            status: 409,
            body: json!({ "error": "already_reverted" }),
        }
    }

    pub fn revert_conflict(notes: Vec<String>) -> Self {
        Self {
            status: 409,
            body: json!({ "error": "revert_conflict", "notes": notes }),
        }
    }

    pub fn from_err(err: anyhow::Error) -> Self {
        Self {
            status: 500,
            body: json!({ "error": "internal_error", "message": err.to_string() }),
        }
    }
}

#[derive(Debug, Clone)]
pub struct Overfull {
    pub bytes: usize,
    pub lines: usize,
    pub project: Option<MemoryScope>,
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
    pub scope: String,
    pub project: Option<String>,
    #[serde(default)]
    pub project_key: Option<String>,
    #[serde(default)]
    pub project_root: Option<String>,
    pub repository: Option<String>,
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
    pub project: Option<String>,
    #[serde(default)]
    pub project_key: Option<String>,
    #[serde(default)]
    pub project_root: Option<String>,
    pub repository: Option<String>,
    pub session_id: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsedNotesRequest {
    pub ids: Vec<String>,
    pub project: Option<String>,
    #[serde(default)]
    pub project_key: Option<String>,
    #[serde(default)]
    pub project_root: Option<String>,
    pub repository: Option<String>,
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
    pub project: Option<String>,
    #[serde(default)]
    pub project_key: Option<String>,
    #[serde(default)]
    pub project_root: Option<String>,
    pub repository: Option<String>,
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
        if scope.kind == USER_SCOPE_KEY {
            out.push_str("# User memory\n");
        } else {
            out.push_str(&format!("# Project memory: {}\n", one_line(&scope.label)));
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
    let resolved_key = if scope.kind == "project" {
        catalog::resolve_project_key_rebind(r, &scope.key)?
    } else {
        scope.key.clone()
    };
    let row = r.query_opt(
        "SELECT label FROM memory_scopes WHERE key = ?1",
        &[SqlVal::Text(resolved_key.clone())],
    )?;
    Ok(match row {
        Some(row) => MemoryScope {
            key: resolved_key,
            label: row.get_str(0)?.to_owned(),
            ..scope
        },
        None => MemoryScope {
            key: resolved_key,
            ..scope
        },
    })
}

fn request_scopes(
    r: &dyn MetaRead,
    project: Option<MemoryScope>,
) -> anyhow::Result<Vec<MemoryScope>> {
    let mut out = vec![stored_scope(r, MemoryScope::user())?];
    if let Some(p) = project {
        let orig_label = p.label.clone();
        let stored = stored_scope(r, p)?;
        let primary_key = stored.key.clone();
        // RFC-008 §4.1.2: preserve read compat for pre-existing `local:<name>@<device>` scopes
        // when querying via canonical `local:<node_id>:<sha256_16(root)>`.
        let legacy_device = primary_key
            .strip_prefix("local:")
            .and_then(|rest| rest.rsplit_once(':'))
            .filter(|(_, h)| h.len() == 16 && h.bytes().all(|b| b.is_ascii_hexdigit()))
            .map(|(dev, _)| dev.to_owned());
        out.push(stored);
        if let Some(dev) = legacy_device
            && !orig_label.is_empty()
            && !dev.is_empty()
        {
            let legacy_key = format!("local:{orig_label}@{dev}");
            let legacy_resolved = catalog::resolve_project_key_rebind(r, &legacy_key)?;
            if legacy_resolved != primary_key
                && let Some(row) = r.query_opt(
                    "SELECT label FROM memory_scopes WHERE key = ?1",
                    &[SqlVal::Text(legacy_resolved.clone())],
                )?
            {
                out.push(MemoryScope {
                    key: legacy_resolved,
                    kind: "project".to_owned(),
                    label: row.get_str(0)?.to_owned(),
                });
            }
        }
    }
    Ok(out)
}

const NOTE_SELECT: &str = "SELECT n.id, n.category, n.title, n.hook, n.body, n.provenance, n.revision,
    n.created_at, n.updated_at, n.deleted_at, n.device_id, n.session_id, s.key, s.kind, s.label,
    n.sources, n.last_used_at, n.tier
    FROM memory_notes n JOIN memory_scopes s ON s.key = n.scope_key";

const INDEX_ORDER: &str = "ORDER BY CASE n.category WHEN 'user' THEN 0 WHEN 'feedback' THEN 1
    WHEN 'project' THEN 2 WHEN 'reference' THEN 3 ELSE 4 END, n.category, n.created_at, n.id";

fn sources_column(text: &str) -> Vec<MemorySource> {
    serde_json::from_str(text).unwrap_or_default()
}

fn note_from_row(r: &SqlRow) -> anyhow::Result<MemoryNote> {
    Ok(MemoryNote {
        id: r.get_str(0)?.to_owned(),
        category: r.get_str(1)?.to_owned(),
        title: r.get_str(2)?.to_owned(),
        hook: r.get_str(3)?.to_owned(),
        body: r.get_str(4)?.to_owned(),
        provenance: r.get_str(5)?.to_owned(),
        revision: r.get_i64(6)?,
        created_at: r.get_i64(7)?,
        updated_at: r.get_i64(8)?,
        deleted_at: r.get_opt_i64(9)?,
        device_id: r.get_opt_str(10)?.map(str::to_owned),
        session_id: r.get_opt_str(11)?.map(str::to_owned),
        scope: MemoryScope {
            key: r.get_str(12)?.to_owned(),
            kind: r.get_str(13)?.to_owned(),
            label: r.get_str(14)?.to_owned(),
        },
        sources: sources_column(r.get_str(15)?),
        last_used_at: r.get_opt_i64(16)?,
        tier: r.get_str(17)?.to_owned(),
    })
}

fn get_note(r: &dyn MetaRead, id: &str) -> anyhow::Result<Option<MemoryNote>> {
    let sql = format!("{NOTE_SELECT} WHERE n.id = ?1");
    r.query_opt(&sql, &[SqlVal::Text(id.to_owned())])?
        .map(|row| note_from_row(&row))
        .transpose()
}

fn live_notes(r: &dyn MetaRead, key: &str) -> anyhow::Result<Vec<MemoryNote>> {
    let sql = format!("{NOTE_SELECT} WHERE n.scope_key = ?1 AND n.deleted_at IS NULL {INDEX_ORDER}");
    r.query(&sql, &[SqlVal::Text(key.to_owned())])?
        .into_iter()
        .map(|row| note_from_row(&row))
        .collect()
}

fn pinned_notes(r: &dyn MetaRead, key: &str) -> anyhow::Result<Vec<MemoryNote>> {
    let sql = format!(
        "{NOTE_SELECT} WHERE n.scope_key = ?1 AND n.deleted_at IS NULL AND n.tier = 'pinned' {INDEX_ORDER}"
    );
    r.query(&sql, &[SqlVal::Text(key.to_owned())])?
        .into_iter()
        .map(|row| note_from_row(&row))
        .collect()
}

fn archival_count(r: &dyn MetaRead, key: &str) -> anyhow::Result<usize> {
    let row = r
        .query_opt(
            "SELECT COUNT(*) FROM memory_notes WHERE scope_key = ?1 AND deleted_at IS NULL AND tier = 'archival'",
            &[SqlVal::Text(key.to_owned())],
        )?
        .ok_or_else(|| anyhow::anyhow!("COUNT(*) returned no row"))?;
    Ok(row.get_i64(0)?.max(0) as usize)
}

fn groups_all(
    r: &dyn MetaRead,
    scopes: Vec<MemoryScope>,
) -> anyhow::Result<Vec<(MemoryScope, Vec<MemoryNote>)>> {
    scopes
        .into_iter()
        .map(|scope| {
            let notes = live_notes(r, &scope.key)?;
            Ok((scope, notes))
        })
        .collect()
}

fn pinned_groups(
    r: &dyn MetaRead,
    scopes: Vec<MemoryScope>,
) -> anyhow::Result<Vec<(MemoryScope, Vec<MemoryNote>)>> {
    scopes
        .into_iter()
        .map(|scope| {
            let notes = pinned_notes(r, &scope.key)?;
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

fn new_note_id(tx: &dyn MetaRead, id_gen: &dyn IdGen) -> anyhow::Result<String> {
    loop {
        let bytes = id_gen.random_u128().to_be_bytes();
        let id = hex::encode(&bytes[10..16]);
        if tx
            .query_opt(
                "SELECT 1 FROM memory_notes WHERE id = ?1",
                &[SqlVal::Text(id.clone())],
            )?
            .is_none()
        {
            return Ok(id);
        }
    }
}

fn new_dream_id(tx: &dyn MetaRead, id_gen: &dyn IdGen, table: &str) -> anyhow::Result<String> {
    loop {
        let bytes = id_gen.random_u128().to_be_bytes();
        let id = hex::encode(&bytes[8..16]);
        let sql = format!("SELECT 1 FROM {table} WHERE id = ?1");
        if tx.query_opt(&sql, &[SqlVal::Text(id.clone())])?.is_none() {
            return Ok(id);
        }
    }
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
        &[
            SqlVal::Text(note.scope.key.clone()),
            SqlVal::Text(note.scope.kind.clone()),
            SqlVal::Text(note.scope.label.clone()),
            SqlVal::Int(note.updated_at),
        ],
    )?;
    let sources_json = serde_json::to_string(&note.sources)?;
    tx.execute(
        "INSERT OR REPLACE INTO memory_notes
         (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, deleted_at, device_id, session_id, sources, last_used_at, tier)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
        &[
            SqlVal::Text(note.id.clone()),
            SqlVal::Text(note.scope.key.clone()),
            SqlVal::Text(note.category.clone()),
            SqlVal::Text(note.title.clone()),
            SqlVal::Text(note.hook.clone()),
            SqlVal::Text(note.body.clone()),
            SqlVal::Text(note.provenance.clone()),
            SqlVal::Int(note.revision),
            SqlVal::Int(note.created_at),
            SqlVal::Int(note.updated_at),
            note.deleted_at.into(),
            note.device_id.clone().into(),
            note.session_id.clone().into(),
            SqlVal::Text(sources_json.clone()),
            note.last_used_at.into(),
            SqlVal::Text(note.tier.clone()),
        ],
    )?;
    tx.execute(
        "INSERT INTO memory_revisions
         (note_id, revision, action, category, title, hook, body, at, device_id, session_id, reason, provenance, sources, batch_id, tier)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
        &[
            SqlVal::Text(note.id.clone()),
            SqlVal::Int(note.revision),
            SqlVal::Text(action.to_owned()),
            SqlVal::Text(note.category.clone()),
            SqlVal::Text(note.title.clone()),
            SqlVal::Text(note.hook.clone()),
            SqlVal::Text(note.body.clone()),
            SqlVal::Int(note.updated_at),
            note.device_id.clone().into(),
            note.session_id.clone().into(),
            author.reason.clone().into(),
            SqlVal::Text(note.provenance.clone()),
            SqlVal::Text(sources_json),
            author.batch_id.map(str::to_owned).into(),
            SqlVal::Text(note.tier.clone()),
        ],
    )?;
    Ok(())
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Size {
    bytes: usize,
    lines: usize,
}

impl Size {
    fn overgrown(self, before: Size) -> bool {
        (self.bytes > LIMIT_BYTES && self.bytes > before.bytes)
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

struct Budget {
    project: Option<MemoryScope>,
    user: Size,
    own: Size,
    user_archival: usize,
    own_archival: usize,
}

impl Budget {
    fn measure(r: &dyn MetaRead, project: Option<MemoryScope>) -> anyhow::Result<Self> {
        let user = scope_part_size(r, &MemoryScope::user())?;
        let own = project
            .as_ref()
            .map(|p| scope_part_size(r, p))
            .transpose()?
            .unwrap_or_default();
        let user_archival = archival_count(r, USER_SCOPE_KEY)?;
        let own_archival = project
            .as_ref()
            .map(|p| archival_count(r, &p.key))
            .transpose()?
            .unwrap_or(0);
        Ok(Self {
            project,
            user,
            own,
            user_archival,
            own_archival,
        })
    }

    fn check(&self, r: &dyn MetaRead) -> anyhow::Result<()> {
        let user = scope_part_size(r, &MemoryScope::user())?;
        if user.overgrown(self.user) {
            return Err(MemoryError::memory_full(&Overfull {
                bytes: user.bytes,
                lines: user.lines,
                project: None,
            })
            .into());
        }
        if let Some(project) = &self.project {
            let own = scope_part_size(r, project)?;
            if own.overgrown(self.own) {
                return Err(MemoryError::memory_full(&Overfull {
                    bytes: own.bytes,
                    lines: own.lines,
                    project: Some(project.clone()),
                })
                .into());
            }
        }
        let user_archival = archival_count(r, USER_SCOPE_KEY)?;
        if user_archival > MAX_ARCHIVAL_NOTES_PER_SCOPE && user_archival > self.user_archival {
            return Err(MemoryError::bad_request(format!(
                "archival limit reached ({MAX_ARCHIVAL_NOTES_PER_SCOPE} notes per scope); forget obsolete archival notes first"
            ))
            .into());
        }
        if let Some(project) = &self.project {
            let own_archival = archival_count(r, &project.key)?;
            if own_archival > MAX_ARCHIVAL_NOTES_PER_SCOPE && own_archival > self.own_archival {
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
    let groups = pinned_groups(tx, request_scopes(tx, project)?)?;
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
    project: Option<&MemoryScope>,
    author: &Author<'_>,
) -> anyhow::Result<MemoryNote> {
    let Some(current) = get_note(tx, id)?
        .filter(|n| n.deleted_at.is_none())
        .filter(|n| {
            n.scope.key == USER_SCOPE_KEY || project.is_some_and(|p| p.key == n.scope.key)
        })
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

pub fn handle_view_memory<M: Meta>(
    meta: &M,
    device_id: &str,
    project: Option<&str>,
    repository: Option<&str>,
    mode: ViewMode,
) -> Result<Value, MemoryError> {
    handle_view_memory_with_key(meta, device_id, None, project, repository, None, mode)
}

#[allow(clippy::too_many_arguments)]
pub fn handle_view_memory_with_key<M: Meta>(
    meta: &M,
    device_id: &str,
    project_key: Option<&str>,
    project: Option<&str>,
    repository: Option<&str>,
    project_root: Option<&str>,
    mode: ViewMode,
) -> Result<Value, MemoryError> {
    let project_opt = project_scope_with_key(
        project_key,
        project,
        repository,
        project_root,
        device_id,
    )
    .map_err(map_core_err)?;
    let view = meta
        .read(|r| {
            let scopes = request_scopes(r, project_opt)?;
            let (notes, index, archival_counts) = match mode {
                ViewMode::Full => {
                    let groups = groups_all(r, scopes.clone())?;
                    let index = Index::new(&groups);
                    let mut counts = ArchivalCounts::default();
                    for (scope, scope_notes) in &groups {
                        let count = scope_notes.iter().filter(|n| n.tier == ARCHIVAL).count();
                        if scope.kind == USER_SCOPE_KEY {
                            counts.user = count;
                        } else {
                            counts.project = count;
                        }
                    }
                    (
                        groups.into_iter().flat_map(|(_, notes)| notes).collect(),
                        index,
                        counts,
                    )
                }
                ViewMode::Index => {
                    let groups = pinned_groups(r, scopes.clone())?;
                    let index = Index::new(&groups);
                    let mut counts = ArchivalCounts::default();
                    for scope in &scopes {
                        let count = archival_count(r, &scope.key)?;
                        if scope.kind == USER_SCOPE_KEY {
                            counts.user = count;
                        } else {
                            counts.project = count;
                        }
                    }
                    (Vec::new(), index, counts)
                }
            };
            let archival_count = archival_counts.user + archival_counts.project;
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
    serde_json::to_value(&view).map_err(|e| MemoryError::from_err(e.into()))
}

#[allow(clippy::too_many_arguments)]
pub fn handle_search_memory<M: Meta>(
    meta: &M,
    device_id: &str,
    query_str: &str,
    scope: Option<&str>,
    category: Option<&str>,
    tier: Option<&str>,
    repository: Option<&str>,
    project: Option<&str>,
    limit: Option<usize>,
) -> Result<Value, MemoryError> {
    handle_search_memory_with_key(
        meta,
        device_id,
        query_str,
        scope,
        category,
        tier,
        None,
        repository,
        project,
        None,
        limit,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn handle_search_memory_with_key<M: Meta>(
    meta: &M,
    device_id: &str,
    query_str: &str,
    scope: Option<&str>,
    category: Option<&str>,
    tier: Option<&str>,
    project_key: Option<&str>,
    repository: Option<&str>,
    project: Option<&str>,
    project_root: Option<&str>,
    limit: Option<usize>,
) -> Result<Value, MemoryError> {
    let q = MemorySearchQuery {
        q: query_str,
        scope,
        category,
        tier,
        project,
        project_key,
        project_root,
        repository,
        limit,
    };
    let res = meta
        .read(|r| Ok(search_memory(r, device_id, &q)))
        .map_err(MemoryError::from_err)?
        .map_err(map_core_err)?;
    serde_json::to_value(&res).map_err(|e| MemoryError::from_err(e.into()))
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
    let project_opt = project_scope_with_key(
        req.project_key.as_deref(),
        req.project.as_deref(),
        req.repository.as_deref(),
        req.project_root.as_deref(),
        device_id,
    )
    .map_err(map_core_err)?;
    let target_raw = match req.scope.as_str() {
        "user" => MemoryScope::user(),
        "project" => project_opt
            .clone()
            .ok_or_else(|| MemoryError::bad_request("scope project needs project or repository"))?,
        _ => return Err(MemoryError::bad_request("scope must be user or project")),
    };

    let now = clock.now_ms();
    let written = meta
        .tx(|tx| {
            let project = project_opt.map(|p| stored_scope(tx, p)).transpose()?;
            let target = stored_scope(tx, target_raw)?;
            let budget = Budget::measure(tx, project.clone())?;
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
    serde_json::to_value(&written).map_err(|e| MemoryError::from_err(e.into()))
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
    let project_opt = project_scope_with_key(
        req.project_key.as_deref(),
        req.project.as_deref(),
        req.repository.as_deref(),
        req.project_root.as_deref(),
        device_id,
    )
    .map_err(map_core_err)?;

    let now = clock.now_ms();
    let written = meta
        .tx(|tx| {
            let project = project_opt.map(|p| stored_scope(tx, p)).transpose()?;
            let author = Author {
                device: Some(device_id),
                session_id,
                provenance: AGENT,
                sources: Vec::new(),
                batch_id: None,
                reason,
                now,
            };
            let note = remove_note(tx, id, req.expected_revision, project.as_ref(), &author)?;
            written_response(tx, note, project)
        })
        .map_err(MemoryError::from_tx)?;
    serde_json::to_value(&written).map_err(|e| MemoryError::from_err(e.into()))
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
    serde_json::to_value(&written).map_err(|e| MemoryError::from_err(e.into()))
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
    validate_session_id(req.session_id.as_deref())?;
    let project_opt = project_scope_with_key(
        req.project_key.as_deref(),
        req.project.as_deref(),
        req.repository.as_deref(),
        req.project_root.as_deref(),
        device_id,
    )
    .map_err(map_core_err)?;
    let now = clock.now_ms();
    let distinct: BTreeSet<String> = req.ids.into_iter().collect();

    let used = meta
        .tx(|tx| {
            let project = project_opt.map(|p| stored_scope(tx, p)).transpose()?;
            let project_key: SqlVal = project.as_ref().map(|p| p.key.clone()).into();
            let mut count = 0usize;
            for id in distinct {
                count += tx.execute(
                    "UPDATE memory_notes SET last_used_at = ?2
                     WHERE id = ?1 AND deleted_at IS NULL AND (scope_key = ?3 OR scope_key IS ?4)",
                    &[
                        SqlVal::Text(id),
                        SqlVal::Int(now),
                        SqlVal::Text(USER_SCOPE_KEY.to_owned()),
                        project_key.clone(),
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

const LEASE_SELECT: &str = "SELECT l.id, l.mode, l.device_id, l.session_id, l.granted_at, l.expires_at, l.released_at,
    l.outcome, l.sessions, s.key, s.kind, s.label
    FROM memory_dream_leases l JOIN memory_scopes s ON s.key = l.scope_key";

fn lease_from_row(r: &SqlRow) -> anyhow::Result<Lease> {
    Ok(Lease {
        id: r.get_str(0)?.to_owned(),
        mode: r.get_str(1)?.to_owned(),
        device_id: r.get_str(2)?.to_owned(),
        session_id: r.get_opt_str(3)?.map(str::to_owned),
        granted_at: r.get_i64(4)?,
        expires_at: r.get_i64(5)?,
        released_at: r.get_opt_i64(6)?,
        outcome: r.get_opt_str(7)?.map(str::to_owned),
        sessions: serde_json::from_str(r.get_str(8)?).unwrap_or_default(),
        scope: MemoryScope {
            key: r.get_str(9)?.to_owned(),
            kind: r.get_str(10)?.to_owned(),
            label: r.get_str(11)?.to_owned(),
        },
    })
}

fn load_lease(r: &dyn MetaRead, id: &str) -> anyhow::Result<Option<Lease>> {
    let sql = format!("{LEASE_SELECT} WHERE l.id = ?1");
    r.query_opt(&sql, &[SqlVal::Text(id.to_owned())])?
        .map(|row| lease_from_row(&row))
        .transpose()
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

macro_rules! scope_sessions_sql {
    ($filter:literal, $limit:literal) => {
        concat!(
            "WITH RECURSIVE dream(id) AS (
                 SELECT s.id FROM session_links l JOIN sessions s ON s.sid = l.sid WHERE l.agent_type = 'memory-dream'
                 UNION SELECT c.id FROM sessions c JOIN dream d ON c.parent_session_id = d.id
             )
             SELECT s.id, s.title, s.project, s.last_at, s.entry_count - 1 AS to_seq, COALESCE(c.seq, -1) AS checkpoint
             FROM sessions s
             LEFT JOIN memory_checkpoints c ON c.scope_key = ?1 AND c.session_id = s.id
             WHERE ",
            $filter,
            " AND s.entry_count > 0
               AND (s.entry_count - 1) > COALESCE(c.seq, -1)
               AND (s.parent_session_id IS NULL OR s.link IS NULL)
               AND s.id NOT IN (SELECT id FROM dream)
             ORDER BY s.last_at, s.id
             LIMIT ",
            $limit
        )
    };
}

const SCOPE_PROJECT_KEY_SESSIONS_SQL: &str = scope_sessions_sql!("s.project_key = ?1", "?2");
const SCOPE_LOCAL_SESSIONS_SQL: &str =
    scope_sessions_sql!("s.device = ?2 AND s.project = ?3", "?4");
const SCOPE_REPO_ONE_SESSIONS_SQL: &str =
    scope_sessions_sql!("s.repository IS NOT NULL AND s.repository = ?2", "?3");
const SCOPE_REPO_MANY_SESSIONS_SQL: &str = scope_sessions_sql!(
    "s.repository IS NOT NULL AND s.repository IN (SELECT value FROM json_each(?2))",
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

fn scope_sessions(r: &dyn MetaRead, key: &str) -> anyhow::Result<Vec<DreamSession>> {
    let limit = DREAM_SESSION_LIMIT as i64;
    if let Some(url) = key.strip_prefix("repo:") {
        let mut by_id: std::collections::BTreeMap<String, DreamSession> =
            std::collections::BTreeMap::new();
        for row in r.query(
            SCOPE_PROJECT_KEY_SESSIONS_SQL,
            &[SqlVal::Text(key.to_owned()), SqlVal::Int(limit)],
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
                    SqlVal::Text(key.to_owned()),
                    SqlVal::Text(single.clone()),
                    SqlVal::Int(limit),
                ],
            )?,
            many => {
                let json = serde_json::to_string(many)?;
                r.query(
                    SCOPE_REPO_MANY_SESSIONS_SQL,
                    &[
                        SqlVal::Text(key.to_owned()),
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
    let scope_raw = project_scope_with_key(
        req.project_key.as_deref(),
        req.project.as_deref(),
        req.repository.as_deref(),
        req.project_root.as_deref(),
        device_id,
    )
    .map_err(map_core_err)?
    .ok_or_else(|| MemoryError::bad_request("project or repository is required"))?;

    let now = clock.now_ms();
    let granted = meta
        .tx(|tx| {
            let scope = stored_scope(tx, scope_raw)?;
            let busy: Option<i64> = tx
                .query_opt(
                    "SELECT MAX(expires_at) FROM memory_dream_leases WHERE scope_key = ?1 AND released_at IS NULL AND expires_at > ?2",
                    &[SqlVal::Text(scope.key.clone()), SqlVal::Int(now)],
                )?
                .and_then(|r| r.get_opt_i64(0).ok().flatten());
            if let Some(expires_at) = busy {
                return Err(MemoryError::dream_busy(expires_at).into());
            }
            if auto {
                let completed: Option<i64> = tx
                    .query_opt(
                        "SELECT MAX(released_at) FROM memory_dream_leases WHERE scope_key = ?1 AND outcome = 'completed'",
                        &[SqlVal::Text(scope.key.clone())],
                    )?
                    .and_then(|r| r.get_opt_i64(0).ok().flatten());
                if let Some(retry_at) = completed
                    .map(|at| at + AUTO_COOLDOWN_MS)
                    .filter(|retry_at| now < *retry_at)
                {
                    return Err(MemoryError::dream_not_due("cooldown", Some(retry_at)).into());
                }
                let today = now - now.rem_euclid(DAY_MS);
                let granted = tx
                    .query_opt(
                        "SELECT COUNT(*) FROM memory_dream_leases l
                         WHERE l.scope_key = ?1 AND l.mode = 'auto' AND l.granted_at >= ?2
                           AND (l.outcome IS NOT 'aborted' OR EXISTS (SELECT 1 FROM memory_dream_batches b WHERE b.lease_id = l.id))",
                        &[SqlVal::Text(scope.key.clone()), SqlVal::Int(today)],
                    )?
                    .map(|r| r.get_i64(0))
                    .transpose()?
                    .unwrap_or(0);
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
                &[
                    SqlVal::Text(scope.key.clone()),
                    SqlVal::Text(scope.kind.clone()),
                    SqlVal::Text(scope.label.clone()),
                    SqlVal::Int(now),
                ],
            )?;
            let lease_id = new_dream_id(tx, id_gen, "memory_dream_leases")?;
            let leased_sessions: Vec<Leased> = sessions
                .iter()
                .map(|s| Leased {
                    id: s.id.clone(),
                    from_seq: s.from_seq,
                    to_seq: s.to_seq,
                })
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
                "INSERT INTO memory_dream_leases (id, scope_key, mode, device_id, session_id, granted_at, expires_at, sessions)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                &[
                    SqlVal::Text(lease.id.clone()),
                    SqlVal::Text(lease.scope.key.clone()),
                    SqlVal::Text(lease.mode.clone()),
                    SqlVal::Text(lease.device_id.clone()),
                    lease.session_id.clone().into(),
                    SqlVal::Int(lease.granted_at),
                    SqlVal::Int(lease.expires_at),
                    SqlVal::Text(sessions_json),
                ],
            )?;
            Ok(Granted { lease, sessions })
        })
        .map_err(MemoryError::from_tx)?;
    serde_json::to_value(&granted).map_err(|e| MemoryError::from_err(e.into()))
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

const BATCH_SELECT: &str = "SELECT b.id, b.lease_id, b.mode, b.at, b.device_id, b.session_id, b.dream_session_id,
    b.summary, b.sessions, b.changes, b.reverted_at, s.key, s.kind, s.label, b.commit_id
    FROM memory_dream_batches b JOIN memory_scopes s ON s.key = b.scope_key";

fn batch_from_row(r: &SqlRow) -> anyhow::Result<Batch> {
    Ok(Batch {
        id: r.get_str(0)?.to_owned(),
        lease_id: r.get_str(1)?.to_owned(),
        mode: r.get_str(2)?.to_owned(),
        at: r.get_i64(3)?,
        device_id: r.get_str(4)?.to_owned(),
        session_id: r.get_opt_str(5)?.map(str::to_owned),
        dream_session_id: r.get_opt_str(6)?.map(str::to_owned),
        summary: r.get_opt_str(7)?.map(str::to_owned),
        sessions: serde_json::from_str(r.get_str(8)?).unwrap_or_default(),
        changes: serde_json::from_str(r.get_str(9)?).unwrap_or_default(),
        reverted_at: r.get_opt_i64(10)?,
        scope: MemoryScope {
            key: r.get_str(11)?.to_owned(),
            kind: r.get_str(12)?.to_owned(),
            label: r.get_str(13)?.to_owned(),
        },
        commit_id: r.get_opt_str(14)?.map(str::to_owned),
    })
}

fn load_batch(r: &dyn MetaRead, id: &str) -> anyhow::Result<Option<Batch>> {
    let sql = format!("{BATCH_SELECT} WHERE b.id = ?1");
    r.query_opt(&sql, &[SqlVal::Text(id.to_owned())])?
        .map(|row| batch_from_row(&row))
        .transpose()
}

fn committed_batch(
    r: &dyn MetaRead,
    device: &str,
    lease_id: &str,
    commit_id: &str,
) -> anyhow::Result<Option<Batch>> {
    let sql = format!(
        "{BATCH_SELECT} WHERE b.lease_id = ?1 AND b.commit_id = ?2 AND b.device_id = ?3"
    );
    r.query_opt(
        &sql,
        &[
            SqlVal::Text(lease_id.to_owned()),
            SqlVal::Text(commit_id.to_owned()),
            SqlVal::Text(device.to_owned()),
        ],
    )?
    .map(|row| batch_from_row(&row))
    .transpose()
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
    for source in sources {
        let found = r.query_opt(
            "SELECT 1 FROM sessions s WHERE s.id = ?1 AND ?2 >= 0 AND ?2 < s.entry_count",
            &[
                SqlVal::Text(source.session_id.clone()),
                SqlVal::Int(source.seq),
            ],
        )?;
        if found.is_none() {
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
    let msg = err
        .body
        .get("message")
        .and_then(Value::as_str)
        .map(str::to_owned);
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
                let index = Index::new(&pinned_groups(
                    tx,
                    request_scopes(tx, Some(batch.scope.clone()))?,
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
            let budget = Budget::measure(tx, Some(project.clone()))?;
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
                            Some(&project),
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
            let index = Index::new(&pinned_groups(
                tx,
                request_scopes(tx, Some(project.clone()))?,
            )?);

            let mut kept = Vec::new();
            for leased in sessions {
                if tx
                    .query_opt(
                        "SELECT 1 FROM sessions WHERE id = ?1",
                        &[SqlVal::Text(leased.id.clone())],
                    )?
                    .is_some()
                {
                    kept.push(leased);
                }
            }
            for leased in &kept {
                tx.execute(
                    "INSERT INTO memory_checkpoints (scope_key, session_id, seq) VALUES (?1, ?2, ?3)
                     ON CONFLICT (scope_key, session_id) DO UPDATE SET seq = MAX(seq, excluded.seq)",
                    &[
                        SqlVal::Text(project.key.clone()),
                        SqlVal::Text(leased.id.clone()),
                        SqlVal::Int(leased.to_seq),
                    ],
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
                 (id, lease_id, scope_key, mode, at, device_id, session_id, dream_session_id, summary, sessions, changes, commit_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                &[
                    SqlVal::Text(batch.id.clone()),
                    SqlVal::Text(batch.lease_id.clone()),
                    SqlVal::Text(batch.scope.key.clone()),
                    SqlVal::Text(batch.mode.clone()),
                    SqlVal::Int(batch.at),
                    SqlVal::Text(batch.device_id.clone()),
                    batch.session_id.clone().into(),
                    batch.dream_session_id.clone().into(),
                    batch.summary.clone().into(),
                    SqlVal::Text(sessions_json),
                    SqlVal::Text(changes_json),
                    batch.commit_id.clone().into(),
                ],
            )?;
            Ok(Committed { batch, index })
        })
        .map_err(MemoryError::from_tx)?;

    serde_json::to_value(&committed).map_err(|e| MemoryError::from_err(e.into()))
}

// =========================================================================
// Owner routes
// =========================================================================

pub fn handle_owner_scopes<M: Meta>(meta: &M) -> Result<Value, MemoryError> {
    let summaries = meta
        .read(|r| {
            let rows = r.query(
                "SELECT s.key, s.kind, s.label, s.updated_at
                 FROM memory_scopes s ORDER BY s.kind != 'user', s.label, s.key",
                &[],
            )?;
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let scope = MemoryScope {
                    key: row.get_str(0)?.to_owned(),
                    kind: row.get_str(1)?.to_owned(),
                    label: row.get_str(2)?.to_owned(),
                };
                let updated_at = row.get_opt_i64(3)?;
                let pinned = pinned_notes(r, &scope.key)?;
                let pinned_count = pinned.len() as i64;
                let archival_count = archival_count(r, &scope.key)? as i64;
                let note_count = pinned_count + archival_count;
                let rendered = render_index(&[(scope.clone(), pinned)]);
                out.push(ScopeSummary {
                    scope,
                    note_count,
                    pinned_count,
                    archival_count,
                    index_bytes: rendered.len(),
                    index_lines: rendered.lines().count(),
                    limit_bytes: LIMIT_BYTES,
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
            if r.query_opt(
                "SELECT 1 FROM memory_scopes WHERE key = ?1",
                &[SqlVal::Text(key.to_owned())],
            )?
            .is_none()
            {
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
            let rows = r.query(
                "SELECT revision, action, category, title, hook, body, at, device_id, session_id, reason, provenance, sources, batch_id, tier
                 FROM memory_revisions WHERE note_id = ?1 ORDER BY revision ASC",
                &[SqlVal::Text(note_id.to_owned())],
            )?;
            let revs: Vec<Revision> = rows
                .iter()
                .map(|row| {
                    Ok(Revision {
                        revision: row.get_i64(0)?,
                        action: row.get_str(1)?.to_owned(),
                        category: row.get_str(2)?.to_owned(),
                        title: row.get_str(3)?.to_owned(),
                        hook: row.get_str(4)?.to_owned(),
                        body: row.get_str(5)?.to_owned(),
                        at: row.get_i64(6)?,
                        device_id: row.get_opt_str(7)?.map(str::to_owned),
                        session_id: row.get_opt_str(8)?.map(str::to_owned),
                        reason: row.get_opt_str(9)?.map(str::to_owned),
                        provenance: row.get_str(10)?.to_owned(),
                        sources: sources_column(row.get_str(11)?),
                        batch_id: row.get_opt_str(12)?.map(str::to_owned),
                        tier: row.get_str(13)?.to_owned(),
                    })
                })
                .collect::<anyhow::Result<_>>()?;
            Ok(Some(revs))
        })
        .map_err(MemoryError::from_err)?
        .ok_or_else(MemoryError::not_found)?;
    Ok(json!({ "revisions": revisions }))
}

pub fn handle_list_batches<M: Meta>(meta: &M, scope_key: &str) -> Result<Value, MemoryError> {
    let batches = meta
        .read(|r| {
            if r.query_opt(
                "SELECT 1 FROM memory_scopes WHERE key = ?1",
                &[SqlVal::Text(scope_key.to_owned())],
            )?
            .is_none()
            {
                return Ok(None);
            }
            let sql = format!(
                "{BATCH_SELECT} WHERE b.scope_key = ?1 ORDER BY b.at DESC, b.id DESC"
            );
            let rows = r.query(&sql, &[SqlVal::Text(scope_key.to_owned())])?;
            let list = rows
                .iter()
                .map(batch_from_row)
                .collect::<anyhow::Result<Vec<_>>>()?;
            Ok(Some(list))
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
