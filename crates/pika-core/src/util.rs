use sha2::{Digest, Sha256};

pub use edge_store::util::{
    base64_decode, base64url_encode, escape_html, format_iso_ms, parse_iso_ms, sha256_128, xxh3_64,
};

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

/// First 16 lowercase hex characters of SHA-256 (64-bit collision-free digest for local `project_key`).
pub fn sha256_16(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    hex::encode(&digest[..8])
}

pub fn is_hash(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn normalize_room_name(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed.strip_prefix('#').unwrap_or(trimmed)
}

pub fn valid_room_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub fn room_name(raw: &str) -> Option<&str> {
    Some(normalize_room_name(raw)).filter(|name| valid_room_name(name))
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(block.map(|b| b ^ 0x36));
    inner.update(message);
    let mut outer = Sha256::new();
    outer.update(block.map(|b| b ^ 0x5c));
    outer.update(inner.finalize());
    outer.finalize().into()
}

/// Cuts `s` to at most `max` characters.
pub fn cut_chars(s: &str, max: usize) -> &str {
    match s.char_indices().nth(max) {
        Some((i, _)) => &s[..i],
        None => s,
    }
}

/// Collapses leading/trailing whitespace & control chars and replaces inner control chars with spaces.
pub fn one_line(s: &str) -> String {
    let blank = |c: char| c.is_whitespace() || c.is_control();
    s.trim_matches(blank)
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

/// Cuts `s` to at most `max` bytes at a character boundary.
pub fn cut_bytes(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Parses JSON like `serde_json::from_str`, but on failure retries with every `\uXXXX` escape of an unpaired UTF-16
/// surrogate replaced by `\uFFFD`.
pub fn parse_json_lenient(text: &str) -> serde_json::Result<serde_json::Value> {
    serde_json::from_str(text).or_else(|e| match replace_lone_surrogates(text) {
        Some(fixed) => serde_json::from_str(&fixed),
        None => Err(e),
    })
}

fn surrogate_escape(b: &[u8], i: usize) -> Option<u16> {
    let hex = b.get(i..i + 6).filter(|e| e.starts_with(b"\\u"))?;
    let n = u16::from_str_radix(std::str::from_utf8(&hex[2..]).ok()?, 16).ok()?;
    (0xD800..=0xDFFF).contains(&n).then_some(n)
}

pub(crate) fn replace_lone_surrogates(text: &str) -> Option<String> {
    let b = text.as_bytes();
    let mut out = String::new();
    let (mut copied, mut i) = (0, 0);
    while i < b.len() {
        if b[i] != b'\\' {
            i += 1;
            continue;
        }
        let Some(n) = surrogate_escape(b, i) else {
            i += 2;
            continue;
        };
        if n < 0xDC00 && surrogate_escape(b, i + 6).is_some_and(|low| low >= 0xDC00) {
            i += 12;
            continue;
        }
        out.push_str(&text[copied..i]);
        out.push_str("\\uFFFD");
        i += 6;
        copied = i;
    }
    (copied > 0).then(|| out + &text[copied..])
}

/// Percent-encodes everything but RFC 3986 unreserved characters, for one URL path segment.
pub fn encode_path_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Compact base64url `serde` adapters (`edge_store::util::serde_b64`) plus the search-only
/// `roaring_bitmap` adapter, which stays in `pika-core` (`RFC-009` §3.2).
pub mod serde_b64 {
    pub use edge_store::util::serde_b64::*;

    pub mod roaring_bitmap {
        use serde::{Deserialize, Deserializer, Serializer, de};
        use super::super::{base64_decode, base64url_encode};
        use roaring::RoaringBitmap;

        pub fn serialize<S: Serializer>(bm: &RoaringBitmap, s: S) -> Result<S::Ok, S::Error> {
            let mut buf = Vec::with_capacity(bm.serialized_size());
            bm.serialize_into(&mut buf)
                .map_err(serde::ser::Error::custom)?;
            s.serialize_str(&base64url_encode(&buf))
        }
        pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<RoaringBitmap, D::Error> {
            let raw = String::deserialize(d)?;
            let buf =
                base64_decode(&raw).ok_or_else(|| de::Error::custom("invalid base64url bitmap"))?;
            RoaringBitmap::deserialize_from(&buf[..]).map_err(de::Error::custom)
        }
    }
}


pub fn basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches(['/', '\\']);
    trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed)
}

/// The bare name of a model id, as pika shows it.
pub fn bare_model(id: &str) -> &str {
    let id = id.trim();
    let name = id.rsplit('/').next().unwrap_or(id);
    let name = name.split('@').next().unwrap_or(name).trim();
    if name.is_empty() { id } else { name }
}

/// If `path` is inside a managed `.git/herder/worktrees/<name>` worktree,
/// returns the main checkout root path prefix before `/.git/herder/worktrees/`.
pub fn worktree_root(path: &str) -> Option<&str> {
    let parts: Vec<_> = path.split(['/', '\\']).filter(|part| !part.is_empty()).collect();
    if parts.iter().any(|part| matches!(*part, "." | "..")) {
        return None;
    }
    let has_valid_herder_worktree = parts.windows(5).rev().any(|w| {
        w[1] == ".git" && w[2] == "herder" && w[3] == "worktrees" && valid_project(w[0])
    });
    if !has_valid_herder_worktree {
        return None;
    }
    for marker in ["/.git/herder/worktrees/", "\\.git\\herder\\worktrees\\"] {
        if let Some(pos) = path.rfind(marker)
            && pos > 0
        {
            return Some(&path[..pos]);
        }
    }
    None
}

/// Canonicalizes a project root path for stable `local:<node_id>:<sha256_16(root)>` hashing.
/// Strips managed worktree suffixes and redundant trailing separators (preserving `/` and `C:\`).
pub fn canonicalize_project_root(path: &str) -> String {
    let trimmed = path.trim();
    let root = worktree_root(trimmed).unwrap_or(trimmed);
    if root == "/" || root == "\\" {
        return root.to_owned();
    }
    // Preserve Windows drive root like `C:\` or `C:/`.
    let bytes = root.as_bytes();
    if bytes.len() == 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\') {
        return root.to_owned();
    }
    let stripped = root.trim_end_matches(['/', '\\']);
    if stripped.is_empty() {
        root.chars().next().map_or_else(String::new, |c| c.to_string())
    } else {
        stripped.to_owned()
    }
}

