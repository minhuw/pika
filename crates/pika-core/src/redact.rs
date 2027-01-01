//! Pika's binding of the generic redaction engine: [`PIKA_RULES`] (the standard rules plus pika's own device tokens,
//! node credentials, owner tokens and join tickets), [`PikaOmitMemoryHook`] (zero-`Write` streaming memory-omission
//! state machine), the [`PikaScope`] newtype that every pika response scrubs through, and the free helpers bound to
//! those rules.

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::io::Write;
use std::sync::LazyLock;

use serde_json::Value;

pub use edge_store::redact::*;

use edge_store::redact::json::{
    decode_small_json_string, for_each_obj_field, json_blanks, json_end, write_json_quoted,
};

/// Maximum UTF-8 byte length for indexed `toolCallId` values across extraction (`fold/extract.rs`),
/// streaming memory omission (`redact.rs`), and DOM memory omission (`read_pin.rs`) (`Opus P2-14`).
pub const TOOL_CALL_ID_MAX_BYTES: usize = 256;

/// Truncates a decoded `toolCallId` to the exact `<= 256`-byte UTF-8 char-boundary prefix used by
/// `fold/extract.rs` when indexing `tool_calls.call_id`.
pub fn truncate_tool_call_id(id: &str) -> &str {
    if id.len() <= TOOL_CALL_ID_MAX_BYTES {
        return id;
    }
    let mut end = TOOL_CALL_ID_MAX_BYTES;
    while end > 0 && !id.is_char_boundary(end) {
        end -= 1;
    }
    &id[..end]
}

/// Legacy `v0.4.1` truncation compatibility (`Astra P1-05`):
/// In `v0.4.1`, `decode_json_string_chunk(..., 256)` stopped only once `out.len() >= 256` AFTER
/// pushing the full UTF-8 scalar straddling byte 256 (e.g., 255 ASCII + 3-byte char -> 258 bytes;
/// 255 ASCII + 4-byte char -> 259 bytes). Returns that exact historical prefix (`<= 259` bytes) so
/// pre-upgrade persisted `stream_tool_calls` rows match cleanly alongside current `<= 256`-byte IDs.
pub fn truncate_tool_call_id_legacy_v041(id: &str) -> &str {
    if id.len() <= TOOL_CALL_ID_MAX_BYTES {
        return id;
    }
    let mut end = TOOL_CALL_ID_MAX_BYTES;
    while end < id.len() && !id.is_char_boundary(end) {
        end += 1;
    }
    &id[..end]
}

/// Checks whether a decoded `toolCallId` matches `memory_calls`, tolerating BOTH current
/// `<= 256`-byte canonical truncation AND legacy `v0.4.1` `257..=259`-byte Unicode overshoot
/// truncation (`Astra P1-05`).
pub fn memory_calls_contains_id(memory_calls: &BTreeSet<String>, id: &str) -> bool {
    let canon = truncate_tool_call_id(id);
    if memory_calls.contains(canon) {
        return true;
    }
    if id.len() > TOOL_CALL_ID_MAX_BYTES {
        let legacy = truncate_tool_call_id_legacy_v041(id);
        if legacy.len() > canon.len() && memory_calls.contains(legacy) {
            return true;
        }
        if memory_calls.contains(id) {
            return true;
        }
    }
    false
}

/// Decodes a JSON string span `s[start..end]` and checks whether either its canonical `<= 256`-byte
/// prefix OR its legacy `v0.4.1` (`257..=259`-byte) Unicode-straddling prefix is present in
/// `memory_calls` (`Astra P1-05`).
pub fn memory_calls_contains_json_span(
    s: &str,
    start: usize,
    end: usize,
    memory_calls: &BTreeSet<String>,
) -> bool {
    let bytes = s.as_bytes();
    if bytes.get(start) != Some(&b'"') || end < start + 2 || bytes.get(end - 1) != Some(&b'"') {
        return false;
    }
    let inner = &bytes[start + 1..end - 1];
    let mut out = String::with_capacity(inner.len().min(TOOL_CALL_ID_MAX_BYTES + 4));
    let mut pos = 0usize;
    decode_json_string_chunk(inner, &mut pos, &mut out, TOOL_CALL_ID_MAX_BYTES);
    let canon = truncate_tool_call_id(&out);
    if memory_calls.contains(canon) {
        return true;
    }
    out.len() > canon.len() && memory_calls.contains(&out)
}

/// Decodes a JSON string span `s[start..end]` into its canonical `<= 256`-byte UTF-8 char-boundary
/// `toolCallId` prefix without failing when the raw JSON string exceeds 256 bytes (`Opus P2-14`).
pub fn decode_json_tool_call_id(s: &str, start: usize, end: usize) -> Option<String> {
    let bytes = s.as_bytes();
    if bytes.get(start) != Some(&b'"') || end < start + 2 || bytes.get(end - 1) != Some(&b'"') {
        return None;
    }
    let inner = &bytes[start + 1..end - 1];
    let mut out = String::with_capacity(inner.len().min(TOOL_CALL_ID_MAX_BYTES));
    let mut pos = 0usize;
    decode_json_string_chunk(inner, &mut pos, &mut out, TOOL_CALL_ID_MAX_BYTES);
    let keep = truncate_tool_call_id(&out).len();
    out.truncate(keep);
    Some(out)
}

const STREAM_SMALL_STRING_BYTES: usize = 256 * 1024;
/// Conservative JSON stub emitted when a line cannot be safely parsed as a JSON object while
/// memory omission is active (`RFC-010` §4.3.3 item 5).
pub const OMITTED_MEMORY_LINE_STR: &str = r#"{"omitted":"memory"}"#;
pub const OMITTED_MEMORY_LINE_JSON: &[u8] = OMITTED_MEMORY_LINE_STR.as_bytes();
use crate::arena::{ARENA_CUSTOM_TYPE, ARENA_READY_CUSTOM_TYPE};
use crate::fold::{
    CONTEXT_SNAPSHOT_CUSTOM_TYPE, MEMORY_CUSTOM_TYPE, PrivateTool, ROOM_MEMORY_CUSTOM_TYPE,
    is_arena_tool, is_memory_tool,
};
use crate::read_pin::{OMITTED_ARENA_RESULT, OMITTED_RESULT, OMITTED_SECTION};
use crate::{CoreError, CoreResult};

/// pika's own credentials, found as `API_KEY` before any generic rule.
const PIKA_TOKEN_RULES: &[TokenRule] = &[
    // device tokens (`auth::insert_token`): pika_ and 32 random bytes in lowercase hex
    TokenRule {
        kind: "API_KEY",
        pattern: r"pika_[0-9a-f]{64}",
        markers: &["pika_"],
    },
    // node credentials (`nodes::create_node`): pkn_ and 32 random bytes in unpadded base64url
    TokenRule {
        kind: "API_KEY",
        pattern: r"pkn_[A-Za-z0-9_-]{43}",
        markers: &["pkn_"],
    },
    // owner tokens (`owner_tokens`): pko_ and 32 random bytes in unpadded base64url
    TokenRule {
        kind: "API_KEY",
        pattern: r"pko_[A-Za-z0-9_-]{43}",
        markers: &["pko_"],
    },
    // phone tokens (`owner_tokens.scope = 'phone'`): pkp_ and 32 random bytes in unpadded base64url
    TokenRule {
        kind: "API_KEY",
        pattern: r"pkp_[A-Za-z0-9_-]{43}",
        markers: &["pkp_"],
    },
    // join tickets (`join_tickets`): pkt_<secret> with optional .<sha256_hex(adminSpki)>
    TokenRule {
        kind: "API_KEY",
        pattern: r"pkt_[A-Za-z0-9_-]+(?:\.[0-9a-f]{64})?",
        markers: &["pkt_"],
    },
];

/// A pika device token is lowercase hex only: `pika_v2` and `pika_config_1` at a cut's end are names.
fn pika_cut_guard(all: &str, value: &str) -> bool {
    !all.starts_with("pika_") || value.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

/// The rules every pika scope uses.
pub static PIKA_RULES: LazyLock<RuleSet> = LazyLock::new(|| {
    RuleSet::with_extra_token_rules(
        PIKA_TOKEN_RULES,
        &["pika_", "pkn_", "pko_", "pkp_", "pkt_"],
        Some(pika_cut_guard),
    )
});

static OMITTED_RESULT_ARRAY_JSON: LazyLock<Vec<u8>> = LazyLock::new(|| {
    let mut buf = Vec::new();
    buf.extend_from_slice(br#"[{"type":"text","text":"#);
    write_json_quoted(OMITTED_RESULT, &mut buf).unwrap();
    buf.extend_from_slice(b"}]");
    buf
});

static OMITTED_RESULT_FIELD_JSON: LazyLock<Vec<u8>> = LazyLock::new(|| {
    let mut buf = Vec::new();
    buf.extend_from_slice(br#""content":"#);
    buf.extend_from_slice(&OMITTED_RESULT_ARRAY_JSON);
    buf
});

static OMITTED_ARENA_RESULT_ARRAY_JSON: LazyLock<Vec<u8>> = LazyLock::new(|| {
    let mut buf = Vec::new();
    buf.extend_from_slice(br#"[{"type":"text","text":"#);
    write_json_quoted(OMITTED_ARENA_RESULT, &mut buf).unwrap();
    buf.extend_from_slice(b"}]");
    buf
});

static OMITTED_ARENA_RESULT_FIELD_JSON: LazyLock<Vec<u8>> = LazyLock::new(|| {
    let mut buf = Vec::new();
    buf.extend_from_slice(br#""content":"#);
    buf.extend_from_slice(&OMITTED_ARENA_RESULT_ARRAY_JSON);
    buf
});

static EMPTY_CALL_IDS: LazyLock<BTreeSet<String>> = LazyLock::new(BTreeSet::new);

#[inline]
fn omitted_marker_json(kind: PrivateTool) -> &'static [u8] {
    match kind {
        PrivateTool::Memory => br#"{"omitted":"memory"}"#,
        PrivateTool::Arena => br#"{"omitted":"foreman-arena"}"#,
    }
}

#[inline]
fn omitted_kv_json(kind: PrivateTool) -> &'static [u8] {
    match kind {
        PrivateTool::Memory => br#""omitted":"memory""#,
        PrivateTool::Arena => br#""omitted":"foreman-arena""#,
    }
}

#[inline]
fn omitted_data_field_json(kind: PrivateTool) -> &'static [u8] {
    match kind {
        PrivateTool::Memory => br#""data":{"omitted":"memory"}"#,
        PrivateTool::Arena => br#""data":{"omitted":"foreman-arena"}"#,
    }
}

#[inline]
fn omitted_arguments_field_json(kind: PrivateTool) -> &'static [u8] {
    match kind {
        PrivateTool::Memory => br#""arguments":{"omitted":"memory"}"#,
        PrivateTool::Arena => br#""arguments":{"omitted":"foreman-arena"}"#,
    }
}

#[inline]
fn omitted_section_quoted_json(kind: PrivateTool) -> &'static [u8] {
    match kind {
        PrivateTool::Memory => br#""[memory omitted]""#,
        PrivateTool::Arena => br#""[foreman-arena omitted]""#,
    }
}

