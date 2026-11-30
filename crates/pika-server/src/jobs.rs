//! Background job runner: sealing, hot-index flushing, compaction/tombstone sweeps,
//! resumable repricing, and garbage collection.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use anyhow::Result;
use pika_core::catalog::{self, SETTING_FLUSHED_HOT_SEQ, SETTING_PRICE_GEN};
use pika_core::gc::sweep_gc;
use pika_core::pricing::PriceTable;
use pika_core::reprice::reprice_chunk;
use pika_core::seal::{SealOutcome, seal_stream};
use pika_core::search_index::ops::{flush_search_hot, sweep_search_tombstones};
use pika_core::traits::{Meta, SqlVal};
use pika_core::{EngineConfig, DEFAULT_UID};
use tokio::sync::{Notify, Semaphore, watch};
use tokio::task::JoinHandle;

use super::objects::LocalObjects;
use super::runtime::{CorePool, RealZstd, SystemClock, UlidIdGen};
use super::users::{UserHandle, UserRegistry};

const JOB_CONCURRENCY: usize = 8;
const GC_BATCH_LIMIT: usize = 256;
const PERIODIC_SWEEP_INTERVAL: Duration = Duration::from_secs(30);
pub(crate) const SETTING_PRICE_SIG: &str = "price_table_sig";

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum JobKey {
    SealStream { uid: String, stream_id: i64 },
    FlushSearchHot { uid: String },
    SweepSearchIndex { uid: String },
    RepriceUser { uid: String },
    SweepGc { uid: String },
}

#[derive(Default)]
struct JobFlags {
    queued: bool,
    running: bool,
    rerun: bool,
    force_flush: bool,
}

struct QueueState {
    shutting_down: bool,
    queued: VecDeque<JobKey>,
    flags: HashMap<JobKey, JobFlags>,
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

pub(crate) fn compute_price_signature(table: &PriceTable) -> Vec<u8> {
    if table.is_empty() {
        return b"off".to_vec();
    }
    let mut entries: Vec<_> = table.iter().collect();
    entries.sort_by(|(a, _), (b, _)| a.cmp(b));
    let json = serde_json::to_vec(&entries).unwrap_or_default();
    crate::util::sha256_hex(&json).into_bytes()
}

/// Ensures `uid`'s `settings.price_gen` matches the active `PriceState` signature and returns the
/// `(target_price_gen, needs_reprice)` pair.
pub fn sync_user_price_gen(handle: &UserHandle, prices: &PriceState) -> Result<(u64, bool)> {
    let snap = prices.snapshot();
    let uid = handle.uid.as_str();
    let res = handle.meta.tx(|tx| {
        let cur_gen = catalog::get_u64_setting(tx, SETTING_PRICE_GEN)?.unwrap_or(0);
        let cur_sig = tx
            .query_opt(
                "SELECT value FROM settings WHERE key = ?1",
                &[SqlVal::Text(SETTING_PRICE_SIG.to_owned())],
            )?
            .and_then(|r| r.get_opt_blob(0).ok().flatten().map(|b| b.to_vec()));

        let target_gen = if cur_sig.as_deref() != Some(snap.signature.as_slice()) {
            let next_gen = cur_gen.saturating_add(1).max(1);
            catalog::set_u64_setting(tx, SETTING_PRICE_GEN, next_gen)?;
            tx.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                &[
                    SqlVal::Text(SETTING_PRICE_SIG.to_owned()),
                    SqlVal::Blob(snap.signature.clone()),
                ],
            )?;
            next_gen
        } else {
            cur_gen
        };

        let pending = if target_gen > 0 {
            tx.query_opt(
                "SELECT 1 FROM sessions WHERE price_gen < ?1 LIMIT 1",
                &[SqlVal::Int(i64::try_from(target_gen)?)],
            )?
            .is_some()
        } else {
            false
        };
        Ok((target_gen, pending))
    });
    if let Err(ref e) = res {
        tracing::warn!("sync_user_price_gen({uid}): {e:#}");
    }
    res
}

#[derive(Clone)]
pub struct JobScheduler {
    inner: Arc<SchedulerInner>,
}

