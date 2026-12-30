use anyhow::{Context, anyhow, bail};
use serde_json::Value;

use super::extract::{CompactLink, synthesize_compact_link_json};
use super::parse::{FOLD_TEXT_INLINE_LIMIT, str_field, string_field};
use super::session::{move_child_count, named_parent, retract_unsearchable_subtree};
use crate::catalog::{self, FOLD_MAX_BYTES, assert_fold_bound};
use crate::pdx::{
    HerderFoldCheckpoint, PdxFoldCheckpoint, RunProgressState, SessionFoldCheckpoint,
};
use crate::redact::json::escaped_json_len;
use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx};
use crate::util::{
    basename, canonicalize_project_root, cut_bytes, cut_chars, is_canonical_project_key,
    local_project_key, repo_project_key, valid_project, valid_repository,
};
use crate::{CoreError, CoreResult};

// ============================================================================
// FoldState (< 16 KiB invariant) & Stream Metadata Derivation
// ============================================================================

#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, PartialEq)]
pub enum FoldState {
    Session(SessionFoldCheckpoint),
    Herder(HerderFoldCheckpoint),
}

impl FoldState {
    pub fn new_session(session_id: String, device: String) -> Self {
        Self::Session(SessionFoldCheckpoint {
            session_id,
            device,
            kind: "agent".to_owned(),
            project: None,
            project_key: None,
            is_child_link: false,
            entry_kind: None,
            cwd: None,
            name: None,
            title: None,
            first_prompt: None,
            version: None,
            header_parent: None,
            started_at: None,
            last_at: 0,
            entry_count: 0,
            turn_count: 0,
            models: Vec::new(),
            tokens: [0; 4],
            recorded_cost: 0.0,
            parent_session_id: None,
            link: None,
            child_count: 0,
            herder_run_id: None,
            repository: None,
            open_turn: None,
            run_in_progress: false,
            run_progress: RunProgressState::default(),
            last_llm_timing: None,
        })
    }

    pub fn new_herder(run_id: String, device: String) -> Self {
        Self::Herder(HerderFoldCheckpoint {
            run_id,
            device,
            repo: None,
            project_key: None,
            repo_path: None,
            title: None,
            base: None,
            session_id: None,
            status: "drafting".to_owned(),
            verdict: None,
            goal_sha256: None,
            plan_sha256: None,
            goal_approved: false,
            delivered: false,
            finished_status: None,
            started_at: None,
            last_at: 0,
            event_count: 0,
            step_count: 0,
            open_steps: Vec::new(),
        })
    }

    pub fn to_checkpoint(&self) -> PdxFoldCheckpoint {
        match self {
            Self::Session(s) => PdxFoldCheckpoint::Session(s.clone()),
            Self::Herder(h) => PdxFoldCheckpoint::Herder(h.clone()),
        }
    }

    pub fn from_checkpoint(cp: PdxFoldCheckpoint) -> Self {
        match cp {
            PdxFoldCheckpoint::Session(s) => Self::Session(s),
            PdxFoldCheckpoint::Herder(h) => Self::Herder(h),
        }
    }

