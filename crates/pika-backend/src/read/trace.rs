use std::collections::{HashMap, HashSet};
use std::io::Write;

use flate2::Compression;
use flate2::write::GzEncoder;
use pika_core::EngineConfig;
use pika_core::catalog::{SETTING_CATALOG_REV, get_blob_setting, get_u64_setting};
use pika_core::fold::{
    SUMMARY_CHARS, TITLE_CHARS, for_each_array_elem, for_each_obj_field, is_private_tool,
    raw_str_prefix_str,
};
use pika_core::pjl_cursor::stream_pinned_lines;
use pika_core::read_pin::{PUBLIC_SUMMARY_CHARS, PUBLIC_USER_TEXT_CHARS, ReadPinMeta, ReadScope};
use pika_core::redact::json::{decode_json_string_chunk, is_secret_field_value_with};
use pika_core::redact::{PIKA_RULES, PikaScope, REDACTED};
use pika_core::requests::{FIRST_TOKEN_KINDS, MAX_TIME_MS};
use pika_core::traits::{Clock, Meta, Objects, SqlVal, ZstdCodec};
use pika_core::util::{cut_chars, one_line as trace_one_line, sha256_hex};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::platform::IsolateCaps;
use crate::split_rpc::json_serialized_len;

use super::assembly::{
    AssemblyEnv, MAX_TRACE_PAYLOAD_BYTES, TraceAssembly, assemble_trace_data,
    stream_content_text_chunks,
};
use super::turns::SPOKESMAN_MARKER;
use super::{
    ReadError, Tokens, acquire_session_pin_with_priced_tx, load_published_projects_tx,
    map_mem_pool_err,
};

const TIMING_BEFORE_MS: i64 = 60_000;
const TIMING_AFTER_MS: i64 = 1_000;
const MAX_TRACE_PASS1_CACHE_BYTES: usize = 4 * 1024 * 1024;
const MAX_TRACE_CANDIDATE_CACHE_BYTES: usize = 4 * 1024;
const MAX_TRACE_ERROR_CHARS: usize = 4_096;
const CHILD_DESCRIPTION_CAP_BYTES: usize = 2_048;
const MAX_TRACE_DURATION_MS: f64 = 7.0 * 24.0 * 3600.0 * 1000.0;

pub fn accepts_gzip(header: Option<&str>) -> bool {
    let Some(raw) = header else {
        return false;
    };
    let mut gzip_q: Option<f32> = None;
    let mut star_q: Option<f32> = None;
    for part in raw.split(',') {
        let mut iter = part.split(';');
        let coding = iter.next().unwrap_or("").trim().to_ascii_lowercase();
        if coding.is_empty() {
            continue;
        }
        let mut q = 1.0_f32;
        for param in iter {
            let param = param.trim();
            if let Some(val) = param
                .strip_prefix("q=")
                .or_else(|| param.strip_prefix("Q="))
                && let Ok(parsed) = val.trim().parse::<f32>()
            {
                q = parsed;
            }
        }
        if coding == "gzip" || coding == "x-gzip" {
            gzip_q = Some(q);
        } else if coding == "*" {
            star_q = Some(q);
        }
    }
    if let Some(q) = gzip_q {
        return q > 0.0;
    }
    if let Some(q) = star_q {
        return q > 0.0;
    }
    false
}

pub struct TraceResponse {
    pub status: u16,
    pub etag: Option<String>,
    pub cache_control: Option<&'static str>,
    pub vary_accept_encoding: bool,
    pub gzip_encoded: bool,
    pub body: Vec<u8>,
}

/// Serializable child session summary tuple used by `TracePlanSnapshot` for `EdgeWorker` split-RPC
/// trace reads (unused `sl.data` dropped, `RFC-009` §6.1 `4A.2` #3).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceChildSnapshot {
    pub id: String,
    pub parent_tool_call_id: Option<String>,
    pub agent_type: Option<String>,
    pub description: Option<String>,
    pub kind: String,
    pub started_at: Option<i64>,
    pub last_at: Option<i64>,
    pub entry_count: i64,
    pub tokens: [i64; 4],
    pub cost: f64,
    pub title: String,
}

