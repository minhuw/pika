use std::collections::VecDeque;
use std::fmt;
use std::future::Future;
use std::io::{self, BufRead, Read, Write};
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll, Waker};

use flate2::bufread::MultiGzDecoder as BufReadMultiGzDecoder;
use flate2::write::MultiGzDecoder;
pub use pika_core::mem_cap::{
    DEFAULT_MEM_POOL_TIMEOUT_MS, IsolateMemoryPool, IsolateRole, MemOpClass, MemPermit,
    PikaMemoryPoolExt,
};
use pika_core::traits::MaybeSend;
use pika_core::model_catalog::{
    ModelCatalogResponse, canonical_json_and_etag, default_model_catalog,
};
#[cfg(not(target_arch = "wasm32"))]
use pika_core::traits::Clock;
use pika_core::traits::IdGen;

/// Maximum concurrent outbound R2 connections per Cloudflare Worker isolate (`RFC-007` / CF limit).
pub const R2_FETCH_CONCURRENCY: usize = 6;

/// Default raw batch cap for `POST /api/node/ingest/batch` (`8 MiB`, RFC-007 §3.1.2).
pub const MAX_BATCH_RAW_BYTES: usize = 8 * 1024 * 1024;

/// Maximum single line size for `PUT /api/node/ingest/stage-line` (`32 MiB`, RFC-007 §3.1.2).
pub const MAX_STAGE_LINE_RAW_BYTES: usize = 32 * 1024 * 1024;

/// Compressed gzip framing overhead admitted on top of raw caps (`64 KiB`, `RFC-009` §6.1 `4A.1`:
/// accommodates incompressible `32 MiB` RFC 1952+1951 stored-block expansion `33,557,015 B`).
pub const GZIP_COMPRESSED_OVERHEAD_BYTES: usize = 64 * 1024;

/// Bounded per-step decompressed pull slice for [`ChunkedGzipDecoder`] (`64 KiB`).
pub const GZIP_PULL_SLICE_BYTES: usize = 64 * 1024;

/// Canonical `Content-Encoding: gzip` check shared by Native (`handlers/ingest.rs`) and Edge
/// (`workers/pika-edge/src/lib.rs`) (`RFC-009` §6.1 `4A.1`).
pub fn is_gzip_content_encoding(value: Option<&str>) -> bool {
    value.is_some_and(|v| v.trim().eq_ignore_ascii_case("gzip"))
}

/// Hard control RPC frame cap for `PikaDO::fetch` (`1 MiB`, RFC-007 §3.1.1).
pub const DO_MAX_CONTROL_RPC_BYTES: usize = 1024 * 1024;

/// Hard `/__internal/job-commit` frame cap for `PikaDO::fetch` (`2 MiB`, `RFC-009` §6.1 `4A.2`:
/// accommodates full `512 KiB` raw / `~683 KiB` base64url `sid_bitmap` + `input_ids` + intents).
pub const DO_MAX_JOB_COMMIT_RPC_BYTES: usize = 2 * 1024 * 1024;

/// Hard `/__internal/commit-batch` frame cap for `PikaDO::fetch` (`4 MiB`, RFC-007 §3.1.1).
pub const DO_MAX_COMMIT_BATCH_BYTES: usize = 4 * 1024 * 1024;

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
    TooLarge { limit_bytes: usize },
    InvalidGzip(String),
}

