//! Search index catalog helpers (`search_hot`, `index_segments`, `flush_leases`,
//! `index_dead_upto`, and `index_dead_doc`), respecting the `<= 90` bind-parameter cap.

use std::collections::BTreeSet;

use anyhow::Result;
use serde::{Deserialize, Serialize};

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx, SqlRow, SqlVal, assert_bind_limit};
use crate::util::serde_b64;

use super::{
    PoisonJobAction, assert_row_bound, blob_fixed, chunk_params, dedup_strs, delete_in_chunks,
    placeholders, record_poison_attempt,
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHotRow {
    pub hot_seq: i64,
    pub sid: u32,
    pub seq: u32,
    pub part: u16,
    pub at_ms: i64,
    pub kind: u8,
    pub entry_id: Option<String>,
    pub rules_ver: u32,
    pub text_xxh3: u64,
    pub text: String,
}

const SEARCH_HOT_COLS: &str =
    "hot_seq, sid, seq, part, at_ms, kind, entry_id, rules_ver, text_xxh3, text";

fn search_hot_from_row(r: &SqlRow) -> Result<SearchHotRow> {
    decode_row!(r => SearchHotRow {
        hot_seq, sid, seq, part, at_ms, kind, entry_id, rules_ver,
        text_xxh3: |c| Ok(u64::from_be_bytes(blob_fixed::<8>(c, "search_hot.text_xxh3")?)),
        text,
    })
}

pub fn list_search_hot_after(
    r: &dyn MetaRead,
    after_hot_seq: i64,
    byte_budget: usize,
    max_docs: usize,
) -> Result<Vec<SearchHotRow>> {
    let page_limit = 512usize.min(max_docs.max(1));
    let mut out = Vec::new();
    let mut cursor = after_hot_seq;
    let mut bytes_acc = 0usize;
    let mut last_sid_seq: Option<(u32, u32)> = None;
    let sql = format!(
        "SELECT {SEARCH_HOT_COLS} FROM search_hot WHERE hot_seq > ?1 ORDER BY hot_seq ASC LIMIT ?2"
    );

    'outer: loop {
        let rows = r.query(&sql, sql_params!(cursor, page_limit as i64))?;
        if rows.is_empty() {
            break;
        }
        let fetched = rows.len();
        for row in rows {
            let item = search_hot_from_row(&row)?;
            cursor = item.hot_seq;
            let same_entry = last_sid_seq == Some((item.sid, item.seq));
            if !out.is_empty()
                && !same_entry
                && (bytes_acc >= byte_budget || out.len() >= max_docs)
            {
                break 'outer;
            }
            bytes_acc = bytes_acc.saturating_add(item.text.len() + 96);
            last_sid_seq = Some((item.sid, item.seq));
            out.push(item);
        }
        if fetched < page_limit {
            break;
        }
    }
    Ok(out)
}

pub fn list_search_hot_desc(
    r: &dyn MetaRead,
    before_hot_seq: Option<i64>,
    limit: usize,
) -> Result<Vec<SearchHotRow>> {
    let lim = limit.max(1) as i64;
    match before_hot_seq {
        Some(before) => r.query_map(
            &format!(
                "SELECT {SEARCH_HOT_COLS} FROM search_hot WHERE hot_seq < ?1 ORDER BY hot_seq DESC LIMIT ?2"
            ),
            sql_params!(before, lim),
            search_hot_from_row,
        ),
        None => r.query_map(
            &format!("SELECT {SEARCH_HOT_COLS} FROM search_hot ORDER BY hot_seq DESC LIMIT ?1"),
            sql_params!(lim),
            search_hot_from_row,
        ),
    }
}

pub fn list_search_hot_by_sid_seq(
    r: &dyn MetaRead,
    sid: u32,
    seq: u32,
) -> Result<Vec<SearchHotRow>> {
    r.query_map(
        &format!("SELECT {SEARCH_HOT_COLS} FROM search_hot WHERE sid = ?1 AND seq = ?2 ORDER BY part ASC"),
        sql_params!(sid, seq),
        search_hot_from_row,
    )
}

