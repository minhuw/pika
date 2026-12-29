//! Thin standalone native adapter for Pika over `pika-core` + `pika-backend`.
//!
//! Provides local `rusqlite` metadata, filesystem object storage, Axum HTTP/WebSocket transport,
//! background job scheduling, and the `pika` CLI while delegating all domain logic to `pika-backend`.

pub mod cli;
pub mod config;
pub mod http;
pub mod jobs;
pub mod meta;
pub mod model_catalog;
pub mod objects;
pub mod runtime;
pub mod users;
pub mod ws;

use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use pika_backend::auth::{
    BackendConfig, LoginSecret, clear_login_counters, password_fingerprint,
    revoke_sessions_for_new_secret, stored_password_hash,
};
pub use pika_backend::maintenance::ReindexStats;
use pika_backend::model_catalog::{ModelCatalogCache, RefreshOutcome};
use pika_core::model_catalog::DEFAULT_MODEL_CATALOG_TTL_SECONDS;
use pika_core::pricing::PriceTable;
use pika_core::{DEFAULT_UID, EngineConfig, validate_uid};
use tokio::sync::Semaphore;

use crate::config::{AuthMode, ServerConfig};
use crate::http::AppState;
use crate::jobs::JobScheduler;
use crate::meta::RusqliteMeta;
use crate::model_catalog::ModelCatalogState;
use crate::objects::LocalObjects;
use crate::runtime::{RealZstd, SystemClock, UlidIdGen};
use crate::users::UserRegistry;

/// The commit this binary was built from, as 7 hex digits, or empty when unavailable (`build.rs`).
pub const REVISION: &str = env!("PIKA_REVISION_SHORT");

const PRICE_CHECK_EVERY: Duration = Duration::from_secs(60 * 60);

/// Password checks are slow by design; this many may run at once in the whole process.
const MAX_PASSWORD_CHECKS: usize = 2;

/// Returned by `pika serve` in `AuthMode::Password` when no password is configured (exit status 2).
#[derive(Debug)]
pub struct NoPassword;

impl fmt::Display for NoPassword {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("no password configured. Run 'pika password set', pass --password / --password-file, or start with --auth none / --auth proxy.")
    }
}

impl std::error::Error for NoPassword {}

/// Top-level native runtime owning local storage, user registry, and job runner.
pub struct ServerRuntime {
    pub config: Arc<ServerConfig>,
    pub backend_config: Arc<BackendConfig>,
    pub engine_config: EngineConfig,
    pub objects: LocalObjects,
    pub users: Arc<UserRegistry>,
    pub jobs: JobScheduler,
    pub model_catalog: Arc<ModelCatalogState>,
    /// One permit per running password check, shared by every user and router.
    pub password_checks: Arc<Semaphore>,
}

impl ServerRuntime {
    pub fn open(config: ServerConfig) -> Result<Self> {
        let configured_password = config.resolve_configured_password()?;
        Self::open_with_password(config, configured_password.as_deref())
    }

    pub fn open_with_password(
        config: ServerConfig,
        configured_password: Option<&str>,
    ) -> Result<Self> {
        if matches!(
            config.visitor_analytics,
            crate::config::VisitorAnalytics::Proxy | crate::config::VisitorAnalytics::Cloudflare
        ) && !config.trust_proxy
        {
            anyhow::bail!("visitor analytics proxy and cloudflare modes require --trust-proxy");
        }
        std::fs::create_dir_all(&config.data_dir)
            .with_context(|| format!("creating {}", config.data_dir.display()))?;

        let objects = LocalObjects::new(config.data_dir.join("objects"))?;
        let backend_config = Arc::new(config.to_backend_config(configured_password));
        let config = Arc::new(config);
        let engine_config = EngineConfig::default();

        let model_catalog = Arc::new(ModelCatalogState::open(
            &config.data_dir,
            objects.clone(),
            config.prices.clone(),
            config.catalog_ttl,
        )?);
        let users = UserRegistry::new(&config.data_dir)
            .with_vault_key(config.vault_key.clone());
        let fingerprint = prepare_logins(&users, config.auth, configured_password)?;
        let users = Arc::new(users.with_password_fingerprint(fingerprint));
        let jobs = JobScheduler::start(
            Arc::clone(&config),
            engine_config.clone(),
            Arc::clone(&users),
            objects.clone(),
            Arc::clone(&model_catalog),
        );
        jobs.schedule_reprice_all();

        Ok(Self {
            config,
            backend_config,
            engine_config,
            objects,
            users,
            jobs,
            model_catalog,
            password_checks: Arc::new(Semaphore::new(MAX_PASSWORD_CHECKS)),
        })
    }

    pub fn app_state(&self) -> AppState {
        AppState {
            config: Arc::clone(&self.config),
            backend_config: Arc::clone(&self.backend_config),
            engine_config: self.engine_config.clone(),
            objects: self.objects.clone(),
            users: Arc::clone(&self.users),
            jobs: self.jobs.clone(),
            model_catalog: Arc::clone(&self.model_catalog),
            password_checks: Arc::clone(&self.password_checks),
        }
    }

