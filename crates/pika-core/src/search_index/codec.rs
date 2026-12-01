//! Split triplet binary codecs (`.pix`, `.ppos`, `.pdc`) using `tantivy-sstable`,
//! `tantivy-bitpacker`, and `&dyn ZstdCodec` (`wasm32-unknown-unknown`-clean).

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::io;
use std::ops::Range;
use std::sync::Arc;

use tantivy_bitpacker::{BitPacker, BitUnpacker, compute_num_bits};
use tantivy_common::file_slice::{FileHandle, FileSlice};
use tantivy_common::{HasLen, OwnedBytes};
use tantivy_sstable::value::{ValueReader, ValueWriter};
use tantivy_sstable::{Dictionary, Reader, SSTable};

use crate::object_writer::BufferedObjectWriter;
use crate::search_seam::{DocKey, SearchKind};
use crate::traits::{Objects, ZstdCodec};
use crate::{CoreError, CoreResult};

pub const PIX_MAGIC: [u8; 4] = *b"PIX1";
pub const PIX_TRAILER_MAGIC: [u8; 4] = *b"PIXF";
pub const PIX_VERSION: u32 = 1;
pub const PIX_TRAILER_LEN: usize = 16;

pub const PDC_MAGIC: [u8; 4] = *b"PDC1";
pub const PDC_TRAILER_LEN: usize = 16;
pub const PDC_TARGET_FRAME_BYTES: usize = 16 * 1024;
pub const PDC_ZSTD_LEVEL: i32 = 3;

pub const POSTINGS_BLOCK_DOCS: usize = 128;
pub const META_PAGE_DOCS: usize = 4_096;
pub const FOOTER_TAIL_READ_BYTES: usize = 64 * 1024;
pub const SKIP_ENTRY_BYTES: usize = 16;
pub const MAX_PPOS_BLOCK_VALS: usize = 1_048_576;

// ============================================================================
// Varint helpers (matches tantivy-sstable's LEB128 encoding)
// ============================================================================

#[inline]
fn write_vint(mut val: u64, out: &mut Vec<u8>) {
    loop {
        let next = (val & 0x7F) as u8;
        val >>= 7;
        if val == 0 {
            out.push(next);
            break;
        } else {
            out.push(next | 0x80);
        }
    }
}

#[inline]
fn read_vint(data: &mut &[u8]) -> io::Result<u64> {
    let mut result = 0u64;
    let mut shift = 0u32;
    for (idx, &b) in data.iter().enumerate() {
        if shift >= 64 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "varint overflow"));
        }
        result |= u64::from(b & 0x7F) << shift;
        if b < 0x80 {
            *data = &data[idx + 1..];
            return Ok(result);
        }
        shift += 7;
    }
    Err(io::Error::new(
        io::ErrorKind::UnexpectedEof,
        "truncated varint",
    ))
}

// ============================================================================
// TermMeta & TermMetaSSTable
// ============================================================================

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TermMeta {
    pub df: u32,
    pub total_tf: u64,
    pub post_range: Range<u64>,
    pub ppos_range: Range<u64>,
}

#[derive(Default)]
pub struct TermMetaValueWriter {
    vals: Vec<TermMeta>,
}

impl ValueWriter for TermMetaValueWriter {
    type Value = TermMeta;

    fn write(&mut self, val: &Self::Value) {
        self.vals.push(val.clone());
    }

    fn serialize_block(&self, output: &mut Vec<u8>) {
        write_vint(self.vals.len() as u64, output);
        let mut prev_post_start = 0u64;
        let mut prev_ppos_start = 0u64;
        for v in &self.vals {
            write_vint(u64::from(v.df), output);
            write_vint(v.total_tf, output);
            debug_assert!(v.post_range.start >= prev_post_start);
            debug_assert!(v.ppos_range.start >= prev_ppos_start);
            write_vint(v.post_range.start - prev_post_start, output);
            write_vint(v.post_range.end - v.post_range.start, output);
            write_vint(v.ppos_range.start - prev_ppos_start, output);
            write_vint(v.ppos_range.end - v.ppos_range.start, output);
            prev_post_start = v.post_range.start;
            prev_ppos_start = v.ppos_range.start;
        }
    }

    fn clear(&mut self) {
        self.vals.clear();
    }
}

#[derive(Default)]
pub struct TermMetaValueReader {
    vals: Vec<TermMeta>,
}

impl ValueReader for TermMetaValueReader {
    type Value = TermMeta;

    #[inline]
    fn value(&self, idx: usize) -> &Self::Value {
        &self.vals[idx]
    }

    fn load(&mut self, mut data: &[u8]) -> io::Result<usize> {
        self.vals.clear();
        let orig_len = data.len();
        let count = usize::try_from(read_vint(&mut data)?)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "block count overflow"))?;
        self.vals.reserve(count.min(data.len()));
        let mut prev_post_start = 0u64;
        let mut prev_ppos_start = 0u64;
        for _ in 0..count {
            let df = u32::try_from(read_vint(&mut data)?)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "df overflow"))?;
            let total_tf = read_vint(&mut data)?;
            let post_start = prev_post_start
                .checked_add(read_vint(&mut data)?)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "post_start overflow"))?;
            let post_len = read_vint(&mut data)?;
            let post_end = post_start
                .checked_add(post_len)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "post_end overflow"))?;
            let ppos_start = prev_ppos_start
                .checked_add(read_vint(&mut data)?)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "ppos_start overflow"))?;
            let ppos_len = read_vint(&mut data)?;
            let ppos_end = ppos_start
                .checked_add(ppos_len)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "ppos_end overflow"))?;
            self.vals.push(TermMeta {
                df,
                total_tf,
                post_range: post_start..post_end,
                ppos_range: ppos_start..ppos_end,
            });
            prev_post_start = post_start;
            prev_ppos_start = ppos_start;
        }
        Ok(orig_len - data.len())
    }
}

#[derive(Clone)]
pub struct TermMetaSSTable;

impl SSTable for TermMetaSSTable {
    type Value = TermMeta;
    type ValueReader = TermMetaValueReader;
    type ValueWriter = TermMetaValueWriter;
}

// ============================================================================
// .pix Postings & .ppos Positional Block Codecs
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SkipEntry {
    pub last_ord: u32,
    pub post_block_rel_off: u32,
    pub ppos_block_rel_off: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PostingBlock {
    pub ords: Vec<u32>,
    pub tfs: Vec<u32>,
}

/// Streaming single-term posting + position writer (`O(1)` per-block RAM).
pub struct TermPostingWriter<'a> {
    pix: &'a mut Vec<u8>,
    ppos: &'a mut Vec<u8>,
    pix_term_start: u64,
    ppos_term_start: u64,
    skip_count: u32,
    skips_written: u32,
    blocks_base_off: u64,
    prev_last_ord: Option<u32>,
    df: u32,
    total_tf: u64,
    buf_ords: Vec<u32>,
    buf_tfs: Vec<u32>,
    buf_positions: Vec<Vec<u32>>,
}

impl<'a> TermPostingWriter<'a> {
    pub fn begin(pix: &'a mut Vec<u8>, ppos: &'a mut Vec<u8>, df: u32) -> CoreResult<Self> {
        if df == 0 {
            return Err(CoreError::BadRequest("cannot write empty term postings".into()));
        }
        let pix_term_start = u64::try_from(pix.len())?;
        let ppos_term_start = u64::try_from(ppos.len())?;
        let skip_count = df.div_ceil(POSTINGS_BLOCK_DOCS as u32);
        pix.extend_from_slice(&skip_count.to_le_bytes());
        let skip_bytes = (skip_count as usize)
            .checked_mul(SKIP_ENTRY_BYTES)
            .ok_or_else(|| CoreError::BadRequest("skip table size overflow".into()))?;
        pix.resize(pix.len() + skip_bytes, 0);
        let blocks_base_off = u64::try_from(pix.len())?;
        Ok(Self {
            pix,
            ppos,
            pix_term_start,
            ppos_term_start,
            skip_count,
            skips_written: 0,
            blocks_base_off,
            prev_last_ord: None,
            df,
            total_tf: 0,
            buf_ords: Vec::with_capacity(POSTINGS_BLOCK_DOCS),
            buf_tfs: Vec::with_capacity(POSTINGS_BLOCK_DOCS),
            buf_positions: Vec::with_capacity(POSTINGS_BLOCK_DOCS),
        })
    }

    pub fn push_doc(&mut self, local_ord: u32, positions: &[u32]) -> CoreResult<()> {
        if positions.is_empty() {
            return Err(CoreError::BadRequest("posting doc must have >= 1 position".into()));
        }
        if let Some(prev) = self.buf_ords.last().copied().or(self.prev_last_ord)
            && local_ord <= prev
        {
            return Err(CoreError::BadRequest(format!(
                "non-increasing local_ord {local_ord} after {prev}"
            )));
        }
        let tf = u32::try_from(positions.len())?;
        self.total_tf = self.total_tf.saturating_add(u64::from(tf));
        self.buf_ords.push(local_ord);
        self.buf_tfs.push(tf);
        self.buf_positions.push(positions.to_vec());
        if self.buf_ords.len() == POSTINGS_BLOCK_DOCS {
            self.flush_block()?;
        }
        Ok(())
    }

