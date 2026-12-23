//! Unified `SessionLineFact` reducer, turn/progress state machine, and tool/trace summary helpers.
//!
//! Shared by:
//! - `fold::session::fold_session_lines` (ingest checkpoint + SQLite rollups)
//! - `seal::build_pdx_from_facts` (`.pdx` sidecar materialization)
//! - `pika_backend::read::assembly::assemble_session_data_from_pin` (sealed `.pdx` + tail assembly)

use std::collections::{BTreeMap, HashMap};

use serde_json::Value;

use super::extract::{for_each_array_elem, for_each_obj_field, raw_str_prefix_str};
use super::parse::{
    FOLD_TEXT_INLINE_LIMIT, LineFactPayload, MAX_PDX_SEGMENT_ERROR_BYTES,
    MAX_PDX_SEGMENT_SPOKESMAN_BYTES, MAX_PDX_SEGMENT_TOOL_ARGS_BYTES, MAX_PDX_SEGMENT_TOOL_CALLS,
    ARENA_READY_CUSTOM_TYPE, PDX_EXCESS_ERROR_CUT_BYTES, ROOM_MEMORY_CUSTOM_TYPE, SUMMARY_CHARS,
    SessionLineFact,
    TailLineFacts, is_memory_tool,
};
use crate::pdx::{
    PdxAssistantFact, PdxCompactionTokens, PdxEntryMeta, PdxFile, PdxFoldCheckpoint, PdxModelCall,
    PdxOwnerTraceSummaries, PdxSpillRef, PdxSpokesmanRewrite, PdxToolCall, PdxToolSummary,
    PdxTurn, PdxUsageEvent, RunProgressState, SessionFoldCheckpoint,
};
use crate::util::{cut_bytes, cut_chars, one_line};

const MAX_TRACE_DURATION_MS: f64 = 7.0 * 24.0 * 3600.0 * 1000.0;

fn cut_to_chars(mut s: String, max: usize) -> String {
    let len = cut_chars(&s, max).len();
    s.truncate(len);
    s
}

fn first_line(s: &str) -> &str {
    let s = s.trim_start();
    s.split(['\n', '\r']).next().unwrap_or(s)
}

/// Canonical 160-char tool argument summary used across `.pdx` sealing, tail assembly,
/// owner trace, and public trace redaction.
pub fn tool_summary_from_value(name: &str, args: &Value) -> String {
    let arg_str = |keys: &[&str]| -> Option<String> {
        keys.iter()
            .find_map(|k| args.get(*k).and_then(Value::as_str))
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
    };
    let arg_num = |key: &str| -> Option<String> {
        match args.get(key)? {
            Value::Number(n) => Some(n.to_string()),
            Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
            _ => None,
        }
    };
    let path = || arg_str(&["path", "file_path"]);
    let text = match name.to_ascii_lowercase().as_str() {
        "bash" | "shell" | "powershell" => {
            arg_str(&["command", "cmd"]).map(|c| one_line(first_line(&c)))
        }
        "read" => path().map(|p| {
            let range = match (arg_num("offset"), arg_num("limit")) {
                (Some(offset), Some(limit)) => format!(":{offset}-{limit}"),
                (Some(offset), None) => format!(":{offset}"),
                (None, Some(limit)) => format!(":-{limit}"),
                (None, None) => String::new(),
            };
            one_line(&format!("{p}{range}"))
        }),
        "write" | "edit" => path().map(|p| one_line(&p)),
        "grep" | "find" | "ls" | "glob" => match (arg_str(&["pattern"]), path()) {
            (Some(pattern), Some(path)) => Some(one_line(&format!("{pattern} in {path}"))),
            (pattern, path) => pattern.or(path).map(|s| one_line(&s)),
        },
        "web_search" => arg_str(&["query"]).map(|s| one_line(&s)),
        "web_fetch" => arg_str(&["url"]).map(|s| one_line(&s)),
        "agent" => match (arg_str(&["subagent_type"]), arg_str(&["description"])) {
            (Some(ty), Some(desc)) => Some(one_line(&format!("{ty}: {desc}"))),
            (ty, desc) => ty.or(desc).map(|s| one_line(&s)),
        },
        _ => None,
    };
    let summary = text.unwrap_or_else(|| {
        let mut first: Option<&str> = None;
        if let Some(obj) = args.as_object() {
            for (_, v) in obj {
                if let Some(s) = v.as_str()
                    && !s.trim().is_empty()
                {
                    if s.chars().nth(SUMMARY_CHARS).is_none() {
                        return one_line(s);
                    }
                    first.get_or_insert(s);
                }
            }
        }
        first.map(|s| one_line(first_line(s))).unwrap_or_default()
    });
    cut_to_chars(summary, SUMMARY_CHARS)
}

