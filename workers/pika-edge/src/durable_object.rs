pub use pika_backend::maintenance::*;

/// Retry interval for transient control-plane alarm work (`cloud_abort_outbox`, `waits`,
/// `bot_automations`, and lagging `bot_epoch_sync` pushes to connected `"cloud_agent_v1"` nodes).
pub const CONTROL_PLANE_ALARM_RETRY_MS: i64 = 5_000;

/// Coarse deferral interval (`5 min`) when Cloud Conversation control-plane work exists but
/// `PIKA_CONV` is not bound or Cloud Conversations are disabled (prevents infinite 5 s DO spin).
pub const CLOUD_DISABLED_DEFER_MS: i64 = 300_000;

/// Prepares the `POST /__internal/admit` payload for a waking `PikaDO` Wait inside a read TX,
/// restoring frozen `(triggerKind, targetDocId, targetRoom, botEpoch)` strictly from `wait` and
/// attaching per-turn `(toolEffects, allowedMemoryScopes)` computed from the restored trigger.
///
/// Returns `Ok(None)` when the conversation is missing/inactive or the owning Bot is missing,
/// disabled, or paused (causing the caller to dead-letter/settle cleanly).
pub fn prepare_wait_fired_admit_body(
    r: &dyn pika_core::traits::MetaRead,
    wait: &pika_core::catalog::WaitRow,
) -> anyhow::Result<Option<serde_json::Value>> {
    use pika_core::catalog;
    let Some(conv) = catalog::get_cloud_conversation(r, &wait.conversation_id)? else {
        return Ok(None);
    };
    if conv.lifecycle_state != catalog::CloudLifecycleState::Active {
        return Ok(None);
    }
    if let Some(bid) = conv.bot_id.as_deref() {
        let Some(bot) = catalog::get_bot_by_id(r, bid)? else {
            return Ok(None);
        };
        if !bot.enabled || bot.paused {
            return Ok(None);
        }
    }
    let trigger_kind = crate::cloud_edge::resolve_wait_fired_trigger_kind(wait, &conv);
    let turn_policy = pika_backend::split_rpc::resolve_bot_turn_policy_for_trigger(
        r,
        &conv,
        trigger_kind,
        wait.target_doc_id.as_deref(),
        wait.target_room.as_deref(),
    )?;
    let pinned = pika_backend::split_rpc::resolve_bot_pinned_memory_for_trigger(
        r,
        &conv,
        trigger_kind,
        wait.target_doc_id.as_deref(),
        wait.target_room.as_deref(),
    )?;
    let mut body = crate::cloud_edge::build_wait_fired_admit_body(
        wait,
        &conv,
        turn_policy.as_ref(),
    );
    crate::cloud_edge::attach_pinned_memory(&mut body, pinned);
    Ok(Some(body))
}

/// Host-testable preparation result for draining a pending `cloud_agent_inbox` wake (`RFC-015` §4.4).
#[derive(Clone, Debug, PartialEq)]
pub enum CloudAgentWakePrep {
    Ready {
        conv_id: String,
        body: serde_json::Value,
    },
    SkipStaleOrPaused,
    DeadLetter,
}

/// Prepares the `ConversationDO POST /__internal/admit` payload for a pending `cloud_agent_inbox`
/// wake inside a read TX, re-checking Bot pause/epoch freshness and attaching per-turn
/// `(toolEffects, allowedMemoryScopes)` from the originating turn binding.
pub fn prepare_cloud_agent_wake_admit_body(
    r: &dyn pika_core::traits::MetaRead,
    row: &pika_core::catalog::CloudAgentInboxRow,
) -> anyhow::Result<CloudAgentWakePrep> {
    use pika_core::catalog;
    if row.node_id == catalog::OWNER_ANSWER_NODE {
        return prepare_owner_answer_admit_body(r, row);
    }
    let Some(conv_id) = row
        .conversation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(CloudAgentWakePrep::DeadLetter);
    };
    let Some(conv) = catalog::get_cloud_conversation(r, conv_id)? else {
        return Ok(CloudAgentWakePrep::DeadLetter);
    };
    if conv.lifecycle_state != catalog::CloudLifecycleState::Active {
        return Ok(CloudAgentWakePrep::DeadLetter);
    }
    if row.event_type.as_deref() == Some("question_asked") {
        let Some(question) = catalog::agent_question_for_wake(r, row)? else {
            return Ok(CloudAgentWakePrep::SkipStaleOrPaused);
        };
        if question.state != "with_bot" {
            return Ok(CloudAgentWakePrep::SkipStaleOrPaused);
        }
    }
    let exact_binding = catalog::get_cloud_agent_turn_binding(
        r,
        &row.node_id,
        &row.session_id,
        row.controller_gen,
    )?;
    let binding = match exact_binding {
        Some(b) => Some(b),
        None => catalog::get_latest_cloud_agent_turn_binding(
            r,
            &row.node_id,
            &row.session_id,
            row.controller_gen,
        )?,
    };
    if let Some(bid) = conv.bot_id.as_deref() {
        let Some(bot) = catalog::get_bot_by_id(r, bid)? else {
            return Ok(CloudAgentWakePrep::DeadLetter);
        };
        if !bot.enabled {
            return Ok(CloudAgentWakePrep::DeadLetter);
        }
        let event_epoch = row
            .bot_epoch
            .or_else(|| binding.as_ref().and_then(|b| b.bot_epoch))
            .unwrap_or(0);
        if bot.paused || event_epoch < bot.bot_epoch {
            return Ok(CloudAgentWakePrep::SkipStaleOrPaused);
        }
    }
    let trigger_kind = crate::cloud_edge::resolve_cloud_agent_wake_trigger_kind(
        binding.as_ref(),
        &conv,
    );
    let turn_policy = pika_backend::split_rpc::resolve_bot_turn_policy_for_trigger(
        r,
        &conv,
        trigger_kind,
        binding.as_ref().and_then(|b| b.target_doc_id.as_deref()),
        binding.as_ref().and_then(|b| b.target_room.as_deref()),
    )?;
    let pinned = pika_backend::split_rpc::resolve_bot_pinned_memory_for_trigger(
        r,
        &conv,
        trigger_kind,
        binding.as_ref().and_then(|b| b.target_doc_id.as_deref()),
        binding.as_ref().and_then(|b| b.target_room.as_deref()),
    )?;
    let mut body = crate::cloud_edge::build_cloud_agent_wake_admit_body(
        row,
        &conv,
        binding.as_ref(),
        turn_policy.as_ref(),
    );
    crate::cloud_edge::attach_pinned_memory(&mut body, pinned);
    Ok(CloudAgentWakePrep::Ready {
        conv_id: conv.id.clone(),
        body,
    })
}

/// Prepares the `ConversationDO POST /__internal/admit` body for a waking owner-answer row
/// (`node_id = "@owner"`): `producer: "pika_attention"`, `kind: "user_chat"`, the answer words as
/// content, and the chat's trust, project, bot epoch, tool policy and pinned memory.
pub fn prepare_owner_answer_admit_body(
    r: &dyn pika_core::traits::MetaRead,
    row: &pika_core::catalog::CloudAgentInboxRow,
) -> anyhow::Result<CloudAgentWakePrep> {
    use pika_core::catalog;
    let Some(question) = catalog::get_attention_item(r, &row.session_id)? else {
        return Ok(CloudAgentWakePrep::DeadLetter);
    };
    if question.state != "resolved"
        || pika_backend::questions::answered_of(&question).is_none()
    {
        return Ok(CloudAgentWakePrep::DeadLetter);
    }
    let Some(bot_id) = row.bot_id.as_deref().or(question.bot_id.as_deref()) else {
        return Ok(CloudAgentWakePrep::DeadLetter);
    };
    let Some(bot) = catalog::get_bot_by_id(r, bot_id)? else {
        return Ok(CloudAgentWakePrep::DeadLetter);
    };
    if !bot.enabled {
        return Ok(CloudAgentWakePrep::DeadLetter);
    }
    let Some(conv_id) = row
        .conversation_id
        .as_deref()
        .or(question.conv_id.as_deref())
    else {
        return Ok(CloudAgentWakePrep::DeadLetter);
    };
    let Some(conv) = catalog::get_cloud_conversation(r, conv_id)? else {
        return Ok(CloudAgentWakePrep::DeadLetter);
    };
    if conv.lifecycle_state != catalog::CloudLifecycleState::Active {
        return Ok(CloudAgentWakePrep::DeadLetter);
    }
    if bot.paused || row.bot_epoch.unwrap_or(0) < bot.bot_epoch {
        return Ok(CloudAgentWakePrep::SkipStaleOrPaused);
    }
    let trigger_kind = match conv.trust_class {
        catalog::CloudTrustClass::OwnerTrusted => pika_core::policy::TriggerKind::OwnerChat,
        catalog::CloudTrustClass::UntrustedExternal => {
            pika_core::policy::TriggerKind::ExternalWebhook
        }
    };
    let turn_policy = pika_backend::split_rpc::resolve_bot_turn_policy_for_trigger(
        r,
        &conv,
        trigger_kind,
        None,
        None,
    )?;
    let pinned = pika_backend::split_rpc::resolve_bot_pinned_memory_for_trigger(
        r,
        &conv,
        trigger_kind,
        None,
        None,
    )?;
    let occurrence_id = row
        .occurrence_id
        .clone()
        .unwrap_or_else(|| format!("attention_answer:{}", row.session_id));
    let admission_id = format!(
        "adm_att_{}",
        &pika_core::util::sha256_hex(occurrence_id.as_bytes())[..16]
    );
    let mut body = serde_json::json!({
        "producer": "pika_attention",
        "occurrenceId": occurrence_id,
        "recipient": conv.id,
        "admissionId": admission_id,
        "kind": "user_chat",
        "triggerKind": trigger_kind.as_str(),
        "trustClass": conv.trust_class.as_str(),
        "content": pika_backend::questions::answer_message(&question),
        "whenBusy": "followUp",
    });
    if let Some(ref pid) = conv.project_id {
        body["projectId"] = serde_json::Value::String(pid.clone());
    }
    if let Some(epoch) = row.bot_epoch.filter(|&e| e >= 1) {
        body["botEpoch"] = serde_json::Value::from(epoch);
    }
    if let Some((tool_effects, allowed_memory_scopes)) = turn_policy {
        body["toolEffects"] = serde_json::json!(tool_effects);
        body["allowedMemoryScopes"] = serde_json::json!(allowed_memory_scopes);
    }
    crate::cloud_edge::attach_pinned_memory(&mut body, pinned);
    Ok(CloudAgentWakePrep::Ready {
        conv_id: conv.id.clone(),
        body,
    })
}

/// Alarm times around the `/__internal/attention-resolve` transaction: an `answer` pre-arms
/// before the transaction and re-arms at `now` after it; every other action arms nothing.
pub fn answer_resolve_alarm_times(action: &str, now_ms: i64) -> (Option<i64>, Option<i64>) {
    if action.trim() == "answer" {
        (
            Some(now_ms.saturating_add(ANSWER_RESOLVE_PRE_TX_ALARM_LEAD_MS)),
            Some(now_ms),
        )
    } else {
        (None, None)
    }
}

/// Pre-transaction alarm lead for `/__internal/attention-resolve` answers (same as the DO's
/// pre-transaction watchdog).
pub const ANSWER_RESOLVE_PRE_TX_ALARM_LEAD_MS: i64 = 30_000;

/// Settles every row of a claimed Agent wake group with one status.
pub fn settle_cloud_agent_wake_group_status_tx<M: pika_core::traits::Meta>(
    meta: &M,
    rows: &[pika_core::catalog::CloudAgentInboxRow],
    status: &str,
    now_ms: i64,
) -> anyhow::Result<Vec<pika_core::catalog::AttentionItemRow>> {
    meta.tx(|tx| {
        let mut handed = Vec::new();
        for row in rows {
            let settled = pika_core::catalog::settle_cloud_agent_wake_tx(
                tx,
                &row.node_id,
                &row.session_id,
                row.controller_gen,
                row.event_seq,
                status,
                now_ms,
            )?;
            if settled
                && matches!(status, "skipped" | "dead_letter")
                && row.event_type.as_deref() == Some("question_asked")
            {
                let question = {
                    let read: &dyn pika_core::traits::MetaRead = tx;
                    pika_core::catalog::agent_question_for_wake(read, row)?
                };
                if let Some(question) = question
                    && let Some(updated) = pika_core::catalog::hand_question_to_owner_tx(
                        tx,
                        &question.item_id,
                        now_ms,
                    )?
                {
                    handed.push(updated);
                }
            }
        }
        Ok(handed)
    })
}

/// Sends every `answered` Agent question of `node_id` again as an
/// `agent_question_answer` frame until the worker receipt arrives. Returns how many records
/// are still unconfirmed for this connected node (0 when the node is offline or none wait).
pub fn push_agent_question_answers<M: pika_core::traits::Meta>(
    meta: &M,
    transport: &dyn pika_backend::ws_hub::WsTransport,
    node_id: &str,
) -> anyhow::Result<usize> {
    let conns = transport.list_conns_with_tag(pika_backend::ws_hub::WsKind::Node.kind_tag());
    let targets: Vec<String> = conns
        .iter()
        .filter(|(_, att)| {
            att.kind == pika_backend::ws_hub::WsKind::Node
                && att.hello_done
                && att.has_cloud_agent_v1()
                && att.node_id.as_deref() == Some(node_id)
        })
        .map(|(cid, _)| cid.clone())
        .collect();
    if targets.is_empty() {
        return Ok(0);
    }
    let rows = meta.read(|r| pika_core::catalog::answered_agent_questions(r, node_id))?;
    if rows.is_empty() {
        return Ok(0);
    }
    for row in &rows {
        let meta_val = row
            .metadata_json
            .as_deref()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
            .unwrap_or(serde_json::Value::Null);
        let session_id = meta_val.get("sessionId").and_then(serde_json::Value::as_str).unwrap_or("");
        let request_id = meta_val.get("requestId").and_then(serde_json::Value::as_str).unwrap_or("");
        let controller_gen = meta_val
            .get("controllerGen")
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(0);
        if session_id.is_empty() || request_id.is_empty() {
            continue;
        }
        let res_val = row
            .resolution
            .as_deref()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
            .unwrap_or(serde_json::Value::Null);
        let cancelled = res_val
            .get("cancelled")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        let from = res_val
            .get("from")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("agent");
        let mut frame = serde_json::json!({
            "type": "agent_question_answer",
            "sessionId": session_id,
            "controllerGen": controller_gen,
            "requestId": request_id,
            "from": from,
        });
        if !cancelled
            && let Some(answers) = res_val.get("answers").and_then(serde_json::Value::as_array)
        {
            frame["answers"] = serde_json::Value::Array(answers.clone());
        }
        let text = frame.to_string();
        for cid in &targets {
            let _ = transport.send_text(cid, &text);
        }
    }
    Ok(rows.len())
}

/// Settles an owner-answer wake after a `ConversationDO POST /__internal/admit` attempt:
/// `Delivered` -> `"delivered"`; `TransientRetry` before one hour after the answer -> `"pending"`;
/// otherwise `"dead_letter"` and one `bot_failure` notice in the same transaction.
pub fn settle_owner_answer_after_admit_tx<M: pika_core::traits::Meta>(
    meta: &M,
    ws_transport: Option<&dyn pika_backend::ws_hub::WsTransport>,
    row: &pika_core::catalog::CloudAgentInboxRow,
    outcome: crate::cloud_edge::InternalAdmitSendOutcome,
    now_ms: i64,
) -> anyhow::Result<bool> {
    use pika_core::catalog;
    let next_status = match outcome {
        crate::cloud_edge::InternalAdmitSendOutcome::Delivered => "delivered",
        crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject => "dead_letter",
        crate::cloud_edge::InternalAdmitSendOutcome::TransientRetry => {
            if now_ms < row.created_at.saturating_add(catalog::OWNER_ANSWER_GIVE_UP_MS) {
                "pending"
            } else {
                "dead_letter"
            }
        }
    };
    let (settled, question, notice) = meta.tx(|tx| {
        let settled = catalog::settle_cloud_agent_wake_tx(
            tx,
            &row.node_id,
            &row.session_id,
            row.controller_gen,
            row.event_seq,
            next_status,
            now_ms,
        )?;
        if !settled {
            return Ok((false, None, None));
        }
        let Some(question) = catalog::get_attention_item(tx, &row.session_id)? else {
            return Ok((true, None, None));
        };
        if next_status != "dead_letter" {
            return Ok((true, Some(question), None));
        }
        let Some(conv_id) = question.conv_id.as_deref().or(row.conversation_id.as_deref()) else {
            return Ok((true, Some(question), None));
        };
        let Some(conv) = catalog::get_cloud_conversation(tx, conv_id)? else {
            return Ok((true, Some(question), None));
        };
        if conv.lifecycle_state == catalog::CloudLifecycleState::Deleting {
            return Ok((true, Some(question), None));
        }
        let Some(bot_id) = question.bot_id.as_deref().or(row.bot_id.as_deref()) else {
            return Ok((true, Some(question), None));
        };
        let Some(bot) = catalog::get_bot_by_id(tx, bot_id)? else {
            return Ok((true, Some(question), None));
        };
        let reason = if matches!(
            conv.lifecycle_state,
            catalog::CloudLifecycleState::Sealed | catalog::CloudLifecycleState::Released
        ) {
            "The chat is closed."
        } else if !bot.enabled {
            "The Bot is disabled."
        } else if matches!(
            outcome,
            crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject
        ) {
            "The chat refused it."
        } else {
            "The chat did not take it within an hour."
        };
        let notice =
            pika_backend::questions::project_answer_failure_tx(tx, &question, reason, now_ms)?;
        Ok((true, Some(question), Some(notice)))
    })?;
    if let Some(tr) = ws_transport {
        if settled
            && pika_backend::questions::delivery_of_wake_status(&row.wake_status)
                != pika_backend::questions::delivery_of_wake_status(next_status)
            && let Some(question) = question.as_ref()
        {
            pika_backend::ws_hub::broadcast_attention_item(tr, question);
        }
        if let Some(notice) = notice.as_ref() {
            pika_backend::ws_hub::broadcast_attention_item(tr, notice);
        }
    }
    Ok(settled)
}

/// Formats a node daemon `cloud_agent.res` frame into an RPC response value or mapped `ApiError`.
pub fn format_cloud_agent_res_for_rpc(
    daemon_res: &serde_json::Value,
) -> std::result::Result<serde_json::Value, pika_backend::ApiError> {
    if daemon_res.get("ok").and_then(serde_json::Value::as_bool) == Some(true) {
        return Ok(daemon_res
            .get("result")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({ "ok": true })));
    }
    let err_obj = daemon_res.get("error").and_then(serde_json::Value::as_object);
    let code = err_obj
        .and_then(|o| o.get("code"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("node_rpc_error");
    let msg = err_obj
        .and_then(|o| o.get("message"))
        .and_then(serde_json::Value::as_str);
    Err(pika_backend::ws_hub::map_daemon_cloud_agent_error(
        code, msg,
    ))
}

/// Formats a node daemon `cloud_agent.res` for owner `POST /api/v1/nodes/:id/agents/:agentId/assign`,
/// merging the authoritative Cloud `conversationId`, `execFloor`, and `scratchRestricted` metadata.
pub fn format_owner_assign_response(
    prepared: &pika_backend::ws_hub::PreparedCloudAgentDispatch,
    daemon_res: &serde_json::Value,
) -> std::result::Result<serde_json::Value, pika_backend::ApiError> {
    let mut val = format_cloud_agent_res_for_rpc(daemon_res)?;
    if let Some(obj) = val.as_object_mut() {
        obj.insert(
            "conversationId".to_owned(),
            serde_json::Value::String(prepared.conversation_id.clone()),
        );
        if !obj.contains_key("execFloor") {
            obj.insert(
                "execFloor".to_owned(),
                serde_json::Value::String(prepared.bounds.exec_floor.as_str().to_owned()),
            );
        }
        if !obj.contains_key("scratchRestricted") {
            let floor = obj
                .get("execFloor")
                .and_then(serde_json::Value::as_str)
                .unwrap_or(prepared.bounds.exec_floor.as_str());
            obj.insert(
                "scratchRestricted".to_owned(),
                serde_json::Value::Bool(floor == "propose-only"),
            );
        }
    }
    Ok(val)
}

pub use pika_backend::ws_hub::{
    commit_late_or_pending_cloud_agent_res_tx, prepare_cloud_agent_dispatch,
};

/// Narrows a Bot's resolved `OwnerDocBatch` tool-effect map to the document-batch tool subset
/// (`document_*`, `memory_read`, `memory_save`, `bot_ask`, `bot_propose_memory`) so that
/// first-turn document comment batches stay safely inside `ConversationDO`'s `4,096`-token fixed
/// system prompt budget (`RFC-014` §4.1) when `PIKA_DOCS` is bound, while preserving exact
/// `PRESET × OwnerDocBatch` policy verdicts (`allow` / `ask` / `deny`) for every kept tool.
fn scope_doc_batch_tool_effects(
    effects: std::collections::BTreeMap<String, pika_core::policy::PolicyEffect>,
) -> std::collections::BTreeMap<String, pika_core::policy::PolicyEffect> {
    effects
        .into_iter()
        .map(|(tool, effect)| {
            let keep = tool.starts_with("document_")
                || matches!(
                    tool.as_str(),
                    "memory_read" | "memory_save" | "bot_ask" | "bot_propose_memory"
                );
            let next = if keep {
                effect
            } else {
                pika_core::policy::PolicyEffect::Deny
            };
            (tool, next)
        })
        .collect()
}

fn scope_doc_batch_turn_policy(
    turn_policy: Option<(
        std::collections::BTreeMap<String, pika_core::policy::PolicyEffect>,
        Vec<String>,
    )>,
) -> Option<(
    std::collections::BTreeMap<String, pika_core::policy::PolicyEffect>,
    Vec<String>,
)> {
    turn_policy.map(|(effects, scopes)| (scope_doc_batch_tool_effects(effects), scopes))
}
/// Resolves the already-chosen recipient conversation, optional Bot policy metadata, optional
/// `needs_init` info, and `ConversationDO POST /__internal/admit` payload for
/// `POST /__internal/doc-batch-admit`. Never chooses or creates a recipient: `to.conversationId`
/// must already be present (chosen once by `do_doc_batch_recipient_resolve`).
pub fn do_doc_batch_admit_resolve<M: pika_core::traits::Meta>(
    meta: &M,
    worker_cfg: &pika_backend::auth::WorkerConfig,
    clock: &dyn pika_core::traits::Clock,
    id_gen: &dyn pika_core::traits::IdGen,
    model_catalog: Option<&pika_core::model_catalog::ModelCatalogResponse>,
    req: &crate::cloud_edge::DocBatchAdmitReq,
) -> pika_backend::split_rpc::CloudDoRpcResult<crate::cloud_edge::DocBatchAdmitResolveResp> {
    do_doc_batch_target_resolve(meta, worker_cfg, clock, id_gen, model_catalog, req, false)
}

/// Resolves the single recipient conversation for a document batch
/// (`POST /__internal/doc-batch-recipient`) without admitting anything, so a lost reply may be
/// retried. Explicit targets keep their id; new Bot targets find or create the deterministic
/// `doc:<docId>` conversation (Edge then initializes and activates it); legacy tried deliveries
/// (`existingBeforeMs`) accept exactly one existing active conversation older than the batch,
/// archived included, and never create a new one.
pub fn do_doc_batch_recipient_resolve<M: pika_core::traits::Meta>(
    meta: &M,
    worker_cfg: &pika_backend::auth::WorkerConfig,
    clock: &dyn pika_core::traits::Clock,
    id_gen: &dyn pika_core::traits::IdGen,
    model_catalog: Option<&pika_core::model_catalog::ModelCatalogResponse>,
    req: &crate::cloud_edge::DocBatchAdmitReq,
) -> pika_backend::split_rpc::CloudDoRpcResult<crate::cloud_edge::DocBatchAdmitResolveResp> {
    let explicit = req
        .to
        .conversation_id
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    if !explicit && let Some(before_ms) = req.existing_before_ms {
        return do_doc_batch_legacy_recipient_resolve(meta, worker_cfg, req, before_ms);
    }
    let mut resp = do_doc_batch_target_resolve(
        meta,
        worker_cfg,
        clock,
        id_gen,
        model_catalog,
        req,
        true,
    );
    if let Some(err) = resp.error.as_mut()
        && err.status == 404
        && err.code == "not_found"
    {
        err.code = "conversation_not_found".to_owned();
    }
    resp
}

/// Legacy tried delivery without a stored recipient: only an existing active conversation older
/// than the batch fits (archived included); none or several fail visibly without creating one.
fn do_doc_batch_legacy_recipient_resolve<M: pika_core::traits::Meta>(
    meta: &M,
    worker_cfg: &pika_backend::auth::WorkerConfig,
    req: &crate::cloud_edge::DocBatchAdmitReq,
    before_ms: i64,
) -> pika_backend::split_rpc::CloudDoRpcResult<crate::cloud_edge::DocBatchAdmitResolveResp> {
    use pika_backend::cloud_auth::validate_cloud_uid;
    use pika_backend::split_rpc::{CloudDoRpcError, CloudDoRpcResult};
    use pika_core::catalog;

    if worker_cfg.cloud_emergency_drain {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(503, "cloud_conv_paused")
                .with_message("cloud conversation execution is temporarily paused"),
        );
    }
    let uid = if req.uid.trim().is_empty() {
        pika_core::DEFAULT_UID
    } else {
        req.uid.trim()
    };
    if !validate_cloud_uid(uid) {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "unsupported_cloud_uid")
                .with_message("Cloud conversations do not support tenant UIDs containing '%'"),
        );
    }
    let doc_id = req.doc_id.trim();
    if doc_id.is_empty()
        || req.batch_id.trim().is_empty()
        || req.occurrence_id.trim().is_empty()
        || req.message.trim().is_empty()
    {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request").with_message(
                "docId, batchId, occurrenceId, and message must be non-empty",
            ),
        );
    }
    let Some(bot_id) = crate::cloud_edge::resolve_doc_batch_target_bot_id(&req.to) else {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request")
                .with_message("to must specify a valid conversationId or botId"),
        );
    };
    let logical_key = format!("doc:{doc_id}");
    let found = meta.read(|r| {
        catalog::find_doc_batch_legacy_conversations(r, &bot_id, &logical_key, before_ms)
    });
    let rows = match found {
        Ok(rows) => rows,
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };
    match rows.as_slice() {
        [only] => CloudDoRpcResult::ok(crate::cloud_edge::DocBatchAdmitResolveResp {
            conversation_id: only.id.clone(),
            bot_id: Some(bot_id),
            bot_epoch: None,
            tool_effects: None,
            allowed_memory_scopes: None,
            needs_init: None,
            admit_body: serde_json::Value::Null,
        }),
        [] => CloudDoRpcResult::err(
            CloudDoRpcError::new(404, "doc_batch_recipient_not_found")
                .with_message("no existing conversation older than the batch fits this delivery"),
        ),
        _ => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "doc_batch_recipient_ambiguous")
                .with_message("more than one existing conversation older than the batch fits this delivery"),
        ),
    }
}

