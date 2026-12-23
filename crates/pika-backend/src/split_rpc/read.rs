//! ReadPin, SessionReadPlan, paginated `read-pin-page`, `read-tail-chunk`, `read-sealed-fallback`,
//! `stream-deleted` split RPCs and EdgeWorker streaming session NDJSON reads (`RFC-009` §6.1 `4A.2` #3).

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use anyhow::anyhow;
use pika_core::catalog::{self, SETTING_CATALOG_REV, SegmentRow, get_blob_setting, get_u64_setting};
use pika_core::gc;
use pika_core::mem_cap::{MemOpClass, MemPermit};
use pika_core::pjl::{PjlDecodedFrame, PjlFooter, fetch_pjl_footer};
use pika_core::pjl_cursor::{PjlFrameCursor, stream_pinned_lines};
use pika_core::read_pin::{
    InlineChunkSnap, PinnedTailChunk, ReadPin, ReadPinMeta, ReadScope, SpanCoverage,
    segments_cover_range, snapshot_inline_chunk_meta, spans_cover_range,
};
use pika_core::redact::{JsonScrubCursor, OwnedPikaOmitMemoryHook, PikaScope};
use pika_core::sql_params;
use pika_core::traits::{
    Clock, Meta, MetaRead, MetaReadExt, Objects, QueryTag, SqlReadTagExt, SqlVal, ZstdCodec,
};
use pika_core::util::base64url_encode;
use pika_core::{CoreError, CoreResult, EngineConfig};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::platform::IsolateCaps;
use crate::read::{
    HerderStep, ReadError, RunSummary, TraceChildSnapshot, TracePlanSnapshot, herder_step_from_row,
    is_row_visible_in_scope, is_session_hidden_tx, load_device_names_tx,
    load_published_projects_tx, load_session_summary_for_updates, map_read_core_error,
    run_summary_from_row,
};

use super::common::{decode_b64_bytes, downcast_core_err, json_serialized_len};
use super::{
    DO_MAX_PLAN_RPC_BYTES, DO_MAX_PRICED_PLAN_RPC_BYTES, DO_MAX_SQL_LIMIT,
    DO_MAX_TAIL_CHUNK_RPC_BYTES,
};

/// Continuation cursors for paginated `ReadPin` / `SessionReadPlan` / `POST /__internal/read-pin-page`
/// (`RFC-009` §6.1 `4A.2` #3).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPinCursors {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_seg_after_off: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_tail_after_off: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_tail_start_seq: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_mem_after_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mem_from_start: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_arena_after_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub arena_from_start: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_priced_after_idx: Option<i64>,
    /// `(is_null, started_at, id, scanned_rows)` preserving raw DB sort order & pre-visibility `LIMIT 500`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_child_cursor: Option<(bool, Option<i64>, String, usize)>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub children_from_start: bool,
}

