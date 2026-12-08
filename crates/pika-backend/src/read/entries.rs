use std::collections::{BTreeSet, HashMap};

use pika_core::fold::{LineFactPayload, SessionLineFact, extract_line};
use pika_core::pdx::{PdxStreamKind, decode_pdx};
use pika_core::pjl_cursor::stream_pinned_lines;
use pika_core::read_pin::{
    ReadPin, ReadPinMeta, ReadScope, omit_memory, redact_entries_batch, redact_raw_line,
    stream_two_pass_redacted_session,
};
use pika_core::traits::{Clock, Meta, Objects, ZstdCodec};
use pika_core::util::{base64_decode, cut_chars, format_iso_ms, parse_json_lenient};
use pika_core::{CoreError, EngineConfig};
use serde_json::{Value, json};

use crate::platform::{IsolateCaps, MemOpClass};

use super::{
    MAX_TEXT_FIELD_CHARS, ReadError, acquire_read_permit, acquire_scope_read_permit,
    acquire_session_read_pin, map_mem_pool_err,
};

#[derive(Debug, Clone, Default)]
pub struct EntriesQuery {
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub after: Option<usize>,
    pub limit: usize,
    pub omit_memory: bool,
}

fn entries_seq_range(query: &EntriesQuery) -> Option<(i64, i64)> {
    let from = query
        .from
        .or_else(|| query.after.map(|a| a as i64))
        .unwrap_or(0);
    let to = query.to.unwrap_or(i64::MAX);
    if to < 0 || from > to {
        None
    } else {
        Some((from, to))
    }
}

fn truncate_value_strings(val: &mut Value, max_chars: usize, truncated_flag: &mut bool) {
    match val {
        Value::String(s) => {
            if s.chars().count() > max_chars {
                *s = cut_chars(s, max_chars).to_owned();
                *truncated_flag = true;
            }
        }
        Value::Array(arr) => {
            for item in arr.iter_mut() {
                truncate_value_strings(item, max_chars, truncated_flag);
            }
        }
        Value::Object(map) => {
            for (_, v) in map.iter_mut() {
                truncate_value_strings(v, max_chars, truncated_flag);
            }
        }
        _ => {}
    }
}

