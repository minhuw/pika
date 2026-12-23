use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;

use anyhow::anyhow;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::catalog::{
    self, CLOUD_NODE_ID, CloudLifecycleState, ObjectIntentRow, SegmentRow, TailChunkRow,
    TailLineInput,
};
use crate::fold::{
    self, ExtractedLine, FoldState, TailLineFacts, encode_tail_facts, extract_line,
    fold_herder_lines, fold_session_lines_with_prices,
};
use crate::gc;
use crate::mem_cap::MemPermit;
use crate::object_writer::BufferedObjectWriter;
use crate::pdx::PdxStreamKind;
use crate::pjl::{
    LineIndexEntry, OverlapVerify, PJL_MAX_LINE_BYTES, PjlSegmentRef, StreamingPjlWriter,
    decode_line_index, encode_line_index, verify_segments_overlap,
};
use crate::pricing::PriceTable;
use crate::reprice;
use crate::traits::{
    Clock, IdGen, IntentSink, IntentUploadSink, Meta, MetaIntentSink, MetaRead, MetaReadExt,
    MetaTx, Objects, ObjectsError, ZstdCodec,
};
use crate::util::serde_b64;
use crate::{
    CoreError, CoreResult, EngineConfig, MAX_COMMIT_BATCH_RPC_BYTES, MAX_INGEST_BATCH_STREAMS,
    MAX_STAGED_LINES_PER_BATCH, sql_params, tail_key, validate_uid,
};

const COMMIT_BATCH_ENVELOPE_MARGIN_BYTES: usize = 4 * 1024;
const VERIFY_TAIL_OVERLAP_PAGE_LIMIT: usize = 8;

#[derive(Default)]
struct CountingWriter(usize);

