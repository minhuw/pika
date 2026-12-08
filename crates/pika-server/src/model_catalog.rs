//! Native `pika-server` adapter over [`pika_backend::model_catalog::ModelCatalogCache`].
//!
//! Uses [`LocalObjects`] (`<dataDir>/objects/sys/model-catalog.json`) as the shared L2 store and
//! [`HttpOrFileGet`] (`ureq` HTTP(S) with `If-None-Match` or local file path) as the minimal
//! [`HttpGet`] implementation, deriving both `ModelCatalogResponse` and `PriceTable` from one
//! upstream fetch.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, bail};
pub use pika_backend::model_catalog::{
    CatalogEnvelope, DEFAULT_PRICE_SOURCE, HttpGet, HttpGetOutcome, MODEL_CATALOG_OBJECT_KEY,
    ModelCatalogCache, PriceSnapshot, RefreshOutcome, parse_catalog_ttl_hours,
};
use pika_backend::platform::{ModelCatalogProvider, ModelCatalogSnapshot};
use pika_core::traits::Clock;
use pika_core::util::sha256_hex;
use tokio::sync::Mutex as AsyncMutex;

use crate::jobs::JobScheduler;
use crate::objects::LocalObjects;
use crate::runtime::SystemClock;

const FETCH_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_CATALOG_BYTES: u64 = 64 << 20;

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Minimal native [`HttpGet`] supporting HTTP(S) with `If-None-Match` (`ureq`) and local files.
#[derive(Clone, Copy, Debug, Default)]
pub struct HttpOrFileGet;

fn fetch_http_or_file_sync(source: &str, if_none_match: Option<&str>) -> Result<HttpGetOutcome> {
    if source.starts_with("http://") || source.starts_with("https://") {
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(FETCH_TIMEOUT))
            .http_status_as_error(false)
            .build()
            .new_agent();
        let mut req = agent
            .get(source)
            .header("Accept", "application/json")
            .header("User-Agent", concat!("pika/", env!("CARGO_PKG_VERSION")));
        if let Some(etag) = if_none_match {
            req = req.header("If-None-Match", etag);
        }
        let resp = req
            .call()
            .with_context(|| format!("fetching model catalog from {source}"))?;
        let status = resp.status().as_u16();
        let resp_etag = resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if status == 304 {
            return Ok(HttpGetOutcome::NotModified { etag: resp_etag });
        }
        if status != 200 {
            bail!("upstream {source} returned HTTP {status}");
        }
        let mut buf = Vec::new();
        resp.into_body()
            .into_reader()
            .take(MAX_CATALOG_BYTES + 1)
            .read_to_end(&mut buf)
            .with_context(|| format!("reading model catalog from {source}"))?;
        if buf.len() as u64 > MAX_CATALOG_BYTES {
            bail!("{source} exceeds {} MiB", MAX_CATALOG_BYTES >> 20);
        }
        return Ok(HttpGetOutcome::Ok { body: buf, etag: resp_etag });
    }

    let buf =
        std::fs::read(source).with_context(|| format!("reading model catalog file {source}"))?;
    if buf.len() as u64 > MAX_CATALOG_BYTES {
        bail!("{source} exceeds {} MiB", MAX_CATALOG_BYTES >> 20);
    }
    let synthetic_etag = format!("\"{}\"", sha256_hex(&buf));
    if if_none_match.is_some_and(|tag| tag.trim() == synthetic_etag) {
        return Ok(HttpGetOutcome::NotModified { etag: Some(synthetic_etag) });
    }
    Ok(HttpGetOutcome::Ok { body: buf, etag: Some(synthetic_etag) })
}

impl HttpGet for HttpOrFileGet {
    async fn get(&self, url: &str, if_none_match: Option<&str>) -> Result<HttpGetOutcome> {
        let url_owned = url.to_owned();
        let inm_owned = if_none_match.map(str::to_owned);
        tokio::task::spawn_blocking(move || {
            fetch_http_or_file_sync(&url_owned, inm_owned.as_deref())
        })
        .await
        .context("model catalog fetch task failed")?
    }
}

/// Shared native 3-tier Model Catalog & derived `PriceTable` cache over `LocalObjects`.
pub struct ModelCatalogState {
    cache: ModelCatalogCache,
    objects: LocalObjects,
    source: Option<String>,
    ttl_seconds: u64,
    refresh_lock: AsyncMutex<()>,
}