    fn flush_block(&mut self) -> CoreResult<()> {
        if self.buf_ords.is_empty() {
            return Ok(());
        }
        let skip_idx = self.skips_written as usize;
        if skip_idx >= self.skip_count as usize {
            return Err(CoreError::BadRequest("term posting df exceeded declared skip_count".into()));
        }
        let post_block_rel_off = u32::try_from(self.pix.len() as u64 - self.blocks_base_off)?;
        let ppos_block_rel_off = self.ppos.len() as u64 - self.ppos_term_start;
        let last_ord = *self.buf_ords.last().unwrap();

        // Write skip entry at pre-reserved slot.
        let slot_off = self.pix_term_start as usize + 4 + skip_idx * SKIP_ENTRY_BYTES;
        self.pix[slot_off..slot_off + 4].copy_from_slice(&last_ord.to_le_bytes());
        self.pix[slot_off + 4..slot_off + 8].copy_from_slice(&post_block_rel_off.to_le_bytes());
        self.pix[slot_off + 8..slot_off + 16].copy_from_slice(&ppos_block_rel_off.to_le_bytes());

        // Compute ord deltas and tf-1.
        let count = self.buf_ords.len();
        let expected_min = self.prev_last_ord.map_or(0, |p| p + 1);
        let mut ord_deltas = Vec::with_capacity(count);
        let mut max_ord_delta = 0u64;
        let mut prev_expected = expected_min;
        for &ord in &self.buf_ords {
            let delta = u64::from(ord - prev_expected);
            max_ord_delta = max_ord_delta.max(delta);
            ord_deltas.push(delta);
            prev_expected = ord + 1;
        }

        let mut tf_deltas = Vec::with_capacity(count);
        let mut max_tf_delta = 0u64;
        for &tf in &self.buf_tfs {
            let d = u64::from(tf - 1);
            max_tf_delta = max_tf_delta.max(d);
            tf_deltas.push(d);
        }

        let ord_bits = compute_num_bits(max_ord_delta);
        let tf_bits = compute_num_bits(max_tf_delta);
        self.pix.push((count - 1) as u8);
        self.pix.push(ord_bits);
        self.pix.push(tf_bits);

        let mut packer = BitPacker::new();
        for d in ord_deltas {
            packer
                .write(d, ord_bits, self.pix)
                .map_err(|e| CoreError::Internal(e.into()))?;
        }
        packer
            .close(self.pix)
            .map_err(|e| CoreError::Internal(e.into()))?;

        let mut tf_packer = BitPacker::new();
        for d in tf_deltas {
            tf_packer
                .write(d, tf_bits, self.pix)
                .map_err(|e| CoreError::Internal(e.into()))?;
        }
        tf_packer
            .close(self.pix)
            .map_err(|e| CoreError::Internal(e.into()))?;

        // Write .ppos block: [pos_bits: u8] + BitPacked (pos[0], pos[i]-pos[i-1]-1...).
        let mut max_pos_val = 0u64;
        for positions in &self.buf_positions {
            let mut prev = None::<u32>;
            for &pos in positions {
                let val = match prev {
                    None => u64::from(pos),
                    Some(p) => {
                        if pos <= p {
                            return Err(CoreError::BadRequest(format!(
                                "non-increasing token_pos {pos} after {p}"
                            )));
                        }
                        u64::from(pos - p - 1)
                    }
                };
                max_pos_val = max_pos_val.max(val);
                prev = Some(pos);
            }
        }
        let max_tf_in_block = self.buf_tfs.iter().copied().max().unwrap_or(0);
        let mut pos_bits = compute_num_bits(max_pos_val);
        if pos_bits == 0 && max_tf_in_block > 1 {
            pos_bits = 1;
        }
        self.ppos.push(pos_bits);
        let mut pos_packer = BitPacker::new();
        for positions in &self.buf_positions {
            let mut prev = None::<u32>;
            for &pos in positions {
                let val = match prev {
                    None => u64::from(pos),
                    Some(p) => u64::from(pos - p - 1),
                };
                pos_packer
                    .write(val, pos_bits, self.ppos)
                    .map_err(|e| CoreError::Internal(e.into()))?;
                prev = Some(pos);
            }
        }
        pos_packer
            .close(self.ppos)
            .map_err(|e| CoreError::Internal(e.into()))?;

        self.prev_last_ord = Some(last_ord);
        self.skips_written += 1;
        self.buf_ords.clear();
        self.buf_tfs.clear();
        self.buf_positions.clear();
        Ok(())
    }

    pub fn finish(mut self) -> CoreResult<TermMeta> {
        self.flush_block()?;
        if self.skips_written != self.skip_count {
            return Err(CoreError::BadRequest(format!(
                "term postings wrote {} blocks != declared skip_count {}",
                self.skips_written, self.skip_count
            )));
        }
        let post_end = u64::try_from(self.pix.len())?;
        let ppos_end = u64::try_from(self.ppos.len())?;
        Ok(TermMeta {
            df: self.df,
            total_tf: self.total_tf,
            post_range: self.pix_term_start..post_end,
            ppos_range: self.ppos_term_start..ppos_end,
        })
    }
}

/// Streaming single-term posting + position writer targeting [`BufferedObjectWriter`] sinks
/// (`RFC-007` §3.2.1). Flushes `.ppos` blocks immediately every 128 docs and reuses one scratch
/// buffer for the current term's `.pix` bytes (`O(df)` for a single term, `O(1)` across terms).
pub struct StreamingTermPostingWriter<'a> {
    pix_buf: &'a mut Vec<u8>,
    ppos_blk_buf: &'a mut Vec<u8>,
    pix_term_start: u64,
    ppos_term_start: u64,
    skip_count: u32,
    skips_written: u32,
    blocks_base_local: usize,
    prev_last_ord: Option<u32>,
    df: u32,
    total_tf: u64,
    buf_ords: Vec<u32>,
    buf_tfs: Vec<u32>,
    buf_positions: Vec<u32>,
    buf_pos_lens: Vec<usize>,
}

impl<'a> StreamingTermPostingWriter<'a> {
    pub fn begin(
        pix_buf: &'a mut Vec<u8>,
        ppos_blk_buf: &'a mut Vec<u8>,
        pix_term_start: u64,
        ppos_term_start: u64,
        df: u32,
    ) -> CoreResult<Self> {
        if df == 0 {
            return Err(CoreError::BadRequest(
                "cannot write empty term postings".into(),
            ));
        }
        pix_buf.clear();
        ppos_blk_buf.clear();
        let skip_count = df.div_ceil(POSTINGS_BLOCK_DOCS as u32);
        pix_buf.extend_from_slice(&skip_count.to_le_bytes());
        let skip_bytes = (skip_count as usize)
            .checked_mul(SKIP_ENTRY_BYTES)
            .ok_or_else(|| CoreError::BadRequest("skip table size overflow".into()))?;
        pix_buf.resize(4 + skip_bytes, 0);
        let blocks_base_local = pix_buf.len();
        Ok(Self {
            pix_buf,
            ppos_blk_buf,
            pix_term_start,
            ppos_term_start,
            skip_count,
            skips_written: 0,
            blocks_base_local,
            prev_last_ord: None,
            df,
            total_tf: 0,
            buf_ords: Vec::with_capacity(POSTINGS_BLOCK_DOCS),
            buf_tfs: Vec::with_capacity(POSTINGS_BLOCK_DOCS),
            buf_positions: Vec::new(),
            buf_pos_lens: Vec::with_capacity(POSTINGS_BLOCK_DOCS),
        })
    }

    pub async fn push_doc<O, F>(
        &mut self,
        objs: &O,
        ppos_writer: &mut BufferedObjectWriter,
        on_ppos_upload_id: &mut F,
        local_ord: u32,
        positions: &[u32],
    ) -> CoreResult<()>
    where
        O: Objects,
        F: FnMut(&str) -> CoreResult<()>,
    {
        if positions.is_empty() {
            return Err(CoreError::BadRequest(
                "posting doc must have >= 1 position".into(),
            ));
        }
        if let Some(prev) = self.buf_ords.last().copied().or(self.prev_last_ord)
            && local_ord <= prev
        {
            return Err(CoreError::BadRequest(format!(
                "non-increasing local_ord {local_ord} after {prev}"
            )));
        }
        let tf = u32::try_from(positions.len())?;
        self.total_tf = self.total_tf.saturating_add(u64::from(tf));
        self.buf_ords.push(local_ord);
        self.buf_tfs.push(tf);
        self.buf_positions.extend_from_slice(positions);
        self.buf_pos_lens.push(positions.len());
        if self.buf_ords.len() == POSTINGS_BLOCK_DOCS {
            self.flush_block(objs, ppos_writer, on_ppos_upload_id)
                .await?;
        }
        Ok(())
    }

    async fn flush_block<O, F>(
        &mut self,
        objs: &O,
        ppos_writer: &mut BufferedObjectWriter,
        on_ppos_upload_id: &mut F,
    ) -> CoreResult<()>
    where
        O: Objects,
        F: FnMut(&str) -> CoreResult<()>,
    {
        if self.buf_ords.is_empty() {
            return Ok(());
        }
        let skip_idx = self.skips_written as usize;
        if skip_idx >= self.skip_count as usize {
            return Err(CoreError::BadRequest(
                "term posting df exceeded declared skip_count".into(),
            ));
        }
        let post_block_rel_off = u32::try_from(self.pix_buf.len() - self.blocks_base_local)?;
        let ppos_block_rel_off = ppos_writer.bytes_written() - self.ppos_term_start;
        let last_ord = *self.buf_ords.last().unwrap();

        let slot_off = 4 + skip_idx * SKIP_ENTRY_BYTES;
        self.pix_buf[slot_off..slot_off + 4].copy_from_slice(&last_ord.to_le_bytes());
        self.pix_buf[slot_off + 4..slot_off + 8].copy_from_slice(&post_block_rel_off.to_le_bytes());
        self.pix_buf[slot_off + 8..slot_off + 16]
            .copy_from_slice(&ppos_block_rel_off.to_le_bytes());

        let count = self.buf_ords.len();
        let expected_min = self.prev_last_ord.map_or(0, |p| p + 1);
        let mut ord_deltas = Vec::with_capacity(count);
        let mut max_ord_delta = 0u64;
        let mut prev_expected = expected_min;
        for &ord in &self.buf_ords {
            let delta = u64::from(ord - prev_expected);
            max_ord_delta = max_ord_delta.max(delta);
            ord_deltas.push(delta);
            prev_expected = ord + 1;
        }

        let mut tf_deltas = Vec::with_capacity(count);
        let mut max_tf_delta = 0u64;
        for &tf in &self.buf_tfs {
            let d = u64::from(tf - 1);
            max_tf_delta = max_tf_delta.max(d);
            tf_deltas.push(d);
        }

        let ord_bits = compute_num_bits(max_ord_delta);
        let tf_bits = compute_num_bits(max_tf_delta);
        self.pix_buf.push((count - 1) as u8);
        self.pix_buf.push(ord_bits);
        self.pix_buf.push(tf_bits);

        let mut packer = BitPacker::new();
        for d in ord_deltas {
            packer
                .write(d, ord_bits, self.pix_buf)
                .map_err(|e| CoreError::Internal(e.into()))?;
        }
        packer
            .close(self.pix_buf)
            .map_err(|e| CoreError::Internal(e.into()))?;

        let mut tf_packer = BitPacker::new();
        for d in tf_deltas {
            tf_packer
                .write(d, tf_bits, self.pix_buf)
                .map_err(|e| CoreError::Internal(e.into()))?;
        }
        tf_packer
            .close(self.pix_buf)
            .map_err(|e| CoreError::Internal(e.into()))?;

        // Encode .ppos block into scratch buffer and stream straight into ppos_writer.
        let mut max_pos_val = 0u64;
        let mut off = 0usize;
        for &plen in &self.buf_pos_lens {
            let positions = &self.buf_positions[off..off + plen];
            off += plen;
            let mut prev = None::<u32>;
            for &pos in positions {
                let val = match prev {
                    None => u64::from(pos),
                    Some(p) => {
                        if pos <= p {
                            return Err(CoreError::BadRequest(format!(
                                "non-increasing token_pos {pos} after {p}"
                            )));
                        }
                        u64::from(pos - p - 1)
                    }
                };
                max_pos_val = max_pos_val.max(val);
                prev = Some(pos);
            }
        }
        let max_tf_in_block = self.buf_tfs.iter().copied().max().unwrap_or(0);
        let mut pos_bits = compute_num_bits(max_pos_val);
        if pos_bits == 0 && max_tf_in_block > 1 {
            pos_bits = 1;
        }
        self.ppos_blk_buf.clear();
        self.ppos_blk_buf.push(pos_bits);
        let mut pos_packer = BitPacker::new();
        let mut off = 0usize;
        for &plen in &self.buf_pos_lens {
            let positions = &self.buf_positions[off..off + plen];
            off += plen;
            let mut prev = None::<u32>;
            for &pos in positions {
                let val = match prev {
                    None => u64::from(pos),
                    Some(p) => u64::from(pos - p - 1),
                };
                pos_packer
                    .write(val, pos_bits, self.ppos_blk_buf)
                    .map_err(|e| CoreError::Internal(e.into()))?;
                prev = Some(pos);
            }
        }
        pos_packer
            .close(self.ppos_blk_buf)
            .map_err(|e| CoreError::Internal(e.into()))?;
        ppos_writer
            .write(objs, self.ppos_blk_buf, on_ppos_upload_id)
            .await?;
        self.ppos_blk_buf.clear();

        self.prev_last_ord = Some(last_ord);
        self.skips_written += 1;
        self.buf_ords.clear();
        self.buf_tfs.clear();
        self.buf_positions.clear();
        self.buf_pos_lens.clear();
        Ok(())
    }

