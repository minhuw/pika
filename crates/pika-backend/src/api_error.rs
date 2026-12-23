//! Canonical HTTP API error envelope (`ApiError`) and host-testable Durable Object RPC error
//! (`DoRpcError`) shared across `pika-backend`, `pika-server`, and `workers/pika-edge`
//! (`RFC-009` §6.2).

use pika_core::{CoreError, ObjectsError, StoreError};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::auth::AuthError;
use crate::bots::BotError;
use crate::handlers::HttpResponse;
use crate::memory::MemoryError;
use crate::platform::BodyDecodeError;
use crate::read::ReadError;
use crate::routing::RouteError;
use crate::vault::VaultError;
use crate::ws_hub::HubHttpError;

/// Allowlisted HTTP response headers preserved verbatim across DO→Worker error RPCs.
pub const ALLOWLISTED_DO_ERROR_HEADERS: &[&str] = &["retry-after", "cache-control", "allow"];

/// Canonical JSON HTTP error payload (`RFC-009` §6.2 #3):
/// `{ "error": "<code>", "message"?: "<human>", "details"?: { ... } }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApiError {
    #[serde(skip)]
    pub status: u16,
    #[serde(rename = "error")]
    pub code: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Box<Value>>,
    #[serde(skip)]
    pub headers: Vec<(String, String)>,
}

impl ApiError {
    pub fn new(status: u16, code: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: String::new(),
            details: None,
            headers: Vec::new(),
        }
    }

    pub fn with_message(mut self, message: impl Into<String>) -> Self {
        self.message = message.into();
        self
    }

    pub fn with_opt_message(mut self, message: Option<String>) -> Self {
        if let Some(m) = message {
            self.message = m;
        }
        self
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(Box::new(details));
        self
    }

    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        let name = name.into();
        self.headers.retain(|(k, _)| !k.eq_ignore_ascii_case(&name));
        self.headers.push((name, value.into()));
        self
    }

    pub fn with_no_store(self) -> Self {
        self.with_header("cache-control", "no-store")
    }

    pub fn with_retry_after(self, secs: u64) -> Self {
        self.with_header("retry-after", secs.to_string())
    }

    pub fn with_allow(self, allow: &str) -> Self {
        self.with_header("allow", allow)
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(400, "bad_request").with_message(message)
    }

    pub fn not_found() -> Self {
        Self::new(404, "not_found")
    }

    pub fn method_not_allowed(allow: &str) -> Self {
        Self::new(405, "method_not_allowed").with_allow(allow)
    }

    pub fn payload_too_large() -> Self {
        Self::new(413, "payload_too_large")
    }

    pub fn unsupported_media_type() -> Self {
        Self::new(415, "unsupported_media_type")
    }

    pub fn mem_pool_busy(message: Option<&str>) -> Self {
        let mut err = Self::new(503, "mem_pool_busy")
            .with_details(json!({ "retryable": true, "reason": "mem_pool_busy" }))
            .with_retry_after(1)
            .with_no_store();
        if let Some(m) = message {
            err.message = m.to_owned();
        }
        err
    }

    pub fn search_busy(message: Option<&str>) -> Self {
        let mut err = Self::new(503, "search_busy")
            .with_details(json!({ "retryable": true }))
            .with_retry_after(1);
        if let Some(m) = message {
            err.message = m.to_owned();
        }
        err
    }

    pub fn message_or_code(&self) -> String {
        if self.message.is_empty() {
            self.code.clone()
        } else {
            self.message.clone()
        }
    }

    /// Maps a [`CoreError`] to a canonical internal DO-RPC [`ApiError`] (`durable_object.rs`
    /// `core_rpc`), preserving typed `BusySearch` (`search_busy`) and `CatalogRevConflict`
    /// (`catalog_rev_conflict`) across the DO→Worker boundary (`RFC-009` §6.2 #2).
    pub fn from_core_for_do_rpc(err: &CoreError) -> Self {
        match err {
            CoreError::BusySearch(msg) => Self::search_busy(Some(msg)),
            CoreError::CatalogRevConflict(msg) => Self::new(503, "catalog_rev_conflict")
                .with_message(msg.clone())
                .with_details(json!({ "retryable": true }))
                .with_retry_after(1),
            CoreError::MemPoolBusy(msg) => Self::mem_pool_busy(Some(msg)),
            CoreError::ScopeLimitExceeded(msg) => {
                Self::new(503, "scope_limit_exceeded").with_message(msg.clone())
            }
            CoreError::StorageInconsistency(msg) => Self::new(503, "storage_inconsistency")
                .with_message(msg.clone())
                .with_details(json!({ "retryable": false, "scope": "storage" })),
            CoreError::ServiceUnavailable(msg) => {
                Self::new(503, "service_unavailable").with_message(msg.clone())
            }
            CoreError::NotFound(msg) => Self::new(404, "not_found").with_message(msg.clone()),
            CoreError::Forbidden(msg) => Self::new(403, "forbidden").with_message(msg.clone()),
            CoreError::Conflict(msg) => Self::new(409, "conflict").with_message(msg.clone()),
            CoreError::StaleArchiveEpoch(msg) => {
                Self::new(409, "stale_archive_epoch").with_message(msg.clone())
            }
            CoreError::ConversationSealed(msg) => {
                Self::new(409, "conversation_sealed").with_message(msg.clone())
            }
            CoreError::ConversationSealPending(msg) => {
                Self::new(409, "conversation_seal_pending").with_message(msg.clone())
            }
            CoreError::CloudSessionActive { conversation_id } => {
                Self::new(409, "cloud_session_active")
                    .with_message(format!("cloud session active: {conversation_id}"))
                    .with_details(json!({ "conversationId": conversation_id }))
            }
            CoreError::PayloadTooLarge(msg) => {
                Self::new(413, "payload_too_large").with_message(msg.clone())
            }
            CoreError::BadRequest(msg) => Self::new(400, "bad_request").with_message(msg.clone()),
            CoreError::Internal(e) => {
                Self::new(500, "internal_error").with_message(format!("{e:#}"))
            }
        }
    }

    pub fn into_http_response(self) -> HttpResponse {
        let mut resp = HttpResponse::json(self.status, &self);
        let mut has_cache_control = false;
        for (k, v) in self.headers {
            if k.eq_ignore_ascii_case("cache-control") {
                has_cache_control = true;
                resp.headers
                    .retain(|(ek, _)| !ek.eq_ignore_ascii_case("cache-control"));
            }
            resp = resp.with_header(&k, v);
        }
        if !has_cache_control {
            resp = resp.with_no_store();
        }
        resp
    }
}

