use base64ct::Encoding;
use sha2::{Digest, Sha256};

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

/// First 16 lowercase hex characters of SHA-256 (64-bit collision-free digest for local `project_key`).
pub fn sha256_16(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    hex::encode(&digest[..8])
}

pub fn sha256_128(data: &[u8]) -> [u8; 16] {
    let digest = Sha256::digest(data);
    let mut out = [0u8; 16];
    out.copy_from_slice(&digest[..16]);
    out
}

pub fn xxh3_64(data: &[u8]) -> u64 {
    xxhash_rust::xxh3::xxh3_64(data)
}

pub fn is_hash(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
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

pub fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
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

/// URL-safe base64 without padding.
pub fn base64url_encode(data: &[u8]) -> String {
    base64ct::Base64UrlUnpadded::encode_string(data)
}

/// Compact base64url `serde` adapters so internal sans-I/O plan/outcome structs serialize
/// directly to small JSON RPC payloads without per-crate `*Dto` wrappers.
pub mod serde_b64 {
    use serde::{Deserialize, Deserializer, Serializer, de};

    use super::{base64_decode, base64url_encode};

    pub mod vec {
        use super::*;
        pub fn serialize<S: Serializer>(bytes: &[u8], s: S) -> Result<S::Ok, S::Error> {
            s.serialize_str(&base64url_encode(bytes))
        }
        pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
            let raw = String::deserialize(d)?;
            base64_decode(&raw).ok_or_else(|| de::Error::custom("invalid base64url bytes"))
        }
    }

    pub mod opt_vec {
        use super::*;
        pub fn serialize<S: Serializer>(
            bytes: &Option<Vec<u8>>,
            s: S,
        ) -> Result<S::Ok, S::Error> {
            match bytes {
                Some(b) => s.serialize_some(&base64url_encode(b)),
                None => s.serialize_none(),
            }
        }
        pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Vec<u8>>, D::Error> {
            let opt = Option::<String>::deserialize(d)?;
            opt.map(|raw| {
                base64_decode(&raw).ok_or_else(|| de::Error::custom("invalid base64url bytes"))
            })
            .transpose()
        }
    }

    pub mod array {
        use super::*;
        pub fn serialize<const N: usize, S: Serializer>(
            bytes: &[u8; N],
            s: S,
        ) -> Result<S::Ok, S::Error> {
            s.serialize_str(&base64url_encode(bytes))
        }
        pub fn deserialize<'de, const N: usize, D: Deserializer<'de>>(
            d: D,
        ) -> Result<[u8; N], D::Error> {
            let raw = String::deserialize(d)?;
            let v =
                base64_decode(&raw).ok_or_else(|| de::Error::custom("invalid base64url bytes"))?;
            v.try_into()
                .map_err(|_| de::Error::custom(format!("expected {N} bytes")))
        }
    }

    pub mod roaring_bitmap {
        use super::*;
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

/// Decodes standard or URL-safe base64, with or without padding; ASCII whitespace is skipped.
pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let (mut acc, mut bits) = (0u32, 0u32);
    let mut padding = false;
    for b in s.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => {
                padding = true;
                continue;
            }
            b if b.is_ascii_whitespace() => continue,
            _ => return None,
        };
        if padding {
            return None;
        }
        acc = acc << 6 | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    (bits < 6).then_some(out)
}

/// The last path component, for both `/` and `\` separators.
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

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { yoe + era * 400 + 1 } else { yoe + era * 400 }, m, d)
}

/// Parses `YYYY-MM-DDTHH:MM:SS[.fff][Z|±HH:MM]` into Unix milliseconds. A missing offset means UTC.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let num = |from: usize, len: usize| -> Option<i64> {
        let part = b.get(from..from + len)?;
        part.iter().all(u8::is_ascii_digit).then(|| std::str::from_utf8(part).ok()?.parse().ok())?
    };
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't' | b' ') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let (year, month, day) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
    let (hour, minute, second) = (num(11, 2)?, num(14, 2)?, num(17, 2)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let mut i = 19;
    let mut millis = 0;
    if b.get(i) == Some(&b'.') {
        i += 1;
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        let digits = &s[start..i];
        if digits.is_empty() {
            return None;
        }
        let padded = format!("{:0<3}", &digits[..digits.len().min(3)]);
        millis = padded.parse::<i64>().ok()?;
    }
    let offset_min = match b.get(i) {
        None => 0,
        Some(b'Z' | b'z') if i + 1 == b.len() => 0,
        Some(sign @ (b'+' | b'-')) if b.len() == i + 6 && b[i + 3] == b':' => {
            let minutes = num(i + 1, 2)? * 60 + num(i + 4, 2)?;
            if *sign == b'+' { minutes } else { -minutes }
        }
        _ => return None,
    };
    let days = days_from_civil(year, month, day);
    Some(((days * 24 + hour) * 60 + minute - offset_min) * 60_000 + second * 1000 + millis)
}

pub fn format_iso_ms(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3_600_000,
        rem / 60_000 % 60,
        rem / 1000 % 60,
        rem % 1000
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_round_trip() {
        let ms = parse_iso_ms("2024-12-03T14:00:01.250Z").unwrap();
        assert_eq!(ms, 1733234401250);
        assert_eq!(format_iso_ms(ms), "2024-12-03T14:00:01.250Z");
        assert_eq!(parse_iso_ms("2024-12-03T15:00:01.25+01:00"), Some(ms));
        assert_eq!(parse_iso_ms("2024-12-03T14:00:01"), Some(1733234401000));
        assert_eq!(parse_iso_ms("1969-12-31T23:59:59.999Z"), Some(-1));
        assert_eq!(parse_iso_ms("garbage"), None);
    }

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
