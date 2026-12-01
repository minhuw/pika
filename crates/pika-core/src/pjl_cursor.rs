//! Single-frame streaming `.pjl` cursor (`RFC-007` §3.2.1).
//!
//! [`PjlFrameCursor`] Range-reads and decompresses at most **1** `.pjl` frame (`<= 256 KiB`
//! normal) at a time, supporting `[from_seq, to_seq]` bounded reads, `[start_off, end_off)`
//! byte-range reads, and full-session streaming across [`ReadPin`] segments and tail chunks
//! without ever materializing a whole session in RAM.

use std::collections::HashMap;

use crate::catalog::{self, SegmentRow};
use crate::pjl::{
    FrameDirEntry, PjlFooter, PjlLine, fetch_pjl_footer, plan_pjl_frames,
};
use crate::read_pin::ReadPin;
use crate::traits::{Clock, Meta, Objects, ZstdCodec};
use crate::util::sha256_128;
use crate::{CoreError, CoreResult, ObjectsError};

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

    pub fn iter(&self) -> impl Iterator<Item = (u32, u64, &[u8])> + '_ {
        self.spans
            .iter()
            .map(|s| (s.seq, s.offset, &self.raw[s.start..s.end]))
    }
}

/// Decodes and integrity-checks a single `.pjl` frame (newline delimiters + `sha256_128`).
fn decode_single_frame(
    codec: &dyn ZstdCodec,
    footer: &PjlFooter,
    frame_idx: usize,
    comp_bytes: &[u8],
    seq_bounds: Option<(u32, u32)>,
    off_bounds: Option<(u64, u64)>,
) -> CoreResult<PjlDecodedFrame> {
    let frame: &FrameDirEntry = footer
        .frames
        .get(frame_idx)
        .ok_or_else(|| CoreError::BadRequest("pjl frame_idx out of bounds".to_owned()))?;
    let raw_len = usize::try_from(frame.raw_len)
        .map_err(|_| CoreError::BadRequest("frame raw_len exceeds usize".to_owned()))?;
    let raw = codec.decompress(comp_bytes)?;
    if raw.len() != raw_len {
        return Err(CoreError::Conflict(format!(
            "pjl frame decompressed length {} != expected {}",
            raw.len(),
            frame.raw_len
        )));
    }

    let start_idx = usize::try_from(frame.start_line_idx)
        .map_err(|_| CoreError::BadRequest("frame start_line_idx exceeds usize".to_owned()))?;
    let line_count = usize::try_from(frame.line_count)
        .map_err(|_| CoreError::BadRequest("frame line_count exceeds usize".to_owned()))?;
    let end_idx = start_idx
        .checked_add(line_count)
        .filter(|&e| e <= footer.lines.len())
        .ok_or_else(|| CoreError::BadRequest("pjl frame line range out of bounds".to_owned()))?;

    let mut cursor = 0usize;
    let mut cur_abs_off = footer
        .start_off
        .checked_add(frame.raw_off)
        .ok_or_else(|| CoreError::BadRequest("pjl cur_abs_off overflow".to_owned()))?;
    let mut spans = Vec::with_capacity(line_count);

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
        let line_slice = &raw[cursor..line_end];
        if sha256_128(line_slice) != entry.sha256_128 {
            return Err(CoreError::Conflict(format!(
                "pjl line {seq} sha256_128 checksum mismatch"
            )));
        }

        let wire_len = u64::from(entry.line_len) + 1;
        let abs_end = cur_abs_off
            .checked_add(wire_len)
            .ok_or_else(|| CoreError::BadRequest("pjl abs_off overflow".to_owned()))?;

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
        return Err(CoreError::Conflict(
            "pjl frame trailing bytes after lines".to_owned(),
        ));
    }

    Ok(PjlDecodedFrame {
        frame_idx,
        raw,
        spans,
    })
}

