//! 5-stage `ObjectSearchIndex` search pipeline (`begin_search`, `collect`, `resolve_groups`,
//! `project`, `finalize_search`, and `run_search`), layout-invariant BM25, `group=session` +
//! visibility-stopped `exclude`, and all-caller `.pdc` sibling-scope query-time scrubbing.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::future::{Future, poll_fn};
use std::ops::Range;
use std::pin::Pin;
use std::sync::Arc;
use std::task::Poll;

use roaring::RoaringBitmap;
use serde::{Deserialize, Serialize};

use crate::catalog::{self, SETTING_CATALOG_REV, chunk_params, placeholders};
use crate::fold::{MARK_END, MARK_START, TITLE_CHARS};
use crate::redact::{self, PikaScope};
use crate::search_seam::{DocKey, SearchKind};
use crate::tokenizer::{ParsedQuery, QueryToken, Token, parsed_query_matches_tokens, tokenize};
use crate::traits::{Clock, MetaRead, MetaReadExt, Objects, SqlVal, ZstdCodec, assert_bind_limit};
use crate::util::{base64_decode, base64url_encode, escape_html, format_iso_ms};
use crate::{CoreError, CoreResult, EngineConfig, index_triplet_keys, sql_params};

use super::ValidatedPdcReader;
use super::codec::{
    DocMeta, MAX_PHRASE_PREFIX_TERMS, MAX_PREFIX_DICT_RANGE_BYTES, MAX_PREFIX_POSTINGS_RANGE_BYTES,
    MAX_PREFIX_TERMS, PdcDoc, PixReader, PostingBlock, SkipEntry, TermMeta, decode_all_postings,
    decode_ppos_block, decode_posting_block, decode_skip_table, is_doc_dead,
};
use super::ops::IndexSegmentInfo;

const PDC_FETCH_CONCURRENCY: usize = 6;
const PDC_COALESCE_MAX_FRAMES: u32 = 4;

pub const SEARCH_LIMIT: usize = 50;
pub const MAX_SEARCH_LIMIT: usize = 200;
pub const MAX_RELEVANCE_LIMIT: usize = 100;
pub const RELEVANCE_WINDOW: usize = 20_000;
pub const GROUP_LIMIT: usize = 20;
pub const GROUP_HITS: usize = 3;
pub const SNIPPET_TOKENS: usize = 24;
pub const RECENCY_SECS: f64 = 30.0 * 86_400.0;
pub const MAX_TREE_DEPTH: usize = 32;
const SEARCH_HOT_SQL_PAGE_LIMIT: usize = 16;
/// Hard serialized JSON-escaped text ceiling across `hot_docs` + `hot_siblings` + stale
/// `skipped_for_cursor` inside `begin_search` (`RFC-009` §6.1 `4A.2`).
pub const MAX_SEARCH_PLAN_HOT_JSON_BYTES: usize = 2 * 1024 * 1024;

const CURSOR_PREFIX: &str = "cur:";
const HIDDEN_FILTER_SQL: &str = " AND s.id NOT IN (
    WITH RECURSIVE _hs(id) AS (
        SELECT id FROM hidden_sessions
        UNION
        SELECT s2.id FROM session_links l JOIN sessions s2 ON s2.sid = l.sid
        WHERE l.agent_type IN ('memory-dream', 'foreman-arena')
           OR (l.data IS NOT NULL AND json_valid(l.data) AND json_extract(l.data, '$.foremanArena') = 1)
        UNION
        SELECT c2.id FROM sessions c2 JOIN _hs h ON c2.parent_session_id = h.id
    ) SELECT id FROM _hs
)";

#[inline]
fn non_empty(s: Option<&str>) -> Option<&str> {
    s.filter(|s| !s.is_empty())
}

#[inline]
pub fn is_search_busy(err: &CoreError) -> bool {
    matches!(err, CoreError::BusySearch(_))
}

