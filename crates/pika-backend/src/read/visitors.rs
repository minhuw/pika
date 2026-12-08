use std::collections::HashMap;

use pika_core::catalog;
use pika_core::traits::{Clock, IdGen, Meta, SqlVal};
use pika_core::util::{format_iso_ms, parse_iso_ms, sha256_hex, valid_project};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{DAY_MS, ReadError, bad_read, date_iso_day, is_session_hidden_tx, load_published_projects_tx};

fn normalize_visitor_country(raw: &str) -> Option<&str> {
    let s = raw.trim();
    (s.len() == 2
        && s.bytes().all(|b| b.is_ascii_uppercase())
        && s != "XX"
        && s != "T1"
        && s != "ZZ")
        .then_some(s)
}

pub fn handle_visitor_origins<M: Meta>(meta: &M, clock: &dyn Clock) -> Result<Value, ReadError> {
    let today = date_iso_day(clock.now_ms());
    let today_midnight_ms = parse_iso_ms(&format!("{today}T00:00:00Z")).unwrap_or(0);
    let days_window: Vec<String> = (0..30_i64)
        .rev()
        .map(|offset| date_iso_day(today_midnight_ms - offset * DAY_MS))
        .collect();
    let first_day = days_window.first().cloned().unwrap_or_else(|| today.clone());

    meta.read(|tx| {
        let day_rows = tx.query(
            "SELECT day, COALESCE(SUM(views), 0), COUNT(DISTINCT NULLIF(visitor, x'')) \
             FROM visitor_views \
             WHERE day BETWEEN ?1 AND ?2 \
             GROUP BY day",
            &[SqlVal::Text(first_day.clone()), SqlVal::Text(today.clone())],
        )?;
        let mut by_day: HashMap<String, (i64, i64)> = HashMap::new();
        for r in day_rows {
            by_day.insert(r.get_str(0)?.to_owned(), (r.get_i64(1)?, r.get_i64(2)?));
        }

        let mut daily = Vec::with_capacity(days_window.len());
        let mut views: i64 = 0;
        let mut daily_visitors: i64 = 0;
        for date in days_window {
            let (day_views, day_visitors) = by_day.get(&date).copied().unwrap_or((0, 0));
            views += day_views;
            daily_visitors += day_visitors;
            daily.push(json!({
                "date": date,
                "views": day_views,
                "dailyVisitors": day_visitors,
            }));
        }

        let country_rows = tx.query(
            "SELECT norm_country, COALESCE(SUM(views), 0), COALESCE(SUM(visitors), 0) \
             FROM ( \
                 SELECT CASE \
                     WHEN LENGTH(country) = 2 AND country GLOB '[A-Z][A-Z]' AND country NOT IN ('XX', 'T1', 'ZZ') THEN country \
                     ELSE '' \
                 END AS norm_country, \
                 day, \
                 SUM(views) AS views, \
                 COUNT(DISTINCT NULLIF(visitor, x'')) AS visitors \
                 FROM visitor_views \
                 WHERE day BETWEEN ?1 AND ?2 \
                 GROUP BY norm_country, day \
             ) \
             GROUP BY norm_country \
             ORDER BY SUM(views) DESC, norm_country ASC",
            &[SqlVal::Text(first_day.clone()), SqlVal::Text(today.clone())],
        )?;
        let countries: Vec<Value> = country_rows
            .into_iter()
            .map(|r| {
                let raw_country = r.get_str(0).unwrap_or("");
                let country_val = normalize_visitor_country(raw_country)
                    .map(|c| json!(c))
                    .unwrap_or(Value::Null);
                json!({
                    "country": country_val,
                    "views": r.get_i64(1).unwrap_or(0),
                    "dailyVisitors": r.get_i64(2).unwrap_or(0),
                })
            })
            .collect();

        let project_rows = tx.query(
            "SELECT project, COALESCE(SUM(views), 0), COALESCE(SUM(visitors), 0) \
             FROM ( \
                 SELECT project, day, SUM(views) AS views, COUNT(DISTINCT NULLIF(visitor, x'')) AS visitors \
                 FROM visitor_views \
                 WHERE project <> '' AND day BETWEEN ?1 AND ?2 \
                 GROUP BY project, day \
             ) \
             GROUP BY project \
             ORDER BY SUM(views) DESC, project ASC",
            &[SqlVal::Text(first_day), SqlVal::Text(today)],
        )?;
        let projects: Vec<Value> = project_rows
            .into_iter()
            .map(|r| {
                json!({
                    "project": r.get_str(0).unwrap_or(""),
                    "views": r.get_i64(1).unwrap_or(0),
                    "dailyVisitors": r.get_i64(2).unwrap_or(0),
                })
            })
            .collect();

        Ok(json!({
            "mode": "cloudflare",
            "days": 30,
            "views": views,
            "dailyVisitors": daily_visitors,
            "daily": daily,
            "countries": countries,
            "projects": projects,
        }))
    })
    .map_err(ReadError::from_err)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "page", deny_unknown_fields)]
