use std::borrow::Cow;
use std::sync::LazyLock;

use regex::Regex;

use super::rules::{REDACTION_MARKERS, Span};

/// Says a field called `name` holds a secret: a token, a key, a password, a credential, a cookie, an authorization;
/// not a count of tokens (`max_tokens`, `token_count`).
pub fn secret_name(name: &str) -> bool {
    static NAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(&format!("(?i){}|authori[sz]ation|cookie|^key$", names_pattern())).unwrap());
    // A scrubbed property name may contain a marker and a collision suffix. Its marker's kind is not a
    // secret-field name, but an actual name outside the marker (api_key [REDACTED]) still is. Keep a
    // separator so fragments on either side cannot join into a new secret name on a subsequent scrub.
    let mut name = Cow::Borrowed(name);
    if name.contains("[REDACTED") {
        for marker in REDACTION_MARKERS {
            if name.contains(marker) { name = Cow::Owned(name.replace(marker, " ")); }
        }
    }
    let n = ascii_lower(&name);
    name_marker(&n) && NAME.is_match(&n) && !n.ends_with("tokens") && !n.ends_with("token_count")
}

/// Only image data URLs are opaque. A text/plain data URL can carry readable credentials.
pub(super) fn data_url(s: &str) -> bool {
    image_url_end(s) == Some(s.len())
}

/// A data URL ends at text delimiters. Protect just that span, never the subsequent command or log line.
pub(super) fn image_url_end(s: &str) -> Option<usize> {
    if !s.starts_with("data:image/") { return None; }
    let end = s.find(|c: char| c.is_whitespace() || "\"'<>`\\".contains(c)).unwrap_or(s.len());
    s[..end].contains(',').then_some(end)
}

/// A bare key is often a map key. Use the assignment rule's strict predicate in JSON too. `visit_in` keeps
/// replacement values explicitly, so fields replaced during discovery cannot consume another string's spans.
pub(super) fn secret_field(key: &str, s: &str) -> bool {
    secret_name(key) && (!key.eq_ignore_ascii_case("key") || bare_key(s))
}

/// The field supplies secrecy, but examples and code references are still examples and code. A plain numeric
/// token is not a line reference here, and whitespace in a real passphrase is allowed.
pub(super) fn field_reference(s: &str) -> bool {
    let v = auth_payload(s.trim());
    if v.starts_with("[REDACTED") || id_shaped(v.as_bytes()) { return false; }
    field_placeholder(v)
        || ["process.env", "env.", "os."].iter().any(|prefix| v.starts_with(prefix)) && IDENT_PATH.is_match(v)
        || path_value(v) || field_path(v) || version_value(v)
        || line_ref(v) && !v.bytes().all(|c| c.is_ascii_digit())
        || v.split_once('(').is_some_and(|(name, _)| v.ends_with(')') && IDENT_PATH.is_match(name))
        || names_a_secret(v) && reads_as_name(v) || SNAKE_NAME.is_match(v)
}

/// In a whole field, a single `x` can be a real short credential; only explicit variable syntax or a run of
/// masking characters is a placeholder. Arbitrary phrases starting with punctuation still need redaction.
fn field_placeholder(v: &str) -> bool {
    if v.len() >= 4 && v.bytes().all(|c| b"*xX.".contains(&c)) {
        return true;
    }
    let name = v.strip_prefix("${").and_then(|s| s.strip_suffix('}'))
        .or_else(|| v.strip_prefix('$'))
        .or_else(|| v.strip_prefix('%').and_then(|s| s.strip_suffix('%')))
        .or_else(|| v.strip_prefix('<').and_then(|s| s.strip_suffix('>')));
    name.is_some_and(|s| IDENT_PATH.is_match(s))
}

