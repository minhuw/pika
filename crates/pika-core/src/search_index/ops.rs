//! CAS `'flush'`, size-tiered `'merge'`, tombstone rewrite planning, and `<= 24 h`
//! zero-R2-read tombstone purge (`RFC-001` §1.2.2–3, `RFC-003` §4.3, §4.5).

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap};
use std::io::Write;
use std::sync::{Arc, Mutex};

use roaring::RoaringBitmap;
use serde::{Deserialize, Serialize};
use tantivy_sstable::Dictionary;

use crate::catalog::{
    self, IndexSegmentRow, ObjectIntentRow, SETTING_FLUSHED_HOT_SEQ, SETTING_TOMBSTONE_GEN,
    SearchHotRow,
};
use crate::object_writer::{BufferedObjectWriter, SlabPool};
use crate::search_seam::{DocKey, SearchKind};
use crate::traits::{
    Clock, IdGen, IntentSink, IntentUploadSink, Meta, MetaIntentSink, MetaRead, MetaReadExt,
    MetaTx, Objects, ZstdCodec,
};
use crate::util::serde_b64;
use crate::{CoreError, CoreResult, EngineConfig, index_triplet_keys, sql_params};

use super::ValidatedPdcReader;
use super::codec::{
    DictStreamCursor, DocMeta, META_PAGE_DOCS, PdcDoc, PixReader, SKIP_ENTRY_BYTES, SkipEntry,
    SplitInputDoc, SplitInputDocRef, StreamedDictSource, StreamingPdcWriter,
    StreamingTermPostingWriter, TermMeta, TermMetaSSTable, decode_ppos_block,
    decode_posting_block, decode_skip_table, finalize_pix_streaming_dict, is_doc_dead,
    stream_write_split_triplet,
};

fn downcast_core_err(err: anyhow::Error) -> CoreError {
    err.downcast::<CoreError>().unwrap_or_else(CoreError::Internal)
}

fn verify_merge_fence(
    tx: &mut dyn MetaTx,
    lease_id: &str,
    unique_ids: &[String],
    commit_now: i64,
) -> anyhow::Result<()> {
    let lease_ok = catalog::get_flush_lease(tx, lease_id)?
        .is_some_and(|l| l.kind == "merge" && l.expires_at > commit_now);
    if !lease_ok || catalog::count_index_segments_by_ids(tx, unique_ids)? != unique_ids.len() {
        return Err(CoreError::Conflict("merge CAS fence failed".into()).into());
    }
    Ok(())
}

