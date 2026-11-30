//! Herder runs list and detail (`herder_runs`, `herder_steps`, `documents` inline/object,
//! and herder journal events via `ReadPin`).

use pika_core::EngineConfig;
use pika_core::traits::{Objects, ObjectsError};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::Serialize;
use serde_json::{Value, json};

use super::stream_data::{load_herder_journal_lines, map_object_miss};
use super::{DeviceNames, Page, Params, ReadError, ReadResult, ApiReadResult, cursor_int, cursor_str, iso, page};
use crate::meta::RusqliteMeta;
use crate::objects::LocalObjects;
use crate::util::{format_iso_ms, parse_json_lenient};

pub const RUN_LIMIT: i64 = 50;
pub const MAX_RUN_LIMIT: i64 = 500;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSummary {
    pub run_id: String,
    pub device: String,
    /// Filled from the device's row after the query; see `DeviceNames`.
    pub device_name: String,
    pub repo: String,
    pub title: String,
    /// `running` until `run.finished`, then that event's status.
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
    pub started_at: Option<String>,
    pub last_at: Option<String>,
    pub step_count: i64,
    /// The orchestrating pi session, from `run.started`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip)]
    pub(crate) last_at_ms: i64,
}

#[derive(Debug, Serialize)]
pub struct Event {
    pub seq: i64,
    pub t: Option<String>,
    pub at: Option<String>,
    pub data: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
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
    pub events: Vec<Event>,
    pub steps: Vec<Step>,
}

const RUN_COLUMNS: &str =
    "run_id, device, repo, title, finished_status, verdict, started_at, last_at, event_count, step_count, session_id";

fn run_summary(r: &Row) -> rusqlite::Result<RunSummary> {
    let last_at: i64 = r.get(7)?;
    let has_time = r.get::<_, i64>(8)? > 0 && last_at != 0;
    let started_at: Option<i64> = r.get(6)?;
    Ok(RunSummary {
        run_id: r.get(0)?,
        device: r.get(1)?,
        device_name: String::new(),
        repo: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
        title: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
        status: r.get::<_, Option<String>>(4)?.unwrap_or_else(|| "running".into()),
        verdict: r.get(5)?,
        started_at: iso(if has_time { started_at } else { None }),
        last_at: iso(has_time.then_some(last_at)),
        step_count: r.get(9)?,
        session_id: r.get(10)?,
        last_at_ms: last_at,
    })
}

/// Runs newest `lastAt` first; `repo` keeps only the runs of that repository, as `RunSummary.repo` names it.
pub fn list_conn(conn: &Connection, p: &Params) -> ReadResult<Page<RunSummary>> {
    let limit = p.limit(RUN_LIMIT, MAX_RUN_LIMIT)?;
    let repo = p.get("repo");
    let items = match p.cursor()? {
        Some(key) => {
            let (last_at, run_id) = (cursor_int(&key, 0)?, cursor_str(&key, 1)?);
            conn.prepare_cached(&format!(
                "SELECT {RUN_COLUMNS} FROM herder_runs WHERE last_at <= ?1 AND (last_at < ?1 OR run_id < ?2)
                 AND (?4 IS NULL OR repo = ?4) ORDER BY last_at DESC, run_id DESC LIMIT ?3"
            ))?
            .query_map(params![last_at, run_id, limit + 1, repo], run_summary)?
            .collect::<rusqlite::Result<Vec<_>>>()?
        }
        None => conn
            .prepare_cached(&format!(
                "SELECT {RUN_COLUMNS} FROM herder_runs WHERE ?2 IS NULL OR repo = ?2 ORDER BY last_at DESC, run_id DESC LIMIT ?1"
            ))?
            .query_map(params![limit + 1, repo], run_summary)?
            .collect::<rusqlite::Result<Vec<_>>>()?,
    };
    let names = DeviceNames::load(conn)?;
    let items = items.into_iter().map(|r| RunSummary { device_name: names.of(&r.device), ..r }).collect();
    Ok(page(items, limit, |r| vec![json!(r.last_at_ms), json!(r.run_id)]))
}

pub fn list(meta: &RusqliteMeta, p: &Params) -> ApiReadResult<Page<RunSummary>> {
    Ok(meta.with_reader(|conn| Ok(list_conn(conn, p)?))?)
}

