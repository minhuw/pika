//! Signs requests of the Cloudflare edge to `workers/pika-docs`, after the edge checked who is asking.
//! Same bytes as `workers/pika-docs/src/auth.ts`.

use pika_core::util::hmac_sha256;

pub const HEADER_SCOPE: &str = "X-Pika-Docs-Scope";
pub const HEADER_AUTH: &str = "X-Pika-Docs-Auth";
pub const HEADER_ACTOR: &str = "X-Pika-Docs-Actor";
pub const HEADER_MAX_EFFECT: &str = "X-Pika-Docs-Max-Effect";
pub const HEADER_ATTRIBUTION_PAIRING_ID: &str = "X-Pika-Docs-Pairing-Id";
pub const HEADER_ATTRIBUTION_SESSION_ID: &str = "X-Pika-Docs-Session-Id";
pub const HEADER_ATTRIBUTION_CONTROLLER_GEN: &str = "X-Pika-Docs-Controller-Gen";
pub const HEADER_ATTRIBUTION_ISSUING_ADMISSION_ID: &str = "X-Pika-Docs-Issuing-Admission-Id";
pub const HEADER_ATTRIBUTION_BOT_EPOCH: &str = "X-Pika-Docs-Bot-Epoch";

/// Who is asking, as the edge found out.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DocsScope {
    Owner,
    Node(String),
}

impl DocsScope {
    pub fn header_value(&self) -> String {
        match self {
            Self::Owner => "owner".to_owned(),
            Self::Node(id) => format!("node:{id}"),
        }
    }
}

/// `target` is the path and query of the request to the documents Worker.
pub fn sign_docs_request(
    secret: &str,
    uid: &str,
    scope: &DocsScope,
    method: &str,
    target: &str,
    now_ms: i64,
) -> String {
    let scope = scope.header_value();
    let method = method.to_ascii_uppercase();
    let input = format!(
        "pika-docs/v1\n{now_ms}\n{}:{uid}\n{}:{scope}\n{method}\n{}:{target}",
        uid.len(),
        scope.len(),
        target.len(),
    );
    let mac = hex::encode(hmac_sha256(secret.as_bytes(), input.as_bytes()));
    format!("v1.{now_ms}.{mac}")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `workers/pika-docs/tests/documents.test.ts` has the same vector.
    #[test]
    fn signature_matches_the_documents_worker() {
        assert_eq!(
            sign_docs_request(
                "test-secret-of-this-suite",
                "übung",
                &DocsScope::Node("node_1".to_owned()),
                "post",
                "/u/%C3%BCbung/documents/doc_x/edit?a=1",
                1_700_000_000_000,
            ),
            "v1.1700000000000.210b91b95bffe6dfb2174baa52bdf4d16fe97116019efaf66116c2ceda36fcbf"
        );
    }
}