/// Canonical 160-char tool summary from raw JSON arguments string using zero-DOM streaming
/// (`RFC-009` §6.1 `4A.4`: O(1) RAM even on `10–30 MiB` integer-array / string `arguments`).
pub fn tool_summary_from_json(name: &str, raw_args: &str) -> String {
    const FIELD_PREFIX_CAP: usize = 2048;
    let trimmed = raw_args.trim();
    if trimmed == "null" {
        return String::new();
    }
    if !trimmed.starts_with('{') {
        return cut_chars(&one_line(cut_bytes(raw_args, FIELD_PREFIX_CAP)), SUMMARY_CHARS)
            .to_owned();
    }

    let mut f_command: Option<String> = None;
    let mut f_cmd: Option<String> = None;
    let mut f_path: Option<String> = None;
    let mut f_file_path: Option<String> = None;
    let mut f_offset: Option<String> = None;
    let mut f_limit: Option<String> = None;
    let mut f_pattern: Option<String> = None;
    let mut f_query: Option<String> = None;
    let mut f_url: Option<String> = None;
    let mut f_subagent_type: Option<String> = None;
    let mut f_description: Option<String> = None;
    let mut fallback_short: Option<String> = None;
    let mut fallback_first: Option<String> = None;

    let decode_str_nonempty = |v: &str| -> Option<(String, usize)> {
        let (s, total) = raw_str_prefix_str(v, FIELD_PREFIX_CAP)?;
        (!s.trim().is_empty()).then_some((s, total))
    };
    let decode_num_or_str = |v: &str| -> Option<String> {
        if v.starts_with('"') {
            let (s, _) = decode_str_nonempty(v)?;
            return Some(s.trim().to_owned());
        }
        if v.len() <= 64 && matches!(v.as_bytes().first(), Some(b'-' | b'0'..=b'9')) {
            return Some(v.to_owned());
        }
        None
    };

    let ok = for_each_obj_field(trimmed, |k, v| {
        match k {
            "command" => f_command = decode_str_nonempty(v).map(|(s, _)| s),
            "cmd" => f_cmd = decode_str_nonempty(v).map(|(s, _)| s),
            "path" => f_path = decode_str_nonempty(v).map(|(s, _)| s),
            "file_path" => f_file_path = decode_str_nonempty(v).map(|(s, _)| s),
            "offset" => f_offset = decode_num_or_str(v),
            "limit" => f_limit = decode_num_or_str(v),
            "pattern" => f_pattern = decode_str_nonempty(v).map(|(s, _)| s),
            "query" => f_query = decode_str_nonempty(v).map(|(s, _)| s),
            "url" => f_url = decode_str_nonempty(v).map(|(s, _)| s),
            "subagent_type" => f_subagent_type = decode_str_nonempty(v).map(|(s, _)| s),
            "description" => f_description = decode_str_nonempty(v).map(|(s, _)| s),
            _ => {}
        }
        if (fallback_short.is_none() || fallback_first.is_none())
            && v.starts_with('"')
            && let Some((s, total)) = decode_str_nonempty(v)
        {
            if fallback_short.is_none()
                && total <= s.len()
                && s.chars().nth(SUMMARY_CHARS).is_none()
            {
                fallback_short = Some(one_line(&s));
            }
            if fallback_first.is_none() {
                fallback_first = Some(one_line(first_line(&s)));
            }
        }
    });

    if !ok {
        return cut_chars(&one_line(cut_bytes(raw_args, FIELD_PREFIX_CAP)), SUMMARY_CHARS)
            .to_owned();
    }

    let path = || f_path.clone().or_else(|| f_file_path.clone());
    let text = match name.to_ascii_lowercase().as_str() {
        "bash" | "shell" | "powershell" => {
            f_command.or(f_cmd).map(|c| one_line(first_line(&c)))
        }
        "read" => path().map(|p| {
            let range = match (f_offset.as_deref(), f_limit.as_deref()) {
                (Some(offset), Some(limit)) => format!(":{offset}-{limit}"),
                (Some(offset), None) => format!(":{offset}"),
                (None, Some(limit)) => format!(":-{limit}"),
                (None, None) => String::new(),
            };
            one_line(&format!("{p}{range}"))
        }),
        "write" | "edit" => path().map(|p| one_line(&p)),
        "grep" | "find" | "ls" | "glob" => match (f_pattern, path()) {
            (Some(pattern), Some(path)) => Some(one_line(&format!("{pattern} in {path}"))),
            (pattern, path) => pattern.or(path).map(|s| one_line(&s)),
        },
        "web_search" => f_query.map(|s| one_line(&s)),
        "web_fetch" => f_url.map(|s| one_line(&s)),
        "agent" => match (f_subagent_type, f_description) {
            (Some(ty), Some(desc)) => Some(one_line(&format!("{ty}: {desc}"))),
            (ty, desc) => ty.or(desc).map(|s| one_line(&s)),
        },
        _ => None,
    };
    let summary = text.unwrap_or_else(|| fallback_short.or(fallback_first).unwrap_or_default());
    cut_to_chars(summary, SUMMARY_CHARS)
}

fn extract_content_text_streaming(content_raw: &str, trim_parts: bool) -> (Option<String>, bool) {
    let mut thinking = false;
    if content_raw.starts_with('"') {
        let Some((s, _)) = raw_str_prefix_str(content_raw, 4 * 1024 * 1024) else {
            return (None, false);
        };
        let t = s.trim();
        return ((!t.is_empty()).then(|| t.to_owned()), false);
    }
    if !content_raw.starts_with('[') {
        return (None, false);
    }
    let mut out = String::new();
    let _ = for_each_array_elem(content_raw, |item| {
        let mut kind: Option<&str> = None;
        let mut text_raw: Option<&str> = None;
        if !for_each_obj_field(item, |k, v| match k {
            "type" => kind = Some(v),
            "text" => text_raw = Some(v),
            _ => {}
        }) {
            return;
        }
        let kind_str = kind.and_then(|k| raw_str_prefix_str(k, 32).map(|(s, _)| s));
        match kind_str.as_deref() {
            Some("thinking") => thinking = true,
            Some("text") => {
                if let Some(tr) = text_raw
                    && let Some((t, _)) = raw_str_prefix_str(tr, 4 * 1024 * 1024)
                {
                    let piece = if trim_parts { t.trim() } else { t.as_str() };
                    if !piece.is_empty() {
                        if !out.is_empty() {
                            out.push('\n');
                        }
                        out.push_str(piece);
                    }
                }
            }
            _ => {}
        }
    });
    let trimmed = out.trim();
    let text = if trimmed.is_empty() {
        None
    } else if trim_parts {
        Some(out)
    } else {
        Some(trimmed.to_owned())
    };
    (text, thinking)
}