/// Plans inclusive frame index bounds `(f_lo, f_hi)` intersecting inclusive sequence range
/// `[from_seq, to_seq]`.
pub fn plan_pjl_frames_by_seq(
    footer: &PjlFooter,
    from_seq: u32,
    to_seq: u32,
) -> Option<(usize, usize)> {
    if from_seq > to_seq || footer.frames.is_empty() || footer.line_count == 0 {
        return None;
    }
    let seg_end_seq = footer.start_seq.checked_add(footer.line_count - 1)?;
    if to_seq < footer.start_seq || from_seq > seg_end_seq {
        return None;
    }
    let rel_from = from_seq.saturating_sub(footer.start_seq);
    let rel_to = to_seq.min(seg_end_seq) - footer.start_seq;

    let f_lo = footer
        .frames
        .partition_point(|f| f.start_line_idx.saturating_add(f.line_count) <= rel_from);
    if f_lo >= footer.frames.len() {
        return None;
    }
    let f_hi_exclusive = footer
        .frames
        .partition_point(|f| f.start_line_idx <= rel_to);
    if f_hi_exclusive <= f_lo {
        return None;
    }
    Some((f_lo, f_hi_exclusive - 1))
}

/// Single-frame streaming cursor over one `.pjl` object.
/// Range-reads and decompresses at most **1** frame at a time (`O(1 frame)` RAM).
pub struct PjlFrameCursor {
    key: String,
    footer: PjlFooter,
    next_frame_idx: usize,
    end_frame_exclusive: usize,
    seq_bounds: Option<(u32, u32)>,
    off_bounds: Option<(u64, u64)>,
    current_frame: Option<PjlDecodedFrame>,
    current_line_idx: usize,
}

impl PjlFrameCursor {
    /// Opens `key` by fetching its `.pjl` footer via Range GET.
    pub async fn open(objs: &impl Objects, key: impl Into<String>) -> CoreResult<Self> {
        let key = key.into();
        let size = objs.head_size(&key).await?;
        let footer = fetch_pjl_footer(objs, &key, size).await?;
        Ok(Self::from_footer(key, footer))
    }

    pub fn from_footer(key: impl Into<String>, footer: PjlFooter) -> Self {
        let end_frame_exclusive = footer.frames.len();
        Self {
            key: key.into(),
            footer,
            next_frame_idx: 0,
            end_frame_exclusive,
            seq_bounds: None,
            off_bounds: None,
            current_frame: None,
            current_line_idx: 0,
        }
    }

    /// Restricts iteration to lines with `from_seq <= seq <= to_seq`, skipping frames outside
    /// `[from_seq, to_seq]` completely (zero wasted Range GETs).
    pub fn with_seq_range(mut self, from_seq: u32, to_seq: u32) -> Self {
        self.seq_bounds = Some((from_seq, to_seq));
        self.recompute_frame_bounds();
        self
    }

    /// Restricts iteration to lines intersecting byte range `[start_off, end_off)`.
    pub fn with_offset_range(mut self, start_off: u64, end_off: u64) -> Self {
        self.off_bounds = Some((start_off, end_off));
        self.recompute_frame_bounds();
        self
    }

    fn recompute_frame_bounds(&mut self) {
        self.current_frame = None;
        self.current_line_idx = 0;
        let mut lo = 0usize;
        let mut hi_excl = self.footer.frames.len();

        if let Some((from_seq, to_seq)) = self.seq_bounds {
            match plan_pjl_frames_by_seq(&self.footer, from_seq, to_seq) {
                Some((a, b)) => {
                    lo = lo.max(a);
                    hi_excl = hi_excl.min(b + 1);
                }
                None => {
                    self.next_frame_idx = 0;
                    self.end_frame_exclusive = 0;
                    return;
                }
            }
        }
        if let Some((start_off, end_off)) = self.off_bounds {
            match plan_pjl_frames(&self.footer, start_off, end_off) {
                Some((a, b)) => {
                    lo = lo.max(a);
                    hi_excl = hi_excl.min(b + 1);
                }
                None => {
                    self.next_frame_idx = 0;
                    self.end_frame_exclusive = 0;
                    return;
                }
            }
        }
        if lo >= hi_excl {
            self.next_frame_idx = 0;
            self.end_frame_exclusive = 0;
        } else {
            self.next_frame_idx = lo;
            self.end_frame_exclusive = hi_excl;
        }
    }

    #[inline]
    pub fn footer(&self) -> &PjlFooter {
        &self.footer
    }

    #[inline]
    pub fn remaining_frames(&self) -> usize {
        self.end_frame_exclusive.saturating_sub(self.next_frame_idx)
    }

