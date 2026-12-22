//! Streams, deleted-stream tombstones, tail chunks (and split planner), segments,
//! object intents, and retired object GC helpers.

use std::collections::BTreeSet;

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx, SqlVal, assert_bind_limit};
use crate::util::serde_b64;

use super::macros::encode_u64_checked;
use super::{
    BoundedSweepResult, PoisonJobAction, TAIL_CHUNK_SPLIT_THRESHOLD, assert_fold_bound,
    assert_row_bound, chunk_params, dedup_strs, delete_in_chunks, placeholders,
    record_poison_attempt, tuple_placeholders,
};

/// Default bounded batch size for [`expire_intents_to_retired_bounded`] (`RFC-010` §4.1.3).
pub const DEFAULT_EXPIRE_INTENTS_LIMIT: usize = 256;

/// Fixed retry backoff (`5 min`) for failed `retired_objects` deletions (`RFC-010` §4.1.3).
pub const RETIRED_OBJECT_RETRY_BACKOFF_MS: i64 = 300_000;

pub fn estimated_tail_chunk_bytes(
    inline_bytes: Option<&[u8]>,
    staged_object: Option<&str>,
    line_index: &[u8],
    facts: &[u8],
) -> usize {
    inline_bytes.map_or(0, <[u8]>::len)
        + staged_object.map_or(0, str::len)
        + line_index.len()
        + facts.len()
        + 64
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TailLineInput<'a> {
    pub raw_line: &'a [u8],
    pub line_index_entry: [u8; 20],
    pub fact_bytes: &'a [u8],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlannedTailChunk {
    pub chunk_seq: i64,
    pub start_off: u64,
    pub end_off: u64,
    pub line_count: usize,
    pub inline_bytes: Option<Vec<u8>>,
    pub needs_staging: bool,
    pub line_index: Vec<u8>,
    pub facts: Vec<u8>,
}

