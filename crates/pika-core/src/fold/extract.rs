use serde_json::Value;

use super::herder::extract_herder_line;
use super::parse::{
    COMMAND_CUSTOM_TYPE, CONTEXT_SNAPSHOT_CUSTOM_TYPE, ExtractedLine, ExtractedToolCall,
    FACTS_ARGUMENTS_INLINE_LIMIT, FACTS_MAX_LINE_BYTES, FACTS_REWRITE_INLINE_LIMIT,
    FACTS_TOOL_ARGS_INLINE_LIMIT, FACTS_TOOL_CALL_COUNT_INLINE_LIMIT, FOLD_TEXT_INLINE_LIMIT,
    LINK_CUSTOM_TYPE, LineFactPayload, MEMORY_CALLS_TYPE, ParsedUsage, SESSION_KIND_CUSTOM_TYPE,
    SPOKESMAN_CUSTOM_TYPE, SUMMARY_CHARS, SessionLineFact, TIMING_CUSTOM_TYPE, TailLineFacts,
    USER_TEXT_CHARS, append_tool_args_doc, build_user_fact, content_size, content_text, cut_to,
    encode_tail_facts, int_field, is_memory_tool, nested_memory, pricing_state_for,
    push_doc_draft, session_id_from_file, str_field, string_field, strip_marker, time_field,
    usage_tuple_opt,
};
use super::streaming::{extract_line_streaming_large, rehydrate_line_facts_streaming_large};
use crate::EngineConfig;
use crate::pdx::PdxStreamKind;
use crate::pricing::RECORDED;
use crate::redact::{self, Scope, scrub_text};
use crate::requests;
use crate::search_seam::{DocDraft, SearchKind};
use crate::util::{bare_model, cut_chars, one_line, parse_json_lenient};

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
            || ["mimeType", "mime_type", "media_type"].iter().any(|k| {
                obj.get(*k)
                    .and_then(Value::as_str)
                    .is_some_and(|t| t.starts_with("image/"))
            });
        if is_image && let Some(data) = obj.get_mut("data") {
            *data = Value::String(String::new());
        }
    }
}

