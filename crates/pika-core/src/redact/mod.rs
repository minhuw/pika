//! Credential scrubbing for what pika serves to anonymous visitors: published trajectories under `/api/public/`
//! and the text public search indexes. Stored lines, entries and blobs, and everything the owner reads, stay as
//! written; only what leaves through a public page is scrubbed.
//!
//! A credential becomes `[REDACTED:<KIND>]` (PRIVATE_KEY, API_KEY, TOKEN, PASSWORD or SECRET), and the whole string
//! value of a session-content field named for a secret (`password`, `api_key`, `authorization`, `key`…) becomes
//! `[REDACTED]`. Nothing is kept to put a value back: no hash of it, no mapping. Personal data (emails, phone
//! numbers, ID and card numbers) is left alone.
//!
//! A credential found once in a response is replaced wherever else it occurs among that response's texts, before
//! the place it was found as well as after: an agent reads a key from `.env` and later echoes it in prose that no
//! rule recognises. [`Scope`] runs the rules over every string first, then replaces.
//!
//! The rules, their markers, bounds and guards, and the false positives they leave alone are ported from magpie's
//! `internal/redact` (redact.go, fieldvalue.go, ids.go, known.go, json.go and scrub.go) at
//! https://github.com/yetone/magpie, commit c30d3b7b63e818d3b7d9c3eb6fcdada4c7d8c5e0. Only its secret kinds are
//! ported. Its rules have no text rule for `Authorization: Bearer|Basic`, so that rule is pika's, after magpie's
//! header scrubbing, and so are the rule for a private key whose END line is missing, the rules for pika's own device
//! tokens and node credentials, and the rules for what a cut leaves of a credential at a stored text's end ([`scrub_cut_text`]). magpie is under this license:
//!
//! MIT License
//!
//! Copyright (c) 2026 yetone
//!
//! Permission is hereby granted, free of charge, to any person obtaining a copy
//! of this software and associated documentation files (the "Software"), to deal
//! in the Software without restriction, including without limitation the rights
//! to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//! copies of the Software, and to permit persons to whom the Software is
//! furnished to do so, subject to the following conditions:
//!
//! The above copyright notice and this permission notice shall be included in all
//! copies or substantial portions of the Software.
//!
//! THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//! IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//! FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//! AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//! LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//! OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//! SOFTWARE.

pub mod guards;
pub mod json;
mod pika;
pub mod rules;
mod window;

use std::borrow::Cow;
use std::io::Write;

use serde_json::Value;

pub use guards::{field_reference, secret_field, secret_name};
pub use json::{
    ArrayElementAction, FieldAction, JsonStreamHook, MAX_KEY_RENAME_BYTES, NoopHook,
    decode_json_string_chunk, is_secret_field_value, json_string_decoded_len,
};
pub use pika::{
    PIKA_RULES, PikaObjState, PikaOmitMemoryHook, PikaScope, omit_memory_line_streaming,
    scrub_content, scrub_cut_text, scrub_text,
};
pub use rules::{CutGuard, RuleSet, TokenRule};

use json::{
    Treat, stream_discover_json_line_with_hook, stream_scrub_json_line_with_hook, visit,
};
use rules::{
    Discovery, Known, apply, discover, discover_text_windowed, find, scrub_large_plain_text_into,
};
use crate::{CoreError, CoreResult};

/// Bumped whenever the rules change what they find, so text scrubbed and stored under older rules (the search
/// index) is known to need scrubbing again.
pub const RULES_VERSION: u32 = 16;

/// Fail-closed cap on learned secret-set bytes inside [`Scope::discover`] (`RFC-007` §3.2.1).
pub const MAX_SCOPE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum JSON line byte length eligible for lone-surrogate sanitization (`RFC-007` §3.2.2).
/// Streaming scanners operate on all line sizes in `<= 4 MiB` flat RAM without DOM parsing.
pub const MAX_DOM_JSON_BYTES: usize = 2 * 1024 * 1024;

pub(super) const STREAM_STRING_WINDOW_BYTES: usize = 64 * 1024;
pub(super) const STREAM_STRING_OVERLAP_BYTES: usize = 1024;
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

