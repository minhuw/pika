//! Unified 3-tier `Objects`-backed Model Catalog & derived `PriceTable` cache shared by
//! both native `pika-server` and Cloudflare `workers/pika-edge`.
//!
//! Tiers:
//! - **L1**: Process/isolate in-memory `RwLock` (`<1ms` non-blocking `Arc` clone).
//! - **L2**: Shared `Objects` snapshot at [`MODEL_CATALOG_OBJECT_KEY`] (`sys/model-catalog.json`).
//! - **L3**: Bundled `default-model-catalog.json` fallback + empty `PriceTable`.
//!
//! Fetches `models.dev/api.json` at most once per TTL window (24h default, configurable via
//! `PIKA_CATALOG_TTL_HOURS`) with conditional `If-None-Match` (`304 Not Modified`), single-flight
//! gating, 5-minute error retry cooldown, and `stale-if-error` fallback. Derives BOTH
//! [`ModelCatalogResponse`] and [`PriceTable`] from that single upstream payload.

use std::collections::BTreeMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use anyhow::Result;
use pika_core::model_catalog::{
    DEFAULT_MODEL_CATALOG_TTL_SECONDS, MODEL_CATALOG_SCHEMA_VERSION, ModelCatalogResponse,
    default_model_catalog, merge_models_dev_into_catalog,
};
use pika_core::pricing::{self, Price, PriceTable};
use pika_core::traits::{Clock, MaybeSend, MaybeSync, Objects};
use pika_core::util::sha256_hex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::platform::{ModelCatalogProvider, ModelCatalogSnapshot};

/// Shared `Objects` key storing the merged Model Catalog + derived price table snapshot.
pub const MODEL_CATALOG_OBJECT_KEY: &str = "sys/model-catalog.json";

/// Default upstream `models.dev` catalog URL.
pub const DEFAULT_PRICE_SOURCE: &str = pricing::DEFAULT_SOURCE;

const ENVELOPE_VERSION: u32 = 1;
const ERROR_RETRY_COOLDOWN_MS: i64 = 5 * 60 * 1000;

/// Outcome of a conditional upstream HTTP GET (`If-None-Match`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HttpGetOutcome {
    NotModified { etag: Option<String> },
    Ok { body: Vec<u8>, etag: Option<String> },
}

/// Minimal runtime-neutral conditional HTTP GET trait (native `ureq`/file, Edge `worker::Fetch`).
pub trait HttpGet: MaybeSend + MaybeSync {
    fn get<'a>(
        &'a self,
        url: &'a str,
        if_none_match: Option<&'a str>,
    ) -> impl Future<Output = Result<HttpGetOutcome>> + MaybeSend + 'a;
}

/// Persisted `Objects` snapshot envelope stored at [`MODEL_CATALOG_OBJECT_KEY`].
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEnvelope {
    pub envelope_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub fetched_at_ms: i64,
    pub ttl_seconds: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_etag: Option<String>,
    pub catalog: ModelCatalogResponse,
    #[serde(default)]
    pub prices: BTreeMap<String, Price>,
}

impl CatalogEnvelope {
    pub fn decode(bytes: &[u8]) -> Option<Self> {
        let env: Self = serde_json::from_slice(bytes).ok()?;
        if env.envelope_version != ENVELOPE_VERSION
            || env.catalog.version != MODEL_CATALOG_SCHEMA_VERSION
            || env.catalog.models.is_empty()
        {
            return None;
        }
        Some(env)
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        Ok(serde_json::to_vec(self)?)
    }

    fn matches_source(&self, expected_source: Option<&str>) -> bool {
        match (expected_source, self.source.as_deref()) {
            (Some(exp), Some(actual)) => exp == actual,
            _ => true,
        }
    }
}

/// Active immutable `PriceTable` snapshot paired with its deterministic change signature.
#[derive(Clone)]
pub struct PriceSnapshot {
    pub table: Arc<PriceTable>,
    pub signature: Vec<u8>,
}

