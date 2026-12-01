//! Agent memory constants and helpers; route logic lives in `pika_app::memory`.

pub use pika_app::memory::{LIMIT_BYTES, LIMIT_LINES, MAX_ARCHIVAL_NOTES_PER_SCOPE};
pub use pika_core::memory_search::{
    ARCHIVAL, CATEGORIES, PINNED, SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT, TIERS, USER_SCOPE_KEY as USER,
    normalize_repository,
};
use rusqlite::Connection;

/// The pi tools that read and write notes, a dream's included.
pub const TOOL_NAMES: [&str; 6] = [
    "memory_read",
    "memory_save",
    "memory_forget",
    "dream_save",
    "dream_forget",
    "dream_commit",
];

/// The `customType` of the `custom` session entry that holds a session's pinned memory index.
pub const CUSTOM_TYPE: &str = "pika-memory";

/// Whether `name` is one of the memory tools, exactly.
pub fn is_tool(name: &str) -> bool {
    TOOL_NAMES.contains(&name)
}

pub mod dream {
    /// The session-link `agentType` of a dream's own session, which with its descendants is never a scope session.
    pub const AGENT_TYPE: &str = "memory-dream";
}

/// The keys of the project scopes labeled `name`, which deleting the project deletes.
pub fn project_scope_keys(conn: &Connection, name: &str) -> rusqlite::Result<Vec<String>> {
    conn.prepare_cached("SELECT key FROM memory_scopes WHERE kind = 'project' AND label = ?1 ORDER BY key")?
        .query_map([name], |r| r.get(0))?
        .collect()
}
