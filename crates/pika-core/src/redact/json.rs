//! Unified JSON traversal, nested-JSON leaf discovery, and zero-DOM streaming scanner (`RFC-007`).

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;

use serde_json::{Map, Value};

use super::guards::{
    contextual_identifier, data_url, field_reference, secret_field, secret_name,
};
use super::rules::{
    Discovery, Known, apply, discover_plain, discover_text_windowed, find, is_marker,
    redact_window_prefix, scrub_large_plain_text_into,
};
use super::{STREAM_SMALL_STRING_BYTES, STREAM_STRING_OVERLAP_BYTES, STREAM_STRING_WINDOW_BYTES};
use crate::fold::{CONTEXT_SNAPSHOT_CUSTOM_TYPE, MEMORY_CUSTOM_TYPE, is_memory_tool};
use crate::read_pin::{OMITTED_RESULT, OMITTED_SECTION};
use crate::{CoreError, CoreResult};

// ---- In-memory Value helpers (for Scope::content / Scope::strings / Scope::apply_value) ----------------------

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Treat {
    Text,
    Secret,
    Keep,
}

/// Calls `f` with content names and values in their original order. Names are rebuilt only after their values
/// have been classified and their saved discoveries consumed, so sorting renamed keys cannot reorder discovery.
pub(super) fn visit(
    value: &mut Value,
    content: bool,
    replace_names: bool,
    f: &mut impl FnMut(&str, &mut String, Treat),
) {
    visit_in(value, "", false, content, replace_names, f)
}

fn visit_in(
    value: &mut Value,
    key: &str,
    image: bool,
    content: bool,
    replace_names: bool,
    f: &mut impl FnMut(&str, &mut String, Treat),
) {
    match value {
        Value::String(s) => {
            let treat = if data_url(s)
                || image && key == "data"
                || is_marker(s)
                || content && contextual_identifier(key, s)
            {
                Treat::Keep
            } else if content && secret_field(key, s) {
                Treat::Secret
            } else {
                Treat::Text
            };
            f(key, s, treat)
        }
        Value::Array(items) => items
            .iter_mut()
            .for_each(|item| visit_in(item, key, image, content, replace_names, f)),
        Value::Object(map) => {
            let image = image_object(map);
            if content && replace_names {
                let entries = std::mem::take(map)
                    .into_iter()
                    .map(|(key, mut item)| {
                        let mut name = key.clone();
                        f("", &mut name, Treat::Text);
                        visit_in(&mut item, &key, image, content, replace_names, f);
                        (name != key, name, item)
                    })
                    .collect();
                *map = renamed_map(entries);
            } else {
                for (k, item) in map.iter_mut() {
                    if content {
                        f("", &mut k.clone(), Treat::Text);
                    }
                    visit_in(item, k, image, content, replace_names, f);
                }
            }
        }
        _ => {}
    }
}

/// Keep unchanged names (including literal markers and suffixes) and every associated value. Reserve all
/// requested names before suffixing collisions; per-name counters keep large sets of collisions cheap.
fn renamed_map(entries: Vec<(bool, String, Value)>) -> Map<String, Value> {
    let resolved = resolve_renamed_keys(
        entries
            .iter()
            .map(|(changed, name, _)| (*changed, name.as_str())),
    );
    let mut map = Map::new();
    for ((_, _, value), final_name) in entries.into_iter().zip(resolved) {
        map.insert(final_name, value);
    }
    map
}

/// Shared collision-free key renaming logic used by both `renamed_map` and the streaming scanner.
fn resolve_renamed_keys<'a>(entries: impl Iterator<Item = (bool, &'a str)> + Clone) -> Vec<String> {
    let reserved: BTreeSet<&'a str> = entries.clone().map(|(_, name)| name).collect();
    let mut taken: BTreeSet<String> = entries
        .clone()
        .filter(|(changed, _)| !*changed)
        .map(|(_, name)| name.to_owned())
        .collect();
    let mut suffixes: BTreeMap<&'a str, usize> = BTreeMap::new();
    let mut out = Vec::new();
    for (changed, name) in entries {
        if !changed {
            out.push(name.to_owned());
            continue;
        }
        let mut candidate = name.to_owned();
        if taken.contains(&candidate) {
            let suffix = suffixes.entry(name).or_insert(1);
            loop {
                *suffix += 1;
                candidate = format!("{name}#{suffix}");
                if !reserved.contains(candidate.as_str()) && !taken.contains(&candidate) {
                    break;
                }
            }
        }
        taken.insert(candidate.clone());
        out.push(candidate);
    }
    out
}

/// An image block: pi's `{"type":"image","data":…,"mimeType":"image/png"}`, a provider's base64 `source`.
fn image_object(map: &Map<String, Value>) -> bool {
    map.get("type").and_then(Value::as_str) == Some("image")
        || ["mimeType", "mime_type", "media_type"]
            .iter()
            .any(|k| {
                map.get(*k)
                    .and_then(Value::as_str)
                    .is_some_and(|t| t.starts_with("image/"))
            })
}

// ---- Nested-JSON-in-string leaf discovery (used by rules::discover) -----------------------------------------

pub(super) struct JsonLeaf {
    pub(super) start: usize,
    pub(super) end: usize,
    pub(super) key: String,
    pub(super) text: String,
    pub(super) image: bool,
    pub(super) complete: bool,
    /// The containing object's source offset, used while discovering an unfinished image block.
    pub(super) object: usize,
}

/// Locate containers and quoted tokens in one pass, retaining children even in invalid outer syntax.
/// Candidates deeper than 32 levels are skipped, so failed parses inspect each byte at most 32 times;
/// a shell function or bracketed log cannot hide valid JSON inside it or cause quadratic reparsing.
pub(super) fn json_candidates(s: &str) -> Vec<(usize, usize, usize)> {
    let mut candidates: Vec<(usize, usize, usize)> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    let mut at = 0;
    while at < s.len() {
        match s.as_bytes()[at] {
            b'"' => {
                let end = json_end(s, at);
                candidates.push((at, end, 1));
                at = end;
                continue;
            }
            b'{' | b'[' => {
                stack.push(candidates.len());
                candidates.push((at, s.len(), 1));
            }
            b'}' | b']' => {
                if let Some(index) = stack.pop() {
                    candidates[index].1 = at + 1;
                    if let Some(&parent) = stack.last() {
                        candidates[parent].2 = candidates[parent].2.max(candidates[index].2 + 1);
                    }
                }
            }
            _ => {}
        }
        at += 1;
    }
    while let Some(index) = stack.pop() {
        if let Some(&parent) = stack.last() {
            candidates[parent].2 = candidates[parent].2.max(candidates[index].2 + 1);
        }
    }
    candidates
}

/// The end of a quoted token, or of a balanced object/array, even if its contents are not valid JSON.
pub(super) fn json_end(s: &str, start: usize) -> usize {
    let b = s.as_bytes();
    if b[start] == b'"' {
        let mut i = start + 1;
        while i < b.len() {
            match b[i] {
                b'\\' => i = (i + 2).min(b.len()),
                b'"' => return i + 1,
                _ => i += 1,
            }
        }
        return b.len();
    }
    let mut nesting = 1;
    let mut i = start + 1;
    while i < b.len() {
        match b[i] {
            b'"' => {
                i = json_end(s, i);
                continue;
            }
            b'{' | b'[' => nesting += 1,
            b'}' | b']' => {
                nesting -= 1;
                if nesting == 0 {
                    return i + 1;
                }
            }
            _ => {}
        }
        i += 1;
    }
    b.len()
}

pub(super) fn json_blanks(s: &str, at: &mut usize) {
    while s.as_bytes().get(*at).is_some_and(u8::is_ascii_whitespace) {
        *at += 1;
    }
}