/// Maps missing (`.pix`/`.ppos`/`.pdc` `NotFound`) or corrupt (codec `BadRequest`) index object
/// errors encountered after `parse_search_request` / `begin_search` into `ServiceUnavailable` (`503`).
#[inline]
fn map_index_object_err(err: CoreError) -> CoreError {
    match err {
        CoreError::NotFound(msg) => {
            CoreError::ServiceUnavailable(format!("search index object missing: {msg}"))
        }
        CoreError::BadRequest(msg) => {
            CoreError::ServiceUnavailable(format!("search index object corrupt: {msg}"))
        }
        other => other,
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum SortOrder {
    #[default]
    Newest,
    Relevance,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum GroupMode {
    #[default]
    Entry,
    Session,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReadScope {
    #[default]
    Owner,
    Public,
    Agent,
}

#[derive(Clone, Debug, Default)]
pub struct SearchRequestParams<'a> {
    pub q: Option<&'a str>,
    pub prefix: Option<&'a str>,
    pub sort: Option<&'a str>,
    pub group: Option<&'a str>,
    pub exclude: Option<&'a str>,
    pub device: Option<&'a str>,
    pub project: Option<&'a str>,
    pub project_key: Option<&'a str>,
    pub limit: Option<i64>,
    pub cursor: Option<&'a str>,
    pub scope: ReadScope,
    pub exclude_hidden: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRequest {
    pub q: Option<String>,
    pub prefix: bool,
    pub sort: SortOrder,
    pub group: GroupMode,
    pub exclude: Option<String>,
    pub device: Option<String>,
    pub project: Option<String>,
    pub project_key: Option<String>,
    pub limit: usize,
    pub cursor: Option<DocKey>,
    pub scope: ReadScope,
    pub exclude_hidden: bool,
}

pub fn encode_cursor(key: DocKey) -> String {
    format!("{CURSOR_PREFIX}{}", base64url_encode(&key.to_be_bytes()))
}

pub fn decode_cursor(raw: &str) -> CoreResult<DocKey> {
    let payload = raw
        .strip_prefix(CURSOR_PREFIX)
        .ok_or_else(|| CoreError::BadRequest("invalid cursor".into()))?;
    let bytes = base64_decode(payload)
        .filter(|b| b.len() == DocKey::BYTE_LEN)
        .ok_or_else(|| CoreError::BadRequest("invalid cursor".into()))?;
    let arr: [u8; DocKey::BYTE_LEN] = bytes.try_into().unwrap();
    Ok(DocKey::from_be_bytes(&arr))
}

pub fn parse_search_request(params: &SearchRequestParams<'_>) -> CoreResult<SearchRequest> {
    let sort = match non_empty(params.sort) {
        None | Some("newest") => SortOrder::Newest,
        Some("relevance") => SortOrder::Relevance,
        Some(_) => return Err(CoreError::BadRequest("sort must be newest or relevance".into())),
    };
    let group = match non_empty(params.group) {
        None | Some("entry") => GroupMode::Entry,
        Some("session") => GroupMode::Session,
        Some(_) => return Err(CoreError::BadRequest("group must be entry or session".into())),
    };
    let exclude = non_empty(params.exclude).map(str::to_owned);
    if exclude.is_some() && group != GroupMode::Session {
        return Err(CoreError::BadRequest("exclude needs group=session".into()));
    }
    let prefix = match params.prefix {
        None => false,
        Some("false") | Some("0") => false,
        Some("true") | Some("1") => true,
        Some(_) => return Err(CoreError::BadRequest("prefix must be true or false".into())),
    };
    let cursor = non_empty(params.cursor).map(decode_cursor).transpose()?;
    if cursor.is_some() {
        if sort == SortOrder::Relevance {
            return Err(CoreError::BadRequest("sort=relevance returns one page".into()));
        }
        if group == GroupMode::Session {
            return Err(CoreError::BadRequest("group=session returns one page".into()));
        }
    }

    let (default_lim, max_lim) = match (group, sort) {
        (GroupMode::Session, _) => (GROUP_LIMIT, MAX_RELEVANCE_LIMIT),
        (GroupMode::Entry, SortOrder::Relevance) => (SEARCH_LIMIT, MAX_RELEVANCE_LIMIT),
        (GroupMode::Entry, SortOrder::Newest) => (SEARCH_LIMIT, MAX_SEARCH_LIMIT),
    };
    let limit = params
        .limit
        .unwrap_or(default_lim as i64)
        .clamp(1, max_lim as i64) as usize;

    Ok(SearchRequest {
        q: params.q.map(str::to_owned),
        prefix,
        sort,
        group,
        exclude,
        device: non_empty(params.device).map(str::to_owned),
        project: non_empty(params.project).map(str::to_owned),
        project_key: non_empty(params.project_key).map(str::to_owned),
        limit,
        cursor,
        scope: params.scope,
        exclude_hidden: params.exclude_hidden,
    })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub session_id: String,
    pub session_title: String,
    pub seq: i64,
    pub entry_id: Option<String>,
    pub kind: String,
    pub snippet: String,
    pub at: Option<String>,
    #[serde(skip)]
    pub key: DocKey,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMatches {
    pub session_id: String,
    pub session_title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_at: Option<String>,
    pub matches: i64,
    pub hits: Vec<Hit>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum SearchResults {
    Entries(SearchPage<Hit>),
    Sessions(SearchPage<SessionMatches>),
}

// ============================================================================
// Pipeline Data Structures
// ============================================================================

mod serde_kv_map {
    use std::collections::HashMap;
    use std::hash::Hash;

    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<K: Serialize, V: Serialize, S: Serializer>(
        map: &HashMap<K, V>,
        s: S,
    ) -> Result<S::Ok, S::Error> {
        let pairs: Vec<(&K, &V)> = map.iter().collect();
        pairs.serialize(s)
    }

    pub fn deserialize<'de, K: Deserialize<'de> + Eq + Hash, V: Deserialize<'de>, D: Deserializer<'de>>(
        d: D,
    ) -> Result<HashMap<K, V>, D::Error> {
        let pairs: Vec<(K, V)> = Vec::deserialize(d)?;
        Ok(pairs.into_iter().collect())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotDocEntry {
    pub key: DocKey,
    pub kind: SearchKind,
    pub entry_id: Option<String>,
    pub rules_ver: u32,
    pub text: String,
}

/// Allowed session-ID filter carried inside [`SearchPlan`].
/// Unfiltered Owner searches use [`AllowedSids::All`] to avoid full `sessions` table scans and
/// bitmap serialization across DO RPC boundaries.
#[derive(Clone, Debug, PartialEq)]
pub enum AllowedSids {
    All,
    Bitmap(RoaringBitmap),
}

impl Default for AllowedSids {
    fn default() -> Self {
        Self::Bitmap(RoaringBitmap::new())
    }
}

impl AllowedSids {
    #[inline]
    pub fn is_empty(&self) -> bool {
        matches!(self, Self::Bitmap(bm) if bm.is_empty())
    }

    #[inline]
    pub fn contains(&self, sid: u32) -> bool {
        match self {
            Self::All => true,
            Self::Bitmap(bm) => bm.contains(sid),
        }
    }

    #[inline]
    pub fn is_disjoint_with(&self, seg_bm: &RoaringBitmap) -> bool {
        match self {
            Self::All => seg_bm.is_empty(),
            Self::Bitmap(bm) => seg_bm.is_disjoint(bm),
        }
    }

    #[inline]
    pub fn is_superset_of(&self, seg_bm: &RoaringBitmap) -> bool {
        match self {
            Self::All => true,
            Self::Bitmap(bm) => seg_bm.is_subset(bm),
        }
    }
}

impl Serialize for AllowedSids {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::All => serializer.serialize_str("*"),
            Self::Bitmap(bm) => crate::util::serde_b64::roaring_bitmap::serialize(bm, serializer),
        }
    }
}

impl<'de> Deserialize<'de> for AllowedSids {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        if s == "*" {
            return Ok(Self::All);
        }
        let bytes = base64_decode(&s)
            .ok_or_else(|| serde::de::Error::custom("invalid base64 roaring bitmap"))?;
        let bm = RoaringBitmap::deserialize_from(&bytes[..])
            .map_err(|e| serde::de::Error::custom(format!("invalid roaring bitmap: {e}")))?;
        Ok(Self::Bitmap(bm))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPlan {
    pub uid: String,
    pub req: SearchRequest,
    pub now_ms: i64,
    pub catalog_rev: u64,
    pub allowed_sids: AllowedSids,
    #[serde(default, with = "serde_kv_map")]
    pub dead_upto: HashMap<u32, u32>,
    pub dead_docs: BTreeSet<(u32, u32, u16)>,
    pub active_segments: Vec<IndexSegmentInfo>,
    pub hot_docs: Vec<HotDocEntry>,
    /// Sibling `search_hot` parts for `(sid, seq)` entries in `hot_docs` with
    /// `rules_ver < redact::RULES_VERSION` whose other parts had `key >= cursor_key`.
    #[serde(default, with = "serde_kv_map")]
    pub hot_siblings: HashMap<(u32, u32), Vec<HotDocEntry>>,
    pub total_corpus_docs: u64,
    pub total_corpus_tokens: u64,
    pub has_stale_rules_ver: bool,
    pub max_pdc_fetches: usize,
}

#[derive(Clone, Debug)]
pub enum CandidateSource {
    Hot,
    Split {
        seg_id: String,
        local_ord: u32,
        pdc_block: u32,
        pdc_slot: u16,
    },
}

fn source_recency_cmp(a: &CandidateSource, b: &CandidateSource) -> std::cmp::Ordering {
    match (a, b) {
        (CandidateSource::Hot, CandidateSource::Hot) => std::cmp::Ordering::Equal,
        (CandidateSource::Hot, CandidateSource::Split { .. }) => std::cmp::Ordering::Less,
        (CandidateSource::Split { .. }, CandidateSource::Hot) => std::cmp::Ordering::Greater,
        (
            CandidateSource::Split { seg_id: a_id, .. },
            CandidateSource::Split { seg_id: b_id, .. },
        ) => b_id.cmp(a_id),
    }
}

#[derive(Clone, Debug)]
pub struct Candidate {
    pub key: DocKey,
    pub kind: Option<SearchKind>,
    pub entry_id: Option<String>,
    pub rules_ver: u32,
    pub dl: u32,
    pub rank: f64,
    pub source: CandidateSource,
    pub inline_text: Option<String>,
}

#[derive(Clone, Debug)]
pub struct CandidateWindow {
    pub candidates: Vec<Candidate>,
    pub exhausted_early: bool,
    pub last_checked_key: Option<DocKey>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    pub sid: u32,
    pub id: String,
    pub title: String,
    pub project: Option<String>,
    pub last_at: i64,
    pub entry_count: i64,
}

/// Compact candidate descriptor sent from `EdgeWorker` to `PikaDO` for Stage-3 group/session
/// resolution (zero hot-doc text or split handles over the wire).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateKeyRank {
    pub idx: usize,
    pub key: DocKey,
    pub rank: f64,
}

/// Stage-3 sans-I/O input for [`resolve_groups_compact`] (runs inside `PikaDO` with zero R2 I/O).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveGroupsInput {
    pub req: SearchRequest,
    pub now_ms: i64,
    pub catalog_rev: u64,
    pub has_stale_rules_ver: bool,
    pub candidates: Vec<CandidateKeyRank>,
    pub exhausted_early: bool,
    pub last_checked_key: Option<DocKey>,
}

impl ResolveGroupsInput {
    pub fn from_plan_window(plan: &SearchPlan, window: &CandidateWindow) -> Self {
        Self {
            req: plan.req.clone(),
            now_ms: plan.now_ms,
            catalog_rev: plan.catalog_rev,
            has_stale_rules_ver: plan.has_stale_rules_ver,
            candidates: window
                .candidates
                .iter()
                .enumerate()
                .map(|(idx, c)| CandidateKeyRank {
                    idx,
                    key: c.key,
                    rank: c.rank,
                })
                .collect(),
            exhausted_early: window.exhausted_early,
            last_checked_key: window.last_checked_key,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactResolvedGroup {
    pub root_sid: u32,
    pub newest: DocKey,
    pub best_rank: f64,
    pub member_indices: Vec<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CompactProjectionPlan {
    Entries {
        limit: usize,
        candidate_indices: Vec<usize>,
        exhausted_early: bool,
        last_checked_key: Option<DocKey>,
    },
    Sessions {
        limit: usize,
        groups: Vec<CompactResolvedGroup>,
    },
}

/// Stage-3 sans-I/O output returned by [`resolve_groups_compact`].
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveGroupsOutput {
    #[serde(default, with = "serde_kv_map")]
    pub session_meta: HashMap<u32, SessionMeta>,
    pub picks: CompactProjectionPlan,
}

impl ResolveGroupsOutput {
    pub fn materialize(self, window: &CandidateWindow) -> CoreResult<(GroupResolution, ProjectionPlan)> {
        let get_cand = |idx: usize| -> CoreResult<Candidate> {
            window.candidates.get(idx).cloned().ok_or_else(|| {
                CoreError::BadRequest(format!("resolve_groups candidate index {idx} out of bounds"))
            })
        };
        match self.picks {
            CompactProjectionPlan::Entries {
                limit,
                candidate_indices,
                exhausted_early,
                last_checked_key,
            } => {
                let mut candidates = Vec::with_capacity(candidate_indices.len());
                for idx in candidate_indices {
                    candidates.push(get_cand(idx)?);
                }
                Ok((
                    GroupResolution {
                        groups: Vec::new(),
                        session_meta: self.session_meta,
                    },
                    ProjectionPlan::Entries {
                        limit,
                        candidates,
                        exhausted_early,
                        last_checked_key,
                    },
                ))
            }
            CompactProjectionPlan::Sessions { limit, groups } => {
                let mut resolved_groups = Vec::with_capacity(groups.len());
                for g in groups {
                    let mut members = Vec::with_capacity(g.member_indices.len());
                    for idx in g.member_indices {
                        members.push(get_cand(idx)?);
                    }
                    resolved_groups.push(ResolvedGroup {
                        root_sid: g.root_sid,
                        newest: g.newest,
                        best_rank: g.best_rank,
                        members,
                    });
                }
                Ok((
                    GroupResolution {
                        groups: resolved_groups.clone(),
                        session_meta: self.session_meta,
                    },
                    ProjectionPlan::Sessions {
                        limit,
                        groups: resolved_groups,
                    },
                ))
            }
        }
    }
}

/// Async metadata catalog seam for [`run_search_with_catalog`].
/// Implemented natively over `&M` (`Meta`) and on Cloudflare `EdgeWorker` via DO RPCs so both
/// runtimes execute the exact same `RFC-003` `ObjectSearchIndex` pipeline.
pub trait SearchCatalog: crate::traits::MaybeSend + crate::traits::MaybeSync {
    fn begin_search(
        &self,
        req: &SearchRequest,
        q: &ParsedQuery,
    ) -> impl std::future::Future<Output = CoreResult<SearchPlan>> + crate::traits::MaybeSend;

    fn resolve_groups(
        &self,
        input: &ResolveGroupsInput,
    ) -> impl std::future::Future<Output = CoreResult<ResolveGroupsOutput>> + crate::traits::MaybeSend;

    fn load_session_metas(
        &self,
        sids: &BTreeSet<u32>,
    ) -> impl std::future::Future<Output = CoreResult<HashMap<u32, SessionMeta>>>
    + crate::traits::MaybeSend;

    fn current_catalog_rev(
        &self,
    ) -> impl std::future::Future<Output = CoreResult<u64>> + crate::traits::MaybeSend;
}

#[derive(Clone, Debug)]
pub struct ResolvedGroup {
    pub root_sid: u32,
    pub newest: DocKey,
    pub best_rank: f64,
    pub members: Vec<Candidate>,
}

#[derive(Clone, Debug)]
pub struct GroupResolution {
    pub groups: Vec<ResolvedGroup>,
    pub session_meta: HashMap<u32, SessionMeta>,
}

#[derive(Clone, Debug)]
pub enum ProjectionPlan {
    Entries {
        limit: usize,
        candidates: Vec<Candidate>,
        exhausted_early: bool,
        last_checked_key: Option<DocKey>,
    },
    Sessions {
        limit: usize,
        groups: Vec<ResolvedGroup>,
    },
}

#[derive(Clone, Debug)]
pub struct ProjectedEntry {
    pub key: DocKey,
    pub sid: u32,
    pub kind: SearchKind,
    pub entry_id: Option<String>,
    pub marked_snippet: String,
}

#[derive(Clone, Debug)]
pub struct ProjectedGroup {
    pub root_sid: u32,
    pub matches: i64,
    pub hits: Vec<ProjectedEntry>,
}

#[derive(Clone, Debug)]
pub enum ProjectedHits {
    Entries {
        hits: Vec<ProjectedEntry>,
        has_more: bool,
        need_backfill_cursor: Option<DocKey>,
    },
    Sessions {
        groups: Vec<ProjectedGroup>,
    },
}

pub trait SearchIndex: crate::traits::MaybeSend + crate::traits::MaybeSync {
    fn collect(
        &self,
        plan: &SearchPlan,
        q: &ParsedQuery,
    ) -> impl std::future::Future<Output = CoreResult<CandidateWindow>> + crate::traits::MaybeSend;
    fn project(
        &self,
        plan: &SearchPlan,
        q: &ParsedQuery,
        picks: &ProjectionPlan,
    ) -> impl std::future::Future<Output = CoreResult<ProjectedHits>> + crate::traits::MaybeSend;
}

// ============================================================================
// Stage 1: begin_search (Sync MetaRead)
// ============================================================================

pub fn begin_search(
    r: &dyn MetaRead,
    cfg: &EngineConfig,
    clock: &dyn Clock,
    uid: &str,
    req: &SearchRequest,
    q: Option<&ParsedQuery>,
) -> CoreResult<SearchPlan> {
    let start_ms = clock.now_ms();
    let catalog_rev = catalog::get_u64_setting(r, SETTING_CATALOG_REV)?.unwrap_or(0);

    let published = if req.scope == ReadScope::Public {
        Some(catalog::get_published_projects(r)?)
    } else {
        None
    };

    let short_circuit_empty = q.is_none_or(ParsedQuery::has_unsatisfiable)
        || published.as_ref().is_some_and(BTreeSet::is_empty);

    let unfiltered_owner = !short_circuit_empty
        && req.scope == ReadScope::Owner
        && !req.exclude_hidden
        && req.device.is_none()
        && req.project.is_none()
        && req.project_key.is_none();

    let allowed_sids = if short_circuit_empty {
        AllowedSids::default()
    } else if unfiltered_owner {
        // Skip scanning the full `sessions` table & serializing a huge RoaringBitmap for
        // unfiltered Owner searches; a single O(1) existence check preserves empty-DB semantics.
        if r.exists("SELECT 1 FROM sessions LIMIT 1", &[])? {
            AllowedSids::All
        } else {
            AllowedSids::default()
        }
    } else {
        let mut bm = RoaringBitmap::new();
        let mut sql =
            String::from("SELECT s.sid, s.project, s.project_key FROM sessions s WHERE 1=1");
        let mut params: Vec<SqlVal> = Vec::new();
        for (col, val) in [
            ("node_id", &req.device),
            ("project", &req.project),
            ("project_key", &req.project_key),
        ] {
            if let Some(v) = val {
                params.push(SqlVal::Text(v.clone()));
                sql.push_str(&format!(" AND s.{col} = ?{}", params.len()));
            }
        }
        if req.exclude_hidden || req.scope == ReadScope::Public {
            sql.push_str(HIDDEN_FILTER_SQL);
        }
        assert_bind_limit(&params)?;
        for row in r.query(&sql, &params)? {
            let sid = row.get_u32(0)?;
            let project_key = row.get_opt_str(2)?;
            if let Some(pub_set) = &published
                && !catalog::is_session_published(pub_set, project_key)
            {
                continue;
            }
            bm.insert(sid);
        }
        AllowedSids::Bitmap(bm)
    };

    if allowed_sids.is_empty() {
        return Ok(SearchPlan {
            uid: uid.to_owned(),
            req: req.clone(),
            now_ms: start_ms,
            catalog_rev,
            allowed_sids,
            dead_upto: HashMap::new(),
            dead_docs: BTreeSet::new(),
            active_segments: Vec::new(),
            hot_docs: Vec::new(),
            hot_siblings: HashMap::new(),
            total_corpus_docs: 0,
            total_corpus_tokens: 0,
            has_stale_rules_ver: false,
            max_pdc_fetches: cfg.max_pdc_fetches,
        });
    }

    let dead_upto: HashMap<u32, u32> = catalog::list_dead_upto(r)?
        .into_iter()
        .map(|d| (d.sid, d.upto_seq))
        .collect();
    let dead_docs: BTreeSet<(u32, u32, u16)> = catalog::list_dead_doc(r)?
        .into_iter()
        .map(|d| (d.sid, d.seq, d.part))
        .collect();

    let all_segs = catalog::list_index_segments(r)?;
    let mut total_seg_docs = 0u64;
    let mut total_seg_tokens = 0u64;
    let mut active_segments = Vec::new();
    let mut has_stale_rules_ver = false;

    for row in &all_segs {
        let seg = IndexSegmentInfo::from_row(row)?;
        total_seg_docs = total_seg_docs.saturating_add(u64::from(seg.docs));
        total_seg_tokens = total_seg_tokens.saturating_add(seg.tokens);
        if allowed_sids.is_disjoint_with(&seg.sid_bitmap) {
            continue;
        }
        if req.group == GroupMode::Entry
            && req.sort == SortOrder::Newest
            && let Some(cursor_key) = req.cursor
        {
            // For stale `rules_ver < RULES_VERSION`, skip ONLY on strict `>` over
            // `(at_ms, sid, seq)` so sibling parts of the cursor entry split across segments
            // remain available for cross-source sibling redaction (`RFC-009` §6.1 `4A.2`).
            let skip = if seg.rules_ver < redact::RULES_VERSION {
                (seg.min_key.at_ms, seg.min_key.sid, seg.min_key.seq)
                    > (cursor_key.at_ms, cursor_key.sid, cursor_key.seq)
            } else {
                seg.min_key >= cursor_key
            };
            if skip {
                continue;
            }
        }
        if seg.rules_ver < redact::RULES_VERSION {
            has_stale_rules_ver = true;
        }
        active_segments.push(seg);
    }

    // Scan search_hot within hot_scan_budget_bytes, hot_scan_budget_ms, and the 2 MiB JSON-escaped
    // text cap using `<= 16`-row SQL pages (`RFC-009` §6.1 `4A.2`).
    // Avoid synchronous tokenization inside `begin_search` (which runs on `PikaDO`): Stage 2
    // (`collect`) already tokenizes every `plan.hot_docs` row and adds exact hot token counts.
    let need_ranking_stats = req.sort == SortOrder::Relevance;
    let mut hot_docs = Vec::new();
    let mut skipped_for_cursor: Vec<HotDocEntry> = Vec::new();
    let mut seen_hot_keys: BTreeSet<[u8; 18]> = BTreeSet::new();
    let mut hot_corpus_docs = 0u64;
    let mut hot_excluded_tokens_est = 0u64;
    let mut scanned_bytes = 0usize;
    let mut hot_json_bytes = 0usize;
    let mut before_hot_seq: Option<i64> = None;

    loop {
        let page = catalog::list_search_hot_desc(r, before_hot_seq, SEARCH_HOT_SQL_PAGE_LIMIT)?;
        if page.is_empty() {
            break;
        }
        let fetched = page.len();
        for row in page {
            before_hot_seq = Some(row.hot_seq);
            scanned_bytes = scanned_bytes.saturating_add(row.text.len() + 96);
            let elapsed_ms = u64::try_from(clock.now_ms().saturating_sub(start_ms).max(0))
                .unwrap_or(u64::MAX);
            if scanned_bytes > cfg.hot_scan_budget_bytes || elapsed_ms > cfg.hot_scan_budget_ms {
                return Err(CoreError::BusySearch(
                    "hot scan budget exceeded, flush scheduled".into(),
                ));
            }

            if is_doc_dead(row.sid, row.seq, row.part, &dead_upto, &dead_docs) {
                continue;
            }
            let key = DocKey {
                at_ms: row.at_ms,
                sid: row.sid,
                seq: row.seq,
                part: row.part,
            };
            // Keep latest `hot_seq` for any duplicate `DocKey` (matching `flush_search_hot`).
            if !seen_hot_keys.insert(key.to_be_bytes()) {
                continue;
            }
            hot_corpus_docs = hot_corpus_docs.saturating_add(1);

            if !allowed_sids.contains(row.sid) {
                if need_ranking_stats && !row.text.is_empty() {
                    hot_excluded_tokens_est =
                        hot_excluded_tokens_est.saturating_add((row.text.len() as u64 / 5).max(1));
                }
                continue;
            }
            let kind = SearchKind::from_u8(row.kind)
                .map_err(|e| CoreError::BadRequest(format!("invalid search_hot kind: {e}")))?;
            let entry = HotDocEntry {
                key,
                kind,
                entry_id: row.entry_id,
                rules_ver: row.rules_ver,
                text: row.text,
            };
            let entry_json_bytes = || -> usize {
                edge_store::redact::json::escaped_json_len(&entry.text)
                    .saturating_add(
                        entry
                            .entry_id
                            .as_deref()
                            .map_or(0, edge_store::redact::json::escaped_json_len),
                    )
                    .saturating_add(128)
            };
            if req.group == GroupMode::Entry
                && req.sort == SortOrder::Newest
                && let Some(cursor_key) = req.cursor
                && key >= cursor_key
            {
                // Buffer cursor-skipped rows ONLY when `rules_ver < RULES_VERSION` so current-version
                // rows never bloat `skipped_for_cursor` inside `PikaDO`'s 16 MiB pool.
                if entry.rules_ver < redact::RULES_VERSION {
                    let next_json = hot_json_bytes.saturating_add(entry_json_bytes());
                    if next_json > MAX_SEARCH_PLAN_HOT_JSON_BYTES {
                        return Err(CoreError::BusySearch(
                            "hot scan JSON budget exceeded, flush scheduled".into(),
                        ));
                    }
                    hot_json_bytes = next_json;
                    skipped_for_cursor.push(entry);
                }
                continue;
            }
            let next_json = hot_json_bytes.saturating_add(entry_json_bytes());
            if next_json > MAX_SEARCH_PLAN_HOT_JSON_BYTES {
                return Err(CoreError::BusySearch(
                    "hot scan JSON budget exceeded, flush scheduled".into(),
                ));
            }
            hot_json_bytes = next_json;
            if entry.rules_ver < redact::RULES_VERSION {
                has_stale_rules_ver = true;
            }
            hot_docs.push(entry);
        }
        if fetched < SEARCH_HOT_SQL_PAGE_LIMIT {
            break;
        }
    }

    // Preserve all sibling parts of any stale-rules_ver hot `(sid, seq)` matching either
    // surviving `hot_docs` OR the cursor entry `(at_ms, sid, seq)` so cross-source Split↔Hot
    // sibling-scope scrubbing never loses earlier/later parts (`RFC-009` §6.1 `4A.2`).
    let mut hot_siblings: HashMap<(u32, u32), Vec<HotDocEntry>> = HashMap::new();
    if !skipped_for_cursor.is_empty() {
        let stale_sid_seqs: BTreeSet<(u32, u32)> = hot_docs
            .iter()
            .filter(|h| h.rules_ver < redact::RULES_VERSION)
            .map(|h| (h.key.sid, h.key.seq))
            .collect();
        let cursor_triple = req.cursor.map(|c| (c.at_ms, c.sid, c.seq));
        for h in skipped_for_cursor {
            let matches_hot = stale_sid_seqs.contains(&(h.key.sid, h.key.seq));
            let matches_cursor =
                cursor_triple == Some((h.key.at_ms, h.key.sid, h.key.seq));
            if matches_hot || matches_cursor {
                has_stale_rules_ver = true;
                hot_siblings
                    .entry((h.key.sid, h.key.seq))
                    .or_default()
                    .push(h);
            }
        }
    }

    // Sort hot_docs strictly descending by DocKey (hot_seq reflects ingest order, not DocKey).
    hot_docs.sort_by_key(|a| std::cmp::Reverse(a.key.to_be_bytes()));

    let (total_corpus_docs, total_corpus_tokens) = if need_ranking_stats {
        (
            total_seg_docs.saturating_add(hot_corpus_docs),
            total_seg_tokens.saturating_add(hot_excluded_tokens_est),
        )
    } else {
        (0, 0)
    };

    Ok(SearchPlan {
        uid: uid.to_owned(),
        req: req.clone(),
        now_ms: start_ms,
        catalog_rev,
        allowed_sids,
        dead_upto,
        dead_docs,
        active_segments,
        hot_docs,
        hot_siblings,
        total_corpus_docs,
        total_corpus_tokens,
        has_stale_rules_ver,
        max_pdc_fetches: cfg.max_pdc_fetches,
    })
}

// ============================================================================
// Stage 2 & Stage 4: ObjectSearchIndex (collect & project)
// ============================================================================

pub struct ObjectSearchIndex<'a, O: Objects, Z: ZstdCodec> {
    pub objs: &'a O,
    pub codec: &'a Z,
}

impl<'a, O: Objects, Z: ZstdCodec> ObjectSearchIndex<'a, O, Z> {
    pub fn new(objs: &'a O, codec: &'a Z) -> Self {
        Self { objs, codec }
    }
}

#[inline]
fn token_matches_query_token(qt: &QueryToken, term: &[u8]) -> bool {
    if qt.is_prefix {
        term.starts_with(&qt.term)
    } else {
        term == qt.term.as_slice()
    }
}

#[inline]
fn match_clause_at(
    clause: &crate::tokenizer::QueryClause,
    tokens: &[Token],
    start: usize,
) -> bool {
    let base_pos = tokens[start].pos;
    clause.tokens.iter().enumerate().all(|(j, qt)| {
        tokens[start + j].pos == base_pos + j as u32
            && token_matches_query_token(qt, &tokens[start + j].term)
    })
}

/// Counts occurrences of `clause` inside pre-tokenized `tokens` (ordered by `pos` ascending).
fn match_clause_in_tokens(clause: &crate::tokenizer::QueryClause, tokens: &[Token]) -> u32 {
    if clause.is_unsatisfiable || clause.tokens.is_empty() {
        return 0;
    }
    let m = clause.tokens.len();
    if m == 1 {
        let qt = &clause.tokens[0];
        return tokens
            .iter()
            .filter(|t| token_matches_query_token(qt, &t.term))
            .count() as u32;
    }
    if tokens.len() < m {
        return 0;
    }
    let mut hits = 0u32;
    for start in 0..=(tokens.len() - m) {
        if match_clause_at(clause, tokens, start) {
            hits = hits.saturating_add(1);
        }
    }
    hits
}

#[inline]
fn validate_term_meta(tm: &TermMeta, post_end: u64, msg: &str) -> CoreResult<()> {
    if tm.post_range.start > tm.post_range.end
        || tm.ppos_range.start > tm.ppos_range.end
        || tm.post_range.end > post_end
    {
        return Err(CoreError::BadRequest(msg.into()));
    }
    Ok(())
}

/// Evaluates one `QueryToken` against `.pix` dictionary & postings (NEVER touching `.ppos`).
/// Returns sorted `(local_ord, tf)` pairs + optionally raw posting slices for phrase verification.
struct RawPostingSlice {
    tm: TermMeta,
    post_bytes: Arc<Vec<u8>>,
    rel_start: usize,
    rel_end: usize,
}

struct SplitTokenMatch {
    raw_slices: Vec<RawPostingSlice>,
    /// Merged sorted `(local_ord, tf)` across all matching dictionary terms (for prefix, summed tf).
    postings: Vec<(u32, u32)>,
}

async fn eval_split_query_token<O: Objects>(
    objs: &O,
    pix: &PixReader,
    qt: &QueryToken,
    keep_raw: bool,
) -> CoreResult<Option<SplitTokenMatch>> {
    if !qt.is_prefix {
        let Some(tm) = pix.lookup_term(objs, &qt.term).await? else {
            return Ok(None);
        };
        validate_term_meta(&tm, pix.footer.post_end, "corrupt TermMeta range")?;
        let bytes = objs
            .get_range(&pix.pix_key, tm.post_range.start, tm.post_range.end)
            .await?;
        let postings = decode_all_postings(&bytes)?;
        let raw_slices = if keep_raw {
            let len = bytes.len();
            vec![RawPostingSlice {
                tm,
                post_bytes: Arc::new(bytes),
                rel_start: 0,
                rel_end: len,
            }]
        } else {
            Vec::new()
        };
        return Ok(Some(SplitTokenMatch {
            raw_slices,
            postings,
        }));
    }

    let max_terms = if keep_raw {
        MAX_PHRASE_PREFIX_TERMS
    } else {
        MAX_PREFIX_TERMS
    };
    let raw_term_list = pix
        .lookup_prefix_bounded(objs, &qt.term, max_terms, MAX_PREFIX_DICT_RANGE_BYTES)
        .await?;
    if raw_term_list.is_empty() {
        return Ok(None);
    }
    // Coalesced Range GET across post_ranges of matching prefix terms, capped to
    // `MAX_PREFIX_POSTINGS_RANGE_BYTES` (2 MiB) so wide 1-2 char prefixes never OOM a Worker.
    let mut min_start = u64::MAX;
    let mut max_end = 0u64;
    let mut term_list = Vec::with_capacity(raw_term_list.len());
    for (term, tm) in raw_term_list {
        validate_term_meta(&tm, pix.footer.post_end, "corrupt prefix TermMeta range")?;
        let next_min = min_start.min(tm.post_range.start);
        let next_max = max_end.max(tm.post_range.end);
        if !term_list.is_empty()
            && next_max.saturating_sub(next_min) > MAX_PREFIX_POSTINGS_RANGE_BYTES
        {
            break;
        }
        min_start = next_min;
        max_end = next_max;
        term_list.push((term, tm));
    }
    let coalesced = Arc::new(objs.get_range(&pix.pix_key, min_start, max_end).await?);

    let mut raw_slices = if keep_raw {
        Vec::with_capacity(term_list.len())
    } else {
        Vec::new()
    };
    let mut tf_by_ord: BTreeMap<u32, u32> = BTreeMap::new();
    for (_, tm) in term_list {
        let rel_s = usize::try_from(tm.post_range.start - min_start)?;
        let rel_e = usize::try_from(tm.post_range.end - min_start)?;
        if rel_s > rel_e || rel_e > coalesced.len() {
            return Err(CoreError::BadRequest(
                "corrupt prefix TermMeta post_range slice".into(),
            ));
        }
        let postings = decode_all_postings(&coalesced[rel_s..rel_e])?;
        for (ord, tf) in postings {
            let entry = tf_by_ord.entry(ord).or_insert(0);
            *entry = entry.saturating_add(tf);
        }
        if keep_raw {
            raw_slices.push(RawPostingSlice {
                tm,
                post_bytes: Arc::clone(&coalesced),
                rel_start: rel_s,
                rel_end: rel_e,
            });
        }
    }
    let postings: Vec<(u32, u32)> = tf_by_ord.into_iter().collect();
    Ok(Some(SplitTokenMatch {
        raw_slices,
        postings,
    }))
}

/// Per-dictionary-term monotonic cursor caching the active `.pix` posting block and decoded
/// 128-doc `.ppos` block so each touched block is fetched and decoded at most once per split.
struct PhraseTermState {
    tm: TermMeta,
    post_bytes: Arc<Vec<u8>>,
    rel_start: usize,
    rel_end: usize,
    skips: Vec<SkipEntry>,
    blocks_base: usize,
    cur_skip_idx: usize,
    cached_posting: Option<(usize, PostingBlock)>,
    cached_ppos: Option<(usize, Vec<Vec<u32>>)>,
}

impl PhraseTermState {
    fn from_raw(raw: RawPostingSlice) -> CoreResult<Self> {
        if raw.rel_start > raw.rel_end || raw.rel_end > raw.post_bytes.len() {
            return Err(CoreError::BadRequest(
                "corrupt RawPostingSlice bounds".into(),
            ));
        }
        let (skips, blocks_base) = decode_skip_table(&raw.post_bytes[raw.rel_start..raw.rel_end])?;
        Ok(Self {
            tm: raw.tm,
            post_bytes: raw.post_bytes,
            rel_start: raw.rel_start,
            rel_end: raw.rel_end,
            skips,
            blocks_base,
            cur_skip_idx: 0,
            cached_posting: None,
            cached_ppos: None,
        })
    }

    async fn append_positions_for_ord<O: Objects>(
        &mut self,
        objs: &O,
        ppos_key: &str,
        target_ord: u32,
        out: &mut Vec<u32>,
    ) -> CoreResult<()> {
        if self.cur_skip_idx > 0
            && self
                .skips
                .get(self.cur_skip_idx - 1)
                .is_some_and(|s| s.last_ord >= target_ord)
        {
            self.cur_skip_idx = self.skips.partition_point(|s| s.last_ord < target_ord);
        } else {
            while self.cur_skip_idx < self.skips.len()
                && self.skips[self.cur_skip_idx].last_ord < target_ord
            {
                self.cur_skip_idx += 1;
            }
        }
        let idx = self.cur_skip_idx;
        if idx >= self.skips.len() {
            return Ok(());
        }

        let need_decode_posting = !self
            .cached_posting
            .as_ref()
            .is_some_and(|(cached_idx, _)| *cached_idx == idx);
        if need_decode_posting {
            let skip = &self.skips[idx];
            let slice = &self.post_bytes[self.rel_start..self.rel_end];
            let b_start = self
                .blocks_base
                .checked_add(usize::try_from(skip.post_block_rel_off)?)
                .ok_or_else(|| CoreError::BadRequest("post_block_rel_off overflow".into()))?;
            let b_end = match self.skips.get(idx + 1) {
                Some(s) => self
                    .blocks_base
                    .checked_add(usize::try_from(s.post_block_rel_off)?)
                    .ok_or_else(|| {
                        CoreError::BadRequest("next post_block_rel_off overflow".into())
                    })?,
                None => slice.len(),
            };
            if b_start > b_end || b_end > slice.len() {
                return Err(CoreError::BadRequest(
                    "corrupt posting block offset in phrase state".into(),
                ));
            }
            let expected_min = if idx == 0 {
                0
            } else {
                let prev_last = self.skips[idx - 1].last_ord;
                if prev_last >= skip.last_ord {
                    return Err(CoreError::BadRequest(
                        "non-monotonic skip last_ord in phrase state".into(),
                    ));
                }
                prev_last
                    .checked_add(1)
                    .ok_or_else(|| CoreError::BadRequest("skip last_ord overflow".into()))?
            };
            let blk = decode_posting_block(&slice[b_start..b_end], expected_min)?;
            self.cached_posting = Some((idx, blk));
        }

        let blk = &self.cached_posting.as_ref().unwrap().1;
        let Ok(doc_idx) = blk.ords.binary_search(&target_ord) else {
            return Ok(());
        };

        let need_decode_ppos = !self
            .cached_ppos
            .as_ref()
            .is_some_and(|(cached_idx, _)| *cached_idx == idx);
        if need_decode_ppos {
            let skip = &self.skips[idx];
            let ppos_start = self
                .tm
                .ppos_range
                .start
                .checked_add(skip.ppos_block_rel_off)
                .ok_or_else(|| CoreError::BadRequest("ppos_start overflow".into()))?;
            let ppos_end = match self.skips.get(idx + 1) {
                Some(s) => self
                    .tm
                    .ppos_range
                    .start
                    .checked_add(s.ppos_block_rel_off)
                    .ok_or_else(|| CoreError::BadRequest("ppos_end overflow".into()))?,
                None => self.tm.ppos_range.end,
            };
            if ppos_start > ppos_end || ppos_end > self.tm.ppos_range.end {
                return Err(CoreError::BadRequest(
                    "corrupt ppos_block_rel_off in phrase state".into(),
                ));
            }
            let ppos_blk = objs.get_range(ppos_key, ppos_start, ppos_end).await?;
            let decoded = decode_ppos_block(&ppos_blk, &blk.tfs)?;
            self.cached_ppos = Some((idx, decoded));
        }

        let doc_positions = self
            .cached_ppos
            .as_ref()
            .unwrap()
            .1
            .get(doc_idx)
            .ok_or_else(|| CoreError::BadRequest("ppos doc_idx out of bounds".into()))?;
        out.extend_from_slice(doc_positions);
        Ok(())
    }
}

async fn phrase_clause_tf_for_ord<O: Objects>(
    objs: &O,
    ppos_key: &str,
    phrase_states: &mut [Vec<PhraseTermState>],
    target_ord: u32,
) -> CoreResult<u32> {
    let mut pos_lists = Vec::with_capacity(phrase_states.len());
    for states in phrase_states.iter_mut() {
        let mut all_positions = Vec::new();
        for st in states.iter_mut() {
            st.append_positions_for_ord(objs, ppos_key, target_ord, &mut all_positions)
                .await?;
        }
        if states.len() > 1 {
            all_positions.sort_unstable();
            all_positions.dedup();
        }
        if all_positions.is_empty() {
            return Ok(0);
        }
        pos_lists.push(all_positions);
    }
    Ok(count_contiguous_phrase_hits(&pos_lists))
}

#[inline]
fn count_contiguous_phrase_hits(token_positions: &[Vec<u32>]) -> u32 {
    if token_positions.is_empty() {
        return 0;
    }
    if token_positions.len() == 1 {
        return token_positions[0].len() as u32;
    }
    let mut hits = 0u32;
    for &p0 in &token_positions[0] {
        let mut ok = true;
        for (offset, pos_list) in token_positions.iter().enumerate().skip(1) {
            let want = p0.saturating_add(offset as u32);
            if pos_list.binary_search(&want).is_err() {
                ok = false;
                break;
            }
        }
        if ok {
            hits = hits.saturating_add(1);
        }
    }
    hits
}

fn intersect_sorted_ords(mut lists: Vec<Vec<u32>>) -> Vec<u32> {
    if lists.is_empty() {
        return Vec::new();
    }
    if lists.len() == 1 {
        return lists.pop().unwrap();
    }
    // Intersect shortest-first to collapse candidate sets immediately.
    lists.sort_by_key(Vec::len);
    let mut iter = lists.into_iter();
    let mut common = iter.next().unwrap();
    for other in iter {
        let mut next = Vec::with_capacity(common.len().min(other.len()));
        let (mut i, mut j) = (0usize, 0usize);
        while i < common.len() && j < other.len() {
            match common[i].cmp(&other[j]) {
                std::cmp::Ordering::Less => i += 1,
                std::cmp::Ordering::Greater => j += 1,
                std::cmp::Ordering::Equal => {
                    next.push(common[i]);
                    i += 1;
                    j += 1;
                }
            }
        }
        common = next;
        if common.is_empty() {
            break;
        }
    }
    common
}

async fn load_phrase_clause_states<O: Objects>(
    objs: &O,
    pix: &PixReader,
    clause: &crate::tokenizer::QueryClause,
) -> CoreResult<Option<(Vec<u32>, Vec<Vec<PhraseTermState>>)>> {
    let mut token_ords: Vec<Vec<u32>> = Vec::with_capacity(clause.tokens.len());
    let mut states: Vec<Vec<PhraseTermState>> = Vec::with_capacity(clause.tokens.len());
    for qt in &clause.tokens {
        let Some(m) = eval_split_query_token(objs, pix, qt, true).await? else {
            return Ok(None);
        };
        token_ords.push(m.postings.into_iter().map(|(o, _)| o).collect());
        let term_states = m
            .raw_slices
            .into_iter()
            .map(PhraseTermState::from_raw)
            .collect::<CoreResult<Vec<_>>>()?;
        states.push(term_states);
    }
    let cand_ords = intersect_sorted_ords(token_ords);
    if cand_ords.is_empty() {
        return Ok(None);
    }
    Ok(Some((cand_ords, states)))
}

struct SplitLiveFilter<'a> {
    allowed_sids: &'a AllowedSids,
    dead_upto: &'a HashMap<u32, u32>,
    dead_docs: &'a BTreeSet<(u32, u32, u16)>,
    all_sids_allowed: bool,
    no_tombstones: bool,
    all_live_fast: bool,
}

impl<'a> SplitLiveFilter<'a> {
    fn new(
        seg: &IndexSegmentInfo,
        allowed_sids: &'a AllowedSids,
        dead_upto: &'a HashMap<u32, u32>,
        dead_docs: &'a BTreeSet<(u32, u32, u16)>,
    ) -> Self {
        let all_sids_allowed = allowed_sids.is_superset_of(&seg.sid_bitmap);
        // Scope tombstones strictly to this segment's `sid_bitmap` so unrelated session deletions
        // never disable fast-path live filtering on untouched segments.
        let has_upto = if dead_upto.is_empty() {
            false
        } else if seg.sid_bitmap.len() < dead_upto.len() as u64 {
            seg.sid_bitmap.iter().any(|sid| dead_upto.contains_key(&sid))
        } else {
            dead_upto.keys().any(|&sid| seg.sid_bitmap.contains(sid))
        };
        let has_docs = if has_upto || dead_docs.is_empty() {
            false
        } else if seg.sid_bitmap.len() < dead_docs.len() as u64 {
            seg.sid_bitmap.iter().any(|sid| {
                dead_docs
                    .range((sid, 0, 0)..=(sid, u32::MAX, u16::MAX))
                    .next()
                    .is_some()
            })
        } else {
            dead_docs
                .iter()
                .any(|&(sid, _, _)| seg.sid_bitmap.contains(sid))
        };
        let no_tombstones = !has_upto && !has_docs;
        Self {
            allowed_sids,
            dead_upto,
            dead_docs,
            all_sids_allowed,
            no_tombstones,
            all_live_fast: all_sids_allowed && no_tombstones,
        }
    }

    #[inline]
    fn is_live(&self, m: &DocMeta) -> bool {
        (self.all_sids_allowed || self.allowed_sids.contains(m.sid))
            && (self.no_tombstones
                || !is_doc_dead(m.sid, m.seq, m.part, self.dead_upto, self.dead_docs))
    }

    async fn fetch_live_meta<O: Objects>(
        &self,
        objs: &O,
        pix: &mut PixReader,
        ord: u32,
    ) -> CoreResult<Option<DocMeta>> {
        let m = pix.get_doc_meta(objs, ord).await?;
        if !self.all_live_fast && !self.is_live(&m) {
            return Ok(None);
        }
        Ok(Some(m))
    }
}

/// Fast path for `SortOrder::Newest` + `GroupMode::Entry` on a single split:
/// - Intersects `.pix` `local_ord`s across ALL clauses first (zero `.ppos` I/O on non-intersecting docs)
/// - Walks ascending `local_ord` (= strictly descending `DocKey`), checking `allowed_sids`,
///   tombstones, `cursor_cutoff`, and `early_cutoff` BEFORE touching `.ppos`
/// - Lazily verifies phrase `.ppos` blocks using per-token 1-block cache and stops as soon as
///   `max_needed` matches or `early_cutoff` is crossed.
#[allow(clippy::too_many_arguments)]
async fn eval_split_all_clauses_newest<O: Objects>(
    objs: &O,
    uid: &str,
    seg: &IndexSegmentInfo,
    q: &ParsedQuery,
    allowed_sids: &AllowedSids,
    dead_upto: &HashMap<u32, u32>,
    dead_docs: &BTreeSet<(u32, u32, u16)>,
    cursor_cutoff: Option<DocKey>,
    early_cutoff: Option<DocKey>,
    max_needed: usize,
) -> CoreResult<(Vec<(u32, DocMeta)>, bool)> {
    if max_needed == 0 {
        return Ok((Vec::new(), true));
    }
    let (pix_key, ppos_key, _) = index_triplet_keys(uid, &seg.id);
    let mut pix = PixReader::open(objs, &pix_key).await?;

    let mut clause_ord_lists: Vec<Vec<u32>> = Vec::with_capacity(q.clauses.len());
    let mut phrase_clauses: Vec<Vec<Vec<PhraseTermState>>> = Vec::new();

    for clause in &q.clauses {
        if clause.is_unsatisfiable || clause.tokens.is_empty() {
            return Ok((Vec::new(), false));
        }
        if clause.tokens.len() == 1 {
            let Some(m) = eval_split_query_token(objs, &pix, &clause.tokens[0], false).await?
            else {
                return Ok((Vec::new(), false));
            };
            clause_ord_lists.push(m.postings.into_iter().map(|(o, _)| o).collect());
        } else {
            let Some((cand_ords, states_for_clause)) =
                load_phrase_clause_states(objs, &pix, clause).await?
            else {
                return Ok((Vec::new(), false));
            };
            clause_ord_lists.push(cand_ords);
            phrase_clauses.push(states_for_clause);
        }
    }

    let common_ords = intersect_sorted_ords(clause_ord_lists);
    if common_ords.is_empty() {
        return Ok((Vec::new(), false));
    }

    let mut start_idx = 0usize;
    if let Some(c) = cursor_cutoff
        && seg.max_key >= c
    {
        let mut lo = 0usize;
        let mut hi = common_ords.len();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let m = pix.get_doc_meta(objs, common_ords[mid]).await?;
            if m.doc_key() >= c {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        start_idx = lo;
    }

    let live = SplitLiveFilter::new(seg, allowed_sids, dead_upto, dead_docs);
    let mut matches = Vec::with_capacity(max_needed.min(common_ords.len().saturating_sub(start_idx)));
    let mut stopped_early = false;

    'ords: for &ord in &common_ords[start_idx..] {
        let meta = pix.get_doc_meta(objs, ord).await?;
        if !live.is_live(&meta) {
            continue;
        }
        let key = meta.doc_key();
        if let Some(c) = cursor_cutoff
            && key >= c
        {
            continue;
        }
        if let Some(cut) = early_cutoff
            && key < cut
        {
            stopped_early = true;
            break;
        }
        for states in &mut phrase_clauses {
            if phrase_clause_tf_for_ord(objs, &ppos_key, states, ord).await? == 0 {
                continue 'ords;
            }
        }
        matches.push((ord, meta));
        if matches.len() >= max_needed {
            stopped_early = true;
            break;
        }
    }

    Ok((matches, stopped_early))
}

/// Evaluates all clauses of `q` on a single split for `SortOrder::Relevance` or `GroupMode::Session`.
/// Uses approximate segment `df` (avoiding full-segment meta-page / `.ppos` scans), intersects
/// clauses shortest-first, and verifies phrase `.ppos` blocks only on surviving live candidates.
/// Returns `(per_clause_df, matches)` in ascending `local_ord` (= descending `DocKey`) order.
#[allow(clippy::too_many_arguments)]
async fn eval_split_all_clauses<O: Objects>(
    objs: &O,
    uid: &str,
    seg: &IndexSegmentInfo,
    q: &ParsedQuery,
    allowed_sids: &AllowedSids,
    dead_upto: &HashMap<u32, u32>,
    dead_docs: &BTreeSet<(u32, u32, u16)>,
    need_idf: bool,
    min_kept_key: Option<DocKey>,
) -> CoreResult<(Vec<u64>, Vec<(u32, DocMeta, Vec<u32>)>)> {
    let n_clauses = q.clauses.len();
    let mut per_clause_df = vec![0u64; n_clauses];
    if let Some(mk) = min_kept_key
        && seg.max_key < mk
    {
        return Ok((per_clause_df, Vec::new()));
    }
    let (pix_key, ppos_key, _) = index_triplet_keys(uid, &seg.id);
    let mut pix = PixReader::open(objs, &pix_key).await?;
    let live = SplitLiveFilter::new(seg, allowed_sids, dead_upto, dead_docs);

    enum ClausePostings {
        Single(Vec<(u32, u32)>),
        Phrase {
            cand_ords: Vec<u32>,
            states: Vec<Vec<PhraseTermState>>,
        },
    }
    impl ClausePostings {
        fn len(&self) -> usize {
            match self {
                Self::Single(v) => v.len(),
                Self::Phrase { cand_ords, .. } => cand_ords.len(),
            }
        }
    }

    let mut clauses_data: Vec<ClausePostings> = Vec::with_capacity(n_clauses);
    for (ci, clause) in q.clauses.iter().enumerate() {
        if clause.is_unsatisfiable || clause.tokens.is_empty() {
            return Ok((per_clause_df, Vec::new()));
        }
        if clause.tokens.len() == 1 {
            let Some(m) = eval_split_query_token(objs, &pix, &clause.tokens[0], false).await?
            else {
                return Ok((per_clause_df, Vec::new()));
            };
            if need_idf {
                per_clause_df[ci] = m.postings.len() as u64;
            }
            clauses_data.push(ClausePostings::Single(m.postings));
        } else {
            let Some((cand_ords, states)) = load_phrase_clause_states(objs, &pix, clause).await?
            else {
                return Ok((per_clause_df, Vec::new()));
            };
            if need_idf {
                per_clause_df[ci] = cand_ords.len() as u64;
            }
            clauses_data.push(ClausePostings::Phrase { cand_ords, states });
        }
    }

    // Intersect `clauses_data` shortest-first while preserving original clause indices for `tfs`.
    let mut order: Vec<usize> = (0..n_clauses).collect();
    order.sort_by_key(|&ci| clauses_data[ci].len());

    let first_ci = order[0];
    let mut common: Vec<(u32, Vec<u32>)> = match &clauses_data[first_ci] {
        ClausePostings::Single(v) => v
            .iter()
            .map(|&(ord, tf)| {
                let mut tfs = vec![0u32; n_clauses];
                tfs[first_ci] = tf;
                (ord, tfs)
            })
            .collect(),
        ClausePostings::Phrase { cand_ords, .. } => cand_ords
            .iter()
            .map(|&ord| (ord, vec![0u32; n_clauses]))
            .collect(),
    };

    for &ci in &order[1..] {
        match &clauses_data[ci] {
            ClausePostings::Single(plist) => {
                let mut next = Vec::with_capacity(common.len().min(plist.len()));
                let (mut i, mut j) = (0usize, 0usize);
                while i < common.len() && j < plist.len() {
                    match common[i].0.cmp(&plist[j].0) {
                        std::cmp::Ordering::Less => i += 1,
                        std::cmp::Ordering::Greater => j += 1,
                        std::cmp::Ordering::Equal => {
                            let mut tfs = std::mem::take(&mut common[i].1);
                            tfs[ci] = plist[j].1;
                            next.push((common[i].0, tfs));
                            i += 1;
                            j += 1;
                        }
                    }
                }
                common = next;
            }
            ClausePostings::Phrase { cand_ords, .. } => {
                let mut next = Vec::with_capacity(common.len().min(cand_ords.len()));
                let (mut i, mut j) = (0usize, 0usize);
                while i < common.len() && j < cand_ords.len() {
                    match common[i].0.cmp(&cand_ords[j]) {
                        std::cmp::Ordering::Less => i += 1,
                        std::cmp::Ordering::Greater => j += 1,
                        std::cmp::Ordering::Equal => {
                            let tfs = std::mem::take(&mut common[i].1);
                            next.push((common[i].0, tfs));
                            i += 1;
                            j += 1;
                        }
                    }
                }
                common = next;
            }
        }
        if common.is_empty() {
            return Ok((per_clause_df, Vec::new()));
        }
    }

    let mut phrase_clauses: Vec<(usize, Vec<Vec<PhraseTermState>>)> = clauses_data
        .into_iter()
        .enumerate()
        .filter_map(|(ci, data)| match data {
            ClausePostings::Phrase { states, .. } => Some((ci, states)),
            ClausePostings::Single(_) => None,
        })
        .collect();

    let mut matches = Vec::with_capacity(common.len().min(RELEVANCE_WINDOW));
    'cands: for (ord, mut tfs) in common {
        let Some(meta) = live.fetch_live_meta(objs, &mut pix, ord).await? else {
            continue;
        };
        if let Some(mk) = min_kept_key
            && meta.doc_key() < mk
        {
            break;
        }
        for (ci, states) in &mut phrase_clauses {
            let tf = phrase_clause_tf_for_ord(objs, &ppos_key, states, ord).await?;
            if tf == 0 {
                continue 'cands;
            }
            tfs[*ci] = tf;
        }
        matches.push((ord, meta, tfs));
    }
    if need_idf && n_clauses == 1 && !phrase_clauses.is_empty() && min_kept_key.is_none() {
        per_clause_df[0] = matches.len() as u64;
    }
    Ok((per_clause_df, matches))
}

impl<'a, O: Objects, Z: ZstdCodec> SearchIndex for ObjectSearchIndex<'a, O, Z> {
    async fn collect(&self, plan: &SearchPlan, q: &ParsedQuery) -> CoreResult<CandidateWindow> {
        if plan.allowed_sids.is_empty() || q.has_unsatisfiable() {
            return Ok(CandidateWindow {
                candidates: Vec::new(),
                exhausted_early: false,
                last_checked_key: None,
            });
        }

        // Fast path: sort=newest & group=entry (zero ranking stats, early stop when unopened.max_key < cutoff).
        if plan.req.sort == SortOrder::Newest && plan.req.group == GroupMode::Entry {
            let need = plan.req.limit + 1;
            let collect_target = if plan.has_stale_rules_ver {
                (need * 4).max(128)
            } else {
                need
            };

            let mut collected: Vec<Candidate> = Vec::new();
            for h in &plan.hot_docs {
                let toks = tokenize(&h.text);
                let mut matched = true;
                for clause in &q.clauses {
                    if match_clause_in_tokens(clause, &toks) == 0 {
                        matched = false;
                        break;
                    }
                }
                if matched {
                    collected.push(Candidate {
                        key: h.key,
                        kind: Some(h.kind),
                        entry_id: h.entry_id.clone(),
                        rules_ver: h.rules_ver,
                        dl: toks.len() as u32,
                        rank: 0.0,
                        source: CandidateSource::Hot,
                        inline_text: Some(h.text.clone()),
                    });
                }
            }

            let current_cutoff = |items: &[Candidate]| -> Option<DocKey> {
                let mut current_cnt = 0usize;
                for c in items {
                    if c.rules_ver >= redact::RULES_VERSION {
                        current_cnt += 1;
                        if current_cnt == need {
                            return Some(c.key);
                        }
                    }
                }
                if items.len() >= collect_target {
                    return items.get(collect_target - 1).map(|c| c.key);
                }
                None
            };

            collected.sort_by_key(|a| std::cmp::Reverse(a.key.to_be_bytes()));

            let mut segs_sorted = plan.active_segments.clone();
            segs_sorted.sort_by_key(|a| std::cmp::Reverse(a.max_key.to_be_bytes()));

            let mut exhausted_early = false;
            for seg in &segs_sorted {
                let cutoff = current_cutoff(&collected);
                if let Some(c) = cutoff
                    && seg.max_key < c
                {
                    exhausted_early = true;
                    break;
                }
                let max_needed = if seg.rules_ver >= redact::RULES_VERSION {
                    need
                } else {
                    collect_target
                };
                let (matches, stopped_in_split) = eval_split_all_clauses_newest(
                    self.objs,
                    &plan.uid,
                    seg,
                    q,
                    &plan.allowed_sids,
                    &plan.dead_upto,
                    &plan.dead_docs,
                    plan.req.cursor,
                    cutoff,
                    max_needed,
                )
                .await
                .map_err(map_index_object_err)?;
                if stopped_in_split {
                    exhausted_early = true;
                }
                for (ord, meta) in matches {
                    collected.push(Candidate {
                        key: meta.doc_key(),
                        kind: None,
                        entry_id: None,
                        rules_ver: seg.rules_ver,
                        dl: meta.dl,
                        rank: 0.0,
                        source: CandidateSource::Split {
                            seg_id: seg.id.clone(),
                            local_ord: ord,
                            pdc_block: meta.pdc_block,
                            pdc_slot: meta.pdc_slot,
                        },
                        inline_text: None,
                    });
                }
                collected.sort_by(|a, b| {
                    b.key
                        .to_be_bytes()
                        .cmp(&a.key.to_be_bytes())
                        .then_with(|| source_recency_cmp(&a.source, &b.source))
                });
                collected.dedup_by(|a, b| a.key == b.key);
            }

            let last_checked_key = collected.get(collect_target.saturating_sub(1)).map(|c| c.key);
            if collected.len() > collect_target {
                exhausted_early = true;
                collected.truncate(collect_target);
            }
            return Ok(CandidateWindow {
                candidates: collected,
                exhausted_early,
                last_checked_key,
            });
        }

        // Relevance or group=session: collect up to RELEVANCE_WINDOW = 20_000 newest filtered live matches
        // with layout-invariant BM25 using live corpus N, avgdl, and exact logical df per clause.
        let need_idf = plan.req.sort == SortOrder::Relevance;
        let mut clause_dfs = vec![0u64; q.clauses.len()];
        struct RawMatch {
            key: DocKey,
            kind: Option<SearchKind>,
            entry_id: Option<String>,
            rules_ver: u32,
            dl: u32,
            tfs: Vec<u32>,
            source: CandidateSource,
            inline_text: Option<String>,
        }
        let mut all_matches: Vec<RawMatch> = Vec::new();
        let mut hot_tokens = 0u64;

        for h in &plan.hot_docs {
            let toks = tokenize(&h.text);
            hot_tokens = hot_tokens.saturating_add(toks.len() as u64);
            let mut tfs = Vec::with_capacity(q.clauses.len());
            let mut all_matched = true;
            for (ci, clause) in q.clauses.iter().enumerate() {
                let tf = match_clause_in_tokens(clause, &toks);
                if tf > 0 {
                    clause_dfs[ci] = clause_dfs[ci].saturating_add(1);
                } else {
                    all_matched = false;
                }
                tfs.push(tf);
            }
            if all_matched {
                all_matches.push(RawMatch {
                    key: h.key,
                    kind: Some(h.kind),
                    entry_id: h.entry_id.clone(),
                    rules_ver: h.rules_ver,
                    dl: toks.len() as u32,
                    tfs,
                    source: CandidateSource::Hot,
                    inline_text: Some(h.text.clone()),
                });
            }
        }

        let mut segs_sorted = plan.active_segments.clone();
        segs_sorted.sort_by_key(|a| std::cmp::Reverse(a.max_key.to_be_bytes()));

        let trim_to_window = |matches: &mut Vec<RawMatch>| -> Option<DocKey> {
            if matches.len() >= RELEVANCE_WINDOW {
                matches.sort_by(|a, b| {
                    b.key
                        .to_be_bytes()
                        .cmp(&a.key.to_be_bytes())
                        .then_with(|| source_recency_cmp(&a.source, &b.source))
                });
                matches.dedup_by(|a, b| a.key == b.key);
                matches.truncate(RELEVANCE_WINDOW);
            }
            if matches.len() == RELEVANCE_WINDOW {
                matches.last().map(|m| m.key)
            } else {
                None
            }
        };

        let mut min_kept_key = trim_to_window(&mut all_matches);

        for seg in &segs_sorted {
            if let Some(mk) = min_kept_key
                && seg.max_key < mk
            {
                break;
            }
            let (seg_dfs, seg_matches) = eval_split_all_clauses(
                self.objs,
                &plan.uid,
                seg,
                q,
                &plan.allowed_sids,
                &plan.dead_upto,
                &plan.dead_docs,
                need_idf,
                min_kept_key,
            )
            .await
            .map_err(map_index_object_err)?;
            if need_idf {
                for (ci, df) in seg_dfs.into_iter().enumerate() {
                    clause_dfs[ci] = clause_dfs[ci].saturating_add(df);
                }
            }
            for (ord, meta, tfs) in seg_matches {
                all_matches.push(RawMatch {
                    key: meta.doc_key(),
                    kind: None,
                    entry_id: None,
                    rules_ver: seg.rules_ver,
                    dl: meta.dl,
                    tfs,
                    source: CandidateSource::Split {
                        seg_id: seg.id.clone(),
                        local_ord: ord,
                        pdc_block: meta.pdc_block,
                        pdc_slot: meta.pdc_slot,
                    },
                    inline_text: None,
                });
            }
            if all_matches.len() >= RELEVANCE_WINDOW {
                min_kept_key = trim_to_window(&mut all_matches);
            }
        }

        // Keep the newest RELEVANCE_WINDOW = 20_000 filtered live matches.
        all_matches.sort_by(|a, b| {
            b.key
                .to_be_bytes()
                .cmp(&a.key.to_be_bytes())
                .then_with(|| source_recency_cmp(&a.source, &b.source))
        });
        all_matches.dedup_by(|a, b| a.key == b.key);
        all_matches.truncate(RELEVANCE_WINDOW);

        if !need_idf {
            let candidates: Vec<Candidate> = all_matches
                .into_iter()
                .map(|m| Candidate {
                    key: m.key,
                    kind: m.kind,
                    entry_id: m.entry_id,
                    rules_ver: m.rules_ver,
                    dl: m.dl,
                    rank: 0.0,
                    source: m.source,
                    inline_text: m.inline_text,
                })
                .collect();
            return Ok(CandidateWindow {
                candidates,
                exhausted_early: false,
                last_checked_key: None,
            });
        }

        let n_docs = plan.total_corpus_docs.max(1) as f64;
        let total_corpus_tokens = plan.total_corpus_tokens.saturating_add(hot_tokens);
        let avgdl = if total_corpus_tokens == 0 {
            1.0
        } else {
            total_corpus_tokens as f64 / n_docs
        };
        const K1: f64 = 1.2;
        const B: f64 = 0.75;

        let idfs: Vec<f64> = clause_dfs
            .iter()
            .map(|&df| {
                let idf = ((n_docs - df as f64 + 0.5) / (df as f64 + 0.5)).ln();
                if idf <= 0.0 { 1e-6 } else { idf }
            })
            .collect();

        let candidates: Vec<Candidate> = all_matches
            .into_iter()
            .map(|m| {
                let dl = m.dl as f64;
                let len_norm = 1.0 - B + B * (dl / avgdl);
                let mut score = 0.0;
                for (ci, &tf) in m.tfs.iter().enumerate() {
                    let tf_f = tf as f64;
                    score += idfs[ci] * ((tf_f * (K1 + 1.0)) / (tf_f + K1 * len_norm));
                }
                Candidate {
                    key: m.key,
                    kind: m.kind,
                    entry_id: m.entry_id,
                    rules_ver: m.rules_ver,
                    dl: m.dl,
                    rank: -score,
                    source: m.source,
                    inline_text: m.inline_text,
                }
            })
            .collect();

        Ok(CandidateWindow {
            candidates,
            exhausted_early: false,
            last_checked_key: None,
        })
    }

    async fn project(
        &self,
        plan: &SearchPlan,
        q: &ParsedQuery,
        picks: &ProjectionPlan,
    ) -> CoreResult<ProjectedHits> {
        let (hits, _) = self.project_with_fetches(plan, q, picks).await?;
        Ok(hits)
    }
}

/// Zero-dependency bounded-concurrency future joiner (`wasm32`-clean and `Send` on native).
async fn try_join_bounded<T, E, F>(futs: Vec<F>, concurrency: usize) -> Result<Vec<T>, E>
where
    F: Future<Output = Result<T, E>>,
{
    let total = futs.len();
    if total == 0 {
        return Ok(Vec::new());
    }
    let cap = concurrency.max(1).min(total);
    let mut pending = futs.into_iter().enumerate();
    let mut in_flight: Vec<(usize, Pin<Box<F>>)> = Vec::with_capacity(cap);
    let mut results: Vec<Option<T>> = (0..total).map(|_| None).collect();

    poll_fn(|cx| {
        loop {
            while in_flight.len() < cap {
                if let Some((idx, f)) = pending.next() {
                    in_flight.push((idx, Box::pin(f)));
                } else {
                    break;
                }
            }
            if in_flight.is_empty() {
                return Poll::Ready(Ok(()));
            }
            let mut progressed = false;
            let mut i = 0usize;
            while i < in_flight.len() {
                match in_flight[i].1.as_mut().poll(cx) {
                    Poll::Ready(Ok(val)) => {
                        let (idx, _) = in_flight.swap_remove(i);
                        results[idx] = Some(val);
                        progressed = true;
                    }
                    Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                    Poll::Pending => {
                        i += 1;
                    }
                }
            }
            if !progressed {
                return Poll::Pending;
            }
        }
    })
    .await?;

    Ok(results.into_iter().map(Option::unwrap).collect())
}

type PdcFrameCache = HashMap<(String, u32), Vec<PdcDoc<SearchKind>>>;
type StaleScrubCache = HashMap<(i64, u32, u32), BTreeMap<u16, (SearchKind, Option<String>, String)>>;

/// Deduplicates and batch-prefetches `.pdc` readers and frames for current-version Split
/// candidates with bounded concurrency (`PDC_FETCH_CONCURRENCY`), coalescing adjacent blocks.
async fn prefetch_current_pdc_frames<O: Objects, Z: ZstdCodec>(
    objs: &O,
    codec: &Z,
    uid: &str,
    candidates: &[&Candidate],
    pdc_cache: &mut HashMap<String, ValidatedPdcReader>,
    frame_cache: &mut PdcFrameCache,
) -> CoreResult<()> {
    let mut blocks_by_seg: BTreeMap<String, BTreeSet<u32>> = BTreeMap::new();
    for cand in candidates {
        if cand.rules_ver < redact::RULES_VERSION {
            continue;
        }
        if let CandidateSource::Split {
            seg_id, pdc_block, ..
        } = &cand.source
            && !frame_cache.contains_key(&(seg_id.clone(), *pdc_block))
        {
            blocks_by_seg
                .entry(seg_id.clone())
                .or_default()
                .insert(*pdc_block);
        }
    }
    if blocks_by_seg.is_empty() {
        return Ok(());
    }

    // 1. Open missing `.pdc` readers concurrently.
    let missing_segs: Vec<String> = blocks_by_seg
        .keys()
        .filter(|s| !pdc_cache.contains_key(*s))
        .cloned()
        .collect();
    if !missing_segs.is_empty() {
        let open_futs: Vec<_> = missing_segs
            .into_iter()
            .map(|seg_id| async move {
                let (_, _, pdc_key) = index_triplet_keys(uid, &seg_id);
                let reader = ValidatedPdcReader::open(objs, &pdc_key)
                    .await
                    .map_err(map_index_object_err)?;
                Ok::<_, CoreError>((seg_id, reader))
            })
            .collect();
        for (seg_id, reader) in try_join_bounded(open_futs, PDC_FETCH_CONCURRENCY).await? {
            pdc_cache.insert(seg_id, reader);
        }
    }

    // 2. Coalesce contiguous block runs (up to `PDC_COALESCE_MAX_FRAMES`) per segment and fetch
    //    unique frame runs concurrently.
    let mut runs: Vec<(String, u32, u32)> = Vec::new();
    for (seg_id, blocks) in blocks_by_seg {
        let mut iter = blocks.into_iter();
        let Some(mut run_start) = iter.next() else {
            continue;
        };
        let mut run_end = run_start;
        for b in iter {
            if b == run_end + 1 && (b - run_start + 1) <= PDC_COALESCE_MAX_FRAMES {
                run_end = b;
            } else {
                runs.push((seg_id.clone(), run_start, run_end));
                run_start = b;
                run_end = b;
            }
        }
        runs.push((seg_id, run_start, run_end));
    }

    let pdc_ref: &HashMap<String, ValidatedPdcReader> = pdc_cache;
    let fetch_futs: Vec<_> = runs
        .into_iter()
        .map(|(seg_id, b_start, b_end)| async move {
            let pdc = pdc_ref
                .get(&seg_id)
                .expect("pdc reader opened in phase 1");
            let frames = pdc
                .read_frames(objs, codec, b_start, b_end)
                .await
                .map_err(map_index_object_err)?;
            Ok::<_, CoreError>((seg_id, frames))
        })
        .collect();
    for (seg_id, frames) in try_join_bounded(fetch_futs, PDC_FETCH_CONCURRENCY).await? {
        for (blk, docs) in frames {
            frame_cache.insert((seg_id.clone(), blk), docs);
        }
    }
    Ok(())
}

impl<'a, O: Objects, Z: ZstdCodec> ObjectSearchIndex<'a, O, Z> {
    async fn project_with_fetches(
        &self,
        plan: &SearchPlan,
        q: &ParsedQuery,
        picks: &ProjectionPlan,
    ) -> CoreResult<(ProjectedHits, usize)> {
        let mut pdc_fetches = 0usize;
        let mut pix_cache: HashMap<String, PixReader> = HashMap::new();
        let mut pdc_cache: HashMap<String, ValidatedPdcReader> = HashMap::new();
        let mut frame_cache: PdcFrameCache = HashMap::new();
        let mut stale_scrub_cache: StaleScrubCache = HashMap::new();

        match picks {
            ProjectionPlan::Entries {
                limit,
                candidates,
                exhausted_early,
                last_checked_key,
            } => {
                let target_with_more = if plan.req.sort == SortOrder::Relevance {
                    *limit
                } else {
                    limit + 1
                };
                let prefetch_slice: Vec<&Candidate> = candidates
                    .iter()
                    .take(target_with_more)
                    .collect();
                prefetch_current_pdc_frames(
                    self.objs,
                    self.codec,
                    &plan.uid,
                    &prefetch_slice,
                    &mut pdc_cache,
                    &mut frame_cache,
                )
                .await?;

                let mut surviving = Vec::with_capacity(target_with_more.min(candidates.len()));
                let mut last_dropped_key = None;

                for cand in candidates {
                    if surviving.len() >= target_with_more {
                        break;
                    }
                    if let Some(proj) = project_single_candidate(
                        self.objs,
                        self.codec,
                        plan,
                        q,
                        cand,
                        &mut pdc_fetches,
                        &mut pix_cache,
                        &mut pdc_cache,
                        &mut frame_cache,
                        &mut stale_scrub_cache,
                    )
                    .await
                    .map_err(map_index_object_err)?
                    {
                        surviving.push(proj);
                    } else {
                        last_dropped_key = Some(cand.key);
                    }
                }

                let has_more = plan.req.sort == SortOrder::Newest && surviving.len() > *limit;
                let need_backfill_cursor = if plan.req.sort == SortOrder::Newest
                    && surviving.len() < target_with_more
                    && *exhausted_early
                {
                    last_checked_key.or(last_dropped_key)
                } else {
                    None
                };
                surviving.truncate(*limit);
                Ok((
                    ProjectedHits::Entries {
                        hits: surviving,
                        has_more,
                        need_backfill_cursor,
                    },
                    pdc_fetches,
                ))
            }
            ProjectionPlan::Sessions { limit, groups } => {
                let mut prefetch_refs: Vec<&Candidate> = Vec::new();
                for group in groups.iter().take(*limit) {
                    for member in group.members.iter().take(GROUP_HITS) {
                        prefetch_refs.push(member);
                    }
                }
                prefetch_current_pdc_frames(
                    self.objs,
                    self.codec,
                    &plan.uid,
                    &prefetch_refs,
                    &mut pdc_cache,
                    &mut frame_cache,
                )
                .await?;

                let mut out_groups = Vec::with_capacity((*limit).min(groups.len()));
                for group in groups {
                    if out_groups.len() >= *limit {
                        break;
                    }
                    let mut group_hits = Vec::with_capacity(GROUP_HITS);
                    let mut dropped_count = 0i64;
                    for member in &group.members {
                        if group_hits.len() >= GROUP_HITS {
                            break;
                        }
                        if let Some(proj) = project_single_candidate(
                            self.objs,
                            self.codec,
                            plan,
                            q,
                            member,
                            &mut pdc_fetches,
                            &mut pix_cache,
                            &mut pdc_cache,
                            &mut frame_cache,
                            &mut stale_scrub_cache,
                        )
                        .await
                        .map_err(map_index_object_err)?
                        {
                            group_hits.push(proj);
                        } else {
                            dropped_count += 1;
                        }
                    }
                    if group_hits.is_empty() {
                        continue;
                    }
                    out_groups.push(ProjectedGroup {
                        root_sid: group.root_sid,
                        matches: (group.members.len() as i64 - dropped_count).max(1),
                        hits: group_hits,
                    });
                }
                Ok((
                    ProjectedHits::Sessions { groups: out_groups },
                    pdc_fetches,
                ))
            }
        }
    }
}

async fn get_or_open_pix<'c, O: Objects>(
    objs: &O,
    uid: &str,
    seg_id: &str,
    cache: &'c mut HashMap<String, PixReader>,
) -> CoreResult<&'c mut PixReader> {
    if !cache.contains_key(seg_id) {
        let (pix_key, _, _) = index_triplet_keys(uid, seg_id);
        let reader = PixReader::open(objs, &pix_key).await?;
        cache.insert(seg_id.to_owned(), reader);
    }
    Ok(cache.get_mut(seg_id).unwrap())
}

async fn get_or_open_pdc<'c, O: Objects>(
    objs: &O,
    uid: &str,
    seg_id: &str,
    cache: &'c mut HashMap<String, ValidatedPdcReader>,
) -> CoreResult<&'c mut ValidatedPdcReader> {
    if !cache.contains_key(seg_id) {
        let (_, _, pdc_key) = index_triplet_keys(uid, seg_id);
        let reader = ValidatedPdcReader::open(objs, &pdc_key).await?;
        cache.insert(seg_id.to_owned(), reader);
    }
    Ok(cache.get_mut(seg_id).unwrap())
}

#[allow(clippy::too_many_arguments)]
async fn load_split_siblings_for_ord<O: Objects, Z: ZstdCodec>(
    objs: &O,
    codec: &Z,
    plan: &SearchPlan,
    seg_id: &str,
    anchor_ord: u32,
    target_sid: u32,
    target_seq: u32,
    pdc_fetches: &mut usize,
    pix_cache: &mut HashMap<String, PixReader>,
    pdc_cache: &mut HashMap<String, ValidatedPdcReader>,
    frame_cache: &mut PdcFrameCache,
) -> CoreResult<Vec<PdcDoc<SearchKind>>> {
    *pdc_fetches += 1;
    if *pdc_fetches > plan.max_pdc_fetches {
        return Err(CoreError::ServiceUnavailable(
            "max_pdc_fetches exceeded during stale rules_ver backfill".into(),
        ));
    }
    let (min_block, max_block, metas_for_seq) = {
        let pix = get_or_open_pix(objs, &plan.uid, seg_id, pix_cache).await?;
        let doc_count = pix.footer.doc_count;
        let mut lo = anchor_ord;
        while lo > 0 {
            let m = pix.get_doc_meta(objs, lo - 1).await?;
            if m.sid == target_sid && m.seq == target_seq {
                lo -= 1;
            } else {
                break;
            }
        }
        let mut hi = anchor_ord;
        while hi + 1 < doc_count {
            let m = pix.get_doc_meta(objs, hi + 1).await?;
            if m.sid == target_sid && m.seq == target_seq {
                hi += 1;
            } else {
                break;
            }
        }
        let mut metas = Vec::with_capacity((hi - lo + 1) as usize);
        let mut min_b = u32::MAX;
        let mut max_b = 0u32;
        for ord in lo..=hi {
            let m = pix.get_doc_meta(objs, ord).await?;
            min_b = min_b.min(m.pdc_block);
            max_b = max_b.max(m.pdc_block);
            metas.push(m);
        }
        (min_b, max_b, metas)
    };
    let mut miss_min = u32::MAX;
    let mut miss_max = 0u32;
    let mut any_miss = false;
    for b in min_block..=max_block {
        if !frame_cache.contains_key(&(seg_id.to_owned(), b)) {
            miss_min = miss_min.min(b);
            miss_max = miss_max.max(b);
            any_miss = true;
        }
    }
    if any_miss {
        let pdc = get_or_open_pdc(objs, &plan.uid, seg_id, pdc_cache).await?;
        let frames = pdc.read_frames(objs, codec, miss_min, miss_max).await?;
        for (blk, docs) in frames {
            frame_cache.insert((seg_id.to_owned(), blk), docs);
        }
    }

    let mut out = Vec::with_capacity(metas_for_seq.len());
    for m in metas_for_seq {
        let doc = frame_cache
            .get(&(seg_id.to_owned(), m.pdc_block))
            .and_then(|docs| docs.get(m.pdc_slot as usize))
            .ok_or_else(|| {
                CoreError::BadRequest(format!(
                    "missing pdc slot ({}, {})",
                    m.pdc_block, m.pdc_slot
                ))
            })?;
        out.push(doc.clone());
    }
    Ok(out)
}

/// Binary-searches a `.pix` segment's descending `DocMeta` table for `(at_ms, sid, seq)`.
async fn find_split_sibling_anchor<O: Objects>(
    objs: &O,
    plan: &SearchPlan,
    seg_id: &str,
    target: (i64, u32, u32),
    pix_cache: &mut HashMap<String, PixReader>,
) -> CoreResult<Option<u32>> {
    let pix = get_or_open_pix(objs, &plan.uid, seg_id, pix_cache).await?;
    let mut lo = 0u32;
    let mut hi = pix.footer.doc_count;
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let m = pix.get_doc_meta(objs, mid).await?;
        let key = (m.at_ms, m.sid, m.seq);
        if key == target {
            return Ok(Some(mid));
        } else if key > target {
            // Descending order: larger keys sit at lower ordinals.
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    Ok(None)
}

#[allow(clippy::too_many_arguments)]
async fn project_single_candidate<O: Objects, Z: ZstdCodec>(
    objs: &O,
    codec: &Z,
    plan: &SearchPlan,
    q: &ParsedQuery,
    cand: &Candidate,
    pdc_fetches: &mut usize,
    pix_cache: &mut HashMap<String, PixReader>,
    pdc_cache: &mut HashMap<String, ValidatedPdcReader>,
    frame_cache: &mut PdcFrameCache,
    stale_scrub_cache: &mut StaleScrubCache,
) -> CoreResult<Option<ProjectedEntry>> {
    if cand.rules_ver < redact::RULES_VERSION {
        let cache_key = (cand.key.at_ms, cand.key.sid, cand.key.seq);
        if let std::collections::hash_map::Entry::Vacant(e) = stale_scrub_cache.entry(cache_key) {
            // All-caller sibling-scope scrubbing (Owner, Public, Agent) across BOTH `hot_docs` +
            // `hot_siblings` AND every matching split in `plan.active_segments` (`RFC-009` §6.1 `4A.2`).
            let mut parts_by_part: BTreeMap<u16, (SearchKind, Option<String>, String)> =
                BTreeMap::new();

            // 1. Gather any sibling parts present in `hot_docs` + `hot_siblings` (newest first).
            for h in plan
                .hot_docs
                .iter()
                .filter(|h| h.key.sid == cand.key.sid && h.key.seq == cand.key.seq)
            {
                parts_by_part
                    .entry(h.key.part)
                    .or_insert_with(|| (h.kind, h.entry_id.clone(), h.text.clone()));
            }
            if let Some(siblings) = plan.hot_siblings.get(&(cand.key.sid, cand.key.seq)) {
                for h in siblings {
                    parts_by_part
                        .entry(h.key.part)
                        .or_insert_with(|| (h.kind, h.entry_id.clone(), h.text.clone()));
                }
            }
            if matches!(cand.source, CandidateSource::Hot)
                && !parts_by_part.contains_key(&cand.key.part)
                && let Some(txt) = &cand.inline_text
            {
                parts_by_part.insert(
                    cand.key.part,
                    (
                        cand.kind.unwrap_or(SearchKind::Assistant),
                        cand.entry_id.clone(),
                        txt.clone(),
                    ),
                );
            }

            // 2. If candidate comes from a specific Split, load its segment directly around `local_ord`.
            let mut scanned_seg_id: Option<&str> = None;
            if let CandidateSource::Split {
                seg_id, local_ord, ..
            } = &cand.source
            {
                scanned_seg_id = Some(seg_id.as_str());
                let docs = load_split_siblings_for_ord(
                    objs,
                    codec,
                    plan,
                    seg_id,
                    *local_ord,
                    cand.key.sid,
                    cand.key.seq,
                    pdc_fetches,
                    pix_cache,
                    pdc_cache,
                    frame_cache,
                )
                .await?;
                for doc in docs {
                    parts_by_part
                        .entry(doc.part)
                        .or_insert((doc.kind, doc.entry_id, doc.text));
                }
            }

            // 3. Cross-source sibling gathering across all other active segments whose `sid_bitmap`
            //    and `[min_key, max_key]` cover `(cand.key.at_ms, cand.key.sid, cand.key.seq)`.
            let target_triple = (cand.key.at_ms, cand.key.sid, cand.key.seq);
            for seg in &plan.active_segments {
                if scanned_seg_id == Some(seg.id.as_str()) {
                    continue;
                }
                if !seg.sid_bitmap.contains(cand.key.sid) {
                    continue;
                }
                let seg_min = (seg.min_key.at_ms, seg.min_key.sid, seg.min_key.seq);
                let seg_max = (seg.max_key.at_ms, seg.max_key.sid, seg.max_key.seq);
                if target_triple < seg_min || target_triple > seg_max {
                    continue;
                }
                if let Some(anchor_ord) =
                    find_split_sibling_anchor(objs, plan, &seg.id, target_triple, pix_cache).await?
                {
                    let docs = load_split_siblings_for_ord(
                        objs,
                        codec,
                        plan,
                        &seg.id,
                        anchor_ord,
                        cand.key.sid,
                        cand.key.seq,
                        pdc_fetches,
                        pix_cache,
                        pdc_cache,
                        frame_cache,
                    )
                    .await?;
                    for doc in docs {
                        parts_by_part
                            .entry(doc.part)
                            .or_insert((doc.kind, doc.entry_id, doc.text));
                    }
                }
            }

            let mut parts: Vec<(u16, SearchKind, Option<String>, String)> = parts_by_part
                .into_iter()
                .map(|(part, (kind, eid, text))| (part, kind, eid, text))
                .collect();

            // Scrub all sibling parts together in ONE Scope using byte-cap `maybe_cut_text`.
            let flags: Vec<bool> = parts
                .iter()
                .map(|(_, kind, _, text)| text.len() + 3 >= kind.cap())
                .collect();
            {
                let mut scope = PikaScope::new();
                for ((_, _, _, text), &cut) in parts.iter_mut().zip(&flags) {
                    scope.maybe_cut_text(text, cut);
                }
                // Hit-scoped, fail-closed (`RFC-009` §3.3): stale-rules sibling re-redaction never
                // projects partially scrubbed `.pdc` text; overflow is `503 scope_limit_exceeded`.
                scope.finish()?;
            }

            let scrubbed_map: BTreeMap<u16, (SearchKind, Option<String>, String)> = parts
                .into_iter()
                .map(|(part, kind, eid, text)| {
                    (part, (kind, eid, text.replace([MARK_START, MARK_END], " ")))
                })
                .collect();
            e.insert(scrubbed_map);
        }

        let Some((cand_kind, entry_id, scrubbed_text)) = stale_scrub_cache
            .get(&cache_key)
            .and_then(|m| m.get(&cand.key.part))
        else {
            return Ok(None);
        };
        let tokens = tokenize(scrubbed_text);
        if !parsed_query_matches_tokens(q, &tokens) {
            return Ok(None);
        }
        let marked_snippet = build_snippet(scrubbed_text, &tokens, q, SNIPPET_TOKENS);
        return Ok(Some(ProjectedEntry {
            key: cand.key,
            sid: cand.key.sid,
            kind: *cand_kind,
            entry_id: entry_id.clone(),
            marked_snippet,
        }));
    }

    // Current rules_ver: read directly from deduplicated `frame_cache` (or fetch once on miss).
    let (kind, entry_id, text) = match &cand.source {
        CandidateSource::Hot => (
            cand.kind.unwrap_or(SearchKind::Assistant),
            cand.entry_id.clone(),
            cand.inline_text.clone().unwrap_or_default(),
        ),
        CandidateSource::Split {
            seg_id,
            local_ord: _,
            pdc_block,
            pdc_slot,
        } => {
            let fkey = (seg_id.clone(), *pdc_block);
            if !frame_cache.contains_key(&fkey) {
                let pdc = get_or_open_pdc(objs, &plan.uid, seg_id, pdc_cache).await?;
                let frames = pdc.read_frames(objs, codec, *pdc_block, *pdc_block).await?;
                for (blk, docs) in frames {
                    frame_cache.insert((seg_id.clone(), blk), docs);
                }
            }
            let doc = frame_cache
                .get(&fkey)
                .and_then(|docs| docs.get(*pdc_slot as usize))
                .ok_or_else(|| {
                    CoreError::BadRequest(format!("missing pdc slot ({pdc_block}, {pdc_slot})"))
                })?;
            (doc.kind, doc.entry_id.clone(), doc.text.clone())
        }
    };

    let tokens = tokenize(&text);
    let marked_snippet = build_snippet(&text, &tokens, q, SNIPPET_TOKENS);
    Ok(Some(ProjectedEntry {
        key: cand.key,
        sid: cand.key.sid,
        kind,
        entry_id,
        marked_snippet,
    }))
}

// ============================================================================
// Stage 3: resolve_groups (Sync MetaRead)
// ============================================================================

fn preload_parents(
    r: &dyn MetaRead,
    initial_sids: &BTreeSet<u32>,
    published: Option<&BTreeSet<String>>,
    filter_hidden: bool,
) -> CoreResult<HashMap<u32, Option<u32>>> {
    let mut parent_map: HashMap<u32, Option<u32>> = HashMap::with_capacity(initial_sids.len());
    let mut frontier: Vec<u32> = initial_sids.iter().copied().collect();
    let mut depth = 0usize;

    while !frontier.is_empty() && depth <= MAX_TREE_DEPTH {
        depth += 1;
        let mut next_frontier = BTreeSet::new();
        for chunk in chunk_params(&frontier, 0, 1) {
            for &sid in chunk {
                parent_map.entry(sid).or_insert(None);
            }
            let hidden = if filter_hidden { HIDDEN_FILTER_SQL } else { "" };
            let sql = format!(
                "SELECT c.sid, s.sid, s.project, s.project_key FROM sessions c
                 JOIN sessions s ON s.id = c.parent_session_id
                 WHERE c.sid IN ({}){hidden}",
                placeholders(1, chunk.len())
            );
            let params: Vec<SqlVal> = chunk.iter().map(|&s| SqlVal::Int(i64::from(s))).collect();
            assert_bind_limit(&params)?;
            for row in r.query(&sql, &params)? {
                let child_sid = row.get_u32(0)?;
                let up_sid = row.get_u32(1)?;
                let visible = match published {
                    Some(pub_set) => catalog::is_session_published(pub_set, row.get_opt_str(3)?),
                    None => true,
                };
                if visible {
                    parent_map.insert(child_sid, Some(up_sid));
                    if !parent_map.contains_key(&up_sid) {
                        next_frontier.insert(up_sid);
                    }
                }
            }
        }
        frontier = next_frontier.into_iter().collect();
    }

    Ok(parent_map)
}

fn root_of_preloaded(
    sid: u32,
    parent_map: &HashMap<u32, Option<u32>>,
    roots: &mut HashMap<u32, u32>,
) -> u32 {
    if let Some(&root) = roots.get(&sid) {
        return root;
    }
    let mut path = vec![sid];
    let root = loop {
        let current = *path.last().unwrap();
        if path.len() > MAX_TREE_DEPTH {
            break current;
        }
        let Some(Some(up_sid)) = parent_map.get(&current).copied() else {
            break current;
        };
        if let Some(&root) = roots.get(&up_sid) {
            break root;
        }
        if path.contains(&up_sid) {
            break current;
        }
        path.push(up_sid);
    };
    for s in path {
        roots.insert(s, root);
    }
    root
}

fn root_of(
    r: &dyn MetaRead,
    sid: u32,
    published: Option<&BTreeSet<String>>,
    filter_hidden: bool,
    roots: &mut HashMap<u32, u32>,
) -> CoreResult<u32> {
    if let Some(&root) = roots.get(&sid) {
        return Ok(root);
    }
    let mut path = vec![sid];
    let root = loop {
        let current = *path.last().unwrap();
        if path.len() > MAX_TREE_DEPTH {
            break current;
        }
        let hidden = if filter_hidden { HIDDEN_FILTER_SQL } else { "" };
        let sql = format!(
            "SELECT s.sid, s.project, s.project_key FROM sessions c
             JOIN sessions s ON s.id = c.parent_session_id
             WHERE c.sid = ?1{hidden}"
        );
        let Some(row) = r.query_opt(&sql, sql_params![current])? else {
            break current;
        };
        let up_sid = row.get_u32(0)?;
        if let Some(pub_set) = published
            && !catalog::is_session_published(pub_set, row.get_opt_str(2)?)
        {
            break current;
        }
        if let Some(&root) = roots.get(&up_sid) {
            break root;
        }
        if path.contains(&up_sid) {
            break current;
        }
        path.push(up_sid);
    };
    for s in path {
        roots.insert(s, root);
    }
    Ok(root)
}

pub fn load_session_metas(
    r: &dyn MetaRead,
    sids: &BTreeSet<u32>,
) -> CoreResult<HashMap<u32, SessionMeta>> {
    let mut out = HashMap::with_capacity(sids.len());
    if sids.is_empty() {
        return Ok(out);
    }
    let sid_vec: Vec<u32> = sids.iter().copied().collect();
    for chunk in chunk_params(&sid_vec, 0, 1) {
        let sql = format!(
            "SELECT sid, id, title, project, last_at, entry_count FROM sessions WHERE sid IN ({})",
            placeholders(1, chunk.len())
        );
        let params: Vec<SqlVal> = chunk.iter().map(|&s| SqlVal::Int(i64::from(s))).collect();
        assert_bind_limit(&params)?;
        for row in r.query(&sql, &params)? {
            let sid = row.get_u32(0)?;
            out.insert(
                sid,
                SessionMeta {
                    sid,
                    id: row.get_str(1)?.to_owned(),
                    title: row.get_opt_str(2)?.unwrap_or_default().to_owned(),
                    project: row.get_opt_str(3)?.map(str::to_owned),
                    last_at: row.get_i64(4)?,
                    entry_count: row.get_i64(5)?,
                },
            );
        }
    }
    Ok(out)
}

/// Pure `MetaRead` Stage-3 group/session resolution accepting compact [`ResolveGroupsInput`].
/// Used directly by both native [`resolve_groups`] and `PikaDO` `/__internal/search-resolve`.
pub fn resolve_groups_compact(
    r: &dyn MetaRead,
    input: &ResolveGroupsInput,
) -> CoreResult<ResolveGroupsOutput> {
    let current_rev = catalog::get_u64_setting(r, SETTING_CATALOG_REV)?.unwrap_or(0);
    if current_rev != input.catalog_rev {
        return Err(CoreError::CatalogRevConflict("catalog_rev changed".into()));
    }

    if input.req.group == GroupMode::Entry {
        let mut sorted = input.candidates.clone();
        if input.req.sort == SortOrder::Relevance {
            sorted.sort_by(|a, b| {
                a.rank
                    .total_cmp(&b.rank)
                    .then_with(|| b.key.to_be_bytes().cmp(&a.key.to_be_bytes()))
            });
        } else {
            sorted.sort_by_key(|a| std::cmp::Reverse(a.key.to_be_bytes()));
        }
        if !input.has_stale_rules_ver {
            let keep_n = if input.req.sort == SortOrder::Relevance {
                input.req.limit
            } else {
                input.req.limit + 1
            };
            sorted.truncate(keep_n);
        }
        let sids: BTreeSet<u32> = sorted.iter().map(|c| c.key.sid).collect();
        let session_meta = load_session_metas(r, &sids)?;
        return Ok(ResolveGroupsOutput {
            session_meta,
            picks: CompactProjectionPlan::Entries {
                limit: input.req.limit,
                candidate_indices: sorted.into_iter().map(|c| c.idx).collect(),
                exhausted_early: input.exhausted_early,
                last_checked_key: input.last_checked_key,
            },
        });
    }

    let published = if input.req.scope == ReadScope::Public {
        Some(catalog::get_published_projects(r)?)
    } else {
        None
    };
    let filter_hidden = input.req.exclude_hidden || published.is_some();
    let unique_sids: BTreeSet<u32> = input.candidates.iter().map(|c| c.key.sid).collect();
    let parent_map = preload_parents(r, &unique_sids, published.as_ref(), filter_hidden)?;
    let mut roots: HashMap<u32, u32> = HashMap::with_capacity(unique_sids.len());
    let mut group_idx: HashMap<u32, usize> = HashMap::new();
    struct TempGroup<'a> {
        root_sid: u32,
        newest: DocKey,
        best_rank: f64,
        members: Vec<&'a CandidateKeyRank>,
    }
    let mut groups: Vec<TempGroup<'_>> = Vec::new();

    for cand in &input.candidates {
        let root_sid = root_of_preloaded(cand.key.sid, &parent_map, &mut roots);
        let idx = *group_idx.entry(root_sid).or_insert_with(|| {
            groups.push(TempGroup {
                root_sid,
                newest: cand.key,
                best_rank: cand.rank,
                members: Vec::new(),
            });
            groups.len() - 1
        });
        let g = &mut groups[idx];
        if cand.key.to_be_bytes() > g.newest.to_be_bytes() {
            g.newest = cand.key;
        }
        g.best_rank = g.best_rank.min(cand.rank);
        g.members.push(cand);
    }

    if let Some(exclude_id) = &input.req.exclude {
        let hidden = if filter_hidden { HIDDEN_FILTER_SQL } else { "" };
        let sql = format!(
            "SELECT s.sid, s.project, s.project_key FROM sessions s WHERE s.id = ?1{hidden}"
        );
        let row = r.query_opt(&sql, sql_params![exclude_id.as_str()])?;
        if let Some(row) = row {
            let ex_sid = row.get_u32(0)?;
            let allowed_ex = match &published {
                Some(pub_set) => catalog::is_session_published(pub_set, row.get_opt_str(2)?),
                None => true,
            };
            if allowed_ex {
                let excluded_root =
                    root_of(r, ex_sid, published.as_ref(), filter_hidden, &mut roots)?;
                groups.retain(|g| g.root_sid != excluded_root);
            }
        }
    }

    if input.req.sort == SortOrder::Relevance {
        let now_secs = input.now_ms.div_euclid(1000);
        let group_score = |g: &TempGroup<'_>| {
            let newest_secs = g.newest.at_ms.div_euclid(1000);
            let age_secs = (now_secs - newest_secs).max(0) as f64;
            g.best_rank / (1.0 + age_secs / RECENCY_SECS)
        };
        groups.sort_by(|a, b| {
            group_score(a)
                .total_cmp(&group_score(b))
                .then_with(|| b.newest.to_be_bytes().cmp(&a.newest.to_be_bytes()))
        });
        for g in &mut groups {
            g.members.sort_by(|a, b| {
                a.rank
                    .total_cmp(&b.rank)
                    .then_with(|| b.key.to_be_bytes().cmp(&a.key.to_be_bytes()))
            });
        }
    } else {
        groups.sort_by_key(|a| std::cmp::Reverse(a.newest.to_be_bytes()));
    }

    if !input.has_stale_rules_ver {
        groups.truncate(input.req.limit);
    }

    let mut needed_sids: BTreeSet<u32> = BTreeSet::new();
    for g in &groups {
        needed_sids.insert(g.root_sid);
        let members_iter = if input.has_stale_rules_ver {
            &g.members[..]
        } else {
            &g.members[..g.members.len().min(GROUP_HITS)]
        };
        for m in members_iter {
            needed_sids.insert(m.key.sid);
        }
    }
    let session_meta = load_session_metas(r, &needed_sids)?;
    let compact_groups = groups
        .into_iter()
        .map(|g| CompactResolvedGroup {
            root_sid: g.root_sid,
            newest: g.newest,
            best_rank: g.best_rank,
            member_indices: g.members.into_iter().map(|m| m.idx).collect(),
        })
        .collect();
    Ok(ResolveGroupsOutput {
        session_meta,
        picks: CompactProjectionPlan::Sessions {
            limit: input.req.limit,
            groups: compact_groups,
        },
    })
}

pub fn resolve_groups(
    r: &dyn MetaRead,
    plan: &SearchPlan,
    window: &CandidateWindow,
) -> CoreResult<(GroupResolution, ProjectionPlan)> {
    let input = ResolveGroupsInput::from_plan_window(plan, window);
    resolve_groups_compact(r, &input)?.materialize(window)
}

// ============================================================================
// Stage 5: finalize_search & Snippets
// ============================================================================

pub fn render_snippet(raw: &str) -> String {
    escape_html(raw)
        .replace(MARK_START, "<mark>")
        .replace(MARK_END, "</mark>")
}

/// Builds a 24-token (`SNIPPET_TOKENS`) marked snippet matching SQLite FTS5's `snippet(..., 24)`.
pub fn build_snippet(
    text: &str,
    tokens: &[Token],
    q: &ParsedQuery,
    max_tokens: usize,
) -> String {
    if text.is_empty() {
        return String::new();
    }
    if tokens.is_empty() {
        return text.to_owned();
    }

    // Collect matched phrase instances: (phrase_idx, start_pos, end_pos_inclusive).
    let mut instances: Vec<(usize, u32, u32)> = Vec::new();
    for (pi, clause) in q.clauses.iter().enumerate() {
        if clause.is_unsatisfiable || clause.tokens.is_empty() {
            continue;
        }
        let m = clause.tokens.len();
        if tokens.len() < m {
            continue;
        }
        for i in 0..=(tokens.len() - m) {
            if match_clause_at(clause, tokens, i) {
                let base = tokens[i].pos;
                instances.push((pi, base, base + (m as u32) - 1));
            }
        }
    }

    let n_doc = tokens.len();
    let n_tok = max_tokens.clamp(1, 64);

    // Sentence starts (matching fts5SentenceFinderCb).
    let bytes = text.as_bytes();
    let mut sentence_starts = vec![0usize];
    for (pos_idx, tok) in tokens.iter().enumerate().skip(1) {
        let s = tok.byte_range.start as usize;
        let mut i = s;
        while i > 0 && matches!(bytes[i - 1], b' ' | b'\t' | b'\n' | b'\r') {
            i -= 1;
        }
        if i < s && i > 0 && matches!(bytes[i - 1], b'.' | b':') {
            sentence_starts.push(pos_idx);
        }
    }

    // Sort matched phrase instances by `(start_pos, end_pos, phrase_idx)` so window scoring
    // runs in strictly `O(H log H)` via monotonic two-pointer sliding windows + hoisted
    // `sentence_starts` cursor (never `O(H^2)` on dense documents).
    instances.sort_unstable_by_key(|&(pi, sp, ep)| (sp, ep, pi));

    let mut best_start = 0usize;
    let mut best_score = -1i64;
    let n_phrase = q.clauses.len().max(1);

    struct SnippetWindow {
        left: usize,
        right: usize,
        counts: Vec<u32>,
        score: i64,
        /// Monotonic decreasing deque of `(instance_idx, ep_inclusive + 1)` inside `[left..right)`.
        max_ep: VecDeque<(usize, usize)>,
    }

    impl SnippetWindow {
        fn new(n_phrase: usize) -> Self {
            Self {
                left: 0,
                right: 0,
                counts: vec![0u32; n_phrase],
                score: 0,
                max_ep: VecDeque::new(),
            }
        }

        fn advance_to(
            &mut self,
            instances: &[(usize, u32, u32)],
            start_pos: usize,
            n_tok: usize,
        ) -> (i64, Option<(usize, usize)>) {
            let end_pos = start_pos.saturating_add(n_tok);
            while self.right < instances.len() && (instances[self.right].1 as usize) < end_pos {
                let (pi, _, ep) = instances[self.right];
                if self.counts[pi] == 0 {
                    self.score += 1000;
                } else {
                    self.score += 1;
                }
                self.counts[pi] += 1;
                let ep_excl = ep as usize + 1;
                while self.max_ep.back().is_some_and(|&(_, v)| v <= ep_excl) {
                    self.max_ep.pop_back();
                }
                self.max_ep.push_back((self.right, ep_excl));
                self.right += 1;
            }
            while self.left < self.right && (instances[self.left].1 as usize) < start_pos {
                let (pi, _, _) = instances[self.left];
                self.counts[pi] -= 1;
                if self.counts[pi] == 0 {
                    self.score -= 1000;
                } else {
                    self.score -= 1;
                }
                if self.max_ep.front().is_some_and(|&(idx, _)| idx == self.left) {
                    self.max_ep.pop_front();
                }
                self.left += 1;
            }
            let span = (self.left < self.right).then(|| {
                let first = instances[self.left].1 as usize;
                let last = self.max_ep.front().map_or(first, |&(_, v)| v);
                (first, last)
            });
            (self.score, span)
        }
    }

    let mut hit_win = SnippetWindow::new(n_phrase);
    let mut sent_win = SnippetWindow::new(n_phrase);
    let mut sent_idx = 0usize;
    let mut prev_sp = None::<usize>;
    let mut prev_sent = None::<usize>;

    for &(_, sp, _) in &instances {
        let sp_u = sp as usize;
        if prev_sp == Some(sp_u) {
            continue;
        }
        prev_sp = Some(sp_u);

        let (sc, span) = hit_win.advance_to(&instances, sp_u, n_tok);
        let adj = if let Some((first, last)) = span {
            let span_len = last.saturating_sub(first);
            let mut a = first as isize - ((n_tok as isize - span_len as isize) / 2);
            if a + n_tok as isize > n_doc as isize {
                a = n_doc as isize - n_tok as isize;
            }
            a.max(0) as usize
        } else {
            sp_u
        };
        if sc > best_score {
            best_score = sc;
            best_start = adj;
        }

        if n_doc > n_tok {
            while sent_idx + 1 < sentence_starts.len() && sentence_starts[sent_idx + 1] <= sp_u {
                sent_idx += 1;
            }
            let sent_start = sentence_starts[sent_idx];
            if sent_start < sp_u && prev_sent != Some(sent_start) {
                prev_sent = Some(sent_start);
                let (mut ssc, _) = sent_win.advance_to(&instances, sent_start, n_tok);
                ssc += if sent_start == 0 { 120 } else { 100 };
                if ssc > best_score {
                    best_score = ssc;
                    best_start = sent_start;
                }
            }
        }
    }

    let win_end = (best_start + n_tok).min(n_doc);
    let win_byte_start = if best_start == 0 {
        0
    } else {
        tokens[best_start].byte_range.start as usize
    };
    let win_byte_end = if win_end == n_doc {
        text.len()
    } else {
        tokens[win_end - 1].byte_range.end as usize
    };

    // Merge overlapping/adjacent matched token byte ranges inside [win_byte_start .. win_byte_end].
    let mut mark_ranges: Vec<Range<usize>> = Vec::new();
    for &(_, sp, ep) in &instances {
        let sp_u = sp as usize;
        let ep_u = ep as usize;
        if ep_u < best_start || sp_u >= win_end {
            continue;
        }
        let cs = sp_u.max(best_start);
        let ce = ep_u.min(win_end - 1);
        let b_start = tokens[cs].byte_range.start as usize;
        let b_end = tokens[ce].byte_range.end as usize;
        mark_ranges.push(b_start..b_end);
    }
    mark_ranges.sort_by_key(|r| (r.start, r.end));
    let mut merged: Vec<Range<usize>> = Vec::new();
    for r in mark_ranges {
        if let Some(last) = merged.last_mut()
            && r.start <= last.end
        {
            last.end = last.end.max(r.end);
        } else {
            merged.push(r);
        }
    }

    let mut out = String::new();
    if best_start > 0 {
        out.push('…');
    }
    let mut cur = win_byte_start;
    for r in merged {
        let rs = r.start.max(cur).min(win_byte_end);
        let re = r.end.max(rs).min(win_byte_end);
        if rs > cur {
            out.push_str(&text[cur..rs]);
        }
        if re > rs {
            out.push(MARK_START);
            out.push_str(&text[rs..re]);
            out.push(MARK_END);
        }
        cur = re;
    }
    if cur < win_byte_end {
        out.push_str(&text[cur..win_byte_end]);
    }
    if win_end < n_doc {
        out.push('…');
    }
    out
}

/// Scrubs displayed titles & snippets in one `redact::Scope` (`read/search.rs:296-319`).
fn scrub_response<'a>(
    titles: impl IntoIterator<Item = &'a mut String>,
    hits: impl IntoIterator<Item = &'a mut Hit>,
) -> CoreResult<()> {
    let mut hits: Vec<_> = hits.into_iter().collect();
    let marked: Vec<String> = hits
        .iter_mut()
        .map(|hit| {
            let raw = std::mem::take(&mut hit.snippet);
            hit.snippet = raw.replace([MARK_START, MARK_END], "");
            raw
        })
        .collect();
    let mut scope = PikaScope::new();
    for title in titles {
        scope.cut_text(title, TITLE_CHARS);
    }
    for hit in &mut hits {
        scope.cut_text(&mut hit.session_title, TITLE_CHARS);
        scope.text(&mut hit.snippet);
    }
    // Response-scoped, fail-closed (`RFC-009` §3.3): nothing is rendered on overflow.
    scope.finish()?;
    for (hit, marked) in hits.into_iter().zip(marked) {
        hit.snippet = if hit.snippet == marked.replace([MARK_START, MARK_END], "") {
            render_snippet(&marked)
        } else {
            escape_html(&hit.snippet)
        };
    }
    Ok(())
}

