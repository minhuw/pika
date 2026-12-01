//! Reusable `5 MiB` slab pool and streaming [`BufferedObjectWriter`] (`RFC-007` §3.2.1).
//!
//! Writes `< 5 MiB` finish via a single [`Objects::put`]. Writes crossing `5 MiB`
//! (`5_242_880 B`) initiate a streaming multipart upload, invoke the caller's `object_intents`
//! callback with `upload_id` before uploading part 1, and flush uniform `5 MiB` parts
//! sequentially while reusing the exact same `5 MiB` slab buffer.

use std::ops::{Deref, DerefMut};
use std::sync::{Arc, Mutex, OnceLock};

use crate::traits::{MIN_MULTIPART_PART_BYTES, MultipartUploadedPart, Objects};
use crate::{CoreError, CoreResult};

pub const OBJECT_SLAB_BYTES: usize = MIN_MULTIPART_PART_BYTES;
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

    async fn flush_slab_part<O, F>(&mut self, objs: &O, on_upload_id: &mut F) -> CoreResult<()>
    where
        O: Objects,
        F: FnMut(&str) -> CoreResult<()>,
    {
        let slab_len = self.slab.as_ref().map_or(0, |s| s.len());
        if slab_len == 0 {
            return Ok(());
        }
        if self.upload_id.is_none() {
            let uid = objs.create_multipart(&self.key).await?;
            if let Err(err) = on_upload_id(&uid) {
                let _ = objs.abort_multipart(&self.key, &uid).await;
                return Err(err);
            }
            self.upload_id = Some(uid);
        }
        let part_number = u16::try_from(self.parts.len() + 1).map_err(|_| {
            CoreError::PayloadTooLarge("multipart upload exceeded u16 part count".to_owned())
        })?;
        let upload_id = self.upload_id.as_deref().expect("upload_id initialized");
        let slab = self.slab.as_mut().expect("slab present");
        let receipt = objs
            .upload_multipart_part(&self.key, upload_id, part_number, slab.as_slice())
            .await?;
        self.parts.push(receipt);
        slab.clear();
        Ok(())
    }

    /// Appends `data` to the stream, flushing uniform `5 MiB` multipart parts whenever the slab
    /// reaches `OBJECT_SLAB_BYTES` (`5,242,880 B`).
    pub async fn write<O, F>(
        &mut self,
        objs: &O,
        mut data: &[u8],
        on_upload_id: &mut F,
    ) -> CoreResult<()>
    where
        O: Objects,
        F: FnMut(&str) -> CoreResult<()>,
    {
        if self.finished {
            return Err(CoreError::BadRequest(
                "BufferedObjectWriter already finished".to_owned(),
            ));
        }
        while !data.is_empty() {
            let slab = self.slab.as_mut().expect("slab present before finish");
            let avail = OBJECT_SLAB_BYTES.saturating_sub(slab.len());
            let take = avail.min(data.len());
            slab.extend_from_slice(&data[..take]);
            self.total_written = self
                .total_written
                .checked_add(u64::try_from(take)?)
                .ok_or_else(|| CoreError::PayloadTooLarge("object write offset overflow".to_owned()))?;
            data = &data[take..];

            if slab.len() == OBJECT_SLAB_BYTES {
                self.flush_slab_part(objs, on_upload_id).await?;
            }
        }
        Ok(())
    }

    /// Convenience write helper when no `object_intents` callback is needed (e.g. unit tests).
    pub async fn write_all<O: Objects>(&mut self, objs: &O, data: &[u8]) -> CoreResult<()> {
        let mut noop = |_uid: &str| Ok(());
        self.write(objs, data, &mut noop).await
    }

    /// Completes the upload (single `put` if `< 5 MiB`, else trailing part + `complete_multipart`),
    /// returns the `5 MiB` slab to the pool, and returns total bytes written.
    pub async fn finish<O: Objects>(mut self, objs: &O) -> CoreResult<u64> {
        if self.finished {
            return Ok(self.total_written);
        }
        self.finished = true;

        if let Some(upload_id) = self.upload_id.take() {
            if self.slab.as_ref().is_some_and(|s| !s.is_empty()) {
                let part_number = u16::try_from(self.parts.len() + 1).map_err(|_| {
                    CoreError::PayloadTooLarge("multipart upload exceeded u16 part count".to_owned())
                })?;
                let slab = self.slab.as_mut().expect("slab present");
                let receipt = objs
                    .upload_multipart_part(&self.key, &upload_id, part_number, slab.as_slice())
                    .await?;
                self.parts.push(receipt);
                slab.clear();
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
    pub async fn abort<O: Objects>(mut self, objs: &O) -> CoreResult<()> {
        self.finished = true;
        self.slab.take();
        if let Some(upload_id) = self.upload_id.take() {
            objs.abort_multipart(&self.key, &upload_id).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::traits::test_support::MemoryObjects;

    #[tokio::test]
    async fn buffered_writer_uses_single_put_below_5mib_and_reuses_slab() {
        let pool = SlabPool::new(2);
        let objs = MemoryObjects::default();
        let mut saw_upload_id = false;

        let mut writer = BufferedObjectWriter::new("u/default/small", &pool);
        writer
            .write(&objs, b"hello ", &mut |_uid| {
                saw_upload_id = true;
                Ok(())
            })
            .await
            .unwrap();
        writer
            .write(&objs, b"world", &mut |_uid| {
                saw_upload_id = true;
                Ok(())
            })
            .await
            .unwrap();
        assert!(!saw_upload_id);
        let n = writer.finish(&objs).await.unwrap();
        assert_eq!(n, 11);
        assert_eq!(pool.cached_count(), 1);
        assert_eq!(objs.get_all("u/default/small").await.unwrap(), b"hello world");
    }

    #[tokio::test]
    async fn buffered_writer_streams_5mib_multipart_and_invokes_intent_callback() {
        let pool = SlabPool::new(2);
        let objs = MemoryObjects::default();
        let mut recorded_uids = Vec::new();

        let mut writer = BufferedObjectWriter::new("u/default/big", &pool);
        let chunk = vec![0xABu8; 1024 * 1024]; // 1 MiB chunks
        for _ in 0..11 {
            writer
                .write(&objs, &chunk, &mut |uid| {
                    recorded_uids.push(uid.to_owned());
                    Ok(())
                })
                .await
                .unwrap();
        }
        writer
            .write(&objs, b"tail", &mut |uid| {
                recorded_uids.push(uid.to_owned());
                Ok(())
            })
            .await
            .unwrap();

        assert_eq!(recorded_uids.len(), 1, "upload_id callback fires once");
        assert!(writer.is_multipart());
        let written = writer.finish(&objs).await.unwrap();
        assert_eq!(written, (11 * 1024 * 1024 + 4) as u64);
        assert_eq!(pool.cached_count(), 1);

        let stored = objs.get_all("u/default/big").await.unwrap();
        assert_eq!(stored.len(), 11 * 1024 * 1024 + 4);
        assert_eq!(&stored[..10], &[0xABu8; 10]);
        assert_eq!(&stored[stored.len() - 4..], b"tail");
    }

    #[tokio::test]
    async fn buffered_writer_exact_5mib_completes_as_single_part_multipart() {
        let pool = SlabPool::new(2);
        let objs = MemoryObjects::default();
        let mut uids = Vec::new();
        let mut writer = BufferedObjectWriter::new("u/default/exact5", &pool);
        let data = vec![0x42u8; OBJECT_SLAB_BYTES];
        writer
            .write(&objs, &data, &mut |uid| {
                uids.push(uid.to_owned());
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(uids.len(), 1);
        let n = writer.finish(&objs).await.unwrap();
        assert_eq!(n, OBJECT_SLAB_BYTES as u64);
        assert_eq!(objs.head_size("u/default/exact5").await.unwrap(), OBJECT_SLAB_BYTES as u64);
    }
}
