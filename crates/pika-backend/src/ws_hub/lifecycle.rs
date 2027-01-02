use std::borrow::Cow;
use std::collections::BTreeMap;

use pika_core::catalog::{
    AgentQuestionEventParams, AttentionItemRow, BotUsagePricingStatus, CloudAgentEventUsageInput,
    IncidentAttentionParams, IngestCloudAgentEventParams, arbitrate_node_online_waits_tx,
    auto_resolve_open_attention_tx,
    compute_bot_pause_drain_status, delete_node_channels_for_conn, get_blob_setting,
    ingest_cloud_agent_event_tx, list_all_bot_min_epochs, list_pending_node_deletes,
    mark_relay_conn_offline, open_or_coalesce_incident_attention_tx, record_node_bot_epoch_ack_tx,
};
use pika_core::sql_params;
use pika_core::traits::{Clock, IdGen, Meta, MetaReadExt, MetaTx};
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{Value, json};

use super::cloud_agent::commit_late_or_pending_cloud_agent_res_tx;
use super::helpers::{delete_conn_ephemeral_tx, extract_raw_host, send_json};
use super::nodes::{
    broadcast_attention_item, broadcast_nodes_to_browsers, broadcast_nodes_to_browsers_excluding,
    build_cloud_browser_initial_frames, build_node_browser_initial_frames, handle_node_frame_raw,
    handle_node_ws_frame, list_connected_control_node_ids, replace_node_sockets,
    update_node_hello_tx,
};
use super::relay::handle_relay_ws_frame;
use super::{
    CAP_CLOUD_AGENT_V1, CLOUD_AGENT_MAX_FRAME_BYTES, LAST_SEEN_REFRESH_MS, NODE_MAX_FRAME_BYTES,
    RELAY_MAX_FRAME_BYTES, WS_CLOSE_ATTACHMENT_LOST, WS_CLOSE_BAD_FRAME, WS_CLOSE_POLICY,
    WS_CLOSE_UNAUTHORIZED, WsAttachment, WsKind, WsTransport,
};

pub fn close_conns_by_tag<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    tag: &str,
    code: u16,
    reason: &str,
) -> usize {
    let matches = transport.list_conns_with_tag(tag);
    let mut closed = 0usize;
    for (conn_id, _att) in &matches {
        transport.close_conn(conn_id, code, reason);
        let _ = meta.tx(|tx| delete_conn_ephemeral_tx(tx, conn_id));
        closed += 1;
    }
    closed
}

fn refresh_ws_last_seen_db<M: Meta>(
    meta: &M,
    att: &WsAttachment,
    now: i64,
    prev_last_seen: i64,
    force: bool,
) -> anyhow::Result<()> {
    if !att.hello_done || (!force && now - prev_last_seen < LAST_SEEN_REFRESH_MS) {
        return Ok(());
    }
    meta.tx(|tx| {
        match att.kind {
            WsKind::Node => {
                tx.execute(
                    "UPDATE relay_presence SET last_seen_at = ?1 WHERE conn_id = ?2",
                    sql_params!(now, &att.conn_id),
                )?;
                if let Some(ref n) = att.node_id {
                    tx.execute(
                        "UPDATE nodes SET last_seen_at = ?1 WHERE id = ?2",
                        sql_params!(now, n),
                    )?;
                }
                tx.execute(
                    "UPDATE node_channels SET last_seen_at = ?1 WHERE node_conn_id = ?2",
                    sql_params!(now, &att.conn_id),
                )?;
            }
            WsKind::NodeBrowser => {
                tx.execute(
                    "UPDATE node_channels SET last_seen_at = ?1 WHERE client_conn_id = ?2",
                    sql_params!(now, &att.conn_id),
                )?;
            }
            WsKind::CloudBrowser => {}
        }
        Ok(())
    })
}

