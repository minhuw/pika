//! Real `RFC-003` `ObjectSearchIndex` split RPCs (`/__internal/search-plan` and
//! `/__internal/search-resolve`) driving the full 5-stage `pipeline.rs` (`begin_search`,
//! `collect`, `resolve_groups_compact`, `project`, `finalize_search`) across `PikaDO` + `EdgeWorker`.

use std::collections::{BTreeSet, HashMap};
use std::io::{self, Write};

use pika_core::catalog::{self, SETTING_CATALOG_REV};
use pika_core::mem_cap::MemOpClass;
use pika_core::read_pin::ReadScope;
use pika_core::redact::scrub_content;
use pika_core::search_index::ReadScope as SearchScope;
use pika_core::search_index::pipeline::{
    ResolveGroupsInput, ResolveGroupsOutput, SearchCatalog, SearchPlan, SearchRequest,
    SearchRequestParams, SessionMeta, begin_search, is_search_busy, load_session_metas,
    resolve_groups_compact, run_search_with_catalog,
};
use pika_core::tokenizer::ParsedQuery;
use pika_core::traits::{Clock, Meta, MetaReadExt, Objects, QueryTag, SqlReadTagExt, ZstdCodec};
use pika_core::{CoreError, CoreResult, EngineConfig};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::platform::IsolateCaps;

use super::common::downcast_core_err;

/// Hard serialized JSON ceiling on `POST /__internal/search-plan` (`3 MiB < 4 MiB` RPC cap,
/// `RFC-009` §6.1 `4A.2`).
pub const DO_MAX_SEARCH_PLAN_RPC_BYTES: usize = 3 * 1024 * 1024;

struct CountingWriter(usize);

impl Write for CountingWriter {
    #[inline]
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        Ok(buf.len())
    }

    #[inline]
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Budgeted outcome of `POST /__internal/search-plan` inside `PikaDO` (`RFC-009` §6.1 `4A.2`):
/// - `Plan`: fits within `DO_MAX_SEARCH_PLAN_RPC_BYTES` (`3 MiB`).
/// - `BusySearch`: `search_hot` overflowed (or plan `> 3 MiB` while `search_hot` is non-empty);
///   `PikaDO` should set `SETTING_SEARCH_BUSY_FLUSH`, enqueue `FlushHot`, schedule alarm, and return `503 SearchBusy`.
/// - `CompactRequired`: `search_hot` is EMPTY yet `active_segments` + tombstones exceed `3 MiB`;
///   `PikaDO` should enqueue `CompactSplits`, schedule alarm, and return `503 service_unavailable`
///   (never entering a no-op `FlushHot` loop!).
#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug)]
pub enum SearchPlanRpcOutcome {
    Plan(SearchPlan),
    BusySearch,
    CompactRequired,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPlanRpcReq {
    pub uid: String,
    pub req: SearchRequest,
    pub q: ParsedQuery,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum SearchResolveRpcReq {
    ResolveGroups(ResolveGroupsInput),
    LoadSessionMetas { sids: BTreeSet<u32> },
    CatalogRev,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
pub enum SearchResolveRpcResp {
    Resolved(ResolveGroupsOutput),
    SessionMetas(Vec<(u32, SessionMeta)>),
    CatalogRev(u64),
}

/// Stage 1 inside `PikaDO` (`POST /__internal/search-plan`, ZERO R2 I/O) with exact
/// `DO_MAX_SEARCH_PLAN_RPC_BYTES` (`3 MiB`) budget enforcement and empty-hot `CompactSplits`
/// classification (`RFC-009` §6.1 `4A.2`).
pub fn do_search_plan_budgeted<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    rpc: &SearchPlanRpcReq,
) -> CoreResult<SearchPlanRpcOutcome> {
    do_search_plan_budgeted_with_limit(
        engine_cfg,
        meta,
        clock,
        rpc,
        DO_MAX_SEARCH_PLAN_RPC_BYTES,
    )
}

/// Configurable-limit helper for [`do_search_plan_budgeted`] (also used by unit/integration tests).
pub fn do_search_plan_budgeted_with_limit<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    rpc: &SearchPlanRpcReq,
    max_plan_bytes: usize,
) -> CoreResult<SearchPlanRpcOutcome> {
    meta.read(|r| {
        let rt = r.tagged(QueryTag::SearchBegin);
        match begin_search(&rt, engine_cfg, clock, &rpc.uid, &rpc.req, Some(&rpc.q)) {
            Ok(plan) => {
                let mut cw = CountingWriter(0);
                serde_json::to_writer(&mut cw, &plan)
                    .map_err(|e| anyhow::Error::new(CoreError::Internal(e.into())))?;
                if cw.0 <= max_plan_bytes {
                    Ok(SearchPlanRpcOutcome::Plan(plan))
                } else {
                    let has_hot = rt.exists("SELECT 1 FROM search_hot LIMIT 1", &[])?;
                    if has_hot {
                        Ok(SearchPlanRpcOutcome::BusySearch)
                    } else {
                        Ok(SearchPlanRpcOutcome::CompactRequired)
                    }
                }
            }
            Err(e) if is_search_busy(&e) => Ok(SearchPlanRpcOutcome::BusySearch),
            Err(e) => Err(anyhow::Error::new(e)),
        }
    })
    .map_err(downcast_core_err)
}

/// Stage 1 inside `PikaDO` (`POST /__internal/search-plan`, ZERO R2 I/O):
/// enforces `DO_MAX_SEARCH_PLAN_RPC_BYTES` (`3 MiB`) and returns `SearchBusy` ONLY when
/// `search_hot` is non-empty (otherwise returns non-`SearchBusy` `ServiceUnavailable`).
pub fn do_search_plan<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    rpc: &SearchPlanRpcReq,
) -> CoreResult<SearchPlan> {
    match do_search_plan_budgeted(engine_cfg, meta, clock, rpc)? {
        SearchPlanRpcOutcome::Plan(plan) => Ok(plan),
        SearchPlanRpcOutcome::BusySearch => Err(CoreError::ServiceUnavailable(
            "SearchBusy: search plan budget exceeded, flush scheduled".into(),
        )),
        SearchPlanRpcOutcome::CompactRequired => Err(CoreError::ServiceUnavailable(
            "search plan exceeds 3 MiB RPC budget with empty search_hot; compaction scheduled"
                .into(),
        )),
    }
}

