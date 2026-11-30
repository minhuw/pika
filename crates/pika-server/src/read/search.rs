//! Full-text search via `pika_core::search_index::pipeline::run_search` on `CorePool`.

use std::sync::Arc;

use pika_core::EngineConfig;
use pika_core::search_index::pipeline::{
    ReadScope as SearchScope, SearchRequestParams, SearchResults, run_search,
};

use super::ApiReadResult;
use crate::read::Params;
use crate::objects::LocalObjects;
use crate::runtime::{RealZstd, SystemClock, CorePool};
use crate::users::UserHandle;

pub async fn search_scoped(
    cfg: &EngineConfig,
    handle: &Arc<UserHandle>,
    objs: &LocalObjects,
    pool: &CorePool,
    p: &Params,
    scope: SearchScope,
) -> ApiReadResult<SearchResults> {
    let q = p.get("q").map(str::to_owned);
    let prefix = p.get("prefix").map(str::to_owned);
    let sort = p.get("sort").map(str::to_owned);
    let group = p.get("group").map(str::to_owned);
    let exclude = p.get("exclude").map(str::to_owned);
    let device = p.get("device").map(str::to_owned);
    let project = p.get("project").map(str::to_owned);
    let limit = p.int("limit")?;
    let cursor = p.get("cursor").map(str::to_owned);

    let cfg_owned = cfg.clone();
    let meta = Arc::clone(&handle.meta);
    let objs_owned = objs.clone();
    let uid = handle.uid.clone();

    let res = pool
        .run(move || async move {
            let req = SearchRequestParams {
                q: q.as_deref(),
                prefix: prefix.as_deref(),
                sort: sort.as_deref(),
                group: group.as_deref(),
                exclude: exclude.as_deref(),
                device: device.as_deref(),
                project: project.as_deref(),
                limit,
                cursor: cursor.as_deref(),
                scope,
            };
            run_search(
                &cfg_owned,
                meta.as_ref(),
                &objs_owned,
                &RealZstd,
                &SystemClock,
                &uid,
                &req,
            )
            .await
        })
        .await?;

    Ok(res?)
}
