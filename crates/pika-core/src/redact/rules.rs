use std::borrow::Cow;
use std::collections::HashSet;
use std::io::Write;
use std::sync::LazyLock;

use regex::Regex;

use super::guards::{
    SNAKE_NAME, WORDS, ascii_lower, auth_payload, bare_key, basic_value, bearer_value,
    contextual_identifier, data_url, field_at, field_placeholder_prefix, field_reference,
    hidden_in_url, image_url_end, key_at, name_marker, names_fold, names_pattern, no_ids,
    not_a_slug, not_a_variable, secret_field, secret_name, secret_value,
};
use super::json::{json_candidates, json_leaves, json_offsets, json_prefix_leaves, write_bytes};
use super::{MAX_SCOPE_BYTES, MIN_KNOWN, REDACTED, STREAM_SMALL_STRING_BYTES, STREAM_STRING_OVERLAP_BYTES, STREAM_STRING_WINDOW_BYTES};
use crate::util::xxh3_64;
use crate::{CoreError, CoreResult};
use serde_json::Value;

// ---- finding --------------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
pub(super) struct Span {
    pub(super) start: usize,
    pub(super) end: usize,
    pub(super) kind: &'static str,
}

/// One kind of credential. The match is group 1 when the pattern has one, else all of it.
pub(super) struct Rule {
    kind: &'static str,
    pub(super) re: Regex,
    /// One of these is in any text the pattern can match, as written.
    pub(super) markers: Vec<String>,
    /// Markers too, looked for in the text in lower case, for a pattern that takes its words in any case.
    pub(super) fold: Vec<String>,
    /// Bytes that may not touch the value on either side: a key inside a longer word is no key.
    bound: &'static [u8],
    ok: Option<fn(&str) -> bool>,
    /// Checks the value at `s[a..b]` by what is around it.
    at: Option<fn(&str, usize, usize) -> bool>,
}

const ALNUM: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const TOKEN_CH: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
/// A field's or a value's quote, if it has one: `"` or `'`, or `\"` in JSON written inside a string.
const QUOTE: &str = r#"(?:\\?["'])?"#;
/// The characters of a secret's value.
const SECRET_CH: &str = r"[A-Za-z0-9_\-./+=~!@#%^&*]";
/// The characters a value said in a sentence may end with: not a full stop.
const SECRET_END: &str = r"[A-Za-z0-9_\-/+=~!@#%^&*]";


/// What a password is called in Chinese, Japanese and Korean.
const CJK_PASSWORD_NAMES: &[&str] =
    &["密码", "密碼", "口令", "PIN码", "PIN碼", "PIN 码", "安全码", "安全碼", "パスワード", "暗証番号", "비밀번호", "암호", "비번"];

/// What a key, a secret or a token is called in Chinese, Simplified and Traditional, Japanese and Korean.
const CJK_KEY_NAMES: &[&str] = &[
    "密钥", "密鑰", "秘钥", "秘鑰", "私钥", "私鑰", "金钥", "金鑰", "令牌", "权杖", "權杖", "授权码", "授權碼", "秘密鍵",
    "トークン", "シークレット", "APIキー", "アクセスキー", "토큰", "비밀키", "API 키", "API키",
];

/// What stands between a name and its value in a Chinese message: 为, 為, 是, a full-width colon.
const CJK_COPULAS: &[&str] = &["为", "為", "是", "："];

fn strings(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

fn lower_all(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_ascii_lowercase()).collect()
}

/// A value after one of `names`: after ：, :, =, 为, 為, 是, は or 는, quoted or not, or after nothing but a space.
fn cjk_named(names: &[&str]) -> Regex {
    Regex::new(&format!(
        r#"(?i)(?:{})[ \t]*(?:[:：=][ \t]*|[为為是][ \t]*[:：]?[ \t]*|は[ \t]*|는[ \t]*)?(?:\\?["'“「])?({SECRET_CH}{{3,63}}{SECRET_END})"#,
        names.join("|")
    ))
    .unwrap()
}

