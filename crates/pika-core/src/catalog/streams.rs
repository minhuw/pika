//! Streams, deleted-stream tombstones, tail chunks (and split planner), segments,
//! object intents, and retired object GC helpers.

use std::collections::BTreeSet;

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx, SqlRow, SqlVal, assert_bind_limit};
use crate::util::serde_b64;

use super::{
    PoisonJobAction, TAIL_CHUNK_SPLIT_THRESHOLD, assert_fold_bound, assert_row_bound,
    chunk_params, dedup_strs, delete_in_chunks, placeholders, record_poison_attempt,
    tuple_placeholders,
};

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

    let flush_inline = |chunks: &mut Vec<PlannedTailChunk>,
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
        assert_row_bound(
            "tail_chunks",
            estimated_tail_chunk_bytes(Some(cur_inline), None, cur_line_index, cur_facts),
        )?;
        chunks.push(PlannedTailChunk {
            chunk_seq: *cur_seq,
            start_off: cur_start_off,
            end_off: cur_off,
            line_count: *cur_lines,
            inline_bytes: Some(std::mem::take(cur_inline)),
            needs_staging: false,
            line_index: std::mem::take(cur_line_index),
            facts: std::mem::take(cur_facts),
        });
        *cur_seq += 1;
        *cur_lines = 0;
        Ok(())
    };

    for line in lines {
        let line_wire_len = line.raw_line.len() + 1; // + '\n'
        let single_inline_est = line_wire_len + line.line_index_entry.len() + line.fact_bytes.len() + 64;

        if single_inline_est > TAIL_CHUNK_SPLIT_THRESHOLD {
            flush_inline(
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
                Some("u/default/staging/01ZZZZZZZZZZZZZZZZZZZZZZZZ"),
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

        let projected = cur_inline.len() + cur_line_index.len() + cur_facts.len() + single_inline_est;
        if cur_lines > 0 && projected > TAIL_CHUNK_SPLIT_THRESHOLD {
            flush_inline(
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

        cur_inline.extend_from_slice(line.raw_line);
        cur_inline.push(b'\n');
        cur_line_index.extend_from_slice(&line.line_index_entry);
        cur_facts.extend_from_slice(line.fact_bytes);
        cur_off += line_wire_len as u64;
        cur_lines += 1;
    }

    flush_inline(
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamRow {
    pub id: i64,
    pub key: String,
    pub kind: String,
    pub device: String,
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

const STREAM_COLS: &str = "id, key, kind, node_id, length, sealed_len, line_count, sealed_seq, meta, fold, fold_off, attempt_count, quarantined_at";

fn stream_from_row(r: &SqlRow) -> Result<StreamRow> {
    decode_row!(r => StreamRow {
        id, key, kind, device, length, sealed_len, line_count, sealed_seq,
        meta, fold, fold_off, attempt_count, quarantined_at,
    })
}

pub fn get_stream_by_key(r: &dyn MetaRead, key: &str) -> Result<Option<StreamRow>> {
    r.query_opt_map(
        &format!("SELECT {STREAM_COLS} FROM streams WHERE key = ?1"),
        sql_params!(key),
        stream_from_row,
    )
}

pub fn get_stream_by_id(r: &dyn MetaRead, id: i64) -> Result<Option<StreamRow>> {
    r.query_opt_map(
        &format!("SELECT {STREAM_COLS} FROM streams WHERE id = ?1"),
        sql_params!(id),
        stream_from_row,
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
            "INSERT INTO streams (key, kind, node_id, meta) VALUES (?1, ?2, ?3, ?4) RETURNING {STREAM_COLS}"
        ),
        sql_params!(key, kind, device, meta),
        stream_from_row,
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailChunkRow {
    pub stream_id: i64,
    pub chunk_seq: i64,
    pub start_off: i64,
    pub end_off: i64,
    #[serde(default, with = "serde_b64::opt_vec")]
    pub inline_bytes: Option<Vec<u8>>,
    pub staged_object: Option<String>,
    pub staged_bytes: u64,
    #[serde(with = "serde_b64::vec")]
    pub line_index: Vec<u8>,
    #[serde(default, with = "serde_b64::vec")]
    pub facts: Vec<u8>,
}

const TAIL_CHUNK_COLS: &str =
    "stream_id, chunk_seq, start_off, end_off, inline_bytes, staged_object, staged_bytes, line_index, facts";

fn tail_chunk_from_row(r: &SqlRow) -> Result<TailChunkRow> {
    decode_row!(r => TailChunkRow {
        stream_id, chunk_seq, start_off, end_off, inline_bytes, staged_object, staged_bytes, line_index, facts,
    })
}

pub fn insert_tail_chunk(tx: &mut dyn MetaTx, row: &TailChunkRow) -> Result<()> {
    let est = estimated_tail_chunk_bytes(
        row.inline_bytes.as_deref(),
        row.staged_object.as_deref(),
        &row.line_index,
        &row.facts,
    );
    assert_row_bound("tail_chunks", est)?;
    tx.execute(
        &format!("INSERT INTO tail_chunks ({TAIL_CHUNK_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"),
        sql_params!(
            row.stream_id,
            row.chunk_seq,
            row.start_off,
            row.end_off,
            row.inline_bytes.as_deref(),
            row.staged_object.as_deref(),
            i64::try_from(row.staged_bytes)?,
            &row.line_index,
            &row.facts,
        ),
    )?;
    Ok(())
}

pub fn list_tail_chunks(r: &dyn MetaRead, stream_id: i64) -> Result<Vec<TailChunkRow>> {
    r.query_map(
        &format!("SELECT {TAIL_CHUNK_COLS} FROM tail_chunks WHERE stream_id = ?1 ORDER BY chunk_seq ASC"),
        sql_params!(stream_id),
        tail_chunk_from_row,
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentRow {
    pub stream_id: i64,
    pub start_off: i64,
    pub end_off: i64,
    pub start_seq: i64,
    pub end_seq: i64,
    pub object: String,
    pub sidecar: String,
    pub pjl_bytes: u64,
    pub pdx_bytes: u64,
}

const SEGMENT_COLS: &str =
    "stream_id, start_off, end_off, start_seq, end_seq, object, sidecar, pjl_bytes, pdx_bytes";

fn segment_from_row(r: &SqlRow) -> Result<SegmentRow> {
    decode_row!(r => SegmentRow {
        stream_id, start_off, end_off, start_seq, end_seq, object, sidecar, pjl_bytes, pdx_bytes,
    })
}

pub fn insert_segment(tx: &mut dyn MetaTx, seg: &SegmentRow) -> Result<()> {
    tx.execute(
        &format!("INSERT INTO segments ({SEGMENT_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"),
        sql_params!(
            seg.stream_id,
            seg.start_off,
            seg.end_off,
            seg.start_seq,
            seg.end_seq,
            &seg.object,
            &seg.sidecar,
            i64::try_from(seg.pjl_bytes)?,
            i64::try_from(seg.pdx_bytes)?,
        ),
    )?;
    Ok(())
}

pub fn list_segments(r: &dyn MetaRead, stream_id: i64) -> Result<Vec<SegmentRow>> {
    r.query_map(
        &format!("SELECT {SEGMENT_COLS} FROM segments WHERE stream_id = ?1 ORDER BY start_off ASC"),
        sql_params!(stream_id),
        segment_from_row,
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

pub fn expire_intents_to_retired(
    tx: &mut dyn MetaTx,
    now_ms: i64,
    delete_after: i64,
) -> Result<usize> {
    let expired = tx.query(
        "DELETE FROM object_intents WHERE expires_at <= ?1 RETURNING key, upload_id",
        sql_params!(now_ms),
    )?;
    let count = expired.len();
    for chunk in chunk_params(&expired, 0, 4) {
        let sql = format!(
            "INSERT INTO retired_objects (key_or_prefix, upload_id, is_prefix, delete_after) VALUES {}",
            tuple_placeholders(1, chunk.len(), 4)
        );
        let mut params = Vec::with_capacity(chunk.len() * 4);
        for row in chunk {
            params.push(row.get_str(0)?.into());
            params.push(row.get_opt_str(1)?.into());
            params.push(0i64.into());
            params.push(delete_after.into());
        }
        assert_bind_limit(&params)?;
        tx.execute(&sql, &params)?;
    }
    Ok(count)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetiredObjectRow {
    pub id: i64,
    pub key_or_prefix: String,
    pub upload_id: Option<String>,
    pub is_prefix: bool,
    pub delete_after: i64,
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
        "SELECT id, key_or_prefix, upload_id, is_prefix, delete_after
         FROM retired_objects WHERE delete_after <= ?1 ORDER BY delete_after ASC, id ASC LIMIT ?2",
        sql_params!(now_ms, limit as i64),
        |row| decode_row!(row => RetiredObjectRow { id, key_or_prefix, upload_id, is_prefix, delete_after }),
    )
}

pub fn delete_retired_ids(tx: &mut dyn MetaTx, ids: &[i64]) -> Result<usize> {
    delete_in_chunks(tx, "DELETE FROM retired_objects WHERE id IN", ids)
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
) -> Result<Vec<SegmentRow>> {
    r.query_map(
        &format!(
            "SELECT {SEGMENT_COLS} FROM segments
             WHERE stream_id = ?1 AND end_off > ?2 AND start_off < ?3 ORDER BY start_off ASC"
        ),
        sql_params!(stream_id, start_off, end_off),
        segment_from_row,
    )
}

pub fn list_tail_chunks_range(
    r: &dyn MetaRead,
    stream_id: i64,
    start_off: i64,
    end_off: i64,
) -> Result<Vec<TailChunkRow>> {
    r.query_map(
        &format!(
            "SELECT {TAIL_CHUNK_COLS} FROM tail_chunks
             WHERE stream_id = ?1 AND end_off > ?2 AND start_off < ?3 ORDER BY chunk_seq ASC"
        ),
        sql_params!(stream_id, start_off, end_off),
        tail_chunk_from_row,
    )
}

pub fn max_tail_chunk_seq(r: &dyn MetaRead, stream_id: i64) -> Result<Option<i64>> {
    Ok(r.query_scalar::<Option<i64>>(
        "SELECT MAX(chunk_seq) FROM tail_chunks WHERE stream_id = ?1",
        sql_params!(stream_id),
    )?
    .flatten())
}