    /// Range-reads and decompresses the next single `.pjl` frame (dropping any previously cached
    /// frame BEFORE allocating the next frame).
    pub async fn next_frame(
        &mut self,
        objs: &impl Objects,
        codec: &dyn ZstdCodec,
    ) -> CoreResult<Option<PjlDecodedFrame>> {
        // Explicitly release any prior frame buffer first so at most 1 frame is ever live.
        self.current_frame = None;
        self.current_line_idx = 0;

        while self.next_frame_idx < self.end_frame_exclusive {
            let f_idx = self.next_frame_idx;
            self.next_frame_idx += 1;

            let f = self.footer.frames[f_idx];
            let comp_end = f
                .comp_off
                .checked_add(u64::from(f.comp_len))
                .ok_or_else(|| CoreError::BadRequest("pjl frame comp_end overflow".to_owned()))?;
            let comp_bytes = objs.get_range(&self.key, f.comp_off, comp_end).await?;
            let decoded = decode_single_frame(
                codec,
                &self.footer,
                f_idx,
                &comp_bytes,
                self.seq_bounds,
                self.off_bounds,
            )?;
            drop(comp_bytes);
            if !decoded.is_empty() {
                return Ok(Some(decoded));
            }
        }
        Ok(None)
    }

    /// Yields the next owned [`PjlLine`], keeping at most 1 decoded frame in RAM.
    pub async fn next_line(
        &mut self,
        objs: &impl Objects,
        codec: &dyn ZstdCodec,
    ) -> CoreResult<Option<PjlLine>> {
        loop {
            if let Some(frame) = &self.current_frame
                && let Some((seq, offset, slice)) = frame.line_bytes(self.current_line_idx)
            {
                self.current_line_idx += 1;
                return Ok(Some(PjlLine {
                    seq,
                    offset,
                    bytes: slice.to_vec(),
                }));
            }
            // Drop finished frame before reading the next one.
            self.current_frame = None;
            self.current_line_idx = 0;
            match self.next_frame(objs, codec).await? {
                Some(frame) => {
                    self.current_frame = Some(frame);
                }
                None => return Ok(None),
            }
        }
    }

    /// Zero-copy streaming iteration over every line in bounds, holding at most 1 frame at a time.
    pub async fn for_each_line<F>(
        &mut self,
        objs: &impl Objects,
        codec: &dyn ZstdCodec,
        mut on_line: F,
    ) -> CoreResult<()>
    where
        F: FnMut(u32, u64, &[u8]) -> CoreResult<()>,
    {
        while let Some(frame) = self.next_frame(objs, codec).await? {
            for (seq, offset, bytes) in frame.iter() {
                on_line(seq, offset, bytes)?;
            }
        }
        Ok(())
    }
}

fn stream_inline_tail_lines<F>(
    bytes: &[u8],
    tail_base_off: u64,
    tail_base_seq: u32,
    seq_bounds: Option<(u32, u32)>,
    off_bounds: Option<(u64, u64)>,
    on_line: &mut F,
) -> CoreResult<()>
where
    F: FnMut(u32, u64, &[u8]) -> CoreResult<()>,
{
    let mut cur = 0usize;
    let mut seq = tail_base_seq;
    let mut abs_off = tail_base_off;
    while cur < bytes.len() {
        let Some(nl_rel) = bytes[cur..].iter().position(|&b| b == b'\n') else {
            return Err(CoreError::Conflict(
                "inline tail missing newline delimiter".to_owned(),
            ));
        };
        let line_bytes = &bytes[cur..cur + nl_rel];
        let wire_len = u64::try_from(line_bytes.len() + 1)?;
        let line_end = abs_off + wire_len;
        let seq_ok = seq_bounds.is_none_or(|(lo, hi)| seq >= lo && seq <= hi);
        let off_ok = off_bounds.is_none_or(|(lo, hi)| line_end > lo && abs_off < hi);
        if seq_ok && off_ok {
            on_line(seq, abs_off, line_bytes)?;
        }
        abs_off = line_end;
        seq = seq.saturating_add(1);
        cur += nl_rel + 1;
    }
    Ok(())
}

