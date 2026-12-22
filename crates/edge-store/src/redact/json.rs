//! Unified JSON traversal, nested-JSON leaf discovery, and zero-DOM streaming scanner (`RFC-007`).

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::sync::{Arc, LazyLock};

use serde_json::{Map, Value};

pub use super::guards::{field_reference, secret_field};

use super::guards::{contextual_identifier, data_url, secret_name};
use super::rules::{
    Known, RuleSet, apply, discover_text_windowed, find, is_marker,
};
use super::window::{
    DecodedSource, JsonInnerSource, PlainSource, Sink, VerifyBudget, discover_stream,
    scrub_stream, write_json_escaped,
};
use super::{STREAM_SMALL_STRING_BYTES, STREAM_STRING_WINDOW_BYTES};
use crate::{StoreError, StoreResult};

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
pub fn json_end(s: &str, start: usize) -> usize {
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

pub fn json_blanks(s: &str, at: &mut usize) {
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

pub(super) fn has_lone_surrogate(raw_inner: &[u8]) -> bool {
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
pub fn decode_json_string_chunk(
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
pub fn json_string_decoded_len(raw_inner: &[u8]) -> usize {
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

/// Maximum decoded byte total across all keys of a single JSON object eligible for collision-free
/// key renaming (`plan_object_key_renames`). Objects exceeding this cap fail closed with
/// `ScopeLimitExceeded` before byte 0 is emitted.
pub const MAX_KEY_RENAME_BYTES: usize = 2 * 1024 * 1024;

const MAX_STACK: usize = 1024;
const MAX_IMAGE_OBJS: usize = 65_536;
const MAX_COLLISION_OBJS: usize = 65_536;
const SMALL_KEY_LIMIT: usize = 4096;
pub(super) const SMALL_NEEDLE_LIMIT: usize = STREAM_STRING_WINDOW_BYTES / 2;

static STANDARD_RULES: LazyLock<RuleSet> = LazyLock::new(RuleSet::standard);

/// Returns `true` when `key`/`val` would be redacted as a secret-named JSON field value,
/// matching the Pass-2 secret-field predicate (secret field name, excluding non-redacting references).
pub fn is_secret_field_value(key: &str, val: &str) -> bool {
    is_secret_field_value_with(&STANDARD_RULES, key, val)
}

/// Like [`is_secret_field_value`], using a caller-supplied [`RuleSet`].
pub fn is_secret_field_value_with(rules: &'static RuleSet, key: &str, val: &str) -> bool {
    if !secret_field(key, val) {
        return false;
    }
    if !field_reference(val) {
        return true;
    }
    let mut scratch = Known::new(rules);
    find(val, &mut scratch).redacts()
}

#[inline]
pub(super) fn write_bytes(out: &mut impl Write, bytes: &[u8]) -> StoreResult<()> {
    out.write_all(bytes)
        .map_err(|e| StoreError::Io(e.into()))
}

/// Writes `s` as a quoted, RFC 8259 JSON-escaped string (`"..."`) into `out`.
pub fn write_json_quoted(s: &str, out: &mut impl Write) -> StoreResult<()> {
    write_bytes(out, b"\"")?;
    write_json_escaped(s, out)?;
    write_bytes(out, b"\"")
}

/// Exact serialized JSON byte length of `s` as a quoted string (`"..."`), matching
/// [`write_json_quoted`] and `serde_json::to_string(s).len()`.
pub fn escaped_json_len(s: &str) -> usize {
    let mut len = 2usize;
    for &b in s.as_bytes() {
        len += match b {
            b'"' | b'\\' | 0x08 | 0x0C | b'\n' | b'\r' | b'\t' => 2,
            0x00..=0x1F => 6,
            _ => 1,
        };
    }
    len
}

// ---- Pure, zero-Write JsonStreamHook trait ------------------------------------------------------------------

/// Action returned by [`JsonStreamHook::on_field`] for each JSON object field.
pub enum FieldAction<S> {
    /// Drop this field (do not emit key/value; driver skips value via [`skip_json_value`] and
    /// still advances `key_idx` for `renamed_keys`).
    OmitField,
    /// Replace field value with a small literal JSON token, skipping the original value.
    ReplaceLiteral(Cow<'static, [u8]>),
    /// Continue driver discovery & scrubbing of the field value with optional zero-copy raw JSON
    /// string slice `(raw_start, raw_end, replacement)` into `s` (e.g. a section string's `"..."`
    /// token `(svs, sve)`), `content_mode` (`true` = full `secret_field`/`contextual_identifier`/
    /// key-rename rules; `false` = `strings`-only mode), and child state.
    Recurse {
        replace_sub: Option<(usize, usize, &'static str)>,
        content_mode: bool,
        child_state: S,
    },
}

/// Action returned by [`JsonStreamHook::on_array_element`] for each JSON array element.
pub enum ArrayElementAction<S> {
    Skip,
    Recurse(S),
}

/// Pure, zero-`Write`, pull-compatible state-machine hook wired into BOTH Pass 1
/// (`stream_discover_json_line_with_hook`) and Pass 2 (`stream_scrub_json_line_with_hook`).
pub trait JsonStreamHook {
    type ObjState: Default;

    /// Content mode for non-object JSON roots (bare arrays/strings) and root objects:
    /// default `true` (full session-content rules); `false` for `strings`-only mode.
    fn root_content_mode(&self) -> bool {
        true
    }

    /// Initial state for a root JSON object starting at `obj_start` (`'{'`).
    fn root_state(&self, s: &str, obj_start: usize) -> Self::ObjState;

    /// Optional small literal JSON prefix emitted immediately after `{` (when `Some` and
    /// non-empty, the driver sets `first_field = false`).
    fn on_object_start(&self, _state: &Self::ObjState) -> Option<Cow<'static, [u8]>> {
        None
    }

    /// Called on each element of a JSON array (`b'['`), driving element transitions via the
    /// driver's explicit heap stack.
    fn on_array_element(
        &self,
        state: &Self::ObjState,
        s: &str,
        elem_start: usize,
    ) -> ArrayElementAction<Self::ObjState>;

    /// Called on each object field (value starts at `val_start`); pure state transition.
    fn on_field(
        &self,
        state: &mut Self::ObjState,
        key: &str,
        s: &str,
        val_start: usize,
    ) -> FieldAction<Self::ObjState>;

    /// Optional small literal JSON tail fields appended before `}`.
    fn on_object_end(
        &self,
        state: &Self::ObjState,
        first_field: bool,
    ) -> Option<Cow<'static, [u8]>>;

    /// Optional conservative replacement JSON literal emitted when the input line cannot be
    /// safely parsed as valid JSON (malformed JSON or nesting exceeding `MAX_STACK`).
    ///
    /// Defaults to `None` (domain-blind plain-text quoted-string fallback). Hooks enforcing
    /// mandatory omission (such as Pika's memory omission) override this to fail closed with a
    /// conservative omitted stub so malformed lines can never bypass omission.
    fn on_invalid_json(&self, _line: &str) -> Option<Cow<'static, [u8]>> {
        None
    }

    /// Optional conservative replacement JSON literal emitted when the input line is valid JSON
    /// whose root token is not a JSON object (`{...}`), e.g., a bare string or array.
    ///
    /// Defaults to `None` (normal domain-blind traversal).
    fn on_non_object_root(&self, _line: &str) -> Option<Cow<'static, [u8]>> {
        None
    }
}

/// Identity hook: visits every field and array element in `content_mode = true` with no omissions.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopHook;

impl JsonStreamHook for NoopHook {
    type ObjState = ();

    fn root_state(&self, _s: &str, _obj_start: usize) -> Self::ObjState {}

    fn on_array_element(
        &self,
        _state: &Self::ObjState,
        _s: &str,
        _elem_start: usize,
    ) -> ArrayElementAction<Self::ObjState> {
        ArrayElementAction::Recurse(())
    }

    fn on_field(
        &self,
        _state: &mut Self::ObjState,
        _key: &str,
        _s: &str,
        _val_start: usize,
    ) -> FieldAction<Self::ObjState> {
        FieldAction::Recurse {
            replace_sub: None,
            content_mode: true,
            child_state: (),
        }
    }

    fn on_object_end(
        &self,
        _state: &Self::ObjState,
        _first_field: bool,
    ) -> Option<Cow<'static, [u8]>> {
        None
    }
}

// ---- Zero-DOM Linear JSON Validator + Single-Pass Image Object Collector ------------------------------------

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

#[derive(Clone, Copy, PartialEq, Eq)]
enum ImgKey {
    None,
    Type,
    Mime,
}

#[derive(Clone, Copy)]
enum ValFrame {
    Array,
    Object {
        obj_start: usize,
        is_image: bool,
        pending_img_key: ImgKey,
    },
}

fn classify_img_key(s: &str, k_start: usize, k_end: usize) -> ImgKey {
    let raw = &s.as_bytes()[k_start + 1..k_end - 1];
    if !raw.contains(&b'\\') {
        return match raw {
            b"type" => ImgKey::Type,
            b"mimeType" | b"mime_type" | b"media_type" => ImgKey::Mime,
            _ => ImgKey::None,
        };
    }
    if raw.len() > 60 {
        return ImgKey::None;
    }
    match decode_small_json_string(s, k_start, k_end, 16).as_deref() {
        Some("type") => ImgKey::Type,
        Some("mimeType" | "mime_type" | "media_type") => ImgKey::Mime,
        _ => ImgKey::None,
    }
}

fn matches_img_value(s: &str, v_start: usize, v_end: usize, kind: ImgKey) -> bool {
    let raw = &s.as_bytes()[v_start + 1..v_end - 1];
    match kind {
        ImgKey::None => false,
        ImgKey::Type => {
            if !raw.contains(&b'\\') {
                raw == b"image"
            } else {
                decode_small_json_string(s, v_start, v_end, 32).as_deref() == Some("image")
            }
        }
        ImgKey::Mime => {
            if raw.len() >= 6 && !raw[..6].contains(&b'\\') {
                raw.starts_with(b"image/")
            } else {
                let mut tmp = String::new();
                let mut p = 0usize;
                decode_json_string_chunk(raw, &mut p, &mut tmp, 6);
                tmp.starts_with("image/")
            }
        }
    }
}

/// Validates that `s` is a single well-formed JSON value (allowing lone surrogate `\uXXXX`
/// escapes to match `parse_json_lenient`) in `O(depth)` stack RAM up to `MAX_STACK = 1024`,
/// and in the same single `O(N)` pass collects sorted, deduplicated `obj_start` offsets of image
/// objects (`"type":"image"` or `"mimeType"|"mime_type"|"media_type":"image/..."`), capped at
/// `MAX_IMAGE_OBJS` (`65_536`).
pub(super) fn validate_and_collect_image_objs(s: &str) -> Option<Vec<usize>> {
    let b = s.as_bytes();
    let mut pos = 0usize;
    let mut stack: Vec<ValFrame> = Vec::new();
    let mut image_objs: Vec<usize> = Vec::new();
    let mut expect_value = true;

    loop {
        while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
            pos += 1;
        }
        if expect_value {
            let parent_img_key = match stack.last_mut() {
                Some(ValFrame::Object { pending_img_key, .. }) => {
                    std::mem::replace(pending_img_key, ImgKey::None)
                }
                _ => ImgKey::None,
            };
            let &ch = b.get(pos)?;
            match ch {
                b'{' => {
                    if stack.len() >= MAX_STACK {
                        return None;
                    }
                    let obj_start = pos;
                    pos += 1;
                    while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                        pos += 1;
                    }
                    if b.get(pos) == Some(&b'}') {
                        pos += 1;
                        expect_value = false;
                    } else {
                        let k_start = pos;
                        if !validate_json_string(b, &mut pos) {
                            return None;
                        }
                        let k_end = pos;
                        let pending_img_key = classify_img_key(s, k_start, k_end);
                        while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                            pos += 1;
                        }
                        if b.get(pos) != Some(&b':') {
                            return None;
                        }
                        pos += 1;
                        stack.push(ValFrame::Object {
                            obj_start,
                            is_image: false,
                            pending_img_key,
                        });
                    }
                }
                b'[' => {
                    if stack.len() >= MAX_STACK {
                        return None;
                    }
                    pos += 1;
                    while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                        pos += 1;
                    }
                    if b.get(pos) == Some(&b']') {
                        pos += 1;
                        expect_value = false;
                    } else {
                        stack.push(ValFrame::Array);
                    }
                }
                b'"' => {
                    let v_start = pos;
                    if !validate_json_string(b, &mut pos) {
                        return None;
                    }
                    let v_end = pos;
                    if parent_img_key != ImgKey::None
                        && let Some(ValFrame::Object { is_image, .. }) = stack.last_mut()
                        && !*is_image
                        && matches_img_value(s, v_start, v_end, parent_img_key)
                    {
                        *is_image = true;
                    }
                    expect_value = false;
                }
                b't' => {
                    if !b[pos..].starts_with(b"true") {
                        return None;
                    }
                    pos += 4;
                    expect_value = false;
                }
                b'f' => {
                    if !b[pos..].starts_with(b"false") {
                        return None;
                    }
                    pos += 5;
                    expect_value = false;
                }
                b'n' => {
                    if !b[pos..].starts_with(b"null") {
                        return None;
                    }
                    pos += 4;
                    expect_value = false;
                }
                b'-' | b'0'..=b'9' => {
                    if !validate_json_number(b, &mut pos) {
                        return None;
                    }
                    expect_value = false;
                }
                _ => return None,
            }
        } else {
            let Some(&container) = stack.last() else {
                if pos != b.len() {
                    return None;
                }
                image_objs.sort_unstable();
                image_objs.dedup();
                return Some(image_objs);
            };
            match (container, b.get(pos)) {
                (ValFrame::Object { obj_start, is_image, .. }, Some(&b'}')) => {
                    stack.pop();
                    pos += 1;
                    if is_image && image_objs.len() < MAX_IMAGE_OBJS {
                        image_objs.push(obj_start);
                    }
                }
                (ValFrame::Array, Some(&b']')) => {
                    stack.pop();
                    pos += 1;
                }
                (ValFrame::Object { .. }, Some(&b',')) => {
                    pos += 1;
                    while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                        pos += 1;
                    }
                    let k_start = pos;
                    if !validate_json_string(b, &mut pos) {
                        return None;
                    }
                    let k_end = pos;
                    if let Some(ValFrame::Object { pending_img_key, .. }) = stack.last_mut() {
                        *pending_img_key = classify_img_key(s, k_start, k_end);
                    }
                    while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                        pos += 1;
                    }
                    if b.get(pos) != Some(&b':') {
                        return None;
                    }
                    pos += 1;
                    expect_value = true;
                }
                (ValFrame::Array, Some(&b',')) => {
                    pos += 1;
                    expect_value = true;
                }
                _ => return None,
            }
        }
    }
}

