//! Non-self-referential pull-based streaming redaction cursors (`RFC-009` Step 4A.5).
//!
//! Both [`PlainTextJsonEscapeCursor`] and [`JsonScrubCursor`] hold ZERO borrowed lifetimes (`&str`
//! or `&Scope`), storing only byte offsets, an explicit heap stack (`MAX_STACK = 1024`), and
//! bounded scratch/window buffers so async pull streams (`try_unfold`, `Body::from_stream`) can
//! own them `'static` and yield `<= max_bytes` (e.g. `64 KiB`) chunks in flat RAM.

use std::borrow::Cow;
use std::sync::Arc;

use super::guards::{contextual_identifier, data_url, field_reference, secret_field, secret_name};
use super::json::{
    ArrayElementAction, FieldAction, JsonStreamHook, KeyScanPlan, ROLL_BASE1, ROLL_BASE2,
    ROLL_CURSOR_CHUNK, ROLL_MOD1, ROLL_MOD2, RollingMode, SMALL_NEEDLE_LIMIT, decode_json_string_chunk,
    decode_key_prefix, has_lone_surrogate, json_blanks, json_end, json_string_decoded_len,
    plan_object_key_renames, push_capped_utf8, roll_pow_mod, roll_step, scan_redacted_key_objects,
    skip_json_value, utf8_char_width, validate_and_collect_image_objs, write_json_quoted,
};
use super::rules::{Known, apply, find, is_marker};
use super::window::{
    JsonInnerPullSource, PlainPullSource, PullSource, VerifyBudget, WindowScrubState,
    push_json_escaped_bytes,
};
use super::{STREAM_SMALL_STRING_BYTES, STREAM_STRING_WINDOW_BYTES, Scope};
use crate::{StoreError, StoreResult};

const SMALL_PENDING_TOKEN_LIMIT: usize = 256;

// ---- PlainTextJsonEscapeCursor ------------------------------------------------------------------------------

enum PlainBodyStage {
    Init,
    RawEscape {
        pos: usize,
        esc_buf: [u8; 6],
        esc_len: u8,
        esc_pos: u8,
    },
    OwnedEscape {
        text: String,
        pos: usize,
        esc_buf: [u8; 6],
        esc_len: u8,
        esc_pos: u8,
    },
    WindowScrub {
        state: Box<WindowScrubState<PlainPullSource>>,
        budget_remaining: usize,
    },
    Done,
}

/// Non-self-referential pull state machine emitting a JSON-escaped (and optionally quoted and
/// secret-redacted) plain text string in bounded `<= max_bytes` chunks.
///
/// Suitable for both plain-text JSON string fields and invalid-JSON raw-line fallback.
pub struct PlainTextJsonEscapeCursor {
    scrub_secrets: bool,
    need_open_quote: bool,
    need_close_quote: bool,
    body: PlainBodyStage,
}

impl PlainTextJsonEscapeCursor {
    /// Creates a cursor emitting a quoted JSON string (`"..."`).
    ///
    /// Pass `scrub_secrets = false` for Owner mode (direct incremental JSON escaping) or `true`
    /// for non-Owner secret scrubbing.
    pub fn new(scrub_secrets: bool) -> Self {
        Self::with_quotes(scrub_secrets, true)
    }

    /// Creates a cursor with explicit quote wrapping control (`wrap_quotes = true` emits `"..."`,
    /// `wrap_quotes = false` emits only the escaped inner bytes).
    pub fn with_quotes(scrub_secrets: bool, wrap_quotes: bool) -> Self {
        Self {
            scrub_secrets,
            need_open_quote: wrap_quotes,
            need_close_quote: wrap_quotes,
            body: PlainBodyStage::Init,
        }
    }

    /// Constructor for emitting a complete quoted JSON string field (`"..."`).
    pub fn for_json_string(scrub_secrets: bool) -> Self {
        Self::with_quotes(scrub_secrets, true)
    }

    /// Constructor for emitting only the escaped interior of a JSON string (no surrounding `"`).
    pub fn for_json_string_inner(scrub_secrets: bool) -> Self {
        Self::with_quotes(scrub_secrets, false)
    }

    /// Constructor for invalid-JSON raw-line fallback (emits a quoted JSON string `"..."`).
    pub fn for_raw_line(scrub_secrets: bool) -> Self {
        Self::with_quotes(scrub_secrets, true)
    }

    /// Pulls the next `<= max_bytes` chunk of UTF-8 JSON bytes, or `Ok(None)` when exhausted.
    ///
    /// When `scrub_secrets == true`, validates `scope.known.check_limit()?` before emitting byte 0
    /// and enforces the `4 * input.len() + 65_536` per-line verification budget.
    pub fn next_chunk(
        &mut self,
        input: &str,
        scope: &Scope<'_>,
        max_bytes: usize,
    ) -> StoreResult<Option<Vec<u8>>> {
        self.next_chunk_opt(input, Some(scope), max_bytes)
    }

    /// Owner-mode convenience poll (`scrub_secrets == false`) requiring no [`Scope`].
    /// Fails closed with [`StoreError::InvalidInput`] if called on a `scrub_secrets == true` cursor.
    pub fn next_chunk_owner(
        &mut self,
        input: &str,
        max_bytes: usize,
    ) -> StoreResult<Option<Vec<u8>>> {
        self.next_chunk_opt(input, None, max_bytes)
    }

    /// Pulls the next `<= max_bytes` chunk with an optional [`Scope`] (required when
    /// `scrub_secrets == true`, ignored when `scrub_secrets == false`).
    pub fn next_chunk_opt(
        &mut self,
        input: &str,
        scope: Option<&Scope<'_>>,
        max_bytes: usize,
    ) -> StoreResult<Option<Vec<u8>>> {
        let max_bytes = max_bytes.max(1);

        if matches!(self.body, PlainBodyStage::Init) {
            if self.scrub_secrets {
                let Some(scope) = scope else {
                    self.fail_closed();
                    return Err(StoreError::InvalidInput(
                        "PlainTextJsonEscapeCursor requires Scope when scrub_secrets is true"
                            .into(),
                    ));
                };
                if let Err(err) = scope.known.check_limit() {
                    self.fail_closed();
                    return Err(err);
                }
                if input.len() <= STREAM_SMALL_STRING_BYTES {
                    let mut dummy = scope.known.scratch();
                    let found = find(input, &mut dummy);
                    self.body = match apply(input, &found, &scope.known) {
                        Some(scrubbed) => PlainBodyStage::OwnedEscape {
                            text: scrubbed,
                            pos: 0,
                            esc_buf: [0; 6],
                            esc_len: 0,
                            esc_pos: 0,
                        },
                        None => PlainBodyStage::RawEscape {
                            pos: 0,
                            esc_buf: [0; 6],
                            esc_len: 0,
                            esc_pos: 0,
                        },
                    };
                } else {
                    self.body = PlainBodyStage::WindowScrub {
                        state: Box::new(WindowScrubState::new(PlainPullSource::new(
                            0,
                            input.len(),
                        ))),
                        budget_remaining: input.len().saturating_mul(4).saturating_add(65_536),
                    };
                }
            } else {
                self.body = PlainBodyStage::RawEscape {
                    pos: 0,
                    esc_buf: [0; 6],
                    esc_len: 0,
                    esc_pos: 0,
                };
            }
        }

        if matches!(self.body, PlainBodyStage::Done) && !self.need_open_quote && !self.need_close_quote
        {
            return Ok(None);
        }

        let cap = max_bytes.min(input.len().saturating_add(2).max(64));
        let mut out = Vec::with_capacity(cap);

        if self.need_open_quote && out.len() < max_bytes {
            out.push(b'"');
            self.need_open_quote = false;
        }

        if !self.need_open_quote && out.len() < max_bytes {
            match &mut self.body {
                PlainBodyStage::Init => unreachable!(),
                PlainBodyStage::RawEscape {
                    pos,
                    esc_buf,
                    esc_len,
                    esc_pos,
                } => {
                    let bytes = input.as_bytes();
                    push_json_escaped_bytes(
                        bytes,
                        pos,
                        bytes.len(),
                        &mut out,
                        max_bytes,
                        esc_buf,
                        esc_len,
                        esc_pos,
                    );
                    if *pos >= bytes.len() && *esc_pos >= *esc_len {
                        self.body = PlainBodyStage::Done;
                    }
                }
                PlainBodyStage::OwnedEscape {
                    text,
                    pos,
                    esc_buf,
                    esc_len,
                    esc_pos,
                } => {
                    let bytes = text.as_bytes();
                    push_json_escaped_bytes(
                        bytes,
                        pos,
                        bytes.len(),
                        &mut out,
                        max_bytes,
                        esc_buf,
                        esc_len,
                        esc_pos,
                    );
                    if *pos >= bytes.len() && *esc_pos >= *esc_len {
                        self.body = PlainBodyStage::Done;
                    }
                }
                PlainBodyStage::WindowScrub {
                    state,
                    budget_remaining,
                } => {
                    let Some(scope) = scope else {
                        self.fail_closed();
                        return Err(StoreError::InvalidInput(
                            "PlainTextJsonEscapeCursor requires Scope when scrub_secrets is true"
                                .into(),
                        ));
                    };
                    let budget = VerifyBudget::new(*budget_remaining);
                    let res =
                        state.pull_json_escaped(input, &scope.known, &budget, &mut out, max_bytes);
                    *budget_remaining = budget.remaining();
                    match res {
                        Ok(true) => self.body = PlainBodyStage::Done,
                        Ok(false) => {}
                        Err(err) => {
                            self.fail_closed();
                            return Err(err);
                        }
                    }
                }
                PlainBodyStage::Done => {}
            }
        }

        if matches!(self.body, PlainBodyStage::Done)
            && self.need_close_quote
            && out.len() < max_bytes
        {
            out.push(b'"');
            self.need_close_quote = false;
        }

        if out.is_empty() {
            Ok(None)
        } else {
            Ok(Some(out))
        }
    }

    fn fail_closed(&mut self) {
        self.need_open_quote = false;
        self.need_close_quote = false;
        self.body = PlainBodyStage::Done;
    }
}

// ---- Non-self-referential `replace_sub` Pull Sources --------------------------------------------------------

#[derive(Clone)]
struct SmallReplacePullSource {
    raw_start: usize,
    raw_end: usize,
    raw_pos: usize,
    needle: Arc<str>,
    repl: &'static str,
    in_buf: String,
    pending_out: String,
    pending_pos: usize,
}

impl SmallReplacePullSource {
    fn new(raw_start: usize, raw_end: usize, needle: String, repl: &'static str) -> Self {
        debug_assert!(!needle.is_empty() && needle.len() <= SMALL_NEEDLE_LIMIT);
        Self {
            raw_start,
            raw_end,
            raw_pos: 0,
            needle: Arc::from(needle),
            repl,
            in_buf: String::with_capacity(STREAM_STRING_WINDOW_BYTES + 256),
            pending_out: String::new(),
            pending_pos: 0,
        }
    }

    fn drain_pending(&mut self, out: &mut String, start_len: usize, max: usize) {
        if self.pending_pos >= self.pending_out.len() {
            return;
        }
        let avail = max.saturating_sub(out.len().saturating_sub(start_len));
        if avail == 0 && out.len() > start_len {
            return;
        }
        let rest = &self.pending_out[self.pending_pos..];
        let mut take = avail.min(rest.len());
        while take > 0 && !rest.is_char_boundary(take) {
            take -= 1;
        }
        if take == 0
            && out.len() == start_len
            && let Some(ch) = rest.chars().next()
        {
            take = ch.len_utf8();
        }
        if take > 0 {
            out.push_str(&rest[..take]);
            self.pending_pos += take;
            if self.pending_pos >= self.pending_out.len() {
                self.pending_out.clear();
                self.pending_pos = 0;
            }
        }
    }
}