impl PriceSnapshot {
    pub fn from_table(table: PriceTable) -> Self {
        let signature = compute_price_signature(&table);
        Self { table: Arc::new(table), signature }
    }

    pub fn empty() -> Self {
        Self::from_table(PriceTable::default())
    }
}

/// Computes a deterministic signature for `reprice_chunk` change detection (`b"off"` when empty).
pub fn compute_price_signature(table: &PriceTable) -> Vec<u8> {
    if table.is_empty() {
        return b"off".to_vec();
    }
    let mut entries: Vec<_> = table.iter().collect();
    entries.sort_by_key(|(a, _)| *a);
    let json = serde_json::to_vec(&entries).unwrap_or_default();
    sha256_hex(&json).into_bytes()
}

/// Result of reading the L2 `Objects` snapshot (or L3 bundled fallback).
#[derive(Clone)]
pub struct CatalogLoadResult {
    pub snapshot: ModelCatalogSnapshot,
    pub prices: PriceSnapshot,
    pub fetched_at_ms: i64,
    pub upstream_etag: Option<String>,
    pub needs_refresh: bool,
    pub from_objects: bool,
}

/// Result of attempting a catalog & price refresh.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RefreshOutcome {
    /// Upstream refresh is disabled (`PIKA_PRICES=off` / no configured source).
    Disabled,
    /// L1 or L2 cached snapshot is still within its configured TTL.
    FreshCacheHit,
    /// Upstream confirmed `304 Not Modified`; TTL window was extended in `Objects`.
    Revalidated,
    /// Upstream returned updated JSON; merged catalog + derived prices persisted to `Objects`.
    Updated,
    /// Upstream fetch or parse failed; existing cached or bundled snapshot remains active.
    StaleOnError(String),
}

struct CacheInner {
    snapshot: ModelCatalogSnapshot,
    prices: PriceSnapshot,
    fetched_at_ms: i64,
    upstream_etag: Option<String>,
    last_error_at_ms: Option<i64>,
}

/// Shared 3-tier Model Catalog & derived `PriceTable` cache.
pub struct ModelCatalogCache {
    inner: RwLock<CacheInner>,
    refresh_in_flight: AtomicBool,
}

impl ModelCatalogCache {
    /// Creates an empty L1 cache initialized with the bundled fallback catalog and empty prices.
    pub fn new(ttl_seconds: u64) -> Self {
        Self {
            inner: RwLock::new(CacheInner {
                snapshot: bundled_snapshot_with_ttl(ttl_seconds),
                prices: PriceSnapshot::empty(),
                fetched_at_ms: i64::MIN,
                upstream_etag: None,
                last_error_at_ms: None,
            }),
            refresh_in_flight: AtomicBool::new(false),
        }
    }

    pub fn snapshot(&self) -> ModelCatalogSnapshot {
        self.inner.read().unwrap_or_else(|e| e.into_inner()).snapshot.clone()
    }

    pub fn price_snapshot(&self) -> PriceSnapshot {
        self.inner.read().unwrap_or_else(|e| e.into_inner()).prices.clone()
    }

    pub fn upstream_etag(&self) -> Option<String> {
        self.inner.read().unwrap_or_else(|e| e.into_inner()).upstream_etag.clone()
    }

    pub fn fetched_at_ms(&self) -> i64 {
        self.inner.read().unwrap_or_else(|e| e.into_inner()).fetched_at_ms
    }

