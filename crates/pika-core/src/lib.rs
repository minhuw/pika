pub mod arena;
pub mod catalog;
pub mod fold;
pub mod gc;
pub mod ingest;
pub mod mem_cap;
pub mod memory_search;
pub mod model_catalog;
pub mod object_writer;
pub mod pdx;
pub mod pjl;
pub mod pjl_cursor;
pub mod pricing;
pub mod read_pin;
pub mod redact;
pub mod reprice;
pub mod requests;
#[cfg(any(test, feature = "rusqlite"))]
pub mod rusqlite_meta;
pub mod seal;
pub mod search_index;
pub mod search_seam;
pub mod telemetry;
pub mod tokenizer;
pub mod traits;
pub mod util;
pub mod ws_state;

use std::fmt;

use anyhow::bail;
use serde::{Deserialize, Serialize};

pub use catalog::{CLOUD_NODE_ID, MAX_CLOUD_ARCHIVAL_NOTES, MAX_CLOUD_CONVERSATIONS};
pub use edge_store::{StoreError, StoreResult};
pub use traits::{ObjResult, ObjectsError};

pub const DEFAULT_MAX_BATCH_LINES: usize = 4_096;
pub const MAX_INGEST_BATCH_STREAMS: usize = 256;
pub const MAX_STAGED_LINES_PER_BATCH: usize = 1;
pub const MAX_COMMIT_BATCH_RPC_BYTES: usize = 3 * 1024 * 1024;
pub const MAX_BATCH_COVERING_SEGMENTS: usize = 256;
pub const DEFAULT_CLIENT_MAX_BATCH_BYTES: usize = 8 << 20;
pub const DEFAULT_RPC_MAX_BATCH_BYTES: usize = 32 << 20;
pub const DEFAULT_FLUSH_HOT_BYTES: usize = 4 << 20;
pub const DEFAULT_FAN_IN: usize = 4;
pub const DEFAULT_MAX_SPLIT_DOCS: usize = 100_000;
pub const DEFAULT_MAX_PDC_FETCHES: usize = 64;
pub const DEFAULT_HOT_SCAN_BUDGET_BYTES: usize = 16 << 20;
pub const DEFAULT_HOT_SCAN_BUDGET_MS: u64 = 200;
pub const DEFAULT_PIN_TTL_MS: i64 = 600_000;
pub const DEFAULT_INTENT_TTL_MS: i64 = 7_200_000;
pub const DEFAULT_GRACE_DELETE_MS: i64 = 900_000;
pub const DEFAULT_FOLLOWUP_SWEEP_MS: i64 = 1_800_000;
pub const DEFAULT_MAX_STREAM_INLINE_BYTES: usize = 256 * 1024;
pub const DEFAULT_MAX_BATCH_INLINE_BYTES: usize = 1024 * 1024;
pub const DEFAULT_MAX_DOCUMENT_INLINE_BYTES: usize = 256 * 1024;
pub const DEFAULT_MAX_INLINE_TAIL_BYTES: usize = 512 * 1024;
pub const DEFAULT_LARGE_LINE_EXTRACT_BYTES: usize = 256 * 1024;
pub const DEFAULT_REPRICE_BATCH_LIMIT: usize = 50;
pub const DEFAULT_TOMBSTONE_REWRITE_AGE_MS: i64 = 18 * 3_600_000;
pub const DEFAULT_TOMBSTONE_ALERT_AGE_MS: i64 = 22 * 3_600_000;
pub const DEFAULT_TOMBSTONE_DEAD_RATIO_PCT: u8 = 20;
pub const DEFAULT_FLUSH_LEASE_TTL_MS: i64 = 900_000;

