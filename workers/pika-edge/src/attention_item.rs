//! Phone approval detail and approve reply (`section C` steps 6 and 8, and `section D` of the
//! iOS design). The decisions live in plain functions so host tests reach them.

use pika_backend::ApiError;
use pika_backend::handlers::attention_routes::{
    AttentionItemDetailResponse, AttentionItemView, PhoneApproveView,
};
use pika_backend::phone::{ApprovalCall, phone_refusal};
use serde_json::{Value, json};

/// Checks that a call read from a conversation belongs to the item's conversation and Bot.
pub fn check_call_binding(
    conversation_id: &str,
    bot_id: Option<&str>,
    call: &ApprovalCall,
) -> Result<(), ApiError> {
    if call.conversation_id != conversation_id {
        return Err(ApiError::new(502, "approval_binding_mismatch"));
    }
    if let (Some(item_bot), Some(call_bot)) = (bot_id, call.bot_id.as_deref())
        && item_bot != call_bot
    {
        return Err(ApiError::new(502, "approval_binding_mismatch"));
    }
    Ok(())
}

/// Adds the approval `call` and the phone check to one item (`section D`). A call that cannot be
/// read gives `call: null` and `approval_check_unavailable`, so `Deny` stays possible; a call
/// bound to another conversation or Bot is `502 approval_binding_mismatch`.
pub fn combine_item_and_call(
    item: AttentionItemView,
    call: Option<Value>,
) -> Result<AttentionItemDetailResponse, ApiError> {
    let unavailable = || AttentionItemDetailResponse {
        item: item.clone(),
        call: None,
        phone_approve: PhoneApproveView {
            allowed: false,
            code: Some("approval_check_unavailable".to_owned()),
        },
    };
    let Some(raw_call) = call else {
        return Ok(unavailable());
    };
    if item.kind != "host_approval" {
        return Ok(unavailable());
    }
    let Some(conv_id) = item.conv_id.as_deref() else {
        return Ok(unavailable());
    };
    let Ok(parsed) = serde_json::from_value::<ApprovalCall>(raw_call) else {
        return Ok(unavailable());
    };
    check_call_binding(conv_id, item.bot_id.as_deref(), &parsed)?;
    let refusal = phone_refusal(&parsed);
    let call_value = serde_json::to_value(&parsed)
        .map_err(|_| ApiError::new(500, "internal_error"))?;
    Ok(AttentionItemDetailResponse {
        item,
        call: Some(call_value),
        phone_approve: PhoneApproveView {
            allowed: refusal.is_none(),
            code: refusal.map(str::to_owned),
        },
    })
}

/// What the Edge answers a phone's `approval_approve` (`section C` step 8).
#[derive(Clone, Debug, PartialEq)]
pub enum PhoneApproveReply {
    /// Pass the command's own response through unchanged (4xx, or the original 5xx error).
    Raw { status: u16, body: Vec<u8> },
    /// The short JSON reply: `200` final, `202` executing, or only the command's state.
    Json { status: u16, body: Value },
    /// The original timeout or transport error.
    Error(ApiError),
}

fn short_approve_reply(approval_id: &str, state: &str, outcome: Option<&str>) -> Value {
    json!({
        "ok": true,
        "approvalId": approval_id,
        "state": state,
        "outcome": outcome,
    })
}

fn command_fields(body: &[u8]) -> Option<(String, String)> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let state = value.get("state")?.as_str()?.to_owned();
    let approval_id = value.get("approvalId")?.as_str()?.to_owned();
    Some((approval_id, state))
}