/// Walk validated source in source order (including duplicate keys), retaining the original string spans.
pub(super) fn json_leaves(
    s: &str,
    at: &mut usize,
    key: &str,
    image: bool,
    value: Option<&Value>,
    out: &mut Vec<JsonLeaf>,
) {
    json_blanks(s, at);
    match s.as_bytes()[*at] {
        b'"' => {
            let start = *at;
            *at = json_end(s, start);
            let text = serde_json::from_str(&s[start..*at]).unwrap();
            out.push(JsonLeaf {
                start,
                end: *at,
                key: key.to_owned(),
                text,
                image: image && key == "data",
                complete: true,
                object: 0,
            });
        }
        b'{' => {
            let image = value.and_then(Value::as_object).is_some_and(image_object);
            *at += 1;
            loop {
                json_blanks(s, at);
                if s.as_bytes()[*at] == b'}' {
                    *at += 1;
                    break;
                }
                let end = json_end(s, *at);
                let name: String = serde_json::from_str(&s[*at..end]).unwrap();
                out.push(JsonLeaf {
                    start: *at,
                    end,
                    key: String::new(),
                    text: name.clone(),
                    image: false,
                    complete: true,
                    object: 0,
                });
                *at = end;
                json_blanks(s, at);
                *at += 1; // colon
                json_leaves(s, at, &name, image, value.and_then(|v| v.get(&name)), out);
                json_blanks(s, at);
                if s.as_bytes()[*at] == b',' {
                    *at += 1;
                }
            }
        }
        b'[' => {
            *at += 1;
            let mut index = 0;
            loop {
                json_blanks(s, at);
                if s.as_bytes()[*at] == b']' {
                    *at += 1;
                    break;
                }
                json_leaves(s, at, key, image, value.and_then(|v| v.get(index)), out);
                index += 1;
                json_blanks(s, at);
                if s.as_bytes()[*at] == b',' {
                    *at += 1;
                }
            }
        }
        _ => {
            while s
                .as_bytes()
                .get(*at)
                .is_some_and(|c| !b",]} \t\r\n".contains(c))
            {
                *at += 1;
            }
        }
    }
}

/// Retains the quoted fields of a valid JSON prefix. Only EOF may interrupt the grammar; arbitrary broken
/// syntax falls back to the scanner's child candidates. The same depth bound as candidate parsing limits work.
pub(super) fn json_prefix_leaves(
    s: &str,
    at: &mut usize,
    key: &str,
    object: usize,
    depth: usize,
    out: &mut Vec<JsonLeaf>,
) -> Result<(), ()> {
    if depth >= 32 {
        return Err(());
    }
    json_blanks(s, at);
    let Some(&first) = s.as_bytes().get(*at) else {
        return Ok(());
    };
    match first {
        b'"' => {
            let start = *at;
            *at = json_end(s, start);
            let raw = &s[start..*at];
            let (text, complete) = match serde_json::from_str::<String>(raw) {
                Ok(text) => (text, true),
                Err(error) if error.is_eof() && *at == s.len() => (json_string_prefix(raw)?, false),
                Err(_) => return Err(()),
            };
            out.push(JsonLeaf {
                start,
                end: *at,
                key: key.to_owned(),
                text,
                image: false,
                complete,
                object,
            });
        }
        b'{' | b'[' => {
            let start = *at;
            let first_leaf = out.len();
            let is_object = first == b'{';
            let close = if is_object { b'}' } else { b']' };
            let mut metadata = Map::new();
            *at += 1;
            json_blanks(s, at);
            if s.as_bytes().get(*at) == Some(&close) {
                *at += 1;
                return Ok(());
            }
            loop {
                json_blanks(s, at);
                if *at == s.len() {
                    break;
                }
                let mut name = key.to_owned();
                if is_object {
                    if s.as_bytes()[*at] != b'"' {
                        return Err(());
                    }
                    let index = out.len();
                    json_prefix_leaves(s, at, "", start, depth + 1, out)?;
                    let leaf = &out[index];
                    if !leaf.complete {
                        break;
                    }
                    name = leaf.text.clone();
                    json_blanks(s, at);
                    if *at == s.len() {
                        break;
                    }
                    if s.as_bytes()[*at] != b':' {
                        return Err(());
                    }
                    *at += 1;
                }
                let index = out.len();
                json_blanks(s, at);
                let direct_string = s.as_bytes().get(*at) == Some(&b'"');
                json_prefix_leaves(
                    s,
                    at,
                    &name,
                    if is_object { start } else { object },
                    depth + 1,
                    out,
                )?;
                if is_object
                    && ["type", "mimeType", "mime_type", "media_type"].contains(&name.as_str())
                {
                    if let Some(leaf) = out.get(index).filter(|l| {
                        direct_string && l.object == start && l.key == name && l.complete
                    }) {
                        metadata.insert(name.clone(), Value::String(leaf.text.clone()));
                    } else {
                        metadata.remove(&name);
                    }
                }
                json_blanks(s, at);
                if *at == s.len() {
                    break;
                }
                match s.as_bytes()[*at] {
                    c if c == close => {
                        *at += 1;
                        break;
                    }
                    b',' => *at += 1,
                    _ => return Err(()),
                }
            }
            if is_object && image_object(&metadata) {
                for leaf in &mut out[first_leaf..] {
                    if leaf.object == start && leaf.key == "data" {
                        leaf.image = true;
                    }
                }
            }
        }
        _ => {
            let start = *at;
            while s
                .as_bytes()
                .get(*at)
                .is_some_and(|c| !b",]} \t\r\n".contains(c))
            {
                *at += 1;
            }
            let raw = &s[start..*at];
            if let Err(error) = serde_json::from_str::<Value>(raw) {
                let prefix =
                    ["true", "false", "null"].iter().any(|v| v.starts_with(raw)) || error.is_eof();
                if *at != s.len() || !prefix {
                    return Err(());
                }
            }
        }
    }
    Ok(())
}

/// Decode an unfinished string once, dropping only an unfinished escape at EOF.
fn json_string_prefix(raw: &str) -> Result<String, ()> {
    let mut at = 1;
    while at < raw.len() {
        if raw.as_bytes()[at] != b'\\' {
            at += 1;
            continue;
        }
        let mut width = 2;
        if raw.as_bytes().get(at + 1) == Some(&b'u') {
            width = 6;
            if let Some(hex) = raw.get(at + 2..at + 6)
                && u16::from_str_radix(hex, 16).is_ok_and(|n| (0xD800..=0xDBFF).contains(&n))
            {
                width = 12;
            }
        }
        if at + width > raw.len() {
            break;
        }
        at += width;
    }
    serde_json::from_str(&format!("{}\"", &raw[..at])).map_err(|_| ())
}

/// Maps decoded UTF-8 boundaries back to the exact JSON spelling, including surrogate pairs and escaped quotes.
pub(super) fn json_offsets(raw: &str, decoded: &str, base: usize) -> Vec<usize> {
    let mut offsets = vec![base + 1; decoded.len() + 1];
    let mut source = 1;
    for (at, c) in decoded.char_indices() {
        let width = if raw.as_bytes()[source] == b'\\' {
            if raw.as_bytes()[source + 1] == b'u' {
                if c.len_utf8() == 4 { 12 } else { 6 }
            } else {
                2
            }
        } else {
            c.len_utf8()
        };
        offsets[at..at + c.len_utf8()].fill(base + source);
        source += width;
        offsets[at + c.len_utf8()] = base + source;
    }
    offsets
}

// ---- Streaming JSON String Codec ----------------------------------------------------------------------------

fn parse_u16_hex(bytes: &[u8]) -> Option<u16> {
    std::str::from_utf8(bytes)
        .ok()
        .and_then(|h| u16::from_str_radix(h, 16).ok())
}