pub const DEFAULT_UID: &str = "default";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EngineConfig {
    pub max_batch_lines: usize,
    pub max_batch_bytes: usize,
    pub flush_hot_bytes: usize,
    pub fan_in: usize,
    pub max_split_docs: usize,
    pub max_pdc_fetches: usize,
    pub hot_scan_budget_bytes: usize,
    pub hot_scan_budget_ms: u64,
    pub pin_ttl_ms: i64,
    pub intent_ttl_ms: i64,
    pub grace_delete_ms: i64,
    pub followup_sweep_ms: i64,
    pub max_stream_inline_bytes: usize,
    pub max_batch_inline_bytes: usize,
    pub max_document_inline_bytes: usize,
    pub max_inline_tail_bytes: usize,
    pub large_line_extract_bytes: usize,
    pub reprice_batch_limit: usize,
    pub tombstone_rewrite_age_ms: i64,
    pub tombstone_alert_age_ms: i64,
    pub tombstone_dead_ratio_pct: u8,
    pub flush_lease_ttl_ms: i64,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            max_batch_lines: DEFAULT_MAX_BATCH_LINES,
            max_batch_bytes: DEFAULT_CLIENT_MAX_BATCH_BYTES,
            flush_hot_bytes: DEFAULT_FLUSH_HOT_BYTES,
            fan_in: DEFAULT_FAN_IN,
            max_split_docs: DEFAULT_MAX_SPLIT_DOCS,
            max_pdc_fetches: DEFAULT_MAX_PDC_FETCHES,
            hot_scan_budget_bytes: DEFAULT_HOT_SCAN_BUDGET_BYTES,
            hot_scan_budget_ms: DEFAULT_HOT_SCAN_BUDGET_MS,
            pin_ttl_ms: DEFAULT_PIN_TTL_MS,
            intent_ttl_ms: DEFAULT_INTENT_TTL_MS,
            grace_delete_ms: DEFAULT_GRACE_DELETE_MS,
            followup_sweep_ms: DEFAULT_FOLLOWUP_SWEEP_MS,
            max_stream_inline_bytes: DEFAULT_MAX_STREAM_INLINE_BYTES,
            max_batch_inline_bytes: DEFAULT_MAX_BATCH_INLINE_BYTES,
            max_document_inline_bytes: DEFAULT_MAX_DOCUMENT_INLINE_BYTES,
            max_inline_tail_bytes: DEFAULT_MAX_INLINE_TAIL_BYTES,
            large_line_extract_bytes: DEFAULT_LARGE_LINE_EXTRACT_BYTES,
            reprice_batch_limit: DEFAULT_REPRICE_BATCH_LIMIT,
            tombstone_rewrite_age_ms: DEFAULT_TOMBSTONE_REWRITE_AGE_MS,
            tombstone_alert_age_ms: DEFAULT_TOMBSTONE_ALERT_AGE_MS,
            tombstone_dead_ratio_pct: DEFAULT_TOMBSTONE_DEAD_RATIO_PCT,
            flush_lease_ttl_ms: DEFAULT_FLUSH_LEASE_TTL_MS,
        }
    }
}

impl EngineConfig {
    pub fn rpc_default() -> Self {
        Self {
            max_batch_bytes: DEFAULT_RPC_MAX_BATCH_BYTES,
            ..Self::default()
        }
    }
}

#[derive(Debug)]
pub enum CoreError {
    PayloadTooLarge(String),
    Conflict(String),
    /// Structural / checksum corruption of a stored object (`RFC-009` §3.4): `503` on reads, `409` on ingest.
    StorageInconsistency(String),
    NotFound(String),
    ServiceUnavailable(String),
    /// Search hot-scan / plan budget contention (`503 search_busy` + `Retry-After: 1` + `FlushHot`).
    BusySearch(String),
    /// Search catalog revision changed mid-query (`503 catalog_rev_conflict` internally for 4-attempt retry;
    /// mapped to `503 service_unavailable` + `Retry-After: 1` publicly without forcing `FlushHot`).
    CatalogRevConflict(String),
    MemPoolBusy(String),
    ScopeLimitExceeded(String),
    BadRequest(String),
    Forbidden(String),
    StaleArchiveEpoch(String),
    ConversationSealed(String),
    ConversationSealPending(String),
    CloudSessionActive { conversation_id: String },
    Internal(anyhow::Error),
}