pub fn on_ws_close<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    conn_id: &str,
) -> anyhow::Result<()> {
    let now_ms = transport
        .get_attachment(conn_id)
        .map_or(1, |a| a.last_seen_ms.max(a.accepted_at_ms).max(1));
    on_ws_close_at(meta, transport, conn_id, now_ms)
}

pub fn on_ws_close_at<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    conn_id: &str,
    now_ms: i64,
) -> anyhow::Result<()> {
    let closing_att = transport.get_attachment(conn_id);
    let was_node = closing_att
        .as_ref()
        .is_some_and(|a| a.kind == WsKind::Node);
    // Project `node_offline` only when a post-hello node socket disconnects and no replacement
    // socket for the same node is already online.
    let offline_node_id: Option<String> = closing_att
        .as_ref()
        .filter(|a| a.kind == WsKind::Node && a.hello_done)
        .and_then(|a| a.node_id.clone())
        .filter(|nid| {
            !transport
                .list_conns_with_tag(&format!("node:{nid}"))
                .into_iter()
                .any(|(other_cid, other_att)| {
                    other_cid != conn_id && other_att.kind == WsKind::Node && other_att.hello_done
                })
        });

    let (orphaned_channels, offline_attention) = meta.tx(|tx| {
        mark_relay_conn_offline(tx, conn_id)?;
        let peers = tx.query_map(
            "SELECT channel, node_conn_id, client_conn_id FROM node_channels WHERE node_conn_id = ?1 OR client_conn_id = ?1",
            sql_params!(conn_id),
            |r| {
                let mut c = r.cursor();
                let (ch_id, n_cid, c_cid): (String, String, String) =
                    (c.take()?, c.take()?, c.take()?);
                Ok(if n_cid == conn_id {
                    (ch_id, c_cid, "node_offline")
                } else {
                    (ch_id, n_cid, "client_gone")
                })
            },
        )?;
        delete_node_channels_for_conn(tx, conn_id)?;

        let mut projected_offline = None;
        if let Some(ref nid) = offline_node_id {
            let active_wait: Option<(Option<String>, String)> = tx.query_opt_map(
                "SELECT bot_id, conversation_id FROM waits \
                 WHERE kind = 'node_online' AND target_node_id = ?1 \
                   AND state IN ('active', 'waking_event', 'waking_deadline') \
                 LIMIT 1",
                sql_params!(nid),
                |r| Ok((r.get_opt_str(0)?.map(str::to_owned), r.get_str(1)?.to_owned())),
            )?;
            let live_bot_binding: Option<(Option<String>, String)> = if active_wait.is_none() {
                tx.query_opt_map(
                    // The binding of a deleted Bot stays, but nothing of it depends on the node.
                    "SELECT bot_id, conversation_id FROM cloud_agent_turn_bindings \
                     WHERE node_id = ?1 AND bot_id IN (SELECT bot_id FROM bots) \
                     ORDER BY updated_at DESC LIMIT 1",
                    sql_params!(nid),
                    |r| Ok((r.get_opt_str(0)?.map(str::to_owned), r.get_str(1)?.to_owned())),
                )?
            } else {
                None
            };
            if let Some((bot_id, conv_id)) = active_wait.or(live_bot_binding) {
                let node_name: String = tx
                    .query_scalar::<String>("SELECT name FROM nodes WHERE id = ?1 LIMIT 1", sql_params!(nid))?
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| nid.clone());
                let title = format!("Node {node_name} went offline");
                let body = format!(
                    "Node {node_name} disconnected while active waits or Bot turns depend on it."
                );
                let metadata_json = json!({
                    "nodeId": nid,
                    "nodeName": node_name,
                    "conversationId": conv_id,
                    "botId": bot_id,
                })
                .to_string();
                let res = open_or_coalesce_incident_attention_tx(
                    tx,
                    &IncidentAttentionParams {
                        kind: "node_offline",
                        source: "node",
                        bot_id: bot_id.as_deref(),
                        node_id: Some(nid),
                        conv_id: Some(&conv_id),
                        doc_id: None,
                        title: Some(&title),
                        body: Some(&body),
                        target_summary: Some(&node_name),
                        metadata_json: Some(&metadata_json),
                        priority: "high",
                    },
                    now_ms,
                )?;
                projected_offline = Some(res.item);
            }
        }
        Ok((peers, projected_offline))
    })?;
    for (ch_id, peer_cid, code) in orphaned_channels {
        send_json(
            transport,
            &peer_cid,
            &json!({ "type": "close", "channel": ch_id, "code": code }),
        );
    }
    if let Some(ref item) = offline_attention {
        broadcast_attention_item(transport, item);
    }
    if was_node {
        broadcast_nodes_to_browsers_excluding(meta, transport, Some(conn_id));
    }
    Ok(())
}