impl fmt::Display for BodyDecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge { limit_bytes } => {
                write!(f, "request body exceeds {limit_bytes} byte limit")
            }
            Self::InvalidGzip(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for BodyDecodeError {}

pub trait GzipChunkSink {
    fn push_chunk(&mut self, buf: &[u8]) -> Result<(), BodyDecodeError>;
}

impl<F: FnMut(&[u8]) -> Result<(), BodyDecodeError>> GzipChunkSink for F {
    fn push_chunk(&mut self, buf: &[u8]) -> Result<(), BodyDecodeError> {
        (self)(buf)
    }
}

struct BoundedSinkWriter<S> {
    max_bytes: usize,
    written: usize,
    overflowed: bool,
    sink: S,
}

impl<S: GzipChunkSink> Write for BoundedSinkWriter<S> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let next = self.written.saturating_add(buf.len());
        if next > self.max_bytes {
            self.overflowed = true;
            return Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "decompressed output exceeded byte cap",
            ));
        }
        self.sink.push_chunk(buf).map_err(|e| match e {
            BodyDecodeError::TooLarge { .. } => {
                self.overflowed = true;
                io::Error::new(io::ErrorKind::WriteZero, "output limit exceeded")
            }
            BodyDecodeError::InvalidGzip(msg) => io::Error::new(io::ErrorKind::InvalidData, msg),
        })?;
        self.written = next;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Streaming gzip decoder enforcing `max_raw_bytes` strictly byte-by-byte (`413` at
/// `max_raw_bytes + 1 B` on gzip bombs without buffering the remaining decompressed stream).
pub struct StreamingGzipDecoder<S: GzipChunkSink> {
    decoder: MultiGzDecoder<BoundedSinkWriter<S>>,
    max_bytes: usize,
}

impl<S: GzipChunkSink> StreamingGzipDecoder<S> {
    fn with_sink(max_bytes: usize, sink: S) -> Self {
        Self {
            decoder: MultiGzDecoder::new(BoundedSinkWriter {
                max_bytes,
                written: 0,
                overflowed: false,
                sink,
            }),
            max_bytes,
        }
    }

    pub fn written_bytes(&self) -> usize {
        self.decoder.get_ref().written
    }

    pub fn feed(&mut self, compressed_chunk: &[u8]) -> Result<(), BodyDecodeError> {
        if compressed_chunk.is_empty() {
            return Ok(());
        }
        if let Err(err) = self.decoder.write_all(compressed_chunk) {
            if self.decoder.get_ref().overflowed {
                return Err(BodyDecodeError::TooLarge {
                    limit_bytes: self.max_bytes,
                });
            }
            return Err(BodyDecodeError::InvalidGzip(format!(
                "invalid gzip body: {err}"
            )));
        }
        Ok(())
    }

    pub fn finish(self) -> Result<(usize, S), BodyDecodeError> {
        let max_bytes = self.max_bytes;
        match self.decoder.finish() {
            Ok(writer) => Ok((writer.written, writer.sink)),
            Err(err) => {
                if err.kind() == io::ErrorKind::WriteZero {
                    Err(BodyDecodeError::TooLarge {
                        limit_bytes: max_bytes,
                    })
                } else {
                    Err(BodyDecodeError::InvalidGzip(format!(
                        "invalid gzip body: {err}"
                    )))
                }
            }
        }
    }
}

impl<F: FnMut(&[u8]) -> Result<(), BodyDecodeError>> StreamingGzipDecoder<F> {
    pub fn new(max_bytes: usize, on_chunk: F) -> Self {
        Self::with_sink(max_bytes, on_chunk)
    }
}

struct ChunkQueueReader {
    chunks: VecDeque<Vec<u8>>,
    front_pos: usize,
    eof: bool,
}

impl ChunkQueueReader {
    fn new() -> Self {
        Self {
            chunks: VecDeque::new(),
            front_pos: 0,
            eof: false,
        }
    }

    fn push(&mut self, chunk: &[u8]) {
        if !chunk.is_empty() {
            self.chunks.push_back(chunk.to_vec());
        }
    }

    fn mark_eof(&mut self) {
        self.eof = true;
    }

    fn trim_front(&mut self) {
        while let Some(front) = self.chunks.front() {
            if self.front_pos >= front.len() {
                self.chunks.pop_front();
                self.front_pos = 0;
            } else {
                break;
            }
        }
    }
}

impl BufRead for ChunkQueueReader {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        self.trim_front();
        if let Some(front) = self.chunks.front() {
            Ok(&front[self.front_pos..])
        } else if self.eof {
            Ok(&[])
        } else {
            Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "awaiting next gzip input chunk",
            ))
        }
    }

    fn consume(&mut self, amt: usize) {
        self.front_pos = self.front_pos.saturating_add(amt);
        self.trim_front();
    }
}