struct SchedulerInner {
    cfg: EngineConfig,
    users: Arc<UserRegistry>,
    objects: LocalObjects,
    core_pool: CorePool,
    prices: Arc<PriceState>,
    state: Mutex<QueueState>,
    wake: Notify,
    permits: Arc<Semaphore>,
    shutdown_tx: watch::Sender<bool>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl JobScheduler {
    pub fn start(
        cfg: EngineConfig,
        users: Arc<UserRegistry>,
        objects: LocalObjects,
        core_pool: CorePool,
        prices: Arc<PriceState>,
    ) -> Self {
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let inner = Arc::new(SchedulerInner {
            cfg,
            users,
            objects,
            core_pool,
            prices,
            state: Mutex::new(QueueState {
                shutting_down: false,
                queued: VecDeque::new(),
                flags: HashMap::new(),
            }),
            wake: Notify::new(),
            permits: Arc::new(Semaphore::new(JOB_CONCURRENCY)),
            shutdown_tx,
            tasks: Mutex::new(Vec::new()),
        });
        let scheduler = Self {
            inner: Arc::clone(&inner),
        };

        let dispatch_sched = scheduler.clone();
        let mut dispatch_shutdown = shutdown_rx.clone();
        let dispatch_handle = tokio::spawn(async move {
            dispatch_loop(dispatch_sched, &mut dispatch_shutdown).await;
        });

        let sweep_sched = scheduler.clone();
        let mut sweep_shutdown = shutdown_rx;
        let sweep_handle = tokio::spawn(async move {
            periodic_sweep_loop(sweep_sched, &mut sweep_shutdown).await;
        });

        inner
            .tasks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .extend([dispatch_handle, sweep_handle]);

        scheduler
    }

    /// Enqueues `key` with deduplication and rerun-on-in-flight coalescing.
    pub fn enqueue(&self, key: JobKey) {
        self.enqueue_with_force(key, false);
    }

    pub fn enqueue_flush(&self, uid: &str, force_all: bool) {
        self.enqueue_with_force(
            JobKey::FlushSearchHot {
                uid: uid.to_owned(),
            },
            force_all,
        );
    }

    pub fn enqueue_with_force(&self, key: JobKey, force_flush: bool) {
        let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.shutting_down {
            return;
        }
        let flags = st.flags.entry(key.clone()).or_default();
        flags.force_flush |= force_flush;
        if flags.running {
            flags.rerun = true;
            return;
        }
        if !flags.queued {
            flags.queued = true;
            st.queued.push_back(key);
            drop(st);
            self.inner.wake.notify_one();
        }
    }

    /// Enqueues `key` after `delay` unless shutdown happens first.
    pub fn enqueue_after(&self, key: JobKey, delay: Duration) {
        if delay.is_zero() {
            self.enqueue(key);
            return;
        }
        let sched = self.clone();
        let mut shutdown_rx = self.inner.shutdown_tx.subscribe();
        tokio::spawn(async move {
            tokio::select! {
                _ = tokio::time::sleep(delay) => sched.enqueue(key),
                _ = shutdown_rx.changed() => {}
            }
        });
    }

    /// Syncs `price_gen` across known on-disk and loaded users and schedules `RepriceUser` where needed.
    pub fn schedule_reprice_all(&self) {
        let mut uids = self.inner.users.known_uids().unwrap_or_default();
        for h in self.inner.users.loaded_handles() {
            if !uids.contains(&h.uid) {
                uids.push(h.uid.clone());
            }
        }
        if uids.is_empty() {
            uids.push(DEFAULT_UID.to_owned());
        }
        for uid in uids {
            if let Ok(handle) = self.inner.users.get_or_open(&uid)
                && let Ok((_, true)) = sync_user_price_gen(&handle, &self.inner.prices)
            {
                self.enqueue(JobKey::RepriceUser { uid });
            }
        }
    }

    /// Stops accepting new jobs, waits for active jobs (up to 10 s), and stops background loops.
    pub async fn shutdown(&self) {
        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.shutting_down = true;
            st.queued.clear();
        }
        let _ = self.inner.shutdown_tx.send(true);
        self.inner.wake.notify_waiters();

        let tasks: Vec<JoinHandle<()>> = {
            let mut guard = self.inner.tasks.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *guard)
        };
        for task in tasks {
            let _ = tokio::time::timeout(Duration::from_secs(2), task).await;
        }
        // Wait for active job permits to drain cleanly.
        let _ = tokio::time::timeout(
            Duration::from_secs(10),
            self.inner.permits.acquire_many(JOB_CONCURRENCY as u32),
        )
        .await;
    }
}