/// A cut may remove the closing delimiter of an explicit placeholder. Validate its remaining name with the
/// same whole-field predicate, rather than treating arbitrary punctuation at the start of a phrase as masking.
pub(super) fn field_placeholder_prefix(v: &str) -> bool {
    let v = auth_payload(v.trim());
    for (open, close) in [("${", "}"), ("<", ">"), ("%", "%")] {
        if v.starts_with(open) && !v[open.len()..].contains(close) && field_placeholder(&format!("{v}{close}")) {
            return true;
        }
    }
    false
}

/// A file name or relative path in a field is a reference too. Requiring a known extension avoids mistaking
/// opaque tokens with a slash for paths. The optional suffix names a source line, not a URL port.
fn field_path(v: &str) -> bool {
    let path = match v.split_once(':') {
        Some((path, line)) if line_ref(line) => path,
        Some(_) => return false,
        None => v,
    };
    if path.chars().any(char::is_whitespace) { return false; }
    let Some((_, ext)) = path.rsplit_once('.') else { return false };
    let ext = ascii_lower(ext);
    SOURCE_EXT.contains(&ext.as_ref()) || ["pem", "key", "env", "txt"].contains(&ext.as_ref())
}

pub(super) fn auth_payload(v: &str) -> &str {
    let header = v.trim_start();
    for prefix in ["bearer ", "basic "] {
        if header.len() >= prefix.len() && header.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes()) {
            return header[prefix.len()..].trim_start();
        }
    }
    v
}

pub(super) fn bare_key(s: &str) -> bool {
    s.len() >= 16 && secret_value(s) && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-./+=~!@#%^&*".contains(&c))
        && field_at(s, 0, s.len()) && !id_shaped(s.as_bytes())
}

/// What a field holding a secret has in its name, DB_PASSWORD, apiKey, x-api-key, client_secret: a pattern for each,
/// and text any match of it has in it, so a rule's markers and its names come from one list.
const SECRET_NAMES: &[(&str, &str)] = &[
    ("password", "pass"),
    ("passwd", "pass"),
    ("secret", "secret"),
    ("token", "token"),
    ("api[_-]?key", "key"),
    ("access[_-]?key", "key"),
    ("private[_-]?key", "key"),
    ("credential", "credential"),
];

pub(super) fn names_pattern() -> String {
    SECRET_NAMES.iter().map(|(re, _)| *re).collect::<Vec<_>>().join("|")
}

pub(super) fn name_marker(lower: &str) -> bool {
    SECRET_NAMES.iter().any(|(_, marker)| lower.contains(marker)) || lower.contains("authori") || lower.contains("cookie")
}

pub(super) fn names_fold() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (_, m) in SECRET_NAMES {
        if !out.iter().any(|o| o == m) {
            out.push(m.to_string());
        }
    }
    out
}

/// `s` with its ASCII letters in lower case, as long as `s`; borrowed when it has none in upper case.
pub(super) fn ascii_lower(s: &str) -> Cow<'_, str> {
    if s.bytes().any(|c| c.is_ascii_uppercase()) { Cow::Owned(s.to_ascii_lowercase()) } else { Cow::Borrowed(s) }
}

// ---- guards ---------------------------------------------------------------------------------------------------

fn has_letter(v: &str) -> bool {
    v.bytes().any(|c| c.is_ascii_alphabetic())
}

fn has_digit(v: &str) -> bool {
    v.bytes().any(|c| c.is_ascii_digit())
}

fn word_byte(c: u8) -> bool {
    c == b'_' || c.is_ascii_alphanumeric()
}

/// Turns away what stands in for a value: ${PASS}, <password>, ****, xxxx.
pub(super) fn not_a_variable(v: &str) -> bool {
    if v.bytes().next().is_none_or(|c| b"$%{<[*".contains(&c)) {
        return false;
    }
    !v.trim_matches(['*', 'x', 'X', '.']).is_empty()
}