pub fn plan_tail_chunk_splits(
    start_off: u64,
    start_chunk_seq: i64,
    lines: &[TailLineInput<'_>],
    force_stage: bool,
) -> Result<Vec<PlannedTailChunk>> {
    if lines.is_empty() {
        return Ok(Vec::new());
    }
    let mut chunks = Vec::new();
    let mut cur_seq = start_chunk_seq;
    let mut cur_start_off = start_off;
    let mut cur_off = start_off;
    let mut cur_inline = Vec::new();
    let mut cur_line_index = Vec::new();
    let mut cur_facts = Vec::new();
    let mut cur_lines = 0usize;

    let flush_chunk = |chunks: &mut Vec<PlannedTailChunk>,
                       cur_seq: &mut i64,
                       cur_start_off: u64,
                       cur_off: u64,
                       cur_lines: &mut usize,
                       cur_inline: &mut Vec<u8>,
                       cur_line_index: &mut Vec<u8>,
                       cur_facts: &mut Vec<u8>|
     -> Result<()> {
        if *cur_lines == 0 {
            return Ok(());
        }
        let est = if force_stage {
            estimated_tail_chunk_bytes(
                None,
                Some("u/default/tail/01ZZZZZZZZZZZZZZZZZZZZZZZZ.pjl"),
                cur_line_index,
                cur_facts,
            )
        } else {
            estimated_tail_chunk_bytes(Some(cur_inline), None, cur_line_index, cur_facts)
        };
        assert_row_bound("tail_chunks", est)?;
        chunks.push(PlannedTailChunk {
            chunk_seq: *cur_seq,
            start_off: cur_start_off,
            end_off: cur_off,
            line_count: *cur_lines,
            inline_bytes: if force_stage {
                None
            } else {
                Some(std::mem::take(cur_inline))
            },
            needs_staging: force_stage,
            line_index: std::mem::take(cur_line_index),
            facts: std::mem::take(cur_facts),
        });
        *cur_seq += 1;
        *cur_lines = 0;
        Ok(())
    };

    for line in lines {
        let line_wire_len = line.raw_line.len() + 1; // + '\n'
        let single_meta_est = line.line_index_entry.len() + line.fact_bytes.len() + 128;
        let single_inline_est = line_wire_len + line.line_index_entry.len() + line.fact_bytes.len() + 64;

        if !force_stage && single_inline_est > TAIL_CHUNK_SPLIT_THRESHOLD {
            flush_chunk(
                &mut chunks,
                &mut cur_seq,
                cur_start_off,
                cur_off,
                &mut cur_lines,
                &mut cur_inline,
                &mut cur_line_index,
                &mut cur_facts,
            )?;
            let staged_est = estimated_tail_chunk_bytes(
                None,
                Some("u/default/tail/01ZZZZZZZZZZZZZZZZZZZZZZZZ.pjl"),
                &line.line_index_entry,
                line.fact_bytes,
            );
            assert_row_bound("tail_chunks", staged_est)?;
            let next_off = cur_off + line_wire_len as u64;
            chunks.push(PlannedTailChunk {
                chunk_seq: cur_seq,
                start_off: cur_off,
                end_off: next_off,
                line_count: 1,
                inline_bytes: None,
                needs_staging: true,
                line_index: line.line_index_entry.to_vec(),
                facts: line.fact_bytes.to_vec(),
            });
            cur_seq += 1;
            cur_off = next_off;
            cur_start_off = cur_off;
            continue;
        }

        let projected = if force_stage {
            cur_line_index.len() + cur_facts.len() + single_meta_est
        } else {
            cur_inline.len() + cur_line_index.len() + cur_facts.len() + single_inline_est
        };
        if cur_lines > 0 && projected > TAIL_CHUNK_SPLIT_THRESHOLD {
            flush_chunk(
                &mut chunks,
                &mut cur_seq,
                cur_start_off,
                cur_off,
                &mut cur_lines,
                &mut cur_inline,
                &mut cur_line_index,
                &mut cur_facts,
            )?;
            cur_start_off = cur_off;
        }

        if !force_stage {
            cur_inline.extend_from_slice(line.raw_line);
            cur_inline.push(b'\n');
        }
        cur_line_index.extend_from_slice(&line.line_index_entry);
        cur_facts.extend_from_slice(line.fact_bytes);
        cur_off += line_wire_len as u64;
        cur_lines += 1;
    }

    flush_chunk(
        &mut chunks,
        &mut cur_seq,
        cur_start_off,
        cur_off,
        &mut cur_lines,
        &mut cur_inline,
        &mut cur_line_index,
        &mut cur_facts,
    )?;

    Ok(chunks)
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct StreamRow => "streams" {
        pub id: i64,
        pub key: String,
        pub kind: String,
        pub device: String { col = "node_id" },
        pub length: i64,
        pub sealed_len: i64,
        pub line_count: i64,
        pub sealed_seq: i64,
        pub meta: Option<String>,
        pub fold: Option<Vec<u8>>,
        pub fold_off: i64,
        pub attempt_count: i64,
        pub quarantined_at: Option<i64>,
    }
}

pub fn get_stream_by_key(r: &dyn MetaRead, key: &str) -> Result<Option<StreamRow>> {
    r.query_opt_map(
        &format!("SELECT {} FROM {} WHERE key = ?1", StreamRow::COLS, StreamRow::TABLE),
        sql_params!(key),
        StreamRow::from_row,
    )
}

pub fn get_stream_by_id(r: &dyn MetaRead, id: i64) -> Result<Option<StreamRow>> {
    r.query_opt_map(
        &format!("SELECT {} FROM {} WHERE id = ?1", StreamRow::COLS, StreamRow::TABLE),
        sql_params!(id),
        StreamRow::from_row,
    )
}

pub fn insert_stream(
    tx: &mut dyn MetaTx,
    key: &str,
    kind: &str,
    device: &str,
    meta: Option<&str>,
) -> Result<StreamRow> {
    tx.query_opt_map(
        &format!(
            "INSERT INTO streams (key, kind, node_id, meta) VALUES (?1, ?2, ?3, ?4) RETURNING {}",
            StreamRow::COLS,
        ),
        sql_params!(key, kind, device, meta),
        StreamRow::from_row,
    )?
    .ok_or_else(|| anyhow::anyhow!("INSERT INTO streams returned no row"))
}

/// Atomically increments durable `attempt_count` on `streams` before a `Seal` job runs
/// (`RFC-007` §3.1.3): attempt 1 -> `Normal`, attempt 2 -> `HalfSplit`, attempt >= 3 ->
/// sets `quarantined_at = now_ms` and returns `Quarantined`.
pub fn record_stream_seal_attempt(
    tx: &mut dyn MetaTx,
    stream_id: i64,
    now_ms: i64,
) -> Result<PoisonJobAction> {
    let Some(sr) = get_stream_by_id(tx, stream_id)? else {
        return Ok(PoisonJobAction::Quarantined);
    };
    record_poison_attempt(
        tx,
        "streams",
        "id",
        stream_id.into(),
        sr.attempt_count,
        sr.quarantined_at,
        now_ms,
    )
}

pub fn reset_stream_seal_attempt(tx: &mut dyn MetaTx, stream_id: i64) -> Result<()> {
    tx.execute(
        "UPDATE streams SET attempt_count = 0, quarantined_at = NULL WHERE id = ?1",
        sql_params!(stream_id),
    )?;
    Ok(())
}

pub fn quarantine_stream(tx: &mut dyn MetaTx, stream_id: i64, now_ms: i64) -> Result<()> {
    tx.execute(
        "UPDATE streams SET attempt_count = MAX(attempt_count, 3), quarantined_at = COALESCE(quarantined_at, ?2) WHERE id = ?1",
        sql_params!(stream_id, now_ms),
    )?;
    Ok(())
}

pub fn update_stream_head(
    tx: &mut dyn MetaTx,
    id: i64,
    length: i64,
    line_count: i64,
    fold: Option<&[u8]>,
    fold_off: i64,
) -> Result<()> {
    if let Some(f) = fold {
        assert_fold_bound(f)?;
    }
    tx.execute(
        "UPDATE streams SET length = ?2, line_count = ?3, fold = ?4, fold_off = ?5 WHERE id = ?1",
        sql_params!(id, length, line_count, fold, fold_off),
    )?;
    Ok(())
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct TailChunkRow => "tail_chunks" (insert) {
        pub stream_id: i64,
        pub chunk_seq: i64,
        pub start_off: i64,
        pub end_off: i64,
        #[serde(default, with = "serde_b64::opt_vec")]
        pub inline_bytes: Option<Vec<u8>>,
        pub staged_object: Option<String>,
        pub staged_bytes: u64 { encode = encode_u64_checked },
        #[serde(with = "serde_b64::vec")]
        pub line_index: Vec<u8>,
        #[serde(default, with = "serde_b64::vec")]
        pub facts: Vec<u8>,
    }
}

pub fn insert_tail_chunk(tx: &mut dyn MetaTx, row: &TailChunkRow) -> Result<()> {
    let est = estimated_tail_chunk_bytes(
        row.inline_bytes.as_deref(),
        row.staged_object.as_deref(),
        &row.line_index,
        &row.facts,
    );
    assert_row_bound("tail_chunks", est)?;
    row.insert(tx)
}

pub fn list_tail_chunks(r: &dyn MetaRead, stream_id: i64) -> Result<Vec<TailChunkRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE stream_id = ?1 ORDER BY chunk_seq ASC",
            TailChunkRow::COLS,
            TailChunkRow::TABLE,
        ),
        sql_params!(stream_id),
        TailChunkRow::from_row,
    )
}