async fn map_object_miss(meta: &impl Meta, stream_key: &str, msg: String) -> CoreError {
    match meta.read(|r| catalog::is_stream_deleted(r, stream_key)) {
        Ok(true) => CoreError::NotFound(format!("stream {stream_key} deleted")),
        Ok(false) => CoreError::ServiceUnavailable(format!("object missing: {msg}")),
        Err(e) => CoreError::Internal(e),
    }
}

#[allow(clippy::too_many_arguments)]
async fn stream_segments<F>(
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    pin_deadline_ms: i64,
    stream_key: &str,
    segments: &[SegmentRow],
    seq_bounds: Option<(u32, u32)>,
    off_bounds: Option<(u64, u64)>,
    footers: Option<&HashMap<String, PjlFooter>>,
    on_line: &mut F,
) -> CoreResult<()>
where
    F: FnMut(u32, u64, &[u8]) -> CoreResult<()>,
{
    for seg in segments {
        let seg_start = u64::try_from(seg.start_off)?;
        let seg_end = u64::try_from(seg.end_off)?;
        let seg_start_seq = u32::try_from(seg.start_seq)?;
        let seg_end_seq = u32::try_from(seg.end_seq)?;

        if let Some((o_lo, o_hi)) = off_bounds
            && (seg_end <= o_lo || seg_start >= o_hi)
        {
            continue;
        }
        if let Some((s_lo, s_hi)) = seq_bounds
            && (seg_end_seq <= s_lo || seg_start_seq > s_hi)
        {
            continue;
        }
        if clock.now_ms() > pin_deadline_ms {
            return Err(CoreError::ServiceUnavailable(
                "read pin expired past deadline".to_owned(),
            ));
        }

        let footer = if let Some(cached) = footers.and_then(|f| f.get(&seg.object)) {
            cached.clone()
        } else {
            let size = match objs.head_size(&seg.object).await {
                Ok(s) => s,
                Err(ObjectsError::NotFound(m)) => {
                    return Err(map_object_miss(meta, stream_key, m).await);
                }
                Err(e) => return Err(CoreError::from(e)),
            };
            match fetch_pjl_footer(objs, &seg.object, size).await {
                Ok(f) => f,
                Err(CoreError::NotFound(m)) => {
                    return Err(map_object_miss(meta, stream_key, m).await);
                }
                Err(e) => return Err(e),
            }
        };

        let mut cursor = PjlFrameCursor::from_footer(seg.object.clone(), footer);
        if let Some((lo, hi)) = seq_bounds {
            cursor = cursor.with_seq_range(lo, hi);
        }
        if let Some((lo, hi)) = off_bounds {
            cursor = cursor.with_offset_range(lo, hi);
        }
        while let Some(frame) = match cursor.next_frame(objs, codec).await {
            Ok(f) => f,
            Err(CoreError::NotFound(m)) => {
                return Err(map_object_miss(meta, stream_key, m).await);
            }
            Err(e) => return Err(e),
        } {
            if clock.now_ms() > pin_deadline_ms {
                return Err(CoreError::ServiceUnavailable(
                    "read pin expired past deadline".to_owned(),
                ));
            }
            for (seq, offset, bytes) in frame.iter() {
                on_line(seq, offset, bytes)?;
            }
        }
    }
    Ok(())
}