    /// Serializes `FoldState` for `streams.fold`, enforcing `< FOLD_MAX_BYTES` (`16 KiB`).
    /// Spills `open_turn.user_text` / `open_turn.final_text` to their `PdxSpillRef`s if inline
    /// text exceeds `FOLD_TEXT_INLINE_LIMIT` or total encoded size approaches 16 KiB. A session
    /// link that still does not fit is replaced by its compact form and, if that does not fit
    /// either, left out: `session_links` keeps the full one, and the next fold reads it there.
    pub fn encode_bounded(&mut self) -> CoreResult<Vec<u8>> {
        if let Self::Session(s) = self
            && let Some(turn) = &mut s.open_turn
        {
            if turn.user_text.len() > FOLD_TEXT_INLINE_LIMIT {
                if turn.user_text_spill.is_some() {
                    turn.user_text = cut_chars(&turn.user_text, 200).to_owned();
                } else {
                    turn.user_text = cut_chars(&turn.user_text, FOLD_TEXT_INLINE_LIMIT).to_owned();
                }
            }
            if turn
                .final_text
                .as_ref()
                .is_some_and(|t| t.len() > FOLD_TEXT_INLINE_LIMIT)
            {
                if turn.final_text_spill.is_some() {
                    turn.final_text = None;
                } else if let Some(t) = &mut turn.final_text {
                    *t = cut_chars(t, FOLD_TEXT_INLINE_LIMIT).to_owned();
                }
            }
        }
        let mut encoded = crate::pdx::encode_fold_checkpoint(&self.to_checkpoint())?;
        if encoded.len() >= FOLD_MAX_BYTES {
            // Emergency trim of spillable inline turn text / link JSON or Herder open_steps.
            match self {
                Self::Session(s) => {
                    if let Some(turn) = &mut s.open_turn {
                        if turn.user_text_spill.is_some() {
                            turn.user_text.clear();
                        } else {
                            turn.user_text = cut_chars(&turn.user_text, 200).to_owned();
                        }
                        turn.final_text = None;
                    }
                    encoded = crate::pdx::encode_fold_checkpoint(&PdxFoldCheckpoint::Session(
                        s.clone(),
                    ))?;
                    if encoded.len() >= FOLD_MAX_BYTES {
                        s.link = s.link.as_deref().and_then(compact_checkpoint_link);
                        encoded = crate::pdx::encode_fold_checkpoint(&PdxFoldCheckpoint::Session(
                            s.clone(),
                        ))?;
                    }
                    if encoded.len() >= FOLD_MAX_BYTES {
                        s.link = None;
                        encoded = crate::pdx::encode_fold_checkpoint(&PdxFoldCheckpoint::Session(
                            s.clone(),
                        ))?;
                    }
                }
                Self::Herder(h) => {
                    // 1. Evict any non-running (completed/failed/stopped) steps first.
                    h.open_steps.retain(|st| st.status == "running");
                    encoded = crate::pdx::encode_fold_checkpoint(&PdxFoldCheckpoint::Herder(
                        h.clone(),
                    ))?;
                    // 2. If concurrent running steps still exceed 16 KiB, evict oldest open_steps
                    //    (complete step state remains authoritative in `herder_steps` SQLite table).
                    while encoded.len() >= FOLD_MAX_BYTES && !h.open_steps.is_empty() {
                        let drop_n = (h.open_steps.len() / 2).max(1);
                        h.open_steps.drain(..drop_n);
                        encoded = crate::pdx::encode_fold_checkpoint(&PdxFoldCheckpoint::Herder(
                            h.clone(),
                        ))?;
                    }
                    // 3. Final defensive bound on run-level strings if open_steps is already empty.
                    if encoded.len() >= FOLD_MAX_BYTES {
                        if let Some(t) = &mut h.title {
                            *t = cut_chars(t, 200).to_owned();
                        }
                        if let Some(rp) = &mut h.repo_path {
                            *rp = cut_chars(rp, 200).to_owned();
                        }
                        encoded = crate::pdx::encode_fold_checkpoint(&PdxFoldCheckpoint::Herder(
                            h.clone(),
                        ))?;
                    }
                }
            }
        }
        assert_fold_bound(&encoded)?;
        Ok(encoded)
    }

    pub fn decode(bytes: &[u8]) -> CoreResult<Self> {
        Ok(Self::from_checkpoint(crate::pdx::decode_fold_checkpoint(
            bytes,
        )?))
    }
}

/// Bound of [`compact_checkpoint_link`], serialized.
const COMPACT_LINK_MAX_BYTES: usize = 4 * 1024;
const COMPACT_LINK_DESCRIPTION_CHARS: usize = 512;
/// As the column `session_links.agent_type`. No private agent type is nearly as long.
const COMPACT_LINK_AGENT_TYPE_BYTES: usize = 256;

