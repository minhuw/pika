//! Reusable `5 MiB` slab pool and streaming [`BufferedObjectWriter`] (`RFC-007` §3.2.1).
//!
//! Writes `< 5 MiB` finish via a single [`Objects::put`]. Writes crossing `5 MiB`
//! (`5_242_880 B`) initiate a streaming multipart upload, await the caller's async
//! [`UploadIdSink`] with `(key, upload_id)` before uploading part 1 (aborting the upload if the
//! sink fails), and flush uniform `5 MiB` parts sequentially while reusing the exact same
//! `5 MiB` slab buffer.

use std::ops::{Deref, DerefMut};
use std::sync::{Arc, Mutex, OnceLock};

use crate::io::{MIN_MULTIPART_PART_BYTES, MultipartUploadedPart, NoopUploadIdSink, Objects, UploadIdSink};
use crate::{StoreError, StoreResult};

pub const OBJECT_SLAB_BYTES: usize = MIN_MULTIPART_PART_BYTES;
#[cfg(target_arch = "wasm32")]
pub const DEFAULT_MAX_CACHED_SLABS: usize = 2;
#[cfg(not(target_arch = "wasm32"))]
pub const DEFAULT_MAX_CACHED_SLABS: usize = 4;

/// Per-isolate reusable `5 MiB` slab pool to prevent `wasm32` `dlmalloc` fragmentation.
#[derive(Clone)]
pub struct SlabPool {
    inner: Arc<Mutex<Vec<Vec<u8>>>>,
    max_cached: usize,
}

impl SlabPool {
    pub fn new(max_cached: usize) -> Self {
        Self {
            inner: Arc::new(Mutex::new(Vec::with_capacity(max_cached))),
            max_cached,
        }
    }

    pub fn global() -> &'static Self {
        static GLOBAL: OnceLock<SlabPool> = OnceLock::new();
        GLOBAL.get_or_init(|| SlabPool::new(DEFAULT_MAX_CACHED_SLABS))
    }

    pub fn acquire(&self) -> PooledSlab {
        let mut buf = self
            .inner
            .lock()
            .expect("slab pool mutex poisoned")
            .pop()
            .unwrap_or_else(|| Vec::with_capacity(OBJECT_SLAB_BYTES));
        buf.clear();
        if buf.capacity() < OBJECT_SLAB_BYTES {
            buf.reserve_exact(OBJECT_SLAB_BYTES - buf.capacity());
        }
        PooledSlab {
            pool: self.clone(),
            buf: Some(buf),
        }
    }

    pub fn cached_count(&self) -> usize {
        self.inner.lock().expect("slab pool mutex poisoned").len()
    }

    pub fn clear(&self) {
        self.inner.lock().expect("slab pool mutex poisoned").clear();
    }
}

/// Borrowed `5 MiB` slab returned to its [`SlabPool`] on drop.
pub struct PooledSlab {
    pool: SlabPool,
    buf: Option<Vec<u8>>,
}

impl PooledSlab {
    #[inline]
    pub fn as_slice(&self) -> &[u8] {
        self.buf.as_deref().unwrap_or(&[])
    }
}

impl Deref for PooledSlab {
    type Target = Vec<u8>;

    fn deref(&self) -> &Self::Target {
        self.buf.as_ref().expect("slab buffer present")
    }
}

impl DerefMut for PooledSlab {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.buf.as_mut().expect("slab buffer present")
    }
}

impl Drop for PooledSlab {
    fn drop(&mut self) {
        if let Some(mut buf) = self.buf.take() {
            buf.clear();
            let mut guard = self.pool.inner.lock().expect("slab pool mutex poisoned");
            if guard.len() < self.pool.max_cached && buf.capacity() >= OBJECT_SLAB_BYTES {
                guard.push(buf);
            }
        }
    }
}

/// Streaming object writer backed by a single reusable `5 MiB` slab.
pub struct BufferedObjectWriter {
    key: String,
    slab: Option<PooledSlab>,
    upload_id: Option<String>,
    parts: Vec<MultipartUploadedPart>,
    total_written: u64,
    finished: bool,
}

impl BufferedObjectWriter {
    pub fn new(key: impl Into<String>, pool: &SlabPool) -> Self {
        Self {
            key: key.into(),
            slab: Some(pool.acquire()),
            upload_id: None,
            parts: Vec::new(),
            total_written: 0,
            finished: false,
        }
    }

    pub fn with_global_pool(key: impl Into<String>) -> Self {
        Self::new(key, SlabPool::global())
    }

    #[inline]
    pub fn key(&self) -> &str {
        &self.key
    }