// ---- Generic JSON Slice Helpers -----------------------------------------------------------------------------

/// Walks top-level `(key_decoded, val_start, val_end)` of the JSON object starting at `obj_start`
/// (`'{'`) in `O(1)` RAM per value (`json_end` skips nested containers/strings).
pub fn for_each_obj_field(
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

/// Decodes a small quoted JSON string `s[start..end]` if its decoded length fits in `max_bytes`.
pub fn decode_small_json_string(
    s: &str,
    start: usize,
    end: usize,
    max_bytes: usize,
) -> Option<String> {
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

/// Advances `pos` past one complete JSON value starting at/after `pos`.
pub fn skip_json_value(s: &str, pos: &mut usize) {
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

pub(super) fn decode_key_prefix<'a>(
    s: &'a str,
    span: Option<(usize, usize)>,
    buf: &'a mut String,
) -> (&'a str, bool) {
    let Some((k_start, k_end)) = span else {
        return ("", false);
    };
    let k_raw = &s.as_bytes()[k_start + 1..k_end.saturating_sub(1)];
    if !k_raw.contains(&b'\\') {
        if k_raw.len() <= SMALL_KEY_LIMIT {
            return (&s[k_start + 1..k_end.saturating_sub(1)], false);
        }
        let mut end = k_start + 1 + SMALL_KEY_LIMIT;
        while end > k_start + 1 && !s.is_char_boundary(end) {
            end -= 1;
        }
        return (&s[k_start + 1..end], true);
    }
    buf.clear();
    let mut kp = 0usize;
    decode_json_string_chunk(k_raw, &mut kp, buf, SMALL_KEY_LIMIT);
    (buf.as_str(), kp < k_raw.len())
}

// ---- Two-Stage O(1)-RAM Streaming `replace_sub` Sources -----------------------------------------------------

/// Pushes as much of `src` into `out` as fits within `remain` bytes (aligned to a UTF-8 char
/// boundary, pushing at least one char when `out` is still empty for the current `fill`), and
/// appends any overflow into `overflow`.
pub(super) fn push_capped_utf8(src: &str, out: &mut String, remain: usize, overflow: &mut String) {
    if src.is_empty() {
        return;
    }
    if src.len() <= remain {
        out.push_str(src);
        return;
    }
    let mut cut = remain;
    while cut > 0 && !src.is_char_boundary(cut) {
        cut -= 1;
    }
    if cut > 0 {
        out.push_str(&src[..cut]);
    }
    overflow.push_str(&src[cut..]);
}

/// Stage-1 `DecodedSource` replacing `needle` (`0 < needle.len() <= 32 KiB`) with `repl` across
/// a JSON-escaped string `raw_inner` in `O(1)` RAM (`<= 64 KiB` input window, UTF-8 char-boundary
/// safe, strictly `>= ~32 KiB` forward progress per refill, zero double-replacement, bounded output).
#[derive(Clone)]
struct SmallReplaceSource<'s> {
    raw_inner: &'s [u8],
    raw_pos: usize,
    needle: Arc<str>,
    repl: &'static str,
    in_buf: String,
    pending_out: String,
    pending_pos: usize,
}

impl<'s> SmallReplaceSource<'s> {
    fn new(raw_inner: &'s [u8], needle: String, repl: &'static str) -> Self {
        debug_assert!(!needle.is_empty() && needle.len() <= SMALL_NEEDLE_LIMIT);
        Self {
            raw_inner,
            raw_pos: 0,
            needle: Arc::from(needle),
            repl,
            in_buf: String::with_capacity(STREAM_STRING_WINDOW_BYTES + 256),
            pending_out: String::new(),
            pending_pos: 0,
        }
    }

    fn drain_pending(&mut self, out: &mut String, start_len: usize, max: usize) {
        if self.pending_pos >= self.pending_out.len() {
            return;
        }
        let avail = max.saturating_sub(out.len().saturating_sub(start_len));
        if avail == 0 && out.len() > start_len {
            return;
        }
        let rest = &self.pending_out[self.pending_pos..];
        let mut take = avail.min(rest.len());
        while take > 0 && !rest.is_char_boundary(take) {
            take -= 1;
        }
        if take == 0
            && out.len() == start_len
            && let Some(ch) = rest.chars().next()
        {
            take = ch.len_utf8();
        }
        if take > 0 {
            out.push_str(&rest[..take]);
            self.pending_pos += take;
            if self.pending_pos >= self.pending_out.len() {
                self.pending_out.clear();
                self.pending_pos = 0;
            }
        }
    }
}

impl DecodedSource for SmallReplaceSource<'_> {
    fn fill(&mut self, out: &mut String, max: usize) -> StoreResult<bool> {
        let start_len = out.len();
        self.drain_pending(out, start_len, max);
        while out.len().saturating_sub(start_len) < max {
            if self.pending_pos < self.pending_out.len() {
                self.drain_pending(out, start_len, max);
                if out.len().saturating_sub(start_len) >= max {
                    break;
                }
            }
            if self.raw_pos < self.raw_inner.len() && self.in_buf.len() < STREAM_STRING_WINDOW_BYTES
            {
                decode_json_string_chunk(
                    self.raw_inner,
                    &mut self.raw_pos,
                    &mut self.in_buf,
                    STREAM_STRING_WINDOW_BYTES,
                );
            }
            let at_eof = self.raw_pos >= self.raw_inner.len();
            if self.in_buf.is_empty() {
                break;
            }
            let limit = if at_eof {
                self.in_buf.len()
            } else {
                let mut split = self.in_buf.len().saturating_sub(self.needle.len() - 1);
                while split > 0 && !self.in_buf.is_char_boundary(split) {
                    split -= 1;
                }
                split
            };

            let mut cursor = 0usize;
            while out.len().saturating_sub(start_len) < max {
                if !at_eof && cursor >= limit {
                    break;
                }
                if cursor >= self.in_buf.len() {
                    break;
                }
                match self.in_buf[cursor..].find(&*self.needle) {
                    Some(rel) => {
                        let m = cursor + rel;
                        if m < limit || at_eof {
                            let rem = max.saturating_sub(out.len().saturating_sub(start_len));
                            push_capped_utf8(
                                &self.in_buf[cursor..m],
                                out,
                                rem,
                                &mut self.pending_out,
                            );
                            let rem = max.saturating_sub(out.len().saturating_sub(start_len));
                            push_capped_utf8(self.repl, out, rem, &mut self.pending_out);
                            cursor = m + self.needle.len();
                        } else {
                            let rem = max.saturating_sub(out.len().saturating_sub(start_len));
                            push_capped_utf8(
                                &self.in_buf[cursor..limit],
                                out,
                                rem,
                                &mut self.pending_out,
                            );
                            cursor = limit;
                            break;
                        }
                    }
                    None => {
                        let rem = max.saturating_sub(out.len().saturating_sub(start_len));
                        push_capped_utf8(
                            &self.in_buf[cursor..limit],
                            out,
                            rem,
                            &mut self.pending_out,
                        );
                        cursor = limit;
                        break;
                    }
                }
            }
            if cursor > 0 {
                self.in_buf.drain(..cursor);
            } else if at_eof {
                break;
            }
        }
        Ok(out.len() > start_len)
    }
}

// 128-bit double polynomial rolling hash (two 61-bit primes) for `decoded_needle_len > 32 KiB`.
pub(super) const ROLL_MOD1: u64 = 2_305_843_009_213_693_951; // 2^61 - 1 (prime)
pub(super) const ROLL_MOD2: u64 = 2_305_843_009_213_693_921; // 2^61 - 31 (prime)
pub(super) const ROLL_BASE1: u64 = 1_315_423_911;
pub(super) const ROLL_BASE2: u64 = 2_654_435_761;
pub(super) const ROLL_CURSOR_CHUNK: usize = 4096;

