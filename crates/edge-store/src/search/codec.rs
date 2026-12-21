//! Split triplet binary codecs (`.pix`, `.ppos`, `.pdc`) using `tantivy-sstable`,
//! `tantivy-bitpacker`, and `&dyn ZstdCodec` (`wasm32-unknown-unknown`-clean).

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::fmt;
use std::io;
use std::ops::Range;
use std::sync::Arc;

use tantivy_bitpacker::{BitPacker, BitUnpacker, compute_num_bits};
use tantivy_common::file_slice::{FileHandle, FileSlice};
use tantivy_common::{HasLen, OwnedBytes};
use tantivy_sstable::value::{ValueReader, ValueWriter};
use serde::{Deserialize, Serialize};
use tantivy_sstable::{Dictionary, Reader, SSTable};

use crate::io::{Objects, UploadIdSink, ZstdCodec};
use crate::object_writer::BufferedObjectWriter;
use crate::{StoreError, StoreResult};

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
pub const MAX_CACHED_META_PAGES: usize = 16;
pub const MAX_PREFIX_TERMS: usize = 256;
pub const MAX_PHRASE_PREFIX_TERMS: usize = 32;
pub const MAX_PREFIX_DICT_RANGE_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_PREFIX_POSTINGS_RANGE_BYTES: u64 = 2 * 1024 * 1024;
pub const FOOTER_TAIL_READ_BYTES: usize = 64 * 1024;
pub const SKIP_ENTRY_BYTES: usize = 16;
pub const MAX_PPOS_BLOCK_VALS: usize = 1_048_576;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocKey {
    pub at_ms: i64,
    pub sid: u32,
    pub seq: u32,
    pub part: u16,
}

impl DocKey {
    pub const BYTE_LEN: usize = 18;

    #[inline]
    pub fn to_be_bytes(self) -> [u8; Self::BYTE_LEN] {
        let mut out = [0u8; Self::BYTE_LEN];
        let flipped_ts = (self.at_ms as u64) ^ (1u64 << 63);
        out[0..8].copy_from_slice(&flipped_ts.to_be_bytes());
        out[8..12].copy_from_slice(&self.sid.to_be_bytes());
        out[12..16].copy_from_slice(&self.seq.to_be_bytes());
        out[16..18].copy_from_slice(&self.part.to_be_bytes());
        out
    }

    #[inline]
    pub fn from_be_bytes(b: &[u8; Self::BYTE_LEN]) -> Self {
        let flipped_ts = u64::from_be_bytes(b[0..8].try_into().unwrap());
        let at_ms = (flipped_ts ^ (1u64 << 63)) as i64;
        let sid = u32::from_be_bytes(b[8..12].try_into().unwrap());
        let seq = u32::from_be_bytes(b[12..16].try_into().unwrap());
        let part = u16::from_be_bytes(b[16..18].try_into().unwrap());
        Self {
            at_ms,
            sid,
            seq,
            part,
        }
    }
}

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

fn init_posting_skip_table(pix: &mut Vec<u8>, df: u32) -> StoreResult<u32> {
    if df == 0 {
        return Err(StoreError::InvalidInput("cannot write empty term postings".into()));
    }
    let skip_count = df.div_ceil(POSTINGS_BLOCK_DOCS as u32);
    pix.extend_from_slice(&skip_count.to_le_bytes());
    let skip_bytes = (skip_count as usize)
        .checked_mul(SKIP_ENTRY_BYTES)
        .ok_or_else(|| StoreError::InvalidInput("skip table size overflow".into()))?;
    pix.resize(pix.len() + skip_bytes, 0);
    Ok(skip_count)
}

fn validate_posting_doc(
    prev_ord: Option<u32>,
    local_ord: u32,
    positions: &[u32],
) -> StoreResult<u32> {
    if positions.is_empty() {
        return Err(StoreError::InvalidInput("posting doc must have >= 1 position".into()));
    }
    if let Some(prev) = prev_ord
        && local_ord <= prev
    {
        return Err(StoreError::InvalidInput(format!(
            "non-increasing local_ord {local_ord} after {prev}"
        )));
    }
    Ok(u32::try_from(positions.len())?)
}

fn bitpack_u64s(vals: impl IntoIterator<Item = u64>, bits: u8, out: &mut Vec<u8>) -> StoreResult<()> {
    let mut packer = BitPacker::new();
    for v in vals {
        packer
            .write(v, bits, out)
            .map_err(|e| StoreError::Io(e.into()))?;
    }
    packer.close(out).map_err(|e| StoreError::Io(e.into()))
}