pub fn delete_tail_chunks_upto(
    tx: &mut dyn MetaTx,
    stream_id: i64,
    max_chunk_seq: i64,
) -> Result<usize> {
    tx.execute(
        "DELETE FROM tail_chunks WHERE stream_id = ?1 AND chunk_seq <= ?2",
        sql_params!(stream_id, max_chunk_seq),
    )
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct SegmentRow => "segments" (insert) {
        pub stream_id: i64,
        pub start_off: i64,
        pub end_off: i64,
        pub start_seq: i64,
        pub end_seq: i64,
        pub object: String,
        pub sidecar: String,
        pub pjl_bytes: u64 { encode = encode_u64_checked },
        pub pdx_bytes: u64 { encode = encode_u64_checked },
    }
}

pub fn insert_segment(tx: &mut dyn MetaTx, seg: &SegmentRow) -> Result<()> {
    seg.insert(tx)
}

pub fn list_segments(r: &dyn MetaRead, stream_id: i64) -> Result<Vec<SegmentRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE stream_id = ?1 ORDER BY start_off ASC",
            SegmentRow::COLS,
            SegmentRow::TABLE,
        ),
        sql_params!(stream_id),
        SegmentRow::from_row,
    )
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectIntentRow {
    pub key: String,
    pub upload_id: Option<String>,
    pub expires_at: i64,
}