pub enum VisitorViewRequest {
    #[serde(rename = "gallery")]
    Gallery { project: Option<String> },
    #[serde(rename = "session")]
    Session {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
}

pub fn handle_record_visitor_view<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    country_hdr: Option<&str>,
    client_ip: &str,
    user_agent: Option<&str>,
    req: VisitorViewRequest,
) -> Result<(), ReadError> {
    let valid = match &req {
        VisitorViewRequest::Gallery { project } => project.as_ref().is_none_or(|p| valid_project(p)),
        VisitorViewRequest::Session { session_id } => {
            !session_id.is_empty()
                && session_id.len() <= 1024
                && !session_id.chars().any(char::is_control)
        }
    };
    if !valid {
        return Err(bad_read("invalid_body"));
    }

    let now = clock.now_ms();
    let day = format_iso_ms(now).chars().take(10).collect::<String>();
    let country: String = country_hdr
        .and_then(normalize_visitor_country)
        .unwrap_or("")
        .to_owned();
    let visitor_seed = format!("{}:{}:{}", day, client_ip, user_agent.unwrap_or(""));
    let visitor_digest = sha256_hex(visitor_seed.as_bytes());
    let visitor_blob = visitor_digest.as_bytes()[..16].to_vec();
    let rand_key = id_gen.random_u128().to_le_bytes().to_vec();

    meta.tx(|tx| {
        let published = load_published_projects_tx(tx)?;
        let project = match &req {
            VisitorViewRequest::Gallery { project: None } => Some(String::new()),
            VisitorViewRequest::Gallery { project: Some(p) } => {
                if published.contains(p) {
                    Some(p.clone())
                } else {
                    // Check if any canonical published project_key uses display name `p`.
                    let mut matched = false;
                    for row in tx.query(
                        "SELECT DISTINCT project_key FROM sessions WHERE project = ?1 AND project_key IS NOT NULL",
                        &[SqlVal::Text(p.clone())],
                    )? {
                        if published.contains(row.get_str(0)?) {
                            matched = true;
                            break;
                        }
                    }
                    matched.then(|| p.clone())
                }
            }
            VisitorViewRequest::Session { session_id } => tx
                .query_opt(
                    "SELECT sid, project, project_key FROM sessions WHERE id = ?1",
                    &[SqlVal::Text(session_id.clone())],
                )?
                .and_then(|r| {
                    let sid = r.get_i64(0).ok()?;
                    let proj = r.get_opt_str(1).ok().flatten().map(str::to_owned);
                    let pkey = r.get_opt_str(2).ok().flatten().map(str::to_owned);
                    let hidden = is_session_hidden_tx(tx, sid, session_id).ok()?;
                    (!hidden
                        && catalog::is_session_published(
                            &published,
                            pkey.as_deref(),
                            proj.as_deref(),
                        ))
                    .then(|| proj.or(pkey).unwrap_or_default())
                }),
        };
        let Some(project) = project else {
            return Ok(());
        };
        tx.execute(
            "INSERT OR IGNORE INTO visitor_day_key (day, key, row_count) VALUES (?1, ?2, 0)",
            &[SqlVal::Text(day.clone()), SqlVal::Blob(rand_key)],
        )?;
        tx.execute(
            "INSERT INTO visitor_views (day, country, project, visitor, views) VALUES (?1, ?2, ?3, ?4, 1) ON CONFLICT(day, country, project, visitor) DO UPDATE SET views = views + 1",
            &[
                SqlVal::Text(day),
                SqlVal::Text(country),
                SqlVal::Text(project),
                SqlVal::Blob(visitor_blob),
            ],
        )?;
        Ok(())
    })
    .map_err(ReadError::from_err)?;
    Ok(())
}
