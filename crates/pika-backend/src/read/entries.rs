use std::collections::BTreeSet;
use std::io::Write;
use std::sync::Arc;

use pika_core::mem_cap::MemPermit;
use pika_core::pjl_cursor::{read_pinned_single_line_owned, stream_pinned_lines};
use pika_core::read_pin::{
    ReadPin, ReadPinMeta, ReadScope, for_each_image, omit_memory, omit_private, oversized_strings,
    stream_two_pass_redacted_session, truncate_strings,
};
use pika_core::redact::json::{
    decode_json_string_chunk, decode_small_json_string, for_each_obj_field,
    is_secret_field_value_with, json_blanks, json_end, write_json_quoted,
};
use pika_core::redact::{
    ArrayElementAction, FieldAction, JsonScrubCursor, JsonStreamHook, NoopHook,
    OwnedPikaOmitMemoryHook, PIKA_RULES, PikaObjState, PikaOmitMemoryHook, PikaScope, REDACTED,
    omit_private_preview_bounded,
};
use pika_core::traits::{Clock, Meta, Objects, ZstdCodec};
use pika_core::util::{base64_decode, cut_bytes, cut_chars, format_iso_ms, parse_iso_ms, parse_json_lenient};
use pika_core::{CoreError, EngineConfig};
use serde_json::Value;

use crate::platform::{IsolateCaps, MemOpClass};

use super::{
    MAX_TEXT_FIELD_CHARS, ReadError, acquire_read_permit, acquire_scope_read_permit,
    acquire_session_read_pin, map_mem_pool_err,
};

/// Whole-response serialized JSON byte budget for `GET /sessions/:id/entries` (`8 MiB`, `RFC-009` §6.1 `4A.5`).
pub const MAX_ENTRIES_PAGE_BYTES: usize = 8 * 1024 * 1024;
/// Structural per-line DOM raw-byte cap (`256 KiB`, `RFC-009` §6.1 `4A.5`).
pub const MAX_ENTRY_DOM_RAW_BYTES: usize = 256 * 1024;
/// Structural per-line JSON token cap (`8,192` tokens, `RFC-009` §6.1 `4A.5`).
pub const MAX_ENTRY_DOM_NODES: usize = 8_192;
/// Bounded preview string byte cap for `> 8,192`-token or invalid JSON lines (`64 KiB`).
pub const MAX_ENTRY_PREVIEW_BYTES: usize = 64 * 1024;
/// Fail-closed cap for non-streaming buffered `/raw` responses (`36 MiB`, `RFC-009` §6.1 `4A.5`).
pub const MAX_BUFFERED_RAW_RESPONSE_BYTES: usize = 36 * 1024 * 1024;
/// Threshold above which Edge `/raw` switches to chunked `try_unfold` streaming (`4 MiB`).
pub const STREAM_RAW_THRESHOLD_BYTES: usize = 4 * 1024 * 1024;

const BUDGET_STOP_SENTINEL: &str = "__pika_entries_budget_stop__";

#[derive(Debug, Clone, Default)]
pub struct EntriesQuery {
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub after: Option<usize>,
    pub limit: usize,
    pub omit_memory: bool,
}

pub(crate) fn entries_seq_range(query: &EntriesQuery) -> Option<(i64, i64)> {
    let from = query
        .from
        .or_else(|| query.after.map(|a| a as i64))
        .unwrap_or(0);
    let to = query.to.unwrap_or(i64::MAX);
    if to < 0 || from > to {
        None
    } else {
        Some((from, to))
    }
}

fn validate_image_mime(mime: Option<&str>) -> &str {
    match mime {
        Some(m)
            if m.len() <= 64
                && m.strip_prefix("image/").is_some_and(|sub| {
                    !sub.is_empty()
                        && sub
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b))
                }) =>
        {
            m
        }
        _ => "application/octet-stream",
    }
}

/// Zero-allocation iterative JSON syntax + token counter (`RFC-009` §6.1 `4A.5`).
/// Returns `Some(token_count)` iff `s` is valid strict JSON with `<= max_tokens` JSON value/key
/// tokens and nesting depth `<= 1024`; returns `None` if invalid JSON or exceeding `max_tokens`.
pub(crate) fn count_json_tokens_bounded(s: &str, max_tokens: usize) -> Option<usize> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Ctx {
        ObjExpectKeyOrEnd,
        ObjExpectColon,
        ObjExpectVal,
        ObjExpectCommaOrEnd,
        ArrExpectValOrEnd,
        ArrExpectCommaOrEnd,
    }
    let bytes = s.as_bytes();
    let len = bytes.len();
    let mut p = 0usize;
    let skip_ws = |p: &mut usize| {
        while *p < len && matches!(bytes[*p], b' ' | b'\t' | b'\r' | b'\n') {
            *p += 1;
        }
    };
    let scan_str = |p: &mut usize| -> bool {
        if *p >= len || bytes[*p] != b'"' {
            return false;
        }
        *p += 1;
        while *p < len {
            let b = bytes[*p];
            if b == b'"' {
                *p += 1;
                return true;
            }
            if b < 0x20 {
                return false;
            }
            if b == b'\\' {
                *p += 1;
                if *p >= len {
                    return false;
                }
                match bytes[*p] {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => *p += 1,
                    b'u' => {
                        if *p + 4 >= len {
                            return false;
                        }
                        if !bytes[*p + 1..*p + 5]
                            .iter()
                            .all(|c| c.is_ascii_hexdigit())
                        {
                            return false;
                        }
                        *p += 5;
                    }
                    _ => return false,
                }
            } else {
                *p += 1;
            }
        }
        false
    };
    let scan_num = |p: &mut usize| -> bool {
        if *p < len && bytes[*p] == b'-' {
            *p += 1;
        }
        if *p >= len {
            return false;
        }
        if bytes[*p] == b'0' {
            *p += 1;
        } else if bytes[*p].is_ascii_digit() {
            while *p < len && bytes[*p].is_ascii_digit() {
                *p += 1;
            }
        } else {
            return false;
        }
        if *p < len && bytes[*p] == b'.' {
            *p += 1;
            if *p >= len || !bytes[*p].is_ascii_digit() {
                return false;
            }
            while *p < len && bytes[*p].is_ascii_digit() {
                *p += 1;
            }
        }
        if *p < len && matches!(bytes[*p], b'e' | b'E') {
            *p += 1;
            if *p < len && matches!(bytes[*p], b'+' | b'-') {
                *p += 1;
            }
            if *p >= len || !bytes[*p].is_ascii_digit() {
                return false;
            }
            while *p < len && bytes[*p].is_ascii_digit() {
                *p += 1;
            }
        }
        true
    };

    let mut stack: Vec<Ctx> = Vec::with_capacity(32);
    let mut tokens = 0usize;
    let mut expect_root = true;

    loop {
        skip_ws(&mut p);
        if let Some(&top) = stack.last() {
            match top {
                Ctx::ObjExpectKeyOrEnd => {
                    if p >= len {
                        return None;
                    }
                    if bytes[p] == b'}' {
                        p += 1;
                        stack.pop();
                        continue;
                    }
                    if !scan_str(&mut p) {
                        return None;
                    }
                    tokens += 1;
                    if tokens > max_tokens {
                        return None;
                    }
                    *stack.last_mut().unwrap() = Ctx::ObjExpectColon;
                    continue;
                }
                Ctx::ObjExpectColon => {
                    if p >= len || bytes[p] != b':' {
                        return None;
                    }
                    p += 1;
                    *stack.last_mut().unwrap() = Ctx::ObjExpectVal;
                    continue;
                }
                Ctx::ObjExpectCommaOrEnd => {
                    if p >= len {
                        return None;
                    }
                    if bytes[p] == b'}' {
                        p += 1;
                        stack.pop();
                        continue;
                    }
                    if bytes[p] != b',' {
                        return None;
                    }
                    p += 1;
                    skip_ws(&mut p);
                    if !scan_str(&mut p) {
                        return None;
                    }
                    tokens += 1;
                    if tokens > max_tokens {
                        return None;
                    }
                    *stack.last_mut().unwrap() = Ctx::ObjExpectColon;
                    continue;
                }
                Ctx::ArrExpectValOrEnd => {
                    if p >= len {
                        return None;
                    }
                    if bytes[p] == b']' {
                        p += 1;
                        stack.pop();
                        continue;
                    }
                    *stack.last_mut().unwrap() = Ctx::ArrExpectCommaOrEnd;
                }
                Ctx::ArrExpectCommaOrEnd => {
                    if p >= len {
                        return None;
                    }
                    if bytes[p] == b']' {
                        p += 1;
                        stack.pop();
                        continue;
                    }
                    if bytes[p] != b',' {
                        return None;
                    }
                    p += 1;
                    skip_ws(&mut p);
                }
                Ctx::ObjExpectVal => {
                    *stack.last_mut().unwrap() = Ctx::ObjExpectCommaOrEnd;
                }
            }
        } else if !expect_root {
            return (p == len).then_some(tokens);
        } else {
            expect_root = false;
        }

        if p >= len {
            return None;
        }
        tokens += 1;
        if tokens > max_tokens {
            return None;
        }
        match bytes[p] {
            b'{' => {
                if stack.len() >= 1024 {
                    return None;
                }
                p += 1;
                stack.push(Ctx::ObjExpectKeyOrEnd);
            }
            b'[' => {
                if stack.len() >= 1024 {
                    return None;
                }
                p += 1;
                stack.push(Ctx::ArrExpectValOrEnd);
            }
            b'"' => {
                if !scan_str(&mut p) {
                    return None;
                }
            }
            b't' => {
                if bytes.get(p..p + 4) != Some(b"true") {
                    return None;
                }
                p += 4;
            }
            b'f' => {
                if bytes.get(p..p + 5) != Some(b"false") {
                    return None;
                }
                p += 5;
            }
            b'n' => {
                if bytes.get(p..p + 4) != Some(b"null") {
                    return None;
                }
                p += 4;
            }
            b'-' | b'0'..=b'9' => {
                if !scan_num(&mut p) {
                    return None;
                }
            }
            _ => return None,
        }
    }
}

