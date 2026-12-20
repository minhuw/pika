use std::collections::HashMap;
use std::io::Write;

use pika_core::catalog::HIDDEN_SESSION_IDS_SQL;
use pika_core::pjl_cursor::stream_pinned_lines;
use pika_core::read_pin::{ReadPin, ReadPinMeta, ReadScope, acquire_read_pin};
use pika_core::redact::json::{decode_small_json_string, for_each_obj_field, write_json_quoted};
use pika_core::redact::{HerderEventHook, PikaScope};
use pika_core::sql_params;
use pika_core::traits::{Clock, Meta, MetaRead, MetaReadExt, Objects, SqlRow, SqlVal, ZstdCodec};
use pika_core::util::{cut_bytes, format_iso_ms, parse_iso_ms};
use pika_core::{CoreError, EngineConfig};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::platform::IsolateCaps;

use super::assembly::{load_pdx_section, open_pdx_source};
use super::entries::{
    MAX_ENTRY_DOM_NODES, MAX_ENTRY_PREVIEW_BYTES, count_json_tokens_bounded,
};
use super::{
    Page, ReadError, acquire_scope_read_permit, build_page, is_session_hidden_tx,
    load_device_names_tx, map_mem_pool_err, parse_cursor_i64_str,
};

const RUN_LIMIT: i64 = 50;
const MAX_RUN_LIMIT: i64 = 500;
/// Whole-response serialized events byte cap for `GET /herder/runs/:id` (`4 MiB`, `RFC-009` §6.1 `4A.5`).
pub const MAX_HERDER_EVENTS_BYTES: usize = 4 * 1024 * 1024;
const HERDER_BUDGET_STOP_SENTINEL: &str = "__pika_herder_budget_stop__";

