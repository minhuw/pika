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
    self, IndexSegmentRow, ObjectIntentRow, RetiredObjectRow, SearchHotRow, SegmentRow, StreamRow,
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
use pika_core::seal::{
    MAX_SEAL_SLICE_BYTES, MAX_SEAL_SLICE_LINES, SealOutcome, seal_stream_with_budget,
};
use pika_core::search_index::codec::{PdcReader, PixReader};
use pika_core::search_index::ops::{
    flush_search_hot, merge_index_segments, plan_size_tiered_merges, purge_eligible_tombstones,
};
use pika_core::search_index::pipeline::{
    SearchRequestParams, begin_search, build_snippet, parse_search_request,
};
use pika_core::search_seam::{DocDraft, DocKey, SearchKind};
use pika_core::traits::{
    Clock, IdGen, MAX_DELETE_BATCH_KEYS, Meta, MetaRead, MetaTx, MultipartUploadedPart, ObjResult,
    ObjectListPage, Objects, ObjectsError, QueryTag, SqlReadTagExt, SqlRow, SqlTxTagExt, SqlVal,
    ZstdCodec,
};
use pika_core::util::{base64_decode, base64url_encode};
use pika_core::{CoreError, CoreResult, EngineConfig, index_triplet_keys};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::auth::{AuthError, WorkerConfig, authenticate_node_pkn, authenticate_owner};
use crate::handlers::DispatchEffects;
use crate::jobs::{
    JobAttemptDecision, JobMessage, begin_job_attempt, clear_job_quarantine, complete_job_attempt,
};
use crate::maintenance::{IDLE_FLUSH_HOT_MS, record_search_hot_activity};
use crate::platform::{DO_MAX_COMMIT_BATCH_BYTES, IsolateCaps};
use crate::read::{
    ReadError, TraceChildSnapshot, TracePlanSnapshot, collect_trace_plan_snapshot,
    load_session_summary_for_updates,
};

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
pub struct AuthOwnerReq {
    pub authorization: Option<String>,
    pub cookie: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthOwnerResp {
    pub ok: bool,
    pub interactive: bool,
}

/// Validates Owner authentication (`cookie` / `Bearer pko_` / `AuthMode::None`) inside `PikaDO`
/// so `EdgeWorker` can serve Owner bulk R2 reads (`entries`, `trace`, `export`, `search`)
/// without forwarding R2 I/O into `PikaDO`. Rejects `Bearer pkn_` with `403`.
pub fn do_auth_owner<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    clock: &dyn Clock,
    req: &AuthOwnerReq,
) -> Result<AuthOwnerResp, AuthError> {
    if let Some(auth) = req.authorization.as_deref()
        && let Some(tok) = auth
            .trim()
            .strip_prefix("Bearer ")
            .or_else(|| auth.trim().strip_prefix("bearer "))
        && tok.trim().starts_with("pkn_")
    {
        return Err(AuthError::new(403, "forbidden"));
    }
    let principal = authenticate_owner(
        meta,
        worker_cfg,
        clock,
        req.authorization.as_deref(),
        req.cookie.as_deref(),
        None,
    )?;
    Ok(AuthOwnerResp {
        ok: true,
        interactive: principal.is_interactive_session(),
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
    #[serde(default)]
    pub facts_b64: String,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fold_b64: Option<String>,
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
            fold_b64: s.fold.map(|b| base64url_encode(&b)),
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
                        facts_b64: base64url_encode(&tc.facts),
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
pub struct SessionReadPlanReq {
    pub session_id: String,
    pub scope: ReadScope,
    #[serde(default)]
    pub include_updates_summary: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatesSummaryDto {
    pub last_seq: i64,
    pub last_at: Option<String>,
    pub summary: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionReadPlanResp {
    pub pin: ReadPinDto,
    pub priced_chunks_b64: Vec<(i64, String)>,
    pub started_at: Option<i64>,
    pub last_at: Option<i64>,
    pub entry_count: i64,
    pub last_at_raw: i64,
    pub children: Vec<TraceChildSnapshot>,
    pub catalog_rev: u64,
    pub derived_gen_hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updates_summary: Option<UpdatesSummaryDto>,
}

impl SessionReadPlanResp {
    pub fn into_trace_plan(self) -> CoreResult<TracePlanSnapshot> {
        let pin = self.pin.into_pin()?;
        let mut priced_chunks = Vec::with_capacity(self.priced_chunks_b64.len());
        for (idx, b64) in self.priced_chunks_b64 {
            let bytes = base64_decode(&b64)
                .ok_or_else(|| CoreError::BadRequest("invalid priced_chunk b64".into()))?;
            priced_chunks.push((idx, bytes));
        }
        Ok(TracePlanSnapshot {
            pin,
            priced_chunks,
            started_at: self.started_at,
            last_at: self.last_at,
            entry_count: self.entry_count,
            last_at_raw: self.last_at_raw,
            children: self.children,
            catalog_rev: self.catalog_rev,
            derived_gen_hex: self.derived_gen_hex,
        })
    }
}

/// Collects a compact `< 128 KiB` session read plan (`ReadPin` + trace metadata + optional
/// `/updates` summary) inside `PikaDO` with ZERO R2 access so `EdgeWorker` can serve Owner,
/// Public, and Agent `entries`, `raw`, `image`, `updates`, `turns`, `trace`, and `export`
/// directly against R2 via `PjlFrameCursor` + `Response::from_stream`.
pub fn do_session_read_plan<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    req: &SessionReadPlanReq,
) -> Result<SessionReadPlanResp, ReadError> {
    let snap = collect_trace_plan_snapshot(engine_cfg, meta, clock, &req.session_id, req.scope)?;
    let updates_summary = if req.include_updates_summary {
        let (last_seq, last_at, summary) =
            load_session_summary_for_updates(meta, &req.session_id, req.scope)?;
        let summary_val = serde_json::to_value(summary)
            .map_err(|_| ReadError::new(500, "internal_error"))?;
        Some(UpdatesSummaryDto {
            last_seq,
            last_at,
            summary: summary_val,
        })
    } else {
        None
    };
    let mut resp = SessionReadPlanResp {
        pin: ReadPinDto::from_pin(snap.pin),
        priced_chunks_b64: snap
            .priced_chunks
            .into_iter()
            .map(|(i, b)| (i, base64url_encode(&b)))
            .collect(),
        started_at: snap.started_at,
        last_at: snap.last_at,
        entry_count: snap.entry_count,
        last_at_raw: snap.last_at_raw,
        children: snap.children,
        catalog_rev: snap.catalog_rev,
        derived_gen_hex: snap.derived_gen_hex,
        updates_summary,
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

impl IndexSegmentRowDto {
    pub fn into_row(self) -> CoreResult<IndexSegmentRow> {
        let min_key_vec = base64_decode(&self.min_key_b64)
            .ok_or_else(|| CoreError::BadRequest("invalid index_segment min_key_b64".into()))?;
        let min_key: [u8; 18] = min_key_vec
            .try_into()
            .map_err(|_| CoreError::BadRequest("invalid index_segment min_key len".into()))?;
        let max_key_vec = base64_decode(&self.max_key_b64)
            .ok_or_else(|| CoreError::BadRequest("invalid index_segment max_key_b64".into()))?;
        let max_key: [u8; 18] = max_key_vec
            .try_into()
            .map_err(|_| CoreError::BadRequest("invalid index_segment max_key len".into()))?;
        let sid_bitmap = base64_decode(&self.sid_bitmap_b64)
            .ok_or_else(|| CoreError::BadRequest("invalid index_segment sid_bitmap_b64".into()))?;
        Ok(IndexSegmentRow {
            id: self.id,
            byte_size: self.byte_size,
            pix_bytes: self.pix_bytes,
            ppos_bytes: self.ppos_bytes,
            pdc_bytes: self.pdc_bytes,
            min_key,
            max_key,
            docs: self.docs,
            tokens: self.tokens,
            sid_bitmap,
            rules_ver: self.rules_ver,
            built_gen: self.built_gen,
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHotRowDto {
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

impl From<SearchHotRow> for SearchHotRowDto {
    fn from(r: SearchHotRow) -> Self {
        Self {
            hot_seq: r.hot_seq,
            sid: r.sid,
            seq: r.seq,
            part: r.part,
            at_ms: r.at_ms,
            kind: r.kind,
            entry_id: r.entry_id,
            rules_ver: r.rules_ver,
            text_xxh3: r.text_xxh3,
            text: r.text,
        }
    }
}

impl From<SearchHotRowDto> for SearchHotRow {
    fn from(r: SearchHotRowDto) -> Self {
        Self {
            hot_seq: r.hot_seq,
            sid: r.sid,
            seq: r.seq,
            part: r.part,
            at_ms: r.at_ms,
            kind: r.kind,
            entry_id: r.entry_id,
            rules_ver: r.rules_ver,
            text_xxh3: r.text_xxh3,
            text: r.text,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum JobBeginRpcResp {
    /// Attempt >= 3: target quarantined in `PikaDO` + `telemetry_anomalies(job_quarantined)` recorded.
    Quarantined { target: String, attempts: i64 },
    /// Pure-SQLite job (`RepriceChunk` or no-op `FlushHot`/`CompactSplits`) completed inside `PikaDO`.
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
        start_hot_seq: i64,
        lease_gen: u64,
        max_docs: usize,
        rows: Vec<SearchHotRowDto>,
        has_more: bool,
    },
    /// `CompactSplits` work plan for `QueueWorker` R2 split merge.
    CompactSplits {
        attempt: i64,
        halved: bool,
        catalog_rev: u64,
        lease_gen: u64,
        max_fan_in: usize,
        merge_input_ids: Vec<String>,
        segments: Vec<IndexSegmentRowDto>,
        dead_upto: Vec<(u32, u32)>,
        dead_doc: Vec<(u32, u32, u16)>,
        has_more_groups: bool,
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
                        let expired = catalog::expire_intents_to_retired(&mut t, now_ms, now_ms)?;
                        let _ = catalog::sweep_expired_archived_project_rooms(
                            &mut t,
                            now_ms.saturating_sub(gc::ARCHIVED_PROJECT_ROOM_TTL_MS),
                        )?;
                        Ok(expired)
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
                                facts_b64: base64url_encode(&tc.facts),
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
            JobMessage::FlushHot { force_all, .. } => {
                let max_docs = if halved {
                    (engine_cfg.max_split_docs / 2).max(1)
                } else {
                    engine_cfg.max_split_docs.max(1)
                }
                .min(DO_MAX_SQL_LIMIT);
                let byte_budget = if *force_all {
                    512 * 1024
                } else {
                    engine_cfg.flush_hot_bytes.min(512 * 1024)
                };
                let (catalog_rev, start_hot_seq, lease_gen, rows, has_more) = meta
                    .read(|r| {
                        let rt = r.tagged(QueryTag::SearchFlush);
                        let rev = catalog::get_u64_setting(&rt, catalog::SETTING_CATALOG_REV)?
                            .unwrap_or(0);
                        let start_seq = i64::try_from(
                            catalog::get_u64_setting(&rt, catalog::SETTING_FLUSHED_HOT_SEQ)?
                                .unwrap_or(0),
                        )
                        .unwrap_or(0);
                        let lgen = catalog::get_u64_setting(&rt, catalog::SETTING_TOMBSTONE_GEN)?
                            .unwrap_or(0);
                        let hot_rows =
                            catalog::list_search_hot_after(&rt, start_seq, byte_budget, max_docs)?;
                        let last_seq = hot_rows.last().map(|r| r.hot_seq).unwrap_or(start_seq);
                        let more = !hot_rows.is_empty()
                            && rt
                                .query_opt(
                                    "SELECT 1 FROM search_hot WHERE hot_seq > ?1 LIMIT 1",
                                    &[SqlVal::Int(last_seq)],
                                )?
                                .is_some();
                        Ok((
                            rev,
                            start_seq,
                            lgen,
                            hot_rows.into_iter().map(SearchHotRowDto::from).collect::<Vec<_>>(),
                            more,
                        ))
                    })
                    .map_err(CoreError::Internal)?;
                if rows.is_empty() {
                    let _ = complete_job_attempt(meta, job);
                    return Ok(JobBeginRpcResp::CompletedInDo {
                        has_more: false,
                        summary: json!({ "flushedDocs": 0 }),
                    });
                }
                Ok(JobBeginRpcResp::FlushHot {
                    attempt,
                    halved,
                    catalog_rev,
                    start_hot_seq,
                    lease_gen,
                    max_docs,
                    rows,
                    has_more,
                })
            }
            JobMessage::CompactSplits { .. } => {
                let max_fan_in = if halved {
                    (engine_cfg.fan_in / 2).max(2)
                } else {
                    engine_cfg.fan_in.max(2)
                };
                let mut effective_cfg = engine_cfg.clone();
                effective_cfg.fan_in = max_fan_in;
                let (catalog_rev, lease_gen, merge_input_ids, segments, dead_upto, dead_doc, has_more_groups) =
                    meta.read(|r| {
                        let rt = r.tagged(QueryTag::SearchFlush);
                        let rev = catalog::get_u64_setting(&rt, catalog::SETTING_CATALOG_REV)?
                            .unwrap_or(0);
                        let lgen = catalog::get_u64_setting(&rt, catalog::SETTING_TOMBSTONE_GEN)?
                            .unwrap_or(0);
                        let groups = plan_size_tiered_merges(&effective_cfg, &rt, now_ms)
                            .map_err(anyhow::Error::new)?;
                        let merge_ids: Vec<String> = groups
                            .first()
                            .map(|g| g.iter().take(max_fan_in).cloned().collect())
                            .unwrap_or_default();
                        let has_more = groups.len() > 1;
                        let segs: Vec<IndexSegmentRowDto> = catalog::list_index_segments(&rt)?
                            .into_iter()
                            .take(DO_MAX_SQL_LIMIT)
                            .map(Into::into)
                            .collect();
                        let du: Vec<(u32, u32)> = catalog::list_dead_upto(&rt)?
                            .into_iter()
                            .take(DO_MAX_SQL_LIMIT)
                            .map(|d| (d.sid, d.upto_seq))
                            .collect();
                        let dd: Vec<(u32, u32, u16)> = catalog::list_dead_doc(&rt)?
                            .into_iter()
                            .take(DO_MAX_SQL_LIMIT)
                            .map(|d| (d.sid, d.seq, d.part))
                            .collect();
                        Ok((rev, lgen, merge_ids, segs, du, dd, has_more))
                    })
                    .map_err(CoreError::Internal)?;
                if merge_input_ids.is_empty() {
                    let purged = meta
                        .tx(|tx| {
                            let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                            purge_eligible_tombstones(&mut t, now_ms).map_err(anyhow::Error::new)
                        })
                        .map_err(CoreError::Internal)?;
                    let _ = complete_job_attempt(meta, job);
                    return Ok(JobBeginRpcResp::CompletedInDo {
                        has_more: false,
                        summary: json!({ "mergesRun": 0, "purgedTombstones": purged }),
                    });
                }
                Ok(JobBeginRpcResp::CompactSplits {
                    attempt,
                    halved,
                    catalog_rev,
                    lease_gen,
                    max_fan_in,
                    merge_input_ids,
                    segments,
                    dead_upto,
                    dead_doc,
                    has_more_groups,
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
    FlushHot {
        uid: String,
        start_hot_seq: i64,
        max_hot_seq: i64,
        segment: IndexSegmentRowDto,
        has_more: bool,
    },
    CompactSplits {
        uid: String,
        input_ids: Vec<String>,
        merged_segment: IndexSegmentRowDto,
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
        JobCommitRpcReq::FlushHot {
            uid,
            start_hot_seq,
            max_hot_seq,
            segment,
            has_more,
        } => {
            let seg_row = segment.into_row()?;
            let (pix_k, ppos_k, pdc_k) = index_triplet_keys(&uid, &seg_row.id);
            let committed = meta
                .tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                    let cur_flushed =
                        catalog::get_u64_setting(&t, catalog::SETTING_FLUSHED_HOT_SEQ)?
                            .unwrap_or(0);
                    if cur_flushed != u64::try_from(start_hot_seq).unwrap_or(u64::MAX) {
                        return Ok(false);
                    }
                    let _ = catalog::consume_unexpired_intents(
                        &mut t,
                        &[pix_k.clone(), ppos_k.clone(), pdc_k.clone()],
                        now_ms,
                    );
                    catalog::set_u64_setting(
                        &mut t,
                        catalog::SETTING_FLUSHED_HOT_SEQ,
                        u64::try_from(max_hot_seq).unwrap_or(0),
                    )?;
                    catalog::insert_index_segment(&mut t, &seg_row)?;
                    catalog::delete_search_hot_upto(&mut t, max_hot_seq)?;
                    catalog::bump_catalog_rev(&mut t)?;
                    let _ = purge_eligible_tombstones(&mut t, now_ms);
                    Ok(true)
                })
                .map_err(CoreError::Internal)?;
            if committed {
                let _ = complete_job_attempt(
                    meta,
                    &JobMessage::FlushHot {
                        uid,
                        force_all: false,
                        req_id: None,
                    },
                );
            }
            Ok(JobCommitRpcResp {
                committed,
                has_more,
                followup_alarm_ms: has_more.then(|| now_ms.saturating_add(1_000)),
            })
        }
        JobCommitRpcReq::CompactSplits {
            uid,
            input_ids,
            merged_segment,
            has_more,
        } => {
            let seg_row = merged_segment.into_row()?;
            let (out_pix, out_ppos, out_pdc) = index_triplet_keys(&uid, &seg_row.id);
            let delete_after = now_ms.saturating_add(engine_cfg.grace_delete_ms);
            let committed = meta
                .tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                    if catalog::count_index_segments_by_ids(&t, &input_ids)? != input_ids.len() {
                        return Ok(false);
                    }
                    let _ = catalog::consume_unexpired_intents(
                        &mut t,
                        &[out_pix.clone(), out_ppos.clone(), out_pdc.clone()],
                        now_ms,
                    );
                    catalog::delete_index_segments(&mut t, &input_ids)?;
                    catalog::insert_index_segment(&mut t, &seg_row)?;
                    for old_id in &input_ids {
                        let (pix_k, ppos_k, pdc_k) = index_triplet_keys(&uid, old_id);
                        for k in [pix_k, ppos_k, pdc_k] {
                            catalog::insert_retired_object(&mut t, &k, None, false, delete_after)?;
                        }
                    }
                    catalog::bump_catalog_rev(&mut t)?;
                    let _ = purge_eligible_tombstones(&mut t, now_ms);
                    Ok(true)
                })
                .map_err(CoreError::Internal)?;
            if committed {
                let _ = complete_job_attempt(
                    meta,
                    &JobMessage::CompactSplits { uid, req_id: None },
                );
            }
            Ok(JobCommitRpcResp {
                committed,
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

// ---------------------------------------------------------------------------
// QueueWorker R2-to-R2 Execution (`Seal`, `FlushHot`, `CompactSplits`)
// ---------------------------------------------------------------------------

struct SealQueueMeta {
    stream: StreamHeadDto,
    tail_chunks: Vec<(TailChunkMetaDto, Option<Vec<u8>>)>,
    prev_seg: Option<SegmentDto>,
    intents: std::cell::RefCell<BTreeMap<String, (Option<String>, i64)>>,
    captured_intents: std::cell::RefCell<Vec<ObjectIntentDto>>,
    captured_segment: std::cell::RefCell<Option<SegmentDto>>,
    captured_retired_staged: std::cell::RefCell<Vec<String>>,
    captured_max_chunk_seq: std::cell::RefCell<Option<i64>>,
    captured_sealed: std::cell::RefCell<Option<(i64, i64)>>,
}

impl Meta for SealQueueMeta {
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
        let mut tx = SealQueueMetaTx { parent: self };
        f(&mut tx)
    }
}

impl MetaRead for SealQueueMeta {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        if sql.contains("FROM streams WHERE id = ?1") {
            let fold_bytes = self
                .stream
                .fold_b64
                .as_deref()
                .and_then(base64_decode);
            return Ok(vec![SqlRow(vec![
                SqlVal::Int(self.stream.id),
                SqlVal::Text(self.stream.key.clone()),
                SqlVal::Text(self.stream.kind.clone()),
                SqlVal::Text(self.stream.device.clone()),
                SqlVal::Int(self.stream.length),
                SqlVal::Int(self.stream.sealed_len),
                SqlVal::Int(self.stream.line_count),
                SqlVal::Int(self.stream.sealed_seq),
                self.stream.meta.clone().into(),
                fold_bytes.into(),
                SqlVal::Int(self.stream.sealed_len),
                SqlVal::Int(self.stream.attempt_count),
                self.stream.quarantined_at.into(),
            ])]);
        }
        if sql.contains("MAX(chunk_seq)") && sql.contains("FROM tail_chunks") {
            let max_seq = self.tail_chunks.iter().map(|(tc, _)| tc.chunk_seq).max();
            return Ok(vec![SqlRow(vec![max_seq.into()])]);
        }
        if sql.contains("FROM tail_chunks") {
            let mut out = Vec::with_capacity(self.tail_chunks.len());
            for (tc, inline) in &self.tail_chunks {
                let line_idx = base64_decode(&tc.line_index_b64).unwrap_or_default();
                let facts = base64_decode(&tc.facts_b64).unwrap_or_default();
                out.push(SqlRow(vec![
                    SqlVal::Int(tc.stream_id),
                    SqlVal::Int(tc.chunk_seq),
                    SqlVal::Int(tc.start_off),
                    SqlVal::Int(tc.end_off),
                    inline.clone().into(),
                    tc.staged_object.clone().into(),
                    SqlVal::Int(i64::try_from(tc.staged_bytes).unwrap_or(0)),
                    SqlVal::Blob(line_idx),
                    SqlVal::Blob(facts),
                ]));
            }
            return Ok(out);
        }
        if sql.contains("FROM segments") {
            if let Some(ref seg) = self.prev_seg {
                return Ok(vec![SqlRow(vec![
                    SqlVal::Int(seg.stream_id),
                    SqlVal::Int(seg.start_off),
                    SqlVal::Int(seg.end_off),
                    SqlVal::Int(seg.start_seq),
                    SqlVal::Int(seg.end_seq),
                    SqlVal::Text(seg.object.clone()),
                    SqlVal::Text(seg.sidecar.clone()),
                    SqlVal::Int(i64::try_from(seg.pjl_bytes).unwrap_or(0)),
                    SqlVal::Int(i64::try_from(seg.pdx_bytes).unwrap_or(0)),
                ])]);
            }
            return Ok(Vec::new());
        }
        if sql.contains("COUNT(*)") && sql.contains("FROM object_intents") {
            let now_ms = match params.first() {
                Some(SqlVal::Int(v)) => *v,
                _ => 0,
            };
            let intents = self.intents.borrow();
            let cnt = params
                .iter()
                .skip(1)
                .filter(|p| {
                    if let SqlVal::Text(k) = p {
                        intents.get(k).is_some_and(|(_, exp)| *exp > now_ms)
                    } else {
                        false
                    }
                })
                .count();
            return Ok(vec![SqlRow(vec![SqlVal::Int(cnt as i64)])]);
        }
        Ok(Vec::new())
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        Ok(self.query(sql, params)?.into_iter().next())
    }
}

struct SealQueueMetaTx<'a> {
    parent: &'a SealQueueMeta,
}

impl MetaRead for SealQueueMetaTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        self.parent.query(sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        self.parent.query_opt(sql, params)
    }
}

impl MetaTx for SealQueueMetaTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> anyhow::Result<usize> {
        if sql.contains("INTO object_intents") {
            let mut map = self.parent.intents.borrow_mut();
            let mut list = self.parent.captured_intents.borrow_mut();
            for chunk in params.as_chunks::<3>().0 {
                if let (SqlVal::Text(key), up_val, SqlVal::Int(exp)) =
                    (&chunk[0], &chunk[1], &chunk[2])
                {
                    let upload_id = match up_val {
                        SqlVal::Text(s) => Some(s.clone()),
                        _ => None,
                    };
                    map.insert(key.clone(), (upload_id.clone(), *exp));
                    list.push(ObjectIntentDto {
                        key: key.clone(),
                        upload_id,
                        expires_at: *exp,
                    });
                }
            }
            return Ok(params.len() / 3);
        }
        if sql.contains("DELETE FROM object_intents") {
            let mut map = self.parent.intents.borrow_mut();
            let mut removed = 0usize;
            for p in params {
                if let SqlVal::Text(k) = p
                    && map.remove(k).is_some()
                {
                    removed += 1;
                }
            }
            return Ok(removed);
        }
        if sql.contains("INTO segments") && params.len() >= 9 {
            if let (
                SqlVal::Int(stream_id),
                SqlVal::Int(start_off),
                SqlVal::Int(end_off),
                SqlVal::Int(start_seq),
                SqlVal::Int(end_seq),
                SqlVal::Text(object),
                SqlVal::Text(sidecar),
                SqlVal::Int(pjl_bytes),
                SqlVal::Int(pdx_bytes),
            ) = (
                &params[0], &params[1], &params[2], &params[3], &params[4], &params[5], &params[6],
                &params[7], &params[8],
            ) {
                *self.parent.captured_segment.borrow_mut() = Some(SegmentDto {
                    stream_id: *stream_id,
                    start_off: *start_off,
                    end_off: *end_off,
                    start_seq: *start_seq,
                    end_seq: *end_seq,
                    object: object.clone(),
                    sidecar: sidecar.clone(),
                    pjl_bytes: (*pjl_bytes).max(0) as u64,
                    pdx_bytes: (*pdx_bytes).max(0) as u64,
                });
            }
            return Ok(1);
        }
        if sql.contains("DELETE FROM tail_chunks") && params.len() >= 2 {
            if let SqlVal::Int(max_seq) = params[1] {
                *self.parent.captured_max_chunk_seq.borrow_mut() = Some(max_seq);
            }
            return Ok(1);
        }
        if sql.contains("INTO retired_objects") {
            if let Some(SqlVal::Text(k)) = params.first() {
                self.parent
                    .captured_retired_staged
                    .borrow_mut()
                    .push(k.clone());
            }
            return Ok(1);
        }
        if sql.contains("UPDATE streams") && sql.contains("sealed_len") && params.len() >= 3 {
            if let (SqlVal::Int(sl), SqlVal::Int(ss)) = (&params[0], &params[1]) {
                *self.parent.captured_sealed.borrow_mut() = Some((*sl, *ss));
            }
            return Ok(1);
        }
        Ok(1)
    }

    fn execute_batch(&mut self, _sql: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

/// Executes `Seal` R2-to-R2 streaming upload (`.pjl` + `.pdx`) inside `QueueWorker` (outside `PikaDO`)
/// using `pika_core::seal::seal_stream_with_budget` and honoring `halved` on attempt 2.
#[allow(clippy::too_many_arguments)]
pub async fn worker_execute_seal<O: Objects>(
    engine_cfg: &EngineConfig,
    uid: &str,
    stream: StreamHeadDto,
    tail_chunks: Vec<(TailChunkMetaDto, Option<Vec<u8>>)>,
    prev_seg: Option<SegmentDto>,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
    halved: bool,
) -> CoreResult<(Vec<ObjectIntentDto>, Option<JobCommitRpcReq>)> {
    let _permit = caps.try_acquire(MemOpClass::QueueSealSlice)?;
    let stream_id = stream.id;
    let max_bytes = if halved {
        (MAX_SEAL_SLICE_BYTES / 2).max(1)
    } else {
        MAX_SEAL_SLICE_BYTES
    };
    let max_lines = if halved {
        (MAX_SEAL_SLICE_LINES / 2).max(1)
    } else {
        MAX_SEAL_SLICE_LINES
    };
    // Prevent double-halving inside seal_stream_with_budget when we already pass halved budget.
    let mut adj_stream = stream;
    if halved && adj_stream.attempt_count >= 2 {
        adj_stream.attempt_count = 1;
    }
    let chunk_seqs_all: Vec<i64> = tail_chunks.iter().map(|(tc, _)| tc.chunk_seq).collect();
    let seal_meta = SealQueueMeta {
        stream: adj_stream,
        tail_chunks,
        prev_seg,
        intents: std::cell::RefCell::new(BTreeMap::new()),
        captured_intents: std::cell::RefCell::new(Vec::new()),
        captured_segment: std::cell::RefCell::new(None),
        captured_retired_staged: std::cell::RefCell::new(Vec::new()),
        captured_max_chunk_seq: std::cell::RefCell::new(None),
        captured_sealed: std::cell::RefCell::new(None),
    };
    let outcome = seal_stream_with_budget(
        engine_cfg, uid, stream_id, &seal_meta, objs, codec, clock, id_gen, max_bytes, max_lines,
    )
    .await?;
    let intents = std::mem::take(&mut *seal_meta.captured_intents.borrow_mut());
    match outcome {
        SealOutcome::Sealed {
            end_off,
            end_seq,
            has_more,
            ..
        } => {
            let max_cseq = seal_meta
                .captured_max_chunk_seq
                .borrow()
                .unwrap_or(i64::MIN);
            let sealed_chunk_seqs: Vec<i64> = chunk_seqs_all
                .into_iter()
                .filter(|&s| s <= max_cseq)
                .collect();
            let seg = seal_meta.captured_segment.borrow_mut().take();
            let retired_staged_keys =
                std::mem::take(&mut *seal_meta.captured_retired_staged.borrow_mut());
            Ok((
                intents,
                Some(JobCommitRpcReq::Seal {
                    uid: uid.to_owned(),
                    stream_id,
                    segment: seg,
                    sealed_len: i64::try_from(end_off).unwrap_or(0),
                    sealed_seq: i64::from(end_seq),
                    sealed_chunk_seqs,
                    retired_staged_keys,
                    has_more,
                }),
            ))
        }
        SealOutcome::NothingToSeal => Ok((
            intents,
            Some(JobCommitRpcReq::CompleteOnly {
                job: JobMessage::Seal {
                    uid: uid.to_owned(),
                    stream_id,
                    req_id: None,
                },
            }),
        )),
        SealOutcome::RetryConcurrent => Ok((intents, None)),
    }
}

type FlushLeaseSlot = std::cell::RefCell<Option<(String, i64, i64, u64, i64)>>;

struct FlushHotQueueMeta {
    start_hot_seq: i64,
    lease_gen: u64,
    rows: Vec<SearchHotRow>,
    lease: FlushLeaseSlot,
    intents: std::cell::RefCell<BTreeMap<String, i64>>,
    captured_intents: std::cell::RefCell<Vec<ObjectIntentDto>>,
    captured_segment: std::cell::RefCell<Option<IndexSegmentRowDto>>,
    captured_max_hot_seq: std::cell::RefCell<Option<i64>>,
}

impl Meta for FlushHotQueueMeta {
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
        let mut tx = FlushHotQueueMetaTx { parent: self };
        f(&mut tx)
    }
}

impl MetaRead for FlushHotQueueMeta {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        if sql.contains("FROM settings WHERE key = ?1")
            && let Some(SqlVal::Text(k)) = params.first()
        {
            if k == catalog::SETTING_FLUSHED_HOT_SEQ {
                let bytes = (self.start_hot_seq.max(0) as u64).to_le_bytes().to_vec();
                return Ok(vec![SqlRow(vec![SqlVal::Blob(bytes)])]);
            }
            if k == catalog::SETTING_TOMBSTONE_GEN {
                let bytes = self.lease_gen.to_le_bytes().to_vec();
                return Ok(vec![SqlRow(vec![SqlVal::Blob(bytes)])]);
            }
            return Ok(Vec::new());
        }
        if sql.contains("FROM search_hot") {
            let after_seq = match params.first() {
                Some(SqlVal::Int(v)) => *v,
                _ => -1,
            };
            let mut out = Vec::new();
            for r in &self.rows {
                if r.hot_seq > after_seq {
                    out.push(SqlRow(vec![
                        SqlVal::Int(r.hot_seq),
                        SqlVal::Int(i64::from(r.sid)),
                        SqlVal::Int(i64::from(r.seq)),
                        SqlVal::Int(i64::from(r.part)),
                        SqlVal::Int(r.at_ms),
                        SqlVal::Int(i64::from(r.kind)),
                        r.entry_id.clone().into(),
                        SqlVal::Int(i64::from(r.rules_ver)),
                        SqlVal::Blob(r.text_xxh3.to_le_bytes().to_vec()),
                        SqlVal::Text(r.text.clone()),
                    ]));
                }
            }
            return Ok(out);
        }
        if sql.contains("FROM flush_leases") {
            let lease = self.lease.borrow();
            if sql.contains("WHERE lease_id = ?1") {
                if let (Some(SqlVal::Text(want)), Some((lid, s_seq, m_seq, lgen, exp))) =
                    (params.first(), lease.as_ref())
                    && want == lid
                {
                    return Ok(vec![SqlRow(vec![
                        SqlVal::Text(lid.clone()),
                        SqlVal::Text("flush".to_owned()),
                        SqlVal::Int(*s_seq),
                        SqlVal::Int(*m_seq),
                        SqlVal::Null,
                        SqlVal::Int(*lgen as i64),
                        SqlVal::Int(*exp),
                        SqlVal::Int(0),
                        SqlVal::Null,
                    ])]);
                }
                return Ok(Vec::new());
            }
            if lease.is_some() {
                return Ok(vec![SqlRow(vec![SqlVal::Int(1)])]);
            }
            return Ok(Vec::new());
        }
        if sql.contains("COUNT(*)") && sql.contains("FROM object_intents") {
            let now_ms = match params.first() {
                Some(SqlVal::Int(v)) => *v,
                _ => 0,
            };
            let intents = self.intents.borrow();
            let cnt = params
                .iter()
                .skip(1)
                .filter(|p| {
                    if let SqlVal::Text(k) = p {
                        intents.get(k).is_some_and(|exp| *exp > now_ms)
                    } else {
                        false
                    }
                })
                .count();
            return Ok(vec![SqlRow(vec![SqlVal::Int(cnt as i64)])]);
        }
        Ok(Vec::new())
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        Ok(self.query(sql, params)?.into_iter().next())
    }
}

struct FlushHotQueueMetaTx<'a> {
    parent: &'a FlushHotQueueMeta,
}

impl MetaRead for FlushHotQueueMetaTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        self.parent.query(sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        self.parent.query_opt(sql, params)
    }
}

impl MetaTx for FlushHotQueueMetaTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> anyhow::Result<usize> {
        if sql.contains("INTO flush_leases") && params.len() >= 5 {
            if let (
                SqlVal::Text(lid),
                SqlVal::Int(s_seq),
                SqlVal::Int(m_seq),
                SqlVal::Int(lgen),
                SqlVal::Int(exp),
            ) = (&params[0], &params[1], &params[2], &params[3], &params[4])
            {
                *self.parent.lease.borrow_mut() =
                    Some((lid.clone(), *s_seq, *m_seq, (*lgen).max(0) as u64, *exp));
                *self.parent.captured_max_hot_seq.borrow_mut() = Some(*m_seq);
            }
            return Ok(1);
        }
        if sql.contains("DELETE FROM flush_leases") && sql.contains("lease_id") {
            *self.parent.lease.borrow_mut() = None;
            return Ok(1);
        }
        if sql.contains("INTO object_intents") {
            let mut map = self.parent.intents.borrow_mut();
            let mut list = self.parent.captured_intents.borrow_mut();
            for chunk in params.as_chunks::<3>().0 {
                if let (SqlVal::Text(key), up_val, SqlVal::Int(exp)) =
                    (&chunk[0], &chunk[1], &chunk[2])
                {
                    let upload_id = match up_val {
                        SqlVal::Text(s) => Some(s.clone()),
                        _ => None,
                    };
                    map.insert(key.clone(), *exp);
                    list.push(ObjectIntentDto {
                        key: key.clone(),
                        upload_id,
                        expires_at: *exp,
                    });
                }
            }
            return Ok(params.len() / 3);
        }
        if sql.contains("DELETE FROM object_intents") {
            let mut map = self.parent.intents.borrow_mut();
            let mut removed = 0usize;
            for p in params {
                if let SqlVal::Text(k) = p
                    && map.remove(k).is_some()
                {
                    removed += 1;
                }
            }
            return Ok(removed);
        }
        if sql.contains("INTO index_segments") && params.len() >= 12 {
            if let (
                SqlVal::Text(id),
                SqlVal::Int(byte_size),
                SqlVal::Int(pix_bytes),
                SqlVal::Int(ppos_bytes),
                SqlVal::Int(pdc_bytes),
                SqlVal::Blob(min_key),
                SqlVal::Blob(max_key),
                SqlVal::Int(docs),
                SqlVal::Int(tokens),
                SqlVal::Blob(sid_bitmap),
                SqlVal::Int(rules_ver),
                SqlVal::Int(built_gen),
            ) = (
                &params[0], &params[1], &params[2], &params[3], &params[4], &params[5], &params[6],
                &params[7], &params[8], &params[9], &params[10], &params[11],
            ) {
                *self.parent.captured_segment.borrow_mut() = Some(IndexSegmentRowDto {
                    id: id.clone(),
                    byte_size: (*byte_size).max(0) as u64,
                    pix_bytes: (*pix_bytes).max(0) as u64,
                    ppos_bytes: (*ppos_bytes).max(0) as u64,
                    pdc_bytes: (*pdc_bytes).max(0) as u64,
                    min_key_b64: base64url_encode(min_key),
                    max_key_b64: base64url_encode(max_key),
                    docs: (*docs).max(0) as u32,
                    tokens: (*tokens).max(0) as u64,
                    sid_bitmap_b64: base64url_encode(sid_bitmap),
                    rules_ver: (*rules_ver).max(0) as u32,
                    built_gen: (*built_gen).max(0) as u64,
                });
            }
            return Ok(1);
        }
        Ok(1)
    }

    fn execute_batch(&mut self, _sql: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

/// Executes `FlushHot` (`.pix`/`.ppos`/`.pdc` upload to R2) inside `QueueWorker` (outside `PikaDO`)
/// using `pika_core::search_index::ops::flush_search_hot` and honoring `max_docs` (halved on attempt 2).
#[allow(clippy::too_many_arguments)]
pub async fn worker_execute_flush_hot<O: Objects>(
    engine_cfg: &EngineConfig,
    uid: &str,
    start_hot_seq: i64,
    lease_gen: u64,
    max_docs: usize,
    rows: Vec<SearchHotRowDto>,
    has_more: bool,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
) -> CoreResult<(Vec<ObjectIntentDto>, Option<JobCommitRpcReq>)> {
    let _permit = caps.try_acquire(MemOpClass::QueueFlushHot)?;
    if rows.is_empty() {
        return Ok((
            Vec::new(),
            Some(JobCommitRpcReq::CompleteOnly {
                job: JobMessage::FlushHot {
                    uid: uid.to_owned(),
                    force_all: false,
                    req_id: None,
                },
            }),
        ));
    }
    let mut cfg = engine_cfg.clone();
    cfg.max_split_docs = max_docs.max(1);
    let hot_rows: Vec<SearchHotRow> = rows.into_iter().map(Into::into).collect();
    let max_seq_fallback = hot_rows.last().map(|r| r.hot_seq).unwrap_or(start_hot_seq);
    let flush_meta = FlushHotQueueMeta {
        start_hot_seq,
        lease_gen,
        rows: hot_rows,
        lease: std::cell::RefCell::new(None),
        intents: std::cell::RefCell::new(BTreeMap::new()),
        captured_intents: std::cell::RefCell::new(Vec::new()),
        captured_segment: std::cell::RefCell::new(None),
        captured_max_hot_seq: std::cell::RefCell::new(None),
    };
    let built =
        flush_search_hot(&cfg, &flush_meta, objs, codec, clock, id_gen, uid, true).await?;
    let intents = std::mem::take(&mut *flush_meta.captured_intents.borrow_mut());
    if built.is_some()
        && let Some(segment) = flush_meta.captured_segment.borrow_mut().take()
    {
        let max_hot_seq = flush_meta
            .captured_max_hot_seq
            .borrow()
            .unwrap_or(max_seq_fallback);
        return Ok((
            intents,
            Some(JobCommitRpcReq::FlushHot {
                uid: uid.to_owned(),
                start_hot_seq,
                max_hot_seq,
                segment,
                has_more,
            }),
        ));
    }
    Ok((
        intents,
        Some(JobCommitRpcReq::CompleteOnly {
            job: JobMessage::FlushHot {
                uid: uid.to_owned(),
                force_all: false,
                req_id: None,
            },
        }),
    ))
}

struct CompactQueueMeta {
    lease_gen: u64,
    segments: Vec<IndexSegmentRow>,
    dead_upto: Vec<(u32, u32)>,
    dead_doc: Vec<(u32, u32, u16)>,
    lease: std::cell::RefCell<Option<(String, String, u64, i64)>>,
    intents: std::cell::RefCell<BTreeMap<String, i64>>,
    captured_intents: std::cell::RefCell<Vec<ObjectIntentDto>>,
    captured_segment: std::cell::RefCell<Option<IndexSegmentRowDto>>,
}

impl Meta for CompactQueueMeta {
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
        let mut tx = CompactQueueMetaTx { parent: self };
        f(&mut tx)
    }
}

impl MetaRead for CompactQueueMeta {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        if sql.contains("FROM settings WHERE key = ?1")
            && let Some(SqlVal::Text(k)) = params.first()
        {
            if k == catalog::SETTING_TOMBSTONE_GEN {
                let bytes = self.lease_gen.to_le_bytes().to_vec();
                return Ok(vec![SqlRow(vec![SqlVal::Blob(bytes)])]);
            }
            return Ok(Vec::new());
        }
        if sql.contains("COUNT(*)") && sql.contains("FROM index_segments") {
            let wanted: BTreeSet<&str> = params
                .iter()
                .filter_map(|p| match p {
                    SqlVal::Text(s) => Some(s.as_str()),
                    _ => None,
                })
                .collect();
            let cnt = self
                .segments
                .iter()
                .filter(|s| wanted.contains(s.id.as_str()))
                .count();
            return Ok(vec![SqlRow(vec![SqlVal::Int(cnt as i64)])]);
        }
        if sql.contains("FROM index_segments") {
            let mut out = Vec::with_capacity(self.segments.len());
            for s in &self.segments {
                out.push(SqlRow(vec![
                    SqlVal::Text(s.id.clone()),
                    SqlVal::Int(i64::try_from(s.byte_size).unwrap_or(0)),
                    SqlVal::Int(i64::try_from(s.pix_bytes).unwrap_or(0)),
                    SqlVal::Int(i64::try_from(s.ppos_bytes).unwrap_or(0)),
                    SqlVal::Int(i64::try_from(s.pdc_bytes).unwrap_or(0)),
                    SqlVal::Blob(s.min_key.to_vec()),
                    SqlVal::Blob(s.max_key.to_vec()),
                    SqlVal::Int(i64::from(s.docs)),
                    SqlVal::Int(i64::try_from(s.tokens).unwrap_or(0)),
                    SqlVal::Blob(s.sid_bitmap.clone()),
                    SqlVal::Int(i64::from(s.rules_ver)),
                    SqlVal::Int(i64::try_from(s.built_gen).unwrap_or(0)),
                ]));
            }
            return Ok(out);
        }
        if sql.contains("FROM index_dead_upto") {
            return Ok(self
                .dead_upto
                .iter()
                .map(|&(sid, upto)| {
                    SqlRow(vec![
                        SqlVal::Int(i64::from(sid)),
                        SqlVal::Int(i64::from(upto)),
                        SqlVal::Int(self.lease_gen as i64),
                        SqlVal::Int(0),
                    ])
                })
                .collect());
        }
        if sql.contains("FROM index_dead_doc") {
            return Ok(self
                .dead_doc
                .iter()
                .map(|&(sid, seq, part)| {
                    SqlRow(vec![
                        SqlVal::Int(i64::from(sid)),
                        SqlVal::Int(i64::from(seq)),
                        SqlVal::Int(i64::from(part)),
                        SqlVal::Int(self.lease_gen as i64),
                        SqlVal::Int(0),
                    ])
                })
                .collect());
        }
        if sql.contains("FROM flush_leases") {
            let lease = self.lease.borrow();
            if sql.contains("WHERE lease_id = ?1") {
                if let (Some(SqlVal::Text(want)), Some((lid, ids_json, lgen, exp))) =
                    (params.first(), lease.as_ref())
                    && want == lid
                {
                    return Ok(vec![SqlRow(vec![
                        SqlVal::Text(lid.clone()),
                        SqlVal::Text("merge".to_owned()),
                        SqlVal::Null,
                        SqlVal::Null,
                        SqlVal::Text(ids_json.clone()),
                        SqlVal::Int(*lgen as i64),
                        SqlVal::Int(*exp),
                        SqlVal::Int(0),
                        SqlVal::Null,
                    ])]);
                }
                return Ok(Vec::new());
            }
            return Ok(Vec::new());
        }
        if sql.contains("COUNT(*)") && sql.contains("FROM object_intents") {
            let now_ms = match params.first() {
                Some(SqlVal::Int(v)) => *v,
                _ => 0,
            };
            let intents = self.intents.borrow();
            let cnt = params
                .iter()
                .skip(1)
                .filter(|p| {
                    if let SqlVal::Text(k) = p {
                        intents.get(k).is_some_and(|exp| *exp > now_ms)
                    } else {
                        false
                    }
                })
                .count();
            return Ok(vec![SqlRow(vec![SqlVal::Int(cnt as i64)])]);
        }
        Ok(Vec::new())
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        Ok(self.query(sql, params)?.into_iter().next())
    }
}

struct CompactQueueMetaTx<'a> {
    parent: &'a CompactQueueMeta,
}

impl MetaRead for CompactQueueMetaTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        self.parent.query(sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        self.parent.query_opt(sql, params)
    }
}

impl MetaTx for CompactQueueMetaTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> anyhow::Result<usize> {
        if sql.contains("INTO flush_leases") && params.len() >= 4 {
            if let (SqlVal::Text(lid), SqlVal::Text(ids_json), SqlVal::Int(lgen), SqlVal::Int(exp)) =
                (&params[0], &params[1], &params[2], &params[3])
            {
                *self.parent.lease.borrow_mut() =
                    Some((lid.clone(), ids_json.clone(), (*lgen).max(0) as u64, *exp));
            }
            return Ok(1);
        }
        if sql.contains("DELETE FROM flush_leases") && sql.contains("lease_id") {
            *self.parent.lease.borrow_mut() = None;
            return Ok(1);
        }
        if sql.contains("INTO object_intents") {
            let mut map = self.parent.intents.borrow_mut();
            let mut list = self.parent.captured_intents.borrow_mut();
            for chunk in params.as_chunks::<3>().0 {
                if let (SqlVal::Text(key), up_val, SqlVal::Int(exp)) =
                    (&chunk[0], &chunk[1], &chunk[2])
                {
                    let upload_id = match up_val {
                        SqlVal::Text(s) => Some(s.clone()),
                        _ => None,
                    };
                    map.insert(key.clone(), *exp);
                    list.push(ObjectIntentDto {
                        key: key.clone(),
                        upload_id,
                        expires_at: *exp,
                    });
                }
            }
            return Ok(params.len() / 3);
        }
        if sql.contains("DELETE FROM object_intents") {
            let mut map = self.parent.intents.borrow_mut();
            let mut removed = 0usize;
            for p in params {
                if let SqlVal::Text(k) = p
                    && map.remove(k).is_some()
                {
                    removed += 1;
                }
            }
            return Ok(removed);
        }
        if sql.contains("INTO index_segments") && params.len() >= 12 {
            if let (
                SqlVal::Text(id),
                SqlVal::Int(byte_size),
                SqlVal::Int(pix_bytes),
                SqlVal::Int(ppos_bytes),
                SqlVal::Int(pdc_bytes),
                SqlVal::Blob(min_key),
                SqlVal::Blob(max_key),
                SqlVal::Int(docs),
                SqlVal::Int(tokens),
                SqlVal::Blob(sid_bitmap),
                SqlVal::Int(rules_ver),
                SqlVal::Int(built_gen),
            ) = (
                &params[0], &params[1], &params[2], &params[3], &params[4], &params[5], &params[6],
                &params[7], &params[8], &params[9], &params[10], &params[11],
            ) {
                *self.parent.captured_segment.borrow_mut() = Some(IndexSegmentRowDto {
                    id: id.clone(),
                    byte_size: (*byte_size).max(0) as u64,
                    pix_bytes: (*pix_bytes).max(0) as u64,
                    ppos_bytes: (*ppos_bytes).max(0) as u64,
                    pdc_bytes: (*pdc_bytes).max(0) as u64,
                    min_key_b64: base64url_encode(min_key),
                    max_key_b64: base64url_encode(max_key),
                    docs: (*docs).max(0) as u32,
                    tokens: (*tokens).max(0) as u64,
                    sid_bitmap_b64: base64url_encode(sid_bitmap),
                    rules_ver: (*rules_ver).max(0) as u32,
                    built_gen: (*built_gen).max(0) as u64,
                });
            }
            return Ok(1);
        }
        Ok(1)
    }

    fn execute_batch(&mut self, _sql: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

/// Executes `CompactSplits` k-way R2-to-R2 streaming merge inside `QueueWorker` (outside `PikaDO`)
/// using `pika_core::search_index::ops::merge_index_segments` and honoring `max_fan_in` (halved on attempt 2).
#[allow(clippy::too_many_arguments)]
pub async fn worker_execute_compact_splits<O: Objects>(
    engine_cfg: &EngineConfig,
    uid: &str,
    lease_gen: u64,
    merge_input_ids: Vec<String>,
    segments: Vec<IndexSegmentRowDto>,
    dead_upto: Vec<(u32, u32)>,
    dead_doc: Vec<(u32, u32, u16)>,
    has_more_groups: bool,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
) -> CoreResult<(Vec<ObjectIntentDto>, Option<JobCommitRpcReq>)> {
    let _permit = caps.try_acquire(MemOpClass::QueueCompactSplits)?;
    if merge_input_ids.is_empty() {
        return Ok((
            Vec::new(),
            Some(JobCommitRpcReq::CompleteOnly {
                job: JobMessage::CompactSplits {
                    uid: uid.to_owned(),
                    req_id: None,
                },
            }),
        ));
    }
    let mut seg_rows = Vec::with_capacity(segments.len());
    for s in segments {
        seg_rows.push(s.into_row()?);
    }
    let compact_meta = CompactQueueMeta {
        lease_gen,
        segments: seg_rows,
        dead_upto,
        dead_doc,
        lease: std::cell::RefCell::new(None),
        intents: std::cell::RefCell::new(BTreeMap::new()),
        captured_intents: std::cell::RefCell::new(Vec::new()),
        captured_segment: std::cell::RefCell::new(None),
    };
    let merged = merge_index_segments(
        engine_cfg,
        &compact_meta,
        objs,
        codec,
        clock,
        id_gen,
        uid,
        &merge_input_ids,
    )
    .await?;
    let intents = std::mem::take(&mut *compact_meta.captured_intents.borrow_mut());
    if merged.is_some()
        && let Some(merged_segment) = compact_meta.captured_segment.borrow_mut().take()
    {
        return Ok((
            intents,
            Some(JobCommitRpcReq::CompactSplits {
                uid: uid.to_owned(),
                input_ids: merge_input_ids,
                merged_segment,
                has_more: has_more_groups,
            }),
        ));
    }
    Ok((
        intents,
        Some(JobCommitRpcReq::CompleteOnly {
            job: JobMessage::CompactSplits {
                uid: uid.to_owned(),
                req_id: None,
            },
        }),
    ))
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