/// Streams a full pinned session (or bounded `[from_seq, to_seq]` / `[start_off, end_off)` slice)
/// one `.pjl` frame at a time (`O(1 frame)` RAM), enforcing `pin.pin_deadline_ms` and falling back
/// to newly sealed segments if `tail_chunks` were concurrently sealed.
#[allow(clippy::too_many_arguments)]
pub async fn stream_pinned_lines<F>(
    pin: &ReadPin,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    seq_bounds: Option<(u32, u32)>,
    off_bounds: Option<(u64, u64)>,
    footers: Option<&HashMap<String, PjlFooter>>,
    mut on_line: F,
) -> CoreResult<()>
where
    F: FnMut(u32, u64, &[u8]) -> CoreResult<()>,
{
    if clock.now_ms() > pin.pin_deadline_ms {
        return Err(CoreError::ServiceUnavailable(
            "read pin expired past deadline".to_owned(),
        ));
    }

    let clamped_off = match off_bounds {
        Some((lo, hi)) => {
            let hi = hi.min(pin.snapshot_end_off);
            if hi <= lo {
                return Ok(());
            }
            Some((lo, hi))
        }
        None => Some((0, pin.snapshot_end_off)),
    };

    // 1. Stream sealed segments one frame at a time.
    let sealed_off = clamped_off.and_then(|(lo, hi)| {
        let end = hi.min(pin.sealed_len);
        (end > lo).then_some((lo, end))
    });
    if let Some((s_lo, s_hi)) = sealed_off {
        stream_segments(
            meta,
            objs,
            codec,
            clock,
            pin.pin_deadline_ms,
            &pin.stream_key,
            &pin.segments,
            seq_bounds,
            Some((s_lo, s_hi)),
            footers,
            &mut on_line,
        )
        .await?;
    }

    // 2. Stream unsealed tail [pin.sealed_len, pin.snapshot_end_off).
    let tail_off = clamped_off.and_then(|(lo, hi)| {
        let start = lo.max(pin.sealed_len);
        (hi > start).then_some((start, hi))
    });
    let Some((t_lo, t_hi)) = tail_off else {
        return Ok(());
    };

    if let Some(inline) = &pin.inline_tail {
        stream_inline_tail_lines(
            inline,
            pin.sealed_len,
            pin.sealed_seq,
            seq_bounds,
            Some((t_lo, t_hi)),
            &mut on_line,
        )?;
        return Ok(());
    }

    for chunk in &pin.tail_chunks {
        if chunk.end_off <= t_lo || chunk.start_off >= t_hi {
            continue;
        }
        if clock.now_ms() > pin.pin_deadline_ms {
            return Err(CoreError::ServiceUnavailable(
                "read pin expired past deadline".to_owned(),
            ));
        }
        let c_lo = t_lo.max(chunk.start_off);
        let c_hi = t_hi.min(chunk.end_off);

        if let Some(stg_key) = &chunk.staged_object {
            let open_res = PjlFrameCursor::open(objs, stg_key.clone()).await;
            match open_res {
                Ok(mut cursor) => {
                    if let Some((lo, hi)) = seq_bounds {
                        cursor = cursor.with_seq_range(lo, hi);
                    }
                    cursor = cursor.with_offset_range(c_lo, c_hi);
                    cursor.for_each_line(objs, codec, &mut on_line).await?;
                }
                Err(CoreError::NotFound(_)) => {
                    let segs = meta.read(|r| {
                        if catalog::is_stream_deleted(r, &pin.stream_key)? {
                            return Ok(Err(CoreError::NotFound(format!(
                                "stream {} deleted",
                                pin.stream_key
                            ))));
                        }
                        let segs = catalog::list_segments_covering(
                            r,
                            pin.stream_id,
                            i64::try_from(c_lo)?,
                            i64::try_from(c_hi)?,
                        )?;
                        Ok(Ok(segs))
                    })?;
                    let segs = segs?;
                    stream_segments(
                        meta,
                        objs,
                        codec,
                        clock,
                        pin.pin_deadline_ms,
                        &pin.stream_key,
                        &segs,
                        seq_bounds,
                        Some((c_lo, c_hi)),
                        footers,
                        &mut on_line,
                    )
                    .await?;
                }
                Err(e) => return Err(e),
            }
        } else {
            enum InlineChunkSnap {
                Inline { bytes: Vec<u8>, prior_lines: u32 },
                Deleted,
                MissingStream,
                Sealed(Vec<SegmentRow>),
            }
            let snap = meta.read(|r| {
                if catalog::is_stream_deleted(r, &pin.stream_key)? {
                    return Ok(InlineChunkSnap::Deleted);
                }
                let rows = catalog::list_tail_chunks_range(
                    r,
                    pin.stream_id,
                    i64::try_from(chunk.start_off)?,
                    i64::try_from(chunk.end_off)?,
                )?;
                let tc_opt = rows.into_iter().find(|tc| {
                    u64::try_from(tc.start_off).ok() == Some(chunk.start_off)
                        && u64::try_from(tc.end_off).ok() == Some(chunk.end_off)
                        && tc.inline_bytes.is_some()
                });
                if let Some(tc) = tc_opt {
                    let Some(sr) = catalog::get_stream_by_id(r, pin.stream_id)? else {
                        return Ok(InlineChunkSnap::MissingStream);
                    };
                    let earlier = catalog::list_tail_chunks_range(
                        r,
                        pin.stream_id,
                        sr.sealed_len,
                        tc.start_off,
                    )?;
                    let mut count = u32::try_from(sr.sealed_seq).unwrap_or(0);
                    for e in earlier {
                        count = count
                            .saturating_add(u32::try_from(e.line_index.len() / 20).unwrap_or(0));
                    }
                    Ok(InlineChunkSnap::Inline {
                        bytes: tc.inline_bytes.unwrap(),
                        prior_lines: count,
                    })
                } else {
                    let segs = catalog::list_segments_covering(
                        r,
                        pin.stream_id,
                        i64::try_from(c_lo)?,
                        i64::try_from(c_hi)?,
                    )?;
                    Ok(InlineChunkSnap::Sealed(segs))
                }
            })?;

            match snap {
                InlineChunkSnap::Inline { bytes, prior_lines } => {
                    stream_inline_tail_lines(
                        &bytes,
                        chunk.start_off,
                        prior_lines,
                        seq_bounds,
                        Some((c_lo, c_hi)),
                        &mut on_line,
                    )?;
                }
                InlineChunkSnap::Deleted => {
                    return Err(CoreError::NotFound(format!(
                        "stream {} deleted",
                        pin.stream_key
                    )));
                }
                InlineChunkSnap::MissingStream => {
                    return Err(CoreError::ServiceUnavailable(format!(
                        "stream {} missing while streaming inline tail",
                        pin.stream_key
                    )));
                }
                InlineChunkSnap::Sealed(segs) => {
                    stream_segments(
                        meta,
                        objs,
                        codec,
                        clock,
                        pin.pin_deadline_ms,
                        &pin.stream_key,
                        &segs,
                        seq_bounds,
                        Some((c_lo, c_hi)),
                        footers,
                        &mut on_line,
                    )
                    .await?;
                }
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pjl::encode_pjl;
    use crate::traits::test_support::{MemoryObjects, RealZstd};

    #[tokio::test]
    async fn pjl_frame_cursor_streams_single_frame_and_bounds_seq() {
        let codec = RealZstd;
        let objs = MemoryObjects::default();
        let mut lines = Vec::new();
        for i in 0..200u32 {
            // ~4 KiB each => ~800 KiB total => >= 3 zstd frames (256 KiB target).
            let payload = "x".repeat(4000);
            lines.push(format!(r#"{{"type":"message","id":"m{i}","body":"{payload}"}}"#));
        }
        let slices: Vec<&[u8]> = lines.iter().map(String::as_bytes).collect();
        let pjl_bytes = encode_pjl(&codec, 1000, 10, &slices).unwrap();
        objs.put("seg.pjl", pjl_bytes).await.unwrap();

        let cursor = PjlFrameCursor::open(&objs, "seg.pjl").await.unwrap();
        assert!(cursor.footer().frames.len() >= 3);

        // Bounded [from_seq, to_seq] read: [120, 129] -> exactly 10 lines.
        let mut bounded = cursor.with_seq_range(120, 129);
        assert!(
            bounded.remaining_frames() <= 2,
            "bounded seq cursor should only touch intersecting frames, got {}",
            bounded.remaining_frames()
        );
        let mut got = Vec::new();
        bounded
            .for_each_line(&objs, &codec, |seq, _off, bytes| {
                got.push((seq, bytes.to_vec()));
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(got.len(), 10);
        assert_eq!(got.first().unwrap().0, 120);
        assert_eq!(got.last().unwrap().0, 129);
        assert_eq!(got[0].1, lines[110].as_bytes());
        assert_eq!(got[9].1, lines[119].as_bytes());

        // Full iteration matches all 200 lines.
        let mut full = PjlFrameCursor::open(&objs, "seg.pjl").await.unwrap();
        let mut count = 0u32;
        while let Some(line) = full.next_line(&objs, &codec).await.unwrap() {
            assert_eq!(line.seq, 10 + count);
            assert_eq!(line.bytes, lines[count as usize].as_bytes());
            count += 1;
        }
        assert_eq!(count, 200);
    }
}
