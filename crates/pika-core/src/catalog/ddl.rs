//! Static SQLite DDL schema, clean-start v1 tables, indexes, and table classification manifests.

/// Non-derived state tables that MUST NEVER be cleared by `pika reindex` (RFC-008 §4.1).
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
    "relay_events",
    "relay_mailbox",
    "relay_boards",
    "relay_handles",
    "projects",
    "visitor_views",
    "owner_tokens",
    "node_channels",
    "relay_presence",
    "telemetry_hourly",
    "telemetry_anomalies",
    "workspaces",
    "node_agents",
    "bots",
    "bot_automations",
    "bot_webhooks",
    "bot_webhook_deliveries",
    "bot_runs",
    "bot_needs",
    "cloud_conversations",
    "deleted_cloud_conversations",
    "withdrawn_cloud_sessions",
    "pending_cloud_purges",
    "cloud_idempotency_keys",
    "cloud_memory_saves",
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
-- A. Non-Derived State Tables (43 tables)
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

CREATE TABLE IF NOT EXISTS projects (
    key TEXT PRIMARY KEY,
    name TEXT,
    collapsed INTEGER NOT NULL DEFAULT 0 CHECK (collapsed IN (0, 1)),
    published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
    in_workspace INTEGER NOT NULL DEFAULT 0 CHECK (in_workspace IN (0, 1)),
    rebound_to TEXT,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_projects_published ON projects(key) WHERE published = 1;
CREATE INDEX IF NOT EXISTS idx_projects_rebound ON projects(rebound_to) WHERE rebound_to IS NOT NULL;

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

CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    avatar TEXT NOT NULL DEFAULT '',
    node_id TEXT,
    host_generation INTEGER NOT NULL DEFAULT 1,
    previous_host_node_id TEXT,
    host_moved_at INTEGER,
    soul_md TEXT NOT NULL DEFAULT '',
    memory_md TEXT NOT NULL DEFAULT '',
    prev_memory_md TEXT,
    permission_mode TEXT NOT NULL DEFAULT 'propose-only',
    default_model TEXT,
    default_thinking TEXT,
    default_cwd TEXT,
    tools_json TEXT NOT NULL DEFAULT '{}',
    chatrooms_json TEXT NOT NULL DEFAULT '[]',
    look_around_json TEXT NOT NULL DEFAULT '{}',
    memory_upkeep_json TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bots_node ON bots(node_id);

CREATE TABLE IF NOT EXISTS bot_automations (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    schedule_spec TEXT NOT NULL DEFAULT '',
    timezone TEXT NOT NULL DEFAULT 'UTC',
    event_filter_json TEXT NOT NULL DEFAULT '{}',
    permission_mode TEXT,
    cwd TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    missed_run_grace_min INTEGER NOT NULL DEFAULT 60,
    max_turns INTEGER NOT NULL DEFAULT 24,
    last_run_at INTEGER,
    last_status TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_automations_bot ON bot_automations(bot_id, created_at);

CREATE TABLE IF NOT EXISTS bot_webhooks (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    automation_id TEXT,
    name TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'generic',
    secret_enc TEXT NOT NULL,
    secret_preview TEXT NOT NULL DEFAULT '',
    event_filter_json TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_delivery_at INTEGER
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_webhooks_bot ON bot_webhooks(bot_id, created_at);

CREATE TABLE IF NOT EXISTS bot_webhook_deliveries (
    id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    automation_id TEXT,
    node_id TEXT,
    provider TEXT NOT NULL,
    event_name TEXT NOT NULL DEFAULT '',
    delivery_id TEXT NOT NULL DEFAULT '',
    headers_json TEXT NOT NULL DEFAULT '{}',
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'buffered',
    error TEXT,
    received_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    dispatched_at INTEGER,
    acked_at INTEGER
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_webhook_deliveries_hook ON bot_webhook_deliveries(webhook_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_webhook_deliveries_bot ON bot_webhook_deliveries(bot_id, status);
CREATE INDEX IF NOT EXISTS idx_bot_webhook_deliveries_node ON bot_webhook_deliveries(node_id, status, received_at ASC);

CREATE TABLE IF NOT EXISTS bot_runs (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    automation_id TEXT,
    node_id TEXT,
    trigger_kind TEXT NOT NULL,
    trigger_ref TEXT,
    permission_mode TEXT NOT NULL DEFAULT 'propose-only',
    status TEXT NOT NULL DEFAULT 'queued',
    session_id TEXT,
    worker_branch TEXT,
    summary TEXT,
    error TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_runs_bot ON bot_runs(bot_id, started_at DESC);

CREATE TABLE IF NOT EXISTS bot_needs (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    run_id TEXT,
    node_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'open',
    resolution TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_needs_bot ON bot_needs(bot_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS cloud_conversations (
    id                 TEXT PRIMARY KEY,
    lifecycle_state    TEXT NOT NULL DEFAULT 'initializing'
                       CHECK (lifecycle_state IN ('initializing', 'active', 'sealed', 'deleting')),
    init_deadline_ms   INTEGER,
    init_nonce         TEXT NOT NULL,
    config_revision    INTEGER NOT NULL DEFAULT 1,
    meta_seq           INTEGER NOT NULL DEFAULT 0,
    archive_epoch      INTEGER NOT NULL DEFAULT 1,
    repair_state       TEXT NOT NULL DEFAULT 'none'
                       CHECK (repair_state IN ('none', 'pending')),
    repair_deadline_ms INTEGER,
    sealed_entry_id    INTEGER,
    sealed_entry_count INTEGER,
    sealed_inbox_count INTEGER,
    sealed_sha256      TEXT,
    data_access_mode   TEXT NOT NULL DEFAULT 'unrestricted'
                       CHECK (data_access_mode IN ('unrestricted', 'private_memory', 'external_tools')),
    name               TEXT,
    name_source        TEXT NOT NULL DEFAULT 'auto' CHECK (name_source IN ('auto', 'owner')),
    provider           TEXT,
    model              TEXT,
    thinking           TEXT CHECK (thinking IS NULL OR thinking IN ('off','minimal','low','medium','high','xhigh','max')),
    service_tier       TEXT CHECK (service_tier IS NULL OR service_tier IN ('standard','fast','flex')),
    language           TEXT,
    tools_json         TEXT NOT NULL DEFAULT '{"memory":true,"web":false,"mcp":false,"browser":false}',
    session_id         TEXT NOT NULL UNIQUE,
    pinned             INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
    archived           INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    status             TEXT NOT NULL DEFAULT 'idle'
                       CHECK (status IN ('idle','running','queued','paused','interrupted','error')),
    last_error         TEXT,
    archive_state      TEXT NOT NULL DEFAULT 'ok'
                       CHECK (archive_state IN ('ok','pending','paused','desynced')),
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL,
    last_turn_at       INTEGER,
    CHECK ((lifecycle_state = 'initializing') = (init_deadline_ms IS NOT NULL)),
    CHECK ((repair_state = 'pending') = (repair_deadline_ms IS NOT NULL)),
    CHECK (lifecycle_state = 'active' OR repair_state = 'none'),
    CHECK ((lifecycle_state = 'sealed') = (sealed_entry_id IS NOT NULL)),
    CHECK ((lifecycle_state = 'sealed') = (sealed_entry_count IS NOT NULL)),
    CHECK ((lifecycle_state = 'sealed') = (sealed_inbox_count IS NOT NULL)),
    CHECK ((lifecycle_state = 'sealed') = (sealed_sha256 IS NOT NULL))
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_cloud_conversations_list
    ON cloud_conversations(lifecycle_state, archived, pinned DESC, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_cloud_conversations_init_deadline
    ON cloud_conversations(init_deadline_ms ASC) WHERE lifecycle_state = 'initializing';
CREATE INDEX IF NOT EXISTS idx_cloud_conversations_repair_deadline
    ON cloud_conversations(repair_deadline_ms ASC) WHERE lifecycle_state = 'active' AND repair_state = 'pending';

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
CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_rooms_project ON relay_rooms (project_key) WHERE project_key IS NOT NULL;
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
CREATE INDEX IF NOT EXISTS idx_bot_webhook_deliveries_expires ON bot_webhook_deliveries(expires_at) WHERE status IN ('buffered', 'dispatched');
CREATE INDEX IF NOT EXISTS idx_segments_object ON segments(object);
CREATE INDEX IF NOT EXISTS idx_segments_sidecar ON segments(sidecar);
CREATE INDEX IF NOT EXISTS idx_tail_chunks_staged_object ON tail_chunks(staged_object) WHERE staged_object IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_retired_objects_prefix_key ON retired_objects(is_prefix, key_or_prefix);
"#;
