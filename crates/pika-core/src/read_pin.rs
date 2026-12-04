use std::collections::{BTreeSet, HashMap};

use anyhow::anyhow;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::catalog::{self, SegmentRow};
use crate::fold::{
    CONTEXT_SNAPSHOT_CUSTOM_TYPE, MEMORY_CUSTOM_TYPE, REPORT_TYPE, SUMMARY_CHARS, TITLE_CHARS,
    USER_TEXT_CHARS, is_memory_tool, nested_memory,
};
use crate::pjl::{PjlFooter, PjlLine, fetch_pjl_footer, read_pjl_range};
use crate::redact::{Scope, scrub_content, scrub_text};
use crate::seal::tool_summary_from_value;
use crate::traits::{Clock, Meta, MetaRead, Objects, SqlVal, ZstdCodec};
use crate::util::{cut_chars, parse_json_lenient};
use crate::{CoreError, CoreResult, EngineConfig, ObjectsError};

pub const OMITTED_RESULT: &str = "[memory tool result omitted]";
pub const OMITTED_SECTION: &str = "[memory omitted]";
pub const MAX_STRING_CHARS: usize = 65_536;
pub const PUBLIC_USER_TEXT_CHARS: usize = 200;
pub const PUBLIC_SUMMARY_CHARS: usize = SUMMARY_CHARS;
pub const MAX_REPORTS: usize = 50;
pub const TICKET_ID_MAX: i64 = 1_000_000_000;
pub const TICKET_TITLE_CHARS: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReadScope {
    Owner,
    Public,
    Agent,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PinnedTailChunk {
    pub start_off: u64,
    pub end_off: u64,
    pub staged_object: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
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
    pub inline_tail: Option<Vec<u8>>,
    pub tail_chunks: Vec<PinnedTailChunk>,
    pub memory_calls: BTreeSet<String>,
}

fn segments_cover_range(segs: &[SegmentRow], start: u64, end: u64) -> bool {
    if end <= start {
        return true;
    }
    let mut covered = start;
    for seg in segs {
        let Ok(s) = u64::try_from(seg.start_off) else {
            return false;
        };
        let Ok(e) = u64::try_from(seg.end_off) else {
            return false;
        };
        if e <= covered {
            continue;
        }
        if s > covered {
            return false;
        }
        covered = covered.max(e);
        if covered >= end {
            return true;
        }
    }
    covered >= end
}

fn tail_chunks_cover_range(rows: &[catalog::TailChunkRow], start: u64, end: u64) -> bool {
    if end <= start {
        return true;
    }
    let mut covered = start;
    for tc in rows {
        let Ok(s) = u64::try_from(tc.start_off) else {
            return false;
        };
        let Ok(e) = u64::try_from(tc.end_off) else {
            return false;
        };
        if e <= covered {
            continue;
        }
        if s > covered {
            return false;
        }
        covered = covered.max(e);
        if covered >= end {
            return true;
        }
    }
    covered >= end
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

    if scope == ReadScope::Public && sr.kind == "session" {
        let published = catalog::get_published_projects(r)?;
        let row = r.query_opt(
            "SELECT project, project_key, EXISTS(SELECT 1 FROM session_hidden WHERE sid = ?1)
             FROM sessions WHERE sid = ?1",
            &[SqlVal::Int(sr.id)],
        )?;
        let visible = match row {
            Some(r) => {
                let project = r.get_opt_str(0)?.map(str::to_owned);
                let project_key = r.get_opt_str(1)?.map(str::to_owned);
                let hidden = r.get_bool(2)?;
                !hidden
                    && catalog::is_session_published(
                        &published,
                        project_key.as_deref(),
                        project.as_deref(),
                    )
            }
            None => false,
        };
        if !visible {
            return Err(CoreError::NotFound(format!(
                "stream {stream_key} is not publicly visible"
            )));
        }
    }

    let sealed_len = u64::try_from(sr.sealed_len)?;
    let sealed_seq = u32::try_from(sr.sealed_seq)?;
    let snapshot_end_off = u64::try_from(sr.length)?;

    let segments = if sealed_len > 0 {
        catalog::list_segments_covering(r, sr.id, 0, sr.sealed_len)?
    } else {
        Vec::new()
    };

    let tail_rows = if snapshot_end_off > sealed_len {
        let rows = catalog::list_tail_chunks_range(r, sr.id, sr.sealed_len, sr.length)?;
        if !tail_chunks_cover_range(&rows, sealed_len, snapshot_end_off) {
            return Err(CoreError::ServiceUnavailable(format!(
                "stream {stream_key} tail_chunks do not cover [{sealed_len}, {snapshot_end_off})"
            )));
        }
        rows
    } else {
        Vec::new()
    };

    let all_inline = !tail_rows.is_empty()
        && tail_rows
            .iter()
            .all(|tc| tc.staged_object.is_none() && tc.inline_bytes.is_some());
    let total_inline_bytes: usize = tail_rows
        .iter()
        .filter_map(|tc| tc.inline_bytes.as_ref().map(Vec::len))
        .sum();

    let expected_tail_len = snapshot_end_off.saturating_sub(sealed_len);
    let inline_tail = if snapshot_end_off > sealed_len
        && all_inline
        && total_inline_bytes < cfg.max_inline_tail_bytes
        && u64::try_from(total_inline_bytes).ok() == Some(expected_tail_len)
    {
        let mut buf = Vec::with_capacity(total_inline_bytes);
        for tc in &tail_rows {
            if let Some(bytes) = &tc.inline_bytes {
                buf.extend_from_slice(bytes);
            }
        }
        Some(buf)
    } else {
        None
    };

    let tail_chunks = tail_rows
        .into_iter()
        .map(|tc| {
            Ok(PinnedTailChunk {
                start_off: u64::try_from(tc.start_off)?,
                end_off: u64::try_from(tc.end_off)?,
                staged_object: tc.staged_object,
            })
        })
        .collect::<CoreResult<Vec<_>>>()?;

    let memory_calls = if sr.kind == "session" {
        catalog::list_memory_call_ids(r, sr.id)?
    } else {
        BTreeSet::new()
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
        if line_end > req_start && abs_off < req_end {
            out.push(PjlLine {
                seq,
                offset: abs_off,
                bytes: line_bytes.to_vec(),
            });
        }
        abs_off = line_end;
        seq = seq.saturating_add(1);
        cur += nl_rel + 1;
    }
    Ok(out)
}

async fn map_object_miss(meta: &impl Meta, stream_key: &str, msg: String) -> CoreError {
    match meta.read(|r| catalog::is_stream_deleted(r, stream_key)) {
        Ok(true) => CoreError::NotFound(format!("stream {stream_key} deleted")),
        Ok(false) => CoreError::ServiceUnavailable(format!("object missing: {msg}")),
        Err(e) => CoreError::Internal(e),
    }
}

#[allow(clippy::too_many_arguments)]
async fn read_from_segments(
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    pin_deadline_ms: i64,
    stream_key: &str,
    segments: &[SegmentRow],
    req_start: u64,
    req_end: u64,
    footers: Option<&HashMap<String, PjlFooter>>,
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
        if clock.now_ms() > pin_deadline_ms {
            return Err(CoreError::ServiceUnavailable(
                "read pin expired past deadline".to_owned(),
            ));
        }
        let owned_footer;
        let footer = if let Some(cached) = footers.and_then(|f| f.get(&seg.object)) {
            cached
        } else {
            let size = match objs.head_size(&seg.object).await {
                Ok(s) => s,
                Err(ObjectsError::NotFound(m)) => {
                    return Err(map_object_miss(meta, stream_key, m).await);
                }
                Err(e) => return Err(CoreError::from(e)),
            };
            owned_footer = match fetch_pjl_footer(objs, &seg.object, size).await {
                Ok(f) => f,
                Err(CoreError::NotFound(m)) => {
                    return Err(map_object_miss(meta, stream_key, m).await);
                }
                Err(e) => return Err(e),
            };
            &owned_footer
        };
        let lines = match read_pjl_range(codec, objs, &seg.object, footer, req_start, req_end).await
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
pub async fn read_pinned_lines(
    pin: &ReadPin,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    req_start_off: u64,
    req_end_off: u64,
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
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn read_pinned_lines_with_footers(
    pin: &ReadPin,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    req_start_off: u64,
    req_end_off: u64,
    footers: Option<&HashMap<String, PjlFooter>>,
) -> CoreResult<Vec<PjlLine>> {
    if clock.now_ms() > pin.pin_deadline_ms {
        return Err(CoreError::ServiceUnavailable(
            "read pin expired past deadline".to_owned(),
        ));
    }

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
        if clock.now_ms() > pin.pin_deadline_ms {
            return Err(CoreError::ServiceUnavailable(
                "read pin expired past deadline".to_owned(),
            ));
        }
        let c_start = tail_req_start.max(chunk.start_off);
        let c_end = req_end.min(chunk.end_off);

        let fallback_to_sealed = |c_start: u64, c_end: u64| {
            meta.read(|r| {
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
                )?;
                Ok(Ok(segs))
            })
        };

        if let Some(stg_key) = &chunk.staged_object {
            let staged_res: CoreResult<Vec<PjlLine>> = async {
                let size = objs.head_size(stg_key).await?;
                let footer = fetch_pjl_footer(objs, stg_key, size).await?;
                read_pjl_range(codec, objs, stg_key, &footer, c_start, c_end).await
            }
            .await;

            match staged_res {
                Ok(lines) => out.extend(lines),
                Err(CoreError::NotFound(_)) => {
                    let segs = match fallback_to_sealed(c_start, c_end)? {
                        Ok(s) => s,
                        Err(not_found) => return Err(not_found),
                    };
                    if !segments_cover_range(&segs, c_start, c_end) {
                        return Err(CoreError::ServiceUnavailable(format!(
                            "staged object {stg_key} missing and sealed segments do not cover [{c_start}, {c_end})"
                        )));
                    }
                    let lines = read_from_segments(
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
                    )
                    .await?;
                    out.extend(lines);
                }
                Err(e) => return Err(e),
            }
        } else {
            // Inline chunk when total tail >= 512 KiB: fetch chunk + prior_lines (or sealed
            // fallback segments) in a single MetaRead snapshot so concurrent `seal_stream`
            // cannot skew `sealed_seq` relative to `tail_chunks`.
            enum InlineChunkSnap {
                Inline {
                    bytes: Vec<u8>,
                    prior_lines: u32,
                },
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
                    let (cur_sealed_len, cur_sealed_seq) = (sr.sealed_len, sr.sealed_seq);
                    let earlier = catalog::list_tail_chunks_range(
                        r,
                        pin.stream_id,
                        cur_sealed_len,
                        tc.start_off,
                    )?;
                    let mut count = u32::try_from(cur_sealed_seq).unwrap_or(0);
                    for e in earlier {
                        count = count.saturating_add(u32::try_from(e.line_index.len() / 20).unwrap_or(0));
                    }
                    Ok(InlineChunkSnap::Inline {
                        bytes: tc.inline_bytes.unwrap(),
                        prior_lines: count,
                    })
                } else {
                    let segs = catalog::list_segments_covering(
                        r,
                        pin.stream_id,
                        i64::try_from(c_start)?,
                        i64::try_from(c_end)?,
                    )?;
                    Ok(InlineChunkSnap::Sealed(segs))
                }
            })?;

            match snap {
                InlineChunkSnap::Inline { bytes, prior_lines } => {
                    let lines = parse_inline_tail_lines(
                        &bytes,
                        chunk.start_off,
                        prior_lines,
                        c_start,
                        c_end,
                    )?;
                    out.extend(lines);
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
                InlineChunkSnap::Sealed(segs) => {
                    if !segments_cover_range(&segs, c_start, c_end) {
                        return Err(CoreError::ServiceUnavailable(format!(
                            "inline tail chunk [{}, {}) missing and sealed segments do not cover [{c_start}, {c_end})",
                            chunk.start_off, chunk.end_off
                        )));
                    }
                    let lines = read_from_segments(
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
                    )
                    .await?;
                    out.extend(lines);
                }
            }
        }
    }

    Ok(out)
}

