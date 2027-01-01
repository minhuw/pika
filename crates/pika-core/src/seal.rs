use anyhow::anyhow;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::catalog::{self, ObjectIntentRow, SegmentRow, TailChunkRow};
use crate::fold::{
    FoldState, LineFactPayload, SessionLineFact, SessionReducer, TailLineFacts, decode_tail_facts,
    rehydrate_line_facts_for_pdx,
};
use crate::object_writer::{BufferedObjectWriter, SlabPool};
use crate::pdx::{
    PDX_DIR_ENTRY_LEN, PDX_HEADER_LEN, PdxFile, PdxFoldCheckpoint, PdxHerderEvent, PdxSection,
    PdxStreamKind, SectionTag, decode_pdx_header, encode_pdx_streaming, read_pdx_section,
};
use crate::pjl::{
    LineIndexEntry, PJL_FRAME_TARGET_BYTES, StreamingPjlWriter, decode_line_index,
};
use crate::pjl_cursor::PjlFrameCursor;
use crate::traits::{
    Clock, IdGen, IntentSink, IntentUploadSink, MAX_SQL_INT, MaybeSend, MaybeSync, Meta,
    MetaIntentSink, MetaRead, MetaReadExt, MetaTx, Objects, ZstdCodec,
};
use crate::util::{serde_b64, sha256_128};
use crate::{
    CoreError, CoreResult, EngineConfig, ObjectsError, StreamBucket, segment_pdx_key,
    segment_pjl_key, sql_params, validate_uid,
};

/// Maximum raw tail bytes sealed in a single incremental `seal_stream` slice (`RFC-007` §3.2.1).
pub const MAX_SEAL_SLICE_BYTES: usize = 16 * 1024 * 1024;
/// Maximum lines sealed in a single incremental `seal_stream` slice (`RFC-007` §3.2.1).
pub const MAX_SEAL_SLICE_LINES: usize = 1_024;
/// Maximum combined `facts + line_index` metadata bytes admitted into a single `plan_seal` slice
/// (`RFC-009` §6.1 `4A.2`: keeps `JobBeginRpcResp::Seal` `< 1 MiB` and `PikaDO` `< 2 MiB`).
pub const MAX_SEAL_PLAN_META_BYTES: usize = 512 * 1024;
/// Chunks from which a tail is sealed without waiting until its stream is idle: a read pages the
/// tail, 500 rows at a time.
pub const SEAL_TAIL_CHUNKS: i64 = 128;
/// How long a stream gets no line before its short tail is sealed.
pub const SEAL_IDLE_MS: i64 = 30 * 60_000;
/// Idle streams fall due at full minutes, so that one tick seals many of them.
pub(crate) const SEAL_IDLE_ROUND_MS: i64 = 60_000;
/// How long a stream that was handed out to be sealed is not handed out again.
pub const SEAL_HANDOUT_MS: i64 = 120_000;

/// Whether a tail is long enough to be sealed at once.
fn is_long_tail(cfg: &EngineConfig, tail_bytes: i64, tail_chunks: i64) -> bool {
    let long_bytes = i64::try_from(cfg.seal_tail_bytes).unwrap_or(i64::MAX);
    tail_bytes >= long_bytes || tail_chunks >= SEAL_TAIL_CHUNKS
}

/// When a tail that got lines at `now_ms` is due to be sealed.
pub(crate) fn seal_due_after_append(
    cfg: &EngineConfig,
    tail_bytes: i64,
    tail_chunks: i64,
    now_ms: i64,
) -> i64 {
    if is_long_tail(cfg, tail_bytes, tail_chunks) {
        return now_ms;
    }
    let idle_at = now_ms.saturating_add(SEAL_IDLE_MS);
    let past_minute = idle_at.rem_euclid(SEAL_IDLE_ROUND_MS);
    if past_minute == 0 {
        idle_at
    } else {
        idle_at.saturating_add(SEAL_IDLE_ROUND_MS - past_minute)
    }
}

/// When what a seal left of the tail is due, given the `due_ms` stored before. `None` for an empty
/// tail, so that the append of a build that does not know the due time makes the stream due at once.
fn seal_due_after_seal(
    cfg: &EngineConfig,
    tail_bytes: i64,
    tail_chunks: i64,
    due_ms: Option<i64>,
    now_ms: i64,
) -> Option<i64> {
    if tail_bytes <= 0 {
        return None;
    }
    // Only an append during the seal can have set a time beyond that of the hand-out. The rest of a
    // slice has waited as long as the slice.
    let appended = due_ms.filter(|&due| due > now_ms.saturating_add(SEAL_HANDOUT_MS));
    match appended {
        Some(due) if !is_long_tail(cfg, tail_bytes, tail_chunks) => Some(due),
        _ => Some(now_ms),
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SealOutcome {
    Sealed {
        pjl_key: String,
        pdx_key: String,
        start_off: u64,
        end_off: u64,
        start_seq: u32,
        end_seq: u32,
        pjl_bytes: u64,
        pdx_bytes: u64,
        has_more: bool,
    },
    NothingToSeal,
    RetryConcurrent,
}

fn split_inline_lines<'a>(
    bytes: &'a [u8],
    expected: &[LineIndexEntry],
) -> CoreResult<Vec<&'a [u8]>> {
    let mut cursor = 0usize;
    let mut out = Vec::with_capacity(expected.len());
    for entry in expected {
        let len = usize::try_from(entry.line_len)
            .map_err(|_| CoreError::BadRequest("line_len exceeds usize".to_owned()))?;
        let end = cursor
            .checked_add(len)
            .ok_or_else(|| CoreError::BadRequest("inline line end overflow".to_owned()))?;
        let next = end
            .checked_add(1)
            .ok_or_else(|| CoreError::BadRequest("inline line next overflow".to_owned()))?;
        if next > bytes.len() || bytes[end] != b'\n' {
            return Err(CoreError::StorageInconsistency(
                "tail_chunks inline_bytes line delimiter mismatch".to_owned(),
            ));
        }
        let slice = &bytes[cursor..end];
        if sha256_128(slice) != entry.sha256_128 {
            return Err(CoreError::StorageInconsistency(
                "tail_chunks inline_bytes checksum mismatch".to_owned(),
            ));
        }
        out.push(slice);
        cursor = next;
    }
    if cursor != bytes.len() {
        return Err(CoreError::StorageInconsistency(
            "tail_chunks inline_bytes trailing bytes".to_owned(),
        ));
    }
    Ok(out)
}