#[inline]
fn omitted_custom_msg_end_json(
    kind: PrivateTool,
    saw_content: bool,
    saw_details: bool,
) -> Option<&'static [u8]> {
    match (kind, saw_content, saw_details) {
        (PrivateTool::Memory, false, false) => {
            Some(br#""content":"[memory omitted]","details":{"omitted":"memory"}"#)
        }
        (PrivateTool::Memory, false, true) => Some(br#""content":"[memory omitted]""#),
        (PrivateTool::Memory, true, false) => Some(br#""details":{"omitted":"memory"}"#),
        (PrivateTool::Arena, false, false) => {
            Some(br#""content":"[foreman-arena omitted]","details":{"omitted":"foreman-arena"}"#)
        }
        (PrivateTool::Arena, false, true) => Some(br#""content":"[foreman-arena omitted]""#),
        (PrivateTool::Arena, true, false) => Some(br#""details":{"omitted":"foreman-arena"}"#),
        (_, true, true) => None,
    }
}

#[inline]
fn omitted_result_array_json(kind: PrivateTool) -> &'static [u8] {
    match kind {
        PrivateTool::Memory => &OMITTED_RESULT_ARRAY_JSON,
        PrivateTool::Arena => &OMITTED_ARENA_RESULT_ARRAY_JSON,
    }
}

#[inline]
fn omitted_result_field_json(kind: PrivateTool) -> &'static [u8] {
    match kind {
        PrivateTool::Memory => &OMITTED_RESULT_FIELD_JSON,
        PrivateTool::Arena => &OMITTED_ARENA_RESULT_FIELD_JSON,
    }
}

/// Scrubs one text on its own with [`PIKA_RULES`]: borrowed back unchanged, with nothing allocated, when nothing is
/// found.
pub fn scrub_text(s: &str) -> Cow<'_, str> {
    scrub_text_with(&PIKA_RULES, s)
}

/// Scrubs text that pika stored cut at its end with [`PIKA_RULES`] (see [`scrub_cut_text_with`]).
pub fn scrub_cut_text(s: &str) -> Cow<'_, str> {
    scrub_cut_text_with(&PIKA_RULES, s)
}

/// Scrubs one piece of session content (an entry's raw line, a tool call's arguments) in a scope of its own.
pub fn scrub_content(value: &mut Value) {
    let mut scope = PikaScope::new();
    scope.content(value);
    scope.finish();
}

// ---- Pure zero-Write `PikaOmitMemoryHook` -------------------------------------------------------------------

fn classify_stream_tool_name(name: &str, include_arena: bool) -> Option<PrivateTool> {
    if is_memory_tool(name) {
        Some(PrivateTool::Memory)
    } else if include_arena && is_arena_tool(name) {
        Some(PrivateTool::Arena)
    } else {
        None
    }
}

fn classify_stream_call_id_span(
    s: &str,
    start: usize,
    end: usize,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
) -> Option<PrivateTool> {
    if memory_calls_contains_json_span(s, start, end, memory_calls) {
        Some(PrivateTool::Memory)
    } else if arena_calls.is_some_and(|ac| memory_calls_contains_json_span(s, start, end, ac)) {
        Some(PrivateTool::Arena)
    } else {
        None
    }
}

fn nested_calls_slice_private(
    s: &str,
    nc_start: usize,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
) -> Option<PrivateTool> {
    let include_arena = arena_calls.is_some();
    let mut kind: Option<PrivateTool> = None;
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
                            && let Some(k) = classify_stream_tool_name(&name, include_arena)
                        {
                            kind = PrivateTool::merge(kind, Some(k));
                            if kind == Some(PrivateTool::Memory) {
                                return false;
                            }
                        }
                        if ck == "id"
                            && let Some(k) = classify_stream_call_id_span(
                                s,
                                cs,
                                ce,
                                memory_calls,
                                arena_calls,
                            )
                        {
                            kind = PrivateTool::merge(kind, Some(k));
                            if kind == Some(PrivateTool::Memory) {
                                return false;
                            }
                        }
                        true
                    });
                    if kind == Some(PrivateTool::Memory) {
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
    kind
}

/// Locates `sections.memory`'s raw quoted string span `(svs, sve)` in `s` with zero heap allocation
/// and no `256 KiB` cap. Returns `None` when absent, non-string, or empty `""`.
fn peek_section_memory_span(s: &str, obj_start: usize) -> Option<(usize, usize)> {
    let mut span = None;
    for_each_obj_field(s, obj_start, |k, vs, _ve| {
        if k == "sections" && s.as_bytes().get(vs) == Some(&b'{') {
            for_each_obj_field(s, vs, |sk, svs, sve| {
                if sk == "memory" {
                    if s.as_bytes().get(svs) == Some(&b'"') && sve > svs + 2 {
                        span = Some((svs, sve));
                    }
                    return false;
                }
                true
            });
            return false;
        }
        true
    });
    span
}

fn classify_message_state(
    s: &str,
    msg_start: usize,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
) -> PikaObjState {
    let include_arena = arena_calls.is_some();
    let mut role: Option<String> = None;
    let mut tool_name_kind: Option<PrivateTool> = None;
    let mut tool_call_id_kind: Option<PrivateTool> = None;
    let mut nested_kind: Option<PrivateTool> = None;
    for_each_obj_field(s, msg_start, |k, vs, ve| {
        match k {
            "role" => role = decode_small_json_string(s, vs, ve, 32),
            "toolName" => {
                if let Some(name) = decode_small_json_string(s, vs, ve, 128) {
                    tool_name_kind = PrivateTool::merge(
                        tool_name_kind,
                        classify_stream_tool_name(&name, include_arena),
                    );
                }
            }
            "toolCallId" => {
                tool_call_id_kind = PrivateTool::merge(
                    tool_call_id_kind,
                    classify_stream_call_id_span(s, vs, ve, memory_calls, arena_calls),
                );
            }
            "nestedCalls" if s.as_bytes().get(vs) == Some(&b'{') => {
                nested_kind = PrivateTool::merge(
                    nested_kind,
                    nested_calls_slice_private(s, vs, memory_calls, arena_calls),
                );
            }
            "details" if s.as_bytes().get(vs) == Some(&b'{') => {
                for_each_obj_field(s, vs, |dk, dvs, _dve| {
                    if dk == "nestedCalls" && s.as_bytes().get(dvs) == Some(&b'{') {
                        nested_kind = PrivateTool::merge(
                            nested_kind,
                            nested_calls_slice_private(s, dvs, memory_calls, arena_calls),
                        );
                        if nested_kind == Some(PrivateTool::Memory) {
                            return false;
                        }
                    }
                    true
                });
            }
            _ => {}
        }
        true
    });
    match role.as_deref() {
        Some("system") => PikaObjState::OmitSectionObj {
            section_mem_span: peek_section_memory_span(s, msg_start),
        },
        Some("assistant") => PikaObjState::MessageAssistant,
        Some("toolResult") => {
            let result_kind = PrivateTool::merge(
                PrivateTool::merge(tool_name_kind, tool_call_id_kind),
                nested_kind,
            );
            match result_kind {
                Some(kind) => PikaObjState::MessageToolResultOmit {
                    kind,
                    saw_content: false,
                },
                None => PikaObjState::None,
            }
        }
        _ => PikaObjState::None,
    }
}

fn classify_omitted_assistant_tool_call(
    s: &str,
    block_start: usize,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
) -> Option<PrivateTool> {
    let include_arena = arena_calls.is_some();
    let mut is_tc = false;
    let mut kind: Option<PrivateTool> = None;
    for_each_obj_field(s, block_start, |k, vs, ve| {
        match k {
            "type" => {
                if decode_small_json_string(s, vs, ve, 32).as_deref() == Some("toolCall") {
                    is_tc = true;
                }
            }
            "name" => {
                if let Some(name) = decode_small_json_string(s, vs, ve, 128) {
                    kind = PrivateTool::merge(kind, classify_stream_tool_name(&name, include_arena));
                }
            }
            "id" => {
                kind = PrivateTool::merge(
                    kind,
                    classify_stream_call_id_span(s, vs, ve, memory_calls, arena_calls),
                );
            }
            _ => {}
        }
        true
    });
    if is_tc { kind } else { None }
}

fn classify_private_nested_call(
    s: &str,
    call_start: usize,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
) -> Option<PrivateTool> {
    let include_arena = arena_calls.is_some();
    let mut kind: Option<PrivateTool> = None;
    for_each_obj_field(s, call_start, |k, vs, ve| {
        if k == "name"
            && let Some(name) = decode_small_json_string(s, vs, ve, 128)
        {
            kind = PrivateTool::merge(kind, classify_stream_tool_name(&name, include_arena));
            if kind == Some(PrivateTool::Memory) {
                return false;
            }
        }
        if k == "id" {
            kind = PrivateTool::merge(
                kind,
                classify_stream_call_id_span(s, vs, ve, memory_calls, arena_calls),
            );
            if kind == Some(PrivateTool::Memory) {
                return false;
            }
        }
        true
    });
    kind
}

/// Per-container state machine for [`PikaOmitMemoryHook`].
#[derive(Clone, Copy, Debug, Default)]
pub enum PikaObjState {
    #[default]
    None,
    TopCustomPrivate {
        kind: PrivateTool,
        saw_data: bool,
    },
    TopCustomMessagePrivate {
        kind: PrivateTool,
        saw_content: bool,
        saw_details: bool,
    },
    TopContextSnapshot,
    TopCompaction,
    TopMessage,
    MessageAssistant,
    AssistantContentArray,
    MessageToolResultOmit {
        kind: PrivateTool,
        saw_content: bool,
    },
    DetailsWithNestedCalls {
        kind: PrivateTool,
        had_other: bool,
        saw_nc: bool,
    },
    OmitSectionObj {
        section_mem_span: Option<(usize, usize)>,
    },
    OmitSectionsMap,
    OmitSectionContentArray {
        section_mem_span: (usize, usize),
    },
    OmitSectionContentBlock {
        section_mem_span: (usize, usize),
    },
    OmitNestedCalls,
    NestedCallsArray,
    OmitCallObj {
        kind: PrivateTool,
        keep: &'static [&'static str],
        seen_mask: u8,
    },
}

/// Pure zero-`Write` [`JsonStreamHook`] implementing Pika's private payload omission rules across
/// raw session JSONL entries (matching `crate::read_pin::omit_memory` / `omit_private`).
pub struct PikaOmitMemoryHook<'a> {
    memory_calls: &'a BTreeSet<String>,
    arena_calls: Option<&'a BTreeSet<String>>,
}

impl<'a> PikaOmitMemoryHook<'a> {
    /// Memory-only omission hook (used by Owner `?omit_memory=1`).
    pub fn new(memory_calls: &'a BTreeSet<String>) -> Self {
        Self {
            memory_calls,
            arena_calls: None,
        }
    }

    /// Private omission hook omitting BOTH agent memory and Foreman Arena payloads (used by
    /// Public and Agent scopes).
    pub fn with_arena(
        memory_calls: &'a BTreeSet<String>,
        arena_calls: &'a BTreeSet<String>,
    ) -> Self {
        Self {
            memory_calls,
            arena_calls: Some(arena_calls),
        }
    }
}

