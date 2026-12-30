//! Derived session projections, tool/priced-call tables, session links, dynamic visibility/dream
//! queries, Herder runs/steps (with inline `goal_md`/`plan_md`), and daily activity/tool/command rollups.

use std::collections::{BTreeSet, HashSet};

use anyhow::Result;

use crate::arena::{ArenaEvent, ProjectedArenaMatch};
use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx, assert_bind_limit};

use super::{assert_priced_calls_bound, chunk_params, tuple_placeholders};

/// The one definition of a private session, as SQL text over `session_links` alias `l`: its link
/// has the agent type `memory-dream` or `foreman-arena`, or valid JSON data whose `foremanArena`
/// SQLite compares equal to 1 (`true`, `1`, `1.0`, but not `"true"`). Every statement that hides
/// private sessions is built from these arms; a statement with its own copy could miss a change
/// and expose them. A macro, because `concat!` takes only literals.
///
/// - `dream`, `arena_agent`, `arena_flag`: the three conditions, one for each partial index of
///   `session_links`. `arena_flag` must repeat the condition of `session_links_arena_flag`
///   (`ddl.rs`) term for term, or SQLite does not use that index.
/// - `arena`, `link`: Arena links and private links as one condition, for lookups that start from
///   one session. A set must not use them: no index serves the `OR`.
/// - `root_ids`: the ids of all private sessions, without their descendants.
/// - `hidden_ids`: the ids of all hidden sessions: `hidden_sessions`, the private sessions, and
///   all descendants of both, cycles included. It has 5 terms, the most that a compound `SELECT`
///   may have in a Durable Object.
#[macro_export]
macro_rules! private_session_sql {
    (dream) => {
        "l.agent_type = 'memory-dream'"
    };
    (arena_agent) => {
        "l.agent_type = 'foreman-arena'"
    };
    (arena_flag) => {
        "json_valid(l.data) AND json_extract(l.data, '$.foremanArena') = 1"
    };
    (arena) => {
        concat!(
            "(",
            $crate::private_session_sql!(arena_agent),
            " OR (",
            $crate::private_session_sql!(arena_flag),
            "))"
        )
    };
    (link) => {
        concat!(
            "(",
            $crate::private_session_sql!(dream),
            " OR ",
            $crate::private_session_sql!(arena),
            ")"
        )
    };
    // `CROSS JOIN` fixes the order of the join in SQLite. With a plain `JOIN` the planner walks
    // all of `sessions` and looks up the link of each, and ignores the partial indexes.
    (root_ids) => {
        concat!(
            "SELECT s.id FROM session_links l CROSS JOIN sessions s ON s.sid = l.sid WHERE ",
            $crate::private_session_sql!(dream),
            " UNION SELECT s.id FROM session_links l CROSS JOIN sessions s ON s.sid = l.sid WHERE ",
            $crate::private_session_sql!(arena_agent),
            " UNION SELECT s.id FROM session_links l CROSS JOIN sessions s ON s.sid = l.sid WHERE ",
            $crate::private_session_sql!(arena_flag)
        )
    };
    (hidden_ids) => {
        concat!(
            "WITH RECURSIVE _hs(id) AS (
    SELECT id FROM hidden_sessions
    UNION ",
            $crate::private_session_sql!(root_ids),
            "
    UNION
    SELECT c.id FROM sessions c JOIN _hs h ON c.parent_session_id = h.id
) SELECT id FROM _hs"
        )
    };
}

/// SQL predicate on `session_links` alias `l` identifying private agent roots
/// (`memory-dream`, `foreman-arena`, or `foremanArena: true`), for lookups of one session.
pub const PRIVATE_SESSION_LINK_PREDICATE: &str = private_session_sql!(link);

/// SQL predicate on `session_links` alias `l` identifying Foreman Arena worker roots
/// (`agentType: "foreman-arena"` or `foremanArena: true`), for lookups of one session.
pub const ARENA_SESSION_LINK_PREDICATE: &str = private_session_sql!(arena);

/// Cycle-safe recursive SQL subquery returning all hidden external session IDs (`sessions.id`):
/// explicit `hidden_sessions` roots, `memory-dream` & `foreman-arena` (`foremanArena: true`)
/// linked sessions, and all descendants thereof.
pub const HIDDEN_SESSION_IDS_SQL: &str = private_session_sql!(hidden_ids);

/// Returns `true` iff `ext_id` (or any cycle-safe `parent_session_id` ancestor) is in
/// `hidden_sessions` or has a `memory-dream` / `foreman-arena` (`foremanArena: true`) link.
pub fn is_session_hidden(r: &dyn MetaRead, ext_id: &str) -> Result<bool> {
    r.exists(
        concat!(
            "WITH RECURSIVE anc(id) AS (
            SELECT ?1
            UNION
            SELECT s.parent_session_id FROM sessions s JOIN anc a ON s.id = a.id
            WHERE s.parent_session_id IS NOT NULL
         )
         SELECT 1 FROM anc
         WHERE EXISTS(SELECT 1 FROM hidden_sessions h WHERE h.id = anc.id)
            OR EXISTS(
                SELECT 1 FROM sessions s
                JOIN session_links l ON l.sid = s.sid
                WHERE s.id = anc.id AND ",
            private_session_sql!(link),
            "
            )
         LIMIT 1"
        ),
        sql_params!(ext_id),
    )
}

