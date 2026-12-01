//! Bounded-memory execution primitives (`RFC-007` §3.3–3.4):
//! - [`CapAlloc`]: `#[global_allocator]`-compatible heap tracker (atomic on `wasm32`,
//!   thread-local `64 KiB`-batched on native) with 1-byte-exact task-scoped [`assert_mem_cap`]
//!   for CI gates. Never aborts in production.
//! - [`IsolateMemoryPool`]: unified weighted async byte semaphore with `2 s` wait timeout
//!   returning [`CoreError::MemPoolBusy`].

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use crate::{CoreError, CoreResult};

// ============================================================================
// RFC-007 §3.3 Pool Capacities & Operation-Class Byte Permits
// ============================================================================

pub const POOL_CAPACITY_PIKA_DO: usize = 16 * 1024 * 1024;
pub const POOL_CAPACITY_EDGE_WORKER: usize = 80 * 1024 * 1024;
pub const POOL_CAPACITY_QUEUE_WORKER: usize = 80 * 1024 * 1024;
pub const DEFAULT_MEM_POOL_TIMEOUT_MS: u64 = 2_000;

// PikaDO operation permits
pub const PERMIT_DO_CONTROL_RPC: usize = 512 * 1024;
pub const PERMIT_DO_WS_MSG: usize = 512 * 1024;
pub const PERMIT_DO_COMMIT_BATCH: usize = 8 * 1024 * 1024;
pub const PERMIT_DO_ALARM_ENQUEUE: usize = 1024 * 1024;

// EdgeWorker operation permits
pub const PERMIT_EDGE_SMALL_API: usize = 512 * 1024;
pub const PERMIT_EDGE_PAGED_READ: usize = 8 * 1024 * 1024;
pub const PERMIT_EDGE_PUBLIC_TWO_PASS_READ: usize = 16 * 1024 * 1024;
pub const PERMIT_EDGE_SEARCH: usize = 16 * 1024 * 1024;
pub const PERMIT_EDGE_INGEST_PREPARE: usize = 24 * 1024 * 1024;

// QueueWorker operation permits
pub const PERMIT_QUEUE_SEAL_SLICE: usize = 48 * 1024 * 1024;
pub const PERMIT_QUEUE_FLUSH_HOT: usize = 48 * 1024 * 1024;
pub const PERMIT_QUEUE_COMPACT_SPLITS: usize = 64 * 1024 * 1024;
pub const PERMIT_QUEUE_SWEEP_GC: usize = 8 * 1024 * 1024;
pub const PERMIT_QUEUE_REPRICE: usize = 8 * 1024 * 1024;

/// Isolate role determining the [`IsolateMemoryPool`] capacity (`RFC-007` §3.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum IsolateRole {
    PikaDo,
    EdgeWorker,
    QueueWorker,
}

impl IsolateRole {
    #[inline]
    pub const fn capacity_bytes(self) -> usize {
        match self {
            Self::PikaDo => POOL_CAPACITY_PIKA_DO,
            Self::EdgeWorker => POOL_CAPACITY_EDGE_WORKER,
            Self::QueueWorker => POOL_CAPACITY_QUEUE_WORKER,
        }
    }
}

/// Operation class with upfront worst-case byte permit (`RFC-007` §3.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MemOpClass {
    DoControlRpc,
    DoWsMsg,
    DoCommitBatch,
    DoAlarmEnqueue,
    EdgeSmallApi,
    EdgePagedRead,
    EdgePublicTwoPassRead,
    EdgeSearch,
    EdgeIngestPrepare,
    QueueSealSlice,
    QueueFlushHot,
    QueueCompactSplits,
    QueueSweepGc,
    QueueReprice,
}

