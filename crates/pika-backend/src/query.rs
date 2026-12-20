//! Shared strict raw-query-string parser & route query validators (`RFC-009` §6.2 #4).
//!
//! Enforces identical query parsing across Native (`crates/pika-server`) and Cloudflare Edge
//! (`workers/pika-edge`, including pre-dispatched bulk reads, `model-catalog`, `stage-line`,
//! and `batch`) on all `/api/v1/*`, `/api/public/*`, and `/api/node/*` routes while leaving
//! `/auth/*` PKCE & HTML `<form>` routes exempt.

use std::collections::BTreeMap;
use std::str::FromStr;

use pika_core::read_pin::ReadScope;
use pika_core::search_index::ReadScope as SearchScope;
use pika_core::search_index::pipeline::{SearchRequestParams, parse_search_request};
use url::form_urlencoded;

use crate::api_error::ApiError;
use crate::memory::ViewMode;
use crate::read::{
    EntriesQuery, HerderDetailQuery, HerderListQuery, SearchQuery, SessionListQuery,
    StatisticsQuery, TurnsQuery, UsageQuery, parse_bool_param, parse_time_str,
    validate_turns_query,
};

/// Strictly parsed raw URL query parameters (rejects duplicate keys with `400 bad_request`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct QueryParams {
    map: BTreeMap<String, String>,
}

impl QueryParams {
    /// Parses a raw URL query string (`a=1&b=2`), rejecting ANY duplicate parameter key
    /// (including identical values such as `limit=5&limit=5`) with `400 bad_request`.
    pub fn parse_strict(raw_query: &str) -> Result<Self, ApiError> {
        let mut map = BTreeMap::new();
        if raw_query.is_empty() {
            return Ok(Self { map });
        }
        for (k, v) in form_urlencoded::parse(raw_query.as_bytes()) {
            let key = k.into_owned();
            if map.contains_key(&key) {
                return Err(ApiError::bad_request(format!(
                    "duplicate query parameter: {key}"
                )));
            }
            map.insert(key, v.into_owned());
        }
        Ok(Self { map })
    }

    pub fn get(&self, key: &str) -> Option<&str> {
        self.map.get(key).map(String::as_str)
    }

    pub fn get_owned(&self, key: &str) -> Option<String> {
        self.map.get(key).cloned()
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.map.contains_key(key)
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }

    pub fn opt_bool(&self, key: &str) -> Result<Option<bool>, ApiError> {
        match self.get(key) {
            None => Ok(None),
            Some(raw) => parse_bool_param(key, raw)
                .map(Some)
                .map_err(ApiError::from),
        }
    }

    pub fn opt_int<T: FromStr>(&self, key: &str) -> Result<Option<T>, ApiError> {
        match self.get(key) {
            None => Ok(None),
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(ApiError::bad_request(format!("{key} must not be empty")));
                }
                trimmed
                    .parse::<T>()
                    .map(Some)
                    .map_err(|_| ApiError::bad_request(format!("invalid {key}")))
            }
        }
    }

    pub fn opt_usize_min(&self, key: &str, min: usize) -> Result<Option<usize>, ApiError> {
        match self.opt_int::<usize>(key)? {
            None => Ok(None),
            Some(n) if n >= min => Ok(Some(n)),
            Some(_) => Err(ApiError::bad_request(format!("{key} must be >= {min}"))),
        }
    }

    pub fn opt_time_ms(&self, key: &str) -> Result<Option<i64>, ApiError> {
        match self.get(key) {
            None => Ok(None),
            Some(raw) => parse_time_str(key, raw)
                .map(Some)
                .map_err(ApiError::from),
        }
    }
}

pub fn parse_session_list_query(qp: &QueryParams) -> Result<SessionListQuery, ApiError> {
    Ok(SessionListQuery {
        root: qp.opt_bool("root")?.unwrap_or(false),
        kind: qp.get_owned("kind"),
        project: qp.get_owned("project"),
        project_key: qp.get_owned("projectKey"),
        repository: qp.get_owned("repository"),
        model: qp.get_owned("model"),
        device: qp.get_owned("device"),
        from: qp.opt_time_ms("from")?,
        to: qp.opt_time_ms("to")?,
        q: qp.get_owned("q"),
        limit: qp.opt_int("limit")?,
        cursor: qp.get_owned("cursor"),
    })
}

pub fn parse_entries_query(
    qp: &QueryParams,
    default_omit_memory: bool,
) -> Result<EntriesQuery, ApiError> {
    let omit_memory = qp.opt_bool("omit_memory")?.unwrap_or(default_omit_memory);
    Ok(EntriesQuery {
        from: qp.opt_int("from")?,
        to: qp.opt_int("to")?,
        after: qp.opt_int("after")?,
        limit: qp.opt_int("limit")?.unwrap_or(200),
        omit_memory,
    })
}