    pub async fn finish<O, F1, F2>(
        mut self,
        objs: &O,
        pix_writer: &mut BufferedObjectWriter,
        ppos_writer: &mut BufferedObjectWriter,
        on_pix_upload_id: &mut F1,
        on_ppos_upload_id: &mut F2,
    ) -> CoreResult<TermMeta>
    where
        O: Objects,
        F1: FnMut(&str) -> CoreResult<()>,
        F2: FnMut(&str) -> CoreResult<()>,
    {
        self.flush_block(objs, ppos_writer, on_ppos_upload_id)
            .await?;
        if self.skips_written != self.skip_count {
            return Err(CoreError::BadRequest(format!(
                "term postings wrote {} blocks != declared skip_count {}",
                self.skips_written, self.skip_count
            )));
        }
        pix_writer
            .write(objs, self.pix_buf, on_pix_upload_id)
            .await?;
        self.pix_buf.clear();
        let post_end = pix_writer.bytes_written();
        let ppos_end = ppos_writer.bytes_written();
        Ok(TermMeta {
            df: self.df,
            total_tf: self.total_tf,
            post_range: self.pix_term_start..post_end,
            ppos_range: self.ppos_term_start..ppos_end,
        })
    }
}

pub fn decode_skip_table(term_post_bytes: &[u8]) -> CoreResult<(Vec<SkipEntry>, usize)> {
    if term_post_bytes.len() < 4 {
        return Err(CoreError::BadRequest("truncated posting skip_count".into()));
    }
    let skip_count = u32::from_le_bytes(term_post_bytes[0..4].try_into().unwrap()) as usize;
    let table_end = 4usize
        .checked_add(
            skip_count
                .checked_mul(SKIP_ENTRY_BYTES)
                .ok_or_else(|| CoreError::BadRequest("skip table overflow".into()))?,
        )
        .ok_or_else(|| CoreError::BadRequest("skip table overflow".into()))?;
    if term_post_bytes.len() < table_end {
        return Err(CoreError::BadRequest("truncated posting skip table".into()));
    }
    let mut skips = Vec::with_capacity(skip_count.min(term_post_bytes.len() / SKIP_ENTRY_BYTES));
    for i in 0..skip_count {
        let off = 4 + i * SKIP_ENTRY_BYTES;
        skips.push(SkipEntry {
            last_ord: u32::from_le_bytes(term_post_bytes[off..off + 4].try_into().unwrap()),
            post_block_rel_off: u32::from_le_bytes(
                term_post_bytes[off + 4..off + 8].try_into().unwrap(),
            ),
            ppos_block_rel_off: u64::from_le_bytes(
                term_post_bytes[off + 8..off + 16].try_into().unwrap(),
            ),
        });
    }
    Ok((skips, table_end))
}

pub fn decode_posting_block(block_bytes: &[u8], expected_min_ord: u32) -> CoreResult<PostingBlock> {
    if block_bytes.len() < 3 {
        return Err(CoreError::BadRequest("truncated posting block header".into()));
    }
    let count = usize::from(block_bytes[0]) + 1;
    let ord_bits = block_bytes[1];
    let tf_bits = block_bytes[2];
    if (ord_bits > 56 && ord_bits != 64) || (tf_bits > 56 && tf_bits != 64) {
        return Err(CoreError::BadRequest("invalid bitpacker width in posting block".into()));
    }
    let ord_bytes_len = (count * usize::from(ord_bits)).div_ceil(8);
    let tf_bytes_len = (count * usize::from(tf_bits)).div_ceil(8);
    let total_need = 3 + ord_bytes_len + tf_bytes_len;
    if block_bytes.len() < total_need {
        return Err(CoreError::BadRequest("truncated posting block payload".into()));
    }
    let ord_slice = &block_bytes[3..3 + ord_bytes_len];
    let tf_slice = &block_bytes[3 + ord_bytes_len..total_need];

    let ord_unpacker = BitUnpacker::new(ord_bits);
    let tf_unpacker = BitUnpacker::new(tf_bits);

    let mut ords = Vec::with_capacity(count);
    let mut tfs = Vec::with_capacity(count);
    let mut prev_expected = expected_min_ord;
    for i in 0..count {
        let delta = u32::try_from(ord_unpacker.get(i as u32, ord_slice))?;
        let ord = prev_expected
            .checked_add(delta)
            .ok_or_else(|| CoreError::BadRequest("posting ord overflow".into()))?;
        ords.push(ord);
        if i + 1 < count {
            prev_expected = ord
                .checked_add(1)
                .ok_or_else(|| CoreError::BadRequest("posting ord overflow".into()))?;
        }

        let tf_m1 = u32::try_from(tf_unpacker.get(i as u32, tf_slice))?;
        tfs.push(tf_m1.saturating_add(1));
    }
    Ok(PostingBlock { ords, tfs })
}

pub fn decode_all_postings(term_post_bytes: &[u8]) -> CoreResult<Vec<(u32, u32)>> {
    let (skips, blocks_base) = decode_skip_table(term_post_bytes)?;
    let mut out = Vec::new();
    let mut prev_last_ord = None::<u32>;
    for (idx, skip) in skips.iter().enumerate() {
        if let Some(prev) = prev_last_ord
            && prev >= skip.last_ord
        {
            return Err(CoreError::BadRequest("non-monotonic skip last_ord".into()));
        }
        let start = blocks_base
            .checked_add(usize::try_from(skip.post_block_rel_off)?)
            .ok_or_else(|| CoreError::BadRequest("posting block start overflow".into()))?;
        let end = match skips.get(idx + 1) {
            Some(s) => blocks_base
                .checked_add(usize::try_from(s.post_block_rel_off)?)
                .ok_or_else(|| CoreError::BadRequest("posting block end overflow".into()))?,
            None => term_post_bytes.len(),
        };
        if start > end || end > term_post_bytes.len() {
            return Err(CoreError::BadRequest("corrupt posting block offset".into()));
        }
        let expected_min = match prev_last_ord {
            None => 0,
            Some(p) => p
                .checked_add(1)
                .ok_or_else(|| CoreError::BadRequest("skip last_ord overflow".into()))?,
        };
        let blk = decode_posting_block(&term_post_bytes[start..end], expected_min)?;
        for (ord, tf) in blk.ords.into_iter().zip(blk.tfs) {
            out.push((ord, tf));
        }
        prev_last_ord = Some(skip.last_ord);
    }
    Ok(out)
}

/// Decodes the positions for a single doc at slot `doc_idx_in_block` (with `val_start = sum(tfs[..doc_idx_in_block])`
/// and `tf = tfs[doc_idx_in_block]`) from a `.ppos` block slice.
pub fn decode_ppos_doc(ppos_block_bytes: &[u8], val_start: usize, tf: u32) -> CoreResult<Vec<u32>> {
    if ppos_block_bytes.is_empty() {
        return Err(CoreError::BadRequest("empty ppos block".into()));
    }
    let pos_bits = ppos_block_bytes[0];
    if pos_bits > 56 && pos_bits != 64 {
        return Err(CoreError::BadRequest("invalid ppos bit width".into()));
    }
    if pos_bits == 0 && tf > 1 {
        return Err(CoreError::BadRequest(
            "invalid ppos bit width 0 for tf > 1".into(),
        ));
    }
    let tf_usize = usize::try_from(tf)
        .map_err(|_| CoreError::BadRequest("ppos tf overflows usize".into()))?;
    if tf_usize > MAX_PPOS_BLOCK_VALS {
        return Err(CoreError::BadRequest(
            "ppos tf exceeds block limit".into(),
        ));
    }
    let val_start_u32 = u32::try_from(val_start)
        .map_err(|_| CoreError::BadRequest("ppos val_start overflows u32".into()))?;
    let data = &ppos_block_bytes[1..];
    let end_bit = u64::try_from(val_start)
        .ok()
        .and_then(|s| s.checked_add(u64::from(tf)))
        .and_then(|n| n.checked_mul(u64::from(pos_bits)))
        .ok_or_else(|| CoreError::BadRequest("ppos bit length overflow".into()))?;
    if end_bit.div_ceil(8) > data.len() as u64 {
        return Err(CoreError::BadRequest("truncated ppos block data".into()));
    }
    let unpacker = BitUnpacker::new(pos_bits);
    let mut raw_vals = vec![0u64; tf_usize];
    unpacker.get_range(val_start_u32, data, &mut raw_vals);
    let mut positions = Vec::with_capacity(tf_usize);
    let mut prev = None::<u32>;
    for v in raw_vals {
        let delta = u32::try_from(v)?;
        let pos = match prev {
            None => delta,
            Some(p) => p
                .checked_add(delta)
                .and_then(|x| x.checked_add(1))
                .ok_or_else(|| CoreError::BadRequest("ppos delta overflow".into()))?,
        };
        positions.push(pos);
        prev = Some(pos);
    }
    Ok(positions)
}

