use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use crate::arena::{
    ARENA_AGENT_TYPE, ARENA_CALLS_TYPE, ARENA_CUSTOM_TYPE, ARENA_READY_CUSTOM_TYPE,
    ARENA_TOOL_NAMES, ArenaEvent, is_arena_tool,
};
use crate::pricing::{RECORDED, UNPRICED, needs_price};
use crate::redact::{self, scrub_text};
use crate::search_seam::{DocDraft, SearchKind};
use crate::util::{basename, cut_bytes, cut_chars, parse_iso_ms, xxh3_64};
use crate::{CoreError, CoreResult};

pub const MEMORY_TOOL_NAMES: [&str; 6] = [
    "memory_read",
    "memory_save",
    "memory_forget",
    "dream_save",
    "dream_forget",
    "dream_commit",
];
pub const MEMORY_CUSTOM_TYPE: &str = "pika-memory";
pub const ROOM_MEMORY_CUSTOM_TYPE: &str = "pika-room-memory";
pub const CONTEXT_SNAPSHOT_CUSTOM_TYPE: &str = "pi-extensions.context-snapshot";
pub const MEMORY_DREAM_AGENT_TYPE: &str = "memory-dream";
pub const MEMORY_CALLS_TYPE: &str = "pika-memory-calls";
pub const LINK_CUSTOM_TYPE: &str = "pi-extensions.session-link";
pub const SESSION_KIND_CUSTOM_TYPE: &str = "pi-extensions.session-kind";
pub const TIMING_CUSTOM_TYPE: &str = "pi-extensions.timing";
pub const COMMAND_CUSTOM_TYPE: &str = "pi-extensions.command";
pub const SPOKESMAN_CUSTOM_TYPE: &str = "spokesman-rewrite";

pub const TITLE_CHARS: usize = 120;
pub const USER_TEXT_CHARS: usize = 65_536;
pub const TEXT_BYTES: usize = 64 * 1024;
pub const TOOL_CALL_BYTES: usize = 4 * 1024;
pub const TOOL_RESULT_BYTES: usize = 16 * 1024;
pub const SUMMARY_CHARS: usize = 160;
pub const MARK_START: char = '\u{2}';
pub const MARK_END: char = '\u{3}';
pub const DAY_MS: i64 = 86_400_000;

/// Threshold above which `FoldState` spills `user_text`/`final_text` to `(seq, offset, len)`.
pub const FOLD_TEXT_INLINE_LIMIT: usize = 2048;
/// Threshold above which per-line `toolCall.arguments` are omitted from `tail_chunks.facts`
/// and rehydrated from raw `.jsonl` lines on `seal` so `tail_chunks` rows remain `< 512 KiB`.
pub const FACTS_ARGUMENTS_INLINE_LIMIT: usize = 64 * 1024;
pub const FACTS_REWRITE_INLINE_LIMIT: usize = 64 * 1024;
pub const FACTS_TOOL_CALL_COUNT_INLINE_LIMIT: usize = 128;
pub const FACTS_TOOL_ARGS_INLINE_LIMIT: usize = 32 * 1024;
pub const FACTS_MAX_LINE_BYTES: usize = 64 * 1024;
/// Maximum serialized JSON bytes across ALL `doc_drafts` emitted for a single entry (`RFC-009` §6.1 `4A.2`).
pub const MAX_ENTRY_DOC_DRAFTS_JSON_BYTES: usize = 256 * 1024;
/// Maximum non-memory `assistant_tool_calls` retained per line (`RFC-009` §6.1 `4A.2`).
pub const MAX_ASSISTANT_TOOL_CALLS_PER_LINE: usize = 256;
/// Maximum serialized JSON bytes of `assistant_tool_calls` per line (`RFC-009` §6.1 `4A.2`).
pub const MAX_ASSISTANT_TOOL_CALLS_JSON_BYTES: usize = 128 * 1024;
/// Hard ceiling on preserved `is_memory == true` tool calls per line.
pub const MAX_MEMORY_TOOL_CALLS_PER_LINE: usize = 1_024;
/// Maximum per-line tool arguments bytes preserved during `.pdx` rehydration (`RFC-009` §6.1 `4A.4`).
pub const MAX_PDX_LINE_TOOL_ARGS_BYTES: usize = 256 * 1024;
/// Maximum total tool arguments bytes stored inline per `.pdx` segment (`RFC-009` §6.1 `4A.4`).
pub const MAX_PDX_SEGMENT_TOOL_ARGS_BYTES: usize = 2 * 1024 * 1024;
/// Maximum non-memory tool calls retained per `.pdx` segment (`RFC-009` §6.1 `4A.4`).
pub const MAX_PDX_SEGMENT_TOOL_CALLS: usize = 4_096;
/// Maximum total spokesman rewrite text bytes stored inline per `.pdx` segment (`RFC-009` §6.1 `4A.4`).
pub const MAX_PDX_SEGMENT_SPOKESMAN_BYTES: usize = 2 * 1024 * 1024;
/// Maximum total `PdxModelCall.error_message` bytes stored at full length per `.pdx` segment (`RFC-009` §6.1 `4A.4`).
pub const MAX_PDX_SEGMENT_ERROR_BYTES: usize = 512 * 1024;
/// Truncated byte ceiling for `PdxModelCall.error_message` once `MAX_PDX_SEGMENT_ERROR_BYTES` is reached.
pub const PDX_EXCESS_ERROR_CUT_BYTES: usize = 256;