fn cap_fact_text(s: &mut String) {
    *s = cut_chars(s, FOLD_TEXT_INLINE_LIMIT + 1).to_owned();
    if s.len() > 8192 {
        *s = cut_chars(s, 200).to_owned();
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

    push_doc_draft(drafts, 0, None, SearchKind::Assistant, entry_id, ts, &text);

    for (idx, (call, block)) in arguments.into_iter().zip(calls).enumerate() {
        let Ok(part) = u16::try_from(idx + 1) else {
            *overflows += 1;
            continue;
        };
        let Some((mut name, args)) = call else {
            continue;
        };
        append_tool_args_doc(&mut name, args);
        push_doc_draft(
            drafts,
            part,
            string_field(block, "id"),
            SearchKind::ToolCall,
            entry_id,
            ts,
            &name,
        );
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

    if kind == PdxStreamKind::HerderJournal {
        let v = parsed.as_ref().unwrap_or(&empty);
        return extract_herder_line(
            seq,
            offset,
            wire_len,
            |k, _| string_field(v, k),
            |k| int_field(v, k),
            |k| time_field(v, k),
        );
    }

    let mut v_mut = parsed;
    let ty = match v_mut.as_ref() {
        Some(v) => str_field(v, "type").unwrap_or("").to_owned(),
        None => "invalid".to_owned(),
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
                    build_user_fact(
                        &full_text,
                        false,
                        entry_id.as_deref(),
                        ts,
                        &mut doc_drafts,
                        &mut rehydrate_from_raw,
                    )
                }
                Some("assistant") => {
                    let message = v_ref.get("message").unwrap_or(&empty);
                    let usage = ParsedUsage::parse(message.get("usage")).unwrap_or_default();
                    let provider = string_field(message, "provider");
                    let pricing_state = pricing_state_for(provider.as_deref(), &usage);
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
                        let part = u16::try_from(idx + 1).ok();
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
                    if !tool_name.as_deref().is_some_and(is_memory_tool) && !is_nested_mem {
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
                        let raw_text = content_text(msg_content);
                        let scrubbed = scrub_text(&raw_text);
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
                        output_size: size,
                        ts,
                        nested_memory: is_nested_mem,
                    }
                }
                _ => SessionLineFact::Other,
            }
        }
        "usage" => match ParsedUsage::parse(v_ref.get("usage")) {
            Some(u) => SessionLineFact::UsageSummary {
                requests: 0,
                tokens: [u.input, u.output, u.cache_read, u.cache_write],
                recorded_cost: u.cost,
                pricing_state: RECORDED as u8,
            },
            None => SessionLineFact::Other,
        },
        "compaction" => SessionLineFact::Compaction {
            usage: usage_tuple_opt(ParsedUsage::parse(v_ref.get("usage"))),
            tokens_before: v_ref
                .get("tokensBefore")
                .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f.round() as i64))),
        },
        "branch_summary" => SessionLineFact::BranchSummary {
            usage: usage_tuple_opt(ParsedUsage::parse(v_ref.get("usage"))),
        },
        "context_edit" => SessionLineFact::ContextEdit,
        "session_info" => {
            let name = string_field(v_ref, "name");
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
            custom_type = string_field(v_ref, "customType");
            let data = v_ref.get("data").unwrap_or(&empty);
            match custom_type.as_deref() {
                Some(SESSION_KIND_CUSTOM_TYPE) => {
                    match str_field(data, "kind").or_else(|| data.as_str()) {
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
                    match (target, requests::timing(data)) {
                        (Some(target_entry_id), Some(timing_json)) => {
                            let parsed_t = serde_json::from_str::<Value>(&timing_json).ok();
                            let t_i64 =
                                |k| parsed_t.as_ref().and_then(|o| o.get(k)).and_then(Value::as_i64);
                            SessionLineFact::Timing {
                                target_entry_id,
                                timing_json,
                                sent_at: t_i64("sentAt"),
                                first_token_at: t_i64("firstTokenAt"),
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
                Some(CONTEXT_SNAPSHOT_CUSTOM_TYPE) => str_field(data, "hash").map_or(
                    SessionLineFact::Other,
                    |h| SessionLineFact::ContextSnapshot { hash: h.to_owned() },
                ),
                Some(SPOKESMAN_CUSTOM_TYPE) => {
                    let target = data["targetEntryId"].as_str().filter(|s| !s.is_empty());
                    let orig = data["originalText"].as_str().filter(|s| !s.trim().is_empty());
                    let rewr = data["rewrittenText"].as_str().filter(|s| !s.trim().is_empty());
                    let bare = |k: &str| {
                        data[k]
                            .as_str()
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| bare_model(s).to_owned())
                    };
                    match (target, orig, rewr) {
                        (Some(t), Some(o), Some(r)) => {
                            let big = o.len() > FACTS_REWRITE_INLINE_LIMIT
                                || r.len() > FACTS_REWRITE_INLINE_LIMIT;
                            if big {
                                rehydrate_from_raw = true;
                            }
                            SessionLineFact::SpokesmanRewrite {
                                target_entry_id: t.to_owned(),
                                original_text: if big { String::new() } else { o.to_owned() },
                                rewritten_text: if big { String::new() } else { r.to_owned() },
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
        rehydrate_line_facts_streaming_large(kind, raw_line, facts);
        return;
    }
    let Some(parsed) = parse_json_lenient(raw_line).ok().filter(Value::is_object) else {
        return;
    };
    let _ = config;
    let mut rebuilt_top_ids: Option<Vec<String>> = None;
    match (kind, &mut facts.payload) {
        (
            PdxStreamKind::Session,
            LineFactPayload::Session(SessionLineFact::User { user_text, .. }),
        ) => {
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
