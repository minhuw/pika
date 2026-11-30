//! Spokesman response projection types and marker stripping.

use serde::Serialize;

const MARKER: &str = "<!-- spokesman:rewritten -->\n";

pub fn strip_marker(text: &str) -> &str {
    text.strip_prefix(MARKER).unwrap_or(text)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpokesmanResponse {
    pub seq: i64,
    pub target_seq: i64,
    pub original_text: String,
    pub rewritten_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spokesman_model: Option<String>,
}