/// Scrubs text stored cut at its end: a title cut from the first prompt, a turn's reply, a search document at its
/// cap. The cut may have left only the start of a credential, which no rule recognises without its end, so that
/// start becomes the marker of its kind too. Everything else is scrubbed as [`scrub_text_with`] does; ordinary text
/// at the end is kept.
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
        Self { targets: Vec::new(), spans: Vec::new(), known: Known::new(rules) }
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

    /// A text that derive stored cut to `max` characters, a title or a turn's reply: as [`Scope::text`], and when it is
    /// that long, also the start of a credential the cut may have left at its end, as [`scrub_cut_text`] finds it.
    /// That start is not learned: a piece of a value is no value to look for elsewhere.
    pub fn cut_text(&mut self, s: &'a mut String, max: usize) {
        let cut = s.chars().nth(max.saturating_sub(1)).is_some();
        self.maybe_cut_text(s, cut);
    }

    /// Like [`Scope::cut_text`], but takes an explicit `cut` flag (for byte-capped texts such as
    /// `.pdc` search documents where truncation is detected via `text.len() + 3 >= kind.cap()`).
    pub fn maybe_cut_text(&mut self, s: &'a mut String, cut: bool) {
        let spans = discover(s, &mut self.known, 0, cut, false);
        self.spans.push(spans);
        self.targets.push(Target::Text(s));
    }

    /// Session content: every property name and string value scrubbed as text, the whole string value of a field
    /// named for a secret ([`secret_name`]) replaced by [`REDACTED`], image data left alone.
    pub fn content(&mut self, value: &'a mut Value) {
        self.read(value, true);
        self.targets.push(Target::Json(value, true));
    }

    /// JSON that is not session content: every string scrubbed as text, whatever its field is called, an image's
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

    /// Replaces what was found, in every string given. Fails closed with [`CoreError::ScopeLimitExceeded`], before
    /// any string is changed, when the values learned in the scope overflowed [`MAX_SCOPE_BYTES`]; the caller must
    /// then serve none of them.
    pub fn finish(self) -> CoreResult<()> {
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

    /// Streaming Pass-1 discovery over plain text with fail-closed [`MAX_SCOPE_BYTES`] enforcement.
    /// Processes strings `> 256 KiB` in `64 KiB` overlapping windows so peak scanner RAM stays flat.
    pub fn discover_text(&mut self, s: &str) -> CoreResult<()> {
        discover_text_windowed(s, &mut self.known)?;
        self.known.check_limit()
    }

    /// Unified zero-DOM streaming Pass-1 discovery over one raw JSONL line using [`NoopHook`].
    /// Fails closed with [`CoreError::ScopeLimitExceeded`] (`503`) if learned secret bytes exceed
    /// [`MAX_SCOPE_BYTES`].
    pub fn discover(&mut self, line: &str) -> CoreResult<()> {
        self.discover_with_hook(line, &NoopHook)
    }

    /// Unified zero-DOM streaming Pass-1 discovery over one raw JSONL line with a custom
    /// [`JsonStreamHook`] (controlling `content_mode` and field/element skipping).
    pub fn discover_with_hook<H: JsonStreamHook>(
        &mut self,
        line: &str,
        hook: &H,
    ) -> CoreResult<()> {
        stream_discover_json_line_with_hook(line, hook, &mut self.known)?;
        self.known.check_limit()
    }

    /// Pass-2 application of rules + learned secrets to a single plain text string. Fails closed when the scope's
    /// learned set overflowed or a large text cannot be scrubbed: the caller must not fall back to `s`.
    pub fn apply_text<'b>(&self, s: &'b str) -> CoreResult<Cow<'b, str>> {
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
            let res = String::from_utf8(out).map_err(|e| CoreError::Internal(e.into()))?;
            Ok(if res == s { Cow::Borrowed(s) } else { Cow::Owned(res) })
        }
    }

    /// Pass-2 counterpart of [`Scope::maybe_cut_text`]: the rules and the scope's learned values applied to `s`, and
    /// when `cut`, the start of a credential the cut may have left at its end too.
    pub fn apply_maybe_cut_text<'b>(&self, s: &'b str, cut: bool) -> CoreResult<Cow<'b, str>> {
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
    pub fn apply_value(&self, value: &mut Value) -> CoreResult<()> {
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
    ) -> CoreResult<()> {
        self.known.check_limit()?;
        stream_scrub_json_line_with_hook(line, hook, Some(&self.known), out)
    }

    /// Pass-2 convenience redaction with a pure [`JsonStreamHook`] returning an owned `String`.
    pub fn scrub_line_with_hook<H: JsonStreamHook>(
        &self,
        line: &str,
        hook: &H,
    ) -> CoreResult<String> {
        let mut buf = Vec::with_capacity(line.len().min(STREAM_SMALL_STRING_BYTES));
        self.scrub_line_streaming_with_hook(line, hook, &mut buf)?;
        String::from_utf8(buf).map_err(|e| CoreError::Internal(e.into()))
    }
}

