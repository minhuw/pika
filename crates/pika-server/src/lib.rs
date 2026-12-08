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

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use pika_backend::auth::BackendConfig;
pub use pika_backend::maintenance::ReindexStats;
use pika_backend::model_catalog::{ModelCatalogCache, RefreshOutcome};
use pika_core::model_catalog::DEFAULT_MODEL_CATALOG_TTL_SECONDS;
use pika_core::pricing::PriceTable;
use pika_core::{DEFAULT_UID, EngineConfig, validate_uid};

use crate::config::ServerConfig;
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
        let users = Arc::new(UserRegistry::new(&config.data_dir));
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