/// Decides the reply to a phone's approve from the `ConversationDO /commands` result and the call
/// read again (`section C` step 8). The result of a tool never passes through.
pub fn phone_approve_reply(
    command: Result<(u16, Vec<u8>), ApiError>,
    second_read: Option<ApprovalCall>,
) -> PhoneApproveReply {
    if let Ok((status, ref body)) = command
        && (400..500).contains(&status)
    {
        return PhoneApproveReply::Raw {
            status,
            body: body.clone(),
        };
    }
    if let Some(call) = second_read {
        match call.state.as_str() {
            "executing" => {
                return PhoneApproveReply::Json {
                    status: 202,
                    body: short_approve_reply(&call.approval_id, "executing", None),
                };
            }
            "completed" | "denied" | "expired" | "cancelled" | "unknown" => {
                return PhoneApproveReply::Json {
                    status: 200,
                    body: short_approve_reply(
                        &call.approval_id,
                        &call.state,
                        call.outcome.as_deref(),
                    ),
                };
            }
            _ => {}
        }
    }
    // `open`, or the second read failed: the original error. If the command had answered `200`:
    // only its `state`.
    match command {
        Ok((200, body)) => match command_fields(&body) {
            Some((approval_id, state)) => PhoneApproveReply::Json {
                status: 200,
                body: short_approve_reply(&approval_id, &state, None),
            },
            None => PhoneApproveReply::Error(
                ApiError::new(502, "cloud_conv_upstream_error")
                    .with_message("invalid approval_approve response"),
            ),
        },
        Ok((status, body)) => PhoneApproveReply::Raw { status, body },
        Err(api) => PhoneApproveReply::Error(api),
    }
}

#[cfg(target_arch = "wasm32")]
pub(crate) mod wasm {
    use std::time::Duration;

    use pika_backend::ApiError;
    use pika_backend::auth::WorkerConfig;
    use pika_backend::handlers::attention_routes::AttentionItemDetailResponse;
    use serde_json::{Value, json};
    use worker::{Env, Response, Result};

    use crate::platform::read_response_bounded;
    use super::combine_item_and_call;

    const ATTENTION_ITEM_RESPONSE_MAX_BYTES: usize = 512 * 1024;

    /// Adds the approval call and phone check to `PikaDO`'s `GET /api/v1/attention/:id` reply.
    /// The forward to `PikaDO` already did authentication and policy, so errors pass through.
    pub(crate) async fn handle_edge_owner_attention_item_response(
        mut response: Response,
        env: &Env,
        cfg: &WorkerConfig,
        uid: &str,
        req_id: &str,
    ) -> Result<Response> {
        if response.status_code() != 200 {
            return Ok(response);
        }
        let bytes = match read_response_bounded(&mut response, ATTENTION_ITEM_RESPONSE_MAX_BYTES)
            .await
        {
            Ok(b) => b,
            Err(_) => return crate::cloud_edge::wasm::api_err_resp(ApiError::new(502, "bad_gateway"), req_id),
        };
        let detail: AttentionItemDetailResponse = match serde_json::from_slice(&bytes) {
            Ok(d) => d,
            Err(_) => return crate::cloud_edge::wasm::api_err_resp(ApiError::new(502, "bad_gateway"), req_id),
        };
        let mut call = None;
        if detail.item.kind == "host_approval"
            && let Some(conv_id) = detail.item.conv_id.clone()
        {
            let body = json!({ "approvalId": detail.item.item_id });
            if let Ok((status, call_bytes)) = crate::cloud_edge::wasm::call_pika_conv_json(
                env,
                cfg,
                uid,
                &conv_id,
                "POST",
                "/__internal/approval-call",
                "",
                req_id,
                Some(&body),
                Some(Duration::from_secs(10)),
                512 * 1024,
            )
            .await
                && status == 200
                && let Ok(value) = serde_json::from_slice::<Value>(&call_bytes)
            {
                call = Some(value);
            }
        }
        match combine_item_and_call(detail.item, call) {
            Ok(combined) => crate::cloud_edge::wasm::json_resp(200, req_id, Vec::new(), &combined),
            Err(api) => crate::cloud_edge::wasm::api_err_resp(api, req_id),
        }
    }
}
