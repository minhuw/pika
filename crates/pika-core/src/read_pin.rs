use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};
use std::future::Future;

use anyhow::anyhow;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::arena::{ARENA_CUSTOM_TYPE, ARENA_READY_CUSTOM_TYPE};
use crate::catalog::{self, SegmentRow};
use crate::fold::{
    CONTEXT_SNAPSHOT_CUSTOM_TYPE, MEMORY_CUSTOM_TYPE, PrivateTool, ROOM_MEMORY_CUSTOM_TYPE,
    SUMMARY_CHARS, TITLE_CHARS, USER_TEXT_CHARS, is_arena_tool, is_memory_tool, is_private_tool,
    nested_memory, nested_private_tool,
};
use crate::mem_cap::MemPermit;
use crate::pjl::{PjlFooter, PjlLine, fetch_pjl_footer, read_pjl_range};
use crate::redact::PikaScope;
use crate::traits::{Clock, MaybeSend, MaybeSync, Meta, MetaRead, MetaReadExt, Objects, ZstdCodec};
use crate::util::{cut_chars, parse_json_lenient, serde_b64};
use crate::{CoreError, CoreResult, EngineConfig, sql_params};

pub const OMITTED_RESULT: &str = "[memory tool result omitted]";
pub const OMITTED_SECTION: &str = "[memory omitted]";
pub const OMITTED_ARENA_RESULT: &str = "[foreman-arena tool result omitted]";
pub const OMITTED_ARENA_SECTION: &str = "[foreman-arena omitted]";
pub const MAX_STRING_CHARS: usize = 65_536;
pub const PUBLIC_USER_TEXT_CHARS: usize = 200;
pub const PUBLIC_SUMMARY_CHARS: usize = SUMMARY_CHARS;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReadScope {
    Owner,
    Public,
    Agent,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedTailChunk {
    pub start_off: u64,
    pub end_off: u64,
    #[serde(default)]
    pub start_seq: u32,
    pub staged_object: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPin {
    pub sid: u32,
    pub stream_id: i64,
    pub stream_key: String,
    pub scope: ReadScope,
    pub pin_deadline_ms: i64,
    pub sealed_len: u64,
    pub sealed_seq: u32,
    pub snapshot_end_off: u64,
    pub segments: Vec<SegmentRow>,
    #[serde(default, with = "serde_b64::opt_vec")]
    pub inline_tail: Option<Vec<u8>>,
    pub tail_chunks: Vec<PinnedTailChunk>,
    pub memory_calls: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub arena_calls: BTreeSet<String>,
}

/// Incremental span-coverage tracker for verifying contiguous `[start, end)` coverage across
/// paginated `read-pin-page` responses (`RFC-009` §6.1 `4A.2` #3).
#[derive(Clone, Debug)]
pub struct SpanCoverage {
    covered: u64,
    end: u64,
    ok: bool,
}

impl SpanCoverage {
    pub fn new(start: u64, end: u64) -> Self {
        Self {
            covered: start,
            end,
            ok: true,
        }
    }

    pub fn push(&mut self, s_i64: i64, e_i64: i64) -> bool {
        if !self.ok || self.covered >= self.end {
            return self.ok;
        }
        let (Ok(s), Ok(e)) = (u64::try_from(s_i64), u64::try_from(e_i64)) else {
            self.ok = false;
            return false;
        };
        if e <= self.covered {
            return true;
        }
        if s > self.covered {
            self.ok = false;
            return false;
        }
        self.covered = self.covered.max(e);
        true
    }

    pub fn is_complete(&self) -> bool {
        self.ok && self.covered >= self.end
    }
}

pub fn spans_cover_range(spans: impl IntoIterator<Item = (i64, i64)>, start: u64, end: u64) -> bool {
    if end <= start {
        return true;
    }
    let mut tracker = SpanCoverage::new(start, end);
    for (s_i64, e_i64) in spans {
        if !tracker.push(s_i64, e_i64) {
            return false;
        }
        if tracker.is_complete() {
            return true;
        }
    }
    tracker.is_complete()
}

pub fn segments_cover_range(segs: &[SegmentRow], start: u64, end: u64) -> bool {
    spans_cover_range(segs.iter().map(|s| (s.start_off, s.end_off)), start, end)
}

pub(crate) fn check_pin_deadline(clock: &dyn Clock, pin_deadline_ms: i64) -> CoreResult<()> {
    if clock.now_ms() > pin_deadline_ms {
        return Err(CoreError::ServiceUnavailable(
            "read pin expired past deadline".to_owned(),
        ));
    }
    Ok(())
}

/// Pass 1 (`MetaRead` snapshot): checks tombstones & public visibility, acquires `ReadPin`
/// (`pin_deadline_ms = now_ms + cfg.pin_ttl_ms`), captures segments + `< 512 KiB` inline tail
/// or staged chunk keys + `memory_calls`.
pub fn acquire_read_pin(
    r: &dyn MetaRead,
    cfg: &EngineConfig,
    stream_key: &str,
    scope: ReadScope,
    now_ms: i64,
) -> CoreResult<ReadPin> {
    if catalog::is_stream_deleted(r, stream_key)? {
        return Err(CoreError::NotFound(format!(
            "stream {stream_key} was deleted"
        )));
    }
    let Some(sr) = catalog::get_stream_by_key(r, stream_key)? else {
        return Err(CoreError::NotFound(format!(
            "stream {stream_key} not found"
        )));
    };
    let sid = u32::try_from(sr.id)
        .map_err(|_| CoreError::Internal(anyhow!("stream id {} exceeds u32", sr.id)))?;

    if scope != ReadScope::Owner && sr.kind == "session" {
        let row = r.query_opt(
            "SELECT id, project_key FROM sessions WHERE sid = ?1",
            sql_params![sr.id],
        )?;
        let visible = match row {
            Some(row) => {
                let ext_id = row.get_str(0)?;
                let pkey = row.get_opt_str(1)?;
                if catalog::is_session_hidden(r, ext_id)? {
                    false
                } else if scope == ReadScope::Public {
                    let published = catalog::get_published_projects(r)?;
                    catalog::is_session_published(&published, pkey)
                } else {
                    true
                }
            }
            None => false,
        };
        if !visible {
            return Err(CoreError::NotFound(format!(
                "stream {stream_key} is not visible in {scope:?} scope"
            )));
        }
    }

    let sealed_len = u64::try_from(sr.sealed_len)?;
    let sealed_seq = u32::try_from(sr.sealed_seq)?;
    let snapshot_end_off = u64::try_from(sr.length)?;

    let segments = if sealed_len > 0 {
        catalog::list_segments_covering(r, sr.id, 0, sr.sealed_len, None)?
    } else {
        Vec::new()
    };

    // Project ONLY metadata + `length(inline_bytes)` + `length(line_index) / 20` on `tail_chunks`
    // so `acquire_read_pin` never loads multi-MiB inline BLOBs into SQLite/PikaDO RAM when the
    // unsealed tail exceeds `cfg.max_inline_tail_bytes` or contains staged chunks (`RFC-009` 4A.2).
    struct TailChunkMetaProj {
        start_off: i64,
        end_off: i64,
        staged_object: Option<String>,
        inline_len: Option<usize>,
        line_count: u32,
    }
    let tail_meta = if snapshot_end_off > sealed_len {
        let rows = r.query_map(
            "SELECT start_off, end_off, staged_object, length(inline_bytes), length(line_index) / 20
             FROM tail_chunks
             WHERE stream_id = ?1 AND end_off > ?2 AND start_off < ?3
             ORDER BY chunk_seq ASC",
            sql_params!(sr.id, sr.sealed_len, sr.length),
            |row| {
                let inline_len = row
                    .get_opt_i64(3)?
                    .map(|n| usize::try_from(n).unwrap_or(usize::MAX));
                let line_count = u32::try_from(row.get_i64(4)?.max(0)).unwrap_or(0);
                Ok(TailChunkMetaProj {
                    start_off: row.get_i64(0)?,
                    end_off: row.get_i64(1)?,
                    staged_object: row.get_opt_str(2)?.map(str::to_owned),
                    inline_len,
                    line_count,
                })
            },
        )?;
        if !spans_cover_range(
            rows.iter().map(|tc| (tc.start_off, tc.end_off)),
            sealed_len,
            snapshot_end_off,
        ) {
            return Err(CoreError::ServiceUnavailable(format!(
                "stream {stream_key} tail_chunks do not cover [{sealed_len}, {snapshot_end_off})"
            )));
        }
        rows
    } else {
        Vec::new()
    };

    let all_inline = !tail_meta.is_empty()
        && tail_meta
            .iter()
            .all(|tc| tc.staged_object.is_none() && tc.inline_len.is_some());
    let total_inline_bytes: usize = tail_meta
        .iter()
        .filter_map(|tc| tc.inline_len)
        .fold(0usize, usize::saturating_add);

    let expected_tail_len = snapshot_end_off.saturating_sub(sealed_len);
    let inline_tail = if snapshot_end_off > sealed_len
        && all_inline
        && total_inline_bytes < cfg.max_inline_tail_bytes
        && u64::try_from(total_inline_bytes).ok() == Some(expected_tail_len)
    {
        let mut buf = Vec::with_capacity(total_inline_bytes);
        let blobs = r.query_map(
            "SELECT inline_bytes
             FROM tail_chunks
             WHERE stream_id = ?1 AND end_off > ?2 AND start_off < ?3
             ORDER BY chunk_seq ASC",
            sql_params!(sr.id, sr.sealed_len, sr.length),
            |row| Ok(row.get_opt_blob(0)?.map(<[u8]>::to_vec)),
        )?;
        for bytes in blobs.into_iter().flatten() {
            buf.extend_from_slice(&bytes);
        }
        Some(buf)
    } else {
        None
    };

    let mut cur_seq = sealed_seq;
    let tail_chunks = tail_meta
        .into_iter()
        .map(|tc| {
            let chunk_start_seq = cur_seq;
            cur_seq = cur_seq.saturating_add(tc.line_count);
            Ok(PinnedTailChunk {
                start_off: u64::try_from(tc.start_off)?,
                end_off: u64::try_from(tc.end_off)?,
                start_seq: chunk_start_seq,
                staged_object: tc.staged_object,
            })
        })
        .collect::<CoreResult<Vec<_>>>()?;

    let (memory_calls, arena_calls) = if sr.kind == "session" {
        (
            catalog::list_memory_call_ids(r, sr.id)?,
            catalog::list_arena_call_ids(r, sr.id)?,
        )
    } else {
        (BTreeSet::new(), BTreeSet::new())
    };

    Ok(ReadPin {
        sid,
        stream_id: sr.id,
        stream_key: sr.key,
        scope,
        pin_deadline_ms: now_ms + cfg.pin_ttl_ms,
        sealed_len,
        sealed_seq,
        snapshot_end_off,
        segments,
        inline_tail,
        tail_chunks,
        memory_calls,
        arena_calls,
    })
}

fn parse_inline_tail_lines(
    bytes: &[u8],
    tail_base_off: u64,
    tail_base_seq: u32,
    req_start: u64,
    req_end: u64,
) -> CoreResult<Vec<PjlLine>> {
    let mut out = Vec::new();
    crate::pjl_cursor::stream_inline_tail_lines(
        bytes,
        tail_base_off,
        tail_base_seq,
        None,
        Some((req_start, req_end)),
        &mut |seq, offset, line_bytes| {
            out.push(PjlLine {
                seq,
                offset,
                bytes: line_bytes.to_vec(),
            });
            Ok(())
        },
    )?;
    Ok(out)
}

pub enum InlineChunkSnap {
    Inline { bytes: Vec<u8>, prior_lines: u32 },
    Deleted,
    MissingStream,
    Sealed(Vec<SegmentRow>),
}

/// O(1)-RAM SQLite snapshot of a single unsealed inline tail chunk (`RFC-009` §6.1 `4A.2` #3):
/// loads ONLY `inline_bytes` for the exact `(stream_id, start_off, end_off)` row and computes
/// `prior_lines` via `COALESCE(SUM(length(line_index) / 20), 0)` without reading any other BLOBs.
/// Falls through cleanly to `InlineChunkSnap::Sealed(segs)` when concurrently sealed or staged.
pub fn snapshot_inline_chunk_meta(
    r: &dyn MetaRead,
    stream_id: i64,
    stream_key: &str,
    chunk_start_off: u64,
    chunk_end_off: u64,
    c_start: u64,
    c_end: u64,
) -> CoreResult<InlineChunkSnap> {
    if catalog::is_stream_deleted(r, stream_key)? {
        return Ok(InlineChunkSnap::Deleted);
    }
    let chunk_start_i64 = i64::try_from(chunk_start_off)?;
    let chunk_end_i64 = i64::try_from(chunk_end_off)?;
    let inline_opt: Option<Vec<u8>> = r.query_opt_map(
        "SELECT inline_bytes
         FROM tail_chunks
         WHERE stream_id = ?1 AND start_off = ?2 AND end_off = ?3 AND inline_bytes IS NOT NULL
         LIMIT 1",
        sql_params!(stream_id, chunk_start_i64, chunk_end_i64),
        |row| Ok(row.get_blob(0)?.to_vec()),
    )?;
    if let Some(bytes) = inline_opt {
        let Some(sr) = catalog::get_stream_by_id(r, stream_id)? else {
            return Ok(InlineChunkSnap::MissingStream);
        };
        let earlier_lines = r
            .query_scalar::<i64>(
                "SELECT COALESCE(SUM(length(line_index) / 20), 0)
                 FROM tail_chunks
                 WHERE stream_id = ?1 AND start_off >= ?2 AND start_off < ?3",
                sql_params!(stream_id, sr.sealed_len, chunk_start_i64),
            )?
            .unwrap_or(0);
        let prior_lines = u32::try_from(sr.sealed_seq)
            .unwrap_or(0)
            .saturating_add(u32::try_from(earlier_lines.max(0)).unwrap_or(0));
        Ok(InlineChunkSnap::Inline { bytes, prior_lines })
    } else {
        let segs = catalog::list_segments_covering(
            r,
            stream_id,
            i64::try_from(c_start)?,
            i64::try_from(c_end)?,
            None,
        )?;
        Ok(InlineChunkSnap::Sealed(segs))
    }
}

/// Async read-side metadata seam required while streaming a [`ReadPin`] over `Objects`
/// (`RFC-009` §6.1 `4A.2` #3). Implemented automatically for every [`Meta`] (native) and for
/// split-RPC `EdgeReadPinMeta` on Cloudflare Workers.
pub trait ReadPinMeta: MaybeSend + MaybeSync {
    fn is_stream_deleted(
        &self,
        stream_key: &str,
    ) -> impl Future<Output = CoreResult<bool>> + MaybeSend;
    fn load_sealed_fallback(
        &self,
        pin: &ReadPin,
        c_start: u64,
        c_end: u64,
    ) -> impl Future<Output = CoreResult<Vec<SegmentRow>>> + MaybeSend;
    fn snapshot_inline_chunk(
        &self,
        pin: &ReadPin,
        chunk: &PinnedTailChunk,
        c_start: u64,
        c_end: u64,
    ) -> impl Future<Output = CoreResult<InlineChunkSnap>> + MaybeSend;
}

impl<M: Meta> ReadPinMeta for M {
    async fn is_stream_deleted(&self, stream_key: &str) -> CoreResult<bool> {
        Ok(self.read(|r| catalog::is_stream_deleted(r, stream_key))?)
    }

    async fn load_sealed_fallback(
        &self,
        pin: &ReadPin,
        c_start: u64,
        c_end: u64,
    ) -> CoreResult<Vec<SegmentRow>> {
        self.read(|r| {
            if catalog::is_stream_deleted(r, &pin.stream_key)? {
                return Ok(Err(CoreError::NotFound(format!(
                    "stream {} deleted",
                    pin.stream_key
                ))));
            }
            let segs = catalog::list_segments_covering(
                r,
                pin.stream_id,
                i64::try_from(c_start)?,
                i64::try_from(c_end)?,
                None,
            )?;
            Ok(Ok(segs))
        })?
    }

    async fn snapshot_inline_chunk(
        &self,
        pin: &ReadPin,
        chunk: &PinnedTailChunk,
        c_start: u64,
        c_end: u64,
    ) -> CoreResult<InlineChunkSnap> {
        self.read(|r| {
            Ok(snapshot_inline_chunk_meta(
                r,
                pin.stream_id,
                &pin.stream_key,
                chunk.start_off,
                chunk.end_off,
                c_start,
                c_end,
            ))
        })?
    }
}

pub(crate) async fn map_object_miss(
    meta: &impl ReadPinMeta,
    stream_key: &str,
    msg: String,
) -> CoreError {
    match meta.is_stream_deleted(stream_key).await {
        Ok(true) => CoreError::NotFound(format!("stream {stream_key} deleted")),
        Ok(false) => CoreError::ServiceUnavailable(format!("object missing: {msg}")),
        Err(e) => e,
    }
}

pub(crate) async fn load_segment_footer<'a>(
    meta: &impl ReadPinMeta,
    objs: &impl Objects,
    stream_key: &str,
    seg_object: &str,
    footers: Option<&'a HashMap<String, PjlFooter>>,
) -> CoreResult<Cow<'a, PjlFooter>> {
    if let Some(cached) = footers.and_then(|f| f.get(seg_object)) {
        return Ok(Cow::Borrowed(cached));
    }
    let res: CoreResult<PjlFooter> = async {
        let size = objs.head_size(seg_object).await?;
        Ok(fetch_pjl_footer(objs, seg_object, size).await?)
    }
    .await;
    match res {
        Ok(f) => Ok(Cow::Owned(f)),
        Err(CoreError::NotFound(m)) => Err(map_object_miss(meta, stream_key, m).await),
        Err(e) => Err(e),
    }
}

