use serde_json::{Map, Value};

/// Times after the year 9999 are not times.
pub const MAX_TIME_MS: i64 = 253_402_300_799_999;

/// The kinds of a request's first streamed delta.
pub const FIRST_TOKEN_KINDS: &[&str] = &["text", "thinking", "toolCall"];

/// A request's `timing` as stored: its times that are integers from 0 to `MAX_TIME_MS` and a known `firstToken`, as
/// a JSON object, or none when no key is valid. Invalid and unknown keys are dropped, never rejected.
pub fn timing(v: &Value) -> Option<String> {
    let obj = v.as_object()?;
    let mut out = Map::new();
    for key in ["sentAt", "responseAt", "firstTokenAt"] {
        if let Some(t) = obj
            .get(key)
            .and_then(Value::as_i64)
            .filter(|t| (0..=MAX_TIME_MS).contains(t))
        {
            out.insert(key.to_owned(), t.into());
        }
    }
    if let Some(kind) = obj
        .get("firstToken")
        .and_then(Value::as_str)
        .filter(|k| FIRST_TOKEN_KINDS.contains(k))
    {
        out.insert("firstToken".to_owned(), kind.into());
    }
    (!out.is_empty()).then(|| Value::Object(out).to_string())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn invalid_timing_keys_are_dropped() {
        let t = |v: Value| timing(&v);
        assert_eq!(
            t(json!({ "sentAt": 5, "responseAt": 6, "firstTokenAt": 7, "firstToken": "thinking", "extra": 1 })),
            Some(r#"{"sentAt":5,"responseAt":6,"firstTokenAt":7,"firstToken":"thinking"}"#.into())
        );
        assert_eq!(
            t(json!({ "sentAt": 1.5, "responseAt": "6", "firstTokenAt": -1, "firstToken": "image" })),
            None
        );
        assert_eq!(
            t(json!({ "sentAt": MAX_TIME_MS + 1, "responseAt": u64::MAX, "firstTokenAt": MAX_TIME_MS, "firstToken": 1 })),
            Some(format!(r#"{{"firstTokenAt":{MAX_TIME_MS}}}"#))
        );
        for v in [json!(null), json!([1]), json!("x"), json!({})] {
            assert_eq!(t(v.clone()), None, "{v}");
        }
    }
}