impl From<AuthError> for ApiError {
    fn from(e: AuthError) -> Self {
        let mut api = Self::new(e.status, e.error).with_opt_message(e.message);
        if let Some(ra) = e.retry_after_secs {
            api = api
                .with_details(json!({ "retryAfter": ra }))
                .with_retry_after(ra);
        }
        api
    }
}

impl From<ReadError> for ApiError {
    fn from(e: ReadError) -> Self {
        if e.error == "mem_pool_busy" {
            return Self::mem_pool_busy(e.message.as_deref());
        }
        if e.busy_search || e.error == "search_busy" {
            return Self::search_busy(e.message.as_deref());
        }
        let mut api = Self::new(e.status, e.error).with_opt_message(e.message);
        if let Some(details) = e.details {
            api.details = Some(details);
        } else if e.error == "storage_inconsistency" {
            api = api.with_details(json!({ "retryable": false, "scope": "storage" }));
        }
        if let Some(ra) = e.retry_after_secs {
            api = api.with_retry_after(ra);
        }
        api
    }
}

impl From<MemoryError> for ApiError {
    fn from(e: MemoryError) -> Self {
        e.error
    }
}

impl From<BotError> for ApiError {
    fn from(e: BotError) -> Self {
        Self::new(e.status, e.code)
            .with_opt_message(e.message)
            .with_no_store()
    }
}

impl From<VaultError> for ApiError {
    fn from(e: VaultError) -> Self {
        Self::new(e.status, e.code)
            .with_message(e.message)
            .with_no_store()
    }
}

impl From<HubHttpError> for ApiError {
    fn from(e: HubHttpError) -> Self {
        Self::new(e.status, e.error)
    }
}

impl From<BodyDecodeError> for ApiError {
    fn from(e: BodyDecodeError) -> Self {
        match e {
            BodyDecodeError::TooLarge { .. } => Self::new(413, "payload_too_large"),
            BodyDecodeError::InvalidGzip(msg) => {
                Self::new(400, "invalid_gzip").with_message(msg)
            }
        }
    }
}

