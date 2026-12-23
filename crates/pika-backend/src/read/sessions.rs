use std::collections::{BTreeSet, HashMap, HashSet};

use pika_core::catalog::{HIDDEN_SESSION_IDS_SQL, chunk_params, placeholders};
use pika_core::fold::TITLE_CHARS;
use pika_core::read_pin::ReadScope;
use pika_core::redact::PikaScope;
use pika_core::sql_params;
use pika_core::traits::{Meta, MetaRead, MetaReadExt, SqlRow, SqlVal};
use pika_core::util::{self, bare_model, format_iso_ms};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{
    Page, ReadError, Tokens, bad_read, build_page, is_row_visible_in_scope_fast,
    load_device_names_tx, load_hidden_session_ids_tx, load_published_projects_tx,
    map_mem_pool_err, parse_cursor_i64_str, verify_session_visible_tx,
};

const LIST_LIMIT: i64 = 50;
const MAX_LIST_LIMIT: i64 = 500;

pub(super) const SUMMARY_COLUMNS: &str = "s.id, s.node_id, s.project, s.cwd, s.title, s.started_at, s.last_at, s.entry_count, \
     s.models, s.input, s.output, s.cache_read, s.cache_write, s.cost, s.parent_session_id, s.link, s.child_count, \
     s.herder_run_id, s.repository, s.kind, s.project_key, s.is_child_link";
pub(super) const SUMMARY_AFTER_IDX: usize = 22;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub device: String,
    pub device_name: String,
    pub kind: String,
    pub project: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_key: Option<String>,
    pub cwd: String,
    pub title: String,
    pub started_at: Option<String>,
    pub last_at: Option<String>,
    pub duration_ms: i64,
    pub entry_count: i64,
    pub models: Vec<String>,
    pub tokens: Tokens,
    pub cost: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    pub is_child_link: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<Value>,
    pub child_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub herder_run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cloud_conversation_id: Option<String>,
    #[serde(skip)]
    pub last_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildSession {
    #[serde(flatten)]
    pub summary: SessionSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SessionDetail {
    #[serde(flatten)]
    pub summary: SessionSummary,
    pub children: Vec<ChildSession>,
}

fn strip_public_summary(s: &mut SessionSummary) {
    s.link = None;
    s.herder_run_id = None;
    s.hidden = None;
    s.hidden_by = None;
    s.cloud_conversation_id = None;
}

fn scrub_summary_with_scope<'a>(sc: &mut PikaScope<'a>, summary: &'a mut SessionSummary) {
    sc.cut_text(&mut summary.title, TITLE_CHARS);
    if let Some(ref mut link) = summary.link {
        sc.content(link);
    }
}

/// Response-scoped, fail-closed summary scrub (`RFC-009` §3.3): an overflowing scope is
/// `503 scope_limit_exceeded`, never a `500` or an unscrubbed `200`.
fn scrub_summary_in_scope(summary: &mut SessionSummary, scope: ReadScope) -> Result<(), ReadError> {
    if scope == ReadScope::Owner {
        return Ok(());
    }
    let mut s = PikaScope::new();
    scrub_summary_with_scope(&mut s, summary);
    s.finish().map_err(map_mem_pool_err)
}