/// Returns `true` iff `sid` (or any cycle-safe `parent_session_id` ancestor) has a
/// `memory-dream` `session_links` row.
pub fn is_session_dream(r: &dyn MetaRead, sid: i64) -> Result<bool> {
    r.exists(
        concat!(
            "WITH RECURSIVE anc(id) AS (
            SELECT id FROM sessions WHERE sid = ?1
            UNION
            SELECT s.parent_session_id FROM sessions s JOIN anc a ON s.id = a.id
            WHERE s.parent_session_id IS NOT NULL
         )
         SELECT 1 FROM anc
         JOIN sessions s ON s.id = anc.id
         JOIN session_links l ON l.sid = s.sid
         WHERE ",
            private_session_sql!(dream),
            "
         LIMIT 1"
        ),
        sql_params!(sid),
    )
}

/// Returns `true` iff external session `ext_id` (or any cycle-safe `parent_session_id` ancestor)
/// has a `memory-dream` `session_links` row.
pub fn is_session_dream_by_id(r: &dyn MetaRead, ext_id: &str) -> Result<bool> {
    r.exists(
        concat!(
            "WITH RECURSIVE anc(id) AS (
            SELECT ?1
            UNION
            SELECT s.parent_session_id FROM sessions s JOIN anc a ON s.id = a.id
            WHERE s.parent_session_id IS NOT NULL
         )
         SELECT 1 FROM anc
         JOIN sessions s ON s.id = anc.id
         JOIN session_links l ON l.sid = s.sid
         WHERE ",
            private_session_sql!(dream),
            "
         LIMIT 1"
        ),
        sql_params!(ext_id),
    )
}

/// Returns `true` iff `sid` (or any cycle-safe `parent_session_id` ancestor) belongs to a
/// private unsearchable agent subtree (`memory-dream` or `foreman-arena` / `foremanArena: true`).
pub fn is_session_unsearchable(r: &dyn MetaRead, sid: i64) -> Result<bool> {
    r.exists(
        concat!(
            "WITH RECURSIVE anc(id) AS (
            SELECT id FROM sessions WHERE sid = ?1
            UNION
            SELECT s.parent_session_id FROM sessions s JOIN anc a ON s.id = a.id
            WHERE s.parent_session_id IS NOT NULL
         )
         SELECT 1 FROM anc
         JOIN sessions s ON s.id = anc.id
         JOIN session_links l ON l.sid = s.sid
         WHERE ",
            private_session_sql!(link),
            "
         LIMIT 1"
        ),
        sql_params!(sid),
    )
}

/// Returns `true` iff external session `ext_id` (or any cycle-safe `parent_session_id` ancestor)
/// belongs to a private unsearchable agent subtree (`memory-dream` or `foreman-arena`).
pub fn is_session_unsearchable_by_id(r: &dyn MetaRead, ext_id: &str) -> Result<bool> {
    r.exists(
        concat!(
            "WITH RECURSIVE anc(id) AS (
            SELECT ?1
            UNION
            SELECT s.parent_session_id FROM sessions s JOIN anc a ON s.id = a.id
            WHERE s.parent_session_id IS NOT NULL
         )
         SELECT 1 FROM anc
         JOIN sessions s ON s.id = anc.id
         JOIN session_links l ON l.sid = s.sid
         WHERE ",
            private_session_sql!(link),
            "
         LIMIT 1"
        ),
        sql_params!(ext_id),
    )
}

/// Returns `true` iff external session `ext_id` (or any cycle-safe `parent_session_id` ancestor)
/// is a Foreman Arena worker session (`agentType: "foreman-arena"` or `foremanArena: true`).
pub fn is_session_arena_by_id(r: &dyn MetaRead, ext_id: &str) -> Result<bool> {
    r.exists(
        concat!(
            "WITH RECURSIVE anc(id) AS (
            SELECT ?1
            UNION
            SELECT s.parent_session_id FROM sessions s JOIN anc a ON s.id = a.id
            WHERE s.parent_session_id IS NOT NULL
         )
         SELECT 1 FROM anc
         JOIN sessions s ON s.id = anc.id
         JOIN session_links l ON l.sid = s.sid
         WHERE ",
            private_session_sql!(arena),
            "
         LIMIT 1"
        ),
        sql_params!(ext_id),
    )
}

/// Lists `(sid, max_line_count)` for `root_id` and all its recorded cycle-safe descendants.
pub fn list_session_subtree_sids(r: &dyn MetaRead, root_id: &str) -> Result<Vec<(i64, i64)>> {
    r.query_map(
        "WITH RECURSIVE sub(id) AS (
            SELECT ?1
            UNION
            SELECT c.id FROM sessions c JOIN sub p ON c.parent_session_id = p.id
         )
         SELECT s.sid, MAX(COALESCE(st.line_count, 0), COALESCE(s.entry_count, 0))
         FROM sub
         JOIN sessions s ON s.id = sub.id
         LEFT JOIN streams st ON st.id = s.sid",
        sql_params!(root_id),
        |row| Ok((row.col(0)?, row.col(1)?)),
    )
}

