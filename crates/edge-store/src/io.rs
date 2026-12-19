//! Domain-blind object-storage, codec, clock, and id-generation seams (`RFC-009` §3.2).

use std::fmt;
use std::future::Future;

use anyhow::Result;
use serde::{Deserialize, Serialize};

use crate::StoreError;

/// Marker trait equal to `Send` on native targets and unconstrained on `wasm32`, allowing
/// native runtimes (Axum / Tokio) to await storage futures directly without a `LocalSet`
/// pool while keeping single-threaded Cloudflare Workers (`!Send` JS handles) clean.
#[cfg(not(target_arch = "wasm32"))]
pub trait MaybeSend: Send {}
#[cfg(not(target_arch = "wasm32"))]
impl<T: Send + ?Sized> MaybeSend for T {}

#[cfg(target_arch = "wasm32")]
pub trait MaybeSend {}
#[cfg(target_arch = "wasm32")]
impl<T: ?Sized> MaybeSend for T {}

/// Marker trait equal to `Sync` on native targets and unconstrained on `wasm32`.
#[cfg(not(target_arch = "wasm32"))]
pub trait MaybeSync: Sync {}
#[cfg(not(target_arch = "wasm32"))]
impl<T: Sync + ?Sized> MaybeSync for T {}

#[cfg(target_arch = "wasm32")]
pub trait MaybeSync {}
#[cfg(target_arch = "wasm32")]
impl<T: ?Sized> MaybeSync for T {}

pub const MIN_MULTIPART_PART_BYTES: usize = 5 * 1024 * 1024;
pub const MAX_DELETE_BATCH_KEYS: usize = 1_000;

#[derive(Debug)]
pub enum ObjectsError {
    NotFound(String),
    Conflict(String),
    InvalidInput(String),
    Transient(anyhow::Error),
}

pub type ObjResult<T> = std::result::Result<T, ObjectsError>;

impl fmt::Display for ObjectsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(msg) => write!(f, "object not found: {msg}"),
            Self::Conflict(msg) => write!(f, "object conflict: {msg}"),
            Self::InvalidInput(msg) => write!(f, "invalid object input: {msg}"),
            Self::Transient(err) => write!(f, "transient object error: {err:#}"),
        }
    }
}

impl std::error::Error for ObjectsError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Transient(err) => Some(err.root_cause()),
            _ => None,
        }
    }
}

impl From<anyhow::Error> for ObjectsError {
    fn from(err: anyhow::Error) -> Self {
        Self::Transient(err)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObjectListPage {
    pub keys: Vec<String>,
    pub next_cursor: Option<String>,
}

/// Receipt for a single uploaded multipart part (`RFC-007` §3.2.1).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MultipartUploadedPart {
    pub part_number: u16,
    pub etag: String,
    pub size: usize,
}

/// Validates Cloudflare R2 multipart upload invariant: non-empty parts, and all non-trailing parts have
/// identical byte size `>= MIN_MULTIPART_PART_BYTES` (5 MiB).
pub fn validate_multipart_part_sizes(sizes: &[usize]) -> ObjResult<()> {
    if sizes.is_empty() {
        return Err(ObjectsError::InvalidInput("multipart upload requires at least one part".to_owned()));
    }
    if sizes.len() == 1 {
        if sizes[0] == 0 {
            return Err(ObjectsError::InvalidInput("multipart part cannot be empty".to_owned()));
        }
        return Ok(());
    }
    let expected = sizes[0];
    if expected < MIN_MULTIPART_PART_BYTES {
        return Err(ObjectsError::InvalidInput(format!(
            "non-trailing multipart part size {expected} is below MIN_MULTIPART_PART_BYTES ({MIN_MULTIPART_PART_BYTES})"
        )));
    }
    for (idx, &size) in sizes[..sizes.len() - 1].iter().enumerate() {
        if size != expected {
            return Err(ObjectsError::InvalidInput(format!(
                "non-trailing multipart part {idx} size {size} != first part size {expected}"
            )));
        }
    }
    if *sizes.last().unwrap() == 0 {
        return Err(ObjectsError::InvalidInput("trailing multipart part cannot be empty".to_owned()));
    }
    Ok(())
}

pub trait Objects: MaybeSend + MaybeSync {
    fn head_size(&self, key: &str) -> impl Future<Output = ObjResult<u64>> + MaybeSend;

