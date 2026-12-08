//! Schema initialization, settings KV store, and published-project visibility and rebind helpers.

use std::collections::{BTreeSet, HashSet};

use anyhow::{Result, bail};

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx};

use super::assert_row_bound;
use super::ddl::CATALOG_SCHEMA_SQL;

pub const SETTING_FLUSHED_HOT_SEQ: &str = "flushed_hot_seq";
pub const SETTING_TOMBSTONE_GEN: &str = "tombstone_gen";
pub const SETTING_CATALOG_REV: &str = "catalog_rev";
pub const SETTING_PRICE_GEN: &str = "price_gen";
pub const SETTING_DERIVED_GENERATION: &str = "derived_generation";
pub const SETTING_PUBLISHED_PROJECTS: &str = "published_projects";

pub fn init_schema(tx: &mut dyn MetaTx) -> Result<()> {
    tx.execute_batch(CATALOG_SCHEMA_SQL)?;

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

/// Returns `true` iff a session with canonical `project_key` is publicly visible under `published`.
pub fn is_session_published(published: &BTreeSet<String>, project_key: Option<&str>) -> bool {
    project_key.is_some_and(|pk| !pk.is_empty() && published.contains(pk))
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
