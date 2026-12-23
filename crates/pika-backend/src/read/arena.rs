//! Owner-only private Foreman Arena history and overall Elo rankings (`GET /api/v1/arena/matches`).
//!
//! Reads the derived `session_arena_matches` projection populated during session `fold` and
//! `reindex` using bounded (`LIMIT 500`) SQLite keyset scans — zero `.pjl`/R2 object access,
//! identical across native `pika-server` and Cloudflare `PikaDO` (`wasm32-unknown-unknown`).
//!
//! Active-branch replay happens per-session during `fold` (and `reindex`); this handler
//! deduplicates fork copies across sessions (highest phase progress wins, tie-breaking on
//! lexicographically smallest coordinator `sessionId`), computes overall Elo rankings oldest-first
//! on the initial page only, and fetches `match_json` + live `sessions.project` exclusively for
//! the winning rows on the requested page.

use std::collections::HashMap;

use pika_core::arena::{ArenaMatch, ArenaRanking, ProjectedArenaMatch, compute_arena_rankings};
use pika_core::sql_params;
use pika_core::traits::{Meta, MetaReadExt, SqlVal};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::{Page, ReadError, bad_read, cursor_int, cursor_str, decode_cursor, encode_cursor};

pub const ARENA_DEFAULT_LIMIT: i64 = 50;
pub const ARENA_MAX_LIMIT: i64 = 100;
const ARENA_SCAN_PAGE_LIMIT: i64 = 500;