#[derive(Clone, Debug, PartialEq)]
pub struct SessionCatalogRow {
    pub sid: i64,
    pub id: String,
    pub device: String,
    pub kind: String,
    pub project: Option<String>,
    pub project_id: Option<String>,
    pub project_id_explicit: bool,
    pub project_key: Option<String>,
    pub cwd: Option<String>,
    pub name: Option<String>,
    pub title: Option<String>,
    pub first_prompt: Option<String>,
    pub version: Option<i64>,
    pub header_parent: Option<String>,
    pub started_at: Option<i64>,
    pub last_at: i64,
    pub entry_count: i64,
    pub turn_count: i64,
    pub models_json: String,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub cost: f64,
    pub parent_session_id: Option<String>,
    pub link: Option<String>,
    pub is_child_link: bool,
    pub child_count: i64,
    pub herder_run_id: Option<String>,
    pub repository: Option<String>,
    pub price_gen: i64,
}

macro_rules! session_upsert_sql {
    ($cost_expr:literal) => {
        concat!(
            "INSERT INTO sessions (
                sid, id, node_id, kind, project, project_id, project_id_explicit, project_key, cwd, name, title, first_prompt, version, header_parent,
                started_at, last_at, entry_count, turn_count, models, input, output, cache_read, cache_write,
                cost, parent_session_id, link, is_child_link, child_count, herder_run_id, repository, price_gen
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23,
                ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31
             )
             ON CONFLICT(sid) DO UPDATE SET
                kind = excluded.kind, project = excluded.project,
                project_id = excluded.project_id, project_id_explicit = excluded.project_id_explicit,
                project_key = excluded.project_key,
                cwd = excluded.cwd, name = excluded.name, title = excluded.title,
                first_prompt = excluded.first_prompt, version = excluded.version,
                header_parent = excluded.header_parent, started_at = excluded.started_at,
                last_at = excluded.last_at, entry_count = excluded.entry_count,
                turn_count = excluded.turn_count, models = excluded.models,
                input = excluded.input, output = excluded.output,
                cache_read = excluded.cache_read, cache_write = excluded.cache_write,
                cost = ",
            $cost_expr,
            ", parent_session_id = excluded.parent_session_id, link = excluded.link,
                is_child_link = excluded.is_child_link, child_count = excluded.child_count,
                herder_run_id = excluded.herder_run_id, repository = excluded.repository,
                price_gen = excluded.price_gen"
        )
    };
}

fn upsert_session_inner(
    tx: &mut dyn MetaTx,
    s: &SessionCatalogRow,
    cost_delta: Option<f64>,
) -> Result<()> {
    let kind = if s.kind == "conversation" {
        "conversation"
    } else {
        "agent"
    };
    let mut params = sql_params!(
        s.sid,
        &s.id,
        &s.device,
        kind,
        s.project.as_deref(),
        s.project_id.as_deref(),
        s.project_id_explicit,
        s.project_key.as_deref(),
        s.cwd.as_deref(),
        s.name.as_deref(),
        s.title.as_deref(),
        s.first_prompt.as_deref(),
        s.version,
        s.header_parent.as_deref(),
        s.started_at,
        s.last_at,
        s.entry_count,
        s.turn_count,
        &s.models_json,
        s.input,
        s.output,
        s.cache_read,
        s.cache_write,
        s.cost,
        s.parent_session_id.as_deref(),
        s.link.as_deref(),
        s.is_child_link,
        s.child_count,
        s.herder_run_id.as_deref(),
        s.repository.as_deref(),
        s.price_gen,
    )
    .to_vec();
    let sql = match cost_delta {
        Some(delta) => {
            params.push(delta.into());
            session_upsert_sql!("MAX(0.0, sessions.cost + ?32)")
        }
        None => session_upsert_sql!("excluded.cost"),
    };
    tx.execute(sql, &params)?;
    Ok(())
}

pub fn upsert_session(tx: &mut dyn MetaTx, s: &SessionCatalogRow) -> Result<()> {
    upsert_session_inner(tx, s, None)
}

/// Upserts a session row while adding only `recorded_cost_delta` to `sessions.cost` on conflict,
/// preserving previously repriced `ESTIMATED` call costs across multi-batch ingests.
pub fn upsert_session_with_cost_delta(
    tx: &mut dyn MetaTx,
    s: &SessionCatalogRow,
    recorded_cost_delta: f64,
) -> Result<()> {
    upsert_session_inner(tx, s, Some(recorded_cost_delta))
}

pub fn count_children_of_session(r: &dyn MetaRead, parent_id: &str) -> Result<i64> {
    r.query_count(
        "SELECT COUNT(*) FROM sessions WHERE parent_session_id = ?1",
        sql_params!(parent_id),
    )
}