fn validate_image_mime(mime: Option<&str>) -> &str {
    match mime {
        Some(m)
            if m.len() <= 64
                && m.strip_prefix("image/").is_some_and(|sub| {
                    !sub.is_empty()
                        && sub
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b))
                }) =>
        {
            m
        }
        _ => "application/octet-stream",
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_entries<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    query: EntriesQuery,
    image_url_prefix: Option<&str>,
) -> Result<Value, ReadError> {
    if entries_seq_range(&query).is_none() {
        return Ok(json!({ "items": [] }));
    }
    let pin = acquire_session_read_pin(cfg, meta, clock, session_id, scope)?;
    handle_session_entries_with_pin(
        cfg,
        &pin,
        meta,
        objs,
        codec,
        clock,
        caps,
        scope,
        query,
        image_url_prefix,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_entries_with_pin<M: ReadPinMeta, O: Objects>(
    cfg: &EngineConfig,
    pin: &ReadPin,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    query: EntriesQuery,
    image_url_prefix: Option<&str>,
) -> Result<Value, ReadError> {
    let Some((from, to)) = entries_seq_range(&query) else {
        return Ok(json!({ "items": [] }));
    };
    let from_u32 = u32::try_from(from.max(0)).unwrap_or(u32::MAX);
    let limit = if query.limit == 0 {
        200
    } else {
        query.limit.clamp(1, 1000)
    };
    let page_to_u32 = u32::try_from(to)
        .unwrap_or(u32::MAX)
        .min(from_u32.saturating_add(u32::try_from(limit).unwrap_or(1000).saturating_sub(1)));

    let _permit = acquire_scope_read_permit(caps, scope)?;

    let mut filtered: Vec<pika_core::pjl::PjlLine> = Vec::with_capacity(limit.min(256));
    stream_pinned_lines(
        pin,
        meta,
        objs,
        codec,
        clock,
        Some((from_u32, page_to_u32)),
        None,
        None,
        |seq, offset, bytes| {
            if filtered.len() < limit && seq >= from_u32 && seq <= page_to_u32 {
                filtered.push(pika_core::pjl::PjlLine {
                    seq,
                    offset,
                    bytes: bytes.to_vec(),
                });
            }
            Ok(())
        },
    )
    .await
    .map_err(map_mem_pool_err)?;

    if filtered.is_empty() {
        return Ok(json!({ "items": [] }));
    }

    let mut request_ids: HashMap<u32, String> = HashMap::new();
    if scope == ReadScope::Owner {
        let min_off = filtered.first().map(|l| l.offset).unwrap_or(0);
        let max_off = filtered
            .last()
            .map(|l| l.offset.saturating_add(l.bytes.len() as u64 + 1))
            .unwrap_or(u64::MAX);
        for seg in &pin.segments {
            let seg_start = u64::try_from(seg.start_off).unwrap_or(0);
            let seg_end = u64::try_from(seg.end_off).unwrap_or(0);
            if seg_end <= min_off || seg_start >= max_off {
                continue;
            }
            if let Ok(pdx_bytes) = objs.get_all(&seg.sidecar).await
                && let Ok(pdx) = decode_pdx(codec, &pdx_bytes)
            {
                for mc in pdx.model_calls {
                    if let Some(rid) = mc.request_id {
                        request_ids.insert(mc.seq, rid);
                    }
                }
            }
        }
    }

    let mut extracted_meta = Vec::with_capacity(filtered.len());
    for l in &filtered {
        let s = String::from_utf8_lossy(&l.bytes);
        let ex = extract_line(PdxStreamKind::Session, l.seq, l.offset, &s, cfg);
        let req_id = if scope == ReadScope::Owner {
            request_ids.get(&l.seq).cloned().or_else(|| match &ex.facts.payload {
                LineFactPayload::Session(SessionLineFact::Assistant { request_id, .. }) => {
                    request_id.clone()
                }
                _ => None,
            })
        } else {
            None
        };
        extracted_meta.push((ex.facts, req_id));
    }

    let batch_input: Vec<(u32, u64, &[u8], Option<&str>)> = filtered
        .iter()
        .zip(extracted_meta.iter())
        .map(|(l, (_, req_id))| (l.seq, l.offset, l.bytes.as_slice(), req_id.as_deref()))
        .collect();
    let empty_mem = BTreeSet::new();
    let mem_set = if query.omit_memory || scope != ReadScope::Owner {
        &pin.memory_calls
    } else {
        &empty_mem
    };

    let scrubbed = redact_entries_batch(&batch_input, scope, mem_set, image_url_prefix)
        .map_err(|e| ReadError::from_err(anyhow::anyhow!("{e}")))?;

    let items: Vec<Value> = scrubbed
        .into_iter()
        .zip(extracted_meta)
        .map(|(e, (facts, _))| {
            let mut val = e.raw;
            if query.omit_memory && scope == ReadScope::Owner {
                omit_memory(&mut val, &pin.memory_calls);
            }
            let mut tr = e.truncated;
            truncate_value_strings(&mut val, MAX_TEXT_FIELD_CHARS, &mut tr);
            let mut item = json!({
                "seq": i64::from(e.seq),
                "offset": i64::try_from(e.offset).unwrap_or(i64::MAX),
                "id": facts.entry_id,
                "parentId": facts.parent_id,
                "type": facts.entry_type,
                "timestamp": facts.ts.map(format_iso_ms),
                "raw": val,
            });
            if let Some(rid) = e.request_id {
                item["requestId"] = json!(rid);
            }
            if tr {
                item["truncated"] = json!(true);
            }
            item
        })
        .collect();

    Ok(json!({ "items": items }))
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_raw<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    seq: i64,
    omit_memory_flag: bool,
) -> Result<String, ReadError> {
    let pin = acquire_session_read_pin(cfg, meta, clock, session_id, scope)?;
    handle_session_raw_with_pin(
        &pin,
        meta,
        objs,
        codec,
        clock,
        caps,
        scope,
        seq,
        omit_memory_flag,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_raw_with_pin<M: ReadPinMeta, O: Objects>(
    pin: &ReadPin,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    seq: i64,
    omit_memory_flag: bool,
) -> Result<String, ReadError> {
    let Ok(seq_u32) = u32::try_from(seq) else {
        return Err(ReadError::not_found());
    };
    let _permit = acquire_scope_read_permit(caps, scope)?;
    let mut found: Option<Vec<u8>> = None;
    stream_pinned_lines(
        pin,
        meta,
        objs,
        codec,
        clock,
        Some((seq_u32, seq_u32)),
        None,
        None,
        |line_seq, _off, bytes| {
            if line_seq == seq_u32 && found.is_none() {
                found = Some(bytes.to_vec());
            }
            Ok(())
        },
    )
    .await
    .map_err(map_mem_pool_err)?;
    let line_bytes = found.ok_or_else(ReadError::not_found)?;
    let raw_str = String::from_utf8(line_bytes)
        .map_err(|e| ReadError::from_err(anyhow::anyhow!("invalid utf8 entry line: {e}")))?;

    if scope == ReadScope::Owner {
        if !omit_memory_flag {
            return Ok(raw_str);
        }
        let strict = serde_json::from_str::<Value>(&raw_str);
        let unchanged_bytes = strict.is_ok() && !raw_str.contains(['\n', '\r']);
        let Ok(parsed) = strict.or_else(|_| parse_json_lenient(&raw_str)) else {
            return serde_json::to_string(&raw_str)
                .map_err(|_| ReadError::new(500, "internal_error"));
        };
        let mut value = parsed.clone();
        omit_memory(&mut value, &pin.memory_calls);
        if unchanged_bytes && value == parsed {
            Ok(raw_str)
        } else {
            serde_json::to_string(&value).map_err(|_| ReadError::new(500, "internal_error"))
        }
    } else {
        Ok(redact_raw_line(&raw_str, &pin.memory_calls))
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_image<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    seq_target: Option<i64>,
    block_index: usize,
) -> Result<(String, Vec<u8>), ReadError> {
    let pin = acquire_session_read_pin(cfg, meta, clock, session_id, scope)?;
    handle_session_image_with_pin(
        &pin,
        meta,
        objs,
        codec,
        clock,
        caps,
        scope,
        seq_target,
        block_index,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_image_with_pin<M: ReadPinMeta, O: Objects>(
    pin: &ReadPin,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    seq_target: Option<i64>,
    block_index: usize,
) -> Result<(String, Vec<u8>), ReadError> {
    let seq_bounds = match seq_target {
        Some(t) if t < 0 => return Err(ReadError::not_found()),
        Some(t) => {
            let Ok(u) = u32::try_from(t) else {
                return Err(ReadError::not_found());
            };
            Some((u, u))
        }
        None => None,
    };
    let _permit = acquire_read_permit(caps, MemOpClass::EdgePagedRead)?;
    let mut found_idx = 0usize;
    let mut result: Option<(String, Vec<u8>)> = None;
    stream_pinned_lines(
        pin,
        meta,
        objs,
        codec,
        clock,
        seq_bounds,
        None,
        None,
        |line_seq, _off, bytes| {
            if result.is_some() {
                return Ok(());
            }
            if let Some(target) = seq_target
                && i64::from(line_seq) != target
            {
                return Ok(());
            }
            let s = String::from_utf8_lossy(bytes);
            let Ok(mut val) = serde_json::from_str::<Value>(&s).or_else(|_| parse_json_lenient(&s))
            else {
                return Ok(());
            };
            if scope != ReadScope::Owner {
                omit_memory(&mut val, &pin.memory_calls);
            }
            if let Some((mime, data)) = extract_image_from_value(&val, block_index, &mut found_idx) {
                result = Some((validate_image_mime(Some(&mime)).to_owned(), data));
            }
            Ok(())
        },
    )
    .await
    .map_err(map_mem_pool_err)?;
    result.ok_or_else(ReadError::not_found)
}

fn extract_image_from_value(
    val: &Value,
    target_idx: usize,
    cur_idx: &mut usize,
) -> Option<(String, Vec<u8>)> {
    match val {
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("image") {
                let mime = map
                    .get("mimeType")
                    .or_else(|| map.get("media_type"))
                    .and_then(Value::as_str)
                    .unwrap_or("image/png")
                    .to_owned();
                let data = map
                    .get("data")
                    .or_else(|| map.get("source").and_then(|s| s.get("data")))
                    .and_then(Value::as_str);
                if let Some(b64) = data {
                    if *cur_idx == target_idx
                        && let Some(bytes) = base64_decode(b64)
                    {
                        return Some((mime, bytes));
                    }
                    *cur_idx += 1;
                }
            }
            for (_, v) in map {
                if let Some(res) = extract_image_from_value(v, target_idx, cur_idx) {
                    return Some(res);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                if let Some(res) = extract_image_from_value(item, target_idx, cur_idx) {
                    return Some(res);
                }
            }
        }
        _ => {}
    }
    None
}

/// Streams a session JSONL export frame-by-frame (`O(1 frame)` RAM) directly into `out`.
/// For `ReadScope::Public` / `ReadScope::Agent`, runs `stream_two_pass_redacted_session` with the
/// fail-closed `2 MiB` `Scope::discover` cap (`503` if exceeded).
#[allow(clippy::too_many_arguments)]
pub async fn stream_session_export<M: Meta, O: Objects, W: std::io::Write>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    out: &mut W,
) -> Result<(), ReadError> {
    let pin = acquire_session_read_pin(cfg, meta, clock, session_id, scope)?;
    let _permit = acquire_scope_read_permit(caps, scope)?;

    if scope == ReadScope::Owner {
        stream_pinned_lines(
            &pin,
            meta,
            objs,
            codec,
            clock,
            None,
            Some((0, pin.snapshot_end_off)),
            None,
            |_seq, _off, bytes| {
                out.write_all(bytes)
                    .map_err(|e| CoreError::Internal(e.into()))?;
                out.write_all(b"\n")
                    .map_err(|e| CoreError::Internal(e.into()))?;
                Ok(())
            },
        )
        .await
        .map_err(map_mem_pool_err)?;
        return Ok(());
    }

    stream_two_pass_redacted_session(
        &pin,
        meta,
        objs,
        codec,
        clock,
        None,
        None,
        out,
        |_seq, writer| {
            writer
                .write_all(b"\n")
                .map_err(|e| CoreError::Internal(e.into()))
        },
    )
    .await
    .map_err(map_mem_pool_err)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_export<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
) -> Result<Vec<u8>, ReadError> {
    let mut out = Vec::new();
    stream_session_export(cfg, meta, objs, codec, clock, caps, session_id, scope, &mut out).await?;
    Ok(out)
}
