//! Sessions hidden from the public view (spec "Project publishing"). The owner's flags live in `hidden_sessions`, by
//! session id, outside the derived tables. A dream's own session (session-link `agentType` `memory-dream`) hides
//! itself, without a flag. `session_hidden` derives from both and the parent links (maintained by `pika_core::fold`).

use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, OptionalExtension, params};

use crate::memory::dream::AGENT_TYPE as DREAM;

fn flagged(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    Ok(conn
        .prepare_cached("SELECT 1 FROM hidden_sessions WHERE id = ?1")?
        .query_row([id], |_| Ok(()))
        .optional()?
        .is_some())
}

/// Whether the recorded session is a dream's own session, by its derived link.
fn dream(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    Ok(conn
        .prepare_cached("SELECT 1 FROM sessions s JOIN session_links l ON l.sid = s.sid WHERE s.id = ?1 AND l.agent_type = ?2")?
        .query_row(params![id, DREAM], |_| Ok(()))
        .optional()?
        .is_some())
}

/// The session's sid and its recorded parent's id, when the session is recorded.
fn node(conn: &Connection, id: &str) -> rusqlite::Result<Option<(i64, Option<String>)>> {
    conn.prepare_cached("SELECT sid, parent_session_id FROM sessions WHERE id = ?1")?
        .query_row([id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
}

/// The nearest session among `id` and its recorded ancestors for which `hides` holds, stopping at a cycle.
fn nearest(
    conn: &Connection,
    id: &str,
    hides: impl Fn(&Connection, &str) -> rusqlite::Result<bool>,
) -> rusqlite::Result<Option<String>> {
    let mut seen = HashSet::new();
    let mut current = Some(id.to_owned());
    while let Some(id) = current.take() {
        if !seen.insert(id.clone()) {
            break;
        }
        if hides(conn, &id)? {
            return Ok(Some(id));
        }
        // Only a recorded session leads further up.
        current = node(conn, &id)?.and_then(|(_, parent)| parent);
    }
    Ok(None)
}

/// The nearest session among `id` and its recorded ancestors that hides itself: flagged, or a dream's.
pub fn hidden_by(conn: &Connection, id: &str) -> rusqlite::Result<Option<String>> {
    nearest(conn, id, |conn, id| Ok(flagged(conn, id)? || dream(conn, id)?))
}

/// The owner's view of which sessions are hidden, loaded once per request from the two small tables and applied in
/// Rust, so the read queries keep their plans (as `crate::read::DeviceNames` does).
pub struct Marks {
    hidden: HashSet<String>,
    by: HashMap<String, Option<String>>,
}

impl Marks {
    pub fn load(conn: &Connection) -> rusqlite::Result<Marks> {
        let hidden = conn
            .prepare_cached("SELECT s.id FROM session_hidden h JOIN sessions s USING (sid)")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Marks {
            hidden,
            by: HashMap::new(),
        })
    }

    /// Sets the summary's `hidden` and `hiddenBy`.
    pub fn mark(&mut self, conn: &Connection, summary: &mut crate::read::sessions::SessionSummary) -> rusqlite::Result<()> {
        let hidden = self.hidden.contains(&summary.id);
        summary.hidden = Some(hidden);
        summary.hidden_by = None;
        if hidden {
            if !self.by.contains_key(&summary.id) {
                self.by.insert(summary.id.clone(), hidden_by(conn, &summary.id)?);
            }
            summary.hidden_by = self.by[&summary.id].clone();
        }
        Ok(())
    }
}