pub fn insert_object_intents(tx: &mut dyn MetaTx, intents: &[ObjectIntentRow]) -> Result<()> {
    for chunk in chunk_params(intents, 0, 3) {
        let sql = format!(
            "INSERT OR REPLACE INTO object_intents (key, upload_id, expires_at) VALUES {}",
            tuple_placeholders(1, chunk.len(), 3)
        );
        let mut params = Vec::with_capacity(chunk.len() * 3);
        for item in chunk {
            params.push(item.key.clone().into());
            params.push(item.upload_id.clone().into());
            params.push(item.expires_at.into());
        }
        assert_bind_limit(&params)?;
        tx.execute(&sql, &params)?;
    }
    Ok(())
}

/// Atomically verifies and consumes all expected intents iff every deduplicated key is present and
/// unexpired (`expires_at > now_ms`). Returns `Ok(false)` with ZERO mutations if any key is missing
/// or expired, so `Reprepare` inside `Meta::tx` never drops partial intents.
pub fn consume_unexpired_intents(
    tx: &mut dyn MetaTx,
    keys: &[String],
    now_ms: i64,
) -> Result<bool> {
    if keys.is_empty() {
        return Ok(true);
    }
    let unique = dedup_strs(keys);
    let mut valid_count = 0usize;
    for chunk in chunk_params(&unique, 1, 1) {
        let sql = format!(
            "SELECT COUNT(*) FROM object_intents WHERE expires_at > ?1 AND key IN ({})",
            placeholders(2, chunk.len())
        );
        let mut params = Vec::with_capacity(1 + chunk.len());
        params.push(now_ms.into());
        params.extend(chunk.iter().map(|&k| SqlVal::from(k)));
        assert_bind_limit(&params)?;
        valid_count += usize::try_from(tx.query_count(&sql, &params)?)?;
    }
    if valid_count != unique.len() {
        return Ok(false);
    }
    let mut deleted = 0usize;
    for chunk in chunk_params(&unique, 1, 1) {
        let sql = format!(
            "DELETE FROM object_intents WHERE expires_at > ?1 AND key IN ({})",
            placeholders(2, chunk.len())
        );
        let mut params = Vec::with_capacity(1 + chunk.len());
        params.push(now_ms.into());
        params.extend(chunk.iter().map(|&k| SqlVal::from(k)));
        assert_bind_limit(&params)?;
        deleted += tx.execute(&sql, &params)?;
    }
    if deleted != unique.len() {
        bail!(
            "object_intents deleted {deleted} != expected {}",
            unique.len()
        );
    }
    Ok(true)
}

/// Moves up to `limit` expired `object_intents` (`expires_at <= now_ms`) into `retired_objects`
/// with `delete_after`, reporting `has_more` (`RFC-010` §4.1.3 item 4).
pub fn expire_intents_to_retired_bounded(
    tx: &mut dyn MetaTx,
    now_ms: i64,
    delete_after: i64,
    limit: usize,
) -> Result<BoundedSweepResult> {
    let lim = limit.max(1);
    let fetch_lim = i64::try_from(lim.saturating_add(1)).unwrap_or(i64::MAX);
    let expired = tx.query(
        "SELECT key, upload_id FROM object_intents \
         WHERE expires_at <= ?1 \
         ORDER BY expires_at ASC, key ASC \
         LIMIT ?2",
        sql_params!(now_ms, fetch_lim),
    )?;
    let has_more = expired.len() > lim;
    let take_n = expired.len().min(lim);
    if take_n == 0 {
        return Ok(BoundedSweepResult {
            count: 0,
            has_more: false,
        });
    }

    let mut keys: Vec<String> = Vec::with_capacity(take_n);
    let mut rows: Vec<(String, Option<String>)> = Vec::with_capacity(take_n);
    for row in expired.into_iter().take(take_n) {
        let key = row.get_str(0)?.to_owned();
        let upload_id = row.get_opt_str(1)?.map(str::to_owned);
        keys.push(key.clone());
        rows.push((key, upload_id));
    }

    delete_in_chunks(tx, "DELETE FROM object_intents WHERE key IN", &keys)?;

    for chunk in chunk_params(&rows, 0, 4) {
        let sql = format!(
            "INSERT INTO retired_objects (key_or_prefix, upload_id, is_prefix, delete_after) VALUES {}",
            tuple_placeholders(1, chunk.len(), 4)
        );
        let mut params = Vec::with_capacity(chunk.len() * 4);
        for (key, upload_id) in chunk {
            params.push(SqlVal::Text(key.clone()));
            params.push(upload_id.clone().into());
            params.push(0i64.into());
            params.push(delete_after.into());
        }
        assert_bind_limit(&params)?;
        tx.execute(&sql, &params)?;
    }
    Ok(BoundedSweepResult {
        count: take_n,
        has_more,
    })
}

