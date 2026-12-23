//! Unified zero-DOM streaming JSONL line extractor (`RFC-007` §3.2.2, `RFC-009` §6.1 `4A.2`/`4A.4`).
//!
//! Handles all line sizes (bytes to 32 MiB) through ONE zero-allocation byte-level JSON
//! callback scanner (`for_each_obj_field` / `for_each_array_elem`) in O(1) RAM, without ever
//! building a full-line `serde_json::Value` DOM tree or `Vec<&RawValue>`.

use std::borrow::Cow;
use std::io::Write;

use serde_json::Value;

use super::herder::extract_herder_line;
use super::parse::{
    ARENA_AGENT_TYPE, ARENA_CALLS_TYPE, ARENA_CUSTOM_TYPE, ARENA_READY_CUSTOM_TYPE,
    COMMAND_CUSTOM_TYPE, ExtractedLine, ExtractedToolCall, FACTS_ARGUMENTS_INLINE_LIMIT,
    FACTS_MAX_LINE_BYTES, FACTS_REWRITE_INLINE_LIMIT, FACTS_TOOL_ARGS_INLINE_LIMIT,
    FACTS_TOOL_CALL_COUNT_INLINE_LIMIT, FOLD_TEXT_INLINE_LIMIT, LINK_CUSTOM_TYPE,
    LineFactPayload, MAX_ASSISTANT_TOOL_CALLS_JSON_BYTES, MAX_ASSISTANT_TOOL_CALLS_PER_LINE,
    MAX_ENTRY_DOC_DRAFTS_JSON_BYTES, MAX_MEMORY_TOOL_CALLS_PER_LINE, MAX_PDX_LINE_TOOL_ARGS_BYTES,
    MEMORY_CALLS_TYPE, ParsedUsage, ROOM_MEMORY_CUSTOM_TYPE, SESSION_KIND_CUSTOM_TYPE,
    SPOKESMAN_CUSTOM_TYPE, SUMMARY_CHARS, SessionLineFact, TEXT_BYTES, TIMING_CUSTOM_TYPE,
    TOOL_CALL_BYTES, TOOL_RESULT_BYTES, TailLineFacts, USER_TEXT_CHARS, append_tool_args_doc,
    build_user_fact, calls_contain_private_tool, cut_to, encode_tail_facts, is_arena_tool,
    is_memory_tool, is_private_tool, pricing_state_for, push_doc_draft, session_id_from_file,
    str_field, strip_marker, usage_tuple_opt,
};
use super::reducer::tool_summary_from_json;
use crate::EngineConfig;
use crate::arena::extract_arena_event_from_data;
use crate::pdx::PdxStreamKind;
use crate::pricing::RECORDED;
use crate::redact::{self, PikaScope, scrub_text};
use crate::requests;
use crate::search_seam::{DocDraft, SearchKind};
use crate::util::{
    bare_model, cut_bytes, cut_chars, one_line, parse_iso_ms, parse_json_lenient,
    replace_lone_surrogates,
};

const RAW_META_MAX_BYTES: usize = 256 * 1024;
const RAW_EXTRACT_WINDOW_BYTES: usize = TEXT_BYTES + 1024;
/// Total cap on small `toolCall.arguments` parsed into `Value` for JSON secret-field redaction
/// within one assistant line so pathological lines with thousands of tool calls stay `<= 4 MiB`.
const MAX_PARSED_TOOL_DOC_BYTES: usize = 512 * 1024;
const SESSION_LINK_ID_MAX_BYTES: usize = 256;
const SESSION_LINK_LONG_MAX_BYTES: usize = 2_048;
const COMMAND_TEXT_MAX_BYTES: usize = 2_048;
const COMMAND_EXT_MAX_BYTES: usize = 256;

#[derive(Default)]
struct CountingWriter(usize);

impl Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn json_serialized_len<T: serde::Serialize + ?Sized>(val: &T) -> usize {
    let mut w = CountingWriter(0);
    let _ = serde_json::to_writer(&mut w, val);
    w.0
}

fn cap_bytes_owned(s: String, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        s
    } else {
        cut_bytes(&s, max_bytes).to_owned()
    }
}

fn cap_opt_bytes(s: Option<String>, max_bytes: usize) -> Option<String> {
    s.map(|v| cap_bytes_owned(v, max_bytes))
}

#[inline]
fn skip_ws(b: &[u8], pos: &mut usize) {
    while *pos < b.len() && matches!(b[*pos], b' ' | b'\t' | b'\r' | b'\n') {
        *pos += 1;
    }
}

fn skip_json_string(b: &[u8], pos: &mut usize) -> bool {
    if b.get(*pos) != Some(&b'"') {
        return false;
    }
    *pos += 1;
    while *pos < b.len() {
        let c = b[*pos];
        if c == b'"' {
            *pos += 1;
            return true;
        }
        if c == b'\\' {
            *pos += 1;
            let Some(&esc) = b.get(*pos) else {
                return false;
            };
            match esc {
                b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {
                    *pos += 1;
                }
                b'u' => {
                    if *pos + 5 > b.len() {
                        return false;
                    }
                    if !b[*pos + 1..*pos + 5].iter().all(u8::is_ascii_hexdigit) {
                        return false;
                    }
                    *pos += 5;
                }
                _ => return false,
            }
            continue;
        }
        if c < 0x20 {
            return false;
        }
        *pos += 1;
    }
    false
}

fn skip_json_number(b: &[u8], pos: &mut usize) -> bool {
    let start = *pos;
    if b.get(*pos) == Some(&b'-') {
        *pos += 1;
    }
    match b.get(*pos) {
        Some(&b'0') => {
            *pos += 1;
        }
        Some(c) if c.is_ascii_digit() => {
            *pos += 1;
            while *pos < b.len() && b[*pos].is_ascii_digit() {
                *pos += 1;
            }
        }
        _ => {
            *pos = start;
            return false;
        }
    }
    if b.get(*pos) == Some(&b'.') {
        *pos += 1;
        if !b.get(*pos).is_some_and(u8::is_ascii_digit) {
            return false;
        }
        while *pos < b.len() && b[*pos].is_ascii_digit() {
            *pos += 1;
        }
    }
    if matches!(b.get(*pos), Some(b'e' | b'E')) {
        *pos += 1;
        if matches!(b.get(*pos), Some(b'+' | b'-')) {
            *pos += 1;
        }
        if !b.get(*pos).is_some_and(u8::is_ascii_digit) {
            return false;
        }
        while *pos < b.len() && b[*pos].is_ascii_digit() {
            *pos += 1;
        }
    }
    true
}

#[derive(Clone, Copy)]
enum SkipFrame {
    ObjKeyOrEnd,
    ObjKey,
    ObjCommaOrEnd,
    ArrValOrEnd,
    ArrVal,
    ArrCommaOrEnd,
}

/// Iterative zero-recursion JSON value skipper (handles arbitrary nesting depth in O(N) time
/// and O(depth) bytes without overflowing the call stack or allocating `Vec<&RawValue>`).
fn skip_json_value(b: &[u8], pos: &mut usize) -> bool {
    let mut stack: Vec<SkipFrame> = Vec::new();
    let mut expect_value = true;

    loop {
        if expect_value {
            skip_ws(b, pos);
            let Some(&c) = b.get(*pos) else {
                return false;
            };
            match c {
                b'"' => {
                    if !skip_json_string(b, pos) {
                        return false;
                    }
                    expect_value = false;
                }
                b'{' => {
                    *pos += 1;
                    stack.push(SkipFrame::ObjKeyOrEnd);
                    expect_value = false;
                }
                b'[' => {
                    *pos += 1;
                    stack.push(SkipFrame::ArrValOrEnd);
                    expect_value = false;
                }
                b't' => {
                    if b.get(*pos..*pos + 4) != Some(b"true") {
                        return false;
                    }
                    *pos += 4;
                    expect_value = false;
                }
                b'f' => {
                    if b.get(*pos..*pos + 5) != Some(b"false") {
                        return false;
                    }
                    *pos += 5;
                    expect_value = false;
                }
                b'n' => {
                    if b.get(*pos..*pos + 4) != Some(b"null") {
                        return false;
                    }
                    *pos += 4;
                    expect_value = false;
                }
                b'-' | b'0'..=b'9' => {
                    if !skip_json_number(b, pos) {
                        return false;
                    }
                    expect_value = false;
                }
                _ => return false,
            }
            if stack.is_empty() {
                return true;
            }
            continue;
        }

        let Some(frame) = stack.pop() else {
            return true;
        };
        skip_ws(b, pos);
        match frame {
            SkipFrame::ObjKeyOrEnd => {
                if b.get(*pos) == Some(&b'}') {
                    *pos += 1;
                    if stack.is_empty() {
                        return true;
                    }
                } else {
                    if !skip_json_string(b, pos) {
                        return false;
                    }
                    skip_ws(b, pos);
                    if b.get(*pos) != Some(&b':') {
                        return false;
                    }
                    *pos += 1;
                    stack.push(SkipFrame::ObjCommaOrEnd);
                    expect_value = true;
                }
            }
            SkipFrame::ObjKey => {
                if !skip_json_string(b, pos) {
                    return false;
                }
                skip_ws(b, pos);
                if b.get(*pos) != Some(&b':') {
                    return false;
                }
                *pos += 1;
                stack.push(SkipFrame::ObjCommaOrEnd);
                expect_value = true;
            }
            SkipFrame::ObjCommaOrEnd => match b.get(*pos) {
                Some(&b',') => {
                    *pos += 1;
                    stack.push(SkipFrame::ObjKey);
                }
                Some(&b'}') => {
                    *pos += 1;
                    if stack.is_empty() {
                        return true;
                    }
                }
                _ => return false,
            },
            SkipFrame::ArrValOrEnd => {
                if b.get(*pos) == Some(&b']') {
                    *pos += 1;
                    if stack.is_empty() {
                        return true;
                    }
                } else {
                    stack.push(SkipFrame::ArrCommaOrEnd);
                    expect_value = true;
                }
            }
            SkipFrame::ArrVal => {
                stack.push(SkipFrame::ArrCommaOrEnd);
                expect_value = true;
            }
            SkipFrame::ArrCommaOrEnd => match b.get(*pos) {
                Some(&b',') => {
                    *pos += 1;
                    stack.push(SkipFrame::ArrVal);
                }
                Some(&b']') => {
                    *pos += 1;
                    if stack.is_empty() {
                        return true;
                    }
                }
                _ => return false,
            },
        }
    }
}

