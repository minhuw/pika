//! Concrete `pika_core` codec/clock/id implementations and bounded `LocalSet` worker pool.

use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread::JoinHandle;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow};
use pika_core::traits::{Clock, IdGen, ZstdCodec};
use tokio::sync::{mpsc, oneshot};
use tokio::task::LocalSet;

/// `zstd`-backed implementation of `pika_core::traits::ZstdCodec`.
#[derive(Clone, Copy, Debug, Default)]
pub struct RealZstd;

impl ZstdCodec for RealZstd {
    fn compress(&self, raw: &[u8], level: i32) -> Result<Vec<u8>> {
        zstd::bulk::compress(raw, level).context("zstd compress")
    }

    fn decompress(&self, frame: &[u8]) -> Result<Vec<u8>> {
        zstd::stream::decode_all(frame).context("zstd decompress")
    }
}

/// Wall-clock `pika_core::traits::Clock` implementation via `SystemTime`.
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> i64 {
        let dur = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        i64::try_from(dur.as_millis()).unwrap_or(i64::MAX)
    }
}

/// Cryptographic random `pika_core::traits::IdGen` implementation via `getrandom`.
#[derive(Clone, Copy, Debug, Default)]
pub struct UlidIdGen;

impl IdGen for UlidIdGen {
    fn random_u128(&self) -> u128 {
        let mut buf = [0u8; 16];
        getrandom::fill(&mut buf).expect("getrandom failed");
        u128::from_le_bytes(buf)
    }
}

type LocalJob = Box<dyn FnOnce() + Send + 'static>;

/// Bounded OS-thread `LocalSet` pool for executing `!Send` `pika-core` async workflows
/// (`ingest`, `seal`, `read_pin`, `gc`, `reprice`, `search_index`).
#[derive(Clone)]
pub struct CorePool {
    inner: Arc<PoolInner>,
}

struct PoolInner {
    workers: Vec<mpsc::UnboundedSender<LocalJob>>,
    next: AtomicUsize,
    _handles: std::sync::Mutex<Vec<JoinHandle<()>>>,
}

impl CorePool {
    /// Creates a `CorePool` with `worker_count` OS threads (clamped to `>= 1`).
    pub fn new(worker_count: usize) -> Result<Self> {
        Self::new_named(worker_count, "pika-core")
    }

    /// Creates a `CorePool` with `worker_count` OS threads named `<prefix>-<idx>`.
    pub fn new_named(worker_count: usize, prefix: &str) -> Result<Self> {
        let count = worker_count.max(1);
        let mut workers = Vec::with_capacity(count);
        let mut handles = Vec::with_capacity(count);

        for idx in 0..count {
            let (tx, mut rx) = mpsc::unbounded_channel::<LocalJob>();
            let handle = std::thread::Builder::new()
                .name(format!("{prefix}-{idx}"))
                .spawn(move || {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .expect("build LocalSet runtime");
                    let local = LocalSet::new();
                    local.block_on(&rt, async move {
                        while let Some(job) = rx.recv().await {
                            job();
                        }
                    });
                })
                .with_context(|| format!("spawn core worker thread {prefix}-{idx}"))?;
            workers.push(tx);
            handles.push(handle);
        }

        Ok(Self {
            inner: Arc::new(PoolInner {
                workers,
                next: AtomicUsize::new(0),
                _handles: std::sync::Mutex::new(handles),
            }),
        })
    }

    /// Creates a `CorePool` sized cleanly for the host CPU count (`2..=8`).
    pub fn with_default_threads() -> Result<Self> {
        Self::with_default_named("pika-core")
    }

    /// Creates a named `CorePool` sized cleanly for the host CPU count (`2..=8`).
    pub fn with_default_named(prefix: &str) -> Result<Self> {
        let threads = std::thread::available_parallelism()
            .map_or(4, |n| n.get().clamp(2, 8));
        Self::new_named(threads, prefix)
    }

    /// Runs a `!Send` future on a pool thread's `LocalSet` and awaits its output on any Tokio task.
    pub async fn run<F, Fut, T>(&self, make_fut: F) -> Result<T>
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = T> + 'static,
        T: Send + 'static,
    {
        let (tx, rx) = oneshot::channel();
        let idx = self.inner.next.fetch_add(1, Ordering::Relaxed) % self.inner.workers.len();
        let job: LocalJob = Box::new(move || {
            tokio::task::spawn_local(async move {
                let res = make_fut().await;
                let _ = tx.send(res);
            });
        });
        self.inner.workers[idx]
            .send(job)
            .map_err(|_| anyhow!("core pool worker {idx} stopped"))?;
        rx.await
            .map_err(|_| anyhow!("core pool task dropped before completing"))
    }
}
