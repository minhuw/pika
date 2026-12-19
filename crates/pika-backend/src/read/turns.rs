use std::collections::{HashMap, HashSet};

use pika_core::EngineConfig;
use pika_core::fold::{
    LineFactPayload, SessionLineFact, content_text, extract_line, rehydrate_line_facts_for_pdx,
};
use pika_core::pdx::{PdxEntryMeta, PdxSpokesmanRewrite, PdxStreamKind, PdxTurn};
use pika_core::read_pin::{ReadPin, ReadPinMeta, ReadScope};
use pika_core::redact::PikaScope;
use pika_core::traits::{Clock, Meta, Objects, ZstdCodec};
use pika_core::util::{format_iso_ms, parse_json_lenient};
use serde::Serialize;
use serde_json::{Value, json};

use crate::platform::IsolateCaps;

use super::assembly::{
    AssemblyEnv, SessionAssembly, assemble_session_data, assemble_session_data_from_pin,
    build_assistant_entry_targets, compute_turn_cost,
};
use super::sessions::{SessionSummary, load_session_summary_for_updates};
use super::{
    Page, ReadError, Tokens, build_page, cursor_int, decode_cursor, map_mem_pool_err, set_opt,
};

const SPOKESMAN_MARKER: &str = "<!-- spokesman:rewritten -->\n";
const DEFAULT_TURNS_LIMIT: i64 = 100;
const MAX_TURNS_LIMIT: i64 = 500;
const UPDATES_TURN_CAP: usize = 50;

#[derive(Debug, Clone, Serialize)]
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

#[derive(Debug, Clone, Serialize)]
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

#[derive(Debug, Serialize)]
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
}

fn resolve_spilled_user_text(
    cfg: &EngineConfig,
    pt: &PdxTurn,
    raw_by_seq: &HashMap<u32, String>,
) -> String {
    if let Some(ref sp) = pt.user_text_spill
        && let Some(raw) = raw_by_seq.get(&sp.seq)
    {
        let mut ex = extract_line(PdxStreamKind::Session, sp.seq, sp.offset, raw, cfg);
        rehydrate_line_facts_for_pdx(PdxStreamKind::Session, raw, &mut ex.facts, cfg);
        match ex.facts.payload {
            LineFactPayload::Session(SessionLineFact::User { user_text, .. }) => {
                if !user_text.is_empty() {
                    return user_text;
                }
                if let Ok(v) = parse_json_lenient(raw) {
                    return content_text(
                        v.get("message")
                            .and_then(|m| m.get("content"))
                            .or_else(|| v.get("content")),
                    );
                }
            }
            LineFactPayload::Session(SessionLineFact::CustomMessage { text, .. }) => {
                return text;
            }
            _ => {}
        }
    }
    pt.user_text.clone()
}

fn resolve_spilled_final_text(
    cfg: &EngineConfig,
    pt: &PdxTurn,
    raw_by_seq: &HashMap<u32, String>,
) -> String {
    if let Some(ref sp) = pt.final_text_spill
        && let Some(raw) = raw_by_seq.get(&sp.seq)
    {
        let mut ex = extract_line(PdxStreamKind::Session, sp.seq, sp.offset, raw, cfg);
        rehydrate_line_facts_for_pdx(PdxStreamKind::Session, raw, &mut ex.facts, cfg);
        if let LineFactPayload::Session(SessionLineFact::Assistant {
            final_text: Some(ft),
            ..
        }) = ex.facts.payload
        {
            return ft;
        }
    }
    pt.final_text.clone().unwrap_or_default()
}

fn build_spokesman_target_map(
    entries: &[PdxEntryMeta],
    rewrites: &[PdxSpokesmanRewrite],
) -> HashMap<u32, SpokesmanResponse> {
    let entry_targets = build_assistant_entry_targets(entries);
    let mut map: HashMap<u32, SpokesmanResponse> = HashMap::new();
    for rw in rewrites {
        if rw.original_text.trim().is_empty() || rw.rewritten_text.trim().is_empty() {
            continue;
        }
        if let Some(Some(target_seq)) = entry_targets.get(rw.target_entry_id.as_str()) {
            let candidate = SpokesmanResponse {
                seq: i64::from(rw.seq),
                target_seq: i64::from(*target_seq),
                original_text: rw.original_text.clone(),
                rewritten_text: rw.rewritten_text.clone(),
                original_model: rw.original_model.clone(),
                spokesman_model: rw.spokesman_model.clone(),
            };
            if !matches!(map.get(target_seq), Some(prev) if prev.seq > candidate.seq) {
                map.insert(*target_seq, candidate);
            }
        }
    }
    map
}