/// Returns `true` if `s` contains an unpaired UTF-16 surrogate escape (`\uD800`..`\uDFFF`).
fn has_lone_surrogate(s: &str) -> bool {
    let b = s.as_bytes();
    let mut i = 0usize;
    let parse_hex4 = |slice: &[u8]| -> Option<u16> {
        let mut v = 0u16;
        for &c in slice {
            let d = match c {
                b'0'..=b'9' => (c - b'0') as u16,
                b'a'..=b'f' => (c - b'a' + 10) as u16,
                b'A'..=b'F' => (c - b'A' + 10) as u16,
                _ => return None,
            };
            v = (v << 4) | d;
        }
        Some(v)
    };
    while i + 5 < b.len() {
        if b[i] == b'\\' {
            if b[i + 1] == b'u' {
                if let Some(code) = parse_hex4(&b[i + 2..i + 6]) {
                    if (0xD800..=0xDBFF).contains(&code) {
                        if i + 11 < b.len()
                            && b[i + 6] == b'\\'
                            && b[i + 7] == b'u'
                            && parse_hex4(&b[i + 8..i + 12])
                                .is_some_and(|lo| (0xDC00..=0xDFFF).contains(&lo))
                        {
                            i += 12;
                            continue;
                        }
                        return true;
                    } else if (0xDC00..=0xDFFF).contains(&code) {
                        return true;
                    }
                }
                i += 6;
                continue;
            }
            i += 2;
            continue;
        }
        i += 1;
    }
    false
}

struct EntryEnvelopeMeta {
    entry_id: Option<String>,
    parent_id: Option<String>,
    entry_type: String,
    timestamp: Option<String>,
}

fn parse_raw_time_ms(s: &str, v_start: usize, v_end: usize) -> Option<i64> {
    let slice = s.get(v_start..v_end)?.trim();
    if slice.starts_with('"') {
        let decoded = decode_small_json_string(s, v_start, v_end, 64)?;
        parse_iso_ms(&decoded)
    } else if slice.len() <= 32 {
        slice.parse::<i64>().ok()
    } else {
        None
    }
}

/// Zero-allocation envelope metadata scan (`id`, `parentId`, `type`, `timestamp`) matching
/// `extract_line` without allocating DOMs or running full text/tool extraction.
fn extract_entry_envelope_meta(text: &str) -> EntryEnvelopeMeta {
    let trimmed = text.trim_start();
    let offset = text.len() - trimmed.len();
    if !trimmed.starts_with('{') {
        return EntryEnvelopeMeta {
            entry_id: None,
            parent_id: None,
            entry_type: "invalid".to_owned(),
            timestamp: None,
        };
    }
    let mut entry_id: Option<String> = None;
    let mut parent_id: Option<String> = None;
    let mut entry_type: Option<String> = None;
    let mut ts_ms: Option<i64> = None;

    for_each_obj_field(text, offset, |k, vs, ve| {
        match k {
            "id" => entry_id = decode_small_json_string(text, vs, ve, 256),
            "parentId" => parent_id = decode_small_json_string(text, vs, ve, 256),
            "type" => entry_type = decode_small_json_string(text, vs, ve, 128),
            "timestamp" => ts_ms = parse_raw_time_ms(text, vs, ve),
            _ => {}
        }
        true
    });

    EntryEnvelopeMeta {
        entry_id,
        parent_id,
        entry_type: entry_type.unwrap_or_default(),
        timestamp: ts_ms.map(format_iso_ms),
    }
}

/// Single-pass O(N) pre-scanner that records the opening `{` byte offset of every JSON object
/// whose direct fields include `"type":"image"` and a string `"data"` field, without ever
/// re-scanning nested sub-objects.
fn find_image_object_starts(text: &str) -> std::collections::HashSet<usize> {
    let mut out = std::collections::HashSet::new();
    let maybe_image = (text.contains("image") || text.contains("\\u"))
        && (text.contains("data") || text.contains("\\u"));
    if !maybe_image {
        return out;
    }
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum KeyTag {
        None,
        Type,
        Data,
    }
    enum ScanFrame {
        Obj {
            start: usize,
            saw_type_image: bool,
            saw_data_str: bool,
            expect_key: bool,
            pending_key: KeyTag,
        },
        Arr,
    }
    let bytes = text.as_bytes();
    let mut stack: Vec<ScanFrame> = Vec::with_capacity(16);
    let mut p = 0usize;
    while p < bytes.len() {
        match bytes[p] {
            b' ' | b'\t' | b'\r' | b'\n' | b':' => {
                p += 1;
            }
            b',' => {
                if let Some(ScanFrame::Obj {
                    expect_key,
                    pending_key,
                    ..
                }) = stack.last_mut()
                {
                    *expect_key = true;
                    *pending_key = KeyTag::None;
                }
                p += 1;
            }
            b'{' => {
                if let Some(ScanFrame::Obj {
                    expect_key,
                    pending_key,
                    ..
                }) = stack.last_mut()
                {
                    *expect_key = false;
                    *pending_key = KeyTag::None;
                }
                stack.push(ScanFrame::Obj {
                    start: p,
                    saw_type_image: false,
                    saw_data_str: false,
                    expect_key: true,
                    pending_key: KeyTag::None,
                });
                p += 1;
            }
            b'}' => {
                if let Some(ScanFrame::Obj {
                    start,
                    saw_type_image,
                    saw_data_str,
                    ..
                }) = stack.pop()
                    && saw_type_image
                    && saw_data_str
                {
                    out.insert(start);
                }
                p += 1;
            }
            b'[' => {
                if let Some(ScanFrame::Obj {
                    expect_key,
                    pending_key,
                    ..
                }) = stack.last_mut()
                {
                    *expect_key = false;
                    *pending_key = KeyTag::None;
                }
                stack.push(ScanFrame::Arr);
                p += 1;
            }
            b']' => {
                let _ = stack.pop();
                p += 1;
            }
            b'"' => {
                let end = json_end(text, p);
                if let Some(ScanFrame::Obj {
                    saw_type_image,
                    saw_data_str,
                    expect_key,
                    pending_key,
                    ..
                }) = stack.last_mut()
                {
                    if *expect_key {
                        *expect_key = false;
                        *pending_key = if end - p <= 64 {
                            match decode_small_json_string(text, p, end, 16).as_deref() {
                                Some("type") => KeyTag::Type,
                                Some("data") => KeyTag::Data,
                                _ => KeyTag::None,
                            }
                        } else {
                            KeyTag::None
                        };
                    } else {
                        match *pending_key {
                            KeyTag::Type => {
                                if end - p <= 64
                                    && decode_small_json_string(text, p, end, 32).as_deref()
                                        == Some("image")
                                {
                                    *saw_type_image = true;
                                }
                            }
                            KeyTag::Data => {
                                *saw_data_str = true;
                            }
                            KeyTag::None => {}
                        }
                        *pending_key = KeyTag::None;
                    }
                }
                p = end.max(p + 1);
            }
            _ => {
                if let Some(ScanFrame::Obj {
                    expect_key,
                    pending_key,
                    ..
                }) = stack.last_mut()
                {
                    *expect_key = false;
                    *pending_key = KeyTag::None;
                }
                let end = json_end(text, p);
                p = end.max(p + 1);
            }
        }
    }
    out
}

