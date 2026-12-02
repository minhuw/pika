//! Zero-Bulk-I/O `PikaDO` <-> `EdgeWorker` / `QueueWorker` RPC protocol (`RFC-007` Phase 2).
//!
//! Enforces strict separation of duties on Cloudflare Workers:
//! - `PikaDO` holds ONLY `DoMeta` + [`NoObjects`] (zero R2 access, `16 MiB` pool, `<= 1 MiB`
//!   control RPCs, `<= 4 MiB` `/__internal/commit-batch` under `max_concurrent_commits = 1`,
//!   `<= 384 KiB` per `/__internal/read-tail-chunk`, `LIMIT <= 500` on every SQLite query).
//! - `EdgeWorker` (`80 MiB` pool + `r2_fetch: Semaphore(6)`) runs streaming `PUT /stage-line`,
//!   `POST /ingest/v1/batch` R2 staging + overlap verification, and streaming R2 Range reads via
//!   `PjlFrameCursor` / `PixReader` / `PdcReader` (`entries`, `raw`, `image`, `updates`,
//!   `turns`, `trace`, `export`, `search`).
//! - `QueueWorker` (`80 MiB` pool + `r2_fetch: Semaphore(6)`) atomically increments durable
//!   `attempt_count` in `PikaDO` before starting `Seal`/`FlushHot`/`CompactSplits`/`SweepGc`,
//!   halving fan-in/slice budgets on attempt `2` and quarantining on attempt `3`.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use anyhow::anyhow;
use pika_core::catalog::{
    self, IndexSegmentRow, ObjectIntentRow, RetiredObjectRow, SegmentRow, StreamRow,
};
use pika_core::fold::{ExtractedLine, ExtractedToolCall, TailLineFacts};
use pika_core::gc::{self, GcStats};
use pika_core::ingest::{
    BatchResponse, CommitOutcome, PreparedBatch, PreparedChunk, PreparedDocument, PreparedStream,
    VerifiedSealedOverlap, commit_batch_tx,
};
use pika_core::mem_cap::MemOpClass;
use pika_core::pdx::PdxStreamKind;
use pika_core::pjl::{LineIndexEntry, PjlFooter};
use pika_core::pricing::PriceTable;
use pika_core::read_pin::{PinnedTailChunk, ReadPin, ReadScope, acquire_read_pin};
use pika_core::search_index::codec::{PdcReader, PixReader};
use pika_core::search_index::pipeline::{
    SearchRequestParams, begin_search, build_snippet, parse_search_request,
};
use pika_core::search_seam::{DocDraft, DocKey, SearchKind};
use pika_core::traits::{
    Clock, MAX_DELETE_BATCH_KEYS, Meta, MetaRead, MetaTx, MultipartUploadedPart, ObjResult,
    ObjectListPage, Objects, ObjectsError, QueryTag, SqlReadTagExt, SqlRow, SqlTxTagExt, SqlVal,
    ZstdCodec,
};
use pika_core::util::{base64_decode, base64url_encode};
use pika_core::{CoreError, CoreResult, EngineConfig};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::auth::{AuthError, WorkerConfig, authenticate_node_pkn};
use crate::handlers::DispatchEffects;
use crate::jobs::{
    JobAttemptDecision, JobMessage, begin_job_attempt, clear_job_quarantine, complete_job_attempt,
};
use crate::maintenance::{IDLE_FLUSH_HOT_MS, record_search_hot_activity};
use crate::platform::{DO_MAX_COMMIT_BATCH_BYTES, IsolateCaps};

/// Maximum inline tail chunk size returned by `POST /__internal/read-tail-chunk` (`384 KiB`).
pub const DO_MAX_TAIL_CHUNK_RPC_BYTES: usize = 384 * 1024;
/// Maximum `ReadPin` / `SearchPlan` JSON payload emitted by `PikaDO` (`128 KiB`).
pub const DO_MAX_PLAN_RPC_BYTES: usize = 128 * 1024;
/// Hard SQLite `LIMIT` ceiling for all DO internal RPC queries (`RFC-007`).
pub const DO_MAX_SQL_LIMIT: usize = 500;

/// Zero-I/O `Objects` implementation held by `PikaDO` so the Durable Object can NEVER perform R2 I/O.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoObjects;

impl NoObjects {
    fn forbidden(op: &str) -> ObjectsError {
        ObjectsError::InvalidInput(format!("r2_forbidden_in_do:{op}"))
    }
}

impl Objects for NoObjects {
    async fn head_size(&self, _key: &str) -> ObjResult<u64> {
        Err(Self::forbidden("head_size"))
    }

    async fn put(&self, _key: &str, _data: Vec<u8>) -> ObjResult<()> {
        Err(Self::forbidden("put"))
    }

    async fn put_multipart<I>(&self, _key: &str, _parts: I) -> ObjResult<()>
    where
        I: IntoIterator<Item = Vec<u8>>,
    {
        Err(Self::forbidden("put_multipart"))
    }

    async fn create_multipart(&self, _key: &str) -> ObjResult<String> {
        Err(Self::forbidden("create_multipart"))
    }

    async fn upload_multipart_part(
        &self,
        _key: &str,
        _upload_id: &str,
        _part_number: u16,
        _data: &[u8],
    ) -> ObjResult<MultipartUploadedPart> {
        Err(Self::forbidden("upload_multipart_part"))
    }

    async fn complete_multipart(
        &self,
        _key: &str,
        _upload_id: &str,
        _parts: &[MultipartUploadedPart],
    ) -> ObjResult<()> {
        Err(Self::forbidden("complete_multipart"))
    }

    async fn abort_multipart(&self, _key: &str, _upload_id: &str) -> ObjResult<()> {
        Err(Self::forbidden("abort_multipart"))
    }

    async fn get_range(&self, _key: &str, _start: u64, _end_exclusive: u64) -> ObjResult<Vec<u8>> {
        Err(Self::forbidden("get_range"))
    }

    async fn get_stream(
        &self,
        _key: &str,
        _on_chunk: &mut impl FnMut(&[u8]) -> anyhow::Result<()>,
    ) -> ObjResult<()> {
        Err(Self::forbidden("get_stream"))
    }

    async fn delete_batch(&self, _keys: &[String]) -> ObjResult<()> {
        Err(Self::forbidden("delete_batch"))
    }

    async fn list_page(
        &self,
        _prefix: &str,
        _cursor: Option<&str>,
        _limit: usize,
    ) -> ObjResult<ObjectListPage> {
        Err(Self::forbidden("list_page"))
    }
}