    /// Starts periodic background refresh of the unified Model Catalog & derived `PriceTable`.
    pub fn start_pricing_refresh(&self) {
        let Some(source) = self.config.prices.clone() else {
            return;
        };
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let model_catalog = Arc::clone(&self.model_catalog);
        let jobs = self.jobs.clone();
        handle.spawn(async move {
            loop {
                match model_catalog.refresh_if_stale().await {
                    RefreshOutcome::Updated => {
                        let count = model_catalog.price_snapshot().table.len();
                        jobs.schedule_reprice_all();
                        tracing::info!(
                            "model-catalog: refreshed snapshot ({count} prices) from {source}"
                        );
                    }
                    RefreshOutcome::Revalidated => {
                        tracing::debug!("model-catalog: upstream 304 Not Modified for {source}");
                    }
                    RefreshOutcome::StaleOnError(err) => {
                        tracing::warn!(
                            "model-catalog: fetching {source} failed, retrying within an hour: {err}"
                        );
                    }
                    RefreshOutcome::Disabled | RefreshOutcome::FreshCacheHit => {}
                }
                tokio::time::sleep(PRICE_CHECK_EVERY).await;
            }
        });
    }

    pub async fn shutdown(&self) {
        self.users.shutdown();
        self.jobs.shutdown().await;
    }
}

/// The fingerprint work of one start. Computing and checking one are both slow by design, so
/// databases with the same secret share a fingerprint, and equal stored ones are checked once.
#[derive(Default)]
struct Fingerprints {
    current: HashMap<LoginSecret, String>,
    checked: HashMap<(LoginSecret, String), bool>,
}

impl Fingerprints {
    fn matches(&mut self, secret: &LoginSecret, stored: String) -> bool {
        let matches = *self
            .checked
            .entry((secret.clone(), stored.clone()))
            .or_insert_with(|| secret.matches_fingerprint(&stored));
        if matches {
            self.current.entry(secret.clone()).or_insert(stored);
        }
        matches
    }

    /// The fingerprint to store for `secret`: one that matched it, or else a new one.
    fn current(&mut self, secret: &LoginSecret) -> &str {
        self.current
            .entry(secret.clone())
            .or_insert_with(|| secret.fingerprint(&UlidIdGen))
    }
}

/// Deletes the login counters of every user database and, in password mode, revokes the sessions
/// of those whose login secret is not the one of the previous start. One database is open at a
/// time. Returns the fingerprint of the configured password, for databases that do not exist yet.
fn prepare_logins(
    users: &UserRegistry,
    auth: AuthMode,
    configured_password: Option<&str>,
) -> Result<Option<String>> {
    let configured = configured_password
        .filter(|_| auth == AuthMode::Password)
        .map(|password| LoginSecret::Configured(password.to_owned()));
    let mut fingerprints = Fingerprints::default();
    for uid in users.known_uids()? {
        let path = users.db_path(&uid);
        let meta = RusqliteMeta::open(&path)
            .and_then(|meta| clear_login_counters(&meta).map(|_| meta))
            .with_context(|| format!("clearing the login counters in {}", path.display()))?;
        if auth == AuthMode::Password {
            let revoked = revoke_if_secret_changed(&meta, configured.as_ref(), &mut fingerprints)
                .with_context(|| format!("comparing the login secret in {}", path.display()))?;
            if revoked > 0 {
                tracing::info!(
                    "the login secret of user {uid:?} changed: signed out {revoked} browser sessions"
                );
            }
        }
    }
    Ok(configured.map(|secret| fingerprints.current(&secret).to_owned()))
}

/// Revokes every session unless the fingerprint matches the secret in effect. A missing
/// fingerprint is a change, and so is a missing secret: nobody could log in with it.
fn revoke_if_secret_changed(
    meta: &RusqliteMeta,
    configured: Option<&LoginSecret>,
    fingerprints: &mut Fingerprints,
) -> Result<usize> {
    let secret = match configured {
        Some(secret) => Some(secret.clone()),
        None => stored_password_hash(meta)?.map(LoginSecret::Stored),
    };
    let Some(secret) = secret else {
        return revoke_sessions_for_new_secret(meta, None);
    };
    if let Some(stored) = password_fingerprint(meta)?
        && fingerprints.matches(&secret, stored)
    {
        return Ok(0);
    }
    revoke_sessions_for_new_secret(meta, Some(fingerprints.current(&secret)))
}

/// Reindexes a single local user database via `pika_backend::maintenance::reindex_user`.
pub async fn reindex_user(
    data_dir: PathBuf,
    uid: &str,
    prices_enabled: bool,
) -> Result<ReindexStats> {
    validate_uid(uid).map_err(|e| anyhow!("invalid uid {uid:?}: {e}"))?;
    let db_path = data_dir.join("users").join(format!("{uid}.sqlite"));
    if !db_path.exists() {
        return Ok(ReindexStats::default());
    }
    let cfg = EngineConfig::default();
    let objects = LocalObjects::new(data_dir.join("objects"))?;
    let meta = RusqliteMeta::open(&db_path)?;
    let prices = if prices_enabled {
        let cache = ModelCatalogCache::new(DEFAULT_MODEL_CATALOG_TTL_SECONDS);
        let loaded = cache
            .load_from_objects(&objects, &SystemClock, None, DEFAULT_MODEL_CATALOG_TTL_SECONDS)
            .await;
        loaded.prices.table
    } else {
        Arc::new(PriceTable::default())
    };
    pika_backend::maintenance::reindex_user(
        &cfg,
        &meta,
        &objects,
        &RealZstd,
        &SystemClock,
        &UlidIdGen,
        prices.as_ref(),
        uid,
    )
    .await
}

/// Lists user ids present under `<dataDir>/users/*.sqlite` (falling back to `DEFAULT_UID`).
pub fn discover_or_default_uids(data_dir: &Path) -> Result<Vec<String>> {
    let mut uids = crate::users::list_user_db_uids(data_dir)?;
    if uids.is_empty() {
        uids.push(DEFAULT_UID.to_owned());
    }
    Ok(uids)
}
