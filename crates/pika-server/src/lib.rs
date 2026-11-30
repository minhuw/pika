//! pika: ingest, storage, read API, and web UI for pi trajectories. See `docs/SPEC.md`.

pub mod auth;
pub mod board;
pub mod cli;
pub mod config;
pub mod deck;
pub mod delete;
pub mod hidden;
pub mod http;
pub mod jobs;
pub mod memory;
pub mod meta;
pub mod nodes;
pub mod objects;
pub mod pairing;
pub mod pricing;
pub mod ratelimit;
pub mod read;
pub mod redact;
pub mod relay;
pub mod runtime;
pub mod users;
pub mod util;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use pika_core::catalog::{
    self, SETTING_DERIVED_GENERATION, SETTING_FLUSHED_HOT_SEQ, SETTING_TOMBSTONE_GEN,
};
use pika_core::fold::{
    FoldState, extract_line, fold_herder_lines, fold_session_lines, refresh_hidden_and_dream,
    rehydrate_line_facts_for_pdx,
};
use pika_core::gc::sweep_gc;
use pika_core::pdx::PdxStreamKind;
use pika_core::pricing::PriceTable;
use pika_core::read_pin::{ReadScope, acquire_read_pin, read_pinned_lines};
use pika_core::search_index::ops::{flush_search_hot, sweep_search_tombstones};
use pika_core::traits::{Meta, SqlVal};
use pika_core::{DEFAULT_UID, EngineConfig, validate_uid};

use crate::config::ServerConfig;
use crate::http::{AppState, Limits};
use crate::jobs::{JobScheduler, PriceState};
use crate::meta::RusqliteMeta;
use crate::objects::LocalObjects;
use crate::runtime::{CorePool, RealZstd, SystemClock, UlidIdGen};
use crate::users::UserRegistry;
use crate::util::{now_ms, random_bytes};

/// The commit this binary was built from, as 7 hex digits, or empty when the build did not say (see `build.rs`).
pub const REVISION: &str = env!("PIKA_REVISION_SHORT");

const REFRESH_AFTER_MS: i64 = 24 * 60 * 60 * 1000;
const PRICE_CHECK_EVERY: Duration = Duration::from_secs(60 * 60);

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ReindexStats {
    pub streams: u64,
    pub lines: u64,
}

/// Top-level runtime owning the shared object store, `LocalSet` core pool, user registry,
/// pricing state, and background job scheduler.
pub struct ServerRuntime {
    pub config: Arc<ServerConfig>,
    pub engine_config: EngineConfig,
    pub objects: LocalObjects,
    pub core_pool: CorePool,
    pub users: Arc<UserRegistry>,
    pub jobs: JobScheduler,
    pub prices: Arc<PriceState>,
    pub limits: Arc<Limits>,
}

impl ServerRuntime {
    pub fn open(config: ServerConfig) -> Result<Self> {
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
        let core_pool = CorePool::with_default_named("pika-core")?;
        let job_pool = CorePool::with_default_named("pika-job")?;
        let config = Arc::new(config);
        let engine_config = EngineConfig::default();

        let initial_prices = load_initial_prices(&config)?;
        let prices = Arc::new(PriceState::new(initial_prices));
        let users = Arc::new(UserRegistry::new(&config.data_dir, Arc::clone(&config)));
        let jobs = JobScheduler::start(
            engine_config.clone(),
            Arc::clone(&users),
            objects.clone(),
            job_pool,
            Arc::clone(&prices),
        );

        // Ensure existing on-disk users sync `price_gen` on startup so `--prices off` or updated
        // `prices.json` immediately triggers resumable `RepriceChunk`.
        jobs.schedule_reprice_all();

        Ok(Self {
            config,
            engine_config,
            objects,
            core_pool,
            users,
            jobs,
            prices,
            limits: Arc::default(),
        })
    }

    pub fn app_state(&self) -> AppState {
        AppState {
            config: Arc::clone(&self.config),
            engine_config: self.engine_config.clone(),
            objects: self.objects.clone(),
            core_pool: self.core_pool.clone(),
            users: Arc::clone(&self.users),
            jobs: self.jobs.clone(),
            prices: Arc::clone(&self.prices),
            limits: Arc::clone(&self.limits),
        }
    }

    /// Starts background `prices.json` catalog refresh when `--prices` is enabled.
    pub fn start_pricing_refresh(&self) {
        let Some(source) = self.config.prices.clone() else {
            return;
        };
        let data_dir = self.config.data_dir.clone();
        let mut fetched_at = crate::pricing::kept_core_snapshot(&data_dir)
            .filter(|(s, _, _)| *s == source)
            .map_or(i64::MIN, |(_, at, _)| at);
        let prices = Arc::clone(&self.prices);
        let jobs = self.jobs.clone();
        let _ = std::thread::Builder::new()
            .name("pika-prices".into())
            .spawn(move || loop {
                let age = now_ms().saturating_sub(fetched_at);
                if !(0..REFRESH_AFTER_MS).contains(&age) {
                    match crate::pricing::fetch_and_save_core(&data_dir, &source) {
                        Ok(table) => {
                            fetched_at = now_ms();
                            let count = table.len();
                            prices.set(table);
                            jobs.schedule_reprice_all();
                            tracing::info!("prices: {count} model prices from {source}");
                        }
                        Err(e) => {
                            tracing::warn!("prices: fetching {source} failed, retrying within an hour: {e:#}");
                        }
                    }
                }
                std::thread::sleep(PRICE_CHECK_EVERY);
            });
    }
}