impl ModelCatalogState {
    /// Opens the `Objects`-backed Model Catalog & price state (`<dataDir>/objects/sys/model-catalog.json`).
    pub fn open(
        data_dir: &Path,
        objects: LocalObjects,
        source: Option<String>,
        ttl: Duration,
    ) -> Result<Self> {
        let ttl_seconds = ttl.as_secs().max(1);
        let cache = ModelCatalogCache::new(ttl_seconds);
        let snap_path = Self::snapshot_path(data_dir);

        match source.as_deref() {
            None => {
                match std::fs::remove_file(&snap_path) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => {
                        return Err(e)
                            .with_context(|| format!("removing {}", snap_path.display()));
                    }
                }
            }
            Some(src) => {
                let existing = std::fs::read(&snap_path)
                    .ok()
                    .and_then(|bytes| cache.load_envelope_bytes(&bytes, Some(src), ttl_seconds));

                // Local file sources (e.g. airgapped/offline fixtures) load eagerly on startup.
                if !src.starts_with("http://")
                    && !src.starts_with("https://")
                    && let Ok(outcome) =
                        fetch_http_or_file_sync(src, existing.as_ref().and_then(|e| e.upstream_etag.as_deref()))
                    && let Ok((envelope, _)) = cache.apply_http_outcome(
                        existing.as_ref(),
                        src,
                        SystemClock.now_ms(),
                        ttl_seconds,
                        outcome,
                    )
                    && let Ok(raw) = envelope.encode()
                {
                    let _ = write_snapshot_atomic(&snap_path, &raw);
                }
            }
        }

        Ok(Self {
            cache,
            objects,
            source,
            ttl_seconds,
            refresh_lock: AsyncMutex::new(()),
        })
    }

    /// Filesystem path of the persisted `sys/model-catalog.json` object inside `LocalObjects`.
    pub fn snapshot_path(data_dir: &Path) -> PathBuf {
        data_dir.join("objects").join(MODEL_CATALOG_OBJECT_KEY)
    }

    pub fn price_snapshot(&self) -> PriceSnapshot {
        self.cache.price_snapshot()
    }

    /// Single-flight async refresh of both catalog and derived prices.
    pub async fn refresh_if_stale(&self) -> RefreshOutcome {
        let _flight = self.refresh_lock.lock().await;
        self.cache
            .refresh_if_stale(
                &self.objects,
                &HttpOrFileGet,
                &SystemClock,
                self.source.as_deref(),
                self.ttl_seconds,
            )
            .await
    }

    /// Spawns a single non-blocking background refresh task when stale and outside cooldown.
    pub fn maybe_spawn_background_refresh(self: &Arc<Self>, jobs: JobScheduler) {
        if self.source.is_none() {
            return;
        }
        if !self
            .cache
            .try_begin_refresh(SystemClock.now_ms(), self.ttl_seconds)
        {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.cache.end_refresh();
            return;
        };
        let this = Arc::clone(self);
        handle.spawn(async move {
            let _guard = RefreshGuard(&this.cache);
            match this.refresh_if_stale().await {
                RefreshOutcome::Updated => {
                    jobs.schedule_reprice_all();
                    tracing::info!("model-catalog: refreshed catalog & prices in background");
                }
                RefreshOutcome::Revalidated => {
                    tracing::debug!("model-catalog: upstream 304 Not Modified");
                }
                RefreshOutcome::StaleOnError(err) => {
                    tracing::warn!(
                        "model-catalog: background refresh failed, serving stale snapshot: {err}"
                    );
                }
                RefreshOutcome::Disabled | RefreshOutcome::FreshCacheHit => {}
            }
        });
    }
}

impl ModelCatalogProvider for ModelCatalogState {
    fn snapshot(&self) -> ModelCatalogSnapshot {
        self.cache.snapshot()
    }
}

struct RefreshGuard<'a>(&'a ModelCatalogCache);

impl Drop for RefreshGuard<'_> {
    fn drop(&mut self) {
        self.0.end_refresh();
    }
}

fn write_snapshot_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!(
        ".model-catalog.{}.{seq}.tmp",
        std::process::id()
    ));
    std::fs::write(&tmp, bytes).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, path)
        .with_context(|| format!("replacing {} with {}", path.display(), tmp.display()))?;
    Ok(())
}
