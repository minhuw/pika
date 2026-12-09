//! Nodes, join tickets, PKCE authorization codes, unified rate limits, pending node deletes,
//! owner tokens, WebSocket hibernation channels, and unified relay presence state.

use anyhow::Result;

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx, SqlRow};
use crate::ws_state::{NodeChannelRow, OfflineOwnerRow, RelayPresenceRow};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OwnerTokenRow {
    pub id: String,
    pub name: String,
    pub token_hash: String,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub last_ip: Option<String>,
}

pub fn insert_owner_token(tx: &mut dyn MetaTx, row: &OwnerTokenRow) -> Result<()> {
    tx.execute(
        "INSERT INTO owner_tokens (id, name, token_hash, created_at, last_seen_at, last_ip)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        sql_params!(
            &row.id,
            &row.name,
            &row.token_hash,
            row.created_at,
            row.last_seen_at,
            row.last_ip.as_deref(),
        ),
    )?;
    Ok(())
}

pub fn get_owner_token_by_hash(r: &dyn MetaRead, token_hash: &str) -> Result<Option<OwnerTokenRow>> {
    r.query_opt_map(
        "SELECT id, name, token_hash, created_at, last_seen_at, last_ip
         FROM owner_tokens WHERE token_hash = ?1",
        sql_params!(token_hash),
        |row| decode_row!(row => OwnerTokenRow { id, name, token_hash, created_at, last_seen_at, last_ip }),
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PkceCodeRow {
    pub code_hash: String,
    pub redirect_uri: String,
    pub code_challenge: String,
    pub code_challenge_method: String,
    pub client_name: String,
    pub issue_local_join_ticket: bool,
    pub created_at: i64,
    pub expires_at: i64,
}

const PKCE_CODE_COLS: &str =
    "code_hash, redirect_uri, code_challenge, code_challenge_method, client_name, issue_local_join_ticket, created_at, expires_at";

fn pkce_code_from_row(r: &SqlRow) -> Result<PkceCodeRow> {
    decode_row!(r => PkceCodeRow {
        code_hash,
        redirect_uri,
        code_challenge,
        code_challenge_method,
        client_name,
        issue_local_join_ticket,
        created_at,
        expires_at,
    })
}

pub fn insert_pkce_code(tx: &mut dyn MetaTx, row: &PkceCodeRow) -> Result<()> {
    tx.execute(
        &format!("INSERT OR REPLACE INTO pkce_codes ({PKCE_CODE_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"),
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
        &format!("SELECT {PKCE_CODE_COLS} FROM pkce_codes WHERE code_hash = ?1"),
        sql_params!(code_hash),
        pkce_code_from_row,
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RateLimitRow {
    pub count: i64,
    pub window_start_ms: i64,
}

pub fn get_rate_limit(r: &dyn MetaRead, key: &str) -> Result<Option<RateLimitRow>> {
    r.query_opt_map(
        "SELECT count, window_start_ms FROM rate_limits WHERE key = ?1",
        sql_params!(key),
        |row| decode_row!(row => RateLimitRow { count, window_start_ms }),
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

const NODE_CHANNEL_COLS: &str =
    "channel, node_id, node_conn_id, client_conn_id, owner_session_hash, owner_token_id, created_at, last_seen_at";

fn node_channel_from_row(r: &SqlRow) -> Result<NodeChannelRow> {
    decode_row!(r => NodeChannelRow {
        channel, node_id, node_conn_id, client_conn_id,
        owner_session_hash, owner_token_id, created_at, last_seen_at,
    })
}

pub fn upsert_node_channel(tx: &mut dyn MetaTx, row: &NodeChannelRow) -> Result<()> {
    tx.execute(
        &format!(
            "INSERT INTO node_channels ({NODE_CHANNEL_COLS})
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(channel) DO UPDATE SET
                node_id = excluded.node_id,
                node_conn_id = excluded.node_conn_id,
                client_conn_id = excluded.client_conn_id,
                owner_session_hash = excluded.owner_session_hash,
                owner_token_id = excluded.owner_token_id,
                last_seen_at = excluded.last_seen_at"
        ),
        sql_params!(
            &row.channel,
            &row.node_id,
            &row.node_conn_id,
            &row.client_conn_id,
            row.owner_session_hash.as_deref(),
            row.owner_token_id.as_deref(),
            row.created_at,
            row.last_seen_at,
        ),
    )?;
    Ok(())
}

pub fn get_node_channel(r: &dyn MetaRead, channel: &str) -> Result<Option<NodeChannelRow>> {
    r.query_opt_map(
        &format!("SELECT {NODE_CHANNEL_COLS} FROM node_channels WHERE channel = ?1"),
        sql_params!(channel),
        node_channel_from_row,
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
        &format!("SELECT {NODE_CHANNEL_COLS} FROM node_channels WHERE owner_token_id = ?1"),
        sql_params!(owner_token_id),
        node_channel_from_row,
    )
}

const RELAY_PRESENCE_COLS: &str = "session_id, node_id, conn_id, token_hash, host, name, title, cwd, project, model, busy, pi_version, connected_at, state_since, last_seen_at, remembered_until_ms, remembered_seq";

fn relay_presence_from_row(r: &SqlRow) -> Result<RelayPresenceRow> {
    decode_row!(r => RelayPresenceRow {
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
        connected_at,
        state_since,
        last_seen_at,
        remembered_until_ms,
        remembered_seq: |c| Ok(c.take::<i64>()?.max(0) as u64),
    })
}

pub fn upsert_relay_presence(tx: &mut dyn MetaTx, row: &RelayPresenceRow) -> Result<()> {
    tx.execute(
        &format!(
            "INSERT INTO relay_presence ({RELAY_PRESENCE_COLS})
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
             ON CONFLICT(session_id) DO UPDATE SET
                node_id = excluded.node_id,
                conn_id = excluded.conn_id,
                token_hash = excluded.token_hash,
                host = excluded.host,
                name = excluded.name,
                title = excluded.title,
                cwd = excluded.cwd,
                project = excluded.project,
                model = excluded.model,
                busy = excluded.busy,
                pi_version = excluded.pi_version,
                state_since = excluded.state_since,
                last_seen_at = excluded.last_seen_at,
                remembered_until_ms = excluded.remembered_until_ms,
                remembered_seq = excluded.remembered_seq"
        ),
        sql_params!(
            &row.session_id,
            &row.node_id,
            row.conn_id.as_deref(),
            &row.token_hash,
            &row.host,
            row.name.as_deref(),
            row.title.as_deref(),
            &row.cwd,
            &row.project,
            row.model.as_deref(),
            row.busy,
            row.pi_version.as_deref(),
            row.connected_at,
            row.state_since,
            row.last_seen_at,
            row.remembered_until_ms,
            row.remembered_seq as i64,
        ),
    )?;
    Ok(())
}

pub fn get_relay_presence(r: &dyn MetaRead, session_id: &str) -> Result<Option<RelayPresenceRow>> {
    r.query_opt_map(
        &format!("SELECT {RELAY_PRESENCE_COLS} FROM relay_presence WHERE session_id = ?1"),
        sql_params!(session_id),
        relay_presence_from_row,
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

pub fn list_relay_remembered(r: &dyn MetaRead) -> Result<Vec<OfflineOwnerRow>> {
    r.query_map(
        "SELECT session_id, node_id, remembered_until_ms, remembered_seq
         FROM relay_presence
         WHERE remembered_until_ms > 0
         ORDER BY remembered_seq ASC, session_id ASC",
        &[],
        |row| decode_row!(row => OfflineOwnerRow {
            session_id,
            node_id,
            until_ms,
            seq: |c| Ok(c.take::<i64>()?.max(0) as u64),
        }),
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

/// Sweeps `kind = 'project'` rooms whose `archived_at IS NOT NULL AND archived_at <= cutoff_ms`
/// (30-day retention window per RFC-008 §4.2.3).
pub fn sweep_expired_archived_project_rooms(tx: &mut dyn MetaTx, cutoff_ms: i64) -> Result<usize> {
    let names: Vec<String> = tx.query_col(
        "SELECT name FROM relay_rooms
         WHERE kind = 'project' AND archived_at IS NOT NULL AND archived_at <= ?1",
        sql_params!(cutoff_ms),
    )?;
    let mut deleted = 0usize;
    for name in names {
        let p = sql_params!(&name);
        tx.execute("DELETE FROM relay_room_messages WHERE room = ?1", p)?;
        tx.execute("DELETE FROM relay_room_members WHERE room = ?1", p)?;
        deleted += tx.execute("DELETE FROM relay_rooms WHERE name = ?1", p)?;
    }
    Ok(deleted)
}

// ============================================================================
// RFC-004 v2 Nodes, Join Tickets, & Pending Node Deletes
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NodeRow {
    pub id: String,
    pub name: String,
    pub token_hash: String,
    pub read_access: bool,
    pub public_key: Option<String>,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub last_host: Option<String>,
}

const NODE_COLS: &str =
    "id, name, token_hash, read_access, public_key, created_at, last_seen_at, last_host";

fn node_from_row(r: &SqlRow) -> Result<NodeRow> {
    decode_row!(r => NodeRow {
        id, name, token_hash, read_access, public_key, created_at, last_seen_at, last_host,
    })
}

pub fn insert_node(tx: &mut dyn MetaTx, node: &NodeRow) -> Result<()> {
    tx.execute(
        &format!("INSERT INTO nodes ({NODE_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"),
        sql_params!(
            &node.id,
            &node.name,
            &node.token_hash,
            node.read_access,
            node.public_key.as_deref(),
            node.created_at,
            node.last_seen_at,
            node.last_host.as_deref(),
        ),
    )?;
    Ok(())
}

pub fn get_node_by_id(r: &dyn MetaRead, id: &str) -> Result<Option<NodeRow>> {
    r.query_opt_map(
        &format!("SELECT {NODE_COLS} FROM nodes WHERE id = ?1"),
        sql_params!(id),
        node_from_row,
    )
}

pub fn get_node_by_token_hash(r: &dyn MetaRead, token_hash: &str) -> Result<Option<NodeRow>> {
    r.query_opt_map(
        &format!("SELECT {NODE_COLS} FROM nodes WHERE token_hash = ?1"),
        sql_params!(token_hash),
        node_from_row,
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JoinTicketRow {
    pub token_hash: String,
    pub expires_at: i64,
    pub created_at: i64,
    pub name: Option<String>,
    pub admin_client_json: Option<String>,
    pub claimed_node_spki_hash: Option<String>,
    pub claimed_response_json: Option<String>,
    pub claimed_at: Option<i64>,
}

const JOIN_TICKET_COLS: &str =
    "token_hash, expires_at, created_at, name, admin_client_json, claimed_node_spki_hash, claimed_response_json, claimed_at";

fn join_ticket_from_row(r: &SqlRow) -> Result<JoinTicketRow> {
    decode_row!(r => JoinTicketRow {
        token_hash,
        expires_at,
        created_at,
        name,
        admin_client_json,
        claimed_node_spki_hash,
        claimed_response_json,
        claimed_at,
    })
}

pub fn insert_join_ticket(tx: &mut dyn MetaTx, row: &JoinTicketRow) -> Result<()> {
    tx.execute(
        &format!("INSERT INTO join_tickets ({JOIN_TICKET_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"),
        sql_params!(
            &row.token_hash,
            row.expires_at,
            row.created_at,
            row.name.as_deref(),
            row.admin_client_json.as_deref(),
            row.claimed_node_spki_hash.as_deref(),
            row.claimed_response_json.as_deref(),
            row.claimed_at,
        ),
    )?;
    Ok(())
}

pub fn get_join_ticket(r: &dyn MetaRead, token_hash: &str) -> Result<Option<JoinTicketRow>> {
    r.query_opt_map(
        &format!("SELECT {JOIN_TICKET_COLS} FROM join_tickets WHERE token_hash = ?1"),
        sql_params!(token_hash),
        join_ticket_from_row,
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

pub fn prune_expired_join_tickets(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    tx.execute(
        "DELETE FROM join_tickets WHERE expires_at <= ?1 AND (claimed_at IS NULL OR claimed_at + 60000 <= ?1)",
        sql_params!(now_ms),
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingNodeDeleteRow {
    pub node_id: String,
    pub root_session_id: String,
    pub created_at: i64,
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
        "SELECT node_id, root_session_id, created_at
         FROM pending_node_deletes WHERE node_id = ?1 ORDER BY created_at ASC LIMIT ?2",
        sql_params!(node_id, limit.max(1) as i64),
        |row| decode_row!(row => PendingNodeDeleteRow { node_id, root_session_id, created_at }),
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
