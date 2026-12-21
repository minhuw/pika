use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use pika_core::catalog;
use pika_core::fold::SessionDayAgg;
use pika_core::read_pin::ReadScope;
use pika_core::sql_params;
use pika_core::traits::{Clock, Meta, MetaRead, MetaReadExt, SqlVal};
use pika_core::util::{bare_model, parse_iso_ms};
use serde::Serialize;
use serde_json::{Map, Value, json};

use super::{DAY_MS, ReadError, Tokens, bad_read, date_iso_day, load_published_projects_tx};

const FIRST_MS: i64 = -62_167_219_200_000;
const MAX_USAGE_DAYS: i64 = 3660;
const MAX_STATS_DAYS: i64 = 366;

#[derive(Debug, Clone, Default)]
pub struct StatisticsQuery {
    pub days: Option<String>,
    pub exclude_unpublished: bool,
}

#[derive(Debug, Clone, Default)]
pub struct UsageQuery {
    pub days: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub interval: Option<String>,
    pub by: Option<String>,
    pub exclude_unpublished: bool,
}

fn parse_pos_int_days(raw: &str, max: i64, err_msg: impl Into<String>) -> Result<i64, ReadError> {
    raw.parse::<i64>()
        .ok()
        .filter(|d| {
            !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) && (1..=max).contains(d)
        })
        .ok_or_else(|| bad_read(err_msg))
}

fn parse_day_param(key: &str, raw_opt: Option<&str>) -> Result<Option<i64>, ReadError> {
    let Some(raw) = raw_opt else {
        return Ok(None);
    };
    let ms = (raw.len() == 10)
        .then(|| parse_iso_ms(&format!("{raw}T00:00:00Z")))
        .flatten()
        .filter(|ms| date_iso_day(*ms) == raw)
        .ok_or_else(|| bad_read(format!("{key} must be a date such as 2026-11-03")))?;
    Ok(Some(ms))
}

#[derive(Clone, Copy, PartialEq)]
enum UsageInterval {
    Day,
    Week,
    Month,
    Total,
}

#[derive(Clone, Copy, PartialEq)]
enum UsageBy {
    Model,
    Project,
}

fn usage_interval_start(day: i64, interval: UsageInterval, from: i64) -> i64 {
    match interval {
        UsageInterval::Day => day,
        UsageInterval::Week => day - (day.div_euclid(DAY_MS) + 3).rem_euclid(7) * DAY_MS,
        UsageInterval::Month => {
            parse_iso_ms(&format!("{}-01T00:00:00Z", &date_iso_day(day)[..7])).unwrap_or(day)
        }
        UsageInterval::Total => from,
    }
}

