use std::collections::{BTreeMap, HashMap, HashSet};

use pika_core::EngineConfig;
use pika_core::catalog::SegmentRow;
use pika_core::fold::{
    FOLD_TEXT_INLINE_LIMIT, LineFactPayload, SessionLineFact, SessionReducer, TIMING_CUSTOM_TYPE,
    extract_line, for_each_array_elem, for_each_obj_field, for_each_priced_call_in_chunk,
    raw_str_prefix_str, tool_summary_from_json,
};
use pika_core::mem_cap::MemPermit;
use pika_core::pdx::{
    PDX_HEADER_LEN, PdxAssistantFact, PdxFoldCheckpoint, PdxHeader, PdxModelCall, PdxSection,
    PdxSpillRef, PdxSpokesmanRewrite, PdxStreamKind, PdxToolCall, PdxTurn, RewriteDecodeAction,
    SectionTag, SessionFoldCheckpoint, ToolArgsMode, TurnDecodeAction, decode_pdx_header,
    decode_pdx_section_from_bytes, read_pdx_section, read_pdx_spokesman_rewrites_streaming,
    read_pdx_tool_calls_streaming, read_pdx_turns_streaming, should_stream_pdx_section,
    stream_decode_pdx_spokesman_rewrites_slice, stream_decode_pdx_tool_calls_slice,
    stream_decode_pdx_turns_slice,
};
use pika_core::pjl::{
    PjlFooter, decode_single_frame, fetch_pjl_footer, plan_pjl_frames,
};
use pika_core::pjl_cursor::{
    plan_pjl_frames_by_seq, read_pinned_single_line_owned, stream_pinned_lines,
};
use pika_core::read_pin::{PUBLIC_USER_TEXT_CHARS, ReadPin, ReadPinMeta};
use pika_core::traits::{Clock, Objects, ZstdCodec};
use pika_core::util::cut_chars;
use pika_core::{CoreError, ObjectsError};

use crate::platform::IsolateCaps;

use super::{ReadError, acquire_scope_read_permit, map_mem_pool_err, map_object_err};

/// Maximum single `.pdx` sidecar size fetched in 1 `objs.get_all` subrequest (`512 KiB`, `RFC-009` §6.1 `4A.4`).
pub(super) const PDX_SINGLE_GET_ALL_CAP: u64 = 512 * 1024;
/// Maximum retained inline spokesman rewrite text bytes during `/turns` & `/updates` assembly (`2 MiB`).
const MAX_INLINE_SPOKESMAN_BYTES: usize = 2 * 1024 * 1024;
/// Maximum inline bytes per individual spokesman rewrite before spilling to `.pjl` (`64 KiB`).
const MAX_SINGLE_INLINE_SPOKESMAN_BYTES: usize = 64 * 1024;
/// Maximum retained older-turn inline `<= 2 KiB` text bytes for `/updates` late-rewrite recovery (`2 MiB`).
const MAX_UPDATES_OLDER_INLINE_BYTES: usize = 2 * 1024 * 1024;
/// Joint serialized payload cap for `GET /sessions/:id/trace` (`16 MiB`, `RFC-009` §6.1 `4A.5`).
pub(crate) const MAX_TRACE_PAYLOAD_BYTES: usize = 16 * 1024 * 1024;
/// Bounded concurrent R2 Range GETs for batched `.pjl` footer & block fetches (`wasm32`-clean).
const R2_FETCH_CONCURRENCY: usize = 6;
/// Maximum uncompressed `.pjl` frame size eligible for concurrent block prefetch (`2 MiB`).
const MAX_BATCH_CONCURRENT_FRAME_RAW_BYTES: u32 = 2 * 1024 * 1024;
const TRACE_TRUNCATED_STOP_SENTINEL: &str = "__pika_trace_truncated_stop__";

/// Zero-dependency, `wasm32`-clean bounded-concurrency future joiner (no `Send` bound).
async fn join_bounded<F, T>(futs: Vec<F>, max_concurrency: usize) -> Vec<T>
where
    F: std::future::Future<Output = T>,
{
    let total = futs.len();
    if total == 0 {
        return Vec::new();
    }
    let limit = max_concurrency.max(1).min(total);
    let mut iter = futs.into_iter().enumerate();
    let mut active: Vec<(usize, std::pin::Pin<Box<F>>)> = Vec::with_capacity(limit);
    let mut results: Vec<Option<T>> = (0..total).map(|_| None).collect();
    for _ in 0..limit {
        if let Some((idx, fut)) = iter.next() {
            active.push((idx, Box::pin(fut)));
        }
    }
    std::future::poll_fn(|cx| {
        let mut i = 0;
        while i < active.len() {
            if let std::task::Poll::Ready(val) = active[i].1.as_mut().poll(cx) {
                let (idx, _) = active.swap_remove(i);
                results[idx] = Some(val);
                if let Some((next_idx, next_fut)) = iter.next() {
                    active.push((next_idx, Box::pin(next_fut)));
                }
            } else {
                i += 1;
            }
        }
        if active.is_empty() {
            std::task::Poll::Ready(())
        } else {
            std::task::Poll::Pending
        }
    })
    .await;
    results
        .into_iter()
        .map(|r| r.expect("all bounded futures completed"))
        .collect()
}

async fn map_batched_not_found(
    meta: &impl ReadPinMeta,
    stream_key: &str,
    msg: String,
) -> ReadError {
    match meta.is_stream_deleted(stream_key).await {
        Ok(true) => ReadError::not_found(),
        Ok(false) => ReadError::with_message(503, "read_unavailable", msg),
        Err(e) => map_mem_pool_err(e),
    }
}

/// Batched & deduplicated `.pjl` block reader:
/// 1. Maps sealed target seqs onto `pin.segments`, caching decoded `PjlFooter`s in `footer_cache`
///    and fetching any missing footers concurrently (up to `R2_FETCH_CONCURRENCY = 6`).
/// 2. Deduplicates targets sharing the same `(segment_object, frame_idx)` block so multiple lines
///    in the same zstd frame perform ONLY 1 Range GET + 1 decompression.
/// 3. Fetches unique `<= 2 MiB` frames concurrently (up to `6` in flight), decompressing and
///    verifying ONE frame at a time; falls back to sequential `read_pinned_single_line_owned` for
///    oversized `> 2 MiB` frames so `MemPermit` stays bounded.
/// 4. Reads any unsealed tail targets in a single `stream_pinned_lines` pass.
#[allow(clippy::too_many_arguments)]
pub(super) async fn read_pinned_lines_batched<M: ReadPinMeta, O: Objects>(
    pin: &ReadPin,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    targets: &[(u32, Option<(u64, u64)>)],
    footer_cache: &mut HashMap<String, PjlFooter>,
    permit: &mut MemPermit,
    max_total_bytes: usize,
) -> Result<HashMap<u32, Vec<u8>>, ReadError> {
    let mut out: HashMap<u32, Vec<u8>> = HashMap::new();
    if targets.is_empty() {
        return Ok(out);
    }

    if clock.now_ms() > pin.pin_deadline_ms {
        return Err(ReadError::with_message(
            503,
            "read_unavailable",
            "read pin deadline exceeded",
        ));
    }

    type PjlLineTarget = (u32, Option<(u64, u64)>);
    let mut sealed_by_seg: BTreeMap<usize, Vec<PjlLineTarget>> = BTreeMap::new();
    let mut tail_targets: HashSet<u32> = HashSet::new();
    let mut seen_seqs: HashSet<u32> = HashSet::with_capacity(targets.len());

    for &(seq, off_b) in targets {
        if !seen_seqs.insert(seq) {
            continue;
        }
        let seq_i64 = i64::from(seq);
        if let Some(seg_idx) = pin
            .segments
            .iter()
            .position(|s| s.start_seq <= seq_i64 && seq_i64 < s.end_seq)
        {
            sealed_by_seg.entry(seg_idx).or_default().push((seq, off_b));
        } else {
            tail_targets.insert(seq);
        }
    }

    // 1. Concurrently fetch missing `.pjl` footers (using `seg.pjl_bytes` to skip `head_size`!).
    let missing_segs: Vec<usize> = sealed_by_seg
        .keys()
        .copied()
        .filter(|&seg_idx| !footer_cache.contains_key(&pin.segments[seg_idx].object))
        .collect();
    if !missing_segs.is_empty() {
        let futs: Vec<_> = missing_segs
            .iter()
            .map(|&seg_idx| {
                let seg = &pin.segments[seg_idx];
                let key = seg.object.as_str();
                let known_size = seg.pjl_bytes;
                async move {
                    let size = if known_size > 0 {
                        known_size
                    } else {
                        objs.head_size(key).await.map_err(CoreError::from)?
                    };
                    let footer = fetch_pjl_footer(objs, key, size)
                        .await
                        .map_err(CoreError::from)?;
                    Ok::<(usize, PjlFooter), CoreError>((seg_idx, footer))
                }
            })
            .collect();
        for res in join_bounded(futs, R2_FETCH_CONCURRENCY).await {
            match res {
                Ok((seg_idx, footer)) => {
                    footer_cache.insert(pin.segments[seg_idx].object.clone(), footer);
                }
                Err(CoreError::NotFound(m)) => {
                    return Err(map_batched_not_found(meta, &pin.stream_key, m).await);
                }
                Err(e) => return Err(map_mem_pool_err(e)),
            }
        }
    }

    // 2. Group sealed targets by `(seg_idx, frame_idx)` to deduplicate identical `.pjl` blocks.
    let mut small_blocks: Vec<(usize, usize, HashSet<u32>)> = Vec::new();
    let mut block_index: HashMap<(usize, usize), usize> = HashMap::new();
    let mut large_fallback: Vec<(u32, Option<(u64, u64)>)> = Vec::new();

    for (seg_idx, seg_targets) in sealed_by_seg {
        let seg = &pin.segments[seg_idx];
        let Some(footer) = footer_cache.get(&seg.object) else {
            continue;
        };
        for (seq, off_b) in seg_targets {
            let Some((f_lo, f_hi)) = plan_pjl_frames_by_seq(footer, seq, seq) else {
                continue;
            };
            let (lo, hi) = if let Some((o_lo, o_hi)) = off_b
                && let Some((ol, oh)) = plan_pjl_frames(footer, o_lo, o_hi)
            {
                (f_lo.max(ol), f_hi.min(oh))
            } else {
                (f_lo, f_hi)
            };
            if lo > hi {
                continue;
            }
            for f_idx in lo..=hi {
                let Some(f_entry) = footer.frames.get(f_idx) else {
                    continue;
                };
                if f_entry.raw_len > MAX_BATCH_CONCURRENT_FRAME_RAW_BYTES {
                    large_fallback.push((seq, off_b));
                    continue;
                }
                let idx = *block_index.entry((seg_idx, f_idx)).or_insert_with(|| {
                    let pos = small_blocks.len();
                    small_blocks.push((seg_idx, f_idx, HashSet::new()));
                    pos
                });
                small_blocks[idx].2.insert(seq);
            }
        }
    }

    // 3. Fetch unique compressed `.pjl` blocks in bounded concurrent waves, then decompress & verify
    //    ONE frame at a time so peak RAM remains bounded.
    let mut collected_bytes = 0usize;
    for wave in small_blocks.chunks(R2_FETCH_CONCURRENCY) {
        if clock.now_ms() > pin.pin_deadline_ms {
            return Err(ReadError::with_message(
                503,
                "read_unavailable",
                "read pin deadline exceeded",
            ));
        }
        let futs: Vec<_> = wave
            .iter()
            .map(|(seg_idx, f_idx, _)| {
                let seg = &pin.segments[*seg_idx];
                let footer = &footer_cache[&seg.object];
                let f = footer.frames[*f_idx];
                let comp_end = f.comp_off.saturating_add(u64::from(f.comp_len));
                let key = seg.object.as_str();
                async move {
                    let comp = objs.get_range(key, f.comp_off, comp_end).await;
                    (*seg_idx, *f_idx, comp)
                }
            })
            .collect();
        let fetched = join_bounded(futs, R2_FETCH_CONCURRENCY).await;
        for ((seg_idx, f_idx, comp_res), (_, _, wanted_seqs)) in fetched.into_iter().zip(wave) {
            let comp_bytes = match comp_res {
                Ok(b) => b,
                Err(ObjectsError::NotFound(m)) => {
                    return Err(map_batched_not_found(meta, &pin.stream_key, m).await);
                }
                Err(e) => return Err(map_mem_pool_err(CoreError::from(e))),
            };
            let footer = &footer_cache[&pin.segments[seg_idx].object];
            let min_seq = *wanted_seqs.iter().min().unwrap();
            let max_seq = *wanted_seqs.iter().max().unwrap();
            let decoded = decode_single_frame(
                codec,
                footer,
                f_idx,
                &comp_bytes,
                Some((min_seq, max_seq)),
                None,
            )
            .map_err(|e| map_mem_pool_err(CoreError::from(e)))?;
            for (seq, _off, bytes) in decoded.iter() {
                if wanted_seqs.contains(&seq)
                    && collected_bytes.saturating_add(bytes.len()) <= max_total_bytes
                {
                    collected_bytes = collected_bytes.saturating_add(bytes.len());
                    out.insert(seq, bytes.to_vec());
                }
            }
        }
    }

    // 4. Sequential fallback for any oversized `> 2 MiB` frames (preserving `MemPermit` upgrade).
    for (seq, off_b) in large_fallback {
        if out.contains_key(&seq) || collected_bytes >= max_total_bytes {
            continue;
        }
        if let Some((_, _, bytes)) = read_pinned_single_line_owned(
            pin,
            meta,
            objs,
            codec,
            clock,
            Some((seq, seq)),
            off_b,
            None,
            Some(permit),
        )
        .await
        .map_err(map_mem_pool_err)?
            && collected_bytes.saturating_add(bytes.len()) <= max_total_bytes
        {
            collected_bytes = collected_bytes.saturating_add(bytes.len());
            out.insert(seq, bytes);
        }
    }

    // 5. Single-pass read for any unsealed tail targets.
    if !tail_targets.is_empty() && pin.snapshot_end_off > pin.sealed_len {
        let min_seq = *tail_targets.iter().min().unwrap();
        let max_seq = *tail_targets.iter().max().unwrap();
        stream_pinned_lines(
            pin,
            meta,
            objs,
            codec,
            clock,
            Some((min_seq, max_seq)),
            Some((pin.sealed_len, pin.snapshot_end_off)),
            None,
            Some(permit),
            |seq, _off, bytes| {
                if tail_targets.contains(&seq)
                    && collected_bytes.saturating_add(bytes.len()) <= max_total_bytes
                {
                    collected_bytes = collected_bytes.saturating_add(bytes.len());
                    out.insert(seq, bytes.to_vec());
                }
                Ok(())
            },
        )
        .await
        .map_err(map_mem_pool_err)?;
    }

    Ok(out)
}

