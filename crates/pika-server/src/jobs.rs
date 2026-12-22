//! Thin background job scheduler delegating directly to `pika_backend::{jobs, maintenance, ws_hub}`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Result;
use pika_backend::handlers::DispatchEffects;
use pika_backend::jobs::{JobMessage, JobRunOutcome, run_job};
use pika_backend::maintenance::{job_outcome_needs_followup_alarm, run_alarm_tick};
use pika_backend::ws_hub::on_alarm_ws_with_ttl;
use pika_core::catalog::{self, SETTING_PRICE_GEN};
use pika_core::seal::SealOutcome;
use pika_core::traits::{Clock, Meta, SqlVal};
use pika_core::EngineConfig;
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinHandle;

use crate::config::ServerConfig;
use crate::model_catalog::ModelCatalogState;
use crate::objects::LocalObjects;
use crate::runtime::{RealZstd, SystemClock, UlidIdGen};
use crate::users::{UserHandle, UserRegistry};

const SETTING_PRICE_SIG: &str = "price_table_sig";
const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(30);
const RETRY_BASE_DELAY_MS: u64 = 50;
const RETRY_MAX_DELAY_MS: u64 = 2_000;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum JobKey {
    FlushHot(String),
    Seal(String, i64),
    CompactSplits(String),
    SweepGc(String),
    RepriceChunk(String, u64),
    CloudMaintenance(String),
}

fn job_key(msg: &JobMessage) -> JobKey {
    match msg {
        JobMessage::FlushHot { uid, .. } => JobKey::FlushHot(uid.clone()),
        JobMessage::Seal { uid, stream_id, .. } => JobKey::Seal(uid.clone(), *stream_id),
        JobMessage::CompactSplits { uid, .. } => JobKey::CompactSplits(uid.clone()),
        JobMessage::SweepGc { uid, .. } => JobKey::SweepGc(uid.clone()),
        JobMessage::RepriceChunk {
            uid,
            target_price_gen,
            ..
        } => JobKey::RepriceChunk(uid.clone(), *target_price_gen),
        JobMessage::CloudMaintenance { uid, .. } => JobKey::CloudMaintenance(uid.clone()),
    }
}