// ---------------------------------------------------------------------------
// Auth & Object Intent RPCs
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthNodeReq {
    pub authorization: Option<String>,
    #[serde(default)]
    pub require_read_access: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthNodeResp {
    pub node_id: String,
    pub name: String,
    pub read_access: bool,
}

pub fn do_auth_node<M: Meta>(meta: &M, req: &AuthNodeReq) -> Result<AuthNodeResp, AuthError> {
    let node = authenticate_node_pkn(meta, req.authorization.as_deref())?;
    if req.require_read_access && !node.read_access {
        return Err(AuthError::new(403, "read_access_denied"));
    }
    Ok(AuthNodeResp {
        node_id: node.node_id,
        name: node.name,
        read_access: node.read_access,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectIntentDto {
    pub key: String,
    pub upload_id: Option<String>,
    pub expires_at: i64,
}

impl From<ObjectIntentRow> for ObjectIntentDto {
    fn from(r: ObjectIntentRow) -> Self {
        Self {
            key: r.key,
            upload_id: r.upload_id,
            expires_at: r.expires_at,
        }
    }
}

impl From<ObjectIntentDto> for ObjectIntentRow {
    fn from(d: ObjectIntentDto) -> Self {
        Self {
            key: d.key,
            upload_id: d.upload_id,
            expires_at: d.expires_at,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterIntentsReq {
    pub intents: Vec<ObjectIntentDto>,
}

pub fn do_register_intents<M: Meta>(meta: &M, req: RegisterIntentsReq) -> CoreResult<()> {
    if req.intents.is_empty() {
        return Ok(());
    }
    let rows: Vec<ObjectIntentRow> = req.intents.into_iter().map(Into::into).collect();
    meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        catalog::insert_object_intents(&mut t, &rows)
    })
    .map_err(CoreError::Internal)
}

// ---------------------------------------------------------------------------
// Ingest Split RPCs (`/__internal/ingest-heads` + `/__internal/commit-batch`)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentDto {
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

impl From<SegmentRow> for SegmentDto {
    fn from(s: SegmentRow) -> Self {
        Self {
            stream_id: s.stream_id,
            start_off: s.start_off,
            end_off: s.end_off,
            start_seq: s.start_seq,
            end_seq: s.end_seq,
            object: s.object,
            sidecar: s.sidecar,
            pjl_bytes: s.pjl_bytes,
            pdx_bytes: s.pdx_bytes,
        }
    }
}

impl From<SegmentDto> for SegmentRow {
    fn from(d: SegmentDto) -> Self {
        Self {
            stream_id: d.stream_id,
            start_off: d.start_off,
            end_off: d.end_off,
            start_seq: d.start_seq,
            end_seq: d.end_seq,
            object: d.object,
            sidecar: d.sidecar,
            pjl_bytes: d.pjl_bytes,
            pdx_bytes: d.pdx_bytes,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailChunkMetaDto {
    pub stream_id: i64,
    pub chunk_seq: i64,
    pub start_off: i64,
    pub end_off: i64,
    pub staged_object: Option<String>,
    pub staged_bytes: u64,
    pub inline_present: bool,
    pub line_index_b64: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamHeadDto {
    pub id: i64,
    pub key: String,
    pub kind: String,
    pub device: String,
    pub length: i64,
    pub sealed_len: i64,
    pub line_count: i64,
    pub sealed_seq: i64,
    pub meta: Option<String>,
    pub attempt_count: i64,
    pub quarantined_at: Option<i64>,
}

impl From<StreamRow> for StreamHeadDto {
    fn from(s: StreamRow) -> Self {
        Self {
            id: s.id,
            key: s.key,
            kind: s.kind,
            device: s.device,
            length: s.length,
            sealed_len: s.sealed_len,
            line_count: s.line_count,
            sealed_seq: s.sealed_seq,
            meta: s.meta,
            attempt_count: s.attempt_count,
            quarantined_at: s.quarantined_at,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestHeadsReq {
    pub stream_keys: Vec<String>,
    #[serde(default)]
    pub doc_keys: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestStreamHeadSnapshot {
    pub key: String,
    pub deleted: bool,
    pub stream: Option<StreamHeadDto>,
    pub segments: Vec<SegmentDto>,
    pub tail_chunks: Vec<TailChunkMetaDto>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestHeadsResp {
    pub streams: Vec<IngestStreamHeadSnapshot>,
    pub existing_docs: BTreeMap<String, String>,
}

pub fn do_ingest_heads<M: Meta>(meta: &M, req: &IngestHeadsReq) -> CoreResult<IngestHeadsResp> {
    let keys = req.stream_keys.clone();
    let doc_keys = req.doc_keys.clone();
    meta.read(|r| {
        let rt = r.tagged(QueryTag::IngestCommit);
        let mut streams = Vec::with_capacity(keys.len());
        for key in keys.iter().take(DO_MAX_SQL_LIMIT) {
            let deleted = catalog::is_stream_deleted(&rt, key)?;
            let stream = catalog::get_stream_by_key(&rt, key)?;
            let (segments, tail_chunks) = if let Some(ref sr) = stream {
                let segs: Vec<SegmentDto> = catalog::list_segments(&rt, sr.id)?
                    .into_iter()
                    .take(DO_MAX_SQL_LIMIT)
                    .map(Into::into)
                    .collect();
                let tcs: Vec<TailChunkMetaDto> = catalog::list_tail_chunks(&rt, sr.id)?
                    .into_iter()
                    .take(DO_MAX_SQL_LIMIT)
                    .map(|tc| TailChunkMetaDto {
                        stream_id: tc.stream_id,
                        chunk_seq: tc.chunk_seq,
                        start_off: tc.start_off,
                        end_off: tc.end_off,
                        staged_object: tc.staged_object,
                        staged_bytes: tc.staged_bytes,
                        inline_present: tc.inline_bytes.is_some(),
                        line_index_b64: base64url_encode(&tc.line_index),
                    })
                    .collect();
                (segs, tcs)
            } else {
                (Vec::new(), Vec::new())
            };
            streams.push(IngestStreamHeadSnapshot {
                key: key.clone(),
                deleted,
                stream: stream.map(Into::into),
                segments,
                tail_chunks,
            });
        }
        let mut existing_docs = BTreeMap::new();
        for dk in doc_keys.iter().take(DO_MAX_SQL_LIMIT) {
            if let Some(row) = rt.query_opt(
                "SELECT sha256 FROM documents WHERE key = ?1 LIMIT 1",
                &[SqlVal::Text(dk.clone())],
            )? {
                existing_docs.insert(dk.clone(), row.get_str(0)?.to_owned());
            }
        }
        Ok(IngestHeadsResp {
            streams,
            existing_docs,
        })
    })
    .map_err(CoreError::Internal)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineIndexEntryDto {
    pub line_len: u32,
    pub sha256_128_b64: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedToolCallDto {
    pub call_id: String,
    pub name: Option<String>,
    pub arguments: Option<String>,
    pub part: Option<u16>,
    pub is_memory: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocDraftDto {
    pub part: u16,
    pub call_id: Option<String>,
    pub kind: u8,
    pub entry_id: Option<String>,
    pub ts_ms: Option<i64>,
    pub text_xxh3: u64,
    pub scrubbed_text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedLineDto {
    pub facts: TailLineFacts,
    pub assistant_tool_calls: Vec<ExtractedToolCallDto>,
    pub doc_drafts: Vec<DocDraftDto>,
    pub tool_call_part_overflows: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedChunkDto {
    pub start_off: u64,
    pub end_off: u64,
    pub inline_bytes_b64: Option<String>,
    pub staged_object: Option<String>,
    pub staged_bytes: u64,
    pub line_entries: Vec<LineIndexEntryDto>,
    pub line_facts: Vec<TailLineFacts>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedStreamDto {
    pub key: String,
    pub stream_kind: u8,
    pub kind_str: String,
    pub name: String,
    pub offset: u64,
    pub end_off: u64,
    pub meta_json: Option<String>,
    pub lines: Vec<ExtractedLineDto>,
    pub raw_wire_lens: Vec<u64>,
    pub chunks: Vec<PreparedChunkDto>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedDocumentDto {
    pub key: String,
    pub kind: String,
    pub run_id: Option<String>,
    pub inline_content: Option<String>,
    pub object_key: Option<String>,
    pub object_bytes: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedSealedOverlapDto {
    pub stream_key: String,
    pub sealed_len: u64,
    pub segment_objects: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitBatchRpc {
    pub uid: String,
    pub device_id: String,
    pub device_name: String,
    #[serde(default)]
    pub req_id: Option<String>,
    pub streams: Vec<PreparedStreamDto>,
    pub documents: Vec<PreparedDocumentDto>,
    pub verified_overlaps: Vec<VerifiedSealedOverlapDto>,
    pub staged_intent_keys: Vec<String>,
    pub tool_call_part_overflows: u64,
}

fn search_kind_from_u8(v: u8) -> CoreResult<SearchKind> {
    match v {
        0 => Ok(SearchKind::User),
        1 => Ok(SearchKind::Assistant),
        2 => Ok(SearchKind::ToolCall),
        3 => Ok(SearchKind::ToolResult),
        4 => Ok(SearchKind::Title),
        other => Err(CoreError::BadRequest(format!("invalid SearchKind {other}"))),
    }
}

fn pdx_kind_from_u8(v: u8) -> CoreResult<PdxStreamKind> {
    match v {
        0 => Ok(PdxStreamKind::Session),
        1 => Ok(PdxStreamKind::HerderJournal),
        other => Err(CoreError::BadRequest(format!(
            "invalid PdxStreamKind {other}"
        ))),
    }
}

impl CommitBatchRpc {
    pub fn from_prepared(
        uid: String,
        device_id: String,
        device_name: String,
        req_id: Option<String>,
        pb: PreparedBatch,
    ) -> Self {
        Self {
            uid,
            device_id,
            device_name,
            req_id,
            streams: pb
                .streams
                .into_iter()
                .map(|s| PreparedStreamDto {
                    key: s.key,
                    stream_kind: s.stream_kind as u8,
                    kind_str: s.kind_str,
                    name: s.name,
                    offset: s.offset,
                    end_off: s.end_off,
                    meta_json: s.meta_json,
                    lines: s
                        .lines
                        .into_iter()
                        .map(|l| ExtractedLineDto {
                            facts: l.facts,
                            assistant_tool_calls: l
                                .assistant_tool_calls
                                .into_iter()
                                .map(|c| ExtractedToolCallDto {
                                    call_id: c.call_id,
                                    name: c.name,
                                    arguments: c.arguments,
                                    part: c.part,
                                    is_memory: c.is_memory,
                                })
                                .collect(),
                            doc_drafts: l
                                .doc_drafts
                                .into_iter()
                                .map(|d| DocDraftDto {
                                    part: d.part,
                                    call_id: d.call_id,
                                    kind: d.kind as u8,
                                    entry_id: d.entry_id,
                                    ts_ms: d.ts_ms,
                                    text_xxh3: d.text_xxh3,
                                    scrubbed_text: d.scrubbed_text,
                                })
                                .collect(),
                            tool_call_part_overflows: l.tool_call_part_overflows,
                        })
                        .collect(),
                    raw_wire_lens: s.raw_wire_lens,
                    chunks: s
                        .chunks
                        .into_iter()
                        .map(|c| PreparedChunkDto {
                            start_off: c.start_off,
                            end_off: c.end_off,
                            inline_bytes_b64: c.inline_bytes.map(|b| base64url_encode(&b)),
                            staged_object: c.staged_object,
                            staged_bytes: c.staged_bytes,
                            line_entries: c
                                .line_entries
                                .into_iter()
                                .map(|e| LineIndexEntryDto {
                                    line_len: e.line_len,
                                    sha256_128_b64: base64url_encode(&e.sha256_128),
                                })
                                .collect(),
                            line_facts: c.line_facts,
                        })
                        .collect(),
                })
                .collect(),
            documents: pb
                .documents
                .into_iter()
                .map(|d| PreparedDocumentDto {
                    key: d.key,
                    kind: d.kind,
                    run_id: d.run_id,
                    inline_content: d.inline_content,
                    object_key: d.object_key,
                    object_bytes: d.object_bytes,
                    sha256: d.sha256,
                })
                .collect(),
            verified_overlaps: pb
                .verified_overlaps
                .into_iter()
                .map(|v| VerifiedSealedOverlapDto {
                    stream_key: v.stream_key,
                    sealed_len: v.sealed_len,
                    segment_objects: v.segment_objects,
                })
                .collect(),
            staged_intent_keys: pb.staged_intent_keys,
            tool_call_part_overflows: pb.tool_call_part_overflows,
        }
    }

    pub fn into_prepared(self) -> CoreResult<PreparedBatch> {
        let mut streams = Vec::with_capacity(self.streams.len());
        for s in self.streams {
            let mut lines = Vec::with_capacity(s.lines.len());
            for l in s.lines {
                let mut drafts = Vec::with_capacity(l.doc_drafts.len());
                for d in l.doc_drafts {
                    drafts.push(DocDraft {
                        part: d.part,
                        call_id: d.call_id,
                        kind: search_kind_from_u8(d.kind)?,
                        entry_id: d.entry_id,
                        ts_ms: d.ts_ms,
                        text_xxh3: d.text_xxh3,
                        scrubbed_text: d.scrubbed_text,
                    });
                }
                lines.push(ExtractedLine {
                    facts: l.facts,
                    assistant_tool_calls: l
                        .assistant_tool_calls
                        .into_iter()
                        .map(|c| ExtractedToolCall {
                            call_id: c.call_id,
                            name: c.name,
                            arguments: c.arguments,
                            part: c.part,
                            is_memory: c.is_memory,
                        })
                        .collect(),
                    doc_drafts: drafts,
                    tool_call_part_overflows: l.tool_call_part_overflows,
                });
            }
            let mut chunks = Vec::with_capacity(s.chunks.len());
            for c in s.chunks {
                let inline_bytes = match c.inline_bytes_b64 {
                    Some(b64) => Some(base64_decode(&b64).ok_or_else(|| {
                        CoreError::BadRequest("invalid inline_bytes b64".into())
                    })?),
                    None => None,
                };
                let mut line_entries = Vec::with_capacity(c.line_entries.len());
                for e in c.line_entries {
                    let dec = base64_decode(&e.sha256_128_b64)
                        .ok_or_else(|| CoreError::BadRequest("invalid sha256_128 b64".into()))?;
                    let arr: [u8; 16] = dec
                        .try_into()
                        .map_err(|_| CoreError::BadRequest("sha256_128 must be 16 bytes".into()))?;
                    line_entries.push(LineIndexEntry {
                        line_len: e.line_len,
                        sha256_128: arr,
                    });
                }
                chunks.push(PreparedChunk {
                    start_off: c.start_off,
                    end_off: c.end_off,
                    inline_bytes,
                    staged_object: c.staged_object,
                    staged_bytes: c.staged_bytes,
                    line_entries,
                    line_facts: c.line_facts,
                });
            }
            streams.push(PreparedStream {
                key: s.key,
                stream_kind: pdx_kind_from_u8(s.stream_kind)?,
                kind_str: s.kind_str,
                name: s.name,
                offset: s.offset,
                end_off: s.end_off,
                meta_json: s.meta_json,
                lines,
                raw_wire_lens: s.raw_wire_lens,
                chunks,
            });
        }
        Ok(PreparedBatch {
            streams,
            documents: self
                .documents
                .into_iter()
                .map(|d| PreparedDocument {
                    key: d.key,
                    kind: d.kind,
                    run_id: d.run_id,
                    inline_content: d.inline_content,
                    object_key: d.object_key,
                    object_bytes: d.object_bytes,
                    sha256: d.sha256,
                })
                .collect(),
            verified_overlaps: self
                .verified_overlaps
                .into_iter()
                .map(|v| VerifiedSealedOverlap {
                    stream_key: v.stream_key,
                    sealed_len: v.sealed_len,
                    segment_objects: v.segment_objects,
                })
                .collect(),
            staged_intent_keys: self.staged_intent_keys,
            tool_call_part_overflows: self.tool_call_part_overflows,
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CommitBatchRpcResp {
    Committed { response: BatchResponse },
    Reprepare,
    Conflict { key: String, length: u64 },
    Gap { key: String, length: u64 },
}

/// Executes `POST /__internal/commit-batch` inside `PikaDO` (strictly `<= 4 MiB` wire cap,
/// zero R2 I/O, serialized under `caps.commit_batch` permit).
#[allow(clippy::too_many_arguments)]
pub async fn do_commit_batch<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    prices: &PriceTable,
    caps: &IsolateCaps,
    raw_body: &[u8],
) -> CoreResult<(CommitBatchRpcResp, DispatchEffects)> {
    if raw_body.len() > DO_MAX_COMMIT_BATCH_BYTES {
        return Err(CoreError::PayloadTooLarge(format!(
            "commit-batch payload {} exceeds 4 MiB DO cap",
            raw_body.len()
        )));
    }
    let _commit_guard = caps.commit_batch.acquire().await;
    let rpc: CommitBatchRpc = serde_json::from_slice(raw_body)
        .map_err(|e| CoreError::BadRequest(format!("invalid commit-batch json: {e}")))?;
    let uid = rpc.uid.clone();
    let device_id = rpc.device_id.clone();
    let req_id = rpc.req_id.clone();
    let prepared = rpc.into_prepared()?;
    let now_ms = clock.now_ms();

    let mut effects = DispatchEffects::default();
    let outcome = commit_batch_tx(
        meta,
        engine_cfg,
        &uid,
        &device_id,
        now_ms,
        prices,
        codec,
        &prepared,
    )?;
    if matches!(outcome, CommitOutcome::Committed(_)) {
        let _ = meta.tx(|tx| {
            let mut t = tx.tagged_tx(QueryTag::IngestCommit);
            record_search_hot_activity(&mut t, now_ms)?;
            Ok(())
        });
    }

    match outcome {
        CommitOutcome::Committed(response) => {
            if let Ok(seal_ids) = meta.read(|r| {
                let rt = r.tagged(QueryTag::IngestCommit);
                let mut ids = Vec::new();
                for sk in response.streams.keys().take(DO_MAX_SQL_LIMIT) {
                    if let Some(sr) = catalog::get_stream_by_key(&rt, sk)? {
                        let tail_bytes = sr.length.saturating_sub(sr.sealed_len);
                        if tail_bytes >= engine_cfg.max_inline_tail_bytes as i64 {
                            ids.push(sr.id);
                        }
                    }
                }
                Ok(ids)
            }) {
                for sid in seal_ids {
                    effects.queued_jobs.push((
                        JobMessage::Seal {
                            uid: uid.clone(),
                            stream_id: sid,
                            req_id: req_id.clone(),
                        },
                        None,
                    ));
                }
            }
            effects.push_alarm(now_ms.saturating_add(IDLE_FLUSH_HOT_MS));
            Ok((CommitBatchRpcResp::Committed { response }, effects))
        }
        CommitOutcome::Reprepare => Ok((CommitBatchRpcResp::Reprepare, effects)),
        CommitOutcome::Conflict { key, length } => {
            Ok((CommitBatchRpcResp::Conflict { key, length }, effects))
        }
        CommitOutcome::Gap { key, length } => Ok((CommitBatchRpcResp::Gap { key, length }, effects)),
    }
}

// ---------------------------------------------------------------------------
// ReadPin & Tail-Chunk Split RPCs (`/__internal/read-pin` + `/__internal/read-tail-chunk`)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedTailChunkDto {
    pub start_off: u64,
    pub end_off: u64,
    pub staged_object: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPinDto {
    pub sid: u32,
    pub stream_id: i64,
    pub stream_key: String,
    pub scope: ReadScope,
    pub pin_deadline_ms: i64,
    pub sealed_len: u64,
    pub sealed_seq: u32,
    pub snapshot_end_off: u64,
    pub segments: Vec<SegmentDto>,
    pub inline_tail_b64: Option<String>,
    pub tail_chunks: Vec<PinnedTailChunkDto>,
    pub memory_calls: Vec<String>,
}

impl ReadPinDto {
    pub fn from_pin(pin: ReadPin) -> Self {
        let inline_tail_b64 = pin
            .inline_tail
            .filter(|b| b.len() <= DO_MAX_TAIL_CHUNK_RPC_BYTES)
            .map(|b| base64url_encode(&b));
        Self {
            sid: pin.sid,
            stream_id: pin.stream_id,
            stream_key: pin.stream_key,
            scope: pin.scope,
            pin_deadline_ms: pin.pin_deadline_ms,
            sealed_len: pin.sealed_len,
            sealed_seq: pin.sealed_seq,
            snapshot_end_off: pin.snapshot_end_off,
            segments: pin.segments.into_iter().map(Into::into).collect(),
            inline_tail_b64,
            tail_chunks: pin
                .tail_chunks
                .into_iter()
                .map(|c| PinnedTailChunkDto {
                    start_off: c.start_off,
                    end_off: c.end_off,
                    staged_object: c.staged_object,
                })
                .collect(),
            memory_calls: pin.memory_calls.into_iter().collect(),
        }
    }

    pub fn into_pin(self) -> CoreResult<ReadPin> {
        let inline_tail = match self.inline_tail_b64 {
            Some(b64) => Some(base64_decode(&b64).ok_or_else(|| {
                CoreError::BadRequest("invalid ReadPin inline_tail b64".into())
            })?),
            None => None,
        };
        Ok(ReadPin {
            sid: self.sid,
            stream_id: self.stream_id,
            stream_key: self.stream_key,
            scope: self.scope,
            pin_deadline_ms: self.pin_deadline_ms,
            sealed_len: self.sealed_len,
            sealed_seq: self.sealed_seq,
            snapshot_end_off: self.snapshot_end_off,
            segments: self.segments.into_iter().map(Into::into).collect(),
            inline_tail,
            tail_chunks: self
                .tail_chunks
                .into_iter()
                .map(|c| PinnedTailChunk {
                    start_off: c.start_off,
                    end_off: c.end_off,
                    staged_object: c.staged_object,
                })
                .collect(),
            memory_calls: self.memory_calls.into_iter().collect(),
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPinRpcReq {
    pub stream_key: String,
    pub scope: ReadScope,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPinRpcResp {
    pub pin: ReadPinDto,
    pub device_name: Option<String>,
}

pub fn do_acquire_read_pin<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    req: &ReadPinRpcReq,
) -> CoreResult<ReadPinRpcResp> {
    let now_ms = clock.now_ms();
    let (pin, device_name) = meta
        .read(|r| {
            let rt = r.tagged(QueryTag::TraceMeta);
            let pin = acquire_read_pin(&rt, engine_cfg, &req.stream_key, req.scope, now_ms)?;
            let device_name = if let Some(sr) = catalog::get_stream_by_id(&rt, pin.stream_id)? {
                rt.query_opt(
                    "SELECT name FROM nodes WHERE id = ?1 LIMIT 1",
                    &[SqlVal::Text(sr.device.clone())],
                )?
                .and_then(|row| row.get_str(0).ok().map(str::to_owned))
                .or(Some(sr.device))
            } else {
                None
            };
            Ok((pin, device_name))
        })
        .map_err(|e| e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal))?;

    let mut resp = ReadPinRpcResp {
        pin: ReadPinDto::from_pin(pin),
        device_name,
    };
    let encoded_len = serde_json::to_vec(&resp).map(|v| v.len()).unwrap_or(0);
    if encoded_len > DO_MAX_PLAN_RPC_BYTES {
        resp.pin.inline_tail_b64 = None;
    }
    Ok(resp)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadTailChunkReq {
    pub stream_id: i64,
    pub start_off: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadTailChunkResp {
    pub stream_id: i64,
    pub start_off: u64,
    pub end_off: u64,
    pub inline_bytes_b64: Option<String>,
    pub staged_object: Option<String>,
}

/// Serves a single unsealed `tail_chunks` row (`<= 384 KiB` hard cap) from `PikaDO`.
pub fn do_read_tail_chunk<M: Meta>(
    meta: &M,
    req: &ReadTailChunkReq,
) -> CoreResult<Option<ReadTailChunkResp>> {
    let stream_id = req.stream_id;
    let start_off_i64 = i64::try_from(req.start_off)
        .map_err(|_| CoreError::BadRequest("start_off overflow".into()))?;
    meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        let Some(row) = rt.query_opt(
            "SELECT start_off, end_off, inline_bytes, staged_object
             FROM tail_chunks
             WHERE stream_id = ?1 AND start_off = ?2
             LIMIT 1",
            &[SqlVal::Int(stream_id), SqlVal::Int(start_off_i64)],
        )?
        else {
            return Ok(None);
        };
        let s_off = u64::try_from(row.get_i64(0)?).unwrap_or(0);
        let e_off = u64::try_from(row.get_i64(1)?).unwrap_or(0);
        let inline = row.get_opt_blob(2)?.map(<[u8]>::to_vec);
        if let Some(ref b) = inline
            && b.len() > DO_MAX_TAIL_CHUNK_RPC_BYTES
        {
            return Err(anyhow!(CoreError::PayloadTooLarge(format!(
                "tail_chunk inline_bytes {} exceeds 384 KiB DO RPC cap",
                b.len()
            ))));
        }
        let staged = row.get_opt_str(3)?.map(str::to_owned);
        Ok(Some(ReadTailChunkResp {
            stream_id,
            start_off: s_off,
            end_off: e_off,
            inline_bytes_b64: inline.map(|b| base64url_encode(&b)),
            staged_object: staged,
        }))
    })
    .map_err(|e| e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal))
}

/// Minimal in-memory `Meta` adapter for `EdgeWorker` streaming reads (`stream_pinned_lines` /
/// `stream_two_pass_redacted_session`) backed by pre-fetched `<= 384 KiB` inline tail chunks.
pub struct TailChunkCacheMeta {
    pub chunks: HashMap<(i64, i64), Vec<u8>>,
}

impl Meta for TailChunkCacheMeta {
    fn read<F, R>(&self, f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> anyhow::Result<R>,
    {
        f(self)
    }

    fn tx<F, R>(&self, _f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> anyhow::Result<R>,
    {
        Err(anyhow!("TailChunkCacheMeta is read-only"))
    }
}

impl MetaRead for TailChunkCacheMeta {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        if sql.contains("tail_chunks")
            && params.len() >= 2
            && let (SqlVal::Int(stream_id), SqlVal::Int(start_off)) = (&params[0], &params[1])
            && let Some(bytes) = self.chunks.get(&(*stream_id, *start_off))
        {
            return Ok(vec![SqlRow(vec![SqlVal::Blob(bytes.clone())])]);
        }
        Ok(Vec::new())
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        Ok(self.query(sql, params)?.into_iter().next())
    }
}

/// Streams a pinned session's verbatim (Owner/Agent) or two-pass redacted (Public) NDJSON lines
/// directly in `EdgeWorker` using `PjlFrameCursor` without materializing `Vec<PjlLine>`.
#[allow(clippy::too_many_arguments)]
pub async fn worker_stream_session_ndjson<O: Objects, Z: ZstdCodec, W: std::io::Write>(
    pin: &ReadPin,
    tail_cache: &TailChunkCacheMeta,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    footers: Option<&HashMap<String, PjlFooter>>,
    out: &mut W,
) -> CoreResult<usize> {
    let op = if pin.scope == ReadScope::Public {
        MemOpClass::EdgePublicTwoPassRead
    } else {
        MemOpClass::EdgePagedRead
    };
    let _permit = caps.try_acquire(op)?;
    if pin.scope == ReadScope::Public {
        pika_core::read_pin::stream_two_pass_redacted_session(
            pin,
            tail_cache,
            objs,
            codec,
            clock,
            None,
            footers,
            out,
            |_seq, w| {
                w.write_all(b"\n")
                    .map_err(|e| CoreError::Internal(e.into()))
            },
        )
        .await
    } else {
        let mut count = 0usize;
        pika_core::pjl_cursor::stream_pinned_lines(
            pin,
            tail_cache,
            objs,
            codec,
            clock,
            None,
            None,
            footers,
            |_seq, _off, raw_line| {
                out.write_all(raw_line)
                    .map_err(|e| CoreError::Internal(e.into()))?;
                out.write_all(b"\n")
                    .map_err(|e| CoreError::Internal(e.into()))?;
                count += 1;
                Ok(())
            },
        )
        .await?;
        Ok(count)
    }
}

// ---------------------------------------------------------------------------
// Search Split RPC (`/__internal/search-plan` + EdgeWorker R2 `.pix/.pdc` scan)
// ---------------------------------------------------------------------------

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
        .map_err(|e| e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal))?;

    Ok(Some(plan_dto))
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
        if !allowed.contains(&h.sid) {
            continue;
        }
        if dead_upto.get(&h.sid).is_some_and(|&d| h.seq <= d) {
            continue;
        }
        let lower = h.text.to_ascii_lowercase();
        if !plan.terms.iter().all(|t| lower.contains(&t.to_ascii_lowercase())) {
            continue;
        }
        if !seen_keys.insert((h.sid, h.seq, h.part)) {
            continue;
        }
        let Some(sm) = session_map.get(&h.sid) else {
            continue;
        };
        let snippet = match parsed_q.as_ref() {
            Some(pq) => {
                let toks = pika_core::tokenizer::tokenize(&h.text);
                build_snippet(&h.text, &toks, pq, 32)
            }
            None => h.text.chars().take(180).collect(),
        };
        items.push(json!({
            "sessionId": sm.id,
            "title": sm.title,
            "project": sm.project,
            "device": sm.device,
            "deviceName": sm.device_name,
            "seq": h.seq,
            "kind": h.kind,
            "entryId": h.entry_id,
            "ts": h.ts_ms,
            "snippet": snippet,
        }));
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
                    if !allowed.contains(&dk.sid) {
                        continue;
                    }
                    if dead_upto.get(&dk.sid).is_some_and(|&d| dk.seq <= d) {
                        continue;
                    }
                    if !seen_keys.insert((dk.sid, dk.seq, dk.part)) {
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
        let block_ids: Vec<u32> = picks
            .iter()
            .map(|(b, _, _)| *b)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let mut frames: HashMap<u32, Vec<pika_core::search_index::codec::PdcDoc>> = HashMap::new();
        for blk in block_ids {
            if let Ok(decoded) = pdc.read_frames(objs, codec, blk, blk).await {
                for (b, docs) in decoded {
                    frames.insert(b, docs);
                }
            }
        }
        for (block, slot, dk) in picks {
            let Some(docs) = frames.get(&block) else {
                continue;
            };
            let Some(doc) = docs.get(slot as usize) else {
                continue;
            };
            let Some(sm) = session_map.get(&dk.sid) else {
                continue;
            };
            let snippet = match parsed_q.as_ref() {
                Some(pq) => {
                    let toks = pika_core::tokenizer::tokenize(&doc.text);
                    build_snippet(&doc.text, &toks, pq, 32)
                }
                None => doc.text.chars().take(180).collect(),
            };
            items.push(json!({
                "sessionId": sm.id,
                "title": sm.title,
                "project": sm.project,
                "device": sm.device,
                "deviceName": sm.device_name,
                "seq": dk.seq,
                "kind": doc.kind.as_str(),
                "entryId": doc.entry_id,
                "ts": dk.at_ms,
                "snippet": snippet,
            }));
            if items.len() >= plan.limit {
                break;
            }
        }
    }
    let r2_project_ms = clock.now_ms().saturating_sub(t1) as f64;

    Ok((
        json!({
            "items": items,
            "nextCursor": Value::Null,
        }),
        r2_collect_ms,
        r2_project_ms,
    ))
}

// ---------------------------------------------------------------------------
// QueueWorker Split RPCs (`/__internal/job-begin` + `/__internal/job-commit`)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetiredObjectDto {
    pub id: i64,
    pub key_or_prefix: String,
    pub upload_id: Option<String>,
    pub is_prefix: bool,
    pub delete_after: i64,
}

impl From<RetiredObjectRow> for RetiredObjectDto {
    fn from(r: RetiredObjectRow) -> Self {
        Self {
            id: r.id,
            key_or_prefix: r.key_or_prefix,
            upload_id: r.upload_id,
            is_prefix: r.is_prefix,
            delete_after: r.delete_after,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexSegmentRowDto {
    pub id: String,
    pub byte_size: u64,
    pub pix_bytes: u64,
    pub ppos_bytes: u64,
    pub pdc_bytes: u64,
    pub min_key_b64: String,
    pub max_key_b64: String,
    pub docs: u32,
    pub tokens: u64,
    pub sid_bitmap_b64: String,
    pub rules_ver: u32,
    pub built_gen: u64,
}

impl From<IndexSegmentRow> for IndexSegmentRowDto {
    fn from(r: IndexSegmentRow) -> Self {
        Self {
            id: r.id,
            byte_size: r.byte_size,
            pix_bytes: r.pix_bytes,
            ppos_bytes: r.ppos_bytes,
            pdc_bytes: r.pdc_bytes,
            min_key_b64: base64url_encode(&r.min_key),
            max_key_b64: base64url_encode(&r.max_key),
            docs: r.docs,
            tokens: r.tokens,
            sid_bitmap_b64: base64url_encode(&r.sid_bitmap),
            rules_ver: r.rules_ver,
            built_gen: r.built_gen,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum JobBeginRpcResp {
    /// Attempt >= 3: target quarantined in `PikaDO` + `telemetry_anomalies(job_quarantined)` recorded.
    Quarantined { target: String, attempts: i64 },
    /// Pure-SQLite job (`RepriceChunk`) completed synchronously inside `PikaDO`.
    CompletedInDo { has_more: bool, summary: Value },
    /// `SweepGc` work plan for `QueueWorker` R2 cleanup.
    SweepGc {
        attempt: i64,
        halved: bool,
        expired_intents: usize,
        due: Vec<RetiredObjectDto>,
    },
    /// `Seal` work plan for `QueueWorker` R2-to-R2 streaming seal.
    Seal {
        attempt: i64,
        halved: bool,
        stream: Option<StreamHeadDto>,
        tail_chunks: Vec<TailChunkMetaDto>,
        prev_seg: Option<SegmentDto>,
    },
    /// `FlushHot` work plan for `QueueWorker` R2 `.pix/.ppos/.pdc` build.
    FlushHot {
        attempt: i64,
        halved: bool,
        catalog_rev: u64,
        max_docs: usize,
        hot_count: usize,
    },
    /// `CompactSplits` work plan for `QueueWorker` R2 split merge.
    CompactSplits {
        attempt: i64,
        halved: bool,
        catalog_rev: u64,
        max_fan_in: usize,
        segments: Vec<IndexSegmentRowDto>,
    },
}

/// Executes `POST /__internal/job-begin` inside `PikaDO` (ZERO R2 I/O!).
/// Atomically increments durable `attempt_count` before `QueueWorker` touches R2,
/// halving budgets on attempt 2 and quarantining + recording `job_quarantined` on attempt 3.
pub fn do_job_begin<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    prices: &PriceTable,
    job: &JobMessage,
) -> CoreResult<JobBeginRpcResp> {
    let now_ms = clock.now_ms();
    match begin_job_attempt(meta, now_ms, job)? {
        JobAttemptDecision::Quarantined { target, attempts } => {
            Ok(JobBeginRpcResp::Quarantined { target, attempts })
        }
        JobAttemptDecision::Run { attempt, halved } => match job {
            JobMessage::RepriceChunk {
                target_price_gen, ..
            } => {
                let limit = if halved {
                    (engine_cfg.reprice_batch_limit / 2).max(1)
                } else {
                    engine_cfg.reprice_batch_limit.max(1)
                };
                let target_gen = *target_price_gen;
                let stats = meta
                    .tx(|tx| {
                        let mut t = tx.tagged_tx(QueryTag::StatsRollup);
                        Ok(pika_core::reprice::reprice_chunk(
                            &mut t,
                            codec,
                            prices,
                            target_gen,
                            limit,
                        )?)
                    })
                    .map_err(|e| e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal))?;
                let _ = complete_job_attempt(meta, job);
                Ok(JobBeginRpcResp::CompletedInDo {
                    has_more: stats.has_more,
                    summary: json!({
                        "processed": stats.processed,
                        "changedCalls": stats.changed_calls,
                        "hasMore": stats.has_more,
                    }),
                })
            }
            JobMessage::SweepGc { .. } => {
                let batch_limit = if halved {
                    DO_MAX_SQL_LIMIT / 2
                } else {
                    DO_MAX_SQL_LIMIT
                };
                let expired_intents = meta
                    .tx(|tx| {
                        let mut t = tx.tagged_tx(QueryTag::GcSweep);
                        catalog::expire_intents_to_retired(&mut t, now_ms, now_ms)
                    })
                    .map_err(CoreError::Internal)?;
                let due: Vec<RetiredObjectDto> = meta
                    .read(|r| {
                        let rt = r.tagged(QueryTag::GcSweep);
                        catalog::list_due_retired(&rt, now_ms, batch_limit)
                    })
                    .map_err(CoreError::Internal)?
                    .into_iter()
                    .map(Into::into)
                    .collect();
                Ok(JobBeginRpcResp::SweepGc {
                    attempt,
                    halved,
                    expired_intents,
                    due,
                })
            }
            JobMessage::Seal { stream_id, .. } => {
                let sid = *stream_id;
                let snap = meta
                    .read(|r| {
                        let rt = r.tagged(QueryTag::IngestCommit);
                        let Some(sr) = catalog::get_stream_by_id(&rt, sid)? else {
                            return Ok((None, Vec::new(), None));
                        };
                        let tcs: Vec<TailChunkMetaDto> = catalog::list_tail_chunks(&rt, sid)?
                            .into_iter()
                            .take(DO_MAX_SQL_LIMIT)
                            .map(|tc| TailChunkMetaDto {
                                stream_id: tc.stream_id,
                                chunk_seq: tc.chunk_seq,
                                start_off: tc.start_off,
                                end_off: tc.end_off,
                                staged_object: tc.staged_object,
                                staged_bytes: tc.staged_bytes,
                                inline_present: tc.inline_bytes.is_some(),
                                line_index_b64: base64url_encode(&tc.line_index),
                            })
                            .collect();
                        let prev = if sr.sealed_len > 0 {
                            catalog::list_segments_covering(
                                &rt,
                                sid,
                                sr.sealed_len - 1,
                                sr.sealed_len,
                            )?
                            .into_iter()
                            .last()
                            .map(Into::into)
                        } else {
                            None
                        };
                        Ok((Some(StreamHeadDto::from(sr)), tcs, prev))
                    })
                    .map_err(CoreError::Internal)?;
                Ok(JobBeginRpcResp::Seal {
                    attempt,
                    halved,
                    stream: snap.0,
                    tail_chunks: snap.1,
                    prev_seg: snap.2,
                })
            }
            JobMessage::FlushHot { .. } => {
                let (catalog_rev, hot_count) = meta
                    .read(|r| {
                        let rt = r.tagged(QueryTag::SearchFlush);
                        let rev = catalog::get_u64_setting(&rt, catalog::SETTING_CATALOG_REV)?
                            .unwrap_or(0);
                        let cnt = rt
                            .query_opt("SELECT COUNT(*) FROM search_hot LIMIT 1", &[])?
                            .map(|row| row.get_i64(0).unwrap_or(0).max(0) as usize)
                            .unwrap_or(0);
                        Ok((rev, cnt))
                    })
                    .map_err(CoreError::Internal)?;
                let max_docs = if halved {
                    (engine_cfg.max_split_docs / 2).max(1)
                } else {
                    engine_cfg.max_split_docs.max(1)
                };
                Ok(JobBeginRpcResp::FlushHot {
                    attempt,
                    halved,
                    catalog_rev,
                    max_docs,
                    hot_count,
                })
            }
            JobMessage::CompactSplits { .. } => {
                let (catalog_rev, segments) = meta
                    .read(|r| {
                        let rt = r.tagged(QueryTag::SearchFlush);
                        let rev = catalog::get_u64_setting(&rt, catalog::SETTING_CATALOG_REV)?
                            .unwrap_or(0);
                        let segs: Vec<IndexSegmentRowDto> = catalog::list_index_segments(&rt)?
                            .into_iter()
                            .take(DO_MAX_SQL_LIMIT)
                            .map(Into::into)
                            .collect();
                        Ok((rev, segs))
                    })
                    .map_err(CoreError::Internal)?;
                let max_fan_in = if halved {
                    (engine_cfg.fan_in / 2).max(2)
                } else {
                    engine_cfg.fan_in.max(2)
                };
                Ok(JobBeginRpcResp::CompactSplits {
                    attempt,
                    halved,
                    catalog_rev,
                    max_fan_in,
                    segments,
                })
            }
        },
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum JobCommitRpcReq {
    SweepGc {
        uid: String,
        succeeded_retired_ids: Vec<i64>,
    },
    Seal {
        uid: String,
        stream_id: i64,
        segment: Option<SegmentDto>,
        sealed_len: i64,
        sealed_seq: i64,
        sealed_chunk_seqs: Vec<i64>,
        retired_staged_keys: Vec<String>,
        has_more: bool,
    },
    CompleteOnly {
        job: JobMessage,
    },
    ClearQuarantine {
        job: JobMessage,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobCommitRpcResp {
    pub committed: bool,
    pub has_more: bool,
    pub followup_alarm_ms: Option<i64>,
}

/// Executes `POST /__internal/job-commit` inside `PikaDO` (ZERO R2 I/O!).
pub fn do_job_commit<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    req: JobCommitRpcReq,
) -> CoreResult<JobCommitRpcResp> {
    let now_ms = clock.now_ms();
    match req {
        JobCommitRpcReq::SweepGc {
            uid,
            succeeded_retired_ids,
        } => {
            if !succeeded_retired_ids.is_empty() {
                meta.tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::GcSweep);
                    catalog::delete_retired_ids(&mut t, &succeeded_retired_ids)?;
                    Ok(())
                })
                .map_err(CoreError::Internal)?;
            }
            let _ = complete_job_attempt(
                meta,
                &JobMessage::SweepGc {
                    uid,
                    req_id: None,
                },
            );
            let remaining = meta
                .read(|r| {
                    let rt = r.tagged(QueryTag::GcSweep);
                    Ok(!catalog::list_due_retired(&rt, now_ms, 1)?.is_empty())
                })
                .unwrap_or(false);
            Ok(JobCommitRpcResp {
                committed: true,
                has_more: remaining,
                followup_alarm_ms: remaining.then(|| now_ms.saturating_add(1_000)),
            })
        }
        JobCommitRpcReq::Seal {
            uid,
            stream_id,
            segment,
            sealed_len,
            sealed_seq,
            sealed_chunk_seqs,
            retired_staged_keys,
            has_more,
        } => {
            let delete_after = now_ms.saturating_add(engine_cfg.pin_ttl_ms);
            meta.tx(|tx| {
                let mut t = tx.tagged_tx(QueryTag::IngestCommit);
                if let Some(ref seg_dto) = segment {
                    let seg: SegmentRow = seg_dto.clone().into();
                    catalog::insert_segment(&mut t, &seg)?;
                    for k in [&seg.object, &seg.sidecar] {
                        t.execute(
                            "DELETE FROM object_intents WHERE key = ?1",
                            &[SqlVal::Text(k.clone())],
                        )?;
                    }
                }
                for chunk_seq in &sealed_chunk_seqs {
                    t.execute(
                        "DELETE FROM tail_chunks WHERE stream_id = ?1 AND chunk_seq = ?2",
                        &[SqlVal::Int(stream_id), SqlVal::Int(*chunk_seq)],
                    )?;
                }
                for key in &retired_staged_keys {
                    catalog::insert_retired_object(&mut t, key, None, false, delete_after)?;
                }
                t.execute(
                    "UPDATE streams
                     SET sealed_len = MAX(sealed_len, ?2),
                         sealed_seq = MAX(sealed_seq, ?3),
                         attempt_count = 0
                     WHERE id = ?1",
                    &[
                        SqlVal::Int(stream_id),
                        SqlVal::Int(sealed_len),
                        SqlVal::Int(sealed_seq),
                    ],
                )?;
                Ok(())
            })
            .map_err(CoreError::Internal)?;
            let _ = complete_job_attempt(
                meta,
                &JobMessage::Seal {
                    uid,
                    stream_id,
                    req_id: None,
                },
            );
            Ok(JobCommitRpcResp {
                committed: true,
                has_more,
                followup_alarm_ms: has_more.then(|| now_ms.saturating_add(1_000)),
            })
        }
        JobCommitRpcReq::CompleteOnly { job } => {
            complete_job_attempt(meta, &job)?;
            Ok(JobCommitRpcResp {
                committed: true,
                has_more: false,
                followup_alarm_ms: None,
            })
        }
        JobCommitRpcReq::ClearQuarantine { job } => {
            clear_job_quarantine(meta, &job)?;
            Ok(JobCommitRpcResp {
                committed: true,
                has_more: false,
                followup_alarm_ms: None,
            })
        }
    }
}

/// Executes `SweepGc` R2 deletions inside `QueueWorker` (outside `PikaDO`), returning
/// `(GcStats, succeeded_retired_ids)` to commit back to `PikaDO` via `/__internal/job-commit`.
pub async fn worker_execute_sweep_gc<O: Objects>(
    objs: &O,
    caps: &IsolateCaps,
    expired_intents: usize,
    due: Vec<RetiredObjectDto>,
) -> CoreResult<(GcStats, Vec<i64>)> {
    let _permit = caps.try_acquire(MemOpClass::QueueSweepGc)?;
    let retired_scanned = due.len();
    let mut succeeded_ids = Vec::new();
    let mut single_items: Vec<(i64, String)> = Vec::new();
    let mut objects_deleted = 0usize;
    let mut multiparts_aborted = 0usize;

    for row in due {
        if let Some(upload_id) = row.upload_id {
            match objs.abort_multipart(&row.key_or_prefix, &upload_id).await {
                Ok(()) | Err(ObjectsError::NotFound(_)) => {
                    multiparts_aborted += 1;
                    if row.is_prefix {
                        succeeded_ids.push(row.id);
                    } else {
                        single_items.push((row.id, row.key_or_prefix));
                    }
                }
                Err(_) => {}
            }
            continue;
        }
        if row.is_prefix {
            let mut cursor: Option<String> = None;
            let mut prefix_ok = true;
            loop {
                match objs
                    .list_page(&row.key_or_prefix, cursor.as_deref(), MAX_DELETE_BATCH_KEYS)
                    .await
                {
                    Ok(page) => {
                        if !page.keys.is_empty() {
                            let n = page.keys.len();
                            if objs.delete_batch(&page.keys).await.is_ok() {
                                objects_deleted += n;
                            } else {
                                prefix_ok = false;
                                break;
                            }
                        }
                        if page.next_cursor.is_none() {
                            break;
                        }
                        cursor = page.next_cursor;
                    }
                    Err(ObjectsError::NotFound(_)) => break,
                    Err(_) => {
                        prefix_ok = false;
                        break;
                    }
                }
            }
            if prefix_ok {
                succeeded_ids.push(row.id);
            }
        } else {
            single_items.push((row.id, row.key_or_prefix));
        }
    }

    for chunk in single_items.chunks(MAX_DELETE_BATCH_KEYS) {
        let keys: Vec<String> = chunk.iter().map(|(_, k)| k.clone()).collect();
        if objs.delete_batch(&keys).await.is_ok() {
            objects_deleted += keys.len();
            succeeded_ids.extend(chunk.iter().map(|(id, _)| *id));
        }
    }

    let stats = GcStats {
        expired_intents,
        retired_scanned,
        retired_deleted: succeeded_ids.len(),
        objects_deleted,
        multiparts_aborted,
    };
    Ok((stats, succeeded_ids))
}

/// Checks whether a request targets a bulk read route handled via streaming R2 in `EdgeWorker`.
pub fn is_bulk_read_subpath(rel_path: &str) -> bool {
    let sub = rel_path
        .strip_prefix("/api/v1")
        .or_else(|| rel_path.strip_prefix("/api/public/v1"))
        .or_else(|| rel_path.strip_prefix("/api/agent/v1"));
    let Some(sub) = sub else {
        return false;
    };
    if sub == "/search" {
        return true;
    }
    if let Some(rest) = sub.strip_prefix("/sessions/") {
        let mut segs = rest.splitn(2, '/');
        let sid = segs.next().unwrap_or("");
        if sid.is_empty() {
            return false;
        }
        return matches!(
            segs.next(),
            Some("entries" | "updates" | "turns" | "trace" | "export")
        ) || rest.contains("/entries/");
    }
    if let Some(run_id) = sub.strip_prefix("/herder/runs/") {
        return !run_id.is_empty() && !run_id.contains('/');
    }
    false
}

/// Checks whether a request targets a bulk ingest route handled directly in `EdgeWorker`.
pub fn is_bulk_ingest_route(method: &str, rel_path: &str) -> bool {
    (method == "PUT" && rel_path == "/api/ingest/v1/stage-line")
        || (method == "POST" && rel_path == "/api/ingest/v1/batch")
}

pub fn session_stream_key(session_id: &str) -> String {
    gc::session_stream_key(session_id)
}

pub fn validate_bulk_auth_config(cfg: &WorkerConfig, rel_path: &str) -> bool {
    if rel_path.starts_with("/api/public/v1") {
        cfg.public_enabled
    } else if rel_path.starts_with("/api/agent/v1") {
        cfg.agent_enabled
    } else {
        true
    }
}

/// Incremental SHA-256 hex digest helper for streaming `PUT /api/ingest/v1/stage-line` in `EdgeWorker`.
pub struct StreamingSha256(sha2::Sha256);

impl Default for StreamingSha256 {
    fn default() -> Self {
        Self::new()
    }
}

impl StreamingSha256 {
    pub fn new() -> Self {
        use sha2::Digest;
        Self(sha2::Sha256::new())
    }

    pub fn update(&mut self, bytes: &[u8]) {
        use sha2::Digest;
        self.0.update(bytes);
    }

    pub fn finish_hex(self) -> String {
        use sha2::Digest;
        hex::encode(self.0.finalize())
    }
}

/// Parses a URL query string into a key-value map (`url::form_urlencoded`).
pub fn parse_query_map(query: &str) -> HashMap<String, String> {
    url::form_urlencoded::parse(query.as_bytes())
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

/// In-memory `Meta` adapter backed by `IngestHeadsResp` so `EdgeWorker` runs `prepare_batch`
/// (including R2 overlap verification and R2 staging/overflow writes) completely outside `PikaDO`
/// while capturing any `object_intents` to forward to `/__internal/register-intents`.
pub struct IngestHeadsMeta {
    by_key: HashMap<String, IngestStreamHeadSnapshot>,
    by_id: HashMap<i64, String>,
    existing_docs: BTreeMap<String, String>,
    captured_intents: std::cell::RefCell<Vec<ObjectIntentDto>>,
}

impl IngestHeadsMeta {
    pub fn from_response(resp: IngestHeadsResp) -> Self {
        let mut by_key = HashMap::new();
        let mut by_id = HashMap::new();
        for s in resp.streams {
            if let Some(ref st) = s.stream {
                by_id.insert(st.id, s.key.clone());
            }
            by_key.insert(s.key.clone(), s);
        }
        Self {
            by_key,
            by_id,
            existing_docs: resp.existing_docs,
            captured_intents: std::cell::RefCell::new(Vec::new()),
        }
    }

    pub fn take_captured_intents(&self) -> Vec<ObjectIntentDto> {
        std::mem::take(&mut *self.captured_intents.borrow_mut())
    }
}

impl Meta for IngestHeadsMeta {
    fn read<F, R>(&self, f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> anyhow::Result<R>,
    {
        f(self)
    }

    fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> anyhow::Result<R>,
    {
        let mut tx = IngestHeadsMetaTx { parent: self };
        f(&mut tx)
    }
}

impl MetaRead for IngestHeadsMeta {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        if sql.contains("FROM deleted_streams")
            && let Some(SqlVal::Text(key)) = params.first()
        {
            if self.by_key.get(key).is_some_and(|s| s.deleted) {
                return Ok(vec![SqlRow(vec![SqlVal::Int(1)])]);
            }
            return Ok(Vec::new());
        }
        if sql.contains("FROM streams WHERE key = ?1")
            && let Some(SqlVal::Text(key)) = params.first()
        {
            if let Some(Some(st)) = self.by_key.get(key).map(|s| &s.stream) {
                return Ok(vec![SqlRow(vec![
                    SqlVal::Int(st.id),
                    SqlVal::Text(st.key.clone()),
                    SqlVal::Text(st.kind.clone()),
                    SqlVal::Text(st.device.clone()),
                    SqlVal::Int(st.length),
                    SqlVal::Int(st.sealed_len),
                    SqlVal::Int(st.line_count),
                    SqlVal::Int(st.sealed_seq),
                    st.meta.clone().into(),
                    SqlVal::Null,
                    SqlVal::Int(0),
                    SqlVal::Int(st.attempt_count),
                    st.quarantined_at.into(),
                ])]);
            }
            return Ok(Vec::new());
        }
        if sql.contains("FROM segments")
            && let Some(SqlVal::Int(sid)) = params.first()
        {
            let Some(key) = self.by_id.get(sid) else {
                return Ok(Vec::new());
            };
            let Some(snap) = self.by_key.get(key) else {
                return Ok(Vec::new());
            };
            let mut out = Vec::new();
            for seg in &snap.segments {
                out.push(SqlRow(vec![
                    SqlVal::Int(seg.stream_id),
                    SqlVal::Int(seg.start_off),
                    SqlVal::Int(seg.end_off),
                    SqlVal::Int(seg.start_seq),
                    SqlVal::Int(seg.end_seq),
                    SqlVal::Text(seg.object.clone()),
                    SqlVal::Text(seg.sidecar.clone()),
                    SqlVal::Int(i64::try_from(seg.pjl_bytes).unwrap_or(0)),
                    SqlVal::Int(i64::try_from(seg.pdx_bytes).unwrap_or(0)),
                ]));
            }
            return Ok(out);
        }
        if sql.contains("FROM documents")
            && let Some(SqlVal::Text(dk)) = params.first()
            && let Some(sha) = self.existing_docs.get(dk)
        {
            return Ok(vec![SqlRow(vec![SqlVal::Text(sha.clone())])]);
        }
        Ok(Vec::new())
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        Ok(self.query(sql, params)?.into_iter().next())
    }
}

struct IngestHeadsMetaTx<'a> {
    parent: &'a IngestHeadsMeta,
}

impl MetaRead for IngestHeadsMetaTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        self.parent.query(sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        self.parent.query_opt(sql, params)
    }
}

impl MetaTx for IngestHeadsMetaTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> anyhow::Result<usize> {
        if sql.contains("INTO object_intents") {
            let mut intents = self.parent.captured_intents.borrow_mut();
            for chunk in params.as_chunks::<3>().0 {
                if let (SqlVal::Text(key), upload_id_val, SqlVal::Int(expires_at)) =
                    (&chunk[0], &chunk[1], &chunk[2])
                {
                    let upload_id = match upload_id_val {
                        SqlVal::Text(s) => Some(s.clone()),
                        _ => None,
                    };
                    intents.push(ObjectIntentDto {
                        key: key.clone(),
                        upload_id,
                        expires_at: *expires_at,
                    });
                }
            }
            return Ok(params.len() / 3);
        }
        Ok(0)
    }

    fn execute_batch(&mut self, _sql: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireStagedLineRef {
    pub staged_key: String,
    pub raw_bytes: usize,
    pub sha256: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireIngestStream {
    pub key: String,
    pub kind: String,
    pub offset: u64,
    #[serde(default)]
    pub lines: Vec<String>,
    #[serde(default)]
    pub staged_lines: Vec<WireStagedLineRef>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub meta: Option<Value>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireIngestBatch {
    #[serde(default)]
    pub client: Option<Value>,
    #[serde(default)]
    pub streams: Vec<WireIngestStream>,
    #[serde(default)]
    pub documents: Vec<pika_core::ingest::DocumentBatch>,
}
