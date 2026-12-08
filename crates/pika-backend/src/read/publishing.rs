use std::collections::{BTreeMap, BTreeSet};

use pika_core::catalog::{self, get_published_projects, set_published_projects};
use pika_core::gc::{ProjectNameResolution, resolve_project_name};
use pika_core::sql_params;
use pika_core::traits::{Clock, Meta, MetaRead, MetaReadExt};
use pika_core::util::{self, format_iso_ms};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{ReadError, bad_read};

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

fn display_name_for_project_key(key: &str) -> String {
    if let Some(url) = key.strip_prefix("repo:") {
        util::repository_label(url)
    } else {
        key.to_owned()
    }
}

fn load_publishing_conflicts_tx(tx: &dyn MetaRead) -> anyhow::Result<Vec<PublishingConflict>> {
    Ok(catalog::list_published_project_conflicts(tx)?
        .into_iter()
        .map(|c| PublishingConflict {
            legacy_name: c.legacy_name,
            candidates: c.candidates,
            detected_at: format_iso_ms(c.detected_at),
        })
        .collect())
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

    let conflicts = load_publishing_conflicts_tx(tx)?;

    Ok(Publishing {
        projects,
        conflicts,
    })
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
            return Err(bad_read("invalid projectKey"));
        }
    } else if let Some(p) = legacy_project {
        if p.trim().is_empty() || p != p.trim() || p.chars().any(char::is_control) {
            return Err(bad_read("invalid project name"));
        }
    } else {
        return Err(bad_read("projectKey or project is required"));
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
        let conflicts = load_publishing_conflicts_tx(tx)?;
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
        return Err(bad_read("legacyName is required"));
    }
    for pk in &req.project_keys {
        if !util::valid_project_key(pk) {
            return Err(bad_read(format!("invalid projectKey: {pk}")));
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
        return Err(bad_read("fromKey must be a local project key"));
    }
    if !util::is_canonical_repo_project_key(&to_key) {
        return Err(bad_read("toKey must be a canonical repo:<url> project key"));
    }
    let now_ms = clock.now_ms();
    let repo_label = display_name_for_project_key(&to_key);

    meta.tx(|tx| {
        catalog::upsert_project_key_rebind(tx, &from_key, &to_key, now_ms)?;
        // Collapse any existing chains pointing to `from_key`.
        tx.execute(
            "UPDATE project_key_rebinds SET to_key = ?2, rebound_at = ?3 WHERE to_key = ?1",
            sql_params!(&from_key, &to_key, now_ms),
        )?;

        let mut rebound_sessions = tx.execute(
            "UPDATE sessions SET project_key = ?2 WHERE project_key = ?1",
            sql_params!(&from_key, &to_key),
        )? as u64;
        if let Some((legacy_proj, legacy_dev)) = from_key
            .strip_prefix("local:")
            .and_then(|rest| rest.rsplit_once('@'))
        {
            rebound_sessions += tx.execute(
                "UPDATE sessions SET project_key = ?3
                 WHERE device = ?1 AND project = ?2 AND (project_key IS NULL OR project_key = '')",
                sql_params!(legacy_dev, legacy_proj, &to_key),
            )? as u64;
        }

        let rebound_herder_runs = tx.execute(
            "UPDATE herder_runs SET project_key = ?2 WHERE project_key = ?1",
            sql_params!(&from_key, &to_key),
        )? as u64;

        tx.execute(
            "UPDATE node_agents SET project_key = ?2, updated_at = ?3 WHERE project_key = ?1",
            sql_params!(&from_key, &to_key, now_ms),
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
            sql_params!(&from_key),
        )? {
            let mut c = old_scope.cursor();
            let (old_kind, old_label, old_created) = (c.str()?, c.str()?, c.take::<i64>()?);
            let target_label = if repo_label.is_empty() {
                old_label
            } else {
                &repo_label
            };
            if tx.exists(
                "SELECT 1 FROM memory_scopes WHERE key = ?1",
                sql_params!(&to_key),
            )? {
                tx.execute(
                    "UPDATE memory_scopes SET updated_at = ?2 WHERE key = ?1",
                    sql_params!(&to_key, now_ms),
                )?;
            } else {
                tx.execute(
                    "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                    sql_params!(&to_key, old_kind, target_label, old_created, now_ms),
                )?;
            }

            for sql in [
                "UPDATE memory_notes SET scope_key = ?2 WHERE scope_key = ?1",
                "UPDATE memory_dream_leases SET scope_key = ?2 WHERE scope_key = ?1",
                "UPDATE memory_dream_batches SET scope_key = ?2 WHERE scope_key = ?1",
            ] {
                tx.execute(sql, sql_params!(&from_key, &to_key))?;
            }
            for cp in tx.query(
                "SELECT session_id, seq FROM memory_checkpoints WHERE scope_key = ?1",
                sql_params!(&from_key),
            )? {
                tx.execute(
                    "INSERT INTO memory_checkpoints (scope_key, session_id, seq) VALUES (?1, ?2, ?3)
                     ON CONFLICT(scope_key, session_id) DO UPDATE SET seq = MAX(memory_checkpoints.seq, excluded.seq)",
                    sql_params!(&to_key, cp.get_str(0)?, cp.get_i64(1)?),
                )?;
            }
            tx.execute(
                "DELETE FROM memory_checkpoints WHERE scope_key = ?1",
                sql_params!(&from_key),
            )?;
            tx.execute(
                "DELETE FROM memory_scopes WHERE key = ?1",
                sql_params!(&from_key),
            )?;
            rebound_memory_scopes = 1;
        }

        // Update project room key if a room existed for `from_key` and none exists for `to_key`.
        if !tx.exists(
            "SELECT 1 FROM relay_rooms WHERE project_key = ?1",
            sql_params!(&to_key),
        )? {
            tx.execute(
                "UPDATE relay_rooms SET project_key = ?2 WHERE project_key = ?1",
                sql_params!(&from_key, &to_key),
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
        let mut sources = tx.query_map(
            "SELECT DISTINCT node_id, project_root, project_key, project_name
             FROM node_agents
             WHERE kind = 'agent' AND project_key LIKE 'repo:%'
               AND project_root IS NOT NULL AND project_root <> ''
             LIMIT 500",
            &[],
            |r| {
                let mut c = r.cursor();
                Ok((
                    c.take::<String>()?,
                    c.take::<String>()?,
                    c.take::<String>()?,
                    c.take::<Option<String>>()?,
                ))
            },
        )?;
        // Also inspect ingested coding sessions so pure CLI `git remote add origin ...` flows
        // surface an Adopt Local Project hint even before `agent.upsert` arrives.
        sources.extend(tx.query_map(
            "SELECT DISTINCT device, cwd, project_key, project
             FROM sessions
             WHERE kind = 'agent' AND project_key LIKE 'repo:%'
               AND cwd IS NOT NULL AND cwd <> ''
             LIMIT 500",
            &[],
            |r| {
                let cwd = r.get_str(1)?;
                let root = util::worktree_root(cwd).unwrap_or(cwd).to_owned();
                Ok((
                    r.get_str(0)?.to_owned(),
                    root,
                    r.get_str(2)?.to_owned(),
                    r.get_opt_str(3)?.map(str::to_owned),
                ))
            },
        )?);
        let mut seen: BTreeSet<(String, String)> = BTreeSet::new();
        let mut items: Vec<AdoptLocalCandidate> = Vec::new();
        for (node_id, project_root, to_key, project_name) in sources {
            let from_key = util::local_project_key(&node_id, &project_root);
            if !seen.insert((from_key.clone(), to_key.clone()))
                || tx.exists(
                    "SELECT 1 FROM project_key_rebinds WHERE from_key = ?1",
                    sql_params!(&from_key),
                )?
            {
                continue;
            }
            let session_count = tx.query_count(
                "SELECT COUNT(*) FROM sessions WHERE project_key = ?1",
                sql_params!(&from_key),
            )?;
            let herder_run_count = tx.query_count(
                "SELECT COUNT(*) FROM herder_runs WHERE project_key = ?1",
                sql_params!(&from_key),
            )?;
            let has_memory = tx.exists(
                "SELECT 1 FROM memory_scopes WHERE kind = 'project' AND key = ?1",
                sql_params!(&from_key),
            )?;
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
