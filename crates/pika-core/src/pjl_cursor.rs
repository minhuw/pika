//! Single-frame streaming `.pjl` cursor (`RFC-007` §3.2.1).
//!
//! [`PjlFrameCursor`] Range-reads and decompresses at most **1** `.pjl` frame (`<= 256 KiB`
//! normal) at a time, supporting `[from_seq, to_seq]` bounded reads, `[start_off, end_off)`
//! byte-range reads, and full-session streaming across [`ReadPin`] segments and tail chunks
//! without ever materializing a whole session in RAM.

use std::collections::HashMap;

use crate::catalog::SegmentRow;
use crate::mem_cap::MemPermit;
use crate::pjl::{
    FrameDirEntry, PjlDecodedFrame, PjlFooter, PjlLine, fetch_pjl_footer, plan_pjl_frames,
    upgrade_permit_for_frame, verify_decoded_frame,
};
use crate::read_pin::{
    InlineChunkSnap, ReadPin, ReadPinMeta, check_pin_deadline, load_sealed_fallback,
    load_segment_footer, map_object_miss, segments_cover_range, snapshot_inline_chunk,
};
use crate::traits::{Clock, Objects, ZstdCodec};
use crate::{CoreError, CoreResult};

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

        let ranges = [
            self.seq_bounds
                .map(|(a, b)| plan_pjl_frames_by_seq(&self.footer, a, b)),
            self.off_bounds
                .map(|(a, b)| plan_pjl_frames(&self.footer, a, b)),
        ];
        for planned in ranges.into_iter().flatten() {
            let Some((a, b)) = planned else {
                self.next_frame_idx = 0;
                self.end_frame_exclusive = 0;
                return;
            };
            lo = lo.max(a);
            hi_excl = hi_excl.min(b + 1);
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

    #[inline]
    pub fn next_frame_entry(&self) -> Option<&FrameDirEntry> {
        if self.next_frame_idx < self.end_frame_exclusive {
            self.footer.frames.get(self.next_frame_idx)
        } else {
            None
        }
    }

    #[inline]
    pub fn advance_frame(&mut self) {
        self.current_frame = None;
        self.current_line_idx = 0;
        if self.next_frame_idx < self.end_frame_exclusive {
            self.next_frame_idx += 1;
        }
    }

    /// Range-streams and decompresses the next single `.pjl` frame (dropping any previously cached
    /// frame BEFORE allocating the next frame). Uses `Objects::get_range_stream` (1 subrequest per
    /// frame) directly through `ZstdStreamDecoder` into a single pre-allocated `Vec` sized to
    /// `f.raw_len` (`RFC-009` §6.1 `4A.4`), upgrading `permit` to `48 MiB` before allocating any
    /// `> 4 MiB` frame buffer (`RFC-009` §6.1 `4A.5`).
    pub async fn next_frame(
        &mut self,
        objs: &impl Objects,
        codec: &dyn ZstdCodec,
        mut permit: Option<&mut MemPermit>,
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
            let raw_len = usize::try_from(f.raw_len)
                .map_err(|_| CoreError::BadRequest("frame raw_len exceeds usize".to_owned()))?;
            upgrade_permit_for_frame(permit.as_deref_mut(), raw_len)?;
            let mut raw = Vec::new();
            raw.try_reserve_exact(raw_len).map_err(|e| {
                CoreError::ServiceUnavailable(format!(
                    "pjl frame {f_idx} reserve {raw_len} bytes failed: {e}"
                ))
            })?;

            let mut decoder = codec.new_stream_decoder().map_err(|e| {
                CoreError::StorageInconsistency(format!(
                    "init pjl frame {f_idx} zstd decoder: {e:#}"
                ))
            })?;
            let mut decode_err: Option<CoreError> = None;
            let stream_res = objs
                .get_range_stream(&self.key, f.comp_off, comp_end, &mut |chunk| {
                    let mut overflow = false;
                    let feed_res = decoder.feed(chunk, &mut |decoded_chunk| {
                        if raw.len().saturating_add(decoded_chunk.len()) > raw_len {
                            overflow = true;
                            return Err(anyhow::anyhow!(
                                "pjl frame {f_idx} decompressed length exceeds expected {}",
                                f.raw_len
                            ));
                        }
                        raw.extend_from_slice(decoded_chunk);
                        Ok(())
                    });
                    if let Err(e) = feed_res {
                        let msg = if overflow {
                            e.to_string()
                        } else {
                            format!("corrupt pjl frame {f_idx} zstd payload: {e:#}")
                        };
                        decode_err = Some(CoreError::StorageInconsistency(msg));
                        return Err(anyhow::anyhow!("pjl frame decode aborted"));
                    }
                    Ok(())
                })
                .await;
            // Surface callback decode errors ahead of `ObjectsError::Transient` (`RFC-009` §6.1 4A.4).
            if let Some(err) = decode_err {
                return Err(err);
            }
            stream_res?;
            decoder
                .finish(&mut |decoded_chunk| {
                    if raw.len().saturating_add(decoded_chunk.len()) > raw_len {
                        return Err(anyhow::anyhow!(
                            "pjl frame {f_idx} decompressed length exceeds expected {}",
                            f.raw_len
                        ));
                    }
                    raw.extend_from_slice(decoded_chunk);
                    Ok(())
                })
                .map_err(|e| {
                    CoreError::StorageInconsistency(format!(
                        "corrupt pjl frame {f_idx} zstd payload: {e:#}"
                    ))
                })?;

            let decoded = verify_decoded_frame(
                &self.footer,
                f_idx,
                raw,
                self.seq_bounds,
                self.off_bounds,
            )?;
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
        mut permit: Option<&mut MemPermit>,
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
            match self.next_frame(objs, codec, permit.as_deref_mut()).await? {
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
        mut permit: Option<&mut MemPermit>,
        mut on_line: F,
    ) -> CoreResult<()>
    where
        F: FnMut(u32, u64, &[u8]) -> CoreResult<()>,
    {
        while let Some(frame) = self.next_frame(objs, codec, permit.as_deref_mut()).await? {
            for (seq, offset, bytes) in frame.iter() {
                on_line(seq, offset, bytes)?;
            }
        }
        Ok(())
    }
}

pub(crate) fn stream_inline_tail_lines<F>(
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
            return Err(CoreError::StorageInconsistency(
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

#[allow(clippy::too_many_arguments)]
async fn stream_segments<F>(
    meta: &impl ReadPinMeta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    pin_deadline_ms: i64,
    stream_key: &str,
    segments: &[SegmentRow],
    seq_bounds: Option<(u32, u32)>,
    off_bounds: Option<(u64, u64)>,
    footers: Option<&HashMap<String, PjlFooter>>,
    mut permit: Option<&mut MemPermit>,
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
        check_pin_deadline(clock, pin_deadline_ms)?;
        let footer =
            load_segment_footer(meta, objs, stream_key, &seg.object, footers).await?.into_owned();

        let mut cursor = PjlFrameCursor::from_footer(seg.object.clone(), footer);
        if let Some((lo, hi)) = seq_bounds {
            cursor = cursor.with_seq_range(lo, hi);
        }
        if let Some((lo, hi)) = off_bounds {
            cursor = cursor.with_offset_range(lo, hi);
        }
        while let Some(frame) = match cursor.next_frame(objs, codec, permit.as_deref_mut()).await {
            Ok(f) => f,
            Err(CoreError::NotFound(m)) => {
                return Err(map_object_miss(meta, stream_key, m).await);
            }
            Err(e) => return Err(e),
        } {
            check_pin_deadline(clock, pin_deadline_ms)?;
            for (seq, offset, bytes) in frame.iter() {
                on_line(seq, offset, bytes)?;
            }
        }
    }
    Ok(())
}

/// Streams a full pinned session (or bounded `[from_seq, to_seq]` / `[start_off, end_off)` slice)
/// one `.pjl` frame at a time (`O(1 frame)` RAM), enforcing `pin.pin_deadline_ms` and falling back
/// to newly sealed segments if `tail_chunks` were concurrently sealed (including mid-read staged
/// object GC during `for_each_line`, tracking `last_emitted_end_off` without duplicates and failing
/// closed with `ServiceUnavailable` on any coverage gap — `RFC-009` §6.1 `4A.2` #3 & `4A.5`).
#[allow(clippy::too_many_arguments)]
pub async fn stream_pinned_lines<F>(
    pin: &ReadPin,
    meta: &impl ReadPinMeta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    seq_bounds: Option<(u32, u32)>,
    off_bounds: Option<(u64, u64)>,
    footers: Option<&HashMap<String, PjlFooter>>,
    mut permit: Option<&mut MemPermit>,
    mut on_line: F,
) -> CoreResult<()>
where
    F: FnMut(u32, u64, &[u8]) -> CoreResult<()>,
{
    check_pin_deadline(clock, pin.pin_deadline_ms)?;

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
            permit.as_deref_mut(),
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
        if let Some((_, s_hi)) = seq_bounds
            && chunk.start_seq > s_hi
        {
            continue;
        }
        check_pin_deadline(clock, pin.pin_deadline_ms)?;
        let c_lo = t_lo.max(chunk.start_off);
        let c_hi = t_hi.min(chunk.end_off);

        if let Some(stg_key) = &chunk.staged_object {
            let mut last_emitted_end_off: Option<u64> = None;
            let staged_res = async {
                let mut cursor = PjlFrameCursor::open(objs, stg_key.clone()).await?;
                if let Some((lo, hi)) = seq_bounds {
                    cursor = cursor.with_seq_range(lo, hi);
                }
                cursor = cursor.with_offset_range(c_lo, c_hi);
                cursor
                    .for_each_line(objs, codec, permit.as_deref_mut(), |seq, off, bytes| {
                        on_line(seq, off, bytes)?;
                        last_emitted_end_off =
                            Some(off.saturating_add(u64::try_from(bytes.len()).unwrap_or(0) + 1));
                        Ok(())
                    })
                    .await
            }
            .await;

            match staged_res {
                Ok(()) => {}
                Err(CoreError::NotFound(_)) => {
                    let next_lo = last_emitted_end_off.map_or(c_lo, |end| end.max(c_lo));
                    if next_lo < c_hi {
                        let segs = load_sealed_fallback(meta, pin, next_lo, c_hi).await?;
                        if segs.is_empty() || !segments_cover_range(&segs, next_lo, c_hi) {
                            return Err(CoreError::ServiceUnavailable(format!(
                                "sealed fallback coverage gap for staged object {stg_key} [{next_lo}, {c_hi})"
                            )));
                        }
                        stream_segments(
                            meta,
                            objs,
                            codec,
                            clock,
                            pin.pin_deadline_ms,
                            &pin.stream_key,
                            &segs,
                            seq_bounds,
                            Some((next_lo, c_hi)),
                            footers,
                            permit.as_deref_mut(),
                            &mut on_line,
                        )
                        .await?;
                    }
                }
                Err(e) => return Err(e),
            }
        } else {
            match snapshot_inline_chunk(meta, pin, chunk, c_lo, c_hi).await? {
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
                    if segs.is_empty() || !segments_cover_range(&segs, c_lo, c_hi) {
                        return Err(CoreError::ServiceUnavailable(format!(
                            "sealed fallback coverage gap for inline chunk [{c_lo}, {c_hi})"
                        )));
                    }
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
                        permit.as_deref_mut(),
                        &mut on_line,
                    )
                    .await?;
                }
            }
        }
    }

    Ok(())
}