pub(super) struct AssemblyEnv<'a, M, O> {
    pub cfg: &'a EngineConfig,
    pub meta: &'a M,
    pub objs: &'a O,
    pub codec: &'a dyn ZstdCodec,
    pub clock: &'a dyn Clock,
    pub caps: &'a IsolateCaps,
}

/// Loaded `.pdx` header + optional full sidecar bytes (present when `seg.pdx_bytes <= 512 KiB`).
pub(super) struct PdxSource {
    pub key: String,
    pub header: PdxHeader,
    pub bytes: Option<Vec<u8>>,
}

pub(super) async fn open_pdx_source<O: Objects>(
    objs: &O,
    seg: &SegmentRow,
) -> Result<PdxSource, ReadError> {
    if seg.pdx_bytes <= PDX_SINGLE_GET_ALL_CAP {
        let bytes = objs
            .get_all(&seg.sidecar)
            .await
            .map_err(|e| map_object_err(e, "read_unavailable"))?;
        let header = decode_pdx_header(&bytes).map_err(map_mem_pool_err)?;
        Ok(PdxSource {
            key: seg.sidecar.clone(),
            header,
            bytes: Some(bytes),
        })
    } else {
        // Legacy `> 512 KiB` `.pdx`: range-read ONLY the header + section directory (`<= 1 KiB`).
        let head_len = seg.pdx_bytes.min(1024);
        let mut head_bytes = objs
            .get_range(&seg.sidecar, 0, head_len)
            .await
            .map_err(|e| map_object_err(e, "read_unavailable"))?;
        if head_bytes.len() >= PDX_HEADER_LEN {
            let section_count = u16::from_le_bytes(head_bytes[32..34].try_into().unwrap());
            let dir_end = PdxHeader::dir_end_offset(section_count) as u64;
            if dir_end > head_bytes.len() as u64 {
                head_bytes = objs
                    .get_range(&seg.sidecar, 0, dir_end.min(seg.pdx_bytes))
                    .await
                    .map_err(|e| map_object_err(e, "read_unavailable"))?;
            }
        }
        let header = decode_pdx_header(&head_bytes).map_err(map_mem_pool_err)?;
        Ok(PdxSource {
            key: seg.sidecar.clone(),
            header,
            bytes: None,
        })
    }
}

pub(super) async fn load_pdx_section<O: Objects>(
    src: &PdxSource,
    codec: &dyn ZstdCodec,
    objs: &O,
    tag: SectionTag,
) -> Result<Option<PdxSection>, ReadError> {
    if let Some(ref bytes) = src.bytes {
        decode_pdx_section_from_bytes(codec, &src.header, tag, bytes).map_err(map_mem_pool_err)
    } else {
        read_pdx_section(codec, objs, &src.key, &src.header, tag)
            .await
            .map_err(map_mem_pool_err)
    }
}

fn pdx_section_slice(
    src: &PdxSource,
    tag: SectionTag,
) -> Option<(&pika_core::pdx::PdxSectionDirEntry, &[u8])> {
    let entry = src.header.section(tag)?;
    let bytes = src.bytes.as_deref()?;
    let start = usize::try_from(entry.comp_off).ok()?;
    let end = start.checked_add(usize::try_from(entry.comp_len).ok()?)?;
    Some((entry, bytes.get(start..end)?))
}

fn decode_priced_costs(
    codec: &dyn ZstdCodec,
    priced_chunks: &[(i64, Vec<u8>)],
) -> HashMap<u32, f64> {
    let mut call_costs: HashMap<u32, f64> = HashMap::new();
    for (_, comp) in priced_chunks {
        let _ = for_each_priced_call_in_chunk(codec, comp, |c| {
            call_costs.insert(c.seq, c.prev_cost);
            Ok(())
        });
    }
    call_costs
}

// ============================================================================
// Mode A: Window-Scoped `AssemblyMode::Turns` (`/turns` & `/updates`)
// ============================================================================

#[derive(Clone, Debug)]
pub(super) enum SpokesmanSlot {
    Inline {
        seq: u32,
        original_text: String,
        rewritten_text: String,
        original_model: Option<String>,
        spokesman_model: Option<String>,
    },
    Spilled {
        seq: u32,
        /// `Some(off)` for unsealed tail rewrites; `None` for `.pdx` empty-sentinel / large rewrites.
        offset: Option<u64>,
        original_model: Option<String>,
        spokesman_model: Option<String>,
    },
}

impl SpokesmanSlot {
    pub(super) fn seq(&self) -> u32 {
        match self {
            Self::Inline { seq, .. } | Self::Spilled { seq, .. } => *seq,
        }
    }
}

#[derive(Clone, Debug)]
pub(super) struct TurnCandidate {
    pub turn: PdxTurn,
    pub cost: f64,
    pub target_mc_seq: Option<u32>,
    pub spokesman: Option<SpokesmanSlot>,
    /// Owning sealed segment index for `/updates` late-rewrite inline-text reload if evicted.
    pub owner_seg_idx: Option<usize>,
    /// True if compact `<= 2 KiB` inline text was evicted under the `2 MiB` older-turn cap.
    pub inline_text_evicted: bool,
}

#[derive(Clone, Copy, Debug)]
pub(super) enum TurnsAssemblyMode {
    Page {
        after_idx: Option<i64>,
        max_turns: usize,
    },
    Updates {
        since_seq: i64,
        cap: usize,
    },
}

pub(super) struct TurnsWindowAssembly {
    pub pin: ReadPin,
    pub permit: MemPermit,
    pub candidates: Vec<TurnCandidate>,
    pub has_more_by_limit: bool,
    pub exceeded_updates_cap: bool,
}