/// A key's or a token's value, not a word or a number: letters and digits both, or 16 characters or more that
/// aren't all digits.
fn key_value(v: &str) -> bool {
    not_a_variable(v) && has_letter(v) && (has_digit(v) || v.len() >= 16)
}

/// A name as docs write one in a token's place: YOUR_API_KEY, MY_TOKEN_2, access_token_here.
pub(super) static SNAKE_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[A-Z]+(?:_[A-Z]+[0-9]*)+|[a-z]+(?:_[a-z]+[0-9]*)+)$").unwrap());

/// Letters that are a word or words, not random: credentials, Credentials, ACCESSTOKEN, your-token-here.
pub(super) static WORDS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[a-z]+(?:[_-][a-z]+)*|[A-Z][a-z]+|[A-Z]+(?:[_-][A-Z]+)*)$").unwrap());

/// A Bearer credential, not what docs write in its place: letters and digits both, 16 characters or more that are
/// not a word, or 16 digits or more alone, as an opaque numeric session token is; never a name (ACCESS_TOKEN,
/// YOUR_API_KEY, apiToken) or a placeholder (<token>, ${TOKEN}).
pub(super) fn bearer_value(v: &str) -> bool {
    if v.len() >= 16 && v.bytes().all(|c| c.is_ascii_digit()) {
        return true;
    }
    if !not_a_variable(v) || !has_letter(v) || names_a_secret(v) && reads_as_name(v) || SNAKE_NAME.is_match(v) {
        return false;
    }
    has_digit(v) || v.len() >= 16 && !WORDS.is_match(v)
}

/// Says each of `v`'s words is letters with at most digits after them, as a name's are (refreshToken2, MY_TOKEN_2):
/// a token that starts with its kind (secret_ then random base62) has letters after digits somewhere and is no name.
fn reads_as_name(v: &str) -> bool {
    ident_words(v).iter().all(|w| w.trim_end_matches(|c: char| c.is_ascii_digit()).bytes().all(|c| c.is_ascii_alphabetic()))
}

/// A Basic credential: base64 that decodes to text with a colon in it, user:password as a header carries it; not
/// `username:password` written out, or a word.
pub(super) fn basic_value(v: &str) -> bool {
    use base64ct::{Base64, Base64Unpadded, Encoding};
    let decoded = Base64::decode_vec(v).or_else(|_| Base64Unpadded::decode_vec(v));
    decoded
        .ok()
        .and_then(|d| String::from_utf8(d).ok())
        .is_some_and(|t| t.contains(':') && !t.chars().any(char::is_control))
}

/// What stands between a name and a key's value.
const KEY_SEPARATORS: &[&str] = &["为", "為", "是", "：", ":", "=", "は", "는"];

/// What a number counts when one follows it: bits, bytes, a time, a count.
const QUANTITY_UNITS: &[&str] = &[
    "位", "比特", "字节", "字節", "个", "個", "次", "秒", "毫秒", "分钟", "分鐘", "小时", "小時", "天", "年", "bit", "byte", "ms", "sec",
    "min", "ビット", "バイト", "비트", "바이트",
];

/// [`key_value`] for `s[a..b]`, or six digits or more right after a separator that count nothing: 密钥为 739146 is a
/// key, 密钥为 2048 位 a size.
pub(super) fn key_at(s: &str, a: usize, b: usize) -> bool {
    let v = &s[a..b];
    if path_value(v) || version_value(v) {
        return false;
    }
    if key_value(v) {
        return true;
    }
    if v.len() < 6 || !v.bytes().all(|c| c.is_ascii_digit()) {
        return false;
    }
    let before = s[..a].trim_end_matches([' ', '\t', '"', '\'', '“', '「', '\\']);
    let after = s[b..].trim_start_matches([' ', '\t']);
    KEY_SEPARATORS.iter().any(|c| before.ends_with(c)) && !QUANTITY_UNITS.iter().any(|u| after.starts_with(u))
}

