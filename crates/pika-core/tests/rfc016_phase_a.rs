//! RFC-016 Phase A core catalog, migration (`Migration 1..3`), `BotPauseFence.tla`,
//! `WaitLifecycle.tla`, schedule claim linearization, append-only budget ledger,
//! isolated-run `release` lifecycle & TTL expiry, and logical BM25 memory tests.

mod common;

use std::collections::BTreeSet;

use serde_json::json;

use common::{CoreHarness, RusqliteMeta, empty_prices, hdr_line, stream_batch};
use pika_core::catalog::{
    self, ActivateCloudConversationOutcome, AttentionItemRow, AttentionUpsertOutcome,
    BeginSealOrReleaseOutcome, BotAutomationV2Row, BotUsagePricingStatus, BotV2Row,
    CLOUD_DEFAULT_TOOLS_JSON, CLOUD_NODE_ID, ClaimScheduleSlotOutcome, ClaimScheduleSlotParams,
    CloudDataAccessMode, CloudLifecycleState, CloudNameSource, CloudOwnerKind, CloudPurgeResult,
    CloudSealManifest, CloudTrustClass, CreateCloudConversationOutcome,
    CreateCloudConversationParams, DEFAULT_RELEASED_ARCHIVE_RETENTION_MS,
    DeleteCloudConversationOutcome, DispatchScheduleClaimOutcome, MAX_BOT_AUTOMATED_CONVERSATIONS,
    MAX_BOT_SOUL_BYTES,
    MAX_TENANT_WAITS, MAX_WAIT_TTL_MS, NodeRow, PatchProject, ProjectRow, RegisterWaitOutcome,
    RegisterWaitParams, ReleaseCloudConversationOutcome, ResumeBotOutcome,
    SETTING_MIGRATION_BOTS_V2_CUTOVER, SETTING_MIGRATION_CLOUD_CONV_RELEASED_STATE,
    SETTING_MIGRATION_PROJECTS_MN_BACKFILL, SealCloudConversationOutcome, WAIT_ONLINE_BODY,
    WAIT_PRODUCER, WAIT_TIMEOUT_BODY, WaitKind, WaitSettleOutcome, WaitState, WaitWinner,
};
use pika_core::gc::{delete_orphans_tx, delete_project_by_id_tx, delete_session_tx};
use pika_core::ingest::{
    Batch, CloudIngestCaller, IngestCaller, PrepareOutcome, commit_batch_tx_for_caller,
    prepare_batch_for_caller,
};
use pika_core::memory_search::{
    MemoryScope, MemorySearchQuery, load_memory_search_inputs,
    load_memory_search_inputs_for_scopes, resolve_target_scope, search_memory_notes_in_scopes,
};
use pika_core::traits::{Meta, MetaReadExt};
use pika_core::{CoreError, EngineConfig, sql_params};

const TS0: &str = "2026-12-29T00:00:00Z";
const TS1: &str = "2026-12-29T00:00:01Z";

fn user_msg(id: &str, text: &str) -> String {
    json!({
        "type": "message",
        "id": id,
        "timestamp": TS1,
        "message": { "role": "user", "content": text }
    })
    .to_string()
}

fn make_bot(bot_id: &str, slug: &str, now_ms: i64) -> BotV2Row {
    BotV2Row {
        bot_id: bot_id.to_owned(),
        slug: slug.to_owned(),
        name: format!("Bot {slug}"),
        description: String::new(),
        avatar: String::new(),
        soul_md: "# Persona".to_owned(),
        preset: "proposer".to_owned(),
        enabled: true,
        paused: false,
        bot_epoch: 1,
        default_model: Some("claude-sonnet".to_owned()),
        default_thinking: None,
        budget_cap_usd_micros: None,
        budget_cap_tokens: None,
        budget_period: "monthly".to_owned(),
        block_unpriced_models: false,
        created_at: now_ms,
        updated_at: now_ms,
    }
}

fn make_conv_params(
    id: &str,
    sid: &str,
    owner_kind: CloudOwnerKind,
    bot_id: Option<&str>,
    deadline_ms: i64,
) -> CreateCloudConversationParams {
    CreateCloudConversationParams {
        id: id.to_owned(),
        init_nonce: format!("nonce_{id}"),
        session_id: sid.to_owned(),
        init_deadline_ms: deadline_ms,
        data_access_mode: CloudDataAccessMode::Unrestricted,
        name: None,
        name_source: CloudNameSource::Auto,
        provider: Some("anthropic".to_owned()),
        model: Some("claude-sonnet".to_owned()),
        thinking: None,
        service_tier: None,
        language: None,
        tools_json: CLOUD_DEFAULT_TOOLS_JSON.to_owned(),
        owner_kind,
        bot_id: bot_id.map(str::to_owned),
        trust_class: CloudTrustClass::OwnerTrusted,
        ..Default::default()
    }
}

/// Real `0.10.0` SQLite schema subset needed to test upgrading a pre-`0.11.0` DB through
/// Migrations 1, 2, and 3.
const LEGACY_010_FIXTURE_SQL: &str = r#"
CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value BLOB NOT NULL
) WITHOUT ROWID;

CREATE TABLE streams (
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
    quarantined_at INTEGER,
    seal_due_ms INTEGER
);

