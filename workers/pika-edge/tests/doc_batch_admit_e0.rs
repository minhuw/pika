//! Unit & integration tests for Commit 3:
//! - `Docs -> Edge` HMAC-verified `POST /u/<uid>/__internal/doc-batch-admit` admission handler
//!   (`verify_docs_to_edge_hmac`, `parse_doc_batch_admit_request`, `do_doc_batch_admit_resolve`,
//!   `do_doc_batch_recipient_resolve`, `parse_doc_batch_conv_admit_response`, and
//!   `EdgeCloudInternalRoute::DocBatchAdmit` / `DocBatchRecipient`)
//! - `PIKA_E0_BOOTSTRAP=true` health-only traffic gate (`is_e0_bootstrap_health_path`,
//!   `check_e0_bootstrap_gate`, `e0_bootstrap_health_body`)

mod common;

use common::{WorkerHarness, body_str, json_body};
use pika_backend::cloud_auth::{
    CLOUD_CONV_KEY_ID, CLOUD_CONV_PROTO_VERSION, CloudConvSecrets, HEADER_CONV_ID_WIRE,
    HEADER_KEY_ID_WIRE, HEADER_PROTO_WIRE, HEADER_SCOPE_WIRE, HEADER_TIMESTAMP_WIRE,
    HEADER_TOKEN_WIRE, HMAC_DOMAIN,
};
use pika_backend::split_rpc::{
    CloudConvActivateRpcReq, CloudConvCreateRpcReq, CloudConvCreateRpcResp, CloudConvDeleteRpcReq,
    CloudConvPauseCutoffAckRpcReq, CloudConvReleaseRpcReq, CloudConvSealRpcReq,
    do_cloud_conv_activate, do_cloud_conv_create, do_cloud_conv_delete,
    do_cloud_conv_pause_cutoff_ack, do_cloud_conv_release, do_cloud_conv_seal,
};
use pika_backend::vault::{PutMagpieSettingsRequest, put_magpie_settings};
use pika_core::catalog::{self, CloudLifecycleState, CloudOwnerKind, CloudTrustClass};
use pika_core::traits::{Clock, Meta};
use pika_core::util::{hmac_sha256, sha256_hex};
use pika_edge::cloud_edge::{
    DOCS_TO_EDGE_SCOPE_PREFIX, DocBatchAdmitReq, EdgeCloudInternalRoute,
    is_edge_cloud_internal_route, match_edge_cloud_internal_route,
    parse_doc_batch_admit_request, parse_doc_batch_conv_admit_response, verify_docs_to_edge_hmac,
};
use pika_edge::durable_object::{do_doc_batch_admit_resolve, do_doc_batch_recipient_resolve};
use pika_edge::{check_e0_bootstrap_gate, e0_bootstrap_health_body, is_e0_bootstrap_health_path};
use serde_json::{Value, json};

const TEST_VAULT_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_HMAC_SECRET: &str = "docs-edge-shared-hmac-secret-0123456789abcdef";

/// Exact signing vector helper mirroring `workers/pika-docs/src/outbound.ts`
/// (`buildCloudConvSigningInput` + `buildDocsToEdgeHeaders`):
/// `dir = "c2e"`, empty `convId = ""` (`0:`), `scopeExtra = "docs_to_edge:" + sha256_hex(body)`,
/// and `X-Pika-Cloud-Conv-Id` omitted from the wire headers.
fn sign_docs_to_edge_like_ts(
    secret: &str,
    uid: &str,
    method: &str,
    rel_path: &str,
    body: &[u8],
    timestamp_ms: i64,
) -> (Vec<(String, String)>, String) {
    let norm_path = {
        let trimmed = rel_path.trim_end_matches('/');
        if trimmed.is_empty() { "/" } else { trimmed }
    };
    let scope_extra = format!("{DOCS_TO_EDGE_SCOPE_PREFIX}{}", sha256_hex(body));
    let signing_input = format!(
        "{HMAC_DOMAIN}\nc2e\n{CLOUD_CONV_KEY_ID}\n{timestamp_ms}\n{}:{uid}\n0:\n{}\n{norm_path}\n{}:{scope_extra}",
        uid.len(),
        method.to_ascii_uppercase(),
        scope_extra.len(),
    );
    let token = hex::encode(hmac_sha256(secret.as_bytes(), signing_input.as_bytes()));
    let headers = vec![
        (
            HEADER_PROTO_WIRE.to_owned(),
            CLOUD_CONV_PROTO_VERSION.to_owned(),
        ),
        (HEADER_KEY_ID_WIRE.to_owned(), CLOUD_CONV_KEY_ID.to_owned()),
        (HEADER_TIMESTAMP_WIRE.to_owned(), timestamp_ms.to_string()),
        (HEADER_TOKEN_WIRE.to_owned(), token),
        (HEADER_SCOPE_WIRE.to_owned(), scope_extra.clone()),
    ];
    (headers, scope_extra)
}

fn setup_cloud_harness() -> WorkerHarness {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.vault_key = Some(TEST_VAULT_KEY.to_owned());
    h.worker_cfg.cloud_conv_bound = true;
    put_magpie_settings(
        &h.meta,
        &h.clock,
        &h.ws,
        &h.worker_cfg,
        "default",
        PutMagpieSettingsRequest {
            base_url: Some("https://magpie.example.com".to_owned()),
            api_key: Some("mp_test_secret_key_123456".to_owned()),
            clear_api_key: false,
        },
    )
    .unwrap();
    h
}

async fn create_bot(h: &mut WorkerHarness, name: &str, slug: &str, preset: &str) -> String {
    let resp = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": name,
                "slug": slug,
                "preset": preset,
                "soulMd": "Carefully review document comment batches.",
                "defaultModel": "anthropic/claude-sonnet-4-5",
                "defaultThinking": "medium",
            }),
        )
        .await;
    assert_eq!(resp.status, 201, "create bot failed: {}", body_str(&resp));
    json_body(&resp)["bot"]["id"].as_str().unwrap().to_owned()
}