/// A value that looks like a secret, not code: letters and digits both, and not a call, a reference or a
/// placeholder of its own.
pub(super) fn secret_value(v: &str) -> bool {
    not_a_variable(v) && !v.starts_with("process.env") && !v.starts_with("os.") && has_digit(v) && has_letter(v)
}

/// A name in code, or a field read through one: Uint8Array, details.2, opts.token2.
static IDENT_PATH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*$").unwrap());

/// Turns away a value at `s[a..b]` that is code naming a secret, not the secret: a call (`privateKey:
/// toBase64Url(…)`), or, unquoted after a colon, a type or a read that code goes on from (`secretKey: Uint8Array;`).
/// A secret written in code is a string, so in quotes; one after = or at a line's end (.env files, logs, YAML) is
/// kept.
fn not_code(s: &str, a: usize, b: usize) -> bool {
    if !IDENT_PATH.is_match(&s[a..b]) {
        return true;
    }
    let rest = s[b..].trim_start_matches([' ', '\t']);
    if rest.starts_with('(') {
        return false;
    }
    let quoted = a > 0 && matches!(s.as_bytes()[a - 1], b'"' | b'\'');
    if quoted || !s[..a].trim_end_matches([' ', '\t']).ends_with(':') {
        return true;
    }
    rest.bytes().next().is_none_or(|c| !b";,)}]|?&<>".contains(&c))
}

/// Says the password at `s[a..b]`, in a URL's user:password@, is hidden by replacing it: it is not also written as
/// the URL's user name or as a part of its host or path, as postgres://postgres:postgres@localhost and a test
/// database named for its project write it. Anyone who reads the rest of the URL reads that password.
pub(super) fn hidden_in_url(s: &str, a: usize, b: usize) -> bool {
    let bytes = s.as_bytes();
    let pw = &s[a..b];
    let Some(i) = s[..a].rfind("//") else { return true };
    if bytes[a - 1] != b':' {
        return true;
    }
    if &s[i + 2..a - 1] == pw {
        return false; // the user name
    }
    // the host and the path, to the URL's end
    let mut end = b + 1;
    while end < bytes.len() && !b" \t\r\n\"'<>`\\)]}".contains(&bytes[end]) {
        end += 1;
    }
    !s[b + 1..end].split(|c: char| "/:.?#&=;,@".contains(c)).any(|part| part == pw)
}

/// False for words in lower case joined by hyphens, as a page's address names an article about SK hynix
/// (sk-hynix-third-quarter-profit). A key's characters are random: it has a capital, or a run of 16 or more with no
/// hyphen, or hex digits alone, as a UUID's groups are.
pub(super) fn not_a_slug(v: &str) -> bool {
    if v.bytes().any(|c| c.is_ascii_uppercase()) {
        return true;
    }
    let tail = v.strip_prefix("sk-").unwrap_or(v);
    if tail.bytes().all(|c| c == b'-' || c == b'_' || c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
        return true;
    }
    v.split(['-', '_']).any(|w| w.len() >= 16)
}

// What follows a secret's name and a colon or = is not always the secret: a place in a file
// (internal/auth/token.go:L643-669), a path to where one is kept (PRIVATE_KEY_PATH=~/.ssh/id_ed25519), code naming
// one (access_token = get_access_token_v2), a package's version ("js-tokens": "^4.0.0-beta.1"). A secret written
// down still is one: password=Passw0rd123, token: t0k3nValue2.

/// Where a value the assignment rules found can be a secret: not code, and not a place in a file, a path, a name in
/// code, a plugin's skill or a version.
pub(super) fn field_at(s: &str, a: usize, b: usize) -> bool {
    if !not_code(s, a, b) {
        return false;
    }
    let v = &s[a..b];
    if v.starts_with('=') || s[b..].starts_with("[REDACTED") {
        return false; // Go's :=, or an ordinary prefix next to a previously replaced suffix
    }
    !file_field(s.as_bytes(), a)
        && !line_ref(v)
        && !path_value(v)
        && !names_a_secret(v)
        && !skill_name(s, a, b)
        && !version_value(v)
}

