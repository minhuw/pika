//! Disk-cached, single-flight Model Catalog store (`<dataDir>/model-catalog.json`) for native
//! `pika-server` over `pika_core::model_catalog` and `pika_backend::platform::ModelCatalogProvider`.
//!
//! Guarantees:
//! - `<1ms` non-blocking hot-path reads (`ModelCatalogProvider::snapshot` clones an in-memory `Arc`).
//! - 24h disk TTL by default (configurable via `PIKA_CATALOG_TTL_HOURS`).
//! - Conditional upstream revalidation (`ETag` / `If-None-Match` → `304 Not Modified`).
//! - Single-flight mutex (`refresh_lock`) ensuring concurrent refreshes trigger at most 1 upstream fetch.
//! - `stale-if-error` fallback preserving the last good disk/memory snapshot (or bundled fallback).
//! - Full offline respect when `PIKA_PRICES=off` (`source: None`): zero network requests.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use pika_backend::platform::{ModelCatalogProvider, ModelCatalogSnapshot};
use pika_core::model_catalog::{
    DEFAULT_MODEL_CATALOG_TTL_SECONDS, MODEL_CATALOG_SCHEMA_VERSION, ModelCatalogResponse,
    default_model_catalog, merge_models_dev_into_catalog,
};
use pika_core::traits::Clock;
use pika_core::util::sha256_hex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::runtime::SystemClock;

pub const CATALOG_SNAPSHOT_FILE: &str = "model-catalog.json";
const DISK_ENVELOPE_VERSION: u32 = 1;
const FETCH_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_CATALOG_BYTES: u64 = 64 << 20;
const ERROR_RETRY_COOLDOWN_MS: i64 = 5 * 60 * 1000;

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// On-disk cache envelope persisted atomically to `<dataDir>/model-catalog.json`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskCatalogSnapshot {
    pub envelope_version: u32,
    pub source: String,
    pub fetched_at_ms: i64,
    pub ttl_seconds: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_etag: Option<String>,
    pub catalog: ModelCatalogResponse,
}

/// Outcome of a conditional upstream `models.dev/api.json` fetch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpstreamFetchOutcome {
    NotModified { etag: Option<String> },
    Updated { body: Vec<u8>, etag: Option<String> },
}

/// Abstraction over upstream catalog retrieval so tests never hit the live network.
pub trait CatalogUpstreamFetcher: Send + Sync {
    fn fetch(&self, source: &str, if_none_match: Option<&str>) -> Result<UpstreamFetchOutcome>;
}

/// Production upstream fetcher supporting HTTP(S) with `If-None-Match` and local file paths.
#[derive(Clone, Copy, Debug, Default)]
pub struct HttpOrFileCatalogFetcher;

impl CatalogUpstreamFetcher for HttpOrFileCatalogFetcher {
    fn fetch(&self, source: &str, if_none_match: Option<&str>) -> Result<UpstreamFetchOutcome> {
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
                return Ok(UpstreamFetchOutcome::NotModified { etag: resp_etag });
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
            return Ok(UpstreamFetchOutcome::Updated {
                body: buf,
                etag: resp_etag,
            });
        }

        let buf = std::fs::read(source)
            .with_context(|| format!("reading model catalog file {source}"))?;
        if buf.len() as u64 > MAX_CATALOG_BYTES {
            bail!("{source} exceeds {} MiB", MAX_CATALOG_BYTES >> 20);
        }
        let synthetic_etag = format!("\"{}\"", sha256_hex(&buf));
        if if_none_match.is_some_and(|tag| tag.trim() == synthetic_etag) {
            return Ok(UpstreamFetchOutcome::NotModified {
                etag: Some(synthetic_etag),
            });
        }
        Ok(UpstreamFetchOutcome::Updated {
            body: buf,
            etag: Some(synthetic_etag),
        })
    }
}

/// Result of attempting a single-flight catalog refresh.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RefreshOutcome {
    /// Upstream refresh is disabled (`PIKA_PRICES=off`).
    Disabled,
    /// Cached snapshot is still within its configured TTL.
    FreshCacheHit,
    /// Upstream confirmed `304 Not Modified`; TTL window was extended on disk.
    Revalidated,
    /// Upstream returned updated JSON; merged snapshot was persisted on disk.
    Updated,
    /// Upstream fetch or parse failed; existing cached or bundled snapshot remains active.
    StaleOnError(String),
}

