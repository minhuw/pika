use std::collections::{BTreeSet, HashSet};

use anyhow::{Result, bail};

use crate::sql_params;
use crate::traits::{
    MAX_BIND_PARAMS, MetaRead, MetaReadExt, MetaTx, RowCursor, SqlRow, SqlVal, assert_bind_limit,
};

macro_rules! decode_row {
    ($row:expr => $Struct:ident { $($field:ident $(: $expr:expr)?),* $(,)? }) => {{
        let mut _c = $row.cursor();
        Ok($Struct {
            $($field: decode_row!(@field _c $(, $expr)?),)*
        })
    }};
    (@field $c:ident) => { $c.take()? };
    (@field $c:ident, $e:expr) => { $c.map($e)? };
}
use crate::util::{
    canonicalize_project_root, is_canonical_project_key, local_project_key, repo_project_key,
};
use crate::ws_state::{NodeChannelRow, OfflineOwnerRow, RelayOnlineRow};

/// Non-derived state tables that MUST NEVER be cleared by `pika reindex` (RFC-008 §4.1).
pub const NON_DERIVED_TABLES: &[&str] = &[
    "settings",
    "auth_sessions",
    "nodes",
    "join_tickets",
    "pending_node_deletes",
    "deleted_streams",
    "hidden_sessions",
    "memory_scopes",
    "memory_notes",
    "memory_revisions",
    "memory_dream_leases",
    "memory_dream_batches",
    "memory_checkpoints",
    "relay_rooms",
    "relay_room_members",
    "relay_room_messages",
    "relay_events",
    "relay_mailbox",
    "relay_boards",
    "deck_projects",
    "visitor_day_key",
    "visitor_views",
    "owner_tokens",
    "node_channels",
    "relay_online",
    "relay_remembered",
    "ws_rate_limits",
    "telemetry_hourly",
    "telemetry_anomalies",
    "workspaces",
    "node_agents",
    "agent_sessions",
    "project_key_rebinds",
    "published_project_conflicts",
];

/// Derived projection, rollup, and search index tables rebuilt by `pika reindex`.
/// Strictly disjoint from [`NON_DERIVED_TABLES`].
pub const REINDEX_CLEAR_TABLES: &[&str] = &[
    "session_models",
    "session_assistant_ids",
    "stream_tool_calls",
    "session_priced_calls",
    "session_links",
    "session_hidden",
    "session_dream",
    "sessions",
    "herder_steps",
    "herder_runs",
    "session_day",
    "session_activity_day",
    "tool_day",
    "session_commands",
    "search_hot",
    "index_segments",
    "index_dead_upto",
    "index_dead_doc",
    "flush_leases",
];

pub const MAX_ENCODED_ROW_BYTES: usize = 512 * 1024;
pub const TAIL_CHUNK_SPLIT_THRESHOLD: usize = 384 * 1024;
pub const FOLD_MAX_BYTES: usize = 16 * 1024;
pub const PRICED_CALLS_MAX_BYTES: usize = 256 * 1024;
pub const DOCUMENT_INLINE_MAX_BYTES: usize = 256 * 1024;

pub const SETTING_FLUSHED_HOT_SEQ: &str = "flushed_hot_seq";
pub const SETTING_TOMBSTONE_GEN: &str = "tombstone_gen";
pub const SETTING_CATALOG_REV: &str = "catalog_rev";
pub const SETTING_PRICE_GEN: &str = "price_gen";
pub const SETTING_DERIVED_GENERATION: &str = "derived_generation";
pub const SETTING_PUBLISHED_PROJECTS: &str = "published_projects";

