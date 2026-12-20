use anyhow::anyhow;
use serde::{Deserialize, Serialize};

use crate::io::{Objects, UploadIdSink, ZstdCodec};
use crate::object_writer::BufferedObjectWriter;
use crate::util::{serde_b64, sha256_128};
use crate::{StoreError, StoreResult};

pub const PJL_FRAME_TARGET_BYTES: usize = 256 * 1024;
pub const PJL_MAX_LINE_BYTES: usize = 32 * 1024 * 1024;
pub const RFC8878_SKIPPABLE_MAGIC: u32 = 0x184D_2A50;
pub const PJL_FOOTER_MAGIC: [u8; 4] = *b"PJL1";
pub const PJL_TRAILER_MAGIC: [u8; 4] = *b"PJLF";
pub const PJL_FOOTER_HEADER_LEN: usize = 36;
pub const PJL_FRAME_DIR_ENTRY_LEN: usize = 32;
pub const PJL_LINE_INDEX_ENTRY_LEN: usize = 20;
pub const PJL_TRAILER_LEN: usize = 12;
pub const PJL_ZSTD_LEVEL: i32 = 3;
pub const PJL_DEFAULT_TAIL_READ_BYTES: u64 = 64 * 1024;
pub const PJL_PASSTHROUGH_CHUNK_BYTES: usize = 2 * 1024 * 1024;
const PJL_STREAM_ENCODE_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineIndexEntry {
    pub line_len: u32,
    #[serde(with = "serde_b64::array")]
    pub sha256_128: [u8; 16],
}

impl LineIndexEntry {
    pub fn from_line(line: &[u8]) -> StoreResult<Self> {
        if line.contains(&b'\n') {
            return Err(StoreError::InvalidInput(
                "jsonl line must not contain embedded newline".to_owned(),
            ));
        }
        let wire_len = line
            .len()
            .checked_add(1)
            .ok_or_else(|| StoreError::PayloadTooLarge("line length overflow".to_owned()))?;
        if wire_len > PJL_MAX_LINE_BYTES {
            return Err(StoreError::PayloadTooLarge(format!(
                "line length {wire_len} exceeds {PJL_MAX_LINE_BYTES} byte limit"
            )));
        }
        let line_len = u32::try_from(line.len())
            .map_err(|_| StoreError::PayloadTooLarge("line length exceeds u32".to_owned()))?;
        Ok(Self {
            line_len,
            sha256_128: sha256_128(line),
        })
    }

    pub fn to_le_bytes(self) -> [u8; PJL_LINE_INDEX_ENTRY_LEN] {
        let mut out = [0u8; PJL_LINE_INDEX_ENTRY_LEN];
        out[0..4].copy_from_slice(&self.line_len.to_le_bytes());
        out[4..20].copy_from_slice(&self.sha256_128);
        out
    }

    pub fn from_le_bytes(b: &[u8; PJL_LINE_INDEX_ENTRY_LEN]) -> Self {
        let line_len = u32::from_le_bytes(b[0..4].try_into().unwrap());
        let mut sha = [0u8; 16];
        sha.copy_from_slice(&b[4..20]);
        Self {
            line_len,
            sha256_128: sha,
        }
    }
}

pub fn encode_line_index(entries: &[LineIndexEntry]) -> StoreResult<Vec<u8>> {
    let cap = entries
        .len()
        .checked_mul(PJL_LINE_INDEX_ENTRY_LEN)
        .ok_or_else(|| StoreError::PayloadTooLarge("line_index size overflow".to_owned()))?;
    let mut out = Vec::with_capacity(cap);
    for entry in entries {
        out.extend_from_slice(&entry.to_le_bytes());
    }
    Ok(out)
}

