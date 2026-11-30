//! `entries`, `raw`, `image`, and `export` reads backed by `ReadPin` + `LocalObjects`.

use std::collections::HashMap;

use pika_core::catalog;
use pika_core::fold::{SessionLineFact, extract_line};
use pika_core::pdx::{PdxStreamKind, decode_pdx};
use pika_core::read_pin::{
    ReadScope, acquire_read_pin, omit_memory, read_pinned_lines, read_pinned_lines_with_footers,
    redact_entries_batch, redact_raw_line,
};
use pika_core::traits::{Meta, Objects};
use pika_core::{CoreError, EngineConfig, ObjectsError};
use serde::Serialize;
use serde_json::{Map, Value};

use super::stream_data::{resolve_seq_byte_range, resolve_seq_byte_range_with_footers};
use super::{Params, ApiReadResult};
use crate::meta::RusqliteMeta;
use crate::objects::LocalObjects;
use crate::runtime::{RealZstd, SystemClock};
use crate::util::{base64_decode, encode_path_segment, format_iso_ms, parse_json_lenient};

pub const ENTRY_LIMIT: i64 = 200;
pub const MAX_ENTRY_LIMIT: i64 = 1000;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub seq: i64,
    pub offset: i64,
    pub id: Option<String>,
    pub parent_id: Option<String>,
    #[serde(rename = "type")]
    pub ty: String,
    pub timestamp: Option<String>,
    pub raw: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
pub struct Entries {
    pub items: Vec<Entry>,
}

fn iso(ms: Option<i64>) -> Option<String> {
    ms.map(format_iso_ms)
}

fn image_type(mime: Option<&str>) -> &str {
    match mime {
        Some(m)
            if m.len() <= 64
                && m.strip_prefix("image/").is_some_and(|sub| {
                    !sub.is_empty() && sub.bytes().all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b))
                }) =>
        {
            m
        }
        _ => "application/octet-stream",
    }
}

fn for_each_image(v: &mut Value, next: &mut usize, f: &mut impl FnMut(usize, &mut Map<String, Value>)) {
    match v {
        Value::Object(obj) => {
            if obj.get("type").and_then(Value::as_str) == Some("image") && obj.get("data").is_some_and(Value::is_string)
            {
                f(*next, obj);
                *next += 1;
                return;
            }
            obj.values_mut().for_each(|value| for_each_image(value, next, f));
        }
        Value::Array(items) => items.iter_mut().for_each(|item| for_each_image(item, next, f)),
        _ => {}
    }
}

