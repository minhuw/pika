use std::collections::{BTreeSet, HashSet};

use anyhow::anyhow;
use serde::{Deserialize, Serialize};

use crate::catalog::{self, CLOUD_NODE_ID, chunk_params, placeholders};
use crate::search_seam::{self, Retraction};
use crate::traits::{
    Clock, MAX_DELETE_BATCH_KEYS, Meta, MetaRead, MetaReadExt, MetaTx, Objects, SqlVal,
    assert_bind_limit, chunked_delete_batch,
};
use crate::{
    CoreError, CoreResult, EngineConfig, ObjectsError, StreamBucket, sql_params, stream_prefix,
};

/// Archived empty `#proj-*` rooms with messages are retained read-only for 30 days before GC.
pub const ARCHIVED_PROJECT_ROOM_TTL_MS: i64 = 30 * 86_400 * 1000;

/// Default bounded R2 prefix scan page budget per prefix per `SweepGc` invocation (`RFC-010` §4.1.3).
pub const DEFAULT_PREFIX_DELETE_MAX_PAGES: usize = 2;

/// Invocation-wide ceiling on total prefix `list_page` calls across ALL due prefixes in a single
/// `SweepGc` invocation (`RFC-010` §4.1.3, P2-05).
pub const MAX_SWEEP_TOTAL_PAGES: usize = 32;

/// Invocation-wide wall-clock budget for a single `SweepGc` invocation (`20 s`, P2-05).
pub const MAX_SWEEP_WALL_MS: i64 = 20_000;

/// Explicit 3-way outcome for bounded R2 prefix deletion (`RFC-010` §4.1.3 item 4):
/// callers MUST only delete the `retired_objects` row on [`PrefixDeleteOutcome::Complete`].
#[derive(Debug)]
pub enum PrefixDeleteOutcome {
    Complete { objects_deleted: usize },
    Partial { objects_deleted: usize },
    Failed { objects_deleted: usize, error: CoreError },
}

/// Deletes up to `max_pages` pages of objects under `prefix`, respecting `clock.now_ms() < deadline_ms`
/// between pages, and returns `(outcome, pages_scanned)`.
pub async fn delete_prefix_bounded_with_budget(
    objs: &impl Objects,
    prefix: &str,
    max_pages: usize,
    clock: &dyn Clock,
    deadline_ms: i64,
) -> (PrefixDeleteOutcome, usize) {
    if max_pages == 0 || clock.now_ms() >= deadline_ms {
        return (PrefixDeleteOutcome::Partial { objects_deleted: 0 }, 0);
    }
    let mut cursor: Option<String> = None;
    let mut objects_deleted = 0usize;
    let mut pages_used = 0usize;
    for _ in 0..max_pages {
        if pages_used > 0 && clock.now_ms() >= deadline_ms {
            return (
                PrefixDeleteOutcome::Partial { objects_deleted },
                pages_used,
            );
        }
        pages_used += 1;
        match objs
            .list_page(prefix, cursor.as_deref(), MAX_DELETE_BATCH_KEYS)
            .await
        {
            Ok(page) => {
                if !page.keys.is_empty() {
                    let n = page.keys.len();
                    if let Err(err) = chunked_delete_batch(objs, &page.keys).await {
                        return (
                            PrefixDeleteOutcome::Failed {
                                objects_deleted,
                                error: CoreError::from(err),
                            },
                            pages_used,
                        );
                    }
                    objects_deleted += n;
                }
                match page.next_cursor {
                    None => {
                        return (
                            PrefixDeleteOutcome::Complete { objects_deleted },
                            pages_used,
                        );
                    }
                    Some(next) => cursor = Some(next),
                }
            }
            Err(ObjectsError::NotFound(_)) => {
                return (
                    PrefixDeleteOutcome::Complete { objects_deleted },
                    pages_used,
                );
            }
            Err(err) => {
                return (
                    PrefixDeleteOutcome::Failed {
                        objects_deleted,
                        error: CoreError::from(err),
                    },
                    pages_used,
                );
            }
        }
    }
    (
        PrefixDeleteOutcome::Partial { objects_deleted },
        pages_used,
    )
}

/// Deletes up to `max_pages` pages of objects under `prefix`.
/// Returns `Complete` iff `list_page` reached EOF (`next_cursor.is_none()`) with zero errors,
/// `Partial` if more pages remain after `max_pages`, or `Failed` on the first object-store error.
pub async fn delete_prefix_bounded(
    objs: &impl Objects,
    prefix: &str,
    max_pages: usize,
) -> PrefixDeleteOutcome {
    struct NoDeadlineClock;
    impl Clock for NoDeadlineClock {
        fn now_ms(&self) -> i64 {
            0
        }
    }
    delete_prefix_bounded_with_budget(objs, prefix, max_pages.max(1), &NoDeadlineClock, i64::MAX)
        .await
        .0
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GcStats {
    pub expired_intents: usize,
    pub retired_scanned: usize,
    pub retired_deleted: usize,
    pub objects_deleted: usize,
    pub multiparts_aborted: usize,
    #[serde(default)]
    pub has_more: bool,
    /// Names of expired archived project rooms removed by retention, for `room_updated` frames.
    #[serde(default)]
    pub deleted_rooms: BTreeSet<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeleteOutcome {
    pub deleted_sessions: u64,
    pub deleted_herder_runs: u64,
    pub followup_sweep_at: i64,
    pub close_session_ids: Vec<String>,
}

/// Owned `session-link` child session whose own `project_key` differs from the project being deleted.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossProjectChild {
    pub session_id: String,
    pub project_key: Option<String>,
    pub project_name: Option<String>,
    pub agent_type: Option<String>,
}

#[derive(Debug, Default)]
pub struct DeletePlan {
    pub sessions: BTreeSet<String>,
    pub herder_runs: BTreeSet<String>,
    pub memory_scopes: Vec<String>,
    pub cross_project_children: Vec<CrossProjectChild>,
}

impl DeletePlan {
    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty() && self.herder_runs.is_empty() && self.memory_scopes.is_empty()
    }
}