fn needs_seal_raw_rehydrate(fact: &TailLineFacts) -> bool {
    // `SpokesmanRewrite` lines > 2 KiB spill via empty sentinels `""` in `.pdx` (`RFC-009` §6.1
    // `4A.4`), so zero seal-time rehydration is needed for `SpokesmanRewrite`!
    fact.rehydrate_from_raw
        && !matches!(
            fact.payload,
            LineFactPayload::Session(SessionLineFact::SpokesmanRewrite { .. })
        )
}

fn rehydrate_if_needed(
    stream_kind: PdxStreamKind,
    raw: &[u8],
    fact: &mut TailLineFacts,
    cfg: &EngineConfig,
) -> CoreResult<()> {
    if needs_seal_raw_rehydrate(fact) {
        let raw_str = std::str::from_utf8(raw).map_err(|e| {
            CoreError::BadRequest(format!("non-utf8 line during seal rehydrate: {e}"))
        })?;
        rehydrate_line_facts_for_pdx(stream_kind, raw_str, fact, cfg);
    }
    Ok(())
}

fn push_fact_into_seal_state(
    reducer: &mut SessionReducer,
    herder_events: &mut Vec<PdxHerderEvent>,
    fact: &TailLineFacts,
) {
    match &fact.payload {
        LineFactPayload::Herder(hf) => {
            herder_events.push(PdxHerderEvent {
                seq: fact.seq,
                offset: fact.offset,
                t: hf.t.clone(),
                at: hf.at,
            });
        }
        LineFactPayload::Session(_) => reducer.push_fact(fact, None),
    }
}

/// Lazy inline-chunk fetcher for [`execute_seal_with_inline_fetcher`] (`RFC-009` §6.1 `4A.2`).
/// Called one chunk at a time while holding the `QueueSealSlice` permit instead of preloading
/// every inline tail chunk before execution.
///
/// Returning `Ok(None)` signals that a concurrent sealer/delete removed the chunk (`SealRetryConcurrent`).
pub trait SealInlineFetcher: MaybeSend + MaybeSync {
    fn fetch_inline_chunk(
        &self,
        stream_id: i64,
        start_off: u64,
    ) -> impl std::future::Future<Output = CoreResult<Option<Vec<u8>>>> + MaybeSend;
}

/// No-op fetcher for native callers whose `SealPlan.slice_chunks` already carry `inline_bytes`.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopSealInlineFetcher;

impl SealInlineFetcher for NoopSealInlineFetcher {
    async fn fetch_inline_chunk(
        &self,
        _stream_id: i64,
        _start_off: u64,
    ) -> CoreResult<Option<Vec<u8>>> {
        Ok(None)
    }
}

/// Seals up to one bounded slice (`MAX_SEAL_SLICE_BYTES = 16 MiB` or `MAX_SEAL_SLICE_LINES = 1,024`)
/// of committed `tail_chunks` of `stream_id` into an immutable `.pjl` + `.pdx` segment pair,
/// streaming through [`BufferedObjectWriter`] (`RFC-007` §3.2.1) and returning `has_more = true`
/// when additional unsealed `tail_chunks` remain.
#[allow(clippy::too_many_arguments)]
pub async fn seal_stream(
    cfg: &EngineConfig,
    uid: &str,
    stream_id: i64,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
) -> CoreResult<SealOutcome> {
    seal_stream_with_budget(
        cfg,
        uid,
        stream_id,
        meta,
        objs,
        codec,
        clock,
        id_gen,
        MAX_SEAL_SLICE_BYTES,
        MAX_SEAL_SLICE_LINES,
    )
    .await
}

/// Stage-1 sans-I/O seal plan produced by [`plan_seal`] from `MetaRead`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealPlan {
    pub stream_id: i64,
    pub stream_kind: PdxStreamKind,
    pub expected_sealed_len: i64,
    pub expected_sealed_seq: i64,
    #[serde(with = "serde_b64::vec")]
    pub fold_bytes: Vec<u8>,
    pub slice_chunks: Vec<TailChunkRow>,
    pub prev_sidecar: Option<String>,
    pub snap_has_more: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_id: Option<String>,
}

/// Stage-2 sans-I/O seal execution outcome produced by [`execute_seal`] from `Objects`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealExecution {
    pub stream_id: i64,
    pub expected_sealed_len: i64,
    pub expected_sealed_seq: i64,
    pub snap_has_more: bool,
    pub slice_max_chunk_seq: i64,
    pub segment: SegmentRow,
    pub retired_staged: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_id: Option<String>,
}