pub fn decode_line_index(bytes: &[u8]) -> StoreResult<Vec<LineIndexEntry>> {
    if !bytes.len().is_multiple_of(PJL_LINE_INDEX_ENTRY_LEN) {
        return Err(StoreError::StorageInconsistency(format!(
            "line_index length {} is not a multiple of {PJL_LINE_INDEX_ENTRY_LEN}",
            bytes.len()
        )));
    }
    let mut out = Vec::with_capacity(bytes.len() / PJL_LINE_INDEX_ENTRY_LEN);
    for chunk in bytes.as_chunks::<PJL_LINE_INDEX_ENTRY_LEN>().0 {
        out.push(LineIndexEntry::from_le_bytes(chunk));
    }
    Ok(out)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FrameDirEntry {
    pub comp_off: u64,
    pub comp_len: u32,
    pub raw_off: u64,
    pub raw_len: u32,
    pub start_line_idx: u32,
    pub line_count: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PjlTrailer {
    pub payload_len: u32,
    pub total_skippable_len: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PjlFooter {
    pub version: u16,
    pub flags: u16,
    pub start_off: u64,
    pub end_off: u64,
    pub start_seq: u32,
    pub line_count: u32,
    pub frames: Vec<FrameDirEntry>,
    pub lines: Vec<LineIndexEntry>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PjlLine {
    pub seq: u32,
    pub offset: u64,
    pub bytes: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OverlapVerify {
    Matched {
        matched_lines: usize,
        next_off: u64,
        next_seq: u32,
    },
    Conflict {
        seq: u32,
        offset: u64,
        reason: String,
    },
}

struct PjlFrameBuilder {
    start_off: u64,
    start_seq: u32,
    pending_raw: Vec<u8>,
    pending_start_raw_off: u64,
    pending_start_line_idx: u32,
    pending_line_count: u32,
    total_raw_off: u64,
    frames: Vec<FrameDirEntry>,
    line_entries: Vec<LineIndexEntry>,
}

impl PjlFrameBuilder {
    fn new(start_off: u64, start_seq: u32) -> Self {
        Self {
            start_off,
            start_seq,
            pending_raw: Vec::new(),
            pending_start_raw_off: 0,
            pending_start_line_idx: 0,
            pending_line_count: 0,
            total_raw_off: 0,
            frames: Vec::new(),
            line_entries: Vec::new(),
        }
    }

    fn compress_pending(
        &mut self,
        codec: &dyn ZstdCodec,
        comp_off: u64,
    ) -> StoreResult<Option<Vec<u8>>> {
        if self.pending_raw.is_empty() {
            return Ok(None);
        }
        let compressed = codec.compress(&self.pending_raw, PJL_ZSTD_LEVEL)?;
        let comp_len = u32::try_from(compressed.len())
            .map_err(|_| StoreError::PayloadTooLarge("compressed pjl frame exceeds u32".to_owned()))?;
        let raw_len = u32::try_from(self.pending_raw.len())
            .map_err(|_| StoreError::PayloadTooLarge("raw pjl frame exceeds u32".to_owned()))?;
        self.frames.push(FrameDirEntry {
            comp_off,
            comp_len,
            raw_off: self.pending_start_raw_off,
            raw_len,
            start_line_idx: self.pending_start_line_idx,
            line_count: self.pending_line_count,
        });
        if self.pending_raw.capacity() > PJL_FRAME_TARGET_BYTES * 2 {
            // Release oversized single-line scratch buffer immediately.
            self.pending_raw = Vec::new();
        } else {
            self.pending_raw.clear();
        }
        Ok(Some(compressed))
    }

    fn reset_pending_cursor(&mut self, next_line_idx: usize) -> StoreResult<()> {
        self.pending_start_raw_off = self.total_raw_off;
        self.pending_start_line_idx = u32::try_from(next_line_idx)
            .map_err(|_| StoreError::PayloadTooLarge("line index exceeds u32".to_owned()))?;
        self.pending_line_count = 0;
        Ok(())
    }

    fn prepare_line(&mut self, line: &[u8]) -> StoreResult<(usize, LineIndexEntry, u64, bool)> {
        let idx = self.line_entries.len();
        let entry = LineIndexEntry::from_line(line)?;
        self.line_entries.push(entry);
        let wire_len = line
            .len()
            .checked_add(1)
            .ok_or_else(|| StoreError::PayloadTooLarge("line wire_len overflow".to_owned()))?;
        let wire_len_u64 = u64::try_from(wire_len)
            .map_err(|_| StoreError::PayloadTooLarge("line wire_len u64 overflow".to_owned()))?;
        let projected_raw = self
            .pending_raw
            .len()
            .checked_add(wire_len)
            .ok_or_else(|| StoreError::PayloadTooLarge("pjl frame raw len overflow".to_owned()))?;
        let flush_before = !self.pending_raw.is_empty() && projected_raw > PJL_FRAME_TARGET_BYTES;
        Ok((idx, entry, wire_len_u64, flush_before))
    }

    fn append_line(&mut self, line: &[u8], wire_len_u64: u64) -> StoreResult<bool> {
        self.pending_raw.extend_from_slice(line);
        self.pending_raw.push(b'\n');
        self.pending_line_count = self
            .pending_line_count
            .checked_add(1)
            .ok_or_else(|| StoreError::PayloadTooLarge("frame line count exceeds u32".to_owned()))?;
        self.total_raw_off = self
            .total_raw_off
            .checked_add(wire_len_u64)
            .ok_or_else(|| StoreError::PayloadTooLarge("pjl total_raw_off overflow".to_owned()))?;
        Ok(self.pending_raw.len() > PJL_FRAME_TARGET_BYTES)
    }

    fn encode_footer(&self, out: &mut Vec<u8>) -> StoreResult<(u64, u32)> {
        let end_off = self
            .start_off
            .checked_add(self.total_raw_off)
            .ok_or_else(|| StoreError::InvalidInput("pjl end_off overflow".to_owned()))?;
        let line_count = u32::try_from(self.line_entries.len())
            .map_err(|_| StoreError::PayloadTooLarge("line count exceeds u32".to_owned()))?;
        let frame_count = u32::try_from(self.frames.len())
            .map_err(|_| StoreError::PayloadTooLarge("frame count exceeds u32".to_owned()))?;

        let frames_bytes = self
            .frames
            .len()
            .checked_mul(PJL_FRAME_DIR_ENTRY_LEN)
            .ok_or_else(|| {
                StoreError::PayloadTooLarge("pjl frame directory size overflow".to_owned())
            })?;
        let lines_bytes = self
            .line_entries
            .len()
            .checked_mul(PJL_LINE_INDEX_ENTRY_LEN)
            .ok_or_else(|| StoreError::PayloadTooLarge("pjl line index size overflow".to_owned()))?;
        let payload_len_usize = PJL_FOOTER_HEADER_LEN
            .checked_add(frames_bytes)
            .and_then(|n| n.checked_add(lines_bytes))
            .and_then(|n| n.checked_add(PJL_TRAILER_LEN))
            .ok_or_else(|| {
                StoreError::PayloadTooLarge("pjl skippable footer size overflow".to_owned())
            })?;
        let payload_len = u32::try_from(payload_len_usize)
            .map_err(|_| StoreError::PayloadTooLarge("pjl skippable footer exceeds 4 GiB".to_owned()))?;
        let total_skippable_len = payload_len
            .checked_add(8)
            .ok_or_else(|| StoreError::PayloadTooLarge("pjl skippable frame exceeds 4 GiB".to_owned()))?;

        out.reserve(8 + payload_len_usize);
        out.extend_from_slice(&RFC8878_SKIPPABLE_MAGIC.to_le_bytes());
        out.extend_from_slice(&payload_len.to_le_bytes());

        // 36-byte header
        out.extend_from_slice(&PJL_FOOTER_MAGIC);
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&self.start_off.to_le_bytes());
        out.extend_from_slice(&end_off.to_le_bytes());
        out.extend_from_slice(&self.start_seq.to_le_bytes());
        out.extend_from_slice(&line_count.to_le_bytes());
        out.extend_from_slice(&frame_count.to_le_bytes());

        // Frame directory (32 bytes each)
        for f in &self.frames {
            out.extend_from_slice(&f.comp_off.to_le_bytes());
            out.extend_from_slice(&f.comp_len.to_le_bytes());
            out.extend_from_slice(&f.raw_off.to_le_bytes());
            out.extend_from_slice(&f.raw_len.to_le_bytes());
            out.extend_from_slice(&f.start_line_idx.to_le_bytes());
            out.extend_from_slice(&f.line_count.to_le_bytes());
        }

        // Line integrity table (20 bytes each)
        for l in &self.line_entries {
            out.extend_from_slice(&l.to_le_bytes());
        }

        // 12-byte tail trailer
        out.extend_from_slice(&payload_len.to_le_bytes());
        out.extend_from_slice(&total_skippable_len.to_le_bytes());
        out.extend_from_slice(&PJL_TRAILER_MAGIC);
        Ok((end_off, line_count))
    }
}

pub fn encode_pjl(
    codec: &dyn ZstdCodec,
    start_off: u64,
    start_seq: u32,
    lines: &[&[u8]],
) -> StoreResult<Vec<u8>> {
    let mut state = PjlFrameBuilder::new(start_off, start_seq);
    state.line_entries.reserve(lines.len());
    let mut out = Vec::new();

    let flush = |state: &mut PjlFrameBuilder, out: &mut Vec<u8>| -> StoreResult<()> {
        let comp_off = u64::try_from(out.len())
            .map_err(|_| StoreError::Io(anyhow!("pjl output offset overflow")))?;
        if let Some(compressed) = state.compress_pending(codec, comp_off)? {
            out.extend_from_slice(&compressed);
        }
        Ok(())
    };

    for &line in lines {
        let (idx, _, wire_len_u64, flush_before) = state.prepare_line(line)?;
        if flush_before {
            flush(&mut state, &mut out)?;
            state.reset_pending_cursor(idx)?;
        }
        if state.append_line(line, wire_len_u64)? {
            flush(&mut state, &mut out)?;
            let next_idx = idx
                .checked_add(1)
                .ok_or_else(|| StoreError::PayloadTooLarge("line index exceeds u32".to_owned()))?;
            state.reset_pending_cursor(next_idx)?;
        }
    }

    flush(&mut state, &mut out)?;
    state.encode_footer(&mut out)?;
    Ok(out)
}

/// Streaming `.pjl` encoder backed by [`BufferedObjectWriter`] (`RFC-007` §3.2.1).
/// Produces byte-for-byte identical `.pjl` objects to [`encode_pjl`] while keeping at most
/// one `256 KiB` raw frame + one `5 MiB` reusable slab in memory.
pub struct StreamingPjlWriter {
    writer: BufferedObjectWriter,
    state: PjlFrameBuilder,
}

impl StreamingPjlWriter {
    pub fn new(writer: BufferedObjectWriter, start_off: u64, start_seq: u32) -> Self {
        Self {
            writer,
            state: PjlFrameBuilder::new(start_off, start_seq),
        }
    }

    async fn flush_pending_frame<O, E, S>(
        &mut self,
        objs: &O,
        codec: &dyn ZstdCodec,
        sink: &S,
    ) -> Result<(), E>
    where
        O: Objects,
        E: From<StoreError>,
        S: UploadIdSink<E>,
    {
        let comp_off = self.writer.bytes_written();
        if let Some(compressed) = self.state.compress_pending(codec, comp_off)? {
            self.writer.write(objs, &compressed, sink).await?;
        }
        Ok(())
    }

    pub async fn push_line<O, E, S>(
        &mut self,
        objs: &O,
        codec: &dyn ZstdCodec,
        line: &[u8],
        sink: &S,
    ) -> Result<LineIndexEntry, E>
    where
        O: Objects,
        E: From<StoreError>,
        S: UploadIdSink<E>,
    {
        let wire_len = line
            .len()
            .checked_add(1)
            .ok_or_else(|| E::from(StoreError::PayloadTooLarge("line wire_len overflow".to_owned())))?;
        if wire_len > PJL_FRAME_TARGET_BYTES {
            // Stream oversized lines (> 256 KiB..=32 MiB) directly through `ZstdStreamEncoder`
            // into `BufferedObjectWriter` without copying `line` into `pending_raw` or
            // buffering a full compressed frame in RAM (`RFC-009` §6.1 4A.4).
            let entry = LineIndexEntry::from_line(line)?;
            if !self.state.pending_raw.is_empty() {
                self.flush_pending_frame(objs, codec, sink).await?;
                let next_idx = self.state.line_entries.len();
                self.state.reset_pending_cursor(next_idx)?;
            }
            let dst_comp_off = self.writer.bytes_written();
            let raw_off = self.state.total_raw_off;
            let start_line_idx = u32::try_from(self.state.line_entries.len()).map_err(|_| {
                E::from(StoreError::PayloadTooLarge("line index exceeds u32".to_owned()))
            })?;
            let raw_len = u32::try_from(wire_len).map_err(|_| {
                E::from(StoreError::PayloadTooLarge("raw pjl frame exceeds u32".to_owned()))
            })?;

            let mut encoder = codec
                .new_stream_encoder(PJL_ZSTD_LEVEL)
                .map_err(|e| E::from(StoreError::Io(e)))?;
            let mut comp_buf = Vec::new();
            for chunk in line.chunks(PJL_STREAM_ENCODE_CHUNK_BYTES) {
                encoder
                    .write_chunk(chunk, &mut |out_bytes| {
                        comp_buf.extend_from_slice(out_bytes);
                        Ok(())
                    })
                    .map_err(|e| E::from(StoreError::Io(e)))?;
                if !comp_buf.is_empty() {
                    self.writer.write(objs, &comp_buf, sink).await?;
                    comp_buf.clear();
                }
            }
            encoder
                .write_chunk(b"\n", &mut |out_bytes| {
                    comp_buf.extend_from_slice(out_bytes);
                    Ok(())
                })
                .map_err(|e| E::from(StoreError::Io(e)))?;
            if !comp_buf.is_empty() {
                self.writer.write(objs, &comp_buf, sink).await?;
                comp_buf.clear();
            }
            encoder
                .finish_into(&mut |out_bytes| {
                    comp_buf.extend_from_slice(out_bytes);
                    Ok(())
                })
                .map_err(|e| E::from(StoreError::Io(e)))?;
            if !comp_buf.is_empty() {
                self.writer.write(objs, &comp_buf, sink).await?;
                comp_buf.clear();
            }

            let comp_len_u64 = self.writer.bytes_written().saturating_sub(dst_comp_off);
            let comp_len = u32::try_from(comp_len_u64).map_err(|_| {
                E::from(StoreError::PayloadTooLarge("compressed pjl frame exceeds u32".to_owned()))
            })?;
            self.state.frames.push(FrameDirEntry {
                comp_off: dst_comp_off,
                comp_len,
                raw_off,
                raw_len,
                start_line_idx,
                line_count: 1,
            });
            self.state.line_entries.push(entry);
            self.state.total_raw_off = self
                .state
                .total_raw_off
                .checked_add(u64::from(raw_len))
                .ok_or_else(|| {
                    E::from(StoreError::PayloadTooLarge("pjl total_raw_off overflow".to_owned()))
                })?;
            let next_idx = self.state.line_entries.len();
            self.state.reset_pending_cursor(next_idx)?;
            return Ok(entry);
        }

        let (idx, entry, wire_len_u64, flush_before) = self.state.prepare_line(line)?;
        if flush_before {
            self.flush_pending_frame(objs, codec, sink).await?;
            self.state.reset_pending_cursor(idx)?;
        }
        if self.state.append_line(line, wire_len_u64)? {
            self.flush_pending_frame(objs, codec, sink).await?;
            let next_idx = idx
                .checked_add(1)
                .ok_or_else(|| StoreError::PayloadTooLarge("line index exceeds u32".to_owned()))?;
            self.state.reset_pending_cursor(next_idx)?;
        }
        Ok(entry)
    }

    /// Flushes any buffered normal lines into a preceding compressed frame, then streams a
    /// verified single-line compressed frame `[src_comp_off, src_comp_off + src_comp_len)` from
    /// `src_key` directly into the underlying [`BufferedObjectWriter`] in bounded `2 MiB` range
    /// chunks while remapping [`FrameDirEntry`], pushing [`LineIndexEntry`], advancing
    /// `total_raw_off`, and resetting the pending cursor (`RFC-009` §6.1 `4A.4`).
    #[allow(clippy::too_many_arguments)]
    pub async fn push_passthrough_frame<O, E, S>(
        &mut self,
        objs: &O,
        codec: &dyn ZstdCodec,
        src_key: &str,
        src_comp_off: u64,
        src_comp_len: u32,
        line_entry: LineIndexEntry,
        sink: &S,
    ) -> Result<(), E>
    where
        O: Objects,
        E: From<StoreError>,
        S: UploadIdSink<E>,
    {
        if src_comp_len == 0 {
            return Err(E::from(StoreError::InvalidInput(
                "passthrough frame comp_len cannot be zero".to_owned(),
            )));
        }
        let raw_len = line_entry
            .line_len
            .checked_add(1)
            .ok_or_else(|| {
                E::from(StoreError::PayloadTooLarge("passthrough raw_len overflow".to_owned()))
            })?;
        if usize::try_from(raw_len).is_ok_and(|n| n > PJL_MAX_LINE_BYTES) {
            return Err(E::from(StoreError::PayloadTooLarge(format!(
                "passthrough line length {raw_len} exceeds {PJL_MAX_LINE_BYTES} byte limit"
            ))));
        }
        let src_comp_end = src_comp_off
            .checked_add(u64::from(src_comp_len))
            .ok_or_else(|| {
                E::from(StoreError::InvalidInput("passthrough comp_end overflow".to_owned()))
            })?;

        // Flush any buffered preceding normal lines first so output frames stay strictly ordered.
        if !self.state.pending_raw.is_empty() {
            self.flush_pending_frame(objs, codec, sink).await?;
            let next_idx = self.state.line_entries.len();
            self.state.reset_pending_cursor(next_idx)?;
        }

        let dst_comp_off = self.writer.bytes_written();
        let raw_off = self.state.total_raw_off;
        let start_line_idx = u32::try_from(self.state.line_entries.len()).map_err(|_| {
            E::from(StoreError::PayloadTooLarge("line index exceeds u32".to_owned()))
        })?;

        let mut cur = src_comp_off;
        while cur < src_comp_end {
            let chunk_end = cur
                .saturating_add(PJL_PASSTHROUGH_CHUNK_BYTES as u64)
                .min(src_comp_end);
            let chunk = objs
                .get_range(src_key, cur, chunk_end)
                .await
                .map_err(|e| E::from(StoreError::from(e)))?;
            let expected_len = usize::try_from(chunk_end - cur).map_err(|_| {
                E::from(StoreError::InvalidInput("passthrough chunk length overflow".to_owned()))
            })?;
            if chunk.len() != expected_len {
                return Err(E::from(StoreError::StorageInconsistency(format!(
                    "passthrough frame range {cur}..{chunk_end} returned {} bytes (expected {expected_len})",
                    chunk.len()
                ))));
            }
            self.writer.write(objs, &chunk, sink).await?;
            cur = chunk_end;
        }

        self.state.frames.push(FrameDirEntry {
            comp_off: dst_comp_off,
            comp_len: src_comp_len,
            raw_off,
            raw_len,
            start_line_idx,
            line_count: 1,
        });
        self.state.line_entries.push(line_entry);
        self.state.total_raw_off = self
            .state
            .total_raw_off
            .checked_add(u64::from(raw_len))
            .ok_or_else(|| {
                E::from(StoreError::PayloadTooLarge("pjl total_raw_off overflow".to_owned()))
            })?;
        let next_idx = self.state.line_entries.len();
        self.state.reset_pending_cursor(next_idx)?;
        Ok(())
    }

    pub async fn finish<O, E, S>(
        mut self,
        objs: &O,
        codec: &dyn ZstdCodec,
        sink: &S,
    ) -> Result<(u64, u64, u32), E>
    where
        O: Objects,
        E: From<StoreError>,
        S: UploadIdSink<E>,
    {
        self.flush_pending_frame(objs, codec, sink).await?;
        self.state.pending_raw = Vec::new();
        let mut footer = Vec::new();
        let (end_off, line_count) = self.state.encode_footer(&mut footer)?;
        self.writer.write(objs, &footer, sink).await?;
        drop(footer);
        let pjl_bytes = self.writer.finish(objs).await?;
        Ok((pjl_bytes, end_off, line_count))
    }

    pub async fn abort<O: Objects>(self, objs: &O) -> StoreResult<()> {
        self.writer.abort(objs).await
    }
}

pub fn decode_pjl_trailer(tail: &[u8]) -> StoreResult<PjlTrailer> {
    if tail.len() < PJL_TRAILER_LEN {
        return Err(StoreError::StorageInconsistency(format!(
            "pjl trailer too short: {} bytes",
            tail.len()
        )));
    }
    let t = &tail[tail.len() - PJL_TRAILER_LEN..];
    if t[8..12] != PJL_TRAILER_MAGIC {
        return Err(StoreError::StorageInconsistency("invalid pjl trailer magic".to_owned()));
    }
    let payload_len = u32::from_le_bytes(t[0..4].try_into().unwrap());
    let total_skippable_len = u32::from_le_bytes(t[4..8].try_into().unwrap());
    if payload_len < (PJL_FOOTER_HEADER_LEN + PJL_TRAILER_LEN) as u32
        || payload_len.checked_add(8) != Some(total_skippable_len)
    {
        return Err(StoreError::StorageInconsistency(
            "corrupt pjl trailer lengths".to_owned(),
        ));
    }
    Ok(PjlTrailer {
        payload_len,
        total_skippable_len,
    })
}

pub fn decode_pjl_footer(skippable_frame: &[u8]) -> StoreResult<PjlFooter> {
    if skippable_frame.len() < 8 + PJL_FOOTER_HEADER_LEN + PJL_TRAILER_LEN {
        return Err(StoreError::StorageInconsistency("pjl footer frame too short".to_owned()));
    }
    let magic = u32::from_le_bytes(skippable_frame[0..4].try_into().unwrap());
    if magic != RFC8878_SKIPPABLE_MAGIC {
        return Err(StoreError::StorageInconsistency(format!(
            "invalid RFC 8878 skippable magic {magic:#010x}"
        )));
    }
    let payload_len = u32::from_le_bytes(skippable_frame[4..8].try_into().unwrap());
    let expected_frame_len = usize::try_from(payload_len)
        .ok()
        .and_then(|n| n.checked_add(8));
    if expected_frame_len != Some(skippable_frame.len()) {
        return Err(StoreError::StorageInconsistency(
            "pjl skippable frame length mismatch".to_owned(),
        ));
    }
    let trailer = decode_pjl_trailer(skippable_frame)?;
    if trailer.payload_len != payload_len {
        return Err(StoreError::StorageInconsistency(
            "pjl trailer payload_len mismatch".to_owned(),
        ));
    }

    let p = &skippable_frame[8..];
    if p[0..4] != PJL_FOOTER_MAGIC {
        return Err(StoreError::StorageInconsistency("invalid pjl footer magic".to_owned()));
    }
    let version = u16::from_le_bytes(p[4..6].try_into().unwrap());
    if version != 1 {
        return Err(StoreError::StorageInconsistency(format!(
            "unsupported pjl version {version}"
        )));
    }
    let flags = u16::from_le_bytes(p[6..8].try_into().unwrap());
    let start_off = u64::from_le_bytes(p[8..16].try_into().unwrap());
    let end_off = u64::from_le_bytes(p[16..24].try_into().unwrap());
    let start_seq = u32::from_le_bytes(p[24..28].try_into().unwrap());
    let line_count = u32::from_le_bytes(p[28..32].try_into().unwrap());
    let frame_count = u32::from_le_bytes(p[32..36].try_into().unwrap());

    let frame_count_usize = usize::try_from(frame_count)
        .map_err(|_| StoreError::StorageInconsistency("pjl frame_count exceeds usize".to_owned()))?;
    let line_count_usize = usize::try_from(line_count)
        .map_err(|_| StoreError::StorageInconsistency("pjl line_count exceeds usize".to_owned()))?;
    let frames_bytes = frame_count_usize
        .checked_mul(PJL_FRAME_DIR_ENTRY_LEN)
        .ok_or_else(|| StoreError::StorageInconsistency("pjl frame directory size overflow".to_owned()))?;
    let lines_bytes = line_count_usize
        .checked_mul(PJL_LINE_INDEX_ENTRY_LEN)
        .ok_or_else(|| StoreError::StorageInconsistency("pjl line index size overflow".to_owned()))?;

    let expected_payload = PJL_FOOTER_HEADER_LEN
        .checked_add(frames_bytes)
        .and_then(|n| n.checked_add(lines_bytes))
        .and_then(|n| n.checked_add(PJL_TRAILER_LEN))
        .ok_or_else(|| StoreError::StorageInconsistency("pjl footer size overflow".to_owned()))?;
    if expected_payload != p.len() {
        return Err(StoreError::StorageInconsistency(
            "pjl footer table sizes do not match payload_len".to_owned(),
        ));
    }

    let mut pos = PJL_FOOTER_HEADER_LEN;
    let mut frames = Vec::with_capacity(frame_count_usize.min(p.len() / PJL_FRAME_DIR_ENTRY_LEN));
    let mut prev_comp_end = 0u64;
    let mut prev_raw_end = 0u64;
    let mut expected_line_idx = 0u32;

    for _ in 0..frame_count {
        let comp_off = u64::from_le_bytes(p[pos..pos + 8].try_into().unwrap());
        let comp_len = u32::from_le_bytes(p[pos + 8..pos + 12].try_into().unwrap());
        let raw_off = u64::from_le_bytes(p[pos + 12..pos + 20].try_into().unwrap());
        let raw_len = u32::from_le_bytes(p[pos + 20..pos + 24].try_into().unwrap());
        let start_line_idx = u32::from_le_bytes(p[pos + 24..pos + 28].try_into().unwrap());
        let f_line_count = u32::from_le_bytes(p[pos + 28..pos + 32].try_into().unwrap());
        pos += PJL_FRAME_DIR_ENTRY_LEN;

        if comp_off < prev_comp_end
            || raw_off != prev_raw_end
            || start_line_idx != expected_line_idx
            || f_line_count == 0
        {
            return Err(StoreError::StorageInconsistency(
                "non-monotonic or invalid pjl frame directory".to_owned(),
            ));
        }
        prev_comp_end = comp_off
            .checked_add(u64::from(comp_len))
            .ok_or_else(|| StoreError::StorageInconsistency("comp_off overflow".to_owned()))?;
        prev_raw_end = raw_off
            .checked_add(u64::from(raw_len))
            .ok_or_else(|| StoreError::StorageInconsistency("raw_off overflow".to_owned()))?;
        expected_line_idx = expected_line_idx
            .checked_add(f_line_count)
            .ok_or_else(|| StoreError::StorageInconsistency("line_idx overflow".to_owned()))?;

        frames.push(FrameDirEntry {
            comp_off,
            comp_len,
            raw_off,
            raw_len,
            start_line_idx,
            line_count: f_line_count,
        });
    }

    if expected_line_idx != line_count || start_off.checked_add(prev_raw_end) != Some(end_off) {
        return Err(StoreError::StorageInconsistency(
            "pjl frame directory totals mismatch header".to_owned(),
        ));
    }

    let mut lines = Vec::with_capacity(line_count_usize.min(p.len() / PJL_LINE_INDEX_ENTRY_LEN));
    let mut sum_line_bytes = 0u64;
    for _ in 0..line_count {
        let arr: &[u8; PJL_LINE_INDEX_ENTRY_LEN] = p[pos..pos + PJL_LINE_INDEX_ENTRY_LEN]
            .try_into()
            .unwrap();
        let entry = LineIndexEntry::from_le_bytes(arr);
        pos += PJL_LINE_INDEX_ENTRY_LEN;
        let line_wire = u64::from(entry.line_len) + 1;
        sum_line_bytes = sum_line_bytes
            .checked_add(line_wire)
            .ok_or_else(|| StoreError::StorageInconsistency("pjl sum_line_bytes overflow".to_owned()))?;
        lines.push(entry);
    }
    if sum_line_bytes != prev_raw_end {
        return Err(StoreError::StorageInconsistency(
            "pjl line_index byte total mismatches raw_end".to_owned(),
        ));
    }

    Ok(PjlFooter {
        version,
        flags,
        start_off,
        end_off,
        start_seq,
        line_count,
        frames,
        lines,
    })
}

pub fn decode_pjl_footer_from_object(pjl_bytes: &[u8]) -> StoreResult<PjlFooter> {
    let trailer = decode_pjl_trailer(pjl_bytes)?;
    let total = usize::try_from(trailer.total_skippable_len)
        .map_err(|_| StoreError::StorageInconsistency("pjl trailer length exceeds usize".to_owned()))?;
    if pjl_bytes.len() < total {
        return Err(StoreError::StorageInconsistency(
            "pjl object shorter than trailer skippable length".to_owned(),
        ));
    }
    decode_pjl_footer(&pjl_bytes[pjl_bytes.len() - total..])
}

pub async fn fetch_pjl_footer(
    objs: &impl Objects,
    key: &str,
    object_size: u64,
) -> StoreResult<PjlFooter> {
    if object_size < (8 + PJL_FOOTER_HEADER_LEN + PJL_TRAILER_LEN) as u64 {
        return Err(StoreError::InvalidInput(format!(
            "pjl object {key} too small: {object_size} bytes"
        )));
    }
    let tail_start = object_size.saturating_sub(PJL_DEFAULT_TAIL_READ_BYTES);
    let suffix = objs.get_range(key, tail_start, object_size).await?;
    let trailer = decode_pjl_trailer(&suffix)?;
    let total = u64::from(trailer.total_skippable_len);
    if total > object_size {
        return Err(StoreError::StorageInconsistency(format!(
            "pjl footer length {total} exceeds object size {object_size}"
        )));
    }
    let suffix_len = u64::try_from(suffix.len())
        .map_err(|_| StoreError::Io(anyhow!("suffix length exceeds u64")))?;
    if suffix_len >= total {
        let total_usize = usize::try_from(total)
            .map_err(|_| StoreError::StorageInconsistency("pjl footer length exceeds usize".to_owned()))?;
        let start = suffix.len() - total_usize;
        decode_pjl_footer(&suffix[start..])
    } else {
        let frame_start = object_size - total;
        let frame = objs.get_range(key, frame_start, object_size).await?;
        decode_pjl_footer(&frame)
    }
}

pub fn plan_pjl_frames(
    footer: &PjlFooter,
    req_start_abs: u64,
    req_end_abs: u64,
) -> Option<(usize, usize)> {
    if req_end_abs <= req_start_abs
        || req_end_abs <= footer.start_off
        || req_start_abs >= footer.end_off
        || footer.frames.is_empty()
    {
        return None;
    }
    let rel_start = req_start_abs.saturating_sub(footer.start_off);
    let rel_end = req_end_abs.min(footer.end_off) - footer.start_off;
    if rel_end <= rel_start {
        return None;
    }
    let f_lo = footer
        .frames
        .partition_point(|f| f.raw_off.saturating_add(u64::from(f.raw_len)) <= rel_start);
    if f_lo >= footer.frames.len() {
        return None;
    }
    let f_hi_exclusive = footer.frames.partition_point(|f| f.raw_off < rel_end);
    if f_hi_exclusive <= f_lo {
        return None;
    }
    Some((f_lo, f_hi_exclusive - 1))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PjlFrameLineSpan {
    pub seq: u32,
    pub offset: u64,
    pub start: usize,
    pub end: usize,
}

/// One decompressed `.pjl` frame (`<= 256 KiB` normal) with verified zero-copy line spans.
#[derive(Clone, Debug)]
pub struct PjlDecodedFrame {
    pub frame_idx: usize,
    raw: Vec<u8>,
    spans: Vec<PjlFrameLineSpan>,
}

impl PjlDecodedFrame {
    #[inline]
    pub fn len(&self) -> usize {
        self.spans.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.spans.is_empty()
    }

    #[inline]
    pub fn raw_bytes(&self) -> &[u8] {
        &self.raw
    }

    #[inline]
    pub fn spans(&self) -> &[PjlFrameLineSpan] {
        &self.spans
    }

    #[inline]
    pub fn line_bytes(&self, idx: usize) -> Option<(u32, u64, &[u8])> {
        let s = self.spans.get(idx)?;
        Some((s.seq, s.offset, &self.raw[s.start..s.end]))
    }

    /// Moves the single decoded line out of this frame without copying when `spans.len() == 1`
    /// and the line starts at byte 0 (`RFC-009` §6.1 `4A.5`: zero `32 MiB` double-copy on single-line
    /// `/raw`, `/image`, and spill-hydration frames).
    pub fn into_single_line(mut self) -> Option<(u32, u64, Vec<u8>)> {
        if self.spans.len() != 1 {
            return None;
        }
        let s = self.spans[0];
        if s.start == 0 {
            self.raw.truncate(s.end);
            Some((s.seq, s.offset, self.raw))
        } else {
            Some((s.seq, s.offset, self.raw[s.start..s.end].to_vec()))
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = (u32, u64, &[u8])> + '_ {
        self.spans
            .iter()
            .map(|s| (s.seq, s.offset, &self.raw[s.start..s.end]))
    }
}

/// Decodes and integrity-checks a single `.pjl` frame (newline delimiters + `sha256_128`).
pub fn decode_single_frame(
    codec: &dyn ZstdCodec,
    footer: &PjlFooter,
    frame_idx: usize,
    comp_bytes: &[u8],
    seq_bounds: Option<(u32, u32)>,
    off_bounds: Option<(u64, u64)>,
) -> StoreResult<PjlDecodedFrame> {
    let _frame = footer
        .frames
        .get(frame_idx)
        .ok_or_else(|| StoreError::InvalidInput("pjl frame_idx out of bounds".to_owned()))?;
    let raw = codec.decompress(comp_bytes).map_err(|e| {
        StoreError::StorageInconsistency(format!("corrupt pjl frame {frame_idx} zstd payload: {e:#}"))
    })?;
    verify_decoded_frame(footer, frame_idx, raw, seq_bounds, off_bounds)
}

/// Integrity-checks an already-decompressed `.pjl` frame (raw length, newline delimiters, and
/// per-line `sha256_128`) and builds zero-copy line spans filtered by `seq_bounds`/`off_bounds`.
pub fn verify_decoded_frame(
    footer: &PjlFooter,
    frame_idx: usize,
    raw: Vec<u8>,
    seq_bounds: Option<(u32, u32)>,
    off_bounds: Option<(u64, u64)>,
) -> StoreResult<PjlDecodedFrame> {
    let frame: &FrameDirEntry = footer
        .frames
        .get(frame_idx)
        .ok_or_else(|| StoreError::InvalidInput("pjl frame_idx out of bounds".to_owned()))?;
    let raw_len = usize::try_from(frame.raw_len)
        .map_err(|_| StoreError::InvalidInput("frame raw_len exceeds usize".to_owned()))?;
    if raw.len() != raw_len {
        return Err(StoreError::StorageInconsistency(format!(
            "pjl frame decompressed length {} != expected {}",
            raw.len(),
            frame.raw_len
        )));
    }

    let start_idx = usize::try_from(frame.start_line_idx)
        .map_err(|_| StoreError::InvalidInput("frame start_line_idx exceeds usize".to_owned()))?;
    let line_count = usize::try_from(frame.line_count)
        .map_err(|_| StoreError::InvalidInput("frame line_count exceeds usize".to_owned()))?;
    let end_idx = start_idx
        .checked_add(line_count)
        .filter(|&e| e <= footer.lines.len())
        .ok_or_else(|| StoreError::InvalidInput("pjl frame line range out of bounds".to_owned()))?;

    let mut cursor = 0usize;
    let mut cur_abs_off = footer
        .start_off
        .checked_add(frame.raw_off)
        .ok_or_else(|| StoreError::InvalidInput("pjl cur_abs_off overflow".to_owned()))?;
    let mut spans = Vec::with_capacity(line_count);

    for (offset_in_frame, entry) in footer.lines[start_idx..end_idx].iter().enumerate() {
        let line_len = usize::try_from(entry.line_len)
            .map_err(|_| StoreError::InvalidInput("pjl line_len exceeds usize".to_owned()))?;
        let line_end = cursor
            .checked_add(line_len)
            .ok_or_else(|| StoreError::StorageInconsistency("pjl line_end overflow".to_owned()))?;
        let next_cursor = line_end
            .checked_add(1)
            .ok_or_else(|| StoreError::StorageInconsistency("pjl next_cursor overflow".to_owned()))?;
        if next_cursor > raw.len() || raw[line_end] != b'\n' {
            return Err(StoreError::StorageInconsistency(
                "pjl frame line delimiter mismatch".to_owned(),
            ));
        }
        let line_idx_u32 = u32::try_from(start_idx + offset_in_frame)
            .map_err(|_| StoreError::InvalidInput("pjl line index exceeds u32".to_owned()))?;
        let seq = footer
            .start_seq
            .checked_add(line_idx_u32)
            .ok_or_else(|| StoreError::InvalidInput("pjl seq overflow".to_owned()))?;
        let line_slice = &raw[cursor..line_end];
        if sha256_128(line_slice) != entry.sha256_128 {
            return Err(StoreError::StorageInconsistency(format!(
                "pjl line {seq} sha256_128 checksum mismatch"
            )));
        }

        let wire_len = u64::from(entry.line_len) + 1;
        let abs_end = cur_abs_off
            .checked_add(wire_len)
            .ok_or_else(|| StoreError::InvalidInput("pjl abs_off overflow".to_owned()))?;

        let seq_ok = seq_bounds.is_none_or(|(lo, hi)| seq >= lo && seq <= hi);
        let off_ok = off_bounds.is_none_or(|(lo, hi)| abs_end > lo && cur_abs_off < hi);
        if seq_ok && off_ok {
            spans.push(PjlFrameLineSpan {
                seq,
                offset: cur_abs_off,
                start: cursor,
                end: line_end,
            });
        }

        cursor = next_cursor;
        cur_abs_off = abs_end;
    }

    if cursor != raw.len() {
        return Err(StoreError::StorageInconsistency(
            "pjl frame trailing bytes after lines".to_owned(),
        ));
    }

    Ok(PjlDecodedFrame {
        frame_idx,
        raw,
        spans,
    })
}

pub fn decode_pjl_frame_range(
    codec: &dyn ZstdCodec,
    footer: &PjlFooter,
    f_lo: usize,
    f_hi: usize,
    coalesced_bytes: &[u8],
) -> StoreResult<Vec<PjlLine>> {
    if f_lo > f_hi || f_hi >= footer.frames.len() {
        return Err(StoreError::InvalidInput("invalid pjl frame range".to_owned()));
    }
    let base_comp_off = footer.frames[f_lo].comp_off;
    let mut out = Vec::new();
    for f_idx in f_lo..=f_hi {
        let frame = &footer.frames[f_idx];
        let rel_comp_start = usize::try_from(frame.comp_off - base_comp_off)
            .map_err(|_| StoreError::StorageInconsistency("frame comp_off overflow".to_owned()))?;
        let comp_len = usize::try_from(frame.comp_len)
            .map_err(|_| StoreError::StorageInconsistency("frame comp_len exceeds usize".to_owned()))?;
        let rel_comp_end = rel_comp_start
            .checked_add(comp_len)
            .ok_or_else(|| StoreError::StorageInconsistency("frame comp_end overflow".to_owned()))?;
        let slice = coalesced_bytes.get(rel_comp_start..rel_comp_end).ok_or_else(|| {
            StoreError::StorageInconsistency("coalesced pjl slice shorter than frame directory".to_owned())
        })?;
        let decoded = decode_single_frame(codec, footer, f_idx, slice, None, None)?;
        for (seq, offset, bytes) in decoded.iter() {
            out.push(PjlLine {
                seq,
                offset,
                bytes: bytes.to_vec(),
            });
        }
    }
    Ok(out)
}

/// Frame raw-length threshold above which `.pjl` frame readers upgrade their held `MemPermit`
/// to [`LARGE_FRAME_PERMIT_BYTES`] (`48 MiB`) before allocating the decoded frame buffer
/// (`RFC-009` §6.1 `4A.5`).
pub const LARGE_FRAME_THRESHOLD_BYTES: usize = 4 * 1024 * 1024;
/// Upgraded `MemPermit` reservation for `> 4 MiB` `.pjl` frames (`48 MiB`).
pub const LARGE_FRAME_PERMIT_BYTES: usize = 48 * 1024 * 1024;

#[inline]
pub fn upgrade_permit_for_frame(
    permit: Option<&mut crate::mem_cap::MemPermit>,
    raw_len: usize,
) -> StoreResult<()> {
    if raw_len > LARGE_FRAME_THRESHOLD_BYTES
        && let Some(p) = permit
    {
        p.try_upgrade_to(LARGE_FRAME_PERMIT_BYTES)?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn read_pjl_range(
    codec: &dyn ZstdCodec,
    objs: &impl Objects,
    key: &str,
    footer: &PjlFooter,
    req_start_abs: u64,
    req_end_abs: u64,
    permit: Option<&mut crate::mem_cap::MemPermit>,
) -> StoreResult<Vec<PjlLine>> {
    let Some((f_lo, f_hi)) = plan_pjl_frames(footer, req_start_abs, req_end_abs) else {
        return Ok(Vec::new());
    };
    let max_raw = footer.frames[f_lo..=f_hi]
        .iter()
        .map(|f| usize::try_from(f.raw_len).unwrap_or(usize::MAX))
        .max()
        .unwrap_or(0);
    let total_raw = footer.frames[f_lo..=f_hi]
        .iter()
        .fold(0usize, |acc, f| {
            acc.saturating_add(usize::try_from(f.raw_len).unwrap_or(usize::MAX))
        });
    upgrade_permit_for_frame(permit, max_raw.max(total_raw))?;
    let comp_start = footer.frames[f_lo].comp_off;
    let last = &footer.frames[f_hi];
    let comp_end = last
        .comp_off
        .checked_add(u64::from(last.comp_len))
        .ok_or_else(|| StoreError::StorageInconsistency("pjl comp_end overflow".to_owned()))?;
    let coalesced = objs.get_range(key, comp_start, comp_end).await?;
    let lines = decode_pjl_frame_range(codec, footer, f_lo, f_hi, &coalesced)?;
    Ok(lines
        .into_iter()
        .filter(|l| {
            let wire = u64::try_from(l.bytes.len())
                .ok()
                .and_then(|n| n.checked_add(1))
                .unwrap_or(u64::MAX);
            let line_end = l.offset.saturating_add(wire);
            line_end > req_start_abs && l.offset < req_end_abs
        })
        .collect())
}

pub fn verify_pjl_overlap(
    footer: &PjlFooter,
    batch_start_off: u64,
    incoming_lines: &[&[u8]],
) -> StoreResult<OverlapVerify> {
    if batch_start_off < footer.start_off || batch_start_off > footer.end_off {
        return Ok(OverlapVerify::Conflict {
            seq: footer.start_seq,
            offset: batch_start_off,
            reason: format!(
                "batch_start_off {batch_start_off} outside segment [{}, {}]",
                footer.start_off, footer.end_off
            ),
        });
    }

    let mut cur_off = footer.start_off;
    let mut start_idx = None;
    for (i, entry) in footer.lines.iter().enumerate() {
        if cur_off == batch_start_off {
            start_idx = Some(i);
            break;
        }
        cur_off = cur_off
            .checked_add(u64::from(entry.line_len) + 1)
            .ok_or_else(|| StoreError::InvalidInput("pjl overlap offset overflow".to_owned()))?;
        if cur_off > batch_start_off {
            return Ok(OverlapVerify::Conflict {
                seq: footer.start_seq.saturating_add(u32::try_from(i).unwrap_or(u32::MAX)),
                offset: batch_start_off,
                reason: "batch_start_off lands mid-line inside sealed segment".to_owned(),
            });
        }
    }
    if start_idx.is_none() && cur_off == batch_start_off {
        start_idx = Some(footer.lines.len());
    }
    let Some(start_idx) = start_idx else {
        return Ok(OverlapVerify::Conflict {
            seq: footer.start_seq,
            offset: batch_start_off,
            reason: "failed to align batch_start_off in segment".to_owned(),
        });
    };

    let overlap_count = (footer.lines.len() - start_idx).min(incoming_lines.len());
    let mut next_off = batch_start_off;
    for (i, incoming) in incoming_lines.iter().enumerate().take(overlap_count) {
        let entry = footer.lines[start_idx + i];
        let seq = footer
            .start_seq
            .saturating_add(u32::try_from(start_idx + i).unwrap_or(u32::MAX));
        if incoming.contains(&b'\n') {
            return Ok(OverlapVerify::Conflict {
                seq,
                offset: next_off,
                reason: "incoming line contains embedded newline".to_owned(),
            });
        }
        let Ok(entry_len) = usize::try_from(entry.line_len) else {
            return Ok(OverlapVerify::Conflict {
                seq,
                offset: next_off,
                reason: "sealed line exceeds addressable usize".to_owned(),
            });
        };
        if incoming.len() != entry_len || sha256_128(incoming) != entry.sha256_128 {
            return Ok(OverlapVerify::Conflict {
                seq,
                offset: next_off,
                reason: "incoming line differs from sealed segment".to_owned(),
            });
        }
        let wire_len = u64::try_from(incoming.len())
            .ok()
            .and_then(|n| n.checked_add(1))
            .ok_or_else(|| StoreError::PayloadTooLarge("incoming line length overflow".to_owned()))?;
        next_off = next_off
            .checked_add(wire_len)
            .ok_or_else(|| StoreError::InvalidInput("pjl next_off overflow".to_owned()))?;
    }

    let next_seq = footer
        .start_seq
        .checked_add(
            u32::try_from(start_idx + overlap_count)
                .map_err(|_| StoreError::InvalidInput("pjl next_seq exceeds u32".to_owned()))?,
        )
        .ok_or_else(|| StoreError::InvalidInput("pjl next_seq overflow".to_owned()))?;

    Ok(OverlapVerify::Matched {
        matched_lines: overlap_count,
        next_off,
        next_seq,
    })
}

/// Domain-blind reference to one sealed `.pjl` segment (`RFC-009` §3.2 seam 1). Domain crates
/// build it from their catalog rows with a checked (fail-closed on negative values) conversion.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PjlSegmentRef {
    pub start_off: u64,
    pub end_off: u64,
    pub object: String,
}

/// Verifies incoming lines that overlap `[batch_start_off, sealed_len)` across one or more
/// contiguous sealed segments using `.pjl` footer Range reads (`head_size` + `fetch_pjl_footer`).
pub async fn verify_segments_overlap(
    objs: &impl Objects,
    segments: &[PjlSegmentRef],
    batch_start_off: u64,
    sealed_len: u64,
    incoming_lines: &[&[u8]],
) -> StoreResult<OverlapVerify> {
    if incoming_lines.is_empty() || batch_start_off >= sealed_len {
        return Ok(OverlapVerify::Matched {
            matched_lines: 0,
            next_off: batch_start_off,
            next_seq: 0,
        });
    }

    let mut cur_off = batch_start_off;
    let mut line_idx = 0usize;
    let mut total_matched = 0usize;
    let mut last_seq = 0u32;

    while line_idx < incoming_lines.len() && cur_off < sealed_len {
        let Some(seg) = segments
            .iter()
            .find(|s| s.start_off <= cur_off && cur_off < s.end_off)
        else {
            return Ok(OverlapVerify::Conflict {
                seq: last_seq,
                offset: cur_off,
                reason: format!("no sealed segment covers overlap offset {cur_off}"),
            });
        };
        let (seg_start, seg_end) = (seg.start_off, seg.end_off);
        let footer = async {
            let size = objs.head_size(&seg.object).await?;
            fetch_pjl_footer(objs, &seg.object, size).await
        }
        .await
        .map_err(|e| match e {
            StoreError::NotFound(m) => {
                StoreError::Unavailable(format!("sealed segment object missing: {m}"))
            }
            other => other,
        })?;
        if footer.start_off != seg_start || footer.end_off != seg_end {
            return Err(StoreError::StorageInconsistency(format!(
                "sealed segment {} footer range [{}, {}) != catalog [{}, {})",
                seg.object, footer.start_off, footer.end_off, seg_start, seg_end
            )));
        }
        match verify_pjl_overlap(&footer, cur_off, &incoming_lines[line_idx..])? {
            c @ OverlapVerify::Conflict { .. } => return Ok(c),
            OverlapVerify::Matched {
                matched_lines,
                next_off,
                next_seq,
            } => {
                if matched_lines == 0 {
                    return Ok(OverlapVerify::Conflict {
                        seq: footer.start_seq,
                        offset: cur_off,
                        reason: "incoming line does not align with sealed segment boundary"
                            .to_owned(),
                    });
                }
                total_matched += matched_lines;
                line_idx += matched_lines;
                cur_off = next_off;
                last_seq = next_seq;
            }
        }
    }

    Ok(OverlapVerify::Matched {
        matched_lines: total_matched,
        next_off: cur_off,
        next_seq: last_seq,
    })
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;
    use crate::io::{NoopUploadIdSink, Objects, ZstdStreamDecoder, ZstdStreamEncoder};
    use crate::object_writer::SlabPool;
    use crate::test_support::MemoryObjects;

    struct RealZstd;

    struct RealStreamEncoder {
        enc: zstd::stream::raw::Encoder<'static>,
        scratch: Vec<u8>,
    }

    impl ZstdStreamEncoder for RealStreamEncoder {
        fn write_chunk(
            &mut self,
            raw: &[u8],
            out: &mut dyn FnMut(&[u8]) -> anyhow::Result<()>,
        ) -> anyhow::Result<()> {
            use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
            let mut in_buf = InBuffer::around(raw);
            while in_buf.pos < in_buf.src.len() {
                let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
                self.enc.run(&mut in_buf, &mut out_buf)?;
                if !out_buf.as_slice().is_empty() {
                    out(out_buf.as_slice())?;
                }
            }
            Ok(())
        }

        fn finish_into(
            mut self: Box<Self>,
            out: &mut dyn FnMut(&[u8]) -> anyhow::Result<()>,
        ) -> anyhow::Result<()> {
            use zstd::stream::raw::{Operation, OutBuffer};
            loop {
                let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
                let rem = self.enc.finish(&mut out_buf, true)?;
                if !out_buf.as_slice().is_empty() {
                    out(out_buf.as_slice())?;
                }
                if rem == 0 {
                    break;
                }
            }
            Ok(())
        }
    }

    struct RealStreamDecoder {
        dec: zstd::stream::raw::Decoder<'static>,
        scratch: Vec<u8>,
        started: bool,
        finished: bool,
    }

    impl ZstdStreamDecoder for RealStreamDecoder {
        fn feed(
            &mut self,
            comp: &[u8],
            out: &mut dyn FnMut(&[u8]) -> anyhow::Result<()>,
        ) -> anyhow::Result<()> {
            use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
            if comp.is_empty() {
                return Ok(());
            }
            if self.finished {
                anyhow::bail!("trailing bytes after zstd frame");
            }
            self.started = true;
            let mut in_buf = InBuffer::around(comp);
            while in_buf.pos < in_buf.src.len() {
                let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
                let hint = self.dec.run(&mut in_buf, &mut out_buf)?;
                if !out_buf.as_slice().is_empty() {
                    out(out_buf.as_slice())?;
                }
                if hint == 0 {
                    self.finished = true;
                    if in_buf.pos < in_buf.src.len() {
                        anyhow::bail!("trailing bytes after zstd frame");
                    }
                    break;
                }
            }
            Ok(())
        }

        fn finish(
            mut self: Box<Self>,
            out: &mut dyn FnMut(&[u8]) -> anyhow::Result<()>,
        ) -> anyhow::Result<()> {
            use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
            if !self.started {
                anyhow::bail!("truncated empty zstd stream");
            }
            while !self.finished {
                let mut in_buf = InBuffer::around(&[]);
                let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
                let hint = self.dec.run(&mut in_buf, &mut out_buf)?;
                if !out_buf.as_slice().is_empty() {
                    out(out_buf.as_slice())?;
                }
                if hint == 0 {
                    self.finished = true;
                    break;
                }
                if out_buf.as_slice().is_empty() {
                    anyhow::bail!("incomplete zstd frame");
                }
            }
            Ok(())
        }
    }

    impl ZstdCodec for RealZstd {
        fn compress(&self, raw: &[u8], level: i32) -> anyhow::Result<Vec<u8>> {
            Ok(zstd::bulk::compress(raw, level)?)
        }

        fn decompress(&self, frame: &[u8]) -> anyhow::Result<Vec<u8>> {
            Ok(zstd::stream::decode_all(frame)?)
        }

        fn new_stream_encoder(&self, level: i32) -> anyhow::Result<Box<dyn ZstdStreamEncoder>> {
            Ok(Box::new(RealStreamEncoder {
                enc: zstd::stream::raw::Encoder::new(level)?,
                scratch: vec![0u8; 64 * 1024],
            }))
        }

        fn new_stream_decoder(&self) -> anyhow::Result<Box<dyn ZstdStreamDecoder>> {
            Ok(Box::new(RealStreamDecoder {
                dec: zstd::stream::raw::Decoder::new()?,
                scratch: vec![0u8; 64 * 1024],
                started: false,
                finished: false,
            }))
        }
    }

    fn status(err: &StoreError) -> &'static str {
        match err {
            StoreError::PayloadTooLarge(_) => "too_large",
            StoreError::InvalidInput(_) => "bad_request",
            StoreError::StorageInconsistency(_) => "storage_inconsistency",
            StoreError::Unavailable(_) => "unavailable",
            StoreError::Conflict(_) => "conflict",
            _ => "other",
        }
    }

    #[tokio::test]
    async fn pjl_roundtrip_is_zstd_stream_identical_and_range_seekable() {
        let z = RealZstd;
        let line_a = vec![b'a'; 150_000];
        let line_b = vec![b'b'; 150_000];
        let line_c = b"{\"type\":\"message\",\"seq\":2}".to_vec();
        let lines: Vec<&[u8]> = vec![&line_a, &line_b, &line_c];

        let start_off = 1024u64;
        let pjl = encode_pjl(&z, start_off, 10, &lines).unwrap();

        // Standard zstd streaming decoder over the entire .pjl skips RFC 8878 skippable frame automatically!
        let decoded_jsonl = zstd::stream::decode_all(pjl.as_slice()).unwrap();
        let mut expected_jsonl = Vec::new();
        for l in &lines {
            expected_jsonl.extend_from_slice(l);
            expected_jsonl.push(b'\n');
        }
        assert_eq!(decoded_jsonl, expected_jsonl);

        // Footer verification: 2 frames (line_a in frame 0, line_b + line_c in frame 1)
        let footer = decode_pjl_footer_from_object(&pjl).unwrap();
        assert_eq!(footer.start_off, start_off);
        assert_eq!(footer.end_off, start_off + expected_jsonl.len() as u64);
        assert_eq!(footer.start_seq, 10);
        assert_eq!(footer.line_count, 3);
        assert_eq!(footer.frames.len(), 2);

        // Range read via Objects
        let objs = MemoryObjects::default();
        objs.put("seg.pjl", pjl.clone()).await.unwrap();
        let fetched_footer = fetch_pjl_footer(&objs, "seg.pjl", pjl.len() as u64)
            .await
            .unwrap();
        assert_eq!(fetched_footer, footer);

        let line_b_start = start_off + line_a.len() as u64 + 1;
        let range_lines = read_pjl_range(
            &z,
            &objs,
            "seg.pjl",
            &fetched_footer,
            line_b_start,
            footer.end_off,
            None,
        )
        .await
        .unwrap();
        assert_eq!(range_lines.len(), 2);
        assert_eq!(range_lines[0].seq, 11);
        assert_eq!(range_lines[0].offset, line_b_start);
        assert_eq!(range_lines[0].bytes, line_b);
        assert_eq!(range_lines[1].seq, 12);
        assert_eq!(range_lines[1].bytes, line_c);
    }

    #[test]
    fn pjl_oversized_single_line_and_limits_and_empty() {
        let z = RealZstd;

        // Empty segment
        let empty = encode_pjl(&z, 0, 0, &[]).unwrap();
        assert_eq!(zstd::stream::decode_all(empty.as_slice()).unwrap(), b"");
        let empty_footer = decode_pjl_footer_from_object(&empty).unwrap();
        assert_eq!(empty_footer.line_count, 0);
        assert_eq!(empty_footer.frames.len(), 0);

        // Single line > 256 KiB..=32 MiB gets its own dedicated frame
        let huge_line = vec![b'x'; 300_000];
        let small = b"{\"ok\":true}";
        let pjl = encode_pjl(&z, 0, 0, &[small, &huge_line, small]).unwrap();
        let footer = decode_pjl_footer_from_object(&pjl).unwrap();
        assert_eq!(footer.frames.len(), 3);
        assert_eq!(footer.frames[1].line_count, 1);
        assert_eq!(footer.frames[1].raw_len, 300_001);
        assert_eq!(
            zstd::stream::decode_all(pjl.as_slice()).unwrap().len(),
            small.len() + 1 + huge_line.len() + 1 + small.len() + 1
        );

        // > 32 MiB rejected with 413 PayloadTooLarge
        let too_big = vec![b'z'; PJL_MAX_LINE_BYTES];
        let err = encode_pjl(&z, 0, 0, &[&too_big]).unwrap_err();
        assert_eq!(status(&err), "too_large");

        // Embedded newline rejected
        let err = encode_pjl(&z, 0, 0, &[b"a\nb"]).unwrap_err();
        assert_eq!(status(&err), "bad_request");
    }

    #[test]
    fn pjl_checksum_corruption_and_overlap_verification() {
        let z = RealZstd;
        let l0 = b"{\"seq\":0}";
        let l1 = b"{\"seq\":1}";
        let mut pjl = encode_pjl(&z, 100, 5, &[l0, l1]).unwrap();
        let footer = decode_pjl_footer_from_object(&pjl).unwrap();

        // Exact overlap match + trailing new line
        let l2 = b"{\"seq\":2}";
        assert_eq!(
            verify_pjl_overlap(&footer, 100, &[l0, l1, l2]).unwrap(),
            OverlapVerify::Matched {
                matched_lines: 2,
                next_off: footer.end_off,
                next_seq: 7,
            }
        );

        // 1-byte mutation triggers Conflict
        let mut bad_l1 = l1.to_vec();
        bad_l1[7] = b'9';
        assert!(matches!(
            verify_pjl_overlap(&footer, 100, &[l0, &bad_l1]).unwrap(),
            OverlapVerify::Conflict { seq: 6, .. }
        ));

        // Mid-line start_off triggers Conflict
        assert!(matches!(
            verify_pjl_overlap(&footer, 103, &[l0]).unwrap(),
            OverlapVerify::Conflict { .. }
        ));

        // Corrupt sha256_128 in footer -> StorageInconsistency on decode
        let mut bad_footer = footer.clone();
        bad_footer.lines[0].sha256_128[0] ^= 0xff;
        let f = &bad_footer.frames[0];
        let slice = &pjl[f.comp_off as usize..(f.comp_off as usize + f.comp_len as usize)];
        let err = decode_pjl_frame_range(&z, &bad_footer, 0, 0, slice).unwrap_err();
        assert_eq!(status(&err), "storage_inconsistency");
        // Caller-supplied frame bounds stay InvalidInput.
        let err = decode_pjl_frame_range(&z, &footer, 1, 0, slice).unwrap_err();
        assert_eq!(status(&err), "bad_request");
        let _ = &mut pjl;
    }

    #[tokio::test]
    async fn pjl_multi_segment_overlap_and_corrupt_header_bounds() {
        let z = RealZstd;
        let objs = MemoryObjects::default();
        let l0 = b"{\"seq\":0}";
        let l1 = b"{\"seq\":1}";
        let l2 = b"{\"seq\":2}";
        let p1 = encode_pjl(&z, 0, 0, &[l0, l1]).unwrap();
        let f1 = decode_pjl_footer_from_object(&p1).unwrap();
        let p2 = encode_pjl(&z, f1.end_off, 2, &[l2]).unwrap();
        let f2 = decode_pjl_footer_from_object(&p2).unwrap();

        objs.put("u/default/seg1.pjl", p1).await.unwrap();
        objs.put("u/default/seg2.pjl", p2).await.unwrap();
        let segs = vec![
            PjlSegmentRef {
                start_off: f1.start_off,
                end_off: f1.end_off,
                object: "u/default/seg1.pjl".into(),
            },
            PjlSegmentRef {
                start_off: f2.start_off,
                end_off: f2.end_off,
                object: "u/default/seg2.pjl".into(),
            },
        ];

        let l3 = b"{\"seq\":3}";
        assert_eq!(
            verify_segments_overlap(&objs, &segs, 0, f2.end_off, &[l0, l1, l2, l3])
                .await
                .unwrap(),
            OverlapVerify::Matched {
                matched_lines: 3,
                next_off: f2.end_off,
                next_seq: 3,
            }
        );

        let mut bad_l2 = l2.to_vec();
        bad_l2[7] = b'8';
        assert!(matches!(
            verify_segments_overlap(&objs, &segs, 0, f2.end_off, &[l0, l1, &bad_l2])
                .await
                .unwrap(),
            OverlapVerify::Conflict { seq: 2, .. }
        ));

        // Corrupt huge frame_count in skippable payload -> Clean BadRequest error, no OOM panic.
        let mut corrupt = vec![0u8; 8 + PJL_FOOTER_HEADER_LEN + PJL_TRAILER_LEN];
        corrupt[0..4].copy_from_slice(&RFC8878_SKIPPABLE_MAGIC.to_le_bytes());
        let payload_len = (PJL_FOOTER_HEADER_LEN + PJL_TRAILER_LEN) as u32;
        corrupt[4..8].copy_from_slice(&payload_len.to_le_bytes());
        corrupt[8..12].copy_from_slice(&PJL_FOOTER_MAGIC);
        corrupt[12..14].copy_from_slice(&1u16.to_le_bytes());
        // Huge frame_count = u32::MAX
        corrupt[40..44].copy_from_slice(&u32::MAX.to_le_bytes());
        let total_len = corrupt.len() as u32;
        let tr_off = corrupt.len() - PJL_TRAILER_LEN;
        corrupt[tr_off..tr_off + 4].copy_from_slice(&payload_len.to_le_bytes());
        corrupt[tr_off + 4..tr_off + 8].copy_from_slice(&total_len.to_le_bytes());
        corrupt[tr_off + 8..tr_off + 12].copy_from_slice(&PJL_TRAILER_MAGIC);
        assert_eq!(status(&decode_pjl_footer(&corrupt).unwrap_err()), "storage_inconsistency");

        // A catalog segment whose object vanished is Unavailable (live stream), not NotFound.
        let missing = vec![PjlSegmentRef {
            start_off: 0,
            end_off: f1.end_off,
            object: "u/default/gone.pjl".into(),
        }];
        let err = verify_segments_overlap(&objs, &missing, 0, f1.end_off, &[l0])
            .await
            .unwrap_err();
        assert_eq!(status(&err), "unavailable");

        // Footer range disagreeing with the catalog is storage corruption.
        let skewed = vec![PjlSegmentRef {
            start_off: 0,
            end_off: f1.end_off + 1,
            object: "u/default/seg1.pjl".into(),
        }];
        let err = verify_segments_overlap(&objs, &skewed, 0, f1.end_off, &[l0])
            .await
            .unwrap_err();
        assert_eq!(status(&err), "storage_inconsistency");
    }

    #[test]
    fn corrupt_line_index_trailer_and_footer_are_storage_inconsistency() {
        let z = RealZstd;
        assert_eq!(status(&decode_line_index(&[0u8; 7]).unwrap_err()), "storage_inconsistency");
        assert_eq!(status(&decode_pjl_trailer(&[0u8; 3]).unwrap_err()), "storage_inconsistency");
        let pjl = encode_pjl(&z, 0, 0, &[b"{\"a\":1}"]).unwrap();
        let mut bad_trailer = pjl.clone();
        let n = bad_trailer.len();
        bad_trailer[n - 1] ^= 0xff;
        assert_eq!(
            status(&decode_pjl_footer_from_object(&bad_trailer).unwrap_err()),
            "storage_inconsistency"
        );
        let mut bad_magic = pjl.clone();
        let footer = decode_pjl_footer_from_object(&pjl).unwrap();
        let comp_end = footer.frames[0].comp_off as usize + footer.frames[0].comp_len as usize;
        bad_magic[comp_end + 8] ^= 0xff; // PJL1 footer magic
        assert_eq!(
            status(&decode_pjl_footer_from_object(&bad_magic).unwrap_err()),
            "storage_inconsistency"
        );
        // Corrupt compressed frame bytes.
        let err = decode_single_frame(&z, &footer, 0, b"not zstd", None, None).unwrap_err();
        assert_eq!(status(&err), "storage_inconsistency");
        // Caller-supplied out-of-range frame index stays InvalidInput.
        let err = decode_single_frame(&z, &footer, 9, &pjl[..comp_end], None, None).unwrap_err();
        assert_eq!(status(&err), "bad_request");
    }

    #[tokio::test]
    async fn streaming_pjl_writer_matches_encode_pjl_and_awaits_sink() {
        let z = RealZstd;
        let objs = MemoryObjects::default();
        let lines: Vec<Vec<u8>> = (0..64).map(|i| format!("{{\"i\":{i}}}").into_bytes()).collect();
        let refs: Vec<&[u8]> = lines.iter().map(Vec::as_slice).collect();
        let expected = encode_pjl(&z, 7, 3, &refs).unwrap();
        let pool = SlabPool::new(1);
        let mut w = StreamingPjlWriter::new(BufferedObjectWriter::new("seg.pjl", &pool), 7, 3);
        for l in &refs {
            w.push_line::<_, StoreError, _>(&objs, &z, l, &NoopUploadIdSink).await.unwrap();
        }
        let (bytes, end_off, count) = w.finish::<_, StoreError, _>(&objs, &z, &NoopUploadIdSink).await.unwrap();
        assert_eq!(count, 64);
        assert_eq!(bytes, expected.len() as u64);
        assert_eq!(end_off, decode_pjl_footer_from_object(&expected).unwrap().end_off);
        assert_eq!(objs.get_all("seg.pjl").await.unwrap(), expected);
    }

    #[tokio::test]
    async fn streaming_pjl_writer_push_passthrough_flushes_pending_raw_and_roundtrips() {
        let z = RealZstd;
        let objs = MemoryObjects::default();
        let pool = SlabPool::new(1);

        // Source staged object containing one oversized (> 256 KiB) line.
        let big_line = format!("{{\"big\":\"{}\"}}", "B".repeat(320_000)).into_bytes();
        let src_pjl = encode_pjl(&z, 0, 0, &[&big_line]).unwrap();
        let src_footer = decode_pjl_footer_from_object(&src_pjl).unwrap();
        assert_eq!(src_footer.frames.len(), 1);
        assert_eq!(src_footer.frames[0].line_count, 1);
        objs.put("staged.pjl", src_pjl).await.unwrap();

        let line0 = b"{\"seq\":10,\"msg\":\"before-1\"}";
        let line1 = b"{\"seq\":11,\"msg\":\"before-2\"}";
        let line3 = b"{\"seq\":13,\"msg\":\"after\"}";

        let mut w = StreamingPjlWriter::new(BufferedObjectWriter::new("dst.pjl", &pool), 500, 10);
        // Push two small lines so `pending_raw` is non-empty before passthrough.
        w.push_line::<_, StoreError, _>(&objs, &z, line0, &NoopUploadIdSink)
            .await
            .unwrap();
        w.push_line::<_, StoreError, _>(&objs, &z, line1, &NoopUploadIdSink)
            .await
            .unwrap();
        // Passthrough must flush `pending_raw` first, then stream-copy the compressed frame.
        w.push_passthrough_frame::<_, StoreError, _>(
            &objs,
            &z,
            "staged.pjl",
            src_footer.frames[0].comp_off,
            src_footer.frames[0].comp_len,
            src_footer.lines[0],
            &NoopUploadIdSink,
        )
        .await
        .unwrap();
        // Push another normal line after passthrough.
        w.push_line::<_, StoreError, _>(&objs, &z, line3, &NoopUploadIdSink)
            .await
            .unwrap();

        let (pjl_bytes, end_off, line_count) = w
            .finish::<_, StoreError, _>(&objs, &z, &NoopUploadIdSink)
            .await
            .unwrap();
        assert_eq!(line_count, 4);
        let expected_raw_len =
            (line0.len() + 1 + line1.len() + 1 + big_line.len() + 1 + line3.len() + 1) as u64;
        assert_eq!(end_off, 500 + expected_raw_len);

        let dst_bytes = objs.get_all("dst.pjl").await.unwrap();
        assert_eq!(dst_bytes.len() as u64, pjl_bytes);
        let dst_footer = decode_pjl_footer_from_object(&dst_bytes).unwrap();
        assert_eq!(dst_footer.frames.len(), 3);
        assert_eq!(dst_footer.frames[0].start_line_idx, 0);
        assert_eq!(dst_footer.frames[0].line_count, 2);
        assert_eq!(dst_footer.frames[1].start_line_idx, 2);
        assert_eq!(dst_footer.frames[1].line_count, 1);
        assert_eq!(dst_footer.frames[1].comp_len, src_footer.frames[0].comp_len);
        assert_eq!(dst_footer.frames[2].start_line_idx, 3);
        assert_eq!(dst_footer.frames[2].line_count, 1);

        let decoded = read_pjl_range(&z, &objs, "dst.pjl", &dst_footer, 500, end_off, None)
            .await
            .unwrap();
        assert_eq!(decoded.len(), 4);
        assert_eq!(decoded[0].seq, 10);
        assert_eq!(decoded[0].bytes, line0);
        assert_eq!(decoded[1].seq, 11);
        assert_eq!(decoded[1].bytes, line1);
        assert_eq!(decoded[2].seq, 12);
        assert_eq!(decoded[2].bytes, big_line);
        assert_eq!(decoded[3].seq, 13);
        assert_eq!(decoded[3].bytes, line3);

        // Missing source object maps to StoreError::NotFound (for SealRetryConcurrent).
        let mut w2 = StreamingPjlWriter::new(BufferedObjectWriter::new("dst2.pjl", &pool), 0, 0);
        let err = w2
            .push_passthrough_frame::<_, StoreError, _>(
                &objs,
                &z,
                "missing.pjl",
                0,
                16,
                src_footer.lines[0],
                &NoopUploadIdSink,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, StoreError::NotFound(_)));
    }
}