    fn put(&self, key: &str, data: Vec<u8>) -> impl Future<Output = ObjResult<()>> + MaybeSend;

    /// Initiates a streaming multipart upload (`RFC-007` §3.2.1) and returns its `upload_id`.
    fn create_multipart(&self, key: &str) -> impl Future<Output = ObjResult<String>> + MaybeSend;

    /// Uploads a single sequential part (`part_number` is 1-based; non-trailing parts must be
    /// uniform `>= MIN_MULTIPART_PART_BYTES`) from a borrowed slab slice without extra copies.
    fn upload_multipart_part(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> impl Future<Output = ObjResult<MultipartUploadedPart>> + MaybeSend;

    /// Completes a streaming multipart upload from the ordered uploaded part receipts.
    fn complete_multipart(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[MultipartUploadedPart],
    ) -> impl Future<Output = ObjResult<()>> + MaybeSend;

    fn abort_multipart(
        &self,
        key: &str,
        upload_id: &str,
    ) -> impl Future<Output = ObjResult<()>> + MaybeSend;

    fn get_range(
        &self,
        key: &str,
        start: u64,
        end_exclusive: u64,
    ) -> impl Future<Output = ObjResult<Vec<u8>>> + MaybeSend;

    /// Streams byte range `[start, end_exclusive)` incrementally in chunks, avoiding buffering the
    /// full range in memory. Default implementation falls back to [`Self::get_range`] for mocks.
    fn get_range_stream<F>(
        &self,
        key: &str,
        start: u64,
        end_exclusive: u64,
        on_chunk: &mut F,
    ) -> impl Future<Output = ObjResult<()>> + MaybeSend
    where
        F: FnMut(&[u8]) -> Result<()> + MaybeSend,
    {
        async move {
            let bytes = self.get_range(key, start, end_exclusive).await?;
            if !bytes.is_empty() {
                on_chunk(&bytes).map_err(ObjectsError::Transient)?;
            }
            Ok(())
        }
    }

    fn get_stream<F>(
        &self,
        key: &str,
        on_chunk: &mut F,
    ) -> impl Future<Output = ObjResult<()>> + MaybeSend
    where
        F: FnMut(&[u8]) -> Result<()> + MaybeSend;

    fn delete_batch(&self, keys: &[String]) -> impl Future<Output = ObjResult<()>> + MaybeSend;

    fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> impl Future<Output = ObjResult<ObjectListPage>> + MaybeSend;

    fn get_all(&self, key: &str) -> impl Future<Output = ObjResult<Vec<u8>>> + MaybeSend {
        async move {
            let mut out = Vec::new();
            self.get_stream(key, &mut |chunk| {
                out.extend_from_slice(chunk);
                Ok(())
            })
            .await?;
            Ok(out)
        }
    }
}

/// Asynchronous receiver of multipart `upload_id`s (`RFC-009` §3.2 seam 2).
///
/// Every streaming writer backed by [`crate::object_writer::BufferedObjectWriter`] (and
/// [`put_object_bytes`]) awaits `on_upload_id(key, upload_id)` right after `create_multipart` and
/// **before** uploading any part bytes, so callers can durably register the in-flight upload
/// (e.g. an object-intent row) first. If the sink fails, the writer aborts the multipart upload and
/// propagates the sink's error.
pub trait UploadIdSink<E>: MaybeSend + MaybeSync {
    fn on_upload_id(&self, key: &str, upload_id: &str) -> impl Future<Output = Result<(), E>> + MaybeSend;
}

/// [`UploadIdSink`] that records nothing (single-part writes, tests, or callers without intents).
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopUploadIdSink;

impl UploadIdSink<StoreError> for NoopUploadIdSink {
    fn on_upload_id(&self, _key: &str, _upload_id: &str) -> impl Future<Output = Result<(), StoreError>> + MaybeSend {
        std::future::ready(Ok(()))
    }
}

/// Synchronous closures `Fn(key, upload_id) -> Result<(), E>` are [`UploadIdSink`]s.
impl<E, F> UploadIdSink<E> for F
where
    E: MaybeSend,
    F: Fn(&str, &str) -> Result<(), E> + MaybeSend + MaybeSync,
{
    fn on_upload_id(&self, key: &str, upload_id: &str) -> impl Future<Output = Result<(), E>> + MaybeSend {
        std::future::ready(self(key, upload_id))
    }
}

pub async fn chunked_delete_batch(objs: &impl Objects, keys: &[String]) -> ObjResult<()> {
    for chunk in keys.chunks(MAX_DELETE_BATCH_KEYS) {
        objs.delete_batch(chunk).await?;
    }
    Ok(())
}

/// Uploads pre-sliced parts via `create_multipart` -> `upload_multipart_part` ->
/// `complete_multipart`, validating part-size invariants upfront and aborting cleanly on error.
pub async fn put_multipart_parts<I>(objs: &impl Objects, key: &str, parts: I) -> ObjResult<()>
where
    I: IntoIterator<Item = Vec<u8>>,
{
    let parts: Vec<Vec<u8>> = parts.into_iter().collect();
    let sizes: Vec<usize> = parts.iter().map(Vec::len).collect();
    validate_multipart_part_sizes(&sizes)?;
    let upload_id = objs.create_multipart(key).await?;
    let mut uploaded = Vec::with_capacity(parts.len());
    for (idx, part) in parts.into_iter().enumerate() {
        let part_number = u16::try_from(idx + 1)
            .map_err(|_| ObjectsError::InvalidInput("multipart part number overflow".to_owned()))?;
        match objs
            .upload_multipart_part(key, &upload_id, part_number, &part)
            .await
        {
            Ok(receipt) => uploaded.push(receipt),
            Err(err) => {
                let _ = objs.abort_multipart(key, &upload_id).await;
                return Err(err);
            }
        }
    }
    if let Err(err) = objs.complete_multipart(key, &upload_id, &uploaded).await {
        let _ = objs.abort_multipart(key, &upload_id).await;
        return Err(err);
    }
    Ok(())
}

/// Uploads `data` using single `put` when `<= MIN_MULTIPART_PART_BYTES` (5 MiB) and
/// streaming `MIN_MULTIPART_PART_BYTES` multipart uploads otherwise.
///
/// On the multipart path, `sink.on_upload_id(key, upload_id)` is awaited before any part is
/// uploaded; a sink error aborts the multipart upload and is returned unchanged.
pub async fn put_object_bytes<O, E, S>(objs: &O, key: &str, data: Vec<u8>, sink: &S) -> Result<(), E>
where
    O: Objects,
    E: From<StoreError>,
    S: UploadIdSink<E>,
{
    if data.len() <= MIN_MULTIPART_PART_BYTES {
        return objs
            .put(key, data)
            .await
            .map_err(|e| E::from(StoreError::from(e)));
    }
    let upload_id = objs
        .create_multipart(key)
        .await
        .map_err(|e| E::from(StoreError::from(e)))?;
    if let Err(err) = sink.on_upload_id(key, &upload_id).await {
        let _ = objs.abort_multipart(key, &upload_id).await;
        return Err(err);
    }
    let mut uploaded = Vec::with_capacity(data.len().div_ceil(MIN_MULTIPART_PART_BYTES));
    for (idx, chunk) in data.chunks(MIN_MULTIPART_PART_BYTES).enumerate() {
        let part_number = match u16::try_from(idx + 1) {
            Ok(n) => n,
            Err(_) => {
                let _ = objs.abort_multipart(key, &upload_id).await;
                return Err(E::from(StoreError::PayloadTooLarge(
                    "multipart part number overflow".to_owned(),
                )));
            }
        };
        match objs
            .upload_multipart_part(key, &upload_id, part_number, chunk)
            .await
        {
            Ok(receipt) => uploaded.push(receipt),
            Err(err) => {
                let _ = objs.abort_multipart(key, &upload_id).await;
                return Err(E::from(StoreError::from(err)));
            }
        }
    }
    if let Err(err) = objs.complete_multipart(key, &upload_id, &uploaded).await {
        let _ = objs.abort_multipart(key, &upload_id).await;
        return Err(E::from(StoreError::from(err)));
    }
    Ok(())
}

/// Incremental zstd frame encoder (`RFC-009` §3.2 seam 2; implemented in Step 4A.4).
pub trait ZstdStreamEncoder: MaybeSend {
    /// Feeds raw bytes, emitting any compressed bytes produced so far into `out`.
    fn write_chunk(&mut self, raw: &[u8], out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()>;
    /// Finishes the frame (epilogue + optional checksum), emitting the remaining bytes into `out`.
    fn finish_into(self: Box<Self>, out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()>;
}

/// Incremental single-frame zstd decoder (`RFC-009` §3.2 seam 2; implemented in Step 4A.4).
pub trait ZstdStreamDecoder: MaybeSend {
    /// Feeds compressed bytes, emitting decoded bytes into `out` as they become available.
    fn feed(&mut self, comp: &[u8], out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()>;
    /// Verifies the frame is complete, emitting any remaining decoded bytes into `out`.
    fn finish(self: Box<Self>, out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()>;
}

/// Object-safe zstd codec (`&dyn ZstdCodec`).
pub trait ZstdCodec: MaybeSend + MaybeSync {
    fn compress(&self, raw: &[u8], level: i32) -> Result<Vec<u8>>;
    fn decompress(&self, frame: &[u8]) -> Result<Vec<u8>>;

    /// Creates a streaming single-frame zstd encoder.
    fn new_stream_encoder(&self, level: i32) -> Result<Box<dyn ZstdStreamEncoder>>;

    /// Creates a streaming single-frame zstd decoder (must reject 0-byte streams and trailing bytes).
    fn new_stream_decoder(&self) -> Result<Box<dyn ZstdStreamDecoder>>;
}

pub trait Clock: MaybeSend + MaybeSync {
    fn now_ms(&self) -> i64;
}

pub trait IdGen: MaybeSend + MaybeSync {
    fn random_u128(&self) -> u128;

    fn next_ulid(&self, now_ms: i64) -> String {
        let ts = u64::try_from(now_ms.max(0)).unwrap_or(0);
        ulid::Ulid::from_parts(ts, self.random_u128()).to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{FixedClock, MockZstd, SeqIdGen};

    #[test]
    fn multipart_part_validation() {
        assert!(validate_multipart_part_sizes(&[]).is_err());
        assert!(validate_multipart_part_sizes(&[0]).is_err());
        assert!(validate_multipart_part_sizes(&[128]).is_ok());
        assert!(validate_multipart_part_sizes(&[128, 64]).is_err());
        assert!(validate_multipart_part_sizes(&[MIN_MULTIPART_PART_BYTES, 128]).is_ok());
        assert!(
            validate_multipart_part_sizes(&[
                MIN_MULTIPART_PART_BYTES,
                MIN_MULTIPART_PART_BYTES + 1,
                128
            ])
            .is_err()
        );
        assert!(
            validate_multipart_part_sizes(&[
                MIN_MULTIPART_PART_BYTES,
                MIN_MULTIPART_PART_BYTES,
                0
            ])
            .is_err()
        );
    }

    #[test]
    fn idgen_clock_and_mock_zstd_roundtrip() {
        let clock = FixedClock(1_700_000_000_000);
        assert_eq!(clock.now_ms(), 1_700_000_000_000);
        let id_gen = SeqIdGen::new();
        let u1 = id_gen.next_ulid(clock.now_ms());
        let u2 = id_gen.next_ulid(clock.now_ms());
        assert_ne!(u1, u2);
        assert_eq!(u1.len(), 26);

        let z = MockZstd;
        let raw = b"hello edge-store";
        let comp = z.compress(raw, 3).unwrap();
        assert_eq!(z.decompress(&comp).unwrap(), raw);
    }

    #[test]
    fn zstd_codec_streaming_is_object_safe_and_roundtrips_mock() {
        let z: &dyn ZstdCodec = &MockZstd;
        let mut enc = z.new_stream_encoder(3).unwrap();
        let mut comp = Vec::new();
        enc.write_chunk(b"hello ", &mut |c| {
            comp.extend_from_slice(c);
            Ok(())
        })
        .unwrap();
        enc.write_chunk(b"streaming", &mut |c| {
            comp.extend_from_slice(c);
            Ok(())
        })
        .unwrap();
        enc.finish_into(&mut |c| {
            comp.extend_from_slice(c);
            Ok(())
        })
        .unwrap();

        let mut dec = z.new_stream_decoder().unwrap();
        let mut raw = Vec::new();
        for b in comp.chunks(2) {
            dec.feed(b, &mut |c| {
                raw.extend_from_slice(c);
                Ok(())
            })
            .unwrap();
        }
        dec.finish(&mut |c| {
            raw.extend_from_slice(c);
            Ok(())
        })
        .unwrap();
        assert_eq!(raw, b"hello streaming");

        // 0-byte stream rejected.
        let dec_empty = z.new_stream_decoder().unwrap();
        assert!(dec_empty.finish(&mut |_| Ok(())).is_err());
    }

    #[cfg(not(target_arch = "wasm32"))]
    mod native {
        use std::sync::Mutex;

        use super::*;
        use crate::test_support::MemoryObjects;

        #[tokio::test]
        async fn chunked_delete_and_list_page() {
            let objs = MemoryObjects::default();
            let keys: Vec<String> = (0..1005).map(|i| format!("k/{i:04}")).collect();
            for k in &keys {
                objs.put(k, vec![1, 2, 3]).await.unwrap();
            }
            let page1 = objs.list_page("k/", None, 500).await.unwrap();
            assert_eq!(page1.keys.len(), 500);
            assert!(page1.next_cursor.is_some());

            chunked_delete_batch(&objs, &keys).await.unwrap();
            assert_eq!(*objs.delete_batch_calls.lock().unwrap(), vec![1000, 5]);
            assert!(objs.map.lock().unwrap().is_empty());
        }

        #[tokio::test]
        async fn put_object_bytes_multipart_and_head_size() {
            let objs = MemoryObjects::default();
            put_object_bytes(&objs, "small", b"small".to_vec(), &NoopUploadIdSink)
                .await
                .unwrap();
            assert_eq!(objs.head_size("small").await.unwrap(), 5);

            let part_size = MIN_MULTIPART_PART_BYTES;
            let big = vec![7u8; part_size + 123];
            let seen = Mutex::new(Vec::new());
            let sink = |key: &str, upload_id: &str| -> Result<(), StoreError> {
                seen.lock().unwrap().push((key.to_owned(), upload_id.to_owned()));
                Ok(())
            };
            put_object_bytes(&objs, "big", big.clone(), &sink).await.unwrap();
            assert_eq!(objs.head_size("big").await.unwrap(), (part_size + 123) as u64);
            assert_eq!(objs.get_all("big").await.unwrap(), big);
            assert!(objs.head_size("missing").await.is_err());
            let seen = seen.into_inner().unwrap();
            assert_eq!(seen.len(), 1, "upload_id registered exactly once");
            assert_eq!(seen[0].0, "big");
        }

        #[tokio::test]
        async fn put_object_bytes_aborts_multipart_when_upload_id_sink_fails() {
            let objs = MemoryObjects::default();
            let big = vec![1u8; MIN_MULTIPART_PART_BYTES + 1];
            let failing = |_key: &str, _upload_id: &str| -> Result<(), StoreError> {
                Err(StoreError::Unavailable("intent store down".into()))
            };
            let err = put_object_bytes(&objs, "big", big, &failing).await.unwrap_err();
            assert!(matches!(err, StoreError::Unavailable(_)));
            assert_eq!(objs.aborted.lock().unwrap().len(), 1, "multipart aborted on sink error");
            assert!(objs.multiparts.lock().unwrap().is_empty(), "no part bytes uploaded");
            assert!(objs.head_size("big").await.is_err());
        }
    }
}