/// Stage 1 (`plan_seal`, pure `MetaRead`, zero `Objects`):
/// Pass 1 projects `(chunk_seq, start_off, end_off, length(line_index)/20, length(facts)+length(line_index))`
/// with `LIMIT eff_max_chunks + 1` (zero BLOBs!) and enforces `MAX_SEAL_PLAN_META_BYTES` (`512 KiB`)
/// alongside byte/line/chunk limits (always admitting `>= 1` chunk). Pass 2 loads BLOBs ONLY for
/// the selected slice (skipping `inline_bytes` in SQL when `include_inline_bytes == false`).
pub fn plan_seal(
    r: &dyn MetaRead,
    stream_id: i64,
    max_slice_bytes: usize,
    max_slice_lines: usize,
    max_chunks: usize,
    include_inline_bytes: bool,
) -> CoreResult<Option<SealPlan>> {
    let Some(sr) = catalog::get_stream_by_id(r, stream_id)? else {
        return Ok(None);
    };
    if sr.quarantined_at.is_some() {
        return Ok(None);
    }

    // Apply half-split automatically if durable attempt_count >= 2 (RFC-007 §3.1.3).
    let (eff_max_bytes, eff_max_lines) = if sr.attempt_count >= 2 {
        ((max_slice_bytes / 2).max(1), (max_slice_lines / 2).max(1))
    } else {
        (max_slice_bytes.max(1), max_slice_lines.max(1))
    };
    let eff_max_chunks = max_chunks.max(1);
    let scan_limit =
        i64::try_from(eff_max_chunks.saturating_add(1)).unwrap_or(MAX_SQL_INT).min(MAX_SQL_INT);

    // Pass 1: zero-BLOB projection bounded to `eff_max_chunks + 1`.
    let proj_rows = r.query(
        "SELECT chunk_seq, start_off, end_off, length(line_index) / 20, length(facts) + length(line_index)
         FROM tail_chunks
         WHERE stream_id = ?1
         ORDER BY chunk_seq ASC
         LIMIT ?2",
        sql_params!(stream_id, scan_limit),
    )?;
    if proj_rows.is_empty() {
        return Ok(None);
    }

    let mut slice_len = 0usize;
    let mut acc_bytes = 0usize;
    let mut acc_lines = 0usize;
    let mut acc_meta_bytes = 0usize;
    let mut last_chunk_seq = 0i64;
    for row in &proj_rows {
        let chunk_seq = row.get_i64(0)?;
        let start_off = row.get_i64(1)?;
        let end_off = row.get_i64(2)?;
        let tc_lines = usize::try_from(row.get_i64(3)?.max(0)).unwrap_or(0);
        let tc_meta = usize::try_from(row.get_i64(4)?.max(0)).unwrap_or(0);
        let tc_bytes = usize::try_from(end_off.saturating_sub(start_off)).unwrap_or(usize::MAX);
        if slice_len > 0
            && (slice_len >= eff_max_chunks
                || acc_bytes.saturating_add(tc_bytes) > eff_max_bytes
                || acc_lines.saturating_add(tc_lines) > eff_max_lines
                || (!include_inline_bytes
                    && acc_meta_bytes.saturating_add(tc_meta) > MAX_SEAL_PLAN_META_BYTES))
        {
            break;
        }
        slice_len += 1;
        acc_bytes = acc_bytes.saturating_add(tc_bytes);
        acc_lines = acc_lines.saturating_add(tc_lines);
        acc_meta_bytes = acc_meta_bytes.saturating_add(tc_meta);
        last_chunk_seq = chunk_seq;
    }
    let snap_has_more = slice_len < proj_rows.len();

    let prev_sidecar = if sr.sealed_len > 0 {
        match catalog::last_segment_before(r, stream_id, sr.sealed_len)? {
            Some(seg) if seg.end_off == sr.sealed_len => Some(seg.sidecar),
            other => {
                // Native reads are no transaction: the stream may be gone since its row was read.
                if catalog::get_stream_by_id(r, stream_id)?.is_none() {
                    return Ok(None);
                }
                return Err(CoreError::StorageInconsistency(format!(
                    "stream {stream_id} is sealed up to {}, but its last segment ends at {:?}",
                    sr.sealed_len,
                    other.map(|seg| seg.end_off)
                )));
            }
        }
    } else {
        None
    };

    let stream_kind = match sr.kind.as_str() {
        "session" => PdxStreamKind::Session,
        "herder-journal" => PdxStreamKind::HerderJournal,
        other => {
            return Err(CoreError::BadRequest(format!(
                "unknown stream kind {other} on stream {stream_id}"
            )));
        }
    };
    let Some(fold_bytes) = sr.fold else {
        return Err(CoreError::Internal(anyhow!("missing streams.fold on seal")));
    };

    // Pass 2: load BLOBs ONLY for the selected slice (`chunk_seq <= last_chunk_seq`), projecting
    // `NULL` for `inline_bytes` when `include_inline_bytes == false` so `PikaDO` never loads them.
    let slice_sql = if include_inline_bytes {
        "SELECT stream_id, chunk_seq, start_off, end_off, inline_bytes, staged_object, staged_bytes, line_index, facts
         FROM tail_chunks
         WHERE stream_id = ?1 AND chunk_seq <= ?2
         ORDER BY chunk_seq ASC"
    } else {
        "SELECT stream_id, chunk_seq, start_off, end_off, NULL, staged_object, staged_bytes, line_index, facts
         FROM tail_chunks
         WHERE stream_id = ?1 AND chunk_seq <= ?2
         ORDER BY chunk_seq ASC"
    };
    let slice_chunks = r.query_map(
        slice_sql,
        sql_params!(stream_id, last_chunk_seq),
        |row| {
            Ok(TailChunkRow {
                stream_id: row.get_i64(0)?,
                chunk_seq: row.get_i64(1)?,
                start_off: row.get_i64(2)?,
                end_off: row.get_i64(3)?,
                inline_bytes: row.get_opt_blob(4)?.map(<[u8]>::to_vec),
                staged_object: row.get_opt_str(5)?.map(str::to_owned),
                staged_bytes: u64::try_from(row.get_i64(6)?.max(0)).unwrap_or(0),
                line_index: row.get_blob(7)?.to_vec(),
                facts: row.get_blob(8)?.to_vec(),
            })
        },
    )?;

    Ok(Some(SealPlan {
        stream_id,
        stream_kind,
        expected_sealed_len: sr.sealed_len,
        expected_sealed_seq: sr.sealed_seq,
        fold_bytes,
        slice_chunks,
        prev_sidecar,
        snap_has_more,
        lease_id: None,
    }))
}