fn decode_surrogate_char(raw_inner: &[u8], pos: &mut usize, code: u16) -> char {
    if (0xD800..=0xDBFF).contains(&code)
        && *pos + 6 <= raw_inner.len()
        && raw_inner[*pos] == b'\\'
        && raw_inner[*pos + 1] == b'u'
        && let Some(low) = parse_u16_hex(&raw_inner[*pos + 2..*pos + 6])
        && (0xDC00..=0xDFFF).contains(&low)
    {
        *pos += 6;
        let combined = 0x10000 + ((u32::from(code) - 0xD800) << 10) + (u32::from(low) - 0xDC00);
        char::from_u32(combined).unwrap_or('\u{FFFD}')
    } else {
        char::from_u32(u32::from(code)).unwrap_or('\u{FFFD}')
    }
}

fn has_lone_surrogate(raw_inner: &[u8]) -> bool {
    let mut i = 0usize;
    while i < raw_inner.len() {
        if raw_inner[i] != b'\\' {
            i += 1;
            continue;
        }
        if raw_inner.get(i + 1) == Some(&b'u')
            && i + 6 <= raw_inner.len()
            && let Some(code) = parse_u16_hex(&raw_inner[i + 2..i + 6])
        {
            if (0xD800..=0xDBFF).contains(&code) {
                if i + 12 <= raw_inner.len()
                    && raw_inner[i + 6] == b'\\'
                    && raw_inner[i + 7] == b'u'
                    && parse_u16_hex(&raw_inner[i + 8..i + 12])
                        .is_some_and(|low| (0xDC00..=0xDFFF).contains(&low))
                {
                    i += 12;
                    continue;
                }
                return true;
            }
            if (0xDC00..=0xDFFF).contains(&code) {
                return true;
            }
            i += 6;
            continue;
        }
        i = (i + 2).min(raw_inner.len());
    }
    false
}

/// Decodes JSON string escapes from `raw_inner[*pos..]` (the bytes inside `"..."`) into `out`
/// until `out.len() >= target_len` or `*pos == raw_inner.len()`, stopping on a clean escape /
/// UTF-8 scalar boundary with zero extra heap allocation.
pub(crate) fn decode_json_string_chunk(
    raw_inner: &[u8],
    pos: &mut usize,
    out: &mut String,
    target_len: usize,
) {
    let len = raw_inner.len();
    while *pos < len && out.len() < target_len {
        let start = *pos;
        let mut scan = start;
        let scan_limit = len.min(start.saturating_add(target_len.saturating_sub(out.len())));
        while scan < scan_limit && raw_inner[scan] != b'\\' {
            scan += 1;
        }
        if scan > start {
            let mut end = scan;
            while end > start && (raw_inner[end - 1] & 0xC0) == 0x80 && end < len {
                end -= 1;
            }
            if end > start && end < len && (raw_inner[end] & 0xC0) == 0x80 {
                end -= 1;
            }
            if end > start {
                match std::str::from_utf8(&raw_inner[start..end]) {
                    Ok(s) => out.push_str(s),
                    Err(_) => out.push_str(&String::from_utf8_lossy(&raw_inner[start..end])),
                }
                *pos = end;
                continue;
            }
            if let Ok(rest) = std::str::from_utf8(&raw_inner[start..len.min(start + 4)])
                && let Some(ch) = rest.chars().next()
            {
                out.push(ch);
                *pos = start + ch.len_utf8();
                continue;
            }
            out.push('\u{FFFD}');
            *pos += 1;
            continue;
        }

        if *pos + 1 >= len {
            *pos = len;
            break;
        }
        let esc = raw_inner[*pos + 1];
        if esc == b'u' && *pos + 6 <= len {
            if let Some(code) = parse_u16_hex(&raw_inner[*pos + 2..*pos + 6]) {
                *pos += 6;
                out.push(decode_surrogate_char(raw_inner, pos, code));
            } else {
                out.push('\u{FFFD}');
                *pos += 2;
            }
        } else {
            let ch = match esc {
                b'"' => '"',
                b'\\' => '\\',
                b'/' => '/',
                b'b' => '\u{0008}',
                b'f' => '\u{000C}',
                b'n' => '\n',
                b'r' => '\r',
                b't' => '\t',
                other => other as char,
            };
            out.push(ch);
            *pos += 2;
        }
    }
}

/// Counts the exact decoded UTF-8 byte length of a JSON string (inside quotes) in `O(1)` RAM.
pub(crate) fn json_string_decoded_len(raw_inner: &[u8]) -> usize {
    let (mut pos, len, mut total) = (0usize, raw_inner.len(), 0usize);
    while pos < len {
        let start = pos;
        while pos < len && raw_inner[pos] != b'\\' {
            pos += 1;
        }
        total += pos - start;
        if pos + 1 >= len {
            break;
        }
        if raw_inner[pos + 1] == b'u' && pos + 6 <= len {
            let code = parse_u16_hex(&raw_inner[pos + 2..pos + 6]);
            pos += 6;
            total += match code {
                Some(c) => decode_surrogate_char(raw_inner, &mut pos, c).len_utf8(),
                None => 3,
            };
        } else {
            total += 1;
            pos += 2;
        }
    }
    total
}

#[inline]
pub(super) fn write_bytes(out: &mut impl Write, bytes: &[u8]) -> CoreResult<()> {
    out.write_all(bytes)
        .map_err(|e| CoreError::Internal(e.into()))
}

fn write_json_escaped(s: &str, out: &mut impl Write) -> CoreResult<()> {
    let bytes = s.as_bytes();
    let mut last = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc: Option<&[u8]> = match b {
            b'"' => Some(b"\\\""),
            b'\\' => Some(b"\\\\"),
            0x08 => Some(b"\\b"),
            0x0C => Some(b"\\f"),
            b'\n' => Some(b"\\n"),
            b'\r' => Some(b"\\r"),
            b'\t' => Some(b"\\t"),
            0x00..=0x1F => None,
            _ => continue,
        };
        if i > last {
            write_bytes(out, &bytes[last..i])?;
        }
        if let Some(e) = esc {
            write_bytes(out, e)?;
        } else {
            write_bytes(out, format!("\\u{b:04x}").as_bytes())?;
        }
        last = i + 1;
    }
    if last < bytes.len() {
        write_bytes(out, &bytes[last..])?;
    }
    Ok(())
}

fn write_json_quoted(s: &str, out: &mut impl Write) -> CoreResult<()> {
    write_bytes(out, b"\"")?;
    write_json_escaped(s, out)?;
    write_bytes(out, b"\"")
}

// ---- Zero-DOM Linear JSON Validator (RFC 8259 + lone surrogates) -------------------------------------------

fn validate_json_string(b: &[u8], pos: &mut usize) -> bool {
    if b.get(*pos) != Some(&b'"') {
        return false;
    }
    *pos += 1;
    while *pos < b.len() {
        match b[*pos] {
            b'"' => {
                *pos += 1;
                return true;
            }
            b'\\' => {
                *pos += 1;
                let Some(&esc) = b.get(*pos) else {
                    return false;
                };
                match esc {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => *pos += 1,
                    b'u' => {
                        if *pos + 4 >= b.len()
                            || !b[*pos + 1..*pos + 5].iter().all(u8::is_ascii_hexdigit)
                        {
                            return false;
                        }
                        *pos += 5;
                    }
                    _ => return false,
                }
            }
            0x00..=0x1F => return false,
            _ => *pos += 1,
        }
    }
    false
}