struct CatalogMemoryState {
    snapshot: ModelCatalogSnapshot,
    fetched_at_ms: i64,
    upstream_etag: Option<String>,
    last_error_at_ms: Option<i64>,
}

/// Shared 3-tier cached Model Catalog state for native `pika-server`.
pub struct ModelCatalogState {
    data_dir: PathBuf,
    source: Option<String>,
    ttl_seconds: u64,
    ttl_ms: i64,
    clock: Arc<dyn Clock + Send + Sync>,
    fetcher: Arc<dyn CatalogUpstreamFetcher>,
    inner: RwLock<CatalogMemoryState>,
    refresh_lock: Mutex<()>,
    refresh_in_flight: AtomicBool,
}

impl ModelCatalogState {
    /// Opens the disk-backed Model Catalog state for `<dataDir>/model-catalog.json`.
    pub fn open(data_dir: PathBuf, source: Option<String>, ttl: Duration) -> Self {
        Self::with_deps(
            data_dir,
            source,
            ttl,
            Arc::new(SystemClock),
            Arc::new(HttpOrFileCatalogFetcher),
        )
    }

    /// Constructs `ModelCatalogState` with injected clock and upstream fetcher (used by tests).
    pub fn with_deps(
        data_dir: PathBuf,
        source: Option<String>,
        ttl: Duration,
        clock: Arc<dyn Clock + Send + Sync>,
        fetcher: Arc<dyn CatalogUpstreamFetcher>,
    ) -> Self {
        let ttl_seconds = ttl.as_secs().max(1);
        let ttl_ms = i64::try_from(ttl_seconds.saturating_mul(1_000)).unwrap_or(i64::MAX);

        let initial = load_initial_state(&data_dir, source.as_deref(), ttl_seconds);
        let state = Self {
            data_dir,
            source: source.clone(),
            ttl_seconds,
            ttl_ms,
            clock,
            fetcher,
            inner: RwLock::new(initial),
            refresh_lock: Mutex::new(()),
            refresh_in_flight: AtomicBool::new(false),
        };

        // For non-HTTP local file sources (e.g. offline/airgapped fixture files), eagerly load on
        // startup matching `load_initial_prices` behavior.
        if let Some(src) = source.as_deref()
            && !src.starts_with("http://")
            && !src.starts_with("https://")
        {
            let _ = state.refresh_if_stale();
        }

        state
    }

    pub fn snapshot_path(data_dir: &Path) -> PathBuf {
        data_dir.join(CATALOG_SNAPSHOT_FILE)
    }

    pub fn ttl_seconds(&self) -> u64 {
        self.ttl_seconds
    }

    pub fn upstream_etag(&self) -> Option<String> {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .upstream_etag
            .clone()
    }

    fn is_fresh(&self, fetched_at_ms: i64, now_ms: i64) -> bool {
        if fetched_at_ms == i64::MIN {
            return false;
        }
        let age = now_ms.saturating_sub(fetched_at_ms);
        (0..self.ttl_ms).contains(&age)
    }

