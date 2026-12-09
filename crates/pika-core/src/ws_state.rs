use serde::{Deserialize, Serialize};

pub const HEARTBEAT_MS: i64 = 20_000;
pub const DEAD_AFTER_MS: i64 = 45_000;
pub const HELLO_TIMEOUT_MS: i64 = 10_000;
pub const REVALIDATE_MS: i64 = 2_000;
pub const RELAY_TTL_MS: i64 = 300_000;
pub const MAX_REMEMBERED_OWNERS: usize = 10_000;
pub const SENDS_PER_MINUTE: usize = 60;
pub const SENDS_PER_MINUTE_PER_DEVICE: usize = 300;
pub const OPENS_PER_MINUTE: usize = 30;
pub const RATE_WINDOW_MS: i64 = 60_000;

/// Mirrors `node_channels` table for DO WS hibernation write-through.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeChannelRow {
    pub channel: String,
    pub node_id: String,
    pub node_conn_id: String,
    pub client_conn_id: String,
    pub owner_session_hash: Option<String>,
    pub owner_token_id: Option<String>,
    pub created_at: i64,
    pub last_seen_at: i64,
}

/// Mirrors unified `relay_presence` table (online session presence when `conn_id.is_some()`,
/// remembered offline owner routing when `conn_id.is_none()`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayPresenceRow {
    pub session_id: String,
    pub node_id: String,
    pub conn_id: Option<String>,
    pub token_hash: String,
    pub host: String,
    pub name: Option<String>,
    pub title: Option<String>,
    pub cwd: String,
    pub project: String,
    pub model: Option<String>,
    pub busy: bool,
    pub pi_version: Option<String>,
    pub connected_at: i64,
    pub state_since: i64,
    pub last_seen_at: i64,
    pub remembered_until_ms: i64,
    pub remembered_seq: u64,
}

/// Projection of remembered offline-owner routing entries from `relay_presence`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfflineOwnerRow {
    pub session_id: String,
    pub node_id: String,
    pub until_ms: i64,
    pub seq: u64,
}

pub fn remembered_owner(row: &OfflineOwnerRow, has_queued_mailbox: bool, now_ms: i64) -> bool {
    now_ms < row.until_ms || has_queued_mailbox
}

pub fn is_expired(sent_at_ms: i64, ttl_ms: i64, now_ms: i64) -> bool {
    sent_at_ms.saturating_add(ttl_ms) <= now_ms
}

pub fn remaining_ms(sent_at_ms: i64, ttl_ms: i64, now_ms: i64) -> i64 {
    sent_at_ms.saturating_add(ttl_ms).saturating_sub(now_ms).max(0)
}

pub fn is_peer_dead(last_seen_at_ms: i64, dead_after_ms: i64, now_ms: i64) -> bool {
    now_ms.saturating_sub(last_seen_at_ms) >= dead_after_ms
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_owner_expiry_and_mailbox_override() {
        let row = OfflineOwnerRow {
            session_id: "s1".into(),
            node_id: "d1".into(),
            until_ms: 10_000 + RELAY_TTL_MS,
            seq: 1,
        };
        assert!(remembered_owner(&row, false, 309_999));
        assert!(!remembered_owner(&row, false, 310_000));
        assert!(remembered_owner(&row, true, 310_000));
    }

    #[test]
    fn mailbox_and_dead_peer_helpers() {
        assert!(!is_expired(1_000, RELAY_TTL_MS, 300_999));
        assert!(is_expired(1_000, RELAY_TTL_MS, 301_000));
        assert_eq!(remaining_ms(1_000, RELAY_TTL_MS, 300_500), 500);
        assert_eq!(remaining_ms(1_000, RELAY_TTL_MS, 305_000), 0);

        assert!(!is_peer_dead(10_000, DEAD_AFTER_MS, 54_999));
        assert!(is_peer_dead(10_000, DEAD_AFTER_MS, 55_000));
    }
}