/// Decodes all docs' positions in a `.ppos` block given `tfs` from the corresponding `.pix` block.
pub fn decode_ppos_block(ppos_block_bytes: &[u8], tfs: &[u32]) -> CoreResult<Vec<Vec<u32>>> {
    if ppos_block_bytes.is_empty() {
        return Err(CoreError::BadRequest("empty ppos block".into()));
    }
    let pos_bits = ppos_block_bytes[0];
    if pos_bits > 56 && pos_bits != 64 {
        return Err(CoreError::BadRequest("invalid ppos bit width".into()));
    }
    let mut total_vals = 0u64;
    for &t in tfs {
        if pos_bits == 0 && t > 1 {
            return Err(CoreError::BadRequest(
                "invalid ppos bit width 0 for tf > 1".into(),
            ));
        }
        total_vals = total_vals
            .checked_add(u64::from(t))
            .ok_or_else(|| CoreError::BadRequest("ppos total tf overflow".into()))?;
    }
    if total_vals > MAX_PPOS_BLOCK_VALS as u64 || (pos_bits == 0 && total_vals > 256) {
        return Err(CoreError::BadRequest(
            "ppos block total_vals exceeds limit".into(),
        ));
    }
    let data = &ppos_block_bytes[1..];
    let end_bit = total_vals
        .checked_mul(u64::from(pos_bits))
        .ok_or_else(|| CoreError::BadRequest("ppos bit length overflow".into()))?;
    if end_bit.div_ceil(8) > data.len() as u64 {
        return Err(CoreError::BadRequest("truncated ppos block data".into()));
    }
    let unpacker = BitUnpacker::new(pos_bits);
    let mut out = Vec::with_capacity(tfs.len());
    let mut idx = 0usize;
    for &tf in tfs {
        let idx_u32 = u32::try_from(idx)
            .map_err(|_| CoreError::BadRequest("ppos index overflows u32".into()))?;
        let tf_usize = usize::try_from(tf)
            .map_err(|_| CoreError::BadRequest("ppos tf overflows usize".into()))?;
        let mut raw_vals = vec![0u64; tf_usize];
        unpacker.get_range(idx_u32, data, &mut raw_vals);
        idx = idx
            .checked_add(tf_usize)
            .ok_or_else(|| CoreError::BadRequest("ppos index overflow".into()))?;
        let mut positions = Vec::with_capacity(tf_usize);
        let mut prev = None::<u32>;
        for v in raw_vals {
            let delta = u32::try_from(v)?;
            let pos = match prev {
                None => delta,
                Some(p) => p
                    .checked_add(delta)
                    .and_then(|x| x.checked_add(1))
                    .ok_or_else(|| CoreError::BadRequest("ppos delta overflow".into()))?,
            };
            positions.push(pos);
            prev = Some(pos);
        }
        out.push(positions);
    }
    Ok(out)
}

// ============================================================================
// .pix Paged Per-Ordinal Metadata (4,096-doc pages)
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DocMeta {
    pub sid: u32,
    pub at_ms: i64,
    pub seq: u32,
    pub part: u16,
    pub dl: u32,
    pub pdc_block: u32,
    pub pdc_slot: u16,
}

impl DocMeta {
    #[inline]
    pub fn doc_key(self) -> DocKey {
        DocKey {
            at_ms: self.at_ms,
            sid: self.sid,
            seq: self.seq,
            part: self.part,
        }
    }
}

fn encode_u64_col(vals: &[u64], out: &mut Vec<u8>) -> CoreResult<()> {
    let min = vals.iter().copied().min().unwrap_or(0);
    let max_delta = vals.iter().map(|&v| v - min).max().unwrap_or(0);
    let bits = compute_num_bits(max_delta);
    out.extend_from_slice(&min.to_le_bytes());
    out.push(bits);
    let mut packer = BitPacker::new();
    for &v in vals {
        packer
            .write(v - min, bits, out)
            .map_err(|e| CoreError::Internal(e.into()))?;
    }
    packer
        .close(out)
        .map_err(|e| CoreError::Internal(e.into()))?;
    Ok(())
}

fn decode_u64_col(data: &[u8], offset: &mut usize, count: usize) -> CoreResult<Vec<u64>> {
    if data.len() < *offset + 9 {
        return Err(CoreError::BadRequest("truncated meta u64 column".into()));
    }
    let min = u64::from_le_bytes(data[*offset..*offset + 8].try_into().unwrap());
    let bits = data[*offset + 8];
    *offset += 9;
    if bits > 56 && bits != 64 {
        return Err(CoreError::BadRequest("invalid meta column bit width".into()));
    }
    let byte_len = (count * usize::from(bits)).div_ceil(8);
    if data.len() < *offset + byte_len {
        return Err(CoreError::BadRequest("truncated meta u64 packed bytes".into()));
    }
    let slice = &data[*offset..*offset + byte_len];
    *offset += byte_len;
    let unpacker = BitUnpacker::new(bits);
    let mut deltas = vec![0u64; count];
    unpacker.get_range(0, slice, &mut deltas);
    for d in &mut deltas {
        *d = min
            .checked_add(*d)
            .ok_or_else(|| CoreError::BadRequest("meta u64 overflow".into()))?;
    }
    Ok(deltas)
}

pub fn encode_meta_page(docs: &[DocMeta]) -> CoreResult<Vec<u8>> {
    if docs.is_empty() || docs.len() > META_PAGE_DOCS {
        return Err(CoreError::BadRequest(format!(
            "invalid meta page doc count {}",
            docs.len()
        )));
    }
    let mut out = Vec::with_capacity(docs.len() * 16 + 64);
    out.extend_from_slice(&(docs.len() as u16).to_le_bytes());

    let sids: Vec<u64> = docs.iter().map(|d| u64::from(d.sid)).collect();
    let ts_flipped: Vec<u64> = docs
        .iter()
        .map(|d| (d.at_ms as u64) ^ (1u64 << 63))
        .collect();
    let seqs: Vec<u64> = docs.iter().map(|d| u64::from(d.seq)).collect();
    let parts: Vec<u64> = docs.iter().map(|d| u64::from(d.part)).collect();
    let dls: Vec<u64> = docs.iter().map(|d| u64::from(d.dl)).collect();
    let blocks: Vec<u64> = docs.iter().map(|d| u64::from(d.pdc_block)).collect();
    let slots: Vec<u64> = docs.iter().map(|d| u64::from(d.pdc_slot)).collect();

    encode_u64_col(&sids, &mut out)?;
    encode_u64_col(&ts_flipped, &mut out)?;
    encode_u64_col(&seqs, &mut out)?;
    encode_u64_col(&parts, &mut out)?;
    encode_u64_col(&dls, &mut out)?;
    encode_u64_col(&blocks, &mut out)?;
    encode_u64_col(&slots, &mut out)?;
    Ok(out)
}

pub fn decode_meta_page(page_bytes: &[u8]) -> CoreResult<Vec<DocMeta>> {
    if page_bytes.len() < 2 {
        return Err(CoreError::BadRequest("truncated meta page header".into()));
    }
    let count = usize::from(u16::from_le_bytes(page_bytes[0..2].try_into().unwrap()));
    if count == 0 || count > META_PAGE_DOCS {
        return Err(CoreError::BadRequest(format!("invalid meta page count {count}")));
    }
    let mut off = 2usize;
    let sids = decode_u64_col(page_bytes, &mut off, count)?;
    let ts_flipped = decode_u64_col(page_bytes, &mut off, count)?;
    let seqs = decode_u64_col(page_bytes, &mut off, count)?;
    let parts = decode_u64_col(page_bytes, &mut off, count)?;
    let dls = decode_u64_col(page_bytes, &mut off, count)?;
    let blocks = decode_u64_col(page_bytes, &mut off, count)?;
    let slots = decode_u64_col(page_bytes, &mut off, count)?;

    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        out.push(DocMeta {
            sid: u32::try_from(sids[i])?,
            at_ms: (ts_flipped[i] ^ (1u64 << 63)) as i64,
            seq: u32::try_from(seqs[i])?,
            part: u16::try_from(parts[i])?,
            dl: u32::try_from(dls[i])?,
            pdc_block: u32::try_from(blocks[i])?,
            pdc_slot: u16::try_from(slots[i])?,
        });
    }
    Ok(out)
}

// ============================================================================
// .pix Footer & FileHandle for 1-Range Dictionary::open
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PixFooter {
    pub doc_count: u32,
    pub total_tokens: u64,
    pub min_key: [u8; 18],
    pub max_key: [u8; 18],
    pub post_end: u64,
    pub meta_start: u64,
    pub dict_start: u64,
    pub dict_len: u64,
    pub dict_index_rel_off: u64,
    pub meta_page_offsets: Vec<u64>,
}

impl PixFooter {
    pub fn encode_with_trailer(&self) -> CoreResult<Vec<u8>> {
        let mut out = Vec::with_capacity(128 + self.meta_page_offsets.len() * 8);
        out.extend_from_slice(&PIX_MAGIC);
        out.extend_from_slice(&self.doc_count.to_le_bytes());
        out.extend_from_slice(&self.total_tokens.to_le_bytes());
        out.extend_from_slice(&self.min_key);
        out.extend_from_slice(&self.max_key);
        out.extend_from_slice(&self.post_end.to_le_bytes());
        out.extend_from_slice(&self.meta_start.to_le_bytes());
        out.extend_from_slice(&self.dict_start.to_le_bytes());
        out.extend_from_slice(&self.dict_len.to_le_bytes());
        out.extend_from_slice(&self.dict_index_rel_off.to_le_bytes());
        let page_count = self.meta_page_offsets.len().saturating_sub(1);
        out.extend_from_slice(&u32::try_from(page_count)?.to_le_bytes());
        for &off in &self.meta_page_offsets {
            out.extend_from_slice(&off.to_le_bytes());
        }
        Ok(out)
    }

    pub fn decode(bytes: &[u8]) -> CoreResult<Self> {
        // 4 + 4 + 8 + 18 + 18 + 8*5 + 4 = 96 bytes fixed header
        if bytes.len() < 96 || bytes[0..4] != PIX_MAGIC {
            return Err(CoreError::BadRequest("invalid .pix footer magic/len".into()));
        }
        let doc_count = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
        let total_tokens = u64::from_le_bytes(bytes[8..16].try_into().unwrap());
        let min_key: [u8; 18] = bytes[16..34].try_into().unwrap();
        let max_key: [u8; 18] = bytes[34..52].try_into().unwrap();
        let post_end = u64::from_le_bytes(bytes[52..60].try_into().unwrap());
        let meta_start = u64::from_le_bytes(bytes[60..68].try_into().unwrap());
        let dict_start = u64::from_le_bytes(bytes[68..76].try_into().unwrap());
        let dict_len = u64::from_le_bytes(bytes[76..84].try_into().unwrap());
        let dict_index_rel_off = u64::from_le_bytes(bytes[84..92].try_into().unwrap());
        let page_count = u32::from_le_bytes(bytes[92..96].try_into().unwrap()) as usize;
        let expected_offsets = page_count
            .checked_add(1)
            .ok_or_else(|| CoreError::BadRequest("pix page_count overflow".into()))?;
        let need_len = 96usize
            .checked_add(expected_offsets.checked_mul(8).ok_or_else(|| {
                CoreError::BadRequest("pix page_count overflow".into())
            })?)
            .ok_or_else(|| CoreError::BadRequest("pix footer size overflow".into()))?;
        if bytes.len() < need_len {
            return Err(CoreError::BadRequest("truncated .pix page offset table".into()));
        }
        let mut meta_page_offsets = Vec::with_capacity(expected_offsets.min(bytes.len() / 8));
        for i in 0..expected_offsets {
            let off = 96 + i * 8;
            let val = u64::from_le_bytes(bytes[off..off + 8].try_into().unwrap());
            if let Some(&prev) = meta_page_offsets.last()
                && val < prev
            {
                return Err(CoreError::BadRequest("non-monotonic .pix meta_page_offsets".into()));
            }
            meta_page_offsets.push(val);
        }
        Ok(Self {
            doc_count,
            total_tokens,
            min_key,
            max_key,
            post_end,
            meta_start,
            dict_start,
            dict_len,
            dict_index_rel_off,
            meta_page_offsets,
        })
    }
}