impl Read for ChunkQueueReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let avail = self.fill_buf()?;
        if avail.is_empty() {
            return Ok(0);
        }
        let n = avail.len().min(buf.len());
        buf[..n].copy_from_slice(&avail[..n]);
        self.consume(n);
        Ok(n)
    }
}

/// Pull-based bounded-output streaming gzip decoder (`RFC-009` §6.1 `4A.1`).
///
/// Backed by `flate2::bufread::MultiGzDecoder` over a custom `BufRead` chunk queue that returns
/// `io::ErrorKind::WouldBlock` when drained before [`Self::mark_eof`]. Drains at most
/// `GZIP_PULL_SLICE_BYTES` (`64 KiB`) decompressed bytes per [`Self::pull_next`] call so even a
/// highly compressible `32 MiB` gzip payload (`~33 KiB` compressed) streams in flat `~6 MiB` RAM
/// instead of synchronously exploding to `37–53 MiB`.
pub struct ChunkedGzipDecoder {
    decoder: BufReadMultiGzDecoder<ChunkQueueReader>,
    max_bytes: usize,
    written: usize,
    scratch: Vec<u8>,
    saw_input: bool,
    eof_marked: bool,
    finished: bool,
}

impl ChunkedGzipDecoder {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            decoder: BufReadMultiGzDecoder::new(ChunkQueueReader::new()),
            max_bytes,
            written: 0,
            scratch: vec![0u8; GZIP_PULL_SLICE_BYTES],
            saw_input: false,
            eof_marked: false,
            finished: false,
        }
    }

    pub fn written_bytes(&self) -> usize {
        self.written
    }

    pub fn push_input(&mut self, compressed_chunk: &[u8]) {
        if !compressed_chunk.is_empty() {
            self.saw_input = true;
            self.decoder.get_mut().push(compressed_chunk);
        }
    }

    pub fn mark_eof(&mut self) {
        self.eof_marked = true;
        self.decoder.get_mut().mark_eof();
    }

    /// Pulls the next bounded (`<= 64 KiB`) decompressed slice, enforcing `max_bytes` strictly
    /// byte-by-byte (`413` at `max_bytes + 1 B`). Returns `Ok(None)` when all queued input has
    /// been drained (before `mark_eof`) or when the gzip stream has reached validated EOF.
    pub fn pull_next(&mut self) -> Result<Option<&[u8]>, BodyDecodeError> {
        if self.finished {
            return Ok(None);
        }
        loop {
            match self.decoder.read(&mut self.scratch) {
                Ok(0) => {
                    if !self.eof_marked {
                        // A member ended cleanly while awaiting more input (multi-member or EOF).
                        return Ok(None);
                    }
                    // Reject empty non-gzip stream when EOF is reached without any header.
                    if !self.saw_input {
                        return Err(BodyDecodeError::InvalidGzip(
                            "invalid gzip body: empty stream".to_owned(),
                        ));
                    }
                    // Ensure no unconsumed trailing bytes remain in the queue.
                    let rem = self.decoder.get_mut();
                    rem.trim_front();
                    if !rem.chunks.is_empty() {
                        return Err(BodyDecodeError::InvalidGzip(
                            "invalid gzip body: trailing garbage after gzip stream".to_owned(),
                        ));
                    }
                    self.finished = true;
                    return Ok(None);
                }
                Ok(n) => {
                    let next = self.written.saturating_add(n);
                    if next > self.max_bytes {
                        return Err(BodyDecodeError::TooLarge {
                            limit_bytes: self.max_bytes,
                        });
                    }
                    self.written = next;
                    return Ok(Some(&self.scratch[..n]));
                }
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    if self.eof_marked {
                        return Err(BodyDecodeError::InvalidGzip(format!(
                            "invalid gzip body: unexpected EOF: {err}"
                        )));
                    }
                    return Ok(None);
                }
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) => {
                    return Err(BodyDecodeError::InvalidGzip(format!(
                        "invalid gzip body: {err}"
                    )));
                }
            }
        }
    }

    /// Convenience helper feeding `compressed_chunk` and invoking `on_slice` for each bounded
    /// `<= 64 KiB` decompressed slice without buffering the whole chunk's output.
    pub fn drain_chunk(
        &mut self,
        compressed_chunk: &[u8],
        mut on_slice: impl FnMut(&[u8]) -> Result<(), BodyDecodeError>,
    ) -> Result<(), BodyDecodeError> {
        self.push_input(compressed_chunk);
        while let Some(slice) = self.pull_next()? {
            on_slice(slice)?;
        }
        Ok(())
    }

    /// Marks EOF and drains any final `<= 64 KiB` decompressed slices, validating CRC32/ISIZE.
    pub fn finish_drain(
        mut self,
        mut on_slice: impl FnMut(&[u8]) -> Result<(), BodyDecodeError>,
    ) -> Result<usize, BodyDecodeError> {
        self.mark_eof();
        while let Some(slice) = self.pull_next()? {
            on_slice(slice)?;
        }
        Ok(self.written)
    }
}