pub(crate) async fn load_sealed_fallback(
    meta: &impl ReadPinMeta,
    pin: &ReadPin,
    c_start: u64,
    c_end: u64,
) -> CoreResult<Vec<SegmentRow>> {
    meta.load_sealed_fallback(pin, c_start, c_end).await
}

pub(crate) async fn snapshot_inline_chunk(
    meta: &impl ReadPinMeta,
    pin: &ReadPin,
    chunk: &PinnedTailChunk,
    c_start: u64,
    c_end: u64,
) -> CoreResult<InlineChunkSnap> {
    meta.snapshot_inline_chunk(pin, chunk, c_start, c_end).await
}

#[allow(clippy::too_many_arguments)]
async fn read_from_segments(
    meta: &impl ReadPinMeta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    pin_deadline_ms: i64,
    stream_key: &str,
    segments: &[SegmentRow],
    req_start: u64,
    req_end: u64,
    footers: Option<&HashMap<String, PjlFooter>>,
    mut permit: Option<&mut MemPermit>,
) -> CoreResult<Vec<PjlLine>> {
    if !segments_cover_range(segments, req_start, req_end) {
        return Err(map_object_miss(
            meta,
            stream_key,
            format!("sealed segments do not cover [{req_start}, {req_end})"),
        )
        .await);
    }
    let mut out = Vec::new();
    for seg in segments {
        let seg_start = u64::try_from(seg.start_off)?;
        let seg_end = u64::try_from(seg.end_off)?;
        if seg_end <= req_start || seg_start >= req_end {
            continue;
        }
        check_pin_deadline(clock, pin_deadline_ms)?;
        let footer = load_segment_footer(meta, objs, stream_key, &seg.object, footers).await?;
        let lines = match read_pjl_range(
            codec,
            objs,
            &seg.object,
            &footer,
            req_start,
            req_end,
            permit.as_deref_mut(),
        )
        .await
        .map_err(CoreError::from)
        {
            Ok(l) => l,
            Err(CoreError::NotFound(m)) => {
                return Err(map_object_miss(meta, stream_key, m).await);
            }
            Err(e) => return Err(e),
        };
        out.extend(lines);
    }
    Ok(out)
}

