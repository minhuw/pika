//! Search split RPC (`/__internal/search-plan`) and EdgeWorker R2 `.pix/.pdc` compact scan.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use pika_core::mem_cap::MemOpClass;
use pika_core::read_pin::ReadScope;
use pika_core::search_index::codec::{PdcReader, PixReader};
use pika_core::search_index::pipeline::{
    SearchRequestParams, begin_search, build_snippet, parse_search_request,
};
use pika_core::search_seam::DocKey;
use pika_core::traits::{Clock, Meta, MetaRead, Objects, QueryTag, SqlReadTagExt, ZstdCodec};
use pika_core::{CoreResult, EngineConfig};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::platform::IsolateCaps;

use super::DO_MAX_SQL_LIMIT;
use super::common::downcast_core_err;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPlanRpcReq {
    pub uid: String,
    pub scope: ReadScope,
    pub q: Option<String>,
    pub prefix: Option<String>,
    pub sort: Option<String>,
    pub group: Option<String>,
    pub exclude: Option<String>,
    pub device: Option<String>,
    pub project: Option<String>,
    #[serde(default)]
    pub project_key: Option<String>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSplitRefDto {
    pub id: String,
    pub pix_key: String,
    pub ppos_key: String,
    pub pdc_key: String,
    pub docs: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotDocCompactDto {
    pub sid: u32,
    pub seq: u32,
    pub part: u16,
    pub ts_ms: i64,
    pub kind: String,
    pub entry_id: Option<String>,
    pub text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSessionBriefDto {
    pub sid: u32,
    pub id: String,
    pub title: String,
    pub project: Option<String>,
    pub device: String,
    pub device_name: String,
    pub last_at: i64,
    pub entry_count: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPlanCompactDto {
    pub uid: String,
    pub query: String,
    pub terms: Vec<String>,
    pub prefix: bool,
    pub limit: usize,
    pub catalog_rev: u64,
    pub allowed_sids: Vec<u32>,
    pub dead_upto: Vec<(u32, u32)>,
    pub splits: Vec<SearchSplitRefDto>,
    pub hot_docs: Vec<HotDocCompactDto>,
    pub sessions: Vec<SearchSessionBriefDto>,
}

/// Acquires a `< 128 KiB` `SearchPlanCompactDto` inside `PikaDO` (ZERO R2 I/O, `LIMIT <= 500`).
pub fn do_search_plan<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    req: &SearchPlanRpcReq,
) -> CoreResult<Option<SearchPlanCompactDto>> {
    let search_scope = match req.scope {
        ReadScope::Owner => pika_core::search_index::ReadScope::Owner,
        ReadScope::Public => pika_core::search_index::ReadScope::Public,
        ReadScope::Agent => pika_core::search_index::ReadScope::Agent,
    };
    let params = SearchRequestParams {
        scope: search_scope,
        q: req.q.as_deref(),
        prefix: req.prefix.as_deref(),
        sort: req.sort.as_deref(),
        group: req.group.as_deref(),
        exclude: req.exclude.as_deref(),
        exclude_hidden: req.scope == ReadScope::Public,
        device: req.device.as_deref(),
        project: req.project.as_deref(),
        project_key: req.project_key.as_deref(),
        limit: req.limit.and_then(|v| i64::try_from(v).ok()),
        cursor: req.cursor.as_deref(),
    };
    let parsed_req = parse_search_request(&params)?;
    let parsed_q = parsed_req
        .q
        .as_deref()
        .and_then(|q| pika_core::tokenizer::parse_search_query(q, parsed_req.prefix));
    let Some(q) = parsed_q else {
        return Ok(None);
    };

    let terms: Vec<String> = q
        .clauses
        .iter()
        .flat_map(|c| {
            c.tokens
                .iter()
                .filter_map(|t| String::from_utf8(t.term.clone()).ok())
        })
        .collect();
    if terms.is_empty() {
        return Ok(None);
    }

    let uid_owned = req.uid.clone();
    let plan_dto = meta
        .read(|r| {
            let rt = r.tagged(QueryTag::SearchBegin);
            let plan = begin_search(&rt, engine_cfg, clock, &uid_owned, &parsed_req, Some(&q))?;
            let allowed_sids: Vec<u32> = plan.allowed_sids.iter().take(DO_MAX_SQL_LIMIT).collect();
            let dead_upto: Vec<(u32, u32)> = plan
                .dead_upto
                .iter()
                .take(DO_MAX_SQL_LIMIT)
                .map(|(&k, &v)| (k, v))
                .collect();
            let splits: Vec<SearchSplitRefDto> = plan
                .active_segments
                .iter()
                .take(DO_MAX_SQL_LIMIT)
                .map(|s| SearchSplitRefDto {
                    id: s.id.clone(),
                    pix_key: format!("u/{uid_owned}/idx/{}.pix", s.id),
                    ppos_key: format!("u/{uid_owned}/idx/{}.ppos", s.id),
                    pdc_key: format!("u/{uid_owned}/idx/{}.pdc", s.id),
                    docs: s.docs,
                })
                .collect();
            let hot_docs: Vec<HotDocCompactDto> = plan
                .hot_docs
                .iter()
                .take(128)
                .map(|h| HotDocCompactDto {
                    sid: h.key.sid,
                    seq: h.key.seq,
                    part: h.key.part,
                    ts_ms: h.key.at_ms,
                    kind: h.kind.as_str().to_owned(),
                    entry_id: h.entry_id.clone(),
                    text: h.text.chars().take(256).collect(),
                })
                .collect();

            let mut dev_names: HashMap<String, String> = HashMap::new();
            for nr in rt.query("SELECT id, name FROM nodes LIMIT 500", &[])? {
                dev_names.insert(nr.get_str(0)?.to_owned(), nr.get_str(1)?.to_owned());
            }
            let mut sessions = Vec::new();
            for row in rt.query(
                "SELECT sid, id, title, project, device, last_at, entry_count
                 FROM sessions
                 ORDER BY last_at DESC
                 LIMIT 500",
                &[],
            )? {
                let sid = row.get_u32(0)?;
                if !plan.allowed_sids.contains(sid) {
                    continue;
                }
                let device = row.get_str(4)?.to_owned();
                let device_name = dev_names
                    .get(&device)
                    .cloned()
                    .unwrap_or_else(|| device.clone());
                sessions.push(SearchSessionBriefDto {
                    sid,
                    id: row.get_str(1)?.to_owned(),
                    title: row.get_str(2)?.to_owned(),
                    project: row.get_opt_str(3)?.map(str::to_owned),
                    device,
                    device_name,
                    last_at: row.get_i64(5)?,
                    entry_count: row.get_i64(6)?,
                });
            }

            Ok(SearchPlanCompactDto {
                uid: req.uid.clone(),
                query: parsed_req.q.unwrap_or_default(),
                terms,
                prefix: parsed_req.prefix,
                limit: parsed_req.limit.min(100),
                catalog_rev: plan.catalog_rev,
                allowed_sids,
                dead_upto,
                splits,
                hot_docs,
                sessions,
            })
        })
        .map_err(downcast_core_err)?;

    Ok(Some(plan_dto))
}

fn build_search_hit_item(
    sm: &SearchSessionBriefDto,
    seq: u32,
    kind: &str,
    entry_id: Option<&str>,
    ts_ms: i64,
    text: &str,
    parsed_q: Option<&pika_core::tokenizer::ParsedQuery>,
) -> Value {
    let snippet = match parsed_q {
        Some(pq) => {
            let toks = pika_core::tokenizer::tokenize(text);
            build_snippet(text, &toks, pq, 32)
        }
        None => text.chars().take(180).collect(),
    };
    json!({
        "sessionId": sm.id,
        "title": sm.title,
        "project": sm.project,
        "device": sm.device,
        "deviceName": sm.device_name,
        "seq": seq,
        "kind": kind,
        "entryId": entry_id,
        "ts": ts_ms,
        "snippet": snippet,
    })
}

/// Executes `ObjectSearchIndex` R2 Range reads (`PixReader` + `PdcReader`) inside `EdgeWorker`
/// (outside `PikaDO`), returning `(json_payload, r2_collect_ms, r2_project_ms)`.
pub async fn worker_execute_compact_search<O: Objects, Z: ZstdCodec>(
    plan: &SearchPlanCompactDto,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    caps: &IsolateCaps,
) -> CoreResult<(Value, f64, f64)> {
    let _permit = caps.try_acquire(MemOpClass::EdgeSearch)?;
    let allowed: BTreeSet<u32> = plan.allowed_sids.iter().copied().collect();
    let dead_upto: HashMap<u32, u32> = plan.dead_upto.iter().copied().collect();
    let session_map: HashMap<u32, &SearchSessionBriefDto> =
        plan.sessions.iter().map(|s| (s.sid, s)).collect();

    let mut items: Vec<Value> = Vec::new();
    let mut seen_keys: BTreeSet<(u32, u32, u16)> = BTreeSet::new();

    let parsed_q = pika_core::tokenizer::parse_search_query(&plan.query, plan.prefix);

    let t0 = clock.now_ms();
    // 1. Hot docs from DO plan (zero R2 cost)
    for h in &plan.hot_docs {
        if !allowed.contains(&h.sid)
            || dead_upto.get(&h.sid).is_some_and(|&d| h.seq <= d)
        {
            continue;
        }
        let lower = h.text.to_ascii_lowercase();
        if !plan.terms.iter().all(|t| lower.contains(&t.to_ascii_lowercase()))
            || !seen_keys.insert((h.sid, h.seq, h.part))
        {
            continue;
        }
        let Some(sm) = session_map.get(&h.sid) else {
            continue;
        };
        items.push(build_search_hit_item(
            sm,
            h.seq,
            &h.kind,
            h.entry_id.as_deref(),
            h.ts_ms,
            &h.text,
            parsed_q.as_ref(),
        ));
        if items.len() >= plan.limit {
            break;
        }
    }

    // 2. R2 split scans via PixReader + PdcReader (all R2 Range reads in EdgeWorker!)
    let mut split_picks: Vec<(String, u32, u32, u16, DocKey)> = Vec::new();
    if items.len() < plan.limit {
        for split in &plan.splits {
            let Ok(mut pix) = PixReader::open(objs, &split.pix_key).await else {
                continue;
            };
            let Some(first_term) = plan.terms.first() else {
                continue;
            };
            let lookup = if plan.prefix {
                pix.lookup_prefix(objs, first_term.as_bytes())
                    .await
                    .unwrap_or_default()
                    .into_iter()
                    .take(32)
                    .collect()
            } else {
                pix.lookup_term(objs, first_term.as_bytes())
                    .await
                    .ok()
                    .flatten()
                    .map(|m| vec![(first_term.as_bytes().to_vec(), m)])
                    .unwrap_or_default()
            };
            for (_tb, tm) in lookup {
                let Ok(postings) = pix.fetch_postings(objs, &tm.post_range).await else {
                    continue;
                };
                for (local_ord, _tf) in postings.into_iter().take(plan.limit * 2) {
                    let Ok(dm) = pix.get_doc_meta(objs, local_ord).await else {
                        continue;
                    };
                    let dk = dm.doc_key();
                    if !allowed.contains(&dk.sid)
                        || dead_upto.get(&dk.sid).is_some_and(|&d| dk.seq <= d)
                        || !seen_keys.insert((dk.sid, dk.seq, dk.part))
                    {
                        continue;
                    }
                    split_picks.push((
                        split.pdc_key.clone(),
                        local_ord,
                        dm.pdc_block,
                        dm.pdc_slot,
                        dk,
                    ));
                    if items.len() + split_picks.len() >= plan.limit {
                        break;
                    }
                }
            }
            if items.len() + split_picks.len() >= plan.limit {
                break;
            }
        }
    }
    let r2_collect_ms = clock.now_ms().saturating_sub(t0) as f64;

    let t1 = clock.now_ms();
    let mut by_pdc: BTreeMap<String, Vec<(u32, u16, DocKey)>> = BTreeMap::new();
    for (pdc_key, _ord, block, slot, dk) in split_picks {
        by_pdc.entry(pdc_key).or_default().push((block, slot, dk));
    }
    for (pdc_key, picks) in by_pdc {
        let Ok(pdc) = PdcReader::open(objs, &pdc_key).await else {
            continue;
        };
        let block_ids: BTreeSet<u32> = picks.iter().map(|(b, _, _)| *b).collect();
        let mut frames: HashMap<u32, Vec<pika_core::search_index::codec::PdcDoc>> = HashMap::new();
        for blk in block_ids {
            if let Ok(decoded) = pdc.read_frames(objs, codec, blk, blk).await {
                frames.extend(decoded);
            }
        }
        for (block, slot, dk) in picks {
            let Some(doc) = frames.get(&block).and_then(|docs| docs.get(slot as usize)) else {
                continue;
            };
            let Some(sm) = session_map.get(&dk.sid) else {
                continue;
            };
            items.push(build_search_hit_item(
                sm,
                dk.seq,
                doc.kind.as_str(),
                doc.entry_id.as_deref(),
                dk.at_ms,
                &doc.text,
                parsed_q.as_ref(),
            ));
            if items.len() >= plan.limit {
                break;
            }
        }
    }
    let r2_project_ms = clock.now_ms().saturating_sub(t1) as f64;

    Ok((
        json!({ "items": items, "nextCursor": Value::Null }),
        r2_collect_ms,
        r2_project_ms,
    ))
}