impl ReadPinCursors {
    pub fn has_more(&self) -> bool {
        self.next_seg_after_off.is_some()
            || self.next_tail_after_off.is_some()
            || self.next_mem_after_id.is_some()
            || self.mem_from_start
            || self.next_arena_after_id.is_some()
            || self.arena_from_start
            || self.next_priced_after_idx.is_some()
            || self.next_child_cursor.is_some()
            || self.children_from_start
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPinRpcReq {
    pub stream_key: String,
    pub scope: ReadScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub req_start_seq: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub req_end_seq: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPinRpcResp {
    pub pin: ReadPin,
    pub device_name: Option<String>,
    #[serde(default)]
    pub snapshot_end_seq: u32,
    #[serde(default)]
    pub cursors: ReadPinCursors,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionReadPlanReq {
    pub session_id: String,
    pub scope: ReadScope,
    #[serde(default)]
    pub include_updates_summary: bool,
    #[serde(default)]
    pub include_priced_chunks: bool,
    #[serde(default)]
    pub include_children: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub req_start_seq: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub req_end_seq: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_seq: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatesSummaryDto {
    pub last_seq: i64,
    pub last_at: Option<String>,
    pub summary: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionReadPlanResp {
    pub pin: ReadPin,
    pub priced_chunks_b64: Vec<(i64, String)>,
    pub started_at: Option<i64>,
    pub last_at: Option<i64>,
    pub entry_count: i64,
    pub last_at_raw: i64,
    pub children: Vec<TraceChildSnapshot>,
    pub catalog_rev: u64,
    pub derived_gen_hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updates_summary: Option<UpdatesSummaryDto>,
    #[serde(default)]
    pub snapshot_end_seq: u32,
    #[serde(default)]
    pub initial_price_gen: i64,
    #[serde(default)]
    pub cursors: ReadPinCursors,
}

impl SessionReadPlanResp {
    pub fn into_trace_plan(self) -> CoreResult<TracePlanSnapshot> {
        let mut priced_chunks = Vec::with_capacity(self.priced_chunks_b64.len());
        for (idx, b64) in self.priced_chunks_b64 {
            let bytes = decode_b64_bytes(&b64, "invalid priced_chunk b64")?;
            priced_chunks.push((idx, bytes));
        }
        Ok(TracePlanSnapshot {
            pin: self.pin,
            priced_chunks,
            started_at: self.started_at,
            last_at: self.last_at,
            entry_count: self.entry_count,
            last_at_raw: self.last_at_raw,
            children: self.children,
            catalog_rev: self.catalog_rev,
            derived_gen_hex: self.derived_gen_hex,
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPinPageReq {
    pub stream_id: i64,
    pub stream_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub scope: ReadScope,
    pub initial_sealed_len: u64,
    pub snapshot_end_off: u64,
    pub snapshot_end_seq: u32,
    #[serde(default)]
    pub include_priced_chunks: bool,
    #[serde(default)]
    pub initial_price_gen: i64,
    #[serde(default)]
    pub include_children: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub req_start_seq: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub req_end_seq: Option<u32>,
    pub cursors: ReadPinCursors,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPinPageResp {
    pub segments: Vec<SegmentRow>,
    pub tail_chunks: Vec<PinnedTailChunk>,
    pub memory_calls: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub arena_calls: Vec<String>,
    pub priced_chunks_b64: Vec<(i64, String)>,
    pub children: Vec<TraceChildSnapshot>,
    pub cursors: ReadPinCursors,
}

#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug)]
pub enum ReadPinPageOutcome {
    Page(ReadPinPageResp),
    PinStale,
}

struct PageCollectionInput<'a> {
    stream_id: i64,
    stream_kind: &'a str,
    session_id: Option<&'a str>,
    scope: ReadScope,
    initial_sealed_len: u64,
    snapshot_end_off: u64,
    snapshot_end_seq: u32,
    include_priced_chunks: bool,
    include_children: bool,
    req_start_seq: Option<u32>,
    req_end_seq: Option<u32>,
    max_inline_tail_bytes: usize,
    is_page_one: bool,
    has_updates_summary: bool,
    budget_bytes: usize,
    base_bytes: usize,
}

struct PageCollectionOutput {
    segments: Vec<SegmentRow>,
    tail_chunks: Vec<PinnedTailChunk>,
    inline_tail: Option<Vec<u8>>,
    memory_calls: Vec<String>,
    arena_calls: Vec<String>,
    priced_chunks_b64: Vec<(i64, String)>,
    children: Vec<TraceChildSnapshot>,
    cursors: ReadPinCursors,
}

fn fill_read_pin_collections(
    rt: &dyn MetaRead,
    inp: &PageCollectionInput<'_>,
    in_cursors: &ReadPinCursors,
) -> CoreResult<PageCollectionOutput> {
    let mut used = inp.base_bytes;
    let mut emitted_any = false;
    let mut out_cursors = ReadPinCursors::default();

    let mut out_segments: Vec<SegmentRow> = Vec::new();
    let mut out_tail_chunks: Vec<PinnedTailChunk> = Vec::new();
    let mut out_inline_tail: Option<Vec<u8>> = None;
    let mut out_mem_calls: Vec<String> = Vec::new();
    let mut out_arena_calls: Vec<String> = Vec::new();
    let mut out_priced: Vec<(i64, String)> = Vec::new();
    let mut out_children: Vec<TraceChildSnapshot> = Vec::new();

    let mut budget_exhausted = false;

    // 1. Sealed segments (`end_off <= initial_sealed_len`, optionally filtered by `[req_start_seq, req_end_seq]`)
    let seg_start_cursor: Option<u64> = if inp.is_page_one {
        (inp.initial_sealed_len > 0).then_some(0)
    } else {
        in_cursors.next_seg_after_off
    };
    if let Some(after_off) = seg_start_cursor {
        let after_i64 = i64::try_from(after_off)?;
        let sealed_i64 = i64::try_from(inp.initial_sealed_len)?;
        let rows = catalog::list_segments_pinned_page(
            rt,
            inp.stream_id,
            after_i64,
            sealed_i64,
            inp.req_start_seq,
            inp.req_end_seq,
            DO_MAX_SQL_LIMIT,
        )?;
        let fetched_len = rows.len();
        let mut last_end_off: Option<u64> = None;
        for seg in rows {
            let seg_len = json_serialized_len(&seg) + 1;
            let can_force = !inp.has_updates_summary && !emitted_any && out_segments.is_empty();
            if used.saturating_add(seg_len) > inp.budget_bytes && !can_force {
                out_cursors.next_seg_after_off = Some(u64::try_from(seg.start_off)?);
                budget_exhausted = true;
                break;
            }
            used = used.saturating_add(seg_len);
            last_end_off = Some(u64::try_from(seg.end_off)?);
            out_segments.push(seg);
            emitted_any = true;
        }
        if out_cursors.next_seg_after_off.is_none()
            && fetched_len == DO_MAX_SQL_LIMIT
            && let Some(end_off) = last_end_off
            && end_off < inp.initial_sealed_len
        {
            out_cursors.next_seg_after_off = Some(end_off);
            budget_exhausted = true;
        }
    }

    // 2. Unsealed tail chunks (zero BLOB loads: project `length(inline_bytes)` & `length(line_index) / 20`)
    let tail_cursor: Option<(u64, u32)> = if inp.is_page_one {
        (inp.snapshot_end_off > inp.initial_sealed_len)
            .then_some((inp.initial_sealed_len, in_cursors.next_tail_start_seq.unwrap_or(0)))
    } else {
        in_cursors
            .next_tail_after_off
            .map(|off| (off, in_cursors.next_tail_start_seq.unwrap_or(0)))
    };
    if let Some((after_off, start_seq_in)) = tail_cursor {
        if budget_exhausted {
            out_cursors.next_tail_after_off = Some(after_off);
            out_cursors.next_tail_start_seq = Some(start_seq_in);
        } else {
            struct TailProj {
                start_off: i64,
                end_off: i64,
                staged_object: Option<String>,
                inline_len: Option<usize>,
                line_count: u32,
            }
            let after_i64 = i64::try_from(after_off)?;
            let snap_i64 = i64::try_from(inp.snapshot_end_off)?;
            let sql_limit = i64::try_from(DO_MAX_SQL_LIMIT).unwrap_or(500);
            let rows = rt.query_map(
                "SELECT start_off, end_off, staged_object, length(inline_bytes), length(line_index) / 20
                 FROM tail_chunks
                 WHERE stream_id = ?1 AND start_off >= ?2 AND end_off <= ?3
                 ORDER BY chunk_seq ASC LIMIT ?4",
                sql_params!(inp.stream_id, after_i64, snap_i64, sql_limit),
                |row| {
                    let inline_len = row
                        .get_opt_i64(3)?
                        .map(|n| usize::try_from(n).unwrap_or(usize::MAX));
                    let line_count = u32::try_from(row.get_i64(4)?.max(0)).unwrap_or(0);
                    Ok(TailProj {
                        start_off: row.get_i64(0)?,
                        end_off: row.get_i64(1)?,
                        staged_object: row.get_opt_str(2)?.map(str::to_owned),
                        inline_len,
                        line_count,
                    })
                },
            )?;
            let fetched_len = rows.len();
            let mut cur_seq = start_seq_in;
            let mut all_inline = !rows.is_empty();
            let mut total_inline_bytes = 0usize;
            let mut last_end_off: Option<u64> = None;

            for tc in rows {
                let s_off = u64::try_from(tc.start_off)?;
                let e_off = u64::try_from(tc.end_off)?;
                let pinned = PinnedTailChunk {
                    start_off: s_off,
                    end_off: e_off,
                    start_seq: cur_seq,
                    staged_object: tc.staged_object,
                };
                let item_len = json_serialized_len(&pinned) + 1;
                let can_force =
                    !inp.has_updates_summary && !emitted_any && out_tail_chunks.is_empty();
                if used.saturating_add(item_len) > inp.budget_bytes && !can_force {
                    out_cursors.next_tail_after_off = Some(s_off);
                    out_cursors.next_tail_start_seq = Some(cur_seq);
                    budget_exhausted = true;
                    break;
                }
                if pinned.staged_object.is_some() || tc.inline_len.is_none() {
                    all_inline = false;
                } else if let Some(ilen) = tc.inline_len {
                    total_inline_bytes = total_inline_bytes.saturating_add(ilen);
                }
                used = used.saturating_add(item_len);
                cur_seq = cur_seq.saturating_add(tc.line_count);
                last_end_off = Some(e_off);
                out_tail_chunks.push(pinned);
                emitted_any = true;
            }
            if out_cursors.next_tail_after_off.is_none()
                && fetched_len == DO_MAX_SQL_LIMIT
                && let Some(end_off) = last_end_off
                && end_off < inp.snapshot_end_off
            {
                out_cursors.next_tail_after_off = Some(end_off);
                out_cursors.next_tail_start_seq = Some(cur_seq);
                budget_exhausted = true;
            }

            // On Page 1 when all tail_chunks completed without pagination: verify coverage immediately,
            // and inline small tails ONLY if they fit inside `max_inline_tail_bytes`, `DO_MAX_TAIL_CHUNK_RPC_BYTES`,
            // AND the remaining shared JSON budget.
            if inp.is_page_one && out_cursors.next_tail_after_off.is_none() {
                if !spans_cover_range(
                    out_tail_chunks
                        .iter()
                        .map(|tc| (tc.start_off as i64, tc.end_off as i64)),
                    inp.initial_sealed_len,
                    inp.snapshot_end_off,
                ) {
                    return Err(CoreError::ServiceUnavailable(format!(
                        "stream tail_chunks do not cover [{}, {})",
                        inp.initial_sealed_len, inp.snapshot_end_off
                    )));
                }
                let expected_tail_len = inp.snapshot_end_off.saturating_sub(inp.initial_sealed_len);
                let b64_est = total_inline_bytes.div_ceil(3).saturating_mul(4).saturating_add(32);
                if all_inline
                    && total_inline_bytes < inp.max_inline_tail_bytes
                    && total_inline_bytes <= DO_MAX_TAIL_CHUNK_RPC_BYTES
                    && u64::try_from(total_inline_bytes).ok() == Some(expected_tail_len)
                    && used.saturating_add(b64_est) <= inp.budget_bytes
                {
                    let mut buf = Vec::with_capacity(total_inline_bytes);
                    let blobs = rt.query_map(
                        "SELECT inline_bytes
                         FROM tail_chunks
                         WHERE stream_id = ?1 AND start_off >= ?2 AND end_off <= ?3
                         ORDER BY chunk_seq ASC",
                        sql_params!(inp.stream_id, after_i64, snap_i64),
                        |row| Ok(row.get_opt_blob(0)?.map(<[u8]>::to_vec)),
                    )?;
                    for b in blobs.into_iter().flatten() {
                        buf.extend_from_slice(&b);
                    }
                    used = used.saturating_add(b64_est);
                    out_inline_tail = Some(buf);
                }
            }
        }
    }

    // 3. Memory call IDs (`stream_tool_calls`, omitting `AND call_id > ?2` on Page 1 / `mem_from_start`
    //    so an empty-string `call_id` is never skipped!)
    let do_mem = if inp.is_page_one {
        inp.stream_kind == "session"
    } else {
        in_cursors.mem_from_start || in_cursors.next_mem_after_id.is_some()
    };
    if do_mem {
        if budget_exhausted {
            if inp.is_page_one || in_cursors.mem_from_start {
                out_cursors.mem_from_start = true;
            } else {
                out_cursors.next_mem_after_id = in_cursors.next_mem_after_id.clone();
            }
        } else {
            let snap_seq_i64 = i64::from(inp.snapshot_end_seq);
            let sql_limit = i64::try_from(DO_MAX_SQL_LIMIT).unwrap_or(500);
            let mut after_id: Option<String> = if inp.is_page_one || in_cursors.mem_from_start {
                None
            } else {
                in_cursors.next_mem_after_id.clone()
            };
            let rows: Vec<String> = match after_id.as_deref() {
                None => rt.query_col::<String>(
                    "SELECT call_id FROM stream_tool_calls
                     WHERE sid = ?1 AND is_memory = 1 AND (call_seq IS NULL OR call_seq < ?2)
                     ORDER BY call_id ASC LIMIT ?3",
                    sql_params!(inp.stream_id, snap_seq_i64, sql_limit),
                )?,
                Some(prev) => rt.query_col::<String>(
                    "SELECT call_id FROM stream_tool_calls
                     WHERE sid = ?1 AND is_memory = 1 AND call_id > ?2 AND (call_seq IS NULL OR call_seq < ?3)
                     ORDER BY call_id ASC LIMIT ?4",
                    sql_params!(inp.stream_id, prev, snap_seq_i64, sql_limit),
                )?,
            };
            let fetched_len = rows.len();
            let mut stopped_early = false;
            for cid in rows {
                let item_len = json_serialized_len(&cid) + 1;
                let can_force =
                    !inp.has_updates_summary && !emitted_any && out_mem_calls.is_empty();
                if used.saturating_add(item_len) > inp.budget_bytes && !can_force {
                    if let Some(prev) = after_id.take() {
                        out_cursors.next_mem_after_id = Some(prev);
                    } else {
                        out_cursors.mem_from_start = true;
                    }
                    stopped_early = true;
                    budget_exhausted = true;
                    break;
                }
                used = used.saturating_add(item_len);
                after_id = Some(cid.clone());
                out_mem_calls.push(cid);
                emitted_any = true;
            }
            if !stopped_early && fetched_len == DO_MAX_SQL_LIMIT {
                out_cursors.next_mem_after_id = after_id;
                budget_exhausted = true;
            }
        }
    }

    // 3b. Arena call IDs (`stream_arena_calls`, bounded by `DO_MAX_SQL_LIMIT` & shared byte budget)
    let do_arena = if inp.is_page_one {
        inp.stream_kind == "session"
    } else {
        in_cursors.arena_from_start || in_cursors.next_arena_after_id.is_some()
    };
    if do_arena {
        if budget_exhausted {
            if inp.is_page_one || in_cursors.arena_from_start {
                out_cursors.arena_from_start = true;
            } else {
                out_cursors.next_arena_after_id = in_cursors.next_arena_after_id.clone();
            }
        } else {
            let snap_seq_i64 = i64::from(inp.snapshot_end_seq);
            let sql_limit = i64::try_from(DO_MAX_SQL_LIMIT).unwrap_or(500);
            let mut after_id: Option<String> = if inp.is_page_one || in_cursors.arena_from_start {
                None
            } else {
                in_cursors.next_arena_after_id.clone()
            };
            let rows: Vec<String> = match after_id.as_deref() {
                None => rt.query_col::<String>(
                    "SELECT call_id FROM stream_arena_calls
                     WHERE sid = ?1 AND (call_seq IS NULL OR call_seq < ?2)
                     ORDER BY call_id ASC LIMIT ?3",
                    sql_params!(inp.stream_id, snap_seq_i64, sql_limit),
                )?,
                Some(prev) => rt.query_col::<String>(
                    "SELECT call_id FROM stream_arena_calls
                     WHERE sid = ?1 AND call_id > ?2 AND (call_seq IS NULL OR call_seq < ?3)
                     ORDER BY call_id ASC LIMIT ?4",
                    sql_params!(inp.stream_id, prev, snap_seq_i64, sql_limit),
                )?,
            };
            let fetched_len = rows.len();
            let mut stopped_early = false;
            for cid in rows {
                let item_len = json_serialized_len(&cid) + 1;
                let can_force =
                    !inp.has_updates_summary && !emitted_any && out_arena_calls.is_empty();
                if used.saturating_add(item_len) > inp.budget_bytes && !can_force {
                    if let Some(prev) = after_id.take() {
                        out_cursors.next_arena_after_id = Some(prev);
                    } else {
                        out_cursors.arena_from_start = true;
                    }
                    stopped_early = true;
                    budget_exhausted = true;
                    break;
                }
                used = used.saturating_add(item_len);
                after_id = Some(cid.clone());
                out_arena_calls.push(cid);
                emitted_any = true;
            }
            if !stopped_early && fetched_len == DO_MAX_SQL_LIMIT {
                out_cursors.next_arena_after_id = after_id;
                budget_exhausted = true;
            }
        }
    }

    // 4. Priced call chunks (`session_priced_calls`, only when `include_priced_chunks == true`)
    let priced_after_opt: Option<i64> = if inp.include_priced_chunks {
        if inp.is_page_one {
            Some(-1)
        } else {
            in_cursors.next_priced_after_idx
        }
    } else {
        None
    };
    if let Some(priced_after) = priced_after_opt {
        // Project `(chunk_idx, length(calls_zst))` first so PikaDO never loads dozens of 256 KiB BLOBs!
        let meta_rows: Vec<(i64, usize)> = rt.query_map(
            "SELECT chunk_idx, length(calls_zst) FROM session_priced_calls
             WHERE sid = ?1 AND chunk_idx > ?2
             ORDER BY chunk_idx ASC LIMIT 64",
            sql_params!(inp.stream_id, priced_after),
            |row| {
                let idx = row.get_i64(0)?;
                let len = usize::try_from(row.get_i64(1)?.max(0)).unwrap_or(0);
                Ok((idx, len))
            },
        )?;
        if !meta_rows.is_empty() {
            if budget_exhausted {
                out_cursors.next_priced_after_idx = Some(priced_after);
            } else {
                let mut selected_idxs: Vec<i64> = Vec::new();
                let mut last_idx = priced_after;
                let mut stopped_early = false;
                for (chunk_idx, raw_len) in &meta_rows {
                    let b64_len = raw_len.div_ceil(3).saturating_mul(4);
                    // `[chunk_idx,"<b64>"],` overhead
                    let item_len = b64_len.saturating_add(24);
                    let can_force =
                        !inp.has_updates_summary && !emitted_any && selected_idxs.is_empty();
                    if used.saturating_add(item_len) > inp.budget_bytes && !can_force {
                        out_cursors.next_priced_after_idx = Some(last_idx);
                        stopped_early = true;
                        budget_exhausted = true;
                        break;
                    }
                    used = used.saturating_add(item_len);
                    selected_idxs.push(*chunk_idx);
                    last_idx = *chunk_idx;
                    emitted_any = true;
                }
                if !stopped_early && meta_rows.len() == 64 {
                    out_cursors.next_priced_after_idx = Some(last_idx);
                    budget_exhausted = true;
                }
                if let (Some(&first_idx), Some(&max_idx)) =
                    (selected_idxs.first(), selected_idxs.last())
                {
                    let blobs = rt.query_map(
                        "SELECT chunk_idx, calls_zst FROM session_priced_calls
                         WHERE sid = ?1 AND chunk_idx >= ?2 AND chunk_idx <= ?3
                         ORDER BY chunk_idx ASC",
                        sql_params!(inp.stream_id, first_idx, max_idx),
                        |row| Ok((row.get_i64(0)?, row.get_blob(1)?.to_vec())),
                    )?;
                    for (idx, zst) in blobs {
                        out_priced.push((idx, base64url_encode(&zst)));
                    }
                }
            }
        }
    }

    // 5. Subagent `children` (only when `include_children == true`, explicit branched-NULL cursor,
    //    `scanned_rows` cap `<= 500`, zero `sl.data`!).
    let do_children = inp.include_children
        && inp.session_id.is_some()
        && (inp.is_page_one
            || in_cursors.children_from_start
            || in_cursors.next_child_cursor.is_some());
    if do_children && let Some(session_id) = inp.session_id {
        let initial_scanned = in_cursors
            .next_child_cursor
            .as_ref()
            .map_or(0, |(_, _, _, s)| *s);
        if initial_scanned < DO_MAX_SQL_LIMIT {
            if budget_exhausted {
                if inp.is_page_one || in_cursors.children_from_start {
                    out_cursors.children_from_start = true;
                } else {
                    out_cursors.next_child_cursor = in_cursors.next_child_cursor.clone();
                }
            } else {
                let published = load_published_projects_tx(rt)?;
                let hidden_ids = if inp.scope != ReadScope::Owner {
                    crate::read::load_hidden_session_ids_tx(rt)?
                } else {
                    std::collections::HashSet::new()
                };
                let remaining_scan = DO_MAX_SQL_LIMIT.saturating_sub(initial_scanned);
                let batch_limit = i64::try_from(remaining_scan.min(64)).unwrap_or(64);
                let rows = match &in_cursors.next_child_cursor {
                    None => rt.query(
                        "SELECT s.sid, s.id, sl.parent_tool_call_id, sl.agent_type, sl.description, \
                         sl.kind, s.started_at, s.last_at, s.entry_count, s.input, s.output, \
                         s.cache_read, s.cache_write, s.cost, s.title, s.project_key \
                         FROM session_links sl JOIN sessions s ON s.sid = sl.sid \
                         WHERE sl.parent_session_id = ?1 \
                         ORDER BY s.started_at IS NULL, s.started_at, s.id \
                         LIMIT ?2",
                        &[SqlVal::Text(session_id.to_owned()), SqlVal::Int(batch_limit)],
                    )?,
                    Some((is_null, started_at, last_id, _)) => {
                        let is_null_i = if *is_null { 1i64 } else { 0i64 };
                        let started_val = started_at.map_or(SqlVal::Null, SqlVal::Int);
                        rt.query(
                            "SELECT s.sid, s.id, sl.parent_tool_call_id, sl.agent_type, sl.description, \
                             sl.kind, s.started_at, s.last_at, s.entry_count, s.input, s.output, \
                             s.cache_read, s.cache_write, s.cost, s.title, s.project_key \
                             FROM session_links sl JOIN sessions s ON s.sid = sl.sid \
                             WHERE sl.parent_session_id = ?1 \
                               AND ((?2 = 0 AND (s.started_at IS NULL OR s.started_at > ?3 OR (s.started_at = ?3 AND s.id > ?4))) \
                                 OR (?2 = 1 AND s.started_at IS NULL AND s.id > ?4)) \
                             ORDER BY s.started_at IS NULL, s.started_at, s.id \
                             LIMIT ?5",
                            &[
                                SqlVal::Text(session_id.to_owned()),
                                SqlVal::Int(is_null_i),
                                started_val,
                                SqlVal::Text(last_id.clone()),
                                SqlVal::Int(batch_limit),
                            ],
                        )?
                    }
                };
                let fetched_len = rows.len();
                let mut scanned = initial_scanned;
                let mut prev_cursor = in_cursors.next_child_cursor.clone();
                let mut stopped_early = false;

                for r in rows {
                    let c_id = r.get_str(1)?.to_owned();
                    let raw_started = r.get_opt_i64(6)?;
                    let c_pkey = r.get_opt_str(15)?;
                    let visible = crate::read::is_row_visible_in_scope_fast(
                        &hidden_ids,
                        &published,
                        &c_id,
                        c_pkey,
                        inp.scope,
                    );
                    if !visible {
                        scanned += 1;
                        prev_cursor = Some((raw_started.is_none(), raw_started, c_id, scanned));
                        continue;
                    }
                    let c_ec = r.get_i64(8)?;
                    let c_last = r.get_i64(7)?;
                    let c_has_time = c_ec > 0 && c_last != 0;
                    let child = TraceChildSnapshot {
                        id: c_id.clone(),
                        parent_tool_call_id: r.get_opt_str(2)?.map(str::to_owned),
                        agent_type: r.get_opt_str(3)?.map(str::to_owned),
                        description: r.get_opt_str(4)?.map(str::to_owned),
                        kind: r.get_opt_str(5)?.unwrap_or("subagent").to_owned(),
                        started_at: if c_has_time { raw_started } else { None },
                        last_at: c_has_time.then_some(c_last),
                        entry_count: c_ec,
                        tokens: [
                            r.get_i64(9)?,
                            r.get_i64(10)?,
                            r.get_i64(11)?,
                            r.get_i64(12)?,
                        ],
                        cost: r.get_f64(13)?,
                        title: r.get_opt_str(14)?.unwrap_or("").to_owned(),
                    };
                    let item_len = json_serialized_len(&child) + 1;
                    let can_force =
                        !inp.has_updates_summary && !emitted_any && out_children.is_empty();
                    if used.saturating_add(item_len) > inp.budget_bytes && !can_force {
                        if let Some(prev) = prev_cursor.take() {
                            out_cursors.next_child_cursor = Some(prev);
                        } else {
                            out_cursors.children_from_start = true;
                        }
                        stopped_early = true;
                        break;
                    }
                    used = used.saturating_add(item_len);
                    scanned += 1;
                    prev_cursor = Some((raw_started.is_none(), raw_started, c_id, scanned));
                    out_children.push(child);
                    emitted_any = true;
                }
                if !stopped_early
                    && fetched_len == usize::try_from(batch_limit).unwrap_or(64)
                    && scanned < DO_MAX_SQL_LIMIT
                {
                    out_cursors.next_child_cursor = prev_cursor;
                }
            }
        }
    }

    Ok(PageCollectionOutput {
        segments: out_segments,
        tail_chunks: out_tail_chunks,
        inline_tail: out_inline_tail,
        memory_calls: out_mem_calls,
        arena_calls: out_arena_calls,
        priced_chunks_b64: out_priced,
        children: out_children,
        cursors: out_cursors,
    })
}

fn check_stream_public_visibility(
    rt: &dyn MetaRead,
    stream_id: i64,
    stream_key: &str,
    stream_kind: &str,
    scope: ReadScope,
) -> CoreResult<()> {
    if scope != ReadScope::Owner && stream_kind == "session" {
        let row = rt.query_opt(
            "SELECT id, project_key FROM sessions WHERE sid = ?1",
            sql_params!(stream_id),
        )?;
        let visible = match row {
            Some(row) => {
                let ext_id = row.get_str(0)?;
                let pkey = row.get_opt_str(1)?;
                if catalog::is_session_hidden(rt, ext_id)? {
                    false
                } else if scope == ReadScope::Public {
                    let published = catalog::get_published_projects(rt)?;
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
    Ok(())
}

/// Acquires Page 1 of a paginated [`ReadPin`] inside `PikaDO` under `DO_MAX_PLAN_RPC_BYTES`
/// (`200 KiB` < `256 KiB` Edge RPC cap) with zero `tail_chunks` BLOB scans (`RFC-009` §6.1 `4A.2` #3).
pub fn do_acquire_read_pin<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    req: &ReadPinRpcReq,
) -> CoreResult<ReadPinRpcResp> {
    let now_ms = clock.now_ms();
    meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        if catalog::is_stream_deleted(&rt, &req.stream_key)? {
            return Ok(Err(CoreError::NotFound(format!(
                "stream {} was deleted",
                req.stream_key
            ))));
        }
        let Some(sr) = catalog::get_stream_by_key(&rt, &req.stream_key)? else {
            return Ok(Err(CoreError::NotFound(format!(
                "stream {} not found",
                req.stream_key
            ))));
        };
        let sid = u32::try_from(sr.id)
            .map_err(|_| anyhow!("stream id {} exceeds u32", sr.id))?;
        if let Err(e) = check_stream_public_visibility(&rt, sr.id, &sr.key, &sr.kind, req.scope) {
            return Ok(Err(e));
        }

        let sealed_len = u64::try_from(sr.sealed_len).unwrap_or(0);
        let sealed_seq = u32::try_from(sr.sealed_seq).unwrap_or(0);
        let snapshot_end_off = u64::try_from(sr.length).unwrap_or(0);
        let snapshot_end_seq = u32::try_from(sr.line_count.max(0)).unwrap_or(u32::MAX);

        let device_name = if sr.device == pika_core::CLOUD_NODE_ID {
            Some("Cloud".to_owned())
        } else {
            rt.query_scalar::<String>(
                "SELECT name FROM nodes WHERE id = ?1 LIMIT 1",
                sql_params!(&sr.device),
            )?
            .or(Some(sr.device.clone()))
        };

        let base_bytes = 768 + sr.key.len() + device_name.as_deref().map_or(0, str::len);
        let in_cursors = ReadPinCursors {
            next_tail_start_seq: Some(sealed_seq),
            ..ReadPinCursors::default()
        };
        let col = match fill_read_pin_collections(
            &rt,
            &PageCollectionInput {
                stream_id: sr.id,
                stream_kind: &sr.kind,
                session_id: None,
                scope: req.scope,
                initial_sealed_len: sealed_len,
                snapshot_end_off,
                snapshot_end_seq,
                include_priced_chunks: false,
                include_children: false,
                req_start_seq: req.req_start_seq,
                req_end_seq: req.req_end_seq,
                max_inline_tail_bytes: engine_cfg.max_inline_tail_bytes,
                is_page_one: true,
                has_updates_summary: false,
                budget_bytes: DO_MAX_PLAN_RPC_BYTES,
                base_bytes,
            },
            &in_cursors,
        ) {
            Ok(c) => c,
            Err(e) => return Ok(Err(e)),
        };

        let pin = ReadPin {
            sid,
            stream_id: sr.id,
            stream_key: sr.key,
            scope: req.scope,
            pin_deadline_ms: now_ms + engine_cfg.pin_ttl_ms,
            sealed_len,
            sealed_seq,
            snapshot_end_off,
            segments: col.segments,
            inline_tail: col.inline_tail,
            tail_chunks: col.tail_chunks,
            memory_calls: col
                .memory_calls
                .into_iter()
                .map(|cid| pika_core::redact::truncate_tool_call_id(&cid).to_owned())
                .collect(),
            arena_calls: col
                .arena_calls
                .into_iter()
                .map(|cid| pika_core::redact::truncate_tool_call_id(&cid).to_owned())
                .collect(),
        };

        Ok(Ok(ReadPinRpcResp {
            pin,
            device_name,
            snapshot_end_seq,
            cursors: col.cursors,
        }))
    })
    .map_err(downcast_core_err)?
}

/// Collects Page 1 of a paginated session read plan (`ReadPin` + optional priced chunks + optional
/// children + optional `/updates` summary) inside `PikaDO` with ZERO R2 access and ONE shared
/// cumulative serialized JSON byte budget (`DO_MAX_PLAN_RPC_BYTES = 200 KiB` when
/// `!include_priced_chunks`; `DO_MAX_PRICED_PLAN_RPC_BYTES = 448 KiB` when `include_priced_chunks`,
/// `RFC-009` §6.1 `4A.2` #3).
pub fn do_session_read_plan<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    req: &SessionReadPlanReq,
) -> Result<SessionReadPlanResp, ReadError> {
    let now_ms = clock.now_ms();
    let stream_key = session_stream_key(&req.session_id);

    // Fast-path no-op `/updates?since=N` polls before building SessionSummary, ReadPin, or
    // priced_chunks when no new entries have landed (`last_seq <= since_seq`).
    if req.include_updates_summary
        && let Some(since_seq) = req.since_seq
    {
        let noop_resp: Result<Option<SessionReadPlanResp>, ReadError> = meta
            .read(|r| {
                let rt = r.tagged(QueryTag::TraceMeta);
                let Some(srow) = rt.query_opt(
                    "SELECT sid, id, project_key, started_at, last_at, entry_count, price_gen \
                     FROM sessions WHERE id = ?1",
                    sql_params!(&req.session_id),
                )?
                else {
                    return Ok(Err(ReadError::not_found()));
                };
                let sess_sid = srow.get_i64(0)?;
                let sess_ext_id = srow.get_str(1)?.to_owned();
                let sess_pkey = srow.get_opt_str(2)?;
                let published = load_published_projects_tx(&rt)?;
                if !is_row_visible_in_scope(
                    &rt,
                    &published,
                    sess_sid,
                    &sess_ext_id,
                    sess_pkey,
                    req.scope,
                )? {
                    return Ok(Err(ReadError::not_found()));
                }
                let started_at_raw = srow.get_opt_i64(3)?;
                let last_at_raw = srow.get_i64(4)?;
                let entry_count = srow.get_i64(5)?;
                let initial_price_gen = srow.get_i64(6)?;
                let last_seq = if entry_count > 0 {
                    entry_count - 1
                } else {
                    -1
                };
                if last_seq > since_seq {
                    return Ok(Ok(None));
                }
                if catalog::is_stream_deleted(&rt, &stream_key)? {
                    return Ok(Err(ReadError::not_found()));
                }
                let Some(sr) = catalog::get_stream_by_key(&rt, &stream_key)? else {
                    return Ok(Err(ReadError::not_found()));
                };
                let sid = u32::try_from(sr.id)
                    .map_err(|_| anyhow!("stream id {} exceeds u32", sr.id))?;
                let has_time = entry_count > 0 && last_at_raw != 0;
                let started_at = if has_time { started_at_raw } else { None };
                let last_at = has_time.then_some(last_at_raw);
                let last_at_iso = last_at.map(pika_core::util::format_iso_ms);
                let snapshot_end_seq = u32::try_from(sr.line_count.max(0)).unwrap_or(u32::MAX);
                let pin = ReadPin {
                    sid,
                    stream_id: sr.id,
                    stream_key: sr.key,
                    scope: req.scope,
                    pin_deadline_ms: now_ms + engine_cfg.pin_ttl_ms,
                    sealed_len: 0,
                    sealed_seq: 0,
                    snapshot_end_off: 0,
                    segments: Vec::new(),
                    inline_tail: None,
                    tail_chunks: Vec::new(),
                    memory_calls: BTreeSet::new(),
                    arena_calls: BTreeSet::new(),
                };
                Ok(Ok(Some(SessionReadPlanResp {
                    pin,
                    priced_chunks_b64: Vec::new(),
                    started_at,
                    last_at,
                    entry_count,
                    last_at_raw,
                    children: Vec::new(),
                    catalog_rev: 0,
                    derived_gen_hex: String::new(),
                    updates_summary: Some(UpdatesSummaryDto {
                        last_seq,
                        last_at: last_at_iso,
                        summary: Value::Null,
                    }),
                    snapshot_end_seq,
                    initial_price_gen,
                    cursors: ReadPinCursors::default(),
                })))
            })
            .map_err(ReadError::from_err)?;
        if let Some(resp) = noop_resp? {
            return Ok(resp);
        }
    }

    let updates_summary = if req.include_updates_summary {
        let (last_seq, last_at, summary) =
            load_session_summary_for_updates(meta, &req.session_id, req.scope)?;
        let summary_val = serde_json::to_value(summary)
            .map_err(|_| ReadError::new(500, "internal_error"))?;
        Some(UpdatesSummaryDto {
            last_seq,
            last_at,
            summary: summary_val,
        })
    } else {
        None
    };
    let updates_summary_bytes = updates_summary
        .as_ref()
        .map_or(0, |u| json_serialized_len(u) + 32);
    let budget_bytes = if req.include_priced_chunks {
        DO_MAX_PRICED_PLAN_RPC_BYTES
    } else {
        DO_MAX_PLAN_RPC_BYTES
    };

    meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);

        // Verify session exists & visibility (matching `verify_session_visible_tx` / `acquire_read_pin`).
        let srow = rt.query_opt(
            "SELECT sid, id, project_key, started_at, last_at, entry_count, price_gen
             FROM sessions WHERE id = ?1",
            sql_params!(&req.session_id),
        )?;
        let Some(srow) = srow else {
            return Ok(Err(ReadError::not_found()));
        };
        let sess_sid = srow.get_i64(0)?;
        let sess_ext_id = srow.get_str(1)?.to_owned();
        let sess_pkey = srow.get_opt_str(2)?;
        let published = load_published_projects_tx(&rt)?;
        if !is_row_visible_in_scope(&rt, &published, sess_sid, &sess_ext_id, sess_pkey, req.scope)? {
            return Ok(Err(ReadError::not_found()));
        }
        let started_at_raw = srow.get_opt_i64(3)?;
        let last_at_raw = srow.get_i64(4)?;
        let entry_count = srow.get_i64(5)?;
        let initial_price_gen = srow.get_i64(6)?;
        let has_time = entry_count > 0 && last_at_raw != 0;
        let started_at = if has_time { started_at_raw } else { None };
        let last_at = has_time.then_some(last_at_raw);

        if catalog::is_stream_deleted(&rt, &stream_key)? {
            return Ok(Err(ReadError::not_found()));
        }
        let Some(sr) = catalog::get_stream_by_key(&rt, &stream_key)? else {
            return Ok(Err(ReadError::not_found()));
        };
        let sid = u32::try_from(sr.id)
            .map_err(|_| anyhow!("stream id {} exceeds u32", sr.id))?;
        let sealed_len = u64::try_from(sr.sealed_len).unwrap_or(0);
        let sealed_seq = u32::try_from(sr.sealed_seq).unwrap_or(0);
        let snapshot_end_off = u64::try_from(sr.length).unwrap_or(0);
        let snapshot_end_seq = u32::try_from(sr.line_count.max(0)).unwrap_or(u32::MAX);

        let rev = get_u64_setting(&rt, SETTING_CATALOG_REV)?.unwrap_or(0);
        let derived_gen_hex = get_blob_setting(&rt, "derived_generation")?
            .map(|bytes| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>())
            .unwrap_or_default();

        let base_bytes = 1024 + sr.key.len() + derived_gen_hex.len() + updates_summary_bytes;
        let in_cursors = ReadPinCursors {
            next_tail_start_seq: Some(sealed_seq),
            ..ReadPinCursors::default()
        };
        let col = match fill_read_pin_collections(
            &rt,
            &PageCollectionInput {
                stream_id: sr.id,
                stream_kind: &sr.kind,
                session_id: Some(&req.session_id),
                scope: req.scope,
                initial_sealed_len: sealed_len,
                snapshot_end_off,
                snapshot_end_seq,
                include_priced_chunks: req.include_priced_chunks,
                include_children: req.include_children,
                req_start_seq: req.req_start_seq,
                req_end_seq: req.req_end_seq,
                max_inline_tail_bytes: engine_cfg.max_inline_tail_bytes,
                is_page_one: true,
                has_updates_summary: updates_summary.is_some(),
                budget_bytes,
                base_bytes,
            },
            &in_cursors,
        ) {
            Ok(c) => c,
            Err(e) => return Ok(Err(map_read_core_error(&e))),
        };

        let pin = ReadPin {
            sid,
            stream_id: sr.id,
            stream_key: sr.key,
            scope: req.scope,
            pin_deadline_ms: now_ms + engine_cfg.pin_ttl_ms,
            sealed_len,
            sealed_seq,
            snapshot_end_off,
            segments: col.segments,
            inline_tail: col.inline_tail,
            tail_chunks: col.tail_chunks,
            memory_calls: col
                .memory_calls
                .into_iter()
                .map(|cid| pika_core::redact::truncate_tool_call_id(&cid).to_owned())
                .collect(),
            arena_calls: col
                .arena_calls
                .into_iter()
                .map(|cid| pika_core::redact::truncate_tool_call_id(&cid).to_owned())
                .collect(),
        };

        Ok(Ok(SessionReadPlanResp {
            pin,
            priced_chunks_b64: col.priced_chunks_b64,
            started_at,
            last_at,
            entry_count,
            last_at_raw,
            children: col.children,
            catalog_rev: rev,
            derived_gen_hex,
            updates_summary,
            snapshot_end_seq,
            initial_price_gen,
            cursors: col.cursors,
        }))
    })
    .map_err(ReadError::from_err)?
}

/// Paginated continuation RPC (`POST /__internal/read-pin-page`, `512 KiB` Edge RPC cap /
/// `DO_MAX_PRICED_PLAN_RPC_BYTES = 448 KiB` serialized JSON budget). Detects concurrent seal
/// (`sr.sealed_len > initial_sealed_len`) AND concurrent reprice/append when `include_priced_chunks`
/// (`sessions.price_gen != initial_price_gen || sr.length != snapshot_end_off`) and returns
/// [`ReadPinPageOutcome::PinStale`] (`409 pin_stale`) so `EdgeWorker` restarts cleanly from Page 1
/// (`RFC-009` §6.1 `4A.2` #3).
pub fn do_read_pin_page<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    req: &ReadPinPageReq,
) -> CoreResult<ReadPinPageOutcome> {
    meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        if catalog::is_stream_deleted(&rt, &req.stream_key)? {
            return Ok(Err(CoreError::NotFound(format!(
                "stream {} was deleted",
                req.stream_key
            ))));
        }
        let Some(sr) = catalog::get_stream_by_id(&rt, req.stream_id)? else {
            return Ok(Err(CoreError::NotFound(format!(
                "stream {} not found",
                req.stream_key
            ))));
        };
        let cur_sealed_len = u64::try_from(sr.sealed_len).unwrap_or(0);
        let cur_len = u64::try_from(sr.length).unwrap_or(0);
        if cur_sealed_len > req.initial_sealed_len {
            return Ok(Ok(ReadPinPageOutcome::PinStale));
        }
        if req.include_priced_chunks {
            let cur_price_gen = rt
                .query_scalar::<i64>(
                    "SELECT price_gen FROM sessions WHERE sid = ?1",
                    sql_params!(req.stream_id),
                )?
                .unwrap_or(0);
            if cur_price_gen != req.initial_price_gen || cur_len != req.snapshot_end_off {
                return Ok(Ok(ReadPinPageOutcome::PinStale));
            }
        }

        let col = match fill_read_pin_collections(
            &rt,
            &PageCollectionInput {
                stream_id: req.stream_id,
                stream_kind: &sr.kind,
                session_id: req.session_id.as_deref(),
                scope: req.scope,
                initial_sealed_len: req.initial_sealed_len,
                snapshot_end_off: req.snapshot_end_off,
                snapshot_end_seq: req.snapshot_end_seq,
                include_priced_chunks: req.include_priced_chunks,
                include_children: req.include_children,
                req_start_seq: req.req_start_seq,
                req_end_seq: req.req_end_seq,
                max_inline_tail_bytes: engine_cfg.max_inline_tail_bytes,
                is_page_one: false,
                has_updates_summary: false,
                budget_bytes: DO_MAX_PRICED_PLAN_RPC_BYTES,
                base_bytes: 512,
            },
            &req.cursors,
        ) {
            Ok(c) => c,
            Err(e) => return Ok(Err(e)),
        };

        Ok(Ok(ReadPinPageOutcome::Page(ReadPinPageResp {
            segments: col.segments,
            tail_chunks: col.tail_chunks,
            memory_calls: col.memory_calls,
            arena_calls: col.arena_calls,
            priced_chunks_b64: col.priced_chunks_b64,
            children: col.children,
            cursors: col.cursors,
        })))
    })
    .map_err(downcast_core_err)?
}

/// Client-side incremental merger for paginated `ReadPin` / `SessionReadPlan` responses, verifying
/// `spans_cover_range` incrementally across all `tail_chunks` pages (`RFC-009` §6.1 `4A.2` #3).
pub struct PaginatedPinMerger {
    pub pin: ReadPin,
    pub priced_chunks: Vec<(i64, Vec<u8>)>,
    pub children: Vec<TraceChildSnapshot>,
    tail_cov: SpanCoverage,
}

impl PaginatedPinMerger {
    pub fn new(
        pin: ReadPin,
        priced_chunks_b64: Vec<(i64, String)>,
        children: Vec<TraceChildSnapshot>,
    ) -> CoreResult<Self> {
        let mut tail_cov = SpanCoverage::new(pin.sealed_len, pin.snapshot_end_off);
        for tc in &pin.tail_chunks {
            tail_cov.push(tc.start_off as i64, tc.end_off as i64);
        }
        let mut priced_chunks = Vec::with_capacity(priced_chunks_b64.len());
        for (idx, b64) in priced_chunks_b64 {
            priced_chunks.push((idx, decode_b64_bytes(&b64, "invalid priced_chunk b64")?));
        }
        Ok(Self {
            pin,
            priced_chunks,
            children,
            tail_cov,
        })
    }

    pub fn push_page(&mut self, page: ReadPinPageResp) -> CoreResult<()> {
        self.pin.segments.extend(page.segments);
        for tc in page.tail_chunks {
            self.tail_cov.push(tc.start_off as i64, tc.end_off as i64);
            self.pin.tail_chunks.push(tc);
        }
        for cid in page.memory_calls {
            self.pin
                .memory_calls
                .insert(pika_core::redact::truncate_tool_call_id(&cid).to_owned());
        }
        for cid in page.arena_calls {
            self.pin
                .arena_calls
                .insert(pika_core::redact::truncate_tool_call_id(&cid).to_owned());
        }
        for (idx, b64) in page.priced_chunks_b64 {
            self.priced_chunks
                .push((idx, decode_b64_bytes(&b64, "invalid priced_chunk b64")?));
        }
        self.children.extend(page.children);
        Ok(())
    }

    #[allow(clippy::type_complexity)]
    pub fn finish(self) -> CoreResult<(ReadPin, Vec<(i64, Vec<u8>)>, Vec<TraceChildSnapshot>)> {
        if self.pin.snapshot_end_off > self.pin.sealed_len && !self.tail_cov.is_complete() {
            return Err(CoreError::ServiceUnavailable(format!(
                "stream {} tail_chunks do not cover [{}, {})",
                self.pin.stream_key, self.pin.sealed_len, self.pin.snapshot_end_off
            )));
        }
        Ok((self.pin, self.priced_chunks, self.children))
    }
}

/// Host-testable driver that executes Page 1 + `POST /__internal/read-pin-page` pagination with
/// `<= 2` `PinStale` retries (`503 read_unavailable` on exhaustion, `RFC-009` §6.1 `4A.2` #3).
pub fn assemble_paginated_read_pin<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    req: &ReadPinRpcReq,
    mut on_before_page: impl FnMut(usize),
) -> CoreResult<ReadPinRpcResp> {
    for _attempt in 0..=2 {
        let first = do_acquire_read_pin(engine_cfg, meta, clock, req)?;
        if !first.cursors.has_more() {
            return Ok(first);
        }
        let device_name = first.device_name;
        let snapshot_end_seq = first.snapshot_end_seq;
        let mut cursors = first.cursors;
        let mut merger = PaginatedPinMerger::new(first.pin, Vec::new(), Vec::new())?;
        let mut page_num = 1usize;
        let mut stale = false;
        while cursors.has_more() {
            on_before_page(page_num);
            page_num += 1;
            let page_req = ReadPinPageReq {
                stream_id: merger.pin.stream_id,
                stream_key: merger.pin.stream_key.clone(),
                session_id: None,
                scope: req.scope,
                initial_sealed_len: merger.pin.sealed_len,
                snapshot_end_off: merger.pin.snapshot_end_off,
                snapshot_end_seq,
                include_priced_chunks: false,
                initial_price_gen: 0,
                include_children: false,
                req_start_seq: req.req_start_seq,
                req_end_seq: req.req_end_seq,
                cursors,
            };
            match do_read_pin_page(engine_cfg, meta, &page_req)? {
                ReadPinPageOutcome::PinStale => {
                    stale = true;
                    break;
                }
                ReadPinPageOutcome::Page(page) => {
                    cursors = page.cursors.clone();
                    merger.push_page(page)?;
                }
            }
        }
        if stale {
            continue;
        }
        let (pin, _, _) = merger.finish()?;
        return Ok(ReadPinRpcResp {
            pin,
            device_name,
            snapshot_end_seq,
            cursors: ReadPinCursors::default(),
        });
    }
    Err(CoreError::ServiceUnavailable(
        "read pin stale across retries".to_owned(),
    ))
}

/// Host-testable driver that executes Page 1 + `POST /__internal/read-pin-page` pagination for
/// `SessionReadPlanReq` with `<= 2` `PinStale` retries (`503 read_unavailable` on exhaustion).
pub fn assemble_paginated_session_read_plan<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    req: &SessionReadPlanReq,
    mut on_before_page: impl FnMut(usize),
) -> Result<(TracePlanSnapshot, Option<UpdatesSummaryDto>), ReadError> {
    for _attempt in 0..=2 {
        let first = do_session_read_plan(engine_cfg, meta, clock, req)?;
        if !first.cursors.has_more() {
            let us = first.updates_summary.clone();
            let plan = first.into_trace_plan().map_err(|e| map_read_core_error(&e))?;
            return Ok((plan, us));
        }
        let updates_summary = first.updates_summary;
        let started_at = first.started_at;
        let last_at = first.last_at;
        let entry_count = first.entry_count;
        let last_at_raw = first.last_at_raw;
        let catalog_rev = first.catalog_rev;
        let derived_gen_hex = first.derived_gen_hex;
        let snapshot_end_seq = first.snapshot_end_seq;
        let initial_price_gen = first.initial_price_gen;
        let mut cursors = first.cursors;
        let mut merger =
            PaginatedPinMerger::new(first.pin, first.priced_chunks_b64, first.children)
                .map_err(|e| map_read_core_error(&e))?;
        let mut page_num = 1usize;
        let mut stale = false;
        while cursors.has_more() {
            on_before_page(page_num);
            page_num += 1;
            let page_req = ReadPinPageReq {
                stream_id: merger.pin.stream_id,
                stream_key: merger.pin.stream_key.clone(),
                session_id: Some(req.session_id.clone()),
                scope: req.scope,
                initial_sealed_len: merger.pin.sealed_len,
                snapshot_end_off: merger.pin.snapshot_end_off,
                snapshot_end_seq,
                include_priced_chunks: req.include_priced_chunks,
                initial_price_gen,
                include_children: req.include_children,
                req_start_seq: req.req_start_seq,
                req_end_seq: req.req_end_seq,
                cursors,
            };
            match do_read_pin_page(engine_cfg, meta, &page_req)
                .map_err(|e| map_read_core_error(&e))?
            {
                ReadPinPageOutcome::PinStale => {
                    stale = true;
                    break;
                }
                ReadPinPageOutcome::Page(page) => {
                    cursors = page.cursors.clone();
                    merger.push_page(page).map_err(|e| map_read_core_error(&e))?;
                }
            }
        }
        if stale {
            continue;
        }
        let (pin, priced_chunks, children) = merger
            .finish()
            .map_err(|e| map_read_core_error(&e))?;
        return Ok((
            TracePlanSnapshot {
                pin,
                priced_chunks,
                started_at,
                last_at,
                entry_count,
                last_at_raw,
                children,
                catalog_rev,
                derived_gen_hex,
            },
            updates_summary,
        ));
    }
    Err(ReadError::new(503, "read_unavailable"))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadTailChunkReq {
    pub stream_id: i64,
    #[serde(default)]
    pub stream_key: String,
    pub start_off: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_off: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub c_start: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub c_end: Option<u64>,
}

/// Typed `/__internal/read-tail-chunk` response distinguishing live inline bytes + `prior_lines`,
/// concurrent-seal fallback `segments`, `Deleted`, or `MissingStream` (`RFC-009` §6.1 `4A.2` #3).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ReadTailChunkResp {
    Inline {
        #[serde(rename = "bytesB64")]
        bytes_b64: String,
        #[serde(rename = "priorLines")]
        prior_lines: u32,
    },
    Sealed {
        segments: Vec<SegmentRow>,
    },
    Deleted,
    MissingStream,
}

/// Serves a single unsealed inline `tail_chunks` row in O(1) RAM (`<= 384 KiB` hard cap) from
/// `PikaDO`, returning typed [`ReadTailChunkResp`].
pub fn do_read_tail_chunk<M: Meta>(
    meta: &M,
    req: &ReadTailChunkReq,
) -> CoreResult<ReadTailChunkResp> {
    meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        if let Some(end_off) = req.end_off {
            let c_start = req.c_start.unwrap_or(req.start_off);
            let c_end = req.c_end.unwrap_or(end_off);
            let snap = match snapshot_inline_chunk_meta(
                &rt,
                req.stream_id,
                &req.stream_key,
                req.start_off,
                end_off,
                c_start,
                c_end,
            ) {
                Ok(s) => s,
                Err(e) => return Ok(Err(e)),
            };
            match snap {
                InlineChunkSnap::Inline { bytes, prior_lines } => {
                    if bytes.len() > DO_MAX_TAIL_CHUNK_RPC_BYTES {
                        return Ok(Err(CoreError::PayloadTooLarge(format!(
                            "tail_chunk inline_bytes {} exceeds 384 KiB DO RPC cap",
                            bytes.len()
                        ))));
                    }
                    Ok(Ok(ReadTailChunkResp::Inline {
                        bytes_b64: base64url_encode(&bytes),
                        prior_lines,
                    }))
                }
                InlineChunkSnap::Deleted => Ok(Ok(ReadTailChunkResp::Deleted)),
                InlineChunkSnap::MissingStream => Ok(Ok(ReadTailChunkResp::MissingStream)),
                InlineChunkSnap::Sealed(segs) => {
                    let resp = ReadTailChunkResp::Sealed { segments: segs };
                    if json_serialized_len(&resp) > DO_MAX_PLAN_RPC_BYTES {
                        // Signal caller (`EdgeReadPinMeta`) to paginate via `/__internal/read-sealed-fallback`.
                        Ok(Ok(ReadTailChunkResp::Sealed {
                            segments: Vec::new(),
                        }))
                    } else {
                        Ok(Ok(resp))
                    }
                }
            }
        } else {
            // Seal inline-chunk fetch path (`EdgeSealInlineFetcher`): lookup by `(stream_id, start_off)`.
            if !req.stream_key.is_empty() && catalog::is_stream_deleted(&rt, &req.stream_key)? {
                return Ok(Ok(ReadTailChunkResp::Deleted));
            }
            let start_off_i64 = match i64::try_from(req.start_off) {
                Ok(v) => v,
                Err(_) => return Ok(Err(CoreError::BadRequest("start_off overflow".into()))),
            };
            let inline_opt: Option<Vec<u8>> = rt.query_opt_map(
                "SELECT inline_bytes
                 FROM tail_chunks
                 WHERE stream_id = ?1 AND start_off = ?2 AND inline_bytes IS NOT NULL
                 LIMIT 1",
                sql_params!(req.stream_id, start_off_i64),
                |row| Ok(row.get_blob(0)?.to_vec()),
            )?;
            match inline_opt {
                Some(bytes) => {
                    if bytes.len() > DO_MAX_TAIL_CHUNK_RPC_BYTES {
                        return Ok(Err(CoreError::PayloadTooLarge(format!(
                            "tail_chunk inline_bytes {} exceeds 384 KiB DO RPC cap",
                            bytes.len()
                        ))));
                    }
                    Ok(Ok(ReadTailChunkResp::Inline {
                        bytes_b64: base64url_encode(&bytes),
                        prior_lines: 0,
                    }))
                }
                None => Ok(Ok(ReadTailChunkResp::Sealed {
                    segments: Vec::new(),
                })),
            }
        }
    })
    .map_err(downcast_core_err)?
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadSealedFallbackReq {
    pub stream_id: i64,
    pub stream_key: String,
    pub start_off: u64,
    pub end_off: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_seg_off: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadSealedFallbackResp {
    pub deleted: bool,
    pub segments: Vec<SegmentRow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_seg_after_off: Option<u64>,
}

/// Paginated sealed-segment fallback RPC (`POST /__internal/read-sealed-fallback`,
/// `<= DO_MAX_PLAN_RPC_BYTES = 200 KiB` serialized JSON per page, `RFC-009` §6.1 `4A.2` #3).
pub fn do_read_sealed_fallback<M: Meta>(
    meta: &M,
    req: &ReadSealedFallbackReq,
) -> CoreResult<ReadSealedFallbackResp> {
    let start_i64 = i64::try_from(req.start_off)?;
    let end_i64 = i64::try_from(req.end_off)?;
    meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        if catalog::is_stream_deleted(&rt, &req.stream_key)? {
            return Ok(Ok(ReadSealedFallbackResp {
                deleted: true,
                segments: Vec::new(),
                next_seg_after_off: None,
            }));
        }
        let after_opt = match req.after_seg_off {
            None => None,
            Some(after_off) => match i64::try_from(after_off) {
                Ok(v) => Some(v),
                Err(_) => return Ok(Err(CoreError::BadRequest("after_seg_off overflow".into()))),
            },
        };
        let rows = catalog::list_segments_fallback_page(
            &rt,
            req.stream_id,
            start_i64,
            end_i64,
            after_opt,
            DO_MAX_SQL_LIMIT,
        )?;
        let fetched_len = rows.len();
        let mut out = Vec::new();
        let mut used = 256usize;
        let mut next_seg_after_off: Option<u64> = None;
        let mut last_start_off: Option<u64> = None;
        for seg in rows {
            let item_len = json_serialized_len(&seg) + 1;
            if used.saturating_add(item_len) > DO_MAX_PLAN_RPC_BYTES && !out.is_empty() {
                next_seg_after_off = last_start_off;
                break;
            }
            used = used.saturating_add(item_len);
            last_start_off = Some(u64::try_from(seg.start_off).unwrap_or(0));
            out.push(seg);
        }
        if next_seg_after_off.is_none() && fetched_len == DO_MAX_SQL_LIMIT {
            next_seg_after_off = last_start_off;
        }
        Ok(Ok(ReadSealedFallbackResp {
            deleted: false,
            segments: out,
            next_seg_after_off,
        }))
    })
    .map_err(downcast_core_err)?
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamDeletedReq {
    pub stream_key: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamDeletedResp {
    pub deleted: bool,
}

/// `< 64 B` tombstone probe (`POST /__internal/stream-deleted`) invoked ONLY on R2 `NotFound` in
/// `map_object_miss` (`RFC-009` §6.1 `4A.2` #3).
pub fn do_stream_deleted<M: Meta>(
    meta: &M,
    req: &StreamDeletedReq,
) -> CoreResult<StreamDeletedResp> {
    let deleted = meta
        .read(|r| {
            let rt = r.tagged(QueryTag::TraceMeta);
            catalog::is_stream_deleted(&rt, &req.stream_key)
        })
        .map_err(downcast_core_err)?;
    Ok(StreamDeletedResp { deleted })
}

/// Host-testable [`ReadPinMeta`] adapter backed by the exact split-RPC handlers
/// (`do_stream_deleted`, `do_read_sealed_fallback`, `do_read_tail_chunk`), allowing native tests
/// to verify Edge's lazy async read-pin metadata seam with zero `PreloadedTailChunks`.
pub struct LocalSplitReadPinMeta<'a, M: Meta> {
    pub meta: &'a M,
}

impl<M: Meta> ReadPinMeta for LocalSplitReadPinMeta<'_, M> {
    async fn is_stream_deleted(&self, stream_key: &str) -> CoreResult<bool> {
        let resp = do_stream_deleted(
            self.meta,
            &StreamDeletedReq {
                stream_key: stream_key.to_owned(),
            },
        )?;
        Ok(resp.deleted)
    }