fn make_hit(entry: ProjectedEntry, meta: Option<&SessionMeta>) -> Hit {
    let (session_id, session_title) = meta
        .map(|m| (m.id.clone(), m.title.clone()))
        .unwrap_or_else(|| (format!("sid:{}", entry.sid), String::new()));
    Hit {
        session_id,
        session_title,
        seq: i64::from(entry.key.seq),
        entry_id: entry.entry_id,
        kind: entry.kind.as_str().to_owned(),
        snippet: entry.marked_snippet,
        at: Some(format_iso_ms(entry.key.at_ms)),
        key: entry.key,
    }
}

pub fn finalize_search(
    plan: &SearchPlan,
    groups: &GroupResolution,
    projected: ProjectedHits,
) -> CoreResult<SearchResults> {
    match projected {
        ProjectedHits::Entries {
            hits,
            has_more,
            need_backfill_cursor: _,
        } => {
            let mut items: Vec<Hit> = hits
                .into_iter()
                .map(|e| {
                    let meta = groups.session_meta.get(&e.sid);
                    make_hit(e, meta)
                })
                .collect();
            let next_cursor = if has_more && plan.req.sort == SortOrder::Newest {
                items.last().map(|h| encode_cursor(h.key))
            } else {
                None
            };
            scrub_response(std::iter::empty(), items.iter_mut())?;
            Ok(SearchResults::Entries(SearchPage { items, next_cursor }))
        }
        ProjectedHits::Sessions { groups: pgroups } => {
            let mut items = Vec::with_capacity(pgroups.len());
            for g in pgroups {
                let Some(root_meta) = groups.session_meta.get(&g.root_sid) else {
                    continue;
                };
                let hits: Vec<Hit> = g
                    .hits
                    .into_iter()
                    .map(|e| {
                        let meta = groups.session_meta.get(&e.sid);
                        make_hit(e, meta)
                    })
                    .collect();
                let last_at = (root_meta.entry_count > 0 && root_meta.last_at != 0)
                    .then(|| format_iso_ms(root_meta.last_at));
                items.push(SessionMatches {
                    session_id: root_meta.id.clone(),
                    session_title: root_meta.title.clone(),
                    project: root_meta.project.clone().filter(|p| !p.is_empty()),
                    last_at,
                    matches: g.matches,
                    hits,
                });
            }
            let mut titles = Vec::with_capacity(items.len());
            let mut all_hits = Vec::new();
            for item in &mut items {
                titles.push(&mut item.session_title);
                all_hits.extend(item.hits.iter_mut());
            }
            scrub_response(titles, all_hits)?;
            Ok(SearchResults::Sessions(SearchPage {
                items,
                next_cursor: None,
            }))
        }
    }
}