fn create_and_activate_conv(h: &WorkerHarness, req: CloudConvCreateRpcReq) -> String {
    let created = do_cloud_conv_create(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &req)
        .into_result()
        .unwrap();
    let CloudConvCreateRpcResp::NeedsInit {
        conversation,
        init_nonce,
        ..
    } = created
    else {
        panic!("expected NeedsInit");
    };
    let conv_id = conversation.id.clone();
    let _ = do_cloud_conv_activate(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvActivateRpcReq {
            uid: req.uid,
            id: conv_id.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();
    conv_id
}

fn secrets_with(primary: Option<&str>) -> CloudConvSecrets {
    CloudConvSecrets {
        primary: primary.map(str::to_owned),
    }
}

// ============================================================================
// 1. Route Matching & Exact Docs -> Edge HMAC Verification Matrix
// ============================================================================

#[test]
fn doc_batch_admit_route_matches_and_enforces_post_only() {
    assert!(is_edge_cloud_internal_route("/__internal/doc-batch-admit"));
    assert!(is_edge_cloud_internal_route("/__internal/doc-batch-admit/"));
    let matched = match_edge_cloud_internal_route("/__internal/doc-batch-admit").unwrap();
    assert_eq!(matched, EdgeCloudInternalRoute::DocBatchAdmit);
    assert!(matched.allows_method("POST"));
    assert!(!matched.allows_method("GET"));
    assert!(!matched.allows_method("HEAD"));
    assert!(!matched.allows_method("PUT"));
    assert!(!matched.allows_method("DELETE"));
    assert_eq!(matched.allow_header(), "POST");
}

#[test]
fn verify_docs_to_edge_hmac_matches_outbound_ts_vector_and_fails_closed() {
    let secrets = secrets_with(Some(TEST_HMAC_SECRET));
    let now_ms = 1_760_000_000_000i64;
    let body = serde_json::to_vec(&json!({
        "docId": "doc_01JABC",
        "batchId": "batch_01",
        "occurrenceId": "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde",
        "to": {
            "sessionId": "bot:bot_gardener",
            "name": "Gardener",
            "botId": "bot_gardener",
        },
        "message": "Please review 2 comments on Architecture RFC.",
    }))
    .unwrap();

    // Valid vector for ASCII uid & trailing-slash path normalization
    let (headers, expected_scope) = sign_docs_to_edge_like_ts(
        TEST_HMAC_SECRET,
        "default",
        "POST",
        "/__internal/doc-batch-admit",
        &body,
        now_ms,
    );
    let verified = verify_docs_to_edge_hmac(
        &headers,
        "POST",
        &secrets,
        "default",
        "/__internal/doc-batch-admit/",
        &body,
        now_ms + 1_500,
    )
    .expect("valid Docs -> Edge HMAC should verify");
    assert_eq!(verified.timestamp_ms, now_ms);
    assert_eq!(verified.scope_extra, expected_scope);

    // Valid vector for multi-byte UTF-8 uid (verifies UTF-8 byte-length prefix parity with TS TextEncoder)
    let utf8_uid = "u_héllo";
    assert_eq!(utf8_uid.len(), 8);
    let (utf8_headers, _) = sign_docs_to_edge_like_ts(
        TEST_HMAC_SECRET,
        utf8_uid,
        "POST",
        "/__internal/doc-batch-admit",
        &body,
        now_ms,
    );
    verify_docs_to_edge_hmac(
        &utf8_headers,
        "POST",
        &secrets,
        utf8_uid,
        "/__internal/doc-batch-admit",
        &body,
        now_ms,
    )
    .expect("UTF-8 uid vector must match outbound.ts");

    // Exact ±300 s skew boundary accepted; ±300_001 ms rejected with 401
    assert!(
        verify_docs_to_edge_hmac(
            &headers,
            "POST",
            &secrets,
            "default",
            "/__internal/doc-batch-admit",
            &body,
            now_ms + 300_000,
        )
        .is_ok()
    );
    assert!(
        verify_docs_to_edge_hmac(
            &headers,
            "POST",
            &secrets,
            "default",
            "/__internal/doc-batch-admit",
            &body,
            now_ms - 300_000,
        )
        .is_ok()
    );
    for stale_now in [now_ms + 300_001, now_ms - 300_001] {
        let err = verify_docs_to_edge_hmac(
            &headers,
            "POST",
            &secrets,
            "default",
            "/__internal/doc-batch-admit",
            &body,
            stale_now,
        )
        .unwrap_err();
        assert_eq!(err.status, 401, "stale_now={stale_now}");
        assert_eq!(err.code, "unauthorized");
    }

    // Wrong HTTP method -> 405 with Allow: POST
    for bad_method in ["GET", "HEAD", "PUT", "DELETE", "PATCH"] {
        let err = verify_docs_to_edge_hmac(
            &headers,
            bad_method,
            &secrets,
            "default",
            "/__internal/doc-batch-admit",
            &body,
            now_ms,
        )
        .unwrap_err();
        assert_eq!(err.status, 405, "method={bad_method}");
        assert!(
            err.headers
                .iter()
                .any(|(k, v)| k.eq_ignore_ascii_case("allow") && v == "POST"),
            "missing Allow: POST header for {bad_method}"
        );
    }

    // Missing/unconfigured secret -> 401 unauthorized
    for empty_secret in [None, Some(""), Some("   ")] {
        let err = verify_docs_to_edge_hmac(
            &headers,
            "POST",
            &secrets_with(empty_secret),
            "default",
            "/__internal/doc-batch-admit",
            &body,
            now_ms,
        )
        .unwrap_err();
        assert_eq!(err.status, 401);
        assert_eq!(err.code, "unauthorized");
    }

    // Wrong or missing protocol header -> 400 unsupported_protocol_version
    let mut wrong_proto = headers.clone();
    wrong_proto[0].1 = "2".to_owned();
    let err = verify_docs_to_edge_hmac(
        &wrong_proto,
        "POST",
        &secrets,
        "default",
        "/__internal/doc-batch-admit",
        &body,
        now_ms,
    )
    .unwrap_err();
    assert_eq!(err.status, 400);
    assert_eq!(err.code, "unsupported_protocol_version");

    let missing_proto: Vec<_> = headers
        .iter()
        .filter(|(k, _)| !k.eq_ignore_ascii_case(HEADER_PROTO_WIRE))
        .cloned()
        .collect();
    let err = verify_docs_to_edge_hmac(
        &missing_proto,
        "POST",
        &secrets,
        "default",
        "/__internal/doc-batch-admit",
        &body,
        now_ms,
    )
    .unwrap_err();
    assert_eq!(err.status, 400);
    assert_eq!(err.code, "unsupported_protocol_version");

    // Wrong key id -> 401 unauthorized
    let mut wrong_key = headers.clone();
    wrong_key[1].1 = "secondary".to_owned();
    let err = verify_docs_to_edge_hmac(
        &wrong_key,
        "POST",
        &secrets,
        "default",
        "/__internal/doc-batch-admit",
        &body,
        now_ms,
    )
    .unwrap_err();
    assert_eq!(err.status, 401);
    assert_eq!(err.code, "unauthorized");

    // Missing or invalid HMAC token -> 401 unauthorized
    let missing_token: Vec<_> = headers
        .iter()
        .filter(|(k, _)| !k.eq_ignore_ascii_case(HEADER_TOKEN_WIRE))
        .cloned()
        .collect();
    assert_eq!(
        verify_docs_to_edge_hmac(
            &missing_token,
            "POST",
            &secrets,
            "default",
            "/__internal/doc-batch-admit",
            &body,
            now_ms,
        )
        .unwrap_err()
        .status,
        401
    );
    let mut bad_token = headers.clone();
    bad_token[3].1 = "0".repeat(64);
    assert_eq!(
        verify_docs_to_edge_hmac(
            &bad_token,
            "POST",
            &secrets,
            "default",
            "/__internal/doc-batch-admit",
            &body,
            now_ms,
        )
        .unwrap_err()
        .status,
        401
    );

    // Tampered body -> 401 unauthorized
    let mut tampered = body.clone();
    tampered.push(b' ');
    let err = verify_docs_to_edge_hmac(
        &headers,
        "POST",
        &secrets,
        "default",
        "/__internal/doc-batch-admit",
        &tampered,
        now_ms,
    )
    .unwrap_err();
    assert_eq!(err.status, 401);
    assert_eq!(err.code, "unauthorized");

    // Valid HMAC signed over wrong scope prefix (not `docs_to_edge:<sha256>`) -> 401 unauthorized
    let wrong_scope = format!("wrong_prefix:{}", sha256_hex(&body));
    let wrong_scope_input = format!(
        "{HMAC_DOMAIN}\nc2e\n{CLOUD_CONV_KEY_ID}\n{now_ms}\n7:default\n0:\nPOST\n/__internal/doc-batch-admit\n{}:{wrong_scope}",
        wrong_scope.len(),
    );
    let wrong_scope_tok = hex::encode(hmac_sha256(
        TEST_HMAC_SECRET.as_bytes(),
        wrong_scope_input.as_bytes(),
    ));
    let wrong_scope_hdrs = vec![
        (
            HEADER_PROTO_WIRE.to_owned(),
            CLOUD_CONV_PROTO_VERSION.to_owned(),
        ),
        (HEADER_KEY_ID_WIRE.to_owned(), CLOUD_CONV_KEY_ID.to_owned()),
        (HEADER_TIMESTAMP_WIRE.to_owned(), now_ms.to_string()),
        (HEADER_TOKEN_WIRE.to_owned(), wrong_scope_tok),
        (HEADER_SCOPE_WIRE.to_owned(), wrong_scope),
    ];
    let err = verify_docs_to_edge_hmac(
        &wrong_scope_hdrs,
        "POST",
        &secrets,
        "default",
        "/__internal/doc-batch-admit",
        &body,
        now_ms,
    )
    .unwrap_err();
    assert_eq!(err.status, 401);
    assert_eq!(err.code, "unauthorized");

    // Non-empty X-Pika-Cloud-Conv-Id header rejected fail-closed -> 401 unauthorized
    let mut with_conv_id = headers.clone();
    with_conv_id.push((HEADER_CONV_ID_WIRE.to_owned(), "cc_injected01".to_owned()));
    let err = verify_docs_to_edge_hmac(
        &with_conv_id,
        "POST",
        &secrets,
        "default",
        "/__internal/doc-batch-admit",
        &body,
        now_ms,
    )
    .unwrap_err();
    assert_eq!(err.status, 401);
    assert_eq!(err.code, "unauthorized");
}

// ============================================================================
// 2. Request Validation + PikaDO Admission Resolution (Existing Conv & Bot Conv)
// ============================================================================

#[test]
fn parse_doc_batch_admit_request_validates_fields() {
    let ok_conv = parse_doc_batch_admit_request(
        br#"{"docId":"doc_1","batchId":"batch_1","occurrenceId":"occ_1","to":{"sessionId":"cc_12345678","name":"Cloud","conversationId":"cc_12345678"},"message":"Hello"}"#,
    )
    .unwrap();
    assert_eq!(ok_conv.to.conversation_id.as_deref(), Some("cc_12345678"));

    let ok_bot_prefix = parse_doc_batch_admit_request(
        br#"{"docId":"doc_1","batchId":"batch_1","occurrenceId":"occ_1","to":{"sessionId":"bot:bot_xyz","name":"Bot"},"message":"Hello"}"#,
    )
    .unwrap();
    assert!(ok_bot_prefix.to.conversation_id.is_none());

    for bad_json in [
        &b"not json"[..],
        &b"{}"[..],
        br#"{"docId":"","batchId":"b1","occurrenceId":"o1","to":{"botId":"bot_1"},"message":"hi"}"#,
        br#"{"docId":"d1","batchId":"b1","occurrenceId":"o1","to":{"botId":"bot_1"},"message":"   "}"#,
        br#"{"docId":"d1","batchId":"b1","occurrenceId":"o1","to":{"conversationId":"bad_conv"},"message":"hi"}"#,
        br#"{"docId":"d1","batchId":"b1","occurrenceId":"o1","to":{"sessionId":"sess_local","name":"Local"},"message":"hi"}"#,
    ] {
        let err = parse_doc_batch_admit_request(bad_json).unwrap_err();
        assert_eq!(err.status, 400, "expected 400 for {:?}", String::from_utf8_lossy(bad_json));
    }
}

#[tokio::test]
async fn doc_batch_admit_resolves_existing_human_and_bot_conversations_and_rejects_inactive() {
    let mut h = setup_cloud_harness();
    let bot_id = create_bot(&mut h, "Doc Reviewer", "doc-reviewer", "proposer").await;

    // 1. Existing active Human conversation with projectId
    let human_conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            project_id: Some("proj_docs".to_owned()),
            ..Default::default()
        },
    );

    let now_ms = h.clock.now_ms();
    let human_body = serde_json::to_vec(&json!({
        "docId": "doc_spec_01",
        "batchId": "batch_human_01",
        "occurrenceId": "occ_human_01",
        "to": {
            "sessionId": human_conv_id,
            "name": "Human Cloud",
            "conversationId": human_conv_id,
        },
        "message": "Review section 2 please.",
        "note": "Urgent",
        "items": [{"threadId": "t1", "messageId": "m1", "messageUid": "msgu_1", "revision": 1}],
    }))
    .unwrap();
    let (hdrs, _) = sign_docs_to_edge_like_ts(
        TEST_HMAC_SECRET,
        "default",
        "POST",
        "/__internal/doc-batch-admit",
        &human_body,
        now_ms,
    );
    verify_docs_to_edge_hmac(
        &hdrs,
        "POST",
        &secrets_with(Some(TEST_HMAC_SECRET)),
        "default",
        "/__internal/doc-batch-admit",
        &human_body,
        now_ms,
    )
    .unwrap();
    let human_req = parse_doc_batch_admit_request(&human_body).unwrap();
    let human_res = do_doc_batch_admit_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &human_req)
        .into_result()
        .unwrap();
    assert_eq!(human_res.conversation_id, human_conv_id);
    assert!(human_res.bot_id.is_none());
    assert!(human_res.bot_epoch.is_none());
    assert!(human_res.tool_effects.is_none());
    assert!(human_res.allowed_memory_scopes.is_none());
    assert!(human_res.needs_init.is_none());
    assert_eq!(human_res.admit_body["producer"], "doc_batch");
    assert_eq!(human_res.admit_body["occurrenceId"], "occ_human_01");
    assert_eq!(human_res.admit_body["recipient"], human_conv_id);
    assert_eq!(human_res.admit_body["admissionId"], "adm_doc_occ_human_01");
    assert_eq!(human_res.admit_body["kind"], "doc_batch");
    assert_eq!(human_res.admit_body["triggerKind"], "owner_doc_batch");
    assert_eq!(human_res.admit_body["trustClass"], "owner_trusted");
    assert_eq!(human_res.admit_body["targetDocId"], "doc_spec_01");
    assert_eq!(human_res.admit_body["projectId"], "proj_docs");
    assert_eq!(human_res.admit_body["content"], "Review section 2 please.");
    assert_eq!(human_res.admit_body["whenBusy"], "followUp");
    assert!(human_res.admit_body.get("botEpoch").is_none());

    // 2. Existing active Bot conversation returns botEpoch + OwnerDocBatch policy metadata
    let bot_conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    let bot_body = serde_json::to_vec(&json!({
        "docId": "doc_spec_02",
        "batchId": "batch_bot_02",
        "occurrenceId": "occ_bot_02",
        "to": {
            "sessionId": bot_conv_id,
            "name": "Doc Reviewer",
            "conversationId": bot_conv_id,
        },
        "message": "Check API invariants.",
    }))
    .unwrap();
    let bot_req = parse_doc_batch_admit_request(&bot_body).unwrap();
    let bot_res = do_doc_batch_admit_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &bot_req)
        .into_result()
        .unwrap();
    assert_eq!(bot_res.conversation_id, bot_conv_id);
    assert_eq!(bot_res.bot_id.as_deref(), Some(bot_id.as_str()));
    assert_eq!(bot_res.bot_epoch, Some(1));
    assert!(bot_res.needs_init.is_none());
    let effects = bot_res.tool_effects.as_ref().expect("bot toolEffects");
    assert!(!effects.is_empty());
    assert!(bot_res.allowed_memory_scopes.is_some());
    assert_eq!(bot_res.admit_body["botEpoch"], 1);
    assert_eq!(bot_res.admit_body["targetDocId"], "doc_spec_02");
    assert_eq!(bot_res.admit_body["triggerKind"], "owner_doc_batch");
    assert!(bot_res.admit_body["toolEffects"].is_object());
    assert!(bot_res.admit_body["allowedMemoryScopes"].is_array());

    // 3. Inactive lifecycle states fail closed: missing (404), initializing (409), sealed (409),
    //    released (410), deleted (410), untrusted_external (409)
    let mut missing_req = bot_req.clone();
    missing_req.to.conversation_id = Some("cc_missing_9999".to_owned());
    assert_eq!(
        do_doc_batch_admit_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &missing_req)
            .into_result()
            .unwrap_err()
            .status,
        404
    );

    let init_only = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        None,
        &CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let CloudConvCreateRpcResp::NeedsInit { conversation: init_conv, .. } = init_only else {
        panic!("expected NeedsInit");
    };
    let mut init_req = human_req.clone();
    init_req.to.conversation_id = Some(init_conv.id.clone());
    let err = do_doc_batch_admit_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &init_req)
        .into_result()
        .unwrap_err();
    assert_eq!(err.status, 409);
    assert_eq!(err.code, "conversation_initializing");

    // Sealed conversation -> 409 conversation_sealed
    let sealed_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            ..Default::default()
        },
    );
    let _ = do_cloud_conv_seal(
        &h.meta,
        &h.clock,
        &CloudConvSealRpcReq {
            id: sealed_id.clone(),
            manifest: catalog::CloudSealManifest {
                sealed_entry_id: 1,
                sealed_entry_count: 1,
                sealed_inbox_count: 0,
                sealed_sha256: "a".repeat(64),
            },
        },
    )
    .into_result()
    .unwrap();
    let mut sealed_req = human_req.clone();
    sealed_req.to.conversation_id = Some(sealed_id);
    let err = do_doc_batch_admit_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &sealed_req)
        .into_result()
        .unwrap_err();
    assert_eq!(err.status, 409);
    assert_eq!(err.code, "conversation_sealed");

    // Released conversation (only isolated bot_automated conversations can be released) -> 410 conversation_released
    let released_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    let _ = do_cloud_conv_release(
        &h.meta,
        &h.clock,
        &CloudConvReleaseRpcReq {
            id: released_id.clone(),
            retention_ms: None, ..Default::default() },
    )
    .into_result()
    .unwrap();
    let mut released_req = human_req.clone();
    released_req.to.conversation_id = Some(released_id);
    let err = do_doc_batch_admit_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &released_req)
        .into_result()
        .unwrap_err();
    assert_eq!(err.status, 410);
    assert_eq!(err.code, "conversation_released");

    // Deleted conversation -> 410 conversation_deleted
    let deleted_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            ..Default::default()
        },
    );
    let _ = do_cloud_conv_delete(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvDeleteRpcReq {
            uid: "default".to_owned(),
            id: deleted_id.clone(),
            drain_mode: false,
            expected_sealed_entry_id: None,
            expected_sealed_sha256: None,
        },
    )
    .into_result()
    .unwrap();
    let mut deleted_req = human_req.clone();
    deleted_req.to.conversation_id = Some(deleted_id);
    let err = do_doc_batch_admit_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &deleted_req)
        .into_result()
        .unwrap_err();
    assert_eq!(err.status, 410);
    assert_eq!(err.code, "conversation_deleted");

    // UntrustedExternal conversation rejects owner_doc_batch with 409 immutable_context_mismatch
    let untrusted_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            ..Default::default()
        },
    );
    let mut untrusted_req = human_req.clone();
    untrusted_req.to.conversation_id = Some(untrusted_id);
    let err = do_doc_batch_admit_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &untrusted_req)
        .into_result()
        .unwrap_err();
    assert_eq!(err.status, 409);
    assert_eq!(err.code, "immutable_context_mismatch");
}