fn load_initial_prices(config: &ServerConfig) -> Result<PriceTable> {
    let Some(source) = config.prices.as_deref() else {
        crate::pricing::remove_snapshot(&config.data_dir)?;
        return Ok(PriceTable::default());
    };
    if !source.starts_with("http://") && !source.starts_with("https://") {
        if let Ok(table) = crate::pricing::fetch_and_save_core(&config.data_dir, source) {
            return Ok(table);
        }
    }
    Ok(crate::pricing::kept_core_snapshot(&config.data_dir)
        .map(|(_, _, t)| t)
        .unwrap_or_default())
}

/// Reindexes a single user database from its sealed `.pjl`/`.pdx` segments + `tail_chunks`
/// without touching non-derived tables (`tokens`, `devices`, `memory_*`, `relay_*`, etc.).
pub async fn reindex_user(
    data_dir: PathBuf,
    uid: &str,
    prices_enabled: bool,
) -> Result<ReindexStats> {
    validate_uid(uid).map_err(|e| anyhow!("invalid uid {uid:?}: {e}"))?;
    let cfg = EngineConfig::default();
    let objects = LocalObjects::new(data_dir.join("objects"))?;
    let db_path = data_dir.join("users").join(format!("{uid}.sqlite"));
    if !db_path.exists() {
        return Ok(ReindexStats::default());
    }
    let meta = Arc::new(RusqliteMeta::open(&db_path)?);
    let prices = if prices_enabled {
        crate::pricing::kept_core_snapshot(&data_dir)
            .map(|(_, _, t)| t)
            .unwrap_or_default()
    } else {
        PriceTable::default()
    };

    // Snapshot all streams & existing index objects to retire.
    let streams: Vec<(i64, String, String, String, Option<String>)> = meta.read(|r| {
        let rows = r.query(
            "SELECT id, key, kind, device, meta FROM streams ORDER BY id ASC",
            &[],
        )?;
        rows.into_iter()
            .map(|row| {
                Ok((
                    row.get_i64(0)?,
                    row.get_str(1)?.to_owned(),
                    row.get_str(2)?.to_owned(),
                    row.get_str(3)?.to_owned(),
                    row.get_opt_str(4)?.map(str::to_owned),
                ))
            })
            .collect()
    })?;

    // Collect every stream's full raw lines via `ReadPin` before resetting derived tables.
    let mut stream_lines: Vec<(i64, String, String, String, Option<String>, Vec<String>)> =
        Vec::with_capacity(streams.len());
    let mut stats = ReindexStats::default();
    for (id, key, kind, device, meta_json) in streams {
        let now = now_ms();
        let pin = meta.read(|r| Ok(acquire_read_pin(r, &cfg, &key, ReadScope::Owner, now)?))?;
        let lines = read_pinned_lines(
            &pin,
            meta.as_ref(),
            &objects,
            &RealZstd,
            &SystemClock,
            0,
            pin.snapshot_end_off,
        )
        .await?;
        let mut raw_lines = Vec::with_capacity(lines.len());
        for line in lines {
            raw_lines.push(String::from_utf8(line.bytes)?);
        }
        stats.streams += 1;
        stats.lines += raw_lines.len() as u64;
        stream_lines.push((id, key, kind, device, meta_json, raw_lines));
    }

    let now = now_ms();
    let cfg_tx = cfg.clone();
    let prices_tx = prices.clone();
    meta.tx(|tx| {
        // Retire old index segment triplet objects cleanly for GC.
        let seg_rows = tx.query("SELECT id FROM index_segments", &[])?;
        let delete_after = now + cfg_tx.grace_delete_ms;
        for row in seg_rows {
            let seg_id = row.get_str(0)?;
            let (pix, ppos, pdc) = pika_core::index_triplet_keys(uid, seg_id);
            for k in [pix, ppos, pdc] {
                catalog::insert_retired_object(tx, &k, None, false, delete_after)?;
            }
        }

        // Clear all derived, rollup, and search index tables (`CATALOG_SCHEMA_SQL` §3).
        for table in [
            "session_models",
            "session_assistant_ids",
            "stream_tool_calls",
            "session_priced_calls",
            "session_links",
            "session_hidden",
            "session_dream",
            "sessions",
            "herder_steps",
            "herder_runs",
            "session_day",
            "session_activity_day",
            "tool_day",
            "session_commands",
            "search_hot",
            "index_segments",
            "index_dead_upto",
            "index_dead_doc",
            "flush_leases",
        ] {
            tx.execute(&format!("DELETE FROM {table}"), &[])?;
        }
        catalog::set_u64_setting(tx, SETTING_FLUSHED_HOT_SEQ, 0)?;
        catalog::set_u64_setting(tx, SETTING_TOMBSTONE_GEN, 0)?;
        catalog::bump_catalog_rev(tx)?;
        tx.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
            &[
                SqlVal::Text(SETTING_DERIVED_GENERATION.to_owned()),
                SqlVal::Blob(random_bytes::<8>().to_vec()),
            ],
        )?;

        let mut hidden_root_ids: HashSet<String> = HashSet::new();
        for row in tx.query("SELECT id FROM hidden_sessions", &[])? {
            hidden_root_ids.insert(row.get_str(0)?.to_owned());
        }

        for (stream_id, key, kind_str, device, meta_json, lines) in &stream_lines {
            let (kind, prefix) = match kind_str.as_str() {
                "session" => (PdxStreamKind::Session, "session:"),
                "herder-journal" => (PdxStreamKind::HerderJournal, "herder:"),
                other => anyhow::bail!("unknown stream kind {other} on {key}"),
            };
            let name = key.strip_prefix(prefix).unwrap_or(key).to_owned();
            let mut extracted = Vec::with_capacity(lines.len());
            let mut off = 0u64;
            for (seq, raw) in lines.iter().enumerate() {
                let mut ex = extract_line(kind, seq as u32, off, raw, &cfg_tx);
                rehydrate_line_facts_for_pdx(kind, raw, &mut ex.facts, &cfg_tx);
                off += (raw.len() + 1) as u64;
                extracted.push(ex);
            }
            let refs: Vec<&_> = extracted.iter().collect();
            let mut fold = match kind {
                PdxStreamKind::Session => {
                    let mut fold = FoldState::new_session(name.clone(), device.clone());
                    if let FoldState::Session(ref mut sf) = fold {
                        fold_session_lines(
                            tx,
                            &RealZstd,
                            *stream_id,
                            meta_json.as_deref(),
                            sf,
                            &refs,
                            now,
                        )?;
                    }
                    fold
                }
                PdxStreamKind::HerderJournal => {
                    let mut fold = FoldState::new_herder(name.clone(), device.clone());
                    if let FoldState::Herder(ref mut hf) = fold {
                        fold_herder_lines(tx, *stream_id, meta_json.as_deref(), hf, &refs)?;
                    }
                    fold
                }
            };
            if let FoldState::Session(_) = &fold {
                let sid_u32 = u32::try_from(*stream_id)?;
                pika_core::reprice::reprice_session(tx, &RealZstd, &prices_tx, sid_u32)?;
            }
            let fold_bytes = fold.encode_bounded()?;
            tx.execute(
                "UPDATE streams SET fold = ?2 WHERE id = ?1",
                &[SqlVal::Int(*stream_id), SqlVal::Blob(fold_bytes)],
            )?;
        }

        // Recompute hidden & dream visibility across all sessions.
        let all_session_ids: Vec<String> = tx
            .query("SELECT id FROM sessions ORDER BY sid ASC", &[])?
            .into_iter()
            .map(|r| Ok(r.get_str(0)?.to_owned()))
            .collect::<Result<_>>()?;
        for sid_str in all_session_ids {
            if hidden_root_ids.contains(&sid_str) {
                refresh_hidden_and_dream(tx, &sid_str, now)?;
            } else {
                // Ensure dream-linked sessions also refresh cleanly.
                let is_dream = tx
                    .query_opt(
                        "SELECT 1 FROM session_links l JOIN sessions s USING (sid) WHERE s.id = ?1 AND l.agent_type = 'memory-dream'",
                        &[SqlVal::Text(sid_str.clone())],
                    )?
                    .is_some();
                if is_dream {
                    refresh_hidden_and_dream(tx, &sid_str, now)?;
                }
            }
        }
        Ok(())
    })?;

    // Flush all search_hot docs to ObjectSearchIndex and sweep any retired objects.
    let _ = flush_search_hot(
        &cfg,
        meta.as_ref(),
        &objects,
        &RealZstd,
        &SystemClock,
        &UlidIdGen,
        uid,
        true,
    )
    .await?;
    let _ = sweep_search_tombstones(
        &cfg,
        meta.as_ref(),
        &objects,
        &RealZstd,
        &SystemClock,
        &UlidIdGen,
        uid,
    )
    .await?;
    let _ = sweep_gc(&cfg, meta.as_ref(), &objects, &SystemClock, 1000).await?;

    Ok(stats)
}

/// Helper to list user ids present under `<dataDir>/users/*.sqlite` (falling back to `DEFAULT_UID`).
pub fn discover_or_default_uids(data_dir: &Path) -> Result<Vec<String>> {
    let dir = data_dir.join("users");
    let mut uids = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) == Some("sqlite")
                && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
                && validate_uid(stem).is_ok()
            {
                uids.push(stem.to_owned());
            }
        }
    }
    uids.sort();
    if uids.is_empty() {
        uids.push(DEFAULT_UID.to_owned());
    }
    Ok(uids)
}