/// Ensures `uid`'s `settings.price_gen` matches the active `ModelCatalogState` price signature
/// and returns `(target_price_gen, needs_reprice)`.
pub fn sync_user_price_gen(
    handle: &UserHandle,
    model_catalog: &ModelCatalogState,
) -> Result<(u64, bool)> {
    let snap = model_catalog.price_snapshot();
    handle.meta.tx(|tx| {
        let cur_gen = catalog::get_u64_setting(tx, SETTING_PRICE_GEN)?.unwrap_or(0);
        let cur_sig = catalog::get_blob_setting(tx, SETTING_PRICE_SIG)?;

        let target_gen = if cur_sig.as_deref() != Some(snap.signature.as_slice()) {
            let next_gen = cur_gen.saturating_add(1).max(1);
            catalog::set_u64_setting(tx, SETTING_PRICE_GEN, next_gen)?;
            catalog::set_blob_setting(tx, SETTING_PRICE_SIG, &snap.signature)?;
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
    })
}

#[derive(Clone)]
pub struct JobScheduler {
    inner: Arc<SchedulerInner>,
}

struct SchedulerInner {
    config: Arc<ServerConfig>,
    engine_cfg: EngineConfig,
    users: Arc<UserRegistry>,
    objects: LocalObjects,
    model_catalog: Arc<ModelCatalogState>,
    tx: mpsc::UnboundedSender<JobMessage>,
    pending_keys: Mutex<HashSet<JobKey>>,
    alarm_wake: Notify,
    shutdown_tx: watch::Sender<bool>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl SchedulerInner {
    fn enqueue_dedup(&self, msg: JobMessage) {
        let key = job_key(&msg);
        {
            let mut pending = self.pending_keys.lock().unwrap_or_else(|e| e.into_inner());
            if !pending.insert(key.clone()) {
                return;
            }
        }
        if self.tx.send(msg).is_err() {
            let mut pending = self.pending_keys.lock().unwrap_or_else(|e| e.into_inner());
            pending.remove(&key);
        }
    }

    fn release_pending(&self, key: &JobKey) {
        let mut pending = self.pending_keys.lock().unwrap_or_else(|e| e.into_inner());
        pending.remove(key);
    }
}

impl JobScheduler {
    pub fn start(
        config: Arc<ServerConfig>,
        engine_cfg: EngineConfig,
        users: Arc<UserRegistry>,
        objects: LocalObjects,
        model_catalog: Arc<ModelCatalogState>,
    ) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let inner = Arc::new(SchedulerInner {
            config,
            engine_cfg,
            users,
            objects,
            model_catalog,
            tx,
            pending_keys: Mutex::new(HashSet::new()),
            alarm_wake: Notify::new(),
            shutdown_tx,
            tasks: Mutex::new(Vec::new()),
        });

        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let tasks = vec![
                handle.spawn(run_job_loop(Arc::clone(&inner), rx, shutdown_rx.clone())),
                handle.spawn(run_ws_tick_loop(Arc::clone(&inner), shutdown_rx.clone())),
                handle.spawn(run_maintenance_loop(Arc::clone(&inner), shutdown_rx)),
            ];
            *inner.tasks.lock().unwrap_or_else(|e| e.into_inner()) = tasks;
        }

        Self { inner }
    }

    pub fn enqueue(&self, msg: JobMessage) {
        self.inner.enqueue_dedup(msg);
    }

    /// Dispatches jobs and alarm hints emitted by `pika_backend::handlers::handle_http_request`.
    pub fn enqueue_effects(&self, effects: DispatchEffects) {
        for (msg, delay_secs) in effects.queued_jobs {
            if let Some(secs) = delay_secs.filter(|s| *s > 0)
                && let Ok(handle) = tokio::runtime::Handle::try_current()
            {
                let inner = Arc::clone(&self.inner);
                let mut shutdown_rx = self.inner.shutdown_tx.subscribe();
                handle.spawn(async move {
                    tokio::select! {
                        _ = shutdown_rx.changed() => {}
                        _ = tokio::time::sleep(Duration::from_secs(secs)) => {
                            inner.enqueue_dedup(msg);
                        }
                    }
                });
            } else {
                self.enqueue(msg);
            }
        }
        if effects.schedule_alarm_ms.is_some() {
            self.inner.alarm_wake.notify_one();
        }
    }

    /// Syncs `price_gen` across known user DBs and queues `RepriceChunk` where needed.
    pub fn schedule_reprice_all(&self) {
        let inner = Arc::clone(&self.inner);
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        handle.spawn_blocking(move || {
            let Ok(uids) = inner.users.known_uids() else {
                return;
            };
            for uid in uids {
                let Ok(user) = inner.users.get_or_open(&uid) else {
                    continue;
                };
                if let Ok((target_price_gen, true)) =
                    sync_user_price_gen(&user, &inner.model_catalog)
                {
                    inner.enqueue_dedup(JobMessage::RepriceChunk {
                        uid,
                        target_price_gen,
                        req_id: None,
                    });
                }
            }
        });
    }

    pub async fn shutdown(&self) {
        let _ = self.inner.shutdown_tx.send(true);
        self.inner.alarm_wake.notify_waiters();
        let handles: Vec<JoinHandle<()>> = {
            let mut guard = self.inner.tasks.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *guard)
        };
        for h in handles {
            h.abort();
            let _ = h.await;
        }
    }
}