    async fn load_sealed_fallback(
        &self,
        pin: &ReadPin,
        c_start: u64,
        c_end: u64,
    ) -> CoreResult<Vec<SegmentRow>> {
        let mut all = Vec::new();
        let mut after_seg_off: Option<u64> = None;
        loop {
            let resp = do_read_sealed_fallback(
                self.meta,
                &ReadSealedFallbackReq {
                    stream_id: pin.stream_id,
                    stream_key: pin.stream_key.clone(),
                    start_off: c_start,
                    end_off: c_end,
                    after_seg_off,
                },
            )?;
            if resp.deleted {
                return Err(CoreError::NotFound(format!(
                    "stream {} deleted",
                    pin.stream_key
                )));
            }
            all.extend(resp.segments);
            if let Some(next) = resp.next_seg_after_off {
                after_seg_off = Some(next);
            } else {
                break;
            }
        }
        Ok(all)
    }

    async fn snapshot_inline_chunk(
        &self,
        pin: &ReadPin,
        chunk: &PinnedTailChunk,
        c_start: u64,
        c_end: u64,
    ) -> CoreResult<InlineChunkSnap> {
        let resp = do_read_tail_chunk(
            self.meta,
            &ReadTailChunkReq {
                stream_id: pin.stream_id,
                stream_key: pin.stream_key.clone(),
                start_off: chunk.start_off,
                end_off: Some(chunk.end_off),
                c_start: Some(c_start),
                c_end: Some(c_end),
            },
        )?;
        match resp {
            ReadTailChunkResp::Inline {
                bytes_b64,
                prior_lines,
            } => {
                let bytes = decode_b64_bytes(&bytes_b64, "invalid tail chunk b64")?;
                Ok(InlineChunkSnap::Inline { bytes, prior_lines })
            }
            ReadTailChunkResp::Deleted => Ok(InlineChunkSnap::Deleted),
            ReadTailChunkResp::MissingStream => Ok(InlineChunkSnap::MissingStream),
            ReadTailChunkResp::Sealed { segments } => {
                if !segments.is_empty() && segments_cover_range(&segments, c_start, c_end) {
                    Ok(InlineChunkSnap::Sealed(segments))
                } else {
                    let full = self.load_sealed_fallback(pin, c_start, c_end).await?;
                    Ok(InlineChunkSnap::Sealed(full))
                }
            }
        }
    }
}

