//! Runtime-neutral (`wasm32`-clean) Model Catalog types, bundled Dec 2026 Artificial Analysis
//! Intelligence Index v5.0.2 + `models.dev` fallback snapshot, and pure `models.dev/api.json`
//! overlay merger powering `GET /api/v1/model-catalog`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::util::sha256_hex;

/// Wire schema version for `GET /api/v1/model-catalog` (v2 = Artificial Analysis Index v5.0.2).
pub const MODEL_CATALOG_SCHEMA_VERSION: u32 = 2;

/// Default catalog refresh TTL in seconds (24 hours).
pub const DEFAULT_MODEL_CATALOG_TTL_SECONDS: u64 = 24 * 60 * 60;

/// Canonical `models.dev` source identifier.
pub const MODELS_DEV_SOURCE_LABEL: &str = "models.dev/api.json";

/// Embedded Dec 2026 Artificial Analysis Intelligence Index v5.0.2 + `models.dev` catalog snapshot.
pub const DEFAULT_MODEL_CATALOG_JSON: &str = include_str!("default-model-catalog.json");

/// Top-level JSON response payload for `GET /api/v1/model-catalog`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogResponse {
    pub version: u32,
    pub fetched_at: i64,
    pub ttl_seconds: u64,
    pub index_version: String,
    pub sources: Vec<String>,
    pub models: Vec<ModelCatalogEntry>,
}

/// Pricing rates in USD per 1M tokens.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogPrice {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    #[serde(default)]
    pub cache_write: Option<f64>,
}

/// Per-service-tier latency or throughput metrics (`standard` required; `fast` / `flex` optional).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TierMetrics {
    pub standard: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flex: Option<f64>,
}

/// Per-effort benchmark metrics aligned with Artificial Analysis Intelligence Index v5.0.2.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffortMap<T> {
    pub low: T,
    pub medium: T,
    pub high: T,
    pub xhigh: T,
    pub max: T,
}

/// A single frontier model catalog entry combining `models.dev` pricing/limits with
/// Artificial Analysis Intelligence Index v5.0.2 benchmarks.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogEntry {
    pub family_id: String,
    pub name: String,
    pub short: String,
    pub company: String,
    pub released: String,
    pub provider: String,
    pub maker: String,
    pub context_window: u64,
    pub context_label: String,
    pub tiers: Vec<String>,
    pub price: ModelCatalogPrice,
    pub speed: TierMetrics,
    pub ttft: TierMetrics,
    pub score_by_effort: EffortMap<f64>,
    pub task_cost_by_effort: EffortMap<f64>,
    pub task_tok_by_effort: EffortMap<u64>,
    pub think_tok_by_effort: EffortMap<String>,
}

/// Parses and returns the embedded fallback model catalog snapshot.
pub fn default_model_catalog() -> ModelCatalogResponse {
    serde_json::from_str(DEFAULT_MODEL_CATALOG_JSON)
        .expect("embedded default-model-catalog.json must be valid ModelCatalogResponse")
}

/// Serializes `catalog` to canonical JSON bytes and computes its strong SHA-256 HTTP `ETag`
/// (`"<64 lowercase hex>"`).
pub fn canonical_json_and_etag(catalog: &ModelCatalogResponse) -> (Vec<u8>, String) {
    let bytes = serde_json::to_vec(catalog).unwrap_or_else(|_| b"{}".to_vec());
    let etag = format!("\"{}\"", sha256_hex(&bytes));
    (bytes, etag)
}

/// Checks whether an HTTP `If-None-Match` header matches `etag` per RFC 9110 §13.1.2
/// (supports `*`, comma-separated entity-tag lists, and weak `W/"..."` comparison).
pub fn if_none_match_matches(if_none_match: Option<&str>, etag: &str) -> bool {
    let Some(header) = if_none_match else {
        return false;
    };
    let target = strip_weak_prefix(etag.trim());
    if target.is_empty() {
        return false;
    }
    header.split(',').any(|raw| {
        let tag = raw.trim();
        tag == "*" || strip_weak_prefix(tag) == target
    })
}