#[tokio::test]
async fn doc_batch_recipient_creates_deterministic_bot_conversation_and_is_idempotent_on_repeat() {
    let mut h = setup_cloud_harness();
    let bot_id = create_bot(&mut h, "Spec Gardener", "spec-gardener", "operator").await;

    let now_ms = h.clock.now_ms();
    // Address Bot via `sessionId: "bot:<botId>"` (without `to.botId`) to verify prefix fallback!
    let raw_body = serde_json::to_vec(&json!({
        "docId": "doc_rfc_016",
        "batchId": "batch_first",
        "occurrenceId": "occ_first_123",
        "to": {
            "sessionId": format!("bot:{bot_id}"),
            "name": "Spec Gardener",
        },
        "message": "Please apply these 3 edits to RFC-016.",
    }))
    .unwrap();
    let (hdrs, _) = sign_docs_to_edge_like_ts(
        TEST_HMAC_SECRET,
        "default",
        "POST",
        "/__internal/doc-batch-admit",
        &raw_body,
        now_ms,
    );
    verify_docs_to_edge_hmac(
        &hdrs,
        "POST",
        &secrets_with(Some(TEST_HMAC_SECRET)),
        "default",
        "/__internal/doc-batch-admit",
        &raw_body,
        now_ms,
    )
    .unwrap();
    let req1 = parse_doc_batch_admit_request(&raw_body).unwrap();

    // 1. First call creates deterministic `doc:doc_rfc_016` BotPersistent conversation with hydrated needs_init
    let res1 = do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &req1)
        .into_result()
        .unwrap();
    let conv_id = res1.conversation_id.clone();
    assert!(conv_id.starts_with("cc_"));
    assert_eq!(res1.bot_id.as_deref(), Some(bot_id.as_str()));
    assert_eq!(res1.bot_epoch, Some(1));
    assert!(res1.tool_effects.is_some());
    assert!(res1.allowed_memory_scopes.is_some());
    let init1 = res1.needs_init.as_ref().expect("newly created Bot conversation needs init");
    assert!(!init1.init_nonce.is_empty());
    assert!(init1.init_deadline_ms > now_ms);
    assert_eq!(init1.init_body["conversationId"], conv_id);
    assert_eq!(init1.init_body["ownerKind"], "bot_persistent");
    assert_eq!(init1.init_body["botId"], bot_id);
    assert_eq!(init1.init_body["trustClass"], "owner_trusted");
    assert_eq!(init1.init_body["logicalKey"], "doc:doc_rfc_016");
    assert_eq!(init1.init_body["botEpoch"], 1);
    assert_eq!(
        init1.init_body["soulMd"],
        "Carefully review document comment batches."
    );
    assert!(init1.init_body["toolEffects"].is_object());
    assert!(init1.init_body["allowedMemoryScopes"].is_array());
    assert_eq!(res1.admit_body["producer"], "doc_batch");
    assert_eq!(res1.admit_body["occurrenceId"], "occ_first_123");
    assert_eq!(res1.admit_body["recipient"], conv_id);
    assert_eq!(res1.admit_body["admissionId"], "adm_doc_occ_first_123");
    assert_eq!(res1.admit_body["kind"], "doc_batch");
    assert_eq!(res1.admit_body["triggerKind"], "owner_doc_batch");
    assert_eq!(res1.admit_body["trustClass"], "owner_trusted");
    assert_eq!(res1.admit_body["targetDocId"], "doc_rfc_016");
    assert_eq!(res1.admit_body["botEpoch"], 1);
    assert_eq!(res1.admit_body["whenBusy"], "followUp");

    // P1-1 regression: default Proposer first-turn doc_batch scopes toolEffects strictly to
    // document + memory + bot-reporting tools so registered schemas stay inside the 4,096-token
    // fixed prompt budget when PIKA_DOCS is bound!
    let scoped_effects = res1.tool_effects.as_ref().expect("scoped doc_batch toolEffects");
    assert_eq!(
        scoped_effects.get("document_read"),
        Some(&pika_core::policy::PolicyEffect::Allow)
    );
    assert_eq!(
        scoped_effects.get("document_comments"),
        Some(&pika_core::policy::PolicyEffect::Allow)
    );
    assert_eq!(
        scoped_effects.get("document_reply"),
        Some(&pika_core::policy::PolicyEffect::Allow)
    );
    assert_eq!(
        scoped_effects.get("document_edit"),
        Some(&pika_core::policy::PolicyEffect::Allow)
    );
    assert_eq!(
        scoped_effects.get("memory_read"),
        Some(&pika_core::policy::PolicyEffect::Allow)
    );
    for excluded_tool in [
        "mcp__magpie_web_search__web_search",
        "cloud_mcp_list_tools",
        "cloud_mcp_call",
        "node_list",
        "wait_create",
        "wait_cancel",
        "worktree_create",
        "agent_spawn",
        "agent_send",
        "agent_status",
        "agent_stop",
    ] {
        assert_eq!(
            scoped_effects.get(excluded_tool),
            Some(&pika_core::policy::PolicyEffect::Deny),
            "first-turn doc_batch must exclude {excluded_tool} from prompt budget"
        );
        assert_eq!(
            init1.init_body["toolEffects"][excluded_tool], "deny",
            "init_body.toolEffects must match scoped doc_batch policy for {excluded_tool}"
        );
        assert_eq!(
            res1.admit_body["toolEffects"][excluded_tool], "deny",
            "admit_body.toolEffects must match scoped doc_batch policy for {excluded_tool}"
        );
    }

    // 2. Retry BEFORE activation reuses the same Initializing conversation (zero duplicate rows!)
    let retry_before_act =
        do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &req1)
            .into_result()
            .unwrap();
    assert_eq!(retry_before_act.conversation_id, conv_id);
    assert_eq!(
        retry_before_act.needs_init.as_ref().unwrap().init_nonce,
        init1.init_nonce
    );
    let conv_count_before: usize = h
        .meta
        .read(|r| Ok(catalog::list_bot_conversations(r, &bot_id, true, 50)?.len()))
        .unwrap();
    assert_eq!(conv_count_before, 1);

    // 3. Activate conversation, then send a second batch to the same `(botId, docId)` using `to.botId`
    let _ = do_cloud_conv_activate(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvActivateRpcReq {
            uid: "default".to_owned(),
            id: conv_id.clone(),
            init_nonce: init1.init_nonce.clone(),
        },
    )
    .into_result()
    .unwrap();

    let raw_body2 = serde_json::to_vec(&json!({
        "docId": "doc_rfc_016",
        "batchId": "batch_second",
        "occurrenceId": "occ_second_456",
        "to": {
            "sessionId": format!("bot:{bot_id}"),
            "name": "Spec Gardener",
            "botId": bot_id,
        },
        "message": "Follow-up comment on section 4.",
    }))
    .unwrap();
    let req2 = parse_doc_batch_admit_request(&raw_body2).unwrap();
    let res2 = do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &req2)
        .into_result()
        .unwrap();
    assert_eq!(res2.conversation_id, conv_id);
    assert!(
        res2.needs_init.is_none(),
        "already-active doc:<docId> conversation must not require re-init"
    );
    assert_eq!(res2.admit_body["recipient"], conv_id);
    assert_eq!(res2.admit_body["admissionId"], "adm_doc_occ_second_456");

    let conv_count_after: usize = h
        .meta
        .read(|r| Ok(catalog::list_bot_conversations(r, &bot_id, true, 50)?.len()))
        .unwrap();
    assert_eq!(conv_count_after, 1);

    // Verify DB row carries exact logical_key & active state
    let row = h
        .meta
        .read(|r| catalog::get_cloud_conversation(r, &conv_id))
        .unwrap()
        .unwrap();
    assert_eq!(row.logical_key.as_deref(), Some("doc:doc_rfc_016"));
    assert_eq!(row.owner_kind, CloudOwnerKind::BotPersistent);
    assert_eq!(row.trust_class, CloudTrustClass::OwnerTrusted);
    assert_eq!(row.lifecycle_state, CloudLifecycleState::Active);

    // 4. Different docId creates a distinct conversation for the same Bot; if its init deadline
    //    expires before activation, repeat lookup returns 503 cloud_conv_init_expired cleanly!
    let mut req_other_doc: DocBatchAdmitReq = req2.clone();
    req_other_doc.doc_id = "doc_other_099".to_owned();
    req_other_doc.occurrence_id = "occ_other_999".to_owned();
    let res_other = do_doc_batch_recipient_resolve(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        None,
        &req_other_doc,
    )
    .into_result()
    .unwrap();
    assert_ne!(res_other.conversation_id, conv_id);
    let other_init = res_other.needs_init.as_ref().unwrap();
    assert_eq!(other_init.init_body["logicalKey"], "doc:doc_other_099");

    let saved_now = h.clock.now_ms();
    h.clock.set(other_init.init_deadline_ms + 1);
    let expired_err = do_doc_batch_recipient_resolve(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        None,
        &req_other_doc,
    )
    .into_result()
    .unwrap_err();
    assert_eq!(expired_err.status, 503);
    assert_eq!(expired_err.code, "cloud_conv_init_expired");
    h.clock.set(saved_now);

    // 5. Paused or disabled Bot and paused cloud execution fail closed!
    let pause_resp = h
        .post_json(&format!("/api/v1/bots/{bot_id}/pause"), vec![], json!({}))
        .await;
    assert_eq!(pause_resp.status, 200);
    let abort_epoch = json_body(&pause_resp)["botEpoch"].as_i64().unwrap();
    let paused_err =
        do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &req2)
            .into_result()
            .unwrap_err();
    assert_eq!(paused_err.status, 409);
    assert_eq!(paused_err.code, "bot_paused");

    // Ack pause cutoff so resume succeeds and advances botEpoch -> verify next admit gets updated botEpoch!
    let _ = do_cloud_conv_pause_cutoff_ack(
        &h.meta,
        &h.clock,
        &CloudConvPauseCutoffAckRpcReq {
            conversation_id: conv_id.clone(),
            abort_epoch,
        },
    )
    .into_result()
    .unwrap();
    let resume_resp = h
        .post_json(&format!("/api/v1/bots/{bot_id}/resume"), vec![], json!({}))
        .await;
    assert_eq!(resume_resp.status, 200, "resume: {}", body_str(&resume_resp));
    let resumed_res =
        do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &req2)
            .into_result()
            .unwrap();
    assert_eq!(resumed_res.conversation_id, conv_id);
    assert_eq!(resumed_res.bot_epoch, Some(abort_epoch));
    assert_eq!(resumed_res.admit_body["botEpoch"], abort_epoch);

    let disable_resp = h
        .patch_json(
            &format!("/api/v1/bots/{bot_id}"),
            vec![],
            json!({ "enabled": false }),
        )
        .await;
    assert_eq!(disable_resp.status, 200);
    let disabled_err =
        do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &req2)
            .into_result()
            .unwrap_err();
    assert_eq!(disabled_err.status, 409);
    assert_eq!(disabled_err.code, "bot_disabled");

    let mut missing_bot_req = req2.clone();
    missing_bot_req.to.bot_id = Some("bot_nonexistent".to_owned());
    let missing_bot_err = do_doc_batch_recipient_resolve(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        None,
        &missing_bot_req,
    )
    .into_result()
    .unwrap_err();
    assert_eq!(missing_bot_err.status, 404);
    assert_eq!(missing_bot_err.code, "bot_not_found");

    let mut paused_exec_cfg = h.worker_cfg.clone();
    paused_exec_cfg.cloud_emergency_drain = true;
    let exec_paused_err =
        do_doc_batch_recipient_resolve(&h.meta, &paused_exec_cfg, &h.clock, &h.id_gen, None, &req2)
            .into_result()
            .unwrap_err();
    assert_eq!(exec_paused_err.status, 503);
    assert_eq!(exec_paused_err.code, "cloud_conv_paused");
}