/// Reads a single targeted line from a [`ReadPin`] returning owned bytes with zero `32 MiB`
/// double-copy on single-line frames and pre-frame `MemPermit` upgrades (`RFC-009` §6.1 `4A.5`).
#[allow(clippy::too_many_arguments)]
pub async fn read_pinned_single_line_owned(
    pin: &ReadPin,
    meta: &impl ReadPinMeta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    seq_bounds: Option<(u32, u32)>,
    off_bounds: Option<(u64, u64)>,
    footers: Option<&HashMap<String, PjlFooter>>,
    mut permit: Option<&mut MemPermit>,
) -> CoreResult<Option<(u32, u64, Vec<u8>)>> {
    check_pin_deadline(clock, pin.pin_deadline_ms)?;

    let clamped_off = match off_bounds {
        Some((lo, hi)) => {
            let hi = hi.min(pin.snapshot_end_off);
            if hi <= lo {
                return Ok(None);
            }
            Some((lo, hi))
        }
        None => Some((0, pin.snapshot_end_off)),
    };

    // 1. Sealed segments
    let sealed_off = clamped_off.and_then(|(lo, hi)| {
        let end = hi.min(pin.sealed_len);
        (end > lo).then_some((lo, end))
    });
    if let Some((s_lo, s_hi)) = sealed_off {
        for seg in &pin.segments {
            let seg_start = u64::try_from(seg.start_off)?;
            let seg_end = u64::try_from(seg.end_off)?;
            let seg_start_seq = u32::try_from(seg.start_seq)?;
            let seg_end_seq = u32::try_from(seg.end_seq)?;

            if seg_end <= s_lo || seg_start >= s_hi {
                continue;
            }
            if let Some((lo, hi)) = seq_bounds
                && (seg_end_seq <= lo || seg_start_seq > hi)
            {
                continue;
            }
            check_pin_deadline(clock, pin.pin_deadline_ms)?;
            let footer = load_segment_footer(meta, objs, &pin.stream_key, &seg.object, footers)
                .await?
                .into_owned();
            let mut cursor = PjlFrameCursor::from_footer(seg.object.clone(), footer);
            if let Some((lo, hi)) = seq_bounds {
                cursor = cursor.with_seq_range(lo, hi);
            }
            cursor = cursor.with_offset_range(s_lo, s_hi);
            while let Some(frame) =
                match cursor.next_frame(objs, codec, permit.as_deref_mut()).await
                {
                    Ok(f) => f,
                    Err(CoreError::NotFound(m)) => {
                        return Err(map_object_miss(meta, &pin.stream_key, m).await);
                    }
                    Err(e) => return Err(e),
                }
            {
                if frame.len() == 1 {
                    return Ok(frame.into_single_line());
                }
                if let Some((seq, off, bytes)) = frame.line_bytes(0) {
                    return Ok(Some((seq, off, bytes.to_vec())));
                }
            }
        }
    }

    // 2. Unsealed tail
    let tail_off = clamped_off.and_then(|(lo, hi)| {
        let start = lo.max(pin.sealed_len);
        (hi > start).then_some((start, hi))
    });
    let Some((t_lo, t_hi)) = tail_off else {
        return Ok(None);
    };

    if let Some(inline) = &pin.inline_tail {
        let mut found = None;
        stream_inline_tail_lines(
            inline,
            pin.sealed_len,
            pin.sealed_seq,
            seq_bounds,
            Some((t_lo, t_hi)),
            &mut |seq, off, bytes| {
                if found.is_none() {
                    found = Some((seq, off, bytes.to_vec()));
                }
                Ok(())
            },
        )?;
        return Ok(found);
    }

    for chunk in &pin.tail_chunks {
        if chunk.end_off <= t_lo || chunk.start_off >= t_hi {
            continue;
        }
        if let Some((_, s_hi)) = seq_bounds
            && chunk.start_seq > s_hi
        {
            continue;
        }
        check_pin_deadline(clock, pin.pin_deadline_ms)?;
        let c_lo = t_lo.max(chunk.start_off);
        let c_hi = t_hi.min(chunk.end_off);

        if let Some(stg_key) = &chunk.staged_object {
            let staged_res: CoreResult<Option<(u32, u64, Vec<u8>)>> = async {
                let mut cursor = PjlFrameCursor::open(objs, stg_key.clone()).await?;
                if let Some((lo, hi)) = seq_bounds {
                    cursor = cursor.with_seq_range(lo, hi);
                }
                cursor = cursor.with_offset_range(c_lo, c_hi);
                while let Some(frame) =
                    cursor.next_frame(objs, codec, permit.as_deref_mut()).await?
                {
                    if frame.len() == 1 {
                        return Ok(frame.into_single_line());
                    }
                    if let Some((seq, off, bytes)) = frame.line_bytes(0) {
                        return Ok(Some((seq, off, bytes.to_vec())));
                    }
                }
                Ok(None)
            }
            .await;

            match staged_res {
                Ok(Some(line)) => return Ok(Some(line)),
                Ok(None) => {}
                Err(CoreError::NotFound(_)) => {
                    let segs = load_sealed_fallback(meta, pin, c_lo, c_hi).await?;
                    if segs.is_empty() || !segments_cover_range(&segs, c_lo, c_hi) {
                        return Err(CoreError::ServiceUnavailable(format!(
                            "sealed fallback coverage gap for staged object {stg_key} [{c_lo}, {c_hi})"
                        )));
                    }
                    for seg in &segs {
                        let footer = load_segment_footer(
                            meta,
                            objs,
                            &pin.stream_key,
                            &seg.object,
                            footers,
                        )
                        .await?
                        .into_owned();
                        let mut cursor = PjlFrameCursor::from_footer(seg.object.clone(), footer);
                        if let Some((lo, hi)) = seq_bounds {
                            cursor = cursor.with_seq_range(lo, hi);
                        }
                        cursor = cursor.with_offset_range(c_lo, c_hi);
                        while let Some(frame) =
                            match cursor.next_frame(objs, codec, permit.as_deref_mut()).await {
                                Ok(f) => f,
                                Err(CoreError::NotFound(m)) => {
                                    return Err(map_object_miss(meta, &pin.stream_key, m).await);
                                }
                                Err(e) => return Err(e),
                            }
                        {
                            if frame.len() == 1 {
                                return Ok(frame.into_single_line());
                            }
                            if let Some((seq, off, bytes)) = frame.line_bytes(0) {
                                return Ok(Some((seq, off, bytes.to_vec())));
                            }
                        }
                    }
                }
                Err(e) => return Err(e),
            }
        } else {
            match snapshot_inline_chunk(meta, pin, chunk, c_lo, c_hi).await? {
                InlineChunkSnap::Inline { bytes, prior_lines } => {
                    let mut found = None;
                    stream_inline_tail_lines(
                        &bytes,
                        chunk.start_off,
                        prior_lines,
                        seq_bounds,
                        Some((c_lo, c_hi)),
                        &mut |seq, off, line_bytes| {
                            if found.is_none() {
                                found = Some((seq, off, line_bytes.to_vec()));
                            }
                            Ok(())
                        },
                    )?;
                    if found.is_some() {
                        return Ok(found);
                    }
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
                    if segs.is_empty() || !segments_cover_range(&segs, c_lo, c_hi) {
                        return Err(CoreError::ServiceUnavailable(format!(
                            "sealed fallback coverage gap for inline chunk [{c_lo}, {c_hi})"
                        )));
                    }
                    for seg in &segs {
                        let footer = load_segment_footer(
                            meta,
                            objs,
                            &pin.stream_key,
                            &seg.object,
                            footers,
                        )
                        .await?
                        .into_owned();
                        let mut cursor = PjlFrameCursor::from_footer(seg.object.clone(), footer);
                        if let Some((lo, hi)) = seq_bounds {
                            cursor = cursor.with_seq_range(lo, hi);
                        }
                        cursor = cursor.with_offset_range(c_lo, c_hi);
                        while let Some(frame) =
                            match cursor.next_frame(objs, codec, permit.as_deref_mut()).await {
                                Ok(f) => f,
                                Err(CoreError::NotFound(m)) => {
                                    return Err(map_object_miss(meta, &pin.stream_key, m).await);
                                }
                                Err(e) => return Err(e),
                            }
                        {
                            if frame.len() == 1 {
                                return Ok(frame.into_single_line());
                            }
                            if let Some((seq, off, bytes)) = frame.line_bytes(0) {
                                return Ok(Some((seq, off, bytes.to_vec())));
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(None)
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
            .for_each_line(&objs, &codec, None, |seq, _off, bytes| {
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
        while let Some(line) = full.next_line(&objs, &codec, None).await.unwrap() {
            assert_eq!(line.seq, 10 + count);
            assert_eq!(line.bytes, lines[count as usize].as_bytes());
            count += 1;
        }
        assert_eq!(count, 200);
    }

    #[tokio::test]
    async fn pjl_frame_cursor_uses_single_range_stream_and_maps_decode_errors_to_inconsistency() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingObjects {
            inner: MemoryObjects,
            range_stream_calls: AtomicUsize,
            range_calls: AtomicUsize,
        }

        impl Objects for CountingObjects {
            crate::delegate_objects_methods!(
                head_size,
                put,
                create_multipart,
                upload_multipart_part,
                complete_multipart,
                abort_multipart,
                get_stream,
                delete_batch,
                list_page,
            );
            async fn get_range(
                &self,
                key: &str,
                start: u64,
                end_exclusive: u64,
            ) -> crate::traits::ObjResult<Vec<u8>> {
                self.range_calls.fetch_add(1, Ordering::SeqCst);
                self.inner.get_range(key, start, end_exclusive).await
            }
            async fn get_range_stream<F>(
                &self,
                key: &str,
                start: u64,
                end_exclusive: u64,
                on_chunk: &mut F,
            ) -> crate::traits::ObjResult<()>
            where
                F: FnMut(&[u8]) -> anyhow::Result<()> + crate::traits::MaybeSend,
            {
                self.range_stream_calls.fetch_add(1, Ordering::SeqCst);
                self.inner
                    .get_range_stream(key, start, end_exclusive, on_chunk)
                    .await
            }
        }

        let codec = RealZstd;
        let objs = CountingObjects {
            inner: MemoryObjects::default(),
            range_stream_calls: AtomicUsize::new(0),
            range_calls: AtomicUsize::new(0),
        };
        let line = format!("{{\"payload\":\"{}\"}}", "Z".repeat(300_000));
        let pjl = encode_pjl(&codec, 0, 0, &[line.as_bytes()]).unwrap();
        objs.put("big.pjl", pjl.clone()).await.unwrap();

        let mut cursor = PjlFrameCursor::open(&objs, "big.pjl").await.unwrap();
        let range_before = objs.range_calls.load(Ordering::SeqCst);
        let frame = cursor.next_frame(&objs, &codec, None).await.unwrap().unwrap();
        assert_eq!(objs.range_stream_calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            objs.range_calls.load(Ordering::SeqCst),
            range_before,
            "next_frame must stream via get_range_stream, not get_range"
        );
        assert_eq!(frame.line_bytes(0).unwrap().2, line.as_bytes());
        assert!(cursor.next_frame(&objs, &codec, None).await.unwrap().is_none());

        // Corrupt compressed payload bytes -> must surface StorageInconsistency (NOT ServiceUnavailable/Transient).
        let mut corrupt = pjl;
        corrupt[4] ^= 0xFF;
        corrupt[5] ^= 0xFF;
        objs.put("corrupt.pjl", corrupt).await.unwrap();
        let mut bad_cursor = PjlFrameCursor::open(&objs, "corrupt.pjl").await.unwrap();
        let err = bad_cursor.next_frame(&objs, &codec, None).await.unwrap_err();
        assert!(
            matches!(err, CoreError::StorageInconsistency(_)),
            "expected StorageInconsistency, got {err:?}"
        );
    }
}