impl MemOpClass {
    #[inline]
    pub const fn permit_bytes(self) -> usize {
        match self {
            Self::DoControlRpc => PERMIT_DO_CONTROL_RPC,
            Self::DoWsMsg => PERMIT_DO_WS_MSG,
            Self::DoCommitBatch => PERMIT_DO_COMMIT_BATCH,
            Self::DoAlarmEnqueue => PERMIT_DO_ALARM_ENQUEUE,
            Self::EdgeSmallApi => PERMIT_EDGE_SMALL_API,
            Self::EdgePagedRead => PERMIT_EDGE_PAGED_READ,
            Self::EdgePublicTwoPassRead => PERMIT_EDGE_PUBLIC_TWO_PASS_READ,
            Self::EdgeSearch => PERMIT_EDGE_SEARCH,
            Self::EdgeIngestPrepare => PERMIT_EDGE_INGEST_PREPARE,
            Self::QueueSealSlice => PERMIT_QUEUE_SEAL_SLICE,
            Self::QueueFlushHot => PERMIT_QUEUE_FLUSH_HOT,
            Self::QueueCompactSplits => PERMIT_QUEUE_COMPACT_SPLITS,
            Self::QueueSweepGc => PERMIT_QUEUE_SWEEP_GC,
            Self::QueueReprice => PERMIT_QUEUE_REPRICE,
        }
    }
}

// ============================================================================
// CapAlloc Global Allocator Wrapper (RFC-007 §3.4.1)
// ============================================================================

#[cfg(not(target_arch = "wasm32"))]
const NATIVE_BATCH_BYTES: isize = 64 * 1024;
const MAX_TASK_STACK: usize = 8;

static CAP_ALLOC_INSTALLED: AtomicBool = AtomicBool::new(false);
static LIVE_BYTES: AtomicUsize = AtomicUsize::new(0);
static GLOBAL_PEAK_BYTES: AtomicUsize = AtomicUsize::new(0);
static TASK_TRACKING_ACTIVE: AtomicUsize = AtomicUsize::new(0);

#[derive(Debug, Default)]
struct TaskMemTracker {
    cur: AtomicIsize,
    peak: AtomicUsize,
}

impl TaskMemTracker {
    #[inline]
    fn record_delta(&self, delta: isize) {
        if delta == 0 {
            return;
        }
        let prev = self.cur.fetch_add(delta, Ordering::Relaxed);
        let next = prev.saturating_add(delta);
        if next > 0 {
            self.peak.fetch_max(next as usize, Ordering::Relaxed);
        }
    }

    #[inline]
    fn peak_bytes(&self) -> usize {
        self.peak.load(Ordering::Relaxed)
    }
}

struct LocalAllocState {
    #[cfg(not(target_arch = "wasm32"))]
    pending_delta: Cell<isize>,
    task_depth: Cell<usize>,
    task_stack: [Cell<*const TaskMemTracker>; MAX_TASK_STACK],
    in_hook: Cell<bool>,
}

impl LocalAllocState {
    const fn new() -> Self {
        Self {
            #[cfg(not(target_arch = "wasm32"))]
            pending_delta: Cell::new(0),
            task_depth: Cell::new(0),
            task_stack: [const { Cell::new(std::ptr::null()) }; MAX_TASK_STACK],
            in_hook: Cell::new(false),
        }
    }
}

thread_local! {
    static LOCAL_STATE: LocalAllocState = const { LocalAllocState::new() };
}

#[inline]
fn apply_global_delta(delta: isize) {
    if delta > 0 {
        let add = delta as usize;
        let prev = LIVE_BYTES.fetch_add(add, Ordering::Relaxed);
        let next = prev.saturating_add(add);
        GLOBAL_PEAK_BYTES.fetch_max(next, Ordering::Relaxed);
    } else if delta < 0 {
        let sub = delta.unsigned_abs();
        let _ = LIVE_BYTES.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |cur| {
            Some(cur.saturating_sub(sub))
        });
    }
}