pub fn adjust_session_child_count(tx: &mut dyn MetaTx, parent_id: &str, delta: i64) -> Result<()> {
    tx.execute(
        "UPDATE sessions SET child_count = MAX(0, child_count + ?2) WHERE id = ?1",
        sql_params!(parent_id, delta),
    )?;
    Ok(())
}

pub fn recompute_session_child_count(tx: &mut dyn MetaTx, parent_id: &str) -> Result<()> {
    tx.execute(
        "UPDATE sessions SET child_count = (SELECT COUNT(*) FROM sessions WHERE parent_session_id = ?1) WHERE id = ?1",
        sql_params!(parent_id),
    )?;
    Ok(())
}

pub fn insert_session_models(tx: &mut dyn MetaTx, sid: i64, models: &[String]) -> Result<()> {
    for chunk in chunk_params(models, 0, 2) {
        let sql = format!(
            "INSERT OR IGNORE INTO session_models (model, sid) VALUES {}",
            tuple_placeholders(1, chunk.len(), 2)
        );
        let mut params = Vec::with_capacity(chunk.len() * 2);
        for m in chunk {
            params.push(m.into());
            params.push(sid.into());
        }
        assert_bind_limit(&params)?;
        tx.execute(&sql, &params)?;
    }
    Ok(())
}

/// Inserts `(sid, entry_id) -> (seq, turn_idx)`. If `entry_id` was already seen for `sid`,
/// marks `seq = NULL, turn_idx = NULL` (ambiguous duplicate entry_id).
pub fn record_session_assistant_id(
    tx: &mut dyn MetaTx,
    sid: i64,
    entry_id: &str,
    seq: u32,
    turn_idx: Option<u32>,
) -> Result<()> {
    tx.execute(
        "INSERT INTO session_assistant_ids (sid, entry_id, seq, turn_idx)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(sid, entry_id) DO UPDATE SET seq = NULL, turn_idx = NULL",
        sql_params!(sid, entry_id, seq, turn_idx),
    )?;
    Ok(())
}

pub fn get_session_assistant_id(
    r: &dyn MetaRead,
    sid: i64,
    entry_id: &str,
) -> Result<Option<(Option<u32>, Option<u32>)>> {
    r.query_opt_map(
        "SELECT seq, turn_idx FROM session_assistant_ids WHERE sid = ?1 AND entry_id = ?2",
        sql_params!(sid, entry_id),
        |row| Ok((row.col(0)?, row.col(1)?)),
    )
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct StreamToolCallRow => "stream_tool_calls" {
        pub sid: i64,
        pub call_id: String,
        pub call_seq: Option<u32>,
        pub turn_idx: Option<u32>,
        pub name: Option<String>,
        pub started_at: Option<i64>,
        pub part: Option<u16>,
        pub is_memory: bool,
    }
}

pub fn upsert_stream_tool_call_assistant(
    tx: &mut dyn MetaTx,
    row: &StreamToolCallRow,
) -> Result<()> {
    tx.execute(
        "INSERT INTO stream_tool_calls (sid, call_id, call_seq, turn_idx, name, started_at, part, is_memory)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(sid, call_id) DO UPDATE SET
            call_seq = excluded.call_seq,
            turn_idx = excluded.turn_idx,
            name = excluded.name,
            started_at = excluded.started_at,
            part = excluded.part,
            is_memory = MAX(stream_tool_calls.is_memory, excluded.is_memory)",
        sql_params!(
            row.sid,
            &row.call_id,
            row.call_seq,
            row.turn_idx,
            row.name.as_deref(),
            row.started_at,
            row.part,
            row.is_memory,
        ),
    )?;
    Ok(())
}

pub fn upsert_stream_tool_call_result(
    tx: &mut dyn MetaTx,
    sid: i64,
    call_id: &str,
    turn_idx: Option<u32>,
    name: Option<&str>,
    is_memory: bool,
) -> Result<()> {
    tx.execute(
        "INSERT INTO stream_tool_calls (sid, call_id, call_seq, turn_idx, name, started_at, part, is_memory)
         VALUES (?1, ?2, NULL, ?3, ?4, NULL, NULL, ?5)
         ON CONFLICT(sid, call_id) DO UPDATE SET
            is_memory = MAX(stream_tool_calls.is_memory, excluded.is_memory)",
        sql_params!(sid, call_id, turn_idx, name, is_memory),
    )?;
    Ok(())
}

pub fn get_stream_tool_call(
    r: &dyn MetaRead,
    sid: i64,
    call_id: &str,
) -> Result<Option<StreamToolCallRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE sid = ?1 AND call_id = ?2",
            StreamToolCallRow::COLS,
            StreamToolCallRow::TABLE,
        ),
        sql_params!(sid, call_id),
        StreamToolCallRow::from_row,
    )
}

pub fn list_memory_call_ids(r: &dyn MetaRead, sid: i64) -> Result<BTreeSet<String>> {
    Ok(r.query_col::<String>(
        "SELECT call_id FROM stream_tool_calls WHERE sid = ?1 AND is_memory = 1",
        sql_params!(sid),
    )?
    .into_iter()
    .map(|id| crate::redact::truncate_tool_call_id(&id).to_owned())
    .collect())
}

