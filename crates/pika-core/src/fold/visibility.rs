use std::collections::HashSet;

use anyhow::anyhow;
use serde_json::Value;

use super::parse::{MEMORY_DREAM_AGENT_TYPE, str_field};
use crate::pdx::SessionFoldCheckpoint;
use crate::search_seam;
use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx};
use crate::{CoreError, CoreResult};

pub(super) fn dream_link_json(link_json: Option<&str>) -> bool {
    link_json
        .and_then(|l| serde_json::from_str::<Value>(l).ok())
        .and_then(|v| str_field(&v, "agentType").map(str::to_owned))
        .as_deref()
        == Some(MEMORY_DREAM_AGENT_TYPE)
}

fn session_node_info(tx: &dyn MetaRead, id: &str) -> CoreResult<Option<(i64, Option<String>)>> {
    Ok(tx.query_opt_map(
        "SELECT sid, parent_session_id FROM sessions WHERE id = ?1",
        sql_params!(id),
        |r| Ok((r.col(0)?, r.col(1)?)),
    )?)
}

fn has_dream_link(tx: &dyn MetaRead, sid: i64) -> CoreResult<bool> {
    Ok(tx.exists(
        "SELECT 1 FROM session_links WHERE sid = ?1 AND agent_type = ?2",
        sql_params!(sid, MEMORY_DREAM_AGENT_TYPE),
    )?)
}

pub(super) fn is_in_session_dream(tx: &dyn MetaRead, sid: i64) -> CoreResult<bool> {
    Ok(tx.exists("SELECT 1 FROM session_dream WHERE sid = ?1", sql_params!(sid))?)
}

pub(super) fn is_dream_or_dream_ancestor(
    tx: &dyn MetaRead,
    fold: &SessionFoldCheckpoint,
) -> CoreResult<bool> {
    if dream_link_json(fold.link.as_deref()) {
        return Ok(true);
    }
    let Some(mut cur) = fold
        .parent_session_id
        .clone()
        .filter(|p| p != &fold.session_id)
    else {
        return Ok(false);
    };
    let mut seen = HashSet::new();
    while seen.insert(cur.clone()) {
        let Some((psid, next_parent)) = session_node_info(tx, &cur)? else {
            break;
        };
        if is_in_session_dream(tx, psid)? || has_dream_link(tx, psid)? {
            return Ok(true);
        }
        match next_parent {
            Some(np) if np != fold.session_id => cur = np,
            _ => break,
        }
    }
    Ok(false)
}

/// Refreshes `session_hidden` and `session_dream` for `session_id` and all its recorded
/// descendants inside `Meta::tx`. Cycle-safe.
/// - Entering `session_dream` calls `search_seam::retract_dream_upto(tx, sid, last_seq, now_ms)`
///   inclusively (never using `u32::MAX`).
/// - Leaving `session_dream` deletes from `session_dream` while preserving `index_dead_upto`.
pub fn refresh_hidden_and_dream(
    tx: &mut dyn MetaTx,
    session_id: &str,
    now_ms: i64,
) -> CoreResult<()> {
    let has_any = tx
        .query_scalar::<bool>(
            "SELECT EXISTS(SELECT 1 FROM hidden_sessions)
                 OR EXISTS(SELECT 1 FROM session_hidden)
                 OR EXISTS(SELECT 1 FROM session_dream)
                 OR EXISTS(SELECT 1 FROM session_links WHERE agent_type = ?1)",
            sql_params!(MEMORY_DREAM_AGENT_TYPE),
        )?
        .unwrap_or(false);
    if !has_any {
        return Ok(());
    }

    let is_flagged = |tx: &dyn MetaRead, id: &str| -> CoreResult<bool> {
        Ok(tx.exists("SELECT 1 FROM hidden_sessions WHERE id = ?1", sql_params!(id))?)
    };

    let Some((_, parent)) = session_node_info(tx, session_id)? else {
        return Ok(());
    };

    let mut inherited_hidden = false;
    let mut inherited_dream = false;
    if let Some(mut cur) = parent.filter(|p| p != session_id) {
        let mut seen = HashSet::new();
        while seen.insert(cur.clone()) {
            let Some((psid, next_parent)) = session_node_info(tx, &cur)? else {
                break;
            };
            if has_dream_link(tx, psid)? {
                inherited_dream = true;
                inherited_hidden = true;
                break;
            }
            if is_flagged(tx, &cur)? {
                inherited_hidden = true;
            }
            match next_parent {
                Some(np) => cur = np,
                None => break,
            }
        }
    }

    let mut seen = HashSet::new();
    let mut stack = vec![(session_id.to_owned(), inherited_hidden, inherited_dream)];
    while let Some((id, anc_hidden, anc_dream)) = stack.pop() {
        if !seen.insert(id.clone()) {
            continue;
        }
        let Some((sid, _)) = session_node_info(tx, &id)? else {
            continue;
        };
        let in_dream = anc_dream || has_dream_link(tx, sid)?;
        let hidden = anc_hidden || in_dream || is_flagged(tx, &id)?;

        tx.execute(
            if hidden {
                "INSERT OR IGNORE INTO session_hidden (sid) VALUES (?1)"
            } else {
                "DELETE FROM session_hidden WHERE sid = ?1"
            },
            sql_params!(sid),
        )?;

        let was_dream = is_in_session_dream(tx, sid)?;
        if in_dream && !was_dream {
            tx.execute(
                "INSERT OR IGNORE INTO session_dream (sid) VALUES (?1)",
                sql_params!(sid),
            )?;
            let line_count = tx
                .query_scalar::<i64>(
                    "SELECT MAX(
                        COALESCE((SELECT line_count FROM streams WHERE id = ?1), 0),
                        COALESCE((SELECT entry_count FROM sessions WHERE sid = ?1), 0)
                     )",
                    sql_params!(sid),
                )?
                .unwrap_or(0);
            if line_count > 0 {
                let sid_u32 = u32::try_from(sid)
                    .map_err(|_| CoreError::Internal(anyhow!("sid {sid} exceeds u32")))?;
                let safe_seq = u32::try_from(line_count - 1).unwrap_or(u32::MAX - 1).min(u32::MAX - 1);
                search_seam::retract_dream_upto(tx, sid_u32, safe_seq, now_ms)?;
            }
        } else if !in_dream && was_dream {
            tx.execute("DELETE FROM session_dream WHERE sid = ?1", sql_params!(sid))?;
        }

        for child_id in tx.query_col::<String>(
            "SELECT id FROM sessions WHERE parent_session_id = ?1",
            sql_params!(&id),
        )? {
            stack.push((child_id, hidden, in_dream));
        }
    }
    Ok(())
}