/// `FileHandle` backed by the in-memory `SSTableIndex` + 20-byte sstable trailer suffix of a `.pix`
/// dictionary, enabling `Dictionary::<TermMetaSSTable>::open` from a 1-Range footer read with zero
/// `Send + Sync` async `Objects` constraints.
struct PixIndexHandle {
    index_bytes: OwnedBytes,
    index_start: usize,
    total_len: usize,
}

impl fmt::Debug for PixIndexHandle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PixIndexHandle")
            .field("index_start", &self.index_start)
            .field("total_len", &self.total_len)
            .finish()
    }
}

impl HasLen for PixIndexHandle {
    fn len(&self) -> usize {
        self.total_len
    }
}

impl FileHandle for PixIndexHandle {
    fn read_bytes(&self, range: Range<usize>) -> io::Result<OwnedBytes> {
        if range.start < self.index_start || range.end > self.total_len || range.start > range.end
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "PixIndexHandle out-of-bounds read {:?} (index_start={}, total_len={})",
                    range, self.index_start, self.total_len
                ),
            ));
        }
        let rel = (range.start - self.index_start)..(range.end - self.index_start);
        if rel.end > self.index_bytes.len() {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                format!(
                    "PixIndexHandle truncated index bytes: need {:?}, have {}",
                    rel,
                    self.index_bytes.len()
                ),
            ));
        }
        Ok(self.index_bytes.slice(rel))
    }
}

#[derive(Clone)]
pub struct PixReader {
    pub pix_key: String,
    pub footer: PixFooter,
    pub dict: Dictionary<TermMetaSSTable>,
    page_cache: BTreeMap<usize, Vec<DocMeta>>,
}

impl PixReader {
    /// Opens a `.pix` footer + sparse `SSTableIndex` in 1 Range GET when the tail fits inside
    /// `FOOTER_TAIL_READ_BYTES` (64 KiB), or 1 follow-up Range GET for huge dictionaries/page tables.
    pub async fn open(objs: &impl Objects, pix_key: &str) -> CoreResult<Self> {
        let size = objs.head_size(pix_key).await?;
        if size < PIX_TRAILER_LEN as u64 {
            return Err(CoreError::BadRequest(format!(
                "corrupt .pix {pix_key}: len {size} < trailer"
            )));
        }
        let tail_start = size.saturating_sub(FOOTER_TAIL_READ_BYTES as u64);
        let tail = objs.get_range(pix_key, tail_start, size).await?;
        if tail.len() < PIX_TRAILER_LEN {
            return Err(CoreError::BadRequest("short .pix trailer read".into()));
        }
        let tr = &tail[tail.len() - PIX_TRAILER_LEN..];
        let footer_start = u64::from_le_bytes(tr[0..8].try_into().unwrap());
        let ver = u32::from_le_bytes(tr[8..12].try_into().unwrap());
        if tr[12..16] != PIX_TRAILER_MAGIC || ver != PIX_VERSION {
            return Err(CoreError::BadRequest(format!(
                "invalid .pix trailer in {pix_key}"
            )));
        }
        let footer_end = size - PIX_TRAILER_LEN as u64;
        if footer_start >= footer_end {
            return Err(CoreError::BadRequest("invalid .pix footer_start".into()));
        }

        let footer_bytes: Vec<u8>;
        let footer_slice = if footer_start >= tail_start {
            let rel_s = usize::try_from(footer_start - tail_start)?;
            let rel_e = usize::try_from(footer_end - tail_start)?;
            if rel_s > rel_e || rel_e > tail.len() {
                return Err(CoreError::BadRequest("corrupt .pix footer tail slice".into()));
            }
            &tail[rel_s..rel_e]
        } else {
            footer_bytes = objs.get_range(pix_key, footer_start, footer_end).await?;
            &footer_bytes
        };
        let footer = PixFooter::decode(footer_slice)?;

        let dict_index_abs_start = footer
            .dict_start
            .checked_add(footer.dict_index_rel_off)
            .ok_or_else(|| CoreError::BadRequest("pix dict_index_abs_start overflow".into()))?;
        let dict_abs_end = footer
            .dict_start
            .checked_add(footer.dict_len)
            .ok_or_else(|| CoreError::BadRequest("pix dict_abs_end overflow".into()))?;
        if footer.dict_index_rel_off > footer.dict_len || dict_abs_end > size {
            return Err(CoreError::BadRequest(format!(
                "invalid .pix dict bounds in {pix_key}: start={}, idx_rel={}, len={}, size={size}",
                footer.dict_start, footer.dict_index_rel_off, footer.dict_len
            )));
        }

        let index_bytes = if dict_index_abs_start >= tail_start && dict_abs_end <= size {
            let rel_s = usize::try_from(dict_index_abs_start - tail_start)?;
            let rel_e = usize::try_from(dict_abs_end - tail_start)?;
            if rel_s > rel_e || rel_e > tail.len() {
                return Err(CoreError::BadRequest("corrupt .pix dict tail slice".into()));
            }
            tail[rel_s..rel_e].to_vec()
        } else if dict_index_abs_start < tail_start && tail_start < dict_abs_end {
            let mut prefix = objs
                .get_range(pix_key, dict_index_abs_start, tail_start)
                .await?;
            let rel_e = usize::try_from(dict_abs_end - tail_start)?;
            if rel_e > tail.len() {
                return Err(CoreError::BadRequest("corrupt .pix dict tail overlap".into()));
            }
            prefix.extend_from_slice(&tail[..rel_e]);
            prefix
        } else {
            objs.get_range(pix_key, dict_index_abs_start, dict_abs_end)
                .await?
        };
        let expected_index_len = footer.dict_len - footer.dict_index_rel_off;
        if index_bytes.len() as u64 != expected_index_len {
            return Err(CoreError::BadRequest("truncated .pix dict index bytes".into()));
        }

        let handle = PixIndexHandle {
            index_bytes: OwnedBytes::new(index_bytes),
            index_start: usize::try_from(footer.dict_index_rel_off)?,
            total_len: usize::try_from(footer.dict_len)?,
        };
        let dict = Dictionary::<TermMetaSSTable>::open(FileSlice::new(Arc::new(handle)))
            .map_err(|e| CoreError::BadRequest(format!("invalid .pix sstable index: {e}")))?;

        Ok(Self {
            pix_key: pix_key.to_owned(),
            footer,
            dict,
            page_cache: BTreeMap::new(),
        })
    }

    pub async fn lookup_term(
        &self,
        objs: &impl Objects,
        term: &[u8],
    ) -> CoreResult<Option<TermMeta>> {
        if self.dict.num_terms() == 0 {
            return Ok(None);
        }
        let Some(block_addr) = self.dict.sstable_index.get_block_with_key(term) else {
            return Ok(None);
        };
        if block_addr.byte_range.start > block_addr.byte_range.end
            || (block_addr.byte_range.end as u64) > self.footer.dict_index_rel_off
        {
            return Err(CoreError::BadRequest("corrupt .pix block_addr range".into()));
        }
        let abs_start = self
            .footer
            .dict_start
            .checked_add(block_addr.byte_range.start as u64)
            .ok_or_else(|| CoreError::BadRequest("pix lookup_term start overflow".into()))?;
        let abs_end = self
            .footer
            .dict_start
            .checked_add(block_addr.byte_range.end as u64)
            .ok_or_else(|| CoreError::BadRequest("pix lookup_term end overflow".into()))?;
        let block_bytes = objs.get_range(&self.pix_key, abs_start, abs_end).await?;
        let mut reader = TermMetaSSTable::reader(OwnedBytes::new(block_bytes));
        while reader
            .advance()
            .map_err(|e| CoreError::BadRequest(format!("corrupt .pix dict block: {e}")))?
        {
            match reader.key().cmp(term) {
                std::cmp::Ordering::Equal => return Ok(Some(reader.value().clone())),
                std::cmp::Ordering::Greater => break,
                std::cmp::Ordering::Less => {}
            }
        }
        Ok(None)
    }

    /// Scans all dictionary terms starting with `prefix` via 1 coalesced Range GET over the
    /// spanned SSTable blocks.
    pub async fn lookup_prefix(
        &self,
        objs: &impl Objects,
        prefix: &[u8],
    ) -> CoreResult<Vec<(Vec<u8>, TermMeta)>> {
        if self.dict.num_terms() == 0 || prefix.is_empty() {
            return Ok(Vec::new());
        }
        let Some(first_block) = self.dict.sstable_index.get_block_with_key(prefix) else {
            return Ok(Vec::new());
        };
        let max_dict_rel = usize::try_from(self.footer.dict_index_rel_off)?;
        let next_end = next_prefix_bytes(prefix);
        let end_rel = match next_end.as_deref() {
            Some(end_key) => self
                .dict
                .sstable_index
                .get_block_with_key(end_key)
                .map_or(max_dict_rel, |b| b.byte_range.end),
            None => max_dict_rel,
        };
        if end_rel <= first_block.byte_range.start {
            return Ok(Vec::new());
        }
        if end_rel > max_dict_rel {
            return Err(CoreError::BadRequest("corrupt .pix prefix end_rel".into()));
        }
        let abs_start = self
            .footer
            .dict_start
            .checked_add(first_block.byte_range.start as u64)
            .ok_or_else(|| CoreError::BadRequest("pix lookup_prefix start overflow".into()))?;
        let abs_end = self
            .footer
            .dict_start
            .checked_add(end_rel as u64)
            .ok_or_else(|| CoreError::BadRequest("pix lookup_prefix end overflow".into()))?;
        let block_bytes = objs.get_range(&self.pix_key, abs_start, abs_end).await?;
        let mut reader = TermMetaSSTable::reader(OwnedBytes::new(block_bytes));
        let mut matches = Vec::new();
        while reader
            .advance()
            .map_err(|e| CoreError::BadRequest(format!("corrupt .pix prefix blocks: {e}")))?
        {
            let k = reader.key();
            if k.starts_with(prefix) {
                matches.push((k.to_vec(), reader.value().clone()));
            } else if k > prefix {
                break;
            }
        }
        Ok(matches)
    }

    pub async fn get_meta_page(
        &mut self,
        objs: &impl Objects,
        page_idx: usize,
    ) -> CoreResult<&[DocMeta]> {
        if !self.page_cache.contains_key(&page_idx) {
            if page_idx
                .checked_add(1)
                .is_none_or(|next| next >= self.footer.meta_page_offsets.len())
            {
                return Err(CoreError::BadRequest(format!(
                    "meta page {page_idx} out of bounds"
                )));
            }
            let start = self.footer.meta_page_offsets[page_idx];
            let end = self.footer.meta_page_offsets[page_idx + 1];
            if start > end || end > self.footer.dict_start {
                return Err(CoreError::BadRequest("corrupt .pix meta page offsets".into()));
            }
            let bytes = objs.get_range(&self.pix_key, start, end).await?;
            let decoded = decode_meta_page(&bytes)?;
            self.page_cache.insert(page_idx, decoded);
        }
        Ok(self.page_cache.get(&page_idx).unwrap())
    }