#[test]
fn doc_batch_recipient_route_matches_and_enforces_post_only() {
    assert!(is_edge_cloud_internal_route("/__internal/doc-batch-recipient"));
    assert!(is_edge_cloud_internal_route("/__internal/doc-batch-recipient/"));
    let matched = match_edge_cloud_internal_route("/__internal/doc-batch-recipient").unwrap();
    assert_eq!(matched, EdgeCloudInternalRoute::DocBatchRecipient);
    assert!(matched.allows_method("POST"));
    assert!(!matched.allows_method("GET"));
    assert_eq!(matched.allow_header(), "POST");
}

#[tokio::test]
async fn doc_batch_recipient_resolves_explicit_and_legacy_without_creating() {
    let mut h = setup_cloud_harness();
    let bot_id = create_bot(&mut h, "Legacy Gardener", "legacy-gardener", "operator").await;
    let t1 = h.clock.now_ms();
    let conv_a = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some("doc:doc_legacy_01".to_owned()),
            ..Default::default()
        },
    );
    let t_batch = t1 + 1_000;
    h.clock.set(t_batch);
    let legacy_body = serde_json::to_vec(&json!({
        "docId": "doc_legacy_01",
        "batchId": "batch_legacy_01",
        "occurrenceId": "occ_legacy_01",
        "to": { "sessionId": format!("bot:{bot_id}"), "name": "Legacy Gardener", "botId": bot_id },
        "message": "Check the legacy batch.",
        "existingBeforeMs": t_batch,
    }))
    .unwrap();
    let legacy_req = parse_doc_batch_admit_request(&legacy_body).unwrap();
    let found = do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &legacy_req)
        .into_result()
        .unwrap();
    assert_eq!(found.conversation_id, conv_a);
    assert!(found.needs_init.is_none());

    // Archived ones still fit; sending to the explicit id keeps working archived.
    let patch = catalog::PatchCloudConversation { archived: Some(true), ..Default::default() };
    h.meta
        .tx(|tx| catalog::patch_cloud_conversation(tx, &conv_a, &patch, t_batch + 1))
        .unwrap();
    let archived_found = do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &legacy_req)
        .into_result()
        .unwrap();
    assert_eq!(archived_found.conversation_id, conv_a);
    let explicit_body = serde_json::to_vec(&json!({
        "docId": "doc_legacy_01",
        "batchId": "batch_legacy_01",
        "occurrenceId": "occ_legacy_01",
        "to": { "sessionId": conv_a, "name": "Legacy Gardener", "conversationId": conv_a, "botId": bot_id },
        "message": "Check the legacy batch.",
    }))
    .unwrap();
    let explicit_req = parse_doc_batch_admit_request(&explicit_body).unwrap();
    let admitted = do_doc_batch_admit_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &explicit_req)
        .into_result()
        .unwrap();
    assert_eq!(admitted.conversation_id, conv_a);
    assert_eq!(admitted.admit_body["recipient"], conv_a);

    // A second active conversation older than the batch makes the legacy lookup ambiguous.
    h.clock.set(t1 + 500);
    let conv_b = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some("doc:doc_legacy_01".to_owned()),
            ..Default::default()
        },
    );
    assert_ne!(conv_b, conv_a);
    let t_b = t_batch + 1_000;
    h.clock.set(t_b);
    let ambiguous = do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &legacy_req)
        .into_result()
        .unwrap_err();
    assert_eq!(ambiguous.status, 409);
    assert_eq!(ambiguous.code, "doc_batch_recipient_ambiguous");

    // Newer than the batch, or none at all: fail visibly and never create one.
    let mut newer_body = legacy_body.clone();
    let newer: serde_json::Value = serde_json::from_slice(&newer_body).unwrap();
    let mut newer_val = newer.clone();
    newer_val["docId"] = json!("doc_legacy_newer");
    newer_val["batchId"] = json!("batch_legacy_newer");
    newer_val["occurrenceId"] = json!("occ_legacy_newer");
    newer_val["existingBeforeMs"] = json!(t_b - 1);
    newer_body = serde_json::to_vec(&newer_val).unwrap();
    let newer_req = parse_doc_batch_admit_request(&newer_body).unwrap();
    let created = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some("doc:doc_legacy_newer".to_owned()),
            ..Default::default()
        },
    );
    assert!(!created.is_empty());
    let newer_err = do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &newer_req)
        .into_result()
        .unwrap_err();
    assert_eq!(newer_err.status, 404);
    assert_eq!(newer_err.code, "doc_batch_recipient_not_found");
    let newer_count: usize = h
        .meta
        .read(|r| Ok(catalog::list_bot_conversations(r, &bot_id, true, 50)?.len()))
        .unwrap();
    assert_eq!(newer_count, 3);

    let mut none_val = newer.clone();
    none_val["docId"] = json!("doc_legacy_none");
    none_val["batchId"] = json!("batch_legacy_none");
    none_val["occurrenceId"] = json!("occ_legacy_none");
    none_val["existingBeforeMs"] = json!(t_b + 10_000);
    let none_req = parse_doc_batch_admit_request(&serde_json::to_vec(&none_val).unwrap()).unwrap();
    let none_err = do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &none_req)
        .into_result()
        .unwrap_err();
    assert_eq!(none_err.status, 404);
    assert_eq!(none_err.code, "doc_batch_recipient_not_found");
    let none_count: usize = h
        .meta
        .read(|r| Ok(catalog::list_bot_conversations(r, &bot_id, true, 50)?.len()))
        .unwrap();
    assert_eq!(none_count, 3);

    // Explicit missing conversation uses its own code, distinct from an old Edge's missing route.
    let mut missing_val = newer.clone();
    missing_val["to"] = json!({ "sessionId": "cc_missing_9999", "name": "Missing", "conversationId": "cc_missing_9999" });
    missing_val.as_object_mut().unwrap().remove("existingBeforeMs");
    let missing_req = parse_doc_batch_admit_request(&serde_json::to_vec(&missing_val).unwrap()).unwrap();
    let missing_err = do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &missing_req)
        .into_result()
        .unwrap_err();
    assert_eq!(missing_err.status, 404);
    assert_eq!(missing_err.code, "conversation_not_found");
}