#[inline]
fn record_alloc_delta(delta: isize) {
    if delta == 0 {
        return;
    }
    #[cfg(target_arch = "wasm32")]
    {
        apply_global_delta(delta);
        if TASK_TRACKING_ACTIVE.load(Ordering::Relaxed) > 0 {
            let _ = LOCAL_STATE.try_with(|st| {
                if st.in_hook.replace(true) {
                    return;
                }
                let depth = st.task_depth.get();
                for i in 0..depth {
                    let ptr = st.task_stack[i].get();
                    if !ptr.is_null() {
                        // SAFETY: pointer is registered by active TaskMemGuard on this thread's stack
                        // and removed before the owning Arc drops.
                        unsafe { (*ptr).record_delta(delta) };
                    }
                }
                st.in_hook.set(false);
            });
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        let res = LOCAL_STATE.try_with(|st| {
            if st.in_hook.replace(true) {
                return;
            }
            let pending = st.pending_delta.get().saturating_add(delta);
            if pending >= NATIVE_BATCH_BYTES || pending <= -NATIVE_BATCH_BYTES {
                st.pending_delta.set(0);
                apply_global_delta(pending);
            } else {
                st.pending_delta.set(pending);
            }
            if TASK_TRACKING_ACTIVE.load(Ordering::Relaxed) > 0 {
                let depth = st.task_depth.get();
                for i in 0..depth {
                    let ptr = st.task_stack[i].get();
                    if !ptr.is_null() {
                        // SAFETY: pointer is registered by active TaskMemGuard on this thread's stack
                        // and removed before the owning Arc drops.
                        unsafe { (*ptr).record_delta(delta) };
                    }
                }
            }
            st.in_hook.set(false);
        });
        if res.is_err() {
            apply_global_delta(delta);
        }
    }
}

/// Thin `#[global_allocator]`-compatible wrapper tracking live heap bytes and task-scoped peak
/// allocations (`RFC-007` §3.4.1).
///
/// Library code in `pika-core` intentionally does NOT install `#[global_allocator]` so binary
/// crates (`workers/pika-edge`, `crates/pika-server`, and integration tests) can opt in cleanly
/// without duplicate-allocator conflicts:
///
/// ```ignore
/// #[global_allocator]
/// static ALLOC: pika_core::mem_cap::CapAlloc = pika_core::mem_cap::CapAlloc::new();
/// ```
pub struct CapAlloc<A = System> {
    inner: A,
}

impl CapAlloc<System> {
    pub const fn new() -> Self {
        Self { inner: System }
    }
}

impl Default for CapAlloc<System> {
    fn default() -> Self {
        Self::new()
    }
}

impl<A> CapAlloc<A> {
    pub const fn wrap(inner: A) -> Self {
        Self { inner }
    }
}

// SAFETY: delegates allocation/deallocation directly to `self.inner` and only updates atomic /
// const-initialized thread-local counters without invoking allocation.
unsafe impl<A: GlobalAlloc> GlobalAlloc for CapAlloc<A> {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        CAP_ALLOC_INSTALLED.store(true, Ordering::Relaxed);
        let ptr = unsafe { self.inner.alloc(layout) };
        if !ptr.is_null() {
            record_alloc_delta(layout.size() as isize);
        }
        ptr
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        CAP_ALLOC_INSTALLED.store(true, Ordering::Relaxed);
        let ptr = unsafe { self.inner.alloc_zeroed(layout) };
        if !ptr.is_null() {
            record_alloc_delta(layout.size() as isize);
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        if !ptr.is_null() {
            record_alloc_delta(-(layout.size() as isize));
        }
        unsafe { self.inner.dealloc(ptr, layout) };
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        CAP_ALLOC_INSTALLED.store(true, Ordering::Relaxed);
        let new_ptr = unsafe { self.inner.realloc(ptr, layout, new_size) };
        if !new_ptr.is_null() {
            let delta = (new_size as isize).saturating_sub(layout.size() as isize);
            record_alloc_delta(delta);
        }
        new_ptr
    }
}

/// Returns true if [`CapAlloc`] has handled at least one allocation in this process.
#[inline]
pub fn is_cap_alloc_installed() -> bool {
    CAP_ALLOC_INSTALLED.load(Ordering::Relaxed)
}

/// Flushes the current thread's native `64 KiB` batch counter (no-op on `wasm32`) and returns
/// tracked live heap bytes.
pub fn current_heap_bytes() -> usize {
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = LOCAL_STATE.try_with(|st| {
            let pending = st.pending_delta.replace(0);
            if pending != 0 {
                apply_global_delta(pending);
            }
        });
    }
    LIVE_BYTES.load(Ordering::Relaxed)
}