#[derive(Debug, Clone, Default)]
pub struct ArenaMatchesQuery {
    pub limit: Option<i64>,
    pub cursor: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaPage {
    #[serde(flatten)]
    pub matches: Page<ArenaMatch>,
    /// Overall standings across the entire deduplicated history, returned ONLY on the initial page
    /// (when `cursor` is omitted).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rankings: Option<Vec<ArenaRanking>>,
}

/// Strictly validates an opaque base64url Arena pagination cursor (`[started_ms, match_id]`).
pub fn parse_arena_cursor(raw: &str) -> Result<(i64, String), ReadError> {
    let vals = decode_cursor(raw)?;
    if vals.len() != 2 {
        return Err(bad_read("invalid cursor"));
    }
    Ok((cursor_int(&vals, 0)?, cursor_str(&vals, 1)?.to_owned()))
}

struct CompactArenaRow {
    sid: i64,
    session_id: String,
    match_id: String,
    started_ms: i64,
    phase_rank: i64,
    verdict: Option<String>,
    a_provider: Option<String>,
    a_model_id: Option<String>,
    b_provider: Option<String>,
    b_model_id: Option<String>,
}

pub fn handle_arena_matches<M: Meta>(
    meta: &M,
    query: ArenaMatchesQuery,
) -> Result<ArenaPage, ReadError> {
    let limit = query
        .limit
        .unwrap_or(ARENA_DEFAULT_LIMIT)
        .clamp(1, ARENA_MAX_LIMIT);
    let after = query
        .cursor
        .as_deref()
        .map(parse_arena_cursor)
        .transpose()?;

    meta.read(|tx| {
        // 1. Bounded LIMIT 500 keyset scan over compact columns only (no `match_json` blobs!).
        let mut best: HashMap<String, CompactArenaRow> = HashMap::new();
        let mut scan_cursor: Option<(i64, String)> = None;
        loop {
            let page_rows = match &scan_cursor {
                None => tx.query_map(
                    "SELECT m.sid, s.id, m.match_id, m.started_ms, m.phase_rank, \
                            m.rated_verdict, m.rated_a_provider, m.rated_a_model, \
                            m.rated_b_provider, m.rated_b_model \
                     FROM session_arena_matches m \
                     JOIN sessions s ON s.sid = m.sid \
                     ORDER BY m.sid ASC, m.match_id ASC \
                     LIMIT ?1",
                    sql_params!(ARENA_SCAN_PAGE_LIMIT),
                    |row| {
                        Ok(CompactArenaRow {
                            sid: row.get_i64(0)?,
                            session_id: row.get_str(1)?.to_owned(),
                            match_id: row.get_str(2)?.to_owned(),
                            started_ms: row.get_i64(3)?,
                            phase_rank: row.get_i64(4)?,
                            verdict: row.get_opt_str(5)?.map(str::to_owned),
                            a_provider: row.get_opt_str(6)?.map(str::to_owned),
                            a_model_id: row.get_opt_str(7)?.map(str::to_owned),
                            b_provider: row.get_opt_str(8)?.map(str::to_owned),
                            b_model_id: row.get_opt_str(9)?.map(str::to_owned),
                        })
                    },
                )?,
                Some((last_sid, last_mid)) => tx.query_map(
                    "SELECT m.sid, s.id, m.match_id, m.started_ms, m.phase_rank, \
                            m.rated_verdict, m.rated_a_provider, m.rated_a_model, \
                            m.rated_b_provider, m.rated_b_model \
                     FROM session_arena_matches m \
                     JOIN sessions s ON s.sid = m.sid \
                     WHERE m.sid > ?1 OR (m.sid = ?1 AND m.match_id > ?2) \
                     ORDER BY m.sid ASC, m.match_id ASC \
                     LIMIT ?3",
                    &[
                        SqlVal::Int(*last_sid),
                        SqlVal::Text(last_mid.clone()),
                        SqlVal::Int(ARENA_SCAN_PAGE_LIMIT),
                    ],
                    |row| {
                        Ok(CompactArenaRow {
                            sid: row.get_i64(0)?,
                            session_id: row.get_str(1)?.to_owned(),
                            match_id: row.get_str(2)?.to_owned(),
                            started_ms: row.get_i64(3)?,
                            phase_rank: row.get_i64(4)?,
                            verdict: row.get_opt_str(5)?.map(str::to_owned),
                            a_provider: row.get_opt_str(6)?.map(str::to_owned),
                            a_model_id: row.get_opt_str(7)?.map(str::to_owned),
                            b_provider: row.get_opt_str(8)?.map(str::to_owned),
                            b_model_id: row.get_opt_str(9)?.map(str::to_owned),
                        })
                    },
                )?,
            };

            let fetched = page_rows.len();
            if let Some(last) = page_rows.last() {
                scan_cursor = Some((last.sid, last.match_id.clone()));
            }
            for next in page_rows {
                let replace = best.get(&next.match_id).is_none_or(|cur| {
                    next.phase_rank > cur.phase_rank
                        || (next.phase_rank == cur.phase_rank
                            && next.session_id < cur.session_id)
                });
                if replace {
                    best.insert(next.match_id.clone(), next);
                }
            }
            if (fetched as i64) < ARENA_SCAN_PAGE_LIMIT {
                break;
            }
        }

        // 2. Sort deduplicated matches newest first: (started_ms DESC, match_id DESC).
        let mut rows: Vec<CompactArenaRow> = best.into_values().collect();
        rows.sort_by(|a, b| (b.started_ms, &b.match_id).cmp(&(a.started_ms, &a.match_id)));

        // 3. Initial page carries overall Elo rankings replayed oldest-first across ALL matches.
        let rankings = after.is_none().then(|| {
            compute_arena_rankings(rows.iter().rev().filter_map(|r| {
                Some((
                    r.a_provider.as_deref()?,
                    r.a_model_id.as_deref()?,
                    r.b_provider.as_deref()?,
                    r.b_model_id.as_deref()?,
                    r.verdict.as_deref()?,
                ))
            }))
        });

        // 4. Apply opaque keyset cursor and slice page.
        if let Some((cur_ms, ref cur_id)) = after {
            rows.retain(|r| (r.started_ms, r.match_id.as_str()) < (cur_ms, cur_id.as_str()));
        }
        let limit_usize = usize::try_from(limit).unwrap_or(ARENA_DEFAULT_LIMIT as usize);
        let more = rows.len() > limit_usize;
        rows.truncate(limit_usize);
        let next_cursor = if more {
            rows.last()
                .map(|last| encode_cursor(&[json!(last.started_ms), json!(last.match_id)]))
        } else {
            None
        };

        // 5. Fetch `match_json` + live `sessions.project` ONLY for the <= 100 winning page items.
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let Some(detail) = tx.query_opt(
                "SELECT m.match_json, s.project \
                 FROM session_arena_matches m \
                 JOIN sessions s ON s.sid = m.sid \
                 WHERE m.sid = ?1 AND m.match_id = ?2 \
                 LIMIT 1",
                &[SqlVal::Int(row.sid), SqlVal::Text(row.match_id.clone())],
            )?
            else {
                continue;
            };
            let match_json = detail.get_str(0)?;
            let project = detail.get_opt_str(1)?.map(str::to_owned);
            let projected: ProjectedArenaMatch = serde_json::from_str(match_json)?;
            items.push(projected.into_wire(row.session_id, project));
        }

        Ok(ArenaPage {
            matches: Page { items, next_cursor },
            rankings,
        })
    })
    .map_err(ReadError::from_err)
}