#[tokio::test]
async fn doc_batch_recipient_keeps_one_recipient_after_archive_and_delete() {
    let mut h = setup_cloud_harness();
    let bot_id = create_bot(&mut h, "Once Gardener", "once-gardener", "operator").await;
    let body = serde_json::to_vec(&json!({
        "docId": "doc_once_01",
        "batchId": "batch_once_01",
        "occurrenceId": "occ_once_01",
        "to": { "sessionId": format!("bot:{bot_id}"), "name": "Once Gardener", "botId": bot_id },
        "message": "Please run this batch once.",
    }))
    .unwrap();
    let req = parse_doc_batch_admit_request(&body).unwrap();
    let first = do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &req)
        .into_result()
        .unwrap();
    let conv_id = first.conversation_id.clone();
    let init = first.needs_init.as_ref().expect("new conversation needs init");
    let _ = do_cloud_conv_activate(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvActivateRpcReq {
            uid: "default".to_owned(),
            id: conv_id.clone(),
            init_nonce: init.init_nonce.clone(),
        },
    )
    .into_result()
    .unwrap();
    // Repeating the recipient route after a lost reply returns the same conversation.
    let repeat = do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &req)
        .into_result()
        .unwrap();
    assert_eq!(repeat.conversation_id, conv_id);
    assert!(repeat.needs_init.is_none());

    // Archive the conversation: the stored recipient still receives the retry, archived or not.
    let patch = catalog::PatchCloudConversation { archived: Some(true), ..Default::default() };
    h.meta
        .tx(|tx| catalog::patch_cloud_conversation(tx, &conv_id, &patch, h.clock.now_ms()))
        .unwrap();
    let mut addressed_body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    addressed_body["to"]["conversationId"] = json!(conv_id);
    let addressed_req = parse_doc_batch_admit_request(&serde_json::to_vec(&addressed_body).unwrap()).unwrap();
    let archived_admit = do_doc_batch_admit_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &addressed_req)
        .into_result()
        .unwrap();
    assert_eq!(archived_admit.conversation_id, conv_id);
    assert_eq!(archived_admit.admit_body["recipient"], conv_id);

    // An old docs Worker admit without a chosen recipient is rejected, never re-choosing a recipient.
    let old_style_err = do_doc_batch_admit_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &req)
        .into_result()
        .unwrap_err();
    assert_eq!(old_style_err.status, 400);
    assert_eq!(old_style_err.code, "bad_request");
    let count_after_archive: usize = h
        .meta
        .read(|r| Ok(catalog::list_bot_conversations(r, &bot_id, true, 50)?.len()))
        .unwrap();
    assert_eq!(count_after_archive, 1);

    // Deleted conversation: the same stored recipient ends as 410 conversation_deleted.
    let _ = do_cloud_conv_delete(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvDeleteRpcReq {
            uid: "default".to_owned(),
            id: conv_id.clone(),
            drain_mode: false,
            expected_sealed_entry_id: None,
            expected_sealed_sha256: None,
        },
    )
    .into_result()
    .unwrap();
    let deleted_err = do_doc_batch_admit_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &addressed_req)
        .into_result()
        .unwrap_err();
    assert_eq!(deleted_err.status, 410);
    assert_eq!(deleted_err.code, "conversation_deleted");
    let deleted_recipient_err = do_doc_batch_recipient_resolve(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &addressed_req)
        .into_result()
        .unwrap_err();
    assert_eq!(deleted_recipient_err.status, 410);
    assert_eq!(deleted_recipient_err.code, "conversation_deleted");
}

