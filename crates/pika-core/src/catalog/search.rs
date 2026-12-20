//! Search index catalog helpers (`search_hot`, `index_segments`, `flush_leases`,
//! `index_dead_upto`, and `index_dead_doc`), respecting the `<= 90` bind-parameter cap.

use std::collections::BTreeSet;
use std::io::{self, Write};

use anyhow::Result;
use serde::{Deserialize, Serialize};

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx, SqlVal, assert_bind_limit};
use crate::util::serde_b64;

use super::macros::encode_u64_checked;
use super::{
    PoisonJobAction, assert_row_bound, blob_fixed, chunk_params, dedup_strs, delete_in_chunks,
    placeholders, record_poison_attempt,
};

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

fn serialized_json_len<T: Serialize>(v: &T) -> usize {
    let mut cw = CountingWriter(0);
    let _ = serde_json::to_writer(&mut cw, v);
    cw.0
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct SearchHotRow => "search_hot" {
        pub hot_seq: i64,
        pub sid: u32,
        pub seq: u32,
        pub part: u16,
        pub at_ms: i64,
        pub kind: u8,
        pub entry_id: Option<String>,
        pub rules_ver: u32,
        pub text_xxh3: u64 {
            decode = |c| Ok(u64::from_be_bytes(blob_fixed::<8>(c, "search_hot.text_xxh3")?)),
        },
        pub text: String,
    }
}

pub fn list_search_hot_after(
    r: &dyn MetaRead,
    after_hot_seq: i64,
    byte_budget: usize,
    max_docs: usize,
) -> Result<Vec<SearchHotRow>> {
    let page_limit = 16usize.min(max_docs.max(1));
    let mut out = Vec::new();
    let mut cursor = after_hot_seq;
    let mut bytes_acc = 0usize;
    let mut last_sid_seq: Option<(u32, u32)> = None;
    let sql = format!(
        "SELECT {} FROM {} WHERE hot_seq > ?1 ORDER BY hot_seq ASC LIMIT ?2",
        SearchHotRow::COLS,
        SearchHotRow::TABLE,
    );

    'outer: loop {
        let rows = r.query(&sql, sql_params!(cursor, page_limit as i64))?;
        if rows.is_empty() {
            break;
        }
        let fetched = rows.len();
        for row in rows {
            let item = SearchHotRow::from_row(&row)?;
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

/// Fetches `search_hot` rows after `after_hot_seq` in `<= 16`-row SQL batches under an exact
/// serialized JSON byte budget (`RFC-009` §6.1 `4A.2`).
///
/// Buffers one complete `(sid, seq)` group at a time so every entry fitting within
/// `json_byte_budget` stays strictly indivisible in a single `.pdc` split. Only when `out` is
/// still empty (e.g., a legacy `v0.3.0` multi-part entry alone exceeding `json_byte_budget`)
/// does it split at a part boundary, always admitting at least 1 row.
pub fn list_search_hot_after_serialized(
    r: &dyn MetaRead,
    after_hot_seq: i64,
    json_byte_budget: usize,
    max_docs: usize,
) -> Result<Vec<SearchHotRow>> {
    let max_docs = max_docs.max(1);
    let page_limit = 16usize.min(max_docs);
    let mut out = Vec::new();
    let mut out_bytes = 0usize;
    let mut pending_group: Vec<SearchHotRow> = Vec::new();
    let mut pending_bytes = 0usize;
    let mut pending_key: Option<(u32, u32)> = None;
    let mut cursor = after_hot_seq;
    let sql = format!(
        "SELECT {} FROM {} WHERE hot_seq > ?1 ORDER BY hot_seq ASC LIMIT ?2",
        SearchHotRow::COLS,
        SearchHotRow::TABLE,
    );

    'outer: loop {
        let rows = r.query(&sql, sql_params!(cursor, page_limit as i64))?;
        if rows.is_empty() {
            break;
        }
        let fetched = rows.len();
        for row in rows {
            let item = SearchHotRow::from_row(&row)?;
            cursor = item.hot_seq;
            let key = (item.sid, item.seq);
            let item_bytes = serialized_json_len(&item).saturating_add(1);

            if pending_key.is_some() && pending_key != Some(key) {
                // Commit the completed previous group (which was already validated to fit).
                out.append(&mut pending_group);
                out_bytes = out_bytes.saturating_add(pending_bytes);
                pending_bytes = 0;
                if out_bytes >= json_byte_budget || out.len() >= max_docs {
                    break 'outer;
                }
            }

            let next_bytes = out_bytes
                .saturating_add(pending_bytes)
                .saturating_add(item_bytes);
            let next_docs = out.len().saturating_add(pending_group.len()).saturating_add(1);

            if !out.is_empty() && (next_bytes > json_byte_budget || next_docs > max_docs) {
                // Reject the entire in-progress group so it stays intact for the next flush.
                pending_group.clear();
                break 'outer;
            }

            if out.is_empty()
                && !pending_group.is_empty()
                && (next_bytes > json_byte_budget || next_docs > max_docs)
            {
                // First group alone exceeds budget (legacy v0.3.0 multi-part entry): flush the
                // prefix collected so far and split cleanly at the part boundary.
                out.append(&mut pending_group);
                break 'outer;
            }

            pending_key = Some(key);
            pending_bytes = pending_bytes.saturating_add(item_bytes);
            pending_group.push(item);

            // If this single first row alone already met/exceeded the budget, admit it and stop
            // once `out` is empty and no more rows can fit.
            if out.is_empty()
                && pending_group.len() == 1
                && (pending_bytes >= json_byte_budget || max_docs == 1)
            {
                out.append(&mut pending_group);
                break 'outer;
            }
        }
        if fetched < page_limit {
            break;
        }
    }

    if !pending_group.is_empty() {
        out.append(&mut pending_group);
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
                "SELECT {} FROM {} WHERE hot_seq < ?1 ORDER BY hot_seq DESC LIMIT ?2",
                SearchHotRow::COLS,
                SearchHotRow::TABLE,
            ),
            sql_params!(before, lim),
            SearchHotRow::from_row,
        ),
        None => r.query_map(
            &format!(
                "SELECT {} FROM {} ORDER BY hot_seq DESC LIMIT ?1",
                SearchHotRow::COLS,
                SearchHotRow::TABLE,
            ),
            sql_params!(lim),
            SearchHotRow::from_row,
        ),
    }
}