async fn dispatch_loop(sched: JobScheduler, shutdown_rx: &mut watch::Receiver<bool>) {
    loop {
        if *shutdown_rx.borrow() {
            break;
        }
        let popped = {
            let mut st = sched.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.shutting_down {
                break;
            }
            if let Some(key) = st.queued.pop_front() {
                let flags = st.flags.entry(key.clone()).or_default();
                flags.queued = false;
                flags.running = true;
                let force_flush = std::mem::take(&mut flags.force_flush);
                Some((key, force_flush))
            } else {
                None
            }
        };

        let Some((key, force_flush)) = popped else {
            tokio::select! {
                _ = sched.inner.wake.notified() => continue,
                _ = shutdown_rx.changed() => break,
            }
        };

        let permit = tokio::select! {
            res = Arc::clone(&sched.inner.permits).acquire_owned() => match res {
                Ok(p) => p,
                Err(_) => break,
            },
            _ = shutdown_rx.changed() => {
                let mut st = sched.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                st.flags.remove(&key);
                break;
            }
        };

        let job_sched = sched.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let mut should_rerun = run_job(&job_sched, &key, force_flush).await;

            let mut st = job_sched.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.shutting_down {
                st.flags.remove(&key);
                return;
            }
            if let Some(flags) = st.flags.get_mut(&key) {
                should_rerun |= flags.rerun;
                flags.running = false;
                flags.rerun = false;
                if should_rerun {
                    flags.queued = true;
                    st.queued.push_back(key);
                    drop(st);
                    job_sched.inner.wake.notify_one();
                } else {
                    st.flags.remove(&key);
                }
            }
        });
    }
}