/// Computes the maximum uncompressed span (`end_off - start_off`) across all segments and tail
/// chunks of a [`ReadPin`] (`RFC-009` §6.1 `4A.5`: pre-reserve export permits using uncompressed
/// spans, NEVER compressed `pjl_bytes`!).
pub fn pin_max_uncompressed_span(pin: &ReadPin) -> u64 {
    let seg_max = pin
        .segments
        .iter()
        .map(|s| {
            u64::try_from(s.end_off)
                .unwrap_or(0)
                .saturating_sub(u64::try_from(s.start_off).unwrap_or(0))
        })
        .max()
        .unwrap_or(0);
    let tail_max = pin
        .tail_chunks
        .iter()
        .map(|tc| tc.end_off.saturating_sub(tc.start_off))
        .max()
        .unwrap_or(0);
    let inline_max = pin
        .inline_tail
        .as_ref()
        .map_or(0, |b| u64::try_from(b.len()).unwrap_or(u64::MAX));
    seg_max.max(tail_max).max(inline_max)
}

/// Pre-reserves the export `MemPermit` BEFORE sending HTTP `200` using uncompressed span bounds
/// (`48 MiB` Owner / `72 MiB` non-Owner when `max(end_off - start_off) > 4 MiB`, else `8 MiB` /
/// `16 MiB`, `RFC-009` §6.1 `4A.5`).
pub fn acquire_export_permit(
    caps: &IsolateCaps,
    pin: &ReadPin,
) -> CoreResult<pika_core::mem_cap::MemPermit> {
    let redact = pin.scope != ReadScope::Owner;
    let op = if redact {
        MemOpClass::EdgePublicTwoPassRead
    } else {
        MemOpClass::EdgePagedRead
    };
    let mut permit = caps.try_acquire(op)?;
    let max_span = pin_max_uncompressed_span(pin);
    if max_span > 4 * 1024 * 1024 {
        let target = if redact {
            72 * 1024 * 1024
        } else {
            48 * 1024 * 1024
        };
        permit.try_upgrade_to(target)?;
    }
    Ok(permit)
}

