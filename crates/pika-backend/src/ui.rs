use std::collections::BTreeMap;

use pika_core::util::escape_html;

/// The Content-Security-Policy of every UI response while nodes are on (see "Server hardening" in `docs/specs/NODE.md`).
pub const CONTENT_SECURITY_POLICY: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

pub const PLACEHOLDER_HTML: &str = "<!doctype html>\n<html lang=\"en\">\n<head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>pika</title></head>\n<body style=\"font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; color: #37352f\">\n<div id=\"root\"></div>\n<h1 style=\"font-weight: 600\">pika</h1>\n<p>The server is running, but this build does not include the web UI. Build <code>apps/web</code> and rebuild the binary.</p>\n</body>\n</html>\n";

#[derive(Debug, Clone)]
pub struct UiAsset {
    pub bytes: Vec<u8>,
    pub content_type: String,
}

pub trait UiAssetStore: Send + Sync {
    fn get_asset(&self, rel_path: &str) -> Option<UiAsset>;
}

pub trait AssetFetchBackend {
    fn fetch_asset<'a>(
        &'a self,
        rel_path: &'a str,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<UiAsset>> + 'a>>;
}

impl AssetFetchBackend for MapUiAssets {
    fn fetch_asset<'a>(
        &'a self,
        rel_path: &'a str,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<UiAsset>> + 'a>> {
        Box::pin(async move { self.get_asset(rel_path) })
    }
}

fn is_non_ui_namespace(rel_path: &str) -> bool {
    let trimmed = rel_path.trim_start_matches('/').trim_end_matches('/');
    matches!(trimmed, "api" | "auth" | "__internal")
        || trimmed.starts_with("api/")
        || trimmed.starts_with("auth/")
        || trimmed.starts_with("__internal/")
}

pub fn is_ui_candidate_request(method: &str, rel_path: &str) -> bool {
    if method != "GET" && method != "HEAD" {
        return false;
    }
    !is_non_ui_namespace(rel_path)
}

pub async fn prefetch_ui_assets<B: AssetFetchBackend + ?Sized>(
    backend: &B,
    method: &str,
    rel_path: &str,
) -> MapUiAssets {
    let mut map = MapUiAssets::new();
    if method != "GET" && method != "HEAD" {
        return map;
    }
    if is_non_ui_namespace(rel_path) {
        return map;
    }
    let trimmed = rel_path.trim_start_matches('/');
    if trimmed.starts_with("assets/") {
        if let Some(asset) = backend.fetch_asset(trimmed).await {
            map.insert(trimmed, asset.content_type, asset.bytes);
        }
        return map;
    }
    if !trimmed.is_empty()
        && !trimmed.ends_with(".html")
        && let Some(asset) = backend.fetch_asset(trimmed).await
    {
        let is_html = asset
            .content_type
            .to_ascii_lowercase()
            .starts_with("text/html");
        if !is_html {
            map.insert(trimmed, asset.content_type, asset.bytes);
            return map;
        }
    }
    if let Some(index) = backend.fetch_asset("index.html").await {
        map.insert("index.html", index.content_type, index.bytes);
    }
    map
}

#[derive(Debug, Default, Clone)]
pub struct MapUiAssets {
    files: BTreeMap<String, UiAsset>,
}

impl MapUiAssets {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&mut self, path: impl Into<String>, content_type: impl Into<String>, bytes: Vec<u8>) {
        let key = path.into().trim_start_matches('/').to_owned();
        self.files.insert(
            key,
            UiAsset {
                bytes,
                content_type: content_type.into(),
            },
        );
    }
}

impl UiAssetStore for MapUiAssets {
    fn get_asset(&self, rel_path: &str) -> Option<UiAsset> {
        let key = rel_path.trim_start_matches('/');
        self.files.get(key).cloned()
    }
}

#[derive(Debug, Clone)]
pub struct UiResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl UiResponse {
    fn new(status: u16, content_type: &str, body: Vec<u8>) -> Self {
        Self {
            status,
            headers: vec![("content-type".to_owned(), content_type.to_owned())],
            body,
        }
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        let target = name.to_ascii_lowercase();
        self.headers
            .iter()
            .find(|(k, _)| k.to_ascii_lowercase() == target)
            .map(|(_, v)| v.as_str())
    }
}

