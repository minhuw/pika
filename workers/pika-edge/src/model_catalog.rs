//! 3-tier Edge Worker Model Catalog adapter (`L1 isolate memory` → `L2 R2 24h shared snapshot`
//! → `L3 bundled default-model-catalog.json`).
//!
//! Never fetches upstream per browser request: serves cached/bundled snapshots immediately and,
//! only when an upstream URL is explicitly configured, refreshes the shared R2 object at most once
//! per TTL window (24h default) inside a single-flight background task.

use anyhow::{Context, Result, bail};
use pika_backend::platform::ModelCatalogSnapshot;
use pika_backend::serde::{Deserialize, Serialize};
use pika_core::model_catalog::{
    DEFAULT_MODEL_CATALOG_TTL_SECONDS, MODEL_CATALOG_SCHEMA_VERSION, ModelCatalogResponse,
    default_model_catalog, merge_models_dev_into_catalog,
};
use pika_core::traits::{Clock, Objects};
use serde_json::Value;

/// Shared R2 object key storing the 24h merged Model Catalog snapshot across edge isolates.
pub const EDGE_MODEL_CATALOG_R2_KEY: &str = "sys/model-catalog.json";

const EDGE_CATALOG_ENVELOPE_VERSION: u32 = 1;
const EDGE_ERROR_COOLDOWN_MS: i64 = 5 * 60 * 1000;

/// R2-persisted snapshot envelope shared across all users and edge POPs.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(crate = "pika_backend::serde", rename_all = "camelCase")]
pub struct EdgeCatalogEnvelope {
    pub envelope_version: u32,
    pub fetched_at_ms: i64,
    pub ttl_seconds: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_etag: Option<String>,
    pub catalog: ModelCatalogResponse,
}

/// Result of reading the shared L2 R2 snapshot (or bundled L3 fallback).
#[derive(Clone, Debug)]
pub struct EdgeCatalogRead {
    pub snapshot: ModelCatalogSnapshot,
    pub fetched_at_ms: i64,
    pub upstream_etag: Option<String>,
    pub needs_refresh: bool,
    pub from_r2: bool,
}

/// Outcome of an optional conditional upstream fetch (`If-None-Match`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EdgeUpstreamFetch {
    NotModified { etag: Option<String> },
    Updated { body: Vec<u8>, etag: Option<String> },
}

/// Result of applying an upstream refresh into the shared R2 snapshot.
#[derive(Clone, Debug)]
pub enum EdgeRefreshOutcome {
    /// Another isolate already refreshed the R2 snapshot within TTL; reused without overwriting.
    AlreadyFresh(EdgeCatalogEnvelope),
    /// Upstream returned `304 Not Modified`; TTL window was extended in R2.
    Revalidated(EdgeCatalogEnvelope),
    /// Upstream returned updated JSON; merged snapshot persisted to R2.
    Updated(EdgeCatalogEnvelope),
}

/// Isolate-local L1 memory cache + single-flight background refresh guard.
#[derive(Default)]
pub struct EdgeIsolateCatalogCache {
    snapshot: Option<ModelCatalogSnapshot>,
    fetched_at_ms: i64,
    upstream_etag: Option<String>,
    refresh_in_flight: bool,
    last_error_at_ms: Option<i64>,
}

impl EdgeIsolateCatalogCache {
    pub fn new() -> Self {
        Self {
            snapshot: None,
            fetched_at_ms: i64::MIN,
            upstream_etag: None,
            refresh_in_flight: false,
            last_error_at_ms: None,
        }
    }

    /// Returns the isolate L1 snapshot when still within `ttl_seconds`.
    pub fn get_fresh(&self, now_ms: i64, ttl_seconds: u64) -> Option<ModelCatalogSnapshot> {
        let snap = self.snapshot.as_ref()?;
        if is_within_ttl(self.fetched_at_ms, now_ms, ttl_seconds) {
            Some(snap.clone())
        } else {
            None
        }
    }

