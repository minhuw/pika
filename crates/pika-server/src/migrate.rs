//! Read-only `pika migrate-v2 <v26-sqlite-path>` migrator (`RFC-004` §3.1).
//!
//! Opens the source SQLite database strictly with `SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only = ON`
//! so the source file is never touched, and migrates sessions, streams, segments, tail chunks,
//! documents, memories (preserving `local:<project>@<legacyDeviceId>` scopes), and nodes while
//! preserving `sessions.device` and legacy `device_name` mappings.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use anyhow::{Context, Result, bail};
use pika_core::catalog::{get_blob_setting, set_blob_setting};
use pika_core::traits::{Meta, MetaTx, SqlVal};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags};

use crate::meta::RusqliteMeta;

/// Summary counts produced by [`migrate_v2_db`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MigrateV2Stats {
    pub streams: usize,
    pub segments: usize,
    pub tail_chunks: usize,
    pub documents: usize,
    pub sessions: usize,
    pub memory_scopes: usize,
    pub memory_notes: usize,
    pub memory_revisions: usize,
    pub nodes: usize,
    pub legacy_devices: usize,
}

fn source_table_exists(conn: &Connection, table: &str) -> Result<bool> {
    let mut stmt = conn.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
    )?;
    Ok(stmt.exists([table])?)
}

fn source_table_columns(conn: &Connection, table: &str) -> Result<Vec<String>> {
    let sql = format!("PRAGMA table_info(\"{table}\")");
    let mut stmt = conn.prepare(&sql)?;
    let cols = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(cols)
}

fn target_table_columns(tx: &dyn pika_core::traits::MetaRead, table: &str) -> Result<BTreeSet<String>> {
    let sql = format!("PRAGMA table_info(\"{table}\")");
    let rows = tx.query(&sql, &[])?;
    let mut out = BTreeSet::new();
    for r in rows {
        out.insert(r.get_str(1)?.to_owned());
    }
    Ok(out)
}

fn value_ref_to_sql_val(v: ValueRef<'_>) -> Result<SqlVal> {
    Ok(match v {
        ValueRef::Null => SqlVal::Null,
        ValueRef::Integer(i) => SqlVal::Int(i),
        ValueRef::Real(r) => SqlVal::Real(r),
        ValueRef::Text(b) => {
            let s = std::str::from_utf8(b).context("source sqlite text is not valid UTF-8")?;
            SqlVal::Text(s.to_owned())
        }
        ValueRef::Blob(b) => SqlVal::Blob(b.to_vec()),
    })
}

/// Copies all rows from `src` table `table` into `dst` using the exact intersection of
/// source and target column names (`INSERT OR IGNORE`), preserving legacy IDs and scopes.
fn copy_table_intersection(
    src: &Connection,
    dst: &mut dyn MetaTx,
    table: &str,
) -> Result<usize> {
    if !source_table_exists(src, table)? {
        return Ok(0);
    }
    let src_cols = source_table_columns(src, table)?;
    let dst_cols = target_table_columns(dst, table)?;
    let common: Vec<String> = src_cols
        .into_iter()
        .filter(|c| dst_cols.contains(c))
        .collect();
    if common.is_empty() {
        return Ok(0);
    }

    let col_list = common
        .iter()
        .map(|c| format!("\"{c}\""))
        .collect::<Vec<_>>()
        .join(", ");
    let placeholders = (1..=common.len())
        .map(|i| format!("?{i}"))
        .collect::<Vec<_>>()
        .join(", ");
    let select_sql = format!("SELECT {col_list} FROM \"{table}\"");
    let insert_sql = format!("INSERT OR IGNORE INTO \"{table}\" ({col_list}) VALUES ({placeholders})");

    let mut stmt = src.prepare(&select_sql)?;
    let mut rows = stmt.query([])?;
    let mut copied = 0usize;
    while let Some(row) = rows.next()? {
        let mut vals = Vec::with_capacity(common.len());
        for idx in 0..common.len() {
            vals.push(value_ref_to_sql_val(row.get_ref(idx)?)?);
        }
        copied += dst.execute(&insert_sql, &vals)?;
    }
    Ok(copied)
}