/// Parses bounded `capabilities` from a node `hello` frame (`<= 16` capabilities, `<= 64` ASCII chars).
fn parse_hello_capabilities(val: &Value) -> Vec<String> {
    const MAX_CAPABILITIES: usize = 16;
    const MAX_CAP_LEN: usize = 64;
    let Some(arr) = val.get("capabilities").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        if out.len() >= MAX_CAPABILITIES {
            break;
        }
        let Some(raw) = item.as_str().map(str::trim) else {
            continue;
        };
        if raw.is_empty()
            || raw.len() > MAX_CAP_LEN
            || !raw
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
        {
            continue;
        }
        if !out.iter().any(|existing| existing == raw) {
            out.push(raw.to_owned());
        }
    }
    out
}

fn parse_hello_pairing_gen(val: &Value) -> Option<i64> {
    val.get("pairingGen")
        .and_then(Value::as_i64)
        .filter(|&g| g >= 0)
}

fn build_node_welcome(
    nid: &str,
    node_name: &str,
    has_cloud_agent_v1: bool,
    pairing_gen: Option<i64>,
    tenant_id: Option<&str>,
    snapshot_rev: u64,
    bot_min_epochs: Option<&BTreeMap<String, i64>>,
) -> Value {
    let mut welcome = json!({
        "type": "welcome",
        "node": nid,
        "nodeName": node_name,
        "serverVersion": env!("CARGO_PKG_VERSION"),
        "transportVersion": 2,
        "limits": {
            "heartbeatSeconds": 20,
            "maxFrameBytes": NODE_MAX_FRAME_BYTES,
            "maxChannels": 64,
        },
    });
    if has_cloud_agent_v1 {
        welcome["capabilities"] = json!([CAP_CLOUD_AGENT_V1]);
        if let Some(tid) = tenant_id.filter(|t| !t.is_empty()) {
            welcome["tenantId"] = json!(tid);
        }
        if let Some(pg) = pairing_gen {
            welcome["pairingGen"] = json!(pg);
        }
        welcome["snapshotRev"] = json!(snapshot_rev);
        if let Some(epochs) = bot_min_epochs {
            welcome["botMinEpochs"] = json!(epochs);
        }
    }
    welcome
}

fn parse_cloud_agent_event_usage(val: &Value) -> Option<CloudAgentEventUsageInput> {
    let obj = val.get("usage").and_then(Value::as_object)?;
    let turn_uuid = obj
        .get("turnUuid")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let usd_micros = obj
        .get("usdMicros")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);
    let tokens = obj
        .get("tokens")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);
    let pricing_status = match obj.get("pricingStatus").and_then(Value::as_str) {
        Some("priced") => BotUsagePricingStatus::Priced,
        Some("unpriced") => BotUsagePricingStatus::Unpriced,
        _ if usd_micros > 0 => BotUsagePricingStatus::Priced,
        _ => BotUsagePricingStatus::Unpriced,
    };
    let price_source_version = obj
        .get("priceSourceVersion")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let period_key = obj
        .get("periodKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    Some(CloudAgentEventUsageInput {
        turn_uuid,
        usd_micros,
        tokens,
        pricing_status,
        price_source_version,
        period_key,
    })
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_owned()
}