impl From<RouteError> for ApiError {
    fn from(e: RouteError) -> Self {
        match e {
            RouteError::InvalidUid => Self::new(400, "invalid_uid"),
            RouteError::NotFound => Self::new(404, "not_found"),
        }
    }
}

impl From<ObjectsError> for ApiError {
    fn from(e: ObjectsError) -> Self {
        match e {
            ObjectsError::NotFound(msg) => Self::new(404, "not_found").with_message(msg),
            ObjectsError::Conflict(msg) => Self::new(409, "conflict").with_message(msg),
            ObjectsError::InvalidInput(msg) => Self::new(400, "bad_request").with_message(msg),
            ObjectsError::Transient(err) => {
                Self::new(503, "service_unavailable").with_message(format!("{err:#}"))
            }
        }
    }
}

impl From<StoreError> for ApiError {
    fn from(e: StoreError) -> Self {
        Self::from_core_for_do_rpc(&CoreError::from(e))
    }
}

/// Typed, host-testable error returned by Worker → Durable Object internal RPCs (`RFC-009` §6.2 #2).
///
/// Distinguishes canonical DO [`ApiError`] responses (preserving status, error code, message,
/// structured `details`, and allowlisted headers) from transport / decoding failures (`502` etc.)
/// so `EdgeWorker` never double-encodes DO JSON errors or turns `502` transport failures into
/// `"unauthorized"`.
#[derive(Debug, Clone, PartialEq)]
pub enum DoRpcError {
    Api(ApiError),
    Transport { status: u16, message: String },
}

impl DoRpcError {
    /// Decodes a non-2xx DO HTTP response into [`DoRpcError`], hydrating `status` and allowlisted
    /// headers (`retry-after`, `cache-control`, `allow`) from the real HTTP response.
    pub fn from_http_response(
        status: u16,
        headers: &[(String, String)],
        body: &[u8],
    ) -> Self {
        let allowlisted: Vec<(String, String)> = headers
            .iter()
            .filter(|(k, _)| {
                ALLOWLISTED_DO_ERROR_HEADERS
                    .iter()
                    .any(|allowed| k.eq_ignore_ascii_case(allowed))
            })
            .map(|(k, v)| (k.to_ascii_lowercase(), v.clone()))
            .collect();

        if let Ok(mut api) = serde_json::from_slice::<ApiError>(body)
            && !api.code.is_empty()
        {
            api.status = status;
            api.headers = allowlisted;
            return Self::Api(api);
        }

        Self::Transport {
            status,
            message: String::from_utf8_lossy(body).into_owned(),
        }
    }

    pub fn transport(status: u16, message: impl Into<String>) -> Self {
        Self::Transport {
            status,
            message: message.into(),
        }
    }

    pub fn status(&self) -> u16 {
        match self {
            Self::Api(api) => api.status,
            Self::Transport { status, .. } => *status,
        }
    }

    pub fn code(&self) -> Option<&str> {
        match self {
            Self::Api(api) => Some(api.code.as_str()),
            Self::Transport { .. } => None,
        }
    }

    pub fn is_pin_stale(&self) -> bool {
        matches!(self, Self::Api(api) if api.status == 409 && api.code == "pin_stale")
    }

    /// Returns `true` when `PikaDO` responded with HTTP `404` for an internal RPC route.
    /// Since all Stage 2+ Cloud DO RPCs return HTTP `200` with typed outcome envelopes,
    /// HTTP `404` unambiguously identifies an `N-1` `PikaDO` lacking that RPC (`RFC-010` §4.1.4).
    pub fn is_missing_rpc_route(&self) -> bool {
        self.status() == 404
    }

    pub fn to_api_error(&self) -> ApiError {
        match self {
            Self::Api(api) => api.clone(),
            Self::Transport { status, message } => {
                let code = match *status {
                    502 => "bad_gateway",
                    503 => "service_unavailable",
                    504 => "gateway_timeout",
                    400 => "bad_request",
                    404 => "not_found",
                    413 => "payload_too_large",
                    _ => "internal_error",
                };
                ApiError::new(*status, code).with_message(message.clone())
            }
        }
    }