impl PullSource for SmallReplacePullSource {
    fn fill(
        &mut self,
        input: &str,
        _budget: &VerifyBudget,
        out: &mut String,
        max: usize,
    ) -> StoreResult<bool> {
        let raw_inner = &input.as_bytes()[self.raw_start..self.raw_end];
        let start_len = out.len();
        self.drain_pending(out, start_len, max);
        while out.len().saturating_sub(start_len) < max {
            if self.pending_pos < self.pending_out.len() {
                self.drain_pending(out, start_len, max);
                if out.len().saturating_sub(start_len) >= max {
                    break;
                }
            }
            if self.raw_pos < raw_inner.len() && self.in_buf.len() < STREAM_STRING_WINDOW_BYTES {
                decode_json_string_chunk(
                    raw_inner,
                    &mut self.raw_pos,
                    &mut self.in_buf,
                    STREAM_STRING_WINDOW_BYTES,
                );
            }
            let at_eof = self.raw_pos >= raw_inner.len();
            if self.in_buf.is_empty() {
                break;
            }
            let limit = if at_eof {
                self.in_buf.len()
            } else {
                let mut split = self.in_buf.len().saturating_sub(self.needle.len() - 1);
                while split > 0 && !self.in_buf.is_char_boundary(split) {
                    split -= 1;
                }
                split
            };

            let mut cursor = 0usize;
            while out.len().saturating_sub(start_len) < max {
                if !at_eof && cursor >= limit {
                    break;
                }
                if cursor >= self.in_buf.len() {
                    break;
                }
                match self.in_buf[cursor..].find(&*self.needle) {
                    Some(rel) => {
                        let m = cursor + rel;
                        if m < limit || at_eof {
                            let rem = max.saturating_sub(out.len().saturating_sub(start_len));
                            push_capped_utf8(
                                &self.in_buf[cursor..m],
                                out,
                                rem,
                                &mut self.pending_out,
                            );
                            let rem = max.saturating_sub(out.len().saturating_sub(start_len));
                            push_capped_utf8(self.repl, out, rem, &mut self.pending_out);
                            cursor = m + self.needle.len();
                        } else {
                            let rem = max.saturating_sub(out.len().saturating_sub(start_len));
                            push_capped_utf8(
                                &self.in_buf[cursor..limit],
                                out,
                                rem,
                                &mut self.pending_out,
                            );
                            cursor = limit;
                            break;
                        }
                    }
                    None => {
                        let rem = max.saturating_sub(out.len().saturating_sub(start_len));
                        push_capped_utf8(
                            &self.in_buf[cursor..limit],
                            out,
                            rem,
                            &mut self.pending_out,
                        );
                        cursor = limit;
                        break;
                    }
                }
            }
            if cursor > 0 {
                self.in_buf.drain(..cursor);
            } else if at_eof {
                break;
            }
        }
        Ok(out.len() > start_len)
    }
}

#[derive(Clone)]
struct JsonDecodedBytePullCursor {
    raw_start: usize,
    raw_end: usize,
    raw_pos: usize,
    buf: String,
    buf_pos: usize,
}

impl JsonDecodedBytePullCursor {
    fn new(raw_start: usize, raw_end: usize) -> Self {
        Self {
            raw_start,
            raw_end,
            raw_pos: 0,
            buf: String::new(),
            buf_pos: 0,
        }
    }

    #[inline(always)]
    fn next_byte(&mut self, input: &str) -> Option<u8> {
        if self.buf_pos >= self.buf.len() {
            let raw_inner = &input.as_bytes()[self.raw_start..self.raw_end];
            if self.raw_pos >= raw_inner.len() {
                return None;
            }
            self.buf.clear();
            self.buf_pos = 0;
            decode_json_string_chunk(
                raw_inner,
                &mut self.raw_pos,
                &mut self.buf,
                ROLL_CURSOR_CHUNK,
            );
            if self.buf.is_empty() {
                return None;
            }
        }
        let b = self.buf.as_bytes()[self.buf_pos];
        self.buf_pos += 1;
        Some(b)
    }
}

#[derive(Clone)]
struct RollingReplacePullSource {
    needle_start: usize,
    needle_end: usize,
    needle_len: usize,
    needle_h1: u64,
    needle_h2: u64,
    pow1: u64,
    pow2: u64,
    repl: &'static str,
    lead: JsonDecodedBytePullCursor,
    lag: JsonDecodedBytePullCursor,
    w1: u64,
    w2: u64,
    mode: RollingMode,
    utf8_partial: [u8; 4],
    utf8_len: u8,
    pending_repl_pos: Option<usize>,
}

impl RollingReplacePullSource {
    fn new(
        input: &str,
        raw_start: usize,
        raw_end: usize,
        needle_start: usize,
        needle_end: usize,
        repl: &'static str,
    ) -> Self {
        let mut nc = JsonDecodedBytePullCursor::new(needle_start, needle_end);
        let (mut h1, mut h2, mut len) = (0u64, 0u64, 0usize);
        let m1 = u128::from(ROLL_MOD1);
        let m2 = u128::from(ROLL_MOD2);
        while let Some(b) = nc.next_byte(input) {
            h1 = ((u128::from(h1) * u128::from(ROLL_BASE1) + (u128::from(b) + 1)) % m1) as u64;
            h2 = ((u128::from(h2) * u128::from(ROLL_BASE2) + (u128::from(b) + 1)) % m2) as u64;
            len += 1;
        }
        debug_assert!(len > SMALL_NEEDLE_LIMIT);
        let pow1 = roll_pow_mod(ROLL_BASE1, len - 1, ROLL_MOD1);
        let pow2 = roll_pow_mod(ROLL_BASE2, len - 1, ROLL_MOD2);
        let lag = JsonDecodedBytePullCursor::new(raw_start, raw_end);
        let lead = lag.clone();
        Self {
            needle_start,
            needle_end,
            needle_len: len,
            needle_h1: h1,
            needle_h2: h2,
            pow1,
            pow2,
            repl,
            lead,
            lag,
            w1: 0,
            w2: 0,
            mode: RollingMode::InitWindow,
            utf8_partial: [0; 4],
            utf8_len: 0,
            pending_repl_pos: None,
        }
    }

    #[inline(always)]
    fn push_lag_byte(&mut self, b: u8, out: &mut String) {
        if self.utf8_len == 0 && b < 0x80 {
            out.push(b as char);
            return;
        }
        let idx = usize::from(self.utf8_len);
        self.utf8_partial[idx] = b;
        self.utf8_len += 1;
        let need = utf8_char_width(self.utf8_partial[0]);
        if self.utf8_len >= need {
            let slice = &self.utf8_partial[..usize::from(self.utf8_len)];
            match std::str::from_utf8(slice) {
                Ok(s) => out.push_str(s),
                Err(_) => out.push('\u{FFFD}'),
            }
            self.utf8_len = 0;
        }
    }

    fn verify_match(&self, input: &str, budget: &VerifyBudget) -> StoreResult<bool> {
        let mut hay = self.lag.clone();
        let mut ndl = JsonDecodedBytePullCursor::new(self.needle_start, self.needle_end);
        let mut remaining = self.needle_len;
        while remaining > 0 {
            let chunk = remaining.min(64);
            budget.spend(chunk)?;
            for _ in 0..chunk {
                if hay.next_byte(input) != ndl.next_byte(input) {
                    return Ok(false);
                }
            }
            remaining -= chunk;
        }
        Ok(true)
    }

    fn emit_repl(&mut self, out: &mut String, start_len: usize, max: usize) {
        let rpos = self.pending_repl_pos.unwrap_or(0);
        if rpos >= self.repl.len() {
            self.pending_repl_pos = None;
            return;
        }
        let rest = &self.repl[rpos..];
        let avail = max.saturating_sub(out.len().saturating_sub(start_len));
        if rest.len() <= avail {
            out.push_str(rest);
            self.pending_repl_pos = None;
            return;
        }
        let mut take = avail;
        while take > 0 && !rest.is_char_boundary(take) {
            take -= 1;
        }
        if take == 0
            && out.len() == start_len
            && let Some(ch) = rest.chars().next()
        {
            take = ch.len_utf8();
        }
        out.push_str(&rest[..take]);
        let next = rpos + take;
        self.pending_repl_pos = (next < self.repl.len()).then_some(next);
    }
}

impl PullSource for RollingReplacePullSource {
    fn fill(
        &mut self,
        input: &str,
        budget: &VerifyBudget,
        out: &mut String,
        max: usize,
    ) -> StoreResult<bool> {
        let start_len = out.len();
        if self.pending_repl_pos.is_some() {
            self.emit_repl(out, start_len, max);
            if self.pending_repl_pos.is_some() || out.len().saturating_sub(start_len) >= max {
                return Ok(out.len() > start_len);
            }
        }

        while out.len().saturating_sub(start_len) < max || self.utf8_len > 0 {
            match self.mode {
                RollingMode::Done => break,
                RollingMode::DrainTail => {
                    while out.len().saturating_sub(start_len) < max || self.utf8_len > 0 {
                        if self.utf8_len == 0 && self.lag.buf_pos < self.lag.buf.len() {
                            let rest = &self.lag.buf[self.lag.buf_pos..];
                            let avail = max.saturating_sub(out.len().saturating_sub(start_len));
                            if avail == 0 {
                                break;
                            }
                            let mut take = avail.min(rest.len());
                            while take > 0 && !rest.is_char_boundary(take) {
                                take -= 1;
                            }
                            if take == 0
                                && let Some(ch) = rest.chars().next()
                            {
                                take = ch.len_utf8();
                            }
                            out.push_str(&rest[..take]);
                            self.lag.buf_pos += take;
                            continue;
                        }
                        match self.lag.next_byte(input) {
                            Some(b) => self.push_lag_byte(b, out),
                            None => {
                                self.mode = RollingMode::Done;
                                break;
                            }
                        }
                    }
                    break;
                }
                RollingMode::InitWindow => {
                    self.lead = self.lag.clone();
                    let (mut h1, mut h2) = (0u64, 0u64);
                    let m1 = u128::from(ROLL_MOD1);
                    let m2 = u128::from(ROLL_MOD2);
                    let mut filled = 0usize;
                    while filled < self.needle_len {
                        match self.lead.next_byte(input) {
                            Some(b) => {
                                h1 = ((u128::from(h1) * u128::from(ROLL_BASE1)
                                    + (u128::from(b) + 1))
                                    % m1) as u64;
                                h2 = ((u128::from(h2) * u128::from(ROLL_BASE2)
                                    + (u128::from(b) + 1))
                                    % m2) as u64;
                                filled += 1;
                            }
                            None => {
                                self.mode = RollingMode::DrainTail;
                                break;
                            }
                        }
                    }
                    if self.mode == RollingMode::InitWindow {
                        self.w1 = h1;
                        self.w2 = h2;
                        self.mode = RollingMode::Ready;
                    }
                }
                RollingMode::Ready => {
                    if self.w1 == self.needle_h1
                        && self.w2 == self.needle_h2
                        && self.verify_match(input, budget)?
                    {
                        debug_assert_eq!(self.utf8_len, 0);
                        self.lag = self.lead.clone();
                        self.mode = RollingMode::InitWindow;
                        self.pending_repl_pos = Some(0);
                        self.emit_repl(out, start_len, max);
                        if self.pending_repl_pos.is_some() {
                            break;
                        }
                        continue;
                    }
                    let Some(out_b) = self.lag.next_byte(input) else {
                        self.mode = RollingMode::Done;
                        break;
                    };
                    self.push_lag_byte(out_b, out);
                    match self.lead.next_byte(input) {
                        Some(in_b) => {
                            self.w1 = roll_step(
                                self.w1,
                                out_b,
                                in_b,
                                self.pow1,
                                ROLL_BASE1,
                                ROLL_MOD1,
                            );
                            self.w2 = roll_step(
                                self.w2,
                                out_b,
                                in_b,
                                self.pow2,
                                ROLL_BASE2,
                                ROLL_MOD2,
                            );
                        }
                        None => {
                            self.mode = RollingMode::DrainTail;
                        }
                    }
                }
            }
        }
        Ok(out.len() > start_len)
    }
}

