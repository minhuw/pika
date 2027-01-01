//! Shared phone fixtures (`docs/specs/phone/*.json`) round-trip through the backend structs.

#![cfg(not(target_arch = "wasm32"))]

use std::collections::BTreeSet;
use std::path::Path;

use pika_backend::handlers::attention_routes::{
    AttentionItemDetailResponse, AttentionListResponse, AttentionResolveResponse,
};
use serde::{Deserialize, Serialize};
use serde::de::DeserializeOwned;
use serde_json::Value;

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DenyReply {
    ok: bool,
    command: String,
    approval_id: String,
    state: String,
    proj_rev: i64,
    transitioned: bool,
}

fn round_trip<T>(name: &str, value: &Value)
where
    T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug,
{
    let decoded: T =
        serde_json::from_value(value.clone()).unwrap_or_else(|e| panic!("{name}: decode: {e}"));
    let encoded = serde_json::to_value(&decoded).unwrap();
    assert_eq!(
        &encoded, value,
        "{name}: struct to JSON must equal the file"
    );
    let back: T = serde_json::from_value(encoded).unwrap();
    assert_eq!(decoded, back, "{name}: JSON back to struct");
}

#[test]
fn phone_fixtures_round_trip() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/specs/phone");
    let mut seen = BTreeSet::new();
    let mut entries: Vec<_> = std::fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("read {}: {e}", dir.display()))
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().and_then(|e| e.to_str()) == Some("json"))
        .collect();
    entries.sort();
    for path in entries {
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        let raw = std::fs::read_to_string(&path).unwrap();
        let value: Value =
            serde_json::from_str(&raw).unwrap_or_else(|e| panic!("{name}: parse: {e}"));
        if value.get("phoneApprove").is_some() {
            round_trip::<AttentionItemDetailResponse>(&name, &value);
            seen.insert(name);
        } else if value.get("command").is_some() {
            round_trip::<DenyReply>(&name, &value);
            seen.insert(name);
        } else if value.get("ok").is_some() && value.get("attentionSeq").is_some() {
            round_trip::<AttentionResolveResponse>(&name, &value);
            seen.insert(name);
        } else if value.get("attentionSeq").is_some() {
            round_trip::<AttentionListResponse>(&name, &value);
            seen.insert(name);
        }
    }
    for expected in [
        "attention-list.json",
        "attention-list-page.json",
        "item-question.json",
        "item-approval-open.json",
        "deny.json",
        "answer.json",
    ] {
        assert!(seen.contains(expected), "missing fixture {expected}");
    }
}
