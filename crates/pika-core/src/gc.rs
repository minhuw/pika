use std::collections::{BTreeSet, HashSet};

use anyhow::anyhow;
use serde::{Deserialize, Serialize};

use crate::catalog::{self, chunk_params, placeholders};
use crate::search_seam::{self, Retraction};
use crate::traits::{
    Clock, MAX_DELETE_BATCH_KEYS, Meta, MetaRead, MetaTx, Objects, SqlVal, assert_bind_limit,
    chunked_delete_batch,
};
use crate::util;
use crate::{CoreError, CoreResult, EngineConfig, ObjectsError, StreamBucket, stream_prefix};

/// Archived empty `#proj-*` rooms with messages are retained read-only for 30 days before GC.
pub const ARCHIVED_PROJECT_ROOM_TTL_MS: i64 = 30 * 86_400 * 1000;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GcStats {
    pub expired_intents: usize,
    pub retired_scanned: usize,
    pub retired_deleted: usize,
    pub objects_deleted: usize,
    pub multiparts_aborted: usize,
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

/// Resolution result for a legacy short project name against canonical `project_key`s.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProjectNameResolution {
    UniqueKey(String),
    Ambiguous(Vec<String>),
    LegacyOnly,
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
    let now_ms = clock.now_ms();
    let expired_intents = meta.tx(|tx| {
        let expired = catalog::expire_intents_to_retired(tx, now_ms, now_ms)?;
        let _ = catalog::sweep_expired_archived_project_rooms(
            tx,
            now_ms.saturating_sub(ARCHIVED_PROJECT_ROOM_TTL_MS),
        )?;
        Ok(expired)
    })?;

    let due = meta.read(|r| catalog::list_due_retired(r, now_ms, batch_limit.max(1)))?;
    let retired_scanned = due.len();
    if due.is_empty() {
        return Ok(GcStats {
            expired_intents,
            retired_scanned: 0,
            retired_deleted: 0,
            objects_deleted: 0,
            multiparts_aborted: 0,
        });
    }

    let mut succeeded_ids: Vec<i64> = Vec::new();
    let mut single_items: Vec<(i64, String)> = Vec::new();
    let mut objects_deleted = 0usize;
    let mut multiparts_aborted = 0usize;
    let mut first_err: Option<CoreError> = None;

    for row in due {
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
                    if first_err.is_none() {
                        first_err = Some(CoreError::from(err));
                    }
                }
            }
            continue;
        }

        if row.is_prefix {
            let mut cursor: Option<String> = None;
            let mut prefix_ok = true;
            loop {
                match objs
                    .list_page(&row.key_or_prefix, cursor.as_deref(), MAX_DELETE_BATCH_KEYS)
                    .await
                {
                    Ok(page) => {
                        if !page.keys.is_empty() {
                            let n = page.keys.len();
                            match chunked_delete_batch(objs, &page.keys).await {
                                Ok(()) => {
                                    objects_deleted += n;
                                }
                                Err(err) => {
                                    prefix_ok = false;
                                    if first_err.is_none() {
                                        first_err = Some(CoreError::from(err));
                                    }
                                    break;
                                }
                            }
                        }
                        if page.next_cursor.is_none() {
                            break;
                        }
                        cursor = page.next_cursor;
                    }
                    Err(ObjectsError::NotFound(_)) => break,
                    Err(err) => {
                        prefix_ok = false;
                        if first_err.is_none() {
                            first_err = Some(CoreError::from(err));
                        }
                        break;
                    }
                }
            }
            if prefix_ok {
                succeeded_ids.push(row.id);
            }
        } else {
            single_items.push((row.id, row.key_or_prefix));
        }
    }

    for chunk in single_items.chunks(MAX_DELETE_BATCH_KEYS) {
        let keys: Vec<String> = chunk.iter().map(|(_, k)| k.clone()).collect();
        match objs.delete_batch(&keys).await {
            Ok(()) => {
                objects_deleted += keys.len();
                for (id, _) in chunk {
                    succeeded_ids.push(*id);
                }
            }
            Err(err) => {
                if first_err.is_none() {
                    first_err = Some(CoreError::from(err));
                }
            }
        }
    }

    let retired_deleted = if succeeded_ids.is_empty() {
        0
    } else {
        meta.tx(|tx| catalog::delete_retired_ids(tx, &succeeded_ids))?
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
        let rows = r.query(
            "SELECT id FROM sessions WHERE parent_session_id = ?1 AND is_child_link = 1",
            &[SqlVal::Text(id)],
        )?;
        for row in rows {
            stack.push(row.get_str(0)?.to_owned());
        }
    }
    Ok(found)
}