/// Step-1 streaming verification of a single-line oversized frame (`> PJL_FRAME_TARGET_BYTES`):
/// streams `[comp_off, comp_end)` via `objs.get_range_stream` -> `ZstdStreamDecoder`, verifying
/// exact `raw_len == line_len + 1`, zero embedded `\n`, trailing `\n`, and `sha256_128`.
/// Buffers the single `Vec` ONLY when `need_raw_rehydrate == true`.
/// Returns `Ok(None)` on `ObjectsError::NotFound` (`SealRetryConcurrent`).
#[allow(clippy::too_many_arguments)]
async fn verify_passthrough_frame_step1<O: Objects>(
    objs: &O,
    codec: &dyn ZstdCodec,
    stg_key: &str,
    comp_off: u64,
    comp_len: u32,
    expected: LineIndexEntry,
    need_raw_rehydrate: bool,
) -> CoreResult<Option<Option<Vec<u8>>>> {
    let comp_end = comp_off
        .checked_add(u64::from(comp_len))
        .ok_or_else(|| CoreError::BadRequest("passthrough frame comp_end overflow".to_owned()))?;
    let line_len = usize::try_from(expected.line_len)
        .map_err(|_| CoreError::BadRequest("passthrough line_len exceeds usize".to_owned()))?;
    let expected_raw_len = line_len
        .checked_add(1)
        .ok_or_else(|| CoreError::PayloadTooLarge("passthrough raw_len overflow".to_owned()))?;

    let mut raw_buf: Option<Vec<u8>> = if need_raw_rehydrate {
        let mut v = Vec::new();
        v.try_reserve_exact(line_len).map_err(|e| {
            CoreError::ServiceUnavailable(format!(
                "passthrough seal reserve {line_len} bytes failed: {e}"
            ))
        })?;
        Some(v)
    } else {
        None
    };

    let mut decoder = codec.new_stream_decoder().map_err(|e| {
        CoreError::StorageInconsistency(format!("init passthrough zstd decoder: {e:#}"))
    })?;
    let mut hasher = Sha256::new();
    let mut decoded_total: usize = 0;
    let mut saw_trailing_nl = false;
    let mut decode_err: Option<CoreError> = None;

    let mut process_decoded = |decoded: &[u8]| -> anyhow::Result<()> {
        let next_total = decoded_total
            .checked_add(decoded.len())
            .ok_or_else(|| anyhow!("passthrough decoded length overflow"))?;
        if next_total > expected_raw_len {
            return Err(anyhow!(
                "passthrough frame decoded length exceeds expected {expected_raw_len}"
            ));
        }
        let body_rem = line_len.saturating_sub(decoded_total);
        let body_take = decoded.len().min(body_rem);
        if body_take > 0 {
            let body_slice = &decoded[..body_take];
            if body_slice.contains(&b'\n') {
                return Err(anyhow!("passthrough frame contains embedded newline"));
            }
            hasher.update(body_slice);
            if let Some(ref mut buf) = raw_buf {
                buf.extend_from_slice(body_slice);
            }
        }
        if decoded.len() > body_take {
            let tail = &decoded[body_take..];
            if tail.len() != 1 || tail[0] != b'\n' {
                return Err(anyhow!("passthrough frame missing trailing newline"));
            }
            saw_trailing_nl = true;
        }
        decoded_total = next_total;
        Ok(())
    };

    let stream_res = objs
        .get_range_stream(stg_key, comp_off, comp_end, &mut |chunk| {
            if let Err(e) = decoder.feed(chunk, &mut process_decoded) {
                decode_err = Some(CoreError::StorageInconsistency(format!(
                    "corrupt passthrough frame in {stg_key}: {e:#}"
                )));
                return Err(anyhow!("passthrough frame verify aborted"));
            }
            Ok(())
        })
        .await;

    if let Some(err) = decode_err {
        return Err(err);
    }
    match stream_res {
        Ok(()) => {}
        Err(ObjectsError::NotFound(_)) => return Ok(None),
        Err(e) => return Err(CoreError::from(e)),
    }

    decoder.finish(&mut process_decoded).map_err(|e| {
        CoreError::StorageInconsistency(format!("corrupt passthrough frame in {stg_key}: {e:#}"))
    })?;

    if decoded_total != expected_raw_len || !saw_trailing_nl {
        return Err(CoreError::StorageInconsistency(format!(
            "passthrough frame in {stg_key} decoded {decoded_total} bytes (expected {expected_raw_len})"
        )));
    }
    let digest = hasher.finalize();
    if digest[..16] != expected.sha256_128 {
        return Err(CoreError::StorageInconsistency(format!(
            "staged object {stg_key} passthrough checksum mismatch"
        )));
    }
    Ok(Some(raw_buf))
}

/// Stage 2 (`execute_seal`, pure `Objects` + CPU, zero `Meta`):
/// delegates to [`execute_seal_with_inline_fetcher`] with [`NoopSealInlineFetcher`] (for callers
/// whose `SealPlan.slice_chunks` already contain `inline_bytes`).
#[allow(clippy::too_many_arguments)]
pub async fn execute_seal<O, I>(
    cfg: &EngineConfig,
    uid: &str,
    plan: &SealPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    on_intents: &I,
) -> CoreResult<Option<SealExecution>>
where
    O: Objects,
    I: IntentSink,
{
    execute_seal_with_inline_fetcher(
        cfg,
        uid,
        plan,
        objs,
        codec,
        clock,
        id_gen,
        on_intents,
        &NoopSealInlineFetcher,
    )
    .await
}