/// Shared resolution behind the recipient route and the legacy admit route.
///
/// 1. If `req.to.conversation_id` is present (`cc_*`): verifies the conversation exists, is
///    `Active`, is `owner_trusted`, and (if owned by a Bot) verifies the Bot exists, is enabled,
///    and is not paused; returns target `conv_id` + Bot policy metadata (`botEpoch`,
///    `toolEffects`, `allowedMemoryScopes`).
/// 2. Else, when `allow_choose` is set: resolves `bot_id` from `to.botId` or
///    `to.sessionId.strip_prefix("bot:")`: verifies the Bot exists, is enabled, and is not paused;
///    looks up an existing `doc:<docId>` Bot conversation via
///    `get_active_bot_conversation_by_logical_key`, or creates a new `BotPersistent`
///    `owner_trusted` conversation via `do_cloud_conv_create` returning hydrated `needs_init` info.
fn do_doc_batch_target_resolve<M: pika_core::traits::Meta>(
    meta: &M,
    worker_cfg: &pika_backend::auth::WorkerConfig,
    clock: &dyn pika_core::traits::Clock,
    id_gen: &dyn pika_core::traits::IdGen,
    model_catalog: Option<&pika_core::model_catalog::ModelCatalogResponse>,
    req: &crate::cloud_edge::DocBatchAdmitReq,
    allow_choose: bool,
) -> pika_backend::split_rpc::CloudDoRpcResult<crate::cloud_edge::DocBatchAdmitResolveResp> {
    use pika_backend::cloud_auth::{validate_cloud_uid, validate_conversation_id};
    use pika_backend::split_rpc::{
        CloudConvConfigRpcReq, CloudConvCreateRpcReq, CloudConvCreateRpcResp, CloudDoRpcError,
        CloudDoRpcResult, do_cloud_conv_config, do_cloud_conv_create,
        resolve_bot_turn_policy_for_trigger,
    };
    use pika_core::catalog::{
        self, CloudLifecycleState, CloudOwnerKind, CloudToolsConfig, CloudTrustClass,
    };
    use pika_core::policy::TriggerKind;

    if worker_cfg.cloud_emergency_drain {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(503, "cloud_conv_paused")
                .with_message("cloud conversation execution is temporarily paused"),
        );
    }

    let uid = if req.uid.trim().is_empty() {
        pika_core::DEFAULT_UID
    } else {
        req.uid.trim()
    };
    if !validate_cloud_uid(uid) {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "unsupported_cloud_uid")
                .with_message("Cloud conversations do not support tenant UIDs containing '%'"),
        );
    }

    let doc_id = req.doc_id.trim();
    let batch_id = req.batch_id.trim();
    let occurrence_id = req.occurrence_id.trim();
    if doc_id.is_empty() || batch_id.is_empty() || occurrence_id.is_empty() {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request")
                .with_message("docId, batchId, and occurrenceId must be non-empty"),
        );
    }
    if req.message.trim().is_empty() {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request").with_message("message must be non-empty"),
        );
    }

    let hydrate_init_body = |conv: &catalog::CloudConversationRow,
                             mut init_body: serde_json::Value,
                             scoped_effects: Option<
                                 &std::collections::BTreeMap<String, pika_core::policy::PolicyEffect>,
                             >|
     -> Result<serde_json::Value, CloudDoRpcError> {
        let cfg_val = do_cloud_conv_config(
            meta,
            worker_cfg,
            model_catalog,
            &CloudConvConfigRpcReq {
                uid: uid.to_owned(),
                conversation_id: conv.id.clone(),
                trigger_kind: Some(TriggerKind::OwnerDocBatch),
                target_doc_id: Some(doc_id.to_owned()),
                target_room: None,
            },
        )
        .into_result()
        .map_err(CloudDoRpcError::from_api)?;
        if cfg_val.get("botDeleted").and_then(serde_json::Value::as_bool) == Some(true) {
            return Err(CloudDoRpcError::new(404, "bot_not_found"));
        }
        if let Some(model_meta) = cfg_val.get("modelMeta")
            && !model_meta.is_null()
            && init_body
                .get("modelMeta")
                .is_none_or(serde_json::Value::is_null)
        {
            init_body["modelMeta"] = model_meta.clone();
        }
        crate::cloud_edge::merge_bot_config_into_init_body(&mut init_body, &cfg_val);
        if let Some(effects) = scoped_effects {
            init_body["toolEffects"] = serde_json::json!(effects);
        }
        Ok(init_body)
    };

    // Branch 1: Explicit target conversationId (`cc_*`).
    if let Some(conv_id) = req
        .to
        .conversation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !validate_conversation_id(conv_id) {
            return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
        }
        let resolved = meta.read(
            |r| -> anyhow::Result<
                Result<crate::cloud_edge::DocBatchAdmitResolveResp, CloudDoRpcError>,
            > {
                if let Some(del) = catalog::get_deleted_cloud_conversation(r, conv_id)? {
                    return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                        .with_details(serde_json::json!({
                            "conversationId": del.conversation_id,
                            "initNonce": del.init_nonce,
                        }))));
                }
                let Some(conv) = catalog::get_cloud_conversation(r, conv_id)? else {
                    return Ok(Err(CloudDoRpcError::new(404, "not_found")));
                };
                match conv.lifecycle_state {
                    CloudLifecycleState::Active => {}
                    CloudLifecycleState::Initializing => {
                        return Ok(Err(CloudDoRpcError::new(409, "conversation_initializing")));
                    }
                    CloudLifecycleState::Sealed => {
                        return Ok(Err(CloudDoRpcError::new(409, "conversation_sealed")));
                    }
                    CloudLifecycleState::Released => {
                        return Ok(Err(CloudDoRpcError::new(410, "conversation_released")));
                    }
                    CloudLifecycleState::Deleting => {
                        return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")));
                    }
                }
                if conv.trust_class != CloudTrustClass::OwnerTrusted {
                    return Ok(Err(CloudDoRpcError::new(409, "immutable_context_mismatch")
                        .with_message(
                            "owner_doc_batch cannot be admitted to an untrusted conversation",
                        )));
                }
                let (bot_id, bot_epoch, turn_policy) = if let Some(ref bid) = conv.bot_id {
                    let Some(bot) = catalog::get_bot_by_id(r, bid)? else {
                        return Ok(Err(CloudDoRpcError::new(404, "bot_not_found")));
                    };
                    if !bot.enabled {
                        return Ok(Err(CloudDoRpcError::new(409, "bot_disabled")));
                    }
                    if bot.paused {
                        return Ok(Err(CloudDoRpcError::new(409, "bot_paused")));
                    }
                    let policy = scope_doc_batch_turn_policy(resolve_bot_turn_policy_for_trigger(
                        r,
                        &conv,
                        TriggerKind::OwnerDocBatch,
                        Some(doc_id),
                        None,
                    )?);
                    (Some(bot.bot_id), Some(bot.bot_epoch.max(1)), policy)
                } else {
                    (None, None, None)
                };
                let pinned =
                    pika_backend::split_rpc::resolve_bot_pinned_memory_for_trigger(
                        r,
                        &conv,
                        TriggerKind::OwnerDocBatch,
                        Some(doc_id),
                        None,
                    )?;
                let mut admit_body = crate::cloud_edge::build_doc_batch_admit_body(
                    req,
                    &conv.id,
                    conv.project_id.as_deref(),
                    bot_epoch,
                    turn_policy.as_ref(),
                );
                crate::cloud_edge::attach_pinned_memory(&mut admit_body, pinned);
                let (tool_effects, allowed_memory_scopes) = match turn_policy {
                    Some((effects, scopes)) => (Some(effects), Some(scopes)),
                    None => (None, None),
                };
                Ok(Ok(crate::cloud_edge::DocBatchAdmitResolveResp {
                    conversation_id: conv.id,
                    bot_id,
                    bot_epoch,
                    tool_effects,
                    allowed_memory_scopes,
                    needs_init: None,
                    admit_body,
                }))
            },
        );
        return match resolved {
            Ok(Ok(resp)) => CloudDoRpcResult::ok(resp),
            Ok(Err(err)) => CloudDoRpcResult::err(err),
            Err(e) => CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            ),
        };
    }

    if !allow_choose {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request")
                .with_message("to.conversationId is required; choose a recipient first"),
        );
    }

    // Branch 2: Bot target -> look up or create deterministic `doc:<docId>` BotPersistent conversation.
    let Some(bot_id) = crate::cloud_edge::resolve_doc_batch_target_bot_id(&req.to) else {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request")
                .with_message("to must specify a valid conversationId or botId"),
        );
    };
    let logical_key = format!("doc:{doc_id}");

    type TurnPolicy = (
        std::collections::BTreeMap<String, pika_core::policy::PolicyEffect>,
        Vec<String>,
    );

    enum BotLookupState {
        Active(Box<crate::cloud_edge::DocBatchAdmitResolveResp>),
        Initializing {
            bot: Box<catalog::BotV2Row>,
            conv: Box<catalog::CloudConversationRow>,
            turn_policy: Option<TurnPolicy>,
            pinned_memory: Option<String>,
        },
        NeedsCreate(Box<catalog::BotV2Row>),
    }

    let lookup = meta.read(|r| -> anyhow::Result<Result<BotLookupState, CloudDoRpcError>> {
        let Some(bot) = catalog::get_bot_by_id(r, &bot_id)? else {
            return Ok(Err(CloudDoRpcError::new(404, "bot_not_found")
                .with_message(format!("bot {bot_id} not found"))));
        };
        if !bot.enabled {
            return Ok(Err(CloudDoRpcError::new(409, "bot_disabled")
                .with_message(format!("bot {bot_id} is disabled"))));
        }
        if bot.paused {
            return Ok(Err(CloudDoRpcError::new(409, "bot_paused")
                .with_message(format!("bot {bot_id} is paused"))));
        }
        let Some(conv) = catalog::get_active_bot_conversation_by_logical_key(
            r,
            &bot.bot_id,
            &logical_key,
        )?
        else {
            return Ok(Ok(BotLookupState::NeedsCreate(Box::new(bot))));
        };
        if conv.trust_class != CloudTrustClass::OwnerTrusted {
            return Ok(Err(CloudDoRpcError::new(409, "immutable_context_mismatch")
                .with_message(
                    "owner_doc_batch cannot be admitted to an untrusted conversation",
                )));
        }
        let turn_policy = scope_doc_batch_turn_policy(resolve_bot_turn_policy_for_trigger(
            r,
            &conv,
            TriggerKind::OwnerDocBatch,
            Some(doc_id),
            None,
        )?);
        match conv.lifecycle_state {
            CloudLifecycleState::Active => {
                let bot_epoch = Some(bot.bot_epoch.max(1));
                let pinned =
                    pika_backend::split_rpc::resolve_bot_pinned_memory_for_trigger(
                        r,
                        &conv,
                        TriggerKind::OwnerDocBatch,
                        Some(doc_id),
                        None,
                    )?;
                let mut admit_body = crate::cloud_edge::build_doc_batch_admit_body(
                    req,
                    &conv.id,
                    conv.project_id.as_deref(),
                    bot_epoch,
                    turn_policy.as_ref(),
                );
                crate::cloud_edge::attach_pinned_memory(&mut admit_body, pinned);
                let (tool_effects, allowed_memory_scopes) = match turn_policy {
                    Some((effects, scopes)) => (Some(effects), Some(scopes)),
                    None => (None, None),
                };
                Ok(Ok(BotLookupState::Active(Box::new(
                    crate::cloud_edge::DocBatchAdmitResolveResp {
                        conversation_id: conv.id,
                        bot_id: Some(bot.bot_id),
                        bot_epoch,
                        tool_effects,
                        allowed_memory_scopes,
                        needs_init: None,
                        admit_body,
                    },
                ))))
            }
            CloudLifecycleState::Initializing => {
                let pinned_memory =
                    pika_backend::split_rpc::resolve_bot_pinned_memory_for_trigger(
                        r,
                        &conv,
                        TriggerKind::OwnerDocBatch,
                        Some(doc_id),
                        None,
                    )?;
                Ok(Ok(BotLookupState::Initializing {
                    bot: Box::new(bot),
                    conv: Box::new(conv),
                    turn_policy,
                    pinned_memory,
                }))
            }
            _ => Ok(Ok(BotLookupState::NeedsCreate(Box::new(bot)))),
        }
    });

    let state = match lookup {
        Ok(Ok(s)) => s,
        Ok(Err(err)) => return CloudDoRpcResult::err(err),
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };

    match state {
        BotLookupState::Active(resp) => CloudDoRpcResult::ok(*resp),
        BotLookupState::Initializing {
            bot,
            conv,
            turn_policy,
            pinned_memory,
        } => {
            let now_ms = clock.now_ms();
            let Some(deadline) = conv.init_deadline_ms.filter(|&d| d > now_ms) else {
                return CloudDoRpcResult::err(
                    CloudDoRpcError::new(503, "cloud_conv_init_expired")
                        .with_message("prior conversation initialization expired; retry shortly"),
                );
            };
            let tools = CloudToolsConfig::parse_json(&conv.tools_json);
            let raw_init_body = serde_json::json!({
                "uid": uid,
                "conversationId": conv.id,
                "initNonce": conv.init_nonce,
                "sessionId": conv.session_id,
                "archiveEpoch": conv.archive_epoch,
                "configRevision": conv.config_revision,
                "dataAccessMode": conv.data_access_mode.as_str(),
                "provider": conv.provider,
                "model": conv.model,
                "thinking": conv.thinking,
                "serviceTier": conv.service_tier,
                "language": conv.language,
                "tools": tools,
                "modelMeta": serde_json::Value::Null,
                "projectId": conv.project_id,
                "ownerKind": conv.owner_kind.as_str(),
                "botId": conv.bot_id,
                "trustClass": conv.trust_class.as_str(),
                "logicalKey": conv.logical_key,
                "releaseAfterMs": conv.release_after_ms,
            });
            let init_body = match hydrate_init_body(
                &conv,
                raw_init_body,
                turn_policy.as_ref().map(|(effects, _)| effects),
            ) {
                Ok(b) => b,
                Err(err) => return CloudDoRpcResult::err(err),
            };
            let bot_epoch = Some(bot.bot_epoch.max(1));
            let mut admit_body = crate::cloud_edge::build_doc_batch_admit_body(
                req,
                &conv.id,
                conv.project_id.as_deref(),
                bot_epoch,
                turn_policy.as_ref(),
            );
            crate::cloud_edge::attach_pinned_memory(&mut admit_body, pinned_memory);
            let (tool_effects, allowed_memory_scopes) = match turn_policy {
                Some((effects, scopes)) => (Some(effects), Some(scopes)),
                None => (None, None),
            };
            CloudDoRpcResult::ok(crate::cloud_edge::DocBatchAdmitResolveResp {
                conversation_id: conv.id,
                bot_id: Some(bot.bot_id),
                bot_epoch,
                tool_effects,
                allowed_memory_scopes,
                needs_init: Some(crate::cloud_edge::DocBatchAdmitNeedsInit {
                    init_nonce: conv.init_nonce,
                    init_deadline_ms: deadline,
                    init_body,
                }),
                admit_body,
            })
        }
        BotLookupState::NeedsCreate(bot) => {
            let create_req = CloudConvCreateRpcReq {
                uid: uid.to_owned(),
                owner_kind: Some(CloudOwnerKind::BotPersistent),
                bot_id: Some(bot.bot_id.clone()),
                trust_class: Some(CloudTrustClass::OwnerTrusted),
                logical_key: Some(logical_key),
                model: bot.default_model.clone(),
                thinking: bot.default_thinking.clone(),
                ..Default::default()
            };
            let created = match do_cloud_conv_create(
                meta,
                worker_cfg,
                clock,
                id_gen,
                model_catalog,
                &create_req,
            )
            .into_result()
            {
                Ok(v) => v,
                Err(api) => return CloudDoRpcResult::err(CloudDoRpcError::from_api(api)),
            };
            let (conv_id, needs_init_raw) = match created {
                CloudConvCreateRpcResp::NeedsInit {
                    conversation,
                    init_nonce,
                    init_deadline_ms,
                    init_body,
                } => (
                    conversation.id,
                    Some((init_nonce, init_deadline_ms, init_body)),
                ),
                CloudConvCreateRpcResp::Existing { conversation } => (conversation.id, None),
            };

            let loaded = meta.read(|r| {
                let conv = catalog::get_cloud_conversation(r, &conv_id)?;
                let policy = match conv.as_ref() {
                    Some(c) => scope_doc_batch_turn_policy(resolve_bot_turn_policy_for_trigger(
                        r,
                        c,
                        TriggerKind::OwnerDocBatch,
                        Some(doc_id),
                        None,
                    )?),
                    None => None,
                };
                let pinned = match conv.as_ref() {
                    Some(c) => pika_backend::split_rpc::resolve_bot_pinned_memory_for_trigger(
                        r,
                        c,
                        TriggerKind::OwnerDocBatch,
                        Some(doc_id),
                        None,
                    )?,
                    None => None,
                };
                Ok((conv, policy, pinned))
            });
            let (conv, turn_policy, pinned_memory) = match loaded {
                Ok((Some(c), p, pin)) => (c, p, pin),
                Ok((None, _, _)) => {
                    return CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found"))
                }
                Err(e) => {
                    return CloudDoRpcResult::err(
                        CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
                    );
                }
            };
            let needs_init = match needs_init_raw {
                Some((init_nonce, init_deadline_ms, init_body)) => {
                    let hydrated = match hydrate_init_body(
                        &conv,
                        init_body,
                        turn_policy.as_ref().map(|(effects, _)| effects),
                    ) {
                        Ok(b) => b,
                        Err(err) => return CloudDoRpcResult::err(err),
                    };
                    Some(crate::cloud_edge::DocBatchAdmitNeedsInit {
                        init_nonce,
                        init_deadline_ms,
                        init_body: hydrated,
                    })
                }
                None => None,
            };
            let bot_epoch = Some(bot.bot_epoch.max(1));
            let mut admit_body = crate::cloud_edge::build_doc_batch_admit_body(
                req,
                &conv.id,
                conv.project_id.as_deref(),
                bot_epoch,
                turn_policy.as_ref(),
            );
            crate::cloud_edge::attach_pinned_memory(&mut admit_body, pinned_memory);
            let (tool_effects, allowed_memory_scopes) = match turn_policy {
                Some((effects, scopes)) => (Some(effects), Some(scopes)),
                None => (None, None),
            };
            CloudDoRpcResult::ok(crate::cloud_edge::DocBatchAdmitResolveResp {
                conversation_id: conv.id,
                bot_id: Some(bot.bot_id),
                bot_epoch,
                tool_effects,
                allowed_memory_scopes,
                needs_init,
                admit_body,
            })
        }
    }
}

/// Validates conversation lifecycle + Bot pause state and (when `req.include_nodes` is `true`)
/// returns online `"cloud_agent_v1"` nodes and `node_agents` checkouts filtered by optional
/// `repoKey` / `folderKey` (`POST /__internal/cloud-agent-nodes`, `RFC-016` Phase A / P2 #12).
pub fn do_cloud_agent_nodes<M: pika_core::traits::Meta>(
    meta: &M,
    transport: &dyn pika_backend::ws_hub::WsTransport,
    req: &crate::cloud_edge::CloudAgentNodesRpcReq,
) -> pika_backend::split_rpc::CloudDoRpcResult<serde_json::Value> {
    use pika_backend::split_rpc::{CloudDoRpcError, CloudDoRpcResult};
    use pika_core::catalog::{self, CloudLifecycleState};

    let guard = meta.read(|r| -> anyhow::Result<Result<Vec<serde_json::Value>, CloudDoRpcError>> {
        if let Some(del) = catalog::get_deleted_cloud_conversation(r, &req.conversation_id)? {
            return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                .with_details(serde_json::json!({
                    "conversationId": del.conversation_id,
                    "initNonce": del.init_nonce,
                }))));
        }
        let Some(conv) = catalog::get_cloud_conversation(r, &req.conversation_id)? else {
            return Ok(Err(CloudDoRpcError::new(404, "not_found")));
        };
        match conv.lifecycle_state {
            CloudLifecycleState::Active => {}
            CloudLifecycleState::Released => {
                return Ok(Err(CloudDoRpcError::new(410, "conversation_released")));
            }
            CloudLifecycleState::Sealed => {
                return Ok(Err(CloudDoRpcError::new(409, "conversation_sealed")));
            }
            CloudLifecycleState::Initializing => {
                return Ok(Err(CloudDoRpcError::new(409, "conversation_initializing")));
            }
            CloudLifecycleState::Deleting => {
                return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")));
            }
        }
        if let Some(ref bot_id) = conv.bot_id {
            let Some(bot) = catalog::get_bot_by_id(r, bot_id)? else {
                return Ok(Err(CloudDoRpcError::new(404, "bot_not_found")));
            };
            if !bot.enabled {
                return Ok(Err(CloudDoRpcError::new(409, "bot_disabled")));
            }
            if bot.paused {
                return Ok(Err(CloudDoRpcError::new(409, "bot_paused")));
            }
        }
        if !req.include_nodes {
            return Ok(Ok(Vec::new()));
        }
        let rows = r.query(
            "SELECT DISTINCT node_id, project_key, project_root, project_name \
             FROM node_agents \
             WHERE kind = 'agent' AND archived = 0 AND project_key IS NOT NULL \
             LIMIT 500",
            &[],
        )?;
        let mut checkouts = Vec::with_capacity(rows.len());
        for row in rows {
            let node_id = row.get_str(0)?.to_owned();
            let project_key = row.get_str(1)?.to_owned();
            let project_root = row.get_opt_str(2)?.map(str::to_owned);
            let project_name = row.get_opt_str(3)?.map(str::to_owned);
            checkouts.push(serde_json::json!({
                "nodeId": node_id,
                "projectKey": project_key,
                "projectRoot": project_root,
                "projectName": project_name,
            }));
        }
        Ok(Ok(checkouts))
    });

    let checkouts = match guard {
        Ok(Ok(v)) => v,
        Ok(Err(err)) => return CloudDoRpcResult::err(err),
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };
    if !req.include_nodes {
        return CloudDoRpcResult::ok(serde_json::json!({ "ok": true }));
    }
    match pika_backend::ws_hub::http_nodes_list(meta, transport) {
        Ok(nodes_val) => CloudDoRpcResult::ok(crate::cloud_edge::filter_online_cloud_agent_v1_nodes(
            &nodes_val,
            &checkouts,
            req.repo_key.as_deref(),
            req.folder_key.as_deref(),
        )),
        Err(err) => CloudDoRpcResult::err(CloudDoRpcError::new(err.status, err.error)),
    }
}

/// Parses an interval schedule spec (e.g. `"60s"`, `"15m"`, `"4h"`, `"1d"`) into milliseconds
/// clamped to `[60_000, 30 * 86_400_000]`.
pub fn parse_interval_spec_ms(spec: &str) -> i64 {
    const MIN_MS: i64 = 60_000;
    const DEFAULT_MS: i64 = 3_600_000;
    const MAX_MS: i64 = 30 * 86_400_000;

    let s = spec.trim().to_ascii_lowercase();
    if s.is_empty() {
        return DEFAULT_MS;
    }
    let (num_str, mult) = if let Some(n) = s.strip_suffix('s') {
        (n, 1_000i64)
    } else if let Some(n) = s.strip_suffix('m') {
        (n, 60_000i64)
    } else if let Some(n) = s.strip_suffix('h') {
        (n, 3_600_000i64)
    } else if let Some(n) = s.strip_suffix('d') {
        (n, 86_400_000i64)
    } else {
        (s.as_str(), 60_000i64)
    };
    let Ok(val) = num_str.trim().parse::<i64>() else {
        return DEFAULT_MS;
    };
    if val <= 0 {
        return DEFAULT_MS;
    }
    val.saturating_mul(mult).clamp(MIN_MS, MAX_MS)
}