/// Streams a pinned session's verbatim (Owner) or two-pass redacted (Public/Agent) NDJSON lines
/// directly in `EdgeWorker` using `PjlFrameCursor` without materializing `Vec<PjlLine>`.
#[allow(clippy::too_many_arguments)]
pub async fn worker_stream_session_ndjson<M: ReadPinMeta, O: Objects, Z: ZstdCodec, W: std::io::Write>(
    pin: &ReadPin,
    tail_cache: &M,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    footers: Option<&HashMap<String, PjlFooter>>,
    out: &mut W,
) -> CoreResult<usize> {
    // Every non-Owner scope (Public AND Agent) is session-scoped two-pass redacted, failing
    // closed with `ScopeLimitExceeded` (`RFC-009` §3.3); only Owner streams verbatim lines.
    let redact = pin.scope != ReadScope::Owner;
    let mut permit = acquire_export_permit(caps, pin)?;
    if redact {
        pika_core::read_pin::stream_two_pass_redacted_session(
            pin,
            tail_cache,
            objs,
            codec,
            clock,
            None,
            footers,
            Some(&mut permit),
            out,
            |_seq, w| {
                w.write_all(b"\n")
                    .map_err(|e| CoreError::Internal(e.into()))
            },
        )
        .await
    } else {
        let mut count = 0usize;
        pika_core::pjl_cursor::stream_pinned_lines(
            pin,
            tail_cache,
            objs,
            codec,
            clock,
            None,
            None,
            footers,
            Some(&mut permit),
            |_seq, _off, raw_line| {
                out.write_all(raw_line)
                    .map_err(|e| CoreError::Internal(e.into()))?;
                out.write_all(b"\n")
                    .map_err(|e| CoreError::Internal(e.into()))?;
                count += 1;
                Ok(())
            },
        )
        .await?;
        Ok(count)
    }
}