/// Owned `'static` variant of [`PikaOmitMemoryHook`] for `try_unfold` pull-based streaming
/// (`RFC-009` §6.1 `4A.5`: zero borrowed lifetimes in `JsonScrubCursor<OwnedPikaOmitMemoryHook>`).
#[derive(Clone, Debug, Default)]
pub struct OwnedPikaOmitMemoryHook {
    memory_calls: std::sync::Arc<BTreeSet<String>>,
    arena_calls: Option<std::sync::Arc<BTreeSet<String>>>,
}

impl OwnedPikaOmitMemoryHook {
    /// Memory-only owned hook (used by Owner `?omit_memory=1`).
    pub fn new(memory_calls: std::sync::Arc<BTreeSet<String>>) -> Self {
        Self {
            memory_calls,
            arena_calls: None,
        }
    }

    /// Private owned hook omitting BOTH agent memory and Foreman Arena payloads.
    pub fn with_arena(
        memory_calls: std::sync::Arc<BTreeSet<String>>,
        arena_calls: std::sync::Arc<BTreeSet<String>>,
    ) -> Self {
        Self {
            memory_calls,
            arena_calls: Some(arena_calls),
        }
    }

    fn as_borrowed(&self) -> PikaOmitMemoryHook<'_> {
        match &self.arena_calls {
            Some(ac) => PikaOmitMemoryHook::with_arena(&self.memory_calls, ac),
            None => PikaOmitMemoryHook::new(&self.memory_calls),
        }
    }
}

impl JsonStreamHook for OwnedPikaOmitMemoryHook {
    type ObjState = PikaObjState;

    fn root_state(&self, s: &str, obj_start: usize) -> Self::ObjState {
        self.as_borrowed().root_state(s, obj_start)
    }

    fn on_object_start(&self, state: &Self::ObjState) -> Option<Cow<'static, [u8]>> {
        self.as_borrowed().on_object_start(state)
    }

    fn on_array_element(
        &self,
        state: &Self::ObjState,
        s: &str,
        elem_start: usize,
    ) -> ArrayElementAction<Self::ObjState> {
        self.as_borrowed().on_array_element(state, s, elem_start)
    }

    fn on_field(
        &self,
        state: &mut Self::ObjState,
        key: &str,
        s: &str,
        val_start: usize,
    ) -> FieldAction<Self::ObjState> {
        self.as_borrowed().on_field(state, key, s, val_start)
    }

    fn on_object_end(
        &self,
        state: &Self::ObjState,
        first_field: bool,
    ) -> Option<Cow<'static, [u8]>> {
        self.as_borrowed().on_object_end(state, first_field)
    }

    fn on_invalid_json(&self, line: &str) -> Option<Cow<'static, [u8]>> {
        self.as_borrowed().on_invalid_json(line)
    }

    fn on_non_object_root(&self, line: &str) -> Option<Cow<'static, [u8]>> {
        self.as_borrowed().on_non_object_root(line)
    }
}

impl JsonStreamHook for PikaOmitMemoryHook<'_> {
    type ObjState = PikaObjState;

    fn root_state(&self, s: &str, obj_start: usize) -> Self::ObjState {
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
        let include_arena = self.arena_calls.is_some();
        match (ty.as_deref(), custom_ty.as_deref()) {
            (Some("custom"), Some(MEMORY_CUSTOM_TYPE)) => PikaObjState::TopCustomPrivate {
                kind: PrivateTool::Memory,
                saw_data: false,
            },
            (Some("custom"), Some(ARENA_CUSTOM_TYPE)) if include_arena => {
                PikaObjState::TopCustomPrivate {
                    kind: PrivateTool::Arena,
                    saw_data: false,
                }
            }
            (Some("custom_message"), Some(ROOM_MEMORY_CUSTOM_TYPE)) => {
                PikaObjState::TopCustomMessagePrivate {
                    kind: PrivateTool::Memory,
                    saw_content: false,
                    saw_details: false,
                }
            }
            (Some("custom_message"), Some(ARENA_READY_CUSTOM_TYPE)) if include_arena => {
                PikaObjState::TopCustomMessagePrivate {
                    kind: PrivateTool::Arena,
                    saw_content: false,
                    saw_details: false,
                }
            }
            (Some("custom"), Some(CONTEXT_SNAPSHOT_CUSTOM_TYPE)) => {
                PikaObjState::TopContextSnapshot
            }
            (Some("compaction"), _) => PikaObjState::TopCompaction,
            (Some("message"), _) => PikaObjState::TopMessage,
            _ => PikaObjState::None,
        }
    }

    fn on_object_start(&self, state: &Self::ObjState) -> Option<Cow<'static, [u8]>> {
        match state {
            PikaObjState::DetailsWithNestedCalls {
                kind,
                had_other: true,
                ..
            } => Some(Cow::Borrowed(omitted_kv_json(*kind))),
            _ => None,
        }
    }

    fn on_array_element(
        &self,
        state: &Self::ObjState,
        s: &str,
        elem_start: usize,
    ) -> ArrayElementAction<Self::ObjState> {
        let is_obj = s.as_bytes().get(elem_start) == Some(&b'{');
        match state {
            PikaObjState::AssistantContentArray => {
                if is_obj
                    && let Some(kind) = classify_omitted_assistant_tool_call(
                        s,
                        elem_start,
                        self.memory_calls,
                        self.arena_calls,
                    )
                {
                    ArrayElementAction::Recurse(PikaObjState::OmitCallObj {
                        kind,
                        keep: &["type", "id", "name"],
                        seen_mask: 0,
                    })
                } else {
                    ArrayElementAction::Recurse(PikaObjState::None)
                }
            }
            PikaObjState::NestedCallsArray => {
                if is_obj
                    && let Some(kind) = classify_private_nested_call(
                        s,
                        elem_start,
                        self.memory_calls,
                        self.arena_calls,
                    )
                {
                    ArrayElementAction::Recurse(PikaObjState::OmitCallObj {
                        kind,
                        keep: &["id", "name", "status", "durationMs"],
                        seen_mask: 0,
                    })
                } else {
                    ArrayElementAction::Recurse(PikaObjState::None)
                }
            }
            PikaObjState::OmitSectionContentArray { section_mem_span } => {
                if is_obj {
                    ArrayElementAction::Recurse(PikaObjState::OmitSectionContentBlock {
                        section_mem_span: *section_mem_span,
                    })
                } else {
                    ArrayElementAction::Recurse(PikaObjState::None)
                }
            }
            _ => ArrayElementAction::Recurse(PikaObjState::None),
        }
    }

    fn on_field(
        &self,
        state: &mut Self::ObjState,
        key: &str,
        s: &str,
        val_start: usize,
    ) -> FieldAction<Self::ObjState> {
        let val_first = s.as_bytes().get(val_start).copied();
        match state {
            PikaObjState::TopCustomPrivate { kind, saw_data } if key == "data" => {
                if *saw_data {
                    FieldAction::OmitField
                } else {
                    *saw_data = true;
                    FieldAction::ReplaceLiteral(Cow::Borrowed(omitted_marker_json(*kind)))
                }
            }
            PikaObjState::TopCustomMessagePrivate {
                kind, saw_content, ..
            } if key == "content" => {
                if *saw_content {
                    FieldAction::OmitField
                } else {
                    *saw_content = true;
                    FieldAction::ReplaceLiteral(Cow::Borrowed(omitted_section_quoted_json(*kind)))
                }
            }
            PikaObjState::TopCustomMessagePrivate {
                kind, saw_details, ..
            } if key == "details" => {
                if *saw_details {
                    FieldAction::OmitField
                } else {
                    *saw_details = true;
                    FieldAction::ReplaceLiteral(Cow::Borrowed(omitted_marker_json(*kind)))
                }
            }
            PikaObjState::TopContextSnapshot if key == "data" && val_first == Some(b'{') => {
                FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: PikaObjState::OmitSectionObj {
                        section_mem_span: peek_section_memory_span(s, val_start),
                    },
                }
            }
            PikaObjState::TopCompaction if key == "systemMessage" && val_first == Some(b'{') => {
                FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: PikaObjState::OmitSectionObj {
                        section_mem_span: peek_section_memory_span(s, val_start),
                    },
                }
            }
            PikaObjState::TopMessage if key == "message" && val_first == Some(b'{') => {
                FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: classify_message_state(
                        s,
                        val_start,
                        self.memory_calls,
                        self.arena_calls,
                    ),
                }
            }
            PikaObjState::MessageAssistant if key == "content" && val_first == Some(b'[') => {
                FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: PikaObjState::AssistantContentArray,
                }
            }
            PikaObjState::MessageToolResultOmit { kind, saw_content } if key == "content" => {
                if *saw_content {
                    FieldAction::OmitField
                } else {
                    *saw_content = true;
                    FieldAction::ReplaceLiteral(Cow::Borrowed(omitted_result_array_json(*kind)))
                }
            }
            PikaObjState::MessageToolResultOmit { kind, .. } if key == "details" => {
                if val_first == Some(b'{') {
                    let mut has_nc = false;
                    let mut had_other = false;
                    for_each_obj_field(s, val_start, |dk, _, _| {
                        if dk == "nestedCalls" {
                            has_nc = true;
                        } else {
                            had_other = true;
                        }
                        !(has_nc && had_other)
                    });
                    if has_nc {
                        return FieldAction::Recurse {
                            replace_sub: None,
                            content_mode: true,
                            child_state: PikaObjState::DetailsWithNestedCalls {
                                kind: *kind,
                                had_other,
                                saw_nc: false,
                            },
                        };
                    }
                }
                FieldAction::ReplaceLiteral(Cow::Borrowed(omitted_marker_json(*kind)))
            }
            PikaObjState::MessageToolResultOmit { .. }
                if key == "nestedCalls" && val_first == Some(b'{') =>
            {
                FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: PikaObjState::OmitNestedCalls,
                }
            }
            PikaObjState::DetailsWithNestedCalls { saw_nc, .. } => {
                if key == "nestedCalls" && !*saw_nc {
                    *saw_nc = true;
                    let child_state = if val_first == Some(b'{') {
                        PikaObjState::OmitNestedCalls
                    } else {
                        PikaObjState::None
                    };
                    FieldAction::Recurse {
                        replace_sub: None,
                        content_mode: true,
                        child_state,
                    }
                } else {
                    FieldAction::OmitField
                }
            }
            PikaObjState::OmitSectionObj { section_mem_span } => match (key, val_first) {
                ("sections", Some(b'{')) => FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: PikaObjState::OmitSectionsMap,
                },
                ("content", Some(b'"')) => FieldAction::Recurse {
                    replace_sub: section_mem_span.map(|(svs, sve)| (svs, sve, OMITTED_SECTION)),
                    content_mode: true,
                    child_state: PikaObjState::None,
                },
                ("content", Some(b'[')) => {
                    let child_state = match *section_mem_span {
                        Some(span) => PikaObjState::OmitSectionContentArray {
                            section_mem_span: span,
                        },
                        None => PikaObjState::None,
                    };
                    FieldAction::Recurse {
                        replace_sub: None,
                        content_mode: true,
                        child_state,
                    }
                }
                _ => FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: PikaObjState::None,
                },
            },
            PikaObjState::OmitSectionsMap if key == "memory" && val_first != Some(b'n') => {
                FieldAction::ReplaceLiteral(Cow::Borrowed(br#"{"omitted":"memory"}"#))
            }
            PikaObjState::OmitSectionContentBlock { section_mem_span }
                if key == "text" && val_first == Some(b'"') =>
            {
                FieldAction::Recurse {
                    replace_sub: Some((section_mem_span.0, section_mem_span.1, OMITTED_SECTION)),
                    content_mode: true,
                    child_state: PikaObjState::None,
                }
            }
            PikaObjState::OmitNestedCalls if key == "calls" && val_first == Some(b'[') => {
                FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: PikaObjState::NestedCallsArray,
                }
            }
            PikaObjState::OmitCallObj {
                keep, seen_mask, ..
            } => {
                if let Some(idx) = keep.iter().position(|&k| k == key) {
                    let bit = 1u8 << idx;
                    if (*seen_mask & bit) == 0 {
                        *seen_mask |= bit;
                        return FieldAction::Recurse {
                            replace_sub: None,
                            content_mode: true,
                            child_state: PikaObjState::None,
                        };
                    }
                }
                FieldAction::OmitField
            }
            _ => FieldAction::Recurse {
                replace_sub: None,
                content_mode: true,
                child_state: PikaObjState::None,
            },
        }
    }

    fn on_object_end(
        &self,
        state: &Self::ObjState,
        _first_field: bool,
    ) -> Option<Cow<'static, [u8]>> {
        match state {
            PikaObjState::TopCustomPrivate {
                kind,
                saw_data: false,
            } => Some(Cow::Borrowed(omitted_data_field_json(*kind))),
            PikaObjState::TopCustomMessagePrivate {
                kind,
                saw_content,
                saw_details,
            } => omitted_custom_msg_end_json(*kind, *saw_content, *saw_details).map(Cow::Borrowed),
            PikaObjState::MessageToolResultOmit {
                kind,
                saw_content: false,
            } => Some(Cow::Borrowed(omitted_result_field_json(*kind))),
            PikaObjState::OmitCallObj { kind, .. } => {
                Some(Cow::Borrowed(omitted_arguments_field_json(*kind)))
            }
            _ => None,
        }
    }

    fn on_invalid_json(&self, _line: &str) -> Option<Cow<'static, [u8]>> {
        Some(Cow::Borrowed(OMITTED_MEMORY_LINE_JSON))
    }

    fn on_non_object_root(&self, _line: &str) -> Option<Cow<'static, [u8]>> {
        Some(Cow::Borrowed(OMITTED_MEMORY_LINE_JSON))
    }
}