/// Estimates projected byte size of a line for Pass 1 (subtracting stripped base64 image `"data"`
/// spans and clamping pathological lines to `MAX_ENTRY_PREVIEW_BYTES + 256`).
fn estimate_entry_projected_bytes(text: &str) -> usize {
    if count_json_tokens_bounded(text, MAX_ENTRY_DOM_NODES).is_none() {
        return MAX_ENTRY_PREVIEW_BYTES + 256;
    }
    if text.len() <= MAX_ENTRY_DOM_RAW_BYTES {
        return text.len().saturating_add(160);
    }
    // Subtract stripped image `"data"` spans and clamp oversized non-image strings to 65_536 chars.
    let mut est = 160usize;
    let bytes = text.as_bytes();
    let mut p = 0usize;
    let mut prev_was_data_key = false;
    while p < bytes.len() {
        if bytes[p] == b'"' {
            let end = json_end(text, p);
            let span = end.saturating_sub(p);
            let mut look = end;
            json_blanks(text, &mut look);
            let is_key = bytes.get(look) == Some(&b':');
            if is_key {
                prev_was_data_key = &text[p..end] == "\"data\"";
                est = est.saturating_add(span.min(4096));
            } else if prev_was_data_key && span > 4096 {
                // Image `"data"` is stripped to `""` + short `"src"` URL.
                est = est.saturating_add(128);
                prev_was_data_key = false;
            } else {
                est = est.saturating_add(span.min(MAX_TEXT_FIELD_CHARS * 2));
                prev_was_data_key = false;
            }
            p = end.max(p + 1);
        } else {
            if bytes[p] != b':' && !bytes[p].is_ascii_whitespace() {
                prev_was_data_key = false;
            }
            est = est.saturating_add(1);
            p += 1;
        }
    }
    est.min(text.len().saturating_add(256))
}

/// Pulls up to `max_chars` decoded JSON string characters from a standalone scrubbed JSON string
/// via `JsonScrubCursor`, writing valid JSON `"..."` into `out` and returning whether truncation occurred.
fn write_scrubbed_json_string_capped(
    raw_quoted: &str,
    scope: &PikaScope<'_>,
    max_chars: usize,
    out: &mut Vec<u8>,
) -> Result<bool, ReadError> {
    // Check pre-redaction length via decoded_len or char scan when small; for large strings
    // stream via JsonScrubCursor on the standalone quoted JSON string (`O(1)` RAM, zero pre-cut!).
    let mut cursor = scope
        .new_json_scrub_cursor(raw_quoted, &NoopHook, true)
        .map_err(map_mem_pool_err)?;
    let mut emitted_chars = 0usize;
    let mut started = false;
    let mut in_escape = false;
    let mut unicode_rem = 0u8;
    let mut utf8_rem = 0u8;

    out.push(b'"');
    while let Some(chunk) = scope
        .next_json_scrub_chunk(&mut cursor, raw_quoted, &NoopHook, 64 * 1024)
        .map_err(map_mem_pool_err)?
    {
        let mut i = 0usize;
        if !started {
            if chunk.first() == Some(&b'"') {
                i = 1;
            }
            started = true;
        }
        while i < chunk.len() {
            let b = chunk[i];
            if unicode_rem > 0 {
                out.push(b);
                unicode_rem -= 1;
                i += 1;
                continue;
            }
            if utf8_rem > 0 {
                out.push(b);
                utf8_rem -= 1;
                i += 1;
                continue;
            }
            if in_escape {
                in_escape = false;
                if b == b'u' {
                    out.push(b'\\');
                    out.push(b'u');
                    unicode_rem = 4;
                    emitted_chars += 1;
                } else {
                    out.push(b'\\');
                    out.push(b);
                    emitted_chars += 1;
                }
                i += 1;
                continue;
            }
            if b == b'"' {
                // Closing quote from JsonScrubCursor — finished cleanly without truncation!
                out.push(b'"');
                return Ok(false);
            }
            if emitted_chars >= max_chars {
                out.push(b'"');
                return Ok(true);
            }
            if b == b'\\' {
                in_escape = true;
                i += 1;
                continue;
            }
            if b < 0x80 {
                out.push(b);
                emitted_chars += 1;
            } else {
                out.push(b);
                utf8_rem = if b & 0xE0 == 0xC0 {
                    1
                } else if b & 0xF0 == 0xE0 {
                    2
                } else {
                    3
                };
                emitted_chars += 1;
            }
            i += 1;
        }
    }
    out.push(b'"');
    Ok(false)
}

