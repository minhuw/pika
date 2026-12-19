//! Temporary stub matching the `window-scrubber` API contract; replaced wholesale when `window-scrubber` merges.

use std::cell::Cell;
use std::io::Write;

use super::json::{decode_json_string_chunk, write_bytes};
use super::rules::{Discovery, Known, discover_plain, redact_window_prefix};
use super::{STREAM_STRING_OVERLAP_BYTES, STREAM_STRING_WINDOW_BYTES};
use crate::{CoreError, CoreResult};

pub(super) trait DecodedSource: Clone {
    fn fill(&mut self, out: &mut String, max: usize) -> CoreResult<bool>;
}

#[derive(Clone)]
pub(super) struct PlainSource<'s> {
    s: &'s str,
    pos: usize,
}

impl<'s> PlainSource<'s> {
    pub(super) fn new(s: &'s str) -> Self {
        Self { s, pos: 0 }
    }
}

impl DecodedSource for PlainSource<'_> {
    fn fill(&mut self, out: &mut String, max: usize) -> CoreResult<bool> {
        if self.pos >= self.s.len() {
            return Ok(false);
        }
        let mut end = (self.pos + max).min(self.s.len());
        while end < self.s.len() && !self.s.is_char_boundary(end) {
            end += 1;
        }
        out.push_str(&self.s[self.pos..end]);
        self.pos = end;
        Ok(true)
    }
}

#[derive(Clone)]
pub(super) struct JsonInnerSource<'s> {
    raw_inner: &'s [u8],
    pos: usize,
}

impl<'s> JsonInnerSource<'s> {
    pub(super) fn new(raw_inner: &'s [u8]) -> Self {
        Self { raw_inner, pos: 0 }
    }
}

impl DecodedSource for JsonInnerSource<'_> {
    fn fill(&mut self, out: &mut String, max: usize) -> CoreResult<bool> {
        if self.pos >= self.raw_inner.len() {
            return Ok(false);
        }
        let before = out.len();
        let target = before.saturating_add(max);
        decode_json_string_chunk(self.raw_inner, &mut self.pos, out, target);
        Ok(out.len() > before)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Sink {
    Raw,
    JsonEscaped,
}

pub(super) fn write_json_escaped(s: &str, out: &mut impl Write) -> CoreResult<()> {
    let bytes = s.as_bytes();
    let mut last = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc: Option<&[u8]> = match b {
            b'"' => Some(b"\\\""),
            b'\\' => Some(b"\\\\"),
            0x08 => Some(b"\\b"),
            0x0C => Some(b"\\f"),
            b'\n' => Some(b"\\n"),
            b'\r' => Some(b"\\r"),
            b'\t' => Some(b"\\t"),
            0x00..=0x1F => None,
            _ => continue,
        };
        if i > last {
            write_bytes(out, &bytes[last..i])?;
        }
        if let Some(e) = esc {
            write_bytes(out, e)?;
        } else {
            write_bytes(out, format!("\\u{b:04x}").as_bytes())?;
        }
        last = i + 1;
    }
    if last < bytes.len() {
        write_bytes(out, &bytes[last..])?;
    }
    Ok(())
}

pub(super) struct VerifyBudget {
    remaining: Cell<usize>,
}

impl VerifyBudget {
    pub(super) fn new(limit: usize) -> Self {
        Self { remaining: Cell::new(limit) }
    }

    pub(super) fn spend(&self, n: usize) -> CoreResult<()> {
        let cur = self.remaining.get();
        if n > cur {
            self.remaining.set(0);
            return Err(CoreError::ScopeLimitExceeded(
                "streaming redaction verification budget exceeded".to_owned(),
            ));
        }
        self.remaining.set(cur - n);
        Ok(())
    }
}

pub(super) fn discover_stream<S: DecodedSource>(mut src: S, known: &mut Known) -> CoreResult<()> {
    let mut buf = String::with_capacity(STREAM_STRING_WINDOW_BYTES + 256);
    loop {
        let need = STREAM_STRING_WINDOW_BYTES.saturating_sub(buf.len());
        let got = if need > 0 { src.fill(&mut buf, need)? } else { true };
        if buf.is_empty() {
            break;
        }
        let mut out = Discovery::default();
        discover_plain(&buf, 0, buf.len(), known, &mut out, false);
        known.check_limit()?;
        if !got {
            break;
        }
        let keep_from = buf.len().saturating_sub(STREAM_STRING_OVERLAP_BYTES);
        let mut boundary = keep_from;
        while boundary < buf.len() && !buf.is_char_boundary(boundary) {
            boundary += 1;
        }
        buf.drain(..boundary);
    }
    Ok(())
}

pub(super) fn scrub_stream<S: DecodedSource>(
    mut src: S,
    known: &Known,
    sink: Sink,
    _budget: &VerifyBudget,
    out: &mut impl Write,
) -> CoreResult<()> {
    let mut buf = String::with_capacity(STREAM_STRING_WINDOW_BYTES + 256);
    let mut exhausted = false;
    while !exhausted || !buf.is_empty() {
        if !exhausted && buf.len() < STREAM_STRING_WINDOW_BYTES {
            let need = STREAM_STRING_WINDOW_BYTES - buf.len();
            if !src.fill(&mut buf, need)? {
                exhausted = true;
            }
        }
        if buf.is_empty() {
            break;
        }
        if exhausted {
            let (_, redacted) = redact_window_prefix(&buf, buf.len(), known);
            match sink {
                Sink::Raw => write_bytes(out, redacted.as_bytes())?,
                Sink::JsonEscaped => write_json_escaped(&redacted, out)?,
            }
            buf.clear();
            break;
        }
        let target = buf.len().saturating_sub(STREAM_STRING_OVERLAP_BYTES);
        let (committed, redacted) = redact_window_prefix(&buf, target, known);
        match sink {
            Sink::Raw => write_bytes(out, redacted.as_bytes())?,
            Sink::JsonEscaped => write_json_escaped(&redacted, out)?,
        }
        buf.drain(..committed);
    }
    Ok(())
}