/// A release's version as a manifest or a lock file pins it: a range's operator, numbers joined by dots, then a
/// pre-release's or a build's parts (-beta.1, -rc1, .post2, b1, +build.5).
static VERSION_RANGE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^(?:[~\^]|[<>=!~]=?|==)?[vV]?[0-9]+(?:\.[0-9]+)+",
        r"(?:[-+._]?(?:(?i:alpha|beta|rc|pre|preview|post|dev|canary|next|nightly|snapshot|release|final|ga|stable|build|incubating)[0-9]*|[abcmABCM][0-9]+|[0-9]+))*$",
    ))
    .unwrap()
});

fn version_value(v: &str) -> bool {
    VERSION_RANGE.is_match(v)
}

/// Words in lower case joined by hyphens: a plugin's, a skill's or a command's name.
static SKILL_SLUG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9]+(?:-[a-z0-9]+)+$").unwrap());

/// Says `s[a..b]` is the second half of plugin:skill (design-tokens:generate-v2): words in lower case joined by
/// hyphens on both sides of a colon with no space around it.
fn skill_name(s: &str, a: usize, b: usize) -> bool {
    let bytes = s.as_bytes();
    if a < 2 || bytes[a - 1] != b':' || !SKILL_SLUG.is_match(&s[a..b]) || not_a_slug(&s[a..b]) {
        return false;
    }
    let mut i = a - 1;
    while i > 0 && (bytes[i - 1].is_ascii_lowercase() || bytes[i - 1].is_ascii_digit() || bytes[i - 1] == b'-') {
        i -= 1;
    }
    i < a - 1
        && (i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || b"_.".contains(&bytes[i - 1])))
        && SKILL_SLUG.is_match(&s[i..a - 1])
}

/// A line or a range of lines, as an editor or a review names them: L643, L643-669, L12-L40, 643:12.
static LINE_REF: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^L?[0-9]+(?:[-–:]L?[0-9]+)*[.,;:]?$").unwrap());

fn line_ref(v: &str) -> bool {
    LINE_REF.is_match(v)
}

/// The extensions of files an agent reads and names with a line after them. Not .env, .txt, .key or .pem, whose
/// content is what a secret is kept in.
const SOURCE_EXT: &[&str] = &[
    "go", "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "py", "pyi", "rb", "rs", "java", "kt", "kts", "swift", "c",
    "h", "cc", "cpp", "cxx", "hpp", "hh", "m", "mm", "cs", "fs", "php", "scala", "dart", "lua", "zig", "nim", "ex", "exs",
    "erl", "hs", "ml", "clj", "r", "jl", "sh", "bash", "zsh", "fish", "ps1", "vue", "svelte", "astro", "md", "mdx", "rst",
    "sql", "proto", "graphql", "gradle", "html", "css", "scss", "less", "json", "jsonc", "yaml", "yml", "toml", "xml",
    "tf", "ipynb",
];

/// The `(start, end)` of the identifier immediately before `:` or `=` preceding `s[at]`.
fn field_name_before(s: &[u8], at: usize) -> Option<(usize, usize)> {
    let space = |c: u8| b" \t\"'\\".contains(&c);
    let mut i = at;
    while i > 0 && space(s[i - 1]) {
        i -= 1;
    }
    if i == 0 || s[i - 1] != b':' && s[i - 1] != b'=' {
        return None;
    }
    i -= 1;
    while i > 0 && space(s[i - 1]) {
        i -= 1;
    }
    let end = i;
    while i > 0 && (s[i - 1].is_ascii_alphanumeric() || b"_.-".contains(&s[i - 1])) {
        i -= 1;
    }
    (i < end).then_some((i, end))
}