fn validate_json_number(b: &[u8], pos: &mut usize) -> bool {
    let start = *pos;
    if b.get(*pos) == Some(&b'-') {
        *pos += 1;
    }
    match b.get(*pos) {
        Some(b'0') => *pos += 1,
        Some(b'1'..=b'9') => {
            *pos += 1;
            while b.get(*pos).is_some_and(u8::is_ascii_digit) {
                *pos += 1;
            }
        }
        _ => return false,
    }
    if b.get(*pos) == Some(&b'.') {
        *pos += 1;
        if !b.get(*pos).is_some_and(u8::is_ascii_digit) {
            return false;
        }
        while b.get(*pos).is_some_and(u8::is_ascii_digit) {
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
        while b.get(*pos).is_some_and(u8::is_ascii_digit) {
            *pos += 1;
        }
    }
    *pos > start
}

/// Validates that `s` is a single well-formed JSON value (allowing lone surrogate `\uXXXX`
/// escapes to match `parse_json_lenient`) in `O(depth)` bytes of RAM (`0` string allocations).
fn is_valid_json_lenient_root(s: &str) -> bool {
    const MAX_STACK: usize = 1024;
    let b = s.as_bytes();
    let mut pos = 0usize;
    let mut stack: Vec<u8> = Vec::new(); // b'{' or b'['
    let mut expect_value = true;

    loop {
        while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
            pos += 1;
        }
        if expect_value {
            let Some(&ch) = b.get(pos) else {
                return false;
            };
            match ch {
                b'{' => {
                    if stack.len() >= MAX_STACK {
                        return false;
                    }
                    pos += 1;
                    while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                        pos += 1;
                    }
                    if b.get(pos) == Some(&b'}') {
                        pos += 1;
                        expect_value = false;
                    } else {
                        stack.push(b'{');
                        if !validate_json_string(b, &mut pos) {
                            return false;
                        }
                        while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                            pos += 1;
                        }
                        if b.get(pos) != Some(&b':') {
                            return false;
                        }
                        pos += 1;
                    }
                }
                b'[' => {
                    if stack.len() >= MAX_STACK {
                        return false;
                    }
                    pos += 1;
                    while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                        pos += 1;
                    }
                    if b.get(pos) == Some(&b']') {
                        pos += 1;
                        expect_value = false;
                    } else {
                        stack.push(b'[');
                    }
                }
                b'"' => {
                    if !validate_json_string(b, &mut pos) {
                        return false;
                    }
                    expect_value = false;
                }
                b't' => {
                    if !b[pos..].starts_with(b"true") {
                        return false;
                    }
                    pos += 4;
                    expect_value = false;
                }
                b'f' => {
                    if !b[pos..].starts_with(b"false") {
                        return false;
                    }
                    pos += 5;
                    expect_value = false;
                }
                b'n' => {
                    if !b[pos..].starts_with(b"null") {
                        return false;
                    }
                    pos += 4;
                    expect_value = false;
                }
                b'-' | b'0'..=b'9' => {
                    if !validate_json_number(b, &mut pos) {
                        return false;
                    }
                    expect_value = false;
                }
                _ => return false,
            }
        } else {
            let Some(&container) = stack.last() else {
                return pos == b.len();
            };
            match (container, b.get(pos)) {
                (b'{', Some(&b'}')) | (b'[', Some(&b']')) => {
                    stack.pop();
                    pos += 1;
                }
                (b'{', Some(&b',')) => {
                    pos += 1;
                    while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                        pos += 1;
                    }
                    if !validate_json_string(b, &mut pos) {
                        return false;
                    }
                    while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                        pos += 1;
                    }
                    if b.get(pos) != Some(&b':') {
                        return false;
                    }
                    pos += 1;
                    expect_value = true;
                }
                (b'[', Some(&b',')) => {
                    pos += 1;
                    expect_value = true;
                }
                _ => return false,
            }
        }
    }
}

// ---- Zero-DOM Object Field Peek & Streaming omit_memory ----------------------------------------------------

/// Walks top-level `(key_decoded, val_start, val_end)` of the JSON object starting at `obj_start`
/// (`'{'`) in `O(1)` RAM per value (`json_end` skips nested containers/strings).
fn for_each_obj_field(
    s: &str,
    obj_start: usize,
    mut on_field: impl FnMut(&str, usize, usize) -> bool,
) {
    let bytes = s.as_bytes();
    if bytes.get(obj_start) != Some(&b'{') {
        return;
    }
    let mut i = obj_start + 1;
    let mut kbuf = String::new();
    loop {
        json_blanks(s, &mut i);
        match bytes.get(i) {
            Some(&b'}') | None => return,
            Some(&b'"') => {
                let k_end = json_end(s, i);
                kbuf.clear();
                let mut kp = 0usize;
                decode_json_string_chunk(
                    &bytes[i + 1..k_end.saturating_sub(1)],
                    &mut kp,
                    &mut kbuf,
                    256,
                );
                i = k_end;
                json_blanks(s, &mut i);
                if bytes.get(i) != Some(&b':') {
                    return;
                }
                i += 1;
                json_blanks(s, &mut i);
                let val_start = i;
                let Some(&vb) = bytes.get(val_start) else {
                    return;
                };
                let val_end = if matches!(vb, b'"' | b'{' | b'[') {
                    json_end(s, val_start)
                } else {
                    let mut j = val_start;
                    while bytes.get(j).is_some_and(|c| !b",]} \t\r\n".contains(c)) {
                        j += 1;
                    }
                    j
                };
                if !on_field(&kbuf, val_start, val_end) {
                    return;
                }
                i = val_end;
                json_blanks(s, &mut i);
                if bytes.get(i) == Some(&b',') {
                    i += 1;
                }
            }
            _ => return,
        }
    }
}

fn decode_small_json_string(s: &str, start: usize, end: usize, max_bytes: usize) -> Option<String> {
    let bytes = s.as_bytes();
    if bytes.get(start) != Some(&b'"') || end <= start + 1 || end - start - 2 > max_bytes * 6 {
        return None;
    }
    let inner = &bytes[start + 1..end - 1];
    let mut out = String::new();
    let mut p = 0usize;
    decode_json_string_chunk(inner, &mut p, &mut out, max_bytes);
    (p >= inner.len()).then_some(out)
}

/// Zero-DOM lookahead checking whether the JSON object starting at `obj_start` (`'{'`) is
/// an image block (`"type": "image"` or `"mimeType"|"mime_type"|"media_type": "image/..."`).
fn is_image_object_slice(s: &str, obj_start: usize) -> bool {
    let mut is_img = false;
    for_each_obj_field(s, obj_start, |key, v_start, v_end| {
        if key == "type"
            && let Some(val) = decode_small_json_string(s, v_start, v_end, 32)
            && val == "image"
        {
            is_img = true;
            return false;
        }
        if matches!(key, "mimeType" | "mime_type" | "media_type")
            && let Some(val) = decode_small_json_string(s, v_start, v_end, 64)
            && val.starts_with("image/")
        {
            is_img = true;
            return false;
        }
        true
    });
    is_img
}

/// Checks whether a `nestedCalls` JSON object slice has any `calls[i].name` matching `is_memory_tool`.
fn nested_calls_slice_has_memory(s: &str, nc_start: usize) -> bool {
    let mut found = false;
    for_each_obj_field(s, nc_start, |key, v_start, _v_end| {
        if key != "calls" || s.as_bytes().get(v_start) != Some(&b'[') {
            return true;
        }
        let mut p = v_start + 1;
        loop {
            json_blanks(s, &mut p);
            match s.as_bytes().get(p) {
                Some(&b']') | None => break,
                Some(&b'{') => {
                    let elem_end = json_end(s, p);
                    for_each_obj_field(s, p, |ck, cs, ce| {
                        if ck == "name"
                            && let Some(name) = decode_small_json_string(s, cs, ce, 128)
                            && is_memory_tool(&name)
                        {
                            found = true;
                            return false;
                        }
                        true
                    });
                    if found {
                        return false;
                    }
                    p = elem_end;
                }
                Some(&b'"' | &b'[') => p = json_end(s, p),
                _ => {
                    while s
                        .as_bytes()
                        .get(p)
                        .is_some_and(|c| !b",]} \t\r\n".contains(c))
                    {
                        p += 1;
                    }
                }
            }
            json_blanks(s, &mut p);
            if s.as_bytes().get(p) == Some(&b',') {
                p += 1;
            }
        }
        true
    });
    found
}