pub(super) fn summary_from_row_inner(
    r: &SqlRow,
    names: &HashMap<String, String>,
    is_tree: bool,
) -> anyhow::Result<SessionSummary> {
    let mut c = r.cursor();
    let (id, device): (String, String) = (c.take()?, c.take()?);
    let device_name = names.get(&device).cloned().unwrap_or_else(|| device.clone());
    let (project, cwd, title) = (
        c.opt_str()?.unwrap_or("").to_owned(),
        c.opt_str()?.unwrap_or("").to_owned(),
        c.opt_str()?.unwrap_or("").to_owned(),
    );
    let (started_at, last_at, entry_count): (Option<i64>, i64, i64) =
        (c.take()?, c.take()?, c.take()?);
    let models: Vec<String> = c.opt_json_or_default()?;
    let tokens = Tokens {
        input: c.take()?,
        output: c.take()?,
        cache_read: c.take()?,
        cache_write: c.take()?,
    };
    let (cost, parent_session_id): (f64, Option<String>) = (c.take()?, c.take()?);
    let link = c
        .opt_str()?
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let (child_count, herder_run_id, repository): (i64, Option<String>, Option<String>) =
        (c.take()?, c.take()?, c.take()?);
    let kind = c.opt_str()?.unwrap_or("agent").to_owned();
    let (project_key, is_child_link): (Option<String>, bool) = (c.take()?, c.take()?);

    let has_time = if is_tree {
        entry_count > 0 && last_at != 0
    } else {
        entry_count > 0 && (started_at.is_some() || last_at != 0)
    };
    let last = has_time.then_some(last_at);
    let started = if has_time {
        if is_tree {
            started_at
        } else {
            started_at.or(last)
        }
    } else {
        None
    };

    Ok(SessionSummary {
        id,
        device,
        device_name,
        kind,
        project,
        project_key,
        cwd,
        title,
        started_at: started.map(format_iso_ms),
        last_at: last.map(format_iso_ms),
        duration_ms: started.zip(last).map_or(0, |(s, l)| (l - s).max(0)),
        entry_count,
        models,
        tokens,
        cost,
        parent_session_id,
        is_child_link,
        link,
        child_count,
        herder_run_id,
        repository,
        hidden: None,
        hidden_by: None,
        cloud_conversation_id: None,
        last_at_ms: last_at,
    })
}

pub(super) fn populate_cloud_conversation_ids_tx<'a>(
    tx: &dyn MetaRead,
    summaries: impl IntoIterator<Item = &'a mut SessionSummary>,
) -> anyhow::Result<()> {
    let mut items: Vec<&mut SessionSummary> = summaries.into_iter().collect();
    if items.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = items.iter().map(|s| s.id.clone()).collect();
    let map = pika_core::catalog::lookup_cloud_conversation_ids_by_sessions(tx, &ids)?;
    if !map.is_empty() {
        for s in &mut items {
            if let Some(cid) = map.get(&s.id) {
                s.cloud_conversation_id = Some(cid.clone());
            }
        }
    }
    Ok(())
}

fn summary_from_row(r: &SqlRow, names: &HashMap<String, String>) -> anyhow::Result<SessionSummary> {
    summary_from_row_inner(r, names, false)
}

fn hidden_by_tx(tx: &dyn MetaRead, id: &str) -> anyhow::Result<Option<String>> {
    let mut seen = HashSet::new();
    let mut current = Some(id.to_owned());
    while let Some(cid) = current.take() {
        if !seen.insert(cid.clone()) {
            break;
        }
        let flagged = tx.exists(
            "SELECT 1 FROM hidden_sessions WHERE id = ?1",
            sql_params!(&cid),
        )?;
        let private_link = tx.exists(
            "SELECT 1 FROM sessions s JOIN session_links l ON l.sid = s.sid \
             WHERE s.id = ?1 \
               AND (l.agent_type IN ('memory-dream', 'foreman-arena') \
                    OR (l.data IS NOT NULL AND json_valid(l.data) AND json_extract(l.data, '$.foremanArena') = 1))",
            sql_params!(&cid),
        )?;
        if flagged || private_link {
            return Ok(Some(cid));
        }
        current = tx
            .query_scalar::<Option<String>>(
                "SELECT parent_session_id FROM sessions WHERE id = ?1",
                sql_params!(&cid),
            )?
            .flatten();
    }
    Ok(None)
}

fn load_hidden_id_set_tx(tx: &dyn MetaRead) -> anyhow::Result<HashSet<String>> {
    load_hidden_session_ids_tx(tx)
}