    /// Spawns a single non-blocking background refresh task if the snapshot is expired, upstream
    /// refresh is enabled, and we are not inside the transient error retry cooldown.
    pub fn maybe_spawn_background_refresh(self: &Arc<Self>) {
        if self.source.is_none() {
            return;
        }
        let now_ms = self.clock.now_ms();
        let should_refresh = {
            let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
            if self.is_fresh(guard.fetched_at_ms, now_ms) {
                false
            } else {
                match guard.last_error_at_ms {
                    Some(err_at) => {
                        let since_err = now_ms.saturating_sub(err_at);
                        !(0..ERROR_RETRY_COOLDOWN_MS).contains(&since_err)
                    }
                    None => true,
                }
            }
        };
        if !should_refresh {
            return;
        }
        if self
            .refresh_in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.refresh_in_flight.store(false, Ordering::Release);
            return;
        };
        let this = Arc::clone(self);
        handle.spawn_blocking(move || {
            let _guard = ResetInFlightGuard(&this.refresh_in_flight);
            let outcome = this.refresh_if_stale();
            if let RefreshOutcome::StaleOnError(err) = outcome {
                tracing::warn!("model-catalog: background refresh failed, serving stale snapshot: {err}");
            }
        });
    }

    /// Single-flight refresh guarded by `refresh_lock`: concurrent callers trigger at most ONE
    /// upstream fetch. On upstream error, preserves the existing snapshot (`stale-if-error`).
    pub fn refresh_if_stale(&self) -> RefreshOutcome {
        let Some(source) = self.source.as_deref() else {
            return RefreshOutcome::Disabled;
        };

        let now_ms = self.clock.now_ms();
        {
            let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
            if self.is_fresh(guard.fetched_at_ms, now_ms) {
                return RefreshOutcome::FreshCacheHit;
            }
        }

        // Single-flight gate: serialize upstream fetches and re-check TTL inside the lock.
        let _flight = self.refresh_lock.lock().unwrap_or_else(|e| e.into_inner());
        let now_ms = self.clock.now_ms();
        let prev_etag = {
            let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
            if self.is_fresh(guard.fetched_at_ms, now_ms) {
                return RefreshOutcome::FreshCacheHit;
            }
            guard.upstream_etag.clone()
        };

        match self.fetcher.fetch(source, prev_etag.as_deref()) {
            Ok(UpstreamFetchOutcome::NotModified { etag }) => {
                let next_etag = etag.or(prev_etag);
                let mut catalog = {
                    let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
                    guard.snapshot.catalog.clone()
                };
                catalog.fetched_at = now_ms;
                catalog.ttl_seconds = self.ttl_seconds;
                let disk_snap = DiskCatalogSnapshot {
                    envelope_version: DISK_ENVELOPE_VERSION,
                    source: source.to_owned(),
                    fetched_at_ms: now_ms,
                    ttl_seconds: self.ttl_seconds,
                    upstream_etag: next_etag.clone(),
                    catalog: catalog.clone(),
                };
                if let Err(err) = save_disk_snapshot(&self.data_dir, &disk_snap) {
                    tracing::warn!("model-catalog: saving revalidated snapshot failed: {err:#}");
                }
                let next_snapshot = ModelCatalogSnapshot::from_catalog(catalog);
                let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
                guard.snapshot = next_snapshot;
                guard.fetched_at_ms = now_ms;
                guard.upstream_etag = next_etag;
                guard.last_error_at_ms = None;
                RefreshOutcome::Revalidated
            }
            Ok(UpstreamFetchOutcome::Updated { body, etag }) => {
                let parsed: Value = match serde_json::from_slice::<Value>(&body) {
                    Ok(v) if v.is_object() => v,
                    Ok(_) => {
                        return self.record_stale_error(
                            now_ms,
                            format!("upstream {source} payload is not a JSON object"),
                        );
                    }
                    Err(e) => {
                        return self.record_stale_error(
                            now_ms,
                            format!("parsing upstream {source} JSON failed: {e}"),
                        );
                    }
                };
                let mut base = default_model_catalog();
                base.ttl_seconds = self.ttl_seconds;
                let mut merged = merge_models_dev_into_catalog(&base, &parsed);
                merged.fetched_at = now_ms;
                merged.ttl_seconds = self.ttl_seconds;

                let next_etag = etag.or(prev_etag);
                let disk_snap = DiskCatalogSnapshot {
                    envelope_version: DISK_ENVELOPE_VERSION,
                    source: source.to_owned(),
                    fetched_at_ms: now_ms,
                    ttl_seconds: self.ttl_seconds,
                    upstream_etag: next_etag.clone(),
                    catalog: merged.clone(),
                };
                if let Err(err) = save_disk_snapshot(&self.data_dir, &disk_snap) {
                    tracing::warn!("model-catalog: saving updated snapshot failed: {err:#}");
                }
                let next_snapshot = ModelCatalogSnapshot::from_catalog(merged);
                let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
                guard.snapshot = next_snapshot;
                guard.fetched_at_ms = now_ms;
                guard.upstream_etag = next_etag;
                guard.last_error_at_ms = None;
                RefreshOutcome::Updated
            }
            Err(err) => self.record_stale_error(now_ms, format!("{err:#}")),
        }
    }

    fn record_stale_error(&self, now_ms: i64, message: String) -> RefreshOutcome {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.last_error_at_ms = Some(now_ms);
        RefreshOutcome::StaleOnError(message)
    }
}

impl ModelCatalogProvider for ModelCatalogState {
    fn snapshot(&self) -> ModelCatalogSnapshot {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot
            .clone()
    }
}

