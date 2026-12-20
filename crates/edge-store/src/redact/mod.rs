//! Generic, domain-blind credential scrubbing engine shared across Edge and native runtimes.
//!
//! A credential becomes `[REDACTED:<KIND>]` (`PRIVATE_KEY`, `API_KEY`, `TOKEN`, `PASSWORD` or `SECRET`), and the whole
//! string value of a content field named for a secret (`password`, `api_key`, `authorization`, `key`…) becomes
//! `[REDACTED]`. Nothing is kept to put a value back: no hash of it, no mapping. Personal data (emails, phone numbers,
//! ID and card numbers) is left alone.
//!
//! A credential found once in a response is replaced wherever else it occurs among that response's texts, before the
//! place it was found as well as after: [`Scope`] runs the rules over every string first, then replaces.
//!
//! The rules, their markers, bounds and guards, and the false positives they leave alone are ported from magpie's
//! `internal/redact` (`redact.go`, `fieldvalue.go`, `ids.go`, `known.go`, `json.go` and `scrub.go`) at
//! https://github.com/yetone/magpie, commit `c30d3b7b63e818d3b7d9c3eb6fcdada4c7d8c5e0` (MIT License, Copyright (c) 2026
//! yetone), extended with `Authorization: Bearer|Basic`, open private keys without an `END` line, product-specific
//! [`TokenRule`]s via [`RuleSet::with_extra_token_rules`], cut-tail scrubbing ([`scrub_cut_text_with`]), and an `O(N)`
//! zero-DOM streaming JSON scanner driven by [`JsonStreamHook`].

pub mod cursor;
pub mod guards;
pub mod json;
pub mod rules;
mod window;

use std::borrow::Cow;
use std::io::Write;

use serde_json::Value;

pub use cursor::{JsonScrubCursor, PlainTextJsonEscapeCursor};
pub use guards::{field_reference, secret_field, secret_name};
pub use json::{
    ArrayElementAction, FieldAction, JsonStreamHook, MAX_KEY_RENAME_BYTES, NoopHook,
    decode_json_string_chunk, is_secret_field_value, json_string_decoded_len,
};
pub use rules::{CutGuard, RuleSet, TokenRule};

use json::{
    Treat, stream_discover_json_line_with_hook, stream_scrub_json_line_with_hook, visit,
};
use rules::{
    Discovery, Known, apply, discover, discover_text_windowed, find, scrub_large_plain_text_into,
};
use crate::{StoreError, StoreResult};

/// Bumped whenever the rules change what they find, so text scrubbed and stored under older rules (the search
/// index) is known to need scrubbing again.
pub const RULES_VERSION: u32 = 16;

/// Fail-closed cap on learned secret-set bytes inside [`Scope::discover`].
pub const MAX_SCOPE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum JSON line byte length eligible for lone-surrogate sanitization.
/// Streaming scanners operate on all line sizes in `<= 4 MiB` flat RAM without DOM parsing.
pub const MAX_DOM_JSON_BYTES: usize = 2 * 1024 * 1024;

pub(super) const STREAM_STRING_WINDOW_BYTES: usize = 64 * 1024;
pub(super) const STREAM_SMALL_STRING_BYTES: usize = 256 * 1024;

/// What the whole string value of a field named for a secret becomes.
pub const REDACTED: &str = "[REDACTED]";

/// The shortest value replaced wherever else it occurs in a response. Shorter ones (a three-letter password in a URL)
/// would turn up all over ordinary text; 8 is what the assignment rule asks of a value.
pub const MIN_KNOWN: usize = 8;

/// Fails closed: a text whose own learned values overflow [`MAX_SCOPE_BYTES`] becomes [`REDACTED`] whole.
fn scrub_text_inner<'s>(rules: &'static RuleSet, s: &'s str, cut: bool) -> Cow<'s, str> {
    let mut known = Known::new(rules);
    let spans = discover(s, &mut known, 0, cut, false);
    if known.check_limit().is_err() {
        return Cow::Borrowed(REDACTED);
    }
    match apply(s, &spans, &known) {
        Some(out) => Cow::Owned(out),
        None => Cow::Borrowed(s),
    }
}

/// Scrubs one text on its own with `rules`: borrowed back unchanged, with nothing allocated, when nothing is found.
pub fn scrub_text_with<'s>(rules: &'static RuleSet, s: &'s str) -> Cow<'s, str> {
    scrub_text_inner(rules, s, false)
}