pub async fn list_scoped(
    cfg: &EngineConfig,
    meta: &RusqliteMeta,
    objs: &LocalObjects,
    prefix: &str,
    id: &str,
    p: &Params,
    images: Option<&str>,
    scope: ReadScope,
) -> ApiReadResult<Entries> {
    let limit = p.limit(ENTRY_LIMIT, MAX_ENTRY_LIMIT)? as usize;
    let from = p.int("from")?.unwrap_or(0);
    let to = p.int("to")?.unwrap_or(i64::MAX);
    if to < 0 || from > to {
        return Ok(Entries { items: Vec::new() });
    }
    let from_u64 = u64::try_from(from.max(0)).unwrap_or(0);
    let to_u64 = u64::try_from(to).unwrap_or(u64::MAX);

    let stream_key = format!("session:{id}");
    let now_ms = crate::util::now_ms();
    let pin = meta.read(|r| Ok(acquire_read_pin(r, cfg, &stream_key, scope, now_ms)?))?;

    let mut footers = HashMap::new();
    let Some((req_start_off, req_end_off)) =
        resolve_seq_byte_range_with_footers(&pin, meta, objs, from_u64, to_u64, limit, &mut footers)
            .await?
    else {
        return Ok(Entries { items: Vec::new() });
    };

    let lines = read_pinned_lines_with_footers(
        &pin,
        meta,
        objs,
        &RealZstd,
        &SystemClock,
        req_start_off,
        req_end_off,
        Some(&footers),
    )
    .await?;

    // Collect `request_id` for Owner scope from `.pdx` `ModelCalls` (for sealed lines) and `extract_line` (for tail).
    let mut request_ids: HashMap<u32, String> = HashMap::new();
    if scope == ReadScope::Owner {
        for seg in &pin.segments {
            let seg_start = u64::try_from(seg.start_off).unwrap_or(0);
            let seg_end = u64::try_from(seg.end_off).unwrap_or(0);
            if seg_end <= req_start_off || seg_start >= req_end_off {
                continue;
            }
            match objs.get_all(&seg.sidecar).await {
                Ok(bytes) => {
                    let pdx = decode_pdx(&RealZstd, &bytes)?;
                    for mc in pdx.model_calls {
                        if let Some(rid) = mc.request_id {
                            request_ids.insert(mc.seq, rid);
                        }
                    }
                }
                Err(ObjectsError::NotFound(_)) => {}
                Err(e) => return Err(CoreError::from(e).into()),
            }
        }
    }

    let mut extracted_meta = Vec::with_capacity(lines.len());
    for line in &lines {
        let s = std::str::from_utf8(&line.bytes)
            .map_err(|e| CoreError::BadRequest(format!("invalid utf8 line: {e}")))?;
        let ex = extract_line(PdxStreamKind::Session, line.seq, line.offset, s, cfg);
        let req_id = if scope == ReadScope::Owner {
            request_ids.get(&line.seq).cloned().or_else(|| match &ex.facts.payload {
                pika_core::fold::LineFactPayload::Session(SessionLineFact::Assistant { request_id, .. }) => {
                    request_id.clone()
                }
                _ => None,
            })
        } else {
            None
        };
        extracted_meta.push((line.seq, line.offset, ex.facts, req_id));
    }

    let batch_input: Vec<(u32, u64, &[u8], Option<&str>)> = lines
        .iter()
        .zip(extracted_meta.iter())
        .map(|(line, (_, _, _, req_id))| (line.seq, line.offset, line.bytes.as_slice(), req_id.as_deref()))
        .collect();

    let image_prefix =
        images.map(|ns| format!("{prefix}/api/{ns}/sessions/{}/entries", encode_path_segment(id)));
    let scrubbed = redact_entries_batch(
        &batch_input,
        scope,
        &pin.memory_calls,
        image_prefix.as_deref(),
    )?;

    let items = scrubbed
        .into_iter()
        .zip(extracted_meta.into_iter())
        .map(|(sc, (_, _, facts, _))| Entry {
            seq: i64::from(sc.seq),
            offset: i64::try_from(sc.offset).unwrap_or(i64::MAX),
            id: facts.entry_id,
            parent_id: facts.parent_id,
            ty: facts.entry_type,
            timestamp: iso(facts.ts),
            raw: sc.raw,
            request_id: sc.request_id,
            truncated: sc.truncated,
        })
        .collect();

    Ok(Entries { items })
}

pub async fn raw_scoped(
    cfg: &EngineConfig,
    meta: &RusqliteMeta,
    objs: &LocalObjects,
    id: &str,
    seq: i64,
    scope: ReadScope,
) -> ApiReadResult<String> {
    if seq < 0 {
        return Err(super::ApiReadError::NotFound);
    }
    let seq_u64 = seq as u64;
    let stream_key = format!("session:{id}");
    let now_ms = crate::util::now_ms();
    let pin = meta.read(|r| Ok(acquire_read_pin(r, cfg, &stream_key, scope, now_ms)?))?;

    let Some((req_start_off, req_end_off)) =
        resolve_seq_byte_range(&pin, meta, objs, seq_u64, seq_u64, 1).await?
    else {
        return Err(super::ApiReadError::NotFound);
    };

    let lines = read_pinned_lines(
        &pin,
        meta,
        objs,
        &RealZstd,
        &SystemClock,
        req_start_off,
        req_end_off,
    )
    .await?;

    let line = lines
        .into_iter()
        .find(|l| u64::from(l.seq) == seq_u64)
        .ok_or(super::ApiReadError::NotFound)?;
    let raw = String::from_utf8(line.bytes)
        .map_err(|e| CoreError::BadRequest(format!("invalid utf8 entry line: {e}")))?;

    if scope == ReadScope::Owner {
        Ok(raw)
    } else {
        Ok(redact_raw_line(&raw, &pin.memory_calls))
    }
}

