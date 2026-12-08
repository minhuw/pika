use std::collections::{HashMap, HashSet};
use std::io::Write;

use flate2::Compression;
use flate2::write::GzEncoder;
use pika_core::EngineConfig;
use pika_core::catalog::{SETTING_CATALOG_REV, get_blob_setting, get_u64_setting};
use pika_core::fold::{SUMMARY_CHARS, TITLE_CHARS, USER_TEXT_CHARS, content_text, is_memory_tool};
use pika_core::pdx::PdxAssistantFact;
use pika_core::read_pin::{
    PublicTrace, PublicTraceChild, PublicTraceRecord, PublicTraceTurn, ReadPin, ReadScope,
    redact_and_finish_public_trace,
};
use pika_core::requests::{FIRST_TOKEN_KINDS, MAX_TIME_MS};
use pika_core::traits::{Clock, Meta, Objects, SqlVal, ZstdCodec};
use pika_core::util::{
    cut_chars, one_line as trace_one_line, parse_json_lenient, sha256_hex,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::platform::IsolateCaps;

use super::assembly::{
    AssemblyEnv, SessionAssembly, assemble_session_data_from_pin, build_assistant_entry_targets,
    compute_turn_cost, trace_arguments_summary,
};
use super::{
    ReadError, acquire_session_pin_with_priced_tx, is_row_visible_in_scope,
    load_published_projects_tx, set_opt,
};

const TIMING_BEFORE_MS: i64 = 60_000;
const TIMING_AFTER_MS: i64 = 1_000;
const MAX_DURATION_MS: f64 = 7.0 * 24.0 * 3600.0 * 1000.0;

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

/// Serializable child session summary tuple used by `TracePlanSnapshot` for `EdgeWorker` split-RPC trace reads.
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
    pub data: Option<Value>,
}