/// Returns the highest live heap watermark observed by [`CapAlloc`] since startup or last reset.
#[inline]
pub fn global_peak_heap_bytes() -> usize {
    let cur = current_heap_bytes();
    GLOBAL_PEAK_BYTES.fetch_max(cur, Ordering::Relaxed).max(cur)
}

/// Resets the global peak watermark to the current live heap size.
#[inline]
pub fn reset_global_peak_heap_bytes() {
    let cur = current_heap_bytes();
    GLOBAL_PEAK_BYTES.store(cur, Ordering::Relaxed);
}

/// Returns current linear memory bytes (`wasm32::memory_size(0) * 64 KiB` on `wasm32`, `0` on native).
#[inline]
pub fn wasm_memory_bytes() -> usize {
    #[cfg(target_arch = "wasm32")]
    {
        core::arch::wasm32::memory_size(0).saturating_mul(64 * 1024)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        0
    }
}

/// Returns current linear memory size in MiB (`wasm32::memory_size(0) * 64 KiB / 1 MiB` on `wasm32`,
/// `0` on native).
#[inline]
pub fn wasm_memory_mb() -> u32 {
    (wasm_memory_bytes() / (1024 * 1024)) as u32
}

struct TaskScopeGuard {
    pushed: bool,
}

impl TaskScopeGuard {
    fn enter(tracker: &TaskMemTracker) -> Self {
        let ptr: *const TaskMemTracker = tracker;
        TASK_TRACKING_ACTIVE.fetch_add(1, Ordering::Relaxed);
        let pushed = LOCAL_STATE
            .try_with(|st| {
                let depth = st.task_depth.get();
                if depth < MAX_TASK_STACK {
                    st.task_stack[depth].set(ptr);
                    st.task_depth.set(depth + 1);
                    true
                } else {
                    false
                }
            })
            .unwrap_or(false);
        Self { pushed }
    }
}