#[derive(Clone)]
enum JsonStringPullSource {
    Raw(JsonInnerPullSource),
    SmallReplace(SmallReplacePullSource),
    RollingReplace(RollingReplacePullSource),
}

impl PullSource for JsonStringPullSource {
    fn fill(
        &mut self,
        input: &str,
        budget: &VerifyBudget,
        out: &mut String,
        max: usize,
    ) -> StoreResult<bool> {
        match self {
            Self::Raw(s) => s.fill(input, budget, out, max),
            Self::SmallReplace(s) => s.fill(input, budget, out, max),
            Self::RollingReplace(s) => s.fill(input, budget, out, max),
        }
    }
}

// ---- Active Streaming String Emitter ------------------------------------------------------------------------

enum ActiveStringStream {
    OwnedJsonString {
        text: String,
        pos: usize,
        need_open: bool,
        need_close: bool,
        esc_buf: [u8; 6],
        esc_len: u8,
        esc_pos: u8,
    },
    NormalizedJsonString {
        raw_start: usize,
        raw_end: usize,
        raw_pos: usize,
        chunk_buf: String,
        chunk_pos: usize,
        need_open: bool,
        need_close: bool,
        esc_buf: [u8; 6],
        esc_len: u8,
        esc_pos: u8,
    },
    HookOnlySource {
        src: Box<JsonStringPullSource>,
        chunk_buf: String,
        chunk_pos: usize,
        src_eof: bool,
        need_open: bool,
        need_close: bool,
        esc_buf: [u8; 6],
        esc_len: u8,
        esc_pos: u8,
    },
    ScrubJsonSource {
        state: Box<WindowScrubState<JsonStringPullSource>>,
        need_open: bool,
        need_close: bool,
    },
}

impl ActiveStringStream {
    fn owned_json_string(text: String) -> Self {
        Self::OwnedJsonString {
            text,
            pos: 0,
            need_open: true,
            need_close: true,
            esc_buf: [0; 6],
            esc_len: 0,
            esc_pos: 0,
        }
    }

    fn normalized_json(raw_start: usize, raw_end: usize) -> Self {
        Self::NormalizedJsonString {
            raw_start,
            raw_end,
            raw_pos: 0,
            chunk_buf: String::new(),
            chunk_pos: 0,
            need_open: true,
            need_close: true,
            esc_buf: [0; 6],
            esc_len: 0,
            esc_pos: 0,
        }
    }

    fn hook_only_source(src: JsonStringPullSource) -> Self {
        Self::HookOnlySource {
            src: Box::new(src),
            chunk_buf: String::new(),
            chunk_pos: 0,
            src_eof: false,
            need_open: true,
            need_close: true,
            esc_buf: [0; 6],
            esc_len: 0,
            esc_pos: 0,
        }
    }

    fn scrub_json_source(src: JsonStringPullSource) -> Self {
        Self::ScrubJsonSource {
            state: Box::new(WindowScrubState::new(src)),
            need_open: true,
            need_close: true,
        }
    }

    /// Pulls JSON bytes into `out` up to `max_bytes`. Returns `Ok(true)` once completely emitted.
    fn pull(
        &mut self,
        line: &str,
        known: Option<&Known>,
        budget: &VerifyBudget,
        out: &mut Vec<u8>,
        max_bytes: usize,
    ) -> StoreResult<bool> {
        match self {
            Self::OwnedJsonString {
                text,
                pos,
                need_open,
                need_close,
                esc_buf,
                esc_len,
                esc_pos,
            } => {
                if *need_open && out.len() < max_bytes {
                    out.push(b'"');
                    *need_open = false;
                }
                if !*need_open && out.len() < max_bytes {
                    let bytes = text.as_bytes();
                    push_json_escaped_bytes(
                        bytes,
                        pos,
                        bytes.len(),
                        out,
                        max_bytes,
                        esc_buf,
                        esc_len,
                        esc_pos,
                    );
                }
                let body_done = !*need_open && *pos >= text.len() && *esc_pos >= *esc_len;
                if body_done && *need_close && out.len() < max_bytes {
                    out.push(b'"');
                    *need_close = false;
                }
                Ok(body_done && !*need_close)
            }
            Self::NormalizedJsonString {
                raw_start,
                raw_end,
                raw_pos,
                chunk_buf,
                chunk_pos,
                need_open,
                need_close,
                esc_buf,
                esc_len,
                esc_pos,
            } => {
                if *need_open && out.len() < max_bytes {
                    out.push(b'"');
                    *need_open = false;
                }
                let raw_inner = &line.as_bytes()[*raw_start..*raw_end];
                while !*need_open && out.len() < max_bytes {
                    if *chunk_pos < chunk_buf.len() || *esc_pos < *esc_len {
                        let cb = chunk_buf.as_bytes();
                        push_json_escaped_bytes(
                            cb,
                            chunk_pos,
                            cb.len(),
                            out,
                            max_bytes,
                            esc_buf,
                            esc_len,
                            esc_pos,
                        );
                        if *chunk_pos >= cb.len() && *esc_pos >= *esc_len {
                            chunk_buf.clear();
                            *chunk_pos = 0;
                        }
                        continue;
                    }
                    if *raw_pos >= raw_inner.len() {
                        break;
                    }
                    chunk_buf.clear();
                    *chunk_pos = 0;
                    decode_json_string_chunk(
                        raw_inner,
                        raw_pos,
                        chunk_buf,
                        STREAM_STRING_WINDOW_BYTES,
                    );
                }
                let body_done = !*need_open
                    && *raw_pos >= raw_inner.len()
                    && *chunk_pos >= chunk_buf.len()
                    && *esc_pos >= *esc_len;
                if body_done && *need_close && out.len() < max_bytes {
                    out.push(b'"');
                    *need_close = false;
                }
                Ok(body_done && !*need_close)
            }
            Self::HookOnlySource {
                src,
                chunk_buf,
                chunk_pos,
                src_eof,
                need_open,
                need_close,
                esc_buf,
                esc_len,
                esc_pos,
            } => {
                if *need_open && out.len() < max_bytes {
                    out.push(b'"');
                    *need_open = false;
                }
                while !*need_open && out.len() < max_bytes {
                    if *chunk_pos < chunk_buf.len() || *esc_pos < *esc_len {
                        let cb = chunk_buf.as_bytes();
                        push_json_escaped_bytes(
                            cb,
                            chunk_pos,
                            cb.len(),
                            out,
                            max_bytes,
                            esc_buf,
                            esc_len,
                            esc_pos,
                        );
                        if *chunk_pos >= cb.len() && *esc_pos >= *esc_len {
                            chunk_buf.clear();
                            *chunk_pos = 0;
                        }
                        continue;
                    }
                    if *src_eof {
                        break;
                    }
                    chunk_buf.clear();
                    *chunk_pos = 0;
                    if !src.fill(line, budget, chunk_buf, STREAM_STRING_WINDOW_BYTES)? {
                        *src_eof = true;
                        break;
                    }
                }
                let body_done = !*need_open
                    && *src_eof
                    && *chunk_pos >= chunk_buf.len()
                    && *esc_pos >= *esc_len;
                if body_done && *need_close && out.len() < max_bytes {
                    out.push(b'"');
                    *need_close = false;
                }
                Ok(body_done && !*need_close)
            }
            Self::ScrubJsonSource {
                state,
                need_open,
                need_close,
            } => {
                let Some(known) = known else {
                    return Err(StoreError::InvalidInput(
                        "ScrubJsonSource requires Scope".into(),
                    ));
                };
                if *need_open && out.len() < max_bytes {
                    out.push(b'"');
                    *need_open = false;
                }
                if !*need_open && !state.is_done() && out.len() < max_bytes {
                    let _ = state.pull_json_escaped(line, known, budget, out, max_bytes)?;
                }
                let body_done = !*need_open && state.is_done();
                if body_done && *need_close && out.len() < max_bytes {
                    out.push(b'"');
                    *need_close = false;
                }
                Ok(body_done && !*need_close)
            }
        }
    }
}

// ---- JsonScrubCursor<H> -------------------------------------------------------------------------------------

enum CursorFrame<S> {
    Object {
        state: S,
        is_image: bool,
        content_mode: bool,
        first_field: bool,
        key_idx: usize,
        renamed_keys: Option<Vec<String>>,
    },
    Array {
        state: S,
        key_span: Option<(usize, usize)>,
        is_image: bool,
        content_mode: bool,
        replace_sub: Option<(usize, usize, &'static str)>,
        first_elem: bool,
    },
    /// Emits `&line.as_bytes()[start..end]` directly in `<= max_bytes` slices without buffering
    /// (used for `image && key == "data"`, `data:image/` URLs, and unmodified raw JSON tokens).
    RawSlice {
        start: usize,
        end: usize,
    },
    /// Emits a small static/borrowed literal slice (`":"`, `ReplaceLiteral`, etc.) in `<= max_bytes` chunks.
    Literal {
        bytes: Cow<'static, [u8]>,
        pos: usize,
    },
}

struct PendingCursorValue<S> {
    key_span: Option<(usize, usize)>,
    is_image: bool,
    content_mode: bool,
    replace_sub: Option<(usize, usize, &'static str)>,
    state: S,
}

struct ValidJsonCursorState<S> {
    scrub_secrets: bool,
    pos: usize,
    budget_remaining: usize,
    image_objs: Vec<usize>,
    any_redacted_key_in_line: bool,
    collision_objs: Vec<usize>,
    stack: Vec<CursorFrame<S>>,
    cur_val: Option<PendingCursorValue<S>>,
    active_stream: Option<ActiveStringStream>,
    pending_bytes: Vec<u8>,
    pending_pos: usize,
    key_buf: String,
    scratch: String,
    done: bool,
}

enum JsonCursorMode<S> {
    ValidJson(Box<ValidJsonCursorState<S>>),
    InvalidJson(PlainTextJsonEscapeCursor),
    StaticLiteral {
        bytes: Cow<'static, [u8]>,
        pos: usize,
    },
}

/// Non-self-referential pull-based JSON streaming redactor driving a pure zero-`Write`
/// [`JsonStreamHook`] element-by-element and window-by-window in bounded `<= max_bytes` chunks.
///
/// Invalid JSON lines cleanly delegate internally to [`PlainTextJsonEscapeCursor`] (`wrap_quotes: true`).
pub struct JsonScrubCursor<H: JsonStreamHook> {
    mode: JsonCursorMode<H::ObjState>,
}

impl<H: JsonStreamHook> JsonScrubCursor<H> {
    /// Initializes a pull-based JSON scrub cursor for `line`.
    ///
    /// When `scrub_secrets == true`:
    /// - Validates `scope.known.check_limit()?` immediately.
    /// - Runs single-pass JSON validation + `image_objs` collection (`MAX_STACK = 1024`).
    /// - Runs `scan_redacted_key_objects` enforcing `MAX_KEY_RENAME_BYTES (2 MiB)`,
    ///   `collision_objs.len() <= 65_536`, and `planned_rename_scan <= 8 * line.len() + 1 MiB`
    ///   **before byte 0 is emitted**, failing closed with [`StoreError::ScopeLimitExceeded`].
    ///
    /// Invalid JSON lines cleanly delegate to [`PlainTextJsonEscapeCursor::for_raw_line`].
    pub fn new(
        line: &str,
        scope: &Scope<'_>,
        hook: &H,
        scrub_secrets: bool,
    ) -> StoreResult<Self> {
        Self::new_opt(line, Some(scope), hook, scrub_secrets)
    }