pub fn session_stream_key(session_id: &str) -> String {
    gc::session_stream_key(session_id)
}

// ============================================================================
// Split Edge Herder Run Detail RPCs (`herder-run-plan`, `herder-run-page`, `herder-run-doc`)
// ============================================================================

/// Maximum raw UTF-8 byte length returned by `POST /__internal/herder-run-doc` (`256 KiB`).
pub const DO_MAX_HERDER_DOC_BYTES: usize = 256 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HerderDocKind {
    Goal,
    Plan,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HerderRunDocReq {
    pub run_id: String,
    pub scope: ReadScope,
    pub kind: HerderDocKind,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HerderRunPlanReq {
    pub run_id: String,
    pub scope: ReadScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub req_start_seq: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub req_end_seq: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HerderRunPlanResp {
    pub run: RunSummary,
    pub rid: i64,
    pub has_goal: bool,
    pub has_plan: bool,
    pub steps: Vec<HerderStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_step_cursor: Option<(i64, String)>,
    pub total_events: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin: Option<ReadPin>,
    #[serde(default)]
    pub snapshot_end_seq: u32,
    #[serde(default)]
    pub pin_cursors: ReadPinCursors,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HerderRunPageReq {
    pub rid: i64,
    pub run_id: String,
    pub after_first_seq: i64,
    pub after_key: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HerderRunPageResp {
    pub steps: Vec<HerderStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_step_cursor: Option<(i64, String)>,
}

/// Page 1 metadata RPC for Edge `GET /api/{v1,node/agent}/herder/runs/:id`
/// (`<= DO_MAX_PRICED_PLAN_RPC_BYTES = 448 KiB` < `512 KiB` Edge RPC cap, `RFC-009` §6.1 `4A.5`).
/// Excludes `goal_md`/`plan_md` (fetched via raw UTF-8 `POST /__internal/herder-run-doc` ONLY when
/// `hasGoal`/`hasPlan` is true) and paginates `steps` via composite `(first_seq, key)` cursor.
pub fn do_herder_run_plan<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    req: &HerderRunPlanReq,
) -> Result<HerderRunPlanResp, ReadError> {
    if req.scope == ReadScope::Public {
        return Err(ReadError::not_found());
    }
    let now_ms = clock.now_ms();
    meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        let Some(row) = rt.query_opt(
            "SELECT run_id, node_id, repo, title, finished_status, verdict, started_at, last_at, \
             event_count, step_count, session_id, rid, (goal_md IS NOT NULL), (plan_md IS NOT NULL) \
             FROM herder_runs WHERE run_id = ?1",
            sql_params!(&req.run_id),
        )?
        else {
            return Ok(Err(ReadError::not_found()));
        };
        let total_events = row.get_i64(8)?;
        let rid = row.get_i64(11)?;
        let has_goal = row.get_i64(12)? != 0;
        let has_plan = row.get_i64(13)? != 0;
        let names = load_device_names_tx(&rt)?;
        let run = run_summary_from_row(&row, &names)?;
        if req.scope != ReadScope::Owner
            && let Some(ref s) = run.session_id
            && let Some(sess_sid) = rt.query_scalar::<i64>(
                "SELECT sid FROM sessions WHERE id = ?1",
                sql_params!(s),
            )?
            && is_session_hidden_tx(&rt, sess_sid, s)?
        {
            return Ok(Err(ReadError::not_found()));
        }

        let budget = DO_MAX_PRICED_PLAN_RPC_BYTES;
        let mut used = 1024usize + json_serialized_len(&run);

        // Paginate steps (composite `(first_seq, key)` cursor, `<= 200 KiB` slice so pin also gets room).
        let steps_budget = used.saturating_add(DO_MAX_PLAN_RPC_BYTES).min(budget);
        let sql_limit = i64::try_from(DO_MAX_SQL_LIMIT).unwrap_or(500);
        let step_rows = rt.query_map(
            "SELECT first_seq, key, id, role, status, task, label, phase, attempts, session_id, commit_sha, started_at, ended_at \
             FROM herder_steps WHERE rid = ?1 ORDER BY first_seq ASC, key ASC LIMIT ?2",
            sql_params!(rid, sql_limit),
            |sr| herder_step_from_row(&rt, &req.run_id, sr),
        )?;
        let fetched_steps = step_rows.len();
        let mut steps = Vec::new();
        let mut next_step_cursor: Option<(i64, String)> = None;
        let mut last_step_key: Option<(i64, String)> = None;
        for (first_seq, step) in step_rows {
            let item_len = json_serialized_len(&step) + 1;
            if used.saturating_add(item_len) > steps_budget && !steps.is_empty() {
                next_step_cursor = last_step_key.clone();
                break;
            }
            used = used.saturating_add(item_len);
            last_step_key = Some((first_seq, step.key.clone()));
            steps.push(step);
        }
        if next_step_cursor.is_none() && fetched_steps == DO_MAX_SQL_LIMIT {
            next_step_cursor = last_step_key;
        }

        // Acquire Page 1 of the herder stream's `ReadPin` inside the remaining shared budget.
        let stream_key = format!("herder:{}", req.run_id);
        let (pin, snapshot_end_seq, pin_cursors) = if catalog::is_stream_deleted(&rt, &stream_key)?
        {
            (None, 0, ReadPinCursors::default())
        } else if let Some(sr) = catalog::get_stream_by_key(&rt, &stream_key)? {
            let sid = u32::try_from(sr.id)
                .map_err(|_| anyhow!("stream id {} exceeds u32", sr.id))?;
            let sealed_len = u64::try_from(sr.sealed_len).unwrap_or(0);
            let sealed_seq = u32::try_from(sr.sealed_seq).unwrap_or(0);
            let snapshot_end_off = u64::try_from(sr.length).unwrap_or(0);
            let snapshot_end_seq = u32::try_from(sr.line_count.max(0)).unwrap_or(u32::MAX);
            let in_cursors = ReadPinCursors {
                next_tail_start_seq: Some(sealed_seq),
                ..ReadPinCursors::default()
            };
            let col = match fill_read_pin_collections(
                &rt,
                &PageCollectionInput {
                    stream_id: sr.id,
                    stream_kind: &sr.kind,
                    session_id: None,
                    scope: ReadScope::Owner,
                    initial_sealed_len: sealed_len,
                    snapshot_end_off,
                    snapshot_end_seq,
                    include_priced_chunks: false,
                    include_children: false,
                    req_start_seq: req.req_start_seq,
                    req_end_seq: req.req_end_seq,
                    max_inline_tail_bytes: engine_cfg.max_inline_tail_bytes,
                    is_page_one: true,
                    has_updates_summary: !steps.is_empty(),
                    budget_bytes: budget,
                    base_bytes: used + 256,
                },
                &in_cursors,
            ) {
                Ok(c) => c,
                Err(_) => return Ok(Err(ReadError::new(503, "read_unavailable"))),
            };
            let p = ReadPin {
                sid,
                stream_id: sr.id,
                stream_key: sr.key,
                scope: ReadScope::Owner,
                pin_deadline_ms: now_ms + engine_cfg.pin_ttl_ms,
                sealed_len,
                sealed_seq,
                snapshot_end_off,
                segments: col.segments,
                inline_tail: col.inline_tail,
                tail_chunks: col.tail_chunks,
                memory_calls: BTreeSet::new(),
                arena_calls: BTreeSet::new(),
            };
            (Some(p), snapshot_end_seq, col.cursors)
        } else {
            (None, 0, ReadPinCursors::default())
        };

        Ok(Ok(HerderRunPlanResp {
            run,
            rid,
            has_goal,
            has_plan,
            steps,
            next_step_cursor,
            total_events,
            pin,
            snapshot_end_seq,
            pin_cursors,
        }))
    })
    .map_err(ReadError::from_err)?
}

/// Paginated `herder_steps` continuation RPC (`POST /__internal/herder-run-page`,
/// `<= DO_MAX_PLAN_RPC_BYTES = 200 KiB`) using composite `(first_seq, key)` cursor.
pub fn do_herder_run_page<M: Meta>(
    meta: &M,
    req: &HerderRunPageReq,
) -> Result<HerderRunPageResp, ReadError> {
    let sql_limit = i64::try_from(DO_MAX_SQL_LIMIT).unwrap_or(500);
    meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        let step_rows = rt.query_map(
            "SELECT first_seq, key, id, role, status, task, label, phase, attempts, session_id, commit_sha, started_at, ended_at \
             FROM herder_steps \
             WHERE rid = ?1 AND (first_seq > ?2 OR (first_seq = ?2 AND key > ?3)) \
             ORDER BY first_seq ASC, key ASC LIMIT ?4",
            sql_params!(req.rid, req.after_first_seq, &req.after_key, sql_limit),
            |sr| herder_step_from_row(&rt, &req.run_id, sr),
        )?;
        let fetched = step_rows.len();
        let mut steps = Vec::new();
        let mut used = 256usize;
        let mut next_step_cursor: Option<(i64, String)> = None;
        let mut last_key: Option<(i64, String)> = None;
        for (first_seq, step) in step_rows {
            let item_len = json_serialized_len(&step) + 1;
            if used.saturating_add(item_len) > DO_MAX_PLAN_RPC_BYTES && !steps.is_empty() {
                next_step_cursor = last_key.clone();
                break;
            }
            used = used.saturating_add(item_len);
            last_key = Some((first_seq, step.key.clone()));
            steps.push(step);
        }
        if next_step_cursor.is_none() && fetched == DO_MAX_SQL_LIMIT {
            next_step_cursor = last_key;
        }
        Ok(HerderRunPageResp {
            steps,
            next_step_cursor,
        })
    })
    .map_err(ReadError::from_err)
}

/// Raw UTF-8 `text/plain` `goal_md` / `plan_md` document RPC (`POST /__internal/herder-run-doc`,
/// capped at `256 KiB` with zero JSON-escaping inflation, `RFC-009` §6.1 `4A.5`).
pub fn do_herder_run_doc<M: Meta>(
    meta: &M,
    req: &HerderRunDocReq,
) -> Result<Option<String>, ReadError> {
    if req.scope == ReadScope::Public {
        return Err(ReadError::not_found());
    }
    let col = match req.kind {
        HerderDocKind::Goal => "goal_md",
        HerderDocKind::Plan => "plan_md",
    };
    meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        let sql = format!("SELECT {col}, session_id FROM herder_runs WHERE run_id = ?1");
        let Some(row) = rt.query_opt(&sql, sql_params!(&req.run_id))? else {
            return Ok(Err(ReadError::not_found()));
        };
        let doc = row.get_opt_str(0)?.map(str::to_owned);
        let session_id = row.get_opt_str(1)?.map(str::to_owned);
        if req.scope != ReadScope::Owner
            && let Some(ref s) = session_id
            && let Some(sess_sid) = rt.query_scalar::<i64>(
                "SELECT sid FROM sessions WHERE id = ?1",
                sql_params!(s),
            )?
            && is_session_hidden_tx(&rt, sess_sid, s)?
        {
            return Ok(Err(ReadError::not_found()));
        }
        if let Some(ref d) = doc
            && d.len() > DO_MAX_HERDER_DOC_BYTES
        {
            return Ok(Err(ReadError::with_message(
                413,
                "payload_too_large",
                format!("herder {col} exceeds 256 KiB cap"),
            )));
        }
        Ok(Ok(doc))
    })
    .map_err(ReadError::from_err)?
}

/// Assembled split-RPC Herder run plan ready for `handle_herder_run_detail_bytes_with_pin`.
pub struct AssembledHerderRunPlan {
    pub run: RunSummary,
    pub goal: Option<String>,
    pub plan: Option<String>,
    pub steps: Vec<HerderStep>,
    pub total_events: i64,
    pub pin: Option<ReadPin>,
}

