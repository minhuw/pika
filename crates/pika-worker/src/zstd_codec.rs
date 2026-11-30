use std::io::Read;

use anyhow::{Result, bail};
use pika_core::traits::ZstdCodec;
use structured_zstd::decoding::{ContentChecksum, StreamingDecoder};
use structured_zstd::encoding::{CompressionLevel, compress_slice_to_vec};

/// Pure-Rust zstd codec backed by `structured-zstd` (`kernel-scalar`), safe on `wasm32-unknown-unknown`.
#[derive(Clone, Copy, Debug, Default)]
pub struct StructuredZstdCodec;

impl ZstdCodec for StructuredZstdCodec {
    fn compress(&self, raw: &[u8], level: i32) -> Result<Vec<u8>> {
        if !(CompressionLevel::MIN_LEVEL..=CompressionLevel::MAX_LEVEL).contains(&level) {
            bail!(
                "zstd compression level {level} out of range ({}..={})",
                CompressionLevel::MIN_LEVEL,
                CompressionLevel::MAX_LEVEL
            );
        }
        let lvl = CompressionLevel::from_level(level);
        Ok(compress_slice_to_vec(raw, lvl))
    }

    fn decompress(&self, frame: &[u8]) -> Result<Vec<u8>> {
        if frame.is_empty() {
            return Ok(Vec::new());
        }
        let mut decoder = StreamingDecoder::new(frame);
        decoder
            .decoder_mut()
            .set_content_checksum(ContentChecksum::Verify);
        let mut out = Vec::new();
        decoder.read_to_end(&mut out)?;
        Ok(out)
    }
}