    /// Converts a DO RPC error back into a typed [`CoreError`] for core pipelines
    /// (`EdgeSearchCatalog`, `EdgeReadPinMeta`, `QueueWorker`).
    pub fn into_core_error(self) -> CoreError {
        match self {
            Self::Api(api) => {
                let msg = api.message_or_code();
                match (api.status, api.code.as_str()) {
                    (_, "search_busy") => CoreError::BusySearch(msg),
                    (_, "catalog_rev_conflict") => CoreError::CatalogRevConflict(msg),
                    (_, "mem_pool_busy") => CoreError::MemPoolBusy(msg),
                    (_, "scope_limit_exceeded") => CoreError::ScopeLimitExceeded(msg),
                    (_, "storage_inconsistency") => CoreError::StorageInconsistency(msg),
                    (_, "stale_archive_epoch") => CoreError::StaleArchiveEpoch(msg),
                    (_, "conversation_sealed") => CoreError::ConversationSealed(msg),
                    (_, "conversation_seal_pending") => CoreError::ConversationSealPending(msg),
                    (_, "cloud_session_active") => {
                        let cid = api
                            .details
                            .as_deref()
                            .and_then(|d| d.get("conversationId"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        CoreError::CloudSessionActive {
                            conversation_id: cid,
                        }
                    }
                    (400, _) => CoreError::BadRequest(msg),
                    (403, _) => CoreError::Forbidden(msg),
                    (404, _) => CoreError::NotFound(msg),
                    (409, _) => CoreError::Conflict(msg),
                    (413, _) => CoreError::PayloadTooLarge(msg),
                    (503, _) => CoreError::ServiceUnavailable(msg),
                    (status, _) => CoreError::Internal(anyhow::anyhow!("do rpc {status}: {msg}")),
                }
            }
            Self::Transport { status, message } => match status {
                502..=504 => {
                    CoreError::ServiceUnavailable(format!("do rpc transport {status}: {message}"))
                }
                _ => CoreError::Internal(anyhow::anyhow!("do rpc transport {status}: {message}")),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_error_omits_empty_message_and_none_details() {
        let bare = ApiError::new(404, "not_found");
        let v: Value = serde_json::to_value(&bare).unwrap();
        assert_eq!(v, json!({ "error": "not_found" }));

        let rich = ApiError::new(409, "gap")
            .with_details(json!({ "key": "session:s1", "length": 42 }));
        let v: Value = serde_json::to_value(&rich).unwrap();
        assert_eq!(
            v,
            json!({ "error": "gap", "details": { "key": "session:s1", "length": 42 } })
        );
    }

    #[test]
    fn do_rpc_error_hydrates_status_headers_and_preserves_502_transport() {
        let body = serde_json::to_vec(&ApiError::search_busy(Some("hot busy"))).unwrap();
        let err = DoRpcError::from_http_response(
            503,
            &[
                ("Retry-After".into(), "1".into()),
                ("Cache-Control".into(), "no-store".into()),
                ("X-Ignored".into(), "foo".into()),
            ],
            &body,
        );
        match &err {
            DoRpcError::Api(api) => {
                assert_eq!(api.status, 503);
                assert_eq!(api.code, "search_busy");
                assert_eq!(api.headers.len(), 2);
                assert_eq!(api.headers[0], ("retry-after".into(), "1".into()));
                assert_eq!(api.headers[1], ("cache-control".into(), "no-store".into()));
            }
            other => panic!("expected Api, got {other:?}"),
        }
        assert!(matches!(err.into_core_error(), CoreError::BusySearch(_)));

        // CatalogRevConflict round-trip
        let rev_api = ApiError::from_core_for_do_rpc(&CoreError::CatalogRevConflict(
            "catalog_rev changed".into(),
        ));
        assert_eq!(rev_api.status, 503);
        assert_eq!(rev_api.code, "catalog_rev_conflict");
        let rev_body = serde_json::to_vec(&rev_api).unwrap();
        let decoded = DoRpcError::from_http_response(
            503,
            &[("retry-after".into(), "1".into())],
            &rev_body,
        );
        assert!(matches!(
            decoded.into_core_error(),
            CoreError::CatalogRevConflict(_)
        ));

        // 502 transport failure never becomes "unauthorized"
        let transport = DoRpcError::from_http_response(502, &[], b"upstream reset");
        let api = transport.to_api_error();
        assert_eq!(api.status, 502);
        assert_eq!(api.code, "bad_gateway");
        assert_ne!(api.code, "unauthorized");
    }
}
