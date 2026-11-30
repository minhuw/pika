//! Per-user runtime isolation and lazy SQLite initialization (`<dataDir>/users/<uid>.sqlite`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, anyhow};
use pika_core::validate_uid;

use super::meta::RusqliteMeta;
use crate::auth::Auth;
use crate::config::ServerConfig;
use crate::nodes::Nodes;
use crate::relay::Relay;

/// Isolated per-user state for a validated `uid`.
pub struct UserHandle {
    pub uid: String,
    pub meta: Arc<RusqliteMeta>,
    pub auth: Arc<Auth>,
    pub relay: Arc<Relay>,
    pub nodes: Arc<Nodes>,
}

/// Registry managing lazy per-user SQLite DBs, auth, relay, and node hubs.
pub struct UserRegistry {
    data_dir: PathBuf,
    config: Arc<ServerConfig>,
    users: Mutex<HashMap<String, Arc<UserHandle>>>,
    init_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl UserRegistry {
    pub fn new(data_dir: impl Into<PathBuf>, config: Arc<ServerConfig>) -> Self {
        Self {
            data_dir: data_dir.into(),
            config,
            users: Mutex::new(HashMap::new()),
            init_locks: Mutex::new(HashMap::new()),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn db_path(&self, uid: &str) -> PathBuf {
        self.data_dir.join("users").join(format!("{uid}.sqlite"))
    }

    /// Returns a cached `UserHandle` if already loaded in memory without creating disk state.
    pub fn get_if_loaded(&self, uid: &str) -> Option<Arc<UserHandle>> {
        self.users
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(uid)
            .cloned()
    }

    /// Synchronously gets or lazily opens/initializes the `UserHandle` for `uid`.
    /// Concurrent first-opens for the same `uid` are serialized so `CATALOG_SCHEMA_SQL` initializes once.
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
        let _init_guard = per_user_lock.lock().unwrap_or_else(|e| e.into_inner());

        if let Some(existing) = self.get_if_loaded(uid) {
            return Ok(existing);
        }

        let db_path = self.db_path(uid);
        let meta = Arc::new(
            RusqliteMeta::open(&db_path)
                .with_context(|| format!("opening user store for {uid:?}"))?,
        );
        let auth = Arc::new(Auth::new(meta.as_ref(), &self.config)?);
        let relay = Relay::open(self.config.relay.clone(), meta.clone())
            .with_context(|| format!("initializing relay for user {uid:?}"))?;
        let nodes = Arc::new(Nodes::new(self.config.nodes.clone()));
        if self.config.nodes.enabled {
            let rows = crate::nodes::list_nodes(meta.as_ref())?;
            nodes.publish(rows);
        }

        let handle = Arc::new(UserHandle {
            uid: uid.to_owned(),
            meta,
            auth,
            relay,
            nodes,
        });
        self.users
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(uid.to_owned(), handle.clone());
        Ok(handle)
    }

    /// Async-safe wrapper around [`Self::get_or_open`] that offloads initialization to `spawn_blocking`
    /// only on cache miss.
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

    /// Returns all currently loaded `UserHandle`s.
    pub fn loaded_handles(&self) -> Vec<Arc<UserHandle>> {
        self.users
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect()
    }

    /// Discovers existing `<dataDir>/users/<uid>.sqlite` files on disk.
    pub fn known_uids(&self) -> Result<Vec<String>> {
        let dir = self.data_dir.join("users");
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e).with_context(|| format!("reading {}", dir.display())),
        };
        let mut uids = Vec::new();
        for entry in entries {
            let entry = entry?;
            let path = entry.path();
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

    /// Evicts a cached `UserHandle` and closes its active Relay/Nodes WebSockets so subsequent
    /// requests rehydrate cleanly from the underlying SQLite database (e.g. after `import_catalog`).
    pub fn evict_user(&self, uid: &str) {
        let removed = self
            .users
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(uid);
        if let Some(handle) = removed {
            handle.relay.close_all(crate::relay::close::GOING_AWAY, "catalog imported");
            handle.nodes.close_all(crate::nodes::close::GOING_AWAY, "catalog imported");
        }
    }

    /// Closes all active Relay and Nodes WebSockets and shuts down Relay persistence workers.
    pub async fn shutdown(&self) {
        let handles = self.loaded_handles();
        for handle in &handles {
            handle.relay.close_all(crate::relay::close::GOING_AWAY, "going away");
            handle.nodes.close_all(crate::nodes::close::GOING_AWAY, "going away");
        }
        for handle in handles {
            let relay = Arc::clone(&handle.relay);
            relay.flush().await;
            drop(relay);
        }
    }
}