pub fn upsert_stream_arena_call(
    tx: &mut dyn MetaTx,
    sid: i64,
    call_id: &str,
    call_seq: Option<u32>,
) -> Result<()> {
    tx.execute(
        "INSERT INTO stream_arena_calls (sid, call_id, call_seq)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(sid, call_id) DO UPDATE SET
            call_seq = COALESCE(excluded.call_seq, stream_arena_calls.call_seq)",
        sql_params!(sid, call_id, call_seq),
    )?;
    Ok(())
}

pub fn is_stream_arena_call(r: &dyn MetaRead, sid: i64, call_id: &str) -> Result<bool> {
    r.exists(
        "SELECT 1 FROM stream_arena_calls WHERE sid = ?1 AND call_id = ?2 LIMIT 1",
        sql_params!(sid, call_id),
    )
}

pub fn list_arena_call_ids(r: &dyn MetaRead, sid: i64) -> Result<BTreeSet<String>> {
    Ok(r.query_col::<String>(
        "SELECT call_id FROM stream_arena_calls WHERE sid = ?1",
        sql_params!(sid),
    )?
    .into_iter()
    .map(|id| crate::redact::truncate_tool_call_id(&id).to_owned())
    .collect())
}

pub fn upsert_session_priced_calls_chunk(
    tx: &mut dyn MetaTx,
    sid: i64,
    chunk_idx: i64,
    calls_zst: &[u8],
) -> Result<()> {
    assert_priced_calls_bound(calls_zst)?;
    tx.execute(
        "INSERT INTO session_priced_calls (sid, chunk_idx, calls_zst)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(sid, chunk_idx) DO UPDATE SET calls_zst = excluded.calls_zst",
        sql_params!(sid, chunk_idx, calls_zst),
    )?;
    Ok(())
}

pub fn list_session_priced_calls(r: &dyn MetaRead, sid: i64) -> Result<Vec<(i64, Vec<u8>)>> {
    r.query_map(
        "SELECT chunk_idx, calls_zst FROM session_priced_calls WHERE sid = ?1 ORDER BY chunk_idx ASC",
        sql_params!(sid),
        |row| Ok((row.col(0)?, row.col(1)?)),
    )
}

pub fn get_last_session_priced_calls_chunk(
    r: &dyn MetaRead,
    sid: i64,
) -> Result<Option<(i64, Vec<u8>)>> {
    r.query_opt_map(
        "SELECT chunk_idx, calls_zst FROM session_priced_calls WHERE sid = ?1 ORDER BY chunk_idx DESC LIMIT 1",
        sql_params!(sid),
        |row| Ok((row.col(0)?, row.col(1)?)),
    )
}

pub fn max_session_priced_calls_chunk_idx(r: &dyn MetaRead, sid: i64) -> Result<Option<i64>> {
    Ok(r.query_scalar::<Option<i64>>(
        "SELECT MAX(chunk_idx) FROM session_priced_calls WHERE sid = ?1",
        sql_params!(sid),
    )?
    .flatten())
}

pub fn get_next_session_priced_calls_chunk(
    r: &dyn MetaRead,
    sid: i64,
    after_chunk_idx: i64,
    max_chunk_idx: i64,
) -> Result<Option<(i64, Vec<u8>)>> {
    r.query_opt_map(
        "SELECT chunk_idx, calls_zst FROM session_priced_calls
         WHERE sid = ?1 AND chunk_idx > ?2 AND chunk_idx <= ?3
         ORDER BY chunk_idx ASC LIMIT 1",
        sql_params!(sid, after_chunk_idx, max_chunk_idx),
        |row| Ok((row.col(0)?, row.col(1)?)),
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionLinkRow {
    pub sid: i64,
    pub source: String,
    pub seq: Option<i64>,
    pub kind: Option<String>,
    pub parent_session_id: Option<String>,
    pub parent_session_file: Option<String>,
    pub parent_tool_call_id: Option<String>,
    pub agent_id: Option<String>,
    pub parent_agent_id: Option<String>,
    pub workflow_id: Option<String>,
    pub agent_type: Option<String>,
    pub description: Option<String>,
    pub herder_run_id: Option<String>,
    pub herder_step_key: Option<String>,
    pub herder_step_id: Option<String>,
    pub herder_role: Option<String>,
    pub herder_attempt: Option<i64>,
    pub herder_launch: Option<i64>,
    pub data: Option<String>,
}

pub fn upsert_session_link(tx: &mut dyn MetaTx, l: &SessionLinkRow) -> Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO session_links (
            sid, source, seq, kind, parent_session_id, parent_session_file, parent_tool_call_id,
            agent_id, parent_agent_id, workflow_id, agent_type, description,
            herder_run_id, herder_step_key, herder_step_id, herder_role, herder_attempt, herder_launch, data
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19
         )",
        sql_params!(
            l.sid,
            &l.source,
            l.seq,
            l.kind.as_deref(),
            l.parent_session_id.as_deref(),
            l.parent_session_file.as_deref(),
            l.parent_tool_call_id.as_deref(),
            l.agent_id.as_deref(),
            l.parent_agent_id.as_deref(),
            l.workflow_id.as_deref(),
            l.agent_type.as_deref(),
            l.description.as_deref(),
            l.herder_run_id.as_deref(),
            l.herder_step_key.as_deref(),
            l.herder_step_id.as_deref(),
            l.herder_role.as_deref(),
            l.herder_attempt,
            l.herder_launch,
            l.data.as_deref(),
        ),
    )?;
    Ok(())
}

