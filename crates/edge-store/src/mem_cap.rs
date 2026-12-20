//! Bounded-memory execution primitives (`RFC-007` §3.3–3.4):
//! - [`CapAlloc`]: `#[global_allocator]`-compatible heap tracker (atomic on `wasm32`,
//!   thread-local `64 KiB`-batched on native) with 1-byte-exact task-scoped [`assert_mem_cap`]
//!   for CI gates. Never aborts in production.
//! - [`IsolateMemoryPool`]: unified weighted async byte semaphore with caller-provided wait
//!   timeout returning [`StoreError::MemPoolBusy`]. Role capacities and operation-class permits
//!   are domain policy layered by downstream crates.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use crate::{StoreError, StoreResult};

/// Default wait timeout for [`IsolateMemoryPool::acquire_with_timeout`] callers.
pub const DEFAULT_MEM_POOL_TIMEOUT_MS: u64 = 2_000;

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
        let mut cur = LIVE_BYTES.load(Ordering::Relaxed);
        while let Err(actual) = LIVE_BYTES.compare_exchange_weak(
            cur,
            cur.saturating_sub(sub),
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            cur = actual;
        }
    }
}

#[inline]
fn notify_task_stack(st: &LocalAllocState, delta: isize) {
    let depth = st.task_depth.get();
    for slot in st.task_stack.iter().take(depth) {
        let ptr = slot.get();
        if !ptr.is_null() {
            // SAFETY: pointer is registered by active TaskMemGuard on this thread's stack
            // and removed before the owning Arc drops.
            unsafe { (*ptr).record_delta(delta) };
        }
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
                notify_task_stack(st, delta);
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
                notify_task_stack(st, delta);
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
/// Library code in `edge-store` intentionally does NOT install `#[global_allocator]` so binary
/// crates and integration tests can opt in cleanly without duplicate-allocator conflicts:
///
/// ```ignore
/// #[global_allocator]
/// static ALLOC: edge_store::mem_cap::CapAlloc = edge_store::mem_cap::CapAlloc::new();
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

fn ensure_cap_alloc_installed(fn_name: &str) {
    // Force a tiny check allocation if nothing has allocated yet so CAP_ALLOC_INSTALLED is set.
    let probe = Box::new(0u8);
    drop(probe);
    assert!(
        is_cap_alloc_installed(),
        "{fn_name} requires #[global_allocator] static ALLOC: edge_store::mem_cap::CapAlloc = CapAlloc::new();"
    );
}

fn check_mem_cap_peak(permit_bytes: usize, peak_bytes: usize) {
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
}

/// 1-byte-exact CI helper (`RFC-007` §3.4.1): runs `fut` under task-scoped [`CapAlloc`] tracking
/// and panics if peak heap usage exceeds `permit_bytes` by even `1` byte.
///
/// Requires [`CapAlloc`] to be installed as `#[global_allocator]` in the test binary.
pub async fn assert_mem_cap<F: Future>(permit_bytes: usize, fut: F) -> F::Output {
    ensure_cap_alloc_installed("assert_mem_cap");
    let (out, peak_bytes) = measure_mem_cap(fut).await;
    check_mem_cap_peak(permit_bytes, peak_bytes);
    out
}

/// Synchronous counterpart to [`assert_mem_cap`].
pub fn assert_mem_cap_sync<T>(permit_bytes: usize, f: impl FnOnce() -> T) -> T {
    ensure_cap_alloc_installed("assert_mem_cap_sync");
    let (out, peak_bytes) = measure_mem_cap_sync(f);
    check_mem_cap_peak(permit_bytes, peak_bytes);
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

    fn record_shed(&self, bytes: usize, reason: &str) -> StoreError {
        self.shed_total.fetch_add(1, Ordering::Relaxed);
        StoreError::MemPoolBusy(format!(
            "mem_pool_busy: {reason} (requested={bytes} B, capacity={} B)",
            self.capacity_bytes
        ))
    }

    /// Attempts immediate non-blocking acquisition of `bytes`.
    pub fn try_acquire(&self, bytes: usize) -> StoreResult<MemPermit> {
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

    /// Cancel-safe async acquisition of `bytes` in strict FIFO order.
    pub fn acquire(&self, bytes: usize) -> AcquireMemPermit {
        AcquireMemPermit {
            pool: self.clone(),
            bytes,
            waiter_id: None,
        }
    }

    /// Acquires `bytes` racing against caller-provided `timeout_fut` (e.g. `2 s` sleep on Tokio
    /// or Cloudflare `worker::Delay`), returning [`StoreError::MemPoolBusy`] if the timeout fires
    /// before capacity becomes available.
    pub async fn acquire_with_timeout<T: Future>(
        &self,
        bytes: usize,
        timeout_fut: T,
    ) -> StoreResult<MemPermit> {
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

    /// Grows this permit in place to `new_bytes` (`RFC-009` §3.2 seam 3).
    ///
    /// No-op when `new_bytes <= self.bytes()`. Otherwise claims only the `new_bytes - bytes`
    /// delta, deliberately **bypassing** the FIFO waiter queue: a holder upgrading mid-operation
    /// must never queue behind waiters that may themselves be blocked on the bytes it already
    /// holds (livelock). Fails with [`StoreError::MemPoolBusy`] without changing the permit when
    /// the delta is not immediately available or `new_bytes` exceeds pool capacity.
    pub fn try_upgrade_to(&mut self, new_bytes: usize) -> StoreResult<()> {
        if new_bytes <= self.bytes {
            return Ok(());
        }
        if new_bytes > self.pool.capacity_bytes {
            return Err(self.pool.record_shed(new_bytes, "upgrade exceeds pool capacity"));
        }
        let delta = new_bytes - self.bytes;
        let mut st = self.pool.state.lock().expect("mem pool mutex poisoned");
        if st.available >= delta {
            st.available -= delta;
            drop(st);
            self.bytes = new_bytes;
            Ok(())
        } else {
            drop(st);
            Err(self.pool.record_shed(delta, "insufficient available bytes for upgrade"))
        }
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
    type Output = StoreResult<MemPermit>;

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
    type Output = StoreResult<MemPermit>;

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
    use super::*;

    #[test]
    fn try_acquire_respects_capacity_and_fifo_waiters() {
        let pool = IsolateMemoryPool::new(100);
        let p1 = pool.try_acquire(60).unwrap();
        assert_eq!(pool.available_bytes(), 40);
        assert!(matches!(pool.try_acquire(50), Err(StoreError::MemPoolBusy(_))));
        assert!(matches!(pool.try_acquire(101), Err(StoreError::MemPoolBusy(_))));
        assert_eq!(pool.shed_count(), 2);
        drop(p1);
        assert_eq!(pool.available_bytes(), 100);
        assert_eq!(pool.in_use_bytes(), 0);
    }

    #[test]
    fn try_upgrade_to_is_noop_when_shrinking_and_claims_only_the_delta() {
        let pool = IsolateMemoryPool::new(100);
        let mut p = pool.try_acquire(30).unwrap();
        p.try_upgrade_to(10).unwrap();
        assert_eq!(p.bytes(), 30);
        p.try_upgrade_to(70).unwrap();
        assert_eq!(p.bytes(), 70);
        assert_eq!(pool.available_bytes(), 30);
        assert!(matches!(p.try_upgrade_to(101), Err(StoreError::MemPoolBusy(_))));
        assert!(matches!(p.try_upgrade_to(100 + 1), Err(StoreError::MemPoolBusy(_))));
        let _other = pool.try_acquire(30).unwrap();
        assert!(matches!(p.try_upgrade_to(71), Err(StoreError::MemPoolBusy(_))));
        assert_eq!(p.bytes(), 70, "failed upgrade leaves the permit unchanged");
        drop(p);
        assert_eq!(pool.available_bytes(), 70);
    }

    #[cfg(not(target_arch = "wasm32"))]
    mod native {
        use std::time::Duration;

        use super::*;

        #[tokio::test]
        async fn try_upgrade_to_never_livelocks_behind_queued_waiters() {
            let pool = IsolateMemoryPool::new(100);
            let mut holder = pool.try_acquire(40).unwrap();
            // A large waiter queues behind `holder` (needs 80, only 60 free).
            let pool2 = pool.clone();
            let waiter = tokio::spawn(async move {
                pool2
                    .acquire_with_timeout(80, tokio::time::sleep(Duration::from_secs(2)))
                    .await
            });
            tokio::time::sleep(Duration::from_millis(20)).await;
            // Plain try_acquire refuses to jump the FIFO queue...
            assert!(pool.try_acquire(10).is_err());
            // ...but an in-flight holder may grow into free bytes without waiting on the waiter
            // that is itself blocked on the holder's bytes.
            holder.try_upgrade_to(55).unwrap();
            assert_eq!(holder.bytes(), 55);
            drop(holder);
            let p = waiter.await.unwrap().unwrap();
            assert_eq!(p.bytes(), 80);
            drop(p);
            assert_eq!(pool.available_bytes(), 100);
        }

        #[tokio::test]
        async fn isolate_memory_pool_fifo_shedding_and_cancel_safety() {
            let pool = IsolateMemoryPool::new(80 << 20);
            let p1 = pool.try_acquire(24 << 20).unwrap();
            let p2 = pool.try_acquire(24 << 20).unwrap();
            let p3 = pool.try_acquire(24 << 20).unwrap();
            assert_eq!(pool.available_bytes(), 8 << 20);

            let err = pool
                .acquire_with_timeout(16 << 20, tokio::time::sleep(Duration::from_millis(25)))
                .await
                .err()
                .expect("expected timeout");
            assert!(matches!(err, StoreError::MemPoolBusy(_)));
            assert_eq!(pool.shed_count(), 1);

            let pool_clone = pool.clone();
            let waiter = tokio::spawn(async move {
                pool_clone
                    .acquire_with_timeout(16 << 20, tokio::time::sleep(Duration::from_secs(2)))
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
}