/// Says the name before the value at `s[a]` is a file's, or a path's last part, not a field's: token.go:L643-669,
/// skills/secret-scanner:…
fn file_field(s: &[u8], a: usize) -> bool {
    let Some((i, end)) = field_name_before(s, a) else {
        return false;
    };
    if i > 0 && (s[i - 1] == b'/' || s[i - 1] == b'\\') {
        return true; // a path's last part
    }
    let name = &s[i..end];
    match name.iter().rposition(|&c| c == b'.') {
        Some(dot) if dot > 0 => {
            let ext = name[dot + 1..].to_ascii_lowercase();
            SOURCE_EXT.iter().any(|e| e.as_bytes() == ext.as_slice())
        }
        _ => false,
    }
}

/// The folders an absolute path starts at.
const PATH_ROOTS: &[&str] = &[
    "Users", "home", "tmp", "private", "var", "etc", "run", "opt", "usr", "mnt", "Volumes", "root", "srv", "data",
    "workspace", "workspaces", "app", "Applications", "Library", "System", "proc", "dev", "sys", "nix",
];

/// Says `v` is a file's or a folder's path: from home (~/), from here (./, ../), or from a root folder (/Users/…,
/// /tmp/…), with no + or = in it as base64 has.
fn path_value(v: &str) -> bool {
    if v.contains(['+', '=']) {
        return false;
    }
    if ["~/", "./", "../"].iter().any(|p| v.starts_with(p) && v.len() > p.len()) {
        return true;
    }
    let Some(rest) = v.strip_prefix('/') else { return false };
    match rest.split_once('/') {
        Some((first, rest)) if !rest.is_empty() => PATH_ROOTS.contains(&first),
        _ => false,
    }
}

/// The words of a name in code that say it holds a secret.
const SECRET_WORDS: &[&str] = &[
    "token", "tokens", "secret", "secrets", "password", "passwords", "passwd", "pwd", "key", "keys", "apikey", "credential",
    "credentials",
];

/// A name in code, read through others or not: camelCase, snake_case, SCREAMING_CASE, env.SECRET_V2.
static IDENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$").unwrap());

/// Says `v` is a name in code for a secret, not one: two words or more, one of them token, secret, password or key,
/// written as code writes a name (refreshToken2, generate_token_v2, env.SECRET_V2). Passw0rd123 is one word, and
/// SuperSecret2024 is a password, not how code names a value.
fn names_a_secret(v: &str) -> bool {
    if !IDENT.is_match(v) {
        return false;
    }
    if !v.as_bytes()[0].is_ascii_lowercase() && !v.contains(['_', '.']) {
        return false;
    }
    let mut words = 0;
    let mut named = false;
    for w in ident_words(v) {
        if !has_letter(w) {
            continue;
        }
        words += 1;
        let w = w.find(|c: char| c.is_ascii_digit()).map_or(w, |i| &w[..i]); // countTokens4o: Tokens
        if SECRET_WORDS.contains(&w.to_ascii_lowercase().as_str()) {
            named = true;
        }
    }
    words >= 2 && named
}

/// `v`'s words: split at _ and ., and where a capital starts a word in camelCase.
fn ident_words(v: &str) -> Vec<&str> {
    let mut out = Vec::new();
    for part in v.split(['_', '.']).filter(|p| !p.is_empty()) {
        let b = part.as_bytes();
        let mut start = 0;
        for i in 1..b.len() {
            if b[i].is_ascii_uppercase() && b[i - 1].is_ascii_lowercase() {
                out.push(&part[start..i]);
                start = i;
            }
        }
        out.push(&part[start..]);
    }
    out
}

// ---- ids ------------------------------------------------------------------------------------------------------

// An id a backend made (a UUID, 32 hex digits or more, a commit's or a digest's hex) is no credential by its shape:
// a piece of one is never a value of its own, and a whole one is a credential only in a field named for one
// (password=, api_key:, "refresh_token":), never one named for an id (secret_id), a cursor (next_page_token), a
// digest (secret_hash) or a bare "key".