pub fn session_stream_key(id: &str) -> String {
    format!("session:{id}")
}

pub fn herder_stream_key(run_id: &str) -> String {
    format!("herder:{run_id}")
}

/// Runs crash-safe garbage collection across `object_intents` -> `retired_objects` -> `Objects`.
/// - Tx 1: expires `object_intents` (`expires_at <= now_ms`) into `retired_objects` (`delete_after = now_ms`).
/// - Outside `Meta::tx`: reads due `retired_objects`, calls `abort_multipart`, `list_page` + `delete_batch`,
///   and `delete_batch`.
/// - Tx 2: deletes ONLY the `retired_objects` rows whose `Objects` operations succeeded.
pub async fn sweep_gc(
    _cfg: &EngineConfig,
    meta: &impl Meta,
    objs: &impl Objects,
    clock: &dyn Clock,
    batch_limit: usize,
) -> CoreResult<GcStats> {
    let start_ms = clock.now_ms();
    let deadline_ms = start_ms.saturating_add(MAX_SWEEP_WALL_MS);
    let (expired_intents, mut has_more, deleted_rooms) = meta.tx(|tx| {
        let expired = catalog::expire_intents_to_retired(tx, start_ms, start_ms)?;
        let (_, deleted_rooms) = catalog::sweep_expired_archived_project_rooms_with_deleted(
            tx,
            start_ms.saturating_sub(ARCHIVED_PROJECT_ROOM_TTL_MS),
            catalog::DEFAULT_SWEEP_ARCHIVED_ROOMS_LIMIT,
        )?;
        let idem = catalog::sweep_expired_cloud_idempotency_keys(
            tx,
            start_ms,
            catalog::CLOUD_IDEMPOTENCY_SWEEP_LIMIT,
        )?;
        Ok((expired, idem.has_more, deleted_rooms))
    })?;

    let due = meta.read(|r| catalog::list_due_retired(r, start_ms, batch_limit.max(1)))?;
    let retired_scanned = due.len();
    if due.is_empty() {
        return Ok(GcStats {
            expired_intents,
            retired_scanned: 0,
            retired_deleted: 0,
            objects_deleted: 0,
            multiparts_aborted: 0,
            has_more,
            deleted_rooms,
        });
    }

    let mut succeeded_ids: Vec<i64> = Vec::new();
    let mut failed_ids: Vec<i64> = Vec::new();
    let mut single_items: Vec<(i64, String)> = Vec::new();
    let mut objects_deleted = 0usize;
    let mut multiparts_aborted = 0usize;
    let mut pages_used_total = 0usize;
    let mut first_err: Option<CoreError> = None;

    for (idx, row) in due.into_iter().enumerate() {
        if idx > 0 && clock.now_ms() >= deadline_ms {
            has_more = true;
            break;
        }
        if let Some(upload_id) = &row.upload_id {
            match objs.abort_multipart(&row.key_or_prefix, upload_id).await {
                Ok(()) | Err(ObjectsError::NotFound(_)) => {
                    multiparts_aborted += 1;
                    if row.is_prefix {
                        succeeded_ids.push(row.id);
                    } else {
                        single_items.push((row.id, row.key_or_prefix));
                    }
                }
                Err(err) => {
                    failed_ids.push(row.id);
                    first_err.get_or_insert_with(|| CoreError::from(err));
                }
            }
            continue;
        }

        if row.is_prefix {
            let remaining_pages = MAX_SWEEP_TOTAL_PAGES.saturating_sub(pages_used_total);
            if remaining_pages == 0 {
                has_more = true;
                break;
            }
            let per_prefix_cap = DEFAULT_PREFIX_DELETE_MAX_PAGES.min(remaining_pages);
            let (outcome, pages_used) = delete_prefix_bounded_with_budget(
                objs,
                &row.key_or_prefix,
                per_prefix_cap,
                clock,
                deadline_ms,
            )
            .await;
            pages_used_total = pages_used_total.saturating_add(pages_used);
            match outcome {
                PrefixDeleteOutcome::Complete { objects_deleted: n } => {
                    objects_deleted += n;
                    succeeded_ids.push(row.id);
                }
                PrefixDeleteOutcome::Partial { objects_deleted: n } => {
                    objects_deleted += n;
                    has_more = true;
                }
                PrefixDeleteOutcome::Failed {
                    objects_deleted: n,
                    error,
                } => {
                    objects_deleted += n;
                    failed_ids.push(row.id);
                    first_err.get_or_insert(error);
                }
            }
        } else {
            single_items.push((row.id, row.key_or_prefix));
        }
    }

    // Guarantee at least one retired deletion batch executes before enforcing the 20 s wall-clock
    // deadline so multipart aborts cannot cause a zero-progress loop (`Opus P2-11`).
    for (batch_idx, chunk) in single_items.chunks(MAX_DELETE_BATCH_KEYS).enumerate() {
        if batch_idx > 0 && clock.now_ms() >= deadline_ms {
            has_more = true;
            break;
        }
        let keys: Vec<String> = chunk.iter().map(|(_, k)| k.clone()).collect();
        match objs.delete_batch(&keys).await {
            Ok(()) => {
                objects_deleted += keys.len();
                for (id, _) in chunk {
                    succeeded_ids.push(*id);
                }
            }
            Err(err) if chunk.len() == 1 => {
                failed_ids.push(chunk[0].0);
                first_err.get_or_insert_with(|| CoreError::from(err));
            }
            Err(err) => {
                // Isolate individual failures so a single poison key does not block healthy keys.
                first_err.get_or_insert_with(|| CoreError::from(err));
                for (item_idx, (id, key)) in chunk.iter().enumerate() {
                    if (batch_idx > 0 || item_idx > 0) && clock.now_ms() >= deadline_ms {
                        has_more = true;
                        break;
                    }
                    match objs.delete_batch(std::slice::from_ref(key)).await {
                        Ok(()) => {
                            objects_deleted += 1;
                            succeeded_ids.push(*id);
                        }
                        Err(e) => {
                            failed_ids.push(*id);
                            first_err.get_or_insert_with(|| CoreError::from(e));
                        }
                    }
                }
            }
        }
    }

    let retired_deleted = if succeeded_ids.is_empty() && failed_ids.is_empty() {
        0
    } else {
        let backoff_now_ms = clock.now_ms();
        meta.tx(|tx| {
            let deleted = if succeeded_ids.is_empty() {
                0
            } else {
                catalog::delete_retired_ids(tx, &succeeded_ids)?
            };
            if !failed_ids.is_empty() {
                // Rotate failing retired rows behind healthy rows (`Astra P2-04`).
                catalog::backoff_failed_retired_ids(tx, &failed_ids, backoff_now_ms)?;
            }
            Ok(deleted)
        })?
    };

    if let Some(err) = first_err {
        return Err(err);
    }

    Ok(GcStats {
        expired_intents,
        retired_scanned,
        retired_deleted,
        objects_deleted,
        multiparts_aborted,
        has_more,
        deleted_rooms,
    })
}