/// What later code reads of a session link, in at most `COMPACT_LINK_MAX_BYTES`. It is private if
/// and only if the full link is, whatever the lengths of its values. The other values take what
/// room there is in the order below: a name is kept whole or left out, since a cut one would name
/// something else, and only what the UI shows is cut.
fn compact_checkpoint_link(link_json: &str) -> Option<String> {
    let full: Value = serde_json::from_str(link_json).ok()?;
    let herder = full.get("herder").unwrap_or(&Value::Null);
    let mut link = CompactLink {
        agent_type: str_field(&full, "agentType")
            .map(|t| cut_bytes(t, COMPACT_LINK_AGENT_TYPE_BYTES)),
        foreman_arena: full.get("foremanArena").and_then(Value::as_bool) == Some(true),
        ..CompactLink::default()
    };
    let used = synthesize_compact_link_json(&link).len() + r#","herder":{}"#.len();
    let mut room = Room(COMPACT_LINK_MAX_BYTES - used);

    let parent_id = str_field(&full, "parentSessionId");
    link.parent_session_id = room.whole("parentSessionId", parent_id);
    if parent_id.is_none() {
        let file = str_field(&full, "parentSessionFile");
        link.parent_session_file = room.whole("parentSessionFile", file);
    }
    link.herder_repo = room.whole("repo", str_field(herder, "repo"));
    link.herder_run_id = room.whole("runId", str_field(herder, "runId"));
    link.herder_step_key = room.whole("stepKey", str_field(herder, "stepKey"));
    link.parent_tool_call_id =
        room.whole("parentToolCallId", str_field(&full, "parentToolCallId"));

    link.kind = room.cut("kind", str_field(&full, "kind"));
    link.herder_role = room.cut("role", str_field(herder, "role"));
    let description = str_field(&full, "description")
        .map(|d| cut_chars(d, COMPACT_LINK_DESCRIPTION_CHARS));
    link.description = room.cut("description", description);
    link.herder_task = room.cut("task", str_field(herder, "task"));
    Some(synthesize_compact_link_json(&link))
}

/// The bytes that are left for more fields of a serialized JSON object.
struct Room(usize);

impl Room {
    /// Takes the room of the whole field, or leaves the field out.
    fn whole<'a>(&mut self, key: &str, value: Option<&'a str>) -> Option<&'a str> {
        let value = value?;
        self.0 = self.0.checked_sub(Self::overhead(key) + escaped_json_len(value))?;
        Some(value)
    }

    /// Cuts the value to the room that is left.
    fn cut<'a>(&mut self, key: &str, value: Option<&'a str>) -> Option<&'a str> {
        let value = value?;
        let max = self.0.checked_sub(Self::overhead(key))?;
        let mut len = escaped_json_len("");
        let end = value.char_indices().find_map(|(i, c)| {
            len += escaped_json_len(c.encode_utf8(&mut [0; 4])) - escaped_json_len("");
            (len > max).then_some(i)
        });
        let value = match end {
            None => value,
            Some(0) => return None,
            Some(end) => &value[..end],
        };
        self.whole(key, Some(value))
    }

    /// The key in its quotes, the colon, and a comma.
    fn overhead(key: &str) -> usize {
        escaped_json_len(key) + 2
    }
}

/// Reads the full link of a child session from `session_links`. The checkpoint holds a compact one
/// if the full one was too large, or none, and neither may decide about the parent, the project, or
/// the row. Without a stored copy, the link of the checkpoint stays.
///
/// An earlier build that had dropped the link lost the parent too at the next header line, so the
/// parent is taken from the full link again. When that changes it, the caller has to move the child
/// count, write the row, and retract what a private parent keeps out of the search index.
pub(super) fn restore_session_link(
    r: &dyn MetaRead,
    sid: i64,
    s: &mut SessionFoldCheckpoint,
) -> CoreResult<()> {
    if s.is_child_link
        && let Some((data, herder_run_id)) = catalog::get_session_link_entry(r, sid)?
    {
        s.link = Some(data);
        s.herder_run_id = s.herder_run_id.take().or(herder_run_id);
        s.parent_session_id = named_parent(s);
    }
    Ok(())
}

fn parse_meta(meta_json: Option<&str>) -> Value {
    meta_json
        .and_then(|m| serde_json::from_str(m).ok())
        .unwrap_or(Value::Null)
}