fn strip_weak_prefix(tag: &str) -> &str {
    tag.strip_prefix("W/")
        .or_else(|| tag.strip_prefix("w/"))
        .unwrap_or(tag)
        .trim()
}

/// Formats a token context window into a compact UI label (`1000000` → `"1M"`, `1050000` → `"1.05M"`,
/// `500000` → `"500k"`).
pub fn format_context_label(context_window: u64) -> String {
    if context_window >= 1_000_000 {
        let millions = context_window as f64 / 1_000_000.0;
        let formatted = format!("{millions:.2}");
        let trimmed = formatted.trim_end_matches('0').trim_end_matches('.');
        format!("{trimmed}M")
    } else if context_window >= 1_000 {
        if context_window.is_multiple_of(1_000) {
            format!("{}k", context_window / 1_000)
        } else {
            let thousands = context_window as f64 / 1_000.0;
            let formatted = format!("{thousands:.1}");
            let trimmed = formatted.trim_end_matches('0').trim_end_matches('.');
            format!("{trimmed}k")
        }
    } else {
        context_window.to_string()
    }
}

/// Formats an ISO `YYYY-MM` or `YYYY-MM-DD` release date into `"Mon YYYY"` (e.g. `"2026-11-18"` →
/// `"Nov 2026"`). Already-human-formatted strings are preserved trimmed as-is.
pub fn format_release_date(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = trimmed.split('-');
    if let (Some(year_str), Some(month_str)) = (parts.next(), parts.next())
        && year_str.len() == 4
        && year_str.bytes().all(|b| b.is_ascii_digit())
        && month_str.len() == 2
        && let Ok(month) = month_str.parse::<u32>()
    {
        let month_name = match month {
            1 => Some("Jan"),
            2 => Some("Feb"),
            3 => Some("Mar"),
            4 => Some("Apr"),
            5 => Some("May"),
            6 => Some("Jun"),
            7 => Some("Jul"),
            8 => Some("Aug"),
            9 => Some("Sep"),
            10 => Some("Oct"),
            11 => Some("Nov"),
            12 => Some("Dec"),
            _ => None,
        };
        if let Some(mon) = month_name {
            return Some(format!("{mon} {year_str}"));
        }
    }
    Some(trimmed.to_owned())
}

#[derive(Clone, Debug)]
struct ModelsDevOverlay<'a> {
    provider_key: &'a str,
    model_key: &'a str,
    bare_id: &'a str,
    bare_id_slug: String,
    name_slug: Option<String>,
    input: Option<f64>,
    output: Option<f64>,
    cache_read: Option<f64>,
    cache_write: CacheWriteUpdate,
    release_date: Option<&'a str>,
    context_window: Option<u64>,
}

#[derive(Clone, Copy, Debug)]
enum CacheWriteUpdate {
    Absent,
    Clear,
    Set(f64),
}

impl ModelsDevOverlay<'_> {
    fn has_paid_price(&self) -> bool {
        matches!(
            (self.input, self.output),
            (Some(i), Some(o)) if i > 0.0 || o > 0.0
        )
    }

    fn has_any_price(&self) -> bool {
        self.input.is_some() && self.output.is_some()
    }
}

fn non_neg_f64(value: Option<&Value>) -> Option<f64> {
    value?.as_f64().filter(|r| r.is_finite() && *r >= 0.0)
}

fn positive_u64(value: Option<&Value>) -> Option<u64> {
    let val = value?;
    if let Some(u) = val.as_u64() {
        return (u > 0).then_some(u);
    }
    val.as_f64()
        .filter(|f| f.is_finite() && *f > 0.0 && f.fract() == 0.0 && *f <= (u64::MAX as f64))
        .map(|f| f as u64)
}

fn bare_model_id(id: &str) -> &str {
    id.rsplit('/').next().unwrap_or(id).trim()
}

