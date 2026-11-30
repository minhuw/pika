use std::collections::{BTreeMap, VecDeque};

use anyhow::Result;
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

/// Mirrors `relay_online` table for DO WS hibernation write-through.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayOnlineRow {
    pub session_id: String,
    pub conn_id: String,
    pub device: String,
    pub token_hash: String,
    pub host: String,
    pub name: Option<String>,
    pub title: Option<String>,
    pub cwd: String,
    pub project: String,
    pub model: Option<String>,
    pub busy: bool,
    pub pi_version: Option<String>,
    pub relay_version: String,
    pub connected_at: i64,
    pub state_since: i64,
    pub last_seen_at: i64,
}

/// Mirrors `relay_remembered` table for offline-owner routing across hibernation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfflineOwnerRow {
    pub session_id: String,
    pub device: String,
    pub until_ms: i64,
    pub seq: u64,
}

pub fn remembered_owner(row: &OfflineOwnerRow, has_queued_mailbox: bool, now_ms: i64) -> bool {
    now_ms < row.until_ms || has_queued_mailbox
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OfflineOwnerTable {
    rows: BTreeMap<String, OfflineOwnerRow>,
    next_seq: u64,
}

impl OfflineOwnerTable {
    pub fn from_rows(rows: impl IntoIterator<Item = OfflineOwnerRow>) -> Self {
        let mut map = BTreeMap::new();
        let mut max_seq = 0u64;
        for row in rows {
            max_seq = max_seq.max(row.seq);
            map.insert(row.session_id.clone(), row);
        }
        Self {
            rows: map,
            next_seq: max_seq.saturating_add(1),
        }
    }

    pub fn remember(&mut self, session_id: String, device: String, now_ms: i64, ttl_ms: i64) -> OfflineOwnerRow {
        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        let row = OfflineOwnerRow {
            session_id: session_id.clone(),
            device,
            until_ms: now_ms.saturating_add(ttl_ms),
            seq,
        };
        self.rows.insert(session_id, row.clone());
        self.evict_excess();
        row
    }

    pub fn get(&self, session_id: &str) -> Option<&OfflineOwnerRow> {
        self.rows.get(session_id)
    }

    pub fn is_remembered(&self, session_id: &str, has_queued_mailbox: bool, now_ms: i64) -> bool {
        self.rows
            .get(session_id)
            .is_some_and(|row| remembered_owner(row, has_queued_mailbox, now_ms))
    }

    pub fn prune<F>(&mut self, now_ms: i64, mut has_queued_mailbox: F) -> Vec<String>
    where
        F: FnMut(&str) -> bool,
    {
        let expired: Vec<String> = self
            .rows
            .iter()
            .filter(|(sid, row)| !remembered_owner(row, has_queued_mailbox(sid), now_ms))
            .map(|(sid, _)| sid.clone())
            .collect();
        for sid in &expired {
            self.rows.remove(sid);
        }
        expired
    }

    pub fn len(&self) -> usize {
        self.rows.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    fn evict_excess(&mut self) {
        while self.rows.len() > MAX_REMEMBERED_OWNERS {
            let Some(oldest_sid) = self
                .rows
                .iter()
                .min_by_key(|(_, row)| row.seq)
                .map(|(sid, _)| sid.clone())
            else {
                break;
            };
            self.rows.remove(&oldest_sid);
        }
    }
}

/// Epoch-millisecond sliding window rate limiter (`Instant`-free, `wasm32`-clean, serializable to `ws_rate_limits`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RateWindowMs {
    pub period_ms: i64,
    pub limit: usize,
    pub timestamps: VecDeque<i64>,
}

impl RateWindowMs {
    pub fn new(limit: usize, period_ms: i64) -> Self {
        Self {
            period_ms,
            limit,
            timestamps: VecDeque::new(),
        }
    }

    pub fn prune(&mut self, now_ms: i64) {
        let cutoff = now_ms.saturating_sub(self.period_ms);
        while self.timestamps.front().is_some_and(|&ts| ts <= cutoff) {
            self.timestamps.pop_front();
        }
    }

    pub fn allow(&mut self, now_ms: i64) -> bool {
        self.prune(now_ms);
        if self.timestamps.len() >= self.limit {
            return false;
        }
        self.timestamps.push_back(now_ms);
        true
    }

    pub fn to_json(&self) -> Result<String> {
        Ok(serde_json::to_string(&self.timestamps)?)
    }

    pub fn from_json(limit: usize, period_ms: i64, json: &str) -> Result<Self> {
        let timestamps: VecDeque<i64> = serde_json::from_str(json)?;
        Ok(Self {
            period_ms,
            limit,
            timestamps,
        })
    }
}

/// Mirrors `relay_mailbox` rows with deterministic TTL helpers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MailboxEntry {
    pub id: String,
    pub session_id: String,
    pub owner: String,
    pub from_json: String,
    pub to_json: String,
    pub room: Option<String>,
    pub mentions_json: String,
    pub text: String,
    pub urgent: bool,
    pub reply_to: Option<String>,
    pub hops: i64,
    pub sent_at: i64,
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
    fn rate_window_allows_and_expires_by_epoch_ms() {
        let mut win = RateWindowMs::new(2, RATE_WINDOW_MS);
        assert!(win.allow(1_000));
        assert!(win.allow(1_001));
        assert!(!win.allow(1_002));
        assert!(!win.allow(60_999));
        assert!(win.allow(61_000));
        assert!(!win.allow(61_000));
        assert!(win.allow(61_001));

        let json = win.to_json().unwrap();
        let restored = RateWindowMs::from_json(2, RATE_WINDOW_MS, &json).unwrap();
        assert_eq!(restored.timestamps, win.timestamps);
    }

    #[test]
    fn offline_owner_expiry_and_mailbox_override() {
        let mut table = OfflineOwnerTable::default();
        table.remember("s1".into(), "d1".into(), 10_000, RELAY_TTL_MS);
        table.remember("s2".into(), "d1".into(), 10_000, RELAY_TTL_MS);

        assert!(table.is_remembered("s1", false, 309_999));
        assert!(!table.is_remembered("s1", false, 310_000));
        assert!(table.is_remembered("s1", true, 310_000));

        let pruned = table.prune(310_000, |sid| sid == "s2");
        assert_eq!(pruned, vec!["s1".to_owned()]);
        assert_eq!(table.len(), 1);
        assert!(table.get("s2").is_some());
    }

    #[test]
    fn offline_owner_lru_eviction() {
        let mut table = OfflineOwnerTable::default();
        for i in 0..=MAX_REMEMBERED_OWNERS {
            table.remember(format!("s{i}"), "d1".into(), 1_000, RELAY_TTL_MS);
        }
        assert_eq!(table.len(), MAX_REMEMBERED_OWNERS);
        assert!(table.get("s0").is_none());
        assert!(table.get(&format!("s{MAX_REMEMBERED_OWNERS}")).is_some());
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