/// The rules in precedence order, with `extra` inserted before the generic JWT, URL, `Authorization` and assignment
/// rules so [`first_and_longest`] keeps an extra token's `[REDACTED:API_KEY]` where a generic rule overlaps it.
fn build_rules(extra: Vec<Rule>) -> Vec<Rule> {
    let re = |pattern: &str| Regex::new(pattern).unwrap();
    let rule = |kind, re: Regex| Rule {
        kind,
        re,
        markers: Vec::new(),
        fold: Vec::new(),
        bound: b"",
        ok: None,
        at: None,
    };
    let mut rules = vec![
        Rule {
            markers: strings(&["PRIVATE KEY"]),
            ..rule("PRIVATE_KEY", re(r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]+?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----"))
        },
        Rule {
            markers: strings(&["sk-"]),
            bound: TOKEN_CH,
            ok: Some(not_a_slug),
            ..rule("API_KEY", re(r"sk-(?:ant-|proj-|or-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}"))
        },
        // a gateway's or a relay's own: oc_sk_…, or_sk_…
        Rule {
            markers: strings(&["_sk_"]),
            bound: TOKEN_CH,
            ok: Some(secret_value),
            ..rule("API_KEY", re(r"[a-z]{2,4}_sk_[A-Za-z0-9_-]{20,}"))
        },
        Rule {
            markers: strings(&["gh", "github_pat_", "glpat-"]),
            bound: TOKEN_CH,
            ..rule("API_KEY", re(r"(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,})"))
        },
        Rule { markers: strings(&["AIza"]), bound: TOKEN_CH, ..rule("API_KEY", re(r"AIza[0-9A-Za-z_-]{35}")) },
        Rule { markers: strings(&["xox"]), bound: TOKEN_CH, ..rule("API_KEY", re(r"xox[abposr]-[0-9A-Za-z-]{10,}")) },
        Rule { markers: strings(&["_live_"]), bound: TOKEN_CH, ..rule("API_KEY", re(r"(?:sk|rk)_live_[0-9A-Za-z]{20,}")) },
        Rule { markers: strings(&["AKIA", "ASIA"]), bound: ALNUM, ..rule("API_KEY", re(r"(?:AKIA|ASIA)[0-9A-Z]{16}")) },
        Rule {
            markers: strings(&["hf_", "gsk_", "xai-", "npm_", "pypi-", "dop_v1_", "SG."]),
            bound: TOKEN_CH,
            ..rule("API_KEY", re(r"(?:hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50,}|dop_v1_[a-f0-9]{64}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})"))
        },
    ];
    rules.extend(extra);
    rules.extend([
        Rule {
            markers: strings(&["eyJ"]),
            bound: TOKEN_CH,
            ..rule("TOKEN", re(r"eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"))
        },
        // the password of user:password@host, or of :password@host as a Redis URL has it with no user
        Rule {
            markers: strings(&["://"]),
            ok: Some(not_a_variable),
            at: Some(hidden_in_url),
            ..rule("PASSWORD", re(r#"[A-Za-z][A-Za-z0-9+.-]*://[^\t\n\x0C\r :@/?#"'<>]*:([^\t\n\x0C\r @/?#"'<>]{3,})@"#))
        },
        // the credential of an Authorization header, as a log, a curl -H or a JSON body writes it (pika's own). Docs
        // write a name in its place (Bearer ACCESS_TOKEN, Basic username:password), which the guards turn away.
        Rule {
            fold: strings(&["authori"]),
            ok: Some(bearer_value),
            ..rule("TOKEN", re(&format!(r"(?i)authori[sz]ation{QUOTE}[ \t]*[:=][ \t]*{QUOTE}bearer[ \t]+([A-Za-z0-9_\-.~+/]{{8,}}=*)")))
        },
        Rule {
            fold: strings(&["authori"]),
            ok: Some(basic_value),
            ..rule("TOKEN", re(&format!(r"(?i)authori[sz]ation{QUOTE}[ \t]*[:=][ \t]*{QUOTE}basic[ \t]+([A-Za-z0-9_\-.~+/]{{8,}}=*)")))
        },
        // password = …, API_KEY: "…", as .env files and configs have them
        Rule {
            fold: names_fold(),
            ok: Some(secret_value),
            at: Some(field_at),
            ..rule("SECRET", re(&format!(r"(?i)[A-Za-z0-9_.-]*(?:{})[A-Za-z0-9_.-]*{QUOTE}[ \t]*[:=][ \t]*{QUOTE}({SECRET_CH}{{8,}})", names_pattern())))
        },
        // a field called key and nothing more, as a providers file has one: "key": "oc_sk_…". Only a long value of
        // letters and digits both, since code calls anything a key: a map's "key": "value", sort_key, keyboard.
        Rule {
            fold: strings(&["key"]),
            ok: Some(secret_value),
            at: Some(field_at),
            ..rule("SECRET", re(&format!(r"(?i)(?:^|[^A-Za-z0-9_.-]){QUOTE}key{QUOTE}[ \t]*[:=][ \t]*{QUOTE}({SECRET_CH}{{16,}})")))
        },
        // a password after its name in Chinese, Japanese or Korean, as people write one into a message. Nothing in
        // code is called 密码, so any value of four or more is taken; a sentence's closing stop is no part of it.
        Rule {
            fold: lower_all(CJK_PASSWORD_NAMES),
            ok: Some(not_a_variable),
            ..rule("PASSWORD", cjk_named(CJK_PASSWORD_NAMES))
        },
        // a key, a secret or a token after its name the same way: 密钥为 …, 令牌是 …
        Rule { fold: lower_all(CJK_KEY_NAMES), at: Some(key_at), ..rule("SECRET", cjk_named(CJK_KEY_NAMES)) },
        // an English name for one before 为, 為, 是 or ：, as a Chinese message has it: apikey 为 …, token 是 …
        Rule {
            fold: strings(CJK_COPULAS),
            at: Some(key_at),
            ..rule(
                "SECRET",
                re(&format!(
                    r#"(?i)(?:{}|pwd|api[ ]key|access[ ]key|secret[ ]key|key|(?-u:\b)pin(?:[ ]?code)?){QUOTE}[ \t]*(?:[为為是][ \t]*[:：]?|：)[ \t]*(?:\\?["'“「])?({SECRET_CH}{{3,}}{SECRET_END})"#,
                    names_pattern()
                )))
        },
    ]);
    rules
}

/// A product's own token format, added to [`RuleSet::standard`] by [`RuleSet::with_extra_token_rules`]: found as
/// `kind` (`API_KEY` or `TOKEN`) wherever `pattern` matches with no token character (`A-Za-z0-9_-`) against either
/// end, and only looked for in a text containing one of `markers`.
#[derive(Clone, Copy, Debug)]
pub struct TokenRule {
    pub kind: &'static str,
    pub pattern: &'static str,
    pub markers: &'static [&'static str],
}

/// Says whether the start of a token a cut left at a text's end (`all`: marker and value; `value`: after the marker)
/// is a credential's start rather than a name, for prefixes a product adds whose values have a narrower alphabet.
pub type CutGuard = fn(all: &str, value: &str) -> bool;

/// The prefixes [`RuleSet::standard`]'s token rules start with, as [`cut_tail`] looks for them at a cut's end.
const STANDARD_CUT_PREFIXES: &str =
    r"sk-|[a-z]{2,4}_sk_|gh[pousr]_|github_pat_|glpat-|AIza|xox[abposr]-|[sr]k_live_|AKIA|ASIA|hf_|gsk_|xai-|npm_|pypi-|dop_v1_|SG\.";

/// One compiled set of credential rules. Every pattern is compiled once, when the set is built; build a set once per
/// process (a `static LazyLock<RuleSet>`) and hand `&'static` references to scopes.
pub struct RuleSet {
    pub(super) rules: Vec<Rule>,
    /// A token's marker, as the rules have them, and its first characters through the text's end.
    cut_token: Regex,
    cut_guard: Option<CutGuard>,
}

impl RuleSet {
    /// The generic rules: vendor keys, JWTs, URL passwords, `Authorization` headers, secret assignments, private keys.
    pub fn standard() -> Self {
        Self::with_extra_token_rules(&[], &[], None)
    }

    /// [`RuleSet::standard`] plus `extra_rules`, inserted before the generic JWT, URL, `Authorization` and
    /// assignment rules so their kind wins where they overlap; `extra_cut_prefixes` are the extra tokens' literal
    /// prefixes, looked for at a cut text's end, and `cut_guard` turns away cut starts that read as names.
    pub fn with_extra_token_rules(
        extra_rules: &[TokenRule],
        extra_cut_prefixes: &[&str],
        cut_guard: Option<CutGuard>,
    ) -> Self {
        let extra = extra_rules
            .iter()
            .map(|t| Rule {
                kind: t.kind,
                re: Regex::new(t.pattern).unwrap(),
                markers: strings(t.markers),
                fold: Vec::new(),
                bound: TOKEN_CH,
                ok: None,
                at: None,
            })
            .collect();
        let mut prefixes = STANDARD_CUT_PREFIXES.to_owned();
        for p in extra_cut_prefixes {
            prefixes.push('|');
            prefixes.push_str(&regex::escape(p));
        }
        let cut_token = Regex::new(&format!(r"(?:{prefixes}|eyJ)([A-Za-z0-9_.\-]+)$")).unwrap();
        Self { rules: build_rules(extra), cut_token, cut_guard }
    }
}

/// Saved discovery, including decoded JSON strings and their source offsets for cross-text echoes.
#[derive(Default)]
pub(super) struct Discovery {
    spans: Vec<Span>,
    encoded: Vec<Encoded>,
}

impl Discovery {
    pub(super) fn redacts(&self) -> bool {
        self.spans.iter().any(|f| f.kind != KEEP_SPAN)
    }
}

struct Encoded {
    text: String,
    offsets: Vec<usize>,
}

/// A retained span protects an image or an explicit reference from both rules and learned values.
pub(super) const KEEP_SPAN: &str = "KEEP";

/// Finds JSON source with one forward scan and bounded candidate parsing, including inside non-JSON syntax.
/// Serialized strings can contain another JSON document; the depth bound keeps even hostile nesting linear.
pub(super) fn find(s: &str, known: &mut Known) -> Discovery {
    discover(s, known, 0, false, false)
}

pub(super) fn discover(s: &str, known: &mut Known, depth: usize, cut: bool, fragment: bool) -> Discovery {
    let mut out = Discovery::default();
    if data_url(s) {
        out.spans.push(Span { start: 0, end: s.len(), kind: KEEP_SPAN });
        return out;
    }
    let mut leaves = Vec::new();
    let mut quoted = Vec::new();
    if depth < 32 && s.contains('"') {
        let mut consumed = 0;
        for (at, end, height) in json_candidates(s) {
            if at < consumed || height > 32 { continue; }
            if let Ok(value) = serde_json::from_str::<Value>(&s[at..end]) {
                let mut pos = at;
                // Standalone quoted arguments still need their surrounding assignment/header context.
                // Retain their decoded offsets too, so escaped echoes can be replaced at finish.
                let target = if value.as_str().is_some_and(|v| !v.contains(['{', '['])) {
                    &mut quoted
                } else {
                    &mut leaves
                };
                json_leaves(s, &mut pos, "", false, Some(&value), target);
                consumed = end;
            } else if cut && end == s.len() {
                // A stored cut can leave valid field facts before an unfinished container or string.
                // Keep them in this discovery pass, never reparsing every prefix or scanning its leaves twice.
                let mut prefix = Vec::new();
                let mut pos = at;
                if json_prefix_leaves(s, &mut pos, "", 0, 0, &mut prefix).is_ok() && pos == end
                    && (s.as_bytes()[at] != b'"' || prefix[0].text.contains(['{', '[']))
                {
                    leaves.extend(prefix);
                    consumed = end;
                }
            }
        }
    }
    let mut last = 0;
    for leaf in leaves {
        discover_plain(s, last, leaf.start, known, &mut out, false);
        last = leaf.end;
        let raw = &s[leaf.start..leaf.end];
        let mut offsets = json_offsets(raw, &leaf.text, leaf.start);
        let content_end = leaf.end - usize::from(leaf.complete);
        if !leaf.complete { *offsets.last_mut().unwrap() = content_end; }
        let secret = secret_field(&leaf.key, &leaf.text);
        if leaf.image || data_url(&leaf.text) || is_marker(&leaf.text) || contextual_identifier(&leaf.key, &leaf.text) {
            out.spans.push(Span { start: leaf.start + 1, end: content_end, kind: KEEP_SPAN });
            continue;
        }
        let child = discover(&leaf.text, known, depth + 1, !leaf.complete || cut && leaf.text.contains(['{', '[']), !leaf.complete);
        let reference = field_reference(&leaf.text) || !leaf.complete && field_placeholder_prefix(&leaf.text);
        if secret_name(&leaf.key) && reference && !child.redacts() {
            out.spans.push(Span { start: leaf.start + 1, end: content_end, kind: KEEP_SPAN });
            continue;
        }
        if secret {
            if leaf.complete { known.learn_field(&leaf.key, &leaf.text); }
            if leaf.text != REDACTED {
                out.spans.push(Span { start: leaf.start + 1, end: content_end, kind: if leaf.complete { "" } else { "SECRET" } });
            }
        } else {
            append_remapped_child(&mut out, child, &offsets);
            out.encoded.push(Encoded { text: leaf.text, offsets });
        }
    }
    discover_plain(s, last, s.len(), known, &mut out, fragment);
    for leaf in quoted {
        let offsets = json_offsets(&s[leaf.start..leaf.end], &leaf.text, leaf.start);
        // Unescaped strings were already scanned with their original context above.
        if s[leaf.start..leaf.end].contains('\\') {
            let child = discover(&leaf.text, known, depth + 1, false, false);
            append_remapped_child(&mut out, child, &offsets);
        }
        out.encoded.push(Encoded { text: leaf.text, offsets });
    }
    out.spans = first_and_longest(out.spans);
    // A leaf reaching EOF already handled its decoded tail (including image/reference protection).
    if cut && last != s.len() { with_cut_tail(s, known.rules, out) } else { out }
}

fn append_remapped_child(out: &mut Discovery, child: Discovery, offsets: &[usize]) {
    out.spans.extend(child.spans.into_iter().map(|f| Span {
        start: offsets[f.start], end: offsets[f.end], kind: f.kind,
    }));
    out.encoded.extend(child.encoded.into_iter().map(|e| Encoded {
        text: e.text, offsets: e.offsets.into_iter().map(|i| offsets[i]).collect(),
    }));
}

pub(super) fn discover_plain(s: &str, start: usize, end: usize, known: &mut Known, out: &mut Discovery, cut: bool) {
    let mut last = start;
    for (at, _) in s[start..end].match_indices("data:image/") {
        let at = start + at;
        if at < last { continue; }
        if let Some(len) = image_url_end(&s[at..end]) {
            discover_rules(s, last, at, known, out, false);
            last = at + len;
            out.spans.push(Span { start: at, end: last, kind: KEEP_SPAN });
        }
    }
    discover_rules(s, last, end, known, out, cut);
}

fn discover_rules(s: &str, start: usize, end: usize, known: &mut Known, out: &mut Discovery, cut: bool) {
    let text = &s[start..end];
    let spans = find_rules(text, known.rules);
    // A match ending at a stored cut is not evidence of the credential's complete value.
    for f in &spans {
        if !cut || f.end != text.len() { known.learn(&text[f.start..f.end], f.kind); }
    }
    out.spans.extend(spans.into_iter().map(|f| Span { start: start + f.start, end: start + f.end, kind: f.kind }));
    for (i, _) in text.match_indices("[REDACTED") {
        if let Some(marker) = REDACTION_MARKERS.iter().find(|m| text[i..].starts_with(**m)) {
            out.spans.push(Span { start: start + i, end: start + i + marker.len(), kind: KEEP_SPAN });
        }
    }
}


/// What the rules find in plain text, where they overlap the first to start and of those the longest.
fn find_rules(s: &str, set: &RuleSet) -> Vec<Span> {
    let mut found = Vec::new();
    if s.len() < 3 {
        return found;
    }
    let mut lower: Option<Cow<'_, str>> = None;
    for rule in set.rules.iter() {
        if !rule.markers.is_empty() && !rule.markers.iter().any(|m| s.contains(m.as_str())) {
            continue;
        }
        if !rule.fold.is_empty() {
            let lower = lower.get_or_insert_with(|| ascii_lower(s));
            if !rule.fold.iter().any(|m| lower.contains(m.as_str())) {
                continue;
            }
        }
        if rule.re.captures_len() > 1 {
            for caps in rule.re.captures_iter(s) {
                let m = caps.get(1).or_else(|| caps.get(0)).unwrap();
                rule.take(s, m.start(), m.end(), &mut found);
            }
        } else {
            for m in rule.re.find_iter(s) {
                rule.take(s, m.start(), m.end(), &mut found);
            }
        }
    }
    if s.contains("PRIVATE KEY") {
        open_keys(s, &mut found);
    }
    if found.is_empty() {
        return found;
    }
    no_ids(s, &mut found);
    first_and_longest(found)
}

pub(super) const REDACTION_MARKERS: &[&str] = &[
    "[REDACTED]", "[REDACTED:PRIVATE_KEY]", "[REDACTED:API_KEY]", "[REDACTED:TOKEN]",
    "[REDACTED:PASSWORD]", "[REDACTED:SECRET]",
];

pub(super) fn is_marker(s: &str) -> bool {
    REDACTION_MARKERS.contains(&s)
}

impl Rule {
    fn take(&self, s: &str, a: usize, b: usize, found: &mut Vec<Span>) {
        let bytes = s.as_bytes();
        if b <= a
            || a > 0 && self.bound.contains(&bytes[a - 1])
            || b < bytes.len() && self.bound.contains(&bytes[b])
            || self.ok.is_some_and(|ok| !ok(&s[a..b]))
            || self.at.is_some_and(|at| !at(s, a, b))
        {
            return;
        }
        found.push(Span { start: a, end: b, kind: self.kind });
    }
}

/// The header of a PEM private key, as the PRIVATE_KEY rule has it.
static KEY_HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----").unwrap());

/// Finds the private keys whose END line is missing, cut off or never pasted: the header and the base64 lines after
/// it, through the last of them, so what follows the key is kept. A header with no key lines after it only names
/// one. A key with its END line is the PRIVATE_KEY rule's, whose longer find wins.
fn open_keys(s: &str, found: &mut Vec<Span>) {
    for header in KEY_HEADER.find_iter(s) {
        if let Some(end) = key_lines_end(s.as_bytes(), header.end()) {
            found.push(Span { start: header.start(), end, kind: "PRIVATE_KEY" });
        }
    }
}

/// Where the base64 lines that start on the line after `at` end, if any do. Every line of a key but its last is as
/// long as its first, 64 or 70 characters, so a line of another length ends the key; a short last line is taken only
/// when it reads like base64, not a word (`Done`) on a line of its own after the key. Spaces and tabs a terminal or an
/// editor left at a line's end, the header's included, are skipped before its break, including JSON-escaped tabs.
fn key_lines_end(b: &[u8], mut at: usize) -> Option<usize> {
    let tail = |line: &[u8]| line.len() >= 16 || line.iter().any(|&c| c.is_ascii_digit() || b"+/=".contains(&c));
    let blanks_end = |mut i: usize| {
        while i < b.len() {
            if b" \t".contains(&b[i]) {
                i += 1;
            } else if b[i..].starts_with(b"\\t") {
                i += 2;
            } else {
                break;
            }
        }
        i
    };
    let mut full = 0;
    let mut end = None;
    while let Some(start) = line_break(b, blanks_end(at)) {
        let start = blanks_end(start);
        let mut j = start;
        while j < b.len() && (b[j].is_ascii_alphanumeric() || b"+/=".contains(&b[j])) {
            j += 1;
        }
        let k = blanks_end(j);
        // a line ends at a break, at the text's end (where a cut leaves it), or at the quote closing a string
        let line = &b[start..j];
        if line.is_empty() || k < b.len() && line_break(b, k).is_none() && !b"\"'`".contains(&b[k]) {
            break;
        }
        if full == 0 {
            if line.len() < 16 && !(k == b.len() && tail(line)) {
                break;
            }
            full = line.len();
        } else if line.len() > full || line.len() < full && !tail(line) {
            break;
        }
        end = Some(j);
        at = j;
        if line.len() < full {
            break;
        }
    }
    end
}

/// The position after the line break at `s[i]`, a real one or one escaped in a JSON string; `None` if there is none.
fn line_break(s: &[u8], i: usize) -> Option<usize> {
    [&b"\r\n"[..], b"\n", b"\\r\\n", b"\\n"].iter().find(|brk| s[i..].starts_with(brk)).map(|brk| i + brk.len())
}

// ---- text cut at its end -------------------------------------------------------------------------------------

/// `spans`, what the rules found in `s`, with the start of a credential that a cut at `s`'s end may have left.
fn with_cut_tail(s: &str, set: &RuleSet, mut found: Discovery) -> Discovery {
    if let Some(tail) = cut_tail(s, set)
        && !found.spans.iter().any(|f| f.kind == KEEP_SPAN && f.start < tail.end && tail.start < f.end)
    {
        found.spans.push(tail);
        found.spans = first_and_longest(found.spans);
    }
    found
}

/// How far before the last run of non-blanks a name and its separator are looked for: `DB_PASSWORD = `,
/// `Authorization: Bearer `.
const CUT_CONTEXT: usize = 64;

/// An Authorization header's scheme and the start of its credential.
static CUT_AUTHORIZATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?i)authori[sz]ation{QUOTE}[ \t]*[:=][ \t]*{QUOTE}(?:bearer|basic)[ \t]+([A-Za-z0-9_\-.~+/]+=*)$")).unwrap()
});