pub type CoreResult<T> = std::result::Result<T, CoreError>;

impl CoreError {
    pub fn http_status(&self) -> u16 {
        match self {
            Self::PayloadTooLarge(_) => 413,
            Self::Conflict(_)
            | Self::StaleArchiveEpoch(_)
            | Self::ConversationSealed(_)
            | Self::ConversationSealPending(_)
            | Self::CloudSessionActive { .. } => 409,
            Self::NotFound(_) => 404,
            Self::Forbidden(_) => 403,
            Self::ServiceUnavailable(_)
            | Self::BusySearch(_)
            | Self::CatalogRevConflict(_)
            | Self::StorageInconsistency(_)
            | Self::MemPoolBusy(_)
            | Self::ScopeLimitExceeded(_) => 503,
            Self::BadRequest(_) => 400,
            Self::Internal(_) => 500,
        }
    }
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PayloadTooLarge(msg) => write!(f, "payload too large: {msg}"),
            Self::Conflict(msg) => write!(f, "conflict: {msg}"),
            Self::StorageInconsistency(msg) => write!(f, "storage inconsistency: {msg}"),
            Self::NotFound(msg) => write!(f, "not found: {msg}"),
            Self::ServiceUnavailable(msg) => write!(f, "service unavailable: {msg}"),
            Self::BusySearch(msg) => write!(f, "search busy: {msg}"),
            Self::CatalogRevConflict(msg) => write!(f, "catalog rev conflict: {msg}"),
            Self::MemPoolBusy(msg) => write!(f, "memory pool busy: {msg}"),
            Self::ScopeLimitExceeded(msg) => write!(f, "redaction scope limit exceeded: {msg}"),
            Self::BadRequest(msg) => write!(f, "bad request: {msg}"),
            Self::Forbidden(msg) => write!(f, "forbidden: {msg}"),
            Self::StaleArchiveEpoch(msg) => write!(f, "stale archive epoch: {msg}"),
            Self::ConversationSealed(msg) => write!(f, "conversation sealed: {msg}"),
            Self::ConversationSealPending(msg) => write!(f, "conversation seal pending: {msg}"),
            Self::CloudSessionActive { conversation_id } => {
                write!(f, "cloud session active: {conversation_id}")
            }
            Self::Internal(err) => write!(f, "{err:#}"),
        }
    }
}

impl std::error::Error for CoreError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Internal(err) => Some(err.root_cause()),
            _ => None,
        }
    }
}

impl From<anyhow::Error> for CoreError {
    fn from(err: anyhow::Error) -> Self {
        Self::Internal(err)
    }
}

impl From<std::num::TryFromIntError> for CoreError {
    fn from(err: std::num::TryFromIntError) -> Self {
        Self::BadRequest(format!("integer conversion overflow: {err}"))
    }
}

/// `StoreError -> CoreError` at the `pika-core` public boundary (`RFC-009` §3.4).
impl From<StoreError> for CoreError {
    fn from(err: StoreError) -> Self {
        match err {
            StoreError::PayloadTooLarge(msg) => Self::PayloadTooLarge(msg),
            StoreError::Conflict(msg) => Self::Conflict(msg),
            StoreError::StorageInconsistency(msg) => Self::StorageInconsistency(msg),
            StoreError::NotFound(msg) => Self::NotFound(msg),
            StoreError::InvalidInput(msg) => Self::BadRequest(msg),
            StoreError::Unavailable(msg) => Self::ServiceUnavailable(msg),
            StoreError::MemPoolBusy(msg) => Self::MemPoolBusy(msg),
            StoreError::ScopeLimitExceeded(msg) => Self::ScopeLimitExceeded(msg),
            StoreError::Io(err) => Self::Internal(err),
        }
    }
}