fn read_legacy_device_names(src: &Connection) -> Result<BTreeMap<String, String>> {
    let mut names = BTreeMap::new();
    if source_table_exists(src, "devices")? {
        let cols: BTreeSet<String> = source_table_columns(src, "devices")?.into_iter().collect();
        if cols.contains("id") && cols.contains("name") {
            let mut stmt = src.prepare("SELECT id, name FROM devices")?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                let name: String = row.get(1)?;
                if !id.is_empty() && !name.is_empty() {
                    names.insert(id, name);
                }
            }
        }
    }
    if source_table_exists(src, "sessions")? {
        let cols: BTreeSet<String> = source_table_columns(src, "sessions")?.into_iter().collect();
        if cols.contains("device") && cols.contains("device_name") {
            let mut stmt = src.prepare(
                "SELECT DISTINCT device, device_name FROM sessions WHERE device IS NOT NULL AND device_name IS NOT NULL",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                let name: String = row.get(1)?;
                if !id.is_empty() && !name.is_empty() {
                    names.entry(id).or_insert(name);
                }
            }
        }
    }
    Ok(names)
}

/// Migrates a v26 (or earlier v2) SQLite database into `target` without modifying `source_path`.
pub fn migrate_v2_db(source_path: &Path, target: &RusqliteMeta) -> Result<MigrateV2Stats> {
    if !source_path.is_file() {
        bail!("source database does not exist: {}", source_path.display());
    }
    let src = Connection::open_with_flags(
        source_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .with_context(|| format!("opening source database read-only: {}", source_path.display()))?;
    src.execute_batch("PRAGMA query_only = ON;")?;

    let legacy_names = read_legacy_device_names(&src)?;

    let mut stats = MigrateV2Stats::default();
    target.tx(|tx| {
        // Defer FK enforcement during table-by-table copy so self-referential/cross-table
        // legacy rows import cleanly in any order, then verify FK integrity on commit.
        stats.streams = copy_table_intersection(&src, tx, "streams")?;
        stats.segments = copy_table_intersection(&src, tx, "segments")?;
        stats.tail_chunks = copy_table_intersection(&src, tx, "tail_chunks")?;
        stats.documents = copy_table_intersection(&src, tx, "documents")?;
        stats.sessions = copy_table_intersection(&src, tx, "sessions")?;
        let _ = copy_table_intersection(&src, tx, "session_links")?;
        let _ = copy_table_intersection(&src, tx, "hidden_sessions")?;
        let _ = copy_table_intersection(&src, tx, "session_hidden")?;
        let _ = copy_table_intersection(&src, tx, "published_projects")?;
        // Read legacy SQL `published_projects` rows (if any) into `settings["published_projects"]`.
        if source_table_exists(&src, "published_projects")? {
            let cols = source_table_columns(&src, "published_projects")?;
            let col_opt = cols
                .iter()
                .find(|c| c.as_str() == "project_key")
                .or_else(|| cols.iter().find(|c| c.as_str() == "project"));
            if let Some(col) = col_opt {
                let mut set = pika_core::catalog::get_published_projects(tx)?;
                let mut stmt = src.prepare(&format!("SELECT \"{col}\" FROM published_projects"))?;
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    if let Ok(v) = row.get::<_, String>(0)
                        && !v.trim().is_empty()
                    {
                        set.insert(v);
                    }
                }
                pika_core::catalog::set_published_projects(tx, &set)?;
            }
        }
        let _ = copy_table_intersection(&src, tx, "herder_runs")?;
        let _ = copy_table_intersection(&src, tx, "herder_run_sessions")?;
        stats.memory_scopes = copy_table_intersection(&src, tx, "memory_scopes")?;
        stats.memory_notes = copy_table_intersection(&src, tx, "memory_notes")?;
        stats.memory_revisions = copy_table_intersection(&src, tx, "memory_revisions")?;
        let _ = copy_table_intersection(&src, tx, "memory_batches")?;
        stats.nodes = copy_table_intersection(&src, tx, "nodes")?;

        if !legacy_names.is_empty() {
            let mut merged: BTreeMap<String, String> =
                get_blob_setting(tx, "legacy_device_names")?
                    .and_then(|b| serde_json::from_slice(&b).ok())
                    .unwrap_or_default();
            for (k, v) in &legacy_names {
                merged.entry(k.clone()).or_insert_with(|| v.clone());
            }
            set_blob_setting(tx, "legacy_device_names", &serde_json::to_vec(&merged)?)?;
            stats.legacy_devices = legacy_names.len();
        }
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        pika_core::catalog::upgrade_rfc008_data_tx(tx, now_ms)?;
        Ok(())
    })?;

    Ok(stats)
}