/// Extracts `(full_text, thinking, duration_ms)` for public trace redaction from a raw assistant line
/// using zero-DOM streaming (`RFC-009` §6.1 `4A.4`).
pub fn extract_assistant_trace_facts(line: &str) -> (Option<String>, bool, Option<f64>) {
    let mut msg_raw: Option<&str> = None;
    let mut top_content: Option<&str> = None;
    if !for_each_obj_field(line, |k, v| match k {
        "message" => msg_raw = Some(v),
        "content" => top_content = Some(v),
        _ => {}
    }) {
        return (None, false, None);
    }

    let mut msg_content: Option<&str> = None;
    let mut msg_usage: Option<&str> = None;
    if let Some(m) = msg_raw {
        let _ = for_each_obj_field(m, |k, v| match k {
            "content" => msg_content = Some(v),
            "usage" => msg_usage = Some(v),
            _ => {}
        });
    }

    let (mut text, thinking) = match msg_content {
        Some(c) => extract_content_text_streaming(c, true),
        None => (None, false),
    };
    if text.is_none()
        && let Some(c) = msg_content.or(top_content)
    {
        let (fallback, _) = extract_content_text_streaming(c, false);
        text = fallback;
    }

    let mut dur_raw: Option<&str> = None;
    if let Some(u) = msg_usage {
        let _ = for_each_obj_field(u, |k, v| match k {
            "durationMs" => dur_raw = Some(v),
            "duration_ms" if dur_raw.is_none() => dur_raw = Some(v),
            _ => {}
        });
    }
    let duration_ms = dur_raw
        .filter(|s| s.len() <= 64)
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .and_then(|v| v.as_f64())
        .filter(|&d| d.is_finite() && (0.0..=MAX_TRACE_DURATION_MS).contains(&d));
    (text, thinking, duration_ms)
}

/// Controls how oversized turn text (`> FOLD_TEXT_INLINE_LIMIT`) is recorded on `PdxTurn`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TurnSpillMode {
    /// Assembly mode: keep full text inline, no spill pointers needed.
    InlineFull,
    /// Seal `.pdx` mode: mark `user_text_spill`/`final_text_spill` above `FOLD_TEXT_INLINE_LIMIT`
    /// while keeping `user_text` intact and clearing `final_text` on spill.
    SealPdx,
    /// Ingest checkpoint mode: truncate `user_text` and clear `final_text` on spill so the
    /// SQLite checkpoint blob stays small.
    CheckpointCompact,
}

/// Shared turn + `RunProgressState` + timestamp state machine.
#[derive(Clone, Debug, Default)]
pub struct SessionTurnState {
    pub open_turn: Option<PdxTurn>,
    pub turn_count: u32,
    pub run_progress: RunProgressState,
    pub last_at: i64,
    pub started_at: Option<i64>,
    pub open_turn_from_prev: bool,
}

impl SessionTurnState {
    pub fn from_checkpoint(cp: &SessionFoldCheckpoint) -> Self {
        Self {
            open_turn: cp.open_turn.clone(),
            turn_count: cp.turn_count,
            run_progress: cp.run_progress.clone(),
            last_at: cp.last_at,
            started_at: cp.started_at,
            open_turn_from_prev: cp.open_turn.is_some(),
        }
    }

    pub fn write_back_checkpoint(&self, cp: &mut SessionFoldCheckpoint) {
        cp.open_turn = self.open_turn.clone();
        cp.turn_count = self.turn_count;
        cp.run_progress = self.run_progress.clone();
        cp.last_at = self.last_at;
        cp.started_at = self.started_at;
    }

    pub fn observe_ts(&mut self, ts: Option<i64>) {
        if let Some(ts_val) = ts {
            self.last_at = self.last_at.max(ts_val);
            if self.started_at.is_none() {
                self.started_at = Some(ts_val);
            }
        }
    }

    pub fn fallback_at(&self) -> Option<i64> {
        if self.last_at != 0 {
            Some(self.last_at)
        } else {
            self.started_at
        }
    }

    pub fn cur_turn_idx(&self) -> Option<u32> {
        self.open_turn.as_ref().map(|t| t.idx)
    }

