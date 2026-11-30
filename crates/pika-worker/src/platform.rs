use std::collections::VecDeque;
use std::fmt;
use std::future::Future;
use std::io::Read;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use flate2::read::MultiGzDecoder;
use pika_core::traits::{Clock, IdGen};

#[cfg(target_arch = "wasm32")]
#[derive(Clone, Copy, Debug, Default)]
pub struct WasmClock;

#[cfg(target_arch = "wasm32")]
impl Clock for WasmClock {
    fn now_ms(&self) -> i64 {
        js_sys::Date::now() as i64
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemClock;

#[cfg(not(target_arch = "wasm32"))]
impl Clock for SystemClock {
    fn now_ms(&self) -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64
    }
}

#[cfg(target_arch = "wasm32")]
pub type PlatformClock = WasmClock;
#[cfg(not(target_arch = "wasm32"))]
pub type PlatformClock = SystemClock;

#[derive(Clone, Copy, Debug, Default)]
pub struct CryptoIdGen;

impl IdGen for CryptoIdGen {
    fn random_u128(&self) -> u128 {
        let mut buf = [0u8; 16];
        getrandom::fill(&mut buf).expect("CSPRNG failure");
        u128::from_be_bytes(buf)
    }
}

pub type WasmIdGen = CryptoIdGen;
pub type HostIdGen = CryptoIdGen;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BodyDecodeError {
    TooLarge,
    InvalidGzip(String),
}

impl fmt::Display for BodyDecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge => write!(f, "request body too large"),
            Self::InvalidGzip(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for BodyDecodeError {}

pub fn decode_gzip_body(bytes: &[u8], max_bytes: usize) -> Result<Vec<u8>, BodyDecodeError> {
    let mut out = Vec::new();
    MultiGzDecoder::new(bytes)
        .take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut out)
        .map_err(|e| BodyDecodeError::InvalidGzip(format!("invalid gzip body: {e}")))?;
    if out.len() > max_bytes {
        return Err(BodyDecodeError::TooLarge);
    }
    Ok(out)
}

struct SemaphoreState {
    available: usize,
    next_waiter_id: u64,
    waiters: VecDeque<(u64, Waker)>,
}

/// Pure-Rust, `wasm32`-clean, cancel-safe async semaphore (`Send + Sync`).
#[derive(Clone)]
pub struct Semaphore {
    state: Arc<Mutex<SemaphoreState>>,
    max_permits: usize,
}

impl Semaphore {
    pub fn new(max_permits: usize) -> Self {
        assert!(max_permits > 0, "semaphore max_permits must be > 0");
        Self {
            state: Arc::new(Mutex::new(SemaphoreState {
                available: max_permits,
                next_waiter_id: 0,
                waiters: VecDeque::new(),
            })),
            max_permits,
        }
    }

    pub fn max_permits(&self) -> usize {
        self.max_permits
    }

    pub fn available_permits(&self) -> usize {
        self.state.lock().expect("semaphore mutex poisoned").available
    }

    pub fn try_acquire(&self) -> Option<SemaphorePermit> {
        let mut st = self.state.lock().expect("semaphore mutex poisoned");
        if st.available > 0 && st.waiters.is_empty() {
            st.available -= 1;
            Some(SemaphorePermit { sem: self.clone() })
        } else {
            None
        }
    }

    pub fn acquire(&self) -> Acquire {
        Acquire {
            sem: self.clone(),
            waiter_id: None,
        }
    }
}

pub struct SemaphorePermit {
    sem: Semaphore,
}

impl Drop for SemaphorePermit {
    fn drop(&mut self) {
        let next_waker = {
            let mut st = self.sem.state.lock().expect("semaphore mutex poisoned");
            st.available += 1;
            st.waiters.front().map(|(_, w)| w.clone())
        };
        if let Some(w) = next_waker {
            w.wake();
        }
    }
}

pub struct Acquire {
    sem: Semaphore,
    waiter_id: Option<u64>,
}

impl Future for Acquire {
    type Output = SemaphorePermit;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let this = &mut *self;
        let (result, extra_waker) = {
            let mut st = this.sem.state.lock().expect("semaphore mutex poisoned");
            match this.waiter_id {
                None => {
                    if st.available > 0 && st.waiters.is_empty() {
                        st.available -= 1;
                        (Some(SemaphorePermit { sem: this.sem.clone() }), None)
                    } else {
                        let id = st.next_waiter_id;
                        st.next_waiter_id = st.next_waiter_id.wrapping_add(1);
                        st.waiters.push_back((id, cx.waker().clone()));
                        this.waiter_id = Some(id);
                        (None, None)
                    }
                }
                Some(id) => {
                    if st.available > 0 && st.waiters.front().is_some_and(|(fid, _)| *fid == id) {
                        st.waiters.pop_front();
                        st.available -= 1;
                        this.waiter_id = None;
                        let extra = if st.available > 0 {
                            st.waiters.front().map(|(_, w)| w.clone())
                        } else {
                            None
                        };
                        (Some(SemaphorePermit { sem: this.sem.clone() }), extra)
                    } else {
                        let (_, w) = st
                            .waiters
                            .iter_mut()
                            .find(|(wid, _)| *wid == id)
                            .expect("queued waiter missing from semaphore waiters");
                        *w = cx.waker().clone();
                        (None, None)
                    }
                }
            }
        };

        if let Some(w) = extra_waker {
            w.wake();
        }

        match result {
            Some(permit) => Poll::Ready(permit),
            None => Poll::Pending,
        }
    }
}

impl Drop for Acquire {
    fn drop(&mut self) {
        let Some(id) = self.waiter_id.take() else {
            return;
        };
        let next_waker = {
            let mut st = self.sem.state.lock().expect("semaphore mutex poisoned");
            if let Some(pos) = st.waiters.iter().position(|(wid, _)| *wid == id) {
                st.waiters.remove(pos);
            }
            if st.available > 0 {
                st.waiters.front().map(|(_, w)| w.clone())
            } else {
                None
            }
        };
        if let Some(w) = next_waker {
            w.wake();
        }
    }
}

/// Per-isolate concurrency caps (`RFC-001` §7):
/// - `extract_large`: 1 concurrent `> 256 KiB` line extraction
/// - `reads`: 2 concurrent trace/read operations
/// - `searches`: 2 concurrent search/flush/compact operations
/// - `r2_fetch`: 6 concurrent R2 operations (Cloudflare Workers 6-connection cap)
#[derive(Clone)]
pub struct EdgeSemaphores {
    pub extract_large: Semaphore,
    pub reads: Semaphore,
    pub searches: Semaphore,
    pub r2_fetch: Semaphore,
}

impl Default for EdgeSemaphores {
    fn default() -> Self {
        Self {
            extract_large: Semaphore::new(1),
            reads: Semaphore::new(2),
            searches: Semaphore::new(2),
            r2_fetch: Semaphore::new(6),
        }
    }
}