/// Decodes gzip `bytes` in bounded `<= 64 KiB` pull slices enforcing `max_bytes` strictly byte-by-byte.
pub fn decode_gzip_body(bytes: &[u8], max_bytes: usize) -> Result<Vec<u8>, BodyDecodeError> {
    let mut out = Vec::with_capacity(bytes.len().min(max_bytes));
    let mut dec = ChunkedGzipDecoder::new(max_bytes);
    for part in bytes.chunks(256 * 1024) {
        dec.drain_chunk(part, |slice| {
            out.extend_from_slice(slice);
            Ok(())
        })?;
    }
    let _ = dec.finish_drain(|slice| {
        out.extend_from_slice(slice);
        Ok(())
    })?;
    Ok(out)
}

struct SemaphoreState {
    available: usize,
    next_waiter_id: u64,
    waiters: VecDeque<(u64, Waker)>,
}

/// Pure-Rust, `wasm32`-clean, cancel-safe async semaphore (`Send + Sync`).
/// Kept specifically for Cloudflare's 6-concurrent-outbound-connection `r2_fetch` cap
/// and `PikaDO`'s `max_concurrent_commits = 1` gate (`RFC-007` §3.1, §3.3).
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

/// Unified per-isolate memory & connection caps (`RFC-007` §3.3):
/// - `mem_pool`: single weighted FIFO byte reservoir (`16 MiB` `PikaDO`, `80 MiB` `EdgeWorker` / `QueueWorker`)
/// - `r2_fetch`: `Semaphore(6)` preserving Cloudflare Workers' 6-concurrent-outbound-connection cap
/// - `commit_batch`: `Semaphore(1)` preserving `PikaDO`'s `max_concurrent_commits = 1` invariant
#[derive(Clone)]
pub struct IsolateCaps {
    pub role: IsolateRole,
    pub mem_pool: IsolateMemoryPool,
    pub r2_fetch: Semaphore,
    pub commit_batch: Semaphore,
}

impl IsolateCaps {
    pub fn for_role(role: IsolateRole) -> Self {
        Self {
            role,
            mem_pool: IsolateMemoryPool::for_role(role),
            r2_fetch: Semaphore::new(R2_FETCH_CONCURRENCY),
            commit_batch: Semaphore::new(1),
        }
    }

    pub fn with_capacity(role: IsolateRole, capacity_bytes: usize) -> Self {
        Self {
            role,
            mem_pool: IsolateMemoryPool::new(capacity_bytes),
            r2_fetch: Semaphore::new(R2_FETCH_CONCURRENCY),
            commit_batch: Semaphore::new(1),
        }
    }

    pub fn try_acquire(&self, op: MemOpClass) -> pika_core::CoreResult<MemPermit> {
        self.mem_pool.try_acquire_class(op)
    }

    pub async fn acquire_with_timeout<T: Future + MaybeSend>(
        &self,
        op: MemOpClass,
        timeout_fut: T,
    ) -> pika_core::CoreResult<MemPermit> {
        self.mem_pool.acquire_class_with_timeout(op, timeout_fut).await
    }
}

impl Default for IsolateCaps {
    fn default() -> Self {
        Self::for_role(IsolateRole::EdgeWorker)
    }
}

