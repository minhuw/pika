//! Nodes, join tickets, pending node deletes, owner tokens, WebSocket hibernation channels,
//! relay online/remembered/room state, and rate-limit windows.

use anyhow::Result;

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx, SqlRow};
use crate::ws_state::{NodeChannelRow, OfflineOwnerRow, RelayOnlineRow};

use super::assert_row_bound;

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

pub fn upsert_relay_online(tx: &mut dyn MetaTx, row: &RelayOnlineRow) -> Result<()> {
    tx.execute(
        "INSERT INTO relay_online
            (session_id, conn_id, device, token_hash, host, name, title, cwd, project, model, busy, pi_version, relay_version, connected_at, state_since, last_seen_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
         ON CONFLICT(session_id) DO UPDATE SET
            conn_id = excluded.conn_id,
            device = excluded.device,
            token_hash = excluded.token_hash,
            host = excluded.host,
            name = excluded.name,
            title = excluded.title,
            cwd = excluded.cwd,
            project = excluded.project,
            model = excluded.model,
            busy = excluded.busy,
            pi_version = excluded.pi_version,
            relay_version = excluded.relay_version,
            state_since = excluded.state_since,
            last_seen_at = excluded.last_seen_at",
        sql_params!(
            &row.session_id,
            &row.conn_id,
            &row.device,
            &row.token_hash,
            &row.host,
            row.name.as_deref(),
            row.title.as_deref(),
            &row.cwd,
            &row.project,
            row.model.as_deref(),
            row.busy,
            row.pi_version.as_deref(),
            &row.relay_version,
            row.connected_at,
            row.state_since,
            row.last_seen_at,
        ),
    )?;
    Ok(())
}

pub fn get_relay_online(r: &dyn MetaRead, session_id: &str) -> Result<Option<RelayOnlineRow>> {
    r.query_opt_map(
        "SELECT session_id, conn_id, device, token_hash, host, name, title, cwd, project, model, busy, pi_version, relay_version, connected_at, state_since, last_seen_at
         FROM relay_online WHERE session_id = ?1",
        sql_params!(session_id),
        |row| decode_row!(row => RelayOnlineRow {
            session_id, conn_id, device, token_hash, host, name, title, cwd, project,
            model, busy, pi_version, relay_version, connected_at, state_since, last_seen_at,
        }),
    )
}

pub fn delete_relay_online(tx: &mut dyn MetaTx, session_id: &str) -> Result<usize> {
    tx.execute("DELETE FROM relay_online WHERE session_id = ?1", sql_params!(session_id))
}

pub fn online_conns_for_token_hash(r: &dyn MetaRead, token_hash: &str) -> Result<Vec<String>> {
    r.query_col(
        "SELECT conn_id FROM relay_online WHERE token_hash = ?1",
        sql_params!(token_hash),
    )
}

pub fn upsert_relay_remembered(tx: &mut dyn MetaTx, row: &OfflineOwnerRow) -> Result<()> {
    tx.execute(
        "INSERT INTO relay_remembered (session_id, device, until_ms, seq)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(session_id) DO UPDATE SET
            device = excluded.device,
            until_ms = excluded.until_ms,
            seq = excluded.seq",
        sql_params!(&row.session_id, &row.device, row.until_ms, row.seq as i64),
    )?;
    Ok(())
}

pub fn list_relay_remembered(r: &dyn MetaRead) -> Result<Vec<OfflineOwnerRow>> {
    r.query_map(
        "SELECT session_id, device, until_ms, seq FROM relay_remembered ORDER BY seq ASC",
        &[],
        |row| decode_row!(row => OfflineOwnerRow {
            session_id,
            device,
            until_ms,
            seq: |c| Ok(c.take::<i64>()?.max(0) as u64),
        }),
    )
}

pub fn prune_relay_remembered(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    tx.execute("DELETE FROM relay_remembered WHERE until_ms <= ?1", sql_params!(now_ms))
}

pub fn upsert_ws_rate_limit(
    tx: &mut dyn MetaTx,
    scope_key: &str,
    window_json: &str,
    updated_at: i64,
) -> Result<()> {
    assert_row_bound("ws_rate_limits", scope_key.len() + window_json.len() + 32)?;
    tx.execute(
        "INSERT INTO ws_rate_limits (scope_key, window_json, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(scope_key) DO UPDATE SET
            window_json = excluded.window_json,
            updated_at = excluded.updated_at",
        sql_params!(scope_key, window_json, updated_at),
    )?;
    Ok(())
}

pub fn get_ws_rate_limit(r: &dyn MetaRead, scope_key: &str) -> Result<Option<(String, i64)>> {
    r.query_opt_map(
        "SELECT window_json, updated_at FROM ws_rate_limits WHERE scope_key = ?1",
        sql_params!(scope_key),
        |row| Ok((row.col(0)?, row.col(1)?)),
    )
}

pub fn delete_ws_rate_limit(tx: &mut dyn MetaTx, scope_key: &str) -> Result<usize> {
    tx.execute("DELETE FROM ws_rate_limits WHERE scope_key = ?1", sql_params!(scope_key))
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
    pub legacy_device_ids_json: String,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub last_host: Option<String>,
}

const NODE_COLS: &str =
    "id, name, token_hash, read_access, public_key, legacy_device_ids_json, created_at, last_seen_at, last_host";

fn node_from_row(r: &SqlRow) -> Result<NodeRow> {
    decode_row!(r => NodeRow {
        id, name, token_hash, read_access, public_key, legacy_device_ids_json, created_at, last_seen_at, last_host,
    })
}

pub fn insert_node(tx: &mut dyn MetaTx, node: &NodeRow) -> Result<()> {
    tx.execute(
        &format!("INSERT INTO nodes ({NODE_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"),
        sql_params!(
            &node.id,
            &node.name,
            &node.token_hash,
            node.read_access,
            node.public_key.as_deref(),
            &node.legacy_device_ids_json,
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
    pub claimed_node_spki_hash: Option<String>,
    pub claimed_response_json: Option<String>,
    pub claimed_at: Option<i64>,
}

fn join_ticket_from_row(r: &SqlRow) -> Result<JoinTicketRow> {
    decode_row!(r => JoinTicketRow {
        token_hash, expires_at, created_at, claimed_node_spki_hash, claimed_response_json, claimed_at,
    })
}

pub fn insert_join_ticket(tx: &mut dyn MetaTx, row: &JoinTicketRow) -> Result<()> {
    tx.execute(
        "INSERT INTO join_tickets (token_hash, expires_at, created_at, claimed_node_spki_hash, claimed_response_json, claimed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        sql_params!(
            &row.token_hash,
            row.expires_at,
            row.created_at,
            row.claimed_node_spki_hash.as_deref(),
            row.claimed_response_json.as_deref(),
            row.claimed_at,
        ),
    )?;
    Ok(())
}

pub fn get_join_ticket(r: &dyn MetaRead, token_hash: &str) -> Result<Option<JoinTicketRow>> {
    r.query_opt_map(
        "SELECT token_hash, expires_at, created_at, claimed_node_spki_hash, claimed_response_json, claimed_at
         FROM join_tickets WHERE token_hash = ?1",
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