/// Scrubs text stored cut at its end: a title cut from a prompt, a reply, or a search document at its cap. The cut may
/// have left only the start of a credential, which no rule recognises without its end, so that start becomes the marker
/// of its kind too. Everything else is scrubbed as [`scrub_text_with`] does; ordinary text at the end is kept.
pub fn scrub_cut_text_with<'s>(rules: &'static RuleSet, s: &'s str) -> Cow<'s, str> {
    scrub_text_inner(rules, s, true)
}

/// One response's scrubbing. Each string given to it is read by the rules once, when it is given; [`Scope::finish`]
/// then replaces what they found, and every value of [`MIN_KNOWN`] characters or more found anywhere in the scope, in
/// every string. Strings are changed only by `finish`, apart from secret-named fields, which become [`REDACTED`]
/// at once.
pub struct Scope<'a> {
    targets: Vec<Target<'a>>,
    /// The rules' finds, one list per string scrubbed as text, in the order the strings were read.
    spans: Vec<Discovery>,
    known: Known,
}

enum Target<'a> {
    Text(&'a mut String),
    Json(&'a mut Value, bool),
}

impl<'a> Scope<'a> {
    /// A scope finding credentials with `rules`.
    pub fn with_rules(rules: &'static RuleSet) -> Self {
        Self {
            targets: Vec::new(),
            spans: Vec::new(),
            known: Known::new(rules),
        }
    }

    /// The rules this scope finds credentials with.
    pub fn rules(&self) -> &'static RuleSet {
        self.known.rules
    }

    /// A text of the response: a title, a snippet, a command, a log line.
    pub fn text(&mut self, s: &'a mut String) {
        let spans = find(s, &mut self.known);
        self.spans.push(spans);
        self.targets.push(Target::Text(s));
    }

    /// A text stored cut to `max` characters: as [`Scope::text`], and when it is that long, also the start of a
    /// credential the cut may have left at its end, as [`scrub_cut_text_with`] finds it. That start is not learned: a
    /// piece of a value is no value to look for elsewhere.
    pub fn cut_text(&mut self, s: &'a mut String, max: usize) {
        let cut = s.chars().nth(max.saturating_sub(1)).is_some();
        self.maybe_cut_text(s, cut);
    }

    /// Like [`Scope::cut_text`], but takes an explicit `cut` flag (for byte-capped texts such as
    /// `.pdc` search documents where truncation is detected via `text.len() + 3 >= cap`).
    pub fn maybe_cut_text(&mut self, s: &'a mut String, cut: bool) {
        let spans = discover(s, &mut self.known, 0, cut, false);
        self.spans.push(spans);
        self.targets.push(Target::Text(s));
    }

    /// Structured content: every property name and string value scrubbed as text, the whole string value of a field
    /// named for a secret ([`secret_name`]) replaced by [`REDACTED`], image data left alone.
    pub fn content(&mut self, value: &'a mut Value) {
        self.read(value, true);
        self.targets.push(Target::Json(value, true));
    }

    /// JSON that is not structured content: every string scrubbed as text, whatever its field is called, an image's
    /// base64 `data` and image data URLs left alone.
    pub fn strings(&mut self, value: &'a mut Value) {
        self.read(value, false);
        self.targets.push(Target::Json(value, false));
    }

    fn read(&mut self, value: &mut Value, content: bool) {
        visit(value, content, false, &mut |key, s, treat| match treat {
            Treat::Text => {
                let spans = find(s, &mut self.known);
                self.spans.push(spans);
            }
            Treat::Secret => {
                // Discover credentials before applying reference heuristics: a vendor token can also look
                // like a snake-case identifier. Keep only references with no recognized credential in them.
                let found = find(s, &mut self.known);
                if field_reference(s) && !found.redacts() {
                    return;
                }
                self.known.learn_field(key, s);
                if s != REDACTED {
                    *s = REDACTED.to_owned();
                }
            }
            Treat::Keep => {}
        });
    }

    /// Replaces what was found, in every string given. Fails closed with [`StoreError::ScopeLimitExceeded`], before
    /// any string is changed, when the values learned in the scope overflowed [`MAX_SCOPE_BYTES`]; the caller must
    /// then serve none of them.
    pub fn finish(self) -> StoreResult<()> {
        self.known.check_limit()?;
        let Scope {
            targets,
            spans,
            known,
        } = self;
        let mut spans = spans.into_iter();
        for target in targets {
            match target {
                Target::Text(s) => {
                    let found = spans.next().unwrap_or_default();
                    if let Some(out) = apply(s, &found, &known) {
                        *s = out;
                    }
                }
                Target::Json(value, content) => visit(value, content, true, &mut |_, s, treat| {
                    if treat == Treat::Text {
                        let found = spans.next().unwrap_or_default();
                        if let Some(out) = apply(s, &found, &known) {
                            *s = out;
                        }
                    }
                }),
            }
        }
        Ok(())
    }

    /// Tracked byte size of the learned cross-session secret set.
    #[inline]
    pub fn known_bytes(&self) -> usize {
        self.known.total_bytes
    }

    /// Fails closed with [`StoreError::ScopeLimitExceeded`] if learned secret bytes exceeded
    /// [`MAX_SCOPE_BYTES`].
    pub fn check_limit(&self) -> StoreResult<()> {
        self.known.check_limit()
    }

    /// Streaming Pass-1 discovery over plain text with fail-closed [`MAX_SCOPE_BYTES`] enforcement.
    /// Processes strings `> 256 KiB` in `64 KiB` overlapping windows so peak scanner RAM stays flat.
    pub fn discover_text(&mut self, s: &str) -> StoreResult<()> {
        discover_text_windowed(s, &mut self.known)?;
        self.known.check_limit()
    }

    /// Unified zero-DOM streaming Pass-1 discovery over one raw JSONL line using [`NoopHook`].
    /// Fails closed with [`StoreError::ScopeLimitExceeded`] if learned secret bytes exceed
    /// [`MAX_SCOPE_BYTES`].
    pub fn discover(&mut self, line: &str) -> StoreResult<()> {
        self.discover_with_hook(line, &NoopHook)
    }

    /// Unified zero-DOM streaming Pass-1 discovery over one raw JSONL line with a custom
    /// [`JsonStreamHook`] (controlling `content_mode` and field/element skipping).
    pub fn discover_with_hook<H: JsonStreamHook>(
        &mut self,
        line: &str,
        hook: &H,
    ) -> StoreResult<()> {
        stream_discover_json_line_with_hook(line, hook, &mut self.known)?;
        self.known.check_limit()
    }

    /// Pass-2 application of rules + learned secrets to a single plain text string. Fails closed when the scope's
    /// learned set overflowed or a large text cannot be scrubbed: the caller must not fall back to `s`.
    pub fn apply_text<'b>(&self, s: &'b str) -> StoreResult<Cow<'b, str>> {
        self.known.check_limit()?;
        if s.len() <= STREAM_SMALL_STRING_BYTES {
            let mut scratch = self.known.scratch();
            let found = find(s, &mut scratch);
            Ok(match apply(s, &found, &self.known) {
                Some(out) => Cow::Owned(out),
                None => Cow::Borrowed(s),
            })
        } else {
            let mut out = Vec::new();
            scrub_large_plain_text_into(s, &self.known, &mut out)?;
            let res = String::from_utf8(out).map_err(|e| StoreError::Io(e.into()))?;
            Ok(if res == s { Cow::Borrowed(s) } else { Cow::Owned(res) })
        }
    }

    /// Pass-2 counterpart of [`Scope::maybe_cut_text`]: the rules and the scope's learned values applied to `s`, and
    /// when `cut`, the start of a credential the cut may have left at its end too.
    pub fn apply_maybe_cut_text<'b>(&self, s: &'b str, cut: bool) -> StoreResult<Cow<'b, str>> {
        if !cut {
            return self.apply_text(s);
        }
        self.known.check_limit()?;
        let mut scratch = self.known.scratch();
        let found = discover(s, &mut scratch, 0, true, false);
        Ok(match apply(s, &found, &self.known) {
            Some(out) => Cow::Owned(out),
            None => Cow::Borrowed(s),
        })
    }

    /// Pass-2 application of rules + learned secrets to an in-memory parsed JSON value.
    pub fn apply_value(&self, value: &mut Value) -> StoreResult<()> {
        self.known.check_limit()?;
        let mut scratch = self.known.scratch();
        let mut per_str = Vec::new();
        visit(value, true, false, &mut |key, s, treat| match treat {
            Treat::Text => {
                per_str.push(find(s, &mut scratch));
            }
            Treat::Secret => {
                let found = find(s, &mut scratch);
                if field_reference(s) && !found.redacts() {
                    return;
                }
                let _ = key;
                if s != REDACTED {
                    *s = REDACTED.to_owned();
                }
            }
            Treat::Keep => {}
        });
        let mut iter = per_str.into_iter();
        visit(value, true, true, &mut |_, s, treat| {
            if treat == Treat::Text {
                let found = iter.next().unwrap_or_default();
                if let Some(out) = apply(s, &found, &self.known) {
                    *s = out;
                }
            }
        });
        Ok(())
    }

    /// Unified zero-DOM Pass-2 streaming redaction of one raw JSONL line into `out` with a pure
    /// [`JsonStreamHook`], applying secret-field redaction, collision-free key renaming, and
    /// cross-session echo scrubbing in strictly `O(N)` time and flat RAM.
    pub fn scrub_line_streaming_with_hook<H: JsonStreamHook, W: Write>(
        &self,
        line: &str,
        hook: &H,
        out: &mut W,
    ) -> StoreResult<()> {
        self.known.check_limit()?;
        stream_scrub_json_line_with_hook(line, hook, Some(&self.known), out)
    }

    /// Pass-2 convenience redaction with a pure [`JsonStreamHook`] returning an owned `String`.
    pub fn scrub_line_with_hook<H: JsonStreamHook>(
        &self,
        line: &str,
        hook: &H,
    ) -> StoreResult<String> {
        let mut buf = Vec::with_capacity(line.len().min(STREAM_SMALL_STRING_BYTES));
        self.scrub_line_streaming_with_hook(line, hook, &mut buf)?;
        String::from_utf8(buf).map_err(|e| StoreError::Io(e.into()))
    }

    /// Windowed streaming prefix redactor (`O(1)` RAM, zero mid-secret pre-cut): checks
    /// `known.check_limit()?` upfront, strips `strip_marker` once at byte 0 if present, runs the
    /// `64 KiB` overlapping-window redactor (dynamic `4..=32 KiB` overlap, `open_key_skip`,
    /// `keep_data_url_skip`, `> 32 KiB` byte-sliced verification), optionally collapses whitespace
    /// and control chars via `one_line` incrementally, and stops as soon as `max_chars` committed
    /// redacted UTF-8 scalar values have been produced.
    pub fn scrub_text_windowed_prefix(
        &self,
        full: &str,
        max_chars: usize,
        strip_marker: Option<&str>,
        one_line: bool,
    ) -> StoreResult<String> {
        window::scrub_text_windowed_prefix_inner(full, &self.known, max_chars, strip_marker, one_line)
    }

    /// Creates a pull-based [`PlainTextJsonEscapeCursor`] (quoted JSON string `"..."`).
    /// Fails closed with [`StoreError::ScopeLimitExceeded`] before emitting byte 0 when
    /// `scrub_secrets == true` and this scope overflowed.
    pub fn new_plain_text_escape_cursor(
        &self,
        scrub_secrets: bool,
    ) -> StoreResult<PlainTextJsonEscapeCursor> {
        if scrub_secrets {
            self.known.check_limit()?;
        }
        Ok(PlainTextJsonEscapeCursor::new(scrub_secrets))
    }

    /// Creates a pull-based [`JsonScrubCursor`] bound to `hook` and `line`, enforcing key-rename
    /// caps and scope limits before emitting byte 0.
    pub fn new_json_scrub_cursor<H: JsonStreamHook>(
        &self,
        line: &str,
        hook: &H,
        scrub_secrets: bool,
    ) -> StoreResult<JsonScrubCursor<H>> {
        JsonScrubCursor::new(line, self, hook, scrub_secrets)
    }
}

