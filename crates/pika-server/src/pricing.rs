//! Native price catalog fetcher and local `prices.json` snapshot over `pika_core::pricing`.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use pika_core::pricing::{self, Price, PriceTable};
use pika_core::traits::Clock;
use pika_core::util::sha256_hex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::runtime::SystemClock;

pub const DEFAULT_SOURCE: &str = pricing::DEFAULT_SOURCE;

const SNAPSHOT_FILE: &str = "prices.json";
const SNAPSHOT_VERSION: u32 = 1;
const FETCH_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_CATALOG_BYTES: u64 = 64 << 20;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    version: u32,
    source: String,
    fetched_at: i64,
    prices: BTreeMap<String, Price>,
}

fn snapshot_path(data_dir: &Path) -> PathBuf {
    data_dir.join(SNAPSHOT_FILE)
}

/// Shared active price table and deterministic signature for resumable `reprice_chunk`.
pub struct PriceState {
    inner: RwLock<PriceSnapshot>,
}

#[derive(Clone)]
pub struct PriceSnapshot {
    pub table: Arc<PriceTable>,
    pub signature: Vec<u8>,
}

impl PriceState {
    pub fn new(table: PriceTable) -> Self {
        let signature = compute_price_signature(&table);
        Self {
            inner: RwLock::new(PriceSnapshot {
                table: Arc::new(table),
                signature,
            }),
        }
    }

    pub fn snapshot(&self) -> PriceSnapshot {
        self.inner.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn set(&self, table: PriceTable) {
        let signature = compute_price_signature(&table);
        *self.inner.write().unwrap_or_else(|e| e.into_inner()) = PriceSnapshot {
            table: Arc::new(table),
            signature,
        };
    }
}

pub fn compute_price_signature(table: &PriceTable) -> Vec<u8> {
    if table.is_empty() {
        return b"off".to_vec();
    }
    let mut entries: Vec<_> = table.iter().collect();
    entries.sort_by_key(|(a, _)| *a);
    let json = serde_json::to_vec(&entries).unwrap_or_default();
    sha256_hex(&json).into_bytes()
}

pub fn fetch_and_save(data_dir: &Path, source: &str) -> Result<PriceTable> {
    let raw = read_catalog(source)?;
    let catalog: Value =
        serde_json::from_slice(&raw).with_context(|| format!("parsing price catalog from {source}"))?;
    let table = pricing::from_models_dev(&catalog)
        .with_context(|| format!("reading prices from {source}"))?;
    save_snapshot(data_dir, source, &table)?;
    Ok(table)
}

pub fn kept_snapshot(data_dir: &Path) -> Option<(String, i64, PriceTable)> {
    let text = std::fs::read_to_string(snapshot_path(data_dir)).ok()?;
    let snap: Snapshot = serde_json::from_str(&text).ok()?;
    if snap.version != SNAPSHOT_VERSION {
        return None;
    }
    Some((snap.source, snap.fetched_at, PriceTable::new(snap.prices)))
}

pub fn remove_snapshot(data_dir: &Path) -> Result<()> {
    match std::fs::remove_file(snapshot_path(data_dir)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).with_context(|| format!("removing {}", snapshot_path(data_dir).display())),
    }
}

fn read_catalog(source: &str) -> Result<Vec<u8>> {
    if source.starts_with("http://") || source.starts_with("https://") {
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(FETCH_TIMEOUT))
            .build()
            .new_agent();
        let resp = agent
            .get(source)
            .header("Accept", "application/json")
            .header("User-Agent", concat!("pika/", env!("CARGO_PKG_VERSION")))
            .call()
            .with_context(|| format!("fetching {source}"))?;
        let mut buf = Vec::new();
        resp.into_body()
            .into_reader()
            .take(MAX_CATALOG_BYTES + 1)
            .read_to_end(&mut buf)
            .with_context(|| format!("reading {source}"))?;
        if buf.len() as u64 > MAX_CATALOG_BYTES {
            bail!("{source} exceeds {} MiB", MAX_CATALOG_BYTES >> 20);
        }
        return Ok(buf);
    }
    std::fs::read(source).with_context(|| format!("reading {source}"))
}

fn save_snapshot(data_dir: &Path, source: &str, table: &PriceTable) -> Result<()> {
    let prices: BTreeMap<String, Price> = table.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    let snap = Snapshot {
        version: SNAPSHOT_VERSION,
        source: source.to_owned(),
        fetched_at: SystemClock.now_ms(),
        prices,
    };
    let bytes = serde_json::to_vec(&snap).context("encoding price snapshot")?;
    let path = snapshot_path(data_dir);
    let tmp = data_dir.join(format!(".{SNAPSHOT_FILE}.{}.tmp", std::process::id()));
    std::fs::write(&tmp, &bytes).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, &path)
        .with_context(|| format!("replacing {} with {}", path.display(), tmp.display()))?;
    Ok(())
}