CREATE TABLE sessions (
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

CREATE TABLE memory_scopes (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE memory_notes (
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

CREATE TABLE memory_dream_leases (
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

CREATE TABLE memory_dream_batches (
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

CREATE TABLE memory_checkpoints (
    scope_key TEXT NOT NULL,
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (scope_key, session_id)
) WITHOUT ROWID;

CREATE TABLE projects (
    key TEXT PRIMARY KEY,
    name TEXT,
    collapsed INTEGER NOT NULL DEFAULT 0 CHECK (collapsed IN (0, 1)),
    published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
    in_workspace INTEGER NOT NULL DEFAULT 0 CHECK (in_workspace IN (0, 1)),
    rebound_to TEXT,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_projects_published ON projects(key) WHERE published = 1;
CREATE INDEX idx_projects_rebound ON projects(rebound_to) WHERE rebound_to IS NOT NULL;

CREATE TABLE bots (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    node_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_bots_node ON bots(node_id);

CREATE TABLE bot_automations (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE bot_webhooks (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    name TEXT NOT NULL,
    secret_enc TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE bot_webhook_deliveries (
    id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    node_id TEXT,
    payload_json TEXT NOT NULL,
    received_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE bot_runs (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    status TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE bot_needs (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    status TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE cloud_conversations (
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
CREATE INDEX idx_cloud_conversations_list
    ON cloud_conversations(lifecycle_state, archived, pinned DESC, updated_at DESC, id DESC);
CREATE INDEX idx_cloud_conversations_init_deadline
    ON cloud_conversations(init_deadline_ms ASC) WHERE lifecycle_state = 'initializing';
CREATE INDEX idx_cloud_conversations_repair_deadline
    ON cloud_conversations(repair_deadline_ms ASC) WHERE lifecycle_state = 'active' AND repair_state = 'pending';
"#;

// ============================================================================
// 1. Real 0.10.0 DB Upgrade Through Migrations 1, 2, 3 + Idempotency
// ============================================================================

#[test]
fn upgrade_010_fixture_through_migrations_1_2_3_and_idempotency() {
    let meta = RusqliteMeta::in_memory().unwrap();
    let local_a = "local:node-1:0123456789abcdef";
    let local_b = "local:node-1:fedcba9876543210";
    let repo_alpha = "repo:https://github.com/org/alpha";
    let repo_gamma = "repo:https://github.com/org/gamma";

    // Seed authentic 0.10.0 database state BEFORE running `init_schema`.
    meta.tx(|tx| {
        tx.execute_batch(LEGACY_010_FIXTURE_SQL)?;
        catalog::set_u64_setting(tx, "migration:streams_seal_due_ms", 1)?;

        // Legacy v1 Bot rows (with `node_id` that must be dropped BEFORE v2 creation!)
        tx.execute(
            "INSERT INTO bots (id, slug, name, node_id, created_at, updated_at) \
             VALUES ('old_bot', 'old', 'Old Bot', 'node-1', 100, 100)",
            &[],
        )?;
        tx.execute(
            "INSERT INTO bot_runs (id, bot_id, status) VALUES ('old_run', 'old_bot', 'done')",
            &[],
        )?;
        tx.execute(
            "INSERT INTO bot_needs (id, bot_id, status) VALUES ('old_need', 'old_bot', 'open')",
            &[],
        )?;
        tx.execute(
            "INSERT INTO bot_webhook_deliveries (id, webhook_id, bot_id, node_id, payload_json, received_at) \
             VALUES ('old_whd', 'w1', 'old_bot', 'node-1', '{}', 100)",
            &[],
        )?;

        // Legacy `projects(key)` with multi-hop `rebound_to` (`local_a -> local_b -> repo_alpha`)
        // plus `published = 1` and `collapsed = 1`.
        tx.execute(
            "INSERT INTO projects (key, name, collapsed, published, in_workspace, rebound_to, updated_at) \
             VALUES (?1, 'Alpha Repo', 1, 1, 1, NULL, 500)",
            sql_params!(repo_alpha),
        )?;
        tx.execute(
            "INSERT INTO projects (key, name, collapsed, published, in_workspace, rebound_to, updated_at) \
             VALUES (?1, NULL, 0, 0, 0, ?2, 400)",
            sql_params!(local_b, repo_alpha),
        )?;
        tx.execute(
            "INSERT INTO projects (key, name, collapsed, published, in_workspace, rebound_to, updated_at) \
             VALUES (?1, NULL, 0, 0, 0, ?2, 300)",
            sql_params!(local_a, local_b),
        )?;

        // Session referencing `repo_gamma` (not in legacy `projects` table -> must still backfill!).
        tx.execute(
            "INSERT INTO sessions (sid, id, node_id, project, project_key) \
             VALUES (1, 's_gamma', 'node-1', 'gamma', ?1)",
            sql_params!(repo_gamma),
        )?;

        // Physical memory scopes, notes, dream leases, batches, and conflicting checkpoints!
        tx.execute(
            "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) \
             VALUES ('user', 'user', 'user', 10, 10)",
            &[],
        )?;
        tx.execute(
            "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) \
             VALUES (?1, 'project', 'Alpha Canonical', 50, 500)",
            sql_params!(repo_alpha),
        )?;
        tx.execute(
            "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) \
             VALUES (?1, 'project', 'Alpha Alias', 20, 200)",
            sql_params!(local_a),
        )?;
        tx.execute(
            "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at) \
             VALUES ('n_user', 'user', 'user', 'User', 'h', 'b', 'owner', 1, 10, 10)",
            &[],
        )?;
        tx.execute(
            "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at) \
             VALUES ('n_canon', ?1, 'project', 'Canon', 'h', 'b', 'agent', 1, 50, 50)",
            sql_params!(repo_alpha),
        )?;
        tx.execute(
            "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at) \
             VALUES ('n_alias', ?1, 'project', 'Alias', 'h', 'b', 'agent', 1, 20, 20)",
            sql_params!(local_a),
        )?;
        tx.execute(
            "INSERT INTO memory_dream_leases (id, scope_key, mode, node_id, granted_at, expires_at, sessions) \
             VALUES ('dl_1', ?1, 'full', 'node-1', 10, 20, '[]')",
            sql_params!(local_a),
        )?;
        tx.execute(
            "INSERT INTO memory_dream_batches (id, lease_id, scope_key, mode, at, node_id, sessions, changes) \
             VALUES ('db_1', 'dl_1', ?1, 'full', 15, 'node-1', '[]', '[]')",
            sql_params!(repo_alpha),
        )?;
        // Checkpoints: s1 has canon=12 > alias=5; s2 has canon=8 < alias=20 -> BOTH merge MAX(seq)!
        tx.execute(
            "INSERT INTO memory_checkpoints (scope_key, session_id, seq) VALUES (?1, 's1', 12)",
            sql_params!(repo_alpha),
        )?;
        tx.execute(
            "INSERT INTO memory_checkpoints (scope_key, session_id, seq) VALUES (?1, 's1', 5)",
            sql_params!(local_a),
        )?;
        tx.execute(
            "INSERT INTO memory_checkpoints (scope_key, session_id, seq) VALUES (?1, 's2', 8)",
            sql_params!(repo_alpha),
        )?;
        tx.execute(
            "INSERT INTO memory_checkpoints (scope_key, session_id, seq) VALUES (?1, 's2', 20)",
            sql_params!(local_a),
        )?;

        // Legacy `cloud_conversations` rows: active + sealed with ALL 4 seal witness columns!
        tx.execute(
            "INSERT INTO cloud_conversations \
                (id, lifecycle_state, init_deadline_ms, init_nonce, config_revision, meta_seq, \
                 archive_epoch, repair_state, repair_deadline_ms, data_access_mode, name, name_source, \
                 session_id, created_at, updated_at) \
             VALUES ('cc_active', 'active', NULL, 'n_act', 4, 9, 2, 'none', NULL, 'private_memory', \
                     'Owner Active', 'owner', 's_cc_act', 100, 200)",
            &[],
        )?;
        tx.execute(
            "INSERT INTO cloud_conversations \
                (id, lifecycle_state, init_deadline_ms, init_nonce, config_revision, meta_seq, \
                 archive_epoch, repair_state, repair_deadline_ms, sealed_entry_id, sealed_entry_count, \
                 sealed_inbox_count, sealed_sha256, data_access_mode, session_id, created_at, updated_at) \
             VALUES ('cc_sealed', 'sealed', NULL, 'n_seal', 3, 7, 1, 'none', NULL, \
                     42, 10, 3, 'sha256_witness_hex', 'external_tools', 's_cc_seal', 100, 300)",
            &[],
        )?;
        Ok(())
    })
    .unwrap();

    // Run `0.11.0` `init_schema` -> executes Migrations 1, 2, 3 in order!
    meta.tx(catalog::init_schema).unwrap();

    // Verify all 3 migration markers persisted.
    meta.read(|r| {
        assert_eq!(catalog::get_u64_setting(r, SETTING_MIGRATION_BOTS_V2_CUTOVER)?, Some(1));
        assert_eq!(catalog::get_u64_setting(r, SETTING_MIGRATION_PROJECTS_MN_BACKFILL)?, Some(1));
        assert_eq!(
            catalog::get_u64_setting(r, SETTING_MIGRATION_CLOUD_CONV_RELEASED_STATE)?,
            Some(1)
        );
        Ok(())
    })
    .unwrap();

    // Migration 1 verification: v1 Bot tables dropped & replaced with clean v2 Bot schema.
    meta.read(|r| {
        for dropped in ["bot_needs", "bot_runs", "bot_webhook_deliveries"] {
            assert!(
                !r.exists(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    sql_params!(dropped),
                )?,
                "legacy table {dropped} must be dropped"
            );
        }
        assert!(catalog::list_bots(r, 10)?.is_empty());
        Ok(())
    })
    .unwrap();

    // Migration 2 verification: deterministic logical Projects + `is_legacy_default` + `rebound_to`
    // + `published` + memory remapping with `MAX(seq)` checkpoint merge!
    let proj_alpha_id = catalog::deterministic_legacy_project_id(repo_alpha);
    let proj_gamma_id = catalog::deterministic_legacy_project_id(repo_gamma);
    let alpha_scope = format!("project:{proj_alpha_id}");

    meta.read(|r| {
        let p_alpha = catalog::get_project(r, &proj_alpha_id)?.expect("alpha project");
        assert_eq!(p_alpha.name.as_deref(), Some("Alpha Repo"));
        assert!(p_alpha.collapsed);
        assert!(p_alpha.published);

        let p_gamma = catalog::get_project(r, &proj_gamma_id)?.expect("gamma project from sessions");
        assert!(!p_gamma.published);

        // Published projects & rebind chains preserved cleanly!
        let published = catalog::get_published_projects(r)?;
        assert_eq!(published, BTreeSet::from([repo_alpha.to_owned()]));
        assert_eq!(catalog::resolve_project_key_rebind(r, local_a)?, repo_alpha);
        assert_eq!(catalog::resolve_project_key_rebind(r, local_b)?, repo_alpha);
        assert_eq!(
            catalog::resolve_legacy_physical_project_id(r, local_a)?,
            Some(proj_alpha_id.clone())
        );
        assert_eq!(
            catalog::resolve_legacy_physical_project_id(r, repo_alpha)?,
            Some(proj_alpha_id.clone())
        );

        // Old physical memory scopes removed; notes, leases, batches, checkpoints remapped to `project:<id>`!
        assert!(!r.exists("SELECT 1 FROM memory_scopes WHERE key = ?1", sql_params!(repo_alpha))?);
        assert!(!r.exists("SELECT 1 FROM memory_scopes WHERE key = ?1", sql_params!(local_a))?);
        assert!(r.exists("SELECT 1 FROM memory_scopes WHERE key = 'user'", &[])?);
        let scope_label: String = r
            .query_scalar(
                "SELECT label FROM memory_scopes WHERE key = ?1",
                sql_params!(&alpha_scope),
            )?
            .unwrap();
        assert_eq!(scope_label, "Alpha Canonical");

        let note_ids: Vec<String> = r.query_col(
            "SELECT id FROM memory_notes WHERE scope_key = ?1 ORDER BY id ASC",
            sql_params!(&alpha_scope),
        )?;
        assert_eq!(note_ids, vec!["n_alias", "n_canon"]);

        let lease_scope: String = r
            .query_scalar("SELECT scope_key FROM memory_dream_leases WHERE id = 'dl_1'", &[])?
            .unwrap();
        assert_eq!(lease_scope, alpha_scope);
        let batch_scope: String = r
            .query_scalar("SELECT scope_key FROM memory_dream_batches WHERE id = 'db_1'", &[])?
            .unwrap();
        assert_eq!(batch_scope, alpha_scope);

        let cp_s1: i64 = r
            .query_scalar(
                "SELECT seq FROM memory_checkpoints WHERE scope_key = ?1 AND session_id = 's1'",
                sql_params!(&alpha_scope),
            )?
            .unwrap();
        let cp_s2: i64 = r
            .query_scalar(
                "SELECT seq FROM memory_checkpoints WHERE scope_key = ?1 AND session_id = 's2'",
                sql_params!(&alpha_scope),
            )?
            .unwrap();
        assert_eq!(cp_s1, 12, "MAX(12, 5) must preserve 12");
        assert_eq!(cp_s2, 20, "MAX(8, 20) must preserve 20");
        Ok(())
    })
    .unwrap();

    // Unique partial index `idx_project_repos_legacy_default` refuses a second `is_legacy_default = 1`
    // for the same `repo_key`, while allowing `is_legacy_default = 0` M:N sharing!
    meta.tx(|tx| {
        catalog::create_project(
            tx,
            &ProjectRow {
                id: "proj_second".into(),
                name: Some("Second Project".into()),
                collapsed: false,
                published: false,
                created_at: 600,
                updated_at: 600,
            },
        )?;
        assert!(
            catalog::link_project_repo(tx, "proj_second", repo_alpha, true, 600).is_err(),
            "unique partial index must forbid two is_legacy_default=1 rows for same repo_key"
        );
        catalog::link_project_repo(tx, "proj_second", repo_alpha, false, 600)?;
        assert_eq!(
            catalog::resolve_legacy_physical_project_id(tx, repo_alpha)?,
            Some(proj_alpha_id.clone()),
            "legacy physical lookup must stay deterministic even when linked to 2+ Projects"
        );
        // Verify patch_project, list_projects, list_project_repos, resolve_physical_keys_for_project, unlink_project_repo
        let patched = catalog::patch_project(
            tx,
            "proj_second",
            &PatchProject {
                name: Some(Some("Renamed Second".into())),
                collapsed: Some(true),
                published: None,
            },
            650,
        )?
        .unwrap();
        assert_eq!(patched.name.as_deref(), Some("Renamed Second"));
        assert!(patched.collapsed);
        assert!(catalog::list_projects(tx, 50)?.len() >= 3);
        assert_eq!(catalog::list_project_repos(tx, "proj_second")?.len(), 1);
        assert_eq!(
            catalog::resolve_physical_keys_for_project(tx, "proj_second")?,
            vec![repo_alpha.to_owned()]
        );
        assert!(catalog::unlink_project_repo(tx, "proj_second", repo_alpha)?);
        assert!(catalog::resolve_physical_keys_for_project(tx, "proj_second")?.is_empty());
        Ok(())
    })
    .unwrap();

    // Migration 3 verification: existing rows & ALL 4 seal witness columns preserved!
    meta.read(|r| {
        let act = catalog::get_cloud_conversation(r, "cc_active")?.unwrap();
        assert_eq!(act.lifecycle_state, CloudLifecycleState::Active);
        assert_eq!(act.config_revision, 4);
        assert_eq!(act.meta_seq, 9);
        assert_eq!(act.archive_epoch, 2);
        assert_eq!(act.data_access_mode, CloudDataAccessMode::PrivateMemory);
        assert_eq!(act.owner_kind, CloudOwnerKind::Human);
        assert_eq!(act.trust_class, CloudTrustClass::OwnerTrusted);

        let sealed = catalog::get_cloud_conversation(r, "cc_sealed")?.unwrap();
        assert_eq!(sealed.lifecycle_state, CloudLifecycleState::Sealed);
        assert_eq!(sealed.sealed_entry_id, Some(42));
        assert_eq!(sealed.sealed_entry_count, Some(10));
        assert_eq!(sealed.sealed_inbox_count, Some(3));
        assert_eq!(sealed.sealed_sha256.as_deref(), Some("sha256_witness_hex"));
        assert_eq!(sealed.data_access_mode, CloudDataAccessMode::ExternalTools);
        assert_eq!(sealed.archive_expires_at_ms, None);
        Ok(())
    })
    .unwrap();

    // `'released'` CHECK constraint enforcement: requires `archive_expires_at_ms IS NOT NULL`
    // and forbids `init_deadline_ms` / `sealed_*` / `repair_state = 'pending'`.
    assert!(
        meta.tx(|tx| {
            tx.execute(
                "INSERT INTO cloud_conversations \
                    (id, lifecycle_state, init_nonce, session_id, created_at, updated_at, archive_expires_at_ms) \
                 VALUES ('cc_bad_rel', 'released', 'n', 's_bad_rel', 1, 1, NULL)",
                &[],
            )?;
            Ok(())
        })
        .is_err()
    );

    // Re-running `init_schema` is 100% idempotent and preserves all data!
    meta.tx(catalog::init_schema).unwrap();
    assert!(meta.read(|r| catalog::get_cloud_conversation(r, "cc_sealed")).unwrap().is_some());
    assert!(meta.read(|r| catalog::get_project(r, &proj_alpha_id)).unwrap().is_some());
}

// ============================================================================
// 2. BotPauseFence.tla DB Invariants
// ============================================================================

#[test]
fn bot_pause_fence_tla_invariants() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();

    meta.tx(|tx| {
        catalog::insert_bot(tx, &make_bot("bot_1", "atlas", 1_000))?;
        catalog::insert_node(
            tx,
            &NodeRow {
                id: "node-online".into(),
                name: "Studio Mac".into(),
                token_hash: "th_on".into(),
                read_access: true,
                public_key: None,
                created_at: 1_000,
                last_seen_at: Some(1_000),
                last_host: None,
            },
        )?;
        catalog::insert_node(
            tx,
            &NodeRow {
                id: "node-offline".into(),
                name: "MacBook Offline".into(),
                token_hash: "th_off".into(),
                read_access: true,
                public_key: None,
                created_at: 1_000,
                last_seen_at: Some(900),
                last_host: None,
            },
        )?;

        // 1 active running conv, 1 active IDLE conv, and 1 already-released conv for bot_1.
        for (id, sid, kind) in [
            ("cc_run", "s_run", CloudOwnerKind::BotPersistent),
            ("cc_idle", "s_idle", CloudOwnerKind::BotPersistent),
            ("cc_rel", "s_rel", CloudOwnerKind::BotAutomated),
        ] {
            catalog::create_cloud_conversation(
                tx,
                &make_conv_params(id, sid, kind, Some("bot_1"), 50_000),
                1_000,
            )?;
            catalog::activate_cloud_conversation_tx(tx, &cfg, "u1", id, &format!("nonce_{id}"), 1_100)?;
        }
        tx.execute(
            "UPDATE cloud_conversations SET status = 'running' WHERE id = 'cc_run'",
            &[],
        )?;
        catalog::release_cloud_conversation_tx(tx, "cc_rel", None, 1_200)?;

        // Register 1 active timer Wait and 1 waking node_online Wait for bot_1.
        catalog::register_wait_tx(
            tx,
            &RegisterWaitParams {
                wait_id: "w_active".into(),
                kind: WaitKind::Timer,
                conversation_id: "cc_run".into(),
                bot_id: Some("bot_1".into()),
                target_node_id: None,
                occurrence_id: "occ_w1".into(),
                ttl_ms: Some(60_000),
                target_node_already_online: false,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
            1_300,
        )?;
        catalog::register_wait_tx(
            tx,
            &RegisterWaitParams {
                wait_id: "w_waking".into(),
                kind: WaitKind::NodeOnline,
                conversation_id: "cc_idle".into(),
                bot_id: Some("bot_1".into()),
                target_node_id: Some("node-offline".into()),
                occurrence_id: "occ_w2".into(),
                ttl_ms: Some(60_000),
                target_node_already_online: false,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
            1_300,
        )?;
        let woken = catalog::arbitrate_node_online_waits_tx(tx, "node-offline", 1_400)?;
        assert_eq!(woken.len(), 1);
        assert_eq!(woken[0].state, WaitState::WakingEvent);
        assert_eq!(catalog::count_held_wait_quota(tx)?, 2);
        Ok(())
    })
    .unwrap();

    // Pause in ONE TX: bumps bot_epoch 1 -> 2, cancels BOTH active & waking waits, emits abort
    // outbox rows for EVERY active Bot conv (`cc_idle` AND `cc_run`), excluding `cc_rel`!
    let pause = meta
        .tx(|tx| catalog::pause_bot_tx(tx, "bot_1", 2_000))
        .unwrap()
        .unwrap();
    assert!(!pause.already_paused);
    assert_eq!(pause.bot_epoch, 2);
    assert_eq!(pause.cancelled_waits, 2);
    assert_eq!(pause.enqueued_cloud_aborts, vec!["cc_idle", "cc_run"]);
    assert_eq!(meta.read(catalog::count_held_wait_quota).unwrap(), 0);
    assert_eq!(
        meta.read(catalog::list_all_bot_min_epochs).unwrap().get("bot_1"),
        Some(&2)
    );

    // Pause drain status before any ACK: pause_committed = true, cascade_drained = false, offline named.
    let status0 = meta
        .read(|r| catalog::compute_bot_pause_drain_status(r, "bot_1", &["node-online"]))
        .unwrap()
        .unwrap();
    assert!(status0.pause_committed);
    assert!(!status0.cloud_drained);
    assert_eq!(status0.pending_cloud_conv_ids, vec!["cc_idle", "cc_run"]);
    assert!(!status0.connected_nodes_drained);
    assert_eq!(status0.pending_connected_nodes, vec!["node-online"]);
    assert_eq!(status0.offline_nodes.len(), 1);
    assert_eq!(status0.offline_nodes[0].node_id, "node-offline");
    assert_eq!(status0.offline_nodes[0].name, "MacBook Offline");
    assert!(!status0.cascade_drained);

    // Resume MUST be refused while ANY cloud abort is pending!
    let res_blocked1 = meta.tx(|tx| catalog::resume_bot_tx(tx, "bot_1", 2_100)).unwrap();
    assert_eq!(
        res_blocked1,
        ResumeBotOutcome::BlockedByPendingCloudAborts {
            bot_id: "bot_1".into(),
            bot_epoch: 2,
            pending_conv_ids: vec!["cc_idle".into(), "cc_run".into()],
        }
    );

    // ACK only `cc_run` -> STILL refused because idle active conv `cc_idle` hasn't ACKed!
    assert!(meta.tx(|tx| catalog::ack_cloud_abort_tx(tx, "cc_run", 2, 2_200)).unwrap());
    let res_blocked2 = meta.tx(|tx| catalog::resume_bot_tx(tx, "bot_1", 2_250)).unwrap();
    assert_eq!(
        res_blocked2,
        ResumeBotOutcome::BlockedByPendingCloudAborts {
            bot_id: "bot_1".into(),
            bot_epoch: 2,
            pending_conv_ids: vec!["cc_idle".into()],
        }
    );

    // ACK `cc_idle` -> cloud_drained = true, STILL not cascade_drained until connected node ACKs!
    assert!(meta.tx(|tx| catalog::ack_cloud_abort_tx(tx, "cc_idle", 2, 2_300)).unwrap());
    assert!(meta.read(|r| catalog::is_bot_cloud_drained(r, "bot_1", 2)).unwrap());
    let status1 = meta
        .read(|r| catalog::compute_bot_pause_drain_status(r, "bot_1", &["node-online"]))
        .unwrap()
        .unwrap();
    assert!(status1.cloud_drained);
    assert!(!status1.connected_nodes_drained);
    assert!(!status1.cascade_drained);

    // Connected node ACKs epoch 2 (and stale out-of-order ACK epoch 1 never regresses!)
    assert_eq!(
        meta.tx(|tx| catalog::record_node_bot_epoch_ack_tx(tx, "node-online", "bot_1", 2, 2_400))
            .unwrap(),
        2
    );
    assert_eq!(
        meta.tx(|tx| catalog::record_node_bot_epoch_ack_tx(tx, "node-online", "bot_1", 1, 2_450))
            .unwrap(),
        2
    );
    let status2 = meta
        .read(|r| catalog::compute_bot_pause_drain_status(r, "bot_1", &["node-online"]))
        .unwrap()
        .unwrap();
    assert!(status2.cloud_drained);
    assert!(status2.connected_nodes_drained);
    assert!(status2.cascade_drained, "cascade_drained succeeds while offline node is named");
    assert_eq!(status2.offline_nodes[0].name, "MacBook Offline");

    // Resume succeeds NON-BLOCKING on offline node, clears paused, keeps bot_epoch = 2 UNCHANGED!
    let resumed = meta.tx(|tx| catalog::resume_bot_tx(tx, "bot_1", 2_500)).unwrap();
    assert_eq!(
        resumed,
        ResumeBotOutcome::Resumed {
            bot_id: "bot_1".into(),
            bot_epoch: 2,
            rearmed_question_ids: vec![],
        }
    );
    let bot_after = meta.read(|r| catalog::get_bot_by_id(r, "bot_1")).unwrap().unwrap();
    assert!(!bot_after.paused);
    assert_eq!(bot_after.bot_epoch, 2);

    // Subsequent Pause bumps epoch 2 -> 3; idempotent retry keeps epoch 3!
    let p2 = meta.tx(|tx| catalog::pause_bot_tx(tx, "bot_1", 3_000)).unwrap().unwrap();
    assert_eq!(p2.bot_epoch, 3);
    assert!(!p2.already_paused);
    let p2_retry = meta.tx(|tx| catalog::pause_bot_tx(tx, "bot_1", 3_100)).unwrap().unwrap();
    assert_eq!(p2_retry.bot_epoch, 3);
    assert!(p2_retry.already_paused);
    assert!(
        meta.read(|r| catalog::list_bot_node_epoch_acks(r, "bot_1")).unwrap().len() == 1
    );
}

// ============================================================================
// 2b. P1 #5 Regression: Bot Activation Serialization Against Pause & Delete
// ============================================================================

#[test]
fn bot_activation_serialized_against_pause_resume_and_delete() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();

    // Case 1: Create+init at epoch 1 -> Pause (epoch 2) -> Resume (epoch 2) -> late activate MUST NOT succeed!
    meta.tx(|tx| {
        catalog::insert_bot(tx, &make_bot("bot_race", "racer", 1_000))?;
        catalog::create_cloud_conversation(
            tx,
            &make_conv_params(
                "cc_init_pre_pause",
                "s_init_pre_pause",
                CloudOwnerKind::BotPersistent,
                Some("bot_race"),
                90_000,
            ),
            1_000,
        )?;
        Ok(())
    })
    .unwrap();

    // Pause folds `cc_init_pre_pause` into `deleting` atomically inside `pause_bot_tx`!
    let pause = meta
        .tx(|tx| catalog::pause_bot_tx(tx, "bot_race", 2_000))
        .unwrap()
        .unwrap();
    assert_eq!(pause.bot_epoch, 2);
    assert_eq!(pause.folded_initializing_convs, vec!["cc_init_pre_pause"]);
    assert!(pause.enqueued_cloud_aborts.is_empty());

    let folded = meta
        .read(|r| catalog::get_cloud_conversation(r, "cc_init_pre_pause"))
        .unwrap()
        .unwrap();
    assert_eq!(folded.lifecycle_state, CloudLifecycleState::Deleting);
    assert!(folded.init_deadline_ms.is_none());
    assert!(meta.read(|r| catalog::get_deleted_cloud_conversation(r, "cc_init_pre_pause")).unwrap().is_some());
    assert!(meta.read(|r| catalog::get_pending_cloud_purge(r, "cc_init_pre_pause")).unwrap().is_some());
    assert!(meta.read(|r| catalog::is_cloud_session_withdrawn(r, "s_init_pre_pause")).unwrap());

    // Even after Resume succeeds, late activation of `cc_init_pre_pause` is STILL rejected!
    assert_eq!(
        meta.tx(|tx| catalog::resume_bot_tx(tx, "bot_race", 2_500)).unwrap(),
        ResumeBotOutcome::Resumed {
            bot_id: "bot_race".into(),
            bot_epoch: 2,
            rearmed_question_ids: vec![],
        }
    );
    let late_act = meta
        .tx(|tx| {
            Ok(catalog::activate_cloud_conversation_tx(
                tx,
                &cfg,
                "u1",
                "cc_init_pre_pause",
                "nonce_cc_init_pre_pause",
                3_000,
            )?)
        })
        .unwrap();
    assert_eq!(
        late_act,
        ActivateCloudConversationOutcome::RejectedAndPurgeQueued {
            conversation_id: "cc_init_pre_pause".into(),
            init_nonce: "nonce_cc_init_pre_pause".into(),
            frozen: false,
        }
    );

    // Case 2: Initializing conv created while Bot is paused -> `activate_cloud_conversation_tx`
    // checks `bots.paused == 1` BEFORE promoting, folds to `deleting`, returns `frozen: true`!
    meta.tx(|tx| {
        catalog::pause_bot_tx(tx, "bot_race", 4_000)?;
        catalog::create_cloud_conversation(
            tx,
            &make_conv_params(
                "cc_init_while_paused",
                "s_init_while_paused",
                CloudOwnerKind::BotAutomated,
                Some("bot_race"),
                90_000,
            ),
            4_100,
        )?;
        Ok(())
    })
    .unwrap();
    let act_paused = meta
        .tx(|tx| {
            Ok(catalog::activate_cloud_conversation_tx(
                tx,
                &cfg,
                "u1",
                "cc_init_while_paused",
                "nonce_cc_init_while_paused",
                4_200,
            )?)
        })
        .unwrap();
    assert_eq!(
        act_paused,
        ActivateCloudConversationOutcome::RejectedAndPurgeQueued {
            conversation_id: "cc_init_while_paused".into(),
            init_nonce: "nonce_cc_init_while_paused".into(),
            frozen: true,
        }
    );
    assert_eq!(
        meta.read(|r| catalog::get_cloud_conversation(r, "cc_init_while_paused"))
            .unwrap()
            .unwrap()
            .lifecycle_state,
        CloudLifecycleState::Deleting
    );

    // Case 3: Bot deleted before activation -> `activate_cloud_conversation_tx` folds to `deleting` with `frozen: true`!
    meta.tx(|tx| {
        catalog::insert_bot(tx, &make_bot("bot_gone", "gone", 5_000))?;
        catalog::create_cloud_conversation(
            tx,
            &make_conv_params(
                "cc_init_bot_gone",
                "s_init_bot_gone",
                CloudOwnerKind::BotPersistent,
                Some("bot_gone"),
                90_000,
            ),
            5_100,
        )?;
        catalog::delete_bot_cascade(tx, "bot_gone", 5_200)?;
        Ok(())
    })
    .unwrap();
    let act_deleted_bot = meta
        .tx(|tx| {
            Ok(catalog::activate_cloud_conversation_tx(
                tx,
                &cfg,
                "u1",
                "cc_init_bot_gone",
                "nonce_cc_init_bot_gone",
                5_300,
            )?)
        })
        .unwrap();
    assert_eq!(
        act_deleted_bot,
        ActivateCloudConversationOutcome::RejectedAndPurgeQueued {
            conversation_id: "cc_init_bot_gone".into(),
            init_nonce: "nonce_cc_init_bot_gone".into(),
            frozen: true,
        }
    );
}

// ============================================================================
// 2c. P1 #2 Regression: Atomic `PikaBeginSeal` / `PikaBeginRelease` Barrier
// ============================================================================

#[test]
fn atomic_seal_and_release_barrier_blocks_sync_and_async_waits_and_rolls_back_cleanly() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();

    meta.tx(|tx| {
        catalog::insert_bot(tx, &make_bot("bot_bar", "bar-bot", 1_000))?;
        for (id, sid, kind, bot_id) in [
            ("cc_seal_bar", "s_seal_bar", CloudOwnerKind::Human, None),
            ("cc_persist_bar", "s_persist_bar", CloudOwnerKind::BotPersistent, Some("bot_bar")),
            ("cc_rel_bar", "s_rel_bar", CloudOwnerKind::BotAutomated, Some("bot_bar")),
        ] {
            catalog::create_cloud_conversation(
                tx,
                &make_conv_params(id, sid, kind, bot_id, 50_000),
                1_000,
            )?;
            catalog::activate_cloud_conversation_tx(tx, &cfg, "u1", id, &format!("nonce_{id}"), 1_100)?;
        }
        // Register an active Wait on `cc_seal_bar`.
        catalog::register_wait_tx(
            tx,
            &RegisterWaitParams {
                wait_id: "w_active_bar".into(),
                kind: WaitKind::Timer,
                conversation_id: "cc_seal_bar".into(),
                bot_id: None,
                target_node_id: None,
                occurrence_id: "occ_bar_1".into(),
                ttl_ms: Some(10_000),
                target_node_already_online: false,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
            1_200,
        )?;
        Ok(())
    })
    .unwrap();

    // 0. Non-`bot_automated` (`Human` and `BotPersistent`) MUST be refused BEFORE barrier acquisition
    //    AND at commit with `NotIsolatedBotAutomated`!
    for (id, expected_kind) in [
        ("cc_seal_bar", CloudOwnerKind::Human),
        ("cc_persist_bar", CloudOwnerKind::BotPersistent),
    ] {
        assert_eq!(
            meta.tx(|tx| catalog::begin_cloud_conv_seal_or_release_tx(tx, id, "release", 15_100))
                .unwrap(),
            BeginSealOrReleaseOutcome::NotIsolatedBotAutomated(expected_kind)
        );
        assert!(!meta.read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, id)).unwrap());
        assert_eq!(
            meta.tx(|tx| catalog::release_cloud_conversation_tx(tx, id, None, 1_250))
                .unwrap(),
            ReleaseCloudConversationOutcome::NotIsolatedBotAutomated(expected_kind)
        );
        assert_eq!(
            meta.read(|r| catalog::get_cloud_conversation(r, id))
                .unwrap()
                .unwrap()
                .lifecycle_state,
            CloudLifecycleState::Active
        );
    }

    // 1. Barrier acquisition MUST fail with ActiveWaitsBlocking while Wait is active OR waking!
    assert_eq!(
        meta.tx(|tx| catalog::begin_cloud_conv_seal_or_release_tx(tx, "cc_seal_bar", "seal", 15_100))
            .unwrap(),
        BeginSealOrReleaseOutcome::ActiveWaitsBlocking
    );
    assert!(!meta.read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, "cc_seal_bar")).unwrap());

    // Transition Wait to `waking_deadline` -> STILL blocks barrier!
    meta.tx(|tx| catalog::arbitrate_due_wait_deadlines_tx(tx, 15_000, 10))
        .unwrap();
    assert_eq!(
        meta.tx(|tx| catalog::begin_cloud_conv_seal_or_release_tx(tx, "cc_seal_bar", "seal", 15_100))
            .unwrap(),
        BeginSealOrReleaseOutcome::ActiveWaitsBlocking
    );

    // Settle Wait -> NOW barrier acquires cleanly!
    meta.tx(|tx| catalog::settle_wait_tx(tx, "w_active_bar", WaitSettleOutcome::Delivered, 15_100))
        .unwrap();
    assert!(matches!(
        meta.tx(|tx| catalog::begin_cloud_conv_seal_or_release_tx(tx, "cc_seal_bar", "seal", 15_100))
            .unwrap(),
        BeginSealOrReleaseOutcome::Acquired { .. }
    ));
    assert!(meta.read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, "cc_seal_bar")).unwrap());

    // 2. While barrier is set, BOTH sync `already_online` AND async `register_wait_tx` are rejected
    //    with `RegisterWaitOutcome::ConversationSealed` (WaitLifecycle.tla `~convSealed`)!
    for (wid, occ, online) in [
        ("w_sync_blocked", "occ_sb", true),
        ("w_async_blocked", "occ_ab", false),
    ] {
        assert_eq!(
            meta.tx(|tx| {
                catalog::register_wait_tx(
                    tx,
                    &RegisterWaitParams {
                        wait_id: wid.into(),
                        kind: WaitKind::NodeOnline,
                        conversation_id: "cc_seal_bar".into(),
                        bot_id: None,
                        target_node_id: Some("node-1".into()),
                        occurrence_id: occ.into(),
                        ttl_ms: Some(10_000),
                        target_node_already_online: online,
                        trigger_kind: None,
                        target_doc_id: None,
                        target_room: None,
                        bot_epoch: None,
                    },
                    15_200,
                )
            })
            .unwrap(),
            RegisterWaitOutcome::ConversationSealed
        );
    }
    assert_eq!(meta.read(catalog::count_held_wait_quota).unwrap(), 0);

    // 3. Clearing barrier on rollback unlocks Wait registration again!
    meta.tx(|tx| catalog::clear_cloud_conv_sealing_barrier_tx(tx, "cc_seal_bar"))
        .unwrap();
    assert!(!meta.read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, "cc_seal_bar")).unwrap());
    assert!(matches!(
        meta.tx(|tx| {
            catalog::register_wait_tx(
                tx,
                &RegisterWaitParams {
                    wait_id: "w_after_rollback".into(),
                    kind: WaitKind::NodeOnline,
                    conversation_id: "cc_seal_bar".into(),
                    bot_id: None,
                    target_node_id: Some("node-1".into()),
                    occurrence_id: "occ_rb".into(),
                    ttl_ms: Some(10_000),
                    target_node_already_online: true,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                15_300,
            )
        })
        .unwrap(),
        RegisterWaitOutcome::AlreadyOnline(_)
    ));

    // 4. Re-acquiring barrier and committing `seal_cloud_conversation` clears the barrier automatically!
    assert!(matches!(
        meta.tx(|tx| catalog::begin_cloud_conv_seal_or_release_tx(tx, "cc_seal_bar", "seal", 15_100))
            .unwrap(),
        BeginSealOrReleaseOutcome::Acquired { .. }
    ));
    assert!(matches!(
        meta.tx(|tx| {
            catalog::seal_cloud_conversation(
                tx,
                "cc_seal_bar",
                &CloudSealManifest {
                    sealed_entry_id: 1,
                    sealed_entry_count: 1,
                    sealed_inbox_count: 0,
                    sealed_sha256: "sha".into(),
                },
                15_400,
            )
        })
        .unwrap(),
        SealCloudConversationOutcome::Sealed(_)
    ));
    assert!(!meta.read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, "cc_seal_bar")).unwrap());
    assert!(matches!(
        meta.tx(|tx| catalog::begin_cloud_conv_seal_or_release_tx(tx, "cc_seal_bar", "seal", 15_100))
            .unwrap(),
        BeginSealOrReleaseOutcome::AlreadySealed(_)
    ));
    assert_eq!(
        meta.tx(|tx| catalog::begin_cloud_conv_seal_or_release_tx(tx, "cc_seal_bar", "release", 15_100))
            .unwrap(),
        BeginSealOrReleaseOutcome::InvalidLifecycle(CloudLifecycleState::Sealed)
    );

    // 5. Release barrier acquired -> blocks waits -> committing `release_cloud_conversation_tx` clears barrier!
    assert!(matches!(
        meta.tx(|tx| catalog::begin_cloud_conv_seal_or_release_tx(tx, "cc_rel_bar", "release", 15_100))
            .unwrap(),
        BeginSealOrReleaseOutcome::Acquired { .. }
    ));
    assert_eq!(
        meta.tx(|tx| {
            catalog::register_wait_tx(
                tx,
                &RegisterWaitParams {
                    wait_id: "w_rel_blocked".into(),
                    kind: WaitKind::Timer,
                    conversation_id: "cc_rel_bar".into(),
                    bot_id: None,
                    target_node_id: None,
                    occurrence_id: "occ_rel_blocked".into(),
                    ttl_ms: Some(10_000),
                    target_node_already_online: false,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                15_500,
            )
        })
        .unwrap(),
        RegisterWaitOutcome::ConversationSealed
    );
    assert!(matches!(
        meta.tx(|tx| catalog::release_cloud_conversation_tx(tx, "cc_rel_bar", None, 15_600))
            .unwrap(),
        ReleaseCloudConversationOutcome::Released(_)
    ));
    assert!(!meta.read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, "cc_rel_bar")).unwrap());
    assert!(matches!(
        meta.tx(|tx| catalog::begin_cloud_conv_seal_or_release_tx(tx, "cc_rel_bar", "release", 15_100))
            .unwrap(),
        BeginSealOrReleaseOutcome::AlreadyReleased(_)
    ));
}

// ============================================================================
// 3. WaitLifecycle.tla DB Invariants
// ============================================================================

#[test]
fn wait_lifecycle_tla_invariants() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();

    meta.tx(|tx| {
        catalog::insert_bot(tx, &make_bot("bot_w", "watcher", 1_000))?;
        for (id, sid, kind, bot) in [
            ("cc_h", "s_h", CloudOwnerKind::Human, None),
            ("cc_b", "s_b", CloudOwnerKind::BotPersistent, Some("bot_w")),
        ] {
            catalog::create_cloud_conversation(
                tx,
                &make_conv_params(id, sid, kind, bot, 50_000),
                1_000,
            )?;
            catalog::activate_cloud_conversation_tx(tx, &cfg, "u1", id, &format!("nonce_{id}"), 1_100)?;
        }
        Ok(())
    })
    .unwrap();

    // 1. Synchronous `already_online` fast path consumes 0 quota and settles immediately!
    let sync_out = meta
        .tx(|tx| {
            catalog::register_wait_tx(
                tx,
                &RegisterWaitParams {
                    wait_id: "w_sync".into(),
                    kind: WaitKind::NodeOnline,
                    conversation_id: "cc_h".into(),
                    bot_id: None,
                    target_node_id: Some("node-up".into()),
                    occurrence_id: "occ_sync".into(),
                    ttl_ms: None,
                    target_node_already_online: true,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                2_000,
            )
        })
        .unwrap();
    let RegisterWaitOutcome::AlreadyOnline(sync_row) = sync_out else {
        panic!("expected AlreadyOnline, got {sync_out:?}");
    };
    assert_eq!(sync_row.state, WaitState::SettledEvent);
    assert_eq!(sync_row.winner, Some(WaitWinner::WaitEvent));
    assert_eq!(sync_row.producer, WAIT_PRODUCER);
    assert!(!sync_row.quota_held);
    assert_eq!(meta.read(catalog::count_held_wait_quota).unwrap(), 0);

    // 2. Tenant-wide 32/33 quota bound across BOTH Human & Bot conversations!
    meta.tx(|tx| {
        for i in 0..MAX_TENANT_WAITS {
            let conv = if i % 2 == 0 { "cc_h" } else { "cc_b" };
            let out = catalog::register_wait_tx(
                tx,
                &RegisterWaitParams {
                    wait_id: format!("w_{i:02}"),
                    kind: WaitKind::Timer,
                    conversation_id: conv.into(),
                    bot_id: None,
                    target_node_id: None,
                    occurrence_id: format!("occ_{i:02}"),
                    ttl_ms: Some(10_000),
                    target_node_already_online: false,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                2_000,
            )?;
            assert!(matches!(out, RegisterWaitOutcome::Registered(_)));
        }
        Ok(())
    })
    .unwrap();
    assert_eq!(meta.read(catalog::count_held_wait_quota).unwrap(), 32);

    // 33rd async wait hits QuotaExceeded!
    let over = meta
        .tx(|tx| {
            catalog::register_wait_tx(
                tx,
                &RegisterWaitParams {
                    wait_id: "w_33".into(),
                    kind: WaitKind::Timer,
                    conversation_id: "cc_h".into(),
                    bot_id: None,
                    target_node_id: None,
                    occurrence_id: "occ_33".into(),
                    ttl_ms: Some(10_000),
                    target_node_already_online: false,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                2_000,
            )
        })
        .unwrap();
    assert_eq!(
        over,
        RegisterWaitOutcome::QuotaExceeded {
            held: 32,
            limit: 32
        }
    );

    // Sync `already_online` STILL works at 32/32 because it holds 0 quota!
    let sync_at_cap = meta
        .tx(|tx| {
            catalog::register_wait_tx(
                tx,
                &RegisterWaitParams {
                    wait_id: "w_sync_cap".into(),
                    kind: WaitKind::NodeOnline,
                    conversation_id: "cc_h".into(),
                    bot_id: None,
                    target_node_id: Some("node-up".into()),
                    occurrence_id: "occ_sync_cap".into(),
                    ttl_ms: None,
                    target_node_already_online: true,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                2_000,
            )
        })
        .unwrap();
    assert!(matches!(sync_at_cap, RegisterWaitOutcome::AlreadyOnline(_)));

    // 3. `seal_cloud_conversation` MUST be refused while ANY Wait is active OR waking!
    let manifest = CloudSealManifest {
        sealed_entry_id: 1,
        sealed_entry_count: 1,
        sealed_inbox_count: 0,
        sealed_sha256: "abc".into(),
    };
    assert_eq!(
        meta.tx(|tx| catalog::seal_cloud_conversation(tx, "cc_h", &manifest, 2_100))
            .unwrap(),
        SealCloudConversationOutcome::ActiveWaitsBlockingSeal
    );

    // Free all 32 slots cleanly (testing cancel in active AND duplicate cancel releasing strictly once!).
    meta.tx(|tx| {
        for i in 0..MAX_TENANT_WAITS {
            assert!(catalog::cancel_wait_tx(tx, &format!("w_{i:02}"), 2_200)?);
            // Second cancel MUST be a no-op (no double quota release!).
            assert!(!catalog::cancel_wait_tx(tx, &format!("w_{i:02}"), 2_201)?);
        }
        Ok(())
    })
    .unwrap();
    assert_eq!(meta.read(catalog::count_held_wait_quota).unwrap(), 0);

    // 4. Deadline priority over late `node_online` (`now_ms >= deadline_ms` -> `waking_deadline`!).
    meta.tx(|tx| {
        catalog::register_wait_tx(
            tx,
            &RegisterWaitParams {
                wait_id: "w_late".into(),
                kind: WaitKind::NodeOnline,
                conversation_id: "cc_h".into(),
                bot_id: None,
                target_node_id: Some("node-x".into()),
                occurrence_id: "occ_late".into(),
                ttl_ms: Some(5_000), // deadline_ms = 8_000
                target_node_already_online: false,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
            3_000,
        )?;
        catalog::register_wait_tx(
            tx,
            &RegisterWaitParams {
                wait_id: "w_ontime".into(),
                kind: WaitKind::NodeOnline,
                conversation_id: "cc_h".into(),
                bot_id: None,
                target_node_id: Some("node-x".into()),
                occurrence_id: "occ_ontime".into(),
                ttl_ms: Some(5_001), // deadline_ms = 8_001
                target_node_already_online: false,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
            3_000,
        )?;
        Ok(())
    })
    .unwrap();

    // `node-x` comes online at EXACT `now_ms = 8_000`:
    // - `w_late` (deadline = 8_000): `now_ms >= deadline_ms` -> DEADLINE WINS!
    // - `w_ontime` (deadline = 8_001): `now_ms < deadline_ms` -> EVENT WINS!
    let arb = meta
        .tx(|tx| catalog::arbitrate_node_online_waits_tx(tx, "node-x", 8_000))
        .unwrap();
    assert_eq!(arb.len(), 2);
    let late = arb.iter().find(|w| w.wait_id == "w_late").unwrap();
    assert_eq!(late.state, WaitState::WakingDeadline);
    assert_eq!(late.winner, Some(WaitWinner::WaitDeadline));
    assert_eq!(late.outbox_body.as_deref(), Some(WAIT_TIMEOUT_BODY));
    assert!(late.quota_held);

    let ontime = arb.iter().find(|w| w.wait_id == "w_ontime").unwrap();
    assert_eq!(ontime.state, WaitState::WakingEvent);
    assert_eq!(ontime.winner, Some(WaitWinner::WaitEvent));
    assert_eq!(ontime.outbox_body.as_deref(), Some(WAIT_ONLINE_BODY));
    assert!(ontime.quota_held);

    // Seal STILL blocked while waits are in `waking_*`!
    assert_eq!(
        meta.tx(|tx| catalog::seal_cloud_conversation(tx, "cc_h", &manifest, 8_100))
            .unwrap(),
        SealCloudConversationOutcome::ActiveWaitsBlockingSeal
    );

    // Settle `w_late` (`Delivered` -> `SettledDeadline`), cancel `w_ontime` from `waking_event`!
    assert!(
        meta.tx(|tx| catalog::settle_wait_tx(tx, "w_late", WaitSettleOutcome::Delivered, 8_200))
            .unwrap()
    );
    assert!(
        !meta
            .tx(|tx| catalog::settle_wait_tx(tx, "w_late", WaitSettleOutcome::Delivered, 8_201))
            .unwrap()
    );
    assert_eq!(
        meta.read(|r| catalog::get_wait(r, "w_late")).unwrap().unwrap().state,
        WaitState::SettledDeadline
    );
    assert_eq!(meta.read(catalog::count_held_wait_quota).unwrap(), 1);
    assert!(meta.tx(|tx| catalog::cancel_wait_tx(tx, "w_ontime", 8_300)).unwrap());
    assert_eq!(meta.read(catalog::count_held_wait_quota).unwrap(), 0);

    // Now seal succeeds cleanly, and subsequent Wait registration is refused!
    assert!(matches!(
        meta.tx(|tx| catalog::seal_cloud_conversation(tx, "cc_h", &manifest, 8_400))
            .unwrap(),
        SealCloudConversationOutcome::Sealed(_)
    ));
    assert_eq!(
        meta.tx(|tx| {
            catalog::register_wait_tx(
                tx,
                &RegisterWaitParams {
                    wait_id: "w_after_seal".into(),
                    kind: WaitKind::Timer,
                    conversation_id: "cc_h".into(),
                    bot_id: None,
                    target_node_id: None,
                    occurrence_id: "occ_after_seal".into(),
                    ttl_ms: Some(5_000),
                    target_node_already_online: false,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                8_500,
            )
        })
        .unwrap(),
        RegisterWaitOutcome::ConversationNotActive(Some(CloudLifecycleState::Sealed))
    );

    // 5. Timer Wait deadline arbitration + DeadLetter settlement + TTL bounds + paused Bot rejection!
    meta.tx(|tx| {
        assert_eq!(
            catalog::register_wait_tx(
                tx,
                &RegisterWaitParams {
                    wait_id: "w_bad_ttl".into(),
                    kind: WaitKind::Timer,
                    conversation_id: "cc_b".into(),
                    bot_id: None,
                    target_node_id: None,
                    occurrence_id: "occ_bad_ttl".into(),
                    ttl_ms: Some(MAX_WAIT_TTL_MS + 1),
                    target_node_already_online: false,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                9_000,
            )?,
            RegisterWaitOutcome::InvalidParams("invalid_ttl_ms")
        );
        assert!(matches!(
            catalog::register_wait_tx(
                tx,
                &RegisterWaitParams {
                    wait_id: "w_timer".into(),
                    kind: WaitKind::Timer,
                    conversation_id: "cc_b".into(),
                    bot_id: None,
                    target_node_id: None,
                    occurrence_id: "occ_timer".into(),
                    ttl_ms: Some(1_000), // deadline_ms = 10_000
                    target_node_already_online: false,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                9_000,
            )?,
            RegisterWaitOutcome::Registered(_)
        ));
        assert!(catalog::arbitrate_due_wait_deadlines_tx(tx, 9_999, 10)?.is_empty());
        let due = catalog::arbitrate_due_wait_deadlines_tx(tx, 10_000, 10)?;
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].state, WaitState::WakingDeadline);
        assert_eq!(due[0].outbox_body.as_deref(), Some(WAIT_TIMEOUT_BODY));
        assert!(catalog::settle_wait_tx(tx, "w_timer", WaitSettleOutcome::DeadLetter, 10_100)?);
        assert_eq!(catalog::count_held_wait_quota(tx)?, 0);

        // Paused Bot refuses new Wait registration!
        catalog::pause_bot_tx(tx, "bot_w", 10_200)?;
        assert_eq!(
            catalog::register_wait_tx(
                tx,
                &RegisterWaitParams {
                    wait_id: "w_paused".into(),
                    kind: WaitKind::Timer,
                    conversation_id: "cc_b".into(),
                    bot_id: None,
                    target_node_id: None,
                    occurrence_id: "occ_paused".into(),
                    ttl_ms: Some(1_000),
                    target_node_already_online: false,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                10_300,
            )?,
            RegisterWaitOutcome::BotPaused
        );
        Ok(())
    })
    .unwrap();
}

// ============================================================================
// 4. Schedules, Append-Only Budget Ledger, Revoked Tokens, & Attention Monotonicity
// ============================================================================

#[test]
fn schedule_claims_budget_ledger_revoked_tokens_and_monotone_attention() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();

    meta.tx(|tx| {
        // SOUL.md 8_192 vs 8_193 byte boundary check
        let mut too_big = make_bot("bot_big", "big", 1_000);
        too_big.soul_md = "x".repeat(MAX_BOT_SOUL_BYTES + 1);
        assert!(catalog::insert_bot(tx, &too_big).is_err());

        let mut bot = make_bot("bot_s", "sched", 1_000);
        bot.soul_md = "x".repeat(MAX_BOT_SOUL_BYTES);
        bot.budget_cap_usd_micros = Some(1_000);
        bot.budget_cap_tokens = Some(500);
        bot.block_unpriced_models = true;
        catalog::insert_bot(tx, &bot)?;

        // Automation 1: `skip` overlap policy
        catalog::insert_bot_automation(
            tx,
            &BotAutomationV2Row {
                id: "auto_skip".into(),
                bot_id: "bot_s".into(),
                name: "Skip".into(),
                prompt: "Check".into(),
                trigger_kind: "interval".into(),
                schedule_spec: "5m".into(),
                timezone: "UTC".into(),
                project_id: None,
                conversation_mode: "persistent".into(),
                overlap_policy: "skip".into(),
                max_turns: 10,
                enabled: true,
                revoked: false,
                missed_run_grace_min: 60,
                schedule_rev: 1,
                next_run_at: Some(2_000),
                last_conv_id: None,
                last_status: None,
                created_at: 1_000,
                updated_at: 1_000,
            },
        )?;

        // Automation 2: `once` trigger (sets enabled=0, revoked=0 on claim -> dispatch still allowed!)
        catalog::insert_bot_automation(
            tx,
            &BotAutomationV2Row {
                id: "auto_once".into(),
                bot_id: "bot_s".into(),
                name: "Once".into(),
                prompt: "Run once".into(),
                trigger_kind: "once".into(),
                schedule_spec: "2026-12-29T01:00:00Z".into(),
                timezone: "UTC".into(),
                project_id: None,
                conversation_mode: "fresh".into(),
                overlap_policy: "skip".into(),
                max_turns: 10,
                enabled: true,
                revoked: false,
                missed_run_grace_min: 60,
                schedule_rev: 1,
                next_run_at: Some(2_000),
                last_conv_id: None,
                last_status: None,
                created_at: 1_000,
                updated_at: 1_000,
            },
        )?;

        // Automation 3: `queue_one` overlap policy
        catalog::insert_bot_automation(
            tx,
            &BotAutomationV2Row {
                id: "auto_q1".into(),
                bot_id: "bot_s".into(),
                name: "QueueOne".into(),
                prompt: "Queue".into(),
                trigger_kind: "interval".into(),
                schedule_spec: "5m".into(),
                timezone: "UTC".into(),
                project_id: None,
                conversation_mode: "persistent".into(),
                overlap_policy: "queue_one".into(),
                max_turns: 10,
                enabled: true,
                revoked: false,
                missed_run_grace_min: 60,
                schedule_rev: 1,
                next_run_at: Some(2_000),
                last_conv_id: None,
                last_status: None,
                created_at: 1_000,
                updated_at: 1_000,
            },
        )?;
        Ok(())
    })
    .unwrap();

    // Claim slot 1 on `auto_skip`, then slot 2 while slot 1 is still active -> SkippedOverlap advancing cursor!
    let c1 = meta
        .tx(|tx| {
            catalog::claim_due_schedule_slot_tx(
                tx,
                &ClaimScheduleSlotParams {
                    automation_id: "auto_skip".into(),
                    bot_id: "bot_s".into(),
                    utc_slot_ms: 2_000,
                    next_run_at: Some(3_000),
                    conv_id: "cc_sched_1".into(),
                    occurrence_id: "occ_s1".into(),
                    admission_id: "adm_s1".into(),
                    frozen_envelope_json: "{}".into(),
                    content_digest: "d1".into(),
                    retry_until_ms: 9_000,
                },
                2_000,
            )
        })
        .unwrap();
    assert!(matches!(c1, ClaimScheduleSlotOutcome::Claimed(_)));
    let c2_skip = meta
        .tx(|tx| {
            catalog::claim_due_schedule_slot_tx(
                tx,
                &ClaimScheduleSlotParams {
                    automation_id: "auto_skip".into(),
                    bot_id: "bot_s".into(),
                    utc_slot_ms: 3_000,
                    next_run_at: Some(4_000),
                    conv_id: "cc_sched_1".into(),
                    occurrence_id: "occ_s2".into(),
                    admission_id: "adm_s2".into(),
                    frozen_envelope_json: "{}".into(),
                    content_digest: "d2".into(),
                    retry_until_ms: 9_000,
                },
                3_000,
            )
        })
        .unwrap();
    assert_eq!(
        c2_skip,
        ClaimScheduleSlotOutcome::SkippedOverlap {
            next_run_at: Some(4_000)
        }
    );
    assert_eq!(
        meta.read(|r| catalog::get_bot_automation(r, "bot_s", "auto_skip"))
            .unwrap()
            .unwrap()
            .next_run_at,
        Some(4_000)
    );

    // `once` disables `enabled = 0` (`revoked = 0`) on claim, and STILL transitions `claimed -> dispatched`!
    let co = meta
        .tx(|tx| {
            catalog::claim_due_schedule_slot_tx(
                tx,
                &ClaimScheduleSlotParams {
                    automation_id: "auto_once".into(),
                    bot_id: "bot_s".into(),
                    utc_slot_ms: 2_000,
                    next_run_at: None,
                    conv_id: "cc_once_1".into(),
                    occurrence_id: "occ_once".into(),
                    admission_id: "adm_once".into(),
                    frozen_envelope_json: "{}".into(),
                    content_digest: "do".into(),
                    retry_until_ms: 9_000,
                },
                2_000,
            )
        })
        .unwrap();
    assert!(matches!(co, ClaimScheduleSlotOutcome::Claimed(_)));
    let auto_once = meta
        .read(|r| catalog::get_bot_automation(r, "bot_s", "auto_once"))
        .unwrap()
        .unwrap();
    assert!(!auto_once.enabled);
    assert!(!auto_once.revoked);
    let disp_once = meta
        .tx(|tx| catalog::transition_schedule_claim_to_dispatched_tx(tx, "auto_once", 1, 2_000, 2_100))
        .unwrap();
    assert!(matches!(disp_once, DispatchScheduleClaimOutcome::Dispatched(_)));
    assert!(
        meta.tx(|tx| catalog::settle_schedule_claim_tx(tx, "auto_once", 1, 2_000, "once_completed", 2_200))
            .unwrap()
    );

    // `queue_one`: dispatch slot 1, queue slot 2, saturate slot 3!
    meta.tx(|tx| {
        assert!(matches!(
            catalog::claim_due_schedule_slot_tx(
                tx,
                &ClaimScheduleSlotParams {
                    automation_id: "auto_q1".into(),
                    bot_id: "bot_s".into(),
                    utc_slot_ms: 2_000,
                    next_run_at: Some(3_000),
                    conv_id: "cc_q1".into(),
                    occurrence_id: "occ_q1".into(),
                    admission_id: "adm_q1".into(),
                    frozen_envelope_json: "{}".into(),
                    content_digest: "dq1".into(),
                    retry_until_ms: 9_000,
                },
                2_000,
            )?,
            ClaimScheduleSlotOutcome::Claimed(_)
        ));
        assert!(matches!(
            catalog::transition_schedule_claim_to_dispatched_tx(tx, "auto_q1", 1, 2_000, 2_100)?,
            DispatchScheduleClaimOutcome::Dispatched(_)
        ));
        assert!(matches!(
            catalog::claim_due_schedule_slot_tx(
                tx,
                &ClaimScheduleSlotParams {
                    automation_id: "auto_q1".into(),
                    bot_id: "bot_s".into(),
                    utc_slot_ms: 3_000,
                    next_run_at: Some(4_000),
                    conv_id: "cc_q1".into(),
                    occurrence_id: "occ_q2".into(),
                    admission_id: "adm_q2".into(),
                    frozen_envelope_json: "{}".into(),
                    content_digest: "dq2".into(),
                    retry_until_ms: 9_000,
                },
                3_000,
            )?,
            ClaimScheduleSlotOutcome::Claimed(_)
        ));
        assert_eq!(
            catalog::claim_due_schedule_slot_tx(
                tx,
                &ClaimScheduleSlotParams {
                    automation_id: "auto_q1".into(),
                    bot_id: "bot_s".into(),
                    utc_slot_ms: 4_000,
                    next_run_at: Some(5_000),
                    conv_id: "cc_q1".into(),
                    occurrence_id: "occ_q3".into(),
                    admission_id: "adm_q3".into(),
                    frozen_envelope_json: "{}".into(),
                    content_digest: "dq3".into(),
                    retry_until_ms: 9_000,
                },
                4_000,
            )?,
            ClaimScheduleSlotOutcome::QueueSaturated {
                next_run_at: Some(5_000)
            }
        );
        Ok(())
    })
    .unwrap();

    // Pause before dispatch cancels pending `claimed` slot on `transition_schedule_claim_to_dispatched_tx`!
    meta.tx(|tx| catalog::pause_bot_tx(tx, "bot_s", 4_500)).unwrap();
    let cancelled = meta
        .tx(|tx| catalog::transition_schedule_claim_to_dispatched_tx(tx, "auto_skip", 1, 2_000, 4_600))
        .unwrap();
    assert_eq!(
        cancelled,
        DispatchScheduleClaimOutcome::Cancelled {
            reason: "bot_paused"
        }
    );

    // Budget ledger: `INSERT OR IGNORE` idempotency + `spent < cap` + `block_unpriced_models`!
    meta.tx(|tx| {
        assert!(
            !catalog::check_bot_budget_allowed(tx, "bot_s", "2026-12", false)?.allowed,
            "block_unpriced_models=true must reject unpriced model"
        );
        assert!(catalog::check_bot_budget_allowed(tx, "bot_s", "2026-12", true)?.allowed);

        // First record inserts; replay returns false with zero double-counting!
        assert!(catalog::record_bot_usage_tx(
            tx,
            "cloud:cc_1:t1",
            "bot_s",
            "2026-12",
            999,
            100,
            BotUsagePricingStatus::Priced,
            "prices-v1",
            5_000,
        )?);
        assert!(!catalog::record_bot_usage_tx(
            tx,
            "cloud:cc_1:t1",
            "bot_s",
            "2026-12",
            999,
            100,
            BotUsagePricingStatus::Priced,
            "prices-v1",
            5_001,
        )?);
        let c_under = catalog::check_bot_budget_allowed(tx, "bot_s", "2026-12", true)?;
        assert!(c_under.allowed, "999 < 1000 must still be allowed");
        assert_eq!(c_under.spent_usd_micros, 999);

        // 1 more micro reaches exact cap (1000 >= 1000 -> denied!)
        assert!(catalog::record_bot_usage_tx(
            tx,
            "cloud:cc_1:t2",
            "bot_s",
            "2026-12",
            1,
            50,
            BotUsagePricingStatus::Unpriced,
            "prices-v1",
            5_002,
        )?);
        let c_at = catalog::check_bot_budget_allowed(tx, "bot_s", "2026-12", true)?;
        assert!(!c_at.allowed);
        assert_eq!(c_at.reason.as_deref(), Some("usd_budget_exceeded"));
        assert_eq!(c_at.unpriced_turns, 1);
        Ok(())
    })
    .unwrap();

    // Revoked node tokens
    meta.tx(|tx| {
        assert!(!catalog::is_node_token_revoked(tx, "tok_hash_1")?);
        catalog::insert_revoked_node_token_tx(tx, "tok_hash_1", "node-1", "tenant-1", 6_000)?;
        catalog::insert_revoked_node_token_tx(tx, "tok_hash_1", "node-1", "tenant-1", 6_100)?;
        assert!(catalog::is_node_token_revoked(tx, "tok_hash_1")?);
        assert_eq!(
            catalog::get_revoked_node_token(tx, "tok_hash_1")?.unwrap().revoked_at,
            6_000
        );
        Ok(())
    })
    .unwrap();

    // Monotone `attention_items` projection
    meta.tx(|tx| {
        let mut item = AttentionItemRow {
            item_id: "appr_1".into(),
            kind: "host_approval".into(),
            conv_id: Some("cc_1".into()),
            bot_id: Some("bot_s".into()),
            state: "open".into(),
            tool_name: Some("document_edit".into()),
            frozen_policy_target_json: Some(r#"{"docId":"d1"}"#.into()),
            target_summary: Some("Edit doc d1".into()),
            expires_at: Some(90_000),
            proj_rev: 1,
            created_at: 7_000,
            updated_at: 7_000,
            source: "conv".into(),
            title: Some("Approve document_edit".into()),
            body: None,
            metadata_json: None,
            resolution: None,
            resolved_at: None,
            node_id: None,
            doc_id: None,
            priority: "normal".into(),
            attention_seq: 0,
        };
        let r1 = catalog::upsert_attention_item_monotone_tx(tx, &item)?;
        assert_eq!(r1.outcome, AttentionUpsertOutcome::Inserted);
        assert_eq!(r1.attention_seq, 1);
        // Same rev -> ignored, attention_seq MUST NOT advance!
        let r_stale = catalog::upsert_attention_item_monotone_tx(tx, &item)?;
        assert_eq!(r_stale.outcome, AttentionUpsertOutcome::IgnoredStaleRev);
        assert_eq!(r_stale.attention_seq, 1);
        assert_eq!(catalog::get_attention_seq(tx)?, 1);
        // Advance to terminal `completed`
        item.proj_rev = 2;
        item.state = "completed".into();
        item.updated_at = 7_100;
        let r2 = catalog::upsert_attention_item_monotone_tx(tx, &item)?;
        assert_eq!(r2.outcome, AttentionUpsertOutcome::Updated);
        assert_eq!(r2.attention_seq, 2);
        // Higher rev trying to regress terminal -> `open` MUST be rejected without bumping seq!
        item.proj_rev = 3;
        item.state = "open".into();
        item.updated_at = 7_200;
        let r3 = catalog::upsert_attention_item_monotone_tx(tx, &item)?;
        assert_eq!(r3.outcome, AttentionUpsertOutcome::IgnoredTerminalRegression);
        assert_eq!(r3.attention_seq, 2);
        assert_eq!(catalog::get_attention_seq(tx)?, 2);
        assert_eq!(
            catalog::get_attention_item(tx, "appr_1")?.unwrap().state,
            "completed"
        );
        let closed = catalog::list_attention_closed_since(tx, 0, 50)?;
        assert_eq!(closed.len(), 1);
        assert_eq!(closed[0].item_id, "appr_1");
        assert_eq!(closed[0].closed_state, "completed");
        assert_eq!(closed[0].attention_seq, 2);
        Ok(())
    })
    .unwrap();
}

// ============================================================================
// 5. Release Lifecycle, Quota Isolation (128 bot_automated), Archive Retention, & TTL Expiry
// ============================================================================

#[tokio::test]
async fn release_lifecycle_preserves_r2_archive_frees_quota_and_expires_after_ttl() {
    let h = CoreHarness::new().with_uid_device("u1", "node-phys");
    let prices = empty_prices();

    // Fill `bot_automated` up to 128 active/initializing rows.
    h.meta
        .tx(|tx| {
            catalog::insert_bot(tx, &make_bot("bot_auto", "runner", 1_000))?;
            for i in 0..MAX_BOT_AUTOMATED_CONVERSATIONS {
                let id = format!("cc_ba_{i:03}");
                let sid = format!("s_ba_{i:03}");
                let out = catalog::create_cloud_conversation(
                    tx,
                    &make_conv_params(
                        &id,
                        &sid,
                        CloudOwnerKind::BotAutomated,
                        Some("bot_auto"),
                        50_000,
                    ),
                    1_000,
                )?;
                assert!(matches!(out, CreateCloudConversationOutcome::Created(_)));
            }
            // Activate `cc_ba_000` so we can ingest & release it!
            catalog::activate_cloud_conversation_tx(
                tx,
                &h.cfg,
                "u1",
                "cc_ba_000",
                "nonce_cc_ba_000",
                1_100,
            )?;
            Ok(())
        })
        .unwrap();

    // 129th `bot_automated` hits QuotaExceeded, while `human` quota is completely independent!
    h.meta
        .tx(|tx| {
            assert_eq!(
                catalog::create_cloud_conversation(
                    tx,
                    &make_conv_params(
                        "cc_ba_128",
                        "s_ba_128",
                        CloudOwnerKind::BotAutomated,
                        Some("bot_auto"),
                        50_000,
                    ),
                    1_200,
                )?,
                CreateCloudConversationOutcome::QuotaExceeded
            );
            assert!(matches!(
                catalog::create_cloud_conversation(
                    tx,
                    &make_conv_params("cc_human_ok", "s_human_ok", CloudOwnerKind::Human, None, 50_000),
                    1_200,
                )?,
                CreateCloudConversationOutcome::Created(_)
            ));
            Ok(())
        })
        .unwrap();

    // Ingest transcript archive for `cc_ba_000` (`s_ba_000`).
    let cloud_caller = IngestCaller::CloudConv(CloudIngestCaller {
        conversation_id: "cc_ba_000".into(),
        session_id: "s_ba_000".into(),
        archive_epoch: 1,
    });
    let PrepareOutcome::Prepared(prep) = prepare_batch_for_caller(
        &h.cfg,
        "u1",
        &cloud_caller,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.ids,
        Batch {
            client: None,
            streams: vec![stream_batch(
                "session:s_ba_000",
                0,
                vec![hdr_line("s_ba_000", "", None, TS0), user_msg("m1", "automated output")],
                Some(json!({"kind": "conversation"})),
            )],
        },
        None,
    )
    .await
    .unwrap() else {
        panic!("expected prepared");
    };
    commit_batch_tx_for_caller(
        &h.meta,
        &h.cfg,
        "u1",
        CLOUD_NODE_ID,
        &cloud_caller,
        1_300,
        &prices,
        &h.codec,
        &prep,
    )
    .unwrap();

    // Release MUST be refused while an active Wait exists for `cc_ba_000`!
    h.meta
        .tx(|tx| {
            catalog::register_wait_tx(
                tx,
                &RegisterWaitParams {
                    wait_id: "w_block_rel".into(),
                    kind: WaitKind::Timer,
                    conversation_id: "cc_ba_000".into(),
                    bot_id: Some("bot_auto".into()),
                    target_node_id: None,
                    occurrence_id: "occ_block_rel".into(),
                    ttl_ms: Some(60_000),
                    target_node_already_online: false,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                9_000,
            )?;
            assert_eq!(
                catalog::release_cloud_conversation_tx(tx, "cc_ba_000", None, 9_500)?,
                ReleaseCloudConversationOutcome::ActiveWaitsBlockingRelease
            );
            assert!(catalog::cancel_wait_tx(tx, "w_block_rel", 9_600)?);
            Ok(())
        })
        .unwrap();

    // Release `cc_ba_000`: transitions `active -> released`, sets 30d TTL, queues runtime DO purge
    // WITHOUT withdrawing R2 archive!
    let rel_now = 10_000i64;
    let rel = h
        .meta
        .tx(|tx| catalog::release_cloud_conversation_tx(tx, "cc_ba_000", None, rel_now))
        .unwrap();
    let ReleaseCloudConversationOutcome::Released(rel_row) = rel else {
        panic!("expected Released, got {rel:?}");
    };
    assert_eq!(rel_row.lifecycle_state, CloudLifecycleState::Released);
    assert!(rel_row.lifecycle_state.is_protected());
    assert_eq!(
        rel_row.archive_expires_at_ms,
        Some(rel_now + DEFAULT_RELEASED_ARCHIVE_RETENTION_MS)
    );
    assert!(h.meta.read(|r| catalog::get_pending_cloud_purge(r, "cc_ba_000")).unwrap().is_some());
    assert!(h.meta.read(|r| catalog::get_stream_by_key(r, "session:s_ba_000")).unwrap().is_some());
    assert!(!h.meta.read(|r| catalog::is_cloud_session_withdrawn(r, "s_ba_000")).unwrap());

    // Released conversation is protected from direct delete_session_tx AND orphan GC, and rejects new ingest!
    let del_err = h
        .meta
        .tx(|tx| Ok(delete_session_tx(tx, &h.cfg, "u1", "s_ba_000", 10_100)))
        .unwrap()
        .unwrap_err();
    assert!(matches!(
        del_err,
        CoreError::CloudSessionActive { ref conversation_id } if conversation_id == "cc_ba_000"
    ));
    assert!(
        h.meta
            .tx(|tx| Ok(delete_orphans_tx(tx, &h.cfg, "u1", &["s_ba_000"], 10_100)?))
            .unwrap()
            .is_none()
    );
    let ingest_err = commit_batch_tx_for_caller(
        &h.meta,
        &h.cfg,
        "u1",
        CLOUD_NODE_ID,
        &cloud_caller,
        10_150,
        &prices,
        &h.codec,
        &prep,
    )
    .unwrap_err();
    assert!(matches!(ingest_err, CoreError::ConversationSealed(_)));

    // Released conv is EXCLUDED from the 128-slot active quota -> 129th `bot_automated` NOW succeeds!
    let now_ok = h
        .meta
        .tx(|tx| {
            catalog::create_cloud_conversation(
                tx,
                &make_conv_params(
                    "cc_ba_128",
                    "s_ba_128",
                    CloudOwnerKind::BotAutomated,
                    Some("bot_auto"),
                    60_000,
                ),
                10_200,
            )
        })
        .unwrap();
    assert!(matches!(now_ok, CreateCloudConversationOutcome::Created(_)));

    // Complete runtime DO purge: `pending_cloud_purges` cleared while `'released'` row & R2 archive STAY INTACT!
    let begin = h
        .meta
        .tx(|tx| Ok(catalog::cloud_maintenance_begin_tx(tx, &h.cfg, "u1", 10_300, || "tok_rel".into())?))
        .unwrap();
    assert_eq!(begin.purges.len(), 1);
    h.meta
        .tx(|tx| {
            catalog::cloud_maintenance_commit_tx(
                tx,
                &[],
                &[CloudPurgeResult::Completed {
                    conversation_id: "cc_ba_000".into(),
                    claim_token: "tok_rel".into(),
                }],
                10_400,
            )
        })
        .unwrap();
    assert!(h.meta.read(|r| catalog::get_pending_cloud_purge(r, "cc_ba_000")).unwrap().is_none());
    assert_eq!(
        h.meta
            .read(|r| catalog::get_cloud_conversation(r, "cc_ba_000"))
            .unwrap()
            .unwrap()
            .lifecycle_state,
        CloudLifecycleState::Released
    );
    assert!(h.meta.read(|r| catalog::get_stream_by_key(r, "session:s_ba_000")).unwrap().is_some());

    // Before TTL: 0 expired; At TTL: archive withdrawn & expired released row cleaned up!
    let ttl_at = rel_now + DEFAULT_RELEASED_ARCHIVE_RETENTION_MS;
    let pre = h
        .meta
        .tx(|tx| Ok(catalog::expire_released_cloud_archives_tx(tx, &h.cfg, "u1", ttl_at - 1, 64)?))
        .unwrap();
    assert_eq!(pre.count, 0);
    let exp = h
        .meta
        .tx(|tx| Ok(catalog::expire_released_cloud_archives_tx(tx, &h.cfg, "u1", ttl_at, 64)?))
        .unwrap();
    assert_eq!(exp.count, 1);
    assert!(!exp.has_more);
    assert!(h.meta.read(|r| catalog::get_cloud_conversation(r, "cc_ba_000")).unwrap().is_none());
    assert!(h.meta.read(|r| catalog::get_stream_by_key(r, "session:s_ba_000")).unwrap().is_none());
    assert!(h.meta.read(|r| catalog::is_cloud_session_withdrawn(r, "s_ba_000")).unwrap());
    assert!(
        h.meta
            .read(|r| catalog::get_deleted_cloud_conversation(r, "cc_ba_000"))
            .unwrap()
            .is_some()
    );
}

// ============================================================================
// 6. Logical BM25 Memory Search (`project:<id>`, `bot:<botId>`, No-User, `< 0.11.0` Mapping)
// ============================================================================

#[test]
fn logical_bm25_memory_search_no_user_isolation_and_legacy_physical_mapping() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();
    let shared_repo = "repo:https://github.com/org/shared-monorepo";

    meta.tx(|tx| {
        catalog::create_project(
            tx,
            &ProjectRow {
                id: "proj_a".into(),
                name: Some("Project A".into()),
                collapsed: false,
                published: false,
                created_at: 100,
                updated_at: 100,
            },
        )?;
        catalog::create_project(
            tx,
            &ProjectRow {
                id: "proj_b".into(),
                name: Some("Project B".into()),
                collapsed: false,
                published: false,
                created_at: 100,
                updated_at: 100,
            },
        )?;
        // Shared repo linked to BOTH proj_a (is_legacy_default=1) and proj_b (is_legacy_default=0)!
        catalog::link_project_repo(tx, "proj_a", shared_repo, true, 100)?;
        catalog::link_project_repo(tx, "proj_b", shared_repo, false, 100)?;

        for (key, kind, label) in [
            ("user", "user", "user"),
            ("project:proj_a", "project", "Project A"),
            ("project:proj_b", "project", "Project B"),
            ("bot:bot_1", "bot", "bot_1"),
            ("room:ops", "room", "ops"),
        ] {
            tx.execute(
                "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, 100, 100)",
                sql_params!(key, kind, label),
            )?;
        }

        for (id, scope_key, cat, title, body) in [
            ("n_u", "user", "user", "User Secret", "deploytoken alpha_signal"),
            ("n_pa", "project:proj_a", "project", "Proj A", "deploytoken alpha_signal"),
            ("n_pb", "project:proj_b", "project", "Proj B", "deploytoken alpha_signal"),
            ("n_bot", "bot:bot_1", "reference", "Bot Runbook", "deploytoken alpha_signal"),
            ("n_room", "room:ops", "reference", "Room Note", "deploytoken alpha_signal"),
        ] {
            tx.execute(
                "INSERT INTO memory_notes \
                    (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, 'hook', ?5, 'agent', 1, 100, 100)",
                sql_params!(id, scope_key, cat, title, body),
            )?;
        }
        Ok(())
    })
    .unwrap();

    // Target scope parser supports all 4 canonical logical scope kinds!
    assert_eq!(resolve_target_scope("project:proj_a", None).unwrap().key, "project:proj_a");
    assert_eq!(resolve_target_scope("bot:bot_1", None).unwrap().key, "bot:bot_1");
    assert_eq!(resolve_target_scope("room:ops", None).unwrap().key, "room:ops");
    assert_eq!(resolve_target_scope("user", None).unwrap().key, "user");

    meta.read(|r| {
        // 1. Untrusted Bot query (NO-USER!): strictly `["bot:bot_1"]` -> zero user/project leaks!
        let untrusted = search_memory_notes_in_scopes(
            r,
            &[MemoryScope::bot("bot_1")],
            &MemorySearchQuery {
                q: "alpha_signal",
                ..Default::default()
            },
        )?;
        assert_eq!(
            untrusted.notes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
            vec!["n_bot"]
        );
        assert_eq!(
            untrusted.scopes.iter().map(|s| s.key.as_str()).collect::<Vec<_>>(),
            vec!["bot:bot_1"]
        );

        // 2. Scoped owner-trusted Bot query: `bot:bot_1` + `project:proj_a` -> excludes `user` & `project:proj_b`!
        let scoped = search_memory_notes_in_scopes(
            r,
            &[
                MemoryScope::bot("bot_1"),
                MemoryScope::project_id("proj_a", None),
            ],
            &MemorySearchQuery {
                q: "alpha_signal",
                ..Default::default()
            },
        )?;
        let scoped_ids: BTreeSet<&str> = scoped.notes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(scoped_ids, BTreeSet::from(["n_bot", "n_pa"]));

        // 3. Scope kind filter `scope = Some("bot")` works cleanly!
        let bot_only = search_memory_notes_in_scopes(
            r,
            &[
                MemoryScope::bot("bot_1"),
                MemoryScope::project_id("proj_a", None),
            ],
            &MemorySearchQuery {
                q: "alpha_signal",
                scope: Some("bot"),
                ..Default::default()
            },
        )?;
        assert_eq!(
            bot_only.notes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
            vec!["n_bot"]
        );

        // 4. `< 0.11.0` physical-key lookup resolves deterministically via `is_legacy_default = 1`
        //    to `project:proj_a` (NEVER `project:proj_b`!) even when repo is linked to 2 Projects!
        let (legacy_scopes, legacy_notes) =
            load_memory_search_inputs(r, Some(shared_repo), None)?;
        let legacy_scope_keys: Vec<&str> = legacy_scopes.iter().map(|s| s.key.as_str()).collect();
        assert_eq!(legacy_scope_keys, vec!["user", "project:proj_a"]);
        let legacy_note_ids: BTreeSet<&str> =
            legacy_notes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(legacy_note_ids, BTreeSet::from(["n_u", "n_pa"]));

        // Also verify `load_memory_search_inputs_for_scopes` deduplicates duplicate scopes cleanly.
        let (dedup_scopes, _) = load_memory_search_inputs_for_scopes(
            r,
            &[
                MemoryScope::project_id("proj_a", None),
                MemoryScope {
                    key: shared_repo.to_owned(),
                    kind: "project".to_owned(),
                    label: "shared".to_owned(),
                },
            ],
        )?;
        assert_eq!(dedup_scopes.len(), 1);
        assert_eq!(dedup_scopes[0].key, "project:proj_a");
        Ok(())
    })
    .unwrap();

    // 5. Deleting logical `proj_b` deletes `project:proj_b` memory scope without disturbing
    //    `proj_a` or the shared repo's sessions!
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO sessions (sid, id, node_id, project, project_key) \
             VALUES (10, 's_shared', 'node-1', 'shared', ?1)",
            sql_params!(shared_repo),
        )?;
        Ok(())
    })
    .unwrap();
    let del_b = meta
        .tx(|tx| Ok(delete_project_by_id_tx(tx, &cfg, "u1", "proj_b", 2_000)?))
        .unwrap();
    assert!(del_b.is_some());
    meta.read(|r| {
        assert!(catalog::get_project(r, "proj_b")?.is_none());
        assert!(!r.exists("SELECT 1 FROM memory_scopes WHERE key = 'project:proj_b'", &[])?);
        assert!(r.exists("SELECT 1 FROM memory_scopes WHERE key = 'project:proj_a'", &[])?);
        assert!(
            r.exists("SELECT 1 FROM sessions WHERE id = 's_shared'", &[])?,
            "deleting proj_b must NOT delete sessions of a repo still shared with proj_a"
        );
        Ok(())
    })
    .unwrap();
}

// ============================================================================
// 8. Astra 6.3 P1 Regressions: Wait Frozen Context/Epoch & Schema Upgrade
// ============================================================================

#[test]
fn wait_freezes_issuing_trigger_targets_and_epoch_across_pause_resume() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();

    meta.tx(|tx| {
        catalog::insert_bot(tx, &make_bot("bot_wait_ctx", "wait-ctx", 1_000))?;
        catalog::create_cloud_conversation(
            tx,
            &make_conv_params(
                "cc_wait_ctx",
                "s_wait_ctx",
                CloudOwnerKind::BotAutomated,
                Some("bot_wait_ctx"),
                50_000,
            ),
            1_000,
        )?;
        catalog::activate_cloud_conversation_tx(
            tx,
            &cfg,
            "u1",
            "cc_wait_ctx",
            "nonce_cc_wait_ctx",
            1_100,
        )?;

        // 1. Wait registered with explicit `look_around`, `target_doc_id`, `target_room`, and
        //    `bot_epoch: None` -> automatically stamps current `bot.bot_epoch = 1` inside TX!
        let out = catalog::register_wait_tx(
            tx,
            &RegisterWaitParams {
                wait_id: "w_look_auto_epoch".into(),
                kind: WaitKind::Timer,
                conversation_id: "cc_wait_ctx".into(),
                bot_id: Some("bot_wait_ctx".into()),
                target_node_id: None,
                occurrence_id: "occ_look_1".into(),
                ttl_ms: Some(10_000),
                target_node_already_online: false,
                trigger_kind: Some("look_around".into()),
                target_doc_id: Some("doc_77".into()),
                target_room: Some("eng".into()),
                bot_epoch: None,
            },
            2_000,
        )?;
        let RegisterWaitOutcome::Registered(row) = out else {
            panic!("expected Registered, got {out:?}");
        };
        assert_eq!(row.trigger_kind.as_deref(), Some("look_around"));
        assert_eq!(row.target_doc_id.as_deref(), Some("doc_77"));
        assert_eq!(row.target_room.as_deref(), Some("eng"));
        assert_eq!(row.bot_epoch, Some(1));

        // 2. Invalid trigger_kind or bot_epoch < 1 rejected cleanly.
        assert_eq!(
            catalog::register_wait_tx(
                tx,
                &RegisterWaitParams {
                    wait_id: "w_bad_tk".into(),
                    kind: WaitKind::Timer,
                    conversation_id: "cc_wait_ctx".into(),
                    bot_id: Some("bot_wait_ctx".into()),
                    target_node_id: None,
                    occurrence_id: "occ_bad_tk".into(),
                    ttl_ms: Some(10_000),
                    target_node_already_online: false,
                    trigger_kind: Some("bogus_trigger".into()),
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                2_000,
            )?,
            RegisterWaitOutcome::InvalidParams("invalid_trigger_kind")
        );
        assert_eq!(
            catalog::register_wait_tx(
                tx,
                &RegisterWaitParams {
                    wait_id: "w_bad_ep".into(),
                    kind: WaitKind::Timer,
                    conversation_id: "cc_wait_ctx".into(),
                    bot_id: Some("bot_wait_ctx".into()),
                    target_node_id: None,
                    occurrence_id: "occ_bad_ep".into(),
                    ttl_ms: Some(10_000),
                    target_node_already_online: false,
                    trigger_kind: Some("look_around".into()),
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: Some(0),
                },
                2_000,
            )?,
            RegisterWaitOutcome::InvalidParams("invalid_bot_epoch")
        );

        // 3. Pause + ack + resume bumps `bot.bot_epoch` to 2, while stored `w_look_auto_epoch`
        //    retains its frozen `trigger_kind = "look_around"`, targets, and `bot_epoch = 1`!
        let paused = catalog::pause_bot_tx(tx, "bot_wait_ctx", 3_000)?.unwrap();
        assert_eq!(paused.bot_epoch, 2);
        catalog::ack_cloud_abort_tx(tx, "cc_wait_ctx", 2, 3_100)?;
        let resumed = catalog::resume_bot_tx(tx, "bot_wait_ctx", 3_200)?;
        assert_eq!(
            resumed,
            ResumeBotOutcome::Resumed {
                bot_id: "bot_wait_ctx".into(),
                bot_epoch: 2,
                rearmed_question_ids: vec![],
            }
        );

        let stored = catalog::get_wait(tx, "w_look_auto_epoch")?.unwrap();
        assert_eq!(stored.trigger_kind.as_deref(), Some("look_around"));
        assert_eq!(stored.target_doc_id.as_deref(), Some("doc_77"));
        assert_eq!(stored.target_room.as_deref(), Some("eng"));
        assert_eq!(stored.bot_epoch, Some(1));
        Ok(())
    })
    .unwrap();
}

#[test]
fn conversation_delete_and_release_expiry_close_non_terminal_attention_items() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();

    let mk_item = |item_id: &str, kind: &str, conv_id: &str, bot_id: &str, state: &str, res: Option<&str>| {
        AttentionItemRow {
            item_id: item_id.to_owned(),
            kind: kind.to_owned(),
            conv_id: Some(conv_id.to_owned()),
            bot_id: Some(bot_id.to_owned()),
            state: state.to_owned(),
            tool_name: (kind == "host_approval").then(|| "agent_spawn".to_owned()),
            frozen_policy_target_json: None,
            target_summary: Some(format!("summary {item_id}")),
            expires_at: None,
            proj_rev: 1,
            created_at: 2_000,
            updated_at: 2_000,
            source: "conv".to_owned(),
            title: Some(format!("title {item_id}")),
            body: None,
            metadata_json: None,
            resolution: res.map(str::to_owned),
            resolved_at: res.map(|_| 2_000),
            node_id: None,
            doc_id: None,
            priority: "normal".to_owned(),
            attention_seq: 0,
        }
    };

    let (denied_seq_before, seq_before_delete) = meta
        .tx(|tx| {
            catalog::insert_bot(tx, &make_bot("bot_del_att", "del-att", 1_000))?;
            for (cid, sid) in [("cc_del_att", "s_del_att"), ("cc_other_att", "s_other_att")] {
                catalog::create_cloud_conversation(
                    tx,
                    &make_conv_params(cid, sid, CloudOwnerKind::BotPersistent, Some("bot_del_att"), 50_000),
                    1_000,
                )?;
                catalog::activate_cloud_conversation_tx(
                    tx,
                    &cfg,
                    "u1",
                    cid,
                    &format!("nonce_{cid}"),
                    1_100,
                )?;
            }

            // Non-terminal items on `cc_del_att` across multiple kinds & states.
            for (id, kind, st) in [
                ("att_appr_open", "host_approval", "open"),
                ("att_appr_approved", "host_approval", "approved"),
                ("att_appr_exec", "host_approval", "executing"),
                ("att_q_open", "bot_question", "open"),
                ("att_mem_open", "bot_memory_proposal", "open"),
                ("att_fail_open", "bot_failure", "open"),
            ] {
                let up = catalog::upsert_attention_item_monotone_tx(
                    tx,
                    &mk_item(id, kind, "cc_del_att", "bot_del_att", st, None),
                )?;
                assert_eq!(up.outcome, AttentionUpsertOutcome::Inserted);
            }

            // Already-terminal `denied` item on `cc_del_att` -> MUST remain untouched on delete.
            let denied_up = catalog::upsert_attention_item_monotone_tx(
                tx,
                &mk_item(
                    "att_appr_denied",
                    "host_approval",
                    "cc_del_att",
                    "bot_del_att",
                    "denied",
                    Some("owner_denied"),
                ),
            )?;
            assert_eq!(denied_up.outcome, AttentionUpsertOutcome::Inserted);

            // Open item on a DIFFERENT conversation -> MUST stay open!
            let other_up = catalog::upsert_attention_item_monotone_tx(
                tx,
                &mk_item("att_other_open", "host_approval", "cc_other_att", "bot_del_att", "open", None),
            )?;
            assert_eq!(other_up.outcome, AttentionUpsertOutcome::Inserted);

            let seq_before = catalog::get_attention_seq(tx)? as i64;
            Ok((denied_up.attention_seq, seq_before))
        })
        .unwrap();

    // Delete `cc_del_att` -> transitions all 6 non-terminal items to `cancelled`.
    let del_ts = 5_000i64;
    let del_out = meta
        .tx(|tx| {
            Ok(catalog::delete_cloud_conversation_tx(
                tx,
                &cfg,
                "u1",
                "cc_del_att",
                None,
                false,
                del_ts,
            )?)
        })
        .unwrap();
    let DeleteCloudConversationOutcome::Deleting {
        closed_attention_items,
        ..
    } = del_out
    else {
        panic!("expected Deleting, got {del_out:?}");
    };
    assert_eq!(closed_attention_items.len(), 6);

    let mut prev_seq = seq_before_delete;
    let closed_ids: BTreeSet<&str> = closed_attention_items
        .iter()
        .map(|row| {
            assert_eq!(row.state, "cancelled");
            assert_eq!(row.resolution.as_deref(), Some("conversation_deleted"));
            assert_eq!(row.resolved_at, Some(del_ts));
            assert_eq!(row.updated_at, del_ts);
            assert_eq!(row.proj_rev, 2);
            assert!(
                row.attention_seq > prev_seq,
                "attention_seq must advance strictly monotonically: {} > {}",
                row.attention_seq,
                prev_seq
            );
            prev_seq = row.attention_seq;
            row.item_id.as_str()
        })
        .collect();
    assert_eq!(
        closed_ids,
        BTreeSet::from([
            "att_appr_open",
            "att_appr_approved",
            "att_appr_exec",
            "att_q_open",
            "att_mem_open",
            "att_fail_open",
        ])
    );

    meta.read(|r| {
        // Tombstones written to `attention_closed` for all 6 closed items.
        let closed_tombstones = catalog::list_attention_closed_since(r, seq_before_delete, 50)?;
        assert_eq!(closed_tombstones.len(), 6);
        assert!(closed_tombstones.iter().all(|c| c.closed_state == "cancelled"));
        let tombstone_ids: BTreeSet<&str> = closed_tombstones
            .iter()
            .map(|c| c.item_id.as_str())
            .collect();
        assert_eq!(tombstone_ids, closed_ids);

        // Already-terminal `denied` item remained completely untouched.
        let denied = catalog::get_attention_item(r, "att_appr_denied")?.unwrap();
        assert_eq!(denied.state, "denied");
        assert_eq!(denied.resolution.as_deref(), Some("owner_denied"));
        assert_eq!(denied.proj_rev, 1);
        assert_eq!(denied.attention_seq, denied_seq_before);

        // Only `cc_other_att`'s item remains `open`.
        let open_items = catalog::list_attention_items_filtered(
            r,
            &catalog::AttentionListFilter {
                state: Some("open".into()),
                limit: 50,
                ..Default::default()
            },
        )?;
        assert_eq!(open_items.len(), 1);
        assert_eq!(open_items[0].item_id, "att_other_open");
        Ok(())
    })
    .unwrap();

    // Delete `cc_other_att` as well -> `list_attention_items_filtered(state="open")` is now empty!
    meta.tx(|tx| {
        let _ = catalog::delete_cloud_conversation_tx(
            tx,
            &cfg,
            "u1",
            "cc_other_att",
            None,
            false,
            del_ts + 100,
        )?;
        Ok(())
    })
    .unwrap();
    let open_after = meta
        .read(|r| {
            catalog::list_attention_items_filtered(
                r,
                &catalog::AttentionListFilter {
                    state: Some("open".into()),
                    limit: 50,
                    ..Default::default()
                },
            )
        })
        .unwrap();
    assert!(open_after.is_empty());

    // Released archive expiry (`expire_released_cloud_archives_tx`) also closes open attention items!
    meta.tx(|tx| {
        catalog::create_cloud_conversation(
            tx,
            &make_conv_params(
                "cc_rel_att",
                "s_rel_att",
                CloudOwnerKind::BotAutomated,
                Some("bot_del_att"),
                50_000,
            ),
            6_000,
        )?;
        catalog::activate_cloud_conversation_tx(tx, &cfg, "u1", "cc_rel_att", "nonce_cc_rel_att", 6_100)?;
        catalog::upsert_attention_item_monotone_tx(
            tx,
            &mk_item("att_rel_mem", "bot_memory_proposal", "cc_rel_att", "bot_del_att", "open", None),
        )?;
        let rel = catalog::release_cloud_conversation_tx(tx, "cc_rel_att", Some(10_000), 7_000)?;
        assert!(matches!(rel, ReleaseCloudConversationOutcome::Released(_)));
        // While released (before TTL), memory proposal remains open for owner review.
        assert_eq!(catalog::get_attention_item(tx, "att_rel_mem")?.unwrap().state, "open");
        // Once released archive TTL expires, conversation is deleted & open items are cancelled!
        let exp = catalog::expire_released_cloud_archives_tx(tx, &cfg, "u1", 17_000, 64)?;
        assert_eq!(exp.count, 1);
        let item = catalog::get_attention_item(tx, "att_rel_mem")?.unwrap();
        assert_eq!(item.state, "cancelled");
        assert_eq!(item.resolution.as_deref(), Some("conversation_deleted"));
        Ok(())
    })
    .unwrap();

    // Multi-batch pagination (`> 200` items) closes every non-terminal item in bounded batches.
    meta.tx(|tx| {
        for i in 0..205 {
            catalog::upsert_attention_item_monotone_tx(
                tx,
                &mk_item(
                    &format!("att_batch_{i:03}"),
                    "bot_question",
                    "cc_batch_att",
                    "bot_del_att",
                    "open",
                    None,
                ),
            )?;
        }
        let closed = catalog::close_attention_items_for_conv_tx(
            tx,
            "cc_batch_att",
            "cancelled",
            Some("conversation_deleted"),
            20_000,
        )?;
        assert_eq!(closed.len(), 205);
        for pair in closed.windows(2) {
            assert!(pair[1].attention_seq > pair[0].attention_seq);
        }
        let remaining_open = catalog::list_attention_items_filtered(
            tx,
            &catalog::AttentionListFilter {
                state: Some("open".into()),
                limit: 50,
                ..Default::default()
            },
        )?;
        assert!(remaining_open.is_empty());
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn persistent_bot_logical_key_create_reuses_the_live_conversation() {
    let h = CoreHarness::new().with_uid_device("u1", "node-phys");
    let keyed = |id: &str| CreateCloudConversationParams {
        logical_key: Some("direct:bot_home".to_owned()),
        ..make_conv_params(
            id,
            &format!("s_{id}"),
            CloudOwnerKind::BotPersistent,
            Some("bot_home"),
            50_000,
        )
    };
    let create = |p: &CreateCloudConversationParams, now: i64| {
        h.meta
            .tx(|tx| catalog::create_cloud_conversation(tx, p, now))
            .unwrap()
    };
    let activate = |id: &str| {
        h.meta
            .tx(|tx| {
                Ok(catalog::activate_cloud_conversation_tx(
                    tx,
                    &h.cfg,
                    "u1",
                    id,
                    &format!("nonce_{id}"),
                    1_100,
                )?)
            })
            .unwrap();
    };
    h.meta
        .tx(|tx| catalog::insert_bot(tx, &make_bot("bot_home", "home", 1_000)))
        .unwrap();

    let CreateCloudConversationOutcome::Created(first) = create(&keyed("cc_home_1"), 1_000) else {
        panic!("expected Created");
    };
    // A second tab asks before the first create has finished its init.
    let CreateCloudConversationOutcome::IdempotentInitializing(second) =
        create(&keyed("cc_home_2"), 1_050)
    else {
        panic!("expected the initializing conversation");
    };
    assert_eq!(second.id, first.id);

    activate("cc_home_1");
    // Reuse also binds the caller's own Idempotency-Key, so its retry finds the same conversation.
    let mut with_key = keyed("cc_home_3");
    with_key.idempotency_key = Some("idem_home".to_owned());
    with_key.req_hash = Some("hash_home".to_owned());
    for now in [1_200, 1_300] {
        let CreateCloudConversationOutcome::IdempotentActive(third) = create(&with_key, now) else {
            panic!("expected the active conversation");
        };
        assert_eq!(third.id, first.id);
    }

    // No key: always a new conversation.
    for id in ["cc_fresh_1", "cc_fresh_2"] {
        let p = CreateCloudConversationParams { logical_key: None, ..keyed(id) };
        assert!(matches!(create(&p, 1_400), CreateCloudConversationOutcome::Created(r) if r.id == id));
    }
    // Isolated runs never reuse, whatever key they carry.
    for id in ["cc_run_1", "cc_run_2"] {
        let p = CreateCloudConversationParams {
            owner_kind: CloudOwnerKind::BotAutomated,
            logical_key: Some("hook:whr_1".to_owned()),
            ..keyed(id)
        };
        assert!(matches!(create(&p, 1_400), CreateCloudConversationOutcome::Created(_)));
    }

    // Immutable context is never swapped silently.
    for p in [
        CreateCloudConversationParams {
            trust_class: CloudTrustClass::UntrustedExternal,
            ..keyed("cc_other_trust")
        },
        CreateCloudConversationParams {
            project_id: Some("proj_x".to_owned()),
            ..keyed("cc_other_project")
        },
    ] {
        assert_eq!(
            create(&p, 1_450),
            CreateCloudConversationOutcome::LogicalKeyConflict {
                conversation_id: first.id.clone()
            }
        );
    }

    // An archived conversation gives its key free, and lookups follow the same rule.
    h.meta
        .tx(|tx| {
            catalog::patch_cloud_conversation(
                tx,
                "cc_home_1",
                &catalog::PatchCloudConversation {
                    archived: Some(true),
                    ..Default::default()
                },
                1_500,
            )
        })
        .unwrap();
    let lookup = || {
        h.meta
            .read(|r| {
                catalog::get_active_bot_conversation_by_logical_key(r, "bot_home", "direct:bot_home")
            })
            .unwrap()
    };
    assert_eq!(lookup(), None, "an archived conversation must not be found by its key");
    assert!(matches!(
        create(&keyed("cc_home_4"), 1_600),
        CreateCloudConversationOutcome::Created(_)
    ));
    assert_eq!(lookup().unwrap().id, "cc_home_4");

    // An init that never finished does not block the key after its deadline.
    assert!(matches!(
        create(&keyed("cc_home_5"), 50_001),
        CreateCloudConversationOutcome::Created(_)
    ));
}

// ============================================================================
// Bot Board commit 1: owner-answer wakes in the shared queue
// ============================================================================

fn owner_question_row(item_id: &str, bot_id: &str, resolution: &str) -> AttentionItemRow {
    AttentionItemRow {
        item_id: item_id.to_owned(),
        kind: "bot_question".to_owned(),
        conv_id: Some("cc_owner_wake".to_owned()),
        bot_id: Some(bot_id.to_owned()),
        state: "resolved".to_owned(),
        tool_name: None,
        frozen_policy_target_json: None,
        target_summary: None,
        expires_at: None,
        proj_rev: 2,
        created_at: 1_000,
        updated_at: 2_000,
        source: "conv".to_owned(),
        title: Some("Which branch?".to_owned()),
        body: None,
        metadata_json: Some(
            r#"{"questions":[{"question":"Which branch?","options":[{"label":"main"},{"label":"feature"}]}]}"#
                .to_owned(),
        ),
        resolution: Some(resolution.to_owned()),
        resolved_at: Some(2_000),
        node_id: None,
        doc_id: None,
        priority: "normal".to_owned(),
        attention_seq: 0,
    }
}

#[test]
fn resume_rearms_held_owner_answers_only() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let question_ids = ["ask_held", "ask_inflight", "ask_pending"];
    meta.tx(|tx| {
        let mut bot = make_bot("bot_owner_wake", "owner-wake", 1_000);
        bot.paused = true;
        bot.bot_epoch = 3;
        catalog::insert_bot(tx, &bot)?;
        catalog::insert_bot(tx, &make_bot("bot_other", "other-bot", 1_000))?;
        let other_bot = catalog::get_bot_by_id(tx, "bot_other")?.unwrap();

        let resolution = r#"{"answers":["main"],"from":"chat"}"#;
        for id in question_ids {
            let item = owner_question_row(id, "bot_owner_wake", resolution);
            catalog::upsert_attention_item_monotone_tx(tx, &item)?;
            let wake = catalog::insert_owner_answer_wake_tx(tx, &item, &bot, 2_000)?;
            assert_eq!(wake.wake_status, "skipped");
            assert_eq!(wake.node_id, "@owner");
            assert_eq!(wake.session_id, id);
            assert_eq!(wake.occurrence_id.as_deref(), Some(format!("attention_answer:{id}").as_str()));
            assert_eq!(wake.catalog_status, "skipped");
            assert_eq!(wake.bot_epoch, Some(3));
        }
        // One of each held state and the two terminal states that stay as they are.
        tx.execute(
            "UPDATE cloud_agent_inbox SET wake_status = 'pending', created_at = 1_500, updated_at = 1_500, last_attempt_at = 1_600 \
             WHERE node_id = '@owner' AND session_id = 'ask_pending'",
            &[],
        )?;
        tx.execute(
            "UPDATE cloud_agent_inbox SET wake_status = 'wake_in_flight', created_at = 1_400, updated_at = 1_400, last_attempt_at = 1_700 \
             WHERE node_id = '@owner' AND session_id = 'ask_inflight'",
            &[],
        )?;
        for (id, status) in [("ask_delivered", "delivered"), ("ask_failed", "dead_letter")] {
            let item = owner_question_row(id, "bot_owner_wake", resolution);
            catalog::upsert_attention_item_monotone_tx(tx, &item)?;
            catalog::insert_owner_answer_wake_tx(tx, &item, &bot, 2_000)?;
            tx.execute(
                "UPDATE cloud_agent_inbox SET wake_status = ?2, created_at = 1_200, updated_at = 1_200 \
                 WHERE node_id = '@owner' AND session_id = ?1",
                sql_params!(id, status),
            )?;
        }
        // A node wake of the same Bot and an owner wake of another Bot must stay untouched.
        let item = owner_question_row("ask_other_bot", "bot_other", resolution);
        catalog::upsert_attention_item_monotone_tx(tx, &item)?;
        catalog::insert_owner_answer_wake_tx(tx, &item, &other_bot, 2_000)?;
        catalog::insert_owner_answer_wake_tx(
            tx,
            &owner_question_row("ask_node", "bot_owner_wake", resolution),
            &bot,
            2_000,
        )?;
        tx.execute(
            "UPDATE cloud_agent_inbox \
             SET node_id = 'node_1', session_id = 'sess_node', controller_gen = 1, \
                 wake_status = 'pending', created_at = 1_300, updated_at = 1_300, \
                 last_attempt_at = 1_350, occurrence_id = 'agent_ev:node_1:sess_node:1:1' \
             WHERE node_id = '@owner' AND session_id = 'ask_node'",
            &[],
        )?;
        Ok(())
    })
    .unwrap();

    let resumed = meta
        .tx(|tx| catalog::resume_bot_tx(tx, "bot_owner_wake", 5_000))
        .unwrap();
    match resumed {
        ResumeBotOutcome::Resumed {
            bot_id,
            bot_epoch,
            rearmed_question_ids,
        } => {
            assert_eq!(bot_id, "bot_owner_wake");
            assert_eq!(bot_epoch, 3);
            assert_eq!(rearmed_question_ids, vec!["ask_held", "ask_inflight", "ask_pending"]);
        }
        other => panic!("expected Resumed, got {other:?}"),
    }

    meta.read(|r| {
        for id in question_ids {
            let wake = catalog::get_cloud_agent_inbox_row(r, "@owner", id, 0, 1)?.unwrap();
            assert_eq!(wake.wake_status, "pending", "{id}");
            assert_eq!(wake.bot_epoch, Some(3), "{id}");
            assert_eq!(wake.created_at, 5_000, "{id}");
            assert_eq!(wake.updated_at, 5_000, "{id}");
            assert_eq!(wake.last_attempt_at, None, "{id}");
        }
        let delivered = catalog::get_cloud_agent_inbox_row(r, "@owner", "ask_delivered", 0, 1)?.unwrap();
        assert_eq!(delivered.wake_status, "delivered");
        assert_eq!(delivered.created_at, 1_200);
        let failed = catalog::get_cloud_agent_inbox_row(r, "@owner", "ask_failed", 0, 1)?.unwrap();
        assert_eq!(failed.wake_status, "dead_letter");
        assert_eq!(failed.created_at, 1_200);
        let other = catalog::get_cloud_agent_inbox_row(r, "@owner", "ask_other_bot", 0, 1)?.unwrap();
        assert_eq!(other.wake_status, "pending");
        assert_eq!(other.created_at, 2_000);
        let node = catalog::get_cloud_agent_inbox_row(r, "node_1", "sess_node", 1, 1)?.unwrap();
        assert_eq!(node.wake_status, "pending");
        assert_eq!(node.created_at, 1_300);
        assert_eq!(node.last_attempt_at, Some(1_350));
        Ok(())
    })
    .unwrap();
}

#[test]
fn another_failure_of_the_bot_keeps_the_answer_notice() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    meta.tx(|tx| {
        catalog::insert_bot(tx, &make_bot("bot_notice", "notice-bot", 1_000))?;
        let notice = AttentionItemRow {
            item_id: "answer_failed:ask_notice".to_owned(),
            kind: "bot_failure".to_owned(),
            conv_id: None,
            bot_id: Some("bot_notice".to_owned()),
            state: "open".to_owned(),
            tool_name: None,
            frozen_policy_target_json: None,
            target_summary: None,
            expires_at: None,
            proj_rev: 1,
            created_at: 3_000,
            updated_at: 3_000,
            source: "pika".to_owned(),
            title: Some("Answer not delivered".to_owned()),
            body: Some("Answer to \"Which branch?\":\nmain\n\nThe chat refused it.".to_owned()),
            metadata_json: Some(
                r#"{"sourceKind":"answer","conversationId":"cc_owner_wake","questionId":"ask_notice"}"#
                    .to_owned(),
            ),
            resolution: None,
            resolved_at: None,
            node_id: None,
            doc_id: None,
            priority: "high".to_owned(),
            attention_seq: 0,
        };
        let inserted = catalog::upsert_attention_item_monotone_tx(tx, &notice)?;
        assert_eq!(inserted.item.item_id, "answer_failed:ask_notice");

        // A different failure of the same Bot must open its own incident row, not overwrite the notice.
        let incident = catalog::open_or_coalesce_incident_attention_tx(
            tx,
            &catalog::IncidentAttentionParams {
                kind: "bot_failure",
                source: "pika",
                bot_id: Some("bot_notice"),
                node_id: None,
                conv_id: None,
                doc_id: None,
                title: Some("Bot failed"),
                body: Some("The chat refused a message."),
                target_summary: None,
                metadata_json: None,
                priority: "normal",
            },
            3_100,
        )?;
        assert_ne!(incident.item.item_id, "answer_failed:ask_notice");
        assert_eq!(incident.item.kind, "bot_failure");
        assert_eq!(incident.item.bot_id.as_deref(), Some("bot_notice"));

        let kept = catalog::get_attention_item(tx, "answer_failed:ask_notice")?.unwrap();
        assert_eq!(kept.state, "open");
        assert_eq!(kept.body.as_deref(), Some("Answer to \"Which branch?\":\nmain\n\nThe chat refused it."));
        assert_eq!(kept.title.as_deref(), Some("Answer not delivered"));
        assert_eq!(kept.proj_rev, 1);
        Ok(())
    })
    .unwrap();
}