/// Resolves the open `bot_paused` item of a Bot once no offline node still has to acknowledge the pause.
fn resolve_drained_bot_pause_tx(
    tx: &mut dyn MetaTx,
    bot_id: &str,
    connected_node_ids: &[&str],
    now: i64,
) -> anyhow::Result<Vec<AttentionItemRow>> {
    let drained = compute_bot_pause_drain_status(tx, bot_id, connected_node_ids)?
        .is_some_and(|status| status.offline_nodes.is_empty());
    if !drained {
        return Ok(Vec::new());
    }
    auto_resolve_open_attention_tx(
        tx,
        "bot_paused",
        Some(bot_id),
        None,
        None,
        Some("all_nodes_acked"),
        now,
    )
}

/// Resolves and broadcasts every `bot_paused` item that waited only for a node that is now deleted:
/// no acknowledgement will come that could do it.
pub fn resolve_drained_bot_pauses<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    now: i64,
) -> anyhow::Result<()> {
    let connected = list_connected_control_node_ids(transport);
    let connected: Vec<&str> = connected.iter().map(String::as_str).collect();
    let resolved = meta.tx(|tx| {
        let paused: Vec<String> = tx.query_col(
            "SELECT DISTINCT bot_id FROM attention_items \
             WHERE state = 'open' AND kind = 'bot_paused' AND bot_id IS NOT NULL",
            &[],
        )?;
        let mut resolved = Vec::new();
        for bot_id in &paused {
            resolved.extend(resolve_drained_bot_pause_tx(tx, bot_id, &connected, now)?);
        }
        Ok(resolved)
    })?;
    for item in &resolved {
        broadcast_attention_item(transport, item);
    }
    Ok(())
}