#[derive(Debug, Clone, Default)]
pub struct HerderListQuery {
    pub limit: Option<i64>,
    pub cursor: Option<String>,
    pub repo: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct HerderDetailQuery {
    pub from: Option<i64>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSummary {
    pub run_id: String,
    pub device: String,
    pub device_name: String,
    pub repo: String,
    pub title: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
    pub started_at: Option<String>,
    pub last_at: Option<String>,
    pub step_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip)]
    pub last_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HerderEvent {
    pub seq: i64,
    pub t: Option<String>,
    pub at: Option<String>,
    pub data: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HerderStep {
    pub key: String,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    pub status: String,
    pub attempts: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunDetail {
    pub run: RunSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    pub events: Vec<HerderEvent>,
    pub steps: Vec<HerderStep>,
    pub total_events: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_from: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

pub(crate) fn run_summary_from_row(
    r: &SqlRow,
    names: &HashMap<String, String>,
) -> anyhow::Result<RunSummary> {
    let run_id = r.get_str(0)?.to_owned();
    let device = r.get_str(1)?.to_owned();
    let device_name = names.get(&device).cloned().unwrap_or_else(|| device.clone());
    let last_at = r.get_i64(7)?;
    let has_time = r.get_i64(8)? > 0 && last_at != 0;
    let started_at = r.get_opt_i64(6)?;
    Ok(RunSummary {
        run_id,
        device,
        device_name,
        repo: r.get_opt_str(2)?.unwrap_or("").to_owned(),
        title: r.get_opt_str(3)?.unwrap_or("").to_owned(),
        status: r.get_opt_str(4)?.unwrap_or("running").to_owned(),
        verdict: r.get_opt_str(5)?.map(str::to_owned),
        started_at: if has_time {
            started_at.map(format_iso_ms)
        } else {
            None
        },
        last_at: has_time.then_some(last_at).map(format_iso_ms),
        step_count: r.get_i64(9)?,
        session_id: r.get_opt_str(10)?.map(str::to_owned),
        last_at_ms: last_at,
    })
}

pub(crate) fn herder_step_from_row(
    tx: &dyn MetaRead,
    run_id: &str,
    sr: &SqlRow,
) -> anyhow::Result<(i64, HerderStep)> {
    let mut c = sr.cursor();
    let first_seq: i64 = c.take()?;
    let key: String = c.take()?;
    let id = c.take::<Option<String>>()?.unwrap_or_else(|| key.clone());
    let role = c.opt_str()?.unwrap_or("").to_owned();
    let (status, task, label, phase, attempts): (
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
    ) = (c.take()?, c.take()?, c.take()?, c.take()?, c.take()?);
    let mut step_sid: Option<String> = c.take()?;
    if step_sid.is_none() {
        step_sid = tx
            .query_scalar::<Option<String>>(
                "SELECT s.id FROM session_links l JOIN sessions s ON s.sid = l.sid \
                 WHERE l.herder_run_id = ?1 AND l.herder_step_key = ?2 \
                 ORDER BY l.herder_launch DESC, l.herder_attempt DESC, s.started_at DESC, s.id DESC LIMIT 1",
                sql_params!(run_id, &key),
            )?
            .flatten();
    }
    Ok((
        first_seq,
        HerderStep {
            key,
            id,
            task,
            role,
            label,
            phase,
            status,
            attempts,
            session_id: step_sid,
            commit: c.take()?,
            started_at: c.take::<Option<i64>>()?.map(format_iso_ms),
            ended_at: c.take::<Option<i64>>()?.map(format_iso_ms),
        },
    ))
}

pub fn handle_herder_runs<M: Meta>(
    meta: &M,
    scope: ReadScope,
    query: HerderListQuery,
) -> Result<Page<RunSummary>, ReadError> {
    if scope == ReadScope::Public {
        return Err(ReadError::not_found());
    }
    let limit = query.limit.unwrap_or(RUN_LIMIT).clamp(1, MAX_RUN_LIMIT);
    let cursor_key = parse_cursor_i64_str(query.cursor.as_deref())?;
    let repo_filter = query.repo.filter(|s| !s.is_empty());

    meta.read(|tx| {
        let names = load_device_names_tx(tx)?;
        let mut sql = String::from(
            "SELECT run_id, node_id, repo, title, finished_status, verdict, started_at, last_at, event_count, step_count, session_id \
             FROM herder_runs WHERE 1=1",
        );
        let mut params: Vec<SqlVal> = Vec::new();
        let mut idx = 1usize;
        if let Some(ref rp) = repo_filter {
            sql.push_str(&format!(" AND repo = ?{idx}"));
            params.push(rp.into());
            idx += 1;
        }
        if let Some((last_at, ref rid)) = cursor_key {
            let (i1, i2) = (idx, idx + 1);
            sql.push_str(&format!(
                " AND last_at <= ?{i1} AND (last_at < ?{i1} OR run_id < ?{i2})"
            ));
            params.push(last_at.into());
            params.push(rid.into());
            idx += 2;
        }
        if scope != ReadScope::Owner {
            sql.push_str(&format!(
                " AND (session_id IS NULL OR session_id NOT IN ({HIDDEN_SESSION_IDS_SQL}))"
            ));
        }
        sql.push_str(&format!(" ORDER BY last_at DESC, run_id DESC LIMIT ?{idx}"));
        params.push((limit + 1).into());

        let runs = tx.query_map(&sql, &params, |r| run_summary_from_row(r, &names))?;
        let page_res = build_page(runs, limit, |run| {
            vec![json!(run.last_at_ms), json!(run.run_id)]
        });
        Ok(page_res)
    })
    .map_err(ReadError::from_err)
    .and_then(|mut page_res| {
        // Response-scoped, fail-closed (`RFC-009` §3.3), outside `meta.read` so overflow is
        // `503 scope_limit_exceeded`, never `500`.
        if scope != ReadScope::Owner {
            let mut sc = PikaScope::new();
            for run in &mut page_res.items {
                sc.text(&mut run.title);
                sc.text(&mut run.repo);
            }
            sc.finish().map_err(map_mem_pool_err)?;
        }
        Ok(page_res)
    })
}

/// Zero-allocation extraction of top-level `("t", "at")` from a raw Herder JSONL event line.
fn extract_herder_event_meta(text: &str) -> (Option<String>, Option<String>) {
    let trimmed = text.trim_start();
    let offset = text.len() - trimmed.len();
    if !trimmed.starts_with('{') {
        return (None, None);
    }
    let mut t_val: Option<String> = None;
    let mut at_ms: Option<i64> = None;
    for_each_obj_field(text, offset, |k, vs, ve| {
        if k == "t" {
            t_val = decode_small_json_string(text, vs, ve, 128);
        } else if k == "at" {
            let slice = text[vs..ve].trim();
            if slice.starts_with('"') {
                if let Some(s) = decode_small_json_string(text, vs, ve, 64) {
                    at_ms = parse_iso_ms(&s);
                }
            } else if slice.len() <= 32 {
                at_ms = slice.parse::<i64>().ok();
            }
        }
        true
    });
    (t_val, at_ms.map(format_iso_ms))
}

fn estimate_herder_event_bytes(text: &str) -> usize {
    if count_json_tokens_bounded(text, MAX_ENTRY_DOM_NODES).is_none() {
        MAX_ENTRY_PREVIEW_BYTES + 128
    } else {
        text.len().saturating_add(128)
    }
}

fn serialize_herder_event_line(
    seq: u32,
    line_bytes: &[u8],
    redact_scope: Option<&PikaScope<'_>>,
    out: &mut Vec<u8>,
) -> Result<(), ReadError> {
    let text = std::str::from_utf8(line_bytes)
        .map_err(|e| ReadError::with_message(400, "bad_request", format!("invalid utf8 herder line: {e}")))?;
    let (t_val, at_iso) = extract_herder_event_meta(text);

    out.clear();
    let _ = write!(out, r#"{{"seq":{},"t":"#, i64::from(seq));
    match t_val.as_deref() {
        Some(t) => write_json_quoted(t, out).map_err(|_| ReadError::new(500, "internal_error"))?,
        None => out.extend_from_slice(b"null"),
    }
    out.extend_from_slice(br#","at":"#);
    match at_iso.as_deref() {
        Some(at) => write_json_quoted(at, out).map_err(|_| ReadError::new(500, "internal_error"))?,
        None => out.extend_from_slice(b"null"),
    }
    out.extend_from_slice(br#","data":"#);

    let within_dom = count_json_tokens_bounded(text, MAX_ENTRY_DOM_NODES).is_some();
    if within_dom {
        if let Some(sc) = redact_scope {
            sc.scrub_line_streaming_with_hook(text, &HerderEventHook, out)
                .map_err(map_mem_pool_err)?;
        } else {
            out.extend_from_slice(text.trim().as_bytes());
        }
    } else {
        // Pathological `> 8,192` tokens or invalid JSON -> bounded `<= 64 KiB` preview string!
        if let Some(sc) = redact_scope {
            let looks_valid_json = {
                let t = text.trim();
                (t.starts_with('{') && t.ends_with('}'))
                    || (t.starts_with('[') && t.ends_with(']'))
            };
            if looks_valid_json {
                let mut cursor = sc
                    .new_json_scrub_cursor(text, &HerderEventHook, true)
                    .map_err(map_mem_pool_err)?;
                let mut preview: Vec<u8> = Vec::with_capacity(MAX_ENTRY_PREVIEW_BYTES.min(text.len()));
                while preview.len() < MAX_ENTRY_PREVIEW_BYTES {
                    let want = (MAX_ENTRY_PREVIEW_BYTES - preview.len()).max(4096);
                    let Some(chunk) = sc
                        .next_json_scrub_chunk(&mut cursor, text, &HerderEventHook, want)
                        .map_err(map_mem_pool_err)?
                    else {
                        break;
                    };
                    let take = chunk.len().min(MAX_ENTRY_PREVIEW_BYTES - preview.len());
                    preview.extend_from_slice(&chunk[..take]);
                }
                let s = match std::str::from_utf8(&preview) {
                    Ok(v) => v,
                    Err(e) => std::str::from_utf8(&preview[..e.valid_up_to()]).unwrap_or(""),
                };
                write_json_quoted(s, out).map_err(|_| ReadError::new(500, "internal_error"))?;
            } else {
                let scrubbed = sc
                    .scrub_text_windowed_prefix(text, MAX_ENTRY_PREVIEW_BYTES, None, false)
                    .map_err(map_mem_pool_err)?;
                write_json_quoted(cut_bytes(&scrubbed, MAX_ENTRY_PREVIEW_BYTES), out)
                    .map_err(|_| ReadError::new(500, "internal_error"))?;
            }
        } else {
            write_json_quoted(cut_bytes(text, MAX_ENTRY_PREVIEW_BYTES), out)
                .map_err(|_| ReadError::new(500, "internal_error"))?;
        }
    }

    out.push(b'}');
    Ok(())
}

/// Split Edge + Native Herder run detail handler executing against an already-fetched metadata plan
/// + optional [`ReadPin`] (`RFC-009` §6.1 `4A.5`):
/// - Zero `.pdx` reads (`(t, at)` extracted via zero-alloc streaming scan on each event line).
/// - Acquires `MemPermit` BEFORE reading `.pjl` lines.
/// - Enforces `256 KiB` / `8,192`-node DOM cap + streaming 2-pass `MAX_HERDER_EVENTS_BYTES = 4 MiB`
///   in BOTH Pass 1 AND Pass 2 using [`HerderEventHook`].
/// - Returns serialized JSON `{ run, goal?, plan?, steps, events, totalEvents, nextFrom?, truncated? }`.
#[allow(clippy::too_many_arguments)]
pub async fn handle_herder_run_detail_bytes_with_pin<M: ReadPinMeta, O: Objects>(
    mut run: RunSummary,
    mut goal: Option<String>,
    mut plan: Option<String>,
    mut steps: Vec<HerderStep>,
    total_events: i64,
    pin_opt: Option<&ReadPin>,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    query: HerderDetailQuery,
) -> Result<Vec<u8>, ReadError> {
    if scope == ReadScope::Public {
        return Err(ReadError::not_found());
    }

    let from_u32 = u32::try_from(query.from.unwrap_or(0).max(0)).unwrap_or(u32::MAX);
    let max_count = query.limit.map(|l| l.clamp(1, 10_000));
    let to_u32 = match max_count {
        Some(lim) => from_u32.saturating_add(u32::try_from(lim).unwrap_or(10_000).saturating_sub(1)),
        None => u32::MAX,
    };

    let redact = scope != ReadScope::Owner;
    let mut permit = acquire_scope_read_permit(caps, scope)?;

    let mut redact_scope = PikaScope::new();
    if redact {
        redact_scope.discover_text(&run.title).map_err(map_mem_pool_err)?;
        redact_scope.discover_text(&run.repo).map_err(map_mem_pool_err)?;
        if let Some(ref g) = goal {
            redact_scope.discover_text(g).map_err(map_mem_pool_err)?;
        }
        if let Some(ref p) = plan {
            redact_scope.discover_text(p).map_err(map_mem_pool_err)?;
        }
        for step in &steps {
            redact_scope.discover_text(&step.key).map_err(map_mem_pool_err)?;
            redact_scope.discover_text(&step.id).map_err(map_mem_pool_err)?;
            redact_scope.discover_text(&step.role).map_err(map_mem_pool_err)?;
            if let Some(ref t) = step.task {
                redact_scope.discover_text(t).map_err(map_mem_pool_err)?;
            }
            if let Some(ref l) = step.label {
                redact_scope.discover_text(l).map_err(map_mem_pool_err)?;
            }
            if let Some(ref ph) = step.phase {
                redact_scope.discover_text(ph).map_err(map_mem_pool_err)?;
            }
        }
    }

    let mut events_json = Vec::with_capacity(4096);
    let mut last_emitted_seq: Option<u32> = None;
    let mut truncated_by_budget = false;
    let mut hit_count_limit = false;

    if let Some(pin) = pin_opt {
        // RFC-009 §6.1 4A.5: After acquiring the read permit, validate ONLY `.pdx` sidecars
        // intersecting `[from_u32, to_u32]` (preserving missing/transient/corrupt `.pdx` detection
        // without 200-subrequest `.pdx` storms on narrow 1-event pages).
        for seg in &pin.segments {
            if seg.end_seq <= i64::from(from_u32) || seg.start_seq > i64::from(to_u32) {
                continue;
            }
            let src = open_pdx_source(objs, seg).await?;
            for tag in [
                pika_core::pdx::SectionTag::Entries,
                pika_core::pdx::SectionTag::HerderEvents,
            ] {
                let _ = load_pdx_section(&src, codec, objs, tag).await?;
            }
        }
        if !redact {
            // Owner: single pass up to `MAX_HERDER_EVENTS_BYTES`.
            let mut ev_buf = Vec::with_capacity(2048);
            let mut emitted = 0usize;
            let mut read_err: Option<ReadError> = None;

            let res = stream_pinned_lines(
                pin,
                meta,
                objs,
                codec,
                clock,
                Some((from_u32, to_u32)),
                None,
                None,
                Some(&mut permit),
                |seq, _off, bytes| {
                    if seq < from_u32 || seq > to_u32 {
                        return Ok(());
                    }
                    if max_count.is_some_and(|m| emitted >= m) {
                        hit_count_limit = true;
                        return Err(CoreError::BadRequest(HERDER_BUDGET_STOP_SENTINEL.into()));
                    }
                    if let Err(e) = serialize_herder_event_line(seq, bytes, None, &mut ev_buf) {
                        read_err = Some(e);
                        return Err(CoreError::BadRequest(HERDER_BUDGET_STOP_SENTINEL.into()));
                    }
                    let sep = usize::from(emitted > 0);
                    if emitted > 0
                        && events_json
                            .len()
                            .saturating_add(sep)
                            .saturating_add(ev_buf.len())
                            > MAX_HERDER_EVENTS_BYTES
                    {
                        truncated_by_budget = true;
                        return Err(CoreError::BadRequest(HERDER_BUDGET_STOP_SENTINEL.into()));
                    }
                    if emitted > 0 {
                        events_json.push(b',');
                    }
                    events_json.extend_from_slice(&ev_buf);
                    emitted += 1;
                    last_emitted_seq = Some(seq);
                    Ok(())
                },
            )
            .await;

            if let Some(e) = read_err {
                return Err(e);
            }
            if let Err(e) = res
                && !truncated_by_budget
                && !hit_count_limit
            {
                return Err(map_mem_pool_err(e));
            }
        } else {
            // Non-Owner (`Agent`): streaming 2-pass with `HerderEventHook`, enforcing
            // `MAX_HERDER_EVENTS_BYTES` in BOTH Pass 1 AND Pass 2!
            let mut pass1_count = 0usize;
            let mut pass1_est = 0usize;
            let mut page_end_seq: Option<u32> = None;
            let mut pass1_truncated = false;

            let p1_res = stream_pinned_lines(
                pin,
                meta,
                objs,
                codec,
                clock,
                Some((from_u32, to_u32)),
                None,
                None,
                Some(&mut permit),
                |seq, _off, bytes| {
                    if seq < from_u32 || seq > to_u32 {
                        return Ok(());
                    }
                    if max_count.is_some_and(|m| pass1_count >= m) {
                        hit_count_limit = true;
                        return Err(CoreError::BadRequest(HERDER_BUDGET_STOP_SENTINEL.into()));
                    }
                    let text = std::str::from_utf8(bytes)
                        .map_err(|e| CoreError::BadRequest(format!("invalid utf8 herder line: {e}")))?;
                    let est = estimate_herder_event_bytes(text);
                    if pass1_count > 0
                        && pass1_est.saturating_add(est) > MAX_HERDER_EVENTS_BYTES
                    {
                        pass1_truncated = true;
                        return Err(CoreError::BadRequest(HERDER_BUDGET_STOP_SENTINEL.into()));
                    }
                    redact_scope.discover_with_hook(text, &HerderEventHook)?;
                    pass1_count += 1;
                    pass1_est = pass1_est.saturating_add(est);
                    page_end_seq = Some(seq);
                    Ok(())
                },
            )
            .await;

            if let Err(e) = p1_res
                && !pass1_truncated
                && !hit_count_limit
            {
                return Err(map_mem_pool_err(e));
            }
            redact_scope.check_limit().map_err(map_mem_pool_err)?;

            if let Some(end_seq) = page_end_seq {
                let mut ev_buf = Vec::with_capacity(2048);
                let mut emitted = 0usize;
                let mut pass2_truncated = false;
                let mut read_err: Option<ReadError> = None;

                let p2_res = stream_pinned_lines(
                    pin,
                    meta,
                    objs,
                    codec,
                    clock,
                    Some((from_u32, end_seq)),
                    None,
                    None,
                    Some(&mut permit),
                    |seq, _off, bytes| {
                        if emitted >= pass1_count || seq < from_u32 || seq > end_seq {
                            return Ok(());
                        }
                        if let Err(e) = serialize_herder_event_line(
                            seq,
                            bytes,
                            Some(&redact_scope),
                            &mut ev_buf,
                        ) {
                            read_err = Some(e);
                            return Err(CoreError::BadRequest(HERDER_BUDGET_STOP_SENTINEL.into()));
                        }
                        let sep = usize::from(emitted > 0);
                        if emitted > 0
                            && events_json
                                .len()
                                .saturating_add(sep)
                                .saturating_add(ev_buf.len())
                                > MAX_HERDER_EVENTS_BYTES
                        {
                            pass2_truncated = true;
                            return Err(CoreError::BadRequest(HERDER_BUDGET_STOP_SENTINEL.into()));
                        }
                        if emitted > 0 {
                            events_json.push(b',');
                        }
                        events_json.extend_from_slice(&ev_buf);
                        emitted += 1;
                        last_emitted_seq = Some(seq);
                        Ok(())
                    },
                )
                .await;

                if let Some(e) = read_err {
                    return Err(e);
                }
                if let Err(e) = p2_res
                    && !pass2_truncated
                {
                    return Err(map_mem_pool_err(e));
                }
                truncated_by_budget = pass1_truncated || pass2_truncated;
            }
        }
    }

    if redact {
        redact_scope.check_limit().map_err(map_mem_pool_err)?;
        run.title = redact_scope
            .apply_text(&run.title)
            .map_err(map_mem_pool_err)?
            .into_owned();
        run.repo = redact_scope
            .apply_text(&run.repo)
            .map_err(map_mem_pool_err)?
            .into_owned();
        if let Some(ref mut g) = goal {
            *g = redact_scope
                .apply_text(g)
                .map_err(map_mem_pool_err)?
                .into_owned();
        }
        if let Some(ref mut p) = plan {
            *p = redact_scope
                .apply_text(p)
                .map_err(map_mem_pool_err)?
                .into_owned();
        }
        for step in &mut steps {
            step.key = redact_scope
                .apply_text(&step.key)
                .map_err(map_mem_pool_err)?
                .into_owned();
            step.id = redact_scope
                .apply_text(&step.id)
                .map_err(map_mem_pool_err)?
                .into_owned();
            step.role = redact_scope
                .apply_text(&step.role)
                .map_err(map_mem_pool_err)?
                .into_owned();
            if let Some(ref mut t) = step.task {
                *t = redact_scope
                    .apply_text(t)
                    .map_err(map_mem_pool_err)?
                    .into_owned();
            }
            if let Some(ref mut l) = step.label {
                *l = redact_scope
                    .apply_text(l)
                    .map_err(map_mem_pool_err)?
                    .into_owned();
            }
            if let Some(ref mut ph) = step.phase {
                *ph = redact_scope
                    .apply_text(ph)
                    .map_err(map_mem_pool_err)?
                    .into_owned();
            }
        }
    }

    let more_after_last = last_emitted_seq.is_some_and(|last| i64::from(last) + 1 < total_events);
    let truncated = truncated_by_budget || (hit_count_limit && more_after_last);
    let next_from = if truncated {
        last_emitted_seq.map(|last| i64::from(last) + 1)
    } else {
        None
    };

    let mut out = Vec::with_capacity(events_json.len() + 2048);
    out.extend_from_slice(br#"{"run":"#);
    serde_json::to_writer(&mut out, &run).map_err(|_| ReadError::new(500, "internal_error"))?;
    if let Some(ref g) = goal {
        out.extend_from_slice(br#","goal":"#);
        write_json_quoted(g, &mut out).map_err(|_| ReadError::new(500, "internal_error"))?;
    }
    if let Some(ref p) = plan {
        out.extend_from_slice(br#","plan":"#);
        write_json_quoted(p, &mut out).map_err(|_| ReadError::new(500, "internal_error"))?;
    }
    out.extend_from_slice(br#","steps":"#);
    serde_json::to_writer(&mut out, &steps).map_err(|_| ReadError::new(500, "internal_error"))?;
    out.extend_from_slice(br#","events":["#);
    out.extend_from_slice(&events_json);
    let _ = write!(out, r#"],"totalEvents":{total_events}"#);
    if let Some(nf) = next_from {
        let _ = write!(out, r#","nextFrom":{nf}"#);
    }
    if truncated {
        out.extend_from_slice(br#","truncated":true"#);
    }
    out.push(b'}');
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_herder_run_detail_with_pin<M: ReadPinMeta, O: Objects>(
    run: RunSummary,
    goal: Option<String>,
    plan: Option<String>,
    steps: Vec<HerderStep>,
    total_events: i64,
    pin_opt: Option<&ReadPin>,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    query: HerderDetailQuery,
) -> Result<RunDetail, ReadError> {
    let bytes = handle_herder_run_detail_bytes_with_pin(
        run,
        goal,
        plan,
        steps,
        total_events,
        pin_opt,
        meta,
        objs,
        codec,
        clock,
        caps,
        scope,
        query,
    )
    .await?;
    serde_json::from_slice(&bytes).map_err(|_| ReadError::new(500, "internal_error"))
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_herder_run_detail_bytes<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    run_id: &str,
    query: HerderDetailQuery,
) -> Result<Vec<u8>, ReadError> {
    if scope == ReadScope::Public {
        return Err(ReadError::not_found());
    }

    let base = meta
        .read(|tx| {
            let Some(r) = tx.query_opt(
                "SELECT run_id, node_id, repo, title, finished_status, verdict, started_at, last_at, event_count, step_count, session_id, rid, goal_md, plan_md \
                 FROM herder_runs WHERE run_id = ?1",
                sql_params!(run_id),
            )?
            else {
                return Ok(None);
            };
            let event_count = r.get_i64(8)?;
            let rid = r.get_i64(11)?;
            let goal_md = r.get_opt_str(12)?.map(str::to_owned);
            let plan_md = r.get_opt_str(13)?.map(str::to_owned);
            let names = load_device_names_tx(tx)?;
            let run = run_summary_from_row(&r, &names)?;
            if scope != ReadScope::Owner
                && let Some(ref s) = run.session_id
                && let Some(sess_sid) = tx.query_scalar::<i64>(
                    "SELECT sid FROM sessions WHERE id = ?1",
                    sql_params!(s),
                )?
                && is_session_hidden_tx(tx, sess_sid, s)?
            {
                return Ok(None);
            }
            let step_rows = tx.query_map(
                "SELECT first_seq, key, id, role, status, task, label, phase, attempts, session_id, commit_sha, started_at, ended_at \
                 FROM herder_steps WHERE rid = ?1 ORDER BY first_seq ASC, key ASC",
                sql_params!(rid),
                |sr| herder_step_from_row(tx, run_id, sr),
            )?;
            let steps: Vec<HerderStep> = step_rows.into_iter().map(|(_, s)| s).collect();
            Ok(Some((run, steps, goal_md, plan_md, event_count)))
        })
        .map_err(ReadError::from_err)?
        .ok_or_else(ReadError::not_found)?;

    let (run, steps, goal, plan, total_events) = base;

    let stream_key = format!("herder:{run_id}");
    let now_ms = clock.now_ms();
    let pin_opt = meta
        .read(
            |r| match acquire_read_pin(r, cfg, &stream_key, ReadScope::Owner, now_ms) {
                Ok(pin) => Ok(Ok(Some(pin))),
                Err(CoreError::NotFound(_)) => Ok(Ok(None)),
                Err(_) => Ok(Err(ReadError::new(503, "read_unavailable"))),
            },
        )
        .map_err(ReadError::from_err)??;

    handle_herder_run_detail_bytes_with_pin(
        run,
        goal,
        plan,
        steps,
        total_events,
        pin_opt.as_ref(),
        meta,
        objs,
        codec,
        clock,
        caps,
        scope,
        query,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_herder_run_detail<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    run_id: &str,
    query: HerderDetailQuery,
) -> Result<RunDetail, ReadError> {
    let bytes = handle_herder_run_detail_bytes(
        cfg, meta, objs, codec, clock, caps, scope, run_id, query,
    )
    .await?;
    serde_json::from_slice(&bytes).map_err(|_| ReadError::new(500, "internal_error"))
}