/// Advances a recurring Bot automation's `next_run_at` strictly past `now_ms` (`None` for `"once"`).
pub fn compute_next_automation_run_at(
    auto: &pika_core::catalog::BotAutomationV2Row,
    slot_ms: i64,
    now_ms: i64,
) -> Option<i64> {
    if auto.trigger_kind == "once" {
        return None;
    }
    let step_ms = match auto.trigger_kind.as_str() {
        "interval" | "look_around" => parse_interval_spec_ms(&auto.schedule_spec),
        _ => 3_600_000, // safe 1-hour advance for cron slots until full cron-tz evaluator lands
    };
    let mut next = slot_ms.saturating_add(step_ms);
    if next <= now_ms {
        let delta = now_ms.saturating_sub(slot_ms);
        let steps = (delta / step_ms).saturating_add(1);
        next = slot_ms.saturating_add(steps.saturating_mul(step_ms));
    }
    Some(next)
}

/// Settles a waking `PikaDO` Wait after a `POST /__internal/admit` attempt (`WaitLifecycle.tla`),
/// releasing `quota_held` strictly once on `Delivered` or `PermanentReject` and leaving waking on
/// `TransientRetry`.
pub fn settle_wait_after_admit_tx<M: pika_core::traits::Meta>(
    meta: &M,
    wait_id: &str,
    outcome: crate::cloud_edge::InternalAdmitSendOutcome,
    now_ms: i64,
) -> anyhow::Result<bool> {
    let settle_kind = match outcome {
        crate::cloud_edge::InternalAdmitSendOutcome::Delivered => {
            pika_core::catalog::WaitSettleOutcome::Delivered
        }
        crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject => {
            pika_core::catalog::WaitSettleOutcome::DeadLetter
        }
        crate::cloud_edge::InternalAdmitSendOutcome::TransientRetry => return Ok(false),
    };
    meta.tx(|tx| pika_core::catalog::settle_wait_tx(tx, wait_id, settle_kind, now_ms))
}

/// Settles a dispatched `bot_schedule_claims` row after a `POST /__internal/admit` attempt
/// (`RFC-016` §3.1). On terminal `"cancelled"`, projects/coalesces a `bot_failure` `AttentionItem`.
pub fn settle_schedule_after_admit_tx<M: pika_core::traits::Meta>(
    meta: &M,
    claim: &pika_core::catalog::BotScheduleClaimRow,
    is_once: bool,
    outcome: crate::cloud_edge::InternalAdmitSendOutcome,
    now_ms: i64,
) -> anyhow::Result<bool> {
    settle_schedule_after_admit_tx_with_ws(meta, None, claim, is_once, outcome, now_ms)
}

/// Like [`settle_schedule_after_admit_tx`], also broadcasting `attention_updated` when a terminal
/// schedule cancellation projects a `bot_failure` `AttentionItem`.
pub fn settle_schedule_after_admit_tx_with_ws<M: pika_core::traits::Meta>(
    meta: &M,
    ws_transport: Option<&dyn pika_backend::ws_hub::WsTransport>,
    claim: &pika_core::catalog::BotScheduleClaimRow,
    is_once: bool,
    outcome: crate::cloud_edge::InternalAdmitSendOutcome,
    now_ms: i64,
) -> anyhow::Result<bool> {
    let terminal = match outcome {
        crate::cloud_edge::InternalAdmitSendOutcome::Delivered => {
            if is_once {
                "once_completed"
            } else {
                "settled"
            }
        }
        crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject => "cancelled",
        crate::cloud_edge::InternalAdmitSendOutcome::TransientRetry => {
            if now_ms >= claim.retry_until_ms {
                "cancelled"
            } else {
                return Ok(false);
            }
        }
    };
    let (settled, projected) = meta.tx(|tx| {
        let settled = pika_core::catalog::settle_schedule_claim_tx(
            tx,
            &claim.automation_id,
            claim.schedule_rev,
            claim.utc_slot_ms,
            terminal,
            now_ms,
        )?;
        let projected = if settled && terminal == "cancelled" {
            Some(pika_backend::bots::project_schedule_failure_tx(tx, claim, now_ms)?)
        } else {
            None
        };
        Ok((settled, projected))
    })?;
    if let (Some(tr), Some(item)) = (ws_transport, projected.as_ref()) {
        pika_backend::ws_hub::broadcast_attention_item(tr, item);
    }
    Ok(settled)
}

/// Resolves the optional `projectId` for a `bot_webhook_outbox` row from its frozen envelope,
/// falling back to the stored `bot_webhooks.project_id` column.
pub fn resolve_webhook_outbox_project_id(
    r: &dyn pika_core::traits::MetaRead,
    row: &pika_core::catalog::BotWebhookOutboxRow,
) -> anyhow::Result<Option<String>> {
    if let Some(pid) = crate::cloud_edge::extract_webhook_envelope_project_id(&row.serialized_envelope)
    {
        return Ok(Some(pid));
    }
    Ok(pika_core::catalog::get_bot_webhook_by_id(r, &row.webhook_id)?.and_then(|h| h.project_id))
}

/// The conversation that a persistent schedule continues: its last one, else the live one of its key.
/// An archived one is left alone, as in every lookup by key, and the next run opens a new one.
pub fn find_persistent_schedule_conversation(
    r: &dyn pika_core::traits::MetaRead,
    auto: &pika_core::catalog::BotAutomationV2Row,
) -> anyhow::Result<Option<String>> {
    use pika_core::catalog;
    if let Some(ref last_cid) = auto.last_conv_id
        && let Some(c) = catalog::get_cloud_conversation(r, last_cid)?
        && c.lifecycle_state == catalog::CloudLifecycleState::Active
        && !c.archived
    {
        return Ok(Some(c.id));
    }
    let key = format!("auto:{}", auto.id);
    let live = catalog::get_active_bot_conversation_by_logical_key(r, &auto.bot_id, &key)?;
    Ok(live.map(|c| c.id))
}