#[test]
fn parse_doc_batch_conv_admit_response_matches_document_do_contract() {
    // String submissionId -> 200 contract
    let ok_str: Value = parse_doc_batch_conv_admit_response(
        200,
        br#"{"ok":true,"admitted":true,"deduplicated":false,"submissionId":"sub_42","queued":false,"discardedStaleEpoch":false}"#,
        "cc_1234abcd",
        "doc_1",
        "batch_1",
        "occ_1",
    )
    .unwrap();
    assert_eq!(
        ok_str,
        json!({
            "admitted": true,
            "submissionId": "sub_42",
            "conversationId": "cc_1234abcd",
            "docId": "doc_1",
            "batchId": "batch_1",
            "occurrenceId": "occ_1",
        })
    );

    // Numeric submissionId -> also accepted by `document-do.ts:255`
    let ok_num = parse_doc_batch_conv_admit_response(
        200,
        br#"{"ok":true,"admitted":true,"submissionId":17}"#,
        "cc_1234abcd",
        "doc_1",
        "batch_1",
        "occ_1",
    )
    .unwrap();
    assert_eq!(ok_num["admitted"], true);
    assert_eq!(ok_num["submissionId"], 17);

    // Stale epoch discard -> 409 stale_bot_epoch (never falsely announces batch!)
    let stale_err = parse_doc_batch_conv_admit_response(
        200,
        br#"{"ok":true,"admitted":false,"submissionId":null,"discardedStaleEpoch":true,"convMinEpoch":2}"#,
        "cc_1234abcd",
        "doc_1",
        "batch_1",
        "occ_1",
    )
    .unwrap_err();
    assert_eq!(stale_err.status, 409);
    assert_eq!(stale_err.code, "stale_bot_epoch");

    // Missing submissionId -> 502 fail closed
    let missing_sub = parse_doc_batch_conv_admit_response(
        200,
        br#"{"ok":true,"admitted":true}"#,
        "cc_1234abcd",
        "doc_1",
        "batch_1",
        "occ_1",
    )
    .unwrap_err();
    assert_eq!(missing_sub.status, 502);
    assert_eq!(missing_sub.code, "invalid_admit_response");

    // Non-2xx upstream status propagates structured error
    let upstream_429 = parse_doc_batch_conv_admit_response(
        429,
        br#"{"error":"inbox_full","message":"Inbox is full"}"#,
        "cc_1234abcd",
        "doc_1",
        "batch_1",
        "occ_1",
    )
    .unwrap_err();
    assert_eq!(upstream_429.status, 429);
    assert_eq!(upstream_429.code, "inbox_full");

    // Changed envelope against an existing receipt: ConversationDO answers 409 digest_mismatch,
    // which proves this occurrence was received before.
    let digest = parse_doc_batch_conv_admit_response(
        409,
        br#"{"error":"digest_mismatch","message":"Internal admission key was already recorded with a different contentDigest"}"#,
        "cc_1234abcd",
        "doc_1",
        "batch_1",
        "occ_1",
    )
    .unwrap_err();
    assert_eq!(digest.status, 409);
    assert_eq!(digest.code, "digest_mismatch");
}

