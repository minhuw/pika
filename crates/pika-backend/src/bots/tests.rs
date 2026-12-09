use pika_core::util::hmac_sha256;
use serde::Deserialize;
use serde_json::json;

use super::{
    PatchField, matches_webhook_event_filter, normalize_bot_slug, truncate_utf8, valid_bot_slug,
    validate_abs_path_opt, validate_bot_event_filter, validate_bot_look_around,
    validate_bot_memory_upkeep, validate_bot_tools, validate_default_model_opt,
    validate_default_thinking_opt, validate_need_metadata, validate_safe_branch_opt,
    validate_unix_ms_opt, verify_webhook_signature,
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

#[test]
fn protocol_parity_validators_match_wire_contract() {
    // absPath
    assert_eq!(
        validate_abs_path_opt(Some("/Users/dev/pika".to_owned()), "invalid_cwd").unwrap(),
        Some("/Users/dev/pika".to_owned())
    );
    assert_eq!(validate_abs_path_opt(Some("  ".to_owned()), "invalid_cwd").unwrap(), None);
    assert_eq!(
        validate_abs_path_opt(Some("~/work".to_owned()), "invalid_cwd")
            .unwrap_err()
            .code,
        "invalid_cwd"
    );
    assert_eq!(
        validate_abs_path_opt(Some("relative/path".to_owned()), "invalid_cwd")
            .unwrap_err()
            .code,
        "invalid_cwd"
    );

    // defaultModel & defaultThinking
    assert_eq!(
        validate_default_model_opt(Some("anthropic/claude-sonnet-4-5".to_owned())).unwrap(),
        Some("anthropic/claude-sonnet-4-5".to_owned())
    );
    assert_eq!(
        validate_default_model_opt(Some("claude-sonnet-4-5".to_owned())).unwrap(),
        Some("claude-sonnet-4-5".to_owned())
    );
    assert!(validate_default_model_opt(Some("bad model with space".to_owned())).is_err());
    assert!(validate_default_model_opt(Some("a/../b".to_owned())).is_err());
    assert!(validate_default_model_opt(Some("-flag".to_owned())).is_err());

    assert_eq!(
        validate_default_thinking_opt(Some("high".to_owned())).unwrap(),
        Some("high".to_owned())
    );
    assert!(validate_default_thinking_opt(Some("turbo".to_owned())).is_err());

    // safeBranch
    assert_eq!(
        validate_safe_branch_opt(Some("bot/fix-1".to_owned())).unwrap(),
        Some("bot/fix-1".to_owned())
    );
    assert!(validate_safe_branch_opt(Some("-bad-branch".to_owned())).is_err());
    assert!(validate_safe_branch_opt(Some("line1\nline2".to_owned())).is_err());

    // tools / lookAround / memoryUpkeep / eventFilter / need metadata
    assert!(validate_bot_tools(&json!({ "mcp": false, "web": true, "memory": false })).is_ok());
    assert!(validate_bot_tools(&json!({ "mcp": "yes" })).is_err());

    assert!(validate_bot_event_filter(&json!({ "events": ["push"], "repos": ["org/repo"] })).is_ok());
    assert!(validate_bot_event_filter(&json!({ "events": [123] })).is_err());

    assert!(
        validate_bot_look_around(&json!({
            "enabled": true,
            "intervalMinutes": 240,
            "scheduleSpec": "4h",
            "maxProposalsPerDay": 0,
            "permissionMode": "read-only"
        }))
        .is_ok()
    );
    assert!(validate_bot_look_around(&json!({ "maxProposalsPerDay": 101 })).is_err());
    assert!(validate_bot_look_around(&json!({ "intervalMinutes": 0 })).is_err());

    assert!(
        validate_bot_memory_upkeep(&json!({
            "enabled": true,
            "scheduleSpec": "0 3 * * *",
            "timezone": "UTC",
            "hourUtc": 3,
            "maxMemoryBytes": 65536
        }))
        .is_ok()
    );
    assert!(validate_bot_memory_upkeep(&json!({ "hourUtc": 24 })).is_err());

    assert!(validate_need_metadata(&json!({ "workerBranch": "bot/fix" })).is_ok());
    let huge_meta = json!({ "blob": "a".repeat(33 * 1024) });
    assert_eq!(validate_need_metadata(&huge_meta).unwrap_err().code, "invalid_metadata");

    // Unix ms timestamps + UTF-8 safe truncation
    assert_eq!(
        validate_unix_ms_opt(Some(1_765_195_200_000), "invalid_started_at").unwrap(),
        Some(1_765_195_200_000)
    );
    assert!(validate_unix_ms_opt(Some(-1), "invalid_started_at").is_err());
    assert!(validate_bot_look_around(&json!({ "lastRunAt": 1_765_195_200_000i64 })).is_ok());
    assert!(validate_bot_look_around(&json!({ "lastRunAt": "2026-12-08T12:00:00Z" })).is_err());
    assert!(validate_bot_memory_upkeep(&json!({ "lastRunAt": 1_765_195_200_000i64 })).is_ok());
    assert!(validate_bot_memory_upkeep(&json!({ "lastRunAt": -5 })).is_err());
    assert_eq!(truncate_utf8("你好世界", 7), "你好");
}