async fn periodic_sweep_loop(sched: JobScheduler, shutdown_rx: &mut watch::Receiver<bool>) {
    let mut ticker = tokio::time::interval(PERIODIC_SWEEP_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ticker.tick().await;
    loop {
        tokio::select! {
            _ = ticker.tick() => {
                let handles = sched.inner.users.loaded_handles();
                for handle in handles {
                    sched.enqueue(JobKey::SweepGc { uid: handle.uid.clone() });
                    sched.enqueue(JobKey::SweepSearchIndex { uid: handle.uid.clone() });
                }
            }
            _ = shutdown_rx.changed() => break,
        }
    }
}

async fn run_job(sched: &JobScheduler, key: &JobKey, force_flush: bool) -> bool {
    let cfg = sched.inner.cfg.clone();
    let objs = sched.inner.objects.clone();
    let pool = sched.inner.core_pool.clone();
    let users = Arc::clone(&sched.inner.users);

    match key {
        JobKey::SealStream { uid, stream_id } => {
            let Ok(handle) = users.get_or_open_async(uid).await else {
                return false;
            };
            let meta = Arc::clone(&handle.meta);
            let uid_owned = uid.clone();
            let sid = *stream_id;
            let res = pool
                .run(move || async move {
                    seal_stream(
                        &cfg,
                        &uid_owned,
                        sid,
                        meta.as_ref(),
                        &objs,
                        &RealZstd,
                        &SystemClock,
                        &UlidIdGen,
                    )
                    .await
                })
                .await;
            match res {
                Ok(Ok(SealOutcome::RetryConcurrent)) => true,
                Ok(Ok(_)) => false,
                Ok(Err(e)) => {
                    tracing::warn!("seal_stream(uid={uid}, stream={sid}) failed: {e}");
                    false
                }
                Err(e) => {
                    tracing::warn!("seal_stream pool error: {e:#}");
                    false
                }
            }
        }
        JobKey::FlushSearchHot { uid } => {
            let Ok(handle) = users.get_or_open_async(uid).await else {
                return false;
            };
            let meta = Arc::clone(&handle.meta);
            let meta_check = Arc::clone(&handle.meta);
            let uid_owned = uid.clone();
            let flush_hot_bytes = cfg.flush_hot_bytes;
            let res = pool
                .run(move || async move {
                    flush_search_hot(
                        &cfg,
                        meta.as_ref(),
                        &objs,
                        &RealZstd,
                        &SystemClock,
                        &UlidIdGen,
                        &uid_owned,
                        force_flush,
                    )
                    .await
                })
                .await;
            match res {
                Ok(Ok(Some(_seg))) => {
                    sched.enqueue(JobKey::SweepSearchIndex { uid: uid.clone() });
                    let more = meta_check
                        .read(|r| {
                            let flushed = i64::try_from(
                                catalog::get_u64_setting(r, SETTING_FLUSHED_HOT_SEQ)?.unwrap_or(0),
                            )?;
                            let row = r.query_opt(
                                "SELECT COALESCE(SUM(LENGTH(text)), 0) FROM search_hot WHERE hot_seq > ?1",
                                &[SqlVal::Int(flushed)],
                            )?;
                            let pending_bytes = row.map_or(0, |r| r.get_i64(0).unwrap_or(0));
                            Ok(if force_flush {
                                pending_bytes > 0
                            } else {
                                pending_bytes as usize >= flush_hot_bytes
                            })
                        })
                        .unwrap_or(false);
                    more
                }
                Ok(Ok(None)) => false,
                Ok(Err(e)) => {
                    tracing::warn!("flush_search_hot(uid={uid}) failed: {e}");
                    false
                }
                Err(e) => {
                    tracing::warn!("flush_search_hot pool error: {e:#}");
                    false
                }
            }
        }
        JobKey::SweepSearchIndex { uid } => {
            let Ok(handle) = users.get_or_open_async(uid).await else {
                return false;
            };
            let meta = Arc::clone(&handle.meta);
            let uid_owned = uid.clone();
            let res = pool
                .run(move || async move {
                    sweep_search_tombstones(
                        &cfg,
                        meta.as_ref(),
                        &objs,
                        &RealZstd,
                        &SystemClock,
                        &UlidIdGen,
                        &uid_owned,
                    )
                    .await
                })
                .await;
            if let Ok(Err(e)) = res {
                tracing::warn!("sweep_search_tombstones(uid={uid}) failed: {e}");
            }
            false
        }
        JobKey::RepriceUser { uid } => {
            let Ok(handle) = users.get_or_open_async(uid).await else {
                return false;
            };
            let Ok((target_gen, _)) = sync_user_price_gen(&handle, &sched.inner.prices) else {
                return false;
            };
            if target_gen == 0 {
                return false;
            }
            let snap = sched.inner.prices.snapshot();
            let meta = Arc::clone(&handle.meta);
            let limit = cfg.reprice_batch_limit;
            let res = tokio::task::spawn_blocking(move || {
                meta.tx(|tx| Ok(reprice_chunk(tx, &RealZstd, &snap.table, target_gen, limit)?))
            })
            .await;
            match res {
                Ok(Ok(out)) => out.has_more,
                Ok(Err(e)) => {
                    tracing::warn!("reprice_chunk(uid={uid}) failed: {e:#}");
                    false
                }
                Err(e) => {
                    tracing::warn!("reprice_chunk join error: {e:#}");
                    false
                }
            }
        }
        JobKey::SweepGc { uid } => {
            let Ok(handle) = users.get_or_open_async(uid).await else {
                return false;
            };
            let meta = Arc::clone(&handle.meta);
            let res = pool
                .run(move || async move {
                    sweep_gc(&cfg, meta.as_ref(), &objs, &SystemClock, GC_BATCH_LIMIT).await
                })
                .await;
            if let Ok(Err(e)) = res {
                tracing::warn!("sweep_gc(uid={uid}) failed: {e}");
            }
            false
        }
    }
}