async fn run_job_loop(
    inner: Arc<SchedulerInner>,
    mut rx: mpsc::UnboundedReceiver<JobMessage>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut retry_attempts: HashMap<JobKey, u32> = HashMap::new();
    let rt_handle = tokio::runtime::Handle::current();

    loop {
        let msg = tokio::select! {
            _ = shutdown_rx.changed() => break,
            maybe = rx.recv() => match maybe {
                Some(m) => m,
                None => break,
            }
        };
        let key = job_key(&msg);
        // Release dedup slot BEFORE executing so new arrivals during execution are not lost.
        inner.release_pending(&key);

        let Ok(user) = inner.users.get_or_open_async(msg.uid()).await else {
            retry_attempts.remove(&key);
            continue;
        };
        let prices = inner.model_catalog.price_snapshot().table;
        let inner_c = Arc::clone(&inner);
        let msg_c = msg.clone();
        let handle_c = rt_handle.clone();
        let res = tokio::task::spawn_blocking(move || {
            handle_c.block_on(run_job(
                &inner_c.engine_cfg,
                user.meta.as_ref(),
                &inner_c.objects,
                &RealZstd,
                &SystemClock,
                &UlidIdGen,
                &user.job_caps,
                prices.as_ref(),
                &msg_c,
            ))
        })
        .await;

        match res {
            Ok(Ok(JobRunOutcome::Seal(SealOutcome::RetryConcurrent))) => {
                let attempt = retry_attempts.entry(key).or_insert(0);
                *attempt = attempt.saturating_add(1).min(8);
                let delay_ms = (RETRY_BASE_DELAY_MS << (*attempt - 1)).min(RETRY_MAX_DELAY_MS);
                let inner_re = Arc::clone(&inner);
                let mut sd_rx = inner.shutdown_tx.subscribe();
                tokio::spawn(async move {
                    tokio::select! {
                        _ = sd_rx.changed() => {}
                        _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {
                            inner_re.enqueue_dedup(msg);
                        }
                    }
                });
            }
            Ok(Ok(outcome)) => {
                retry_attempts.remove(&key);
                if job_outcome_needs_followup_alarm(&outcome) {
                    inner.enqueue_dedup(msg);
                }
            }
            Ok(Err(e)) => {
                retry_attempts.remove(&key);
                tracing::debug!("background job {msg:?} failed: {e}");
            }
            Err(e) => {
                retry_attempts.remove(&key);
                tracing::warn!("background job task {msg:?} panicked: {e}");
            }
        }
    }
}

async fn run_ws_tick_loop(inner: Arc<SchedulerInner>, mut shutdown_rx: watch::Receiver<bool>) {
    let tick_dur = inner
        .config
        .nodes
        .revalidate
        .min(inner.config.relay.heartbeat)
        .clamp(Duration::from_millis(50), Duration::from_secs(2));

    let mut interval = tokio::time::interval(tick_dur);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => break,
            _ = interval.tick() => {}
        }
        let active: Vec<Arc<UserHandle>> = inner
            .users
            .loaded_handles()
            .into_iter()
            .filter(|h| h.ws.has_conns())
            .collect();
        if active.is_empty() {
            continue;
        }
        let now_ms = SystemClock.now_ms();
        let relay_ttl_ms = i64::try_from(inner.config.relay.ttl.as_millis()).unwrap_or(300_000);
        let _ = tokio::task::spawn_blocking(move || {
            for user in active {
                let _ = on_alarm_ws_with_ttl(
                    user.meta.as_ref(),
                    user.ws.as_ref(),
                    now_ms,
                    relay_ttl_ms,
                );
            }
        })
        .await;
    }
}

async fn run_maintenance_loop(inner: Arc<SchedulerInner>, mut shutdown_rx: watch::Receiver<bool>) {
    let rt_handle = tokio::runtime::Handle::current();
    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => break,
            _ = inner.alarm_wake.notified() => {
                // Coalesce bursty wakeups briefly before running a tick.
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            _ = tokio::time::sleep(MAINTENANCE_INTERVAL) => {}
        }
        if *shutdown_rx.borrow() {
            break;
        }
        let mut uids: HashSet<String> = inner
            .users
            .loaded_handles()
            .into_iter()
            .map(|h| h.uid.clone())
            .collect();
        let inner_uids = Arc::clone(&inner);
        if let Ok(Ok(disk_uids)) =
            tokio::task::spawn_blocking(move || inner_uids.users.known_uids()).await
        {
            uids.extend(disk_uids);
        }
        for uid in uids {
            let Ok(user) = inner.users.get_or_open_async(&uid).await else {
                continue;
            };
            let prices = inner.model_catalog.price_snapshot().table;
            let inner_c = Arc::clone(&inner);
            let uid_c = uid.clone();
            let handle_c = rt_handle.clone();
            let res = tokio::task::spawn_blocking(move || {
                handle_c.block_on(run_alarm_tick(
                    &inner_c.engine_cfg,
                    user.meta.as_ref(),
                    &inner_c.objects,
                    &RealZstd,
                    &SystemClock,
                    &UlidIdGen,
                    &user.job_caps,
                    prices.as_ref(),
                    &uid_c,
                ))
            })
            .await;
            match res {
                Ok(Ok(_)) => {}
                Ok(Err(e)) => tracing::debug!("maintenance tick({uid}) failed: {e}"),
                Err(e) => tracing::warn!("maintenance tick({uid}) panicked: {e}"),
            }
        }
        let inner_evict = Arc::clone(&inner);
        let _ = tokio::task::spawn_blocking(move || inner_evict.users.evict_idle()).await;
    }
}