pub fn normalize_repository(url: &str) -> Option<String> {
    let (scheme, rest) = url.trim().split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "https" && scheme != "http" {
        return None;
    }
    let (authority, path) = rest.split_at(rest.find(['/', '?', '#']).unwrap_or(rest.len()));
    if authority.contains('@') {
        return None;
    }
    let mut path = path.trim_end_matches('/');
    if let Some(stripped) = path.strip_suffix(".git") {
        path = stripped.trim_end_matches('/');
    }
    let url = format!("{scheme}://{}{path}", authority.to_ascii_lowercase());
    valid_repository(&url).then_some(url)
}

pub fn repository_label(url: &str) -> String {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let path = rest.split(['?', '#']).next().unwrap_or_default();
    path.rsplit('/').find(|s| valid_project(s)).unwrap_or(path).to_owned()
}

/// Canonical remote `project_key`: `repo:<normalized-url>` (matching `memory.rs`).
pub fn repo_project_key(repository: &str) -> Option<String> {
    normalize_repository(repository).map(|url| format!("repo:{url}"))
}

/// Canonical local-only `project_key`: `local:<node_id>:<sha256_16(canonical_root)>`.
pub fn local_project_key(node_id: &str, canonical_root: &str) -> String {
    let root = canonicalize_project_root(canonical_root);
    format!("local:{node_id}:{}", sha256_16(root.as_bytes()))
}

pub fn is_canonical_repo_project_key(key: &str) -> bool {
    key.strip_prefix("repo:")
        .is_some_and(|url| normalize_repository(url).as_deref() == Some(url))
}