fn mark_summary_hidden_tx(
    tx: &dyn MetaRead,
    hidden_ids: &HashSet<String>,
    cache: &mut HashMap<String, Option<String>>,
    summary: &mut SessionSummary,
) -> anyhow::Result<()> {
    let is_hidden = hidden_ids.contains(&summary.id);
    summary.hidden = Some(is_hidden);
    summary.hidden_by = None;
    if is_hidden {
        if !cache.contains_key(&summary.id) {
            cache.insert(summary.id.clone(), hidden_by_tx(tx, &summary.id)?);
        }
        summary.hidden_by = cache.get(&summary.id).cloned().flatten();
    }
    Ok(())
}

fn batch_visible_child_counts_tx(
    tx: &dyn MetaRead,
    hidden_ids: &HashSet<String>,
    published: &BTreeSet<String>,
    parent_ids: &[String],
    scope: ReadScope,
) -> anyhow::Result<HashMap<String, i64>> {
    let mut counts: HashMap<String, i64> = HashMap::new();
    for chunk in chunk_params(parent_ids, 0, 1) {
        let ph = placeholders(1, chunk.len());
        let params: Vec<SqlVal> = chunk.iter().cloned().map(SqlVal::Text).collect();
        let sql = format!(
            "SELECT parent_session_id, id, project_key FROM sessions WHERE parent_session_id IN ({ph})"
        );
        for r in tx.query(&sql, &params)? {
            let pid = r.get_str(0)?;
            let cid = r.get_str(1)?;
            let pkey = r.get_opt_str(2)?;
            if is_row_visible_in_scope_fast(hidden_ids, published, cid, pkey, scope) {
                *counts.entry(pid.to_owned()).or_insert(0) += 1;
            }
        }
    }
    Ok(counts)
}

fn batch_session_visibility_tx(
    tx: &dyn MetaRead,
    hidden_ids: &HashSet<String>,
    published: &BTreeSet<String>,
    ext_ids: &[String],
    scope: ReadScope,
) -> anyhow::Result<HashMap<String, bool>> {
    let mut vis: HashMap<String, bool> = HashMap::with_capacity(ext_ids.len());
    if scope == ReadScope::Owner {
        for id in ext_ids {
            vis.insert(id.clone(), true);
        }
        return Ok(vis);
    }
    for chunk in chunk_params(ext_ids, 0, 1) {
        let ph = placeholders(1, chunk.len());
        let params: Vec<SqlVal> = chunk.iter().cloned().map(SqlVal::Text).collect();
        let sql = format!("SELECT id, project_key FROM sessions WHERE id IN ({ph})");
        for r in tx.query(&sql, &params)? {
            let id = r.get_str(0)?;
            let pkey = r.get_opt_str(1)?;
            vis.insert(
                id.to_owned(),
                is_row_visible_in_scope_fast(hidden_ids, published, id, pkey, scope),
            );
        }
    }
    Ok(vis)
}

fn push_public_project_filter(
    sql: &mut String,
    params: &mut Vec<SqlVal>,
    idx: &mut usize,
    alias: &str,
    published: &BTreeSet<String>,
) {
    let canonical: Vec<&String> = published
        .iter()
        .filter(|entry| util::is_canonical_project_key(entry))
        .collect();
    if canonical.is_empty() {
        sql.push_str(" AND 1=0");
        return;
    }
    sql.push_str(&format!(
        " AND {alias}.project_key IN ({})",
        placeholders(*idx, canonical.len())
    ));
    for k in canonical {
        params.push(SqlVal::Text(k.clone()));
        *idx += 1;
    }
}

#[derive(Debug, Clone, Default)]
pub struct SessionListQuery {
    pub root: bool,
    pub kind: Option<String>,
    pub project: Option<String>,
    pub project_key: Option<String>,
    pub repository: Option<String>,
    pub model: Option<String>,
    pub device: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub q: Option<String>,
    pub limit: Option<i64>,
    pub cursor: Option<String>,
}

