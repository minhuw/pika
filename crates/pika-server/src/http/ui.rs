//! Thin `RustEmbed` adapter over `pika_app::ui`.

use axum::body::Body;
use axum::http::{HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::Response;
use pika_app::ui::{UiAsset, UiAssetStore, content_type_for_path, serve_ui};
use rust_embed::RustEmbed;

/// The web UI build. Debug builds read it from disk; when it is missing, a placeholder page is served.
#[derive(RustEmbed)]
#[folder = "../../apps/web/dist"]
#[allow_missing = true]
struct Assets;

struct EmbeddedUiAssets;

impl UiAssetStore for EmbeddedUiAssets {
    fn get_asset(&self, rel_path: &str) -> Option<UiAsset> {
        let key = rel_path.trim_start_matches('/');
        if key.is_empty() {
            return None;
        }
        let file = Assets::get(key)?;
        Some(UiAsset {
            bytes: file.data.into_owned(),
            content_type: content_type_for_path(key).to_owned(),
        })
    }
}

pub(crate) fn serve_with_base(base: &str, nodes_enabled: bool, method: Method, uri: Uri) -> Response {
    let ui = serve_ui(
        method.as_str(),
        uri.path(),
        base,
        nodes_enabled,
        Some(&EmbeddedUiAssets),
    );
    let mut builder = Response::builder().status(
        StatusCode::from_u16(ui.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
    );
    for (name, value) in ui.headers {
        if let (Ok(k), Ok(v)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            builder = builder.header(k, v);
        }
    }
    builder.body(Body::from(ui.body)).unwrap_or_else(|_| {
        Response::builder()
            .status(StatusCode::INTERNAL_SERVER_ERROR)
            .body(Body::empty())
            .expect("empty 500 response")
    })
}

#[cfg(test)]
mod tests {
    use pika_app::ui::{absolute_urls, inject_base, rewrite_spa_html as page};

    #[test]
    fn injects_base_meta() {
        let html = "<!doctype html><html><head><meta name=\"pika-base\" content=\"/\"><title>x</title></head></html>";
        assert_eq!(
            inject_base(html, "/pika"),
            "<!doctype html><html><head><meta name=\"pika-base\" content=\"/pika\"><title>x</title></head></html>"
        );
    }

    #[test]
    fn makes_relative_urls_absolute_under_the_base_path() {
        let cases = [
            (r#"<script  src="./boot.js">"#, r#"<script  src="/pika/boot.js">"#),
            (r#"<script type="module" src="./assets/i.js">"#, r#"<script type="module" src="/pika/assets/i.js">"#),
            (r#"<link rel="modulepreload" href="./assets/r.js">"#, r#"<link rel="modulepreload" href="/pika/assets/r.js">"#),
            ("<link rel=\"stylesheet\"\n\thref=\"assets/i.css\">", "<link rel=\"stylesheet\"\n\thref=\"/pika/assets/i.css\">"),
            (r#"<link rel="icon" href="data:image/svg+xml,%3Csvg%3E">"#, r#"<link rel="icon" href="data:image/svg+xml,%3Csvg%3E">"#),
            (r##"<a href="https://x.dev/a"><a href="/abs"><a href="#top">"##, r##"<a href="https://x.dev/a"><a href="/abs"><a href="#top">"##),
            (r#"<img data-src="./kept.png"><p>src="./text"</p>"#, r#"<img data-src="./kept.png"><p>src="./text"</p>"#),
        ];
        for (html, absolute) in cases {
            assert_eq!(absolute_urls(html, "/pika"), absolute);
        }
        let all: String = cases.iter().map(|(html, _)| *html).collect();
        assert_eq!(absolute_urls(&all, "/pika"), cases.iter().map(|(_, absolute)| *absolute).collect::<String>());
        assert_eq!(absolute_urls(r#"<script src="./assets/i.js">"#, ""), r#"<script src="/assets/i.js">"#);
        assert_eq!(page(r#"<head><script src="./a.js">"#, "/"), r#"<head><meta name="pika-base" content="/"><script src="/a.js">"#);
    }

    const BUILT: &str = include_str!("../../tests/fixtures/index.html");

    #[test]
    fn a_built_page_links_every_file_under_the_base_path() {
        let urls = regex::Regex::new(r#"\s(?:src|href)="([^"]*)""#).unwrap();
        let scripts = regex::Regex::new(r"<script\b([^>]*)>([^<]*)</script>").unwrap();
        for (base, prefix) in [("/", "/"), ("/pika", "/pika/")] {
            let html = page(BUILT, base);
            let found: Vec<&str> = urls.captures_iter(&html).map(|c| c.get(1).unwrap().as_str()).collect();
            assert!(found.len() >= 4, "{found:?}");
            for url in &found {
                assert!(url.starts_with("data:") || (url.starts_with(prefix) && !url[prefix.len()..].starts_with('.')), "{url}");
            }
            assert!(found.contains(&format!("{prefix}boot.js").as_str()), "{found:?}");
            assert!(found.iter().any(|url| url.starts_with(&format!("{prefix}assets/index-"))), "{found:?}");
            let scripts: Vec<_> = scripts.captures_iter(&html).collect();
            assert_eq!(scripts.len(), html.matches("<script").count(), "{html}");
            assert!(scripts.iter().all(|s| s[1].contains(" src=\"") && s[2].trim().is_empty()), "{html}");
            assert!(!html.to_ascii_lowercase().contains("<base"), "{html}");
        }
    }
}
