//! Foreman Arena domain types, O(1)-RAM event extraction, active-branch replay state machine,
//! and overall Elo ranking calculation.
//!
//! Shared identically by native `crates/pika-server` and Cloudflare `workers/pika-edge`.

use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};

use crate::fold::{for_each_obj_field, raw_str_prefix_str};
use crate::util::{cut_bytes, format_iso_ms};

/// Custom entry type (`type: "custom"`) persisted by Foreman Arena in coordinator journals.
pub const ARENA_CUSTOM_TYPE: &str = "foreman-arena";
/// Hidden custom message type (`type: "custom_message"`) carrying blind candidate previews.
pub const ARENA_READY_CUSTOM_TYPE: &str = "foreman-arena-ready";
/// Derived marker for tool results whose nested calls invoked a Foreman Arena tool.
pub const ARENA_CALLS_TYPE: &str = "foreman-arena-calls";
/// `pi-extensions.session-link` `agentType` for private Foreman Arena worker sessions.
pub const ARENA_AGENT_TYPE: &str = "foreman-arena";
/// Tool names belonging to Foreman Arena (never indexed, omitted on Public & Agent namespaces).
pub const ARENA_TOOL_NAMES: [&str; 2] = ["foreman_arena", "foreman_verdict"];

const MAX_SHORT_FIELD_BYTES: usize = 512;
const MAX_TEXT_FIELD_BYTES: usize = 16 * 1024;
const MAX_EXACT_TEXT_PARSE_BYTES: usize = 32 * 1024;

#[inline]
pub fn is_arena_tool(name: &str) -> bool {
    ARENA_TOOL_NAMES.contains(&name)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaIdentity {
    pub provider: String,
    pub model_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArenaSides<T> {
    #[serde(rename = "A")]
    pub a: T,
    #[serde(rename = "B")]
    pub b: T,
}

/// Explicit projection of a worker summary. Raw session entries also contain private paths,
/// branch/tree refs, failure diagnostics, and blind reports which are never stored or served.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaWorkerSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArenaCandidate {
    #[serde(flatten)]
    pub identity: ArenaIdentity,
    #[serde(flatten)]
    pub worker: ArenaWorkerSummary,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArenaDecision {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub judge: Option<ArenaIdentity>,
    pub workers: ArenaSides<ArenaCandidate>,
    pub verdict: String,
    pub reason: String,
}

/// Compact whitelisted Arena lifecycle event extracted from a `foreman-arena` custom entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "lowercase")]
pub enum ArenaEvent {
    Dispatch {
        description: String,
        category: String,
        mapping: ArenaSides<ArenaIdentity>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        judge: Option<ArenaIdentity>,
    },
    Ready {
        workers: ArenaSides<ArenaWorkerSummary>,
    },
    Failed {
        failure: String,
    },
    Verdict {
        verdict: String,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        judge: Option<ArenaIdentity>,
    },
    Adoption {
        adopted: String,
        repaired: bool,
    },
}

/// Stored per-session projected match payload (`session_arena_matches.match_json`).
///
/// Pending matches (`dispatch`, `ready`, `failed`) NEVER carry `decision` (no candidate identities,
/// judge, workers, verdict, or reason).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedArenaMatch {
    pub match_id: String,
    pub started_ms: i64,
    pub description: String,
    pub category: String,
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<String>,
    #[serde(flatten)]
    pub decision: Option<ArenaDecision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adopted: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repaired: Option<bool>,
}

impl ProjectedArenaMatch {
    pub fn phase_rank(&self) -> u8 {
        phase_progress(&self.phase)
    }

    /// Returns `(a_provider, a_model, b_provider, b_model, verdict)` iff this match has a blind
    /// decision eligible for Elo scoring (`verdict` in `"A" | "B" | "tie"` and distinct non-blank
    /// worker identities).
    pub fn rated_tuple(&self) -> Option<(&str, &str, &str, &str, &str)> {
        let decision = self.decision.as_ref()?;
        let left = (
            decision.workers.a.identity.provider.as_str(),
            decision.workers.a.identity.model_id.as_str(),
        );
        let right = (
            decision.workers.b.identity.provider.as_str(),
            decision.workers.b.identity.model_id.as_str(),
        );
        if left == right
            || [left.0, left.1, right.0, right.1]
                .iter()
                .any(|s| s.trim().is_empty())
        {
            return None;
        }
        if !matches!(decision.verdict.as_str(), "A" | "B" | "tie") {
            return None;
        }
        Some((left.0, left.1, right.0, right.1, decision.verdict.as_str()))
    }

    pub fn into_wire(self, session_id: String, project: Option<String>) -> ArenaMatch {
        let revealed = matches!(self.phase.as_str(), "verdict" | "adoption");
        ArenaMatch {
            match_id: self.match_id,
            session_id,
            project,
            started_at: format_iso_ms(self.started_ms),
            description: self.description,
            category: self.category,
            phase: self.phase,
            failure: self.failure,
            decision: if revealed { self.decision } else { None },
            adopted: self.adopted,
            repaired: self.repaired,
            started_ms: self.started_ms,
        }
    }
}

#[inline]
pub fn phase_progress(phase: &str) -> u8 {
    match phase {
        "adoption" => 4,
        "verdict" => 3,
        "failed" => 2,
        "ready" => 1,
        _ => 0,
    }
}

/// Wire JSON DTO for `GET /api/v1/arena/matches` items.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaMatch {
    pub match_id: String,
    pub session_id: String,
    pub project: Option<String>,
    pub started_at: String,
    pub description: String,
    pub category: String,
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<String>,
    #[serde(flatten)]
    pub decision: Option<ArenaDecision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adopted: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repaired: Option<bool>,
    #[serde(skip)]
    pub started_ms: i64,
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Serialize, Deserialize)]
struct EloRecord {
    wins: u32,
    draws: u32,
    losses: u32,
    #[serde(skip)]
    change: f64,
}