pub fn list_search_hot_by_sid_seq(
    r: &dyn MetaRead,
    sid: u32,
    seq: u32,
) -> Result<Vec<SearchHotRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE sid = ?1 AND seq = ?2 ORDER BY part ASC",
            SearchHotRow::COLS,
            SearchHotRow::TABLE,
        ),
        sql_params!(sid, seq),
        SearchHotRow::from_row,
    )
}

pub fn delete_search_hot_upto(tx: &mut dyn MetaTx, max_hot_seq: i64) -> Result<usize> {
    tx.execute("DELETE FROM search_hot WHERE hot_seq <= ?1", sql_params!(max_hot_seq))
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct IndexSegmentRow => "index_segments" (insert) {
        pub id: String,
        pub byte_size: u64 { encode = encode_u64_checked },
        pub pix_bytes: u64 { encode = encode_u64_checked },
        pub ppos_bytes: u64 { encode = encode_u64_checked },
        pub pdc_bytes: u64 { encode = encode_u64_checked },
        #[serde(with = "serde_b64::array")]
        pub min_key: [u8; 18] {
            decode = |c| blob_fixed::<18>(c, "index_segments.min_key"),
            encode = |v| Ok(v.as_slice().into()),
        },
        #[serde(with = "serde_b64::array")]
        pub max_key: [u8; 18] {
            decode = |c| blob_fixed::<18>(c, "index_segments.max_key"),
            encode = |v| Ok(v.as_slice().into()),
        },
        pub docs: u32,
        pub tokens: u64 { encode = encode_u64_checked },
        #[serde(with = "serde_b64::vec")]
        pub sid_bitmap: Vec<u8>,
        pub rules_ver: u32,
        pub built_gen: u64 { encode = encode_u64_checked },
    }
}

pub fn insert_index_segment(tx: &mut dyn MetaTx, seg: &IndexSegmentRow) -> Result<()> {
    assert_row_bound("index_segments", seg.id.len() + seg.sid_bitmap.len() + 160)?;
    seg.insert(tx)
}