/// Compact `< 128 KiB` SQLite metadata snapshot collected inside `PikaDO` so `EdgeWorker`
/// can execute `handle_session_trace_with_plan` directly against R2 (`ZERO` R2 calls in `PikaDO`).
#[derive(Clone, Debug)]
pub struct TracePlanSnapshot {
    pub pin: ReadPin,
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
        #[serde(skip)]
        pt_idx: usize,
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
        #[serde(skip)]
        pt_idx: usize,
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

fn parse_trace_timing(
    timing_json: Option<&str>,
    start: Option<i64>,
    end: Option<i64>,
) -> (Option<i64>, Option<i64>, Option<i64>, Option<String>) {
    let Some(raw) = timing_json else {
        return (None, None, None, None);
    };
    let Ok(v) = serde_json::from_str::<Value>(raw) else {
        return (None, None, None, None);
    };
    let ok_time = |k: &str| {
        v.get(k).and_then(Value::as_i64).filter(|&t| {
            (0..=MAX_TIME_MS).contains(&t)
                && start.is_none_or(|s| t >= s - TIMING_BEFORE_MS)
                && end.is_none_or(|e| t <= e + TIMING_AFTER_MS)
        })
    };
    let first_token = v
        .get("firstToken")
        .and_then(Value::as_str)
        .filter(|k| FIRST_TOKEN_KINDS.contains(k))
        .map(str::to_owned);
    (
        ok_time("sentAt"),
        ok_time("responseAt"),
        ok_time("firstTokenAt"),
        first_token,
    )
}

fn trace_assistant_facts(line: &str) -> (Option<String>, bool, Option<f64>) {
    let Ok(v) = serde_json::from_str::<Value>(line).or_else(|_| parse_json_lenient(line)) else {
        return (None, false, None);
    };
    let msg = v.get("message");
    let mut text = None;
    let mut thinking = false;
    if let Some(content) = msg.and_then(|m| m.get("content")) {
        if let Some(s) = content.as_str() {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                text = Some(trimmed.to_owned());
            }
        } else if let Some(arr) = content.as_array() {
            let mut texts = Vec::new();
            for item in arr {
                let kind = item.get("type").and_then(Value::as_str);
                if kind == Some("thinking") {
                    thinking = true;
                } else if kind == Some("text")
                    && let Some(t) = item.get("text").and_then(Value::as_str)
                    && !t.trim().is_empty()
                {
                    texts.push(t.trim().to_owned());
                }
            }
            if !texts.is_empty() {
                text = Some(texts.join("\n"));
            }
        }
    }
    if text.is_none() {
        let ct = content_text(
            msg.and_then(|m| m.get("content"))
                .or_else(|| v.get("content")),
        );
        if !ct.trim().is_empty() {
            text = Some(ct.trim().to_owned());
        }
    }
    let duration_ms = msg
        .and_then(|m| m.get("usage"))
        .and_then(|u| u.get("durationMs").or_else(|| u.get("duration_ms")))
        .and_then(Value::as_f64)
        .filter(|&d| d.is_finite() && (0.0..=MAX_DURATION_MS).contains(&d));
    (text, thinking, duration_ms)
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
        let child_rows = tx.query(
            "SELECT s.sid, s.id, s.project, sl.parent_tool_call_id, sl.agent_type, sl.description, \
             sl.kind, s.started_at, s.last_at, s.entry_count, s.input, s.output, \
             s.cache_read, s.cache_write, s.cost, s.title, sl.data, s.project_key \
             FROM session_links sl JOIN sessions s ON s.sid = sl.sid \
             WHERE sl.parent_session_id = ?1 \
             ORDER BY s.started_at IS NULL, s.started_at, s.id \
             LIMIT 500",
            &[SqlVal::Text(session_id.to_owned())],
        )?;
        let mut children = Vec::new();
        for r in child_rows {
            let c_sid = r.get_i64(0)?;
            let c_id = r.get_str(1)?.to_owned();
            let c_proj = r.get_opt_str(2)?;
            let c_pkey = r.get_opt_str(17)?;
            if !is_row_visible_in_scope(tx, &published, c_sid, &c_id, c_pkey, c_proj, scope)? {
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
                data: r
                    .get_opt_str(16)?
                    .and_then(|s| serde_json::from_str::<Value>(s).ok()),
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

fn build_trace_payload(
    session_id: &str,
    started_at: Option<i64>,
    last_at: Option<i64>,
    children: Vec<TraceChildSnapshot>,
    asm: SessionAssembly,
    redact: bool,
) -> Value {
    let SessionAssembly {
        pin,
        entries,
        ordered_turns,
        model_calls,
        ordered_tool_calls,
        usage_events,
        spokesman_rewrites,
        owner_trace,
        call_costs,
        raw_by_seq,
    } = asm;

    let entry_targets = build_assistant_entry_targets(&entries);
    let mut spokesman_by_seq: HashMap<u32, i64> = HashMap::new();
    for rw in &spokesman_rewrites {
        if !rw.original_text.trim().is_empty()
            && !rw.rewritten_text.trim().is_empty()
            && let Some(Some(target_seq)) = entry_targets.get(rw.target_entry_id.as_str())
        {
            spokesman_by_seq.insert(*target_seq, i64::from(rw.seq));
        }
    }

    let model_seq_set: HashSet<u32> = model_calls.iter().map(|m| m.seq).collect();
    let owner_facts_map: HashMap<u32, &PdxAssistantFact> = owner_trace
        .assistant_facts
        .iter()
        .map(|af| (af.seq, af))
        .collect();
    let compaction_tokens_map: HashMap<u32, Option<i64>> = owner_trace
        .compaction_tokens
        .iter()
        .map(|ct| (ct.seq, ct.tokens_before))
        .collect();
    let tool_summary_map: HashMap<&str, &str> = owner_trace
        .tool_summaries
        .iter()
        .map(|ts| (ts.call_id.as_str(), ts.summary_160.as_str()))
        .collect();

    let mut calls_per_seq: HashMap<u32, i64> = HashMap::new();
    for tc in &ordered_tool_calls {
        if let Some(cs) = tc.call_seq {
            *calls_per_seq.entry(cs).or_default() += 1;
        }
    }

    let mut child_of: HashMap<&str, &str> = HashMap::new();
    for c in &children {
        if let Some(ref cid) = c.parent_tool_call_id {
            child_of.entry(cid.as_str()).or_insert(c.id.as_str());
        }
    }

    let mut pt_turns: Vec<PublicTraceTurn> = ordered_turns
        .iter()
        .map(|t| PublicTraceTurn {
            user_text: t.user_text.clone(),
            custom_type: t.start_custom_type.clone(),
            reports: None,
        })
        .collect();

    let mut position: HashMap<String, usize> = HashMap::new();
    for e in &entries {
        for (idx, cid) in e.tool_call_ids.iter().enumerate() {
            position.insert(cid.clone(), idx + 1);
        }
    }

    let mut pt_records: Vec<PublicTraceRecord> = Vec::new();
    let mut rec_meta: Vec<(i64, usize, RecKind)> = Vec::new();

    for tc in &ordered_tool_calls {
        let Some(seq) = tc.call_seq.or(tc.result_seq) else {
            continue;
        };
        let is_mem = tc.name.as_deref().is_some_and(is_memory_tool)
            || pin.memory_calls.contains(&tc.call_id);
        let summary = if redact {
            String::new()
        } else if let Some(s) = tool_summary_map.get(tc.call_id.as_str()) {
            (*s).to_owned()
        } else {
            tc.arguments
                .as_deref()
                .map(|a| trace_arguments_summary(tc.name.as_deref().unwrap_or(""), a))
                .unwrap_or_default()
        };
        let arguments = if redact && !is_mem {
            tc.arguments
                .as_deref()
                .and_then(|a| parse_json_lenient(a).ok())
        } else {
            None
        };
        let pt_idx = pt_records.len();
        pt_records.push(PublicTraceRecord::Tool {
            name: tc.name.clone(),
            call_id: tc.call_id.clone(),
            arguments,
            summary: summary.clone(),
        });
        let rank = position.get(&tc.call_id).copied().unwrap_or(usize::MAX);
        rec_meta.push((
            i64::from(seq),
            rank,
            RecKind::Tool {
                seq: i64::from(seq),
                result_seq: tc.result_seq.map(i64::from),
                turn: tc.turn.map(i64::from),
                call_id: tc.call_id.clone(),
                name: tc.name.clone(),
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
                child_session_id: child_of.get(tc.call_id.as_str()).map(|s| (*s).to_owned()),
                pt_idx,
            },
        ));
    }

    for mc in &model_calls {
        let (text, thinking, duration_ms) = if redact {
            raw_by_seq
                .get(&mc.seq)
                .map(|l| trace_assistant_facts(l))
                .unwrap_or((None, false, None))
        } else if let Some(af) = owner_facts_map.get(&mc.seq) {
            (af.summary_160.clone(), af.thinking, af.duration_ms)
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
        let pt_idx = pt_records.len();
        pt_records.push(PublicTraceRecord::Llm {
            text: text.clone(),
            error: mc.error_message.clone(),
        });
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
                model: mc.model.clone(),
                stop_reason: mc.stop_reason.clone(),
                error: mc.error_message.clone(),
                input: mc.tokens[0],
                output: mc.tokens[1],
                cache_read: mc.tokens[2],
                cache_write: mc.tokens[3],
                cost,
                request_id: if redact { None } else { mc.request_id.clone() },
                text,
                thinking: thinking.then_some(true),
                tool_calls: calls_per_seq.get(&mc.seq).copied().unwrap_or(0),
                spokesman_seq: spokesman_by_seq.get(&mc.seq).copied(),
                pt_idx,
            },
        ));
    }

    for e in &entries {
        if e.entry_type == "compaction" {
            let tb = compaction_tokens_map
                .get(&e.seq)
                .copied()
                .flatten()
                .or_else(|| {
                    raw_by_seq.get(&e.seq).and_then(|l| {
                        parse_json_lenient(l)
                            .ok()
                            .and_then(|v| v.get("tokensBefore").and_then(Value::as_i64))
                    })
                });
            rec_meta.push((
                i64::from(e.seq),
                0,
                RecKind::Compaction {
                    seq: i64::from(e.seq),
                    turn: e.turn.map(i64::from),
                    at: e.ts,
                    tokens_before: tb,
                },
            ));
        } else if e.entry_type == "branch_summary" {
            rec_meta.push((
                i64::from(e.seq),
                0,
                RecKind::BranchSummary {
                    seq: i64::from(e.seq),
                    turn: e.turn.map(i64::from),
                    at: e.ts,
                },
            ));
        }
    }

    rec_meta.sort_by_key(|(seq, rank, _)| (*seq, *rank));

    let mut pt_children: Vec<PublicTraceChild> = children
        .iter()
        .map(|c| PublicTraceChild {
            description: c.description.clone(),
            title: c.title.clone(),
        })
        .collect();

    if redact {
        let mut pt = PublicTrace {
            turns: pt_turns,
            records: pt_records,
            children: pt_children,
        };
        redact_and_finish_public_trace(&mut pt, &pin.memory_calls);
        pt_turns = pt.turns;
        pt_records = pt.records;
        pt_children = pt.children;
    }

    let turns_json: Vec<Value> = ordered_turns
        .iter()
        .zip(pt_turns)
        .map(|(pt, pub_t)| {
            let cost = compute_turn_cost(pt, &model_calls, &usage_events, &model_seq_set, &call_costs);
            let user_text = if redact {
                pub_t.user_text
            } else {
                cut_chars(&pt.user_text, USER_TEXT_CHARS).to_owned()
            };
            let mut obj = json!({
                "index": i64::from(pt.idx),
                "startSeq": i64::from(pt.start_seq),
                "endSeq": i64::from(pt.end_seq),
                "durationMs": pt.duration_ms,
                "userText": user_text,
                "modelCalls": i64::from(pt.model_calls),
                "toolCalls": i64::from(pt.tool_calls),
                "toolErrors": i64::from(pt.tool_errors),
                "cost": cost,
                "tokens": {
                    "input": pt.tokens[0],
                    "output": pt.tokens[1],
                    "cacheRead": pt.tokens[2],
                    "cacheWrite": pt.tokens[3],
                },
            });
            set_opt(&mut obj, "at", pt.at);
            set_opt(&mut obj, "customType", pt.start_custom_type.as_deref());
            set_opt(&mut obj, "reports", pub_t.reports);
            obj
        })
        .collect();

    let records_json: Vec<RecKind> = rec_meta
        .into_iter()
        .map(|(_, _, mut kind)| {
            match &mut kind {
                RecKind::Tool {
                    summary, pt_idx, ..
                } => {
                    *summary = if redact {
                        match pt_records.get(*pt_idx) {
                            Some(PublicTraceRecord::Tool { summary: s, .. }) => s.clone(),
                            _ => String::new(),
                        }
                    } else {
                        cut_chars(summary, SUMMARY_CHARS).to_owned()
                    };
                }
                RecKind::Llm {
                    text,
                    error,
                    pt_idx,
                    ..
                } => {
                    if redact {
                        if let Some(PublicTraceRecord::Llm { text: t, error: e }) =
                            pt_records.get(*pt_idx)
                        {
                            *text = t.clone();
                            *error = e.clone();
                        }
                    } else {
                        *text = text
                            .take()
                            .map(|t| cut_chars(&trace_one_line(&t), SUMMARY_CHARS).to_owned());
                    }
                }
                RecKind::Compaction { .. } | RecKind::BranchSummary { .. } => {}
            }
            kind
        })
        .collect();

    let children_json: Vec<Value> = children
        .into_iter()
        .zip(pt_children)
        .map(|(c, pt_c)| {
            let desc = if redact { pt_c.description } else { c.description };
            let title = if redact {
                pt_c.title
            } else {
                cut_chars(&c.title, TITLE_CHARS).to_owned()
            };
            let mut obj = json!({
                "sessionId": c.id,
                "kind": c.kind,
                "entryCount": c.entry_count,
                "tokens": {
                    "input": c.tokens[0],
                    "output": c.tokens[1],
                    "cacheRead": c.tokens[2],
                    "cacheWrite": c.tokens[3],
                },
                "cost": c.cost,
                "title": title,
            });
            set_opt(&mut obj, "parentToolCallId", c.parent_tool_call_id);
            set_opt(&mut obj, "agentType", c.agent_type);
            set_opt(&mut obj, "description", desc);
            set_opt(&mut obj, "startedAt", c.started_at);
            set_opt(&mut obj, "lastAt", c.last_at);
            if !redact
                && let Some(data) = c.data
                && let Some(sa) = data.get("superagent")
            {
                obj["ticket"] = sa.clone();
            }
            obj
        })
        .collect();

    let mut payload = json!({
        "sessionId": session_id,
        "turns": turns_json,
        "records": records_json,
        "children": children_json,
    });
    set_opt(&mut payload, "startedAt", started_at);
    set_opt(&mut payload, "lastAt", last_at);
    payload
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
pub async fn handle_session_trace_with_plan<M: Meta, O: Objects>(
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
    let asm = assemble_session_data_from_pin(&env, pin, &priced_chunks, redact).await?;
    let payload = build_trace_payload(session_id, started_at, last_at, children, asm, redact);

    let raw_bytes =
        serde_json::to_vec(&payload).map_err(|_| ReadError::new(500, "internal_error"))?;
    if wants_gzip {
        let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(&raw_bytes)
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

    Ok(TraceResponse {
        status: 200,
        etag: (scope == ReadScope::Owner).then_some(etag_val),
        cache_control: (scope == ReadScope::Owner).then_some("no-cache"),
        vary_accept_encoding: scope == ReadScope::Owner,
        gzip_encoded: false,
        body: raw_bytes,
    })
}