/// Stage 2 (`execute_seal_with_inline_fetcher`, pure `Objects` + CPU, zero `Meta`):
/// - Lazily fetches stripped inline chunks one at a time via `inline_fetcher` (zero eager preload).
/// - Feeds each chunk/rehydrated line incrementally into `SessionReducer` (zero `all_facts` buffer).
/// - Executes two-step verbatim passthrough for oversized single-line frames (`> 256 KiB`),
///   returning `Ok(None)` on `NotFound` in BOTH Step 1 and Step 2 (`SealRetryConcurrent`).
/// - Streams `.pdx` upload directly into `BufferedObjectWriter` via [`encode_pdx_streaming`].
#[allow(clippy::too_many_arguments)]
pub async fn execute_seal_with_inline_fetcher<O, I, F>(
    cfg: &EngineConfig,
    uid: &str,
    plan: &SealPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    on_intents: &I,
    inline_fetcher: &F,
) -> CoreResult<Option<SealExecution>>
where
    O: Objects,
    I: IntentSink,
    F: SealInlineFetcher,
{
    validate_uid(uid).map_err(|e| CoreError::BadRequest(e.to_string()))?;
    if plan.slice_chunks.is_empty() {
        return Ok(None);
    }

    let prev_checkpoint = if let Some(ref sidecar) = plan.prev_sidecar {
        let size = match objs.head_size(sidecar).await {
            Ok(s) => s,
            Err(ObjectsError::NotFound(_)) => return Ok(None),
            Err(e) => return Err(CoreError::from(e)),
        };
        let hdr_read_end = size.min((PDX_HEADER_LEN + 16 * PDX_DIR_ENTRY_LEN) as u64);
        let hdr_bytes = match objs.get_range(sidecar, 0, hdr_read_end).await {
            Ok(b) => b,
            Err(ObjectsError::NotFound(_)) => return Ok(None),
            Err(e) => return Err(CoreError::from(e)),
        };
        let header = decode_pdx_header(&hdr_bytes)?;
        match read_pdx_section(codec, objs, sidecar, &header, SectionTag::FoldCheckpoint).await {
            Ok(Some(PdxSection::FoldCheckpoint(cp))) => Some(cp),
            Ok(_) => None,
            Err(CoreError::NotFound(_)) => return Ok(None),
            Err(e) => return Err(e),
        }
    } else {
        None
    };

    let bucket = match plan.stream_kind {
        PdxStreamKind::Session => StreamBucket::Session,
        PdxStreamKind::HerderJournal => StreamBucket::Herder,
    };
    let sid_u32 = u32::try_from(plan.stream_id)
        .map_err(|_| CoreError::Internal(anyhow!("stream id {} exceeds u32", plan.stream_id)))?;
    let expected_sealed_len_u64 = u64::try_from(plan.expected_sealed_len)?;
    let expected_sealed_seq_u32 = u32::try_from(plan.expected_sealed_seq)?;
    let slice_max_chunk_seq = plan.slice_chunks.last().unwrap().chunk_seq;
    let mut fold_cp = FoldState::decode(&plan.fold_bytes)?.to_checkpoint();

    let now_ms = clock.now_ms();
    let ulid = id_gen.next_ulid(now_ms);
    let pjl_key = segment_pjl_key(uid, bucket, sid_u32, expected_sealed_len_u64, &ulid);
    let pdx_key = segment_pdx_key(uid, bucket, sid_u32, expected_sealed_len_u64, &ulid);
    let expires_at = now_ms + cfg.intent_ttl_ms;

    on_intents
        .register_intents(&[
            ObjectIntentRow {
                key: pjl_key.clone(),
                upload_id: None,
                expires_at,
            },
            ObjectIntentRow {
                key: pdx_key.clone(),
                upload_id: None,
                expires_at,
            },
        ])
        .await?;

    let acc_lines: usize = plan
        .slice_chunks
        .iter()
        .map(|tc| tc.line_index.len() / 20)
        .sum();
    let pool = SlabPool::global();
    let mut pjl_writer = StreamingPjlWriter::new(
        BufferedObjectWriter::new(pjl_key.clone(), pool),
        expected_sealed_len_u64,
        expected_sealed_seq_u32,
    );
    let upload_sink = IntentUploadSink::new(on_intents, expires_at);

    let prev_session_cp = match (plan.stream_kind, prev_checkpoint.as_ref()) {
        (PdxStreamKind::Session, Some(PdxFoldCheckpoint::Session(prev))) => Some(prev),
        _ => None,
    };
    let mut reducer = SessionReducer::new_for_seal(prev_session_cp, acc_lines);
    let mut herder_events: Vec<PdxHerderEvent> = Vec::new();
    let mut retired_staged: Vec<String> = Vec::new();
    let mut cur_off = expected_sealed_len_u64;
    let mut total_sealed_lines = 0usize;

    let stream_res: CoreResult<bool> = async {
        for tc in &plan.slice_chunks {
            let tc_start = u64::try_from(tc.start_off)?;
            let tc_end = u64::try_from(tc.end_off)?;
            if tc_start != cur_off || tc_end < tc_start {
                return Err(CoreError::StorageInconsistency(format!(
                    "tail_chunk seq {} bounds {tc_start}..{tc_end} invalid for expected {cur_off}",
                    tc.chunk_seq
                )));
            }
            let expected_idx = decode_line_index(&tc.line_index)?;
            let mut tc_facts = decode_tail_facts(&tc.facts)?;
            if tc_facts.len() != expected_idx.len() {
                return Err(CoreError::Internal(anyhow!(
                    "tail_chunk {} facts count {} != line_index count {}",
                    tc.chunk_seq,
                    tc_facts.len(),
                    expected_idx.len()
                )));
            }

            if let Some(stg_key) = &tc.staged_object {
                retired_staged.push(stg_key.clone());
                let mut cursor = match PjlFrameCursor::open(objs, stg_key.clone()).await {
                    Ok(c) => c.with_offset_range(tc_start, tc_end),
                    Err(CoreError::NotFound(_)) => return Ok(true),
                    Err(e) => return Err(e),
                };
                let mut line_in_chunk = 0usize;
                let mut cur_line_off = tc_start;
                while let Some(frame_entry) = cursor.next_frame_entry().copied() {
                    let frame_abs_start = cursor
                        .footer()
                        .start_off
                        .checked_add(frame_entry.raw_off)
                        .ok_or_else(|| {
                            CoreError::StorageInconsistency("pjl frame raw_off overflow".into())
                        })?;
                    let frame_abs_end = frame_abs_start
                        .checked_add(u64::from(frame_entry.raw_len))
                        .ok_or_else(|| {
                            CoreError::StorageInconsistency("pjl frame raw_end overflow".into())
                        })?;

                    let can_passthrough = frame_entry.line_count == 1
                        && (frame_entry.raw_len as usize) > PJL_FRAME_TARGET_BYTES
                        && frame_abs_start == cur_line_off
                        && frame_abs_end <= tc_end
                        && expected_idx.get(line_in_chunk).is_some_and(|exp| {
                            u64::from(frame_entry.raw_len) == u64::from(exp.line_len) + 1
                        });

                    if can_passthrough {
                        cursor.advance_frame();
                        let exp = expected_idx[line_in_chunk];
                        let fact = &mut tc_facts[line_in_chunk];
                        let need_rehydrate = needs_seal_raw_rehydrate(fact);

                        // Step 1: stream-verify frame via `get_range_stream` -> `ZstdStreamDecoder`.
                        // Buffer single raw Vec ONLY when `need_rehydrate == true`, then drop BEFORE Step 2!
                        let Some(raw_opt) = verify_passthrough_frame_step1(
                            objs,
                            codec,
                            stg_key,
                            frame_entry.comp_off,
                            frame_entry.comp_len,
                            exp,
                            need_rehydrate,
                        )
                        .await?
                        else {
                            return Ok(true);
                        };
                        if let Some(raw_buf) = raw_opt {
                            rehydrate_if_needed(plan.stream_kind, &raw_buf, fact, cfg)?;
                            drop(raw_buf);
                        }

                        // Step 2: stream verified compressed frame bytes in 2 MiB chunks directly
                        // into `StreamingPjlWriter::push_passthrough_frame`.
                        match pjl_writer
                            .push_passthrough_frame(
                                objs,
                                codec,
                                stg_key,
                                frame_entry.comp_off,
                                frame_entry.comp_len,
                                exp,
                                &upload_sink,
                            )
                            .await
                        {
                            Ok(()) => {}
                            Err(CoreError::NotFound(_)) => return Ok(true),
                            Err(e) => return Err(e),
                        }
                        push_fact_into_seal_state(&mut reducer, &mut herder_events, fact);
                        cur_line_off = frame_abs_end;
                        line_in_chunk += 1;
                        total_sealed_lines += 1;
                    } else {
                        let Some(frame) = (match cursor.next_frame(objs, codec, None).await {
                            Ok(f) => f,
                            Err(CoreError::NotFound(_)) => return Ok(true),
                            Err(e) => return Err(e),
                        }) else {
                            break;
                        };
                        for (_seq, _off, raw) in frame.iter() {
                            let Some(exp) = expected_idx.get(line_in_chunk) else {
                                return Err(CoreError::StorageInconsistency(format!(
                                    "staged object {stg_key} yielded more lines than expected {}",
                                    expected_idx.len()
                                )));
                            };
                            if raw.len() != exp.line_len as usize
                                || sha256_128(raw) != exp.sha256_128
                            {
                                return Err(CoreError::StorageInconsistency(format!(
                                    "staged object {stg_key} checksum mismatch"
                                )));
                            }
                            let fact = &mut tc_facts[line_in_chunk];
                            rehydrate_if_needed(plan.stream_kind, raw, fact, cfg)?;
                            pjl_writer
                                .push_line(objs, codec, raw, &upload_sink)
                                .await?;
                            push_fact_into_seal_state(&mut reducer, &mut herder_events, fact);
                            cur_line_off = cur_line_off
                                .checked_add(u64::try_from(raw.len() + 1)?)
                                .ok_or_else(|| {
                                    CoreError::StorageInconsistency("seal line off overflow".into())
                                })?;
                            line_in_chunk += 1;
                            total_sealed_lines += 1;
                        }
                    }
                }
                if line_in_chunk != expected_idx.len() {
                    return Err(CoreError::StorageInconsistency(format!(
                        "staged object {stg_key} line count {line_in_chunk} != expected {}",
                        expected_idx.len()
                    )));
                }
            } else {
                // Inline chunk: either already populated in `tc.inline_bytes` (native) or lazily
                // fetched one chunk at a time via `inline_fetcher` (Edge QueueWorker).
                let fetched_inline: Option<Vec<u8>> = if tc.inline_bytes.is_some() {
                    None
                } else {
                    match inline_fetcher.fetch_inline_chunk(tc.stream_id, tc_start).await? {
                        Some(b) => Some(b),
                        None => return Ok(true),
                    }
                };
                let inline: &[u8] = tc
                    .inline_bytes
                    .as_deref()
                    .or(fetched_inline.as_deref())
                    .expect("inline chunk bytes present");
                if u64::try_from(inline.len())? != tc_end - tc_start {
                    return Err(CoreError::StorageInconsistency(format!(
                        "tail_chunk seq {} inline length {} != {}",
                        tc.chunk_seq,
                        inline.len(),
                        tc_end - tc_start
                    )));
                }
                for (raw, fact) in split_inline_lines(inline, &expected_idx)?
                    .into_iter()
                    .zip(tc_facts.iter_mut())
                {
                    rehydrate_if_needed(plan.stream_kind, raw, fact, cfg)?;
                    pjl_writer
                        .push_line(objs, codec, raw, &upload_sink)
                        .await?;
                    push_fact_into_seal_state(&mut reducer, &mut herder_events, fact);
                    total_sealed_lines += 1;
                }
                drop(fetched_inline);
            }

            drop(tc_facts);
            cur_off = tc_end;
        }
        Ok(false)
    }
    .await;

    match stream_res {
        Ok(false) => {}
        Ok(true) => {
            let _ = pjl_writer.abort(objs).await;
            return Ok(None);
        }
        Err(e) => {
            let _ = pjl_writer.abort(objs).await;
            return Err(e);
        }
    }

    let end_off_u64 = cur_off;
    let end_seq_u32 = expected_sealed_seq_u32
        .checked_add(u32::try_from(total_sealed_lines)?)
        .ok_or_else(|| CoreError::PayloadTooLarge("sealed end_seq overflow".to_owned()))?;

    let (pjl_bytes, written_end_off, written_lines) = pjl_writer
        .finish(objs, codec, &upload_sink)
        .await?;
    debug_assert_eq!(written_end_off, end_off_u64);
    debug_assert_eq!(written_lines as usize, total_sealed_lines);

    let reduced = reducer.finish();
    if let PdxFoldCheckpoint::Session(ref mut cp) = fold_cp {
        reduced.turn_state.write_back_checkpoint(cp);
    }
    let pdx_file = PdxFile {
        stream_kind: plan.stream_kind,
        start_off: expected_sealed_len_u64,
        end_off: end_off_u64,
        start_seq: expected_sealed_seq_u32,
        end_seq: end_seq_u32,
        entries: reduced.entries,
        turns: reduced.turns,
        model_calls: reduced.model_calls,
        tool_calls: reduced.tool_calls,
        usage_events: reduced.usage_events,
        herder_events,
        spokesman_rewrites: reduced.spokesman_rewrites,
        owner_trace_summaries: reduced.owner_trace,
        fold_checkpoint: fold_cp,
    };

    let pdx_writer = BufferedObjectWriter::new(pdx_key.clone(), pool);
    let pdx_bytes: u64 =
        encode_pdx_streaming(codec, pdx_file, pdx_writer, objs, &upload_sink).await?;

    let end_off_i64 = i64::try_from(end_off_u64)?;
    let end_seq_i64 = i64::from(end_seq_u32);
    Ok(Some(SealExecution {
        stream_id: plan.stream_id,
        expected_sealed_len: plan.expected_sealed_len,
        expected_sealed_seq: plan.expected_sealed_seq,
        snap_has_more: plan.snap_has_more,
        slice_max_chunk_seq,
        segment: SegmentRow {
            stream_id: plan.stream_id,
            start_off: plan.expected_sealed_len,
            end_off: end_off_i64,
            start_seq: plan.expected_sealed_seq,
            end_seq: end_seq_i64,
            object: pjl_key,
            sidecar: pdx_key,
            pjl_bytes,
            pdx_bytes,
        },
        retired_staged,
        lease_id: plan.lease_id.clone(),
    }))
}