/// A URL's user and the start of its password, before the `@` the cut took.
static CUT_URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"[A-Za-z][A-Za-z0-9+.-]*://[^\t\n\x0C\r :@/?#"'<>]*:([^\t\n\x0C\r :@/?#"'<>]+)$"#).unwrap()
});

/// A secret's name, then the start of its value.
static CUT_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)([A-Za-z0-9_.-]*(?:{})[A-Za-z0-9_.-]*){QUOTE}[ \t]*[:=][ \t]*{QUOTE}({SECRET_CH}+)$",
        names_pattern()
    ))
    .unwrap()
});

/// The start of a credential at `s`'s end that a cut may have left and no rule recognises without its end: a private
/// key with nothing after its header but base64 lines, however little of them is left; a token's marker and what
/// follows it, when that reads as random (a digit or a capital in it, a digit after AKIA or ASIA); the start of a value after an Authorization
/// header's scheme, a URL's user or a secret's name. Each runs to the end with no blank in it but a separator's, so
/// text that ends in a blank, and ordinary words, are never taken.
fn cut_tail(s: &str, set: &RuleSet) -> Option<Span> {
    if let Some(key) = open_key_at_end(s) {
        return Some(key);
    }
    let run = s.char_indices().rev().find(|(_, c)| c.is_whitespace()).map_or(0, |(i, c)| i + c.len_utf8());
    if run == s.len() {
        return None;
    }
    let mut from = run.saturating_sub(CUT_CONTEXT);
    while !s.is_char_boundary(from) {
        from -= 1;
    }
    let window = &s[from..];
    let bytes = s.as_bytes();
    let span = |m: regex::Match<'_>, kind| Span { start: from + m.start(), end: s.len(), kind };
    let lower = ascii_lower(window);
    let token_marker = set.rules.iter().filter(|r| matches!(r.kind, "API_KEY" | "TOKEN"))
        .any(|r| r.markers.iter().any(|m| window.contains(m.as_str())));
    if let Some(caps) = token_marker.then(|| set.cut_token.captures(window)).flatten() {
        let all = caps.get(0).unwrap();
        let a = from + all.start();
        // AKIA and ASIA start words in capitals too (ASIAN); an AWS key id's start has a digit in it
        let v = caps[1].as_bytes();
        let aws = all.as_str().starts_with("AKIA") || all.as_str().starts_with("ASIA");
        let random = v.iter().any(u8::is_ascii_digit) || !aws && v.iter().any(u8::is_ascii_uppercase);
        // a product's guard turns away starts that read as names (a lowercase-hex-only token's `name_v2`)
        let random = random && set.cut_guard.is_none_or(|guard| guard(all.as_str(), &caps[1]));
        if random && (a == 0 || !TOKEN_CH.contains(&bytes[a - 1])) {
            return Some(span(all, if all.as_str().starts_with("eyJ") { "TOKEN" } else { "API_KEY" }));
        }
    }
    if let Some(caps) = lower.contains("authori").then(|| CUT_AUTHORIZATION.captures(window)).flatten() {
        let v = caps.get(1).unwrap();
        if not_a_variable(v.as_str()) && !SNAKE_NAME.is_match(v.as_str()) && !WORDS.is_match(v.as_str()) {
            return Some(span(v, "TOKEN"));
        }
    }
    if let Some(caps) = window.contains("://").then(|| CUT_URL.captures(window)).flatten() {
        // all digits is a port: https://example.org:8443
        let v = caps.get(1).unwrap();
        if not_a_variable(v.as_str()) && !v.as_str().bytes().all(|c| c.is_ascii_digit()) {
            return Some(span(v, "PASSWORD"));
        }
    }
    if let Some(caps) = name_marker(&lower).then(|| CUT_FIELD.captures(window)).flatten() {
        let v = caps.get(2).unwrap();
        if secret_name(&caps[1]) && not_a_variable(v.as_str()) && field_at(s, from + v.start(), s.len()) {
            return Some(span(v, "SECRET"));
        }
    }
    None
}