fn peek_section_memory_text(s: &str, obj_start: usize) -> Option<String> {
    let mut mem_text = None;
    for_each_obj_field(s, obj_start, |k, vs, _ve| {
        if k == "sections" && s.as_bytes().get(vs) == Some(&b'{') {
            for_each_obj_field(s, vs, |sk, svs, sve| {
                if sk == "memory" {
                    mem_text = decode_small_json_string(s, svs, sve, STREAM_SMALL_STRING_BYTES)
                        .filter(|t| !t.is_empty());
                    return false;
                }
                true
            });
            return false;
        }
        true
    });
    mem_text
}

enum ObjHook<'a> {
    None,
    TopCustomMemory,
    TopContextSnapshot,
    TopCompaction,
    TopMessage { memory_calls: &'a BTreeSet<String> },
    MessageAssistant { memory_calls: &'a BTreeSet<String> },
    MessageToolResultOmit,
    OmitSectionObj { section_mem_text: Option<String> },
    OmitSectionsMap,
    OmitSectionContentBlock { section_mem_text: &'a str },
    OmitNestedCalls,
}

fn classify_top_hook<'a>(s: &str, obj_start: usize, memory_calls: &'a BTreeSet<String>) -> ObjHook<'a> {
    let mut ty: Option<String> = None;
    let mut custom_ty: Option<String> = None;
    for_each_obj_field(s, obj_start, |k, vs, ve| {
        if k == "type" {
            ty = decode_small_json_string(s, vs, ve, 64);
        } else if k == "customType" {
            custom_ty = decode_small_json_string(s, vs, ve, 128);
        }
        true
    });
    match (ty.as_deref(), custom_ty.as_deref()) {
        (Some("custom"), Some(MEMORY_CUSTOM_TYPE)) => ObjHook::TopCustomMemory,
        (Some("custom"), Some(CONTEXT_SNAPSHOT_CUSTOM_TYPE)) => ObjHook::TopContextSnapshot,
        (Some("compaction"), _) => ObjHook::TopCompaction,
        (Some("message"), _) => ObjHook::TopMessage { memory_calls },
        _ => ObjHook::None,
    }
}

fn classify_message_hook<'a>(
    s: &str,
    msg_start: usize,
    memory_calls: &'a BTreeSet<String>,
) -> ObjHook<'a> {
    let mut role: Option<String> = None;
    let mut tool_name: Option<String> = None;
    let mut nested_mem = false;
    for_each_obj_field(s, msg_start, |k, vs, ve| {
        match k {
            "role" => role = decode_small_json_string(s, vs, ve, 32),
            "toolName" => tool_name = decode_small_json_string(s, vs, ve, 128),
            "nestedCalls" if s.as_bytes().get(vs) == Some(&b'{') => {
                if nested_calls_slice_has_memory(s, vs) {
                    nested_mem = true;
                }
            }
            "details" if s.as_bytes().get(vs) == Some(&b'{') => {
                for_each_obj_field(s, vs, |dk, dvs, _dve| {
                    if dk == "nestedCalls"
                        && s.as_bytes().get(dvs) == Some(&b'{')
                        && nested_calls_slice_has_memory(s, dvs)
                    {
                        nested_mem = true;
                        return false;
                    }
                    true
                });
            }
            _ => {}
        }
        true
    });
    match role.as_deref() {
        Some("system") => ObjHook::OmitSectionObj {
            section_mem_text: peek_section_memory_text(s, msg_start),
        },
        Some("assistant") => ObjHook::MessageAssistant { memory_calls },
        Some("toolResult") if tool_name.as_deref().is_some_and(is_memory_tool) || nested_mem => {
            ObjHook::MessageToolResultOmit
        }
        _ => ObjHook::None,
    }
}

fn is_omitted_assistant_tool_call(
    s: &str,
    block_start: usize,
    memory_calls: &BTreeSet<String>,
) -> bool {
    let mut is_tc = false;
    let mut is_mem = false;
    for_each_obj_field(s, block_start, |k, vs, ve| {
        match k {
            "type" => {
                if decode_small_json_string(s, vs, ve, 32).as_deref() == Some("toolCall") {
                    is_tc = true;
                }
            }
            "name" => {
                if decode_small_json_string(s, vs, ve, 128)
                    .as_deref()
                    .is_some_and(is_memory_tool)
                {
                    is_mem = true;
                }
            }
            "id" if decode_small_json_string(s, vs, ve, 256)
                .as_deref()
                .is_some_and(|id| memory_calls.contains(id)) =>
            {
                is_mem = true;
            }
            _ => {}
        }
        true
    });
    is_tc && is_mem
}

fn is_memory_nested_call(s: &str, call_start: usize) -> bool {
    let mut is_mem = false;
    for_each_obj_field(s, call_start, |k, vs, ve| {
        if k == "name" {
            is_mem = decode_small_json_string(s, vs, ve, 128)
                .as_deref()
                .is_some_and(is_memory_tool);
            return false;
        }
        true
    });
    is_mem
}