    pub async fn get_doc_meta(&mut self, objs: &impl Objects, local_ord: u32) -> CoreResult<DocMeta> {
        let page_idx = (local_ord as usize) / META_PAGE_DOCS;
        let slot = (local_ord as usize) % META_PAGE_DOCS;
        let page = self.get_meta_page(objs, page_idx).await?;
        page.get(slot).copied().ok_or_else(|| {
            CoreError::BadRequest(format!("local_ord {local_ord} out of bounds in page {page_idx}"))
        })
    }

    pub async fn fetch_postings(
        &self,
        objs: &impl Objects,
        post_range: &Range<u64>,
    ) -> CoreResult<Vec<(u32, u32)>> {
        if post_range.start > post_range.end {
            return Err(CoreError::BadRequest("corrupt posting range".into()));
        }
        let bytes = objs
            .get_range(&self.pix_key, post_range.start, post_range.end)
            .await?;
        decode_all_postings(&bytes)
    }
}

pub fn next_prefix_bytes(prefix: &[u8]) -> Option<Vec<u8>> {
    let mut out = prefix.to_vec();
    while let Some(last) = out.last_mut() {
        if *last < u8::MAX {
            *last += 1;
            return Some(out);
        }
        out.pop();
    }
    None
}

// ============================================================================
// .pdc Document Store (16 KiB zstd frames)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PdcDoc {
    pub part: u16,
    pub kind: SearchKind,
    pub entry_id: Option<String>,
    pub text: String,
}

impl PdcDoc {
    fn encoded_len(&self) -> usize {
        2 + 1 + 1 + self.entry_id.as_ref().map_or(0, |e| 2 + e.len()) + 4 + self.text.len()
    }

    fn encode_into(&self, out: &mut Vec<u8>) -> CoreResult<()> {
        out.extend_from_slice(&self.part.to_le_bytes());
        out.push(self.kind as u8);
        match &self.entry_id {
            Some(eid) => {
                out.push(1);
                let len = u16::try_from(eid.len())
                    .map_err(|_| CoreError::BadRequest("entry_id exceeds u16::MAX".into()))?;
                out.extend_from_slice(&len.to_le_bytes());
                out.extend_from_slice(eid.as_bytes());
            }
            None => out.push(0),
        }
        let text_len = u32::try_from(self.text.len())?;
        out.extend_from_slice(&text_len.to_le_bytes());
        out.extend_from_slice(self.text.as_bytes());
        Ok(())
    }

    fn decode_from(bytes: &[u8], off: &mut usize) -> CoreResult<Self> {
        let hdr_end = off
            .checked_add(4)
            .ok_or_else(|| CoreError::BadRequest("pdc doc header offset overflow".into()))?;
        if bytes.len() < hdr_end {
            return Err(CoreError::BadRequest("truncated pdc doc header".into()));
        }
        let part = u16::from_le_bytes(bytes[*off..*off + 2].try_into().unwrap());
        let kind = SearchKind::from_u8(bytes[*off + 2])
            .map_err(|e| CoreError::BadRequest(format!("invalid pdc kind: {e}")))?;
        let has_eid = bytes[*off + 3];
        *off = hdr_end;
        let entry_id = if has_eid != 0 {
            let eid_len_end = off
                .checked_add(2)
                .ok_or_else(|| CoreError::BadRequest("pdc entry_id len offset overflow".into()))?;
            if bytes.len() < eid_len_end {
                return Err(CoreError::BadRequest("truncated pdc entry_id len".into()));
            }
            let elen = usize::from(u16::from_le_bytes(bytes[*off..*off + 2].try_into().unwrap()));
            *off = eid_len_end;
            let eid_end = off
                .checked_add(elen)
                .ok_or_else(|| CoreError::BadRequest("pdc entry_id offset overflow".into()))?;
            if bytes.len() < eid_end {
                return Err(CoreError::BadRequest("truncated pdc entry_id".into()));
            }
            let s = std::str::from_utf8(&bytes[*off..eid_end])
                .map_err(|e| CoreError::BadRequest(format!("invalid pdc entry_id utf8: {e}")))?
                .to_owned();
            *off = eid_end;
            Some(s)
        } else {
            None
        };
        let tlen_end = off
            .checked_add(4)
            .ok_or_else(|| CoreError::BadRequest("pdc text len offset overflow".into()))?;
        if bytes.len() < tlen_end {
            return Err(CoreError::BadRequest("truncated pdc text len".into()));
        }
        let tlen = usize::try_from(u32::from_le_bytes(bytes[*off..*off + 4].try_into().unwrap()))?;
        *off = tlen_end;
        let text_end = off
            .checked_add(tlen)
            .ok_or_else(|| CoreError::BadRequest("pdc text offset overflow".into()))?;
        if bytes.len() < text_end {
            return Err(CoreError::BadRequest("truncated pdc text".into()));
        }
        let text = std::str::from_utf8(&bytes[*off..text_end])
            .map_err(|e| CoreError::BadRequest(format!("invalid pdc text utf8: {e}")))?
            .to_owned();
        *off = text_end;
        Ok(Self {
            part,
            kind,
            entry_id,
            text,
        })
    }
}

pub struct PdcWriter<'a> {
    codec: &'a dyn ZstdCodec,
    out: Vec<u8>,
    frame_offsets: Vec<u64>,
    cur_raw: Vec<u8>,
    cur_count: u16,
}

impl<'a> PdcWriter<'a> {
    pub fn new(codec: &'a dyn ZstdCodec) -> Self {
        Self {
            codec,
            out: Vec::new(),
            frame_offsets: vec![0],
            cur_raw: vec![0, 0], // placeholder for count: u16
            cur_count: 0,
        }
    }

    pub fn push(&mut self, doc: &PdcDoc) -> CoreResult<(u32, u16)> {
        let doc_len = doc.encoded_len();
        if self.cur_count > 0
            && (self.cur_raw.len() + doc_len > PDC_TARGET_FRAME_BYTES
                || self.cur_count == u16::MAX)
        {
            self.flush_frame()?;
        }
        let block = u32::try_from(self.frame_offsets.len() - 1)?;
        let slot = self.cur_count;
        doc.encode_into(&mut self.cur_raw)?;
        self.cur_count += 1;
        if self.cur_raw.len() >= PDC_TARGET_FRAME_BYTES {
            self.flush_frame()?;
        }
        Ok((block, slot))
    }

    fn flush_frame(&mut self) -> CoreResult<()> {
        if self.cur_count == 0 {
            return Ok(());
        }
        self.cur_raw[0..2].copy_from_slice(&self.cur_count.to_le_bytes());
        let compressed = self
            .codec
            .compress(&self.cur_raw, PDC_ZSTD_LEVEL)
            .map_err(CoreError::Internal)?;
        self.out.extend_from_slice(&compressed);
        self.frame_offsets.push(u64::try_from(self.out.len())?);
        self.cur_raw.clear();
        self.cur_raw.extend_from_slice(&[0, 0]);
        self.cur_count = 0;
        Ok(())
    }

    pub fn finish(mut self) -> CoreResult<Vec<u8>> {
        self.flush_frame()?;
        let footer_start = u64::try_from(self.out.len())?;
        let frame_count = u32::try_from(self.frame_offsets.len().saturating_sub(1))?;
        for off in &self.frame_offsets {
            self.out.extend_from_slice(&off.to_le_bytes());
        }
        self.out.extend_from_slice(&footer_start.to_le_bytes());
        self.out.extend_from_slice(&frame_count.to_le_bytes());
        self.out.extend_from_slice(&PDC_MAGIC);
        Ok(self.out)
    }
}

/// Streaming `.pdc` document store writer backed by one `5 MiB` [`BufferedObjectWriter`]
/// (`RFC-007` §3.2.1 Phase A). Streams each `16 KiB` zstd frame directly into the slab writer
/// and releases its slab on `finish`.
pub struct StreamingPdcWriter<'a> {
    codec: &'a dyn ZstdCodec,
    writer: BufferedObjectWriter,
    frame_offsets: Vec<u64>,
    cur_raw: Vec<u8>,
    cur_count: u16,
}

impl<'a> StreamingPdcWriter<'a> {
    pub fn new(codec: &'a dyn ZstdCodec, writer: BufferedObjectWriter) -> Self {
        Self {
            codec,
            writer,
            frame_offsets: vec![0],
            cur_raw: vec![0, 0],
            cur_count: 0,
        }
    }

    pub async fn push<O, F>(
        &mut self,
        objs: &O,
        doc: &PdcDoc,
        on_upload_id: &mut F,
    ) -> CoreResult<(u32, u16)>
    where
        O: Objects,
        F: FnMut(&str) -> CoreResult<()>,
    {
        let doc_len = doc.encoded_len();
        if self.cur_count > 0
            && (self.cur_raw.len() + doc_len > PDC_TARGET_FRAME_BYTES
                || self.cur_count == u16::MAX)
        {
            self.flush_frame(objs, on_upload_id).await?;
        }
        let block = u32::try_from(self.frame_offsets.len() - 1)?;
        let slot = self.cur_count;
        doc.encode_into(&mut self.cur_raw)?;
        self.cur_count += 1;
        if self.cur_raw.len() >= PDC_TARGET_FRAME_BYTES {
            self.flush_frame(objs, on_upload_id).await?;
        }
        Ok((block, slot))
    }

    async fn flush_frame<O, F>(&mut self, objs: &O, on_upload_id: &mut F) -> CoreResult<()>
    where
        O: Objects,
        F: FnMut(&str) -> CoreResult<()>,
    {
        if self.cur_count == 0 {
            return Ok(());
        }
        self.cur_raw[0..2].copy_from_slice(&self.cur_count.to_le_bytes());
        let compressed = self
            .codec
            .compress(&self.cur_raw, PDC_ZSTD_LEVEL)
            .map_err(CoreError::Internal)?;
        self.writer.write(objs, &compressed, on_upload_id).await?;
        drop(compressed);
        self.frame_offsets.push(self.writer.bytes_written());
        if self.cur_raw.capacity() > PDC_TARGET_FRAME_BYTES * 8 {
            self.cur_raw = vec![0, 0];
        } else {
            self.cur_raw.clear();
            self.cur_raw.extend_from_slice(&[0, 0]);
        }
        self.cur_count = 0;
        Ok(())
    }

    pub async fn finish<O, F>(mut self, objs: &O, on_upload_id: &mut F) -> CoreResult<u64>
    where
        O: Objects,
        F: FnMut(&str) -> CoreResult<()>,
    {
        self.flush_frame(objs, on_upload_id).await?;
        let footer_start = self.writer.bytes_written();
        let frame_count = u32::try_from(self.frame_offsets.len().saturating_sub(1))?;
        let mut trailer = Vec::with_capacity(self.frame_offsets.len() * 8 + PDC_TRAILER_LEN);
        for off in &self.frame_offsets {
            trailer.extend_from_slice(&off.to_le_bytes());
        }
        trailer.extend_from_slice(&footer_start.to_le_bytes());
        trailer.extend_from_slice(&frame_count.to_le_bytes());
        trailer.extend_from_slice(&PDC_MAGIC);
        self.writer.write(objs, &trailer, on_upload_id).await?;
        drop(trailer);
        self.writer.finish(objs).await
    }