    /// Initializes a `hook_only` (`scrub_secrets = false`) cursor requiring no [`Scope`].
    pub fn new_hook_only(line: &str, hook: &H) -> StoreResult<Self> {
        Self::new_opt(line, None, hook, false)
    }

    fn new_opt(
        line: &str,
        scope: Option<&Scope<'_>>,
        hook: &H,
        scrub_secrets: bool,
    ) -> StoreResult<Self> {
        let known = if scrub_secrets {
            let Some(scope) = scope else {
                return Err(StoreError::InvalidInput(
                    "JsonScrubCursor requires Scope when scrub_secrets is true".into(),
                ));
            };
            scope.known.check_limit()?;
            Some(&scope.known)
        } else {
            None
        };

        let Some(image_objs) = validate_and_collect_image_objs(line) else {
            if let Some(bytes) = hook.on_invalid_json(line) {
                return Ok(Self {
                    mode: JsonCursorMode::StaticLiteral { bytes, pos: 0 },
                });
            }
            return Ok(Self {
                mode: JsonCursorMode::InvalidJson(PlainTextJsonEscapeCursor::for_raw_line(
                    scrub_secrets,
                )),
            });
        };

        let bytes = line.as_bytes();
        let mut pos = 0usize;
        json_blanks(line, &mut pos);
        if bytes.get(pos) != Some(&b'{')
            && let Some(replacement) = hook.on_non_object_root(line)
        {
            return Ok(Self {
                mode: JsonCursorMode::StaticLiteral {
                    bytes: replacement,
                    pos: 0,
                },
            });
        }

        let budget = VerifyBudget::new(line.len().saturating_mul(4).saturating_add(65_536));
        let key_plan = match known {
            Some(k) => scan_redacted_key_objects(line, hook, k, &budget)?,
            None => KeyScanPlan {
                any_redacted_key_in_line: false,
                collision_objs: Vec::new(),
            },
        };

        let root_cm = hook.root_content_mode();
        let root_state = if bytes.get(pos) == Some(&b'{') {
            hook.root_state(line, pos)
        } else {
            H::ObjState::default()
        };

        Ok(Self {
            mode: JsonCursorMode::ValidJson(Box::new(ValidJsonCursorState {
                scrub_secrets,
                pos,
                budget_remaining: budget.remaining(),
                image_objs,
                any_redacted_key_in_line: key_plan.any_redacted_key_in_line,
                collision_objs: key_plan.collision_objs,
                stack: Vec::new(),
                cur_val: Some(PendingCursorValue {
                    key_span: None,
                    is_image: false,
                    content_mode: root_cm,
                    replace_sub: None,
                    state: root_state,
                }),
                active_stream: None,
                pending_bytes: Vec::new(),
                pending_pos: 0,
                key_buf: String::new(),
                scratch: String::new(),
                done: false,
            })),
        })
    }

    /// Pulls the next `<= max_bytes` chunk of redacted JSON bytes, or `Ok(None)` once exhausted.
    pub fn next_chunk(
        &mut self,
        line: &str,
        scope: &Scope<'_>,
        hook: &H,
        max_bytes: usize,
    ) -> StoreResult<Option<Vec<u8>>> {
        self.next_chunk_opt(line, Some(scope), hook, max_bytes)
    }

    /// Hook-only convenience poll (`scrub_secrets == false`) requiring no [`Scope`].
    pub fn next_chunk_hook_only(
        &mut self,
        line: &str,
        hook: &H,
        max_bytes: usize,
    ) -> StoreResult<Option<Vec<u8>>> {
        self.next_chunk_opt(line, None, hook, max_bytes)
    }

    /// Pulls the next `<= max_bytes` chunk with an optional [`Scope`] (required when
    /// `scrub_secrets == true`).
    pub fn next_chunk_opt(
        &mut self,
        line: &str,
        scope: Option<&Scope<'_>>,
        hook: &H,
        max_bytes: usize,
    ) -> StoreResult<Option<Vec<u8>>> {
        match &mut self.mode {
            JsonCursorMode::InvalidJson(cursor) => cursor.next_chunk_opt(line, scope, max_bytes),
            JsonCursorMode::StaticLiteral { bytes, pos } => {
                let max_bytes = max_bytes.max(1);
                if *pos >= bytes.len() {
                    return Ok(None);
                }
                let end = (*pos).saturating_add(max_bytes).min(bytes.len());
                let chunk = bytes[*pos..end].to_vec();
                *pos = end;
                Ok(Some(chunk))
            }
            JsonCursorMode::ValidJson(st) => st.next_chunk(line, scope, hook, max_bytes),
        }
    }
}

impl<S: Default> ValidJsonCursorState<S> {
    fn fail_closed(&mut self) {
        self.done = true;
        self.cur_val = None;
        self.active_stream = None;
        self.stack.clear();
        self.pending_bytes.clear();
        self.pending_pos = 0;
    }