/// Per-container state machine for [`HerderEventHook`] (`RFC-009` §6.1 `4A.5`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum HerderObjState {
    /// Top-level Herder event JSON object: `"data"` and `"args"` enter `InContent` (`content_mode: true`),
    /// all other fields enter `InStrings` (`content_mode: false`).
    Root,
    /// Inside top-level `"data"` or `"args"`: full content mode (`content_mode: true`).
    InContent,
    /// Non-object roots and all non-`"data"`/`"args"` fields & their descendants: strings-only mode
    /// (`content_mode: false`, so `>= 16`-char alphanumeric `"key"` values are neither learned nor redacted).
    #[default]
    InStrings,
}

/// Pure zero-`Write` [`JsonStreamHook`] for Herder run journal events (`RFC-009` §6.1 `4A.5`).
#[derive(Clone, Copy, Debug, Default)]
pub struct HerderEventHook;

impl JsonStreamHook for HerderEventHook {
    type ObjState = HerderObjState;

    fn root_content_mode(&self) -> bool {
        false
    }

    fn root_state(&self, _s: &str, _obj_start: usize) -> Self::ObjState {
        HerderObjState::Root
    }

    fn on_array_element(
        &self,
        state: &Self::ObjState,
        _s: &str,
        _elem_start: usize,
    ) -> ArrayElementAction<Self::ObjState> {
        match state {
            HerderObjState::InContent => ArrayElementAction::Recurse(HerderObjState::InContent),
            HerderObjState::Root | HerderObjState::InStrings => {
                ArrayElementAction::Recurse(HerderObjState::InStrings)
            }
        }
    }

    fn on_field(
        &self,
        state: &mut Self::ObjState,
        key: &str,
        _s: &str,
        _val_start: usize,
    ) -> FieldAction<Self::ObjState> {
        match state {
            HerderObjState::Root if key == "data" || key == "args" => FieldAction::Recurse {
                replace_sub: None,
                content_mode: true,
                child_state: HerderObjState::InContent,
            },
            HerderObjState::InContent => FieldAction::Recurse {
                replace_sub: None,
                content_mode: true,
                child_state: HerderObjState::InContent,
            },
            _ => FieldAction::Recurse {
                replace_sub: None,
                content_mode: false,
                child_state: HerderObjState::InStrings,
            },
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

/// Applies ONLY [`PikaOmitMemoryHook`] + lone-surrogate normalization to `line` without scrubbing
/// secrets (used by Owner `?omit_memory=1` so Owner credentials are never silently redacted).
/// Malformed or non-object JSON lines fail closed to [`OMITTED_MEMORY_LINE_STR`].
pub fn omit_memory_line_streaming<W: Write>(
    line: &str,
    memory_calls: &BTreeSet<String>,
    out: &mut W,
) -> CoreResult<()> {
    let hook = PikaOmitMemoryHook::new(memory_calls);
    apply_json_hook_only_streaming(line, &hook, out).map_err(CoreError::from)
}

/// Produces a bounded `<= max_bytes` UTF-8 preview string with uniform [`PikaOmitMemoryHook`]
/// memory omission (`RFC-010` §4.3.3 item 5). When `scope` is `Some`, also applies secret
/// scrubbing (`Public` / `Agent` scope); when `scope` is `None`, runs `hook_only` (Owner
/// `?omit_memory=1` `> 8,192`-token previews). Malformed or non-object lines fail closed to
/// [`OMITTED_MEMORY_LINE_STR`] instead of leaking raw memory content.
pub fn omit_memory_preview_bounded(
    text: &str,
    memory_calls: &BTreeSet<String>,
    scope: Option<&PikaScope<'_>>,
    max_bytes: usize,
) -> CoreResult<String> {
    omit_private_preview_bounded(text, memory_calls, None, scope, max_bytes)
}

/// Same as [`omit_memory_preview_bounded`], optionally also omitting Foreman Arena payloads when
/// `arena_calls` is `Some` (Public and Agent scopes).
pub fn omit_private_preview_bounded(
    text: &str,
    memory_calls: &BTreeSet<String>,
    arena_calls: Option<&BTreeSet<String>>,
    scope: Option<&PikaScope<'_>>,
    max_bytes: usize,
) -> CoreResult<String> {
    let hook = match arena_calls {
        Some(ac) => PikaOmitMemoryHook::with_arena(memory_calls, ac),
        None => PikaOmitMemoryHook::new(memory_calls),
    };
    let mut cursor = match scope {
        Some(sc) => sc.new_json_scrub_cursor(text, &hook, true),
        None => JsonScrubCursor::new_hook_only(text, &hook),
    };
    let mut preview_bytes =
        Vec::with_capacity(max_bytes.min(text.len().max(OMITTED_MEMORY_LINE_JSON.len())));
    while preview_bytes.len() < max_bytes {
        let want = (max_bytes - preview_bytes.len()).max(4096);
        let chunk_opt = match scope {
            Some(sc) => sc.next_json_scrub_chunk(&mut cursor, text, &hook, want),
            None => cursor
                .next_chunk_hook_only(text, &hook, want)
                .map_err(CoreError::from)?,
        };
        let Some(chunk) = chunk_opt else {
            break;
        };
        let take = chunk.len().min(max_bytes - preview_bytes.len());
        preview_bytes.extend_from_slice(&chunk[..take]);
    }
    let valid_len = match std::str::from_utf8(&preview_bytes) {
        Ok(s) => s.len(),
        Err(e) => e.valid_up_to(),
    };
    preview_bytes.truncate(valid_len);
    String::from_utf8(preview_bytes).map_err(|e| CoreError::Internal(e.into()))
}

// ---- `PikaScope` newtype ------------------------------------------------------------------------------------

/// One pika response's scrubbing: a [`Scope`] bound to [`PIKA_RULES`], with pika's memory omission on raw lines.
pub struct PikaScope<'a>(Scope<'a>);

impl Default for PikaScope<'_> {
    fn default() -> Self {
        Self::new()
    }
}

impl<'a> PikaScope<'a> {
    pub fn new() -> Self {
        Self(Scope::with_rules(&PIKA_RULES))
    }

    /// The generic scope underneath.
    pub fn as_scope(&self) -> &Scope<'a> {
        &self.0
    }