/// What the owner calls the webhook behind a delivery, for the name of its run and for its failures.
pub fn resolve_webhook_display_name(
    r: &dyn pika_core::traits::MetaRead,
    row: &pika_core::catalog::BotWebhookOutboxRow,
) -> anyhow::Result<String> {
    Ok(pika_core::catalog::get_bot_webhook_by_id(r, &row.webhook_id)?
        .map(|hook| hook.name.trim().to_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Webhook".to_owned()))
}

/// Resolves an optional logical `projectId` bound to a `#room` (`relay_rooms.project_key`),
/// supporting both direct logical `projects.id` values and legacy physical `repo:*`/`local:*` keys.
pub fn resolve_room_logical_project_id(
    r: &dyn pika_core::traits::MetaRead,
    room_name: &str,
) -> anyhow::Result<Option<String>> {
    use pika_core::traits::MetaReadExt;
    let Some(raw_key) = r
        .query_scalar::<Option<String>>(
            "SELECT project_key FROM relay_rooms WHERE name = ?1 LIMIT 1",
            pika_core::sql_params!(room_name),
        )?
        .flatten()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    if pika_core::catalog::get_project(r, &raw_key)?.is_some() {
        return Ok(Some(raw_key));
    }
    pika_core::catalog::resolve_legacy_physical_project_id(r, &raw_key)
}

/// Prepares the `ConversationDO POST /__internal/admit` payload for an isolated
/// `untrusted_external` `hook:<receiptId>` webhook delivery, attaching resolved Rust IAM
/// `toolEffects` + `allowedMemoryScopes` for `TriggerKind::ExternalWebhook` (`RFC-016` §3.4).
pub fn prepare_webhook_outbox_admit_body(
    r: &dyn pika_core::traits::MetaRead,
    row: &pika_core::catalog::BotWebhookOutboxRow,
    conv: &pika_core::catalog::CloudConversationRow,
    bot_epoch: i64,
) -> anyhow::Result<Option<serde_json::Value>> {
    use pika_core::catalog::{CloudLifecycleState, CloudTrustClass};
    use pika_core::policy::TriggerKind;
    if conv.lifecycle_state != CloudLifecycleState::Active
        || conv.trust_class != CloudTrustClass::UntrustedExternal
        || conv.bot_id.as_deref() != Some(row.bot_id.as_str())
    {
        return Ok(None);
    }
    let turn_policy = pika_backend::split_rpc::resolve_bot_turn_policy_for_trigger(
        r,
        conv,
        TriggerKind::ExternalWebhook,
        None,
        None,
    )?;
    let pinned = pika_backend::split_rpc::resolve_bot_pinned_memory_for_trigger(
        r,
        conv,
        TriggerKind::ExternalWebhook,
        None,
        None,
    )?;
    let mut body = crate::cloud_edge::build_webhook_admit_body(
        row,
        conv,
        bot_epoch,
        turn_policy.as_ref(),
    );
    crate::cloud_edge::attach_pinned_memory(&mut body, pinned);
    Ok(Some(body))
}

/// Settles a `bot_webhook_outbox` row after a `ConversationDO POST /__internal/admit` attempt:
/// `Delivered` -> `"settled"`, `PermanentReject` -> `"dead_letter"`, `TransientRetry` ->
/// `"expired"` once `now_ms >= row.expires_at` (otherwise keeps retrying until `expires_at`).
/// On terminal `"dead_letter"` or `"expired"`, projects/coalesces a `bot_failure` `AttentionItem`.
pub fn settle_webhook_outbox_after_admit_tx<M: pika_core::traits::Meta>(
    meta: &M,
    row: &pika_core::catalog::BotWebhookOutboxRow,
    outcome: crate::cloud_edge::InternalAdmitSendOutcome,
    now_ms: i64,
) -> anyhow::Result<bool> {
    settle_webhook_outbox_after_admit_tx_with_ws(meta, None, row, outcome, now_ms)
}

/// Like [`settle_webhook_outbox_after_admit_tx`], also broadcasting `attention_updated` when a
/// terminal webhook failure projects a `bot_failure` `AttentionItem`.
pub fn settle_webhook_outbox_after_admit_tx_with_ws<M: pika_core::traits::Meta>(
    meta: &M,
    ws_transport: Option<&dyn pika_backend::ws_hub::WsTransport>,
    row: &pika_core::catalog::BotWebhookOutboxRow,
    outcome: crate::cloud_edge::InternalAdmitSendOutcome,
    now_ms: i64,
) -> anyhow::Result<bool> {
    let terminal = match outcome {
        crate::cloud_edge::InternalAdmitSendOutcome::Delivered => "settled",
        crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject => "dead_letter",
        crate::cloud_edge::InternalAdmitSendOutcome::TransientRetry => {
            if now_ms >= row.expires_at {
                "expired"
            } else {
                return Ok(false);
            }
        }
    };
    let (settled, projected) = meta.tx(|tx| {
        let settled =
            pika_core::catalog::settle_webhook_outbox_tx(tx, &row.receipt_id, terminal, now_ms)?;
        let projected = if settled && matches!(terminal, "dead_letter" | "expired") {
            let conv_opt = (!row.conv_id.trim().is_empty()).then_some(row.conv_id.as_str());
            let label = resolve_webhook_display_name(tx, row)?;
            let title = format!("{label} failed");
            let body = if terminal == "expired" {
                "The webhook delivery could not start a run in time and expired."
            } else {
                "The webhook delivery was rejected and did not start a run."
            };
            let meta_json = serde_json::json!({
                "sourceKind": "webhook",
                "webhookId": row.webhook_id,
                "webhookName": label,
                "receiptId": row.receipt_id,
                "terminalState": terminal,
            })
            .to_string();
            let res = pika_core::catalog::open_or_coalesce_incident_attention_tx(
                tx,
                &pika_core::catalog::IncidentAttentionParams {
                    kind: "bot_failure",
                    source: "pika",
                    bot_id: Some(&row.bot_id),
                    node_id: None,
                    conv_id: conv_opt,
                    doc_id: None,
                    title: Some(&title),
                    body: Some(body),
                    target_summary: Some(&label),
                    metadata_json: Some(&meta_json),
                    priority: "high",
                },
                now_ms,
            )?;
            Some(res.item)
        } else {
            None
        };
        Ok((settled, projected))
    })?;
    if let (Some(tr), Some(item)) = (ws_transport, projected.as_ref()) {
        pika_backend::ws_hub::broadcast_attention_item(tr, item);
    }
    Ok(settled)
}

/// Prepares the `ConversationDO POST /__internal/admit` payload for a `#room` Bot mention
/// (`relay_cloud_deliveries`), validating immutable `trustClass` match and attaching per-turn
/// `toolEffects` + `allowedMemoryScopes` scoped to `targetRoom` (`RFC-016` §5.1).
pub fn prepare_room_delivery_admit_body(
    r: &dyn pika_core::traits::MetaRead,
    delivery: &pika_core::catalog::RelayCloudDeliveryRow,
    conv: &pika_core::catalog::CloudConversationRow,
) -> anyhow::Result<Option<serde_json::Value>> {
    use pika_core::catalog::CloudLifecycleState;
    use pika_core::policy::TriggerKind;
    if conv.lifecycle_state != CloudLifecycleState::Active
        || conv.trust_class.as_str() != delivery.trust_class
        || conv.bot_id.as_deref() != Some(delivery.bot_id.as_str())
    {
        return Ok(None);
    }
    let trigger_kind = match delivery.trigger_kind.as_str() {
        "room_mention_owner" => TriggerKind::RoomMentionOwner,
        "room_mention_non_owner" => TriggerKind::RoomMentionNonOwner,
        _ => return Ok(None),
    };
    let turn_policy = pika_backend::split_rpc::resolve_bot_turn_policy_for_trigger(
        r,
        conv,
        trigger_kind,
        None,
        Some(&delivery.room),
    )?;
    let pinned = pika_backend::split_rpc::resolve_bot_pinned_memory_for_trigger(
        r,
        conv,
        trigger_kind,
        None,
        Some(&delivery.room),
    )?;
    let mut body = crate::cloud_edge::build_room_mention_admit_body(
        delivery,
        conv,
        turn_policy.as_ref(),
    );
    crate::cloud_edge::attach_pinned_memory(&mut body, pinned);
    Ok(Some(body))
}

/// Settles or schedules retry backoff for a `relay_cloud_deliveries` row after a
/// `ConversationDO POST /__internal/admit` attempt (`RFC-016` §5.1).
/// On terminal `"dead_letter"`, projects/coalesces a `bot_failure` `AttentionItem`.
pub fn settle_room_delivery_after_admit_tx<M: pika_core::traits::Meta>(
    meta: &M,
    delivery: &pika_core::catalog::RelayCloudDeliveryRow,
    outcome: crate::cloud_edge::InternalAdmitSendOutcome,
    now_ms: i64,
) -> anyhow::Result<bool> {
    settle_room_delivery_after_admit_tx_with_ws(meta, None, delivery, outcome, now_ms)
}

/// Like [`settle_room_delivery_after_admit_tx`], also broadcasting `attention_updated` when a
/// terminal room delivery dead-letter projects a `bot_failure` `AttentionItem`.
pub fn settle_room_delivery_after_admit_tx_with_ws<M: pika_core::traits::Meta>(
    meta: &M,
    ws_transport: Option<&dyn pika_backend::ws_hub::WsTransport>,
    delivery: &pika_core::catalog::RelayCloudDeliveryRow,
    outcome: crate::cloud_edge::InternalAdmitSendOutcome,
    now_ms: i64,
) -> anyhow::Result<bool> {
    match outcome {
        crate::cloud_edge::InternalAdmitSendOutcome::Delivered => meta.tx(|tx| {
            pika_core::catalog::settle_relay_cloud_delivery_tx(
                tx,
                &delivery.delivery_id,
                "delivered",
                None,
                now_ms,
            )
        }),
        crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject => {
            let (settled, projected) = meta.tx(|tx| {
                let settled = pika_core::catalog::settle_relay_cloud_delivery_tx(
                    tx,
                    &delivery.delivery_id,
                    "dead_letter",
                    None,
                    now_ms,
                )?;
                let projected = if settled {
                    let title = format!("Bot #{} delivery failed", delivery.room);
                    let body = format!(
                        "Room mention delivery {} in #{} dead-lettered.",
                        delivery.delivery_id, delivery.room
                    );
                    let meta_json = serde_json::json!({
                        "sourceKind": "room_delivery",
                        "deliveryId": delivery.delivery_id,
                        "room": delivery.room,
                        "msgId": delivery.msg_id,
                        "terminalState": "dead_letter",
                    })
                    .to_string();
                    let res = pika_core::catalog::open_or_coalesce_incident_attention_tx(
                        tx,
                        &pika_core::catalog::IncidentAttentionParams {
                            kind: "bot_failure",
                            source: "pika",
                            bot_id: Some(&delivery.bot_id),
                            node_id: None,
                            conv_id: None,
                            doc_id: None,
                            title: Some(&title),
                            body: Some(&body),
                            target_summary: Some(&delivery.room),
                            metadata_json: Some(&meta_json),
                            priority: "high",
                        },
                        now_ms,
                    )?;
                    Some(res.item)
                } else {
                    None
                };
                Ok((settled, projected))
            })?;
            if let (Some(tr), Some(item)) = (ws_transport, projected.as_ref()) {
                pika_backend::ws_hub::broadcast_attention_item(tr, item);
            }
            Ok(settled)
        }
        crate::cloud_edge::InternalAdmitSendOutcome::TransientRetry => {
            let shift = u32::try_from(delivery.attempts.clamp(0, 5)).unwrap_or(5);
            let retry_at =
                now_ms.saturating_add(CONTROL_PLANE_ALARM_RETRY_MS.saturating_mul(1i64 << shift));
            meta.tx(|tx| {
                pika_core::catalog::settle_relay_cloud_delivery_tx(
                    tx,
                    &delivery.delivery_id,
                    "dispatched",
                    Some(retry_at),
                    now_ms,
                )
            })
        }
    }
}

/// Re-pushes `bot_epoch_sync { botId, minEpoch }` to connected `"cloud_agent_v1"` nodes whose
/// persisted `bot_node_epoch_acks.acked_epoch` still lags `bots.bot_epoch` (`RFC-015` §4.1,
/// `RFC-016` §2.2). Returns the number of bots that still have at least one lagging connected
/// control-capable node.
pub fn retry_lagging_bot_epoch_syncs<M: pika_core::traits::Meta>(
    meta: &M,
    transport: &dyn pika_backend::ws_hub::WsTransport,
) -> anyhow::Result<usize> {
    let connected = pika_backend::ws_hub::list_connected_control_node_ids(transport);
    if connected.is_empty() {
        return Ok(0);
    }
    let lagging_entries: Vec<(String, i64, std::collections::BTreeSet<String>)> = meta.read(|r| {
        let epochs = pika_core::catalog::list_all_bot_min_epochs(r)?;
        let mut lagging = Vec::new();
        for (bot_id, bot_epoch) in epochs {
            if bot_epoch <= 1 {
                let is_paused = pika_core::catalog::get_bot_by_id(r, &bot_id)?
                    .is_some_and(|b| b.paused);
                if !is_paused {
                    continue;
                }
            }
            let acks = pika_core::catalog::list_bot_node_epoch_acks(r, &bot_id)?;
            let lagging_nodes: std::collections::BTreeSet<String> = connected
                .iter()
                .filter(|nid| {
                    acks.iter()
                        .find(|a| a.node_id == **nid)
                        .is_none_or(|a| a.acked_epoch < bot_epoch)
                })
                .cloned()
                .collect();
            if !lagging_nodes.is_empty() {
                lagging.push((bot_id, bot_epoch, lagging_nodes));
            }
        }
        Ok(lagging)
    })?;
    if lagging_entries.is_empty() {
        return Ok(0);
    }
    let conns = transport.list_conns_with_tag(pika_backend::ws_hub::WsKind::Node.kind_tag());
    for (bot_id, bot_epoch, lagging_nodes) in &lagging_entries {
        let frame = serde_json::json!({
            "type": "bot_epoch_sync",
            "botId": bot_id,
            "minEpoch": bot_epoch,
        })
        .to_string();
        for (cid, att) in &conns {
            if att.kind == pika_backend::ws_hub::WsKind::Node
                && att.hello_done
                && att.has_cloud_agent_v1()
                && att
                    .node_id
                    .as_deref()
                    .is_some_and(|nid| lagging_nodes.contains(nid))
            {
                let _ = transport.send_text(cid, &frame);
            }
        }
    }
    Ok(lagging_entries.len())
}

/// Whether a WebSocket event that just arrived has control-plane work due now and should arm
/// the alarm immediately (fresh Agent event, node hello waking a wait, or a due room delivery).
pub fn should_arm_control_plane_alarm(
    r: &dyn pika_core::traits::MetaRead,
    now_ms: i64,
    is_cloud_agent_event: bool,
    is_node_hello: bool,
    is_relay_send: bool,
) -> anyhow::Result<bool> {
    Ok((is_cloud_agent_event
        && !pika_core::catalog::list_pending_cloud_agent_wakes(r, now_ms, 1)?.is_empty())
        || (is_node_hello && !pika_core::catalog::list_waking_waits(r, now_ms, 1)?.is_empty())
        || (is_relay_send
            && !pika_core::catalog::list_due_relay_cloud_deliveries(r, now_ms, 1)?.is_empty()))
}

/// The alarm time after a WebSocket frame: now for control-plane work due now, else the oldest
/// mailbox expiry for a relay send, or none when there is nothing to wake for.
pub fn alarm_after_ws_message(
    r: &dyn pika_core::traits::MetaRead,
    now_ms: i64,
    is_cloud_agent_event: bool,
    is_node_hello: bool,
    is_relay_send: bool,
) -> anyhow::Result<Option<i64>> {
    if should_arm_control_plane_alarm(r, now_ms, is_cloud_agent_event, is_node_hello, is_relay_send)?
    {
        return Ok(Some(now_ms));
    }
    if is_relay_send {
        return pika_backend::ws_hub::next_relay_mailbox_expiry_ms(r);
    }
    Ok(None)
}

/// The alarm time after a `/__internal/cloud-conv-tools` write: the oldest mailbox expiry, if any.
pub fn mailbox_alarm_ms<M: pika_core::traits::Meta>(meta: &M) -> anyhow::Result<Option<i64>> {
    meta.read(|r| pika_backend::ws_hub::next_relay_mailbox_expiry_ms(r))
}

/// Expires relay mailbox rows (telling their senders over the live sockets), then plans the alarm.
pub fn plan_alarm_with_ws<M: pika_core::traits::Meta>(
    cfg: &pika_core::EngineConfig,
    meta: &M,
    transport: &dyn pika_backend::ws_hub::WsTransport,
    now_ms: i64,
    uid: &str,
) -> anyhow::Result<AlarmPlan> {
    pika_backend::ws_hub::expire_relay_mailbox(
        meta,
        Some(transport),
        now_ms,
        pika_backend::ws_hub::MAILBOX_TTL_MS,
    )?;
    plan_alarm_jobs(cfg, meta, now_ms, uid).map_err(anyhow::Error::new)
}

/// Reads the earliest future (`> now_ms`) retry or schedule wakeup across
/// `relay_cloud_deliveries`, `cloud_abort_outbox`, and `bot_automations` after an alarm
/// drain pass so transient backoff retries and newly advanced schedules are never stranded
/// without a follow-up `PikaDO` alarm (`P1-8`).
pub fn next_control_plane_retry_alarm_ms(
    r: &dyn pika_core::traits::MetaRead,
    now_ms: i64,
) -> anyhow::Result<Option<i64>> {
    let next_room_retry = pika_core::catalog::next_relay_cloud_delivery_retry_after(r, now_ms)?;
    let next_abort_retry = pika_core::catalog::next_cloud_abort_retry_after(r, now_ms)?;
    let next_auto_run = pika_core::catalog::next_bot_automation_run_after(r, now_ms)?;
    let next_claim_expiry = pika_core::catalog::next_schedule_claim_expiry_ms(r, now_ms)?;
    let next_delivery_retry = pika_core::catalog::next_delivery_retry_after_ms(r, now_ms)?;
    let next_scheduled_release =
        pika_core::catalog::earliest_pending_release_after_ms(r, now_ms)?;
    let next_agent_question = pika_core::catalog::next_agent_question_due_ms(r, now_ms)?;
    Ok([
        next_room_retry,
        next_abort_retry,
        next_auto_run,
        next_claim_expiry,
        next_delivery_retry,
        next_scheduled_release,
        next_agent_question,
    ]
    .into_iter()
    .flatten()
    .min())
}

/// Computes the next `PikaDO` alarm timestamp across maintenance deadlines, pending WS hellos,
/// disabled Cloud maintenance deferrals, scheduled future control-plane retries, failed queue
/// sends, and remaining unsettled Bot/Wait/Pause control-plane work (`RFC-016` Phase A / P1 #4 /
/// `P1-8` — zero infinite 5 s spin and zero stranded transient retries!).
#[allow(clippy::too_many_arguments)]
pub fn compute_alarm_next_ms(
    plan: &AlarmPlan,
    next_ws_ms: Option<i64>,
    defer_next_alarm_ms: Option<i64>,
    next_retry_alarm_ms: Option<i64>,
    queue_send_failed: bool,
    lagging_epoch_syncs: usize,
    remaining_cloud_aborts_due: bool,
    remaining_waking_waits_due: bool,
    remaining_bot_automations_due: bool,
    cloud_conv_dispatch_available: bool,
    now_ms: i64,
) -> Option<i64> {
    let queue_retry_ms =
        queue_send_failed.then(|| now_ms.saturating_add(CONTROL_PLANE_ALARM_RETRY_MS));
    let epoch_sync_retry_ms =
        (lagging_epoch_syncs > 0).then(|| now_ms.saturating_add(CONTROL_PLANE_ALARM_RETRY_MS));
    let conv_control_due =
        remaining_cloud_aborts_due || remaining_waking_waits_due || remaining_bot_automations_due;
    let conv_control_retry_ms = conv_control_due.then(|| {
        let delay = if cloud_conv_dispatch_available {
            CONTROL_PLANE_ALARM_RETRY_MS
        } else {
            CLOUD_DISABLED_DEFER_MS
        };
        now_ms.saturating_add(delay)
    });
    let scheduled_retry_ms = next_retry_alarm_ms.map(|ts| {
        let min_floor = if cloud_conv_dispatch_available {
            now_ms.saturating_add(1_000)
        } else {
            now_ms.saturating_add(CLOUD_DISABLED_DEFER_MS)
        };
        ts.max(min_floor)
    });
    [
        plan.next_alarm_ms,
        next_ws_ms,
        defer_next_alarm_ms,
        scheduled_retry_ms,
        queue_retry_ms,
        epoch_sync_retry_ms,
        conv_control_retry_ms,
    ]
    .into_iter()
    .flatten()
    .min()
}

#[cfg(target_arch = "wasm32")]
mod wasm_do {
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;
    use std::future::Future;
    use std::pin::{Pin, pin};
    use std::rc::Rc;
    use std::sync::{Arc, OnceLock};
    use std::task::{Context, Poll, Waker};
    use std::time::Duration;

    use futures_util::future::{Either, select};
    use pika_backend::ApiError;
    use pika_backend::auth::{
        AuthError, IceServersResponse, TurnHttpClient, cloudflare_turn_url,
        parse_cloudflare_turn_response,
    };
    use pika_backend::handlers::attention_routes::{
        AttentionResolveRequest, AttentionResolveRpcReq, resolve_attention_item,
    };
    use pika_backend::handlers::{
        DispatchEffects, HandlerContext, HttpResponse, PreflightOutcome, PreflightRequest,
        finalize_http_response, handle_http_request_preflighted, ingest_core_err_api,
        preflight_http_request,
    };
    use pika_backend::jobs::JobMessage;
    use pika_backend::platform::{
        DO_MAX_COMMIT_BATCH_BYTES, DO_MAX_CONTROL_RPC_BYTES, DO_MAX_JOB_COMMIT_RPC_BYTES,
        IsolateCaps,
    };
    use pika_backend::route_table::RouteId;
    use pika_backend::split_rpc::{
        AttentionLookupRpcReq, AuthNodeReq, AuthOwnerReq, CloudConvAccessRpcReq,
        CloudConvActivateRpcReq, CloudConvActivateRpcResp, CloudConvApprovalProjectionRpcReq,
        CloudConvApprovalSnapshotRpcReq, CloudConvBeginReleaseRpcReq, CloudConvBeginSealRpcReq,
        CloudConvBotBudgetCheckRpcReq, CloudConvBotBudgetRecordRpcReq,
        CloudConvClearSealBarrierRpcReq, CloudConvConfigRpcReq, CloudConvCreateRpcReq,
        CloudConvCreateRpcResp, CloudConvDeleteRpcReq, CloudConvLatchRpcReq, CloudConvListRpcReq,
        CloudConvMetaRpcReq, CloudConvPatchRpcReq, CloudConvPauseCutoffAckRpcReq,
        CloudConvPolicyDecisionRpcReq, CloudConvReleaseRpcReq, CloudConvRepairBeginRpcReq,
        CloudConvRepairCompleteRpcReq, CloudConvRepairFailedRpcReq, CloudConvSealRpcReq,
        CloudConvSyncPurgeDoneRpcReq,
        CloudConvNodeTurnVerifyRpcReq, CloudConvToolRpcReq, CloudConvWaitAction,
        CloudConvWaitSettleRpcReq, CloudConvWaitsRpcReq, CloudDoRpcError,
        CloudDoRpcResult, CloudMaintBeginRpcReq, CloudMaintCommitRpcReq, CloudMemoryCreateRpcReq,
        CloudMemoryReadRpcReq, CompactTombstonesPageReq, HerderRunDocReq, HerderRunPageReq,
        HerderRunPlanReq, IngestHeadsReq, IngestHeadsRpcOutcome, JobCommitRpcReq, NoObjects,
        PreflightRpcReq, ReadPinPageOutcome, ReadPinPageReq, ReadPinRpcReq, ReadSealedFallbackReq,
        ReadTailChunkReq, RegisterIntentsReq, SearchPlanRpcOutcome, SearchPlanRpcReq,
        SearchResolveRpcReq, SessionReadPlanReq, StreamDeletedReq, do_acquire_read_pin,
        do_attention_lookup, do_auth_node, do_auth_owner, do_cloud_conv_activate,
        do_cloud_conv_approval_projection, do_cloud_conv_approval_snapshot,
        do_cloud_conv_begin_release, do_cloud_conv_begin_seal, do_cloud_conv_bot_budget_check,
        do_cloud_conv_bot_budget_record, do_cloud_conv_clear_seal_barrier, do_cloud_conv_config,
        do_cloud_conv_create, do_cloud_conv_create_with_ws, do_cloud_conv_delete_with_ws,
        do_cloud_conv_get, do_cloud_conv_latch, do_cloud_conv_list,
        do_cloud_conv_memory_create, do_cloud_conv_memory_read, do_cloud_conv_meta,
        do_cloud_conv_patch, do_cloud_conv_pause_cutoff_ack, do_cloud_conv_policy_decision,
        do_cloud_conv_node_turn_verify, do_cloud_conv_release, do_cloud_conv_repair_begin,
        do_cloud_conv_repair_complete, do_cloud_conv_repair_failed, do_cloud_conv_tool,
        do_cloud_conv_seal, do_cloud_conv_sync_purge_done, do_cloud_conv_wait_settle,
        do_cloud_conv_waits, do_cloud_magpie_creds, do_cloud_maint_begin, do_cloud_maint_commit,
        do_cloud_maint_defer_disabled, do_cloud_model_sources, do_commit_batch,
        do_compact_tombstones_page, do_herder_run_doc, do_herder_run_page, do_herder_run_plan,
        do_ingest_heads_budgeted, do_job_begin, do_job_commit, do_preflight, do_read_pin_page,
        do_read_sealed_fallback, do_read_tail_chunk, do_reconcile_alarm_inspect,
        do_register_intents, do_search_plan_budgeted, do_search_resolve, do_session_read_plan,
        do_stream_deleted, resolve_cloud_maint_defer_alarm,
    };
    use pika_backend::telemetry_api::TelemetryState;
    use pika_backend::ws_hub::{
        CloudAgentDispatchReq, NODE_MAX_FRAME_BYTES, OwnerNodeAssignRequest,
        OwnerNodeTakeOverRequest, PreparedCloudAgentDispatch, WS_CLOSE_ATTACHMENT_LOST,
        WS_CLOSE_BAD_FRAME, WsAttachment, WsKind, WsTransport,
        commit_late_or_pending_cloud_agent_res_tx, has_pending_hello_sockets,
        http_node_cloud_control_presence, prepare_cloud_agent_dispatch,
    };
    use pika_core::catalog;
    use pika_core::mem_cap::IsolateRole;
    use pika_core::model_catalog::{ModelCatalogResponse, default_model_catalog};
    use pika_core::pricing::PriceTable;
    use pika_core::traits::{Clock, CountedMeta, IdGen, Meta, QueryTagCounters};
    use pika_core::{DEFAULT_UID, EngineConfig, validate_uid};
    use wasm_bindgen::JsValue;
    use worker::{
        Delay, DurableObject, Env, Fetch, Headers, Method, Request, RequestInit, Response, Result,
        ScheduledTime, State, WebSocket, WebSocketIncomingMessage, WebSocketRequestResponsePair,
        console_warn, durable_object,
    };

    use super::{
        CONTROL_PLANE_ALARM_RETRY_MS, CloudAgentWakePrep, SETTING_WORKER_UID,
        answer_resolve_alarm_times, compute_alarm_next_ms, compute_next_automation_run_at, do_cloud_agent_nodes,
        do_doc_batch_admit_resolve, do_doc_batch_recipient_resolve,
        find_persistent_schedule_conversation,
        format_cloud_agent_res_for_rpc, format_owner_assign_response,
        mailbox_alarm_ms, next_control_plane_retry_alarm_ms,
        plan_alarm_with_ws, prepare_cloud_agent_wake_admit_body,
        prepare_room_delivery_admit_body,
        prepare_wait_fired_admit_body, prepare_webhook_outbox_admit_body,
        request_search_busy_flush, resolve_room_logical_project_id,
        resolve_webhook_display_name, resolve_webhook_outbox_project_id,
        push_agent_question_answers, retry_lagging_bot_epoch_syncs,
        should_arm_control_plane_alarm,
        settle_cloud_agent_wake_group_status_tx, settle_owner_answer_after_admit_tx,
        settle_room_delivery_after_admit_tx_with_ws,
        settle_schedule_after_admit_tx_with_ws, settle_wait_after_admit_tx,
        settle_webhook_outbox_after_admit_tx_with_ws, validate_js_date_ms,
    };
    use crate::do_meta::DoMeta;
    use crate::platform::{
        WasmClock, WasmIdGen, read_request_bounded, read_response_bounded, streamed_response,
    };
    use crate::zstd_codec::StructuredZstdCodec;
    use crate::{
        HEADER_EXPLICIT_MOUNT, HEADER_INTERNAL_JOB, HEADER_PIKA_UID, INTERNAL_JOB_HEADER_VALUE,
    };

    const PRE_TX_ALARM_LEAD_MS: i64 = 30_000;
    const PRE_ENQUEUE_WATCHDOG_MS: i64 = 120_000;

    fn cached_default_model_catalog() -> &'static ModelCatalogResponse {
        static CATALOG: OnceLock<ModelCatalogResponse> = OnceLock::new();
        CATALOG.get_or_init(default_model_catalog)
    }

    struct DoTurnHttpClient;

    impl TurnHttpClient for DoTurnHttpClient {
        async fn generate_cloudflare_turn(
            &self,
            key_id: &str,
            api_token: &str,
            ttl_secs: u32,
        ) -> std::result::Result<IceServersResponse, AuthError> {
            let url = cloudflare_turn_url(key_id);
            let headers = Headers::new();
            let _ = headers.set("authorization", &format!("Bearer {api_token}"));
            let _ = headers.set("content-type", "application/json");
            let payload = serde_json::json!({ "ttl": ttl_secs }).to_string();
            let mut init = RequestInit::new();
            init.with_method(Method::Post)
                .with_headers(headers)
                .with_body(Some(JsValue::from_str(&payload)));
            let err = || AuthError::new(502, "turn_upstream_error");
            let req = Request::new_with_init(&url, &init).map_err(|_| err())?;
            let mut resp = Fetch::Request(req).send().await.map_err(|_| err())?;
            if !(200..300).contains(&resp.status_code()) {
                return Err(err());
            }
            let body = read_response_bounded(&mut resp, 64 * 1024)
                .await
                .map_err(|_| err())?;
            parse_cloudflare_turn_response(&body)
        }
    }

    fn json_response(status: u16, value: &impl pika_backend::serde::Serialize) -> Result<Response> {
        let bytes = serde_json::to_vec(value)
            .map_err(|e| worker::Error::RustError(format!("serialize json: {e}")))?;
        streamed_response(
            status,
            vec![("content-type".to_owned(), "application/json".to_owned())],
            bytes,
        )
    }

    fn api_err_response(api: ApiError) -> Result<Response> {
        let status = api.status;
        let bytes = serde_json::to_vec(&api)
            .map_err(|e| worker::Error::RustError(format!("serialize api error: {e}")))?;
        let mut headers = vec![("content-type".to_owned(), "application/json".to_owned())];
        for (k, v) in api.headers {
            headers.push((k, v));
        }
        streamed_response(status, headers, bytes)
    }

    fn json_err(status: u16, error: impl Into<String>) -> Result<Response> {
        api_err_response(ApiError::new(status, error))
    }

    fn body_read_err(code: u16) -> Result<Response> {
        if code == 413 {
            json_err(413, "payload_too_large")
        } else {
            json_err(400, "bad_request")
        }
    }

    fn core_rpc<T: pika_backend::serde::Serialize>(res: pika_core::CoreResult<T>) -> Result<Response> {
        match res {
            Ok(resp) => json_response(200, &resp),
            Err(e) => api_err_response(ApiError::from_core_for_do_rpc(&e)),
        }
    }

    macro_rules! parse_rpc {
        ($body:expr) => {
            match serde_json::from_slice($body) {
                Ok(v) => v,
                Err(_) => return json_err(400, "bad_request"),
            }
        };
    }

    macro_rules! status_rpc {
        ($res:expr) => {
            match $res {
                Ok(resp) => json_response(200, &resp),
                Err(e) => api_err_response(ApiError::from(e)),
            }
        };
    }

    /// Zero-dependency single-threaded oneshot waiter used inside `PikaDO` to await
    /// `cloud_agent.res` frames matching an in-flight `opId` (`RFC-015` Phase 3).
    struct LocalOneshotState<T> {
        value: Option<T>,
        waker: Option<Waker>,
        dropped: bool,
    }

    struct PendingCloudOpWaiter {
        conn_id: String,
        node_id: String,
        state: Rc<RefCell<LocalOneshotState<serde_json::Value>>>,
        turn_binding_template: Option<catalog::CloudAgentTurnBindingRow>,
    }

    impl PendingCloudOpWaiter {
        fn resolve(self, value: serde_json::Value) {
            let mut st = self.state.borrow_mut();
            if st.dropped || st.value.is_some() {
                return;
            }
            st.value = Some(value);
            if let Some(waker) = st.waker.take() {
                waker.wake();
            }
        }
    }

    struct PendingCloudOpRx {
        op_id: String,
        state: Rc<RefCell<LocalOneshotState<serde_json::Value>>>,
        registry: Rc<RefCell<HashMap<String, PendingCloudOpWaiter>>>,
    }

    impl Future for PendingCloudOpRx {
        type Output = serde_json::Value;

        fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
            let mut st = self.state.borrow_mut();
            if let Some(val) = st.value.take() {
                return Poll::Ready(val);
            }
            st.waker = Some(cx.waker().clone());
            Poll::Pending
        }
    }

    impl Drop for PendingCloudOpRx {
        fn drop(&mut self) {
            self.state.borrow_mut().dropped = true;
            let _ = self.registry.borrow_mut().remove(&self.op_id);
        }
    }

    #[durable_object]
    pub struct PikaDO {
        state: State,
        env: Env,
        meta: DoMeta,
        caps: IsolateCaps,
        telemetry: TelemetryState,
        resolved_uid: RefCell<Option<String>>,
        vault_providers_migrated: Cell<bool>,
        pending_cloud_ops: Rc<RefCell<HashMap<String, PendingCloudOpWaiter>>>,
    }

    impl PikaDO {
        fn resolve_uid(&self, header_uid: Option<String>) -> Result<String> {
            let candidate = header_uid
                .or_else(|| self.state.id().name())
                .unwrap_or_else(|| DEFAULT_UID.to_owned());
            let validated = validate_uid(&candidate)
                .map_err(|e| worker::Error::RustError(format!("invalid uid: {e}")))?
                .to_owned();
            if self.resolved_uid.borrow().as_deref() == Some(validated.as_str()) {
                return Ok(validated);
            }
            self.meta
                .tx(|tx| {
                    let existing = catalog::get_blob_setting(tx, SETTING_WORKER_UID)?
                        .and_then(|b| String::from_utf8(b).ok());
                    if existing.as_deref() != Some(validated.as_str()) {
                        catalog::set_blob_setting(tx, SETTING_WORKER_UID, validated.as_bytes())?;
                    }
                    Ok(())
                })
                .map_err(|e| worker::Error::RustError(format!("persist worker_uid: {e:#}")))?;
            *self.resolved_uid.borrow_mut() = Some(validated.clone());
            Ok(validated)
        }

        fn stored_uid(&self) -> Result<String> {
            if let Some(cached) = self.resolved_uid.borrow().clone() {
                return Ok(cached);
            }
            let from_db = self
                .meta
                .read(|r| {
                    Ok(catalog::get_blob_setting(r, SETTING_WORKER_UID)?
                        .and_then(|b| String::from_utf8(b).ok()))
                })
                .map_err(|e| worker::Error::RustError(format!("read worker_uid: {e:#}")))?;
            let uid = from_db
                .or_else(|| self.state.id().name())
                .unwrap_or_else(|| DEFAULT_UID.to_owned());
            let validated = validate_uid(&uid)
                .map(str::to_owned)
                .map_err(|e| worker::Error::RustError(format!("invalid stored uid: {e}")))?;
            *self.resolved_uid.borrow_mut() = Some(validated.clone());
            Ok(validated)
        }

        fn ensure_vault_providers_migrated_once(
            &self,
            meta: &impl Meta,
            clock: &WasmClock,
            uid: &str,
        ) {
            if self.vault_providers_migrated.get() {
                return;
            }
            let worker_cfg = crate::worker_config_from_env(&self.env);
            match pika_backend::vault::ensure_vault_providers_migrated(
                meta,
                clock,
                &worker_cfg,
                uid,
            ) {
                Ok(_) => {
                    self.vault_providers_migrated.set(true);
                }
                Err(err) => {
                    console_warn!(
                        "pika vault_providers_v1 migration deferred for uid={uid}: {} ({})",
                        err.code,
                        err.message
                    );
                }
            }
        }

        async fn schedule_alarm_at(&self, ts_ms: i64) -> Result<()> {
            let ts_ms = validate_js_date_ms(ts_ms)
                .map_err(|e| worker::Error::RustError(e.to_string()))?;
            if let Some(existing) = self.state.storage().get_alarm().await?
                && existing <= ts_ms
            {
                return Ok(());
            }
            let date = js_sys::Date::new(&JsValue::from_f64(ts_ms as f64));
            self.state
                .storage()
                .set_alarm(ScheduledTime::new(date))
                .await
        }

        fn close_ws(&self, ws: &WebSocket) {
            if let Ok(Some(att)) = ws.deserialize_attachment::<WsAttachment>() {
                // Immediately fail any in-flight `cloud_agent.req` waiters on this disconnecting socket.
                let orphaned: Vec<PendingCloudOpWaiter> = {
                    let mut reg = self.pending_cloud_ops.borrow_mut();
                    let keys: Vec<String> = reg
                        .iter()
                        .filter(|(_, w)| w.conn_id == att.conn_id)
                        .map(|(k, _)| k.clone())
                        .collect();
                    keys.into_iter().filter_map(|k| reg.remove(&k)).collect()
                };
                for waiter in orphaned {
                    waiter.resolve(serde_json::json!({
                        "ok": false,
                        "error": {
                            "code": "node_unavailable",
                            "message": "node disconnected while cloud_agent operation was in flight",
                            "retryable": true
                        }
                    }));
                }
                let ws_transport = WasmWsTransport { state: &self.state };
                let _ = crate::ws_hub::on_ws_close_at(
                    &self.meta,
                    &ws_transport,
                    &att.conn_id,
                    WasmClock.now_ms(),
                );
            }
        }

        async fn dispatch_prepared_cloud_agent_op(
            &self,
            prepared: &PreparedCloudAgentDispatch,
        ) -> std::result::Result<serde_json::Value, ApiError> {
            let state = Rc::new(RefCell::new(LocalOneshotState {
                value: None,
                waker: None,
                dropped: false,
            }));
            let rx = PendingCloudOpRx {
                op_id: prepared.op_id.clone(),
                state: Rc::clone(&state),
                registry: Rc::clone(&self.pending_cloud_ops),
            };
            self.pending_cloud_ops.borrow_mut().insert(
                prepared.op_id.clone(),
                PendingCloudOpWaiter {
                    conn_id: prepared.conn_id.clone(),
                    node_id: prepared.node_id.clone(),
                    state,
                    turn_binding_template: prepared.turn_binding.clone(),
                },
            );

            let ws_transport = WasmWsTransport { state: &self.state };
            if !ws_transport.send_text(&prepared.conn_id, &prepared.frame_json) {
                drop(rx);
                return Err(ApiError::new(503, "node_unavailable")
                    .with_message("failed to send cloud_agent.req to target node socket"));
            }

            let timeout = Delay::from(Duration::from_millis(prepared.timeout_ms));
            match select(pin!(rx), pin!(timeout)).await {
                Either::Left((res_val, _)) => Ok(res_val),
                Either::Right(_) => Err(ApiError::new(504, "node_rpc_timeout").with_message(format!(
                    "cloud_agent op {} timed out after {}ms",
                    prepared.op, prepared.timeout_ms
                ))),
            }
        }

        /// Resolves or initializes an active `owner_trusted` BotPersistent conversation (`direct:<botId>`)
        /// for owner `POST /api/v1/nodes/:id/agents/:agentId/assign` when `conversationId` was omitted.
        async fn maybe_ensure_owner_assign_conversation(
            &self,
            meta: &CountedMeta<'_, DoMeta>,
            worker_cfg: &pika_backend::auth::WorkerConfig,
            engine_cfg: &EngineConfig,
            uid: &str,
            bot_id: &str,
            project_id: Option<&str>,
        ) -> Option<String> {
            let logical_key = match project_id {
                Some(pid) => format!("direct:{bot_id}:{pid}"),
                None => format!("direct:{bot_id}"),
            };
            // Pre-check Bot enabled/unpaused and `bot_projects` before creating a conversation.
            let precheck = meta
                .read(|r| -> anyhow::Result<Option<Option<String>>> {
                    let Some(bot) = catalog::get_bot_by_id(r, bot_id)? else {
                        return Ok(None);
                    };
                    if !bot.enabled || bot.paused {
                        return Ok(None);
                    }
                    if let Some(pid) = project_id
                        && !catalog::bot_has_project(r, bot_id, pid)?
                    {
                        return Ok(None);
                    }
                    if let Some(existing) = catalog::get_active_bot_conversation_by_logical_key(
                        r,
                        bot_id,
                        &logical_key,
                    )? && existing.lifecycle_state == catalog::CloudLifecycleState::Active
                    {
                        return Ok(Some(Some(existing.id)));
                    }
                    Ok(Some(None))
                })
                .ok()?;
            if let Some(existing_id) = precheck? {
                return Some(existing_id);
            }
            if !worker_cfg.cloud_conv_any_active() || self.env.service("PIKA_CONV").is_err() {
                return None;
            }
            let clock = WasmClock;
            let id_gen = WasmIdGen::default();
            let bot = meta
                .read(|r| catalog::get_bot_by_id(r, bot_id))
                .ok()
                .flatten()?;
            let _ = self
                .schedule_alarm_at(clock.now_ms().saturating_add(PRE_TX_ALARM_LEAD_MS))
                .await;
            let create_req = CloudConvCreateRpcReq {
                uid: uid.to_owned(),
                project_id: project_id.map(str::to_owned),
                owner_kind: Some(catalog::CloudOwnerKind::BotPersistent),
                bot_id: Some(bot.bot_id),
                trust_class: Some(catalog::CloudTrustClass::OwnerTrusted),
                logical_key: Some(logical_key),
                model: bot.default_model,
                thinking: bot.default_thinking,
                ..Default::default()
            };
            let created = do_cloud_conv_create(
                meta,
                worker_cfg,
                &clock,
                &id_gen,
                Some(cached_default_model_catalog()),
                &create_req,
            )
            .into_result()
            .ok()?;
            match created {
                CloudConvCreateRpcResp::Existing { conversation } => Some(conversation.id),
                CloudConvCreateRpcResp::NeedsInit {
                    conversation,
                    init_nonce,
                    init_deadline_ms,
                    mut init_body,
                } => {
                    let _ = self.schedule_alarm_at(init_deadline_ms).await;
                    if let Ok(cfg_val) = do_cloud_conv_config(
                        meta,
                        worker_cfg,
                        Some(cached_default_model_catalog()),
                        &CloudConvConfigRpcReq {
                            uid: uid.to_owned(),
                            conversation_id: conversation.id.clone(),
                            trigger_kind: Some(pika_core::policy::TriggerKind::OwnerChat),
                            target_doc_id: None,
                            target_room: None,
                        },
                    )
                    .into_result()
                    {
                        crate::cloud_edge::merge_bot_config_into_init_body(&mut init_body, &cfg_val);
                    }
                    if crate::cloud_edge::wasm::send_init_to_conv(
                        &self.env,
                        worker_cfg,
                        uid,
                        &conversation.id,
                        &init_nonce,
                        &init_body,
                        "owner_assign_init",
                    )
                    .await
                        // A create in another request may have activated the same conversation first.
                        && matches!(
                            do_cloud_conv_activate(
                                meta,
                                engine_cfg,
                                &clock,
                                &CloudConvActivateRpcReq {
                                    uid: uid.to_owned(),
                                    id: conversation.id.clone(),
                                    init_nonce,
                                },
                            )
                            .into_result(),
                            Ok(CloudConvActivateRpcResp::Activated { .. }
                                | CloudConvActivateRpcResp::AlreadyActive { .. })
                        )
                    {
                        Some(conversation.id)
                    } else {
                        None
                    }
                }
            }
        }

        /// Resolves, retries-init on an existing `initializing` row, or creates+initializes+activates
        /// a Bot Conversation keyed by `(bot_id, logical_key)` without ever creating duplicate
        /// `logical_key` rows across transient retries (`RFC-016` §3.4 & §5.1).
        #[allow(clippy::too_many_arguments)]
        async fn ensure_active_bot_conversation(
            &self,
            meta: &CountedMeta<'_, DoMeta>,
            worker_cfg: &pika_backend::auth::WorkerConfig,
            engine_cfg: &EngineConfig,
            uid: &str,
            bot_id: &str,
            logical_key: &str,
            explicit_conv_id: Option<&str>,
            owner_kind: catalog::CloudOwnerKind,
            trust_class: catalog::CloudTrustClass,
            project_id: Option<String>,
            name: String,
            trigger_kind: pika_core::policy::TriggerKind,
            target_room: Option<String>,
            init_req_id: &str,
        ) -> std::result::Result<String, crate::cloud_edge::InternalAdmitSendOutcome> {
            use crate::cloud_edge::InternalAdmitSendOutcome;
            let clock = WasmClock;
            let id_gen = WasmIdGen::default();

            enum Lookup {
                Active(String),
                Initializing(Box<catalog::CloudConversationRow>),
                NeedsCreate(Box<catalog::BotV2Row>),
                Permanent,
            }

            let state = meta
                .read(|r| -> anyhow::Result<Lookup> {
                    if let Some(cid) = explicit_conv_id
                        && let Some(existing) = catalog::get_cloud_conversation(r, cid)?
                        && existing.lifecycle_state == catalog::CloudLifecycleState::Active
                    {
                        if existing.trust_class != trust_class
                            || existing.bot_id.as_deref() != Some(bot_id)
                        {
                            return Ok(Lookup::Permanent);
                        }
                        return Ok(Lookup::Active(existing.id));
                    }
                    if let Some(existing) =
                        catalog::get_active_bot_conversation_by_logical_key(r, bot_id, logical_key)?
                    {
                        if existing.trust_class != trust_class {
                            return Ok(Lookup::Permanent);
                        }
                        return Ok(match existing.lifecycle_state {
                            catalog::CloudLifecycleState::Active => Lookup::Active(existing.id),
                            catalog::CloudLifecycleState::Initializing => {
                                Lookup::Initializing(Box::new(existing))
                            }
                            _ => Lookup::Permanent,
                        });
                    }
                    match catalog::get_bot_by_id(r, bot_id)? {
                        Some(bot) if bot.enabled && !bot.paused => Ok(Lookup::NeedsCreate(Box::new(bot))),
                        _ => Ok(Lookup::Permanent),
                    }
                })
                .map_err(|_| InternalAdmitSendOutcome::TransientRetry)?;

            let (conv_id, init_nonce, mut init_body) = match state {
                Lookup::Active(id) => return Ok(id),
                Lookup::Permanent => return Err(InternalAdmitSendOutcome::PermanentReject),
                Lookup::Initializing(conv) => {
                    let now_ms = clock.now_ms();
                    if !conv.init_deadline_ms.is_some_and(|d| d > now_ms) {
                        return Err(InternalAdmitSendOutcome::TransientRetry);
                    }
                    let tools = catalog::CloudToolsConfig::parse_json(&conv.tools_json);
                    let raw_init_body = serde_json::json!({
                        "uid": uid,
                        "conversationId": conv.id,
                        "initNonce": conv.init_nonce,
                        "sessionId": conv.session_id,
                        "archiveEpoch": conv.archive_epoch,
                        "configRevision": conv.config_revision,
                        "dataAccessMode": conv.data_access_mode.as_str(),
                        "provider": conv.provider,
                        "model": conv.model,
                        "thinking": conv.thinking,
                        "serviceTier": conv.service_tier,
                        "language": conv.language,
                        "tools": tools,
                        "modelMeta": serde_json::Value::Null,
                        "projectId": conv.project_id,
                        "ownerKind": conv.owner_kind.as_str(),
                        "botId": conv.bot_id,
                        "trustClass": conv.trust_class.as_str(),
                        "logicalKey": conv.logical_key,
                        "releaseAfterMs": conv.release_after_ms,
                    });
                    (conv.id, conv.init_nonce, raw_init_body)
                }
                Lookup::NeedsCreate(bot) => {
                    let create_req = CloudConvCreateRpcReq {
                        uid: uid.to_owned(),
                        name: Some(name),
                        project_id,
                        owner_kind: Some(owner_kind),
                        bot_id: Some(bot.bot_id),
                        trust_class: Some(trust_class),
                        logical_key: Some(logical_key.to_owned()),
                        model: bot.default_model,
                        thinking: bot.default_thinking,
                        ..Default::default()
                    };
                    let ws_transport = WasmWsTransport { state: &self.state };
                    match do_cloud_conv_create_with_ws(
                        meta,
                        worker_cfg,
                        &clock,
                        &id_gen,
                        Some(cached_default_model_catalog()),
                        Some(&ws_transport),
                        &create_req,
                    )
                    .into_result()
                    {
                        Ok(CloudConvCreateRpcResp::Existing { conversation }) => {
                            return Ok(conversation.id);
                        }
                        Ok(CloudConvCreateRpcResp::NeedsInit {
                            conversation,
                            init_nonce,
                            init_deadline_ms,
                            init_body,
                        }) => {
                            let _ = self.schedule_alarm_at(init_deadline_ms).await;
                            (conversation.id, init_nonce, init_body)
                        }
                        Err(api) if matches!(api.status, 400 | 404 | 409 | 410 | 422) => {
                            return Err(InternalAdmitSendOutcome::PermanentReject);
                        }
                        Err(_) => return Err(InternalAdmitSendOutcome::TransientRetry),
                    }
                }
            };

            if let Ok(cfg_val) = do_cloud_conv_config(
                meta,
                worker_cfg,
                Some(cached_default_model_catalog()),
                &CloudConvConfigRpcReq {
                    uid: uid.to_owned(),
                    conversation_id: conv_id.clone(),
                    trigger_kind: Some(trigger_kind),
                    target_doc_id: None,
                    target_room,
                },
            )
            .into_result()
            {
                if let Some(model_meta) = cfg_val.get("modelMeta")
                    && !model_meta.is_null()
                    && init_body
                        .get("modelMeta")
                        .is_none_or(serde_json::Value::is_null)
                {
                    init_body["modelMeta"] = model_meta.clone();
                }
                crate::cloud_edge::merge_bot_config_into_init_body(&mut init_body, &cfg_val);
            }

            if crate::cloud_edge::wasm::send_init_to_conv(
                &self.env,
                worker_cfg,
                uid,
                &conv_id,
                &init_nonce,
                &init_body,
                init_req_id,
            )
            .await
                && matches!(
                    do_cloud_conv_activate(
                        meta,
                        engine_cfg,
                        &clock,
                        &CloudConvActivateRpcReq {
                            uid: uid.to_owned(),
                            id: conv_id.clone(),
                            init_nonce,
                        },
                    )
                    .into_result(),
                    Ok(CloudConvActivateRpcResp::Activated { .. })
                )
            {
                Ok(conv_id)
            } else {
                Err(InternalAdmitSendOutcome::TransientRetry)
            }
        }

        fn finish_do_event(
            &self,
            start_ms: i64,
            trigger: &str,
            counters: Option<&QueryTagCounters>,
        ) {
            let now_ms = WasmClock.now_ms();
            let wall_ms = now_ms.saturating_sub(start_ms).max(0) as u64;
            self.telemetry.record(now_ms, |b| {
                match trigger {
                    "ingest" => b.do_wakes_http_ingest = b.do_wakes_http_ingest.saturating_add(1),
                    "alarm" => b.do_wakes_alarm_gc = b.do_wakes_alarm_gc.saturating_add(1),
                    "ws_node" => b.do_wakes_ws_node = b.do_wakes_ws_node.saturating_add(1),
                    "ws_relay" => b.do_wakes_ws_relay = b.do_wakes_ws_relay.saturating_add(1),
                    "ws_client" => b.do_wakes_ws_client = b.do_wakes_ws_client.saturating_add(1),
                    _ => b.do_wakes_http_query = b.do_wakes_http_query.saturating_add(1),
                }
                b.do_active_wall_ms = b.do_active_wall_ms.saturating_add(wall_ms);
            });
            self.telemetry.record_mem_high_water(now_ms);
            if let Some(c) = counters {
                self.telemetry.record_query_counts(now_ms, &c.snapshot());
            }
            // Zero-timer event-end flush (at most once per 60 s or on hour rollover; 0 alarms).
            let codec = StructuredZstdCodec;
            let _ = self.telemetry.maybe_flush(&self.meta, &codec, now_ms);
        }

        async fn flush_effects(&self, effects: DispatchEffects) {
            for warning in &effects.warnings {
                console_warn!("pika {warning}");
            }
            if let Ok(queue) = self.env.queue("PIKA_JOBS") {
                for (job, delay_secs) in effects.queued_jobs {
                    if delay_secs.is_none() {
                        let _ = queue.send(&job).await;
                    }
                }
            }
            if let Some(alarm_ms) = effects.schedule_alarm_ms {
                let _ = self.schedule_alarm_at(alarm_ms).await;
            }
        }

        async fn handle_internal_rpc(
            &self,
            path: &str,
            uid: &str,
            req: &mut Request,
            meta: &CountedMeta<'_, DoMeta>,
        ) -> Result<Response> {
            let max_bytes = match path {
                "/__internal/commit-batch" => DO_MAX_COMMIT_BATCH_BYTES,
                "/__internal/job-commit" => DO_MAX_JOB_COMMIT_RPC_BYTES,
                _ => DO_MAX_CONTROL_RPC_BYTES,
            };
            let body = match read_request_bounded(req, max_bytes).await {
                Ok(b) => b,
                Err(code) => return body_read_err(code),
            };

            let engine_cfg = EngineConfig::edge_default();
            let clock = WasmClock;
            let codec = StructuredZstdCodec;
            let prices = PriceTable::default();

            match path {
                "/__internal/preflight" => {
                    let parsed: PreflightRpcReq = parse_rpc!(&body);
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let resp = do_preflight(&worker_cfg, meta, &clock, uid, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/auth-node" => {
                    let parsed: AuthNodeReq = parse_rpc!(&body);
                    status_rpc!(do_auth_node(meta, &parsed))
                }
                "/__internal/auth-owner" => {
                    let parsed: AuthOwnerReq = parse_rpc!(&body);
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    status_rpc!(do_auth_owner(meta, &worker_cfg, &clock, &parsed))
                }
                "/__internal/session-read-plan" => {
                    let parsed: SessionReadPlanReq = parse_rpc!(&body);
                    status_rpc!(do_session_read_plan(&engine_cfg, meta, &clock, &parsed))
                }
                "/__internal/register-intents" => {
                    let parsed: RegisterIntentsReq = parse_rpc!(&body);
                    let now_ms = clock.now_ms();
                    let min_expiry = parsed.intents.iter().map(|i| i.expires_at).min();
                    // RFC-010 §4.1.3 #1: Pre-tx alarm arming BEFORE synchronous `meta.tx`.
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let res = do_register_intents(meta, parsed);
                    if res.is_ok()
                        && let Some(exp) = min_expiry
                    {
                        self.schedule_alarm_at(exp).await?;
                    }
                    core_rpc(res.map(|()| serde_json::json!({ "ok": true })))
                }
                "/__internal/ingest-heads" => {
                    let parsed: IngestHeadsReq = parse_rpc!(&body);
                    match do_ingest_heads_budgeted(meta, &parsed) {
                        Ok(IngestHeadsRpcOutcome::Plan(plan)) => json_response(200, &plan),
                        Ok(IngestHeadsRpcOutcome::SplitRequired {
                            max_plan_bytes,
                            fit_count,
                        }) => api_err_response(
                            ApiError::new(413, "plan_split_required").with_details(
                                serde_json::json!({
                                    "maxPlanBytes": max_plan_bytes,
                                    "fitCount": fit_count,
                                }),
                            ),
                        ),
                        Ok(IngestHeadsRpcOutcome::OverlapTooFragmented {
                            key,
                            max_plan_bytes,
                        }) => api_err_response(
                            ApiError::new(413, "overlap_too_fragmented").with_details(
                                serde_json::json!({
                                    "key": key,
                                    "maxPlanBytes": max_plan_bytes,
                                }),
                            ),
                        ),
                        Err(e) => api_err_response(ingest_core_err_api(&e)),
                    }
                }
                "/__internal/commit-batch" => {
                    match do_commit_batch(
                        &engine_cfg,
                        meta,
                        &codec,
                        &clock,
                        &prices,
                        &self.caps,
                        &body,
                    )
                    .await
                    {
                        Ok((resp, effects)) => {
                            self.flush_effects(effects).await;
                            json_response(200, &resp)
                        }
                        Err(e) => api_err_response(ingest_core_err_api(&e)),
                    }
                }
                "/__internal/read-pin" => {
                    let parsed: ReadPinRpcReq = parse_rpc!(&body);
                    core_rpc(do_acquire_read_pin(&engine_cfg, meta, &clock, &parsed))
                }
                "/__internal/read-pin-page" => {
                    let parsed: ReadPinPageReq = parse_rpc!(&body);
                    match do_read_pin_page(&engine_cfg, meta, &parsed) {
                        Ok(ReadPinPageOutcome::Page(page)) => json_response(200, &page),
                        Ok(ReadPinPageOutcome::PinStale) => json_err(409, "pin_stale"),
                        Err(e) => api_err_response(ApiError::from_core_for_do_rpc(&e)),
                    }
                }
                "/__internal/read-tail-chunk" => {
                    let parsed: ReadTailChunkReq = parse_rpc!(&body);
                    core_rpc(do_read_tail_chunk(meta, &parsed))
                }
                "/__internal/read-sealed-fallback" => {
                    let parsed: ReadSealedFallbackReq = parse_rpc!(&body);
                    core_rpc(do_read_sealed_fallback(meta, &parsed))
                }
                "/__internal/stream-deleted" => {
                    let parsed: StreamDeletedReq = parse_rpc!(&body);
                    core_rpc(do_stream_deleted(meta, &parsed))
                }
                "/__internal/herder-run-plan" => {
                    let parsed: HerderRunPlanReq = parse_rpc!(&body);
                    status_rpc!(do_herder_run_plan(&engine_cfg, meta, &clock, &parsed))
                }
                "/__internal/herder-run-page" => {
                    let parsed: HerderRunPageReq = parse_rpc!(&body);
                    status_rpc!(do_herder_run_page(meta, &parsed))
                }
                "/__internal/herder-run-doc" => {
                    let parsed: HerderRunDocReq = parse_rpc!(&body);
                    match do_herder_run_doc(meta, &parsed) {
                        Ok(Some(doc)) => streamed_response(
                            200,
                            vec![("content-type".to_owned(), "text/plain; charset=utf-8".to_owned())],
                            doc.into_bytes(),
                        ),
                        Ok(None) => json_err(404, "not_found"),
                        Err(e) => api_err_response(ApiError::from(e)),
                    }
                }
                "/__internal/search-plan" => {
                    let parsed: SearchPlanRpcReq = parse_rpc!(&body);
                    match do_search_plan_budgeted(&engine_cfg, meta, &clock, &parsed) {
                        Ok(SearchPlanRpcOutcome::Plan(plan)) => json_response(200, &plan),
                        Ok(SearchPlanRpcOutcome::BusySearch) => {
                            let now = clock.now_ms();
                            let _ = meta.tx(|tx| Ok(request_search_busy_flush(tx)?));
                            let mut effects = DispatchEffects::default();
                            effects.queued_jobs.push((
                                JobMessage::FlushHot {
                                    uid: parsed.uid.clone(),
                                    force_all: true,
                                    req_id: None,
                                },
                                None,
                            ));
                            effects.schedule_alarm_ms = Some(now);
                            self.flush_effects(effects).await;
                            api_err_response(ApiError::search_busy(Some(
                                "hot scan budget exceeded, flush scheduled",
                            )))
                        }
                        Ok(SearchPlanRpcOutcome::CompactRequired) => {
                            let now = clock.now_ms();
                            let mut effects = DispatchEffects::default();
                            effects.queued_jobs.push((
                                JobMessage::CompactSplits {
                                    uid: parsed.uid.clone(),
                                    req_id: None,
                                },
                                None,
                            ));
                            effects.schedule_alarm_ms = Some(now);
                            self.flush_effects(effects).await;
                            api_err_response(
                                ApiError::new(503, "service_unavailable").with_message(
                                    "search plan exceeds RPC budget; compaction scheduled",
                                ),
                            )
                        }
                        Err(e) => api_err_response(ApiError::from_core_for_do_rpc(&e)),
                    }
                }
                "/__internal/search-resolve" => {
                    let parsed: SearchResolveRpcReq = parse_rpc!(&body);
                    core_rpc(do_search_resolve(meta, &parsed))
                }
                "/__internal/job-begin" => {
                    let job: JobMessage = parse_rpc!(&body);
                    let id_gen = WasmIdGen::default();
                    match do_job_begin(
                        &engine_cfg,
                        meta,
                        &codec,
                        &clock,
                        &id_gen,
                        &prices,
                        &job,
                    ) {
                        Ok(resp) => {
                            if let Some(alarm_ms) = resp.followup_alarm_ms(clock.now_ms()) {
                                let _ = self.schedule_alarm_at(alarm_ms).await;
                            }
                            if let pika_backend::split_rpc::JobBeginRpcResp::SweepGc { deleted_rooms, .. } = &resp {
                                let ws_transport = WasmWsTransport { state: &self.state };
                                for room in deleted_rooms {
                                    pika_backend::ws_hub::broadcast_room_updated(
                                        &ws_transport, room,
                                    );
                                }
                            }
                            json_response(200, &resp)
                        }
                        Err(e) => api_err_response(ApiError::from_core_for_do_rpc(&e)),
                    }
                }
                "/__internal/compact-tombstones-page" => {
                    let parsed: CompactTombstonesPageReq = parse_rpc!(&body);
                    core_rpc(do_compact_tombstones_page(meta, &clock, &parsed))
                }
                "/__internal/job-commit" => {
                    let commit_req: JobCommitRpcReq = parse_rpc!(&body);
                    match do_job_commit(&engine_cfg, meta, &clock, commit_req) {
                        Ok(resp) => {
                            if let Some(alarm_ms) = resp.followup_alarm_ms {
                                let _ = self.schedule_alarm_at(alarm_ms).await;
                            }
                            json_response(200, &resp)
                        }
                        Err(e) => api_err_response(ApiError::from_core_for_do_rpc(&e)),
                    }
                }
                // ============================================================
                // Cloud Conversations HTTP-200 Typed Envelope RPCs (RFC-010)
                // ============================================================
                "/__internal/cloud-magpie-creds" => {
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let resp = do_cloud_magpie_creds(meta, &worker_cfg, uid);
                    json_response(200, &resp)
                }
                "/__internal/cloud-model-sources" => {
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let resp = do_cloud_model_sources(meta, &worker_cfg, uid);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-create" => {
                    let parsed: CloudConvCreateRpcReq = parse_rpc!(&body);
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let id_gen = WasmIdGen::default();
                    let now_ms = clock.now_ms();
                    // RFC-010 §4.1.3 #1: Pre-tx alarm arming BEFORE synchronous `meta.tx`.
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let ws_transport = WasmWsTransport { state: &self.state };
                    let resp = do_cloud_conv_create_with_ws(
                        meta,
                        &worker_cfg,
                        &clock,
                        &id_gen,
                        Some(cached_default_model_catalog()),
                        Some(&ws_transport),
                        &parsed,
                    );
                    if let Some(CloudConvCreateRpcResp::NeedsInit {
                        init_deadline_ms, ..
                    }) = &resp.data
                    {
                        self.schedule_alarm_at(*init_deadline_ms).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-activate" => {
                    let parsed: CloudConvActivateRpcReq = parse_rpc!(&body);
                    let now_ms = clock.now_ms();
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let resp = do_cloud_conv_activate(meta, &engine_cfg, &clock, &parsed);
                    if let Some(CloudConvActivateRpcResp::RejectedAndPurgeQueued {
                        followup_alarm_ms: Some(ts),
                        ..
                    }) = &resp.data
                    {
                        self.schedule_alarm_at(*ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-get" => {
                    let parsed: CloudConvAccessRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_get(meta, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-list" => {
                    let parsed: CloudConvListRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_list(meta, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-patch" => {
                    let parsed: CloudConvPatchRpcReq = parse_rpc!(&body);
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let resp = do_cloud_conv_patch(
                        meta,
                        &worker_cfg,
                        &clock,
                        Some(cached_default_model_catalog()),
                        &parsed,
                    );
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-seal" => {
                    let parsed: CloudConvSealRpcReq = parse_rpc!(&body);
                    let now_ms = clock.now_ms();
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let resp = do_cloud_conv_seal(meta, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-repair-begin" => {
                    let parsed: CloudConvRepairBeginRpcReq = parse_rpc!(&body);
                    let id_gen = WasmIdGen::default();
                    let now_ms = clock.now_ms();
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let resp = do_cloud_conv_repair_begin(
                        meta,
                        &engine_cfg,
                        &clock,
                        &id_gen,
                        &parsed,
                    );
                    if let Some(data) = &resp.data {
                        self.schedule_alarm_at(data.repair_deadline_ms).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-repair-complete" => {
                    let parsed: CloudConvRepairCompleteRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_repair_complete(meta, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-repair-failed" => {
                    let parsed: CloudConvRepairFailedRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_repair_failed(meta, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-delete" => {
                    let parsed: CloudConvDeleteRpcReq = parse_rpc!(&body);
                    let now_ms = clock.now_ms();
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let ws_transport = WasmWsTransport { state: &self.state };
                    let resp = do_cloud_conv_delete_with_ws(
                        meta,
                        &engine_cfg,
                        &clock,
                        Some(&ws_transport),
                        &parsed,
                    );
                    if let Some(data) = &resp.data
                        && let Some(ts) = data.followup_alarm_ms
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-sync-purge-done" => {
                    let parsed: CloudConvSyncPurgeDoneRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_sync_purge_done(meta, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-config" => {
                    let parsed: CloudConvConfigRpcReq = parse_rpc!(&body);
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let resp = do_cloud_conv_config(
                        meta,
                        &worker_cfg,
                        Some(cached_default_model_catalog()),
                        &parsed,
                    );
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-meta" => {
                    let parsed: CloudConvMetaRpcReq = parse_rpc!(&body);
                    let ws_transport = WasmWsTransport { state: &self.state };
                    let resp = do_cloud_conv_meta(meta, &ws_transport, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-memory-read" => {
                    let parsed: CloudMemoryReadRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_memory_read(meta, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-memory-create" => {
                    let parsed: CloudMemoryCreateRpcReq = parse_rpc!(&body);
                    let id_gen = WasmIdGen::default();
                    let resp = do_cloud_conv_memory_create(meta, &clock, &id_gen, &parsed);
                    json_response(200, &resp)
                }
                // ============================================================
                // RFC-014 & RFC-016 Phase A Control-Plane Split RPCs
                // ============================================================
                "/__internal/cloud-conv-latch" => {
                    let parsed: CloudConvLatchRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_latch(meta, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-approval-snapshot" => {
                    let parsed: CloudConvApprovalSnapshotRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_approval_snapshot(meta, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-approval-projection" => {
                    let parsed: CloudConvApprovalProjectionRpcReq = parse_rpc!(&body);
                    let ws_transport = WasmWsTransport { state: &self.state };
                    let resp = do_cloud_conv_approval_projection(
                        meta,
                        &clock,
                        Some(&ws_transport),
                        &parsed,
                    );
                    // Terminal projections write `attention_closed` tombstones:
                    // arm the maintenance alarm at the next prune deadline so
                    // an idle DO still reaps them (P1-3).
                    if let Some(data) = &resp.data
                        && let Some(ts) = data.next_attention_prune_ms
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/attention-projection" => {
                    let mut parsed: CloudConvApprovalProjectionRpcReq = parse_rpc!(&body);
                    if parsed
                        .source
                        .as_deref()
                        .map(str::trim)
                        .is_none_or(str::is_empty)
                    {
                        parsed.source = Some("docs".to_owned());
                    }
                    let ws_transport = WasmWsTransport { state: &self.state };
                    let resp = do_cloud_conv_approval_projection(
                        meta,
                        &clock,
                        Some(&ws_transport),
                        &parsed,
                    );
                    if let Some(data) = &resp.data
                        && let Some(ts) = data.next_attention_prune_ms
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/attention-lookup" => {
                    let parsed: AttentionLookupRpcReq = parse_rpc!(&body);
                    let resp = do_attention_lookup(meta, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/attention-resolve" => {
                    let parsed: AttentionResolveRpcReq = parse_rpc!(&body);
                    let ws_transport = WasmWsTransport { state: &self.state };
                    let id_gen = WasmIdGen::default();
                    let (pre_alarm, post_alarm) =
                        answer_resolve_alarm_times(&parsed.action, clock.now_ms());
                    if let Some(at) = pre_alarm {
                        self.schedule_alarm_at(at).await?;
                    }
                    let resolve_req = AttentionResolveRequest {
                        action: parsed.action,
                        reason: parsed.reason,
                        answers: parsed.answers,
                        from: parsed.from,
                        resolution: parsed.resolution,
                    };
                    let resp = match resolve_attention_item(
                        meta,
                        &clock,
                        &id_gen,
                        &ws_transport,
                        &parsed.item_id,
                        &resolve_req,
                    ) {
                        Ok(v) => {
                            if v.item.kind != "agent_question"
                                && let Some(at) = post_alarm
                            {
                                self.schedule_alarm_at(at).await?;
                            }
                            if v.item.kind == "agent_question"
                                && let Some(node_id) = v.item.node_id.as_deref()
                            {
                                let pushed = push_agent_question_answers(
                                    meta,
                                    &ws_transport,
                                    node_id,
                                )
                                .unwrap_or(0);
                                if pushed > 0 {
                                    self.schedule_alarm_at(
                                        clock.now_ms().saturating_add(CONTROL_PLANE_ALARM_RETRY_MS),
                                    )
                                    .await?;
                                }
                            }
                            CloudDoRpcResult::ok(v)
                        }
                        Err(api) => CloudDoRpcResult::err(CloudDoRpcError::from_api(api)),
                    };
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-pause-cutoff-ack" => {
                    let parsed: CloudConvPauseCutoffAckRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_pause_cutoff_ack(meta, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-policy-decision" => {
                    let parsed: CloudConvPolicyDecisionRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_policy_decision(meta, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-tools" => {
                    let parsed: CloudConvToolRpcReq = parse_rpc!(&body);
                    let ws_transport = WasmWsTransport { state: &self.state };
                    let id_gen = WasmIdGen::default();
                    let tool_name = parsed.tool.trim().to_owned();
                    let resp =
                        do_cloud_conv_tool(meta, &ws_transport, &clock, &id_gen, &parsed);
                    let mut next_alarm = mailbox_alarm_ms(meta).ok().flatten();
                    if tool_name == "agent_answer"
                        && let Some(data) = &resp.data
                        && let Some(item_id) = data.get("itemId").and_then(serde_json::Value::as_str)
                        && let Ok(Some(item)) = meta.read(|r| catalog::get_attention_item(r, item_id))
                        && let Some(node_id) = item.node_id.as_deref()
                    {
                        let pushed = push_agent_question_answers(meta, &ws_transport, node_id)
                            .unwrap_or(0);
                        if pushed > 0 {
                            let retry = clock
                                .now_ms()
                                .saturating_add(CONTROL_PLANE_ALARM_RETRY_MS);
                            next_alarm = Some(next_alarm.map_or(retry, |t| t.min(retry)));
                        }
                    }
                    if let Some(expiry) = next_alarm
                        && let Err(err) = self.schedule_alarm_at(expiry).await
                    {
                        console_warn!(
                            "do_cloud_conv_tool: arming alarm after send failed: {err}"
                        );
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-node-turn-verify" => {
                    let parsed: CloudConvNodeTurnVerifyRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_node_turn_verify(meta, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-waits" => {
                    let parsed: CloudConvWaitsRpcReq = parse_rpc!(&body);
                    let id_gen = WasmIdGen::default();
                    let ws_transport = WasmWsTransport { state: &self.state };
                    if matches!(parsed.action, CloudConvWaitAction::Create { .. }) {
                        let now_ms = clock.now_ms();
                        self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                            .await?;
                    }
                    let resp = do_cloud_conv_waits(meta, &ws_transport, &clock, &id_gen, &parsed);
                    if let Some(data) = &resp.data
                        && let Some(ts) = data.next_alarm_ms
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-wait-settle" => {
                    let parsed: CloudConvWaitSettleRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_wait_settle(meta, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-begin-seal" => {
                    let parsed: CloudConvBeginSealRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_begin_seal(meta, &clock, &parsed);
                    if let Some(data) = &resp.data
                        && let Some(ts) = data
                            .barrier_expires_at_ms
                            .or(data.barrier_deadline_ms)
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-begin-release" => {
                    let parsed: CloudConvBeginReleaseRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_begin_release(meta, &clock, &parsed);
                    if let Some(data) = &resp.data
                        && let Some(ts) = data.barrier_deadline_ms
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-clear-seal-barrier" => {
                    let parsed: CloudConvClearSealBarrierRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_clear_seal_barrier(meta, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-release" => {
                    let parsed: CloudConvReleaseRpcReq = parse_rpc!(&body);
                    let now_ms = clock.now_ms();
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let resp = do_cloud_conv_release(meta, &clock, &parsed);
                    if let Some(data) = &resp.data
                        && let Some(ts) = data.followup_alarm_ms
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-bot-budget-check" => {
                    let parsed: CloudConvBotBudgetCheckRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_bot_budget_check(meta, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-bot-budget-record" => {
                    let parsed: CloudConvBotBudgetRecordRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_bot_budget_record(meta, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-agent-nodes" => {
                    let parsed: crate::cloud_edge::CloudAgentNodesRpcReq = parse_rpc!(&body);
                    let ws_transport = WasmWsTransport { state: &self.state };
                    let resp = do_cloud_agent_nodes(meta, &ws_transport, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-agent-dispatch" => {
                    let parsed: CloudAgentDispatchReq = parse_rpc!(&body);
                    let ws_transport = WasmWsTransport { state: &self.state };
                    let id_gen = WasmIdGen::default();
                    let prepared = match prepare_cloud_agent_dispatch(
                        meta,
                        &ws_transport,
                        &clock,
                        &id_gen,
                        &parsed,
                    ) {
                        Ok(p) => p,
                        Err(api) => {
                            return json_response(
                                200,
                                &CloudDoRpcResult::<serde_json::Value>::err(
                                    CloudDoRpcError::from_api(api),
                                ),
                            );
                        }
                    };
                    let res = match self.dispatch_prepared_cloud_agent_op(&prepared).await {
                        Ok(daemon_res) => match format_cloud_agent_res_for_rpc(&daemon_res) {
                            Ok(val) => CloudDoRpcResult::ok(val),
                            Err(api) => CloudDoRpcResult::err(CloudDoRpcError::from_api(api)),
                        },
                        Err(api) => CloudDoRpcResult::err(CloudDoRpcError::from_api(api)),
                    };
                    json_response(200, &res)
                }
                "/__internal/doc-batch-admit" => {
                    let mut parsed: crate::cloud_edge::DocBatchAdmitReq = parse_rpc!(&body);
                    if parsed.uid.trim().is_empty() {
                        parsed.uid = uid.to_owned();
                    }
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let id_gen = WasmIdGen::default();
                    if parsed
                        .to
                        .conversation_id
                        .as_deref()
                        .map(str::trim)
                        .is_none_or(str::is_empty)
                    {
                        // RFC-010 §4.1.3 #1: Pre-tx alarm arming BEFORE synchronous `meta.tx` create.
                        let now_ms = clock.now_ms();
                        self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                            .await?;
                    }
                    let resp = do_doc_batch_admit_resolve(
                        meta,
                        &worker_cfg,
                        &clock,
                        &id_gen,
                        Some(cached_default_model_catalog()),
                        &parsed,
                    );
                    if let Some(ref data) = resp.data
                        && let Some(ref init) = data.needs_init
                    {
                        self.schedule_alarm_at(init.init_deadline_ms).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/doc-batch-recipient" => {
                    let mut parsed: crate::cloud_edge::DocBatchAdmitReq = parse_rpc!(&body);
                    if parsed.uid.trim().is_empty() {
                        parsed.uid = uid.to_owned();
                    }
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let id_gen = WasmIdGen::default();
                    if parsed
                        .to
                        .conversation_id
                        .as_deref()
                        .map(str::trim)
                        .is_none_or(str::is_empty)
                    {
                        let now_ms = clock.now_ms();
                        self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                            .await?;
                    }
                    let resp = do_doc_batch_recipient_resolve(
                        meta,
                        &worker_cfg,
                        &clock,
                        &id_gen,
                        Some(cached_default_model_catalog()),
                        &parsed,
                    );
                    if let Some(ref data) = resp.data
                        && let Some(ref init) = data.needs_init
                    {
                        self.schedule_alarm_at(init.init_deadline_ms).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-maint-begin" => {
                    let parsed: CloudMaintBeginRpcReq = parse_rpc!(&body);
                    let id_gen = WasmIdGen::default();
                    let resp =
                        do_cloud_maint_begin(meta, &engine_cfg, &clock, &id_gen, &parsed);
                    if let Some(data) = &resp.data
                        && let Some(ts) = data.lease_alarm_ms
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-maint-commit" => {
                    let parsed: CloudMaintCommitRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_maint_commit(meta, &clock, &parsed);
                    if let Some(data) = &resp.data
                        && let Some(ts) = data.followup_alarm_ms
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/reconcile-alarm" => {
                    let resp = do_reconcile_alarm_inspect(meta, &clock);
                    if let Some(data) = &resp.data
                        && let Some(ts) = data.next_alarm_ms
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                _ => json_err(404, "not_found"),
            }
        }
    }

    struct WasmWsTransport<'a> {
        state: &'a State,
    }

    impl WasmWsTransport<'_> {
        fn sockets_for_conn(&self, conn_id: &str) -> Vec<WebSocket> {
            self.state.get_websockets_with_tag(&format!("conn:{conn_id}"))
        }

        fn collect_attachments(sockets: Vec<WebSocket>) -> Vec<(String, WsAttachment)> {
            sockets
                .into_iter()
                .filter_map(|ws| ws.deserialize_attachment::<WsAttachment>().ok().flatten())
                .map(|att| (att.conn_id.clone(), att))
                .collect()
        }
    }

    impl WsTransport for WasmWsTransport<'_> {
        fn send_text(&self, conn_id: &str, text: &str) -> bool {
            self.sockets_for_conn(conn_id)
                .into_iter()
                .any(|ws| ws.send_with_str(text).is_ok())
        }

        fn close_conn(&self, conn_id: &str, code: u16, reason: &str) -> bool {
            let mut closed = false;
            for ws in self.sockets_for_conn(conn_id) {
                if ws.close(Some(code), Some(reason)).is_ok() {
                    closed = true;
                }
            }
            closed
        }

        fn update_attachment(&self, conn_id: &str, att: &WsAttachment) {
            for ws in self.sockets_for_conn(conn_id) {
                let _ = ws.serialize_attachment(att);
            }
        }

        fn get_attachment(&self, conn_id: &str) -> Option<WsAttachment> {
            self.sockets_for_conn(conn_id)
                .into_iter()
                .find_map(|ws| ws.deserialize_attachment().ok().flatten())
        }

        fn list_conns(&self) -> Vec<(String, WsAttachment)> {
            Self::collect_attachments(self.state.get_websockets())
        }

        fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, WsAttachment)> {
            Self::collect_attachments(self.state.get_websockets_with_tag(tag))
        }
    }

    impl DurableObject for PikaDO {
        fn new(state: State, env: Env) -> Self {
            // RFC-006 §5.1: Hibernation-safe literal ping/pong auto-response so idle `?v=2`
            // WebSockets cause 0 DO wakes.
            if let Ok(pair) = WebSocketRequestResponsePair::new(
                r#"{"type":"ping"}"#,
                r#"{"type":"pong"}"#,
            ) {
                state.set_websocket_auto_response(&pair);
            }
            let meta = DoMeta::new(state.storage());
            Self {
                state,
                env,
                meta,
                caps: IsolateCaps::for_role(IsolateRole::PikaDo),
                telemetry: TelemetryState::new(),
                resolved_uid: RefCell::new(None),
                vault_providers_migrated: Cell::new(false),
                pending_cloud_ops: Rc::new(RefCell::new(HashMap::new())),
            }
        }

        async fn fetch(&self, mut req: Request) -> Result<Response> {
            let start_ms = WasmClock.now_ms();
            let counters = Arc::new(QueryTagCounters::new());
            let counted_meta = CountedMeta::new(&self.meta, Arc::clone(&counters));

            let header_uid = req.headers().get(HEADER_PIKA_UID)?;
            let uid = self.resolve_uid(header_uid)?;
            self.ensure_vault_providers_migrated_once(&counted_meta, &WasmClock, &uid);
            let url = req.url()?;
            let path = url.path().to_owned();
            let query = url.query().unwrap_or("").to_owned();

            // Internal Worker/Queue -> DO split RPCs (never exposed externally; EdgeWorker strips header).
            // Normalize trailing slash so root-mount `POST /__internal/tail-ingest/` matches Native (`RFC-009` §6.2 #1).
            let path_norm = pika_backend::routing::normalize_path(&path);
            if req.method() == Method::Post
                && path_norm.starts_with("/__internal/")
                && path_norm != "/__internal/tail-ingest"
            {
                if req.headers().get(HEADER_INTERNAL_JOB)?.as_deref()
                    != Some(INTERNAL_JOB_HEADER_VALUE)
                {
                    self.finish_do_event(start_ms, "control", Some(counters.as_ref()));
                    return json_err(404, "not_found");
                }
                let trigger = if path_norm == "/__internal/commit-batch" {
                    "ingest"
                } else {
                    "control"
                };
                let resp = self
                    .handle_internal_rpc(path_norm, &uid, &mut req, &counted_meta)
                    .await;
                self.finish_do_event(start_ms, trigger, Some(counters.as_ref()));
                return resp;
            }

            let worker_cfg = crate::worker_config_from_env(&self.env);
            let explicit_mount = req
                .headers()
                .get(HEADER_EXPLICIT_MOUNT)?
                .as_deref()
                == Some("1");
            let rel_path = match crate::resolve_worker_request(
                &path,
                &query,
                &worker_cfg.base_path,
                &worker_cfg.single_user,
            ) {
                Ok(r) => r.rel_path,
                Err(_) => pika_backend::routing::normalize_path(&path).to_owned(),
            };

            let mut hdrs = Vec::new();
            for (k, v) in req.headers().entries() {
                hdrs.push((k, v));
            }
            let method_str = req.method().to_string();
            let url_scheme = url.scheme().to_owned();
            // RFC-009 §6.2 #4: Restrict WebSocket upgrade handling strictly to GET on
            // `/api/node/ws` or `/api/v1/node/connect` (closing body-cap bypass on POST + Upgrade).
            let is_ws = req.method() == Method::Get
                && matches!(rel_path.as_str(), "/api/node/ws" | "/api/v1/node/connect")
                && hdrs.iter().any(|(k, v)| {
                    k.eq_ignore_ascii_case("upgrade") && v.trim().eq_ignore_ascii_case("websocket")
                });

            let clock = WasmClock;
            // Pre-body Stage 1-3 preflight before buffering/rejecting oversized bodies (`RFC-009` §6.2 #4).
            let preflight_req = PreflightRequest {
                method: &method_str,
                rel_path: &rel_path,
                query: &query,
                headers: &hdrs,
                url_scheme: &url_scheme,
                explicit_user_mount: explicit_mount,
                peer_ip: None,
            };
            let preflight =
                preflight_http_request(&worker_cfg, &counted_meta, &clock, &uid, &preflight_req);

            let body = match &preflight {
                PreflightOutcome::ShortCircuit(_) | PreflightOutcome::UiFallback => Vec::new(),
                PreflightOutcome::Proceed(passed) => {
                    if is_ws
                        || matches!(req.method(), Method::Get | Method::Head | Method::Options)
                    {
                        Vec::new()
                    } else {
                        let max_bytes = if passed.route.id == RouteId::PublicWebhook {
                            pika_backend::bots::MAX_WEBHOOK_BODY_BYTES
                        } else {
                            DO_MAX_CONTROL_RPC_BYTES
                        };
                        match read_request_bounded(&mut req, max_bytes).await {
                            Ok(b) => b,
                            Err(code) => {
                                self.finish_do_event(start_ms, "control", Some(counters.as_ref()));
                                return body_read_err(code);
                            }
                        }
                    }
                }
            };

            let http_req = crate::handlers::HttpRequest {
                method: method_str,
                rel_path,
                query,
                headers: hdrs,
                body,
                url_scheme,
                explicit_user_mount: explicit_mount,
                peer_ip: None,
            };

            let engine_cfg = EngineConfig::edge_default();
            let id_gen = WasmIdGen::default();
            let codec = StructuredZstdCodec;
            let prices = PriceTable::default();
            let ws_transport = WasmWsTransport { state: &self.state };
            let turn_client = DoTurnHttpClient;
            let ctx = HandlerContext {
                telemetry: Some(&self.telemetry),
                turn_client: &turn_client,
                is_wasm: true,
                db_size_bytes: Some(self.meta.database_size()),
                query_counters: Some(counters.as_ref()),
                sql_dur_ms: None,
                model_catalog: None,
            };

            // Handle RFC-015 Phase 3 owner-authenticated Cloud↔Node collaboration routes directly
            // inside `PikaDO` so they can execute real async `/api/node/ws` `cloud_agent.req` RPCs
            // after Stage 1–3 preflight (`OwnerNodeCloudControl`, `OwnerNodeAgentAssign`,
            // `OwnerNodeAgentTakeOver`).
            if let PreflightOutcome::Proceed(ref passed) = preflight
                && matches!(
                    passed.route.id,
                    RouteId::OwnerNodeCloudControl
                        | RouteId::OwnerNodeAgentAssign
                        | RouteId::OwnerNodeAgentTakeOver
                )
            {
                let raw_resp: HttpResponse = match passed.route.id {
                    RouteId::OwnerNodeCloudControl => {
                        let node_id = passed.route.param_decoded("id");
                        match http_node_cloud_control_presence(&counted_meta, &ws_transport, &node_id) {
                            Ok(mut view) => {
                                if view.online && view.cloud_agent_v1 {
                                    let cap_req = CloudAgentDispatchReq {
                                        op: "node.capabilities".to_owned(),
                                        node_id: node_id.clone(),
                                        conversation_id: None,
                                        bot_id: None,
                                        bot_epoch: None,
                                        admission_id: None,
                                        approval_id: None,
                                        run_epoch: 0,
                                        task_id: String::new(),
                                        expires_at: None,
                                        trigger_kind: Some("owner_chat".to_owned()),
                                        trust_class: Some("owner_trusted".to_owned()),
                                        project_id: None,
                                        target_doc_id: None,
                                        target_room: None,
                                        hops: None,
                                        params: serde_json::json!({}),
                                        owner_http: true,
                                    };
                                    if let Ok(prepared) = prepare_cloud_agent_dispatch(
                                        &counted_meta,
                                        &ws_transport,
                                        &clock,
                                        &id_gen,
                                        &cap_req,
                                    ) && let Ok(daemon_res) =
                                        self.dispatch_prepared_cloud_agent_op(&prepared).await
                                        && let Ok(val) = format_cloud_agent_res_for_rpc(&daemon_res)
                                    {
                                        view.mode = val
                                            .get("mode")
                                            .and_then(serde_json::Value::as_str)
                                            .map(str::to_owned);
                                        view.checkouts = val
                                            .get("checkouts")
                                            .and_then(serde_json::Value::as_array)
                                            .cloned();
                                        view.truncated = val
                                            .get("truncated")
                                            .and_then(serde_json::Value::as_bool);
                                    }
                                }
                                HttpResponse::json(200, &view).with_no_store()
                            }
                            Err(api) => api.with_no_store().into_http_response(),
                        }
                    }
                    RouteId::OwnerNodeAgentAssign => {
                        let node_id = passed.route.param_decoded("id");
                        let agent_id = passed.route.param_decoded("agentId");
                        match serde_json::from_slice::<OwnerNodeAssignRequest>(&http_req.body) {
                            Err(_) => ApiError::bad_request("invalid JSON body")
                                .with_no_store()
                                .into_http_response(),
                            Ok(body) => {
                                let resolved_conv_id = match body
                                    .conversation_id
                                    .as_deref()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                {
                                    Some(cid) => Some(cid.to_owned()),
                                    None => {
                                        self.maybe_ensure_owner_assign_conversation(
                                            &counted_meta,
                                            &worker_cfg,
                                            &engine_cfg,
                                            &uid,
                                            body.bot_id.trim(),
                                            body.project_id
                                                .as_deref()
                                                .map(str::trim)
                                                .filter(|s| !s.is_empty()),
                                        )
                                        .await
                                    }
                                };
                                let mut params = serde_json::json!({
                                    "agentId": agent_id,
                                    "botId": body.bot_id,
                                });
                                if let Some(sid) =
                                    body.session_id.filter(|s| !s.trim().is_empty())
                                {
                                    params["sessionId"] = serde_json::Value::String(sid);
                                }
                                if let Some(floor) =
                                    body.exec_floor.filter(|s| !s.trim().is_empty())
                                {
                                    params["execFloor"] = serde_json::Value::String(floor);
                                }
                                if let Some(mt) = body.max_turns {
                                    params["maxTurns"] = serde_json::Value::from(mt);
                                }
                                if let Some(ctrl_gen) = body.expected_controller_generation {
                                    params["expectedControllerGeneration"] =
                                        serde_json::Value::from(ctrl_gen);
                                }
                                let dispatch_req = CloudAgentDispatchReq {
                                    op: "agent.assign".to_owned(),
                                    node_id,
                                    conversation_id: resolved_conv_id,
                                    bot_id: Some(body.bot_id),
                                    bot_epoch: None,
                                    admission_id: None,
                                    approval_id: None,
                                    run_epoch: 0,
                                    task_id: String::new(),
                                    expires_at: None,
                                    trigger_kind: Some("owner_chat".to_owned()),
                                    trust_class: Some("owner_trusted".to_owned()),
                                    project_id: body.project_id,
                                    target_doc_id: None,
                                    target_room: None,
                                    hops: None,
                                    params,
                                    owner_http: true,
                                };
                                match prepare_cloud_agent_dispatch(
                                    &counted_meta,
                                    &ws_transport,
                                    &clock,
                                    &id_gen,
                                    &dispatch_req,
                                ) {
                                    Err(api) => api.with_no_store().into_http_response(),
                                    Ok(prepared) => {
                                        match self.dispatch_prepared_cloud_agent_op(&prepared).await
                                        {
                                            Err(api) => api.with_no_store().into_http_response(),
                                            Ok(daemon_res) => {
                                                match format_owner_assign_response(
                                                    &prepared,
                                                    &daemon_res,
                                                ) {
                                                    Ok(val) => HttpResponse::json(200, &val)
                                                        .with_no_store(),
                                                    Err(api) => {
                                                        api.with_no_store().into_http_response()
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    RouteId::OwnerNodeAgentTakeOver => {
                        let node_id = passed.route.param_decoded("id");
                        let agent_id = passed.route.param_decoded("agentId");
                        let parsed_body: std::result::Result<OwnerNodeTakeOverRequest, _> =
                            if http_req.body.is_empty() {
                                Ok(OwnerNodeTakeOverRequest::default())
                            } else {
                                serde_json::from_slice(&http_req.body)
                            };
                        match parsed_body {
                            Err(_) => ApiError::bad_request("invalid JSON body")
                                .with_no_store()
                                .into_http_response(),
                            Ok(body) => {
                                let mut params = serde_json::json!({
                                    "agentId": agent_id,
                                });
                                if let Some(sid) =
                                    body.session_id.filter(|s| !s.trim().is_empty())
                                {
                                    params["sessionId"] = serde_json::Value::String(sid);
                                }
                                if let Some(ctrl_gen) = body.controller_generation {
                                    params["controllerGeneration"] = serde_json::Value::from(ctrl_gen);
                                }
                                let dispatch_req = CloudAgentDispatchReq {
                                    op: "agent.take_over".to_owned(),
                                    node_id,
                                    conversation_id: None,
                                    bot_id: None,
                                    bot_epoch: None,
                                    admission_id: None,
                                    approval_id: None,
                                    run_epoch: 0,
                                    task_id: String::new(),
                                    expires_at: None,
                                    trigger_kind: Some("owner_chat".to_owned()),
                                    trust_class: Some("owner_trusted".to_owned()),
                                    project_id: None,
                                    target_doc_id: None,
                                    target_room: None,
                                    hops: None,
                                    params,
                                    owner_http: true,
                                };
                                match prepare_cloud_agent_dispatch(
                                    &counted_meta,
                                    &ws_transport,
                                    &clock,
                                    &id_gen,
                                    &dispatch_req,
                                ) {
                                    Err(api) => api.with_no_store().into_http_response(),
                                    Ok(prepared) => {
                                        match self.dispatch_prepared_cloud_agent_op(&prepared).await
                                        {
                                            Err(api) => api.with_no_store().into_http_response(),
                                            Ok(daemon_res) => {
                                                match format_cloud_agent_res_for_rpc(&daemon_res) {
                                                    Ok(val) => HttpResponse::json(200, &val)
                                                        .with_no_store(),
                                                    Err(api) => {
                                                        api.with_no_store().into_http_response()
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    _ => unreachable!(),
                };
                let (resp, effects) = finalize_http_response(
                    &counted_meta,
                    &codec,
                    &clock,
                    &id_gen,
                    &ctx,
                    &http_req.headers,
                    &http_req.rel_path,
                    raw_resp,
                    DispatchEffects::default(),
                );
                self.flush_effects(effects).await;
                self.finish_do_event(start_ms, "control", Some(counters.as_ref()));
                return streamed_response(resp.status, resp.headers, resp.body);
            }

            let (resp, effects) = handle_http_request_preflighted(
                &worker_cfg,
                &engine_cfg,
                &counted_meta,
                &NoObjects,
                &codec,
                &clock,
                &id_gen,
                &self.caps,
                &prices,
                &ws_transport,
                None,
                &ctx,
                &uid,
                &http_req,
                preflight,
            )
            .await;

            self.flush_effects(effects).await;

            // Ensure Bot pause (`POST /api/v1/bots/:id/{stop,pause}`) arms a follow-up alarm
            // so `cloud_abort_outbox` and lagging `bot_epoch_sync` pushes converge even on crash.
            if resp.status == 200
                && http_req.method == "POST"
                && http_req.rel_path.starts_with("/api/v1/bots/")
                && (http_req.rel_path.ends_with("/stop")
                    || http_req.rel_path.ends_with("/pause")
                    || http_req.rel_path.ends_with("/resume"))
            {
                let alarm_at = if http_req.rel_path.ends_with("/resume") {
                    clock.now_ms()
                } else {
                    clock.now_ms().saturating_add(CONTROL_PLANE_ALARM_RETRY_MS)
                };
                let _ = self.schedule_alarm_at(alarm_at).await;
            }

            self.finish_do_event(start_ms, "control", Some(counters.as_ref()));

            if let Some(plan) = resp.ws_accept {
                let pair = worker::WebSocketPair::new()?;
                let tag_refs: Vec<&str> = plan.tags.iter().map(String::as_str).collect();
                self.state.accept_websocket_with_tags(&pair.server, &tag_refs);
                if let Err(err) = pair.server.serialize_attachment(&plan.attachment) {
                    console_warn!("pika ws serialize_attachment failed: {err}");
                    let _ = pair.server.close(
                        Some(WS_CLOSE_ATTACHMENT_LOST),
                        Some("attachment_lost_retry"),
                    );
                    return Response::from_websocket(pair.client);
                }
                for frame in plan.initial_frames {
                    let _ = pair.server.send_with_str(&frame);
                }
                return Response::from_websocket(pair.client);
            }

            streamed_response(resp.status, resp.headers, resp.body)
        }

        async fn alarm(&self) -> Result<Response> {
            let start_ms = WasmClock.now_ms();
            let counters = Arc::new(QueryTagCounters::new());
            let counted_meta = CountedMeta::new(&self.meta, Arc::clone(&counters));

            let uid = self.stored_uid()?;
            let cfg = EngineConfig::edge_default();
            let clock = WasmClock;
            let ws_transport = WasmWsTransport { state: &self.state };

            let now_ms = clock.now_ms();
            // Only run/arm WS alarm while pending-hello sockets exist; once `hello` completes
            // all sockets use v2 client-initiated ping + `setWebSocketAutoResponse` (0 DO wakes).
            let next_ws_ms = if has_pending_hello_sockets(&ws_transport) {
                crate::ws_hub::on_alarm_ws(&counted_meta, &ws_transport, now_ms)
                    .map_err(|e| worker::Error::RustError(format!("ws alarm failed: {e}")))?
            } else {
                None
            };

            // RFC-007 §3.2 & RFC-010 §4.1.3: Pure-SQLite alarm planner (0 R2 calls in DO);
            // enqueues R2 jobs onto PIKA_JOBS and cloud maintenance onto PIKA_CLOUD_JOBS.
            let plan = plan_alarm_with_ws(&cfg, &counted_meta, &ws_transport, now_ms, &uid)
                .map_err(|e| worker::Error::RustError(format!("alarm plan failed: {e}")))?;
            if plan.alert_over_22h {
                console_warn!("pika tombstone GC SLA alert (>22h) for uid={uid}");
            }
            for item in &plan.ws_pruned.failed_schedule_items {
                pika_backend::ws_hub::broadcast_attention_item(&ws_transport, item);
            }
            for failure in &plan.link_failures {
                console_warn!(
                    "pika session link not restored for uid={uid}: {}: {}",
                    failure.code,
                    failure.message
                );
            }

            let worker_cfg = crate::worker_config_from_env(&self.env);
            let cloud_queue = if worker_cfg.cloud_conv_any_active() {
                self.env.queue("PIKA_CLOUD_JOBS").ok()
            } else {
                None
            };

            // RFC-010 §4.1.3 #2: When `PIKA_CLOUD_JOBS` is absent or Cloud purge is disabled,
            // execute `SkippedDisabled` deferral (`+300 s`) directly in SQLite so alarm() never spins!
            // Astra P1-11: Inspect `defer.ok` / `defer.data`; if deferral fails, arm a conservative
            // recovery alarm (`<= now_ms + 30 s`) and return an error so Cloudflare retries fire.
            let mut defer_next_alarm_ms: Option<i64> = None;
            let mut cloud_jobs_to_send: Vec<JobMessage> = Vec::new();
            if !plan.cloud_jobs.is_empty() {
                if cloud_queue.is_some() {
                    cloud_jobs_to_send = plan.cloud_jobs.clone();
                } else {
                    let defer = do_cloud_maint_defer_disabled(&counted_meta, &cfg, &clock, &uid);
                    match resolve_cloud_maint_defer_alarm(
                        &defer,
                        plan.next_alarm_ms,
                        next_ws_ms,
                        now_ms,
                    ) {
                        Ok(next_ms) => {
                            defer_next_alarm_ms = Some(next_ms);
                        }
                        Err((recovery_alarm_ms, detail)) => {
                            console_warn!(
                                "pika cloud_maint_defer_disabled failed for uid={uid}: {detail}; arming recovery alarm at {recovery_alarm_ms}"
                            );
                            let _ = self.schedule_alarm_at(recovery_alarm_ms).await;
                            self.finish_do_event(start_ms, "alarm", Some(counters.as_ref()));
                            return Err(worker::Error::RustError(format!(
                                "cloud maintenance disabled deferral failed: {detail}"
                            )));
                        }
                    }
                }
            }

            // RFC-010 §4.1.3 #1: Arm pre-enqueue `120 s` watchdog BEFORE the first `queue.send`
            // so a crash mid-enqueue recovers automatically.
            if !plan.jobs.is_empty() || !cloud_jobs_to_send.is_empty() {
                let watchdog = [
                    plan.next_alarm_ms,
                    next_ws_ms,
                    defer_next_alarm_ms,
                    Some(now_ms.saturating_add(PRE_ENQUEUE_WATCHDOG_MS)),
                ]
                .into_iter()
                .flatten()
                .min()
                .unwrap_or_else(|| now_ms.saturating_add(PRE_ENQUEUE_WATCHDOG_MS));
                self.schedule_alarm_at(watchdog).await?;
            }

            let mut queue_send_failed = false;
            if !plan.jobs.is_empty() {
                if let Ok(queue) = self.env.queue("PIKA_JOBS") {
                    for job in &plan.jobs {
                        if queue.send(job).await.is_err() {
                            queue_send_failed = true;
                        }
                    }
                } else {
                    queue_send_failed = true;
                }
            }
            if !cloud_jobs_to_send.is_empty()
                && let Some(ref cqueue) = cloud_queue
            {
                for job in &cloud_jobs_to_send {
                    if cqueue.send(job).await.is_err() {
                        queue_send_failed = true;
                    }
                }
            }

            let lagging_epoch_syncs = match retry_lagging_bot_epoch_syncs(&counted_meta, &ws_transport) {
                Ok(n) => n,
                Err(e) => {
                    console_warn!("pika bot_epoch_sync retry failed for uid={uid}: {e:#}");
                    0
                }
            };
            let mut unconfirmed_question_answers = 0usize;
            for nid in pika_backend::ws_hub::list_connected_control_node_ids(&ws_transport) {
                if let Ok(n) = push_agent_question_answers(&counted_meta, &ws_transport, &nid) {
                    unconfirmed_question_answers += n;
                }
            }

            let cloud_conv_dispatch_available =
                worker_cfg.cloud_conv_any_active() && self.env.service("PIKA_CONV").is_ok();

            let mut remaining_cloud_aborts_due = plan.cloud_aborts_due;
            if plan.cloud_aborts_due && cloud_conv_dispatch_available {
                let due_aborts = counted_meta
                    .read(|r| catalog::list_due_cloud_aborts(r, now_ms, 8))
                    .unwrap_or_default();
                for abort_row in due_aborts {
                    let outcome = crate::cloud_edge::wasm::send_pause_cutoff_to_conv(
                        &self.env,
                        &worker_cfg,
                        &uid,
                        &abort_row.conv_id,
                        &abort_row.bot_id,
                        abort_row.abort_epoch,
                        "alarm_pause_cutoff",
                    )
                    .await;
                    let attempt_now = clock.now_ms();
                    match outcome {
                        crate::cloud_edge::wasm::PauseCutoffSendOutcome::Acked
                        | crate::cloud_edge::wasm::PauseCutoffSendOutcome::NotFoundOrGone => {
                            let _ = counted_meta.tx(|tx| {
                                let _ = catalog::ack_cloud_abort_tx(
                                    tx,
                                    &abort_row.conv_id,
                                    abort_row.abort_epoch,
                                    attempt_now,
                                )?;
                                Ok(())
                            });
                        }
                        crate::cloud_edge::wasm::PauseCutoffSendOutcome::Holding
                        | crate::cloud_edge::wasm::PauseCutoffSendOutcome::Failed => {
                            let shift = u32::try_from(abort_row.attempts.clamp(0, 5)).unwrap_or(5);
                            let backoff_ms = CONTROL_PLANE_ALARM_RETRY_MS
                                .saturating_mul(1i64 << shift);
                            let _ = counted_meta.tx(|tx| {
                                let _ = catalog::record_cloud_abort_attempt_tx(
                                    tx,
                                    &abort_row.conv_id,
                                    abort_row.abort_epoch,
                                    attempt_now.saturating_add(backoff_ms),
                                )?;
                                Ok(())
                            });
                        }
                    }
                }
                remaining_cloud_aborts_due = counted_meta
                    .read(|r| Ok(!catalog::list_due_cloud_aborts(r, clock.now_ms(), 1)?.is_empty()))
                    .unwrap_or(true);
            }

            // Dispatch waking `PikaDO` Waits (`waking_event | waking_deadline`) via `POST /__internal/admit`
            // and settle quota strictly once (`WaitLifecycle.tla`, P1 #4).
            let mut remaining_waking_waits_due = plan.waking_waits_due;
            if plan.waking_waits_due && cloud_conv_dispatch_available {
                let waking = counted_meta
                    .read(|r| catalog::list_waking_waits(r, now_ms, 16))
                    .unwrap_or_default();
                for wait in waking {
                    let admit_body = counted_meta
                        .read(|r| prepare_wait_fired_admit_body(r, &wait))
                        .ok()
                        .flatten();

                    let outcome = match admit_body {
                        Some(body) => {
                            let attempt_now = clock.now_ms();
                            let _ = counted_meta.tx(|tx| {
                                catalog::record_wait_attempt_tx(tx, &wait.wait_id, attempt_now)
                            });
                            crate::cloud_edge::wasm::send_internal_admit_to_conv(
                                &self.env,
                                &worker_cfg,
                                &uid,
                                &wait.conversation_id,
                                &body,
                                "alarm_wait_fired",
                            )
                            .await
                        }
                        None => crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject,
                    };
                    let _ = settle_wait_after_admit_tx(
                        &counted_meta,
                        &wait.wait_id,
                        outcome,
                        clock.now_ms(),
                    );
                }
                remaining_waking_waits_due = counted_meta
                    .read(|r| Ok(!catalog::list_waking_waits(r, clock.now_ms(), 1)?.is_empty()))
                    .unwrap_or(true);
            }

            // Reconcile/retry any previously `'dispatched'` schedule claims (expired past
            // `retry_until_ms` -> `'cancelled'`; otherwise retry frozen envelope against original
            // `conv_id` per RFC-016 §3.1), then claim, linearize, dispatch, and settle due
            // `bot_automations` (`RFC-016` §3.1, P1 #4).
            let mut remaining_bot_automations_due = plan.bot_automations_due;
            if plan.bot_automations_due && cloud_conv_dispatch_available {
                let pending_claims = counted_meta
                    .read(|r| catalog::list_pending_dispatched_schedule_claims(r, now_ms, 8))
                    .unwrap_or_default();
                for claim in pending_claims {
                    let retry_now = clock.now_ms();
                    let is_once = counted_meta
                        .read(|r| catalog::get_bot_automation(r, &claim.bot_id, &claim.automation_id))
                        .ok()
                        .flatten()
                        .is_some_and(|a| a.trigger_kind == "once");
                    if retry_now >= claim.retry_until_ms {
                        let _ = settle_schedule_after_admit_tx_with_ws(
                            &counted_meta,
                            Some(&ws_transport),
                            &claim,
                            is_once,
                            crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject,
                            retry_now,
                        );
                        continue;
                    }
                    let Ok(admit_body) =
                        serde_json::from_str::<serde_json::Value>(&claim.frozen_envelope_json)
                    else {
                        let _ = settle_schedule_after_admit_tx_with_ws(
                            &counted_meta,
                            Some(&ws_transport),
                            &claim,
                            is_once,
                            crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject,
                            retry_now,
                        );
                        continue;
                    };
                    let _ = counted_meta.tx(|tx| {
                        catalog::record_schedule_claim_attempt_tx(
                            tx,
                            &claim.automation_id,
                            claim.schedule_rev,
                            claim.utc_slot_ms,
                            retry_now,
                        )
                    });
                    let outcome = crate::cloud_edge::wasm::send_internal_admit_to_conv(
                        &self.env,
                        &worker_cfg,
                        &uid,
                        &claim.conv_id,
                        &admit_body,
                        "alarm_schedule_retry",
                    )
                    .await;
                    let _ = settle_schedule_after_admit_tx_with_ws(
                        &counted_meta,
                        Some(&ws_transport),
                        &claim,
                        is_once,
                        outcome,
                        clock.now_ms(),
                    );
                }

                let id_gen = WasmIdGen::default();
                let due_autos = counted_meta
                    .read(|r| catalog::list_due_bot_automations(r, now_ms, 8))
                    .unwrap_or_default();
                for auto in due_autos {
                    let slot_now = clock.now_ms();
                    let slot_ms = auto.next_run_at.unwrap_or(slot_now);
                    let next_run_at = compute_next_automation_run_at(&auto, slot_ms, slot_now);
                    let is_once = auto.trigger_kind == "once";

                    let bot = match counted_meta.read(|r| catalog::get_bot_by_id(r, &auto.bot_id)) {
                        Ok(Some(b)) if b.enabled && !b.paused => b,
                        _ => continue,
                    };

                    // Resolve active target conversation (reuse for persistent mode, or create+init).
                    let logical_key = format!("auto:{}", auto.id);
                    let mut target_conv_id = if auto.conversation_mode == "persistent" {
                        counted_meta
                            .read(|r| find_persistent_schedule_conversation(r, &auto))
                            .ok()
                            .flatten()
                    } else {
                        None
                    };

                    if target_conv_id.is_none() {
                        let create_req = CloudConvCreateRpcReq {
                            uid: uid.clone(),
                            name: Some(auto.name.clone()),
                            project_id: auto.project_id.clone(),
                            owner_kind: Some(if auto.conversation_mode == "persistent" {
                                catalog::CloudOwnerKind::BotPersistent
                            } else {
                                catalog::CloudOwnerKind::BotAutomated
                            }),
                            bot_id: Some(bot.bot_id.clone()),
                            trust_class: Some(catalog::CloudTrustClass::OwnerTrusted),
                            logical_key: (auto.conversation_mode == "persistent")
                                .then_some(logical_key.clone()),
                            ..Default::default()
                        };
                        if let Ok(created) = do_cloud_conv_create_with_ws(
                            &counted_meta,
                            &worker_cfg,
                            &clock,
                            &id_gen,
                            Some(cached_default_model_catalog()),
                            Some(&ws_transport),
                            &create_req,
                        )
                        .into_result()
                        {
                            match created {
                                CloudConvCreateRpcResp::Existing { conversation } => {
                                    target_conv_id = Some(conversation.id);
                                }
                                CloudConvCreateRpcResp::NeedsInit {
                                    conversation,
                                    init_nonce,
                                    mut init_body,
                                    ..
                                } => {
                                    if let Ok(cfg_val) = do_cloud_conv_config(
                                        &counted_meta,
                                        &worker_cfg,
                                        Some(cached_default_model_catalog()),
                                        &CloudConvConfigRpcReq {
                                            uid: uid.clone(),
                                            conversation_id: conversation.id.clone(),
                                            trigger_kind: Some(if auto.trigger_kind == "look_around" {
                                                pika_core::policy::TriggerKind::LookAround
                                            } else {
                                                pika_core::policy::TriggerKind::OwnerSchedule
                                            }),
                                            target_doc_id: None,
                                            target_room: None,
                                        },
                                    )
                                    .into_result()
                                    {
                                        crate::cloud_edge::merge_bot_config_into_init_body(
                                            &mut init_body,
                                            &cfg_val,
                                        );
                                    }
                                    if crate::cloud_edge::wasm::send_init_to_conv(
                                        &self.env,
                                        &worker_cfg,
                                        &uid,
                                        &conversation.id,
                                        &init_nonce,
                                        &init_body,
                                        "alarm_sched_init",
                                    )
                                    .await
                                        && matches!(
                                            do_cloud_conv_activate(
                                                &counted_meta,
                                                &cfg,
                                                &clock,
                                                &CloudConvActivateRpcReq {
                                                    uid: uid.clone(),
                                                    id: conversation.id.clone(),
                                                    init_nonce,
                                                },
                                            )
                                            .into_result(),
                                            Ok(CloudConvActivateRpcResp::Activated { .. })
                                        )
                                    {
                                        target_conv_id = Some(conversation.id);
                                    }
                                }
                            }
                        }
                    }

                    let occurrence_id =
                        format!("sched:{}:{}:{}", auto.id, auto.schedule_rev, slot_ms);
                    let admission_id =
                        format!("adm_sched_{}", id_gen.next_ulid(clock.now_ms()));
                    let Some(conv_id) = target_conv_id else {
                        // Advance schedule slot and cancel claim so missing provider creds never spin at 5 s.
                        let params = catalog::ClaimScheduleSlotParams {
                            automation_id: auto.id.clone(),
                            bot_id: bot.bot_id.clone(),
                            utc_slot_ms: slot_ms,
                            next_run_at,
                            conv_id: format!("uninitialized:{}", auto.id),
                            occurrence_id,
                            admission_id,
                            frozen_envelope_json: "{}".to_owned(),
                            content_digest: pika_core::util::sha256_hex(b"{}"),
                            retry_until_ms: slot_now,
                        };
                        if let Ok(catalog::ClaimScheduleSlotOutcome::Claimed(claim)) = counted_meta
                            .tx(|tx| catalog::claim_due_schedule_slot_tx(tx, &params, clock.now_ms()))
                        {
                            let _ = settle_schedule_after_admit_tx_with_ws(
                                &counted_meta,
                                Some(&ws_transport),
                                &claim,
                                is_once,
                                crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject,
                                clock.now_ms(),
                            );
                        }
                        continue;
                    };

                    let mut admit_body = crate::cloud_edge::build_schedule_admit_body(
                        &auto,
                        &bot,
                        &conv_id,
                        &occurrence_id,
                        &admission_id,
                    );
                    {
                        let sched_trigger = if auto.trigger_kind == "look_around" {
                            pika_core::policy::TriggerKind::LookAround
                        } else {
                            pika_core::policy::TriggerKind::OwnerSchedule
                        };
                        let pinned = counted_meta
                            .read(|r| -> anyhow::Result<Option<String>> {
                                match catalog::get_cloud_conversation(r, &conv_id)? {
                                    Some(conv_row) => {
                                        pika_backend::split_rpc::resolve_bot_pinned_memory_for_trigger(
                                            r,
                                            &conv_row,
                                            sched_trigger,
                                            None,
                                            None,
                                        )
                                    }
                                    None => Ok(None),
                                }
                            })
                            .ok()
                            .flatten();
                        crate::cloud_edge::attach_pinned_memory(&mut admit_body, pinned);
                    }
                    let frozen_envelope_json = admit_body.to_string();
                    let content_digest =
                        pika_core::util::sha256_hex(frozen_envelope_json.as_bytes());
                    let grace_ms = auto.missed_run_grace_min.max(1).saturating_mul(60_000);
                    let params = catalog::ClaimScheduleSlotParams {
                        automation_id: auto.id.clone(),
                        bot_id: bot.bot_id.clone(),
                        utc_slot_ms: slot_ms,
                        next_run_at,
                        conv_id: conv_id.clone(),
                        occurrence_id,
                        admission_id,
                        frozen_envelope_json,
                        content_digest,
                        retry_until_ms: slot_now.saturating_add(grace_ms),
                    };
                    let claim = match counted_meta
                        .tx(|tx| catalog::claim_due_schedule_slot_tx(tx, &params, clock.now_ms()))
                    {
                        Ok(catalog::ClaimScheduleSlotOutcome::Claimed(c)) => c,
                        _ => continue,
                    };
                    let dispatched = match counted_meta.tx(|tx| {
                        catalog::transition_schedule_claim_to_dispatched_tx(
                            tx,
                            &claim.automation_id,
                            claim.schedule_rev,
                            claim.utc_slot_ms,
                            clock.now_ms(),
                        )
                    }) {
                        Ok(catalog::DispatchScheduleClaimOutcome::Dispatched(c)) => c,
                        _ => continue,
                    };

                    let outcome = crate::cloud_edge::wasm::send_internal_admit_to_conv(
                        &self.env,
                        &worker_cfg,
                        &uid,
                        &dispatched.conv_id,
                        &admit_body,
                        "alarm_schedule_admit",
                    )
                    .await;
                    let _ = settle_schedule_after_admit_tx_with_ws(
                        &counted_meta,
                        Some(&ws_transport),
                        &dispatched,
                        is_once,
                        outcome,
                        clock.now_ms(),
                    );
                }
                remaining_bot_automations_due = counted_meta
                    .read(|r| {
                        Ok(!catalog::list_due_bot_automations(r, clock.now_ms(), 1)?.is_empty()
                            || !catalog::list_pending_dispatched_schedule_claims(r, clock.now_ms(), 1)?.is_empty())
                    })
                    .unwrap_or(true);
            }

            // Drain due `cloud_agent_inbox` wake groups (`kind: "agent_event"`, `producer: "cloud_agent"`)
            // into `ConversationDO POST /__internal/admit` (`RFC-015` §4.4, `InternalAdmissionInbox.tla`).
            let mut remaining_cloud_agent_wakes_due = counted_meta
                .read(|r| Ok(!catalog::list_pending_cloud_agent_wakes(r, clock.now_ms(), 1)?.is_empty()))
                .unwrap_or(false);
            if remaining_cloud_agent_wakes_due && cloud_conv_dispatch_available {
                let mut groups = Vec::new();
                for _ in 0..16 {
                    let group = match counted_meta
                        .tx(|tx| catalog::claim_agent_wake_group_tx(tx, clock.now_ms()))
                    {
                        Ok(group) => group,
                        Err(e) => {
                            console_warn!(
                                "claim_agent_wake_group failed for uid={uid}: {e:#}"
                            );
                            None
                        }
                    };
                    match group {
                        Some(group) => groups.push(group),
                        None => break,
                    }
                }
                for group in groups {
                    let wake_row = &group.rows[0];
                    let prep = counted_meta
                        .read(|r| prepare_cloud_agent_wake_admit_body(r, wake_row))
                        .unwrap_or(CloudAgentWakePrep::DeadLetter);
                    match prep {
                        CloudAgentWakePrep::SkipStaleOrPaused => {
                            if wake_row.node_id == catalog::OWNER_ANSWER_NODE {
                                let _ = settle_cloud_agent_wake_group_status_tx(
                                    &counted_meta,
                                    &group.rows,
                                    "skipped",
                                    clock.now_ms(),
                                );
                                if let Ok(Some(question)) = counted_meta
                                    .read(|r| catalog::get_attention_item(r, &wake_row.session_id))
                                {
                                    pika_backend::ws_hub::broadcast_attention_item(
                                        &ws_transport,
                                        &question,
                                    );
                                }
                            } else if let Ok(handed) = settle_cloud_agent_wake_group_status_tx(
                                &counted_meta,
                                &group.rows,
                                "skipped",
                                clock.now_ms(),
                            ) {
                                for item in &handed {
                                    pika_backend::ws_hub::broadcast_attention_item(
                                        &ws_transport,
                                        item,
                                    );
                                }
                            }
                        }
                        CloudAgentWakePrep::DeadLetter => {
                            if wake_row.node_id == catalog::OWNER_ANSWER_NODE {
                                let _ = settle_owner_answer_after_admit_tx(
                                    &counted_meta,
                                    Some(&ws_transport),
                                    wake_row,
                                    crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject,
                                    clock.now_ms(),
                                );
                            } else if let Ok(handed) = settle_cloud_agent_wake_group_status_tx(
                                &counted_meta,
                                &group.rows,
                                "dead_letter",
                                clock.now_ms(),
                            ) {
                                for item in &handed {
                                    pika_backend::ws_hub::broadcast_attention_item(
                                        &ws_transport,
                                        item,
                                    );
                                }
                            }
                        }
                        CloudAgentWakePrep::Ready { conv_id, mut body } => {
                            if group.rows.len() > 1 {
                                body["content"] = serde_json::Value::String(
                                    crate::cloud_edge::agent_results_text(&group.rows),
                                );
                            }
                            let outcome = crate::cloud_edge::wasm::send_internal_admit_to_conv(
                                &self.env,
                                &worker_cfg,
                                &uid,
                                &conv_id,
                                &body,
                                "alarm_agent_event",
                            )
                            .await;
                            if wake_row.node_id == catalog::OWNER_ANSWER_NODE {
                                let _ = settle_owner_answer_after_admit_tx(
                                    &counted_meta,
                                    Some(&ws_transport),
                                    wake_row,
                                    outcome,
                                    clock.now_ms(),
                                );
                            } else {
                                let status = match outcome {
                                    crate::cloud_edge::InternalAdmitSendOutcome::Delivered => {
                                        "delivered"
                                    }
                                    crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject => {
                                        "dead_letter"
                                    }
                                    crate::cloud_edge::InternalAdmitSendOutcome::TransientRetry => {
                                        "pending"
                                    }
                                };
                                if let Ok(handed) = settle_cloud_agent_wake_group_status_tx(
                                    &counted_meta,
                                    &group.rows,
                                    status,
                                    clock.now_ms(),
                                ) {
                                    for item in &handed {
                                        pika_backend::ws_hub::broadcast_attention_item(
                                            &ws_transport,
                                            item,
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
                remaining_cloud_agent_wakes_due = counted_meta
                    .read(|r| Ok(!catalog::list_pending_cloud_agent_wakes(r, clock.now_ms(), 1)?.is_empty()))
                    .unwrap_or(true);
            }

            // Hand Agent questions that waited 10 minutes for the Bot over to the owner.
            let due_questions = counted_meta
                .read(|r| catalog::due_agent_questions(r, clock.now_ms()))
                .unwrap_or_default();
            for question in due_questions {
                if let Ok(Some(updated)) = counted_meta.tx(|tx| {
                    catalog::hand_question_to_owner_tx(tx, &question.item_id, clock.now_ms())
                }) {
                    pika_backend::ws_hub::broadcast_attention_item(&ws_transport, &updated);
                }
            }

            // Drain due `bot_webhook_outbox` rows into isolated `BotAutomated` `untrusted_external`
            // `hook:<receiptId>` Conversations (`RFC-016` §3.4 & §4.1).
            let mut remaining_webhook_outbox_due = plan.webhook_outbox_due;
            if plan.webhook_outbox_due && cloud_conv_dispatch_available {
                let due_webhooks = counted_meta
                    .read(|r| catalog::list_due_bot_webhook_outbox(r, now_ms, 8))
                    .unwrap_or_default();
                for wh_row in due_webhooks {
                    let (dispatched_row, bot_epoch) = match counted_meta.tx(|tx| {
                        catalog::transition_webhook_outbox_to_dispatched_tx(
                            tx,
                            &wh_row.receipt_id,
                            clock.now_ms(),
                        )
                    }) {
                        Ok(catalog::DispatchWebhookOutboxOutcome::Dispatched {
                            row,
                            bot_epoch,
                        }) => (*row, bot_epoch),
                        _ => continue,
                    };

                    let logical_key = format!("hook:{}", dispatched_row.receipt_id);
                    let project_id = counted_meta
                        .read(|r| resolve_webhook_outbox_project_id(r, &dispatched_row))
                        .ok()
                        .flatten();
                    let run_name = counted_meta
                        .read(|r| resolve_webhook_display_name(r, &dispatched_row))
                        .unwrap_or_else(|_| "Webhook".to_owned());
                    let conv_id = match self
                        .ensure_active_bot_conversation(
                            &counted_meta,
                            &worker_cfg,
                            &cfg,
                            &uid,
                            &dispatched_row.bot_id,
                            &logical_key,
                            Some(&dispatched_row.conv_id),
                            catalog::CloudOwnerKind::BotAutomated,
                            catalog::CloudTrustClass::UntrustedExternal,
                            project_id,
                            run_name,
                            pika_core::policy::TriggerKind::ExternalWebhook,
                            None,
                            "alarm_webhook_init",
                        )
                        .await
                    {
                        Ok(cid) => cid,
                        Err(outcome) => {
                            let _ = settle_webhook_outbox_after_admit_tx_with_ws(
                                &counted_meta,
                                Some(&ws_transport),
                                &dispatched_row,
                                outcome,
                                clock.now_ms(),
                            );
                            continue;
                        }
                    };
                    if dispatched_row.conv_id != conv_id {
                        let _ = counted_meta.tx(|tx| {
                            catalog::update_bot_webhook_outbox_conv_id_tx(
                                tx,
                                &dispatched_row.receipt_id,
                                &conv_id,
                                clock.now_ms(),
                            )
                        });
                    }

                    let admit_body = counted_meta
                        .read(|r| {
                            let Some(conv) = catalog::get_cloud_conversation(r, &conv_id)? else {
                                return Ok(None);
                            };
                            prepare_webhook_outbox_admit_body(r, &dispatched_row, &conv, bot_epoch)
                        })
                        .ok()
                        .flatten();
                    let outcome = match admit_body {
                        Some(body) => {
                            crate::cloud_edge::wasm::send_internal_admit_to_conv(
                                &self.env,
                                &worker_cfg,
                                &uid,
                                &conv_id,
                                &body,
                                "alarm_webhook_admit",
                            )
                            .await
                        }
                        None => crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject,
                    };
                    let _ = settle_webhook_outbox_after_admit_tx_with_ws(
                        &counted_meta,
                        Some(&ws_transport),
                        &dispatched_row,
                        outcome,
                        clock.now_ms(),
                    );
                }
                remaining_webhook_outbox_due = counted_meta
                    .read(|r| Ok(!catalog::list_due_bot_webhook_outbox(r, clock.now_ms(), 1)?.is_empty()))
                    .unwrap_or(true);
            }

            // Drain due `relay_cloud_deliveries` `#room` Bot mentions into deterministic persistent
            // `room:<roomName>:<trustClass>` Conversations (`RFC-016` §4.1 & §5.1). The recipient
            // `conv_id` is written in the same transaction that marks the row dispatched; retries
            // go to that id even if archived. A failed init leaves the row pending and unsent.
            let mut remaining_room_deliveries_due = plan.room_deliveries_due;
            if plan.room_deliveries_due && cloud_conv_dispatch_available {
                let due_deliveries = counted_meta
                    .read(|r| catalog::list_due_relay_cloud_deliveries(r, now_ms, 8))
                    .unwrap_or_default();
                for deliv in due_deliveries {
                    let now = clock.now_ms();
                    let mut row = match counted_meta.tx(|tx| {
                        catalog::validate_relay_cloud_delivery_dispatch_tx(tx, &deliv.delivery_id, now)
                    }) {
                        Ok(catalog::DispatchRelayCloudDeliveryOutcome::Dispatched(d)) => *d,
                        Ok(_) => continue,
                        Err(e) => {
                            console_warn!("room delivery validate failed for {}: {e}", deliv.delivery_id);
                            continue;
                        }
                    };
                    let conv_id = if let Some(cid) = row.conv_id.clone().filter(|s| !s.is_empty()) {
                        cid
                    } else if row.status == "dispatched" {
                        // Pre-upgrade row: use the one conversation created for this key before
                        // dispatch, archived included; otherwise settle visibly and never send.
                        let logical_key = format!("room:{}:{}", row.room, row.trust_class);
                        let matches = counted_meta.read(|r| {
                            catalog::list_bot_conversations_by_logical_key_including_archived(
                                r,
                                &row.bot_id,
                                &logical_key,
                                row.updated_at,
                            )
                        });
                        match matches {
                            Ok(rows) if rows.len() == 1 => {
                                let cid = rows[0].id.clone();
                                if let Err(e) = counted_meta.tx(|tx| {
                                    catalog::bind_relay_cloud_delivery_conv_id_tx(
                                        tx,
                                        &row.delivery_id,
                                        &cid,
                                        now,
                                    )
                                }) {
                                    console_warn!("room delivery bind failed for {}: {e}", row.delivery_id);
                                    let _ = settle_room_delivery_after_admit_tx_with_ws(
                                        &counted_meta,
                                        Some(&ws_transport),
                                        &row,
                                        crate::cloud_edge::InternalAdmitSendOutcome::TransientRetry,
                                        now,
                                    );
                                    continue;
                                }
                                cid
                            }
                            Ok(rows) => {
                                console_warn!(
                                    "room delivery {} has {} legacy recipients; settling visibly",
                                    row.delivery_id,
                                    rows.len()
                                );
                                let _ = settle_room_delivery_after_admit_tx_with_ws(
                                    &counted_meta,
                                    Some(&ws_transport),
                                    &row,
                                    crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject,
                                    now,
                                );
                                continue;
                            }
                            Err(e) => {
                                console_warn!("room delivery legacy lookup failed for {}: {e}", row.delivery_id);
                                let _ = settle_room_delivery_after_admit_tx_with_ws(
                                    &counted_meta,
                                    Some(&ws_transport),
                                    &row,
                                    crate::cloud_edge::InternalAdmitSendOutcome::TransientRetry,
                                    now,
                                );
                                continue;
                            }
                        }
                    } else {
                        let Ok(trust_class) = catalog::CloudTrustClass::parse(&row.trust_class) else {
                            let _ = settle_room_delivery_after_admit_tx_with_ws(
                                &counted_meta,
                                Some(&ws_transport),
                                &row,
                                crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject,
                                now,
                            );
                            continue;
                        };
                        let trigger_kind = match row.trigger_kind.as_str() {
                            "room_mention_owner" => pika_core::policy::TriggerKind::RoomMentionOwner,
                            "room_mention_non_owner" => {
                                pika_core::policy::TriggerKind::RoomMentionNonOwner
                            }
                            _ => {
                                let _ = settle_room_delivery_after_admit_tx_with_ws(
                                    &counted_meta,
                                    Some(&ws_transport),
                                    &row,
                                    crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject,
                                    now,
                                );
                                continue;
                            }
                        };
                        let logical_key = format!("room:{}:{}", row.room, row.trust_class);
                        let project_id = match counted_meta
                            .read(|r| resolve_room_logical_project_id(r, &row.room))
                        {
                            Ok(pid) => pid,
                            Err(e) => {
                                console_warn!("room delivery project lookup failed for {}: {e}", row.delivery_id);
                                let shift = u32::try_from(row.attempts.clamp(0, 5)).unwrap_or(5);
                                let retry_at = now.saturating_add(
                                    CONTROL_PLANE_ALARM_RETRY_MS.saturating_mul(1i64 << shift),
                                );
                                let _ = counted_meta.tx(|tx| {
                                    catalog::defer_relay_cloud_delivery_pending_tx(
                                        tx,
                                        &row.delivery_id,
                                        retry_at,
                                        now,
                                    )
                                });
                                continue;
                            }
                        };
                        let cid = match self
                            .ensure_active_bot_conversation(
                                &counted_meta,
                                &worker_cfg,
                                &cfg,
                                &uid,
                                &row.bot_id,
                                &logical_key,
                                None,
                                catalog::CloudOwnerKind::BotPersistent,
                                trust_class,
                                project_id,
                                format!("#{}", row.room),
                                trigger_kind,
                                Some(row.room.clone()),
                                "alarm_room_init",
                            )
                            .await
                        {
                            Ok(cid) => cid,
                            Err(crate::cloud_edge::InternalAdmitSendOutcome::TransientRetry) => {
                                let shift = u32::try_from(row.attempts.clamp(0, 5)).unwrap_or(5);
                                let retry_at = now.saturating_add(
                                    CONTROL_PLANE_ALARM_RETRY_MS.saturating_mul(1i64 << shift),
                                );
                                if let Err(e) = counted_meta.tx(|tx| {
                                    catalog::defer_relay_cloud_delivery_pending_tx(
                                        tx,
                                        &row.delivery_id,
                                        retry_at,
                                        now,
                                    )
                                }) {
                                    console_warn!("room delivery defer failed for {}: {e}", row.delivery_id);
                                }
                                continue;
                            }
                            Err(outcome) => {
                                let _ = settle_room_delivery_after_admit_tx_with_ws(
                                    &counted_meta,
                                    Some(&ws_transport),
                                    &row,
                                    outcome,
                                    now,
                                );
                                continue;
                            }
                        };
                        match counted_meta.tx(|tx| {
                            catalog::dispatch_relay_cloud_delivery_with_conv_tx(
                                tx,
                                &row.delivery_id,
                                &cid,
                                now,
                            )
                        }) {
                            Ok(catalog::DispatchRelayCloudDeliveryOutcome::Dispatched(d)) => {
                                row = *d;
                            }
                            Ok(_) => continue,
                            Err(e) => {
                                console_warn!("room delivery pin write failed for {}: {e}", row.delivery_id);
                                let shift = u32::try_from(row.attempts.clamp(0, 5)).unwrap_or(5);
                                let retry_at = now.saturating_add(
                                    CONTROL_PLANE_ALARM_RETRY_MS.saturating_mul(1i64 << shift),
                                );
                                let _ = counted_meta.tx(|tx| {
                                    catalog::defer_relay_cloud_delivery_pending_tx(
                                        tx,
                                        &row.delivery_id,
                                        retry_at,
                                        now,
                                    )
                                });
                                continue;
                            }
                        }
                        cid
                    };

                    let admit_body = match counted_meta.read(|r| -> anyhow::Result<Option<serde_json::Value>> {
                        let Some(conv) = catalog::get_cloud_conversation(r, &conv_id)? else {
                            return Ok(None);
                        };
                        prepare_room_delivery_admit_body(r, &row, &conv)
                    }) {
                        Ok(Some(body)) => body,
                        Ok(None) => {
                            let _ = settle_room_delivery_after_admit_tx_with_ws(
                                &counted_meta,
                                Some(&ws_transport),
                                &row,
                                crate::cloud_edge::InternalAdmitSendOutcome::PermanentReject,
                                now,
                            );
                            continue;
                        }
                        Err(e) => {
                            console_warn!("room delivery admit body failed for {}: {e}", row.delivery_id);
                            let _ = settle_room_delivery_after_admit_tx_with_ws(
                                &counted_meta,
                                Some(&ws_transport),
                                &row,
                                crate::cloud_edge::InternalAdmitSendOutcome::TransientRetry,
                                now,
                            );
                            continue;
                        }
                    };
                    let outcome = crate::cloud_edge::wasm::send_internal_admit_to_conv(
                        &self.env,
                        &worker_cfg,
                        &uid,
                        &conv_id,
                        &admit_body,
                        "alarm_room_mention",
                    )
                    .await;
                    let _ = settle_room_delivery_after_admit_tx_with_ws(
                        &counted_meta,
                        Some(&ws_transport),
                        &row,
                        outcome,
                        now,
                    );
                }
                remaining_room_deliveries_due = counted_meta
                    .read(|r| Ok(!catalog::list_due_relay_cloud_deliveries(r, clock.now_ms(), 1)?.is_empty()))
                    .unwrap_or(true);
            }

            // Scheduled `release_after_ms` auto-release (RFC-016 §4.2): fire the exact owner
            // release path for each due isolated `bot_automated` conversation. Busy conversations
            // refuse in `ConversationDO` (`NotIdle`) and stay `active` — never interrupted.
            let mut remaining_scheduled_releases_due = plan.scheduled_releases_due;
            let mut scheduled_releases_released = 0usize;
            if plan.scheduled_releases_due && cloud_conv_dispatch_available {
                let due_releases = counted_meta
                    .read(|r| catalog::list_due_scheduled_release_conversations(r, clock.now_ms(), 8))
                    .unwrap_or_default();
                let stub = self.env.durable_object("PIKA_DO").ok().and_then(|ns| ns.get_by_name(&uid).ok());
                if let Some(ref stub) = stub {
                    for due in &due_releases {
                        let outcome = crate::cloud_edge::wasm::release_scheduled_conversation(
                            &self.env,
                            &worker_cfg,
                            stub,
                            &uid,
                            &due.id,
                            "alarm_scheduled_release",
                        )
                        .await;
                        match outcome {
                            crate::cloud_edge::wasm::ScheduledReleaseOutcome::Released => {
                                scheduled_releases_released += 1;
                            }
                            crate::cloud_edge::wasm::ScheduledReleaseOutcome::Transient => {
                                // Per-row short backoff (`Astra P1-6`): never retry every alarm tick.
                                let attempt_now = clock.now_ms();
                                let next_at = attempt_now.saturating_add(
                                    catalog::CLOUD_SCHEDULED_RELEASE_TRANSIENT_BACKOFF_MS,
                                );
                                let _ = counted_meta.tx(|tx| {
                                    catalog::record_scheduled_release_attempt_tx(
                                        tx,
                                        &due.id,
                                        next_at,
                                        attempt_now,
                                    )?;
                                    Ok(())
                                });
                            }
                            crate::cloud_edge::wasm::ScheduledReleaseOutcome::NotIdle
                            | crate::cloud_edge::wasm::ScheduledReleaseOutcome::Blocked => {
                                // Busy / active-op / wake guard (`Astra P1-6` + `P1-7`): record the
                                // per-row backoff so a long-running isolated run never hot-loops.
                                let attempt_now = clock.now_ms();
                                let next_at = attempt_now.saturating_add(
                                    catalog::CLOUD_SCHEDULED_RELEASE_BUSY_BACKOFF_MS,
                                );
                                let _ = counted_meta.tx(|tx| {
                                    catalog::record_scheduled_release_attempt_tx(
                                        tx,
                                        &due.id,
                                        next_at,
                                        attempt_now,
                                    )?;
                                    Ok(())
                                });
                            }
                        }
                    }
                }
                remaining_scheduled_releases_due = counted_meta
                    .read(|r| Ok(!catalog::list_due_scheduled_release_conversations(r, clock.now_ms(), 1)?.is_empty()))
                    .unwrap_or(true);
            }

            // Re-read due flags and earliest future retry/schedule timestamp in ONE consistent
            // snapshot at `post_drain_now_ms` so transient backoff retries (e.g. `#room` delivery
            // or pause-cutoff abort `next_retry_at > now`) are never stranded without a follow-up
            // alarm (`P1-8`).
            let post_drain_now_ms = clock.now_ms();
            let next_retry_alarm_ms = counted_meta
                .read(|r| {
                    if plan.cloud_aborts_due && cloud_conv_dispatch_available {
                        remaining_cloud_aborts_due =
                            !catalog::list_due_cloud_aborts(r, post_drain_now_ms, 1)?.is_empty();
                    }
                    if plan.room_deliveries_due && cloud_conv_dispatch_available {
                        remaining_room_deliveries_due =
                            !catalog::list_due_relay_cloud_deliveries(r, post_drain_now_ms, 1)?
                                .is_empty();
                    }
                    if plan.scheduled_releases_due && cloud_conv_dispatch_available {
                        remaining_scheduled_releases_due =
                            !catalog::list_due_scheduled_release_conversations(r, post_drain_now_ms, 1)?
                                .is_empty();
                    }
                    next_control_plane_retry_alarm_ms(r, post_drain_now_ms)
                })
                .ok()
                .flatten();

            let next_combined = compute_alarm_next_ms(
                &plan,
                next_ws_ms,
                defer_next_alarm_ms,
                next_retry_alarm_ms,
                queue_send_failed,
                lagging_epoch_syncs + unconfirmed_question_answers,
                remaining_cloud_aborts_due,
                remaining_waking_waits_due || remaining_cloud_agent_wakes_due,
                remaining_bot_automations_due
                    || remaining_webhook_outbox_due
                    || remaining_room_deliveries_due
                    || remaining_scheduled_releases_due,
                cloud_conv_dispatch_available,
                post_drain_now_ms,
            );
            if let Some(next_ms) = next_combined {
                self.schedule_alarm_at(next_ms).await?;
            }

            self.finish_do_event(start_ms, "alarm", Some(counters.as_ref()));
            json_response(
                200,
                &serde_json::json!({
                    "enqueuedJobs": plan.jobs.len(),
                    "enqueuedCloudJobs": cloud_jobs_to_send.len(),
                    "nextAlarmMs": next_combined,
                    "alertOver22h": plan.alert_over_22h,
                    "retriedBotEpochSyncs": lagging_epoch_syncs,
                    "cloudAbortsDue": remaining_cloud_aborts_due,
                    "wakingWaitsDue": remaining_waking_waits_due,
                    "cloudAgentWakesDue": remaining_cloud_agent_wakes_due,
                    "botAutomationsDue": remaining_bot_automations_due,
                    "webhookOutboxDue": remaining_webhook_outbox_due,
                    "roomDeliveriesDue": remaining_room_deliveries_due,
                    "scheduledReleasesDue": remaining_scheduled_releases_due,
                    "scheduledReleasesReleased": scheduled_releases_released,
                }),
            )
        }

        async fn websocket_message(
            &self,
            ws: WebSocket,
            message: WebSocketIncomingMessage,
        ) -> Result<()> {
            let start_ms = WasmClock.now_ms();
            let counters = Arc::new(QueryTagCounters::new());
            let counted_meta = CountedMeta::new(&self.meta, Arc::clone(&counters));

            let Ok(Some(att)) = ws.deserialize_attachment::<WsAttachment>() else {
                let _ = ws.close(Some(WS_CLOSE_ATTACHMENT_LOST), Some("no_attachment"));
                self.finish_do_event(start_ms, "ws_client", Some(counters.as_ref()));
                return Ok(());
            };
            let trigger = match att.kind {
                WsKind::Node => "ws_node",
                WsKind::NodeBrowser | WsKind::CloudBrowser => "ws_client",
            };
            let text = match message {
                WebSocketIncomingMessage::String(s) => s,
                WebSocketIncomingMessage::Binary(_) => {
                    let _ = ws.close(Some(WS_CLOSE_BAD_FRAME), Some("binary_unsupported"));
                    self.finish_do_event(start_ms, trigger, Some(counters.as_ref()));
                    return Ok(());
                }
            };
            if text.len() > NODE_MAX_FRAME_BYTES {
                let _ = ws.close(Some(WS_CLOSE_BAD_FRAME), Some("frame_too_large"));
                self.finish_do_event(start_ms, trigger, Some(counters.as_ref()));
                return Ok(());
            }

            let clock = WasmClock;
            let id_gen = WasmIdGen::default();
            let ws_transport = WasmWsTransport { state: &self.state };

            // Resolve pending in-DO `cloud_agent.res` waiters before `on_ws_message`, committing
            // final `(node_id, result.sessionId, result.controllerGeneration)` turn bindings
            // synchronously so a subsequent `cloud_agent.event` never races ahead of binding commit.
            let is_cloud_agent_res = att.kind == WsKind::Node
                && att.hello_done
                && att.has_cloud_agent_v1()
                && text.len() <= pika_backend::ws_hub::CLOUD_AGENT_MAX_FRAME_BYTES
                && text.contains("\"cloud_agent.res\"");
            if is_cloud_agent_res
                && let Ok(val) = serde_json::from_str::<serde_json::Value>(&text)
                && val.get("type").and_then(serde_json::Value::as_str) == Some("cloud_agent.res")
                && let Some(op_id) = val.get("opId").and_then(serde_json::Value::as_str)
                && let Some(ref authed_nid) = att.node_id
            {
                let matching_waiter = {
                    let mut reg = self.pending_cloud_ops.borrow_mut();
                    if reg
                        .get(op_id)
                        .is_some_and(|w| w.node_id == *authed_nid)
                    {
                        reg.remove(op_id)
                    } else {
                        None
                    }
                };
                let explicit_tpl = matching_waiter
                    .as_ref()
                    .and_then(|w| w.turn_binding_template.as_ref());
                let _ = commit_late_or_pending_cloud_agent_res_tx(
                    &counted_meta,
                    authed_nid,
                    op_id,
                    explicit_tpl,
                    &val,
                    clock.now_ms(),
                );
                if let Some(waiter) = matching_waiter {
                    waiter.resolve(val);
                }
            }

            let is_cloud_agent_event = att.kind == WsKind::Node
                && att.hello_done
                && att.has_cloud_agent_v1()
                && text.contains("\"cloud_agent.event\"");
            let is_node_hello = att.kind == WsKind::Node && text.contains("\"hello\"");
            let is_relay_send =
                att.kind == WsKind::Node && att.hello_done && text.contains("\"send\"");

            if !self.vault_providers_migrated.get()
                && let Ok(uid) = self.stored_uid()
            {
                self.ensure_vault_providers_migrated_once(&counted_meta, &clock, &uid);
            }

            let _ = crate::ws_hub::on_ws_message(
                &counted_meta,
                &ws_transport,
                &clock,
                &id_gen,
                &att.conn_id,
                &text,
            );
            let mut unconfirmed_question_answers = 0usize;
            if is_node_hello
                && let Some(node_id) = att.node_id.as_deref()
            {
                unconfirmed_question_answers =
                    push_agent_question_answers(&counted_meta, &ws_transport, node_id)
                        .unwrap_or(0);
            }

            // Arm immediate alarm when `cloud_agent.event` commits a pending wake, when `hello`
            // wakes a `node_online` Wait, when a `#room` `send` enqueues a Bot delivery, or the
            // oldest mailbox message's expiry for a relay send. A held Agent result (15 s window)
            // uses the next control-plane retry alarm instead of now.
            let alarm_at = counted_meta
                .read(|r| -> anyhow::Result<Option<i64>> {
                    let now = clock.now_ms();
                    if should_arm_control_plane_alarm(
                        r,
                        now,
                        is_cloud_agent_event,
                        is_node_hello,
                        is_relay_send,
                    )? {
                        return Ok(Some(now));
                    }
                    let mut next = if is_relay_send {
                        pika_backend::ws_hub::next_relay_mailbox_expiry_ms(r)?
                    } else {
                        None
                    };
                    if is_cloud_agent_event
                        && let Some(at) = next_control_plane_retry_alarm_ms(r, now)?
                    {
                        next = Some(next.map_or(at, |t| t.min(at)));
                    }
                    if unconfirmed_question_answers > 0 {
                        let retry_at = now.saturating_add(CONTROL_PLANE_ALARM_RETRY_MS);
                        next = Some(next.map_or(retry_at, |t| t.min(retry_at)));
                    }
                    Ok(next)
                })
                .ok()
                .flatten();
            if let Some(at) = alarm_at {
                let _ = self.schedule_alarm_at(at).await;
            }

            self.finish_do_event(start_ms, trigger, Some(counters.as_ref()));
            Ok(())
        }

        async fn websocket_close(
            &self,
            ws: WebSocket,
            _code: usize,
            _reason: String,
            _was_clean: bool,
        ) -> Result<()> {
            self.close_ws(&ws);
            Ok(())
        }

        async fn websocket_error(&self, ws: WebSocket, _error: worker::Error) -> Result<()> {
            self.close_ws(&ws);
            Ok(())
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use wasm_do::PikaDO;