#[inline]
pub(super) fn roll_pow_mod(mut base: u64, mut exp: usize, modu: u64) -> u64 {
    let mut acc = 1u128;
    let m = u128::from(modu);
    let mut b = u128::from(base) % m;
    while exp > 0 {
        if (exp & 1) == 1 {
            acc = (acc * b) % m;
        }
        b = (b * b) % m;
        exp >>= 1;
    }
    base = acc as u64;
    base
}

#[inline(always)]
pub(super) fn roll_step(h: u64, out_b: u8, in_b: u8, pow_l_minus_1: u64, base: u64, modu: u64) -> u64 {
    let m = u128::from(modu);
    let rem = ((u128::from(out_b) + 1) * u128::from(pow_l_minus_1)) % m;
    let cur = u128::from(h);
    let sub = if cur >= rem { cur - rem } else { cur + m - rem };
    ((sub * u128::from(base) + (u128::from(in_b) + 1)) % m) as u64
}

#[inline(always)]
pub(super) fn utf8_char_width(lead: u8) -> u8 {
    if lead < 0x80 {
        1
    } else if lead < 0xE0 {
        2
    } else if lead < 0xF0 {
        3
    } else {
        4
    }
}

/// `4 KiB` streaming JSON-unescape byte cursor, `O(1)` RAM and cheap to `Clone`.
#[derive(Clone)]
struct JsonDecodedByteCursor<'s> {
    raw_inner: &'s [u8],
    raw_pos: usize,
    buf: String,
    buf_pos: usize,
}

impl<'s> JsonDecodedByteCursor<'s> {
    fn new(raw_inner: &'s [u8]) -> Self {
        Self {
            raw_inner,
            raw_pos: 0,
            buf: String::new(),
            buf_pos: 0,
        }
    }