    /// Starts a new turn (optionally gated on `!run_progress.is_in_progress`), returning the
    /// previously open turn if it should be emitted by the caller.
    #[allow(clippy::too_many_arguments)]
    pub fn start_turn(
        &mut self,
        seq: u32,
        offset: u64,
        wire_len: u32,
        ts: Option<i64>,
        user_text: &str,
        custom_type: Option<String>,
        role_is_user: bool,
        only_if_idle: bool,
        spill_mode: TurnSpillMode,
        rehydrate_from_raw: bool,
    ) -> Option<PdxTurn> {
        if only_if_idle && self.run_progress.is_in_progress(self.open_turn.is_some()) {
            return None;
        }
        let closed = self
            .open_turn
            .take()
            .filter(|_| !self.open_turn_from_prev);
        self.open_turn_from_prev = false;

        let (stored_text, spill) = match spill_mode {
            TurnSpillMode::InlineFull => (user_text.to_owned(), None),
            TurnSpillMode::SealPdx | TurnSpillMode::CheckpointCompact => {
                let needs_spill = rehydrate_from_raw || user_text.len() > FOLD_TEXT_INLINE_LIMIT;
                let text = if user_text.len() > FOLD_TEXT_INLINE_LIMIT {
                    cut_chars(user_text, FOLD_TEXT_INLINE_LIMIT).to_owned()
                } else {
                    user_text.to_owned()
                };
                let spill_ref = needs_spill.then_some(PdxSpillRef {
                    seq,
                    offset,
                    len: wire_len,
                });
                (text, spill_ref)
            }
        };

        let idx = self.turn_count;
        self.turn_count = self.turn_count.saturating_add(1);
        self.open_turn = Some(PdxTurn {
            idx,
            start_seq: seq,
            end_seq: seq,
            user_text: stored_text,
            user_text_spill: spill,
            at: ts,
            duration_ms: 0,
            model_calls: 0,
            tool_calls: 0,
            tool_errors: 0,
            tokens: [0; 4],
            recorded_cost: 0.0,
            final_text: None,
            final_text_spill: None,
            start_custom_type: custom_type,
        });
        self.run_progress = RunProgressState {
            turn_start_is_user: role_is_user,
            has_model_call: false,
            last_stop_reason: None,
            last_has_tool_calls: false,
            recovery_after_last_call: false,
        };
        closed
    }