fn retire_segment_triplets(
    tx: &mut dyn MetaTx,
    uid: &str,
    ids: &[String],
    delete_after: i64,
) -> anyhow::Result<()> {
    for old_id in ids {
        let (pix_k, ppos_k, pdc_k) = index_triplet_keys(uid, old_id);
        for k in [pix_k, ppos_k, pdc_k] {
            catalog::insert_retired_object(tx, &k, None, false, delete_after)?;
        }
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexSegmentInfo {
    pub id: String,
    pub byte_size: u64,
    pub pix_bytes: u64,
    pub ppos_bytes: u64,
    pub pdc_bytes: u64,
    pub min_key: DocKey,
    pub max_key: DocKey,
    pub docs: u32,
    pub tokens: u64,
    #[serde(with = "serde_b64::roaring_bitmap")]
    pub sid_bitmap: RoaringBitmap,
    pub rules_ver: u32,
    pub built_gen: u64,
}

impl IndexSegmentInfo {
    pub fn from_row(row: &IndexSegmentRow) -> CoreResult<Self> {
        let sid_bitmap = RoaringBitmap::deserialize_from(&row.sid_bitmap[..])
            .map_err(|e| CoreError::BadRequest(format!("invalid sid_bitmap for {}: {e}", row.id)))?;
        Ok(Self {
            id: row.id.clone(),
            byte_size: row.byte_size,
            pix_bytes: row.pix_bytes,
            ppos_bytes: row.ppos_bytes,
            pdc_bytes: row.pdc_bytes,
            min_key: DocKey::from_be_bytes(&row.min_key),
            max_key: DocKey::from_be_bytes(&row.max_key),
            docs: row.docs,
            tokens: row.tokens,
            sid_bitmap,
            rules_ver: row.rules_ver,
            built_gen: row.built_gen,
        })
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TombstoneGcStatus {
    pub oldest_tombstone_age_ms: Option<i64>,
    pub alert_over_22h: bool,
    pub rewrite_needed_ids: Vec<String>,
    pub dead_upto_count: usize,
    pub dead_doc_count: usize,
}

/// Read-only check returning `true` iff at least one `index_dead_upto` or `index_dead_doc`
/// tombstone is currently eligible for zero-R2-read purge (`RFC-009` §6.1 `4A.2`).
pub fn has_eligible_tombstone_purge(r: &dyn MetaRead, now_ms: i64) -> CoreResult<bool> {
    let dead_upto = catalog::list_dead_upto(r)?;
    let dead_doc = catalog::list_dead_doc(r)?;
    if dead_upto.is_empty() && dead_doc.is_empty() {
        return Ok(false);
    }
    let min_open_lease_gen = catalog::min_open_lease_gen(r, now_ms)?;
    let seg_rows = catalog::list_index_segments(r)?;
    let mut segs = Vec::with_capacity(seg_rows.len());
    for row in &seg_rows {
        segs.push(IndexSegmentInfo::from_row(row)?);
    }
    let is_eligible = |sid: u32, dead_gen: u64| -> bool {
        if min_open_lease_gen.is_some_and(|lg| lg < dead_gen) {
            return false;
        }
        !segs
            .iter()
            .any(|seg| seg.built_gen < dead_gen && seg.sid_bitmap.contains(sid))
    };
    Ok(dead_upto.iter().any(|d| is_eligible(d.sid, d.dead_gen))
        || dead_doc.iter().any(|d| is_eligible(d.sid, d.dead_gen)))
}

/// Zero-R2-read tombstone purge (`RFC-001` §1.2.3, `RFC-003` §4.5):
/// purges `(sid, gen)` from `index_dead_upto` / `index_dead_doc` iff:
/// 1. Zero open (unexpired) `flush_leases` (`kind IN ('flush', 'merge')`) have `lease_gen < gen`, AND
/// 2. Every `index_segments` row whose `sid_bitmap` contains `sid` has `built_gen >= gen`.
pub fn purge_eligible_tombstones(tx: &mut dyn MetaTx, now_ms: i64) -> CoreResult<usize> {
    catalog::purge_expired_flush_leases(tx, now_ms)?;
    let min_open_lease_gen = catalog::min_open_lease_gen(tx, now_ms)?;
    let seg_rows = catalog::list_index_segments(tx)?;
    let mut segs = Vec::with_capacity(seg_rows.len());
    for row in &seg_rows {
        segs.push(IndexSegmentInfo::from_row(row)?);
    }

    let is_eligible = |sid: u32, dead_gen: u64| -> bool {
        if min_open_lease_gen.is_some_and(|lg| lg < dead_gen) {
            return false;
        }
        !segs
            .iter()
            .any(|seg| seg.built_gen < dead_gen && seg.sid_bitmap.contains(sid))
    };

    let dead_upto = catalog::list_dead_upto(tx)?;
    let dead_doc = catalog::list_dead_doc(tx)?;

    let upto_sids: Vec<u32> = dead_upto
        .into_iter()
        .filter(|d| is_eligible(d.sid, d.dead_gen))
        .map(|d| d.sid)
        .collect();
    let doc_keys: Vec<(u32, u32, u16)> = dead_doc
        .into_iter()
        .filter(|d| is_eligible(d.sid, d.dead_gen))
        .map(|d| (d.sid, d.seq, d.part))
        .collect();

    let purged_upto = catalog::delete_dead_upto_sids(tx, &upto_sids)?;
    let purged_doc = catalog::delete_dead_doc_keys(tx, &doc_keys)?;
    Ok(purged_upto + purged_doc)
}

type TombstonePrecheckResult = (
    Vec<(IndexSegmentInfo, bool)>,
    HashMap<u32, (u32, u64)>,
    HashMap<(u32, u32, u16), u64>,
);

/// Evaluates catalog-only tombstone rewrite triggers (`>= 18 h` age or provable sole-sid full
/// delete) and identifies which remaining segments need `.pix` `DocMeta` page inspection to
/// determine exact dead-doc ratio (`> cfg.tombstone_dead_ratio_pct`). Performs ZERO R2 reads.
fn tombstone_rewrite_precheck(
    cfg: &EngineConfig,
    r: &dyn MetaRead,
    now_ms: i64,
) -> CoreResult<TombstonePrecheckResult> {
    let seg_rows = catalog::list_index_segments(r)?;
    let dead_upto = catalog::list_dead_upto(r)?;
    let dead_doc = catalog::list_dead_doc(r)?;
    if seg_rows.is_empty() || (dead_upto.is_empty() && dead_doc.is_empty()) {
        return Ok((Vec::new(), HashMap::new(), HashMap::new()));
    }
    let busy = active_merge_input_ids(r, now_ms)?;
    let age_cutoff = now_ms.saturating_sub(cfg.tombstone_rewrite_age_ms);
    let pct = u64::from(cfg.tombstone_dead_ratio_pct);

    let mut dead_upto_map: HashMap<u32, (u32, u64)> = HashMap::with_capacity(dead_upto.len());
    for d in &dead_upto {
        dead_upto_map.insert(d.sid, (d.upto_seq, d.dead_gen));
    }
    let mut dead_doc_map: HashMap<(u32, u32, u16), u64> = HashMap::with_capacity(dead_doc.len());
    for d in &dead_doc {
        dead_doc_map.insert((d.sid, d.seq, d.part), d.dead_gen);
    }

    let mut candidates = Vec::new();
    for row in seg_rows {
        if busy.contains(&row.id) {
            continue;
        }
        let seg = IndexSegmentInfo::from_row(&row)?;
        let mut immediate = false;
        let mut has_relevant_upto = false;
        let mut sole_sid_full_delete = false;

        for d in &dead_upto {
            if seg.built_gen < d.dead_gen && seg.sid_bitmap.contains(d.sid) {
                if d.at <= age_cutoff {
                    immediate = true;
                    break;
                }
                if d.upto_seq == u32::MAX && seg.sid_bitmap.len() == 1 {
                    sole_sid_full_delete = true;
                }
                has_relevant_upto = true;
            }
        }
        if !immediate && sole_sid_full_delete && seg.docs > 0 && 100 > pct {
            immediate = true;
        }

        let mut non_overlapping_doc_bound = 0u64;
        if !immediate {
            for d in &dead_doc {
                if seg.built_gen < d.dead_gen && seg.sid_bitmap.contains(d.sid) {
                    if d.at <= age_cutoff {
                        immediate = true;
                        break;
                    }
                    let covered_by_upto = dead_upto_map
                        .get(&d.sid)
                        .is_some_and(|&(upto_seq, upto_gen)| {
                            seg.built_gen < upto_gen && d.seq <= upto_seq
                        });
                    if !covered_by_upto {
                        non_overlapping_doc_bound += 1;
                    }
                }
            }
        }

        if immediate {
            candidates.push((seg, true));
        } else if seg.docs > 0
            && (has_relevant_upto || non_overlapping_doc_bound * 100 > u64::from(seg.docs) * pct)
        {
            candidates.push((seg, false));
        }
    }

    Ok((candidates, dead_upto_map, dead_doc_map))
}

/// Computes tombstone GC SLA status (`18 h` rewrite trigger, `22 h` alert metric) with zero R2 reads.
pub fn tombstone_gc_status(
    cfg: &EngineConfig,
    r: &dyn MetaRead,
    now_ms: i64,
) -> CoreResult<TombstoneGcStatus> {
    let dead_upto = catalog::list_dead_upto(r)?;
    let dead_doc = catalog::list_dead_doc(r)?;
    let mut oldest_at: Option<i64> = None;
    for d in &dead_upto {
        oldest_at = Some(oldest_at.map_or(d.at, |cur| cur.min(d.at)));
    }
    for d in &dead_doc {
        oldest_at = Some(oldest_at.map_or(d.at, |cur| cur.min(d.at)));
    }
    let oldest_tombstone_age_ms = oldest_at.map(|at| now_ms.saturating_sub(at));
    let alert_over_22h =
        oldest_tombstone_age_ms.is_some_and(|age| age >= cfg.tombstone_alert_age_ms);
    let (candidates, _, _) = tombstone_rewrite_precheck(cfg, r, now_ms)?;
    let rewrite_needed_ids = candidates
        .into_iter()
        .filter_map(|(seg, immediate)| immediate.then_some(seg.id))
        .collect();
    Ok(TombstoneGcStatus {
        oldest_tombstone_age_ms,
        alert_over_22h,
        rewrite_needed_ids,
        dead_upto_count: dead_upto.len(),
        dead_doc_count: dead_doc.len(),
    })
}

fn active_merge_input_ids(r: &dyn MetaRead, now_ms: i64) -> CoreResult<BTreeSet<String>> {
    let leases = catalog::list_flush_leases(r)?;
    let mut busy = BTreeSet::new();
    for lease in leases {
        if lease.kind == "merge"
            && lease.expires_at > now_ms
            && let Some(raw) = lease.input_ids
        {
            let ids: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
            busy.extend(ids);
        }
    }
    Ok(busy)
}

/// Identifies splits that require a tombstone rewrite because:
/// - Any tombstone in `index_dead_upto` / `index_dead_doc` touching `seg.sid_bitmap` with
///   `seg.built_gen < tombstone.gen` is `>= cfg.tombstone_rewrite_age_ms` (`18 h`) old, OR
/// - Combined actual dead docs (union of `index_dead_upto` `doc.seq <= upto_seq` and
///   `index_dead_doc` `(sid, seq, part)`, without double-counting overlaps) exceeds
///   `cfg.tombstone_dead_ratio_pct` (`dead_docs * 100 > seg.docs * pct`, `> 20%`).
///
/// Performs ZERO R2 reads when no `< 18 h` tombstones can push a split over the dead-doc ratio.
pub async fn plan_tombstone_rewrites(
    cfg: &EngineConfig,
    meta: &impl Meta,
    objs: &impl Objects,
    uid: &str,
    now_ms: i64,
) -> CoreResult<Vec<String>> {
    let (candidates, dead_upto_map, dead_doc_map) = meta
        .read(|r| Ok(tombstone_rewrite_precheck(cfg, r, now_ms)?))
        .map_err(downcast_core_err)?;
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let pct = u64::from(cfg.tombstone_dead_ratio_pct);
    let mut out = Vec::new();

    for (seg, immediate) in candidates {
        if immediate {
            out.push(seg.id);
            continue;
        }
        let (pix_key, _, _) = index_triplet_keys(uid, &seg.id);
        let pix = match PixReader::open(objs, &pix_key).await.map_err(CoreError::from) {
            Ok(p) => p,
            Err(CoreError::NotFound(_)) => continue,
            Err(e) => return Err(e),
        };
        let page_count = pix.footer.meta_page_offsets.len().saturating_sub(1);
        let mut dead_docs = 0u64;
        let mut needs_rewrite = false;

        'pages: for page_idx in 0..page_count {
            let page = match pix
                .read_meta_page_uncached(objs, page_idx)
                .await
                .map_err(CoreError::from)
            {
                Ok(p) => p,
                Err(CoreError::NotFound(_)) => {
                    needs_rewrite = false;
                    break 'pages;
                }
                Err(e) => return Err(e),
            };
            for m in &page {
                let dead_by_upto = dead_upto_map
                    .get(&m.sid)
                    .is_some_and(|&(upto_seq, dead_gen)| {
                        seg.built_gen < dead_gen && m.seq <= upto_seq
                    });
                let dead_by_doc = !dead_by_upto
                    && dead_doc_map
                        .get(&(m.sid, m.seq, m.part))
                        .is_some_and(|&dead_gen| seg.built_gen < dead_gen);
                if dead_by_upto || dead_by_doc {
                    dead_docs += 1;
                    if dead_docs * 100 > u64::from(seg.docs) * pct {
                        needs_rewrite = true;
                        break 'pages;
                    }
                }
            }
        }
        if needs_rewrite {
            out.push(seg.id);
        }
    }

    Ok(out)
}

/// Selects groups of `>= cfg.fan_in` comparable-size splits whose `sum(docs) <= cfg.max_split_docs`
/// for size-tiered compaction (`RFC-003` §4.3).
pub fn plan_size_tiered_merges(
    cfg: &EngineConfig,
    r: &dyn MetaRead,
    now_ms: i64,
) -> CoreResult<Vec<Vec<String>>> {
    let seg_rows = catalog::list_index_segments(r)?;
    let busy = active_merge_input_ids(r, now_ms)?;
    let fan_in = cfg.fan_in.max(2);

    // Group by coarse log2 tier (`byte_size` within ~4x bucket: `ilog2 / 2`).
    let mut tiers: BTreeMap<u32, Vec<IndexSegmentRow>> = BTreeMap::new();
    for row in seg_rows {
        if busy.contains(&row.id) {
            continue;
        }
        let tier = row.byte_size.max(1).ilog2() / 2;
        tiers.entry(tier).or_default().push(row);
    }

    let mut groups = Vec::new();
    for (_, mut segs) in tiers {
        if segs.len() < fan_in {
            continue;
        }
        // Merge oldest/smallest runs together first while respecting max_split_docs.
        segs.sort_by(|a, b| a.max_key.cmp(&b.max_key).then_with(|| a.id.cmp(&b.id)));
        let mut cur_ids = Vec::new();
        let mut cur_docs = 0usize;
        for seg in segs {
            let docs = seg.docs as usize;
            if !cur_ids.is_empty() && cur_docs + docs > cfg.max_split_docs {
                if cur_ids.len() >= fan_in {
                    groups.push(std::mem::take(&mut cur_ids));
                    cur_docs = 0;
                } else {
                    cur_ids.clear();
                    cur_docs = 0;
                }
            }
            if docs <= cfg.max_split_docs {
                cur_ids.push(seg.id);
                cur_docs += docs;
                if cur_ids.len() >= fan_in {
                    groups.push(std::mem::take(&mut cur_ids));
                    cur_docs = 0;
                }
            }
        }
        if cur_ids.len() >= fan_in {
            groups.push(cur_ids);
        }
    }
    Ok(groups)
}

fn search_hot_to_input_doc(row: SearchHotRow) -> CoreResult<SplitInputDoc<SearchKind>> {
    let kind = SearchKind::from_u8(row.kind)
        .map_err(|e| CoreError::BadRequest(format!("invalid search_hot kind: {e}")))?;
    Ok(SplitInputDoc {
        key: DocKey {
            at_ms: row.at_ms,
            sid: row.sid,
            seq: row.seq,
            part: row.part,
        },
        kind,
        entry_id: row.entry_id,
        rules_ver: row.rules_ver,
        text: row.text,
    })
}

/// Stage-1 sans-I/O plan for [`flush_search_hot`] produced by [`plan_flush_hot_tx`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlushHotPlan {
    pub lease_id: String,
    pub start_hot_seq: i64,
    pub max_hot_seq: i64,
    pub lease_gen: u64,
    pub rows: Vec<SearchHotRow>,
    pub has_more: bool,
}

/// Stage-2 sans-I/O execution outcome produced by [`execute_flush_hot`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlushHotOutcome {
    pub lease_id: String,
    pub start_hot_seq: i64,
    pub max_hot_seq: i64,
    pub segment: IndexSegmentRow,
    pub has_more: bool,
}

/// Stage 1 (`plan_flush_hot_tx`, pure `MetaTx`, zero `Objects`):
/// reads `flushed_hot_seq` / `tombstone_gen`, selects a bounded batch of `search_hot` rows,
/// and acquires a single-writer `'flush'` lease in `flush_leases`.
#[allow(clippy::too_many_arguments)]
pub fn plan_flush_hot_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    now_ms: i64,
    id_gen: &dyn IdGen,
    force_all: bool,
    max_docs_override: Option<usize>,
    byte_budget_override: Option<usize>,
) -> CoreResult<Option<FlushHotPlan>> {
    let start_hot_seq =
        i64::try_from(catalog::get_u64_setting(tx, SETTING_FLUSHED_HOT_SEQ)?.unwrap_or(0))?;
    let lease_gen = catalog::get_u64_setting(tx, SETTING_TOMBSTONE_GEN)?.unwrap_or(0);
    // Never bypass `cfg.flush_hot_bytes` with `usize::MAX` even when `force_all = true`, so
    // poison-job half-splitting and bounded flush loops stay effective under large backlogs.
    let _ = force_all;
    let budget = byte_budget_override.unwrap_or(cfg.flush_hot_bytes).max(1);
    let max_docs = max_docs_override.unwrap_or(cfg.max_split_docs).max(1);
    let rows = catalog::list_search_hot_after(tx, start_hot_seq, budget, max_docs)?;
    finish_plan_flush_hot_tx(tx, cfg, now_ms, id_gen, start_hot_seq, lease_gen, rows)
}

