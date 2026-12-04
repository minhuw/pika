//! In-memory agent `memory/search` (`RFC-001` §1.2.6, retiring `memory_notes_fts`).
//!
//! Evaluates `<= 1,400` live notes across `user` and optional `project` scopes in pure Rust:
//! 3-field (`title`, `hook`, `body`) equal-weight BM25 (`k1 = 1.2`, `b = 0.75`, scope-local `idf`,
//! `note_id` ascending tie-break), `AND -> OR -> case-insensitive substring` fallback in
//! `INDEX_ORDER`, and exact `400` validation parity with `services/pika/src/memory.rs`.

use serde::{Deserialize, Serialize, Serializer};

use crate::catalog;
use crate::tokenizer::{split_search_phrases, tokenize_terms};
use crate::traits::{MetaRead, SqlVal};
use crate::util::{
    basename, format_iso_ms, is_canonical_project_key, is_legacy_local_project_key,
    local_project_key, valid_project, valid_project_key,
};
pub use crate::util::{normalize_repository, repository_label};
use crate::{CoreError, CoreResult};

pub const CATEGORIES: [&str; 4] = ["user", "feedback", "project", "reference"];
pub const TIERS: [&str; 2] = ["pinned", "archival"];
pub const PINNED: &str = "pinned";
pub const ARCHIVAL: &str = "archival";
pub const SEARCH_DEFAULT_LIMIT: usize = 20;
pub const SEARCH_MAX_LIMIT: usize = 100;
pub const USER_SCOPE_KEY: &str = "user";

fn iso<S: Serializer>(ms: &i64, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(&format_iso_ms(*ms))
}