/// The link entry of `sid` as ingest stored it, and the Herder run that it names. `None` when the
/// session has no link entry or its row holds no data.
pub fn get_session_link_entry(
    r: &dyn MetaRead,
    sid: i64,
) -> Result<Option<(String, Option<String>)>> {
    r.query_opt_map(
        "SELECT data, herder_run_id FROM session_links
         WHERE sid = ?1 AND source = 'entry' AND data IS NOT NULL",
        sql_params!(sid),
        |row| Ok((row.col(0)?, row.col(1)?)),
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HerderRunCatalogRow {
    pub rid: i64,
    pub run_id: String,
    pub device: String,
    pub repo: Option<String>,
    pub project_key: Option<String>,
    pub repo_path: Option<String>,
    pub title: Option<String>,
    pub base: Option<String>,
    pub session_id: Option<String>,
    pub status: String,
    pub verdict: Option<String>,
    pub goal_sha256: Option<String>,
    pub plan_sha256: Option<String>,
    pub goal_md: Option<String>,
    pub plan_md: Option<String>,
    pub goal_approved: bool,
    pub delivered: bool,
    pub finished_status: Option<String>,
    pub started_at: Option<i64>,
    pub last_at: i64,
    pub event_count: i64,
    pub step_count: i64,
}

pub fn upsert_herder_run(tx: &mut dyn MetaTx, r: &HerderRunCatalogRow) -> Result<()> {
    tx.execute(
        "INSERT INTO herder_runs (
            rid, run_id, node_id, repo, project_key, repo_path, title, base, session_id, status,
            verdict, goal_sha256, plan_sha256, goal_md, plan_md, goal_approved, delivered, finished_status,
            started_at, last_at, event_count, step_count
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22
         )
         ON CONFLICT(rid) DO UPDATE SET
            repo = excluded.repo, project_key = excluded.project_key, repo_path = excluded.repo_path,
            title = excluded.title, base = excluded.base, session_id = excluded.session_id,
            status = excluded.status, verdict = excluded.verdict, goal_sha256 = excluded.goal_sha256,
            plan_sha256 = excluded.plan_sha256,
            goal_md = COALESCE(excluded.goal_md, herder_runs.goal_md),
            plan_md = COALESCE(excluded.plan_md, herder_runs.plan_md),
            goal_approved = excluded.goal_approved,
            delivered = excluded.delivered, finished_status = excluded.finished_status,
            started_at = excluded.started_at, last_at = excluded.last_at,
            event_count = excluded.event_count, step_count = excluded.step_count",
        sql_params!(
            r.rid,
            &r.run_id,
            &r.device,
            r.repo.as_deref(),
            r.project_key.as_deref(),
            r.repo_path.as_deref(),
            r.title.as_deref(),
            r.base.as_deref(),
            r.session_id.as_deref(),
            &r.status,
            r.verdict.as_deref(),
            r.goal_sha256.as_deref(),
            r.plan_sha256.as_deref(),
            r.goal_md.as_deref(),
            r.plan_md.as_deref(),
            r.goal_approved,
            r.delivered,
            r.finished_status.as_deref(),
            r.started_at,
            r.last_at,
            r.event_count,
            r.step_count,
        ),
    )?;
    Ok(())
}

/// Persists inline `goal_md` / `plan_md` onto an existing (or drafting) `herder_runs` row.
pub fn upsert_herder_run_docs(
    tx: &mut dyn MetaTx,
    rid: i64,
    run_id: &str,
    node_id: &str,
    goal_md: Option<&str>,
    plan_md: Option<&str>,
) -> Result<()> {
    if goal_md.is_none() && plan_md.is_none() {
        return Ok(());
    }
    tx.execute(
        "INSERT INTO herder_runs (rid, run_id, node_id, status, goal_md, plan_md)
         VALUES (?1, ?2, ?3, 'drafting', ?4, ?5)
         ON CONFLICT(rid) DO UPDATE SET
            goal_md = COALESCE(excluded.goal_md, herder_runs.goal_md),
            plan_md = COALESCE(excluded.plan_md, herder_runs.plan_md)",
        sql_params!(rid, run_id, node_id, goal_md, plan_md),
    )?;
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HerderStepCatalogRow {
    pub rid: i64,
    pub key: String,
    pub id: Option<String>,
    pub task: Option<String>,
    pub role: Option<String>,
    pub label: Option<String>,
    pub phase: Option<String>,
    pub status: String,
    pub attempts: i64,
    pub launch: Option<i64>,
    pub session_id: Option<String>,
    pub session_file: Option<String>,
    pub commit_sha: Option<String>,
    pub error: Option<String>,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub first_seq: i64,
}

pub fn get_herder_step(
    r: &dyn MetaRead,
    rid: i64,
    key: &str,
) -> Result<Option<HerderStepCatalogRow>> {
    r.query_opt_map(
        "SELECT rid, key, id, task, role, label, phase, status, attempts, launch,
                session_id, session_file, commit_sha, error, started_at, ended_at, first_seq
         FROM herder_steps WHERE rid = ?1 AND key = ?2",
        sql_params!(rid, key),
        |row| {
            let mut c = row.cursor();
            Ok(HerderStepCatalogRow {
                rid: c.take()?,
                key: c.take()?,
                id: c.take()?,
                task: c.take()?,
                role: c.take()?,
                label: c.take()?,
                phase: c.take()?,
                status: c.take()?,
                attempts: c.take()?,
                launch: c.take()?,
                session_id: c.take()?,
                session_file: c.take()?,
                commit_sha: c.take()?,
                error: c.take()?,
                started_at: c.take()?,
                ended_at: c.take()?,
                first_seq: c.take()?,
            })
        },
    )
}

pub fn upsert_herder_step(tx: &mut dyn MetaTx, s: &HerderStepCatalogRow) -> Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO herder_steps (
            rid, key, id, task, role, label, phase, status, attempts, launch,
            session_id, session_file, commit_sha, error, started_at, ended_at, first_seq
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17
         )",
        sql_params!(
            s.rid,
            &s.key,
            s.id.as_deref(),
            s.task.as_deref(),
            s.role.as_deref(),
            s.label.as_deref(),
            s.phase.as_deref(),
            &s.status,
            s.attempts,
            s.launch,
            s.session_id.as_deref(),
            s.session_file.as_deref(),
            s.commit_sha.as_deref(),
            s.error.as_deref(),
            s.started_at,
            s.ended_at,
            s.first_seq,
        ),
    )?;
    Ok(())
}

