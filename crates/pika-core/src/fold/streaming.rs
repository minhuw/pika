use std::borrow::Cow;

use serde::Deserialize;
use serde::de::{self, MapAccess, Visitor};
use serde_json::Value;
use serde_json::value::RawValue;

use super::herder::extract_herder_line;
use super::parse::{
    CONTEXT_SNAPSHOT_CUSTOM_TYPE, ExtractedLine, ExtractedToolCall, FACTS_ARGUMENTS_INLINE_LIMIT,
    FACTS_TOOL_ARGS_INLINE_LIMIT, FACTS_TOOL_CALL_COUNT_INLINE_LIMIT, FOLD_TEXT_INLINE_LIMIT,
    LineFactPayload, MEMORY_CALLS_TYPE, ParsedUsage, SESSION_KIND_CUSTOM_TYPE,
    SPOKESMAN_CUSTOM_TYPE, SUMMARY_CHARS, SessionLineFact, TEXT_BYTES, TOOL_CALL_BYTES,
    TOOL_RESULT_BYTES, TailLineFacts, USER_TEXT_CHARS, append_tool_args_doc, build_user_fact,
    calls_contain_memory_tool, cut_to, is_memory_tool, pricing_state_for, push_doc_draft,
    strip_marker, usage_tuple_opt,
};
use crate::pdx::PdxStreamKind;
use crate::pricing::RECORDED;
use crate::redact::{Scope, scrub_text};
use crate::search_seam::{DocDraft, SearchKind};
use crate::util::{bare_model, cut_bytes, cut_chars, one_line, parse_iso_ms, parse_json_lenient};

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

fn scan_raw_object(raw: &str) -> Option<Vec<(Cow<'_, str>, &RawValue)>> {
    let mut de = serde_json::Deserializer::from_str(raw);
    RawObjectFields::deserialize(&mut de).ok().map(|f| f.0)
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
    crate::redact::decode_json_string_chunk(inner, &mut pos, &mut out, max_bytes);
    let total_len = if pos >= inner.len() {
        out.len()
    } else {
        crate::redact::json_string_decoded_len(inner)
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
                            crate::redact::json_string_decoded_len(&b[1..b.len() - 1]) as i64,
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

pub(super) fn extract_line_streaming_large(
    kind: PdxStreamKind,
    seq: u32,
    offset: u64,
    raw_line: &str,
) -> ExtractedLine {
    let wire_len = u32::try_from(raw_line.len().saturating_add(1)).unwrap_or(u32::MAX);
    let top = scan_raw_object(raw_line);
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
                                let mut doc_buf = name.clone().unwrap_or_default();
                                if let Some(a_raw) = args_raw {
                                    if let Some(val) = raw_small_value(a_raw, TOOL_CALL_BYTES * 2) {
                                        append_tool_args_doc(&mut doc_buf, val);
                                    } else {
                                        doc_buf.push('\n');
                                        doc_buf.push_str(cut_bytes(a_raw.get(), TOOL_CALL_BYTES));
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

                    push_doc_draft(
                        &mut doc_drafts,
                        0,
                        None,
                        SearchKind::Assistant,
                        entry_id.as_deref(),
                        ts,
                        &text_for_doc,
                    );
                    for (part_num, call_id, doc_text) in tool_doc_inputs {
                        push_doc_draft(
                            &mut doc_drafts,
                            part_num,
                            call_id,
                            SearchKind::ToolCall,
                            entry_id.as_deref(),
                            ts,
                            &doc_text,
                        );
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
                            d.get("nestedCalls").is_some_and(calls_contain_memory_tool)
                        })
                        || raw_field(&msg_fields, "nestedCalls")
                            .and_then(|nc| raw_small_value(nc, RAW_META_MAX_BYTES))
                            .is_some_and(|nc| calls_contain_memory_tool(&nc));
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
                Some(CONTEXT_SNAPSHOT_CUSTOM_TYPE) => raw_field(fields, "data")
                    .and_then(|d| scan_raw_object(d.get()))
                    .and_then(|df| raw_string_field(&df, "hash", 256))
                    .map_or(SessionLineFact::Other, |hash| {
                        SessionLineFact::ContextSnapshot { hash }
                    }),
                Some(SPOKESMAN_CUSTOM_TYPE) => {
                    let df = raw_field(fields, "data")
                        .and_then(|d| scan_raw_object(d.get()))
                        .unwrap_or_default();
                    let bare = |k| {
                        raw_string_field(&df, k, 256)
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| bare_model(&s).to_owned())
                    };
                    match raw_string_field(&df, "targetEntryId", 256).filter(|s| !s.is_empty()) {
                        Some(t) => {
                            rehydrate_from_raw = true;
                            SessionLineFact::SpokesmanRewrite {
                                target_entry_id: t,
                                original_text: String::new(),
                                rewritten_text: String::new(),
                                original_model: bare("originalModel"),
                                spokesman_model: bare("spokesmanModel"),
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

    ExtractedLine {
        facts: TailLineFacts {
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
        },
        assistant_tool_calls,
        doc_drafts,
        tool_call_part_overflows,
    }
}

pub(super) fn rehydrate_line_facts_streaming_large(
    kind: PdxStreamKind,
    raw_line: &str,
    facts: &mut TailLineFacts,
) {
    let Some(top) = scan_raw_object(raw_line) else {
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
}
