//! Schema initialization, RFC-008 data upgrades, settings KV store, and published-project
//! visibility, rebind, and conflict resolution helpers.

use std::collections::{BTreeSet, HashSet};

use anyhow::{Result, bail};

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx, SqlRow};
use crate::util::{
    canonicalize_project_root, is_canonical_project_key, local_project_key, repo_project_key,
};

use super::assert_row_bound;
use super::ddl::{CATALOG_RFC008_INDEXES_SQL, CATALOG_SCHEMA_SQL};

pub const SETTING_FLUSHED_HOT_SEQ: &str = "flushed_hot_seq";
pub const SETTING_TOMBSTONE_GEN: &str = "tombstone_gen";
pub const SETTING_CATALOG_REV: &str = "catalog_rev";
pub const SETTING_PRICE_GEN: &str = "price_gen";
pub const SETTING_DERIVED_GENERATION: &str = "derived_generation";
pub const SETTING_PUBLISHED_PROJECTS: &str = "published_projects";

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

pub fn bump_catalog_rev(tx: &mut dyn MetaTx) -> Result<u64> {
    bump_u64_setting(tx, SETTING_CATALOG_REV)
}

pub fn bump_derived_generation(tx: &mut dyn MetaTx) -> Result<u64> {
    bump_u64_setting(tx, SETTING_DERIVED_GENERATION)
}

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
