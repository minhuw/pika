use std::io::{self, Read, Write};

use anyhow::{Result, anyhow, bail};
use pika_core::traits::{ZstdCodec, ZstdStreamDecoder, ZstdStreamEncoder};
use structured_zstd::decoding::{ContentChecksum, FrameDecoder, StreamingDecoder};
use structured_zstd::encoding::{CompressionLevel, compress_slice_to_vec};

/// Maximum zstd frame header length (`RFC 8878` §3.1.1: 4 magic + 1 desc + 1 window + 4 dict + 8 FCS).
const MAX_FRAME_HEADER_BYTES: usize = 18;
/// Sliding input carry-over buffer capacity (`> 128 KiB max block + 3 B block header + 18 B frame header + 4 B checksum`).
const MAX_CARRY_BYTES: usize = 256 * 1024;
/// Scratch output buffer per `decode_from_to` step (`64 KiB`).
const DECODE_SCRATCH_BYTES: usize = 64 * 1024;
/// Defense-in-depth window size ceiling (`8 MiB`), overriding `FrameDecoder`'s `128 MiB` default.
const MAX_STREAM_DECODE_WINDOW_BYTES: u64 = 8 * 1024 * 1024;

/// Pure-Rust zstd codec backed by `structured-zstd` (`kernel-scalar`), safe on `wasm32-unknown-unknown`.
#[derive(Clone, Copy, Debug, Default)]
pub struct StructuredZstdCodec;

fn validate_level(level: i32) -> Result<CompressionLevel> {
    if !(CompressionLevel::MIN_LEVEL..=CompressionLevel::MAX_LEVEL).contains(&level) {
        bail!(
            "zstd compression level {level} out of range ({}..={})",
            CompressionLevel::MIN_LEVEL,
            CompressionLevel::MAX_LEVEL
        );
    }
    Ok(CompressionLevel::from_level(level))
}

/// Bridges `std::io::Write` sinks to `&mut dyn FnMut(&[u8]) -> Result<()>`, preserving callback
/// errors verbatim ahead of generic `io::Error`.
struct CallbackWriter<'a> {
    out: &'a mut dyn FnMut(&[u8]) -> Result<()>,
    err: Option<anyhow::Error>,
}

impl<'a> CallbackWriter<'a> {
    fn new(out: &'a mut dyn FnMut(&[u8]) -> Result<()>) -> Self {
        Self { out, err: None }
    }
}

impl Write for CallbackWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if let Err(e) = (self.out)(buf) {
            self.err = Some(e);
            return Err(io::Error::other("zstd stream callback error"));
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Pure-Rust streaming zstd encoder backed by `structured_zstd::encoding::CompressionContext`
/// (level 3 `Dfast`, `window_log = 21` = `2 MiB` window / `~3.8–4.0 MiB` workspace).
///
/// Compiled on `wasm32` (where `MaybeSend` is unconstrained) and under `#[cfg(test)]` on native
/// hosts for direct single-thread parity verification (`RFC-009` §6.1 `4A.4`).
#[cfg(any(target_arch = "wasm32", test))]
struct StructuredZstdStreamEncoder {
    ctx: structured_zstd::encoding::CompressionContext,
}

#[cfg(any(target_arch = "wasm32", test))]
impl StructuredZstdStreamEncoder {
    fn new(level: i32) -> Result<Self> {
        let lvl = validate_level(level)?;
        Ok(Self {
            ctx: structured_zstd::encoding::CompressionContext::new(lvl),
        })
    }

    fn write_chunk_inner(
        &mut self,
        mut raw: &[u8],
        out: &mut dyn FnMut(&[u8]) -> Result<()>,
    ) -> Result<()> {
        while !raw.is_empty() {
            let mut w = CallbackWriter::new(out);
            let res = self.ctx.write(&mut w, raw);
            if let Some(err) = w.err.take() {
                return Err(err);
            }
            let n = res.map_err(|e| anyhow!("structured-zstd stream compress: {e}"))?;
            if n == 0 {
                bail!("structured-zstd stream compress made no progress");
            }
            raw = &raw[n..];
        }
        Ok(())
    }

    fn finish_into_inner(mut self, out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        let mut w = CallbackWriter::new(out);
        let res = self.ctx.finish_frame(&mut w);
        if let Some(err) = w.err.take() {
            return Err(err);
        }
        res.map_err(|e| anyhow!("structured-zstd stream finish: {e}"))?;
        Ok(())
    }
}

#[cfg(target_arch = "wasm32")]
impl ZstdStreamEncoder for StructuredZstdStreamEncoder {
    fn write_chunk(&mut self, raw: &[u8], out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        self.write_chunk_inner(raw, out)
    }