fn iso_opt<S: Serializer>(ms: &Option<i64>, s: S) -> Result<S::Ok, S::Error> {
    match ms {
        Some(ms) => iso(ms, s),
        None => s.serialize_none(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryScope {
    pub key: String,
    pub kind: String,
    pub label: String,
}

impl MemoryScope {
    pub fn user() -> Self {
        Self {
            key: USER_SCOPE_KEY.to_owned(),
            kind: "user".to_owned(),
            label: USER_SCOPE_KEY.to_owned(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySource {
    pub session_id: String,
    pub seq: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryNote {
    pub id: String,
    pub scope: MemoryScope,
    pub category: String,
    pub tier: String,
    pub title: String,
    pub hook: String,
    pub body: String,
    pub provenance: String,
    pub sources: Vec<MemorySource>,
    pub revision: i64,
    #[serde(serialize_with = "iso")]
    pub created_at: i64,
    #[serde(serialize_with = "iso")]
    pub updated_at: i64,
    #[serde(serialize_with = "iso_opt")]
    pub deleted_at: Option<i64>,
    pub device_id: Option<String>,
    pub session_id: Option<String>,
    #[serde(serialize_with = "iso_opt")]
    pub last_used_at: Option<i64>,
}

#[derive(Debug, Default, Clone)]
pub struct MemorySearchQuery<'a> {
    pub q: &'a str,
    pub project: Option<&'a str>,
    pub repository: Option<&'a str>,
    pub project_key: Option<&'a str>,
    pub project_root: Option<&'a str>,
    pub scope: Option<&'a str>,
    pub category: Option<&'a str>,
    pub tier: Option<&'a str>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchView {
    pub scopes: Vec<MemoryScope>,
    pub notes: Vec<MemoryNote>,
    pub mode: String,
    pub total: usize,
}

pub fn project_scope(
    project: Option<&str>,
    repository: Option<&str>,
    device: &str,
) -> CoreResult<Option<MemoryScope>> {
    project_scope_with_key(None, project, repository, None, device)
}

pub fn project_scope_with_key(
    project_key: Option<&str>,
    project: Option<&str>,
    repository: Option<&str>,
    project_root: Option<&str>,
    device: &str,
) -> CoreResult<Option<MemoryScope>> {
    let project_key = project_key.map(str::trim).filter(|k| !k.is_empty());
    let project = project.filter(|p| !p.is_empty());
    let repository = repository.filter(|r| !r.is_empty());
    let project_root = project_root.map(str::trim).filter(|r| !r.is_empty());
    if project.is_some_and(|p| !valid_project(p)) {
        return Err(CoreError::BadRequest("invalid project".to_owned()));
    }
    if let Some(pk) = project_key {
        if !valid_project_key(pk) && !is_legacy_local_project_key(pk) {
            return Err(CoreError::BadRequest("invalid projectKey".to_owned()));
        }
        let label = project
            .map(str::to_owned)
            .or_else(|| pk.strip_prefix("repo:").map(repository_label))
            .or_else(|| project_root.map(|r| basename(r).to_owned()))
            .or_else(|| {
                pk.strip_prefix("local:")
                    .and_then(|rest| rest.rsplit_once('@'))
                    .map(|(p, _)| p.to_owned())
            })
            .unwrap_or_else(|| pk.to_owned());
        return Ok(Some(MemoryScope {
            key: pk.to_owned(),
            kind: "project".to_owned(),
            label,
        }));
    }
    if let Some(repository) = repository {
        let url = normalize_repository(repository).ok_or_else(|| {
            CoreError::BadRequest("repository must be an http(s) URL without user info".to_owned())
        })?;
        let label = project.map_or_else(|| repository_label(&url), str::to_owned);
        return Ok(Some(MemoryScope {
            key: format!("repo:{url}"),
            kind: "project".to_owned(),
            label,
        }));
    }
    if let Some(root) = project_root {
        let label = project
            .map(str::to_owned)
            .unwrap_or_else(|| basename(root).to_owned());
        return Ok(Some(MemoryScope {
            key: local_project_key(device, root),
            kind: "project".to_owned(),
            label,
        }));
    }
    Ok(project.map(|p| MemoryScope {
        key: format!("local:{p}@{device}"),
        kind: "project".to_owned(),
        label: p.to_owned(),
    }))
}

#[derive(Debug, Clone)]
pub struct ValidatedMemoryQuery<'a> {
    pub q: &'a str,
    pub scope: Option<&'a str>,
    pub category: Option<&'a str>,
    pub tier: Option<&'a str>,
    pub limit: usize,
    pub project: Option<MemoryScope>,
}

pub fn validate_memory_query<'a>(
    device: &str,
    query: &'a MemorySearchQuery<'a>,
) -> CoreResult<ValidatedMemoryQuery<'a>> {
    let q = query.q.trim();
    if q.is_empty() {
        return Err(CoreError::BadRequest("q is required".to_owned()));
    }
    let scope = match query.scope.filter(|s| !s.is_empty()) {
        None => None,
        Some(s @ ("user" | "project")) => Some(s),
        Some(_) => return Err(CoreError::BadRequest("scope must be user or project".to_owned())),
    };
    let category = match query.category.filter(|c| !c.is_empty()) {
        None => None,
        Some(c) if CATEGORIES.contains(&c) => Some(c),
        Some(_) => {
            return Err(CoreError::BadRequest(format!(
                "category must be one of {}",
                CATEGORIES.join(", ")
            )));
        }
    };
    let tier = match query.tier.filter(|t| !t.is_empty()) {
        None => None,
        Some(t) if TIERS.contains(&t) => Some(t),
        Some(_) => {
            return Err(CoreError::BadRequest(format!(
                "tier must be one of {}",
                TIERS.join(", ")
            )));
        }
    };
    let limit = query.limit.unwrap_or(SEARCH_DEFAULT_LIMIT);
    if !(1..=SEARCH_MAX_LIMIT).contains(&limit) {
        return Err(CoreError::BadRequest(format!(
            "limit must be 1 to {SEARCH_MAX_LIMIT}"
        )));
    }
    let project = project_scope_with_key(
        query.project_key,
        query.project,
        query.repository,
        query.project_root,
        device,
    )?;
    Ok(ValidatedMemoryQuery {
        q,
        scope,
        category,
        tier,
        limit,
        project,
    })
}

fn stored_scope(r: &dyn MetaRead, scope: MemoryScope) -> CoreResult<MemoryScope> {
    let row = r.query_opt(
        "SELECT label FROM memory_scopes WHERE key = ?1",
        &[SqlVal::Text(scope.key.clone())],
    )?;
    Ok(match row {
        Some(row) => MemoryScope {
            label: row.get_str(0)?.to_owned(),
            ..scope
        },
        None => scope,
    })
}

const NOTE_SELECT: &str = "SELECT n.id, n.category, n.title, n.hook, n.body, n.provenance, n.revision,
    n.created_at, n.updated_at, n.deleted_at, n.device_id, n.session_id, s.key, s.kind, s.label,
    n.sources, n.last_used_at, n.tier
    FROM memory_notes n JOIN memory_scopes s ON s.key = n.scope_key";

const INDEX_ORDER: &str = "ORDER BY CASE n.category WHEN 'user' THEN 0 WHEN 'feedback' THEN 1
    WHEN 'project' THEN 2 WHEN 'reference' THEN 3 ELSE 4 END, n.category, n.created_at, n.id";

pub fn load_memory_search_inputs(
    r: &dyn MetaRead,
    device: &str,
    project: Option<&str>,
    repository: Option<&str>,
) -> CoreResult<(Vec<MemoryScope>, Vec<MemoryNote>)> {
    load_memory_search_inputs_with_key(r, device, None, project, repository, None)
}

pub fn load_memory_search_inputs_with_key(
    r: &dyn MetaRead,
    device: &str,
    project_key: Option<&str>,
    project: Option<&str>,
    repository: Option<&str>,
    project_root: Option<&str>,
) -> CoreResult<(Vec<MemoryScope>, Vec<MemoryNote>)> {
    let proj = project_scope_with_key(project_key, project, repository, project_root, device)?;
    let mut scopes = Vec::with_capacity(2);
    scopes.push(stored_scope(r, MemoryScope::user())?);
    if let Some(mut p) = proj {
        let orig_label = p.label.clone();
        if is_canonical_project_key(&p.key) || is_legacy_local_project_key(&p.key) {
            let resolved = catalog::resolve_project_key_rebind(r, &p.key)?;
            p.key = resolved;
        }
        let primary_key = p.key.clone();
        let is_canonical_local = crate::util::is_canonical_local_project_key(&primary_key);
        scopes.push(stored_scope(r, p)?);
        // RFC-008 §4.1.2: preserve read compat for pre-existing `local:<name>@<device>` memory scopes.
        if is_canonical_local && !orig_label.is_empty() && !device.is_empty() {
            let legacy_key = format!("local:{orig_label}@{device}");
            let legacy_resolved = catalog::resolve_project_key_rebind(r, &legacy_key)?;
            if legacy_resolved != primary_key
                && let Some(row) = r.query_opt(
                    "SELECT label FROM memory_scopes WHERE key = ?1",
                    &[SqlVal::Text(legacy_resolved.clone())],
                )?
            {
                scopes.push(MemoryScope {
                    key: legacy_resolved,
                    kind: "project".to_owned(),
                    label: row.get_str(0)?.to_owned(),
                });
            }
        }
    }

    let sql = format!(
        "{NOTE_SELECT} WHERE n.scope_key = ?1 AND n.deleted_at IS NULL {INDEX_ORDER}"
    );
    let mut notes = Vec::new();
    for scope in &scopes {
        let rows = r.query(&sql, &[SqlVal::Text(scope.key.clone())])?;
        for row in rows {
            let sources_str = row.get_str(15)?;
            let sources: Vec<MemorySource> = serde_json::from_str(sources_str).unwrap_or_default();
            notes.push(MemoryNote {
                id: row.get_str(0)?.to_owned(),
                category: row.get_str(1)?.to_owned(),
                title: row.get_str(2)?.to_owned(),
                hook: row.get_str(3)?.to_owned(),
                body: row.get_str(4)?.to_owned(),
                provenance: row.get_str(5)?.to_owned(),
                revision: row.get_i64(6)?,
                created_at: row.get_i64(7)?,
                updated_at: row.get_i64(8)?,
                deleted_at: row.get_opt_i64(9)?,
                device_id: row.get_opt_str(10)?.map(str::to_owned),
                session_id: row.get_opt_str(11)?.map(str::to_owned),
                scope: MemoryScope {
                    key: row.get_str(12)?.to_owned(),
                    kind: row.get_str(13)?.to_owned(),
                    label: row.get_str(14)?.to_owned(),
                },
                sources,
                last_used_at: row.get_opt_i64(16)?,
                tier: row.get_str(17)?.to_owned(),
            });
        }
    }
    Ok((scopes, notes))
}

#[inline]
fn count_phrase_occurrences(doc_terms: &[Vec<u8>], phrase: &[Vec<u8>]) -> usize {
    let m = phrase.len();
    if m == 0 || doc_terms.len() < m {
        return 0;
    }
    let mut count = 0usize;
    for i in 0..=(doc_terms.len() - m) {
        if doc_terms[i..i + m] == *phrase {
            count += 1;
        }
    }
    count
}

struct TokenizedNote {
    title: Vec<Vec<u8>>,
    hook: Vec<Vec<u8>>,
    body: Vec<Vec<u8>>,
    len: usize,
}

impl TokenizedNote {
    fn from_note(n: &MemoryNote) -> Self {
        let title = tokenize_terms(&n.title);
        let hook = tokenize_terms(&n.hook);
        let body = tokenize_terms(&n.body);
        let len = title.len() + hook.len() + body.len();
        Self {
            title,
            hook,
            body,
            len,
        }
    }

    fn phrase_freq(&self, phrase: &[Vec<u8>]) -> usize {
        count_phrase_occurrences(&self.title, phrase)
            + count_phrase_occurrences(&self.hook, phrase)
            + count_phrase_occurrences(&self.body, phrase)
    }
}

pub fn search_memory_in_ram(
    scopes: Vec<MemoryScope>,
    all_notes: Vec<MemoryNote>,
    device: &str,
    query: &MemorySearchQuery<'_>,
) -> CoreResult<MemorySearchView> {
    let validated = validate_memory_query(device, query)?;
    let total = all_notes.len();
    let candidates: Vec<MemoryNote> = all_notes
        .into_iter()
        .filter(|n| n.deleted_at.is_none())
        .filter(|n| validated.scope.is_none_or(|s| n.scope.kind == s))
        .filter(|n| validated.category.is_none_or(|c| n.category == c))
        .filter(|n| validated.tier.is_none_or(|t| n.tier == t))
        .collect();

    if candidates.is_empty() {
        return Ok(MemorySearchView {
            scopes,
            notes: Vec::new(),
            mode: "lexical".to_owned(),
            total,
        });
    }

    let raw_phrases = split_search_phrases(validated.q);
    let phrases: Vec<Vec<Vec<u8>>> = raw_phrases
        .into_iter()
        .map(|(p, _)| tokenize_terms(&p))
        .collect();

    let mut lexical_indices: Vec<usize> = Vec::new();
    if !phrases.is_empty() {
        let tok_notes: Vec<TokenizedNote> =
            candidates.iter().map(TokenizedNote::from_note).collect();
        let n_docs = tok_notes.len() as f64;
        let total_tokens: usize = tok_notes.iter().map(|t| t.len).sum();
        let avgdl = if total_tokens == 0 {
            0.0
        } else {
            total_tokens as f64 / n_docs
        };

        let mut freqs: Vec<Vec<usize>> = Vec::with_capacity(tok_notes.len());
        let mut n_hit = vec![0usize; phrases.len()];
        for tn in &tok_notes {
            let mut row = Vec::with_capacity(phrases.len());
            for (pi, phrase) in phrases.iter().enumerate() {
                let f = tn.phrase_freq(phrase);
                if f > 0 {
                    n_hit[pi] += 1;
                }
                row.push(f);
            }
            freqs.push(row);
        }

        let idfs: Vec<f64> = n_hit
            .iter()
            .map(|&hit| {
                let idf = ((n_docs - hit as f64 + 0.5) / (hit as f64 + 0.5)).ln();
                if idf <= 0.0 { 1e-6 } else { idf }
            })
            .collect();

        const K1: f64 = 1.2;
        const B: f64 = 0.75;

        let score_note = |idx: usize, row: &[usize]| -> f64 {
            let dl = tok_notes[idx].len as f64;
            let len_norm = if avgdl > 0.0 {
                1.0 - B + B * (dl / avgdl)
            } else {
                1.0
            };
            let mut score = 0.0;
            for (pi, &f) in row.iter().enumerate() {
                if f > 0 {
                    let tf = f as f64;
                    score += idfs[pi] * ((tf * (K1 + 1.0)) / (tf + K1 * len_norm));
                }
            }
            -score
        };

        // Try AND first: all phrases must have freq > 0.
        let mut scored: Vec<(f64, usize)> = freqs
            .iter()
            .enumerate()
            .filter(|(_, row)| row.iter().all(|&f| f > 0))
            .map(|(idx, row)| (score_note(idx, row), idx))
            .collect();

        // If AND yields 0 hits and multiple phrases exist, try OR fallback.
        if scored.is_empty() && phrases.len() > 1 {
            scored = freqs
                .iter()
                .enumerate()
                .filter(|(_, row)| row.iter().any(|&f| f > 0))
                .map(|(idx, row)| (score_note(idx, row), idx))
                .collect();
        }

        scored.sort_by(|a, b| {
            a.0.total_cmp(&b.0)
                .then_with(|| candidates[a.1].id.cmp(&candidates[b.1].id))
        });
        lexical_indices = scored
            .into_iter()
            .take(validated.limit)
            .map(|(_, idx)| idx)
            .collect();
    }

    if !lexical_indices.is_empty() {
        let mut opt_notes: Vec<Option<MemoryNote>> = candidates.into_iter().map(Some).collect();
        let notes = lexical_indices
            .into_iter()
            .filter_map(|idx| opt_notes[idx].take())
            .collect();
        return Ok(MemorySearchView {
            scopes,
            notes,
            mode: "lexical".to_owned(),
            total,
        });
    }

    let needle = validated.q.to_lowercase();
    let notes = candidates
        .into_iter()
        .filter(|n| {
            n.title.to_lowercase().contains(&needle)
                || n.hook.to_lowercase().contains(&needle)
                || n.body.to_lowercase().contains(&needle)
        })
        .take(validated.limit)
        .collect();
    Ok(MemorySearchView {
        scopes,
        notes,
        mode: "substring".to_owned(),
        total,
    })
}

pub fn search_memory(
    r: &dyn MetaRead,
    device: &str,
    query: &MemorySearchQuery<'_>,
) -> CoreResult<MemorySearchView> {
    let _ = validate_memory_query(device, query)?;
    let (scopes, notes) = load_memory_search_inputs_with_key(
        r,
        device,
        query.project_key,
        query.project,
        query.repository,
        query.project_root,
    )?;
    search_memory_in_ram(scopes, notes, device, query)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(id: &str, scope_kind: &str, category: &str, tier: &str, title: &str, hook: &str, body: &str) -> MemoryNote {
        MemoryNote {
            id: id.to_owned(),
            scope: MemoryScope {
                key: if scope_kind == "user" { "user".into() } else { "local:p@d".into() },
                kind: scope_kind.to_owned(),
                label: if scope_kind == "user" { "user".into() } else { "p".into() },
            },
            category: category.to_owned(),
            tier: tier.to_owned(),
            title: title.to_owned(),
            hook: hook.to_owned(),
            body: body.to_owned(),
            provenance: "agent".to_owned(),
            sources: Vec::new(),
            revision: 1,
            created_at: 100,
            updated_at: 100,
            deleted_at: None,
            device_id: Some("d".into()),
            session_id: None,
            last_used_at: None,
        }
    }

    #[test]
    fn memory_search_validation_and_modes() {
        let scopes = vec![MemoryScope::user()];
        let notes = vec![
            note("n1", "user", "feedback", "pinned", "Auth OAuth", "oauth login", "PKCE flow"),
            note("n2", "user", "reference", "archival", "缓存策略", "本地缓存", "SQLite 缓存"),
            note("n3", "project", "project", "pinned", "Flags", "flag qx_marker", "details"),
        ];

        for bad in [
            MemorySearchQuery { q: "  ", ..Default::default() },
            MemorySearchQuery { q: "a", scope: Some("global"), ..Default::default() },
            MemorySearchQuery { q: "a", category: Some("bogus"), ..Default::default() },
            MemorySearchQuery { q: "a", tier: Some("bogus"), ..Default::default() },
            MemorySearchQuery { q: "a", limit: Some(0), ..Default::default() },
            MemorySearchQuery { q: "a", limit: Some(101), ..Default::default() },
            MemorySearchQuery { q: "a", repository: Some("ftp://bad"), ..Default::default() },
        ] {
            assert_eq!(
                search_memory_in_ram(scopes.clone(), notes.clone(), "d", &bad)
                    .unwrap_err()
                    .http_status(),
                400
            );
        }

        // AND match
        let res = search_memory_in_ram(
            scopes.clone(),
            notes.clone(),
            "d",
            &MemorySearchQuery { q: "oauth pkce", ..Default::default() },
        )
        .unwrap();
        assert_eq!(res.mode, "lexical");
        assert_eq!(res.total, 3);
        assert_eq!(res.notes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(), ["n1"]);

        // OR fallback
        let res = search_memory_in_ram(
            scopes.clone(),
            notes.clone(),
            "d",
            &MemorySearchQuery { q: "pkce qx_marker", ..Default::default() },
        )
        .unwrap();
        assert_eq!(res.mode, "lexical");
        assert_eq!(res.notes.len(), 2);

        // CJK lexical
        let res = search_memory_in_ram(
            scopes.clone(),
            notes.clone(),
            "d",
            &MemorySearchQuery { q: "缓存策略", ..Default::default() },
        )
        .unwrap();
        assert_eq!(res.mode, "lexical");
        assert_eq!(res.notes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(), ["n2"]);

        // Substring fallback
        let res = search_memory_in_ram(
            scopes,
            notes,
            "d",
            &MemorySearchQuery { q: "x_m", ..Default::default() },
        )
        .unwrap();
        assert_eq!(res.mode, "substring");
        assert_eq!(res.notes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(), ["n3"]);
    }
}