// ============================================================================
// 3. PIKA_E0_BOOTSTRAP=true Health-Only Traffic Gate
// ============================================================================

#[test]
fn e0_bootstrap_gate_allows_only_get_head_health_and_rejects_everything_else_with_503() {
    for allowed_path in ["/health", "/health/", "/api/health", "/api/health/"] {
        assert!(is_e0_bootstrap_health_path(allowed_path), "{allowed_path}");
        assert!(
            check_e0_bootstrap_gate(true, "GET", allowed_path).is_ok(),
            "GET {allowed_path}"
        );
        assert!(
            check_e0_bootstrap_gate(true, "HEAD", allowed_path).is_ok(),
            "HEAD {allowed_path}"
        );
    }

    for (method, path) in [
        ("POST", "/health"),
        ("POST", "/api/health"),
        ("PUT", "/api/health"),
        ("DELETE", "/api/health"),
        ("OPTIONS", "/api/health"),
        ("POST", "/__internal/doc-batch-admit"),
        ("POST", "/__internal/cloud-conv/latch"),
        ("GET", "/__internal/cloud-conv/config"),
        ("POST", "/__internal/tail-ingest"),
        ("POST", "/api/v1/bots"),
        ("GET", "/api/v1/nodes"),
        ("GET", "/api/v1/sessions"),
        ("GET", "/api/v1/documents"),
        ("GET", "/api/node/ws"),
        ("GET", "/api/public/share_1"),
        ("GET", "/"),
        ("HEAD", "/"),
        ("GET", "/assets/index.js"),
    ] {
        let err = check_e0_bootstrap_gate(true, method, path)
            .expect_err(&format!("E0 gate must reject {method} {path}"));
        assert_eq!(err.status, 503, "{method} {path}");
        assert_eq!(err.code, "e0_bootstrap_read_only", "{method} {path}");
        assert!(
            err.headers.iter().any(|(k, v)| {
                k.eq_ignore_ascii_case("cache-control") && v.contains("no-store")
            }),
            "missing cache-control: no-store on 503 for {method} {path}"
        );

        // When PIKA_E0_BOOTSTRAP=false, gate is transparent
        assert!(
            check_e0_bootstrap_gate(false, method, path).is_ok(),
            "inactive E0 gate must allow {method} {path}"
        );
    }

    let root_body = e0_bootstrap_health_body("default", "");
    assert_eq!(root_body["ok"], true);
    assert_eq!(root_body["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(root_body["status"], "ok");
    assert_eq!(root_body["uid"], "default");
    assert_eq!(root_body["basePath"], "/");
    assert_eq!(root_body["e0Bootstrap"], true);
    assert_eq!(root_body["features"], json!([]));

    let mounted_body = e0_bootstrap_health_body("alice", "/pika/u/alice/");
    assert_eq!(mounted_body["uid"], "alice");
    assert_eq!(mounted_body["basePath"], "/pika/u/alice");
    assert_eq!(mounted_body["e0Bootstrap"], true);
    assert_eq!(mounted_body["features"], json!([]));
}