/// The last private key's header in `s`, when only lines of base64 follow it to the end (lines broken as written or
/// as a JSON string escapes them, a cut escape at the very end included) and some base64 does: the whole key the cut
/// took the END line of, even a first line too short for [`open_keys`] to take.
fn open_key_at_end(s: &str) -> Option<Span> {
    if !s.contains("PRIVATE KEY") {
        return None;
    }
    let header = KEY_HEADER.find_iter(s).last()?;
    let rest = s[header.end()..].replace("\\r", "\n").replace("\\n", "\n");
    let rest = rest.strip_suffix('\\').unwrap_or(&rest);
    let mut body = false;
    for line in rest.split(['\n', '\r']).map(|line| line.trim_matches([' ', '\t'])) {
        if !line.bytes().all(|c| c.is_ascii_alphanumeric() || b"+/=".contains(&c)) {
            return None;
        }
        body |= !line.is_empty();
    }
    body.then(|| Span { start: header.start(), end: s.len(), kind: "PRIVATE_KEY" })
}


/// The first to start, and of those the longest, wins where spans overlap; of two the same, the one found first,
/// so a key in API_KEY=… is an API_KEY, not a SECRET.
fn first_and_longest(mut found: Vec<Span>) -> Vec<Span> {
    found.sort_by(|x, y| x.start.cmp(&y.start).then(y.end.cmp(&x.end)));
    let mut next = 0;
    found.retain(|f| {
        if f.start < next {
            return false;
        }
        next = f.end;
        true
    });
    found
}

