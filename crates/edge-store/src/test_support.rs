//! `wasm32`-clean test doubles (`RFC-009` §3.2): enabled under `cfg(test)` or the `test-support`
//! feature (Rust does not propagate `cfg(test)` to dependencies, so downstream crates enable the
//! feature from `[dev-dependencies]`).

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Result, anyhow, bail};

use crate::io::{
    Clock, IdGen, MAX_DELETE_BATCH_KEYS, MaybeSend, MultipartUploadedPart, ObjResult, ObjectListPage, Objects,
    ObjectsError, ZstdCodec, ZstdStreamDecoder, ZstdStreamEncoder, validate_multipart_part_sizes,
};

/// Identity "codec" framing raw bytes behind a 4-byte magic so corrupt frames are still detected.
/// It is NOT zstd-compatible; use a real codec where wire compatibility matters.
#[derive(Clone, Copy, Debug, Default)]
pub struct MockZstd;

const MOCK_ZSTD_MAGIC: [u8; 4] = *b"MZS1";

struct MockZstdStreamEncoder {
    header_emitted: bool,
}

impl ZstdStreamEncoder for MockZstdStreamEncoder {
    fn write_chunk(&mut self, raw: &[u8], out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        if !self.header_emitted {
            self.header_emitted = true;
            out(&MOCK_ZSTD_MAGIC)?;
        }
        if !raw.is_empty() {
            out(raw)?;
        }
        Ok(())
    }

    fn finish_into(mut self: Box<Self>, out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        if !self.header_emitted {
            self.header_emitted = true;
            out(&MOCK_ZSTD_MAGIC)?;
        }
        Ok(())
    }
}

struct MockZstdStreamDecoder {
    header_buf: [u8; 4],
    header_len: usize,
    header_verified: bool,
}

impl ZstdStreamDecoder for MockZstdStreamDecoder {
    fn feed(&mut self, mut comp: &[u8], out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        if !self.header_verified {
            let need = MOCK_ZSTD_MAGIC.len() - self.header_len;
            let take = need.min(comp.len());
            self.header_buf[self.header_len..self.header_len + take].copy_from_slice(&comp[..take]);
            self.header_len += take;
            comp = &comp[take..];
            if self.header_len == MOCK_ZSTD_MAGIC.len() {
                if self.header_buf != MOCK_ZSTD_MAGIC {
                    bail!("invalid mock zstd frame");
                }
                self.header_verified = true;
            }
        }
        if self.header_verified && !comp.is_empty() {
            out(comp)?;
        }
        Ok(())
    }

    fn finish(self: Box<Self>, _out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        if !self.header_verified {
            bail!("truncated mock zstd frame");
        }
        Ok(())
    }
}

impl ZstdCodec for MockZstd {
    fn compress(&self, raw: &[u8], _level: i32) -> Result<Vec<u8>> {
        let mut out = Vec::with_capacity(raw.len() + MOCK_ZSTD_MAGIC.len());
        out.extend_from_slice(&MOCK_ZSTD_MAGIC);
        out.extend_from_slice(raw);
        Ok(out)
    }

    fn decompress(&self, frame: &[u8]) -> Result<Vec<u8>> {
        match frame.strip_prefix(&MOCK_ZSTD_MAGIC[..]) {
            Some(raw) => Ok(raw.to_vec()),
            None => bail!("invalid mock zstd frame"),
        }
    }

    fn new_stream_encoder(&self, _level: i32) -> Result<Box<dyn ZstdStreamEncoder>> {
        Ok(Box::new(MockZstdStreamEncoder {
            header_emitted: false,
        }))
    }

    fn new_stream_decoder(&self) -> Result<Box<dyn ZstdStreamDecoder>> {
        Ok(Box::new(MockZstdStreamDecoder {
            header_buf: [0u8; 4],
            header_len: 0,
            header_verified: false,
        }))
    }
}

pub struct FixedClock(pub i64);

impl Clock for FixedClock {
    fn now_ms(&self) -> i64 {
        self.0
    }
}

pub struct SeqIdGen(pub AtomicU64);

impl SeqIdGen {
    pub fn new() -> Self {
        Self(AtomicU64::new(1))
    }
}

impl Default for SeqIdGen {
    fn default() -> Self {
        Self::new()
    }
}

impl IdGen for SeqIdGen {
    fn random_u128(&self) -> u128 {
        u128::from(self.0.fetch_add(1, Ordering::Relaxed))
    }
}

pub type MultipartStore = BTreeMap<(String, String), BTreeMap<u16, Vec<u8>>>;

/// In-memory [`Objects`] with multipart semantics matching R2's part-size invariants.
#[derive(Default)]
pub struct MemoryObjects {
    pub map: Mutex<BTreeMap<String, Vec<u8>>>,
    pub aborted: Mutex<Vec<(String, String)>>,
    pub delete_batch_calls: Mutex<Vec<usize>>,
    pub multiparts: Mutex<MultipartStore>,
    pub next_upload_seq: AtomicU64,
}

