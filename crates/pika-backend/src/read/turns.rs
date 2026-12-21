use std::collections::HashMap;
use std::io::Write;

use pika_core::EngineConfig;
use pika_core::fold::{USER_TEXT_CHARS, for_each_obj_field};
use pika_core::mem_cap::MemPermit;
use pika_core::pjl::PjlFooter;
use pika_core::pjl_cursor::read_pinned_single_line_owned;
use pika_core::read_pin::{ReadPin, ReadPinMeta, ReadScope};
use pika_core::redact::json::{decode_json_string_chunk, write_json_quoted};
use pika_core::redact::{PikaScope, PlainTextJsonEscapeCursor};
use pika_core::traits::{Clock, Meta, Objects, ZstdCodec};
use pika_core::util::{cut_chars, format_iso_ms};
use pika_core::CoreError;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::platform::IsolateCaps;

use super::assembly::{
    AssemblyEnv, SpokesmanSlot, TurnCandidate, TurnsAssemblyMode, assemble_turns_window,
    read_pinned_lines_batched, stream_content_text_chunks,
};
use super::sessions::{SessionSummary, load_session_summary_for_updates};
use super::{
    Page, ReadError, Tokens, acquire_session_pin_with_priced_tx, bad_read, cursor_int,
    decode_cursor, encode_cursor, map_mem_pool_err,
};

pub(crate) const SPOKESMAN_MARKER: &str = "<!-- spokesman:rewritten -->\n";
const DEFAULT_TURNS_LIMIT: i64 = 100;
const MAX_TURNS_LIMIT: i64 = 500;
const UPDATES_TURN_CAP: usize = 50;
/// Whole-response byte budget for `/turns` and `/updates` (`8 MiB`, `RFC-009` §6.1 `4A.5`).
pub const MAX_TURNS_PAGE_BYTES: usize = 8 * 1024 * 1024;
/// Maximum Phase-1 hydration cache across turns (`4 MiB`).
const MAX_TURNS_HYDRATION_CACHE_BYTES: usize = 4 * 1024 * 1024;
/// Maximum single hydrated field cached between Phase 1 and Phase 2 (`256 KiB`).
const MAX_CACHED_FIELD_BYTES: usize = 256 * 1024;
/// Post-redaction field cap for spokesman texts when spilling huge rewrites (`256 KiB`).
const MAX_SPOKESMAN_FIELD_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpokesmanResponse {
    pub seq: i64,
    pub target_seq: i64,
    pub original_text: String,
    pub rewritten_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spokesman_model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub index: i64,
    pub start_seq: i64,
    pub end_seq: i64,
    pub user_text: String,
    pub at: Option<String>,
    pub duration_ms: i64,
    pub model_calls: i64,
    pub tool_calls: i64,
    pub tool_errors: i64,
    pub cost: f64,
    pub tokens: Tokens,
    pub final_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spokesman: Option<SpokesmanResponse>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_type: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Updates {
    pub last_seq: i64,
    pub last_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<SessionSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turns: Option<Vec<Turn>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Debug, Clone, Default)]
pub struct TurnsQuery {
    pub limit: Option<i64>,
    pub cursor: Option<String>,
    pub from: Option<i64>,
}

pub fn validate_turns_query(query: &TurnsQuery) -> Result<(), ReadError> {
    parse_turns_query(query).map(|_| ())
}

pub(crate) fn parse_turns_query(query: &TurnsQuery) -> Result<(i64, Option<i64>), ReadError> {
    let has_cursor = query.cursor.as_deref().is_some_and(|s| !s.is_empty());
    if query.from.is_some() && has_cursor {
        return Err(bad_read("from and cursor are mutually exclusive"));
    }
    let limit = query
        .limit
        .unwrap_or(DEFAULT_TURNS_LIMIT)
        .clamp(1, MAX_TURNS_LIMIT);
    let after_idx = if let Some(from) = query.from {
        if from < 0 {
            return Err(bad_read("from must be >= 0"));
        }
        (from > 0).then_some(from - 1)
    } else if has_cursor {
        let cur = query.cursor.as_deref().unwrap_or("");
        Some(cursor_int(&decode_cursor(cur)?, 0)?)
    } else {
        None
    };
    Ok((limit, after_idx))
}

