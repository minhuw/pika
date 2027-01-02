//! Static SQLite DDL schema, clean-start v1 tables, indexes, and table classification manifests.

/// Non-derived state tables that MUST NEVER be cleared by `pika reindex` (RFC-008 §4.1, RFC-016).
pub const NON_DERIVED_TABLES: &[&str] = &[
    "settings",
    "auth_sessions",
    "pkce_codes",
    "rate_limits",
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
    "relay_room_message_deletes",
    "relay_cloud_deliveries",
    "relay_events",
    "relay_mailbox",
    "relay_boards",
    "relay_handles",
    "projects",
    "project_repos",
    "visitor_views",
    "owner_tokens",
    "node_channels",
    "relay_presence",
    "telemetry_hourly",
    "telemetry_anomalies",
    "workspaces",
    "node_agents",
    "agent_reads",
    "bots",
    "bot_slugs",
    "bot_projects",
    "bot_automations",
    "bot_schedule_claims",
    "bot_webhooks",
    "bot_webhook_outbox",
    "bot_budget_ledger",
    "bot_usage_sources",
    "cloud_abort_outbox",
    "bot_node_epoch_acks",
    "bot_items",
    "waits",
    "revoked_node_tokens",
    "attention_items",
    "attention_closed",
    "cloud_agent_turn_bindings",
    "cloud_release_barriers",
    "cloud_agent_session_watermarks",
    "cloud_agent_inbox",
    "cloud_conversations",
    "deleted_cloud_conversations",
    "withdrawn_cloud_sessions",
    "pending_cloud_purges",
    "cloud_idempotency_keys",
    "cloud_memory_saves",
    "node_document_access",
];