struct ResetInFlightGuard<'a>(&'a AtomicBool);

impl Drop for ResetInFlightGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn bundled_with_ttl(ttl_seconds: u64) -> ModelCatalogSnapshot {
    let mut catalog = default_model_catalog();
    catalog.ttl_seconds = ttl_seconds;
    ModelCatalogSnapshot::from_catalog(catalog)
}

fn load_initial_state(
    data_dir: &Path,
    source: Option<&str>,
    ttl_seconds: u64,
) -> CatalogMemoryState {
    if let Some(src) = source
        && let Some(disk) = load_disk_snapshot(data_dir)
        && disk.source == src
        && disk.catalog.version == MODEL_CATALOG_SCHEMA_VERSION
        && !disk.catalog.models.is_empty()
    {
        let mut catalog = disk.catalog;
        catalog.ttl_seconds = ttl_seconds;
        return CatalogMemoryState {
            snapshot: ModelCatalogSnapshot::from_catalog(catalog),
            fetched_at_ms: disk.fetched_at_ms,
            upstream_etag: disk.upstream_etag,
            last_error_at_ms: None,
        };
    }

    let snapshot = bundled_with_ttl(ttl_seconds);
    let fetched_at_ms = if source.is_some() {
        i64::MIN
    } else {
        snapshot.catalog.fetched_at
    };
    CatalogMemoryState {
        snapshot,
        fetched_at_ms,
        upstream_etag: None,
        last_error_at_ms: None,
    }
}

pub fn load_disk_snapshot(data_dir: &Path) -> Option<DiskCatalogSnapshot> {
    let text = std::fs::read_to_string(ModelCatalogState::snapshot_path(data_dir)).ok()?;
    let snap: DiskCatalogSnapshot = serde_json::from_str(&text).ok()?;
    if snap.envelope_version != DISK_ENVELOPE_VERSION {
        return None;
    }
    Some(snap)
}

fn save_disk_snapshot(data_dir: &Path, snap: &DiskCatalogSnapshot) -> Result<()> {
    std::fs::create_dir_all(data_dir)
        .with_context(|| format!("creating {}", data_dir.display()))?;
    let bytes = serde_json::to_vec(snap).context("encoding model catalog disk snapshot")?;
    let path = ModelCatalogState::snapshot_path(data_dir);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = data_dir.join(format!(
        ".{CATALOG_SNAPSHOT_FILE}.{}.{seq}.tmp",
        std::process::id()
    ));
    std::fs::write(&tmp, &bytes).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, &path)
        .with_context(|| format!("replacing {} with {}", path.display(), tmp.display()))?;
    Ok(())
}

/// Parses `PIKA_CATALOG_TTL_HOURS` into a `Duration` (defaults to 24h when unset/empty/invalid).
pub fn parse_catalog_ttl_hours(raw: Option<&str>) -> Duration {
    let hours = raw
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|h| *h >= 1)
        .map(|h| h.min(24 * 365))
        .unwrap_or(DEFAULT_MODEL_CATALOG_TTL_SECONDS / 3600);
    Duration::from_secs(hours * 3600)
}

#[cfg(test)]
mod tests {
    use std::sync::Barrier;
    use std::sync::atomic::{AtomicI64, AtomicUsize};

    use serde_json::json;
    use tempfile::TempDir;

    use super::*;

    struct ManualClock {
        now: AtomicI64,
    }

    impl ManualClock {
        fn new(initial: i64) -> Self {
            Self {
                now: AtomicI64::new(initial),
            }
        }

        fn advance_ms(&self, delta: i64) {
            self.now.fetch_add(delta, Ordering::SeqCst);
        }
    }

    impl Clock for ManualClock {
        fn now_ms(&self) -> i64 {
            self.now.load(Ordering::SeqCst)
        }
    }

    type MockFetchHandler = Box<dyn Fn(usize, Option<&str>) -> Result<UpstreamFetchOutcome> + Send>;

    struct MockFetcher {
        calls: AtomicUsize,
        last_inm: Mutex<Option<String>>,
        handler: Mutex<MockFetchHandler>,
    }

    impl MockFetcher {
        fn new<F>(f: F) -> Self
        where
            F: Fn(usize, Option<&str>) -> Result<UpstreamFetchOutcome> + Send + 'static,
        {
            Self {
                calls: AtomicUsize::new(0),
                last_inm: Mutex::new(None),
                handler: Mutex::new(Box::new(f)),
            }
        }

