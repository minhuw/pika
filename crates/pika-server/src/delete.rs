//! Deletion planning for sessions, Herder runs, and projects (spec "Deleting and hiding").
//! Actual deletion runs via `pika_core::gc::delete_session_tx` / `delete_project_tx`.

use std::collections::BTreeSet;

use rusqlite::{Connection, OptionalExtension};
use serde::Serialize;

/// What a deletion removed, or would remove.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Deleted {
    pub deleted_sessions: u64,
    pub deleted_herder_runs: u64,
}

/// The sessions, Herder runs, and memory scopes a deletion covers.
#[derive(Debug, Default)]
pub struct Plan {
    pub sessions: BTreeSet<String>,
    pub herder_runs: BTreeSet<String>,
    /// The project memory scopes labeled with a deleted project's name (`crate::memory`).
    pub memory_scopes: Vec<String>,
}

impl Plan {
    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty() && self.herder_runs.is_empty() && self.memory_scopes.is_empty()
    }

    pub fn counts(&self) -> Deleted {
        Deleted {
            deleted_sessions: self.sessions.len() as u64,
            deleted_herder_runs: self.herder_runs.len() as u64,
        }
    }
}

/// The stream key of a session.
pub fn session_key(id: &str) -> String {
    format!("session:{id}")
}

/// The stream key of a Herder run.
pub fn run_key(run_id: &str) -> String {
    format!("herder:{run_id}")
}

/// `roots` and every recorded descendant, following `sessions.parent_session_id` down; each session once, whatever
/// cycles the links form.
fn with_descendants(conn: &Connection, roots: impl IntoIterator<Item = String>) -> rusqlite::Result<BTreeSet<String>> {
    let mut found = BTreeSet::new();
    let mut stack: Vec<String> = roots.into_iter().collect();
    let mut children = conn.prepare_cached("SELECT id FROM sessions WHERE parent_session_id = ?1")?;
    while let Some(id) = stack.pop() {
        if !found.insert(id.clone()) {
            continue;
        }
        for child in children.query_map([&id], |r| r.get::<_, String>(0))? {
            stack.push(child?);
        }
    }
    Ok(found)
}

fn recorded(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    Ok(conn
        .prepare_cached(crate::read::SESSION_SID_SQL)?
        .query_row([id], |_| Ok(()))
        .optional()?
        .is_some())
}

/// What deleting the session `id` covers: it and its recorded descendants. `None` when it is not recorded.
pub fn plan_session(conn: &Connection, id: &str) -> rusqlite::Result<Option<Plan>> {
    if !recorded(conn, id)? {
        return Ok(None);
    }
    Ok(Some(Plan {
        sessions: with_descendants(conn, [id.to_owned()])?,
        ..Plan::default()
    }))
}

/// What deleting the project `name` covers: its sessions, its Herder runs (by `repo`) and their step sessions, and
/// every recorded descendant of those sessions, whatever their project; and the project memory scopes labeled `name`.
pub fn plan_project(conn: &Connection, name: &str) -> rusqlite::Result<Plan> {
    let mut roots: Vec<String> = conn
        .prepare_cached("SELECT id FROM sessions WHERE project = ?1")?
        .query_map([name], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let herder_runs: BTreeSet<String> = conn
        .prepare_cached("SELECT run_id FROM herder_runs WHERE repo = ?1")?
        .query_map([name], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for run in &herder_runs {
        let steps = conn
            .prepare_cached(
                "SELECT id FROM sessions WHERE herder_run_id = ?1
                 UNION SELECT s.id FROM herder_steps t JOIN herder_runs r ON r.rid = t.rid JOIN sessions s ON s.id = t.session_id
                     WHERE r.run_id = ?1",
            )?
            .query_map([run], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        roots.extend(steps);
    }
    let memory_scopes = crate::memory::project_scope_keys(conn, name)?;
    Ok(Plan {
        sessions: with_descendants(conn, roots)?,
        herder_runs,
        memory_scopes,
    })
}