pub fn delete_search_hot_upto(tx: &mut dyn MetaTx, max_hot_seq: i64) -> Result<usize> {
    tx.execute("DELETE FROM search_hot WHERE hot_seq <= ?1", sql_params!(max_hot_seq))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexSegmentRow {
    pub id: String,
    pub byte_size: u64,
    pub pix_bytes: u64,
    pub ppos_bytes: u64,
    pub pdc_bytes: u64,
    #[serde(with = "serde_b64::array")]
    pub min_key: [u8; 18],
    #[serde(with = "serde_b64::array")]
    pub max_key: [u8; 18],
    pub docs: u32,
    pub tokens: u64,
    #[serde(with = "serde_b64::vec")]
    pub sid_bitmap: Vec<u8>,
    pub rules_ver: u32,
    pub built_gen: u64,
}

const INDEX_SEGMENT_COLS: &str =
    "id, byte_size, pix_bytes, ppos_bytes, pdc_bytes, min_key, max_key, docs, tokens, sid_bitmap, rules_ver, built_gen";

fn index_segment_from_row(r: &SqlRow) -> Result<IndexSegmentRow> {
    decode_row!(r => IndexSegmentRow {
        id, byte_size, pix_bytes, ppos_bytes, pdc_bytes,
        min_key: |c| blob_fixed::<18>(c, "index_segments.min_key"),
        max_key: |c| blob_fixed::<18>(c, "index_segments.max_key"),
        docs, tokens, sid_bitmap, rules_ver, built_gen,
    })
}

pub fn insert_index_segment(tx: &mut dyn MetaTx, seg: &IndexSegmentRow) -> Result<()> {
    assert_row_bound("index_segments", seg.id.len() + seg.sid_bitmap.len() + 160)?;
    tx.execute(
        &format!(
            "INSERT INTO index_segments ({INDEX_SEGMENT_COLS})
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"
        ),
        sql_params!(
            &seg.id,
            i64::try_from(seg.byte_size)?,
            i64::try_from(seg.pix_bytes)?,
            i64::try_from(seg.ppos_bytes)?,
            i64::try_from(seg.pdc_bytes)?,
            seg.min_key.as_slice(),
            seg.max_key.as_slice(),
            seg.docs,
            i64::try_from(seg.tokens)?,
            &seg.sid_bitmap,
            seg.rules_ver,
            i64::try_from(seg.built_gen)?,
        ),
    )?;
    Ok(())
}

pub fn list_index_segments(r: &dyn MetaRead) -> Result<Vec<IndexSegmentRow>> {
    r.query_map(
        &format!("SELECT {INDEX_SEGMENT_COLS} FROM index_segments ORDER BY max_key DESC, id DESC"),
        &[],
        index_segment_from_row,
    )
}

pub fn count_index_segments_by_ids(r: &dyn MetaRead, ids: &[String]) -> Result<usize> {
    if ids.is_empty() {
        return Ok(0);
    }
    let unique = dedup_strs(ids);
    let mut total = 0usize;
    for chunk in chunk_params(&unique, 0, 1) {
        let sql = format!(
            "SELECT COUNT(*) FROM index_segments WHERE id IN ({})",
            placeholders(1, chunk.len())
        );
        let params: Vec<SqlVal> = chunk.iter().map(|&id| id.into()).collect();
        assert_bind_limit(&params)?;
        total += usize::try_from(r.query_count(&sql, &params)?)?;
    }
    Ok(total)
}

pub fn delete_index_segments(tx: &mut dyn MetaTx, ids: &[String]) -> Result<usize> {
    if ids.is_empty() {
        return Ok(0);
    }
    delete_in_chunks(tx, "DELETE FROM index_segments WHERE id IN", &dedup_strs(ids))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FlushLeaseRow {
    pub lease_id: String,
    pub kind: String,
    pub start_hot_seq: Option<i64>,
    pub max_hot_seq: Option<i64>,
    pub input_ids: Option<String>,
    pub lease_gen: u64,
    pub expires_at: i64,
    pub attempt_count: i64,
    pub quarantined_at: Option<i64>,
}

const FLUSH_LEASE_COLS: &str =
    "lease_id, kind, start_hot_seq, max_hot_seq, input_ids, lease_gen, expires_at, attempt_count, quarantined_at";

fn flush_lease_from_row(r: &SqlRow) -> Result<FlushLeaseRow> {
    decode_row!(r => FlushLeaseRow {
        lease_id, kind, start_hot_seq, max_hot_seq, input_ids, lease_gen, expires_at, attempt_count, quarantined_at,
    })
}

pub fn purge_expired_flush_leases(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    tx.execute(
        "DELETE FROM flush_leases WHERE expires_at <= ?1 AND quarantined_at IS NULL",
        sql_params!(now_ms),
    )
}

pub fn list_flush_leases(r: &dyn MetaRead) -> Result<Vec<FlushLeaseRow>> {
    r.query_map(
        &format!("SELECT {FLUSH_LEASE_COLS} FROM flush_leases ORDER BY lease_gen ASC, lease_id ASC"),
        &[],
        flush_lease_from_row,
    )
}

pub fn get_flush_lease(r: &dyn MetaRead, lease_id: &str) -> Result<Option<FlushLeaseRow>> {
    r.query_opt_map(
        &format!("SELECT {FLUSH_LEASE_COLS} FROM flush_leases WHERE lease_id = ?1"),
        sql_params!(lease_id),
        flush_lease_from_row,
    )
}

pub fn record_flush_lease_attempt(
    tx: &mut dyn MetaTx,
    lease_id: &str,
    now_ms: i64,
) -> Result<PoisonJobAction> {
    let Some(row) = get_flush_lease(tx, lease_id)? else {
        return Ok(PoisonJobAction::Quarantined);
    };
    record_poison_attempt(
        tx,
        "flush_leases",
        "lease_id",
        lease_id.into(),
        row.attempt_count,
        row.quarantined_at,
        now_ms,
    )
}

pub fn quarantine_flush_lease(tx: &mut dyn MetaTx, lease_id: &str, now_ms: i64) -> Result<()> {
    tx.execute(
        "UPDATE flush_leases SET attempt_count = MAX(attempt_count, 3), quarantined_at = COALESCE(quarantined_at, ?2) WHERE lease_id = ?1",
        sql_params!(lease_id, now_ms),
    )?;
    Ok(())
}

pub fn try_acquire_flush_lease(
    tx: &mut dyn MetaTx,
    lease_id: &str,
    start_hot_seq: i64,
    max_hot_seq: i64,
    lease_gen: u64,
    expires_at: i64,
    now_ms: i64,
) -> Result<bool> {
    purge_expired_flush_leases(tx, now_ms)?;
    if tx.exists("SELECT 1 FROM flush_leases WHERE kind = 'flush' LIMIT 1", &[])? {
        return Ok(false);
    }
    tx.execute(
        "INSERT INTO flush_leases (lease_id, kind, start_hot_seq, max_hot_seq, input_ids, lease_gen, expires_at)
         VALUES (?1, 'flush', ?2, ?3, NULL, ?4, ?5)",
        sql_params!(
            lease_id,
            start_hot_seq,
            max_hot_seq,
            i64::try_from(lease_gen)?,
            expires_at,
        ),
    )?;
    Ok(true)
}

pub fn try_acquire_merge_lease(
    tx: &mut dyn MetaTx,
    lease_id: &str,
    input_ids: &[String],
    lease_gen: u64,
    expires_at: i64,
    now_ms: i64,
) -> Result<bool> {
    purge_expired_flush_leases(tx, now_ms)?;
    let wanted: BTreeSet<&str> = input_ids.iter().map(String::as_str).collect();
    for raw in tx.query_col::<String>(
        "SELECT input_ids FROM flush_leases WHERE kind = 'merge' AND input_ids IS NOT NULL",
        &[],
    )? {
        let active: Vec<String> = serde_json::from_str(&raw)?;
        if active.iter().any(|id| wanted.contains(id.as_str())) {
            return Ok(false);
        }
    }
    let input_json = serde_json::to_string(input_ids)?;
    assert_row_bound("flush_leases", lease_id.len() + input_json.len() + 64)?;
    tx.execute(
        "INSERT INTO flush_leases (lease_id, kind, start_hot_seq, max_hot_seq, input_ids, lease_gen, expires_at)
         VALUES (?1, 'merge', NULL, NULL, ?2, ?3, ?4)",
        sql_params!(lease_id, input_json, i64::try_from(lease_gen)?, expires_at),
    )?;
    Ok(true)
}

pub fn delete_flush_lease(tx: &mut dyn MetaTx, lease_id: &str) -> Result<usize> {
    tx.execute("DELETE FROM flush_leases WHERE lease_id = ?1", sql_params!(lease_id))
}

pub fn min_open_lease_gen(r: &dyn MetaRead) -> Result<Option<u64>> {
    Ok(r.query_scalar::<Option<u64>>("SELECT MIN(lease_gen) FROM flush_leases", &[])?
        .flatten())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeadUptoRow {
    pub sid: u32,
    pub upto_seq: u32,
    pub dead_gen: u64,
    pub at: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeadDocRow {
    pub sid: u32,
    pub seq: u32,
    pub part: u16,
    pub dead_gen: u64,
    pub at: i64,
}

pub fn list_dead_upto(r: &dyn MetaRead) -> Result<Vec<DeadUptoRow>> {
    r.query_map(
        "SELECT sid, upto_seq, gen, at FROM index_dead_upto ORDER BY sid ASC",
        &[],
        |row| decode_row!(row => DeadUptoRow { sid, upto_seq, dead_gen, at }),
    )
}

pub fn list_dead_doc(r: &dyn MetaRead) -> Result<Vec<DeadDocRow>> {
    r.query_map(
        "SELECT sid, seq, part, gen, at FROM index_dead_doc ORDER BY sid ASC, seq ASC, part ASC",
        &[],
        |row| decode_row!(row => DeadDocRow { sid, seq, part, dead_gen, at }),
    )
}

pub fn delete_dead_upto_sids(tx: &mut dyn MetaTx, sids: &[u32]) -> Result<usize> {
    if sids.is_empty() {
        return Ok(0);
    }
    let unique: Vec<u32> = sids.iter().copied().collect::<BTreeSet<_>>().into_iter().collect();
    delete_in_chunks(tx, "DELETE FROM index_dead_upto WHERE sid IN", &unique)
}

pub fn delete_dead_doc_keys(tx: &mut dyn MetaTx, keys: &[(u32, u32, u16)]) -> Result<usize> {
    if keys.is_empty() {
        return Ok(0);
    }
    let unique: Vec<(u32, u32, u16)> = keys.iter().copied().collect::<BTreeSet<_>>().into_iter().collect();
    let mut deleted = 0usize;
    for chunk in chunk_params(&unique, 0, 3) {
        let mut conds = Vec::with_capacity(chunk.len());
        let mut params = Vec::with_capacity(chunk.len() * 3);
        for (idx, &(sid, seq, part)) in chunk.iter().enumerate() {
            let base = idx * 3 + 1;
            conds.push(format!("(sid = ?{base} AND seq = ?{} AND part = ?{})", base + 1, base + 2));
            params.extend([SqlVal::from(sid), SqlVal::from(seq), SqlVal::from(part)]);
        }
        assert_bind_limit(&params)?;
        deleted += tx.execute(&format!("DELETE FROM index_dead_doc WHERE {}", conds.join(" OR ")), &params)?;
    }
    Ok(deleted)
}