impl Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn json_serialized_len<T: Serialize + ?Sized>(val: &T) -> usize {
    let mut w = CountingWriter(0);
    let _ = serde_json::to_writer(&mut w, val);
    w.0
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedLineRef {
    pub staged_key: String,
    pub raw_bytes: usize,
    pub sha256: String,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Batch {
    #[serde(default)]
    pub client: Option<Value>,
    #[serde(default)]
    pub streams: Vec<StreamBatch>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamBatch {
    pub key: String,
    pub kind: String,
    pub offset: u64,
    #[serde(default)]
    pub lines: Vec<String>,
    #[serde(default)]
    pub staged_lines: Vec<StagedLineRef>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub meta: Option<Value>,
    #[serde(default)]
    pub goal_md: Option<String>,
    #[serde(default)]
    pub plan_md: Option<String>,
}

impl StreamBatch {
    pub fn total_wire_bytes(&self) -> u64 {
        let inline: u64 = self
            .lines
            .iter()
            .map(|l| (l.len() as u64).saturating_add(1))
            .sum();
        let staged: u64 = self.staged_lines.iter().map(|s| s.raw_bytes as u64).sum();
        inline.saturating_add(staged)
    }

    pub fn has_any_lines(&self) -> bool {
        !self.lines.is_empty() || !self.staged_lines.is_empty()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct StreamLength {
    pub length: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchResponse {
    pub streams: BTreeMap<String, StreamLength>,
    #[serde(default)]
    pub missing_blobs: Vec<String>,
    /// Additive stream keys tombstoned during a `CloudConv` ingest (`RFC-010` §4.1.2).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_streams: Vec<String>,
}

/// Authenticated identity of a Cloud Conversation DO caller (`RFC-010` §4.1.2).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudIngestCaller {
    pub conversation_id: String,
    pub session_id: String,
    pub archive_epoch: i64,
}

/// Caller identity enforced symmetrically in both prepare and commit (`RFC-010` §4.1.2).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum IngestCaller {
    #[default]
    PhysicalNode,
    CloudConv(CloudIngestCaller),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedSealedOverlap {
    pub stream_key: String,
    pub sealed_len: u64,
    #[serde(default)]
    pub overlap_start: u64,
    #[serde(default)]
    pub overlap_end: u64,
    pub segment_objects: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedChunk {
    pub start_off: u64,
    pub end_off: u64,
    #[serde(default, with = "serde_b64::opt_vec")]
    pub inline_bytes: Option<Vec<u8>>,
    pub staged_object: Option<String>,
    pub staged_bytes: u64,
    pub line_entries: Vec<LineIndexEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedStream {
    pub key: String,
    pub stream_kind: PdxStreamKind,
    pub kind_str: String,
    pub name: String,
    pub offset: u64,
    pub end_off: u64,
    pub meta_json: Option<String>,
    #[serde(default)]
    pub goal_md: Option<String>,
    #[serde(default)]
    pub plan_md: Option<String>,
    pub lines: Vec<ExtractedLine>,
    pub raw_wire_lens: Vec<u64>,
    pub chunks: Vec<PreparedChunk>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedBatch {
    pub streams: Vec<PreparedStream>,
    pub verified_overlaps: Vec<VerifiedSealedOverlap>,
    pub staged_intent_keys: Vec<String>,
    pub tool_call_part_overflows: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestHeadQuery {
    pub key: String,
    #[serde(default)]
    pub offset: u64,
    #[serde(default = "default_true")]
    pub has_lines: bool,
    #[serde(default)]
    pub wire_bytes: u64,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamHeadPlan {
    pub id: i64,
    pub kind: String,
    #[serde(default)]
    pub device: String,
    pub length: i64,
    pub sealed_len: i64,
    pub line_count: i64,
    pub sealed_seq: i64,
    #[serde(default)]
    pub offset_exact_seq: Option<u32>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestStreamPlan {
    pub stream: Option<StreamHeadPlan>,
    pub covering_segments: Vec<SegmentRow>,
    #[serde(default)]
    pub queried_overlap_start: u64,
    #[serde(default)]
    pub queried_overlap_end: u64,
    /// Authoritatively `true` when the queried `session:<sid>` is owned by a `cloud_conversations`
    /// row (even before the first stream row is inserted) or has `streams.node_id == "__cloud__"`.
    #[serde(default)]
    pub cloud_owned: bool,
}

/// Sans-I/O Stage-1 snapshot produced by [`plan_ingest`] / [`plan_ingest_queries`] from `MetaRead`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestPlan {
    pub deleted_keys: BTreeSet<String>,
    pub streams: BTreeMap<String, IngestStreamPlan>,
}

#[derive(Clone, Debug)]
pub enum PrepareOutcome {
    Prepared(PreparedBatch),
    Conflict { key: String, length: u64 },
    Gap { key: String, length: u64 },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommitOutcome {
    Committed(BatchResponse),
    Reprepare,
    Conflict {
        key: String,
        length: u64,
    },
    Gap {
        key: String,
        length: u64,
    },
    /// Authoritative `410 conversation_deleted` verdict (`RFC-010` §4.1.2) triggering full tx rollback.
    ConversationDeleted {
        conversation_id: String,
        init_nonce: String,
    },
}

fn parse_stream_kind(kind: &str) -> CoreResult<(PdxStreamKind, &'static str)> {
    match kind {
        "session" => Ok((PdxStreamKind::Session, "session:")),
        "herder-journal" => Ok((PdxStreamKind::HerderJournal, "herder:")),
        _ => Err(CoreError::BadRequest(format!(
            "unknown stream kind {kind:?}"
        ))),
    }
}

fn new_fold_state(kind: PdxStreamKind, name: String, device: String) -> FoldState {
    match kind {
        PdxStreamKind::Session => FoldState::new_session(name, device),
        PdxStreamKind::HerderJournal => FoldState::new_herder(name, device),
    }
}

fn retire_chunk_objects(chunks: &[PreparedChunk], retired: &mut Vec<String>) {
    retired.extend(chunks.iter().filter_map(|c| c.staged_object.clone()));
}

fn is_overlap_covered(
    prepared: &PreparedBatch,
    stream_key: &str,
    stream_offset: u64,
    stream_end_off: u64,
    sealed_len: u64,
) -> bool {
    let needed_end = stream_end_off.min(sealed_len);
    prepared.verified_overlaps.iter().any(|v| {
        v.stream_key == stream_key
            && v.sealed_len == sealed_len
            && v.overlap_start <= stream_offset
            && v.overlap_end >= needed_end
    })
}

pub fn validate_batch_syntax(
    cfg: &EngineConfig,
    uid: &str,
    batch: &Batch,
) -> CoreResult<Vec<(PdxStreamKind, String)>> {
    validate_uid(uid).map_err(|e| CoreError::BadRequest(e.to_string()))?;

    if batch.streams.len() > MAX_INGEST_BATCH_STREAMS {
        return Err(CoreError::BadRequest(format!(
            "batch_too_many_streams: batch stream count {} exceeds max {}",
            batch.streams.len(),
            MAX_INGEST_BATCH_STREAMS
        )));
    }

    let staging_prefix = format!("u/{uid}/staging/");
    let mut total_lines = 0usize;
    let mut total_inline_wire_bytes = 0usize;
    let mut total_staged_lines = 0usize;

    for s in &batch.streams {
        total_lines = total_lines
            .saturating_add(s.lines.len())
            .saturating_add(s.staged_lines.len());
        total_staged_lines = total_staged_lines.saturating_add(s.staged_lines.len());
        for l in &s.lines {
            let wire = l
                .len()
                .checked_add(1)
                .ok_or_else(|| CoreError::PayloadTooLarge("line length overflow".to_owned()))?;
            if wire > PJL_MAX_LINE_BYTES {
                return Err(CoreError::PayloadTooLarge(format!(
                    "line in {} ({wire} bytes) exceeds {PJL_MAX_LINE_BYTES} limit",
                    s.key
                )));
            }
            total_inline_wire_bytes = total_inline_wire_bytes.saturating_add(wire);
        }
        for staged in &s.staged_lines {
            if !staged.staged_key.starts_with(&staging_prefix)
                || staged.staged_key[staging_prefix.len()..].is_empty()
                || staged.staged_key[staging_prefix.len()..].contains('/')
                || staged.raw_bytes == 0
            {
                return Err(CoreError::BadRequest(format!(
                    "invalid_staged_line: key={} invalid staged reference {}",
                    s.key, staged.staged_key
                )));
            }
            if staged.raw_bytes > PJL_MAX_LINE_BYTES {
                return Err(CoreError::PayloadTooLarge(format!(
                    "staged line in {} ({} bytes) exceeds {PJL_MAX_LINE_BYTES} limit",
                    s.key, staged.raw_bytes
                )));
            }
        }
        // `goalMd`/`planMd` are bounded independently by `HERDER_DOC_MAX_BYTES` and excluded from
        // inline line wire byte cap (`RFC-009` §6.1 `4A.1`).
        for (doc_field, doc) in [("goalMd", &s.goal_md), ("planMd", &s.plan_md)] {
            if let Some(content) = doc
                && content.len() > catalog::HERDER_DOC_MAX_BYTES
            {
                return Err(CoreError::PayloadTooLarge(format!(
                    "{doc_field} in {} ({} bytes) exceeds {} limit",
                    s.key,
                    content.len(),
                    catalog::HERDER_DOC_MAX_BYTES
                )));
            }
        }
    }
    if total_staged_lines > MAX_STAGED_LINES_PER_BATCH {
        return Err(CoreError::BadRequest(format!(
            "batch staged line count {total_staged_lines} exceeds max {MAX_STAGED_LINES_PER_BATCH}"
        )));
    }
    if total_lines > cfg.max_batch_lines {
        return Err(CoreError::PayloadTooLarge(format!(
            "batch line count {total_lines} exceeds max_batch_lines ({})",
            cfg.max_batch_lines
        )));
    }
    if total_inline_wire_bytes > cfg.max_batch_bytes {
        return Err(CoreError::PayloadTooLarge(format!(
            "batch inline wire bytes {total_inline_wire_bytes} exceeds max_batch_bytes ({})",
            cfg.max_batch_bytes
        )));
    }

    let mut parsed_kinds = Vec::with_capacity(batch.streams.len());
    let mut seen_stream_keys: BTreeSet<&str> = BTreeSet::new();
    for s in &batch.streams {
        if !seen_stream_keys.insert(s.key.as_str()) {
            return Err(CoreError::BadRequest(format!(
                "duplicate stream key {:?} in batch",
                s.key
            )));
        }
        let (kind, prefix) = parse_stream_kind(&s.kind)?;
        let Some(name) = s.key.strip_prefix(prefix).filter(|n| !n.is_empty()) else {
            return Err(CoreError::BadRequest(format!(
                "stream key {:?} does not match kind {}",
                s.key, s.kind
            )));
        };
        for l in &s.lines {
            // Strictly reject embedded LF (`0x0a`); preserve CR (`0x0d`) verbatim (`4A.1`).
            if l.contains('\n') {
                return Err(CoreError::BadRequest(format!(
                    "a line of {} contains a newline",
                    s.key
                )));
            }
        }
        if kind != PdxStreamKind::HerderJournal && (s.goal_md.is_some() || s.plan_md.is_some()) {
            return Err(CoreError::BadRequest(format!(
                "goalMd/planMd are only valid on herder-journal streams ({})",
                s.key
            )));
        }
        parsed_kinds.push((kind, name.to_owned()));
    }
    Ok(parsed_kinds)
}

/// Stage 1 (`plan_ingest_queries`, pure `MetaRead`, zero `Objects`):
/// snapshots stream heads, covering sealed segments (with exact queried bounds), full-tail
/// `LAG()` contiguity + 4-byte `offset_exact_seq`, and `deleted_streams` tombstones.
pub fn plan_ingest_queries(
    r: &dyn MetaRead,
    stream_queries: &[IngestHeadQuery],
    max_rows: usize,
) -> CoreResult<IngestPlan> {
    if stream_queries.len() > max_rows {
        return Err(CoreError::PayloadTooLarge(format!(
            "ingest-heads stream count {} exceeds limit {max_rows}",
            stream_queries.len()
        )));
    }
    let check_keys: Vec<String> = stream_queries.iter().map(|q| q.key.clone()).collect();
    let queried_session_ids: Vec<String> = stream_queries
        .iter()
        .filter_map(|q| q.key.strip_prefix("session:").map(str::to_owned))
        .collect();

    let deleted_keys = catalog::filter_deleted_streams(r, &check_keys)?;
    let cloud_session_ids = catalog::filter_cloud_owned_sessions(r, &queried_session_ids)?;
    let mut streams = BTreeMap::new();
    for q in stream_queries {
        if deleted_keys.contains(&q.key) || streams.contains_key(&q.key) {
            continue;
        }
        let session_cloud_owned = q
            .key
            .strip_prefix("session:")
            .is_some_and(|sid| cloud_session_ids.contains(sid));
        let row = catalog::get_stream_by_key(r, &q.key)?;
        let snap = match row {
            Some(sr) => {
                let sealed_len_u64 = u64::try_from(sr.sealed_len).map_err(|_| {
                    CoreError::StorageInconsistency(format!(
                        "key={}: negative sealed_len {}",
                        q.key, sr.sealed_len
                    ))
                })?;
                let cur_len_u64 = u64::try_from(sr.length).map_err(|_| {
                    CoreError::StorageInconsistency(format!(
                        "key={}: negative stream length {}",
                        q.key, sr.length
                    ))
                })?;

                let (covering_segments, queried_overlap_start, queried_overlap_end) =
                    if q.has_lines && q.offset < sealed_len_u64 {
                        let ov_start = q.offset;
                        let ov_end = if q.wire_bytes > 0 {
                            q.offset.saturating_add(q.wire_bytes).min(sealed_len_u64)
                        } else {
                            sealed_len_u64
                        };
                        let seg_limit = if max_rows == usize::MAX {
                            None
                        } else {
                            Some(max_rows.saturating_add(1))
                        };
                        let segs = catalog::list_segments_covering(
                            r,
                            sr.id,
                            i64::try_from(ov_start)?,
                            i64::try_from(ov_end)?,
                            seg_limit,
                        )?;
                        if max_rows != usize::MAX && segs.len() > max_rows {
                            return Err(CoreError::PayloadTooLarge(format!(
                                "overlap_too_fragmented: key={} covering segments exceed {max_rows}",
                                q.key
                            )));
                        }
                        (segs, ov_start, ov_end)
                    } else {
                        (Vec::new(), 0, 0)
                    };

                // Full-tail `LAG()` contiguity check + in-DO exact `offset_exact_seq` (`4A.1` #3).
                let offset_exact_seq =
                    if q.has_lines && q.offset >= sealed_len_u64 && q.offset < cur_len_u64 {
                        let Some(target) = catalog::find_tail_chunk_covering_offset(
                            r,
                            sr.id,
                            i64::try_from(q.offset)?,
                        )?
                        else {
                            return Err(CoreError::StorageInconsistency(format!(
                                "key={}: missing covering tail_chunk for offset {} in [{}, {})",
                                q.key, q.offset, sealed_len_u64, cur_len_u64
                            )));
                        };
                        let audit = catalog::audit_tail_contiguity_lag(
                            r,
                            sr.id,
                            target.chunk_seq,
                            sr.sealed_len,
                        )?;
                        let expected_total = sr
                            .sealed_seq
                            .checked_add(audit.total_tail_lines);
                        if audit.chunk_count == 0
                            || audit.bad_idx != 0
                            || audit.bad_span != 0
                            || audit.bad_first != 0
                            || audit.bad_link != 0
                            || audit.last_end != sr.length
                            || expected_total != Some(sr.line_count)
                        {
                            return Err(CoreError::StorageInconsistency(format!(
                                "key={}: tail_chunks contiguity audit failed (chunks={}, bad_idx={}, bad_span={}, bad_first={}, bad_link={}, last_end={}, stream_len={}, expected_lines={:?}, line_count={})",
                                q.key,
                                audit.chunk_count,
                                audit.bad_idx,
                                audit.bad_span,
                                audit.bad_first,
                                audit.bad_link,
                                audit.last_end,
                                sr.length,
                                expected_total,
                                sr.line_count
                            )));
                        }

                        let target_start = u64::try_from(target.start_off).map_err(|_| {
                            CoreError::StorageInconsistency(format!(
                                "key={}: negative target chunk start_off {}",
                                q.key, target.start_off
                            ))
                        })?;
                        let target_end = u64::try_from(target.end_off).map_err(|_| {
                            CoreError::StorageInconsistency(format!(
                                "key={}: negative target chunk end_off {}",
                                q.key, target.end_off
                            ))
                        })?;
                        let expected_span = target_end.checked_sub(target_start).ok_or_else(|| {
                            CoreError::StorageInconsistency(format!(
                                "key={}: inverted target chunk span [{target_start}, {target_end})",
                                q.key
                            ))
                        })?;
                        let sealed_seq_u32 = u32::try_from(sr.sealed_seq).map_err(|_| {
                            CoreError::StorageInconsistency(format!(
                                "key={}: sealed_seq {} out of u32 range",
                                q.key, sr.sealed_seq
                            ))
                        })?;
                        let preceding_u32 = u32::try_from(audit.preceding_lines).map_err(|_| {
                            CoreError::StorageInconsistency(format!(
                                "key={}: preceding_lines {} out of u32 range",
                                q.key, audit.preceding_lines
                            ))
                        })?;
                        let mut cur_seq = sealed_seq_u32.checked_add(preceding_u32).ok_or_else(|| {
                            CoreError::StorageInconsistency(format!(
                                "key={}: tail seq overflow",
                                q.key
                            ))
                        })?;
                        let entries = decode_line_index(&target.line_index).map_err(|e| {
                            CoreError::StorageInconsistency(format!(
                                "key={}: corrupt target tail_chunk line_index: {e}",
                                q.key
                            ))
                        })?;
                        let mut cur_off = target_start;
                        let mut sum_span = 0u64;
                        let mut found = None;
                        for entry in entries {
                            if cur_off == q.offset {
                                found = Some(cur_seq);
                            }
                            let wire = u64::from(entry.line_len) + 1;
                            sum_span = sum_span.checked_add(wire).ok_or_else(|| {
                                CoreError::StorageInconsistency(format!(
                                    "key={}: target tail_chunk span overflow",
                                    q.key
                                ))
                            })?;
                            cur_off = cur_off.saturating_add(wire);
                            cur_seq = cur_seq.saturating_add(1);
                        }
                        if sum_span != expected_span {
                            return Err(CoreError::StorageInconsistency(format!(
                                "key={}: target tail_chunk line_index sum {sum_span} != span {expected_span}",
                                q.key
                            )));
                        }
                        found
                    } else {
                        None
                    };

                let cloud_owned = session_cloud_owned || sr.device == CLOUD_NODE_ID;
                IngestStreamPlan {
                    stream: Some(StreamHeadPlan {
                        id: sr.id,
                        kind: sr.kind,
                        device: sr.device,
                        length: sr.length,
                        sealed_len: sr.sealed_len,
                        line_count: sr.line_count,
                        sealed_seq: sr.sealed_seq,
                        offset_exact_seq,
                    }),
                    covering_segments,
                    queried_overlap_start,
                    queried_overlap_end,
                    cloud_owned,
                }
            }
            None => IngestStreamPlan {
                cloud_owned: session_cloud_owned,
                ..IngestStreamPlan::default()
            },
        };
        streams.insert(q.key.clone(), snap);
    }
    Ok(IngestPlan {
        deleted_keys,
        streams,
    })
}

/// Stage 1 (`plan_ingest`, pure `MetaRead`, zero `Objects`) for an in-memory [`Batch`].
pub fn plan_ingest(r: &dyn MetaRead, batch: &Batch) -> CoreResult<IngestPlan> {
    let stream_queries: Vec<IngestHeadQuery> = batch
        .streams
        .iter()
        .map(|s| IngestHeadQuery {
            key: s.key.clone(),
            offset: s.offset,
            has_lines: s.has_any_lines(),
            wire_bytes: s.total_wire_bytes(),
        })
        .collect();
    plan_ingest_queries(r, &stream_queries, usize::MAX)
}

fn upgrade_ingest_permit(
    permit: &mut Option<&mut MemPermit>,
    max_single_staged_bytes: usize,
    inline_wire_bytes: usize,
    accumulated_extracted_bytes: usize,
) -> CoreResult<()> {
    if let Some(p) = permit.as_deref_mut() {
        let want = max_single_staged_bytes
            .saturating_add(inline_wire_bytes)
            .saturating_add(accumulated_extracted_bytes)
            .saturating_add(20 * 1024 * 1024)
            .clamp(24 * 1024 * 1024, 68 * 1024 * 1024);
        p.try_upgrade_to(want)?;
    }
    Ok(())
}

struct PendingInlineStageChunk {
    chunk_idx: usize,
    line_start: usize,
    line_end: usize,
    start_off: u64,
    start_seq: u32,
}

enum StagedSealedState {
    None,
    /// Staged-only stream starting at `s.offset < sealed_len`.
    StagedOnly { sealed_len: u64, cur_len: u64 },
    /// Mixed inline+staged stream where `inline_end_off < sealed_len`.
    MixedAfterInline {
        sealed_len: u64,
        cur_len: u64,
        expected_seq: u32,
    },
}

struct Phase1StreamState {
    prepared: PreparedStream,
    raw_inline_lines: Vec<String>,
    pending_inline_stage_chunks: Vec<PendingInlineStageChunk>,
    staged_ref: Option<StagedLineRef>,
    staged_off: u64,
    staged_seq: u32,
    staged_sealed: StagedSealedState,
    deleted: bool,
    existing_sealed_len: u64,
}

/// Stage 2 (`execute_ingest`, pure `Objects` + CPU, zero `Meta`, consuming `batch` by value):
/// defaults to [`IngestCaller::PhysicalNode`]. See [`execute_ingest_for_caller`] for Cloud callers.
#[allow(clippy::too_many_arguments)]
pub async fn execute_ingest<O, I>(
    cfg: &EngineConfig,
    uid: &str,
    plan: &IngestPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    batch: Batch,
    on_intents: &I,
    permit: Option<&mut MemPermit>,
) -> CoreResult<PrepareOutcome>
where
    O: Objects,
    I: IntentSink,
{
    execute_ingest_for_caller(
        cfg,
        uid,
        &IngestCaller::PhysicalNode,
        plan,
        objs,
        codec,
        clock,
        id_gen,
        batch,
        on_intents,
        permit,
    )
    .await
}

/// Stage 2 (`execute_ingest_for_caller`, pure `Objects` + CPU, zero `Meta`, consuming `batch` by value):
/// enforces bidirectional caller ownership (`RFC-010` §4.1.2) BEFORE gap/kind/overlap checks,
/// returning [`PrepareOutcome::Conflict`] for physical-node ownership conflicts and
/// [`CoreError::Forbidden`] for unauthorized Cloud caller targets.
#[allow(clippy::too_many_arguments)]
pub async fn execute_ingest_for_caller<O, I>(
    cfg: &EngineConfig,
    uid: &str,
    caller: &IngestCaller,
    plan: &IngestPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    batch: Batch,
    on_intents: &I,
    mut permit: Option<&mut MemPermit>,
) -> CoreResult<PrepareOutcome>
where
    O: Objects,
    I: IntentSink,
{
    let parsed_kinds = validate_batch_syntax(cfg, uid, &batch)?;
    let empty_snap = IngestStreamPlan::default();

    // Compute total non-deleted inline wire bytes and max staged size for batch staging + permit sizing.
    let mut total_inline_wire_bytes = 0usize;
    let mut max_single_staged_bytes = 0usize;
    for s in &batch.streams {
        if plan.deleted_keys.contains(&s.key) {
            continue;
        }
        for l in &s.lines {
            total_inline_wire_bytes = total_inline_wire_bytes.saturating_add(l.len() + 1);
        }
        for st in &s.staged_lines {
            max_single_staged_bytes = max_single_staged_bytes.max(st.raw_bytes);
        }
    }
    let batch_force_stage = total_inline_wire_bytes > cfg.max_batch_inline_bytes;
    upgrade_ingest_permit(
        &mut permit,
        max_single_staged_bytes,
        total_inline_wire_bytes,
        0,
    )?;

    let now_ms = clock.now_ms();
    let expires_at = now_ms + cfg.intent_ttl_ms;
    let mut verified_overlaps: Vec<VerifiedSealedOverlap> = Vec::new();
    let mut staged_intent_keys: Vec<String> = Vec::new();
    let mut total_overflows = 0u64;
    let mut commit_rpc_bytes: usize = COMMIT_BATCH_ENVELOPE_MARGIN_BYTES;
    let mut accumulated_extracted_bytes: usize = 0;

    let mut phase1_states: Vec<Phase1StreamState> = Vec::with_capacity(batch.streams.len());

    // =========================================================================
    // Phase 1: Validate heads/overlaps & extract ALL inline streams before any R2 upload.
    // =========================================================================
    for (s, (stream_kind, name)) in batch.streams.into_iter().zip(parsed_kinds) {
        if let IngestCaller::CloudConv(cloud) = caller {
            let expected_key = gc::session_stream_key(&cloud.session_id);
            if s.kind != "session" || s.key != expected_key {
                return Err(CoreError::Forbidden(format!(
                    "cloud caller for {} cannot write stream {} (kind {})",
                    cloud.conversation_id, s.key, s.kind
                )));
            }
        }

        if plan.deleted_keys.contains(&s.key) {
            let wire_total = s.total_wire_bytes();
            let mut raw_wire_lens: Vec<u64> = s.lines.iter().map(|l| l.len() as u64 + 1).collect();
            raw_wire_lens.extend(s.staged_lines.iter().map(|st| st.raw_bytes as u64));
            let ps = PreparedStream {
                key: s.key,
                stream_kind,
                kind_str: s.kind,
                name,
                offset: s.offset,
                end_off: s.offset.saturating_add(wire_total),
                meta_json: s.meta.as_ref().map(Value::to_string),
                goal_md: None,
                plan_md: None,
                lines: Vec::new(),
                raw_wire_lens,
                chunks: Vec::new(),
            };
            let ps_len = json_serialized_len(&ps).saturating_add(1);
            commit_rpc_bytes = commit_rpc_bytes.saturating_add(ps_len);
            phase1_states.push(Phase1StreamState {
                prepared: ps,
                raw_inline_lines: Vec::new(),
                pending_inline_stage_chunks: Vec::new(),
                staged_ref: None,
                staged_off: 0,
                staged_seq: 0,
                staged_sealed: StagedSealedState::None,
                deleted: true,
                existing_sealed_len: 0,
            });
            continue;
        }

        let snap = plan.streams.get(&s.key).unwrap_or(&empty_snap);

        // RFC-010 §4.1.2 symmetric prepare ownership guard (BEFORE gap/kind/overlap checks!).
        match caller {
            IngestCaller::PhysicalNode => {
                let is_cloud_stream = snap.cloud_owned
                    || snap
                        .stream
                        .as_ref()
                        .is_some_and(|st| st.device == CLOUD_NODE_ID);
                if is_cloud_stream {
                    let cur_len = snap
                        .stream
                        .as_ref()
                        .map(|st| u64::try_from(st.length).unwrap_or(0))
                        .unwrap_or(0);
                    return Ok(PrepareOutcome::Conflict {
                        key: s.key,
                        length: cur_len,
                    });
                }
            }
            IngestCaller::CloudConv(_) => {
                if let Some(existing) = &snap.stream
                    && !existing.device.is_empty()
                    && existing.device != CLOUD_NODE_ID
                {
                    return Err(CoreError::Forbidden(format!(
                        "cloud caller cannot write physical-node stream {}",
                        s.key
                    )));
                }
            }
        }

        let has_lines = s.has_any_lines();
        let inline_wire_total: u64 = s.lines.iter().map(|l| l.len() as u64 + 1).sum();
        let inline_end_off = s
            .offset
            .checked_add(inline_wire_total)
            .ok_or_else(|| CoreError::PayloadTooLarge("stream offset overflow".to_owned()))?;
        let staged_ref = s.staged_lines.into_iter().next();

        let mut existing_sealed_len = 0u64;
        let mut staged_sealed = StagedSealedState::None;
        let base_seq: u32 = match &snap.stream {
            None => {
                if s.offset > 0 {
                    return Ok(PrepareOutcome::Gap {
                        key: s.key,
                        length: 0,
                    });
                }
                0
            }
            Some(existing) => {
                if existing.kind != s.kind {
                    return Err(CoreError::BadRequest(format!(
                        "stream {} is a {} stream",
                        s.key, existing.kind
                    )));
                }
                let cur_len = u64::try_from(existing.length).unwrap_or(0);
                if s.offset > cur_len {
                    return Ok(PrepareOutcome::Gap {
                        key: s.key,
                        length: cur_len,
                    });
                }
                let sealed_len = u64::try_from(existing.sealed_len).unwrap_or(0);
                existing_sealed_len = sealed_len;
                let line_count_u32 = u32::try_from(existing.line_count).unwrap_or(0);

                if s.offset < sealed_len && has_lines {
                    if !s.lines.is_empty() {
                        let slices: Vec<&[u8]> = s.lines.iter().map(String::as_bytes).collect();
                        let seg_refs: Vec<PjlSegmentRef> = snap
                            .covering_segments
                            .iter()
                            .map(PjlSegmentRef::try_from)
                            .collect::<CoreResult<Vec<_>>>()?;
                        match verify_segments_overlap(
                            objs,
                            &seg_refs,
                            s.offset,
                            sealed_len,
                            &slices,
                        )
                        .await?
                        {
                            OverlapVerify::Conflict { .. } => {
                                return Ok(PrepareOutcome::Conflict {
                                    key: s.key,
                                    length: cur_len,
                                });
                            }
                            OverlapVerify::Matched {
                                matched_lines,
                                next_off,
                                next_seq,
                            } => {
                                let matched_u32 = u32::try_from(matched_lines).unwrap_or(0);
                                let computed_base = next_seq.saturating_sub(matched_u32);
                                if staged_ref.is_some() && inline_end_off < sealed_len {
                                    // Mixed overlap: staged line also starts inside sealed range.
                                    if next_off != inline_end_off {
                                        return Ok(PrepareOutcome::Conflict {
                                            key: s.key,
                                            length: cur_len,
                                        });
                                    }
                                    staged_sealed = StagedSealedState::MixedAfterInline {
                                        sealed_len,
                                        cur_len,
                                        expected_seq: next_seq,
                                    };
                                } else {
                                    let vo = VerifiedSealedOverlap {
                                        stream_key: s.key.clone(),
                                        sealed_len,
                                        overlap_start: snap.queried_overlap_start,
                                        overlap_end: snap.queried_overlap_end,
                                        segment_objects: snap
                                            .covering_segments
                                            .iter()
                                            .map(|seg| seg.object.clone())
                                            .collect(),
                                    };
                                    commit_rpc_bytes = commit_rpc_bytes
                                        .saturating_add(json_serialized_len(&vo).saturating_add(1));
                                    verified_overlaps.push(vo);
                                }
                                computed_base
                            }
                        }
                    } else {
                        // Staged-only overlap (`s.lines.is_empty() && staged_ref.is_some()`):
                        // Defer footer-derived `base_seq` computation to Phase 2 (never passing
                        // empty `&[]` to `verify_segments_overlap`).
                        staged_sealed = StagedSealedState::StagedOnly {
                            sealed_len,
                            cur_len,
                        };
                        0
                    }
                } else if has_lines && s.offset < cur_len {
                    let Some(exact_seq) = existing.offset_exact_seq else {
                        return Ok(PrepareOutcome::Conflict {
                            key: s.key,
                            length: cur_len,
                        });
                    };
                    exact_seq
                } else {
                    line_count_u32
                }
            }
        };

        // Extract inline lines.
        let mut cur_off = s.offset;
        let mut stream_inline_wire_bytes = 0usize;
        let mut extracted_lines = Vec::with_capacity(s.lines.len());
        let mut raw_wire_lens = Vec::with_capacity(s.lines.len());
        let mut line_entries = Vec::with_capacity(s.lines.len());
        let mut encoded_facts = Vec::with_capacity(s.lines.len());

        for (i, raw_line) in s.lines.iter().enumerate() {
            let wire = raw_line.len() + 1;
            stream_inline_wire_bytes = stream_inline_wire_bytes.saturating_add(wire);
            raw_wire_lens.push(wire as u64);
            let tentative_seq = base_seq.saturating_add(u32::try_from(i).unwrap_or(0));
            let ext = extract_line(stream_kind, tentative_seq, cur_off, raw_line, cfg);
            total_overflows = total_overflows.saturating_add(ext.tool_call_part_overflows);
            let entry = LineIndexEntry::from_line(raw_line.as_bytes())?;
            line_entries.push(entry);
            let single_fact_bytes = encode_tail_facts(std::slice::from_ref(&ext.facts))?;
            encoded_facts.push(single_fact_bytes);
            extracted_lines.push(ext);
            cur_off = cur_off
                .checked_add(wire as u64)
                .ok_or_else(|| CoreError::PayloadTooLarge("stream offset overflow".to_owned()))?;
        }

        let stream_force_stage =
            batch_force_stage || stream_inline_wire_bytes > cfg.max_stream_inline_bytes;

        let mut chunks = Vec::new();
        let mut pending_inline_stage_chunks = Vec::new();
        let mut reserved_intent_bytes = 0usize;

        if !s.lines.is_empty() {
            let tail_inputs: Vec<TailLineInput<'_>> = s
                .lines
                .iter()
                .zip(line_entries.iter())
                .zip(encoded_facts.iter())
                .map(|((raw, idx_entry), fact_b)| TailLineInput {
                    raw_line: raw.as_bytes(),
                    line_index_entry: idx_entry.to_le_bytes(),
                    fact_bytes: fact_b.as_slice(),
                })
                .collect();
            let planned =
                catalog::plan_tail_chunk_splits(s.offset, 0, &tail_inputs, stream_force_stage)?;

            let mut line_cursor = 0usize;
            for pc in planned {
                let end_cursor = line_cursor + pc.line_count;
                let chunk_entries = line_entries[line_cursor..end_cursor].to_vec();
                let needs_stage = stream_force_stage || pc.needs_staging;
                if needs_stage {
                    let chunk_idx = chunks.len();
                    let placeholder_key = tail_key(uid, "01ZZZZZZZZZZZZZZZZZZZZZZZZ");
                    reserved_intent_bytes =
                        reserved_intent_bytes.saturating_add(placeholder_key.len() + 4);
                    chunks.push(PreparedChunk {
                        start_off: pc.start_off,
                        end_off: pc.end_off,
                        inline_bytes: None,
                        staged_object: Some(placeholder_key),
                        staged_bytes: 0,
                        line_entries: chunk_entries,
                    });
                    pending_inline_stage_chunks.push(PendingInlineStageChunk {
                        chunk_idx,
                        line_start: line_cursor,
                        line_end: end_cursor,
                        start_off: pc.start_off,
                        start_seq: base_seq.saturating_add(u32::try_from(line_cursor).unwrap_or(0)),
                    });
                } else {
                    chunks.push(PreparedChunk {
                        start_off: pc.start_off,
                        end_off: pc.end_off,
                        inline_bytes: pc.inline_bytes,
                        staged_object: None,
                        staged_bytes: 0,
                        line_entries: chunk_entries,
                    });
                }
                line_cursor = end_cursor;
            }
        }

        let staged_seq = base_seq.saturating_add(u32::try_from(s.lines.len()).unwrap_or(0));
        let ps = PreparedStream {
            key: s.key,
            stream_kind,
            kind_str: s.kind,
            name,
            offset: s.offset,
            end_off: cur_off,
            meta_json: s.meta.as_ref().map(Value::to_string),
            goal_md: s.goal_md,
            plan_md: s.plan_md,
            lines: extracted_lines,
            raw_wire_lens,
            chunks,
        };
        let ps_json_len = json_serialized_len(&ps)
            .saturating_add(reserved_intent_bytes)
            .saturating_add(1);
        commit_rpc_bytes = commit_rpc_bytes.saturating_add(ps_json_len);
        accumulated_extracted_bytes = accumulated_extracted_bytes.saturating_add(ps_json_len);

        // Enforce `<= MAX_COMMIT_BATCH_RPC_BYTES` (`3 MiB`) BEFORE uploading any inline objects!
        if commit_rpc_bytes > MAX_COMMIT_BATCH_RPC_BYTES {
            return Err(CoreError::PayloadTooLarge(format!(
                "batch_commit_too_large: commit-batch payload {commit_rpc_bytes} exceeds {MAX_COMMIT_BATCH_RPC_BYTES} limit"
            )));
        }

        phase1_states.push(Phase1StreamState {
            prepared: ps,
            raw_inline_lines: s.lines,
            pending_inline_stage_chunks,
            staged_ref,
            staged_off: cur_off,
            staged_seq,
            staged_sealed,
            deleted: false,
            existing_sealed_len,
        });
    }

    upgrade_ingest_permit(
        &mut permit,
        max_single_staged_bytes,
        total_inline_wire_bytes,
        accumulated_extracted_bytes,
    )?;

    // Upload any Phase-1 inline `tail/` objects (registering intents BEFORE upload via `IntentSink`)
    // and immediately drop every stream's `raw_inline_lines` (freeing up to 8 MiB before Phase 2!).
    let upload_sink = IntentUploadSink::new(on_intents, expires_at);
    for st in &mut phase1_states {
        for pc in st.pending_inline_stage_chunks.drain(..) {
            let ulid = id_gen.next_ulid(now_ms);
            let key = tail_key(uid, &ulid);
            on_intents
                .register_intents(&[ObjectIntentRow {
                    key: key.clone(),
                    upload_id: None,
                    expires_at,
                }])
                .await?;
            let mut writer = StreamingPjlWriter::new(
                BufferedObjectWriter::with_global_pool(key.clone()),
                pc.start_off,
                pc.start_seq,
            );
            let upload_res: CoreResult<u64> = async {
                for line in &st.raw_inline_lines[pc.line_start..pc.line_end] {
                    writer
                        .push_line(objs, codec, line.as_bytes(), &upload_sink)
                        .await?;
                }
                let (written, _end_off, _cnt) = writer.finish(objs, codec, &upload_sink).await?;
                Ok(written)
            }
            .await;
            let written = match upload_res {
                Ok(w) => w,
                Err(e) => {
                    return Err(e);
                }
            };
            staged_intent_keys.push(key.clone());
            let chunk = &mut st.prepared.chunks[pc.chunk_idx];
            chunk.staged_object = Some(key);
            chunk.staged_bytes = written;
        }
        // Drop inline raw strings immediately before Phase 2.
        st.raw_inline_lines = Vec::new();
    }

    // =========================================================================
    // Phase 2: Stream single allowed staged line (0-B head check -> exact Vec ->
    // verify SHA-256/canonical `\n`/UTF-8 -> sealed overlap -> extract -> budget
    // check BEFORE `tail/` upload -> stream `&raw` into `StreamingPjlWriter` -> drop).
    // =========================================================================
    for st in &mut phase1_states {
        if st.deleted {
            continue;
        }
        let Some(staged) = st.staged_ref.take() else {
            continue;
        };

        let actual_size = match objs.head_size(&staged.staged_key).await {
            Ok(sz) => sz,
            Err(ObjectsError::NotFound(_)) => {
                return Err(CoreError::NotFound(format!(
                    "staged_line_not_found: {}",
                    staged.staged_key
                )));
            }
            Err(e) => return Err(CoreError::from(e)),
        };
        if actual_size == 0 || actual_size > PJL_MAX_LINE_BYTES as u64 {
            return Err(CoreError::PayloadTooLarge(format!(
                "staged line {} size {actual_size} exceeds {PJL_MAX_LINE_BYTES} limit",
                staged.staged_key
            )));
        }
        if actual_size != staged.raw_bytes as u64 {
            return Err(CoreError::Conflict(format!(
                "staged_line_mismatch: {} head_size {actual_size} != declared {}",
                staged.staged_key, staged.raw_bytes
            )));
        }

        upgrade_ingest_permit(
            &mut permit,
            staged.raw_bytes,
            0, // Phase-1 inline lines already dropped!
            accumulated_extracted_bytes,
        )?;

        let mut raw = Vec::with_capacity(staged.raw_bytes);
        let mut hasher = Sha256::new();
        let mut stream_overflow = false;
        let stream_res = objs
            .get_range_stream(&staged.staged_key, 0, actual_size, &mut |chunk| {
                if raw.len().saturating_add(chunk.len()) > staged.raw_bytes {
                    stream_overflow = true;
                    anyhow::bail!("staged object grew beyond head_size");
                }
                hasher.update(chunk);
                raw.extend_from_slice(chunk);
                Ok(())
            })
            .await;
        match stream_res {
            Ok(()) => {}
            Err(ObjectsError::NotFound(_)) => {
                return Err(CoreError::NotFound(format!(
                    "staged_line_not_found: {}",
                    staged.staged_key
                )));
            }
            Err(e) if stream_overflow => {
                return Err(CoreError::Conflict(format!(
                    "staged_line_mismatch: {}: {e}",
                    staged.staged_key
                )));
            }
            Err(e) => return Err(CoreError::from(e)),
        }

        if raw.len() != staged.raw_bytes || hex::encode(hasher.finalize()) != staged.sha256 {
            return Err(CoreError::Conflict(format!(
                "staged_line_mismatch: {}",
                staged.staged_key
            )));
        }
        if !raw.ends_with(b"\n") || raw[..raw.len() - 1].contains(&b'\n') {
            return Err(CoreError::BadRequest(format!(
                "invalid_staged_line: key={} {} must end with a single LF and contain no embedded LF",
                st.prepared.key, staged.staged_key
            )));
        }
        let line_content_bytes = &raw[..raw.len() - 1];
        let line_str = std::str::from_utf8(line_content_bytes).map_err(|_| {
            CoreError::BadRequest(format!(
                "invalid_staged_utf8: key={} {}",
                st.prepared.key, staged.staged_key
            ))
        })?;

        let snap = plan.streams.get(&st.prepared.key).unwrap_or(&empty_snap);
        let staged_seq: u32 = match st.staged_sealed {
            StagedSealedState::None => st.staged_seq,
            StagedSealedState::StagedOnly {
                sealed_len,
                cur_len,
            } => {
                let seg_refs: Vec<PjlSegmentRef> = snap
                    .covering_segments
                    .iter()
                    .map(PjlSegmentRef::try_from)
                    .collect::<CoreResult<Vec<_>>>()?;
                match verify_segments_overlap(
                    objs,
                    &seg_refs,
                    st.staged_off,
                    sealed_len,
                    &[line_content_bytes],
                )
                .await?
                {
                    OverlapVerify::Conflict { .. } => {
                        return Ok(PrepareOutcome::Conflict {
                            key: st.prepared.key.clone(),
                            length: cur_len,
                        });
                    }
                    OverlapVerify::Matched {
                        matched_lines,
                        next_seq,
                        ..
                    } => {
                        if matched_lines != 1 {
                            return Ok(PrepareOutcome::Conflict {
                                key: st.prepared.key.clone(),
                                length: cur_len,
                            });
                        }
                        let vo = VerifiedSealedOverlap {
                            stream_key: st.prepared.key.clone(),
                            sealed_len,
                            overlap_start: snap.queried_overlap_start,
                            overlap_end: snap.queried_overlap_end,
                            segment_objects: snap
                                .covering_segments
                                .iter()
                                .map(|seg| seg.object.clone())
                                .collect(),
                        };
                        commit_rpc_bytes = commit_rpc_bytes
                            .saturating_add(json_serialized_len(&vo).saturating_add(1));
                        verified_overlaps.push(vo);
                        next_seq.saturating_sub(1)
                    }
                }
            }
            StagedSealedState::MixedAfterInline {
                sealed_len,
                cur_len,
                expected_seq,
            } => {
                let seg_refs: Vec<PjlSegmentRef> = snap
                    .covering_segments
                    .iter()
                    .map(PjlSegmentRef::try_from)
                    .collect::<CoreResult<Vec<_>>>()?;
                match verify_segments_overlap(
                    objs,
                    &seg_refs,
                    st.staged_off,
                    sealed_len,
                    &[line_content_bytes],
                )
                .await?
                {
                    OverlapVerify::Conflict { .. } => {
                        return Ok(PrepareOutcome::Conflict {
                            key: st.prepared.key.clone(),
                            length: cur_len,
                        });
                    }
                    OverlapVerify::Matched {
                        matched_lines,
                        next_seq,
                        ..
                    } => {
                        if matched_lines != 1 || next_seq != expected_seq.saturating_add(1) {
                            return Ok(PrepareOutcome::Conflict {
                                key: st.prepared.key.clone(),
                                length: cur_len,
                            });
                        }
                        let vo = VerifiedSealedOverlap {
                            stream_key: st.prepared.key.clone(),
                            sealed_len,
                            overlap_start: snap.queried_overlap_start,
                            overlap_end: snap.queried_overlap_end,
                            segment_objects: snap
                                .covering_segments
                                .iter()
                                .map(|seg| seg.object.clone())
                                .collect(),
                        };
                        commit_rpc_bytes = commit_rpc_bytes
                            .saturating_add(json_serialized_len(&vo).saturating_add(1));
                        verified_overlaps.push(vo);
                        expected_seq
                    }
                }
            }
        };

        let staged_end_off = st
            .staged_off
            .checked_add(raw.len() as u64)
            .ok_or_else(|| CoreError::PayloadTooLarge("stream offset overflow".to_owned()))?;
        let ext = extract_line(st.prepared.stream_kind, staged_seq, st.staged_off, line_str, cfg);
        total_overflows = total_overflows.saturating_add(ext.tool_call_part_overflows);
        let entry = LineIndexEntry::from_line(line_content_bytes)?;

        let fully_sealed_covered = staged_end_off <= st.existing_sealed_len;
        let placeholder_key = (!fully_sealed_covered)
            .then(|| tail_key(uid, "01ZZZZZZZZZZZZZZZZZZZZZZZZ"));
        let placeholder_chunk = PreparedChunk {
            start_off: st.staged_off,
            end_off: staged_end_off,
            inline_bytes: None,
            staged_object: placeholder_key.clone(),
            staged_bytes: 0,
            line_entries: vec![entry],
        };
        let staged_extracted_bytes = json_serialized_len(&ext)
            .saturating_add(json_serialized_len(&placeholder_chunk))
            .saturating_add(placeholder_key.as_ref().map_or(0, |k| k.len() + 4))
            .saturating_add(32);

        // Enforce `<= MAX_COMMIT_BATCH_RPC_BYTES` (`3 MiB`) BEFORE registering/uploading `tail/`!
        if commit_rpc_bytes.saturating_add(staged_extracted_bytes) > MAX_COMMIT_BATCH_RPC_BYTES {
            drop(raw);
            return Err(CoreError::PayloadTooLarge(format!(
                "batch_commit_too_large: commit-batch payload {} exceeds {MAX_COMMIT_BATCH_RPC_BYTES} limit",
                commit_rpc_bytes.saturating_add(staged_extracted_bytes)
            )));
        }
        commit_rpc_bytes = commit_rpc_bytes.saturating_add(staged_extracted_bytes);
        accumulated_extracted_bytes =
            accumulated_extracted_bytes.saturating_add(staged_extracted_bytes);

        let chunk = if fully_sealed_covered {
            PreparedChunk {
                start_off: st.staged_off,
                end_off: staged_end_off,
                inline_bytes: None,
                staged_object: None,
                staged_bytes: 0,
                line_entries: vec![entry],
            }
        } else {
            let ulid = id_gen.next_ulid(now_ms);
            let key = tail_key(uid, &ulid);
            on_intents
                .register_intents(&[ObjectIntentRow {
                    key: key.clone(),
                    upload_id: None,
                    expires_at,
                }])
                .await?;
            let mut writer = StreamingPjlWriter::new(
                BufferedObjectWriter::with_global_pool(key.clone()),
                st.staged_off,
                staged_seq,
            );
            writer
                .push_line(objs, codec, line_content_bytes, &upload_sink)
                .await?;
            let (written, _end_off, _cnt) = writer.finish(objs, codec, &upload_sink).await?;
            staged_intent_keys.push(key.clone());
            PreparedChunk {
                start_off: st.staged_off,
                end_off: staged_end_off,
                inline_bytes: None,
                staged_object: Some(key),
                staged_bytes: written,
                line_entries: vec![entry],
            }
        };

        let wire_len_u64 = raw.len() as u64;
        drop(raw);

        st.prepared.lines.push(ext);
        st.prepared.raw_wire_lens.push(wire_len_u64);
        st.prepared.chunks.push(chunk);
        st.prepared.end_off = staged_end_off;
    }

    let prepared_streams: Vec<PreparedStream> =
        phase1_states.into_iter().map(|s| s.prepared).collect();

    Ok(PrepareOutcome::Prepared(PreparedBatch {
        streams: prepared_streams,
        verified_overlaps,
        staged_intent_keys,
        tool_call_part_overflows: total_overflows,
    }))
}

/// Phase 1 (`prepare_batch`): native convenience wrapper combining [`plan_ingest`] +
/// [`execute_ingest`] + `object_intents` registration outside `Meta::tx`.
#[allow(clippy::too_many_arguments)]
pub async fn prepare_batch(
    cfg: &EngineConfig,
    uid: &str,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    batch: Batch,
) -> CoreResult<PrepareOutcome> {
    prepare_batch_with_permit(cfg, uid, meta, objs, codec, clock, id_gen, batch, None).await
}

/// Native convenience wrapper forwarding an active [`MemPermit`] into [`execute_ingest`]
/// (`IngestCaller::PhysicalNode`).
#[allow(clippy::too_many_arguments)]
pub async fn prepare_batch_with_permit(
    cfg: &EngineConfig,
    uid: &str,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    batch: Batch,
    permit: Option<&mut MemPermit>,
) -> CoreResult<PrepareOutcome> {
    prepare_batch_for_caller(
        cfg,
        uid,
        &IngestCaller::PhysicalNode,
        meta,
        objs,
        codec,
        clock,
        id_gen,
        batch,
        permit,
    )
    .await
}

/// Native convenience wrapper forwarding both [`IngestCaller`] and [`MemPermit`] into
/// [`execute_ingest_for_caller`].
#[allow(clippy::too_many_arguments)]
pub async fn prepare_batch_for_caller(
    cfg: &EngineConfig,
    uid: &str,
    caller: &IngestCaller,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    batch: Batch,
    permit: Option<&mut MemPermit>,
) -> CoreResult<PrepareOutcome> {
    let _ = validate_batch_syntax(cfg, uid, &batch)?;
    let plan = meta
        .read(|r| Ok(plan_ingest(r, &batch)?))
        .map_err(|e| e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal))?;
    let intent_sink = MetaIntentSink(meta);
    execute_ingest_for_caller(
        cfg,
        uid,
        caller,
        &plan,
        objs,
        codec,
        clock,
        id_gen,
        batch,
        &intent_sink,
        permit,
    )
    .await
}

fn verify_tail_overlap(
    tx: &mut dyn MetaTx,
    stream_id: i64,
    sealed_len: u64,
    current_length: u64,
    stream: &PreparedStream,
) -> CoreResult<Result<usize, ()>> {
    // Find lines overlapping [stream.offset, current_length).
    // Returns Ok(new_start_idx) or Err(()) on Conflict.
    let mut cur_off = stream.offset;
    let mut new_start_idx = 0usize;
    let mut unsealed_overlaps: Vec<(u64, LineIndexEntry)> = Vec::new();
    let flat_entries: Vec<LineIndexEntry> = stream
        .chunks
        .iter()
        .flat_map(|c| c.line_entries.iter().copied())
        .collect();

    for (idx, (&wire_len, _ext)) in stream
        .raw_wire_lens
        .iter()
        .zip(stream.lines.iter())
        .enumerate()
    {
        let line_end = cur_off
            .checked_add(wire_len)
            .ok_or_else(|| CoreError::PayloadTooLarge("stream offset overflow".to_owned()))?;
        if line_end <= sealed_len {
            // Already verified via VerifiedSealedOverlap.
            new_start_idx = idx + 1;
            cur_off = line_end;
            continue;
        }
        if cur_off < sealed_len && line_end > sealed_len {
            // Straddles sealed_len boundary -> Conflict.
            return Ok(Err(()));
        }
        if line_end <= current_length {
            let line_len = u32::try_from(wire_len - 1)
                .map_err(|_| CoreError::PayloadTooLarge("line_len u32 overflow".to_owned()))?;
            let Some(&entry) = flat_entries.get(idx) else {
                return Ok(Err(()));
            };
            if entry.line_len != line_len {
                return Ok(Err(()));
            }
            unsealed_overlaps.push((cur_off, entry));
            new_start_idx = idx + 1;
            cur_off = line_end;
            continue;
        }
        if cur_off < current_length && line_end > current_length {
            // Straddles current_length boundary -> Conflict.
            return Ok(Err(()));
        }
        break;
    }

    if unsealed_overlaps.is_empty() {
        return Ok(Ok(new_start_idx));
    }

    // Paginated O(1 chunk)-RAM tail overlap check (`LIMIT 8`, zero `BTreeMap`, `4A.2` #4).
    let min_unsealed_off = unsealed_overlaps.first().unwrap().0;
    let last_unsealed_start = unsealed_overlaps.last().unwrap().0;
    let range_end = last_unsealed_start.saturating_add(1);
    let mut after_chunk_seq = -1i64;
    let mut ov_idx = 0usize;

    while ov_idx < unsealed_overlaps.len() {
        let page = catalog::list_tail_chunks_index_page(
            tx,
            stream_id,
            after_chunk_seq,
            i64::try_from(min_unsealed_off)?,
            i64::try_from(range_end)?,
            VERIFY_TAIL_OVERLAP_PAGE_LIMIT,
        )?;
        if page.is_empty() {
            break;
        }
        for tc in &page {
            after_chunk_seq = tc.chunk_seq;
            let mut off = u64::try_from(tc.start_off).unwrap_or(0);
            for existing_entry in decode_line_index(&tc.line_index)? {
                if ov_idx < unsealed_overlaps.len() && unsealed_overlaps[ov_idx].0 < off {
                    return Ok(Err(()));
                }
                if ov_idx < unsealed_overlaps.len() && unsealed_overlaps[ov_idx].0 == off {
                    if unsealed_overlaps[ov_idx].1 != existing_entry {
                        return Ok(Err(()));
                    }
                    ov_idx += 1;
                }
                off = off.saturating_add(u64::from(existing_entry.line_len) + 1);
            }
            if ov_idx >= unsealed_overlaps.len() {
                break;
            }
        }
        if page.len() < VERIFY_TAIL_OVERLAP_PAGE_LIMIT {
            break;
        }
    }

    if ov_idx < unsealed_overlaps.len() {
        return Ok(Err(()));
    }

    Ok(Ok(new_start_idx))
}

/// Phase 2 (`commit_batch`): strictly synchronous inside an open `Meta::tx`, defaulting to
/// [`IngestCaller::PhysicalNode`]. See [`commit_batch_for_caller`] for Cloud callers.
#[allow(clippy::too_many_arguments)]
pub fn commit_batch(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    device: &str,
    now_ms: i64,
    prices: &PriceTable,
    codec: &dyn ZstdCodec,
    prepared: &PreparedBatch,
) -> CoreResult<CommitOutcome> {
    commit_batch_for_caller(
        tx,
        cfg,
        uid,
        device,
        &IngestCaller::PhysicalNode,
        now_ms,
        prices,
        codec,
        prepared,
    )
}

/// Phase 2 (`commit_batch_for_caller`): strictly synchronous inside an open `Meta::tx`, enforcing
/// bidirectional stream ownership (`RFC-010` §4.1.2).
///
/// **IMPORTANT:** If `commit_batch_for_caller` returns any non-[`CommitOutcome::Committed`] outcome
/// (`Conflict`, `Gap`, `Reprepare`, `ConversationDeleted`) or `Err`, the caller MUST roll back the
/// entire `Meta::tx` (see [`commit_batch_tx_for_caller`]) so zero partial writes persist.
#[allow(clippy::too_many_arguments)]
pub fn commit_batch_for_caller(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    device: &str,
    caller: &IngestCaller,
    now_ms: i64,
    prices: &PriceTable,
    codec: &dyn ZstdCodec,
    prepared: &PreparedBatch,
) -> CoreResult<CommitOutcome> {
    // 0. Bidirectional caller ownership pre-check BEFORE `dead.contains`, overlap verification,
    //    or `object_intents` consumption (`RFC-010` §4.1.2).
    let effective_device: &str = match caller {
        IngestCaller::PhysicalNode => {
            if device == CLOUD_NODE_ID {
                return Err(CoreError::Forbidden(
                    "physical node caller cannot use reserved __cloud__ device id".to_owned(),
                ));
            }
            device
        }
        IngestCaller::CloudConv(cloud) => {
            if let Some(del) = catalog::get_deleted_cloud_conversation(tx, &cloud.conversation_id)?
            {
                return Ok(CommitOutcome::ConversationDeleted {
                    conversation_id: del.conversation_id,
                    init_nonce: del.init_nonce,
                });
            }
            let Some(conv) = catalog::get_cloud_conversation(tx, &cloud.conversation_id)? else {
                return Err(CoreError::NotFound(format!(
                    "cloud conversation {} not found",
                    cloud.conversation_id
                )));
            };
            match conv.lifecycle_state {
                CloudLifecycleState::Deleting => {
                    return Ok(CommitOutcome::ConversationDeleted {
                        conversation_id: conv.id,
                        init_nonce: conv.init_nonce,
                    });
                }
                CloudLifecycleState::Sealed => {
                    return Err(CoreError::ConversationSealed(format!(
                        "cloud conversation {} is sealed",
                        conv.id
                    )));
                }
                CloudLifecycleState::Initializing | CloudLifecycleState::Active => {
                    if catalog::is_cloud_seal_pending(tx, &conv.id)? {
                        return Err(CoreError::ConversationSealPending(format!(
                            "cloud conversation {} has a pending seal",
                            conv.id
                        )));
                    }
                }
            }
            if conv.session_id != cloud.session_id || conv.archive_epoch != cloud.archive_epoch {
                return Err(CoreError::StaleArchiveEpoch(format!(
                    "cloud conversation {} expects session={} epoch={}, got session={} epoch={}",
                    conv.id, conv.session_id, conv.archive_epoch, cloud.session_id, cloud.archive_epoch
                )));
            }
            let expected_key = gc::session_stream_key(&cloud.session_id);
            for stream in &prepared.streams {
                if stream.kind_str != "session" || stream.key != expected_key {
                    return Err(CoreError::Forbidden(format!(
                        "cloud caller for {} cannot write stream {} (kind {})",
                        cloud.conversation_id, stream.key, stream.kind_str
                    )));
                }
            }
            CLOUD_NODE_ID
        }
    };

    // 1. Load tombstones (read-only) and verify ALL sealed-overlap preconditions BEFORE mutating
    // object_intents or any stream/catalog rows (guarantees 0 mutations on `Reprepare`).
    let all_tombstone_keys: Vec<String> =
        prepared.streams.iter().map(|s| s.key.clone()).collect();
    let dead = catalog::filter_deleted_streams(tx, &all_tombstone_keys)?;

    if !prepared.verified_overlaps.is_empty() {
        let vkeys: Vec<String> = prepared
            .verified_overlaps
            .iter()
            .map(|v| v.stream_key.clone())
            .collect();
        let dead_v = catalog::filter_deleted_streams(tx, &vkeys)?;
        for v in &prepared.verified_overlaps {
            if dead_v.contains(&v.stream_key) {
                continue;
            }
            let Some(sr) = catalog::get_stream_by_key(tx, &v.stream_key)? else {
                return Ok(CommitOutcome::Reprepare);
            };
            if u64::try_from(sr.sealed_len).unwrap_or(0) != v.sealed_len {
                return Ok(CommitOutcome::Reprepare);
            }
            let q_start = i64::try_from(v.overlap_start)?;
            let q_end = if v.overlap_end > v.overlap_start {
                i64::try_from(v.overlap_end)?
            } else {
                sr.sealed_len
            };
            let segs = catalog::list_segments_covering(
                tx,
                sr.id,
                q_start,
                q_end,
                Some(v.segment_objects.len().saturating_add(1)),
            )?;
            let seg_objs: Vec<String> = segs.into_iter().map(|s| s.object).collect();
            if seg_objs != v.segment_objects {
                return Ok(CommitOutcome::Reprepare);
            }
        }
    }

    for stream in &prepared.streams {
        if dead.contains(&stream.key) || stream.lines.is_empty() {
            continue;
        }
        if let Some(sr) = catalog::get_stream_by_key(tx, &stream.key)? {
            let sealed_len = u64::try_from(sr.sealed_len).unwrap_or(0);
            if stream.offset < sealed_len
                && !is_overlap_covered(
                    prepared,
                    &stream.key,
                    stream.offset,
                    stream.end_off,
                    sealed_len,
                )
            {
                return Ok(CommitOutcome::Reprepare);
            }
        }
    }

    // 2. Verify & consume all staged object_intents atomically (0 mutations if false).
    if !catalog::consume_unexpired_intents(tx, &prepared.staged_intent_keys, now_ms)? {
        return Ok(CommitOutcome::Reprepare);
    }

    let mut response = BatchResponse::default();
    let mut retired_unused: Vec<String> = Vec::new();
    let mut live_session_ids: Vec<String> = Vec::new();

    // 4. Process all streams in wire order.
    for stream in &prepared.streams {
        if dead.contains(&stream.key) {
            retire_chunk_objects(&stream.chunks, &mut retired_unused);
            match caller {
                IngestCaller::PhysicalNode => {
                    response
                        .streams
                        .entry(stream.key.clone())
                        .and_modify(|sl| sl.length = sl.length.max(stream.end_off))
                        .or_insert(StreamLength {
                            length: stream.end_off,
                        });
                }
                IngestCaller::CloudConv(_) => {
                    if !response.deleted_streams.contains(&stream.key) {
                        response.deleted_streams.push(stream.key.clone());
                    }
                }
            }
            continue;
        }

        let existing = catalog::get_stream_by_key(tx, &stream.key)?;
        let (sr, mut fold, meta_changed) = match existing {
            Some(row) => {
                // RFC-010 §4.1.2 authoritative ownership guard BEFORE kind/gap/overlap checks.
                match caller {
                    IngestCaller::PhysicalNode => {
                        let cloud_owned = row.device == CLOUD_NODE_ID
                            || (stream.stream_kind == PdxStreamKind::Session
                                && catalog::is_cloud_owned_session(tx, &stream.name)?);
                        if cloud_owned {
                            return Ok(CommitOutcome::Conflict {
                                key: stream.key.clone(),
                                length: u64::try_from(row.length).unwrap_or(0),
                            });
                        }
                    }
                    IngestCaller::CloudConv(_) => {
                        if row.device != CLOUD_NODE_ID {
                            return Err(CoreError::Forbidden(format!(
                                "cloud caller cannot write physical-node stream {}",
                                stream.key
                            )));
                        }
                    }
                }
                if row.kind != stream.kind_str {
                    return Err(CoreError::BadRequest(format!(
                        "stream {} is a {} stream",
                        stream.key, row.kind
                    )));
                }
                let meta_changed = stream.meta_json.is_some() && stream.meta_json != row.meta;
                let fold = match &row.fold {
                    Some(bytes) => FoldState::decode(bytes)?,
                    None => new_fold_state(stream.stream_kind, stream.name.clone(), row.device.clone()),
                };
                (row, fold, meta_changed)
            }
            None => {
                if matches!(caller, IngestCaller::PhysicalNode)
                    && stream.stream_kind == PdxStreamKind::Session
                    && catalog::is_cloud_owned_session(tx, &stream.name)?
                {
                    return Ok(CommitOutcome::Conflict {
                        key: stream.key.clone(),
                        length: 0,
                    });
                }
                if stream.offset > 0 {
                    return Ok(CommitOutcome::Gap {
                        key: stream.key.clone(),
                        length: 0,
                    });
                }
                let row = catalog::insert_stream(
                    tx,
                    &stream.key,
                    &stream.kind_str,
                    effective_device,
                    stream.meta_json.as_deref(),
                )?;
                let mut fold = new_fold_state(
                    stream.stream_kind,
                    stream.name.clone(),
                    effective_device.to_owned(),
                );
                // Create initial catalog row (`sessions` or `herder_runs`)
                match &mut fold {
                    FoldState::Session(sf) => {
                        fold_session_lines_with_prices(
                            tx,
                            codec,
                            row.id,
                            stream.meta_json.as_deref(),
                            sf,
                            &[],
                            now_ms,
                            Some(prices),
                        )?;
                    }
                    FoldState::Herder(hf) => {
                        fold_herder_lines(tx, row.id, stream.meta_json.as_deref(), hf, &[])?;
                    }
                }
                (row, fold, false)
            }
        };

        let cur_len = u64::try_from(sr.length).unwrap_or(0);
        let sealed_len = u64::try_from(sr.sealed_len).unwrap_or(0);
        if stream.offset > cur_len {
            return Ok(CommitOutcome::Gap {
                key: stream.key.clone(),
                length: cur_len,
            });
        }
        if stream.offset < sealed_len
            && !stream.lines.is_empty()
            && !is_overlap_covered(
                prepared,
                &stream.key,
                stream.offset,
                stream.end_off,
                sealed_len,
            )
        {
            return Ok(CommitOutcome::Reprepare);
        }

        let new_start_idx = match verify_tail_overlap(tx, sr.id, sealed_len, cur_len, stream)? {
            Ok(idx) => idx,
            Err(()) => {
                return Ok(CommitOutcome::Conflict {
                    key: stream.key.clone(),
                    length: cur_len,
                });
            }
        };

        let effective_meta = stream.meta_json.as_deref().or(sr.meta.as_deref());
        let new_count = stream.lines.len().saturating_sub(new_start_idx);

        if new_count > 0 {
            let mut next_seq = u32::try_from(sr.line_count)
                .map_err(|_| CoreError::Internal(anyhow!("line_count exceeds u32")))?;
            let mut stamped_lines: Vec<ExtractedLine> = Vec::with_capacity(new_count);
            for ext in &stream.lines[new_start_idx..] {
                let mut cloned = ext.clone();
                cloned.facts.seq = next_seq;
                next_seq = next_seq.saturating_add(1);
                stamped_lines.push(cloned);
            }
            let line_refs: Vec<&ExtractedLine> = stamped_lines.iter().collect();

            match &mut fold {
                FoldState::Session(sf) => {
                    let prev_price_gen: Option<i64> = tx.query_scalar(
                        "SELECT price_gen FROM sessions WHERE sid = ?1",
                        sql_params!(sr.id),
                    )?;
                    let current_price_gen = i64::try_from(
                        catalog::get_u64_setting(tx, catalog::SETTING_PRICE_GEN)?.unwrap_or(0),
                    )
                    .unwrap_or(0);
                    fold_session_lines_with_prices(
                        tx,
                        codec,
                        sr.id,
                        effective_meta,
                        sf,
                        &line_refs,
                        now_ms,
                        Some(prices),
                    )?;
                    if prev_price_gen.is_some_and(|old| old != current_price_gen) {
                        let sid_u32 = u32::try_from(sr.id).map_err(|_| {
                            CoreError::Internal(anyhow!("sid {} exceeds u32", sr.id))
                        })?;
                        reprice::reprice_session(tx, codec, prices, sid_u32)?;
                    }
                }
                FoldState::Herder(hf) => {
                    fold_herder_lines(tx, sr.id, effective_meta, hf, &line_refs)?;
                }
            }

            // Insert tail_chunks for [cur_len, stream.end_off).
            let start_chunk_seq = catalog::max_tail_chunk_seq(tx, sr.id)?
                .map(|m| m + 1)
                .unwrap_or(0);
            let mut next_chunk_seq = start_chunk_seq;

            // Map each new line offset directly to its stamped `TailLineFacts` (zero duplicate
            // `PreparedChunk.line_facts`!).
            let mut stamped_by_off: BTreeMap<u64, &TailLineFacts> = BTreeMap::new();
            for ext in &stamped_lines {
                stamped_by_off.insert(ext.facts.offset, &ext.facts);
            }

            for chunk in &stream.chunks {
                if chunk.end_off <= cur_len {
                    if let Some(k) = &chunk.staged_object {
                        retired_unused.push(k.clone());
                    }
                    continue;
                }
                // Find slice of lines within this chunk with offset >= cur_len.
                let chunk_start_off = chunk.start_off.max(cur_len);
                let mut slice_start: Option<usize> = None;
                let mut cur_line_off = chunk.start_off;
                for (li, entry) in chunk.line_entries.iter().enumerate() {
                    if cur_line_off == chunk_start_off {
                        slice_start = Some(li);
                        break;
                    }
                    if cur_line_off > chunk_start_off {
                        return Err(CoreError::Internal(anyhow!(
                            "chunk slice boundary {chunk_start_off} lands mid-line in {}",
                            stream.key
                        )));
                    }
                    cur_line_off = cur_line_off
                        .checked_add(u64::from(entry.line_len) + 1)
                        .ok_or_else(|| {
                            CoreError::PayloadTooLarge("chunk offset overflow".to_owned())
                        })?;
                }
                let Some(slice_start) = slice_start else {
                    return Err(CoreError::Internal(anyhow!(
                        "chunk [{}, {}) missing line at slice boundary {chunk_start_off} in {}",
                        chunk.start_off,
                        chunk.end_off,
                        stream.key
                    )));
                };
                let sliced_entries = &chunk.line_entries[slice_start..];
                let mut sliced_facts: Vec<TailLineFacts> = Vec::with_capacity(sliced_entries.len());
                let mut fact_off = chunk_start_off;
                for entry in sliced_entries {
                    let Some(f) = stamped_by_off.get(&fact_off) else {
                        return Err(CoreError::Internal(anyhow!(
                            "missing stamped line facts at offset {fact_off} in {}",
                            stream.key
                        )));
                    };
                    sliced_facts.push((*f).clone());
                    fact_off = fact_off
                        .checked_add(u64::from(entry.line_len) + 1)
                        .ok_or_else(|| {
                            CoreError::PayloadTooLarge("chunk offset overflow".to_owned())
                        })?;
                }
                let inline_sliced = match &chunk.inline_bytes {
                    Some(bytes) => {
                        let skip = usize::try_from(chunk_start_off - chunk.start_off)
                            .map_err(|_| {
                                CoreError::PayloadTooLarge("inline slice skip overflow".to_owned())
                            })?;
                        if skip > bytes.len() {
                            return Err(CoreError::Internal(anyhow!(
                                "inline chunk skip {skip} exceeds bytes len {}",
                                bytes.len()
                            )));
                        }
                        Some(bytes[skip..].to_vec())
                    }
                    None => None,
                };
                let line_index_bytes = encode_line_index(sliced_entries)?;
                let facts_bytes = encode_tail_facts(&sliced_facts)?;

                catalog::insert_tail_chunk(
                    tx,
                    &TailChunkRow {
                        stream_id: sr.id,
                        chunk_seq: next_chunk_seq,
                        start_off: i64::try_from(chunk_start_off)?,
                        end_off: i64::try_from(chunk.end_off)?,
                        inline_bytes: inline_sliced,
                        staged_object: chunk.staged_object.clone(),
                        staged_bytes: chunk.staged_bytes,
                        line_index: line_index_bytes,
                        facts: facts_bytes,
                    },
                )?;
                next_chunk_seq += 1;
            }

            let fold_bytes = fold.encode_bounded()?;
            let new_length = cur_len.max(stream.end_off);
            let new_line_count = i64::from(next_seq);
            catalog::update_stream_ingest(
                tx,
                sr.id,
                i64::try_from(new_length)?,
                new_line_count,
                stream.meta_json.as_deref(),
                Some(&fold_bytes),
                i64::try_from(new_length)?,
            )?;

            response.streams.insert(
                stream.key.clone(),
                StreamLength { length: new_length },
            );
        } else {
            // Zero new lines appended.
            retire_chunk_objects(&stream.chunks, &mut retired_unused);
            if meta_changed {
                fold::refresh_stream_meta(tx, sr.id, effective_meta, &mut fold)?;
                let fold_bytes = fold.encode_bounded()?;
                catalog::update_stream_ingest(
                    tx,
                    sr.id,
                    sr.length,
                    sr.line_count,
                    stream.meta_json.as_deref(),
                    Some(&fold_bytes),
                    sr.fold_off,
                )?;
            }
            response.streams.insert(
                stream.key.clone(),
                StreamLength { length: cur_len },
            );
        }

        if stream.stream_kind == PdxStreamKind::HerderJournal
            && (stream.goal_md.is_some() || stream.plan_md.is_some())
        {
            catalog::upsert_herder_run_docs(
                tx,
                sr.id,
                &stream.name,
                effective_device,
                stream.goal_md.as_deref(),
                stream.plan_md.as_deref(),
            )?;
        }

        if stream.stream_kind == PdxStreamKind::Session {
            live_session_ids.push(stream.name.clone());
        }
    }

    // 5. Retire any unused staged keys.
    for k in retired_unused {
        catalog::insert_retired_object(tx, &k, None, false, now_ms + cfg.grace_delete_ms)?;
    }

    // 6. Delete orphaned sessions whose parent or Herder run was tombstoned.
    if !live_session_ids.is_empty() {
        let refs: Vec<&str> = live_session_ids.iter().map(String::as_str).collect();
        gc::delete_orphans_tx(tx, cfg, uid, &refs, now_ms)?;
    }

    // 7. Bump catalog_rev.
    catalog::bump_catalog_rev(tx)?;
    Ok(CommitOutcome::Committed(response))
}

#[derive(Debug)]
enum RollbackOutcome {
    Outcome(CommitOutcome),
    Error(CoreError),
}

impl std::fmt::Display for RollbackOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Outcome(outcome) => write!(f, "rollback outcome: {outcome:?}"),
            Self::Error(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for RollbackOutcome {}

/// Executes [`commit_batch`] inside `meta.tx` for [`IngestCaller::PhysicalNode`], guaranteeing
/// full transaction rollback on any non-`Committed` outcome or `CoreError`.
#[allow(clippy::too_many_arguments)]
pub fn commit_batch_tx(
    meta: &impl Meta,
    cfg: &EngineConfig,
    uid: &str,
    device: &str,
    now_ms: i64,
    prices: &PriceTable,
    codec: &dyn ZstdCodec,
    prepared: &PreparedBatch,
) -> CoreResult<CommitOutcome> {
    commit_batch_tx_for_caller(
        meta,
        cfg,
        uid,
        device,
        &IngestCaller::PhysicalNode,
        now_ms,
        prices,
        codec,
        prepared,
    )
}

/// Executes [`commit_batch_for_caller`] inside `meta.tx`, guaranteeing full transaction rollback
/// whenever `Conflict`, `Gap`, `Reprepare`, `ConversationDeleted`, or any `CoreError` occurs so
/// zero partial rows persist across streams, `search_hot`, or `object_intents`.
#[allow(clippy::too_many_arguments)]
pub fn commit_batch_tx_for_caller(
    meta: &impl Meta,
    cfg: &EngineConfig,
    uid: &str,
    device: &str,
    caller: &IngestCaller,
    now_ms: i64,
    prices: &PriceTable,
    codec: &dyn ZstdCodec,
    prepared: &PreparedBatch,
) -> CoreResult<CommitOutcome> {
    let res = meta.tx(|tx| {
        match commit_batch_for_caller(tx, cfg, uid, device, caller, now_ms, prices, codec, prepared)
        {
            Ok(outcome @ CommitOutcome::Committed(_)) => Ok(outcome),
            Ok(rollback) => Err(anyhow::Error::new(RollbackOutcome::Outcome(rollback))),
            Err(e) => Err(anyhow::Error::new(RollbackOutcome::Error(e))),
        }
    });
    match res {
        Ok(outcome) => Ok(outcome),
        Err(err) => match err.downcast::<RollbackOutcome>() {
            Ok(RollbackOutcome::Outcome(outcome)) => Ok(outcome),
            Ok(RollbackOutcome::Error(e)) => Err(e),
            Err(other) => Err(CoreError::Internal(other)),
        },
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::catalog::init_schema;
    use crate::pricing::PriceTable;
    use crate::read_pin::{ReadScope, acquire_read_pin, read_pinned_lines};
    use crate::seal::{SealOutcome, seal_stream};
    use crate::traits::SqlVal;
    use crate::traits::test_support::{FixedClock, MemoryObjects, RealZstd, RusqliteMeta, SeqIdGen};

    fn hdr(id: &str) -> String {
        json!({"type": "session", "id": id, "cwd": "/tmp/proj", "version": 3}).to_string()
    }

    fn user_msg(id: &str, text: &str, ts: &str) -> String {
        json!({
            "type": "message",
            "id": id,
            "timestamp": ts,
            "message": {"role": "user", "content": [{"type": "text", "text": text}]}
        })
        .to_string()
    }

    #[tokio::test]
    async fn commit_batch_tx_rolls_back_all_writes_and_preserves_intents_on_core_error() {
        let cfg = EngineConfig {
            max_stream_inline_bytes: 64,
            max_document_inline_bytes: 16,
            ..Default::default()
        };

        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = MemoryObjects::default();
        let codec = RealZstd;
        let clock = FixedClock(10_000);
        let id_gen = SeqIdGen::new();
        let prices = PriceTable::default();

        let batch = Batch {
            client: None,
            streams: vec![
                StreamBatch {
                    key: "session:s-ok".into(),
                    kind: "session".into(),
                    offset: 0,
                    lines: vec![
                        hdr("s-ok"),
                        user_msg("u1", &"staged-payload-".repeat(8), "2025-01-01T00:00:01Z"),
                    ],
                    meta: Some(json!({"project": "proj"})),
                    ..Default::default()
                },
                StreamBatch {
                    key: "session:s-bad".into(),
                    kind: "session".into(),
                    offset: 0,
                    lines: vec![hdr("s-bad")],
                    ..Default::default()
                },
            ],
        };

        let PrepareOutcome::Prepared(prepared) =
            prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, batch)
                .await
                .unwrap()
        else {
            panic!("expected PrepareOutcome::Prepared");
        };
        assert!(
            !prepared.staged_intent_keys.is_empty(),
            "expected staged chunk intents"
        );
        assert!(
            prepared
                .staged_intent_keys
                .iter()
                .all(|k| k.starts_with("u/default/tail/") && k.ends_with(".pjl")),
            "expected tail/ keys in staged_intent_keys: {:?}",
            prepared.staged_intent_keys
        );

        meta.tx(|tx| {
            tx.execute(
                "INSERT INTO streams (key, kind, node_id) VALUES (?1, 'herder-journal', 'mac')",
                &[SqlVal::Text("session:s-bad".into())],
            )?;
            Ok(())
        })
        .unwrap();

        let rev_before = meta
            .read(|r| catalog::get_u64_setting(r, catalog::SETTING_CATALOG_REV))
            .unwrap();

        let err = commit_batch_tx(
            &meta,
            &cfg,
            "default",
            "mac",
            clock.now_ms(),
            &prices,
            &codec,
            &prepared,
        )
        .unwrap_err();
        assert!(
            matches!(err, CoreError::BadRequest(ref m) if m.contains("herder-journal")),
            "expected preserved BadRequest, got {err:?}"
        );

        meta.read(|r| {
            assert!(
                catalog::get_stream_by_key(r, "session:s-ok")?.is_none(),
                "stream 1 must be rolled back"
            );
            assert_eq!(r.query("SELECT * FROM sessions", &[])?.len(), 0);
            assert_eq!(r.query("SELECT * FROM tail_chunks", &[])?.len(), 0);
            assert_eq!(r.query("SELECT * FROM search_hot", &[])?.len(), 0);
            assert_eq!(r.query("SELECT * FROM retired_objects", &[])?.len(), 0);
            assert_eq!(
                catalog::get_u64_setting(r, catalog::SETTING_CATALOG_REV)?,
                rev_before
            );
            let intents: BTreeSet<String> = r
                .query("SELECT key FROM object_intents", &[])?
                .into_iter()
                .map(|row| Ok(row.get_str(0)?.to_owned()))
                .collect::<anyhow::Result<_>>()?;
            let expected: BTreeSet<String> = prepared.staged_intent_keys.iter().cloned().collect();
            assert_eq!(intents, expected, "all object_intents must stay intact on rollback");
            Ok(())
        })
        .unwrap();
    }

    #[tokio::test]
    async fn prepare_batch_rejects_duplicate_stream_keys_and_non_herder_docs() {
        let cfg = EngineConfig {
            max_stream_inline_bytes: 32,
            ..Default::default()
        };

        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = MemoryObjects::default();
        let codec = RealZstd;
        let clock = FixedClock(10_000);
        let id_gen = SeqIdGen::new();

        let dup_streams = Batch {
            client: None,
            streams: vec![
                StreamBatch {
                    key: "session:s-dup".into(),
                    kind: "session".into(),
                    offset: 0,
                    lines: vec![hdr("s-dup")],
                    ..Default::default()
                },
                StreamBatch {
                    key: "session:s-dup".into(),
                    kind: "session".into(),
                    offset: 0,
                    lines: vec![hdr("s-dup")],
                    ..Default::default()
                },
            ],
        };
        let err = prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, dup_streams)
            .await
            .unwrap_err();
        assert!(matches!(err, CoreError::BadRequest(ref m) if m.contains("duplicate stream key")));
        assert!(objs.map.lock().unwrap().is_empty());

        let bad_doc_kind = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: "session:s-doc".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![hdr("s-doc")],
                goal_md: Some("# goal".into()),
                ..Default::default()
            }],
        };
        let err = prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, bad_doc_kind)
            .await
            .unwrap_err();
        assert!(matches!(err, CoreError::BadRequest(ref m) if m.contains("herder-journal")));
        assert!(objs.map.lock().unwrap().is_empty());
        meta.read(|r| {
            assert_eq!(r.query("SELECT key FROM object_intents", &[])?.len(), 0);
            Ok(())
        })
        .unwrap();
    }

    #[tokio::test]
    async fn partial_overlap_tail_slicing_works_for_inline_and_staged_chunks() {
        let mut cfg = EngineConfig {
            max_stream_inline_bytes: 120,
            ..Default::default()
        };

        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = MemoryObjects::default();
        let codec = RealZstd;
        let clock = FixedClock(20_000);
        let id_gen = SeqIdGen::new();
        let prices = PriceTable::default();

        let l0 = hdr("s-ov");
        let l1 = user_msg("u1", &"A".repeat(80), "2025-01-01T00:00:01Z");
        let l2 = user_msg("u2", &"B".repeat(20), "2025-01-01T00:00:02Z");

        let b0 = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: "session:s-ov".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![l0.clone()],
                ..Default::default()
            }],
        };
        let PrepareOutcome::Prepared(p0) =
            prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, b0)
                .await
                .unwrap()
        else {
            panic!();
        };
        assert!(matches!(
            commit_batch_tx(&meta, &cfg, "default", "mac", clock.now_ms(), &prices, &codec, &p0)
                .unwrap(),
            CommitOutcome::Committed(_)
        ));

        let b1 = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: "session:s-ov".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![l0.clone(), l1.clone()],
                ..Default::default()
            }],
        };
        let PrepareOutcome::Prepared(p1) =
            prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, b1)
                .await
                .unwrap()
        else {
            panic!();
        };
        assert_eq!(p1.staged_intent_keys.len(), 1);
        assert!(matches!(
            commit_batch_tx(&meta, &cfg, "default", "mac", clock.now_ms(), &prices, &codec, &p1)
                .unwrap(),
            CommitOutcome::Committed(_)
        ));

        cfg.max_stream_inline_bytes = 64 * 1024;
        let l0_len = (l0.len() + 1) as u64;
        let b2 = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: "session:s-ov".into(),
                kind: "session".into(),
                offset: l0_len,
                lines: vec![l1.clone(), l2.clone()],
                ..Default::default()
            }],
        };
        let PrepareOutcome::Prepared(p2) =
            prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, b2)
                .await
                .unwrap()
        else {
            panic!();
        };
        assert!(p2.staged_intent_keys.is_empty());
        assert!(matches!(
            commit_batch_tx(&meta, &cfg, "default", "mac", clock.now_ms(), &prices, &codec, &p2)
                .unwrap(),
            CommitOutcome::Committed(_)
        ));

        let pin = meta
            .read(|r| Ok(acquire_read_pin(r, &cfg, "session:s-ov", ReadScope::Owner, clock.now_ms())?))
            .unwrap();
        let read_lines = read_pinned_lines(&pin, &meta, &objs, &codec, &clock, 0, pin.snapshot_end_off, None)
            .await
            .unwrap();
        assert_eq!(read_lines.len(), 3);
        assert_eq!(read_lines[0].seq, 0);
        assert_eq!(read_lines[0].bytes, l0.as_bytes());
        assert_eq!(read_lines[1].seq, 1);
        assert_eq!(read_lines[1].bytes, l1.as_bytes());
        assert_eq!(read_lines[2].seq, 2);
        assert_eq!(read_lines[2].bytes, l2.as_bytes());

        let sr = meta
            .read(|r| catalog::get_stream_by_key(r, "session:s-ov"))
            .unwrap()
            .unwrap();
        assert!(matches!(
            seal_stream(&cfg, "default", sr.id, &meta, &objs, &codec, &clock, &id_gen)
                .await
                .unwrap(),
            SealOutcome::Sealed { end_seq: 3, .. }
        ));
        let pin2 = meta
            .read(|r| Ok(acquire_read_pin(r, &cfg, "session:s-ov", ReadScope::Owner, clock.now_ms())?))
            .unwrap();
        let sealed_lines =
            read_pinned_lines(&pin2, &meta, &objs, &codec, &clock, 0, pin2.snapshot_end_off, None)
                .await
                .unwrap();
        assert_eq!(sealed_lines, read_lines);
    }
}
