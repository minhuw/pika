//! ReadPin, SessionReadPlan, TailChunk split RPCs and EdgeWorker streaming session NDJSON reads.

use std::collections::HashMap;

use anyhow::anyhow;
use pika_core::catalog;
use pika_core::gc;
use pika_core::mem_cap::MemOpClass;
use pika_core::pjl::PjlFooter;
use pika_core::read_pin::{ReadPin, ReadPinMeta, ReadScope, acquire_read_pin};
use pika_core::sql_params;
use pika_core::traits::{Clock, Meta, MetaRead, MetaReadExt, Objects, QueryTag, SqlReadTagExt, ZstdCodec};
use pika_core::util::base64url_encode;
use pika_core::{CoreError, CoreResult, EngineConfig};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::platform::IsolateCaps;
use crate::read::{
    ReadError, TraceChildSnapshot, TracePlanSnapshot, collect_trace_plan_snapshot,
    load_session_summary_for_updates,
};

use super::DO_MAX_TAIL_CHUNK_RPC_BYTES;
use super::common::{decode_b64_bytes, downcast_core_err, exceeds_plan_rpc_cap};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPinRpcReq {
    pub stream_key: String,
    pub scope: ReadScope,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPinRpcResp {
    pub pin: ReadPin,
    pub device_name: Option<String>,
}

pub fn do_acquire_read_pin<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    req: &ReadPinRpcReq,
) -> CoreResult<ReadPinRpcResp> {
    let now_ms = clock.now_ms();
    let (mut pin, device_name) = meta
        .read(|r| {
            let rt = r.tagged(QueryTag::TraceMeta);
            let pin = acquire_read_pin(&rt, engine_cfg, &req.stream_key, req.scope, now_ms)?;
            let device_name = if let Some(sr) = catalog::get_stream_by_id(&rt, pin.stream_id)? {
                rt.query_scalar::<String>(
                    "SELECT name FROM nodes WHERE id = ?1 LIMIT 1",
                    sql_params!(&sr.device),
                )?
                .or(Some(sr.device))
            } else {
                None
            };
            Ok((pin, device_name))
        })
        .map_err(downcast_core_err)?;

    if pin
        .inline_tail
        .as_ref()
        .is_some_and(|b| b.len() > DO_MAX_TAIL_CHUNK_RPC_BYTES)
    {
        pin.inline_tail = None;
    }
    let mut resp = ReadPinRpcResp { pin, device_name };
    if exceeds_plan_rpc_cap(&resp) {
        resp.pin.inline_tail = None;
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
    pub pin: ReadPin,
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
        let mut priced_chunks = Vec::with_capacity(self.priced_chunks_b64.len());
        for (idx, b64) in self.priced_chunks_b64 {
            let bytes = decode_b64_bytes(&b64, "invalid priced_chunk b64")?;
            priced_chunks.push((idx, bytes));
        }
        Ok(TracePlanSnapshot {
            pin: self.pin,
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
    let mut snap = collect_trace_plan_snapshot(engine_cfg, meta, clock, &req.session_id, req.scope)?;
    if snap
        .pin
        .inline_tail
        .as_ref()
        .is_some_and(|b| b.len() > DO_MAX_TAIL_CHUNK_RPC_BYTES)
    {
        snap.pin.inline_tail = None;
    }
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
        pin: snap.pin,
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
    if exceeds_plan_rpc_cap(&resp) {
        resp.pin.inline_tail = None;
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
            sql_params!(stream_id, start_off_i64),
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
    .map_err(downcast_core_err)
}

/// Streams a pinned session's verbatim (Owner) or two-pass redacted (Public/Agent) NDJSON lines
/// directly in `EdgeWorker` using `PjlFrameCursor` without materializing `Vec<PjlLine>`.
#[allow(clippy::too_many_arguments)]
pub async fn worker_stream_session_ndjson<M: ReadPinMeta, O: Objects, Z: ZstdCodec, W: std::io::Write>(
    pin: &ReadPin,
    tail_cache: &M,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    footers: Option<&HashMap<String, PjlFooter>>,
    out: &mut W,
) -> CoreResult<usize> {
    // Every non-Owner scope (Public AND Agent) is session-scoped two-pass redacted, failing
    // closed with `ScopeLimitExceeded` (`RFC-009` §3.3); only Owner streams verbatim lines.
    let redact = pin.scope != ReadScope::Owner;
    let op = if redact {
        MemOpClass::EdgePublicTwoPassRead
    } else {
        MemOpClass::EdgePagedRead
    };
    let _permit = caps.try_acquire(op)?;
    if redact {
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

pub fn session_stream_key(session_id: &str) -> String {
    gc::session_stream_key(session_id)
}
