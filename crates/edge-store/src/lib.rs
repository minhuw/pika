//! `edge-store`: zero-SQL, domain-blind storage primitives shared by Pika's Cloudflare Edge
//! (`wasm32-unknown-unknown`) and native runtimes (`RFC-009` §3.1, Layer 0).
//!
//! - [`io`]: object storage ([`io::Objects`]), multipart helpers, async [`io::UploadIdSink`],
//!   [`io::ZstdCodec`] (+ object-safe streaming hooks), [`io::Clock`], and [`io::IdGen`].
//! - [`mem_cap`]: [`mem_cap::CapAlloc`] heap tracking and the weighted async
//!   [`mem_cap::IsolateMemoryPool`].
//! - [`object_writer`]: reusable `5 MiB` slab pool and streaming [`object_writer::BufferedObjectWriter`].
//! - [`util`]: std-only helpers (+ feature-gated hashing/base64 helpers).
//! - `archive` (feature `archive`): `.pjl` segment archive codec.
//! - `search` (feature `search`): tokenizer and `.pix`/`.ppos`/`.pdc` split-triplet codecs.
//! - `redact` (feature `redact`): domain-blind streaming credential redactor (`RuleSet`, `Scope`, `JsonStreamHook`).
//!
//! This crate carries no SQL and no Pika domain identifiers; domain crates (`pika-core`) layer
//! catalog, fold, and privacy policy on top and convert [`StoreError`] at their own boundary.

use std::fmt;

pub mod io;
pub mod mem_cap;
pub mod object_writer;
pub mod util;

#[cfg(feature = "archive")]
pub mod archive;

#[cfg(feature = "search")]
pub mod search;

#[cfg(feature = "redact")]
pub mod redact;

#[cfg(any(test, feature = "test-support"))]
pub mod test_support;

/// Disambiguated storage error taxonomy (`RFC-009` §3.4).
#[derive(Debug)]
pub enum StoreError {
    /// Input or object exceeds a hard size bound.
    PayloadTooLarge(String),
    /// Optimistic precondition / race (`ObjectsError::Conflict`).
    Conflict(String),
    /// Structural / checksum corruption of a stored object.
    StorageInconsistency(String),
    /// Logical object missing.
    NotFound(String),
    /// Malformed caller input (bounds, arguments, encodings supplied by the caller).
    InvalidInput(String),
    /// Transient backend failure or a referenced object that must exist is missing.
    Unavailable(String),
    /// Bounded-memory pool could not grant a permit in time.
    MemPoolBusy(String),
    /// Fail-closed redaction scope limit exceeded.
    ScopeLimitExceeded(String),
    /// Any other I/O or codec failure.
    Io(anyhow::Error),
}

pub type StoreResult<T> = std::result::Result<T, StoreError>;

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PayloadTooLarge(msg) => write!(f, "payload too large: {msg}"),
            Self::Conflict(msg) => write!(f, "conflict: {msg}"),
            Self::StorageInconsistency(msg) => write!(f, "storage inconsistency: {msg}"),
            Self::NotFound(msg) => write!(f, "not found: {msg}"),
            Self::InvalidInput(msg) => write!(f, "bad request: {msg}"),
            Self::Unavailable(msg) => write!(f, "service unavailable: {msg}"),
            Self::MemPoolBusy(msg) => write!(f, "memory pool busy: {msg}"),
            Self::ScopeLimitExceeded(msg) => write!(f, "redaction scope limit exceeded: {msg}"),
            Self::Io(err) => write!(f, "{err:#}"),
        }
    }
}

impl std::error::Error for StoreError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(err) => Some(err.root_cause()),
            _ => None,
        }
    }
}

impl From<anyhow::Error> for StoreError {
    fn from(err: anyhow::Error) -> Self {
        Self::Io(err)
    }
}

impl From<std::num::TryFromIntError> for StoreError {
    fn from(err: std::num::TryFromIntError) -> Self {
        Self::InvalidInput(format!("integer conversion overflow: {err}"))
    }
}

impl From<io::ObjectsError> for StoreError {
    fn from(err: io::ObjectsError) -> Self {
        match err {
            io::ObjectsError::NotFound(msg) => Self::NotFound(msg),
            io::ObjectsError::Conflict(msg) => Self::Conflict(msg),
            io::ObjectsError::InvalidInput(msg) => Self::InvalidInput(msg),
            io::ObjectsError::Transient(err) => Self::Unavailable(format!("{err:#}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn objects_error_maps_to_disambiguated_store_error() {
        assert!(matches!(
            StoreError::from(io::ObjectsError::NotFound("k".into())),
            StoreError::NotFound(_)
        ));
        assert!(matches!(
            StoreError::from(io::ObjectsError::Conflict("k".into())),
            StoreError::Conflict(_)
        ));
        assert!(matches!(
            StoreError::from(io::ObjectsError::InvalidInput("k".into())),
            StoreError::InvalidInput(_)
        ));
        assert!(matches!(
            StoreError::from(io::ObjectsError::Transient(anyhow::anyhow!("x"))),
            StoreError::Unavailable(_)
        ));
        assert!(matches!(
            StoreError::from(u8::try_from(300u32).unwrap_err()),
            StoreError::InvalidInput(_)
        ));
        assert!(matches!(StoreError::from(anyhow::anyhow!("boom")), StoreError::Io(_)));
        assert_eq!(
            StoreError::StorageInconsistency("crc".into()).to_string(),
            "storage inconsistency: crc"
        );
    }
}
