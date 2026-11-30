//! Statistics & usage queries backed by `session_day` and `session_activity_day` rollups.

use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};

use pika_core::fold::SessionDayAgg;
use rusqlite::{Connection, params};
use serde::Serialize;

use super::{Params, ReadError, ReadResult, ApiReadResult, bad, publishing};
use crate::meta::RusqliteMeta;
use crate::util::{bare_model, format_iso_ms, now_ms, parse_iso_ms};

const DAY_MS: i64 = 86_400_000;
const FIRST_MS: i64 = -62_167_219_200_000;
/// The longest range one usage response covers: about ten years of days.
pub const MAX_DAYS: i64 = 3660;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
}

#[derive(Default, Serialize)]
pub struct Counts {
    pub sessions: i64,
    pub requests: i64,
    pub tokens: Tokens,
    pub cost: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    #[serde(flatten)]
    pub counts: Counts,
    pub active_days: i64,
    /// The part of `cost` that pika estimated for model calls that recorded none (`crate::pricing`).
    pub estimated_cost: f64,
    /// Model calls that used tokens without a recorded cost or a known price; they add nothing to `cost`.
    pub unpriced_requests: i64,
}

#[derive(Serialize)]
pub struct Day {
    pub date: String,
    #[serde(flatten)]
    pub counts: Counts,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestMetrics {
    pub completed: i64,
    pub failed: i64,
    pub aborted: i64,
    pub unknown: i64,
    pub ttft_ms: Option<f64>,
    pub tokens_per_second: Option<f64>,
    pub ttft_calls: i64,
    pub rate_calls: i64,
}

#[derive(Serialize)]
pub struct Breakdown {
    pub kind: &'static str,
    pub name: Option<String>,
    #[serde(flatten)]
    pub counts: Counts,
    pub metrics: RequestMetrics,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Statistics {
    pub from: String,
    pub to: String,
    pub exclude_unpublished: bool,
    pub totals: Totals,
    pub daily: Vec<Day>,
    pub projects: Vec<Breakdown>,
    pub models: Vec<Breakdown>,
    pub request_metrics: RequestMetrics,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub requests: i64,
    /// Input, output, cache read, and cache write together.
    pub tokens: i64,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub cost: f64,
}

#[derive(Serialize)]
pub struct Group {
    /// A bare model name or a project; `null` is usage without a recorded model, or a project that is unnamed,
    /// unpublished, or hidden (public responses).
    pub name: Option<String>,
    #[serde(flatten)]
    pub usage: Usage,
}

/// One interval of the range. `start` and `end` are inclusive UTC days, clipped to the range, so the first and last
/// weeks or months can be partial.
#[derive(Serialize)]
pub struct Period {
    pub start: String,
    pub end: String,
    #[serde(flatten)]
    pub usage: Usage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub groups: Option<Vec<Group>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    pub from: String,
    pub to: String,
    pub interval: &'static str,
    pub by: Option<&'static str>,
    pub exclude_unpublished: bool,
    pub total: Usage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub groups: Option<Vec<Group>>,
    pub periods: Vec<Period>,
}

fn date(ms: i64) -> String {
    format_iso_ms(ms)[..10].to_owned()
}

fn day_param(params: &Params, key: &str) -> ReadResult<Option<i64>> {
    let Some(raw) = params.get(key) else {
        return Ok(None);
    };
    let ms = (raw.len() == 10)
        .then(|| parse_iso_ms(&format!("{raw}T00:00:00Z")))
        .flatten()
        .filter(|ms| date(*ms) == raw)
        .ok_or_else(|| bad(format!("{key} must be a date such as 2026-11-03")))?;
    Ok(Some(ms))
}

#[derive(Clone, Copy, PartialEq)]
enum Interval {
    Day,
    Week,
    Month,
    Total,
}

#[derive(Clone, Copy, PartialEq)]
enum By {
    Model,
    Project,
}

fn interval_start(day: i64, interval: Interval, from: i64) -> i64 {
    match interval {
        Interval::Day => day,
        Interval::Week => day - (day.div_euclid(DAY_MS) + 3).rem_euclid(7) * DAY_MS,
        Interval::Month => parse_iso_ms(&format!("{}-01T00:00:00Z", &date(day)[..7])).unwrap_or(day),
        Interval::Total => from,
    }
}

fn oldest_day(conn: &Connection, filter: &str, end: i64, today: i64) -> ReadResult<i64> {
    let oldest: Option<i64> = conn.query_row(
        &format!(
            "SELECT MIN(day) FROM (
                SELECT MIN(d.day) AS day FROM session_day d JOIN sessions s ON s.sid = d.sid
                WHERE d.day >= ?1 AND d.day < ?2 AND {filter}
                UNION ALL
                SELECT MIN(a.day) AS day FROM session_activity_day a JOIN sessions s ON s.sid = a.sid
                WHERE a.day >= ?1 AND a.day < ?2 AND {filter}
            )"
        ),
        params![FIRST_MS, end],
        |r| r.get(0),
    )?;
    Ok(oldest.map(|d| d.div_euclid(DAY_MS) * DAY_MS).unwrap_or(today))
}

#[derive(Default)]
struct MetricsAcc {
    completed: i64,
    failed: i64,
    aborted: i64,
    unknown: i64,
    ttft: f64,
    ttft_calls: i64,
    output: f64,
    elapsed: f64,
    rate_calls: i64,
}

impl MetricsAcc {
    fn add_agg(&mut self, agg: &SessionDayAgg) {
        self.completed += agg.completed;
        self.failed += agg.failed;
        self.aborted += agg.aborted;
        self.unknown += agg.unknown;
        self.ttft += agg.ttft_sum_ms;
        self.ttft_calls += agg.ttft_calls;
        self.output += agg.rate_output_sum;
        self.elapsed += agg.rate_elapsed_sum_ms;
        self.rate_calls += agg.rate_calls;
    }