pub fn expire_intents_to_retired(
    tx: &mut dyn MetaTx,
    now_ms: i64,
    delete_after: i64,
) -> Result<usize> {
    Ok(expire_intents_to_retired_bounded(
        tx,
        now_ms,
        delete_after,
        DEFAULT_EXPIRE_INTENTS_LIMIT,
    )?
    .count)
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RetiredObjectRow => "retired_objects" {
        pub id: i64,
        pub key_or_prefix: String,
        pub upload_id: Option<String>,
        pub is_prefix: bool,
        pub delete_after: i64,
    }
}

pub fn insert_retired_object(
    tx: &mut dyn MetaTx,
    key_or_prefix: &str,
    upload_id: Option<&str>,
    is_prefix: bool,
    delete_after: i64,
) -> Result<i64> {
    tx.query_scalar(
        "INSERT INTO retired_objects (key_or_prefix, upload_id, is_prefix, delete_after)
         VALUES (?1, ?2, ?3, ?4) RETURNING id",
        sql_params!(key_or_prefix, upload_id, is_prefix, delete_after),
    )?
    .ok_or_else(|| anyhow::anyhow!("INSERT INTO retired_objects returned no id"))
}

pub fn list_due_retired(
    r: &dyn MetaRead,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<RetiredObjectRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE delete_after <= ?1 ORDER BY delete_after ASC, id ASC LIMIT ?2",
            RetiredObjectRow::COLS,
            RetiredObjectRow::TABLE,
        ),
        sql_params!(now_ms, limit as i64),
        RetiredObjectRow::from_row,
    )
}

pub fn delete_retired_ids(tx: &mut dyn MetaTx, ids: &[i64]) -> Result<usize> {
    delete_in_chunks(tx, "DELETE FROM retired_objects WHERE id IN", ids)
}

/// Advances `retired_objects.delete_after` for `ids` (chunked within `MAX_BIND_PARAMS = 90`),
/// rotating failing rows behind subsequent due rows without schema changes (`RFC-010` §4.1.3).
pub fn defer_retired_ids(
    tx: &mut dyn MetaTx,
    ids: &[i64],
    next_delete_after: i64,
) -> Result<usize> {
    let mut updated = 0usize;
    for chunk in chunk_params(ids, 1, 1) {
        let sql = format!(
            "UPDATE retired_objects SET delete_after = ?1 WHERE id IN ({})",
            placeholders(2, chunk.len())
        );
        let mut params = Vec::with_capacity(1 + chunk.len());
        params.push(next_delete_after.into());
        params.extend(chunk.iter().copied().map(SqlVal::from));
        assert_bind_limit(&params)?;
        updated += tx.execute(&sql, &params)?;
    }
    Ok(updated)
}

/// Advances `retired_objects.delete_after = now_ms + 300_000` for `failed_retired_ids` (`RFC-010` §4.1.3).
pub fn backoff_failed_retired_ids(
    tx: &mut dyn MetaTx,
    failed_retired_ids: &[i64],
    now_ms: i64,
) -> Result<usize> {
    defer_retired_ids(
        tx,
        failed_retired_ids,
        now_ms.saturating_add(RETIRED_OBJECT_RETRY_BACKOFF_MS),
    )
}

pub fn is_stream_deleted(r: &dyn MetaRead, key: &str) -> Result<bool> {
    r.exists("SELECT 1 FROM deleted_streams WHERE key = ?1", sql_params!(key))
}

pub fn filter_deleted_streams(r: &dyn MetaRead, keys: &[String]) -> Result<BTreeSet<String>> {
    let mut out = BTreeSet::new();
    if keys.is_empty() {
        return Ok(out);
    }
    let unique = dedup_strs(keys);
    for chunk in chunk_params(&unique, 0, 1) {
        let sql = format!(
            "SELECT key FROM deleted_streams WHERE key IN ({})",
            placeholders(1, chunk.len())
        );
        let params: Vec<SqlVal> = chunk.iter().map(|&k| k.into()).collect();
        assert_bind_limit(&params)?;
        out.extend(r.query_col::<String>(&sql, &params)?);
    }
    Ok(out)
}

