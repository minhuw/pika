//! Node-authenticated Bot sync operations (`/api/node/sync/bots/*`, strictly bound to `Bearer pkn_`).

use pika_core::catalog::{
    BotNeedRow, BotRow, BotRunRow, ack_bot_webhook_delivery, bot_counts_for_id, bot_counts_map,
    bump_bot_sync_rev, get_bot_by_id, get_bot_need, get_bot_need_by_id, get_bot_run,
    get_bot_run_by_id, get_bot_webhook_delivery, list_bot_automations_for_node,
    list_bot_needs_for_node, list_bots_for_node, list_pending_bot_deliveries_for_node,
    touch_bot_automation_run, update_bot, update_bot_need, update_bot_run, upsert_bot_need,
    upsert_bot_run,
};
use pika_core::traits::{Clock, IdGen, Meta, MetaRead};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{
    BotAutomationView, BotError, BotNeedView, BotView, BotWebhookDeliveryView,
    MAX_BOT_BUNDLE_BYTES, MAX_BOT_DOC_BYTES, MAX_BOT_NEED_BODY_BYTES, NodeBotsBundleResponse,
    PatchField, bot_row_to_json, clean_opt_str, delivery_row_to_json, load_node_names_map,
    need_row_to_json, run_row_to_json, truncate_utf8, validate_name, validate_need_kind,
    validate_need_metadata, validate_need_status, validate_permission_mode, validate_run_status,
    validate_safe_branch_opt, validate_safe_id_opt, validate_trigger_kind, validate_unix_ms_opt,
};

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeBotMemoryRequest {
    #[serde(default)]
    pub memory_md: Option<String>,
    #[serde(default)]
    pub soul_md: Option<String>,
    #[serde(default = "default_true")]
    pub save_undo: bool,
    #[serde(default)]
    pub clear_undo: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeCreateRunRequest {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub automation_id: Option<String>,
    pub trigger_kind: String,
    #[serde(default)]
    pub trigger_ref: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub worker_branch: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub finished_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodePatchRunRequest {
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub session_id: PatchField<String>,
    #[serde(default)]
    pub worker_branch: PatchField<String>,
    #[serde(default)]
    pub summary: PatchField<String>,
    #[serde(default)]
    pub error: PatchField<String>,
    #[serde(default)]
    pub finished_at: PatchField<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeCreateNeedRequest {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
    pub kind: String,
    pub title: String,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub metadata: Option<Value>,
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodePatchNeedRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub metadata: Option<Value>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub resolution: PatchField<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AckDeliveryRequest {
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

fn require_bot_hosted_by_node(
    r: &dyn MetaRead,
    bot_id: &str,
    caller_node_id: &str,
) -> anyhow::Result<Result<BotRow, BotError>> {
    let Some(bot) = get_bot_by_id(r, bot_id)? else {
        return Ok(Err(BotError::new(404, "not_found")));
    };
    if bot.host_node_id.as_deref() != Some(caller_node_id) {
        return Ok(Err(BotError::new(403, "forbidden")));
    }
    Ok(Ok(bot))
}

pub fn get_node_bots_bundle<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    caller_node_id: &str,
) -> Result<NodeBotsBundleResponse, BotError> {
    let now_ms = clock.now_ms();
    // Read-only transaction: `list_pending_bot_deliveries_for_node` already filters
    // `expires_at >= now_ms`, and expired delivery retention runs in `ws_maintenance_tick`.
    meta.read(|r| {
        let bot_rows = list_bots_for_node(r, caller_node_id, 500)?;
        let counts = bot_counts_map(r)?;
        let node_names = load_node_names_map(r)?;

        let mut used_bytes = 64usize;
        let mut bots = Vec::with_capacity(bot_rows.len());
        for b in &bot_rows {
            let view = BotView::from_row(
                b,
                counts.get(&b.id).copied().unwrap_or_default(),
                &node_names,
                true,
            );
            let sz = view.approx_bytes();
            if !bots.is_empty() && used_bytes.saturating_add(sz) > MAX_BOT_BUNDLE_BYTES {
                break;
            }
            used_bytes = used_bytes.saturating_add(sz);
            bots.push(view);
        }

        let auto_rows = list_bot_automations_for_node(r, caller_node_id, 1000)?;
        let mut automations = Vec::with_capacity(auto_rows.len());
        for a in &auto_rows {
            let view = BotAutomationView::from(a);
            let sz = view.approx_bytes();
            if !automations.is_empty() && used_bytes.saturating_add(sz) > MAX_BOT_BUNDLE_BYTES {
                break;
            }
            used_bytes = used_bytes.saturating_add(sz);
            automations.push(view);
        }

        let delivery_rows = list_pending_bot_deliveries_for_node(r, caller_node_id, now_ms, 200)?;
        let mut deliveries = Vec::with_capacity(delivery_rows.len());
        for d in &delivery_rows {
            let view = BotWebhookDeliveryView::from(d);
            let sz = view.approx_bytes();
            if !deliveries.is_empty() && used_bytes.saturating_add(sz) > MAX_BOT_BUNDLE_BYTES {
                break;
            }
            used_bytes = used_bytes.saturating_add(sz);
            deliveries.push(view);
        }

        let need_rows = list_bot_needs_for_node(r, caller_node_id, 1000)?;
        let mut needs = Vec::with_capacity(need_rows.len());
        for n in &need_rows {
            let view = BotNeedView::from(n);
            let sz = view.approx_bytes();
            if !needs.is_empty() && used_bytes.saturating_add(sz) > MAX_BOT_BUNDLE_BYTES {
                break;
            }
            used_bytes = used_bytes.saturating_add(sz);
            needs.push(view);
        }

        Ok(NodeBotsBundleResponse {
            bots,
            automations,
            deliveries,
            needs,
        })
    })
    .map_err(BotError::internal)
}

pub fn update_bot_memory_from_node<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    caller_node_id: &str,
    bot_id: &str,
    req: NodeBotMemoryRequest,
) -> Result<Value, BotError> {
    if req.memory_md.is_none() && req.soul_md.is_none() && !req.clear_undo {
        return Err(BotError::new(400, "invalid_memory_update"));
    }
    if let Some(ref mem) = req.memory_md
        && mem.len() > MAX_BOT_DOC_BYTES
    {
        return Err(BotError::new(400, "memory_md_too_large"));
    }
    if let Some(ref soul) = req.soul_md
        && soul.len() > MAX_BOT_DOC_BYTES
    {
        return Err(BotError::new(400, "soul_md_too_large"));
    }
    let now_ms = clock.now_ms();
    meta.tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
        let mut bot = match require_bot_hosted_by_node(tx, bot_id, caller_node_id)? {
            Ok(b) => b,
            Err(e) => return Ok(Err(e)),
        };
        if let Some(soul) = req.soul_md {
            bot.soul_md = soul;
        }
        if let Some(mem) = req.memory_md {
            if req.clear_undo {
                bot.memory_md = mem;
                bot.prev_memory_md = None;
            } else if req.save_undo && mem != bot.memory_md {
                bot.prev_memory_md = Some(std::mem::replace(&mut bot.memory_md, mem));
            } else {
                bot.memory_md = mem;
            }
        } else if req.clear_undo {
            bot.prev_memory_md = None;
        }
        bot.revision = bot.revision.saturating_add(1);
        bot.updated_at = now_ms;
        update_bot(tx, &bot)?;
        bump_bot_sync_rev(tx)?;
        let counts = bot_counts_for_id(tx, bot_id)?;
        let node_names = load_node_names_map(tx)?;
        Ok(Ok(json!({
            "bot": bot_row_to_json(&bot, counts, &node_names),
        })))
    })
    .map_err(BotError::internal)?
}

pub fn create_bot_run_from_node<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caller_node_id: &str,
    bot_id: &str,
    req: NodeCreateRunRequest,
) -> Result<Value, BotError> {
    let trigger_kind = validate_trigger_kind(&req.trigger_kind)?.to_owned();
    let status = match req.status.as_deref() {
        Some(s) => validate_run_status(s)?,
        None => "queued",
    }
    .to_owned();
    let explicit_perm = match req.permission_mode.as_deref() {
        Some(p) => Some(validate_permission_mode(p)?.to_owned()),
        None => None,
    };
    let explicit_id = validate_safe_id_opt(req.id, "invalid_run_id")?;
    let automation_id = validate_safe_id_opt(req.automation_id, "invalid_automation_id")?;
    let trigger_ref = clean_opt_str(req.trigger_ref, 256, "invalid_trigger_ref")?;
    let session_id = validate_safe_id_opt(req.session_id, "invalid_session_id")?;
    let worker_branch = validate_safe_branch_opt(req.worker_branch)?;
    let summary = req.summary.map(|s| truncate_utf8(&s, 16 * 1024));
    let error = req.error.map(|s| truncate_utf8(&s, 16 * 1024));
    let started_at_opt = validate_unix_ms_opt(req.started_at, "invalid_started_at")?;
    let finished_at = validate_unix_ms_opt(req.finished_at, "invalid_finished_at")?;

    let now_ms = clock.now_ms();
    let run_id = explicit_id.unwrap_or_else(|| format!("brun_{}", id_gen.next_ulid(now_ms)));

    meta.tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
        let bot = match require_bot_hosted_by_node(tx, bot_id, caller_node_id)? {
            Ok(b) => b,
            Err(e) => return Ok(Err(e)),
        };
        if let Some(existing) = get_bot_run_by_id(tx, &run_id)?
            && existing.bot_id != bot_id
        {
            return Ok(Err(BotError::new(403, "forbidden")));
        }
        let started_at = started_at_opt.unwrap_or(now_ms);
        let row = BotRunRow {
            id: run_id.clone(),
            bot_id: bot_id.to_owned(),
            automation_id: automation_id.clone(),
            host_node_id: Some(caller_node_id.to_owned()),
            trigger_kind,
            trigger_ref,
            permission_mode: explicit_perm.unwrap_or(bot.permission_mode),
            status: status.clone(),
            session_id,
            worker_branch,
            summary,
            error,
            started_at,
            finished_at,
        };
        upsert_bot_run(tx, &row)?;
        if let Some(ref aid) = automation_id {
            touch_bot_automation_run(tx, bot_id, aid, started_at, &status, now_ms)?;
        }
        Ok(Ok(json!({ "run": run_row_to_json(&row) })))
    })
    .map_err(BotError::internal)?
}