/// Wire JSON DTO for `GET /api/v1/arena/matches` initial-page `rankings`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaRanking {
    pub provider: String,
    pub model_id: String,
    pub elo: i32,
    pub wins: u32,
    pub draws: u32,
    pub losses: u32,
}

/// Replays blind verdicts oldest-first (`INITIAL = 1500.0`, `K = 32.0`, `"A"`/`"B"`/`"tie"` only).
/// Adoption decisions do not change Elo; full `f64` precision is kept until display rounding.
pub fn compute_arena_rankings<'a>(
    oldest_first: impl IntoIterator<Item = (&'a str, &'a str, &'a str, &'a str, &'a str)>,
) -> Vec<ArenaRanking> {
    const INITIAL: f64 = 1500.0;
    const K: f64 = 32.0;

    let mut records = BTreeMap::<(&str, &str), EloRecord>::new();
    for (a_prov, a_model, b_prov, b_model, verdict) in oldest_first {
        let left = (a_prov, a_model);
        let right = (b_prov, b_model);
        if left == right
            || [left.0, left.1, right.0, right.1]
                .iter()
                .any(|s| s.trim().is_empty())
        {
            continue;
        }
        let mut a = records.get(&left).copied().unwrap_or_default();
        let mut b = records.get(&right).copied().unwrap_or_default();
        let actual = match verdict {
            "A" => {
                a.wins += 1;
                b.losses += 1;
                1.0
            }
            "B" => {
                b.wins += 1;
                a.losses += 1;
                0.0
            }
            "tie" => {
                a.draws += 1;
                b.draws += 1;
                0.5
            }
            _ => continue,
        };
        let expected = 1.0 / (1.0 + 10_f64.powf((b.change - a.change) / 400.0));
        let delta = K * (actual - expected);
        a.change += delta;
        b.change -= delta;
        records.insert(left, a);
        records.insert(right, b);
    }

    let mut rows: Vec<ArenaRanking> = records
        .into_iter()
        .map(|((provider, model_id), rec)| ArenaRanking {
            provider: provider.to_owned(),
            model_id: model_id.to_owned(),
            elo: (INITIAL + rec.change).round() as i32,
            wins: rec.wins,
            draws: rec.draws,
            losses: rec.losses,
        })
        .collect();
    // Preserve ascending `(provider, model_id)` order from `BTreeMap` for equal rounded ratings.
    rows.sort_by_key(|row| Reverse(row.elo));
    rows
}