pub async fn image_scoped(
    cfg: &EngineConfig,
    meta: &RusqliteMeta,
    objs: &LocalObjects,
    id: &str,
    seq: i64,
    index: usize,
    scope: ReadScope,
) -> ApiReadResult<(String, Vec<u8>)> {
    if seq < 0 {
        return Err(super::ApiReadError::NotFound);
    }
    let seq_u64 = seq as u64;
    let stream_key = format!("session:{id}");
    let now_ms = crate::util::now_ms();
    let pin = meta.read(|r| Ok(acquire_read_pin(r, cfg, &stream_key, scope, now_ms)?))?;

    let Some((req_start_off, req_end_off)) =
        resolve_seq_byte_range(&pin, meta, objs, seq_u64, seq_u64, 1).await?
    else {
        return Err(super::ApiReadError::NotFound);
    };

    let lines = read_pinned_lines(
        &pin,
        meta,
        objs,
        &RealZstd,
        &SystemClock,
        req_start_off,
        req_end_off,
    )
    .await?;

    let line = lines
        .into_iter()
        .find(|l| u64::from(l.seq) == seq_u64)
        .ok_or(super::ApiReadError::NotFound)?;
    let text = std::str::from_utf8(&line.bytes)
        .map_err(|e| CoreError::BadRequest(format!("invalid utf8 entry line: {e}")))?;
    let mut raw = parse_json_lenient(text).unwrap_or_else(|_| Value::String(text.to_owned()));
    if scope != ReadScope::Owner {
        omit_memory(&mut raw, &pin.memory_calls);
    }

    let mut found = None;
    for_each_image(&mut raw, &mut 0, &mut |i, image| {
        if i == index {
            found = Some((
                image_type(image.get("mimeType").and_then(Value::as_str)).to_owned(),
                image.get("data").and_then(Value::as_str).and_then(base64_decode),
            ));
        }
    });

    match found {
        Some((ct, Some(bytes))) => Ok((ct, bytes)),
        Some((_, None)) => Err(super::ApiReadError::Internal(anyhow::anyhow!(
            "image {index} of {id}/{seq} is not base64"
        ))),
        None => Err(super::ApiReadError::NotFound),
    }
}

/// Exports the full verbatim `.jsonl` bytes for a session or herder stream via `ReadPin`.
pub async fn export_stream_bytes(
    cfg: &EngineConfig,
    meta: &RusqliteMeta,
    objs: &LocalObjects,
    stream_key: &str,
) -> ApiReadResult<Vec<u8>> {
    let now_ms = crate::util::now_ms();
    let pin = meta.read(|r| {
        // Ensure stream exists in catalog
        let _ = catalog::get_stream_by_key(r, stream_key)?;
        Ok(acquire_read_pin(r, cfg, stream_key, ReadScope::Owner, now_ms)?)
    })?;
    let lines = read_pinned_lines(
        &pin,
        meta,
        objs,
        &RealZstd,
        &SystemClock,
        0,
        pin.snapshot_end_off,
    )
    .await?;
    let mut out = Vec::with_capacity(usize::try_from(pin.snapshot_end_off).unwrap_or(0));
    for line in lines {
        out.extend_from_slice(&line.bytes);
        out.push(b'\n');
    }
    Ok(out)
}
