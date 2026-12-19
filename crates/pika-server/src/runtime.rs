//! Native `ZstdCodec` and re-exported clock / ULID generators over `pika_backend::platform`.

use anyhow::{Context, Result, bail};
pub use pika_backend::platform::{CryptoIdGen as UlidIdGen, SystemClock};
use pika_core::traits::{ZstdCodec, ZstdStreamDecoder, ZstdStreamEncoder};

const STREAM_SCRATCH_BYTES: usize = 64 * 1024;
/// Matches `StructuredZstdStreamDecoder`'s `8 MiB` (`2^23`) defense-in-depth window cap.
const MAX_DECODE_WINDOW_LOG: u32 = 23;

/// `zstd`-backed implementation of `pika_core::traits::ZstdCodec`.
#[derive(Clone, Copy, Debug, Default)]
pub struct RealZstd;

struct NativeZstdStreamEncoder {
    enc: zstd::stream::raw::Encoder<'static>,
    scratch: Vec<u8>,
}

impl ZstdStreamEncoder for NativeZstdStreamEncoder {
    fn write_chunk(&mut self, raw: &[u8], out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
        let mut in_buf = InBuffer::around(raw);
        while in_buf.pos < in_buf.src.len() {
            let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
            self.enc
                .run(&mut in_buf, &mut out_buf)
                .context("zstd stream compress")?;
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
                .context("zstd stream finish")?;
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

struct NativeZstdStreamDecoder {
    dec: zstd::stream::raw::Decoder<'static>,
    scratch: Vec<u8>,
    started: bool,
    finished: bool,
}

impl ZstdStreamDecoder for NativeZstdStreamDecoder {
    fn feed(&mut self, comp: &[u8], out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
        if comp.is_empty() {
            return Ok(());
        }
        if self.finished {
            bail!("trailing bytes after zstd frame");
        }
        self.started = true;
        let mut in_buf = InBuffer::around(comp);
        let mut last_full = false;
        while in_buf.pos < in_buf.src.len() {
            let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
            let hint = self
                .dec
                .run(&mut in_buf, &mut out_buf)
                .context("zstd stream decompress")?;
            last_full = out_buf.pos() == out_buf.capacity();
            if !out_buf.as_slice().is_empty() {
                out(out_buf.as_slice())?;
            }
            if hint == 0 {
                self.finished = true;
                if in_buf.pos < in_buf.src.len() {
                    bail!("trailing bytes after zstd frame");
                }
                return Ok(());
            }
        }
        while last_full && !self.finished {
            let mut empty_in = InBuffer::around(&[]);
            let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
            let hint = self
                .dec
                .run(&mut empty_in, &mut out_buf)
                .context("zstd stream decompress drain")?;
            last_full = out_buf.pos() == out_buf.capacity();
            if !out_buf.as_slice().is_empty() {
                out(out_buf.as_slice())?;
            }
            if hint == 0 {
                self.finished = true;
                break;
            }
            if out_buf.as_slice().is_empty() {
                break;
            }
        }
        Ok(())
    }

    fn finish(mut self: Box<Self>, out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
        if !self.started {
            bail!("truncated empty zstd stream");
        }
        while !self.finished {
            let mut empty_in = InBuffer::around(&[]);
            let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
            let hint = self
                .dec
                .run(&mut empty_in, &mut out_buf)
                .context("zstd stream finish decompress")?;
            if !out_buf.as_slice().is_empty() {
                out(out_buf.as_slice())?;
            }
            if hint == 0 {
                self.finished = true;
                break;
            }
            if out_buf.as_slice().is_empty() {
                bail!("incomplete zstd frame");
            }
        }
        Ok(())
    }
}

impl ZstdCodec for RealZstd {
    fn compress(&self, raw: &[u8], level: i32) -> Result<Vec<u8>> {
        zstd::bulk::compress(raw, level).context("zstd compress")
    }

    fn decompress(&self, frame: &[u8]) -> Result<Vec<u8>> {
        zstd::stream::decode_all(frame).context("zstd decompress")
    }

    fn new_stream_encoder(&self, level: i32) -> Result<Box<dyn ZstdStreamEncoder>> {
        let enc = zstd::stream::raw::Encoder::new(level).context("zstd stream encoder init")?;
        Ok(Box::new(NativeZstdStreamEncoder {
            enc,
            scratch: vec![0u8; STREAM_SCRATCH_BYTES],
        }))
    }

    fn new_stream_decoder(&self) -> Result<Box<dyn ZstdStreamDecoder>> {
        let mut dec = zstd::stream::raw::Decoder::new().context("zstd stream decoder init")?;
        dec.set_parameter(zstd::stream::raw::DParameter::WindowLogMax(
            MAX_DECODE_WINDOW_LOG,
        ))
        .context("zstd stream decoder window_log_max")?;
        Ok(Box::new(NativeZstdStreamDecoder {
            dec,
            scratch: vec![0u8; STREAM_SCRATCH_BYTES],
            started: false,
            finished: false,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_zstd_stream_single_frame_enforces_empty_and_trailing_rejection() {
        let codec = RealZstd;
        let payload = b"hello native streaming zstd ".repeat(10_000);
        let mut enc = codec.new_stream_encoder(3).unwrap();
        let mut comp = Vec::new();
        for ch in payload.chunks(4096) {
            enc.write_chunk(ch, &mut |b| {
                comp.extend_from_slice(b);
                Ok(())
            })
            .unwrap();
        }
        enc.finish_into(&mut |b| {
            comp.extend_from_slice(b);
            Ok(())
        })
        .unwrap();

        let mut dec = codec.new_stream_decoder().unwrap();
        let mut out = Vec::new();
        for ch in comp.chunks(7) {
            dec.feed(ch, &mut |b| {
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
        assert_eq!(out, payload);

        // 0-byte rejected
        assert!(codec.new_stream_decoder().unwrap().finish(&mut |_| Ok(())).is_err());

        // Trailing bytes rejected (both garbage and concatenated second frame)
        let mut with_garbage = comp.clone();
        with_garbage.extend_from_slice(b"junk");
        let mut dec_g = codec.new_stream_decoder().unwrap();
        assert!(dec_g.feed(&with_garbage, &mut |_| Ok(())).is_err());

        let mut two_frames = comp.clone();
        two_frames.extend_from_slice(&comp);
        let mut dec_2 = codec.new_stream_decoder().unwrap();
        assert!(dec_2.feed(&two_frames, &mut |_| Ok(())).is_err());
    }
}