/// Normalize a base prefix to `""` (root) or `"/prefix"` without trailing slash.
pub fn normalize_base(base: &str) -> String {
    let trimmed = base.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "/" {
        String::new()
    } else if trimmed.starts_with('/') {
        trimmed.to_owned()
    } else {
        format!("/{trimmed}")
    }
}

/// Build the effective browser base path for a given app base and user mount.
pub fn user_mount_base(app_base: &str, uid: &str, is_explicit_user_mount: bool) -> String {
    let base = normalize_base(app_base);
    if is_explicit_user_mount {
        if base.is_empty() {
            format!("/u/{uid}")
        } else {
            format!("{base}/u/{uid}")
        }
    } else {
        base
    }
}

/// Inject `<meta name="pika-base" content="...">` right after `<head>` (without adding `<base>`).
pub fn inject_base(html: &str, base: &str) -> String {
    let norm = normalize_base(base);
    let meta_base = if norm.is_empty() { "/" } else { norm.as_str() };
    let escaped = escape_html(meta_base);
    let meta = format!(r#"<meta name="pika-base" content="{escaped}">"#);
    let cleaned = strip_base_tags(html);
    let cleaned_lower = cleaned.to_ascii_lowercase();
    if let Some(pos) = cleaned_lower.find("<head")
        && let Some(gt_rel) = cleaned[pos..].find('>')
    {
        let insert_at = pos + gt_rel + 1;
        let mut out = String::with_capacity(cleaned.len() + meta.len());
        out.push_str(&cleaned[..insert_at]);
        out.push_str(&meta);
        out.push_str(&cleaned[insert_at..]);
        return out;
    }
    if cleaned_lower.starts_with("<!doctype")
        && let Some(gt) = cleaned.find('>')
    {
        let insert_at = gt + 1;
        return format!("{}{}{}", &cleaned[..insert_at], meta, &cleaned[insert_at..]);
    }
    format!("{meta}{cleaned}")
}

fn strip_base_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(lt) = rest.find('<') {
        out.push_str(&rest[..lt]);
        let after_lt = &rest[lt..];
        if let Some(gt) = after_lt.find('>') {
            let tag = &after_lt[..=gt];
            let tag_lower = tag.to_ascii_lowercase();
            let is_base_tag = tag_lower.starts_with("<base ") || tag_lower == "<base>";
            let is_pika_meta = tag_lower.starts_with("<meta ")
                && (tag_lower.contains("name=\"pika-base\"")
                    || tag_lower.contains("name='pika-base'"));
            if !is_base_tag && !is_pika_meta {
                out.push_str(tag);
            }
            rest = &after_lt[gt + 1..];
        } else {
            out.push_str(after_lt);
            rest = "";
        }
    }
    out.push_str(rest);
    out
}

/// Prefix relative `src="..."` and `href="..."` attributes with `{base}/...` (never touching external/absolute/fragment/data URLs).
pub fn absolute_urls(html: &str, base: &str) -> String {
    let base = normalize_base(base);
    let prefix = if base.is_empty() {
        "/".to_owned()
    } else {
        format!("{base}/")
    };
    let mut out = rewrite_attr_urls(html, "src=\"", '"', &prefix);
    out = rewrite_attr_urls(&out, "src='", '\'', &prefix);
    out = rewrite_attr_urls(&out, "href=\"", '"', &prefix);
    out = rewrite_attr_urls(&out, "href='", '\'', &prefix);
    out
}

fn is_relative_asset_url(val: &str) -> bool {
    let trimmed = val.trim();
    let has_scheme = trimmed.split_once(':').is_some_and(|(scheme, _)| {
        !scheme.is_empty() && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c))
    });
    !(trimmed.is_empty() || trimmed.starts_with('/') || trimmed.starts_with('#') || has_scheme)
}