fn encode_posting_and_ppos_block_payload<'a>(
    pix_blocks_out: &mut Vec<u8>,
    ppos_out: &mut Vec<u8>,
    prev_last_ord: Option<u32>,
    buf_ords: &[u32],
    buf_tfs: &[u32],
    pos_slices: impl Fn() -> Vec<&'a [u32]>,
) -> StoreResult<u32> {
    let last_ord = *buf_ords.last().unwrap();
    let count = buf_ords.len();
    let mut ord_deltas = Vec::with_capacity(count);
    let mut max_ord_delta = 0u64;
    let mut prev_expected = prev_last_ord.map_or(0, |p| p + 1);
    for &ord in buf_ords {
        let delta = u64::from(ord - prev_expected);
        max_ord_delta = max_ord_delta.max(delta);
        ord_deltas.push(delta);
        prev_expected = ord + 1;
    }

    let mut tf_deltas = Vec::with_capacity(count);
    let mut max_tf_delta = 0u64;
    for &tf in buf_tfs {
        let d = u64::from(tf - 1);
        max_tf_delta = max_tf_delta.max(d);
        tf_deltas.push(d);
    }

    let ord_bits = compute_num_bits(max_ord_delta);
    let tf_bits = compute_num_bits(max_tf_delta);
    pix_blocks_out.push((count - 1) as u8);
    pix_blocks_out.push(ord_bits);
    pix_blocks_out.push(tf_bits);
    bitpack_u64s(ord_deltas, ord_bits, pix_blocks_out)?;
    bitpack_u64s(tf_deltas, tf_bits, pix_blocks_out)?;

    let slices = pos_slices();
    let mut max_pos_val = 0u64;
    for positions in &slices {
        let mut prev = None::<u32>;
        for &pos in *positions {
            let val = match prev {
                None => u64::from(pos),
                Some(p) => {
                    if pos <= p {
                        return Err(StoreError::InvalidInput(format!(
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
    let max_tf_in_block = buf_tfs.iter().copied().max().unwrap_or(0);
    let mut pos_bits = compute_num_bits(max_pos_val);
    if pos_bits == 0 && max_tf_in_block > 1 {
        pos_bits = 1;
    }
    ppos_out.push(pos_bits);
    let mut pos_packer = BitPacker::new();
    for positions in &slices {
        let mut prev = None::<u32>;
        for &pos in *positions {
            let val = match prev {
                None => u64::from(pos),
                Some(p) => u64::from(pos - p - 1),
            };
            pos_packer
                .write(val, pos_bits, ppos_out)
                .map_err(|e| StoreError::Io(e.into()))?;
            prev = Some(pos);
        }
    }
    pos_packer
        .close(ppos_out)
        .map_err(|e| StoreError::Io(e.into()))?;
    Ok(last_ord)
}

#[allow(clippy::too_many_arguments)]
fn encode_posting_and_ppos_block<'a>(
    pix: &mut Vec<u8>,
    ppos_out: &mut Vec<u8>,
    slot_off: usize,
    post_block_rel_off: u32,
    ppos_block_rel_off: u64,
    prev_last_ord: Option<u32>,
    buf_ords: &[u32],
    buf_tfs: &[u32],
    pos_slices: impl Fn() -> Vec<&'a [u32]>,
) -> StoreResult<u32> {
    let last_ord = *buf_ords.last().unwrap();
    pix[slot_off..slot_off + 4].copy_from_slice(&last_ord.to_le_bytes());
    pix[slot_off + 4..slot_off + 8].copy_from_slice(&post_block_rel_off.to_le_bytes());
    pix[slot_off + 8..slot_off + 16].copy_from_slice(&ppos_block_rel_off.to_le_bytes());
    encode_posting_and_ppos_block_payload(
        pix,
        ppos_out,
        prev_last_ord,
        buf_ords,
        buf_tfs,
        pos_slices,
    )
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
    pub fn begin(pix: &'a mut Vec<u8>, ppos: &'a mut Vec<u8>, df: u32) -> StoreResult<Self> {
        let pix_term_start = u64::try_from(pix.len())?;
        let ppos_term_start = u64::try_from(ppos.len())?;
        let skip_count = init_posting_skip_table(pix, df)?;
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

    pub fn push_doc(&mut self, local_ord: u32, positions: &[u32]) -> StoreResult<()> {
        let prev = self.buf_ords.last().copied().or(self.prev_last_ord);
        let tf = validate_posting_doc(prev, local_ord, positions)?;
        self.total_tf = self.total_tf.saturating_add(u64::from(tf));
        self.buf_ords.push(local_ord);
        self.buf_tfs.push(tf);
        self.buf_positions.push(positions.to_vec());
        if self.buf_ords.len() == POSTINGS_BLOCK_DOCS {
            self.flush_block()?;
        }
        Ok(())
    }

    fn flush_block(&mut self) -> StoreResult<()> {
        if self.buf_ords.is_empty() {
            return Ok(());
        }
        let skip_idx = self.skips_written as usize;
        if skip_idx >= self.skip_count as usize {
            return Err(StoreError::InvalidInput("term posting df exceeded declared skip_count".into()));
        }
        let post_block_rel_off = u32::try_from(self.pix.len() as u64 - self.blocks_base_off)?;
        let ppos_block_rel_off = self.ppos.len() as u64 - self.ppos_term_start;
        let slot_off = self.pix_term_start as usize + 4 + skip_idx * SKIP_ENTRY_BYTES;
        let last_ord = encode_posting_and_ppos_block(
            self.pix,
            self.ppos,
            slot_off,
            post_block_rel_off,
            ppos_block_rel_off,
            self.prev_last_ord,
            &self.buf_ords,
            &self.buf_tfs,
            || self.buf_positions.iter().map(Vec::as_slice).collect(),
        )?;
        self.prev_last_ord = Some(last_ord);
        self.skips_written += 1;
        self.buf_ords.clear();
        self.buf_tfs.clear();
        self.buf_positions.clear();
        Ok(())
    }

    pub fn finish(mut self) -> StoreResult<TermMeta> {
        self.flush_block()?;
        if self.skips_written != self.skip_count {
            return Err(StoreError::InvalidInput(format!(
                "term postings wrote {} blocks != declared skip_count {}",
                self.skips_written, self.skip_count
            )));
        }
        Ok(TermMeta {
            df: self.df,
            total_tf: self.total_tf,
            post_range: self.pix_term_start..u64::try_from(self.pix.len())?,
            ppos_range: self.ppos_term_start..u64::try_from(self.ppos.len())?,
        })
    }
}

/// Streaming single-term posting + position writer targeting [`BufferedObjectWriter`] sinks
/// (`RFC-007` §3.2.1). Supports unknown upfront `df`: accumulates 16-byte [`SkipEntry`]s and
/// compressed `.pix` posting blocks in reused scratch buffers while flushing `.ppos` blocks
/// immediately every 128 docs (`O(128)` position RAM regardless of term frequency).
pub struct StreamingTermPostingWriter<'a> {
    pix_blocks_buf: &'a mut Vec<u8>,
    skips_buf: &'a mut Vec<SkipEntry>,
    ppos_blk_buf: &'a mut Vec<u8>,
    pix_term_start: u64,
    ppos_term_start: u64,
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
        pix_blocks_buf: &'a mut Vec<u8>,
        skips_buf: &'a mut Vec<SkipEntry>,
        ppos_blk_buf: &'a mut Vec<u8>,
        pix_term_start: u64,
        ppos_term_start: u64,
    ) -> Self {
        pix_blocks_buf.clear();
        skips_buf.clear();
        ppos_blk_buf.clear();
        Self {
            pix_blocks_buf,
            skips_buf,
            ppos_blk_buf,
            pix_term_start,
            ppos_term_start,
            prev_last_ord: None,
            df: 0,
            total_tf: 0,
            buf_ords: Vec::with_capacity(POSTINGS_BLOCK_DOCS),
            buf_tfs: Vec::with_capacity(POSTINGS_BLOCK_DOCS),
            buf_positions: Vec::new(),
            buf_pos_lens: Vec::with_capacity(POSTINGS_BLOCK_DOCS),
        }
    }

    #[inline]
    pub fn doc_count(&self) -> u32 {
        self.df
    }

    pub async fn push_doc<O, E, S>(
        &mut self,
        objs: &O,
        ppos_writer: &mut BufferedObjectWriter,
        sink: &S,
        local_ord: u32,
        positions: &[u32],
    ) -> Result<(), E>
    where
        O: Objects,
        E: From<StoreError>,
        S: UploadIdSink<E>,
    {
        let prev = self.buf_ords.last().copied().or(self.prev_last_ord);
        let tf = validate_posting_doc(prev, local_ord, positions)?;
        self.df = self
            .df
            .checked_add(1)
            .ok_or_else(|| StoreError::InvalidInput("term df overflows u32".into()))?;
        self.total_tf = self.total_tf.saturating_add(u64::from(tf));
        self.buf_ords.push(local_ord);
        self.buf_tfs.push(tf);
        self.buf_positions.extend_from_slice(positions);
        self.buf_pos_lens.push(positions.len());
        if self.buf_ords.len() == POSTINGS_BLOCK_DOCS {
            self.flush_block(objs, ppos_writer, sink).await?;
        }
        Ok(())
    }

    async fn flush_block<O, E, S>(
        &mut self,
        objs: &O,
        ppos_writer: &mut BufferedObjectWriter,
        sink: &S,
    ) -> Result<(), E>
    where
        O: Objects,
        E: From<StoreError>,
        S: UploadIdSink<E>,
    {
        if self.buf_ords.is_empty() {
            return Ok(());
        }
        let post_block_rel_off =
            u32::try_from(self.pix_blocks_buf.len()).map_err(StoreError::from)?;
        let ppos_block_rel_off = ppos_writer.bytes_written() - self.ppos_term_start;
        self.ppos_blk_buf.clear();
        let last_ord = encode_posting_and_ppos_block_payload(
            self.pix_blocks_buf,
            self.ppos_blk_buf,
            self.prev_last_ord,
            &self.buf_ords,
            &self.buf_tfs,
            || {
                let mut off = 0usize;
                self.buf_pos_lens
                    .iter()
                    .map(|&plen| {
                        let s = &self.buf_positions[off..off + plen];
                        off += plen;
                        s
                    })
                    .collect()
            },
        )?;
        ppos_writer.write(objs, self.ppos_blk_buf, sink).await?;
        self.ppos_blk_buf.clear();

        self.skips_buf.push(SkipEntry {
            last_ord,
            post_block_rel_off,
            ppos_block_rel_off,
        });
        self.prev_last_ord = Some(last_ord);
        self.buf_ords.clear();
        self.buf_tfs.clear();
        self.buf_positions.clear();
        self.buf_pos_lens.clear();
        Ok(())
    }

    /// Finishes the term and writes `[skip_count][skip_table][posting_blocks]` into `pix_writer`.
    /// Returns `Ok(None)` without writing any bytes if zero docs were pushed.
    pub async fn finish<O, E, S>(
        mut self,
        objs: &O,
        pix_writer: &mut BufferedObjectWriter,
        ppos_writer: &mut BufferedObjectWriter,
        sink: &S,
    ) -> Result<Option<TermMeta>, E>
    where
        O: Objects,
        E: From<StoreError>,
        S: UploadIdSink<E>,
    {
        if self.df == 0 {
            return Ok(None);
        }
        self.flush_block(objs, ppos_writer, sink).await?;
        let skip_count = u32::try_from(self.skips_buf.len()).map_err(StoreError::from)?;
        // Reuse `ppos_blk_buf` to serialize `[skip_count][skip_table]` in one contiguous write.
        self.ppos_blk_buf.clear();
        self.ppos_blk_buf
            .reserve(4 + self.skips_buf.len() * SKIP_ENTRY_BYTES);
        self.ppos_blk_buf.extend_from_slice(&skip_count.to_le_bytes());
        for s in self.skips_buf.iter() {
            self.ppos_blk_buf.extend_from_slice(&s.last_ord.to_le_bytes());
            self.ppos_blk_buf
                .extend_from_slice(&s.post_block_rel_off.to_le_bytes());
            self.ppos_blk_buf
                .extend_from_slice(&s.ppos_block_rel_off.to_le_bytes());
        }
        pix_writer.write(objs, self.ppos_blk_buf, sink).await?;
        self.ppos_blk_buf.clear();
        pix_writer.write(objs, self.pix_blocks_buf, sink).await?;
        self.pix_blocks_buf.clear();
        self.skips_buf.clear();
        Ok(Some(TermMeta {
            df: self.df,
            total_tf: self.total_tf,
            post_range: self.pix_term_start..pix_writer.bytes_written(),
            ppos_range: self.ppos_term_start..ppos_writer.bytes_written(),
        }))
    }
}

pub fn decode_skip_table(term_post_bytes: &[u8]) -> StoreResult<(Vec<SkipEntry>, usize)> {
    if term_post_bytes.len() < 4 {
        return Err(StoreError::InvalidInput("truncated posting skip_count".into()));
    }
    let skip_count = u32::from_le_bytes(term_post_bytes[0..4].try_into().unwrap()) as usize;
    let table_end = 4usize
        .checked_add(
            skip_count
                .checked_mul(SKIP_ENTRY_BYTES)
                .ok_or_else(|| StoreError::InvalidInput("skip table overflow".into()))?,
        )
        .ok_or_else(|| StoreError::InvalidInput("skip table overflow".into()))?;
    if term_post_bytes.len() < table_end {
        return Err(StoreError::InvalidInput("truncated posting skip table".into()));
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

pub fn decode_posting_block(block_bytes: &[u8], expected_min_ord: u32) -> StoreResult<PostingBlock> {
    if block_bytes.len() < 3 {
        return Err(StoreError::InvalidInput("truncated posting block header".into()));
    }
    let count = usize::from(block_bytes[0]) + 1;
    let ord_bits = block_bytes[1];
    let tf_bits = block_bytes[2];
    if (ord_bits > 56 && ord_bits != 64) || (tf_bits > 56 && tf_bits != 64) {
        return Err(StoreError::InvalidInput("invalid bitpacker width in posting block".into()));
    }
    let ord_bytes_len = (count * usize::from(ord_bits)).div_ceil(8);
    let tf_bytes_len = (count * usize::from(tf_bits)).div_ceil(8);
    let total_need = 3 + ord_bytes_len + tf_bytes_len;
    if block_bytes.len() < total_need {
        return Err(StoreError::InvalidInput("truncated posting block payload".into()));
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
            .ok_or_else(|| StoreError::InvalidInput("posting ord overflow".into()))?;
        ords.push(ord);
        if i + 1 < count {
            prev_expected = ord
                .checked_add(1)
                .ok_or_else(|| StoreError::InvalidInput("posting ord overflow".into()))?;
        }

        let tf_m1 = u32::try_from(tf_unpacker.get(i as u32, tf_slice))?;
        tfs.push(tf_m1.saturating_add(1));
    }
    Ok(PostingBlock { ords, tfs })
}

pub fn decode_all_postings(term_post_bytes: &[u8]) -> StoreResult<Vec<(u32, u32)>> {
    let (skips, blocks_base) = decode_skip_table(term_post_bytes)?;
    let mut out = Vec::new();
    let mut prev_last_ord = None::<u32>;
    for (idx, skip) in skips.iter().enumerate() {
        if let Some(prev) = prev_last_ord
            && prev >= skip.last_ord
        {
            return Err(StoreError::InvalidInput("non-monotonic skip last_ord".into()));
        }
        let start = blocks_base
            .checked_add(usize::try_from(skip.post_block_rel_off)?)
            .ok_or_else(|| StoreError::InvalidInput("posting block start overflow".into()))?;
        let end = match skips.get(idx + 1) {
            Some(s) => blocks_base
                .checked_add(usize::try_from(s.post_block_rel_off)?)
                .ok_or_else(|| StoreError::InvalidInput("posting block end overflow".into()))?,
            None => term_post_bytes.len(),
        };
        if start > end || end > term_post_bytes.len() {
            return Err(StoreError::InvalidInput("corrupt posting block offset".into()));
        }
        let expected_min = match prev_last_ord {
            None => 0,
            Some(p) => p
                .checked_add(1)
                .ok_or_else(|| StoreError::InvalidInput("skip last_ord overflow".into()))?,
        };
        let blk = decode_posting_block(&term_post_bytes[start..end], expected_min)?;
        for (ord, tf) in blk.ords.into_iter().zip(blk.tfs) {
            out.push((ord, tf));
        }
        prev_last_ord = Some(skip.last_ord);
    }
    Ok(out)
}

fn parse_ppos_header(ppos_block_bytes: &[u8]) -> StoreResult<(u8, &[u8])> {
    let Some((&pos_bits, data)) = ppos_block_bytes.split_first() else {
        return Err(StoreError::InvalidInput("empty ppos block".into()));
    };
    if pos_bits > 56 && pos_bits != 64 {
        return Err(StoreError::InvalidInput("invalid ppos bit width".into()));
    }
    Ok((pos_bits, data))
}

fn unpack_ppos_run(
    unpacker: &BitUnpacker,
    data: &[u8],
    val_start: u32,
    tf: usize,
) -> StoreResult<Vec<u32>> {
    let mut raw_vals = vec![0u64; tf];
    unpacker.get_range(val_start, data, &mut raw_vals);
    let mut positions = Vec::with_capacity(tf);
    let mut prev = None::<u32>;
    for v in raw_vals {
        let delta = u32::try_from(v)?;
        let pos = match prev {
            None => delta,
            Some(p) => p
                .checked_add(delta)
                .and_then(|x| x.checked_add(1))
                .ok_or_else(|| StoreError::InvalidInput("ppos delta overflow".into()))?,
        };
        positions.push(pos);
        prev = Some(pos);
    }
    Ok(positions)
}

/// Decodes the positions for a single doc at slot `doc_idx_in_block` (with `val_start = sum(tfs[..doc_idx_in_block])`
/// and `tf = tfs[doc_idx_in_block]`) from a `.ppos` block slice.
pub fn decode_ppos_doc(ppos_block_bytes: &[u8], val_start: usize, tf: u32) -> StoreResult<Vec<u32>> {
    let (pos_bits, data) = parse_ppos_header(ppos_block_bytes)?;
    if pos_bits == 0 && tf > 1 {
        return Err(StoreError::InvalidInput("invalid ppos bit width 0 for tf > 1".into()));
    }
    let tf_usize = usize::try_from(tf)
        .map_err(|_| StoreError::InvalidInput("ppos tf overflows usize".into()))?;
    if tf_usize > MAX_PPOS_BLOCK_VALS {
        return Err(StoreError::InvalidInput("ppos tf exceeds block limit".into()));
    }
    let val_start_u32 = u32::try_from(val_start)
        .map_err(|_| StoreError::InvalidInput("ppos val_start overflows u32".into()))?;
    let end_bit = u64::try_from(val_start)
        .ok()
        .and_then(|s| s.checked_add(u64::from(tf)))
        .and_then(|n| n.checked_mul(u64::from(pos_bits)))
        .ok_or_else(|| StoreError::InvalidInput("ppos bit length overflow".into()))?;
    if end_bit.div_ceil(8) > data.len() as u64 {
        return Err(StoreError::InvalidInput("truncated ppos block data".into()));
    }
    unpack_ppos_run(&BitUnpacker::new(pos_bits), data, val_start_u32, tf_usize)
}

/// Decodes all docs' positions in a `.ppos` block given `tfs` from the corresponding `.pix` block.
pub fn decode_ppos_block(ppos_block_bytes: &[u8], tfs: &[u32]) -> StoreResult<Vec<Vec<u32>>> {
    let (pos_bits, data) = parse_ppos_header(ppos_block_bytes)?;
    let mut total_vals = 0u64;
    for &t in tfs {
        if pos_bits == 0 && t > 1 {
            return Err(StoreError::InvalidInput("invalid ppos bit width 0 for tf > 1".into()));
        }
        total_vals = total_vals
            .checked_add(u64::from(t))
            .ok_or_else(|| StoreError::InvalidInput("ppos total tf overflow".into()))?;
    }
    if total_vals > MAX_PPOS_BLOCK_VALS as u64 || (pos_bits == 0 && total_vals > 256) {
        return Err(StoreError::InvalidInput("ppos block total_vals exceeds limit".into()));
    }
    let end_bit = total_vals
        .checked_mul(u64::from(pos_bits))
        .ok_or_else(|| StoreError::InvalidInput("ppos bit length overflow".into()))?;
    if end_bit.div_ceil(8) > data.len() as u64 {
        return Err(StoreError::InvalidInput("truncated ppos block data".into()));
    }
    let unpacker = BitUnpacker::new(pos_bits);
    let mut out = Vec::with_capacity(tfs.len());
    let mut idx = 0usize;
    for &tf in tfs {
        let idx_u32 = u32::try_from(idx)
            .map_err(|_| StoreError::InvalidInput("ppos index overflows u32".into()))?;
        let tf_usize = usize::try_from(tf)
            .map_err(|_| StoreError::InvalidInput("ppos tf overflows usize".into()))?;
        idx = idx
            .checked_add(tf_usize)
            .ok_or_else(|| StoreError::InvalidInput("ppos index overflow".into()))?;
        out.push(unpack_ppos_run(&unpacker, data, idx_u32, tf_usize)?);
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

fn encode_u64_col(vals: &[u64], out: &mut Vec<u8>) -> StoreResult<()> {
    let min = vals.iter().copied().min().unwrap_or(0);
    let max_delta = vals.iter().map(|&v| v - min).max().unwrap_or(0);
    let bits = compute_num_bits(max_delta);
    out.extend_from_slice(&min.to_le_bytes());
    out.push(bits);
    let mut packer = BitPacker::new();
    for &v in vals {
        packer
            .write(v - min, bits, out)
            .map_err(|e| StoreError::Io(e.into()))?;
    }
    packer
        .close(out)
        .map_err(|e| StoreError::Io(e.into()))?;
    Ok(())
}

fn decode_u64_col(data: &[u8], offset: &mut usize, count: usize) -> StoreResult<Vec<u64>> {
    if data.len() < *offset + 9 {
        return Err(StoreError::InvalidInput("truncated meta u64 column".into()));
    }
    let min = u64::from_le_bytes(data[*offset..*offset + 8].try_into().unwrap());
    let bits = data[*offset + 8];
    *offset += 9;
    if bits > 56 && bits != 64 {
        return Err(StoreError::InvalidInput("invalid meta column bit width".into()));
    }
    let byte_len = (count * usize::from(bits)).div_ceil(8);
    if data.len() < *offset + byte_len {
        return Err(StoreError::InvalidInput("truncated meta u64 packed bytes".into()));
    }
    let slice = &data[*offset..*offset + byte_len];
    *offset += byte_len;
    let unpacker = BitUnpacker::new(bits);
    let mut deltas = vec![0u64; count];
    unpacker.get_range(0, slice, &mut deltas);
    for d in &mut deltas {
        *d = min
            .checked_add(*d)
            .ok_or_else(|| StoreError::InvalidInput("meta u64 overflow".into()))?;
    }
    Ok(deltas)
}

pub fn encode_meta_page(docs: &[DocMeta]) -> StoreResult<Vec<u8>> {
    if docs.is_empty() || docs.len() > META_PAGE_DOCS {
        return Err(StoreError::InvalidInput(format!(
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

pub fn decode_meta_page(page_bytes: &[u8]) -> StoreResult<Vec<DocMeta>> {
    if page_bytes.len() < 2 {
        return Err(StoreError::InvalidInput("truncated meta page header".into()));
    }
    let count = usize::from(u16::from_le_bytes(page_bytes[0..2].try_into().unwrap()));
    if count == 0 || count > META_PAGE_DOCS {
        return Err(StoreError::InvalidInput(format!("invalid meta page count {count}")));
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
    pub fn encode_with_trailer(&self) -> StoreResult<Vec<u8>> {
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

    pub fn decode(bytes: &[u8]) -> StoreResult<Self> {
        // 4 + 4 + 8 + 18 + 18 + 8*5 + 4 = 96 bytes fixed header
        if bytes.len() < 96 || bytes[0..4] != PIX_MAGIC {
            return Err(StoreError::InvalidInput("invalid .pix footer magic/len".into()));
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
            .ok_or_else(|| StoreError::InvalidInput("pix page_count overflow".into()))?;
        let need_len = 96usize
            .checked_add(expected_offsets.checked_mul(8).ok_or_else(|| {
                StoreError::InvalidInput("pix page_count overflow".into())
            })?)
            .ok_or_else(|| StoreError::InvalidInput("pix footer size overflow".into()))?;
        if bytes.len() < need_len {
            return Err(StoreError::InvalidInput("truncated .pix page offset table".into()));
        }
        let mut meta_page_offsets = Vec::with_capacity(expected_offsets.min(bytes.len() / 8));
        for i in 0..expected_offsets {
            let off = 96 + i * 8;
            let val = u64::from_le_bytes(bytes[off..off + 8].try_into().unwrap());
            if let Some(&prev) = meta_page_offsets.last()
                && val < prev
            {
                return Err(StoreError::InvalidInput("non-monotonic .pix meta_page_offsets".into()));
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
    page_cache_order: VecDeque<usize>,
}

impl PixReader {
    /// Opens a `.pix` footer + sparse `SSTableIndex` in 1 Range GET when the tail fits inside
    /// `FOOTER_TAIL_READ_BYTES` (64 KiB), or 1 follow-up Range GET for huge dictionaries/page tables.
    pub async fn open(objs: &impl Objects, pix_key: &str) -> StoreResult<Self> {
        let size = objs.head_size(pix_key).await?;
        if size < PIX_TRAILER_LEN as u64 {
            return Err(StoreError::InvalidInput(format!(
                "corrupt .pix {pix_key}: len {size} < trailer"
            )));
        }
        let tail_start = size.saturating_sub(FOOTER_TAIL_READ_BYTES as u64);
        let tail = objs.get_range(pix_key, tail_start, size).await?;
        if tail.len() < PIX_TRAILER_LEN {
            return Err(StoreError::InvalidInput("short .pix trailer read".into()));
        }
        let tr = &tail[tail.len() - PIX_TRAILER_LEN..];
        let footer_start = u64::from_le_bytes(tr[0..8].try_into().unwrap());
        let ver = u32::from_le_bytes(tr[8..12].try_into().unwrap());
        if tr[12..16] != PIX_TRAILER_MAGIC || ver != PIX_VERSION {
            return Err(StoreError::InvalidInput(format!(
                "invalid .pix trailer in {pix_key}"
            )));
        }
        let footer_end = size - PIX_TRAILER_LEN as u64;
        if footer_start >= footer_end {
            return Err(StoreError::InvalidInput("invalid .pix footer_start".into()));
        }

        let footer_bytes: Vec<u8>;
        let footer_slice = if footer_start >= tail_start {
            let rel_s = usize::try_from(footer_start - tail_start)?;
            let rel_e = usize::try_from(footer_end - tail_start)?;
            if rel_s > rel_e || rel_e > tail.len() {
                return Err(StoreError::InvalidInput("corrupt .pix footer tail slice".into()));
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
            .ok_or_else(|| StoreError::InvalidInput("pix dict_index_abs_start overflow".into()))?;
        let dict_abs_end = footer
            .dict_start
            .checked_add(footer.dict_len)
            .ok_or_else(|| StoreError::InvalidInput("pix dict_abs_end overflow".into()))?;
        if footer.dict_index_rel_off > footer.dict_len || dict_abs_end > size {
            return Err(StoreError::InvalidInput(format!(
                "invalid .pix dict bounds in {pix_key}: start={}, idx_rel={}, len={}, size={size}",
                footer.dict_start, footer.dict_index_rel_off, footer.dict_len
            )));
        }

        let index_bytes = if dict_index_abs_start >= tail_start && dict_abs_end <= size {
            let rel_s = usize::try_from(dict_index_abs_start - tail_start)?;
            let rel_e = usize::try_from(dict_abs_end - tail_start)?;
            if rel_s > rel_e || rel_e > tail.len() {
                return Err(StoreError::InvalidInput("corrupt .pix dict tail slice".into()));
            }
            tail[rel_s..rel_e].to_vec()
        } else if dict_index_abs_start < tail_start && tail_start < dict_abs_end {
            let mut prefix = objs
                .get_range(pix_key, dict_index_abs_start, tail_start)
                .await?;
            let rel_e = usize::try_from(dict_abs_end - tail_start)?;
            if rel_e > tail.len() {
                return Err(StoreError::InvalidInput("corrupt .pix dict tail overlap".into()));
            }
            prefix.extend_from_slice(&tail[..rel_e]);
            prefix
        } else {
            objs.get_range(pix_key, dict_index_abs_start, dict_abs_end)
                .await?
        };
        let expected_index_len = footer.dict_len - footer.dict_index_rel_off;
        if index_bytes.len() as u64 != expected_index_len {
            return Err(StoreError::InvalidInput("truncated .pix dict index bytes".into()));
        }

        let handle = PixIndexHandle {
            index_bytes: OwnedBytes::new(index_bytes),
            index_start: usize::try_from(footer.dict_index_rel_off)?,
            total_len: usize::try_from(footer.dict_len)?,
        };
        let dict = Dictionary::<TermMetaSSTable>::open(FileSlice::new(Arc::new(handle)))
            .map_err(|e| StoreError::InvalidInput(format!("invalid .pix sstable index: {e}")))?;

        Ok(Self {
            pix_key: pix_key.to_owned(),
            footer,
            dict,
            page_cache: BTreeMap::new(),
            page_cache_order: VecDeque::new(),
        })
    }

    pub async fn lookup_term(
        &self,
        objs: &impl Objects,
        term: &[u8],
    ) -> StoreResult<Option<TermMeta>> {
        if self.dict.num_terms() == 0 {
            return Ok(None);
        }
        let Some(block_addr) = self.dict.sstable_index.get_block_with_key(term) else {
            return Ok(None);
        };
        if block_addr.byte_range.start > block_addr.byte_range.end
            || (block_addr.byte_range.end as u64) > self.footer.dict_index_rel_off
        {
            return Err(StoreError::InvalidInput("corrupt .pix block_addr range".into()));
        }
        let abs_start = self
            .footer
            .dict_start
            .checked_add(block_addr.byte_range.start as u64)
            .ok_or_else(|| StoreError::InvalidInput("pix lookup_term start overflow".into()))?;
        let abs_end = self
            .footer
            .dict_start
            .checked_add(block_addr.byte_range.end as u64)
            .ok_or_else(|| StoreError::InvalidInput("pix lookup_term end overflow".into()))?;
        let block_bytes = objs.get_range(&self.pix_key, abs_start, abs_end).await?;
        let mut reader = TermMetaSSTable::reader(OwnedBytes::new(block_bytes));
        while reader
            .advance()
            .map_err(|e| StoreError::InvalidInput(format!("corrupt .pix dict block: {e}")))?
        {
            match reader.key().cmp(term) {
                std::cmp::Ordering::Equal => return Ok(Some(reader.value().clone())),
                std::cmp::Ordering::Greater => break,
                std::cmp::Ordering::Less => {}
            }
        }
        Ok(None)
    }

    /// Scans dictionary terms starting with `prefix` capped at [`MAX_PREFIX_TERMS`] and
    /// [`MAX_PREFIX_DICT_RANGE_BYTES`].
    pub async fn lookup_prefix(
        &self,
        objs: &impl Objects,
        prefix: &[u8],
    ) -> StoreResult<Vec<(Vec<u8>, TermMeta)>> {
        self.lookup_prefix_bounded(objs, prefix, MAX_PREFIX_TERMS, MAX_PREFIX_DICT_RANGE_BYTES)
            .await
    }

    /// Scans up to `max_terms` dictionary terms starting with `prefix` while capping total
    /// dictionary Range GET bytes to `max_dict_bytes` (always decoding complete SSTable blocks).
    pub async fn lookup_prefix_bounded(
        &self,
        objs: &impl Objects,
        prefix: &[u8],
        max_terms: usize,
        max_dict_bytes: u64,
    ) -> StoreResult<Vec<(Vec<u8>, TermMeta)>> {
        if self.dict.num_terms() == 0 || prefix.is_empty() || max_terms == 0 {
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
            return Err(StoreError::InvalidInput("corrupt .pix prefix end_rel".into()));
        }
        let abs_start = self
            .footer
            .dict_start
            .checked_add(first_block.byte_range.start as u64)
            .ok_or_else(|| StoreError::InvalidInput("pix lookup_prefix start overflow".into()))?;
        let abs_end = self
            .footer
            .dict_start
            .checked_add(end_rel as u64)
            .ok_or_else(|| StoreError::InvalidInput("pix lookup_prefix end overflow".into()))?;

        // Fast 1-Range-GET path when the spanned blocks fit within `max_dict_bytes`.
        if abs_end.saturating_sub(abs_start) <= max_dict_bytes {
            let block_bytes = objs.get_range(&self.pix_key, abs_start, abs_end).await?;
            let mut reader = TermMetaSSTable::reader(OwnedBytes::new(block_bytes));
            let mut matches = Vec::new();
            while reader
                .advance()
                .map_err(|e| StoreError::InvalidInput(format!("corrupt .pix prefix blocks: {e}")))?
            {
                let k = reader.key();
                if k.starts_with(prefix) {
                    matches.push((k.to_vec(), reader.value().clone()));
                    if matches.len() >= max_terms {
                        break;
                    }
                } else if k > prefix {
                    break;
                }
            }
            return Ok(matches);
        }

        // Bounded block-by-block walk when the prefix spans more than `max_dict_bytes`.
        let mut matches = Vec::new();
        let mut cur_block = first_block;
        let mut last_block_end = 0usize;
        let mut buf: Vec<u8> = Vec::new();
        let mut buf_start = 0u64;
        let mut bytes_fetched = 0u64;

        loop {
            if cur_block.byte_range.start < last_block_end
                || cur_block.byte_range.end <= cur_block.byte_range.start
                || cur_block.byte_range.end > end_rel
            {
                break;
            }
            let b_abs_start = self
                .footer
                .dict_start
                .checked_add(cur_block.byte_range.start as u64)
                .ok_or_else(|| StoreError::InvalidInput("pix prefix block start overflow".into()))?;
            let b_abs_end = self
                .footer
                .dict_start
                .checked_add(cur_block.byte_range.end as u64)
                .ok_or_else(|| StoreError::InvalidInput("pix prefix block end overflow".into()))?;
            let b_len = b_abs_end.saturating_sub(b_abs_start);
            let buf_end = buf_start.saturating_add(buf.len() as u64);
            if b_abs_start < buf_start || b_abs_end > buf_end {
                let remaining = max_dict_bytes.saturating_sub(bytes_fetched);
                if bytes_fetched > 0 && b_len > remaining {
                    break;
                }
                let fetch_span = remaining.max(b_len).min(DICT_STREAM_CHUNK_BYTES as u64);
                let fetch_end = b_abs_start
                    .saturating_add(fetch_span)
                    .max(b_abs_end)
                    .min(abs_end);
                buf = objs.get_range(&self.pix_key, b_abs_start, fetch_end).await?;
                buf_start = b_abs_start;
                bytes_fetched = bytes_fetched.saturating_add(buf.len() as u64);
            }
            let rel_s = usize::try_from(b_abs_start - buf_start)?;
            let rel_e = usize::try_from(b_abs_end - buf_start)?;
            if rel_e > buf.len() {
                return Err(StoreError::InvalidInput(
                    "truncated .pix prefix block range".into(),
                ));
            }
            let mut reader = TermMetaSSTable::reader(OwnedBytes::new(buf[rel_s..rel_e].to_vec()));
            let mut last_key_in_block: Vec<u8> = Vec::new();
            let mut stop = false;
            while reader
                .advance()
                .map_err(|e| StoreError::InvalidInput(format!("corrupt .pix prefix blocks: {e}")))?
            {
                let k = reader.key();
                last_key_in_block.clear();
                last_key_in_block.extend_from_slice(k);
                if k.starts_with(prefix) {
                    matches.push((k.to_vec(), reader.value().clone()));
                    if matches.len() >= max_terms {
                        stop = true;
                        break;
                    }
                } else if k > prefix {
                    stop = true;
                    break;
                }
            }
            last_block_end = cur_block.byte_range.end;
            if stop || last_key_in_block.is_empty() || last_block_end >= end_rel {
                break;
            }
            let Some(next_blk) = next_sstable_block_after(
                &self.dict.sstable_index,
                &last_key_in_block,
                last_block_end,
            )? else {
                break;
            };
            cur_block = next_blk;
        }
        Ok(matches)
    }

    /// Reads and decodes a single `DocMeta` page without inserting it into `page_cache`.
    /// Used by sequential full-segment scans (compaction Phase A, tombstone ratio checks) so
    /// `PixReader::page_cache` stays `O(1)`.
    pub async fn read_meta_page_uncached(
        &self,
        objs: &impl Objects,
        page_idx: usize,
    ) -> StoreResult<Vec<DocMeta>> {
        if page_idx
            .checked_add(1)
            .is_none_or(|next| next >= self.footer.meta_page_offsets.len())
        {
            return Err(StoreError::InvalidInput(format!(
                "meta page {page_idx} out of bounds"
            )));
        }
        let start = self.footer.meta_page_offsets[page_idx];
        let end = self.footer.meta_page_offsets[page_idx + 1];
        if start > end || end > self.footer.dict_start {
            return Err(StoreError::InvalidInput("corrupt .pix meta page offsets".into()));
        }
        let bytes = objs.get_range(&self.pix_key, start, end).await?;
        decode_meta_page(&bytes)
    }

    pub async fn get_meta_page(
        &mut self,
        objs: &impl Objects,
        page_idx: usize,
    ) -> StoreResult<&[DocMeta]> {
        if !self.page_cache.contains_key(&page_idx) {
            let decoded = self.read_meta_page_uncached(objs, page_idx).await?;
            while self.page_cache.len() >= MAX_CACHED_META_PAGES {
                if let Some(evict_idx) = self.page_cache_order.pop_front() {
                    self.page_cache.remove(&evict_idx);
                } else {
                    break;
                }
            }
            self.page_cache.insert(page_idx, decoded);
            self.page_cache_order.push_back(page_idx);
        }
        Ok(self.page_cache.get(&page_idx).unwrap())
    }

    pub async fn get_doc_meta(&mut self, objs: &impl Objects, local_ord: u32) -> StoreResult<DocMeta> {
        let page_idx = (local_ord as usize) / META_PAGE_DOCS;
        let slot = (local_ord as usize) % META_PAGE_DOCS;
        let page = self.get_meta_page(objs, page_idx).await?;
        page.get(slot).copied().ok_or_else(|| {
            StoreError::InvalidInput(format!("local_ord {local_ord} out of bounds in page {page_idx}"))
        })
    }

    pub async fn fetch_postings(
        &self,
        objs: &impl Objects,
        post_range: &Range<u64>,
    ) -> StoreResult<Vec<(u32, u32)>> {
        if post_range.start > post_range.end {
            return Err(StoreError::InvalidInput("corrupt posting range".into()));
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

/// Advances past the SSTable block ending at `cur_block_end` whose final decoded key is `last_key`.
///
/// `tantivy_sstable` shortens block upper-bound keys (`last_key <= sep < first_key_next`) by
/// incrementing a byte past the common prefix with the next block and truncating, so probing only
/// `last_key || 0x00` can still land inside the same block (`<= sep`). Probing shortened successor
/// prefixes from longest to shortest is guaranteed to step past `sep` while staying `< first_key_next`.
fn next_sstable_block_after(
    index: &tantivy_sstable::SSTableIndex,
    last_key: &[u8],
    cur_block_end: usize,
) -> StoreResult<Option<tantivy_sstable::BlockAddr>> {
    let mut probe = Vec::with_capacity(last_key.len() + 1);
    probe.extend_from_slice(last_key);
    probe.push(0);
    let Some(addr) = index.get_block_with_key(&probe) else {
        return Ok(None);
    };
    if addr.byte_range.start >= cur_block_end {
        return Ok(Some(addr));
    }

    for len in (1..=last_key.len()).rev() {
        let Some(mut cand) = next_prefix_bytes(&last_key[..len]) else {
            continue;
        };
        let Some(addr) = index.get_block_with_key(&cand) else {
            return Ok(None);
        };
        if addr.byte_range.start >= cur_block_end {
            return Ok(Some(addr));
        }
        cand.push(0);
        let Some(addr) = index.get_block_with_key(&cand) else {
            return Ok(None);
        };
        if addr.byte_range.start >= cur_block_end {
            return Ok(Some(addr));
        }
    }
    Err(StoreError::InvalidInput(
        "corrupt .pix sstable block progression".into(),
    ))
}

// ============================================================================
// .pdc Document Store (16 KiB zstd frames)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PdcDoc<K> {
    pub part: u16,
    pub kind: K,
    pub entry_id: Option<String>,
    pub text: String,
}

impl<K> PdcDoc<K> {
    fn decode_from_with<E, F>(bytes: &[u8], off: &mut usize, decode_kind: &mut F) -> Result<Self, E>
    where
        E: From<StoreError>,
        F: FnMut(u8) -> Result<K, E>,
    {
        let take = |off: &mut usize, n: usize, what: &str| -> StoreResult<&[u8]> {
            let end = off
                .checked_add(n)
                .filter(|&e| e <= bytes.len())
                .ok_or_else(|| StoreError::InvalidInput(format!("truncated {what}")))?;
            let s = &bytes[*off..end];
            *off = end;
            Ok(s)
        };
        let hdr = take(off, 4, "pdc doc header")?;
        let part = u16::from_le_bytes(hdr[0..2].try_into().unwrap());
        let kind = decode_kind(hdr[2])?;
        let entry_id = if hdr[3] != 0 {
            let elen = usize::from(u16::from_le_bytes(
                take(off, 2, "pdc entry_id len")?.try_into().unwrap(),
            ));
            let s = std::str::from_utf8(take(off, elen, "pdc entry_id")?)
                .map_err(|e| StoreError::InvalidInput(format!("invalid pdc entry_id utf8: {e}")))?;
            Some(s.to_owned())
        } else {
            None
        };
        let tlen = usize::try_from(u32::from_le_bytes(
            take(off, 4, "pdc text len")?.try_into().unwrap(),
        ))
        .map_err(StoreError::from)?;
        let text = std::str::from_utf8(take(off, tlen, "pdc text")?)
            .map_err(|e| StoreError::InvalidInput(format!("invalid pdc text utf8: {e}")))?
            .to_owned();
        Ok(Self {
            part,
            kind,
            entry_id,
            text,
        })
    }
}

fn pdc_doc_encoded_len(entry_id: Option<&str>, text: &str) -> usize {
    2 + 1 + 1 + entry_id.map_or(0, |e| 2 + e.len()) + 4 + text.len()
}

fn encode_pdc_doc_fields<K: Into<u8> + Copy>(
    part: u16,
    kind: K,
    entry_id: Option<&str>,
    text: &str,
    out: &mut Vec<u8>,
) -> StoreResult<()> {
    out.extend_from_slice(&part.to_le_bytes());
    out.push(kind.into());
    match entry_id {
        Some(eid) => {
            out.push(1);
            let len = u16::try_from(eid.len())
                .map_err(|_| StoreError::InvalidInput("entry_id exceeds u16::MAX".into()))?;
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(eid.as_bytes());
        }
        None => out.push(0),
    }
    let text_len = u32::try_from(text.len())?;
    out.extend_from_slice(&text_len.to_le_bytes());
    out.extend_from_slice(text.as_bytes());
    Ok(())
}

fn append_pdc_trailer(frame_offsets: &[u64], footer_start: u64, out: &mut Vec<u8>) -> StoreResult<()> {
    let frame_count = u32::try_from(frame_offsets.len().saturating_sub(1))?;
    for off in frame_offsets {
        out.extend_from_slice(&off.to_le_bytes());
    }
    out.extend_from_slice(&footer_start.to_le_bytes());
    out.extend_from_slice(&frame_count.to_le_bytes());
    out.extend_from_slice(&PDC_MAGIC);
    Ok(())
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

    pub fn push<K: Into<u8> + Copy>(&mut self, doc: &PdcDoc<K>) -> StoreResult<(u32, u16)> {
        self.push_borrowed(doc.part, doc.kind, doc.entry_id.as_deref(), &doc.text)
    }

    pub fn push_borrowed<K: Into<u8> + Copy>(
        &mut self,
        part: u16,
        kind: K,
        entry_id: Option<&str>,
        text: &str,
    ) -> StoreResult<(u32, u16)> {
        let doc_len = pdc_doc_encoded_len(entry_id, text);
        if self.cur_count > 0
            && (self.cur_raw.len() + doc_len > PDC_TARGET_FRAME_BYTES
                || self.cur_count == u16::MAX)
        {
            self.flush_frame()?;
        }
        let block = u32::try_from(self.frame_offsets.len() - 1)?;
        let slot = self.cur_count;
        encode_pdc_doc_fields(part, kind, entry_id, text, &mut self.cur_raw)?;
        self.cur_count += 1;
        if self.cur_raw.len() >= PDC_TARGET_FRAME_BYTES {
            self.flush_frame()?;
        }
        Ok((block, slot))
    }

    fn flush_frame(&mut self) -> StoreResult<()> {
        if self.cur_count == 0 {
            return Ok(());
        }
        self.cur_raw[0..2].copy_from_slice(&self.cur_count.to_le_bytes());
        let compressed = self
            .codec
            .compress(&self.cur_raw, PDC_ZSTD_LEVEL)
            .map_err(StoreError::Io)?;
        self.out.extend_from_slice(&compressed);
        self.frame_offsets.push(u64::try_from(self.out.len())?);
        self.cur_raw.clear();
        self.cur_raw.extend_from_slice(&[0, 0]);
        self.cur_count = 0;
        Ok(())
    }

    pub fn finish(mut self) -> StoreResult<Vec<u8>> {
        self.flush_frame()?;
        let footer_start = u64::try_from(self.out.len())?;
        append_pdc_trailer(&self.frame_offsets, footer_start, &mut self.out)?;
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

    pub async fn push<O, K, E, S>(
        &mut self,
        objs: &O,
        doc: &PdcDoc<K>,
        sink: &S,
    ) -> Result<(u32, u16), E>
    where
        O: Objects,
        K: Into<u8> + Copy,
        E: From<StoreError>,
        S: UploadIdSink<E>,
    {
        self.push_borrowed(objs, doc.part, doc.kind, doc.entry_id.as_deref(), &doc.text, sink)
            .await
    }

    pub async fn push_borrowed<O, K, E, S>(
        &mut self,
        objs: &O,
        part: u16,
        kind: K,
        entry_id: Option<&str>,
        text: &str,
        sink: &S,
    ) -> Result<(u32, u16), E>
    where
        O: Objects,
        K: Into<u8> + Copy,
        E: From<StoreError>,
        S: UploadIdSink<E>,
    {
        let doc_len = pdc_doc_encoded_len(entry_id, text);
        if self.cur_count > 0
            && (self.cur_raw.len() + doc_len > PDC_TARGET_FRAME_BYTES
                || self.cur_count == u16::MAX)
        {
            self.flush_frame(objs, sink).await?;
        }
        let block = u32::try_from(self.frame_offsets.len() - 1).map_err(StoreError::from)?;
        let slot = self.cur_count;
        encode_pdc_doc_fields(part, kind, entry_id, text, &mut self.cur_raw)?;
        self.cur_count += 1;
        if self.cur_raw.len() >= PDC_TARGET_FRAME_BYTES {
            self.flush_frame(objs, sink).await?;
        }
        Ok((block, slot))
    }

    async fn flush_frame<O, E, S>(&mut self, objs: &O, sink: &S) -> Result<(), E>
    where
        O: Objects,
        E: From<StoreError>,
        S: UploadIdSink<E>,
    {
        if self.cur_count == 0 {
            return Ok(());
        }
        self.cur_raw[0..2].copy_from_slice(&self.cur_count.to_le_bytes());
        let compressed = self
            .codec
            .compress(&self.cur_raw, PDC_ZSTD_LEVEL)
            .map_err(StoreError::Io)?;
        self.writer.write(objs, &compressed, sink).await?;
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

    pub async fn finish<O, E, S>(mut self, objs: &O, sink: &S) -> Result<u64, E>
    where
        O: Objects,
        E: From<StoreError>,
        S: UploadIdSink<E>,
    {
        self.flush_frame(objs, sink).await?;
        let footer_start = self.writer.bytes_written();
        let mut trailer = Vec::with_capacity(self.frame_offsets.len() * 8 + PDC_TRAILER_LEN);
        append_pdc_trailer(&self.frame_offsets, footer_start, &mut trailer)?;
        self.writer.write(objs, &trailer, sink).await?;
        drop(trailer);
        self.writer.finish(objs).await.map_err(E::from)
    }

    pub async fn abort<O: Objects>(self, objs: &O) -> StoreResult<()> {
        self.writer.abort(objs).await
    }
}

pub fn decode_pdc_frame_with<K, E, F>(
    codec: &dyn ZstdCodec,
    frame_bytes: &[u8],
    mut decode_kind: F,
) -> Result<Vec<PdcDoc<K>>, E>
where
    E: From<StoreError>,
    F: FnMut(u8) -> Result<K, E>,
{
    let raw = codec
        .decompress(frame_bytes)
        .map_err(|e| StoreError::InvalidInput(format!("corrupt .pdc zstd frame: {e}")))?;
    if raw.len() < 2 {
        return Err(E::from(StoreError::InvalidInput(
            "truncated .pdc frame count".into(),
        )));
    }
    let count = usize::from(u16::from_le_bytes(raw[0..2].try_into().unwrap()));
    let mut off = 2usize;
    let mut docs = Vec::with_capacity(count.min(raw.len() / 8 + 1));
    for _ in 0..count {
        docs.push(PdcDoc::decode_from_with(&raw, &mut off, &mut decode_kind)?);
    }
    Ok(docs)
}

#[derive(Clone, Debug)]
pub struct PdcReader {
    pub pdc_key: String,
    pub frame_offsets: Vec<u64>,
}

impl PdcReader {
    pub async fn open(objs: &impl Objects, pdc_key: &str) -> StoreResult<Self> {
        let size = objs.head_size(pdc_key).await?;
        if size < PDC_TRAILER_LEN as u64 {
            return Err(StoreError::InvalidInput(format!("corrupt .pdc {pdc_key}")));
        }
        let tail_start = size.saturating_sub(FOOTER_TAIL_READ_BYTES as u64);
        let tail = objs.get_range(pdc_key, tail_start, size).await?;
        if tail.len() < PDC_TRAILER_LEN {
            return Err(StoreError::InvalidInput("short .pdc trailer read".into()));
        }
        let tr = &tail[tail.len() - PDC_TRAILER_LEN..];
        let footer_start = u64::from_le_bytes(tr[0..8].try_into().unwrap());
        let frame_count_u32 = u32::from_le_bytes(tr[8..12].try_into().unwrap());
        if tr[12..16] != PDC_MAGIC {
            return Err(StoreError::InvalidInput(format!(
                "invalid .pdc trailer magic in {pdc_key}"
            )));
        }
        let footer_end = size - PDC_TRAILER_LEN as u64;
        if footer_start > footer_end {
            return Err(StoreError::InvalidInput("invalid .pdc footer_start".into()));
        }
        let expected_len = u64::from(frame_count_u32)
            .checked_add(1)
            .and_then(|n| n.checked_mul(8))
            .ok_or_else(|| StoreError::InvalidInput("pdc frame_count overflow".into()))?;
        if footer_end - footer_start != expected_len {
            return Err(StoreError::InvalidInput("corrupt .pdc footer size".into()));
        }
        let frame_count = usize::try_from(frame_count_u32)
            .map_err(|_| StoreError::InvalidInput("pdc frame_count overflows usize".into()))?;
        let expected_bytes = usize::try_from(expected_len)
            .map_err(|_| StoreError::InvalidInput("pdc footer bytes overflow usize".into()))?;

        let dir_owned: Vec<u8>;
        let dir_slice = if footer_start >= tail_start {
            let rs = usize::try_from(footer_start - tail_start)?;
            let re = usize::try_from(footer_end - tail_start)?;
            if rs > re || re > tail.len() {
                return Err(StoreError::InvalidInput("corrupt .pdc tail slice".into()));
            }
            &tail[rs..re]
        } else {
            dir_owned = objs.get_range(pdc_key, footer_start, footer_end).await?;
            &dir_owned
        };
        if dir_slice.len() != expected_bytes {
            return Err(StoreError::InvalidInput("truncated .pdc frame directory".into()));
        }
        let mut frame_offsets = Vec::with_capacity(expected_bytes / 8);
        for i in 0..=frame_count {
            let off = i * 8;
            let val = u64::from_le_bytes(dir_slice[off..off + 8].try_into().unwrap());
            if val > footer_start {
                return Err(StoreError::InvalidInput(
                    "corrupt .pdc frame offset > footer_start".into(),
                ));
            }
            if let Some(&prev) = frame_offsets.last()
                && val < prev
            {
                return Err(StoreError::InvalidInput(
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

    pub async fn read_frames_with<K, E, F>(
        &self,
        objs: &impl Objects,
        codec: &dyn ZstdCodec,
        block_start: u32,
        block_end_inclusive: u32,
        mut decode_kind: F,
    ) -> Result<Vec<(u32, Vec<PdcDoc<K>>)>, E>
    where
        E: From<StoreError>,
        F: FnMut(u8) -> Result<K, E>,
    {
        let s = block_start as usize;
        let e = block_end_inclusive as usize;
        if s > e || e.checked_add(1).is_none_or(|ep1| ep1 >= self.frame_offsets.len()) {
            return Err(E::from(StoreError::InvalidInput(format!(
                "pdc frame range {s}..={e} out of bounds ({} frames)",
                self.frame_offsets.len().saturating_sub(1)
            ))));
        }
        let abs_start = self.frame_offsets[s];
        let abs_end = self.frame_offsets[e + 1];
        if abs_start > abs_end {
            return Err(E::from(StoreError::InvalidInput(
                "non-monotonic .pdc frame offsets".into(),
            )));
        }
        let coalesced = objs
            .get_range(&self.pdc_key, abs_start, abs_end)
            .await
            .map_err(StoreError::from)?;
        let mut out = Vec::with_capacity(e - s + 1);
        for b in s..=e {
            let f_start = self.frame_offsets[b];
            let f_end = self.frame_offsets[b + 1];
            if f_start < abs_start || f_end < f_start || f_end > abs_end {
                return Err(E::from(StoreError::InvalidInput(
                    "corrupt .pdc frame offset ordering".into(),
                )));
            }
            let rel_s = usize::try_from(f_start - abs_start).map_err(StoreError::from)?;
            let rel_e = usize::try_from(f_end - abs_start).map_err(StoreError::from)?;
            if rel_e > coalesced.len() {
                return Err(E::from(StoreError::InvalidInput(
                    "truncated .pdc frame range read".into(),
                )));
            }
            out.push((
                b as u32,
                decode_pdc_frame_with(codec, &coalesced[rel_s..rel_e], &mut decode_kind)?,
            ));
        }
        Ok(out)
    }
}

// ============================================================================
// Split Triplet Writer (used by Flush and Merge)
// ============================================================================

pub struct SplitInputDoc<K> {
    pub key: DocKey,
    pub kind: K,
    pub entry_id: Option<String>,
    pub rules_ver: u32,
    pub text: String,
}

/// Zero-copy borrowed input descriptor for streaming split builds when the caller retains `&str`.
pub struct SplitInputDocRef<'a, K> {
    pub key: DocKey,
    pub kind: K,
    pub entry_id: Option<&'a str>,
    pub rules_ver: u32,
    pub text: &'a str,
}

pub trait SplitDocInput {
    type Kind: Into<u8> + Copy;
    fn key(&self) -> DocKey;
    fn kind(&self) -> Self::Kind;
    fn entry_id(&self) -> Option<&str>;
    fn rules_ver(&self) -> u32;
    fn text(&self) -> &str;
}

impl<K: Into<u8> + Copy> SplitDocInput for SplitInputDoc<K> {
    type Kind = K;
    #[inline]
    fn key(&self) -> DocKey {
        self.key
    }
    #[inline]
    fn kind(&self) -> K {
        self.kind
    }
    #[inline]
    fn entry_id(&self) -> Option<&str> {
        self.entry_id.as_deref()
    }
    #[inline]
    fn rules_ver(&self) -> u32 {
        self.rules_ver
    }
    #[inline]
    fn text(&self) -> &str {
        &self.text
    }
}

impl<K: Into<u8> + Copy> SplitDocInput for SplitInputDocRef<'_, K> {
    type Kind = K;
    #[inline]
    fn key(&self) -> DocKey {
        self.key
    }
    #[inline]
    fn kind(&self) -> K {
        self.kind
    }
    #[inline]
    fn entry_id(&self) -> Option<&str> {
        self.entry_id
    }
    #[inline]
    fn rules_ver(&self) -> u32 {
        self.rules_ver
    }
    #[inline]
    fn text(&self) -> &str {
        self.text
    }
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

/// Summary metadata returned by [`stream_write_split_triplet`] after streaming `.pdc`, `.ppos`,
/// and `.pix` directly into `Objects`.
pub struct StreamedSplitTriplet {
    pub pix_bytes: u64,
    pub ppos_bytes: u64,
    pub pdc_bytes: u64,
    pub doc_count: u32,
    pub total_tokens: u64,
    pub min_key: [u8; 18],
    pub max_key: [u8; 18],
    pub sid_bitmap_bytes: Vec<u8>,
    pub min_rules_ver: u32,
}

/// Flat inverted index accumulator using a single contiguous `pos_arena: Vec<u32>` and flat
/// `postings: Vec<(u32, u32, u32, u32)>` (zero per-posting `Vec` heap allocations).
struct FlatInvertedIndex {
    term_map: HashMap<Box<[u8]>, u32>,
    vocab: Vec<Box<[u8]>>,
    pos_arena: Vec<u32>,
    /// `(term_id, local_ord, pos_start, pos_len)`
    postings: Vec<(u32, u32, u32, u32)>,
    doc_tokens: Vec<(u32, u32)>,
}

struct SortedFlatIndex {
    vocab: Vec<Box<[u8]>>,
    postings: Vec<(u32, u32, u32, u32)>,
    pos_arena: Vec<u32>,
}

impl FlatInvertedIndex {
    fn new() -> Self {
        Self {
            term_map: HashMap::new(),
            vocab: Vec::new(),
            pos_arena: Vec::new(),
            postings: Vec::new(),
            doc_tokens: Vec::new(),
        }
    }

    fn index_doc(&mut self, local_ord: u32, text: &str) -> StoreResult<u32> {
        self.doc_tokens.clear();
        let mut dl = 0u32;
        crate::search::tokenizer::tokenize_for_each(text, |term, pos, _| {
            dl = dl.saturating_add(1);
            let tid = if let Some(&id) = self.term_map.get(term) {
                id
            } else {
                let id = self.vocab.len() as u32;
                let boxed: Box<[u8]> = term.into();
                self.vocab.push(boxed.clone());
                self.term_map.insert(boxed, id);
                id
            };
            self.doc_tokens.push((tid, pos));
        });
        if self.doc_tokens.is_empty() {
            return Ok(dl);
        }
        self.doc_tokens.sort_unstable();
        let mut i = 0usize;
        while i < self.doc_tokens.len() {
            let tid = self.doc_tokens[i].0;
            let pos_start = u32::try_from(self.pos_arena.len())?;
            while i < self.doc_tokens.len() && self.doc_tokens[i].0 == tid {
                self.pos_arena.push(self.doc_tokens[i].1);
                i += 1;
            }
            let pos_len = u32::try_from(self.pos_arena.len())? - pos_start;
            self.postings.push((tid, local_ord, pos_start, pos_len));
        }
        Ok(dl)
    }

    /// Consumes the accumulator into lexicographically sorted vocab, postings, and position arena,
    /// releasing `term_map` and `doc_tokens` immediately.
    fn finish_sorted(mut self) -> SortedFlatIndex {
        drop(self.term_map);
        drop(self.doc_tokens);
        let n = self.vocab.len();
        let mut order: Vec<u32> = (0..n as u32).collect();
        order.sort_unstable_by(|&a, &b| self.vocab[a as usize].cmp(&self.vocab[b as usize]));
        let mut lex_rank = vec![0u32; n];
        for (rank, &old_id) in order.iter().enumerate() {
            lex_rank[old_id as usize] = rank as u32;
        }
        for p in &mut self.postings {
            p.0 = lex_rank[p.0 as usize];
        }
        drop(lex_rank);
        self.postings
            .sort_unstable_by_key(|&(lex_id, local_ord, _, _)| (lex_id, local_ord));
        let mut sorted_vocab: Vec<Box<[u8]>> = Vec::with_capacity(n);
        let mut slots: Vec<Option<Box<[u8]>>> = self.vocab.into_iter().map(Some).collect();
        for old_id in order {
            sorted_vocab.push(slots[old_id as usize].take().unwrap());
        }
        SortedFlatIndex {
            vocab: sorted_vocab,
            postings: self.postings,
            pos_arena: self.pos_arena,
        }
    }
}

/// Builds a complete `.pix`/`.ppos`/`.pdc` split triplet from input docs (sorting descending by
/// `DocKey` and deduplicating identical `DocKey`s if needed) using a flat position arena and
/// zero per-doc text cloning.
pub fn write_split_triplet<K: Into<u8> + Copy>(
    codec: &dyn ZstdCodec,
    mut docs: Vec<SplitInputDoc<K>>,
) -> StoreResult<BuiltSplitTriplet> {
    if docs.is_empty() {
        return Err(StoreError::InvalidInput("cannot build empty split triplet".into()));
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
    let mut inverted = FlatInvertedIndex::new();

    for (ord_usize, doc) in docs.into_iter().enumerate() {
        let local_ord = u32::try_from(ord_usize)?;
        bitmap.insert(doc.key.sid);
        min_rules_ver = min_rules_ver.min(doc.rules_ver);

        let (pdc_block, pdc_slot) = pdc_writer.push_borrowed(
            doc.key.part,
            doc.kind,
            doc.entry_id.as_deref(),
            &doc.text,
        )?;

        let dl = inverted.index_doc(local_ord, &doc.text)?;
        total_tokens = total_tokens.saturating_add(u64::from(dl));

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

    // Write .pix & .ppos sections directly from the flat arena.
    let SortedFlatIndex {
        vocab: sorted_vocab,
        postings,
        pos_arena,
    } = inverted.finish_sorted();
    let mut pix_bytes = Vec::new();
    let mut ppos_bytes = Vec::new();
    let mut dict_entries: Vec<(Vec<u8>, TermMeta)> = Vec::with_capacity(sorted_vocab.len());

    let mut pi = 0usize;
    while pi < postings.len() {
        let lex_id = postings[pi].0;
        let mut pj = pi + 1;
        while pj < postings.len() && postings[pj].0 == lex_id {
            pj += 1;
        }
        let df = u32::try_from(pj - pi)?;
        let mut pw = TermPostingWriter::begin(&mut pix_bytes, &mut ppos_bytes, df)?;
        for &(_, local_ord, pos_start, pos_len) in &postings[pi..pj] {
            let s = pos_start as usize;
            let e = s + pos_len as usize;
            pw.push_doc(local_ord, &pos_arena[s..e])?;
        }
        let tm = pw.finish()?;
        dict_entries.push((sorted_vocab[lex_id as usize].to_vec(), tm));
        pi = pj;
    }
    drop(postings);
    drop(pos_arena);
    drop(sorted_vocab);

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
        .map_err(|e| StoreError::Io(e.into()))?;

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

/// Streams a `.pdc` / `.ppos` / `.pix` split triplet directly into `objs` using reusable `5 MiB`
/// [`BufferedObjectWriter`] slabs and a flat position arena (zero full-object RAM buffering).
#[allow(clippy::too_many_arguments)]
pub async fn stream_write_split_triplet<O, D, E, S>(
    objs: &O,
    codec: &dyn ZstdCodec,
    pool: &crate::object_writer::SlabPool,
    pix_key: String,
    ppos_key: String,
    pdc_key: String,
    sink: &S,
    mut docs: Vec<D>,
) -> Result<StreamedSplitTriplet, E>
where
    O: Objects,
    D: SplitDocInput,
    E: From<StoreError>,
    S: UploadIdSink<E>,
{
    if docs.is_empty() {
        return Err(E::from(StoreError::InvalidInput(
            "cannot build empty split triplet".into(),
        )));
    }
    docs.sort_by_key(|a| std::cmp::Reverse(a.key().to_be_bytes()));
    docs.dedup_by(|a, b| a.key() == b.key());

    let doc_count = u32::try_from(docs.len()).map_err(StoreError::from)?;
    let max_key = docs.first().unwrap().key().to_be_bytes();
    let min_key = docs.last().unwrap().key().to_be_bytes();

    let mut pdc_writer = StreamingPdcWriter::new(codec, BufferedObjectWriter::new(pdc_key, pool));
    let mut metas = Vec::with_capacity(docs.len());
    let mut bitmap = roaring::RoaringBitmap::new();
    let mut min_rules_ver = u32::MAX;
    let mut total_tokens = 0u64;
    let mut inverted = FlatInvertedIndex::new();

    for (ord_usize, doc) in docs.into_iter().enumerate() {
        let local_ord = u32::try_from(ord_usize).map_err(StoreError::from)?;
        let key = doc.key();
        bitmap.insert(key.sid);
        min_rules_ver = min_rules_ver.min(doc.rules_ver());

        let (pdc_block, pdc_slot) = pdc_writer
            .push_borrowed(objs, key.part, doc.kind(), doc.entry_id(), doc.text(), sink)
            .await?;

        let dl = inverted.index_doc(local_ord, doc.text())?;
        total_tokens = total_tokens.saturating_add(u64::from(dl));

        metas.push(DocMeta {
            sid: key.sid,
            at_ms: key.at_ms,
            seq: key.seq,
            part: key.part,
            dl,
            pdc_block,
            pdc_slot,
        });
    }

    // Release `.pdc` 5 MiB slab back to pool before opening `.pix`/`.ppos` writers.
    let pdc_bytes = pdc_writer.finish(objs, sink).await?;

    let SortedFlatIndex {
        vocab: sorted_vocab,
        postings,
        pos_arena,
    } = inverted.finish_sorted();
    let mut pix_writer = BufferedObjectWriter::new(pix_key, pool);
    let mut ppos_writer = BufferedObjectWriter::new(ppos_key, pool);
    let mut dict_builder = Dictionary::<TermMetaSSTable>::builder(Vec::new())
        .map_err(|e| StoreError::Io(e.into()))?;

    let mut pix_blocks_scratch = Vec::new();
    let mut skips_scratch = Vec::new();
    let mut ppos_blk_scratch = Vec::new();

    let mut pi = 0usize;
    while pi < postings.len() {
        let lex_id = postings[pi].0;
        let mut pj = pi + 1;
        while pj < postings.len() && postings[pj].0 == lex_id {
            pj += 1;
        }
        let mut pw = StreamingTermPostingWriter::begin(
            &mut pix_blocks_scratch,
            &mut skips_scratch,
            &mut ppos_blk_scratch,
            pix_writer.bytes_written(),
            ppos_writer.bytes_written(),
        );
        for &(_, local_ord, pos_start, pos_len) in &postings[pi..pj] {
            let s = pos_start as usize;
            let e = s + pos_len as usize;
            pw.push_doc(objs, &mut ppos_writer, sink, local_ord, &pos_arena[s..e])
                .await?;
        }
        if let Some(tm) = pw
            .finish(objs, &mut pix_writer, &mut ppos_writer, sink)
            .await?
        {
            dict_builder
                .insert(&sorted_vocab[lex_id as usize], &tm)
                .map_err(|e| StoreError::Io(e.into()))?;
        }
        pi = pj;
    }

    drop(postings);
    drop(pos_arena);
    drop(sorted_vocab);
    drop(pix_blocks_scratch);
    drop(skips_scratch);
    drop(ppos_blk_scratch);

    let ppos_bytes = ppos_writer.finish(objs).await.map_err(E::from)?;
    let dict_buf = dict_builder
        .finish()
        .map_err(|e| StoreError::Io(e.into()))?;
    let pix_bytes = finalize_pix_streaming(
        objs,
        pix_writer,
        sink,
        &metas,
        dict_buf,
        doc_count,
        total_tokens,
        min_key,
        max_key,
    )
    .await?;

    let mut sid_bitmap_bytes = Vec::with_capacity(bitmap.serialized_size());
    bitmap
        .serialize_into(&mut sid_bitmap_bytes)
        .map_err(|e| StoreError::Io(e.into()))?;

    Ok(StreamedSplitTriplet {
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

fn extract_dict_index_rel_off(dict_buf: &[u8]) -> StoreResult<u64> {
    if dict_buf.len() < 20 {
        return Err(StoreError::Io(anyhow::anyhow!(
            "sstable output shorter than 20-byte trailer"
        )));
    }
    Ok(u64::from_le_bytes(
        dict_buf[dict_buf.len() - 20..dict_buf.len() - 12]
            .try_into()
            .unwrap(),
    ))
}

fn encode_pix_footer_and_trailer(footer: &PixFooter, footer_start: u64) -> StoreResult<Vec<u8>> {
    let mut out = footer.encode_with_trailer()?;
    out.extend_from_slice(&footer_start.to_le_bytes());
    out.extend_from_slice(&PIX_VERSION.to_le_bytes());
    out.extend_from_slice(&PIX_TRAILER_MAGIC);
    Ok(out)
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
) -> StoreResult<()> {
    let post_end = u64::try_from(pix_bytes.len())?;
    let meta_start = post_end;

    let mut meta_page_offsets = Vec::new();
    for chunk in metas.chunks(META_PAGE_DOCS) {
        meta_page_offsets.push(u64::try_from(pix_bytes.len())?);
        pix_bytes.extend_from_slice(&encode_meta_page(chunk)?);
    }
    meta_page_offsets.push(u64::try_from(pix_bytes.len())?);

    let dict_start = u64::try_from(pix_bytes.len())?;
    let mut builder = Dictionary::<TermMetaSSTable>::builder(Vec::new())
        .map_err(|e| StoreError::Io(e.into()))?;
    for (term, tm) in dict_entries {
        builder.insert(term, tm).map_err(|e| StoreError::Io(e.into()))?;
    }
    let dict_buf = builder.finish().map_err(|e| StoreError::Io(e.into()))?;
    let dict_len = u64::try_from(dict_buf.len())?;
    let dict_index_rel_off = extract_dict_index_rel_off(&dict_buf)?;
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
    pix_bytes.extend_from_slice(&encode_pix_footer_and_trailer(&footer, footer_start)?);
    Ok(())
}

/// Source of serialized SSTable dictionary bytes for [`finalize_pix_streaming_dict`].
pub enum StreamedDictSource {
    InMemory(Vec<u8>),
    SpilledObject {
        key: String,
        byte_len: u64,
        index_rel_off: u64,
    },
}

const DICT_SPILL_COPY_CHUNK_BYTES: u64 = 512 * 1024;

/// Streaming equivalent of [`finalize_pix_after_postings`]: writes `DocMeta` pages, the already-built
/// SSTable dictionary buffer, and `.pix` footer + trailer directly into `pix_writer`
/// (`BufferedObjectWriter`), returning exact total `.pix` compressed bytes.
#[allow(clippy::too_many_arguments)]
pub async fn finalize_pix_streaming<O, E, S>(
    objs: &O,
    pix_writer: BufferedObjectWriter,
    sink: &S,
    metas: &[DocMeta],
    dict_buf: Vec<u8>,
    doc_count: u32,
    total_tokens: u64,
    min_key: [u8; 18],
    max_key: [u8; 18],
) -> Result<u64, E>
where
    O: Objects,
    E: From<StoreError>,
    S: UploadIdSink<E>,
{
    finalize_pix_streaming_dict(
        objs,
        pix_writer,
        sink,
        metas,
        StreamedDictSource::InMemory(dict_buf),
        doc_count,
        total_tokens,
        min_key,
        max_key,
    )
    .await
}

/// Like [`finalize_pix_streaming`], accepting either an in-memory dictionary buffer or a spilled
/// temporary object key streamed in `512 KiB` chunks so large compactions never retain a
/// multi-tens-of-MiB SSTable dictionary in RAM.
#[allow(clippy::too_many_arguments)]
pub async fn finalize_pix_streaming_dict<O, E, S>(
    objs: &O,
    mut pix_writer: BufferedObjectWriter,
    sink: &S,
    metas: &[DocMeta],
    dict_source: StreamedDictSource,
    doc_count: u32,
    total_tokens: u64,
    min_key: [u8; 18],
    max_key: [u8; 18],
) -> Result<u64, E>
where
    O: Objects,
    E: From<StoreError>,
    S: UploadIdSink<E>,
{
    let post_end = pix_writer.bytes_written();
    let meta_start = post_end;

    let mut meta_page_offsets = Vec::with_capacity(metas.len().div_ceil(META_PAGE_DOCS) + 1);
    for chunk in metas.chunks(META_PAGE_DOCS) {
        meta_page_offsets.push(pix_writer.bytes_written());
        let page = encode_meta_page(chunk)?;
        pix_writer.write(objs, &page, sink).await?;
    }
    meta_page_offsets.push(pix_writer.bytes_written());

    let dict_start = pix_writer.bytes_written();
    let (dict_len, dict_index_rel_off) = match dict_source {
        StreamedDictSource::InMemory(dict_buf) => {
            let dict_len = u64::try_from(dict_buf.len()).map_err(StoreError::from)?;
            let dict_index_rel_off = extract_dict_index_rel_off(&dict_buf)?;
            pix_writer.write(objs, &dict_buf, sink).await?;
            drop(dict_buf);
            (dict_len, dict_index_rel_off)
        }
        StreamedDictSource::SpilledObject {
            key,
            byte_len,
            index_rel_off,
        } => {
            let mut off = 0u64;
            while off < byte_len {
                let end = off.saturating_add(DICT_SPILL_COPY_CHUNK_BYTES).min(byte_len);
                let chunk = objs.get_range(&key, off, end).await.map_err(StoreError::from)?;
                if chunk.is_empty() {
                    return Err(E::from(StoreError::InvalidInput(
                        "truncated spilled dictionary object".into(),
                    )));
                }
                pix_writer.write(objs, &chunk, sink).await?;
                off = off.saturating_add(chunk.len() as u64);
            }
            (byte_len, index_rel_off)
        }
    };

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
    let footer_tail = encode_pix_footer_and_trailer(&footer, footer_start)?;
    pix_writer.write(objs, &footer_tail, sink).await?;
    drop(footer_tail);

    pix_writer.finish(objs).await.map_err(E::from)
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
    last_key: Vec<u8>,
    last_block_end: usize,
    eof: bool,
    reader: Option<Reader<TermMetaValueReader>>,
    current: Option<(Vec<u8>, TermMeta)>,
}

impl DictStreamCursor {
    pub fn new(pix_key: String, dict_start: u64, dict_index_rel_off: u64) -> StoreResult<Self> {
        let dict_end = dict_start
            .checked_add(dict_index_rel_off)
            .ok_or_else(|| StoreError::InvalidInput("pix dict_end overflow".into()))?;
        Ok(Self {
            pix_key,
            dict: None,
            dict_start,
            dict_end,
            buf_start: 0,
            buf: Vec::new(),
            last_key: Vec::new(),
            last_block_end: 0,
            eof: dict_end <= dict_start,
            reader: None,
            current: None,
        })
    }

    /// Creates a block-aligned streaming cursor using `pix.dict.sstable_index` to walk SSTable
    /// blocks sequentially while coalescing reads into `<= 256 KiB` Range GETs.
    pub fn from_pix_reader(pix: &PixReader) -> StoreResult<Self> {
        let mut cursor = Self::new(
            pix.pix_key.clone(),
            pix.footer.dict_start,
            pix.footer.dict_index_rel_off,
        )?;
        cursor.eof |= pix.dict.num_terms() == 0;
        cursor.dict = Some(pix.dict.clone());
        Ok(cursor)
    }

    pub async fn advance(&mut self, objs: &impl Objects) -> StoreResult<Option<(Vec<u8>, TermMeta)>> {
        loop {
            if let Some(reader) = self.reader.as_mut() {
                if reader
                    .advance()
                    .map_err(|e| StoreError::InvalidInput(format!("sstable stream advance: {e}")))?
                {
                    let key = reader.key().to_vec();
                    let val = reader.value().clone();
                    self.last_key.clear();
                    self.last_key.extend_from_slice(&key);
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
                let maybe_block = if self.last_block_end == 0 {
                    dict.sstable_index.get_block_with_key(b"")
                } else {
                    next_sstable_block_after(
                        &dict.sstable_index,
                        &self.last_key,
                        self.last_block_end,
                    )?
                };
                let Some(block_addr) = maybe_block else {
                    self.eof = true;
                    self.buf.clear();
                    self.buf.shrink_to_fit();
                    self.current = None;
                    return Ok(None);
                };
                if block_addr.byte_range.start < self.last_block_end
                    || block_addr.byte_range.end <= block_addr.byte_range.start
                {
                    return Err(StoreError::InvalidInput(
                        "corrupt .pix sstable block progression".into(),
                    ));
                }
                let abs_start = self
                    .dict_start
                    .checked_add(block_addr.byte_range.start as u64)
                    .ok_or_else(|| StoreError::InvalidInput("pix dict block start overflow".into()))?;
                let abs_end = self
                    .dict_start
                    .checked_add(block_addr.byte_range.end as u64)
                    .ok_or_else(|| StoreError::InvalidInput("pix dict block end overflow".into()))?;
                if abs_end > self.dict_end {
                    return Err(StoreError::InvalidInput(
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
                    return Err(StoreError::InvalidInput(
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