fn with_descendants(
    r: &dyn MetaRead,
    roots: impl IntoIterator<Item = String>,
) -> CoreResult<BTreeSet<String>> {
    let mut found = BTreeSet::new();
    let mut stack: Vec<String> = roots.into_iter().collect();
    while let Some(id) = stack.pop() {
        if !found.insert(id.clone()) {
            continue;
        }
        // RFC-008 §4.1.3: cascade strictly along `pi-extensions.session-link` edges
        // (`is_child_link = 1`), never across plain `/fork` (`is_child_link = 0`) edges.
        stack.extend(r.query_col::<String>(
            "SELECT id FROM sessions WHERE parent_session_id = ?1 AND is_child_link = 1",
            sql_params![id],
        )?);
    }
    Ok(found)
}

pub fn plan_session(r: &dyn MetaRead, id: &str) -> CoreResult<Option<DeletePlan>> {
    if !r.exists("SELECT 1 FROM sessions WHERE id = ?1", sql_params![id])? {
        return Ok(None);
    }
    Ok(Some(DeletePlan {
        sessions: with_descendants(r, [id.to_owned()])?,
        ..DeletePlan::default()
    }))
}

fn collect_cross_project_children(
    r: &dyn MetaRead,
    target_project_key: &str,
    sessions: &BTreeSet<String>,
) -> CoreResult<Vec<CrossProjectChild>> {
    if sessions.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = sessions.iter().cloned().collect();
    let mut out = Vec::new();
    for chunk in chunk_params(&ids, 0, 1) {
        let sql = format!(
            "SELECT s.id, s.project_key, s.project, s.is_child_link, s.link,
                    (SELECT l.agent_type FROM session_links l
                     WHERE l.sid = s.sid AND l.agent_type IS NOT NULL LIMIT 1)
             FROM sessions s
             WHERE s.id IN ({})",
            placeholders(1, chunk.len())
        );
        let params: Vec<SqlVal> = chunk.iter().map(|s| SqlVal::Text(s.clone())).collect();
        assert_bind_limit(&params)?;
        for row in r.query(&sql, &params)? {
            let is_child_link = row.get_bool(3)?;
            if !is_child_link {
                continue;
            }
            let session_id = row.get_str(0)?.to_owned();
            let project_key = row.get_opt_str(1)?.map(str::to_owned);
            let project_name = row.get_opt_str(2)?.map(str::to_owned);
            if project_key.as_deref() == Some(target_project_key) {
                continue;
            }
            if project_key.is_none() && project_name.is_none() {
                continue;
            }
            let mut agent_type = row.get_opt_str(5)?.map(str::to_owned);
            if agent_type.is_none()
                && let Some(link_raw) = row.get_opt_str(4)?
                && let Ok(v) = serde_json::from_str::<serde_json::Value>(link_raw)
            {
                agent_type = v
                    .get("agentType")
                    .and_then(|x| x.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
            }
            out.push(CrossProjectChild {
                session_id,
                project_key,
                project_name,
                agent_type,
            });
        }
    }
    out.sort_by(|a, b| a.session_id.cmp(&b.session_id));
    Ok(out)
}

const ROOT_SESSION_FILTER: &str = " AND (s.is_child_link = 0 \
    OR s.parent_session_id IS NULL \
    OR NOT EXISTS (SELECT 1 FROM sessions p WHERE p.id = s.parent_session_id))";

fn append_herder_step_sessions(
    r: &dyn MetaRead,
    herder_runs: &BTreeSet<String>,
    roots: &mut Vec<String>,
) -> CoreResult<()> {
    for run in herder_runs {
        roots.extend(r.query_col::<String>(
            "SELECT id FROM sessions WHERE herder_run_id = ?1
             UNION
             SELECT s.id FROM herder_steps t
             JOIN herder_runs r ON r.rid = t.rid
             JOIN sessions s ON s.id = t.session_id
             WHERE r.run_id = ?1",
            sql_params![run.as_str()],
        )?);
    }
    Ok(())
}

/// Plans deletion of a project strictly by canonical `project_key` (RFC-008 §4.1.3 & RFC-016):
/// - root sessions where `project_key = ?1` (excluding owned `is_child_link = 1` children of live sessions)
/// - Herder runs where `project_key = ?1` and their step sessions
/// - `memory_scopes WHERE kind = 'project' AND key = ?1` (plus logical `project:<id>` when
///   `project_key` maps 1:1 to a single-repo legacy logical project!)
/// - cascades strictly along `is_child_link = 1` edges, surfacing `cross_project_children`.
pub fn plan_project_by_key(r: &dyn MetaRead, project_key: &str) -> CoreResult<DeletePlan> {
    if let Some(proj_id) = project_key.strip_prefix("project:") {
        return plan_project_by_id(r, proj_id);
    }
    let mut roots = r.query_col::<String>(
        &format!("SELECT s.id FROM sessions s WHERE s.project_key = ?1{ROOT_SESSION_FILTER}"),
        sql_params![project_key],
    )?;
    let herder_runs: BTreeSet<String> = r
        .query_col::<String>(
            "SELECT run_id FROM herder_runs WHERE project_key = ?1",
            sql_params![project_key],
        )?
        .into_iter()
        .collect();
    append_herder_step_sessions(r, &herder_runs, &mut roots)?;
    let mut memory_scopes = r.query_col::<String>(
        "SELECT key FROM memory_scopes WHERE kind = 'project' AND key = ?1",
        sql_params![project_key],
    )?;
    if let Some(proj_id) = catalog::resolve_legacy_physical_project_id(r, project_key)? {
        let linked_repos = catalog::resolve_physical_keys_for_project(r, &proj_id)?;
        if linked_repos.len() <= 1 {
            let logical_scope = format!("project:{proj_id}");
            for sk in r.query_col::<String>(
                "SELECT key FROM memory_scopes WHERE kind = 'project' AND key = ?1",
                sql_params![logical_scope.as_str()],
            )? {
                if !memory_scopes.contains(&sk) {
                    memory_scopes.push(sk);
                }
            }
        }
    }
    let sessions = with_descendants(r, roots)?;
    let cross_project_children = collect_cross_project_children(r, project_key, &sessions)?;

    Ok(DeletePlan {
        sessions,
        herder_runs,
        memory_scopes,
        cross_project_children,
    })
}

/// Plans deletion of a logical `Project` by `project_id` (`RFC-016` §6.2):
/// - includes logical memory scope `project:<project_id>`
/// - includes sessions & Herder runs ONLY for linked physical repos that are NOT shared with
///   another logical Project (respecting `Project <-> Repo` M:N isolation!)
pub fn plan_project_by_id(r: &dyn MetaRead, project_id: &str) -> CoreResult<DeletePlan> {
    let logical_scope = format!("project:{project_id}");
    let memory_scopes = r.query_col::<String>(
        "SELECT key FROM memory_scopes WHERE kind = 'project' AND key = ?1",
        sql_params![logical_scope.as_str()],
    )?;
    let linked_repos = catalog::resolve_physical_keys_for_project(r, project_id)?;
    let mut roots: Vec<String> = Vec::new();
    let mut herder_runs: BTreeSet<String> = BTreeSet::new();
    let mut exclusive_repos: BTreeSet<String> = BTreeSet::new();
    for repo_key in linked_repos {
        let owners = catalog::list_projects_for_repo(r, &repo_key)?;
        if owners.iter().any(|p| p.id != project_id) {
            continue;
        }
        exclusive_repos.insert(repo_key.clone());
        roots.extend(r.query_col::<String>(
            &format!("SELECT s.id FROM sessions s WHERE s.project_key = ?1{ROOT_SESSION_FILTER}"),
            sql_params![repo_key.as_str()],
        )?);
        for run_id in r.query_col::<String>(
            "SELECT run_id FROM herder_runs WHERE project_key = ?1",
            sql_params![repo_key.as_str()],
        )? {
            herder_runs.insert(run_id);
        }
    }
    append_herder_step_sessions(r, &herder_runs, &mut roots)?;
    let sessions = with_descendants(r, roots)?;
    let cross_project_children = if exclusive_repos.len() == 1 {
        let only_key = exclusive_repos.iter().next().unwrap();
        collect_cross_project_children(r, only_key, &sessions)?
    } else {
        Vec::new()
    };

    Ok(DeletePlan {
        sessions,
        herder_runs,
        memory_scopes,
        cross_project_children,
    })
}

pub fn delete_room_memory_scope(tx: &mut dyn MetaTx, room: &str) -> CoreResult<()> {
    let key = format!("room:{room}");
    delete_memory_scopes(tx, &[key])
}

pub fn delete_memory_scopes(tx: &mut dyn MetaTx, scope_keys: &[String]) -> CoreResult<()> {
    for chunk in chunk_params(scope_keys, 0, 1) {
        let ph = placeholders(1, chunk.len());
        let params: Vec<SqlVal> = chunk.iter().map(|s| SqlVal::Text(s.clone())).collect();
        assert_bind_limit(&params)?;

        tx.execute(
            &format!(
                "UPDATE memory_notes SET sources = '[]' \
                 WHERE scope_key NOT IN ({ph}) AND EXISTS ( \
                     SELECT 1 FROM memory_revisions r \
                     JOIN memory_dream_batches b ON b.id = r.batch_id \
                     WHERE r.note_id = memory_notes.id \
                       AND r.revision = memory_notes.revision \
                       AND b.scope_key IN ({ph}) \
                 )"
            ),
            &params,
        )?;
        tx.execute(
            &format!(
                "UPDATE memory_revisions SET batch_id = NULL, sources = '[]' \
                 WHERE batch_id IN (SELECT id FROM memory_dream_batches WHERE scope_key IN ({ph}))"
            ),
            &params,
        )?;
        tx.execute(
            &format!(
                "DELETE FROM memory_revisions WHERE note_id IN (SELECT id FROM memory_notes WHERE scope_key IN ({ph}))"
            ),
            &params,
        )?;
        for table in [
            "memory_notes",
            "memory_dream_leases",
            "memory_dream_batches",
            "memory_checkpoints",
        ] {
            tx.execute(
                &format!("DELETE FROM {table} WHERE scope_key IN ({ph})"),
                &params,
            )?;
        }
        tx.execute(
            &format!("DELETE FROM memory_scopes WHERE key IN ({ph})"),
            &params,
        )?;
    }
    Ok(())
}

fn retire_stream_objects(
    tx: &mut dyn MetaTx,
    uid: &str,
    bucket: StreamBucket,
    stream_id: i64,
    stream_id_u32: u32,
    delete_after: i64,
) -> CoreResult<()> {
    for key in tx.query_col::<String>(
        "SELECT staged_object FROM tail_chunks WHERE stream_id = ?1 AND staged_object IS NOT NULL",
        sql_params![stream_id],
    )? {
        catalog::insert_retired_object(tx, &key, None, false, delete_after)?;
    }
    let prefix = stream_prefix(uid, bucket, stream_id_u32);
    catalog::insert_retired_object(tx, &prefix, None, true, delete_after)?;
    Ok(())
}

/// Orphan-GC-only descendant traversal (`RFC-010` §4.1.2 item 4, `RFC-016` §4.2): excludes
/// protected cloud sessions (`initializing`, `active`, `sealed`, `released`) and stops before
/// crossing into them so orphan cleanup never touches live or TTL-retained cloud conversation
/// subtrees. Explicit delete closures continue to use unmodified [`with_descendants`] so
/// [`apply_delete_plan`] rejects with `CloudSessionActive`.
fn with_descendants_orphan_scoped(
    r: &dyn MetaRead,
    roots: impl IntoIterator<Item = String>,
) -> CoreResult<BTreeSet<String>> {
    let mut found = BTreeSet::new();
    let mut stack: Vec<String> = roots.into_iter().collect();
    while let Some(id) = stack.pop() {
        if r.exists(
            "SELECT 1 FROM cloud_conversations \
             WHERE session_id = ?1 \
               AND lifecycle_state IN ('initializing', 'active', 'sealed', 'released') \
             LIMIT 1",
            sql_params![id.as_str()],
        )? {
            continue;
        }
        if !found.insert(id.clone()) {
            continue;
        }
        stack.extend(r.query_col::<String>(
            "SELECT s.id FROM sessions s \
             WHERE s.parent_session_id = ?1 \
               AND s.is_child_link = 1 \
               AND NOT EXISTS ( \
                   SELECT 1 FROM cloud_conversations cc \
                   WHERE cc.session_id = s.id \
                     AND cc.lifecycle_state IN ('initializing', 'active', 'sealed', 'released') \
               )",
            sql_params![id],
        )?);
    }
    Ok(found)
}

fn ensure_no_protected_cloud_sessions(
    r: &dyn MetaRead,
    sessions: &BTreeSet<String>,
) -> CoreResult<()> {
    if sessions.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = sessions.iter().cloned().collect();
    if let Some((_session_id, conversation_id)) = catalog::find_protected_cloud_session(r, &ids)? {
        return Err(CoreError::CloudSessionActive { conversation_id });
    }
    Ok(())
}

fn apply_delete_plan(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    plan: &DeletePlan,
    now_ms: i64,
) -> CoreResult<DeleteOutcome> {
    // RFC-010 §4.1.2 forward guard: check the FULL unmodified session closure BEFORE mutating any table.
    ensure_no_protected_cloud_sessions(tx, &plan.sessions)?;

    let delete_after = now_ms + cfg.grace_delete_ms;
    let mut parents: HashSet<String> = HashSet::new();
    let mut tombstones: Vec<String> = Vec::new();
    let mut close_session_ids: Vec<String> = Vec::with_capacity(plan.sessions.len());

    for id in &plan.sessions {
        close_session_ids.push(id.clone());
        let skey = session_stream_key(id);
        tombstones.push(skey.clone());

        let sid = match tx.query_scalar::<i64>(
            "SELECT id FROM streams WHERE key = ?1",
            sql_params![skey],
        )? {
            Some(s) => Some(s),
            None => tx.query_scalar::<i64>(
                "SELECT sid FROM sessions WHERE id = ?1",
                sql_params![id.as_str()],
            )?,
        };

        if let Some(sid) = sid {
            let sid_u32 = u32::try_from(sid)
                .map_err(|_| CoreError::Internal(anyhow!("sid {sid} exceeds u32")))?;
            if let Some(Some(parent)) = tx.query_scalar::<Option<String>>(
                "SELECT parent_session_id FROM sessions WHERE sid = ?1",
                sql_params![sid],
            )? {
                parents.insert(parent);
            }

            search_seam::retract_search(
                tx,
                Retraction::UpTo {
                    sid: sid_u32,
                    seq: u32::MAX,
                },
                now_ms,
            )?;

            retire_stream_objects(tx, uid, StreamBucket::Session, sid, sid_u32, delete_after)?;

            for sql in [
                "DELETE FROM session_models WHERE sid = ?1",
                "DELETE FROM session_assistant_ids WHERE sid = ?1",
                "DELETE FROM stream_tool_calls WHERE sid = ?1",
                "DELETE FROM stream_arena_calls WHERE sid = ?1",
                "DELETE FROM session_arena_entries WHERE sid = ?1",
                "DELETE FROM session_arena_links WHERE sid = ?1",
                "DELETE FROM session_arena_heads WHERE sid = ?1",
                "DELETE FROM session_arena_matches WHERE sid = ?1",
                "DELETE FROM session_priced_calls WHERE sid = ?1",
                "DELETE FROM session_links WHERE sid = ?1",
                "DELETE FROM session_day WHERE sid = ?1",
                "DELETE FROM session_activity_day WHERE sid = ?1",
                "DELETE FROM tool_day WHERE sid = ?1",
                "DELETE FROM session_commands WHERE sid = ?1",
                "DELETE FROM tail_chunks WHERE stream_id = ?1",
                "DELETE FROM segments WHERE stream_id = ?1",
                "DELETE FROM sessions WHERE sid = ?1",
                "DELETE FROM streams WHERE id = ?1",
            ] {
                tx.execute(sql, sql_params![sid])?;
            }
        }

        for sql in [
            "DELETE FROM hidden_sessions WHERE id = ?1",
            "DELETE FROM relay_boards WHERE session_id = ?1",
            "DELETE FROM memory_checkpoints WHERE session_id = ?1",
        ] {
            tx.execute(sql, sql_params![id.as_str()])?;
        }
    }

    for run in &plan.herder_runs {
        let rkey = herder_stream_key(run);
        tombstones.push(rkey.clone());

        let rid = match tx.query_scalar::<i64>(
            "SELECT id FROM streams WHERE key = ?1",
            sql_params![rkey.as_str()],
        )? {
            Some(r) => Some(r),
            None => tx.query_scalar::<i64>(
                "SELECT rid FROM herder_runs WHERE run_id = ?1",
                sql_params![run.as_str()],
            )?,
        };

        if let Some(rid) = rid {
            let rid_u32 = u32::try_from(rid)
                .map_err(|_| CoreError::Internal(anyhow!("rid {rid} exceeds u32")))?;
            retire_stream_objects(tx, uid, StreamBucket::Herder, rid, rid_u32, delete_after)?;

            for sql in [
                "DELETE FROM herder_steps WHERE rid = ?1",
                "DELETE FROM herder_runs WHERE rid = ?1",
                "DELETE FROM tail_chunks WHERE stream_id = ?1",
                "DELETE FROM segments WHERE stream_id = ?1",
                "DELETE FROM streams WHERE id = ?1",
            ] {
                tx.execute(sql, sql_params![rid])?;
            }
        }
    }

    if !plan.memory_scopes.is_empty() {
        delete_memory_scopes(tx, &plan.memory_scopes)?;
    }

    catalog::insert_deleted_streams(tx, &tombstones, now_ms)?;

    for parent in parents.iter().filter(|p| !plan.sessions.contains(*p)) {
        catalog::recompute_session_child_count(tx, parent)?;
    }

    catalog::bump_catalog_rev(tx)?;

    Ok(DeleteOutcome {
        deleted_sessions: u64::try_from(plan.sessions.len()).unwrap_or(u64::MAX),
        deleted_herder_runs: u64::try_from(plan.herder_runs.len()).unwrap_or(u64::MAX),
        followup_sweep_at: now_ms + cfg.followup_sweep_ms,
        close_session_ids,
    })
}

/// Non-cascading single-stream archive withdrawal for Cloud conversations (`RFC-010` §4.1.2):
/// used exclusively by Cloud `DELETE`, `archive-repair`, and `initializing`-timeout GC.
///
/// 1. If a `streams` or `sessions` row exists for `session_id`, verifies `node_id == CLOUD_NODE_ID`
///    (returning [`CoreError::Forbidden`] BEFORE mutating anything if owned by a physical node!).
/// 2. Unconditionally inserts `session:<session_id>` into `deleted_streams` AND inserts
///    `session_id` into `withdrawn_cloud_sessions(session_id, now_ms)` so linked physical children
///    and grandchildren survive all subsequent ingests in [`delete_orphans_tx`].
/// 3. If the stream/session row exists, withdraws strictly that single `session_id` (zero
///    descendant cascade!) and retires ONLY its R2 objects with `grace_delete_ms` (`15 min`).
pub fn withdraw_cloud_archive_stream_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    session_id: &str,
    now_ms: i64,
) -> CoreResult<bool> {
    let skey = session_stream_key(session_id);
    let stream_row = tx.query_opt(
        "SELECT id, node_id FROM streams WHERE key = ?1",
        sql_params![skey.as_str()],
    )?;
    let stream_sid = match stream_row {
        Some(row) => {
            let sid = row.get_i64(0)?;
            let node_id = row.get_str(1)?;
            if node_id != CLOUD_NODE_ID {
                return Err(CoreError::Forbidden(format!(
                    "cannot withdraw non-cloud stream {skey} owned by {node_id:?}"
                )));
            }
            Some(sid)
        }
        None => None,
    };

    let session_row = tx.query_opt(
        "SELECT sid, node_id, parent_session_id FROM sessions WHERE id = ?1",
        sql_params![session_id],
    )?;
    let (session_sid, parent_session_id) = match session_row {
        Some(row) => {
            let sid = row.get_i64(0)?;
            let node_id = row.get_str(1)?;
            if node_id != CLOUD_NODE_ID {
                return Err(CoreError::Forbidden(format!(
                    "cannot withdraw non-cloud session {session_id} owned by {node_id:?}"
                )));
            }
            let parent = row.get_opt_str(2)?.map(str::to_owned);
            (Some(sid), parent)
        }
        None => (None, None),
    };

    catalog::insert_deleted_streams(tx, std::slice::from_ref(&skey), now_ms)?;
    catalog::insert_withdrawn_cloud_session(tx, session_id, now_ms)?;

    let Some(sid) = stream_sid.or(session_sid) else {
        return Ok(false);
    };

    let sid_u32 = u32::try_from(sid)
        .map_err(|_| CoreError::Internal(anyhow!("sid {sid} exceeds u32")))?;
    let delete_after = now_ms + cfg.grace_delete_ms;

    search_seam::retract_search(
        tx,
        Retraction::UpTo {
            sid: sid_u32,
            seq: u32::MAX,
        },
        now_ms,
    )?;

    retire_stream_objects(tx, uid, StreamBucket::Session, sid, sid_u32, delete_after)?;

    for sql in [
        "DELETE FROM session_models WHERE sid = ?1",
        "DELETE FROM session_assistant_ids WHERE sid = ?1",
        "DELETE FROM stream_tool_calls WHERE sid = ?1",
        "DELETE FROM stream_arena_calls WHERE sid = ?1",
        "DELETE FROM session_arena_entries WHERE sid = ?1",
        "DELETE FROM session_arena_links WHERE sid = ?1",
        "DELETE FROM session_arena_heads WHERE sid = ?1",
        "DELETE FROM session_arena_matches WHERE sid = ?1",
        "DELETE FROM session_priced_calls WHERE sid = ?1",
        "DELETE FROM session_links WHERE sid = ?1",
        "DELETE FROM session_day WHERE sid = ?1",
        "DELETE FROM session_activity_day WHERE sid = ?1",
        "DELETE FROM tool_day WHERE sid = ?1",
        "DELETE FROM session_commands WHERE sid = ?1",
        "DELETE FROM tail_chunks WHERE stream_id = ?1",
        "DELETE FROM segments WHERE stream_id = ?1",
        "DELETE FROM sessions WHERE sid = ?1",
        "DELETE FROM streams WHERE id = ?1",
    ] {
        tx.execute(sql, sql_params![sid])?;
    }

    for sql in [
        "DELETE FROM hidden_sessions WHERE id = ?1",
        "DELETE FROM relay_boards WHERE session_id = ?1",
        "DELETE FROM memory_checkpoints WHERE session_id = ?1",
    ] {
        tx.execute(sql, sql_params![session_id])?;
    }

    if let Some(parent) = parent_session_id
        && parent != session_id
    {
        catalog::recompute_session_child_count(tx, &parent)?;
    }

    catalog::bump_catalog_rev(tx)?;
    Ok(true)
}