/// Zero-allocation extraction of full `message.content` (or top-level `content`) text from a raw
/// `.pjl` JSON line (never calls `rehydrate_line_facts_for_pdx` / never pre-cuts before redaction).
fn extract_message_content_text(raw_line: &str, strip_spokesman_marker: bool) -> String {
    let mut msg_raw: Option<&str> = None;
    let mut top_content: Option<&str> = None;
    let _ = for_each_obj_field(raw_line, |k, v| match k {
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
    if strip_spokesman_marker
        && let Some(rest) = out.strip_prefix(SPOKESMAN_MARKER)
    {
        return rest.to_owned();
    }
    out
}

/// Zero-allocation extraction of `("originalText", "rewrittenText")` from a raw `spokesman-rewrite`
/// `.pjl` line (`"data": { "originalText": ..., "rewrittenText": ... }`).
fn extract_spokesman_texts(raw_line: &str) -> Option<(String, String)> {
    let mut data_raw: Option<&str> = None;
    let _ = for_each_obj_field(raw_line, |k, v| {
        if k == "data" {
            data_raw = Some(v);
        }
    });
    let data = data_raw?;
    let mut orig_raw: Option<&str> = None;
    let mut rew_raw: Option<&str> = None;
    let _ = for_each_obj_field(data, |k, v| match k {
        "originalText" => orig_raw = Some(v),
        "rewrittenText" => rew_raw = Some(v),
        _ => {}
    });
    let decode_full = |raw_opt: Option<&str>| -> String {
        let Some(r) = raw_opt.map(str::trim) else {
            return String::new();
        };
        if !(r.starts_with('"') && r.len() >= 2 && r.ends_with('"')) {
            return String::new();
        }
        let inner = &r[1..r.len() - 1];
        let mut p = 0usize;
        let mut out = String::with_capacity(inner.len().min(64 * 1024));
        decode_json_string_chunk(inner.as_bytes(), &mut p, &mut out, usize::MAX);
        out
    };
    let orig = decode_full(orig_raw);
    let rew = decode_full(rew_raw);
    if orig.trim().is_empty() || rew.trim().is_empty() {
        return None;
    }
    Some((orig, rew))
}

fn spill_off_bounds(pin: &ReadPin, seq: u32, offset: Option<u64>, wire_len: u32) -> Option<(u64, u64)> {
    if let Some(off) = offset
        && (off > 0 || wire_len > 0)
    {
        let end = off.saturating_add(u64::from(wire_len.max(1)));
        Some((off, end))
    } else if seq < pin.sealed_seq {
        Some((0, pin.sealed_len))
    } else {
        None
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum CacheFieldKey {
    User(u32),
    Final(u32),
    SpokesmanOrig(u32),
    SpokesmanRew(u32),
}

#[derive(Clone, Debug)]
struct SelectedTurn {
    cand: TurnCandidate,
    has_valid_spokesman: bool,
}

enum StreamEnvelope {
    Turns {
        has_more_by_limit: bool,
        hit_byte_budget: bool,
    },
    Updates {
        last_seq: i64,
        last_at: Option<String>,
        summary_json: Vec<u8>,
        truncated: bool,
        empty_noop: bool,
    },
}

enum TurnEmitStage {
    Header,
    TurnStart(usize),
    UserText {
        idx: usize,
        buf: String,
        cursor: PlainTextJsonEscapeCursor,
    },
    MidFields(usize),
    FinalText {
        idx: usize,
        buf: String,
        cursor: PlainTextJsonEscapeCursor,
    },
    SpokesmanStart(usize),
    SpokesmanOrig {
        idx: usize,
        buf: String,
        cursor: PlainTextJsonEscapeCursor,
    },
    SpokesmanMid(usize),
    SpokesmanRew {
        idx: usize,
        buf: String,
        cursor: PlainTextJsonEscapeCursor,
    },
    TurnEnd(usize),
    Footer,
    Done,
}

/// Owned lazy chunked streaming state for `/turns` and `/updates` (`RFC-009` §6.1 `4A.5`):
/// - Phase 1 (pre-`200`) already ran window assembly, incremental spill hydration up to `8 MiB`,
///   and fail-closed page-scoped `PikaScope` discovery (`503 scope_limit_exceeded` BEFORE `200`).
/// - Phase 2 holds `MemPermit` until EOF and streams one turn & one field at a time through
///   `PlainTextJsonEscapeCursor` (`<= 64 KiB` pulls on Edge `wasm32`)!
pub struct PreparedTurnsStream<M, O, Z, C> {
    pin: ReadPin,
    meta: M,
    objs: O,
    codec: Z,
    clock: C,
    permit: MemPermit,
    scope: PikaScope<'static>,
    redact: bool,
    selected: Vec<SelectedTurn>,
    cache: HashMap<CacheFieldKey, String>,
    /// Carries the already-parsed `rewrittenText` from `SpokesmanStart` to `SpokesmanMid` so
    /// uncached/spilled spokesman lines are never fetched & decompressed twice.
    pending_spokesman_rew: Option<(u32, String)>,
    envelope: StreamEnvelope,
    stage: TurnEmitStage,
    emitted_bytes: usize,
    emitted_turns: usize,
    last_emitted_turn_idx: Option<i64>,
    pass2_hit_budget: bool,
}

impl<M, O, Z, C> PreparedTurnsStream<M, O, Z, C>
where
    M: ReadPinMeta,
    O: Objects,
    Z: ZstdCodec,
    C: Clock,
{
    async fn load_user_text(&mut self, idx: usize) -> Result<String, ReadError> {
        let tidx = self.selected[idx].cand.turn.idx;
        let raw = if let Some(s) = self.cache.remove(&CacheFieldKey::User(tidx)) {
            s
        } else if let Some(sp) = self.selected[idx].cand.turn.user_text_spill {
            let off_b = spill_off_bounds(&self.pin, sp.seq, Some(sp.offset), sp.len);
            if let Some((_, _, bytes)) = read_pinned_single_line_owned(
                &self.pin,
                &self.meta,
                &self.objs,
                &self.codec,
                &self.clock,
                Some((sp.seq, sp.seq)),
                off_b,
                None,
                Some(&mut self.permit),
            )
            .await
            .map_err(map_mem_pool_err)?
            {
                let line_str = String::from_utf8_lossy(&bytes);
                extract_message_content_text(&line_str, false)
            } else {
                self.selected[idx].cand.turn.user_text.clone()
            }
        } else {
            self.selected[idx].cand.turn.user_text.clone()
        };

        if self.redact {
            // Post-redaction `USER_TEXT_CHARS = 65_536` cap (`O(1)` RAM, zero pre-cut leak!).
            self.scope
                .scrub_text_windowed_prefix(&raw, USER_TEXT_CHARS, None, false)
                .map_err(map_mem_pool_err)
        } else {
            Ok(cut_chars(&raw, USER_TEXT_CHARS).to_owned())
        }
    }

    async fn load_final_text(&mut self, idx: usize) -> Result<String, ReadError> {
        let tidx = self.selected[idx].cand.turn.idx;
        if let Some(s) = self.cache.remove(&CacheFieldKey::Final(tidx)) {
            return Ok(s);
        }
        if let Some(sp) = self.selected[idx].cand.turn.final_text_spill {
            let off_b = spill_off_bounds(&self.pin, sp.seq, Some(sp.offset), sp.len);
            if let Some((_, _, bytes)) = read_pinned_single_line_owned(
                &self.pin,
                &self.meta,
                &self.objs,
                &self.codec,
                &self.clock,
                Some((sp.seq, sp.seq)),
                off_b,
                None,
                Some(&mut self.permit),
            )
            .await
            .map_err(map_mem_pool_err)?
            {
                let line_str = String::from_utf8_lossy(&bytes);
                return Ok(extract_message_content_text(&line_str, true));
            }
        }
        let raw = self.selected[idx]
            .cand
            .turn
            .final_text
            .clone()
            .unwrap_or_default();
        Ok(raw.strip_prefix(SPOKESMAN_MARKER).unwrap_or(&raw).to_owned())
    }

    async fn load_spokesman_field(
        &mut self,
        idx: usize,
        is_rewritten: bool,
    ) -> Result<(String, bool), ReadError> {
        let tidx = self.selected[idx].cand.turn.idx;
        let key = if is_rewritten {
            CacheFieldKey::SpokesmanRew(tidx)
        } else {
            CacheFieldKey::SpokesmanOrig(tidx)
        };
        if let Some(s) = self.cache.remove(&key) {
            return Ok((s, false));
        }
        if is_rewritten
            && let Some((cached_tidx, rew)) = self.pending_spokesman_rew.take()
            && cached_tidx == tidx
        {
            return if self.redact && rew.len() > MAX_SPOKESMAN_FIELD_BYTES {
                let scrubbed = self
                    .scope
                    .scrub_text_windowed_prefix(&rew, MAX_SPOKESMAN_FIELD_BYTES, None, false)
                    .map_err(map_mem_pool_err)?;
                Ok((scrubbed, true))
            } else {
                Ok((rew, false))
            };
        }
        let Some(ref slot) = self.selected[idx].cand.spokesman else {
            return Ok((String::new(), false));
        };
        let raw = match slot {
            SpokesmanSlot::Inline {
                original_text,
                rewritten_text,
                ..
            } => {
                if is_rewritten {
                    rewritten_text.clone()
                } else {
                    original_text.clone()
                }
            }
            SpokesmanSlot::Spilled { seq, offset, .. } => {
                let off_b = spill_off_bounds(&self.pin, *seq, *offset, 0);
                if let Some((_, _, bytes)) = read_pinned_single_line_owned(
                    &self.pin,
                    &self.meta,
                    &self.objs,
                    &self.codec,
                    &self.clock,
                    Some((*seq, *seq)),
                    off_b,
                    None,
                    Some(&mut self.permit),
                )
                .await
                .map_err(map_mem_pool_err)?
                {
                    let line_str = String::from_utf8_lossy(&bytes);
                    if let Some((orig, rew)) = extract_spokesman_texts(&line_str) {
                        if is_rewritten {
                            rew
                        } else {
                            self.pending_spokesman_rew = Some((tidx, rew));
                            orig
                        }
                    } else {
                        String::new()
                    }
                } else {
                    String::new()
                }
            }
        };
        if self.redact && raw.len() > MAX_SPOKESMAN_FIELD_BYTES {
            let scrubbed = self
                .scope
                .scrub_text_windowed_prefix(&raw, MAX_SPOKESMAN_FIELD_BYTES, None, false)
                .map_err(map_mem_pool_err)?;
            Ok((scrubbed, true))
        } else {
            Ok((raw, false))
        }
    }

    /// Pulls the next `<= max_bytes` chunk (`64 KiB` on Edge `wasm32`) or `Ok(None)` at EOF.
    pub async fn next_chunk(&mut self, max_bytes: usize) -> Result<Option<Vec<u8>>, ReadError> {
        let cap = max_bytes.max(1024);
        loop {
            match std::mem::replace(&mut self.stage, TurnEmitStage::Done) {
                TurnEmitStage::Done => return Ok(None),
                TurnEmitStage::Header => {
                    let mut out = Vec::with_capacity(256);
                    match &self.envelope {
                        StreamEnvelope::Turns { .. } => {
                            out.extend_from_slice(br#"{"items":["#);
                            self.stage = if self.selected.is_empty() {
                                TurnEmitStage::Footer
                            } else {
                                TurnEmitStage::TurnStart(0)
                            };
                        }
                        StreamEnvelope::Updates {
                            last_seq,
                            last_at,
                            summary_json,
                            empty_noop,
                            ..
                        } => {
                            let _ = write!(out, r#"{{"lastSeq":{last_seq},"lastAt":"#);
                            match last_at.as_deref() {
                                Some(s) => write_json_quoted(s, &mut out)
                                    .map_err(|_| ReadError::new(500, "internal_error"))?,
                                None => out.extend_from_slice(b"null"),
                            }
                            if *empty_noop {
                                out.push(b'}');
                                self.stage = TurnEmitStage::Done;
                            } else {
                                out.extend_from_slice(br#","session":"#);
                                out.extend_from_slice(summary_json);
                                out.extend_from_slice(br#","turns":["#);
                                self.stage = if self.selected.is_empty() {
                                    TurnEmitStage::Footer
                                } else {
                                    TurnEmitStage::TurnStart(0)
                                };
                            }
                        }
                    }
                    self.emitted_bytes = self.emitted_bytes.saturating_add(out.len());
                    return Ok(Some(out));
                }
                TurnEmitStage::TurnStart(idx) => {
                    // Enforce `8 MiB` Pass-2 emitted-byte stop after `>= 1` turn on `/turns`!
                    if matches!(self.envelope, StreamEnvelope::Turns { .. })
                        && self.emitted_turns > 0
                        && self.emitted_bytes >= MAX_TURNS_PAGE_BYTES
                    {
                        self.pass2_hit_budget = true;
                        self.stage = TurnEmitStage::Footer;
                        continue;
                    }
                    let pt = &self.selected[idx].cand.turn;
                    let mut out = Vec::with_capacity(128);
                    if idx > 0 {
                        out.push(b',');
                    }
                    let _ = write!(
                        out,
                        r#"{{"index":{},"startSeq":{},"endSeq":{},"userText":"#,
                        i64::from(pt.idx),
                        i64::from(pt.start_seq),
                        i64::from(pt.end_seq),
                    );
                    let user_text = self.load_user_text(idx).await?;
                    // `user_text` was already scrubbed (and post-redaction capped at `USER_TEXT_CHARS`)
                    // in `load_user_text`, so escape directly with `scrub_secrets = false`.
                    let cursor = PlainTextJsonEscapeCursor::new(false);
                    self.stage = TurnEmitStage::UserText {
                        idx,
                        buf: user_text,
                        cursor,
                    };
                    self.emitted_bytes = self.emitted_bytes.saturating_add(out.len());
                    return Ok(Some(out));
                }
                TurnEmitStage::UserText {
                    idx,
                    buf,
                    mut cursor,
                } => {
                    match self
                        .scope
                        .next_plain_text_escape_chunk(&mut cursor, &buf, cap)
                        .map_err(map_mem_pool_err)?
                    {
                        Some(chunk) => {
                            self.stage = TurnEmitStage::UserText { idx, buf, cursor };
                            self.emitted_bytes = self.emitted_bytes.saturating_add(chunk.len());
                            return Ok(Some(chunk));
                        }
                        None => {
                            drop(buf);
                            self.stage = TurnEmitStage::MidFields(idx);
                            continue;
                        }
                    }
                }
                TurnEmitStage::MidFields(idx) => {
                    let cand = &self.selected[idx].cand;
                    let pt = &cand.turn;
                    let mut out = Vec::with_capacity(256);
                    out.extend_from_slice(br#","at":"#);
                    match pt.at.map(format_iso_ms).as_deref() {
                        Some(s) => write_json_quoted(s, &mut out)
                            .map_err(|_| ReadError::new(500, "internal_error"))?,
                        None => out.extend_from_slice(b"null"),
                    }
                    let cost_val = serde_json::to_string(&cand.cost)
                        .unwrap_or_else(|_| "0.0".to_owned());
                    let _ = write!(
                        out,
                        r#","durationMs":{},"modelCalls":{},"toolCalls":{},"toolErrors":{},"cost":{},"tokens":{{"input":{},"output":{},"cacheRead":{},"cacheWrite":{}}},"finalText":"#,
                        pt.duration_ms,
                        i64::from(pt.model_calls),
                        i64::from(pt.tool_calls),
                        i64::from(pt.tool_errors),
                        cost_val,
                        pt.tokens[0],
                        pt.tokens[1],
                        pt.tokens[2],
                        pt.tokens[3],
                    );
                    let final_text = self.load_final_text(idx).await?;
                    let cursor = self
                        .scope
                        .new_plain_text_escape_cursor(self.redact)
                        .map_err(map_mem_pool_err)?;
                    self.stage = TurnEmitStage::FinalText {
                        idx,
                        buf: final_text,
                        cursor,
                    };
                    self.emitted_bytes = self.emitted_bytes.saturating_add(out.len());
                    return Ok(Some(out));
                }
                TurnEmitStage::FinalText {
                    idx,
                    buf,
                    mut cursor,
                } => {
                    match self
                        .scope
                        .next_plain_text_escape_chunk(&mut cursor, &buf, cap)
                        .map_err(map_mem_pool_err)?
                    {
                        Some(chunk) => {
                            self.stage = TurnEmitStage::FinalText { idx, buf, cursor };
                            self.emitted_bytes = self.emitted_bytes.saturating_add(chunk.len());
                            return Ok(Some(chunk));
                        }
                        None => {
                            drop(buf);
                            if self.selected[idx].has_valid_spokesman {
                                self.stage = TurnEmitStage::SpokesmanStart(idx);
                            } else {
                                self.stage = TurnEmitStage::TurnEnd(idx);
                            }
                            continue;
                        }
                    }
                }
                TurnEmitStage::SpokesmanStart(idx) => {
                    let cand = &self.selected[idx].cand;
                    let Some(ref sp) = cand.spokesman else {
                        self.stage = TurnEmitStage::TurnEnd(idx);
                        continue;
                    };
                    let target_seq = cand.target_mc_seq.unwrap_or(0);
                    let mut out = Vec::with_capacity(128);
                    let _ = write!(
                        out,
                        r#","spokesman":{{"seq":{},"targetSeq":{},"originalText":"#,
                        i64::from(sp.seq()),
                        i64::from(target_seq),
                    );
                    let (orig, already_scrubbed) = self.load_spokesman_field(idx, false).await?;
                    let need_scrub = self.redact && !already_scrubbed;
                    let cursor = self
                        .scope
                        .new_plain_text_escape_cursor(need_scrub)
                        .map_err(map_mem_pool_err)?;
                    self.stage = TurnEmitStage::SpokesmanOrig {
                        idx,
                        buf: orig,
                        cursor,
                    };
                    self.emitted_bytes = self.emitted_bytes.saturating_add(out.len());
                    return Ok(Some(out));
                }
                TurnEmitStage::SpokesmanOrig {
                    idx,
                    buf,
                    mut cursor,
                } => {
                    match self
                        .scope
                        .next_plain_text_escape_chunk(&mut cursor, &buf, cap)
                        .map_err(map_mem_pool_err)?
                    {
                        Some(chunk) => {
                            self.stage = TurnEmitStage::SpokesmanOrig { idx, buf, cursor };
                            self.emitted_bytes = self.emitted_bytes.saturating_add(chunk.len());
                            return Ok(Some(chunk));
                        }
                        None => {
                            drop(buf);
                            self.stage = TurnEmitStage::SpokesmanMid(idx);
                            continue;
                        }
                    }
                }
                TurnEmitStage::SpokesmanMid(idx) => {
                    let out = br#","rewrittenText":"#.to_vec();
                    let (rew, already_scrubbed) = self.load_spokesman_field(idx, true).await?;
                    let need_scrub = self.redact && !already_scrubbed;
                    let cursor = self
                        .scope
                        .new_plain_text_escape_cursor(need_scrub)
                        .map_err(map_mem_pool_err)?;
                    self.stage = TurnEmitStage::SpokesmanRew {
                        idx,
                        buf: rew,
                        cursor,
                    };
                    self.emitted_bytes = self.emitted_bytes.saturating_add(out.len());
                    return Ok(Some(out));
                }
                TurnEmitStage::SpokesmanRew {
                    idx,
                    buf,
                    mut cursor,
                } => {
                    match self
                        .scope
                        .next_plain_text_escape_chunk(&mut cursor, &buf, cap)
                        .map_err(map_mem_pool_err)?
                    {
                        Some(chunk) => {
                            self.stage = TurnEmitStage::SpokesmanRew { idx, buf, cursor };
                            self.emitted_bytes = self.emitted_bytes.saturating_add(chunk.len());
                            return Ok(Some(chunk));
                        }
                        None => {
                            drop(buf);
                            let mut out = Vec::with_capacity(128);
                            if let Some(ref sp) = self.selected[idx].cand.spokesman {
                                let (om, sm) = match sp {
                                    SpokesmanSlot::Inline {
                                        original_model,
                                        spokesman_model,
                                        ..
                                    }
                                    | SpokesmanSlot::Spilled {
                                        original_model,
                                        spokesman_model,
                                        ..
                                    } => (original_model.as_deref(), spokesman_model.as_deref()),
                                };
                                if let Some(m) = om {
                                    out.extend_from_slice(br#","originalModel":"#);
                                    write_json_quoted(m, &mut out)
                                        .map_err(|_| ReadError::new(500, "internal_error"))?;
                                }
                                if let Some(m) = sm {
                                    out.extend_from_slice(br#","spokesmanModel":"#);
                                    write_json_quoted(m, &mut out)
                                        .map_err(|_| ReadError::new(500, "internal_error"))?;
                                }
                            }
                            out.push(b'}');
                            self.stage = TurnEmitStage::TurnEnd(idx);
                            self.emitted_bytes = self.emitted_bytes.saturating_add(out.len());
                            return Ok(Some(out));
                        }
                    }
                }
                TurnEmitStage::TurnEnd(idx) => {
                    let pt = &self.selected[idx].cand.turn;
                    let mut out = Vec::with_capacity(64);
                    if let Some(ref ct) = pt.start_custom_type {
                        out.extend_from_slice(br#","customType":"#);
                        write_json_quoted(ct, &mut out)
                            .map_err(|_| ReadError::new(500, "internal_error"))?;
                    }
                    out.push(b'}');
                    self.emitted_turns += 1;
                    self.last_emitted_turn_idx = Some(i64::from(pt.idx));
                    self.stage = if idx + 1 < self.selected.len() {
                        TurnEmitStage::TurnStart(idx + 1)
                    } else {
                        TurnEmitStage::Footer
                    };
                    self.emitted_bytes = self.emitted_bytes.saturating_add(out.len());
                    return Ok(Some(out));
                }
                TurnEmitStage::Footer => {
                    let mut out = Vec::with_capacity(96);
                    match &self.envelope {
                        StreamEnvelope::Turns {
                            has_more_by_limit,
                            hit_byte_budget,
                        } => {
                            out.extend_from_slice(br#"],"nextCursor":"#);
                            let need_cursor =
                                *has_more_by_limit || *hit_byte_budget || self.pass2_hit_budget;
                            if need_cursor && let Some(last_idx) = self.last_emitted_turn_idx {
                                let cur = encode_cursor(&[json!(last_idx)]);
                                write_json_quoted(&cur, &mut out)
                                    .map_err(|_| ReadError::new(500, "internal_error"))?;
                            } else {
                                out.extend_from_slice(b"null");
                            }
                            out.push(b'}');
                        }
                        StreamEnvelope::Updates { truncated, .. } => {
                            out.push(b']');
                            if *truncated {
                                out.extend_from_slice(br#","truncated":true"#);
                            }
                            out.push(b'}');
                        }
                    }
                    self.stage = TurnEmitStage::Done;
                    self.emitted_bytes = self.emitted_bytes.saturating_add(out.len());
                    return Ok(Some(out));
                }
            }
        }
    }

    /// Drains the entire stream into a single JSON `Vec<u8>` (used by Native HTTP handlers & tests).
    pub async fn collect_bytes(mut self) -> Result<Vec<u8>, ReadError> {
        let mut out = Vec::with_capacity(16 * 1024);
        while let Some(chunk) = self.next_chunk(64 * 1024).await? {
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    }
}

/// Shared Phase 1 pre-`200` page selection, incremental spill hydration (one field at a time),
/// `8 MiB` byte-budget enforcement, and page-scoped fail-closed `PikaScope` discovery.
#[allow(clippy::too_many_arguments)]
async fn prepare_turns_or_updates_stream<M, O, Z, C>(
    cfg: &EngineConfig,
    pin: ReadPin,
    priced_chunks: &[(i64, Vec<u8>)],
    meta: M,
    objs: O,
    codec: Z,
    clock: C,
    caps: &IsolateCaps,
    scope: ReadScope,
    mode: TurnsAssemblyMode,
    updates_meta: Option<(i64, Option<String>, Vec<u8>)>,
) -> Result<PreparedTurnsStream<M, O, Z, C>, ReadError>
where
    M: ReadPinMeta,
    O: Objects,
    Z: ZstdCodec,
    C: Clock,
{
    let env = AssemblyEnv {
        cfg,
        meta: &meta,
        objs: &objs,
        codec: &codec,
        clock: &clock,
        caps,
    };
    let asm = assemble_turns_window(&env, pin, priced_chunks, mode).await?;
    let pin = asm.pin;
    let mut permit = asm.permit;
    let mut candidates = asm.candidates;
    let redact = scope != ReadScope::Owner;

    // Pre-frame `MemPermit` upgrade (`24 MiB` / `48 MiB`).
    let max_known_spill: u32 = candidates
        .iter()
        .flat_map(|c| {
            [
                c.turn.user_text_spill.map(|s| s.len),
                c.turn.final_text_spill.map(|s| s.len),
            ]
        })
        .flatten()
        .max()
        .unwrap_or(0);
    if max_known_spill > 4 * 1024 * 1024 {
        permit
            .try_upgrade_to(48 * 1024 * 1024)
            .map_err(|e| map_mem_pool_err(CoreError::from(e)))?;
    } else if candidates.len() > 64 || max_known_spill > 256 * 1024 {
        permit
            .try_upgrade_to(24 * 1024 * 1024)
            .map_err(|e| map_mem_pool_err(CoreError::from(e)))?;
    }

    let is_updates = matches!(mode, TurnsAssemblyMode::Updates { .. });
    if is_updates {
        // Iterate newest-first for `/updates`!
        candidates.reverse();
    }

    let mut selected: Vec<SelectedTurn> = Vec::new();
    let mut cache: HashMap<CacheFieldKey, String> = HashMap::new();
    let mut cache_bytes = 0usize;
    let mut total_wire_bytes = 256usize;
    let mut hit_byte_budget = false;
    let mut redact_scope = PikaScope::new();
    let mut footer_cache: HashMap<String, PjlFooter> = HashMap::new();
    const SPILL_PREFETCH_WINDOW: usize = 24;
    const SPILL_PREFETCH_MAX_LINE_BYTES: u32 = 512 * 1024;

    let mut cand_iter = candidates.into_iter().peekable();
    'window: while cand_iter.peek().is_some() {
        let mut window: Vec<TurnCandidate> = Vec::with_capacity(SPILL_PREFETCH_WINDOW);
        for _ in 0..SPILL_PREFETCH_WINDOW {
            let Some(c) = cand_iter.next() else {
                break;
            };
            window.push(c);
        }

        // Batch & deduplicate `.pjl` block reads for spills in this window (`<= 512 KiB` known size).
        let mut prefetch_targets: Vec<(u32, Option<(u64, u64)>)> = Vec::new();
        for c in &window {
            if let Some(sp) = c.turn.user_text_spill
                && sp.len <= SPILL_PREFETCH_MAX_LINE_BYTES
            {
                prefetch_targets.push((sp.seq, spill_off_bounds(&pin, sp.seq, Some(sp.offset), sp.len)));
            }
            if let Some(sp) = c.turn.final_text_spill
                && sp.len <= SPILL_PREFETCH_MAX_LINE_BYTES
            {
                prefetch_targets.push((sp.seq, spill_off_bounds(&pin, sp.seq, Some(sp.offset), sp.len)));
            }
            if let Some(SpokesmanSlot::Spilled { seq, offset, .. }) = c.spokesman {
                prefetch_targets.push((seq, spill_off_bounds(&pin, seq, offset, 0)));
            }
        }
        let prefetched = if prefetch_targets.is_empty() {
            HashMap::new()
        } else {
            Box::pin(read_pinned_lines_batched(
                &pin,
                &meta,
                &objs,
                &codec,
                &clock,
                &prefetch_targets,
                &mut footer_cache,
                &mut permit,
                4 * 1024 * 1024,
            ))
            .await?
        };

        for cand in window {
            let tidx = cand.turn.idx;

            // 1. Hydrate `user_text` (checking batched `.pjl` prefetch first!)
            let user_full: String = if let Some(sp) = cand.turn.user_text_spill {
                if let Some(bytes) = prefetched.get(&sp.seq) {
                    let line_str = String::from_utf8_lossy(bytes);
                    extract_message_content_text(&line_str, false)
                } else {
                    let off_b = spill_off_bounds(&pin, sp.seq, Some(sp.offset), sp.len);
                    if let Some((_, _, bytes)) = read_pinned_single_line_owned(
                        &pin,
                        &meta,
                        &objs,
                        &codec,
                        &clock,
                        Some((sp.seq, sp.seq)),
                        off_b,
                        None,
                        Some(&mut permit),
                    )
                    .await
                    .map_err(map_mem_pool_err)?
                    {
                        let line_str = String::from_utf8_lossy(&bytes);
                        extract_message_content_text(&line_str, false)
                    } else {
                        cand.turn.user_text.clone()
                    }
                }
            } else {
                cand.turn.user_text.clone()
            };
            let user_cap_len = cut_chars(&user_full, USER_TEXT_CHARS).len();

            // Check budget on `user_text` BEFORE even hydrating `final_text` for `k >= 1`!
            if !selected.is_empty()
                && total_wire_bytes
                    .saturating_add(user_cap_len)
                    .saturating_add(512)
                    > MAX_TURNS_PAGE_BYTES
            {
                hit_byte_budget = true;
                break 'window;
            }

            // 2. Hydrate `final_text`
            let final_full: String = if let Some(sp) = cand.turn.final_text_spill {
                if let Some(bytes) = prefetched.get(&sp.seq) {
                    let line_str = String::from_utf8_lossy(bytes);
                    extract_message_content_text(&line_str, true)
                } else {
                    let off_b = spill_off_bounds(&pin, sp.seq, Some(sp.offset), sp.len);
                    if let Some((_, _, bytes)) = read_pinned_single_line_owned(
                        &pin,
                        &meta,
                        &objs,
                        &codec,
                        &clock,
                        Some((sp.seq, sp.seq)),
                        off_b,
                        None,
                        Some(&mut permit),
                    )
                    .await
                    .map_err(map_mem_pool_err)?
                    {
                        let line_str = String::from_utf8_lossy(&bytes);
                        extract_message_content_text(&line_str, true)
                    } else {
                        let raw = cand.turn.final_text.clone().unwrap_or_default();
                        raw.strip_prefix(SPOKESMAN_MARKER).unwrap_or(&raw).to_owned()
                    }
                }
            } else {
                let raw = cand.turn.final_text.clone().unwrap_or_default();
                raw.strip_prefix(SPOKESMAN_MARKER).unwrap_or(&raw).to_owned()
            };
            let final_cap_len = final_full.len();

            if !selected.is_empty()
                && total_wire_bytes
                    .saturating_add(user_cap_len)
                    .saturating_add(final_cap_len)
                    .saturating_add(512)
                    > MAX_TURNS_PAGE_BYTES
            {
                hit_byte_budget = true;
                break 'window;
            }

            // 3. Hydrate `spokesman` (if any)
            let mut sp_texts: Option<(String, String)> = None;
            if let Some(ref slot) = cand.spokesman {
                match slot {
                    SpokesmanSlot::Inline {
                        original_text,
                        rewritten_text,
                        ..
                    } => {
                        if !original_text.trim().is_empty() && !rewritten_text.trim().is_empty() {
                            sp_texts = Some((original_text.clone(), rewritten_text.clone()));
                        }
                    }
                    SpokesmanSlot::Spilled { seq, offset, .. } => {
                        if let Some(bytes) = prefetched.get(seq) {
                            let line_str = String::from_utf8_lossy(bytes);
                            sp_texts = extract_spokesman_texts(&line_str);
                        } else {
                            let off_b = spill_off_bounds(&pin, *seq, *offset, 0);
                            if let Some((_, _, bytes)) = read_pinned_single_line_owned(
                                &pin,
                                &meta,
                                &objs,
                                &codec,
                                &clock,
                                Some((*seq, *seq)),
                                off_b,
                                None,
                                Some(&mut permit),
                            )
                            .await
                            .map_err(map_mem_pool_err)?
                            {
                                let line_str = String::from_utf8_lossy(&bytes);
                                sp_texts = extract_spokesman_texts(&line_str);
                            }
                        }
                    }
                }
            }
            let sp_cap_len = sp_texts.as_ref().map_or(0, |(o, r)| {
                o.len()
                    .min(MAX_SPOKESMAN_FIELD_BYTES)
                    .saturating_add(r.len().min(MAX_SPOKESMAN_FIELD_BYTES))
            });

            let turn_wire_bytes = user_cap_len
                .saturating_add(final_cap_len)
                .saturating_add(sp_cap_len)
                .saturating_add(512);
            if !selected.is_empty()
                && total_wire_bytes.saturating_add(turn_wire_bytes) > MAX_TURNS_PAGE_BYTES
            {
                hit_byte_budget = true;
                break 'window;
            }

            // Turn admitted! Feed FULL verbatim fields into page-scoped `PikaScope` (non-Owner).
            if redact {
                redact_scope
                    .discover_text(&user_full)
                    .map_err(map_mem_pool_err)?;
                redact_scope
                    .discover_text(&final_full)
                    .map_err(map_mem_pool_err)?;
                if let Some((ref orig, ref rew)) = sp_texts {
                    redact_scope.discover_text(orig).map_err(map_mem_pool_err)?;
                    redact_scope.discover_text(rew).map_err(map_mem_pool_err)?;
                }
            }

            // Cache ONLY `<= 256 KiB` fields up to `4 MiB` total so Phase 2 avoids re-fetching small spills.
            if cand.turn.user_text_spill.is_some()
                && user_full.len() <= MAX_CACHED_FIELD_BYTES
                && cache_bytes.saturating_add(user_full.len()) <= MAX_TURNS_HYDRATION_CACHE_BYTES
            {
                cache_bytes = cache_bytes.saturating_add(user_full.len());
                cache.insert(CacheFieldKey::User(tidx), user_full);
            }
            if cand.turn.final_text_spill.is_some()
                && final_full.len() <= MAX_CACHED_FIELD_BYTES
                && cache_bytes.saturating_add(final_full.len()) <= MAX_TURNS_HYDRATION_CACHE_BYTES
            {
                cache_bytes = cache_bytes.saturating_add(final_full.len());
                cache.insert(CacheFieldKey::Final(tidx), final_full);
            }
            let has_valid_spokesman = sp_texts.is_some();
            if let Some((orig, rew)) = sp_texts
                && matches!(cand.spokesman, Some(SpokesmanSlot::Spilled { .. }))
            {
                if orig.len() <= MAX_CACHED_FIELD_BYTES
                    && cache_bytes.saturating_add(orig.len()) <= MAX_TURNS_HYDRATION_CACHE_BYTES
                {
                    cache_bytes = cache_bytes.saturating_add(orig.len());
                    cache.insert(CacheFieldKey::SpokesmanOrig(tidx), orig);
                }
                if rew.len() <= MAX_CACHED_FIELD_BYTES
                    && cache_bytes.saturating_add(rew.len()) <= MAX_TURNS_HYDRATION_CACHE_BYTES
                {
                    cache_bytes = cache_bytes.saturating_add(rew.len());
                    cache.insert(CacheFieldKey::SpokesmanRew(tidx), rew);
                }
            }

            total_wire_bytes = total_wire_bytes.saturating_add(turn_wire_bytes);
            selected.push(SelectedTurn {
                cand,
                has_valid_spokesman,
            });
        }
    }

    if redact {
        redact_scope.check_limit().map_err(map_mem_pool_err)?;
    }

    if is_updates {
        selected.reverse();
    }

    let envelope = match updates_meta {
        Some((last_seq, last_at, summary_json)) => StreamEnvelope::Updates {
            last_seq,
            last_at,
            summary_json,
            truncated: hit_byte_budget || asm.exceeded_updates_cap,
            empty_noop: false,
        },
        None => StreamEnvelope::Turns {
            has_more_by_limit: asm.has_more_by_limit,
            hit_byte_budget,
        },
    };

    Ok(PreparedTurnsStream {
        pin,
        meta,
        objs,
        codec,
        clock,
        permit,
        scope: redact_scope,
        redact,
        selected,
        cache,
        pending_spokesman_rew: None,
        envelope,
        stage: TurnEmitStage::Header,
        emitted_bytes: 0,
        emitted_turns: 0,
        last_emitted_turn_idx: None,
        pass2_hit_budget: false,
    })
}

/// Prepares an owned `'static` lazy streaming `/turns` response (`RFC-009` §6.1 `4A.5`: used by
/// Edge `try_unfold` → `worker::Response::from_stream` holding `MemPermit` until EOF).
#[allow(clippy::too_many_arguments)]
pub async fn prepare_session_turns_stream<M, O, Z, C>(
    cfg: &EngineConfig,
    pin: ReadPin,
    priced_chunks: &[(i64, Vec<u8>)],
    meta: M,
    objs: O,
    codec: Z,
    clock: C,
    caps: &IsolateCaps,
    scope: ReadScope,
    query: TurnsQuery,
) -> Result<PreparedTurnsStream<M, O, Z, C>, ReadError>
where
    M: ReadPinMeta,
    O: Objects,
    Z: ZstdCodec,
    C: Clock,
{
    let (limit, after_idx) = parse_turns_query(&query)?;
    let max_turns = usize::try_from(limit).unwrap_or(100);
    Box::pin(prepare_turns_or_updates_stream(
        cfg,
        pin,
        priced_chunks,
        meta,
        objs,
        codec,
        clock,
        caps,
        scope,
        TurnsAssemblyMode::Page {
            after_idx,
            max_turns,
        },
        None,
    ))
    .await
}

/// Prepares an owned `'static` lazy streaming `/updates` response (`RFC-009` §6.1 `4A.5`).
#[allow(clippy::too_many_arguments)]
pub async fn prepare_session_updates_stream<M, O, Z, C>(
    cfg: &EngineConfig,
    pin: ReadPin,
    priced_chunks: &[(i64, Vec<u8>)],
    meta: M,
    objs: O,
    codec: Z,
    clock: C,
    caps: &IsolateCaps,
    scope: ReadScope,
    since_seq: i64,
    last_seq: i64,
    last_at: Option<String>,
    summary: Value,
) -> Result<PreparedTurnsStream<M, O, Z, C>, ReadError>
where
    M: ReadPinMeta,
    O: Objects,
    Z: ZstdCodec,
    C: Clock,
{
    if last_seq <= since_seq {
        let permit = super::acquire_scope_read_permit(caps, scope)?;
        return Ok(PreparedTurnsStream {
            pin,
            meta,
            objs,
            codec,
            clock,
            permit,
            scope: PikaScope::new(),
            redact: scope != ReadScope::Owner,
            selected: Vec::new(),
            cache: HashMap::new(),
            pending_spokesman_rew: None,
            envelope: StreamEnvelope::Updates {
                last_seq,
                last_at,
                summary_json: Vec::new(),
                truncated: false,
                empty_noop: true,
            },
            stage: TurnEmitStage::Header,
            emitted_bytes: 0,
            emitted_turns: 0,
            last_emitted_turn_idx: None,
            pass2_hit_budget: false,
        });
    }
    let summary_json =
        serde_json::to_vec(&summary).map_err(|_| ReadError::new(500, "internal_error"))?;
    Box::pin(prepare_turns_or_updates_stream(
        cfg,
        pin,
        priced_chunks,
        meta,
        objs,
        codec,
        clock,
        caps,
        scope,
        TurnsAssemblyMode::Updates {
            since_seq,
            cap: UPDATES_TURN_CAP,
        },
        Some((last_seq, last_at, summary_json)),
    ))
    .await
}

struct RefMeta<'a, M>(&'a M);
impl<M: ReadPinMeta> ReadPinMeta for RefMeta<'_, M> {
    fn is_stream_deleted(
        &self,
        stream_key: &str,
    ) -> impl std::future::Future<Output = pika_core::CoreResult<bool>> + pika_core::traits::MaybeSend
    {
        self.0.is_stream_deleted(stream_key)
    }
    fn load_sealed_fallback(
        &self,
        pin: &ReadPin,
        c_start: u64,
        c_end: u64,
    ) -> impl std::future::Future<Output = pika_core::CoreResult<Vec<pika_core::catalog::SegmentRow>>>
           + pika_core::traits::MaybeSend {
        self.0.load_sealed_fallback(pin, c_start, c_end)
    }
    fn snapshot_inline_chunk(
        &self,
        pin: &ReadPin,
        chunk: &pika_core::read_pin::PinnedTailChunk,
        c_start: u64,
        c_end: u64,
    ) -> impl std::future::Future<
        Output = pika_core::CoreResult<pika_core::read_pin::InlineChunkSnap>,
    > + pika_core::traits::MaybeSend {
        self.0.snapshot_inline_chunk(pin, chunk, c_start, c_end)
    }
}

struct RefObjects<'a, O>(&'a O);
impl<O: Objects> Objects for RefObjects<'_, O> {
    async fn head_size(&self, key: &str) -> pika_core::traits::ObjResult<u64> {
        self.0.head_size(key).await
    }
    async fn put(&self, key: &str, data: Vec<u8>) -> pika_core::traits::ObjResult<()> {
        self.0.put(key, data).await
    }
    async fn create_multipart(&self, key: &str) -> pika_core::traits::ObjResult<String> {
        self.0.create_multipart(key).await
    }
    async fn upload_multipart_part(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> pika_core::traits::ObjResult<pika_core::traits::MultipartUploadedPart> {
        self.0
            .upload_multipart_part(key, upload_id, part_number, data)
            .await
    }
    async fn complete_multipart(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[pika_core::traits::MultipartUploadedPart],
    ) -> pika_core::traits::ObjResult<()> {
        self.0.complete_multipart(key, upload_id, parts).await
    }
    async fn abort_multipart(
        &self,
        key: &str,
        upload_id: &str,
    ) -> pika_core::traits::ObjResult<()> {
        self.0.abort_multipart(key, upload_id).await
    }
    async fn get_range(
        &self,
        key: &str,
        start: u64,
        end_exclusive: u64,
    ) -> pika_core::traits::ObjResult<Vec<u8>> {
        self.0.get_range(key, start, end_exclusive).await
    }
    async fn get_range_stream<F>(
        &self,
        key: &str,
        start: u64,
        end_exclusive: u64,
        on_chunk: &mut F,
    ) -> pika_core::traits::ObjResult<()>
    where
        F: FnMut(&[u8]) -> anyhow::Result<()> + pika_core::traits::MaybeSend,
    {
        self.0
            .get_range_stream(key, start, end_exclusive, on_chunk)
            .await
    }
    async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> pika_core::traits::ObjResult<()>
    where
        F: FnMut(&[u8]) -> anyhow::Result<()> + pika_core::traits::MaybeSend,
    {
        self.0.get_stream(key, on_chunk).await
    }
    async fn delete_batch(&self, keys: &[String]) -> pika_core::traits::ObjResult<()> {
        self.0.delete_batch(keys).await
    }
    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> pika_core::traits::ObjResult<pika_core::traits::ObjectListPage> {
        self.0.list_page(prefix, cursor, limit).await
    }
}

struct RefCodec<'a>(&'a dyn ZstdCodec);
impl ZstdCodec for RefCodec<'_> {
    fn compress(&self, input: &[u8], level: i32) -> anyhow::Result<Vec<u8>> {
        self.0.compress(input, level)
    }
    fn decompress(&self, input: &[u8]) -> anyhow::Result<Vec<u8>> {
        self.0.decompress(input)
    }
    fn new_stream_encoder(
        &self,
        level: i32,
    ) -> anyhow::Result<Box<dyn pika_core::traits::ZstdStreamEncoder>> {
        self.0.new_stream_encoder(level)
    }
    fn new_stream_decoder(
        &self,
    ) -> anyhow::Result<Box<dyn pika_core::traits::ZstdStreamDecoder>> {
        self.0.new_stream_decoder()
    }
}

struct RefClock<'a>(&'a dyn Clock);
impl Clock for RefClock<'_> {
    fn now_ms(&self) -> i64 {
        self.0.now_ms()
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_updates_bytes<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    since_seq: i64,
) -> Result<Vec<u8>, ReadError> {
    let (last_seq, last_at, summary) = load_session_summary_for_updates(meta, session_id, scope)?;
    if last_seq <= since_seq {
        let val = json!({ "lastSeq": last_seq, "lastAt": last_at });
        return serde_json::to_vec(&val).map_err(|_| ReadError::new(500, "internal_error"));
    }
    let summary_val =
        serde_json::to_value(summary).map_err(|_| ReadError::new(500, "internal_error"))?;
    let now_ms = clock.now_ms();
    let pinned = meta
        .read(|tx| acquire_session_pin_with_priced_tx(tx, cfg, session_id, scope, now_ms))
        .map_err(ReadError::from_err)??;
    let stream = prepare_session_updates_stream(
        cfg,
        pinned.pin,
        &pinned.priced_chunks,
        RefMeta(meta),
        RefObjects(objs),
        RefCodec(codec),
        RefClock(clock),
        caps,
        scope,
        since_seq,
        last_seq,
        last_at,
        summary_val,
    )
    .await?;
    stream.collect_bytes().await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_updates<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    since_seq: i64,
) -> Result<Updates, ReadError> {
    let bytes = handle_session_updates_bytes(
        cfg, meta, objs, codec, clock, caps, session_id, scope, since_seq,
    )
    .await?;
    serde_json::from_slice(&bytes).map_err(|_| ReadError::new(500, "internal_error"))
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_turns_bytes<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    query: TurnsQuery,
) -> Result<Vec<u8>, ReadError> {
    // Validate query (incl. mutually exclusive `from` + `cursor`) BEFORE pin lookup.
    let _ = parse_turns_query(&query)?;
    let now_ms = clock.now_ms();
    let pinned = meta
        .read(|tx| acquire_session_pin_with_priced_tx(tx, cfg, session_id, scope, now_ms))
        .map_err(ReadError::from_err)??;
    let stream = prepare_session_turns_stream(
        cfg,
        pinned.pin,
        &pinned.priced_chunks,
        RefMeta(meta),
        RefObjects(objs),
        RefCodec(codec),
        RefClock(clock),
        caps,
        scope,
        query,
    )
    .await?;
    stream.collect_bytes().await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_turns<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    query: TurnsQuery,
) -> Result<Page<Turn>, ReadError> {
    let bytes = handle_session_turns_bytes(
        cfg, meta, objs, codec, clock, caps, session_id, scope, query,
    )
    .await?;
    serde_json::from_slice(&bytes).map_err(|_| ReadError::new(500, "internal_error"))
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_updates_with_pin<M: ReadPinMeta, O: Objects>(
    cfg: &EngineConfig,
    pin: ReadPin,
    priced_chunks: &[(i64, Vec<u8>)],
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    since_seq: i64,
    last_seq: i64,
    last_at: Option<String>,
    summary: Value,
) -> Result<Value, ReadError> {
    let stream = prepare_session_updates_stream(
        cfg,
        pin,
        priced_chunks,
        RefMeta(meta),
        RefObjects(objs),
        RefCodec(codec),
        RefClock(clock),
        caps,
        scope,
        since_seq,
        last_seq,
        last_at,
        summary,
    )
    .await?;
    let bytes = stream.collect_bytes().await?;
    serde_json::from_slice(&bytes).map_err(|_| ReadError::new(500, "internal_error"))
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_turns_with_pin<M: ReadPinMeta, O: Objects>(
    cfg: &EngineConfig,
    pin: ReadPin,
    priced_chunks: &[(i64, Vec<u8>)],
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    query: TurnsQuery,
) -> Result<Page<Turn>, ReadError> {
    let stream = prepare_session_turns_stream(
        cfg,
        pin,
        priced_chunks,
        RefMeta(meta),
        RefObjects(objs),
        RefCodec(codec),
        RefClock(clock),
        caps,
        scope,
        query,
    )
    .await?;
    let bytes = stream.collect_bytes().await?;
    serde_json::from_slice(&bytes).map_err(|_| ReadError::new(500, "internal_error"))
}