/// Pass 2 (`Objects` + concurrent-seal fallback): reads `[req_start_off, req_end_off)` clamped
/// to `[0, pin.snapshot_end_off)`.
/// - Enforces `clock.now_ms() <= pin.pin_deadline_ms` (`503`).
/// - Falls back to newly sealed `.pjl` segments if `tail_chunks` were concurrently sealed.
/// - Maps any object `NotFound` via `deleted_streams`: `404` if tombstoned, else `503` (never truncated).
#[allow(clippy::too_many_arguments)]
pub async fn read_pinned_lines(
    pin: &ReadPin,
    meta: &impl ReadPinMeta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    req_start_off: u64,
    req_end_off: u64,
    permit: Option<&mut MemPermit>,
) -> CoreResult<Vec<PjlLine>> {
    read_pinned_lines_with_footers(
        pin,
        meta,
        objs,
        codec,
        clock,
        req_start_off,
        req_end_off,
        None,
        permit,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn read_pinned_lines_with_footers(
    pin: &ReadPin,
    meta: &impl ReadPinMeta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    req_start_off: u64,
    req_end_off: u64,
    footers: Option<&HashMap<String, PjlFooter>>,
    mut permit: Option<&mut MemPermit>,
) -> CoreResult<Vec<PjlLine>> {
    check_pin_deadline(clock, pin.pin_deadline_ms)?;

    let req_end = req_end_off.min(pin.snapshot_end_off);
    if req_end <= req_start_off {
        return Ok(Vec::new());
    }

    let mut out = Vec::new();

    // 1. Sealed prefix [req_start_off, req_end.min(pin.sealed_len)).
    let sealed_req_end = req_end.min(pin.sealed_len);
    if sealed_req_end > req_start_off {
        let sealed_lines = read_from_segments(
            meta,
            objs,
            codec,
            clock,
            pin.pin_deadline_ms,
            &pin.stream_key,
            &pin.segments,
            req_start_off,
            sealed_req_end,
            footers,
            permit.as_deref_mut(),
        )
        .await?;
        out.extend(sealed_lines);
    }

    // 2. Unsealed tail [req_start_off.max(pin.sealed_len), req_end).
    let tail_req_start = req_start_off.max(pin.sealed_len);
    if req_end <= tail_req_start {
        return Ok(out);
    }

    if let Some(inline) = &pin.inline_tail {
        let tail_lines = parse_inline_tail_lines(
            inline,
            pin.sealed_len,
            pin.sealed_seq,
            tail_req_start,
            req_end,
        )?;
        out.extend(tail_lines);
        return Ok(out);
    }

    for chunk in &pin.tail_chunks {
        if chunk.end_off <= tail_req_start || chunk.start_off >= req_end {
            continue;
        }
        check_pin_deadline(clock, pin.pin_deadline_ms)?;
        let c_start = tail_req_start.max(chunk.start_off);
        let c_end = req_end.min(chunk.end_off);

        let sealed_fallback = if let Some(stg_key) = &chunk.staged_object {
            let staged_res: CoreResult<Vec<PjlLine>> = async {
                let size = objs.head_size(stg_key).await?;
                let footer = fetch_pjl_footer(objs, stg_key, size).await?;
                Ok(read_pjl_range(
                    codec,
                    objs,
                    stg_key,
                    &footer,
                    c_start,
                    c_end,
                    permit.as_deref_mut(),
                )
                .await?)
            }
            .await;

            match staged_res {
                Ok(lines) => {
                    out.extend(lines);
                    None
                }
                Err(CoreError::NotFound(_)) => Some((
                    load_sealed_fallback(meta, pin, c_start, c_end).await?,
                    format!("staged object {stg_key}"),
                )),
                Err(e) => return Err(e),
            }
        } else {
            // Inline chunk when total tail >= 512 KiB: fetch chunk + prior_lines (or sealed
            // fallback segments) in a single MetaRead snapshot so concurrent `seal_stream`
            // cannot skew `sealed_seq` relative to `tail_chunks`.
            match snapshot_inline_chunk(meta, pin, chunk, c_start, c_end).await? {
                InlineChunkSnap::Inline { bytes, prior_lines } => {
                    out.extend(parse_inline_tail_lines(
                        &bytes,
                        chunk.start_off,
                        prior_lines,
                        c_start,
                        c_end,
                    )?);
                    None
                }
                InlineChunkSnap::Deleted => {
                    return Err(CoreError::NotFound(format!(
                        "stream {} deleted",
                        pin.stream_key
                    )));
                }
                InlineChunkSnap::MissingStream => {
                    return Err(CoreError::ServiceUnavailable(format!(
                        "stream {} missing while reading inline tail chunk",
                        pin.stream_key
                    )));
                }
                InlineChunkSnap::Sealed(segs) => Some((
                    segs,
                    format!("inline tail chunk [{}, {})", chunk.start_off, chunk.end_off),
                )),
            }
        };

        if let Some((segs, what)) = sealed_fallback {
            if segs.is_empty() || !segments_cover_range(&segs, c_start, c_end) {
                return Err(CoreError::ServiceUnavailable(format!(
                    "sealed fallback coverage gap: {what} missing and sealed segments do not cover [{c_start}, {c_end})"
                )));
            }
            out.extend(
                read_from_segments(
                    meta,
                    objs,
                    codec,
                    clock,
                    pin.pin_deadline_ms,
                    &pin.stream_key,
                    &segs,
                    c_start,
                    c_end,
                    footers,
                    permit.as_deref_mut(),
                )
                .await?,
            );
        }
    }

    Ok(out)
}

// ============================================================================
// Namespace Memory Omission, Image Rewrite, & Redaction Helpers
// ============================================================================

fn omitted_marker(kind: PrivateTool) -> Value {
    json!({ "omitted": kind.omitted_label() })
}

fn omitted_result_text(kind: PrivateTool) -> &'static str {
    match kind {
        PrivateTool::Memory => OMITTED_RESULT,
        PrivateTool::Arena => OMITTED_ARENA_RESULT,
    }
}

fn omitted_section_text(kind: PrivateTool) -> &'static str {
    match kind {
        PrivateTool::Memory => OMITTED_SECTION,
        PrivateTool::Arena => OMITTED_ARENA_SECTION,
    }
}