fn compute_project_key_common(
    meta: &Value,
    repo_key: Option<String>,
    device: &str,
    fallback_root: Option<&str>,
    fallback_name: Option<&str>,
) -> Option<String> {
    if let Some(pk) = str_field(meta, "projectKey").filter(|k| is_canonical_project_key(k)) {
        return Some(pk.to_owned());
    }
    if let Some(rk) = repo_key {
        return Some(rk);
    }
    if device.is_empty() {
        return None;
    }
    if let Some(r) = str_field(meta, "projectRoot")
        .or(fallback_root)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(local_project_key(device, &canonicalize_project_root(r)));
    }
    fallback_name
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(|p| local_project_key(device, p))
}

fn is_valid_logical_project_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.contains("..")
        && !id
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '\\' | ':'))
}

/// Extracts tri-state logical `Project` binding from `streams.meta` JSON:
/// - `meta.projectId = "proj_b"` -> `(Some("proj_b"), true)` (explicitly bound to logical Project B)
/// - `meta.projectId = null` -> `(None, true)` (explicitly Unscoped; never falls back to default repo Project)
/// - `meta.projectId` omitted / invalid / `kind == "conversation"` -> `(None, false)` (legacy unbound)
pub fn compute_session_project_binding(
    kind: &str,
    meta_json: Option<&str>,
) -> (Option<String>, bool) {
    if kind == "conversation" {
        return (None, false);
    }
    let meta = parse_meta(meta_json);
    let Some(obj) = meta.as_object() else {
        return (None, false);
    };
    match obj.get("projectId") {
        None => (None, false),
        Some(Value::Null) => (None, true),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            let clean = trimmed.strip_prefix("project:").unwrap_or(trimmed);
            if is_valid_logical_project_id(clean) {
                (Some(clean.to_owned()), true)
            } else {
                (None, false)
            }
        }
        Some(_) => (None, false),
    }
}

pub fn compute_session_kind(meta_json: Option<&str>, entry_kind: Option<&str>) -> &'static str {
    if entry_kind == Some("conversation")
        || str_field(&parse_meta(meta_json), "kind") == Some("conversation")
    {
        "conversation"
    } else {
        "agent"
    }
}

pub fn compute_session_project(
    meta_json: Option<&str>,
    link_json: Option<&str>,
    cwd: Option<&str>,
) -> Option<String> {
    let kind = compute_session_kind(meta_json, None);
    compute_session_project_for_kind(kind, meta_json, link_json, cwd)
}

/// Derives `sessions.project` display name, strictly skipping `cwd.map(basename)` fallback
/// whenever explicit `kind == "conversation"` (RFC-008 §4.1.2).
pub fn compute_session_project_for_kind(
    kind: &str,
    meta_json: Option<&str>,
    link_json: Option<&str>,
    cwd: Option<&str>,
) -> Option<String> {
    if kind == "conversation" {
        return None;
    }
    let meta = parse_meta(meta_json);
    let link: Option<Value> = link_json.and_then(|l| serde_json::from_str(l).ok());
    str_field(&meta, "project")
        .filter(|p| valid_project(p))
        .or_else(|| {
            link.as_ref()
                .and_then(|l| l.get("herder"))
                .and_then(|h| str_field(h, "repo"))
                .map(basename)
        })
        .or_else(|| cwd.map(basename))
        .map(str::to_owned)
}

pub fn compute_session_repository(meta_json: Option<&str>) -> Option<String> {
    string_field(&parse_meta(meta_json), "repository").filter(|r| valid_repository(r))
}

/// Computes canonical `project_key` for a session before applying `project_key_rebinds`:
/// - `kind == "conversation"` -> `None`
/// - explicit canonical `meta.projectKey` / `meta.project_key`
/// - `repo:<normalized-url>` when a valid Git remote `repository` is present
/// - `local:<node_id>:<sha256_16(canonical_root)>` for remote-less directories (`projectRoot` or `cwd`)
pub fn compute_session_project_key(
    kind: &str,
    meta_json: Option<&str>,
    repository: Option<&str>,
    device: &str,
    cwd: Option<&str>,
    project: Option<&str>,
) -> Option<String> {
    if kind == "conversation" {
        return None;
    }
    let meta = parse_meta(meta_json);
    compute_project_key_common(
        &meta,
        repository.and_then(repo_project_key),
        device,
        cwd,
        project,
    )
}