pub fn insert_deleted_streams(tx: &mut dyn MetaTx, keys: &[String], now_ms: i64) -> Result<()> {
    if keys.is_empty() {
        return Ok(());
    }
    let unique = dedup_strs(keys);
    for chunk in chunk_params(&unique, 0, 2) {
        let sql = format!(
            "INSERT OR REPLACE INTO deleted_streams (key, deleted_at) VALUES {}",
            tuple_placeholders(1, chunk.len(), 2)
        );
        let mut params = Vec::with_capacity(chunk.len() * 2);
        for &k in chunk {
            params.push(k.into());
            params.push(now_ms.into());
        }
        assert_bind_limit(&params)?;
        tx.execute(&sql, &params)?;
    }
    Ok(())
}

pub fn update_stream_ingest(
    tx: &mut dyn MetaTx,
    id: i64,
    length: i64,
    line_count: i64,
    meta: Option<&str>,
    fold: Option<&[u8]>,
    fold_off: i64,
) -> Result<()> {
    if let Some(f) = fold {
        assert_fold_bound(f)?;
    }
    tx.execute(
        "UPDATE streams
         SET length = ?2, line_count = ?3, meta = COALESCE(?4, meta), fold = ?5, fold_off = ?6
         WHERE id = ?1",
        sql_params!(id, length, line_count, meta, fold, fold_off),
    )?;
    Ok(())
}

pub fn update_stream_seal(
    tx: &mut dyn MetaTx,
    id: i64,
    sealed_len: i64,
    sealed_seq: i64,
    fold: Option<&[u8]>,
    fold_off: i64,
) -> Result<()> {
    if let Some(f) = fold {
        assert_fold_bound(f)?;
    }
    tx.execute(
        "UPDATE streams
         SET sealed_len = ?2, sealed_seq = ?3, fold = COALESCE(?4, fold), fold_off = ?5
         WHERE id = ?1",
        sql_params!(id, sealed_len, sealed_seq, fold, fold_off),
    )?;
    Ok(())
}

pub fn list_segments_covering(
    r: &dyn MetaRead,
    stream_id: i64,
    start_off: i64,
    end_off: i64,
    limit: Option<usize>,
) -> Result<Vec<SegmentRow>> {
    match limit {
        Some(lim) => {
            let lim_i64 = i64::try_from(lim).unwrap_or(i64::MAX);
            r.query_map(
                &format!(
                    "SELECT {} FROM {}
                     WHERE stream_id = ?1 AND end_off > ?2 AND start_off < ?3
                     ORDER BY start_off ASC LIMIT ?4",
                    SegmentRow::COLS,
                    SegmentRow::TABLE,
                ),
                sql_params!(stream_id, start_off, end_off, lim_i64),
                SegmentRow::from_row,
            )
        }
        None => r.query_map(
            &format!(
                "SELECT {} FROM {}
                 WHERE stream_id = ?1 AND end_off > ?2 AND start_off < ?3 ORDER BY start_off ASC",
                SegmentRow::COLS,
                SegmentRow::TABLE,
            ),
            sql_params!(stream_id, start_off, end_off),
            SegmentRow::from_row,
        ),
    }
}

/// Paginated sealed-segment query pinned to `end_off <= initial_sealed_len` with optional
/// `[req_start_seq, req_end_seq]` filtering (`RFC-009` §6.1 `4A.2` #3).
pub fn list_segments_pinned_page(
    r: &dyn MetaRead,
    stream_id: i64,
    after_start_off: i64,
    initial_sealed_len: i64,
    req_start_seq: Option<u32>,
    req_end_seq: Option<u32>,
    limit: usize,
) -> Result<Vec<SegmentRow>> {
    let lim_i64 = i64::try_from(limit.max(1)).unwrap_or(500);
    match (req_start_seq, req_end_seq) {
        (Some(s_lo), Some(s_hi)) => r.query_map(
            &format!(
                "SELECT {} FROM {}
                 WHERE stream_id = ?1 AND start_off >= ?2 AND end_off <= ?3
                   AND end_seq > ?4 AND start_seq <= ?5
                 ORDER BY start_off ASC LIMIT ?6",
                SegmentRow::COLS,
                SegmentRow::TABLE,
            ),
            sql_params!(
                stream_id,
                after_start_off,
                initial_sealed_len,
                i64::from(s_lo),
                i64::from(s_hi),
                lim_i64
            ),
            SegmentRow::from_row,
        ),
        (Some(s_lo), None) => r.query_map(
            &format!(
                "SELECT {} FROM {}
                 WHERE stream_id = ?1 AND start_off >= ?2 AND end_off <= ?3
                   AND end_seq > ?4
                 ORDER BY start_off ASC LIMIT ?5",
                SegmentRow::COLS,
                SegmentRow::TABLE,
            ),
            sql_params!(
                stream_id,
                after_start_off,
                initial_sealed_len,
                i64::from(s_lo),
                lim_i64
            ),
            SegmentRow::from_row,
        ),
        (None, Some(s_hi)) => r.query_map(
            &format!(
                "SELECT {} FROM {}
                 WHERE stream_id = ?1 AND start_off >= ?2 AND end_off <= ?3
                   AND start_seq <= ?4
                 ORDER BY start_off ASC LIMIT ?5",
                SegmentRow::COLS,
                SegmentRow::TABLE,
            ),
            sql_params!(
                stream_id,
                after_start_off,
                initial_sealed_len,
                i64::from(s_hi),
                lim_i64
            ),
            SegmentRow::from_row,
        ),
        (None, None) => r.query_map(
            &format!(
                "SELECT {} FROM {}
                 WHERE stream_id = ?1 AND start_off >= ?2 AND end_off <= ?3
                 ORDER BY start_off ASC LIMIT ?4",
                SegmentRow::COLS,
                SegmentRow::TABLE,
            ),
            sql_params!(stream_id, after_start_off, initial_sealed_len, lim_i64),
            SegmentRow::from_row,
        ),
    }
}