/// Compact SQLite metadata snapshot collected inside `PikaDO` so `EdgeWorker` can execute
/// `handle_session_trace_with_plan` directly against R2 (`ZERO` R2 calls in `PikaDO`).
#[derive(Clone, Debug)]
pub struct TracePlanSnapshot {
    pub pin: pika_core::read_pin::ReadPin,
    pub priced_chunks: Vec<(i64, Vec<u8>)>,
    pub started_at: Option<i64>,
    pub last_at: Option<i64>,
    pub entry_count: i64,
    pub last_at_raw: i64,
    pub children: Vec<TraceChildSnapshot>,
    pub catalog_rev: u64,
    pub derived_gen_hex: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TraceTurnDto {
    index: i64,
    start_seq: i64,
    end_seq: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    at: Option<i64>,
    duration_ms: i64,
    user_text: String,
    model_calls: i64,
    tool_calls: i64,
    tool_errors: i64,
    cost: f64,
    tokens: Tokens,
    #[serde(skip_serializing_if = "Option::is_none")]
    custom_type: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum RecKind {
    #[serde(rename_all = "camelCase")]
    Tool {
        seq: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        result_seq: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn: Option<i64>,
        call_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        start: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        end: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        duration_ms: Option<i64>,
        is_error: bool,
        summary: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        output_size: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        child_session_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Llm {
        seq: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        start: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        end: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        sent_at: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        response_at: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        first_token_at: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        first_token: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        stop_reason: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        input: i64,
        output: i64,
        cache_read: i64,
        cache_write: i64,
        cost: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        thinking: Option<bool>,
        tool_calls: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        spokesman_seq: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    Compaction {
        seq: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        at: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tokens_before: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    BranchSummary {
        seq: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        at: Option<i64>,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TraceChildDto {
    session_id: String,
    kind: String,
    entry_count: i64,
    tokens: Tokens,
    cost: f64,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_at: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TracePayloadDto<'a> {
    session_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_at: Option<i64>,
    turns: Vec<TraceTurnDto>,
    records: Vec<RecKind>,
    children: Vec<TraceChildDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    truncated: Option<bool>,
}

fn parse_trace_timing(
    timing_json: Option<&str>,
    start: Option<i64>,
    end: Option<i64>,
) -> (Option<i64>, Option<i64>, Option<i64>, Option<String>) {
    let Some(raw) = timing_json else {
        return (None, None, None, None);
    };
    let ok_time = |val_opt: Option<&str>| -> Option<i64> {
        let t = val_opt?.trim().parse::<i64>().ok()?;
        ((0..=MAX_TIME_MS).contains(&t)
            && start.is_none_or(|s| t >= s - TIMING_BEFORE_MS)
            && end.is_none_or(|e| t <= e + TIMING_AFTER_MS))
        .then_some(t)
    };
    let mut sent_at = None;
    let mut response_at = None;
    let mut first_token_at = None;
    let mut first_token = None;
    let _ = for_each_obj_field(raw, |k, v| match k {
        "sentAt" => sent_at = ok_time(Some(v)),
        "responseAt" => response_at = ok_time(Some(v)),
        "firstTokenAt" => first_token_at = ok_time(Some(v)),
        "firstToken" => {
            if let Some((s, _)) = raw_str_prefix_str(v, 32)
                && FIRST_TOKEN_KINDS.contains(&s.as_str())
            {
                first_token = Some(s);
            }
        }
        _ => {}
    });
    (sent_at, response_at, first_token_at, first_token)
}

pub fn collect_trace_plan_snapshot<M: Meta>(
    cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    session_id: &str,
    scope: ReadScope,
) -> Result<TracePlanSnapshot, ReadError> {
    let now_ms = clock.now_ms();
    meta.read(|tx| {
        let pinned =
            match acquire_session_pin_with_priced_tx(tx, cfg, session_id, scope, now_ms)? {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
        let pin = pinned.pin;
        let chunks = pinned.priced_chunks;
        let srow = tx.query_opt(
            "SELECT started_at, last_at, entry_count FROM sessions WHERE id = ?1",
            &[SqlVal::Text(session_id.to_owned())],
        )?;
        let (started_at_raw, last_at_raw, entry_count) = match srow {
            Some(r) => (r.get_opt_i64(0)?, r.get_i64(1)?, r.get_i64(2)?),
            None => (None, 0, 0),
        };
        let has_time = entry_count > 0 && last_at_raw != 0;
        let started_at = if has_time { started_at_raw } else { None };
        let last_at = has_time.then_some(last_at_raw);

        let published = load_published_projects_tx(tx)?;
        let hidden_ids = if scope != ReadScope::Owner {
            super::load_hidden_session_ids_tx(tx)?
        } else {
            HashSet::new()
        };
        let child_rows = tx.query(
            "SELECT s.sid, s.id, s.project, sl.parent_tool_call_id, sl.agent_type, sl.description, \
             sl.kind, s.started_at, s.last_at, s.entry_count, s.input, s.output, \
             s.cache_read, s.cache_write, s.cost, s.title, s.project_key \
             FROM session_links sl JOIN sessions s ON s.sid = sl.sid \
             WHERE sl.parent_session_id = ?1 \
             ORDER BY s.started_at IS NULL, s.started_at, s.id \
             LIMIT 500",
            &[SqlVal::Text(session_id.to_owned())],
        )?;
        let mut children = Vec::new();
        for r in child_rows {
            let c_id = r.get_str(1)?.to_owned();
            let c_pkey = r.get_opt_str(16)?;
            if !super::is_row_visible_in_scope_fast(&hidden_ids, &published, &c_id, c_pkey, scope) {
                continue;
            }
            let c_ec = r.get_i64(9)?;
            let c_last = r.get_i64(8)?;
            let c_has_time = c_ec > 0 && c_last != 0;
            children.push(TraceChildSnapshot {
                id: c_id,
                parent_tool_call_id: r.get_opt_str(3)?.map(str::to_owned),
                agent_type: r.get_opt_str(4)?.map(str::to_owned),
                description: r.get_opt_str(5)?.map(str::to_owned),
                kind: r.get_opt_str(6)?.unwrap_or("subagent").to_owned(),
                started_at: if c_has_time { r.get_opt_i64(7)? } else { None },
                last_at: c_has_time.then_some(c_last),
                entry_count: c_ec,
                tokens: [
                    r.get_i64(10)?,
                    r.get_i64(11)?,
                    r.get_i64(12)?,
                    r.get_i64(13)?,
                ],
                cost: r.get_f64(14)?,
                title: r.get_opt_str(15)?.unwrap_or("").to_owned(),
            });
        }
        let rev = get_u64_setting(tx, SETTING_CATALOG_REV)?.unwrap_or(0);
        let derived_gen_hex = get_blob_setting(tx, "derived_generation")?
            .map(|bytes| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>())
            .unwrap_or_default();
        Ok(Ok(TracePlanSnapshot {
            pin,
            priced_chunks: chunks,
            started_at,
            last_at,
            entry_count,
            last_at_raw,
            children,
            catalog_rev: rev,
            derived_gen_hex,
        }))
    })
    .map_err(ReadError::from_err)?
}

fn build_trace_etag(session_id: &str, plan: &TracePlanSnapshot, wants_gzip: bool) -> String {
    let child_entry_sum: i64 = plan.children.iter().map(|c| c.entry_count).sum();
    let child_last_max: Option<i64> = plan.children.iter().filter_map(|c| c.last_at).max();
    let etag_hash = &sha256_hex(
        format!(
            "{session_id}:{}:{}:{}:{}:{}:{child_entry_sum}:{child_last_max:?}:{}",
            plan.pin.stream_key,
            plan.catalog_rev,
            plan.entry_count,
            plan.last_at_raw,
            plan.children.len(),
            plan.derived_gen_hex,
        )
        .as_bytes(),
    )[..24];
    if wants_gzip {
        format!("\"{etag_hash}-gzip\"")
    } else {
        format!("\"{etag_hash}\"")
    }
}

// ============================================================================
// Zero-DOM Full Candidate Extractors for Public/Agent `/trace` Two-Pass Scrubbing
// ============================================================================

fn decode_full_json_str(raw: &str) -> Option<String> {
    let t = raw.trim();
    if !(t.starts_with('"') && t.len() >= 2 && t.ends_with('"')) {
        return None;
    }
    let inner = &t[1..t.len() - 1];
    let mut p = 0usize;
    let mut out = String::with_capacity(inner.len().min(64 * 1024));
    decode_json_string_chunk(inner.as_bytes(), &mut p, &mut out, usize::MAX);
    Some(out)
}

fn extract_full_user_text(line: &str) -> String {
    let mut msg_raw: Option<&str> = None;
    let mut top_content: Option<&str> = None;
    let _ = for_each_obj_field(line, |k, v| match k {
        "message" => msg_raw = Some(v),
        "content" => top_content = Some(v),
        _ => {}
    });
    let mut msg_content: Option<&str> = None;
    if let Some(m) = msg_raw {
        let _ = for_each_obj_field(m, |k, v| {
            if k == "content" {
                msg_content = Some(v);
            }
        });
    }
    let Some(content_raw) = msg_content.or(top_content) else {
        return String::new();
    };
    let mut out = String::new();
    let _ = stream_content_text_chunks(content_raw, |chunk| {
        out.push_str(chunk);
        Ok(())
    });
    out
}

/// Zero-DOM extraction of full verbatim `(text, thinking, duration_ms, error_message)` from an
/// assistant `.pjl` line (NEVER pre-cutting before Pass-2 redaction!).
fn extract_full_assistant_candidates(
    line: &str,
) -> (Option<String>, bool, Option<f64>, Option<String>) {
    let mut msg_raw: Option<&str> = None;
    let mut top_content: Option<&str> = None;
    if !for_each_obj_field(line, |k, v| match k {
        "message" => msg_raw = Some(v),
        "content" => top_content = Some(v),
        _ => {}
    }) {
        return (None, false, None, None);
    }

    let mut msg_content: Option<&str> = None;
    let mut msg_usage: Option<&str> = None;
    let mut msg_err: Option<&str> = None;
    if let Some(m) = msg_raw {
        let _ = for_each_obj_field(m, |k, v| match k {
            "content" => msg_content = Some(v),
            "usage" => msg_usage = Some(v),
            "errorMessage" => msg_err = Some(v),
            _ => {}
        });
    }

    let mut thinking = false;
    let mut text_out = String::new();
    if let Some(c) = msg_content.or(top_content) {
        let trimmed = c.trim();
        if trimmed.starts_with('[') {
            let _ = for_each_array_elem(trimmed, |item| {
                let mut kind: Option<&str> = None;
                let mut text_raw: Option<&str> = None;
                let _ = for_each_obj_field(item, |k, v| match k {
                    "type" => kind = Some(v),
                    "text" => text_raw = Some(v),
                    _ => {}
                });
                let kind_str = kind.and_then(|k| raw_str_prefix_str(k, 32).map(|(s, _)| s));
                match kind_str.as_deref() {
                    Some("thinking") => thinking = true,
                    Some("text") => {
                        if let Some(tr) = text_raw
                            && let Some(decoded) = decode_full_json_str(tr)
                            && !decoded.trim().is_empty()
                        {
                            if !text_out.is_empty() {
                                text_out.push('\n');
                            }
                            text_out.push_str(&decoded);
                        }
                    }
                    _ => {}
                }
            });
        } else if trimmed.starts_with('"')
            && let Some(decoded) = decode_full_json_str(trimmed)
            && !decoded.trim().is_empty()
        {
            text_out = decoded;
        }
    }
    let text = (!text_out.trim().is_empty()).then_some(text_out);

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

    let error_message = msg_err
        .and_then(decode_full_json_str)
        .filter(|s| !s.is_empty());

    (text, thinking, duration_ms, error_message)
}

/// Evaluates `secret_field(key, val) + field_reference(val)` (`is_secret_field_value_with`) on
/// tool-call arguments BEFORE discarding keys, returning `(candidate_string, want_first_line)`
/// WITHOUT pre-cutting to `160` chars (`RFC-009` §6.1 `4A.5` — so `< 8`-char secret-named args
/// like `{"password": "pw123"}` become `"[REDACTED]"` in both Pass 1 & Pass 2!).
fn extract_tool_summary_candidate_redacting_secret_fields(
    name: &str,
    raw_args: &str,
) -> (String, bool) {
    let trimmed = raw_args.trim();
    if trimmed == "null" || trimmed.is_empty() {
        return (String::new(), false);
    }
    if !trimmed.starts_with('{') {
        return (trimmed.to_owned(), false);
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

    let decode_str_checked = |key: &str, v: &str| -> Option<String> {
        let s = decode_full_json_str(v)?;
        if s.trim().is_empty() {
            return None;
        }
        if is_secret_field_value_with(&PIKA_RULES, key, &s) {
            return Some(REDACTED.to_owned());
        }
        Some(s)
    };
    let decode_num_or_str = |key: &str, v: &str| -> Option<String> {
        if v.trim_start().starts_with('"') {
            return decode_str_checked(key, v).map(|s| s.trim().to_owned());
        }
        let t = v.trim();
        if t.len() <= 64 && matches!(t.as_bytes().first(), Some(b'-' | b'0'..=b'9')) {
            return Some(t.to_owned());
        }
        None
    };

    let ok = for_each_obj_field(trimmed, |k, v| {
        match k {
            "command" => f_command = decode_str_checked(k, v),
            "cmd" => f_cmd = decode_str_checked(k, v),
            "path" => f_path = decode_str_checked(k, v),
            "file_path" => f_file_path = decode_str_checked(k, v),
            "offset" => f_offset = decode_num_or_str(k, v),
            "limit" => f_limit = decode_num_or_str(k, v),
            "pattern" => f_pattern = decode_str_checked(k, v),
            "query" => f_query = decode_str_checked(k, v),
            "url" => f_url = decode_str_checked(k, v),
            "subagent_type" => f_subagent_type = decode_str_checked(k, v),
            "description" => f_description = decode_str_checked(k, v),
            _ => {}
        }
        if (fallback_short.is_none() || fallback_first.is_none())
            && v.trim_start().starts_with('"')
            && let Some(s) = decode_str_checked(k, v)
        {
            if fallback_short.is_none() && s.chars().nth(SUMMARY_CHARS).is_none() {
                fallback_short = Some(s.clone());
            }
            if fallback_first.is_none() {
                fallback_first = Some(s);
            }
        }
    });

    if !ok {
        return (trimmed.to_owned(), false);
    }

    let path = || f_path.clone().or_else(|| f_file_path.clone());
    match name.to_ascii_lowercase().as_str() {
        "bash" | "shell" | "powershell" => {
            if let Some(c) = f_command.or(f_cmd) {
                return (c, true);
            }
        }
        "read" => {
            if let Some(p) = path() {
                let range = match (f_offset.as_deref(), f_limit.as_deref()) {
                    (Some(offset), Some(limit)) => format!(":{offset}-{limit}"),
                    (Some(offset), None) => format!(":{offset}"),
                    (None, Some(limit)) => format!(":-{limit}"),
                    (None, None) => String::new(),
                };
                return (format!("{p}{range}"), false);
            }
        }
        "write" | "edit" => {
            if let Some(p) = path() {
                return (p, false);
            }
        }
        "grep" | "find" | "ls" | "glob" => match (f_pattern, path()) {
            (Some(pattern), Some(p)) => return (format!("{pattern} in {p}"), false),
            (Some(s), None) | (None, Some(s)) => return (s, false),
            (None, None) => {}
        },
        "web_search" => {
            if let Some(q) = f_query {
                return (q, false);
            }
        }
        "web_fetch" => {
            if let Some(u) = f_url {
                return (u, false);
            }
        }
        "agent" => match (f_subagent_type, f_description) {
            (Some(ty), Some(desc)) => return (format!("{ty}: {desc}"), false),
            (Some(s), None) | (None, Some(s)) => return (s, false),
            (None, None) => {}
        },
        _ => {}
    }

    if let Some(s) = fallback_short {
        (s, false)
    } else if let Some(s) = fallback_first {
        (s, true)
    } else {
        (String::new(), false)
    }
}

/// Visits every `toolCall` block inside an assistant `.pjl` line's `message.content` array,
/// invoking `on_call(call_id, tool_name, raw_args_slice)` with zero DOM allocation.
fn for_each_assistant_tool_call_in_line(
    line: &str,
    mut on_call: impl FnMut(&str, &str, &str),
) {
    let mut msg_raw: Option<&str> = None;
    if !for_each_obj_field(line, |k, v| {
        if k == "message" {
            msg_raw = Some(v);
        }
    }) {
        return;
    }
    let Some(m) = msg_raw else {
        return;
    };
    let mut content_raw: Option<&str> = None;
    if !for_each_obj_field(m, |k, v| {
        if k == "content" {
            content_raw = Some(v);
        }
    }) {
        return;
    }
    let Some(c) = content_raw.map(str::trim) else {
        return;
    };
    if !c.starts_with('[') {
        return;
    }
    let _ = for_each_array_elem(c, |item| {
        let mut ty: Option<&str> = None;
        let mut id_raw: Option<&str> = None;
        let mut name_raw: Option<&str> = None;
        let mut args_raw: Option<&str> = None;
        let _ = for_each_obj_field(item, |k, v| match k {
            "type" => ty = Some(v),
            "id" => id_raw = Some(v),
            "name" => name_raw = Some(v),
            "arguments" => args_raw = Some(v),
            _ => {}
        });
        if ty.and_then(|t| raw_str_prefix_str(t, 32).map(|(s, _)| s)).as_deref()
            != Some("toolCall")
        {
            return;
        }
        let Some(call_id) = id_raw.and_then(|r| raw_str_prefix_str(r, 256).map(|(s, _)| s)) else {
            return;
        };
        let tool_name = name_raw
            .and_then(|r| raw_str_prefix_str(r, 128).map(|(s, _)| s))
            .unwrap_or_default();
        let args = args_raw.unwrap_or("null");
        on_call(&call_id, &tool_name, args);
    });
}

fn finish_tool_summary_text(scrubbed: &str, want_first_line: bool) -> String {
    let s = if want_first_line {
        let t = scrubbed.trim_start();
        t.split(['\n', '\r']).next().unwrap_or(t)
    } else {
        scrubbed
    };
    cut_chars(&trace_one_line(s), PUBLIC_SUMMARY_CHARS).to_owned()
}

/// Runs genuine two-pass Public/Agent `/trace` redaction with ZERO pre-cut before Pass 2
/// (`RFC-009` §6.1 `4A.5`):
/// - Pass 1 streams ALL pinned lines (`NoopHook`) + `children` + untruncated `.pdx` `user_text`,
///   evaluating `secret_field + field_reference` on tool-summary args and caching ONLY complete
///   untruncated `<= 4 KiB` candidates across all 4 `.pjl` fields up to `4 MiB`.
/// - Pass 2 checks `known.check_limit()?`, applies `apply_maybe_cut_text` on BOTH `child.title`
///   and `child.description`, and streams `scrub_text_windowed_prefix` (+ `secret_field`/`field_reference`
///   on uncached tool args) for any uncached / spilled / `was_truncated_in_decode` items!
#[allow(clippy::too_many_arguments)]
async fn build_trace_payload_dto<'a, M: ReadPinMeta, O: Objects>(
    session_id: &'a str,
    started_at: Option<i64>,
    last_at: Option<i64>,
    children: Vec<TraceChildSnapshot>,
    mut asm: TraceAssembly,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    redact: bool,
) -> Result<(TracePayloadDto<'a>, pika_core::mem_cap::MemPermit), ReadError> {
    let mut child_of: HashMap<&str, &str> = HashMap::new();
    for c in &children {
        if let Some(ref cid) = c.parent_tool_call_id {
            child_of.entry(cid.as_str()).or_insert(c.id.as_str());
        }
    }

    let mut calls_per_seq: HashMap<u32, i64> = HashMap::new();
    for tc in &asm.tool_calls {
        if let Some(cs) = tc.call_seq {
            *calls_per_seq.entry(cs).or_default() += 1;
        }
    }

    if !redact {
        // Owner `/trace`: move assembled fields directly into DTOs (zero double-cloning!).
        let TraceAssembly {
            permit,
            turns,
            model_calls,
            tool_calls,
            compactions,
            branch_summaries,
            tool_positions,
            assistant_facts,
            mut tool_summaries,
            spokesman_by_target_seq,
            call_costs,
            truncated,
            ..
        } = asm;

        let turns_dto: Vec<TraceTurnDto> = turns
            .into_iter()
            .map(|t| {
                let user_text = {
                    let cut = cut_chars(&t.user_text, PUBLIC_USER_TEXT_CHARS);
                    if cut.len() == t.user_text.len() {
                        t.user_text
                    } else {
                        cut.to_owned()
                    }
                };
                TraceTurnDto {
                    index: i64::from(t.idx),
                    start_seq: i64::from(t.start_seq),
                    end_seq: i64::from(t.end_seq),
                    at: t.at,
                    duration_ms: t.duration_ms,
                    user_text,
                    model_calls: i64::from(t.model_calls),
                    tool_calls: i64::from(t.tool_calls),
                    tool_errors: i64::from(t.tool_errors),
                    cost: t.cost,
                    tokens: Tokens {
                        input: t.tokens[0],
                        output: t.tokens[1],
                        cache_read: t.tokens[2],
                        cache_write: t.tokens[3],
                    },
                    custom_type: t.start_custom_type,
                }
            })
            .collect();

        let mut rec_meta: Vec<(i64, usize, RecKind)> = Vec::with_capacity(
            tool_calls.len() + model_calls.len() + compactions.len() + branch_summaries.len(),
        );
        for tc in tool_calls {
            let Some(seq) = tc.call_seq.or(tc.result_seq) else {
                continue;
            };
            let summary = tool_summaries
                .remove(&tc.call_id)
                .map(|s| {
                    let cut = cut_chars(&s, SUMMARY_CHARS);
                    if cut.len() == s.len() {
                        s
                    } else {
                        cut.to_owned()
                    }
                })
                .unwrap_or_default();
            let rank = tool_positions.get(&tc.call_id).copied().unwrap_or(usize::MAX);
            let child_session_id = child_of.get(tc.call_id.as_str()).map(|s| (*s).to_owned());
            rec_meta.push((
                i64::from(seq),
                rank,
                RecKind::Tool {
                    seq: i64::from(seq),
                    result_seq: tc.result_seq.map(i64::from),
                    turn: tc.turn.map(i64::from),
                    call_id: tc.call_id,
                    name: tc.name,
                    start: tc.started_at,
                    end: tc.ended_at,
                    duration_ms: if tc.started_at.is_some() {
                        tc.duration_ms
                    } else {
                        None
                    },
                    is_error: tc.is_error.unwrap_or(false),
                    summary,
                    output_size: tc.output_size,
                    child_session_id,
                },
            ));
        }

        for mc in model_calls {
            let (text, thinking, duration_ms) = if let Some(af) = assistant_facts.get(&mc.seq) {
                (
                    af.summary_160
                        .as_deref()
                        .map(|t| cut_chars(&trace_one_line(t), SUMMARY_CHARS).to_owned()),
                    af.thinking,
                    af.duration_ms,
                )
            } else {
                (None, false, None)
            };
            let end = mc.at.or(mc.ts);
            let start = match (end, duration_ms) {
                (Some(e), Some(d)) => Some(e - d.round() as i64),
                _ => mc.ts.or(end),
            };
            let (sent_at, response_at, first_token_at, first_token) =
                parse_trace_timing(mc.timing.as_deref(), start, end);
            let cost = call_costs.get(&mc.seq).copied().unwrap_or(mc.recorded_cost);
            rec_meta.push((
                i64::from(mc.seq),
                0,
                RecKind::Llm {
                    seq: i64::from(mc.seq),
                    turn: mc.turn.map(i64::from),
                    start,
                    end,
                    sent_at,
                    response_at,
                    first_token_at,
                    first_token,
                    model: mc.model,
                    stop_reason: mc.stop_reason,
                    error: mc.error_message,
                    input: mc.tokens[0],
                    output: mc.tokens[1],
                    cache_read: mc.tokens[2],
                    cache_write: mc.tokens[3],
                    cost,
                    request_id: mc.request_id,
                    text,
                    thinking: thinking.then_some(true),
                    tool_calls: calls_per_seq.get(&mc.seq).copied().unwrap_or(0),
                    spokesman_seq: spokesman_by_target_seq.get(&mc.seq).copied(),
                },
            ));
        }

        for c in compactions {
            rec_meta.push((
                i64::from(c.seq),
                0,
                RecKind::Compaction {
                    seq: i64::from(c.seq),
                    turn: c.turn.map(i64::from),
                    at: c.ts,
                    tokens_before: c.tokens_before,
                },
            ));
        }
        for bs in branch_summaries {
            rec_meta.push((
                i64::from(bs.seq),
                0,
                RecKind::BranchSummary {
                    seq: i64::from(bs.seq),
                    turn: bs.turn.map(i64::from),
                    at: bs.ts,
                },
            ));
        }
        rec_meta.sort_by_key(|(seq, rank, _)| (*seq, *rank));
        let records_dto: Vec<RecKind> = rec_meta.into_iter().map(|(_, _, k)| k).collect();

        drop(child_of);
        let children_dto: Vec<TraceChildDto> = children
            .into_iter()
            .map(|c| {
                let title = {
                    let cut = cut_chars(&c.title, TITLE_CHARS);
                    if cut.len() == c.title.len() {
                        c.title
                    } else {
                        cut.to_owned()
                    }
                };
                TraceChildDto {
                    session_id: c.id,
                    kind: c.kind,
                    entry_count: c.entry_count,
                    tokens: Tokens {
                        input: c.tokens[0],
                        output: c.tokens[1],
                        cache_read: c.tokens[2],
                        cache_write: c.tokens[3],
                    },
                    cost: c.cost,
                    title,
                    parent_tool_call_id: c.parent_tool_call_id,
                    agent_type: c.agent_type,
                    description: c.description,
                    started_at: c.started_at,
                    last_at: c.last_at,
                }
            })
            .collect();

        let payload = TracePayloadDto {
            session_id,
            started_at,
            last_at,
            turns: turns_dto,
            records: records_dto,
            children: children_dto,
            truncated: truncated.then_some(true),
        };
        return Ok((payload, permit));
    }

    // ---- Public / Agent `/trace` (`redact == true`) --------------------------------------------
    let mut scope = PikaScope::new();
    for c in &children {
        if let Some(ref d) = c.description {
            scope.discover_text(d).map_err(map_mem_pool_err)?;
        }
        scope.discover_text(&c.title).map_err(map_mem_pool_err)?;
    }

    // Index which seqs need `.pjl` candidate extraction.
    let mut need_user_text_seqs: HashSet<u32> = HashSet::new();
    for t in &asm.turns {
        if t.user_text_spill.is_some() || t.was_truncated_in_decode {
            need_user_text_seqs.insert(t.start_seq);
        } else {
            scope.discover_text(&t.user_text).map_err(map_mem_pool_err)?;
        }
    }
    let llm_seq_set: HashSet<u32> = asm.model_calls.iter().map(|mc| mc.seq).collect();
    let mut non_mem_tool_by_seq: HashMap<u32, HashMap<String, String>> = HashMap::new();
    for tc in &asm.tool_calls {
        let is_private = tc.name.as_deref().is_some_and(is_private_tool)
            || pika_core::redact::memory_calls_contains_id(&asm.pin.memory_calls, &tc.call_id)
            || pika_core::redact::memory_calls_contains_id(&asm.pin.arena_calls, &tc.call_id);
        if !is_private && let Some(cs) = tc.call_seq {
            non_mem_tool_by_seq
                .entry(cs)
                .or_default()
                .insert(tc.call_id.clone(), tc.name.clone().unwrap_or_default());
        }
    }

    // Pass-1 caches (complete untruncated `<= 4 KiB` candidates up to `4 MiB` total).
    let mut cache_bytes = 0usize;
    let mut upgraded_32m = false;
    let mut cached_user_text: HashMap<u32, String> = HashMap::new();
    let mut cached_llm_text: HashMap<u32, String> = HashMap::new();
    let mut cached_llm_error: HashMap<u32, String> = HashMap::new();
    let mut llm_scalars: HashMap<u32, (bool, Option<f64>)> = HashMap::new();
    let mut cached_tool_summary: HashMap<String, (String, bool)> = HashMap::new();

    let mut pass2_user_seqs: HashSet<u32> = HashSet::new();
    let mut pass2_llm_text_seqs: HashSet<u32> = HashSet::new();
    let mut pass2_llm_err_seqs: HashSet<u32> = HashSet::new();
    let mut pass2_tool_seqs: HashSet<u32> = HashSet::new();
    let mut pass2_tool_ids: HashSet<String> = HashSet::new();
    let mut upgraded_err: Option<pika_core::CoreError> = None;

    // Pass 1: stream ALL pinned lines (`NoopHook`, discovering secrets across entire session).
    stream_pinned_lines(
        &asm.pin,
        meta,
        objs,
        codec,
        clock,
        None,
        None,
        None,
        Some(&mut asm.permit),
        |seq, _off, bytes| {
            let line = String::from_utf8_lossy(bytes);
            scope.discover(&line)?;

            if need_user_text_seqs.contains(&seq) {
                let full = extract_full_user_text(&line);
                if full.len() <= MAX_TRACE_CANDIDATE_CACHE_BYTES
                    && cache_bytes.saturating_add(full.len()) <= MAX_TRACE_PASS1_CACHE_BYTES
                {
                    cache_bytes = cache_bytes.saturating_add(full.len());
                    cached_user_text.insert(seq, full);
                } else {
                    pass2_user_seqs.insert(seq);
                }
            }

            if llm_seq_set.contains(&seq) {
                let (text_opt, thinking, dur_ms, err_opt) = extract_full_assistant_candidates(&line);
                llm_scalars.insert(seq, (thinking, dur_ms));
                if let Some(ft) = text_opt {
                    if ft.len() <= MAX_TRACE_CANDIDATE_CACHE_BYTES
                        && cache_bytes.saturating_add(ft.len()) <= MAX_TRACE_PASS1_CACHE_BYTES
                    {
                        cache_bytes = cache_bytes.saturating_add(ft.len());
                        cached_llm_text.insert(seq, ft);
                    } else {
                        pass2_llm_text_seqs.insert(seq);
                    }
                }
                if let Some(em) = err_opt {
                    if em.len() <= MAX_TRACE_CANDIDATE_CACHE_BYTES
                        && cache_bytes.saturating_add(em.len()) <= MAX_TRACE_PASS1_CACHE_BYTES
                    {
                        cache_bytes = cache_bytes.saturating_add(em.len());
                        cached_llm_error.insert(seq, em);
                    } else {
                        pass2_llm_err_seqs.insert(seq);
                    }
                }
            }

            if let Some(wanted_calls) = non_mem_tool_by_seq.get(&seq) {
                for_each_assistant_tool_call_in_line(&line, |cid, tname, raw_args| {
                    if wanted_calls.contains_key(cid) {
                        let (cand, want_first) =
                            extract_tool_summary_candidate_redacting_secret_fields(tname, raw_args);
                        if cand.len() <= MAX_TRACE_CANDIDATE_CACHE_BYTES
                            && cache_bytes.saturating_add(cand.len()) <= MAX_TRACE_PASS1_CACHE_BYTES
                        {
                            cache_bytes = cache_bytes.saturating_add(cand.len());
                            cached_tool_summary.insert(cid.to_owned(), (cand, want_first));
                        } else {
                            pass2_tool_seqs.insert(seq);
                            pass2_tool_ids.insert(cid.to_owned());
                        }
                    }
                });
            }

            if !upgraded_32m && cache_bytes > 2 * 1024 * 1024 {
                upgraded_32m = true;
            }
            Ok(())
        },
    )
    .await
    .map_err(map_mem_pool_err)?;

    if upgraded_32m
        && let Err(e) = asm.permit.try_upgrade_to(32 * 1024 * 1024)
    {
        upgraded_err = Some(pika_core::CoreError::from(e));
    }
    if let Some(e) = upgraded_err {
        return Err(map_mem_pool_err(e));
    }

    // Pass 2: fail closed on `scope.check_limit()` BEFORE scrubbing any string!
    scope.check_limit().map_err(map_mem_pool_err)?;

    let mut final_user_text: HashMap<u32, String> = HashMap::new();
    let mut final_llm_text: HashMap<u32, String> = HashMap::new();
    let mut final_llm_error: HashMap<u32, String> = HashMap::new();
    let mut final_tool_summary: HashMap<String, String> = HashMap::new();

    // Scrub cached complete untruncated candidates (`<= 4 KiB`) and untruncated `.pdx` `user_text`.
    for t in &asm.turns {
        if !need_user_text_seqs.contains(&t.start_seq) {
            let scrubbed = scope.apply_text(&t.user_text).map_err(map_mem_pool_err)?;
            final_user_text.insert(
                t.start_seq,
                cut_chars(&scrubbed, PUBLIC_USER_TEXT_CHARS).to_owned(),
            );
        } else if let Some(full) = cached_user_text.remove(&t.start_seq) {
            let scrubbed = scope.apply_text(&full).map_err(map_mem_pool_err)?;
            final_user_text.insert(
                t.start_seq,
                cut_chars(&scrubbed, PUBLIC_USER_TEXT_CHARS).to_owned(),
            );
        }
    }
    for (seq, full) in cached_llm_text.drain() {
        let scrubbed = scope.apply_text(&full).map_err(map_mem_pool_err)?;
        let stripped = scrubbed.strip_prefix(SPOKESMAN_MARKER).unwrap_or(&scrubbed);
        final_llm_text.insert(
            seq,
            cut_chars(&trace_one_line(stripped), PUBLIC_SUMMARY_CHARS).to_owned(),
        );
    }
    for (seq, full) in cached_llm_error.drain() {
        let scrubbed = scope.apply_text(&full).map_err(map_mem_pool_err)?;
        final_llm_error.insert(seq, cut_chars(&scrubbed, MAX_TRACE_ERROR_CHARS).to_owned());
    }
    for (cid, (cand, want_first)) in cached_tool_summary.drain() {
        let scrubbed = scope.apply_text(&cand).map_err(map_mem_pool_err)?;
        final_tool_summary.insert(cid, finish_tool_summary_text(&scrubbed, want_first));
    }

    // Stream Pass 2 ONCE for any uncached / spilled / `was_truncated_in_decode` candidates!
    let mut all_pass2_seqs: HashSet<u32> = HashSet::new();
    all_pass2_seqs.extend(&pass2_user_seqs);
    all_pass2_seqs.extend(&pass2_llm_text_seqs);
    all_pass2_seqs.extend(&pass2_llm_err_seqs);
    all_pass2_seqs.extend(&pass2_tool_seqs);

    if !all_pass2_seqs.is_empty() {
        let min_seq = *all_pass2_seqs.iter().min().unwrap();
        let max_seq = *all_pass2_seqs.iter().max().unwrap();
        stream_pinned_lines(
            &asm.pin,
            meta,
            objs,
            codec,
            clock,
            Some((min_seq, max_seq)),
            None,
            None,
            Some(&mut asm.permit),
            |seq, _off, bytes| {
                if !all_pass2_seqs.contains(&seq) {
                    return Ok(());
                }
                let line = String::from_utf8_lossy(bytes);
                if pass2_user_seqs.contains(&seq) {
                    let full = extract_full_user_text(&line);
                    let scrubbed = scope.scrub_text_windowed_prefix(
                        &full,
                        PUBLIC_USER_TEXT_CHARS,
                        None,
                        false,
                    )?;
                    final_user_text.insert(seq, scrubbed);
                }
                if pass2_llm_text_seqs.contains(&seq) || pass2_llm_err_seqs.contains(&seq) {
                    let (text_opt, _, _, err_opt) = extract_full_assistant_candidates(&line);
                    if pass2_llm_text_seqs.contains(&seq)
                        && let Some(ft) = text_opt
                    {
                        let scrubbed = scope.scrub_text_windowed_prefix(
                            &ft,
                            PUBLIC_SUMMARY_CHARS,
                            Some(SPOKESMAN_MARKER),
                            true,
                        )?;
                        final_llm_text.insert(seq, scrubbed);
                    }
                    if pass2_llm_err_seqs.contains(&seq)
                        && let Some(em) = err_opt
                    {
                        let scrubbed = scope.scrub_text_windowed_prefix(
                            &em,
                            MAX_TRACE_ERROR_CHARS,
                            None,
                            false,
                        )?;
                        final_llm_error.insert(seq, scrubbed);
                    }
                }
                if pass2_tool_seqs.contains(&seq) {
                    let mut tool_err: Option<pika_core::CoreError> = None;
                    for_each_assistant_tool_call_in_line(&line, |cid, tname, raw_args| {
                        if tool_err.is_some() || !pass2_tool_ids.contains(cid) {
                            return;
                        }
                        let (cand, want_first) =
                            extract_tool_summary_candidate_redacting_secret_fields(tname, raw_args);
                        match scope.scrub_text_windowed_prefix(
                            &cand,
                            PUBLIC_SUMMARY_CHARS,
                            None,
                            !want_first,
                        ) {
                            Ok(scrubbed) => {
                                final_tool_summary.insert(
                                    cid.to_owned(),
                                    finish_tool_summary_text(&scrubbed, want_first),
                                );
                            }
                            Err(e) => tool_err = Some(e),
                        }
                    });
                    if let Some(e) = tool_err {
                        return Err(e);
                    }
                }
                Ok(())
            },
        )
        .await
        .map_err(map_mem_pool_err)?;
    }

    // Build typed Public/Agent DTOs by moving assembled fields (zero double-cloning!).
    let TraceAssembly {
        pin,
        permit,
        turns,
        model_calls,
        tool_calls,
        compactions,
        branch_summaries,
        tool_positions,
        spokesman_by_target_seq,
        call_costs,
        truncated,
        ..
    } = asm;

    let turns_dto: Vec<TraceTurnDto> = turns
        .into_iter()
        .map(|t| TraceTurnDto {
            index: i64::from(t.idx),
            start_seq: i64::from(t.start_seq),
            end_seq: i64::from(t.end_seq),
            at: t.at,
            duration_ms: t.duration_ms,
            user_text: final_user_text.remove(&t.start_seq).unwrap_or_default(),
            model_calls: i64::from(t.model_calls),
            tool_calls: i64::from(t.tool_calls),
            tool_errors: i64::from(t.tool_errors),
            cost: t.cost,
            tokens: Tokens {
                input: t.tokens[0],
                output: t.tokens[1],
                cache_read: t.tokens[2],
                cache_write: t.tokens[3],
            },
            custom_type: t.start_custom_type,
        })
        .collect();

    let mut rec_meta: Vec<(i64, usize, RecKind)> = Vec::with_capacity(
        tool_calls.len() + model_calls.len() + compactions.len() + branch_summaries.len(),
    );
    for tc in tool_calls {
        let Some(seq) = tc.call_seq.or(tc.result_seq) else {
            continue;
        };
        let is_private = tc.name.as_deref().is_some_and(is_private_tool)
            || pika_core::redact::memory_calls_contains_id(&pin.memory_calls, &tc.call_id)
            || pika_core::redact::memory_calls_contains_id(&pin.arena_calls, &tc.call_id);
        let summary = if is_private {
            String::new()
        } else {
            final_tool_summary.remove(&tc.call_id).unwrap_or_default()
        };
        let rank = tool_positions.get(&tc.call_id).copied().unwrap_or(usize::MAX);
        let child_session_id = child_of.get(tc.call_id.as_str()).map(|s| (*s).to_owned());
        rec_meta.push((
            i64::from(seq),
            rank,
            RecKind::Tool {
                seq: i64::from(seq),
                result_seq: tc.result_seq.map(i64::from),
                turn: tc.turn.map(i64::from),
                call_id: tc.call_id,
                name: tc.name,
                start: tc.started_at,
                end: tc.ended_at,
                duration_ms: if tc.started_at.is_some() {
                    tc.duration_ms
                } else {
                    None
                },
                is_error: tc.is_error.unwrap_or(false),
                summary,
                output_size: tc.output_size,
                child_session_id,
            },
        ));
    }

    for mc in model_calls {
        let (thinking, duration_ms) = llm_scalars.get(&mc.seq).copied().unwrap_or((false, None));
        let text = final_llm_text.remove(&mc.seq);
        let error = final_llm_error.remove(&mc.seq);
        let end = mc.at.or(mc.ts);
        let start = match (end, duration_ms) {
            (Some(e), Some(d)) => Some(e - d.round() as i64),
            _ => mc.ts.or(end),
        };
        let (sent_at, response_at, first_token_at, first_token) =
            parse_trace_timing(mc.timing.as_deref(), start, end);
        let cost = call_costs.get(&mc.seq).copied().unwrap_or(mc.recorded_cost);
        rec_meta.push((
            i64::from(mc.seq),
            0,
            RecKind::Llm {
                seq: i64::from(mc.seq),
                turn: mc.turn.map(i64::from),
                start,
                end,
                sent_at,
                response_at,
                first_token_at,
                first_token,
                model: mc.model,
                stop_reason: mc.stop_reason,
                error,
                input: mc.tokens[0],
                output: mc.tokens[1],
                cache_read: mc.tokens[2],
                cache_write: mc.tokens[3],
                cost,
                request_id: None,
                text,
                thinking: thinking.then_some(true),
                tool_calls: calls_per_seq.get(&mc.seq).copied().unwrap_or(0),
                spokesman_seq: spokesman_by_target_seq.get(&mc.seq).copied(),
            },
        ));
    }

    for c in compactions {
        rec_meta.push((
            i64::from(c.seq),
            0,
            RecKind::Compaction {
                seq: i64::from(c.seq),
                turn: c.turn.map(i64::from),
                at: c.ts,
                tokens_before: c.tokens_before,
            },
        ));
    }
    for bs in branch_summaries {
        rec_meta.push((
            i64::from(bs.seq),
            0,
            RecKind::BranchSummary {
                seq: i64::from(bs.seq),
                turn: bs.turn.map(i64::from),
                at: bs.ts,
            },
        ));
    }
    rec_meta.sort_by_key(|(seq, rank, _)| (*seq, *rank));
    let records_dto: Vec<RecKind> = rec_meta.into_iter().map(|(_, _, k)| k).collect();

    drop(child_of);
    let mut children_dto: Vec<TraceChildDto> = Vec::with_capacity(children.len());
    for c in children {
        let title_cut = c.title.chars().count() >= TITLE_CHARS;
        let title_scrubbed = scope
            .apply_maybe_cut_text(&c.title, title_cut)
            .map_err(map_mem_pool_err)?;
        let desc_scrubbed = match c.description.as_deref() {
            Some(d) => {
                let d_cut = d.len() >= CHILD_DESCRIPTION_CAP_BYTES
                    || d.chars().count() >= CHILD_DESCRIPTION_CAP_BYTES;
                Some(
                    scope
                        .apply_maybe_cut_text(d, d_cut)
                        .map_err(map_mem_pool_err)?
                        .into_owned(),
                )
            }
            None => None,
        };
        children_dto.push(TraceChildDto {
            session_id: c.id,
            kind: c.kind,
            entry_count: c.entry_count,
            tokens: Tokens {
                input: c.tokens[0],
                output: c.tokens[1],
                cache_read: c.tokens[2],
                cache_write: c.tokens[3],
            },
            cost: c.cost,
            title: cut_chars(&title_scrubbed, TITLE_CHARS).to_owned(),
            parent_tool_call_id: c.parent_tool_call_id,
            agent_type: c.agent_type,
            description: desc_scrubbed,
            started_at: c.started_at,
            last_at: c.last_at,
        });
    }

    let payload = TracePayloadDto {
        session_id,
        started_at,
        last_at,
        turns: turns_dto,
        records: records_dto,
        children: children_dto,
        truncated: truncated.then_some(true),
    };
    Ok((payload, permit))
}

/// Enforces the joint `MAX_TRACE_PAYLOAD_BYTES (16 MiB)` cap across `turns + records + children`
/// in O(dropped) single-pass byte accounting (truncating trailing `records` first, then trailing
/// `turns` if needed, setting `truncated = Some(true)`).
fn enforce_trace_payload_cap(payload: &mut TracePayloadDto<'_>) -> usize {
    let mut sz = json_serialized_len(payload);
    if sz <= MAX_TRACE_PAYLOAD_BYTES {
        return sz;
    }
    if payload.truncated.is_none() {
        payload.truncated = Some(true);
        // Adding `,"truncated":true` adds exactly 17 bytes to the serialized object.
        sz = sz.saturating_add(17);
    }
    while sz > MAX_TRACE_PAYLOAD_BYTES
        && let Some(rec) = payload.records.pop()
    {
        let delta = json_serialized_len(&rec).saturating_add(usize::from(!payload.records.is_empty()));
        sz = sz.saturating_sub(delta);
    }
    while sz > MAX_TRACE_PAYLOAD_BYTES
        && let Some(turn) = payload.turns.pop()
    {
        let delta = json_serialized_len(&turn).saturating_add(usize::from(!payload.turns.is_empty()));
        sz = sz.saturating_sub(delta);
    }
    debug_assert_eq!(sz, json_serialized_len(payload));
    sz
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_trace<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    if_none_match: Option<&str>,
    accept_encoding: Option<&str>,
) -> Result<TraceResponse, ReadError> {
    let plan = collect_trace_plan_snapshot(cfg, meta, clock, session_id, scope)?;
    handle_session_trace_with_plan(
        cfg,
        plan,
        meta,
        objs,
        codec,
        clock,
        caps,
        session_id,
        scope,
        if_none_match,
        accept_encoding,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_trace_with_plan<M: ReadPinMeta, O: Objects>(
    cfg: &EngineConfig,
    plan: TracePlanSnapshot,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    if_none_match: Option<&str>,
    accept_encoding: Option<&str>,
) -> Result<TraceResponse, ReadError> {
    let redact = scope != ReadScope::Owner;
    let wants_gzip = scope == ReadScope::Owner && accepts_gzip(accept_encoding);
    let etag_val = build_trace_etag(session_id, &plan, wants_gzip);
    if scope == ReadScope::Owner
        && let Some(inm) = if_none_match
        && inm.split(',').any(|t| {
            let tag = t.trim();
            tag == "*" || tag.strip_prefix("W/").unwrap_or(tag) == etag_val
        })
    {
        return Ok(TraceResponse {
            status: 304,
            etag: Some(etag_val),
            cache_control: Some("no-cache"),
            vary_accept_encoding: true,
            gzip_encoded: false,
            body: Vec::new(),
        });
    }

    let TracePlanSnapshot {
        pin,
        priced_chunks,
        started_at,
        last_at,
        children,
        ..
    } = plan;

    let env = AssemblyEnv {
        cfg,
        meta,
        objs,
        codec,
        clock,
        caps,
    };
    let asm = Box::pin(assemble_trace_data(&env, pin, &priced_chunks, redact)).await?;
    let (mut payload, mut permit) = Box::pin(build_trace_payload_dto(
        session_id,
        started_at,
        last_at,
        children,
        asm,
        meta,
        objs,
        codec,
        clock,
        redact,
    ))
    .await?;

    let final_size = enforce_trace_payload_cap(&mut payload);
    if !redact && final_size > 8 * 1024 * 1024 {
        permit
            .try_upgrade_to(32 * 1024 * 1024)
            .map_err(|e| map_mem_pool_err(pika_core::CoreError::from(e)))?;
    } else if redact && final_size > 4 * 1024 * 1024 {
        permit
            .try_upgrade_to(32 * 1024 * 1024)
            .map_err(|e| map_mem_pool_err(pika_core::CoreError::from(e)))?;
    }

    // Zero-DOM typed serialization via `serde_json::to_writer` directly into `GzEncoder` or `Vec<u8>`.
    if wants_gzip {
        let mut enc = GzEncoder::new(Vec::with_capacity((final_size / 4).max(1024)), Compression::fast());
        serde_json::to_writer(&mut enc, &payload)
            .map_err(|_| ReadError::new(500, "internal_error"))?;
        enc.flush()
            .map_err(|_| ReadError::new(500, "internal_error"))?;
        let gz = enc
            .finish()
            .map_err(|_| ReadError::new(500, "internal_error"))?;
        return Ok(TraceResponse {
            status: 200,
            etag: Some(etag_val),
            cache_control: Some("no-cache"),
            vary_accept_encoding: true,
            gzip_encoded: true,
            body: gz,
        });
    }

    let mut raw_bytes = Vec::with_capacity(final_size);
    serde_json::to_writer(&mut raw_bytes, &payload)
        .map_err(|_| ReadError::new(500, "internal_error"))?;

    Ok(TraceResponse {
        status: 200,
        etag: (scope == ReadScope::Owner).then_some(etag_val),
        cache_control: (scope == ReadScope::Owner).then_some("no-cache"),
        vary_accept_encoding: scope == ReadScope::Owner,
        gzip_encoded: false,
        body: raw_bytes,
    })
}

#[cfg(test)]
mod trace_cap_tests {
    use super::*;

    #[test]
    fn enforce_trace_payload_cap_exact_byte_accounting() {
        let pad = "x".repeat(4000);
        let mut records = Vec::new();
        for i in 0..4500 {
            records.push(RecKind::Llm {
                seq: i,
                turn: Some(0),
                start: Some(1_700_000_000_000),
                end: Some(1_700_000_001_000),
                sent_at: None,
                response_at: None,
                first_token_at: None,
                first_token: None,
                model: Some("claude-sonnet".to_owned()),
                stop_reason: Some("end_turn".to_owned()),
                error: Some(pad.clone()),
                input: 100,
                output: 50,
                cache_read: 0,
                cache_write: 0,
                cost: 0.01,
                request_id: None,
                text: None,
                thinking: None,
                tool_calls: 0,
                spokesman_seq: None,
            });
        }
        let mut payload = TracePayloadDto {
            session_id: "sess-cap",
            started_at: Some(1_700_000_000_000),
            last_at: Some(1_700_000_001_000),
            turns: vec![TraceTurnDto {
                index: 0,
                start_seq: 0,
                end_seq: 4500,
                at: Some(1_700_000_000_000),
                duration_ms: 1000,
                user_text: "hello".to_owned(),
                model_calls: 4500,
                tool_calls: 0,
                tool_errors: 0,
                cost: 45.0,
                tokens: Tokens::default(),
                custom_type: None,
            }],
            records,
            children: Vec::new(),
            truncated: None,
        };
        let sz = enforce_trace_payload_cap(&mut payload);
        assert_eq!(payload.truncated, Some(true));
        assert!(sz <= MAX_TRACE_PAYLOAD_BYTES);
        assert_eq!(sz, json_serialized_len(&payload));
        assert!(!payload.records.is_empty());
    }
}