// ---- values found in a scope ----------------------------------------------------------------------------------

/// The values of [`MIN_KNOWN`] characters or more found in a scope, each with the kind it was first found as.
pub(super) struct Known {
    /// The rules this scope finds credentials with.
    pub(super) rules: &'static RuleSet,
    entries: Vec<(String, &'static str)>,
    hashes: HashSet<u64>,
    pub(super) total_bytes: usize,
    limit_exceeded: bool,
}

impl Known {
    pub(super) fn new(rules: &'static RuleSet) -> Self {
        Self { rules, entries: Vec::new(), hashes: HashSet::new(), total_bytes: 0, limit_exceeded: false }
    }

    /// An empty set over the same rules, for finds that are not learned.
    pub(super) fn scratch(&self) -> Self {
        Self::new(self.rules)
    }

    fn learn(&mut self, v: &str, kind: &'static str) {
        if v.chars().count() < MIN_KNOWN || v.contains("[REDACTED") {
            return;
        }
        let h = xxh3_64(v.as_bytes());
        if self.hashes.contains(&h) && self.entries.iter().any(|(k, _)| k == v) {
            return;
        }
        let entry_bytes = v.len().saturating_add(32);
        let projected = self.total_bytes.saturating_add(entry_bytes);
        if projected > MAX_SCOPE_BYTES {
            self.limit_exceeded = true;
            return;
        }
        self.total_bytes = projected;
        self.hashes.insert(h);
        self.entries.push((v.to_owned(), kind));
    }