fn omitted_call(call: &Value, keep: &[&str], kind: PrivateTool) -> Value {
    let mut map = Map::new();
    for &key in keep {
        if let Some(value) = call.get(key) {
            map.insert(key.into(), value.clone());
        }
    }
    map.insert("arguments".into(), omitted_marker(kind));
    Value::Object(map)
}

fn omit_section(message: &mut Map<String, Value>) {
    let Some(sections) = message.get_mut("sections").and_then(Value::as_object_mut) else {
        return;
    };
    let Some(section) = sections.get_mut("memory").filter(|s| !s.is_null()) else {
        return;
    };
    let Value::String(text) = std::mem::replace(section, omitted_marker(PrivateTool::Memory))
    else {
        return;
    };
    if text.is_empty() {
        return;
    }
    let mut strings = Vec::new();
    match message.get_mut("content") {
        Some(Value::String(content)) => strings.push(content),
        Some(Value::Array(blocks)) => {
            strings.extend(blocks.iter_mut().filter_map(|block| {
                match block.get_mut("text") {
                    Some(Value::String(t)) => Some(t),
                    _ => None,
                }
            }));
        }
        _ => {}
    }
    for content in strings.into_iter().filter(|c| c.contains(&text)) {
        *content = content.replace(&text, OMITTED_SECTION);
    }
}

