use std::collections::HashMap;

use pika_core::pdx::{PdxHerderEvent, decode_pdx};
use pika_core::pjl_cursor::stream_pinned_lines;
use pika_core::read_pin::{ReadScope, acquire_read_pin};
use pika_core::redact::Scope;
use pika_core::sql_params;
use pika_core::traits::{Clock, Meta, MetaReadExt, Objects, SqlRow, SqlVal, ZstdCodec};
use pika_core::util::{format_iso_ms, parse_json_lenient};
use pika_core::{CoreError, EngineConfig};
use serde::Serialize;
use serde_json::{Value, json};

use crate::platform::IsolateCaps;

use super::{
    Page, ReadError, acquire_scope_read_permit, build_page, is_session_hidden_tx,
    load_device_names_tx, map_mem_pool_err, map_object_err, parse_cursor_i64_str,
};

const RUN_LIMIT: i64 = 50;
const MAX_RUN_LIMIT: i64 = 500;

#[derive(Debug, Clone, Default)]
pub struct HerderListQuery {
    pub limit: Option<i64>,
    pub cursor: Option<String>,
    pub repo: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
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

#[derive(Debug, Clone, Serialize)]
pub struct HerderEvent {
    pub seq: i64,
    pub t: Option<String>,
    pub at: Option<String>,
    pub data: Value,
}

#[derive(Debug, Clone, Serialize)]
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

#[derive(Debug, Serialize)]
pub struct RunDetail {
    pub run: RunSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    pub events: Vec<HerderEvent>,
    pub steps: Vec<HerderStep>,
}

fn run_summary_from_row(r: &SqlRow, names: &HashMap<String, String>) -> anyhow::Result<RunSummary> {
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
            "SELECT run_id, device, repo, title, finished_status, verdict, started_at, last_at, event_count, step_count, session_id \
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
            sql.push_str(
                " AND (session_id IS NULL OR NOT EXISTS (\
                 SELECT 1 FROM sessions s WHERE s.id = herder_runs.session_id AND (\
                 EXISTS (SELECT 1 FROM hidden_sessions h WHERE h.id = s.id) OR \
                 EXISTS (SELECT 1 FROM session_hidden sh WHERE sh.sid = s.sid))))",
            );
        }
        sql.push_str(&format!(" ORDER BY last_at DESC, run_id DESC LIMIT ?{idx}"));
        params.push((limit + 1).into());

        let runs = tx.query_map(&sql, &params, |r| run_summary_from_row(r, &names))?;
        let mut page_res = build_page(runs, limit, |run| {
            vec![json!(run.last_at_ms), json!(run.run_id)]
        });
        if scope != ReadScope::Owner {
            let mut sc = Scope::new();
            for run in &mut page_res.items {
                sc.text(&mut run.title);
                sc.text(&mut run.repo);
            }
            sc.finish();
        }
        Ok(page_res)
    })
    .map_err(ReadError::from_err)
}