fn normalize_slug(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

fn is_dated_snapshot_of(candidate_slug: &str, base_slug: &str) -> bool {
    if base_slug.is_empty() {
        return false;
    }
    let Some(rest) = candidate_slug.strip_prefix(base_slug) else {
        return false;
    };
    let Some(suffix) = rest.strip_prefix('-') else {
        return false;
    };
    // Match dated snapshots like `20260928`, `2026-11-12`, or `latest`, without matching `-mini` / `-pro`.
    suffix == "latest"
        || (suffix.len() >= 4 && suffix.as_bytes()[..4].iter().all(u8::is_ascii_digit))
}

fn is_canonical_provider(entry_provider: &str, models_dev_provider: &str) -> bool {
    let ep = entry_provider.trim().to_ascii_lowercase();
    let mp = models_dev_provider.trim().to_ascii_lowercase();
    if ep == mp {
        return true;
    }
    match ep.as_str() {
        "google" => matches!(mp.as_str(), "google-vertex" | "gemini"),
        "zai" => matches!(mp.as_str(), "z-ai" | "zhipu" | "zhipuai"),
        "xai" => matches!(mp.as_str(), "x-ai"),
        _ => false,
    }
}

fn match_quality(entry: &ModelCatalogEntry, family_slug: &str, name_slug: &str, cand: &ModelsDevOverlay<'_>) -> u8 {
    if cand.bare_id.eq_ignore_ascii_case(&entry.family_id) {
        return 4;
    }
    if cand.bare_id_slug == family_slug || (!name_slug.is_empty() && cand.bare_id_slug == name_slug) {
        return 3;
    }
    if let Some(ref c_name) = cand.name_slug
        && !name_slug.is_empty()
        && c_name == name_slug
    {
        return 2;
    }
    if is_dated_snapshot_of(&cand.bare_id_slug, family_slug)
        || is_dated_snapshot_of(&cand.bare_id_slug, name_slug)
    {
        return 1;
    }
    0
}

fn extract_models_dev_entries(models_dev_json: &Value) -> Vec<ModelsDevOverlay<'_>> {
    let Some(providers) = models_dev_json.as_object() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (provider_key, provider_val) in providers {
        let Some(models) = provider_val.get("models").and_then(Value::as_object) else {
            continue;
        };
        for (model_key, model_val) in models {
            let Some(obj) = model_val.as_object() else {
                continue;
            };
            let raw_id = obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(model_key.as_str());
            let bare_id = bare_model_id(raw_id);
            if bare_id.is_empty() {
                continue;
            }
            let bare_id_slug = normalize_slug(bare_id);
            if bare_id_slug.is_empty() {
                continue;
            }
            let name_slug = obj
                .get("name")
                .and_then(Value::as_str)
                .map(normalize_slug)
                .filter(|s| !s.is_empty());

            let cost_obj = obj.get("cost").and_then(Value::as_object);
            let input = cost_obj.and_then(|c| non_neg_f64(c.get("input")));
            let output = cost_obj.and_then(|c| non_neg_f64(c.get("output")));
            let cache_read = cost_obj.and_then(|c| non_neg_f64(c.get("cache_read")));
            let cache_write = match cost_obj.and_then(|c| c.get("cache_write")) {
                None => CacheWriteUpdate::Absent,
                Some(Value::Null) => CacheWriteUpdate::Clear,
                Some(v) => match non_neg_f64(Some(v)) {
                    Some(rate) => CacheWriteUpdate::Set(rate),
                    None => CacheWriteUpdate::Absent,
                },
            };

            let release_date = obj
                .get("release_date")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let context_window = obj
                .get("limit")
                .and_then(Value::as_object)
                .and_then(|l| positive_u64(l.get("context")));

            out.push(ModelsDevOverlay {
                provider_key: provider_key.as_str(),
                model_key: model_key.as_str(),
                bare_id,
                bare_id_slug,
                name_slug,
                input,
                output,
                cache_read,
                cache_write,
                release_date,
                context_window,
            });
        }
    }
    out
}