/// Classification of private tool calls omitted from search and from Public/Agent reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrivateTool {
    Memory,
    Arena,
}

impl PrivateTool {
    #[inline]
    pub fn named(name: &str) -> Option<Self> {
        if is_arena_tool(name) {
            Some(Self::Arena)
        } else if is_memory_tool(name) {
            Some(Self::Memory)
        } else {
            None
        }
    }

    /// Merges two optional private classifications, preserving `Memory` precedence over `Arena`
    /// for mixed scripts (matching upstream `services/pika` `987470d6`).
    #[inline]
    pub fn merge(a: Option<Self>, b: Option<Self>) -> Option<Self> {
        match (a, b) {
            (Some(Self::Memory), _) | (_, Some(Self::Memory)) => Some(Self::Memory),
            (Some(Self::Arena), _) | (_, Some(Self::Arena)) => Some(Self::Arena),
            (None, None) => None,
        }
    }

    #[inline]
    pub const fn omitted_label(self) -> &'static str {
        match self {
            Self::Memory => "memory",
            Self::Arena => ARENA_CUSTOM_TYPE,
        }
    }
}

#[inline]
pub fn is_memory_tool(name: &str) -> bool {
    MEMORY_TOOL_NAMES.contains(&name)
}

#[inline]
pub fn is_private_tool(name: &str) -> bool {
    PrivateTool::named(name).is_some()
}

pub(super) fn calls_contain_private_tool(nested: &Value) -> (bool, bool) {
    let mut has_mem = false;
    let mut has_arena = false;
    for call in nested
        .get("calls")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        match str_field(call, "name").and_then(PrivateTool::named) {
            Some(PrivateTool::Memory) => has_mem = true,
            Some(PrivateTool::Arena) => has_arena = true,
            None => {}
        }
    }
    (has_mem, has_arena)
}

pub fn nested_private_tool(message: &Value) -> Option<PrivateTool> {
    let mut out = None;
    for nc in [
        message.get("details").and_then(|d| d.get("nestedCalls")),
        message.get("nestedCalls"),
    ]
    .into_iter()
    .flatten()
    {
        let (has_mem, has_arena) = calls_contain_private_tool(nc);
        if has_mem {
            return Some(PrivateTool::Memory);
        }
        if has_arena {
            out = Some(PrivateTool::Arena);
        }
    }
    out
}

pub fn nested_memory(message: &Value) -> bool {
    nested_private_tool(message) == Some(PrivateTool::Memory)
}

#[inline]
pub fn utc_day_ms(at_ms: i64) -> i64 {
    at_ms.div_euclid(DAY_MS) * DAY_MS
}

pub fn str_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