pub fn delete_session_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    session_id: &str,
    now_ms: i64,
) -> CoreResult<Option<DeleteOutcome>> {
    let Some(plan) = plan_session(tx, session_id)? else {
        return Ok(None);
    };
    Ok(Some(apply_delete_plan(tx, cfg, uid, &plan, now_ms)?))
}

pub fn delete_project_by_key_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    project_key: &str,
    now_ms: i64,
) -> CoreResult<Option<DeleteOutcome>> {
    if let Some(proj_id) = project_key.strip_prefix("project:") {
        return delete_project_by_id_tx(tx, cfg, uid, proj_id, now_ms);
    }
    let plan = plan_project_by_key(tx, project_key)?;
    // Reject BEFORE mutating `projects.published` if any session in closure is cloud-protected.
    ensure_no_protected_cloud_sessions(tx, &plan.sessions)?;
    let mut published = catalog::get_published_projects(tx)?;
    let was_published = published.remove(project_key);
    if was_published {
        catalog::set_published_projects(tx, &published)?;
    }
    if plan.is_empty() {
        if was_published {
            catalog::bump_catalog_rev(tx)?;
        }
        return Ok(was_published.then(|| DeleteOutcome {
            deleted_sessions: 0,
            deleted_herder_runs: 0,
            followup_sweep_at: now_ms + cfg.followup_sweep_ms,
            close_session_ids: Vec::new(),
        }));
    }
    Ok(Some(apply_delete_plan(tx, cfg, uid, &plan, now_ms)?))
}