fn rewrite_attr_urls(html: &str, needle: &str, quote: char, prefix: &str) -> String {
    let mut out = String::with_capacity(html.len() + 32);
    let mut idx = 0usize;
    let bytes = html.as_bytes();
    while idx < html.len() {
        let rest = &html[idx..];
        let Some(found) = find_ascii_case_insensitive(rest, needle) else {
            out.push_str(rest);
            break;
        };
        let attr_start = idx + found;
        // Make sure needle isn't inside a longer identifier like data-src="
        let is_boundary = attr_start == 0
            || bytes[attr_start - 1].is_ascii_whitespace();
        let val_start = attr_start + needle.len();
        out.push_str(&html[idx..val_start]);
        if let Some(end_rel) = html[val_start..].find(quote) {
            let val = &html[val_start..val_start + end_rel];
            if is_boundary && is_relative_asset_url(val) {
                let cleaned = val.strip_prefix("./").unwrap_or(val);
                out.push_str(prefix);
                out.push_str(cleaned);
            } else {
                out.push_str(val);
            }
            out.push(quote);
            idx = val_start + end_rel + 1;
        } else {
            out.push_str(&html[val_start..]);
            break;
        }
    }
    out
}

fn find_ascii_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return None;
    }
    h.windows(n.len()).position(|w| w.eq_ignore_ascii_case(n))
}

pub fn rewrite_spa_html(html: &str, base: &str) -> String {
    let with_urls = absolute_urls(html, base);
    inject_base(&with_urls, base)
}

pub fn content_type_for_path(rel_path: &str) -> &'static str {
    let lower = rel_path.to_ascii_lowercase();
    if lower.ends_with(".js") || lower.ends_with(".mjs") {
        "application/javascript; charset=utf-8"
    } else if lower.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if lower.ends_with(".html") || lower.ends_with(".htm") {
        "text/html; charset=utf-8"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".ico") {
        "image/x-icon"
    } else if lower.ends_with(".json") || lower.ends_with(".map") {
        "application/json; charset=utf-8"
    } else if lower.ends_with(".woff2") {
        "font/woff2"
    } else if lower.ends_with(".woff") {
        "font/woff"
    } else if lower.ends_with(".ttf") {
        "font/ttf"
    } else if lower.ends_with(".wasm") {
        "application/wasm"
    } else if lower.ends_with(".txt") {
        "text/plain; charset=utf-8"
    } else {
        "application/octet-stream"
    }
}

pub fn serve_ui(
    method: &str,
    rel_path: &str,
    mount_base: &str,
    nodes_enabled: bool,
    assets: Option<&dyn UiAssetStore>,
) -> UiResponse {
    let mut resp = serve_ui_inner(method, rel_path, mount_base, assets);
    if nodes_enabled {
        resp.headers.push((
            "content-security-policy".to_owned(),
            CONTENT_SECURITY_POLICY.to_owned(),
        ));
    }
    resp
}