/// Unified `GET /sessions/:sid/entries/:seq/raw` query parser (Native & Edge):
/// parses ONLY `omit_memory` (duplicate keys already rejected by `QueryParams::parse_strict`).
pub fn parse_raw_omit_memory(
    qp: &QueryParams,
    default_omit_memory: bool,
) -> Result<bool, ApiError> {
    Ok(qp.opt_bool("omit_memory")?.unwrap_or(default_omit_memory))
}

/// Parses `since` for `GET /sessions/:sid/updates` (preserves `since=-1`; rejects `since=` & `since=abc`).
pub fn parse_updates_since(qp: &QueryParams) -> Result<i64, ApiError> {
    Ok(qp.opt_int("since")?.unwrap_or(-1))
}

pub fn parse_turns_query_params(qp: &QueryParams) -> Result<TurnsQuery, ApiError> {
    let tq = TurnsQuery {
        limit: qp.opt_int("limit")?,
        cursor: qp.get_owned("cursor"),
        from: qp.opt_int("from")?,
    };
    validate_turns_query(&tq).map_err(ApiError::from)?;
    Ok(tq)
}

pub fn parse_herder_list_query(qp: &QueryParams) -> Result<HerderListQuery, ApiError> {
    Ok(HerderListQuery {
        limit: qp.opt_int("limit")?,
        cursor: qp.get_owned("cursor"),
        repo: qp.get_owned("repo"),
    })
}

pub fn parse_herder_detail_query(qp: &QueryParams) -> Result<HerderDetailQuery, ApiError> {
    Ok(HerderDetailQuery {
        from: qp.opt_int("from")?,
        limit: qp.opt_int("limit")?,
    })
}

pub fn parse_statistics_query(qp: &QueryParams) -> Result<StatisticsQuery, ApiError> {
    let days = qp.get_owned("days");
    if let Some(ref raw) = days
        && raw != "all"
    {
        let valid = !raw.is_empty()
            && raw.bytes().all(|b| b.is_ascii_digit())
            && raw.parse::<i64>().is_ok_and(|d| (1..=366).contains(&d));
        if !valid {
            return Err(ApiError::bad_request(
                "days must be an integer from 1 to 366 or all",
            ));
        }
    }
    Ok(StatisticsQuery {
        days,
        exclude_unpublished: qp.opt_bool("excludeUnpublished")?.unwrap_or(false),
    })
}

pub fn parse_usage_query(qp: &QueryParams) -> Result<UsageQuery, ApiError> {
    let days = qp.get_owned("days");
    let from = qp.get_owned("from");
    let to = qp.get_owned("to");
    let interval = qp.get_owned("interval");
    let by = qp.get_owned("by");
    if days.is_some() && (from.is_some() || to.is_some()) {
        return Err(ApiError::bad_request(
            "days cannot be combined with from or to",
        ));
    }
    if let Some(ref raw) = days
        && raw != "all"
    {
        let valid = !raw.is_empty()
            && raw.bytes().all(|b| b.is_ascii_digit())
            && raw.parse::<i64>().is_ok_and(|d| (1..=3660).contains(&d));
        if !valid {
            return Err(ApiError::bad_request(
                "days must be an integer from 1 to 3660 or all",
            ));
        }
    }
    if let Some(ref raw) = interval
        && !matches!(raw.as_str(), "day" | "week" | "month" | "total")
    {
        return Err(ApiError::bad_request(
            "interval must be day, week, month, or total",
        ));
    }
    if let Some(ref raw) = by
        && !matches!(raw.as_str(), "model" | "project")
    {
        return Err(ApiError::bad_request("by must be model or project"));
    }
    Ok(UsageQuery {
        days,
        from,
        to,
        interval,
        by,
        exclude_unpublished: qp.opt_bool("excludeUnpublished")?.unwrap_or(false),
    })
}

pub fn parse_search_query(qp: &QueryParams, scope: ReadScope) -> Result<SearchQuery, ApiError> {
    let limit = qp.opt_int::<i64>("limit")?;
    let query = SearchQuery {
        q: qp.get_owned("q"),
        prefix: qp.get_owned("prefix"),
        sort: qp.get_owned("sort"),
        group: qp.get_owned("group"),
        exclude: qp.get_owned("exclude"),
        device: qp.get_owned("device"),
        project: qp.get_owned("project"),
        project_key: qp.get_owned("projectKey"),
        limit,
        cursor: qp.get_owned("cursor"),
    };
    let search_scope = match scope {
        ReadScope::Owner => SearchScope::Owner,
        ReadScope::Public => SearchScope::Public,
        ReadScope::Agent => SearchScope::Agent,
    };
    let params = SearchRequestParams {
        q: query.q.as_deref(),
        prefix: query.prefix.as_deref(),
        sort: query.sort.as_deref(),
        group: query.group.as_deref(),
        exclude: query.exclude.as_deref(),
        device: query.device.as_deref(),
        project: query.project.as_deref(),
        project_key: query.project_key.as_deref(),
        limit: query.limit,
        cursor: query.cursor.as_deref(),
        scope: search_scope,
        exclude_hidden: scope != ReadScope::Owner,
    };
    parse_search_request(&params).map_err(|e| ApiError::from_core_for_do_rpc(&e))?;
    Ok(query)
}