pub fn get_session_day_agg(
    r: &dyn MetaRead,
    day: i64,
    sid: i64,
    bucket_kind: i64,
    model: &str,
) -> Result<Option<Vec<u8>>> {
    r.query_scalar(
        "SELECT agg FROM session_day WHERE day = ?1 AND sid = ?2 AND bucket_kind = ?3 AND model = ?4",
        sql_params!(day, sid, bucket_kind, model),
    )
}

pub fn upsert_session_day_agg(
    tx: &mut dyn MetaTx,
    day: i64,
    sid: i64,
    bucket_kind: i64,
    model: &str,
    agg: &[u8],
) -> Result<()> {
    tx.execute(
        "INSERT INTO session_day (day, sid, bucket_kind, model, agg)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(day, sid, bucket_kind, model) DO UPDATE SET agg = excluded.agg",
        sql_params!(day, sid, bucket_kind, model, agg),
    )?;
    Ok(())
}

pub fn insert_session_activity_day(tx: &mut dyn MetaTx, day: i64, sid: i64) -> Result<()> {
    tx.execute(
        "INSERT OR IGNORE INTO session_activity_day (day, sid) VALUES (?1, ?2)",
        sql_params!(day, sid),
    )?;
    Ok(())
}

pub fn upsert_tool_day(
    tx: &mut dyn MetaTx,
    day: i64,
    sid: i64,
    name: &str,
    calls_delta: i64,
    errors_delta: i64,
    last_at: i64,
) -> Result<()> {
    tx.execute(
        "INSERT INTO tool_day (day, sid, name, calls, errors, last_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(day, sid, name) DO UPDATE SET
            calls = tool_day.calls + excluded.calls,
            errors = tool_day.errors + excluded.errors,
            last_at = MAX(tool_day.last_at, excluded.last_at)",
        sql_params!(day, sid, name, calls_delta, errors_delta, last_at),
    )?;
    Ok(())
}

pub fn insert_session_command(
    tx: &mut dyn MetaTx,
    ts: i64,
    sid: i64,
    seq: i64,
    command: &str,
    kind: &str,
    extension: Option<&str>,
) -> Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO session_commands (ts, sid, seq, command, kind, extension)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        sql_params!(ts, sid, seq, command, kind, extension),
    )?;
    Ok(())
}

// ============================================================================
// Foreman Arena Derived Projection Tables (Active-Branch Replay & History)
// ============================================================================

/// Returns `None` when `sid` has never recorded a `foreman-arena` entry, or `Some(active_seq)`
/// indicating the nearest `foreman-arena` ancestor on the session's active branch tip.
pub fn get_session_arena_head(r: &dyn MetaRead, sid: i64) -> Result<Option<Option<u32>>> {
    r.query_opt_map(
        "SELECT active_arena_seq FROM session_arena_heads WHERE sid = ?1 LIMIT 1",
        sql_params!(sid),
        |row| {
            let opt = row
                .get_opt_i64(0)?
                .and_then(|v| u32::try_from(v).ok());
            Ok(opt)
        },
    )
}