pub fn list_index_segments(r: &dyn MetaRead) -> Result<Vec<IndexSegmentRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} ORDER BY max_key DESC, id DESC",
            IndexSegmentRow::COLS,
            IndexSegmentRow::TABLE,
        ),
        &[],
        IndexSegmentRow::from_row,
    )
}

pub fn list_index_segments_by_ids(
    r: &dyn MetaRead,
    ids: &[String],
) -> Result<Vec<IndexSegmentRow>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let unique = dedup_strs(ids);
    let mut out = Vec::with_capacity(unique.len());
    for chunk in chunk_params(&unique, 0, 1) {
        let sql = format!(
            "SELECT {} FROM {} WHERE id IN ({})",
            IndexSegmentRow::COLS,
            IndexSegmentRow::TABLE,
            placeholders(1, chunk.len()),
        );
        let params: Vec<SqlVal> = chunk.iter().map(|&id| id.into()).collect();
        assert_bind_limit(&params)?;
        out.extend(r.query_map(&sql, &params, IndexSegmentRow::from_row)?);
    }
    Ok(out)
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

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct FlushLeaseRow => "flush_leases" {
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
}

pub fn purge_expired_flush_leases(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    tx.execute(
        "DELETE FROM flush_leases WHERE expires_at <= ?1 AND quarantined_at IS NULL",
        sql_params!(now_ms),
    )
}

pub fn list_flush_leases(r: &dyn MetaRead) -> Result<Vec<FlushLeaseRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} ORDER BY lease_gen ASC, lease_id ASC",
            FlushLeaseRow::COLS,
            FlushLeaseRow::TABLE,
        ),
        &[],
        FlushLeaseRow::from_row,
    )
}

pub fn get_flush_lease(r: &dyn MetaRead, lease_id: &str) -> Result<Option<FlushLeaseRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE lease_id = ?1",
            FlushLeaseRow::COLS,
            FlushLeaseRow::TABLE,
        ),
        sql_params!(lease_id),
        FlushLeaseRow::from_row,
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

/// Atomically deletes `lease_id` and returns `true` iff 1 unexpired (`expires_at > now_ms`) row
/// was deleted (`RFC-009` §6.1 `4A.2`). Cleans up any stale expired row with `lease_id` while
/// returning `false` so expired/superseded workers never decrement durable `attempt_count`.
pub fn delete_live_flush_lease(
    tx: &mut dyn MetaTx,
    lease_id: &str,
    now_ms: i64,
) -> Result<bool> {
    let deleted_live = tx.execute(
        "DELETE FROM flush_leases WHERE lease_id = ?1 AND expires_at > ?2",
        sql_params!(lease_id, now_ms),
    )?;
    if deleted_live > 0 {
        return Ok(true);
    }
    let _ = tx.execute(
        "DELETE FROM flush_leases WHERE lease_id = ?1",
        sql_params!(lease_id),
    )?;
    Ok(false)
}

pub fn insert_seal_lease(
    tx: &mut dyn MetaTx,
    lease_id: &str,
    stream_id: i64,
    expires_at: i64,
) -> Result<()> {
    tx.execute(
        "INSERT INTO flush_leases (lease_id, kind, start_hot_seq, max_hot_seq, input_ids, lease_gen, expires_at)
         VALUES (?1, 'seal', ?2, NULL, NULL, 0, ?3)",
        sql_params!(lease_id, stream_id, expires_at),
    )?;
    Ok(())
}

pub fn min_live_lease_expiry_for_kind(
    r: &dyn MetaRead,
    kind: &str,
    now_ms: i64,
) -> Result<Option<i64>> {
    r.query_opt(
        "SELECT MIN(expires_at) FROM flush_leases WHERE kind = ?1 AND expires_at > ?2",
        sql_params!(kind, now_ms),
    )?
    .map(|row| row.get_opt_i64(0))
    .transpose()
    .map(Option::flatten)
}