/// Deletes a logical `Project` by `project_id`, removing its logical `project:<id>` memory scope,
/// `project_repos` & `bot_projects` rows, and any exclusive (non-shared) repo sessions/runs.
pub fn delete_project_by_id_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    project_id: &str,
    now_ms: i64,
) -> CoreResult<Option<DeleteOutcome>> {
    let plan = plan_project_by_id(tx, project_id)?;
    ensure_no_protected_cloud_sessions(tx, &plan.sessions)?;
    let deleted_row = catalog::delete_project(tx, project_id)?;
    if plan.is_empty() {
        if deleted_row {
            catalog::bump_catalog_rev(tx)?;
        }
        return Ok(deleted_row.then(|| DeleteOutcome {
            deleted_sessions: 0,
            deleted_herder_runs: 0,
            followup_sweep_at: now_ms + cfg.followup_sweep_ms,
            close_session_ids: Vec::new(),
        }));
    }
    Ok(Some(apply_delete_plan(tx, cfg, uid, &plan, now_ms)?))
}

pub fn delete_orphans_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    session_ids: &[&str],
    now_ms: i64,
) -> CoreResult<Option<DeleteOutcome>> {
    let mut roots = Vec::new();
    for &id in session_ids {
        // RFC-008 §4.1.3 + RFC-010 §4.1.2 + RFC-016 §4.2:
        // - Exclude protected cloud sessions (`initializing`, `active`, `sealed`, `released`) from orphan roots.
        // - Late-arriving sessions are auto-deleted iff they carry `is_child_link = 1` pointing to
        //   a tombstoned parent session NOT in `withdrawn_cloud_sessions`, OR reference a tombstoned
        //   `herder_run_id` (preserving independent Herder tombstone semantics).
        let is_orphan = tx
            .query_scalar::<bool>(
                "SELECT EXISTS(SELECT 1 FROM sessions s WHERE s.id = ?1 \
                    AND NOT EXISTS( \
                        SELECT 1 FROM cloud_conversations cc \
                        WHERE cc.session_id = s.id \
                          AND cc.lifecycle_state IN ('initializing', 'active', 'sealed', 'released') \
                    ) \
                    AND ( \
                        (s.is_child_link = 1 \
                         AND EXISTS(SELECT 1 FROM deleted_streams WHERE key = 'session:' || s.parent_session_id) \
                         AND NOT EXISTS(SELECT 1 FROM withdrawn_cloud_sessions WHERE session_id = s.parent_session_id)) \
                        OR EXISTS(SELECT 1 FROM deleted_streams WHERE key = 'herder:' || s.herder_run_id) \
                    ))",
                sql_params![id],
            )?
            .unwrap_or(false);
        if is_orphan {
            roots.push(id.to_owned());
        }
    }
    if roots.is_empty() {
        return Ok(None);
    }
    let sessions = with_descendants_orphan_scoped(tx, roots)?;
    if sessions.is_empty() {
        return Ok(None);
    }
    let plan = DeletePlan {
        sessions,
        ..DeletePlan::default()
    };
    Ok(Some(apply_delete_plan(tx, cfg, uid, &plan, now_ms)?))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;
    use crate::catalog::init_schema;
    use crate::traits::test_support::{FixedClock, MemoryObjects, RusqliteMeta};
    use crate::traits::ObjResult;

    struct PartialFailDeleteObjects {
        inner: MemoryObjects,
        fail_next_delete: AtomicBool,
    }

    impl Objects for PartialFailDeleteObjects {
        crate::delegate_objects_methods!(
            head_size,
            put,
            create_multipart,
            upload_multipart_part,
            complete_multipart,
            abort_multipart,
            get_range,
            get_range_stream,
            get_stream,
            list_page,
        );
        async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
            if self.fail_next_delete.swap(false, Ordering::SeqCst) {
                // Partially delete only the first key, then fail transiently.
                if let Some(first) = keys.first() {
                    self.inner.map.lock().unwrap().remove(first);
                }
                return Err(ObjectsError::Transient(anyhow!("injected partial delete_batch")));
            }
            self.inner.delete_batch(keys).await
        }
    }

    #[tokio::test]
    async fn sweep_gc_partial_delete_failure_retains_failed_rows_and_retries_cleanly() {
        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = PartialFailDeleteObjects {
            inner: MemoryObjects::default(),
            fail_next_delete: AtomicBool::new(true),
        };
        let clock = FixedClock(100_000);

        // Put two prefix objects and two single objects.
        objs.put("u/default/s/00000001/j/a.pjl", b"a".to_vec())
            .await
            .unwrap();
        objs.put("u/default/s/00000001/j/b.pjl", b"b".to_vec())
            .await
            .unwrap();
        objs.put("u/default/staging/s1", b"s1".to_vec())
            .await
            .unwrap();
        objs.put("u/default/staging/s2", b"s2".to_vec())
            .await
            .unwrap();

        meta.tx(|tx| {
            catalog::insert_retired_object(tx, "u/default/s/00000001/", None, true, 50_000)?;
            catalog::insert_retired_object(tx, "u/default/staging/s1", Some("up1"), false, 50_000)?;
            catalog::insert_retired_object(tx, "u/default/staging/s2", None, false, 50_000)?;
            Ok(())
        })
        .unwrap();

        // First sweep: prefix delete partially fails after deleting `a.pjl`, while single
        // `delete_batch` for `[s1, s2]` succeeds (and multipart `up1` is aborted).
        let err = sweep_gc(&cfg, &meta, &objs, &clock, 50).await.unwrap_err();
        assert_eq!(err.http_status(), 503);
        assert_eq!(objs.inner.aborted.lock().unwrap().len(), 1);

        // Single rows succeeded -> removed from retired_objects; failed prefix row retained and
        // backed off by `RETIRED_OBJECT_RETRY_BACKOFF_MS` so it does not starve healthy items!
        assert!(
            meta.read(|r| catalog::list_due_retired(r, clock.now_ms(), 50))
                .unwrap()
                .is_empty()
        );
        let later = clock
            .now_ms()
            .saturating_add(catalog::RETIRED_OBJECT_RETRY_BACKOFF_MS);
        let remaining = meta
            .read(|r| catalog::list_due_retired(r, later, 50))
            .unwrap();
        assert_eq!(remaining.len(), 1);
        assert!(remaining[0].is_prefix);
        assert!(objs.inner.map.lock().unwrap().contains_key("u/default/s/00000001/j/b.pjl"));
        assert!(!objs.inner.map.lock().unwrap().contains_key("u/default/staging/s1"));
        assert!(!objs.inner.map.lock().unwrap().contains_key("u/default/staging/s2"));

        // Once the retry backoff window elapses, second sweep drains the remaining prefix object
        // and clears retired_objects to 0.
        let retry_clock = FixedClock(later);
        let stats = sweep_gc(&cfg, &meta, &objs, &retry_clock, 50).await.unwrap();
        assert_eq!(stats.retired_deleted, 1);
        assert_eq!(stats.objects_deleted, 1);
        assert!(objs.inner.map.lock().unwrap().is_empty());
        assert!(
            meta.read(|r| catalog::list_due_retired(r, retry_clock.now_ms(), 50))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn delete_project_by_key_tx_empty_published_project_bumps_catalog_rev() {
        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();

        let key = "repo:https://github.com/org/empty-proj";
        meta.tx(|tx| {
            let mut published = BTreeSet::new();
            published.insert(key.to_owned());
            catalog::set_published_projects(tx, &published)
        })
        .unwrap();

        let rev_before = meta
            .read(|r| catalog::get_u64_setting(r, catalog::SETTING_CATALOG_REV))
            .unwrap()
            .unwrap_or(0);

        let outcome = meta
            .tx(|tx| Ok(delete_project_by_key_tx(tx, &cfg, "default", key, 10_000)?))
            .unwrap();
        assert!(outcome.is_some());

        let rev_after = meta
            .read(|r| catalog::get_u64_setting(r, catalog::SETTING_CATALOG_REV))
            .unwrap()
            .unwrap_or(0);
        assert_eq!(rev_after, rev_before + 1);
        assert!(
            !meta
                .read(catalog::get_published_projects)
                .unwrap()
                .contains(key)
        );
    }
}
