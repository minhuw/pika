//! Nodes, join tickets, PKCE authorization codes, unified rate limits, pending node deletes,
//! owner tokens, WebSocket hibernation channels, and unified relay presence state.

use std::collections::BTreeSet;

use anyhow::Result;

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx};
use crate::ws_state::{NodeChannelRow, OfflineOwnerRow, RelayPresenceRow};

use super::BoundedSweepResult;
use super::macros::encode_u64_as_i64;

/// Default bounded batch size for [`sweep_expired_archived_project_rooms_bounded`] (`RFC-010` §4.1.3).
pub const DEFAULT_SWEEP_ARCHIVED_ROOMS_LIMIT: usize = 64;

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct OwnerTokenRow => "owner_tokens" (insert) {
        pub id: String,
        pub name: String,
        pub token_hash: String,
        pub created_at: i64,
        pub last_seen_at: Option<i64>,
        pub last_ip: Option<String>,
        /// `NULL` for a full owner token, `'phone'` for a phone token.
        pub scope: Option<String>
    }
}

pub fn insert_owner_token(tx: &mut dyn MetaTx, row: &OwnerTokenRow) -> Result<()> {
    row.insert(tx)
}

pub fn get_owner_token_by_hash(r: &dyn MetaRead, token_hash: &str) -> Result<Option<OwnerTokenRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE token_hash = ?1",
            OwnerTokenRow::COLS,
            OwnerTokenRow::TABLE,
        ),
        sql_params!(token_hash),
        OwnerTokenRow::from_row,
    )
}

pub fn delete_owner_token(tx: &mut dyn MetaTx, id: &str) -> Result<usize> {
    tx.execute("DELETE FROM owner_tokens WHERE id = ?1", sql_params!(id))
}

pub fn touch_owner_token(
    tx: &mut dyn MetaTx,
    id: &str,
    last_seen_at: i64,
    last_ip: Option<&str>,
) -> Result<()> {
    tx.execute(
        "UPDATE owner_tokens SET last_seen_at = ?2, last_ip = COALESCE(?3, last_ip) WHERE id = ?1",
        sql_params!(id, last_seen_at, last_ip),
    )?;
    Ok(())
}

// ============================================================================
// PKCE Authorization Codes
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct PkceCodeRow => "pkce_codes" {
        pub code_hash: String,
        pub redirect_uri: String,
        pub code_challenge: String,
        pub code_challenge_method: String,
        pub client_name: String,
        pub issue_local_join_ticket: bool,
        pub created_at: i64,
        pub expires_at: i64,
    }
}

pub fn insert_pkce_code(tx: &mut dyn MetaTx, row: &PkceCodeRow) -> Result<()> {
    tx.execute(
        &format!(
            "INSERT OR REPLACE INTO {} ({}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            PkceCodeRow::TABLE,
            PkceCodeRow::COLS,
        ),
        sql_params!(
            &row.code_hash,
            &row.redirect_uri,
            &row.code_challenge,
            &row.code_challenge_method,
            &row.client_name,
            row.issue_local_join_ticket,
            row.created_at,
            row.expires_at,
        ),
    )?;
    Ok(())
}

pub fn take_pkce_code(tx: &mut dyn MetaTx, code_hash: &str) -> Result<Option<PkceCodeRow>> {
    let row = tx.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE code_hash = ?1",
            PkceCodeRow::COLS,
            PkceCodeRow::TABLE,
        ),
        sql_params!(code_hash),
        PkceCodeRow::from_row,
    )?;
    if row.is_some() {
        tx.execute("DELETE FROM pkce_codes WHERE code_hash = ?1", sql_params!(code_hash))?;
    }
    Ok(row)
}

pub fn prune_expired_pkce_codes(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    tx.execute("DELETE FROM pkce_codes WHERE expires_at <= ?1", sql_params!(now_ms))
}

// ============================================================================
// Unified Fixed-Window Rate Limits
// ============================================================================

sql_table_row! {
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub struct RateLimitRow => "rate_limits" {
        pub count: i64,
        pub window_start_ms: i64,
    }
}

pub fn get_rate_limit(r: &dyn MetaRead, key: &str) -> Result<Option<RateLimitRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE key = ?1",
            RateLimitRow::COLS,
            RateLimitRow::TABLE,
        ),
        sql_params!(key),
        RateLimitRow::from_row,
    )
}