fn build_turns_from_assembly(
    asm: &SessionAssembly,
    cfg: &EngineConfig,
    scope: ReadScope,
) -> Result<Vec<Turn>, ReadError> {
    let redact = scope != ReadScope::Owner;
    let spokesman_by_seq = build_spokesman_target_map(&asm.entries, &asm.spokesman_rewrites);
    let model_seq_set: HashSet<u32> = asm.model_calls.iter().map(|m| m.seq).collect();
    let nonempty_assistant_seqs: HashSet<u32> = asm
        .owner_trace
        .assistant_facts
        .iter()
        .filter(|af| af.summary_160.is_some())
        .map(|af| af.seq)
        .collect();

    asm.ordered_turns
        .iter()
        .map(|pt| {
            let cost = compute_turn_cost(
                pt,
                &asm.model_calls,
                &asm.usage_events,
                &model_seq_set,
                &asm.call_costs,
            );
            let mut user_text = resolve_spilled_user_text(cfg, pt, &asm.raw_by_seq);
            let raw_final = resolve_spilled_final_text(cfg, pt, &asm.raw_by_seq);
            let mut final_text = raw_final
                .strip_prefix(SPOKESMAN_MARKER)
                .unwrap_or(&raw_final)
                .to_owned();

            let target_mc_seq = asm
                .model_calls
                .iter()
                .rev()
                .find(|mc| {
                    mc.seq >= pt.start_seq
                        && mc.seq <= pt.end_seq
                        && nonempty_assistant_seqs.contains(&mc.seq)
                })
                .map(|mc| mc.seq)
                .or_else(|| pt.final_text_spill.as_ref().map(|sp| sp.seq));
            let mut spokesman = target_mc_seq.and_then(|seq| spokesman_by_seq.get(&seq).cloned());

            if redact {
                let mut s = PikaScope::new();
                s.text(&mut user_text);
                s.text(&mut final_text);
                if let Some(ref mut sp) = spokesman {
                    s.text(&mut sp.original_text);
                    s.text(&mut sp.rewritten_text);
                }
                // Turn-scoped, fail-closed (`RFC-009` §3.3): `503 scope_limit_exceeded`.
                s.finish().map_err(map_mem_pool_err)?;
            }

            Ok(Turn {
                index: i64::from(pt.idx),
                start_seq: i64::from(pt.start_seq),
                end_seq: i64::from(pt.end_seq),
                user_text,
                at: pt.at.map(format_iso_ms),
                duration_ms: pt.duration_ms,
                model_calls: i64::from(pt.model_calls),
                tool_calls: i64::from(pt.tool_calls),
                tool_errors: i64::from(pt.tool_errors),
                cost,
                tokens: Tokens {
                    input: pt.tokens[0],
                    output: pt.tokens[1],
                    cache_read: pt.tokens[2],
                    cache_write: pt.tokens[3],
                },
                final_text,
                spokesman,
                custom_type: pt.start_custom_type.clone(),
            })
        })
        .collect()
}

fn filter_updates_turns(mut turns: Vec<Turn>, since_seq: i64) -> (Vec<Turn>, Option<bool>) {
    turns.retain(|t| {
        t.end_seq > since_seq || t.spokesman.as_ref().is_some_and(|sp| sp.seq > since_seq)
    });
    let truncated = if turns.len() > UPDATES_TURN_CAP {
        let drop_n = turns.len() - UPDATES_TURN_CAP;
        turns.drain(..drop_n);
        Some(true)
    } else {
        None
    };
    (turns, truncated)
}

fn parse_turns_query(query: &TurnsQuery) -> Result<(i64, Option<i64>), ReadError> {
    let limit = query
        .limit
        .unwrap_or(DEFAULT_TURNS_LIMIT)
        .clamp(1, MAX_TURNS_LIMIT);
    let after_idx = query
        .cursor
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|cur| cursor_int(&decode_cursor(cur)?, 0))
        .transpose()?;
    Ok((limit, after_idx))
}

fn paginate_turns(turns: Vec<Turn>, limit: i64, after_idx: Option<i64>) -> Page<Turn> {
    let filtered: Vec<Turn> = turns
        .into_iter()
        .filter(|t| after_idx.is_none_or(|a| t.index > a))
        .take(usize::try_from(limit).unwrap_or(usize::MAX).saturating_add(1))
        .collect();
    build_page(filtered, limit, |t| vec![json!(t.index)])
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
    let (last_seq, last_at, summary) = load_session_summary_for_updates(meta, session_id, scope)?;
    if last_seq <= since_seq {
        return Ok(Updates {
            last_seq,
            last_at,
            session: None,
            turns: None,
            truncated: None,
        });
    }
    let env = AssemblyEnv {
        cfg,
        meta,
        objs,
        codec,
        clock,
        caps,
    };
    let asm = assemble_session_data(&env, session_id, scope, false).await?;
    let (turns, truncated) =
        filter_updates_turns(build_turns_from_assembly(&asm, cfg, scope)?, since_seq);
    Ok(Updates {
        last_seq,
        last_at,
        session: Some(summary),
        turns: Some(turns),
        truncated,
    })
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
    let (limit, after_idx) = parse_turns_query(&query)?;
    let env = AssemblyEnv {
        cfg,
        meta,
        objs,
        codec,
        clock,
        caps,
    };
    let asm = assemble_session_data(&env, session_id, scope, false).await?;
    Ok(paginate_turns(
        build_turns_from_assembly(&asm, cfg, scope)?,
        limit,
        after_idx,
    ))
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
    if last_seq <= since_seq {
        return Ok(json!({ "lastSeq": last_seq, "lastAt": last_at }));
    }
    let env = AssemblyEnv {
        cfg,
        meta,
        objs,
        codec,
        clock,
        caps,
    };
    let asm = assemble_session_data_from_pin(&env, pin, priced_chunks, false).await?;
    let (turns, truncated) =
        filter_updates_turns(build_turns_from_assembly(&asm, cfg, scope)?, since_seq);
    let mut out = json!({
        "lastSeq": last_seq,
        "lastAt": last_at,
        "session": summary,
        "turns": turns,
    });
    set_opt(&mut out, "truncated", truncated);
    Ok(out)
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
    let (limit, after_idx) = parse_turns_query(&query)?;
    let env = AssemblyEnv {
        cfg,
        meta,
        objs,
        codec,
        clock,
        caps,
    };
    let asm = assemble_session_data_from_pin(&env, pin, priced_chunks, false).await?;
    Ok(paginate_turns(
        build_turns_from_assembly(&asm, cfg, scope)?,
        limit,
        after_idx,
    ))
}