/// Pre-serialized, immutable Model Catalog snapshot ready for sub-millisecond serving without
/// blocking on upstream network I/O.
#[derive(Clone, Debug)]
pub struct ModelCatalogSnapshot {
    pub catalog: ModelCatalogResponse,
    /// Canonical JSON bytes of `catalog`.
    pub json_bytes: Arc<Vec<u8>>,
    /// Strong quoted SHA-256 ETag (`"<64 hex>"`) of `json_bytes`.
    pub etag: Arc<str>,
}

impl ModelCatalogSnapshot {
    pub fn from_catalog(catalog: ModelCatalogResponse) -> Self {
        let (bytes, etag) = canonical_json_and_etag(&catalog);
        Self {
            catalog,
            json_bytes: Arc::new(bytes),
            etag: Arc::from(etag),
        }
    }

    pub fn bundled() -> Self {
        Self::from_catalog(default_model_catalog())
    }
}

/// Platform-neutral provider returning the latest cached Model Catalog snapshot without blocking
/// on upstream network I/O (`wasm32`-clean).
pub trait ModelCatalogProvider: Send + Sync {
    fn snapshot(&self) -> ModelCatalogSnapshot;
}

/// Default provider serving the embedded Dec 2026 Artificial Analysis Index v5.0.2 + `models.dev`
/// fallback snapshot (computed once via `OnceLock`).
#[derive(Clone, Copy, Debug, Default)]
pub struct BundledModelCatalogProvider;

impl ModelCatalogProvider for BundledModelCatalogProvider {
    fn snapshot(&self) -> ModelCatalogSnapshot {
        static BUNDLED: OnceLock<ModelCatalogSnapshot> = OnceLock::new();
        BUNDLED.get_or_init(ModelCatalogSnapshot::bundled).clone()
    }
}

#[cfg(test)]
mod tests {
    use flate2::Compression;
    use flate2::write::GzEncoder;

    use super::*;

    #[test]
    fn streaming_gzip_bomb_stops_at_limit_plus_one() {
        // 80 MiB of zeros compresses to ~80 KiB (~1000x gzip bomb!)
        let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
        let zeros = vec![b'A'; 1024 * 1024];
        for _ in 0..80 {
            enc.write_all(&zeros).unwrap();
        }
        let gz = enc.finish().unwrap();
        assert!(gz.len() < 512 * 1024);

        let err = decode_gzip_body(&gz, MAX_BATCH_RAW_BYTES).unwrap_err();
        assert_eq!(
            err,
            BodyDecodeError::TooLarge {
                limit_bytes: MAX_BATCH_RAW_BYTES
            }
        );

        // Exact 8 MiB succeeds
        let mut enc_ok = GzEncoder::new(Vec::new(), Compression::fast());
        for _ in 0..8 {
            enc_ok.write_all(&zeros).unwrap();
        }
        let gz_ok = enc_ok.finish().unwrap();
        let decoded = decode_gzip_body(&gz_ok, MAX_BATCH_RAW_BYTES).unwrap();
        assert_eq!(decoded.len(), MAX_BATCH_RAW_BYTES);

        // 8 MiB + 1 byte fails
        let mut enc_plus_one = GzEncoder::new(Vec::new(), Compression::fast());
        for _ in 0..8 {
            enc_plus_one.write_all(&zeros).unwrap();
        }
        enc_plus_one.write_all(b"B").unwrap();
        let gz_plus_one = enc_plus_one.finish().unwrap();
        let err = decode_gzip_body(&gz_plus_one, MAX_BATCH_RAW_BYTES).unwrap_err();
        assert_eq!(
            err,
            BodyDecodeError::TooLarge {
                limit_bytes: MAX_BATCH_RAW_BYTES
            }
        );
    }

    #[test]
    fn isolate_caps_preserves_r2_fetch_6() {
        let caps = IsolateCaps::for_role(IsolateRole::EdgeWorker);
        assert_eq!(caps.mem_pool.capacity_bytes(), 80 * 1024 * 1024);
        assert_eq!(caps.r2_fetch.max_permits(), 6);
        assert_eq!(caps.commit_batch.max_permits(), 1);
    }
}