pub fn upsert_session_arena_head(
    tx: &mut dyn MetaTx,
    sid: i64,
    active_arena_seq: Option<u32>,
) -> Result<()> {
    tx.execute(
        "INSERT INTO session_arena_heads (sid, active_arena_seq)
         VALUES (?1, ?2)
         ON CONFLICT(sid) DO UPDATE SET active_arena_seq = excluded.active_arena_seq",
        sql_params!(sid, active_arena_seq),
    )?;
    Ok(())
}

pub fn get_session_arena_link(r: &dyn MetaRead, sid: i64, entry_id: &str) -> Result<Option<u32>> {
    Ok(r.query_scalar::<i64>(
        "SELECT nearest_arena_seq FROM session_arena_links WHERE sid = ?1 AND entry_id = ?2 LIMIT 1",
        sql_params!(sid, entry_id),
    )?
    .and_then(|v| u32::try_from(v).ok()))
}

pub fn upsert_session_arena_link(
    tx: &mut dyn MetaTx,
    sid: i64,
    entry_id: &str,
    nearest_arena_seq: u32,
) -> Result<()> {
    tx.execute(
        "INSERT INTO session_arena_links (sid, entry_id, nearest_arena_seq)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(sid, entry_id) DO UPDATE SET nearest_arena_seq = excluded.nearest_arena_seq",
        sql_params!(sid, entry_id, nearest_arena_seq),
    )?;
    Ok(())
}

pub fn delete_session_arena_link(tx: &mut dyn MetaTx, sid: i64, entry_id: &str) -> Result<()> {
    tx.execute(
        "DELETE FROM session_arena_links WHERE sid = ?1 AND entry_id = ?2",
        sql_params!(sid, entry_id),
    )?;
    Ok(())
}

pub fn upsert_session_arena_entry(
    tx: &mut dyn MetaTx,
    sid: i64,
    seq: u32,
    parent_arena_seq: Option<u32>,
    ts: Option<i64>,
    match_id: &str,
    event_json: &str,
) -> Result<()> {
    tx.execute(
        "INSERT INTO session_arena_entries (sid, seq, parent_arena_seq, ts, match_id, event_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(sid, seq) DO UPDATE SET
            parent_arena_seq = excluded.parent_arena_seq,
            ts = excluded.ts,
            match_id = excluded.match_id,
            event_json = excluded.event_json",
        sql_params!(sid, seq, parent_arena_seq, ts, match_id, event_json),
    )?;
    Ok(())
}

/// Walks the active-branch `foreman-arena` chain for `sid` backwards from `active_arena_seq`
/// via `parent_arena_seq` (cycle-safe) and returns chronological `(ts, match_id, ArenaEvent)`.
pub fn load_session_arena_branch(
    r: &dyn MetaRead,
    sid: i64,
    active_arena_seq: u32,
) -> Result<Vec<(Option<i64>, String, ArenaEvent)>> {
    let mut rev_events = Vec::new();
    let mut visited = HashSet::new();
    let mut cur = Some(active_arena_seq);
    while let Some(seq) = cur {
        if !visited.insert(seq) {
            break;
        }
        let Some((parent_seq, ts, match_id, event_json)) = r.query_opt_map(
            "SELECT parent_arena_seq, ts, match_id, event_json
             FROM session_arena_entries
             WHERE sid = ?1 AND seq = ?2
             LIMIT 1",
            sql_params!(sid, seq),
            |row| {
                let p = row
                    .get_opt_i64(0)?
                    .and_then(|v| u32::try_from(v).ok());
                Ok((
                    p,
                    row.get_opt_i64(1)?,
                    row.get_str(2)?.to_owned(),
                    row.get_str(3)?.to_owned(),
                ))
            },
        )?
        else {
            break;
        };
        if let Ok(event) = serde_json::from_str::<ArenaEvent>(&event_json) {
            rev_events.push((ts, match_id, event));
        }
        cur = parent_seq;
    }
    rev_events.reverse();
    Ok(rev_events)
}

/// Atomically replaces all projected active-branch Arena match rows for `sid`.
pub fn replace_session_arena_matches(
    tx: &mut dyn MetaTx,
    sid: i64,
    matches: &[ProjectedArenaMatch],
) -> Result<()> {
    tx.execute(
        "DELETE FROM session_arena_matches WHERE sid = ?1",
        sql_params!(sid),
    )?;
    for m in matches {
        let match_json = serde_json::to_string(m)?;
        let rated = m.rated_tuple();
        tx.execute(
            "INSERT INTO session_arena_matches (
                sid, match_id, started_ms, phase_rank, phase, match_json,
                rated_a_provider, rated_a_model, rated_b_provider, rated_b_model, rated_verdict
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            sql_params!(
                sid,
                &m.match_id,
                m.started_ms,
                i64::from(m.phase_rank()),
                &m.phase,
                &match_json,
                rated.map(|r| r.0),
                rated.map(|r| r.1),
                rated.map(|r| r.2),
                rated.map(|r| r.3),
                rated.map(|r| r.4),
            ),
        )?;
    }
    Ok(())
}
