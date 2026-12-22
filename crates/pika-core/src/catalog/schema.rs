//! Schema initialization, settings KV store, and unified `projects` publishing/rebind helpers.

use std::collections::{BTreeSet, HashSet};

use anyhow::{Result, bail};

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx};

use super::ddl::CATALOG_SCHEMA_SQL;

pub const SCHEMA_USER_VERSION: i64 = 1;

pub const SETTING_SCHEMA_VERSION: &str = "schema_version";
pub const SETTING_FLUSHED_HOT_SEQ: &str = "flushed_hot_seq";
pub const SETTING_TOMBSTONE_GEN: &str = "tombstone_gen";
pub const SETTING_CATALOG_REV: &str = "catalog_rev";
pub const SETTING_PRICE_GEN: &str = "price_gen";
pub const SETTING_DERIVED_GENERATION: &str = "derived_generation";

pub fn init_schema(tx: &mut dyn MetaTx) -> Result<()> {
    tx.execute_batch(CATALOG_SCHEMA_SQL)?;
    // Cloudflare Durable Objects SQLite (`workerd`) forbids `PRAGMA user_version = ...`
    // with `SQLITE_AUTH`; native `rusqlite` still records `PRAGMA user_version = 1`, while
    // both native and wasm32 persist `SETTING_SCHEMA_VERSION` in `settings`.
    #[cfg(not(target_arch = "wasm32"))]
    tx.execute_batch("PRAGMA user_version = 1;")?;

    tx.execute(
        "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
        sql_params!(
            SETTING_SCHEMA_VERSION,
            (SCHEMA_USER_VERSION as u64).to_be_bytes().as_slice()
        ),
    )?;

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

pub fn delete_setting(tx: &mut dyn MetaTx, key: &str) -> Result<()> {
    tx.execute("DELETE FROM settings WHERE key = ?1", sql_params!(key))?;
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
    let keys: Vec<String> = r.query_col(
        "SELECT key FROM projects WHERE published = 1 ORDER BY key ASC",
        &[],
    )?;
    Ok(keys.into_iter().collect())
}

pub fn set_published_projects(tx: &mut dyn MetaTx, projects: &BTreeSet<String>) -> Result<()> {
    tx.execute("UPDATE projects SET published = 0 WHERE published = 1", &[])?;
    for key in projects {
        tx.execute(
            "INSERT INTO projects (key, published, updated_at)
             VALUES (?1, 1, 0)
             ON CONFLICT(key) DO UPDATE SET published = 1",
            sql_params!(key.as_str()),
        )?;
    }
    tx.execute(
        "DELETE FROM projects WHERE published = 0 AND in_workspace = 0 AND rebound_to IS NULL",
        &[],
    )?;
    Ok(())
}

/// Returns `true` iff a session with canonical `project_key` is publicly visible under `published`.
pub fn is_session_published(published: &BTreeSet<String>, project_key: Option<&str>) -> bool {
    project_key.is_some_and(|pk| !pk.is_empty() && published.contains(pk))
}

/// Resolves any explicit `projects.rebound_to` chain (`key -> rebound_to`), cycle-safe.
pub fn resolve_project_key_rebind(r: &dyn MetaRead, key: &str) -> Result<String> {
    let mut cur = key.to_owned();
    let mut seen = HashSet::new();
    for _ in 0..8 {
        if !seen.insert(cur.clone()) {
            break;
        }
        let Some(next) = r.query_scalar::<String>(
            "SELECT rebound_to FROM projects WHERE key = ?1 AND rebound_to IS NOT NULL",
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
        "INSERT INTO projects (key, rebound_to, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET rebound_to = excluded.rebound_to, updated_at = excluded.updated_at",
        params,
    )?;
    // Flatten any existing chains pointing at `from_key` to point straight to `to_key`.
    tx.execute(
        "UPDATE projects SET rebound_to = ?2, updated_at = ?3 WHERE rebound_to = ?1 AND key != ?2",
        params,
    )?;
    Ok(())
}