/// Checks if `key` is currently rate-limited without consuming a token.
/// Returns `Some(remaining_ms)` when `count >= max_count` inside the active window.
pub fn check_rate_limit(
    r: &dyn MetaRead,
    key: &str,
    now_ms: i64,
    window_ms: i64,
    max_count: i64,
) -> Result<Option<i64>> {
    let Some(row) = get_rate_limit(r, key)? else {
        return Ok(None);
    };
    let elapsed = now_ms.saturating_sub(row.window_start_ms);
    if elapsed >= window_ms || row.count < max_count {
        return Ok(None);
    }
    Ok(Some(window_ms.saturating_sub(elapsed).max(1)))
}

/// Increments `key` in a fixed window (starting a fresh window if missing or expired).
/// Returns the updated `(count, window_start_ms)`.
pub fn record_rate_limit_hit(
    tx: &mut dyn MetaTx,
    key: &str,
    now_ms: i64,
    window_ms: i64,
) -> Result<RateLimitRow> {
    let next = match get_rate_limit(tx, key)? {
        Some(row) if now_ms.saturating_sub(row.window_start_ms) < window_ms => RateLimitRow {
            count: row.count.saturating_add(1),
            window_start_ms: row.window_start_ms,
        },
        _ => RateLimitRow {
            count: 1,
            window_start_ms: now_ms,
        },
    };
    tx.execute(
        "INSERT INTO rate_limits (key, count, window_start_ms)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET count = excluded.count, window_start_ms = excluded.window_start_ms",
        sql_params!(key, next.count, next.window_start_ms),
    )?;
    Ok(next)
}

/// Atomically checks and consumes 1 token for `key`.
/// Returns `Ok(None)` if allowed, or `Ok(Some(remaining_ms))` if limited.
pub fn consume_rate_limit(
    tx: &mut dyn MetaTx,
    key: &str,
    now_ms: i64,
    window_ms: i64,
    max_count: i64,
) -> Result<Option<i64>> {
    if let Some(remaining) = check_rate_limit(tx, key, now_ms, window_ms, max_count)? {
        return Ok(Some(remaining));
    }
    record_rate_limit_hit(tx, key, now_ms, window_ms)?;
    Ok(None)
}

pub fn delete_rate_limit(tx: &mut dyn MetaTx, key: &str) -> Result<usize> {
    tx.execute("DELETE FROM rate_limits WHERE key = ?1", sql_params!(key))
}

pub fn prune_rate_limits_with_prefix(
    tx: &mut dyn MetaTx,
    prefix_like: &str,
    cutoff_ms: i64,
) -> Result<usize> {
    tx.execute(
        "DELETE FROM rate_limits WHERE key LIKE ?1 AND window_start_ms <= ?2",
        sql_params!(prefix_like, cutoff_ms),
    )
}

// ============================================================================
// Node Channels & Unified Relay Presence
// ============================================================================

sql_table_row! {
    impl NodeChannelRow => "node_channels" (upsert(channel)) {
        channel,
        node_id,
        node_conn_id,
        client_conn_id,
        owner_session_hash,
        owner_token_id,
        created_at { immutable },
        last_seen_at,
    }
}

pub fn upsert_node_channel(tx: &mut dyn MetaTx, row: &NodeChannelRow) -> Result<()> {
    row.upsert(tx)
}

pub fn get_node_channel(r: &dyn MetaRead, channel: &str) -> Result<Option<NodeChannelRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE channel = ?1",
            NodeChannelRow::COLS,
            NodeChannelRow::TABLE,
        ),
        sql_params!(channel),
        NodeChannelRow::from_row,
    )
}

pub fn delete_node_channel(tx: &mut dyn MetaTx, channel: &str) -> Result<usize> {
    tx.execute("DELETE FROM node_channels WHERE channel = ?1", sql_params!(channel))
}

pub fn delete_node_channels_for_conn(tx: &mut dyn MetaTx, conn_id: &str) -> Result<usize> {
    tx.execute(
        "DELETE FROM node_channels WHERE node_conn_id = ?1 OR client_conn_id = ?1",
        sql_params!(conn_id),
    )
}

pub fn channels_for_owner_token(r: &dyn MetaRead, owner_token_id: &str) -> Result<Vec<NodeChannelRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE owner_token_id = ?1",
            NodeChannelRow::COLS,
            NodeChannelRow::TABLE,
        ),
        sql_params!(owner_token_id),
        NodeChannelRow::from_row,
    )
}

sql_table_row! {
    impl RelayPresenceRow => "relay_presence" (upsert(session_id)) {
        session_id,
        node_id,
        conn_id,
        token_hash,
        host,
        name,
        title,
        cwd,
        project,
        model,
        busy,
        pi_version,
        connected_at { immutable },
        state_since,
        last_seen_at,
        remembered_until_ms,
        remembered_seq {
            decode = |c| Ok(c.take::<i64>()?.max(0) as u64),
            encode = encode_u64_as_i64,
        },
    }
}