// ============================================================================
// Namespace Memory Omission, Image Rewrite, & Redaction Helpers
// ============================================================================

fn omitted_marker() -> Value {
    json!({ "omitted": "memory" })
}

fn omitted_call(call: &Value, keep: &[&str]) -> Value {
    let mut map = Map::new();
    for &key in keep {
        if let Some(value) = call.get(key) {
            map.insert(key.into(), value.clone());
        }
    }
    map.insert("arguments".into(), omitted_marker());
    Value::Object(map)
}

fn omit_section(message: &mut Map<String, Value>) {
    let Some(sections) = message.get_mut("sections").and_then(Value::as_object_mut) else {
        return;
    };
    let Some(section) = sections.get_mut("memory").filter(|s| !s.is_null()) else {
        return;
    };
    let Value::String(text) = std::mem::replace(section, omitted_marker()) else {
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

/// Exact parity with `services/pika/src/read/redaction.rs:211-262`.
pub fn omit_memory(line: &mut Value, memory_calls: &BTreeSet<String>) {
    let Some(entry) = line.as_object_mut() else {
        return;
    };
    let custom = entry.get("customType").and_then(Value::as_str) == Some(MEMORY_CUSTOM_TYPE);
    let context_snapshot =
        entry.get("customType").and_then(Value::as_str) == Some(CONTEXT_SNAPSHOT_CUSTOM_TYPE);
    match entry.get("type").and_then(Value::as_str) {
        Some("custom") if custom => {
            entry.insert("data".into(), omitted_marker());
        }
        Some("custom") if context_snapshot => {
            if let Some(data) = entry.get_mut("data").and_then(Value::as_object_mut) {
                omit_section(data);
            }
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
            let nested = nested_memory(message);
            let Some(message) = message.as_object_mut() else {
                return;
            };
            let own = message
                .get("toolName")
                .and_then(Value::as_str)
                .is_some_and(is_memory_tool);
            match message.get("role").and_then(Value::as_str) {
                Some("system") => omit_section(message),
                Some("assistant") => {
                    for block in message
                        .get_mut("content")
                        .and_then(Value::as_array_mut)
                        .into_iter()
                        .flatten()
                    {
                        let is_mem = block["name"].as_str().is_some_and(is_memory_tool)
                            || block["id"]
                                .as_str()
                                .is_some_and(|id| memory_calls.contains(id));
                        if block["type"] == "toolCall" && is_mem {
                            *block = omitted_call(block, &["type", "id", "name"]);
                        }
                    }
                }
                Some("toolResult") if own || nested => {
                    message.insert(
                        "content".into(),
                        json!([{ "type": "text", "text": OMITTED_RESULT }]),
                    );
                    if let Some(details) = message.get_mut("details") {
                        if let Some((mut nc, had_other)) = details.as_object_mut().and_then(|d| {
                            let had_other = d.keys().any(|k| k != "nestedCalls");
                            d.remove("nestedCalls").map(|nc| (nc, had_other))
                        }) {
                            for call in nc
                                .get_mut("calls")
                                .and_then(Value::as_array_mut)
                                .into_iter()
                                .flatten()
                            {
                                if call["name"].as_str().is_some_and(is_memory_tool) {
                                    *call = omitted_call(
                                        call,
                                        &["id", "name", "status", "durationMs"],
                                    );
                                }
                            }
                            let mut new_details = serde_json::Map::new();
                            if had_other {
                                new_details.insert("omitted".into(), json!("memory"));
                            }
                            new_details.insert("nestedCalls".into(), nc);
                            *details = Value::Object(new_details);
                        } else {
                            *details = omitted_marker();
                        }
                    }
                    let calls = message
                        .get_mut("nestedCalls")
                        .and_then(|n| n.get_mut("calls"));
                    for call in calls.and_then(Value::as_array_mut).into_iter().flatten() {
                        if call["name"].as_str().is_some_and(is_memory_tool) {
                            *call = omitted_call(call, &["id", "name", "status", "durationMs"]);
                        }
                    }
                }
                _ => {}
            }
        }
        _ => {}
    }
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
/// runs `omit_memory` first, rewrites images (`"data": ""` + optional `"src"`), checks pre-scrub
/// `oversized_strings` (`truncated`), strips `request_id`, runs one `redact::Scope` across all
/// entries, and truncates strings to `65_536` chars.
pub fn redact_entries_batch(
    entries: &[(u32, u64, &[u8], Option<&str>)],
    scope_kind: ReadScope,
    memory_calls: &BTreeSet<String>,
    image_url_prefix: Option<&str>,
) -> CoreResult<Vec<ScrubbedEntry>> {
    let redact = scope_kind != ReadScope::Owner;
    let mut items = Vec::with_capacity(entries.len());

    for &(seq, offset, line_bytes, req_id) in entries {
        let text = std::str::from_utf8(line_bytes)
            .map_err(|e| CoreError::BadRequest(format!("invalid utf8 entry line: {e}")))?;
        let mut raw = parse_json_lenient(text).unwrap_or_else(|_| Value::String(text.to_owned()));
        if redact {
            omit_memory(&mut raw, memory_calls);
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
        let mut scope = Scope::new();
        for item in &mut items {
            scope.content(&mut item.raw);
        }
        scope.finish();
        for item in &mut items {
            truncate_strings(&mut item.raw);
        }
    }

    Ok(items)
}

/// Exact parity with `services/pika/src/read/redaction.rs:274-284`, using non-DOM streaming
/// scanning when `line.len() > redact::MAX_DOM_JSON_BYTES` (`2 MiB`, `RFC-007` §3.2.2).
pub fn redact_raw_line(line: &str, memory_calls: &BTreeSet<String>) -> String {
    if line.len() > crate::redact::MAX_DOM_JSON_BYTES {
        let mut scope = Scope::new();
        let _ = scope.discover(line);
        return scope
            .scrub_line(line, memory_calls)
            .unwrap_or_else(|_| String::new());
    }
    let strict = serde_json::from_str::<Value>(line);
    let unchanged_bytes = strict.is_ok() && !line.contains(['\n', '\r']);
    let Ok(parsed) = strict.or_else(|_| parse_json_lenient(line)) else {
        return serde_json::to_string(scrub_text(line).as_ref())
            .expect("a JSON string serializes");
    };
    let mut value = parsed.clone();
    omit_memory(&mut value, memory_calls);
    scrub_content(&mut value);
    if unchanged_bytes && value == parsed {
        line.to_owned()
    } else {
        serde_json::to_string(&value).expect("a JSON value serializes")
    }
}

/// Streaming single-line redaction writing directly into `out` (`<= 4 MiB` flat RAM even on
/// `32 MiB` JSONL lines, `RFC-007` §3.2.2).
pub fn redact_raw_line_streaming<W: std::io::Write>(
    line: &str,
    memory_calls: &BTreeSet<String>,
    out: &mut W,
) -> CoreResult<()> {
    let mut scope = Scope::new();
    scope.discover(line)?;
    scope.scrub_line_streaming(line, memory_calls, out)
}

/// Two-pass streaming redaction over an entire [`ReadPin`] (`RFC-007` §3.2.1):
/// - Pass 1 streams single `.pjl` frames through [`Scope::discover`] (failing closed with
///   [`CoreError::ScopeLimitExceeded`] if learned secrets exceed `2 MiB`).
/// - Pass 2 streams single `.pjl` frames through [`Scope::scrub_line_streaming`] into `on_line_out`.
#[allow(clippy::too_many_arguments)]
pub async fn stream_two_pass_redacted_session<W, F>(
    pin: &ReadPin,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    seq_bounds: Option<(u32, u32)>,
    footers: Option<&HashMap<String, PjlFooter>>,
    out: &mut W,
    mut on_line_done: F,
) -> CoreResult<usize>
where
    W: std::io::Write,
    F: FnMut(u32, &mut W) -> CoreResult<()>,
{
    let mut scope = Scope::new();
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
        |seq, _off, bytes| {
            let line = std::str::from_utf8(bytes)
                .map_err(|e| CoreError::BadRequest(format!("invalid utf8 line: {e}")))?;
            scope.scrub_line_streaming(line, &pin.memory_calls, out)?;
            on_line_done(seq, out)?;
            emitted += 1;
            Ok(())
        },
    )
    .await?;
    Ok(emitted)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnReport {
    pub ticket_id: i64,
    pub kind: String,
    pub title: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PublicTraceTurn {
    pub user_text: String,
    pub custom_type: Option<String>,
    pub reports: Option<Vec<TurnReport>>,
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
        arguments: Option<Value>,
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

pub fn reports_of(text: &str) -> Vec<TurnReport> {
    let mut reports = Vec::new();
    let mut starts = true;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            starts = true;
            continue;
        }
        if std::mem::take(&mut starts) {
            let Some(rest) = line.strip_prefix('#') else {
                continue;
            };
            let Some((id, rest)) = rest.split_once(' ') else {
                continue;
            };
            if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let Some(ticket_id) = id
                .parse::<i64>()
                .ok()
                .filter(|id| (1..=TICKET_ID_MAX).contains(id))
            else {
                continue;
            };
            let (kind, title) = rest
                .split_once(" · ")
                .map_or((rest.trim_end_matches(" ·"), ""), |(k, t)| (k, t));
            let valid = |c: char| c.is_ascii_lowercase() || c == '-';
            if kind.is_empty()
                || kind.chars().count() > 32
                || !kind.chars().all(valid)
            {
                continue;
            }
            let mut title = one_line_trace(title);
            cut_to_trace(&mut title, TICKET_TITLE_CHARS);
            reports.push(TurnReport {
                ticket_id,
                kind: kind.to_owned(),
                title,
            });
            if reports.len() == MAX_REPORTS {
                break;
            }
        }
    }
    reports
}

/// Scrubs a public/agent `PublicTrace` in one `redact::Scope` (clearing memory tool arguments so
/// their summary stays empty), then runs `finish_public` (`one_line`, `tool_summary`, `reports_of`,
/// `200`-char `user_text`, and `160`-char summaries).
pub fn redact_and_finish_public_trace(
    trace: &mut PublicTrace,
    memory_calls: &BTreeSet<String>,
) {
    let mut scope = Scope::new();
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
                arguments,
                summary,
            } => {
                let is_mem = name.as_deref().is_some_and(is_memory_tool)
                    || memory_calls.contains(call_id);
                if is_mem {
                    *arguments = None;
                    summary.clear();
                } else if let Some(args) = arguments {
                    scope.content(args);
                }
            }
            PublicTraceRecord::Other => {}
        }
    }
    for child in &mut trace.children {
        if let Some(d) = &mut child.description {
            scope.text(d);
        }
        scope.cut_text(&mut child.title, TITLE_CHARS);
    }
    scope.finish();

    // finish_public
    for rec in &mut trace.records {
        match rec {
            PublicTraceRecord::Llm {
                text: Some(text), ..
            } => {
                *text = one_line_trace(text);
                cut_to_trace(text, PUBLIC_SUMMARY_CHARS);
            }
            PublicTraceRecord::Tool {
                name,
                arguments,
                summary,
                ..
            } => {
                if let Some(args) = arguments.take() {
                    *summary = tool_summary_from_value(name.as_deref().unwrap_or(""), &args);
                }
                cut_to_trace(summary, PUBLIC_SUMMARY_CHARS);
            }
            _ => {}
        }
    }
    for t in &mut trace.turns {
        if t.custom_type.as_deref() == Some(REPORT_TYPE) {
            t.reports = Some(reports_of(&t.user_text));
        }
        cut_to_trace(&mut t.user_text, PUBLIC_USER_TEXT_CHARS);
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;
    use crate::catalog::{TailChunkRow, init_schema};
    use crate::pjl::{LineIndexEntry, encode_line_index, encode_pjl};
    use crate::traits::test_support::{FixedClock, MemoryObjects, RealZstd, RusqliteMeta};

    struct SteppingClock {
        now: Cell<i64>,
        step_after_first_call: i64,
        calls: Cell<usize>,
    }

    impl Clock for SteppingClock {
        fn now_ms(&self) -> i64 {
            let c = self.calls.get();
            self.calls.set(c + 1);
            if c >= 2 {
                self.now.get() + self.step_after_first_call
            } else {
                self.now.get()
            }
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

        let err = read_pinned_lines(&pin, &meta, &objs, &codec, &clock, 0, total)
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
            now: Cell::new(1_000),
            step_after_first_call: cfg.pin_ttl_ms + 1,
            calls: Cell::new(0),
        };
        let err = read_pinned_lines(&pin, &meta, &objs, &codec, &clock, 0, total)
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
