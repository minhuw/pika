use std::borrow::Cow;
use std::collections::{BTreeSet, HashSet};

use anyhow::anyhow;
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_json::value::RawValue;

use crate::catalog::{
    self, FOLD_MAX_BYTES, HerderRunCatalogRow, HerderStepCatalogRow, PRICED_CALLS_MAX_BYTES,
    SessionCatalogRow, SessionLinkRow, StreamToolCallRow, assert_fold_bound,
    assert_priced_calls_bound,
};
use crate::pdx::{
    HerderFoldCheckpoint, HerderStepCheckpoint, LastLlmTiming, PdxFoldCheckpoint, PdxSpillRef,
    PdxStreamKind, PdxTurn, RunProgressState, SessionFoldCheckpoint,
};
use crate::pricing::{ESTIMATED, RECORDED, UNPRICED, needs_price};
use crate::redact::{self, Scope, scrub_text};
use crate::requests::{self, MAX_TIME_MS};
use crate::search_seam::{self, DocDraft, Retraction, SearchDoc, SearchKind};
use crate::traits::{MetaRead, MetaTx, ZstdCodec};
use crate::util::{
    bare_model, basename, canonicalize_project_root, cut_bytes, cut_chars,
    is_canonical_project_key, local_project_key, parse_iso_ms, parse_json_lenient,
    repo_project_key, valid_project, valid_repository, worktree_project, xxh3_64,
};
use crate::{CoreError, CoreResult, EngineConfig};

pub const MEMORY_TOOL_NAMES: [&str; 6] = [
    "memory_read",
    "memory_save",
    "memory_forget",
    "dream_save",
    "dream_forget",
    "dream_commit",
];
pub const MEMORY_CUSTOM_TYPE: &str = "pika-memory";
pub const CONTEXT_SNAPSHOT_CUSTOM_TYPE: &str = "pi-extensions.context-snapshot";
pub const MEMORY_DREAM_AGENT_TYPE: &str = "memory-dream";
pub const MEMORY_CALLS_TYPE: &str = "pika-memory-calls";
pub const LINK_CUSTOM_TYPE: &str = "pi-extensions.session-link";
pub const SESSION_KIND_CUSTOM_TYPE: &str = "pi-extensions.session-kind";
pub const TIMING_CUSTOM_TYPE: &str = "pi-extensions.timing";
pub const COMMAND_CUSTOM_TYPE: &str = "pi-extensions.command";
pub const SPOKESMAN_CUSTOM_TYPE: &str = "spokesman-rewrite";
pub const REPORT_TYPE: &str = "superagent-report";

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

pub const OUTCOME_COMPLETED: u8 = 1;
pub const OUTCOME_FAILED: u8 = 2;
pub const OUTCOME_ABORTED: u8 = 3;
pub const OUTCOME_UNKNOWN: u8 = 4;

pub fn is_memory_tool(name: &str) -> bool {
    MEMORY_TOOL_NAMES.contains(&name)
}

pub fn nested_memory(message: &Value) -> bool {
    message
        .get("details")
        .and_then(|d| d.get("nestedCalls"))
        .or_else(|| message.get("nestedCalls"))
        .and_then(|nested| nested.get("calls"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|call| str_field(call, "name").is_some_and(is_memory_tool))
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
// Rollup Aggregations (session_day & session_priced_calls)
// ============================================================================

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct SessionDayAgg {
    pub requests: i64,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub cost: f64,
    pub estimated_cost: f64,
    pub unpriced_requests: i64,
    pub completed: i64,
    pub failed: i64,
    pub aborted: i64,
    pub unknown: i64,
    pub ttft_sum_ms: f64,
    pub ttft_calls: i64,
    pub rate_output_sum: f64,
    pub rate_elapsed_sum_ms: f64,
    pub rate_calls: i64,
}

impl SessionDayAgg {
    pub const BYTE_LEN: usize = 17 * 8;

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(Self::BYTE_LEN);
        out.extend_from_slice(&self.requests.to_le_bytes());
        out.extend_from_slice(&self.input.to_le_bytes());
        out.extend_from_slice(&self.output.to_le_bytes());
        out.extend_from_slice(&self.cache_read.to_le_bytes());
        out.extend_from_slice(&self.cache_write.to_le_bytes());
        out.extend_from_slice(&self.cost.to_le_bytes());
        out.extend_from_slice(&self.estimated_cost.to_le_bytes());
        out.extend_from_slice(&self.unpriced_requests.to_le_bytes());
        out.extend_from_slice(&self.completed.to_le_bytes());
        out.extend_from_slice(&self.failed.to_le_bytes());
        out.extend_from_slice(&self.aborted.to_le_bytes());
        out.extend_from_slice(&self.unknown.to_le_bytes());
        out.extend_from_slice(&self.ttft_sum_ms.to_le_bytes());
        out.extend_from_slice(&self.ttft_calls.to_le_bytes());
        out.extend_from_slice(&self.rate_output_sum.to_le_bytes());
        out.extend_from_slice(&self.rate_elapsed_sum_ms.to_le_bytes());
        out.extend_from_slice(&self.rate_calls.to_le_bytes());
        out
    }

    pub fn decode(bytes: &[u8]) -> CoreResult<Self> {
        if bytes.len() != Self::BYTE_LEN {
            return Err(CoreError::BadRequest(format!(
                "invalid session_day.agg len {} != {}",
                bytes.len(),
                Self::BYTE_LEN
            )));
        }
        let i = |idx: usize| -> i64 {
            i64::from_le_bytes(bytes[idx * 8..(idx + 1) * 8].try_into().unwrap())
        };
        let f = |idx: usize| -> f64 {
            f64::from_le_bytes(bytes[idx * 8..(idx + 1) * 8].try_into().unwrap())
        };
        Ok(Self {
            requests: i(0),
            input: i(1),
            output: i(2),
            cache_read: i(3),
            cache_write: i(4),
            cost: f(5),
            estimated_cost: f(6),
            unpriced_requests: i(7),
            completed: i(8),
            failed: i(9),
            aborted: i(10),
            unknown: i(11),
            ttft_sum_ms: f(12),
            ttft_calls: i(13),
            rate_output_sum: f(14),
            rate_elapsed_sum_ms: f(15),
            rate_calls: i(16),
        })
    }
}

pub fn call_outcome(stop_reason: Option<&str>, error_message: Option<&str>) -> u8 {
    if stop_reason == Some("aborted") {
        OUTCOME_ABORTED
    } else if stop_reason == Some("error")
        || error_message.is_some_and(|e| !e.trim().is_empty())
    {
        OUTCOME_FAILED
    } else if matches!(stop_reason, Some("stop" | "toolUse" | "length")) {
        OUTCOME_COMPLETED
    } else {
        OUTCOME_UNKNOWN
    }
}

pub fn plausible_timing_val(t: i64, start_at: Option<i64>, end_at: Option<i64>) -> bool {
    (0..=MAX_TIME_MS).contains(&t)
        && start_at.is_none_or(|s| t >= s.saturating_sub(60_000))
        && end_at.is_none_or(|e| t <= e.saturating_add(1_000))
}

/// Computes `(ttft_ms, rate_output, rate_elapsed, rate_calls)` matching `breakdown.rs:279-331`.
pub fn compute_timing_metrics(
    outcome: u8,
    output: i64,
    start_at: Option<i64>,
    end_at: Option<i64>,
    sent_at: Option<i64>,
    first_token_at: Option<i64>,
) -> (Option<f64>, f64, f64, i64) {
    let req_at = sent_at
        .filter(|&t| plausible_timing_val(t, start_at, end_at))
        .or(start_at);
    let first_at = first_token_at.filter(|&t| plausible_timing_val(t, start_at, end_at));

    let ttft_ms = match (req_at, first_at) {
        (Some(r), Some(f)) if f >= r && end_at.is_none_or(|e| e >= f) => {
            Some((f as f64) - (r as f64))
        }
        _ => None,
    };

    let (rate_output, rate_elapsed, rate_calls) = match (req_at, end_at) {
        (Some(r), Some(e))
            if !matches!(outcome, OUTCOME_FAILED | OUTCOME_ABORTED) && output > 0 && e > r =>
        {
            (output as f64, (e as f64) - (r as f64), 1)
        }
        _ => (0.0, 0.0, 0),
    };

    (ttft_ms, rate_output, rate_elapsed, rate_calls)
}

#[derive(Clone, Debug, PartialEq)]
pub struct PricedCallTuple {
    pub seq: u32,
    pub turn_idx: Option<u32>,
    pub day: i64,
    pub model: Option<String>,
    pub tokens: [i64; 4],
    pub prev_cost: f64,
    pub pricing_state: u8,
}

pub fn encode_priced_call_tuples(tuples: &[PricedCallTuple]) -> CoreResult<Vec<u8>> {
    let mut out = Vec::new();
    let count = u32::try_from(tuples.len())
        .map_err(|_| CoreError::PayloadTooLarge("priced call tuple count exceeds u32".to_owned()))?;
    out.extend_from_slice(&count.to_le_bytes());
    for t in tuples {
        out.extend_from_slice(&t.seq.to_le_bytes());
        match t.turn_idx {
            Some(ti) => {
                out.push(1);
                out.extend_from_slice(&ti.to_le_bytes());
            }
            None => out.push(0),
        }
        out.extend_from_slice(&t.day.to_le_bytes());
        match &t.model {
            Some(m) => {
                let len = u32::try_from(m.len())
                    .map_err(|_| CoreError::PayloadTooLarge("model name exceeds u32".to_owned()))?;
                out.push(1);
                out.extend_from_slice(&len.to_le_bytes());
                out.extend_from_slice(m.as_bytes());
            }
            None => out.push(0),
        }
        for tok in t.tokens {
            out.extend_from_slice(&tok.to_le_bytes());
        }
        out.extend_from_slice(&t.prev_cost.to_le_bytes());
        out.push(t.pricing_state);
    }
    Ok(out)
}

pub fn decode_priced_call_tuples(raw: &[u8]) -> CoreResult<Vec<PricedCallTuple>> {
    let mut pos = 0usize;
    let take = |pos: &mut usize, n: usize| -> CoreResult<&[u8]> {
        let end = pos
            .checked_add(n)
            .filter(|&e| e <= raw.len())
            .ok_or_else(|| CoreError::BadRequest("EOF in priced_calls".to_owned()))?;
        let s = &raw[*pos..end];
        *pos = end;
        Ok(s)
    };
    let count = u32::from_le_bytes(take(&mut pos, 4)?.try_into().unwrap()) as usize;
    let mut out = Vec::with_capacity(count.min(raw.len().saturating_sub(pos)));
    for _ in 0..count {
        let seq = u32::from_le_bytes(take(&mut pos, 4)?.try_into().unwrap());
        let turn_idx = match take(&mut pos, 1)?[0] {
            0 => None,
            1 => Some(u32::from_le_bytes(take(&mut pos, 4)?.try_into().unwrap())),
            other => {
                return Err(CoreError::BadRequest(format!(
                    "invalid turn_idx tag {other} in priced_calls"
                )));
            }
        };
        let day = i64::from_le_bytes(take(&mut pos, 8)?.try_into().unwrap());
        let model = match take(&mut pos, 1)?[0] {
            0 => None,
            1 => {
                let len = usize::try_from(u32::from_le_bytes(
                    take(&mut pos, 4)?.try_into().unwrap(),
                ))
                .map_err(|_| CoreError::BadRequest("priced_calls model len overflow".to_owned()))?;
                let bytes = take(&mut pos, len)?;
                let s = std::str::from_utf8(bytes)
                    .map_err(|e| CoreError::BadRequest(format!("invalid utf8 model: {e}")))?;
                Some(s.to_owned())
            }
            other => {
                return Err(CoreError::BadRequest(format!(
                    "invalid model tag {other} in priced_calls"
                )));
            }
        };
        let mut tokens = [0i64; 4];
        for slot in &mut tokens {
            *slot = i64::from_le_bytes(take(&mut pos, 8)?.try_into().unwrap());
        }
        let prev_cost = f64::from_le_bytes(take(&mut pos, 8)?.try_into().unwrap());
        let pricing_state = take(&mut pos, 1)?[0];
        out.push(PricedCallTuple {
            seq,
            turn_idx,
            day,
            model,
            tokens,
            prev_cost,
            pricing_state,
        });
    }
    if pos != raw.len() {
        return Err(CoreError::BadRequest(
            "trailing bytes in priced_calls".to_owned(),
        ));
    }
    Ok(out)
}

pub fn encode_priced_calls_chunk(
    codec: &dyn ZstdCodec,
    tuples: &[PricedCallTuple],
) -> CoreResult<Vec<u8>> {
    let raw = encode_priced_call_tuples(tuples)?;
    let comp = codec.compress(&raw, 3)?;
    assert_priced_calls_bound(&comp)?;
    Ok(comp)
}

pub fn decode_priced_calls_chunk(
    codec: &dyn ZstdCodec,
    calls_zst: &[u8],
) -> CoreResult<Vec<PricedCallTuple>> {
    let raw = codec.decompress(calls_zst)?;
    decode_priced_call_tuples(&raw)
}

/// Packs `tuples` into `session_priced_calls` chunks each `<= PRICED_CALLS_MAX_BYTES` (`256 KiB`).
///
/// Uses a single-compression fast path when the full slice fits, and ratio-guided
/// exponential probing + binary search when splitting across multiple chunks.
pub fn pack_priced_calls_chunks(
    codec: &dyn ZstdCodec,
    start_chunk_idx: i64,
    tuples: &[PricedCallTuple],
) -> CoreResult<Vec<(i64, Vec<u8>)>> {
    if tuples.is_empty() {
        return Ok(Vec::new());
    }

    let compress_slice = |slice: &[PricedCallTuple]| -> CoreResult<Vec<u8>> {
        let raw = encode_priced_call_tuples(slice)?;
        Ok(codec.compress(&raw, 3)?)
    };

    let mut out = Vec::new();
    let mut chunk_idx = start_chunk_idx;
    let mut pos = 0usize;
    while pos < tuples.len() {
        let rest = &tuples[pos..];
        let full_comp = compress_slice(rest)?;
        if full_comp.len() <= PRICED_CALLS_MAX_BYTES {
            out.push((chunk_idx, full_comp));
            break;
        }
        if rest.len() == 1 {
            assert_priced_calls_bound(&full_comp)?;
        }

        let est = ((rest.len() as u128 * PRICED_CALLS_MAX_BYTES as u128)
            / full_comp.len().max(1) as u128) as usize;
        let est = est.clamp(1, rest.len() - 1);
        let c_est = compress_slice(&rest[..est])?;

        let (mut lo, mut hi, mut best) = if c_est.len() <= PRICED_CALLS_MAX_BYTES {
            let mut cur_lo = est;
            let mut cur_best = c_est;
            let cur_hi;
            loop {
                let next = cur_lo.saturating_mul(2).min(rest.len());
                if next >= rest.len() {
                    cur_hi = rest.len();
                    break;
                }
                let c_next = compress_slice(&rest[..next])?;
                if c_next.len() <= PRICED_CALLS_MAX_BYTES {
                    cur_lo = next;
                    cur_best = c_next;
                } else {
                    cur_hi = next;
                    break;
                }
            }
            (cur_lo, cur_hi, cur_best)
        } else {
            let mut cur_hi = est;
            let mut probe = (est / 2).max(1);
            let cur_lo;
            let cur_best;
            loop {
                let c_probe = compress_slice(&rest[..probe])?;
                if c_probe.len() <= PRICED_CALLS_MAX_BYTES {
                    cur_lo = probe;
                    cur_best = c_probe;
                    break;
                }
                if probe == 1 {
                    assert_priced_calls_bound(&c_probe)?;
                }
                cur_hi = probe;
                probe = (probe / 2).max(1);
            }
            (cur_lo, cur_hi, cur_best)
        };

        while lo + 1 < hi {
            let mid = lo + (hi - lo) / 2;
            let c_mid = compress_slice(&rest[..mid])?;
            if c_mid.len() <= PRICED_CALLS_MAX_BYTES {
                lo = mid;
                best = c_mid;
            } else {
                hi = mid;
            }
        }

        assert_priced_calls_bound(&best)?;
        out.push((chunk_idx, best));
        chunk_idx += 1;
        pos += lo;
    }
    Ok(out)
}

// ============================================================================
// Extraction (CPU-only, outside Meta::tx)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExtractedToolCall {
    pub call_id: String,
    pub name: Option<String>,
    pub arguments: Option<String>,
    pub part: Option<u16>,
    pub is_memory: bool,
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
    },
    ToolResult {
        call_id: Option<String>,
        tool_name: Option<String>,
        is_error: bool,
        output_size: i64,
        ts: Option<i64>,
        nested_memory: bool,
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
    ContextSnapshot {
        hash: String,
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

#[derive(Clone, Debug, PartialEq)]
pub struct ExtractedLine {
    pub facts: TailLineFacts,
    pub assistant_tool_calls: Vec<ExtractedToolCall>,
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

fn strip_marker(text: &str) -> &str {
    text.strip_prefix("<!-- spokesman:rewritten -->\n")
        .unwrap_or(text)
}

use crate::util::one_line;

fn cut_to(s: &mut String, max: usize) {
    let len = cut_chars(s, max).len();
    s.truncate(len);
}

/// Structural key/type pre-pass on lines > `large_line_extract_bytes` (`256 KiB`) to drop image
/// payloads and unused fields before running `redact::Scope` (`depth < 32`), keeping RAM well
/// under the 128 MB isolate ceiling.
fn prepass_strip_images_in_content(content: &mut Value) {
    let Some(blocks) = content.as_array_mut() else {
        return;
    };
    for block in blocks {
        let Some(obj) = block.as_object_mut() else {
            continue;
        };
        let is_image = obj.get("type").and_then(Value::as_str) == Some("image")
            || ["mimeType", "mime_type", "media_type"]
                .iter()
                .any(|k| obj.get(*k).and_then(Value::as_str).is_some_and(|t| t.starts_with("image/")));
        if is_image
            && let Some(data) = obj.get_mut("data")
        {
            *data = Value::String(String::new());
        }
    }
}

fn extract_assistant_docs(
    _seq: u32,
    entry_id: Option<&str>,
    ts: Option<i64>,
    content: Option<&Value>,
    drafts: &mut Vec<DocDraft>,
    overflows: &mut u64,
) {
    let mut text = content_text(content);
    let blocks = content
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let calls: Vec<&Value> = blocks
        .iter()
        .filter(|b| str_field(b, "type") == Some("toolCall"))
        .collect();
    let mut arguments: Vec<Option<(String, Value)>> = calls
        .iter()
        .map(|block| {
            let name = str_field(block, "name").unwrap_or("");
            (!is_memory_tool(name))
                .then(|| (name.to_owned(), block.get("arguments").cloned().unwrap_or(Value::Null)))
        })
        .collect();

    let mut scope = Scope::new();
    scope.text(&mut text);
    for (name, args) in arguments.iter_mut().flatten() {
        scope.text(name);
        scope.content(args);
    }
    scope.finish();

    if let Some(scrubbed) = capped_search_text(&text, SearchKind::Assistant) {
        let hash = xxh3_64(scrubbed.as_bytes());
        drafts.push(DocDraft {
            part: 0,
            call_id: None,
            kind: SearchKind::Assistant,
            entry_id: entry_id.map(str::to_owned),
            ts_ms: ts,
            text_xxh3: hash,
            scrubbed_text: scrubbed,
        });
    }

    for (idx, (call, block)) in arguments.into_iter().zip(calls).enumerate() {
        let ordinal = idx + 1;
        let Ok(part) = u16::try_from(ordinal) else {
            *overflows += 1;
            continue;
        };
        let Some((mut name, args)) = call else {
            continue;
        };
        match args {
            Value::Object(map) => {
                for (key, value) in map {
                    name.push('\n');
                    name.push_str(&key);
                    name.push_str(": ");
                    match value {
                        Value::String(s) => name.push_str(&s),
                        other => name.push_str(&other.to_string()),
                    }
                }
            }
            Value::Null => {}
            other => {
                name.push('\n');
                name.push_str(&other.to_string());
            }
        }
        if let Some(scrubbed) = capped_search_text(&name, SearchKind::ToolCall) {
            let hash = xxh3_64(scrubbed.as_bytes());
            drafts.push(DocDraft {
                part,
                call_id: string_field(block, "id"),
                kind: SearchKind::ToolCall,
                entry_id: entry_id.map(str::to_owned),
                ts_ms: ts,
                text_xxh3: hash,
                scrubbed_text: scrubbed,
            });
        }
    }
}

// ============================================================================
// Non-DOM Streaming JSON Scanner for lines > 2 MiB (RFC-007 §3.2.2)
// ============================================================================

const RAW_META_MAX_BYTES: usize = 256 * 1024;
const RAW_EXTRACT_WINDOW_BYTES: usize = TEXT_BYTES + 1024;

struct RawObjectFields<'a>(Vec<(Cow<'a, str>, &'a RawValue)>);

impl<'de> Deserialize<'de> for RawObjectFields<'de> {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ObjVisitor;
        impl<'de> Visitor<'de> for ObjVisitor {
            type Value = RawObjectFields<'de>;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut fields = Vec::new();
                while let Some((k, v)) = map.next_entry::<Cow<'de, str>, &'de RawValue>()? {
                    fields.push((k, v));
                }
                Ok(RawObjectFields(fields))
            }
        }
        deserializer.deserialize_map(ObjVisitor)
    }
}