pub fn upsert_relay_presence(tx: &mut dyn MetaTx, row: &RelayPresenceRow) -> Result<()> {
    row.upsert(tx)
}

pub fn get_relay_presence(r: &dyn MetaRead, session_id: &str) -> Result<Option<RelayPresenceRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE session_id = ?1",
            RelayPresenceRow::COLS,
            RelayPresenceRow::TABLE,
        ),
        sql_params!(session_id),
        RelayPresenceRow::from_row,
    )
}

pub fn mark_relay_presence_offline(
    tx: &mut dyn MetaTx,
    session_id: &str,
    node_id: &str,
    until_ms: i64,
    seq: u64,
) -> Result<()> {
    tx.execute(
        "INSERT INTO relay_presence (session_id, node_id, conn_id, remembered_until_ms, remembered_seq)
         VALUES (?1, ?2, NULL, ?3, ?4)
         ON CONFLICT(session_id) DO UPDATE SET
            node_id = excluded.node_id,
            conn_id = NULL,
            remembered_until_ms = excluded.remembered_until_ms,
            remembered_seq = excluded.remembered_seq",
        sql_params!(session_id, node_id, until_ms, seq as i64),
    )?;
    Ok(())
}

pub fn mark_relay_conn_offline(tx: &mut dyn MetaTx, conn_id: &str) -> Result<usize> {
    tx.execute(
        "UPDATE relay_presence SET conn_id = NULL WHERE conn_id = ?1",
        sql_params!(conn_id),
    )
}

pub fn delete_relay_presence(tx: &mut dyn MetaTx, session_id: &str) -> Result<usize> {
    tx.execute("DELETE FROM relay_presence WHERE session_id = ?1", sql_params!(session_id))
}

pub fn online_conns_for_token_hash(r: &dyn MetaRead, token_hash: &str) -> Result<Vec<String>> {
    r.query_col(
        "SELECT DISTINCT conn_id FROM relay_presence WHERE token_hash = ?1 AND conn_id IS NOT NULL",
        sql_params!(token_hash),
    )
}

sql_table_row! {
    impl OfflineOwnerRow => "relay_presence" {
        session_id,
        node_id,
        until_ms { col = "remembered_until_ms" },
        seq {
            col = "remembered_seq",
            decode = |c| Ok(c.take::<i64>()?.max(0) as u64),
        },
    }
}

pub fn list_relay_remembered(r: &dyn MetaRead) -> Result<Vec<OfflineOwnerRow>> {
    r.query_map(
        &format!(
            "SELECT {}
             FROM {}
             WHERE remembered_until_ms > 0
             ORDER BY remembered_seq ASC, session_id ASC",
            OfflineOwnerRow::COLS,
            OfflineOwnerRow::TABLE,
        ),
        &[],
        OfflineOwnerRow::from_row,
    )
}

pub fn prune_relay_remembered(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    tx.execute(
        "DELETE FROM relay_presence
         WHERE conn_id IS NULL
           AND remembered_until_ms <= ?1
           AND NOT EXISTS (
               SELECT 1 FROM relay_mailbox m WHERE m.session_id = relay_presence.session_id
           )",
        sql_params!(now_ms),
    )
}

/// Sweeps up to `limit` `kind = 'project'` rooms whose `archived_at IS NOT NULL AND
/// archived_at <= cutoff_ms` (30-day retention window per RFC-008 §4.2.3; bounded per RFC-010 §4.1.3),
/// returning the names of the rooms removed for the `room_updated` frames.
pub fn sweep_expired_archived_project_rooms_with_deleted(
    tx: &mut dyn MetaTx,
    cutoff_ms: i64,
    limit: usize,
) -> Result<(BoundedSweepResult, BTreeSet<String>)> {
    let lim = limit.max(1);
    let fetch_lim = i64::try_from(lim.saturating_add(1)).unwrap_or(i64::MAX);
    let mut names: Vec<String> = tx.query_col(
        "SELECT name FROM relay_rooms
         WHERE kind = 'project' AND archived_at IS NOT NULL AND archived_at <= ?1
         ORDER BY archived_at ASC, name ASC
         LIMIT ?2",
        sql_params!(cutoff_ms, fetch_lim),
    )?;
    let has_more = names.len() > lim;
    if has_more {
        names.truncate(lim);
    }
    let mut deleted = 0usize;
    let mut deleted_rooms = BTreeSet::new();
    for name in names {
        let p = sql_params!(&name);
        tx.execute("DELETE FROM relay_cloud_deliveries WHERE room = ?1", p)?;
        tx.execute("DELETE FROM relay_room_messages WHERE room = ?1", p)?;
        tx.execute("DELETE FROM relay_room_members WHERE room = ?1", p)?;
        deleted += tx.execute("DELETE FROM relay_rooms WHERE name = ?1", p)?;
        crate::gc::delete_room_memory_scope(tx, &name)?;
        deleted_rooms.insert(name);
    }
    Ok((
        BoundedSweepResult {
            count: deleted,
            has_more,
        },
        deleted_rooms,
    ))
}