/// Host-testable paginated Herder run plan assembler driving `herder-run-plan`,
/// `herder-run-page`, `read-pin-page` (with `<= 2` `PinStale` retries), and `herder-run-doc`.
pub fn assemble_paginated_herder_run_plan<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    req: &HerderRunPlanReq,
) -> Result<AssembledHerderRunPlan, ReadError> {
    for _attempt in 0..=2 {
        let first = do_herder_run_plan(engine_cfg, meta, clock, req)?;
        let mut steps = first.steps;
        let mut step_cursor = first.next_step_cursor;
        while let Some((after_first_seq, after_key)) = step_cursor {
            let page = do_herder_run_page(
                meta,
                &HerderRunPageReq {
                    rid: first.rid,
                    run_id: req.run_id.clone(),
                    after_first_seq,
                    after_key,
                },
            )?;
            steps.extend(page.steps);
            step_cursor = page.next_step_cursor;
        }

        let mut stale = false;
        let pin = if let Some(pin0) = first.pin {
            if !first.pin_cursors.has_more() {
                Some(pin0)
            } else {
                let mut cursors = first.pin_cursors;
                let mut merger = PaginatedPinMerger::new(pin0, Vec::new(), Vec::new())
                    .map_err(|e| map_read_core_error(&e))?;
                while cursors.has_more() {
                    let page_req = ReadPinPageReq {
                        stream_id: merger.pin.stream_id,
                        stream_key: merger.pin.stream_key.clone(),
                        session_id: None,
                        scope: ReadScope::Owner,
                        initial_sealed_len: merger.pin.sealed_len,
                        snapshot_end_off: merger.pin.snapshot_end_off,
                        snapshot_end_seq: first.snapshot_end_seq,
                        include_priced_chunks: false,
                        initial_price_gen: 0,
                        include_children: false,
                        req_start_seq: req.req_start_seq,
                        req_end_seq: req.req_end_seq,
                        cursors,
                    };
                    match do_read_pin_page(engine_cfg, meta, &page_req)
                        .map_err(|e| map_read_core_error(&e))?
                    {
                        ReadPinPageOutcome::PinStale => {
                            stale = true;
                            break;
                        }
                        ReadPinPageOutcome::Page(page) => {
                            cursors = page.cursors.clone();
                            merger
                                .push_page(page)
                                .map_err(|e| map_read_core_error(&e))?;
                        }
                    }
                }
                if stale {
                    None
                } else {
                    let (finished_pin, _, _) =
                        merger.finish().map_err(|e| map_read_core_error(&e))?;
                    Some(finished_pin)
                }
            }
        } else {
            None
        };

        if stale {
            continue;
        }

        let goal = if first.has_goal {
            do_herder_run_doc(
                meta,
                &HerderRunDocReq {
                    run_id: req.run_id.clone(),
                    scope: req.scope,
                    kind: HerderDocKind::Goal,
                },
            )?
        } else {
            None
        };
        let plan = if first.has_plan {
            do_herder_run_doc(
                meta,
                &HerderRunDocReq {
                    run_id: req.run_id.clone(),
                    scope: req.scope,
                    kind: HerderDocKind::Plan,
                },
            )?
        } else {
            None
        };

        return Ok(AssembledHerderRunPlan {
            run: first.run,
            goal,
            plan,
            steps,
            total_events: first.total_events,
            pin,
        });
    }
    Err(ReadError::new(503, "read_unavailable"))
}

/// Owned `'static` pull cursor for streaming NDJSON export (`worker::Response::from_stream`,
/// `RFC-009` §6.1 `4A.5`):
/// - Pre-reserves `MemPermit` BEFORE HTTP `200` using uncompressed spans (`48 MiB` Owner /
///   `72 MiB` non-Owner when `max(end_off - start_off) > 4 MiB`).
/// - For non-Owner scopes, runs Pass 1 (`PikaScope::discover`) to completion BEFORE returning `Ok`
///   (preserving `503 scope_limit_exceeded` BEFORE HTTP `200`!).
/// - Yields `<= 256 KiB` Owner slices (NEVER an entire `32 MiB` `Vec`) or `<= 64 KiB` non-Owner
///   pull-redacted chunks from `JsonScrubCursor<OwnedPikaOmitMemoryHook>`.
/// - Holds `MemPermit` until EOF or stream drop/cancel.
pub struct PinnedSessionPullCursor<M, O, Z, C> {
    pin: ReadPin,
    meta: M,
    objs: O,
    codec: Z,
    clock: C,
    permit: MemPermit,
    redact: bool,
    scope: PikaScope<'static>,
    hook: OwnedPikaOmitMemoryHook,
    phase: ExportPullPhase,
}

enum ExportPullPhase {
    /// Iterating `pin.segments[seg_idx]`
    Sealed {
        seg_idx: usize,
        cursor: Option<PjlFrameCursor>,
        active: Option<ActiveFrameState>,
    },
    /// Iterating `pin.inline_tail`
    InlineTail {
        pos: usize,
        active_line: Option<ActiveInlineLine>,
    },
    /// Iterating `pin.tail_chunks[chunk_idx]`
    TailChunks {
        chunk_idx: usize,
        mode: Option<TailChunkMode>,
    },
    Done,
}

enum TailChunkMode {
    Staged {
        stg_key: String,
        c_lo: u64,
        c_hi: u64,
        last_emitted_end_off: Option<u64>,
        cursor: PjlFrameCursor,
        active: Option<ActiveFrameState>,
    },
    InlineBytes {
        bytes: Vec<u8>,
        pos: usize,
        active_line: Option<ActiveInlineLine>,
    },
    FallbackSegs {
        segs: Vec<SegmentRow>,
        seg_idx: usize,
        c_lo: u64,
        c_hi: u64,
        cursor: Option<PjlFrameCursor>,
        active: Option<ActiveFrameState>,
    },
}

enum ActiveFrameState {
    OwnerRaw {
        frame: PjlDecodedFrame,
        raw_pos: usize,
    },
    RedactedLines {
        frame: PjlDecodedFrame,
        line_idx: usize,
        line_cursor: Option<JsonScrubCursor<OwnedPikaOmitMemoryHook>>,
        need_newline: bool,
    },
}

struct ActiveInlineLine {
    line: String,
    cursor: JsonScrubCursor<OwnedPikaOmitMemoryHook>,
    need_newline: bool,
}

/// Owner chunk slice cap (`256 KiB` — prevents V8 `Uint8Array` `+32 MiB` doubling).
pub const EXPORT_OWNER_CHUNK_BYTES: usize = 256 * 1024;
/// Non-Owner pull redactor chunk cap (`64 KiB`).
pub const EXPORT_REDACTED_CHUNK_BYTES: usize = 64 * 1024;