#[inline]
fn downcast_core_err(e: anyhow::Error) -> CoreError {
    e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal)
}

async fn should_retry_missing_index_obj<C: SearchCatalog>(
    catalog: &C,
    plan_rev: u64,
    attempts: usize,
    err: &CoreError,
) -> bool {
    attempts < 4
        && matches!(err, CoreError::ServiceUnavailable(msg) if msg.starts_with("search index object missing:"))
        && catalog
            .current_catalog_rev()
            .await
            .ok()
            .is_some_and(|cur| cur != plan_rev)
}

struct MetaSearchCatalog<'a, M: crate::traits::Meta> {
    cfg: &'a EngineConfig,
    meta: &'a M,
    clock: &'a dyn Clock,
    uid: &'a str,
}

impl<M: crate::traits::Meta> SearchCatalog for MetaSearchCatalog<'_, M> {
    async fn begin_search(&self, req: &SearchRequest, q: &ParsedQuery) -> CoreResult<SearchPlan> {
        self.meta
            .read(|r| Ok(begin_search(r, self.cfg, self.clock, self.uid, req, Some(q))?))
            .map_err(downcast_core_err)
    }

    async fn resolve_groups(&self, input: &ResolveGroupsInput) -> CoreResult<ResolveGroupsOutput> {
        self.meta
            .read(|r| Ok(resolve_groups_compact(r, input)?))
            .map_err(downcast_core_err)
    }

    async fn load_session_metas(
        &self,
        sids: &BTreeSet<u32>,
    ) -> CoreResult<HashMap<u32, SessionMeta>> {
        self.meta
            .read(|r| Ok(load_session_metas(r, sids)?))
            .map_err(downcast_core_err)
    }

    async fn current_catalog_rev(&self) -> CoreResult<u64> {
        self.meta
            .read(|r| Ok(catalog::get_u64_setting(r, SETTING_CATALOG_REV)?.unwrap_or(0)))
            .map_err(downcast_core_err)
    }
}