fn push_spokesman_slot(
    by_target: &mut HashMap<String, SpokesmanSlot>,
    inline_bytes: &mut usize,
    rw: PdxSpokesmanRewrite,
    unsealed_offset: Option<u64>,
    force_spill: bool,
) {
    // Reject degenerate non-empty whitespace-only rewrites; admit `""` empty sentinels!
    if (!rw.original_text.is_empty() && rw.original_text.trim().is_empty())
        || (!rw.rewritten_text.is_empty() && rw.rewritten_text.trim().is_empty())
    {
        return;
    }
    if let Some(prev) = by_target.get(&rw.target_entry_id)
        && prev.seq() > rw.seq
    {
        return;
    }
    let is_empty_sentinel = rw.original_text.is_empty() || rw.rewritten_text.is_empty();
    let rw_len = rw.original_text.len().saturating_add(rw.rewritten_text.len());
    let should_spill = force_spill
        || is_empty_sentinel
        || rw.original_text.len() > MAX_SINGLE_INLINE_SPOKESMAN_BYTES
        || rw.rewritten_text.len() > MAX_SINGLE_INLINE_SPOKESMAN_BYTES
        || inline_bytes.saturating_add(rw_len) > MAX_INLINE_SPOKESMAN_BYTES;

    let slot = if should_spill {
        SpokesmanSlot::Spilled {
            seq: rw.seq,
            offset: unsealed_offset,
            original_model: rw.original_model,
            spokesman_model: rw.spokesman_model,
        }
    } else {
        *inline_bytes = inline_bytes.saturating_add(rw_len);
        SpokesmanSlot::Inline {
            seq: rw.seq,
            original_text: rw.original_text,
            rewritten_text: rw.rewritten_text,
            original_model: rw.original_model,
            spokesman_model: rw.spokesman_model,
        }
    };
    by_target.insert(rw.target_entry_id, slot);
}

fn cap_legacy_turn_inline_text(mut t: PdxTurn) -> PdxTurn {
    // Legacy `v0.3.0` `.pdx` turns could store up to `256 KiB` inline without `user_text_spill`.
    if t.user_text.len() > FOLD_TEXT_INLINE_LIMIT {
        if t.user_text_spill.is_none() {
            t.user_text_spill = Some(PdxSpillRef {
                seq: t.start_seq,
                offset: 0,
                len: 0,
            });
        }
        let len = cut_chars(&t.user_text, FOLD_TEXT_INLINE_LIMIT).len();
        t.user_text.truncate(len);
    }
    if let Some(ref ft) = t.final_text
        && ft.len() > FOLD_TEXT_INLINE_LIMIT
        && t.final_text_spill.is_some()
    {
        t.final_text = None;
    }
    t
}