fn is_call_id_in(calls: &BTreeSet<String>, id: &str) -> bool {
    crate::redact::memory_calls_contains_id(calls, id)
}

fn classify_tool_name(name: &str, include_arena: bool) -> Option<PrivateTool> {
    if is_memory_tool(name) {
        Some(PrivateTool::Memory)
    } else if include_arena && is_arena_tool(name) {
        Some(PrivateTool::Arena)
    } else {
        None
    }
}

fn classify_call_id(
    id: &str,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
) -> Option<PrivateTool> {
    if is_call_id_in(memory_calls, id) {
        Some(PrivateTool::Memory)
    } else if arena_calls.is_some_and(|ac| is_call_id_in(ac, id)) {
        Some(PrivateTool::Arena)
    } else {
        None
    }
}

fn classify_call_obj(
    call: &Value,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
) -> Option<PrivateTool> {
    let by_name = call
        .get("name")
        .and_then(Value::as_str)
        .and_then(|n| classify_tool_name(n, arena_calls.is_some()));
    let by_id = call
        .get("id")
        .and_then(Value::as_str)
        .and_then(|id| classify_call_id(id, memory_calls, arena_calls));
    PrivateTool::merge(by_name, by_id)
}

fn omit_nested_calls(
    nc: &mut Value,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
) {
    for call in nc
        .get_mut("calls")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        if let Some(kind) = classify_call_obj(call, memory_calls, arena_calls) {
            *call = omitted_call(call, &["id", "name", "status", "durationMs"], kind);
        }
    }
}

fn nested_private_with_calls(
    message: &Value,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
) -> Option<PrivateTool> {
    let mut kind = if arena_calls.is_some() {
        nested_private_tool(message)
    } else if nested_memory(message) {
        Some(PrivateTool::Memory)
    } else {
        None
    };
    for nc in [
        message.get("details").and_then(|d| d.get("nestedCalls")),
        message.get("nestedCalls"),
    ]
    .into_iter()
    .flatten()
    {
        for call in nc
            .get("calls")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            kind = PrivateTool::merge(kind, classify_call_obj(call, memory_calls, arena_calls));
        }
    }
    kind
}

fn omit_payloads(
    line: &mut Value,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
) {
    let Some(entry) = line.as_object_mut() else {
        *line = omitted_marker(PrivateTool::Memory);
        return;
    };
    let include_arena = arena_calls.is_some();
    let custom_type = entry.get("customType").and_then(Value::as_str);
    let custom_private = match custom_type {
        Some(MEMORY_CUSTOM_TYPE) => Some(PrivateTool::Memory),
        Some(ARENA_CUSTOM_TYPE) if include_arena => Some(PrivateTool::Arena),
        _ => None,
    };
    let context_snapshot = custom_type == Some(CONTEXT_SNAPSHOT_CUSTOM_TYPE);
    let custom_message_private = match custom_type {
        Some(ROOM_MEMORY_CUSTOM_TYPE) => Some(PrivateTool::Memory),
        Some(ARENA_READY_CUSTOM_TYPE) if include_arena => Some(PrivateTool::Arena),
        _ => None,
    };
    match entry.get("type").and_then(Value::as_str) {
        Some("custom") if custom_private.is_some() => {
            let kind = custom_private.unwrap();
            entry.insert("data".into(), omitted_marker(kind));
        }
        Some("custom") if context_snapshot => {
            if let Some(data) = entry.get_mut("data").and_then(Value::as_object_mut) {
                omit_section(data);
            }
        }
        Some("custom_message") if custom_message_private.is_some() => {
            let kind = custom_message_private.unwrap();
            entry.insert("content".into(), omitted_section_text(kind).into());
            entry.insert("details".into(), omitted_marker(kind));
        }
        Some("compaction") => {
            if let Some(system) = entry.get_mut("systemMessage").and_then(Value::as_object_mut) {
                omit_section(system);
            }
        }
        Some("message") => {
            let Some(message) = entry.get_mut("message") else {
                return;
            };
            let nested = nested_private_with_calls(message, memory_calls, arena_calls);
            let Some(message) = message.as_object_mut() else {
                return;
            };
            let own = message
                .get("toolName")
                .and_then(Value::as_str)
                .and_then(|n| classify_tool_name(n, include_arena));
            let by_call_id = message
                .get("toolCallId")
                .and_then(Value::as_str)
                .and_then(|id| classify_call_id(id, memory_calls, arena_calls));
            let result_kind = PrivateTool::merge(PrivateTool::merge(own, by_call_id), nested);
            match message.get("role").and_then(Value::as_str) {
                Some("system") => omit_section(message),
                Some("assistant") => {
                    for block in message
                        .get_mut("content")
                        .and_then(Value::as_array_mut)
                        .into_iter()
                        .flatten()
                    {
                        if block["type"] == "toolCall"
                            && let Some(kind) = classify_call_obj(block, memory_calls, arena_calls)
                        {
                            *block = omitted_call(block, &["type", "id", "name"], kind);
                        }
                    }
                }
                Some("toolResult") if result_kind.is_some() => {
                    let kind = result_kind.unwrap();
                    message.insert(
                        "content".into(),
                        json!([{ "type": "text", "text": omitted_result_text(kind) }]),
                    );
                    if let Some(details) = message.get_mut("details") {
                        if let Some((mut nc, had_other)) = details.as_object_mut().and_then(|d| {
                            let had_other = d.keys().any(|k| k != "nestedCalls");
                            d.remove("nestedCalls").map(|nc| (nc, had_other))
                        }) {
                            omit_nested_calls(&mut nc, memory_calls, arena_calls);
                            let mut new_details = serde_json::Map::new();
                            if had_other {
                                new_details.insert("omitted".into(), json!(kind.omitted_label()));
                            }
                            new_details.insert("nestedCalls".into(), nc);
                            *details = Value::Object(new_details);
                        } else {
                            *details = omitted_marker(kind);
                        }
                    }
                    if let Some(nc) = message.get_mut("nestedCalls") {
                        omit_nested_calls(nc, memory_calls, arena_calls);
                    }
                }
                _ => {}
            }
        }
        _ => {}
    }
}