    /// Returns the L1 snapshot when still within `ttl_seconds`.
    pub fn get_fresh(&self, now_ms: i64, ttl_seconds: u64) -> Option<ModelCatalogSnapshot> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        if is_within_ttl(guard.fetched_at_ms, now_ms, ttl_seconds) {
            Some(guard.snapshot.clone())
        } else {
            None
        }
    }

    /// Marks the L1 bundled snapshot fresh at `now_ms` (e.g. zero-config Edge bundled mode).
    pub fn cache_bundled_l1(&self, now_ms: i64, ttl_seconds: u64) {
        let snap = bundled_snapshot_with_ttl(ttl_seconds);
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.snapshot = snap;
        guard.prices = PriceSnapshot::empty();
        guard.fetched_at_ms = now_ms;
        guard.upstream_etag = None;
    }

    /// Attempts to claim the single-flight refresh slot when stale and outside error cooldown.
    pub fn try_begin_refresh(&self, now_ms: i64, ttl_seconds: u64) -> bool {
        let should_refresh = {
            let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
            if is_within_ttl(guard.fetched_at_ms, now_ms, ttl_seconds) {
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
            return false;
        }
        self.refresh_in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    /// Releases the single-flight refresh flag claimed by [`Self::try_begin_refresh`].
    pub fn end_refresh(&self) {
        self.refresh_in_flight.store(false, Ordering::Release);
    }

    /// Decodes a persisted `CatalogEnvelope` into L1 memory if valid and matching `expected_source`.
    pub fn load_envelope_bytes(
        &self,
        bytes: &[u8],
        expected_source: Option<&str>,
        ttl_seconds: u64,
    ) -> Option<CatalogEnvelope> {
        let mut env = CatalogEnvelope::decode(bytes)?;
        if !env.matches_source(expected_source) {
            return None;
        }
        let ttl_seconds = ttl_seconds.max(1);
        env.catalog.ttl_seconds = ttl_seconds;
        let snapshot = ModelCatalogSnapshot::from_catalog(env.catalog.clone());
        let prices = PriceSnapshot::from_table(PriceTable::new(env.prices.clone()));
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.snapshot = snapshot;
        guard.prices = prices;
        guard.fetched_at_ms = env.fetched_at_ms;
        guard.upstream_etag = env.upstream_etag.clone();
        guard.last_error_at_ms = None;
        Some(env)
    }

    /// Reads the L2 `Objects` snapshot (`sys/model-catalog.json`) into L1, falling back to L3
    /// bundled defaults on miss/corrupt/source-mismatch without performing any upstream HTTP I/O.
    pub async fn load_from_objects<O: Objects>(
        &self,
        objs: &O,
        clock: &dyn Clock,
        expected_source: Option<&str>,
        ttl_seconds: u64,
    ) -> CatalogLoadResult {
        let ttl_seconds = ttl_seconds.max(1);
        let now_ms = clock.now_ms();

        if let Ok(bytes) = objs.get_all(MODEL_CATALOG_OBJECT_KEY).await
            && let Some(env) = self.load_envelope_bytes(&bytes, expected_source, ttl_seconds)
        {
            let fresh = is_within_ttl(env.fetched_at_ms, now_ms, ttl_seconds);
            let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
            return CatalogLoadResult {
                snapshot: guard.snapshot.clone(),
                prices: guard.prices.clone(),
                fetched_at_ms: env.fetched_at_ms,
                upstream_etag: env.upstream_etag,
                needs_refresh: !fresh,
                from_objects: true,
            };
        }

        CatalogLoadResult {
            snapshot: bundled_snapshot_with_ttl(ttl_seconds),
            prices: PriceSnapshot::empty(),
            fetched_at_ms: i64::MIN,
            upstream_etag: None,
            needs_refresh: true,
            from_objects: false,
        }
    }

    /// Applies a fetched [`HttpGetOutcome`] to build the next [`CatalogEnvelope`] and update L1.
    pub fn apply_http_outcome(
        &self,
        existing: Option<&CatalogEnvelope>,
        source: &str,
        now_ms: i64,
        ttl_seconds: u64,
        outcome: HttpGetOutcome,
    ) -> std::result::Result<(CatalogEnvelope, RefreshOutcome), String> {
        let ttl_seconds = ttl_seconds.max(1);
        let (envelope, refresh_outcome) = match outcome {
            HttpGetOutcome::NotModified { etag } => {
                let (mut catalog, prices_map, prev_etag) = match existing {
                    Some(env) => (
                        env.catalog.clone(),
                        env.prices.clone(),
                        env.upstream_etag.clone(),
                    ),
                    None => {
                        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
                        let prices_map = guard
                            .prices
                            .table
                            .iter()
                            .map(|(k, v)| (k.clone(), v.clone()))
                            .collect();
                        (
                            guard.snapshot.catalog.clone(),
                            prices_map,
                            guard.upstream_etag.clone(),
                        )
                    }
                };
                catalog.fetched_at = now_ms;
                catalog.ttl_seconds = ttl_seconds;
                let next_etag = etag.or(prev_etag);
                (
                    CatalogEnvelope {
                        envelope_version: ENVELOPE_VERSION,
                        source: Some(source.to_owned()),
                        fetched_at_ms: now_ms,
                        ttl_seconds,
                        upstream_etag: next_etag,
                        catalog,
                        prices: prices_map,
                    },
                    RefreshOutcome::Revalidated,
                )
            }
            HttpGetOutcome::Ok { body, etag } => {
                let parsed: Value = match serde_json::from_slice::<Value>(&body) {
                    Ok(v) if v.is_object() => v,
                    Ok(_) => {
                        return Err(format!("upstream {source} payload is not a JSON object"));
                    }
                    Err(e) => {
                        return Err(format!("parsing upstream {source} JSON failed: {e}"));
                    }
                };
                let mut base = default_model_catalog();
                base.ttl_seconds = ttl_seconds;
                let mut merged = merge_models_dev_into_catalog(&base, &parsed);
                merged.fetched_at = now_ms;
                merged.ttl_seconds = ttl_seconds;

                let prices_table = pricing::from_models_dev(&parsed).unwrap_or_default();
                let prices_map: BTreeMap<String, Price> = prices_table
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();

                let prev_etag = existing
                    .and_then(|e| e.upstream_etag.clone())
                    .or_else(|| self.upstream_etag());
                let next_etag = etag.or(prev_etag);
                (
                    CatalogEnvelope {
                        envelope_version: ENVELOPE_VERSION,
                        source: Some(source.to_owned()),
                        fetched_at_ms: now_ms,
                        ttl_seconds,
                        upstream_etag: next_etag,
                        catalog: merged,
                        prices: prices_map,
                    },
                    RefreshOutcome::Updated,
                )
            }
        };

        let next_snapshot = ModelCatalogSnapshot::from_catalog(envelope.catalog.clone());
        let next_prices = PriceSnapshot::from_table(PriceTable::new(envelope.prices.clone()));
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.snapshot = next_snapshot;
        guard.prices = next_prices;
        guard.fetched_at_ms = envelope.fetched_at_ms;
        guard.upstream_etag = envelope.upstream_etag.clone();
        guard.last_error_at_ms = None;

        Ok((envelope, refresh_outcome))
    }

    pub fn record_stale_error(&self, now_ms: i64, message: String) -> RefreshOutcome {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.last_error_at_ms = Some(now_ms);
        RefreshOutcome::StaleOnError(message)
    }

    /// Refreshes the catalog + derived `PriceTable` from `source` via `http` and persists the
    /// merged [`CatalogEnvelope`] to `objs` at [`MODEL_CATALOG_OBJECT_KEY`] when stale.
    ///
    /// Re-checks L2 `Objects` freshness before fetching upstream so concurrent isolates or
    /// processes reuse a freshly persisted snapshot without redundant fetches.
    pub async fn refresh_if_stale<O: Objects, H: HttpGet>(
        &self,
        objs: &O,
        http: &H,
        clock: &dyn Clock,
        source: Option<&str>,
        ttl_seconds: u64,
    ) -> RefreshOutcome {
        let Some(source) = source else {
            return RefreshOutcome::Disabled;
        };
        let ttl_seconds = ttl_seconds.max(1);
        let now_ms = clock.now_ms();

        if self.get_fresh(now_ms, ttl_seconds).is_some() {
            return RefreshOutcome::FreshCacheHit;
        }

        // Re-check shared L2 object so another isolate/process's fresh write wins cleanly.
        let existing = objs
            .get_all(MODEL_CATALOG_OBJECT_KEY)
            .await
            .ok()
            .and_then(|bytes| CatalogEnvelope::decode(&bytes))
            .filter(|env| env.matches_source(Some(source)));

        if let Some(env) = existing.as_ref()
            && is_within_ttl(env.fetched_at_ms, now_ms, ttl_seconds)
        {
            let mut cat = env.catalog.clone();
            cat.ttl_seconds = ttl_seconds;
            let snap = ModelCatalogSnapshot::from_catalog(cat);
            let prices = PriceSnapshot::from_table(PriceTable::new(env.prices.clone()));
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            guard.snapshot = snap;
            guard.prices = prices;
            guard.fetched_at_ms = env.fetched_at_ms;
            guard.upstream_etag = env.upstream_etag.clone();
            guard.last_error_at_ms = None;
            return RefreshOutcome::FreshCacheHit;
        }

        let prev_etag = existing
            .as_ref()
            .and_then(|e| e.upstream_etag.clone())
            .or_else(|| self.upstream_etag());

        let fetch_outcome = match http.get(source, prev_etag.as_deref()).await {
            Ok(outcome) => outcome,
            Err(err) => return self.record_stale_error(now_ms, format!("{err:#}")),
        };

        let (envelope, outcome) = match self.apply_http_outcome(
            existing.as_ref(),
            source,
            now_ms,
            ttl_seconds,
            fetch_outcome,
        ) {
            Ok(v) => v,
            Err(msg) => return self.record_stale_error(now_ms, msg),
        };

        if let Ok(raw) = envelope.encode() {
            let _ = objs.put(MODEL_CATALOG_OBJECT_KEY, raw).await;
        }
        outcome
    }
}

impl ModelCatalogProvider for ModelCatalogCache {
    fn snapshot(&self) -> ModelCatalogSnapshot {
        self.snapshot()
    }
}

/// Parses optional `PIKA_CATALOG_TTL_HOURS` into TTL seconds (default 24h = `86400`).
pub fn parse_catalog_ttl_seconds(raw: Option<&str>) -> u64 {
    let hours = raw
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|h| *h >= 1)
        .map(|h| h.min(24 * 365))
        .unwrap_or(DEFAULT_MODEL_CATALOG_TTL_SECONDS / 3600);
    hours * 3600
}

