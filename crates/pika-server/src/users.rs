//! Per-user runtime isolation and lazy SQLite initialization (`<dataDir>/users/<uid>.sqlite`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow};
use pika_backend::auth::{password_fingerprint, revoke_sessions_for_new_secret};
use pika_backend::platform::IsolateCaps;
use pika_backend::telemetry_api::TelemetryState;
use pika_backend::ws_hub::WS_CLOSE_GOING_AWAY;
use pika_core::mem_cap::IsolateRole;
use pika_core::validate_uid;

use crate::meta::RusqliteMeta;
use crate::ws::NativeWsTransport;

/// Default cap on simultaneously open per-user SQLite handles in [`UserRegistry`].
pub const DEFAULT_MAX_OPEN_USERS: usize = 64;
/// Default idle TTL after which inactive per-user handles (with no open WebSockets) are evicted.
pub const DEFAULT_USER_IDLE_TTL: Duration = Duration::from_secs(15 * 60);

/// Isolated per-user state for a validated `uid`.
pub struct UserHandle {
    pub uid: String,
    pub meta: Arc<RusqliteMeta>,
    pub ws: Arc<NativeWsTransport>,
    pub caps: IsolateCaps,
    pub job_caps: IsolateCaps,
    pub telemetry: TelemetryState,
}

struct UserEntry {
    handle: Arc<UserHandle>,
    last_accessed: Instant,
}

/// Registry managing lazy per-user SQLite DBs and native WebSocket transports with bounded
/// LRU + idle eviction so file descriptors and memory cannot grow unboundedly.
pub struct UserRegistry {
    data_dir: PathBuf,
    max_open_users: usize,
    idle_ttl: Duration,
    password_fingerprint: Option<String>,
    vault_key: Option<String>,
    users: Mutex<HashMap<String, UserEntry>>,
    init_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl UserRegistry {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self::with_limits(data_dir, DEFAULT_MAX_OPEN_USERS, DEFAULT_USER_IDLE_TTL)
    }

    pub fn with_limits(
        data_dir: impl Into<PathBuf>,
        max_open_users: usize,
        idle_ttl: Duration,
    ) -> Self {
        Self {
            data_dir: data_dir.into(),
            max_open_users: max_open_users.max(1),
            idle_ttl,
            password_fingerprint: None,
            vault_key: None,
            users: Mutex::new(HashMap::new()),
            init_locks: Mutex::new(HashMap::new()),
        }
    }

    /// Sets the fingerprint of the configured login password, for databases that have none when
    /// they are opened: those created after the startup comparison.
    pub fn with_password_fingerprint(mut self, fingerprint: Option<String>) -> Self {
        self.password_fingerprint = fingerprint;
        self
    }

    /// Sets the vault master key so opening a user database eagerly executes Migration 5
    /// (`migration:vault_providers_v1`) before any WebSocket `hello` reads `snapshotRev`.
    pub fn with_vault_key(mut self, vault_key: Option<String>) -> Self {
        self.vault_key = vault_key;
        self
    }

    pub fn db_path(&self, uid: &str) -> PathBuf {
        self.data_dir.join("users").join(format!("{uid}.sqlite"))
    }

    pub fn db_exists(&self, uid: &str) -> bool {
        validate_uid(uid).is_ok() && self.db_path(uid).is_file()
    }

    pub fn is_loaded(&self, uid: &str) -> bool {
        self.users
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(uid)
    }