struct RawArrayItems<'a>(Vec<&'a RawValue>);

impl<'de> Deserialize<'de> for RawArrayItems<'de> {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ArrVisitor;
        impl<'de> Visitor<'de> for ArrVisitor {
            type Value = RawArrayItems<'de>;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a JSON array")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element::<&'de RawValue>()? {
                    items.push(item);
                }
                Ok(RawArrayItems(items))
            }
        }
        deserializer.deserialize_seq(ArrVisitor)
    }
}

fn scan_raw_object(raw: &str) -> Option<Vec<(Cow<'_, str>, &RawValue)>> {
    let mut de = serde_json::Deserializer::from_str(raw);
    RawObjectFields::deserialize(&mut de).ok().map(|f| f.0)
}

fn scan_raw_array(raw: &str) -> Option<Vec<&RawValue>> {
    let mut de = serde_json::Deserializer::from_str(raw);
    RawArrayItems::deserialize(&mut de).ok().map(|a| a.0)
}

fn raw_field<'a>(fields: &[(Cow<'a, str>, &'a RawValue)], key: &str) -> Option<&'a RawValue> {
    // JSON object semantics: last duplicate key wins (matching serde_json::Map).
    fields
        .iter()
        .rev()
        .find(|(k, _)| k.as_ref() == key)
        .map(|(_, v)| *v)
}

fn raw_str_prefix(raw: &RawValue, max_bytes: usize) -> Option<(String, usize)> {
    let s = raw.get();
    let bytes = s.as_bytes();
    if bytes.len() < 2 || bytes[0] != b'"' || bytes[bytes.len() - 1] != b'"' {
        return None;
    }
    let inner = &bytes[1..bytes.len() - 1];
    let mut out = String::with_capacity(inner.len().min(max_bytes));
    let mut pos = 0usize;
    crate::redact::decode_json_string_chunk(inner, &mut pos, &mut out, max_bytes);
    let total_len = if pos >= inner.len() {
        out.len()
    } else {
        crate::redact::json_string_decoded_len(inner)
    };
    Some((out, total_len))
}