/// Zero-allocation callback scanner over top-level fields of a JSON object (`{ ... }`).
///
/// Invokes `on_field(decoded_key, raw_value_slice)` for each key/value pair in wire order
/// (so overwriting a local `Option<&str>` preserves JSON's last-duplicate-key-wins semantics).
/// Returns `true` iff `raw` is a syntactically valid JSON object with no trailing garbage.
pub fn for_each_obj_field<'a>(raw: &'a str, mut on_field: impl FnMut(&str, &'a str)) -> bool {
    let b = raw.as_bytes();
    let mut pos = 0usize;
    skip_ws(b, &mut pos);
    if b.get(pos) != Some(&b'{') {
        return false;
    }
    pos += 1;
    skip_ws(b, &mut pos);
    if b.get(pos) == Some(&b'}') {
        pos += 1;
        skip_ws(b, &mut pos);
        return pos == b.len();
    }

    let mut key_buf = String::new();
    loop {
        skip_ws(b, &mut pos);
        let k_start = pos;
        if !skip_json_string(b, &mut pos) {
            return false;
        }
        let k_end = pos;
        skip_ws(b, &mut pos);
        if b.get(pos) != Some(&b':') {
            return false;
        }
        pos += 1;
        skip_ws(b, &mut pos);
        let v_start = pos;
        if !skip_json_value(b, &mut pos) {
            return false;
        }
        let v_end = pos;

        let inner_key = &b[k_start + 1..k_end - 1];
        let key_str: &str = if !inner_key.contains(&b'\\') {
            &raw[k_start + 1..k_end - 1]
        } else {
            key_buf.clear();
            let mut kp = 0usize;
            redact::decode_json_string_chunk(inner_key, &mut kp, &mut key_buf, 4096);
            key_buf.as_str()
        };
        on_field(key_str, &raw[v_start..v_end]);

        skip_ws(b, &mut pos);
        match b.get(pos) {
            Some(&b',') => {
                pos += 1;
            }
            Some(&b'}') => {
                pos += 1;
                skip_ws(b, &mut pos);
                return pos == b.len();
            }
            _ => return false,
        }
    }
}

/// Zero-allocation callback scanner over elements of a JSON array (`[ ... ]`).
///
/// Invokes `on_elem(raw_element_slice)` for each element in order without allocating a `Vec`.
/// Returns `true` iff `raw` is a syntactically valid JSON array with no trailing garbage.
pub fn for_each_array_elem<'a>(raw: &'a str, mut on_elem: impl FnMut(&'a str)) -> bool {
    let b = raw.as_bytes();
    let mut pos = 0usize;
    skip_ws(b, &mut pos);
    if b.get(pos) != Some(&b'[') {
        return false;
    }
    pos += 1;
    skip_ws(b, &mut pos);
    if b.get(pos) == Some(&b']') {
        pos += 1;
        skip_ws(b, &mut pos);
        return pos == b.len();
    }

    loop {
        skip_ws(b, &mut pos);
        let v_start = pos;
        if !skip_json_value(b, &mut pos) {
            return false;
        }
        let v_end = pos;
        on_elem(&raw[v_start..v_end]);

        skip_ws(b, &mut pos);
        match b.get(pos) {
            Some(&b',') => {
                pos += 1;
            }
            Some(&b']') => {
                pos += 1;
                skip_ws(b, &mut pos);
                return pos == b.len();
            }
            _ => return false,
        }
    }
}

fn is_valid_json_object(raw: &str) -> bool {
    let b = raw.as_bytes();
    let mut pos = 0usize;
    skip_ws(b, &mut pos);
    if b.get(pos) != Some(&b'{') {
        return false;
    }
    if !skip_json_value(b, &mut pos) {
        return false;
    }
    skip_ws(b, &mut pos);
    pos == b.len()
}

fn prepare_lenient_line(raw_line: &str) -> Cow<'_, str> {
    if is_valid_json_object(raw_line) {
        return Cow::Borrowed(raw_line);
    }
    if raw_line.len() <= redact::MAX_DOM_JSON_BYTES
        && let Some(fixed) = replace_lone_surrogates(raw_line)
    {
        return Cow::Owned(fixed);
    }
    Cow::Borrowed(raw_line)
}

/// Decodes up to `max_bytes` of a JSON string literal slice (including quotes) without allocating
/// the full decoded string, returning `(decoded_prefix, total_decoded_bytes)`.
pub fn raw_str_prefix_str(raw: &str, max_bytes: usize) -> Option<(String, usize)> {
    let bytes = raw.as_bytes();
    if bytes.len() < 2 || bytes[0] != b'"' || bytes[bytes.len() - 1] != b'"' {
        return None;
    }
    let inner = &bytes[1..bytes.len() - 1];
    let mut out = String::with_capacity(inner.len().min(max_bytes));
    let mut pos = 0usize;
    redact::decode_json_string_chunk(inner, &mut pos, &mut out, max_bytes);
    let total_len = if pos >= inner.len() {
        out.len()
    } else {
        redact::json_string_decoded_len(inner)
    };
    Some((out, total_len))
}

fn decode_opt_str(raw: Option<&str>, max_bytes: usize) -> Option<String> {
    raw.and_then(|v| raw_str_prefix_str(v, max_bytes).map(|(s, _)| s))
}

fn decode_opt_tool_call_id_pair(raw: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(v041) = decode_opt_str(raw, redact::TOOL_CALL_ID_MAX_BYTES) else {
        return (None, None);
    };
    let canon_len = redact::truncate_tool_call_id(&v041).len();
    if v041.len() > canon_len {
        let canon = v041[..canon_len].to_owned();
        (Some(canon), Some(v041))
    } else {
        (Some(v041), None)
    }
}

fn decode_opt_tool_call_id(raw: Option<&str>) -> Option<String> {
    decode_opt_tool_call_id_pair(raw).0
}

fn decode_opt_int(raw: Option<&str>) -> Option<i64> {
    let v = raw?;
    if v.len() > 64 {
        return None;
    }
    let parsed: Value = serde_json::from_str(v).ok()?;
    parsed
        .as_i64()
        .or_else(|| parsed.as_f64().filter(|f| f.is_finite()).map(|f| f.round() as i64))
}

fn decode_opt_f64(raw: Option<&str>) -> Option<f64> {
    let v = raw?;
    if v.len() > 64 {
        return None;
    }
    serde_json::from_str::<Value>(v).ok()?.as_f64()
}