impl Drop for TaskScopeGuard {
    fn drop(&mut self) {
        if self.pushed {
            let _ = LOCAL_STATE.try_with(|st| {
                let depth = st.task_depth.get();
                if depth > 0 {
                    st.task_depth.set(depth - 1);
                    st.task_stack[depth - 1].set(std::ptr::null());
                }
            });
        }
        TASK_TRACKING_ACTIVE.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Future wrapper that measures exact task-scoped peak heap bytes across `.await` points.
pub struct TrackedFuture<F> {
    inner: F,
    tracker: Arc<TaskMemTracker>,
}

impl<F: Future> Future for TrackedFuture<F> {
    type Output = (F::Output, usize);

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        // SAFETY: we only project `inner` while keeping `TrackedFuture` pinned and never move `inner`.
        let (inner, tracker) = unsafe {
            let this = self.get_unchecked_mut();
            (Pin::new_unchecked(&mut this.inner), this.tracker.clone())
        };
        let _guard = TaskScopeGuard::enter(&tracker);
        match inner.poll(cx) {
            Poll::Ready(out) => Poll::Ready((out, tracker.peak_bytes())),
            Poll::Pending => Poll::Pending,
        }
    }
}

/// Measures the exact task-scoped peak heap bytes allocated while executing `fut`.
/// Safe to use in production (never aborts).
pub fn measure_mem_cap<F: Future>(fut: F) -> TrackedFuture<F> {
    TrackedFuture {
        inner: fut,
        tracker: Arc::new(TaskMemTracker::default()),
    }
}

/// Measures the exact task-scoped peak heap bytes allocated while executing synchronous closure `f`.
/// Safe to use in production (never aborts).
pub fn measure_mem_cap_sync<T>(f: impl FnOnce() -> T) -> (T, usize) {
    let tracker = Arc::new(TaskMemTracker::default());
    let out = {
        let _guard = TaskScopeGuard::enter(&tracker);
        f()
    };
    (out, tracker.peak_bytes())
}

/// 1-byte-exact CI helper (`RFC-007` §3.4.1): runs `fut` under task-scoped [`CapAlloc`] tracking
/// and panics if peak heap usage exceeds `permit_bytes` by even `1` byte.
///
/// Requires [`CapAlloc`] to be installed as `#[global_allocator]` in the test binary.
pub async fn assert_mem_cap<F: Future>(permit_bytes: usize, fut: F) -> F::Output {
    // Force a tiny check allocation if nothing has allocated yet so CAP_ALLOC_INSTALLED is set.
    let probe = Box::new(0u8);
    drop(probe);
    assert!(
        is_cap_alloc_installed(),
        "assert_mem_cap requires #[global_allocator] static ALLOC: pika_core::mem_cap::CapAlloc = CapAlloc::new();"
    );
    let (out, peak_bytes) = measure_mem_cap(fut).await;
    if peak_bytes > permit_bytes {
        let excess = peak_bytes - permit_bytes;
        #[cfg(not(target_arch = "wasm32"))]
        let bt = std::backtrace::Backtrace::capture();
        #[cfg(target_arch = "wasm32")]
        let bt = "wasm32 (backtrace unavailable)";
        panic!(
            "CapAlloc permit exceeded by {excess} B: peak {peak_bytes} B > permit {permit_bytes} B\n{bt}"
        );
    }
    out
}

/// Synchronous counterpart to [`assert_mem_cap`].
pub fn assert_mem_cap_sync<T>(permit_bytes: usize, f: impl FnOnce() -> T) -> T {
    let probe = Box::new(0u8);
    drop(probe);
    assert!(
        is_cap_alloc_installed(),
        "assert_mem_cap_sync requires #[global_allocator] static ALLOC: pika_core::mem_cap::CapAlloc = CapAlloc::new();"
    );
    let (out, peak_bytes) = measure_mem_cap_sync(f);
    if peak_bytes > permit_bytes {
        let excess = peak_bytes - permit_bytes;
        #[cfg(not(target_arch = "wasm32"))]
        let bt = std::backtrace::Backtrace::capture();
        #[cfg(target_arch = "wasm32")]
        let bt = "wasm32 (backtrace unavailable)";
        panic!(
            "CapAlloc permit exceeded by {excess} B: peak {peak_bytes} B > permit {permit_bytes} B\n{bt}"
        );
    }
    out
}

// ============================================================================
// IsolateMemoryPool — Weighted Async Byte Semaphore (RFC-007 §3.3)
// ============================================================================

struct PoolWaiter {
    id: u64,
    bytes: usize,
    waker: Waker,
}

struct PoolState {
    available: usize,
    next_waiter_id: u64,
    waiters: VecDeque<PoolWaiter>,
}

/// Unified per-isolate weighted async byte semaphore (`RFC-007` §3.3).
/// Pure-Rust, `wasm32`-clean, cancel-safe, FIFO-ordered so large permits never starve.
#[derive(Clone)]
pub struct IsolateMemoryPool {
    state: Arc<Mutex<PoolState>>,
    capacity_bytes: usize,
    shed_total: Arc<AtomicU64>,
}

impl IsolateMemoryPool {
    pub fn new(capacity_bytes: usize) -> Self {
        assert!(capacity_bytes > 0, "IsolateMemoryPool capacity must be > 0");
        Self {
            state: Arc::new(Mutex::new(PoolState {
                available: capacity_bytes,
                next_waiter_id: 0,
                waiters: VecDeque::new(),
            })),
            capacity_bytes,
            shed_total: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn for_role(role: IsolateRole) -> Self {
        Self::new(role.capacity_bytes())
    }

    #[inline]
    pub fn capacity_bytes(&self) -> usize {
        self.capacity_bytes
    }

    #[inline]
    pub fn available_bytes(&self) -> usize {
        self.state.lock().expect("mem pool mutex poisoned").available
    }

    #[inline]
    pub fn in_use_bytes(&self) -> usize {
        self.capacity_bytes.saturating_sub(self.available_bytes())
    }

    #[inline]
    pub fn shed_count(&self) -> u64 {
        self.shed_total.load(Ordering::Relaxed)
    }

    fn record_shed(&self, bytes: usize, reason: &str) -> CoreError {
        self.shed_total.fetch_add(1, Ordering::Relaxed);
        CoreError::MemPoolBusy(format!(
            "mem_pool_busy: {reason} (requested={bytes} B, capacity={} B)",
            self.capacity_bytes
        ))
    }

    /// Attempts immediate non-blocking acquisition of `bytes`.
    pub fn try_acquire(&self, bytes: usize) -> CoreResult<MemPermit> {
        if bytes > self.capacity_bytes {
            return Err(self.record_shed(bytes, "permit exceeds pool capacity"));
        }
        let mut st = self.state.lock().expect("mem pool mutex poisoned");
        if st.waiters.is_empty() && st.available >= bytes {
            st.available -= bytes;
            Ok(MemPermit {
                pool: self.clone(),
                bytes,
            })
        } else {
            Err(self.record_shed(bytes, "insufficient available bytes"))
        }
    }

    pub fn try_acquire_class(&self, op: MemOpClass) -> CoreResult<MemPermit> {
        self.try_acquire(op.permit_bytes())
    }

    /// Cancel-safe async acquisition of `bytes` in strict FIFO order.
    pub fn acquire(&self, bytes: usize) -> AcquireMemPermit {
        AcquireMemPermit {
            pool: self.clone(),
            bytes,
            waiter_id: None,
        }
    }

    pub fn acquire_class(&self, op: MemOpClass) -> AcquireMemPermit {
        self.acquire(op.permit_bytes())
    }

    /// Acquires `bytes` racing against caller-provided `timeout_fut` (e.g. `2 s` sleep on Tokio
    /// or Cloudflare `worker::Delay`), returning [`CoreError::MemPoolBusy`] if the timeout fires
    /// before capacity becomes available.
    pub async fn acquire_with_timeout<T: Future>(
        &self,
        bytes: usize,
        timeout_fut: T,
    ) -> CoreResult<MemPermit> {
        if bytes > self.capacity_bytes {
            return Err(self.record_shed(bytes, "permit exceeds pool capacity"));
        }
        let acq = self.acquire(bytes);
        let pool = self.clone();
        SelectTimeout {
            acquire: acq,
            timeout: timeout_fut,
            pool,
            bytes,
        }
        .await
    }

    pub async fn acquire_class_with_timeout<T: Future>(
        &self,
        op: MemOpClass,
        timeout_fut: T,
    ) -> CoreResult<MemPermit> {
        self.acquire_with_timeout(op.permit_bytes(), timeout_fut).await
    }

    fn wake_head_if_ready(st: &PoolState) -> Option<Waker> {
        st.waiters
            .front()
            .filter(|w| st.available >= w.bytes)
            .map(|w| w.waker.clone())
    }
}

/// RAII byte permit releasing `bytes` back to [`IsolateMemoryPool`] on drop.
pub struct MemPermit {
    pool: IsolateMemoryPool,
    bytes: usize,
}

impl MemPermit {
    #[inline]
    pub fn bytes(&self) -> usize {
        self.bytes
    }
}

impl Drop for MemPermit {
    fn drop(&mut self) {
        let next_waker = {
            let mut st = self.pool.state.lock().expect("mem pool mutex poisoned");
            st.available = st
                .available
                .saturating_add(self.bytes)
                .min(self.pool.capacity_bytes);
            IsolateMemoryPool::wake_head_if_ready(&st)
        };
        if let Some(w) = next_waker {
            w.wake();
        }
    }
}

pub struct AcquireMemPermit {
    pool: IsolateMemoryPool,
    bytes: usize,
    waiter_id: Option<u64>,
}

impl Future for AcquireMemPermit {
    type Output = CoreResult<MemPermit>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let this = &mut *self;
        if this.bytes > this.pool.capacity_bytes {
            return Poll::Ready(Err(
                this.pool.record_shed(this.bytes, "permit exceeds pool capacity")
            ));
        }

        let (result, extra_waker) = {
            let mut st = this.pool.state.lock().expect("mem pool mutex poisoned");
            match this.waiter_id {
                None => {
                    if st.waiters.is_empty() && st.available >= this.bytes {
                        st.available -= this.bytes;
                        (
                            Some(MemPermit {
                                pool: this.pool.clone(),
                                bytes: this.bytes,
                            }),
                            None,
                        )
                    } else {
                        let id = st.next_waiter_id;
                        st.next_waiter_id = st.next_waiter_id.wrapping_add(1);
                        st.waiters.push_back(PoolWaiter {
                            id,
                            bytes: this.bytes,
                            waker: cx.waker().clone(),
                        });
                        this.waiter_id = Some(id);
                        (None, None)
                    }
                }
                Some(id) => {
                    if st.waiters.front().is_some_and(|w| w.id == id)
                        && st.available >= this.bytes
                    {
                        st.waiters.pop_front();
                        st.available -= this.bytes;
                        this.waiter_id = None;
                        let extra = IsolateMemoryPool::wake_head_if_ready(&st);
                        (
                            Some(MemPermit {
                                pool: this.pool.clone(),
                                bytes: this.bytes,
                            }),
                            extra,
                        )
                    } else {
                        if let Some(w) = st.waiters.iter_mut().find(|w| w.id == id) {
                            w.waker = cx.waker().clone();
                        }
                        (None, None)
                    }
                }
            }
        };

        if let Some(w) = extra_waker {
            w.wake();
        }

        match result {
            Some(permit) => Poll::Ready(Ok(permit)),
            None => Poll::Pending,
        }
    }
}

impl Drop for AcquireMemPermit {
    fn drop(&mut self) {
        let Some(id) = self.waiter_id.take() else {
            return;
        };
        let next_waker = {
            let mut st = self.pool.state.lock().expect("mem pool mutex poisoned");
            if let Some(pos) = st.waiters.iter().position(|w| w.id == id) {
                st.waiters.remove(pos);
            }
            IsolateMemoryPool::wake_head_if_ready(&st)
        };
        if let Some(w) = next_waker {
            w.wake();
        }
    }
}

struct SelectTimeout<T> {
    acquire: AcquireMemPermit,
    timeout: T,
    pool: IsolateMemoryPool,
    bytes: usize,
}

impl<T: Future> Future for SelectTimeout<T> {
    type Output = CoreResult<MemPermit>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        // SAFETY: `acquire` is `Unpin`, `timeout` is never moved out of `self`.
        let (acquire, timeout, pool, bytes) = unsafe {
            let this = self.get_unchecked_mut();
            (
                Pin::new_unchecked(&mut this.acquire),
                Pin::new_unchecked(&mut this.timeout),
                &this.pool,
                this.bytes,
            )
        };
        if let Poll::Ready(res) = acquire.poll(cx) {
            return Poll::Ready(res);
        }
        if timeout.poll(cx).is_ready() {
            return Poll::Ready(Err(pool.record_shed(bytes, "wait timeout exceeded")));
        }
        Poll::Pending
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn role_and_permit_constants_match_rfc007() {
        assert_eq!(IsolateRole::PikaDo.capacity_bytes(), 16 << 20);
        assert_eq!(IsolateRole::EdgeWorker.capacity_bytes(), 80 << 20);
        assert_eq!(IsolateRole::QueueWorker.capacity_bytes(), 80 << 20);
        assert_eq!(MemOpClass::DoControlRpc.permit_bytes(), 512 << 10);
        assert_eq!(MemOpClass::DoWsMsg.permit_bytes(), 512 << 10);
        assert_eq!(MemOpClass::DoCommitBatch.permit_bytes(), 8 << 20);
        assert_eq!(MemOpClass::DoAlarmEnqueue.permit_bytes(), 1 << 20);
        assert_eq!(MemOpClass::EdgeSmallApi.permit_bytes(), 512 << 10);
        assert_eq!(MemOpClass::EdgePagedRead.permit_bytes(), 8 << 20);
        assert_eq!(MemOpClass::EdgePublicTwoPassRead.permit_bytes(), 16 << 20);
        assert_eq!(MemOpClass::EdgeSearch.permit_bytes(), 16 << 20);
        assert_eq!(MemOpClass::EdgeIngestPrepare.permit_bytes(), 24 << 20);
        assert_eq!(MemOpClass::QueueSealSlice.permit_bytes(), 48 << 20);
        assert_eq!(MemOpClass::QueueFlushHot.permit_bytes(), 48 << 20);
        assert_eq!(MemOpClass::QueueCompactSplits.permit_bytes(), 64 << 20);
        assert_eq!(MemOpClass::QueueSweepGc.permit_bytes(), 8 << 20);
        assert_eq!(MemOpClass::QueueReprice.permit_bytes(), 8 << 20);
    }