pub fn compute_herder_repo(meta_json: Option<&str>, repo_path: Option<&str>) -> Option<String> {
    let meta = parse_meta(meta_json);
    str_field(&meta, "repo")
        .filter(|r| valid_project(r))
        .or_else(|| repo_path.map(basename))
        .map(str::to_owned)
}

pub fn compute_herder_project_key(
    meta_json: Option<&str>,
    device: &str,
    repo_path: Option<&str>,
    repo: Option<&str>,
) -> Option<String> {
    let meta = parse_meta(meta_json);
    let repo_key = str_field(&meta, "repository")
        .filter(|r| valid_repository(r))
        .and_then(repo_project_key);
    compute_project_key_common(&meta, repo_key, device, repo_path, repo)
}

pub(super) fn recompute_session_meta_fields(
    tx: &dyn MetaRead,
    meta_json: Option<&str>,
    s: &mut SessionFoldCheckpoint,
) -> CoreResult<()> {
    s.kind = compute_session_kind(meta_json, s.entry_kind.as_deref()).to_owned();
    s.project =
        compute_session_project_for_kind(&s.kind, meta_json, s.link.as_deref(), s.cwd.as_deref());
    s.repository = (s.kind != "conversation")
        .then(|| compute_session_repository(meta_json))
        .flatten();
    s.project_key = compute_session_project_key(
        &s.kind,
        meta_json,
        s.repository.as_deref(),
        &s.device,
        s.cwd.as_deref(),
        s.project.as_deref(),
    )
    .map(|k| catalog::resolve_project_key_rebind(tx, &k))
    .transpose()?;
    Ok(())
}

pub(super) fn recompute_herder_meta_fields(
    tx: &dyn MetaRead,
    meta_json: Option<&str>,
    h: &mut HerderFoldCheckpoint,
) -> CoreResult<()> {
    h.repo = compute_herder_repo(meta_json, h.repo_path.as_deref());
    h.project_key = compute_herder_project_key(
        meta_json,
        &h.device,
        h.repo_path.as_deref(),
        h.repo.as_deref(),
    )
    .map(|k| catalog::resolve_project_key_rebind(tx, &k))
    .transpose()?;
    Ok(())
}

/// Refreshes metadata-only changes (`kind`, `project`, `project_key`, `repository`, `repo`) when `lines.is_empty() && meta_changed`.
/// The row of a child session also gets its stored link and the parent that it names back.
pub fn refresh_stream_meta(
    tx: &mut dyn MetaTx,
    stream_id: i64,
    meta_json: Option<&str>,
    fold: &mut FoldState,
    now_ms: i64,
) -> CoreResult<()> {
    match fold {
        FoldState::Session(s) => {
            let prev_parent = s.parent_session_id.clone();
            restore_session_link(tx, stream_id, s)?;
            recompute_session_meta_fields(tx, meta_json, s)?;
            let (project_id, project_id_explicit) =
                compute_session_project_binding(&s.kind, meta_json);
            if write_session_meta(
                tx,
                stream_id,
                prev_parent.as_deref(),
                s,
                project_id.as_deref(),
                project_id_explicit,
            )? {
                retract_unsearchable_subtree(tx, &s.session_id, now_ms)?;
            }
        }
        FoldState::Herder(h) => {
            recompute_herder_meta_fields(tx, meta_json, h)?;
            tx.execute(
                "UPDATE herder_runs SET repo = ?2, project_key = ?3 WHERE rid = ?1",
                sql_params!(stream_id, h.repo.as_deref(), h.project_key.as_deref()),
            )?;
        }
    }
    Ok(())
}