pub fn sweep_expired_archived_project_rooms_bounded(
    tx: &mut dyn MetaTx,
    cutoff_ms: i64,
    limit: usize,
) -> Result<BoundedSweepResult> {
    Ok(sweep_expired_archived_project_rooms_with_deleted(tx, cutoff_ms, limit)?.0)
}

/// Sweeps up to [`DEFAULT_SWEEP_ARCHIVED_ROOMS_LIMIT`] (`64`) expired archived project rooms.
pub fn sweep_expired_archived_project_rooms(tx: &mut dyn MetaTx, cutoff_ms: i64) -> Result<usize> {
    Ok(sweep_expired_archived_project_rooms_bounded(
        tx,
        cutoff_ms,
        DEFAULT_SWEEP_ARCHIVED_ROOMS_LIMIT,
    )?
    .count)
}

// ============================================================================
// RFC-004 v2 Nodes, Join Tickets, & Pending Node Deletes
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct NodeRow => "nodes" (insert) {
        pub id: String,
        pub name: String,
        pub token_hash: String,
        pub read_access: bool,
        pub public_key: Option<String>,
        pub created_at: i64,
        pub last_seen_at: Option<i64>,
        pub last_host: Option<String>,
    }
}

pub fn insert_node(tx: &mut dyn MetaTx, node: &NodeRow) -> Result<()> {
    node.insert(tx)
}

pub fn get_node_by_id(r: &dyn MetaRead, id: &str) -> Result<Option<NodeRow>> {
    r.query_opt_map(
        &format!("SELECT {} FROM {} WHERE id = ?1", NodeRow::COLS, NodeRow::TABLE),
        sql_params!(id),
        NodeRow::from_row,
    )
}

pub fn get_node_by_token_hash(r: &dyn MetaRead, token_hash: &str) -> Result<Option<NodeRow>> {
    r.query_opt_map(
        &format!("SELECT {} FROM {} WHERE token_hash = ?1", NodeRow::COLS, NodeRow::TABLE),
        sql_params!(token_hash),
        NodeRow::from_row,
    )
}

/// Deletes what the cloud side keeps for a node that is being deleted: its token is revoked, so no
/// event of it can be replayed and no session of it can post. Inbox rows whose wake is still due stay
/// until they are delivered. `agent_reads` stays too: its revisions are `MAX + 1`, and without the
/// newest row a revision that clients have already passed would be given out again.
pub fn delete_node_cloud_state_tx(tx: &mut dyn MetaTx, node_id: &str) -> Result<()> {
    for sql in [
        "DELETE FROM bot_node_epoch_acks WHERE node_id = ?1",
        "DELETE FROM cloud_agent_turn_bindings WHERE node_id = ?1",
        "DELETE FROM cloud_agent_session_watermarks WHERE node_id = ?1",
        "DELETE FROM relay_boards WHERE node_id = ?1",
        "DELETE FROM pending_node_deletes WHERE node_id = ?1",
        "DELETE FROM cloud_agent_inbox \
         WHERE node_id = ?1 AND wake_status NOT IN ('pending', 'wake_in_flight')",
    ] {
        tx.execute(sql, sql_params!(node_id))?;
    }
    Ok(())
}

/// Whether the agents of a node may read and edit documents. Independent of `nodes.read_access`; off without a row.
pub fn node_has_document_access(r: &dyn MetaRead, node_id: &str) -> Result<bool> {
    let row: Option<i64> = r.query_scalar(
        "SELECT 1 FROM node_document_access WHERE node_id = ?1",
        sql_params!(node_id),
    )?;
    Ok(row.is_some())
}

pub fn set_node_document_access(
    tx: &mut dyn MetaTx,
    node_id: &str,
    allowed: bool,
    now_ms: i64,
) -> Result<()> {
    if allowed {
        tx.execute(
            "INSERT OR IGNORE INTO node_document_access (node_id, granted_at) VALUES (?1, ?2)",
            sql_params!(node_id, now_ms),
        )?;
    } else {
        tx.execute(
            "DELETE FROM node_document_access WHERE node_id = ?1",
            sql_params!(node_id),
        )?;
    }
    Ok(())
}