/// Emits an omitted toolCall / nestedCall object preserving only `keep` keys (scrubbed through
/// `known`), plus `"arguments":{"omitted":"memory"}`.
fn write_omitted_call_obj(
    s: &str,
    obj_start: usize,
    keep: &[&str],
    depth: usize,
    known: &Known,
    scratch: &mut String,
    out: &mut impl Write,
) -> CoreResult<()> {
    let mut found: Vec<(&str, usize, usize)> = Vec::new();
    for_each_obj_field(s, obj_start, |k, vs, ve| {
        if let Some(&kept) = keep.iter().find(|&&kk| kk == k) {
            if let Some(slot) = found.iter_mut().find(|(kk, _, _)| *kk == kept) {
                *slot = (kept, vs, ve);
            } else {
                found.push((kept, vs, ve));
            }
        }
        true
    });
    write_bytes(out, b"{")?;
    let mut first = true;
    for &k in keep {
        if let Some(&(_, vs, _)) = found.iter().find(|(kk, _, _)| *kk == k) {
            if !first {
                write_bytes(out, b",")?;
            }
            first = false;
            write_json_quoted(k, out)?;
            write_bytes(out, b":")?;
            let mut p = vs;
            stream_scrub_json_value(
                s,
                &mut p,
                k,
                false,
                depth + 1,
                known,
                None,
                ObjHook::None,
                scratch,
                out,
            )?;
        }
    }
    if !first {
        write_bytes(out, b",")?;
    }
    write_bytes(out, br#""arguments":{"omitted":"memory"}}"#)
}

// ---- Unified Streaming Pass-1 Discovery ---------------------------------------------------------------------

fn stream_discover_json_value(
    s: &str,
    pos: &mut usize,
    key: &str,
    image: bool,
    depth: usize,
    known: &mut Known,
    scratch: &mut String,
) -> CoreResult<()> {
    json_blanks(s, pos);
    let Some(&first) = s.as_bytes().get(*pos) else {
        return Ok(());
    };
    match first {
        b'"' => {
            let start = *pos;
            let end = json_end(s, start);
            *pos = end;
            if image && key == "data" {
                return Ok(());
            }
            let raw_inner = &s.as_bytes()[start + 1..end.saturating_sub(1)];
            if raw_inner.starts_with(b"data:image/")
                && data_url(&s[start + 1..end.saturating_sub(1)])
            {
                return Ok(());
            }
            if raw_inner.len() <= STREAM_SMALL_STRING_BYTES {
                scratch.clear();
                let mut p = 0usize;
                decode_json_string_chunk(raw_inner, &mut p, scratch, usize::MAX);
                if data_url(scratch) || is_marker(scratch) || contextual_identifier(key, scratch) {
                    return Ok(());
                }
                if secret_field(key, scratch) {
                    let found = find(scratch, known);
                    if !(field_reference(scratch) && !found.redacts()) {
                        known.learn_field(key, scratch);
                    }
                } else {
                    let _ = find(scratch, known);
                }
                known.check_limit()
            } else {
                // Huge string (> 256 KiB, up to 32 MiB): stream-unescape in 64 KiB overlapping windows.
                let mut p = 0usize;
                scratch.clear();
                while p < raw_inner.len() {
                    decode_json_string_chunk(
                        raw_inner,
                        &mut p,
                        scratch,
                        STREAM_STRING_WINDOW_BYTES,
                    );
                    let mut out = Discovery::default();
                    discover_plain(scratch, 0, scratch.len(), known, &mut out, false);
                    known.check_limit()?;
                    if p >= raw_inner.len() {
                        break;
                    }
                    let keep_from = scratch.len().saturating_sub(STREAM_STRING_OVERLAP_BYTES);
                    let mut boundary = keep_from;
                    while boundary < scratch.len() && !scratch.is_char_boundary(boundary) {
                        boundary += 1;
                    }
                    scratch.drain(..boundary);
                }
                scratch.clear();
                Ok(())
            }
        }
        b'{' => {
            if depth >= 32 {
                *pos = json_end(s, *pos);
                return Ok(());
            }
            let is_img = is_image_object_slice(s, *pos);
            *pos += 1;
            let mut key_buf = String::new();
            loop {
                json_blanks(s, pos);
                match s.as_bytes().get(*pos) {
                    Some(&b'}') => {
                        *pos += 1;
                        return Ok(());
                    }
                    Some(&b'"') => {
                        let k_start = *pos;
                        let k_end = json_end(s, k_start);
                        *pos = k_end;
                        key_buf.clear();
                        let mut kp = 0usize;
                        let k_raw = &s.as_bytes()[k_start + 1..k_end.saturating_sub(1)];
                        decode_json_string_chunk(k_raw, &mut kp, &mut key_buf, 4096);
                        let _ = find(&key_buf, known);
                        known.check_limit()?;
                        json_blanks(s, pos);
                        if s.as_bytes().get(*pos) == Some(&b':') {
                            *pos += 1;
                        } else {
                            return Ok(());
                        }
                        stream_discover_json_value(
                            s,
                            pos,
                            &key_buf,
                            is_img,
                            depth + 1,
                            known,
                            scratch,
                        )?;
                        json_blanks(s, pos);
                        if s.as_bytes().get(*pos) == Some(&b',') {
                            *pos += 1;
                        }
                    }
                    _ => return Ok(()),
                }
            }
        }
        b'[' => {
            if depth >= 32 {
                *pos = json_end(s, *pos);
                return Ok(());
            }
            *pos += 1;
            loop {
                json_blanks(s, pos);
                match s.as_bytes().get(*pos) {
                    Some(&b']') => {
                        *pos += 1;
                        return Ok(());
                    }
                    None => return Ok(()),
                    _ => {
                        stream_discover_json_value(s, pos, key, image, depth + 1, known, scratch)?;
                        json_blanks(s, pos);
                        if s.as_bytes().get(*pos) == Some(&b',') {
                            *pos += 1;
                        }
                    }
                }
            }
        }
        _ => {
            while s
                .as_bytes()
                .get(*pos)
                .is_some_and(|c| !b",]} \t\r\n".contains(c))
            {
                *pos += 1;
            }
            Ok(())
        }
    }
}

pub(super) fn stream_discover_json_line(line: &str, known: &mut Known) -> CoreResult<()> {
    if is_valid_json_lenient_root(line) {
        let mut pos = 0usize;
        let mut scratch = String::with_capacity(STREAM_STRING_WINDOW_BYTES + 256);
        stream_discover_json_value(line, &mut pos, "", false, 0, known, &mut scratch)
    } else {
        discover_text_windowed(line, known)
    }
}

// ---- Unified Streaming Pass-2 Redaction (with omit_memory + key collision dedup) ----------------------------

/// Inspects direct keys of `{...}` at `obj_start` without allocating values. Returns `None` on
/// the fast path (no key changes under redaction); returns `Some(final_names)` with exact
/// `renamed_map` `#2`/`#3` collision deduplication when at least one key changes.
fn plan_object_key_renames(s: &str, obj_start: usize, known: &Known) -> Option<Vec<String>> {
    let mut raw_keys: Vec<(bool, String)> = Vec::new();
    let mut any_changed = false;
    let bytes = s.as_bytes();
    let mut i = obj_start + 1;
    let mut kbuf = String::new();
    let mut dummy = Known::default();
    loop {
        json_blanks(s, &mut i);
        match bytes.get(i) {
            Some(&b'}') | None => break,
            Some(&b'"') => {
                let k_end = json_end(s, i);
                kbuf.clear();
                let mut kp = 0usize;
                let k_raw = &bytes[i + 1..k_end.saturating_sub(1)];
                decode_json_string_chunk(k_raw, &mut kp, &mut kbuf, 4096);
                let k_found = find(&kbuf, &mut dummy);
                if let Some(redacted) = apply(&kbuf, &k_found, known) {
                    any_changed = true;
                    raw_keys.push((true, redacted));
                } else {
                    raw_keys.push((false, kbuf.clone()));
                }
                i = k_end;
                json_blanks(s, &mut i);
                if bytes.get(i) != Some(&b':') {
                    break;
                }
                i += 1;
                json_blanks(s, &mut i);
                match bytes.get(i) {
                    Some(b'"' | b'{' | b'[') => i = json_end(s, i),
                    Some(_) => {
                        while bytes.get(i).is_some_and(|c| !b",]} \t\r\n".contains(c)) {
                            i += 1;
                        }
                    }
                    None => break,
                }
                json_blanks(s, &mut i);
                if bytes.get(i) == Some(&b',') {
                    i += 1;
                }
            }
            _ => break,
        }
    }
    if !any_changed {
        return None;
    }
    Some(resolve_renamed_keys(
        raw_keys.iter().map(|(c, n)| (*c, n.as_str())),
    ))
}

#[allow(clippy::too_many_arguments)]
fn stream_scrub_json_value(
    s: &str,
    pos: &mut usize,
    key: &str,
    image: bool,
    depth: usize,
    known: &Known,
    replace_section_mem: Option<&str>,
    hook: ObjHook<'_>,
    scratch: &mut String,
    out: &mut impl Write,
) -> CoreResult<()> {
    json_blanks(s, pos);
    let Some(&first) = s.as_bytes().get(*pos) else {
        return Ok(());
    };
    match first {
        b'"' => {
            let start = *pos;
            let end = json_end(s, start);
            *pos = end;
            let raw_token = &s.as_bytes()[start..end];
            let raw_inner = &s.as_bytes()[start + 1..end.saturating_sub(1)];
            if (image && key == "data")
                || (raw_inner.starts_with(b"data:image/")
                    && data_url(&s[start + 1..end.saturating_sub(1)]))
            {
                return write_bytes(out, raw_token);
            }
            if raw_inner.len() <= STREAM_SMALL_STRING_BYTES {
                scratch.clear();
                let mut p = 0usize;
                decode_json_string_chunk(raw_inner, &mut p, scratch, usize::MAX);
                let mut section_replaced = false;
                if let Some(mem_txt) = replace_section_mem
                    && scratch.contains(mem_txt)
                {
                    *scratch = scratch.replace(mem_txt, OMITTED_SECTION);
                    section_replaced = true;
                }
                if data_url(scratch) || is_marker(scratch) || contextual_identifier(key, scratch) {
                    return if section_replaced || has_lone_surrogate(raw_inner) {
                        write_json_quoted(scratch, out)
                    } else {
                        write_bytes(out, raw_token)
                    };
                }
                let mut dummy = Known::default();
                let found = find(scratch, &mut dummy);
                if secret_field(key, scratch) {
                    if field_reference(scratch) && !found.redacts() {
                        return if section_replaced || has_lone_surrogate(raw_inner) {
                            write_json_quoted(scratch, out)
                        } else {
                            write_bytes(out, raw_token)
                        };
                    }
                    return write_bytes(out, b"\"[REDACTED]\"");
                }
                if let Some(replaced) = apply(scratch, &found, known) {
                    write_json_quoted(&replaced, out)
                } else if section_replaced || has_lone_surrogate(raw_inner) {
                    write_json_quoted(scratch, out)
                } else {
                    write_bytes(out, raw_token)
                }
            } else {
                // Huge string (> 256 KiB): secret-named fields become "[REDACTED]" in O(1);
                // otherwise stream 64 KiB overlapping windows directly into `out`.
                if secret_name(key) && !key.eq_ignore_ascii_case("key") {
                    return write_bytes(out, b"\"[REDACTED]\"");
                }
                write_bytes(out, b"\"")?;
                let mut p = 0usize;
                scratch.clear();
                while p < raw_inner.len() || !scratch.is_empty() {
                    if p < raw_inner.len() && scratch.len() < STREAM_STRING_WINDOW_BYTES {
                        decode_json_string_chunk(
                            raw_inner,
                            &mut p,
                            scratch,
                            STREAM_STRING_WINDOW_BYTES,
                        );
                    }
                    if p >= raw_inner.len() {
                        let (_, redacted) = redact_window_prefix(scratch, scratch.len(), known);
                        write_json_escaped(&redacted, out)?;
                        scratch.clear();
                        break;
                    }
                    let target = scratch.len().saturating_sub(STREAM_STRING_OVERLAP_BYTES);
                    let (committed, redacted) = redact_window_prefix(scratch, target, known);
                    write_json_escaped(&redacted, out)?;
                    scratch.drain(..committed);
                }
                write_bytes(out, b"\"")
            }
        }
        b'{' | b'[' if depth >= 32 => {
            let end = json_end(s, *pos);
            write_bytes(out, &s.as_bytes()[*pos..end])?;
            *pos = end;
            Ok(())
        }
        b'{' => {
            let obj_start = *pos;
            let is_img = is_image_object_slice(s, obj_start);
            let renamed_keys = plan_object_key_renames(s, obj_start, known);
            *pos += 1;
            write_bytes(out, b"{")?;
            let mut key_buf = String::new();
            let mut first_field = true;
            let mut key_idx = 0usize;
            let mut saw_custom_data = false;
            let mut saw_tool_result_content = false;

            loop {
                json_blanks(s, pos);
                match s.as_bytes().get(*pos) {
                    Some(&b'}') => {
                        *pos += 1;
                        if matches!(hook, ObjHook::TopCustomMemory) && !saw_custom_data {
                            if !first_field {
                                write_bytes(out, b",")?;
                            }
                            write_bytes(out, br#""data":{"omitted":"memory"}"#)?;
                        } else if matches!(hook, ObjHook::MessageToolResultOmit)
                            && !saw_tool_result_content
                        {
                            if !first_field {
                                write_bytes(out, b",")?;
                            }
                            write_bytes(out, br#""content":[{"type":"text","text":"#)?;
                            write_json_quoted(OMITTED_RESULT, out)?;
                            write_bytes(out, b"}]")?;
                        }
                        return write_bytes(out, b"}");
                    }
                    Some(&b'"') => {
                        if !first_field {
                            write_bytes(out, b",")?;
                        }
                        first_field = false;
                        let k_start = *pos;
                        let k_end = json_end(s, k_start);
                        *pos = k_end;
                        key_buf.clear();
                        let mut kp = 0usize;
                        let k_raw = &s.as_bytes()[k_start + 1..k_end.saturating_sub(1)];
                        decode_json_string_chunk(k_raw, &mut kp, &mut key_buf, 4096);
                        if let Some(ref names) = renamed_keys {
                            write_json_quoted(&names[key_idx], out)?;
                        } else if has_lone_surrogate(k_raw) {
                            write_json_quoted(&key_buf, out)?;
                        } else {
                            write_bytes(out, &s.as_bytes()[k_start..k_end])?;
                        }
                        key_idx += 1;
                        json_blanks(s, pos);
                        if s.as_bytes().get(*pos) == Some(&b':') {
                            *pos += 1;
                            write_bytes(out, b":")?;
                        } else {
                            return write_bytes(out, b"}");
                        }

                        json_blanks(s, pos);
                        let val_start = *pos;
                        let val_first = s.as_bytes().get(val_start).copied();

                        // Apply streaming omit_memory overrides on matching fields.
                        let handled = match (&hook, key_buf.as_str(), val_first) {
                            (ObjHook::TopCustomMemory, "data", _) => {
                                saw_custom_data = true;
                                skip_json_value(s, pos);
                                write_bytes(out, br#"{"omitted":"memory"}"#)?;
                                true
                            }
                            (ObjHook::OmitSectionsMap, "memory", Some(b)) if b != b'n' => {
                                skip_json_value(s, pos);
                                write_bytes(out, br#"{"omitted":"memory"}"#)?;
                                true
                            }
                            (ObjHook::MessageToolResultOmit, "content", _) => {
                                saw_tool_result_content = true;
                                skip_json_value(s, pos);
                                write_bytes(out, br#"[{"type":"text","text":"#)?;
                                write_json_quoted(OMITTED_RESULT, out)?;
                                write_bytes(out, b"}]")?;
                                true
                            }
                            (ObjHook::MessageToolResultOmit, "details", Some(b'{')) => {
                                let mut has_nc = false;
                                for_each_obj_field(s, val_start, |dk, _, _| {
                                    if dk == "nestedCalls" {
                                        has_nc = true;
                                        return false;
                                    }
                                    true
                                });
                                if has_nc {
                                    stream_scrub_details_with_nested_calls(
                                        s, pos, depth + 1, known, scratch, out,
                                    )?;
                                } else {
                                    skip_json_value(s, pos);
                                    write_bytes(out, br#"{"omitted":"memory"}"#)?;
                                }
                                true
                            }
                            (ObjHook::MessageToolResultOmit, "details", _) => {
                                skip_json_value(s, pos);
                                write_bytes(out, br#"{"omitted":"memory"}"#)?;
                                true
                            }
                            (ObjHook::MessageAssistant { memory_calls }, "content", Some(b'[')) => {
                                stream_scrub_assistant_content_array(
                                    s,
                                    pos,
                                    depth + 1,
                                    known,
                                    memory_calls,
                                    scratch,
                                    out,
                                )?;
                                true
                            }
                            (ObjHook::OmitNestedCalls, "calls", Some(b'[')) => {
                                stream_scrub_nested_calls_array(
                                    s,
                                    pos,
                                    depth + 1,
                                    known,
                                    scratch,
                                    out,
                                )?;
                                true
                            }
                            _ => false,
                        };

                        if !handled {
                            let (child_replace_mem, child_hook) = match (&hook, key_buf.as_str(), val_first) {
                                (ObjHook::TopContextSnapshot, "data", Some(b'{'))
                                | (ObjHook::TopCompaction, "systemMessage", Some(b'{')) => (
                                    None,
                                    ObjHook::OmitSectionObj {
                                        section_mem_text: peek_section_memory_text(s, val_start),
                                    },
                                ),
                                (ObjHook::TopMessage { memory_calls }, "message", Some(b'{')) => {
                                    (None, classify_message_hook(s, val_start, memory_calls))
                                }
                                (ObjHook::MessageToolResultOmit, "nestedCalls", Some(b'{')) => {
                                    (None, ObjHook::OmitNestedCalls)
                                }
                                (ObjHook::OmitSectionObj { .. }, "sections", Some(b'{')) => {
                                    (None, ObjHook::OmitSectionsMap)
                                }
                                (
                                    ObjHook::OmitSectionObj {
                                        section_mem_text: Some(mem_txt),
                                    },
                                    "content",
                                    Some(b'"'),
                                ) => (Some(mem_txt.as_str()), ObjHook::None),
                                (
                                    ObjHook::OmitSectionObj {
                                        section_mem_text: Some(mem_txt),
                                    },
                                    "content",
                                    Some(b'['),
                                ) => (
                                    None,
                                    ObjHook::OmitSectionContentBlock {
                                        section_mem_text: mem_txt.as_str(),
                                    },
                                ),
                                (
                                    ObjHook::OmitSectionContentBlock { section_mem_text },
                                    "text",
                                    Some(b'"'),
                                ) => (Some(*section_mem_text), ObjHook::None),
                                _ => (None, ObjHook::None),
                            };

                            stream_scrub_json_value(
                                s,
                                pos,
                                &key_buf,
                                is_img,
                                depth + 1,
                                known,
                                child_replace_mem,
                                child_hook,
                                scratch,
                                out,
                            )?;
                        }

                        json_blanks(s, pos);
                        if s.as_bytes().get(*pos) == Some(&b',') {
                            *pos += 1;
                        }
                    }
                    _ => return write_bytes(out, b"}"),
                }
            }
        }
        b'[' => {
            *pos += 1;
            write_bytes(out, b"[")?;
            let mut first_elem = true;
            loop {
                json_blanks(s, pos);
                match s.as_bytes().get(*pos) {
                    Some(&b']') => {
                        *pos += 1;
                        return write_bytes(out, b"]");
                    }
                    None => return write_bytes(out, b"]"),
                    _ => {
                        if !first_elem {
                            write_bytes(out, b",")?;
                        }
                        first_elem = false;
                        let elem_hook = match &hook {
                            ObjHook::OmitSectionContentBlock { section_mem_text } => {
                                ObjHook::OmitSectionContentBlock {
                                    section_mem_text,
                                }
                            }
                            _ => ObjHook::None,
                        };
                        stream_scrub_json_value(
                            s,
                            pos,
                            key,
                            image,
                            depth + 1,
                            known,
                            replace_section_mem,
                            elem_hook,
                            scratch,
                            out,
                        )?;
                        json_blanks(s, pos);
                        if s.as_bytes().get(*pos) == Some(&b',') {
                            *pos += 1;
                        }
                    }
                }
            }
        }
        _ => {
            let start = *pos;
            while s
                .as_bytes()
                .get(*pos)
                .is_some_and(|c| !b",]} \t\r\n".contains(c))
            {
                *pos += 1;
            }
            write_bytes(out, &s.as_bytes()[start..*pos])
        }
    }
}

fn skip_json_value(s: &str, pos: &mut usize) {
    json_blanks(s, pos);
    match s.as_bytes().get(*pos) {
        Some(b'"' | b'{' | b'[') => *pos = json_end(s, *pos),
        Some(_) => {
            while s
                .as_bytes()
                .get(*pos)
                .is_some_and(|c| !b",]} \t\r\n".contains(c))
            {
                *pos += 1;
            }
        }
        None => {}
    }
}

fn stream_scrub_assistant_content_array(
    s: &str,
    pos: &mut usize,
    depth: usize,
    known: &Known,
    memory_calls: &BTreeSet<String>,
    scratch: &mut String,
    out: &mut impl Write,
) -> CoreResult<()> {
    *pos += 1;
    write_bytes(out, b"[")?;
    let mut first = true;
    loop {
        json_blanks(s, pos);
        match s.as_bytes().get(*pos) {
            Some(&b']') => {
                *pos += 1;
                return write_bytes(out, b"]");
            }
            None => return write_bytes(out, b"]"),
            Some(&b'{') if is_omitted_assistant_tool_call(s, *pos, memory_calls) => {
                if !first {
                    write_bytes(out, b",")?;
                }
                first = false;
                let block_start = *pos;
                let block_end = json_end(s, block_start);
                write_omitted_call_obj(
                    s,
                    block_start,
                    &["type", "id", "name"],
                    depth,
                    known,
                    scratch,
                    out,
                )?;
                *pos = block_end;
            }
            _ => {
                if !first {
                    write_bytes(out, b",")?;
                }
                first = false;
                stream_scrub_json_value(
                    s,
                    pos,
                    "content",
                    false,
                    depth + 1,
                    known,
                    None,
                    ObjHook::None,
                    scratch,
                    out,
                )?;
            }
        }
        json_blanks(s, pos);
        if s.as_bytes().get(*pos) == Some(&b',') {
            *pos += 1;
        }
    }
}

fn stream_scrub_nested_calls_array(
    s: &str,
    pos: &mut usize,
    depth: usize,
    known: &Known,
    scratch: &mut String,
    out: &mut impl Write,
) -> CoreResult<()> {
    *pos += 1;
    write_bytes(out, b"[")?;
    let mut first = true;
    loop {
        json_blanks(s, pos);
        match s.as_bytes().get(*pos) {
            Some(&b']') => {
                *pos += 1;
                return write_bytes(out, b"]");
            }
            None => return write_bytes(out, b"]"),
            Some(&b'{') if is_memory_nested_call(s, *pos) => {
                if !first {
                    write_bytes(out, b",")?;
                }
                first = false;
                let call_start = *pos;
                let call_end = json_end(s, call_start);
                write_omitted_call_obj(
                    s,
                    call_start,
                    &["id", "name", "status", "durationMs"],
                    depth,
                    known,
                    scratch,
                    out,
                )?;
                *pos = call_end;
            }
            _ => {
                if !first {
                    write_bytes(out, b",")?;
                }
                first = false;
                stream_scrub_json_value(
                    s,
                    pos,
                    "calls",
                    false,
                    depth + 1,
                    known,
                    None,
                    ObjHook::None,
                    scratch,
                    out,
                )?;
            }
        }
        json_blanks(s, pos);
        if s.as_bytes().get(*pos) == Some(&b',') {
            *pos += 1;
        }
    }
}

fn stream_scrub_details_with_nested_calls(
    s: &str,
    pos: &mut usize,
    depth: usize,
    known: &Known,
    scratch: &mut String,
    out: &mut impl Write,
) -> CoreResult<()> {
    let obj_start = *pos;
    let obj_end = json_end(s, obj_start);
    let mut had_other = false;
    let mut nc_span: Option<(usize, usize)> = None;
    for_each_obj_field(s, obj_start, |k, vs, ve| {
        if k == "nestedCalls" {
            nc_span = Some((vs, ve));
        } else {
            had_other = true;
        }
        true
    });
    write_bytes(out, b"{")?;
    if had_other {
        write_bytes(out, br#""omitted":"memory","#)?;
    }
    write_bytes(out, br#""nestedCalls":"#)?;
    if let Some((nc_start, _)) = nc_span {
        let mut p = nc_start;
        let hook = if s.as_bytes().get(nc_start) == Some(&b'{') {
            ObjHook::OmitNestedCalls
        } else {
            ObjHook::None
        };
        stream_scrub_json_value(
            s,
            &mut p,
            "nestedCalls",
            false,
            depth + 1,
            known,
            None,
            hook,
            scratch,
            out,
        )?;
    } else {
        write_bytes(out, b"null")?;
    }
    write_bytes(out, b"}")?;
    *pos = obj_end;
    Ok(())
}

pub(super) fn stream_scrub_json_line_into(
    line: &str,
    memory_calls: &BTreeSet<String>,
    known: &Known,
    out: &mut impl Write,
) -> CoreResult<()> {
    if is_valid_json_lenient_root(line) {
        let mut pos = 0usize;
        json_blanks(line, &mut pos);
        let hook = if line.as_bytes().get(pos) == Some(&b'{') {
            classify_top_hook(line, pos, memory_calls)
        } else {
            ObjHook::None
        };
        let mut scratch = String::with_capacity(STREAM_STRING_WINDOW_BYTES + 256);
        stream_scrub_json_value(
            line,
            &mut pos,
            "",
            false,
            0,
            known,
            None,
            hook,
            &mut scratch,
            out,
        )
    } else if line.len() <= STREAM_SMALL_STRING_BYTES {
        let mut dummy = Known::default();
        let found = find(line, &mut dummy);
        match apply(line, &found, known) {
            Some(scrubbed) => write_json_quoted(&scrubbed, out),
            None => write_json_quoted(line, out),
        }
    } else {
        let mut buf = Vec::new();
        scrub_large_plain_text_into(line, known, &mut buf)?;
        let text = String::from_utf8(buf).map_err(|e| CoreError::Internal(e.into()))?;
        write_json_quoted(&text, out)
    }
}