/// Stage 1 (`plan_flush_hot_tx_serialized`, pure `MetaTx`, zero `Objects`):
/// Edge DO variant enforcing an exact serialized JSON byte budget (`<= 768 KiB` attempt 1,
/// `<= 384 KiB` attempt 2) while keeping `(sid, seq)` groups indivisible (`RFC-009` §6.1 `4A.2`).
#[allow(clippy::too_many_arguments)]
pub fn plan_flush_hot_tx_serialized(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    now_ms: i64,
    id_gen: &dyn IdGen,
    max_docs: usize,
    json_byte_budget: usize,
) -> CoreResult<Option<FlushHotPlan>> {
    let start_hot_seq =
        i64::try_from(catalog::get_u64_setting(tx, SETTING_FLUSHED_HOT_SEQ)?.unwrap_or(0))?;
    let lease_gen = catalog::get_u64_setting(tx, SETTING_TOMBSTONE_GEN)?.unwrap_or(0);
    let rows = catalog::list_search_hot_after_serialized(
        tx,
        start_hot_seq,
        json_byte_budget,
        max_docs.max(1),
    )?;
    finish_plan_flush_hot_tx(tx, cfg, now_ms, id_gen, start_hot_seq, lease_gen, rows)
}

fn finish_plan_flush_hot_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    now_ms: i64,
    id_gen: &dyn IdGen,
    start_hot_seq: i64,
    lease_gen: u64,
    rows: Vec<SearchHotRow>,
) -> CoreResult<Option<FlushHotPlan>> {
    if rows.is_empty() {
        return Ok(None);
    }
    let max_hot_seq = rows.last().unwrap().hot_seq;
    let lease_id = id_gen.next_ulid(now_ms);
    let ok = catalog::try_acquire_flush_lease(
        tx,
        &lease_id,
        start_hot_seq,
        max_hot_seq,
        lease_gen,
        now_ms + cfg.flush_lease_ttl_ms,
        now_ms,
    )?;
    if !ok {
        return Ok(None);
    }
    let has_more = tx.exists(
        "SELECT 1 FROM search_hot WHERE hot_seq > ?1 LIMIT 1",
        sql_params!(max_hot_seq),
    )?;
    Ok(Some(FlushHotPlan {
        lease_id,
        start_hot_seq,
        max_hot_seq,
        lease_gen,
        rows,
        has_more,
    }))
}

fn search_hot_to_input_doc_ref(row: &SearchHotRow) -> CoreResult<SplitInputDocRef<'_, SearchKind>> {
    let kind = SearchKind::from_u8(row.kind)
        .map_err(|e| CoreError::BadRequest(format!("invalid search_hot kind: {e}")))?;
    Ok(SplitInputDocRef {
        key: DocKey {
            at_ms: row.at_ms,
            sid: row.sid,
            seq: row.seq,
            part: row.part,
        },
        kind,
        entry_id: row.entry_id.as_deref(),
        rules_ver: row.rules_ver,
        text: &row.text,
    })
}

#[allow(clippy::too_many_arguments)]
async fn execute_flush_hot_docs<O, I, D>(
    cfg: &EngineConfig,
    uid: &str,
    lease_id: String,
    start_hot_seq: i64,
    max_hot_seq: i64,
    lease_gen: u64,
    has_more: bool,
    docs: Vec<D>,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    on_intents: &I,
) -> CoreResult<FlushHotOutcome>
where
    O: Objects,
    I: IntentSink,
    D: super::codec::SplitDocInput,
{
    let split_ulid = id_gen.next_ulid(clock.now_ms());
    let (pix_key, ppos_key, pdc_key) = index_triplet_keys(uid, &split_ulid);
    let intent_exp = clock.now_ms() + cfg.intent_ttl_ms;

    on_intents
        .register_intents(&[
            ObjectIntentRow {
                key: pix_key.clone(),
                upload_id: None,
                expires_at: intent_exp,
            },
            ObjectIntentRow {
                key: ppos_key.clone(),
                upload_id: None,
                expires_at: intent_exp,
            },
            ObjectIntentRow {
                key: pdc_key.clone(),
                upload_id: None,
                expires_at: intent_exp,
            },
        ])
        .await?;

    let upload_sink = IntentUploadSink::new(on_intents, intent_exp);
    let pool = SlabPool::global();
    let streamed = stream_write_split_triplet(
        objs,
        codec,
        pool,
        pix_key,
        ppos_key,
        pdc_key,
        &upload_sink,
        docs,
    )
    .await?;

    let total_bytes = streamed.pix_bytes + streamed.ppos_bytes + streamed.pdc_bytes;
    Ok(FlushHotOutcome {
        lease_id,
        start_hot_seq,
        max_hot_seq,
        segment: IndexSegmentRow {
            id: split_ulid,
            byte_size: total_bytes,
            pix_bytes: streamed.pix_bytes,
            ppos_bytes: streamed.ppos_bytes,
            pdc_bytes: streamed.pdc_bytes,
            min_key: streamed.min_key,
            max_key: streamed.max_key,
            docs: streamed.doc_count,
            tokens: streamed.total_tokens,
            sid_bitmap: streamed.sid_bitmap_bytes,
            rules_ver: streamed.min_rules_ver,
            built_gen: lease_gen,
        },
        has_more,
    })
}

/// Stage 2 (`execute_flush_hot`, pure `Objects` + CPU, zero `Meta`):
/// deduplicates `plan.rows` by `DocKey` without cloning row text, streams `.pdc`/`.ppos`/`.pix`
/// directly into `Objects` after registering 3 `ObjectIntentRow`s, and returns [`FlushHotOutcome`].
#[allow(clippy::too_many_arguments)]
pub async fn execute_flush_hot<O, I>(
    cfg: &EngineConfig,
    uid: &str,
    plan: &FlushHotPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    on_intents: &I,
) -> CoreResult<FlushHotOutcome>
where
    O: Objects,
    I: IntentSink,
{
    let mut by_key: BTreeMap<[u8; 18], SplitInputDocRef<'_, SearchKind>> = BTreeMap::new();
    for row in &plan.rows {
        let doc = search_hot_to_input_doc_ref(row)?;
        by_key.insert(doc.key.to_be_bytes(), doc);
    }
    let docs: Vec<SplitInputDocRef<'_, SearchKind>> = by_key.into_values().collect();
    execute_flush_hot_docs(
        cfg,
        uid,
        plan.lease_id.clone(),
        plan.start_hot_seq,
        plan.max_hot_seq,
        plan.lease_gen,
        plan.has_more,
        docs,
        objs,
        codec,
        clock,
        id_gen,
        on_intents,
    )
    .await
}

/// Owned Stage-2 variant consuming `plan.rows` by value so row text buffers are freed as `.pdc`
/// frames stream out.
#[allow(clippy::too_many_arguments)]
pub async fn execute_flush_hot_owned<O, I>(
    cfg: &EngineConfig,
    uid: &str,
    plan: FlushHotPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    on_intents: &I,
) -> CoreResult<FlushHotOutcome>
where
    O: Objects,
    I: IntentSink,
{
    let mut by_key: BTreeMap<[u8; 18], SplitInputDoc<SearchKind>> = BTreeMap::new();
    for row in plan.rows {
        let doc = search_hot_to_input_doc(row)?;
        by_key.insert(doc.key.to_be_bytes(), doc);
    }
    let docs: Vec<SplitInputDoc<SearchKind>> = by_key.into_values().collect();
    execute_flush_hot_docs(
        cfg,
        uid,
        plan.lease_id,
        plan.start_hot_seq,
        plan.max_hot_seq,
        plan.lease_gen,
        plan.has_more,
        docs,
        objs,
        codec,
        clock,
        id_gen,
        on_intents,
    )
    .await
}

/// Stage 3 (`commit_flush_hot_tx`, pure `MetaTx`, zero `Objects`):
/// CAS-checks `'flush'` lease & `flushed_hot_seq`, consumes intents, inserts `index_segments`,
/// deletes flushed `search_hot` rows, releases the lease, bumps `catalog_rev`, and purges tombstones.
pub fn commit_flush_hot_tx(
    tx: &mut dyn MetaTx,
    uid: &str,
    outcome: &FlushHotOutcome,
    commit_now: i64,
) -> CoreResult<IndexSegmentInfo> {
    let lease_ok = catalog::get_flush_lease(tx, &outcome.lease_id)?
        .is_some_and(|l| l.kind == "flush" && l.expires_at > commit_now);
    let cur_flushed = catalog::get_u64_setting(tx, SETTING_FLUSHED_HOT_SEQ)?.unwrap_or(0);
    if !lease_ok || cur_flushed != u64::try_from(outcome.start_hot_seq)? {
        return Err(CoreError::Conflict("flush CAS fence failed".into()));
    }
    let (pix_key, ppos_key, pdc_key) = index_triplet_keys(uid, &outcome.segment.id);
    let intents_ok =
        catalog::consume_unexpired_intents(tx, &[pix_key, ppos_key, pdc_key], commit_now)?;
    if !intents_ok {
        return Err(CoreError::Conflict("flush object_intents expired".into()));
    }
    catalog::set_u64_setting(
        tx,
        SETTING_FLUSHED_HOT_SEQ,
        u64::try_from(outcome.max_hot_seq)?,
    )?;
    catalog::insert_index_segment(tx, &outcome.segment)?;
    catalog::delete_search_hot_upto(tx, outcome.max_hot_seq)?;
    catalog::delete_flush_lease(tx, &outcome.lease_id)?;
    catalog::bump_catalog_rev(tx)?;
    purge_eligible_tombstones(tx, commit_now)?;
    IndexSegmentInfo::from_row(&outcome.segment)
}