    pub(super) fn check_limit(&self) -> CoreResult<()> {
        if self.limit_exceeded || self.total_bytes > MAX_SCOPE_BYTES {
            return Err(CoreError::ScopeLimitExceeded(format!(
                "redaction scope secret set exceeded MAX_SCOPE_BYTES ({MAX_SCOPE_BYTES} B)"
            )));
        }
        Ok(())
    }

    /// A real field value supplies secrecy, including phrases and eight-digit tokens. Schemes name how a
    /// credential is sent; learn their payload so an echo without the scheme is also removed.
    pub(super) fn learn_field(&mut self, key: &str, v: &str) {
        // Callers have already distinguished real fields from references using their saved discovery.
        if key.eq_ignore_ascii_case("key") && !bare_key(v) {
            return;
        }
        self.learn(auth_payload(v), "SECRET");
    }
}

fn append_known_echoes(
    text: &str,
    rule_spans: &[Span],
    known: &Known,
    offsets: Option<&[usize]>,
    found: &mut Vec<Span>,
) {
    let protected = |a, b| {
        let at = rule_spans.partition_point(|f| f.end <= a);
        rule_spans[at..]
            .iter()
            .take_while(|f| f.start < b)
            .any(|f| f.kind == KEEP_SPAN)
    };
    for (v, kind) in &known.entries {
        for (i, _) in text.match_indices(v.as_str()) {
            let end = i + v.len();
            let (a, b) = offsets.map_or((i, end), |map| (map[i], map[end]));
            if stands_alone(text.as_bytes(), i, end) && !protected(a, b) {
                found.push(Span { start: a, end: b, kind });
            }
        }
    }
}

fn render_redacted_spans(s: &str, end: usize, spans: &[Span]) -> String {
    let mut out = String::with_capacity(end);
    let mut last = 0;
    for f in spans {
        if f.start >= end {
            break;
        }
        out.push_str(&s[last..f.start]);
        if f.kind == KEEP_SPAN {
            out.push_str(&s[f.start..f.end]);
        } else if f.kind.is_empty() {
            out.push_str(REDACTED);
        } else {
            out.push_str("[REDACTED:");
            out.push_str(f.kind);
            out.push(']');
        }
        last = f.end;
    }
    out.push_str(&s[last..end]);
    out
}

/// `s` with the rules' finds and every known value in it replaced; `None` when nothing is.
pub(super) fn apply(s: &str, rules: &Discovery, known: &Known) -> Option<String> {
    let mut found = rules.spans.clone();
    append_known_echoes(s, &rules.spans, known, None, &mut found);
    for encoded in &rules.encoded {
        append_known_echoes(&encoded.text, &rules.spans, known, Some(&encoded.offsets), &mut found);
    }
    if !found.iter().any(|f| f.kind != KEEP_SPAN) {
        return None;
    }
    Some(render_redacted_spans(s, s.len(), &first_and_longest(found)))
}

/// Says `s[a..b]`, a known value, is the value itself and not a piece of a longer word: no letter or digit against
/// either end that is a letter or digit.
fn stands_alone(s: &[u8], a: usize, b: usize) -> bool {
    let alnum = |c: u8| c.is_ascii_alphanumeric();
    !(a > 0 && alnum(s[a - 1]) && alnum(s[a])) && !(b < s.len() && alnum(s[b]) && alnum(s[b - 1]))
}


pub(super) fn discover_text_windowed(s: &str, known: &mut Known) -> CoreResult<()> {
    if s.len() <= STREAM_SMALL_STRING_BYTES {
        let _ = find(s, known);
        return known.check_limit();
    }
    let mut start = 0usize;
    while start < s.len() {
        let mut end = (start + STREAM_STRING_WINDOW_BYTES).min(s.len());
        while end < s.len() && !s.is_char_boundary(end) {
            end += 1;
        }
        let window = &s[start..end];
        let mut out = Discovery::default();
        discover_plain(window, 0, window.len(), known, &mut out, false);
        known.check_limit()?;
        if end >= s.len() {
            break;
        }
        let mut next = end.saturating_sub(STREAM_STRING_OVERLAP_BYTES);
        while next > start && !s.is_char_boundary(next) {
            next -= 1;
        }
        start = next.max(start + 1);
    }
    Ok(())
}

/// Applies rules + learned `known` values to `buf[..commit_limit]` and returns `(emitted_end, redacted_prefix)`.
/// Extends `commit_limit` past any redaction span straddling it so credentials are never split.
pub(super) fn redact_window_prefix(buf: &str, target_commit: usize, known: &Known) -> (usize, String) {
    let mut scratch = known.scratch();
    let mut rules = Discovery::default();
    discover_plain(buf, 0, buf.len(), &mut scratch, &mut rules, false);

    let mut found = rules.spans.clone();
    append_known_echoes(buf, &rules.spans, known, None, &mut found);
    let merged = first_and_longest(found);

    let mut commit_end = target_commit.min(buf.len());
    while commit_end > 0 && !buf.is_char_boundary(commit_end) {
        commit_end -= 1;
    }
    for f in &merged {
        if f.start < commit_end && f.end > commit_end {
            commit_end = f.end;
        }
    }

    (commit_end, render_redacted_spans(buf, commit_end, &merged))
}

pub(super) fn scrub_large_plain_text_into(s: &str, known: &Known, out: &mut impl Write) -> CoreResult<()> {
    let mut pos = 0usize;
    let mut buf = String::with_capacity(STREAM_STRING_WINDOW_BYTES + STREAM_STRING_OVERLAP_BYTES);
    while pos < s.len() || !buf.is_empty() {
        if pos < s.len() && buf.len() < STREAM_STRING_WINDOW_BYTES {
            let mut take_end = (pos + (STREAM_STRING_WINDOW_BYTES - buf.len())).min(s.len());
            while take_end < s.len() && !s.is_char_boundary(take_end) {
                take_end += 1;
            }
            buf.push_str(&s[pos..take_end]);
            pos = take_end;
        }
        if pos >= s.len() {
            let (_, redacted) = redact_window_prefix(&buf, buf.len(), known);
            write_bytes(out, redacted.as_bytes())?;
            buf.clear();
            break;
        }
        let target = buf.len().saturating_sub(STREAM_STRING_OVERLAP_BYTES);
        let (committed, redacted) = redact_window_prefix(&buf, target, known);
        write_bytes(out, redacted.as_bytes())?;
        buf.drain(..committed);
    }
    Ok(())
}