pub fn handle_list_sessions<M: Meta>(
    meta: &M,
    scope: ReadScope,
    query: SessionListQuery,
) -> Result<Page<SessionSummary>, ReadError> {
    let kind_filter = match query.kind.as_deref().filter(|s| !s.is_empty()) {
        None | Some("all") => None,
        Some("agent") => Some("agent"),
        Some("conversation") => Some("conversation"),
        Some(_) => return Err(bad_read("kind must be agent, conversation, or all")),
    };
    let limit = query.limit.unwrap_or(LIST_LIMIT).clamp(1, MAX_LIST_LIMIT);
    let cursor_key = parse_cursor_i64_str(query.cursor.as_deref())?;

    meta.read(|tx| {
        let published = load_published_projects_tx(tx)?;
        if scope == ReadScope::Public && published.is_empty() {
            return Ok(Page {
                items: Vec::new(),
                next_cursor: None,
            });
        }
        let names = load_device_names_tx(tx)?;

        let mut sql = format!("SELECT {SUMMARY_COLUMNS}, s.sid FROM sessions s WHERE 1=1");
        let mut params: Vec<SqlVal> = Vec::new();
        let mut idx = 1usize;

        if scope != ReadScope::Owner {
            sql.push_str(&format!(" AND s.id NOT IN ({HIDDEN_SESSION_IDS_SQL})"));
        }
        if scope == ReadScope::Public {
            push_public_project_filter(&mut sql, &mut params, &mut idx, "s", &published);
        }
        if query.root {
            sql.push_str(
                " AND NOT EXISTS (SELECT 1 FROM sessions parent WHERE parent.id = s.parent_session_id",
            );
            if scope != ReadScope::Owner {
                sql.push_str(&format!(" AND parent.id NOT IN ({HIDDEN_SESSION_IDS_SQL})"));
                if scope == ReadScope::Public {
                    push_public_project_filter(
                        &mut sql,
                        &mut params,
                        &mut idx,
                        "parent",
                        &published,
                    );
                }
            }
            sql.push(')');
        }
        let mut push_cond = |clause: &str, val: SqlVal| {
            sql.push_str(&clause.replace("?N", &format!("?{idx}")));
            params.push(val);
            idx += 1;
        };
        for (col, opt) in [
            ("s.kind", kind_filter),
            ("s.project", query.project.as_deref()),
            ("s.project_key", query.project_key.as_deref()),
            ("s.repository", query.repository.as_deref()),
            ("s.node_id", query.device.as_deref()),
        ] {
            if let Some(v) = opt.filter(|s| !s.is_empty()) {
                push_cond(&format!(" AND {col} = ?N"), v.into());
            }
        }
        if let Some(model) = query.model.as_deref().filter(|s| !s.is_empty()) {
            push_cond(
                " AND EXISTS (SELECT 1 FROM session_models sm WHERE sm.sid = s.sid AND sm.model = ?N)",
                bare_model(model).into(),
            );
        }
        if let Some(from) = query.from {
            push_cond(" AND s.last_at >= ?N", from.into());
        }
        if let Some(to) = query.to {
            push_cond(" AND s.last_at <= ?N", to.into());
        }
        if let Some(q) = query.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            push_cond(
                " AND (s.title LIKE ?N OR s.project LIKE ?N OR s.id LIKE ?N)",
                format!("%{q}%").into(),
            );
        }
        if let Some((last_at, ref id)) = cursor_key {
            let (i1, i2) = (idx, idx + 1);
            sql.push_str(&format!(
                " AND s.last_at <= ?{i1} AND (s.last_at < ?{i1} OR s.id < ?{i2})"
            ));
            params.push(last_at.into());
            params.push(id.into());
            idx += 2;
        }
        sql.push_str(&format!(" ORDER BY s.last_at DESC, s.id DESC LIMIT ?{idx}"));
        params.push((limit + 1).into());

        let items = tx.query_map(&sql, &params, |row| summary_from_row(row, &names))?;
        let mut result = build_page(items, limit, |s| vec![json!(s.last_at_ms), json!(s.id)]);
        if result.items.is_empty() {
            return Ok(result);
        }

        if scope == ReadScope::Owner {
            let hidden_ids = load_hidden_id_set_tx(tx)?;
            let mut cache = HashMap::new();
            for s in &mut result.items {
                mark_summary_hidden_tx(tx, &hidden_ids, &mut cache, s)?;
            }
            populate_cloud_conversation_ids_tx(tx, result.items.iter_mut())?;
        } else {
            let hidden_ids = load_hidden_id_set_tx(tx)?;
            let parent_ids: Vec<String> = result
                .items
                .iter()
                .filter_map(|s| s.parent_session_id.clone())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            let parent_vis =
                batch_session_visibility_tx(tx, &hidden_ids, &published, &parent_ids, scope)?;
            let ids: Vec<String> = result.items.iter().map(|s| s.id.clone()).collect();
            let child_counts =
                batch_visible_child_counts_tx(tx, &hidden_ids, &published, &ids, scope)?;
            if scope != ReadScope::Public {
                populate_cloud_conversation_ids_tx(tx, result.items.iter_mut())?;
            }
            for s in &mut result.items {
                if let Some(ref pid) = s.parent_session_id
                    && !parent_vis.get(pid).copied().unwrap_or(false)
                {
                    s.parent_session_id = None;
                }
                s.child_count = child_counts.get(&s.id).copied().unwrap_or(0);
                if scope == ReadScope::Public {
                    strip_public_summary(s);
                } else {
                    s.hidden = Some(false);
                    s.hidden_by = None;
                }
            }
        }
        Ok(result)
    })
    .map_err(ReadError::from_err)
    .and_then(|mut result| {
        if scope != ReadScope::Owner && !result.items.is_empty() {
            let mut sc = PikaScope::new();
            for s in &mut result.items {
                scrub_summary_with_scope(&mut sc, s);
            }
            sc.finish().map_err(map_mem_pool_err)?;
        }
        Ok(result)
    })
}