async fn load_document(
    meta: &RusqliteMeta,
    objs: &LocalObjects,
    run_id: &str,
    key: &str,
) -> ApiReadResult<Option<String>> {
    let row: Option<(Option<String>, Option<String>)> = meta.with_reader(|conn| {
        Ok(conn
            .prepare_cached("SELECT inline_content, object_key FROM documents WHERE key = ?1")?
            .query_row([key], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?)
    })?;
    let Some((inline, object_key)) = row else {
        return Ok(None);
    };
    if let Some(content) = inline {
        return Ok(Some(content));
    }
    if let Some(obj_key) = object_key {
        let bytes = match objs.get_all(&obj_key).await {
            Ok(b) => b,
            Err(ObjectsError::NotFound(m)) => {
                return Err(map_object_miss(meta, &format!("herder:{run_id}"), m).await.into());
            }
            Err(e) => return Err(pika_core::CoreError::from(e).into()),
        };
        let text = String::from_utf8(bytes)
            .map_err(|e| super::ApiReadError::Internal(anyhow::anyhow!("utf8 document {obj_key}: {e}")))?;
        return Ok(Some(text));
    }
    Ok(None)
}

pub async fn detail(
    cfg: &EngineConfig,
    meta: &RusqliteMeta,
    objs: &LocalObjects,
    run_id: &str,
) -> ApiReadResult<RunDetail> {
    let (rid, run, steps) = meta.with_reader(|conn| {
        let row: Option<(
            i64,
            String,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<i64>,
            i64,
            i64,
            i64,
            Option<String>,
        )> = conn
            .prepare_cached(
                "SELECT rid, run_id, device, repo, title, finished_status, verdict, started_at, last_at,
                        event_count, step_count, session_id
                 FROM herder_runs WHERE run_id = ?1",
            )?
            .query_row([run_id], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                    r.get(11)?,
                ))
            })
            .optional()?;
        let Some((rid, run_id_col, device, repo, title, finished_status, verdict, started_at, last_at, event_count, step_count, session_id)) = row else {
            return Err(ReadError::NotFound.into());
        };
        let names = DeviceNames::load(conn)?;
        let has_time = event_count > 0 && last_at != 0;
        let run = RunSummary {
            run_id: run_id_col,
            device_name: names.of(&device),
            device,
            repo: repo.unwrap_or_default(),
            title: title.unwrap_or_default(),
            status: finished_status.unwrap_or_else(|| "running".into()),
            verdict,
            started_at: if has_time { started_at.map(format_iso_ms) } else { None },
            last_at: has_time.then_some(last_at).map(format_iso_ms),
            step_count,
            session_id,
            last_at_ms: last_at,
        };

        let mut steps: Vec<Step> = conn
            .prepare_cached(
                "SELECT key, id, task, role, label, phase, status, attempts, session_id, commit_sha, started_at, ended_at
                 FROM herder_steps WHERE rid = ?1 ORDER BY first_seq",
            )?
            .query_map([rid], |r| {
                let key: String = r.get(0)?;
                Ok(Step {
                    id: r.get::<_, Option<String>>(1)?.unwrap_or_else(|| key.clone()),
                    key,
                    task: r.get(2)?,
                    role: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                    label: r.get(4)?,
                    phase: r.get(5)?,
                    status: r.get(6)?,
                    attempts: r.get(7)?,
                    session_id: r.get(8)?,
                    commit: r.get(9)?,
                    started_at: r.get::<_, Option<i64>>(10)?.map(format_iso_ms),
                    ended_at: r.get::<_, Option<i64>>(11)?.map(format_iso_ms),
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let mut linked = conn.prepare_cached(
            "SELECT s.id FROM session_links l JOIN sessions s USING (sid)
             WHERE l.herder_run_id = ?1 AND l.herder_step_key = ?2
             ORDER BY l.herder_launch DESC, l.herder_attempt DESC, s.started_at DESC, s.id DESC LIMIT 1",
        )?;
        for step in steps.iter_mut().filter(|s| s.session_id.is_none()) {
            step.session_id = linked.query_row(params![run_id, step.key], |r| r.get(0)).optional()?;
        }
        Ok((rid, run, steps))
    })?;
    let _ = rid;

    let journal_lines = load_herder_journal_lines(cfg, meta, objs, run_id).await?;
    let events = journal_lines
        .into_iter()
        .map(|(seq, t, at, text)| Event {
            seq,
            t,
            at: at.map(format_iso_ms),
            data: parse_json_lenient(&text).unwrap_or(Value::String(text)),
        })
        .collect();

    let goal = load_document(meta, objs, run_id, &format!("herder:{run_id}:goal.md")).await?;
    let plan = load_document(meta, objs, run_id, &format!("herder:{run_id}:plan.md")).await?;

    Ok(RunDetail {
        run,
        goal,
        plan,
        events,
        steps,
    })
}