/// Stage 3 (`commit_seal_tx`, pure `MetaTx`, zero `Objects`):
/// when `lease_id` is `Some(lid)`, verifies `flush_leases` holds unexpired `lid` with
/// `kind = 'seal' AND start_hot_seq = stream_id AND expires_at > commit_now` (else returns
/// `SealOutcome::RetryConcurrent` without committing stale segments!), CAS-verifies stream head
/// & tail slice, consumes intents, inserts segment, deletes sealed tail chunks, retires staged
/// objects, updates `streams`, bumps `catalog_rev`, and atomically deletes `lid` on commit.
pub fn commit_seal_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    exec: &SealExecution,
    commit_now: i64,
    lease_id: Option<&str>,
) -> CoreResult<SealOutcome> {
    if let Some(lid) = lease_id {
        let lease_ok = tx.exists(
            "SELECT 1 FROM flush_leases
             WHERE lease_id = ?1 AND kind = 'seal' AND start_hot_seq = ?2 AND expires_at > ?3
             LIMIT 1",
            sql_params!(lid, exec.stream_id, commit_now),
        )?;
        if !lease_ok {
            return Ok(SealOutcome::RetryConcurrent);
        }
    }
    let Some(cur_sr) = catalog::get_stream_by_id(tx, exec.stream_id)? else {
        return Ok(SealOutcome::RetryConcurrent);
    };
    let end_off_i64 = exec.segment.end_off;
    let end_seq_i64 = exec.segment.end_seq;
    if cur_sr.sealed_len != exec.expected_sealed_len
        || cur_sr.sealed_seq != exec.expected_sealed_seq
        || cur_sr.length < end_off_i64
        || cur_sr.line_count < end_seq_i64
    {
        return Ok(SealOutcome::RetryConcurrent);
    }
    if exec.segment.start_off == end_off_i64 {
        if let Some(lid) = lease_id {
            catalog::delete_flush_lease(tx, lid)?;
        }
        return Ok(SealOutcome::NothingToSeal);
    }
    // For full-tail seals, preserve exact race semantics if a concurrent ingest appended more
    // tail_chunks before commit (matching existing Stateright/DST invariants); for bounded
    // multi-slice seals, verify the slice prefix itself is still intact.
    let cur_max_seq = catalog::max_tail_chunk_seq(tx, exec.stream_id)?;
    if !exec.snap_has_more {
        if cur_sr.length != end_off_i64
            || cur_sr.line_count != end_seq_i64
            || cur_max_seq != Some(exec.slice_max_chunk_seq)
        {
            return Ok(SealOutcome::RetryConcurrent);
        }
    } else if cur_max_seq.is_none_or(|m| m < exec.slice_max_chunk_seq) {
        return Ok(SealOutcome::RetryConcurrent);
    }

    let keys = vec![exec.segment.object.clone(), exec.segment.sidecar.clone()];
    if !catalog::consume_unexpired_intents(tx, &keys, commit_now)? {
        return Ok(SealOutcome::RetryConcurrent);
    }

    catalog::insert_segment(tx, &exec.segment)?;
    catalog::delete_tail_chunks_upto(tx, exec.stream_id, exec.slice_max_chunk_seq)?;

    let delete_after = commit_now + cfg.grace_delete_ms;
    for stg in &exec.retired_staged {
        catalog::insert_retired_object(tx, stg, None, false, delete_after)?;
    }

    let new_fold_off = cur_sr.fold_off.max(end_off_i64);
    let left_chunks = cur_max_seq.map_or(0, |max| max.saturating_sub(exec.slice_max_chunk_seq));
    let seal_due_ms = seal_due_after_seal(
        cfg,
        cur_sr.length.saturating_sub(end_off_i64),
        left_chunks,
        cur_sr.seal_due_ms,
        commit_now,
    );
    catalog::update_stream_seal(
        tx,
        exec.stream_id,
        end_off_i64,
        end_seq_i64,
        None,
        new_fold_off,
        seal_due_ms,
    )?;
    catalog::reset_stream_seal_attempt(tx, exec.stream_id)?;
    if let Some(lid) = lease_id {
        catalog::delete_flush_lease(tx, lid)?;
    }
    catalog::bump_catalog_rev(tx)?;

    let has_more = cur_sr.length > end_off_i64;
    Ok(SealOutcome::Sealed {
        pjl_key: exec.segment.object.clone(),
        pdx_key: exec.segment.sidecar.clone(),
        start_off: u64::try_from(exec.segment.start_off)?,
        end_off: u64::try_from(exec.segment.end_off)?,
        start_seq: u32::try_from(exec.segment.start_seq)?,
        end_seq: u32::try_from(exec.segment.end_seq)?,
        pjl_bytes: exec.segment.pjl_bytes,
        pdx_bytes: exec.segment.pdx_bytes,
        has_more,
    })
}

