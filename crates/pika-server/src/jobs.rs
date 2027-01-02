//! Thin background job scheduler delegating directly to `pika_backend::{jobs, maintenance, ws_hub}`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use anyhow::Result;
use pika_backend::handlers::DispatchEffects;
use pika_backend::jobs::{JobMessage, JobRunOutcome, run_job};
use pika_backend::maintenance::{
    StepFailure, job_outcome_needs_followup_alarm, run_alarm_tick,
};
use pika_backend::ws_hub::{broadcast_room_updated, expire_relay_mailbox, on_alarm_ws_with_ttl};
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
/// The longest time between two maintenance ticks. Several things have no deadline that anybody
/// computes: expired browser sessions, the mailbox of sessions without a connection, the counters in
/// `rate_limits`, and `evict_idle`. Overdue work that cannot be done yet waits for this too.
const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(30);
/// How long a tick that is due waits, so that a burst of requests gives one tick.
const REQUEST_BURST: Duration = Duration::from_millis(250);
const RETRY_BASE_DELAY_MS: u64 = 50;
const RETRY_MAX_DELAY_MS: u64 = 2_000;
/// How often the log repeats a maintenance failure that goes on.
const FAILURE_LOG_INTERVAL: Duration = Duration::from_secs(600);
/// Stands for the step in a failure that ends a user's tick outside its steps.
const STEP_TICK: &str = "tick";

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

/// What wakes the maintenance loop besides the report of its last tick.
#[derive(Debug, Default)]
struct Wakeups {
    /// The earliest time in Unix ms that a request named and no tick has served yet.
    requested_ms: Option<i64>,
}

impl Wakeups {
    fn request(&mut self, at_ms: i64) {
        self.requested_ms = Some(self.requested_ms.map_or(at_ms, |at| at.min(at_ms)));
    }

    /// Takes the request that a tick starting at `now_ms` serves. One for later stays.
    fn take_due(&mut self, now_ms: i64) {
        self.requested_ms = self.requested_ms.filter(|&at| at > now_ms);
    }
}