/// Paginated sealed-segment fallback query covering `[start_off, end_off)` strictly after
/// `after_seg_off` when `Some` (`RFC-009` §6.1 `4A.2` #3).
pub fn list_segments_fallback_page(
    r: &dyn MetaRead,
    stream_id: i64,
    start_off: i64,
    end_off: i64,
    after_seg_off: Option<i64>,
    limit: usize,
) -> Result<Vec<SegmentRow>> {
    let lim_i64 = i64::try_from(limit.max(1)).unwrap_or(500);
    match after_seg_off {
        None => r.query_map(
            &format!(
                "SELECT {} FROM {}
                 WHERE stream_id = ?1 AND end_off > ?2 AND start_off < ?3
                 ORDER BY start_off ASC LIMIT ?4",
                SegmentRow::COLS,
                SegmentRow::TABLE,
            ),
            sql_params!(stream_id, start_off, end_off, lim_i64),
            SegmentRow::from_row,
        ),
        Some(after) => r.query_map(
            &format!(
                "SELECT {} FROM {}
                 WHERE stream_id = ?1 AND end_off > ?2 AND start_off < ?3 AND start_off > ?4
                 ORDER BY start_off ASC LIMIT ?5",
                SegmentRow::COLS,
                SegmentRow::TABLE,
            ),
            sql_params!(stream_id, start_off, end_off, after, lim_i64),
            SegmentRow::from_row,
        ),
    }
}

/// Lightweight projection of a `tail_chunks` row containing only `(chunk_seq, start_off, end_off, line_index)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TailChunkIndexProj {
    pub chunk_seq: i64,
    pub start_off: i64,
    pub end_off: i64,
    pub line_index: Vec<u8>,
}

/// Paginated projection of `tail_chunks` (`chunk_seq, start_off, end_off, line_index`) covering
/// `[start_off, end_off)` strictly after `after_chunk_seq`, avoiding loading `inline_bytes`/`facts`.
pub fn list_tail_chunks_index_page(
    r: &dyn MetaRead,
    stream_id: i64,
    after_chunk_seq: i64,
    start_off: i64,
    end_off: i64,
    limit: usize,
) -> Result<Vec<TailChunkIndexProj>> {
    let lim_i64 = i64::try_from(limit.max(1)).unwrap_or(8);
    r.query_map(
        "SELECT chunk_seq, start_off, end_off, line_index FROM tail_chunks
         WHERE stream_id = ?1 AND chunk_seq > ?2 AND end_off > ?3 AND start_off < ?4
         ORDER BY chunk_seq ASC LIMIT ?5",
        sql_params!(stream_id, after_chunk_seq, start_off, end_off, lim_i64),
        |row| {
            Ok(TailChunkIndexProj {
                chunk_seq: row.get_i64(0)?,
                start_off: row.get_i64(1)?,
                end_off: row.get_i64(2)?,
                line_index: row.get_blob(3)?.to_vec(),
            })
        },
    )
}