async fn load_herder_document<M: Meta, O: Objects>(
    meta: &M,
    objs: &O,
    doc_key: &str,
) -> Result<Option<String>, ReadError> {
    let row = meta
        .read(|tx| {
            tx.query_opt_map(
                "SELECT inline_content, object_key FROM documents WHERE key = ?1",
                sql_params!(doc_key),
                |r| {
                    let mut c = r.cursor();
                    Ok((c.take::<Option<String>>()?, c.take::<Option<String>>()?))
                },
            )
        })
        .map_err(ReadError::from_err)?;
    let Some((inline, object_key)) = row else {
        return Ok(None);
    };
    if let Some(content) = inline {
        return Ok(Some(content));
    }
    if let Some(obj_key) = object_key {
        let bytes = objs
            .get_all(&obj_key)
            .await
            .map_err(|e| map_object_err(e, "object_not_found"))?;
        let text = String::from_utf8(bytes)
            .map_err(|e| ReadError::from_err(anyhow::anyhow!("utf8 document {obj_key}: {e}")))?;
        return Ok(Some(text));
    }
    Ok(None)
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
) -> Result<RunDetail, ReadError> {
    if scope == ReadScope::Public {
        return Err(ReadError::not_found());
    }

    let base = meta
        .read(|tx| {
            let Some(r) = tx.query_opt(
                "SELECT run_id, device, repo, title, finished_status, verdict, started_at, last_at, event_count, step_count, session_id, rid \
                 FROM herder_runs WHERE run_id = ?1",
                sql_params!(run_id),
            )?
            else {
                return Ok(None);
            };
            let rid = r.get_i64(11)?;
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
            let steps = tx.query_map(
                "SELECT key, id, role, status, task, label, phase, attempts, session_id, commit_sha, started_at, ended_at \
                 FROM herder_steps WHERE rid = ?1 ORDER BY first_seq ASC",
                sql_params!(rid),
                |sr| {
                    let mut c = sr.cursor();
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
                    Ok(HerderStep {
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
                    })
                },
            )?;
            Ok(Some((run, steps)))
        })
        .map_err(ReadError::from_err)?
        .ok_or_else(ReadError::not_found)?;

    let (mut run, mut steps) = base;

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

    let mut events: Vec<HerderEvent> = Vec::new();
    if let Some(pin) = pin_opt {
        let mut metas: HashMap<u32, PdxHerderEvent> = HashMap::new();
        for seg in &pin.segments {
            let pdx_bytes = objs
                .get_all(&seg.sidecar)
                .await
                .map_err(|e| map_object_err(e, "read_unavailable"))?;
            let pdx = decode_pdx(codec, &pdx_bytes)
                .map_err(|e| ReadError::from_err(anyhow::anyhow!("{e}")))?;
            for ev in pdx.herder_events {
                metas.insert(ev.seq, ev);
            }
        }
        let _permit = acquire_scope_read_permit(caps, scope)?;
        stream_pinned_lines(
            &pin,
            meta,
            objs,
            codec,
            clock,
            None,
            Some((0, pin.snapshot_end_off)),
            None,
            |seq, _off, bytes| {
                let raw = String::from_utf8_lossy(bytes).into_owned();
                let parsed = parse_json_lenient(&raw).unwrap_or(Value::String(raw.clone()));
                let (t, at) = if let Some(m) = metas.get(&seq) {
                    (m.t.clone(), m.at)
                } else {
                    (
                        parsed.get("t").and_then(Value::as_str).map(str::to_owned),
                        pika_core::fold::time_field(&parsed, "at"),
                    )
                };
                events.push(HerderEvent {
                    seq: i64::from(seq),
                    t,
                    at: at.map(format_iso_ms),
                    data: parsed,
                });
                Ok(())
            },
        )
        .await
        .map_err(map_mem_pool_err)?;
    }

    let mut goal = load_herder_document(meta, objs, &format!("herder:{run_id}:goal.md")).await?;
    let mut plan = load_herder_document(meta, objs, &format!("herder:{run_id}:plan.md")).await?;

    if scope != ReadScope::Owner {
        let mut redact_scope = Scope::new();
        redact_scope.text(&mut run.title);
        redact_scope.text(&mut run.repo);
        if let Some(ref mut g) = goal {
            redact_scope.text(g);
        }
        if let Some(ref mut p) = plan {
            redact_scope.text(p);
        }
        for ev in &mut events {
            match &mut ev.data {
                Value::Object(fields) => {
                    for (k, v) in fields.iter_mut() {
                        if k == "data" || k == "args" {
                            redact_scope.content(v);
                        } else {
                            redact_scope.strings(v);
                        }
                    }
                }
                other => redact_scope.strings(other),
            }
        }
        for step in &mut steps {
            redact_scope.text(&mut step.key);
            redact_scope.text(&mut step.id);
            redact_scope.text(&mut step.role);
            if let Some(ref mut t) = step.task {
                redact_scope.text(t);
            }
            if let Some(ref mut l) = step.label {
                redact_scope.text(l);
            }
            if let Some(ref mut p) = step.phase {
                redact_scope.text(p);
            }
        }
        redact_scope.finish();
    }

    Ok(RunDetail {
        run,
        goal,
        plan,
        events,
        steps,
    })
}