/// Drops from `found` what is in an id of `s`, but for credentials named for one.
pub(super) fn no_ids(s: &str, found: &mut Vec<Span>) {
    let bytes = s.as_bytes();
    found.retain(|f| {
        let Some((l, r)) = id_around(bytes, f.start, f.end) else { return true };
        if f.start > l || f.end < r {
            return false; // a piece of an id
        }
        match f.kind {
            "SECRET" => {
                // a short digest after a key's name in a sentence (密钥为 5d41402abc4b2a76) is that key
                let words = field_words(bytes, l);
                credential_id(&words, &bytes[l..r]) || words == ["key"] && key_phrase(bytes, l)
            }
            _ => true,
        }
    });
}

/// The id that `s[a..b]` is in, or is: the run of hex digits and hyphens around it, when that run is a UUID, 32 hex
/// digits or more, or a short digest; or `s[a..b]` when it is an element token.
fn id_around(s: &[u8], a: usize, b: usize) -> Option<(usize, usize)> {
    if element_token(s, a, b) {
        return Some((a, b));
    }
    let (mut l, mut r) = (a, b);
    while l > 0 && hex_or_hyphen(s[l - 1]) {
        l -= 1;
    }
    while r < s.len() && hex_or_hyphen(s[r]) {
        r += 1;
    }
    while l < r && s[l] == b'-' {
        l += 1;
    }
    while r > l && s[r - 1] == b'-' {
        r -= 1;
    }
    if a < l || b > r || !s[l..r].iter().all(|&c| hex_or_hyphen(c)) || !id_shaped(&s[l..r]) {
        return None;
    }
    // a short digest is a word of its own, not the hex end of a longer one (a key's sk_…deadbeef…)
    if digest_shaped(&s[l..r]) && (l > 0 && word_byte(s[l - 1]) || r < s.len() && word_byte(s[r])) {
        return None;
    }
    Some((l, r))
}

/// An element token a computer-use driver made, s and 8 lowercase hex digits then a colon and an index
/// (s0000002a:14), or without the index the value of an element_token field.
fn element_token(s: &[u8], a: usize, b: usize) -> bool {
    if b - a < 9 || s[a] != b's' || a > 0 && word_byte(s[a - 1]) {
        return false;
    }
    if !s[a + 1..a + 9].iter().all(|&c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
        return false;
    }
    let mut end = a + 9;
    if end < s.len() && s[end] == b':' {
        let mut i = end + 1;
        while i < s.len() && s[i].is_ascii_digit() {
            i += 1;
        }
        if i == end + 1 {
            return false; // a colon and no index
        }
        end = i;
    }
    if b != a + 9 && b != end || end < s.len() && word_byte(s[end]) {
        return false;
    }
    end > a + 9 || field_words(s, a) == ["element", "token"]
}

fn hex_or_hyphen(c: u8) -> bool {
    c == b'-' || c.is_ascii_hexdigit()
}

static UUID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").unwrap()
});

/// Says `v`, hex digits and hyphens, is a UUID, 32 hex digits or more without a hyphen, or a shorter digest.
fn id_shaped(v: &[u8]) -> bool {
    let uuid = std::str::from_utf8(v).is_ok_and(|v| UUID.is_match(v));
    uuid || v.len() >= 32 && v.iter().all(|c| c.is_ascii_hexdigit()) || digest_shaped(v)
}

