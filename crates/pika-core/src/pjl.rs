use anyhow::anyhow;

use crate::catalog::SegmentRow;
use crate::object_writer::BufferedObjectWriter;
use crate::traits::{Objects, ZstdCodec};
use crate::util::sha256_128;
use crate::{CoreError, CoreResult, ObjectsError};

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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LineIndexEntry {
    pub line_len: u32,
    pub sha256_128: [u8; 16],
}

impl LineIndexEntry {
    pub fn from_line(line: &[u8]) -> CoreResult<Self> {
        if line.contains(&b'\n') {
            return Err(CoreError::BadRequest(
                "jsonl line must not contain embedded newline".to_owned(),
            ));
        }
        let wire_len = line
            .len()
            .checked_add(1)
            .ok_or_else(|| CoreError::PayloadTooLarge("line length overflow".to_owned()))?;
        if wire_len > PJL_MAX_LINE_BYTES {
            return Err(CoreError::PayloadTooLarge(format!(
                "line length {wire_len} exceeds {PJL_MAX_LINE_BYTES} byte limit"
            )));
        }
        let line_len = u32::try_from(line.len())
            .map_err(|_| CoreError::PayloadTooLarge("line length exceeds u32".to_owned()))?;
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

pub fn encode_line_index(entries: &[LineIndexEntry]) -> CoreResult<Vec<u8>> {
    let cap = entries
        .len()
        .checked_mul(PJL_LINE_INDEX_ENTRY_LEN)
        .ok_or_else(|| CoreError::PayloadTooLarge("line_index size overflow".to_owned()))?;
    let mut out = Vec::with_capacity(cap);
    for entry in entries {
        out.extend_from_slice(&entry.to_le_bytes());
    }
    Ok(out)
}

pub fn decode_line_index(bytes: &[u8]) -> CoreResult<Vec<LineIndexEntry>> {
    if !bytes.len().is_multiple_of(PJL_LINE_INDEX_ENTRY_LEN) {
        return Err(CoreError::BadRequest(format!(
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

pub fn encode_pjl(
    codec: &dyn ZstdCodec,
    start_off: u64,
    start_seq: u32,
    lines: &[&[u8]],
) -> CoreResult<Vec<u8>> {
    let mut line_entries = Vec::with_capacity(lines.len());
    let mut frames = Vec::new();
    let mut out = Vec::new();

    let mut pending_raw = Vec::new();
    let mut pending_start_raw_off: u64 = 0;
    let mut pending_start_line_idx: u32 = 0;
    let mut pending_line_count: u32 = 0;
    let mut total_raw_off: u64 = 0;

    let flush_frame = |pending_raw: &mut Vec<u8>,
                       pending_start_raw_off: u64,
                       pending_start_line_idx: u32,
                       pending_line_count: u32,
                       out: &mut Vec<u8>,
                       frames: &mut Vec<FrameDirEntry>|
     -> CoreResult<()> {
        if pending_raw.is_empty() {
            return Ok(());
        }
        let comp_off = u64::try_from(out.len())
            .map_err(|_| CoreError::Internal(anyhow!("pjl output offset overflow")))?;
        let compressed = codec.compress(pending_raw, PJL_ZSTD_LEVEL)?;
        let comp_len = u32::try_from(compressed.len())
            .map_err(|_| CoreError::PayloadTooLarge("compressed pjl frame exceeds u32".to_owned()))?;
        let raw_len = u32::try_from(pending_raw.len())
            .map_err(|_| CoreError::PayloadTooLarge("raw pjl frame exceeds u32".to_owned()))?;
        out.extend_from_slice(&compressed);
        frames.push(FrameDirEntry {
            comp_off,
            comp_len,
            raw_off: pending_start_raw_off,
            raw_len,
            start_line_idx: pending_start_line_idx,
            line_count: pending_line_count,
        });
        pending_raw.clear();
        Ok(())
    };

    for (idx, &line) in lines.iter().enumerate() {
        let entry = LineIndexEntry::from_line(line)?;
        line_entries.push(entry);
        let wire_len = line
            .len()
            .checked_add(1)
            .ok_or_else(|| CoreError::PayloadTooLarge("line wire_len overflow".to_owned()))?;
        let wire_len_u64 = u64::try_from(wire_len)
            .map_err(|_| CoreError::PayloadTooLarge("line wire_len u64 overflow".to_owned()))?;

        let projected_raw = pending_raw
            .len()
            .checked_add(wire_len)
            .ok_or_else(|| CoreError::PayloadTooLarge("pjl frame raw len overflow".to_owned()))?;
        if !pending_raw.is_empty() && projected_raw > PJL_FRAME_TARGET_BYTES {
            flush_frame(
                &mut pending_raw,
                pending_start_raw_off,
                pending_start_line_idx,
                pending_line_count,
                &mut out,
                &mut frames,
            )?;
            pending_start_raw_off = total_raw_off;
            pending_start_line_idx = u32::try_from(idx)
                .map_err(|_| CoreError::PayloadTooLarge("line index exceeds u32".to_owned()))?;
            pending_line_count = 0;
        }

        pending_raw.extend_from_slice(line);
        pending_raw.push(b'\n');
        pending_line_count = pending_line_count
            .checked_add(1)
            .ok_or_else(|| CoreError::PayloadTooLarge("frame line count exceeds u32".to_owned()))?;
        total_raw_off = total_raw_off
            .checked_add(wire_len_u64)
            .ok_or_else(|| CoreError::PayloadTooLarge("pjl total_raw_off overflow".to_owned()))?;

        if pending_raw.len() > PJL_FRAME_TARGET_BYTES {
            flush_frame(
                &mut pending_raw,
                pending_start_raw_off,
                pending_start_line_idx,
                pending_line_count,
                &mut out,
                &mut frames,
            )?;
            pending_start_raw_off = total_raw_off;
            pending_start_line_idx = idx
                .checked_add(1)
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| CoreError::PayloadTooLarge("line index exceeds u32".to_owned()))?;
            pending_line_count = 0;
        }
    }

    flush_frame(
        &mut pending_raw,
        pending_start_raw_off,
        pending_start_line_idx,
        pending_line_count,
        &mut out,
        &mut frames,
    )?;

    let end_off = start_off
        .checked_add(total_raw_off)
        .ok_or_else(|| CoreError::BadRequest("pjl end_off overflow".to_owned()))?;
    let line_count = u32::try_from(line_entries.len())
        .map_err(|_| CoreError::PayloadTooLarge("line count exceeds u32".to_owned()))?;
    let frame_count = u32::try_from(frames.len())
        .map_err(|_| CoreError::PayloadTooLarge("frame count exceeds u32".to_owned()))?;

    let frames_bytes = frames
        .len()
        .checked_mul(PJL_FRAME_DIR_ENTRY_LEN)
        .ok_or_else(|| CoreError::PayloadTooLarge("pjl frame directory size overflow".to_owned()))?;
    let lines_bytes = line_entries
        .len()
        .checked_mul(PJL_LINE_INDEX_ENTRY_LEN)
        .ok_or_else(|| CoreError::PayloadTooLarge("pjl line index size overflow".to_owned()))?;
    let payload_len_usize = PJL_FOOTER_HEADER_LEN
        .checked_add(frames_bytes)
        .and_then(|n| n.checked_add(lines_bytes))
        .and_then(|n| n.checked_add(PJL_TRAILER_LEN))
        .ok_or_else(|| CoreError::PayloadTooLarge("pjl skippable footer size overflow".to_owned()))?;
    let payload_len = u32::try_from(payload_len_usize)
        .map_err(|_| CoreError::PayloadTooLarge("pjl skippable footer exceeds 4 GiB".to_owned()))?;
    let total_skippable_len = payload_len
        .checked_add(8)
        .ok_or_else(|| CoreError::PayloadTooLarge("pjl skippable frame exceeds 4 GiB".to_owned()))?;

    out.extend_from_slice(&RFC8878_SKIPPABLE_MAGIC.to_le_bytes());
    out.extend_from_slice(&payload_len.to_le_bytes());

    // 36-byte header
    out.extend_from_slice(&PJL_FOOTER_MAGIC);
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&start_off.to_le_bytes());
    out.extend_from_slice(&end_off.to_le_bytes());
    out.extend_from_slice(&start_seq.to_le_bytes());
    out.extend_from_slice(&line_count.to_le_bytes());
    out.extend_from_slice(&frame_count.to_le_bytes());

    // Frame directory (32 bytes each)
    for f in &frames {
        out.extend_from_slice(&f.comp_off.to_le_bytes());
        out.extend_from_slice(&f.comp_len.to_le_bytes());
        out.extend_from_slice(&f.raw_off.to_le_bytes());
        out.extend_from_slice(&f.raw_len.to_le_bytes());
        out.extend_from_slice(&f.start_line_idx.to_le_bytes());
        out.extend_from_slice(&f.line_count.to_le_bytes());
    }

    // Line integrity table (20 bytes each)
    for l in &line_entries {
        out.extend_from_slice(&l.to_le_bytes());
    }

    // 12-byte tail trailer
    out.extend_from_slice(&payload_len.to_le_bytes());
    out.extend_from_slice(&total_skippable_len.to_le_bytes());
    out.extend_from_slice(&PJL_TRAILER_MAGIC);

    Ok(out)
}

/// Streaming `.pjl` encoder backed by [`BufferedObjectWriter`] (`RFC-007` §3.2.1).
/// Produces byte-for-byte identical `.pjl` objects to [`encode_pjl`] while keeping at most
/// one `256 KiB` raw frame + one `5 MiB` reusable slab in memory.
pub struct StreamingPjlWriter {
    writer: BufferedObjectWriter,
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

impl StreamingPjlWriter {
    pub fn new(writer: BufferedObjectWriter, start_off: u64, start_seq: u32) -> Self {
        Self {
            writer,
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

    async fn flush_pending_frame<O, F>(
        &mut self,
        objs: &O,
        codec: &dyn ZstdCodec,
        on_upload_id: &mut F,
    ) -> CoreResult<()>
    where
        O: Objects,
        F: FnMut(&str) -> CoreResult<()>,
    {
        if self.pending_raw.is_empty() {
            return Ok(());
        }
        let comp_off = self.writer.bytes_written();
        let compressed = codec.compress(&self.pending_raw, PJL_ZSTD_LEVEL)?;
        let comp_len = u32::try_from(compressed.len())
            .map_err(|_| CoreError::PayloadTooLarge("compressed pjl frame exceeds u32".to_owned()))?;
        let raw_len = u32::try_from(self.pending_raw.len())
            .map_err(|_| CoreError::PayloadTooLarge("raw pjl frame exceeds u32".to_owned()))?;
        self.writer.write(objs, &compressed, on_upload_id).await?;
        drop(compressed);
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
        Ok(())
    }

    pub async fn push_line<O, F>(
        &mut self,
        objs: &O,
        codec: &dyn ZstdCodec,
        line: &[u8],
        on_upload_id: &mut F,
    ) -> CoreResult<LineIndexEntry>
    where
        O: Objects,
        F: FnMut(&str) -> CoreResult<()>,
    {
        let idx = self.line_entries.len();
        let entry = LineIndexEntry::from_line(line)?;
        self.line_entries.push(entry);

        let wire_len = line
            .len()
            .checked_add(1)
            .ok_or_else(|| CoreError::PayloadTooLarge("line wire_len overflow".to_owned()))?;
        let wire_len_u64 = u64::try_from(wire_len)
            .map_err(|_| CoreError::PayloadTooLarge("line wire_len u64 overflow".to_owned()))?;

        let projected_raw = self
            .pending_raw
            .len()
            .checked_add(wire_len)
            .ok_or_else(|| CoreError::PayloadTooLarge("pjl frame raw len overflow".to_owned()))?;
        if !self.pending_raw.is_empty() && projected_raw > PJL_FRAME_TARGET_BYTES {
            self.flush_pending_frame(objs, codec, on_upload_id).await?;
            self.pending_start_raw_off = self.total_raw_off;
            self.pending_start_line_idx = u32::try_from(idx)
                .map_err(|_| CoreError::PayloadTooLarge("line index exceeds u32".to_owned()))?;
            self.pending_line_count = 0;
        }

        self.pending_raw.extend_from_slice(line);
        self.pending_raw.push(b'\n');
        self.pending_line_count = self
            .pending_line_count
            .checked_add(1)
            .ok_or_else(|| CoreError::PayloadTooLarge("frame line count exceeds u32".to_owned()))?;
        self.total_raw_off = self
            .total_raw_off
            .checked_add(wire_len_u64)
            .ok_or_else(|| CoreError::PayloadTooLarge("pjl total_raw_off overflow".to_owned()))?;

        if self.pending_raw.len() > PJL_FRAME_TARGET_BYTES {
            self.flush_pending_frame(objs, codec, on_upload_id).await?;
            self.pending_start_raw_off = self.total_raw_off;
            self.pending_start_line_idx = idx
                .checked_add(1)
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| CoreError::PayloadTooLarge("line index exceeds u32".to_owned()))?;
            self.pending_line_count = 0;
        }
        Ok(entry)
    }

    pub async fn finish<O, F>(
        mut self,
        objs: &O,
        codec: &dyn ZstdCodec,
        on_upload_id: &mut F,
    ) -> CoreResult<(u64, u64, u32)>
    where
        O: Objects,
        F: FnMut(&str) -> CoreResult<()>,
    {
        self.flush_pending_frame(objs, codec, on_upload_id).await?;
        self.pending_raw = Vec::new();

        let end_off = self
            .start_off
            .checked_add(self.total_raw_off)
            .ok_or_else(|| CoreError::BadRequest("pjl end_off overflow".to_owned()))?;
        let line_count = u32::try_from(self.line_entries.len())
            .map_err(|_| CoreError::PayloadTooLarge("line count exceeds u32".to_owned()))?;
        let frame_count = u32::try_from(self.frames.len())
            .map_err(|_| CoreError::PayloadTooLarge("frame count exceeds u32".to_owned()))?;

        let frames_bytes = self
            .frames
            .len()
            .checked_mul(PJL_FRAME_DIR_ENTRY_LEN)
            .ok_or_else(|| {
                CoreError::PayloadTooLarge("pjl frame directory size overflow".to_owned())
            })?;
        let lines_bytes = self
            .line_entries
            .len()
            .checked_mul(PJL_LINE_INDEX_ENTRY_LEN)
            .ok_or_else(|| CoreError::PayloadTooLarge("pjl line index size overflow".to_owned()))?;
        let payload_len_usize = PJL_FOOTER_HEADER_LEN
            .checked_add(frames_bytes)
            .and_then(|n| n.checked_add(lines_bytes))
            .and_then(|n| n.checked_add(PJL_TRAILER_LEN))
            .ok_or_else(|| {
                CoreError::PayloadTooLarge("pjl skippable footer size overflow".to_owned())
            })?;
        let payload_len = u32::try_from(payload_len_usize)
            .map_err(|_| CoreError::PayloadTooLarge("pjl skippable footer exceeds 4 GiB".to_owned()))?;
        let total_skippable_len = payload_len
            .checked_add(8)
            .ok_or_else(|| CoreError::PayloadTooLarge("pjl skippable frame exceeds 4 GiB".to_owned()))?;

        let mut footer = Vec::with_capacity(8 + payload_len_usize);
        footer.extend_from_slice(&RFC8878_SKIPPABLE_MAGIC.to_le_bytes());
        footer.extend_from_slice(&payload_len.to_le_bytes());
        footer.extend_from_slice(&PJL_FOOTER_MAGIC);
        footer.extend_from_slice(&1u16.to_le_bytes());
        footer.extend_from_slice(&0u16.to_le_bytes());
        footer.extend_from_slice(&self.start_off.to_le_bytes());
        footer.extend_from_slice(&end_off.to_le_bytes());
        footer.extend_from_slice(&self.start_seq.to_le_bytes());
        footer.extend_from_slice(&line_count.to_le_bytes());
        footer.extend_from_slice(&frame_count.to_le_bytes());
        for f in &self.frames {
            footer.extend_from_slice(&f.comp_off.to_le_bytes());
            footer.extend_from_slice(&f.comp_len.to_le_bytes());
            footer.extend_from_slice(&f.raw_off.to_le_bytes());
            footer.extend_from_slice(&f.raw_len.to_le_bytes());
            footer.extend_from_slice(&f.start_line_idx.to_le_bytes());
            footer.extend_from_slice(&f.line_count.to_le_bytes());
        }
        for l in &self.line_entries {
            footer.extend_from_slice(&l.to_le_bytes());
        }
        footer.extend_from_slice(&payload_len.to_le_bytes());
        footer.extend_from_slice(&total_skippable_len.to_le_bytes());
        footer.extend_from_slice(&PJL_TRAILER_MAGIC);

        self.writer.write(objs, &footer, on_upload_id).await?;
        drop(footer);
        let pjl_bytes = self.writer.finish(objs).await?;
        Ok((pjl_bytes, end_off, line_count))
    }

    pub async fn abort<O: Objects>(self, objs: &O) -> CoreResult<()> {
        self.writer.abort(objs).await
    }
}

pub fn decode_pjl_trailer(tail: &[u8]) -> CoreResult<PjlTrailer> {
    if tail.len() < PJL_TRAILER_LEN {
        return Err(CoreError::BadRequest(format!(
            "pjl trailer too short: {} bytes",
            tail.len()
        )));
    }
    let t = &tail[tail.len() - PJL_TRAILER_LEN..];
    if t[8..12] != PJL_TRAILER_MAGIC {
        return Err(CoreError::BadRequest("invalid pjl trailer magic".to_owned()));
    }
    let payload_len = u32::from_le_bytes(t[0..4].try_into().unwrap());
    let total_skippable_len = u32::from_le_bytes(t[4..8].try_into().unwrap());
    if payload_len < (PJL_FOOTER_HEADER_LEN + PJL_TRAILER_LEN) as u32
        || payload_len.checked_add(8) != Some(total_skippable_len)
    {
        return Err(CoreError::BadRequest(
            "corrupt pjl trailer lengths".to_owned(),
        ));
    }
    Ok(PjlTrailer {
        payload_len,
        total_skippable_len,
    })
}

pub fn decode_pjl_footer(skippable_frame: &[u8]) -> CoreResult<PjlFooter> {
    if skippable_frame.len() < 8 + PJL_FOOTER_HEADER_LEN + PJL_TRAILER_LEN {
        return Err(CoreError::BadRequest("pjl footer frame too short".to_owned()));
    }
    let magic = u32::from_le_bytes(skippable_frame[0..4].try_into().unwrap());
    if magic != RFC8878_SKIPPABLE_MAGIC {
        return Err(CoreError::BadRequest(format!(
            "invalid RFC 8878 skippable magic {magic:#010x}"
        )));
    }
    let payload_len = u32::from_le_bytes(skippable_frame[4..8].try_into().unwrap());
    let expected_frame_len = usize::try_from(payload_len)
        .ok()
        .and_then(|n| n.checked_add(8));
    if expected_frame_len != Some(skippable_frame.len()) {
        return Err(CoreError::BadRequest(
            "pjl skippable frame length mismatch".to_owned(),
        ));
    }
    let trailer = decode_pjl_trailer(skippable_frame)?;
    if trailer.payload_len != payload_len {
        return Err(CoreError::BadRequest(
            "pjl trailer payload_len mismatch".to_owned(),
        ));
    }

    let p = &skippable_frame[8..];
    if p[0..4] != PJL_FOOTER_MAGIC {
        return Err(CoreError::BadRequest("invalid pjl footer magic".to_owned()));
    }
    let version = u16::from_le_bytes(p[4..6].try_into().unwrap());
    if version != 1 {
        return Err(CoreError::BadRequest(format!(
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
        .map_err(|_| CoreError::BadRequest("pjl frame_count exceeds usize".to_owned()))?;
    let line_count_usize = usize::try_from(line_count)
        .map_err(|_| CoreError::BadRequest("pjl line_count exceeds usize".to_owned()))?;
    let frames_bytes = frame_count_usize
        .checked_mul(PJL_FRAME_DIR_ENTRY_LEN)
        .ok_or_else(|| CoreError::BadRequest("pjl frame directory size overflow".to_owned()))?;
    let lines_bytes = line_count_usize
        .checked_mul(PJL_LINE_INDEX_ENTRY_LEN)
        .ok_or_else(|| CoreError::BadRequest("pjl line index size overflow".to_owned()))?;

    let expected_payload = PJL_FOOTER_HEADER_LEN
        .checked_add(frames_bytes)
        .and_then(|n| n.checked_add(lines_bytes))
        .and_then(|n| n.checked_add(PJL_TRAILER_LEN))
        .ok_or_else(|| CoreError::BadRequest("pjl footer size overflow".to_owned()))?;
    if expected_payload != p.len() {
        return Err(CoreError::BadRequest(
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
            return Err(CoreError::BadRequest(
                "non-monotonic or invalid pjl frame directory".to_owned(),
            ));
        }
        prev_comp_end = comp_off
            .checked_add(u64::from(comp_len))
            .ok_or_else(|| CoreError::BadRequest("comp_off overflow".to_owned()))?;
        prev_raw_end = raw_off
            .checked_add(u64::from(raw_len))
            .ok_or_else(|| CoreError::BadRequest("raw_off overflow".to_owned()))?;
        expected_line_idx = expected_line_idx
            .checked_add(f_line_count)
            .ok_or_else(|| CoreError::BadRequest("line_idx overflow".to_owned()))?;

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
        return Err(CoreError::BadRequest(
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
            .ok_or_else(|| CoreError::BadRequest("pjl sum_line_bytes overflow".to_owned()))?;
        lines.push(entry);
    }
    if sum_line_bytes != prev_raw_end {
        return Err(CoreError::BadRequest(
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

pub fn decode_pjl_footer_from_object(pjl_bytes: &[u8]) -> CoreResult<PjlFooter> {
    let trailer = decode_pjl_trailer(pjl_bytes)?;
    let total = usize::try_from(trailer.total_skippable_len)
        .map_err(|_| CoreError::BadRequest("pjl trailer length exceeds usize".to_owned()))?;
    if pjl_bytes.len() < total {
        return Err(CoreError::BadRequest(
            "pjl object shorter than trailer skippable length".to_owned(),
        ));
    }
    decode_pjl_footer(&pjl_bytes[pjl_bytes.len() - total..])
}

pub async fn fetch_pjl_footer(
    objs: &impl Objects,
    key: &str,
    object_size: u64,
) -> CoreResult<PjlFooter> {
    if object_size < (8 + PJL_FOOTER_HEADER_LEN + PJL_TRAILER_LEN) as u64 {
        return Err(CoreError::BadRequest(format!(
            "pjl object {key} too small: {object_size} bytes"
        )));
    }
    let tail_start = object_size.saturating_sub(PJL_DEFAULT_TAIL_READ_BYTES);
    let suffix = objs.get_range(key, tail_start, object_size).await?;
    let trailer = decode_pjl_trailer(&suffix)?;
    let total = u64::from(trailer.total_skippable_len);
    if total > object_size {
        return Err(CoreError::BadRequest(format!(
            "pjl footer length {total} exceeds object size {object_size}"
        )));
    }
    let suffix_len = u64::try_from(suffix.len())
        .map_err(|_| CoreError::Internal(anyhow!("suffix length exceeds u64")))?;
    if suffix_len >= total {
        let total_usize = usize::try_from(total)
            .map_err(|_| CoreError::BadRequest("pjl footer length exceeds usize".to_owned()))?;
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

pub fn decode_pjl_frame_range(
    codec: &dyn ZstdCodec,
    footer: &PjlFooter,
    f_lo: usize,
    f_hi: usize,
    coalesced_bytes: &[u8],
) -> CoreResult<Vec<PjlLine>> {
    if f_lo > f_hi || f_hi >= footer.frames.len() {
        return Err(CoreError::BadRequest("invalid pjl frame range".to_owned()));
    }
    let base_comp_off = footer.frames[f_lo].comp_off;
    let mut out = Vec::new();
    for frame in &footer.frames[f_lo..=f_hi] {
        let rel_comp_start = usize::try_from(frame.comp_off - base_comp_off)
            .map_err(|_| CoreError::BadRequest("frame comp_off overflow".to_owned()))?;
        let comp_len = usize::try_from(frame.comp_len)
            .map_err(|_| CoreError::BadRequest("frame comp_len exceeds usize".to_owned()))?;
        let rel_comp_end = rel_comp_start
            .checked_add(comp_len)
            .ok_or_else(|| CoreError::BadRequest("frame comp_end overflow".to_owned()))?;
        if rel_comp_end > coalesced_bytes.len() {
            return Err(CoreError::BadRequest(
                "coalesced pjl slice shorter than frame directory".to_owned(),
            ));
        }
        let raw_len = usize::try_from(frame.raw_len)
            .map_err(|_| CoreError::BadRequest("frame raw_len exceeds usize".to_owned()))?;
        let raw = codec.decompress(&coalesced_bytes[rel_comp_start..rel_comp_end])?;
        if raw.len() != raw_len {
            return Err(CoreError::Conflict(format!(
                "pjl frame decompressed length {} != expected {}",
                raw.len(),
                frame.raw_len
            )));
        }

        let mut cursor = 0usize;
        let mut cur_abs_off = footer
            .start_off
            .checked_add(frame.raw_off)
            .ok_or_else(|| CoreError::BadRequest("pjl cur_abs_off overflow".to_owned()))?;
        let start_idx = usize::try_from(frame.start_line_idx)
            .map_err(|_| CoreError::BadRequest("frame start_line_idx exceeds usize".to_owned()))?;
        let line_count = usize::try_from(frame.line_count)
            .map_err(|_| CoreError::BadRequest("frame line_count exceeds usize".to_owned()))?;
        let end_idx = start_idx
            .checked_add(line_count)
            .filter(|&e| e <= footer.lines.len())
            .ok_or_else(|| CoreError::BadRequest("pjl frame line range out of bounds".to_owned()))?;
        for (offset_in_frame, entry) in footer.lines[start_idx..end_idx].iter().enumerate() {
            let line_len = usize::try_from(entry.line_len)
                .map_err(|_| CoreError::BadRequest("pjl line_len exceeds usize".to_owned()))?;
            let line_end = cursor
                .checked_add(line_len)
                .ok_or_else(|| CoreError::Conflict("pjl line_end overflow".to_owned()))?;
            let next_cursor = line_end
                .checked_add(1)
                .ok_or_else(|| CoreError::Conflict("pjl next_cursor overflow".to_owned()))?;
            if next_cursor > raw.len() || raw[line_end] != b'\n' {
                return Err(CoreError::Conflict(
                    "pjl frame line delimiter mismatch".to_owned(),
                ));
            }
            let line_idx_u32 = u32::try_from(start_idx + offset_in_frame)
                .map_err(|_| CoreError::BadRequest("pjl line index exceeds u32".to_owned()))?;
            let seq = footer
                .start_seq
                .checked_add(line_idx_u32)
                .ok_or_else(|| CoreError::BadRequest("pjl seq overflow".to_owned()))?;
            let line_bytes = &raw[cursor..line_end];
            if sha256_128(line_bytes) != entry.sha256_128 {
                return Err(CoreError::Conflict(format!(
                    "pjl line {seq} sha256_128 checksum mismatch",
                )));
            }
            out.push(PjlLine {
                seq,
                offset: cur_abs_off,
                bytes: line_bytes.to_vec(),
            });
            cursor = next_cursor;
            let wire_len = u64::from(entry.line_len) + 1;
            cur_abs_off = cur_abs_off
                .checked_add(wire_len)
                .ok_or_else(|| CoreError::BadRequest("pjl abs_off overflow".to_owned()))?;
        }
        if cursor != raw.len() {
            return Err(CoreError::Conflict(
                "pjl frame trailing bytes after lines".to_owned(),
            ));
        }
    }
    Ok(out)
}

pub async fn read_pjl_range(
    codec: &dyn ZstdCodec,
    objs: &impl Objects,
    key: &str,
    footer: &PjlFooter,
    req_start_abs: u64,
    req_end_abs: u64,
) -> CoreResult<Vec<PjlLine>> {
    let Some((f_lo, f_hi)) = plan_pjl_frames(footer, req_start_abs, req_end_abs) else {
        return Ok(Vec::new());
    };
    let comp_start = footer.frames[f_lo].comp_off;
    let last = &footer.frames[f_hi];
    let comp_end = last
        .comp_off
        .checked_add(u64::from(last.comp_len))
        .ok_or_else(|| CoreError::BadRequest("pjl comp_end overflow".to_owned()))?;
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
) -> CoreResult<OverlapVerify> {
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
            .ok_or_else(|| CoreError::BadRequest("pjl overlap offset overflow".to_owned()))?;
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
            .ok_or_else(|| CoreError::PayloadTooLarge("incoming line length overflow".to_owned()))?;
        next_off = next_off
            .checked_add(wire_len)
            .ok_or_else(|| CoreError::BadRequest("pjl next_off overflow".to_owned()))?;
    }

    let next_seq = footer
        .start_seq
        .checked_add(
            u32::try_from(start_idx + overlap_count)
                .map_err(|_| CoreError::BadRequest("pjl next_seq exceeds u32".to_owned()))?,
        )
        .ok_or_else(|| CoreError::BadRequest("pjl next_seq overflow".to_owned()))?;

    Ok(OverlapVerify::Matched {
        matched_lines: overlap_count,
        next_off,
        next_seq,
    })
}

/// Verifies incoming lines that overlap `[batch_start_off, sealed_len)` across one or more
/// contiguous sealed segments using `.pjl` footer Range reads (`head_size` + `fetch_pjl_footer`).
pub async fn verify_segments_overlap(
    objs: &impl Objects,
    segments: &[SegmentRow],
    batch_start_off: u64,
    sealed_len: u64,
    incoming_lines: &[&[u8]],
) -> CoreResult<OverlapVerify> {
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
        let Some(seg) = segments.iter().find(|s| {
            u64::try_from(s.start_off).ok().is_some_and(|so| so <= cur_off)
                && u64::try_from(s.end_off).ok().is_some_and(|eo| cur_off < eo)
        }) else {
            return Ok(OverlapVerify::Conflict {
                seq: last_seq,
                offset: cur_off,
                reason: format!("no sealed segment covers overlap offset {cur_off}"),
            });
        };
        let seg_start = u64::try_from(seg.start_off)
            .map_err(|_| CoreError::Internal(anyhow!("negative segment start_off")))?;
        let seg_end = u64::try_from(seg.end_off)
            .map_err(|_| CoreError::Internal(anyhow!("negative segment end_off")))?;
        let size = objs.head_size(&seg.object).await.map_err(|e| match e {
            ObjectsError::NotFound(m) => {
                CoreError::ServiceUnavailable(format!("sealed segment object missing: {m}"))
            }
            other => CoreError::from(other),
        })?;
        let footer = fetch_pjl_footer(objs, &seg.object, size)
            .await
            .map_err(|e| match e {
                CoreError::NotFound(m) => {
                    CoreError::ServiceUnavailable(format!("sealed segment object missing: {m}"))
                }
                other => other,
            })?;
        if footer.start_off != seg_start || footer.end_off != seg_end {
            return Err(CoreError::Conflict(format!(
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::traits::Objects;
    use crate::traits::test_support::{MemoryObjects, RealZstd};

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
        assert_eq!(err.http_status(), 413);

        // Embedded newline rejected
        let err = encode_pjl(&z, 0, 0, &[b"a\nb"]).unwrap_err();
        assert_eq!(err.http_status(), 400);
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

        // Corrupt sha256_128 in footer -> Conflict on decode
        let mut bad_footer = footer.clone();
        bad_footer.lines[0].sha256_128[0] ^= 0xff;
        let f = &bad_footer.frames[0];
        let slice = &pjl[f.comp_off as usize..(f.comp_off as usize + f.comp_len as usize)];
        let err = decode_pjl_frame_range(&z, &bad_footer, 0, 0, slice).unwrap_err();
        assert_eq!(err.http_status(), 409);
        let _ = &mut pjl;
    }

    #[tokio::test]
    async fn pjl_multi_segment_overlap_and_corrupt_header_bounds() {
        let z = RealZstd;
        let objs = crate::traits::test_support::MemoryObjects::default();
        let l0 = b"{\"seq\":0}";
        let l1 = b"{\"seq\":1}";
        let l2 = b"{\"seq\":2}";
        let p1 = encode_pjl(&z, 0, 0, &[l0, l1]).unwrap();
        let f1 = decode_pjl_footer_from_object(&p1).unwrap();
        let p2 = encode_pjl(&z, f1.end_off, 2, &[l2]).unwrap();
        let f2 = decode_pjl_footer_from_object(&p2).unwrap();

        let p1_len = u64::try_from(p1.len()).unwrap();
        let p2_len = u64::try_from(p2.len()).unwrap();
        objs.put("u/default/seg1.pjl", p1).await.unwrap();
        objs.put("u/default/seg2.pjl", p2).await.unwrap();
        let segs = vec![
            SegmentRow {
                stream_id: 1,
                start_off: i64::try_from(f1.start_off).unwrap(),
                end_off: i64::try_from(f1.end_off).unwrap(),
                start_seq: i64::from(f1.start_seq),
                end_seq: i64::from(f1.start_seq + f1.line_count),
                object: "u/default/seg1.pjl".into(),
                sidecar: "u/default/seg1.pdx".into(),
                pjl_bytes: p1_len,
                pdx_bytes: 0,
            },
            SegmentRow {
                stream_id: 1,
                start_off: i64::try_from(f2.start_off).unwrap(),
                end_off: i64::try_from(f2.end_off).unwrap(),
                start_seq: i64::from(f2.start_seq),
                end_seq: i64::from(f2.start_seq + f2.line_count),
                object: "u/default/seg2.pjl".into(),
                sidecar: "u/default/seg2.pdx".into(),
                pjl_bytes: p2_len,
                pdx_bytes: 0,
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
        assert!(decode_pjl_footer(&corrupt).is_err());
    }
}