impl From<ObjectsError> for CoreError {
    fn from(err: ObjectsError) -> Self {
        match err {
            ObjectsError::NotFound(msg) => Self::NotFound(msg),
            ObjectsError::Conflict(msg) => Self::Conflict(msg),
            ObjectsError::InvalidInput(msg) => Self::BadRequest(msg),
            ObjectsError::Transient(err) => Self::ServiceUnavailable(format!("{err:#}")),
        }
    }
}

pub fn validate_uid(uid: &str) -> anyhow::Result<&str> {
    if uid.is_empty() || uid.len() > 128 || matches!(uid, "." | "..") {
        bail!("invalid user id: {uid:?}");
    }
    if uid
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '\\'))
    {
        bail!("invalid user id characters: {uid:?}");
    }
    Ok(uid)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum StreamBucket {
    Session,
    Herder,
}

impl StreamBucket {
    pub const fn code(self) -> &'static str {
        match self {
            Self::Session => "s",
            Self::Herder => "h",
        }
    }
}

pub fn stream_prefix(uid: &str, bucket: StreamBucket, sid: u32) -> String {
    format!("u/{uid}/{}/{sid:08x}/", bucket.code())
}

pub fn segment_pjl_key(
    uid: &str,
    bucket: StreamBucket,
    sid: u32,
    start_off: u64,
    ulid: &str,
) -> String {
    format!("u/{uid}/{}/{sid:08x}/j/{start_off:016x}-{ulid}.pjl", bucket.code())
}

pub fn segment_pdx_key(
    uid: &str,
    bucket: StreamBucket,
    sid: u32,
    start_off: u64,
    ulid: &str,
) -> String {
    format!("u/{uid}/{}/{sid:08x}/d/{start_off:016x}-{ulid}.pdx", bucket.code())
}

pub fn staging_key(uid: &str, ulid: &str) -> String {
    format!("u/{uid}/staging/{ulid}")
}

pub fn tail_key(uid: &str, ulid: &str) -> String {
    format!("u/{uid}/tail/{ulid}.pjl")
}

pub fn overflow_key(uid: &str, ulid: &str) -> String {
    format!("u/{uid}/overflow/{ulid}")
}

pub fn index_triplet_keys(uid: &str, ulid: &str) -> (String, String, String) {
    (
        format!("u/{uid}/idx/{ulid}.pix"),
        format!("u/{uid}/idx/{ulid}.ppos"),
        format!("u/{uid}/idx/{ulid}.pdc"),
    )
}