    pub async fn abort<O: Objects>(self, objs: &O) -> CoreResult<()> {
        self.writer.abort(objs).await
    }
}

pub fn decode_pdc_frame(codec: &dyn ZstdCodec, frame_bytes: &[u8]) -> CoreResult<Vec<PdcDoc>> {
    let raw = codec
        .decompress(frame_bytes)
        .map_err(|e| CoreError::BadRequest(format!("corrupt .pdc zstd frame: {e}")))?;
    if raw.len() < 2 {
        return Err(CoreError::BadRequest("truncated .pdc frame count".into()));
    }
    let count = usize::from(u16::from_le_bytes(raw[0..2].try_into().unwrap()));
    let mut off = 2usize;
    let mut docs = Vec::with_capacity(count.min(raw.len() / 8 + 1));
    for _ in 0..count {
        docs.push(PdcDoc::decode_from(&raw, &mut off)?);
    }
    Ok(docs)
}

#[derive(Clone, Debug)]
pub struct PdcReader {
    pub pdc_key: String,
    pub frame_offsets: Vec<u64>,
}

impl PdcReader {
    pub async fn open(objs: &impl Objects, pdc_key: &str) -> CoreResult<Self> {
        let size = objs.head_size(pdc_key).await?;
        if size < PDC_TRAILER_LEN as u64 {
            return Err(CoreError::BadRequest(format!("corrupt .pdc {pdc_key}")));
        }
        let tail_start = size.saturating_sub(FOOTER_TAIL_READ_BYTES as u64);
        let tail = objs.get_range(pdc_key, tail_start, size).await?;
        if tail.len() < PDC_TRAILER_LEN {
            return Err(CoreError::BadRequest("short .pdc trailer read".into()));
        }
        let tr = &tail[tail.len() - PDC_TRAILER_LEN..];
        let footer_start = u64::from_le_bytes(tr[0..8].try_into().unwrap());
        let frame_count_u32 = u32::from_le_bytes(tr[8..12].try_into().unwrap());
        if tr[12..16] != PDC_MAGIC {
            return Err(CoreError::BadRequest(format!(
                "invalid .pdc trailer magic in {pdc_key}"
            )));
        }
        let footer_end = size - PDC_TRAILER_LEN as u64;
        if footer_start > footer_end {
            return Err(CoreError::BadRequest("invalid .pdc footer_start".into()));
        }
        let expected_len = u64::from(frame_count_u32)
            .checked_add(1)
            .and_then(|n| n.checked_mul(8))
            .ok_or_else(|| CoreError::BadRequest("pdc frame_count overflow".into()))?;
        if footer_end - footer_start != expected_len {
            return Err(CoreError::BadRequest("corrupt .pdc footer size".into()));
        }
        let frame_count = usize::try_from(frame_count_u32)
            .map_err(|_| CoreError::BadRequest("pdc frame_count overflows usize".into()))?;
        let expected_bytes = usize::try_from(expected_len)
            .map_err(|_| CoreError::BadRequest("pdc footer bytes overflow usize".into()))?;

        let dir_owned: Vec<u8>;
        let dir_slice = if footer_start >= tail_start {
            let rs = usize::try_from(footer_start - tail_start)?;
            let re = usize::try_from(footer_end - tail_start)?;
            if rs > re || re > tail.len() {
                return Err(CoreError::BadRequest("corrupt .pdc tail slice".into()));
            }
            &tail[rs..re]
        } else {
            dir_owned = objs.get_range(pdc_key, footer_start, footer_end).await?;
            &dir_owned
        };
        if dir_slice.len() != expected_bytes {
            return Err(CoreError::BadRequest("truncated .pdc frame directory".into()));
        }
        let mut frame_offsets = Vec::with_capacity(expected_bytes / 8);
        for i in 0..=frame_count {
            let off = i * 8;
            let val = u64::from_le_bytes(dir_slice[off..off + 8].try_into().unwrap());
            if val > footer_start {
                return Err(CoreError::BadRequest(
                    "corrupt .pdc frame offset > footer_start".into(),
                ));
            }
            if let Some(&prev) = frame_offsets.last()
                && val < prev
            {
                return Err(CoreError::BadRequest(
                    "non-monotonic .pdc frame offsets".into(),
                ));
            }
            frame_offsets.push(val);
        }
        Ok(Self {
            pdc_key: pdc_key.to_owned(),
            frame_offsets,
        })
    }

    pub async fn read_frames(
        &self,
        objs: &impl Objects,
        codec: &dyn ZstdCodec,
        block_start: u32,
        block_end_inclusive: u32,
    ) -> CoreResult<Vec<(u32, Vec<PdcDoc>)>> {
        let s = block_start as usize;
        let e = block_end_inclusive as usize;
        if s > e || e.checked_add(1).is_none_or(|ep1| ep1 >= self.frame_offsets.len()) {
            return Err(CoreError::BadRequest(format!(
                "pdc frame range {s}..={e} out of bounds ({} frames)",
                self.frame_offsets.len().saturating_sub(1)
            )));
        }
        let abs_start = self.frame_offsets[s];
        let abs_end = self.frame_offsets[e + 1];
        if abs_start > abs_end {
            return Err(CoreError::BadRequest(
                "non-monotonic .pdc frame offsets".into(),
            ));
        }
        let coalesced = objs.get_range(&self.pdc_key, abs_start, abs_end).await?;
        let mut out = Vec::with_capacity(e - s + 1);
        for b in s..=e {
            let f_start = self.frame_offsets[b];
            let f_end = self.frame_offsets[b + 1];
            if f_start < abs_start || f_end < f_start || f_end > abs_end {
                return Err(CoreError::BadRequest(
                    "corrupt .pdc frame offset ordering".into(),
                ));
            }
            let rel_s = usize::try_from(f_start - abs_start)?;
            let rel_e = usize::try_from(f_end - abs_start)?;
            if rel_e > coalesced.len() {
                return Err(CoreError::BadRequest(
                    "truncated .pdc frame range read".into(),
                ));
            }
            out.push((b as u32, decode_pdc_frame(codec, &coalesced[rel_s..rel_e])?));
        }
        Ok(out)
    }
}

// ============================================================================
// Split Triplet Writer (used by Flush and Merge)
// ============================================================================

pub struct SplitInputDoc {
    pub key: DocKey,
    pub kind: SearchKind,
    pub entry_id: Option<String>,
    pub rules_ver: u32,
    pub text: String,
}

pub struct BuiltSplitTriplet {
    pub pix_bytes: Vec<u8>,
    pub ppos_bytes: Vec<u8>,
    pub pdc_bytes: Vec<u8>,
    pub doc_count: u32,
    pub total_tokens: u64,
    pub min_key: [u8; 18],
    pub max_key: [u8; 18],
    pub sid_bitmap_bytes: Vec<u8>,
    pub min_rules_ver: u32,
}

/// Builds a complete `.pix`/`.ppos`/`.pdc` split triplet from input docs (sorting descending by
/// `DocKey` and deduplicating identical `DocKey`s if needed).
pub fn write_split_triplet(
    codec: &dyn ZstdCodec,
    mut docs: Vec<SplitInputDoc>,
) -> CoreResult<BuiltSplitTriplet> {
    if docs.is_empty() {
        return Err(CoreError::BadRequest("cannot build empty split triplet".into()));
    }
    // Sort strictly descending by 18-byte BE DocKey.
    docs.sort_by_key(|a| std::cmp::Reverse(a.key.to_be_bytes()));
    docs.dedup_by(|a, b| a.key == b.key);

    let doc_count = u32::try_from(docs.len())?;
    let max_key = docs.first().unwrap().key.to_be_bytes();
    let min_key = docs.last().unwrap().key.to_be_bytes();

    let mut pdc_writer = PdcWriter::new(codec);
    let mut metas = Vec::with_capacity(docs.len());
    let mut bitmap = roaring::RoaringBitmap::new();
    let mut min_rules_ver = u32::MAX;
    let mut total_tokens = 0u64;

    // Accumulate term postings in sorted BTreeMap order (flush batches are bounded by flush_hot_bytes).
    let mut inverted: BTreeMap<Vec<u8>, Vec<(u32, Vec<u32>)>> = BTreeMap::new();

    for (ord_usize, doc) in docs.iter().enumerate() {
        let local_ord = u32::try_from(ord_usize)?;
        bitmap.insert(doc.key.sid);
        min_rules_ver = min_rules_ver.min(doc.rules_ver);

        let (pdc_block, pdc_slot) = pdc_writer.push(&PdcDoc {
            part: doc.key.part,
            kind: doc.kind,
            entry_id: doc.entry_id.clone(),
            text: doc.text.clone(),
        })?;

        let mut per_doc_terms: BTreeMap<Vec<u8>, Vec<u32>> = BTreeMap::new();
        let mut dl = 0u32;
        crate::tokenizer::tokenize_for_each(&doc.text, |term, pos, _| {
            dl = dl.saturating_add(1);
            per_doc_terms
                .entry(term.to_vec())
                .or_default()
                .push(pos);
        });
        total_tokens = total_tokens.saturating_add(u64::from(dl));
        for (term, positions) in per_doc_terms {
            inverted
                .entry(term)
                .or_default()
                .push((local_ord, positions));
        }

        metas.push(DocMeta {
            sid: doc.key.sid,
            at_ms: doc.key.at_ms,
            seq: doc.key.seq,
            part: doc.key.part,
            dl,
            pdc_block,
            pdc_slot,
        });
    }

    let pdc_bytes = pdc_writer.finish()?;

    // Write .pix & .ppos sections.
    let mut pix_bytes = Vec::new();
    let mut ppos_bytes = Vec::new();
    let mut dict_entries: Vec<(Vec<u8>, TermMeta)> = Vec::with_capacity(inverted.len());
    for (term, postings) in inverted {
        let df = u32::try_from(postings.len())?;
        let mut pw = TermPostingWriter::begin(&mut pix_bytes, &mut ppos_bytes, df)?;
        for (local_ord, positions) in postings {
            pw.push_doc(local_ord, &positions)?;
        }
        let tm = pw.finish()?;
        dict_entries.push((term, tm));
    }

    finalize_pix_after_postings(
        &mut pix_bytes,
        &metas,
        &dict_entries,
        doc_count,
        total_tokens,
        min_key,
        max_key,
    )?;

    let mut sid_bitmap_bytes = Vec::with_capacity(bitmap.serialized_size());
    bitmap
        .serialize_into(&mut sid_bitmap_bytes)
        .map_err(|e| CoreError::Internal(e.into()))?;

    Ok(BuiltSplitTriplet {
        pix_bytes,
        ppos_bytes,
        pdc_bytes,
        doc_count,
        total_tokens,
        min_key,
        max_key,
        sid_bitmap_bytes,
        min_rules_ver,
    })
}