/// Purely overlays fresh `models.dev/api.json` fields (`cost.input`, `cost.output`,
/// `cost.cache_read`, `cost.cache_write`, `release_date`, `limit.context`) onto matching catalog
/// entries while preserving all Artificial Analysis benchmark fields (`scoreByEffort`,
/// `taskCostByEffort`, `taskTokByEffort`, `thinkTokByEffort`, `speed`, `ttft`) and full floating-point
/// precision for sub-cent cache rates (e.g. `$0.003` / 1M tokens).
pub fn merge_models_dev_into_catalog(
    base: &ModelCatalogResponse,
    models_dev_json: &Value,
) -> ModelCatalogResponse {
    let mut merged = base.clone();
    let candidates = extract_models_dev_entries(models_dev_json);
    if candidates.is_empty() {
        return merged;
    }

    let mut any_matched = false;
    for entry in &mut merged.models {
        let family_slug = normalize_slug(&entry.family_id);
        let name_slug = normalize_slug(&entry.name);

        let mut best: Option<((bool, bool, u8, bool), &ModelsDevOverlay<'_>)> = None;
        for cand in &candidates {
            let quality = match_quality(entry, &family_slug, &name_slug, cand);
            if quality == 0 {
                continue;
            }
            let canonical = is_canonical_provider(&entry.provider, cand.provider_key);
            let rank = (cand.has_paid_price(), canonical, quality, cand.has_any_price());
            let replace = match best {
                None => true,
                Some((best_rank, best_cand)) => {
                    rank > best_rank
                        || (rank == best_rank
                            && (cand.provider_key, cand.model_key)
                                < (best_cand.provider_key, best_cand.model_key))
                }
            };
            if replace {
                best = Some((rank, cand));
            }
        }

        let Some((_, matched)) = best else {
            continue;
        };
        any_matched = true;

        // Overlay pricing only when the matched upstream entry has paid rates (protects against
        // $0 subscription/coding-plan mirrors overwriting canonical API token rates).
        if matched.has_paid_price()
            && let (Some(input), Some(output)) = (matched.input, matched.output)
        {
            entry.price.input = input;
            entry.price.output = output;
            if let Some(cache_read) = matched.cache_read {
                entry.price.cache_read = cache_read;
            }
            match matched.cache_write {
                CacheWriteUpdate::Absent => {}
                CacheWriteUpdate::Clear => entry.price.cache_write = None,
                CacheWriteUpdate::Set(rate) => entry.price.cache_write = Some(rate),
            }
        }

        if let Some(raw_date) = matched.release_date
            && let Some(formatted) = format_release_date(raw_date)
        {
            entry.released = formatted;
        }

        if let Some(ctx) = matched.context_window {
            entry.context_window = ctx;
            entry.context_label = format_context_label(ctx);
        }
    }

    if any_matched
        && !merged
            .sources
            .iter()
            .any(|s| s == MODELS_DEV_SOURCE_LABEL)
    {
        merged.sources.insert(0, MODELS_DEV_SOURCE_LABEL.to_owned());
    }

    merged
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn bundled_default_catalog_loads_and_matches_contract() {
        let catalog = default_model_catalog();
        assert_eq!(catalog.version, MODEL_CATALOG_SCHEMA_VERSION);
        assert_eq!(catalog.ttl_seconds, DEFAULT_MODEL_CATALOG_TTL_SECONDS);
        assert_eq!(catalog.index_version, "5.0.2");
        assert!(catalog.fetched_at > 0);
        assert_eq!(catalog.models.len(), 9);

        let ids: Vec<&str> = catalog.models.iter().map(|m| m.family_id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "claude-fable-5-2",
                "gpt-6.2-astra",
                "gemini-4-neon",
                "claude-opus-5-5",
                "claude-sonnet-5-5",
                "gpt-6.2-sol",
                "glm-5.4",
                "grok-4.7",
                "deepseek-flash",
            ]
        );

        let fable = &catalog.models[0];
        assert_eq!(fable.name, "Claude Fable 5.2");
        assert_eq!(fable.context_window, 1_000_000);
        assert_eq!(fable.context_label, "1M");
        assert_eq!(fable.price.input, 8.0);
        assert_eq!(fable.price.output, 40.0);
        assert_eq!(fable.price.cache_read, 0.2);
        assert_eq!(fable.price.cache_write, Some(10.0));
        assert_eq!(fable.score_by_effort.max, 65.0);
        assert_eq!(fable.task_cost_by_effort.max, 26.54);

        let deepseek = catalog
            .models
            .iter()
            .find(|m| m.family_id == "deepseek-flash")
            .unwrap();
        assert!((deepseek.price.cache_read - 0.003).abs() < 1e-12);
        assert_eq!(deepseek.price.cache_write, None);
        assert_eq!(deepseek.speed.fast, None);
        assert_eq!(deepseek.ttft.flex, None);

        // Verify camelCase JSON shape
        let (bytes, etag) = canonical_json_and_etag(&catalog);
        assert!(etag.starts_with('"') && etag.ends_with('"') && etag.len() == 66);
        let parsed: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(parsed["indexVersion"], "5.0.2");
        assert_eq!(parsed["ttlSeconds"], 86400);
        assert_eq!(parsed["models"][0]["familyId"], "claude-fable-5-2");
        assert_eq!(parsed["models"][0]["contextWindow"], 1_000_000);
        assert_eq!(parsed["models"][0]["contextLabel"], "1M");
        assert_eq!(parsed["models"][0]["price"]["cacheRead"], 0.2);
        assert_eq!(parsed["models"][0]["price"]["cacheWrite"], 10.0);
        assert!(parsed["models"][0]["scoreByEffort"]["high"].is_number());
        assert!(parsed["models"][0]["taskCostByEffort"]["high"].is_number());
        assert!(parsed["models"][0]["taskTokByEffort"]["high"].is_number());
        assert!(parsed["models"][0]["thinkTokByEffort"]["high"].is_string());
    }

    #[test]
    fn merge_overlays_live_pricing_limits_and_dates_preserving_aa_benchmarks() {
        let base = default_model_catalog();
        let models_dev = json!({
            "anthropic": {
                "models": {
                    "claude-fable-5-2": {
                        "id": "claude-fable-5-2",
                        "name": "Claude Fable 5.2",
                        "release_date": "2026-12-01",
                        "cost": {
                            "input": 7.5,
                            "output": 37.5,
                            "cache_read": 0.1875,
                            "cache_write": 9.375
                        },
                        "limit": {
                            "context": 2000000,
                            "output": 128000
                        }
                    }
                }
            },
            "openrouter": {
                "models": {
                    "anthropic/claude-fable-5-2": {
                        "id": "anthropic/claude-fable-5-2",
                        "name": "Claude Fable 5.2",
                        "cost": {
                            "input": 99.0,
                            "output": 199.0,
                            "cache_read": 9.0,
                            "cache_write": 99.0
                        },
                        "limit": { "context": 500000 }
                    }
                }
            },
            "deepseek": {
                "models": {
                    "deepseek-v4.1-flash": {
                        "id": "deepseek-v4.1-flash",
                        "name": "DeepSeek V4.1 Flash",
                        "release_date": "2026-11-20",
                        "cost": {
                            "input": 0.12,
                            "output": 0.48,
                            "cache_read": 0.0025,
                            "cache_write": null
                        },
                        "limit": { "context": 1280000 }
                    }
                }
            },
            "zai-coding-plan": {
                "models": {
                    "glm-5.4": {
                        "id": "glm-5.4",
                        "name": "GLM-5.4",
                        "cost": { "input": 0, "output": 0, "cache_read": 0 },
                        "limit": { "context": 1000000 }
                    }
                }
            },
            "zhipuai": {
                "models": {
                    "glm-5.4": {
                        "id": "glm-5.4",
                        "name": "GLM-5.4",
                        "release_date": "2026-12-02",
                        "cost": {
                            "input": 1.2,
                            "output": 4.0,
                            "cache_read": 0.12
                        },
                        "limit": { "context": 1000000 }
                    }
                }
            }
        });

        let merged = merge_models_dev_into_catalog(&base, &models_dev);

        // First-party Anthropic wins over OpenRouter aggregator
        let fable = merged
            .models
            .iter()
            .find(|m| m.family_id == "claude-fable-5-2")
            .unwrap();
        let base_fable = &base.models[0];
        assert!((fable.price.input - 7.5).abs() < 1e-12);
        assert!((fable.price.output - 37.5).abs() < 1e-12);
        assert!((fable.price.cache_read - 0.1875).abs() < 1e-12);
        assert_eq!(fable.price.cache_write, Some(9.375));
        assert_eq!(fable.released, "Dec 2026");
        assert_eq!(fable.context_window, 2_000_000);
        assert_eq!(fable.context_label, "2M");
        // AA benchmark fields strictly preserved
        assert_eq!(fable.score_by_effort, base_fable.score_by_effort);
        assert_eq!(fable.task_cost_by_effort, base_fable.task_cost_by_effort);
        assert_eq!(fable.task_tok_by_effort, base_fable.task_tok_by_effort);
        assert_eq!(fable.think_tok_by_effort, base_fable.think_tok_by_effort);
        assert_eq!(fable.speed, base_fable.speed);
        assert_eq!(fable.ttft, base_fable.ttft);

        // Sub-cent cache rate preserved accurately & matched by name slug `deepseek-v4.1-flash`
        let ds = merged
            .models
            .iter()
            .find(|m| m.family_id == "deepseek-flash")
            .unwrap();
        assert!((ds.price.input - 0.12).abs() < 1e-12);
        assert!((ds.price.output - 0.48).abs() < 1e-12);
        assert!((ds.price.cache_read - 0.0025).abs() < 1e-12);
        assert_eq!(ds.price.cache_write, None);
        assert_eq!(ds.released, "Nov 2026");
        assert_eq!(ds.context_window, 1_280_000);
        assert_eq!(ds.context_label, "1.28M");
        assert_eq!(ds.score_by_effort.max, 32.0);

        // Paid canonical provider (`zhipuai` -> `zai`) beats $0 coding plan mirror
        let glm = merged
            .models
            .iter()
            .find(|m| m.family_id == "glm-5.4")
            .unwrap();
        assert!((glm.price.input - 1.2).abs() < 1e-12);
        assert!((glm.price.output - 4.0).abs() < 1e-12);
        assert!((glm.price.cache_read - 0.12).abs() < 1e-12);
        assert_eq!(glm.price.cache_write, None);
        assert_eq!(glm.released, "Dec 2026");

        // Unmatched models remain untouched
        let grok = merged
            .models
            .iter()
            .find(|m| m.family_id == "grok-4.7")
            .unwrap();
        let base_grok = base
            .models
            .iter()
            .find(|m| m.family_id == "grok-4.7")
            .unwrap();
        assert_eq!(grok, base_grok);
    }

    #[test]
    fn merge_handles_malformed_or_empty_upstream_gracefully() {
        let base = default_model_catalog();
        assert_eq!(merge_models_dev_into_catalog(&base, &json!({})), base);
        assert_eq!(merge_models_dev_into_catalog(&base, &json!(null)), base);
        assert_eq!(merge_models_dev_into_catalog(&base, &json!([1, 2, 3])), base);
    }

    #[test]
    fn etag_if_none_match_handling() {
        let etag = "\"0123456789abcdef\"";
        assert!(if_none_match_matches(Some(etag), etag));
        assert!(if_none_match_matches(Some("W/\"0123456789abcdef\""), etag));
        assert!(if_none_match_matches(
            Some("\"other\", \"0123456789abcdef\""),
            etag
        ));
        assert!(if_none_match_matches(Some("*"), etag));
        assert!(!if_none_match_matches(Some("\"different\""), etag));
        assert!(!if_none_match_matches(None, etag));
    }

    #[test]
    fn context_label_and_release_date_formatters() {
        assert_eq!(format_context_label(1_000_000), "1M");
        assert_eq!(format_context_label(1_050_000), "1.05M");
        assert_eq!(format_context_label(1_048_576), "1.05M");
        assert_eq!(format_context_label(2_000_000), "2M");
        assert_eq!(format_context_label(500_000), "500k");
        assert_eq!(format_context_label(128_000), "128k");
        assert_eq!(format_release_date("2026-11-18").as_deref(), Some("Nov 2026"));
        assert_eq!(format_release_date("2026-09").as_deref(), Some("Sep 2026"));
        assert_eq!(format_release_date("Oct 2026").as_deref(), Some("Oct 2026"));
        assert_eq!(format_release_date("  "), None);
    }
}