pub fn handle_get_session<M: Meta>(
    meta: &M,
    scope: ReadScope,
    session_id: &str,
) -> Result<SessionDetail, ReadError> {
    meta.read(|tx| {
        let Some(row) = tx.query_opt(
            &format!("SELECT {SUMMARY_COLUMNS}, s.sid FROM sessions s WHERE s.id = ?1"),
            sql_params!(session_id),
        )?
        else {
            return Ok(None);
        };
        let ext_id = row.get_str(0)?.to_owned();
        let published = load_published_projects_tx(tx)?;
        let hidden_ids = load_hidden_id_set_tx(tx)?;
        if !is_row_visible_in_scope_fast(&hidden_ids, &published, &ext_id, row.get_opt_str(20)?, scope)
        {
            return Ok(None);
        }
        let names = load_device_names_tx(tx)?;
        let mut summary = summary_from_row(&row, &names)?;

        let child_rows = tx.query(
            &format!(
                "SELECT {SUMMARY_COLUMNS}, l.parent_tool_call_id, s.sid \
                 FROM sessions s LEFT JOIN session_links l ON l.sid = s.sid \
                 WHERE s.parent_session_id = ?1 ORDER BY s.started_at, s.id"
            ),
            sql_params!(&ext_id),
        )?;
        let mut children = Vec::new();
        for r in child_rows {
            let c_sum = summary_from_row(&r, &names)?;
            if !is_row_visible_in_scope_fast(
                &hidden_ids,
                &published,
                &c_sum.id,
                c_sum.project_key.as_deref(),
                scope,
            ) {
                continue;
            }
            children.push(ChildSession {
                summary: c_sum,
                parent_tool_call_id: r.get_opt_str(SUMMARY_AFTER_IDX)?.map(str::to_owned),
            });
        }

        if scope == ReadScope::Owner {
            let mut cache = HashMap::new();
            mark_summary_hidden_tx(tx, &hidden_ids, &mut cache, &mut summary)?;
            for ch in &mut children {
                mark_summary_hidden_tx(tx, &hidden_ids, &mut cache, &mut ch.summary)?;
            }
            populate_cloud_conversation_ids_tx(
                tx,
                std::iter::once(&mut summary).chain(children.iter_mut().map(|c| &mut c.summary)),
            )?;
        } else {
            if scope != ReadScope::Public {
                populate_cloud_conversation_ids_tx(
                    tx,
                    std::iter::once(&mut summary)
                        .chain(children.iter_mut().map(|c| &mut c.summary)),
                )?;
            }
            if let Some(ref pid) = summary.parent_session_id {
                let pvis = batch_session_visibility_tx(
                    tx,
                    &hidden_ids,
                    &published,
                    std::slice::from_ref(pid),
                    scope,
                )?;
                if !pvis.get(pid).copied().unwrap_or(false) {
                    summary.parent_session_id = None;
                }
            }
            summary.child_count = children.len() as i64;
            let child_ids: Vec<String> =
                children.iter().map(|ch| ch.summary.id.clone()).collect();
            let grand_counts =
                batch_visible_child_counts_tx(tx, &hidden_ids, &published, &child_ids, scope)?;
            if scope == ReadScope::Public {
                strip_public_summary(&mut summary);
                for ch in &mut children {
                    strip_public_summary(&mut ch.summary);
                    ch.summary.child_count =
                        grand_counts.get(&ch.summary.id).copied().unwrap_or(0);
                }
            } else {
                summary.hidden = Some(false);
                summary.hidden_by = None;
                for ch in &mut children {
                    ch.summary.hidden = Some(false);
                    ch.summary.hidden_by = None;
                    ch.summary.child_count =
                        grand_counts.get(&ch.summary.id).copied().unwrap_or(0);
                }
            }
        }

        Ok(Some(SessionDetail { summary, children }))
    })
    .map_err(ReadError::from_err)?
    .ok_or_else(ReadError::not_found)
    .and_then(|mut detail| {
        if scope != ReadScope::Owner {
            let SessionDetail { summary, children } = &mut detail;
            let mut sc = PikaScope::new();
            scrub_summary_with_scope(&mut sc, summary);
            for ch in children.iter_mut() {
                scrub_summary_with_scope(&mut sc, &mut ch.summary);
            }
            sc.finish().map_err(map_mem_pool_err)?;
        }
        Ok(detail)
    })
}