pub fn min_live_seal_lease_expiry(
    r: &dyn MetaRead,
    stream_id: i64,
    now_ms: i64,
) -> Result<Option<i64>> {
    r.query_opt(
        "SELECT MIN(expires_at) FROM flush_leases WHERE kind = 'seal' AND start_hot_seq = ?1 AND expires_at > ?2",
        sql_params!(stream_id, now_ms),
    )?
    .map(|row| row.get_opt_i64(0))
    .transpose()
    .map(Option::flatten)
}

pub fn min_open_lease_gen(r: &dyn MetaRead, now_ms: i64) -> Result<Option<u64>> {
    Ok(r.query_scalar::<Option<u64>>(
        "SELECT MIN(lease_gen) FROM flush_leases WHERE kind IN ('flush', 'merge') AND expires_at > ?1",
        sql_params!(now_ms),
    )?
    .flatten())
}

sql_table_row! {
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub struct DeadUptoRow => "index_dead_upto" {
        pub sid: u32,
        pub upto_seq: u32,
        pub dead_gen: u64 { col = "gen" },
        pub at: i64,
    }
}

sql_table_row! {
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub struct DeadDocRow => "index_dead_doc" {
        pub sid: u32,
        pub seq: u32,
        pub part: u16,
        pub dead_gen: u64 { col = "gen" },
        pub at: i64,
    }
}

pub fn list_dead_upto(r: &dyn MetaRead) -> Result<Vec<DeadUptoRow>> {
    r.query_map(
        &format!("SELECT {} FROM {} ORDER BY sid ASC", DeadUptoRow::COLS, DeadUptoRow::TABLE),
        &[],
        DeadUptoRow::from_row,
    )
}

/// Paginates `index_dead_upto` strictly ascending by `sid` WITHOUT filtering by `gen`
/// (`RFC-009` §6.1 `4A.2`: `ON CONFLICT DO UPDATE` overwrites `gen` in place).
pub fn list_dead_upto_page(
    r: &dyn MetaRead,
    after_sid: Option<u32>,
    limit: usize,
) -> Result<Vec<DeadUptoRow>> {
    let lim = i64::try_from(limit.max(1)).unwrap_or(i64::MAX);
    match after_sid {
        Some(sid) => r.query_map(
            &format!(
                "SELECT {} FROM {} WHERE sid > ?1 ORDER BY sid ASC LIMIT ?2",
                DeadUptoRow::COLS,
                DeadUptoRow::TABLE,
            ),
            sql_params!(sid, lim),
            DeadUptoRow::from_row,
        ),
        None => r.query_map(
            &format!(
                "SELECT {} FROM {} ORDER BY sid ASC LIMIT ?1",
                DeadUptoRow::COLS,
                DeadUptoRow::TABLE,
            ),
            sql_params!(lim),
            DeadUptoRow::from_row,
        ),
    }
}

pub fn list_dead_doc(r: &dyn MetaRead) -> Result<Vec<DeadDocRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} ORDER BY sid ASC, seq ASC, part ASC",
            DeadDocRow::COLS,
            DeadDocRow::TABLE,
        ),
        &[],
        DeadDocRow::from_row,
    )
}

/// Paginates `index_dead_doc` strictly ascending by `(sid, seq, part)` WITHOUT filtering by `gen`
/// (`RFC-009` §6.1 `4A.2`: `ON CONFLICT DO UPDATE` overwrites `gen` in place).
pub fn list_dead_doc_page(
    r: &dyn MetaRead,
    after: Option<(u32, u32, u16)>,
    limit: usize,
) -> Result<Vec<DeadDocRow>> {
    let lim = i64::try_from(limit.max(1)).unwrap_or(i64::MAX);
    match after {
        Some((sid, seq, part)) => r.query_map(
            &format!(
                "SELECT {} FROM {} WHERE (sid, seq, part) > (?1, ?2, ?3) ORDER BY sid ASC, seq ASC, part ASC LIMIT ?4",
                DeadDocRow::COLS,
                DeadDocRow::TABLE,
            ),
            sql_params!(sid, seq, part, lim),
            DeadDocRow::from_row,
        ),
        None => r.query_map(
            &format!(
                "SELECT {} FROM {} ORDER BY sid ASC, seq ASC, part ASC LIMIT ?1",
                DeadDocRow::COLS,
                DeadDocRow::TABLE,
            ),
            sql_params!(lim),
            DeadDocRow::from_row,
        ),
    }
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