/// Finds the single covering `tail_chunks` row where `start_off <= offset AND end_off > offset`.
pub fn find_tail_chunk_covering_offset(
    r: &dyn MetaRead,
    stream_id: i64,
    offset: i64,
) -> Result<Option<TailChunkIndexProj>> {
    r.query_opt_map(
        "SELECT chunk_seq, start_off, end_off, line_index FROM tail_chunks
         WHERE stream_id = ?1 AND start_off <= ?2 AND end_off > ?2
         ORDER BY chunk_seq ASC LIMIT 1",
        sql_params!(stream_id, offset),
        |row| {
            Ok(TailChunkIndexProj {
                chunk_seq: row.get_i64(0)?,
                start_off: row.get_i64(1)?,
                end_off: row.get_i64(2)?,
                line_index: row.get_blob(3)?.to_vec(),
            })
        },
    )
}

/// Result of O(1)-memory SQLite `LAG()` window contiguity audit across ALL `tail_chunks` of a stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TailContiguityAudit {
    pub chunk_count: i64,
    pub preceding_lines: i64,
    pub total_tail_lines: i64,
    pub bad_idx: i64,
    pub bad_span: i64,
    pub bad_first: i64,
    pub bad_link: i64,
    pub last_end: i64,
}

/// Validates strict adjacent-chunk contiguity across ALL `tail_chunks` of `stream_id` in one
/// O(1)-memory SQLite window query (`RFC-009` §6.1 `4A.1` item 3).
pub fn audit_tail_contiguity_lag(
    r: &dyn MetaRead,
    stream_id: i64,
    target_chunk_seq: i64,
    sealed_len: i64,
) -> Result<TailContiguityAudit> {
    r.query_opt_map(
        "WITH ordered AS (
           SELECT chunk_seq, start_off, end_off, length(line_index) AS idx_len,
                  LAG(end_off) OVER (ORDER BY chunk_seq ASC) AS prev_end,
                  ROW_NUMBER() OVER (ORDER BY chunk_seq ASC) AS rn
           FROM tail_chunks
           WHERE stream_id = ?1
         )
         SELECT
           COUNT(*) AS chunk_count,
           COALESCE(SUM(CASE WHEN chunk_seq < ?2 THEN idx_len / 20 ELSE 0 END), 0) AS preceding_lines,
           COALESCE(SUM(idx_len / 20), 0) AS total_tail_lines,
           COALESCE(SUM(CASE WHEN idx_len = 0 OR idx_len % 20 != 0 THEN 1 ELSE 0 END), 0) AS bad_idx,
           COALESCE(SUM(CASE WHEN end_off <= start_off THEN 1 ELSE 0 END), 0) AS bad_span,
           COALESCE(SUM(CASE WHEN rn = 1 AND start_off != ?3 THEN 1 ELSE 0 END), 0) AS bad_first,
           COALESCE(SUM(CASE WHEN prev_end IS NOT NULL AND prev_end != start_off THEN 1 ELSE 0 END), 0) AS bad_link,
           COALESCE(MAX(end_off), ?3) AS last_end
         FROM ordered",
        sql_params!(stream_id, target_chunk_seq, sealed_len),
        |row| {
            Ok(TailContiguityAudit {
                chunk_count: row.get_i64(0)?,
                preceding_lines: row.get_i64(1)?,
                total_tail_lines: row.get_i64(2)?,
                bad_idx: row.get_i64(3)?,
                bad_span: row.get_i64(4)?,
                bad_first: row.get_i64(5)?,
                bad_link: row.get_i64(6)?,
                last_end: row.get_i64(7)?,
            })
        },
    )?
    .ok_or_else(|| anyhow::anyhow!("tail contiguity audit returned no row"))
}

pub fn list_tail_chunks_range(
    r: &dyn MetaRead,
    stream_id: i64,
    start_off: i64,
    end_off: i64,
) -> Result<Vec<TailChunkRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {}
             WHERE stream_id = ?1 AND end_off > ?2 AND start_off < ?3 ORDER BY chunk_seq ASC",
            TailChunkRow::COLS,
            TailChunkRow::TABLE,
        ),
        sql_params!(stream_id, start_off, end_off),
        TailChunkRow::from_row,
    )
}

pub fn max_tail_chunk_seq(r: &dyn MetaRead, stream_id: i64) -> Result<Option<i64>> {
    Ok(r.query_scalar::<Option<i64>>(
        "SELECT MAX(chunk_seq) FROM tail_chunks WHERE stream_id = ?1",
        sql_params!(stream_id),
    )?
    .flatten())
}