    #[inline]
    pub fn bytes_written(&self) -> u64 {
        self.total_written
    }

    #[inline]
    pub fn upload_id(&self) -> Option<&str> {
        self.upload_id.as_deref()
    }

    #[inline]
    pub fn is_multipart(&self) -> bool {
        self.upload_id.is_some()
    }

    async fn upload_slab_part<O: Objects>(&mut self, objs: &O, upload_id: &str) -> StoreResult<()> {
        let part_number = u16::try_from(self.parts.len() + 1).map_err(|_| {
            StoreError::PayloadTooLarge("multipart upload exceeded u16 part count".to_owned())
        })?;
        let slab = self.slab.as_mut().expect("slab present");
        let receipt = objs
            .upload_multipart_part(&self.key, upload_id, part_number, slab.as_slice())
            .await?;
        self.parts.push(receipt);
        slab.clear();
        Ok(())
    }

    async fn flush_slab_part<O, E, S>(&mut self, objs: &O, sink: &S) -> Result<(), E>
    where
        O: Objects,
        E: From<StoreError>,
        S: UploadIdSink<E>,
    {
        if self.slab.as_ref().is_none_or(|s| s.is_empty()) {
            return Ok(());
        }
        if self.upload_id.is_none() {
            let uid = objs
                .create_multipart(&self.key)
                .await
                .map_err(|e| E::from(StoreError::from(e)))?;
            if let Err(err) = sink.on_upload_id(&self.key, &uid).await {
                let _ = objs.abort_multipart(&self.key, &uid).await;
                return Err(err);
            }
            self.upload_id = Some(uid);
        }
        let upload_id = self.upload_id.clone().expect("upload_id initialized");
        self.upload_slab_part(objs, &upload_id).await.map_err(E::from)
    }

    /// Appends `data` to the stream, flushing uniform `5 MiB` multipart parts whenever the slab
    /// reaches `OBJECT_SLAB_BYTES` (`5,242,880 B`). The first flush awaits
    /// `sink.on_upload_id(key, upload_id)` before uploading part bytes.
    pub async fn write<O, E, S>(&mut self, objs: &O, mut data: &[u8], sink: &S) -> Result<(), E>
    where
        O: Objects,
        E: From<StoreError>,
        S: UploadIdSink<E>,
    {
        if self.finished {
            return Err(E::from(StoreError::InvalidInput(
                "BufferedObjectWriter already finished".to_owned(),
            )));
        }
        while !data.is_empty() {
            let slab = self.slab.as_mut().expect("slab present before finish");
            let avail = OBJECT_SLAB_BYTES.saturating_sub(slab.len());
            let take = avail.min(data.len());
            slab.extend_from_slice(&data[..take]);
            self.total_written = u64::try_from(take)
                .ok()
                .and_then(|t| self.total_written.checked_add(t))
                .ok_or_else(|| E::from(StoreError::PayloadTooLarge("object write offset overflow".to_owned())))?;
            data = &data[take..];

            if slab.len() == OBJECT_SLAB_BYTES {
                self.flush_slab_part(objs, sink).await?;
            }
        }
        Ok(())
    }

    /// Convenience write helper when no [`UploadIdSink`] is needed (e.g. unit tests).
    pub async fn write_all<O: Objects>(&mut self, objs: &O, data: &[u8]) -> StoreResult<()> {
        self.write(objs, data, &NoopUploadIdSink).await
    }

    /// Completes the upload (single `put` if `< 5 MiB`, else trailing part + `complete_multipart`),
    /// returns the `5 MiB` slab to the pool, and returns total bytes written.
    pub async fn finish<O: Objects>(mut self, objs: &O) -> StoreResult<u64> {
        if self.finished {
            return Ok(self.total_written);
        }
        self.finished = true;

        if let Some(upload_id) = self.upload_id.take() {
            if self.slab.as_ref().is_some_and(|s| !s.is_empty()) {
                self.upload_slab_part(objs, &upload_id).await?;
            }
            // Return slab to pool BEFORE completing the upload.
            self.slab.take();
            objs.complete_multipart(&self.key, &upload_id, &self.parts)
                .await?;
            Ok(self.total_written)
        } else {
            let body = self
                .slab
                .as_ref()
                .map(|s| s.as_slice().to_vec())
                .unwrap_or_default();
            // Return slab to pool BEFORE awaiting put.
            self.slab.take();
            objs.put(&self.key, body).await?;
            Ok(self.total_written)
        }
    }