    /// Stores a loaded snapshot into the isolate L1 memory cache.
    pub fn put(
        &mut self,
        snapshot: ModelCatalogSnapshot,
        fetched_at_ms: i64,
        upstream_etag: Option<String>,
    ) {
        self.snapshot = Some(snapshot);
        self.fetched_at_ms = fetched_at_ms;
        self.upstream_etag = upstream_etag;
    }

    /// Attempts to claim the single-flight background refresh slot in this isolate.
    pub fn try_begin_refresh(&mut self, now_ms: i64) -> bool {
        if self.refresh_in_flight {
            return false;
        }
        if let Some(err_at) = self.last_error_at_ms {
            let since_err = now_ms.saturating_sub(err_at);
            if (0..EDGE_ERROR_COOLDOWN_MS).contains(&since_err) {
                return false;
            }
        }
        self.refresh_in_flight = true;
        true
    }

    pub fn finish_refresh_ok(
        &mut self,
        snapshot: ModelCatalogSnapshot,
        fetched_at_ms: i64,
        upstream_etag: Option<String>,
    ) {
        self.snapshot = Some(snapshot);
        self.fetched_at_ms = fetched_at_ms;
        self.upstream_etag = upstream_etag;
        self.last_error_at_ms = None;
        self.refresh_in_flight = false;
    }

    pub fn finish_refresh_err(&mut self, now_ms: i64) {
        self.last_error_at_ms = Some(now_ms);
        self.refresh_in_flight = false;
    }
}

/// Parses optional `PIKA_CATALOG_TTL_HOURS` env var into TTL seconds (default 24h = `86400`).
pub fn parse_edge_ttl_seconds(raw: Option<&str>) -> u64 {
    let hours = raw
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|h| *h >= 1)
        .map(|h| h.min(24 * 365))
        .unwrap_or(DEFAULT_MODEL_CATALOG_TTL_SECONDS / 3600);
    hours * 3600
}

pub fn is_within_ttl(fetched_at_ms: i64, now_ms: i64, ttl_seconds: u64) -> bool {
    if fetched_at_ms == i64::MIN {
        return false;
    }
    let ttl_ms = i64::try_from(ttl_seconds.max(1).saturating_mul(1_000)).unwrap_or(i64::MAX);
    let age = now_ms.saturating_sub(fetched_at_ms);
    (0..ttl_ms).contains(&age)
}

fn bundled_snapshot_with_ttl(ttl_seconds: u64) -> ModelCatalogSnapshot {
    let mut catalog = default_model_catalog();
    catalog.ttl_seconds = ttl_seconds.max(1);
    ModelCatalogSnapshot::from_catalog(catalog)
}

fn parse_valid_envelope(bytes: &[u8]) -> Option<EdgeCatalogEnvelope> {
    let env: EdgeCatalogEnvelope = serde_json::from_slice(bytes).ok()?;
    if env.envelope_version != EDGE_CATALOG_ENVELOPE_VERSION
        || env.catalog.version != MODEL_CATALOG_SCHEMA_VERSION
        || env.catalog.models.is_empty()
    {
        return None;
    }
    Some(env)
}