struct MatchState {
    item: ProjectedArenaMatch,
    mapping: Option<ArenaSides<ArenaIdentity>>,
    dispatch_judge: Option<ArenaIdentity>,
    workers: Option<ArenaSides<ArenaWorkerSummary>>,
}

impl MatchState {
    /// Mirrors `arena-history.ts` & upstream `services/pika/src/read/arena.rs`.
    /// Only the currently pending ballot can be closed from the `ready` state.
    fn advance(&mut self, change: ArenaEvent, pending: &mut Option<String>) {
        let item = &mut self.item;
        let current = pending.as_ref() == Some(&item.match_id);
        match (item.phase.as_str(), change) {
            ("dispatch", ArenaEvent::Ready { workers }) => {
                if [&workers.a, &workers.b].iter().any(|worker| {
                    worker
                        .duration_ms
                        .as_ref()
                        .and_then(Number::as_f64)
                        .is_some_and(|ms| ms < 0.0)
                }) {
                    return;
                }
                self.workers = Some(workers);
                item.phase = "ready".to_owned();
                *pending = Some(item.match_id.clone());
            }
            ("dispatch" | "ready", ArenaEvent::Failed { failure })
                if (item.phase == "dispatch" || current)
                    && matches!(
                        failure.as_str(),
                        "quota" | "timeout" | "cancelled" | "error"
                    ) =>
            {
                if current {
                    *pending = None;
                }
                item.phase = "failed".to_owned();
                item.failure = Some(failure);
            }
            (
                "ready",
                ArenaEvent::Verdict {
                    verdict,
                    reason,
                    judge,
                },
            ) if current
                && !reason.trim().is_empty()
                && matches!(
                    verdict.as_str(),
                    "A" | "B" | "tie" | "neither" | "inconclusive"
                ) =>
            {
                let Some(mapping) = self.mapping.take() else {
                    return;
                };
                let Some(workers) = self.workers.take() else {
                    return;
                };
                *pending = None;
                item.decision = Some(ArenaDecision {
                    judge: judge.or_else(|| self.dispatch_judge.take()),
                    workers: ArenaSides {
                        a: ArenaCandidate {
                            identity: mapping.a,
                            worker: workers.a,
                        },
                        b: ArenaCandidate {
                            identity: mapping.b,
                            worker: workers.b,
                        },
                    },
                    verdict,
                    reason,
                });
                item.phase = "verdict".to_owned();
            }
            ("verdict", ArenaEvent::Adoption { adopted, repaired })
                if matches!(adopted.as_str(), "A" | "B" | "both" | "neither") =>
            {
                item.phase = "adoption".to_owned();
                item.adopted = Some(adopted);
                item.repaired = Some(repaired);
            }
            _ => {}
        }
    }
}

/// Replays chronological `foreman-arena` events along a single session's active branch.
pub fn replay_arena_events(events: &[(Option<i64>, String, ArenaEvent)]) -> Vec<ProjectedArenaMatch> {
    let mut matches: HashMap<String, MatchState> = HashMap::new();
    let mut pending: Option<String> = None;

    for (ts, id, change) in events {
        if let Some(state) = matches.get_mut(id) {
            state.advance(change.clone(), &mut pending);
        } else if let Some(started_ms) = *ts
            && let ArenaEvent::Dispatch {
                description,
                category,
                mapping,
                judge,
            } = change.clone()
        {
            let item = ProjectedArenaMatch {
                match_id: id.clone(),
                started_ms,
                description,
                category,
                phase: "dispatch".to_owned(),
                failure: None,
                decision: None,
                adopted: None,
                repaired: None,
            };
            matches.insert(
                id.clone(),
                MatchState {
                    item,
                    mapping: Some(mapping),
                    dispatch_judge: judge,
                    workers: None,
                },
            );
        }
    }

    let mut out: Vec<ProjectedArenaMatch> = matches.into_values().map(|s| s.item).collect();
    out.sort_by(|a, b| (b.started_ms, &b.match_id).cmp(&(a.started_ms, &a.match_id)));
    out
}