fn serve_ui_inner(
    method: &str,
    rel_path: &str,
    mount_base: &str,
    assets: Option<&dyn UiAssetStore>,
) -> UiResponse {
    if method != "GET" && method != "HEAD" {
        let mut resp = UiResponse::new(
            405,
            "application/json",
            br#"{"error":"method_not_allowed"}"#.to_vec(),
        );
        resp.headers
            .push(("allow".to_owned(), "GET, HEAD".to_owned()));
        return resp;
    }
    let is_head = method == "HEAD";
    if is_non_ui_namespace(rel_path) {
        return UiResponse::new(
            404,
            "application/json",
            if is_head {
                Vec::new()
            } else {
                br#"{"error":"not_found"}"#.to_vec()
            },
        );
    }
    let trimmed = rel_path.trim_start_matches('/');

    if trimmed.starts_with("assets/") {
        if let Some(asset) = assets.and_then(|s| s.get_asset(trimmed)) {
            let mut resp = UiResponse::new(
                200,
                &asset.content_type,
                if is_head { Vec::new() } else { asset.bytes },
            );
            resp.headers.push((
                "cache-control".to_owned(),
                "public, max-age=31536000, immutable".to_owned(),
            ));
            resp.headers.push((
                "x-content-type-options".to_owned(),
                "nosniff".to_owned(),
            ));
            return resp;
        }
        return UiResponse::new(
            404,
            "application/json",
            if is_head {
                Vec::new()
            } else {
                br#"{"error":"not_found"}"#.to_vec()
            },
        );
    }

    // Direct non-HTML static files (e.g. boot.js, favicon.ico, manifest.json) if explicitly present.
    if !trimmed.is_empty()
        && !trimmed.ends_with(".html")
        && let Some(asset) = assets.and_then(|s| s.get_asset(trimmed))
    {
        let mut resp = UiResponse::new(
            200,
            &asset.content_type,
            if is_head { Vec::new() } else { asset.bytes },
        );
        resp.headers
            .push(("cache-control".to_owned(), "no-cache".to_owned()));
        return resp;
    }

    let raw_html = assets
        .and_then(|s| s.get_asset("index.html"))
        .and_then(|a| String::from_utf8(a.bytes).ok())
        .unwrap_or_else(|| PLACEHOLDER_HTML.to_owned());

    let rewritten = rewrite_spa_html(&raw_html, mount_base);
    let mut resp = UiResponse::new(
        200,
        "text/html; charset=utf-8",
        if is_head {
            Vec::new()
        } else {
            rewritten.into_bytes()
        },
    );
    resp.headers
        .push(("cache-control".to_owned(), "no-cache".to_owned()));
    resp.headers
        .push(("x-content-type-options".to_owned(), "nosniff".to_owned()));
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spa_rewriting_injects_meta_base_without_base_tag_and_prefixes_relative_urls() {
        let mut store = MapUiAssets::new();
        store.insert(
            "index.html",
            "text/html; charset=utf-8",
            br#"<!doctype html><html><head><title>pika</title><script type="module" src="assets/app.js"></script><link rel="stylesheet" href="assets/app.css"><link rel="icon" href="data:image/png;base64,AAA"></head><body></body></html>"#.to_vec(),
        );
        store.insert(
            "assets/app.js",
            "application/javascript; charset=utf-8",
            b"console.log(1);".to_vec(),
        );
        store.insert(
            "assets/terminal.wasm",
            content_type_for_path("assets/terminal.wasm"),
            vec![0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
        );

        let resp = serve_ui("GET", "/", "/u/alice", true, Some(&store));
        assert_eq!(resp.status, 200);
        let html = String::from_utf8(resp.body.clone()).unwrap();
        assert!(html.contains(r#"<meta name="pika-base" content="/u/alice">"#));
        assert!(!html.contains("<base "));
        assert!(html.contains(r#"src="/u/alice/assets/app.js""#));
        assert!(html.contains(r#"href="/u/alice/assets/app.css""#));
        assert!(html.contains(r#"href="data:image/png;base64,AAA""#));
        let csp = resp.header("content-security-policy");
        assert_eq!(csp, Some(CONTENT_SECURITY_POLICY));
        assert!(CONTENT_SECURITY_POLICY.contains("script-src 'self' 'wasm-unsafe-eval';"));
        assert!(!CONTENT_SECURITY_POLICY.contains("'unsafe-eval'"));

        let missing_asset = serve_ui("GET", "/assets/missing.js", "/u/alice", true, Some(&store));
        assert_eq!(missing_asset.status, 404);

        let method_not_allowed = serve_ui("POST", "/", "/u/alice", true, Some(&store));
        assert_eq!(method_not_allowed.status, 405);

        let existing_asset = serve_ui("GET", "/assets/app.js", "/u/alice", false, Some(&store));
        assert_eq!(existing_asset.status, 200);
        assert_eq!(
            existing_asset.header("cache-control"),
            Some("public, max-age=31536000, immutable")
        );

        let wasm_asset = serve_ui("GET", "/assets/terminal.wasm", "/u/alice", true, Some(&store));
        assert_eq!(wasm_asset.status, 200);
        assert_eq!(wasm_asset.header("content-type"), Some("application/wasm"));
        assert_eq!(
            wasm_asset.header("cache-control"),
            Some("public, max-age=31536000, immutable")
        );
        assert_eq!(wasm_asset.header("x-content-type-options"), Some("nosniff"));
        assert_eq!(
            wasm_asset.header("content-security-policy"),
            Some(CONTENT_SECURITY_POLICY)
        );
        assert_eq!(
            wasm_asset.body,
            vec![0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
        );
    }

    #[test]
    fn prefetch_ui_assets_populates_map_from_async_backend_with_spa_fallback() {
        struct MockAssets {
            files: MapUiAssets,
        }
        impl AssetFetchBackend for MockAssets {
            fn fetch_asset<'a>(
                &'a self,
                rel_path: &'a str,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<UiAsset>> + 'a>>
            {
                Box::pin(async move {
                    if let Some(a) = self.files.get_asset(rel_path) {
                        return Some(a);
                    }
                    // Simulate CF Assets SPA fallback returning index.html for unknown routes.
                    if !rel_path.starts_with("assets/") && !rel_path.ends_with(".ico") {
                        return self.files.get_asset("index.html");
                    }
                    None
                })
            }
        }

        let mut store = MapUiAssets::new();
        store.insert(
            "index.html",
            "text/html; charset=utf-8",
            br#"<!doctype html><html><head><title>pika</title><script type="module" src="assets/index.js"></script><link rel="stylesheet" href="assets/index.css"></head><body><div id="root"></div></body></html>"#.to_vec(),
        );
        store.insert(
            "assets/index.js",
            "application/javascript; charset=utf-8",
            b"console.log('ok');".to_vec(),
        );
        store.insert(
            "assets/index.css",
            "text/css; charset=utf-8",
            b"body{margin:0}".to_vec(),
        );
        store.insert("favicon.ico", "image/x-icon", vec![0, 1, 2]);
        let backend = MockAssets { files: store };

        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        rt.block_on(async {
            // Root route resolves index.html
            let root_map = prefetch_ui_assets(&backend, "GET", "/").await;
            let root_resp = serve_ui("GET", "/", "/u/alice", true, Some(&root_map));
            assert_eq!(root_resp.status, 200);
            let root_html = String::from_utf8(root_resp.body.clone()).unwrap();
            assert!(root_html.contains(r#"<meta name="pika-base" content="/u/alice">"#));
            assert!(root_html.contains(r#"src="/u/alice/assets/index.js""#));
            assert_eq!(
                root_resp.header("content-security-policy"),
                Some(CONTENT_SECURITY_POLICY)
            );

            // SPA sub-route ignores HTML fallback for sub-path and rewrites index.html
            let spa_map = prefetch_ui_assets(&backend, "GET", "/sessions/abc").await;
            let spa_resp = serve_ui("GET", "/sessions/abc", "/u/alice", true, Some(&spa_map));
            assert_eq!(spa_resp.status, 200);
            let spa_html = String::from_utf8(spa_resp.body.clone()).unwrap();
            assert!(spa_html.contains(r#"<meta name="pika-base" content="/u/alice">"#));
            assert!(spa_html.contains(r#"src="/u/alice/assets/index.js""#));

            // Non-HTML static asset served directly
            let ico_map = prefetch_ui_assets(&backend, "GET", "/favicon.ico").await;
            let ico_resp = serve_ui("GET", "/favicon.ico", "/u/alice", true, Some(&ico_map));
            assert_eq!(ico_resp.status, 200);
            assert_eq!(ico_resp.header("content-type"), Some("image/x-icon"));
            assert_eq!(ico_resp.body, vec![0, 1, 2]);

            // /assets/* JS/CSS served with proper content type and cache headers
            let js_map = prefetch_ui_assets(&backend, "GET", "/assets/index.js").await;
            let js_resp = serve_ui("GET", "/assets/index.js", "/u/alice", true, Some(&js_map));
            assert_eq!(js_resp.status, 200);
            assert_eq!(
                js_resp.header("content-type"),
                Some("application/javascript; charset=utf-8")
            );
            assert_eq!(
                js_resp.header("cache-control"),
                Some("public, max-age=31536000, immutable")
            );

            let css_map = prefetch_ui_assets(&backend, "GET", "/assets/index.css").await;
            let css_resp = serve_ui("GET", "/assets/index.css", "/u/alice", true, Some(&css_map));
            assert_eq!(css_resp.status, 200);
            assert_eq!(css_resp.header("content-type"), Some("text/css; charset=utf-8"));

            // Missing /assets/* returns 404
            let miss_map = prefetch_ui_assets(&backend, "GET", "/assets/nope.js").await;
            let miss_resp = serve_ui("GET", "/assets/nope.js", "/u/alice", true, Some(&miss_map));
            assert_eq!(miss_resp.status, 404);
        });
    }
}