pub fn patch_bot_run_from_node<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    caller_node_id: &str,
    bot_id: &str,
    run_id: &str,
    req: NodePatchRunRequest,
) -> Result<Value, BotError> {
    let next_status = match req.status.as_deref() {
        Some(s) => Some(validate_run_status(s)?.to_owned()),
        None => None,
    };
    let next_session_id = match req.session_id {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => Some(validate_safe_id_opt(Some(v), "invalid_session_id")?),
    };
    let next_worker_branch = match req.worker_branch {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => Some(validate_safe_branch_opt(Some(v))?),
    };
    let next_summary = match req.summary {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => Some(Some(truncate_utf8(&v, 16 * 1024))),
    };
    let next_error = match req.error {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => Some(Some(truncate_utf8(&v, 16 * 1024))),
    };
    let next_finished_at = match req.finished_at {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => Some(validate_unix_ms_opt(Some(v), "invalid_finished_at")?),
    };

    let now_ms = clock.now_ms();
    meta.tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
        if let Err(e) = require_bot_hosted_by_node(tx, bot_id, caller_node_id)? {
            return Ok(Err(e));
        }
        let Some(mut row) = get_bot_run(tx, bot_id, run_id)? else {
            return Ok(Err(BotError::new(404, "not_found")));
        };
        if let Some(ref st) = next_status {
            row.status = st.clone();
            if matches!(st.as_str(), "succeeded" | "failed" | "stopped")
                && row.finished_at.is_none()
                && next_finished_at.is_none()
            {
                row.finished_at = Some(now_ms);
            }
        }
        if let Some(sid) = next_session_id {
            row.session_id = sid;
        }
        if let Some(wb) = next_worker_branch {
            row.worker_branch = wb;
        }
        if let Some(sum) = next_summary {
            row.summary = sum;
        }
        if let Some(err) = next_error {
            row.error = err;
        }
        if let Some(fin) = next_finished_at {
            row.finished_at = fin;
        }
        update_bot_run(tx, &row)?;
        if let Some(ref aid) = row.automation_id {
            let run_ts = row.finished_at.unwrap_or(row.started_at);
            touch_bot_automation_run(tx, bot_id, aid, run_ts, &row.status, now_ms)?;
        }
        Ok(Ok(json!({ "run": run_row_to_json(&row) })))
    })
    .map_err(BotError::internal)?
}