fn load_hidden_sid_set(tx: &dyn MetaRead) -> anyhow::Result<HashSet<i64>> {
    let sql = format!(
        "SELECT s.sid FROM sessions s WHERE s.id IN ({})",
        catalog::HIDDEN_SESSION_IDS_SQL
    );
    Ok(tx.query_col::<i64>(&sql, &[])?.into_iter().collect())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PublishedSqlFilter {
    Empty,
    PushedInSql,
    FilterInRust,
}

fn push_published_visible_sql(
    sql: &mut String,
    params: &mut Vec<SqlVal>,
    published: &BTreeSet<String>,
) -> PublishedSqlFilter {
    let keys: Vec<&String> = published.iter().filter(|k| !k.is_empty()).collect();
    if keys.is_empty() {
        return PublishedSqlFilter::Empty;
    }
    sql.push_str(&format!(
        " AND s.id NOT IN ({})",
        catalog::HIDDEN_SESSION_IDS_SQL
    ));
    let avail = pika_core::traits::MAX_BIND_PARAMS.saturating_sub(params.len());
    if keys.len() <= avail {
        let start_idx = params.len() + 1;
        sql.push_str(&format!(
            " AND s.project_key IN ({})",
            catalog::placeholders(start_idx, keys.len())
        ));
        for k in keys {
            params.push(SqlVal::Text(k.clone()));
        }
        PublishedSqlFilter::PushedInSql
    } else {
        // Above `MAX_BIND_PARAMS`, keep `HIDDEN_SESSION_IDS_SQL` in SQL and filter
        // `catalog::is_session_published` in Rust so bind params never exceed `90`.
        PublishedSqlFilter::FilterInRust
    }
}

fn oldest_rollup_day(
    tx: &dyn MetaRead,
    published: &BTreeSet<String>,
    exclude_unpublished: bool,
    end: i64,
    today: i64,
) -> anyhow::Result<i64> {
    let mut min_day: Option<i64> = None;
    if !exclude_unpublished {
        for sql in [
            "SELECT MIN(day) FROM session_day WHERE day >= ?1 AND day < ?2",
            "SELECT MIN(day) FROM session_activity_day WHERE day >= ?1 AND day < ?2",
        ] {
            if let Some(day) = tx
                .query_scalar::<Option<i64>>(sql, &[SqlVal::Int(FIRST_MS), SqlVal::Int(end)])?
                .flatten()
            {
                min_day = Some(min_day.map_or(day, |m| m.min(day)));
            }
        }
    } else {
        let keys: Vec<String> = published
            .iter()
            .filter(|k| !k.is_empty())
            .cloned()
            .collect();
        if keys.is_empty() {
            return Ok(today);
        }
        for base_sql in [
            "SELECT MIN(d.day) FROM session_day d JOIN sessions s ON s.sid = d.sid WHERE d.day >= ?1 AND d.day < ?2",
            "SELECT MIN(a.day) FROM session_activity_day a JOIN sessions s ON s.sid = a.sid WHERE a.day >= ?1 AND a.day < ?2",
        ] {
            for chunk in catalog::chunk_params(&keys, 2, 1) {
                let sql = format!(
                    "{base_sql} AND s.id NOT IN ({}) AND s.project_key IN ({})",
                    catalog::HIDDEN_SESSION_IDS_SQL,
                    catalog::placeholders(3, chunk.len())
                );
                let mut params = Vec::with_capacity(2 + chunk.len());
                params.push(SqlVal::Int(FIRST_MS));
                params.push(SqlVal::Int(end));
                params.extend(chunk.iter().cloned().map(SqlVal::Text));
                if let Some(day) = tx.query_scalar::<Option<i64>>(&sql, &params)?.flatten() {
                    min_day = Some(min_day.map_or(day, |m| m.min(day)));
                }
            }
        }
    }
    Ok(min_day
        .map(|d| d.div_euclid(DAY_MS) * DAY_MS)
        .unwrap_or(today))
}

#[derive(Default, Clone, Serialize)]
struct StatCounts {
    sessions: i64,
    requests: i64,
    tokens: Tokens,
    cost: f64,
}

impl StatCounts {
    fn add_agg(&mut self, agg: &SessionDayAgg) {
        self.requests += agg.requests;
        self.tokens.input += agg.input;
        self.tokens.output += agg.output;
        self.tokens.cache_read += agg.cache_read;
        self.tokens.cache_write += agg.cache_write;
        self.cost += agg.cost;
    }
}

#[derive(Default, Clone)]
struct StatMetricsAcc {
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

impl StatMetricsAcc {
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

    fn finish(self) -> StatRequestMetrics {
        StatRequestMetrics {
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

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatRequestMetrics {
    completed: i64,
    failed: i64,
    aborted: i64,
    unknown: i64,
    ttft_ms: Option<f64>,
    tokens_per_second: Option<f64>,
    ttft_calls: i64,
    rate_calls: i64,
}

#[derive(Default)]
struct StatBreakdownEntry {
    sids: HashSet<i64>,
    counts: StatCounts,
    metrics: StatMetricsAcc,
}

#[derive(Serialize)]
struct StatBreakdown {
    kind: &'static str,
    name: Option<String>,
    #[serde(flatten)]
    counts: StatCounts,
    metrics: StatRequestMetrics,
}

fn finish_stat_breakdowns(
    map: BTreeMap<(&'static str, Option<String>), StatBreakdownEntry>,
) -> Vec<StatBreakdown> {
    let mut rows: Vec<StatBreakdown> = map
        .into_iter()
        .map(|((kind, name), mut entry)| {
            entry.counts.sessions = entry.sids.len() as i64;
            StatBreakdown {
                kind,
                name,
                counts: entry.counts,
                metrics: entry.metrics.finish(),
            }
        })
        .collect();
    rows.sort_by(|a, b| {
        let tokens = |row: &StatBreakdown| {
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

pub fn handle_statistics<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    scope: ReadScope,
    query: StatisticsQuery,
) -> Result<Value, ReadError> {
    let days = match query.days.as_deref() {
        None => Some(30),
        Some("all") => None,
        Some(raw) => Some(parse_pos_int_days(
            raw,
            MAX_STATS_DAYS,
            "days must be an integer from 1 to 366 or all",
        )?),
    };
    let public = scope == ReadScope::Public;
    let exclude_unpublished = query.exclude_unpublished;
    let now = clock.now_ms();
    let today = now.div_euclid(DAY_MS) * DAY_MS;
    let end = today + DAY_MS;

    meta.read(|tx| {
        let need_visibility = public || exclude_unpublished;
        let published = if need_visibility {
            load_published_projects_tx(tx)?
        } else {
            BTreeSet::new()
        };
        let hidden_sids = if public && !exclude_unpublished {
            load_hidden_sid_set(tx)?
        } else {
            HashSet::new()
        };
        let from = match days {
            Some(d) => today - (d - 1) * DAY_MS,
            None => oldest_rollup_day(tx, &published, exclude_unpublished, end, today)?
                .max(today - (MAX_USAGE_DAYS - 1) * DAY_MS),
        };

        let mut daily: Vec<(String, StatCounts)> = (0..(end - from) / DAY_MS)
            .map(|i| (date_iso_day(from + i * DAY_MS), StatCounts::default()))
            .collect();
        let mut total_counts = StatCounts::default();
        let mut active_days = 0i64;
        let mut estimated_cost = 0.0f64;
        let mut unpriced_requests = 0i64;
        let mut projects_map: BTreeMap<(&'static str, Option<String>), StatBreakdownEntry> =
            BTreeMap::new();
        let mut models_map: BTreeMap<(&'static str, Option<String>), StatBreakdownEntry> =
            BTreeMap::new();
        let mut total_metrics = StatMetricsAcc::default();

        let mut act_sids: HashSet<i64> = HashSet::new();
        let mut day_sids: HashMap<usize, HashSet<i64>> = HashMap::new();

        let mut act_sql = String::from(
            "SELECT a.day, a.sid, NULLIF(s.project, ''), NULLIF(s.project_key, ''), s.kind \
             FROM session_activity_day a \
             JOIN sessions s ON s.sid = a.sid \
             WHERE a.day >= ?1 AND a.day < ?2",
        );
        let mut act_params = vec![SqlVal::Int(from), SqlVal::Int(end)];
        let act_filter = if exclude_unpublished {
            push_published_visible_sql(&mut act_sql, &mut act_params, &published)
        } else {
            PublishedSqlFilter::PushedInSql
        };

        if act_filter != PublishedSqlFilter::Empty {
            for r in tx.query(&act_sql, &act_params)? {
                let day_ms = r.get_i64(0)?;
                let sid = r.get_i64(1)?;
                let project = r.get_opt_str(2)?.map(str::to_owned);
                let pkey = r.get_opt_str(3)?;
                let kind = r.get_opt_str(4)?.unwrap_or("agent");
                if act_filter == PublishedSqlFilter::FilterInRust
                    && !catalog::is_session_published(&published, pkey)
                {
                    continue;
                }
                let visible = if exclude_unpublished {
                    true
                } else if public {
                    !hidden_sids.contains(&sid) && catalog::is_session_published(&published, pkey)
                } else {
                    true
                };
                let idx = ((day_ms - from) / DAY_MS) as usize;
                if idx < daily.len() {
                    day_sids.entry(idx).or_default().insert(sid);
                }
                act_sids.insert(sid);
                if kind != "conversation" || public {
                    let p_key = if public && !exclude_unpublished && !visible {
                        ("unpublished", None)
                    } else {
                        ("project", project)
                    };
                    projects_map.entry(p_key).or_default().sids.insert(sid);
                }
            }
        }

        for (idx, sids) in day_sids {
            let count = sids.len() as i64;
            daily[idx].1.sessions = count;
            if count > 0 {
                active_days += 1;
            }
        }
        total_counts.sessions = act_sids.len() as i64;

        let mut day_sql = String::from(
            "SELECT d.day, d.sid, d.bucket_kind, d.model, d.agg, NULLIF(s.project, ''), \
             NULLIF(s.project_key, ''), s.kind \
             FROM session_day d \
             JOIN sessions s ON s.sid = d.sid \
             WHERE d.day >= ?1 AND d.day < ?2",
        );
        let mut day_params = vec![SqlVal::Int(from), SqlVal::Int(end)];
        let day_filter = if exclude_unpublished {
            push_published_visible_sql(&mut day_sql, &mut day_params, &published)
        } else {
            PublishedSqlFilter::PushedInSql
        };

        if day_filter != PublishedSqlFilter::Empty {
            for r in tx.query(&day_sql, &day_params)? {
                let day_ms = r.get_i64(0)?;
                let sid = r.get_i64(1)?;
                let bucket_kind = r.get_i64(2)?;
                let model = r.get_str(3)?;
                let agg_bytes = r.get_blob(4)?;
                let project = r.get_opt_str(5)?.map(str::to_owned);
                let pkey = r.get_opt_str(6)?;
                let kind = r.get_opt_str(7)?.unwrap_or("agent");
                if day_filter == PublishedSqlFilter::FilterInRust
                    && !catalog::is_session_published(&published, pkey)
                {
                    continue;
                }
                let visible = if exclude_unpublished {
                    true
                } else if public {
                    !hidden_sids.contains(&sid) && catalog::is_session_published(&published, pkey)
                } else {
                    true
                };

                let agg = SessionDayAgg::decode(agg_bytes)?;
                let idx = ((day_ms - from) / DAY_MS) as usize;
                if idx < daily.len() {
                    daily[idx].1.add_agg(&agg);
                }
                total_counts.add_agg(&agg);
                estimated_cost += agg.estimated_cost;
                unpriced_requests += agg.unpriced_requests;

                if kind != "conversation" || public {
                    let p_key = if public && !exclude_unpublished && !visible {
                        ("unpublished", None)
                    } else {
                        ("project", project)
                    };
                    let p_entry = projects_map.entry(p_key).or_default();
                    p_entry.counts.add_agg(&agg);
                    if bucket_kind == 1 {
                        p_entry.metrics.add_agg(&agg);
                    }
                }

                let m_key = if bucket_kind == 0 {
                    ("other-usage", None)
                } else {
                    let m_name = (!model.trim().is_empty()).then(|| bare_model(model).to_owned());
                    ("model", m_name)
                };
                let m_entry = models_map.entry(m_key).or_default();
                m_entry.sids.insert(sid);
                m_entry.counts.add_agg(&agg);
                if bucket_kind == 1 {
                    m_entry.metrics.add_agg(&agg);
                    total_metrics.add_agg(&agg);
                }
            }
        }

        let daily_json: Vec<Value> = daily
            .into_iter()
            .map(|(date, c)| {
                json!({
                    "date": date,
                    "sessions": c.sessions,
                    "requests": c.requests,
                    "tokens": c.tokens,
                    "cost": c.cost,
                })
            })
            .collect();

        Ok(json!({
            "from": date_iso_day(from),
            "to": date_iso_day(end - DAY_MS),
            "excludeUnpublished": exclude_unpublished,
            "totals": {
                "sessions": total_counts.sessions,
                "requests": total_counts.requests,
                "tokens": total_counts.tokens,
                "cost": total_counts.cost,
                "activeDays": active_days,
                "estimatedCost": estimated_cost,
                "unpricedRequests": unpriced_requests,
            },
            "daily": daily_json,
            "projects": finish_stat_breakdowns(projects_map),
            "models": finish_stat_breakdowns(models_map),
            "requestMetrics": total_metrics.finish(),
        }))
    })
    .map_err(ReadError::from_err)
}

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UsageTotals {
    requests: i64,
    tokens: i64,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    cost: f64,
}

impl UsageTotals {
    fn add(&mut self, other: &Self) {
        self.requests += other.requests;
        self.tokens += other.tokens;
        self.input += other.input;
        self.output += other.output;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
        self.cost += other.cost;
    }
}

#[derive(Serialize)]
struct UsageGroup {
    name: Option<String>,
    #[serde(flatten)]
    usage: UsageTotals,
}

fn sorted_usage_groups(groups: BTreeMap<Option<String>, UsageTotals>) -> Vec<UsageGroup> {
    let mut out: Vec<_> = groups
        .into_iter()
        .map(|(name, usage)| UsageGroup { name, usage })
        .collect();
    out.sort_by(|a, b| {
        (Reverse(a.usage.tokens), a.name.is_none(), &a.name).cmp(&(
            Reverse(b.usage.tokens),
            b.name.is_none(),
            &b.name,
        ))
    });
    out
}

pub fn handle_usage<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    scope: ReadScope,
    query: UsageQuery,
) -> Result<Value, ReadError> {
    let (interval, interval_name) = match query.interval.as_deref().unwrap_or("day") {
        "day" => (UsageInterval::Day, "day"),
        "week" => (UsageInterval::Week, "week"),
        "month" => (UsageInterval::Month, "month"),
        "total" => (UsageInterval::Total, "total"),
        _ => return Err(bad_read("interval must be day, week, month, or total")),
    };
    let by = match query.by.as_deref() {
        None => None,
        Some("model") => Some((UsageBy::Model, "model")),
        Some("project") => Some((UsageBy::Project, "project")),
        Some(_) => return Err(bad_read("by must be model or project")),
    };
    let start = parse_day_param("from", query.from.as_deref())?;
    let finish = parse_day_param("to", query.to.as_deref())?;
    let exclude_unpublished = query.exclude_unpublished;
    let public = scope == ReadScope::Public;
    let now = clock.now_ms();
    let today = now.div_euclid(DAY_MS) * DAY_MS;

    let (static_from, static_to, use_oldest) = match (query.days.as_deref(), start, finish) {
        (Some(_), Some(_), _) | (Some(_), _, Some(_)) => {
            return Err(bad_read("use days, or from and to, not both"));
        }
        (Some("all"), ..) => (0, today, true),
        (Some(raw), ..) => {
            let days = parse_pos_int_days(
                raw,
                MAX_USAGE_DAYS,
                format!("days must be an integer from 1 to {MAX_USAGE_DAYS} or all"),
            )?;
            (today - (days - 1) * DAY_MS, today, false)
        }
        (None, None, None) => (today - 29 * DAY_MS, today, false),
        (None, s, f) => {
            let to = f.unwrap_or(today).min(today);
            let from = s.unwrap_or(to - 29 * DAY_MS);
            if from > to {
                return Err(bad_read("from must not be after to or today"));
            }
            if (to - from) / DAY_MS + 1 > MAX_USAGE_DAYS {
                return Err(bad_read(format!(
                    "a range covers at most {MAX_USAGE_DAYS} days"
                )));
            }
            (from, to, false)
        }
    };

    meta.read(|tx| {
        let need_visibility = public || exclude_unpublished;
        let published = if need_visibility {
            load_published_projects_tx(tx)?
        } else {
            BTreeSet::new()
        };
        let hidden_sids = if public && !exclude_unpublished {
            load_hidden_sid_set(tx)?
        } else {
            HashSet::new()
        };
        let from = if use_oldest {
            oldest_rollup_day(tx, &published, exclude_unpublished, today + DAY_MS, today)?
                .max(today - (MAX_USAGE_DAYS - 1) * DAY_MS)
        } else {
            static_from
        };
        let to = static_to;
        let end = to + DAY_MS;

        let mut periods: Vec<(String, String, UsageTotals)> = Vec::new();
        let mut period_of: Vec<usize> = Vec::new();
        let mut current = None;
        for day in (from..end).step_by(DAY_MS as usize) {
            let key = usage_interval_start(day, interval, from);
            if current != Some(key) {
                current = Some(key);
                periods.push((date_iso_day(day), date_iso_day(day), UsageTotals::default()));
            }
            if let Some(last) = periods.last_mut() {
                last.1 = date_iso_day(day);
            }
            period_of.push(periods.len() - 1);
        }

        let mut total = UsageTotals::default();
        let mut groups: BTreeMap<Option<String>, UsageTotals> = BTreeMap::new();
        let mut period_groups: Vec<BTreeMap<Option<String>, UsageTotals>> =
            (0..periods.len()).map(|_| BTreeMap::new()).collect();

        let mut sql = String::from(
            "SELECT d.day, d.bucket_kind, d.model, d.agg, s.project, s.project_key, d.sid \
             FROM session_day d \
             JOIN sessions s ON s.sid = d.sid \
             WHERE d.day >= ?1 AND d.day < ?2",
        );
        let mut params = vec![SqlVal::Int(from), SqlVal::Int(end)];
        let usage_filter = if exclude_unpublished {
            push_published_visible_sql(&mut sql, &mut params, &published)
        } else {
            PublishedSqlFilter::PushedInSql
        };

        if usage_filter != PublishedSqlFilter::Empty {
            for r in tx.query(&sql, &params)? {
                let day_ms = r.get_i64(0)?;
                let bucket_kind = r.get_i64(1)?;
                let model = r.get_str(2)?;
                let agg_bytes = r.get_blob(3)?;
                let project = r.get_opt_str(4)?.map(str::to_owned);
                let pkey = r.get_opt_str(5)?;
                if usage_filter == PublishedSqlFilter::FilterInRust
                    && !catalog::is_session_published(&published, pkey)
                {
                    continue;
                }
                let visible = if exclude_unpublished {
                    true
                } else if public {
                    !hidden_sids.contains(&r.get_i64(6)?)
                        && catalog::is_session_published(&published, pkey)
                } else {
                    true
                };

                let agg = SessionDayAgg::decode(agg_bytes)?;
                let day_idx = ((day_ms - from) / DAY_MS) as usize;
                let Some(&p_idx) = period_of.get(day_idx) else {
                    continue;
                };
                let u = UsageTotals {
                    requests: agg.requests,
                    tokens: agg.input + agg.output + agg.cache_read + agg.cache_write,
                    input: agg.input,
                    output: agg.output,
                    cache_read: agg.cache_read,
                    cache_write: agg.cache_write,
                    cost: agg.cost,
                };
                total.add(&u);
                periods[p_idx].2.add(&u);

                let Some((by_kind, _)) = by else {
                    continue;
                };
                let name = match by_kind {
                    UsageBy::Model => {
                        if bucket_kind == 0 || model.trim().is_empty() {
                            None
                        } else {
                            Some(bare_model(model).to_owned())
                        }
                    }
                    UsageBy::Project => project.filter(|n| !n.is_empty() && (visible || !public)),
                };
                groups.entry(name.clone()).or_default().add(&u);
                period_groups[p_idx].entry(name).or_default().add(&u);
            }
        }

        let periods_json: Vec<Value> = periods
            .into_iter()
            .zip(period_groups)
            .map(|((start, end_s, usage), pgroups)| {
                let mut obj = Map::new();
                obj.insert("start".to_owned(), json!(start));
                obj.insert("end".to_owned(), json!(end_s));
                obj.insert("requests".to_owned(), json!(usage.requests));
                obj.insert("tokens".to_owned(), json!(usage.tokens));
                obj.insert("input".to_owned(), json!(usage.input));
                obj.insert("output".to_owned(), json!(usage.output));
                obj.insert("cacheRead".to_owned(), json!(usage.cache_read));
                obj.insert("cacheWrite".to_owned(), json!(usage.cache_write));
                obj.insert("cost".to_owned(), json!(usage.cost));
                if by.is_some() {
                    obj.insert("groups".to_owned(), json!(sorted_usage_groups(pgroups)));
                }
                Value::Object(obj)
            })
            .collect();

        let mut report = json!({
            "from": date_iso_day(from),
            "to": date_iso_day(to),
            "interval": interval_name,
            "by": by.map(|(_, name)| name),
            "excludeUnpublished": exclude_unpublished,
            "total": total,
            "periods": periods_json,
        });
        if by.is_some() {
            report["groups"] = json!(sorted_usage_groups(groups));
        }
        Ok(report)
    })
    .map_err(ReadError::from_err)
}

pub fn handle_extension_usage<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    days_param: Option<&str>,
) -> Result<Value, ReadError> {
    const DEFAULT_EXT_DAYS: i64 = 90;
    const MAX_EXT_DAYS: i64 = 3650;
    let days = match days_param {
        None => DEFAULT_EXT_DAYS,
        Some(raw) => parse_pos_int_days(
            raw,
            MAX_EXT_DAYS,
            format!("days must be an integer from 1 to {MAX_EXT_DAYS}"),
        )?,
    };
    let now = clock.now_ms();
    let since = now - days * DAY_MS;
    let since_day = since.div_euclid(DAY_MS) * DAY_MS;

    meta.read(|tx| {
        let mut tool_tuples = tx.query_map(
            "SELECT name, COALESCE(SUM(calls), 0), COUNT(DISTINCT sid), COALESCE(SUM(errors), 0), MAX(last_at) \
             FROM tool_day WHERE day >= ?1 AND last_at >= ?2 GROUP BY name",
            sql_params!(since_day, since),
            |r| {
                let mut c = r.cursor();
                Ok((
                    c.take::<String>()?,
                    c.take::<i64>()?,
                    c.take::<i64>()?,
                    c.take::<i64>()?,
                    c.take::<Option<i64>>()?,
                ))
            },
        )?;
        tool_tuples.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let tools: Vec<Value> = tool_tuples
            .into_iter()
            .map(|(name, calls, sessions, errors, last_at)| {
                json!({ "name": name, "calls": calls, "sessions": sessions, "errors": errors, "lastAt": last_at })
            })
            .collect();

        let mut cmd_list = tx.query_map(
            "SELECT command, kind, extension, COUNT(*), COUNT(DISTINCT sid), MAX(ts) \
             FROM session_commands WHERE ts >= ?1 \
             GROUP BY command, kind, extension",
            sql_params!(since),
            |r| {
                let mut c = r.cursor();
                Ok((
                    c.take::<String>()?,
                    c.take::<String>()?,
                    c.take::<Option<String>>()?,
                    c.take::<i64>()?,
                    c.take::<i64>()?,
                    c.take::<i64>()?,
                ))
            },
        )?;
        cmd_list.sort_by(|a, b| {
            b.3.cmp(&a.3)
                .then_with(|| (&a.0, &a.1, &a.2).cmp(&(&b.0, &b.1, &b.2)))
        });
        let commands: Vec<Value> = cmd_list
            .into_iter()
            .map(|(command, kind, extension, uses, sessions, last_at)| {
                json!({
                    "command": command, "kind": kind, "extension": extension,
                    "uses": uses, "sessions": sessions, "lastAt": Some(last_at),
                })
            })
            .collect();

        Ok(json!({ "days": days, "since": since, "tools": tools, "commands": commands }))
    })
    .map_err(ReadError::from_err)
}