/// Bounded incremental `seal_stream` with explicit slice byte & line limits (used directly by
/// half-split retry paths when `attempt_count == 2`, `RFC-007` §3.1.3).
#[allow(clippy::too_many_arguments)]
pub async fn seal_stream_with_budget(
    cfg: &EngineConfig,
    uid: &str,
    stream_id: i64,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    max_slice_bytes: usize,
    max_slice_lines: usize,
) -> CoreResult<SealOutcome> {
    validate_uid(uid).map_err(|e| CoreError::BadRequest(e.to_string()))?;

    let Some(plan) = meta
        .read(|r| {
            Ok(plan_seal(
                r,
                stream_id,
                max_slice_bytes,
                max_slice_lines,
                usize::MAX,
                true,
            )?)
        })
        .map_err(|e| e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal))?
    else {
        return Ok(SealOutcome::NothingToSeal);
    };

    let intent_sink = MetaIntentSink(meta);
    let Some(exec) = execute_seal(cfg, uid, &plan, objs, codec, clock, id_gen, &intent_sink).await?
    else {
        return Ok(SealOutcome::RetryConcurrent);
    };

    let commit_now = clock.now_ms();
    meta.tx(|tx| Ok(commit_seal_tx(tx, cfg, &exec, commit_now, None)?))
        .map_err(|e| e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;
    use crate::catalog::init_schema;
    use crate::ingest::{Batch, PrepareOutcome, StreamBatch, commit_batch_tx, prepare_batch};
    use crate::pricing::PriceTable;
    use crate::traits::test_support::{
        FixedClock, MemoryObjects, RealZstd, RusqliteMeta, SeqIdGen,
    };
    use crate::traits::ObjResult;

    struct RacingSealObjects<'a> {
        inner: &'a MemoryObjects,
        meta: &'a RusqliteMeta,
        stream_id: i64,
        raced: AtomicBool,
    }

    impl Objects for RacingSealObjects<'_> {
        crate::delegate_objects_methods!(
            head_size,
            create_multipart,
            upload_multipart_part,
            complete_multipart,
            abort_multipart,
            get_range,
            get_range_stream,
            get_stream,
            delete_batch,
            list_page,
        );
        async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
            self.inner.put(key, data).await?;
            if key.ends_with(".pdx") && !self.raced.swap(true, Ordering::SeqCst) {
                // Simulate a concurrent sealer winning right before our commit tx runs.
                let _ = self.meta.tx(|tx| {
                    let sr = catalog::get_stream_by_id(tx, self.stream_id)?.unwrap();
                    catalog::update_stream_seal(
                        tx,
                        self.stream_id,
                        sr.length,
                        sr.line_count,
                        None,
                        sr.length,
                        None,
                    )?;
                    catalog::delete_tail_chunks_upto(tx, self.stream_id, i64::MAX)?;
                    Ok(())
                });
            }
            Ok(())
        }
    }

    #[tokio::test]
    async fn seal_stream_returns_retry_concurrent_and_leaves_unconsumed_intents_on_race() {
        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = MemoryObjects::default();
        let codec = RealZstd;
        let clock = FixedClock(10_000);
        let id_gen = SeqIdGen::new();
        let prices = PriceTable::default();

        let batch = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: "session:mac:s-race".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    r#"{"type":"session","id":"s-race","version":3,"timestamp":"2026-01-01T00:00:00Z","cwd":"/tmp/r"}"#.into(),
                ],
                ..Default::default()
            }],
        };
        let PrepareOutcome::Prepared(prepared) =
            prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, batch)
                .await
                .unwrap()
        else {
            panic!("expected Prepared");
        };
        commit_batch_tx(
            &meta,
            &cfg,
            "default",
            "mac",
            clock.now_ms(),
            &prices,
            &codec,
            &prepared,
        )
        .unwrap();
        let stream_id = meta
            .read(|r| Ok(catalog::get_stream_by_key(r, "session:mac:s-race")?.unwrap().id))
            .unwrap();

        let racing_objs = RacingSealObjects {
            inner: &objs,
            meta: &meta,
            stream_id,
            raced: AtomicBool::new(false),
        };
        let outcome = seal_stream(
            &cfg,
            "default",
            stream_id,
            &meta,
            &racing_objs,
            &codec,
            &clock,
            &id_gen,
        )
        .await
        .unwrap();
        assert_eq!(outcome, SealOutcome::RetryConcurrent);
        assert!(racing_objs.raced.load(Ordering::SeqCst));

        // Losing sealer must insert zero segments and keep its 2 object_intents for GC expiry.
        meta.read(|r| {
            assert!(catalog::list_segments(r, stream_id)?.is_empty());
            let intent_count = r
                .query_opt("SELECT COUNT(*) FROM object_intents", &[])?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(intent_count, 2);
            Ok(())
        })
        .unwrap();
    }
}