pub fn create_bot_need_from_node<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caller_node_id: &str,
    bot_id: &str,
    req: NodeCreateNeedRequest,
) -> Result<Value, BotError> {
    let kind = validate_need_kind(&req.kind)?.to_owned();
    let title = validate_name(&req.title, 256, "invalid_need_title")?;
    let body = req.body.unwrap_or_default();
    if body.len() > MAX_BOT_NEED_BODY_BYTES {
        return Err(BotError::new(400, "need_body_too_large"));
    }
    let metadata_json = match req.metadata.as_ref() {
        Some(v) => validate_need_metadata(v)?,
        None => "{}".to_owned(),
    };
    let status = match req.status.as_deref() {
        Some(s) => validate_need_status(s)?,
        None => "open",
    }
    .to_owned();
    let explicit_id = validate_safe_id_opt(req.id, "invalid_need_id")?;
    let run_id = validate_safe_id_opt(req.run_id, "invalid_run_id")?;

    let now_ms = clock.now_ms();
    let need_id = explicit_id.unwrap_or_else(|| format!("bneed_{}", id_gen.next_ulid(now_ms)));

    meta.tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
        if let Err(e) = require_bot_hosted_by_node(tx, bot_id, caller_node_id)? {
            return Ok(Err(e));
        }
        if let Some(existing) = get_bot_need_by_id(tx, &need_id)?
            && existing.bot_id != bot_id
        {
            return Ok(Err(BotError::new(403, "forbidden")));
        }
        let resolved_at = if status == "open" { None } else { Some(now_ms) };
        let row = BotNeedRow {
            id: need_id.clone(),
            bot_id: bot_id.to_owned(),
            run_id,
            host_node_id: Some(caller_node_id.to_owned()),
            kind,
            title,
            body,
            metadata_json,
            status,
            resolution: None,
            created_at: now_ms,
            resolved_at,
        };
        upsert_bot_need(tx, &row)?;
        Ok(Ok(json!({ "need": need_row_to_json(&row) })))
    })
    .map_err(BotError::internal)?
}