/// Parses optional `PIKA_CATALOG_TTL_HOURS` into a [`Duration`] (default 24h).
pub fn parse_catalog_ttl_hours(raw: Option<&str>) -> Duration {
    Duration::from_secs(parse_catalog_ttl_seconds(raw))
}

pub fn is_within_ttl(fetched_at_ms: i64, now_ms: i64, ttl_seconds: u64) -> bool {
    if fetched_at_ms == i64::MIN {
        return false;
    }
    let ttl_ms = i64::try_from(ttl_seconds.max(1).saturating_mul(1_000)).unwrap_or(i64::MAX);
    let age = now_ms.saturating_sub(fetched_at_ms);
    (0..ttl_ms).contains(&age)
}

pub fn bundled_snapshot_with_ttl(ttl_seconds: u64) -> ModelCatalogSnapshot {
    let mut catalog = default_model_catalog();
    catalog.ttl_seconds = ttl_seconds.max(1);
    ModelCatalogSnapshot::from_catalog(catalog)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicI64, AtomicUsize};

    use anyhow::anyhow;
    use pika_core::traits::{MultipartUploadedPart, ObjResult, ObjectListPage};
    use pika_core::ObjectsError;
    use serde_json::json;

    use super::*;

    #[derive(Default)]
    struct TestObjects(Mutex<BTreeMap<String, Vec<u8>>>);

    impl Objects for TestObjects {
        async fn head_size(&self, key: &str) -> ObjResult<u64> {
            self.0.lock().unwrap().get(key).map(|v| v.len() as u64).ok_or_else(|| ObjectsError::NotFound(key.to_owned()))
        }
        async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
            self.0.lock().unwrap().insert(key.to_owned(), data);
            Ok(())
        }
        async fn create_multipart(&self, _: &str) -> ObjResult<String> { unreachable!() }
        async fn upload_multipart_part(&self, _: &str, _: &str, _: u16, _: &[u8]) -> ObjResult<MultipartUploadedPart> { unreachable!() }
        async fn complete_multipart(&self, _: &str, _: &str, _: &[MultipartUploadedPart]) -> ObjResult<()> { unreachable!() }
        async fn abort_multipart(&self, _: &str, _: &str) -> ObjResult<()> { unreachable!() }
        async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
            let guard = self.0.lock().unwrap();
            let bytes = guard.get(key).ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
            Ok(bytes[start as usize..(end_exclusive as usize).min(bytes.len())].to_vec())
        }
        async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
        where
            F: FnMut(&[u8]) -> Result<()> + MaybeSend,
        {
            let data = self.0.lock().unwrap().get(key).cloned().ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
            on_chunk(&data).map_err(ObjectsError::Transient)
        }
        async fn delete_batch(&self, _: &[String]) -> ObjResult<()> { Ok(()) }
        async fn list_page(&self, _: &str, _: Option<&str>, _: usize) -> ObjResult<ObjectListPage> {
            Ok(ObjectListPage { keys: vec![], next_cursor: None })
        }
    }

    struct ManualClock(AtomicI64);
    impl ManualClock {
        fn new(ms: i64) -> Self { Self(AtomicI64::new(ms)) }
        fn advance(&self, delta: i64) { self.0.fetch_add(delta, Ordering::SeqCst); }
    }
    impl Clock for ManualClock {
        fn now_ms(&self) -> i64 { self.0.load(Ordering::SeqCst) }
    }

    type MockFn = Box<dyn Fn(usize, Option<&str>) -> Result<HttpGetOutcome> + Send>;
    struct MockHttp {
        calls: AtomicUsize,
        last_inm: Mutex<Option<String>>,
        handler: Mutex<MockFn>,
    }
    impl MockHttp {
        fn new<F: Fn(usize, Option<&str>) -> Result<HttpGetOutcome> + Send + 'static>(f: F) -> Self {
            Self {
                calls: AtomicUsize::new(0),
                last_inm: Mutex::new(None),
                handler: Mutex::new(Box::new(f)),
            }
        }
        fn call_count(&self) -> usize { self.calls.load(Ordering::SeqCst) }
        fn last_inm(&self) -> Option<String> { self.last_inm.lock().unwrap().clone() }
    }
    impl HttpGet for MockHttp {
        async fn get(&self, _url: &str, if_none_match: Option<&str>) -> Result<HttpGetOutcome> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
            *self.last_inm.lock().unwrap() = if_none_match.map(str::to_owned);
            (self.handler.lock().unwrap())(n, if_none_match)
        }
    }

    #[test]
    fn ttl_parsing_defaults_and_clamps() {
        assert_eq!(parse_catalog_ttl_seconds(None), 86_400);
        assert_eq!(parse_catalog_ttl_seconds(Some("")), 86_400);
        assert_eq!(parse_catalog_ttl_seconds(Some("0")), 86_400);
        assert_eq!(parse_catalog_ttl_seconds(Some("bad")), 86_400);
        assert_eq!(parse_catalog_ttl_seconds(Some("6")), 6 * 3600);
        assert_eq!(parse_catalog_ttl_hours(Some("48")), Duration::from_secs(48 * 3600));
    }

    #[tokio::test]
    async fn unified_cache_persists_catalog_and_prices_with_etag_and_stale_if_error() {
        let objs = TestObjects::default();
        let clock = ManualClock::new(1_800_000_000_000);
        let ttl = 86_400;
        let source = "https://models.dev/api.json";

        let payload = serde_json::to_vec(&json!({
            "anthropic": {
                "models": {
                    "claude-fable-5-2": {
                        "id": "claude-fable-5-2",
                        "name": "Claude Fable 5.2",
                        "release_date": "2026-12-03",
                        "cost": { "input": 7.25, "output": 36.25, "cache_read": 0.18, "cache_write": 9.0 },
                        "limit": { "context": 1500000 }
                    }
                }
            }
        }))
        .unwrap();
        let http = MockHttp::new(move |call, _inm| match call {
            1 => Ok(HttpGetOutcome::Ok { body: payload.clone(), etag: Some("\"v1\"".into()) }),
            2 => Ok(HttpGetOutcome::NotModified { etag: Some("\"v1\"".into()) }),
            _ => Err(anyhow!("upstream 503")),
        });

        let cache = ModelCatalogCache::new(ttl);
        assert_eq!(
            cache.refresh_if_stale(&objs, &http, &clock, None, ttl).await,
            RefreshOutcome::Disabled
        );
        assert_eq!(http.call_count(), 0);

        // Initial fetch updates both catalog + derived PriceTable in one Objects put.
        assert_eq!(
            cache.refresh_if_stale(&objs, &http, &clock, Some(source), ttl).await,
            RefreshOutcome::Updated
        );
        assert_eq!(http.call_count(), 1);
        assert!(objs.head_size(MODEL_CATALOG_OBJECT_KEY).await.is_ok());
        assert!((cache.snapshot().catalog.models[0].price.input - 7.25).abs() < 1e-12);
        assert!(cache.price_snapshot().table.get("claude-fable-5-2").is_some());
        assert_ne!(cache.price_snapshot().signature, b"off");

        // Fresh hit inside TTL makes zero upstream calls, even on a brand new isolate cache.
        let isolate2 = ModelCatalogCache::new(ttl);
        assert_eq!(
            isolate2.refresh_if_stale(&objs, &http, &clock, Some(source), ttl).await,
            RefreshOutcome::FreshCacheHit
        );
        assert_eq!(http.call_count(), 1);
        assert!(isolate2.price_snapshot().table.get("claude-fable-5-2").is_some());

        // Past TTL -> conditional If-None-Match -> 304 Not Modified extends TTL & preserves prices.
        clock.advance(86_400_000 + 1);
        assert_eq!(
            cache.refresh_if_stale(&objs, &http, &clock, Some(source), ttl).await,
            RefreshOutcome::Revalidated
        );
        assert_eq!(http.call_count(), 2);
        assert_eq!(http.last_inm().as_deref(), Some("\"v1\""));
        assert!(cache.price_snapshot().table.get("claude-fable-5-2").is_some());

        // Past TTL again + upstream failure -> StaleOnError preserves last good catalog + prices.
        clock.advance(86_400_000 + 1);
        assert!(matches!(
            cache.refresh_if_stale(&objs, &http, &clock, Some(source), ttl).await,
            RefreshOutcome::StaleOnError(_)
        ));
        assert!((cache.snapshot().catalog.models[0].price.input - 7.25).abs() < 1e-12);
        assert!(cache.price_snapshot().table.get("claude-fable-5-2").is_some());
        // Cooldown prevents immediate retry storm.
        assert!(!cache.try_begin_refresh(clock.now_ms(), ttl));
        clock.advance(5 * 60 * 1000 + 1);
        assert!(cache.try_begin_refresh(clock.now_ms(), ttl));
        assert!(!cache.try_begin_refresh(clock.now_ms(), ttl));
        cache.end_refresh();
    }
}