fn handle_cloud_control_ws_frame<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    att: &WsAttachment,
    msg_type: &str,
    val: &Value,
    now: i64,
) -> anyhow::Result<()> {
    let Some(ref nid) = att.node_id else {
        transport.close_conn(&att.conn_id, WS_CLOSE_ATTACHMENT_LOST, "missing_node_id");
        return Ok(());
    };
    if msg_type == "bot_epoch_ack" {
        let Some(bot_id) = val
            .get("botId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Ok(());
        };
        let Some(acked_epoch) = val
            .get("ackedEpoch")
            .and_then(Value::as_i64)
            .filter(|&e| e >= 1)
        else {
            return Ok(());
        };
        let connected_nodes = list_connected_control_node_ids(transport);
        let connected_refs: Vec<&str> = connected_nodes.iter().map(String::as_str).collect();
        let resolved_paused = meta.tx(|tx| {
            let _ = record_node_bot_epoch_ack_tx(tx, nid, bot_id, acked_epoch, now)?;
            resolve_drained_bot_pause_tx(tx, bot_id, &connected_refs, now)
        })?;
        for item in &resolved_paused {
            broadcast_attention_item(transport, item);
        }
        return Ok(());
    }
    if msg_type == "cloud_agent.event" {
        if !att.has_cloud_agent_v1() {
            return Ok(());
        }
        let Some(session_id) = val
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 256)
        else {
            return Ok(());
        };
        let Some(controller_gen) = val
            .get("controllerGen")
            .or_else(|| val.get("controllerGeneration"))
            .and_then(Value::as_i64)
            .filter(|&g| g >= 0)
        else {
            return Ok(());
        };
        let Some(event_seq) = val
            .get("eventSeq")
            .and_then(Value::as_i64)
            .filter(|&s| s >= 1)
        else {
            return Ok(());
        };
        let bot_epoch = val
            .get("botEpoch")
            .and_then(Value::as_i64)
            .filter(|&e| e >= 1);
        let admission_id = val
            .get("admissionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .map(str::to_owned);
        let op_id = val
            .get("opId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .map(str::to_owned);
        let human_hinted = val
            .get("humanHinted")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let handed_off = val
            .get("handedOff")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let event_type = val
            .get("eventType")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 64)
            .map(str::to_owned);
        let agent_id = val
            .get("agentId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .map(str::to_owned);
        let reason = val
            .get("reason")
            .and_then(Value::as_str)
            .map(|s| truncate_utf8_bytes(s, 512 * 4));
        let summary = reason.or_else(|| {
            val.get("summary")
                .and_then(Value::as_str)
                .map(|s| truncate_utf8_bytes(s, 32 * 1024))
        });
        let conversation_id = val
            .get("conversationId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let bot_id = val
            .get("botId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let usage = parse_cloud_agent_event_usage(val);
        let question_event = match event_type.as_deref() {
            Some("question_asked") => {
                let request_id = val
                    .get("requestId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= 256)
                    .map(str::to_owned);
                let questions = val
                    .get("questions")
                    .cloned()
                    .filter(|q| q.as_array().is_some_and(|a| !a.is_empty()));
                match (request_id, questions) {
                    (Some(request_id), Some(questions)) => Some(AgentQuestionEventParams {
                        request_id,
                        questions: Some(questions),
                        answers: None,
                        from: None,
                    }),
                    _ => None,
                }
            }
            Some("question_closed") => {
                let request_id = val
                    .get("requestId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= 256)
                    .map(str::to_owned);
                let answers = val.get("answers").and_then(Value::as_array).map(|list| {
                    list.iter()
                        .filter_map(Value::as_str)
                        .map(|s| truncate_utf8_bytes(s, 32 * 1024))
                        .collect::<Vec<_>>()
                });
                let from = val
                    .get("from")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= 64)
                    .map(str::to_owned);
                request_id.map(|request_id| AgentQuestionEventParams {
                    request_id,
                    questions: None,
                    answers,
                    from,
                })
            }
            _ => None,
        };
        let question_request_id = question_event.as_ref().map(|q| q.request_id.clone());
        let question_event_kind = event_type.clone();

        let params = IngestCloudAgentEventParams {
            authenticated_node_id: nid.clone(),
            session_id: session_id.to_owned(),
            controller_gen,
            event_seq,
            conversation_id,
            bot_id,
            bot_epoch,
            admission_id,
            op_id,
            human_hinted,
            handed_off,
            summary,
            event_type,
            agent_id: agent_id.clone(),
            question: question_event,
            usage,
        };
        // 2PC: if the conversation is under a tentative release/seal barrier, `ingest_*` returns a
        // transient retryable error that rolls back this TX — propagate it WITHOUT sending
        // `cloud_agent.event_ack` so the node retries after the barrier commits or aborts.
        let _outcome = meta.tx(|tx| ingest_cloud_agent_event_tx(tx, &params, now))?;
        if matches!(
            question_event_kind.as_deref(),
            Some("question_asked" | "question_closed")
        ) && let (Some(agent_id), Some(request_id)) = (agent_id.as_deref(), question_request_id.as_deref())
        {
            let item_id = pika_core::catalog::agent_question_item_id(nid, agent_id, request_id);
            if let Ok(Some(row)) = meta.read(|r| pika_core::catalog::get_attention_item(r, &item_id)) {
                broadcast_attention_item(transport, &row);
            }
        }
        send_json(
            transport,
            &att.conn_id,
            &json!({
                "type": "cloud_agent.event_ack",
                "sessionId": session_id,
                "controllerGen": controller_gen,
                "eventSeq": event_seq,
            }),
        );
        return Ok(());
    }
    if msg_type == "cloud_agent.res" {
        if !att.has_cloud_agent_v1() {
            return Ok(());
        }
        if let Some(op_id) = val
            .get("opId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let _ = commit_late_or_pending_cloud_agent_res_tx(meta, nid, op_id, None, val, now)?;
        }
        return Ok(());
    }
    // Future `bot_epoch_*` / `cloud_agent.*` frames are accepted under the 512 KiB cap without
    // triggering the 64 KiB Relay cap.
    Ok(())
}

/// Tolerant-reader WS envelope (`COMPATIBILITY.md` §1.2): borrows raw JSON slices so
/// non-string `"type"` / `"channel"` fields on future or unknown valid JSON frames never fail
/// deserialization with `4400 invalid_json`, while avoiding DOM construction for 1 MiB `"frame"`s.
#[derive(Deserialize)]
struct FastWsEnvelope<'a> {
    #[serde(rename = "type", borrow, default)]
    msg_type: Option<&'a RawValue>,
    #[serde(borrow, default)]
    channel: Option<&'a RawValue>,
    #[serde(borrow, default)]
    body: Option<&'a RawValue>,
}

fn decode_raw_json_str<'a>(raw: Option<&'a RawValue>) -> Option<Cow<'a, str>> {
    let s = raw?.get();
    if !s.starts_with('"') {
        return None;
    }
    serde_json::from_str::<Cow<'a, str>>(s).ok()
}

pub fn on_ws_message<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    conn_id: &str,
    raw_text: &str,
) -> anyhow::Result<()> {
    let Some(mut att) = transport.get_attachment(conn_id) else {
        transport.close_conn(conn_id, WS_CLOSE_ATTACHMENT_LOST, "missing_attachment");
        return Ok(());
    };
    let now = clock.now_ms();
    let prev_last_seen = att.last_seen_ms;
    let should_refresh_last_seen = now.saturating_sub(prev_last_seen) >= LAST_SEEN_REFRESH_MS;

    if raw_text.len() > NODE_MAX_FRAME_BYTES {
        transport.close_conn(conn_id, WS_CLOSE_POLICY, "frame_too_large");
        return Ok(());
    }
    // Validate JSON syntax and inspect top-level envelope without building a DOM for 1 MiB frames.
    let Ok(env) = serde_json::from_str::<FastWsEnvelope<'_>>(raw_text) else {
        transport.close_conn(conn_id, WS_CLOSE_BAD_FRAME, "invalid_json");
        return Ok(());
    };
    let msg_type_cow = decode_raw_json_str(env.msg_type);
    let msg_type = msg_type_cow.as_deref().unwrap_or("");

    if msg_type == "pong" {
        if should_refresh_last_seen {
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);
        }
        let _ = refresh_ws_last_seen_db(meta, &att, now, prev_last_seen, true);
        return Ok(());
    }
    if msg_type == "ping" {
        if should_refresh_last_seen {
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);
            let _ = refresh_ws_last_seen_db(meta, &att, now, prev_last_seen, false);
        }
        transport.send_text(conn_id, r#"{"type":"pong"}"#);
        return Ok(());
    }

    if !att.hello_done {
        if msg_type != "hello" {
            transport.close_conn(conn_id, WS_CLOSE_BAD_FRAME, "hello_required");
            return Ok(());
        }
        let Ok(val) = serde_json::from_str::<Value>(raw_text) else {
            transport.close_conn(conn_id, WS_CLOSE_BAD_FRAME, "invalid_json");
            return Ok(());
        };
        return handle_ws_hello(meta, transport, conn_id, att, &val, now);
    }

    if should_refresh_last_seen {
        att.last_seen_ms = now;
        transport.update_attachment(conn_id, &att);
        let _ = refresh_ws_last_seen_db(meta, &att, now, prev_last_seen, false);
    }

    // Fast path for E2E `"frame"` messages: forward raw JSON `body` with zero DOM round-trip
    // and zero per-frame SQLite writes.
    if msg_type == "frame" {
        let channel = decode_raw_json_str(env.channel);
        return handle_node_frame_raw(
            meta,
            transport,
            &att,
            channel.as_deref(),
            env.body,
        );
    }

    let Ok(val) = serde_json::from_str::<Value>(raw_text) else {
        transport.close_conn(conn_id, WS_CLOSE_BAD_FRAME, "invalid_json");
        return Ok(());
    };

    match att.kind {
        WsKind::NodeBrowser | WsKind::CloudBrowser => {
            handle_node_ws_frame(meta, transport, id_gen, &att, msg_type, &val, now)
        }
        WsKind::Node => match msg_type {
            "open" | "frame" | "close" | "pending_deletes_ack" => {
                handle_node_ws_frame(meta, transport, id_gen, &att, msg_type, &val, now)
            }
            "hello" => {
                let Some(ref nid) = att.node_id.clone() else {
                    transport.close_conn(conn_id, WS_CLOSE_ATTACHMENT_LOST, "missing_node_id");
                    return Ok(());
                };
                let host = extract_raw_host(&val);
                let public_key = val.get("publicKey").and_then(Value::as_str);
                let Some(node_name) =
                    update_node_hello_tx(meta, nid, now, host.as_deref(), public_key)?
                else {
                    transport.close_conn(conn_id, WS_CLOSE_UNAUTHORIZED, "node_revoked");
                    return Ok(());
                };
                if val.get("capabilities").is_some() {
                    att.capabilities = parse_hello_capabilities(&val);
                }
                if let Some(pg) = parse_hello_pairing_gen(&val) {
                    att.pairing_gen = Some(pg);
                }
                att.last_seen_ms = now;
                transport.update_attachment(conn_id, &att);

                let has_v1 = att.has_cloud_agent_v1();
                let snapshot_rev = if has_v1 {
                    crate::vault::current_providers_snapshot_rev(meta).unwrap_or(0)
                } else {
                    0
                };
                let (bot_min_epochs, tenant_id, resolved_offline) = meta.tx(|tx| {
                    let _ = arbitrate_node_online_waits_tx(tx, nid, now)?;
                    let resolved = auto_resolve_open_attention_tx(
                        tx,
                        "node_offline",
                        None,
                        Some(nid),
                        None,
                        Some("node_reconnected"),
                        now,
                    )?;
                    let epochs = if has_v1 {
                        Some(list_all_bot_min_epochs(tx)?)
                    } else {
                        None
                    };
                    let tid = if att.tenant_id.is_some() {
                        att.tenant_id.clone()
                    } else {
                        get_blob_setting(tx, crate::maintenance::SETTING_WORKER_UID)?
                            .and_then(|b| String::from_utf8(b).ok())
                            .filter(|s| !s.is_empty())
                    };
                    Ok((epochs, tid, resolved))
                })?;

                for item in &resolved_offline {
                    broadcast_attention_item(transport, item);
                }

                send_json(
                    transport,
                    conn_id,
                    &build_node_welcome(
                        nid,
                        &node_name,
                        has_v1,
                        att.pairing_gen,
                        tenant_id.as_deref(),
                        snapshot_rev,
                        bot_min_epochs.as_ref(),
                    ),
                );
                Ok(())
            }
            t if t == "bot_epoch_ack"
                || t.starts_with("bot_epoch_")
                || t.starts_with("cloud_agent.") =>
            {
                if raw_text.len() > CLOUD_AGENT_MAX_FRAME_BYTES {
                    transport.close_conn(conn_id, WS_CLOSE_POLICY, "frame_too_large");
                    return Ok(());
                }
                handle_cloud_control_ws_frame(meta, transport, &att, msg_type, &val, now)
            }
            _ => {
                if raw_text.len() > RELAY_MAX_FRAME_BYTES {
                    transport.close_conn(conn_id, WS_CLOSE_POLICY, "frame_too_large");
                    return Ok(());
                }
                handle_relay_ws_frame(meta, transport, id_gen, &att, msg_type, &val, now)
            }
        },
    }
}