    fn next_chunk<H: JsonStreamHook<ObjState = S>>(
        &mut self,
        line: &str,
        scope: Option<&Scope<'_>>,
        hook: &H,
        max_bytes: usize,
    ) -> StoreResult<Option<Vec<u8>>> {
        if self.done {
            return Ok(None);
        }
        let max_bytes = max_bytes.max(1);
        let known = if self.scrub_secrets {
            let Some(scope) = scope else {
                self.fail_closed();
                return Err(StoreError::InvalidInput(
                    "JsonScrubCursor requires Scope when scrub_secrets is true".into(),
                ));
            };
            Some(&scope.known)
        } else {
            None
        };

        let budget = VerifyBudget::new(self.budget_remaining);
        let bytes = line.as_bytes();
        let cap = max_bytes.min(line.len().saturating_add(64).max(64));
        let mut out = Vec::with_capacity(cap);

        let res = self.fill_chunk(line, bytes, known, hook, &budget, &mut out, max_bytes);
        self.budget_remaining = budget.remaining();
        match res {
            Ok(()) => {
                if out.is_empty() {
                    self.done = true;
                    Ok(None)
                } else {
                    Ok(Some(out))
                }
            }
            Err(err) => {
                self.fail_closed();
                Err(err)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn fill_chunk<H: JsonStreamHook<ObjState = S>>(
        &mut self,
        line: &str,
        bytes: &[u8],
        known: Option<&Known>,
        hook: &H,
        budget: &VerifyBudget,
        out: &mut Vec<u8>,
        max_bytes: usize,
    ) -> StoreResult<()> {
        while out.len() < max_bytes {
            // 1. Drain small pending bytes (punctuation, small literals/keys).
            if self.pending_pos < self.pending_bytes.len() {
                let avail = max_bytes - out.len();
                let rem = self.pending_bytes.len() - self.pending_pos;
                let take = avail.min(rem);
                out.extend_from_slice(
                    &self.pending_bytes[self.pending_pos..self.pending_pos + take],
                );
                self.pending_pos += take;
                if self.pending_pos >= self.pending_bytes.len() {
                    self.pending_bytes.clear();
                    self.pending_pos = 0;
                }
                continue;
            }

            // 2. Drain active streaming string/key emitter.
            if let Some(mut stream) = self.active_stream.take() {
                let finished = stream.pull(line, known, budget, out, max_bytes)?;
                if !finished {
                    self.active_stream = Some(stream);
                    break;
                }
                continue;
            }

            // 3. Drain top-of-stack leaf emission frames (`RawSlice` / `Literal`) before `cur_val`.
            match self.stack.last_mut() {
                Some(CursorFrame::RawSlice { start, end }) => {
                    let avail = max_bytes - out.len();
                    let rem = *end - *start;
                    let take = avail.min(rem);
                    out.extend_from_slice(&bytes[*start..*start + take]);
                    *start += take;
                    if *start >= *end {
                        self.stack.pop();
                    }
                    continue;
                }
                Some(CursorFrame::Literal {
                    bytes: lit,
                    pos: lpos,
                }) => {
                    let avail = max_bytes - out.len();
                    let rem = lit.len() - *lpos;
                    let take = avail.min(rem);
                    out.extend_from_slice(&lit[*lpos..*lpos + take]);
                    *lpos += take;
                    if *lpos >= lit.len() {
                        self.stack.pop();
                    }
                    continue;
                }
                _ => {}
            }

            // 4. Process pending JSON value.
            if let Some(pending) = self.cur_val.take() {
                json_blanks(line, &mut self.pos);
                let Some(&first) = bytes.get(self.pos) else {
                    self.done = true;
                    break;
                };
                match first {
                    b'"' => {
                        let start = self.pos;
                        let end = json_end(line, start);
                        self.pos = end;
                        self.schedule_json_string_value(
                            line,
                            bytes,
                            start,
                            end,
                            pending.key_span,
                            pending.is_image,
                            pending.content_mode,
                            pending.replace_sub,
                            known,
                        )?;
                    }
                    b'{' => {
                        let obj_start = self.pos;
                        let is_img = self.image_objs.binary_search(&obj_start).is_ok();
                        let renamed_keys = match known {
                            Some(k)
                                if pending.content_mode
                                    && self.collision_objs.binary_search(&obj_start).is_ok() =>
                            {
                                Some(plan_object_key_renames(line, obj_start, k, budget)?)
                            }
                            _ => None,
                        };
                        self.pos += 1;
                        self.pending_bytes.push(b'{');
                        let mut first_field = true;
                        if let Some(prefix) = hook.on_object_start(&pending.state)
                            && !prefix.is_empty()
                        {
                            self.pending_bytes.extend_from_slice(&prefix);
                            first_field = false;
                        }
                        self.stack.push(CursorFrame::Object {
                            state: pending.state,
                            is_image: is_img,
                            content_mode: pending.content_mode,
                            first_field,
                            key_idx: 0,
                            renamed_keys,
                        });
                    }
                    b'[' => {
                        self.pos += 1;
                        self.pending_bytes.push(b'[');
                        self.stack.push(CursorFrame::Array {
                            state: pending.state,
                            key_span: pending.key_span,
                            is_image: pending.is_image,
                            content_mode: pending.content_mode,
                            replace_sub: pending.replace_sub,
                            first_elem: true,
                        });
                    }
                    _ => {
                        let start = self.pos;
                        while bytes
                            .get(self.pos)
                            .is_some_and(|c| !b",]} \t\r\n".contains(c))
                        {
                            self.pos += 1;
                        }
                        if self.pos - start <= SMALL_PENDING_TOKEN_LIMIT {
                            self.pending_bytes.extend_from_slice(&bytes[start..self.pos]);
                        } else {
                            self.stack.push(CursorFrame::RawSlice {
                                start,
                                end: self.pos,
                            });
                        }
                    }
                }
                continue;
            }

            // 5. Advance top container frame (`Object` or `Array`).
            enum ContainerStep<S> {
                Done,
                Continue,
                EmitKeyAndLiteral {
                    comma: bool,
                    k_start: usize,
                    k_end: usize,
                    renamed_key: Option<String>,
                    content_mode: bool,
                    lit: Cow<'static, [u8]>,
                },
                EmitKeyAndRecurse {
                    comma: bool,
                    k_start: usize,
                    k_end: usize,
                    renamed_key: Option<String>,
                    content_mode: bool,
                    pending: PendingCursorValue<S>,
                },
            }

            let step = match self.stack.last_mut() {
                None => ContainerStep::Done,
                Some(CursorFrame::Object {
                    state,
                    is_image,
                    content_mode,
                    first_field,
                    key_idx,
                    renamed_keys,
                }) => {
                    json_blanks(line, &mut self.pos);
                    match bytes.get(self.pos) {
                        Some(&b'}') => {
                            self.pos += 1;
                            if let Some(tail) = hook.on_object_end(state, *first_field)
                                && !tail.is_empty()
                            {
                                if !*first_field && !tail.starts_with(b",") {
                                    self.pending_bytes.push(b',');
                                }
                                self.pending_bytes.extend_from_slice(&tail);
                            }
                            self.pending_bytes.push(b'}');
                            self.stack.pop();
                            ContainerStep::Continue
                        }
                        Some(&b',') => {
                            self.pos += 1;
                            ContainerStep::Continue
                        }
                        Some(&b'"') => {
                            let k_start = self.pos;
                            let k_end = json_end(line, k_start);
                            self.pos = k_end;
                            json_blanks(line, &mut self.pos);
                            if bytes.get(self.pos) != Some(&b':') {
                                self.pending_bytes.push(b'}');
                                self.stack.pop();
                                ContainerStep::Continue
                            } else {
                                self.pos += 1;
                                json_blanks(line, &mut self.pos);
                                let val_start = self.pos;
                                let (key_str, _) = decode_key_prefix(
                                    line,
                                    Some((k_start, k_end)),
                                    &mut self.key_buf,
                                );
                                let action = hook.on_field(state, key_str, line, val_start);
                                let cur_key_idx = *key_idx;
                                *key_idx += 1;
                                let obj_cm = *content_mode;
                                let obj_img = *is_image;

                                match action {
                                    FieldAction::OmitField => {
                                        skip_json_value(line, &mut self.pos);
                                        ContainerStep::Continue
                                    }
                                    FieldAction::ReplaceLiteral(lit) => {
                                        let comma = !*first_field;
                                        *first_field = false;
                                        let renamed_key = renamed_keys
                                            .as_mut()
                                            .map(|names| std::mem::take(&mut names[cur_key_idx]));
                                        skip_json_value(line, &mut self.pos);
                                        ContainerStep::EmitKeyAndLiteral {
                                            comma,
                                            k_start,
                                            k_end,
                                            renamed_key,
                                            content_mode: obj_cm,
                                            lit,
                                        }
                                    }
                                    FieldAction::Recurse {
                                        replace_sub,
                                        content_mode: child_cm,
                                        child_state,
                                    } => {
                                        let comma = !*first_field;
                                        *first_field = false;
                                        let renamed_key = renamed_keys
                                            .as_mut()
                                            .map(|names| std::mem::take(&mut names[cur_key_idx]));
                                        ContainerStep::EmitKeyAndRecurse {
                                            comma,
                                            k_start,
                                            k_end,
                                            renamed_key,
                                            content_mode: obj_cm,
                                            pending: PendingCursorValue {
                                                key_span: Some((k_start, k_end)),
                                                is_image: obj_img,
                                                content_mode: child_cm,
                                                replace_sub,
                                                state: child_state,
                                            },
                                        }
                                    }
                                }
                            }
                        }
                        _ => {
                            self.pending_bytes.push(b'}');
                            self.stack.pop();
                            ContainerStep::Continue
                        }
                    }
                }
                Some(CursorFrame::Array {
                    state,
                    key_span,
                    is_image,
                    content_mode,
                    replace_sub,
                    first_elem,
                }) => {
                    json_blanks(line, &mut self.pos);
                    match bytes.get(self.pos) {
                        Some(&b']') => {
                            self.pos += 1;
                            self.pending_bytes.push(b']');
                            self.stack.pop();
                            ContainerStep::Continue
                        }
                        Some(&b',') => {
                            self.pos += 1;
                            ContainerStep::Continue
                        }
                        None => {
                            self.pending_bytes.push(b']');
                            self.stack.pop();
                            ContainerStep::Continue
                        }
                        _ => {
                            let elem_start = self.pos;
                            match hook.on_array_element(state, line, elem_start) {
                                ArrayElementAction::Skip => {
                                    skip_json_value(line, &mut self.pos);
                                }
                                ArrayElementAction::Recurse(elem_state) => {
                                    if !*first_elem {
                                        self.pending_bytes.push(b',');
                                    }
                                    *first_elem = false;
                                    self.cur_val = Some(PendingCursorValue {
                                        key_span: *key_span,
                                        is_image: *is_image,
                                        content_mode: *content_mode,
                                        replace_sub: *replace_sub,
                                        state: elem_state,
                                    });
                                }
                            }
                            ContainerStep::Continue
                        }
                    }
                }
                Some(CursorFrame::RawSlice { .. } | CursorFrame::Literal { .. }) => {
                    unreachable!("leaf emission frames handled in step 3")
                }
            };

            match step {
                ContainerStep::Done => {
                    self.done = true;
                    break;
                }
                ContainerStep::Continue => {}
                ContainerStep::EmitKeyAndLiteral {
                    comma,
                    k_start,
                    k_end,
                    renamed_key,
                    content_mode,
                    lit,
                } => {
                    if comma {
                        self.pending_bytes.push(b',');
                    }
                    let fast_inline = self.try_inline_small_key(
                        line,
                        bytes,
                        k_start,
                        k_end,
                        renamed_key.as_deref(),
                        content_mode,
                        known,
                    )?;
                    if fast_inline {
                        self.pending_bytes.push(b':');
                        self.pending_bytes.extend_from_slice(&lit);
                    } else {
                        if !lit.is_empty() {
                            self.stack.push(CursorFrame::Literal { bytes: lit, pos: 0 });
                        }
                        self.stack.push(CursorFrame::Literal {
                            bytes: Cow::Borrowed(b":"),
                            pos: 0,
                        });
                        self.schedule_object_key(
                            line,
                            bytes,
                            k_start,
                            k_end,
                            renamed_key,
                            content_mode,
                            known,
                        );
                    }
                }
                ContainerStep::EmitKeyAndRecurse {
                    comma,
                    k_start,
                    k_end,
                    renamed_key,
                    content_mode,
                    pending,
                } => {
                    if comma {
                        self.pending_bytes.push(b',');
                    }
                    let fast_inline = self.try_inline_small_key(
                        line,
                        bytes,
                        k_start,
                        k_end,
                        renamed_key.as_deref(),
                        content_mode,
                        known,
                    )?;
                    if fast_inline {
                        self.pending_bytes.push(b':');
                    } else {
                        self.stack.push(CursorFrame::Literal {
                            bytes: Cow::Borrowed(b":"),
                            pos: 0,
                        });
                        self.schedule_object_key(
                            line,
                            bytes,
                            k_start,
                            k_end,
                            renamed_key,
                            content_mode,
                            known,
                        );
                    }
                    self.cur_val = Some(pending);
                }
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn try_inline_small_key(
        &mut self,
        line: &str,
        bytes: &[u8],
        k_start: usize,
        k_end: usize,
        renamed_key: Option<&str>,
        content_mode: bool,
        known: Option<&Known>,
    ) -> StoreResult<bool> {
        if let Some(name) = renamed_key {
            if name.len() <= SMALL_PENDING_TOKEN_LIMIT {
                write_json_quoted(name, &mut self.pending_bytes)?;
                return Ok(true);
            }
            return Ok(false);
        }
        let raw_token = &bytes[k_start..k_end];
        if raw_token.len() > SMALL_PENDING_TOKEN_LIMIT {
            return Ok(false);
        }
        let k_raw = &bytes[k_start + 1..k_end.saturating_sub(1)];
        let Some(known) = known.filter(|_| self.any_redacted_key_in_line && content_mode) else {
            if !has_lone_surrogate(k_raw) {
                self.pending_bytes.extend_from_slice(raw_token);
                return Ok(true);
            }
            return Ok(false);
        };
        let (key_str, key_truncated) =
            decode_key_prefix(line, Some((k_start, k_end)), &mut self.key_buf);
        if key_truncated {
            return Ok(false);
        }
        if key_str.len() >= 3 && known.may_change(key_str) {
            let mut dummy = known.scratch();
            let k_found = find(key_str, &mut dummy);
            if let Some(redacted) = apply(key_str, &k_found, known) {
                write_json_quoted(&redacted, &mut self.pending_bytes)?;
                return Ok(true);
            }
        }
        if has_lone_surrogate(k_raw) {
            write_json_quoted(key_str, &mut self.pending_bytes)?;
        } else {
            self.pending_bytes.extend_from_slice(raw_token);
        }
        Ok(true)
    }

    #[allow(clippy::too_many_arguments)]
    fn schedule_object_key(
        &mut self,
        line: &str,
        bytes: &[u8],
        k_start: usize,
        k_end: usize,
        renamed_key: Option<String>,
        content_mode: bool,
        known: Option<&Known>,
    ) {
        if let Some(name) = renamed_key {
            self.active_stream = Some(ActiveStringStream::owned_json_string(name));
            return;
        }
        let k_raw = &bytes[k_start + 1..k_end.saturating_sub(1)];
        let Some(known) = known.filter(|_| self.any_redacted_key_in_line && content_mode) else {
            if !has_lone_surrogate(k_raw) {
                self.stack.push(CursorFrame::RawSlice {
                    start: k_start,
                    end: k_end,
                });
            } else {
                self.active_stream = Some(ActiveStringStream::normalized_json(
                    k_start + 1,
                    k_end.saturating_sub(1),
                ));
            }
            return;
        };

        let (key_str, key_truncated) =
            decode_key_prefix(line, Some((k_start, k_end)), &mut self.key_buf);
        if !key_truncated {
            if key_str.len() >= 3 && known.may_change(key_str) {
                let mut dummy = known.scratch();
                let k_found = find(key_str, &mut dummy);
                if let Some(redacted) = apply(key_str, &k_found, known) {
                    self.active_stream = Some(ActiveStringStream::owned_json_string(redacted));
                    return;
                }
            }
            if has_lone_surrogate(k_raw) {
                self.active_stream =
                    Some(ActiveStringStream::owned_json_string(key_str.to_owned()));
            } else {
                self.stack.push(CursorFrame::RawSlice {
                    start: k_start,
                    end: k_end,
                });
            }
        } else {
            let src = JsonStringPullSource::Raw(JsonInnerPullSource::new(
                k_start + 1,
                k_end.saturating_sub(1),
            ));
            self.active_stream = Some(ActiveStringStream::scrub_json_source(src));
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn schedule_json_string_value(
        &mut self,
        line: &str,
        bytes: &[u8],
        start: usize,
        end: usize,
        key_span: Option<(usize, usize)>,
        is_image: bool,
        content_mode: bool,
        replace_sub: Option<(usize, usize, &'static str)>,
        known: Option<&Known>,
    ) -> StoreResult<()> {
        let raw_inner = &bytes[start + 1..end.saturating_sub(1)];
        let (key_str, key_truncated) = decode_key_prefix(line, key_span, &mut self.key_buf);

        let active_replace = replace_sub.and_then(|(svs, sve, repl)| {
            if bytes.get(svs) != Some(&b'"') || sve <= svs + 2 {
                return None;
            }
            let needle_raw = &bytes[svs + 1..sve - 1];
            let needle_len = if !needle_raw.contains(&b'\\') {
                needle_raw.len()
            } else {
                json_string_decoded_len(needle_raw)
            };
            (needle_len > 0).then_some((svs + 1, sve - 1, needle_len, repl))
        });

        // Strict `CursorFrame::RawSlice` path for `image && key == "data"` and `data:image/` URLs.
        if active_replace.is_none()
            && ((is_image && !key_truncated && key_str == "data")
                || (raw_inner.starts_with(b"data:image/")
                    && data_url(&line[start + 1..end.saturating_sub(1)])))
        {
            if !has_lone_surrogate(raw_inner) {
                self.stack.push(CursorFrame::RawSlice { start, end });
            } else {
                self.active_stream = Some(ActiveStringStream::normalized_json(
                    start + 1,
                    end.saturating_sub(1),
                ));
            }
            return Ok(());
        }

        // Hook-only mode (`scrub_secrets == false`).
        let Some(known) = known else {
            let Some((n_start, n_end, needle_len, repl)) = active_replace else {
                if !has_lone_surrogate(raw_inner) {
                    if end - start <= SMALL_PENDING_TOKEN_LIMIT {
                        self.pending_bytes.extend_from_slice(&bytes[start..end]);
                    } else {
                        self.stack.push(CursorFrame::RawSlice { start, end });
                    }
                } else {
                    self.active_stream = Some(ActiveStringStream::normalized_json(
                        start + 1,
                        end.saturating_sub(1),
                    ));
                }
                return Ok(());
            };
            let needle_raw = &bytes[n_start..n_end];
            if raw_inner.len() <= STREAM_SMALL_STRING_BYTES && needle_len <= SMALL_NEEDLE_LIMIT {
                self.scratch.clear();
                let mut p = 0usize;
                decode_json_string_chunk(raw_inner, &mut p, &mut self.scratch, usize::MAX);
                let mut needle_buf = String::with_capacity(needle_len);
                let mut np = 0usize;
                decode_json_string_chunk(needle_raw, &mut np, &mut needle_buf, usize::MAX);
                if self.scratch.contains(&needle_buf) {
                    let replaced = self.scratch.replace(&needle_buf, repl);
                    self.active_stream = Some(ActiveStringStream::owned_json_string(replaced));
                    return Ok(());
                }
                if has_lone_surrogate(raw_inner) {
                    self.active_stream = Some(ActiveStringStream::owned_json_string(
                        std::mem::take(&mut self.scratch),
                    ));
                } else if end - start <= SMALL_PENDING_TOKEN_LIMIT {
                    self.pending_bytes.extend_from_slice(&bytes[start..end]);
                } else {
                    self.stack.push(CursorFrame::RawSlice { start, end });
                }
                return Ok(());
            }
            let src = if needle_len <= SMALL_NEEDLE_LIMIT {
                let mut needle_buf = String::with_capacity(needle_len);
                let mut np = 0usize;
                decode_json_string_chunk(needle_raw, &mut np, &mut needle_buf, usize::MAX);
                JsonStringPullSource::SmallReplace(SmallReplacePullSource::new(
                    start + 1,
                    end.saturating_sub(1),
                    needle_buf,
                    repl,
                ))
            } else {
                JsonStringPullSource::RollingReplace(RollingReplacePullSource::new(
                    line,
                    start + 1,
                    end.saturating_sub(1),
                    n_start,
                    n_end,
                    repl,
                ))
            };
            self.active_stream = Some(ActiveStringStream::hook_only_source(src));
            return Ok(());
        };

        // Single-buffer small-string path (`<= 256 KiB` when needle `<= 32 KiB`).
        if raw_inner.len() <= STREAM_SMALL_STRING_BYTES
            && active_replace.is_none_or(|(_, _, nlen, _)| nlen <= SMALL_NEEDLE_LIMIT)
        {
            self.scratch.clear();
            let mut p = 0usize;
            decode_json_string_chunk(raw_inner, &mut p, &mut self.scratch, usize::MAX);
            let mut section_replaced = false;
            if let Some((n_start, n_end, needle_len, repl)) = active_replace {
                let needle_raw = &bytes[n_start..n_end];
                let mut needle_buf = String::with_capacity(needle_len);
                let mut np = 0usize;
                decode_json_string_chunk(needle_raw, &mut np, &mut needle_buf, usize::MAX);
                if self.scratch.contains(&needle_buf) {
                    self.scratch = self.scratch.replace(&needle_buf, repl);
                    section_replaced = true;
                }
            }
            if data_url(&self.scratch)
                || is_marker(&self.scratch)
                || (content_mode && !key_truncated && contextual_identifier(key_str, &self.scratch))
            {
                if section_replaced || has_lone_surrogate(raw_inner) {
                    self.active_stream = Some(ActiveStringStream::owned_json_string(
                        std::mem::take(&mut self.scratch),
                    ));
                } else if end - start <= SMALL_PENDING_TOKEN_LIMIT {
                    self.pending_bytes.extend_from_slice(&bytes[start..end]);
                } else {
                    self.stack.push(CursorFrame::RawSlice { start, end });
                }
                return Ok(());
            }
            let mut dummy = known.scratch();
            let found = find(&self.scratch, &mut dummy);
            if content_mode && !key_truncated && secret_field(key_str, &self.scratch) {
                if field_reference(&self.scratch) && !found.redacts() {
                    if section_replaced || has_lone_surrogate(raw_inner) {
                        self.active_stream = Some(ActiveStringStream::owned_json_string(
                            std::mem::take(&mut self.scratch),
                        ));
                    } else if end - start <= SMALL_PENDING_TOKEN_LIMIT {
                        self.pending_bytes.extend_from_slice(&bytes[start..end]);
                    } else {
                        self.stack.push(CursorFrame::RawSlice { start, end });
                    }
                    return Ok(());
                }
                self.pending_bytes.extend_from_slice(b"\"[REDACTED]\"");
                return Ok(());
            }
            if let Some(replaced) = apply(&self.scratch, &found, known) {
                if replaced.len() <= SMALL_PENDING_TOKEN_LIMIT {
                    write_json_quoted(&replaced, &mut self.pending_bytes)?;
                } else {
                    self.active_stream = Some(ActiveStringStream::owned_json_string(replaced));
                }
            } else if section_replaced || has_lone_surrogate(raw_inner) {
                self.active_stream = Some(ActiveStringStream::owned_json_string(std::mem::take(
                    &mut self.scratch,
                )));
            } else if end - start <= SMALL_PENDING_TOKEN_LIMIT {
                self.pending_bytes.extend_from_slice(&bytes[start..end]);
            } else {
                self.stack.push(CursorFrame::RawSlice { start, end });
            }
            return Ok(());
        }

        // Streaming path (`raw_inner > 256 KiB` OR `decoded_needle_len > 32 KiB`).
        if content_mode
            && !key_truncated
            && raw_inner.len() > STREAM_SMALL_STRING_BYTES
            && secret_name(key_str)
            && !key_str.eq_ignore_ascii_case("key")
        {
            self.pending_bytes.extend_from_slice(b"\"[REDACTED]\"");
            return Ok(());
        }

        let src = match active_replace {
            None => JsonStringPullSource::Raw(JsonInnerPullSource::new(
                start + 1,
                end.saturating_sub(1),
            )),
            Some((n_start, n_end, needle_len, repl)) if needle_len <= SMALL_NEEDLE_LIMIT => {
                let needle_raw = &bytes[n_start..n_end];
                let mut needle_buf = String::with_capacity(needle_len);
                let mut np = 0usize;
                decode_json_string_chunk(needle_raw, &mut np, &mut needle_buf, usize::MAX);
                JsonStringPullSource::SmallReplace(SmallReplacePullSource::new(
                    start + 1,
                    end.saturating_sub(1),
                    needle_buf,
                    repl,
                ))
            }
            Some((n_start, n_end, _, repl)) => {
                JsonStringPullSource::RollingReplace(RollingReplacePullSource::new(
                    line,
                    start + 1,
                    end.saturating_sub(1),
                    n_start,
                    n_end,
                    repl,
                ))
            }
        };
        self.active_stream = Some(ActiveStringStream::scrub_json_source(src));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::LazyLock;

    use super::*;
    use crate::redact::{MAX_SCOPE_BYTES, NoopHook, RuleSet, apply_json_hook_only_streaming};

    static STD_RULES: LazyLock<RuleSet> = LazyLock::new(RuleSet::standard);

    fn std_scope() -> Scope<'static> {
        Scope::with_rules(&STD_RULES)
    }

    fn drain_plain(
        cursor: &mut PlainTextJsonEscapeCursor,
        input: &str,
        scope: &Scope<'_>,
        max_bytes: usize,
    ) -> StoreResult<Vec<u8>> {
        let mut out = Vec::new();
        while let Some(chunk) = cursor.next_chunk(input, scope, max_bytes)? {
            assert!(!chunk.is_empty(), "cursor must never yield an empty chunk");
            assert!(
                chunk.len() <= max_bytes,
                "chunk len {} exceeded max_bytes {max_bytes}",
                chunk.len()
            );
            out.extend_from_slice(&chunk);
        }
        assert!(cursor.next_chunk(input, scope, max_bytes)?.is_none());
        Ok(out)
    }

    fn drain_json<H: JsonStreamHook>(
        line: &str,
        scope: &Scope<'_>,
        hook: &H,
        scrub_secrets: bool,
        max_bytes: usize,
    ) -> StoreResult<Vec<u8>> {
        let mut cursor = JsonScrubCursor::new(line, scope, hook, scrub_secrets)?;
        let mut out = Vec::new();
        while let Some(chunk) = cursor.next_chunk(line, scope, hook, max_bytes)? {
            assert!(!chunk.is_empty(), "cursor must never yield an empty chunk");
            assert!(
                chunk.len() <= max_bytes,
                "chunk len {} exceeded max_bytes {max_bytes}",
                chunk.len()
            );
            out.extend_from_slice(&chunk);
        }
        assert!(cursor.next_chunk(line, scope, hook, max_bytes)?.is_none());
        Ok(out)
    }

    fn overflow_scope() -> Scope<'static> {
        let mut scope = std_scope();
        let mut i = 0usize;
        while scope.known_bytes() <= MAX_SCOPE_BYTES {
            let secret = format!("sk-proj-OVERFLOW{i:06}ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
            let line = format!(r#"{{"msg":"{secret}"}}"#);
            let _ = scope.discover(&line);
            i += 1;
            if i > 60_000 {
                break;
            }
        }
        scope
    }

    /// Domain-blind `root_content_mode() -> false` hook: only top-level `"data"` and `"args"`
    /// enter `content_mode: true`; all other fields and nested sub-objects stay `content_mode: false`.
    #[derive(Clone, Copy, Default)]
    enum SelectiveContentState {
        #[default]
        Root,
        InContent,
        InStrings,
    }

    struct SelectiveContentHook;

    impl JsonStreamHook for SelectiveContentHook {
        type ObjState = SelectiveContentState;

        fn root_content_mode(&self) -> bool {
            false
        }

        fn root_state(&self, _s: &str, _obj_start: usize) -> Self::ObjState {
            SelectiveContentState::Root
        }

        fn on_array_element(
            &self,
            state: &Self::ObjState,
            _s: &str,
            _elem_start: usize,
        ) -> ArrayElementAction<Self::ObjState> {
            ArrayElementAction::Recurse(*state)
        }

        fn on_field(
            &self,
            state: &mut Self::ObjState,
            key: &str,
            _s: &str,
            _val_start: usize,
        ) -> FieldAction<Self::ObjState> {
            match state {
                SelectiveContentState::Root if key == "data" || key == "args" => {
                    FieldAction::Recurse {
                        replace_sub: None,
                        content_mode: true,
                        child_state: SelectiveContentState::InContent,
                    }
                }
                SelectiveContentState::InContent => FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: SelectiveContentState::InContent,
                },
                _ => FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: false,
                    child_state: SelectiveContentState::InStrings,
                },
            }
        }

        fn on_object_end(
            &self,
            _state: &Self::ObjState,
            _first_field: bool,
        ) -> Option<Cow<'static, [u8]>> {
            None
        }
    }

    #[test]
    fn cursors_are_send_sync_static() {
        fn assert_send_sync_static<T: Send + Sync + 'static>() {}
        assert_send_sync_static::<PlainTextJsonEscapeCursor>();
        assert_send_sync_static::<JsonScrubCursor<NoopHook>>();
    }

    #[test]
    fn plain_text_escape_cursor_parity_and_chunk_boundaries() {
        let mut scope = std_scope();
        let secret = "sk-proj-ABCDEF0123456789ABCDEF0123456789";
        scope.discover_text(secret).unwrap();

        let input = format!("hello \"world\" \\ \x00\x01\n\t\r 🦀 {secret} end");
        let expected_owner = serde_json::to_string(&input).unwrap();
        let expected_redacted =
            serde_json::to_string(&input.replace(secret, "[REDACTED:API_KEY]")).unwrap();

        for max_bytes in [1usize, 3, 17, 256, 64 * 1024] {
            let mut c_owner = PlainTextJsonEscapeCursor::new(false);
            let out_owner = drain_plain(&mut c_owner, &input, &scope, max_bytes).unwrap();
            assert_eq!(String::from_utf8(out_owner).unwrap(), expected_owner);

            let mut c_scrub = PlainTextJsonEscapeCursor::new(true);
            let out_scrub = drain_plain(&mut c_scrub, &input, &scope, max_bytes).unwrap();
            assert_eq!(String::from_utf8(out_scrub).unwrap(), expected_redacted);

            let mut c_inner = PlainTextJsonEscapeCursor::for_json_string_inner(true);
            let out_inner = drain_plain(&mut c_inner, &input, &scope, max_bytes).unwrap();
            assert_eq!(
                String::from_utf8(out_inner).unwrap(),
                expected_redacted[1..expected_redacted.len() - 1]
            );
        }

        // Empty string
        for max_bytes in [1usize, 17] {
            let mut c = PlainTextJsonEscapeCursor::new(true);
            let out = drain_plain(&mut c, "", &scope, max_bytes).unwrap();
            assert_eq!(out, b"\"\"");

            let mut c_inner = PlainTextJsonEscapeCursor::for_json_string_inner(true);
            assert!(c_inner.next_chunk("", &scope, max_bytes).unwrap().is_none());
        }

        // Overflowed scope fails closed BEFORE byte 0 (even opening quote)
        let bad_scope = overflow_scope();
        let mut c = PlainTextJsonEscapeCursor::new(true);
        let err = c
            .next_chunk("safe text", &bad_scope, 64)
            .expect_err("overflowed scope must fail closed before byte 0");
        assert!(matches!(err, StoreError::ScopeLimitExceeded(_)));
        assert!(c.next_chunk("safe text", &bad_scope, 64).unwrap().is_none());
    }

    #[test]
    fn json_scrub_cursor_parity_across_chunk_sizes_and_modes() {
        let secret = "sk-ant-api03-TESTSECRET0123456789ABCDEF";
        let cases = [
            // Normal JSON with secret field, echoed secret, and lone surrogate
            format!(
                r#"{{"password":"mySuperSecretPass99","echo":"saw mySuperSecretPass99 and {secret}","surrogate":"bad\uD800pair","num":12345,"ok":true,"nil":null}}"#
            ),
            // Single-key object with secret key (key_count == 1 inline scrubbing)
            format!(r#"{{"{secret}":"val"}}"#),
            // Colliding keys object (#2 suffix)
            format!(r#"{{"{secret}":"a","{secret}":"b","[REDACTED:API_KEY]":"c"}}"#),
            // Image block + data URL
            format!(
                r#"{{"type":"image","mimeType":"image/png","data":"iVBORw0KGgoAAAANSUhEUg==","url":"data:image/png;base64,AAAA{secret}"}}"#
            ),
            // Invalid JSON fallback
            format!("not json at all \x00 {secret} \n tail"),
            // Empty line (invalid JSON)
            String::new(),
            // Bare array
            format!(r#"["plain","{secret}",42]"#),
        ];

        for line in &cases {
            let mut scope = std_scope();
            scope.discover(line).unwrap();

            let mut expected_scrub = Vec::new();
            scope
                .scrub_line_streaming_with_hook(line, &NoopHook, &mut expected_scrub)
                .unwrap();

            let mut expected_hook_only = Vec::new();
            apply_json_hook_only_streaming(line, &NoopHook, &mut expected_hook_only).unwrap();

            for max_bytes in [17usize, 256, 64 * 1024] {
                let got_scrub = drain_json(line, &scope, &NoopHook, true, max_bytes).unwrap();
                assert_eq!(
                    got_scrub, expected_scrub,
                    "scrub parity mismatch at max_bytes={max_bytes} on {line:?}"
                );

                let got_hook_only = drain_json(line, &scope, &NoopHook, false, max_bytes).unwrap();
                assert_eq!(
                    got_hook_only, expected_hook_only,
                    "hook_only parity mismatch at max_bytes={max_bytes} on {line:?}"
                );
            }
        }
    }

    #[test]
    fn json_scrub_cursor_selective_content_mode_hook_parity() {
        // Mirrors root_content_mode() -> false: top-level "key" with 16-char alnum is NOT treated
        // as a secret field, and nested non-data objects do NOT rename keys or redact `secret_name`,
        // while "data" and "args" DO apply full content_mode rules.
        let line = r#"{"key":"step_identifier_01234567","meta":{"password":"notContentMode!99","sk-ant-api03-ROOTKEYSECRET0123456789AB":"v"},"data":{"password":"realData!Secret99","nested":{"api_key":"realNested!Key99"}},"args":{"token":"realArgs!Token99"}}"#;
        let mut scope = std_scope();
        scope.discover_with_hook(line, &SelectiveContentHook).unwrap();

        let mut expected = Vec::new();
        scope
            .scrub_line_streaming_with_hook(line, &SelectiveContentHook, &mut expected)
            .unwrap();
        let expected_str = String::from_utf8(expected.clone()).unwrap();
        assert!(expected_str.contains(r#""key":"step_identifier_01234567""#));
        assert!(expected_str.contains(r#""password":"notContentMode!99""#));
        assert!(expected_str.contains(r#""password":"[REDACTED]""#));
        assert!(expected_str.contains(r#""api_key":"[REDACTED]""#));
        assert!(expected_str.contains(r#""token":"[REDACTED]""#));

        for max_bytes in [17usize, 256, 64 * 1024] {
            let got = drain_json(line, &scope, &SelectiveContentHook, true, max_bytes).unwrap();
            assert_eq!(got, expected, "SelectiveContentHook parity at max_bytes={max_bytes}");
        }
    }

    #[test]
    fn json_scrub_cursor_colliding_key_bomb_fails_closed_before_byte_0() {
        // Construct a single object whose total decoded key bytes exceed MAX_KEY_RENAME_BYTES (2 MiB)
        // with >= 2 keys and at least one redacted key.
        let secret = "sk-ant-api03-BOMBKEYSECRET0123456789AB";
        let big_key = "k".repeat(2 * 1024 * 1024 + 128);
        let line = format!(r#"{{"{secret}":1,"{big_key}":2}}"#);

        let mut scope = std_scope();
        scope.discover(&line).unwrap();

        let err = match JsonScrubCursor::new(&line, &scope, &NoopHook, true) {
            Ok(_) => panic!("> 2 MiB colliding-key bomb must fail closed in JsonScrubCursor::new BEFORE byte 0"),
            Err(err) => err,
        };
        assert!(
            matches!(err, StoreError::ScopeLimitExceeded(_)),
            "expected ScopeLimitExceeded, got {err:?}"
        );
    }

    #[test]
    fn json_scrub_cursor_large_key_over_4kib_scrubbed_streaming() {
        let secret = "sk-proj-LARGEKEYSECRET0123456789ABCDEF";
        let key = format!("{} {secret} end", "a".repeat(5_000));
        let line = format!(r#"{{"{key}":"val"}}"#);
        let mut scope = std_scope();
        scope.discover(&line).unwrap();

        let mut expected = Vec::new();
        scope
            .scrub_line_streaming_with_hook(&line, &NoopHook, &mut expected)
            .unwrap();
        let expected_str = String::from_utf8(expected.clone()).unwrap();
        assert!(!expected_str.contains(secret));
        assert!(expected_str.contains("[REDACTED:API_KEY]"));

        for max_bytes in [17usize, 256, 64 * 1024] {
            let got = drain_json(&line, &scope, &NoopHook, true, max_bytes).unwrap();
            assert_eq!(got, expected);
        }
    }

    #[test]
    fn scrub_text_windowed_prefix_pem_40kib_secret_utf8_marker_and_overflow() {
        // 1. 2,000 B PEM key shrinking to 22 chars ("[REDACTED:PRIVATE_KEY]") followed immediately
        //    by a 40 KiB learned secret at [2_000..42_960) + trailing text.
        const ALPHA: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut pem = String::from("-----BEGIN RSA PRIVATE KEY-----\n");
        let end_line = "-----END RSA PRIVATE KEY-----";
        let mut row = 0usize;
        while pem.len() + 65 + end_line.len() <= 2_000 {
            for col in 0..64 {
                pem.push(ALPHA[(row * 17 + col * 5) % ALPHA.len()] as char);
            }
            pem.push('\n');
            row += 1;
        }
        let rem = 2_000 - pem.len() - end_line.len();
        if rem > 1 {
            for col in 0..(rem - 1) {
                pem.push(ALPHA[(col * 3 + 1) % ALPHA.len()] as char);
            }
            pem.push('\n');
        }
        pem.push_str(end_line);
        assert_eq!(pem.len(), 2_000);

        let mut secret_40k = String::with_capacity(40_960);
        secret_40k.push_str(&"s".repeat(32_766));
        secret_40k.push('🦀'); // bytes 32_766..32_770 straddling 32_768!
        while secret_40k.len() < 40_960 {
            secret_40k.push('9');
        }
        assert_eq!(secret_40k.len(), 40_960);
        assert!(!secret_40k.is_char_boundary(32_768));

        let mut scope = std_scope();
        scope.known.learn_field("secret_blob", &secret_40k);

        let tail = format!("|VISIBLE_AFTER|{}", "z".repeat(80_000));
        let full = format!("{pem}{secret_40k}{tail}");
        assert_eq!(&full[2_000..42_960], secret_40k);

        let prefix = scope
            .scrub_text_windowed_prefix(&full, 160, None, false)
            .unwrap();
        assert_eq!(prefix.chars().count(), 160);
        assert!(
            prefix.starts_with("[REDACTED:PRIVATE_KEY][REDACTED:SECRET]|VISIBLE_AFTER|"),
            "unexpected prefix: {prefix:?}"
        );
        assert!(!prefix.contains(&secret_40k[..32]));

        // 2. 4-byte UTF-8 boundary + learned secret straddling char 200
        let secret_24 = "MyLearnedSecretToken9876";
        let mut scope2 = std_scope();
        scope2.known.learn_field("api_secret", secret_24);
        let utf8_input = format!("{}|{secret_24}|after", "🦀".repeat(190));
        let p2 = scope2
            .scrub_text_windowed_prefix(&utf8_input, 200, None, false)
            .unwrap();
        assert_eq!(p2.chars().count(), 200);
        assert!(p2.starts_with(&format!("{}|[REDAC", "🦀".repeat(190))));
        assert!(!p2.contains("MyLearned"));

        // 3. Leading marker + whitespace + control chars with one_line = true yielding full 160 chars
        let marker = "<!-- rewritten -->\n";
        let body = format!("{marker}   \n\t  hello\tworld\n{}", "a".repeat(300));
        let p3 = scope2
            .scrub_text_windowed_prefix(&body, 160, Some(marker), true)
            .unwrap();
        assert_eq!(p3.chars().count(), 160);
        assert!(p3.starts_with("hello world aaaa"));

        // Trailing blanks dropped when EOF arrives before max_chars
        let p3_short = scope2
            .scrub_text_windowed_prefix("<!-- rewritten -->\n  hi\tthere   \n ", 160, Some(marker), true)
            .unwrap();
        assert_eq!(p3_short, "hi there");

        // 4. Overflowed scope fails closed with ScopeLimitExceeded
        let bad_scope = overflow_scope();
        let err = bad_scope
            .scrub_text_windowed_prefix("plain text", 160, None, true)
            .expect_err("overflowed scope must fail closed");
        assert!(matches!(err, StoreError::ScopeLimitExceeded(_)));
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn plain_text_escape_cursor_large_stream_open_key_keep_span_long_secret_and_budget_fail_closed() {
        // 1. > 256 KiB plain text combining:
        //    - 40 KiB learned secret with 4-byte emoji straddling byte 32_768
        //    - 100 KiB PEM private key (exercises open_key_skip in pull mode)
        //    - 120 KiB embedded data:image/png;base64,... URL (exercises KeepDataUrlSkip in pull mode)
        //    - Trailing API key after the data URL
        let mut secret_40k = String::with_capacity(40_960);
        secret_40k.push_str(&"s".repeat(32_766));
        secret_40k.push('🦀');
        while secret_40k.len() < 40_960 {
            secret_40k.push('9');
        }
        const ALPHA: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut pem_100k = String::from("-----BEGIN PRIVATE KEY-----\n");
        for row in 0..1_600usize {
            for col in 0..64usize {
                pem_100k.push(ALPHA[(row * 19 + col * 7) % ALPHA.len()] as char);
            }
            pem_100k.push('\n');
        }
        pem_100k.push_str("-----END PRIVATE KEY-----");
        let data_url_120k = format!("data:image/png;base64,{}", "A".repeat(120_000));
        let trailing_key = concat!("sk_", "live_", "0123456789abcdefghijklmno");
        let pad_pre = format!("{}|", "p".repeat(29_999)); // places 40 KiB secret at [30_000..70_960)
        let input = format!(
            "{pad_pre}{secret_40k}|mid\n{pem_100k}\n![img]({data_url_120k})\nAPI_KEY={trailing_key}\ndone"
        );
        assert!(input.len() > 256 * 1024);

        let mut scope = std_scope();
        scope.known.learn_field("secret_blob", &secret_40k);
        let expected_plain = format!(
            "{pad_pre}[REDACTED:SECRET]|mid\n[REDACTED:PRIVATE_KEY]\n![img]({data_url_120k})\nAPI_KEY=[REDACTED:API_KEY]\ndone"
        );
        let expected_json = serde_json::to_string(&expected_plain).unwrap();

        for max_bytes in [256usize, 64 * 1024] {
            let mut cursor = PlainTextJsonEscapeCursor::for_raw_line(true);
            let out = drain_plain(&mut cursor, &input, &scope, max_bytes).unwrap();
            assert_eq!(
                String::from_utf8(out).unwrap(),
                expected_json,
                "PlainTextJsonEscapeCursor mismatch at max_bytes={max_bytes}"
            );
        }

        // 2. Repeating 40 KiB verification bomb must fail closed with ScopeLimitExceeded
        let bomb_secret = format!("{}B", "!A".repeat(20_000));
        let mut bomb_scope = std_scope();
        bomb_scope.known.learn_field("secret_blob", &bomb_secret);
        let haystack = "!A".repeat(150_000);
        assert!(haystack.len() > 256 * 1024);
        let mut bomb_cursor = PlainTextJsonEscapeCursor::for_raw_line(true);
        let err = drain_plain(&mut bomb_cursor, &haystack, &bomb_scope, 64 * 1024)
            .expect_err("verification budget exhaustion must fail closed");
        assert!(matches!(err, StoreError::ScopeLimitExceeded(_)));
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn huge_32mib_nul_invalid_json_streams_192mib_in_64kib_chunks() {
        let input = "\0".repeat(32 * 1024 * 1024);
        let scope = std_scope();
        let mut cursor = PlainTextJsonEscapeCursor::for_raw_line(false);
        let mut total_bytes = 0usize;
        let mut chunks = 0usize;
        let mut first_byte = None;
        let mut last_byte = None;
        while let Some(chunk) = cursor.next_chunk(&input, &scope, 64 * 1024).unwrap() {
            assert!(chunk.len() <= 64 * 1024);
            if first_byte.is_none() {
                first_byte = chunk.first().copied();
            }
            last_byte = chunk.last().copied();
            total_bytes += chunk.len();
            chunks += 1;
        }
        assert_eq!(first_byte, Some(b'"'));
        assert_eq!(last_byte, Some(b'"'));
        assert_eq!(total_bytes, 32 * 1024 * 1024 * 6 + 2);
        assert!(chunks >= 3072);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn huge_24mib_base64_image_streams_via_raw_slice_in_64kib_chunks() {
        let b64 = "A".repeat(24 * 1024 * 1024);
        let line = format!(r#"{{"type":"image","mimeType":"image/png","data":"{b64}"}}"#);
        let mut scope = std_scope();
        scope.discover(&line).unwrap();

        let mut cursor = JsonScrubCursor::new(&line, &scope, &NoopHook, true).unwrap();
        let mut total_bytes = 0usize;
        let mut max_chunk = 0usize;
        let mut chunks = 0usize;
        while let Some(chunk) = cursor.next_chunk(&line, &scope, &NoopHook, 64 * 1024).unwrap() {
            assert!(!chunk.is_empty());
            assert!(chunk.len() <= 64 * 1024);
            max_chunk = max_chunk.max(chunk.len());
            total_bytes += chunk.len();
            chunks += 1;
        }
        assert_eq!(total_bytes, line.len());
        assert!(max_chunk <= 64 * 1024);
        assert!(chunks >= 384);
    }

    #[test]
    fn json_scrub_cursor_and_stream_honor_hook_invalid_json_and_non_object_root_override() {
        struct FailClosedHook;

        impl JsonStreamHook for FailClosedHook {
            type ObjState = ();

            fn root_state(&self, _s: &str, _obj_start: usize) -> Self::ObjState {}

            fn on_array_element(
                &self,
                _state: &Self::ObjState,
                _s: &str,
                _elem_start: usize,
            ) -> ArrayElementAction<Self::ObjState> {
                ArrayElementAction::Recurse(())
            }

            fn on_field(
                &self,
                _state: &mut Self::ObjState,
                _key: &str,
                _s: &str,
                _val_start: usize,
            ) -> FieldAction<Self::ObjState> {
                FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: (),
                }
            }

            fn on_object_end(
                &self,
                _state: &Self::ObjState,
                _first_field: bool,
            ) -> Option<Cow<'static, [u8]>> {
                None
            }

            fn on_invalid_json(&self, _line: &str) -> Option<Cow<'static, [u8]>> {
                Some(Cow::Borrowed(br#"{"omitted":"memory"}"#))
            }

            fn on_non_object_root(&self, _line: &str) -> Option<Cow<'static, [u8]>> {
                Some(Cow::Borrowed(br#"{"omitted":"memory"}"#))
            }
        }

        let marker = "GOLDEN_SECRET_MEM_MARKER_XYZ";
        let deep_invalid = format!("{} \"{}\"", "[".repeat(1200), marker);
        let samples = [
            format!(r#"{{"type":"custom","data":"{marker}"#),
            format!("plain non-json with {marker}"),
            deep_invalid,
            format!(r#""{marker}""#),
            format!(r#"["{marker}"]"#),
        ];

        let scope = std_scope();
        for sample in &samples {
            // 1. Streaming writer (both hook_only and scrub_secrets = true)
            let mut hook_only_buf = Vec::new();
            apply_json_hook_only_streaming(sample, &FailClosedHook, &mut hook_only_buf).unwrap();
            assert_eq!(hook_only_buf, br#"{"omitted":"memory"}"#);

            let scrubbed = scope.scrub_line_with_hook(sample, &FailClosedHook).unwrap();
            assert_eq!(scrubbed, r#"{"omitted":"memory"}"#);

            // 2. Pull cursor across tiny and large chunk sizes
            for max_bytes in [1usize, 7, 17, 64 * 1024] {
                let mut cur_hook = JsonScrubCursor::new_hook_only(sample, &FailClosedHook).unwrap();
                let mut out_hook = Vec::new();
                while let Some(ch) = cur_hook
                    .next_chunk_hook_only(sample, &FailClosedHook, max_bytes)
                    .unwrap()
                {
                    assert!(!ch.is_empty() && ch.len() <= max_bytes);
                    out_hook.extend_from_slice(&ch);
                }
                assert_eq!(out_hook, br#"{"omitted":"memory"}"#);

                let mut cur_scrub =
                    JsonScrubCursor::new(sample, &scope, &FailClosedHook, true).unwrap();
                let mut out_scrub = Vec::new();
                while let Some(ch) = cur_scrub
                    .next_chunk(sample, &scope, &FailClosedHook, max_bytes)
                    .unwrap()
                {
                    assert!(!ch.is_empty() && ch.len() <= max_bytes);
                    out_scrub.extend_from_slice(&ch);
                }
                assert_eq!(out_scrub, br#"{"omitted":"memory"}"#);
            }
        }

        // 3. NoopHook preserves domain-blind plain-text fallback on invalid JSON
        let bad = format!("plain invalid {marker}");
        let mut noop_cur = JsonScrubCursor::new_hook_only(&bad, &NoopHook).unwrap();
        let mut noop_out = Vec::new();
        while let Some(ch) = noop_cur.next_chunk_hook_only(&bad, &NoopHook, 64).unwrap() {
            noop_out.extend_from_slice(&ch);
        }
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&noop_out).unwrap(),
            serde_json::Value::String(bad)
        );
    }
}