    fn finish_into(self: Box<Self>, out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        (*self).finish_into_inner(out)
    }
}

/// Native host `Send`-clean streaming encoder delegating to `zstd::stream::raw::Encoder`
/// (`RFC-009` §6.1 `4A.4`), keeping `wasm32` targets completely C-`zstd`-free.
#[cfg(not(target_arch = "wasm32"))]
struct HostZstdStreamEncoder {
    enc: zstd::stream::raw::Encoder<'static>,
    scratch: Vec<u8>,
}

#[cfg(not(target_arch = "wasm32"))]
impl HostZstdStreamEncoder {
    fn new(level: i32) -> Result<Self> {
        let _ = validate_level(level)?;
        let enc = zstd::stream::raw::Encoder::new(level)
            .map_err(|e| anyhow!("zstd stream encoder init: {e}"))?;
        Ok(Self {
            enc,
            scratch: vec![0u8; DECODE_SCRATCH_BYTES],
        })
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl ZstdStreamEncoder for HostZstdStreamEncoder {
    fn write_chunk(&mut self, raw: &[u8], out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
        let mut in_buf = InBuffer::around(raw);
        while in_buf.pos < in_buf.src.len() {
            let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
            self.enc
                .run(&mut in_buf, &mut out_buf)
                .map_err(|e| anyhow!("zstd stream compress: {e}"))?;
            if !out_buf.as_slice().is_empty() {
                out(out_buf.as_slice())?;
            }
        }
        Ok(())
    }

    fn finish_into(mut self: Box<Self>, out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        use zstd::stream::raw::{Operation, OutBuffer};
        loop {
            let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
            let rem = self
                .enc
                .finish(&mut out_buf, true)
                .map_err(|e| anyhow!("zstd stream finish: {e}"))?;
            if !out_buf.as_slice().is_empty() {
                out(out_buf.as_slice())?;
            }
            if rem == 0 {
                break;
            }
        }
        Ok(())
    }
}

/// Single-frame streaming decoder backed by `structured_zstd::decoding::FrameDecoder` (`Send` on
/// all targets, `ContentChecksum::Verify`, `8 MiB` max window, sliding carry-over input buffer,
/// explicit `< 18 B` final pump, explicit `verify_content_{size,checksum}`, and strict 0-byte &
/// trailing-byte rejection) (`RFC-009` §6.1 `4A.4`).
pub struct StructuredZstdStreamDecoder {
    decoder: FrameDecoder,
    carry: Vec<u8>,
    carry_pos: usize,
    scratch: Vec<u8>,
    initialized: bool,
}

impl StructuredZstdStreamDecoder {
    pub fn new() -> Result<Self> {
        let mut decoder = FrameDecoder::new();
        decoder.set_content_checksum(ContentChecksum::Verify);
        decoder
            .set_max_window_size(MAX_STREAM_DECODE_WINDOW_BYTES)
            .map_err(|e| anyhow!("set_max_window_size failed: {e}"))?;
        Ok(Self {
            decoder,
            carry: Vec::new(),
            carry_pos: 0,
            scratch: vec![0u8; DECODE_SCRATCH_BYTES],
            initialized: false,
        })
    }

    fn compact_carry(&mut self) {
        if self.carry_pos == 0 {
            return;
        }
        if self.carry_pos >= self.carry.len() {
            self.carry.clear();
            self.carry_pos = 0;
        } else {
            self.carry.copy_within(self.carry_pos.., 0);
            self.carry.truncate(self.carry.len() - self.carry_pos);
            self.carry_pos = 0;
        }
    }

    fn drain_collectable(&mut self, out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<usize> {
        if !self.initialized || self.decoder.can_collect() == 0 {
            return Ok(0);
        }
        let mut w = CallbackWriter::new(out);
        let res = self.decoder.collect_to_writer(&mut w);
        if let Some(err) = w.err.take() {
            return Err(err);
        }
        let n = res.map_err(|e| anyhow!("zstd stream collect_to_writer: {e}"))?;
        Ok(n)
    }

    fn pump(&mut self, final_pump: bool, out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        loop {
            let buffered = &self.carry[self.carry_pos..];
            if !self.initialized {
                if buffered.is_empty() {
                    break;
                }
                if !final_pump && buffered.len() < MAX_FRAME_HEADER_BYTES {
                    break;
                }
            }
            if self.initialized && self.decoder.is_finished() {
                let drained = self.drain_collectable(out)?;
                if drained == 0 {
                    break;
                }
                continue;
            }
            if buffered.is_empty() && self.decoder.can_collect() == 0 {
                break;
            }

            let (read, written) = self
                .decoder
                .decode_from_to(buffered, &mut self.scratch)
                .map_err(|e| anyhow!("zstd stream decode_from_to: {e}"))?;
            self.initialized = true;
            self.carry_pos += read;
            if written > 0 {
                out(&self.scratch[..written])?;
            }
            let drained = self.drain_collectable(out)?;

            if read == 0 && written == 0 && drained == 0 {
                break;
            }
        }
        Ok(())
    }
}

impl ZstdStreamDecoder for StructuredZstdStreamDecoder {
    fn feed(&mut self, mut comp: &[u8], out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        if comp.is_empty() {
            return Ok(());
        }
        if self.initialized && self.decoder.is_finished() {
            bail!("trailing bytes after zstd frame");
        }

        while !comp.is_empty() {
            if self.carry_pos > 0
                && (self.carry_pos == self.carry.len() || self.carry.len() >= MAX_CARRY_BYTES)
            {
                self.compact_carry();
            }
            let space = MAX_CARRY_BYTES.saturating_sub(self.carry.len());
            if space == 0 {
                // Buffer is full with unconsumed bytes and prior pump made no progress:
                // impossible for any valid RFC 8878 block (<= 128 KiB + 3 B + 18 B + 4 B).
                bail!(
                    "zstd stream decoder stalled with {} unconsumed bytes",
                    self.carry.len() - self.carry_pos
                );
            }
            let take = comp.len().min(space);
            self.carry.extend_from_slice(&comp[..take]);
            comp = &comp[take..];

            self.pump(false, out)?;

            if self.initialized && self.decoder.is_finished() {
                if !comp.is_empty() || self.carry_pos < self.carry.len() {
                    bail!("trailing bytes after zstd frame");
                }
                break;
            }
        }
        Ok(())
    }

    fn finish(mut self: Box<Self>, out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        // First pump any remaining `< 18 B` buffered frame in `carry` (e.g. `9 B` empty frame,
        // `13 B` empty `.pdx` section, or `< 18 B` RLE frame expanding past `64 KiB` scratch).
        self.pump(true, out)?;
        while self.initialized && self.decoder.can_collect() > 0 {
            let n = self.drain_collectable(out)?;
            if n == 0 {
                break;
            }
        }

        if !self.initialized {
            bail!("truncated empty zstd stream");
        }
        if !self.decoder.is_finished() {
            bail!(
                "incomplete zstd frame ({} unconsumed bytes)",
                self.carry.len().saturating_sub(self.carry_pos)
            );
        }
        if self.decoder.can_collect() != 0 {
            bail!(
                "undrained zstd frame output ({} bytes remaining)",
                self.decoder.can_collect()
            );
        }
        // Explicitly run both content-size and content-checksum verification after full drain
        // (`FrameDecoder::decode_from_to` skips them when `can_collect() > 0`).
        self.decoder
            .verify_content_size()
            .map_err(|e| anyhow!("zstd content size mismatch: {e}"))?;
        self.decoder
            .verify_content_checksum()
            .map_err(|e| anyhow!("zstd content checksum mismatch: {e}"))?;
        if self.carry_pos < self.carry.len() {
            bail!(
                "trailing {} bytes after zstd frame",
                self.carry.len() - self.carry_pos
            );
        }
        Ok(())
    }
}

impl ZstdCodec for StructuredZstdCodec {
    fn compress(&self, raw: &[u8], level: i32) -> Result<Vec<u8>> {
        let lvl = validate_level(level)?;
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

    fn new_stream_encoder(&self, level: i32) -> Result<Box<dyn ZstdStreamEncoder>> {
        #[cfg(target_arch = "wasm32")]
        {
            Ok(Box::new(StructuredZstdStreamEncoder::new(level)?))
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            Ok(Box::new(HostZstdStreamEncoder::new(level)?))
        }
    }

    fn new_stream_decoder(&self) -> Result<Box<dyn ZstdStreamDecoder>> {
        Ok(Box::new(StructuredZstdStreamDecoder::new()?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_thread_compression_context_streaming_parity() {
        // Exercises `structured_zstd::encoding::CompressionContext` streaming directly on host
        // without requiring `Send` (`RFC-009` §6.1 `4A.4`).
        let payloads: [Vec<u8>; 4] = [
            Vec::new(),
            b"small payload".to_vec(),
            b"{\"type\":\"message\",\"text\":\"streaming compression context parity\"} ".repeat(10_000),
            (0..262_144usize).map(|i| (i.wrapping_mul(31) ^ (i >> 5)) as u8).collect(),
        ];

        for payload in &payloads {
            let mut enc = StructuredZstdStreamEncoder::new(3).unwrap();
            let mut comp = Vec::new();
            for chunk in payload.chunks(7_919) {
                enc.write_chunk_inner(chunk, &mut |b| {
                    comp.extend_from_slice(b);
                    Ok(())
                })
                .unwrap();
            }
            enc.finish_into_inner(&mut |b| {
                comp.extend_from_slice(b);
                Ok(())
            })
            .unwrap();

            // Decode with both C `zstd` AND `StructuredZstdStreamDecoder` (in 7-byte chunks).
            assert_eq!(zstd::stream::decode_all(comp.as_slice()).unwrap(), *payload);

            let mut dec = Box::new(StructuredZstdStreamDecoder::new().unwrap());
            let mut out = Vec::new();
            for chunk in comp.chunks(7) {
                dec.feed(chunk, &mut |b| {
                    out.extend_from_slice(b);
                    Ok(())
                })
                .unwrap();
            }
            dec.finish(&mut |b| {
                out.extend_from_slice(b);
                Ok(())
            })
            .unwrap();
            assert_eq!(out, *payload);
        }

        // Invalid level rejected.
        assert!(StructuredZstdStreamEncoder::new(23).is_err());
    }
}