fn handle_ws_hello<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    conn_id: &str,
    mut att: WsAttachment,
    val: &Value,
    now: i64,
) -> anyhow::Result<()> {
    match att.kind {
        WsKind::Node => {
            let Some(ref nid) = att.node_id.clone() else {
                transport.close_conn(conn_id, WS_CLOSE_ATTACHMENT_LOST, "missing_node_id");
                return Ok(());
            };
            let host = extract_raw_host(val);
            let public_key = val.get("publicKey").and_then(Value::as_str);
            let Some(node_name) =
                update_node_hello_tx(meta, nid, now, host.as_deref(), public_key)?
            else {
                transport.close_conn(conn_id, WS_CLOSE_UNAUTHORIZED, "node_revoked");
                return Ok(());
            };
            // Enforce single active socket per node id. Mark replaced sockets `hello_done = false`
            // immediately so Cloudflare DO hibernation queries never select a closing socket.
            replace_node_sockets(meta, transport, conn_id, nid, WsKind::Node);
            att.capabilities = parse_hello_capabilities(val);
            att.pairing_gen = parse_hello_pairing_gen(val);
            att.hello_done = true;
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);

            let has_v1 = att.has_cloud_agent_v1();
            let snapshot_rev = if has_v1 {
                crate::vault::current_providers_snapshot_rev(meta).unwrap_or(0)
            } else {
                0
            };

            // Atomically arbitrate any `node_online` Waits (strict deadline priority!) and
            // snapshot initial sync state + `botMinEpochs` from the same SQLite DB before sending
            // `welcome` (`RFC-015` §4.1, `WaitLifecycle.tla`).
            let (pending_deletes, bot_min_epochs, tenant_id, resolved_offline) = meta.tx(|tx| {
                let _ = arbitrate_node_online_waits_tx(tx, nid, now)?;
                let resolved = auto_resolve_open_attention_tx(
                    tx,
                    "node_offline",
                    None,
                    Some(nid),
                    None,
                    Some("node_reconnected"),
                    now,
                )?;
                let pending = list_pending_node_deletes(tx, nid, 500)?
                    .into_iter()
                    .map(|p| p.root_session_id)
                    .collect::<Vec<_>>();
                let epochs = if has_v1 {
                    Some(list_all_bot_min_epochs(tx)?)
                } else {
                    None
                };
                let tid = if att.tenant_id.is_some() {
                    att.tenant_id.clone()
                } else {
                    get_blob_setting(tx, crate::maintenance::SETTING_WORKER_UID)?
                        .and_then(|b| String::from_utf8(b).ok())
                        .filter(|s| !s.is_empty())
                };
                Ok((pending, epochs, tid, resolved))
            })?;

            for item in &resolved_offline {
                broadcast_attention_item(transport, item);
            }

            send_json(
                transport,
                conn_id,
                &build_node_welcome(
                    nid,
                    &node_name,
                    has_v1,
                    att.pairing_gen,
                    tenant_id.as_deref(),
                    snapshot_rev,
                    bot_min_epochs.as_ref(),
                ),
            );

            // RFC-004 §3.3.2: drain queued offline deletes for this node on connect.
            if !pending_deletes.is_empty() {
                send_json(
                    transport,
                    conn_id,
                    &json!({ "type": "pending_deletes", "sessionIds": pending_deletes }),
                );
            }

            broadcast_nodes_to_browsers(meta, transport);
        }
        WsKind::NodeBrowser => {
            att.hello_done = true;
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);
            for frame in build_node_browser_initial_frames(meta, transport) {
                transport.send_text(conn_id, &frame);
            }
        }
        WsKind::CloudBrowser => {
            att.hello_done = true;
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);
            for frame in build_cloud_browser_initial_frames(meta) {
                transport.send_text(conn_id, &frame);
            }
        }
    }
    Ok(())
}