pub fn string_field(v: &Value, key: &str) -> Option<String> {
    str_field(v, key).map(str::to_owned)
}

pub fn int_field(v: &Value, key: &str) -> Option<i64> {
    let value = v.get(key)?;
    value
        .as_i64()
        .or_else(|| value.as_f64().filter(|f| f.is_finite()).map(|f| f.round() as i64))
}

pub fn time_field(v: &Value, key: &str) -> Option<i64> {
    match v.get(key)? {
        Value::String(s) => parse_iso_ms(s),
        Value::Number(_) => int_field(v, key),
        _ => None,
    }
}

pub fn session_id_from_file(path: &str) -> Option<String> {
    let name = basename(path);
    let stem = name.strip_suffix(".jsonl").unwrap_or(name);
    let id = stem.split_once('_').map_or(stem, |(_, id)| id);
    (!id.is_empty()).then(|| id.to_owned())
}

pub fn content_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|b| str_field(b, "type") == Some("text"))
            .filter_map(|b| str_field(b, "text"))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

pub fn content_size(content: Option<&Value>) -> i64 {
    match content {
        Some(Value::String(s)) => s.len() as i64,
        Some(Value::Array(blocks)) => blocks
            .iter()
            .map(|b| match str_field(b, "type") {
                Some("text") => str_field(b, "text").map_or(0, str::len),
                Some("image") => str_field(b, "data").map_or(0, str::len),
                _ => 0,
            } as i64)
            .sum(),
        _ => 0,
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ParsedUsage {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub total_tokens: i64,
    pub cost: f64,
}

impl ParsedUsage {
    pub fn parse(v: Option<&Value>) -> Option<Self> {
        let v = v.filter(|v| v.is_object())?;
        let field = |key| int_field(v, key).unwrap_or(0);
        Some(Self {
            input: field("input"),
            output: field("output"),
            cache_read: field("cacheRead"),
            cache_write: field("cacheWrite"),
            total_tokens: field("totalTokens"),
            cost: v
                .get("cost")
                .and_then(|c| c.get("total"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0),
        })
    }
}

// ============================================================================
// Extraction Fact Types & Shared Builders (CPU-only, outside Meta::tx)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExtractedToolCall {
    pub call_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_call_id: Option<String>,
    pub name: Option<String>,
    pub arguments: Option<String>,
    pub part: Option<u16>,
    pub is_memory: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_arena: bool,
    #[serde(default)]
    pub summary_160: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum SessionLineFact {
    Header {
        cwd: Option<String>,
        version: Option<i64>,
        parent_session: Option<String>,
    },
    User {
        ts: Option<i64>,
        user_text: String,
        first_prompt: Option<String>,
    },
    Assistant {
        entry_id: Option<String>,
        ts: Option<i64>,
        at: Option<i64>,
        provider: Option<String>,
        model: Option<String>,
        api: Option<String>,
        stop_reason: Option<String>,
        tokens: [i64; 4],
        total_tokens: i64,
        recorded_cost: f64,
        pricing_state: u8,
        response_id: Option<String>,
        error_message: Option<String>,
        request_id: Option<String>,
        summary_160: Option<String>,
        final_text: Option<String>,
        thinking: bool,
        duration_ms: Option<f64>,
        tool_calls: Vec<ExtractedToolCall>,
        tool_call_ids: Vec<String>,
        #[serde(default)]
        tool_call_count: u32,
    },
    ToolResult {
        call_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        legacy_call_id: Option<String>,
        tool_name: Option<String>,
        is_error: bool,
        output_size: i64,
        ts: Option<i64>,
        nested_memory: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        nested_arena: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        nested_call_ids: Vec<String>,
    },
    UsageSummary {
        requests: i64,
        tokens: [i64; 4],
        recorded_cost: f64,
        pricing_state: u8,
    },
    Compaction {
        usage: Option<(i64, [i64; 4], f64, u8)>,
        tokens_before: Option<i64>,
    },
    BranchSummary {
        usage: Option<(i64, [i64; 4], f64, u8)>,
    },
    SessionInfo {
        name: Option<String>,
    },
    SessionKind {
        kind: String,
    },
    SessionLink {
        data_json: String,
        kind: Option<String>,
        parent_session_id: Option<String>,
        parent_session_file: Option<String>,
        parent_tool_call_id: Option<String>,
        agent_id: Option<String>,
        parent_agent_id: Option<String>,
        workflow_id: Option<String>,
        agent_type: Option<String>,
        description: Option<String>,
        herder_run_id: Option<String>,
        herder_step_key: Option<String>,
        herder_step_id: Option<String>,
        herder_role: Option<String>,
        herder_attempt: Option<i64>,
        herder_launch: Option<i64>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        foreman_arena: bool,
    },
    ArenaEvent {
        match_id: String,
        event: ArenaEvent,
    },
    Timing {
        target_entry_id: String,
        timing_json: String,
        sent_at: Option<i64>,
        first_token_at: Option<i64>,
    },
    Command {
        ts: Option<i64>,
        command: String,
        kind: String,
        extension: Option<String>,
    },
    SpokesmanRewrite {
        target_entry_id: String,
        original_text: String,
        rewritten_text: String,
        original_model: Option<String>,
        spokesman_model: Option<String>,
    },
    CustomMessage {
        display: bool,
        custom_type: Option<String>,
        text: String,
    },
    ContextEdit,
    Other,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HerderLineFact {
    pub t: Option<String>,
    pub at: Option<i64>,
    pub title: Option<String>,
    pub repo_path: Option<String>,
    pub base: Option<String>,
    pub session_id: Option<String>,
    pub sha256: Option<String>,
    pub verdict: Option<String>,
    pub finished_status: Option<String>,
    pub step: Option<HerderStepFact>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HerderStepFact {
    pub kind: String,
    pub key: String,
    pub id: Option<String>,
    pub task: Option<String>,
    pub role: Option<String>,
    pub label: Option<String>,
    pub phase: Option<String>,
    pub attempt: Option<i64>,
    pub launch: Option<i64>,
    pub session_id: Option<String>,
    pub session_file: Option<String>,
    pub status: Option<String>,
    pub commit_sha: Option<String>,
    pub error_class: Option<String>,
    pub message: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum LineFactPayload {
    Session(SessionLineFact),
    Herder(HerderLineFact),
}

/// Compact per-line facts stored inside `tail_chunks.facts` for `seal` -> `.pdx`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TailLineFacts {
    pub seq: u32,
    pub offset: u64,
    pub wire_len: u32,
    pub entry_id: Option<String>,
    pub parent_id: Option<String>,
    pub entry_type: String,
    pub role: Option<String>,
    pub custom_type: Option<String>,
    pub ts: Option<i64>,
    pub tool_call_ids: Vec<String>,
    pub rehydrate_from_raw: bool,
    pub payload: LineFactPayload,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedLine {
    pub facts: TailLineFacts,
    pub assistant_tool_calls: Vec<ExtractedToolCall>,
    #[serde(default)]
    pub tool_call_count: u32,
    pub doc_drafts: Vec<DocDraft>,
    pub tool_call_part_overflows: u64,
}

pub fn encode_tail_facts(facts: &[TailLineFacts]) -> CoreResult<Vec<u8>> {
    serde_json::to_vec(facts).map_err(|e| CoreError::Internal(e.into()))
}

pub fn decode_tail_facts(bytes: &[u8]) -> CoreResult<Vec<TailLineFacts>> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_slice(bytes)
        .map_err(|e| CoreError::BadRequest(format!("invalid tail_chunks.facts: {e}")))
}

fn capped_search_text(text: &str, kind: SearchKind) -> Option<String> {
    let cap = match kind {
        SearchKind::ToolCall => TOOL_CALL_BYTES,
        SearchKind::ToolResult => TOOL_RESULT_BYTES,
        SearchKind::User | SearchKind::Assistant | SearchKind::Title => TEXT_BYTES,
    };
    let was_cut = text.len() > cap;
    let mut cut = cut_bytes(text, cap);
    if was_cut {
        // Callers often pre-scrub `text`, turning a long credential straddling `cap` into `[REDACTED:...]`.
        // Never slice through the middle of that placeholder marker, even when `cap` cuts inside `[REDACTED:`.
        const MARKER_PREFIX: &str = "[REDACTED:";
        let mut search_end = (cut.len() + MARKER_PREFIX.len() - 1).min(text.len());
        while search_end < text.len() && !text.is_char_boundary(search_end) {
            search_end += 1;
        }
        if let Some(open) = text[..search_end].rfind(MARKER_PREFIX)
            && open < cut.len()
            && !cut[open..].contains(']')
            && let Some(close) = text[open..].find(']')
            && close <= 32
            && text[open + MARKER_PREFIX.len()..open + close]
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        {
            cut = &text[..open + close + 1];
        }
    }
    let cleaned = if was_cut {
        redact::scrub_cut_text(cut).into_owned()
    } else {
        cut.to_owned()
    };
    (!cleaned.trim().is_empty()).then(|| cleaned.replace([MARK_START, MARK_END], " "))
}

pub(super) fn strip_marker(text: &str) -> &str {
    text.strip_prefix("<!-- spokesman:rewritten -->\n")
        .unwrap_or(text)
}

pub(super) fn cut_to(s: &mut String, max: usize) {
    let len = cut_chars(s, max).len();
    s.truncate(len);
}

pub(super) fn push_doc_draft(
    drafts: &mut Vec<DocDraft>,
    part: u16,
    call_id: Option<String>,
    kind: SearchKind,
    entry_id: Option<&str>,
    ts_ms: Option<i64>,
    text: &str,
) {
    if let Some(scrubbed) = capped_search_text(text, kind) {
        let hash = xxh3_64(scrubbed.as_bytes());
        drafts.push(DocDraft {
            part,
            call_id,
            kind,
            entry_id: entry_id.map(str::to_owned),
            ts_ms,
            text_xxh3: hash,
            scrubbed_text: scrubbed,
        });
    }
}

pub(super) fn append_tool_args_doc(buf: &mut String, val: Value) {
    match val {
        Value::Object(map) => {
            for (k, v) in map {
                buf.push('\n');
                buf.push_str(&k);
                buf.push_str(": ");
                match v {
                    Value::String(s) => buf.push_str(&s),
                    other => buf.push_str(&other.to_string()),
                }
            }
        }
        Value::Null => {}
        other => {
            buf.push('\n');
            buf.push_str(&other.to_string());
        }
    }
}

pub(super) fn pricing_state_for(provider: Option<&str>, usage: &ParsedUsage) -> u8 {
    if needs_price(
        provider,
        usage.input,
        usage.output,
        usage.cache_read,
        usage.cache_write,
        usage.cost,
    ) {
        UNPRICED as u8
    } else {
        RECORDED as u8
    }
}

pub(super) fn usage_tuple_opt(u: Option<ParsedUsage>) -> Option<(i64, [i64; 4], f64, u8)> {
    u.map(|u| (0, [u.input, u.output, u.cache_read, u.cache_write], u.cost, RECORDED as u8))
}

pub(super) fn build_user_fact(
    text: &str,
    truncated: bool,
    entry_id: Option<&str>,
    ts: Option<i64>,
    doc_drafts: &mut Vec<DocDraft>,
    rehydrate_from_raw: &mut bool,
) -> SessionLineFact {
    let trimmed = text.trim();
    let first_prompt = (!trimmed.is_empty()).then(|| cut_chars(trimmed, TITLE_CHARS).to_owned());
    let scrubbed = scrub_text(text);
    push_doc_draft(doc_drafts, 0, None, SearchKind::User, entry_id, ts, &scrubbed);
    let user_text = cut_chars(text, USER_TEXT_CHARS).to_owned();
    if truncated || user_text.len() > FACTS_ARGUMENTS_INLINE_LIMIT {
        *rehydrate_from_raw = true;
    }
    SessionLineFact::User {
        ts,
        user_text: if *rehydrate_from_raw {
            cut_chars(&user_text, FOLD_TEXT_INLINE_LIMIT + 1).to_owned()
        } else {
            user_text
        },
        first_prompt,
    }
}