#[cfg(test)]
macro_rules! delegate_objects_method {
    (head_size) => {
        async fn head_size(&self, key: &str) -> crate::traits::ObjResult<u64> {
            self.inner.head_size(key).await
        }
    };
    (put) => {
        async fn put(&self, key: &str, data: Vec<u8>) -> crate::traits::ObjResult<()> {
            self.inner.put(key, data).await
        }
    };
    (create_multipart) => {
        async fn create_multipart(&self, key: &str) -> crate::traits::ObjResult<String> {
            self.inner.create_multipart(key).await
        }
    };
    (upload_multipart_part) => {
        async fn upload_multipart_part(
            &self,
            key: &str,
            upload_id: &str,
            part_number: u16,
            data: &[u8],
        ) -> crate::traits::ObjResult<crate::traits::MultipartUploadedPart> {
            self.inner
                .upload_multipart_part(key, upload_id, part_number, data)
                .await
        }
    };
    (complete_multipart) => {
        async fn complete_multipart(
            &self,
            key: &str,
            upload_id: &str,
            parts: &[crate::traits::MultipartUploadedPart],
        ) -> crate::traits::ObjResult<()> {
            self.inner.complete_multipart(key, upload_id, parts).await
        }
    };
    (abort_multipart) => {
        async fn abort_multipart(
            &self,
            key: &str,
            upload_id: &str,
        ) -> crate::traits::ObjResult<()> {
            self.inner.abort_multipart(key, upload_id).await
        }
    };
    (get_range) => {
        async fn get_range(
            &self,
            key: &str,
            start: u64,
            end_exclusive: u64,
        ) -> crate::traits::ObjResult<Vec<u8>> {
            self.inner.get_range(key, start, end_exclusive).await
        }
    };
    (get_range_stream) => {
        async fn get_range_stream<F>(
            &self,
            key: &str,
            start: u64,
            end_exclusive: u64,
            on_chunk: &mut F,
        ) -> crate::traits::ObjResult<()>
        where
            F: FnMut(&[u8]) -> anyhow::Result<()> + crate::traits::MaybeSend,
        {
            self.inner
                .get_range_stream(key, start, end_exclusive, on_chunk)
                .await
        }
    };
    (get_stream) => {
        async fn get_stream<F>(
            &self,
            key: &str,
            on_chunk: &mut F,
        ) -> crate::traits::ObjResult<()>
        where
            F: FnMut(&[u8]) -> anyhow::Result<()> + crate::traits::MaybeSend,
        {
            self.inner.get_stream(key, on_chunk).await
        }
    };
    (delete_batch) => {
        async fn delete_batch(&self, keys: &[String]) -> crate::traits::ObjResult<()> {
            self.inner.delete_batch(keys).await
        }
    };
    (list_page) => {
        async fn list_page(
            &self,
            prefix: &str,
            cursor: Option<&str>,
            limit: usize,
        ) -> crate::traits::ObjResult<crate::traits::ObjectListPage> {
            self.inner.list_page(prefix, cursor, limit).await
        }
    };
}

#[cfg(test)]
macro_rules! delegate_objects_methods {
    ($($method:ident),* $(,)?) => {
        $(crate::delegate_objects_method!($method);)*
    };
}

#[cfg(test)]
pub(crate) use {delegate_objects_method, delegate_objects_methods};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_builders_and_uid_validation() {
        assert_eq!(validate_uid(DEFAULT_UID).unwrap(), "default");
        assert_eq!(validate_uid("alice-01_x").unwrap(), "alice-01_x");
        for bad in ["", ".", "..", "a/b", "a\\b", "a b", "a\nb"] {
            assert!(validate_uid(bad).is_err(), "{bad:?}");
        }
        assert_eq!(
            stream_prefix("default", StreamBucket::Session, 0x1a),
            "u/default/s/0000001a/"
        );
        assert_eq!(
            segment_pjl_key("u1", StreamBucket::Session, 42, 1024, "01TESTULID"),
            "u/u1/s/0000002a/j/0000000000000400-01TESTULID.pjl"
        );
        assert_eq!(
            segment_pdx_key("u1", StreamBucket::Herder, 42, 0, "01TESTULID"),
            "u/u1/h/0000002a/d/0000000000000000-01TESTULID.pdx"
        );
        assert_eq!(staging_key("default", "01STG"), "u/default/staging/01STG");
        assert_eq!(overflow_key("default", "01OVF"), "u/default/overflow/01OVF");
        assert_eq!(
            index_triplet_keys("default", "01IDX"),
            (
                "u/default/idx/01IDX.pix".to_owned(),
                "u/default/idx/01IDX.ppos".to_owned(),
                "u/default/idx/01IDX.pdc".to_owned(),
            )
        );
    }

    #[test]
    fn default_config_matches_spec() {
        let cfg = EngineConfig::default();
        assert!(cfg.max_batch_lines >= 4_096);
        assert_eq!(cfg.max_batch_bytes, 8 << 20);
        assert_eq!(EngineConfig::rpc_default().max_batch_bytes, 32 << 20);
        assert_eq!(cfg.pin_ttl_ms, 600_000);
        assert_eq!(cfg.intent_ttl_ms, 7_200_000);
        assert_eq!(cfg.grace_delete_ms, 900_000);
        assert_eq!(cfg.followup_sweep_ms, 1_800_000);
    }
}