pub const CATALOG_SCHEMA_SQL: &str = r#"
-- ============================================================================
-- A. Non-Derived State Tables (core state tables + owner_tokens + WS Hibernation)
-- ============================================================================

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value BLOB NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS auth_sessions (
    id_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    user_agent TEXT,
    ip TEXT
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    read_access INTEGER NOT NULL DEFAULT 0,
    public_key TEXT,
    legacy_device_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    last_host TEXT
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS join_tickets (
    token_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    claimed_node_spki_hash TEXT,
    claimed_response_json TEXT,
    claimed_at INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS pending_node_deletes (
    node_id TEXT NOT NULL,
    root_session_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, root_session_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS deleted_streams (
    key TEXT PRIMARY KEY,
    deleted_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS hidden_sessions (
    id TEXT PRIMARY KEY,
    hidden_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS memory_scopes (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_scopes_label ON memory_scopes(label);

CREATE TABLE IF NOT EXISTS memory_notes (
    id TEXT PRIMARY KEY,
    scope_key TEXT NOT NULL REFERENCES memory_scopes(key),
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    hook TEXT NOT NULL,
    body TEXT NOT NULL,
    provenance TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    device_id TEXT,
    session_id TEXT,
    sources TEXT NOT NULL DEFAULT '[]',
    last_used_at INTEGER,
    tier TEXT NOT NULL DEFAULT 'pinned' CHECK (tier IN ('pinned', 'archival'))
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_notes_scope ON memory_notes(scope_key, deleted_at);

CREATE TABLE IF NOT EXISTS memory_revisions (
    note_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    action TEXT NOT NULL,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    hook TEXT NOT NULL,
    body TEXT NOT NULL,
    at INTEGER NOT NULL,
    device_id TEXT,
    session_id TEXT,
    reason TEXT,
    provenance TEXT NOT NULL DEFAULT 'agent',
    sources TEXT NOT NULL DEFAULT '[]',
    batch_id TEXT,
    tier TEXT NOT NULL DEFAULT 'pinned' CHECK (tier IN ('pinned', 'archival')),
    PRIMARY KEY (note_id, revision)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_revisions_batch ON memory_revisions(batch_id) WHERE batch_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS memory_dream_leases (
    id TEXT PRIMARY KEY,
    scope_key TEXT NOT NULL,
    mode TEXT NOT NULL,
    device_id TEXT NOT NULL,
    session_id TEXT,
    granted_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    released_at INTEGER,
    outcome TEXT,
    sessions TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_dream_leases_scope ON memory_dream_leases(scope_key, granted_at);

CREATE TABLE IF NOT EXISTS memory_dream_batches (
    id TEXT PRIMARY KEY,
    lease_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    mode TEXT NOT NULL,
    at INTEGER NOT NULL,
    device_id TEXT NOT NULL,
    session_id TEXT,
    dream_session_id TEXT,
    summary TEXT,
    sessions TEXT NOT NULL,
    changes TEXT NOT NULL,
    reverted_at INTEGER,
    commit_id TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_dream_batches_scope ON memory_dream_batches(scope_key, at);
CREATE UNIQUE INDEX IF NOT EXISTS memory_dream_batches_commit ON memory_dream_batches(lease_id, commit_id) WHERE commit_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_dream_batches_lease ON memory_dream_batches(lease_id);

CREATE TABLE IF NOT EXISTS memory_checkpoints (
    scope_key TEXT NOT NULL,
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (scope_key, session_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_checkpoints_session ON memory_checkpoints(session_id);

CREATE TABLE IF NOT EXISTS relay_rooms (
    name TEXT PRIMARY KEY,
    topic TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    representative TEXT,
    next_seq INTEGER NOT NULL,
    kind TEXT NOT NULL DEFAULT 'custom' CHECK (kind IN ('workspace', 'project', 'custom')),
    workspace_id TEXT,
    project_key TEXT,
    archived_at INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS relay_room_members (
    room TEXT NOT NULL,
    session_id TEXT NOT NULL,
    device TEXT,
    name TEXT,
    title TEXT,
    project TEXT,
    model TEXT,
    cwd TEXT,
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (room, session_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS relay_room_messages (
    room TEXT NOT NULL,
    seq INTEGER NOT NULL,
    id TEXT NOT NULL,
    from_json TEXT NOT NULL,
    text TEXT NOT NULL,
    mentions_json TEXT NOT NULL,
    notified_json TEXT NOT NULL,
    urgent INTEGER NOT NULL,
    reply_to TEXT,
    hops INTEGER NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (room, seq)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS relay_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    at INTEGER NOT NULL,
    from_json TEXT NOT NULL,
    to_json TEXT NOT NULL,
    room TEXT,
    mentions_json TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    delivered_at INTEGER,
    urgent INTEGER NOT NULL,
    reply_to TEXT,
    hops INTEGER NOT NULL,
    text TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS relay_mailbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    from_json TEXT NOT NULL,
    to_json TEXT NOT NULL,
    room TEXT,
    mentions_json TEXT NOT NULL,
    text TEXT NOT NULL,
    urgent INTEGER NOT NULL,
    reply_to TEXT,
    hops INTEGER NOT NULL,
    sent_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS relay_boards (
    session_id TEXT PRIMARY KEY,
    device TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    cards_json TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS deck_projects (
    key TEXT PRIMARY KEY,
    name TEXT,
    collapsed INTEGER NOT NULL DEFAULT 0 CHECK (collapsed IN (0, 1)),
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS visitor_day_key (
    day TEXT PRIMARY KEY,
    key BLOB NOT NULL,
    row_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS visitor_views (
    day TEXT NOT NULL,
    country TEXT NOT NULL,
    project TEXT NOT NULL,
    visitor BLOB NOT NULL,
    views INTEGER NOT NULL,
    PRIMARY KEY (day, country, project, visitor)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS owner_tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    last_ip TEXT
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS node_channels (
    channel TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    node_conn_id TEXT NOT NULL,
    client_conn_id TEXT NOT NULL,
    owner_session_hash TEXT,
    owner_token_id TEXT,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS node_channels_token ON node_channels(owner_token_id) WHERE owner_token_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS node_channels_node ON node_channels(node_id);

CREATE TABLE IF NOT EXISTS relay_online (
    session_id TEXT PRIMARY KEY,
    conn_id TEXT NOT NULL,
    device TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    host TEXT NOT NULL,
    name TEXT,
    title TEXT,
    cwd TEXT NOT NULL,
    project TEXT NOT NULL,
    model TEXT,
    busy INTEGER NOT NULL DEFAULT 0 CHECK (busy IN (0, 1)),
    pi_version TEXT,
    relay_version TEXT NOT NULL,
    connected_at INTEGER NOT NULL,
    state_since INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS relay_online_token ON relay_online(token_hash);

CREATE TABLE IF NOT EXISTS relay_remembered (
    session_id TEXT PRIMARY KEY,
    device TEXT NOT NULL,
    until_ms INTEGER NOT NULL,
    seq INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS relay_remembered_until ON relay_remembered(until_ms, seq);

CREATE TABLE IF NOT EXISTS ws_rate_limits (
    scope_key TEXT PRIMARY KEY,
    window_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS telemetry_hourly (
    hour_utc INTEGER PRIMARY KEY,
    payload BLOB NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS telemetry_anomalies (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at_ms INTEGER NOT NULL,
    kind TEXT NOT NULL,
    entry TEXT NOT NULL,
    detail TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    room_name TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS node_agents (
    node_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('agent', 'conversation')),
    workspace_id TEXT,
    project_key TEXT,
    project_name TEXT,
    project_root TEXT,
    cwd TEXT,
    name TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    current_session_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, agent_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_node_agents_workspace ON node_agents (workspace_id) WHERE workspace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_node_agents_project_active ON node_agents (project_key) WHERE kind = 'agent' AND archived = 0 AND project_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS agent_sessions (
    session_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    linked_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_agent_sessions_agent ON agent_sessions (node_id, agent_id);

CREATE TABLE IF NOT EXISTS project_key_rebinds (
    from_key TEXT PRIMARY KEY,
    to_key TEXT NOT NULL,
    rebound_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS published_project_conflicts (
    legacy_name TEXT PRIMARY KEY,
    candidates_json TEXT NOT NULL,
    detected_at INTEGER NOT NULL
) WITHOUT ROWID;

-- ============================================================================
-- B. Catalog, Derived, Rollup, Search, & GC Tables (25 tables)
-- ============================================================================

CREATE TABLE IF NOT EXISTS streams (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL,
    device TEXT NOT NULL DEFAULT '',
    length INTEGER NOT NULL DEFAULT 0,
    sealed_len INTEGER NOT NULL DEFAULT 0,
    line_count INTEGER NOT NULL DEFAULT 0,
    sealed_seq INTEGER NOT NULL DEFAULT 0,
    meta TEXT,
    fold BLOB,
    fold_off INTEGER NOT NULL DEFAULT 0,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    quarantined_at INTEGER
);

CREATE TABLE IF NOT EXISTS tail_chunks (
    stream_id INTEGER NOT NULL,
    chunk_seq INTEGER NOT NULL,
    start_off INTEGER NOT NULL,
    end_off INTEGER NOT NULL,
    inline_bytes BLOB,
    staged_object TEXT,
    staged_bytes INTEGER NOT NULL DEFAULT 0,
    line_index BLOB NOT NULL,
    facts BLOB NOT NULL,
    PRIMARY KEY (stream_id, chunk_seq)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS segments (
    stream_id INTEGER NOT NULL,
    start_off INTEGER NOT NULL,
    end_off INTEGER NOT NULL,
    start_seq INTEGER NOT NULL,
    end_seq INTEGER NOT NULL,
    object TEXT NOT NULL,
    sidecar TEXT NOT NULL,
    pjl_bytes INTEGER NOT NULL DEFAULT 0,
    pdx_bytes INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (stream_id, start_off)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS sessions (
    sid INTEGER PRIMARY KEY,
    id TEXT UNIQUE NOT NULL,
    device TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'agent' CHECK (kind IN ('agent', 'conversation')),
    project TEXT,
    project_key TEXT,
    cwd TEXT,
    name TEXT,
    title TEXT,
    first_prompt TEXT,
    version INTEGER,
    header_parent TEXT,
    started_at INTEGER,
    last_at INTEGER NOT NULL DEFAULT 0,
    entry_count INTEGER NOT NULL DEFAULT 0,
    turn_count INTEGER NOT NULL DEFAULT 0,
    models TEXT NOT NULL DEFAULT '[]',
    input INTEGER NOT NULL DEFAULT 0,
    output INTEGER NOT NULL DEFAULT 0,
    cache_read INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    parent_session_id TEXT,
    link TEXT,
    is_child_link INTEGER NOT NULL DEFAULT 0,
    child_count INTEGER NOT NULL DEFAULT 0,
    herder_run_id TEXT,
    repository TEXT,
    price_gen INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sessions_last ON sessions(last_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sessions_device ON sessions(device, last_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project, last_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sessions_device_project ON sessions(device, project, last_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(parent_session_id);
CREATE INDEX IF NOT EXISTS sessions_herder ON sessions(herder_run_id);
CREATE INDEX IF NOT EXISTS sessions_repo_last ON sessions(repository, last_at, id) WHERE repository IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_price_gen ON sessions(price_gen, sid);

CREATE TABLE IF NOT EXISTS session_models (
    model TEXT NOT NULL,
    sid INTEGER NOT NULL,
    PRIMARY KEY (model, sid)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS session_assistant_ids (
    sid INTEGER NOT NULL,
    entry_id TEXT NOT NULL,
    seq INTEGER,
    turn_idx INTEGER,
    PRIMARY KEY (sid, entry_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS stream_tool_calls (
    sid INTEGER NOT NULL,
    call_id TEXT NOT NULL,
    call_seq INTEGER,
    turn_idx INTEGER,
    name TEXT,
    started_at INTEGER,
    part INTEGER,
    is_memory INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (sid, call_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS session_priced_calls (
    sid INTEGER NOT NULL,
    chunk_idx INTEGER NOT NULL,
    calls_zst BLOB NOT NULL,
    PRIMARY KEY (sid, chunk_idx)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS session_links (
    sid INTEGER PRIMARY KEY,
    source TEXT NOT NULL,
    seq INTEGER,
    kind TEXT,
    parent_session_id TEXT,
    parent_session_file TEXT,
    parent_tool_call_id TEXT,
    agent_id TEXT,
    parent_agent_id TEXT,
    workflow_id TEXT,
    agent_type TEXT,
    description TEXT,
    herder_run_id TEXT,
    herder_step_key TEXT,
    herder_step_id TEXT,
    herder_role TEXT,
    herder_attempt INTEGER,
    herder_launch INTEGER,
    data TEXT
);
CREATE INDEX IF NOT EXISTS session_links_parent ON session_links(parent_session_id);
CREATE INDEX IF NOT EXISTS session_links_herder ON session_links(herder_run_id, herder_step_key);
CREATE INDEX IF NOT EXISTS session_links_dream ON session_links(sid) WHERE agent_type = 'memory-dream';

CREATE TABLE IF NOT EXISTS session_hidden (sid INTEGER PRIMARY KEY);

CREATE TABLE IF NOT EXISTS session_dream (sid INTEGER PRIMARY KEY);

CREATE TABLE IF NOT EXISTS herder_runs (
    rid INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL UNIQUE,
    device TEXT NOT NULL,
    repo TEXT,
    project_key TEXT,
    repo_path TEXT,
    title TEXT,
    base TEXT,
    session_id TEXT,
    status TEXT NOT NULL,
    verdict TEXT,
    goal_sha256 TEXT,
    plan_sha256 TEXT,
    goal_approved INTEGER NOT NULL DEFAULT 0,
    delivered INTEGER NOT NULL DEFAULT 0,
    finished_status TEXT,
    started_at INTEGER,
    last_at INTEGER NOT NULL DEFAULT 0,
    event_count INTEGER NOT NULL DEFAULT 0,
    step_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS herder_runs_last ON herder_runs(last_at DESC, run_id DESC);

CREATE TABLE IF NOT EXISTS herder_steps (
    rid INTEGER NOT NULL,
    key TEXT NOT NULL,
    id TEXT,
    task TEXT,
    role TEXT,
    label TEXT,
    phase TEXT,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    launch INTEGER,
    session_id TEXT,
    session_file TEXT,
    commit_sha TEXT,
    error TEXT,
    started_at INTEGER,
    ended_at INTEGER,
    first_seq INTEGER NOT NULL,
    PRIMARY KEY (rid, key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS herder_steps_order ON herder_steps(rid, first_seq);

CREATE TABLE IF NOT EXISTS documents (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    run_id TEXT,
    device TEXT NOT NULL DEFAULT '',
    inline_content TEXT,
    object_key TEXT,
    object_bytes INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS documents_run ON documents(run_id);

CREATE TABLE IF NOT EXISTS session_day (
    day INTEGER NOT NULL,
    sid INTEGER NOT NULL,
    bucket_kind INTEGER NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    agg BLOB NOT NULL,
    PRIMARY KEY (day, sid, bucket_kind, model)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS session_activity_day (
    day INTEGER NOT NULL,
    sid INTEGER NOT NULL,
    PRIMARY KEY (day, sid)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS tool_day (
    day INTEGER NOT NULL,
    sid INTEGER NOT NULL,
    name TEXT NOT NULL,
    calls INTEGER NOT NULL,
    errors INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    PRIMARY KEY (day, sid, name)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS session_commands (
    ts INTEGER NOT NULL,
    sid INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    command TEXT NOT NULL,
    kind TEXT NOT NULL,
    extension TEXT,
    PRIMARY KEY (ts, sid, seq)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS search_hot (
    hot_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    sid INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    part INTEGER NOT NULL,
    at_ms INTEGER NOT NULL,
    kind INTEGER NOT NULL,
    entry_id TEXT,
    rules_ver INTEGER NOT NULL,
    text_xxh3 BLOB NOT NULL,
    text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS search_hot_doc ON search_hot(sid, seq, part);

CREATE TABLE IF NOT EXISTS index_dead_upto (
    sid INTEGER PRIMARY KEY,
    upto_seq INTEGER NOT NULL,
    gen INTEGER NOT NULL,
    at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS index_dead_doc (
    sid INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    part INTEGER NOT NULL,
    gen INTEGER NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (sid, seq, part)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS index_segments (
    id TEXT PRIMARY KEY,
    byte_size INTEGER NOT NULL,
    pix_bytes INTEGER NOT NULL DEFAULT 0,
    ppos_bytes INTEGER NOT NULL DEFAULT 0,
    pdc_bytes INTEGER NOT NULL DEFAULT 0,
    min_key BLOB NOT NULL,
    max_key BLOB NOT NULL,
    docs INTEGER NOT NULL,
    tokens INTEGER NOT NULL,
    sid_bitmap BLOB NOT NULL,
    rules_ver INTEGER NOT NULL,
    built_gen INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS flush_leases (
    lease_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    start_hot_seq INTEGER,
    max_hot_seq INTEGER,
    input_ids TEXT,
    lease_gen INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    quarantined_at INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS object_intents (
    key TEXT PRIMARY KEY,
    upload_id TEXT,
    expires_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS retired_objects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key_or_prefix TEXT NOT NULL,
    upload_id TEXT,
    is_prefix INTEGER NOT NULL,
    delete_after INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS retired_objects_due ON retired_objects(delete_after, id);
"#;

pub fn chunk_params<T>(
    items: &[T],
    fixed_params: usize,
    params_per_item: usize,
) -> std::slice::Chunks<'_, T> {
    assert!(params_per_item > 0, "params_per_item must be > 0");
    assert!(
        fixed_params < MAX_BIND_PARAMS,
        "fixed_params {fixed_params} must be < MAX_BIND_PARAMS ({MAX_BIND_PARAMS})"
    );
    let per_chunk = ((MAX_BIND_PARAMS - fixed_params) / params_per_item).max(1);
    items.chunks(per_chunk)
}

pub fn placeholders(start_idx: usize, count: usize) -> String {
    let mut out = String::new();
    for i in 0..count {
        if i > 0 {
            out.push_str(", ");
        }
        out.push('?');
        out.push_str(&(start_idx + i).to_string());
    }
    out
}

pub fn tuple_placeholders(start_idx: usize, rows: usize, cols: usize) -> String {
    let mut out = String::new();
    let mut idx = start_idx;
    for r in 0..rows {
        if r > 0 {
            out.push_str(", ");
        }
        out.push('(');
        for c in 0..cols {
            if c > 0 {
                out.push_str(", ");
            }
            out.push('?');
            out.push_str(&idx.to_string());
            idx += 1;
        }
        out.push(')');
    }
    out
}

pub fn estimated_tail_chunk_bytes(
    inline_bytes: Option<&[u8]>,
    staged_object: Option<&str>,
    line_index: &[u8],
    facts: &[u8],
) -> usize {
    inline_bytes.map_or(0, <[u8]>::len)
        + staged_object.map_or(0, str::len)
        + line_index.len()
        + facts.len()
        + 64
}

pub fn assert_row_bound(table: &str, approx_bytes: usize) -> Result<()> {
    if approx_bytes >= MAX_ENCODED_ROW_BYTES {
        bail!(
            "encoded row size {approx_bytes} for table {table} violates < {MAX_ENCODED_ROW_BYTES} byte cap"
        );
    }
    Ok(())
}

pub fn assert_fold_bound(fold: &[u8]) -> Result<()> {
    if fold.len() >= FOLD_MAX_BYTES {
        bail!(
            "streams.fold size {} violates < {FOLD_MAX_BYTES} byte cap",
            fold.len()
        );
    }
    Ok(())
}

pub fn assert_priced_calls_bound(calls_zst: &[u8]) -> Result<()> {
    if calls_zst.len() > PRICED_CALLS_MAX_BYTES {
        bail!(
            "session_priced_calls.calls_zst size {} exceeds {PRICED_CALLS_MAX_BYTES} byte cap",
            calls_zst.len()
        );
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TailLineInput<'a> {
    pub raw_line: &'a [u8],
    pub line_index_entry: [u8; 20],
    pub fact_bytes: &'a [u8],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlannedTailChunk {
    pub chunk_seq: i64,
    pub start_off: u64,
    pub end_off: u64,
    pub line_count: usize,
    pub inline_bytes: Option<Vec<u8>>,
    pub needs_staging: bool,
    pub line_index: Vec<u8>,
    pub facts: Vec<u8>,
}

pub fn plan_tail_chunk_splits(
    start_off: u64,
    start_chunk_seq: i64,
    lines: &[TailLineInput<'_>],
) -> Result<Vec<PlannedTailChunk>> {
    if lines.is_empty() {
        return Ok(Vec::new());
    }
    let mut chunks = Vec::new();
    let mut cur_seq = start_chunk_seq;
    let mut cur_start_off = start_off;
    let mut cur_off = start_off;
    let mut cur_inline = Vec::new();
    let mut cur_line_index = Vec::new();
    let mut cur_facts = Vec::new();
    let mut cur_lines = 0usize;

    let flush_inline = |chunks: &mut Vec<PlannedTailChunk>,
                        cur_seq: &mut i64,
                        cur_start_off: u64,
                        cur_off: u64,
                        cur_lines: &mut usize,
                        cur_inline: &mut Vec<u8>,
                        cur_line_index: &mut Vec<u8>,
                        cur_facts: &mut Vec<u8>|
     -> Result<()> {
        if *cur_lines == 0 {
            return Ok(());
        }
        assert_row_bound(
            "tail_chunks",
            estimated_tail_chunk_bytes(Some(cur_inline), None, cur_line_index, cur_facts),
        )?;
        chunks.push(PlannedTailChunk {
            chunk_seq: *cur_seq,
            start_off: cur_start_off,
            end_off: cur_off,
            line_count: *cur_lines,
            inline_bytes: Some(std::mem::take(cur_inline)),
            needs_staging: false,
            line_index: std::mem::take(cur_line_index),
            facts: std::mem::take(cur_facts),
        });
        *cur_seq += 1;
        *cur_lines = 0;
        Ok(())
    };

    for line in lines {
        let line_wire_len = line.raw_line.len() + 1; // + '\n'
        let single_inline_est = line_wire_len + line.line_index_entry.len() + line.fact_bytes.len() + 64;

        if single_inline_est > TAIL_CHUNK_SPLIT_THRESHOLD {
            flush_inline(
                &mut chunks,
                &mut cur_seq,
                cur_start_off,
                cur_off,
                &mut cur_lines,
                &mut cur_inline,
                &mut cur_line_index,
                &mut cur_facts,
            )?;
            let staged_est = estimated_tail_chunk_bytes(
                None,
                Some("u/default/staging/01ZZZZZZZZZZZZZZZZZZZZZZZZ"),
                &line.line_index_entry,
                line.fact_bytes,
            );
            assert_row_bound("tail_chunks", staged_est)?;
            let next_off = cur_off + line_wire_len as u64;
            chunks.push(PlannedTailChunk {
                chunk_seq: cur_seq,
                start_off: cur_off,
                end_off: next_off,
                line_count: 1,
                inline_bytes: None,
                needs_staging: true,
                line_index: line.line_index_entry.to_vec(),
                facts: line.fact_bytes.to_vec(),
            });
            cur_seq += 1;
            cur_off = next_off;
            cur_start_off = cur_off;
            continue;
        }

        let projected = cur_inline.len() + cur_line_index.len() + cur_facts.len() + single_inline_est;
        if cur_lines > 0 && projected > TAIL_CHUNK_SPLIT_THRESHOLD {
            flush_inline(
                &mut chunks,
                &mut cur_seq,
                cur_start_off,
                cur_off,
                &mut cur_lines,
                &mut cur_inline,
                &mut cur_line_index,
                &mut cur_facts,
            )?;
            cur_start_off = cur_off;
        }

        cur_inline.extend_from_slice(line.raw_line);
        cur_inline.push(b'\n');
        cur_line_index.extend_from_slice(&line.line_index_entry);
        cur_facts.extend_from_slice(line.fact_bytes);
        cur_off += line_wire_len as u64;
        cur_lines += 1;
    }

    flush_inline(
        &mut chunks,
        &mut cur_seq,
        cur_start_off,
        cur_off,
        &mut cur_lines,
        &mut cur_inline,
        &mut cur_line_index,
        &mut cur_facts,
    )?;

    Ok(chunks)
}

pub const CATALOG_RFC008_INDEXES_SQL: &str = r#"
CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_rooms_workspace ON relay_rooms (workspace_id) WHERE workspace_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_rooms_project ON relay_rooms (project_key) WHERE project_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_relay_rooms_kind_archived ON relay_rooms (kind, archived_at);
CREATE INDEX IF NOT EXISTS sessions_project_key ON sessions(project_key, last_at DESC, id DESC) WHERE project_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_kind_last ON sessions(kind, last_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sessions_parent_child_link ON sessions(parent_session_id) WHERE is_child_link = 1;
CREATE INDEX IF NOT EXISTS herder_runs_project_key ON herder_runs(project_key, last_at DESC, run_id DESC) WHERE project_key IS NOT NULL;
"#;

fn table_has_column(tx: &dyn MetaRead, table: &str, col: &str) -> Result<bool> {
    for row in tx.query(&format!("PRAGMA table_info(\"{table}\")"), &[])? {
        if row.get_str(1)? == col {
            return Ok(true);
        }
    }
    Ok(false)
}

fn ensure_column(tx: &mut dyn MetaTx, table: &str, col: &str, col_def: &str) -> Result<()> {
    if !table_has_column(tx, table, col)? {
        tx.execute(&format!("ALTER TABLE {table} ADD COLUMN {col} {col_def}"), &[])?;
    }
    Ok(())
}

fn sqlite_now_ms(tx: &dyn MetaRead) -> i64 {
    tx.query_scalar::<Option<i64>>("SELECT CAST(strftime('%s', 'now') AS INTEGER) * 1000", &[])
        .ok()
        .flatten()
        .flatten()
        .unwrap_or(0)
}

fn dedup_strs(items: &[String]) -> Vec<&str> {
    items
        .iter()
        .map(String::as_str)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn blob_fixed<const N: usize>(c: &mut RowCursor<'_>, what: &str) -> Result<[u8; N]> {
    let b = c.blob()?;
    b.try_into()
        .map_err(|_| anyhow::anyhow!("invalid {what} length {}", b.len()))
}

fn delete_in_chunks<T: Clone + Into<SqlVal>>(
    tx: &mut dyn MetaTx,
    sql_prefix: &str,
    items: &[T],
) -> Result<usize> {
    let mut deleted = 0usize;
    for chunk in chunk_params(items, 0, 1) {
        let sql = format!("{sql_prefix} ({})", placeholders(1, chunk.len()));
        let params: Vec<SqlVal> = chunk.iter().cloned().map(Into::into).collect();
        assert_bind_limit(&params)?;
        deleted += tx.execute(&sql, &params)?;
    }
    Ok(deleted)
}

fn record_poison_attempt(
    tx: &mut dyn MetaTx,
    table: &str,
    pk_col: &str,
    pk_val: SqlVal,
    attempt_count: i64,
    quarantined_at: Option<i64>,
    now_ms: i64,
) -> Result<PoisonJobAction> {
    if quarantined_at.is_some() {
        return Ok(PoisonJobAction::Quarantined);
    }
    let next_attempt = attempt_count.saturating_add(1);
    if next_attempt >= 3 {
        tx.execute(
            &format!("UPDATE {table} SET attempt_count = ?2, quarantined_at = ?3 WHERE {pk_col} = ?1"),
            sql_params!(pk_val, next_attempt, now_ms),
        )?;
        Ok(PoisonJobAction::Quarantined)
    } else {
        tx.execute(
            &format!("UPDATE {table} SET attempt_count = ?2 WHERE {pk_col} = ?1"),
            sql_params!(pk_val, next_attempt),
        )?;
        Ok(PoisonJobAction::from_attempt_count(next_attempt, None))
    }
}

pub fn init_schema(tx: &mut dyn MetaTx) -> Result<()> {
    init_schema_at(tx, None)
}

pub fn init_schema_at(tx: &mut dyn MetaTx, now_ms: Option<i64>) -> Result<()> {
    tx.execute_batch(CATALOG_SCHEMA_SQL)?;

    // Idempotent RFC-008 column upgrades for existing pre-RFC-008 databases.
    const RFC008_COLUMNS: &[(&str, &str, &str)] = &[
        (
            "sessions",
            "kind",
            "TEXT NOT NULL DEFAULT 'agent' CHECK (kind IN ('agent', 'conversation'))",
        ),
        ("sessions", "project_key", "TEXT"),
        ("sessions", "is_child_link", "INTEGER NOT NULL DEFAULT 0"),
        ("herder_runs", "project_key", "TEXT"),
        (
            "relay_rooms",
            "kind",
            "TEXT NOT NULL DEFAULT 'custom' CHECK (kind IN ('workspace', 'project', 'custom'))",
        ),
        ("relay_rooms", "workspace_id", "TEXT"),
        ("relay_rooms", "project_key", "TEXT"),
        ("relay_rooms", "archived_at", "INTEGER"),
        ("relay_room_members", "cwd", "TEXT"),
    ];
    for &(table, col, col_def) in RFC008_COLUMNS {
        ensure_column(tx, table, col, col_def)?;
    }

    tx.execute_batch(CATALOG_RFC008_INDEXES_SQL)?;

    for key in [
        SETTING_FLUSHED_HOT_SEQ,
        SETTING_TOMBSTONE_GEN,
        SETTING_CATALOG_REV,
        SETTING_PRICE_GEN,
        SETTING_DERIVED_GENERATION,
    ] {
        tx.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
            sql_params!(key, 0u64.to_be_bytes().as_slice()),
        )?;
    }

    let effective_now = now_ms.unwrap_or_else(|| sqlite_now_ms(tx));
    upgrade_rfc008_data_tx(tx, effective_now)?;
    Ok(())
}

/// Backfills `sessions.is_child_link`, `sessions.project_key`, `herder_runs.project_key`,
/// and runs fail-closed `published_projects` migration for existing pre-RFC-008 databases.
pub fn upgrade_rfc008_data_tx(tx: &mut dyn MetaTx, now_ms: i64) -> Result<()> {
    // 1. Backfill `sessions.is_child_link = 1` for pre-existing session-link rows.
    tx.execute(
        "UPDATE sessions SET is_child_link = 1
         WHERE is_child_link = 0 AND (
             link IS NOT NULL
             OR EXISTS (SELECT 1 FROM session_links l WHERE l.sid = sessions.sid AND l.source = 'entry')
         )",
        &[],
    )?;

    // 2. Backfill `sessions.project_key` where missing on coding sessions.
    for row in tx.query(
        "SELECT sid, device, project, cwd, repository FROM sessions
         WHERE project_key IS NULL AND kind != 'conversation'
           AND (repository IS NOT NULL OR cwd IS NOT NULL OR project IS NOT NULL)",
        &[],
    )? {
        let (sid, device, project, cwd, repository) = (
            row.get_i64(0)?,
            row.get_str(1)?,
            row.get_opt_str(2)?,
            row.get_opt_str(3)?,
            row.get_opt_str(4)?,
        );
        let raw_key = repository
            .and_then(repo_project_key)
            .or_else(|| {
                cwd.filter(|c| !c.trim().is_empty() && !device.is_empty())
                    .map(|c| local_project_key(device, &canonicalize_project_root(c)))
            })
            .or_else(|| {
                project
                    .filter(|p| !p.trim().is_empty() && !device.is_empty())
                    .map(|p| local_project_key(device, p))
            });
        if let Some(k) = raw_key {
            let resolved = resolve_project_key_rebind(tx, &k)?;
            tx.execute(
                "UPDATE sessions SET project_key = ?2 WHERE sid = ?1",
                sql_params!(sid, resolved),
            )?;
        }
    }

    // 3. Backfill `herder_runs.project_key` where missing.
    for row in tx.query(
        "SELECT rid, device, repo, repo_path FROM herder_runs
         WHERE project_key IS NULL AND (repo_path IS NOT NULL OR repo IS NOT NULL)",
        &[],
    )? {
        let (rid, device, repo, repo_path) = (
            row.get_i64(0)?,
            row.get_str(1)?,
            row.get_opt_str(2)?,
            row.get_opt_str(3)?,
        );
        let raw_key = repo_path
            .filter(|p| !p.trim().is_empty() && !device.is_empty())
            .map(|p| local_project_key(device, &canonicalize_project_root(p)))
            .or_else(|| {
                repo.filter(|r| !r.trim().is_empty() && !device.is_empty())
                    .map(|r| local_project_key(device, r))
            });
        if let Some(k) = raw_key {
            let resolved = resolve_project_key_rebind(tx, &k)?;
            tx.execute(
                "UPDATE herder_runs SET project_key = ?2 WHERE rid = ?1",
                sql_params!(rid, resolved),
            )?;
        }
    }

    // 4. Fail-closed `published_projects` migration (short name -> canonical project_key).
    let _ = migrate_published_projects_tx(tx, now_ms)?;
    Ok(())
}

pub fn get_blob_setting(r: &dyn MetaRead, key: &str) -> Result<Option<Vec<u8>>> {
    r.query_scalar("SELECT value FROM settings WHERE key = ?1", sql_params!(key))
}

pub fn set_blob_setting(tx: &mut dyn MetaTx, key: &str, val: &[u8]) -> Result<()> {
    tx.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        sql_params!(key, val),
    )?;
    Ok(())
}

pub fn get_u64_setting(r: &dyn MetaRead, key: &str) -> Result<Option<u64>> {
    let Some(bytes) = get_blob_setting(r, key)? else {
        return Ok(None);
    };
    if bytes.len() == 8 {
        return Ok(Some(u64::from_be_bytes(bytes.try_into().unwrap())));
    }
    if let Ok(s) = std::str::from_utf8(&bytes)
        && let Ok(n) = s.trim().parse::<u64>()
    {
        return Ok(Some(n));
    }
    bail!("invalid u64 setting {key:?} ({} bytes)", bytes.len())
}

pub fn set_u64_setting(tx: &mut dyn MetaTx, key: &str, val: u64) -> Result<()> {
    set_blob_setting(tx, key, &val.to_be_bytes())
}

pub fn bump_u64_setting(tx: &mut dyn MetaTx, key: &str) -> Result<u64> {
    let cur = get_u64_setting(tx, key)?.unwrap_or(0);
    let next = cur
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("setting {key} u64 overflow"))?;
    set_u64_setting(tx, key, next)?;
    Ok(next)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PoisonJobAction {
    Normal,
    HalfSplit,
    Quarantined,
}

impl PoisonJobAction {
    #[inline]
    pub const fn from_attempt_count(attempt_count: i64, quarantined_at: Option<i64>) -> Self {
        if quarantined_at.is_some() || attempt_count >= 3 {
            Self::Quarantined
        } else if attempt_count >= 2 {
            Self::HalfSplit
        } else {
            Self::Normal
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamRow {
    pub id: i64,
    pub key: String,
    pub kind: String,
    pub device: String,
    pub length: i64,
    pub sealed_len: i64,
    pub line_count: i64,
    pub sealed_seq: i64,
    pub meta: Option<String>,
    pub fold: Option<Vec<u8>>,
    pub fold_off: i64,
    pub attempt_count: i64,
    pub quarantined_at: Option<i64>,
}

const STREAM_COLS: &str = "id, key, kind, device, length, sealed_len, line_count, sealed_seq, meta, fold, fold_off, attempt_count, quarantined_at";

fn stream_from_row(r: &SqlRow) -> Result<StreamRow> {
    decode_row!(r => StreamRow {
        id, key, kind, device, length, sealed_len, line_count, sealed_seq,
        meta, fold, fold_off, attempt_count, quarantined_at,
    })
}

pub fn get_stream_by_key(r: &dyn MetaRead, key: &str) -> Result<Option<StreamRow>> {
    r.query_opt_map(
        &format!("SELECT {STREAM_COLS} FROM streams WHERE key = ?1"),
        sql_params!(key),
        stream_from_row,
    )
}

pub fn get_stream_by_id(r: &dyn MetaRead, id: i64) -> Result<Option<StreamRow>> {
    r.query_opt_map(
        &format!("SELECT {STREAM_COLS} FROM streams WHERE id = ?1"),
        sql_params!(id),
        stream_from_row,
    )
}

pub fn insert_stream(
    tx: &mut dyn MetaTx,
    key: &str,
    kind: &str,
    device: &str,
    meta: Option<&str>,
) -> Result<StreamRow> {
    tx.query_opt_map(
        &format!(
            "INSERT INTO streams (key, kind, device, meta) VALUES (?1, ?2, ?3, ?4) RETURNING {STREAM_COLS}"
        ),
        sql_params!(key, kind, device, meta),
        stream_from_row,
    )?
    .ok_or_else(|| anyhow::anyhow!("INSERT INTO streams returned no row"))
}

/// Atomically increments durable `attempt_count` on `streams` before a `Seal` job runs
/// (`RFC-007` §3.1.3): attempt 1 -> `Normal`, attempt 2 -> `HalfSplit`, attempt >= 3 ->
/// sets `quarantined_at = now_ms` and returns `Quarantined`.
pub fn record_stream_seal_attempt(
    tx: &mut dyn MetaTx,
    stream_id: i64,
    now_ms: i64,
) -> Result<PoisonJobAction> {
    let Some(sr) = get_stream_by_id(tx, stream_id)? else {
        return Ok(PoisonJobAction::Quarantined);
    };
    record_poison_attempt(
        tx,
        "streams",
        "id",
        stream_id.into(),
        sr.attempt_count,
        sr.quarantined_at,
        now_ms,
    )
}

pub fn reset_stream_seal_attempt(tx: &mut dyn MetaTx, stream_id: i64) -> Result<()> {
    tx.execute(
        "UPDATE streams SET attempt_count = 0, quarantined_at = NULL WHERE id = ?1",
        sql_params!(stream_id),
    )?;
    Ok(())
}

pub fn quarantine_stream(tx: &mut dyn MetaTx, stream_id: i64, now_ms: i64) -> Result<()> {
    tx.execute(
        "UPDATE streams SET attempt_count = MAX(attempt_count, 3), quarantined_at = COALESCE(quarantined_at, ?2) WHERE id = ?1",
        sql_params!(stream_id, now_ms),
    )?;
    Ok(())
}

pub fn update_stream_head(
    tx: &mut dyn MetaTx,
    id: i64,
    length: i64,
    line_count: i64,
    fold: Option<&[u8]>,
    fold_off: i64,
) -> Result<()> {
    if let Some(f) = fold {
        assert_fold_bound(f)?;
    }
    tx.execute(
        "UPDATE streams SET length = ?2, line_count = ?3, fold = ?4, fold_off = ?5 WHERE id = ?1",
        sql_params!(id, length, line_count, fold, fold_off),
    )?;
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TailChunkRow {
    pub stream_id: i64,
    pub chunk_seq: i64,
    pub start_off: i64,
    pub end_off: i64,
    pub inline_bytes: Option<Vec<u8>>,
    pub staged_object: Option<String>,
    pub staged_bytes: u64,
    pub line_index: Vec<u8>,
    pub facts: Vec<u8>,
}

const TAIL_CHUNK_COLS: &str =
    "stream_id, chunk_seq, start_off, end_off, inline_bytes, staged_object, staged_bytes, line_index, facts";

fn tail_chunk_from_row(r: &SqlRow) -> Result<TailChunkRow> {
    decode_row!(r => TailChunkRow {
        stream_id, chunk_seq, start_off, end_off, inline_bytes, staged_object, staged_bytes, line_index, facts,
    })
}

pub fn insert_tail_chunk(tx: &mut dyn MetaTx, row: &TailChunkRow) -> Result<()> {
    let est = estimated_tail_chunk_bytes(
        row.inline_bytes.as_deref(),
        row.staged_object.as_deref(),
        &row.line_index,
        &row.facts,
    );
    assert_row_bound("tail_chunks", est)?;
    tx.execute(
        &format!("INSERT INTO tail_chunks ({TAIL_CHUNK_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"),
        sql_params!(
            row.stream_id,
            row.chunk_seq,
            row.start_off,
            row.end_off,
            row.inline_bytes.as_deref(),
            row.staged_object.as_deref(),
            i64::try_from(row.staged_bytes)?,
            &row.line_index,
            &row.facts,
        ),
    )?;
    Ok(())
}

pub fn list_tail_chunks(r: &dyn MetaRead, stream_id: i64) -> Result<Vec<TailChunkRow>> {
    r.query_map(
        &format!("SELECT {TAIL_CHUNK_COLS} FROM tail_chunks WHERE stream_id = ?1 ORDER BY chunk_seq ASC"),
        sql_params!(stream_id),
        tail_chunk_from_row,
    )
}

pub fn delete_tail_chunks_upto(
    tx: &mut dyn MetaTx,
    stream_id: i64,
    max_chunk_seq: i64,
) -> Result<usize> {
    tx.execute(
        "DELETE FROM tail_chunks WHERE stream_id = ?1 AND chunk_seq <= ?2",
        sql_params!(stream_id, max_chunk_seq),
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SegmentRow {
    pub stream_id: i64,
    pub start_off: i64,
    pub end_off: i64,
    pub start_seq: i64,
    pub end_seq: i64,
    pub object: String,
    pub sidecar: String,
    pub pjl_bytes: u64,
    pub pdx_bytes: u64,
}

const SEGMENT_COLS: &str =
    "stream_id, start_off, end_off, start_seq, end_seq, object, sidecar, pjl_bytes, pdx_bytes";

fn segment_from_row(r: &SqlRow) -> Result<SegmentRow> {
    decode_row!(r => SegmentRow {
        stream_id, start_off, end_off, start_seq, end_seq, object, sidecar, pjl_bytes, pdx_bytes,
    })
}

pub fn insert_segment(tx: &mut dyn MetaTx, seg: &SegmentRow) -> Result<()> {
    tx.execute(
        &format!("INSERT INTO segments ({SEGMENT_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"),
        sql_params!(
            seg.stream_id,
            seg.start_off,
            seg.end_off,
            seg.start_seq,
            seg.end_seq,
            &seg.object,
            &seg.sidecar,
            i64::try_from(seg.pjl_bytes)?,
            i64::try_from(seg.pdx_bytes)?,
        ),
    )?;
    Ok(())
}

pub fn list_segments(r: &dyn MetaRead, stream_id: i64) -> Result<Vec<SegmentRow>> {
    r.query_map(
        &format!("SELECT {SEGMENT_COLS} FROM segments WHERE stream_id = ?1 ORDER BY start_off ASC"),
        sql_params!(stream_id),
        segment_from_row,
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObjectIntentRow {
    pub key: String,
    pub upload_id: Option<String>,
    pub expires_at: i64,
}

pub fn insert_object_intents(tx: &mut dyn MetaTx, intents: &[ObjectIntentRow]) -> Result<()> {
    for chunk in chunk_params(intents, 0, 3) {
        let sql = format!(
            "INSERT OR REPLACE INTO object_intents (key, upload_id, expires_at) VALUES {}",
            tuple_placeholders(1, chunk.len(), 3)
        );
        let mut params = Vec::with_capacity(chunk.len() * 3);
        for item in chunk {
            params.push(item.key.clone().into());
            params.push(item.upload_id.clone().into());
            params.push(item.expires_at.into());
        }
        assert_bind_limit(&params)?;
        tx.execute(&sql, &params)?;
    }
    Ok(())
}

/// Atomically verifies and consumes all expected intents iff every deduplicated key is present and
/// unexpired (`expires_at > now_ms`). Returns `Ok(false)` with ZERO mutations if any key is missing
/// or expired, so `Reprepare` inside `Meta::tx` never drops partial intents.
pub fn consume_unexpired_intents(
    tx: &mut dyn MetaTx,
    keys: &[String],
    now_ms: i64,
) -> Result<bool> {
    if keys.is_empty() {
        return Ok(true);
    }
    let unique = dedup_strs(keys);
    let mut valid_count = 0usize;
    for chunk in chunk_params(&unique, 1, 1) {
        let sql = format!(
            "SELECT COUNT(*) FROM object_intents WHERE expires_at > ?1 AND key IN ({})",
            placeholders(2, chunk.len())
        );
        let mut params = Vec::with_capacity(1 + chunk.len());
        params.push(now_ms.into());
        params.extend(chunk.iter().map(|&k| SqlVal::from(k)));
        assert_bind_limit(&params)?;
        valid_count += usize::try_from(tx.query_count(&sql, &params)?)?;
    }
    if valid_count != unique.len() {
        return Ok(false);
    }
    let mut deleted = 0usize;
    for chunk in chunk_params(&unique, 1, 1) {
        let sql = format!(
            "DELETE FROM object_intents WHERE expires_at > ?1 AND key IN ({})",
            placeholders(2, chunk.len())
        );
        let mut params = Vec::with_capacity(1 + chunk.len());
        params.push(now_ms.into());
        params.extend(chunk.iter().map(|&k| SqlVal::from(k)));
        assert_bind_limit(&params)?;
        deleted += tx.execute(&sql, &params)?;
    }
    if deleted != unique.len() {
        bail!(
            "object_intents deleted {deleted} != expected {}",
            unique.len()
        );
    }
    Ok(true)
}

pub fn expire_intents_to_retired(
    tx: &mut dyn MetaTx,
    now_ms: i64,
    delete_after: i64,
) -> Result<usize> {
    let expired = tx.query(
        "DELETE FROM object_intents WHERE expires_at <= ?1 RETURNING key, upload_id",
        sql_params!(now_ms),
    )?;
    let count = expired.len();
    for chunk in chunk_params(&expired, 0, 4) {
        let sql = format!(
            "INSERT INTO retired_objects (key_or_prefix, upload_id, is_prefix, delete_after) VALUES {}",
            tuple_placeholders(1, chunk.len(), 4)
        );
        let mut params = Vec::with_capacity(chunk.len() * 4);
        for row in chunk {
            params.push(row.get_str(0)?.into());
            params.push(row.get_opt_str(1)?.into());
            params.push(0i64.into());
            params.push(delete_after.into());
        }
        assert_bind_limit(&params)?;
        tx.execute(&sql, &params)?;
    }
    Ok(count)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RetiredObjectRow {
    pub id: i64,
    pub key_or_prefix: String,
    pub upload_id: Option<String>,
    pub is_prefix: bool,
    pub delete_after: i64,
}

pub fn insert_retired_object(
    tx: &mut dyn MetaTx,
    key_or_prefix: &str,
    upload_id: Option<&str>,
    is_prefix: bool,
    delete_after: i64,
) -> Result<i64> {
    tx.query_scalar(
        "INSERT INTO retired_objects (key_or_prefix, upload_id, is_prefix, delete_after)
         VALUES (?1, ?2, ?3, ?4) RETURNING id",
        sql_params!(key_or_prefix, upload_id, is_prefix, delete_after),
    )?
    .ok_or_else(|| anyhow::anyhow!("INSERT INTO retired_objects returned no id"))
}

pub fn list_due_retired(
    r: &dyn MetaRead,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<RetiredObjectRow>> {
    r.query_map(
        "SELECT id, key_or_prefix, upload_id, is_prefix, delete_after
         FROM retired_objects WHERE delete_after <= ?1 ORDER BY delete_after ASC, id ASC LIMIT ?2",
        sql_params!(now_ms, limit as i64),
        |row| decode_row!(row => RetiredObjectRow { id, key_or_prefix, upload_id, is_prefix, delete_after }),
    )
}

pub fn delete_retired_ids(tx: &mut dyn MetaTx, ids: &[i64]) -> Result<usize> {
    delete_in_chunks(tx, "DELETE FROM retired_objects WHERE id IN", ids)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OwnerTokenRow {
    pub id: String,
    pub name: String,
    pub token_hash: String,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub last_ip: Option<String>,
}

pub fn insert_owner_token(tx: &mut dyn MetaTx, row: &OwnerTokenRow) -> Result<()> {
    tx.execute(
        "INSERT INTO owner_tokens (id, name, token_hash, created_at, last_seen_at, last_ip)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        sql_params!(
            &row.id,
            &row.name,
            &row.token_hash,
            row.created_at,
            row.last_seen_at,
            row.last_ip.as_deref(),
        ),
    )?;
    Ok(())
}

pub fn get_owner_token_by_hash(r: &dyn MetaRead, token_hash: &str) -> Result<Option<OwnerTokenRow>> {
    r.query_opt_map(
        "SELECT id, name, token_hash, created_at, last_seen_at, last_ip
         FROM owner_tokens WHERE token_hash = ?1",
        sql_params!(token_hash),
        |row| decode_row!(row => OwnerTokenRow { id, name, token_hash, created_at, last_seen_at, last_ip }),
    )
}

pub fn delete_owner_token(tx: &mut dyn MetaTx, id: &str) -> Result<usize> {
    tx.execute("DELETE FROM owner_tokens WHERE id = ?1", sql_params!(id))
}

pub fn touch_owner_token(
    tx: &mut dyn MetaTx,
    id: &str,
    last_seen_at: i64,
    last_ip: Option<&str>,
) -> Result<()> {
    tx.execute(
        "UPDATE owner_tokens SET last_seen_at = ?2, last_ip = COALESCE(?3, last_ip) WHERE id = ?1",
        sql_params!(id, last_seen_at, last_ip),
    )?;
    Ok(())
}

const NODE_CHANNEL_COLS: &str =
    "channel, node_id, node_conn_id, client_conn_id, owner_session_hash, owner_token_id, created_at, last_seen_at";

fn node_channel_from_row(r: &SqlRow) -> Result<NodeChannelRow> {
    decode_row!(r => NodeChannelRow {
        channel, node_id, node_conn_id, client_conn_id,
        owner_session_hash, owner_token_id, created_at, last_seen_at,
    })
}

pub fn upsert_node_channel(tx: &mut dyn MetaTx, row: &NodeChannelRow) -> Result<()> {
    tx.execute(
        &format!(
            "INSERT INTO node_channels ({NODE_CHANNEL_COLS})
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(channel) DO UPDATE SET
                node_id = excluded.node_id,
                node_conn_id = excluded.node_conn_id,
                client_conn_id = excluded.client_conn_id,
                owner_session_hash = excluded.owner_session_hash,
                owner_token_id = excluded.owner_token_id,
                last_seen_at = excluded.last_seen_at"
        ),
        sql_params!(
            &row.channel,
            &row.node_id,
            &row.node_conn_id,
            &row.client_conn_id,
            row.owner_session_hash.as_deref(),
            row.owner_token_id.as_deref(),
            row.created_at,
            row.last_seen_at,
        ),
    )?;
    Ok(())
}

pub fn get_node_channel(r: &dyn MetaRead, channel: &str) -> Result<Option<NodeChannelRow>> {
    r.query_opt_map(
        &format!("SELECT {NODE_CHANNEL_COLS} FROM node_channels WHERE channel = ?1"),
        sql_params!(channel),
        node_channel_from_row,
    )
}

pub fn delete_node_channel(tx: &mut dyn MetaTx, channel: &str) -> Result<usize> {
    tx.execute("DELETE FROM node_channels WHERE channel = ?1", sql_params!(channel))
}

pub fn delete_node_channels_for_conn(tx: &mut dyn MetaTx, conn_id: &str) -> Result<usize> {
    tx.execute(
        "DELETE FROM node_channels WHERE node_conn_id = ?1 OR client_conn_id = ?1",
        sql_params!(conn_id),
    )
}

pub fn channels_for_owner_token(r: &dyn MetaRead, owner_token_id: &str) -> Result<Vec<NodeChannelRow>> {
    r.query_map(
        &format!("SELECT {NODE_CHANNEL_COLS} FROM node_channels WHERE owner_token_id = ?1"),
        sql_params!(owner_token_id),
        node_channel_from_row,
    )
}

pub fn upsert_relay_online(tx: &mut dyn MetaTx, row: &RelayOnlineRow) -> Result<()> {
    tx.execute(
        "INSERT INTO relay_online
            (session_id, conn_id, device, token_hash, host, name, title, cwd, project, model, busy, pi_version, relay_version, connected_at, state_since, last_seen_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
         ON CONFLICT(session_id) DO UPDATE SET
            conn_id = excluded.conn_id,
            device = excluded.device,
            token_hash = excluded.token_hash,
            host = excluded.host,
            name = excluded.name,
            title = excluded.title,
            cwd = excluded.cwd,
            project = excluded.project,
            model = excluded.model,
            busy = excluded.busy,
            pi_version = excluded.pi_version,
            relay_version = excluded.relay_version,
            state_since = excluded.state_since,
            last_seen_at = excluded.last_seen_at",
        sql_params!(
            &row.session_id,
            &row.conn_id,
            &row.device,
            &row.token_hash,
            &row.host,
            row.name.as_deref(),
            row.title.as_deref(),
            &row.cwd,
            &row.project,
            row.model.as_deref(),
            row.busy,
            row.pi_version.as_deref(),
            &row.relay_version,
            row.connected_at,
            row.state_since,
            row.last_seen_at,
        ),
    )?;
    Ok(())
}

pub fn get_relay_online(r: &dyn MetaRead, session_id: &str) -> Result<Option<RelayOnlineRow>> {
    r.query_opt_map(
        "SELECT session_id, conn_id, device, token_hash, host, name, title, cwd, project, model, busy, pi_version, relay_version, connected_at, state_since, last_seen_at
         FROM relay_online WHERE session_id = ?1",
        sql_params!(session_id),
        |row| decode_row!(row => RelayOnlineRow {
            session_id, conn_id, device, token_hash, host, name, title, cwd, project,
            model, busy, pi_version, relay_version, connected_at, state_since, last_seen_at,
        }),
    )
}

pub fn delete_relay_online(tx: &mut dyn MetaTx, session_id: &str) -> Result<usize> {
    tx.execute("DELETE FROM relay_online WHERE session_id = ?1", sql_params!(session_id))
}

pub fn online_conns_for_token_hash(r: &dyn MetaRead, token_hash: &str) -> Result<Vec<String>> {
    r.query_col(
        "SELECT conn_id FROM relay_online WHERE token_hash = ?1",
        sql_params!(token_hash),
    )
}

pub fn upsert_relay_remembered(tx: &mut dyn MetaTx, row: &OfflineOwnerRow) -> Result<()> {
    tx.execute(
        "INSERT INTO relay_remembered (session_id, device, until_ms, seq)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(session_id) DO UPDATE SET
            device = excluded.device,
            until_ms = excluded.until_ms,
            seq = excluded.seq",
        sql_params!(&row.session_id, &row.device, row.until_ms, row.seq as i64),
    )?;
    Ok(())
}

pub fn list_relay_remembered(r: &dyn MetaRead) -> Result<Vec<OfflineOwnerRow>> {
    r.query_map(
        "SELECT session_id, device, until_ms, seq FROM relay_remembered ORDER BY seq ASC",
        &[],
        |row| decode_row!(row => OfflineOwnerRow {
            session_id,
            device,
            until_ms,
            seq: |c| Ok(c.take::<i64>()?.max(0) as u64),
        }),
    )
}

pub fn prune_relay_remembered(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    tx.execute("DELETE FROM relay_remembered WHERE until_ms <= ?1", sql_params!(now_ms))
}

pub fn upsert_ws_rate_limit(
    tx: &mut dyn MetaTx,
    scope_key: &str,
    window_json: &str,
    updated_at: i64,
) -> Result<()> {
    assert_row_bound("ws_rate_limits", scope_key.len() + window_json.len() + 32)?;
    tx.execute(
        "INSERT INTO ws_rate_limits (scope_key, window_json, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(scope_key) DO UPDATE SET
            window_json = excluded.window_json,
            updated_at = excluded.updated_at",
        sql_params!(scope_key, window_json, updated_at),
    )?;
    Ok(())
}

pub fn get_ws_rate_limit(r: &dyn MetaRead, scope_key: &str) -> Result<Option<(String, i64)>> {
    r.query_opt_map(
        "SELECT window_json, updated_at FROM ws_rate_limits WHERE scope_key = ?1",
        sql_params!(scope_key),
        |row| Ok((row.col(0)?, row.col(1)?)),
    )
}

pub fn delete_ws_rate_limit(tx: &mut dyn MetaTx, scope_key: &str) -> Result<usize> {
    tx.execute("DELETE FROM ws_rate_limits WHERE scope_key = ?1", sql_params!(scope_key))
}

// ============================================================================
// Catalog Helpers
// ============================================================================

pub fn get_published_projects(r: &dyn MetaRead) -> Result<BTreeSet<String>> {
    let Some(bytes) = get_blob_setting(r, SETTING_PUBLISHED_PROJECTS)? else {
        return Ok(BTreeSet::new());
    };
    let parsed: BTreeSet<String> = serde_json::from_slice(&bytes)?;
    Ok(parsed)
}

pub fn set_published_projects(tx: &mut dyn MetaTx, projects: &BTreeSet<String>) -> Result<()> {
    let bytes = serde_json::to_vec(projects)?;
    assert_row_bound("settings", SETTING_PUBLISHED_PROJECTS.len() + bytes.len() + 32)?;
    set_blob_setting(tx, SETTING_PUBLISHED_PROJECTS, &bytes)
}

/// Returns `true` iff a session with `(project_key, project)` is publicly visible under `published`.
/// Canonical `project_key` entries match ONLY `sessions.project_key`; legacy short-name entries
/// match `sessions.project` only when non-canonical (ambiguous legacy names are removed fail-closed
/// by [`migrate_published_projects_tx`]).
pub fn is_session_published(
    published: &BTreeSet<String>,
    project_key: Option<&str>,
    project: Option<&str>,
) -> bool {
    if let Some(pk) = project_key
        && !pk.is_empty()
        && published.contains(pk)
    {
        return true;
    }
    if let Some(p) = project
        && !p.is_empty()
        && !is_canonical_project_key(p)
        && published.contains(p)
    {
        return true;
    }
    false
}

/// Resolves any explicit `project_key_rebinds` chain (`from_key -> to_key`), cycle-safe.
pub fn resolve_project_key_rebind(r: &dyn MetaRead, key: &str) -> Result<String> {
    let mut cur = key.to_owned();
    let mut seen = HashSet::new();
    for _ in 0..8 {
        if !seen.insert(cur.clone()) {
            break;
        }
        let Some(next) = r.query_scalar::<String>(
            "SELECT to_key FROM project_key_rebinds WHERE from_key = ?1",
            sql_params!(&cur),
        )?
        else {
            break;
        };
        cur = next;
    }
    Ok(cur)
}

pub fn upsert_project_key_rebind(
    tx: &mut dyn MetaTx,
    from_key: &str,
    to_key: &str,
    rebound_at: i64,
) -> Result<()> {
    let params = sql_params!(from_key, to_key, rebound_at);
    tx.execute(
        "INSERT INTO project_key_rebinds (from_key, to_key, rebound_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(from_key) DO UPDATE SET to_key = excluded.to_key, rebound_at = excluded.rebound_at",
        params,
    )?;
    // Flatten any existing chains pointing at `from_key` to point straight to `to_key`.
    tx.execute(
        "UPDATE project_key_rebinds SET to_key = ?2, rebound_at = ?3 WHERE to_key = ?1 AND from_key != ?2",
        params,
    )?;
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublishedProjectConflictRow {
    pub legacy_name: String,
    pub candidates: Vec<String>,
    pub detected_at: i64,
}

fn published_conflict_from_row(r: &SqlRow) -> Result<PublishedProjectConflictRow> {
    decode_row!(r => PublishedProjectConflictRow {
        legacy_name,
        candidates: |c| c.json_or_default(),
        detected_at,
    })
}

pub fn list_published_project_conflicts(
    r: &dyn MetaRead,
) -> Result<Vec<PublishedProjectConflictRow>> {
    r.query_map(
        "SELECT legacy_name, candidates_json, detected_at
         FROM published_project_conflicts ORDER BY legacy_name ASC",
        &[],
        published_conflict_from_row,
    )
}

pub fn get_published_project_conflict(
    r: &dyn MetaRead,
    legacy_name: &str,
) -> Result<Option<PublishedProjectConflictRow>> {
    r.query_opt_map(
        "SELECT legacy_name, candidates_json, detected_at
         FROM published_project_conflicts WHERE legacy_name = ?1",
        sql_params!(legacy_name),
        published_conflict_from_row,
    )
}

pub fn upsert_published_project_conflict(
    tx: &mut dyn MetaTx,
    legacy_name: &str,
    candidates: &[String],
    detected_at: i64,
) -> Result<()> {
    let json_str = serde_json::to_string(candidates)?;
    tx.execute(
        "INSERT INTO published_project_conflicts (legacy_name, candidates_json, detected_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(legacy_name) DO UPDATE SET
            candidates_json = excluded.candidates_json,
            detected_at = excluded.detected_at",
        sql_params!(legacy_name, json_str, detected_at),
    )?;
    Ok(())
}

pub fn delete_published_project_conflict(tx: &mut dyn MetaTx, legacy_name: &str) -> Result<usize> {
    tx.execute(
        "DELETE FROM published_project_conflicts WHERE legacy_name = ?1",
        sql_params!(legacy_name),
    )
}

/// Lists sorted distinct canonical `project_key`s matching a short display name `project_name`
/// across `sessions`, `herder_runs`, and canonical `memory_scopes`.
pub fn distinct_project_keys_for_name(r: &dyn MetaRead, project_name: &str) -> Result<Vec<String>> {
    r.query_col(
        "SELECT DISTINCT project_key FROM sessions WHERE project = ?1 AND project_key IS NOT NULL
         UNION
         SELECT DISTINCT project_key FROM herder_runs WHERE repo = ?1 AND project_key IS NOT NULL
         UNION
         SELECT DISTINCT key FROM memory_scopes
          WHERE kind = 'project' AND label = ?1
            AND (key LIKE 'repo:%' OR (key LIKE 'local:%:%' AND key NOT LIKE '%@%'))
         ORDER BY 1 ASC",
        sql_params!(project_name),
    )
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PublishedMigrationReport {
    pub auto_migrated: Vec<(String, String)>,
    pub conflicts: Vec<(String, Vec<String>)>,
}

/// Fail-closed migration of legacy short-name entries in `published_projects` to canonical `project_key`:
/// - Unique match (`1` distinct `project_key`) -> auto-migrated to `project_key`.
/// - Ambiguous match (`> 1` distinct `project_key`s) -> fail closed: removed from live
///   `published_projects` and recorded in `published_project_conflicts`.
/// - Canonical `project_key` entries follow `project_key_rebinds`.
pub fn migrate_published_projects_tx(
    tx: &mut dyn MetaTx,
    now_ms: i64,
) -> Result<PublishedMigrationReport> {
    let mut current = get_published_projects(tx)?;
    // Also read legacy SQL `published_projects` table if a pre-v2 DB had one.
    let has_legacy_table = tx
        .query_opt(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'published_projects'",
            &[],
        )?
        .is_some();
    if has_legacy_table {
        let col = if table_has_column(tx, "published_projects", "project_key")? {
            Some("project_key")
        } else if table_has_column(tx, "published_projects", "project")? {
            Some("project")
        } else {
            None
        };
        if let Some(col_name) = col {
            for row in tx.query(&format!("SELECT \"{col_name}\" FROM published_projects"), &[])? {
                if let Ok(s) = row.get_str(0)
                    && !s.trim().is_empty()
                {
                    current.insert(s.to_owned());
                }
            }
        }
    }

    if current.is_empty() {
        return Ok(PublishedMigrationReport::default());
    }

    let mut migrated = BTreeSet::new();
    let mut changed = false;
    let mut report = PublishedMigrationReport::default();

    for entry in &current {
        if is_canonical_project_key(entry) {
            let resolved = resolve_project_key_rebind(tx, entry)?;
            if &resolved != entry {
                changed = true;
            }
            migrated.insert(resolved);
            continue;
        }
        let candidates = distinct_project_keys_for_name(tx, entry)?;
        match candidates.as_slice() {
            [single] => {
                let resolved = resolve_project_key_rebind(tx, single)?;
                migrated.insert(resolved.clone());
                report.auto_migrated.push((entry.clone(), resolved));
                changed = true;
            }
            many if many.len() > 1 => {
                // Fail closed: remove from live public visibility and persist conflict.
                let mut resolved_candidates = BTreeSet::new();
                for c in many {
                    resolved_candidates.insert(resolve_project_key_rebind(tx, c)?);
                }
                let final_cands: Vec<String> = resolved_candidates.into_iter().collect();
                if final_cands.len() == 1 {
                    migrated.insert(final_cands[0].clone());
                    report
                        .auto_migrated
                        .push((entry.clone(), final_cands[0].clone()));
                } else {
                    upsert_published_project_conflict(tx, entry, &final_cands, now_ms)?;
                    report.conflicts.push((entry.clone(), final_cands));
                }
                changed = true;
            }
            _ => {
                // 0 matching project keys yet: keep entry without creating a conflict.
                migrated.insert(entry.clone());
            }
        }
    }

    if changed || has_legacy_table {
        set_published_projects(tx, &migrated)?;
    }
    Ok(report)
}

/// Sweeps `kind = 'project'` rooms whose `archived_at IS NOT NULL AND archived_at <= cutoff_ms`
/// (30-day retention window per RFC-008 §4.2.3).
pub fn sweep_expired_archived_project_rooms(tx: &mut dyn MetaTx, cutoff_ms: i64) -> Result<usize> {
    let names: Vec<String> = tx.query_col(
        "SELECT name FROM relay_rooms
         WHERE kind = 'project' AND archived_at IS NOT NULL AND archived_at <= ?1",
        sql_params!(cutoff_ms),
    )?;
    let mut deleted = 0usize;
    for name in names {
        let p = sql_params!(&name);
        tx.execute("DELETE FROM relay_room_messages WHERE room = ?1", p)?;
        tx.execute("DELETE FROM relay_room_members WHERE room = ?1", p)?;
        deleted += tx.execute("DELETE FROM relay_rooms WHERE name = ?1", p)?;
    }
    Ok(deleted)
}

pub fn bump_catalog_rev(tx: &mut dyn MetaTx) -> Result<u64> {
    bump_u64_setting(tx, SETTING_CATALOG_REV)
}

pub fn bump_derived_generation(tx: &mut dyn MetaTx) -> Result<u64> {
    bump_u64_setting(tx, SETTING_DERIVED_GENERATION)
}

pub fn is_stream_deleted(r: &dyn MetaRead, key: &str) -> Result<bool> {
    r.exists("SELECT 1 FROM deleted_streams WHERE key = ?1", sql_params!(key))
}

pub fn filter_deleted_streams(r: &dyn MetaRead, keys: &[String]) -> Result<BTreeSet<String>> {
    let mut out = BTreeSet::new();
    if keys.is_empty() {
        return Ok(out);
    }
    let unique = dedup_strs(keys);
    for chunk in chunk_params(&unique, 0, 1) {
        let sql = format!(
            "SELECT key FROM deleted_streams WHERE key IN ({})",
            placeholders(1, chunk.len())
        );
        let params: Vec<SqlVal> = chunk.iter().map(|&k| k.into()).collect();
        assert_bind_limit(&params)?;
        out.extend(r.query_col::<String>(&sql, &params)?);
    }
    Ok(out)
}

pub fn insert_deleted_streams(tx: &mut dyn MetaTx, keys: &[String], now_ms: i64) -> Result<()> {
    if keys.is_empty() {
        return Ok(());
    }
    let unique = dedup_strs(keys);
    for chunk in chunk_params(&unique, 0, 2) {
        let sql = format!(
            "INSERT OR REPLACE INTO deleted_streams (key, deleted_at) VALUES {}",
            tuple_placeholders(1, chunk.len(), 2)
        );
        let mut params = Vec::with_capacity(chunk.len() * 2);
        for &k in chunk {
            params.push(k.into());
            params.push(now_ms.into());
        }
        assert_bind_limit(&params)?;
        tx.execute(&sql, &params)?;
    }
    Ok(())
}

pub fn update_stream_ingest(
    tx: &mut dyn MetaTx,
    id: i64,
    length: i64,
    line_count: i64,
    meta: Option<&str>,
    fold: Option<&[u8]>,
    fold_off: i64,
) -> Result<()> {
    if let Some(f) = fold {
        assert_fold_bound(f)?;
    }
    tx.execute(
        "UPDATE streams
         SET length = ?2, line_count = ?3, meta = COALESCE(?4, meta), fold = ?5, fold_off = ?6
         WHERE id = ?1",
        sql_params!(id, length, line_count, meta, fold, fold_off),
    )?;
    Ok(())
}

pub fn update_stream_seal(
    tx: &mut dyn MetaTx,
    id: i64,
    sealed_len: i64,
    sealed_seq: i64,
    fold: Option<&[u8]>,
    fold_off: i64,
) -> Result<()> {
    if let Some(f) = fold {
        assert_fold_bound(f)?;
    }
    tx.execute(
        "UPDATE streams
         SET sealed_len = ?2, sealed_seq = ?3, fold = COALESCE(?4, fold), fold_off = ?5
         WHERE id = ?1",
        sql_params!(id, sealed_len, sealed_seq, fold, fold_off),
    )?;
    Ok(())
}

pub fn list_segments_covering(
    r: &dyn MetaRead,
    stream_id: i64,
    start_off: i64,
    end_off: i64,
) -> Result<Vec<SegmentRow>> {
    r.query_map(
        &format!(
            "SELECT {SEGMENT_COLS} FROM segments
             WHERE stream_id = ?1 AND end_off > ?2 AND start_off < ?3 ORDER BY start_off ASC"
        ),
        sql_params!(stream_id, start_off, end_off),
        segment_from_row,
    )
}

pub fn list_tail_chunks_range(
    r: &dyn MetaRead,
    stream_id: i64,
    start_off: i64,
    end_off: i64,
) -> Result<Vec<TailChunkRow>> {
    r.query_map(
        &format!(
            "SELECT {TAIL_CHUNK_COLS} FROM tail_chunks
             WHERE stream_id = ?1 AND end_off > ?2 AND start_off < ?3 ORDER BY chunk_seq ASC"
        ),
        sql_params!(stream_id, start_off, end_off),
        tail_chunk_from_row,
    )
}

pub fn max_tail_chunk_seq(r: &dyn MetaRead, stream_id: i64) -> Result<Option<i64>> {
    Ok(r.query_scalar::<Option<i64>>(
        "SELECT MAX(chunk_seq) FROM tail_chunks WHERE stream_id = ?1",
        sql_params!(stream_id),
    )?
    .flatten())
}

#[derive(Clone, Debug, PartialEq)]
pub struct SessionCatalogRow {
    pub sid: i64,
    pub id: String,
    pub device: String,
    pub kind: String,
    pub project: Option<String>,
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
                sid, id, device, kind, project, project_key, cwd, name, title, first_prompt, version, header_parent,
                started_at, last_at, entry_count, turn_count, models, input, output, cache_read, cache_write,
                cost, parent_session_id, link, is_child_link, child_count, herder_run_id, repository, price_gen
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
                ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21,
                ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29
             )
             ON CONFLICT(sid) DO UPDATE SET
                kind = excluded.kind, project = excluded.project, project_key = excluded.project_key,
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
            session_upsert_sql!("MAX(0.0, sessions.cost + ?30)")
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamToolCallRow {
    pub sid: i64,
    pub call_id: String,
    pub call_seq: Option<u32>,
    pub turn_idx: Option<u32>,
    pub name: Option<String>,
    pub started_at: Option<i64>,
    pub part: Option<u16>,
    pub is_memory: bool,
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
        "SELECT sid, call_id, call_seq, turn_idx, name, started_at, part, is_memory
         FROM stream_tool_calls WHERE sid = ?1 AND call_id = ?2",
        sql_params!(sid, call_id),
        |row| decode_row!(row => StreamToolCallRow {
            sid, call_id, call_seq, turn_idx, name, started_at, part, is_memory,
        }),
    )
}

pub fn list_memory_call_ids(r: &dyn MetaRead, sid: i64) -> Result<BTreeSet<String>> {
    Ok(r.query_col::<String>(
        "SELECT call_id FROM stream_tool_calls WHERE sid = ?1 AND is_memory = 1",
        sql_params!(sid),
    )?
    .into_iter()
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
            rid, run_id, device, repo, project_key, repo_path, title, base, session_id, status,
            verdict, goal_sha256, plan_sha256, goal_approved, delivered, finished_status,
            started_at, last_at, event_count, step_count
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20
         )
         ON CONFLICT(rid) DO UPDATE SET
            repo = excluded.repo, project_key = excluded.project_key, repo_path = excluded.repo_path,
            title = excluded.title, base = excluded.base, session_id = excluded.session_id,
            status = excluded.status, verdict = excluded.verdict, goal_sha256 = excluded.goal_sha256,
            plan_sha256 = excluded.plan_sha256, goal_approved = excluded.goal_approved,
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocumentCatalogRow {
    pub key: String,
    pub kind: String,
    pub run_id: Option<String>,
    pub device: String,
    pub inline_content: Option<String>,
    pub object_key: Option<String>,
    pub object_bytes: u64,
    pub sha256: String,
    pub updated_at: i64,
}

/// Upserts a document iff `sha256` differs. Returns any previously stored `object_key`
/// that was replaced and should be scheduled for retirement.
pub fn upsert_document(tx: &mut dyn MetaTx, d: &DocumentCatalogRow) -> Result<Option<String>> {
    let approx = d.key.len()
        + d.kind.len()
        + d.run_id.as_deref().map_or(0, str::len)
        + d.device.len()
        + d.inline_content.as_deref().map_or(0, str::len)
        + d.object_key.as_deref().map_or(0, str::len)
        + d.sha256.len()
        + 64;
    assert_row_bound("documents", approx)?;

    let old_object = match tx.query_opt(
        "SELECT sha256, object_key FROM documents WHERE key = ?1",
        sql_params!(&d.key),
    )? {
        Some(row) => {
            if row.get_str(0)? == d.sha256 {
                return Ok(None);
            }
            row.get_opt_str(1)?
                .filter(|prev| Some(*prev) != d.object_key.as_deref())
                .map(str::to_owned)
        }
        None => None,
    };

    tx.execute(
        "INSERT INTO documents (key, kind, run_id, device, inline_content, object_key, object_bytes, sha256, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(key) DO UPDATE SET
            kind = excluded.kind, run_id = excluded.run_id, device = excluded.device,
            inline_content = excluded.inline_content, object_key = excluded.object_key,
            object_bytes = excluded.object_bytes, sha256 = excluded.sha256,
            updated_at = excluded.updated_at
         WHERE documents.sha256 != excluded.sha256",
        sql_params!(
            &d.key,
            &d.kind,
            d.run_id.as_deref(),
            &d.device,
            d.inline_content.as_deref(),
            d.object_key.as_deref(),
            i64::try_from(d.object_bytes)?,
            &d.sha256,
            d.updated_at,
        ),
    )?;
    Ok(old_object)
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
// Search Index Catalog Helpers (<= 90 bind params)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchHotRow {
    pub hot_seq: i64,
    pub sid: u32,
    pub seq: u32,
    pub part: u16,
    pub at_ms: i64,
    pub kind: u8,
    pub entry_id: Option<String>,
    pub rules_ver: u32,
    pub text_xxh3: u64,
    pub text: String,
}

const SEARCH_HOT_COLS: &str =
    "hot_seq, sid, seq, part, at_ms, kind, entry_id, rules_ver, text_xxh3, text";

fn search_hot_from_row(r: &SqlRow) -> Result<SearchHotRow> {
    decode_row!(r => SearchHotRow {
        hot_seq, sid, seq, part, at_ms, kind, entry_id, rules_ver,
        text_xxh3: |c| Ok(u64::from_be_bytes(blob_fixed::<8>(c, "search_hot.text_xxh3")?)),
        text,
    })
}

pub fn list_search_hot_after(
    r: &dyn MetaRead,
    after_hot_seq: i64,
    byte_budget: usize,
    max_docs: usize,
) -> Result<Vec<SearchHotRow>> {
    let page_limit = 512usize.min(max_docs.max(1));
    let mut out = Vec::new();
    let mut cursor = after_hot_seq;
    let mut bytes_acc = 0usize;
    let mut last_sid_seq: Option<(u32, u32)> = None;
    let sql = format!(
        "SELECT {SEARCH_HOT_COLS} FROM search_hot WHERE hot_seq > ?1 ORDER BY hot_seq ASC LIMIT ?2"
    );

    'outer: loop {
        let rows = r.query(&sql, sql_params!(cursor, page_limit as i64))?;
        if rows.is_empty() {
            break;
        }
        let fetched = rows.len();
        for row in rows {
            let item = search_hot_from_row(&row)?;
            cursor = item.hot_seq;
            let same_entry = last_sid_seq == Some((item.sid, item.seq));
            if !out.is_empty()
                && !same_entry
                && (bytes_acc >= byte_budget || out.len() >= max_docs)
            {
                break 'outer;
            }
            bytes_acc = bytes_acc.saturating_add(item.text.len() + 96);
            last_sid_seq = Some((item.sid, item.seq));
            out.push(item);
        }
        if fetched < page_limit {
            break;
        }
    }
    Ok(out)
}

pub fn list_search_hot_desc(
    r: &dyn MetaRead,
    before_hot_seq: Option<i64>,
    limit: usize,
) -> Result<Vec<SearchHotRow>> {
    let lim = limit.max(1) as i64;
    match before_hot_seq {
        Some(before) => r.query_map(
            &format!(
                "SELECT {SEARCH_HOT_COLS} FROM search_hot WHERE hot_seq < ?1 ORDER BY hot_seq DESC LIMIT ?2"
            ),
            sql_params!(before, lim),
            search_hot_from_row,
        ),
        None => r.query_map(
            &format!("SELECT {SEARCH_HOT_COLS} FROM search_hot ORDER BY hot_seq DESC LIMIT ?1"),
            sql_params!(lim),
            search_hot_from_row,
        ),
    }
}

pub fn list_search_hot_by_sid_seq(
    r: &dyn MetaRead,
    sid: u32,
    seq: u32,
) -> Result<Vec<SearchHotRow>> {
    r.query_map(
        &format!("SELECT {SEARCH_HOT_COLS} FROM search_hot WHERE sid = ?1 AND seq = ?2 ORDER BY part ASC"),
        sql_params!(sid, seq),
        search_hot_from_row,
    )
}

pub fn delete_search_hot_upto(tx: &mut dyn MetaTx, max_hot_seq: i64) -> Result<usize> {
    tx.execute("DELETE FROM search_hot WHERE hot_seq <= ?1", sql_params!(max_hot_seq))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IndexSegmentRow {
    pub id: String,
    pub byte_size: u64,
    pub pix_bytes: u64,
    pub ppos_bytes: u64,
    pub pdc_bytes: u64,
    pub min_key: [u8; 18],
    pub max_key: [u8; 18],
    pub docs: u32,
    pub tokens: u64,
    pub sid_bitmap: Vec<u8>,
    pub rules_ver: u32,
    pub built_gen: u64,
}

const INDEX_SEGMENT_COLS: &str =
    "id, byte_size, pix_bytes, ppos_bytes, pdc_bytes, min_key, max_key, docs, tokens, sid_bitmap, rules_ver, built_gen";

fn index_segment_from_row(r: &SqlRow) -> Result<IndexSegmentRow> {
    decode_row!(r => IndexSegmentRow {
        id, byte_size, pix_bytes, ppos_bytes, pdc_bytes,
        min_key: |c| blob_fixed::<18>(c, "index_segments.min_key"),
        max_key: |c| blob_fixed::<18>(c, "index_segments.max_key"),
        docs, tokens, sid_bitmap, rules_ver, built_gen,
    })
}

pub fn insert_index_segment(tx: &mut dyn MetaTx, seg: &IndexSegmentRow) -> Result<()> {
    assert_row_bound("index_segments", seg.id.len() + seg.sid_bitmap.len() + 160)?;
    tx.execute(
        &format!(
            "INSERT INTO index_segments ({INDEX_SEGMENT_COLS})
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"
        ),
        sql_params!(
            &seg.id,
            i64::try_from(seg.byte_size)?,
            i64::try_from(seg.pix_bytes)?,
            i64::try_from(seg.ppos_bytes)?,
            i64::try_from(seg.pdc_bytes)?,
            seg.min_key.as_slice(),
            seg.max_key.as_slice(),
            seg.docs,
            i64::try_from(seg.tokens)?,
            &seg.sid_bitmap,
            seg.rules_ver,
            i64::try_from(seg.built_gen)?,
        ),
    )?;
    Ok(())
}

pub fn list_index_segments(r: &dyn MetaRead) -> Result<Vec<IndexSegmentRow>> {
    r.query_map(
        &format!("SELECT {INDEX_SEGMENT_COLS} FROM index_segments ORDER BY max_key DESC, id DESC"),
        &[],
        index_segment_from_row,
    )
}

pub fn count_index_segments_by_ids(r: &dyn MetaRead, ids: &[String]) -> Result<usize> {
    if ids.is_empty() {
        return Ok(0);
    }
    let unique = dedup_strs(ids);
    let mut total = 0usize;
    for chunk in chunk_params(&unique, 0, 1) {
        let sql = format!(
            "SELECT COUNT(*) FROM index_segments WHERE id IN ({})",
            placeholders(1, chunk.len())
        );
        let params: Vec<SqlVal> = chunk.iter().map(|&id| id.into()).collect();
        assert_bind_limit(&params)?;
        total += usize::try_from(r.query_count(&sql, &params)?)?;
    }
    Ok(total)
}

pub fn delete_index_segments(tx: &mut dyn MetaTx, ids: &[String]) -> Result<usize> {
    if ids.is_empty() {
        return Ok(0);
    }
    delete_in_chunks(tx, "DELETE FROM index_segments WHERE id IN", &dedup_strs(ids))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FlushLeaseRow {
    pub lease_id: String,
    pub kind: String,
    pub start_hot_seq: Option<i64>,
    pub max_hot_seq: Option<i64>,
    pub input_ids: Option<String>,
    pub lease_gen: u64,
    pub expires_at: i64,
    pub attempt_count: i64,
    pub quarantined_at: Option<i64>,
}

const FLUSH_LEASE_COLS: &str =
    "lease_id, kind, start_hot_seq, max_hot_seq, input_ids, lease_gen, expires_at, attempt_count, quarantined_at";

fn flush_lease_from_row(r: &SqlRow) -> Result<FlushLeaseRow> {
    decode_row!(r => FlushLeaseRow {
        lease_id, kind, start_hot_seq, max_hot_seq, input_ids, lease_gen, expires_at, attempt_count, quarantined_at,
    })
}

pub fn purge_expired_flush_leases(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    tx.execute(
        "DELETE FROM flush_leases WHERE expires_at <= ?1 AND quarantined_at IS NULL",
        sql_params!(now_ms),
    )
}

pub fn list_flush_leases(r: &dyn MetaRead) -> Result<Vec<FlushLeaseRow>> {
    r.query_map(
        &format!("SELECT {FLUSH_LEASE_COLS} FROM flush_leases ORDER BY lease_gen ASC, lease_id ASC"),
        &[],
        flush_lease_from_row,
    )
}

pub fn get_flush_lease(r: &dyn MetaRead, lease_id: &str) -> Result<Option<FlushLeaseRow>> {
    r.query_opt_map(
        &format!("SELECT {FLUSH_LEASE_COLS} FROM flush_leases WHERE lease_id = ?1"),
        sql_params!(lease_id),
        flush_lease_from_row,
    )
}

pub fn record_flush_lease_attempt(
    tx: &mut dyn MetaTx,
    lease_id: &str,
    now_ms: i64,
) -> Result<PoisonJobAction> {
    let Some(row) = get_flush_lease(tx, lease_id)? else {
        return Ok(PoisonJobAction::Quarantined);
    };
    record_poison_attempt(
        tx,
        "flush_leases",
        "lease_id",
        lease_id.into(),
        row.attempt_count,
        row.quarantined_at,
        now_ms,
    )
}

pub fn quarantine_flush_lease(tx: &mut dyn MetaTx, lease_id: &str, now_ms: i64) -> Result<()> {
    tx.execute(
        "UPDATE flush_leases SET attempt_count = MAX(attempt_count, 3), quarantined_at = COALESCE(quarantined_at, ?2) WHERE lease_id = ?1",
        sql_params!(lease_id, now_ms),
    )?;
    Ok(())
}

pub fn try_acquire_flush_lease(
    tx: &mut dyn MetaTx,
    lease_id: &str,
    start_hot_seq: i64,
    max_hot_seq: i64,
    lease_gen: u64,
    expires_at: i64,
    now_ms: i64,
) -> Result<bool> {
    purge_expired_flush_leases(tx, now_ms)?;
    if tx.exists("SELECT 1 FROM flush_leases WHERE kind = 'flush' LIMIT 1", &[])? {
        return Ok(false);
    }
    tx.execute(
        "INSERT INTO flush_leases (lease_id, kind, start_hot_seq, max_hot_seq, input_ids, lease_gen, expires_at)
         VALUES (?1, 'flush', ?2, ?3, NULL, ?4, ?5)",
        sql_params!(
            lease_id,
            start_hot_seq,
            max_hot_seq,
            i64::try_from(lease_gen)?,
            expires_at,
        ),
    )?;
    Ok(true)
}

pub fn try_acquire_merge_lease(
    tx: &mut dyn MetaTx,
    lease_id: &str,
    input_ids: &[String],
    lease_gen: u64,
    expires_at: i64,
    now_ms: i64,
) -> Result<bool> {
    purge_expired_flush_leases(tx, now_ms)?;
    let wanted: BTreeSet<&str> = input_ids.iter().map(String::as_str).collect();
    for raw in tx.query_col::<String>(
        "SELECT input_ids FROM flush_leases WHERE kind = 'merge' AND input_ids IS NOT NULL",
        &[],
    )? {
        let active: Vec<String> = serde_json::from_str(&raw)?;
        if active.iter().any(|id| wanted.contains(id.as_str())) {
            return Ok(false);
        }
    }
    let input_json = serde_json::to_string(input_ids)?;
    assert_row_bound("flush_leases", lease_id.len() + input_json.len() + 64)?;
    tx.execute(
        "INSERT INTO flush_leases (lease_id, kind, start_hot_seq, max_hot_seq, input_ids, lease_gen, expires_at)
         VALUES (?1, 'merge', NULL, NULL, ?2, ?3, ?4)",
        sql_params!(lease_id, input_json, i64::try_from(lease_gen)?, expires_at),
    )?;
    Ok(true)
}

pub fn delete_flush_lease(tx: &mut dyn MetaTx, lease_id: &str) -> Result<usize> {
    tx.execute("DELETE FROM flush_leases WHERE lease_id = ?1", sql_params!(lease_id))
}

pub fn min_open_lease_gen(r: &dyn MetaRead) -> Result<Option<u64>> {
    Ok(r.query_scalar::<Option<u64>>("SELECT MIN(lease_gen) FROM flush_leases", &[])?
        .flatten())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeadUptoRow {
    pub sid: u32,
    pub upto_seq: u32,
    pub dead_gen: u64,
    pub at: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeadDocRow {
    pub sid: u32,
    pub seq: u32,
    pub part: u16,
    pub dead_gen: u64,
    pub at: i64,
}

pub fn list_dead_upto(r: &dyn MetaRead) -> Result<Vec<DeadUptoRow>> {
    r.query_map(
        "SELECT sid, upto_seq, gen, at FROM index_dead_upto ORDER BY sid ASC",
        &[],
        |row| decode_row!(row => DeadUptoRow { sid, upto_seq, dead_gen, at }),
    )
}

pub fn list_dead_doc(r: &dyn MetaRead) -> Result<Vec<DeadDocRow>> {
    r.query_map(
        "SELECT sid, seq, part, gen, at FROM index_dead_doc ORDER BY sid ASC, seq ASC, part ASC",
        &[],
        |row| decode_row!(row => DeadDocRow { sid, seq, part, dead_gen, at }),
    )
}

pub fn delete_dead_upto_sids(tx: &mut dyn MetaTx, sids: &[u32]) -> Result<usize> {
    if sids.is_empty() {
        return Ok(0);
    }
    let unique: Vec<u32> = sids.iter().copied().collect::<BTreeSet<_>>().into_iter().collect();
    delete_in_chunks(tx, "DELETE FROM index_dead_upto WHERE sid IN", &unique)
}

pub fn delete_dead_doc_keys(tx: &mut dyn MetaTx, keys: &[(u32, u32, u16)]) -> Result<usize> {
    if keys.is_empty() {
        return Ok(0);
    }
    let unique: Vec<(u32, u32, u16)> = keys.iter().copied().collect::<BTreeSet<_>>().into_iter().collect();
    let mut deleted = 0usize;
    for chunk in chunk_params(&unique, 0, 3) {
        let mut conds = Vec::with_capacity(chunk.len());
        let mut params = Vec::with_capacity(chunk.len() * 3);
        for (idx, &(sid, seq, part)) in chunk.iter().enumerate() {
            let base = idx * 3 + 1;
            conds.push(format!("(sid = ?{base} AND seq = ?{} AND part = ?{})", base + 1, base + 2));
            params.extend([SqlVal::from(sid), SqlVal::from(seq), SqlVal::from(part)]);
        }
        assert_bind_limit(&params)?;
        deleted += tx.execute(&format!("DELETE FROM index_dead_doc WHERE {}", conds.join(" OR ")), &params)?;
    }
    Ok(deleted)
}

// ============================================================================
// RFC-004 v2 Nodes, Join Tickets, & Pending Node Deletes
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NodeRow {
    pub id: String,
    pub name: String,
    pub token_hash: String,
    pub read_access: bool,
    pub public_key: Option<String>,
    pub legacy_device_ids_json: String,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub last_host: Option<String>,
}

const NODE_COLS: &str =
    "id, name, token_hash, read_access, public_key, legacy_device_ids_json, created_at, last_seen_at, last_host";

fn node_from_row(r: &SqlRow) -> Result<NodeRow> {
    decode_row!(r => NodeRow {
        id, name, token_hash, read_access, public_key, legacy_device_ids_json, created_at, last_seen_at, last_host,
    })
}

pub fn insert_node(tx: &mut dyn MetaTx, node: &NodeRow) -> Result<()> {
    tx.execute(
        &format!("INSERT INTO nodes ({NODE_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"),
        sql_params!(
            &node.id,
            &node.name,
            &node.token_hash,
            node.read_access,
            node.public_key.as_deref(),
            &node.legacy_device_ids_json,
            node.created_at,
            node.last_seen_at,
            node.last_host.as_deref(),
        ),
    )?;
    Ok(())
}

pub fn get_node_by_id(r: &dyn MetaRead, id: &str) -> Result<Option<NodeRow>> {
    r.query_opt_map(
        &format!("SELECT {NODE_COLS} FROM nodes WHERE id = ?1"),
        sql_params!(id),
        node_from_row,
    )
}

pub fn get_node_by_token_hash(r: &dyn MetaRead, token_hash: &str) -> Result<Option<NodeRow>> {
    r.query_opt_map(
        &format!("SELECT {NODE_COLS} FROM nodes WHERE token_hash = ?1"),
        sql_params!(token_hash),
        node_from_row,
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JoinTicketRow {
    pub token_hash: String,
    pub expires_at: i64,
    pub created_at: i64,
    pub claimed_node_spki_hash: Option<String>,
    pub claimed_response_json: Option<String>,
    pub claimed_at: Option<i64>,
}

fn join_ticket_from_row(r: &SqlRow) -> Result<JoinTicketRow> {
    decode_row!(r => JoinTicketRow {
        token_hash, expires_at, created_at, claimed_node_spki_hash, claimed_response_json, claimed_at,
    })
}

pub fn insert_join_ticket(tx: &mut dyn MetaTx, row: &JoinTicketRow) -> Result<()> {
    tx.execute(
        "INSERT INTO join_tickets (token_hash, expires_at, created_at, claimed_node_spki_hash, claimed_response_json, claimed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        sql_params!(
            &row.token_hash,
            row.expires_at,
            row.created_at,
            row.claimed_node_spki_hash.as_deref(),
            row.claimed_response_json.as_deref(),
            row.claimed_at,
        ),
    )?;
    Ok(())
}

pub fn get_join_ticket(r: &dyn MetaRead, token_hash: &str) -> Result<Option<JoinTicketRow>> {
    r.query_opt_map(
        "SELECT token_hash, expires_at, created_at, claimed_node_spki_hash, claimed_response_json, claimed_at
         FROM join_tickets WHERE token_hash = ?1",
        sql_params!(token_hash),
        join_ticket_from_row,
    )
}

pub fn claim_join_ticket(
    tx: &mut dyn MetaTx,
    token_hash: &str,
    node_spki_hash: &str,
    response_json: &str,
    claimed_at: i64,
) -> Result<usize> {
    tx.execute(
        "UPDATE join_tickets
         SET claimed_node_spki_hash = ?2, claimed_response_json = ?3, claimed_at = ?4
         WHERE token_hash = ?1 AND claimed_at IS NULL",
        sql_params!(token_hash, node_spki_hash, response_json, claimed_at),
    )
}

pub fn prune_expired_join_tickets(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    tx.execute(
        "DELETE FROM join_tickets WHERE expires_at <= ?1 AND (claimed_at IS NULL OR claimed_at + 60000 <= ?1)",
        sql_params!(now_ms),
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingNodeDeleteRow {
    pub node_id: String,
    pub root_session_id: String,
    pub created_at: i64,
}

pub fn insert_pending_node_delete(
    tx: &mut dyn MetaTx,
    node_id: &str,
    root_session_id: &str,
    created_at: i64,
) -> Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO pending_node_deletes (node_id, root_session_id, created_at)
         VALUES (?1, ?2, ?3)",
        sql_params!(node_id, root_session_id, created_at),
    )?;
    Ok(())
}

pub fn list_pending_node_deletes(
    r: &dyn MetaRead,
    node_id: &str,
    limit: usize,
) -> Result<Vec<PendingNodeDeleteRow>> {
    r.query_map(
        "SELECT node_id, root_session_id, created_at
         FROM pending_node_deletes WHERE node_id = ?1 ORDER BY created_at ASC LIMIT ?2",
        sql_params!(node_id, limit.max(1) as i64),
        |row| decode_row!(row => PendingNodeDeleteRow { node_id, root_session_id, created_at }),
    )
}

pub fn delete_pending_node_delete(
    tx: &mut dyn MetaTx,
    node_id: &str,
    root_session_id: &str,
) -> Result<usize> {
    tx.execute(
        "DELETE FROM pending_node_deletes WHERE node_id = ?1 AND root_session_id = ?2",
        sql_params!(node_id, root_session_id),
    )
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;
    use crate::traits::Meta;
    use crate::traits::test_support::RusqliteMeta;

    #[test]
    fn catalog_schema_initializes_all_tables_and_indexes() {
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(|tx| init_schema(tx)).unwrap();

        let tables: BTreeSet<String> = meta
            .read(|r| {
                let rows = r.query(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
                    &[],
                )?;
                rows.into_iter()
                    .map(|row| Ok(row.get_str(0)?.to_owned()))
                    .collect()
            })
            .unwrap();

        let expected = [
            // 29 existing non-derived + 5 RFC-008 non-derived = 34
            "settings",
            "auth_sessions",
            "nodes",
            "join_tickets",
            "pending_node_deletes",
            "deleted_streams",
            "hidden_sessions",
            "memory_scopes",
            "memory_notes",
            "memory_revisions",
            "memory_dream_leases",
            "memory_dream_batches",
            "memory_checkpoints",
            "relay_rooms",
            "relay_room_members",
            "relay_room_messages",
            "relay_events",
            "relay_mailbox",
            "relay_boards",
            "deck_projects",
            "visitor_day_key",
            "visitor_views",
            "owner_tokens",
            "node_channels",
            "relay_online",
            "relay_remembered",
            "ws_rate_limits",
            "telemetry_hourly",
            "telemetry_anomalies",
            "workspaces",
            "node_agents",
            "agent_sessions",
            "project_key_rebinds",
            "published_project_conflicts",
            // 25 catalog/derived/rollup/search/GC tables
            "streams",
            "tail_chunks",
            "segments",
            "sessions",
            "session_models",
            "session_assistant_ids",
            "stream_tool_calls",
            "session_priced_calls",
            "session_links",
            "session_hidden",
            "session_dream",
            "herder_runs",
            "herder_steps",
            "documents",
            "session_day",
            "session_activity_day",
            "tool_day",
            "session_commands",
            "search_hot",
            "index_dead_upto",
            "index_dead_doc",
            "index_segments",
            "flush_leases",
            "object_intents",
            "retired_objects",
        ];
        assert_eq!(expected.len(), 59);
        for name in expected {
            assert!(tables.contains(name), "missing table {name}");
        }
        for removed in ["tokens", "devices", "pairings"] {
            assert!(!tables.contains(removed), "legacy table {removed} must be removed");
        }
        assert_eq!(tables.len(), 59);
        // Non-derived and reindex-clear manifests must be strictly disjoint.
        let non_derived_set: BTreeSet<&str> = NON_DERIVED_TABLES.iter().copied().collect();
        for derived in REINDEX_CLEAR_TABLES {
            assert!(
                !non_derived_set.contains(derived),
                "table {derived} listed in both NON_DERIVED_TABLES and REINDEX_CLEAR_TABLES"
            );
        }
        for required_non_derived in [
            "workspaces",
            "node_agents",
            "agent_sessions",
            "project_key_rebinds",
            "published_project_conflicts",
        ] {
            assert!(non_derived_set.contains(required_non_derived));
        }

        // Verify key indexes exist
        let indexes: BTreeSet<String> = meta
            .read(|r| {
                let rows = r.query(
                    "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'",
                    &[],
                )?;
                rows.into_iter()
                    .map(|row| Ok(row.get_str(0)?.to_owned()))
                    .collect()
            })
            .unwrap();
        for idx in [
            "sessions_last",
            "sessions_price_gen",
            "sessions_project_key",
            "sessions_kind_last",
            "sessions_parent_child_link",
            "herder_runs_project_key",
            "idx_node_agents_workspace",
            "idx_node_agents_project_active",
            "idx_agent_sessions_agent",
            "idx_relay_rooms_workspace",
            "idx_relay_rooms_project",
            "idx_relay_rooms_kind_archived",
            "search_hot_doc",
            "retired_objects_due",
            "node_channels_token",
            "relay_online_token",
            "session_links_dream",
        ] {
            assert!(indexes.contains(idx), "missing index {idx}");
        }
    }

    #[test]
    fn bind_param_chunking_and_row_bounds() {
        let items: Vec<i64> = (0..250).collect();
        let chunks: Vec<&[i64]> = chunk_params(&items, 1, 1).collect();
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].len(), 89);
        assert_eq!(chunks[1].len(), 89);
        assert_eq!(chunks[2].len(), 72);

        let search_chunks: Vec<&[i64]> = chunk_params(&items[..25], 0, 9).collect();
        assert_eq!(search_chunks.len(), 3);
        assert_eq!(search_chunks[0].len(), 10);
        assert_eq!(search_chunks[1].len(), 10);
        assert_eq!(search_chunks[2].len(), 5);

        assert_eq!(placeholders(2, 3), "?2, ?3, ?4");
        assert_eq!(tuple_placeholders(1, 2, 3), "(?1, ?2, ?3), (?4, ?5, ?6)");

        assert!(assert_row_bound("tail_chunks", MAX_ENCODED_ROW_BYTES - 1).is_ok());
        assert!(assert_row_bound("tail_chunks", MAX_ENCODED_ROW_BYTES).is_err());
        assert!(assert_fold_bound(&vec![0u8; FOLD_MAX_BYTES - 1]).is_ok());
        assert!(assert_fold_bound(&vec![0u8; FOLD_MAX_BYTES]).is_err());
        assert!(assert_priced_calls_bound(&vec![0u8; PRICED_CALLS_MAX_BYTES]).is_ok());
        assert!(assert_priced_calls_bound(&vec![0u8; PRICED_CALLS_MAX_BYTES + 1]).is_err());
    }

    #[test]
    fn tail_chunk_split_planner_bounds_rows() {
        let line_payload = vec![b'a'; 150_000];
        let oversized_payload = vec![b'b'; 400_000];
        let inputs = vec![
            TailLineInput {
                raw_line: &line_payload,
                line_index_entry: [1u8; 20],
                fact_bytes: b"f1",
            },
            TailLineInput {
                raw_line: &line_payload,
                line_index_entry: [2u8; 20],
                fact_bytes: b"f2",
            },
            TailLineInput {
                raw_line: &line_payload,
                line_index_entry: [3u8; 20],
                fact_bytes: b"f3",
            },
            TailLineInput {
                raw_line: &oversized_payload,
                line_index_entry: [4u8; 20],
                fact_bytes: b"f4",
            },
        ];
        let planned = plan_tail_chunk_splits(100, 0, &inputs).unwrap();
        assert_eq!(planned.len(), 3);
        assert_eq!(planned[0].line_count, 2);
        assert!(!planned[0].needs_staging);
        assert_eq!(planned[0].start_off, 100);
        assert_eq!(planned[1].line_count, 1);
        assert!(!planned[1].needs_staging);
        assert_eq!(planned[2].line_count, 1);
        assert!(planned[2].needs_staging);
        assert!(planned[2].inline_bytes.is_none());
        assert_eq!(planned[2].chunk_seq, 2);
    }

    #[test]
    fn catalog_crud_roundtrips() {
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(|tx| {
            init_schema(tx)?;

            assert_eq!(get_u64_setting(tx, SETTING_TOMBSTONE_GEN)?, Some(0));
            assert_eq!(bump_u64_setting(tx, SETTING_TOMBSTONE_GEN)?, 1);
            assert_eq!(bump_u64_setting(tx, SETTING_TOMBSTONE_GEN)?, 2);

            let stream = insert_stream(tx, "session:s1", "session", "dev-1", Some("{}"))?;
            assert_eq!(stream.id, 1);
            update_stream_head(tx, stream.id, 128, 2, Some(b"fold"), 128)?;
            let loaded_stream = get_stream_by_key(tx, "session:s1")?.unwrap();
            assert_eq!(loaded_stream.length, 128);
            assert_eq!(loaded_stream.fold.as_deref(), Some(&b"fold"[..]));

            let tc = TailChunkRow {
                stream_id: stream.id,
                chunk_seq: 0,
                start_off: 0,
                end_off: 128,
                inline_bytes: Some(b"line1\nline2\n".to_vec()),
                staged_object: None,
                staged_bytes: 0,
                line_index: vec![0u8; 40],
                facts: b"facts".to_vec(),
            };
            insert_tail_chunk(tx, &tc)?;
            assert_eq!(list_tail_chunks(tx, stream.id)?, vec![tc]);

            let seg = SegmentRow {
                stream_id: stream.id,
                start_off: 0,
                end_off: 128,
                start_seq: 0,
                end_seq: 2,
                object: "u/default/s/00000001/j/0000000000000000-01.pjl".into(),
                sidecar: "u/default/s/00000001/d/0000000000000000-01.pdx".into(),
                pjl_bytes: 512,
                pdx_bytes: 256,
            };
            insert_segment(tx, &seg)?;
            assert_eq!(list_segments(tx, stream.id)?, vec![seg]);
            assert_eq!(delete_tail_chunks_upto(tx, stream.id, 0)?, 1);

            // RFC-007 §3.1.3 attempt_count half-split & 3-strike quarantine
            assert_eq!(record_stream_seal_attempt(tx, stream.id, 1_000)?, PoisonJobAction::Normal);
            assert_eq!(record_stream_seal_attempt(tx, stream.id, 2_000)?, PoisonJobAction::HalfSplit);
            assert_eq!(record_stream_seal_attempt(tx, stream.id, 3_000)?, PoisonJobAction::Quarantined);
            let q_stream = get_stream_by_id(tx, stream.id)?.unwrap();
            assert_eq!(q_stream.attempt_count, 3);
            assert_eq!(q_stream.quarantined_at, Some(3_000));
            reset_stream_seal_attempt(tx, stream.id)?;
            let r_stream = get_stream_by_id(tx, stream.id)?.unwrap();
            assert_eq!(r_stream.attempt_count, 0);
            assert_eq!(r_stream.quarantined_at, None);

            // RFC-004 v2 nodes, join_tickets, pending_node_deletes
            let node = NodeRow {
                id: "node-1".into(),
                name: "macbook".into(),
                token_hash: "nth1".into(),
                read_access: false,
                public_key: Some("spki1".into()),
                legacy_device_ids_json: "[]".into(),
                created_at: 100,
                last_seen_at: None,
                last_host: None,
            };
            insert_node(tx, &node)?;
            assert_eq!(get_node_by_id(tx, "node-1")?, Some(node.clone()));
            assert_eq!(get_node_by_token_hash(tx, "nth1")?, Some(node));

            let jt = JoinTicketRow {
                token_hash: "jth1".into(),
                expires_at: 600_100,
                created_at: 100,
                claimed_node_spki_hash: None,
                claimed_response_json: None,
                claimed_at: None,
            };
            insert_join_ticket(tx, &jt)?;
            assert_eq!(get_join_ticket(tx, "jth1")?, Some(jt));
            assert_eq!(claim_join_ticket(tx, "jth1", "spki-hash", "{\"ok\":true}", 200)?, 1);
            assert_eq!(claim_join_ticket(tx, "jth1", "spki-hash", "{\"ok\":true}", 201)?, 0);

            insert_pending_node_delete(tx, "node-1", "sess-root-1", 300)?;
            assert_eq!(list_pending_node_deletes(tx, "node-1", 10)?.len(), 1);
            assert_eq!(delete_pending_node_delete(tx, "node-1", "sess-root-1")?, 1);
            assert!(list_pending_node_deletes(tx, "node-1", 10)?.is_empty());

            insert_object_intents(
                tx,
                &[
                    ObjectIntentRow {
                        key: "k1".into(),
                        upload_id: None,
                        expires_at: 2_000,
                    },
                    ObjectIntentRow {
                        key: "k2".into(),
                        upload_id: Some("up1".into()),
                        expires_at: 500,
                    },
                ],
            )?;
            // k2 expired at now=1000
            assert!(!consume_unexpired_intents(tx, &["k1".into(), "k2".into()], 1_000)?);
            let expired = expire_intents_to_retired(tx, 1_000, 1_500)?;
            assert_eq!(expired, 1);
            let due = list_due_retired(tx, 1_500, 10)?;
            assert_eq!(due.len(), 1);
            assert_eq!(due[0].key_or_prefix, "k2");
            assert_eq!(due[0].upload_id.as_deref(), Some("up1"));
            assert_eq!(delete_retired_ids(tx, &[due[0].id])?, 1);

            let tok = OwnerTokenRow {
                id: "tok1".into(),
                name: "desktop".into(),
                token_hash: "abc".into(),
                created_at: 100,
                last_seen_at: None,
                last_ip: None,
            };
            insert_owner_token(tx, &tok)?;
            touch_owner_token(tx, "tok1", 200, Some("127.0.0.1"))?;
            let got_tok = get_owner_token_by_hash(tx, "abc")?.unwrap();
            assert_eq!(got_tok.last_seen_at, Some(200));

            let nc = NodeChannelRow {
                channel: "ch1".into(),
                node_id: "n1".into(),
                node_conn_id: "nc1".into(),
                client_conn_id: "cc1".into(),
                owner_session_hash: None,
                owner_token_id: Some("tok1".into()),
                created_at: 100,
                last_seen_at: 100,
            };
            upsert_node_channel(tx, &nc)?;
            assert_eq!(channels_for_owner_token(tx, "tok1")?, vec![nc]);
            assert_eq!(delete_node_channels_for_conn(tx, "cc1")?, 1);

            let ro = RelayOnlineRow {
                session_id: "s1".into(),
                conn_id: "c1".into(),
                device: "d1".into(),
                token_hash: "th1".into(),
                host: "h1".into(),
                name: Some("n".into()),
                title: None,
                cwd: "/tmp".into(),
                project: "p".into(),
                model: Some("m".into()),
                busy: true,
                pi_version: None,
                relay_version: "1".into(),
                connected_at: 10,
                state_since: 10,
                last_seen_at: 20,
            };
            upsert_relay_online(tx, &ro)?;
            assert_eq!(get_relay_online(tx, "s1")?, Some(ro));
            assert_eq!(online_conns_for_token_hash(tx, "th1")?, vec!["c1".to_owned()]);
            assert_eq!(delete_relay_online(tx, "s1")?, 1);

            let rem = OfflineOwnerRow {
                session_id: "s1".into(),
                device: "d1".into(),
                until_ms: 500,
                seq: 1,
            };
            upsert_relay_remembered(tx, &rem)?;
            assert_eq!(list_relay_remembered(tx)?, vec![rem]);
            assert_eq!(prune_relay_remembered(tx, 500)?, 1);

            upsert_ws_rate_limit(tx, "relay:conn:c1", "[100,200]", 200)?;
            assert_eq!(
                get_ws_rate_limit(tx, "relay:conn:c1")?,
                Some(("[100,200]".to_owned(), 200))
            );
            assert_eq!(delete_ws_rate_limit(tx, "relay:conn:c1")?, 1);
            assert_eq!(delete_owner_token(tx, "tok1")?, 1);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn consume_unexpired_intents_is_atomic_on_partial_or_expired_and_dedups() {
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(|tx| init_schema(tx)).unwrap();

        meta.tx(|tx| {
            insert_object_intents(
                tx,
                &[
                    ObjectIntentRow {
                        key: "u/default/a".into(),
                        upload_id: None,
                        expires_at: 100,
                    },
                    ObjectIntentRow {
                        key: "u/default/b".into(),
                        upload_id: Some("up1".into()),
                        expires_at: 200,
                    },
                    ObjectIntentRow {
                        key: "u/default/c".into(),
                        upload_id: None,
                        expires_at: 200,
                    },
                ],
            )?;

            // One key expired (now = 150) -> returns Ok(false) with ZERO deletions!
            let ok = consume_unexpired_intents(
                tx,
                &["u/default/a".into(), "u/default/b".into()],
                150,
            )?;
            assert!(!ok);
            let remaining = tx.query("SELECT key FROM object_intents ORDER BY key", &[])?;
            assert_eq!(remaining.len(), 3);

            // Missing key alongside valid key -> Ok(false) with ZERO deletions!
            let ok = consume_unexpired_intents(
                tx,
                &["u/default/b".into(), "u/default/missing".into()],
                150,
            )?;
            assert!(!ok);
            let remaining = tx.query("SELECT key FROM object_intents ORDER BY key", &[])?;
            assert_eq!(remaining.len(), 3);

            // Duplicate valid keys succeed atomically!
            let ok = consume_unexpired_intents(
                tx,
                &[
                    "u/default/b".into(),
                    "u/default/b".into(),
                    "u/default/c".into(),
                ],
                150,
            )?;
            assert!(ok);
            let remaining = tx.query("SELECT key FROM object_intents ORDER BY key", &[])?;
            assert_eq!(remaining.len(), 1);
            assert_eq!(remaining[0].get_str(0)?, "u/default/a");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn search_index_catalog_helpers_and_90_bind_chunking() {
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(|tx| init_schema(tx)).unwrap();

        meta.tx(|tx| {
            // Insert > 90 segments, delete > 90 segments, insert > 90 dead_upto & dead_doc rows.
            let mut seg_ids = Vec::new();
            for i in 0..120u32 {
                let id = format!("seg_{i:03}");
                seg_ids.push(id.clone());
                insert_index_segment(
                    tx,
                    &IndexSegmentRow {
                        id,
                        byte_size: 100 + u64::from(i),
                        pix_bytes: 50,
                        ppos_bytes: 20,
                        pdc_bytes: 30 + u64::from(i),
                        min_key: [0u8; 18],
                        max_key: [1u8; 18],
                        docs: 1,
                        tokens: 5,
                        sid_bitmap: vec![1, 2],
                        rules_ver: 2,
                        built_gen: 1,
                    },
                )?;
            }
            assert_eq!(list_index_segments(tx)?.len(), 120);
            assert_eq!(count_index_segments_by_ids(tx, &seg_ids)?, 120);
            assert_eq!(delete_index_segments(tx, &seg_ids)?, 120);
            assert!(list_index_segments(tx)?.is_empty());

            // Flush lease single-writer + merge disjoint/overlapping + TTL purge.
            assert!(try_acquire_flush_lease(tx, "f1", 0, 10, 5, 1_000, 500)?);
            assert!(!try_acquire_flush_lease(tx, "f2", 0, 10, 5, 1_000, 600)?);
            assert!(try_acquire_merge_lease(
                tx,
                "m1",
                &["a".into(), "b".into()],
                6,
                1_000,
                600
            )?);
            assert!(!try_acquire_merge_lease(
                tx,
                "m2",
                &["b".into(), "c".into()],
                6,
                1_000,
                600
            )?);
            assert!(try_acquire_merge_lease(
                tx,
                "m3",
                &["c".into(), "d".into()],
                4,
                1_000,
                600
            )?);
            assert_eq!(min_open_lease_gen(tx)?, Some(4));
            assert_eq!(delete_flush_lease(tx, "m3")?, 1);
            assert_eq!(min_open_lease_gen(tx)?, Some(5));
            assert_eq!(purge_expired_flush_leases(tx, 1_000)?, 2);
            assert_eq!(min_open_lease_gen(tx)?, None);

            // > 90 bind-param chunking for dead_upto & dead_doc deletes.
            let mut sids = Vec::new();
            let mut doc_keys = Vec::new();
            for i in 1..=200u32 {
                sids.push(i);
                doc_keys.push((i, i * 2, 1u16));
                tx.execute(
                    "INSERT INTO index_dead_upto (sid, upto_seq, gen, at) VALUES (?1, ?2, ?3, ?4)",
                    &[
                        SqlVal::Int(i64::from(i)),
                        SqlVal::Int(10),
                        SqlVal::Int(1),
                        SqlVal::Int(100),
                    ],
                )?;
                tx.execute(
                    "INSERT INTO index_dead_doc (sid, seq, part, gen, at) VALUES (?1, ?2, 1, 1, 100)",
                    &[SqlVal::Int(i64::from(i)), SqlVal::Int(i64::from(i * 2))],
                )?;
            }
            assert_eq!(list_dead_upto(tx)?.len(), 200);
            assert_eq!(list_dead_doc(tx)?.len(), 200);
            assert_eq!(delete_dead_upto_sids(tx, &sids)?, 200);
            assert_eq!(delete_dead_doc_keys(tx, &doc_keys)?, 200);
            assert!(list_dead_upto(tx)?.is_empty());
            assert!(list_dead_doc(tx)?.is_empty());
            Ok(())
        })
        .unwrap();
    }
}
