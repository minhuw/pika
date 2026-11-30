//! Extension usage aggregate over `tool_day` and `session_commands`.

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{Connection, params};
use serde::Serialize;

use super::{Params, ReadResult, ApiReadResult, bad};
use crate::meta::RusqliteMeta;
use crate::util::now_ms;

const DAY_MS: i64 = 86_400_000;
pub const DEFAULT_DAYS: i64 = 90;
pub const MAX_DAYS: i64 = 3650;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolUsage {
    pub name: String,
    pub calls: i64,
    pub sessions: i64,
    pub errors: i64,
    pub last_at: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandUsage {
    pub command: String,
    pub kind: String,
    pub extension: Option<String>,
    pub uses: i64,
    pub sessions: i64,
    pub last_at: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct ExtensionUsage {
    pub days: i64,
    /// Unix milliseconds: tool calls and commands at or after it count.
    pub since: i64,
    pub tools: Vec<ToolUsage>,
    pub commands: Vec<CommandUsage>,
}

pub fn extension_usage(meta: &RusqliteMeta, p: &Params) -> ApiReadResult<ExtensionUsage> {
    Ok(meta.with_reader(|conn| Ok(at_time(conn, p, now_ms())?))?)
}

pub fn at_time(conn: &Connection, p: &Params, now: i64) -> ReadResult<ExtensionUsage> {
    let days = match p.0.get("days").map(String::as_str) {
        None => DEFAULT_DAYS,
        Some(raw) => raw
            .parse::<i64>()
            .ok()
            .filter(|d| raw.bytes().all(|b| b.is_ascii_digit()) && (1..=MAX_DAYS).contains(d))
            .ok_or_else(|| bad(format!("days must be an integer from 1 to {MAX_DAYS}")))?,
    };
    let since = now - days * DAY_MS;
    let since_day = since.div_euclid(DAY_MS) * DAY_MS;
    let tx = conn.unchecked_transaction()?;

    // Filter tool_day by exact `last_at >= since` / `day >= since_day` matching tool calls in the window.
    let mut tools = tx
        .prepare_cached(
            "SELECT name, SUM(calls), COUNT(DISTINCT sid), SUM(errors), MAX(last_at)
             FROM tool_day
             WHERE day >= ?1 AND last_at >= ?2
             GROUP BY name",
        )?
        .query_map(params![since_day, since], |r| {
            Ok(ToolUsage {
                name: r.get(0)?,
                calls: r.get(1)?,
                sessions: r.get(2)?,
                errors: r.get(3)?,
                last_at: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    tools.sort_by(|a, b| b.calls.cmp(&a.calls).then_with(|| a.name.cmp(&b.name)));

    let rows = tx
        .prepare_cached(
            "SELECT sid, ts, command, kind, extension
             FROM session_commands
             WHERE ts >= ?1",
        )?
        .query_map([since], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, Option<String>>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut groups: BTreeMap<(String, String, Option<String>), (i64, BTreeSet<i64>, i64)> =
        BTreeMap::new();
    for (sid, ts, command, kind, extension) in rows {
        let group = groups.entry((command, kind, extension)).or_default();
        group.0 += 1;
        group.1.insert(sid);
        group.2 = group.2.max(ts);
    }
    tx.finish()?;

    let mut commands: Vec<_> = groups
        .into_iter()
        .map(|((command, kind, extension), (uses, sessions, last_at))| CommandUsage {
            command,
            kind,
            extension,
            uses,
            sessions: sessions.len() as i64,
            last_at: Some(last_at),
        })
        .collect();
    commands.sort_by(|a, b| b.uses.cmp(&a.uses));

    Ok(ExtensionUsage {
        days,
        since,
        tools,
        commands,
    })
}