/// Writes the row after [`restore_session_link`], and the child counts of the parent before it and
/// of the one now. Returns whether the row has another parent than before.
fn write_session_meta(
    tx: &mut dyn MetaTx,
    sid: i64,
    prev_parent: Option<&str>,
    s: &SessionFoldCheckpoint,
    project_id: Option<&str>,
    project_id_explicit: bool,
) -> CoreResult<bool> {
    tx.execute(
        "UPDATE sessions SET kind = ?2, project = ?3, project_key = ?4, repository = ?5,
            link = COALESCE(?6, link), herder_run_id = COALESCE(?7, herder_run_id),
            project_id = ?8, project_id_explicit = ?9
         WHERE sid = ?1",
        sql_params!(
            sid,
            &s.kind,
            s.project.as_deref(),
            s.project_key.as_deref(),
            s.repository.as_deref(),
            s.link.as_deref(),
            s.herder_run_id.as_deref(),
            project_id,
            project_id_explicit,
        ),
    )?;
    if !s.is_child_link {
        return Ok(false);
    }
    let parent = s.parent_session_id.as_deref();
    move_child_count(tx, prev_parent, parent)?;
    let moved = tx.execute(
        "UPDATE sessions SET parent_session_id = ?2
         WHERE sid = ?1 AND parent_session_id IS NOT ?2",
        sql_params!(sid, parent),
    )?;
    Ok(moved > 0)
}

/// Repairs a child session whose link an earlier build dropped: its row and its checkpoint get the
/// link back from `session_links`, and the project and the parent that follow from it. The counts of
/// the parents and the search index follow as after a link line. The child of a deleted parent is
/// not deleted here, but by the next batch.
///
/// `StorageInconsistency` means that this session cannot be restored and that nothing was written.
/// After any other error the transaction must be rolled back.
pub fn restore_dropped_session_link(tx: &mut dyn MetaTx, sid: i64) -> CoreResult<()> {
    let (prev_parent, row, project_id, project_id_explicit, bytes) =
        read_restored_session(tx, sid)
            .map_err(|e| CoreError::StorageInconsistency(format!("link of session {sid}: {e:#}")))?;

    let moved = write_session_meta(
        tx,
        sid,
        prev_parent.as_deref(),
        &row,
        project_id.as_deref(),
        project_id_explicit,
    )?;
    tx.execute("UPDATE streams SET fold = ?2 WHERE id = ?1", sql_params!(sid, bytes.as_slice()))?;
    if moved && catalog::is_session_unsearchable(tx, sid)? {
        let now_ms = sqlite_now_ms(tx)?;
        retract_unsearchable_subtree(tx, &row.session_id, now_ms)?;
    }
    Ok(())
}

/// The parent that a session had without its link, and its row and its checkpoint with it.
#[allow(clippy::type_complexity)]
fn read_restored_session(
    r: &dyn MetaRead,
    sid: i64,
) -> anyhow::Result<(Option<String>, SessionFoldCheckpoint, Option<String>, bool, Vec<u8>)> {
    let stream = catalog::get_stream_by_id(r, sid)?.context("no stream")?;
    let bytes = stream.fold.context("no checkpoint")?;
    let mut fold =
        FoldState::decode(&bytes).map_err(|e| anyhow!("the checkpoint cannot be read: {e}"))?;
    let FoldState::Session(s) = &mut fold else {
        bail!("the checkpoint is not one of a session");
    };
    let prev_parent = s.parent_session_id.clone();
    restore_session_link(r, sid, s)?;
    if s.link.is_none() {
        bail!("no stored copy");
    }
    recompute_session_meta_fields(r, stream.meta.as_deref(), s)?;
    let (project_id, project_id_explicit) =
        compute_session_project_binding(&s.kind, stream.meta.as_deref());
    let row = s.clone();
    Ok((prev_parent, row, project_id, project_id_explicit, fold.encode_bounded()?))
}

/// The time for a pass that is given no clock.
fn sqlite_now_ms(r: &dyn MetaRead) -> CoreResult<i64> {
    r.query_scalar("SELECT CAST(strftime('%s', 'now') AS INTEGER) * 1000", &[])?
        .ok_or_else(|| CoreError::Internal(anyhow!("SQLite tells no time")))
}
