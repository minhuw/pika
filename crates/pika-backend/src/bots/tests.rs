use pika_core::util::hmac_sha256;
use serde::Deserialize;
use serde_json::json;

use super::{
    PatchField, matches_webhook_event_filter, normalize_bot_slug, valid_bot_slug,
    verify_webhook_signature,
};

fn sign_hex(secret: &str, body: &[u8]) -> String {
    format!("sha256={}", hex::encode(hmac_sha256(secret.as_bytes(), body)))
}

#[test]
fn hmac_sha256_github_and_generic_verification() {
    let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let body = br#"{"action":"opened","repository":{"full_name":"minhuw/pika"}}"#;
    let good_sig = sign_hex(secret, body);
    let upper_sig = format!("sha256={}", good_sig.strip_prefix("sha256=").unwrap().to_uppercase());

    // GitHub strictly requires X-Hub-Signature-256
    assert!(verify_webhook_signature("github", secret, body, Some(&good_sig), None));
    assert!(verify_webhook_signature("github", secret, body, Some(&upper_sig), None));
    assert!(!verify_webhook_signature("github", secret, body, None, Some(&good_sig)));
    assert!(!verify_webhook_signature("github", secret, body, None, None));

    // Generic accepts either X-Pika-Signature-256 or X-Hub-Signature-256
    assert!(verify_webhook_signature("generic", secret, body, None, Some(&good_sig)));
    assert!(verify_webhook_signature("generic", secret, body, Some(&good_sig), None));
    assert!(!verify_webhook_signature("generic", secret, body, None, None));

    // Tampered body, wrong secret, missing prefix, or wrong length fail cleanly
    assert!(!verify_webhook_signature("github", secret, b"{}", Some(&good_sig), None));
    assert!(!verify_webhook_signature("github", "wrong-secret", body, Some(&good_sig), None));
    assert!(!verify_webhook_signature(
        "github",
        secret,
        body,
        Some(good_sig.strip_prefix("sha256=").unwrap()),
        None
    ));
    assert!(!verify_webhook_signature("github", secret, body, Some("sha256=deadbeef"), None));
    let mut bad = good_sig.clone();
    bad.pop();
    bad.push(if good_sig.ends_with('0') { '1' } else { '0' });
    assert!(!verify_webhook_signature("github", secret, body, Some(&bad), None));
}

#[test]
fn webhook_event_filter_matches_events_actions_and_repos() {
    let payload = json!({
        "action": "opened",
        "repository": { "full_name": "minhuw/pika" }
    });

    assert!(matches_webhook_event_filter("{}", "pull_request", &payload));
    assert!(matches_webhook_event_filter(
        r#"{"events":["pull_request","issues"],"actions":["opened"],"repos":["minhuw/pika"]}"#,
        "pull_request",
        &payload
    ));
    // Case-insensitive matching
    assert!(matches_webhook_event_filter(
        r#"{"events":["PULL_REQUEST"],"actions":["OPENED"],"repos":["MinhuW/Pika"]}"#,
        "pull_request",
        &payload
    ));
    // Non-matching event, action, or repo rejected
    assert!(!matches_webhook_event_filter(
        r#"{"events":["push"]}"#,
        "pull_request",
        &payload
    ));
    assert!(!matches_webhook_event_filter(
        r#"{"actions":["closed"]}"#,
        "pull_request",
        &payload
    ));
    assert!(!matches_webhook_event_filter(
        r#"{"repos":["other/repo"]}"#,
        "pull_request",
        &payload
    ));
    // Empty filter arrays allow everything
    assert!(matches_webhook_event_filter(
        r#"{"events":[],"actions":[],"repos":[]}"#,
        "ping",
        &json!({})
    ));
}

#[test]
fn bot_slug_validation_and_normalization() {
    assert!(valid_bot_slug("repo-gardener"));
    assert!(valid_bot_slug("bot_1"));
    assert!(!valid_bot_slug(""));
    assert!(!valid_bot_slug("-leading"));
    assert!(!valid_bot_slug("UpperCase"));
    assert!(!valid_bot_slug("has space"));

    assert_eq!(normalize_bot_slug("Repo Gardener!"), "repo-gardener");
    assert_eq!(normalize_bot_slug("   !!!   "), "bot");
}

#[test]
fn patch_field_distinguishes_absent_null_and_value() {
    #[derive(Deserialize)]
    struct Sample {
        #[serde(default)]
        model: PatchField<String>,
    }

    let absent: Sample = serde_json::from_str("{}").unwrap();
    assert_eq!(absent.model, PatchField::Absent);

    let null_val: Sample = serde_json::from_str(r#"{"model":null}"#).unwrap();
    assert_eq!(null_val.model, PatchField::Null);

    let set_val: Sample = serde_json::from_str(r#"{"model":"gpt-5"}"#).unwrap();
    assert_eq!(set_val.model, PatchField::Value("gpt-5".to_owned()));
}