/// How long the maintenance loop still sleeps at `now_ms`: until the earliest of the requested time,
/// the one that the last tick named, and [`MAINTENANCE_INTERVAL`] after that tick. The interval does
/// not depend on the clock of the other two, which may be set back.
fn until_next_tick(
    now_ms: i64,
    since_last_tick: Duration,
    requested_ms: Option<i64>,
    reported_ms: Option<i64>,
) -> Duration {
    [requested_ms, reported_ms]
        .into_iter()
        .flatten()
        .map(|at| Duration::from_millis(u64::try_from(at.saturating_sub(now_ms)).unwrap_or(0)))
        .fold(MAINTENANCE_INTERVAL.saturating_sub(since_last_tick), Duration::min)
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
    wakeups: Mutex<Wakeups>,
    /// Makes the maintenance loop compute the time of its next tick again.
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

    fn wakeups(&self) -> MutexGuard<'_, Wakeups> {
        self.wakeups.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn request_maintenance(&self, at_ms: i64) {
        self.wakeups().request(at_ms);
        self.alarm_wake.notify_one();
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
            wakeups: Mutex::default(),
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
        for warning in &effects.warnings {
            tracing::warn!("{warning}");
        }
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
        if let Some(at_ms) = effects.schedule_alarm_ms {
            self.inner.request_maintenance(at_ms);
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
        let user_c = Arc::clone(&user);
        let res = tokio::task::spawn_blocking(move || {
            handle_c.block_on(run_job(
                &inner_c.engine_cfg,
                user_c.meta.as_ref(),
                &inner_c.objects,
                &RealZstd,
                &SystemClock,
                &UlidIdGen,
                &user_c.job_caps,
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
                if let JobRunOutcome::SweepGc(stats) = &outcome {
                    for room in &stats.deleted_rooms {
                        broadcast_room_updated(user.ws.as_ref(), room);
                    }
                }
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

/// Logs each `(uid, step, code)` warning at once and repeats it at most every
/// [`FAILURE_LOG_INTERVAL`].
#[derive(Default)]
struct FailureLog {
    last_logged: BTreeMap<(String, String, String), Instant>,
}

impl FailureLog {
    fn keep_users(&mut self, uids: &HashSet<String>) {
        self.last_logged.retain(|(uid, ..), _| uids.contains(uid));
    }

    fn should_warn(&mut self, uid: &str, step: &str, code: &str, now: Instant) -> bool {
        let key = (uid.to_owned(), step.to_owned(), code.to_owned());
        if self
            .last_logged
            .get(&key)
            .is_some_and(|logged_at| now.duration_since(*logged_at) < FAILURE_LOG_INTERVAL)
        {
            return false;
        }
        self.last_logged.insert(key, now);
        true
    }

    fn warn(&mut self, uid: &str, step: &str, code: &str, message: &str, now: Instant) {
        if self.should_warn(uid, step, code, now) {
            tracing::warn!("maintenance({uid}): step {step} failed with {code}: {message}");
        }
    }
}

async fn run_maintenance_loop(inner: Arc<SchedulerInner>, mut shutdown_rx: watch::Receiver<bool>) {
    let rt_handle = tokio::runtime::Handle::current();
    let mut failure_log = FailureLog::default();
    let mut last_tick = Instant::now();
    // The earliest time that the last tick named for any user.
    let mut reported_ms: Option<i64> = None;
    loop {
        let requested_ms = inner.wakeups().requested_ms;
        let wait =
            until_next_tick(SystemClock.now_ms(), last_tick.elapsed(), requested_ms, reported_ms);
        if !wait.is_zero() {
            tokio::select! {
                _ = shutdown_rx.changed() => break,
                _ = inner.alarm_wake.notified() => {}
                _ = tokio::time::sleep(wait) => {}
            }
            continue;
        }
        tokio::time::sleep(REQUEST_BURST).await;
        if *shutdown_rx.borrow() {
            break;
        }
        // Before the tick, so that a request that arrives during it is kept.
        inner.wakeups().take_due(SystemClock.now_ms());
        reported_ms = None;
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
            failure_log.keep_users(&uids);
        }
        for uid in uids {
            let user = match inner.users.get_or_open_async(&uid).await {
                Ok(user) => user,
                Err(e) => {
                    failure_log.warn(&uid, STEP_TICK, "open", &format!("{e:#}"), Instant::now());
                    continue;
                }
            };
            let prices = inner.model_catalog.price_snapshot().table;
            let inner_c = Arc::clone(&inner);
            let uid_c = uid.clone();
            let handle_c = rt_handle.clone();
            let user_c = Arc::clone(&user);
            let relay_ttl_ms = i64::try_from(inner.config.relay.ttl.as_millis()).unwrap_or(300_000);
            let res = tokio::task::spawn_blocking(move || {
                let now_ms = SystemClock.now_ms();
                expire_relay_mailbox(
                    user_c.meta.as_ref(),
                    Some(user_c.ws.as_ref()),
                    now_ms,
                    relay_ttl_ms,
                )
                .map_err(pika_core::CoreError::Internal)?;
                handle_c.block_on(run_alarm_tick(
                    &inner_c.engine_cfg,
                    user_c.meta.as_ref(),
                    &inner_c.objects,
                    &RealZstd,
                    &SystemClock,
                    &UlidIdGen,
                    &user_c.job_caps,
                    prices.as_ref(),
                    &uid_c,
                ))
            })
            .await;
            let now = Instant::now();
            match res {
                Ok(Ok(report)) => {
                    reported_ms = reported_ms.into_iter().chain(report.next_alarm_ms).min();
                    if let Some(gc) = &report.gc {
                        for room in &gc.deleted_rooms {
                            broadcast_room_updated(user.ws.as_ref(), room);
                        }
                    }
                    for f in &report.failures {
                        failure_log.warn(&uid, &f.step, &f.code, &f.message, now);
                    }
                }
                Ok(Err(e)) => {
                    let StepFailure { code, message, .. } = StepFailure::new(STEP_TICK, &e);
                    failure_log.warn(&uid, STEP_TICK, &code, &message, now);
                }
                Err(e) => {
                    failure_log.warn(&uid, STEP_TICK, "panic", &e.to_string(), now);
                }
            }
        }
        let inner_evict = Arc::clone(&inner);
        let _ = tokio::task::spawn_blocking(move || inner_evict.users.evict_idle()).await;
        last_tick = Instant::now();
    }
}

#[cfg(test)]
mod tests {
    use pika_core::traits::MetaReadExt;

    use super::*;

    const NOW: i64 = 1_700_000_000_000;

    fn secs(n: u64) -> Duration {
        Duration::from_secs(n)
    }

    #[test]
    fn audit_15_repeated_failure_is_logged_every_ten_minutes() {
        let mut log = FailureLog::default();
        let start = Instant::now();
        assert!(log.should_warn("ann", "flush", "bad_request", start));
        assert!(!log.should_warn("ann", "flush", "bad_request", start + Duration::from_secs(30)));
        assert!(!log.should_warn(
            "ann",
            "flush",
            "bad_request",
            start + FAILURE_LOG_INTERVAL - Duration::from_millis(1)
        ));
        // Separate user, step, or code warns independently.
        assert!(log.should_warn("bob", "flush", "bad_request", start));
        assert!(log.should_warn("ann", "gc", "bad_request", start));
        assert!(log.should_warn("ann", "flush", "not_found", start));
        // Same failure repeats at 10 minutes.
        let second = start + FAILURE_LOG_INTERVAL;
        assert!(log.should_warn("ann", "flush", "bad_request", second));
        assert!(!log.should_warn("ann", "flush", "bad_request", second + Duration::from_secs(30)));
        // Removed users are forgotten.
        log.keep_users(&HashSet::from(["ann".to_owned()]));
        assert!(log.should_warn("bob", "flush", "bad_request", start + Duration::from_secs(30)));
    }

    #[test]
    fn audit_16_next_tick_is_at_the_earliest_of_request_report_and_interval() {
        let at = |s: i64| Some(NOW + s * 1_000);
        // (since the last tick, requested, reported) -> how long the loop still sleeps
        let cases = [
            ((0, None, None), 30),
            ((12, None, None), 18),
            ((30, None, None), 0),
            ((95, None, None), 0),
            // A request for later does not start a tick before its time, nor put the interval off.
            ((0, at(10), None), 10),
            ((0, at(60), None), 30),
            ((25, at(60), None), 5),
            // Work that is due now, or was before.
            ((0, at(0), None), 0),
            ((0, at(-100), None), 0),
            ((0, Some(i64::MIN), None), 0),
            // What the last tick named.
            ((0, None, at(1)), 1),
            ((0, None, at(1_800)), 30),
            ((0, at(7), at(3)), 3),
            ((0, at(3), at(7)), 3),
            ((0, Some(i64::MAX), Some(i64::MAX)), 30),
        ];
        for ((since, requested, reported), sleep) in cases {
            assert_eq!(
                until_next_tick(NOW, secs(since), requested, reported),
                secs(sleep),
                "{since} s after a tick, requested {requested:?}, reported {reported:?}"
            );
        }
        // A clock that was set back by a day holds nothing up for longer than the interval.
        assert_eq!(until_next_tick(NOW - 86_400_000, secs(4), at(0), at(1)), secs(26));
    }

    #[test]
    fn audit_16_request_is_kept_until_a_tick_serves_it() {
        let mut wakeups = Wakeups::default();
        wakeups.request(NOW + 60_000);
        wakeups.request(NOW + 5_000);
        wakeups.request(NOW + 90_000);
        assert_eq!(wakeups.requested_ms, Some(NOW + 5_000));
        // A tick for another reason serves no request for later.
        wakeups.take_due(NOW + 4_999);
        assert_eq!(wakeups.requested_ms, Some(NOW + 5_000));
        wakeups.take_due(NOW + 5_000);
        assert_eq!(wakeups.requested_ms, None);
    }

    #[derive(Clone, Default)]
    struct LogBuffer(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for LogBuffer {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl LogBuffer {
        /// Lines of `level` about `uid`.
        fn lines(&self, level: &str, uid: &str) -> Vec<String> {
            let text = String::from_utf8(self.0.lock().unwrap().clone()).unwrap();
            text.lines()
                .filter(|l| l.trim_start().starts_with(level) && l.contains(&format!("({uid})")))
                .map(str::to_owned)
                .collect()
        }
    }

    /// Wakes the maintenance loop and waits until it has deleted an expired session of every user.
    async fn run_loop_once(runtime: &crate::ServerRuntime, uids: &[&str]) {
        let open = |uid: &str| runtime.users.get_or_open(uid).unwrap();
        for uid in uids {
            open(uid)
                .meta
                .tx(|tx| {
                    tx.execute(
                        "INSERT INTO auth_sessions (id_hash, created_at, last_seen_at, expires_at) VALUES ('expired', 0, 0, 1)",
                        &[],
                    )
                })
                .unwrap();
        }
        runtime.jobs.enqueue_effects(DispatchEffects { schedule_alarm_ms: Some(0), ..Default::default() });
        let deadline = Instant::now() + Duration::from_secs(20);
        for uid in uids {
            while open(uid).meta.read(|r| r.exists("SELECT 1 FROM auth_sessions", &[])).unwrap() {
                assert!(Instant::now() < deadline, "no maintenance of {uid}");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
    }

    /// The loop itself, at the default log level: every user whose maintenance fails is named once
    /// over several ticks, whether a step failed, the tick, or the opening of the database.
    #[tokio::test]
    async fn audit_15_loop_warns_once_about_every_failing_user() {
        let log = LogBuffer::default();
        let writer = log.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::INFO)
            .with_ansi(false)
            .without_time()
            .with_writer(move || writer.clone())
            .finish();
        // The loop runs on the thread of this test.
        let _guard = tracing::subscriber::set_default(subscriber);

        let dir = tempfile::tempdir().unwrap();
        let mut config = ServerConfig::new(dir.path()).unwrap();
        config.auth = crate::config::AuthMode::None;
        config.prices = None;
        let runtime = crate::ServerRuntime::open(config).unwrap();
        let ticking = ["step", "stuck", "healthy"];
        let tx = |uid: &str, sql: &str| {
            runtime.users.get_or_open(uid).unwrap().meta.tx(|tx| tx.execute_batch(sql)).unwrap();
        };
        // Repricing fails, and nothing else.
        runtime
            .users
            .get_or_open("step")
            .unwrap()
            .meta
            .tx(|tx| catalog::set_u64_setting(tx, SETTING_PRICE_GEN, u64::MAX))
            .unwrap();
        // The next deadline cannot be read, so the tick has no report.
        tx("stuck", "INSERT INTO settings (key, value) VALUES ('worker_last_hot_write_ms', x'00');");
        std::fs::write(runtime.users.db_path("unreadable"), b"no database ".repeat(400)).unwrap();

        for _ in 0..3 {
            run_loop_once(&runtime, &ticking).await;
        }
        for uid in ["step", "stuck", "unreadable"] {
            let warnings = log.lines("WARN", uid);
            assert_eq!(warnings.len(), 1, "{uid}: {warnings:?}");
        }
        assert!(log.lines("WARN", "step")[0].contains("reprice"), "{:?}", log.lines("WARN", "step"));
        assert!(log.lines("WARN", "healthy").is_empty());

        runtime.jobs.shutdown().await;
    }
}