/// Applies ONLY `hook` + lone-surrogate normalization to `line` (`hook_only` / `scrub_secrets: false`),
/// skipping all secret scrubbing (`secret_field`, `secret_name`, rules, learned echoes, key renames).
pub fn apply_json_hook_only_streaming<H: JsonStreamHook, W: Write>(
    line: &str,
    hook: &H,
    out: &mut W,
) -> StoreResult<()> {
    stream_scrub_json_line_with_hook(line, hook, None, out)
}

#[cfg(test)]
mod tests {
    use std::sync::LazyLock;

    use super::*;

    static STD_RULES: LazyLock<RuleSet> = LazyLock::new(RuleSet::standard);

    /// Every rule is skipped by a plain substring check unless one of its markers is in the text.
    #[test]
    fn every_rule_has_a_marker() {
        for rule in STD_RULES.rules.iter() {
            assert!(
                !rule.markers.is_empty() || !rule.fold.is_empty(),
                "{} has no marker",
                rule.re
            );
            assert!(
                rule.fold.iter().all(|m| *m == m.to_ascii_lowercase()),
                "{} folds an upper-case marker",
                rule.re
            );
        }
    }

    #[test]
    fn nothing_found_borrows() {
        assert!(matches!(
            scrub_text_with(&STD_RULES, "cargo test --locked"),
            Cow::Borrowed(_)
        ));
    }
}