/// Window-scoped `AssemblyMode::Turns` assembler (`RFC-009` §6.1 `4A.5`):
/// - Acquires `MemPermit` BEFORE reading `priced_chunks` or `.pdx` sidecars.
/// - Runs `TurnSpillMode::SealPdx` across BOTH `.pdx` and unsealed tail (zero `raw_by_seq`!).
/// - Drops `entries`, `model_calls`, `usage_events`, and `owner_trace` strings per segment.
/// - Skips `SectionTag::ToolCalls` completely; decodes ONLY `SectionTag::SpokesmanRewrites` on
///   trailing segments once `/turns` has closed `max_turns + 1` turns.
pub(super) async fn assemble_turns_window<M: ReadPinMeta, O: Objects>(
    env: &AssemblyEnv<'_, M, O>,
    pin: ReadPin,
    priced_chunks: &[(i64, Vec<u8>)],
    mode: TurnsAssemblyMode,
) -> Result<TurnsWindowAssembly, ReadError> {
    let mut permit = acquire_scope_read_permit(env.caps, pin.scope)?;
    if !priced_chunks.is_empty() {
        permit
            .try_upgrade_to(24 * 1024 * 1024)
            .map_err(|e| map_mem_pool_err(CoreError::from(e)))?;
    }

    let call_costs = decode_priced_costs(env.codec, priced_chunks);

    // Compact cross-segment state (no `Vec<PdxEntryMeta>`, no `Vec<PdxModelCall>`, no `raw_by_seq`!).
    let mut turns_map: BTreeMap<u32, TurnCandidate> = BTreeMap::new();
    let mut turn_costs: HashMap<u32, f64> = HashMap::new();
    let mut turn_last_nonempty_mc: HashMap<u32, u32> = HashMap::new();
    let mut assistant_entry_targets: HashMap<String, Option<u32>> = HashMap::new();
    let mut spokesman_by_target_id: HashMap<String, SpokesmanSlot> = HashMap::new();
    let mut inline_spokesman_bytes = 0usize;
    let mut older_inline_bytes = 0usize;
    let mut last_checkpoint: Option<SessionFoldCheckpoint> = None;

    let mut page_window_closed = false;

    let is_in_page_window = |idx: u32| -> bool {
        match mode {
            TurnsAssemblyMode::Page { after_idx, .. } => {
                after_idx.is_none_or(|a| i64::from(idx) > a)
            }
            TurnsAssemblyMode::Updates { .. } => true,
        }
    };

    let seg_count = pin.segments.len();
    for (seg_idx, seg) in pin.segments.iter().enumerate() {
        let src = open_pdx_source(env.objs, seg).await?;

        // Fast path for trailing segments once `/turns` has closed `max_turns + 1` turns:
        // decode ONLY `SectionTag::SpokesmanRewrites`!
        if page_window_closed {
            if let Some(entry) = src.header.section(SectionTag::SpokesmanRewrites) {
                if should_stream_pdx_section(entry) {
                    if let Some((_, slice)) = pdx_section_slice(&src, SectionTag::SpokesmanRewrites) {
                        stream_decode_pdx_spokesman_rewrites_slice(
                            env.codec,
                            entry,
                            slice,
                            |_, target_id| {
                                if assistant_entry_targets.contains_key(target_id) {
                                    RewriteDecodeAction::MetadataOnly
                                } else {
                                    RewriteDecodeAction::Skip
                                }
                            },
                            |srw| {
                                if srw.is_empty_sentinel || srw.has_non_whitespace_rewritten {
                                    push_spokesman_slot(
                                        &mut spokesman_by_target_id,
                                        &mut inline_spokesman_bytes,
                                        srw.rewrite,
                                        None,
                                        true,
                                    );
                                }
                                Ok(())
                            },
                        )
                        .map_err(map_mem_pool_err)?;
                    } else {
                        let targets_ref = &assistant_entry_targets;
                        read_pdx_spokesman_rewrites_streaming(
                            env.codec,
                            env.objs,
                            &src.key,
                            &src.header,
                            |_, target_id| {
                                if targets_ref.contains_key(target_id) {
                                    RewriteDecodeAction::MetadataOnly
                                } else {
                                    RewriteDecodeAction::Skip
                                }
                            },
                            |srw| {
                                if srw.is_empty_sentinel || srw.has_non_whitespace_rewritten {
                                    push_spokesman_slot(
                                        &mut spokesman_by_target_id,
                                        &mut inline_spokesman_bytes,
                                        srw.rewrite,
                                        None,
                                        true,
                                    );
                                }
                                Ok(())
                            },
                        )
                        .await
                        .map_err(map_mem_pool_err)?;
                    }
                } else if let Some(PdxSection::SpokesmanRewrites(rws)) =
                    load_pdx_section(&src, env.codec, env.objs, SectionTag::SpokesmanRewrites).await?
                {
                    for rw in rws {
                        if assistant_entry_targets.contains_key(&rw.target_entry_id) {
                            push_spokesman_slot(
                                &mut spokesman_by_target_id,
                                &mut inline_spokesman_bytes,
                                rw,
                                None,
                                false,
                            );
                        }
                    }
                }
            }
            continue;
        }

        // 1. Decode `OwnerTraceSummaries` -> retain ONLY `nonempty_assistant_seqs` (`HashSet<u32>`).
        let mut seg_nonempty_assistant_seqs: HashSet<u32> = HashSet::new();
        if let Some(PdxSection::OwnerTraceSummaries(ot)) =
            load_pdx_section(&src, env.codec, env.objs, SectionTag::OwnerTraceSummaries).await?
        {
            for af in ot.assistant_facts {
                if af.summary_160.is_some() {
                    seg_nonempty_assistant_seqs.insert(af.seq);
                }
            }
        }

        // 2. Decode `Turns` (streaming if `entry.raw_len > 2 MiB`).
        let mut seg_turn_ranges: Vec<(u32, u32, u32)> = Vec::new();
        if let Some(entry) = src.header.section(SectionTag::Turns) {
            let mut handle_turn = |pt_raw: PdxTurn| {
                let pt = cap_legacy_turn_inline_text(pt_raw);
                seg_turn_ranges.push((pt.idx, pt.start_seq, pt.end_seq));
                if !is_in_page_window(pt.idx) {
                    return;
                }
                let mut t = pt;
                let mut evicted = false;
                if let TurnsAssemblyMode::Updates { since_seq, .. } = mode
                    && i64::from(t.end_seq) <= since_seq
                {
                    let inline_sz = t
                        .user_text
                        .len()
                        .saturating_add(t.final_text.as_ref().map_or(0, String::len));
                    if older_inline_bytes.saturating_add(inline_sz) > MAX_UPDATES_OLDER_INLINE_BYTES
                    {
                        t.user_text.clear();
                        t.final_text = None;
                        evicted = true;
                    } else {
                        older_inline_bytes = older_inline_bytes.saturating_add(inline_sz);
                    }
                }
                let idx = t.idx;
                let entry_slot = turns_map.entry(idx).or_insert_with(|| TurnCandidate {
                    turn: t.clone(),
                    cost: 0.0,
                    target_mc_seq: None,
                    spokesman: None,
                    owner_seg_idx: Some(seg_idx),
                    inline_text_evicted: evicted,
                });
                entry_slot.turn = t;
                entry_slot.owner_seg_idx = Some(seg_idx);
                entry_slot.inline_text_evicted = evicted;
            };

            if should_stream_pdx_section(entry) {
                let page_mode = mode;
                let select_action = move |idx: u32, _s: u32, _e: u32| -> TurnDecodeAction {
                    match page_mode {
                        TurnsAssemblyMode::Page { after_idx, .. }
                            if after_idx.is_some_and(|a| i64::from(idx) <= a) =>
                        {
                            TurnDecodeAction::Skip
                        }
                        _ => TurnDecodeAction::Bounded {
                            max_user_text_chars: Some(FOLD_TEXT_INLINE_LIMIT),
                            drop_final_text: false,
                        },
                    }
                };
                if let Some((_, slice)) = pdx_section_slice(&src, SectionTag::Turns) {
                    stream_decode_pdx_turns_slice(
                        env.codec,
                        entry,
                        slice,
                        select_action,
                        |st| {
                            let mut pt = st.turn;
                            if st.was_truncated_in_decode && pt.user_text_spill.is_none() {
                                pt.user_text_spill = Some(PdxSpillRef {
                                    seq: pt.start_seq,
                                    offset: 0,
                                    len: 0,
                                });
                            }
                            handle_turn(pt);
                            Ok(())
                        },
                    )
                    .map_err(map_mem_pool_err)?;
                } else {
                    read_pdx_turns_streaming(
                        env.codec,
                        env.objs,
                        &src.key,
                        &src.header,
                        select_action,
                        |st| {
                            let mut pt = st.turn;
                            if st.was_truncated_in_decode && pt.user_text_spill.is_none() {
                                pt.user_text_spill = Some(PdxSpillRef {
                                    seq: pt.start_seq,
                                    offset: 0,
                                    len: 0,
                                });
                            }
                            handle_turn(pt);
                            Ok(())
                        },
                    )
                    .await
                    .map_err(map_mem_pool_err)?;
                }
            } else if let Some(PdxSection::Turns(turns)) =
                load_pdx_section(&src, env.codec, env.objs, SectionTag::Turns).await?
            {
                for pt in turns {
                    handle_turn(pt);
                }
            }
        }

        // 3. Decode `Entries` -> retain ONLY compact `assistant_entry_targets` (scoped to in-window
        //    turns on `/turns`, or all assistant entries on `/updates`), then drop `Vec<PdxEntryMeta>`.
        let window_seq_bounds: Option<(u32, u32)> = match mode {
            TurnsAssemblyMode::Page { .. } => {
                let lo = turns_map.values().map(|c| c.turn.start_seq).min();
                let hi = turns_map.values().map(|c| c.turn.end_seq).max();
                lo.zip(hi)
            }
            TurnsAssemblyMode::Updates { .. } => None,
        };
        if let Some(PdxSection::Entries(entries)) =
            load_pdx_section(&src, env.codec, env.objs, SectionTag::Entries).await?
        {
            for e in entries {
                if e.entry_type == "message"
                    && e.role.as_deref() == Some("assistant")
                    && let Some(eid) = e.entry_id
                {
                    let keep = match mode {
                        TurnsAssemblyMode::Updates { .. } => true,
                        TurnsAssemblyMode::Page { .. } => window_seq_bounds
                            .is_some_and(|(lo, hi)| e.seq >= lo && e.seq <= hi),
                    };
                    if keep {
                        assistant_entry_targets
                            .entry(eid)
                            .and_modify(|v| *v = None)
                            .or_insert(Some(e.seq));
                    }
                }
            }
        }

        // 4. Decode `ModelCalls` & `UsageEvents` -> accumulate per-turn cost & `last_nonempty_mc_seq`,
        //    then drop both vectors immediately!
        let mut seg_mc_seqs: HashSet<u32> = HashSet::new();
        let find_turn_for_seq = |seq: u32, turn_hint: Option<u32>| -> Option<u32> {
            if let Some(ti) = turn_hint {
                return Some(ti);
            }
            for &(idx, s, e) in &seg_turn_ranges {
                if seq >= s && seq <= e {
                    return Some(idx);
                }
            }
            // Fallback: check turns_map in case turn started in an earlier segment.
            turns_map
                .values()
                .find(|c| seq >= c.turn.start_seq && seq <= c.turn.end_seq)
                .map(|c| c.turn.idx)
        };
        if let Some(PdxSection::ModelCalls(mcs)) =
            load_pdx_section(&src, env.codec, env.objs, SectionTag::ModelCalls).await?
        {
            for mc in mcs {
                seg_mc_seqs.insert(mc.seq);
                if let Some(tidx) = find_turn_for_seq(mc.seq, mc.turn)
                    && is_in_page_window(tidx)
                {
                    let c = call_costs.get(&mc.seq).copied().unwrap_or(mc.recorded_cost);
                    *turn_costs.entry(tidx).or_default() += c;
                    if seg_nonempty_assistant_seqs.contains(&mc.seq) {
                        let slot = turn_last_nonempty_mc.entry(tidx).or_insert(mc.seq);
                        if mc.seq >= *slot {
                            *slot = mc.seq;
                        }
                    }
                }
            }
        }
        if let Some(PdxSection::UsageEvents(ues)) =
            load_pdx_section(&src, env.codec, env.objs, SectionTag::UsageEvents).await?
        {
            for ue in ues {
                if seg_mc_seqs.contains(&ue.seq) {
                    continue;
                }
                if let Some(tidx) = find_turn_for_seq(ue.seq, None)
                    && is_in_page_window(tidx)
                {
                    *turn_costs.entry(tidx).or_default() += ue.recorded_cost;
                }
            }
        }

        // 5. Decode `SpokesmanRewrites` (streaming if `entry.raw_len > 2 MiB`).
        if let Some(entry) = src.header.section(SectionTag::SpokesmanRewrites) {
            if should_stream_pdx_section(entry) {
                if let Some((_, slice)) = pdx_section_slice(&src, SectionTag::SpokesmanRewrites) {
                    stream_decode_pdx_spokesman_rewrites_slice(
                        env.codec,
                        entry,
                        slice,
                        |_, _| RewriteDecodeAction::MetadataOnly,
                        |srw| {
                            if srw.is_empty_sentinel || srw.has_non_whitespace_rewritten {
                                push_spokesman_slot(
                                    &mut spokesman_by_target_id,
                                    &mut inline_spokesman_bytes,
                                    srw.rewrite,
                                    None,
                                    true,
                                );
                            }
                            Ok(())
                        },
                    )
                    .map_err(map_mem_pool_err)?;
                } else {
                    read_pdx_spokesman_rewrites_streaming(
                        env.codec,
                        env.objs,
                        &src.key,
                        &src.header,
                        |_, _| RewriteDecodeAction::MetadataOnly,
                        |srw| {
                            if srw.is_empty_sentinel || srw.has_non_whitespace_rewritten {
                                push_spokesman_slot(
                                    &mut spokesman_by_target_id,
                                    &mut inline_spokesman_bytes,
                                    srw.rewrite,
                                    None,
                                    true,
                                );
                            }
                            Ok(())
                        },
                    )
                    .await
                    .map_err(map_mem_pool_err)?;
                }
            } else if let Some(PdxSection::SpokesmanRewrites(rws)) =
                load_pdx_section(&src, env.codec, env.objs, SectionTag::SpokesmanRewrites).await?
            {
                for rw in rws {
                    push_spokesman_slot(
                        &mut spokesman_by_target_id,
                        &mut inline_spokesman_bytes,
                        rw,
                        None,
                        false,
                    );
                }
            }
        }

        // 6. On `/turns`, check whether we now have `max_turns + 1` turns in the window
        //    (so the `max_turns`-th turn is closed by the start of turn `max_turns + 1`!).
        if let TurnsAssemblyMode::Page { max_turns, .. } = mode
            && turns_map.len() > max_turns
        {
            // Keep only the first `max_turns + 1` turns and switch trailing segments to SpokesmanRewrites-only!
            let keep_keys: Vec<u32> = turns_map.keys().take(max_turns + 1).copied().collect();
            let max_keep = *keep_keys.last().unwrap();
            turns_map.retain(|&k, _| k <= max_keep);
            page_window_closed = true;
        }

        // 7. Decode `FoldCheckpoint` ONLY on the last sealed segment when unsealed tail exists and
        //    window is not yet closed.
        if !page_window_closed
            && seg_idx + 1 == seg_count
            && pin.snapshot_end_off > pin.sealed_len
            && let Some(PdxSection::FoldCheckpoint(PdxFoldCheckpoint::Session(cp))) =
                load_pdx_section(&src, env.codec, env.objs, SectionTag::FoldCheckpoint).await?
        {
            last_checkpoint = Some(cp);
        }
    }

    // 8. Stream unsealed tail `[pin.sealed_len, pin.snapshot_end_off)` in `TurnSpillMode::SealPdx`
    //    (ZERO `raw_by_seq`, ZERO `rehydrate_line_facts_for_pdx`!).
    if pin.snapshot_end_off > pin.sealed_len {
        let mut tail_reducer = if page_window_closed {
            None
        } else {
            let mut r = SessionReducer::new_for_seal(last_checkpoint.as_ref(), 0);
            // If there was no checkpoint (e.g. legacy `.pdx`) but we have a last turn, seed open_turn.
            if last_checkpoint.is_none()
                && let Some((&last_idx, _)) = turns_map.iter().next_back()
                && let Some(cand) = turns_map.get(&last_idx)
            {
                r.turn_state.open_turn = Some(cand.turn.clone());
                r.turn_state.turn_count = last_idx.saturating_add(1);
                r.turn_state.open_turn_from_prev = false;
            }
            Some(r)
        };

        stream_pinned_lines(
            &pin,
            env.meta,
            env.objs,
            env.codec,
            env.clock,
            None,
            Some((pin.sealed_len, pin.snapshot_end_off)),
            None,
            Some(&mut permit),
            |line_seq, line_offset, line_bytes| {
                let s = String::from_utf8_lossy(line_bytes);
                let ex = extract_line(PdxStreamKind::Session, line_seq, line_offset, &s, env.cfg);

                if let LineFactPayload::Session(SessionLineFact::SpokesmanRewrite {
                    ref target_entry_id,
                    ref original_text,
                    ref rewritten_text,
                    ref original_model,
                    ref spokesman_model,
                }) = ex.facts.payload
                {
                    let keep = !page_window_closed
                        || assistant_entry_targets.contains_key(target_entry_id);
                    if keep {
                        push_spokesman_slot(
                            &mut spokesman_by_target_id,
                            &mut inline_spokesman_bytes,
                            PdxSpokesmanRewrite {
                                seq: line_seq,
                                target_entry_id: target_entry_id.clone(),
                                original_text: original_text.clone(),
                                rewritten_text: rewritten_text.clone(),
                                original_model: original_model.clone(),
                                spokesman_model: spokesman_model.clone(),
                            },
                            Some(line_offset),
                            ex.facts.rehydrate_from_raw,
                        );
                    }
                    if page_window_closed {
                        return Ok(());
                    }
                }

                if let Some(ref mut r) = tail_reducer {
                    // Track assistant entry targets for spokesman attachment.
                    if ex.facts.entry_type == "message"
                        && ex.facts.role.as_deref() == Some("assistant")
                        && let Some(ref eid) = ex.facts.entry_id
                    {
                        assistant_entry_targets
                            .entry(eid.clone())
                            .and_modify(|v| *v = None)
                            .or_insert(Some(line_seq));
                    }

                    // Push fact into `SessionReducer` running in `TurnSpillMode::SealPdx` (pass `None` for
                    // raw_line so `user_text`/`final_text` stay capped at 2 KiB + `PdxSpillRef`!).
                    r.push_fact(&ex.facts, None);

                    // Flush any newly closed turns into `turns_map` immediately and clear reducer buffers!
                    for (tidx, pt) in std::mem::take(&mut r.turns_map) {
                        if is_in_page_window(tidx) {
                            let entry = turns_map.entry(tidx).or_insert_with(|| TurnCandidate {
                                turn: pt.clone(),
                                cost: 0.0,
                                target_mc_seq: None,
                                spokesman: None,
                                owner_seg_idx: None,
                                inline_text_evicted: false,
                            });
                            entry.turn = pt;
                            entry.owner_seg_idx = None;
                            entry.inline_text_evicted = false;
                        }
                    }

                    // Accumulate cost & last_nonempty_mc incrementally, then drop reducer vectors!
                    let mut line_mc_seqs: HashSet<u32> = HashSet::new();
                    let nonempty_seqs: HashSet<u32> = r
                        .owner_trace
                        .assistant_facts
                        .drain(..)
                        .filter(|af| af.summary_160.is_some())
                        .map(|af| af.seq)
                        .collect();
                    for mc in r.model_calls.drain(..) {
                        line_mc_seqs.insert(mc.seq);
                        if let Some(tidx) = mc.turn
                            && is_in_page_window(tidx)
                        {
                            let c = call_costs.get(&mc.seq).copied().unwrap_or(mc.recorded_cost);
                            *turn_costs.entry(tidx).or_default() += c;
                            if nonempty_seqs.contains(&mc.seq) {
                                let slot = turn_last_nonempty_mc.entry(tidx).or_insert(mc.seq);
                                if mc.seq >= *slot {
                                    *slot = mc.seq;
                                }
                            }
                        }
                    }
                    for ue in r.usage_events.drain(..) {
                        if line_mc_seqs.contains(&ue.seq) {
                            continue;
                        }
                        if let Some(tidx) = r.turn_state.cur_turn_idx()
                            && is_in_page_window(tidx)
                        {
                            *turn_costs.entry(tidx).or_default() += ue.recorded_cost;
                        }
                    }
                    r.entries.clear();
                    r.tool_calls_map.clear();
                    r.tool_call_order.clear();
                    r.spokesman_rewrites.clear();
                    r.owner_trace.compaction_tokens.clear();
                    r.owner_trace.tool_summaries.clear();
                }
                Ok(())
            },
        )
        .await
        .map_err(map_mem_pool_err)?;

        if let Some(mut r) = tail_reducer
            && let Some(open_pt) = r.turn_state.open_turn.take()
            && is_in_page_window(open_pt.idx)
        {
            let tidx = open_pt.idx;
            let entry = turns_map.entry(tidx).or_insert_with(|| TurnCandidate {
                turn: open_pt.clone(),
                cost: 0.0,
                target_mc_seq: None,
                spokesman: None,
                owner_seg_idx: None,
                inline_text_evicted: false,
            });
            entry.turn = open_pt;
            entry.owner_seg_idx = None;
            entry.inline_text_evicted = false;
        }
    }

    // 9. Resolve `spokesman_by_target_seq` and attach cost + spokesman to each turn candidate.
    let mut spokesman_by_target_seq: HashMap<u32, SpokesmanSlot> = HashMap::new();
    for (target_eid, slot) in spokesman_by_target_id {
        if let Some(Some(target_seq)) = assistant_entry_targets.get(&target_eid) {
            let replace = spokesman_by_target_seq
                .get(target_seq)
                .is_none_or(|prev| slot.seq() >= prev.seq());
            if replace {
                spokesman_by_target_seq.insert(*target_seq, slot);
            }
        }
    }

    let mut all_candidates: Vec<TurnCandidate> = turns_map
        .into_values()
        .map(|mut c| {
            let tidx = c.turn.idx;
            c.cost = turn_costs.get(&tidx).copied().unwrap_or(c.turn.recorded_cost);
            let target_mc = turn_last_nonempty_mc
                .get(&tidx)
                .copied()
                .or_else(|| c.turn.final_text_spill.as_ref().map(|sp| sp.seq));
            c.target_mc_seq = target_mc;
            c.spokesman = target_mc.and_then(|seq| spokesman_by_target_seq.get(&seq).cloned());
            c
        })
        .collect();

    let mut has_more_by_limit = false;
    let mut exceeded_updates_cap = false;

    match mode {
        TurnsAssemblyMode::Page { max_turns, .. } => {
            if all_candidates.len() > max_turns {
                has_more_by_limit = true;
                all_candidates.truncate(max_turns);
            }
        }
        TurnsAssemblyMode::Updates { since_seq, cap } => {
            all_candidates.retain(|c| {
                i64::from(c.turn.end_seq) > since_seq
                    || c.spokesman
                        .as_ref()
                        .is_some_and(|sp| i64::from(sp.seq()) > since_seq)
            });
            if all_candidates.len() > cap {
                exceeded_updates_cap = true;
                let drop_n = all_candidates.len() - cap;
                all_candidates.drain(..drop_n);
            }
            // Reload `<= 2 KiB` inline text for any surviving older turn evicted under the `2 MiB` cap!
            let mut segs_to_reload: HashMap<usize, HashSet<u32>> = HashMap::new();
            for c in &all_candidates {
                if c.inline_text_evicted
                    && let Some(seg_idx) = c.owner_seg_idx
                {
                    segs_to_reload.entry(seg_idx).or_default().insert(c.turn.idx);
                }
            }
            for (seg_idx, want_idxs) in segs_to_reload {
                if let Some(seg) = pin.segments.get(seg_idx) {
                    let src = open_pdx_source(env.objs, seg).await?;
                    if let Some(PdxSection::Turns(turns)) =
                        load_pdx_section(&src, env.codec, env.objs, SectionTag::Turns).await?
                    {
                        for pt in turns {
                            if want_idxs.contains(&pt.idx)
                                && let Some(cand) =
                                    all_candidates.iter_mut().find(|c| c.turn.idx == pt.idx)
                            {
                                let capped = cap_legacy_turn_inline_text(pt);
                                cand.turn.user_text = capped.user_text;
                                cand.turn.final_text = capped.final_text;
                                cand.inline_text_evicted = false;
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(TurnsWindowAssembly {
        pin,
        permit,
        candidates: all_candidates,
        has_more_by_limit,
        exceeded_updates_cap,
    })
}

// ============================================================================
// Mode B: Segment-Bounded `AssemblyMode::Trace` (`/trace`)
// ============================================================================

#[derive(Clone, Debug)]
pub(super) struct TraceTurnStub {
    pub idx: u32,
    pub start_seq: u32,
    pub end_seq: u32,
    pub at: Option<i64>,
    pub duration_ms: i64,
    pub user_text: String,
    pub user_text_spill: Option<PdxSpillRef>,
    /// Set `true` when `user_text` was trimmed during streaming `.pdx` decode (legacy `v0.3.0`).
    pub was_truncated_in_decode: bool,
    pub model_calls: u32,
    pub tool_calls: u32,
    pub tool_errors: u32,
    pub tokens: [i64; 4],
    pub cost: f64,
    pub start_custom_type: Option<String>,
}

#[derive(Clone, Debug)]
pub(super) struct TraceCompactionStub {
    pub seq: u32,
    pub turn: Option<u32>,
    pub ts: Option<i64>,
    pub tokens_before: Option<i64>,
}

#[derive(Clone, Debug)]
pub(super) struct TraceBranchSummaryStub {
    pub seq: u32,
    pub turn: Option<u32>,
    pub ts: Option<i64>,
}

pub(super) struct TraceAssembly {
    pub pin: ReadPin,
    pub permit: MemPermit,
    pub turns: Vec<TraceTurnStub>,
    pub model_calls: Vec<PdxModelCall>,
    pub tool_calls: Vec<PdxToolCall>,
    pub compactions: Vec<TraceCompactionStub>,
    pub branch_summaries: Vec<TraceBranchSummaryStub>,
    pub tool_positions: HashMap<String, usize>,
    pub assistant_facts: HashMap<u32, PdxAssistantFact>,
    pub tool_summaries: HashMap<String, String>,
    pub spokesman_by_target_seq: HashMap<u32, i64>,
    pub call_costs: HashMap<u32, f64>,
    pub truncated: bool,
}

fn extract_tokens_before_streaming(line: &str) -> Option<i64> {
    let mut tb: Option<i64> = None;
    let _ = for_each_obj_field(line, |k, v| {
        if k == "tokensBefore" && v.len() <= 32 {
            tb = v.trim().parse::<i64>().ok();
        }
    });
    tb
}

/// Segment-bounded `AssemblyMode::Trace` assembler (`RFC-009` §6.1 `4A.5`):
/// - Zero `raw_by_seq`, zero `final_text`, incremental `PdxToolCall.arguments = None` drop per segment.
/// - Collapses `spokesman_rewrites` to `(seq, target_entry_id)` (admitting empty `""` spilled sentinels).
/// - Drops `Vec<PdxEntryMeta>` & `PdxUsageEvent` per segment after extracting `position`,
///   `sealed_timing_seqs`, `compactions`, `branch_summaries`, and per-turn `cost`.
/// - Enforces incremental `est_bytes <= MAX_TRACE_PAYLOAD_BYTES (16 MiB)` per segment setting
///   `truncated = true` so `100,000`-turn sessions stay bounded (`<= 20 MiB` instead of `178 MiB` OOM!).
pub(super) async fn assemble_trace_data<M: ReadPinMeta, O: Objects>(
    env: &AssemblyEnv<'_, M, O>,
    pin: ReadPin,
    priced_chunks: &[(i64, Vec<u8>)],
    redact: bool,
) -> Result<TraceAssembly, ReadError> {
    let mut permit = acquire_scope_read_permit(env.caps, pin.scope)?;
    if !redact {
        permit
            .try_upgrade_to(24 * 1024 * 1024)
            .map_err(|e| map_mem_pool_err(CoreError::from(e)))?;
    }

    let call_costs = decode_priced_costs(env.codec, priced_chunks);

    let mut turns_map: BTreeMap<u32, TraceTurnStub> = BTreeMap::new();
    let mut turn_costs: HashMap<u32, f64> = HashMap::new();
    let mut model_calls: Vec<PdxModelCall> = Vec::new();
    let mut timing_by_entry: HashMap<String, usize> = HashMap::new();
    let mut tool_calls_map: HashMap<String, usize> = HashMap::new();
    let mut tool_calls: Vec<PdxToolCall> = Vec::new();
    let mut compactions: Vec<TraceCompactionStub> = Vec::new();
    let mut branch_summaries: Vec<TraceBranchSummaryStub> = Vec::new();
    let mut tool_positions: HashMap<String, usize> = HashMap::new();
    let mut assistant_facts: HashMap<u32, PdxAssistantFact> = HashMap::new();
    let mut tool_summaries: HashMap<String, String> = HashMap::new();
    let mut assistant_entry_targets: HashMap<String, Option<u32>> = HashMap::new();
    let mut spokesman_pairs: Vec<(u32, String)> = Vec::new();
    let mut sealed_timing_seqs: Vec<(u32, u64)> = Vec::new();
    let mut last_checkpoint: Option<SessionFoldCheckpoint> = None;

    let mut est_turns_bytes = 0usize;
    let mut est_records_bytes = 0usize;
    let mut records_truncated = false;
    let mut turns_truncated = false;

    let seg_count = pin.segments.len();
    for (seg_idx, seg) in pin.segments.iter().enumerate() {
        if turns_truncated && records_truncated {
            break;
        }
        let src = open_pdx_source(env.objs, seg).await?;

        // 1. `OwnerTraceSummaries`: load `assistant_facts`, `compaction_tokens`, `tool_summaries`.
        let mut seg_compaction_tokens: HashMap<u32, Option<i64>> = HashMap::new();
        if !records_truncated
            && let Some(PdxSection::OwnerTraceSummaries(ot)) =
                load_pdx_section(&src, env.codec, env.objs, SectionTag::OwnerTraceSummaries).await?
        {
            for af in ot.assistant_facts {
                assistant_facts.insert(af.seq, af);
            }
            for ct in ot.compaction_tokens {
                seg_compaction_tokens.insert(ct.seq, ct.tokens_before);
            }
            for ts in ot.tool_summaries {
                tool_summaries.insert(ts.call_id, ts.summary_160);
            }
        }

        // 2. `Turns` (streaming if `entry.raw_len > 2 MiB`; drop `final_text` completely; cap `user_text`
        //    to `200` chars when `!redact` or when streaming large legacy `.pdx`!).
        let mut seg_turn_ranges: Vec<(u32, u32, u32)> = Vec::new();
        if !turns_truncated
            && let Some(entry) = src.header.section(SectionTag::Turns)
        {
            let mut push_turn = |pt: PdxTurn, was_trunc: bool| {
                seg_turn_ranges.push((pt.idx, pt.start_seq, pt.end_seq));
                let already_present = turns_map.contains_key(&pt.idx);
                if !already_present && est_turns_bytes >= MAX_TRACE_PAYLOAD_BYTES {
                    turns_truncated = true;
                    records_truncated = true;
                    return;
                }
                let (user_text, trunc_flag) = if !redact {
                    let cut = cut_chars(&pt.user_text, PUBLIC_USER_TEXT_CHARS).to_owned();
                    (cut, was_trunc)
                } else {
                    (pt.user_text, was_trunc)
                };
                if !already_present {
                    est_turns_bytes = est_turns_bytes
                        .saturating_add(220 + user_text.len().min(PUBLIC_USER_TEXT_CHARS * 4));
                }
                turns_map.insert(
                    pt.idx,
                    TraceTurnStub {
                        idx: pt.idx,
                        start_seq: pt.start_seq,
                        end_seq: pt.end_seq,
                        at: pt.at,
                        duration_ms: pt.duration_ms,
                        user_text,
                        user_text_spill: pt.user_text_spill,
                        was_truncated_in_decode: trunc_flag,
                        model_calls: pt.model_calls,
                        tool_calls: pt.tool_calls,
                        tool_errors: pt.tool_errors,
                        tokens: pt.tokens,
                        cost: pt.recorded_cost,
                        start_custom_type: pt.start_custom_type,
                    },
                );
            };

            if should_stream_pdx_section(entry) {
                let action = TurnDecodeAction::Bounded {
                    max_user_text_chars: Some(PUBLIC_USER_TEXT_CHARS),
                    drop_final_text: true,
                };
                if let Some((_, slice)) = pdx_section_slice(&src, SectionTag::Turns) {
                    stream_decode_pdx_turns_slice(
                        env.codec,
                        entry,
                        slice,
                        |_, _, _| action,
                        |st| {
                            push_turn(st.turn, st.was_truncated_in_decode);
                            Ok(())
                        },
                    )
                    .map_err(map_mem_pool_err)?;
                } else {
                    read_pdx_turns_streaming(
                        env.codec,
                        env.objs,
                        &src.key,
                        &src.header,
                        |_, _, _| action,
                        |st| {
                            push_turn(st.turn, st.was_truncated_in_decode);
                            Ok(())
                        },
                    )
                    .await
                    .map_err(map_mem_pool_err)?;
                }
            } else if let Some(PdxSection::Turns(turns)) =
                load_pdx_section(&src, env.codec, env.objs, SectionTag::Turns).await?
            {
                for pt in turns {
                    push_turn(pt, false);
                }
            }
        }

        // 3. `Entries`: extract compact `assistant_entry_targets`, `tool_positions`, `sealed_timing_seqs`,
        //    `compactions`, `branch_summaries`, then drop `Vec<PdxEntryMeta>` immediately!
        if let Some(PdxSection::Entries(entries)) =
            load_pdx_section(&src, env.codec, env.objs, SectionTag::Entries).await?
        {
            for e in entries {
                if e.entry_type == "message"
                    && e.role.as_deref() == Some("assistant")
                    && let Some(eid) = e.entry_id
                {
                    assistant_entry_targets
                        .entry(eid)
                        .and_modify(|v| *v = None)
                        .or_insert(Some(e.seq));
                }
                if !records_truncated {
                    for (idx, cid) in e.tool_call_ids.into_iter().enumerate() {
                        tool_positions.insert(cid, idx + 1);
                    }
                    if e.offset < pin.sealed_len
                        && e.custom_type.as_deref() == Some(TIMING_CUSTOM_TYPE)
                    {
                        sealed_timing_seqs.push((e.seq, e.offset));
                    }
                    if e.entry_type == "compaction" {
                        if est_turns_bytes.saturating_add(est_records_bytes) >= MAX_TRACE_PAYLOAD_BYTES
                        {
                            records_truncated = true;
                        } else {
                            let tb = seg_compaction_tokens.get(&e.seq).copied().flatten();
                            compactions.push(TraceCompactionStub {
                                seq: e.seq,
                                turn: e.turn,
                                ts: e.ts,
                                tokens_before: tb,
                            });
                            est_records_bytes = est_records_bytes.saturating_add(96);
                        }
                    } else if e.entry_type == "branch_summary" {
                        if est_turns_bytes.saturating_add(est_records_bytes) >= MAX_TRACE_PAYLOAD_BYTES
                        {
                            records_truncated = true;
                        } else {
                            branch_summaries.push(TraceBranchSummaryStub {
                                seq: e.seq,
                                turn: e.turn,
                                ts: e.ts,
                            });
                            est_records_bytes = est_records_bytes.saturating_add(80);
                        }
                    }
                }
            }
        }

        // 4. `ModelCalls` & `UsageEvents`: always accumulate per-turn `cost`; accumulate `model_calls`
        //    only while under `MAX_TRACE_PAYLOAD_BYTES`!
        let mut seg_mc_seqs: HashSet<u32> = HashSet::new();
        let find_turn_for_seq = |seq: u32, turn_hint: Option<u32>| -> Option<u32> {
            if let Some(ti) = turn_hint {
                return Some(ti);
            }
            for &(idx, s, e) in &seg_turn_ranges {
                if seq >= s && seq <= e {
                    return Some(idx);
                }
            }
            None
        };
        if let Some(PdxSection::ModelCalls(mcs)) =
            load_pdx_section(&src, env.codec, env.objs, SectionTag::ModelCalls).await?
        {
            for mc in mcs {
                seg_mc_seqs.insert(mc.seq);
                if let Some(tidx) = find_turn_for_seq(mc.seq, mc.turn) {
                    let c = call_costs.get(&mc.seq).copied().unwrap_or(mc.recorded_cost);
                    *turn_costs.entry(tidx).or_default() += c;
                }
                if !records_truncated {
                    let item_est = 260
                        + mc.model.as_ref().map_or(0, String::len)
                        + mc.error_message.as_ref().map_or(0, String::len).min(4096);
                    if est_turns_bytes.saturating_add(est_records_bytes).saturating_add(item_est)
                        >= MAX_TRACE_PAYLOAD_BYTES
                    {
                        records_truncated = true;
                    } else {
                        let mc_idx = model_calls.len();
                        if let Some(ref eid) = mc.entry_id {
                            timing_by_entry
                                .entry(eid.clone())
                                .and_modify(|i| *i = usize::MAX)
                                .or_insert(mc_idx);
                        }
                        model_calls.push(mc);
                        est_records_bytes = est_records_bytes.saturating_add(item_est);
                    }
                }
            }
        }
        if let Some(PdxSection::UsageEvents(ues)) =
            load_pdx_section(&src, env.codec, env.objs, SectionTag::UsageEvents).await?
        {
            for ue in ues {
                if seg_mc_seqs.contains(&ue.seq) {
                    continue;
                }
                if let Some(tidx) = find_turn_for_seq(ue.seq, None) {
                    *turn_costs.entry(tidx).or_default() += ue.recorded_cost;
                }
            }
        }

        // 5. `ToolCalls`: stream whenever `entry.raw_len > 2 MiB`; summarize-if-missing and ALWAYS drop
        //    `arguments = None` incrementally per segment!
        if !records_truncated
            && let Some(entry) = src.header.section(SectionTag::ToolCalls)
        {
            let mut merge_tc = |mut tc: PdxToolCall, streamed_summary: Option<String>| {
                if !redact {
                    if let Some(s) = streamed_summary {
                        tool_summaries.entry(tc.call_id.clone()).or_insert(s);
                    } else if !tool_summaries.contains_key(&tc.call_id)
                        && let Some(args) = tc.arguments.as_deref()
                    {
                        let s = tool_summary_from_json(tc.name.as_deref().unwrap_or(""), args);
                        tool_summaries.insert(tc.call_id.clone(), s);
                    }
                }
                tc.arguments = None;
                if let Some(&idx) = tool_calls_map.get(&tc.call_id) {
                    merge_trace_tool_call(&mut tool_calls[idx], tc);
                } else {
                    let item_est = 220 + tc.call_id.len() + tc.name.as_ref().map_or(0, String::len);
                    if est_turns_bytes.saturating_add(est_records_bytes).saturating_add(item_est)
                        >= MAX_TRACE_PAYLOAD_BYTES
                    {
                        records_truncated = true;
                    } else {
                        let idx = tool_calls.len();
                        tool_calls_map.insert(tc.call_id.clone(), idx);
                        tool_calls.push(tc);
                        est_records_bytes = est_records_bytes.saturating_add(item_est);
                    }
                }
            };

            if should_stream_pdx_section(entry) {
                if let Some((_, slice)) = pdx_section_slice(&src, SectionTag::ToolCalls) {
                    stream_decode_pdx_tool_calls_slice(
                        env.codec,
                        entry,
                        slice,
                        ToolArgsMode::DropAndSummarize,
                        |_| !redact,
                        |stc| {
                            merge_tc(stc.tool_call, stc.summary_160);
                            Ok(())
                        },
                    )
                    .map_err(map_mem_pool_err)?;
                } else {
                    let mut staged_items = Vec::new();
                    read_pdx_tool_calls_streaming(
                        env.codec,
                        env.objs,
                        &src.key,
                        &src.header,
                        ToolArgsMode::DropAndSummarize,
                        |_| !redact,
                        |stc| {
                            staged_items.push(stc);
                            Ok(())
                        },
                    )
                    .await
                    .map_err(map_mem_pool_err)?;
                    for stc in staged_items {
                        merge_tc(stc.tool_call, stc.summary_160);
                    }
                }
            } else if let Some(PdxSection::ToolCalls(tcs)) =
                load_pdx_section(&src, env.codec, env.objs, SectionTag::ToolCalls).await?
            {
                for tc in tcs {
                    merge_tc(tc, None);
                }
            }
        }

        // 6. `SpokesmanRewrites`: collapse to `(seq, target_entry_id)` (admitting `""` empty sentinels,
        //    rejecting ONLY non-empty whitespace-only strings!).
        if let Some(entry) = src.header.section(SectionTag::SpokesmanRewrites) {
            if should_stream_pdx_section(entry) {
                if let Some((_, slice)) = pdx_section_slice(&src, SectionTag::SpokesmanRewrites) {
                    stream_decode_pdx_spokesman_rewrites_slice(
                        env.codec,
                        entry,
                        slice,
                        |_, _| RewriteDecodeAction::MetadataOnly,
                        |srw| {
                            if srw.is_empty_sentinel || srw.has_non_whitespace_rewritten {
                                spokesman_pairs.push((srw.rewrite.seq, srw.rewrite.target_entry_id));
                            }
                            Ok(())
                        },
                    )
                    .map_err(map_mem_pool_err)?;
                } else {
                    read_pdx_spokesman_rewrites_streaming(
                        env.codec,
                        env.objs,
                        &src.key,
                        &src.header,
                        |_, _| RewriteDecodeAction::MetadataOnly,
                        |srw| {
                            if srw.is_empty_sentinel || srw.has_non_whitespace_rewritten {
                                spokesman_pairs.push((srw.rewrite.seq, srw.rewrite.target_entry_id));
                            }
                            Ok(())
                        },
                    )
                    .await
                    .map_err(map_mem_pool_err)?;
                }
            } else if let Some(PdxSection::SpokesmanRewrites(rws)) =
                load_pdx_section(&src, env.codec, env.objs, SectionTag::SpokesmanRewrites).await?
            {
                for rw in rws {
                    let bad_orig =
                        !rw.original_text.is_empty() && rw.original_text.trim().is_empty();
                    let bad_rew =
                        !rw.rewritten_text.is_empty() && rw.rewritten_text.trim().is_empty();
                    if !bad_orig && !bad_rew {
                        spokesman_pairs.push((rw.seq, rw.target_entry_id));
                    }
                }
            }
        }

        if seg_idx + 1 == seg_count
            && pin.snapshot_end_off > pin.sealed_len
            && let Some(PdxSection::FoldCheckpoint(PdxFoldCheckpoint::Session(cp))) =
                load_pdx_section(&src, env.codec, env.objs, SectionTag::FoldCheckpoint).await?
        {
            last_checkpoint = Some(cp);
        }
    }

    // 7. Batched & deduplicated `.pjl` block reads for `sealed_timing_seqs` (`seq_bounds = Some((seq, seq))`,
    //    `off_bounds = Some((off, off + 1))` — NEVER `start_off = 0`!).
    if !sealed_timing_seqs.is_empty() {
        let mut footer_cache: HashMap<String, PjlFooter> = HashMap::new();
        for chunk in sealed_timing_seqs.chunks(64) {
            let targets: Vec<(u32, Option<(u64, u64)>)> = chunk
                .iter()
                .map(|&(t_seq, t_off)| (t_seq, Some((t_off, t_off.saturating_add(1)))))
                .collect();
            let mut fetched = Box::pin(read_pinned_lines_batched(
                &pin,
                env.meta,
                env.objs,
                env.codec,
                env.clock,
                &targets,
                &mut footer_cache,
                &mut permit,
                4 * 1024 * 1024,
            ))
            .await?;
            for &(t_seq, t_off) in chunk {
                let line_bytes_opt = if let Some(b) = fetched.remove(&t_seq) {
                    Some(b)
                } else {
                    read_pinned_single_line_owned(
                        &pin,
                        env.meta,
                        env.objs,
                        env.codec,
                        env.clock,
                        Some((t_seq, t_seq)),
                        Some((t_off, t_off.saturating_add(1))),
                        None,
                        Some(&mut permit),
                    )
                    .await
                    .map_err(map_mem_pool_err)?
                    .map(|(_, _, b)| b)
                };
                if let Some(line_bytes) = line_bytes_opt
                    && let Ok(s) = std::str::from_utf8(&line_bytes)
                {
                    let ex = extract_line(PdxStreamKind::Session, t_seq, t_off, s, env.cfg);
                    if let LineFactPayload::Session(SessionLineFact::Timing {
                        target_entry_id,
                        timing_json,
                        ..
                    }) = ex.facts.payload
                        && let Some(&mc_idx) = timing_by_entry.get(&target_entry_id)
                        && mc_idx != usize::MAX
                        && let Some(mc) = model_calls.get_mut(mc_idx)
                        && mc.seq < t_seq
                        && mc.timing.is_none()
                    {
                        mc.timing = Some(timing_json);
                    }
                }
            }
        }
    }

    // 8. Stream unsealed tail `[pin.sealed_len, pin.snapshot_end_off)` without `raw_by_seq`.
    if pin.snapshot_end_off > pin.sealed_len && !(turns_truncated && records_truncated) {
        let mut tail_reducer = SessionReducer::new_for_seal(last_checkpoint.as_ref(), 0);
        if last_checkpoint.is_none()
            && let Some((&last_idx, _)) = turns_map.iter().next_back()
            && let Some(stub) = turns_map.get(&last_idx)
        {
            tail_reducer.turn_state.open_turn = Some(PdxTurn {
                idx: stub.idx,
                start_seq: stub.start_seq,
                end_seq: stub.end_seq,
                user_text: stub.user_text.clone(),
                user_text_spill: stub.user_text_spill,
                at: stub.at,
                duration_ms: stub.duration_ms,
                model_calls: stub.model_calls,
                tool_calls: stub.tool_calls,
                tool_errors: stub.tool_errors,
                tokens: stub.tokens,
                recorded_cost: stub.cost,
                final_text: None,
                final_text_spill: None,
                start_custom_type: stub.start_custom_type.clone(),
            });
            tail_reducer.turn_state.turn_count = last_idx.saturating_add(1);
            tail_reducer.turn_state.open_turn_from_prev = false;
        }

        let tail_res = stream_pinned_lines(
            &pin,
            env.meta,
            env.objs,
            env.codec,
            env.clock,
            None,
            Some((pin.sealed_len, pin.snapshot_end_off)),
            None,
            Some(&mut permit),
            |line_seq, line_offset, line_bytes| {
                if turns_truncated && records_truncated {
                    return Err(CoreError::BadRequest(
                        TRACE_TRUNCATED_STOP_SENTINEL.into(),
                    ));
                }
                let s = String::from_utf8_lossy(line_bytes);
                let ex = extract_line(PdxStreamKind::Session, line_seq, line_offset, &s, env.cfg);

                if ex.facts.entry_type == "message"
                    && ex.facts.role.as_deref() == Some("assistant")
                    && let Some(ref eid) = ex.facts.entry_id
                {
                    assistant_entry_targets
                        .entry(eid.clone())
                        .and_modify(|v| *v = None)
                        .or_insert(Some(line_seq));
                }

                if let LineFactPayload::Session(SessionLineFact::Timing {
                    ref target_entry_id,
                    ref timing_json,
                    ..
                }) = ex.facts.payload
                    && let Some(&mc_idx) = timing_by_entry.get(target_entry_id)
                    && mc_idx != usize::MAX
                    && let Some(mc) = model_calls.get_mut(mc_idx)
                    && mc.seq < line_seq
                    && mc.timing.is_none()
                {
                    mc.timing = Some(timing_json.clone());
                }

                if let LineFactPayload::Session(SessionLineFact::SpokesmanRewrite {
                    ref target_entry_id,
                    ref original_text,
                    ref rewritten_text,
                    ..
                }) = ex.facts.payload
                {
                    let bad_orig = !original_text.is_empty() && original_text.trim().is_empty();
                    let bad_rew = !rewritten_text.is_empty() && rewritten_text.trim().is_empty();
                    if ex.facts.rehydrate_from_raw || (!bad_orig && !bad_rew) {
                        spokesman_pairs.push((line_seq, target_entry_id.clone()));
                    }
                }

                if !records_truncated {
                    for (idx, cid) in ex.facts.tool_call_ids.iter().enumerate() {
                        tool_positions.insert(cid.clone(), idx + 1);
                    }
                    if ex.facts.entry_type == "compaction" {
                        let tb = extract_tokens_before_streaming(&s);
                        if est_turns_bytes.saturating_add(est_records_bytes) >= MAX_TRACE_PAYLOAD_BYTES
                        {
                            records_truncated = true;
                        } else {
                            compactions.push(TraceCompactionStub {
                                seq: line_seq,
                                turn: tail_reducer.turn_state.cur_turn_idx(),
                                ts: ex.facts.ts,
                                tokens_before: tb,
                            });
                            est_records_bytes = est_records_bytes.saturating_add(96);
                        }
                    } else if ex.facts.entry_type == "branch_summary" {
                        if est_turns_bytes.saturating_add(est_records_bytes) >= MAX_TRACE_PAYLOAD_BYTES
                        {
                            records_truncated = true;
                        } else {
                            branch_summaries.push(TraceBranchSummaryStub {
                                seq: line_seq,
                                turn: tail_reducer.turn_state.cur_turn_idx(),
                                ts: ex.facts.ts,
                            });
                            est_records_bytes = est_records_bytes.saturating_add(80);
                        }
                    }
                }

                tail_reducer.push_fact(&ex.facts, None);

                for (tidx, pt) in std::mem::take(&mut tail_reducer.turns_map) {
                    if !turns_truncated || turns_map.contains_key(&tidx) {
                        let already = turns_map.contains_key(&tidx);
                        if !already && est_turns_bytes >= MAX_TRACE_PAYLOAD_BYTES {
                            turns_truncated = true;
                            records_truncated = true;
                        } else {
                            let user_text = if !redact {
                                cut_chars(&pt.user_text, PUBLIC_USER_TEXT_CHARS).to_owned()
                            } else {
                                pt.user_text
                            };
                            if !already {
                                est_turns_bytes = est_turns_bytes
                                    .saturating_add(220 + user_text.len().min(PUBLIC_USER_TEXT_CHARS * 4));
                            }
                            turns_map.insert(
                                tidx,
                                TraceTurnStub {
                                    idx: pt.idx,
                                    start_seq: pt.start_seq,
                                    end_seq: pt.end_seq,
                                    at: pt.at,
                                    duration_ms: pt.duration_ms,
                                    user_text,
                                    user_text_spill: pt.user_text_spill,
                                    was_truncated_in_decode: false,
                                    model_calls: pt.model_calls,
                                    tool_calls: pt.tool_calls,
                                    tool_errors: pt.tool_errors,
                                    tokens: pt.tokens,
                                    cost: pt.recorded_cost,
                                    start_custom_type: pt.start_custom_type,
                                },
                            );
                        }
                    }
                }

                let mut line_mc_seqs: HashSet<u32> = HashSet::new();
                for af in tail_reducer.owner_trace.assistant_facts.drain(..) {
                    if !records_truncated {
                        assistant_facts.insert(af.seq, af);
                    }
                }
                for ts in tail_reducer.owner_trace.tool_summaries.drain(..) {
                    if !records_truncated && !redact {
                        tool_summaries.insert(ts.call_id, ts.summary_160);
                    }
                }
                for mc in tail_reducer.model_calls.drain(..) {
                    line_mc_seqs.insert(mc.seq);
                    if let Some(tidx) = mc.turn {
                        let c = call_costs.get(&mc.seq).copied().unwrap_or(mc.recorded_cost);
                        *turn_costs.entry(tidx).or_default() += c;
                    }
                    if !records_truncated {
                        let item_est = 260
                            + mc.model.as_ref().map_or(0, String::len)
                            + mc.error_message.as_ref().map_or(0, String::len).min(4096);
                        if est_turns_bytes.saturating_add(est_records_bytes).saturating_add(item_est)
                            >= MAX_TRACE_PAYLOAD_BYTES
                        {
                            records_truncated = true;
                        } else {
                            let mc_idx = model_calls.len();
                            if let Some(ref eid) = mc.entry_id {
                                timing_by_entry
                                    .entry(eid.clone())
                                    .and_modify(|i| *i = usize::MAX)
                                    .or_insert(mc_idx);
                            }
                            model_calls.push(mc);
                            est_records_bytes = est_records_bytes.saturating_add(item_est);
                        }
                    }
                }
                for ue in tail_reducer.usage_events.drain(..) {
                    if line_mc_seqs.contains(&ue.seq) {
                        continue;
                    }
                    if let Some(tidx) = tail_reducer.turn_state.cur_turn_idx() {
                        *turn_costs.entry(tidx).or_default() += ue.recorded_cost;
                    }
                }
                for cid in tail_reducer.tool_call_order.drain(..) {
                    let Some(mut tc) = tail_reducer.tool_calls_map.remove(&cid) else {
                        continue;
                    };
                    if records_truncated {
                        continue;
                    }
                    if !redact
                        && !tool_summaries.contains_key(&tc.call_id)
                        && let Some(args) = tc.arguments.as_deref()
                    {
                        let sum = tool_summary_from_json(tc.name.as_deref().unwrap_or(""), args);
                        tool_summaries.insert(tc.call_id.clone(), sum);
                    }
                    tc.arguments = None;
                    if let Some(&idx) = tool_calls_map.get(&tc.call_id) {
                        merge_trace_tool_call(&mut tool_calls[idx], tc);
                    } else {
                        let item_est = 220 + tc.call_id.len() + tc.name.as_ref().map_or(0, String::len);
                        if est_turns_bytes.saturating_add(est_records_bytes).saturating_add(item_est)
                            >= MAX_TRACE_PAYLOAD_BYTES
                        {
                            records_truncated = true;
                        } else {
                            let idx = tool_calls.len();
                            tool_calls_map.insert(tc.call_id.clone(), idx);
                            tool_calls.push(tc);
                            est_records_bytes = est_records_bytes.saturating_add(item_est);
                        }
                    }
                }
                tail_reducer.tool_calls_map.clear();
                tail_reducer.entries.clear();
                tail_reducer.spokesman_rewrites.clear();
                tail_reducer.owner_trace.compaction_tokens.clear();
                Ok(())
            },
        )
        .await;
        match tail_res {
            Ok(()) => {}
            Err(CoreError::BadRequest(ref m)) if m == TRACE_TRUNCATED_STOP_SENTINEL => {}
            Err(e) => return Err(map_mem_pool_err(e)),
        }

        if let Some(open_pt) = tail_reducer.turn_state.open_turn.take()
            && (!turns_truncated || turns_map.contains_key(&open_pt.idx))
        {
            let user_text = if !redact {
                cut_chars(&open_pt.user_text, PUBLIC_USER_TEXT_CHARS).to_owned()
            } else {
                open_pt.user_text
            };
            turns_map.insert(
                open_pt.idx,
                TraceTurnStub {
                    idx: open_pt.idx,
                    start_seq: open_pt.start_seq,
                    end_seq: open_pt.end_seq,
                    at: open_pt.at,
                    duration_ms: open_pt.duration_ms,
                    user_text,
                    user_text_spill: open_pt.user_text_spill,
                    was_truncated_in_decode: false,
                    model_calls: open_pt.model_calls,
                    tool_calls: open_pt.tool_calls,
                    tool_errors: open_pt.tool_errors,
                    tokens: open_pt.tokens,
                    cost: open_pt.recorded_cost,
                    start_custom_type: open_pt.start_custom_type,
                },
            );
        }
    }

    let mut spokesman_by_target_seq: HashMap<u32, i64> = HashMap::new();
    for (rw_seq, target_eid) in spokesman_pairs {
        if let Some(Some(target_seq)) = assistant_entry_targets.get(&target_eid) {
            spokesman_by_target_seq.insert(*target_seq, i64::from(rw_seq));
        }
    }

    let turns: Vec<TraceTurnStub> = turns_map
        .into_values()
        .map(|mut t| {
            t.cost = turn_costs.get(&t.idx).copied().unwrap_or(t.cost);
            t
        })
        .collect();

    Ok(TraceAssembly {
        pin,
        permit,
        turns,
        model_calls,
        tool_calls,
        compactions,
        branch_summaries,
        tool_positions,
        assistant_facts,
        tool_summaries,
        spokesman_by_target_seq,
        call_costs,
        truncated: records_truncated || turns_truncated,
    })
}

/// Merges a partial `PdxToolCall` (from a subsequent sealed segment or incremental unsealed tail
/// line) into an existing trace slot, recomputing `duration_ms` once both `started_at` and
/// `ended_at` are known so unsealed-tail and sealed-`.pdx` traces match byte-for-byte.
fn merge_trace_tool_call(slot: &mut PdxToolCall, tc: PdxToolCall) {
    if slot.name.is_none() {
        slot.name = tc.name;
    }
    if slot.turn.is_none() {
        slot.turn = tc.turn;
    }
    if slot.call_seq.is_none() {
        slot.call_seq = tc.call_seq;
    }
    if slot.started_at.is_none() {
        slot.started_at = tc.started_at;
    }
    if tc.result_seq.is_some() {
        slot.result_seq = tc.result_seq;
    }
    if tc.is_error.is_some() {
        slot.is_error = tc.is_error;
    }
    if tc.ended_at.is_some() {
        slot.ended_at = tc.ended_at;
    }
    if let Some(d) = tc.duration_ms {
        slot.duration_ms = Some(d);
    } else if let (Some(ended), Some(started)) = (slot.ended_at, slot.started_at) {
        slot.duration_ms = Some(ended - started);
    }
    if tc.output_size.is_some() {
        slot.output_size = tc.output_size;
    }
}

/// Zero-allocation helper to extract full text from a `message.content` (or top-level `content`)
/// raw JSON slice (string `"..."` or array `[{"type":"text","text":"..."}]` joined by `"\n"`),
/// streaming decoded chunks (`<= 64 KiB`) into `on_chunk`.
pub(super) fn stream_content_text_chunks(
    content_raw: &str,
    mut on_chunk: impl FnMut(&str) -> Result<(), CoreError>,
) -> Result<(), CoreError> {
    let trimmed = content_raw.trim();
    if trimmed.starts_with('"') && trimmed.len() >= 2 && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut p = 0usize;
        let mut buf = String::with_capacity(inner.len().min(64 * 1024));
        while p < inner.len() {
            buf.clear();
            pika_core::redact::json::decode_json_string_chunk(inner.as_bytes(), &mut p, &mut buf, 64 * 1024);
            if !buf.is_empty() {
                on_chunk(&buf)?;
            }
        }
        return Ok(());
    }
    if !trimmed.starts_with('[') {
        return Ok(());
    }
    let mut emitted_any = false;
    let mut first_err: Option<CoreError> = None;
    let _ = for_each_array_elem(trimmed, |item| {
        if first_err.is_some() {
            return;
        }
        let mut kind: Option<&str> = None;
        let mut text_raw: Option<&str> = None;
        if !for_each_obj_field(item, |k, v| match k {
            "type" => kind = Some(v),
            "text" => text_raw = Some(v),
            _ => {}
        }) {
            return;
        }
        let is_text = kind
            .and_then(|k| raw_str_prefix_str(k, 32).map(|(s, _)| s))
            .as_deref()
            == Some("text");
        if !is_text {
            return;
        }
        let Some(tr) = text_raw.map(str::trim) else {
            return;
        };
        if !(tr.starts_with('"') && tr.len() >= 2 && tr.ends_with('"')) {
            return;
        }
        let inner = &tr[1..tr.len() - 1];
        if inner.is_empty() {
            return;
        }
        if emitted_any && let Err(e) = on_chunk("\n") {
            first_err = Some(e);
            return;
        }
        let mut p = 0usize;
        let mut buf = String::with_capacity(inner.len().min(64 * 1024));
        while p < inner.len() {
            buf.clear();
            pika_core::redact::json::decode_json_string_chunk(inner.as_bytes(), &mut p, &mut buf, 64 * 1024);
            if !buf.is_empty() {
                emitted_any = true;
                if let Err(e) = on_chunk(&buf) {
                    first_err = Some(e);
                    return;
                }
            }
        }
    });
    if let Some(e) = first_err {
        return Err(e);
    }
    Ok(())
}