    fn finish(self) -> RequestMetrics {
        RequestMetrics {
            completed: self.completed,
            failed: self.failed,
            aborted: self.aborted,
            unknown: self.unknown,
            ttft_ms: (self.ttft_calls > 0).then(|| self.ttft / self.ttft_calls as f64),
            tokens_per_second: (self.elapsed > 0.0).then(|| self.output * 1000.0 / self.elapsed),
            ttft_calls: self.ttft_calls,
            rate_calls: self.rate_calls,
        }
    }
}

#[derive(Default)]
struct BreakdownEntry {
    sids: HashSet<i64>,
    counts: Counts,
    metrics: MetricsAcc,
}

fn finish_breakdowns(map: BTreeMap<(&'static str, Option<String>), BreakdownEntry>) -> Vec<Breakdown> {
    let mut rows: Vec<Breakdown> = map
        .into_iter()
        .map(|((kind, name), mut entry)| {
            entry.counts.sessions = entry.sids.len() as i64;
            Breakdown {
                kind,
                name,
                counts: entry.counts,
                metrics: entry.metrics.finish(),
            }
        })
        .collect();
    rows.sort_by(|a, b| {
        let tokens = |row: &Breakdown| {
            row.counts.tokens.input
                + row.counts.tokens.output
                + row.counts.tokens.cache_read
                + row.counts.tokens.cache_write
        };
        tokens(b)
            .cmp(&tokens(a))
            .then_with(|| a.kind.cmp(b.kind))
            .then_with(|| a.name.cmp(&b.name))
    });
    rows
}

fn add_counts_from_agg(counts: &mut Counts, agg: &SessionDayAgg) {
    counts.requests += agg.requests;
    counts.tokens.input += agg.input;
    counts.tokens.output += agg.output;
    counts.tokens.cache_read += agg.cache_read;
    counts.tokens.cache_write += agg.cache_write;
    counts.cost += agg.cost;
}

pub fn statistics_scoped(meta: &RusqliteMeta, p: &Params, public: bool) -> ApiReadResult<Statistics> {
    Ok(meta.with_reader(|conn| Ok(statistics_at(conn, p, now_ms(), public)?))?)
}

pub fn statistics_at(conn: &Connection, p: &Params, now: i64, public: bool) -> ReadResult<Statistics> {
    let days = match p.0.get("days").map(String::as_str) {
        None => Some(30),
        Some("all") => None,
        Some(raw) => Some(
            raw.parse::<i64>()
                .ok()
                .filter(|d| raw.bytes().all(|b| b.is_ascii_digit()) && (1..=366).contains(d))
                .ok_or_else(|| bad("days must be an integer from 1 to 366 or all"))?,
        ),
    };
    let exclude_unpublished = p.bool("excludeUnpublished")?;
    let filter = if exclude_unpublished {
        publishing::SESSION_FILTER
    } else {
        "1"
    };
    let today = now.div_euclid(DAY_MS) * DAY_MS;
    let end = today + DAY_MS;
    let tx = conn.unchecked_transaction()?;
    let from = match days {
        Some(days) => today - (days - 1) * DAY_MS,
        None => oldest_day(&tx, filter, end, today)?.max(today - (MAX_DAYS - 1) * DAY_MS),
    };

    let mut daily: Vec<Day> = (0..(end - from) / DAY_MS)
        .map(|i| Day {
            date: date(from + i * DAY_MS),
            counts: Counts::default(),
        })
        .collect();
    let mut totals = Totals {
        counts: Counts::default(),
        active_days: 0,
        estimated_cost: 0.0,
        unpriced_requests: 0,
    };

    let visible_expr = publishing::SESSION_FILTER;
    let mut projects_map: BTreeMap<(&'static str, Option<String>), BreakdownEntry> = BTreeMap::new();
    let mut models_map: BTreeMap<(&'static str, Option<String>), BreakdownEntry> = BTreeMap::new();
    let mut total_metrics = MetricsAcc::default();

    let mut act_sids: HashSet<i64> = HashSet::new();
    let mut day_sids: HashMap<usize, HashSet<i64>> = HashMap::new();
    {
        let mut stmt = tx.prepare(&format!(
            "SELECT a.day, a.sid, NULLIF(s.project, ''), CASE WHEN ({visible_expr}) THEN 1 ELSE 0 END
             FROM session_activity_day a
             JOIN sessions s ON s.sid = a.sid
             WHERE a.day >= ?1 AND a.day < ?2 AND {filter}"
        ))?;
        let mut rows = stmt.query(params![from, end])?;
        while let Some(r) = rows.next()? {
            let day_ms: i64 = r.get(0)?;
            let sid: i64 = r.get(1)?;
            let project: Option<String> = r.get(2)?;
            let visible: bool = r.get::<_, i64>(3)? != 0;
            let idx = ((day_ms - from) / DAY_MS) as usize;
            if idx < daily.len() {
                day_sids.entry(idx).or_default().insert(sid);
            }
            act_sids.insert(sid);
            let p_key = if public && !exclude_unpublished && !visible {
                ("unpublished", None)
            } else {
                ("project", project)
            };
            projects_map.entry(p_key).or_default().sids.insert(sid);
        }
    }

    for (idx, sids) in day_sids {
        let count = sids.len() as i64;
        daily[idx].counts.sessions = count;
        if count > 0 {
            totals.active_days += 1;
        }
    }
    totals.counts.sessions = act_sids.len() as i64;

    {
        let mut stmt = tx.prepare(&format!(
            "SELECT d.day, d.sid, d.bucket_kind, d.model, d.agg,
                    NULLIF(s.project, ''), CASE WHEN ({visible_expr}) THEN 1 ELSE 0 END
             FROM session_day d
             JOIN sessions s ON s.sid = d.sid
             WHERE d.day >= ?1 AND d.day < ?2 AND {filter}"
        ))?;
        let mut rows = stmt.query(params![from, end])?;
        while let Some(r) = rows.next()? {
            let day_ms: i64 = r.get(0)?;
            let sid: i64 = r.get(1)?;
            let bucket_kind: i64 = r.get(2)?;
            let model: String = r.get(3)?;
            let agg_bytes: Vec<u8> = r.get(4)?;
            let project: Option<String> = r.get(5)?;
            let visible: bool = r.get::<_, i64>(6)? != 0;

            let agg = SessionDayAgg::decode(&agg_bytes)
                .map_err(|e| ReadError::Internal(anyhow::anyhow!("decode session_day agg: {e}")))?;

            let idx = ((day_ms - from) / DAY_MS) as usize;
            if idx < daily.len() {
                add_counts_from_agg(&mut daily[idx].counts, &agg);
            }
            add_counts_from_agg(&mut totals.counts, &agg);
            totals.estimated_cost += agg.estimated_cost;
            totals.unpriced_requests += agg.unpriced_requests;

            let p_key = if public && !exclude_unpublished && !visible {
                ("unpublished", None)
            } else {
                ("project", project)
            };
            let p_entry = projects_map.entry(p_key).or_default();
            add_counts_from_agg(&mut p_entry.counts, &agg);
            if bucket_kind == 1 {
                p_entry.metrics.add_agg(&agg);
            }

            let m_key = if bucket_kind == 0 {
                ("other-usage", None)
            } else {
                let m_name = (!model.trim().is_empty()).then(|| bare_model(&model).to_owned());
                ("model", m_name)
            };
            let m_entry = models_map.entry(m_key).or_default();
            m_entry.sids.insert(sid);
            add_counts_from_agg(&mut m_entry.counts, &agg);
            if bucket_kind == 1 {
                m_entry.metrics.add_agg(&agg);
                total_metrics.add_agg(&agg);
            }
        }
    }
    tx.finish()?;

    Ok(Statistics {
        from: date(from),
        to: date(end - DAY_MS),
        exclude_unpublished,
        totals,
        daily,
        projects: finish_breakdowns(projects_map),
        models: finish_breakdowns(models_map),
        request_metrics: total_metrics.finish(),
    })
}

fn sorted_usage_groups(groups: BTreeMap<Option<String>, Usage>) -> Vec<Group> {
    let mut groups: Vec<_> = groups
        .into_iter()
        .map(|(name, usage)| Group { name, usage })
        .collect();
    groups.sort_by(|a, b| {
        (Reverse(a.usage.tokens), a.name.is_none(), &a.name).cmp(&(
            Reverse(b.usage.tokens),
            b.name.is_none(),
            &b.name,
        ))
    });
    groups
}

fn add_usage(dst: &mut Usage, src: &Usage) {
    dst.requests += src.requests;
    dst.tokens += src.tokens;
    dst.input += src.input;
    dst.output += src.output;
    dst.cache_read += src.cache_read;
    dst.cache_write += src.cache_write;
    dst.cost += src.cost;
}

pub fn usage_scoped(meta: &RusqliteMeta, p: &Params, public: bool) -> ApiReadResult<UsageReport> {
    Ok(meta.with_reader(|conn| Ok(usage_at(conn, p, now_ms(), public)?))?)
}

pub fn usage_at(conn: &Connection, p: &Params, now: i64, public: bool) -> ReadResult<UsageReport> {
    let (interval, interval_name) = match p.get("interval").unwrap_or("day") {
        "day" => (Interval::Day, "day"),
        "week" => (Interval::Week, "week"),
        "month" => (Interval::Month, "month"),
        "total" => (Interval::Total, "total"),
        _ => return Err(bad("interval must be day, week, month, or total")),
    };
    let by = match p.get("by") {
        None => None,
        Some("model") => Some((By::Model, "model")),
        Some("project") => Some((By::Project, "project")),
        Some(_) => return Err(bad("by must be model or project")),
    };
    let exclude_unpublished = p.bool("excludeUnpublished")?;
    let filter = if exclude_unpublished {
        publishing::SESSION_FILTER
    } else {
        "1"
    };
    let today = now.div_euclid(DAY_MS) * DAY_MS;
    let (start, finish) = (day_param(p, "from")?, day_param(p, "to")?);
    let tx = conn.unchecked_transaction()?;
    let (from, to) = match (p.get("days"), start, finish) {
        (Some(_), Some(_), _) | (Some(_), _, Some(_)) => {
            return Err(bad("use days, or from and to, not both"));
        }
        (Some("all"), ..) => (
            oldest_day(&tx, filter, today + DAY_MS, today)?.max(today - (MAX_DAYS - 1) * DAY_MS),
            today,
        ),
        (Some(raw), ..) => {
            let days = raw
                .parse::<i64>()
                .ok()
                .filter(|d| raw.bytes().all(|b| b.is_ascii_digit()) && (1..=MAX_DAYS).contains(d))
                .ok_or_else(|| bad(format!("days must be an integer from 1 to {MAX_DAYS} or all")))?;
            (today - (days - 1) * DAY_MS, today)
        }
        (None, None, None) => (today - 29 * DAY_MS, today),
        (None, start, finish) => {
            let to = finish.unwrap_or(today).min(today);
            let from = start.unwrap_or(to - 29 * DAY_MS);
            if from > to {
                return Err(bad("from must not be after to or today"));
            }
            if (to - from) / DAY_MS + 1 > MAX_DAYS {
                return Err(bad(format!("a range covers at most {MAX_DAYS} days")));
            }
            (from, to)
        }
    };
    let end = to + DAY_MS;

    let mut periods: Vec<Period> = Vec::new();
    let mut period_of: Vec<usize> = Vec::new();
    let mut current = None;
    for day in (from..end).step_by(DAY_MS as usize) {
        let key = interval_start(day, interval, from);
        if current != Some(key) {
            current = Some(key);
            periods.push(Period {
                start: date(day),
                end: date(day),
                usage: Usage::default(),
                groups: None,
            });
        }
        periods.last_mut().expect("period pushed").end = date(day);
        period_of.push(periods.len() - 1);
    }

    let visible_expr = publishing::SESSION_FILTER;
    let mut total = Usage::default();
    let mut groups: BTreeMap<Option<String>, Usage> = BTreeMap::new();
    let mut period_groups: Vec<BTreeMap<Option<String>, Usage>> =
        periods.iter().map(|_| BTreeMap::new()).collect();

    {
        let mut stmt = tx.prepare(&format!(
            "SELECT d.day, d.bucket_kind, d.model, d.agg,
                    s.project, CASE WHEN ({visible_expr}) THEN 1 ELSE 0 END
             FROM session_day d
             JOIN sessions s ON s.sid = d.sid
             WHERE d.day >= ?1 AND d.day < ?2 AND {filter}"
        ))?;
        let mut rows = stmt.query(params![from, end])?;
        while let Some(r) = rows.next()? {
            let day_ms: i64 = r.get(0)?;
            let bucket_kind: i64 = r.get(1)?;
            let model: String = r.get(2)?;
            let agg_bytes: Vec<u8> = r.get(3)?;
            let project: Option<String> = r.get(4)?;
            let visible: bool = r.get::<_, i64>(5)? != 0;

            let agg = SessionDayAgg::decode(&agg_bytes)
                .map_err(|e| ReadError::Internal(anyhow::anyhow!("decode session_day agg: {e}")))?;
            let day_idx = ((day_ms - from) / DAY_MS) as usize;
            let Some(&p_idx) = period_of.get(day_idx) else {
                continue;
            };
            let usage = Usage {
                requests: agg.requests,
                tokens: agg.input + agg.output + agg.cache_read + agg.cache_write,
                input: agg.input,
                output: agg.output,
                cache_read: agg.cache_read,
                cache_write: agg.cache_write,
                cost: agg.cost,
            };
            add_usage(&mut total, &usage);
            add_usage(&mut periods[p_idx].usage, &usage);

            let Some((by_kind, _)) = by else {
                continue;
            };
            let name = match by_kind {
                By::Model => {
                    if bucket_kind == 0 || model.trim().is_empty() {
                        None
                    } else {
                        Some(bare_model(&model).to_owned())
                    }
                }
                By::Project => project.filter(|n| !n.is_empty() && (visible || !public)),
            };
            add_usage(groups.entry(name.clone()).or_default(), &usage);
            add_usage(period_groups[p_idx].entry(name).or_default(), &usage);
        }
    }
    tx.finish()?;

    if by.is_some() {
        for (period, pgroups) in periods.iter_mut().zip(period_groups) {
            period.groups = Some(sorted_usage_groups(pgroups));
        }
    }

    Ok(UsageReport {
        from: date(from),
        to: date(to),
        interval: interval_name,
        by: by.map(|(_, name)| name),
        exclude_unpublished,
        total,
        groups: by.map(|_| sorted_usage_groups(groups)),
        periods,
    })
}