// ============================================================================
// Zero-DOM Streaming Extractor for `foreman-arena` Custom Entry `data`
// ============================================================================

fn parse_exact_json_string(raw: &str, max_bytes: usize) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() < 2 || !trimmed.starts_with('"') || !trimmed.ends_with('"') {
        return None;
    }
    if trimmed.len() <= max_bytes.saturating_mul(6).min(MAX_EXACT_TEXT_PARSE_BYTES) {
        let s: String = serde_json::from_str(trimmed).ok()?;
        Some(if s.len() <= max_bytes {
            s
        } else {
            cut_bytes(&s, max_bytes).to_owned()
        })
    } else {
        let (prefix, _) = raw_str_prefix_str(trimmed, max_bytes)?;
        Some(cut_bytes(&prefix, max_bytes).to_owned())
    }
}

fn is_json_string_literal(raw: &str) -> bool {
    let t = raw.trim();
    t.len() >= 2 && t.starts_with('"') && t.ends_with('"')
}

fn parse_json_bool(raw: &str) -> Option<bool> {
    match raw.trim() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

fn parse_identity(raw: &str) -> Option<ArenaIdentity> {
    let trimmed = raw.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let mut f_provider: Option<&str> = None;
    let mut f_model_id: Option<&str> = None;
    let mut f_thinking: Option<&str> = None;
    if !for_each_obj_field(trimmed, |k, v| match k {
        "provider" => f_provider = Some(v),
        "modelId" => f_model_id = Some(v),
        "thinking" => f_thinking = Some(v),
        _ => {}
    }) {
        return None;
    }
    let provider = parse_exact_json_string(f_provider?, MAX_SHORT_FIELD_BYTES)?;
    let model_id = parse_exact_json_string(f_model_id?, MAX_SHORT_FIELD_BYTES)?;
    let thinking = match f_thinking.map(str::trim) {
        None | Some("null") => None,
        Some(v) => Some(parse_exact_json_string(v, 128)?),
    };
    Some(ArenaIdentity {
        provider,
        model_id,
        thinking,
    })
}

fn parse_opt_identity(raw: Option<&str>) -> Option<Option<ArenaIdentity>> {
    match raw.map(str::trim) {
        None | Some("null") => Some(None),
        Some(v) => Some(Some(parse_identity(v)?)),
    }
}

fn parse_sides<T>(raw: &str, mut parse_side: impl FnMut(&str) -> Option<T>) -> Option<ArenaSides<T>> {
    let trimmed = raw.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let mut f_a: Option<&str> = None;
    let mut f_b: Option<&str> = None;
    if !for_each_obj_field(trimmed, |k, v| match k {
        "A" => f_a = Some(v),
        "B" => f_b = Some(v),
        _ => {}
    }) {
        return None;
    }
    Some(ArenaSides {
        a: parse_side(f_a?)?,
        b: parse_side(f_b?)?,
    })
}

fn parse_worker_summary(raw: &str) -> Option<ArenaWorkerSummary> {
    let trimmed = raw.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let mut f_duration_ms: Option<&str> = None;
    let mut f_tokens: Option<&str> = None;
    let mut f_session_id: Option<&str> = None;
    let mut f_commit: Option<&str> = None;
    if !for_each_obj_field(trimmed, |k, v| match k {
        "durationMs" => f_duration_ms = Some(v),
        "tokens" => f_tokens = Some(v),
        "sessionId" => f_session_id = Some(v),
        "commit" => f_commit = Some(v),
        _ => {}
    }) {
        return None;
    }
    let duration_ms = match f_duration_ms.map(str::trim) {
        None | Some("null") => None,
        Some(v) => {
            if v.len() > 64 {
                return None;
            }
            match serde_json::from_str::<Value>(v).ok()? {
                Value::Number(n) => Some(n),
                _ => return None,
            }
        }
    };
    let tokens = match f_tokens.map(str::trim) {
        None | Some("null") => None,
        Some(v) => {
            if v.len() > 64 {
                return None;
            }
            match serde_json::from_str::<Value>(v).ok()? {
                Value::Number(n) => Some(n.as_u64()?),
                _ => return None,
            }
        }
    };
    let session_id = match f_session_id.map(str::trim) {
        None | Some("null") => None,
        Some(v) => Some(parse_exact_json_string(v, MAX_SHORT_FIELD_BYTES)?),
    };
    let commit = match f_commit.map(str::trim) {
        None | Some("null") => None,
        Some(v) => Some(parse_exact_json_string(v, 256)?),
    };
    Some(ArenaWorkerSummary {
        duration_ms,
        tokens,
        session_id,
        commit,
    })
}

/// Extracts and validates a whitelisted `(matchId, ArenaEvent)` directly from the raw JSON slice
/// of a `foreman-arena` custom entry's `"data"` field in O(1) RAM (skipping arbitrarily large
/// unwhitelisted fields like `pad`, `preview`, `prompt`, `report`, `reports`, `branch`, `tree`,
/// or `recoveryPath` without allocating them).
pub fn extract_arena_event_from_data(data_raw: &str) -> Option<(String, ArenaEvent)> {
    let trimmed = data_raw.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let mut f_version: Option<&str> = None;
    let mut f_match_id: Option<&str> = None;
    let mut f_phase: Option<&str> = None;
    let mut f_description: Option<&str> = None;
    let mut f_category: Option<&str> = None;
    let mut f_base_sha: Option<&str> = None;
    let mut f_pair_key: Option<&str> = None;
    let mut f_reset: Option<&str> = None;
    let mut f_mapping: Option<&str> = None;
    let mut f_judge: Option<&str> = None;
    let mut f_workers: Option<&str> = None;
    let mut f_failure: Option<&str> = None;
    let mut f_verdict: Option<&str> = None;
    let mut f_reason: Option<&str> = None;
    let mut f_adopted: Option<&str> = None;
    let mut f_repaired: Option<&str> = None;

    if !for_each_obj_field(trimmed, |k, v| match k {
        "version" => f_version = Some(v),
        "matchId" => f_match_id = Some(v),
        "phase" => f_phase = Some(v),
        "description" => f_description = Some(v),
        "category" => f_category = Some(v),
        "baseSha" => f_base_sha = Some(v),
        "pairKey" => f_pair_key = Some(v),
        "reset" => f_reset = Some(v),
        "mapping" => f_mapping = Some(v),
        "judge" => f_judge = Some(v),
        "workers" => f_workers = Some(v),
        "failure" => f_failure = Some(v),
        "verdict" => f_verdict = Some(v),
        "reason" => f_reason = Some(v),
        "adopted" => f_adopted = Some(v),
        "repaired" => f_repaired = Some(v),
        _ => {}
    }) {
        return None;
    }

    let version_val = f_version.map(str::trim)?;
    if version_val.len() > 16
        || serde_json::from_str::<Value>(version_val)
            .ok()
            .and_then(|v| v.as_u64())
            != Some(1)
    {
        return None;
    }

    let match_id = parse_exact_json_string(f_match_id?, MAX_SHORT_FIELD_BYTES)?;
    if match_id.trim().is_empty() {
        return None;
    }

    let phase = parse_exact_json_string(f_phase?, 32)?;
    let event = match phase.as_str() {
        "dispatch" => {
            if !is_json_string_literal(f_base_sha?) || !is_json_string_literal(f_pair_key?) {
                return None;
            }
            let _reset = parse_json_bool(f_reset?)?;
            let description = parse_exact_json_string(f_description?, MAX_TEXT_FIELD_BYTES)?;
            let category = parse_exact_json_string(f_category?, 256)?;
            let mapping = parse_sides(f_mapping?, parse_identity)?;
            let judge = parse_opt_identity(f_judge)?;
            ArenaEvent::Dispatch {
                description,
                category,
                mapping,
                judge,
            }
        }
        "ready" => {
            let workers = parse_sides(f_workers?, parse_worker_summary)?;
            ArenaEvent::Ready { workers }
        }
        "failed" => {
            let failure = parse_exact_json_string(f_failure?, 64)?;
            let _workers = parse_sides(f_workers?, parse_worker_summary)?;
            ArenaEvent::Failed { failure }
        }
        "verdict" => {
            let verdict = parse_exact_json_string(f_verdict?, 64)?;
            let reason = parse_exact_json_string(f_reason?, MAX_TEXT_FIELD_BYTES)?;
            let judge = parse_opt_identity(f_judge)?;
            ArenaEvent::Verdict {
                verdict,
                reason,
                judge,
            }
        }
        "adoption" => {
            let adopted = parse_exact_json_string(f_adopted?, 64)?;
            let repaired = parse_json_bool(f_repaired?)?;
            ArenaEvent::Adoption { adopted, repaired }
        }
        _ => return None,
    };

    Some((match_id, event))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn extractor_handles_huge_padded_dispatch_and_rejects_malformed() {
        let mut huge = json!({
            "version": 1,
            "matchId": "m-1",
            "phase": "dispatch",
            "description": "Fix parser",
            "category": "bugfix",
            "baseSha": "abc123",
            "pairKey": "pk",
            "reset": false,
            "mapping": {
                "A": { "provider": "p", "modelId": "m-a", "thinking": "high" },
                "B": { "provider": "p", "modelId": "m-b" }
            },
            "judge": { "provider": "p", "modelId": "judge" }
        });
        huge["pad"] = json!("x".repeat(1_200_000));
        let (id, ev) = extract_arena_event_from_data(&huge.to_string()).unwrap();
        assert_eq!(id, "m-1");
        assert!(matches!(ev, ArenaEvent::Dispatch { .. }));

        let mut bad_ver = json!({
            "version": 2,
            "matchId": "m-1",
            "phase": "adoption",
            "adopted": "A",
            "repaired": false
        });
        assert!(extract_arena_event_from_data(&bad_ver.to_string()).is_none());
        bad_ver["version"] = json!(1);
        assert!(extract_arena_event_from_data(&bad_ver.to_string()).is_some());

        let bad_mapping = json!({
            "version": 1,
            "matchId": "m-2",
            "phase": "dispatch",
            "description": "Task",
            "category": "bugfix",
            "baseSha": "abc",
            "pairKey": "pk",
            "reset": false,
            "mapping": {
                "A": { "provider": "p", "modelId": 3 },
                "B": { "provider": "p", "modelId": "m-b" }
            }
        });
        assert!(extract_arena_event_from_data(&bad_mapping.to_string()).is_none());
    }

    #[test]
    fn elo_math_and_tie_order_match_spec() {
        let r1 = compute_arena_rankings([("p", "a", "p", "b", "A")]);
        assert_eq!(
            r1,
            vec![
                ArenaRanking {
                    provider: "p".into(),
                    model_id: "a".into(),
                    elo: 1516,
                    wins: 1,
                    draws: 0,
                    losses: 0,
                },
                ArenaRanking {
                    provider: "p".into(),
                    model_id: "b".into(),
                    elo: 1484,
                    wins: 0,
                    draws: 0,
                    losses: 1,
                },
            ]
        );

        let r2 = compute_arena_rankings([
            ("p", "a", "p", "b", "A"),
            ("p", "a", "p", "b", "tie"),
            ("p", "u", "p", "b", "inconclusive"),
            ("p", "u", "p", "b", "neither"),
            ("p", "u", "p", "u", "B"),
        ]);
        assert_eq!(
            r2,
            vec![
                ArenaRanking {
                    provider: "p".into(),
                    model_id: "a".into(),
                    elo: 1515,
                    wins: 1,
                    draws: 1,
                    losses: 0,
                },
                ArenaRanking {
                    provider: "p".into(),
                    model_id: "b".into(),
                    elo: 1485,
                    wins: 0,
                    draws: 1,
                    losses: 1,
                },
            ]
        );

        let r_tie = compute_arena_rankings([("z", "same", "a", "same", "tie")]);
        assert_eq!(r_tie[0].provider, "a");
        assert_eq!(r_tie[1].provider, "z");
        assert_eq!(r_tie[0].elo, 1500);
        assert_eq!(r_tie[1].elo, 1500);
    }
}