impl Objects for MemoryObjects {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        let map = self.map.lock().unwrap();
        let bytes = map
            .get(key)
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        u64::try_from(bytes.len())
            .map_err(|_| ObjectsError::InvalidInput("object size overflow".to_owned()))
    }

    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        self.map.lock().unwrap().insert(key.to_owned(), data);
        Ok(())
    }

    async fn create_multipart(&self, key: &str) -> ObjResult<String> {
        let seq = self.next_upload_seq.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        let upload_id = format!("mp-{seq}");
        self.multiparts
            .lock()
            .unwrap()
            .insert((key.to_owned(), upload_id.clone()), BTreeMap::new());
        Ok(upload_id)
    }

    async fn upload_multipart_part(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<MultipartUploadedPart> {
        if part_number == 0 {
            return Err(ObjectsError::InvalidInput(
                "multipart part_number must be >= 1".to_owned(),
            ));
        }
        if data.is_empty() {
            return Err(ObjectsError::InvalidInput(
                "multipart part cannot be empty".to_owned(),
            ));
        }
        let mut uploads = self.multiparts.lock().unwrap();
        let parts = uploads
            .get_mut(&(key.to_owned(), upload_id.to_owned()))
            .ok_or_else(|| {
                ObjectsError::NotFound(format!("multipart upload {key}:{upload_id}"))
            })?;
        parts.insert(part_number, data.to_vec());
        Ok(MultipartUploadedPart {
            part_number,
            etag: format!("etag-{part_number}-{}", data.len()),
            size: data.len(),
        })
    }

    async fn complete_multipart(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[MultipartUploadedPart],
    ) -> ObjResult<()> {
        let stored = self
            .multiparts
            .lock()
            .unwrap()
            .remove(&(key.to_owned(), upload_id.to_owned()))
            .ok_or_else(|| {
                ObjectsError::NotFound(format!("multipart upload {key}:{upload_id}"))
            })?;
        let mut sizes = Vec::with_capacity(parts.len());
        let mut ordered: Vec<&[u8]> = Vec::with_capacity(parts.len());
        for (idx, p) in parts.iter().enumerate() {
            let expected_num = u16::try_from(idx + 1).map_err(|_| {
                ObjectsError::InvalidInput("multipart part count exceeds u16".to_owned())
            })?;
            if p.part_number != expected_num {
                return Err(ObjectsError::InvalidInput(format!(
                    "multipart parts must be sequential: got {} expected {}",
                    p.part_number, expected_num
                )));
            }
            let bytes = stored.get(&p.part_number).ok_or_else(|| {
                ObjectsError::NotFound(format!(
                    "missing multipart part {} for {key}:{upload_id}",
                    p.part_number
                ))
            })?;
            sizes.push(bytes.len());
            ordered.push(bytes.as_slice());
        }
        validate_multipart_part_sizes(&sizes)?;
        let mut combined = Vec::with_capacity(sizes.iter().sum());
        for slice in ordered {
            combined.extend_from_slice(slice);
        }
        self.map.lock().unwrap().insert(key.to_owned(), combined);
        Ok(())
    }

    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        self.multiparts
            .lock()
            .unwrap()
            .remove(&(key.to_owned(), upload_id.to_owned()));
        self.aborted
            .lock()
            .unwrap()
            .push((key.to_owned(), upload_id.to_owned()));
        Ok(())
    }

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        let map = self.map.lock().unwrap();
        let bytes = map
            .get(key)
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        let start = usize::try_from(start)
            .map_err(|_| ObjectsError::InvalidInput("range start overflow".to_owned()))?;
        let end = usize::try_from(end_exclusive).unwrap_or(bytes.len()).min(bytes.len());
        if start > end || start > bytes.len() {
            return Err(ObjectsError::InvalidInput(format!(
                "invalid range {start}..{end_exclusive} for len {}",
                bytes.len()
            )));
        }
        Ok(bytes[start..end].to_vec())
    }

    async fn get_range_stream<F>(
        &self,
        key: &str,
        start: u64,
        end_exclusive: u64,
        on_chunk: &mut F,
    ) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> Result<()> + MaybeSend,
    {
        let slice = self.get_range(key, start, end_exclusive).await?;
        for chunk in slice.chunks(16 * 1024) {
            on_chunk(chunk).map_err(|e| ObjectsError::Transient(anyhow!(e)))?;
        }
        Ok(())
    }

    async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> Result<()> + MaybeSend,
    {
        let bytes = self
            .map
            .lock()
            .unwrap()
            .get(key)
            .cloned()
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        for chunk in bytes.chunks(16 * 1024) {
            on_chunk(chunk).map_err(|e| ObjectsError::Transient(anyhow!(e)))?;
        }
        Ok(())
    }

    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
        if keys.len() > MAX_DELETE_BATCH_KEYS {
            return Err(ObjectsError::InvalidInput(format!(
                "delete_batch len {} exceeds {MAX_DELETE_BATCH_KEYS}",
                keys.len()
            )));
        }
        self.delete_batch_calls.lock().unwrap().push(keys.len());
        let mut map = self.map.lock().unwrap();
        for k in keys {
            map.remove(k);
        }
        Ok(())
    }

    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> ObjResult<ObjectListPage> {
        let map = self.map.lock().unwrap();
        let mut keys: Vec<String> = map
            .keys()
            .filter(|k| k.starts_with(prefix) && cursor.is_none_or(|c| k.as_str() > c))
            .take(limit + 1)
            .cloned()
            .collect();
        let next_cursor = if keys.len() > limit {
            keys.pop();
            keys.last().cloned()
        } else {
            None
        };
        Ok(ObjectListPage { keys, next_cursor })
    }
}