/// Reads the 24h shared R2 snapshot (`sys/model-catalog.json`), falling back cleanly to the
/// bundled Dec 2026 Artificial Analysis v5.0.2 + `models.dev` catalog if missing, invalid, or
/// unreachable. Never blocks on upstream network I/O.
pub async fn load_edge_catalog_snapshot<O: Objects>(
    objs: &O,
    clock: &dyn Clock,
    ttl_seconds: u64,
) -> EdgeCatalogRead {
    let ttl_seconds = ttl_seconds.max(1);
    let now_ms = clock.now_ms();

    if let Ok(bytes) = objs.get_all(EDGE_MODEL_CATALOG_R2_KEY).await
        && let Some(mut env) = parse_valid_envelope(&bytes)
    {
        let fresh = is_within_ttl(env.fetched_at_ms, now_ms, ttl_seconds);
        env.catalog.ttl_seconds = ttl_seconds;
        let snapshot = ModelCatalogSnapshot::from_catalog(env.catalog);
        return EdgeCatalogRead {
            snapshot,
            fetched_at_ms: env.fetched_at_ms,
            upstream_etag: env.upstream_etag,
            needs_refresh: !fresh,
            from_r2: true,
        };
    }

    EdgeCatalogRead {
        snapshot: bundled_snapshot_with_ttl(ttl_seconds),
        fetched_at_ms: i64::MIN,
        upstream_etag: None,
        needs_refresh: true,
        from_r2: false,
    }
}

/// Persists a conditionally-fetched upstream payload into the shared R2 snapshot at most once per
/// TTL window. Re-checks R2 freshness first so concurrent edge isolates do not overwrite a freshly
/// updated snapshot.
pub async fn apply_edge_catalog_refresh<O: Objects>(
    objs: &O,
    clock: &dyn Clock,
    ttl_seconds: u64,
    fetch: EdgeUpstreamFetch,
) -> Result<EdgeRefreshOutcome> {
    let ttl_seconds = ttl_seconds.max(1);
    let now_ms = clock.now_ms();

    let existing = objs
        .get_all(EDGE_MODEL_CATALOG_R2_KEY)
        .await
        .ok()
        .and_then(|bytes| parse_valid_envelope(&bytes));

    if let Some(env) = existing.as_ref()
        && is_within_ttl(env.fetched_at_ms, now_ms, ttl_seconds)
    {
        return Ok(EdgeRefreshOutcome::AlreadyFresh(env.clone()));
    }

    let (envelope, is_revalidated) = match fetch {
        EdgeUpstreamFetch::NotModified { etag } => {
            let mut catalog = existing
                .as_ref()
                .map(|e| e.catalog.clone())
                .unwrap_or_else(default_model_catalog);
            catalog.fetched_at = now_ms;
            catalog.ttl_seconds = ttl_seconds;
            let next_etag = etag.or_else(|| existing.and_then(|e| e.upstream_etag));
            (
                EdgeCatalogEnvelope {
                    envelope_version: EDGE_CATALOG_ENVELOPE_VERSION,
                    fetched_at_ms: now_ms,
                    ttl_seconds,
                    upstream_etag: next_etag,
                    catalog,
                },
                true,
            )
        }
        EdgeUpstreamFetch::Updated { body, etag } => {
            let parsed: Value = serde_json::from_slice(&body)
                .context("parsing upstream models.dev JSON payload")?;
            if !parsed.is_object() {
                bail!("upstream models.dev JSON payload is not an object");
            }
            let mut base = default_model_catalog();
            base.ttl_seconds = ttl_seconds;
            let mut merged = merge_models_dev_into_catalog(&base, &parsed);
            merged.fetched_at = now_ms;
            merged.ttl_seconds = ttl_seconds;
            let next_etag = etag.or_else(|| existing.and_then(|e| e.upstream_etag));
            (
                EdgeCatalogEnvelope {
                    envelope_version: EDGE_CATALOG_ENVELOPE_VERSION,
                    fetched_at_ms: now_ms,
                    ttl_seconds,
                    upstream_etag: next_etag,
                    catalog: merged,
                },
                false,
            )
        }
    };

    let raw = serde_json::to_vec(&envelope).context("serializing edge model catalog envelope")?;
    objs.put(EDGE_MODEL_CATALOG_R2_KEY, raw)
        .await
        .map_err(|e| anyhow::anyhow!("writing R2 model catalog snapshot: {e}"))?;

    if is_revalidated {
        Ok(EdgeRefreshOutcome::Revalidated(envelope))
    } else {
        Ok(EdgeRefreshOutcome::Updated(envelope))
    }
}