    pub fn apply_usage_to_turn(&mut self, tokens: [i64; 4], recorded_cost: f64) {
        if let Some(turn) = &mut self.open_turn {
            for (slot, val) in turn.tokens.iter_mut().zip(tokens) {
                *slot += val;
            }
            turn.recorded_cost += recorded_cost;
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn apply_assistant_turn(
        &mut self,
        seq: u32,
        offset: u64,
        wire_len: u32,
        tokens: [i64; 4],
        recorded_cost: f64,
        tool_call_count: usize,
        final_text: Option<&str>,
        stop_reason: Option<&str>,
        spill_mode: TurnSpillMode,
        rehydrate_from_raw: bool,
    ) {
        self.apply_usage_to_turn(tokens, recorded_cost);
        if let Some(turn) = &mut self.open_turn {
            turn.model_calls = turn.model_calls.saturating_add(1);
            turn.tool_calls = turn
                .tool_calls
                .saturating_add(u32::try_from(tool_call_count).unwrap_or(u32::MAX));
            if let Some(ft) = final_text {
                match spill_mode {
                    TurnSpillMode::InlineFull => {
                        turn.final_text = Some(ft.to_owned());
                        turn.final_text_spill = None;
                    }
                    TurnSpillMode::SealPdx | TurnSpillMode::CheckpointCompact => {
                        if rehydrate_from_raw || ft.len() > FOLD_TEXT_INLINE_LIMIT {
                            turn.final_text = None;
                            turn.final_text_spill = Some(PdxSpillRef {
                                seq,
                                offset,
                                len: wire_len,
                            });
                        } else {
                            turn.final_text = Some(ft.to_owned());
                            turn.final_text_spill = None;
                        }
                    }
                }
            }
        }
        self.run_progress.has_model_call = true;
        self.run_progress.last_stop_reason = stop_reason.map(str::to_owned);
        self.run_progress.last_has_tool_calls = tool_call_count > 0;
        self.run_progress.recovery_after_last_call = false;
    }

    pub fn apply_tool_error(&mut self) {
        if let Some(turn) = &mut self.open_turn {
            turn.tool_errors = turn.tool_errors.saturating_add(1);
        }
    }

    pub fn apply_recovery(&mut self) {
        if self.run_progress.has_model_call {
            self.run_progress.recovery_after_last_call = true;
        }
    }

    pub fn finish_line(&mut self, seq: u32, ts: Option<i64>) {
        if let Some(turn) = &mut self.open_turn {
            self.open_turn_from_prev = false;
            turn.end_seq = seq;
            if let (Some(ts_val), Some(at_val)) = (ts, turn.at) {
                turn.duration_ms = turn.duration_ms.max(ts_val - at_val);
            }
        }
    }
}

/// Output produced by [`SessionReducer`] for both `.pdx` sealing and session read assembly.
pub struct SessionReduced {
    pub entries: Vec<PdxEntryMeta>,
    pub turns: Vec<PdxTurn>,
    pub model_calls: Vec<PdxModelCall>,
    pub tool_calls: Vec<PdxToolCall>,
    pub usage_events: Vec<PdxUsageEvent>,
    pub spokesman_rewrites: Vec<PdxSpokesmanRewrite>,
    pub owner_trace: PdxOwnerTraceSummaries,
    pub turn_state: SessionTurnState,
}

/// Unified `SessionLineFact` fold engine used by both `seal::build_pdx_from_facts` and
/// `pika_backend::read::assembly::assemble_session_data_from_pin`.
pub struct SessionReducer {
    spill_mode: TurnSpillMode,
    pub turn_state: SessionTurnState,
    pub entries: Vec<PdxEntryMeta>,
    pub turns_map: BTreeMap<u32, PdxTurn>,
    pub model_calls: Vec<PdxModelCall>,
    pub tool_calls_map: BTreeMap<String, PdxToolCall>,
    pub tool_call_order: Vec<String>,
    pub usage_events: Vec<PdxUsageEvent>,
    pub spokesman_rewrites: Vec<PdxSpokesmanRewrite>,
    pub owner_trace: PdxOwnerTraceSummaries,
    timing_by_entry: HashMap<String, usize>,
    pub last_checkpoint: Option<SessionFoldCheckpoint>,
    segment_tool_args_bytes: usize,
    segment_non_mem_tool_calls: usize,
    segment_spokesman_bytes: usize,
    segment_error_bytes: usize,
}

fn new_pdx_tool_call(call_id: &str) -> PdxToolCall {
    PdxToolCall {
        call_id: call_id.to_owned(),
        name: None,
        arguments: None,
        turn: None,
        call_seq: None,
        result_seq: None,
        is_error: None,
        started_at: None,
        ended_at: None,
        duration_ms: None,
        output_size: None,
    }
}

fn merge_pdx_tool_call(entry: &mut PdxToolCall, tc: PdxToolCall) {
    if entry.name.is_none() {
        entry.name = tc.name;
    }
    if entry.arguments.is_none() {
        entry.arguments = tc.arguments;
    }
    if entry.turn.is_none() {
        entry.turn = tc.turn;
    }
    if entry.call_seq.is_none() {
        entry.call_seq = tc.call_seq;
    }
    if entry.started_at.is_none() {
        entry.started_at = tc.started_at;
    }
    if tc.result_seq.is_some() {
        entry.result_seq = tc.result_seq;
    }
    if tc.is_error.is_some() {
        entry.is_error = tc.is_error;
    }
    if tc.ended_at.is_some() {
        entry.ended_at = tc.ended_at;
    }
    if tc.duration_ms.is_some() {
        entry.duration_ms = tc.duration_ms;
    }
    if tc.output_size.is_some() {
        entry.output_size = tc.output_size;
    }
}

impl SessionReducer {
    /// Creates a reducer for sealing a `.pdx` slice starting from `prev_checkpoint`.
    pub fn new_for_seal(
        prev_checkpoint: Option<&SessionFoldCheckpoint>,
        entries_capacity: usize,
    ) -> Self {
        let turn_state = prev_checkpoint
            .map(SessionTurnState::from_checkpoint)
            .unwrap_or_default();
        Self {
            spill_mode: TurnSpillMode::SealPdx,
            turn_state,
            entries: Vec::with_capacity(entries_capacity),
            turns_map: BTreeMap::new(),
            model_calls: Vec::new(),
            tool_calls_map: BTreeMap::new(),
            tool_call_order: Vec::new(),
            usage_events: Vec::new(),
            spokesman_rewrites: Vec::new(),
            owner_trace: PdxOwnerTraceSummaries::default(),
            timing_by_entry: HashMap::new(),
            last_checkpoint: None,
            segment_tool_args_bytes: 0,
            segment_non_mem_tool_calls: 0,
            segment_spokesman_bytes: 0,
            segment_error_bytes: 0,
        }
    }

    /// Creates a reducer for assembling sealed `.pdx` slices followed by unsealed tail lines.
    pub fn new_for_assembly() -> Self {
        Self {
            spill_mode: TurnSpillMode::InlineFull,
            turn_state: SessionTurnState::default(),
            entries: Vec::new(),
            turns_map: BTreeMap::new(),
            model_calls: Vec::new(),
            tool_calls_map: BTreeMap::new(),
            tool_call_order: Vec::new(),
            usage_events: Vec::new(),
            spokesman_rewrites: Vec::new(),
            owner_trace: PdxOwnerTraceSummaries::default(),
            timing_by_entry: HashMap::new(),
            last_checkpoint: None,
            segment_tool_args_bytes: 0,
            segment_non_mem_tool_calls: 0,
            segment_spokesman_bytes: 0,
            segment_error_bytes: 0,
        }
    }

    /// Merges one decoded sealed `.pdx` sidecar into the assembly state.
    pub fn extend_sealed_pdx(&mut self, pdx: PdxFile) {
        self.entries.extend(pdx.entries);
        for t in pdx.turns {
            self.turns_map.insert(t.idx, t);
        }
        self.model_calls.extend(pdx.model_calls);
        for tc in pdx.tool_calls {
            let entry = self
                .tool_calls_map
                .entry(tc.call_id.clone())
                .or_insert_with(|| {
                    self.tool_call_order.push(tc.call_id.clone());
                    tc.clone()
                });
            merge_pdx_tool_call(entry, tc);
        }
        self.usage_events.extend(pdx.usage_events);
        self.spokesman_rewrites.extend(pdx.spokesman_rewrites);
        self.owner_trace
            .assistant_facts
            .extend(pdx.owner_trace_summaries.assistant_facts);
        self.owner_trace
            .compaction_tokens
            .extend(pdx.owner_trace_summaries.compaction_tokens);
        self.owner_trace
            .tool_summaries
            .extend(pdx.owner_trace_summaries.tool_summaries);
        if let PdxFoldCheckpoint::Session(cp) = pdx.fold_checkpoint {
            self.last_checkpoint = Some(cp);
        }
    }

    /// Transitions from sealed `.pdx` merging to unsealed tail folding: builds the
    /// `timing_by_entry` lookup index and restores `turn_state` from the sealed boundary.
    pub fn prepare_for_tail(&mut self) {
        self.timing_by_entry.clear();
        for (idx, mc) in self.model_calls.iter().enumerate() {
            if let Some(ref eid) = mc.entry_id {
                self.timing_by_entry
                    .entry(eid.clone())
                    .and_modify(|i| *i = usize::MAX)
                    .or_insert(idx);
            }
        }
        let open_turn = self
            .turns_map
            .keys()
            .next_back()
            .copied()
            .and_then(|k| self.turns_map.remove(&k))
            .or_else(|| {
                self.last_checkpoint
                    .as_ref()
                    .and_then(|cp| cp.open_turn.clone())
            });
        let turn_count = self
            .last_checkpoint
            .as_ref()
            .map(|cp| cp.turn_count)
            .unwrap_or_else(|| {
                open_turn
                    .as_ref()
                    .map(|t| t.idx.saturating_add(1))
                    .unwrap_or(0)
            });
        let run_progress = self
            .last_checkpoint
            .as_ref()
            .map(|cp| cp.run_progress.clone())
            .unwrap_or_default();
        let last_at = self.last_checkpoint.as_ref().map_or(0, |cp| cp.last_at);
        let started_at = self.last_checkpoint.as_ref().and_then(|cp| cp.started_at);
        self.turn_state = SessionTurnState {
            open_turn,
            turn_count,
            run_progress,
            last_at,
            started_at,
            open_turn_from_prev: false,
        };
    }

    /// Attaches a `pi-extensions.timing` JSON payload to its unambiguous preceding model call.
    pub fn apply_timing(&mut self, target_entry_id: &str, seq: u32, timing_json: String) {
        if let Some(&idx) = self.timing_by_entry.get(target_entry_id)
            && idx != usize::MAX
            && let Some(mc) = self.model_calls.get_mut(idx)
            && mc.seq < seq
            && mc.timing.is_none()
        {
            mc.timing = Some(timing_json);
        }
    }

    fn get_or_insert_tool_call(&mut self, call_id: &str) -> &mut PdxToolCall {
        self.tool_calls_map
            .entry(call_id.to_owned())
            .or_insert_with(|| {
                self.tool_call_order.push(call_id.to_owned());
                new_pdx_tool_call(call_id)
            })
    }

    fn push_usage_event(&mut self, ev: PdxUsageEvent) {
        self.turn_state
            .apply_usage_to_turn(ev.tokens, ev.recorded_cost);
        self.usage_events.push(ev);
    }

    /// Folds one session `TailLineFacts` entry into the reducer state.
    pub fn push_fact(&mut self, f: &TailLineFacts, raw_line: Option<&str>) {
        self.turn_state.observe_ts(f.ts);
        let LineFactPayload::Session(ref sf) = f.payload else {
            return;
        };

        match sf {
            SessionLineFact::User { user_text, .. } => {
                let resolved_cow: std::borrow::Cow<'_, str> =
                    if !user_text.is_empty() || raw_line.is_none() {
                        std::borrow::Cow::Borrowed(user_text.as_str())
                    } else if let Some(raw) = raw_line {
                        let mut msg_raw: Option<&str> = None;
                        let mut top_c: Option<&str> = None;
                        let _ = for_each_obj_field(raw, |k, v| match k {
                            "message" => msg_raw = Some(v),
                            "content" => top_c = Some(v),
                            _ => {}
                        });
                        let mut msg_c: Option<&str> = None;
                        if let Some(m) = msg_raw {
                            let _ = for_each_obj_field(m, |k, v| {
                                if k == "content" {
                                    msg_c = Some(v);
                                }
                            });
                        }
                        match msg_c.or(top_c).and_then(|c| extract_content_text_streaming(c, false).0) {
                            Some(t) => std::borrow::Cow::Owned(t),
                            None => std::borrow::Cow::Borrowed(""),
                        }
                    } else {
                        std::borrow::Cow::Borrowed("")
                    };
                if let Some(closed) = self.turn_state.start_turn(
                    f.seq,
                    f.offset,
                    f.wire_len,
                    f.ts,
                    &resolved_cow,
                    None,
                    true,
                    false,
                    self.spill_mode,
                    f.rehydrate_from_raw,
                ) {
                    self.turns_map.insert(closed.idx, closed);
                }
            }
            SessionLineFact::CustomMessage {
                display: true,
                custom_type,
                text,
            } if !matches!(
                custom_type.as_deref(),
                Some(ROOM_MEMORY_CUSTOM_TYPE | ARENA_READY_CUSTOM_TYPE)
            ) => {
                if let Some(closed) = self.turn_state.start_turn(
                    f.seq,
                    f.offset,
                    f.wire_len,
                    f.ts,
                    text,
                    custom_type.clone(),
                    false,
                    true,
                    self.spill_mode,
                    f.rehydrate_from_raw,
                ) {
                    self.turns_map.insert(closed.idx, closed);
                }
            }
            SessionLineFact::Assistant {
                entry_id,
                ts: msg_ts,
                at,
                provider,
                model,
                api,
                stop_reason,
                tokens,
                total_tokens,
                recorded_cost,
                pricing_state,
                response_id,
                error_message,
                request_id,
                summary_160,
                final_text,
                thinking,
                duration_ms,
                tool_calls,
                tool_call_count,
                ..
            } => {
                let effective_at = at.or(*msg_ts).or_else(|| self.turn_state.fallback_at());
                let turn_idx = self.turn_state.cur_turn_idx();
                self.usage_events.push(PdxUsageEvent {
                    seq: f.seq,
                    at: effective_at,
                    requests: 1,
                    tokens: *tokens,
                    recorded_cost: *recorded_cost,
                    pricing_state: *pricing_state,
                });
                let mc_idx = self.model_calls.len();
                let stored_error_message = match error_message {
                    Some(em) if self.spill_mode == TurnSpillMode::SealPdx => {
                        let next_err = self.segment_error_bytes.saturating_add(em.len());
                        if next_err <= MAX_PDX_SEGMENT_ERROR_BYTES {
                            self.segment_error_bytes = next_err;
                            Some(em.clone())
                        } else {
                            Some(cut_bytes(em, PDX_EXCESS_ERROR_CUT_BYTES).to_owned())
                        }
                    }
                    other => other.clone(),
                };
                self.model_calls.push(PdxModelCall {
                    seq: f.seq,
                    entry_id: entry_id.clone(),
                    turn: turn_idx,
                    ts: *msg_ts,
                    at: f.ts,
                    provider: provider.clone(),
                    model: model.clone(),
                    api: api.clone(),
                    stop_reason: stop_reason.clone(),
                    tokens: *tokens,
                    total_tokens: *total_tokens,
                    recorded_cost: *recorded_cost,
                    pricing_state: *pricing_state,
                    response_id: response_id.clone(),
                    error_message: stored_error_message,
                    request_id: request_id.clone(),
                    timing: None,
                });
                if let Some(eid) = entry_id {
                    self.timing_by_entry
                        .entry(eid.clone())
                        .and_modify(|i| *i = usize::MAX)
                        .or_insert(mc_idx);
                }
                self.owner_trace.assistant_facts.push(PdxAssistantFact {
                    seq: f.seq,
                    summary_160: summary_160.clone(),
                    thinking: *thinking,
                    duration_ms: *duration_ms,
                });
                let seal_mode = self.spill_mode == TurnSpillMode::SealPdx;
                for tc in tool_calls {
                    let is_mem = tc.is_memory || tc.name.as_deref().is_some_and(is_memory_tool);
                    let already_tracked = self.tool_calls_map.contains_key(&tc.call_id);
                    if seal_mode
                        && !is_mem
                        && !already_tracked
                        && self.segment_non_mem_tool_calls >= MAX_PDX_SEGMENT_TOOL_CALLS
                    {
                        continue;
                    }
                    if seal_mode && !is_mem && !already_tracked {
                        self.segment_non_mem_tool_calls += 1;
                    }
                    let summary = tc
                        .summary_160
                        .clone()
                        .or_else(|| {
                            tc.arguments
                                .as_deref()
                                .map(|a| tool_summary_from_json(tc.name.as_deref().unwrap_or(""), a))
                        })
                        .unwrap_or_default();
                    if !summary.is_empty() {
                        self.owner_trace.tool_summaries.push(PdxToolSummary {
                            call_id: tc.call_id.clone(),
                            summary_160: summary,
                        });
                    }
                    let stored_args = match &tc.arguments {
                        Some(args) if seal_mode => {
                            let next_args = self.segment_tool_args_bytes.saturating_add(args.len());
                            if next_args <= MAX_PDX_SEGMENT_TOOL_ARGS_BYTES {
                                self.segment_tool_args_bytes = next_args;
                                Some(args.clone())
                            } else {
                                None
                            }
                        }
                        other => other.clone(),
                    };
                    let entry = self.get_or_insert_tool_call(&tc.call_id);
                    entry.name = tc.name.clone();
                    entry.arguments = stored_args;
                    entry.turn = turn_idx;
                    entry.call_seq = Some(f.seq);
                    entry.started_at = f.ts;
                    if let (Some(ended), Some(started)) = (entry.ended_at, entry.started_at) {
                        entry.duration_ms = Some(ended - started);
                    }
                }
                let effective_tc_count = (*tool_call_count as usize).max(tool_calls.len());
                self.turn_state.apply_assistant_turn(
                    f.seq,
                    f.offset,
                    f.wire_len,
                    *tokens,
                    *recorded_cost,
                    effective_tc_count,
                    final_text.as_deref(),
                    stop_reason.as_deref(),
                    self.spill_mode,
                    f.rehydrate_from_raw,
                );
            }
            SessionLineFact::ToolResult {
                call_id,
                tool_name,
                is_error,
                output_size,
                ts: res_ts,
                ..
            } => {
                if let Some(cid) = call_id {
                    let turn_idx = self.turn_state.cur_turn_idx();
                    let existed = self.tool_calls_map.contains_key(cid);
                    let is_mem = tool_name.as_deref().is_some_and(is_memory_tool);
                    let admit = existed
                        || self.spill_mode != TurnSpillMode::SealPdx
                        || is_mem
                        || self.segment_non_mem_tool_calls < MAX_PDX_SEGMENT_TOOL_CALLS;
                    if admit {
                        if !existed && self.spill_mode == TurnSpillMode::SealPdx && !is_mem {
                            self.segment_non_mem_tool_calls += 1;
                        }
                        let entry = self.get_or_insert_tool_call(cid);
                        if !existed {
                            entry.turn = turn_idx;
                        }
                        if entry.name.is_none() {
                            entry.name = tool_name.clone();
                        }
                        entry.result_seq = Some(f.seq);
                        entry.is_error = Some(*is_error);
                        entry.ended_at = res_ts.or(f.ts);
                        entry.output_size = Some(*output_size);
                        if let (Some(ended), Some(started)) = (entry.ended_at, entry.started_at) {
                            entry.duration_ms = Some(ended - started);
                        }
                    }
                }
                if *is_error {
                    self.turn_state.apply_tool_error();
                }
            }
            SessionLineFact::UsageSummary {
                requests,
                tokens,
                recorded_cost,
                pricing_state,
            }
            | SessionLineFact::BranchSummary {
                usage: Some((requests, tokens, recorded_cost, pricing_state)),
            } => {
                let at = f.ts.or_else(|| self.turn_state.fallback_at());
                self.push_usage_event(PdxUsageEvent {
                    seq: f.seq,
                    at,
                    requests: *requests,
                    tokens: *tokens,
                    recorded_cost: *recorded_cost,
                    pricing_state: *pricing_state,
                });
            }
            SessionLineFact::Compaction {
                usage,
                tokens_before,
            } => {
                if let Some((requests, tokens, recorded_cost, pricing_state)) = usage {
                    let at = f.ts.or_else(|| self.turn_state.fallback_at());
                    self.push_usage_event(PdxUsageEvent {
                        seq: f.seq,
                        at,
                        requests: *requests,
                        tokens: *tokens,
                        recorded_cost: *recorded_cost,
                        pricing_state: *pricing_state,
                    });
                }
                self.owner_trace
                    .compaction_tokens
                    .push(PdxCompactionTokens {
                        seq: f.seq,
                        tokens_before: *tokens_before,
                    });
                self.turn_state.apply_recovery();
            }
            SessionLineFact::ContextEdit => {
                self.turn_state.apply_recovery();
            }
            SessionLineFact::Timing {
                target_entry_id,
                timing_json,
                ..
            } => {
                self.apply_timing(target_entry_id, f.seq, timing_json.clone());
            }
            SessionLineFact::SpokesmanRewrite {
                target_entry_id,
                original_text,
                rewritten_text,
                original_model,
                spokesman_model,
            } => {
                // In `SealPdx` mode (`RFC-009` §6.1 `4A.4`), store complete inline text ONLY when
                // BOTH texts are `<= FOLD_TEXT_INLINE_LIMIT (2,048 B)` AND segment running
                // spokesman bytes stay `<= 2 MiB`; otherwise spill via empty sentinels `""` (zero
                // pre-cut prefix ever persisted in `.pdx`!).
                let (stored_orig, stored_rewr) = if self.spill_mode == TurnSpillMode::SealPdx {
                    let combined = original_text.len().saturating_add(rewritten_text.len());
                    let can_inline = !f.rehydrate_from_raw
                        && !original_text.is_empty()
                        && !rewritten_text.is_empty()
                        && original_text.len() <= FOLD_TEXT_INLINE_LIMIT
                        && rewritten_text.len() <= FOLD_TEXT_INLINE_LIMIT
                        && self.segment_spokesman_bytes.saturating_add(combined)
                            <= MAX_PDX_SEGMENT_SPOKESMAN_BYTES;
                    if can_inline {
                        self.segment_spokesman_bytes =
                            self.segment_spokesman_bytes.saturating_add(combined);
                        (original_text.clone(), rewritten_text.clone())
                    } else {
                        (String::new(), String::new())
                    }
                } else {
                    (original_text.clone(), rewritten_text.clone())
                };
                self.spokesman_rewrites.push(PdxSpokesmanRewrite {
                    seq: f.seq,
                    target_entry_id: target_entry_id.clone(),
                    original_text: stored_orig,
                    rewritten_text: stored_rewr,
                    original_model: original_model.clone(),
                    spokesman_model: spokesman_model.clone(),
                });
            }
            _ => {}
        }

        self.turn_state.finish_line(f.seq, f.ts);
        self.entries.push(PdxEntryMeta {
            seq: f.seq,
            offset: f.offset,
            entry_id: f.entry_id.clone(),
            parent_id: f.parent_id.clone(),
            entry_type: f.entry_type.clone(),
            role: f.role.clone(),
            custom_type: f.custom_type.clone(),
            ts: f.ts,
            tool_call_ids: f.tool_call_ids.clone(),
            turn: self.turn_state.cur_turn_idx(),
        });
    }

    /// Finalizes the reducer, flushing any active open turn (unless untouched from a previous
    /// sealed slice) into the ordered `turns` list.
    pub fn finish(mut self) -> SessionReduced {
        if let Some(ref open) = self.turn_state.open_turn
            && !self.turn_state.open_turn_from_prev
        {
            self.turns_map.insert(open.idx, open.clone());
        }
        let turns: Vec<PdxTurn> = self.turns_map.into_values().collect();
        let tool_calls: Vec<PdxToolCall> = self
            .tool_call_order
            .into_iter()
            .filter_map(|id| self.tool_calls_map.remove(&id))
            .collect();
        SessionReduced {
            entries: self.entries,
            turns,
            model_calls: self.model_calls,
            tool_calls,
            usage_events: self.usage_events,
            spokesman_rewrites: self.spokesman_rewrites,
            owner_trace: self.owner_trace,
            turn_state: self.turn_state,
        }
    }
}