pub fn plan_session(r: &dyn MetaRead, id: &str) -> CoreResult<Option<DeletePlan>> {
    let recorded = r
        .query_opt(
            "SELECT sid FROM sessions WHERE id = ?1",
            &[SqlVal::Text(id.to_owned())],
        )?
        .is_some();
    if !recorded {
        return Ok(None);
    }
    Ok(Some(DeletePlan {
        sessions: with_descendants(r, [id.to_owned()])?,
        ..DeletePlan::default()
    }))
}

/// Resolves a project identifier (either a canonical `project_key` or a legacy short name)
/// against distinct canonical `project_key`s present in the catalog.
pub fn resolve_project_name(r: &dyn MetaRead, name: &str) -> CoreResult<ProjectNameResolution> {
    if util::is_canonical_project_key(name) {
        return Ok(ProjectNameResolution::UniqueKey(name.to_owned()));
    }
    let mut keys: BTreeSet<String> = catalog::distinct_project_keys_for_name(r, name)?
        .into_iter()
        .collect();
    for row in r.query(
        "SELECT DISTINCT key FROM memory_scopes WHERE kind = 'project' AND label = ?1",
        &[SqlVal::Text(name.to_owned())],
    )? {
        let key = row.get_str(0)?;
        if util::is_canonical_project_key(key) {
            keys.insert(key.to_owned());
        }
    }
    match keys.len() {
        0 => Ok(ProjectNameResolution::LegacyOnly),
        1 => Ok(ProjectNameResolution::UniqueKey(
            keys.into_iter().next().unwrap(),
        )),
        _ => Ok(ProjectNameResolution::Ambiguous(keys.into_iter().collect())),
    }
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

/// Plans deletion of a project strictly by canonical `project_key` (RFC-008 §4.1.3):
/// - root sessions where `project_key = ?1` (excluding owned `is_child_link = 1` children of live sessions)
/// - Herder runs where `project_key = ?1` and their step sessions
/// - `memory_scopes WHERE kind = 'project' AND key = ?1`
/// - cascades strictly along `is_child_link = 1` edges, surfacing `cross_project_children`.
pub fn plan_project_by_key(r: &dyn MetaRead, project_key: &str) -> CoreResult<DeletePlan> {
    let mut roots: Vec<String> = r
        .query(
            "SELECT s.id FROM sessions s
             WHERE s.project_key = ?1
               AND (
                   s.is_child_link = 0
                   OR s.parent_session_id IS NULL
                   OR NOT EXISTS (SELECT 1 FROM sessions p WHERE p.id = s.parent_session_id)
               )",
            &[SqlVal::Text(project_key.to_owned())],
        )?
        .into_iter()
        .map(|row| Ok(row.get_str(0)?.to_owned()))
        .collect::<CoreResult<Vec<_>>>()?;

    let herder_runs: BTreeSet<String> = r
        .query(
            "SELECT run_id FROM herder_runs WHERE project_key = ?1",
            &[SqlVal::Text(project_key.to_owned())],
        )?
        .into_iter()
        .map(|row| Ok(row.get_str(0)?.to_owned()))
        .collect::<CoreResult<BTreeSet<_>>>()?;

    for run in &herder_runs {
        let step_sessions = r.query(
            "SELECT id FROM sessions WHERE herder_run_id = ?1
             UNION
             SELECT s.id FROM herder_steps t
             JOIN herder_runs r ON r.rid = t.rid
             JOIN sessions s ON s.id = t.session_id
             WHERE r.run_id = ?1",
            &[SqlVal::Text(run.clone())],
        )?;
        for row in step_sessions {
            roots.push(row.get_str(0)?.to_owned());
        }
    }

    let memory_scopes: Vec<String> = r
        .query(
            "SELECT key FROM memory_scopes WHERE kind = 'project' AND key = ?1",
            &[SqlVal::Text(project_key.to_owned())],
        )?
        .into_iter()
        .map(|row| Ok(row.get_str(0)?.to_owned()))
        .collect::<CoreResult<Vec<_>>>()?;

    let sessions = with_descendants(r, roots)?;
    let cross_project_children = collect_cross_project_children(r, project_key, &sessions)?;

    Ok(DeletePlan {
        sessions,
        herder_runs,
        memory_scopes,
        cross_project_children,
    })
}

fn plan_legacy_project_only(r: &dyn MetaRead, project_name: &str) -> CoreResult<DeletePlan> {
    let mut roots: Vec<String> = r
        .query(
            "SELECT s.id FROM sessions s
             WHERE s.project = ?1 AND s.project_key IS NULL
               AND (
                   s.is_child_link = 0
                   OR s.parent_session_id IS NULL
                   OR NOT EXISTS (SELECT 1 FROM sessions p WHERE p.id = s.parent_session_id)
               )",
            &[SqlVal::Text(project_name.to_owned())],
        )?
        .into_iter()
        .map(|row| Ok(row.get_str(0)?.to_owned()))
        .collect::<CoreResult<Vec<_>>>()?;

    let herder_runs: BTreeSet<String> = r
        .query(
            "SELECT run_id FROM herder_runs WHERE repo = ?1 AND project_key IS NULL",
            &[SqlVal::Text(project_name.to_owned())],
        )?
        .into_iter()
        .map(|row| Ok(row.get_str(0)?.to_owned()))
        .collect::<CoreResult<BTreeSet<_>>>()?;

    for run in &herder_runs {
        let step_sessions = r.query(
            "SELECT id FROM sessions WHERE herder_run_id = ?1
             UNION
             SELECT s.id FROM herder_steps t
             JOIN herder_runs r ON r.rid = t.rid
             JOIN sessions s ON s.id = t.session_id
             WHERE r.run_id = ?1",
            &[SqlVal::Text(run.clone())],
        )?;
        for row in step_sessions {
            roots.push(row.get_str(0)?.to_owned());
        }
    }

    let memory_scopes: Vec<String> = r
        .query(
            "SELECT key FROM memory_scopes WHERE kind = 'project' AND label = ?1",
            &[SqlVal::Text(project_name.to_owned())],
        )?
        .into_iter()
        .map(|row| Ok(row.get_str(0)?.to_owned()))
        .collect::<CoreResult<Vec<_>>>()?
        .into_iter()
        .filter(|k| !util::is_canonical_project_key(k))
        .collect();

    Ok(DeletePlan {
        sessions: with_descendants(r, roots)?,
        herder_runs,
        memory_scopes,
        cross_project_children: Vec::new(),
    })
}

/// Plans deletion for either a canonical `project_key` or a legacy short project name.
/// Returns `Ok(Err(candidates))` when a legacy short name resolves to `> 1` distinct `project_key`s.
pub fn plan_project_by_name_or_key(
    r: &dyn MetaRead,
    target: &str,
) -> CoreResult<Result<(Option<String>, DeletePlan), Vec<String>>> {
    match resolve_project_name(r, target)? {
        ProjectNameResolution::Ambiguous(candidates) => Ok(Err(candidates)),
        ProjectNameResolution::UniqueKey(key) => {
            let mut plan = plan_project_by_key(r, &key)?;
            if target != key {
                // Legacy short-name caller that resolved uniquely: also include any unkeyed legacy
                // rows / legacy `local:<name>@<device>` scopes with the same label.
                let legacy = plan_legacy_project_only(r, target)?;
                plan.sessions.extend(legacy.sessions);
                plan.herder_runs.extend(legacy.herder_runs);
                for scope in legacy.memory_scopes {
                    if !plan.memory_scopes.contains(&scope) {
                        plan.memory_scopes.push(scope);
                    }
                }
            }
            Ok(Ok((Some(key), plan)))
        }
        ProjectNameResolution::LegacyOnly => Ok(Ok((None, plan_legacy_project_only(r, target)?))),
    }
}

pub fn plan_project(r: &dyn MetaRead, project_name: &str) -> CoreResult<DeletePlan> {
    match plan_project_by_name_or_key(r, project_name)? {
        Ok((_, plan)) => Ok(plan),
        Err(candidates) => Err(CoreError::Conflict(format!(
            "ambiguous_project: {}",
            candidates.join(", ")
        ))),
    }
}

fn delete_memory_scopes(tx: &mut dyn MetaTx, scope_keys: &[String]) -> CoreResult<()> {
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

fn apply_delete_plan(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    plan: &DeletePlan,
    now_ms: i64,
) -> CoreResult<DeleteOutcome> {
    let delete_after = now_ms + cfg.grace_delete_ms;
    let mut parents: HashSet<String> = HashSet::new();
    let mut surviving_children: BTreeSet<String> = BTreeSet::new();
    let mut tombstones: Vec<String> = Vec::new();
    let mut close_session_ids: Vec<String> = Vec::with_capacity(plan.sessions.len());

    for id in &plan.sessions {
        for row in tx.query(
            "SELECT id FROM sessions WHERE parent_session_id = ?1",
            &[SqlVal::Text(id.clone())],
        )? {
            let cid = row.get_str(0)?.to_owned();
            if !plan.sessions.contains(&cid) {
                surviving_children.insert(cid);
            }
        }
    }

    for id in &plan.sessions {
        close_session_ids.push(id.clone());
        let skey = session_stream_key(id);
        tombstones.push(skey.clone());

        let sid_from_stream = tx
            .query_opt(
                "SELECT id FROM streams WHERE key = ?1",
                &[SqlVal::Text(skey)],
            )?
            .map(|r| r.get_i64(0))
            .transpose()?;
        let sid = match sid_from_stream {
            Some(s) => Some(s),
            None => tx
                .query_opt(
                    "SELECT sid FROM sessions WHERE id = ?1",
                    &[SqlVal::Text(id.clone())],
                )?
                .map(|r| r.get_i64(0))
                .transpose()?,
        };

        if let Some(sid) = sid {
            let sid_u32 = u32::try_from(sid)
                .map_err(|_| CoreError::Internal(anyhow!("sid {sid} exceeds u32")))?;
            if let Some(row) = tx.query_opt(
                "SELECT parent_session_id FROM sessions WHERE sid = ?1",
                &[SqlVal::Int(sid)],
            )? && let Some(parent) = row.get_opt_str(0)?
            {
                parents.insert(parent.to_owned());
            }

            search_seam::retract_search(
                tx,
                Retraction::UpTo {
                    sid: sid_u32,
                    seq: u32::MAX,
                },
                now_ms,
            )?;

            // Retire staged_objects from tail_chunks + full stream prefix.
            let staged = tx.query(
                "SELECT staged_object FROM tail_chunks WHERE stream_id = ?1 AND staged_object IS NOT NULL",
                &[SqlVal::Int(sid)],
            )?;
            for row in staged {
                let key = row.get_str(0)?;
                catalog::insert_retired_object(tx, key, None, false, delete_after)?;
            }
            let prefix = stream_prefix(uid, StreamBucket::Session, sid_u32);
            catalog::insert_retired_object(tx, &prefix, None, true, delete_after)?;

            for sql in [
                "DELETE FROM session_models WHERE sid = ?1",
                "DELETE FROM session_assistant_ids WHERE sid = ?1",
                "DELETE FROM stream_tool_calls WHERE sid = ?1",
                "DELETE FROM session_priced_calls WHERE sid = ?1",
                "DELETE FROM session_links WHERE sid = ?1",
                "DELETE FROM session_hidden WHERE sid = ?1",
                "DELETE FROM session_dream WHERE sid = ?1",
                "DELETE FROM session_day WHERE sid = ?1",
                "DELETE FROM session_activity_day WHERE sid = ?1",
                "DELETE FROM tool_day WHERE sid = ?1",
                "DELETE FROM session_commands WHERE sid = ?1",
                "DELETE FROM tail_chunks WHERE stream_id = ?1",
                "DELETE FROM segments WHERE stream_id = ?1",
                "DELETE FROM sessions WHERE sid = ?1",
                "DELETE FROM streams WHERE id = ?1",
            ] {
                tx.execute(sql, &[SqlVal::Int(sid)])?;
            }
        }

        tx.execute(
            "DELETE FROM hidden_sessions WHERE id = ?1",
            &[SqlVal::Text(id.clone())],
        )?;
        tx.execute(
            "DELETE FROM relay_boards WHERE session_id = ?1",
            &[SqlVal::Text(id.clone())],
        )?;
        tx.execute(
            "DELETE FROM memory_checkpoints WHERE session_id = ?1",
            &[SqlVal::Text(id.clone())],
        )?;
    }

    for run in &plan.herder_runs {
        let rkey = herder_stream_key(run);
        tombstones.push(rkey.clone());

        let rid_from_stream = tx
            .query_opt(
                "SELECT id FROM streams WHERE key = ?1",
                &[SqlVal::Text(rkey.clone())],
            )?
            .map(|r| r.get_i64(0))
            .transpose()?;
        let rid = match rid_from_stream {
            Some(r) => Some(r),
            None => tx
                .query_opt(
                    "SELECT rid FROM herder_runs WHERE run_id = ?1",
                    &[SqlVal::Text(run.clone())],
                )?
                .map(|r| r.get_i64(0))
                .transpose()?,
        };

        if let Some(rid) = rid {
            let rid_u32 = u32::try_from(rid)
                .map_err(|_| CoreError::Internal(anyhow!("rid {rid} exceeds u32")))?;
            let staged = tx.query(
                "SELECT staged_object FROM tail_chunks WHERE stream_id = ?1 AND staged_object IS NOT NULL",
                &[SqlVal::Int(rid)],
            )?;
            for row in staged {
                let key = row.get_str(0)?;
                catalog::insert_retired_object(tx, key, None, false, delete_after)?;
            }
            let prefix = stream_prefix(uid, StreamBucket::Herder, rid_u32);
            catalog::insert_retired_object(tx, &prefix, None, true, delete_after)?;

            for sql in [
                "DELETE FROM herder_steps WHERE rid = ?1",
                "DELETE FROM herder_runs WHERE rid = ?1",
                "DELETE FROM tail_chunks WHERE stream_id = ?1",
                "DELETE FROM segments WHERE stream_id = ?1",
                "DELETE FROM streams WHERE id = ?1",
            ] {
                tx.execute(sql, &[SqlVal::Int(rid)])?;
            }
        }

        let goal_key = format!("{rkey}:goal.md");
        let plan_key = format!("{rkey}:plan.md");
        let doc_objs = tx.query(
            "SELECT object_key FROM documents WHERE (run_id = ?1 OR key IN (?2, ?3)) AND object_key IS NOT NULL",
            &[
                SqlVal::Text(run.clone()),
                SqlVal::Text(goal_key.clone()),
                SqlVal::Text(plan_key.clone()),
            ],
        )?;
        for row in doc_objs {
            let obj_key = row.get_str(0)?;
            catalog::insert_retired_object(tx, obj_key, None, false, delete_after)?;
        }
        tx.execute(
            "DELETE FROM documents WHERE run_id = ?1 OR key IN (?2, ?3)",
            &[
                SqlVal::Text(run.clone()),
                SqlVal::Text(goal_key),
                SqlVal::Text(plan_key),
            ],
        )?;
    }

    if !plan.memory_scopes.is_empty() {
        delete_memory_scopes(tx, &plan.memory_scopes)?;
    }

    catalog::insert_deleted_streams(tx, &tombstones, now_ms)?;

    for parent in parents.iter().filter(|p| !plan.sessions.contains(*p)) {
        catalog::recompute_session_child_count(tx, parent)?;
    }

    for child in &surviving_children {
        crate::fold::refresh_hidden_and_dream(tx, child, now_ms)?;
    }

    catalog::bump_catalog_rev(tx)?;

    Ok(DeleteOutcome {
        deleted_sessions: u64::try_from(plan.sessions.len()).unwrap_or(u64::MAX),
        deleted_herder_runs: u64::try_from(plan.herder_runs.len()).unwrap_or(u64::MAX),
        followup_sweep_at: now_ms + cfg.followup_sweep_ms,
        close_session_ids,
    })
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
    let plan = plan_project_by_key(tx, project_key)?;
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

pub fn delete_project_by_name_or_key_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    target: &str,
    now_ms: i64,
) -> CoreResult<Result<Option<DeleteOutcome>, Vec<String>>> {
    let (resolved_key, plan) = match plan_project_by_name_or_key(tx, target)? {
        Ok(v) => v,
        Err(candidates) => return Ok(Err(candidates)),
    };
    let mut published = catalog::get_published_projects(tx)?;
    let mut was_published = published.remove(target);
    if let Some(ref k) = resolved_key {
        was_published |= published.remove(k);
    }
    if was_published {
        catalog::set_published_projects(tx, &published)?;
    }
    if plan.is_empty() {
        if was_published {
            catalog::bump_catalog_rev(tx)?;
        }
        return Ok(Ok(was_published.then(|| DeleteOutcome {
            deleted_sessions: 0,
            deleted_herder_runs: 0,
            followup_sweep_at: now_ms + cfg.followup_sweep_ms,
            close_session_ids: Vec::new(),
        })));
    }
    Ok(Ok(Some(apply_delete_plan(tx, cfg, uid, &plan, now_ms)?)))
}

pub fn delete_project_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    project_name: &str,
    now_ms: i64,
) -> CoreResult<Option<DeleteOutcome>> {
    match delete_project_by_name_or_key_tx(tx, cfg, uid, project_name, now_ms)? {
        Ok(outcome) => Ok(outcome),
        Err(candidates) => Err(CoreError::Conflict(format!(
            "ambiguous_project: {}",
            candidates.join(", ")
        ))),
    }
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
        // RFC-008 §4.1.3: late-arriving sessions are auto-deleted iff they carry
        // `is_child_link = 1` (`pi-extensions.session-link`) pointing to a tombstoned parent
        // session or reference a tombstoned `herder_run_id`. Plain `/fork` (`is_child_link = 0`)
        // sessions referencing a deleted ancestor remain intact as independent roots.
        let is_orphan = tx
            .query_opt(
                "SELECT EXISTS(SELECT 1 FROM sessions s WHERE s.id = ?1 AND (
                    (s.is_child_link = 1 AND EXISTS(SELECT 1 FROM deleted_streams WHERE key = 'session:' || s.parent_session_id))
                    OR EXISTS(SELECT 1 FROM deleted_streams WHERE key = 'herder:' || s.herder_run_id)
                ))",
                &[SqlVal::Text(id.to_owned())],
            )?
            .map(|r| r.get_bool(0))
            .transpose()?
            .unwrap_or(false);
        if is_orphan {
            roots.push(id.to_owned());
        }
    }
    if roots.is_empty() {
        return Ok(None);
    }
    let plan = DeletePlan {
        sessions: with_descendants(tx, roots)?,
        ..DeletePlan::default()
    };
    Ok(Some(apply_delete_plan(tx, cfg, uid, &plan, now_ms)?))
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;
    use crate::catalog::init_schema;
    use crate::traits::test_support::{FixedClock, MemoryObjects, RusqliteMeta};
    use crate::traits::{ObjResult, ObjectListPage};

    struct PartialFailDeleteObjects {
        inner: MemoryObjects,
        fail_next_delete: Cell<bool>,
    }

    impl Objects for PartialFailDeleteObjects {
        async fn head_size(&self, key: &str) -> ObjResult<u64> {
            self.inner.head_size(key).await
        }
        async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
            self.inner.put(key, data).await
        }
        async fn put_multipart<I>(&self, key: &str, parts: I) -> ObjResult<()>
        where
            I: IntoIterator<Item = Vec<u8>>,
        {
            self.inner.put_multipart(key, parts).await
        }
        async fn create_multipart(&self, key: &str) -> ObjResult<String> {
            self.inner.create_multipart(key).await
        }
        async fn upload_multipart_part(
            &self,
            key: &str,
            upload_id: &str,
            part_number: u16,
            data: &[u8],
        ) -> ObjResult<crate::traits::MultipartUploadedPart> {
            self.inner
                .upload_multipart_part(key, upload_id, part_number, data)
                .await
        }
        async fn complete_multipart(
            &self,
            key: &str,
            upload_id: &str,
            parts: &[crate::traits::MultipartUploadedPart],
        ) -> ObjResult<()> {
            self.inner.complete_multipart(key, upload_id, parts).await
        }
        async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
            self.inner.abort_multipart(key, upload_id).await
        }
        async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
            self.inner.get_range(key, start, end_exclusive).await
        }
        async fn get_stream(
            &self,
            key: &str,
            on_chunk: &mut impl FnMut(&[u8]) -> anyhow::Result<()>,
        ) -> ObjResult<()> {
            self.inner.get_stream(key, on_chunk).await
        }
        async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
            if self.fail_next_delete.replace(false) {
                // Partially delete only the first key, then fail transiently.
                if let Some(first) = keys.first() {
                    self.inner.map.borrow_mut().remove(first);
                }
                return Err(ObjectsError::Transient(anyhow!("injected partial delete_batch")));
            }
            self.inner.delete_batch(keys).await
        }
        async fn list_page(
            &self,
            prefix: &str,
            cursor: Option<&str>,
            limit: usize,
        ) -> ObjResult<ObjectListPage> {
            self.inner.list_page(prefix, cursor, limit).await
        }
    }

    #[tokio::test]
    async fn sweep_gc_partial_delete_failure_retains_failed_rows_and_retries_cleanly() {
        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = PartialFailDeleteObjects {
            inner: MemoryObjects::default(),
            fail_next_delete: Cell::new(true),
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
        assert_eq!(objs.inner.aborted.borrow().len(), 1);

        // Single rows succeeded -> removed from retired_objects; failed prefix row retained!
        let remaining = meta
            .read(|r| catalog::list_due_retired(r, clock.now_ms(), 50))
            .unwrap();
        assert_eq!(remaining.len(), 1);
        assert!(remaining[0].is_prefix);
        assert!(objs.inner.map.borrow().contains_key("u/default/s/00000001/j/b.pjl"));
        assert!(!objs.inner.map.borrow().contains_key("u/default/staging/s1"));
        assert!(!objs.inner.map.borrow().contains_key("u/default/staging/s2"));

        // Second sweep drains the remaining prefix object and clears retired_objects to 0.
        let stats = sweep_gc(&cfg, &meta, &objs, &clock, 50).await.unwrap();
        assert_eq!(stats.retired_deleted, 1);
        assert_eq!(stats.objects_deleted, 1);
        assert!(objs.inner.map.borrow().is_empty());
        assert!(
            meta.read(|r| catalog::list_due_retired(r, clock.now_ms(), 50))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn delete_project_tx_empty_published_project_bumps_catalog_rev() {
        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();

        meta.tx(|tx| {
            let mut published = BTreeSet::new();
            published.insert("empty-proj".to_owned());
            catalog::set_published_projects(tx, &published)
        })
        .unwrap();

        let rev_before = meta
            .read(|r| catalog::get_u64_setting(r, catalog::SETTING_CATALOG_REV))
            .unwrap()
            .unwrap_or(0);

        let outcome = meta
            .tx(|tx| Ok(delete_project_tx(tx, &cfg, "default", "empty-proj", 10_000)?))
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
                .contains("empty-proj")
        );
    }
}