impl<M, O, Z, C> PinnedSessionPullCursor<M, O, Z, C>
where
    M: ReadPinMeta,
    O: Objects,
    Z: ZstdCodec,
    C: Clock,
{
    /// Pre-reserves `MemPermit` using uncompressed spans and (for non-Owner) runs Pass 1 discovery
    /// to completion BEFORE returning `Ok` (so `503 mem_pool_busy` / `503 scope_limit_exceeded`
    /// always fire BEFORE HTTP `200` headers are sent!).
    pub async fn prepare(
        pin: ReadPin,
        meta: M,
        objs: O,
        codec: Z,
        clock: C,
        caps: &IsolateCaps,
    ) -> CoreResult<Self> {
        let redact = pin.scope != ReadScope::Owner;
        let mut permit = acquire_export_permit(caps, &pin)?;
        let mut scope = PikaScope::new();

        if redact {
            let mut max_line_len = 0usize;
            stream_pinned_lines(
                &pin,
                &meta,
                &objs,
                &codec,
                &clock,
                None,
                None,
                None,
                Some(&mut permit),
                |_seq, _off, bytes| {
                    max_line_len = max_line_len.max(bytes.len());
                    let line = std::str::from_utf8(bytes)
                        .map_err(|e| CoreError::BadRequest(format!("invalid utf8 line: {e}")))?;
                    scope.discover(line)
                },
            )
            .await?;
            scope.check_limit()?;
            if max_line_len > 4 * 1024 * 1024 {
                permit.try_upgrade_to(72 * 1024 * 1024)?;
            }
        }

        let hook = OwnedPikaOmitMemoryHook::with_arena(
            Arc::new(pin.memory_calls.clone()),
            Arc::new(pin.arena_calls.clone()),
        );
        let phase = if pin.sealed_len > 0 && !pin.segments.is_empty() {
            ExportPullPhase::Sealed {
                seg_idx: 0,
                cursor: None,
                active: None,
            }
        } else if pin.snapshot_end_off > pin.sealed_len {
            if pin.inline_tail.is_some() {
                ExportPullPhase::InlineTail {
                    pos: 0,
                    active_line: None,
                }
            } else {
                ExportPullPhase::TailChunks {
                    chunk_idx: 0,
                    mode: None,
                }
            }
        } else {
            ExportPullPhase::Done
        };

        Ok(Self {
            pin,
            meta,
            objs,
            codec,
            clock,
            permit,
            redact,
            scope,
            hook,
            phase,
        })
    }

    pub fn held_permit_bytes(&self) -> usize {
        self.permit.bytes()
    }

    fn check_deadline(&self) -> CoreResult<()> {
        if self.clock.now_ms() > self.pin.pin_deadline_ms {
            return Err(CoreError::ServiceUnavailable(
                "read pin expired past deadline".to_owned(),
            ));
        }
        Ok(())
    }

    fn make_active_frame(&self, frame: PjlDecodedFrame) -> ActiveFrameState {
        if self.redact {
            ActiveFrameState::RedactedLines {
                frame,
                line_idx: 0,
                line_cursor: None,
                need_newline: false,
            }
        } else {
            ActiveFrameState::OwnerRaw { frame, raw_pos: 0 }
        }
    }

    fn poll_active_frame(
        &self,
        active: &mut ActiveFrameState,
    ) -> CoreResult<Option<(Vec<u8>, Option<u64>)>> {
        match active {
            ActiveFrameState::OwnerRaw { frame, raw_pos } => {
                let raw = frame.raw_bytes();
                if *raw_pos >= raw.len() {
                    return Ok(None);
                }
                let end = (*raw_pos + EXPORT_OWNER_CHUNK_BYTES).min(raw.len());
                let slice = raw[*raw_pos..end].to_vec();
                *raw_pos = end;
                let done_end_off = if *raw_pos >= raw.len() {
                    frame
                        .spans()
                        .last()
                        .map(|s| s.offset.saturating_add((s.end - s.start) as u64 + 1))
                } else {
                    None
                };
                Ok(Some((slice, done_end_off)))
            }
            ActiveFrameState::RedactedLines {
                frame,
                line_idx,
                line_cursor,
                need_newline,
            } => loop {
                if *need_newline {
                    *need_newline = false;
                    let end_off = frame
                        .spans()
                        .get(*line_idx)
                        .map(|s| s.offset.saturating_add((s.end - s.start) as u64 + 1));
                    *line_idx += 1;
                    return Ok(Some((b"\n".to_vec(), end_off)));
                }
                let Some((_, _, slice)) = frame.line_bytes(*line_idx) else {
                    return Ok(None);
                };
                let line_str = std::str::from_utf8(slice)
                    .map_err(|e| CoreError::BadRequest(format!("invalid utf8 line: {e}")))?;
                if line_cursor.is_none() {
                    let cur = self
                        .scope
                        .new_json_scrub_cursor(line_str, &self.hook, true)?;
                    *line_cursor = Some(cur);
                }
                let cur = line_cursor.as_mut().unwrap();
                match self.scope.next_json_scrub_chunk(
                    cur,
                    line_str,
                    &self.hook,
                    EXPORT_REDACTED_CHUNK_BYTES,
                )? {
                    Some(mut chunk) => {
                        if chunk.len() < EXPORT_REDACTED_CHUNK_BYTES {
                            // Try peeking whether cursor finished cleanly to coalesce `\n`?
                            // Keeping `\n` explicit guarantees `<= 64 KiB` bound strictly.
                            let _ = &mut chunk;
                        }
                        return Ok(Some((chunk, None)));
                    }
                    None => {
                        *line_cursor = None;
                        *need_newline = true;
                    }
                }
            },
        }
    }

    fn poll_inline_bytes(
        &self,
        bytes: &[u8],
        pos: &mut usize,
        active_line: &mut Option<ActiveInlineLine>,
    ) -> CoreResult<Option<Vec<u8>>> {
        if !self.redact {
            if *pos >= bytes.len() {
                return Ok(None);
            }
            let end = (*pos + EXPORT_OWNER_CHUNK_BYTES).min(bytes.len());
            let slice = bytes[*pos..end].to_vec();
            *pos = end;
            return Ok(Some(slice));
        }
        loop {
            if let Some(al) = active_line.as_mut() {
                if al.need_newline {
                    *active_line = None;
                    return Ok(Some(b"\n".to_vec()));
                }
                match self.scope.next_json_scrub_chunk(
                    &mut al.cursor,
                    &al.line,
                    &self.hook,
                    EXPORT_REDACTED_CHUNK_BYTES,
                )? {
                    Some(chunk) => return Ok(Some(chunk)),
                    None => {
                        al.need_newline = true;
                    }
                }
            }
            if *pos >= bytes.len() {
                return Ok(None);
            }
            let Some(nl_rel) = bytes[*pos..].iter().position(|&b| b == b'\n') else {
                return Err(CoreError::StorageInconsistency(
                    "inline tail missing newline delimiter".to_owned(),
                ));
            };
            let line_bytes = &bytes[*pos..*pos + nl_rel];
            *pos += nl_rel + 1;
            let line = std::str::from_utf8(line_bytes)
                .map_err(|e| CoreError::BadRequest(format!("invalid utf8 line: {e}")))?
                .to_owned();
            let cursor = self.scope.new_json_scrub_cursor(&line, &self.hook, true)?;
            *active_line = Some(ActiveInlineLine {
                line,
                cursor,
                need_newline: false,
            });
        }
    }

    async fn open_segment_cursor(
        &self,
        seg: &SegmentRow,
        off_lo: u64,
        off_hi: u64,
    ) -> CoreResult<PjlFrameCursor> {
        let size = match self.objs.head_size(&seg.object).await {
            Ok(s) => s,
            Err(pika_core::ObjectsError::NotFound(m)) => {
                if self.meta.is_stream_deleted(&self.pin.stream_key).await? {
                    return Err(CoreError::NotFound(format!(
                        "stream {} deleted",
                        self.pin.stream_key
                    )));
                }
                return Err(CoreError::ServiceUnavailable(format!("object missing: {m}")));
            }
            Err(e) => return Err(CoreError::from(e)),
        };
        let footer = match fetch_pjl_footer(&self.objs, &seg.object, size).await {
            Ok(f) => f,
            Err(pika_core::StoreError::NotFound(m)) => {
                if self.meta.is_stream_deleted(&self.pin.stream_key).await? {
                    return Err(CoreError::NotFound(format!(
                        "stream {} deleted",
                        self.pin.stream_key
                    )));
                }
                return Err(CoreError::ServiceUnavailable(format!("object missing: {m}")));
            }
            Err(e) => return Err(CoreError::from(e)),
        };
        Ok(PjlFrameCursor::from_footer(seg.object.clone(), footer).with_offset_range(off_lo, off_hi))
    }

    /// Pulls the next chunk (`<= 256 KiB` Owner, `<= 64 KiB` non-Owner) or `Ok(None)` at EOF.
    pub async fn next_chunk(&mut self) -> CoreResult<Option<Vec<u8>>> {
        loop {
            self.check_deadline()?;
            match std::mem::replace(&mut self.phase, ExportPullPhase::Done) {
                ExportPullPhase::Done => return Ok(None),
                ExportPullPhase::Sealed {
                    mut seg_idx,
                    mut cursor,
                    mut active,
                } => {
                    if let Some(ref mut act) = active {
                        if let Some((chunk, _)) = self.poll_active_frame(act)? {
                            self.phase = ExportPullPhase::Sealed {
                                seg_idx,
                                cursor,
                                active,
                            };
                            return Ok(Some(chunk));
                        }
                        let _ = active;
                    }
                    if let Some(ref mut cur) = cursor {
                        match cur
                            .next_frame(&self.objs, &self.codec, Some(&mut self.permit))
                            .await
                        {
                            Ok(Some(frame)) => {
                                let act = self.make_active_frame(frame);
                                self.phase = ExportPullPhase::Sealed {
                                    seg_idx,
                                    cursor,
                                    active: Some(act),
                                };
                                continue;
                            }
                            Ok(None) => {
                                seg_idx += 1;
                            }
                            Err(CoreError::NotFound(m)) => {
                                if self.meta.is_stream_deleted(&self.pin.stream_key).await? {
                                    return Err(CoreError::NotFound(format!(
                                        "stream {} deleted",
                                        self.pin.stream_key
                                    )));
                                }
                                return Err(CoreError::ServiceUnavailable(format!(
                                    "object missing: {m}"
                                )));
                            }
                            Err(e) => return Err(e),
                        }
                    }
                    if seg_idx < self.pin.segments.len() {
                        let seg = &self.pin.segments[seg_idx];
                        let cur = self
                            .open_segment_cursor(seg, 0, self.pin.sealed_len)
                            .await?;
                        self.phase = ExportPullPhase::Sealed {
                            seg_idx,
                            cursor: Some(cur),
                            active: None,
                        };
                        continue;
                    }
                    // Transition to unsealed tail
                    if self.pin.snapshot_end_off > self.pin.sealed_len {
                        if self.pin.inline_tail.is_some() {
                            self.phase = ExportPullPhase::InlineTail {
                                pos: 0,
                                active_line: None,
                            };
                        } else {
                            self.phase = ExportPullPhase::TailChunks {
                                chunk_idx: 0,
                                mode: None,
                            };
                        }
                        continue;
                    }
                    self.phase = ExportPullPhase::Done;
                    return Ok(None);
                }
                ExportPullPhase::InlineTail {
                    mut pos,
                    mut active_line,
                } => {
                    let bytes = self.pin.inline_tail.as_deref().unwrap_or(&[]);
                    if let Some(chunk) =
                        self.poll_inline_bytes(bytes, &mut pos, &mut active_line)?
                    {
                        self.phase = ExportPullPhase::InlineTail { pos, active_line };
                        return Ok(Some(chunk));
                    }
                    self.phase = ExportPullPhase::Done;
                    return Ok(None);
                }
                ExportPullPhase::TailChunks {
                    mut chunk_idx,
                    mut mode,
                } => {
                    if let Some(m) = mode.take() {
                        match m {
                            TailChunkMode::InlineBytes {
                                bytes,
                                mut pos,
                                mut active_line,
                            } => {
                                if let Some(chunk) =
                                    self.poll_inline_bytes(&bytes, &mut pos, &mut active_line)?
                                {
                                    self.phase = ExportPullPhase::TailChunks {
                                        chunk_idx,
                                        mode: Some(TailChunkMode::InlineBytes {
                                            bytes,
                                            pos,
                                            active_line,
                                        }),
                                    };
                                    return Ok(Some(chunk));
                                }
                                chunk_idx += 1;
                            }
                            TailChunkMode::Staged {
                                stg_key,
                                c_lo,
                                c_hi,
                                mut last_emitted_end_off,
                                mut cursor,
                                mut active,
                            } => {
                                if let Some(ref mut act) = active {
                                    if let Some((chunk, done_end)) = self.poll_active_frame(act)? {
                                        if let Some(e) = done_end {
                                            last_emitted_end_off = Some(e);
                                        }
                                        self.phase = ExportPullPhase::TailChunks {
                                            chunk_idx,
                                            mode: Some(TailChunkMode::Staged {
                                                stg_key,
                                                c_lo,
                                                c_hi,
                                                last_emitted_end_off,
                                                cursor,
                                                active,
                                            }),
                                        };
                                        return Ok(Some(chunk));
                                    }
                                    let _ = active;
                                }
                                match cursor
                                    .next_frame(&self.objs, &self.codec, Some(&mut self.permit))
                                    .await
                                {
                                    Ok(Some(frame)) => {
                                        let act = self.make_active_frame(frame);
                                        self.phase = ExportPullPhase::TailChunks {
                                            chunk_idx,
                                            mode: Some(TailChunkMode::Staged {
                                                stg_key,
                                                c_lo,
                                                c_hi,
                                                last_emitted_end_off,
                                                cursor,
                                                active: Some(act),
                                            }),
                                        };
                                        continue;
                                    }
                                    Ok(None) => {
                                        chunk_idx += 1;
                                    }
                                    Err(CoreError::NotFound(_)) => {
                                        let next_lo = last_emitted_end_off
                                            .map_or(c_lo, |e| e.max(c_lo));
                                        if next_lo < c_hi {
                                            let segs = self
                                                .meta
                                                .load_sealed_fallback(&self.pin, next_lo, c_hi)
                                                .await?;
                                            if segs.is_empty()
                                                || !segments_cover_range(&segs, next_lo, c_hi)
                                            {
                                                return Err(CoreError::ServiceUnavailable(format!(
                                                    "sealed fallback coverage gap for {stg_key} [{next_lo}, {c_hi})"
                                                )));
                                            }
                                            self.phase = ExportPullPhase::TailChunks {
                                                chunk_idx,
                                                mode: Some(TailChunkMode::FallbackSegs {
                                                    segs,
                                                    seg_idx: 0,
                                                    c_lo: next_lo,
                                                    c_hi,
                                                    cursor: None,
                                                    active: None,
                                                }),
                                            };
                                            continue;
                                        }
                                        chunk_idx += 1;
                                    }
                                    Err(e) => return Err(e),
                                }
                            }
                            TailChunkMode::FallbackSegs {
                                segs,
                                mut seg_idx,
                                c_lo,
                                c_hi,
                                mut cursor,
                                mut active,
                            } => {
                                if let Some(ref mut act) = active {
                                    if let Some((chunk, _)) = self.poll_active_frame(act)? {
                                        self.phase = ExportPullPhase::TailChunks {
                                            chunk_idx,
                                            mode: Some(TailChunkMode::FallbackSegs {
                                                segs,
                                                seg_idx,
                                                c_lo,
                                                c_hi,
                                                cursor,
                                                active,
                                            }),
                                        };
                                        return Ok(Some(chunk));
                                    }
                                    let _ = active;
                                }
                                if let Some(ref mut cur) = cursor {
                                    match cur
                                        .next_frame(&self.objs, &self.codec, Some(&mut self.permit))
                                        .await
                                    {
                                        Ok(Some(frame)) => {
                                            let act = self.make_active_frame(frame);
                                            self.phase = ExportPullPhase::TailChunks {
                                                chunk_idx,
                                                mode: Some(TailChunkMode::FallbackSegs {
                                                    segs,
                                                    seg_idx,
                                                    c_lo,
                                                    c_hi,
                                                    cursor,
                                                    active: Some(act),
                                                }),
                                            };
                                            continue;
                                        }
                                        Ok(None) => {
                                            seg_idx += 1;
                                        }
                                        Err(CoreError::NotFound(m)) => {
                                            if self
                                                .meta
                                                .is_stream_deleted(&self.pin.stream_key)
                                                .await?
                                            {
                                                return Err(CoreError::NotFound(format!(
                                                    "stream {} deleted",
                                                    self.pin.stream_key
                                                )));
                                            }
                                            return Err(CoreError::ServiceUnavailable(format!(
                                                "object missing: {m}"
                                            )));
                                        }
                                        Err(e) => return Err(e),
                                    }
                                }
                                if seg_idx < segs.len() {
                                    let cur = self
                                        .open_segment_cursor(&segs[seg_idx], c_lo, c_hi)
                                        .await?;
                                    self.phase = ExportPullPhase::TailChunks {
                                        chunk_idx,
                                        mode: Some(TailChunkMode::FallbackSegs {
                                            segs,
                                            seg_idx,
                                            c_lo,
                                            c_hi,
                                            cursor: Some(cur),
                                            active: None,
                                        }),
                                    };
                                    continue;
                                }
                                chunk_idx += 1;
                            }
                        }
                    }

                    if chunk_idx >= self.pin.tail_chunks.len() {
                        self.phase = ExportPullPhase::Done;
                        return Ok(None);
                    }
                    let tc = self.pin.tail_chunks[chunk_idx].clone();
                    let c_lo = tc.start_off.max(self.pin.sealed_len);
                    let c_hi = tc.end_off.min(self.pin.snapshot_end_off);
                    if c_hi <= c_lo {
                        self.phase = ExportPullPhase::TailChunks {
                            chunk_idx: chunk_idx + 1,
                            mode: None,
                        };
                        continue;
                    }

                    if let Some(stg_key) = tc.staged_object {
                        match PjlFrameCursor::open(&self.objs, stg_key.clone()).await {
                            Ok(cur) => {
                                let cur = cur.with_offset_range(c_lo, c_hi);
                                self.phase = ExportPullPhase::TailChunks {
                                    chunk_idx,
                                    mode: Some(TailChunkMode::Staged {
                                        stg_key,
                                        c_lo,
                                        c_hi,
                                        last_emitted_end_off: None,
                                        cursor: cur,
                                        active: None,
                                    }),
                                };
                            }
                            Err(CoreError::NotFound(_)) => {
                                let segs = self
                                    .meta
                                    .load_sealed_fallback(&self.pin, c_lo, c_hi)
                                    .await?;
                                if segs.is_empty() || !segments_cover_range(&segs, c_lo, c_hi) {
                                    return Err(CoreError::ServiceUnavailable(format!(
                                        "sealed fallback coverage gap for {stg_key} [{c_lo}, {c_hi})"
                                    )));
                                }
                                self.phase = ExportPullPhase::TailChunks {
                                    chunk_idx,
                                    mode: Some(TailChunkMode::FallbackSegs {
                                        segs,
                                        seg_idx: 0,
                                        c_lo,
                                        c_hi,
                                        cursor: None,
                                        active: None,
                                    }),
                                };
                            }
                            Err(e) => return Err(e),
                        }
                    } else {
                        match self
                            .meta
                            .snapshot_inline_chunk(&self.pin, &tc, c_lo, c_hi)
                            .await?
                        {
                            InlineChunkSnap::Inline { bytes, .. } => {
                                self.phase = ExportPullPhase::TailChunks {
                                    chunk_idx,
                                    mode: Some(TailChunkMode::InlineBytes {
                                        bytes,
                                        pos: 0,
                                        active_line: None,
                                    }),
                                };
                            }
                            InlineChunkSnap::Deleted => {
                                return Err(CoreError::NotFound(format!(
                                    "stream {} deleted",
                                    self.pin.stream_key
                                )));
                            }
                            InlineChunkSnap::MissingStream => {
                                return Err(CoreError::ServiceUnavailable(format!(
                                    "stream {} missing while streaming inline tail",
                                    self.pin.stream_key
                                )));
                            }
                            InlineChunkSnap::Sealed(segs) => {
                                if segs.is_empty() || !segments_cover_range(&segs, c_lo, c_hi) {
                                    return Err(CoreError::ServiceUnavailable(format!(
                                        "sealed fallback coverage gap for inline chunk [{c_lo}, {c_hi})"
                                    )));
                                }
                                self.phase = ExportPullPhase::TailChunks {
                                    chunk_idx,
                                    mode: Some(TailChunkMode::FallbackSegs {
                                        segs,
                                        seg_idx: 0,
                                        c_lo,
                                        c_hi,
                                        cursor: None,
                                        active: None,
                                    }),
                                };
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Ensures `BTreeSet` stays imported if needed for future helpers.
#[allow(dead_code)]
fn _keep_btreeset_import(_: &BTreeSet<String>) {}
