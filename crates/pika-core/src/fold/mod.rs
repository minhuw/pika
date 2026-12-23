//! Synchronous line extraction, rollup aggregation, and `Meta::tx` folding for
//! session and Herder journal streams.

mod extract;
mod herder;
mod parse;
mod reducer;
mod rollup;
mod session;
mod state;

#[cfg(test)]
mod tests;

pub use extract::{
    extract_line, for_each_array_elem, for_each_obj_field, raw_str_prefix_str,
    rehydrate_line_facts_for_pdx,
};
pub use herder::fold_herder_lines;
pub use parse::{
    ARENA_AGENT_TYPE, ARENA_CALLS_TYPE, ARENA_CUSTOM_TYPE, ARENA_READY_CUSTOM_TYPE,
    ARENA_TOOL_NAMES, COMMAND_CUSTOM_TYPE, CONTEXT_SNAPSHOT_CUSTOM_TYPE, DAY_MS, ExtractedLine,
    ExtractedToolCall, FACTS_ARGUMENTS_INLINE_LIMIT, FACTS_MAX_LINE_BYTES,
    FACTS_REWRITE_INLINE_LIMIT, FACTS_TOOL_ARGS_INLINE_LIMIT, FACTS_TOOL_CALL_COUNT_INLINE_LIMIT,
    FOLD_TEXT_INLINE_LIMIT, HerderLineFact, HerderStepFact, LINK_CUSTOM_TYPE, LineFactPayload,
    MARK_END, MARK_START, MAX_ASSISTANT_TOOL_CALLS_JSON_BYTES, MAX_ASSISTANT_TOOL_CALLS_PER_LINE,
    MAX_ENTRY_DOC_DRAFTS_JSON_BYTES, MAX_MEMORY_TOOL_CALLS_PER_LINE, MAX_PDX_LINE_TOOL_ARGS_BYTES,
    MAX_PDX_SEGMENT_ERROR_BYTES, MAX_PDX_SEGMENT_SPOKESMAN_BYTES,
    MAX_PDX_SEGMENT_TOOL_ARGS_BYTES, MAX_PDX_SEGMENT_TOOL_CALLS, MEMORY_CALLS_TYPE,
    MEMORY_CUSTOM_TYPE, MEMORY_DREAM_AGENT_TYPE, MEMORY_TOOL_NAMES, PDX_EXCESS_ERROR_CUT_BYTES,
    ParsedUsage, PrivateTool, ROOM_MEMORY_CUSTOM_TYPE, SESSION_KIND_CUSTOM_TYPE,
    SPOKESMAN_CUSTOM_TYPE, SUMMARY_CHARS, SessionLineFact, TEXT_BYTES, TIMING_CUSTOM_TYPE,
    TITLE_CHARS, TOOL_CALL_BYTES, TOOL_RESULT_BYTES, TailLineFacts, USER_TEXT_CHARS, content_size,
    content_text, decode_tail_facts, encode_tail_facts, int_field, is_arena_tool, is_memory_tool,
    is_private_tool, nested_memory, nested_private_tool, session_id_from_file, str_field,
    string_field, time_field, utc_day_ms,
};
pub use reducer::{
    SessionReduced, SessionReducer, SessionTurnState, TurnSpillMode,
    extract_assistant_trace_facts, tool_summary_from_json, tool_summary_from_value,
};
pub use rollup::{
    MAX_PRICED_CALLS_PER_CHUNK, MAX_PRICED_CALLS_RAW_BYTES, OUTCOME_ABORTED, OUTCOME_COMPLETED,
    OUTCOME_FAILED, OUTCOME_UNKNOWN, PricedCallTuple, SessionDayAgg, call_outcome,
    compute_timing_metrics, decode_priced_call_tuples, decode_priced_calls_chunk,
    encode_priced_call_tuples, encode_priced_calls_chunk, for_each_priced_call_in_chunk,
    pack_priced_calls_chunks, peek_priced_calls_count, plausible_timing_val,
    priced_call_tuple_raw_len,
};
pub use session::{
    fold_session_lines, fold_session_lines_with_prices, retract_dream_subtree,
    retract_unsearchable_subtree,
};
pub use state::{
    FoldState, compute_herder_project_key, compute_herder_repo, compute_session_kind,
    compute_session_project, compute_session_project_for_kind, compute_session_project_key,
    compute_session_repository, refresh_stream_meta,
};