/// Derived projection, rollup, and search index tables rebuilt by `pika reindex`.
/// Strictly disjoint from [`NON_DERIVED_TABLES`].
pub const REINDEX_CLEAR_TABLES: &[&str] = &[
    "session_models",
    "session_assistant_ids",
    "stream_tool_calls",
    "stream_arena_calls",
    "session_arena_entries",
    "session_arena_links",
    "session_arena_heads",
    "session_arena_matches",
    "session_priced_calls",
    "session_links",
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

pub const CATALOG_SCHEMA_SQL: &str = r#"
-- ============================================================================
-- A. Non-Derived Base State Tables (projects, bots v2, and cloud_conversations
--    are created/migrated by guarded Migrations 1, 2, 3 in `init_schema`)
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

CREATE TABLE IF NOT EXISTS pkce_codes (
    code_hash TEXT PRIMARY KEY,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    code_challenge_method TEXT NOT NULL,
    client_name TEXT NOT NULL,
    issue_local_join_ticket INTEGER NOT NULL DEFAULT 0 CHECK (issue_local_join_ticket IN (0, 1)),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_pkce_codes_expires ON pkce_codes(expires_at);

CREATE TABLE IF NOT EXISTS rate_limits (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    window_start_ms INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start_ms);

CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    read_access INTEGER NOT NULL DEFAULT 0,
    public_key TEXT,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    last_host TEXT
) WITHOUT ROWID;

-- A row: the agents of this node may read and edit documents. Its own table, because it is newer than `nodes`
-- and older builds that share the database must keep working.
CREATE TABLE IF NOT EXISTS node_document_access (
    node_id TEXT PRIMARY KEY,
    granted_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS join_tickets (
    token_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    name TEXT,
    admin_client_json TEXT,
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
    node_id TEXT,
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
    node_id TEXT,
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
    node_id TEXT NOT NULL,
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
    node_id TEXT NOT NULL,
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
    storage_key TEXT NOT NULL DEFAULT '',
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
    node_id TEXT,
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

CREATE TABLE IF NOT EXISTS relay_room_message_deletes (
    storage_key TEXT PRIMARY KEY,
    queued_at INTEGER NOT NULL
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
    node_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    cards_json TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS relay_handles (
    handle TEXT PRIMARY KEY COLLATE NOCASE,
    session_id TEXT NOT NULL UNIQUE,
    assigned_at INTEGER NOT NULL
) WITHOUT ROWID;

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
    last_ip TEXT,
    scope TEXT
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

CREATE TABLE IF NOT EXISTS relay_presence (
    session_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    conn_id TEXT,
    token_hash TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL DEFAULT '',
    name TEXT,
    title TEXT,
    cwd TEXT NOT NULL DEFAULT '',
    project TEXT NOT NULL DEFAULT '',
    model TEXT,
    busy INTEGER NOT NULL DEFAULT 0 CHECK (busy IN (0, 1)),
    pi_version TEXT,
    connected_at INTEGER NOT NULL DEFAULT 0,
    state_since INTEGER NOT NULL DEFAULT 0,
    last_seen_at INTEGER NOT NULL DEFAULT 0,
    remembered_until_ms INTEGER NOT NULL DEFAULT 0,
    remembered_seq INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS relay_presence_conn ON relay_presence(conn_id) WHERE conn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS relay_presence_token ON relay_presence(token_hash) WHERE conn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS relay_presence_remembered ON relay_presence(remembered_until_ms, remembered_seq) WHERE conn_id IS NULL;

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

CREATE TABLE IF NOT EXISTS agent_reads (
    node_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    through_turn INTEGER NOT NULL,
    revision INTEGER NOT NULL UNIQUE,
    PRIMARY KEY (node_id, agent_id)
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
    session_ids_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, agent_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_node_agents_workspace ON node_agents (workspace_id) WHERE workspace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_node_agents_project_active ON node_agents (project_key) WHERE kind = 'agent' AND archived = 0 AND project_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS deleted_cloud_conversations (
    conversation_id TEXT PRIMARY KEY,
    init_nonce      TEXT NOT NULL,
    deleted_at      INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS withdrawn_cloud_sessions (
    session_id   TEXT PRIMARY KEY,
    withdrawn_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS pending_cloud_purges (
    conversation_id TEXT PRIMARY KEY,
    init_nonce      TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    next_retry_at   INTEGER NOT NULL,
    claim_token     TEXT,
    attempts        INTEGER NOT NULL DEFAULT 0,
    last_error      TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_pending_cloud_purges_due
    ON pending_cloud_purges(next_retry_at ASC);

CREATE TABLE IF NOT EXISTS cloud_idempotency_keys (
    scope       TEXT NOT NULL,
    key         TEXT NOT NULL,
    req_hash    TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    PRIMARY KEY (scope, key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_cloud_idempotency_expires
    ON cloud_idempotency_keys(expires_at ASC);

CREATE TABLE IF NOT EXISTS cloud_memory_saves (
    conversation_id TEXT NOT NULL,
    task_id         TEXT NOT NULL,
    note_id         TEXT NOT NULL UNIQUE,
    created_at      INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, task_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_cloud_memory_saves_rate
    ON cloud_memory_saves(conversation_id, created_at ASC);

-- ============================================================================
-- B. Catalog, Derived, Rollup, Search, & GC Tables (22 tables)
-- ============================================================================

CREATE TABLE IF NOT EXISTS streams (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL,
    node_id TEXT NOT NULL DEFAULT '',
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
    node_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'agent' CHECK (kind IN ('agent', 'conversation')),
    project TEXT,
    project_id TEXT,
    project_id_explicit INTEGER NOT NULL DEFAULT 0,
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
CREATE INDEX IF NOT EXISTS sessions_node ON sessions(node_id, last_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project, last_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sessions_node_project ON sessions(node_id, project, last_at DESC, id DESC);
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

CREATE TABLE IF NOT EXISTS stream_arena_calls (
    sid INTEGER NOT NULL,
    call_id TEXT NOT NULL,
    call_seq INTEGER,
    PRIMARY KEY (sid, call_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS session_arena_entries (
    sid INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    parent_arena_seq INTEGER,
    ts INTEGER,
    match_id TEXT NOT NULL,
    event_json TEXT NOT NULL,
    PRIMARY KEY (sid, seq)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS session_arena_links (
    sid INTEGER NOT NULL,
    entry_id TEXT NOT NULL,
    nearest_arena_seq INTEGER NOT NULL,
    PRIMARY KEY (sid, entry_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS session_arena_heads (
    sid INTEGER PRIMARY KEY,
    active_arena_seq INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS session_arena_matches (
    sid INTEGER NOT NULL,
    match_id TEXT NOT NULL,
    started_ms INTEGER NOT NULL,
    phase_rank INTEGER NOT NULL,
    phase TEXT NOT NULL,
    match_json TEXT NOT NULL,
    rated_a_provider TEXT,
    rated_a_model TEXT,
    rated_b_provider TEXT,
    rated_b_model TEXT,
    rated_verdict TEXT,
    PRIMARY KEY (sid, match_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_session_arena_matches_order ON session_arena_matches(started_ms DESC, match_id DESC, sid ASC);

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
CREATE INDEX IF NOT EXISTS session_links_arena ON session_links(sid) WHERE agent_type = 'foreman-arena';
-- The condition of `private_session_sql!(arena_flag)`, term for term. Without `json_valid`, malformed
-- link data would fail this statement and every insert.
CREATE INDEX IF NOT EXISTS session_links_arena_flag ON session_links(sid)
    WHERE json_valid(data) AND json_extract(data, '$.foremanArena') = 1;

CREATE TABLE IF NOT EXISTS herder_runs (
    rid INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL UNIQUE,
    node_id TEXT NOT NULL,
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
    goal_md TEXT,
    plan_md TEXT,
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_rooms_workspace ON relay_rooms (workspace_id) WHERE workspace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_relay_rooms_project ON relay_rooms (project_key) WHERE project_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_relay_rooms_kind_archived ON relay_rooms (kind, archived_at);
CREATE INDEX IF NOT EXISTS sessions_project_key ON sessions(project_key, last_at DESC, id DESC) WHERE project_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_kind_last ON sessions(kind, last_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sessions_parent_child_link ON sessions(parent_session_id) WHERE is_child_link = 1;
CREATE INDEX IF NOT EXISTS herder_runs_project_key ON herder_runs(project_key, last_at DESC, run_id DESC) WHERE project_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_session_models_sid ON session_models(sid);
CREATE INDEX IF NOT EXISTS idx_session_day_sid ON session_day(sid);
CREATE INDEX IF NOT EXISTS idx_session_activity_day_sid ON session_activity_day(sid);
CREATE INDEX IF NOT EXISTS idx_tool_day_sid ON tool_day(sid);
CREATE INDEX IF NOT EXISTS idx_session_commands_sid ON session_commands(sid);
CREATE INDEX IF NOT EXISTS idx_stream_tool_calls_memory ON stream_tool_calls(sid, call_id) WHERE is_memory = 1;
CREATE INDEX IF NOT EXISTS idx_relay_mailbox_session_seq ON relay_mailbox(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_relay_mailbox_sent_at ON relay_mailbox(sent_at);
CREATE INDEX IF NOT EXISTS idx_relay_mailbox_room ON relay_mailbox(room);
CREATE INDEX IF NOT EXISTS idx_relay_room_messages_id ON relay_room_messages(id);
CREATE INDEX IF NOT EXISTS idx_segments_object ON segments(object);
CREATE INDEX IF NOT EXISTS idx_segments_sidecar ON segments(sidecar);
CREATE INDEX IF NOT EXISTS idx_tail_chunks_staged_object ON tail_chunks(staged_object) WHERE staged_object IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_retired_objects_prefix_key ON retired_objects(is_prefix, key_or_prefix);
"#;

/// Migration 1 (`migration:bots_v2_cutover`): drops legacy v1 Bot tables BEFORE creating v2 tables
/// so v1 `bots(node_id)` never collides.
pub const BOTS_V1_DROP_SQL: &str = r#"
DROP TABLE IF EXISTS bot_needs;
DROP TABLE IF EXISTS bot_runs;
DROP TABLE IF EXISTS bot_webhook_deliveries;
DROP TABLE IF EXISTS bot_webhooks;
DROP TABLE IF EXISTS bot_automations;
DROP TABLE IF EXISTS bots;
"#;

/// Migration 1 (`migration:bots_v2_cutover`): clean `0.11.0` `PikaDO` Bot & control-plane tables.
pub const BOTS_V2_SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS bots (
    bot_id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    avatar TEXT NOT NULL DEFAULT '',
    soul_md TEXT NOT NULL DEFAULT '',
    preset TEXT NOT NULL DEFAULT 'proposer' CHECK (preset IN ('reader', 'proposer', 'operator')),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
    bot_epoch INTEGER NOT NULL DEFAULT 1,
    default_model TEXT,
    default_thinking TEXT,
    budget_cap_usd_micros INTEGER,
    budget_cap_tokens INTEGER,
    budget_period TEXT NOT NULL DEFAULT 'monthly' CHECK (budget_period IN ('daily', 'monthly')),
    block_unpriced_models INTEGER NOT NULL DEFAULT 0 CHECK (block_unpriced_models IN (0, 1)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS bot_slugs (
    slug TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'tombstone')),
    slug_rev INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_slugs_bot_status ON bot_slugs(bot_id, status);

CREATE TABLE IF NOT EXISTS bot_projects (
    bot_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, project_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_projects_project ON bot_projects(project_id);

CREATE TABLE IF NOT EXISTS bot_automations (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('cron', 'interval', 'once', 'look_around')),
    schedule_spec TEXT NOT NULL DEFAULT '',
    timezone TEXT NOT NULL DEFAULT 'UTC',
    project_id TEXT,
    conversation_mode TEXT NOT NULL DEFAULT 'persistent' CHECK (conversation_mode IN ('persistent', 'fresh')),
    overlap_policy TEXT NOT NULL DEFAULT 'skip' CHECK (overlap_policy IN ('skip', 'queue_one')),
    max_turns INTEGER NOT NULL DEFAULT 24 CHECK (max_turns BETWEEN 1 AND 500),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
    missed_run_grace_min INTEGER NOT NULL DEFAULT 60,
    schedule_rev INTEGER NOT NULL DEFAULT 1,
    next_run_at INTEGER,
    last_conv_id TEXT,
    last_status TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_automations_due ON bot_automations(bot_id, enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_bot_automations_next_run
    ON bot_automations(next_run_at) WHERE enabled = 1 AND revoked = 0 AND next_run_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS bot_schedule_claims (
    automation_id TEXT NOT NULL,
    schedule_rev INTEGER NOT NULL,
    utc_slot_ms INTEGER NOT NULL,
    bot_id TEXT NOT NULL,
    conv_id TEXT NOT NULL,
    occurrence_id TEXT NOT NULL,
    admission_id TEXT NOT NULL,
    frozen_envelope_json TEXT NOT NULL,
    content_digest TEXT NOT NULL,
    bot_epoch INTEGER NOT NULL,
    retry_until_ms INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('claimed', 'dispatched', 'settled', 'cancelled', 'once_completed')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_attempt_at INTEGER,
    PRIMARY KEY (automation_id, schedule_rev, utc_slot_ms)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_schedule_claims_bot_status ON bot_schedule_claims(bot_id, status);

CREATE TABLE IF NOT EXISTS bot_webhooks (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    automation_id TEXT,
    name TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'generic',
    secret_enc TEXT NOT NULL,
    secret_preview TEXT NOT NULL DEFAULT '',
    event_filter_json TEXT NOT NULL DEFAULT '{}',
    project_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_delivery_at INTEGER
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_webhooks_bot ON bot_webhooks(bot_id, created_at);

CREATE TABLE IF NOT EXISTS bot_webhook_outbox (
    receipt_id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    dedup_key TEXT NOT NULL,
    conv_id TEXT NOT NULL,
    frozen_admission_id TEXT NOT NULL,
    serialized_envelope TEXT NOT NULL,
    content_digest TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'dispatched', 'settled', 'filtered', 'expired', 'dead_letter')),
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (webhook_id, dedup_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_webhook_outbox_pending
    ON bot_webhook_outbox(expires_at ASC, receipt_id ASC)
    WHERE status IN ('pending', 'dispatched');
CREATE INDEX IF NOT EXISTS idx_bot_webhook_outbox_bot ON bot_webhook_outbox(bot_id, created_at DESC);

CREATE TABLE IF NOT EXISTS bot_budget_ledger (
    bot_id TEXT NOT NULL,
    period_key TEXT NOT NULL,
    usd_micros INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0,
    unpriced_turns INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, period_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS bot_usage_sources (
    source_key TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    period_key TEXT NOT NULL,
    usd_micros INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0,
    pricing_status TEXT NOT NULL CHECK (pricing_status IN ('priced', 'unpriced')),
    price_source_version TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_usage_sources_bot_period ON bot_usage_sources(bot_id, period_key);

CREATE TABLE IF NOT EXISTS cloud_abort_outbox (
    conv_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    abort_epoch INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'acked')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER NOT NULL,
    acked_at INTEGER,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (conv_id, abort_epoch)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_cloud_abort_outbox_bot_retry
    ON cloud_abort_outbox(bot_id, status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_cloud_abort_outbox_pending_retry
    ON cloud_abort_outbox(next_retry_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS bot_node_epoch_acks (
    node_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    acked_epoch INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, bot_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_node_epoch_acks_bot ON bot_node_epoch_acks(bot_id, acked_epoch);

CREATE TABLE IF NOT EXISTS bot_items (
    bot_id TEXT NOT NULL,
    item_no INTEGER NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    origin_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER,
    links_json TEXT NOT NULL DEFAULT '[]',
    notes_json TEXT NOT NULL DEFAULT '[]',
    body TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (bot_id, item_no)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS waits (
    wait_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('timer', 'node_online')),
    conversation_id TEXT NOT NULL,
    bot_id TEXT,
    target_node_id TEXT,
    producer TEXT NOT NULL DEFAULT 'pika_control' CHECK (producer = 'pika_control'),
    occurrence_id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK (state IN (
        'active', 'waking_event', 'waking_deadline',
        'settled_event', 'settled_deadline', 'cancelled', 'dead_letter'
    )),
    winner TEXT CHECK (winner IS NULL OR winner IN ('wait_event', 'wait_deadline', 'cancelled')),
    outbox_body TEXT,
    deadline_ms INTEGER NOT NULL,
    quota_held INTEGER NOT NULL DEFAULT 1 CHECK (quota_held IN (0, 1)),
    trigger_kind TEXT,
    target_doc_id TEXT,
    target_room TEXT,
    bot_epoch INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_attempt_at INTEGER
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_waits_state_deadline ON waits(state, deadline_ms);
CREATE INDEX IF NOT EXISTS idx_waits_kind_node_state ON waits(kind, target_node_id, state);
CREATE INDEX IF NOT EXISTS idx_waits_conv_state ON waits(conversation_id, state);
CREATE INDEX IF NOT EXISTS idx_waits_bot_state ON waits(bot_id, state) WHERE bot_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS revoked_node_tokens (
    token_hash TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    revoked_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS attention_items (
    item_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    conv_id TEXT,
    bot_id TEXT,
    state TEXT NOT NULL,
    tool_name TEXT,
    frozen_policy_target_json TEXT,
    target_summary TEXT,
    expires_at INTEGER,
    proj_rev INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT 'conv',
    title TEXT,
    body TEXT,
    metadata_json TEXT,
    resolution TEXT,
    resolved_at INTEGER,
    node_id TEXT,
    doc_id TEXT,
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'high')),
    attention_seq INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_attention_items_state_updated ON attention_items(state, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_attention_items_bot_state
    ON attention_items(bot_id, state) WHERE bot_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_attention_items_conv
    ON attention_items(conv_id) WHERE conv_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_attention_items_agent_question_due
    ON attention_items(state, created_at ASC, item_id ASC) WHERE kind = 'agent_question';

CREATE TABLE IF NOT EXISTS attention_closed (
    item_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    conv_id TEXT,
    bot_id TEXT,
    closed_state TEXT NOT NULL,
    attention_seq INTEGER NOT NULL,
    closed_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_attention_closed_seq
    ON attention_closed(attention_seq ASC, item_id ASC);

CREATE TABLE IF NOT EXISTS cloud_agent_turn_bindings (
    node_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    controller_gen INTEGER NOT NULL,
    issuing_admission_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    bot_id TEXT,
    bot_epoch INTEGER,
    trigger_kind TEXT NOT NULL,
    trust_class TEXT NOT NULL CHECK (trust_class IN ('owner_trusted', 'untrusted_external')),
    project_id TEXT,
    target_doc_id TEXT,
    target_room TEXT,
    parent_hops INTEGER NOT NULL DEFAULT 0,
    allowed_memory_scopes_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, session_id, controller_gen)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_cloud_agent_turn_bindings_admission
    ON cloud_agent_turn_bindings(issuing_admission_id);
CREATE INDEX IF NOT EXISTS idx_cloud_agent_turn_bindings_conv_session
    ON cloud_agent_turn_bindings(conversation_id, session_id);

CREATE TABLE IF NOT EXISTS cloud_release_barriers (
    conversation_id TEXT PRIMARY KEY,
    release_token TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('seal', 'release')),
    deadline_ms INTEGER,
    expires_at_ms INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK ((mode = 'release') = (deadline_ms IS NOT NULL))
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_cloud_release_barriers_deadline
    ON cloud_release_barriers(deadline_ms ASC) WHERE deadline_ms IS NOT NULL;

CREATE TABLE IF NOT EXISTS cloud_agent_session_watermarks (
    node_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    max_seen_gen INTEGER NOT NULL DEFAULT 0,
    max_seen_seq INTEGER NOT NULL DEFAULT 0,
    catalog_gen INTEGER NOT NULL DEFAULT 0,
    catalog_seq INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, session_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS cloud_agent_inbox (
    node_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    controller_gen INTEGER NOT NULL,
    event_seq INTEGER NOT NULL,
    conversation_id TEXT,
    bot_id TEXT,
    bot_epoch INTEGER,
    human_hinted INTEGER NOT NULL DEFAULT 0 CHECK (human_hinted IN (0, 1)),
    handed_off INTEGER NOT NULL DEFAULT 0 CHECK (handed_off IN (0, 1)),
    summary TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    catalog_status TEXT NOT NULL DEFAULT 'applied' CHECK (catalog_status IN ('applied', 'skipped')),
    wake_status TEXT NOT NULL CHECK (wake_status IN ('pending', 'wake_in_flight', 'delivered', 'skipped', 'dead_letter')),
    occurrence_id TEXT,
    usage_recorded INTEGER NOT NULL DEFAULT 0 CHECK (usage_recorded IN (0, 1)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_attempt_at INTEGER,
    event_type TEXT,
    agent_id TEXT,
    PRIMARY KEY (node_id, session_id, controller_gen, event_seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_cloud_agent_inbox_wake_pending
    ON cloud_agent_inbox(wake_status, created_at ASC)
    WHERE wake_status IN ('pending', 'wake_in_flight');
CREATE INDEX IF NOT EXISTS idx_cloud_agent_inbox_conv_wake
    ON cloud_agent_inbox(conversation_id, wake_status)
    WHERE conversation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS relay_cloud_deliveries (
    delivery_id TEXT PRIMARY KEY,
    room TEXT NOT NULL,
    msg_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    trust_class TEXT NOT NULL CHECK (trust_class IN ('owner_trusted', 'untrusted_external')),
    trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('room_mention_owner', 'room_mention_non_owner')),
    hops INTEGER NOT NULL,
    sender_json TEXT NOT NULL,
    text TEXT NOT NULL,
    bot_epoch INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'dispatched', 'delivered', 'dead_letter', 'cancelled')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    conv_id TEXT,
    UNIQUE (room, msg_id, bot_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_relay_cloud_deliveries_due
    ON relay_cloud_deliveries(next_retry_at ASC, created_at ASC, delivery_id ASC)
    WHERE status IN ('pending', 'dispatched');
CREATE INDEX IF NOT EXISTS idx_relay_cloud_deliveries_rate
    ON relay_cloud_deliveries(bot_id, room, created_at DESC);
"#;

/// Indexes on `attention_items` that name v2 columns (`attention_seq`, `node_id`), created
/// strictly AFTER the PRAGMA-free additive column migration `migration:attention_v2_cols` in
/// `init_schema`.
pub const ATTENTION_ITEMS_SEQ_INDEX_SQL: &str = r#"
CREATE INDEX IF NOT EXISTS idx_attention_items_seq
    ON attention_items(attention_seq ASC, item_id ASC);
CREATE INDEX IF NOT EXISTS idx_attention_items_bot_question
    ON attention_items(bot_id, attention_seq DESC, item_id DESC)
    WHERE kind = 'bot_question';
CREATE INDEX IF NOT EXISTS idx_attention_items_agent_question_node
    ON attention_items(node_id, state, updated_at ASC, item_id ASC)
    WHERE kind = 'agent_question';
"#;

/// Migration 2 (`migration:projects_mn_backfill`): logical `projects` + M:N `project_repos`.
pub const PROJECTS_MN_SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT,
    collapsed INTEGER NOT NULL DEFAULT 0 CHECK (collapsed IN (0, 1)),
    published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_projects_published ON projects(id) WHERE published = 1;

CREATE TABLE IF NOT EXISTS project_repos (
    project_id TEXT NOT NULL,
    repo_key TEXT NOT NULL,
    is_legacy_default INTEGER NOT NULL DEFAULT 0 CHECK (is_legacy_default IN (0, 1)),
    rebound_to TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, repo_key)
) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_repos_legacy_default
    ON project_repos(repo_key) WHERE is_legacy_default = 1;
CREATE INDEX IF NOT EXISTS idx_project_repos_repo_key ON project_repos(repo_key);
CREATE INDEX IF NOT EXISTS idx_project_repos_rebound
    ON project_repos(rebound_to) WHERE rebound_to IS NOT NULL;
"#;

/// Migration 3 (`migration:cloud_conv_released_state`): `cloud_conversations` with `'released'`
/// lifecycle state and Bot/Project metadata columns.
pub const CLOUD_CONVERSATIONS_V2_SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS cloud_conversations (
    id                    TEXT PRIMARY KEY,
    lifecycle_state       TEXT NOT NULL DEFAULT 'initializing'
                          CHECK (lifecycle_state IN ('initializing', 'active', 'sealed', 'released', 'deleting')),
    init_deadline_ms      INTEGER,
    init_nonce            TEXT NOT NULL,
    config_revision       INTEGER NOT NULL DEFAULT 1,
    meta_seq              INTEGER NOT NULL DEFAULT 0,
    archive_epoch         INTEGER NOT NULL DEFAULT 1,
    repair_state          TEXT NOT NULL DEFAULT 'none'
                          CHECK (repair_state IN ('none', 'pending')),
    repair_deadline_ms    INTEGER,
    repair_failures       INTEGER NOT NULL DEFAULT 0,
    sealed_entry_id       INTEGER,
    sealed_entry_count    INTEGER,
    sealed_inbox_count    INTEGER,
    sealed_sha256         TEXT,
    data_access_mode      TEXT NOT NULL DEFAULT 'unrestricted'
                          CHECK (data_access_mode IN ('unrestricted', 'private_memory', 'external_tools')),
    name                  TEXT,
    name_source           TEXT NOT NULL DEFAULT 'auto' CHECK (name_source IN ('auto', 'owner')),
    provider              TEXT,
    model                 TEXT,
    thinking              TEXT CHECK (thinking IS NULL OR thinking IN ('off','minimal','low','medium','high','xhigh','max')),
    service_tier          TEXT CHECK (service_tier IS NULL OR service_tier IN ('standard','fast','flex')),
    language              TEXT,
    tools_json            TEXT NOT NULL DEFAULT '{"memory":true,"web":false,"mcp":false,"browser":false}',
    session_id            TEXT NOT NULL UNIQUE,
    pinned                INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
    archived              INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    status                TEXT NOT NULL DEFAULT 'idle'
                          CHECK (status IN ('idle','running','queued','paused','interrupted','error')),
    last_error            TEXT,
    archive_state         TEXT NOT NULL DEFAULT 'ok'
                          CHECK (archive_state IN ('ok','pending','paused','desynced')),
    created_at            INTEGER NOT NULL,
    updated_at            INTEGER NOT NULL,
    last_turn_at          INTEGER,
    project_id            TEXT,
    owner_kind            TEXT NOT NULL DEFAULT 'human'
                          CHECK (owner_kind IN ('human', 'bot_persistent', 'bot_automated')),
    bot_id                TEXT,
    trust_class           TEXT NOT NULL DEFAULT 'owner_trusted'
                          CHECK (trust_class IN ('owner_trusted', 'untrusted_external')),
    logical_key           TEXT,
    release_after_ms      INTEGER,
    release_next_attempt_at INTEGER,
    archive_expires_at_ms INTEGER,
    storage_bytes         INTEGER NOT NULL DEFAULT 0,
    storage_limit_bytes   INTEGER NOT NULL DEFAULT 0,
    continued_from        TEXT,
    CHECK ((lifecycle_state = 'initializing') = (init_deadline_ms IS NOT NULL)),
    CHECK ((repair_state = 'pending') = (repair_deadline_ms IS NOT NULL)),
    CHECK (lifecycle_state = 'active' OR repair_state = 'none'),
    CHECK ((lifecycle_state = 'sealed') = (sealed_entry_id IS NOT NULL)),
    CHECK ((lifecycle_state = 'sealed') = (sealed_entry_count IS NOT NULL)),
    CHECK ((lifecycle_state = 'sealed') = (sealed_inbox_count IS NOT NULL)),
    CHECK ((lifecycle_state = 'sealed') = (sealed_sha256 IS NOT NULL)),
    CHECK ((lifecycle_state = 'released') = (archive_expires_at_ms IS NOT NULL))
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_cloud_conversations_list
    ON cloud_conversations(lifecycle_state, archived, pinned DESC, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_cloud_conversations_init_deadline
    ON cloud_conversations(init_deadline_ms ASC) WHERE lifecycle_state = 'initializing';
CREATE INDEX IF NOT EXISTS idx_cloud_conversations_repair_deadline
    ON cloud_conversations(repair_deadline_ms ASC) WHERE lifecycle_state = 'active' AND repair_state = 'pending';
CREATE INDEX IF NOT EXISTS idx_cloud_conversations_bot_active
    ON cloud_conversations(bot_id, lifecycle_state) WHERE bot_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cloud_conversations_logical_key
    ON cloud_conversations(bot_id, logical_key)
    WHERE logical_key IS NOT NULL AND lifecycle_state IN ('initializing', 'active');
CREATE INDEX IF NOT EXISTS idx_cloud_conversations_released_expiry
    ON cloud_conversations(archive_expires_at_ms ASC) WHERE lifecycle_state = 'released';
CREATE INDEX IF NOT EXISTS idx_cloud_conversations_release_after
    ON cloud_conversations(release_after_ms ASC, id ASC)
    WHERE lifecycle_state = 'active' AND owner_kind = 'bot_automated' AND release_after_ms IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cloud_conversations_release_next_attempt
    ON cloud_conversations(release_next_attempt_at ASC, id ASC)
    WHERE lifecycle_state = 'active' AND owner_kind = 'bot_automated' AND release_next_attempt_at IS NOT NULL;
"#;