/// Stage 3 & metadata follow-up inside `PikaDO` (`POST /__internal/search-resolve`, ZERO R2 I/O):
/// runs `resolve_groups_compact`, `load_session_metas`, or `catalog_rev` check.
pub fn do_search_resolve<M: Meta>(
    meta: &M,
    rpc: &SearchResolveRpcReq,
) -> CoreResult<SearchResolveRpcResp> {
    meta.read(|r| {
        let rt = r.tagged(QueryTag::SearchBegin);
        match rpc {
            SearchResolveRpcReq::ResolveGroups(input) => {
                Ok(SearchResolveRpcResp::Resolved(resolve_groups_compact(&rt, input)?))
            }
            SearchResolveRpcReq::LoadSessionMetas { sids } => Ok(
                SearchResolveRpcResp::SessionMetas(load_session_metas(&rt, sids)?.into_iter().collect()),
            ),
            SearchResolveRpcReq::CatalogRev => Ok(SearchResolveRpcResp::CatalogRev(
                catalog::get_u64_setting(&rt, SETTING_CATALOG_REV)?.unwrap_or(0),
            )),
        }
    })
    .map_err(downcast_core_err)
}

/// Builds [`SearchRequestParams`] from parsed HTTP query parameters and read scope.
pub fn search_params_from_query_map<'a>(
    scope: ReadScope,
    qp: &'a HashMap<String, String>,
    limit: Option<i64>,
) -> SearchRequestParams<'a> {
    let search_scope = match scope {
        ReadScope::Owner => SearchScope::Owner,
        ReadScope::Public => SearchScope::Public,
        ReadScope::Agent => SearchScope::Agent,
    };
    SearchRequestParams {
        q: qp.get("q").map(String::as_str),
        prefix: qp.get("prefix").map(String::as_str),
        sort: qp.get("sort").map(String::as_str),
        group: qp.get("group").map(String::as_str),
        exclude: qp.get("exclude").map(String::as_str),
        device: qp.get("device").map(String::as_str),
        project: qp.get("project").map(String::as_str),
        project_key: qp.get("projectKey").map(String::as_str),
        limit,
        cursor: qp.get("cursor").map(String::as_str),
        scope: search_scope,
        exclude_hidden: scope != ReadScope::Owner,
    }
}

/// Executes the REAL `RFC-003` `ObjectSearchIndex` 5-stage pipeline inside `EdgeWorker`
/// (outside `PikaDO`) via [`SearchCatalog`], returning `(json_payload, r2_collect_ms, r2_project_ms)`.
#[allow(clippy::too_many_arguments)]
pub async fn worker_execute_search<C: SearchCatalog, O: Objects, Z: ZstdCodec>(
    cfg: &EngineConfig,
    catalog: &C,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    params: &SearchRequestParams<'_>,
) -> CoreResult<(Value, f64, f64)> {
    let _permit = caps.try_acquire(MemOpClass::EdgeSearch)?;
    let (res, r2_collect_ms, r2_project_ms) =
        run_search_with_catalog(cfg, catalog, objs, codec, clock, params).await?;
    let mut val = serde_json::to_value(&res).map_err(|e| CoreError::Internal(e.into()))?;
    if scope != ReadScope::Owner {
        scrub_content(&mut val)?;
    }
    Ok((val, r2_collect_ms, r2_project_ms))
}