pub fn parse_telemetry_days(qp: &QueryParams) -> Result<Option<u32>, ApiError> {
    match qp.opt_int::<u32>("days")? {
        None => Ok(None),
        Some(d @ (7 | 30 | 90)) => Ok(Some(d)),
        Some(_) => Err(ApiError::bad_request("days must be 7, 30, or 90")),
    }
}

pub fn parse_extension_usage_days(qp: &QueryParams) -> Result<Option<String>, ApiError> {
    match qp.get("days") {
        None => Ok(None),
        Some(raw) => {
            let valid = !raw.is_empty()
                && raw.bytes().all(|b| b.is_ascii_digit())
                && raw.parse::<i64>().is_ok_and(|d| (1..=3650).contains(&d));
            if !valid {
                return Err(ApiError::bad_request(
                    "days must be an integer from 1 to 3650",
                ));
            }
            Ok(Some(raw.to_owned()))
        }
    }
}

pub fn parse_agent_memory_view(qp: &QueryParams) -> Result<ViewMode, ApiError> {
    match qp.get("view") {
        None | Some("full") => Ok(ViewMode::Full),
        Some("index") => Ok(ViewMode::Index),
        Some(_) => Err(ApiError::bad_request("view must be full or index")),
    }
}

pub fn parse_agent_memory_search_limit(qp: &QueryParams) -> Result<Option<usize>, ApiError> {
    match qp.get("limit") {
        None => Ok(None),
        Some(raw) => {
            if raw.is_empty() {
                return Err(ApiError::bad_request("limit must be 1 to 100"));
            }
            raw.parse::<usize>()
                .map(Some)
                .map_err(|_| ApiError::bad_request("limit must be 1 to 100"))
        }
    }
}

pub fn parse_bot_runs_limit(qp: &QueryParams) -> Result<usize, ApiError> {
    Ok(qp.opt_usize_min("limit", 1)?.unwrap_or(50))
}

pub fn parse_relay_room_detail_query(qp: &QueryParams) -> Result<(usize, u64), ApiError> {
    let limit = qp.opt_usize_min("limit", 1)?.unwrap_or(100);
    let after = qp.opt_int::<u64>("after")?.unwrap_or(0);
    Ok((limit, after))
}

pub fn parse_relay_events_limit(qp: &QueryParams) -> Result<usize, ApiError> {
    Ok(qp.opt_int::<usize>("limit")?.unwrap_or(100))
}

pub fn parse_relay_rooms_include_archived(qp: &QueryParams) -> Result<bool, ApiError> {
    Ok(qp.opt_bool("includeArchived")?.unwrap_or(false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_query_rejects_duplicates_and_empty_typed_values() {
        assert!(QueryParams::parse_strict("limit=5&limit=5").is_err());
        assert!(QueryParams::parse_strict("a=1&b=2&a=3").is_err());

        let qp = QueryParams::parse_strict("excludeUnpublished=").unwrap();
        assert!(parse_statistics_query(&qp).is_err());

        let qp = QueryParams::parse_strict("includeArchived=").unwrap();
        assert!(parse_relay_rooms_include_archived(&qp).is_err());

        let qp = QueryParams::parse_strict("omit_memory=yes").unwrap();
        assert!(parse_raw_omit_memory(&qp, false).is_err());

        let qp = QueryParams::parse_strict("since=-1").unwrap();
        assert_eq!(parse_updates_since(&qp).unwrap(), -1);

        let qp = QueryParams::parse_strict("since=abc").unwrap();
        assert!(parse_updates_since(&qp).is_err());

        let qp = QueryParams::parse_strict("from=0&cursor=abc").unwrap();
        assert!(parse_turns_query_params(&qp).is_err());

        let qp = QueryParams::parse_strict("view=").unwrap();
        assert!(parse_agent_memory_view(&qp).is_err());

        let qp = QueryParams::parse_strict("limit=").unwrap();
        assert!(parse_agent_memory_search_limit(&qp).is_err());

        let qp = QueryParams::parse_strict("prefix=").unwrap();
        assert!(parse_search_query(&qp, ReadScope::Owner).is_err());
    }
}