fn decode_opt_bool(raw: Option<&str>) -> Option<bool> {
    match raw? {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

fn decode_opt_time(raw: Option<&str>) -> Option<i64> {
    let v = raw?;
    if v.starts_with('"') {
        let (s, _) = raw_str_prefix_str(v, 128)?;
        parse_iso_ms(&s)
    } else {
        decode_opt_int(Some(v))
    }
}

fn raw_small_value(raw: &str, max_bytes: usize) -> Option<Value> {
    if raw.len() > max_bytes {
        return None;
    }
    parse_json_lenient(raw).ok()
}

struct StreamingContentScan {
    text_window: String,
    text_truncated: bool,
    content_size: i64,
    thinking: bool,
    first_text_160: Option<String>,
}

fn scan_raw_content(content: Option<&str>, max_text_bytes: usize) -> StreamingContentScan {
    let mut scan = StreamingContentScan {
        text_window: String::new(),
        text_truncated: false,
        content_size: 0,
        thinking: false,
        first_text_160: None,
    };
    let Some(s) = content else {
        return scan;
    };
    if s.starts_with('"') {
        if let Some((prefix, total)) = raw_str_prefix_str(s, max_text_bytes) {
            scan.content_size = total as i64;
            scan.text_truncated = total > prefix.len();
            scan.text_window = prefix;
        }
        return scan;
    }
    if !s.starts_with('[') {
        return scan;
    }
    let mut any_text = false;
    let ok = for_each_array_elem(s, |block| {
        let mut btype: Option<&str> = None;
        let mut data_raw: Option<&str> = None;
        let mut text_raw: Option<&str> = None;
        if !for_each_obj_field(block, |k, v| match k {
            "type" => btype = Some(v),
            "data" => data_raw = Some(v),
            "text" => text_raw = Some(v),
            _ => {}
        }) {
            return;
        }
        match decode_opt_str(btype, 64).as_deref() {
            Some("thinking") => {
                scan.thinking = true;
            }
            Some("image") => {
                if let Some(dr) = data_raw {
                    let b = dr.as_bytes();
                    if b.len() >= 2 && b[0] == b'"' && b[b.len() - 1] == b'"' {
                        scan.content_size = scan.content_size.saturating_add(
                            redact::json_string_decoded_len(&b[1..b.len() - 1]) as i64,
                        );
                    }
                }
            }
            Some("text") => {
                let Some(tr) = text_raw else {
                    return;
                };
                let b = tr.as_bytes();
                if b.len() < 2 || b[0] != b'"' || b[b.len() - 1] != b'"' {
                    return;
                }
                let inner = &b[1..b.len() - 1];
                let decoded_len = redact::json_string_decoded_len(inner);
                scan.content_size = scan.content_size.saturating_add(decoded_len as i64);

                if scan.first_text_160.is_none() {
                    let mut sample = String::new();
                    let mut p = 0usize;
                    redact::decode_json_string_chunk(inner, &mut p, &mut sample, 1024);
                    let stripped = strip_marker(&sample);
                    if !stripped.trim().is_empty() {
                        let mut line = one_line(stripped);
                        cut_to(&mut line, SUMMARY_CHARS);
                        scan.first_text_160 = Some(line);
                    }
                }

                let remaining = max_text_bytes.saturating_sub(scan.text_window.len());
                if remaining > 0 {
                    if any_text {
                        scan.text_window.push('\n');
                    }
                    let rem_after_nl = max_text_bytes.saturating_sub(scan.text_window.len());
                    let mut p = 0usize;
                    let before_len = scan.text_window.len();
                    redact::decode_json_string_chunk(
                        inner,
                        &mut p,
                        &mut scan.text_window,
                        before_len.saturating_add(rem_after_nl),
                    );
                    if p < inner.len() {
                        scan.text_truncated = true;
                    }
                } else if decoded_len > 0 {
                    scan.text_truncated = true;
                }
                any_text = true;
            }
            _ => {}
        }
    });
    if !ok {
        return StreamingContentScan {
            text_window: String::new(),
            text_truncated: false,
            content_size: 0,
            thinking: false,
            first_text_160: None,
        };
    }
    scan
}

fn cap_fact_text(s: &mut String) {
    *s = cut_chars(s, FOLD_TEXT_INLINE_LIMIT + 1).to_owned();
    if s.len() > 8192 {
        *s = cut_chars(s, 200).to_owned();
    }
}

enum ToolDocInput {
    Parsed {
        part: u16,
        call_id: Option<String>,
        name: String,
        args: Value,
    },
    RawWindow {
        part: u16,
        call_id: Option<String>,
        buf: String,
    },
}

const MAX_EXTRACTED_NESTED_CALL_IDS: usize = 64;

fn extract_nested_private_and_ids(
    details_raw: Option<&str>,
    nested_calls_raw: Option<&str>,
) -> (bool, bool, Vec<String>) {
    let mut is_mem = false;
    let mut is_arena = false;
    let mut ids: Vec<String> = Vec::new();
    let mut inspect_nc = |raw: &str| {
        let Some(nc) = raw_small_value(raw, RAW_META_MAX_BYTES) else {
            return;
        };
        let (has_mem, has_arena) = calls_contain_private_tool(&nc);
        is_mem |= has_mem;
        is_arena |= has_arena;
        if let Some(calls) = nc.get("calls").and_then(Value::as_array) {
            for call in calls {
                if ids.len() >= MAX_EXTRACTED_NESTED_CALL_IDS {
                    break;
                }
                if let Some(raw_id) = call.get("id").and_then(Value::as_str) {
                    let canon = redact::truncate_tool_call_id(raw_id);
                    if !canon.is_empty() && !ids.iter().any(|existing| existing == canon) {
                        ids.push(canon.to_owned());
                    }
                }
            }
        }
    };
    if let Some(details) = details_raw {
        let mut inner_nc: Option<&str> = None;
        if for_each_obj_field(details, |k, v| {
            if k == "nestedCalls" {
                inner_nc = Some(v);
            }
        }) && let Some(raw_nc) = inner_nc
        {
            inspect_nc(raw_nc);
        }
    }
    if let Some(raw_nc) = nested_calls_raw {
        inspect_nc(raw_nc);
    }
    (is_mem, is_arena, ids)
}

#[allow(clippy::too_many_arguments)]
fn push_doc_draft_bounded(
    drafts: &mut Vec<DocDraft>,
    drafts_json_bytes: &mut usize,
    part: u16,
    call_id: Option<String>,
    kind: SearchKind,
    entry_id: Option<&str>,
    ts_ms: Option<i64>,
    text: &str,
) {
    let prev_len = drafts.len();
    push_doc_draft(drafts, part, call_id, kind, entry_id, ts_ms, text);
    if drafts.len() > prev_len {
        let added = json_serialized_len(drafts.last().unwrap()).saturating_add(1);
        if *drafts_json_bytes > 0
            && drafts_json_bytes.saturating_add(added) > MAX_ENTRY_DOC_DRAFTS_JSON_BYTES
        {
            drafts.pop();
        } else if drafts_json_bytes.saturating_add(added) > MAX_ENTRY_DOC_DRAFTS_JSON_BYTES {
            // Even a single draft exceeding 256 KiB JSON (e.g. heavy `\u0001` escaping):
            // drop it so a single entry never exceeds MAX_ENTRY_DOC_DRAFTS_JSON_BYTES.
            drafts.pop();
        } else {
            *drafts_json_bytes = drafts_json_bytes.saturating_add(added);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn synthesize_compact_link_json(
    kind: Option<&str>,
    parent_session_id: Option<&str>,
    parent_session_file: Option<&str>,
    parent_tool_call_id: Option<&str>,
    agent_id: Option<&str>,
    parent_agent_id: Option<&str>,
    workflow_id: Option<&str>,
    agent_type: Option<&str>,
    description: Option<&str>,
    herder_run_id: Option<&str>,
    herder_step_key: Option<&str>,
    herder_step_id: Option<&str>,
    herder_role: Option<&str>,
    herder_attempt: Option<i64>,
    herder_launch: Option<i64>,
    foreman_arena: bool,
) -> String {
    let mut map = serde_json::Map::new();
    let mut put_str = |k: &str, v: Option<&str>| {
        if let Some(s) = v {
            map.insert(k.to_owned(), Value::String(s.to_owned()));
        }
    };
    put_str("kind", kind);
    put_str("parentSessionId", parent_session_id);
    put_str("parentSessionFile", parent_session_file);
    put_str("parentToolCallId", parent_tool_call_id);
    put_str("agentId", agent_id);
    put_str("parentAgentId", parent_agent_id);
    put_str("workflowId", workflow_id);
    put_str("agentType", agent_type);
    put_str("description", description);
    if foreman_arena {
        map.insert("foremanArena".to_owned(), Value::Bool(true));
    }
    if herder_run_id.is_some()
        || herder_step_key.is_some()
        || herder_step_id.is_some()
        || herder_role.is_some()
        || herder_attempt.is_some()
        || herder_launch.is_some()
    {
        let mut h = serde_json::Map::new();
        if let Some(s) = herder_run_id {
            h.insert("runId".to_owned(), Value::String(s.to_owned()));
        }
        if let Some(s) = herder_step_key {
            h.insert("stepKey".to_owned(), Value::String(s.to_owned()));
        }
        if let Some(s) = herder_step_id {
            h.insert("stepId".to_owned(), Value::String(s.to_owned()));
        }
        if let Some(s) = herder_role {
            h.insert("role".to_owned(), Value::String(s.to_owned()));
        }
        if let Some(v) = herder_attempt {
            h.insert("attempt".to_owned(), Value::Number(v.into()));
        }
        if let Some(v) = herder_launch {
            h.insert("launch".to_owned(), Value::Number(v.into()));
        }
        map.insert("herder".to_owned(), Value::Object(h));
    }
    Value::Object(map).to_string()
}

#[derive(Default)]
struct HerderTopFields<'a> {
    t: Option<&'a str>,
    at: Option<&'a str>,
    key: Option<&'a str>,
    id: Option<&'a str>,
    task: Option<&'a str>,
    role: Option<&'a str>,
    label: Option<&'a str>,
    phase: Option<&'a str>,
    attempt: Option<&'a str>,
    launch: Option<&'a str>,
    session_id: Option<&'a str>,
    session_file: Option<&'a str>,
    status: Option<&'a str>,
    commit: Option<&'a str>,
    error_class: Option<&'a str>,
    message: Option<&'a str>,
    title: Option<&'a str>,
    repo: Option<&'a str>,
    base: Option<&'a str>,
    sha256: Option<&'a str>,
    verdict: Option<&'a str>,
}

impl<'a> HerderTopFields<'a> {
    fn get(&self, k: &str) -> Option<&'a str> {
        match k {
            "t" => self.t,
            "at" => self.at,
            "key" => self.key,
            "id" => self.id,
            "task" => self.task,
            "role" => self.role,
            "label" => self.label,
            "phase" => self.phase,
            "attempt" => self.attempt,
            "launch" => self.launch,
            "sessionId" => self.session_id,
            "sessionFile" => self.session_file,
            "status" => self.status,
            "commit" => self.commit,
            "errorClass" => self.error_class,
            "message" => self.message,
            "title" => self.title,
            "repo" => self.repo,
            "base" => self.base,
            "sha256" => self.sha256,
            "verdict" => self.verdict,
            _ => None,
        }
    }
}

#[derive(Default)]
struct SessionTopFields<'a> {
    ty: Option<&'a str>,
    timestamp: Option<&'a str>,
    id: Option<&'a str>,
    parent_id: Option<&'a str>,
    cwd: Option<&'a str>,
    version: Option<&'a str>,
    parent_session: Option<&'a str>,
    message: Option<&'a str>,
    usage: Option<&'a str>,
    tokens_before: Option<&'a str>,
    name: Option<&'a str>,
    custom_type: Option<&'a str>,
    data: Option<&'a str>,
    display: Option<&'a str>,
    content: Option<&'a str>,
}

#[derive(Default)]
struct MessageFields<'a> {
    role: Option<&'a str>,
    content: Option<&'a str>,
    usage: Option<&'a str>,
    provider: Option<&'a str>,
    model: Option<&'a str>,
    api: Option<&'a str>,
    timestamp: Option<&'a str>,
    stop_reason: Option<&'a str>,
    response_id: Option<&'a str>,
    error_message: Option<&'a str>,
    duration_ms: Option<&'a str>,
    tool_call_id: Option<&'a str>,
    tool_name: Option<&'a str>,
    is_error: Option<&'a str>,
    details: Option<&'a str>,
    nested_calls: Option<&'a str>,
}

fn parse_usage_raw(usage_raw: Option<&str>) -> Option<ParsedUsage> {
    usage_raw
        .and_then(|v| raw_small_value(v, 4096))
        .and_then(|v| ParsedUsage::parse(Some(&v)))
}

pub fn extract_line(
    kind: PdxStreamKind,
    seq: u32,
    offset: u64,
    raw_line: &str,
    _config: &EngineConfig,
) -> ExtractedLine {
    let wire_len = u32::try_from(raw_line.len().saturating_add(1)).unwrap_or(u32::MAX);
    let sanitized = prepare_lenient_line(raw_line);

    if kind == PdxStreamKind::HerderJournal {
        let mut hf = HerderTopFields::default();
        let valid = for_each_obj_field(&sanitized, |k, v| match k {
            "t" => hf.t = Some(v),
            "at" => hf.at = Some(v),
            "key" => hf.key = Some(v),
            "id" => hf.id = Some(v),
            "task" => hf.task = Some(v),
            "role" => hf.role = Some(v),
            "label" => hf.label = Some(v),
            "phase" => hf.phase = Some(v),
            "attempt" => hf.attempt = Some(v),
            "launch" => hf.launch = Some(v),
            "sessionId" => hf.session_id = Some(v),
            "sessionFile" => hf.session_file = Some(v),
            "status" => hf.status = Some(v),
            "commit" => hf.commit = Some(v),
            "errorClass" => hf.error_class = Some(v),
            "message" => hf.message = Some(v),
            "title" => hf.title = Some(v),
            "repo" => hf.repo = Some(v),
            "base" => hf.base = Some(v),
            "sha256" => hf.sha256 = Some(v),
            "verdict" => hf.verdict = Some(v),
            _ => {}
        });
        if !valid {
            hf = HerderTopFields::default();
        }
        return extract_herder_line(
            seq,
            offset,
            wire_len,
            |k, max| decode_opt_str(hf.get(k), max),
            |k| decode_opt_int(hf.get(k)),
            |k| decode_opt_time(hf.get(k)),
        );
    }

    let mut top = SessionTopFields::default();
    let valid_top = for_each_obj_field(&sanitized, |k, v| match k {
        "type" => top.ty = Some(v),
        "timestamp" => top.timestamp = Some(v),
        "id" => top.id = Some(v),
        "parentId" => top.parent_id = Some(v),
        "cwd" => top.cwd = Some(v),
        "version" => top.version = Some(v),
        "parentSession" => top.parent_session = Some(v),
        "message" => top.message = Some(v),
        "usage" => top.usage = Some(v),
        "tokensBefore" => top.tokens_before = Some(v),
        "name" => top.name = Some(v),
        "customType" => top.custom_type = Some(v),
        "data" => top.data = Some(v),
        "display" => top.display = Some(v),
        "content" => top.content = Some(v),
        _ => {}
    });
    if !valid_top {
        top = SessionTopFields::default();
    }

    let ty = if valid_top {
        decode_opt_str(top.ty, 128).unwrap_or_default()
    } else {
        "invalid".to_owned()
    };
    let ts = decode_opt_time(top.timestamp);
    let entry_id = decode_opt_str(top.id, 256);
    let parent_id = decode_opt_str(top.parent_id, 256);
    let mut role: Option<String> = None;
    let mut custom_type: Option<String> = None;
    let mut tool_call_ids: Vec<String> = Vec::new();
    let mut assistant_tool_calls: Vec<ExtractedToolCall> = Vec::new();
    let mut total_tool_call_count: u32 = 0;
    let mut doc_drafts: Vec<DocDraft> = Vec::new();
    let mut drafts_json_bytes: usize = 0;
    let mut tool_call_part_overflows = 0u64;
    let mut rehydrate_from_raw = false;

    let payload = match ty.as_str() {
        "session" => SessionLineFact::Header {
            cwd: decode_opt_str(top.cwd, 2048),
            version: decode_opt_int(top.version),
            parent_session: decode_opt_str(top.parent_session, 512),
        },
        "message" => {
            let mut msg = MessageFields::default();
            if let Some(m) = top.message {
                let ok = for_each_obj_field(m, |k, v| match k {
                    "role" => msg.role = Some(v),
                    "content" => msg.content = Some(v),
                    "usage" => msg.usage = Some(v),
                    "provider" => msg.provider = Some(v),
                    "model" => msg.model = Some(v),
                    "api" => msg.api = Some(v),
                    "timestamp" => msg.timestamp = Some(v),
                    "stopReason" => msg.stop_reason = Some(v),
                    "responseId" => msg.response_id = Some(v),
                    "errorMessage" => msg.error_message = Some(v),
                    "durationMs" => msg.duration_ms = Some(v),
                    "toolCallId" => msg.tool_call_id = Some(v),
                    "toolName" => msg.tool_name = Some(v),
                    "isError" => msg.is_error = Some(v),
                    "details" => msg.details = Some(v),
                    "nestedCalls" => msg.nested_calls = Some(v),
                    _ => {}
                });
                if !ok {
                    msg = MessageFields::default();
                }
            }
            let role_str = decode_opt_str(msg.role, 64);
            role = role_str.clone();
            match role_str.as_deref() {
                Some("user") => {
                    let cscan = scan_raw_content(msg.content, RAW_EXTRACT_WINDOW_BYTES);
                    let fact = build_user_fact(
                        &cscan.text_window,
                        cscan.text_truncated,
                        entry_id.as_deref(),
                        ts,
                        &mut doc_drafts,
                        &mut rehydrate_from_raw,
                    );
                    // Enforce MAX_ENTRY_DOC_DRAFTS_JSON_BYTES even on heavy control-char escaping.
                    let mut kept = Vec::with_capacity(doc_drafts.len());
                    for d in doc_drafts.drain(..) {
                        let sz = json_serialized_len(&d).saturating_add(1);
                        if drafts_json_bytes.saturating_add(sz) <= MAX_ENTRY_DOC_DRAFTS_JSON_BYTES {
                            drafts_json_bytes = drafts_json_bytes.saturating_add(sz);
                            kept.push(d);
                        }
                    }
                    doc_drafts = kept;
                    fact
                }
                Some("assistant") => {
                    let usage = parse_usage_raw(msg.usage).unwrap_or_default();
                    let provider = decode_opt_str(msg.provider, 256);
                    let pricing_state = pricing_state_for(provider.as_deref(), &usage);
                    let model = decode_opt_str(msg.model, 256).map(|m| bare_model(&m).to_owned());
                    let api = decode_opt_str(msg.api, 256);
                    let message_ts = decode_opt_int(msg.timestamp);
                    let at = ts.or_else(|| decode_opt_time(msg.timestamp));
                    let stop_reason = decode_opt_str(msg.stop_reason, 128);
                    let response_id = decode_opt_str(msg.response_id, 256);
                    let error_message = decode_opt_str(msg.error_message, 4096);
                    let duration_ms = decode_opt_f64(msg.duration_ms);

                    let cscan = scan_raw_content(msg.content, RAW_EXTRACT_WINDOW_BYTES);
                    if cscan.text_truncated
                        || cscan.text_window.len() > FACTS_ARGUMENTS_INLINE_LIMIT
                    {
                        rehydrate_from_raw = true;
                    }

                    let mut text_for_doc = cscan.text_window.clone();
                    let mut tool_calls = Vec::new();
                    let mut total_args_bytes = 0usize;
                    let mut facts_tc_overflowed = false;
                    let mut non_mem_assistant_tc_count = 0usize;
                    let mut mem_assistant_tc_count = 0usize;
                    let mut assistant_tc_json_bytes = 0usize;
                    let mut parsed_tool_doc_bytes = 0usize;
                    let mut tool_doc_inputs: Vec<ToolDocInput> = Vec::new();
                    let mut scope = PikaScope::new();
                    let mut scope_overflowed = false;

                    if let Some(arr_raw) = msg.content.filter(|c| c.starts_with('[')) {
                        let mut tc_ordinal = 0usize;
                        let _ = for_each_array_elem(arr_raw, |block| {
                            let mut btype: Option<&str> = None;
                            let mut bid: Option<&str> = None;
                            let mut bname: Option<&str> = None;
                            let mut bargs: Option<&str> = None;
                            if !for_each_obj_field(block, |k, v| match k {
                                "type" => btype = Some(v),
                                "id" => bid = Some(v),
                                "name" => bname = Some(v),
                                "arguments" => bargs = Some(v),
                                _ => {}
                            }) {
                                return;
                            }
                            if decode_opt_str(btype, 32).as_deref() != Some("toolCall") {
                                return;
                            }
                            tc_ordinal += 1;
                            total_tool_call_count = total_tool_call_count.saturating_add(1);
                            let part = match u16::try_from(tc_ordinal) {
                                Ok(p) => Some(p),
                                Err(_) => {
                                    tool_call_part_overflows += 1;
                                    None
                                }
                            };
                            let (call_id, legacy_call_id) = decode_opt_tool_call_id_pair(bid);
                            let name = decode_opt_str(bname, 256);
                            let is_mem = name.as_deref().is_some_and(is_memory_tool);
                            let is_arena = name.as_deref().is_some_and(is_arena_tool);
                            let is_priv = is_mem || is_arena;

                            // Capped `ExtractedLine.assistant_tool_calls`: <= 256 non-private calls
                            // & <= 128 KiB JSON, preserving private (`is_memory || is_arena`) calls up to hard cap.
                            let mut admitted_assistant_tc = false;
                            if let Some(cid) = &call_id {
                                let entry = ExtractedToolCall {
                                    call_id: cid.clone(),
                                    legacy_call_id: legacy_call_id.clone(),
                                    name: name.clone(),
                                    arguments: None,
                                    part,
                                    is_memory: is_mem,
                                    is_arena,
                                    summary_160: None,
                                };
                                let est_json = json_serialized_len(&entry).saturating_add(1);
                                if is_priv {
                                    if mem_assistant_tc_count < MAX_MEMORY_TOOL_CALLS_PER_LINE {
                                        mem_assistant_tc_count += 1;
                                        assistant_tc_json_bytes =
                                            assistant_tc_json_bytes.saturating_add(est_json);
                                        assistant_tool_calls.push(entry);
                                        admitted_assistant_tc = true;
                                    }
                                } else if non_mem_assistant_tc_count
                                    < MAX_ASSISTANT_TOOL_CALLS_PER_LINE
                                    && assistant_tc_json_bytes.saturating_add(est_json)
                                        <= MAX_ASSISTANT_TOOL_CALLS_JSON_BYTES
                                {
                                    non_mem_assistant_tc_count += 1;
                                    assistant_tc_json_bytes =
                                        assistant_tc_json_bytes.saturating_add(est_json);
                                    assistant_tool_calls.push(entry);
                                    admitted_assistant_tc = true;
                                }

                                // Immediate-stop inline `facts.tool_calls` + `tool_call_ids`:
                                // never buffer 500,000 calls before clearing after the loop!
                                if !facts_tc_overflowed {
                                    let args_len = bargs.map_or(0, str::len);
                                    if tool_calls.len() >= FACTS_TOOL_CALL_COUNT_INLINE_LIMIT
                                        || args_len > FACTS_TOOL_ARGS_INLINE_LIMIT
                                        || total_args_bytes.saturating_add(args_len)
                                            > FACTS_TOOL_ARGS_INLINE_LIMIT
                                    {
                                        facts_tc_overflowed = true;
                                        rehydrate_from_raw = true;
                                        tool_calls.clear();
                                        tool_call_ids.clear();
                                    } else {
                                        let args_str = bargs.map(str::to_owned);
                                        total_args_bytes =
                                            total_args_bytes.saturating_add(args_len);
                                        tool_call_ids.push(cid.clone());
                                        tool_calls.push(ExtractedToolCall {
                                            call_id: cid.clone(),
                                            legacy_call_id: legacy_call_id.clone(),
                                            name: name.clone(),
                                            arguments: args_str,
                                            part,
                                            is_memory: is_mem,
                                            is_arena,
                                            summary_160: None,
                                        });
                                    }
                                }
                            }

                            // Strict privacy coupling (`RFC-009` §6.1 `4A.2`):
                            // NEVER emit a `SearchKind::ToolCall` doc_draft for any private call or
                            // any call omitted from `assistant_tool_calls`, so every indexed ToolCall
                            // part has a matching `stream_tool_calls` row for nested retraction!
                            // Still discover secrets from omitted non-private calls in O(1) RAM so
                            // sibling prose/calls never echo a secret declared past call #256.
                            if !is_priv
                                && admitted_assistant_tc
                                && let Some(part_num) = part
                            {
                                let name_str = name.clone().unwrap_or_default();
                                match bargs {
                                    None => tool_doc_inputs.push(ToolDocInput::Parsed {
                                        part: part_num,
                                        call_id,
                                        name: name_str,
                                        args: Value::Null,
                                    }),
                                    Some(a_raw)
                                        if a_raw.len() <= TOOL_CALL_BYTES * 2
                                            && parsed_tool_doc_bytes
                                                .saturating_add(a_raw.len())
                                                <= MAX_PARSED_TOOL_DOC_BYTES =>
                                    {
                                        if let Some(val) =
                                            raw_small_value(a_raw, TOOL_CALL_BYTES * 2)
                                        {
                                            parsed_tool_doc_bytes += a_raw.len();
                                            tool_doc_inputs.push(ToolDocInput::Parsed {
                                                part: part_num,
                                                call_id,
                                                name: name_str,
                                                args: val,
                                            });
                                        } else {
                                            let mut buf = name_str;
                                            buf.push('\n');
                                            buf.push_str(cut_bytes(a_raw, TOOL_CALL_BYTES));
                                            tool_doc_inputs.push(ToolDocInput::RawWindow {
                                                part: part_num,
                                                call_id,
                                                buf,
                                            });
                                        }
                                    }
                                    Some(a_raw) => {
                                        let mut buf = name_str;
                                        buf.push('\n');
                                        buf.push_str(cut_bytes(a_raw, TOOL_CALL_BYTES));
                                        tool_doc_inputs.push(ToolDocInput::RawWindow {
                                            part: part_num,
                                            call_id,
                                            buf,
                                        });
                                    }
                                }
                            } else if !is_priv
                                && !scope_overflowed
                                && let Some(a_raw) = bargs
                                && scope
                                    .discover_text(cut_bytes(a_raw, TOOL_CALL_BYTES))
                                    .is_err()
                            {
                                scope_overflowed = true;
                            }
                        });
                    }

                    // Single sibling-scope redaction across assistant prose + all admitted tool calls.
                    // Fail-closed (`RFC-009` §3.3): if the scope overflows `MAX_SCOPE_BYTES`,
                    // drop all `doc_drafts` for this line so owner ingest succeeds while zero
                    // unredacted text enters the search index.
                    let scope_ok = if scope_overflowed {
                        false
                    } else {
                        scope.text(&mut text_for_doc);
                        for item in &mut tool_doc_inputs {
                            match item {
                                ToolDocInput::Parsed { name, args, .. } => {
                                    scope.text(name);
                                    scope.content(args);
                                }
                                ToolDocInput::RawWindow { buf, .. } => {
                                    scope.text(buf);
                                }
                            }
                        }
                        scope.finish().is_ok()
                    };

                    if scope_ok {
                        push_doc_draft_bounded(
                            &mut doc_drafts,
                            &mut drafts_json_bytes,
                            0,
                            None,
                            SearchKind::Assistant,
                            entry_id.as_deref(),
                            ts,
                            &text_for_doc,
                        );
                        for item in tool_doc_inputs {
                            if drafts_json_bytes >= MAX_ENTRY_DOC_DRAFTS_JSON_BYTES {
                                break;
                            }
                            match item {
                                ToolDocInput::Parsed {
                                    part,
                                    call_id,
                                    mut name,
                                    args,
                                } => {
                                    append_tool_args_doc(&mut name, args);
                                    push_doc_draft_bounded(
                                        &mut doc_drafts,
                                        &mut drafts_json_bytes,
                                        part,
                                        call_id,
                                        SearchKind::ToolCall,
                                        entry_id.as_deref(),
                                        ts,
                                        &name,
                                    );
                                }
                                ToolDocInput::RawWindow { part, call_id, buf } => {
                                    push_doc_draft_bounded(
                                        &mut doc_drafts,
                                        &mut drafts_json_bytes,
                                        part,
                                        call_id,
                                        SearchKind::ToolCall,
                                        entry_id.as_deref(),
                                        ts,
                                        &buf,
                                    );
                                }
                            }
                        }
                    } else {
                        doc_drafts.clear();
                    }

                    let final_text = (!cscan.text_window.trim().is_empty()).then_some(
                        if rehydrate_from_raw {
                            cut_chars(&cscan.text_window, FOLD_TEXT_INLINE_LIMIT + 1).to_owned()
                        } else {
                            cscan.text_window
                        },
                    );

                    SessionLineFact::Assistant {
                        entry_id: entry_id.clone(),
                        ts: message_ts,
                        at,
                        provider,
                        model,
                        api,
                        stop_reason,
                        tokens: [
                            usage.input,
                            usage.output,
                            usage.cache_read,
                            usage.cache_write,
                        ],
                        total_tokens: usage.total_tokens,
                        recorded_cost: usage.cost,
                        pricing_state,
                        response_id,
                        error_message,
                        request_id: None,
                        summary_160: cscan.first_text_160,
                        final_text,
                        thinking: cscan.thinking,
                        duration_ms,
                        tool_calls,
                        tool_call_ids: tool_call_ids.clone(),
                        tool_call_count: total_tool_call_count,
                    }
                }
                Some("toolResult") => {
                    let (call_id, legacy_call_id) = decode_opt_tool_call_id_pair(msg.tool_call_id);
                    if let Some(cid) = &call_id {
                        tool_call_ids.push(cid.clone());
                    }
                    let tool_name = decode_opt_str(msg.tool_name, 256);
                    let is_error = decode_opt_bool(msg.is_error).unwrap_or(false);
                    let cscan = scan_raw_content(msg.content, TOOL_RESULT_BYTES + 1024);
                    let (is_nested_mem, is_nested_arena, nested_call_ids) =
                        extract_nested_private_and_ids(msg.details, msg.nested_calls);
                    if is_nested_mem {
                        custom_type = Some(MEMORY_CALLS_TYPE.to_owned());
                    } else if is_nested_arena {
                        custom_type = Some(ARENA_CALLS_TYPE.to_owned());
                    }
                    if !tool_name.as_deref().is_some_and(is_private_tool)
                        && !is_nested_mem
                        && !is_nested_arena
                    {
                        let scrubbed = scrub_text(&cscan.text_window);
                        push_doc_draft_bounded(
                            &mut doc_drafts,
                            &mut drafts_json_bytes,
                            0,
                            call_id.clone(),
                            SearchKind::ToolResult,
                            entry_id.as_deref(),
                            ts,
                            &scrubbed,
                        );
                    }
                    SessionLineFact::ToolResult {
                        call_id,
                        legacy_call_id,
                        tool_name,
                        is_error,
                        output_size: cscan.content_size,
                        ts,
                        nested_memory: is_nested_mem,
                        nested_arena: is_nested_arena,
                        nested_call_ids,
                    }
                }
                _ => SessionLineFact::Other,
            }
        }
        "usage" => match parse_usage_raw(top.usage) {
            Some(u) => SessionLineFact::UsageSummary {
                requests: 0,
                tokens: [u.input, u.output, u.cache_read, u.cache_write],
                recorded_cost: u.cost,
                pricing_state: RECORDED as u8,
            },
            None => SessionLineFact::Other,
        },
        "compaction" => SessionLineFact::Compaction {
            usage: usage_tuple_opt(parse_usage_raw(top.usage)),
            tokens_before: decode_opt_int(top.tokens_before),
        },
        "branch_summary" => SessionLineFact::BranchSummary {
            usage: usage_tuple_opt(parse_usage_raw(top.usage)),
        },
        "context_edit" => SessionLineFact::ContextEdit,
        "session_info" => {
            let name = decode_opt_str(top.name, 4096);
            if let Some(n) = &name {
                push_doc_draft_bounded(
                    &mut doc_drafts,
                    &mut drafts_json_bytes,
                    0,
                    None,
                    SearchKind::Title,
                    entry_id.as_deref(),
                    ts,
                    &scrub_text(n),
                );
            }
            SessionLineFact::SessionInfo { name }
        }
        "custom" => {
            custom_type = decode_opt_str(top.custom_type, 256);
            let data_raw = top.data;
            match custom_type.as_deref() {
                Some(SESSION_KIND_CUSTOM_TYPE) => {
                    let k = data_raw.and_then(|d| {
                        let mut k_field: Option<&str> = None;
                        if for_each_obj_field(d, |key, val| {
                            if key == "kind" {
                                k_field = Some(val);
                            }
                        }) {
                            decode_opt_str(k_field, 64)
                        } else {
                            raw_str_prefix_str(d, 64).map(|(s, _)| s)
                        }
                    });
                    match k.as_deref() {
                        Some(v @ ("agent" | "conversation")) => SessionLineFact::SessionKind {
                            kind: v.to_owned(),
                        },
                        _ => SessionLineFact::Other,
                    }
                }
                Some(LINK_CUSTOM_TYPE) => {
                    if let Some(d_raw) = data_raw.filter(|d| d.starts_with('{')) {
                        // Stream-extract bounded link fields even if `data` exceeds 256 KiB!
                        let mut f_kind: Option<&str> = None;
                        let mut f_parent_id: Option<&str> = None;
                        let mut f_parent_file: Option<&str> = None;
                        let mut f_parent_tc: Option<&str> = None;
                        let mut f_agent_id: Option<&str> = None;
                        let mut f_parent_agent_id: Option<&str> = None;
                        let mut f_workflow_id: Option<&str> = None;
                        let mut f_agent_type: Option<&str> = None;
                        let mut f_desc: Option<&str> = None;
                        let mut f_herder: Option<&str> = None;
                        let mut f_foreman_arena: Option<&str> = None;
                        let ok = for_each_obj_field(d_raw, |k, v| match k {
                            "kind" => f_kind = Some(v),
                            "parentSessionId" => f_parent_id = Some(v),
                            "parentSessionFile" => f_parent_file = Some(v),
                            "parentToolCallId" => f_parent_tc = Some(v),
                            "agentId" => f_agent_id = Some(v),
                            "parentAgentId" => f_parent_agent_id = Some(v),
                            "workflowId" => f_workflow_id = Some(v),
                            "agentType" => f_agent_type = Some(v),
                            "description" => f_desc = Some(v),
                            "herder" => f_herder = Some(v),
                            "foremanArena" => f_foreman_arena = Some(v),
                            _ => {}
                        });
                        if ok {
                            let mut h_run: Option<&str> = None;
                            let mut h_step_key: Option<&str> = None;
                            let mut h_step_id: Option<&str> = None;
                            let mut h_role: Option<&str> = None;
                            let mut h_attempt: Option<&str> = None;
                            let mut h_launch: Option<&str> = None;
                            if let Some(hraw) = f_herder.filter(|h| h.starts_with('{')) {
                                let _ = for_each_obj_field(hraw, |k, v| match k {
                                    "runId" => h_run = Some(v),
                                    "stepKey" => h_step_key = Some(v),
                                    "stepId" => h_step_id = Some(v),
                                    "role" => h_role = Some(v),
                                    "attempt" => h_attempt = Some(v),
                                    "launch" => h_launch = Some(v),
                                    _ => {}
                                });
                            }
                            let kind_val =
                                cap_opt_bytes(decode_opt_str(f_kind, SESSION_LINK_ID_MAX_BYTES), SESSION_LINK_ID_MAX_BYTES);
                            let parent_file_full = decode_opt_str(f_parent_file, SESSION_LINK_LONG_MAX_BYTES + 256);
                            let parent_id = cap_opt_bytes(
                                decode_opt_str(f_parent_id, SESSION_LINK_ID_MAX_BYTES)
                                    .or_else(|| parent_file_full.as_deref().and_then(session_id_from_file)),
                                SESSION_LINK_ID_MAX_BYTES,
                            );
                            let parent_file = cap_opt_bytes(parent_file_full, SESSION_LINK_LONG_MAX_BYTES);
                            let parent_tc = cap_opt_bytes(
                                decode_opt_str(f_parent_tc, SESSION_LINK_ID_MAX_BYTES),
                                SESSION_LINK_ID_MAX_BYTES,
                            );
                            let agent_id = cap_opt_bytes(
                                decode_opt_str(f_agent_id, SESSION_LINK_ID_MAX_BYTES),
                                SESSION_LINK_ID_MAX_BYTES,
                            );
                            let parent_agent_id = cap_opt_bytes(
                                decode_opt_str(f_parent_agent_id, SESSION_LINK_ID_MAX_BYTES),
                                SESSION_LINK_ID_MAX_BYTES,
                            );
                            let workflow_id = cap_opt_bytes(
                                decode_opt_str(f_workflow_id, SESSION_LINK_ID_MAX_BYTES),
                                SESSION_LINK_ID_MAX_BYTES,
                            );
                            let foreman_arena = decode_opt_bool(f_foreman_arena).unwrap_or(false);
                            let agent_type = cap_opt_bytes(
                                decode_opt_str(f_agent_type, SESSION_LINK_ID_MAX_BYTES),
                                SESSION_LINK_ID_MAX_BYTES,
                            )
                            .or_else(|| foreman_arena.then(|| ARENA_AGENT_TYPE.to_owned()));
                            let description = cap_opt_bytes(
                                decode_opt_str(f_desc, SESSION_LINK_LONG_MAX_BYTES),
                                SESSION_LINK_LONG_MAX_BYTES,
                            );
                            let herder_run_id = cap_opt_bytes(
                                decode_opt_str(h_run, SESSION_LINK_ID_MAX_BYTES),
                                SESSION_LINK_ID_MAX_BYTES,
                            );
                            let herder_step_key = cap_opt_bytes(
                                decode_opt_str(h_step_key, SESSION_LINK_ID_MAX_BYTES),
                                SESSION_LINK_ID_MAX_BYTES,
                            );
                            let herder_step_id = cap_opt_bytes(
                                decode_opt_str(h_step_id, SESSION_LINK_ID_MAX_BYTES),
                                SESSION_LINK_ID_MAX_BYTES,
                            );
                            let herder_role = cap_opt_bytes(
                                decode_opt_str(h_role, SESSION_LINK_ID_MAX_BYTES),
                                SESSION_LINK_ID_MAX_BYTES,
                            );
                            let herder_attempt = decode_opt_int(h_attempt);
                            let herder_launch = decode_opt_int(h_launch);

                            let data_json = if let Some(data) =
                                raw_small_value(d_raw, 32 * 1024).filter(Value::is_object)
                            {
                                data.to_string()
                            } else {
                                synthesize_compact_link_json(
                                    kind_val.as_deref(),
                                    parent_id.as_deref(),
                                    parent_file.as_deref(),
                                    parent_tc.as_deref(),
                                    agent_id.as_deref(),
                                    parent_agent_id.as_deref(),
                                    workflow_id.as_deref(),
                                    agent_type.as_deref(),
                                    description.as_deref(),
                                    herder_run_id.as_deref(),
                                    herder_step_key.as_deref(),
                                    herder_step_id.as_deref(),
                                    herder_role.as_deref(),
                                    herder_attempt,
                                    herder_launch,
                                    foreman_arena,
                                )
                            };

                            SessionLineFact::SessionLink {
                                data_json,
                                kind: kind_val,
                                parent_session_id: parent_id,
                                parent_session_file: parent_file,
                                parent_tool_call_id: parent_tc,
                                agent_id,
                                parent_agent_id,
                                workflow_id,
                                agent_type,
                                description,
                                herder_run_id,
                                herder_step_key,
                                herder_step_id,
                                herder_role,
                                herder_attempt,
                                herder_launch,
                                foreman_arena,
                            }
                        } else {
                            SessionLineFact::Other
                        }
                    } else {
                        SessionLineFact::Other
                    }
                }
                Some(TIMING_CUSTOM_TYPE) => {
                    if let Some(data) = data_raw.and_then(|d| raw_small_value(d, RAW_META_MAX_BYTES)) {
                        let target = str_field(&data, "targetEntryId")
                            .filter(|s| !s.is_empty())
                            .map(|s| cap_bytes_owned(s.to_owned(), SESSION_LINK_ID_MAX_BYTES));
                        match (target, requests::timing(&data)) {
                            (Some(target_entry_id), Some(timing_json)) => {
                                let parsed_t = serde_json::from_str::<Value>(&timing_json).ok();
                                let t_i64 = |k| {
                                    parsed_t
                                        .as_ref()
                                        .and_then(|o| o.get(k))
                                        .and_then(Value::as_i64)
                                };
                                SessionLineFact::Timing {
                                    target_entry_id,
                                    timing_json,
                                    sent_at: t_i64("sentAt"),
                                    first_token_at: t_i64("firstTokenAt"),
                                }
                            }
                            _ => SessionLineFact::Other,
                        }
                    } else {
                        SessionLineFact::Other
                    }
                }
                Some(COMMAND_CUSTOM_TYPE) => {
                    let parsed_cmd = data_raw
                        .and_then(|d| raw_small_value(d, RAW_META_MAX_BYTES))
                        .and_then(|data| {
                            let d = data.as_object()?;
                            let command = d.get("command")?.as_str().filter(|c| !c.is_empty())?;
                            let kind = d
                                .get("kind")?
                                .as_str()
                                .filter(|k| ["extension", "template", "skill"].contains(k))?;
                            let extension = match d.get("extension") {
                                None | Some(Value::Null) => None,
                                Some(Value::String(e)) => {
                                    Some(cap_bytes_owned(e.clone(), COMMAND_EXT_MAX_BYTES))
                                }
                                Some(_) => return None,
                            };
                            Some((
                                cap_bytes_owned(command.to_owned(), COMMAND_TEXT_MAX_BYTES),
                                kind.to_owned(),
                                extension,
                            ))
                        });
                    match parsed_cmd {
                        Some((command, kind, extension)) => SessionLineFact::Command {
                            ts,
                            command,
                            kind,
                            extension,
                        },
                        None => SessionLineFact::Other,
                    }
                }
                Some(SPOKESMAN_CUSTOM_TYPE) => {
                    let mut f_target: Option<&str> = None;
                    let mut f_orig: Option<&str> = None;
                    let mut f_rewr: Option<&str> = None;
                    let mut f_orig_model: Option<&str> = None;
                    let mut f_spokes_model: Option<&str> = None;
                    if let Some(d) = data_raw {
                        let ok = for_each_obj_field(d, |k, v| match k {
                            "targetEntryId" => f_target = Some(v),
                            "originalText" => f_orig = Some(v),
                            "rewrittenText" => f_rewr = Some(v),
                            "originalModel" => f_orig_model = Some(v),
                            "spokesmanModel" => f_spokes_model = Some(v),
                            _ => {}
                        });
                        if !ok {
                            f_target = None;
                        }
                    }
                    let bare = |raw: Option<&str>| {
                        decode_opt_str(raw, 256)
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| bare_model(&s).to_owned())
                    };
                    let target = decode_opt_str(f_target, 256).filter(|s| !s.is_empty());
                    let orig = f_orig.and_then(|v| raw_str_prefix_str(v, FACTS_REWRITE_INLINE_LIMIT + 1));
                    let rewr = f_rewr.and_then(|v| raw_str_prefix_str(v, FACTS_REWRITE_INLINE_LIMIT + 1));
                    match (target, orig, rewr) {
                        (Some(t), Some((o, o_total)), Some((r, r_total)))
                            if !o.trim().is_empty() && !r.trim().is_empty() =>
                        {
                            let big = o_total > FACTS_REWRITE_INLINE_LIMIT
                                || r_total > FACTS_REWRITE_INLINE_LIMIT;
                            if big {
                                rehydrate_from_raw = true;
                            }
                            SessionLineFact::SpokesmanRewrite {
                                target_entry_id: t,
                                original_text: if big { String::new() } else { o },
                                rewritten_text: if big { String::new() } else { r },
                                original_model: bare(f_orig_model),
                                spokesman_model: bare(f_spokes_model),
                            }
                        }
                        _ => SessionLineFact::Other,
                    }
                }
                Some(ARENA_CUSTOM_TYPE) => {
                    match data_raw.and_then(extract_arena_event_from_data) {
                        Some((match_id, event)) => {
                            SessionLineFact::ArenaEvent { match_id, event }
                        }
                        None => SessionLineFact::Other,
                    }
                }
                _ => SessionLineFact::Other,
            }
        }
        "custom_message" => {
            custom_type = decode_opt_str(top.custom_type, 256);
            // Private custom messages never start turns, as turns show their prompts in every namespace.
            let display = !matches!(
                custom_type.as_deref(),
                Some(ROOM_MEMORY_CUSTOM_TYPE | ARENA_READY_CUSTOM_TYPE)
            ) && decode_opt_bool(top.display).unwrap_or(false);
            let text = if display {
                let cscan = scan_raw_content(top.content, FACTS_ARGUMENTS_INLINE_LIMIT + 1024);
                if cscan.text_truncated
                    || cscan.text_window.len() > FACTS_ARGUMENTS_INLINE_LIMIT
                {
                    rehydrate_from_raw = true;
                }
                if rehydrate_from_raw {
                    cut_chars(&cscan.text_window, FOLD_TEXT_INLINE_LIMIT + 1).to_owned()
                } else {
                    cscan.text_window
                }
            } else {
                String::new()
            };
            SessionLineFact::CustomMessage {
                display,
                custom_type: custom_type.clone(),
                text,
            }
        }
        _ => SessionLineFact::Other,
    };

    let mut facts = TailLineFacts {
        seq,
        offset,
        wire_len,
        entry_id,
        parent_id,
        entry_type: ty,
        role,
        custom_type,
        ts,
        tool_call_ids,
        rehydrate_from_raw,
        payload: LineFactPayload::Session(payload),
    };

    if encode_tail_facts(std::slice::from_ref(&facts))
        .is_ok_and(|b| b.len() > FACTS_MAX_LINE_BYTES)
    {
        facts.rehydrate_from_raw = true;
        facts.tool_call_ids.clear();
        if let LineFactPayload::Session(ref mut sf) = facts.payload {
            match sf {
                SessionLineFact::User { user_text, .. } => cap_fact_text(user_text),
                SessionLineFact::Assistant {
                    final_text,
                    error_message,
                    tool_calls,
                    tool_call_ids: inner_ids,
                    ..
                } => {
                    if let Some(ft) = final_text {
                        cap_fact_text(ft);
                    }
                    if let Some(em) = error_message
                        && em.len() > 4096
                    {
                        *em = cut_chars(em, 200).to_owned();
                    }
                    tool_calls.clear();
                    inner_ids.clear();
                }
                SessionLineFact::CustomMessage { text, .. } => cap_fact_text(text),
                SessionLineFact::SpokesmanRewrite {
                    original_text,
                    rewritten_text,
                    ..
                } => {
                    original_text.clear();
                    rewritten_text.clear();
                }
                SessionLineFact::SessionLink {
                    data_json,
                    kind,
                    parent_session_id,
                    parent_session_file,
                    parent_tool_call_id,
                    agent_id,
                    parent_agent_id,
                    workflow_id,
                    agent_type,
                    description,
                    herder_run_id,
                    herder_step_key,
                    herder_step_id,
                    herder_role,
                    herder_attempt,
                    herder_launch,
                    foreman_arena,
                } => {
                    *data_json = synthesize_compact_link_json(
                        kind.as_deref(),
                        parent_session_id.as_deref(),
                        parent_session_file.as_deref(),
                        parent_tool_call_id.as_deref(),
                        agent_id.as_deref(),
                        parent_agent_id.as_deref(),
                        workflow_id.as_deref(),
                        agent_type.as_deref(),
                        description.as_deref(),
                        herder_run_id.as_deref(),
                        herder_step_key.as_deref(),
                        herder_step_id.as_deref(),
                        herder_role.as_deref(),
                        *herder_attempt,
                        *herder_launch,
                        *foreman_arena,
                    );
                }
                SessionLineFact::Timing {
                    target_entry_id,
                    timing_json,
                    ..
                } => {
                    if target_entry_id.len() > SESSION_LINK_ID_MAX_BYTES {
                        *target_entry_id =
                            cut_bytes(target_entry_id, SESSION_LINK_ID_MAX_BYTES).to_owned();
                    }
                    if timing_json.len() > 4096 {
                        *timing_json = "{}".to_owned();
                    }
                }
                SessionLineFact::Command {
                    command, extension, ..
                } => {
                    if command.len() > COMMAND_TEXT_MAX_BYTES {
                        *command = cut_bytes(command, COMMAND_TEXT_MAX_BYTES).to_owned();
                    }
                    if let Some(ext) = extension
                        && ext.len() > COMMAND_EXT_MAX_BYTES
                    {
                        *ext = cut_bytes(ext, COMMAND_EXT_MAX_BYTES).to_owned();
                    }
                }
                SessionLineFact::SessionInfo { name } => {
                    if let Some(n) = name
                        && n.len() > 2048
                    {
                        *n = cut_bytes(n, 2048).to_owned();
                    }
                }
                SessionLineFact::Header { cwd, .. } => {
                    if let Some(c) = cwd
                        && c.len() > 2048
                    {
                        *c = cut_bytes(c, 2048).to_owned();
                    }
                }
                _ => {}
            }
        }
        // Hard post-shrink invariant: EVERY `TailLineFacts` variant MUST encode <= 64 KiB.
        if encode_tail_facts(std::slice::from_ref(&facts))
            .is_ok_and(|b| b.len() > FACTS_MAX_LINE_BYTES)
        {
            if let Some(ref mut s) = facts.entry_id {
                *s = cut_bytes(s, 256).to_owned();
            }
            if let Some(ref mut s) = facts.parent_id {
                *s = cut_bytes(s, 256).to_owned();
            }
            if let Some(ref mut s) = facts.custom_type {
                *s = cut_bytes(s, 256).to_owned();
            }
            facts.payload = LineFactPayload::Session(SessionLineFact::Other);
        }
    }

    ExtractedLine {
        facts,
        assistant_tool_calls,
        tool_call_count: total_tool_call_count,
        doc_drafts,
        tool_call_part_overflows,
    }
}