/// Says `v` is a hash's hex digits short of 32: 16 to 31 of them in one case, letters and digits both, as a short
/// commit, a 64-bit hash or a truncated sha256 is written.
fn digest_shaped(v: &[u8]) -> bool {
    if v.len() < 16 || v.len() >= 32 {
        return false;
    }
    let (mut lower, mut upper, mut digits) = (0, 0, 0);
    for &c in v {
        match c {
            b'0'..=b'9' => digits += 1,
            b'a'..=b'f' => lower += 1,
            b'A'..=b'F' => upper += 1,
            _ => return false,
        }
    }
    // a hash's digits are random: of 16, about 6 are letters and 10 digits
    let least = 3.max(v.len() / 8);
    (lower == 0 || upper == 0) && lower + upper >= least && digits >= least
}

/// Whether a whole identifier-shaped value is a credential in this field. Plain text and JSON share the
/// contextual exclusions; the shape alone never exempts a real api_key or token.
fn credential_id(words: &[String], value: &[u8]) -> bool {
    digest_shaped(value) && words.is_empty() || credential_words(words)
}

pub(super) fn contextual_identifier(key: &str, value: &str) -> bool {
    // Command output and formatted configuration can pad references; classify their shape without changing
    // the original bytes or learning them as credentials.
    let value = value.trim();
    secret_name(key) && id_shaped(value.as_bytes()) && !credential_id(&name_words(key.as_bytes()), value.as_bytes())
}

/// A credential's name, excluding identifiers, cursors, digests, lookups and a bare key.
fn credential_words(words: &[String]) -> bool {
    if words.len() < 2 && words.first().is_none_or(|w| w == "key") || words == ["element", "token"] {
        return false;
    }
    if matches!(words.last().map(String::as_str), Some("id" | "ids" | "uuid" | "guid")) {
        return false;
    }
    !words.iter().any(|w| {
        matches!(
            w.as_str(),
            "page" | "next" | "cursor" | "continuation" | "csrf" | "xsrf" | "trace" | "request" | "idempotency" | "sync"
                | "nonce" | "hash" | "digest" | "checksum" | "sha" | "fingerprint" | "etag"
                // a key for finding data, not for getting in: cache_key, object_key
                | "cache" | "commit" | "object" | "blob" | "file" | "content" | "revision" | "rev" | "partition"
                | "shard" | "bucket" | "dedup" | "dedupe" | "lookup" | "row" | "sort"
        )
    })
}

/// Says the bare key whose value starts at `s[at]` is the second word of a credential's name: api key, access key,
/// secret key, private key.
fn key_phrase(s: &[u8], at: usize) -> bool {
    let before = s[at.saturating_sub(24)..at].to_ascii_lowercase();
    let Some(i) = before.windows(3).rposition(|w| w == b"key") else { return false };
    let mut end = i;
    while end > 0 && before[end - 1] == b' ' {
        end -= 1;
    }
    let before = &before[..end];
    ["api", "access", "secret", "private", "signing", "license", "licence"].iter().any(|w| {
        before.ends_with(w.as_bytes()) && (before.len() == w.len() || !word_byte(before[before.len() - w.len() - 1]))
    })
}

/// The words of the name of the field whose value starts at `s[at]`, none where no field's name is before it.
fn field_words(s: &[u8], at: usize) -> Vec<String> {
    match field_name_before(s, at) {
        Some((j, i)) => name_words(&s[j..i]),
        None => Vec::new(),
    }
}

/// A field's name's words in lower case: next_page_token, nextPageToken and X-Next-Page-Token are next, page, token.
fn name_words(name: &[u8]) -> Vec<String> {
    let mut out = Vec::new();
    let mut w = String::new();
    for (i, &c) in name.iter().enumerate() {
        match c {
            b'_' | b'-' | b'.' => {
                if !w.is_empty() {
                    out.push(std::mem::take(&mut w));
                }
            }
            b'A'..=b'Z' => {
                if i > 0 && name[i - 1].is_ascii_lowercase() && !w.is_empty() {
                    out.push(std::mem::take(&mut w));
                }
                w.push(c.to_ascii_lowercase() as char);
            }
            _ => w.push(c as char),
        }
    }
    if !w.is_empty() {
        out.push(w);
    }
    out
}
