//! Native `ZstdCodec` and re-exported clock / ULID generators over `pika_backend::platform`.

use anyhow::{Context, Result};
pub use pika_backend::platform::{CryptoIdGen as UlidIdGen, SystemClock};
use pika_core::traits::ZstdCodec;

/// `zstd`-backed implementation of `pika_core::traits::ZstdCodec`.
#[derive(Clone, Copy, Debug, Default)]
pub struct RealZstd;

impl ZstdCodec for RealZstd {
    fn compress(&self, raw: &[u8], level: i32) -> Result<Vec<u8>> {
        zstd::bulk::compress(raw, level).context("zstd compress")
    }

    fn decompress(&self, frame: &[u8]) -> Result<Vec<u8>> {
        zstd::stream::decode_all(frame).context("zstd decompress")
    }
}
