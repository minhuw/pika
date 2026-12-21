use serde_json::Value;

use super::parse::{FOLD_TEXT_INLINE_LIMIT, str_field, string_field};
use crate::CoreResult;
use crate::catalog::{self, FOLD_MAX_BYTES, assert_fold_bound};
use crate::pdx::{
    HerderFoldCheckpoint, PdxFoldCheckpoint, RunProgressState, SessionFoldCheckpoint,
};
use crate::sql_params;
use crate::traits::{MetaRead, MetaTx};
use crate::util::{
    basename, canonicalize_project_root, cut_chars, is_canonical_project_key, local_project_key,
    repo_project_key, valid_project, valid_repository,
};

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
    /// text exceeds `FOLD_TEXT_INLINE_LIMIT` or total encoded size approaches 16 KiB.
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
pub fn refresh_stream_meta(
    tx: &mut dyn MetaTx,
    stream_id: i64,
    meta_json: Option<&str>,
    fold: &mut FoldState,
) -> CoreResult<()> {
    match fold {
        FoldState::Session(s) => {
            recompute_session_meta_fields(tx, meta_json, s)?;
            tx.execute(
                "UPDATE sessions SET kind = ?2, project = ?3, project_key = ?4, repository = ?5 WHERE sid = ?1",
                sql_params!(
                    stream_id,
                    &s.kind,
                    s.project.as_deref(),
                    s.project_key.as_deref(),
                    s.repository.as_deref(),
                ),
            )?;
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