/// Rehydrates oversized arguments/texts from the raw `.jsonl` line when `seal` writes `.pdx`
/// or read assembly folds unsealed tail lines, using the zero-allocation callback JSON scanner.
pub fn rehydrate_line_facts_for_pdx(
    kind: PdxStreamKind,
    raw_line: &str,
    facts: &mut TailLineFacts,
    _config: &EngineConfig,
) {
    if !facts.rehydrate_from_raw {
        return;
    }
    let sanitized = prepare_lenient_line(raw_line);
    let mut top_message: Option<&str> = None;
    let mut top_content: Option<&str> = None;
    let mut top_data: Option<&str> = None;
    if !for_each_obj_field(&sanitized, |k, v| match k {
        "message" => top_message = Some(v),
        "content" => top_content = Some(v),
        "data" => top_data = Some(v),
        _ => {}
    }) {
        return;
    }

    match (kind, &mut facts.payload) {
        (
            PdxStreamKind::Session,
            LineFactPayload::Session(SessionLineFact::User { user_text, .. }),
        ) => {
            if let Some(m) = top_message {
                let mut msg_content: Option<&str> = None;
                if for_each_obj_field(m, |k, v| {
                    if k == "content" {
                        msg_content = Some(v);
                    }
                }) {
                    let cscan = scan_raw_content(msg_content, USER_TEXT_CHARS * 4);
                    *user_text = cut_chars(&cscan.text_window, USER_TEXT_CHARS).to_owned();
                }
            }
        }
        (
            PdxStreamKind::Session,
            LineFactPayload::Session(SessionLineFact::Assistant {
                final_text,
                error_message,
                tool_calls,
                tool_call_ids: inner_ids,
                tool_call_count,
                ..
            }),
        ) => {
            if let Some(m) = top_message {
                let mut msg_content: Option<&str> = None;
                let mut msg_err: Option<&str> = None;
                if !for_each_obj_field(m, |k, v| match k {
                    "content" => msg_content = Some(v),
                    "errorMessage" => msg_err = Some(v),
                    _ => {}
                }) {
                    return;
                }
                let cscan = scan_raw_content(msg_content, USER_TEXT_CHARS * 4);
                *final_text = (!cscan.text_window.trim().is_empty()).then_some(cscan.text_window);
                *error_message = decode_opt_str(msg_err, 4096);

                let mut rebuilt_calls = Vec::new();
                let mut rebuilt_ids = Vec::new();
                let mut line_args_bytes = 0usize;
                let mut non_mem_count = 0usize;
                let mut mem_count = 0usize;
                let mut total_count: u32 = 0;

                if let Some(arr) = msg_content.filter(|c| c.starts_with('[')) {
                    let mut ordinal = 0usize;
                    let _ = for_each_array_elem(arr, |block| {
                        let mut btype: Option<&str> = None;
                        let mut bid: Option<&str> = None;
                        let mut bname: Option<&str> = None;
                        let mut bargs: Option<&str> = None;
                        if !for_each_obj_field(block, |k, v| match k {
                            "type" => btype = Some(v),
                            "id" => bid = Some(v),
                            "name" => bname = Some(v),
                            "arguments" => bargs = Some(v),
                            _ => {}
                        }) {
                            return;
                        }
                        if decode_opt_str(btype, 32).as_deref() != Some("toolCall") {
                            return;
                        }
                        ordinal += 1;
                        total_count = total_count.saturating_add(1);
                        let part = u16::try_from(ordinal).ok();
                        let Some(call_id) = decode_opt_tool_call_id(bid) else {
                            return;
                        };
                        let name = decode_opt_str(bname, 256);
                        let is_mem = name.as_deref().is_some_and(is_memory_tool);
                        let is_arena = name.as_deref().is_some_and(is_arena_tool);

                        let admit = if is_mem || is_arena {
                            if mem_count < MAX_MEMORY_TOOL_CALLS_PER_LINE {
                                mem_count += 1;
                                true
                            } else {
                                false
                            }
                        } else if non_mem_count < MAX_ASSISTANT_TOOL_CALLS_PER_LINE {
                            non_mem_count += 1;
                            true
                        } else {
                            false
                        };
                        if !admit {
                            return;
                        }

                        // Enforce `MAX_PDX_LINE_TOOL_ARGS_BYTES = 256 KiB` per line and compute
                        // zero-DOM `summary_160` BEFORE clearing oversized `arguments` (`RFC-009` §6.1 `4A.4`).
                        let (args_str, summary_160) = match bargs {
                            Some(a)
                                if a.len() <= RAW_META_MAX_BYTES
                                    && line_args_bytes.saturating_add(a.len())
                                        <= MAX_PDX_LINE_TOOL_ARGS_BYTES =>
                            {
                                line_args_bytes = line_args_bytes.saturating_add(a.len());
                                (Some(a.to_owned()), None)
                            }
                            Some(a) => {
                                let sum = tool_summary_from_json(
                                    name.as_deref().unwrap_or(""),
                                    a,
                                );
                                (None, (!sum.is_empty()).then_some(sum))
                            }
                            None => (None, None),
                        };

                        rebuilt_ids.push(call_id.clone());
                        rebuilt_calls.push(ExtractedToolCall {
                            call_id,
                            legacy_call_id: None,
                            name,
                            arguments: args_str,
                            part,
                            is_memory: is_mem,
                            is_arena,
                            summary_160,
                        });
                    });
                }
                *tool_calls = rebuilt_calls;
                *tool_call_count = (*tool_call_count).max(total_count);
                inner_ids.clear();
                facts.tool_call_ids = rebuilt_ids;
            }
        }
        (
            PdxStreamKind::Session,
            LineFactPayload::Session(SessionLineFact::CustomMessage { text, .. }),
        ) => {
            let cscan = scan_raw_content(top_content, USER_TEXT_CHARS * 4);
            *text = cscan.text_window;
        }
        (
            PdxStreamKind::Session,
            LineFactPayload::Session(SessionLineFact::SpokesmanRewrite {
                original_text,
                rewritten_text,
                ..
            }),
        ) => {
            if let Some(d) = top_data {
                let mut f_orig: Option<&str> = None;
                let mut f_rewr: Option<&str> = None;
                if for_each_obj_field(d, |k, v| match k {
                    "originalText" => f_orig = Some(v),
                    "rewrittenText" => f_rewr = Some(v),
                    _ => {}
                }) {
                    if let Some(o) = decode_opt_str(f_orig, RAW_META_MAX_BYTES) {
                        *original_text = o;
                    }
                    if let Some(r) = decode_opt_str(f_rewr, RAW_META_MAX_BYTES) {
                        *rewritten_text = r;
                    }
                }
            }
        }
        _ => {}
    }
}