    pub fn loaded_count(&self) -> usize {
        self.users
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    pub fn get_if_loaded(&self, uid: &str) -> Option<Arc<UserHandle>> {
        let mut users = self.users.lock().unwrap_or_else(|e| e.into_inner());
        let entry = users.get_mut(uid)?;
        entry.last_accessed = Instant::now();
        Some(Arc::clone(&entry.handle))
    }

    /// Evicts idle handles past `idle_ttl` and (if over `max_open_users`) least-recently-used
    /// handles that have no active WebSocket connections. Drops evicted handles outside the lock.
    pub fn evict_idle(&self) -> usize {
        self.evict_internal(None)
    }

    fn evict_internal(&self, keep_uid: Option<&str>) -> usize {
        let now = Instant::now();
        let evicted: Vec<Arc<UserHandle>> = {
            let mut users = self.users.lock().unwrap_or_else(|e| e.into_inner());
            let mut to_remove: Vec<String> = users
                .iter()
                .filter(|(uid, entry)| {
                    keep_uid != Some(uid.as_str())
                        && now.saturating_duration_since(entry.last_accessed) >= self.idle_ttl
                        && !entry.handle.ws.has_conns()
                })
                .map(|(uid, _)| uid.clone())
                .collect();

            let mut dropped = Vec::with_capacity(to_remove.len());
            for uid in to_remove.drain(..) {
                if let Some(entry) = users.remove(&uid) {
                    dropped.push(entry.handle);
                }
            }

            if users.len() > self.max_open_users {
                let overflow = users.len() - self.max_open_users;
                let mut candidates: Vec<(String, Instant)> = users
                    .iter()
                    .filter(|(uid, entry)| {
                        keep_uid != Some(uid.as_str()) && !entry.handle.ws.has_conns()
                    })
                    .map(|(uid, entry)| (uid.clone(), entry.last_accessed))
                    .collect();
                candidates.sort_by_key(|(_, ts)| *ts);
                for (uid, _) in candidates.into_iter().take(overflow) {
                    if let Some(entry) = users.remove(&uid) {
                        dropped.push(entry.handle);
                    }
                }
            }
            dropped
        };
        let count = evicted.len();
        drop(evicted);
        count
    }

    /// Opens or creates the database of `uid`. With a configured password it has a fingerprint
    /// before the first login, so that the next start can tell that nothing changed.
    fn open_meta(&self, uid: &str) -> Result<RusqliteMeta> {
        let meta = RusqliteMeta::open(&self.db_path(uid))?;
        if let Some(fingerprint) = self.password_fingerprint.as_deref()
            && password_fingerprint(&meta)?.is_none()
        {
            revoke_sessions_for_new_secret(&meta, Some(fingerprint))?;
        }
        if let Some(vault_key) = self
            .vault_key
            .as_deref()
            .filter(|k| !k.trim().is_empty())
        {
            let worker_cfg = pika_backend::auth::WorkerConfig {
                vault_key: Some(vault_key.to_owned()),
                ..pika_backend::auth::WorkerConfig::default()
            };
            if let Err(err) = pika_backend::vault::ensure_vault_providers_migrated(
                &meta,
                &crate::runtime::SystemClock,
                &worker_cfg,
                uid,
            ) {
                tracing::warn!(
                    uid = %uid,
                    code = %err.code,
                    "vault_providers_v1 migration deferred: {}",
                    err.message
                );
            }
        }
        Ok(meta)
    }

    /// Synchronously gets or lazily opens/initializes the `UserHandle` for `uid`.
    pub fn get_or_open(&self, uid: &str) -> Result<Arc<UserHandle>> {
        validate_uid(uid).map_err(|e| anyhow!("invalid uid {uid:?}: {e}"))?;
        if let Some(existing) = self.get_if_loaded(uid) {
            return Ok(existing);
        }

        let per_user_lock = {
            let mut locks = self.init_locks.lock().unwrap_or_else(|e| e.into_inner());
            locks
                .entry(uid.to_owned())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };

        let result = {
            let _init_guard = per_user_lock.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = self.get_if_loaded(uid) {
                Ok(existing)
            } else {
                let meta = Arc::new(
                    self.open_meta(uid)
                        .with_context(|| format!("opening user store for {uid:?}"))?,
                );
                let handle = Arc::new(UserHandle {
                    uid: uid.to_owned(),
                    meta,
                    ws: Arc::new(NativeWsTransport::new()),
                    caps: IsolateCaps::for_role(IsolateRole::EdgeWorker),
                    job_caps: IsolateCaps::for_role(IsolateRole::QueueWorker),
                    telemetry: TelemetryState::new(),
                });
                self.users
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(
                        uid.to_owned(),
                        UserEntry {
                            handle: handle.clone(),
                            last_accessed: Instant::now(),
                        },
                    );
                Ok(handle)
            }
        };

        // Prune `init_locks` entry once no other waiter holds a clone of `per_user_lock`.
        {
            let mut locks = self.init_locks.lock().unwrap_or_else(|e| e.into_inner());
            if locks
                .get(uid)
                .is_some_and(|entry| Arc::ptr_eq(entry, &per_user_lock) && Arc::strong_count(entry) == 2)
            {
                locks.remove(uid);
            }
        }

        if result.is_ok() {
            self.evict_internal(Some(uid));
        }
        result
    }

    /// Async-safe wrapper around [`Self::get_or_open`] that offloads initialization to
    /// `spawn_blocking` only on cache miss.
    pub async fn get_or_open_async(self: &Arc<Self>, uid: &str) -> Result<Arc<UserHandle>> {
        validate_uid(uid).map_err(|e| anyhow!("invalid uid {uid:?}: {e}"))?;
        if let Some(existing) = self.get_if_loaded(uid) {
            return Ok(existing);
        }
        let reg = Arc::clone(self);
        let uid_owned = uid.to_owned();
        tokio::task::spawn_blocking(move || reg.get_or_open(&uid_owned))
            .await
            .context("user init task panicked")?
    }

    pub fn loaded_handles(&self) -> Vec<Arc<UserHandle>> {
        self.users
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .map(|e| Arc::clone(&e.handle))
            .collect()
    }

    /// Discovers existing `<dataDir>/users/<uid>.sqlite` files on disk.
    pub fn known_uids(&self) -> Result<Vec<String>> {
        list_user_db_uids(&self.data_dir)
    }

    pub fn shutdown(&self) {
        for handle in self.loaded_handles() {
            handle.ws.close_all(WS_CLOSE_GOING_AWAY, "going away");
        }
    }
}

/// Discovers existing `<dataDir>/users/<uid>.sqlite` files on disk.
pub fn list_user_db_uids(data_dir: &Path) -> Result<Vec<String>> {
    let dir = data_dir.join("users");
    let entries = match std::fs::read_dir(&dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e).with_context(|| format!("reading {}", dir.display())),
    };
    let mut uids = Vec::new();
    for entry in entries {
        let path = entry?.path();
        if path.extension().and_then(|s| s.to_str()) == Some("sqlite")
            && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
            && validate_uid(stem).is_ok()
        {
            uids.push(stem.to_owned());
        }
    }
    uids.sort();
    Ok(uids)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lru_and_idle_eviction_bound_open_handles() {
        let dir = tempfile::tempdir().unwrap();
        let reg = UserRegistry::with_limits(dir.path(), 2, Duration::from_secs(60));
        let _u1 = reg.get_or_open("u1").unwrap();
        std::thread::sleep(Duration::from_millis(5));
        let _u2 = reg.get_or_open("u2").unwrap();
        std::thread::sleep(Duration::from_millis(5));
        // Touch u1 so u2 becomes LRU.
        assert!(reg.get_if_loaded("u1").is_some());
        std::thread::sleep(Duration::from_millis(5));
        let _u3 = reg.get_or_open("u3").unwrap();

        assert_eq!(reg.loaded_count(), 2);
        assert!(reg.is_loaded("u1"));
        assert!(!reg.is_loaded("u2"), "LRU user u2 should be evicted");
        assert!(reg.is_loaded("u3"));
        assert!(reg.init_locks.lock().unwrap().is_empty());

        // Idle TTL eviction.
        let reg_idle = UserRegistry::with_limits(dir.path(), 16, Duration::from_millis(10));
        let _a = reg_idle.get_or_open("u1").unwrap();
        std::thread::sleep(Duration::from_millis(20));
        assert_eq!(reg_idle.evict_idle(), 1);
        assert_eq!(reg_idle.loaded_count(), 0);
    }
}
