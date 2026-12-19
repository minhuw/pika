//! Pika's binding of the generic redaction engine: [`PIKA_RULES`] (the standard rules plus pika's own device tokens,
//! node credentials, owner tokens and join tickets), the [`PikaScope`] newtype that every pika response scrubs
//! through, and the free helpers bound to those rules.

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::io::Write;
use std::sync::LazyLock;

use serde_json::Value;

use super::{RuleSet, Scope, TokenRule, scrub_cut_text_with, scrub_text_with, STREAM_SMALL_STRING_BYTES};
use crate::{CoreError, CoreResult};

/// pika's own credentials, found as `API_KEY` before any generic rule.
const PIKA_TOKEN_RULES: &[TokenRule] = &[
    // device tokens (`auth::insert_token`): pika_ and 32 random bytes in lowercase hex
    TokenRule { kind: "API_KEY", pattern: r"pika_[0-9a-f]{64}", markers: &["pika_"] },
    // node credentials (`nodes::create_node`): pkn_ and 32 random bytes in unpadded base64url
    TokenRule { kind: "API_KEY", pattern: r"pkn_[A-Za-z0-9_-]{43}", markers: &["pkn_"] },
    // owner tokens (`owner_tokens`): pko_ and 32 random bytes in unpadded base64url
    TokenRule { kind: "API_KEY", pattern: r"pko_[A-Za-z0-9_-]{43}", markers: &["pko_"] },
    // join tickets (`join_tickets`): pkt_<secret> with optional .<sha256_hex(adminSpki)>
    TokenRule { kind: "API_KEY", pattern: r"pkt_[A-Za-z0-9_-]+(?:\.[0-9a-f]{64})?", markers: &["pkt_"] },
];

/// A pika device token is lowercase hex only: `pika_v2` and `pika_config_1` at a cut's end are names.
fn pika_cut_guard(all: &str, value: &str) -> bool {
    !all.starts_with("pika_") || value.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

/// The rules every pika scope uses.
pub static PIKA_RULES: LazyLock<RuleSet> = LazyLock::new(|| {
    RuleSet::with_extra_token_rules(PIKA_TOKEN_RULES, &["pika_", "pkn_", "pko_", "pkt_"], Some(pika_cut_guard))
});

/// Scrubs one text on its own with [`PIKA_RULES`]: borrowed back unchanged, with nothing allocated, when nothing is
/// found; [`super::REDACTED`] whole when its own learned values overflow [`super::MAX_SCOPE_BYTES`].
pub fn scrub_text(s: &str) -> Cow<'_, str> {
    scrub_text_with(&PIKA_RULES, s)
}

/// Scrubs text that pika stored cut at its end with [`PIKA_RULES`] (see [`scrub_cut_text_with`]).
pub fn scrub_cut_text(s: &str) -> Cow<'_, str> {
    scrub_cut_text_with(&PIKA_RULES, s)
}

/// Scrubs one piece of session content (an entry's raw line, a tool call's arguments) in a scope of its own.
pub fn scrub_content(value: &mut Value) -> CoreResult<()> {
    let mut scope = PikaScope::new();
    scope.content(value);
    scope.finish()
}

/// One pika response's scrubbing: a [`Scope`] bound to [`PIKA_RULES`], with pika's memory omission on raw lines.
pub struct PikaScope<'a>(Scope<'a>);

impl Default for PikaScope<'_> {
    fn default() -> Self {
        Self::new()
    }
}

impl<'a> PikaScope<'a> {
    pub fn new() -> Self {
        Self(Scope::with_rules(&PIKA_RULES))
    }

    /// The generic scope underneath.
    pub fn as_scope(&self) -> &Scope<'a> {
        &self.0
    }

    /// The generic scope underneath, for discovery through engine APIs that take a [`Scope`].
    pub fn as_scope_mut(&mut self) -> &mut Scope<'a> {
        &mut self.0
    }

    /// See [`Scope::text`].
    pub fn text(&mut self, s: &'a mut String) {
        self.0.text(s)
    }

    /// See [`Scope::cut_text`].
    pub fn cut_text(&mut self, s: &'a mut String, max: usize) {
        self.0.cut_text(s, max)
    }

    /// See [`Scope::maybe_cut_text`].
    pub fn maybe_cut_text(&mut self, s: &'a mut String, cut: bool) {
        self.0.maybe_cut_text(s, cut)
    }

    /// See [`Scope::content`].
    pub fn content(&mut self, value: &'a mut Value) {
        self.0.content(value)
    }

    /// See [`Scope::strings`].
    pub fn strings(&mut self, value: &'a mut Value) {
        self.0.strings(value)
    }

    /// See [`Scope::finish`]: fails closed with [`CoreError::ScopeLimitExceeded`] before changing any string.
    pub fn finish(self) -> CoreResult<()> {
        self.0.finish()
    }

    /// See [`Scope::known_bytes`].
    pub fn known_bytes(&self) -> usize {
        self.0.known_bytes()
    }

    /// See [`Scope::discover_text`].
    pub fn discover_text(&mut self, s: &str) -> CoreResult<()> {
        self.0.discover_text(s)
    }

    /// Pass-1 discovery over one raw JSONL line. Memory blocks are read like everything else, so a secret inside an
    /// omitted block that is echoed elsewhere is still learned and replaced in Pass 2.
    pub fn discover(&mut self, line: &str) -> CoreResult<()> {
        self.0.discover(line)
    }

    /// See [`Scope::apply_text`].
    pub fn apply_text<'b>(&self, s: &'b str) -> CoreResult<Cow<'b, str>> {
        self.0.apply_text(s)
    }

    /// See [`Scope::apply_maybe_cut_text`].
    pub fn apply_maybe_cut_text<'b>(&self, s: &'b str, cut: bool) -> CoreResult<Cow<'b, str>> {
        self.0.apply_maybe_cut_text(s, cut)
    }

    /// See [`Scope::apply_value`].
    pub fn apply_value(&self, value: &mut Value) -> CoreResult<()> {
        self.0.apply_value(value)
    }

    /// Zero-DOM Pass-2 streaming redaction of one raw JSONL line into `out`, applying pika's memory omission
    /// (`memory_calls`), secret-field redaction, collision-free key renaming and the scope's learned echoes.
    pub fn scrub_line_streaming<W: Write>(
        &self,
        line: &str,
        memory_calls: &BTreeSet<String>,
        out: &mut W,
    ) -> CoreResult<()> {
        self.0.scrub_line_streaming_omit_memory(line, memory_calls, out)
    }

    /// Pass-2 convenience redaction returning an owned `String`.
    pub fn scrub_line(&self, line: &str, memory_calls: &BTreeSet<String>) -> CoreResult<String> {
        let mut buf = Vec::with_capacity(line.len().min(STREAM_SMALL_STRING_BYTES));
        self.scrub_line_streaming(line, memory_calls, &mut buf)?;
        String::from_utf8(buf).map_err(|e| CoreError::Internal(e.into()))
    }
}