/// Appends Section 2 (4,096-doc metadata pages), Section 3 (SSTable term dictionary), and
/// Section 4 (.pix footer + 16-byte trailer) onto `pix_bytes` after Section 1 (postings).
pub fn finalize_pix_after_postings(
    pix_bytes: &mut Vec<u8>,
    metas: &[DocMeta],
    dict_entries: &[(Vec<u8>, TermMeta)],
    doc_count: u32,
    total_tokens: u64,
    min_key: [u8; 18],
    max_key: [u8; 18],
) -> CoreResult<()> {
    let post_end = u64::try_from(pix_bytes.len())?;
    let meta_start = post_end;

    let mut meta_page_offsets = Vec::new();
    for chunk in metas.chunks(META_PAGE_DOCS) {
        meta_page_offsets.push(u64::try_from(pix_bytes.len())?);
        let page = encode_meta_page(chunk)?;
        pix_bytes.extend_from_slice(&page);
    }
    meta_page_offsets.push(u64::try_from(pix_bytes.len())?);

    let dict_start = u64::try_from(pix_bytes.len())?;
    let mut builder = Dictionary::<TermMetaSSTable>::builder(Vec::new())
        .map_err(|e| CoreError::Internal(e.into()))?;
    for (term, tm) in dict_entries {
        builder
            .insert(term, tm)
            .map_err(|e| CoreError::Internal(e.into()))?;
    }
    let dict_buf = builder
        .finish()
        .map_err(|e| CoreError::Internal(e.into()))?;
    let dict_len = u64::try_from(dict_buf.len())?;
    if dict_buf.len() < 20 {
        return Err(CoreError::Internal(anyhow::anyhow!(
            "sstable output shorter than 20-byte trailer"
        )));
    }
    let dict_index_rel_off =
        u64::from_le_bytes(dict_buf[dict_buf.len() - 20..dict_buf.len() - 12].try_into().unwrap());
    pix_bytes.extend_from_slice(&dict_buf);

    let footer_start = u64::try_from(pix_bytes.len())?;
    let footer = PixFooter {
        doc_count,
        total_tokens,
        min_key,
        max_key,
        post_end,
        meta_start,
        dict_start,
        dict_len,
        dict_index_rel_off,
        meta_page_offsets,
    };
    let footer_bytes = footer.encode_with_trailer()?;
    pix_bytes.extend_from_slice(&footer_bytes);
    pix_bytes.extend_from_slice(&footer_start.to_le_bytes());
    pix_bytes.extend_from_slice(&PIX_VERSION.to_le_bytes());
    pix_bytes.extend_from_slice(&PIX_TRAILER_MAGIC);
    Ok(())
}

/// Streaming equivalent of [`finalize_pix_after_postings`]: writes `DocMeta` pages, the already-built
/// SSTable dictionary buffer, and `.pix` footer + trailer directly into `pix_writer`
/// (`BufferedObjectWriter`), returning exact total `.pix` compressed bytes.
#[allow(clippy::too_many_arguments)]
pub async fn finalize_pix_streaming<O, F>(
    objs: &O,
    mut pix_writer: BufferedObjectWriter,
    on_pix_upload_id: &mut F,
    metas: &[DocMeta],
    dict_buf: Vec<u8>,
    doc_count: u32,
    total_tokens: u64,
    min_key: [u8; 18],
    max_key: [u8; 18],
) -> CoreResult<u64>
where
    O: Objects,
    F: FnMut(&str) -> CoreResult<()>,
{
    let post_end = pix_writer.bytes_written();
    let meta_start = post_end;

    let mut meta_page_offsets = Vec::with_capacity(metas.len().div_ceil(META_PAGE_DOCS) + 1);
    for chunk in metas.chunks(META_PAGE_DOCS) {
        meta_page_offsets.push(pix_writer.bytes_written());
        let page = encode_meta_page(chunk)?;
        pix_writer.write(objs, &page, on_pix_upload_id).await?;
    }
    meta_page_offsets.push(pix_writer.bytes_written());

    let dict_start = pix_writer.bytes_written();
    let dict_len = u64::try_from(dict_buf.len())?;
    if dict_buf.len() < 20 {
        return Err(CoreError::Internal(anyhow::anyhow!(
            "sstable output shorter than 20-byte trailer"
        )));
    }
    let dict_index_rel_off =
        u64::from_le_bytes(dict_buf[dict_buf.len() - 20..dict_buf.len() - 12].try_into().unwrap());
    pix_writer.write(objs, &dict_buf, on_pix_upload_id).await?;
    drop(dict_buf);

    let footer_start = pix_writer.bytes_written();
    let footer = PixFooter {
        doc_count,
        total_tokens,
        min_key,
        max_key,
        post_end,
        meta_start,
        dict_start,
        dict_len,
        dict_index_rel_off,
        meta_page_offsets,
    };
    let mut footer_tail = footer.encode_with_trailer()?;
    footer_tail.extend_from_slice(&footer_start.to_le_bytes());
    footer_tail.extend_from_slice(&PIX_VERSION.to_le_bytes());
    footer_tail.extend_from_slice(&PIX_TRAILER_MAGIC);
    pix_writer
        .write(objs, &footer_tail, on_pix_upload_id)
        .await?;
    drop(footer_tail);

    pix_writer.finish(objs).await
}

const DICT_STREAM_CHUNK_BYTES: usize = 256 * 1024;

/// Streaming SSTable dictionary reader across block-aligned ranged chunks (`<= 256 KiB` when
/// opened via [`DictStreamCursor::from_pix_reader`]).
/// Used by `merge_index_segments` to k-way merge dictionaries in bounded RAM.
pub struct DictStreamCursor {
    pix_key: String,
    dict: Option<Dictionary<TermMetaSSTable>>,
    dict_start: u64,
    dict_end: u64,
    buf_start: u64,
    buf: Vec<u8>,
    next_probe_key: Vec<u8>,
    last_block_end: usize,
    eof: bool,
    reader: Option<Reader<TermMetaValueReader>>,
    current: Option<(Vec<u8>, TermMeta)>,
}

impl DictStreamCursor {
    pub fn new(pix_key: String, dict_start: u64, dict_index_rel_off: u64) -> CoreResult<Self> {
        let dict_end = dict_start
            .checked_add(dict_index_rel_off)
            .ok_or_else(|| CoreError::BadRequest("pix dict_end overflow".into()))?;
        Ok(Self {
            pix_key,
            dict: None,
            dict_start,
            dict_end,
            buf_start: 0,
            buf: Vec::new(),
            next_probe_key: Vec::new(),
            last_block_end: 0,
            eof: dict_end <= dict_start,
            reader: None,
            current: None,
        })
    }

    /// Creates a block-aligned streaming cursor using `pix.dict.sstable_index` to walk SSTable
    /// blocks sequentially while coalescing reads into `<= 256 KiB` Range GETs.
    pub fn from_pix_reader(pix: &PixReader) -> CoreResult<Self> {
        let dict_start = pix.footer.dict_start;
        let dict_end = dict_start
            .checked_add(pix.footer.dict_index_rel_off)
            .ok_or_else(|| CoreError::BadRequest("pix dict_end overflow".into()))?;
        let eof = pix.dict.num_terms() == 0 || dict_end <= dict_start;
        Ok(Self {
            pix_key: pix.pix_key.clone(),
            dict: Some(pix.dict.clone()),
            dict_start,
            dict_end,
            buf_start: 0,
            buf: Vec::new(),
            next_probe_key: Vec::new(),
            last_block_end: 0,
            eof,
            reader: None,
            current: None,
        })
    }

    pub async fn advance(&mut self, objs: &impl Objects) -> CoreResult<Option<(Vec<u8>, TermMeta)>> {
        loop {
            if let Some(reader) = self.reader.as_mut() {
                if reader
                    .advance()
                    .map_err(|e| CoreError::BadRequest(format!("sstable stream advance: {e}")))?
                {
                    let key = reader.key().to_vec();
                    let val = reader.value().clone();
                    self.next_probe_key.clear();
                    self.next_probe_key.extend_from_slice(&key);
                    self.next_probe_key.push(0);
                    let item = (key, val);
                    self.current = Some(item.clone());
                    return Ok(Some(item));
                }
                self.reader = None;
            }
            if self.eof {
                self.current = None;
                return Ok(None);
            }
            if let Some(dict) = self.dict.as_ref() {
                let Some(block_addr) = dict.sstable_index.get_block_with_key(&self.next_probe_key)
                else {
                    self.eof = true;
                    self.buf.clear();
                    self.buf.shrink_to_fit();
                    self.current = None;
                    return Ok(None);
                };
                if block_addr.byte_range.start < self.last_block_end
                    || block_addr.byte_range.end <= block_addr.byte_range.start
                {
                    return Err(CoreError::BadRequest(
                        "corrupt .pix sstable block progression".into(),
                    ));
                }
                let abs_start = self
                    .dict_start
                    .checked_add(block_addr.byte_range.start as u64)
                    .ok_or_else(|| CoreError::BadRequest("pix dict block start overflow".into()))?;
                let abs_end = self
                    .dict_start
                    .checked_add(block_addr.byte_range.end as u64)
                    .ok_or_else(|| CoreError::BadRequest("pix dict block end overflow".into()))?;
                if abs_end > self.dict_end {
                    return Err(CoreError::BadRequest(
                        "corrupt .pix sstable block range".into(),
                    ));
                }
                self.last_block_end = block_addr.byte_range.end;

                let buf_end = self.buf_start.saturating_add(self.buf.len() as u64);
                if abs_start < self.buf_start || abs_end > buf_end {
                    let fetch_end = abs_start
                        .saturating_add(DICT_STREAM_CHUNK_BYTES as u64)
                        .max(abs_end)
                        .min(self.dict_end);
                    self.buf = objs.get_range(&self.pix_key, abs_start, fetch_end).await?;
                    self.buf_start = abs_start;
                }
                let rel_s = usize::try_from(abs_start - self.buf_start)?;
                let rel_e = usize::try_from(abs_end - self.buf_start)?;
                if rel_e > self.buf.len() {
                    return Err(CoreError::BadRequest(
                        "truncated .pix sstable block range".into(),
                    ));
                }
                let block_bytes = self.buf[rel_s..rel_e].to_vec();
                self.reader = Some(TermMetaSSTable::reader(OwnedBytes::new(block_bytes)));
                if abs_end >= self.dict_end {
                    self.eof = true;
                    self.buf.clear();
                    self.buf.shrink_to_fit();
                }
            } else {
                let bytes = objs
                    .get_range(&self.pix_key, self.dict_start, self.dict_end)
                    .await?;
                self.eof = true;
                self.reader = Some(TermMetaSSTable::reader(OwnedBytes::new(bytes)));
            }
        }
    }

    pub fn current(&self) -> Option<&(Vec<u8>, TermMeta)> {
        self.current.as_ref()
    }
}

/// Checks if a document `(sid, seq, part)` is suppressed by tombstones.
#[inline]
pub fn is_doc_dead(
    sid: u32,
    seq: u32,
    part: u16,
    dead_upto: &std::collections::HashMap<u32, u32>,
    dead_docs: &BTreeSet<(u32, u32, u16)>,
) -> bool {
    if dead_upto
        .get(&sid)
        .is_some_and(|&upto_seq| seq <= upto_seq)
    {
        return true;
    }
    dead_docs.contains(&(sid, seq, part))
}