    #[inline(always)]
    fn next_byte(&mut self) -> Option<u8> {
        if self.buf_pos >= self.buf.len() {
            if self.raw_pos >= self.raw_inner.len() {
                return None;
            }
            self.buf.clear();
            self.buf_pos = 0;
            decode_json_string_chunk(
                self.raw_inner,
                &mut self.raw_pos,
                &mut self.buf,
                ROLL_CURSOR_CHUNK,
            );
            if self.buf.is_empty() {
                return None;
            }
        }
        let b = self.buf.as_bytes()[self.buf_pos];
        self.buf_pos += 1;
        Some(b)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum RollingMode {
    InitWindow,
    Ready,
    DrainTail,
    Done,
}

/// Stage-1 `DecodedSource` replacing a large `needle` (`decoded_needle_len > 32 KiB`) with `repl`
/// in `O(1)` RAM (`<= 80 KiB`) via two `4 KiB` streaming JSON-unescape cursors (`lead`/`lag`) and
/// a 128-bit double polynomial rolling hash with exact verification capped by the shared per-line
/// [`VerifyBudget`].
#[derive(Clone)]
struct RollingReplaceSource<'s, 'b> {
    needle_raw: &'s [u8],
    needle_len: usize,
    needle_h1: u64,
    needle_h2: u64,
    pow1: u64,
    pow2: u64,
    repl: &'static str,
    budget: &'b VerifyBudget,
    lead: JsonDecodedByteCursor<'s>,
    lag: JsonDecodedByteCursor<'s>,
    w1: u64,
    w2: u64,
    mode: RollingMode,
    utf8_partial: [u8; 4],
    utf8_len: u8,
    pending_repl_pos: Option<usize>,
}

impl<'s, 'b> RollingReplaceSource<'s, 'b> {
    fn new(
        raw_inner: &'s [u8],
        needle_raw: &'s [u8],
        repl: &'static str,
        budget: &'b VerifyBudget,
    ) -> Self {
        let mut nc = JsonDecodedByteCursor::new(needle_raw);
        let (mut h1, mut h2, mut len) = (0u64, 0u64, 0usize);
        let m1 = u128::from(ROLL_MOD1);
        let m2 = u128::from(ROLL_MOD2);
        while let Some(b) = nc.next_byte() {
            h1 = ((u128::from(h1) * u128::from(ROLL_BASE1) + (u128::from(b) + 1)) % m1) as u64;
            h2 = ((u128::from(h2) * u128::from(ROLL_BASE2) + (u128::from(b) + 1)) % m2) as u64;
            len += 1;
        }
        debug_assert!(len > SMALL_NEEDLE_LIMIT);
        let pow1 = roll_pow_mod(ROLL_BASE1, len - 1, ROLL_MOD1);
        let pow2 = roll_pow_mod(ROLL_BASE2, len - 1, ROLL_MOD2);
        let lag = JsonDecodedByteCursor::new(raw_inner);
        let lead = lag.clone();
        Self {
            needle_raw,
            needle_len: len,
            needle_h1: h1,
            needle_h2: h2,
            pow1,
            pow2,
            repl,
            budget,
            lead,
            lag,
            w1: 0,
            w2: 0,
            mode: RollingMode::InitWindow,
            utf8_partial: [0; 4],
            utf8_len: 0,
            pending_repl_pos: None,
        }
    }

    #[inline(always)]
    fn push_lag_byte(&mut self, b: u8, out: &mut String) {
        if self.utf8_len == 0 && b < 0x80 {
            out.push(b as char);
            return;
        }
        let idx = usize::from(self.utf8_len);
        self.utf8_partial[idx] = b;
        self.utf8_len += 1;
        let need = utf8_char_width(self.utf8_partial[0]);
        if self.utf8_len >= need {
            let slice = &self.utf8_partial[..usize::from(self.utf8_len)];
            match std::str::from_utf8(slice) {
                Ok(s) => out.push_str(s),
                Err(_) => out.push('\u{FFFD}'),
            }
            self.utf8_len = 0;
        }
    }

    fn verify_match(&self) -> StoreResult<bool> {
        let mut hay = self.lag.clone();
        let mut ndl = JsonDecodedByteCursor::new(self.needle_raw);
        let mut remaining = self.needle_len;
        while remaining > 0 {
            let chunk = remaining.min(64);
            self.budget.spend(chunk)?;
            for _ in 0..chunk {
                if hay.next_byte() != ndl.next_byte() {
                    return Ok(false);
                }
            }
            remaining -= chunk;
        }
        Ok(true)
    }

    fn emit_repl(&mut self, out: &mut String, start_len: usize, max: usize) {
        let rpos = self.pending_repl_pos.unwrap_or(0);
        if rpos >= self.repl.len() {
            self.pending_repl_pos = None;
            return;
        }
        let rest = &self.repl[rpos..];
        let avail = max.saturating_sub(out.len().saturating_sub(start_len));
        if rest.len() <= avail {
            out.push_str(rest);
            self.pending_repl_pos = None;
            return;
        }
        let mut take = avail;
        while take > 0 && !rest.is_char_boundary(take) {
            take -= 1;
        }
        if take == 0
            && out.len() == start_len
            && let Some(ch) = rest.chars().next()
        {
            take = ch.len_utf8();
        }
        out.push_str(&rest[..take]);
        let next = rpos + take;
        self.pending_repl_pos = (next < self.repl.len()).then_some(next);
    }
}

impl DecodedSource for RollingReplaceSource<'_, '_> {
    fn fill(&mut self, out: &mut String, max: usize) -> StoreResult<bool> {
        let start_len = out.len();
        if self.pending_repl_pos.is_some() {
            self.emit_repl(out, start_len, max);
            if self.pending_repl_pos.is_some() || out.len().saturating_sub(start_len) >= max {
                return Ok(out.len() > start_len);
            }
        }

        while out.len().saturating_sub(start_len) < max || self.utf8_len > 0 {
            match self.mode {
                RollingMode::Done => break,
                RollingMode::DrainTail => {
                    // Drain `lag` incrementally up to `max`, never buffering an entire multi-MiB tail.
                    while out.len().saturating_sub(start_len) < max || self.utf8_len > 0 {
                        if self.utf8_len == 0 && self.lag.buf_pos < self.lag.buf.len() {
                            let rest = &self.lag.buf[self.lag.buf_pos..];
                            let avail = max.saturating_sub(out.len().saturating_sub(start_len));
                            if avail == 0 {
                                break;
                            }
                            let mut take = avail.min(rest.len());
                            while take > 0 && !rest.is_char_boundary(take) {
                                take -= 1;
                            }
                            if take == 0
                                && let Some(ch) = rest.chars().next()
                            {
                                take = ch.len_utf8();
                            }
                            out.push_str(&rest[..take]);
                            self.lag.buf_pos += take;
                            continue;
                        }
                        match self.lag.next_byte() {
                            Some(b) => self.push_lag_byte(b, out),
                            None => {
                                self.mode = RollingMode::Done;
                                break;
                            }
                        }
                    }
                    break;
                }
                RollingMode::InitWindow => {
                    self.lead = self.lag.clone();
                    let (mut h1, mut h2) = (0u64, 0u64);
                    let m1 = u128::from(ROLL_MOD1);
                    let m2 = u128::from(ROLL_MOD2);
                    let mut filled = 0usize;
                    while filled < self.needle_len {
                        match self.lead.next_byte() {
                            Some(b) => {
                                h1 = ((u128::from(h1) * u128::from(ROLL_BASE1)
                                    + (u128::from(b) + 1))
                                    % m1) as u64;
                                h2 = ((u128::from(h2) * u128::from(ROLL_BASE2)
                                    + (u128::from(b) + 1))
                                    % m2) as u64;
                                filled += 1;
                            }
                            None => {
                                self.mode = RollingMode::DrainTail;
                                break;
                            }
                        }
                    }
                    if self.mode == RollingMode::InitWindow {
                        self.w1 = h1;
                        self.w2 = h2;
                        self.mode = RollingMode::Ready;
                    }
                }
                RollingMode::Ready => {
                    if self.w1 == self.needle_h1 && self.w2 == self.needle_h2 && self.verify_match()?
                    {
                        debug_assert_eq!(self.utf8_len, 0);
                        self.lag = self.lead.clone();
                        self.mode = RollingMode::InitWindow;
                        self.pending_repl_pos = Some(0);
                        self.emit_repl(out, start_len, max);
                        if self.pending_repl_pos.is_some() {
                            break;
                        }
                        continue;
                    }
                    let Some(out_b) = self.lag.next_byte() else {
                        self.mode = RollingMode::Done;
                        break;
                    };
                    self.push_lag_byte(out_b, out);
                    match self.lead.next_byte() {
                        Some(in_b) => {
                            self.w1 = roll_step(
                                self.w1,
                                out_b,
                                in_b,
                                self.pow1,
                                ROLL_BASE1,
                                ROLL_MOD1,
                            );
                            self.w2 = roll_step(
                                self.w2,
                                out_b,
                                in_b,
                                self.pow2,
                                ROLL_BASE2,
                                ROLL_MOD2,
                            );
                        }
                        None => {
                            self.mode = RollingMode::DrainTail;
                        }
                    }
                }
            }
        }
        Ok(out.len() > start_len)
    }
}

// ---- Unified Iterative Pass-1 Discovery (MAX_STACK = 1024, JsonStreamHook) ----------------------------------

struct PendingDiscoverValue<S> {
    key_span: Option<(usize, usize)>,
    is_image: bool,
    content_mode: bool,
    state: S,
}

enum DiscoverFrame<S> {
    Object {
        state: S,
        is_image: bool,
        content_mode: bool,
    },
    Array {
        state: S,
        key_span: Option<(usize, usize)>,
        is_image: bool,
        content_mode: bool,
    },
}

fn discover_object_key(s: &str, k_start: usize, k_end: usize, known: &mut Known, key_buf: &mut String) -> StoreResult<()> {
    let k_raw = &s.as_bytes()[k_start + 1..k_end.saturating_sub(1)];
    if !k_raw.contains(&b'\\') && k_raw.len() <= SMALL_KEY_LIMIT {
        let _ = find(&s[k_start + 1..k_end.saturating_sub(1)], known);
        return known.check_limit();
    }
    key_buf.clear();
    let mut kp = 0usize;
    decode_json_string_chunk(k_raw, &mut kp, key_buf, SMALL_KEY_LIMIT);
    if kp >= k_raw.len() {
        let _ = find(key_buf, known);
        known.check_limit()
    } else {
        discover_stream(JsonInnerSource::new(k_raw), known)
    }
}

pub(super) fn stream_discover_json_line_with_hook<H: JsonStreamHook>(
    line: &str,
    hook: &H,
    known: &mut Known,
) -> StoreResult<()> {
    let Some(image_objs) = validate_and_collect_image_objs(line) else {
        return discover_text_windowed(line, known);
    };

    let bytes = line.as_bytes();
    let mut pos = 0usize;
    json_blanks(line, &mut pos);
    let root_cm = hook.root_content_mode();
    let root_state = if bytes.get(pos) == Some(&b'{') {
        hook.root_state(line, pos)
    } else {
        H::ObjState::default()
    };

    let mut stack: Vec<DiscoverFrame<H::ObjState>> = Vec::new();
    let mut scratch = String::with_capacity(STREAM_STRING_WINDOW_BYTES + 256);
    let mut key_buf = String::new();
    let mut cur_val: Option<PendingDiscoverValue<H::ObjState>> = Some(PendingDiscoverValue {
        key_span: None,
        is_image: false,
        content_mode: root_cm,
        state: root_state,
    });

    loop {
        if let Some(PendingDiscoverValue {
            key_span,
            is_image,
            content_mode,
            state,
        }) = cur_val.take()
        {
            json_blanks(line, &mut pos);
            let Some(&first) = bytes.get(pos) else {
                break;
            };
            match first {
                b'"' => {
                    let start = pos;
                    let end = json_end(line, start);
                    pos = end;
                    let (key_str, key_truncated) = decode_key_prefix(line, key_span, &mut key_buf);
                    if is_image && !key_truncated && key_str == "data" {
                        continue;
                    }
                    let raw_inner = &bytes[start + 1..end.saturating_sub(1)];
                    if raw_inner.starts_with(b"data:image/")
                        && data_url(&line[start + 1..end.saturating_sub(1)])
                    {
                        continue;
                    }
                    if raw_inner.len() <= STREAM_SMALL_STRING_BYTES {
                        scratch.clear();
                        let mut p = 0usize;
                        decode_json_string_chunk(raw_inner, &mut p, &mut scratch, usize::MAX);
                        if data_url(&scratch)
                            || is_marker(&scratch)
                            || (content_mode && !key_truncated && contextual_identifier(key_str, &scratch))
                        {
                            continue;
                        }
                        if content_mode && !key_truncated && secret_field(key_str, &scratch) {
                            let found = find(&scratch, known);
                            if !(field_reference(&scratch) && !found.redacts()) {
                                known.learn_field(key_str, &scratch);
                            }
                        } else {
                            let _ = find(&scratch, known);
                        }
                        known.check_limit()?;
                    } else {
                        discover_stream(JsonInnerSource::new(raw_inner), known)?;
                    }
                }
                b'{' => {
                    let obj_start = pos;
                    let is_img = image_objs.binary_search(&obj_start).is_ok();
                    pos += 1;
                    stack.push(DiscoverFrame::Object {
                        state,
                        is_image: is_img,
                        content_mode,
                    });
                }
                b'[' => {
                    pos += 1;
                    stack.push(DiscoverFrame::Array {
                        state,
                        key_span,
                        is_image,
                        content_mode,
                    });
                }
                _ => {
                    while bytes.get(pos).is_some_and(|c| !b",]} \t\r\n".contains(c)) {
                        pos += 1;
                    }
                }
            }
            continue;
        }

        match stack.last_mut() {
            None => break,
            Some(DiscoverFrame::Object {
                state,
                is_image,
                content_mode,
            }) => {
                json_blanks(line, &mut pos);
                match bytes.get(pos) {
                    Some(&b'}') => {
                        pos += 1;
                        stack.pop();
                    }
                    Some(&b',') => {
                        pos += 1;
                    }
                    Some(&b'"') => {
                        let k_start = pos;
                        let k_end = json_end(line, k_start);
                        pos = k_end;
                        json_blanks(line, &mut pos);
                        if bytes.get(pos) == Some(&b':') {
                            pos += 1;
                        } else {
                            stack.pop();
                            continue;
                        }
                        json_blanks(line, &mut pos);
                        let val_start = pos;
                        let (key_str, _) = decode_key_prefix(line, Some((k_start, k_end)), &mut key_buf);
                        let action = hook.on_field(state, key_str, line, val_start);
                        let obj_cm = *content_mode;
                        let obj_img = *is_image;
                        match action {
                            FieldAction::OmitField => {
                                skip_json_value(line, &mut pos);
                            }
                            FieldAction::ReplaceLiteral(_) => {
                                if obj_cm {
                                    discover_object_key(line, k_start, k_end, known, &mut key_buf)?;
                                }
                                skip_json_value(line, &mut pos);
                            }
                            FieldAction::Recurse {
                                replace_sub: _,
                                content_mode: child_cm,
                                child_state,
                            } => {
                                if obj_cm {
                                    discover_object_key(line, k_start, k_end, known, &mut key_buf)?;
                                }
                                cur_val = Some(PendingDiscoverValue {
                                    key_span: Some((k_start, k_end)),
                                    is_image: obj_img,
                                    content_mode: child_cm,
                                    state: child_state,
                                });
                            }
                        }
                    }
                    _ => {
                        stack.pop();
                    }
                }
            }
            Some(DiscoverFrame::Array {
                state,
                key_span,
                is_image,
                content_mode,
            }) => {
                json_blanks(line, &mut pos);
                match bytes.get(pos) {
                    Some(&b']') => {
                        pos += 1;
                        stack.pop();
                    }
                    Some(&b',') => {
                        pos += 1;
                    }
                    None => {
                        stack.pop();
                    }
                    _ => {
                        let elem_start = pos;
                        match hook.on_array_element(state, line, elem_start) {
                            ArrayElementAction::Skip => {
                                skip_json_value(line, &mut pos);
                            }
                            ArrayElementAction::Recurse(elem_state) => {
                                cur_val = Some(PendingDiscoverValue {
                                    key_span: *key_span,
                                    is_image: *is_image,
                                    content_mode: *content_mode,
                                    state: elem_state,
                                });
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

// ---- Pass-2 Pre-Scan (`scan_redacted_key_objects`) + Bounded Key Renaming -----------------------------------

pub(super) struct KeyScanPlan {
    pub(super) any_redacted_key_in_line: bool,
    pub(super) collision_objs: Vec<usize>,
}

/// `O(1)`-RAM sink comparing scrubbed output bytes against the original decoded `JsonInnerSource`
/// to detect whether a `> 4 KiB` JSON object key changes under redaction.
struct DiffWriter<'s> {
    orig: JsonInnerSource<'s>,
    orig_buf: String,
    orig_pos: usize,
    changed: bool,
}

impl<'s> DiffWriter<'s> {
    fn new(raw_inner: &'s [u8]) -> Self {
        Self {
            orig: JsonInnerSource::new(raw_inner),
            orig_buf: String::with_capacity(4096),
            orig_pos: 0,
            changed: false,
        }
    }

    fn finish_check(&mut self) -> StoreResult<bool> {
        if self.changed {
            return Ok(true);
        }
        if self.orig_pos < self.orig_buf.len() {
            return Ok(true);
        }
        self.orig_buf.clear();
        self.orig_pos = 0;
        if self.orig.fill(&mut self.orig_buf, 64)? {
            self.changed = true;
        }
        Ok(self.changed)
    }
}

impl Write for DiffWriter<'_> {
    fn write(&mut self, mut buf: &[u8]) -> std::io::Result<usize> {
        let total = buf.len();
        if self.changed {
            return Ok(total);
        }
        while !buf.is_empty() {
            if self.orig_pos >= self.orig_buf.len() {
                self.orig_buf.clear();
                self.orig_pos = 0;
                match self.orig.fill(&mut self.orig_buf, 4096) {
                    Ok(true) => {}
                    Ok(false) => {
                        self.changed = true;
                        return Ok(total);
                    }
                    Err(_) => {
                        self.changed = true;
                        return Ok(total);
                    }
                }
            }
            let avail = &self.orig_buf.as_bytes()[self.orig_pos..];
            let n = avail.len().min(buf.len());
            if avail[..n] != buf[..n] {
                self.changed = true;
                return Ok(total);
            }
            self.orig_pos += n;
            buf = &buf[n..];
        }
        Ok(total)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[inline]
fn key_redacts_small(key: &str, known: &Known, dummy: &mut Known) -> bool {
    if key.len() < 3 || !known.may_change(key) {
        return false;
    }
    let k_found = find(key, dummy);
    apply(key, &k_found, known).is_some()
}

fn check_key_redacts_and_len(
    s: &str,
    k_start: usize,
    k_end: usize,
    known: &Known,
    dummy: &mut Known,
    kbuf: &mut String,
    budget: &VerifyBudget,
) -> StoreResult<(bool, usize)> {
    let k_raw = &s.as_bytes()[k_start + 1..k_end.saturating_sub(1)];
    if !k_raw.contains(&b'\\') {
        let decoded_len = k_raw.len();
        if decoded_len <= SMALL_KEY_LIMIT {
            let key_str = &s[k_start + 1..k_end.saturating_sub(1)];
            return Ok((key_redacts_small(key_str, known, dummy), decoded_len));
        }
        let mut diff = DiffWriter::new(k_raw);
        scrub_stream(JsonInnerSource::new(k_raw), known, Sink::Raw, budget, &mut diff)?;
        return Ok((diff.finish_check()?, decoded_len));
    }
    kbuf.clear();
    let mut kp = 0usize;
    decode_json_string_chunk(k_raw, &mut kp, kbuf, SMALL_KEY_LIMIT);
    if kp >= k_raw.len() {
        let decoded_len = kbuf.len();
        Ok((key_redacts_small(kbuf, known, dummy), decoded_len))
    } else {
        let decoded_len = json_string_decoded_len(k_raw);
        let mut diff = DiffWriter::new(k_raw);
        scrub_stream(JsonInnerSource::new(k_raw), known, Sink::Raw, budget, &mut diff)?;
        Ok((diff.finish_check()?, decoded_len))
    }
}

enum KeyScanFrame<S> {
    Object {
        obj_start: usize,
        key_count: usize,
        has_redacted_key: bool,
        decoded_key_bytes: usize,
        content_mode: bool,
        state: S,
    },
    Array {
        content_mode: bool,
        state: S,
    },
}

/// Single-pass iterative `O(N)` key pre-scan executed BEFORE Pass 2 emits byte 0.
/// Enforces `MAX_KEY_RENAME_BYTES (2 MiB)`, `MAX_COLLISION_OBJS (65_536)`, and
/// `planned_rename_scan <= 8 * s.len() + 1 MiB` up front so bombs fail closed before byte 0.
pub(super) fn scan_redacted_key_objects<H: JsonStreamHook>(
    s: &str,
    hook: &H,
    known: &Known,
    budget: &VerifyBudget,
) -> StoreResult<KeyScanPlan> {
    let bytes = s.as_bytes();
    let mut pos = 0usize;
    json_blanks(s, &mut pos);
    let root_cm = hook.root_content_mode();
    let root_state = if bytes.get(pos) == Some(&b'{') {
        hook.root_state(s, pos)
    } else {
        H::ObjState::default()
    };

    let max_planned_rename_scan = s.len().saturating_mul(8).saturating_add(1_048_576);
    let mut planned_rename_scan = 0usize;
    let mut any_redacted_key_in_line = false;
    let mut collision_objs: Vec<usize> = Vec::new();
    let mut stack: Vec<KeyScanFrame<H::ObjState>> = Vec::new();
    let mut kbuf = String::new();
    let mut check_buf = String::new();
    let mut dummy = known.scratch();
    let mut cur_val: Option<(bool, H::ObjState)> = Some((root_cm, root_state));

    loop {
        if let Some((content_mode, state)) = cur_val.take() {
            json_blanks(s, &mut pos);
            match bytes.get(pos) {
                Some(&b'{') => {
                    let obj_start = pos;
                    pos += 1;
                    stack.push(KeyScanFrame::Object {
                        obj_start,
                        key_count: 0,
                        has_redacted_key: false,
                        decoded_key_bytes: 0,
                        content_mode,
                        state,
                    });
                }
                Some(&b'[') => {
                    pos += 1;
                    stack.push(KeyScanFrame::Array { content_mode, state });
                }
                Some(&b'"') => {
                    pos = json_end(s, pos);
                }
                Some(_) => {
                    while bytes.get(pos).is_some_and(|c| !b",]} \t\r\n".contains(c)) {
                        pos += 1;
                    }
                }
                None => break,
            }
            continue;
        }

        match stack.last_mut() {
            None => break,
            Some(KeyScanFrame::Object {
                obj_start,
                key_count,
                has_redacted_key,
                decoded_key_bytes,
                content_mode,
                state,
            }) => {
                json_blanks(s, &mut pos);
                match bytes.get(pos) {
                    Some(&b'}') => {
                        pos += 1;
                        let obj_end = pos;
                        let (os, kc, hrk, dkb, cm) = (
                            *obj_start,
                            *key_count,
                            *has_redacted_key,
                            *decoded_key_bytes,
                            *content_mode,
                        );
                        stack.pop();
                        if cm && hrk {
                            any_redacted_key_in_line = true;
                            if kc >= 2 {
                                if dkb > MAX_KEY_RENAME_BYTES {
                                    return Err(StoreError::ScopeLimitExceeded(format!(
                                        "redacted JSON object keys ({dkb} B) exceeded MAX_KEY_RENAME_BYTES ({MAX_KEY_RENAME_BYTES} B)"
                                    )));
                                }
                                if collision_objs.len() >= MAX_COLLISION_OBJS {
                                    return Err(StoreError::ScopeLimitExceeded(format!(
                                        "redacted JSON collision objects exceeded cap ({MAX_COLLISION_OBJS})"
                                    )));
                                }
                                planned_rename_scan =
                                    planned_rename_scan.saturating_add(obj_end - os);
                                if planned_rename_scan > max_planned_rename_scan {
                                    return Err(StoreError::ScopeLimitExceeded(format!(
                                        "planned key-rename scan ({planned_rename_scan} B) exceeded cap ({max_planned_rename_scan} B)"
                                    )));
                                }
                                collision_objs.push(os);
                            }
                        }
                    }
                    Some(&b',') => {
                        pos += 1;
                    }
                    Some(&b'"') => {
                        let k_start = pos;
                        let k_end = json_end(s, k_start);
                        pos = k_end;
                        json_blanks(s, &mut pos);
                        if bytes.get(pos) == Some(&b':') {
                            pos += 1;
                        } else {
                            stack.pop();
                            continue;
                        }
                        json_blanks(s, &mut pos);
                        let val_start = pos;
                        let (key_str, _) = decode_key_prefix(s, Some((k_start, k_end)), &mut kbuf);
                        let action = hook.on_field(state, key_str, s, val_start);
                        let obj_cm = *content_mode;
                        if obj_cm {
                            *key_count = key_count.saturating_add(1);
                            match &action {
                                FieldAction::OmitField => {
                                    let k_raw = &bytes[k_start + 1..k_end.saturating_sub(1)];
                                    let dlen = if !k_raw.contains(&b'\\') {
                                        k_raw.len()
                                    } else {
                                        json_string_decoded_len(k_raw)
                                    };
                                    *decoded_key_bytes = decoded_key_bytes.saturating_add(dlen);
                                }
                                FieldAction::ReplaceLiteral(_) | FieldAction::Recurse { .. } => {
                                    let (redacts, dlen) = check_key_redacts_and_len(
                                        s,
                                        k_start,
                                        k_end,
                                        known,
                                        &mut dummy,
                                        &mut check_buf,
                                        budget,
                                    )?;
                                    *decoded_key_bytes = decoded_key_bytes.saturating_add(dlen);
                                    if redacts {
                                        *has_redacted_key = true;
                                    }
                                }
                            }
                        }
                        match action {
                            FieldAction::OmitField | FieldAction::ReplaceLiteral(_) => {
                                skip_json_value(s, &mut pos);
                            }
                            FieldAction::Recurse {
                                replace_sub: _,
                                content_mode: child_cm,
                                child_state,
                            } => {
                                cur_val = Some((child_cm, child_state));
                            }
                        }
                    }
                    _ => {
                        stack.pop();
                    }
                }
            }
            Some(KeyScanFrame::Array {
                content_mode,
                state,
            }) => {
                json_blanks(s, &mut pos);
                match bytes.get(pos) {
                    Some(&b']') => {
                        pos += 1;
                        stack.pop();
                    }
                    Some(&b',') => {
                        pos += 1;
                    }
                    None => {
                        stack.pop();
                    }
                    _ => {
                        let elem_start = pos;
                        match hook.on_array_element(state, s, elem_start) {
                            ArrayElementAction::Skip => {
                                skip_json_value(s, &mut pos);
                            }
                            ArrayElementAction::Recurse(elem_state) => {
                                cur_val = Some((*content_mode, elem_state));
                            }
                        }
                    }
                }
            }
        }
    }

    collision_objs.sort_unstable();
    Ok(KeyScanPlan {
        any_redacted_key_in_line,
        collision_objs,
    })
}

/// Computes exact `renamed_map` `#2`/`#3` collision-deduplicated names for an object in
/// `collision_objs`. Defensively enforces `MAX_KEY_RENAME_BYTES (2 MiB)` and handles `> 4 KiB`
/// keys without truncation.
pub(super) fn plan_object_key_renames(
    s: &str,
    obj_start: usize,
    known: &Known,
    budget: &VerifyBudget,
) -> StoreResult<Vec<String>> {
    let mut raw_keys: Vec<(bool, String)> = Vec::new();
    let mut total_key_bytes = 0usize;
    let bytes = s.as_bytes();
    let mut i = obj_start + 1;
    let mut kbuf = String::new();
    let mut dummy = known.scratch();
    loop {
        json_blanks(s, &mut i);
        match bytes.get(i) {
            Some(&b'}') | None => break,
            Some(&b'"') => {
                let k_end = json_end(s, i);
                let k_raw = &bytes[i + 1..k_end.saturating_sub(1)];
                kbuf.clear();
                let mut kp = 0usize;
                decode_json_string_chunk(k_raw, &mut kp, &mut kbuf, SMALL_KEY_LIMIT);
                if kp >= k_raw.len() {
                    total_key_bytes = total_key_bytes.saturating_add(kbuf.len());
                    if total_key_bytes > MAX_KEY_RENAME_BYTES {
                        return Err(StoreError::ScopeLimitExceeded(format!(
                            "object key rename exceeded MAX_KEY_RENAME_BYTES ({MAX_KEY_RENAME_BYTES} B)"
                        )));
                    }
                    let k_found = find(&kbuf, &mut dummy);
                    if let Some(redacted) = apply(&kbuf, &k_found, known) {
                        raw_keys.push((true, redacted));
                    } else {
                        raw_keys.push((false, kbuf.clone()));
                    }
                } else {
                    let decoded_len = json_string_decoded_len(k_raw);
                    total_key_bytes = total_key_bytes.saturating_add(decoded_len);
                    if total_key_bytes > MAX_KEY_RENAME_BYTES {
                        return Err(StoreError::ScopeLimitExceeded(format!(
                            "object key rename exceeded MAX_KEY_RENAME_BYTES ({MAX_KEY_RENAME_BYTES} B)"
                        )));
                    }
                    let mut orig = String::with_capacity(decoded_len);
                    let mut p = 0usize;
                    decode_json_string_chunk(k_raw, &mut p, &mut orig, usize::MAX);
                    let mut scrubbed_bytes = Vec::with_capacity(decoded_len);
                    scrub_stream(
                        JsonInnerSource::new(k_raw),
                        known,
                        Sink::Raw,
                        budget,
                        &mut scrubbed_bytes,
                    )?;
                    let scrubbed = String::from_utf8(scrubbed_bytes)
                        .map_err(|e| StoreError::Io(e.into()))?;
                    let changed = scrubbed != orig;
                    raw_keys.push((changed, scrubbed));
                }
                i = k_end;
                json_blanks(s, &mut i);
                if bytes.get(i) != Some(&b':') {
                    break;
                }
                i += 1;
                skip_json_value(s, &mut i);
                json_blanks(s, &mut i);
                if bytes.get(i) == Some(&b',') {
                    i += 1;
                }
            }
            _ => break,
        }
    }
    Ok(resolve_renamed_keys(
        raw_keys.iter().map(|(c, n)| (*c, n.as_str())),
    ))
}

// ---- Unified Iterative Pass-2 Streaming Redactor (`MAX_STACK = 1024`, `JsonStreamHook`, `hook_only`) --------

fn stream_normalized_json_string(
    raw_token: &[u8],
    raw_inner: &[u8],
    scratch: &mut String,
    out: &mut impl Write,
) -> StoreResult<()> {
    if !has_lone_surrogate(raw_inner) {
        return write_bytes(out, raw_token);
    }
    write_bytes(out, b"\"")?;
    let mut p = 0usize;
    while p < raw_inner.len() {
        scratch.clear();
        decode_json_string_chunk(raw_inner, &mut p, scratch, STREAM_STRING_WINDOW_BYTES);
        write_json_escaped(scratch, out)?;
    }
    write_bytes(out, b"\"")
}

fn stream_source_hook_only<S: DecodedSource>(
    mut src: S,
    scratch: &mut String,
    out: &mut impl Write,
) -> StoreResult<()> {
    write_bytes(out, b"\"")?;
    loop {
        scratch.clear();
        if !src.fill(scratch, STREAM_STRING_WINDOW_BYTES)? {
            break;
        }
        write_json_escaped(scratch, out)?;
    }
    write_bytes(out, b"\"")
}

#[allow(clippy::too_many_arguments)]
fn emit_object_key(
    s: &str,
    k_start: usize,
    k_end: usize,
    renamed_keys: Option<&[String]>,
    key_idx: usize,
    any_redacted_key_in_line: bool,
    content_mode: bool,
    known: Option<&Known>,
    budget: &VerifyBudget,
    key_buf: &mut String,
    scratch: &mut String,
    out: &mut impl Write,
) -> StoreResult<()> {
    if let Some(names) = renamed_keys {
        return write_json_quoted(&names[key_idx], out);
    }
    let bytes = s.as_bytes();
    let raw_token = &bytes[k_start..k_end];
    let k_raw = &bytes[k_start + 1..k_end.saturating_sub(1)];
    let Some(known) = known.filter(|_| any_redacted_key_in_line && content_mode) else {
        return stream_normalized_json_string(raw_token, k_raw, scratch, out);
    };

    // Inline key scrubbing (covers single-key objects & any non-collision object when line has a redacted key).
    let (key_str, key_truncated) = decode_key_prefix(s, Some((k_start, k_end)), key_buf);
    if !key_truncated {
        if key_str.len() >= 3 && known.may_change(key_str) {
            let mut dummy = known.scratch();
            let k_found = find(key_str, &mut dummy);
            if let Some(redacted) = apply(key_str, &k_found, known) {
                return write_json_quoted(&redacted, out);
            }
        }
        if has_lone_surrogate(k_raw) {
            write_json_quoted(key_str, out)
        } else {
            write_bytes(out, raw_token)
        }
    } else {
        write_bytes(out, b"\"")?;
        scrub_stream(JsonInnerSource::new(k_raw), known, Sink::JsonEscaped, budget, out)?;
        write_bytes(out, b"\"")
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_json_string_value(
    s: &str,
    start: usize,
    end: usize,
    key_span: Option<(usize, usize)>,
    is_image: bool,
    content_mode: bool,
    replace_sub: Option<(usize, usize, &'static str)>,
    known: Option<&Known>,
    budget: &VerifyBudget,
    key_buf: &mut String,
    scratch: &mut String,
    out: &mut impl Write,
) -> StoreResult<()> {
    let bytes = s.as_bytes();
    let raw_token = &bytes[start..end];
    let raw_inner = &bytes[start + 1..end.saturating_sub(1)];
    let (key_str, key_truncated) = decode_key_prefix(s, key_span, key_buf);

    // Resolve `replace_sub` needle length cleanly (0-byte needle is a no-op).
    let active_replace = replace_sub.and_then(|(svs, sve, repl)| {
        if bytes.get(svs) != Some(&b'"') || sve <= svs + 2 {
            return None;
        }
        let needle_raw = &bytes[svs + 1..sve - 1];
        let needle_len = if !needle_raw.contains(&b'\\') {
            needle_raw.len()
        } else {
            json_string_decoded_len(needle_raw)
        };
        (needle_len > 0).then_some((needle_raw, needle_len, repl))
    });

    if active_replace.is_none()
        && ((is_image && !key_truncated && key_str == "data")
            || (raw_inner.starts_with(b"data:image/")
                && data_url(&s[start + 1..end.saturating_sub(1)])))
    {
        return stream_normalized_json_string(raw_token, raw_inner, scratch, out);
    }

    // Hook-only mode (`scrub_secrets == false`): run only `replace_sub` + lone-surrogate normalization.
    let Some(known) = known else {
        let Some((needle_raw, needle_len, repl)) = active_replace else {
            return stream_normalized_json_string(raw_token, raw_inner, scratch, out);
        };
        if raw_inner.len() <= STREAM_SMALL_STRING_BYTES && needle_len <= SMALL_NEEDLE_LIMIT {
            scratch.clear();
            let mut p = 0usize;
            decode_json_string_chunk(raw_inner, &mut p, scratch, usize::MAX);
            let mut needle_buf = String::with_capacity(needle_len);
            let mut np = 0usize;
            decode_json_string_chunk(needle_raw, &mut np, &mut needle_buf, usize::MAX);
            if scratch.contains(&needle_buf) {
                let replaced = scratch.replace(&needle_buf, repl);
                return write_json_quoted(&replaced, out);
            }
            return if has_lone_surrogate(raw_inner) {
                write_json_quoted(scratch, out)
            } else {
                write_bytes(out, raw_token)
            };
        }
        return if needle_len <= SMALL_NEEDLE_LIMIT {
            let mut needle_buf = String::with_capacity(needle_len);
            let mut np = 0usize;
            decode_json_string_chunk(needle_raw, &mut np, &mut needle_buf, usize::MAX);
            stream_source_hook_only(SmallReplaceSource::new(raw_inner, needle_buf, repl), scratch, out)
        } else {
            stream_source_hook_only(
                RollingReplaceSource::new(raw_inner, needle_raw, repl, budget),
                scratch,
                out,
            )
        };
    };

    // Single-buffer small-string path (preserving `<= 256 KiB` behavior when needle `<= 32 KiB`).
    if raw_inner.len() <= STREAM_SMALL_STRING_BYTES
        && active_replace.is_none_or(|(_, nlen, _)| nlen <= SMALL_NEEDLE_LIMIT)
    {
        scratch.clear();
        let mut p = 0usize;
        decode_json_string_chunk(raw_inner, &mut p, scratch, usize::MAX);
        let mut section_replaced = false;
        if let Some((needle_raw, needle_len, repl)) = active_replace {
            let mut needle_buf = String::with_capacity(needle_len);
            let mut np = 0usize;
            decode_json_string_chunk(needle_raw, &mut np, &mut needle_buf, usize::MAX);
            if scratch.contains(&needle_buf) {
                *scratch = scratch.replace(&needle_buf, repl);
                section_replaced = true;
            }
        }
        if data_url(scratch)
            || is_marker(scratch)
            || (content_mode && !key_truncated && contextual_identifier(key_str, scratch))
        {
            return if section_replaced || has_lone_surrogate(raw_inner) {
                write_json_quoted(scratch, out)
            } else {
                write_bytes(out, raw_token)
            };
        }
        let mut dummy = known.scratch();
        let found = find(scratch, &mut dummy);
        if content_mode && !key_truncated && secret_field(key_str, scratch) {
            if field_reference(scratch) && !found.redacts() {
                return if section_replaced || has_lone_surrogate(raw_inner) {
                    write_json_quoted(scratch, out)
                } else {
                    write_bytes(out, raw_token)
                };
            }
            return write_bytes(out, b"\"[REDACTED]\"");
        }
        return if let Some(replaced) = apply(scratch, &found, known) {
            write_json_quoted(&replaced, out)
        } else if section_replaced || has_lone_surrogate(raw_inner) {
            write_json_quoted(scratch, out)
        } else {
            write_bytes(out, raw_token)
        };
    }

    // Streaming path (`raw_inner > 256 KiB` OR `decoded_needle_len > 32 KiB`).
    if content_mode
        && !key_truncated
        && raw_inner.len() > STREAM_SMALL_STRING_BYTES
        && secret_name(key_str)
        && !key_str.eq_ignore_ascii_case("key")
    {
        return write_bytes(out, b"\"[REDACTED]\"");
    }

    write_bytes(out, b"\"")?;
    match active_replace {
        None => {
            scrub_stream(JsonInnerSource::new(raw_inner), known, Sink::JsonEscaped, budget, out)?;
        }
        Some((needle_raw, needle_len, repl)) if needle_len <= SMALL_NEEDLE_LIMIT => {
            let mut needle_buf = String::with_capacity(needle_len);
            let mut np = 0usize;
            decode_json_string_chunk(needle_raw, &mut np, &mut needle_buf, usize::MAX);
            scrub_stream(
                SmallReplaceSource::new(raw_inner, needle_buf, repl),
                known,
                Sink::JsonEscaped,
                budget,
                out,
            )?;
        }
        Some((needle_raw, _, repl)) => {
            scrub_stream(
                RollingReplaceSource::new(raw_inner, needle_raw, repl, budget),
                known,
                Sink::JsonEscaped,
                budget,
                out,
            )?;
        }
    }
    write_bytes(out, b"\"")
}

enum ScrubFrame<S> {
    Object {
        state: S,
        is_image: bool,
        content_mode: bool,
        first_field: bool,
        key_idx: usize,
        renamed_keys: Option<Vec<String>>,
    },
    Array {
        state: S,
        key_span: Option<(usize, usize)>,
        is_image: bool,
        content_mode: bool,
        replace_sub: Option<(usize, usize, &'static str)>,
        first_elem: bool,
    },
}

struct PendingScrubValue<S> {
    key_span: Option<(usize, usize)>,
    is_image: bool,
    content_mode: bool,
    replace_sub: Option<(usize, usize, &'static str)>,
    state: S,
}

/// Unified zero-DOM Pass-2 streaming JSON redactor (`MAX_STACK = 1024`, strictly `O(N)`).
/// Pass `known = Some(known)` for full secret redaction + hook, or `known = None` for `hook_only`
/// mode (runs ONLY `hook` + lone-surrogate normalization with zero secret scrubbing).
pub(super) fn stream_scrub_json_line_with_hook<H: JsonStreamHook>(
    line: &str,
    hook: &H,
    known: Option<&Known>,
    out: &mut impl Write,
) -> StoreResult<()> {
    let budget = VerifyBudget::new(line.len().saturating_mul(4).saturating_add(65_536));
    let Some(image_objs) = validate_and_collect_image_objs(line) else {
        if let Some(replacement) = hook.on_invalid_json(line) {
            return write_bytes(out, &replacement);
        }
        // Invalid JSON fallback: stream directly into `out` without a 32-64 MiB intermediate buffer.
        let Some(known) = known else {
            return write_json_quoted(line, out);
        };
        if line.len() <= STREAM_SMALL_STRING_BYTES {
            let mut dummy = known.scratch();
            let found = find(line, &mut dummy);
            return match apply(line, &found, known) {
                Some(scrubbed) => write_json_quoted(&scrubbed, out),
                None => write_json_quoted(line, out),
            };
        }
        write_bytes(out, b"\"")?;
        scrub_stream(PlainSource::new(line), known, Sink::JsonEscaped, &budget, out)?;
        return write_bytes(out, b"\"");
    };

    let bytes = line.as_bytes();
    let mut pos = 0usize;
    json_blanks(line, &mut pos);
    if bytes.get(pos) != Some(&b'{')
        && let Some(replacement) = hook.on_non_object_root(line)
    {
        return write_bytes(out, &replacement);
    }

    // Pre-scan keys BEFORE emitting byte 0 so bomb/overflow lines fail closed cleanly.
    let key_plan = match known {
        Some(k) => scan_redacted_key_objects(line, hook, k, &budget)?,
        None => KeyScanPlan {
            any_redacted_key_in_line: false,
            collision_objs: Vec::new(),
        },
    };

    let root_cm = hook.root_content_mode();
    let root_state = if bytes.get(pos) == Some(&b'{') {
        hook.root_state(line, pos)
    } else {
        H::ObjState::default()
    };

    let mut stack: Vec<ScrubFrame<H::ObjState>> = Vec::new();
    let mut scratch = String::with_capacity(STREAM_STRING_WINDOW_BYTES + 256);
    let mut key_buf = String::new();
    let mut cur_val = Some(PendingScrubValue {
        key_span: None,
        is_image: false,
        content_mode: root_cm,
        replace_sub: None,
        state: root_state,
    });

    loop {
        if let Some(pending) = cur_val.take() {
            json_blanks(line, &mut pos);
            let Some(&first) = bytes.get(pos) else {
                break;
            };
            match first {
                b'"' => {
                    let start = pos;
                    let end = json_end(line, start);
                    pos = end;
                    emit_json_string_value(
                        line,
                        start,
                        end,
                        pending.key_span,
                        pending.is_image,
                        pending.content_mode,
                        pending.replace_sub,
                        known,
                        &budget,
                        &mut key_buf,
                        &mut scratch,
                        out,
                    )?;
                }
                b'{' => {
                    let obj_start = pos;
                    let is_img = image_objs.binary_search(&obj_start).is_ok();
                    let renamed_keys = match known {
                        Some(k)
                            if pending.content_mode
                                && key_plan.collision_objs.binary_search(&obj_start).is_ok() =>
                        {
                            Some(plan_object_key_renames(line, obj_start, k, &budget)?)
                        }
                        _ => None,
                    };
                    pos += 1;
                    write_bytes(out, b"{")?;
                    let mut first_field = true;
                    if let Some(prefix) = hook.on_object_start(&pending.state)
                        && !prefix.is_empty()
                    {
                        write_bytes(out, &prefix)?;
                        first_field = false;
                    }
                    stack.push(ScrubFrame::Object {
                        state: pending.state,
                        is_image: is_img,
                        content_mode: pending.content_mode,
                        first_field,
                        key_idx: 0,
                        renamed_keys,
                    });
                }
                b'[' => {
                    pos += 1;
                    write_bytes(out, b"[")?;
                    stack.push(ScrubFrame::Array {
                        state: pending.state,
                        key_span: pending.key_span,
                        is_image: pending.is_image,
                        content_mode: pending.content_mode,
                        replace_sub: pending.replace_sub,
                        first_elem: true,
                    });
                }
                _ => {
                    let start = pos;
                    while bytes.get(pos).is_some_and(|c| !b",]} \t\r\n".contains(c)) {
                        pos += 1;
                    }
                    write_bytes(out, &bytes[start..pos])?;
                }
            }
            continue;
        }

        match stack.last_mut() {
            None => break,
            Some(ScrubFrame::Object {
                state,
                is_image,
                content_mode,
                first_field,
                key_idx,
                renamed_keys,
            }) => {
                json_blanks(line, &mut pos);
                match bytes.get(pos) {
                    Some(&b'}') => {
                        pos += 1;
                        if let Some(tail) = hook.on_object_end(state, *first_field)
                            && !tail.is_empty()
                        {
                            if !*first_field && !tail.starts_with(b",") {
                                write_bytes(out, b",")?;
                            }
                            write_bytes(out, &tail)?;
                        }
                        write_bytes(out, b"}")?;
                        stack.pop();
                    }
                    Some(&b',') => {
                        pos += 1;
                    }
                    Some(&b'"') => {
                        let k_start = pos;
                        let k_end = json_end(line, k_start);
                        pos = k_end;
                        json_blanks(line, &mut pos);
                        if bytes.get(pos) == Some(&b':') {
                            pos += 1;
                        } else {
                            write_bytes(out, b"}")?;
                            stack.pop();
                            continue;
                        }
                        json_blanks(line, &mut pos);
                        let val_start = pos;
                        let (key_str, _) = decode_key_prefix(line, Some((k_start, k_end)), &mut key_buf);
                        let action = hook.on_field(state, key_str, line, val_start);
                        let cur_key_idx = *key_idx;
                        *key_idx += 1;

                        match action {
                            FieldAction::OmitField => {
                                skip_json_value(line, &mut pos);
                            }
                            FieldAction::ReplaceLiteral(lit) => {
                                if !*first_field {
                                    write_bytes(out, b",")?;
                                }
                                *first_field = false;
                                emit_object_key(
                                    line,
                                    k_start,
                                    k_end,
                                    renamed_keys.as_deref(),
                                    cur_key_idx,
                                    key_plan.any_redacted_key_in_line,
                                    *content_mode,
                                    known,
                                    &budget,
                                    &mut key_buf,
                                    &mut scratch,
                                    out,
                                )?;
                                write_bytes(out, b":")?;
                                skip_json_value(line, &mut pos);
                                write_bytes(out, &lit)?;
                            }
                            FieldAction::Recurse {
                                replace_sub,
                                content_mode: child_cm,
                                child_state,
                            } => {
                                if !*first_field {
                                    write_bytes(out, b",")?;
                                }
                                *first_field = false;
                                emit_object_key(
                                    line,
                                    k_start,
                                    k_end,
                                    renamed_keys.as_deref(),
                                    cur_key_idx,
                                    key_plan.any_redacted_key_in_line,
                                    *content_mode,
                                    known,
                                    &budget,
                                    &mut key_buf,
                                    &mut scratch,
                                    out,
                                )?;
                                write_bytes(out, b":")?;
                                cur_val = Some(PendingScrubValue {
                                    key_span: Some((k_start, k_end)),
                                    is_image: *is_image,
                                    content_mode: child_cm,
                                    replace_sub,
                                    state: child_state,
                                });
                            }
                        }
                    }
                    _ => {
                        write_bytes(out, b"}")?;
                        stack.pop();
                    }
                }
            }
            Some(ScrubFrame::Array {
                state,
                key_span,
                is_image,
                content_mode,
                replace_sub,
                first_elem,
            }) => {
                json_blanks(line, &mut pos);
                match bytes.get(pos) {
                    Some(&b']') => {
                        pos += 1;
                        write_bytes(out, b"]")?;
                        stack.pop();
                    }
                    Some(&b',') => {
                        pos += 1;
                    }
                    None => {
                        write_bytes(out, b"]")?;
                        stack.pop();
                    }
                    _ => {
                        let elem_start = pos;
                        match hook.on_array_element(state, line, elem_start) {
                            ArrayElementAction::Skip => {
                                skip_json_value(line, &mut pos);
                            }
                            ArrayElementAction::Recurse(elem_state) => {
                                if !*first_elem {
                                    write_bytes(out, b",")?;
                                }
                                *first_elem = false;
                                cur_val = Some(PendingScrubValue {
                                    key_span: *key_span,
                                    is_image: *is_image,
                                    content_mode: *content_mode,
                                    replace_sub: *replace_sub,
                                    state: elem_state,
                                });
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::redact::Scope;

    fn std_scope() -> Scope<'static> {
        Scope::with_rules(&STANDARD_RULES)
    }

    #[test]
    fn escaped_json_len_matches_serde_json_and_secret_field_helper() {
        for s in [
            "",
            "plain ascii",
            "\"quotes\" \\ backslash / slash",
            "\x00\x01\x08\x0c\n\r\t\x1f",
            "UTF-8 中文 🚀 emoji",
        ] {
            let expected = serde_json::to_string(s).unwrap().len();
            assert_eq!(escaped_json_len(s), expected, "mismatch on {s:?}");
            let mut buf = Vec::new();
            write_json_quoted(s, &mut buf).unwrap();
            assert_eq!(buf.len(), expected);
        }

        assert!(is_secret_field_value("password", "pw123"));
        assert!(!is_secret_field_value("password", "process.env.DB_PASSWORD"));
        assert!(is_secret_field_value(
            "password",
            "sk-proj-AAAABBBBCCCCDDDDEEEE1111"
        ));
        assert!(!is_secret_field_value("title", "hello world"));
    }

    #[test]
    fn nested_image_objects_sorted_and_both_preserved() {
        let secret = "sk-proj-IMAGEBASE640123456789ABCDEF";
        let line = format!(
            r#"{{"meta":{{"type":"image","data":"{secret}"}},"type":"image","data":"{secret}","other":"{secret}"}}"#
        );
        let mut scope = std_scope();
        scope.discover(&line).unwrap();
        let out = scope.scrub_line_with_hook(&line, &NoopHook).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["meta"]["data"], secret);
        assert_eq!(v["data"], secret);
        assert_eq!(v["other"], "[REDACTED:API_KEY]");
    }

    #[test]
    fn single_key_secret_object_scrubbed_inline_and_large_keys_streamed() {
        // Single-key JSON object (<= 4 KiB) inline scrubbing — zero key leak!
        let single_secret = "sk-ant-api03-AAAABBBBCCCCDDDDEEEE11112222";
        let single_line = format!(r#"{{"{single_secret}":"v"}}"#);
        let mut scope = std_scope();
        scope.discover(&single_line).unwrap();
        let out = scope.scrub_line_with_hook(&single_line, &NoopHook).unwrap();
        assert!(!out.contains(single_secret), "single key leaked: {out}");
        assert_eq!(out, r#"{"[REDACTED:API_KEY]":"v"}"#);

        // > 4 KiB object key with secret past byte 4,096 (single-key AND multi-key)
        let pad = "a".repeat(5_000);
        let k_secret = "sk-proj-PAST4KSECRET0123456789ABCDEF";
        let single_big_key = format!(r#"{{"{pad} {k_secret}":1}}"#);
        let mut scope2 = std_scope();
        scope2.discover(&single_big_key).unwrap();
        let out2 = scope2.scrub_line_with_hook(&single_big_key, &NoopHook).unwrap();
        assert!(!out2.contains(k_secret), "single >4KiB key leaked");
        assert!(out2.contains("[REDACTED:API_KEY]"));

        // Echo of secret discovered from >4KiB key must be redacted in a sibling value
        let multi_big_key = format!(r#"{{"{pad} {k_secret}":1,"echo":"saw {k_secret}"}}"#);
        let mut scope3 = std_scope();
        scope3.discover(&multi_big_key).unwrap();
        let out3 = scope3.scrub_line_with_hook(&multi_big_key, &NoopHook).unwrap();
        assert!(!out3.contains(k_secret), "multi >4KiB key or echo leaked");
        let v3: Value = serde_json::from_str(&out3).unwrap();
        assert_eq!(v3["echo"], "saw [REDACTED:API_KEY]");
    }

    #[test]
    fn benign_3_level_100kib_redacted_key_object_passes_and_over_2mib_fails_before_byte0() {
        let sec = "sk-proj-NESTEDKEY0123456789ABCDEFGHIJ";
        let pad = "x".repeat(33 * 1024);
        // 3-level nested ~100 KiB object with redacted keys at every level passes under 8*len + 1 MiB
        let benign = format!(
            r#"{{"{sec}":{{"{sec}":{{"{sec}":"{pad}","p":"{pad}"}},"p":"{pad}"}},"p":"ok"}}"#
        );
        let mut scope = std_scope();
        scope.discover(&benign).unwrap();
        let out = scope.scrub_line_with_hook(&benign, &NoopHook).unwrap();
        assert!(!out.contains(sec));
        let _: Value = serde_json::from_str(&out).unwrap();

        // 2-key object whose keys total > MAX_KEY_RENAME_BYTES (2 MiB) fails closed BEFORE byte 0
        let huge_key = "k".repeat(MAX_KEY_RENAME_BYTES + 1024);
        let over_cap = format!(r#"{{"{sec}":1,"{huge_key}":2}}"#);
        let mut out_buf = Vec::new();
        let err = scope
            .scrub_line_streaming_with_hook(&over_cap, &NoopHook, &mut out_buf)
            .expect_err("expected ScopeLimitExceeded on >2MiB collision object");
        assert!(matches!(err, StoreError::ScopeLimitExceeded(_)));
        assert!(out_buf.is_empty(), "must fail closed BEFORE emitting byte 0");
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn four_million_key_32mib_object_and_1000_level_deep_and_colliding_bomb() {
        // 1. 32 MiB 4M-key benign JSON object (fast zero-alloc path)
        let mut big = String::with_capacity(34 * 1024 * 1024);
        big.push('{');
        for i in 0..4_000_000u32 {
            if i > 0 {
                big.push(',');
            }
            use std::fmt::Write;
            let _ = write!(&mut big, "\"{i}\":1");
        }
        big.push('}');
        assert!(big.len() >= 32 * 1024 * 1024);
        let scope = std_scope();
        let mut out = Vec::with_capacity(big.len());
        scope
            .scrub_line_streaming_with_hook(&big, &NoopHook, &mut out)
            .unwrap();
        assert_eq!(out.len(), big.len());
        drop(out);
        drop(big);

        // 2. 1,000-level nested ~30 MiB JSON line (no depth>=32 raw passthrough, no stack overflow, O(N))
        let sec = "sk-proj-DEEP1000SECRET0123456789ABCDE";
        let depth = 1000usize;
        let pad_chunk = "a".repeat(31 * 1024);
        let mut deep = String::with_capacity(32 * 1024 * 1024);
        for _ in 0..depth {
            deep.push_str(r#"{"p":""#);
            deep.push_str(&pad_chunk);
            deep.push_str(r#"","c":"#);
        }
        deep.push_str(&format!(r#""{sec}""#));
        for _ in 0..depth {
            deep.push('}');
        }
        assert!(deep.len() >= 30 * 1024 * 1024);
        let mut scope2 = std_scope();
        scope2.discover(&deep).unwrap();
        let mut out2 = Vec::with_capacity(deep.len());
        scope2
            .scrub_line_streaming_with_hook(&deep, &NoopHook, &mut out2)
            .unwrap();
        let out2_str = String::from_utf8(out2).unwrap();
        assert!(!out2_str.contains(sec), "depth-1000 secret must be redacted");
        assert!(out2_str.contains("[REDACTED:API_KEY]"));
        drop(out2_str);
        drop(deep);

        // 3. Adversarial 1,000-level colliding-secret-key bomb fails closed BEFORE byte 0!
        let mut bomb = String::with_capacity(128 * 1024);
        for _ in 0..depth {
            bomb.push_str(&format!(r#"{{"{sec}":1,"c":"#));
        }
        bomb.push('0');
        for _ in 0..depth {
            bomb.push('}');
        }
        let mut out_bomb = Vec::new();
        let err = scope2
            .scrub_line_streaming_with_hook(&bomb, &NoopHook, &mut out_bomb)
            .expect_err("expected ScopeLimitExceeded on 1000-level colliding-key bomb");
        assert!(matches!(err, StoreError::ScopeLimitExceeded(_)));
        assert!(
            out_bomb.is_empty(),
            "colliding-key bomb must fail closed BEFORE byte 0"
        );
    }

    struct ReplaceSubTestHook {
        needle_span: (usize, usize),
        repl: &'static str,
    }

    impl JsonStreamHook for ReplaceSubTestHook {
        type ObjState = bool; // true at root
        fn root_state(&self, _s: &str, _obj_start: usize) -> bool {
            true
        }
        fn on_array_element(&self, _s: &bool, _src: &str, _e: usize) -> ArrayElementAction<bool> {
            ArrayElementAction::Recurse(false)
        }
        fn on_field(
            &self,
            state: &mut bool,
            key: &str,
            _s: &str,
            _val_start: usize,
        ) -> FieldAction<bool> {
            if *state && key == "content" {
                FieldAction::Recurse {
                    replace_sub: Some((self.needle_span.0, self.needle_span.1, self.repl)),
                    content_mode: true,
                    child_state: false,
                }
            } else {
                FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: false,
                }
            }
        }
        fn on_object_end(&self, _state: &bool, _first_field: bool) -> Option<Cow<'static, [u8]>> {
            None
        }
    }

    fn run_replace_sub(needle: &str, content: &str, repl: &'static str) -> String {
        let needle_json = serde_json::to_string(needle).unwrap();
        let content_json = serde_json::to_string(content).unwrap();
        let prefix = r#"{"needle":"#;
        let svs = prefix.len();
        let sve = svs + needle_json.len();
        let line = format!(r#"{prefix}{needle_json},"content":{content_json}}}"#);
        let hook = ReplaceSubTestHook {
            needle_span: (svs, sve),
            repl,
        };
        let mut scope = std_scope();
        scope.discover(&line).unwrap();
        let out = scope.scrub_line_with_hook(&line, &hook).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        v["content"].as_str().unwrap().to_owned()
    }

    #[test]
    fn replace_sub_zero_small_utf8_100kib_300kib_and_budget_bomb() {
        let repl = "[section omitted]";
        let secret = "sk-proj-REPLSUBSECRET0123456789ABCDEF";

        // 1. 0 B needle ("") — zero underflow, no-op on both <=256 KiB and >256 KiB
        assert_eq!(run_replace_sub("", "hello world", repl), "hello world");
        let big_plain = format!("{} {secret}", "z".repeat(270 * 1024));
        let out0 = run_replace_sub("", &big_plain, repl);
        assert!(!out0.contains(secret));
        assert!(out0.contains("[REDACTED:API_KEY]"));

        // 2. 6 B needle ("section", substring of repl "[section omitted]") — zero double-replacement
        //    and multi-byte UTF-8 "ab中cd" straddling the 64 KiB boundary — zero panic!
        let mut utf8_hay = "x".repeat(65_530);
        utf8_hay.push_str("ab中cd");
        utf8_hay.push_str("section");
        utf8_hay.push_str(&"y".repeat(210 * 1024));
        utf8_hay.push_str("section");
        utf8_hay.push_str(secret);
        let out6 = run_replace_sub("section", &utf8_hay, repl);
        assert_eq!(out6.matches(repl).count(), 2);
        assert!(out6.contains("ab中cd"));
        assert!(!out6.contains(secret));
        assert!(out6.contains("[REDACTED:API_KEY]"));

        // Also test multi-byte UTF-8 needle ending "ab中cd" straddling boundary
        let mut utf8_hay2 = "q".repeat(65_532);
        utf8_hay2.push_str("ab中cd");
        utf8_hay2.push_str(&"r".repeat(210 * 1024));
        let out_utf8 = run_replace_sub("ab中cd", &utf8_hay2, repl);
        assert_eq!(out_utf8.matches(repl).count(), 1);
        assert!(!out_utf8.contains("ab中cd"));

        // 3. 100 KiB needle (64 KiB <= needle <= 256 KiB — rolling hash, zero livelock!)
        let needle_100k = format!("BEGIN_SEC_{}_中_END_SEC", "M".repeat(100 * 1024));
        let content_100k = format!(
            "head_中_{needle_100k}_mid {secret} tail_{}",
            "T".repeat(120 * 1024)
        );
        let out_100k = run_replace_sub(&needle_100k, &content_100k, repl);
        assert_eq!(out_100k.matches(repl).count(), 1);
        assert!(!out_100k.contains("BEGIN_SEC_"));
        assert!(!out_100k.contains(secret));
        assert!(out_100k.contains("[REDACTED:API_KEY]"));
        assert!(out_100k.starts_with("head_中_[section omitted]_mid "));

        // 4. 300 KiB needle (> 256 KiB — O(1) RAM, incremental EOF tail drain, zero leak!)
        let needle_300k = format!("BIG_SEC_{}_🚀_END", "B".repeat(300 * 1024));
        let tail_300k = "Z".repeat(90 * 1024);
        let content_300k = format!("pre_{needle_300k}_post {secret} {tail_300k}");
        let out_300k = run_replace_sub(&needle_300k, &content_300k, repl);
        assert_eq!(out_300k.matches(repl).count(), 1);
        assert!(!out_300k.contains("BIG_SEC_"));
        assert!(!out_300k.contains(secret));
        assert!(out_300k.ends_with(&tail_300k));

        // 5. Rolling-hash verification budget bomb fails closed BEFORE emitting candidate match bytes
        let needle_40k = "A".repeat(40 * 1024);
        let hay_80k = "A".repeat(80 * 1024);
        let tiny_budget = VerifyBudget::new(1024); // < 40 KiB forces budget exhaustion during verify_match
        let mut src = RollingReplaceSource::new(
            hay_80k.as_bytes(),
            needle_40k.as_bytes(),
            repl,
            &tiny_budget,
        );
        let mut out_chunk = String::new();
        let err = src
            .fill(&mut out_chunk, STREAM_STRING_WINDOW_BYTES)
            .expect_err("expected ScopeLimitExceeded when verification budget exhausted");
        assert!(matches!(err, StoreError::ScopeLimitExceeded(_)));
        assert!(
            out_chunk.is_empty(),
            "must fail closed before emitting any candidate match byte"
        );
    }

    struct StringsModeHook;

    impl JsonStreamHook for StringsModeHook {
        type ObjState = bool; // true = inside content_mode object ("data")
        fn root_content_mode(&self) -> bool {
            false
        }
        fn root_state(&self, _s: &str, _obj_start: usize) -> bool {
            false
        }
        fn on_array_element(&self, state: &bool, _s: &str, _e: usize) -> ArrayElementAction<bool> {
            ArrayElementAction::Recurse(*state)
        }
        fn on_field(
            &self,
            state: &mut bool,
            key: &str,
            _s: &str,
            _val_start: usize,
        ) -> FieldAction<bool> {
            let child_cm = *state || key == "data";
            FieldAction::Recurse {
                replace_sub: None,
                content_mode: child_cm,
                child_state: child_cm,
            }
        }
        fn on_object_end(&self, _state: &bool, _first_field: bool) -> Option<Cow<'static, [u8]>> {
            None
        }
    }

    #[test]
    fn content_mode_false_skips_secret_field_and_key_rename_but_scrubs_values() {
        let sec = "sk-proj-STRINGSMODE0123456789ABCDEF";
        let line = format!(
            r#"{{"password":"PlainPass99!","{sec}":"ok","data":{{"password":"InsideSecret99!","{sec}":1}}}}"#
        );
        let mut scope = std_scope();
        scope.discover_with_hook(&line, &StringsModeHook).unwrap();
        let out = scope.scrub_line_with_hook(&line, &StringsModeHook).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        // Top-level (content_mode = false): password kept, key NOT renamed
        assert_eq!(v["password"], "PlainPass99!");
        assert_eq!(v[sec], "ok");
        // Inside "data" (content_mode = true): password redacted, key renamed
        assert_eq!(v["data"]["password"], "[REDACTED]");
        assert_eq!(v["data"]["[REDACTED:API_KEY]"], 1);
    }

    #[test]
    fn invalid_json_over_256kib_streams_escaped_and_redacted() {
        let secret = "sk-proj-INVALIDJSON0123456789ABCDEF";
        let line = format!("not json \"quoted\"\n{} {secret}", "a".repeat(270 * 1024));
        let mut scope = std_scope();
        scope.discover(&line).unwrap();
        let out = scope.scrub_line_with_hook(&line, &NoopHook).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        let s = v.as_str().unwrap();
        assert!(s.starts_with("not json \"quoted\"\n"));
        assert!(!s.contains(secret));
        assert!(s.contains("[REDACTED:API_KEY]"));
    }
}