fn raw_string_field(fields: &[(Cow<'_, str>, &RawValue)], key: &str, max_bytes: usize) -> Option<String> {
    raw_field(fields, key).and_then(|v| raw_str_prefix(v, max_bytes).map(|(s, _)| s))
}

fn raw_int_field(fields: &[(Cow<'_, str>, &RawValue)], key: &str) -> Option<i64> {
    let v = raw_field(fields, key)?;
    if v.get().len() > 64 {
        return None;
    }
    let parsed: Value = serde_json::from_str(v.get()).ok()?;
    parsed
        .as_i64()
        .or_else(|| parsed.as_f64().filter(|f| f.is_finite()).map(|f| f.round() as i64))
}

fn raw_f64_field(fields: &[(Cow<'_, str>, &RawValue)], key: &str) -> Option<f64> {
    let v = raw_field(fields, key)?;
    if v.get().len() > 64 {
        return None;
    }
    serde_json::from_str::<Value>(v.get()).ok()?.as_f64()
}

fn raw_bool_field(fields: &[(Cow<'_, str>, &RawValue)], key: &str) -> Option<bool> {
    let v = raw_field(fields, key)?;
    match v.get() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

fn raw_time_field(fields: &[(Cow<'_, str>, &RawValue)], key: &str) -> Option<i64> {
    let v = raw_field(fields, key)?;
    if v.get().starts_with('"') {
        let (s, _) = raw_str_prefix(v, 128)?;
        parse_iso_ms(&s)
    } else {
        raw_int_field(fields, key)
    }
}

fn raw_small_value(raw: &RawValue, max_bytes: usize) -> Option<Value> {
    if raw.get().len() > max_bytes {
        return None;
    }
    parse_json_lenient(raw.get()).ok()
}

struct StreamingContentScan {
    text_window: String,
    text_truncated: bool,
    content_size: i64,
    thinking: bool,
    first_text_160: Option<String>,
}

fn scan_raw_content(content: Option<&RawValue>, max_text_bytes: usize) -> StreamingContentScan {
    let mut scan = StreamingContentScan {
        text_window: String::new(),
        text_truncated: false,
        content_size: 0,
        thinking: false,
        first_text_160: None,
    };
    let Some(raw) = content else {
        return scan;
    };
    let s = raw.get();
    if s.starts_with('"') {
        if let Some((prefix, total)) = raw_str_prefix(raw, max_text_bytes) {
            scan.content_size = total as i64;
            scan.text_truncated = total > prefix.len();
            scan.text_window = prefix;
        }
        return scan;
    }
    if !s.starts_with('[') {
        return scan;
    }
    let Some(blocks) = scan_raw_array(s) else {
        return scan;
    };
    let mut any_text = false;
    for block in blocks {
        let Some(bfields) = scan_raw_object(block.get()) else {
            continue;
        };
        let btype = raw_string_field(&bfields, "type", 64);
        match btype.as_deref() {
            Some("thinking") => {
                scan.thinking = true;
            }
            Some("image") => {
                if let Some(data_raw) = raw_field(&bfields, "data") {
                    let b = data_raw.get().as_bytes();
                    if b.len() >= 2 && b[0] == b'"' && b[b.len() - 1] == b'"' {
                        scan.content_size = scan
                            .content_size
                            .saturating_add(crate::redact::json_string_decoded_len(&b[1..b.len() - 1]) as i64);
                    }
                }
            }
            Some("text") => {
                let Some(text_raw) = raw_field(&bfields, "text") else {
                    continue;
                };
                let b = text_raw.get().as_bytes();
                if b.len() < 2 || b[0] != b'"' || b[b.len() - 1] != b'"' {
                    continue;
                }
                let inner = &b[1..b.len() - 1];
                let decoded_len = crate::redact::json_string_decoded_len(inner);
                scan.content_size = scan.content_size.saturating_add(decoded_len as i64);

                if scan.first_text_160.is_none() {
                    let mut sample = String::new();
                    let mut p = 0usize;
                    crate::redact::decode_json_string_chunk(inner, &mut p, &mut sample, 1024);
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
                    crate::redact::decode_json_string_chunk(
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
    }
    scan
}

fn extract_line_streaming_large(
    kind: PdxStreamKind,
    seq: u32,
    offset: u64,
    raw_line: &str,
) -> ExtractedLine {
    let wire_len = u32::try_from(raw_line.len().saturating_add(1)).unwrap_or(u32::MAX);
    let top = scan_raw_object(raw_line);

    match kind {
        PdxStreamKind::HerderJournal => {
            let fields = top.as_deref().unwrap_or(&[]);
            let t = raw_string_field(fields, "t", 128);
            let at = raw_time_field(fields, "at");
            let step = match t.as_deref() {
                Some(kind_str @ ("step.started" | "step.completed" | "step.failed")) => {
                    raw_string_field(fields, "key", 512).map(|key| HerderStepFact {
                        kind: kind_str.to_owned(),
                        key,
                        id: raw_string_field(fields, "id", 256),
                        task: raw_string_field(fields, "task", 4096),
                        role: raw_string_field(fields, "role", 128),
                        label: raw_string_field(fields, "label", 512),
                        phase: raw_string_field(fields, "phase", 128),
                        attempt: raw_int_field(fields, "attempt"),
                        launch: raw_int_field(fields, "launch"),
                        session_id: raw_string_field(fields, "sessionId", 256),
                        session_file: raw_string_field(fields, "sessionFile", 1024),
                        status: raw_string_field(fields, "status", 128),
                        commit_sha: raw_string_field(fields, "commit", 128),
                        error_class: raw_string_field(fields, "errorClass", 256),
                        message: raw_string_field(fields, "message", 4096),
                    })
                }
                _ => None,
            };
            return ExtractedLine {
                facts: TailLineFacts {
                    seq,
                    offset,
                    wire_len,
                    entry_id: None,
                    parent_id: None,
                    entry_type: t.clone().unwrap_or_else(|| "invalid".to_owned()),
                    role: None,
                    custom_type: None,
                    ts: at,
                    tool_call_ids: Vec::new(),
                    rehydrate_from_raw: false,
                    payload: LineFactPayload::Herder(HerderLineFact {
                        t: t.clone(),
                        at,
                        title: if t.as_deref() == Some("run.started") {
                            raw_string_field(fields, "title", 1024)
                        } else {
                            None
                        },
                        repo_path: if t.as_deref() == Some("run.started") {
                            raw_string_field(fields, "repo", 1024)
                        } else {
                            None
                        },
                        base: if t.as_deref() == Some("run.started") {
                            raw_string_field(fields, "base", 256)
                        } else {
                            None
                        },
                        session_id: if t.as_deref() == Some("run.started") {
                            raw_string_field(fields, "sessionId", 256)
                        } else {
                            None
                        },
                        sha256: if matches!(t.as_deref(), Some("goal.approved" | "plan.updated")) {
                            raw_string_field(fields, "sha256", 128)
                        } else {
                            None
                        },
                        verdict: if t.as_deref() == Some("verify.completed") {
                            raw_string_field(fields, "verdict", 256)
                        } else {
                            None
                        },
                        finished_status: if t.as_deref() == Some("run.finished") {
                            raw_string_field(fields, "status", 128)
                        } else {
                            None
                        },
                        step,
                    }),
                },
                assistant_tool_calls: Vec::new(),
                doc_drafts: Vec::new(),
                tool_call_part_overflows: 0,
            };
        }
        PdxStreamKind::Session => {}
    }

    let fields = top.as_deref().unwrap_or(&[]);
    let ty = if top.is_some() {
        raw_string_field(fields, "type", 128).unwrap_or_default()
    } else {
        "invalid".to_owned()
    };
    let ts = raw_time_field(fields, "timestamp");
    let entry_id = raw_string_field(fields, "id", 256);
    let parent_id = raw_string_field(fields, "parentId", 256);
    let mut role: Option<String> = None;
    let mut custom_type: Option<String> = None;
    let mut tool_call_ids: Vec<String> = Vec::new();
    let mut assistant_tool_calls: Vec<ExtractedToolCall> = Vec::new();
    let mut doc_drafts: Vec<DocDraft> = Vec::new();
    let mut tool_call_part_overflows = 0u64;
    let mut rehydrate_from_raw = false;

    let payload = match ty.as_str() {
        "session" => SessionLineFact::Header {
            cwd: raw_string_field(fields, "cwd", 2048),
            version: raw_int_field(fields, "version"),
            parent_session: raw_string_field(fields, "parentSession", 512),
        },
        "message" => {
            let msg_fields = raw_field(fields, "message")
                .and_then(|m| scan_raw_object(m.get()))
                .unwrap_or_default();
            let role_str = raw_string_field(&msg_fields, "role", 64);
            role = role_str.clone();
            match role_str.as_deref() {
                Some("user") => {
                    let cscan = scan_raw_content(
                        raw_field(&msg_fields, "content"),
                        RAW_EXTRACT_WINDOW_BYTES,
                    );
                    let trimmed = cscan.text_window.trim();
                    let first_prompt = (!trimmed.is_empty())
                        .then(|| cut_chars(trimmed, TITLE_CHARS).to_owned());
                    let scrubbed = scrub_text(&cscan.text_window);
                    if let Some(doc_text) = capped_search_text(&scrubbed, SearchKind::User) {
                        let hash = xxh3_64(doc_text.as_bytes());
                        doc_drafts.push(DocDraft {
                            part: 0,
                            call_id: None,
                            kind: SearchKind::User,
                            entry_id: entry_id.clone(),
                            ts_ms: ts,
                            text_xxh3: hash,
                            scrubbed_text: doc_text,
                        });
                    }
                    let user_text = cut_chars(&cscan.text_window, USER_TEXT_CHARS).to_owned();
                    if cscan.text_truncated || user_text.len() > FACTS_ARGUMENTS_INLINE_LIMIT {
                        rehydrate_from_raw = true;
                    }
                    SessionLineFact::User {
                        ts,
                        user_text: if rehydrate_from_raw {
                            cut_chars(&user_text, FOLD_TEXT_INLINE_LIMIT + 1).to_owned()
                        } else {
                            user_text
                        },
                        first_prompt,
                    }
                }
                Some("assistant") => {
                    let usage_val = raw_field(&msg_fields, "usage")
                        .and_then(|u| raw_small_value(u, 4096));
                    let usage = ParsedUsage::parse(usage_val.as_ref()).unwrap_or_default();
                    let provider = raw_string_field(&msg_fields, "provider", 256);
                    let unpriced = needs_price(
                        provider.as_deref(),
                        usage.input,
                        usage.output,
                        usage.cache_read,
                        usage.cache_write,
                        usage.cost,
                    );
                    let pricing_state = if unpriced {
                        UNPRICED as u8
                    } else {
                        RECORDED as u8
                    };
                    let model = raw_string_field(&msg_fields, "model", 256)
                        .map(|m| bare_model(&m).to_owned());
                    let api = raw_string_field(&msg_fields, "api", 256);
                    let message_ts = raw_int_field(&msg_fields, "timestamp");
                    let at = ts.or_else(|| raw_time_field(&msg_fields, "timestamp"));
                    let stop_reason = raw_string_field(&msg_fields, "stopReason", 128);
                    let response_id = raw_string_field(&msg_fields, "responseId", 256);
                    let error_message = raw_string_field(&msg_fields, "errorMessage", 4096);
                    let duration_ms = raw_f64_field(&msg_fields, "durationMs");

                    let content_raw = raw_field(&msg_fields, "content");
                    let cscan = scan_raw_content(content_raw, RAW_EXTRACT_WINDOW_BYTES);
                    if cscan.text_truncated || cscan.text_window.len() > FACTS_ARGUMENTS_INLINE_LIMIT {
                        rehydrate_from_raw = true;
                    }

                    // Scrub assistant text window & bounded toolCall windows.
                    let mut text_for_doc = cscan.text_window.clone();
                    let mut tool_calls = Vec::new();
                    let mut total_args_bytes = 0usize;
                    let mut tool_doc_inputs: Vec<(u16, Option<String>, String)> = Vec::new();

                    if let Some(arr_raw) = content_raw.filter(|c| c.get().starts_with('['))
                        && let Some(blocks) = scan_raw_array(arr_raw.get())
                    {
                        let mut tc_ordinal = 0usize;
                        for block in blocks {
                            let Some(bfields) = scan_raw_object(block.get()) else {
                                continue;
                            };
                            if raw_string_field(&bfields, "type", 32).as_deref() != Some("toolCall") {
                                continue;
                            }
                            tc_ordinal += 1;
                            let part = match u16::try_from(tc_ordinal) {
                                Ok(p) => Some(p),
                                Err(_) => {
                                    tool_call_part_overflows += 1;
                                    None
                                }
                            };
                            let call_id = raw_string_field(&bfields, "id", 256);
                            let name = raw_string_field(&bfields, "name", 256);
                            let is_mem = name.as_deref().is_some_and(is_memory_tool);
                            let args_raw = raw_field(&bfields, "arguments");

                            if let Some(cid) = &call_id {
                                assistant_tool_calls.push(ExtractedToolCall {
                                    call_id: cid.clone(),
                                    name: name.clone(),
                                    arguments: None,
                                    part,
                                    is_memory: is_mem,
                                });
                                tool_call_ids.push(cid.clone());
                                let args_str = args_raw.and_then(|a| {
                                    if a.get().len() <= FACTS_TOOL_ARGS_INLINE_LIMIT {
                                        Some(a.get().to_owned())
                                    } else {
                                        rehydrate_from_raw = true;
                                        None
                                    }
                                });
                                if let Some(a) = &args_str {
                                    total_args_bytes = total_args_bytes.saturating_add(a.len());
                                }
                                tool_calls.push(ExtractedToolCall {
                                    call_id: cid.clone(),
                                    name: name.clone(),
                                    arguments: args_str,
                                    part,
                                    is_memory: is_mem,
                                });
                            }

                            if !is_mem
                                && let Some(part_num) = part
                            {
                                let mut doc_buf = name.clone().unwrap_or_default();
                                if let Some(a_raw) = args_raw {
                                    if let Some(val) = raw_small_value(a_raw, TOOL_CALL_BYTES * 2) {
                                        match val {
                                            Value::Object(map) => {
                                                for (k, v) in map {
                                                    doc_buf.push('\n');
                                                    doc_buf.push_str(&k);
                                                    doc_buf.push_str(": ");
                                                    match v {
                                                        Value::String(s) => doc_buf.push_str(&s),
                                                        other => doc_buf.push_str(&other.to_string()),
                                                    }
                                                }
                                            }
                                            Value::Null => {}
                                            other => {
                                                doc_buf.push('\n');
                                                doc_buf.push_str(&other.to_string());
                                            }
                                        }
                                    } else {
                                        // Oversized arguments: bound doc text window to TOOL_CALL_BYTES.
                                        doc_buf.push('\n');
                                        let slice_end = cut_bytes(a_raw.get(), TOOL_CALL_BYTES).len();
                                        doc_buf.push_str(&a_raw.get()[..slice_end]);
                                    }
                                }
                                tool_doc_inputs.push((part_num, call_id, doc_buf));
                            }
                        }
                    }

                    if tool_calls.len() > FACTS_TOOL_CALL_COUNT_INLINE_LIMIT
                        || total_args_bytes > FACTS_TOOL_ARGS_INLINE_LIMIT
                    {
                        rehydrate_from_raw = true;
                        tool_calls.clear();
                        tool_call_ids.clear();
                    }

                    let mut scope = Scope::new();
                    scope.text(&mut text_for_doc);
                    for (_, _, doc_text) in &mut tool_doc_inputs {
                        scope.text(doc_text);
                    }
                    scope.finish();

                    if let Some(scrubbed) = capped_search_text(&text_for_doc, SearchKind::Assistant) {
                        let hash = xxh3_64(scrubbed.as_bytes());
                        doc_drafts.push(DocDraft {
                            part: 0,
                            call_id: None,
                            kind: SearchKind::Assistant,
                            entry_id: entry_id.clone(),
                            ts_ms: ts,
                            text_xxh3: hash,
                            scrubbed_text: scrubbed,
                        });
                    }
                    for (part_num, call_id, doc_text) in tool_doc_inputs {
                        if let Some(scrubbed) = capped_search_text(&doc_text, SearchKind::ToolCall) {
                            let hash = xxh3_64(scrubbed.as_bytes());
                            doc_drafts.push(DocDraft {
                                part: part_num,
                                call_id,
                                kind: SearchKind::ToolCall,
                                entry_id: entry_id.clone(),
                                ts_ms: ts,
                                text_xxh3: hash,
                                scrubbed_text: scrubbed,
                            });
                        }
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
                    }
                }
                Some("toolResult") => {
                    let call_id = raw_string_field(&msg_fields, "toolCallId", 256);
                    if let Some(cid) = &call_id {
                        tool_call_ids.push(cid.clone());
                    }
                    let tool_name = raw_string_field(&msg_fields, "toolName", 256);
                    let is_error = raw_bool_field(&msg_fields, "isError").unwrap_or(false);
                    let cscan = scan_raw_content(
                        raw_field(&msg_fields, "content"),
                        TOOL_RESULT_BYTES + 1024,
                    );
                    let is_nested_mem = raw_field(&msg_fields, "details")
                        .and_then(|d| raw_small_value(d, RAW_META_MAX_BYTES))
                        .is_some_and(|d| {
                            d.get("nestedCalls")
                                .and_then(|nc| nc.get("calls"))
                                .and_then(Value::as_array)
                                .into_iter()
                                .flatten()
                                .any(|c| str_field(c, "name").is_some_and(is_memory_tool))
                        })
                        || raw_field(&msg_fields, "nestedCalls")
                            .and_then(|nc| raw_small_value(nc, RAW_META_MAX_BYTES))
                            .is_some_and(|nc| {
                                nc.get("calls")
                                    .and_then(Value::as_array)
                                    .into_iter()
                                    .flatten()
                                    .any(|c| str_field(c, "name").is_some_and(is_memory_tool))
                            });
                    if is_nested_mem {
                        custom_type = Some(MEMORY_CALLS_TYPE.to_owned());
                    }
                    let is_own_mem = tool_name.as_deref().is_some_and(is_memory_tool);
                    if !is_own_mem && !is_nested_mem {
                        let scrubbed = scrub_text(&cscan.text_window);
                        if let Some(doc_text) =
                            capped_search_text(&scrubbed, SearchKind::ToolResult)
                        {
                            let hash = xxh3_64(doc_text.as_bytes());
                            doc_drafts.push(DocDraft {
                                part: 0,
                                call_id: None,
                                kind: SearchKind::ToolResult,
                                entry_id: entry_id.clone(),
                                ts_ms: ts,
                                text_xxh3: hash,
                                scrubbed_text: doc_text,
                            });
                        }
                    }
                    SessionLineFact::ToolResult {
                        call_id,
                        tool_name,
                        is_error,
                        output_size: cscan.content_size,
                        ts,
                        nested_memory: is_nested_mem,
                    }
                }
                _ => SessionLineFact::Other,
            }
        }
        "usage" => {
            let u = raw_field(fields, "usage")
                .and_then(|v| raw_small_value(v, 4096))
                .and_then(|v| ParsedUsage::parse(Some(&v)));
            if let Some(u) = u {
                SessionLineFact::UsageSummary {
                    requests: 0,
                    tokens: [u.input, u.output, u.cache_read, u.cache_write],
                    recorded_cost: u.cost,
                    pricing_state: RECORDED as u8,
                }
            } else {
                SessionLineFact::Other
            }
        }
        "compaction" => {
            let usage = raw_field(fields, "usage")
                .and_then(|v| raw_small_value(v, 4096))
                .and_then(|v| ParsedUsage::parse(Some(&v)))
                .map(|u| (0, [u.input, u.output, u.cache_read, u.cache_write], u.cost, RECORDED as u8));
            let tokens_before = raw_int_field(fields, "tokensBefore");
            SessionLineFact::Compaction {
                usage,
                tokens_before,
            }
        }
        "branch_summary" => {
            let usage = raw_field(fields, "usage")
                .and_then(|v| raw_small_value(v, 4096))
                .and_then(|v| ParsedUsage::parse(Some(&v)))
                .map(|u| (0, [u.input, u.output, u.cache_read, u.cache_write], u.cost, RECORDED as u8));
            SessionLineFact::BranchSummary { usage }
        }
        "context_edit" => SessionLineFact::ContextEdit,
        "session_info" => {
            let name = raw_string_field(fields, "name", 4096);
            if let Some(n) = &name {
                let scrubbed = scrub_text(n);
                if let Some(doc_text) = capped_search_text(&scrubbed, SearchKind::Title) {
                    let hash = xxh3_64(doc_text.as_bytes());
                    doc_drafts.push(DocDraft {
                        part: 0,
                        call_id: None,
                        kind: SearchKind::Title,
                        entry_id: entry_id.clone(),
                        ts_ms: ts,
                        text_xxh3: hash,
                        scrubbed_text: doc_text,
                    });
                }
            }
            SessionLineFact::SessionInfo { name }
        }
        "custom" => {
            custom_type = raw_string_field(fields, "customType", 256);
            match custom_type.as_deref() {
                Some(SESSION_KIND_CUSTOM_TYPE) => {
                    let k = raw_field(fields, "data").and_then(|d| {
                        scan_raw_object(d.get())
                            .and_then(|df| raw_string_field(&df, "kind", 64))
                            .or_else(|| serde_json::from_str::<String>(d.get()).ok())
                    });
                    match k.as_deref() {
                        Some(v @ ("agent" | "conversation")) => SessionLineFact::SessionKind {
                            kind: v.to_owned(),
                        },
                        _ => SessionLineFact::Other,
                    }
                }
                Some(CONTEXT_SNAPSHOT_CUSTOM_TYPE) => {
                    let hash = raw_field(fields, "data")
                        .and_then(|d| scan_raw_object(d.get()))
                        .and_then(|df| raw_string_field(&df, "hash", 256));
                    match hash {
                        Some(h) => SessionLineFact::ContextSnapshot { hash: h },
                        None => SessionLineFact::Other,
                    }
                }
                Some(SPOKESMAN_CUSTOM_TYPE) => {
                    let df = raw_field(fields, "data")
                        .and_then(|d| scan_raw_object(d.get()))
                        .unwrap_or_default();
                    let target = raw_string_field(&df, "targetEntryId", 256)
                        .filter(|s| !s.is_empty());
                    match target {
                        Some(t) => {
                            rehydrate_from_raw = true;
                            SessionLineFact::SpokesmanRewrite {
                                target_entry_id: t,
                                original_text: String::new(),
                                rewritten_text: String::new(),
                                original_model: raw_string_field(&df, "originalModel", 256)
                                    .filter(|s| !s.trim().is_empty())
                                    .map(|s| bare_model(&s).to_owned()),
                                spokesman_model: raw_string_field(&df, "spokesmanModel", 256)
                                    .filter(|s| !s.trim().is_empty())
                                    .map(|s| bare_model(&s).to_owned()),
                            }
                        }
                        None => SessionLineFact::Other,
                    }
                }
                _ => SessionLineFact::Other,
            }
        }
        "custom_message" => {
            custom_type = raw_string_field(fields, "customType", 256);
            let display = raw_bool_field(fields, "display").unwrap_or(false);
            let text = if display {
                let cscan = scan_raw_content(
                    raw_field(fields, "content"),
                    FOLD_TEXT_INLINE_LIMIT * 4,
                );
                if cscan.text_truncated || cscan.text_window.len() > FACTS_ARGUMENTS_INLINE_LIMIT {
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

    let facts = TailLineFacts {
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

    ExtractedLine {
        facts,
        assistant_tool_calls,
        doc_drafts,
        tool_call_part_overflows,
    }
}

pub fn extract_line(
    kind: PdxStreamKind,
    seq: u32,
    offset: u64,
    raw_line: &str,
    config: &EngineConfig,
) -> ExtractedLine {
    if raw_line.len() > redact::MAX_DOM_JSON_BYTES {
        return extract_line_streaming_large(kind, seq, offset, raw_line);
    }
    let wire_len = u32::try_from(raw_line.len().saturating_add(1)).unwrap_or(u32::MAX);
    let parsed: Option<Value> = parse_json_lenient(raw_line).ok().filter(Value::is_object);
    let empty = Value::Null;

    match kind {
        PdxStreamKind::HerderJournal => {
            let v = parsed.as_ref().unwrap_or(&empty);
            let t = string_field(v, "t");
            let at = time_field(v, "at");
            let step = match t.as_deref() {
                Some(kind_str @ ("step.started" | "step.completed" | "step.failed")) => {
                    str_field(v, "key").map(|key| HerderStepFact {
                        kind: kind_str.to_owned(),
                        key: key.to_owned(),
                        id: string_field(v, "id"),
                        task: string_field(v, "task"),
                        role: string_field(v, "role"),
                        label: string_field(v, "label"),
                        phase: string_field(v, "phase"),
                        attempt: int_field(v, "attempt"),
                        launch: int_field(v, "launch"),
                        session_id: string_field(v, "sessionId"),
                        session_file: string_field(v, "sessionFile"),
                        status: string_field(v, "status"),
                        commit_sha: string_field(v, "commit"),
                        error_class: string_field(v, "errorClass"),
                        message: string_field(v, "message"),
                    })
                }
                _ => None,
            };
            return ExtractedLine {
                facts: TailLineFacts {
                    seq,
                    offset,
                    wire_len,
                    entry_id: None,
                    parent_id: None,
                    entry_type: t.clone().unwrap_or_else(|| "invalid".to_owned()),
                    role: None,
                    custom_type: None,
                    ts: at,
                    tool_call_ids: Vec::new(),
                    rehydrate_from_raw: false,
                    payload: LineFactPayload::Herder(HerderLineFact {
                        t: t.clone(),
                        at,
                        title: if t.as_deref() == Some("run.started") {
                            string_field(v, "title")
                        } else {
                            None
                        },
                        repo_path: if t.as_deref() == Some("run.started") {
                            string_field(v, "repo")
                        } else {
                            None
                        },
                        base: if t.as_deref() == Some("run.started") {
                            string_field(v, "base")
                        } else {
                            None
                        },
                        session_id: if t.as_deref() == Some("run.started") {
                            string_field(v, "sessionId")
                        } else {
                            None
                        },
                        sha256: if matches!(t.as_deref(), Some("goal.approved" | "plan.updated")) {
                            string_field(v, "sha256")
                        } else {
                            None
                        },
                        verdict: if t.as_deref() == Some("verify.completed") {
                            string_field(v, "verdict")
                        } else {
                            None
                        },
                        finished_status: if t.as_deref() == Some("run.finished") {
                            string_field(v, "status")
                        } else {
                            None
                        },
                        step,
                    }),
                },
                assistant_tool_calls: Vec::new(),
                doc_drafts: Vec::new(),
                tool_call_part_overflows: 0,
            };
        }
        PdxStreamKind::Session => {}
    }

    let mut v_mut = parsed;
    let ty = if let Some(v) = v_mut.as_ref() {
        str_field(v, "type").unwrap_or("").to_owned()
    } else {
        "invalid".to_owned()
    };
    let v_ref = v_mut.as_ref().unwrap_or(&empty);
    let ts = time_field(v_ref, "timestamp");
    let entry_id = string_field(v_ref, "id");
    let parent_id = string_field(v_ref, "parentId");
    let mut role: Option<String> = None;
    let mut custom_type: Option<String> = None;
    let mut tool_call_ids: Vec<String> = Vec::new();
    let mut assistant_tool_calls: Vec<ExtractedToolCall> = Vec::new();
    let mut doc_drafts: Vec<DocDraft> = Vec::new();
    let mut tool_call_part_overflows = 0u64;
    let mut rehydrate_from_raw = false;

    let payload = match ty.as_str() {
        "session" => SessionLineFact::Header {
            cwd: string_field(v_ref, "cwd"),
            version: int_field(v_ref, "version"),
            parent_session: string_field(v_ref, "parentSession"),
        },
        "message" => {
            let role_str = v_ref
                .get("message")
                .and_then(|m| str_field(m, "role"))
                .map(str::to_owned);
            role = role_str.clone();
            match role_str.as_deref() {
                Some("user") => {
                    let message = v_ref.get("message").unwrap_or(&empty);
                    let full_text = content_text(message.get("content"));
                    let trimmed = full_text.trim();
                    let first_prompt = (!trimmed.is_empty())
                        .then(|| cut_chars(trimmed, TITLE_CHARS).to_owned());
                    let scrubbed = scrub_text(&full_text);
                    if let Some(doc_text) = capped_search_text(&scrubbed, SearchKind::User) {
                        let hash = xxh3_64(doc_text.as_bytes());
                        doc_drafts.push(DocDraft {
                            part: 0,
                            call_id: None,
                            kind: SearchKind::User,
                            entry_id: entry_id.clone(),
                            ts_ms: ts,
                            text_xxh3: hash,
                            scrubbed_text: doc_text,
                        });
                    }
                    let user_text = cut_chars(&full_text, USER_TEXT_CHARS).to_owned();
                    if user_text.len() > FACTS_ARGUMENTS_INLINE_LIMIT {
                        rehydrate_from_raw = true;
                    }
                    SessionLineFact::User {
                        ts,
                        user_text: if rehydrate_from_raw {
                            cut_chars(&user_text, FOLD_TEXT_INLINE_LIMIT + 1).to_owned()
                        } else {
                            user_text
                        },
                        first_prompt,
                    }
                }
                Some("assistant") => {
                    let message = v_ref.get("message").unwrap_or(&empty);
                    let usage = ParsedUsage::parse(message.get("usage")).unwrap_or_default();
                    let provider = string_field(message, "provider");
                    let unpriced = needs_price(
                        provider.as_deref(),
                        usage.input,
                        usage.output,
                        usage.cache_read,
                        usage.cache_write,
                        usage.cost,
                    );
                    let pricing_state = if unpriced {
                        UNPRICED as u8
                    } else {
                        RECORDED as u8
                    };
                    let model = str_field(message, "model").map(|m| bare_model(m).to_owned());
                    let api = string_field(message, "api");
                    let message_ts = int_field(message, "timestamp");
                    let at = ts.or_else(|| time_field(message, "timestamp"));
                    let stop_reason = string_field(message, "stopReason");
                    let response_id = string_field(message, "responseId");
                    let error_message = string_field(message, "errorMessage");
                    let duration_ms = message.get("durationMs").and_then(Value::as_f64);

                    let blocks = message
                        .get("content")
                        .and_then(Value::as_array)
                        .map(Vec::as_slice)
                        .unwrap_or_default();
                    let mut thinking = false;
                    let mut first_text: Option<String> = None;
                    for b in blocks {
                        match str_field(b, "type") {
                            Some("thinking") => thinking = true,
                            Some("text") if first_text.is_none() => {
                                first_text = str_field(b, "text")
                                    .map(strip_marker)
                                    .filter(|t| !t.trim().is_empty())
                                    .map(one_line)
                                    .map(|mut s| {
                                        cut_to(&mut s, SUMMARY_CHARS);
                                        s
                                    });
                            }
                            _ => {}
                        }
                    }

                    let full_text = content_text(message.get("content"));
                    let final_text = (!full_text.trim().is_empty()).then_some(full_text);
                    if final_text
                        .as_ref()
                        .is_some_and(|t| t.len() > FACTS_ARGUMENTS_INLINE_LIMIT)
                    {
                        rehydrate_from_raw = true;
                    }

                    let mut tool_calls = Vec::new();
                    let mut total_args_bytes = 0usize;
                    for (idx, block) in blocks
                        .iter()
                        .filter(|b| str_field(b, "type") == Some("toolCall"))
                        .enumerate()
                    {
                        let ordinal = idx + 1;
                        let part = u16::try_from(ordinal).ok();
                        let Some(call_id) = string_field(block, "id") else {
                            continue;
                        };
                        let name = string_field(block, "name");
                        let is_mem = name.as_deref().is_some_and(is_memory_tool);
                        assistant_tool_calls.push(ExtractedToolCall {
                            call_id: call_id.clone(),
                            name: name.clone(),
                            arguments: None,
                            part,
                            is_memory: is_mem,
                        });
                        tool_call_ids.push(call_id.clone());
                        let args_str = block.get("arguments").map(Value::to_string);
                        if let Some(a) = &args_str {
                            total_args_bytes = total_args_bytes.saturating_add(a.len());
                        }
                        tool_calls.push(ExtractedToolCall {
                            call_id,
                            name,
                            arguments: args_str,
                            part,
                            is_memory: is_mem,
                        });
                    }
                    if tool_calls.len() > FACTS_TOOL_CALL_COUNT_INLINE_LIMIT
                        || total_args_bytes > FACTS_TOOL_ARGS_INLINE_LIMIT
                    {
                        rehydrate_from_raw = true;
                        tool_calls.clear();
                        tool_call_ids.clear();
                    }

                    // Run structural pre-pass on large lines (> 256 KiB) before Scope discovery
                    if raw_line.len() > config.large_line_extract_bytes
                        && let Some(msg_obj) = v_mut
                            .as_mut()
                            .and_then(|root| root.get_mut("message"))
                            .and_then(|m| m.get_mut("content"))
                    {
                        prepass_strip_images_in_content(msg_obj);
                    }
                    let msg_content = v_mut
                        .as_ref()
                        .and_then(|root| root.get("message"))
                        .and_then(|m| m.get("content"));
                    extract_assistant_docs(
                        seq,
                        entry_id.as_deref(),
                        ts,
                        msg_content,
                        &mut doc_drafts,
                        &mut tool_call_part_overflows,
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
                        summary_160: first_text,
                        final_text: if rehydrate_from_raw {
                            final_text
                                .as_deref()
                                .map(|t| cut_chars(t, FOLD_TEXT_INLINE_LIMIT + 1).to_owned())
                        } else {
                            final_text
                        },
                        thinking,
                        duration_ms,
                        tool_calls,
                        tool_call_ids: tool_call_ids.clone(),
                    }
                }
                Some("toolResult") => {
                    let message = v_ref.get("message").unwrap_or(&empty);
                    let call_id = string_field(message, "toolCallId");
                    if let Some(cid) = &call_id {
                        tool_call_ids.push(cid.clone());
                    }
                    let tool_name = string_field(message, "toolName");
                    let is_error = message
                        .get("isError")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let size = content_size(message.get("content"));
                    let is_nested_mem = nested_memory(message);
                    if is_nested_mem {
                        custom_type = Some(MEMORY_CALLS_TYPE.to_owned());
                    }
                    let is_own_mem = tool_name.as_deref().is_some_and(is_memory_tool);
                    if !is_own_mem && !is_nested_mem {
                        if raw_line.len() > config.large_line_extract_bytes
                            && let Some(msg_content) = v_mut
                                .as_mut()
                                .and_then(|root| root.get_mut("message"))
                                .and_then(|m| m.get_mut("content"))
                        {
                            prepass_strip_images_in_content(msg_content);
                        }
                        let msg_content = v_mut
                            .as_ref()
                            .and_then(|root| root.get("message"))
                            .and_then(|m| m.get("content"));
                        let text = content_text(msg_content);
                        let scrubbed = scrub_text(&text);
                        if let Some(doc_text) =
                            capped_search_text(&scrubbed, SearchKind::ToolResult)
                        {
                            let hash = xxh3_64(doc_text.as_bytes());
                            doc_drafts.push(DocDraft {
                                part: 0,
                                call_id: None,
                                kind: SearchKind::ToolResult,
                                entry_id: entry_id.clone(),
                                ts_ms: ts,
                                text_xxh3: hash,
                                scrubbed_text: doc_text,
                            });
                        }
                    }
                    SessionLineFact::ToolResult {
                        call_id,
                        tool_name,
                        is_error,
                        output_size: size,
                        ts,
                        nested_memory: is_nested_mem,
                    }
                }
                _ => SessionLineFact::Other,
            }
        }
        "usage" => {
            if let Some(u) = ParsedUsage::parse(v_ref.get("usage")) {
                SessionLineFact::UsageSummary {
                    requests: 0,
                    tokens: [u.input, u.output, u.cache_read, u.cache_write],
                    recorded_cost: u.cost,
                    pricing_state: RECORDED as u8,
                }
            } else {
                SessionLineFact::Other
            }
        }
        "compaction" => {
            let usage = ParsedUsage::parse(v_ref.get("usage"))
                .map(|u| (0, [u.input, u.output, u.cache_read, u.cache_write], u.cost, RECORDED as u8));
            let tokens_before = v_ref
                .get("tokensBefore")
                .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f.round() as i64)));
            SessionLineFact::Compaction {
                usage,
                tokens_before,
            }
        }
        "branch_summary" => {
            let usage = ParsedUsage::parse(v_ref.get("usage"))
                .map(|u| (0, [u.input, u.output, u.cache_read, u.cache_write], u.cost, RECORDED as u8));
            SessionLineFact::BranchSummary { usage }
        }
        "context_edit" => SessionLineFact::ContextEdit,
        "session_info" => {
            let name = string_field(v_ref, "name");
            if let Some(n) = &name {
                let scrubbed = scrub_text(n);
                if let Some(doc_text) = capped_search_text(&scrubbed, SearchKind::Title) {
                    let hash = xxh3_64(doc_text.as_bytes());
                    doc_drafts.push(DocDraft {
                        part: 0,
                        call_id: None,
                        kind: SearchKind::Title,
                        entry_id: entry_id.clone(),
                        ts_ms: ts,
                        text_xxh3: hash,
                        scrubbed_text: doc_text,
                    });
                }
            }
            SessionLineFact::SessionInfo { name }
        }
        "custom" => {
            custom_type = string_field(v_ref, "customType");
            let data = v_ref.get("data").unwrap_or(&empty);
            match custom_type.as_deref() {
                Some(SESSION_KIND_CUSTOM_TYPE) => {
                    let k = str_field(data, "kind").or_else(|| data.as_str());
                    match k {
                        Some(v @ ("agent" | "conversation")) => SessionLineFact::SessionKind {
                            kind: v.to_owned(),
                        },
                        _ => SessionLineFact::Other,
                    }
                }
                Some(LINK_CUSTOM_TYPE) if data.is_object() => {
                    let herder = data.get("herder").filter(|h| h.is_object());
                    let h = |k: &str| herder.and_then(|h| string_field(h, k));
                    let hi = |k: &str| herder.and_then(|h| int_field(h, k));
                    let parent_file = string_field(data, "parentSessionFile");
                    let parent_id = string_field(data, "parentSessionId")
                        .or_else(|| parent_file.as_deref().and_then(session_id_from_file));
                    SessionLineFact::SessionLink {
                        data_json: data.to_string(),
                        kind: string_field(data, "kind"),
                        parent_session_id: parent_id,
                        parent_session_file: parent_file,
                        parent_tool_call_id: string_field(data, "parentToolCallId"),
                        agent_id: string_field(data, "agentId"),
                        parent_agent_id: string_field(data, "parentAgentId"),
                        workflow_id: string_field(data, "workflowId"),
                        agent_type: string_field(data, "agentType"),
                        description: string_field(data, "description"),
                        herder_run_id: h("runId"),
                        herder_step_key: h("stepKey"),
                        herder_step_id: h("stepId"),
                        herder_role: h("role"),
                        herder_attempt: hi("attempt"),
                        herder_launch: hi("launch"),
                    }
                }
                Some(TIMING_CUSTOM_TYPE) => {
                    let target = str_field(data, "targetEntryId")
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    let timing_json = requests::timing(data);
                    match (target, timing_json) {
                        (Some(target_entry_id), Some(timing_json)) => {
                            let parsed_t = serde_json::from_str::<Value>(&timing_json).ok();
                            let sent_at = parsed_t
                                .as_ref()
                                .and_then(|o| o.get("sentAt"))
                                .and_then(Value::as_i64);
                            let first_token_at = parsed_t
                                .as_ref()
                                .and_then(|o| o.get("firstTokenAt"))
                                .and_then(Value::as_i64);
                            SessionLineFact::Timing {
                                target_entry_id,
                                timing_json,
                                sent_at,
                                first_token_at,
                            }
                        }
                        _ => SessionLineFact::Other,
                    }
                }
                Some(COMMAND_CUSTOM_TYPE) => {
                    let parsed_cmd = (|| -> Option<(String, String, Option<String>)> {
                        let d = data.as_object()?;
                        let command = d.get("command")?.as_str().filter(|c| !c.is_empty())?;
                        let kind = d
                            .get("kind")?
                            .as_str()
                            .filter(|k| ["extension", "template", "skill"].contains(k))?;
                        let extension = match d.get("extension") {
                            None | Some(Value::Null) => None,
                            Some(Value::String(e)) => Some(e.clone()),
                            Some(_) => return None,
                        };
                        Some((command.to_owned(), kind.to_owned(), extension))
                    })();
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
                Some(CONTEXT_SNAPSHOT_CUSTOM_TYPE) => {
                    if let Some(hash) = data.get("hash").and_then(Value::as_str) {
                        SessionLineFact::ContextSnapshot {
                            hash: hash.to_owned(),
                        }
                    } else {
                        SessionLineFact::Other
                    }
                }
                Some(SPOKESMAN_CUSTOM_TYPE) => {
                    let target = data["targetEntryId"].as_str().filter(|s| !s.is_empty());
                    let orig = data["originalText"].as_str().filter(|s| !s.trim().is_empty());
                    let rewr = data["rewrittenText"].as_str().filter(|s| !s.trim().is_empty());
                    match (target, orig, rewr) {
                        (Some(t), Some(o), Some(r)) => {
                            let om = data["originalModel"]
                                .as_str()
                                .filter(|s| !s.trim().is_empty())
                                .map(|s| bare_model(s).to_owned());
                            let sm = data["spokesmanModel"]
                                .as_str()
                                .filter(|s| !s.trim().is_empty())
                                .map(|s| bare_model(s).to_owned());
                            if o.len() > FACTS_REWRITE_INLINE_LIMIT
                                || r.len() > FACTS_REWRITE_INLINE_LIMIT
                            {
                                rehydrate_from_raw = true;
                                SessionLineFact::SpokesmanRewrite {
                                    target_entry_id: t.to_owned(),
                                    original_text: String::new(),
                                    rewritten_text: String::new(),
                                    original_model: om,
                                    spokesman_model: sm,
                                }
                            } else {
                                SessionLineFact::SpokesmanRewrite {
                                    target_entry_id: t.to_owned(),
                                    original_text: o.to_owned(),
                                    rewritten_text: r.to_owned(),
                                    original_model: om,
                                    spokesman_model: sm,
                                }
                            }
                        }
                        _ => SessionLineFact::Other,
                    }
                }
                _ => SessionLineFact::Other,
            }
        }
        "custom_message" => {
            custom_type = string_field(v_ref, "customType");
            let display = v_ref
                .get("display")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let text = if display {
                content_text(v_ref.get("content"))
            } else {
                String::new()
            };
            if text.len() > FACTS_ARGUMENTS_INLINE_LIMIT {
                rehydrate_from_raw = true;
            }
            SessionLineFact::CustomMessage {
                display,
                custom_type: custom_type.clone(),
                text: if rehydrate_from_raw {
                    cut_chars(&text, FOLD_TEXT_INLINE_LIMIT + 1).to_owned()
                } else {
                    text
                },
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
                SessionLineFact::User { user_text, .. } => {
                    *user_text = cut_chars(user_text, FOLD_TEXT_INLINE_LIMIT + 1).to_owned();
                    if user_text.len() > 8192 {
                        *user_text = cut_chars(user_text, 200).to_owned();
                    }
                }
                SessionLineFact::Assistant {
                    final_text,
                    error_message,
                    tool_calls,
                    tool_call_ids: inner_ids,
                    ..
                } => {
                    if let Some(ft) = final_text {
                        *ft = cut_chars(ft, FOLD_TEXT_INLINE_LIMIT + 1).to_owned();
                        if ft.len() > 8192 {
                            *ft = cut_chars(ft, 200).to_owned();
                        }
                    }
                    if let Some(em) = error_message
                        && em.len() > 4096
                    {
                        *em = cut_chars(em, 200).to_owned();
                    }
                    tool_calls.clear();
                    inner_ids.clear();
                }
                SessionLineFact::CustomMessage { text, .. } => {
                    *text = cut_chars(text, FOLD_TEXT_INLINE_LIMIT + 1).to_owned();
                    if text.len() > 8192 {
                        *text = cut_chars(text, 200).to_owned();
                    }
                }
                SessionLineFact::SpokesmanRewrite {
                    original_text,
                    rewritten_text,
                    ..
                } => {
                    original_text.clear();
                    rewritten_text.clear();
                }
                _ => {}
            }
        }
    }

    ExtractedLine {
        facts,
        assistant_tool_calls,
        doc_drafts,
        tool_call_part_overflows,
    }
}

/// Rehydrates oversized arguments/texts from the raw `.jsonl` line when `seal` writes `.pdx`.
/// Uses the non-DOM `RawValue` scanner for lines `> 2 MiB` (`RFC-007` §3.2.2).
pub fn rehydrate_line_facts_for_pdx(
    kind: PdxStreamKind,
    raw_line: &str,
    facts: &mut TailLineFacts,
    config: &EngineConfig,
) {
    if !facts.rehydrate_from_raw {
        return;
    }
    if raw_line.len() > redact::MAX_DOM_JSON_BYTES {
        let Some(top) = scan_raw_object(raw_line) else {
            return;
        };
        let mut rebuilt_top_ids: Option<Vec<String>> = None;
        match (kind, &mut facts.payload) {
            (PdxStreamKind::Session, LineFactPayload::Session(SessionLineFact::User { user_text, .. })) => {
                if let Some(msg) = raw_field(&top, "message").and_then(|m| scan_raw_object(m.get())) {
                    let cscan = scan_raw_content(raw_field(&msg, "content"), USER_TEXT_CHARS * 4);
                    *user_text = cut_chars(&cscan.text_window, USER_TEXT_CHARS).to_owned();
                }
            }
            (
                PdxStreamKind::Session,
                LineFactPayload::Session(SessionLineFact::Assistant {
                    final_text,
                    error_message,
                    tool_calls,
                    tool_call_ids: inner_ids,
                    ..
                }),
            ) => {
                if let Some(msg) = raw_field(&top, "message").and_then(|m| scan_raw_object(m.get())) {
                    let content_raw = raw_field(&msg, "content");
                    let cscan = scan_raw_content(content_raw, FOLD_TEXT_INLINE_LIMIT * 4);
                    *final_text = (!cscan.text_window.trim().is_empty()).then_some(cscan.text_window);
                    *error_message = raw_string_field(&msg, "errorMessage", 4096);
                    let mut rebuilt_calls = Vec::new();
                    let mut rebuilt_ids = Vec::new();
                    if let Some(arr) = content_raw.filter(|c| c.get().starts_with('['))
                        && let Some(blocks) = scan_raw_array(arr.get())
                    {
                        let mut ordinal = 0usize;
                        for block in blocks {
                            let Some(bf) = scan_raw_object(block.get()) else {
                                continue;
                            };
                            if raw_string_field(&bf, "type", 32).as_deref() != Some("toolCall") {
                                continue;
                            }
                            ordinal += 1;
                            let part = u16::try_from(ordinal).ok();
                            let Some(call_id) = raw_string_field(&bf, "id", 256) else {
                                continue;
                            };
                            rebuilt_ids.push(call_id.clone());
                            let name = raw_string_field(&bf, "name", 256);
                            let is_mem = name.as_deref().is_some_and(is_memory_tool);
                            let args_str = raw_field(&bf, "arguments").and_then(|a| {
                                if a.get().len() <= RAW_META_MAX_BYTES {
                                    Some(a.get().to_owned())
                                } else {
                                    None
                                }
                            });
                            rebuilt_calls.push(ExtractedToolCall {
                                call_id,
                                name,
                                arguments: args_str,
                                part,
                                is_memory: is_mem,
                            });
                        }
                    }
                    *tool_calls = rebuilt_calls;
                    *inner_ids = rebuilt_ids.clone();
                    rebuilt_top_ids = Some(rebuilt_ids);
                }
            }
            (
                PdxStreamKind::Session,
                LineFactPayload::Session(SessionLineFact::CustomMessage { text, .. }),
            ) => {
                let cscan = scan_raw_content(raw_field(&top, "content"), FOLD_TEXT_INLINE_LIMIT * 4);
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
                if let Some(df) = raw_field(&top, "data").and_then(|d| scan_raw_object(d.get())) {
                    if let Some(o) = raw_string_field(&df, "originalText", RAW_META_MAX_BYTES) {
                        *original_text = o;
                    }
                    if let Some(r) = raw_string_field(&df, "rewrittenText", RAW_META_MAX_BYTES) {
                        *rewritten_text = r;
                    }
                }
            }
            _ => {}
        }
        if let Some(ids) = rebuilt_top_ids {
            facts.tool_call_ids = ids;
        }
        return;
    }
    let Some(parsed) = parse_json_lenient(raw_line).ok().filter(Value::is_object) else {
        return;
    };
    let _ = config;
    let mut rebuilt_top_ids: Option<Vec<String>> = None;
    match (kind, &mut facts.payload) {
        (PdxStreamKind::Session, LineFactPayload::Session(SessionLineFact::User { user_text, .. })) => {
            if let Some(msg) = parsed.get("message") {
                let full = content_text(msg.get("content"));
                *user_text = cut_chars(&full, USER_TEXT_CHARS).to_owned();
            }
        }
        (
            PdxStreamKind::Session,
            LineFactPayload::Session(SessionLineFact::Assistant {
                final_text,
                error_message,
                tool_calls,
                tool_call_ids: inner_ids,
                ..
            }),
        ) => {
            if let Some(msg) = parsed.get("message") {
                let full = content_text(msg.get("content"));
                *final_text = (!full.trim().is_empty()).then_some(full);
                *error_message = string_field(msg, "errorMessage");
                let blocks = msg
                    .get("content")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or_default();
                let mut rebuilt_calls = Vec::new();
                let mut rebuilt_ids = Vec::new();
                for (idx, block) in blocks
                    .iter()
                    .filter(|b| str_field(b, "type") == Some("toolCall"))
                    .enumerate()
                {
                    let ordinal = idx + 1;
                    let part = u16::try_from(ordinal).ok();
                    let Some(call_id) = string_field(block, "id") else {
                        continue;
                    };
                    rebuilt_ids.push(call_id.clone());
                    let name = string_field(block, "name");
                    let is_mem = name.as_deref().is_some_and(is_memory_tool);
                    let args_str = block.get("arguments").map(Value::to_string);
                    rebuilt_calls.push(ExtractedToolCall {
                        call_id,
                        name,
                        arguments: args_str,
                        part,
                        is_memory: is_mem,
                    });
                }
                *tool_calls = rebuilt_calls;
                *inner_ids = rebuilt_ids.clone();
                rebuilt_top_ids = Some(rebuilt_ids);
            }
        }
        (
            PdxStreamKind::Session,
            LineFactPayload::Session(SessionLineFact::CustomMessage { text, .. }),
        ) => {
            *text = content_text(parsed.get("content"));
        }
        (
            PdxStreamKind::Session,
            LineFactPayload::Session(SessionLineFact::SpokesmanRewrite {
                original_text,
                rewritten_text,
                ..
            }),
        ) => {
            let data = &parsed["data"];
            if let Some(o) = data["originalText"].as_str() {
                *original_text = o.to_owned();
            }
            if let Some(r) = data["rewrittenText"].as_str() {
                *rewritten_text = r.to_owned();
            }
        }
        _ => {}
    }
    if let Some(ids) = rebuilt_top_ids {
        facts.tool_call_ids = ids;
    }
}

// ============================================================================
// FoldState (< 16 KiB invariant) & Synchronous Folding inside Meta::tx
// ============================================================================

#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, PartialEq)]
pub enum FoldState {
    Session(SessionFoldCheckpoint),
    Herder(HerderFoldCheckpoint),
}

impl FoldState {
    pub fn new_session(session_id: String, device: String) -> Self {
        Self::Session(SessionFoldCheckpoint {
            session_id,
            device,
            kind: "agent".to_owned(),
            project: None,
            project_key: None,
            is_child_link: false,
            entry_kind: None,
            cwd: None,
            name: None,
            title: None,
            first_prompt: None,
            version: None,
            header_parent: None,
            started_at: None,
            last_at: 0,
            entry_count: 0,
            turn_count: 0,
            models: Vec::new(),
            tokens: [0; 4],
            recorded_cost: 0.0,
            parent_session_id: None,
            link: None,
            child_count: 0,
            herder_run_id: None,
            repository: None,
            open_turn: None,
            run_in_progress: false,
            run_progress: RunProgressState::default(),
            last_llm_timing: None,
        })
    }

    pub fn new_herder(run_id: String, device: String) -> Self {
        Self::Herder(HerderFoldCheckpoint {
            run_id,
            device,
            repo: None,
            project_key: None,
            repo_path: None,
            title: None,
            base: None,
            session_id: None,
            status: "drafting".to_owned(),
            verdict: None,
            goal_sha256: None,
            plan_sha256: None,
            goal_approved: false,
            delivered: false,
            finished_status: None,
            started_at: None,
            last_at: 0,
            event_count: 0,
            step_count: 0,
            open_steps: Vec::new(),
        })
    }

    pub fn to_checkpoint(&self) -> PdxFoldCheckpoint {
        match self {
            Self::Session(s) => PdxFoldCheckpoint::Session(s.clone()),
            Self::Herder(h) => PdxFoldCheckpoint::Herder(h.clone()),
        }
    }

    pub fn from_checkpoint(cp: PdxFoldCheckpoint) -> Self {
        match cp {
            PdxFoldCheckpoint::Session(s) => Self::Session(s),
            PdxFoldCheckpoint::Herder(h) => Self::Herder(h),
        }
    }

    /// Serializes `FoldState` for `streams.fold`, enforcing `< FOLD_MAX_BYTES` (`16 KiB`).
    /// Spills `open_turn.user_text` / `open_turn.final_text` to their `PdxSpillRef`s if inline
    /// text exceeds `FOLD_TEXT_INLINE_LIMIT` or total encoded size approaches 16 KiB.
    pub fn encode_bounded(&mut self) -> CoreResult<Vec<u8>> {
        if let Self::Session(s) = self
            && let Some(turn) = &mut s.open_turn
        {
            if turn.user_text.len() > FOLD_TEXT_INLINE_LIMIT {
                if turn.user_text_spill.is_some() {
                    turn.user_text = cut_chars(&turn.user_text, 200).to_owned();
                } else {
                    turn.user_text = cut_chars(&turn.user_text, FOLD_TEXT_INLINE_LIMIT).to_owned();
                }
            }
            if turn
                .final_text
                .as_ref()
                .is_some_and(|t| t.len() > FOLD_TEXT_INLINE_LIMIT)
            {
                if turn.final_text_spill.is_some() {
                    turn.final_text = None;
                } else if let Some(t) = &mut turn.final_text {
                    *t = cut_chars(t, FOLD_TEXT_INLINE_LIMIT).to_owned();
                }
            }
        }
        let mut encoded = crate::pdx::encode_fold_checkpoint(&self.to_checkpoint())?;
        if encoded.len() >= FOLD_MAX_BYTES {
            // Emergency trim of spillable inline turn text and link JSON if needed.
            if let Self::Session(s) = self {
                if let Some(turn) = &mut s.open_turn {
                    if turn.user_text_spill.is_some() {
                        turn.user_text.clear();
                    } else {
                        turn.user_text = cut_chars(&turn.user_text, 200).to_owned();
                    }
                    turn.final_text = None;
                }
                encoded = crate::pdx::encode_fold_checkpoint(&PdxFoldCheckpoint::Session(s.clone()))?;
                if encoded.len() >= FOLD_MAX_BYTES {
                    s.link = None;
                    encoded = crate::pdx::encode_fold_checkpoint(&PdxFoldCheckpoint::Session(s.clone()))?;
                }
            }
        }
        assert_fold_bound(&encoded)?;
        Ok(encoded)
    }

    pub fn decode(bytes: &[u8]) -> CoreResult<Self> {
        Ok(Self::from_checkpoint(crate::pdx::decode_fold_checkpoint(bytes)?))
    }
}

pub fn compute_session_kind(meta_json: Option<&str>, entry_kind: Option<&str>) -> &'static str {
    if entry_kind == Some("conversation") {
        return "conversation";
    }
    let meta: Value = meta_json
        .and_then(|m| serde_json::from_str(m).ok())
        .unwrap_or(Value::Null);
    if str_field(&meta, "kind") == Some("conversation") {
        return "conversation";
    }
    "agent"
}

pub fn compute_session_project(
    meta_json: Option<&str>,
    link_json: Option<&str>,
    cwd: Option<&str>,
) -> Option<String> {
    let kind = compute_session_kind(meta_json, None);
    compute_session_project_for_kind(kind, meta_json, link_json, cwd)
}

/// Derives `sessions.project` display name, strictly skipping `cwd.map(basename)` fallback
/// whenever explicit `kind == "conversation"` (RFC-008 §4.1.2).
pub fn compute_session_project_for_kind(
    kind: &str,
    meta_json: Option<&str>,
    link_json: Option<&str>,
    cwd: Option<&str>,
) -> Option<String> {
    if kind == "conversation" {
        return None;
    }
    let meta: Value = meta_json
        .and_then(|m| serde_json::from_str(m).ok())
        .unwrap_or(Value::Null);
    let link: Option<Value> = link_json.and_then(|l| serde_json::from_str(l).ok());
    str_field(&meta, "project")
        .filter(|p| valid_project(p))
        .or_else(|| {
            link.as_ref()
                .and_then(|l| l.get("herder"))
                .and_then(|h| str_field(h, "repo"))
                .map(basename)
        })
        .or_else(|| cwd.and_then(worktree_project))
        .or_else(|| cwd.map(basename))
        .map(str::to_owned)
}

pub fn compute_session_repository(meta_json: Option<&str>) -> Option<String> {
    let meta: Value = meta_json
        .and_then(|m| serde_json::from_str(m).ok())
        .unwrap_or(Value::Null);
    string_field(&meta, "repository").filter(|r| valid_repository(r))
}

/// Computes canonical `project_key` for a session before applying `project_key_rebinds`:
/// - `kind == "conversation"` -> `None`
/// - explicit canonical `meta.projectKey` / `meta.project_key`
/// - `repo:<normalized-url>` when a valid Git remote `repository` is present
/// - `local:<node_id>:<sha256_16(canonical_root)>` for remote-less directories (`projectRoot` or `cwd`)
pub fn compute_session_project_key(
    kind: &str,
    meta_json: Option<&str>,
    repository: Option<&str>,
    device: &str,
    cwd: Option<&str>,
    project: Option<&str>,
) -> Option<String> {
    if kind == "conversation" {
        return None;
    }
    let meta: Value = meta_json
        .and_then(|m| serde_json::from_str(m).ok())
        .unwrap_or(Value::Null);
    if let Some(pk) = str_field(&meta, "projectKey")
        .or_else(|| str_field(&meta, "project_key"))
        .filter(|k| is_canonical_project_key(k))
    {
        return Some(pk.to_owned());
    }
    if let Some(rk) = repository.and_then(repo_project_key) {
        return Some(rk);
    }
    if device.is_empty() {
        return None;
    }
    let root = str_field(&meta, "projectRoot")
        .or_else(|| str_field(&meta, "project_root"))
        .or(cwd)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(r) = root {
        return Some(local_project_key(device, &canonicalize_project_root(r)));
    }
    project
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(|p| local_project_key(device, p))
}

pub fn compute_herder_repo(meta_json: Option<&str>, repo_path: Option<&str>) -> Option<String> {
    let meta: Value = meta_json
        .and_then(|m| serde_json::from_str(m).ok())
        .unwrap_or(Value::Null);
    str_field(&meta, "repo")
        .filter(|r| valid_project(r))
        .or_else(|| repo_path.map(basename))
        .map(str::to_owned)
}

pub fn compute_herder_project_key(
    meta_json: Option<&str>,
    device: &str,
    repo_path: Option<&str>,
    repo: Option<&str>,
) -> Option<String> {
    let meta: Value = meta_json
        .and_then(|m| serde_json::from_str(m).ok())
        .unwrap_or(Value::Null);
    if let Some(pk) = str_field(&meta, "projectKey")
        .or_else(|| str_field(&meta, "project_key"))
        .filter(|k| is_canonical_project_key(k))
    {
        return Some(pk.to_owned());
    }
    if let Some(rk) = str_field(&meta, "repository")
        .filter(|r| valid_repository(r))
        .and_then(repo_project_key)
    {
        return Some(rk);
    }
    if device.is_empty() {
        return None;
    }
    let root = str_field(&meta, "projectRoot")
        .or_else(|| str_field(&meta, "project_root"))
        .or(repo_path)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(r) = root {
        return Some(local_project_key(device, &canonicalize_project_root(r)));
    }
    repo.map(str::trim)
        .filter(|r| !r.is_empty())
        .map(|r| local_project_key(device, r))
}

fn dream_link_json(link_json: Option<&str>) -> bool {
    link_json
        .and_then(|l| serde_json::from_str::<Value>(l).ok())
        .and_then(|v| str_field(&v, "agentType").map(str::to_owned))
        .as_deref()
        == Some(MEMORY_DREAM_AGENT_TYPE)
}

fn is_dream_or_dream_ancestor(
    tx: &dyn MetaRead,
    fold: &SessionFoldCheckpoint,
) -> CoreResult<bool> {
    if dream_link_json(fold.link.as_deref()) {
        return Ok(true);
    }
    let Some(mut cur) = fold
        .parent_session_id
        .clone()
        .filter(|p| p != &fold.session_id)
    else {
        return Ok(false);
    };
    let mut seen = HashSet::new();
    while seen.insert(cur.clone()) {
        let row = tx.query_opt(
            "SELECT sid, parent_session_id FROM sessions WHERE id = ?1",
            &[crate::traits::SqlVal::Text(cur.clone())],
        )?;
        let Some(r) = row else {
            break;
        };
        let psid = r.get_i64(0)?;
        let next_parent = r.get_opt_str(1)?.map(str::to_owned);
        let in_dream_tbl = tx
            .query_opt(
                "SELECT 1 FROM session_dream WHERE sid = ?1",
                &[crate::traits::SqlVal::Int(psid)],
            )?
            .is_some();
        let has_dream_link = tx
            .query_opt(
                "SELECT 1 FROM session_links WHERE sid = ?1 AND agent_type = ?2",
                &[
                    crate::traits::SqlVal::Int(psid),
                    crate::traits::SqlVal::Text(MEMORY_DREAM_AGENT_TYPE.to_owned()),
                ],
            )?
            .is_some();
        if in_dream_tbl || has_dream_link {
            return Ok(true);
        }
        match next_parent {
            Some(np) if np != fold.session_id => cur = np,
            _ => break,
        }
    }
    Ok(false)
}

/// Refreshes `session_hidden` and `session_dream` for `session_id` and all its recorded
/// descendants inside `Meta::tx`. Cycle-safe.
/// - Entering `session_dream` calls `search_seam::retract_dream_upto(tx, sid, last_seq, now_ms)`
///   inclusively (never using `u32::MAX`).
/// - Leaving `session_dream` deletes from `session_dream` while preserving `index_dead_upto`.
pub fn refresh_hidden_and_dream(
    tx: &mut dyn MetaTx,
    session_id: &str,
    now_ms: i64,
) -> CoreResult<()> {
    let has_any = tx
        .query_opt(
            "SELECT EXISTS(SELECT 1 FROM hidden_sessions)
                 OR EXISTS(SELECT 1 FROM session_hidden)
                 OR EXISTS(SELECT 1 FROM session_dream)
                 OR EXISTS(SELECT 1 FROM session_links WHERE agent_type = ?1)",
            &[crate::traits::SqlVal::Text(MEMORY_DREAM_AGENT_TYPE.to_owned())],
        )?
        .map(|r| r.get_bool(0))
        .transpose()?
        .unwrap_or(false);
    if !has_any {
        return Ok(());
    }

    let node_info = |tx: &dyn MetaRead, id: &str| -> CoreResult<Option<(i64, Option<String>)>> {
        let row = tx.query_opt(
            "SELECT sid, parent_session_id FROM sessions WHERE id = ?1",
            &[crate::traits::SqlVal::Text(id.to_owned())],
        )?;
        match row {
            Some(r) => Ok(Some((r.get_i64(0)?, r.get_opt_str(1)?.map(str::to_owned)))),
            None => Ok(None),
        }
    };

    let is_flagged = |tx: &dyn MetaRead, id: &str| -> CoreResult<bool> {
        Ok(tx
            .query_opt(
                "SELECT 1 FROM hidden_sessions WHERE id = ?1",
                &[crate::traits::SqlVal::Text(id.to_owned())],
            )?
            .is_some())
    };

    let is_dream_link = |tx: &dyn MetaRead, sid: i64| -> CoreResult<bool> {
        Ok(tx
            .query_opt(
                "SELECT 1 FROM session_links WHERE sid = ?1 AND agent_type = ?2",
                &[
                    crate::traits::SqlVal::Int(sid),
                    crate::traits::SqlVal::Text(MEMORY_DREAM_AGENT_TYPE.to_owned()),
                ],
            )?
            .is_some())
    };

    let Some((_, parent)) = node_info(tx, session_id)? else {
        return Ok(());
    };

    let mut inherited_hidden = false;
    let mut inherited_dream = false;
    if let Some(mut cur) = parent.filter(|p| p != session_id) {
        let mut seen = HashSet::new();
        while seen.insert(cur.clone()) {
            let Some((psid, next_parent)) = node_info(tx, &cur)? else {
                break;
            };
            if is_dream_link(tx, psid)? {
                inherited_dream = true;
                inherited_hidden = true;
                break;
            }
            if is_flagged(tx, &cur)? {
                inherited_hidden = true;
            }
            match next_parent {
                Some(np) => cur = np,
                None => break,
            }
        }
    }

    let mut seen = HashSet::new();
    let mut stack = vec![(session_id.to_owned(), inherited_hidden, inherited_dream)];
    while let Some((id, anc_hidden, anc_dream)) = stack.pop() {
        if !seen.insert(id.clone()) {
            continue;
        }
        let Some((sid, _)) = node_info(tx, &id)? else {
            continue;
        };
        let in_dream = anc_dream || is_dream_link(tx, sid)?;
        let hidden = anc_hidden || in_dream || is_flagged(tx, &id)?;

        if hidden {
            tx.execute(
                "INSERT OR IGNORE INTO session_hidden (sid) VALUES (?1)",
                &[crate::traits::SqlVal::Int(sid)],
            )?;
        } else {
            tx.execute(
                "DELETE FROM session_hidden WHERE sid = ?1",
                &[crate::traits::SqlVal::Int(sid)],
            )?;
        }

        let was_dream = tx
            .query_opt(
                "SELECT 1 FROM session_dream WHERE sid = ?1",
                &[crate::traits::SqlVal::Int(sid)],
            )?
            .is_some();
        if in_dream && !was_dream {
            tx.execute(
                "INSERT OR IGNORE INTO session_dream (sid) VALUES (?1)",
                &[crate::traits::SqlVal::Int(sid)],
            )?;
            let line_count = tx
                .query_opt(
                    "SELECT MAX(
                        COALESCE((SELECT line_count FROM streams WHERE id = ?1), 0),
                        COALESCE((SELECT entry_count FROM sessions WHERE sid = ?1), 0)
                     )",
                    &[crate::traits::SqlVal::Int(sid)],
                )?
                .map(|r| r.get_i64(0))
                .transpose()?
                .unwrap_or(0);
            if line_count > 0 {
                let sid_u32 = u32::try_from(sid)
                    .map_err(|_| CoreError::Internal(anyhow!("sid {sid} exceeds u32")))?;
                let last_seq = u32::try_from(line_count - 1).unwrap_or(u32::MAX - 1);
                let safe_seq = last_seq.min(u32::MAX - 1);
                search_seam::retract_dream_upto(tx, sid_u32, safe_seq, now_ms)?;
            }
        } else if !in_dream && was_dream {
            tx.execute(
                "DELETE FROM session_dream WHERE sid = ?1",
                &[crate::traits::SqlVal::Int(sid)],
            )?;
        }

        let children = tx.query(
            "SELECT id FROM sessions WHERE parent_session_id = ?1",
            &[crate::traits::SqlVal::Text(id)],
        )?;
        for child_row in children {
            let child_id = child_row.get_str(0)?.to_owned();
            stack.push((child_id, hidden, in_dream));
        }
    }
    Ok(())
}

fn apply_session_day_delta(
    tx: &mut dyn MetaTx,
    day: i64,
    sid: i64,
    bucket_kind: i64,
    model: &str,
    delta: &SessionDayAgg,
) -> CoreResult<()> {
    let mut agg = match catalog::get_session_day_agg(tx, day, sid, bucket_kind, model)? {
        Some(bytes) => SessionDayAgg::decode(&bytes)?,
        None => SessionDayAgg::default(),
    };
    agg.requests += delta.requests;
    agg.input += delta.input;
    agg.output += delta.output;
    agg.cache_read += delta.cache_read;
    agg.cache_write += delta.cache_write;
    agg.cost += delta.cost;
    agg.estimated_cost += delta.estimated_cost;
    agg.unpriced_requests += delta.unpriced_requests;
    agg.completed += delta.completed;
    agg.failed += delta.failed;
    agg.aborted += delta.aborted;
    agg.unknown += delta.unknown;
    agg.ttft_sum_ms += delta.ttft_sum_ms;
    agg.ttft_calls += delta.ttft_calls;
    agg.rate_output_sum += delta.rate_output_sum;
    agg.rate_elapsed_sum_ms += delta.rate_elapsed_sum_ms;
    agg.rate_calls += delta.rate_calls;
    catalog::upsert_session_day_agg(tx, day, sid, bucket_kind, model, &agg.encode())?;
    Ok(())
}

/// Folds newly appended session lines inside `Meta::tx`.
pub fn fold_session_lines(
    tx: &mut dyn MetaTx,
    codec: &dyn ZstdCodec,
    stream_id: i64,
    meta_json: Option<&str>,
    fold: &mut SessionFoldCheckpoint,
    lines: &[&ExtractedLine],
    now_ms: i64,
) -> CoreResult<()> {
    let sid_u32 = u32::try_from(stream_id)
        .map_err(|_| CoreError::Internal(anyhow!("stream_id {stream_id} exceeds u32")))?;
    let prev_parent = fold.parent_session_id.clone();
    let prev_recorded_cost = fold.recorded_cost;
    let was_dream_link = dream_link_json(fold.link.as_deref());
    let mut in_dream = tx
        .query_opt(
            "SELECT 1 FROM session_dream WHERE sid = ?1",
            &[crate::traits::SqlVal::Int(stream_id)],
        )?
        .is_some();

    let mut new_models: Vec<String> = Vec::new();
    let mut new_priced_calls: Vec<PricedCallTuple> = Vec::new();
    let mut search_docs: Vec<SearchDoc> = Vec::new();
    let mut retractions: Vec<Retraction> = Vec::new();
    let mut activity_days: BTreeSet<i64> = BTreeSet::new();

    for line in lines {
        let f = &line.facts;
        let seq = f.seq;
        let ts = f.ts;
        fold.entry_count = seq.saturating_add(1);
        if let Some(ts_val) = ts {
            fold.last_at = fold.last_at.max(ts_val);
            if fold.started_at.is_none() {
                fold.started_at = Some(ts_val);
            }
            activity_days.insert(utc_day_ms(ts_val));
        }

        let LineFactPayload::Session(sf) = &f.payload else {
            return Err(CoreError::Internal(anyhow!(
                "herder fact passed to fold_session_lines"
            )));
        };

        match sf {
            SessionLineFact::Header {
                cwd,
                version,
                parent_session,
            } => {
                if cwd.is_some() {
                    fold.cwd = cwd.clone();
                }
                if version.is_some() {
                    fold.version = *version;
                }
                if let Some(parent) = parent_session {
                    fold.header_parent = Some(parent.clone());
                    if fold.link.is_none() {
                        catalog::upsert_session_link(
                            tx,
                            &SessionLinkRow {
                                sid: stream_id,
                                source: "header".to_owned(),
                                seq: Some(i64::from(seq)),
                                kind: None,
                                parent_session_id: session_id_from_file(parent),
                                parent_session_file: Some(parent.clone()),
                                parent_tool_call_id: None,
                                agent_id: None,
                                parent_agent_id: None,
                                workflow_id: None,
                                agent_type: None,
                                description: None,
                                herder_run_id: None,
                                herder_step_key: None,
                                herder_step_id: None,
                                herder_role: None,
                                herder_attempt: None,
                                herder_launch: None,
                                data: None,
                            },
                        )?;
                    }
                }
                fold_set_parent(tx, fold)?;
                let now_in_dream = is_dream_or_dream_ancestor(tx, fold)?;
                if now_in_dream {
                    search_docs.retain(|d| d.key.seq > seq);
                    retractions.push(Retraction::UpTo {
                        sid: sid_u32,
                        seq: seq.min(u32::MAX - 1),
                    });
                    in_dream = true;
                } else if in_dream {
                    retractions.push(Retraction::UpTo {
                        sid: sid_u32,
                        seq: seq.min(u32::MAX - 1),
                    });
                    in_dream = false;
                }
            }
            SessionLineFact::User {
                user_text,
                first_prompt,
                ..
            } => {
                if fold.first_prompt.is_none() && first_prompt.is_some() {
                    fold.first_prompt = first_prompt.clone();
                }
                fold_start_turn(fold, seq, f.offset, f.wire_len, ts, user_text, None, true);
            }
            SessionLineFact::Assistant {
                entry_id,
                ts: msg_ts,
                at,
                model,
                stop_reason,
                tokens,
                recorded_cost,
                pricing_state,
                error_message,
                final_text,
                ..
            } => {
                let tool_calls = &line.assistant_tool_calls;
                let effective_at = at.or_else(|| {
                    if fold.last_at != 0 {
                        Some(fold.last_at)
                    } else {
                        fold.started_at
                    }
                });
                for (slot, val) in fold.tokens.iter_mut().zip(*tokens) {
                    *slot += val;
                }
                fold.recorded_cost += *recorded_cost;

                if let Some(m) = model
                    && !fold.models.contains(m)
                {
                    fold.models.push(m.clone());
                    new_models.push(m.clone());
                }

                if let Some(eid) = entry_id {
                    let turn_idx = fold.open_turn.as_ref().map(|t| t.idx);
                    catalog::record_session_assistant_id(tx, stream_id, eid, seq, turn_idx)?;
                }

                let turn_idx = fold.open_turn.as_ref().map(|t| t.idx);
                let outcome = call_outcome(stop_reason.as_deref(), error_message.as_deref());
                let (ttft_ms, rate_out, rate_el, rate_calls) = compute_timing_metrics(
                    outcome,
                    tokens[1],
                    *msg_ts,
                    ts,
                    None,
                    None,
                );

                if let Some(at_val) = effective_at {
                    let day = utc_day_ms(at_val);
                    activity_days.insert(day);
                    let model_key = model.as_deref().unwrap_or("");
                    let delta = SessionDayAgg {
                        requests: 1,
                        input: tokens[0],
                        output: tokens[1],
                        cache_read: tokens[2],
                        cache_write: tokens[3],
                        cost: *recorded_cost,
                        estimated_cost: if *pricing_state == ESTIMATED as u8 {
                            *recorded_cost
                        } else {
                            0.0
                        },
                        unpriced_requests: i64::from(*pricing_state == UNPRICED as u8),
                        completed: i64::from(outcome == OUTCOME_COMPLETED),
                        failed: i64::from(outcome == OUTCOME_FAILED),
                        aborted: i64::from(outcome == OUTCOME_ABORTED),
                        unknown: i64::from(outcome == OUTCOME_UNKNOWN),
                        ttft_sum_ms: ttft_ms.unwrap_or(0.0),
                        ttft_calls: i64::from(ttft_ms.is_some()),
                        rate_output_sum: rate_out,
                        rate_elapsed_sum_ms: rate_el,
                        rate_calls,
                    };
                    apply_session_day_delta(tx, day, stream_id, 1, model_key, &delta)?;
                    new_priced_calls.push(PricedCallTuple {
                        seq,
                        turn_idx,
                        day,
                        model: model.clone(),
                        tokens: *tokens,
                        prev_cost: *recorded_cost,
                        pricing_state: *pricing_state,
                    });
                }

                fold.last_llm_timing = Some(LastLlmTiming {
                    seq,
                    entry_id: entry_id.clone(),
                    at: effective_at,
                    ts: *msg_ts,
                    model: model.clone(),
                    output: tokens[1],
                    outcome,
                    applied_ttft_ms: ttft_ms,
                    applied_rate_output: rate_out,
                    applied_rate_elapsed: rate_el,
                    applied_rate_calls: rate_calls,
                });

                let mut pre_marked_memory_parts: BTreeSet<u16> = BTreeSet::new();
                for tc in tool_calls {
                    let prev = catalog::get_stream_tool_call(tx, stream_id, &tc.call_id)?;
                    let already_memory = prev.as_ref().is_some_and(|p| p.is_memory);
                    if (tc.is_memory || already_memory)
                        && let Some(p) = tc.part
                    {
                        pre_marked_memory_parts.insert(p);
                    }
                    catalog::upsert_stream_tool_call_assistant(
                        tx,
                        &StreamToolCallRow {
                            sid: stream_id,
                            call_id: tc.call_id.clone(),
                            call_seq: Some(seq),
                            turn_idx,
                            name: tc.name.clone(),
                            started_at: ts,
                            part: tc.part,
                            is_memory: tc.is_memory || already_memory,
                        },
                    )?;
                    if let (Some(name), Some(started)) = (&tc.name, ts) {
                        catalog::upsert_tool_day(
                            tx,
                            utc_day_ms(started),
                            stream_id,
                            name,
                            1,
                            0,
                            started,
                        )?;
                    }
                }

                if let Some(turn) = &mut fold.open_turn {
                    turn.model_calls = turn.model_calls.saturating_add(1);
                    turn.tool_calls = turn
                        .tool_calls
                        .saturating_add(u32::try_from(tool_calls.len()).unwrap_or(u32::MAX));
                    for (slot, val) in turn.tokens.iter_mut().zip(*tokens) {
                        *slot += val;
                    }
                    turn.recorded_cost += *recorded_cost;
                    if let Some(ft) = final_text {
                        if ft.len() > FOLD_TEXT_INLINE_LIMIT {
                            turn.final_text = None;
                            turn.final_text_spill = Some(PdxSpillRef {
                                seq,
                                offset: f.offset,
                                len: f.wire_len,
                            });
                        } else {
                            turn.final_text = Some(ft.clone());
                            turn.final_text_spill = None;
                        }
                    }
                }

                fold.run_progress.has_model_call = true;
                fold.run_progress.last_stop_reason = stop_reason.clone();
                fold.run_progress.last_has_tool_calls = !tool_calls.is_empty();
                fold.run_progress.recovery_after_last_call = false;

                if !in_dream {
                    let doc_at = ts.unwrap_or(fold.last_at);
                    for d in &line.doc_drafts {
                        if d.kind == SearchKind::ToolCall && pre_marked_memory_parts.contains(&d.part)
                        {
                            continue;
                        }
                        search_docs.push(SearchDoc {
                            key: search_seam::DocKey {
                                at_ms: d.ts_ms.unwrap_or(doc_at),
                                sid: sid_u32,
                                seq,
                                part: d.part,
                            },
                            rules_ver: redact::RULES_VERSION,
                            kind: d.kind,
                            entry_id: d.entry_id.clone(),
                            text_xxh3: d.text_xxh3,
                            scrubbed_text: d.scrubbed_text.clone(),
                        });
                    }
                }
            }
            SessionLineFact::ToolResult {
                call_id: Some(call_id),
                tool_name,
                is_error,
                nested_memory: is_nested_mem,
                ..
            } => {
                let prev = catalog::get_stream_tool_call(tx, stream_id, call_id)?;
                let turn_idx = fold.open_turn.as_ref().map(|t| t.idx);
                catalog::upsert_stream_tool_call_result(
                    tx,
                    stream_id,
                    call_id,
                    turn_idx,
                    tool_name.as_deref(),
                    *is_nested_mem,
                )?;
                if let Some(p) = &prev
                    && *is_error
                    && let (Some(name), Some(started)) = (&p.name, p.started_at)
                {
                    catalog::upsert_tool_day(
                        tx,
                        utc_day_ms(started),
                        stream_id,
                        name,
                        0,
                        1,
                        started,
                    )?;
                }
                if *is_error && let Some(turn) = &mut fold.open_turn {
                    turn.tool_errors = turn.tool_errors.saturating_add(1);
                }
                if *is_nested_mem
                    && let Some(p) = &prev
                    && let (Some(call_seq), Some(part)) = (p.call_seq, p.part)
                {
                    retractions.push(Retraction::Doc {
                        sid: sid_u32,
                        seq: call_seq,
                        part,
                    });
                }
            }
            SessionLineFact::ToolResult { call_id: None, .. } => {}
            SessionLineFact::UsageSummary {
                requests,
                tokens,
                recorded_cost,
                pricing_state,
            } => {
                fold_add_summary_usage(
                    tx,
                    stream_id,
                    fold,
                    ts,
                    *requests,
                    *tokens,
                    *recorded_cost,
                    *pricing_state,
                    &mut activity_days,
                )?;
            }
            SessionLineFact::Compaction { usage, .. } => {
                if let Some((req, tok, cost, ps)) = usage {
                    fold_add_summary_usage(
                        tx,
                        stream_id,
                        fold,
                        ts,
                        *req,
                        *tok,
                        *cost,
                        *ps,
                        &mut activity_days,
                    )?;
                }
                if fold.run_progress.has_model_call {
                    fold.run_progress.recovery_after_last_call = true;
                }
            }
            SessionLineFact::BranchSummary { usage } => {
                if let Some((req, tok, cost, ps)) = usage {
                    fold_add_summary_usage(
                        tx,
                        stream_id,
                        fold,
                        ts,
                        *req,
                        *tok,
                        *cost,
                        *ps,
                        &mut activity_days,
                    )?;
                }
            }
            SessionLineFact::ContextEdit => {
                if fold.run_progress.has_model_call {
                    fold.run_progress.recovery_after_last_call = true;
                }
            }
            SessionLineFact::SessionInfo { name } => {
                fold.name = name.clone();
            }
            SessionLineFact::SessionKind { kind } => {
                fold.entry_kind = Some(kind.clone());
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
            } => {
                catalog::upsert_session_link(
                    tx,
                    &SessionLinkRow {
                        sid: stream_id,
                        source: "entry".to_owned(),
                        seq: Some(i64::from(seq)),
                        kind: kind.clone(),
                        parent_session_id: parent_session_id.clone(),
                        parent_session_file: parent_session_file.clone(),
                        parent_tool_call_id: parent_tool_call_id.clone(),
                        agent_id: agent_id.clone(),
                        parent_agent_id: parent_agent_id.clone(),
                        workflow_id: workflow_id.clone(),
                        agent_type: agent_type.clone(),
                        description: description.clone(),
                        herder_run_id: herder_run_id.clone(),
                        herder_step_key: herder_step_key.clone(),
                        herder_step_id: herder_step_id.clone(),
                        herder_role: herder_role.clone(),
                        herder_attempt: *herder_attempt,
                        herder_launch: *herder_launch,
                        data: Some(data_json.clone()),
                    },
                )?;
                fold.herder_run_id = herder_run_id.clone();
                fold.link = Some(data_json.clone());
                fold.is_child_link = true;
                fold_set_parent(tx, fold)?;
                let now_in_dream = is_dream_or_dream_ancestor(tx, fold)?;
                if now_in_dream {
                    search_docs.retain(|d| d.key.seq > seq);
                    retractions.push(Retraction::UpTo {
                        sid: sid_u32,
                        seq: seq.min(u32::MAX - 1),
                    });
                    in_dream = true;
                } else if in_dream {
                    retractions.push(Retraction::UpTo {
                        sid: sid_u32,
                        seq: seq.min(u32::MAX - 1),
                    });
                    in_dream = false;
                }
            }
            SessionLineFact::Timing {
                target_entry_id,
                sent_at,
                first_token_at,
                ..
            } => {
                // Only apply when target_entry_id resolves unambiguously (seq != NULL).
                if let Some((Some(target_seq), _)) =
                    catalog::get_session_assistant_id(tx, stream_id, target_entry_id)?
                    && let Some(last) = &mut fold.last_llm_timing
                    && last.seq == target_seq
                    && let Some(at_val) = last.at
                {
                    let (new_ttft, new_rate_out, new_rate_el, new_rate_calls) =
                        compute_timing_metrics(
                            last.outcome,
                            last.output,
                            last.ts,
                            last.at,
                            *sent_at,
                            *first_token_at,
                        );
                    let delta = SessionDayAgg {
                        ttft_sum_ms: new_ttft.unwrap_or(0.0) - last.applied_ttft_ms.unwrap_or(0.0),
                        ttft_calls: i64::from(new_ttft.is_some())
                            - i64::from(last.applied_ttft_ms.is_some()),
                        rate_output_sum: new_rate_out - last.applied_rate_output,
                        rate_elapsed_sum_ms: new_rate_el - last.applied_rate_elapsed,
                        rate_calls: new_rate_calls - last.applied_rate_calls,
                        ..SessionDayAgg::default()
                    };
                    if delta.ttft_sum_ms != 0.0
                        || delta.ttft_calls != 0
                        || delta.rate_output_sum != 0.0
                        || delta.rate_elapsed_sum_ms != 0.0
                        || delta.rate_calls != 0
                    {
                        apply_session_day_delta(
                            tx,
                            utc_day_ms(at_val),
                            stream_id,
                            1,
                            last.model.as_deref().unwrap_or(""),
                            &delta,
                        )?;
                    }
                    last.applied_ttft_ms = new_ttft;
                    last.applied_rate_output = new_rate_out;
                    last.applied_rate_elapsed = new_rate_el;
                    last.applied_rate_calls = new_rate_calls;
                }
            }
            SessionLineFact::Command {
                ts: Some(cmd_ts),
                command,
                kind,
                extension,
            } => {
                catalog::insert_session_command(
                    tx,
                    *cmd_ts,
                    stream_id,
                    i64::from(seq),
                    command,
                    kind,
                    extension.as_deref(),
                )?;
            }
            SessionLineFact::Command { ts: None, .. }
            | SessionLineFact::ContextSnapshot { .. }
            | SessionLineFact::SpokesmanRewrite { .. }
            | SessionLineFact::Other => {}
            SessionLineFact::CustomMessage {
                display,
                custom_type,
                text,
            } => {
                if *display && !fold.run_progress.is_in_progress(fold.open_turn.is_some()) {
                    fold_start_turn(
                        fold,
                        seq,
                        f.offset,
                        f.wire_len,
                        ts,
                        text,
                        custom_type.as_deref(),
                        false,
                    );
                }
            }
        }

        if let Some(turn) = &mut fold.open_turn {
            turn.end_seq = seq;
            if let (Some(ts_val), Some(at_val)) = (ts, turn.at) {
                turn.duration_ms = turn.duration_ms.max(ts_val - at_val);
            }
        }

        // Index non-assistant SearchDocs (Title, User, ToolResult)
        if !in_dream && !matches!(sf, SessionLineFact::Assistant { .. }) {
            let doc_at = ts.unwrap_or(fold.last_at);
            for d in &line.doc_drafts {
                search_docs.push(SearchDoc {
                    key: search_seam::DocKey {
                        at_ms: d.ts_ms.unwrap_or(doc_at),
                        sid: sid_u32,
                        seq,
                        part: d.part,
                    },
                    rules_ver: redact::RULES_VERSION,
                    kind: d.kind,
                    entry_id: d.entry_id.clone(),
                    text_xxh3: d.text_xxh3,
                    scrubbed_text: d.scrubbed_text.clone(),
                });
            }
        }
    }

    fold.run_in_progress = fold.run_progress.is_in_progress(fold.open_turn.is_some());
    fold.kind = compute_session_kind(meta_json, fold.entry_kind.as_deref()).to_owned();
    fold.project = compute_session_project_for_kind(
        &fold.kind,
        meta_json,
        fold.link.as_deref(),
        fold.cwd.as_deref(),
    );
    fold.repository = if fold.kind == "conversation" {
        None
    } else {
        compute_session_repository(meta_json)
    };
    let raw_project_key = compute_session_project_key(
        &fold.kind,
        meta_json,
        fold.repository.as_deref(),
        &fold.device,
        fold.cwd.as_deref(),
        fold.project.as_deref(),
    );
    fold.project_key = match raw_project_key {
        Some(k) => Some(catalog::resolve_project_key_rebind(tx, &k)?),
        None => None,
    };
    fold.title = fold
        .name
        .clone()
        .filter(|n| !n.trim().is_empty())
        .or_else(|| fold.first_prompt.clone());
    let child_count = catalog::count_children_of_session(tx, &fold.session_id)?;
    fold.child_count = u32::try_from(child_count).unwrap_or(u32::MAX);

    let models_json = serde_json::to_string(&fold.models).unwrap_or_else(|_| "[]".to_owned());
    let price_gen = i64::try_from(
        catalog::get_u64_setting(tx, catalog::SETTING_PRICE_GEN)?.unwrap_or(0),
    )
    .unwrap_or(0);
    let is_new_session = tx
        .query_opt(
            "SELECT 1 FROM sessions WHERE sid = ?1",
            &[crate::traits::SqlVal::Int(stream_id)],
        )?
        .is_none();
    let recorded_cost_delta = fold.recorded_cost - prev_recorded_cost;
    catalog::upsert_session_with_cost_delta(
        tx,
        &SessionCatalogRow {
            sid: stream_id,
            id: fold.session_id.clone(),
            device: fold.device.clone(),
            kind: fold.kind.clone(),
            project: fold.project.clone(),
            project_key: fold.project_key.clone(),
            cwd: fold.cwd.clone(),
            name: fold.name.clone(),
            title: fold.title.clone(),
            first_prompt: fold.first_prompt.clone(),
            version: fold.version,
            header_parent: fold.header_parent.clone(),
            started_at: fold.started_at,
            last_at: fold.last_at,
            entry_count: i64::from(fold.entry_count),
            turn_count: i64::from(fold.turn_count),
            models_json,
            input: fold.tokens[0],
            output: fold.tokens[1],
            cache_read: fold.tokens[2],
            cache_write: fold.tokens[3],
            cost: fold.recorded_cost,
            parent_session_id: fold.parent_session_id.clone(),
            link: fold.link.clone(),
            is_child_link: fold.is_child_link,
            child_count: i64::from(fold.child_count),
            herder_run_id: fold.herder_run_id.clone(),
            repository: fold.repository.clone(),
            price_gen,
        },
        recorded_cost_delta,
    )?;

    if !new_models.is_empty() {
        catalog::insert_session_models(tx, stream_id, &new_models)?;
    }

    for day in activity_days {
        catalog::insert_session_activity_day(tx, day, stream_id)?;
    }

    if !new_priced_calls.is_empty() {
        let existing = catalog::list_session_priced_calls(tx, stream_id)?;
        let (chunk_idx, mut combined) = match existing.last() {
            Some((idx, zst)) => {
                let decoded = decode_priced_calls_chunk(codec, zst)?;
                (*idx, decoded)
            }
            None => (0, Vec::new()),
        };
        combined.extend(new_priced_calls);
        for (idx, comp) in pack_priced_calls_chunks(codec, chunk_idx, &combined)? {
            catalog::upsert_session_priced_calls_chunk(tx, stream_id, idx, &comp)?;
        }
    }

    if is_new_session
        || fold.parent_session_id != prev_parent
        || dream_link_json(fold.link.as_deref()) != was_dream_link
    {
        refresh_hidden_and_dream(tx, &fold.session_id, now_ms)?;
    }

    // Check latest dream state after refresh_hidden_and_dream before adding search docs.
    let now_dream = tx
        .query_opt(
            "SELECT 1 FROM session_dream WHERE sid = ?1",
            &[crate::traits::SqlVal::Int(stream_id)],
        )?
        .is_some();
    if !now_dream && !search_docs.is_empty() {
        search_seam::add_search_docs(tx, &search_docs)?;
    }
    for r in retractions {
        search_seam::retract_search(tx, r, now_ms)?;
    }

    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn fold_start_turn(
    fold: &mut SessionFoldCheckpoint,
    seq: u32,
    offset: u64,
    wire_len: u32,
    ts: Option<i64>,
    user_text: &str,
    custom_type: Option<&str>,
    role_is_user: bool,
) {
    let idx = fold.turn_count;
    fold.turn_count = fold.turn_count.saturating_add(1);
    let spill = if user_text.len() > FOLD_TEXT_INLINE_LIMIT {
        Some(PdxSpillRef {
            seq,
            offset,
            len: wire_len,
        })
    } else {
        None
    };
    let stored_text = if spill.is_some() {
        cut_chars(user_text, FOLD_TEXT_INLINE_LIMIT).to_owned()
    } else {
        user_text.to_owned()
    };
    fold.open_turn = Some(PdxTurn {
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
        start_custom_type: custom_type.map(str::to_owned),
    });
    fold.run_progress = RunProgressState {
        turn_start_is_user: role_is_user,
        has_model_call: false,
        last_stop_reason: None,
        last_has_tool_calls: false,
        recovery_after_last_call: false,
    };
}

fn fold_set_parent(tx: &mut dyn MetaTx, fold: &mut SessionFoldCheckpoint) -> CoreResult<()> {
    let link_val: Option<Value> =
        fold.link.as_deref().and_then(|l| serde_json::from_str(l).ok());
    let new_parent = link_val
        .as_ref()
        .and_then(|l| string_field(l, "parentSessionId"))
        .or_else(|| {
            link_val
                .as_ref()
                .and_then(|l| str_field(l, "parentSessionFile"))
                .and_then(session_id_from_file)
        })
        .or_else(|| {
            fold.header_parent
                .as_deref()
                .and_then(session_id_from_file)
        });
    if new_parent == fold.parent_session_id {
        return Ok(());
    }
    if let Some(old) = &fold.parent_session_id {
        catalog::adjust_session_child_count(tx, old, -1)?;
    }
    if let Some(new_p) = &new_parent {
        catalog::adjust_session_child_count(tx, new_p, 1)?;
    }
    fold.parent_session_id = new_parent;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn fold_add_summary_usage(
    tx: &mut dyn MetaTx,
    stream_id: i64,
    fold: &mut SessionFoldCheckpoint,
    ts: Option<i64>,
    requests: i64,
    tokens: [i64; 4],
    cost: f64,
    pricing_state: u8,
    activity_days: &mut BTreeSet<i64>,
) -> CoreResult<()> {
    let at = ts.or(if fold.last_at != 0 {
        Some(fold.last_at)
    } else {
        fold.started_at
    });
    for (slot, val) in fold.tokens.iter_mut().zip(tokens) {
        *slot += val;
    }
    fold.recorded_cost += cost;
    if let Some(turn) = &mut fold.open_turn {
        for (slot, val) in turn.tokens.iter_mut().zip(tokens) {
            *slot += val;
        }
        turn.recorded_cost += cost;
    }
    if let Some(at_val) = at {
        let day = utc_day_ms(at_val);
        activity_days.insert(day);
        let delta = SessionDayAgg {
            requests,
            input: tokens[0],
            output: tokens[1],
            cache_read: tokens[2],
            cache_write: tokens[3],
            cost,
            estimated_cost: if pricing_state == ESTIMATED as u8 {
                cost
            } else {
                0.0
            },
            unpriced_requests: i64::from(pricing_state == UNPRICED as u8),
            ..SessionDayAgg::default()
        };
        apply_session_day_delta(tx, day, stream_id, 0, "", &delta)?;
    }
    Ok(())
}

/// Folds newly appended Herder journal lines inside `Meta::tx`.
pub fn fold_herder_lines(
    tx: &mut dyn MetaTx,
    stream_id: i64,
    meta_json: Option<&str>,
    fold: &mut HerderFoldCheckpoint,
    lines: &[&ExtractedLine],
) -> CoreResult<()> {
    for line in lines {
        let f = &line.facts;
        let LineFactPayload::Herder(hf) = &f.payload else {
            return Err(CoreError::Internal(anyhow!(
                "session fact passed to fold_herder_lines"
            )));
        };
        fold.event_count = f.seq.saturating_add(1);
        if let Some(at) = hf.at {
            fold.last_at = fold.last_at.max(at);
            if fold.started_at.is_none() {
                fold.started_at = Some(at);
            }
        }
        match hf.t.as_deref().unwrap_or("") {
            "run.started" => {
                if fold.title.is_none() {
                    fold.title = hf.title.clone();
                    fold.repo_path = hf.repo_path.clone();
                    fold.base = hf.base.clone();
                }
                if hf.session_id.is_some() {
                    fold.session_id = hf.session_id.clone();
                }
            }
            "goal.approved" => {
                fold.goal_approved = true;
                fold.goal_sha256 = hf.sha256.clone();
            }
            "plan.updated" => {
                fold.plan_sha256 = hf.sha256.clone();
            }
            "step.started" | "step.completed" | "step.failed" => {
                if let Some(st) = &hf.step {
                    let pos = fold.open_steps.iter().position(|s| s.key == st.key);
                    let mut step = match pos {
                        Some(idx) => fold.open_steps[idx].clone(),
                        None => {
                            fold.step_count = fold.step_count.saturating_add(1);
                            HerderStepCheckpoint {
                                key: st.key.clone(),
                                id: None,
                                task: None,
                                role: None,
                                label: None,
                                phase: None,
                                status: String::new(),
                                attempts: 0,
                                launch: None,
                                session_id: None,
                                session_file: None,
                                commit_sha: None,
                                error: None,
                                started_at: None,
                                ended_at: None,
                                first_seq: f.seq,
                            }
                        }
                    };
                    if st.session_id.is_some() {
                        step.session_id = st.session_id.clone();
                    }
                    if st.session_file.is_some() {
                        step.session_file = st.session_file.clone();
                    }
                    step.attempts = step.attempts.max(st.attempt.unwrap_or(0));
                    match st.kind.as_str() {
                        "step.started" => {
                            step.id = st.id.clone().or(step.id);
                            step.task = st.task.clone().or(step.task);
                            step.role = st.role.clone().or(step.role);
                            step.label = st.label.clone().or(step.label);
                            step.phase = st.phase.clone().or(step.phase);
                            step.launch = st.launch.or(step.launch);
                            step.status = "running".to_owned();
                            step.error = None;
                            step.ended_at = None;
                            step.started_at = step.started_at.or(hf.at);
                        }
                        "step.completed" => {
                            step.status = st.status.clone().unwrap_or_else(|| "ok".to_owned());
                            step.commit_sha = st.commit_sha.clone().or(step.commit_sha);
                            step.error = None;
                            step.ended_at = hf.at;
                        }
                        _ => {
                            let stopped = st.error_class.as_deref() == Some("stopped");
                            step.status = if stopped { "stopped" } else { "failed" }.to_owned();
                            step.error = st.message.clone();
                            step.ended_at = hf.at;
                        }
                    }
                    catalog::upsert_herder_step(
                        tx,
                        &HerderStepCatalogRow {
                            rid: stream_id,
                            key: step.key.clone(),
                            id: step.id.clone(),
                            task: step.task.clone(),
                            role: step.role.clone(),
                            label: step.label.clone(),
                            phase: step.phase.clone(),
                            status: step.status.clone(),
                            attempts: step.attempts,
                            launch: step.launch,
                            session_id: step.session_id.clone(),
                            session_file: step.session_file.clone(),
                            commit_sha: step.commit_sha.clone(),
                            error: step.error.clone(),
                            started_at: step.started_at,
                            ended_at: step.ended_at,
                            first_seq: i64::from(step.first_seq),
                        },
                    )?;
                    match pos {
                        Some(idx) => fold.open_steps[idx] = step,
                        None => fold.open_steps.push(step),
                    }
                }
            }
            "verify.completed" => fold.verdict = hf.verdict.clone(),
            "delivery.completed" => fold.delivered = true,
            "run.finished" => fold.finished_status = hf.finished_status.clone(),
            _ => {}
        }
    }

    fold.status = fold
        .finished_status
        .clone()
        .unwrap_or_else(|| {
            if fold.delivered {
                "delivered"
            } else if fold.goal_approved {
                "approved"
            } else {
                "drafting"
            }
            .to_owned()
        });
    fold.repo = compute_herder_repo(meta_json, fold.repo_path.as_deref());
    let raw_herder_key = compute_herder_project_key(
        meta_json,
        &fold.device,
        fold.repo_path.as_deref(),
        fold.repo.as_deref(),
    );
    fold.project_key = match raw_herder_key {
        Some(k) => Some(catalog::resolve_project_key_rebind(tx, &k)?),
        None => None,
    };

    catalog::upsert_herder_run(
        tx,
        &HerderRunCatalogRow {
            rid: stream_id,
            run_id: fold.run_id.clone(),
            device: fold.device.clone(),
            repo: fold.repo.clone(),
            project_key: fold.project_key.clone(),
            repo_path: fold.repo_path.clone(),
            title: fold.title.clone(),
            base: fold.base.clone(),
            session_id: fold.session_id.clone(),
            status: fold.status.clone(),
            verdict: fold.verdict.clone(),
            goal_sha256: fold.goal_sha256.clone(),
            plan_sha256: fold.plan_sha256.clone(),
            goal_approved: fold.goal_approved,
            delivered: fold.delivered,
            finished_status: fold.finished_status.clone(),
            started_at: fold.started_at,
            last_at: fold.last_at,
            event_count: i64::from(fold.event_count),
            step_count: i64::from(fold.step_count),
        },
    )?;

    Ok(())
}

/// Refreshes metadata-only changes (`kind`, `project`, `project_key`, `repository`, `repo`) when `lines.is_empty() && meta_changed`.
pub fn refresh_stream_meta(
    tx: &mut dyn MetaTx,
    stream_id: i64,
    meta_json: Option<&str>,
    fold: &mut FoldState,
) -> CoreResult<()> {
    match fold {
        FoldState::Session(s) => {
            s.kind = compute_session_kind(meta_json, s.entry_kind.as_deref()).to_owned();
            s.project = compute_session_project_for_kind(
                &s.kind,
                meta_json,
                s.link.as_deref(),
                s.cwd.as_deref(),
            );
            s.repository = if s.kind == "conversation" {
                None
            } else {
                compute_session_repository(meta_json)
            };
            let raw_pk = compute_session_project_key(
                &s.kind,
                meta_json,
                s.repository.as_deref(),
                &s.device,
                s.cwd.as_deref(),
                s.project.as_deref(),
            );
            s.project_key = match raw_pk {
                Some(k) => Some(catalog::resolve_project_key_rebind(tx, &k)?),
                None => None,
            };
            tx.execute(
                "UPDATE sessions SET kind = ?2, project = ?3, project_key = ?4, repository = ?5 WHERE sid = ?1",
                &[
                    crate::traits::SqlVal::Int(stream_id),
                    crate::traits::SqlVal::Text(s.kind.clone()),
                    s.project.clone().into(),
                    s.project_key.clone().into(),
                    s.repository.clone().into(),
                ],
            )?;
        }
        FoldState::Herder(h) => {
            h.repo = compute_herder_repo(meta_json, h.repo_path.as_deref());
            let raw_pk = compute_herder_project_key(
                meta_json,
                &h.device,
                h.repo_path.as_deref(),
                h.repo.as_deref(),
            );
            h.project_key = match raw_pk {
                Some(k) => Some(catalog::resolve_project_key_rebind(tx, &k)?),
                None => None,
            };
            tx.execute(
                "UPDATE herder_runs SET repo = ?2, project_key = ?3 WHERE rid = ?1",
                &[
                    crate::traits::SqlVal::Int(stream_id),
                    h.repo.clone().into(),
                    h.project_key.clone().into(),
                ],
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{SessionCatalogRow, init_schema};
    use crate::redact::RULES_VERSION;
    use crate::search_seam::{DocKey, SearchDoc, SearchKind, add_search_docs};
    use crate::traits::Meta;
    use crate::traits::test_support::RusqliteMeta;

    #[test]
    fn refresh_hidden_and_dream_retracts_using_entry_count_before_stream_line_count_updated() {
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();

        meta.tx(|tx| {
            // Simulate mid-ingest state: stream row still has line_count = 0 while `sessions`
            // already recorded entry_count = 3 and search_hot holds seq 0..=2.
            let sr = catalog::insert_stream(tx, "session:s-dream", "session", "mac", None)?;
            catalog::upsert_session(
                tx,
                &SessionCatalogRow {
                    sid: sr.id,
                    id: "s-dream".into(),
                    device: "mac".into(),
                    kind: "agent".into(),
                    project: Some("proj".into()),
                    project_key: None,
                    cwd: None,
                    name: None,
                    title: None,
                    first_prompt: None,
                    version: Some(3),
                    header_parent: None,
                    started_at: Some(1_000),
                    last_at: 3_000,
                    entry_count: 3,
                    turn_count: 1,
                    models_json: "[]".into(),
                    input: 0,
                    output: 0,
                    cache_read: 0,
                    cache_write: 0,
                    cost: 0.0,
                    parent_session_id: None,
                    is_child_link: false,
                    link: Some(r#"{"agentType":"memory-dream"}"#.into()),
                    child_count: 0,
                    herder_run_id: None,
                    repository: None,
                    price_gen: 0,
                },
            )?;
            catalog::upsert_session_link(
                tx,
                &SessionLinkRow {
                    sid: sr.id,
                    source: "entry".into(),
                    seq: Some(2),
                    kind: Some("subagent".into()),
                    parent_session_id: None,
                    parent_session_file: None,
                    parent_tool_call_id: None,
                    agent_id: None,
                    parent_agent_id: None,
                    workflow_id: None,
                    agent_type: Some(MEMORY_DREAM_AGENT_TYPE.into()),
                    description: None,
                    herder_run_id: None,
                    herder_step_key: None,
                    herder_step_id: None,
                    herder_role: None,
                    herder_attempt: None,
                    herder_launch: None,
                    data: Some(r#"{"agentType":"memory-dream"}"#.into()),
                },
            )?;
            let docs: Vec<SearchDoc> = (0..3u32)
                .map(|seq| SearchDoc {
                    key: DocKey {
                        at_ms: 1_000 + i64::from(seq),
                        sid: u32::try_from(sr.id).unwrap(),
                        seq,
                        part: 0,
                    },
                    rules_ver: RULES_VERSION,
                    kind: SearchKind::User,
                    entry_id: None,
                    text_xxh3: u64::from(seq) + 1,
                    scrubbed_text: format!("secret dream line {seq}"),
                })
                .collect();
            add_search_docs(tx, &docs)?;

            refresh_hidden_and_dream(tx, "s-dream", 5_000)?;

            assert!(
                tx.query_opt(
                    "SELECT 1 FROM session_dream WHERE sid = ?1",
                    &[crate::traits::SqlVal::Int(sr.id)]
                )?
                .is_some()
            );
            let hot_left = tx
                .query_opt("SELECT COUNT(*) FROM search_hot", &[])?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(hot_left, 0, "all search_hot docs must be retracted");
            let dead = catalog::list_dead_upto(tx)?;
            assert_eq!(dead.len(), 1);
            assert_eq!(dead[0].sid, u32::try_from(sr.id).unwrap());
            assert_eq!(dead[0].upto_seq, 2);
            assert_ne!(dead[0].upto_seq, u32::MAX);
            Ok(())
        })
        .unwrap();
    }
}