/// Retry window after a redemption in which the same `(ticket, nodePublicKey)` gets the stored
/// join response again. The response holds the node credential, so it must not outlive the window.
pub const JOIN_IDEMPOTENCY_MS: i64 = 60 * 1000;

/// First instant after the retry window (inclusive end) of a ticket claimed at `claimed_at`.
pub fn join_response_clear_at(claimed_at: i64) -> i64 {
    claimed_at.saturating_add(JOIN_IDEMPOTENCY_MS + 1)
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct JoinTicketRow => "join_tickets" (insert) {
        pub token_hash: String,
        pub expires_at: i64,
        pub created_at: i64,
        pub name: Option<String>,
        pub admin_client_json: Option<String>,
        pub claimed_node_spki_hash: Option<String>,
        pub claimed_response_json: Option<String>,
        pub claimed_at: Option<i64>,
    }
}

pub fn insert_join_ticket(tx: &mut dyn MetaTx, row: &JoinTicketRow) -> Result<()> {
    row.insert(tx)
}

pub fn get_join_ticket(r: &dyn MetaRead, token_hash: &str) -> Result<Option<JoinTicketRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE token_hash = ?1",
            JoinTicketRow::COLS,
            JoinTicketRow::TABLE,
        ),
        sql_params!(token_hash),
        JoinTicketRow::from_row,
    )
}

pub fn claim_join_ticket(
    tx: &mut dyn MetaTx,
    token_hash: &str,
    node_spki_hash: &str,
    response_json: &str,
    claimed_at: i64,
) -> Result<usize> {
    tx.execute(
        "UPDATE join_tickets
         SET claimed_node_spki_hash = ?2, claimed_response_json = ?3, claimed_at = ?4
         WHERE token_hash = ?1 AND claimed_at IS NULL",
        sql_params!(token_hash, node_spki_hash, response_json, claimed_at),
    )
}

/// Deletes expired tickets, except claimed ones whose retry window is still open.
pub fn prune_expired_join_tickets(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    tx.execute(
        "DELETE FROM join_tickets WHERE expires_at <= ?1 AND (claimed_at IS NULL OR claimed_at < ?2)",
        sql_params!(now_ms, now_ms.saturating_sub(JOIN_IDEMPOTENCY_MS)),
    )
}

/// Clears the stored response of every claimed ticket whose retry window has passed, whatever its
/// expiry. The claimed row stays until it expires, so reuse is still `ticket_already_used`.
pub fn clear_lapsed_join_responses(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    tx.execute(
        "UPDATE join_tickets SET claimed_response_json = NULL
         WHERE claimed_response_json IS NOT NULL AND claimed_at < ?1",
        sql_params!(now_ms.saturating_sub(JOIN_IDEMPOTENCY_MS)),
    )
}

/// When the next stored join response is due for clearing; `None` when none is stored.
pub fn next_join_response_clear_at(r: &dyn MetaRead) -> Result<Option<i64>> {
    let oldest = r
        .query_opt(
            "SELECT MIN(claimed_at) FROM join_tickets WHERE claimed_response_json IS NOT NULL",
            &[],
        )?
        .map(|row| row.get_opt_i64(0))
        .transpose()?
        .flatten();
    Ok(oldest.map(join_response_clear_at))
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct PendingNodeDeleteRow => "pending_node_deletes" {
        pub node_id: String,
        pub root_session_id: String,
        pub created_at: i64,
    }
}

pub fn insert_pending_node_delete(
    tx: &mut dyn MetaTx,
    node_id: &str,
    root_session_id: &str,
    created_at: i64,
) -> Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO pending_node_deletes (node_id, root_session_id, created_at)
         VALUES (?1, ?2, ?3)",
        sql_params!(node_id, root_session_id, created_at),
    )?;
    Ok(())
}

pub fn list_pending_node_deletes(
    r: &dyn MetaRead,
    node_id: &str,
    limit: usize,
) -> Result<Vec<PendingNodeDeleteRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE node_id = ?1 ORDER BY created_at ASC LIMIT ?2",
            PendingNodeDeleteRow::COLS,
            PendingNodeDeleteRow::TABLE,
        ),
        sql_params!(node_id, limit.max(1) as i64),
        PendingNodeDeleteRow::from_row,
    )
}

pub fn delete_pending_node_delete(
    tx: &mut dyn MetaTx,
    node_id: &str,
    root_session_id: &str,
) -> Result<usize> {
    tx.execute(
        "DELETE FROM pending_node_deletes WHERE node_id = ?1 AND root_session_id = ?2",
        sql_params!(node_id, root_session_id),
    )
}