/// Applies ONLY `hook` + lone-surrogate normalization to `line` (`hook_only` / `scrub_secrets: false`),
/// skipping all secret scrubbing (`secret_field`, `secret_name`, rules, learned echoes, key renames).
pub fn apply_json_hook_only_streaming<H: JsonStreamHook, W: Write>(
    line: &str,
    hook: &H,
    out: &mut W,
) -> CoreResult<()> {
    stream_scrub_json_line_with_hook(line, hook, None, out)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use super::*;

    /// Every rule is skipped by a plain substring check unless one of its markers is in the text.
    #[test]
    fn every_rule_has_a_marker() {
        for rule in PIKA_RULES.rules.iter() {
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
            scrub_text("cargo test --locked"),
            Cow::Borrowed(_)
        ));
    }

    #[test]
    fn pko_owner_tokens_full_cut_echo_and_negatives() {
        const { assert!(RULES_VERSION == 16) };

        let token = format!("pko_{}", "AbCdEf0123_-".repeat(3) + "XyZ9876");
        assert_eq!(token.len(), 47);

        let input = format!("Authorization: Bearer {token} done");
        let scrubbed = scrub_text(&input);
        assert!(!scrubbed.contains(&token));
        assert!(scrubbed.contains("[REDACTED:API_KEY]"));

        let mut json_val =
            serde_json::json!({ "header": format!("Bearer {token}"), "note": "ok" });
        let mut echo_text = format!("seen {token} earlier");
        let mut scope = PikaScope::new();
        scope.content(&mut json_val);
        scope.text(&mut echo_text);
        scope.finish().unwrap();
        assert!(!json_val.to_string().contains(&token));
        assert_eq!(echo_text, "seen [REDACTED:API_KEY] earlier");

        let short = format!("pko_{}", "A".repeat(42));
        let long = format!("pko_{}", "A".repeat(44));
        let prefixed = format!("my_{token}");
        let suffixed = format!("{token}_extra");
        let bad_char = format!("pko_{}+{}", "A".repeat(20), "B".repeat(22));
        for unchanged in ["pko_foo", &short, &long, &prefixed, &suffixed, &bad_char] {
            assert_eq!(scrub_text(unchanged), unchanged, "should not match {unchanged}");
        }

        assert_eq!(
            scrub_cut_text("token is pko_AbCd0123"),
            "token is [REDACTED:API_KEY]"
        );
        assert_eq!(
            scrub_cut_text("token is pko_FAKE01"),
            "token is [REDACTED:API_KEY]"
        );
        assert_eq!(scrub_cut_text("token is pko_foo"), "token is pko_foo");
        assert_eq!(
            scrub_cut_text("token is my_pko_AbCd0123"),
            "token is my_pko_AbCd0123"
        );

        let mut cut_str = "prefix pko_AbCd012345".to_owned();
        let mut sibling = "later pko_AbCd012345 in prose".to_owned();
        let mut cut_scope = PikaScope::new();
        cut_scope.cut_text(&mut cut_str, 18);
        cut_scope.text(&mut sibling);
        cut_scope.finish().unwrap();
        assert_eq!(cut_str, "prefix [REDACTED:API_KEY]");
        assert_eq!(sibling, "later pko_AbCd012345 in prose");

        let mut uncut = "prefix pko_AbCd012345".to_owned();
        let mut s_uncut = PikaScope::new();
        s_uncut.maybe_cut_text(&mut uncut, false);
        s_uncut.finish().unwrap();
        assert_eq!(uncut, "prefix pko_AbCd012345");

        let mut is_cut = "prefix pko_AbCd012345".to_owned();
        let mut s_cut = PikaScope::new();
        s_cut.maybe_cut_text(&mut is_cut, true);
        s_cut.finish().unwrap();
        assert_eq!(is_cut, "prefix [REDACTED:API_KEY]");
    }

    #[test]
    fn pkt_join_tickets_full_pinned_cut_and_scope_limit() {
        let secret = format!("pkt_{}", "AbCdEf0123_-".repeat(3) + "XyZ9876");
        let pin_hash = "0123456789abcdef".repeat(4);
        let pinned = format!("{secret}.{pin_hash}");

        let msg1 = format!("join with {secret} now");
        let s1 = scrub_text(&msg1);
        assert_eq!(s1, "join with [REDACTED:API_KEY] now");

        let msg2 = format!("pika-node join {pinned} done");
        let s2 = scrub_text(&msg2);
        assert_eq!(s2, "pika-node join [REDACTED:API_KEY] done");

        assert_eq!(
            scrub_cut_text("ticket pkt_AbCd0123"),
            "ticket [REDACTED:API_KEY]"
        );

        let prefixed = format!("my_{secret}");
        assert_eq!(scrub_text(&prefixed), prefixed);

        let mut scope = PikaScope::new();
        let mut hit_limit = false;
        for i in 0..35_000u32 {
            let line = format!(r#"{{"text":"token sk-proj-{i:08}ABCDEFGHIJKLMNOPQRSTUV"}}"#);
            match scope.discover(&line) {
                Ok(()) => {}
                Err(CoreError::ScopeLimitExceeded(_)) => {
                    hit_limit = true;
                    break;
                }
                Err(other) => panic!("unexpected error: {other:?}"),
            }
        }
        assert!(
            hit_limit,
            "expected Scope::discover to fail closed at MAX_SCOPE_BYTES"
        );
    }

    #[test]
    fn unified_streaming_scanner_matches_dom_omit_memory_key_collisions_and_echoes() {
        let mem_calls: BTreeSet<String> = ["tc-mem-1".to_owned()].into_iter().collect();
        let k1 = "sk-proj-AAAABBBBCCCCDDDDEEEE1111";
        let k2 = "sk-proj-FFFFGGGGHHHHIIII2222";
        let lines = vec![
            // Renamed key collision + secret field echo
            format!(r#"{{"{k1}":1,"{k2}":2,"[REDACTED:API_KEY]":3,"password":"MyUltraSecretPass99","echo":"saw MyUltraSecretPass99 and {k1}"}}"#),
            // Assistant memory tool call + normal tool call
            r#"{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"tc-mem-1","name":"bash","arguments":{"command":"secret"}},{"type":"toolCall","id":"tc-ok","name":"read","arguments":{"path":"/tmp/x"}}]}}"#.to_owned(),
            // ToolResult with details.nestedCalls memory tool
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"tc-mem-1","toolName":"bash","content":[{"type":"text","text":"private memory"}],"details":{"extra":1,"nestedCalls":{"calls":[{"id":"n1","name":"memory_read","status":"ok","arguments":{"q":"secret"}},{"id":"n2","name":"read","status":"ok","arguments":{"path":"a.rs"}}]}}}}"#.to_owned(),
            // System message with sections.memory
            r#"{"type":"message","message":{"role":"system","sections":{"memory":"SECRET_MEM_BLOCK"},"content":"before SECRET_MEM_BLOCK after"}}"#.to_owned(),
            // Image block preserved
            r#"{"type":"image","mimeType":"image\/png","data":"sk-proj-AAAABBBBCCCCDDDDEEEE1111"}"#.to_owned(),
            // Invalid JSON plain text fallback
            format!("not json at all {k1} tail"),
        ];

        let mut scope = PikaScope::new();
        for l in &lines {
            scope.discover(l).unwrap();
        }
        for l in &lines {
            let streamed = scope.scrub_line(l, &mem_calls).unwrap();
            let streamed_val: Value = serde_json::from_str(&streamed).unwrap();

            // Compare against in-memory Value reference (`omit_memory` + `apply_value`)
            let expected_val: Value = match crate::util::parse_json_lenient(l) {
                Ok(mut v) => {
                    crate::read_pin::omit_memory(&mut v, &mem_calls);
                    scope.apply_value(&mut v).unwrap();
                    v
                }
                Err(_) => Value::String(scope.apply_text(l).unwrap().into_owned()),
            };
            assert_eq!(streamed_val, expected_val, "parity mismatch on line: {l}");
        }
    }
}
