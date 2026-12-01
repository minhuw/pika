//! Thin background job scheduler delegating directly to `pika_backend::{jobs, maintenance, ws_hub}`.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Result;
use pika_backend::handlers::DispatchEffects;
use pika_backend::jobs::{JobMessage, run_job};
use pika_backend::maintenance::{job_outcome_needs_followup_alarm, run_alarm_tick};
use pika_backend::ws_hub::on_alarm_ws_with_intervals;
use pika_core::catalog::{self, SETTING_PRICE_GEN};
use pika_core::traits::{Clock, Meta, SqlVal};
use pika_core::EngineConfig;
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinHandle;

use crate::config::ServerConfig;
use crate::objects::LocalObjects;
use crate::pricing::PriceState;
use crate::runtime::{CorePool, RealZstd, SystemClock, UlidIdGen};
use crate::users::{UserHandle, UserRegistry};

const SETTING_PRICE_SIG: &str = "price_table_sig";
const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(30);

/// Ensures `uid`'s `settings.price_gen` matches the active `PriceState` signature and returns
/// `(target_price_gen, needs_reprice)`.
pub fn sync_user_price_gen(handle: &UserHandle, prices: &PriceState) -> Result<(u64, bool)> {
    let snap = prices.snapshot();
    handle.meta.tx(|tx| {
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
    job_pool: CorePool,
    prices: Arc<PriceState>,
    tx: mpsc::UnboundedSender<JobMessage>,
    alarm_wake: Notify,
    shutdown_tx: watch::Sender<bool>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl JobScheduler {
    pub fn start(
        config: Arc<ServerConfig>,
        engine_cfg: EngineConfig,
        users: Arc<UserRegistry>,
        objects: LocalObjects,
        job_pool: CorePool,
        prices: Arc<PriceState>,
    ) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let inner = Arc::new(SchedulerInner {
            config,
            engine_cfg,
            users,
            objects,
            job_pool,
            prices,
            tx,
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
        let _ = self.inner.tx.send(msg);
    }

    /// Dispatches jobs and alarm hints emitted by `pika_backend::handlers::handle_http_request`.
    pub fn enqueue_effects(&self, effects: DispatchEffects) {
        for (msg, delay_secs) in effects.queued_jobs {
            if let Some(secs) = delay_secs.filter(|s| *s > 0)
                && let Ok(handle) = tokio::runtime::Handle::try_current()
            {
                let tx = self.inner.tx.clone();
                handle.spawn(async move {
                    tokio::time::sleep(Duration::from_secs(secs)).await;
                    let _ = tx.send(msg);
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
                if let Ok((target_price_gen, true)) = sync_user_price_gen(&user, &inner.prices) {
                    let _ = inner.tx.send(JobMessage::RepriceChunk {
                        uid,
                        target_price_gen,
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
    loop {
        let msg = tokio::select! {
            _ = shutdown_rx.changed() => break,
            maybe = rx.recv() => match maybe {
                Some(m) => m,
                None => break,
            }
        };
        let Ok(user) = inner.users.get_or_open_async(msg.uid()).await else {
            continue;
        };
        let cfg = inner.engine_cfg.clone();
        let objs = inner.objects.clone();
        let prices = inner.prices.snapshot().table;
        let msg_for_run = msg.clone();
        let res = inner
            .job_pool
            .run(move || async move {
                run_job(
                    &cfg,
                    user.meta.as_ref(),
                    &objs,
                    &RealZstd,
                    &SystemClock,
                    &UlidIdGen,
                    &user.sems,
                    prices.as_ref(),
                    &msg_for_run,
                )
                .await
            })
            .await;

        match res {
            Ok(Ok(outcome)) => {
                if job_outcome_needs_followup_alarm(&outcome) {
                    let _ = inner.tx.send(msg);
                }
            }
            Ok(Err(e)) => tracing::debug!("background job {msg:?} failed: {e}"),
            Err(e) => tracing::debug!("background job pool error: {e:#}"),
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
    let heartbeat_ms = i64::try_from(inner.config.relay.heartbeat.as_millis()).unwrap_or(20_000);
    let dead_after_ms = i64::try_from(inner.config.relay.dead_after.as_millis()).unwrap_or(45_000);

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
        let _ = tokio::task::spawn_blocking(move || {
            for user in active {
                let _ = on_alarm_ws_with_intervals(
                    user.meta.as_ref(),
                    user.ws.as_ref(),
                    now_ms,
                    heartbeat_ms,
                    dead_after_ms,
                );
            }
        })
        .await;
    }
}

async fn run_maintenance_loop(inner: Arc<SchedulerInner>, mut shutdown_rx: watch::Receiver<bool>) {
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
        if let Ok(disk_uids) = inner.users.known_uids() {
            uids.extend(disk_uids);
        }
        for uid in uids {
            let Ok(user) = inner.users.get_or_open_async(&uid).await else {
                continue;
            };
            let cfg = inner.engine_cfg.clone();
            let objs = inner.objects.clone();
            let prices = inner.prices.snapshot().table;
            let uid_c = uid.clone();
            let res = inner
                .job_pool
                .run(move || async move {
                    run_alarm_tick(
                        &cfg,
                        user.meta.as_ref(),
                        &objs,
                        &RealZstd,
                        &SystemClock,
                        &UlidIdGen,
                        &user.sems,
                        prices.as_ref(),
                        &uid_c,
                    )
                    .await
                })
                .await;
            if let Ok(Err(e)) = res {
                tracing::debug!("maintenance tick({uid}) failed: {e}");
            }
        }
    }
}