        fn call_count(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }

        fn last_if_none_match(&self) -> Option<String> {
            self.last_inm.lock().unwrap().clone()
        }
    }

    impl CatalogUpstreamFetcher for MockFetcher {
        fn fetch(&self, _source: &str, if_none_match: Option<&str>) -> Result<UpstreamFetchOutcome> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
            *self.last_inm.lock().unwrap() = if_none_match.map(str::to_owned);
            let h = self.handler.lock().unwrap();
            h(n, if_none_match)
        }
    }

    #[test]
    fn offline_mode_serves_bundled_catalog_without_fetching() {
        let dir = TempDir::new().unwrap();
        let clock = Arc::new(ManualClock::new(1_800_000_000_000));
        let fetcher = Arc::new(MockFetcher::new(|_, _| {
            panic!("upstream must never be called when PIKA_PRICES=off")
        }));
        let state = ModelCatalogState::with_deps(
            dir.path().to_path_buf(),
            None,
            Duration::from_secs(86_400),
            clock,
            fetcher.clone(),
        );

        assert_eq!(state.refresh_if_stale(), RefreshOutcome::Disabled);
        assert_eq!(fetcher.call_count(), 0);
        let snap = state.snapshot();
        assert_eq!(snap.catalog.models.len(), 9);
        assert_eq!(snap.catalog.index_version, "5.0.2");
        assert!(!ModelCatalogState::snapshot_path(dir.path()).exists());
    }

    #[test]
    fn disk_ttl_etag_revalidation_and_stale_if_error() {
        let dir = TempDir::new().unwrap();
        let start_ms = 1_800_000_000_000i64;
        let clock = Arc::new(ManualClock::new(start_ms));
        let payload = serde_json::to_vec(&json!({
            "anthropic": {
                "models": {
                    "claude-fable-5-2": {
                        "id": "claude-fable-5-2",
                        "name": "Claude Fable 5.2",
                        "release_date": "2026-12-03",
                        "cost": {
                            "input": 7.25,
                            "output": 36.25,
                            "cache_read": 0.18,
                            "cache_write": 9.0
                        },
                        "limit": { "context": 1500000 }
                    }
                }
            }
        }))
        .unwrap();

        let payload_c = payload.clone();
        let fetcher = Arc::new(MockFetcher::new(move |call, inm| match call {
            1 => Ok(UpstreamFetchOutcome::Updated {
                body: payload_c.clone(),
                etag: Some("\"v1-upstream\"".to_owned()),
            }),
            2 => {
                assert_eq!(inm, Some("\"v1-upstream\""));
                Ok(UpstreamFetchOutcome::NotModified {
                    etag: Some("\"v1-upstream\"".to_owned()),
                })
            }
            _ => bail!("upstream timeout"),
        }));

        let state = ModelCatalogState::with_deps(
            dir.path().to_path_buf(),
            Some("https://models.dev/api.json".to_owned()),
            Duration::from_secs(3600), // 1h TTL
            clock.clone(),
            fetcher.clone(),
        );

        // Initial fetch populates disk snapshot + merges live pricing
        assert_eq!(state.refresh_if_stale(), RefreshOutcome::Updated);
        assert_eq!(fetcher.call_count(), 1);
        assert!(ModelCatalogState::snapshot_path(dir.path()).exists());
        let snap1 = state.snapshot();
        let fable = &snap1.catalog.models[0];
        assert!((fable.price.input - 7.25).abs() < 1e-12);
        assert_eq!(fable.context_window, 1_500_000);
        assert_eq!(fable.context_label, "1.5M");
        assert_eq!(fable.released, "Dec 2026");
        assert_eq!(fable.score_by_effort.max, 65.0);

        // Within 1h TTL -> cache hit, 0 extra upstream calls
        clock.advance_ms(30 * 60 * 1000);
        assert_eq!(state.refresh_if_stale(), RefreshOutcome::FreshCacheHit);
        assert_eq!(fetcher.call_count(), 1);

        // Restart from disk within TTL -> loads disk snapshot cleanly with 0 upstream calls
        let reopened = ModelCatalogState::with_deps(
            dir.path().to_path_buf(),
            Some("https://models.dev/api.json".to_owned()),
            Duration::from_secs(3600),
            clock.clone(),
            fetcher.clone(),
        );
        assert_eq!(reopened.refresh_if_stale(), RefreshOutcome::FreshCacheHit);
        assert_eq!(fetcher.call_count(), 1);
        assert!((reopened.snapshot().catalog.models[0].price.input - 7.25).abs() < 1e-12);
        assert_eq!(reopened.upstream_etag().as_deref(), Some("\"v1-upstream\""));

        // Past 1h TTL -> conditional If-None-Match receives 304 Not Modified and extends TTL
        clock.advance_ms(31 * 60 * 1000);
        assert_eq!(reopened.refresh_if_stale(), RefreshOutcome::Revalidated);
        assert_eq!(fetcher.call_count(), 2);
        assert_eq!(fetcher.last_if_none_match().as_deref(), Some("\"v1-upstream\""));
        assert!((reopened.snapshot().catalog.models[0].price.input - 7.25).abs() < 1e-12);

        // Past another 1h TTL when upstream fails -> stale-if-error preserves cached merged data!
        clock.advance_ms(61 * 60 * 1000);
        let err_outcome = reopened.refresh_if_stale();
        assert!(matches!(err_outcome, RefreshOutcome::StaleOnError(_)));
        assert_eq!(fetcher.call_count(), 3);
        let stale_snap = reopened.snapshot();
        assert!((stale_snap.catalog.models[0].price.input - 7.25).abs() < 1e-12);
        assert_eq!(stale_snap.catalog.models[0].score_by_effort.max, 65.0);
        // Disk snapshot still intact
        let disk = load_disk_snapshot(dir.path()).unwrap();
        assert!((disk.catalog.models[0].price.input - 7.25).abs() < 1e-12);
    }

    #[test]
    fn single_flight_mutex_limits_concurrent_refreshes_to_one_upstream_call() {
        let dir = TempDir::new().unwrap();
        let clock = Arc::new(ManualClock::new(1_800_000_000_000));
        let payload = serde_json::to_vec(&json!({
            "openai": {
                "models": {
                    "gpt-6.2-sol": {
                        "id": "gpt-6.2-sol",
                        "name": "GPT-6.2 Sol",
                        "cost": { "input": 1.75, "output": 8.75, "cache_read": 0.0875 }
                    }
                }
            }
        }))
        .unwrap();

        let fetcher = Arc::new(MockFetcher::new(move |_, _| {
            std::thread::sleep(Duration::from_millis(40));
            Ok(UpstreamFetchOutcome::Updated {
                body: payload.clone(),
                etag: Some("\"sf-etag\"".to_owned()),
            })
        }));

        let state = Arc::new(ModelCatalogState::with_deps(
            dir.path().to_path_buf(),
            Some("https://models.dev/api.json".to_owned()),
            Duration::from_secs(86_400),
            clock,
            fetcher.clone(),
        ));

        let n_threads = 8;
        let barrier = Arc::new(Barrier::new(n_threads));
        let mut handles = Vec::with_capacity(n_threads);
        for _ in 0..n_threads {
            let s = Arc::clone(&state);
            let b = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                b.wait();
                s.refresh_if_stale()
            }));
        }

        let mut updated = 0usize;
        let mut hits = 0usize;
        for h in handles {
            match h.join().unwrap() {
                RefreshOutcome::Updated => updated += 1,
                RefreshOutcome::FreshCacheHit => hits += 1,
                other => panic!("unexpected outcome: {other:?}"),
            }
        }
        assert_eq!(updated, 1);
        assert_eq!(hits, n_threads - 1);
        assert_eq!(fetcher.call_count(), 1);
    }

    #[test]
    fn ttl_hours_parser_respects_bounds_and_default() {
        assert_eq!(parse_catalog_ttl_hours(None), Duration::from_secs(24 * 3600));
        assert_eq!(parse_catalog_ttl_hours(Some("")), Duration::from_secs(24 * 3600));
        assert_eq!(parse_catalog_ttl_hours(Some("0")), Duration::from_secs(24 * 3600));
        assert_eq!(parse_catalog_ttl_hours(Some("bad")), Duration::from_secs(24 * 3600));
        assert_eq!(parse_catalog_ttl_hours(Some("6")), Duration::from_secs(6 * 3600));
        assert_eq!(parse_catalog_ttl_hours(Some("48")), Duration::from_secs(48 * 3600));
    }
}