/// Exact parity with [`crate::redact::PikaOmitMemoryHook::new`] (`RFC-010` §4.3.3 item 5):
/// omits agent memory payloads only (used for Owner `?omit_memory=1`). Non-object values fail
/// closed to `{"omitted":"memory"}` so unparseable lines never leak raw memory content.
pub fn omit_memory(line: &mut Value, memory_calls: &BTreeSet<String>) {
    omit_payloads(line, memory_calls, None);
}

/// Exact parity with [`crate::redact::PikaOmitMemoryHook::with_arena`]: omits BOTH agent memory
/// and private Foreman Arena payloads for Public and Agent reads.
pub fn omit_private(
    line: &mut Value,
    memory_calls: &BTreeSet<String>,
    arena_calls: &BTreeSet<String>,
) {
    omit_payloads(line, memory_calls, Some(arena_calls));
}

pub fn for_each_image(
    v: &mut Value,
    next: &mut usize,
    f: &mut impl FnMut(usize, &mut Map<String, Value>),
) {
    match v {
        Value::Object(obj) => {
            if obj.get("type").and_then(Value::as_str) == Some("image")
                && obj.get("data").is_some_and(Value::is_string)
            {
                f(*next, obj);
                *next += 1;
                return;
            }
            obj.values_mut()
                .for_each(|value| for_each_image(value, next, f));
        }
        Value::Array(items) => items
            .iter_mut()
            .for_each(|item| for_each_image(item, next, f)),
        _ => {}
    }
}

pub fn oversized_strings(v: &Value) -> bool {
    match v {
        Value::String(s) => {
            s.len() > MAX_STRING_CHARS && s.chars().nth(MAX_STRING_CHARS).is_some()
        }
        Value::Array(items) => items.iter().any(oversized_strings),
        Value::Object(obj) => obj.values().any(oversized_strings),
        _ => false,
    }
}