    #[tokio::test]
    async fn isolate_memory_pool_fifo_shedding_and_cancel_safety() {
        let pool = IsolateMemoryPool::for_role(IsolateRole::EdgeWorker);
        // Acquire 3 x 24 MiB = 72 MiB (8 MiB left).
        let p1 = pool.try_acquire_class(MemOpClass::EdgeIngestPrepare).unwrap();
        let p2 = pool.try_acquire_class(MemOpClass::EdgeIngestPrepare).unwrap();
        let p3 = pool.try_acquire_class(MemOpClass::EdgeIngestPrepare).unwrap();
        assert_eq!(pool.available_bytes(), 8 << 20);

        // 16 MiB search times out cleanly with 503 MemPoolBusy.
        let err = pool
            .acquire_class_with_timeout(
                MemOpClass::EdgeSearch,
                tokio::time::sleep(Duration::from_millis(25)),
            )
            .await
            .err()
            .expect("expected timeout");
        assert_eq!(err.http_status(), 503);
        assert!(matches!(err, CoreError::MemPoolBusy(_)));
        assert_eq!(pool.shed_count(), 1);

        // Queue a 16 MiB waiter, release p1 after 10ms, waiter succeeds.
        let pool_clone = pool.clone();
        let waiter = tokio::spawn(async move {
            pool_clone
                .acquire_class_with_timeout(
                    MemOpClass::EdgeSearch,
                    tokio::time::sleep(Duration::from_secs(2)),
                )
                .await
        });
        tokio::time::sleep(Duration::from_millis(10)).await;
        drop(p1);
        let p4 = waiter.await.unwrap().unwrap();
        assert_eq!(p4.bytes(), 16 << 20);
        drop((p2, p3, p4));
        assert_eq!(pool.available_bytes(), 80 << 20);
    }
}