pub fn handle_facets<M: Meta>(meta: &M, scope: ReadScope) -> Result<Value, ReadError> {
    meta.read(|tx| {
        let published = load_published_projects_tx(tx)?;
        let canonical_pub: Vec<String> = if scope == ReadScope::Public {
            published
                .iter()
                .filter(|entry| util::is_canonical_project_key(entry))
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        if scope == ReadScope::Public && canonical_pub.is_empty() {
            return Ok(json!({
                "devices": [],
                "projects": [],
                "projectKeys": [],
                "models": [],
            }));
        }
        let names = load_device_names_tx(tx)?;

        let mut projects: BTreeSet<String> = BTreeSet::new();
        let mut project_keys: BTreeSet<String> = BTreeSet::new();
        let mut device_ids: BTreeSet<String> = BTreeSet::new();
        let mut models: BTreeSet<String> = BTreeSet::new();

        let mut run_facet_queries = |where_clause: &str, params: &[SqlVal]| -> anyhow::Result<()> {
            projects.extend(tx.query_col::<String>(
                &format!(
                    "SELECT DISTINCT s.project FROM sessions s {where_clause} AND s.project IS NOT NULL AND s.project <> ''"
                ),
                params,
            )?);
            project_keys.extend(tx.query_col::<String>(
                &format!(
                    "SELECT DISTINCT s.project_key FROM sessions s {where_clause} AND s.project_key IS NOT NULL AND s.project_key <> ''"
                ),
                params,
            )?);
            device_ids.extend(tx.query_col::<String>(
                &format!(
                    "SELECT DISTINCT s.node_id FROM sessions s {where_clause} AND s.node_id IS NOT NULL AND s.node_id <> ''"
                ),
                params,
            )?);
            models.extend(tx.query_col::<String>(
                &format!(
                    "SELECT DISTINCT sm.model FROM session_models sm JOIN sessions s ON s.sid = sm.sid {where_clause}"
                ),
                params,
            )?);
            Ok(())
        };

        if scope == ReadScope::Public {
            for chunk in chunk_params(&canonical_pub, 0, 1) {
                let ph = placeholders(1, chunk.len());
                let where_clause = format!(
                    "WHERE s.id NOT IN ({HIDDEN_SESSION_IDS_SQL}) AND s.project_key IN ({ph})"
                );
                let params: Vec<SqlVal> = chunk.iter().cloned().map(SqlVal::Text).collect();
                run_facet_queries(&where_clause, &params)?;
            }
        } else {
            let where_clause = if scope != ReadScope::Owner {
                format!("WHERE s.id NOT IN ({HIDDEN_SESSION_IDS_SQL})")
            } else {
                String::from("WHERE 1=1")
            };
            run_facet_queries(&where_clause, &[])?;
        }

        let mut devices: Vec<(String, String)> = device_ids
            .into_iter()
            .map(|id| {
                let name = names.get(&id).cloned().unwrap_or_else(|| id.clone());
                (id, name)
            })
            .collect();
        devices.sort_by(|a, b| {
            a.1.to_lowercase()
                .cmp(&b.1.to_lowercase())
                .then_with(|| a.0.cmp(&b.0))
        });
        let devices_json: Vec<Value> = devices
            .into_iter()
            .map(|(id, name)| json!({ "id": id, "name": name }))
            .collect();
        Ok(json!({
            "devices": devices_json,
            "projects": projects.into_iter().collect::<Vec<_>>(),
            "projectKeys": project_keys.into_iter().collect::<Vec<_>>(),
            "models": models.into_iter().collect::<Vec<_>>(),
        }))
    })
    .map_err(ReadError::from_err)
}

pub fn load_session_summary_for_updates<M: Meta>(
    meta: &M,
    session_id: &str,
    scope: ReadScope,
) -> Result<(i64, Option<String>, SessionSummary), ReadError> {
    meta.read(|tx| {
        let (_, ext_id, _) = match verify_session_visible_tx(tx, session_id, scope) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        let row = tx.query_opt(
            &format!("SELECT {SUMMARY_COLUMNS} FROM sessions s WHERE s.id = ?1"),
            &[SqlVal::Text(ext_id)],
        )?;
        let Some(r) = row else {
            return Ok(Err(ReadError::not_found()));
        };
        let names = load_device_names_tx(tx)?;
        let entry_count = r.get_i64(7)?;
        let last_at_raw = r.get_i64(6)?;
        let last_seq = if entry_count > 0 {
            entry_count - 1
        } else {
            -1
        };
        let last_at = (entry_count > 0 && last_at_raw != 0).then(|| format_iso_ms(last_at_raw));
        let mut summary = summary_from_row(&r, &names)?;
        let hidden_ids = load_hidden_id_set_tx(tx)?;
        if scope == ReadScope::Public {
            let published = load_published_projects_tx(tx)?;
            let counts = batch_visible_child_counts_tx(
                tx,
                &hidden_ids,
                &published,
                std::slice::from_ref(&summary.id),
                scope,
            )?;
            summary.child_count = counts.get(&summary.id).copied().unwrap_or(0);
            if let Some(ref pid) = summary.parent_session_id {
                let pvis = batch_session_visibility_tx(
                    tx,
                    &hidden_ids,
                    &published,
                    std::slice::from_ref(pid),
                    scope,
                )?;
                if !pvis.get(pid).copied().unwrap_or(false) {
                    summary.parent_session_id = None;
                }
            }
            strip_public_summary(&mut summary);
        } else {
            let mut hidden_cache = HashMap::new();
            mark_summary_hidden_tx(tx, &hidden_ids, &mut hidden_cache, &mut summary)?;
            populate_cloud_conversation_ids_tx(tx, std::iter::once(&mut summary))?;
        }
        Ok(Ok((last_seq, last_at, summary)))
    })
    .map_err(ReadError::from_err)?
    .and_then(|(last_seq, last_at, mut summary)| {
        scrub_summary_in_scope(&mut summary, scope)?;
        Ok((last_seq, last_at, summary))
    })
}