pub fn truncate_strings(v: &mut Value) -> bool {
    match v {
        Value::String(s) if s.len() > MAX_STRING_CHARS => {
            match s.char_indices().nth(MAX_STRING_CHARS) {
                Some((end, _)) => {
                    s.truncate(end);
                    true
                }
                None => false,
            }
        }
        Value::Array(items) => items
            .iter_mut()
            .fold(false, |cut, item| truncate_strings(item) | cut),
        Value::Object(obj) => obj
            .values_mut()
            .fold(false, |cut, value| truncate_strings(value) | cut),
        _ => false,
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ScrubbedEntry {
    pub seq: u32,
    pub offset: u64,
    pub raw: Value,
    pub request_id: Option<String>,
    pub truncated: bool,
}

/// Formats and redacts a batch of entries for `Owner`, `Public`, or `Agent` scope:
/// runs `omit_private` first, rewrites images (`"data": ""` + optional `"src"`), checks pre-scrub
/// `oversized_strings` (`truncated`), strips `request_id`, runs one `redact::Scope` across all
/// entries, and truncates strings to `65_536` chars.
pub fn redact_entries_batch(
    entries: &[(u32, u64, &[u8], Option<&str>)],
    scope_kind: ReadScope,
    memory_calls: &BTreeSet<String>,
    image_url_prefix: Option<&str>,
) -> CoreResult<Vec<ScrubbedEntry>> {
    redact_entries_batch_private(
        entries,
        scope_kind,
        memory_calls,
        &BTreeSet::new(),
        image_url_prefix,
    )
}

/// Same as [`redact_entries_batch`], also accepting per-session nested `arena_calls`.
pub fn redact_entries_batch_private(
    entries: &[(u32, u64, &[u8], Option<&str>)],
    scope_kind: ReadScope,
    memory_calls: &BTreeSet<String>,
    arena_calls: &BTreeSet<String>,
    image_url_prefix: Option<&str>,
) -> CoreResult<Vec<ScrubbedEntry>> {
    let redact = scope_kind != ReadScope::Owner;
    let mut items = Vec::with_capacity(entries.len());

    for &(seq, offset, line_bytes, req_id) in entries {
        let text = std::str::from_utf8(line_bytes)
            .map_err(|e| CoreError::BadRequest(format!("invalid utf8 entry line: {e}")))?;
        let mut raw = parse_json_lenient(text).unwrap_or_else(|_| Value::String(text.to_owned()));
        if redact {
            omit_private(&mut raw, memory_calls, arena_calls);
        }
        for_each_image(&mut raw, &mut 0, &mut |index, image| {
            image.insert("data".into(), Value::String(String::new()));
            if let Some(prefix) = image_url_prefix {
                image.insert(
                    "src".into(),
                    Value::String(format!("{prefix}/{seq}/image/{index}")),
                );
            }
        });
        let truncated = if redact {
            oversized_strings(&raw)
        } else {
            truncate_strings(&mut raw)
        };
        items.push(ScrubbedEntry {
            seq,
            offset,
            raw,
            request_id: if redact {
                None
            } else {
                req_id.map(str::to_owned)
            },
            truncated,
        });
    }

    if redact {
        let mut scope = PikaScope::new();
        for item in &mut items {
            scope.content(&mut item.raw);
        }
        // Page-scoped: an overflowing page fails closed (`503 scope_limit_exceeded`), never
        // emitting partially scrubbed entries.
        scope.finish()?;
        for item in &mut items {
            truncate_strings(&mut item.raw);
        }
    }

    Ok(items)
}

/// Redacts one raw JSONL line using the unified zero-DOM streaming scanner (`RFC-007` §3.2.2).
///
/// Line-scoped and fail-closed (`RFC-009` §3.3): a discovery overflow
/// ([`CoreError::ScopeLimitExceeded`]) or scrub failure propagates instead of collapsing to `""`.
pub fn redact_raw_line(line: &str, memory_calls: &BTreeSet<String>) -> CoreResult<String> {
    redact_raw_line_private(line, memory_calls, &BTreeSet::new())
}

/// Same as [`redact_raw_line`], also omitting nested `arena_calls`.
pub fn redact_raw_line_private(
    line: &str,
    memory_calls: &BTreeSet<String>,
    arena_calls: &BTreeSet<String>,
) -> CoreResult<String> {
    let mut scope = PikaScope::new();
    scope.discover(line)?;
    scope.scrub_line_private(line, memory_calls, arena_calls)
}

/// Streaming single-line redaction writing directly into `out` (`<= 4 MiB` flat RAM even on
/// `32 MiB` JSONL lines, `RFC-007` §3.2.2).
pub fn redact_raw_line_streaming<W: std::io::Write>(
    line: &str,
    memory_calls: &BTreeSet<String>,
    out: &mut W,
) -> CoreResult<()> {
    redact_raw_line_streaming_private(line, memory_calls, &BTreeSet::new(), out)
}

/// Same as [`redact_raw_line_streaming`], also omitting nested `arena_calls`.
pub fn redact_raw_line_streaming_private<W: std::io::Write>(
    line: &str,
    memory_calls: &BTreeSet<String>,
    arena_calls: &BTreeSet<String>,
    out: &mut W,
) -> CoreResult<()> {
    let mut scope = PikaScope::new();
    scope.discover(line)?;
    scope.scrub_line_streaming_private(line, memory_calls, arena_calls, out)
}

/// Two-pass streaming redaction over an entire [`ReadPin`] (`RFC-007` §3.2.1):
/// - Pass 1 streams single `.pjl` frames through [`Scope::discover`] (failing closed with
///   [`CoreError::ScopeLimitExceeded`] if learned secrets exceed `2 MiB`).
/// - Pass 2 streams single `.pjl` frames through [`Scope::scrub_line_streaming`] into `on_line_out`.
#[allow(clippy::too_many_arguments)]
pub async fn stream_two_pass_redacted_session<W, F>(
    pin: &ReadPin,
    meta: &impl ReadPinMeta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    seq_bounds: Option<(u32, u32)>,
    footers: Option<&HashMap<String, PjlFooter>>,
    mut permit: Option<&mut MemPermit>,
    out: &mut W,
    mut on_line_done: F,
) -> CoreResult<usize>
where
    W: std::io::Write,
    F: FnMut(u32, &mut W) -> CoreResult<()>,
{
    let mut scope = PikaScope::new();
    // Pass 1: discover cross-session credentials frame-by-frame.
    crate::pjl_cursor::stream_pinned_lines(
        pin,
        meta,
        objs,
        codec,
        clock,
        seq_bounds,
        None,
        footers,
        permit.as_deref_mut(),
        |_seq, _off, bytes| {
            let line = std::str::from_utf8(bytes)
                .map_err(|e| CoreError::BadRequest(format!("invalid utf8 line: {e}")))?;
            scope.discover(line)
        },
    )
    .await?;

    // Pass 2: stream-redact each line frame-by-frame using the learned scope.
    let mut emitted = 0usize;
    crate::pjl_cursor::stream_pinned_lines(
        pin,
        meta,
        objs,
        codec,
        clock,
        seq_bounds,
        None,
        footers,
        permit,
        |seq, _off, bytes| {
            let line = std::str::from_utf8(bytes)
                .map_err(|e| CoreError::BadRequest(format!("invalid utf8 line: {e}")))?;
            scope.scrub_line_streaming_private(line, &pin.memory_calls, &pin.arena_calls, out)?;
            on_line_done(seq, out)?;
            emitted += 1;
            Ok(())
        },
    )
    .await?;
    Ok(emitted)
}

#[derive(Clone, Debug, PartialEq)]
pub struct PublicTraceTurn {
    pub user_text: String,
    pub custom_type: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum PublicTraceRecord {
    Llm {
        text: Option<String>,
        error: Option<String>,
    },
    Tool {
        name: Option<String>,
        call_id: String,
        summary: String,
    },
    Other,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PublicTraceChild {
    pub description: Option<String>,
    pub title: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PublicTrace {
    pub turns: Vec<PublicTraceTurn>,
    pub records: Vec<PublicTraceRecord>,
    pub children: Vec<PublicTraceChild>,
}

use crate::util::one_line as one_line_trace;

fn cut_to_trace(s: &mut String, max: usize) {
    let len = cut_chars(s, max).len();
    s.truncate(len);
}

/// Scrubs a public/agent `PublicTrace` in one `redact::Scope` (clearing private tool summaries),
/// then runs `finish_public` (`one_line`, `200`-char `user_text`, and `160`-char summaries).
///
/// Session-scoped and fail-closed (`RFC-009` §3.3): returns [`CoreError::ScopeLimitExceeded`]
/// without touching any string when the learned secret set overflows.
pub fn redact_and_finish_public_trace(
    trace: &mut PublicTrace,
    memory_calls: &BTreeSet<String>,
) -> CoreResult<()> {
    redact_and_finish_public_trace_private(trace, memory_calls, &BTreeSet::new())
}

/// Same as [`redact_and_finish_public_trace`], also clearing summaries for nested `arena_calls`.
pub fn redact_and_finish_public_trace_private(
    trace: &mut PublicTrace,
    memory_calls: &BTreeSet<String>,
    arena_calls: &BTreeSet<String>,
) -> CoreResult<()> {
    let mut scope = PikaScope::new();
    for t in &mut trace.turns {
        scope.cut_text(&mut t.user_text, USER_TEXT_CHARS);
    }
    for rec in &mut trace.records {
        match rec {
            PublicTraceRecord::Llm { text, error } => {
                if let Some(t) = text {
                    scope.text(t);
                }
                if let Some(e) = error {
                    scope.text(e);
                }
            }
            PublicTraceRecord::Tool {
                name,
                call_id,
                summary,
            } => {
                let is_private = name.as_deref().is_some_and(is_private_tool)
                    || is_call_id_in(memory_calls, call_id)
                    || is_call_id_in(arena_calls, call_id);
                if is_private {
                    summary.clear();
                } else if !summary.is_empty() {
                    scope.text(summary);
                }
            }
            PublicTraceRecord::Other => {}
        }
    }
    for child in &mut trace.children {
        if let Some(d) = &mut child.description {
            scope.cut_text(d, 2048);
        }
        scope.cut_text(&mut child.title, TITLE_CHARS);
    }
    scope.finish()?;

    // finish_public
    for rec in &mut trace.records {
        match rec {
            PublicTraceRecord::Llm {
                text: Some(text), ..
            } => {
                *text = one_line_trace(text);
                cut_to_trace(text, PUBLIC_SUMMARY_CHARS);
            }
            PublicTraceRecord::Tool { summary, .. } => {
                cut_to_trace(summary, PUBLIC_SUMMARY_CHARS);
            }
            _ => {}
        }
    }
    for t in &mut trace.turns {
        cut_to_trace(&mut t.user_text, PUBLIC_USER_TEXT_CHARS);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

    use super::*;
    use crate::catalog::{TailChunkRow, init_schema};
    use crate::pjl::{LineIndexEntry, encode_line_index, encode_pjl};
    use crate::traits::test_support::{FixedClock, MemoryObjects, RealZstd, RusqliteMeta};

    struct SteppingClock {
        now: AtomicI64,
        step_after_first_call: i64,
        calls: AtomicUsize,
    }

    impl Clock for SteppingClock {
        fn now_ms(&self) -> i64 {
            let c = self.calls.fetch_add(1, Ordering::SeqCst);
            let now = self.now.load(Ordering::SeqCst);
            if c >= 2 { now + self.step_after_first_call } else { now }
        }
    }

    #[tokio::test]
    async fn read_pinned_lines_rejects_partial_sealed_fallback_instead_of_truncating() {
        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = MemoryObjects::default();
        let codec = RealZstd;
        let clock = FixedClock(10_000);

        let l0 = br#"{"type":"session","id":"s1"}"#;
        let l1 = br#"{"type":"message","id":"m1"}"#;
        let len0 = (l0.len() + 1) as u64;
        let total = len0 + (l1.len() + 1) as u64;

        let stg_key = "u/default/staging/01STG";
        let stg_bytes = encode_pjl(&codec, 0, 0, &[l0.as_slice(), l1.as_slice()]).unwrap();
        objs.put(stg_key, stg_bytes).await.unwrap();

        let partial_seg_key = "u/default/s/00000001/j/0000000000000000-01PART.pjl";
        let partial_seg_bytes = encode_pjl(&codec, 0, 0, &[l0.as_slice()]).unwrap();
        objs.put(partial_seg_key, partial_seg_bytes).await.unwrap();

        let line_idx = encode_line_index(&[
            LineIndexEntry::from_line(l0).unwrap(),
            LineIndexEntry::from_line(l1).unwrap(),
        ])
        .unwrap();

        let sid = meta
            .tx(|tx| {
                let sr = catalog::insert_stream(tx, "session:s1", "session", "mac", None)?;
                catalog::update_stream_head(tx, sr.id, total as i64, 2, None, total as i64)?;
                catalog::insert_tail_chunk(
                    tx,
                    &TailChunkRow {
                        stream_id: sr.id,
                        chunk_seq: 0,
                        start_off: 0,
                        end_off: total as i64,
                        inline_bytes: None,
                        staged_object: Some(stg_key.into()),
                        staged_bytes: 0,
                        line_index: line_idx,
                        facts: Vec::new(),
                    },
                )?;
                Ok(sr.id)
            })
            .unwrap();

        let pin = meta
            .read(|r| Ok(acquire_read_pin(r, &cfg, "session:s1", ReadScope::Owner, clock.now_ms())?))
            .unwrap();

        // Remove staged object and insert a segment covering ONLY [0, len0) (not [len0, total)).
        objs.delete_batch(&[stg_key.to_owned()]).await.unwrap();
        meta.tx(|tx| {
            catalog::insert_segment(
                tx,
                &SegmentRow {
                    stream_id: sid,
                    start_off: 0,
                    end_off: len0 as i64,
                    start_seq: 0,
                    end_seq: 1,
                    object: partial_seg_key.into(),
                    sidecar: "u/default/s/00000001/d/0000000000000000-01PART.pdx".into(),
                    pjl_bytes: 0,
                    pdx_bytes: 0,
                },
            )
        })
        .unwrap();

        let err = read_pinned_lines(&pin, &meta, &objs, &codec, &clock, 0, total, None)
            .await
            .unwrap_err();
        assert_eq!(err.http_status(), 503, "partial fallback must return 503, got {err:?}");
    }

    #[tokio::test]
    async fn read_pinned_lines_enforces_deadline_mid_read_across_chunks() {
        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = MemoryObjects::default();
        let codec = RealZstd;

        let l0 = br#"{"type":"session","id":"s2"}"#;
        let l1 = br#"{"type":"message","id":"m2"}"#;
        let len0 = (l0.len() + 1) as u64;
        let total = len0 + (l1.len() + 1) as u64;

        objs.put(
            "u/default/staging/c0",
            encode_pjl(&codec, 0, 0, &[l0.as_slice()]).unwrap(),
        )
        .await
        .unwrap();
        objs.put(
            "u/default/staging/c1",
            encode_pjl(&codec, len0, 1, &[l1.as_slice()]).unwrap(),
        )
        .await
        .unwrap();

        meta.tx(|tx| {
            let sr = catalog::insert_stream(tx, "session:s2", "session", "mac", None)?;
            catalog::update_stream_head(tx, sr.id, total as i64, 2, None, total as i64)?;
            catalog::insert_tail_chunk(
                tx,
                &TailChunkRow {
                    stream_id: sr.id,
                    chunk_seq: 0,
                    start_off: 0,
                    end_off: len0 as i64,
                    inline_bytes: None,
                    staged_object: Some("u/default/staging/c0".into()),
                    staged_bytes: 0,
                    line_index: encode_line_index(&[LineIndexEntry::from_line(l0).unwrap()])?,
                    facts: Vec::new(),
                },
            )?;
            catalog::insert_tail_chunk(
                tx,
                &TailChunkRow {
                    stream_id: sr.id,
                    chunk_seq: 1,
                    start_off: len0 as i64,
                    end_off: total as i64,
                    inline_bytes: None,
                    staged_object: Some("u/default/staging/c1".into()),
                    staged_bytes: 0,
                    line_index: encode_line_index(&[LineIndexEntry::from_line(l1).unwrap()])?,
                    facts: Vec::new(),
                },
            )?;
            Ok(())
        })
        .unwrap();

        let pin = meta
            .read(|r| Ok(acquire_read_pin(r, &cfg, "session:s2", ReadScope::Owner, 1_000)?))
            .unwrap();

        // Clock is within deadline at entry & chunk 0, then jumps past pin_deadline_ms before chunk 1.
        let clock = SteppingClock {
            now: AtomicI64::new(1_000),
            step_after_first_call: cfg.pin_ttl_ms + 1,
            calls: AtomicUsize::new(0),
        };
        let err = read_pinned_lines(&pin, &meta, &objs, &codec, &clock, 0, total, None)
            .await
            .unwrap_err();
        assert_eq!(err.http_status(), 503);
    }

    #[test]
    fn acquire_read_pin_rejects_missing_tail_chunks_instead_of_empty_inline() {
        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        meta.tx(|tx| {
            let sr = catalog::insert_stream(tx, "session:s-gap", "session", "mac", None)?;
            catalog::update_stream_head(tx, sr.id, 100, 1, None, 100)?;
            Ok(())
        })
        .unwrap();

        let err = meta
            .read(|r| Ok(acquire_read_pin(r, &cfg, "session:s-gap", ReadScope::Owner, 1_000)))
            .unwrap()
            .unwrap_err();
        assert_eq!(err.http_status(), 503);
    }
}