    /// The generic scope underneath, for discovery through engine APIs that take a [`Scope`].
    pub fn as_scope_mut(&mut self) -> &mut Scope<'a> {
        &mut self.0
    }

    /// See [`Scope::text`].
    pub fn text(&mut self, s: &'a mut String) {
        self.0.text(s)
    }

    /// See [`Scope::cut_text`].
    pub fn cut_text(&mut self, s: &'a mut String, max: usize) {
        self.0.cut_text(s, max)
    }

    /// See [`Scope::maybe_cut_text`].
    pub fn maybe_cut_text(&mut self, s: &'a mut String, cut: bool) {
        self.0.maybe_cut_text(s, cut)
    }

    /// See [`Scope::content`].
    pub fn content(&mut self, value: &'a mut Value) {
        self.0.content(value)
    }

    /// See [`Scope::strings`].
    pub fn strings(&mut self, value: &'a mut Value) {
        self.0.strings(value)
    }

    /// See [`Scope::finish`].
    pub fn finish(self) {
        self.0.finish()
    }

    /// See [`Scope::known_bytes`].
    pub fn known_bytes(&self) -> usize {
        self.0.known_bytes()
    }

    /// See [`Scope::discover_text`].
    pub fn discover_text(&mut self, s: &str) {
        self.0.discover_text(s)
    }

    /// Pass-1 discovery over one raw JSONL line using [`NoopHook`]. Memory blocks are read like
    /// everything else, so a secret inside an omitted block that is echoed elsewhere is still
    /// learned and replaced in Pass 2.
    pub fn discover(&mut self, line: &str) {
        self.0.discover_with_hook(line, &NoopHook)
    }

    /// Pass-1 discovery over one raw JSONL line with a custom [`JsonStreamHook`].
    pub fn discover_with_hook<H: JsonStreamHook>(&mut self, line: &str, hook: &H) {
        self.0.discover_with_hook(line, hook)
    }

    /// See [`Scope::apply_text`].
    pub fn apply_text<'b>(&self, s: &'b str) -> Cow<'b, str> {
        self.0.apply_text(s)
    }

    /// See [`Scope::apply_maybe_cut_text`].
    pub fn apply_maybe_cut_text<'b>(&self, s: &'b str, cut: bool) -> Cow<'b, str> {
        self.0.apply_maybe_cut_text(s, cut)
    }

    /// See [`Scope::apply_value`].
    pub fn apply_value(&self, value: &mut Value) {
        self.0.apply_value(value)
    }

    /// Zero-DOM Pass-2 streaming redaction of one raw JSONL line into `out` with a custom hook.
    pub fn scrub_line_streaming_with_hook<H: JsonStreamHook, W: Write>(
        &self,
        line: &str,
        hook: &H,
        out: &mut W,
    ) -> CoreResult<()> {
        self.0.scrub_line_streaming_with_hook(line, hook, out).map_err(CoreError::from)
    }

    /// Pass-2 convenience redaction with a custom hook returning an owned `String`.
    pub fn scrub_line_with_hook<H: JsonStreamHook>(
        &self,
        line: &str,
        hook: &H,
    ) -> CoreResult<String> {
        self.0.scrub_line_with_hook(line, hook).map_err(CoreError::from)
    }

    /// Zero-DOM Pass-2 streaming redaction of one raw JSONL line into `out`, applying pika's
    /// private payload omission (`memory_calls` + direct Arena), secret-field redaction,
    /// collision-free key renaming and the scope's learned echoes.
    pub fn scrub_line_streaming<W: Write>(
        &self,
        line: &str,
        memory_calls: &BTreeSet<String>,
        out: &mut W,
    ) -> CoreResult<()> {
        self.scrub_line_streaming_private(line, memory_calls, &EMPTY_CALL_IDS, out)
    }

    /// Zero-DOM Pass-2 streaming redaction of one raw JSONL line into `out`, omitting both memory
    /// and Foreman Arena payloads (direct and nested via `arena_calls`).
    pub fn scrub_line_streaming_private<W: Write>(
        &self,
        line: &str,
        memory_calls: &BTreeSet<String>,
        arena_calls: &BTreeSet<String>,
        out: &mut W,
    ) -> CoreResult<()> {
        let hook = PikaOmitMemoryHook::with_arena(memory_calls, arena_calls);
        self.0
            .scrub_line_streaming_with_hook(line, &hook, out)
            .map_err(CoreError::from)
    }

    /// Pass-2 convenience redaction returning an owned `String`.
    pub fn scrub_line(&self, line: &str, memory_calls: &BTreeSet<String>) -> CoreResult<String> {
        self.scrub_line_private(line, memory_calls, &EMPTY_CALL_IDS)
    }

    /// Pass-2 convenience redaction returning an owned `String`, omitting both memory and Foreman
    /// Arena payloads (direct and nested via `arena_calls`).
    pub fn scrub_line_private(
        &self,
        line: &str,
        memory_calls: &BTreeSet<String>,
        arena_calls: &BTreeSet<String>,
    ) -> CoreResult<String> {
        let mut buf = Vec::with_capacity(line.len().min(STREAM_SMALL_STRING_BYTES));
        self.scrub_line_streaming_private(line, memory_calls, arena_calls, &mut buf)?;
        String::from_utf8(buf).map_err(|e| CoreError::Internal(e.into()))
    }

    /// See [`Scope::scrub_text_windowed_prefix`].
    pub fn scrub_text_windowed_prefix(
        &self,
        full: &str,
        max_chars: usize,
        strip_marker: Option<&str>,
        one_line: bool,
    ) -> String {
        self.0
            .scrub_text_windowed_prefix(full, max_chars, strip_marker, one_line)
    }

    /// See [`Scope::new_plain_text_escape_cursor`].
    pub fn new_plain_text_escape_cursor(&self, scrub_secrets: bool) -> PlainTextJsonEscapeCursor {
        self.0.new_plain_text_escape_cursor(scrub_secrets)
    }

    /// Polls [`PlainTextJsonEscapeCursor::next_chunk`] against this [`PikaScope`].
    pub fn next_plain_text_escape_chunk(
        &self,
        cursor: &mut PlainTextJsonEscapeCursor,
        input: &str,
        max_bytes: usize,
    ) -> Option<Vec<u8>> {
        cursor.next_chunk(input, &self.0, max_bytes)
    }

    /// See [`Scope::new_json_scrub_cursor`].
    pub fn new_json_scrub_cursor<H: JsonStreamHook>(
        &self,
        line: &str,
        hook: &H,
        scrub_secrets: bool,
    ) -> JsonScrubCursor<H> {
        self.0.new_json_scrub_cursor(line, hook, scrub_secrets)
    }

    /// Polls [`JsonScrubCursor::next_chunk`] against this [`PikaScope`].
    pub fn next_json_scrub_chunk<H: JsonStreamHook>(
        &self,
        cursor: &mut JsonScrubCursor<H>,
        line: &str,
        hook: &H,
        max_bytes: usize,
    ) -> Option<Vec<u8>> {
        cursor.next_chunk(line, &self.0, hook, max_bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    

    #[test]
    fn ruleset_precedence_pko_in_authorization_stays_api_key_while_standard_uses_token() {
        let token = format!("pko_{}", "AbCdEf0123_-".repeat(3) + "XyZ9876");
        let input = format!("Authorization: Bearer {token} done");
        // PIKA_RULES inserts pko_ BEFORE generic Authorization: Bearer -> [REDACTED:API_KEY]
        assert_eq!(scrub_text(&input), "Authorization: Bearer [REDACTED:API_KEY] done");
        // Standard RuleSet has no pko_ rule -> generic Authorization: Bearer -> [REDACTED:TOKEN]
        static STD: LazyLock<RuleSet> = LazyLock::new(RuleSet::standard);
        assert_eq!(
            scrub_text_with(&STD, &input),
            "Authorization: Bearer [REDACTED:TOKEN] done"
        );
    }

    #[test]
    fn array_content_section_memory_omission_and_nested_calls_seen_mask_parity() {
        let mem_calls: BTreeSet<String> = ["tc-mem-1".to_owned()].into_iter().collect();

        // System message with array content: [{"type":"text","text":"..."}]
        let sys_arr = r#"{"type":"message","message":{"role":"system","sections":{"memory":"SECRET_MEM_BLOCK"},"content":[{"type":"text","text":"before SECRET_MEM_BLOCK after"},{"type":"text","text":"unchanged"}]}}"#;
        let mut scope = PikaScope::new();
        scope.discover(sys_arr);
        let streamed = scope.scrub_line(sys_arr, &mem_calls).unwrap();
        let streamed_val: Value = serde_json::from_str(&streamed).unwrap();
        let mut expected_val: Value = serde_json::from_str(sys_arr).unwrap();
        crate::read_pin::omit_memory(&mut expected_val, &mem_calls);
        scope.apply_value(&mut expected_val);
        assert_eq!(streamed_val, expected_val);
        assert!(streamed.contains(OMITTED_SECTION));
        assert!(!streamed.contains("SECRET_MEM_BLOCK"));

        // Assistant toolCall with duplicate kept keys exercises OmitCallObj 4-bit seen_mask
        let dup_call = r#"{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"tc-mem-1","name":"bash","id":"tc-dup","name":"other","arguments":{"cmd":"secret"},"extra":42}]}}"#;
        let mut scope2 = PikaScope::new();
        scope2.discover(dup_call);
        let out_dup = scope2.scrub_line(dup_call, &mem_calls).unwrap();
        // Kept keys appear only once (first-wins) and extra/arguments are omitted/replaced
        assert_eq!(out_dup.matches(r#""id":"#).count(), 1, "out={out_dup}");
        assert_eq!(out_dup.matches(r#""name":"#).count(), 1, "out={out_dup}");
        assert!(!out_dup.contains("tc-dup"));
        assert!(!out_dup.contains(r#""extra""#));
        assert!(out_dup.contains(r#""arguments":{"omitted":"memory"}"#));

        // Details with ONLY nestedCalls (had_other = false) vs with extra keys (had_other = true)
        let nc_only = r#"{"type":"message","message":{"role":"toolResult","toolName":"bash","content":"secret","details":{"nestedCalls":{"calls":[{"id":"c1","name":"memory_read","status":"ok","durationMs":12,"arguments":{"q":"priv"},"extra":1},{"id":"c2","name":"read","status":"ok","arguments":{"p":"a.rs"}}]}}}}"#;
        let mut scope3 = PikaScope::new();
        scope3.discover(nc_only);
        let out_nc = scope3.scrub_line(nc_only, &mem_calls).unwrap();
        let v_nc: Value = serde_json::from_str(&out_nc).unwrap();
        let mut exp_nc: Value = serde_json::from_str(nc_only).unwrap();
        crate::read_pin::omit_memory(&mut exp_nc, &mem_calls);
        scope3.apply_value(&mut exp_nc);
        assert_eq!(v_nc, exp_nc);
    }

    #[test]
    fn hook_only_omits_memory_without_redacting_owner_secrets() {
        let mem_calls: BTreeSet<String> = ["tc-mem-1".to_owned()].into_iter().collect();
        let secret = "sk-proj-OWNERSECRET0123456789ABCDEF";
        let big_pad = "x".repeat(300 * 1024);

        // 1. System message with > 256 KiB content containing both memory section and Owner secret
        let sys_line = format!(
            r#"{{"type":"message","message":{{"role":"system","sections":{{"memory":"MEM_TEXT_12345"}},"content":"{big_pad} MEM_TEXT_12345 {secret}","password":"OwnerPlainPassword99"}}}}"#
        );
        let mut out = Vec::new();
        omit_memory_line_streaming(&sys_line, &mem_calls, &mut out).unwrap();
        let out_str = String::from_utf8(out).unwrap();
        let v: Value = serde_json::from_str(&out_str).unwrap();
        assert_eq!(v["message"]["sections"]["memory"], serde_json::json!({"omitted": "memory"}));
        assert_eq!(v["message"]["password"], "OwnerPlainPassword99");
        let content = v["message"]["content"].as_str().unwrap();
        assert!(content.contains(OMITTED_SECTION));
        assert!(!content.contains("MEM_TEXT_12345"));
        assert!(content.contains(secret), "owner secret must be preserved in hook_only mode");

        // 2. Invalid JSON with > 256 KiB payload: fails closed to conservative omitted stub
        //    (`RFC-010` §4.3.3 item 5) so malformed lines can never leak memory content.
        let raw_non_json = format!("not json {big_pad} {secret}");
        let mut out2 = Vec::new();
        omit_memory_line_streaming(&raw_non_json, &mem_calls, &mut out2).unwrap();
        let v2: Value = serde_json::from_slice(&out2).unwrap();
        assert_eq!(v2, serde_json::json!({"omitted": "memory"}));
    }

    #[test]
    fn pass1_discovers_secrets_inside_omitted_memory_for_pass2_echo_redaction() {
        let mem_calls: BTreeSet<String> = ["tc-mem-1".to_owned()].into_iter().collect();
        let secret = "MyOmittedMemSecret98765";
        let mem_line = format!(
            r#"{{"type":"custom","customType":"{MEMORY_CUSTOM_TYPE}","data":{{"password":"{secret}"}}}}"#
        );
        let echo_line = format!(
            r#"{{"type":"message","message":{{"role":"assistant","content":[{{"type":"text","text":"echoed {secret} here"}}]}}}}"#
        );
        let mut scope = PikaScope::new();
        scope.discover(&mem_line);
        scope.discover(&echo_line);
        let out_mem = scope.scrub_line(&mem_line, &mem_calls).unwrap();
        assert!(out_mem.contains(r#""data":{"omitted":"memory"}"#));
        let out_echo = scope.scrub_line(&echo_line, &mem_calls).unwrap();
        assert!(!out_echo.contains(secret));
        assert!(out_echo.contains("[REDACTED:SECRET]"));
    }

    #[test]
    fn scrub_text_and_scope_cap_collected_values_without_failing() {
        // Build enough distinct secrets across multiple strings to reach MAX_SCOPE_BYTES (2 MiB)
        let mut scope = PikaScope::new();
        let first = "sk-proj-00000001ABCDEFGHIJKLMNOPQRSTUV";
        let mut target = format!("echo {first}");
        let mut first_src = format!("secret={first}");
        scope.text(&mut target);
        scope.text(&mut first_src);
        let mut bufs: Vec<String> = (0..16u32)
            .map(|chunk| {
                let mut s = String::with_capacity(200 * 1024);
                for j in 0..3_000u32 {
                    use std::fmt::Write;
                    let i = chunk * 3_000 + j + 2;
                    let _ = writeln!(&mut s, "sk-proj-{i:08}ABCDEFGHIJKLMNOPQRSTUV");
                }
                s
            })
            .collect();
        for buf in &mut bufs {
            scope.text(buf);
        }
        assert!(scope.known_bytes() <= MAX_SCOPE_BYTES);
        scope.finish();
        assert_eq!(target, "echo [REDACTED:API_KEY]");
        assert!(!bufs[0].contains("sk-proj-"));
        assert!(!scrub_text(&format!("key={first}")).contains(first));
    }

    #[test]
    fn pko_owner_tokens_full_cut_echo_and_negatives() {
        const { assert!(RULES_VERSION == 21) };

        let token = format!("pko_{}", "AbCdEf0123_-".repeat(3) + "XyZ9876");
        assert_eq!(token.len(), 47);

        let input = format!("Authorization: Bearer {token} done");
        let scrubbed = scrub_text(&input);
        assert!(!scrubbed.contains(&token));
        assert!(scrubbed.contains("[REDACTED:API_KEY]"));

        let mut json_val =
            serde_json::json!({ "header": format!("Bearer {token}"), "note": "ok" });
        let mut echo_text = format!("seen {token} earlier");
        let mut scope = PikaScope::new();
        scope.content(&mut json_val);
        scope.text(&mut echo_text);
        scope.finish();
        assert!(!json_val.to_string().contains(&token));
        assert_eq!(echo_text, "seen [REDACTED:API_KEY] earlier");

        let short = format!("pko_{}", "A".repeat(42));
        let long = format!("pko_{}", "A".repeat(44));
        let prefixed = format!("my_{token}");
        let suffixed = format!("{token}_extra");
        let bad_char = format!("pko_{}+{}", "A".repeat(20), "B".repeat(22));
        for unchanged in ["pko_foo", &short, &long, &prefixed, &suffixed, &bad_char] {
            assert_eq!(scrub_text(unchanged), unchanged, "should not match {unchanged}");
        }

        assert_eq!(
            scrub_cut_text("token is pko_AbCd0123"),
            "token is [REDACTED:API_KEY]"
        );
        assert_eq!(
            scrub_cut_text("token is pko_FAKE01"),
            "token is [REDACTED:API_KEY]"
        );
        assert_eq!(scrub_cut_text("token is pko_foo"), "token is pko_foo");
        assert_eq!(
            scrub_cut_text("token is my_pko_AbCd0123"),
            "token is my_pko_AbCd0123"
        );

        let mut cut_str = "prefix pko_AbCd012345".to_owned();
        let mut sibling = "later pko_AbCd012345 in prose".to_owned();
        let mut cut_scope = PikaScope::new();
        cut_scope.cut_text(&mut cut_str, 18);
        cut_scope.text(&mut sibling);
        cut_scope.finish();
        assert_eq!(cut_str, "prefix [REDACTED:API_KEY]");
        assert_eq!(sibling, "later pko_AbCd012345 in prose");

        let mut uncut = "prefix pko_AbCd012345".to_owned();
        let mut s_uncut = PikaScope::new();
        s_uncut.maybe_cut_text(&mut uncut, false);
        s_uncut.finish();
        assert_eq!(uncut, "prefix pko_AbCd012345");

        let mut is_cut = "prefix pko_AbCd012345".to_owned();
        let mut s_cut = PikaScope::new();
        s_cut.maybe_cut_text(&mut is_cut, true);
        s_cut.finish();
        assert_eq!(is_cut, "prefix [REDACTED:API_KEY]");
    }

    #[test]
    fn pkp_phone_tokens_full_cut_echo_and_negatives() {
        const { assert!(RULES_VERSION == 21) };

        let token = format!("pkp_{}", "AbCdEf0123_-".repeat(3) + "XyZ9876");
        assert_eq!(token.len(), 47);

        let input = format!("Authorization: Bearer {token} done");
        let scrubbed = scrub_text(&input);
        assert!(!scrubbed.contains(&token));
        assert!(scrubbed.contains("[REDACTED:API_KEY]"));

        let mut json_val =
            serde_json::json!({ "header": format!("Bearer {token}"), "note": "ok" });
        let mut echo_text = format!("seen {token} earlier");
        let mut scope = PikaScope::new();
        scope.content(&mut json_val);
        scope.text(&mut echo_text);
        scope.finish();
        assert!(!json_val.to_string().contains(&token));
        assert_eq!(echo_text, "seen [REDACTED:API_KEY] earlier");

        let short = format!("pkp_{}", "A".repeat(42));
        let long = format!("pkp_{}", "A".repeat(44));
        let prefixed = format!("my_{token}");
        let suffixed = format!("{token}_extra");
        let bad_char = format!("pkp_{}+{}", "A".repeat(20), "B".repeat(22));
        for unchanged in ["pkp_foo", &short, &long, &prefixed, &suffixed, &bad_char] {
            assert_eq!(scrub_text(unchanged), unchanged, "should not match {unchanged}");
        }

        assert_eq!(
            scrub_cut_text("token is pkp_AbCd0123"),
            "token is [REDACTED:API_KEY]"
        );
        assert_eq!(scrub_cut_text("token is pkp_foo"), "token is pkp_foo");
        assert_eq!(
            scrub_cut_text("token is my_pkp_AbCd0123"),
            "token is my_pkp_AbCd0123"
        );

        let mut cut_str = "prefix pkp_AbCd012345".to_owned();
        let mut cut_scope = PikaScope::new();
        cut_scope.cut_text(&mut cut_str, 18);
        cut_scope.finish();
        assert_eq!(cut_str, "prefix [REDACTED:API_KEY]");
    }

    #[test]
    fn pkt_join_tickets_full_pinned_cut_and_scope_limit() {
        let secret = format!("pkt_{}", "AbCdEf0123_-".repeat(3) + "XyZ9876");
        let pin_hash = "0123456789abcdef".repeat(4);
        let pinned = format!("{secret}.{pin_hash}");

        let msg1 = format!("join with {secret} now");
        let s1 = scrub_text(&msg1);
        assert_eq!(s1, "join with [REDACTED:API_KEY] now");

        let msg2 = format!("pika-node join {pinned} done");
        let s2 = scrub_text(&msg2);
        assert_eq!(s2, "pika-node join [REDACTED:API_KEY] done");

        assert_eq!(
            scrub_cut_text("ticket pkt_AbCd0123"),
            "ticket [REDACTED:API_KEY]"
        );

        let prefixed = format!("my_{secret}");
        assert_eq!(scrub_text(&prefixed), prefixed);

        let mut scope = PikaScope::new();
        for i in 0..35_000u32 {
            let line = format!(r#"{{"text":"token sk-proj-{i:08}ABCDEFGHIJKLMNOPQRSTUV"}}"#);
            scope.discover(&line);
        }
        assert!(
            scope.known_bytes() <= MAX_SCOPE_BYTES,
            "expected Scope::discover to cap collected bytes at MAX_SCOPE_BYTES"
        );
    }

    #[test]
    fn unified_streaming_scanner_matches_dom_omit_memory_key_collisions_and_echoes() {
        let mem_calls: BTreeSet<String> = ["tc-mem-1".to_owned()].into_iter().collect();
        let k1 = "sk-proj-AAAABBBBCCCCDDDDEEEE1111";
        let k2 = "sk-proj-FFFFGGGGHHHHIIII2222";
        let lines = vec![
            // Renamed key collision + secret field echo
            format!(r#"{{"{k1}":1,"{k2}":2,"[REDACTED:API_KEY]":3,"password":"MyUltraSecretPass99","echo":"saw MyUltraSecretPass99 and {k1}"}}"#),
            // Assistant memory tool call + normal tool call
            r#"{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"tc-mem-1","name":"bash","arguments":{"command":"secret"}},{"type":"toolCall","id":"tc-ok","name":"read","arguments":{"path":"/tmp/x"}}]}}"#.to_owned(),
            // ToolResult with details.nestedCalls memory tool
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"tc-mem-1","toolName":"bash","content":[{"type":"text","text":"private memory"}],"details":{"extra":1,"nestedCalls":{"calls":[{"id":"n1","name":"memory_read","status":"ok","arguments":{"q":"secret"}},{"id":"n2","name":"read","status":"ok","arguments":{"path":"a.rs"}}]}}}}"#.to_owned(),
            // System message with sections.memory
            r#"{"type":"message","message":{"role":"system","sections":{"memory":"SECRET_MEM_BLOCK"},"content":"before SECRET_MEM_BLOCK after"}}"#.to_owned(),
            // Image block preserved
            r#"{"type":"image","mimeType":"image\/png","data":"sk-proj-AAAABBBBCCCCDDDDEEEE1111"}"#.to_owned(),
            // Invalid JSON plain text fallback
            format!("not json at all {k1} tail"),
        ];

        let mut scope = PikaScope::new();
        for l in &lines {
            scope.discover(l);
        }
        for l in &lines {
            let streamed = scope.scrub_line(l, &mem_calls).unwrap();
            let streamed_val: Value = serde_json::from_str(&streamed).unwrap();

            // Compare against in-memory Value reference (`omit_memory` + `apply_value`)
            let mut expected_val: Value = match crate::util::parse_json_lenient(l) {
                Ok(v) => v,
                Err(_) => Value::String(l.to_owned()),
            };
            crate::read_pin::omit_memory(&mut expected_val, &mem_calls);
            scope.apply_value(&mut expected_val);
            assert_eq!(streamed_val, expected_val, "parity mismatch on line: {l}");
        }
    }

    #[derive(Clone, Copy, Default)]
    enum MockHerderObjState {
        #[default]
        Root,
        InContent,
        InStrings,
    }

    struct MockHerderEventHook;

    impl JsonStreamHook for MockHerderEventHook {
        type ObjState = MockHerderObjState;

        fn root_content_mode(&self) -> bool {
            false
        }

        fn root_state(&self, _s: &str, _obj_start: usize) -> Self::ObjState {
            MockHerderObjState::Root
        }

        fn on_array_element(
            &self,
            state: &Self::ObjState,
            _s: &str,
            _elem_start: usize,
        ) -> ArrayElementAction<Self::ObjState> {
            ArrayElementAction::Recurse(*state)
        }

        fn on_field(
            &self,
            state: &mut Self::ObjState,
            key: &str,
            _s: &str,
            _val_start: usize,
        ) -> FieldAction<Self::ObjState> {
            match state {
                MockHerderObjState::Root if key == "data" || key == "args" => {
                    FieldAction::Recurse {
                        replace_sub: None,
                        content_mode: true,
                        child_state: MockHerderObjState::InContent,
                    }
                }
                MockHerderObjState::InContent => FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: MockHerderObjState::InContent,
                },
                _ => FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: false,
                    child_state: MockHerderObjState::InStrings,
                },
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

    fn drain_pika_cursor<H: JsonStreamHook>(
        scope: &PikaScope<'_>,
        line: &str,
        hook: &H,
        scrub_secrets: bool,
        max_bytes: usize,
    ) -> Vec<u8> {
        let mut cursor = scope.new_json_scrub_cursor(line, hook, scrub_secrets);
        let mut out = Vec::new();
        while let Some(chunk) = scope.next_json_scrub_chunk(&mut cursor, line, hook, max_bytes) {
            assert!(!chunk.is_empty());
            assert!(chunk.len() <= max_bytes);
            out.extend_from_slice(&chunk);
        }
        assert!(
            scope
                .next_json_scrub_chunk(&mut cursor, line, hook, max_bytes)
                .is_none()
        );
        out
    }

    #[test]
    fn json_scrub_cursor_byte_for_byte_parity_with_pika_omit_memory_and_herder_hooks() {
        let mem_calls: BTreeSet<String> = ["tc-mem-1".to_owned()].into_iter().collect();
        let hook = PikaOmitMemoryHook::new(&mem_calls);
        let pko = format!("pko_{}", "AbCdEf0123_-".repeat(3) + "XyZ9876");
        let small_mem = "MEMORY_BLOCK_SMALL_12345";
        let big_mem = format!("BIGMEM_{}", "M9k8J7h6".repeat(5_000)); // > 32 KiB needle (RollingReplace)
        assert!(big_mem.len() > 32 * 1024);

        let lines = vec![
            // Normal JSON + Pika token + secret field + echo
            format!(r#"{{"password":"SuperSecretVal99","note":"echo SuperSecretVal99 and {pko}"}}"#),
            // Assistant content array (omitted toolCall + kept toolCall + text)
            format!(
                r#"{{"type":"message","message":{{"role":"assistant","content":[{{"type":"toolCall","id":"tc-mem-1","name":"bash","arguments":{{"cmd":"secret"}}}},{{"type":"toolCall","id":"tc-ok","name":"read","arguments":{{"path":"a.rs"}}}},{{"type":"text","text":"seen {pko}"}}]}}}}"#
            ),
            // ToolResult with details.nestedCalls
            r#"{"type":"message","message":{"role":"toolResult","toolName":"bash","content":"secret","details":{"extra":true,"nestedCalls":{"calls":[{"id":"c1","name":"memory_read","status":"ok","durationMs":9,"arguments":{"q":"priv"}},{"id":"c2","name":"read","status":"ok","arguments":{"p":"b.rs"}}]}}}}"#.to_owned(),
            // System message sections.memory replace_sub (<= 32 KiB needle)
            format!(
                r#"{{"type":"message","message":{{"role":"system","sections":{{"memory":"{small_mem}"}},"content":[{{"type":"text","text":"pre {small_mem} mid {pko} post"}}]}}}}"#
            ),
            // System message sections.memory replace_sub (> 32 KiB needle -> RollingReplacePullSource)
            format!(
                r#"{{"type":"message","message":{{"role":"system","sections":{{"memory":"{big_mem}"}},"content":"header {big_mem} middle {pko} footer"}}}}"#
            ),
            // System message sections.memory (> 32 KiB needle) + large > 256 KiB content
            format!(
                r#"{{"type":"message","message":{{"role":"system","sections":{{"memory":"{big_mem}"}},"content":"{} {big_mem} {} {pko}"}}}}"#,
                "x".repeat(150_000),
                "y".repeat(150_000),
            ),
        ];

        let mut scope = PikaScope::new();
        for l in &lines {
            scope.discover(l);
        }

        for l in &lines {
            let mut expected_scrub = Vec::new();
            scope
                .scrub_line_streaming_with_hook(l, &hook, &mut expected_scrub)
                .unwrap();

            let mut expected_owner = Vec::new();
            omit_memory_line_streaming(l, &mem_calls, &mut expected_owner).unwrap();

            for max_bytes in [17usize, 256, 64 * 1024] {
                let got_scrub = drain_pika_cursor(&scope, l, &hook, true, max_bytes);
                assert_eq!(got_scrub, expected_scrub, "scrub parity mismatch at max_bytes={max_bytes}");

                let got_owner = drain_pika_cursor(&scope, l, &hook, false, max_bytes);
                assert_eq!(got_owner, expected_owner, "hook_only parity mismatch at max_bytes={max_bytes}");
            }
        }

        // Verify Owner hook_only preserves Owner secrets while still omitting memory
        let owner_sys = &lines[4];
        let owner_out = drain_pika_cursor(&scope, owner_sys, &hook, false, 256);
        let owner_str = String::from_utf8(owner_out).unwrap();
        assert!(owner_str.contains(&pko), "Owner hook_only must preserve pko_ token");
        assert!(owner_str.contains(OMITTED_SECTION));
        assert!(!owner_str.contains(&big_mem));

        // Verify HerderEventHook-style `root_content_mode() -> false` parity
        let herder_line = format!(
            r#"{{"t":"step","key":"step_key_1234567890","meta":{{"password":"metaPlain!Val99"}},"data":{{"password":"dataSecret!Val99","tok":"{pko}"}},"args":{{"api_key":"argsSecret!Val99"}}}}"#
        );
        let mut h_scope = PikaScope::new();
        h_scope.discover_with_hook(&herder_line, &MockHerderEventHook);
        let mut expected_herder = Vec::new();
        h_scope
            .scrub_line_streaming_with_hook(&herder_line, &MockHerderEventHook, &mut expected_herder)
            .unwrap();
        let expected_h_str = String::from_utf8(expected_herder.clone()).unwrap();
        assert!(expected_h_str.contains(r#""key":"step_key_1234567890""#));
        assert!(expected_h_str.contains(r#""password":"metaPlain!Val99""#));
        assert!(expected_h_str.contains(r#""password":"[REDACTED]""#));
        assert!(expected_h_str.contains(r#""api_key":"[REDACTED]""#));
        assert!(!expected_h_str.contains(&pko));

        for max_bytes in [17usize, 256, 64 * 1024] {
            let got = drain_pika_cursor(&h_scope, &herder_line, &MockHerderEventHook, true, max_bytes);
            assert_eq!(got, expected_herder);
        }
    }

    #[test]
    fn pika_scope_scrub_text_windowed_prefix_spokesman_marker_and_pko() {
        let pko = format!("pko_{}", "AbCdEf0123_-".repeat(3) + "XyZ9876");
        let mut scope = PikaScope::new();
        scope.discover_text(&format!("secret={pko}"));

        let spokesman_marker = "<!-- spokesman:rewritten -->\n";
        let full = format!(
            "{spokesman_marker}  \n\t  Summary with {pko} and {}\n",
            "word ".repeat(60)
        );
        let summary = scope.scrub_text_windowed_prefix(&full, 160, Some(spokesman_marker), true);
        assert_eq!(summary.chars().count(), 160);
        assert!(summary.starts_with("Summary with [REDACTED:API_KEY] and word "));
        assert!(!summary.contains(&pko));
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn json_scrub_cursor_replace_sub_stage1_post_cursor_long_secret_parity() {
        let mem_calls: BTreeSet<String> = BTreeSet::new();
        let hook = PikaOmitMemoryHook::new(&mem_calls);

        // 40 KiB learned secret with 4-byte emoji straddling byte 32_768
        let mut secret_40k = String::with_capacity(40_960);
        secret_40k.push_str(&"s".repeat(32_766));
        secret_40k.push('🦀');
        while secret_40k.len() < 40_960 {
            secret_40k.push('9');
        }
        let mut scope = PikaScope::new();
        let learn_line = format!(r#"{{"secret_blob":"{secret_40k}"}}"#);
        scope.discover(&learn_line);

        // Test BOTH SmallReplacePullSource (<= 32 KiB needle) AND RollingReplacePullSource (> 32 KiB needle)
        // with the 40 KiB learned secret appearing right after the replaced memory section in a > 256 KiB content!
        let small_needle = "SMALL_MEM_NEEDLE_12345";
        let big_needle = format!("BIG_MEM_NEEDLE_{}", "M9k8J7h6".repeat(5_000));
        assert!(big_needle.len() > 32 * 1024);

        for needle in [small_needle, big_needle.as_str()] {
            let content = format!(
                "{} {needle} |{secret_40k}| {}",
                "a".repeat(30_000),
                "b".repeat(250_000)
            );
            let line = format!(
                r#"{{"type":"message","message":{{"role":"system","sections":{{"memory":"{needle}"}},"content":"{content}"}}}}"#
            );
            let mut expected = Vec::new();
            scope
                .scrub_line_streaming_with_hook(&line, &hook, &mut expected)
                .unwrap();
            let exp_str = String::from_utf8(expected.clone()).unwrap();
            assert!(exp_str.contains(OMITTED_SECTION));
            assert!(!exp_str.contains(needle));
            assert!(exp_str.contains("[REDACTED:SECRET]"));
            assert!(!exp_str.contains(&secret_40k[..32]));

            for max_bytes in [256usize, 64 * 1024] {
                let got = drain_pika_cursor(&scope, &line, &hook, true, max_bytes);
                assert_eq!(
                    got, expected,
                    "post-replace_sub 40 KiB secret parity mismatch (needle_len={}, max_bytes={max_bytes})",
                    needle.len()
                );
            }
        }
    }

    #[test]
    fn room_memory_custom_message_streaming_and_dom_parity() {
        let mem_calls = BTreeSet::new();
        let hook = PikaOmitMemoryHook::new(&mem_calls);
        let cases = [
            format!(
                r#"{{"type":"custom_message","customType":"{ROOM_MEMORY_CUSTOM_TYPE}","content":"Room #ops secret notes","display":false,"details":{{"full":{{"ops":{{"n1":1}}}}}}}}"#
            ),
            format!(
                r#"{{"type":"custom_message","customType":"{ROOM_MEMORY_CUSTOM_TYPE}","display":false,"details":{{"changed":{{"ops":{{"n1":2}}}}}}}}"#
            ),
            format!(
                r#"{{"type":"custom_message","customType":"{ROOM_MEMORY_CUSTOM_TYPE}","content":"only content"}}"#
            ),
            format!(
                r#"{{"type":"custom_message","customType":"{ROOM_MEMORY_CUSTOM_TYPE}"}}"#
            ),
            // Other custom_message types stay untouched
            r#"{"type":"custom_message","customType":"relay-message","content":"hello","display":true,"details":{"id":"m1"}}"#.to_owned(),
        ];
        for line in &cases {
            let mut dom_val: serde_json::Value = serde_json::from_str(line).unwrap();
            crate::read_pin::omit_memory(&mut dom_val, &mem_calls);

            let mut out = Vec::new();
            omit_memory_line_streaming(line, &mem_calls, &mut out).unwrap();
            let stream_val: serde_json::Value = serde_json::from_slice(&out).unwrap();
            assert_eq!(stream_val, dom_val, "streaming vs DOM mismatch for {line}");

            let mut scope = PikaScope::new();
            scope.discover(line);
            let cursor_bytes = drain_pika_cursor(&scope, line, &hook, true, 64);
            let cursor_val: serde_json::Value = serde_json::from_slice(&cursor_bytes).unwrap();
            assert_eq!(cursor_val, dom_val, "cursor vs DOM mismatch for {line}");
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn huge_32mib_assistant_content_secret_echo_streams_in_64kib_chunks() {
        let mem_calls: BTreeSet<String> = ["tc-mem-1".to_owned()].into_iter().collect();
        let hook = PikaOmitMemoryHook::new(&mem_calls);
        // 8-byte non-alnum-bounded learned secret `"!s3cr3t!"` expands > 2x to `[REDACTED:SECRET]`
        // (17 B) on every back-to-back occurrence: 32 MiB input -> 68+ MiB output streamed strictly
        // in <= 64 KiB chunks while PikaOmitMemoryHook omits `tc-mem-1` in the same content array.
        let echo = "!s3cr3t!";
        assert_eq!(echo.len(), 8);
        let mut scope = PikaScope::new();
        scope.discover(r#"{"password":"!s3cr3t!"}"#);

        // in strings that are each short enough to be read whole
        let text = echo.repeat(256 * 1024 / echo.len());
        let texts = vec![format!(r#"{{"type":"text","text":"{text}"}}"#); 128].join(",");
        let line = format!(
            r#"{{"type":"message","message":{{"role":"assistant","content":[{{"type":"toolCall","id":"tc-mem-1","name":"bash","arguments":{{"x":1}}}},{texts}]}}}}"#
        );

        let mut cursor = scope.new_json_scrub_cursor(&line, &hook, true);
        let mut total_bytes = 0usize;
        let mut chunks = 0usize;
        let mut head = Vec::new();
        let mut tail = Vec::new();
        while let Some(chunk) = scope.next_json_scrub_chunk(&mut cursor, &line, &hook, 64 * 1024) {
            assert!(!chunk.is_empty());
            assert!(chunk.len() <= 64 * 1024);
            if head.len() < 256 {
                let take = (256 - head.len()).min(chunk.len());
                head.extend_from_slice(&chunk[..take]);
            }
            if chunk.len() >= 128 {
                tail.clear();
                tail.extend_from_slice(&chunk[chunk.len() - 128..]);
            } else {
                tail.extend_from_slice(&chunk);
                if tail.len() > 128 {
                    let drop_n = tail.len() - 128;
                    tail.drain(..drop_n);
                }
            }
            total_bytes += chunk.len();
            chunks += 1;
        }
        let head_str = String::from_utf8_lossy(&head);
        let tail_str = String::from_utf8_lossy(&tail);
        assert!(head_str.contains(r#""arguments":{"omitted":"memory"}"#));
        assert!(head_str.contains("[REDACTED:SECRET]"));
        assert!(tail_str.ends_with("[REDACTED:SECRET]\"}]}}"));
        // 4,194,304 * 17 = 71,303,168 B (~68 MiB) + JSON envelope
        assert!(total_bytes > 68 * 1024 * 1024, "total_bytes={total_bytes}");
        assert!(chunks >= 1088, "chunks={chunks}");
    }

    #[test]
    fn arena_and_mixed_private_streaming_matches_dom_parity() {
        let mem_calls: BTreeSet<String> = ["tc-mem-id".to_owned()].into_iter().collect();
        let arena_calls: BTreeSet<String> = ["tc-arena-id".to_owned()].into_iter().collect();
        let hook_priv = PikaOmitMemoryHook::with_arena(&mem_calls, &arena_calls);
        let hook_mem_only = PikaOmitMemoryHook::new(&mem_calls);

        let cases = [
            // 1. custom foreman-arena (with and without data, plus duplicate data)
            format!(
                r#"{{"type":"custom","customType":"{ARENA_CUSTOM_TYPE}","data":{{"version":1,"matchId":"m1","prompt":"ARENA_SECRET"}}}}"#
            ),
            format!(r#"{{"type":"custom","customType":"{ARENA_CUSTOM_TYPE}"}}"#),
            // 2. custom_message foreman-arena-ready (all field presence combos)
            format!(
                r#"{{"type":"custom_message","customType":"{ARENA_READY_CUSTOM_TYPE}","content":"ARENA_SECRET ready","display":false,"details":{{"matchId":"m1","note":"ARENA_SECRET"}}}}"#
            ),
            format!(
                r#"{{"type":"custom_message","customType":"{ARENA_READY_CUSTOM_TYPE}","content":"ARENA_SECRET only"}}"#
            ),
            format!(
                r#"{{"type":"custom_message","customType":"{ARENA_READY_CUSTOM_TYPE}","details":{{"note":"ARENA_SECRET"}}}}"#
            ),
            format!(r#"{{"type":"custom_message","customType":"{ARENA_READY_CUSTOM_TYPE}"}}"#),
            // 3. Direct foreman_arena / foreman_verdict tool calls & nested arena id call
            r#"{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"c-direct","name":"foreman_arena","arguments":{"prompt":"ARENA_SECRET"}},{"type":"toolCall","id":"c-verdict","name":"foreman_verdict","arguments":{"reason":"ARENA_SECRET"}},{"type":"toolCall","id":"tc-arena-id","name":"codemode","arguments":{"code":"ARENA_SECRET"}},{"type":"toolCall","id":"c-safe","name":"read","arguments":{"path":"src/lib.rs"}}]}}"#.to_owned(),
            // 4. Direct foreman_arena toolResult (including image in content)
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c-direct","toolName":"foreman_arena","content":[{"type":"text","text":"ARENA_SECRET"},{"type":"image","mimeType":"image/png","data":"AAAA"}],"details":{"matchId":"m1","secret":"ARENA_SECRET"}}}"#.to_owned(),
            // 5. Indirect toolResult matched via arena_calls id
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"tc-arena-id","toolName":"codemode","content":"ARENA_SECRET","details":{"output":"ARENA_SECRET"}}}"#.to_owned(),
            // 6. Mixed memory + arena nestedCalls in details AND top-level nestedCalls (memory wins outer, per-call markers distinct!)
            r#"{"type":"message","message":{"role":"toolResult","toolName":"codemode","content":"MIXED_SECRET","details":{"output":"MIXED_SECRET"},"nestedCalls":{"calls":[{"id":"n1","name":"foreman_arena","status":"ok","durationMs":5,"arguments":{"prompt":"ARENA_SECRET"},"error":"ARENA_SECRET"},{"id":"n2","name":"memory_read","status":"ok","arguments":{"query":"MEM_SECRET"}},{"id":"n3","name":"read","status":"ok","arguments":{"path":"src/main.rs"}}]}}}"#.to_owned(),
            r#"{"type":"message","message":{"role":"toolResult","toolName":"codemode","content":"MIXED_SECRET","details":{"extra":1,"nestedCalls":{"calls":[{"id":"n1","name":"foreman_verdict","status":"ok","arguments":{"reason":"ARENA_SECRET"}},{"id":"n2","name":"read","status":"ok","arguments":{"path":"src/main.rs"}}]}}}}"#.to_owned(),
            r#"{"type":"message","message":{"role":"toolResult","toolName":"codemode","content":"MIXED_SECRET","details":{"nestedCalls":{"calls":[{"id":"n1","name":"foreman_arena","arguments":{"prompt":"ARENA_SECRET"}},{"id":"n2","name":"memory_save","arguments":{"note":"MEM_SECRET"}}]}}}}"#.to_owned(),
            // 7. Reversed key order (content before role/toolName)
            r#"{"type":"message","message":{"content":[{"type":"text","text":"ARENA_SECRET"}],"details":{"k":"ARENA_SECRET"},"toolName":"foreman_verdict","role":"toolResult"}}"#.to_owned(),
        ];

        for line in &cases {
            let mut dom_val: serde_json::Value = serde_json::from_str(line).unwrap();
            crate::read_pin::omit_private(&mut dom_val, &mem_calls, &arena_calls);
            assert!(
                !dom_val.to_string().contains("ARENA_SECRET"),
                "DOM leaked ARENA_SECRET on {line}: {dom_val}"
            );
            assert!(
                !dom_val.to_string().contains("MEM_SECRET"),
                "DOM leaked MEM_SECRET on {line}: {dom_val}"
            );
            assert!(
                !dom_val.to_string().contains("MIXED_SECRET"),
                "DOM leaked MIXED_SECRET on {line}: {dom_val}"
            );

            let mut scope = PikaScope::new();
            scope.discover(line);
            let streamed = scope
                .scrub_line_private(line, &mem_calls, &arena_calls)
                .unwrap();
            let stream_val: serde_json::Value = serde_json::from_str(&streamed).unwrap();
            let mut expected = dom_val.clone();
            scope.apply_value(&mut expected);
            assert_eq!(stream_val, expected, "stream vs DOM mismatch on {line}");

            let cursor_bytes = drain_pika_cursor(&scope, line, &hook_priv, true, 31);
            let cursor_val: serde_json::Value = serde_json::from_slice(&cursor_bytes).unwrap();
            assert_eq!(cursor_val, expected, "cursor vs DOM mismatch on {line}");

            // Memory-only hook (Owner `?omit_memory=1`) must preserve Arena-only payloads!
            if !line.contains("memory_") && !line.contains("MEM_SECRET") {
                let mut owner_dom: serde_json::Value = serde_json::from_str(line).unwrap();
                crate::read_pin::omit_memory(&mut owner_dom, &mem_calls);
                let owner_bytes = drain_pika_cursor(&scope, line, &hook_mem_only, false, 31);
                let owner_stream: serde_json::Value = serde_json::from_slice(&owner_bytes).unwrap();
                assert_eq!(
                    owner_stream, owner_dom,
                    "memory-only stream vs DOM mismatch on {line}"
                );
            }
        }

        // Spot-check distinct markers in mixed nestedCalls case (#9)
        let mixed = &cases[9];
        let mut mixed_dom: serde_json::Value = serde_json::from_str(mixed).unwrap();
        crate::read_pin::omit_private(&mut mixed_dom, &mem_calls, &arena_calls);
        assert_eq!(
            mixed_dom["message"]["details"],
            serde_json::json!({"omitted": "memory"})
        );
        assert_eq!(
            mixed_dom["message"]["content"][0]["text"],
            crate::read_pin::OMITTED_RESULT
        );
        let calls = &mixed_dom["message"]["nestedCalls"]["calls"];
        assert_eq!(
            calls[0]["arguments"],
            serde_json::json!({"omitted": "foreman-arena"})
        );
        assert_eq!(
            calls[1]["arguments"],
            serde_json::json!({"omitted": "memory"})
        );
        assert_eq!(calls[2]["arguments"], serde_json::json!({"path": "src/main.rs"}));
    }
}