    /// Aborts any in-flight multipart upload and returns the slab to the pool.
    pub async fn abort<O: Objects>(mut self, objs: &O) -> StoreResult<()> {
        self.finished = true;
        self.slab.take();
        if let Some(upload_id) = self.upload_id.take() {
            objs.abort_multipart(&self.key, &upload_id).await?;
        }
        Ok(())
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::test_support::MemoryObjects;

    struct RecordingSink(Mutex<Vec<(String, String)>>);

    impl UploadIdSink<StoreError> for RecordingSink {
        async fn on_upload_id(&self, key: &str, upload_id: &str) -> StoreResult<()> {
            self.0.lock().unwrap().push((key.to_owned(), upload_id.to_owned()));
            Ok(())
        }
    }

    #[tokio::test]
    async fn buffered_writer_uses_single_put_below_5mib_and_reuses_slab() {
        let pool = SlabPool::new(2);
        let objs = MemoryObjects::default();
        let sink = RecordingSink(Mutex::new(Vec::new()));

        let mut writer = BufferedObjectWriter::new("small", &pool);
        writer.write(&objs, b"hello ", &sink).await.unwrap();
        writer.write(&objs, b"world", &sink).await.unwrap();
        assert!(sink.0.lock().unwrap().is_empty());
        let n = writer.finish(&objs).await.unwrap();
        assert_eq!(n, 11);
        assert_eq!(pool.cached_count(), 1);
        assert_eq!(objs.get_all("small").await.unwrap(), b"hello world");
    }

    #[tokio::test]
    async fn buffered_writer_streams_5mib_multipart_and_awaits_upload_id_sink() {
        let pool = SlabPool::new(2);
        let objs = MemoryObjects::default();
        let sink = RecordingSink(Mutex::new(Vec::new()));

        let mut writer = BufferedObjectWriter::new("big", &pool);
        let chunk = vec![0xABu8; 1024 * 1024]; // 1 MiB chunks
        for _ in 0..11 {
            writer.write(&objs, &chunk, &sink).await.unwrap();
        }
        writer.write(&objs, b"tail", &sink).await.unwrap();

        let recorded = sink.0.lock().unwrap().clone();
        assert_eq!(recorded.len(), 1, "upload_id sink fires once");
        assert_eq!(recorded[0].0, "big", "sink receives the writer's key");
        assert_eq!(Some(recorded[0].1.as_str()), writer.upload_id());
        assert!(writer.is_multipart());
        let written = writer.finish(&objs).await.unwrap();
        assert_eq!(written, (11 * 1024 * 1024 + 4) as u64);
        assert_eq!(pool.cached_count(), 1);

        let stored = objs.get_all("big").await.unwrap();
        assert_eq!(stored.len(), 11 * 1024 * 1024 + 4);
        assert_eq!(&stored[..10], &[0xABu8; 10]);
        assert_eq!(&stored[stored.len() - 4..], b"tail");
    }

    #[tokio::test]
    async fn buffered_writer_exact_5mib_completes_as_single_part_multipart() {
        let pool = SlabPool::new(2);
        let objs = MemoryObjects::default();
        let sink = RecordingSink(Mutex::new(Vec::new()));
        let mut writer = BufferedObjectWriter::new("exact5", &pool);
        let data = vec![0x42u8; OBJECT_SLAB_BYTES];
        writer.write(&objs, &data, &sink).await.unwrap();
        assert_eq!(sink.0.lock().unwrap().len(), 1);
        let n = writer.finish(&objs).await.unwrap();
        assert_eq!(n, OBJECT_SLAB_BYTES as u64);
        assert_eq!(objs.head_size("exact5").await.unwrap(), OBJECT_SLAB_BYTES as u64);
    }

    #[tokio::test]
    async fn buffered_writer_aborts_multipart_when_sink_fails_before_any_part() {
        #[derive(Debug)]
        enum CallerErr {
            Store,
            IntentDown,
        }
        impl From<StoreError> for CallerErr {
            fn from(_: StoreError) -> Self {
                Self::Store
            }
        }
        let pool = SlabPool::new(2);
        let objs = MemoryObjects::default();
        let failing = |_k: &str, _u: &str| -> Result<(), CallerErr> { Err(CallerErr::IntentDown) };
        let mut writer = BufferedObjectWriter::new("big", &pool);
        let data = vec![1u8; OBJECT_SLAB_BYTES];
        let err = writer.write(&objs, &data, &failing).await.unwrap_err();
        assert!(matches!(err, CallerErr::IntentDown), "caller's error type propagates");
        assert_eq!(objs.aborted.lock().unwrap().len(), 1);
        assert!(objs.multiparts.lock().unwrap().is_empty(), "no part uploaded before registration");
    }
}