pub fn is_canonical_local_project_key(key: &str) -> bool {
    let Some(rest) = key.strip_prefix("local:") else {
        return false;
    };
    let Some((node_id, hash)) = rest.rsplit_once(':') else {
        return false;
    };
    !node_id.is_empty()
        && node_id.len() <= 128
        && !node_id.chars().any(|c| c.is_control() || c.is_whitespace() || c == ':')
        && hash.len() == 16
        && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_canonical_project_key(key: &str) -> bool {
    is_canonical_repo_project_key(key) || is_canonical_local_project_key(key)
}

pub fn valid_project_key(key: &str) -> bool {
    is_canonical_project_key(key)
}

pub fn valid_project(name: &str) -> bool {
    !name.trim().is_empty()
        && name.len() <= 1024
        && !name.chars().any(|c| c.is_control() || c == '/' || c == '\\')
        && !matches!(name, "." | "..")
}

pub fn valid_repository(url: &str) -> bool {
    if url.len() > 2048 || url.chars().any(|c| c.is_whitespace() || c.is_control() || c == '\\') {
        return false;
    }
    let Some(rest) = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://")) else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let (host, port) = authority.split_once(':').unwrap_or((authority, ""));
    !host.is_empty()
        && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        && (authority.len() == host.len()
            || (!port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_herder_worktree_roots() {
        for (path, root) in [
            ("/home/me/widgets/.git/herder/worktrees/run-1/step-1/src", "/home/me/widgets"),
            (r"C:\code\my repo\.git\herder\worktrees\run-1\src", r"C:\code\my repo"),
            ("/code/仓库/.git/herder/worktrees/task", "/code/仓库"),
            ("/code/outer/.git/herder/worktrees/task/inner/.git/herder/worktrees/run/step", "/code/outer/.git/herder/worktrees/task/inner"),
        ] {
            assert_eq!(worktree_root(path), Some(root), "{path}");
        }
        for path in [
            "/code/widgets-feature/src",
            "/tmp/pi-agent-abcd",
            "/code/widgets/herder/worktrees/task",
            "/code/widgets/.git/unknown/worktrees/task",
            "/code/widgets/.git/herder/worktrees",
            "/code/widgets/.git/modules/sub",
            "/.git/herder/worktrees/task",
            "/code/widgets/.git/herder/worktrees/task/../../other",
        ] {
            assert_eq!(worktree_root(path), None, "{path}");
        }
    }

    #[test]
    fn client_project_names_are_valid() {
        let vectors: serde_json::Value =
            serde_json::from_str(include_str!("../../../docs/specs/project-names.json")).unwrap();
        for case in vectors["cases"].as_array().unwrap() {
            if let Some(name) = case["expected"].as_str() {
                assert!(valid_project(name), "{case}");
            }
        }
        for name in [" ", "\u{3000}", "a\u{85}b"] {
            assert!(!valid_project(name), "{name:?}");
        }
    }

    #[test]
    fn project_names_and_repository_links() {
        for name in ["widgets", "my repo", "仓库", "a.b"] {
            assert!(valid_project(name), "{name}");
        }
        for name in ["", "  ", ".", "..", "a/b", "a\\b", "a\nb", &"x".repeat(1025)] {
            assert!(!valid_project(name), "{name}");
        }
        for url in [
            "https://github.com/minhuw/pi-extensions",
            "http://10.0.0.2:3000/team/proj",
            "https://git.example.com",
        ] {
            assert!(valid_repository(url), "{url}");
        }
        let long = format!("https://github.com/{}", "a".repeat(2048));
        for url in [
            "javascript:alert(1)",
            "ftp://github.com/a/b",
            "https://",
            "https:///a/b",
            "https://user:pw@github.com/a/b",
            "https://token@github.com/a/b",
            "https://github.com/a b",
            "https://github.com/a\tb",
            "https://github.com/a\u{85}b",
            "https://evil.com\\github.com/a",
            "https://[::1]/a",
            "https://github.com:/a",
            "https://github.com:99999x/a",
            "HTTPS://github.com/a/b",
            long.as_str(),
        ] {
            assert!(!valid_repository(url), "{url}");
        }
    }

    #[test]
    fn bare_model_names() {
        for (id, bare) in [
            ("codex/gpt-6.1-sol", "gpt-6.1-sol"),
            ("auto/claude-opus-5-5", "claude-opus-5-5"),
            ("mercerrouter/claude-opus-5-5", "claude-opus-5-5"),
            ("claude/claude-opus-5-5", "claude-opus-5-5"),
            ("deepseek/deepseek-flash", "deepseek-flash"),
            ("kimi/k3.1-pro", "k3.1-pro"),
            ("grok/grok-4.7", "grok-4.7"),
            ("grok-4.7@500k", "grok-4.7"),
            ("grok/grok-4.7@500k", "grok-4.7"),
            ("google/gemini-3.5-flash", "gemini-3.5-flash"),
            ("magpie/codex/gpt-6-luna", "gpt-6-luna"),
            ("gpt-6.1-sol", "gpt-6.1-sol"),
            ("  codex/ gpt-6.1-sol  ", "gpt-6.1-sol"),
            ("model@a@b", "model"),
            ("仓库/模型", "模型"),
            ("codex/", "codex/"),
            (" @500k ", "@500k"),
            ("a/@x", "a/@x"),
            ("/", "/"),
            ("", ""),
            ("   ", ""),
        ] {
            assert_eq!(bare_model(id), bare, "{id:?}");
            assert_eq!(bare_model(bare_model(id)), bare_model(id), "idempotent for {id:?}");
        }
    }

    #[test]
    fn hmac_matches_rfc4231() {
        let key = [0x0bu8; 20];
        assert_eq!(
            hex::encode(hmac_sha256(&key, b"Hi There")),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }

    #[test]
    fn helpers_and_hashes() {
        assert_eq!(cut_chars("héllo", 2), "hé");
        assert_eq!(basename("/a/b/repo/"), "repo");
        assert_eq!(basename("C:\\x\\y"), "y");
        assert_eq!(cut_bytes("héllo", 2), "h");
        assert_eq!(escape_html("<a href='x'>&\""), "&lt;a href=&#39;x&#39;&gt;&amp;&quot;");
        assert_eq!(encode_path_segment("a b/ü-1"), "a%20b%2F%C3%BC-1");
        assert_eq!(sha256_128(b"abc"), &Sha256::digest(b"abc")[..16]);
        assert_eq!(xxh3_64(b"abc"), xxhash_rust::xxh3::xxh3_64(b"abc"));
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(!constant_time_eq(b"secret", b"secrex"));
        assert!(!constant_time_eq(b"secret", b"sec"));
    }

    #[test]
    fn lone_surrogate_escapes_parse_as_replacement_characters() {
        let parse = |text: &str| parse_json_lenient(text).unwrap();
        assert_eq!(parse(r#""a\ud83d""#), "a\u{fffd}");
        assert_eq!(
            parse(r#"["\udc00x", "\ud83d\ude00", "\\ud83d", "\uD83D\uD83D\uDE00"]"#),
            serde_json::json!(["\u{fffd}x", "😀", "\\ud83d", "\u{fffd}😀"])
        );
        assert_eq!(
            parse(r#"{"k": "\ud83d\n\ud83d"}"#),
            serde_json::json!({ "k": "\u{fffd}\n\u{fffd}" })
        );
        assert!(parse_json_lenient(r#"{"k": "\ud83d"#).is_err());
        assert!(parse_json_lenient("nope").is_err());
    }

    #[test]
    fn base64() {
        for (plain, encoded) in [
            ("", ""),
            ("f", "Zg"),
            ("fo", "Zm8"),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg"),
            ("\u{ff}\u{fe}?", "w7_Dvj8"),
        ] {
            assert_eq!(base64url_encode(plain.as_bytes()), encoded);
            assert_eq!(base64_decode(encoded).unwrap(), plain.as_bytes());
        }
        assert_eq!(base64_decode("aGVs\nbG8=").unwrap(), b"hello");
        assert_eq!(base64_decode("w7/Dvj8=").unwrap(), "\u{ff}\u{fe}?".as_bytes());
        assert!(base64_decode("a").is_none());
        assert!(base64_decode("ab=c").is_none());
        assert!(base64_decode("a*b").is_none());
    }
}