/// Streaming zero-DOM JSON rewriter for valid JSON lines `> 256 KiB` with `<= 8,192` tokens
/// (`RFC-009` §6.1 `4A.5` Path (a)): preserves valid object structure, replaces image `"data"`
/// with `""` + injects `"src"`, applies `PikaOmitMemoryHook` when `omit_mem`, scrubs secrets when
/// `scope.is_some()`, and truncates strings to `MAX_TEXT_FIELD_CHARS` (`65_536` chars) ONLY AFTER
/// redaction.
#[allow(clippy::too_many_arguments)]
fn stream_rewrite_large_valid_json(
    text: &str,
    seq: u32,
    image_url_prefix: Option<&str>,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
    scope: Option<&PikaScope<'_>>,
    omit_mem: bool,
    out: &mut Vec<u8>,
) -> Result<bool, ReadError> {
    enum Frame {
        Obj {
            first: bool,
            is_image: bool,
            saw_src: bool,
            image_idx: usize,
            state: PikaObjState,
        },
        Arr {
            first: bool,
            state: PikaObjState,
        },
    }

    let hook = match arena_calls {
        Some(ac) => PikaOmitMemoryHook::with_arena(memory_calls, ac),
        None => PikaOmitMemoryHook::new(memory_calls),
    };
    let image_obj_starts = find_image_object_starts(text);
    let mut image_counter = 0usize;
    let mut truncated = false;
    let bytes = text.as_bytes();
    let mut p = 0usize;
    json_blanks(text, &mut p);

    let mut stack: Vec<Frame> = Vec::with_capacity(16);

    let emit_scalar = |s: &str,
                       vs: usize,
                       ve: usize,
                       key_opt: Option<&str>,
                       content_mode: bool,
                       replace_sub: Option<(usize, usize, &'static str)>,
                       scope: Option<&PikaScope<'_>>,
                       truncated: &mut bool,
                       out: &mut Vec<u8>|
     -> Result<(), ReadError> {
        let slice = &s[vs..ve];
        if !slice.starts_with('"') {
            out.extend_from_slice(slice.as_bytes());
            return Ok(());
        }
        let inner = &s[vs + 1..ve - 1];
        if let Some(sc) = scope {
            // Check secret field name (field_reference check only applies to short strings).
            if content_mode && let Some(k) = key_opt {
                if slice.len() <= MAX_ENTRY_DOM_RAW_BYTES {
                    let mut dec = String::new();
                    let mut dp = 0usize;
                    decode_json_string_chunk(inner.as_bytes(), &mut dp, &mut dec, usize::MAX);
                    if is_secret_field_value_with(&PIKA_RULES, k, &dec) {
                        write_json_quoted(REDACTED, out)
                            .map_err(|_| ReadError::new(500, "internal_error"))?;
                        return Ok(());
                    }
                } else {
                    let mut sample = String::new();
                    let mut dp = 0usize;
                    decode_json_string_chunk(inner.as_bytes(), &mut dp, &mut sample, 256);
                    if is_secret_field_value_with(&PIKA_RULES, k, &sample) {
                        write_json_quoted(REDACTED, out)
                            .map_err(|_| ReadError::new(500, "internal_error"))?;
                        return Ok(());
                    }
                }
            }
            if let Some((ns, ne, repl)) = replace_sub {
                // Section memory replacement + redaction + post-redaction cut.
                let mut dec = String::new();
                let mut dp = 0usize;
                decode_json_string_chunk(inner.as_bytes(), &mut dp, &mut dec, usize::MAX);
                let mut needle = String::new();
                let mut np = 0usize;
                decode_json_string_chunk(&s.as_bytes()[ns + 1..ne - 1], &mut np, &mut needle, usize::MAX);
                let replaced = if !needle.is_empty() && dec.contains(&needle) {
                    dec.replace(&needle, repl)
                } else {
                    dec
                };
                if replaced.chars().nth(MAX_TEXT_FIELD_CHARS).is_some() {
                    *truncated = true;
                }
                let scrubbed = sc
                    .scrub_text_windowed_prefix(&replaced, MAX_TEXT_FIELD_CHARS, None, false)
                    .map_err(map_mem_pool_err)?;
                write_json_quoted(&scrubbed, out)
                    .map_err(|_| ReadError::new(500, "internal_error"))?;
                return Ok(());
            }
            if slice.len() <= MAX_ENTRY_DOM_RAW_BYTES {
                let mut dec = String::new();
                let mut dp = 0usize;
                decode_json_string_chunk(inner.as_bytes(), &mut dp, &mut dec, usize::MAX);
                if dec.chars().nth(MAX_TEXT_FIELD_CHARS).is_some() {
                    *truncated = true;
                }
                let scrubbed = sc.apply_text(&dec).map_err(map_mem_pool_err)?;
                let cut = cut_chars(&scrubbed, MAX_TEXT_FIELD_CHARS);
                if cut.len() < scrubbed.len() {
                    *truncated = true;
                }
                write_json_quoted(cut, out).map_err(|_| ReadError::new(500, "internal_error"))?;
            } else {
                // Stream-scrub standalone JSON string in `<= 64 KiB` windows, cutting ONLY AFTER redaction!
                if write_scrubbed_json_string_capped(slice, sc, MAX_TEXT_FIELD_CHARS, out)? {
                    *truncated = true;
                }
            }
        } else {
            // Owner mode: decode up to MAX_TEXT_FIELD_CHARS + 1 chars (applying replace_sub if any).
            if let Some((ns, ne, repl)) = replace_sub {
                let mut dec = String::new();
                let mut dp = 0usize;
                decode_json_string_chunk(inner.as_bytes(), &mut dp, &mut dec, usize::MAX);
                let mut needle = String::new();
                let mut np = 0usize;
                decode_json_string_chunk(&s.as_bytes()[ns + 1..ne - 1], &mut np, &mut needle, usize::MAX);
                let replaced = if !needle.is_empty() && dec.contains(&needle) {
                    dec.replace(&needle, repl)
                } else {
                    dec
                };
                let cut = cut_chars(&replaced, MAX_TEXT_FIELD_CHARS);
                if cut.len() < replaced.len() {
                    *truncated = true;
                }
                write_json_quoted(cut, out).map_err(|_| ReadError::new(500, "internal_error"))?;
            } else if slice.len() <= MAX_TEXT_FIELD_CHARS {
                out.extend_from_slice(slice.as_bytes());
            } else {
                // Decode up to 4 * MAX_TEXT_FIELD_CHARS bytes (at most 65_536 chars + slack) in O(1) RAM.
                let mut dec = String::new();
                let mut dp = 0usize;
                let max_bytes = MAX_TEXT_FIELD_CHARS * 4 + 16;
                decode_json_string_chunk(inner.as_bytes(), &mut dp, &mut dec, max_bytes);
                let cut = cut_chars(&dec, MAX_TEXT_FIELD_CHARS);
                if dp < inner.len() || cut.len() < dec.len() {
                    *truncated = true;
                }
                write_json_quoted(cut, out).map_err(|_| ReadError::new(500, "internal_error"))?;
            }
        }
        Ok(())
    };

    let push_val = |cursor: &mut usize,
                    key_opt: Option<&str>,
                    content_mode: bool,
                    replace_sub: Option<(usize, usize, &'static str)>,
                    child_state: PikaObjState,
                    stack: &mut Vec<Frame>,
                    image_counter: &mut usize,
                    truncated: &mut bool,
                    out: &mut Vec<u8>|
     -> Result<(), ReadError> {
        let v_start = *cursor;
        match bytes.get(v_start) {
            Some(&b'{') => {
                let is_img = image_obj_starts.contains(&v_start);
                let idx = if is_img {
                    let cur = *image_counter;
                    *image_counter += 1;
                    cur
                } else {
                    0
                };
                out.push(b'{');
                let mut first = true;
                if !is_img && omit_mem && let Some(prefix) = hook.on_object_start(&child_state) {
                    out.extend_from_slice(&prefix);
                    first = false;
                }
                *cursor = v_start + 1;
                stack.push(Frame::Obj {
                    first,
                    is_image: is_img,
                    saw_src: false,
                    image_idx: idx,
                    state: child_state,
                });
                Ok(())
            }
            Some(&b'[') => {
                out.push(b'[');
                *cursor = v_start + 1;
                stack.push(Frame::Arr {
                    first: true,
                    state: child_state,
                });
                Ok(())
            }
            _ => {
                let v_end = json_end(text, v_start);
                *cursor = v_end.max(v_start.saturating_add(1));
                emit_scalar(
                    text,
                    v_start,
                    v_end,
                    key_opt,
                    content_mode,
                    replace_sub,
                    scope,
                    truncated,
                    out,
                )
            }
        }
    };

    let root_state = if omit_mem && bytes.get(p) == Some(&b'{') {
        hook.root_state(text, p)
    } else {
        PikaObjState::None
    };
    push_val(
        &mut p,
        None,
        true,
        None,
        root_state,
        &mut stack,
        &mut image_counter,
        &mut truncated,
        out,
    )?;

    while let Some(frame) = stack.last_mut() {
        match frame {
            Frame::Obj {
                first,
                is_image,
                saw_src,
                image_idx,
                state,
            } => {
                json_blanks(text, &mut p);
                if bytes.get(p) == Some(&b',') {
                    p += 1;
                    json_blanks(text, &mut p);
                }
                if bytes.get(p) == Some(&b'}') || p >= bytes.len() {
                    if bytes.get(p) == Some(&b'}') {
                        p += 1;
                    }
                    let is_img = *is_image;
                    let had_src = *saw_src;
                    let idx = *image_idx;
                    let st = *state;
                    let was_first = *first;
                    stack.pop();
                    if is_img && !had_src && let Some(prefix) = image_url_prefix {
                        if !was_first {
                            out.push(b',');
                        }
                        out.extend_from_slice(br#""src":"#);
                        let url = format!("{prefix}/{seq}/image/{idx}");
                        write_json_quoted(&url, out)
                            .map_err(|_| ReadError::new(500, "internal_error"))?;
                    } else if !is_img
                        && omit_mem
                        && let Some(suffix) = hook.on_object_end(&st, was_first)
                    {
                        if !was_first {
                            out.push(b',');
                        }
                        out.extend_from_slice(&suffix);
                    }
                    out.push(b'}');
                    continue;
                }
                let k_start = p;
                let k_end = json_end(text, k_start);
                let key = decode_small_json_string(text, k_start, k_end, 4096).unwrap_or_default();
                p = k_end.max(k_start + 1);
                json_blanks(text, &mut p);
                if bytes.get(p) == Some(&b':') {
                    p += 1;
                }
                json_blanks(text, &mut p);
                let v_start = p;

                if *is_image && key == "data" {
                    p = json_end(text, v_start).max(v_start + 1);
                    if !*first {
                        out.push(b',');
                    }
                    *first = false;
                    out.extend_from_slice(br#""data":"""#);
                    continue;
                }
                if *is_image
                    && key == "src"
                    && let Some(prefix) = image_url_prefix
                {
                    p = json_end(text, v_start).max(v_start + 1);
                    *saw_src = true;
                    if !*first {
                        out.push(b',');
                    }
                    *first = false;
                    out.extend_from_slice(br#""src":"#);
                    let url = format!("{prefix}/{seq}/image/{}", *image_idx);
                    write_json_quoted(&url, out)
                        .map_err(|_| ReadError::new(500, "internal_error"))?;
                    continue;
                }

                let action = if omit_mem {
                    hook.on_field(state, &key, text, v_start)
                } else {
                    FieldAction::Recurse {
                        replace_sub: None,
                        content_mode: true,
                        child_state: PikaObjState::None,
                    }
                };
                match action {
                    FieldAction::OmitField => {
                        p = json_end(text, v_start).max(v_start + 1);
                        continue;
                    }
                    FieldAction::ReplaceLiteral(lit) => {
                        p = json_end(text, v_start).max(v_start + 1);
                        if !*first {
                            out.push(b',');
                        }
                        *first = false;
                        write_json_quoted(&key, out)
                            .map_err(|_| ReadError::new(500, "internal_error"))?;
                        out.push(b':');
                        out.extend_from_slice(&lit);
                    }
                    FieldAction::Recurse {
                        replace_sub,
                        content_mode,
                        child_state,
                    } => {
                        if !*first {
                            out.push(b',');
                        }
                        *first = false;
                        if let Some(sc) = scope {
                            let scrubbed_key = sc.apply_text(&key).map_err(map_mem_pool_err)?;
                            write_json_quoted(&scrubbed_key, out)
                                .map_err(|_| ReadError::new(500, "internal_error"))?;
                        } else {
                            out.extend_from_slice(&bytes[k_start..k_end]);
                        }
                        out.push(b':');
                        push_val(
                            &mut p,
                            Some(&key),
                            content_mode,
                            replace_sub,
                            child_state,
                            &mut stack,
                            &mut image_counter,
                            &mut truncated,
                            out,
                        )?;
                    }
                }
            }
            Frame::Arr { first, state } => {
                json_blanks(text, &mut p);
                if bytes.get(p) == Some(&b',') {
                    p += 1;
                    json_blanks(text, &mut p);
                }
                if bytes.get(p) == Some(&b']') || p >= bytes.len() {
                    if bytes.get(p) == Some(&b']') {
                        p += 1;
                    }
                    stack.pop();
                    out.push(b']');
                    continue;
                }
                let e_start = p;
                let child_state = if omit_mem {
                    match hook.on_array_element(state, text, e_start) {
                        ArrayElementAction::Recurse(cs) => cs,
                        ArrayElementAction::Skip => {
                            p = json_end(text, e_start).max(e_start + 1);
                            continue;
                        }
                    }
                } else {
                    PikaObjState::None
                };
                if !*first {
                    out.push(b',');
                }
                *first = false;
                push_val(
                    &mut p,
                    None,
                    true,
                    None,
                    child_state,
                    &mut stack,
                    &mut image_counter,
                    &mut truncated,
                    out,
                )?;
            }
        }
    }

    Ok(truncated)
}

/// Emits a bounded `<= 64 KiB` JSON string preview for pathological (`> 8,192` tokens) or invalid
/// JSON lines (`RFC-009` §6.1 `4A.5` Path (b)). When `redact == true`, stream-redacts BEFORE
/// cutting so learned secrets straddling the `64 KiB` boundary are NEVER leaked!
fn write_bounded_preview_string(
    text: &str,
    do_omit_mem: bool,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
    scope: Option<&PikaScope<'_>>,
    out: &mut Vec<u8>,
) -> Result<(), ReadError> {
    if do_omit_mem {
        let preview = omit_private_preview_bounded(
            text,
            memory_calls,
            arena_calls,
            scope,
            MAX_ENTRY_PREVIEW_BYTES,
        )
        .map_err(map_mem_pool_err)?;
        write_json_quoted(&preview, out).map_err(|_| ReadError::new(500, "internal_error"))?;
    } else if let Some(sc) = scope {
        let scrubbed = sc
            .scrub_text_windowed_prefix(text, MAX_ENTRY_PREVIEW_BYTES, None, false)
            .map_err(map_mem_pool_err)?;
        let cut = cut_bytes(&scrubbed, MAX_ENTRY_PREVIEW_BYTES);
        write_json_quoted(cut, out).map_err(|_| ReadError::new(500, "internal_error"))?;
    } else {
        let cut = cut_bytes(text, MAX_ENTRY_PREVIEW_BYTES);
        write_json_quoted(cut, out).map_err(|_| ReadError::new(500, "internal_error"))?;
    }
    Ok(())
}

/// Serializes one entry object into `out` (reusable scratch buffer) without buffering `Vec<PjlLine>`
/// or `Vec<Value>`.
#[allow(clippy::too_many_arguments)]
fn serialize_single_entry(
    seq: u32,
    offset: u64,
    line_bytes: &[u8],
    scope_kind: ReadScope,
    omit_memory_flag: bool,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
    image_url_prefix: Option<&str>,
    redact_scope: Option<&PikaScope<'_>>,
    out: &mut Vec<u8>,
) -> Result<(), ReadError> {
    let text = std::str::from_utf8(line_bytes)
        .map_err(|e| ReadError::with_message(400, "bad_request", format!("invalid utf8 entry line: {e}")))?;
    let redact = scope_kind != ReadScope::Owner;
    let do_omit_mem = redact || omit_memory_flag;
    let meta = extract_entry_envelope_meta(text);

    out.clear();
    let _ = write!(
        out,
        r#"{{"seq":{},"offset":{},"id":"#,
        i64::from(seq),
        i64::try_from(offset).unwrap_or(i64::MAX),
    );
    match meta.entry_id.as_deref() {
        Some(id) => write_json_quoted(id, out).map_err(|_| ReadError::new(500, "internal_error"))?,
        None => out.extend_from_slice(b"null"),
    }
    out.extend_from_slice(br#","parentId":"#);
    match meta.parent_id.as_deref() {
        Some(pid) => write_json_quoted(pid, out).map_err(|_| ReadError::new(500, "internal_error"))?,
        None => out.extend_from_slice(b"null"),
    }
    out.extend_from_slice(br#","type":"#);
    write_json_quoted(&meta.entry_type, out).map_err(|_| ReadError::new(500, "internal_error"))?;
    out.extend_from_slice(br#","timestamp":"#);
    match meta.timestamp.as_deref() {
        Some(ts) => write_json_quoted(ts, out).map_err(|_| ReadError::new(500, "internal_error"))?,
        None => out.extend_from_slice(b"null"),
    }
    out.extend_from_slice(br#","raw":"#);

    let token_count = count_json_tokens_bounded(text, MAX_ENTRY_DOM_NODES);
    let truncated = match token_count {
        Some(_) if text.len() <= MAX_ENTRY_DOM_RAW_BYTES => {
            // Fast small-DOM path (<= 256 KiB AND <= 8,192 tokens).
            let mut val =
                serde_json::from_str::<Value>(text).or_else(|_| parse_json_lenient(text)).unwrap_or_else(|_| Value::String(text.to_owned()));
            if do_omit_mem {
                match arena_calls {
                    Some(ac) => omit_private(&mut val, memory_calls, ac),
                    None => omit_memory(&mut val, memory_calls),
                }
            }
            for_each_image(&mut val, &mut 0, &mut |index, image| {
                image.insert("data".into(), Value::String(String::new()));
                if let Some(prefix) = image_url_prefix {
                    image.insert(
                        "src".into(),
                        Value::String(format!("{prefix}/{seq}/image/{index}")),
                    );
                }
            });
            let tr = if let Some(sc) = redact_scope {
                let pre = oversized_strings(&val);
                sc.apply_value(&mut val).map_err(map_mem_pool_err)?;
                let post = truncate_strings(&mut val);
                pre || post
            } else {
                truncate_strings(&mut val)
            };
            serde_json::to_writer(&mut *out, &val)
                .map_err(|_| ReadError::new(500, "internal_error"))?;
            tr
        }
        Some(_) => {
            // Path (a): > 256 KiB valid JSON with <= 8,192 tokens (e.g. base64 images / large text):
            // streaming JSON rewriter in O(1) RAM!
            stream_rewrite_large_valid_json(
                text,
                seq,
                image_url_prefix,
                memory_calls,
                arena_calls,
                redact_scope,
                do_omit_mem,
                out,
            )?
        }
        None => {
            // Path (b): > 8,192 tokens or invalid JSON -> bounded <= 64 KiB preview with `truncated: true`.
            // Uniform `omit_memory=1` redaction (`RFC-010` §4.3.3 item 5): when `do_omit_mem` is true,
            // runs `omit_private_preview_bounded` so Owner `omit_memory=1` previews and malformed lines
            // fail closed instead of leaking raw private content.
            write_bounded_preview_string(
                text,
                do_omit_mem,
                memory_calls,
                arena_calls,
                redact_scope,
                out,
            )?;
            true
        }
    };

    if truncated {
        out.extend_from_slice(br#","truncated":true"#);
    }
    out.push(b'}');
    Ok(())
}

/// Streaming zero-DOM `GET /sessions/:id/entries` returning raw JSON bytes (`<= 8 MiB` enforced
/// in BOTH Pass 1 and Pass 2, `RFC-009` §6.1 `4A.5`).
#[allow(clippy::too_many_arguments)]
pub async fn handle_session_entries_bytes<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    query: EntriesQuery,
    image_url_prefix: Option<&str>,
) -> Result<Vec<u8>, ReadError> {
    let pin = acquire_session_read_pin(cfg, meta, clock, session_id, scope)?;
    if entries_seq_range(&query).is_none() {
        return Ok(br#"{"items":[]}"#.to_vec());
    }
    handle_session_entries_bytes_with_pin(
        cfg,
        &pin,
        meta,
        objs,
        codec,
        clock,
        caps,
        scope,
        query,
        image_url_prefix,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_entries<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    query: EntriesQuery,
    image_url_prefix: Option<&str>,
) -> Result<Value, ReadError> {
    let bytes = handle_session_entries_bytes(
        cfg,
        meta,
        objs,
        codec,
        clock,
        caps,
        session_id,
        scope,
        query,
        image_url_prefix,
    )
    .await?;
    serde_json::from_slice(&bytes).map_err(|_| ReadError::new(500, "internal_error"))
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_entries_bytes_with_pin<M: ReadPinMeta, O: Objects>(
    _cfg: &EngineConfig,
    pin: &ReadPin,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    query: EntriesQuery,
    image_url_prefix: Option<&str>,
) -> Result<Vec<u8>, ReadError> {
    let Some((from, to)) = entries_seq_range(&query) else {
        return Ok(br#"{"items":[]}"#.to_vec());
    };
    let from_u32 = u32::try_from(from.max(0)).unwrap_or(u32::MAX);
    let limit = if query.limit == 0 {
        200
    } else {
        query.limit.clamp(1, 1000)
    };
    let page_to_u32 = u32::try_from(to)
        .unwrap_or(u32::MAX)
        .min(from_u32.saturating_add(u32::try_from(limit).unwrap_or(1000).saturating_sub(1)));

    let mut permit = acquire_scope_read_permit(caps, scope)?;
    let redact = scope != ReadScope::Owner;
    let empty_mem = BTreeSet::new();
    let mem_set = if query.omit_memory || redact {
        &pin.memory_calls
    } else {
        &empty_mem
    };

    if !redact {
        // Owner: single-pass streaming directly into JSON `Vec<u8>` up to `MAX_ENTRIES_PAGE_BYTES`.
        let mut out = Vec::with_capacity(16 * 1024);
        out.extend_from_slice(br#"{"items":["#);
        let mut entry_buf = Vec::with_capacity(4096);
        let mut emitted = 0usize;
        let mut last_seq: Option<u32> = None;
        let mut truncated_by_budget = false;
        let mut read_err: Option<ReadError> = None;

        let stream_res = stream_pinned_lines(
            pin,
            meta,
            objs,
            codec,
            clock,
            Some((from_u32, page_to_u32)),
            None,
            None,
            Some(&mut permit),
            |seq, offset, bytes| {
                if emitted >= limit || seq < from_u32 || seq > page_to_u32 {
                    return Ok(());
                }
                if let Err(e) = serialize_single_entry(
                    seq,
                    offset,
                    bytes,
                    scope,
                    query.omit_memory,
                    mem_set,
                    None,
                    image_url_prefix,
                    None,
                    &mut entry_buf,
                ) {
                    read_err = Some(e);
                    return Err(CoreError::BadRequest(BUDGET_STOP_SENTINEL.into()));
                }
                let sep = usize::from(emitted > 0);
                if emitted > 0
                    && out.len().saturating_add(sep).saturating_add(entry_buf.len()).saturating_add(64)
                        > MAX_ENTRIES_PAGE_BYTES
                {
                    truncated_by_budget = true;
                    return Err(CoreError::BadRequest(BUDGET_STOP_SENTINEL.into()));
                }
                if emitted > 0 {
                    out.push(b',');
                }
                out.extend_from_slice(&entry_buf);
                emitted += 1;
                last_seq = Some(seq);
                Ok(())
            },
        )
        .await;

        if let Some(e) = read_err {
            return Err(e);
        }
        if let Err(e) = stream_res
            && !truncated_by_budget
        {
            return Err(map_mem_pool_err(e));
        }

        out.push(b']');
        if truncated_by_budget && let Some(last) = last_seq {
            let _ = write!(
                out,
                r#","nextFrom":{},"truncatedByBudget":true"#,
                i64::from(last) + 1
            );
        }
        out.push(b'}');
        return Ok(out);
    }

    // Non-Owner (`redact == true`): streaming two-pass page scan enforcing `MAX_ENTRIES_PAGE_BYTES`
    // in BOTH Pass 1 AND Pass 2 (`RFC-009` §6.1 `4A.5`).
    let mut redact_scope = PikaScope::new();
    let mut pass1_count = 0usize;
    let mut pass1_est_bytes = 64usize;
    let mut page_end_seq: Option<u32> = None;
    let mut pass1_truncated = false;

    let pass1_res = stream_pinned_lines(
        pin,
        meta,
        objs,
        codec,
        clock,
        Some((from_u32, page_to_u32)),
        None,
        None,
        Some(&mut permit),
        |seq, _offset, bytes| {
            if pass1_count >= limit || seq < from_u32 || seq > page_to_u32 {
                return Ok(());
            }
            let text = std::str::from_utf8(bytes)
                .map_err(|e| CoreError::BadRequest(format!("invalid utf8 entry line: {e}")))?;
            let est = estimate_entry_projected_bytes(text);
            if pass1_count > 0 && pass1_est_bytes.saturating_add(est) > MAX_ENTRIES_PAGE_BYTES {
                pass1_truncated = true;
                return Err(CoreError::BadRequest(BUDGET_STOP_SENTINEL.into()));
            }
            redact_scope.discover(text)?;
            pass1_count += 1;
            pass1_est_bytes = pass1_est_bytes.saturating_add(est);
            page_end_seq = Some(seq);
            Ok(())
        },
    )
    .await;

    if let Err(e) = pass1_res
        && !pass1_truncated
    {
        return Err(map_mem_pool_err(e));
    }
    redact_scope.check_limit().map_err(map_mem_pool_err)?;

    let Some(end_seq) = page_end_seq else {
        return Ok(br#"{"items":[]}"#.to_vec());
    };

    // Pass 2: re-stream `[from_u32, end_seq]`, scrubbing & serializing one entry at a time AND
    // re-enforcing `MAX_ENTRIES_PAGE_BYTES` (always emitting `>= 1` entry).
    let mut out = Vec::with_capacity(16 * 1024);
    out.extend_from_slice(br#"{"items":["#);
    let mut entry_buf = Vec::with_capacity(4096);
    let mut emitted = 0usize;
    let mut last_seq: Option<u32> = None;
    let mut pass2_truncated = false;
    let mut read_err: Option<ReadError> = None;

    let pass2_res = stream_pinned_lines(
        pin,
        meta,
        objs,
        codec,
        clock,
        Some((from_u32, end_seq)),
        None,
        None,
        Some(&mut permit),
        |seq, offset, bytes| {
            if emitted >= pass1_count || seq < from_u32 || seq > end_seq {
                return Ok(());
            }
            if let Err(e) = serialize_single_entry(
                seq,
                offset,
                bytes,
                scope,
                true,
                mem_set,
                Some(&pin.arena_calls),
                image_url_prefix,
                Some(&redact_scope),
                &mut entry_buf,
            ) {
                read_err = Some(e);
                return Err(CoreError::BadRequest(BUDGET_STOP_SENTINEL.into()));
            }
            let sep = usize::from(emitted > 0);
            if emitted > 0
                && out.len().saturating_add(sep).saturating_add(entry_buf.len()).saturating_add(64)
                    > MAX_ENTRIES_PAGE_BYTES
            {
                pass2_truncated = true;
                return Err(CoreError::BadRequest(BUDGET_STOP_SENTINEL.into()));
            }
            if emitted > 0 {
                out.push(b',');
            }
            out.extend_from_slice(&entry_buf);
            emitted += 1;
            last_seq = Some(seq);
            Ok(())
        },
    )
    .await;

    if let Some(e) = read_err {
        return Err(e);
    }
    if let Err(e) = pass2_res
        && !pass2_truncated
    {
        return Err(map_mem_pool_err(e));
    }

    let truncated_by_budget = pass1_truncated || pass2_truncated;
    out.push(b']');
    if truncated_by_budget && let Some(last) = last_seq {
        let _ = write!(
            out,
            r#","nextFrom":{},"truncatedByBudget":true"#,
            i64::from(last) + 1
        );
    }
    out.push(b'}');
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_entries_with_pin<M: ReadPinMeta, O: Objects>(
    cfg: &EngineConfig,
    pin: &ReadPin,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    query: EntriesQuery,
    image_url_prefix: Option<&str>,
) -> Result<Value, ReadError> {
    let bytes = handle_session_entries_bytes_with_pin(
        cfg,
        pin,
        meta,
        objs,
        codec,
        clock,
        caps,
        scope,
        query,
        image_url_prefix,
    )
    .await?;
    serde_json::from_slice(&bytes).map_err(|_| ReadError::new(500, "internal_error"))
}

// ============================================================================
// GET /entries/:seq/raw — Zero-DOM & Edge Pull-Streamable
// ============================================================================

/// Owned `'static` pull state for Edge streaming `/entries/:seq/raw` (`> 4 MiB` lines/outputs)
/// holding `MemPermit` until EOF (`RFC-009` §6.1 `4A.5`).
pub struct PreparedRawStream {
    raw_str: String,
    scope: PikaScope<'static>,
    hook: OwnedPikaOmitMemoryHook,
    cursor: RawStreamCursor,
    _permit: MemPermit,
}

enum RawStreamCursor {
    Direct { pos: usize },
    Json(JsonScrubCursor<OwnedPikaOmitMemoryHook>),
}

impl PreparedRawStream {
    /// Pulls the next `<= max_bytes` chunk (`64 KiB` on Edge `wasm32`) or `Ok(None)` at EOF.
    pub fn next_chunk(&mut self, max_bytes: usize) -> Result<Option<Vec<u8>>, ReadError> {
        let cap = max_bytes.max(1024);
        match &mut self.cursor {
            RawStreamCursor::Direct { pos } => {
                let bytes = self.raw_str.as_bytes();
                if *pos >= bytes.len() {
                    return Ok(None);
                }
                let end = (*pos + cap).min(bytes.len());
                let slice = bytes[*pos..end].to_vec();
                *pos = end;
                Ok(Some(slice))
            }
            RawStreamCursor::Json(cur) => self
                .scope
                .next_json_scrub_chunk(cur, &self.raw_str, &self.hook, cap)
                .map_err(map_mem_pool_err),
        }
    }

    pub fn raw_len(&self) -> usize {
        self.raw_str.len()
    }

    pub fn is_direct(&self) -> bool {
        matches!(self.cursor, RawStreamCursor::Direct { .. })
    }
}

fn can_fast_path_owner_omit_memory(raw_str: &str, memory_calls: &BTreeSet<String>) -> bool {
    if raw_str.contains(['\n', '\r']) || has_lone_surrogate(raw_str) {
        return false;
    }
    let trimmed = raw_str.trim_start();
    let start = raw_str.len() - trimmed.len();
    if !trimmed.starts_with('{') {
        return false;
    }
    if count_json_tokens_bounded(raw_str, usize::MAX / 2).is_none() {
        return false;
    }
    matches!(
        PikaOmitMemoryHook::new(memory_calls).root_state(raw_str, start),
        PikaObjState::None
    )
}

/// Prepares an owned `'static` pull-streamable `/raw` response (runs Pass-1 discovery BEFORE HTTP `200`,
/// failing closed on `ScopeLimitExceeded`, `NotFound`, or `MemPoolBusy`).
#[allow(clippy::too_many_arguments)]
pub async fn prepare_session_raw_stream<M: ReadPinMeta, O: Objects>(
    pin: &ReadPin,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    seq: i64,
    omit_memory_flag: bool,
) -> Result<PreparedRawStream, ReadError> {
    let Ok(seq_u32) = u32::try_from(seq) else {
        return Err(ReadError::not_found());
    };
    let mut permit = acquire_scope_read_permit(caps, scope)?;
    let found = read_pinned_single_line_owned(
        pin,
        meta,
        objs,
        codec,
        clock,
        Some((seq_u32, seq_u32)),
        None,
        None,
        Some(&mut permit),
    )
    .await
    .map_err(map_mem_pool_err)?;
    let (_, _, line_bytes) = found.ok_or_else(ReadError::not_found)?;
    let raw_str = String::from_utf8(line_bytes)
        .map_err(|e| ReadError::from_err(anyhow::anyhow!("invalid utf8 entry line: {e}")))?;

    let mem_arc = Arc::new(pin.memory_calls.clone());

    if scope == ReadScope::Owner {
        let hook = OwnedPikaOmitMemoryHook::new(mem_arc);
        if !omit_memory_flag || can_fast_path_owner_omit_memory(&raw_str, &pin.memory_calls) {
            return Ok(PreparedRawStream {
                raw_str,
                scope: PikaScope::new(),
                hook,
                cursor: RawStreamCursor::Direct { pos: 0 },
                _permit: permit,
            });
        }
        let dummy_scope = PikaScope::new();
        let cursor = dummy_scope
            .new_json_scrub_cursor(&raw_str, &hook, false)
            .map_err(map_mem_pool_err)?;
        return Ok(PreparedRawStream {
            raw_str,
            scope: dummy_scope,
            hook,
            cursor: RawStreamCursor::Json(cursor),
            _permit: permit,
        });
    }

    let hook = OwnedPikaOmitMemoryHook::with_arena(mem_arc, Arc::new(pin.arena_calls.clone()));
    let mut redact_scope = PikaScope::new();
    redact_scope.discover(&raw_str).map_err(map_mem_pool_err)?;
    redact_scope.check_limit().map_err(map_mem_pool_err)?;
    let cursor = redact_scope
        .new_json_scrub_cursor(&raw_str, &hook, true)
        .map_err(map_mem_pool_err)?;
    Ok(PreparedRawStream {
        raw_str,
        scope: redact_scope,
        hook,
        cursor: RawStreamCursor::Json(cursor),
        _permit: permit,
    })
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_raw<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    seq: i64,
    omit_memory_flag: bool,
) -> Result<String, ReadError> {
    let pin = acquire_session_read_pin(cfg, meta, clock, session_id, scope)?;
    handle_session_raw_with_pin(
        &pin,
        meta,
        objs,
        codec,
        clock,
        caps,
        scope,
        seq,
        omit_memory_flag,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_raw_with_pin<M: ReadPinMeta, O: Objects>(
    pin: &ReadPin,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    seq: i64,
    omit_memory_flag: bool,
) -> Result<String, ReadError> {
    let mut stream = prepare_session_raw_stream(
        pin,
        meta,
        objs,
        codec,
        clock,
        caps,
        scope,
        seq,
        omit_memory_flag,
    )
    .await?;

    if matches!(stream.cursor, RawStreamCursor::Direct { .. }) {
        return Ok(stream.raw_str);
    }

    let mut out = Vec::with_capacity(stream.raw_str.len().min(256 * 1024));
    while let Some(chunk) = stream.next_chunk(64 * 1024)? {
        if out.len().saturating_add(chunk.len()) > MAX_BUFFERED_RAW_RESPONSE_BYTES {
            return Err(ReadError::with_message(
                413,
                "payload_too_large",
                format!(
                    "buffered raw response exceeds {} MiB cap",
                    MAX_BUFFERED_RAW_RESPONSE_BYTES / (1024 * 1024)
                ),
            ));
        }
        out.extend_from_slice(&chunk);
    }
    String::from_utf8(out).map_err(|_| ReadError::new(500, "internal_error"))
}

// ============================================================================
// GET /entries/:seq/image/:idx — Key-Order-Safe O(1)-RAM Scan
// ============================================================================

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_image<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    seq: i64,
    block_index: usize,
) -> Result<(String, Vec<u8>), ReadError> {
    let pin = acquire_session_read_pin(cfg, meta, clock, session_id, scope)?;
    handle_session_image_with_pin(
        &pin,
        meta,
        objs,
        codec,
        clock,
        caps,
        scope,
        seq,
        block_index,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_image_with_pin<M: ReadPinMeta, O: Objects>(
    pin: &ReadPin,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    seq: i64,
    block_index: usize,
) -> Result<(String, Vec<u8>), ReadError> {
    let Ok(seq_u32) = u32::try_from(seq) else {
        return Err(ReadError::not_found());
    };
    let mut permit = acquire_read_permit(caps, MemOpClass::EdgePagedRead)?;
    let found = read_pinned_single_line_owned(
        pin,
        meta,
        objs,
        codec,
        clock,
        Some((seq_u32, seq_u32)),
        None,
        None,
        Some(&mut permit),
    )
    .await
    .map_err(map_mem_pool_err)?;
    let (_, _, line_bytes) = found.ok_or_else(ReadError::not_found)?;
    if line_bytes.len() > 4 * 1024 * 1024 {
        permit
            .try_upgrade_to(64 * 1024 * 1024)
            .map_err(|e| map_mem_pool_err(CoreError::from(e)))?;
    }
    let text = String::from_utf8(line_bytes)
        .map_err(|e| ReadError::from_err(anyhow::anyhow!("invalid utf8 entry line: {e}")))?;

    let omit_mem = scope != ReadScope::Owner;
    let target_span = locate_image_block_key_order_safe(
        &text,
        omit_mem,
        &pin.memory_calls,
        omit_mem.then_some(&pin.arena_calls),
        block_index,
    );
    let Some((mime, data_start, data_end)) = target_span else {
        return Err(ReadError::not_found());
    };
    let raw_inner = &text[data_start + 1..data_end - 1];
    let decoded = if raw_inner.contains('\\') {
        let mut unescaped = String::with_capacity(raw_inner.len());
        let mut p = 0usize;
        decode_json_string_chunk(raw_inner.as_bytes(), &mut p, &mut unescaped, usize::MAX);
        base64_decode(&unescaped)
    } else {
        base64_decode(raw_inner)
    };
    // Drop owned `text` immediately after base64 decode before returning!
    drop(text);
    let bytes = decoded.ok_or_else(ReadError::not_found)?;
    Ok((validate_image_mime(Some(&mime)).to_owned(), bytes))
}

/// Key-order-safe two-pass `O(1)`-RAM image locator (`RFC-009` §6.1 `4A.5`):
/// Classifies every object's omission state via [`PikaOmitMemoryHook`] BEFORE traversing its
/// children (so `"content"` appearing before `"role"` / `"toolName"` / `"details"` / `"nestedCalls"`
/// is still omitted identically to `omit_memory`!), then locates non-omitted image block
/// `target_idx` returning `(mime, quoted_data_start, quoted_data_end)`.
fn locate_image_block_key_order_safe(
    s: &str,
    omit_mem: bool,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
    target_idx: usize,
) -> Option<(String, usize, usize)> {
    enum ImgFrame {
        Obj {
            pos: usize,
            state: PikaObjState,
        },
        Arr {
            pos: usize,
            state: PikaObjState,
        },
    }

    let hook = match arena_calls {
        Some(ac) => PikaOmitMemoryHook::with_arena(memory_calls, ac),
        None => PikaOmitMemoryHook::new(memory_calls),
    };
    let bytes = s.as_bytes();
    let mut p = 0usize;
    json_blanks(s, &mut p);
    if bytes.get(p) != Some(&b'{') {
        return None;
    }

    let root_state = if omit_mem {
        hook.root_state(s, p)
    } else {
        PikaObjState::None
    };

    let mut cur_idx = 0usize;
    let mut stack: Vec<ImgFrame> = Vec::with_capacity(16);

    let inspect_img_obj = |obj_start: usize| -> Option<(String, usize, usize)> {
        let mut is_img = false;
        let mut mime: Option<String> = None;
        let mut data_span: Option<(usize, usize)> = None;
        let mut source_data_span: Option<(usize, usize)> = None;
        for_each_obj_field(s, obj_start, |k, vs, ve| {
            match k {
                "type" => {
                    if decode_small_json_string(s, vs, ve, 32).as_deref() == Some("image") {
                        is_img = true;
                    }
                }
                "mimeType" => {
                    if mime.is_none() {
                        mime = decode_small_json_string(s, vs, ve, 128);
                    }
                }
                "media_type" => {
                    if mime.is_none() {
                        mime = decode_small_json_string(s, vs, ve, 128);
                    }
                }
                "data" if bytes.get(vs) == Some(&b'"') => {
                    data_span = Some((vs, ve));
                }
                "source" if bytes.get(vs) == Some(&b'{') => {
                    for_each_obj_field(s, vs, |sk, svs, sve| {
                        if sk == "data" && bytes.get(svs) == Some(&b'"') {
                            source_data_span = Some((svs, sve));
                        } else if (sk == "media_type" || sk == "mimeType") && mime.is_none() {
                            mime = decode_small_json_string(s, svs, sve, 128);
                        }
                        true
                    });
                }
                _ => {}
            }
            true
        });
        if is_img && let Some((ds, de)) = data_span.or(source_data_span) {
            Some((mime.unwrap_or_else(|| "image/png".to_owned()), ds, de))
        } else {
            None
        }
    };

    // Check root itself in case root is an image object.
    if let Some(found) = inspect_img_obj(p) {
        if cur_idx == target_idx {
            return Some(found);
        }
        cur_idx += 1;
    }

    stack.push(ImgFrame::Obj {
        pos: p + 1,
        state: root_state,
    });

    while let Some(frame) = stack.last_mut() {
        match frame {
            ImgFrame::Obj { pos, state } => {
                json_blanks(s, pos);
                if bytes.get(*pos) == Some(&b',') {
                    *pos += 1;
                    json_blanks(s, pos);
                }
                if bytes.get(*pos) == Some(&b'}') || *pos >= bytes.len() {
                    stack.pop();
                    continue;
                }
                let k_start = *pos;
                let k_end = json_end(s, k_start);
                let key = decode_small_json_string(s, k_start, k_end, 4096).unwrap_or_default();
                *pos = k_end;
                json_blanks(s, pos);
                if bytes.get(*pos) == Some(&b':') {
                    *pos += 1;
                }
                json_blanks(s, pos);
                let v_start = *pos;
                let v_end = json_end(s, v_start);
                *pos = v_end;

                let child_state = if omit_mem {
                    match hook.on_field(state, &key, s, v_start) {
                        FieldAction::OmitField | FieldAction::ReplaceLiteral(_) => continue,
                        FieldAction::Recurse { child_state, .. } => child_state,
                    }
                } else {
                    PikaObjState::None
                };

                match bytes.get(v_start) {
                    Some(&b'{') => {
                        if let Some(found) = inspect_img_obj(v_start) {
                            if cur_idx == target_idx {
                                return Some(found);
                            }
                            cur_idx += 1;
                            continue;
                        }
                        if stack.len() < 1024 {
                            stack.push(ImgFrame::Obj {
                                pos: v_start + 1,
                                state: child_state,
                            });
                        }
                    }
                    Some(&b'[') if stack.len() < 1024 => {
                        stack.push(ImgFrame::Arr {
                            pos: v_start + 1,
                            state: child_state,
                        });
                    }
                    _ => {}
                }
            }
            ImgFrame::Arr { pos, state } => {
                json_blanks(s, pos);
                if bytes.get(*pos) == Some(&b',') {
                    *pos += 1;
                    json_blanks(s, pos);
                }
                if bytes.get(*pos) == Some(&b']') || *pos >= bytes.len() {
                    stack.pop();
                    continue;
                }
                let e_start = *pos;
                let e_end = json_end(s, e_start);
                *pos = e_end;

                let child_state = if omit_mem {
                    match hook.on_array_element(state, s, e_start) {
                        ArrayElementAction::Recurse(cs) => cs,
                        ArrayElementAction::Skip => continue,
                    }
                } else {
                    PikaObjState::None
                };

                match bytes.get(e_start) {
                    Some(&b'{') => {
                        if let Some(found) = inspect_img_obj(e_start) {
                            if cur_idx == target_idx {
                                return Some(found);
                            }
                            cur_idx += 1;
                            continue;
                        }
                        if stack.len() < 1024 {
                            stack.push(ImgFrame::Obj {
                                pos: e_start + 1,
                                state: child_state,
                            });
                        }
                    }
                    Some(&b'[') if stack.len() < 1024 => {
                        stack.push(ImgFrame::Arr {
                            pos: e_start + 1,
                            state: child_state,
                        });
                    }
                    _ => {}
                }
            }
        }
    }

    None
}

/// Streams a session JSONL export frame-by-frame (`O(1 frame)` RAM) directly into `out`.
/// For `ReadScope::Public` / `ReadScope::Agent`, runs `stream_two_pass_redacted_session` with the
/// fail-closed `2 MiB` `Scope::discover` cap (`503` if exceeded).
#[allow(clippy::too_many_arguments)]
pub async fn stream_session_export<M: Meta, O: Objects, W: std::io::Write>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    out: &mut W,
) -> Result<(), ReadError> {
    let pin = acquire_session_read_pin(cfg, meta, clock, session_id, scope)?;
    let mut permit = crate::split_rpc::acquire_export_permit(caps, &pin)
        .map_err(map_mem_pool_err)?;

    if scope == ReadScope::Owner {
        stream_pinned_lines(
            &pin,
            meta,
            objs,
            codec,
            clock,
            None,
            Some((0, pin.snapshot_end_off)),
            None,
            Some(&mut permit),
            |_seq, _off, bytes| {
                out.write_all(bytes)
                    .map_err(|e| CoreError::Internal(e.into()))?;
                out.write_all(b"\n")
                    .map_err(|e| CoreError::Internal(e.into()))?;
                Ok(())
            },
        )
        .await
        .map_err(map_mem_pool_err)?;
        return Ok(());
    }

    stream_two_pass_redacted_session(
        &pin,
        meta,
        objs,
        codec,
        clock,
        None,
        None,
        Some(&mut permit),
        out,
        |_seq, writer| {
            writer
                .write_all(b"\n")
                .map_err(|e| CoreError::Internal(e.into()))
        },
    )
    .await
    .map_err(map_mem_pool_err)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_export<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
) -> Result<Vec<u8>, ReadError> {
    let mut out = Vec::new();
    stream_session_export(cfg, meta, objs, codec, clock, caps, session_id, scope, &mut out).await?;
    Ok(out)
}

#[cfg(test)]
mod single_pass_rewrite_tests {
    use super::*;

    #[test]
    fn stream_rewrite_large_valid_json_single_pass_handles_deep_nesting_and_images() {
        // Construct a 50-level nested (100 containers) JSON payload containing an image block
        // whose `"data"` comes BEFORE `"type":"image"` as well as a normal image block.
        let mut raw = String::new();
        for _ in 0..50 {
            raw.push_str(r#"{"nested":["#);
        }
        raw.push_str(r#"{"data":"QUJDRA==","type":"image","mimeType":"image/png"},{"type":"image","data":"RVFG","src":"old"}"#);
        for _ in 0..50 {
            raw.push_str("]}");
        }
        let mut out = Vec::new();
        let mem = BTreeSet::new();
        let trunc = stream_rewrite_large_valid_json(
            &raw,
            7,
            Some("/api/v1/sessions/s1/entries"),
            &mem,
            None,
            None,
            false,
            &mut out,
        )
        .unwrap();
        assert!(!trunc);
        let parsed: Value = serde_json::from_slice(&out).expect("rewritten JSON must be valid");
        let mut cur = &parsed;
        for _ in 0..49 {
            cur = &cur["nested"][0];
        }
        let leaf = &cur["nested"];
        assert_eq!(leaf[0]["data"], "");
        assert_eq!(leaf[0]["src"], "/api/v1/sessions/s1/entries/7/image/0");
        assert_eq!(leaf[1]["data"], "");
        assert_eq!(leaf[1]["src"], "/api/v1/sessions/s1/entries/7/image/1");
    }
}