pub fn patch_bot_need_from_node<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    caller_node_id: &str,
    bot_id: &str,
    need_id: &str,
    req: NodePatchNeedRequest,
) -> Result<Value, BotError> {
    let next_title = match req.title {
        Some(t) => Some(validate_name(&t, 256, "invalid_need_title")?),
        None => None,
    };
    if let Some(ref b) = req.body
        && b.len() > MAX_BOT_NEED_BODY_BYTES
    {
        return Err(BotError::new(400, "need_body_too_large"));
    }
    let next_meta = match req.metadata.as_ref() {
        Some(v) => Some(validate_need_metadata(v)?),
        None => None,
    };
    let next_status = match req.status.as_deref() {
        Some(s) => Some(validate_need_status(s)?.to_owned()),
        None => None,
    };
    let next_resolution = match req.resolution {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => {
            Some(Some(truncate_utf8(v.trim(), 16 * 1024)).filter(|s| !s.is_empty()))
        }
    };

    let now_ms = clock.now_ms();
    meta.tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
        if let Err(e) = require_bot_hosted_by_node(tx, bot_id, caller_node_id)? {
            return Ok(Err(e));
        }
        let Some(mut row) = get_bot_need(tx, bot_id, need_id)? else {
            return Ok(Err(BotError::new(404, "not_found")));
        };
        if let Some(t) = next_title {
            row.title = t;
        }
        if let Some(b) = req.body {
            row.body = b;
        }
        if let Some(m) = next_meta {
            row.metadata_json = m;
        }
        if let Some(st) = next_status {
            if st == "open" {
                row.resolved_at = None;
            } else if row.resolved_at.is_none() {
                row.resolved_at = Some(now_ms);
            }
            row.status = st;
        }
        if let Some(res) = next_resolution {
            row.resolution = res;
        }
        update_bot_need(tx, &row)?;
        Ok(Ok(json!({ "need": need_row_to_json(&row) })))
    })
    .map_err(BotError::internal)?
}

pub fn ack_bot_delivery_from_node<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    caller_node_id: &str,
    delivery_id: &str,
    req: AckDeliveryRequest,
) -> Result<Value, BotError> {
    let is_failed = match req.status.as_deref().map(str::trim) {
        None | Some("" | "acked") => false,
        Some("failed") => true,
        Some(_) => {
            return Err(BotError::with_msg(
                400,
                "invalid_status",
                "status must be acked or failed",
            ));
        }
    };
    let error = req
        .error
        .map(|s| truncate_utf8(s.trim(), 16 * 1024))
        .filter(|s| !s.is_empty())
        .or_else(|| is_failed.then(|| "failed".to_owned()));
    // Persist canonical `acked` status (matching `BOT_WEBHOOK_DELIVERY_STATUSES` in `@pika/protocol`),
    // preserving any node-reported failure detail in `error`.
    let status = "acked";
    let now_ms = clock.now_ms();

    meta.tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
        let Some(mut row) = get_bot_webhook_delivery(tx, delivery_id)? else {
            return Ok(Err(BotError::new(404, "not_found")));
        };
        if row.target_node_id.as_deref() != Some(caller_node_id) {
            return Ok(Err(BotError::new(403, "forbidden")));
        }
        ack_bot_webhook_delivery(tx, delivery_id, status, error.as_deref(), now_ms)?;
        row.status = status.to_owned();
        row.error = error;
        row.acked_at = Some(now_ms);
        Ok(Ok(json!({
            "ok": true,
            "delivery": delivery_row_to_json(&row),
        })))
    })
    .map_err(BotError::internal)?
}
