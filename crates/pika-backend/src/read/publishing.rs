use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use pika_core::catalog::{
    self, HIDDEN_SESSION_IDS_SQL, chunk_params, get_published_projects, placeholders,
    set_published_projects,
};
use pika_core::sql_params;
use pika_core::traits::{Clock, Meta, MetaRead, MetaReadExt, SqlVal};
use pika_core::util;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{ReadError, bad_read};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Publishing {
    pub projects: Vec<PublishingProject>,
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

fn build_publishing_tx(tx: &dyn MetaRead) -> anyhow::Result<Publishing> {
    let selected = get_published_projects(tx)?;
    // Group strictly by canonical `project_key`. Conversations (`project_key IS NULL`) are excluded.
    let mut entries: BTreeMap<String, (String, i64, i64)> = BTreeMap::new();
    let pub_sql = format!(
        "SELECT project_key,
                MAX(COALESCE(NULLIF(project, ''), project_key)) AS label,
                COUNT(*) AS total_cnt,
                SUM(CASE WHEN sessions.id IN ({HIDDEN_SESSION_IDS_SQL}) THEN 1 ELSE 0 END) AS hidden_cnt
         FROM sessions
         WHERE project_key IS NOT NULL AND project_key <> ''
         GROUP BY project_key"
    );
    for r in tx.query(&pub_sql, &[])? {
        let pkey = r.get_str(0)?.to_owned();
        let label = r
            .get_opt_str(1)?
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| display_name_for_project_key(&pkey));
        let session_count = r.get_i64(2)?;
        let hidden_count = r.get_i64(3)?;
        entries.insert(pkey, (label, session_count, hidden_count));
    }
    for sel in &selected {
        if entries.contains_key(sel) || !util::is_canonical_project_key(sel) {
            continue;
        }
        entries.insert(sel.clone(), (display_name_for_project_key(sel), 0, 0));
    }

    let mut projects: Vec<PublishingProject> = entries
        .into_iter()
        .map(|(pkey, (project, session_count, hidden_count))| {
            let published = catalog::is_session_published(&selected, Some(pkey.as_str()));
            PublishingProject {
                project,
                project_key: Some(pkey),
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

    Ok(Publishing { projects })
}

pub fn handle_get_publishing<M: Meta>(meta: &M) -> Result<Publishing, ReadError> {
    meta.read(build_publishing_tx).map_err(ReadError::from_err)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchPublishingRequest {
    pub project_key: String,
    pub published: bool,
}

pub fn handle_patch_publishing<M: Meta>(
    meta: &M,
    req: PatchPublishingRequest,
) -> Result<Publishing, ReadError> {
    let target_key = req.project_key.trim().to_owned();
    if !util::valid_project_key(&target_key) {
        return Err(bad_read("invalid projectKey"));
    }

    meta.tx(|tx| {
        let mut set = get_published_projects(tx)?;
        if req.published {
            set.insert(target_key.clone());
        } else {
            set.remove(&target_key);
        }
        set_published_projects(tx, &set)?;
        catalog::bump_catalog_rev(tx)?;
        build_publishing_tx(tx)
    })
    .map_err(ReadError::from_err)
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

/// Atomically rebinds a canonical local project key (`local:<nodeId>:<sha256_16(root)>`) to a
/// canonical repository key (`repo:<normalized-url>`), persisting `projects.rebound_to` so future
/// ingest and `pika reindex` remain consistent (RFC-008 §4.1.2).
pub fn handle_adopt_local_project<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: AdoptLocalProjectRequest,
) -> Result<AdoptLocalProjectResponse, ReadError> {
    let from_key = req.from_key.trim().to_owned();
    let to_key = req.to_key.trim().to_owned();
    if !util::is_canonical_local_project_key(&from_key) {
        return Err(bad_read("fromKey must be a canonical local:<nodeId>:<hash> project key"));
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
            "UPDATE projects SET rebound_to = ?2, updated_at = ?3 WHERE rebound_to = ?1",
            sql_params!(&from_key, &to_key, now_ms),
        )?;
        // Carry over workspace pin if `from_key` was pinned in the workspace sidebar.
        if let Some(old_ws) = tx.query_opt(
            "SELECT name, collapsed FROM projects WHERE key = ?1 AND in_workspace = 1",
            sql_params!(&from_key),
        )? {
            let old_name = old_ws.get_opt_str(0)?.map(str::to_owned);
            let old_collapsed = old_ws.get_i64(1)?;
            tx.execute(
                "INSERT INTO projects (key, name, collapsed, in_workspace, published, updated_at)
                 VALUES (?1, ?2, ?3, 1, 0, ?4)
                 ON CONFLICT(key) DO UPDATE SET
                    in_workspace = 1,
                    name = COALESCE(projects.name, excluded.name),
                    updated_at = excluded.updated_at",
                sql_params!(&to_key, old_name.as_deref(), old_collapsed, now_ms),
            )?;
            tx.execute(
                "UPDATE projects SET in_workspace = 0, updated_at = ?2 WHERE key = ?1",
                sql_params!(&from_key, now_ms),
            )?;
        }

        let rebound_sessions = tx.execute(
            "UPDATE sessions SET project_key = ?2 WHERE project_key = ?1",
            sql_params!(&from_key, &to_key),
        )? as u64;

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
            "SELECT DISTINCT node_id, cwd, project_key, project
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
        let mut deduped: Vec<(String, String, String, String, Option<String>)> = Vec::new();
        let mut unique_from_set: HashSet<String> = HashSet::new();
        let mut unique_from_keys: Vec<String> = Vec::new();
        for (node_id, project_root, to_key, project_name) in sources {
            let from_key = util::local_project_key(&node_id, &project_root);
            if !seen.insert((from_key.clone(), to_key.clone())) {
                continue;
            }
            if unique_from_set.insert(from_key.clone()) {
                unique_from_keys.push(from_key.clone());
            }
            deduped.push((from_key, to_key, node_id, project_root, project_name));
        }
        if unique_from_keys.is_empty() {
            return Ok(json!({ "candidates": Vec::<AdoptLocalCandidate>::new() }));
        }

        let mut rebound: HashSet<String> = HashSet::new();
        let mut session_counts: HashMap<String, i64> = HashMap::new();
        let mut herder_counts: HashMap<String, i64> = HashMap::new();
        let mut memory_keys: HashSet<String> = HashSet::new();
        for chunk in chunk_params(&unique_from_keys, 0, 1) {
            let ph = placeholders(1, chunk.len());
            let params: Vec<SqlVal> = chunk.iter().cloned().map(SqlVal::Text).collect();
            for key in tx.query_col::<String>(
                &format!(
                    "SELECT key FROM projects WHERE rebound_to IS NOT NULL AND key IN ({ph})"
                ),
                &params,
            )? {
                rebound.insert(key);
            }
            for r in tx.query(
                &format!(
                    "SELECT project_key, COUNT(*) FROM sessions WHERE project_key IN ({ph}) GROUP BY project_key"
                ),
                &params,
            )? {
                session_counts.insert(r.get_str(0)?.to_owned(), r.get_i64(1)?);
            }
            for r in tx.query(
                &format!(
                    "SELECT project_key, COUNT(*) FROM herder_runs WHERE project_key IN ({ph}) GROUP BY project_key"
                ),
                &params,
            )? {
                herder_counts.insert(r.get_str(0)?.to_owned(), r.get_i64(1)?);
            }
            for key in tx.query_col::<String>(
                &format!(
                    "SELECT key FROM memory_scopes WHERE kind = 'project' AND key IN ({ph})"
                ),
                &params,
            )? {
                memory_keys.insert(key);
            }
        }

        let mut items: Vec<AdoptLocalCandidate> = Vec::new();
        for (from_key, to_key, node_id, project_root, project_name) in deduped {
            if rebound.contains(&from_key) {
                continue;
            }
            let session_count = session_counts.get(&from_key).copied().unwrap_or(0);
            let herder_run_count = herder_counts.get(&from_key).copied().unwrap_or(0);
            let has_memory = memory_keys.contains(&from_key);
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
