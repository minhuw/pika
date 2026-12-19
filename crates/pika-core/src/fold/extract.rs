//! Unified zero-DOM streaming JSONL line extractor (`RFC-007` §3.2.2).
//!
//! Handles all line sizes (bytes to 32 MiB) through ONE `&RawValue`-based streaming scanner
//! in flat `<= 4 MiB` RAM, without ever building a full-line `serde_json::Value` DOM tree.

use std::borrow::Cow;

use serde::Deserialize;
use serde::de::{self, MapAccess, Visitor};
use serde_json::Value;
use serde_json::value::RawValue;

use super::herder::extract_herder_line;
use super::parse::{
    COMMAND_CUSTOM_TYPE, ExtractedLine, ExtractedToolCall, FACTS_ARGUMENTS_INLINE_LIMIT,
    FACTS_MAX_LINE_BYTES, FACTS_REWRITE_INLINE_LIMIT, FACTS_TOOL_ARGS_INLINE_LIMIT,
    FACTS_TOOL_CALL_COUNT_INLINE_LIMIT, FOLD_TEXT_INLINE_LIMIT, LINK_CUSTOM_TYPE,
    LineFactPayload, MEMORY_CALLS_TYPE, ParsedUsage, SESSION_KIND_CUSTOM_TYPE,
    SPOKESMAN_CUSTOM_TYPE, SUMMARY_CHARS, SessionLineFact, TEXT_BYTES, TIMING_CUSTOM_TYPE,
    TOOL_CALL_BYTES, TOOL_RESULT_BYTES, TailLineFacts, USER_TEXT_CHARS, append_tool_args_doc,
    build_user_fact, calls_contain_memory_tool, cut_to, encode_tail_facts, int_field,
    is_memory_tool, pricing_state_for, push_doc_draft, session_id_from_file, str_field,
    string_field, strip_marker, usage_tuple_opt,
};
use crate::EngineConfig;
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

fn scan_raw_object(raw: &str) -> Option<Vec<(Cow<'_, str>, &RawValue)>> {
    let mut de = serde_json::Deserializer::from_str(raw);
    let fields = RawObjectFields::deserialize(&mut de).ok()?.0;
    de.end().ok()?;
    Some(fields)
}

fn prepare_lenient_line(raw_line: &str) -> Cow<'_, str> {
    if scan_raw_object(raw_line).is_some() {
        return Cow::Borrowed(raw_line);
    }
    if raw_line.len() <= redact::MAX_DOM_JSON_BYTES
        && let Some(fixed) = replace_lone_surrogates(raw_line)
    {
        return Cow::Owned(fixed);
    }
    Cow::Borrowed(raw_line)
}

fn scan_raw_array(raw: &str) -> Option<Vec<&RawValue>> {
    serde_json::from_str::<Vec<&RawValue>>(raw).ok()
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
    redact::decode_json_string_chunk(inner, &mut pos, &mut out, max_bytes);
    let total_len = if pos >= inner.len() {
        out.len()
    } else {
        redact::json_string_decoded_len(inner)
    };
    Some((out, total_len))
}