/// Flushes `search_hot` rows `(flushed_hot_seq, max_hot_seq]` under a single-writer `'flush'`
/// lease CAS-fenced on `settings.flushed_hot_seq`.
#[allow(clippy::too_many_arguments)]
pub async fn flush_search_hot(
    cfg: &EngineConfig,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    uid: &str,
    force_all: bool,
) -> CoreResult<Option<IndexSegmentInfo>> {
    let now_ms = clock.now_ms();
    let Some(plan) = meta
        .tx(|tx| Ok(plan_flush_hot_tx(tx, cfg, now_ms, id_gen, force_all, None, None)?))
        .map_err(downcast_core_err)?
    else {
        return Ok(None);
    };

    let lease_id = plan.lease_id.clone();
    let result = async {
        let intent_sink = MetaIntentSink(meta);
        let outcome =
            execute_flush_hot_owned(cfg, uid, plan, objs, codec, clock, id_gen, &intent_sink)
                .await?;
        let commit_now = clock.now_ms();
        let info = meta
            .tx(|tx| Ok(commit_flush_hot_tx(tx, uid, &outcome, commit_now)?))
            .map_err(downcast_core_err)?;
        Ok(Some(info))
    }
    .await;

    if result.is_err() {
        let _ = meta.tx(|tx| {
            let _ = catalog::delete_flush_lease(tx, &lease_id);
            Ok(())
        });
    }
    result
}

const MERGE_READ_CHUNK_BYTES: usize = 1024 * 1024;
const MERGE_PDC_BATCH_FRAMES: u32 = 8;
/// Spill compaction SSTable dictionary bytes to a temporary intent-protected object once in-RAM
/// buffered bytes cross `2 MiB` so large merges stay safely within 128 MiB Worker RAM.
const COMPACT_DICT_SPILL_THRESHOLD_BYTES: usize = 2 * 1024 * 1024;
const COMPACT_DICT_SPILL_CHUNK_BYTES: usize = 256 * 1024;

#[inline]
fn index_dict_spill_key(uid: &str, out_ulid: &str) -> String {
    format!("u/{uid}/idx/{out_ulid}.dict.tmp")
}

#[derive(Clone, Default)]
struct SharedDictBuf {
    buf: Arc<Mutex<Vec<u8>>>,
}

impl Write for SharedDictBuf {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.buf
            .lock()
            .expect("compact dict buffer mutex poisoned")
            .extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct DictSpillState {
    spill_key: String,
    threshold_bytes: usize,
    writer: Option<BufferedObjectWriter>,
    tail_20: Vec<u8>,
}

impl DictSpillState {
    fn new(spill_key: String, threshold_bytes: usize) -> Self {
        Self {
            spill_key,
            threshold_bytes,
            writer: None,
            tail_20: Vec::with_capacity(20),
        }
    }