/// End-to-end 5-stage `ObjectSearchIndex` pipeline parameterized over [`SearchCatalog`],
/// returning `(SearchResults, r2_collect_ms, r2_project_ms)`.
/// Runs identically on native `pika-server` and split-RPC Cloudflare `EdgeWorker`:
/// - `catalog_rev` retry from `begin_search` (`RFC-001` §1.2.4)
/// - `sort=newest` stale-`rules_ver` `.pdc` drop backfill loop bounded by `cfg.max_pdc_fetches`
/// - Full multi-term BM25, `.ppos` phrases, `group=session`, `cur:` cursors, `.pdc` sibling redaction.
#[allow(clippy::too_many_arguments)]
pub async fn run_search_with_catalog<C: SearchCatalog, O: Objects, Z: ZstdCodec>(
    cfg: &EngineConfig,
    catalog: &C,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    params: &SearchRequestParams<'_>,
) -> CoreResult<(SearchResults, f64, f64)> {
    let base_req = parse_search_request(params)?;
    let parsed_q = base_req
        .q
        .as_deref()
        .and_then(|q| crate::tokenizer::parse_search_query(q, base_req.prefix));

    let Some(q) = parsed_q else {
        let empty = match base_req.group {
            GroupMode::Entry => SearchResults::Entries(SearchPage {
                items: Vec::new(),
                next_cursor: None,
            }),
            GroupMode::Session => SearchResults::Sessions(SearchPage {
                items: Vec::new(),
                next_cursor: None,
            }),
        };
        return Ok((empty, 0.0, 0.0));
    };

    let idx = ObjectSearchIndex::new(objs, codec);
    let mut r2_collect_ms = 0.0f64;
    let mut r2_project_ms = 0.0f64;

    let mut attempts = 0;
    'retry: loop {
        attempts += 1;
        let mut req = base_req.clone();
        let mut acc_entries: Vec<ProjectedEntry> = Vec::new();
        let mut last_plan: Option<SearchPlan> = None;
        let mut last_groups: Option<GroupResolution> = None;
        let mut total_pdc_fetches = 0usize;

        let res = 'backfill: loop {
            let mut plan = catalog.begin_search(&req, &q).await?;
            plan.max_pdc_fetches = cfg.max_pdc_fetches.saturating_sub(total_pdc_fetches);
            let t0 = clock.now_ms();
            let window = match idx.collect(&plan, &q).await {
                Ok(w) => {
                    r2_collect_ms += clock.now_ms().saturating_sub(t0) as f64;
                    w
                }
                Err(e) if should_retry_missing_index_obj(catalog, plan.catalog_rev, attempts, &e).await => {
                    continue 'retry;
                }
                Err(e) => return Err(e),
            };
            let resolve_in = ResolveGroupsInput::from_plan_window(&plan, &window);
            let (groups, mut picks) = match catalog.resolve_groups(&resolve_in).await {
                Ok(out) => out.materialize(&window)?,
                Err(CoreError::CatalogRevConflict(_)) if attempts < 4 => continue 'retry,
                Err(e) => return Err(e),
            };
            if let ProjectionPlan::Entries { ref mut limit, .. } = picks {
                *limit = base_req.limit.saturating_sub(acc_entries.len());
            }
            let t1 = clock.now_ms();
            let (projected, round_fetches) = match idx.project_with_fetches(&plan, &q, &picks).await
            {
                Ok(v) => {
                    r2_project_ms += clock.now_ms().saturating_sub(t1) as f64;
                    v
                }
                Err(e) if should_retry_missing_index_obj(catalog, plan.catalog_rev, attempts, &e).await => {
                    continue 'retry;
                }
                Err(e) => return Err(e),
            };
            total_pdc_fetches = total_pdc_fetches.saturating_add(round_fetches);
            match projected {
                ProjectedHits::Entries {
                    mut hits,
                    has_more,
                    need_backfill_cursor,
                } => {
                    acc_entries.append(&mut hits);
                    if acc_entries.len() <= base_req.limit
                        && let Some(next_cur) = need_backfill_cursor
                    {
                        if total_pdc_fetches >= cfg.max_pdc_fetches && plan.has_stale_rules_ver {
                            return Err(CoreError::ServiceUnavailable(
                                "max_pdc_fetches exceeded during stale rules_ver backfill".into(),
                            ));
                        }
                        req.cursor = Some(next_cur);
                        last_plan = Some(plan);
                        last_groups = Some(groups);
                        continue 'backfill;
                    }
                    let mut final_groups = last_groups.unwrap_or(groups);
                    let missing_sids: BTreeSet<u32> = acc_entries
                        .iter()
                        .map(|e| e.sid)
                        .filter(|s| !final_groups.session_meta.contains_key(s))
                        .collect();
                    if !missing_sids.is_empty() {
                        let extra = catalog.load_session_metas(&missing_sids).await?;
                        final_groups.session_meta.extend(extra);
                    }
                    let final_has_more = has_more || acc_entries.len() > base_req.limit;
                    acc_entries.truncate(base_req.limit);
                    let final_plan = last_plan.unwrap_or(plan);
                    break 'backfill finalize_search(
                        &final_plan,
                        &final_groups,
                        ProjectedHits::Entries {
                            hits: acc_entries,
                            has_more: final_has_more,
                            need_backfill_cursor: None,
                        },
                    )?;
                }
                ProjectedHits::Sessions { groups: pgroups } => {
                    break 'backfill finalize_search(
                        &plan,
                        &groups,
                        ProjectedHits::Sessions { groups: pgroups },
                    )?;
                }
            }
        };
        return Ok((res, r2_collect_ms, r2_project_ms));
    }
}

/// Convenience end-to-end native search runner over `&M` (`Meta`).
pub async fn run_search<M: crate::traits::Meta, O: Objects, Z: ZstdCodec>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    uid: &str,
    params: &SearchRequestParams<'_>,
) -> CoreResult<SearchResults> {
    let cat = MetaSearchCatalog {
        cfg,
        meta,
        clock,
        uid,
    };
    let (res, _, _) = run_search_with_catalog(cfg, &cat, objs, codec, clock, params).await?;
    Ok(res)
}