fn raw_string_field(
    fields: &[(Cow<'_, str>, &RawValue)],
    key: &str,
    max_bytes: usize,
) -> Option<String> {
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
                        scan.content_size = scan.content_size.saturating_add(
                            redact::json_string_decoded_len(&b[1..b.len() - 1]) as i64,
                        );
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

fn has_nested_memory(msg_fields: &[(Cow<'_, str>, &RawValue)]) -> bool {
    let check_nc = |raw: &RawValue| {
        raw_small_value(raw, RAW_META_MAX_BYTES)
            .is_some_and(|nc| calls_contain_memory_tool(&nc))
    };
    if let Some(details) = raw_field(msg_fields, "details")
        && let Some(df) = scan_raw_object(details.get())
        && let Some(nc) = raw_field(&df, "nestedCalls")
        && check_nc(nc)
    {
        return true;
    }
    raw_field(msg_fields, "nestedCalls").is_some_and(check_nc)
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
    let top = scan_raw_object(&sanitized);
    let fields = top.as_deref().unwrap_or(&[]);

    if kind == PdxStreamKind::HerderJournal {
        return extract_herder_line(
            seq,
            offset,
            wire_len,
            |k, max| raw_string_field(fields, k, max),
            |k| raw_int_field(fields, k),
            |k| raw_time_field(fields, k),
        );
    }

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

    let raw_usage = |fs: &[(Cow<'_, str>, &RawValue)]| {
        raw_field(fs, "usage")
            .and_then(|v| raw_small_value(v, 4096))
            .and_then(|v| ParsedUsage::parse(Some(&v)))
    };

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
                    build_user_fact(
                        &cscan.text_window,
                        cscan.text_truncated,
                        entry_id.as_deref(),
                        ts,
                        &mut doc_drafts,
                        &mut rehydrate_from_raw,
                    )
                }
                Some("assistant") => {
                    let usage = raw_usage(&msg_fields).unwrap_or_default();
                    let provider = raw_string_field(&msg_fields, "provider", 256);
                    let pricing_state = pricing_state_for(provider.as_deref(), &usage);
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
                    if cscan.text_truncated
                        || cscan.text_window.len() > FACTS_ARGUMENTS_INLINE_LIMIT
                    {
                        rehydrate_from_raw = true;
                    }

                    let mut text_for_doc = cscan.text_window.clone();
                    let mut tool_calls = Vec::new();
                    let mut total_args_bytes = 0usize;
                    let mut parsed_tool_doc_bytes = 0usize;
                    let mut tool_doc_inputs: Vec<ToolDocInput> = Vec::new();

                    if let Some(arr_raw) = content_raw.filter(|c| c.get().starts_with('['))
                        && let Some(blocks) = scan_raw_array(arr_raw.get())
                    {
                        let mut tc_ordinal = 0usize;
                        for block in blocks {
                            let Some(bfields) = scan_raw_object(block.get()) else {
                                continue;
                            };
                            if raw_string_field(&bfields, "type", 32).as_deref() != Some("toolCall")
                            {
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
                                let name_str = name.clone().unwrap_or_default();
                                match args_raw {
                                    None => tool_doc_inputs.push(ToolDocInput::Parsed {
                                        part: part_num,
                                        call_id,
                                        name: name_str,
                                        args: Value::Null,
                                    }),
                                    Some(a_raw)
                                        if a_raw.get().len() <= TOOL_CALL_BYTES * 2
                                            && parsed_tool_doc_bytes
                                                .saturating_add(a_raw.get().len())
                                                <= MAX_PARSED_TOOL_DOC_BYTES =>
                                    {
                                        if let Some(val) =
                                            raw_small_value(a_raw, TOOL_CALL_BYTES * 2)
                                        {
                                            parsed_tool_doc_bytes += a_raw.get().len();
                                            tool_doc_inputs.push(ToolDocInput::Parsed {
                                                part: part_num,
                                                call_id,
                                                name: name_str,
                                                args: val,
                                            });
                                        } else {
                                            let mut buf = name_str;
                                            buf.push('\n');
                                            buf.push_str(cut_bytes(a_raw.get(), TOOL_CALL_BYTES));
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
                                        buf.push_str(cut_bytes(a_raw.get(), TOOL_CALL_BYTES));
                                        tool_doc_inputs.push(ToolDocInput::RawWindow {
                                            part: part_num,
                                            call_id,
                                            buf,
                                        });
                                    }
                                }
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

                    // Single sibling-scope redaction across assistant prose + all non-memory tool calls.
                    // Fail-closed (`RFC-009` §3.3): if the scope overflows `MAX_SCOPE_BYTES`,
                    // drop all `doc_drafts` for this line so owner ingest succeeds while zero
                    // unredacted text enters the search index.
                    let scope_ok = {
                        let mut scope = PikaScope::new();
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
                        push_doc_draft(
                            &mut doc_drafts,
                            0,
                            None,
                            SearchKind::Assistant,
                            entry_id.as_deref(),
                            ts,
                            &text_for_doc,
                        );
                        for item in tool_doc_inputs {
                            match item {
                                ToolDocInput::Parsed {
                                    part,
                                    call_id,
                                    mut name,
                                    args,
                                } => {
                                    append_tool_args_doc(&mut name, args);
                                    push_doc_draft(
                                        &mut doc_drafts,
                                        part,
                                        call_id,
                                        SearchKind::ToolCall,
                                        entry_id.as_deref(),
                                        ts,
                                        &name,
                                    );
                                }
                                ToolDocInput::RawWindow { part, call_id, buf } => {
                                    push_doc_draft(
                                        &mut doc_drafts,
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
                    let is_nested_mem = has_nested_memory(&msg_fields);
                    if is_nested_mem {
                        custom_type = Some(MEMORY_CALLS_TYPE.to_owned());
                    }
                    if !tool_name.as_deref().is_some_and(is_memory_tool) && !is_nested_mem {
                        let scrubbed = scrub_text(&cscan.text_window);
                        push_doc_draft(
                            &mut doc_drafts,
                            0,
                            None,
                            SearchKind::ToolResult,
                            entry_id.as_deref(),
                            ts,
                            &scrubbed,
                        );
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
        "usage" => match raw_usage(fields) {
            Some(u) => SessionLineFact::UsageSummary {
                requests: 0,
                tokens: [u.input, u.output, u.cache_read, u.cache_write],
                recorded_cost: u.cost,
                pricing_state: RECORDED as u8,
            },
            None => SessionLineFact::Other,
        },
        "compaction" => SessionLineFact::Compaction {
            usage: usage_tuple_opt(raw_usage(fields)),
            tokens_before: raw_int_field(fields, "tokensBefore"),
        },
        "branch_summary" => SessionLineFact::BranchSummary {
            usage: usage_tuple_opt(raw_usage(fields)),
        },
        "context_edit" => SessionLineFact::ContextEdit,
        "session_info" => {
            let name = raw_string_field(fields, "name", 4096);
            if let Some(n) = &name {
                push_doc_draft(
                    &mut doc_drafts,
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
            custom_type = raw_string_field(fields, "customType", 256);
            let data_raw = raw_field(fields, "data");
            match custom_type.as_deref() {
                Some(SESSION_KIND_CUSTOM_TYPE) => {
                    let k = data_raw.and_then(|d| {
                        scan_raw_object(d.get())
                            .and_then(|df| raw_string_field(&df, "kind", 64))
                            .or_else(|| raw_str_prefix(d, 64).map(|(s, _)| s))
                    });
                    match k.as_deref() {
                        Some(v @ ("agent" | "conversation")) => SessionLineFact::SessionKind {
                            kind: v.to_owned(),
                        },
                        _ => SessionLineFact::Other,
                    }
                }
                Some(LINK_CUSTOM_TYPE) => {
                    if let Some(data) = data_raw
                        .and_then(|d| raw_small_value(d, RAW_META_MAX_BYTES))
                        .filter(Value::is_object)
                    {
                        let herder = data.get("herder").filter(|h| h.is_object());
                        let h = |k: &str| herder.and_then(|h| string_field(h, k));
                        let hi = |k: &str| herder.and_then(|h| int_field(h, k));
                        let parent_file = string_field(&data, "parentSessionFile");
                        let parent_id = string_field(&data, "parentSessionId")
                            .or_else(|| parent_file.as_deref().and_then(session_id_from_file));
                        SessionLineFact::SessionLink {
                            data_json: data.to_string(),
                            kind: string_field(&data, "kind"),
                            parent_session_id: parent_id,
                            parent_session_file: parent_file,
                            parent_tool_call_id: string_field(&data, "parentToolCallId"),
                            agent_id: string_field(&data, "agentId"),
                            parent_agent_id: string_field(&data, "parentAgentId"),
                            workflow_id: string_field(&data, "workflowId"),
                            agent_type: string_field(&data, "agentType"),
                            description: string_field(&data, "description"),
                            herder_run_id: h("runId"),
                            herder_step_key: h("stepKey"),
                            herder_step_id: h("stepId"),
                            herder_role: h("role"),
                            herder_attempt: hi("attempt"),
                            herder_launch: hi("launch"),
                        }
                    } else {
                        SessionLineFact::Other
                    }
                }
                Some(TIMING_CUSTOM_TYPE) => {
                    if let Some(data) = data_raw.and_then(|d| raw_small_value(d, RAW_META_MAX_BYTES)) {
                        let target = str_field(&data, "targetEntryId")
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned);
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
                                Some(Value::String(e)) => Some(e.clone()),
                                Some(_) => return None,
                            };
                            Some((command.to_owned(), kind.to_owned(), extension))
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
                    let df = data_raw
                        .and_then(|d| scan_raw_object(d.get()))
                        .unwrap_or_default();
                    let bare = |k| {
                        raw_string_field(&df, k, 256)
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| bare_model(&s).to_owned())
                    };
                    let target =
                        raw_string_field(&df, "targetEntryId", 256).filter(|s| !s.is_empty());
                    let orig = raw_field(&df, "originalText")
                        .and_then(|v| raw_str_prefix(v, FACTS_REWRITE_INLINE_LIMIT + 1));
                    let rewr = raw_field(&df, "rewrittenText")
                        .and_then(|v| raw_str_prefix(v, FACTS_REWRITE_INLINE_LIMIT + 1));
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
                                original_model: bare("originalModel"),
                                spokesman_model: bare("spokesmanModel"),
                            }
                        }
                        _ => SessionLineFact::Other,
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
                    FACTS_ARGUMENTS_INLINE_LIMIT + 1024,
                );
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

/// Rehydrates oversized arguments/texts from the raw `.jsonl` line when `seal` writes `.pdx`
/// or read assembly folds unsealed tail lines, using the single zero-DOM `&RawValue` scanner.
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
    let Some(top) = scan_raw_object(&sanitized) else {
        return;
    };
    let mut rebuilt_top_ids: Option<Vec<String>> = None;
    match (kind, &mut facts.payload) {
        (
            PdxStreamKind::Session,
            LineFactPayload::Session(SessionLineFact::User { user_text, .. }),
        ) => {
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
                let cscan = scan_raw_content(content_raw, USER_TEXT_CHARS * 4);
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
            let cscan = scan_raw_content(raw_field(&top, "content"), USER_TEXT_CHARS * 4);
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
}