    fn update_tail(&mut self, chunk: &[u8]) {
        if chunk.len() >= 20 {
            self.tail_20.clear();
            self.tail_20.extend_from_slice(&chunk[chunk.len() - 20..]);
        } else if !chunk.is_empty() {
            let keep = 20usize.saturating_sub(chunk.len());
            if self.tail_20.len() > keep {
                let drop_n = self.tail_20.len() - keep;
                self.tail_20.drain(..drop_n);
            }
            self.tail_20.extend_from_slice(chunk);
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn maybe_spill<O, I>(
        &mut self,
        shared: &SharedDictBuf,
        objs: &O,
        pool: &SlabPool,
        on_intents: &I,
        intent_exp: i64,
        upload_sink: &IntentUploadSink<'_, I>,
    ) -> CoreResult<()>
    where
        O: Objects,
        I: IntentSink,
    {
        let chunk = {
            let mut guard = shared.buf.lock().expect("compact dict buffer mutex poisoned");
            let len = guard.len();
            let should_flush = match self.writer {
                None => len > self.threshold_bytes,
                Some(_) => len >= COMPACT_DICT_SPILL_CHUNK_BYTES,
            };
            if !should_flush {
                return Ok(());
            }
            std::mem::take(&mut *guard)
        };
        if self.writer.is_none() {
            on_intents
                .register_intents(&[ObjectIntentRow {
                    key: self.spill_key.clone(),
                    upload_id: None,
                    expires_at: intent_exp,
                }])
                .await?;
            self.writer = Some(BufferedObjectWriter::new(self.spill_key.clone(), pool));
        }
        self.update_tail(&chunk);
        self.writer
            .as_mut()
            .expect("spill writer initialized")
            .write(objs, &chunk, upload_sink)
            .await?;
        Ok(())
    }

    async fn finish<O, I>(
        mut self,
        shared: SharedDictBuf,
        objs: &O,
        upload_sink: &IntentUploadSink<'_, I>,
    ) -> CoreResult<(StreamedDictSource, Option<String>)>
    where
        O: Objects,
        I: IntentSink,
    {
        let rem = std::mem::take(&mut *shared.buf.lock().expect("compact dict buffer mutex poisoned"));
        if let Some(mut writer) = self.writer.take() {
            if !rem.is_empty() {
                self.update_tail(&rem);
                writer.write(objs, &rem, upload_sink).await?;
            }
            let byte_len = writer.finish(objs).await?;
            if self.tail_20.len() < 20 {
                return Err(CoreError::Internal(anyhow::anyhow!(
                    "spilled sstable shorter than 20-byte trailer"
                )));
            }
            let index_rel_off = u64::from_le_bytes(self.tail_20[0..8].try_into().unwrap());
            let spill_key = self.spill_key;
            Ok((
                StreamedDictSource::SpilledObject {
                    key: spill_key.clone(),
                    byte_len,
                    index_rel_off,
                },
                Some(spill_key),
            ))
        } else {
            Ok((StreamedDictSource::InMemory(rem), None))
        }
    }
}

/// Block-by-block streaming cursor for one input segment's postings & positions for a single term.
/// Exploits the Phase-A invariant that surviving `new_ord` values within any single input segment
/// are strictly monotonic, enabling `O(128)`-doc K-way streaming merge without buffering positions.
struct TermSourceStream {
    input_idx: usize,
    tmeta: TermMeta,
    skips: Vec<SkipEntry>,
    blocks_base: u64,
    next_block_idx: usize,
    prev_last_ord: Option<u32>,
    cur_docs: Vec<(u32, Vec<u32>)>,
    cur_pos: usize,
}

impl TermSourceStream {
    async fn open(
        input_idx: usize,
        tmeta: TermMeta,
        objs: &impl Objects,
        pix_reader: &mut SequentialRangeReader,
        ppos_reader: &mut SequentialRangeReader,
        ord_map: &[u32],
    ) -> CoreResult<Option<Self>> {
        if tmeta.post_range.start > tmeta.post_range.end
            || tmeta.ppos_range.start > tmeta.ppos_range.end
            || tmeta.ppos_range.end > ppos_reader.total_end
        {
            return Err(CoreError::BadRequest(
                "merge term posting/ppos range out of bounds".into(),
            ));
        }
        let header_end = tmeta
            .post_range
            .start
            .checked_add(4)
            .ok_or_else(|| CoreError::BadRequest("merge skip header overflow".into()))?;
        if header_end > tmeta.post_range.end {
            return Err(CoreError::BadRequest("truncated merge posting skip_count".into()));
        }
        let hdr = pix_reader
            .read_range(objs, tmeta.post_range.start, header_end)
            .await?;
        let skip_count = u32::from_le_bytes(hdr[0..4].try_into().unwrap()) as u64;
        let table_bytes = skip_count
            .checked_mul(SKIP_ENTRY_BYTES as u64)
            .and_then(|n| n.checked_add(4))
            .ok_or_else(|| CoreError::BadRequest("merge skip table overflow".into()))?;
        let table_end = tmeta
            .post_range
            .start
            .checked_add(table_bytes)
            .ok_or_else(|| CoreError::BadRequest("merge skip table end overflow".into()))?;
        if table_end > tmeta.post_range.end {
            return Err(CoreError::BadRequest("truncated merge skip table".into()));
        }
        let skip_bytes = pix_reader
            .read_range(objs, tmeta.post_range.start, table_end)
            .await?;
        let (skips, _) = decode_skip_table(skip_bytes)?;
        let mut stream = Self {
            input_idx,
            tmeta,
            skips,
            blocks_base: table_end,
            next_block_idx: 0,
            prev_last_ord: None,
            cur_docs: Vec::new(),
            cur_pos: 0,
        };
        if stream
            .load_next_live_block(objs, pix_reader, ppos_reader, ord_map)
            .await?
        {
            Ok(Some(stream))
        } else {
            Ok(None)
        }
    }

    #[inline]
    fn current_ord(&self) -> Option<u32> {
        self.cur_docs.get(self.cur_pos).map(|(ord, _)| *ord)
    }

    fn take_current_positions(&mut self) -> Vec<u32> {
        let positions = std::mem::take(&mut self.cur_docs[self.cur_pos].1);
        self.cur_pos += 1;
        positions
    }

    async fn advance_after_take(
        &mut self,
        objs: &impl Objects,
        pix_reader: &mut SequentialRangeReader,
        ppos_reader: &mut SequentialRangeReader,
        ord_map: &[u32],
    ) -> CoreResult<Option<u32>> {
        if self.cur_pos < self.cur_docs.len() {
            return Ok(Some(self.cur_docs[self.cur_pos].0));
        }
        if self
            .load_next_live_block(objs, pix_reader, ppos_reader, ord_map)
            .await?
        {
            Ok(self.current_ord())
        } else {
            Ok(None)
        }
    }

    async fn load_next_live_block(
        &mut self,
        objs: &impl Objects,
        pix_reader: &mut SequentialRangeReader,
        ppos_reader: &mut SequentialRangeReader,
        ord_map: &[u32],
    ) -> CoreResult<bool> {
        self.cur_docs.clear();
        self.cur_pos = 0;
        while self.next_block_idx < self.skips.len() {
            let b_idx = self.next_block_idx;
            self.next_block_idx += 1;
            let skip = self.skips[b_idx];
            if let Some(prev) = self.prev_last_ord
                && prev >= skip.last_ord
            {
                return Err(CoreError::BadRequest(
                    "non-monotonic skip last_ord in merge".into(),
                ));
            }
            let expected_min = match self.prev_last_ord {
                None => 0,
                Some(p) => p
                    .checked_add(1)
                    .ok_or_else(|| CoreError::BadRequest("skip last_ord overflow".into()))?,
            };
            let b_start = self
                .blocks_base
                .checked_add(u64::from(skip.post_block_rel_off))
                .ok_or_else(|| CoreError::BadRequest("merge posting block start overflow".into()))?;
            let b_end = match self.skips.get(b_idx + 1) {
                Some(s) => self
                    .blocks_base
                    .checked_add(u64::from(s.post_block_rel_off))
                    .ok_or_else(|| {
                        CoreError::BadRequest("merge posting block end overflow".into())
                    })?,
                None => self.tmeta.post_range.end,
            };
            if b_start > b_end || b_end > self.tmeta.post_range.end {
                return Err(CoreError::BadRequest(
                    "corrupt merge posting block offset".into(),
                ));
            }
            let blk_bytes = pix_reader.read_range(objs, b_start, b_end).await?;
            let blk = decode_posting_block(blk_bytes, expected_min)?;
            self.prev_last_ord = Some(skip.last_ord);

            let mut any_live = false;
            for &old_ord in &blk.ords {
                let mapped = ord_map
                    .get(old_ord as usize)
                    .copied()
                    .ok_or_else(|| {
                        CoreError::BadRequest("merge posting old_ord out of bounds".into())
                    })?;
                if mapped != u32::MAX {
                    any_live = true;
                }
            }
            if !any_live {
                continue;
            }

            let ppos_start = self
                .tmeta
                .ppos_range
                .start
                .checked_add(skip.ppos_block_rel_off)
                .ok_or_else(|| CoreError::BadRequest("merge ppos_start overflow".into()))?;
            let ppos_end = match self.skips.get(b_idx + 1) {
                Some(s) => self
                    .tmeta
                    .ppos_range
                    .start
                    .checked_add(s.ppos_block_rel_off)
                    .ok_or_else(|| CoreError::BadRequest("merge ppos_end overflow".into()))?,
                None => self.tmeta.ppos_range.end,
            };
            if ppos_start > ppos_end || ppos_end > self.tmeta.ppos_range.end {
                return Err(CoreError::BadRequest(
                    "corrupt merge ppos_block_rel_off".into(),
                ));
            }
            let ppos_blk_bytes = ppos_reader.read_range(objs, ppos_start, ppos_end).await?;
            let doc_positions = decode_ppos_block(ppos_blk_bytes, &blk.tfs)?;
            for (old_ord, positions) in blk.ords.into_iter().zip(doc_positions) {
                let new_ord = ord_map[old_ord as usize];
                if new_ord != u32::MAX {
                    self.cur_docs.push((new_ord, positions));
                }
            }
            if !self.cur_docs.is_empty() {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

/// Sequential read-ahead buffer for monotonic ascending `get_range` scans (`.pix` postings & `.ppos`).
struct SequentialRangeReader {
    key: String,
    total_end: u64,
    buf_start: u64,
    buf: Vec<u8>,
}

impl SequentialRangeReader {
    fn new(key: String, total_end: u64) -> Self {
        Self {
            key,
            total_end,
            buf_start: 0,
            buf: Vec::new(),
        }
    }

    async fn read_range(&mut self, objs: &impl Objects, start: u64, end: u64) -> CoreResult<&[u8]> {
        if start == end {
            return Ok(&[]);
        }
        if start > end || end > self.total_end {
            return Err(CoreError::BadRequest(format!(
                "sequential read range {start}..{end} out of bounds (total_end={}) on {}",
                self.total_end, self.key
            )));
        }
        let cur_end = self.buf_start + self.buf.len() as u64;
        if !(start >= self.buf_start && end <= cur_end) {
            let want_end = end.max(
                start
                    .saturating_add(MERGE_READ_CHUNK_BYTES as u64)
                    .min(self.total_end),
            );
            if start >= self.buf_start && start < cur_end {
                self.buf.drain(..(start - self.buf_start) as usize);
                self.buf_start = start;
                let have_end = self.buf_start + self.buf.len() as u64;
                if want_end > have_end {
                    let more = objs.get_range(&self.key, have_end, want_end).await?;
                    self.buf.extend_from_slice(&more);
                }
            } else {
                self.buf_start = start;
                self.buf = objs.get_range(&self.key, start, want_end).await?;
            }
        }
        let s = (start - self.buf_start) as usize;
        let e = (end - self.buf_start) as usize;
        if e > self.buf.len() {
            return Err(CoreError::BadRequest(format!(
                "short sequential range read on {} ({start}..{end} > {})",
                self.key,
                self.buf_start + self.buf.len() as u64
            )));
        }
        Ok(&self.buf[s..e])
    }
}

/// Compact input segment metadata carried over DO RPC in [`CompactSplitsPlan`] (`RFC-009` §6.1 `4A.2`).
/// Drops `sid_bitmap` BLOBs since `PikaDO` already computes the `sid_bitmap` union for tombstone filtering.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactInputSegment {
    pub id: String,
    pub docs: u32,
    pub rules_ver: u32,
}

/// Bounded page of tombstones matching a compaction's `input_sids` union (`RFC-009` §6.1 `4A.2`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactTombstonesPage {
    pub dead_upto: Vec<(u32, u32)>,
    pub dead_docs: Vec<(u32, u32, u16)>,
    pub dead_upto_done: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_dead_upto_after: Option<u32>,
    pub dead_doc_done: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_dead_doc_after: Option<(u32, u32, u16)>,
}

/// Scans at most one bounded SQL batch (`LIMIT sql_batch_limit`) per table from `index_dead_upto`
/// and (once `dead_upto_done`) `index_dead_doc`, **unfiltered by `gen`**, filtering emitted rows
/// against `input_sids` and advancing `next_*_after` to the **last scanned SQL row** so large runs
/// of non-matching tombstones always make bounded forward progress (`RFC-009` §6.1 `4A.2`).
#[allow(clippy::too_many_arguments)]
pub fn scan_compact_tombstones_page(
    r: &dyn MetaRead,
    input_sids: &RoaringBitmap,
    mut dead_upto_done: bool,
    mut after_dead_upto_sid: Option<u32>,
    mut dead_doc_done: bool,
    mut after_dead_doc: Option<(u32, u32, u16)>,
    sql_batch_limit: usize,
    max_json_bytes: usize,
) -> CoreResult<CompactTombstonesPage> {
    const ENVELOPE_MARGIN_BYTES: usize = 1024;
    const DEAD_UPTO_TUPLE_MAX_JSON_BYTES: usize = 24;
    const DEAD_DOC_TUPLE_MAX_JSON_BYTES: usize = 32;

    let batch_lim = sql_batch_limit.max(1);
    let mut est_bytes = ENVELOPE_MARGIN_BYTES.min(max_json_bytes);
    let mut dead_upto: Vec<(u32, u32)> = Vec::new();
    let mut dead_docs: Vec<(u32, u32, u16)> = Vec::new();
    let mut hit_budget = false;

    if !dead_upto_done {
        let rows = catalog::list_dead_upto_page(r, after_dead_upto_sid, batch_lim)?;
        let fetched = rows.len();
        let mut stopped_early = false;
        for row in rows {
            if input_sids.contains(row.sid) {
                let next_est = est_bytes.saturating_add(DEAD_UPTO_TUPLE_MAX_JSON_BYTES);
                if (!dead_upto.is_empty() || !dead_docs.is_empty()) && next_est > max_json_bytes {
                    stopped_early = true;
                    hit_budget = true;
                    break;
                }
                est_bytes = next_est;
                dead_upto.push((row.sid, row.upto_seq));
            }
            after_dead_upto_sid = Some(row.sid);
        }
        if !stopped_early && fetched < batch_lim {
            dead_upto_done = true;
            after_dead_upto_sid = None;
        }
    }

    if dead_upto_done && !dead_doc_done && !hit_budget {
        let rows = catalog::list_dead_doc_page(r, after_dead_doc, batch_lim)?;
        let fetched = rows.len();
        let mut stopped_early = false;
        for row in rows {
            if input_sids.contains(row.sid) {
                let next_est = est_bytes.saturating_add(DEAD_DOC_TUPLE_MAX_JSON_BYTES);
                if (!dead_upto.is_empty() || !dead_docs.is_empty()) && next_est > max_json_bytes {
                    stopped_early = true;
                    break;
                }
                est_bytes = next_est;
                dead_docs.push((row.sid, row.seq, row.part));
            }
            after_dead_doc = Some((row.sid, row.seq, row.part));
        }
        if !stopped_early && fetched < batch_lim {
            dead_doc_done = true;
            after_dead_doc = None;
        }
    }

    Ok(CompactTombstonesPage {
        dead_upto,
        dead_docs,
        dead_upto_done,
        next_dead_upto_after: if dead_upto_done { None } else { after_dead_upto_sid },
        dead_doc_done,
        next_dead_doc_after: if dead_doc_done { None } else { after_dead_doc },
    })
}

/// Computes the union of `sid_bitmap` across the requested `unique_ids`.
pub fn union_segment_sids(
    r: &dyn MetaRead,
    unique_ids: &[String],
) -> CoreResult<Option<(Vec<IndexSegmentRow>, RoaringBitmap)>> {
    let rows = catalog::list_index_segments_by_ids(r, unique_ids)?;
    if rows.len() != unique_ids.len() {
        return Ok(None);
    }
    let mut union = RoaringBitmap::new();
    for row in &rows {
        let bm = RoaringBitmap::deserialize_from(&row.sid_bitmap[..])
            .map_err(|e| CoreError::BadRequest(format!("invalid sid_bitmap for {}: {e}", row.id)))?;
        union |= bm;
    }
    Ok(Some((rows, union)))
}

/// Stage-1 sans-I/O plan for [`merge_index_segments`] produced by [`plan_compact_splits_tx`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactSplitsPlan {
    pub lease_id: String,
    pub lease_gen: u64,
    pub unique_ids: Vec<String>,
    pub inputs: Vec<CompactInputSegment>,
    pub dead_upto: Vec<(u32, u32)>,
    pub dead_docs: Vec<(u32, u32, u16)>,
    pub has_more_groups: bool,
    #[serde(default)]
    pub dead_upto_done: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_dead_upto_after: Option<u32>,
    #[serde(default)]
    pub dead_doc_done: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_dead_doc_after: Option<(u32, u32, u16)>,
}

impl CompactSplitsPlan {
    #[inline]
    pub fn tombstones_complete(&self) -> bool {
        self.dead_upto_done && self.dead_doc_done
    }
}

/// Stage-2 sans-I/O outcome for [`merge_index_segments`] produced by [`execute_compact_splits`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactSplitsOutcome {
    pub lease_id: String,
    pub unique_ids: Vec<String>,
    pub out_segment_id: String,
    pub merged_segment: Option<IndexSegmentRow>,
    pub has_more_groups: bool,
}

/// Stage 1 (`plan_compact_splits_tx`, pure `MetaTx`, zero `Objects`):
/// verifies all `input_ids` exist, acquires a `'merge'` lease in `flush_leases`, computes the
/// `sid_bitmap` union in SQLite/DO, emits compact [`CompactInputSegment`]s (dropping `sid_bitmap`
/// BLOBs), and loads tombstones filtered to `input_sids` (unfiltered by `gen`) within
/// `max_tombstone_json_bytes` (or completely when `max_tombstone_json_bytes == usize::MAX`).
#[allow(clippy::too_many_arguments)]
pub fn plan_compact_splits_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    now_ms: i64,
    id_gen: &dyn IdGen,
    input_ids: &[String],
    has_more_groups: bool,
    max_tombstone_json_bytes: usize,
    sql_batch_limit: usize,
) -> CoreResult<Option<CompactSplitsPlan>> {
    if input_ids.is_empty() {
        return Ok(None);
    }
    let unique_ids: Vec<String> = input_ids
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let Some((mut input_rows, input_sids)) = union_segment_sids(tx, &unique_ids)? else {
        return Ok(None);
    };
    let lease_gen = catalog::get_u64_setting(tx, SETTING_TOMBSTONE_GEN)?.unwrap_or(0);
    let lease_id = id_gen.next_ulid(now_ms);
    let ok = catalog::try_acquire_merge_lease(
        tx,
        &lease_id,
        &unique_ids,
        lease_gen,
        now_ms + cfg.flush_lease_ttl_ms,
        now_ms,
    )?;
    if !ok {
        return Ok(None);
    }
    // Order newest ULID first so duplicate DocKey dedup always keeps the newest segment.
    input_rows.sort_by(|a, b| b.id.cmp(&a.id));
    let inputs: Vec<CompactInputSegment> = input_rows
        .into_iter()
        .map(|s| CompactInputSegment {
            id: s.id,
            docs: s.docs,
            rules_ver: s.rules_ver,
        })
        .collect();

    let mut dead_upto = Vec::new();
    let mut dead_docs = Vec::new();
    let mut dead_upto_done = false;
    let mut next_dead_upto_after = None;
    let mut dead_doc_done = false;
    let mut next_dead_doc_after = None;

    if max_tombstone_json_bytes == usize::MAX {
        // Native caller: drain all pages in bounded SQL batches with zero silent truncation.
        while !dead_upto_done || !dead_doc_done {
            let page = scan_compact_tombstones_page(
                tx,
                &input_sids,
                dead_upto_done,
                next_dead_upto_after,
                dead_doc_done,
                next_dead_doc_after,
                sql_batch_limit,
                usize::MAX,
            )?;
            dead_upto.extend(page.dead_upto);
            dead_docs.extend(page.dead_docs);
            dead_upto_done = page.dead_upto_done;
            next_dead_upto_after = page.next_dead_upto_after;
            dead_doc_done = page.dead_doc_done;
            next_dead_doc_after = page.next_dead_doc_after;
        }
    } else {
        let page = scan_compact_tombstones_page(
            tx,
            &input_sids,
            false,
            None,
            false,
            None,
            sql_batch_limit,
            max_tombstone_json_bytes,
        )?;
        dead_upto = page.dead_upto;
        dead_docs = page.dead_docs;
        dead_upto_done = page.dead_upto_done;
        next_dead_upto_after = page.next_dead_upto_after;
        dead_doc_done = page.dead_doc_done;
        next_dead_doc_after = page.next_dead_doc_after;
    }

    Ok(Some(CompactSplitsPlan {
        lease_id,
        lease_gen,
        unique_ids,
        inputs,
        dead_upto,
        dead_docs,
        has_more_groups,
        dead_upto_done,
        next_dead_upto_after,
        dead_doc_done,
        next_dead_doc_after,
    }))
}

/// Stage 2 (`execute_compact_splits`, pure `Objects` + CPU, zero `Meta`):
/// streams k-way `.pdc` + `.pix` + `.ppos` merge directly into `Objects` using bounded slabs,
/// reporting every `ObjectIntentRow` (initial triplet + multipart upload IDs) via `on_intent`.
#[allow(clippy::too_many_arguments)]
pub async fn execute_compact_splits<O, I>(
    cfg: &EngineConfig,
    uid: &str,
    plan: &CompactSplitsPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    on_intents: &I,
) -> CoreResult<CompactSplitsOutcome>
where
    O: Objects,
    I: IntentSink,
{
    execute_compact_splits_inner(
        cfg,
        uid,
        plan,
        objs,
        codec,
        clock,
        id_gen,
        on_intents,
        COMPACT_DICT_SPILL_THRESHOLD_BYTES,
    )
    .await
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn execute_compact_splits_with_dict_spill_threshold<O, I>(
    cfg: &EngineConfig,
    uid: &str,
    plan: &CompactSplitsPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    on_intents: &I,
    dict_spill_threshold_bytes: usize,
) -> CoreResult<CompactSplitsOutcome>
where
    O: Objects,
    I: IntentSink,
{
    execute_compact_splits_inner(
        cfg,
        uid,
        plan,
        objs,
        codec,
        clock,
        id_gen,
        on_intents,
        dict_spill_threshold_bytes,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn execute_compact_splits_inner<O, I>(
    cfg: &EngineConfig,
    uid: &str,
    plan: &CompactSplitsPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    on_intents: &I,
    dict_spill_threshold_bytes: usize,
) -> CoreResult<CompactSplitsOutcome>
where
    O: Objects,
    I: IntentSink,
{
    let input_segs = &plan.inputs;
    let dead_upto: HashMap<u32, u32> = plan.dead_upto.iter().copied().collect();
    let dead_docs: BTreeSet<(u32, u32, u16)> = plan.dead_docs.iter().copied().collect();
    let out_ulid = id_gen.next_ulid(clock.now_ms());

    let mut pix_readers = Vec::with_capacity(input_segs.len());
    let mut pdc_readers = Vec::with_capacity(input_segs.len());
    let mut min_rules_ver = u32::MAX;
    for seg in input_segs {
        min_rules_ver = min_rules_ver.min(seg.rules_ver);
        let (pix_key, _, pdc_key) = index_triplet_keys(uid, &seg.id);
        let pix_r = PixReader::open(objs, &pix_key).await?;
        if pix_r.footer.doc_count != seg.docs {
            return Err(CoreError::BadRequest(format!(
                "pix footer doc_count {} mismatches segment docs {}",
                pix_r.footer.doc_count, seg.docs
            )));
        }
        let doc_count_usize = usize::try_from(pix_r.footer.doc_count)?;
        let expected_pages = doc_count_usize.div_ceil(META_PAGE_DOCS);
        let page_count = pix_r.footer.meta_page_offsets.len().saturating_sub(1);
        if page_count != expected_pages {
            return Err(CoreError::BadRequest(format!(
                "pix footer meta page count {page_count} mismatches expected {expected_pages}"
            )));
        }
        if pix_r.footer.post_end > pix_r.footer.meta_start
            || pix_r.footer.meta_start > pix_r.footer.dict_start
        {
            return Err(CoreError::BadRequest("corrupt pix section ordering".into()));
        }
        for w in pix_r.footer.meta_page_offsets.windows(2) {
            if w[0] < pix_r.footer.meta_start
                || w[1] > pix_r.footer.dict_start
                || (w[1] - w[0]) < 65
            {
                return Err(CoreError::BadRequest("corrupt pix meta page bounds".into()));
            }
        }
        pix_readers.push(pix_r);
        pdc_readers.push(ValidatedPdcReader::open(objs, &pdc_key).await?);
    }

    // Phase A: K-way descending DocKey merge across input metadata pages + batched .pdc rewrite.
    struct InputCursor {
        next_ord: u32,
        doc_count: u32,
        cached_page_idx: Option<usize>,
        cached_page: Vec<DocMeta>,
        cached_pdc_frames: Vec<(u32, Vec<PdcDoc<SearchKind>>)>,
    }

    let mut cursors: Vec<InputCursor> = pix_readers
        .iter()
        .map(|r| InputCursor {
            next_ord: 0,
            doc_count: r.footer.doc_count,
            cached_page_idx: None,
            cached_page: Vec::new(),
            cached_pdc_frames: Vec::new(),
        })
        .collect();

    let mut ord_maps: Vec<Vec<u32>> = cursors
        .iter()
        .map(|c| vec![u32::MAX; c.doc_count as usize])
        .collect();

    #[derive(Clone, Eq, PartialEq)]
    struct HeapDoc {
        key_be: [u8; 18],
        input_idx: Reverse<usize>,
        old_ord: u32,
        meta: DocMeta,
    }
    impl Ord for HeapDoc {
        fn cmp(&self, other: &Self) -> std::cmp::Ordering {
            self.key_be
                .cmp(&other.key_be)
                .then_with(|| self.input_idx.cmp(&other.input_idx))
        }
    }
    impl PartialOrd for HeapDoc {
        fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
            Some(self.cmp(other))
        }
    }

    async fn load_ord(
        cur: &mut InputCursor,
        pix: &PixReader,
        objs: &impl Objects,
        ord: u32,
    ) -> CoreResult<DocMeta> {
        let page_idx = (ord as usize) / META_PAGE_DOCS;
        let slot = (ord as usize) % META_PAGE_DOCS;
        if cur.cached_page_idx != Some(page_idx) {
            cur.cached_page = pix.read_meta_page_uncached(objs, page_idx).await?;
            cur.cached_page_idx = Some(page_idx);
        }
        cur.cached_page
            .get(slot)
            .copied()
            .ok_or_else(|| CoreError::BadRequest(format!("merge ord {ord} out of bounds")))
    }

    let mut heap: BinaryHeap<HeapDoc> = BinaryHeap::new();
    for (idx, cur) in cursors.iter_mut().enumerate() {
        if cur.next_ord < cur.doc_count {
            let ord = cur.next_ord;
            cur.next_ord += 1;
            let meta = load_ord(cur, &pix_readers[idx], objs, ord).await?;
            heap.push(HeapDoc {
                key_be: meta.doc_key().to_be_bytes(),
                input_idx: Reverse(idx),
                old_ord: ord,
                meta,
            });
        }
    }

    let (out_pix, out_ppos, out_pdc) = index_triplet_keys(uid, &out_ulid);
    let intent_exp = clock.now_ms() + cfg.intent_ttl_ms;
    on_intents
        .register_intents(&[
            ObjectIntentRow {
                key: out_pix.clone(),
                upload_id: None,
                expires_at: intent_exp,
            },
            ObjectIntentRow {
                key: out_ppos.clone(),
                upload_id: None,
                expires_at: intent_exp,
            },
            ObjectIntentRow {
                key: out_pdc.clone(),
                upload_id: None,
                expires_at: intent_exp,
            },
        ])
        .await?;

    let pool = SlabPool::global();
    let mut pdc_writer =
        StreamingPdcWriter::new(codec, BufferedObjectWriter::new(out_pdc.clone(), pool));
    let upload_sink = IntentUploadSink::new(on_intents, intent_exp);

    let mut new_metas: Vec<DocMeta> = Vec::new();
    let mut new_bitmap = RoaringBitmap::new();
    let mut new_total_tokens = 0u64;
    let mut prev_live_key: Option<[u8; 18]> = None;
    let mut max_key: Option<[u8; 18]> = None;
    let mut min_key: Option<[u8; 18]> = None;

    while let Some(top) = heap.pop() {
        let idx = top.input_idx.0;
        if cursors[idx].next_ord < cursors[idx].doc_count {
            let ord = cursors[idx].next_ord;
            cursors[idx].next_ord += 1;
            let meta = load_ord(&mut cursors[idx], &pix_readers[idx], objs, ord).await?;
            heap.push(HeapDoc {
                key_be: meta.doc_key().to_be_bytes(),
                input_idx: Reverse(idx),
                old_ord: ord,
                meta,
            });
        }

        if prev_live_key == Some(top.key_be) {
            continue;
        }
        if is_doc_dead(
            top.meta.sid,
            top.meta.seq,
            top.meta.part,
            &dead_upto,
            &dead_docs,
        ) {
            continue;
        }
        prev_live_key = Some(top.key_be);

        // Read source PdcDoc using bounded read-ahead frame cache on input `idx`.
        let cur = &mut cursors[idx];
        if !cur
            .cached_pdc_frames
            .iter()
            .any(|(b, _)| *b == top.meta.pdc_block)
        {
            let total_frames = pdc_readers[idx].frame_offsets().len().saturating_sub(1);
            let max_frame = u32::try_from(total_frames.saturating_sub(1)).unwrap_or(0);
            let end_block = top
                .meta
                .pdc_block
                .saturating_add(MERGE_PDC_BATCH_FRAMES - 1)
                .min(max_frame);
            cur.cached_pdc_frames = pdc_readers[idx]
                .read_frames(objs, codec, top.meta.pdc_block, end_block)
                .await?;
        }
        let src_doc = cur
            .cached_pdc_frames
            .iter()
            .find(|(b, _)| *b == top.meta.pdc_block)
            .and_then(|(_, docs)| docs.get(top.meta.pdc_slot as usize))
            .ok_or_else(|| {
                CoreError::BadRequest(format!(
                    "missing pdc slot {} in block {}",
                    top.meta.pdc_slot, top.meta.pdc_block
                ))
            })?;

        let new_ord = u32::try_from(new_metas.len())?;
        let slot = ord_maps[idx]
            .get_mut(top.old_ord as usize)
            .ok_or_else(|| CoreError::BadRequest("merge old_ord out of bounds".into()))?;
        *slot = new_ord;
        let (new_pdc_block, new_pdc_slot) = pdc_writer
            .push(objs, src_doc, &upload_sink)
            .await?;
        new_metas.push(DocMeta {
            sid: top.meta.sid,
            at_ms: top.meta.at_ms,
            seq: top.meta.seq,
            part: top.meta.part,
            dl: top.meta.dl,
            pdc_block: new_pdc_block,
            pdc_slot: new_pdc_slot,
        });
        new_bitmap.insert(top.meta.sid);
        new_total_tokens = new_total_tokens.saturating_add(u64::from(top.meta.dl));
        if max_key.is_none() {
            max_key = Some(top.key_be);
        }
        min_key = Some(top.key_be);
    }

    // Drop Phase A readers & frame caches before finishing .pdc and entering Phase B.
    drop(heap);
    drop(cursors);
    drop(pdc_readers);

    // If every doc in the merged splits was dead, swap old splits out with 0 replacement splits.
    if new_metas.is_empty() {
        let _ = pdc_writer.abort(objs).await;
        return Ok(CompactSplitsOutcome {
            lease_id: plan.lease_id.clone(),
            unique_ids: plan.unique_ids.clone(),
            out_segment_id: out_ulid,
            merged_segment: None,
            has_more_groups: plan.has_more_groups,
        });
    }

    // Finish Phase A: flushes .pdc and returns its 5 MiB slab to SlabPool BEFORE Phase B!
    let pdc_bytes = pdc_writer.finish(objs, &upload_sink).await?;

    // Phase B: Streaming k-way dictionary + postings + positions merge (`O(1)` per-term RAM)
    // using two 5 MiB BufferedObjectWriters (reusing Phase A's slab) + 1 MiB SequentialRangeReaders.
    let mut dict_cursors: Vec<DictStreamCursor> = pix_readers
        .iter()
        .map(|pix| DictStreamCursor::from_pix_reader(pix).map_err(CoreError::from))
        .collect::<CoreResult<Vec<_>>>()?;

    #[derive(Clone, Eq, PartialEq)]
    struct TermHeapItem {
        term: Vec<u8>,
        input_idx: usize,
        meta: TermMeta,
    }
    impl Ord for TermHeapItem {
        fn cmp(&self, other: &Self) -> std::cmp::Ordering {
            other
                .term
                .cmp(&self.term)
                .then_with(|| other.input_idx.cmp(&self.input_idx))
        }
    }
    impl PartialOrd for TermHeapItem {
        fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
            Some(self.cmp(other))
        }
    }

    let mut term_heap: BinaryHeap<TermHeapItem> = BinaryHeap::new();
    for (idx, dc) in dict_cursors.iter_mut().enumerate() {
        if let Some((term, meta)) = dc.advance(objs).await? {
            term_heap.push(TermHeapItem {
                term,
                input_idx: idx,
                meta,
            });
        }
    }

    let mut pix_seq_readers: Vec<SequentialRangeReader> = Vec::with_capacity(input_segs.len());
    let mut ppos_seq_readers: Vec<SequentialRangeReader> = Vec::with_capacity(input_segs.len());
    for (idx, seg) in input_segs.iter().enumerate() {
        let (pix_key, ppos_key, _) = index_triplet_keys(uid, &seg.id);
        pix_seq_readers.push(SequentialRangeReader::new(
            pix_key,
            pix_readers[idx].footer.post_end,
        ));
        let ppos_size = objs.head_size(&ppos_key).await?;
        ppos_seq_readers.push(SequentialRangeReader::new(ppos_key, ppos_size));
    }
    drop(pix_readers);

    let mut pix_writer = BufferedObjectWriter::new(out_pix.clone(), pool);
    let mut ppos_writer = BufferedObjectWriter::new(out_ppos.clone(), pool);

    let shared_dict_buf = SharedDictBuf::default();
    let mut dict_builder = Dictionary::<TermMetaSSTable>::builder(shared_dict_buf.clone())
        .map_err(|e| CoreError::Internal(e.into()))?;
    let mut dict_spill = DictSpillState::new(
        index_dict_spill_key(uid, &out_ulid),
        dict_spill_threshold_bytes,
    );
    let mut term_pix_blocks_scratch: Vec<u8> = Vec::new();
    let mut term_skips_scratch: Vec<SkipEntry> = Vec::new();
    let mut term_ppos_blk_scratch: Vec<u8> = Vec::new();
    let mut ord_heap: BinaryHeap<Reverse<(u32, usize)>> = BinaryHeap::new();

    while let Some(first) = term_heap.pop() {
        let cur_term = first.term.clone();
        let mut term_sources = vec![(first.input_idx, first.meta)];
        if let Some((next_term, next_meta)) = dict_cursors[first.input_idx].advance(objs).await? {
            term_heap.push(TermHeapItem {
                term: next_term,
                input_idx: first.input_idx,
                meta: next_meta,
            });
        }
        while term_heap.peek().is_some_and(|h| h.term == cur_term) {
            let item = term_heap.pop().unwrap();
            let idx = item.input_idx;
            term_sources.push((idx, item.meta));
            if let Some((next_term, next_meta)) = dict_cursors[idx].advance(objs).await? {
                term_heap.push(TermHeapItem {
                    term: next_term,
                    input_idx: idx,
                    meta: next_meta,
                });
            }
        }

        // Open block-streaming K-way posting cursors across all input segments containing `cur_term`.
        let mut streams: Vec<TermSourceStream> = Vec::with_capacity(term_sources.len());
        ord_heap.clear();
        for (idx, tmeta) in term_sources {
            if let Some(stream) = TermSourceStream::open(
                idx,
                tmeta,
                objs,
                &mut pix_seq_readers[idx],
                &mut ppos_seq_readers[idx],
                &ord_maps[idx],
            )
            .await?
            {
                let first_ord = stream.current_ord().expect("non-empty TermSourceStream");
                let slot = streams.len();
                streams.push(stream);
                ord_heap.push(Reverse((first_ord, slot)));
            }
        }
        if ord_heap.is_empty() {
            continue;
        }

        let mut pw = StreamingTermPostingWriter::begin(
            &mut term_pix_blocks_scratch,
            &mut term_skips_scratch,
            &mut term_ppos_blk_scratch,
            pix_writer.bytes_written(),
            ppos_writer.bytes_written(),
        );
        let mut last_pushed_ord: Option<u32> = None;
        while let Some(Reverse((new_ord, slot))) = ord_heap.pop() {
            let idx = streams[slot].input_idx;
            let positions = streams[slot].take_current_positions();
            if last_pushed_ord != Some(new_ord) {
                pw.push_doc(objs, &mut ppos_writer, &upload_sink, new_ord, &positions)
                    .await?;
                last_pushed_ord = Some(new_ord);
            }
            if let Some(next_ord) = streams[slot]
                .advance_after_take(
                    objs,
                    &mut pix_seq_readers[idx],
                    &mut ppos_seq_readers[idx],
                    &ord_maps[idx],
                )
                .await?
            {
                ord_heap.push(Reverse((next_ord, slot)));
            }
        }
        if let Some(out_tm) = pw
            .finish(objs, &mut pix_writer, &mut ppos_writer, &upload_sink)
            .await?
        {
            dict_builder
                .insert(&cur_term, &out_tm)
                .map_err(|e| CoreError::Internal(e.into()))?;
            dict_spill
                .maybe_spill(
                    &shared_dict_buf,
                    objs,
                    pool,
                    on_intents,
                    intent_exp,
                    &upload_sink,
                )
                .await?;
        }
    }

    drop(term_heap);
    drop(dict_cursors);
    drop(pix_seq_readers);
    drop(ppos_seq_readers);
    drop(ord_maps);
    drop(ord_heap);
    drop(term_pix_blocks_scratch);
    drop(term_skips_scratch);
    drop(term_ppos_blk_scratch);

    let ppos_bytes = ppos_writer.finish(objs).await?;
    let _ = dict_builder
        .finish()
        .map_err(|e| CoreError::Internal(e.into()))?;
    let (dict_source, spilled_dict_key) = dict_spill
        .finish(shared_dict_buf, objs, &upload_sink)
        .await?;

    let doc_count = u32::try_from(new_metas.len())?;
    let min_key = min_key.unwrap();
    let max_key = max_key.unwrap();
    let pix_bytes = finalize_pix_streaming_dict(
        objs,
        pix_writer,
        &upload_sink,
        &new_metas,
        dict_source,
        doc_count,
        new_total_tokens,
        min_key,
        max_key,
    )
    .await?;
    drop(new_metas);
    if let Some(spill_key) = spilled_dict_key {
        let _ = objs.delete_batch(&[spill_key]).await;
    }

    let mut sid_bitmap_bytes = Vec::with_capacity(new_bitmap.serialized_size());
    new_bitmap
        .serialize_into(&mut sid_bitmap_bytes)
        .map_err(|e| CoreError::Internal(e.into()))?;

    let total_bytes = pix_bytes + ppos_bytes + pdc_bytes;
    let out_row = IndexSegmentRow {
        id: out_ulid.clone(),
        byte_size: total_bytes,
        pix_bytes,
        ppos_bytes,
        pdc_bytes,
        min_key,
        max_key,
        docs: doc_count,
        tokens: new_total_tokens,
        sid_bitmap: sid_bitmap_bytes,
        rules_ver: min_rules_ver,
        built_gen: plan.lease_gen,
    };

    Ok(CompactSplitsOutcome {
        lease_id: plan.lease_id.clone(),
        unique_ids: plan.unique_ids.clone(),
        out_segment_id: out_ulid,
        merged_segment: Some(out_row),
        has_more_groups: plan.has_more_groups,
    })
}

/// Stage 3 (`commit_compact_splits_tx`, pure `MetaTx`, zero `Objects`):
/// verifies the `'merge'` lease fence, consumes intents, swaps `index_segments`, retires old
/// segment triplets, deletes the lease, bumps `catalog_rev`, and purges eligible tombstones.
pub fn commit_compact_splits_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    outcome: &CompactSplitsOutcome,
    commit_now: i64,
) -> CoreResult<(Option<IndexSegmentInfo>, usize)> {
    verify_merge_fence(tx, &outcome.lease_id, &outcome.unique_ids, commit_now)
        .map_err(downcast_core_err)?;
    let (out_pix, out_ppos, out_pdc) = index_triplet_keys(uid, &outcome.out_segment_id);
    let spill_key = index_dict_spill_key(uid, &outcome.out_segment_id);
    let delete_after = commit_now + cfg.grace_delete_ms;
    match &outcome.merged_segment {
        None => {
            let _ = catalog::consume_unexpired_intents(tx, &[out_pix, out_ppos, out_pdc], commit_now);
            if tx.execute("DELETE FROM object_intents WHERE key = ?1", sql_params!(&spill_key))? > 0
            {
                catalog::insert_retired_object(tx, &spill_key, None, false, commit_now)?;
            }
            catalog::delete_index_segments(tx, &outcome.unique_ids)?;
            retire_segment_triplets(tx, uid, &outcome.unique_ids, delete_after)?;
            catalog::delete_flush_lease(tx, &outcome.lease_id)?;
            catalog::bump_catalog_rev(tx)?;
            let purged = purge_eligible_tombstones(tx, commit_now)?;
            Ok((None, purged))
        }
        Some(out_row) => {
            let intents_ok = catalog::consume_unexpired_intents(
                tx,
                &[out_pix, out_ppos, out_pdc],
                commit_now,
            )?;
            if !intents_ok {
                return Err(CoreError::Conflict("merge object_intents expired".into()));
            }
            if tx.execute("DELETE FROM object_intents WHERE key = ?1", sql_params!(&spill_key))? > 0
            {
                catalog::insert_retired_object(tx, &spill_key, None, false, commit_now)?;
            }
            catalog::delete_index_segments(tx, &outcome.unique_ids)?;
            catalog::insert_index_segment(tx, out_row)?;
            retire_segment_triplets(tx, uid, &outcome.unique_ids, delete_after)?;
            catalog::delete_flush_lease(tx, &outcome.lease_id)?;
            catalog::bump_catalog_rev(tx)?;
            let purged = purge_eligible_tombstones(tx, commit_now)?;
            Ok((Some(IndexSegmentInfo::from_row(out_row)?), purged))
        }
    }
}

/// Streams a k-way merge of `input_ids` splits under a `'merge'` lease, physically dropping any
/// documents covered by `index_dead_upto` / `index_dead_doc` at `lease_gen`, rewriting `.pdc`
/// `1:1` in `local_ord` order, and retiring old objects (`+grace_delete_ms`).
#[allow(clippy::too_many_arguments)]
pub async fn merge_index_segments(
    cfg: &EngineConfig,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    uid: &str,
    input_ids: &[String],
) -> CoreResult<Option<IndexSegmentInfo>> {
    merge_index_segments_inner(cfg, meta, objs, codec, clock, id_gen, uid, input_ids)
        .await
        .map(|(seg, _)| seg)
}

#[allow(clippy::too_many_arguments)]
async fn merge_index_segments_inner(
    cfg: &EngineConfig,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    uid: &str,
    input_ids: &[String],
) -> CoreResult<(Option<IndexSegmentInfo>, usize)> {
    let now_ms = clock.now_ms();
    let Some(plan) = meta
        .tx(|tx| {
            Ok(plan_compact_splits_tx(
                tx,
                cfg,
                now_ms,
                id_gen,
                input_ids,
                false,
                usize::MAX,
                500,
            )?)
        })
        .map_err(downcast_core_err)?
    else {
        return Ok((None, 0));
    };

    let lease_id = plan.lease_id.clone();
    let result = async {
        let intent_sink = MetaIntentSink(meta);
        let outcome =
            execute_compact_splits(cfg, uid, &plan, objs, codec, clock, id_gen, &intent_sink)
                .await?;
        let commit_now = clock.now_ms();
        meta.tx(|tx| Ok(commit_compact_splits_tx(tx, cfg, uid, &outcome, commit_now)?))
            .map_err(downcast_core_err)
    }
    .await;

    if result.is_err() {
        let _ = meta.tx(|tx| {
            let _ = catalog::delete_flush_lease(tx, &lease_id);
            Ok(())
        });
    }
    result
}

/// Runs tombstone rewrite merges + size-tiered merges and purges eligible tombstones.
pub async fn sweep_search_tombstones(
    cfg: &EngineConfig,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    uid: &str,
) -> CoreResult<usize> {
    let mut total_purged = 0usize;
    let now_ms = clock.now_ms();
    let rewrite_ids = plan_tombstone_rewrites(cfg, meta, objs, uid, now_ms).await?;
    for id in rewrite_ids {
        match merge_index_segments_inner(cfg, meta, objs, codec, clock, id_gen, uid, &[id]).await {
            Ok((_, purged)) => total_purged += purged,
            Err(CoreError::Conflict(_) | CoreError::NotFound(_)) => {}
            Err(e) => return Err(e),
        }
    }
    let tier_now = clock.now_ms();
    let tier_groups: Vec<Vec<String>> = meta
        .read(|r| Ok(plan_size_tiered_merges(cfg, r, tier_now)?))
        .map_err(downcast_core_err)?;
    for group in tier_groups {
        match merge_index_segments_inner(cfg, meta, objs, codec, clock, id_gen, uid, &group).await {
            Ok((_, purged)) => total_purged += purged,
            Err(CoreError::Conflict(_) | CoreError::NotFound(_)) => {}
            Err(e) => return Err(e),
        }
    }
    let purged = meta
        .tx(|tx| Ok(purge_eligible_tombstones(tx, clock.now_ms())?))
        .map_err(downcast_core_err)?;
    Ok(total_purged + purged)
}
