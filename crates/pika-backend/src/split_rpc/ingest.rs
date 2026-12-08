//! Ingest split RPCs (`/__internal/ingest-heads`, `/__internal/commit-batch`), EdgeWorker
//! `IngestHeadsMeta` adapter, wire batch DTOs, and streaming SHA-256 helper.

use std::collections::{BTreeMap, HashMap};

use pika_core::catalog;
use pika_core::fold::{ExtractedLine, ExtractedToolCall, TailLineFacts};
use pika_core::ingest::{
    BatchResponse, CommitOutcome, PreparedBatch, PreparedChunk, PreparedDocument, PreparedStream,
    VerifiedSealedOverlap, commit_batch_tx,
};
use pika_core::pdx::PdxStreamKind;
use pika_core::pjl::LineIndexEntry;
use pika_core::pricing::PriceTable;
use pika_core::search_seam::{DocDraft, SearchKind};
use pika_core::sql_params;
use pika_core::traits::{
    Clock, Meta, MetaRead, MetaReadExt, MetaTx, QueryTag, SqlReadTagExt, SqlRow, SqlTxTagExt,
    SqlVal, ZstdCodec,
};
use pika_core::util::base64url_encode;
use pika_core::{CoreError, CoreResult, EngineConfig};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::handlers::DispatchEffects;
use crate::jobs::JobMessage;
use crate::maintenance::{IDLE_FLUSH_HOT_MS, record_search_hot_activity};
use crate::platform::{DO_MAX_COMMIT_BATCH_BYTES, IsolateCaps};

use super::DO_MAX_SQL_LIMIT;
use super::common::{
    IntentStore, ObjectIntentDto, SegmentDto, StreamHeadDto, TailChunkMetaDto, decode_b64_array,
    decode_b64_bytes, impl_bi_from, impl_in_memory_meta,
};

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
                    .map(Into::into)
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
            if let Some(sha) = rt.query_scalar::<String>(
                "SELECT sha256 FROM documents WHERE key = ?1 LIMIT 1",
                sql_params!(dk),
            )? {
                existing_docs.insert(dk.clone(), sha);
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

impl_bi_from!(ExtractedToolCall, ExtractedToolCallDto {
    call_id, name, arguments, part, is_memory,
});
impl_bi_from!(PreparedDocument, PreparedDocumentDto {
    key, kind, run_id, inline_content, object_key, object_bytes, sha256,
});
impl_bi_from!(VerifiedSealedOverlap, VerifiedSealedOverlapDto {
    stream_key, sealed_len, segment_objects,
});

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
                                .map(Into::into)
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
            documents: pb.documents.into_iter().map(Into::into).collect(),
            verified_overlaps: pb.verified_overlaps.into_iter().map(Into::into).collect(),
            staged_intent_keys: pb.staged_intent_keys,
            tool_call_part_overflows: pb.tool_call_part_overflows,
        }
    }

    pub fn into_prepared(self) -> CoreResult<PreparedBatch> {
        let mut streams = Vec::with_capacity(self.streams.len());
        for s in self.streams {
            let mut lines = Vec::with_capacity(s.lines.len());
            for l in s.lines {
                let drafts = l
                    .doc_drafts
                    .into_iter()
                    .map(|d| {
                        Ok(DocDraft {
                            part: d.part,
                            call_id: d.call_id,
                            kind: search_kind_from_u8(d.kind)?,
                            entry_id: d.entry_id,
                            ts_ms: d.ts_ms,
                            text_xxh3: d.text_xxh3,
                            scrubbed_text: d.scrubbed_text,
                        })
                    })
                    .collect::<CoreResult<Vec<_>>>()?;
                lines.push(ExtractedLine {
                    facts: l.facts,
                    assistant_tool_calls: l
                        .assistant_tool_calls
                        .into_iter()
                        .map(Into::into)
                        .collect(),
                    doc_drafts: drafts,
                    tool_call_part_overflows: l.tool_call_part_overflows,
                });
            }
            let mut chunks = Vec::with_capacity(s.chunks.len());
            for c in s.chunks {
                let inline_bytes = c
                    .inline_bytes_b64
                    .as_deref()
                    .map(|b| decode_b64_bytes(b, "invalid inline_bytes b64"))
                    .transpose()?;
                let line_entries = c
                    .line_entries
                    .into_iter()
                    .map(|e| {
                        Ok(LineIndexEntry {
                            line_len: e.line_len,
                            sha256_128: decode_b64_array(
                                &e.sha256_128_b64,
                                "invalid sha256_128 b64",
                                "sha256_128 must be 16 bytes",
                            )?,
                        })
                    })
                    .collect::<CoreResult<Vec<_>>>()?;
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
            documents: self.documents.into_iter().map(Into::into).collect(),
            verified_overlaps: self
                .verified_overlaps
                .into_iter()
                .map(Into::into)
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

/// In-memory `Meta` adapter backed by `IngestHeadsResp` so `EdgeWorker` runs `prepare_batch`
/// (including R2 overlap verification and R2 staging/overflow writes) completely outside `PikaDO`
/// while capturing any `object_intents` to forward to `/__internal/register-intents`.
pub struct IngestHeadsMeta {
    by_key: HashMap<String, IngestStreamHeadSnapshot>,
    by_id: HashMap<i64, String>,
    existing_docs: BTreeMap<String, String>,
    intents: IntentStore,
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
            intents: IntentStore::default(),
        }
    }

    pub fn take_captured_intents(&self) -> Vec<ObjectIntentDto> {
        self.intents.take_captured()
    }
}

impl_in_memory_meta!(IngestHeadsMeta => IngestHeadsMetaTx);

impl MetaRead for IngestHeadsMeta {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        if sql.contains("FROM deleted_streams")
            && let Some(SqlVal::Text(key)) = params.first()
        {
            return Ok(self
                .by_key
                .get(key)
                .is_some_and(|s| s.deleted)
                .then(|| SqlRow(vec![SqlVal::Int(1)]))
                .into_iter()
                .collect());
        }
        if sql.contains("FROM streams WHERE key = ?1")
            && let Some(SqlVal::Text(key)) = params.first()
        {
            return Ok(self
                .by_key
                .get(key)
                .and_then(|s| s.stream.as_ref())
                .map(|st| st.to_sql_row(None, 0))
                .into_iter()
                .collect());
        }
        if sql.contains("FROM segments")
            && let Some(SqlVal::Int(sid)) = params.first()
            && let Some(snap) = self.by_id.get(sid).and_then(|k| self.by_key.get(k))
        {
            return Ok(snap.segments.iter().map(SegmentDto::to_sql_row).collect());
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

impl MetaTx for IngestHeadsMetaTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> anyhow::Result<usize> {
        if sql.contains("INTO object_intents") {
            return Ok(self.parent.intents.insert_from_params(params));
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