/// In-process [`SearchCatalog`] routing through JSON-serialized [`do_search_plan`] and
/// [`do_search_resolve`] RPCs — verifies full wire serialization parity in native/worker tests.
pub struct LocalSplitSearchCatalog<'a, M: Meta> {
    pub engine_cfg: &'a EngineConfig,
    pub meta: &'a M,
    pub clock: &'a dyn Clock,
    pub uid: &'a str,
}

impl<M: Meta> SearchCatalog for LocalSplitSearchCatalog<'_, M> {
    async fn begin_search(&self, req: &SearchRequest, q: &ParsedQuery) -> CoreResult<SearchPlan> {
        let req_bytes = serde_json::to_vec(&SearchPlanRpcReq {
            uid: self.uid.to_owned(),
            req: req.clone(),
            q: q.clone(),
        })
        .map_err(|e| CoreError::Internal(e.into()))?;
        let wire_req: SearchPlanRpcReq =
            serde_json::from_slice(&req_bytes).map_err(|e| CoreError::Internal(e.into()))?;
        let plan = do_search_plan(self.engine_cfg, self.meta, self.clock, &wire_req)?;
        let resp_bytes = serde_json::to_vec(&plan).map_err(|e| CoreError::Internal(e.into()))?;
        serde_json::from_slice(&resp_bytes).map_err(|e| CoreError::Internal(e.into()))
    }

    async fn resolve_groups(&self, input: &ResolveGroupsInput) -> CoreResult<ResolveGroupsOutput> {
        let req_bytes = serde_json::to_vec(&SearchResolveRpcReq::ResolveGroups(input.clone()))
            .map_err(|e| CoreError::Internal(e.into()))?;
        let wire_req: SearchResolveRpcReq =
            serde_json::from_slice(&req_bytes).map_err(|e| CoreError::Internal(e.into()))?;
        let resp = do_search_resolve(self.meta, &wire_req)?;
        let resp_bytes = serde_json::to_vec(&resp).map_err(|e| CoreError::Internal(e.into()))?;
        match serde_json::from_slice::<SearchResolveRpcResp>(&resp_bytes)
            .map_err(|e| CoreError::Internal(e.into()))?
        {
            SearchResolveRpcResp::Resolved(out) => Ok(out),
            _ => Err(CoreError::Internal(anyhow::anyhow!(
                "unexpected search-resolve response variant"
            ))),
        }
    }

    async fn load_session_metas(
        &self,
        sids: &BTreeSet<u32>,
    ) -> CoreResult<HashMap<u32, SessionMeta>> {
        let req_bytes =
            serde_json::to_vec(&SearchResolveRpcReq::LoadSessionMetas { sids: sids.clone() })
                .map_err(|e| CoreError::Internal(e.into()))?;
        let wire_req: SearchResolveRpcReq =
            serde_json::from_slice(&req_bytes).map_err(|e| CoreError::Internal(e.into()))?;
        let resp = do_search_resolve(self.meta, &wire_req)?;
        let resp_bytes = serde_json::to_vec(&resp).map_err(|e| CoreError::Internal(e.into()))?;
        match serde_json::from_slice::<SearchResolveRpcResp>(&resp_bytes)
            .map_err(|e| CoreError::Internal(e.into()))?
        {
            SearchResolveRpcResp::SessionMetas(m) => Ok(m.into_iter().collect()),
            _ => Err(CoreError::Internal(anyhow::anyhow!(
                "unexpected search-resolve response variant"
            ))),
        }
    }

    async fn current_catalog_rev(&self) -> CoreResult<u64> {
        let req_bytes =
            serde_json::to_vec(&SearchResolveRpcReq::CatalogRev).map_err(|e| CoreError::Internal(e.into()))?;
        let wire_req: SearchResolveRpcReq =
            serde_json::from_slice(&req_bytes).map_err(|e| CoreError::Internal(e.into()))?;
        let resp = do_search_resolve(self.meta, &wire_req)?;
        let resp_bytes = serde_json::to_vec(&resp).map_err(|e| CoreError::Internal(e.into()))?;
        match serde_json::from_slice::<SearchResolveRpcResp>(&resp_bytes)
            .map_err(|e| CoreError::Internal(e.into()))?
        {
            SearchResolveRpcResp::CatalogRev(rev) => Ok(rev),
            _ => Err(CoreError::Internal(anyhow::anyhow!(
                "unexpected search-resolve response variant"
            ))),
        }
    }
}
