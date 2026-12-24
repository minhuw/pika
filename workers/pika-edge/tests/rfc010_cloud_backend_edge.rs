//! Comprehensive RFC-010 Rust Backend, Native Parity, and Cloudflare Edge Worker verification suite.

mod common;

use std::collections::{BTreeMap, BTreeSet};

use common::WorkerHarness;
use pika_backend::auth::{AuthMode, WorkerConfig};
use pika_backend::cloud_auth::{
    AggregatedAuthStatus, CLOUD_CONV_PROTO_VERSION, CloudConvSecrets, HEADER_PROTO_WIRE,
    HmacDirection, HmacKeyId, WorkerAuthStatus, build_hmac_signing_input, secret_fingerprint,
    sign_cloud_conv_headers, validate_cloud_https_origin, validate_cloud_uid,
    validate_conversation_id, verify_cloud_conv_headers,
};
use pika_backend::maintenance::plan_alarm_jobs;
use pika_backend::query::{QueryParams, parse_cloud_conversations_list_query};
use pika_backend::route_table::{
    RouteId, RouteMatch, match_route, parse_empty_or_empty_json_object_body,
};
use pika_backend::split_rpc::{
    CLOUD_ACTIVE_TENANTS_CURSOR_KEY, CLOUD_ACTIVE_TENANTS_PREFIX,
    CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS, CLOUD_CRON_MAX_TENANTS, CloudConvAccessRpcReq,
    CloudConvActivateRpcReq, CloudConvActivateRpcResp, CloudConvConfigRpcReq,
    CloudConvCreateRpcReq, CloudConvCreateRpcResp, CloudConvDeleteRpcReq, CloudConvListRpcReq,
    CloudConvMetaRpcReq, CloudConvPatchRollbackRpcReq, CloudConvPatchRpcReq,
    CloudConvRepairBeginRpcReq, CloudConvRepairCompleteRpcReq, CloudConvSealRpcReq,
    CloudConvSyncPurgeDoneRpcReq, CloudCronBackend, CloudCronListPage, CloudMaintBeginRpcReq,
    CloudMaintCommitRpcReq, CloudMemoryReadRpcReq, CloudToolsPatch, CommitBatchRpc,
    CommitBatchRpcResp, IngestHeadsReq, JobBeginRpcResp, JobCommitRpcReq, ReconcileAlarmResp,
    available_input_context_window, build_cloud_magpie_quota_response, build_cloud_models_response,
    check_config_sync_upstream_result,
    cloud_active_tenant_key, delete_cloud_active_tenant_marker_guarded, do_cloud_conv_activate,
    do_cloud_conv_config, do_cloud_conv_create, do_cloud_conv_delete, do_cloud_conv_get,
    do_cloud_conv_list, do_cloud_conv_memory_create, do_cloud_conv_memory_read, do_cloud_conv_meta,
    do_cloud_conv_patch, do_cloud_conv_patch_rollback, do_cloud_conv_repair_begin,
    do_cloud_conv_repair_complete, do_cloud_conv_seal, do_cloud_conv_sync_purge_done,
    do_cloud_maint_begin, do_cloud_maint_commit, do_cloud_maint_defer_disabled,
    do_cloud_model_sources, do_cloud_stage1_capability, do_commit_batch, do_ingest_heads,
    do_job_begin, do_job_commit, do_reconcile_alarm_inspect, normalize_direct_provider_models_list,
    normalize_magpie_models_list, parse_cloud_memory_create_body, parse_conv_do_upstream_error,
    parse_conv_status_active_context_tokens, run_cloud_reconcile_cron_step,
    worker_execute_sweep_gc, worker_prepare_ingest_for_caller,
};
use pika_backend::vault::{
    PutCloudMcpRequest, PutCloudMcpServerInput, PutCloudProviderInput, PutCloudProvidersRequest,
    PutMagpieCloudSettingsRequest, PutMagpieSettingsRequest, delete_magpie_settings,
    get_magpie_cloud_settings_view, put_cloud_mcp, put_cloud_providers, put_magpie_cloud_settings,
    put_magpie_settings, resolve_magpie_cloud_credentials,
};
use pika_backend::ws_hub::{WsKind, on_ws_message};
use pika_core::catalog::{
    self, CLOUD_NODE_ID, CloudConversationStatus, CloudDataAccessMode, CloudLifecycleState,
    CloudListOrder, CloudNameSource, CloudPurgeResult, CloudSealManifest,
};
use pika_core::ingest::{Batch, CloudIngestCaller, IngestCaller, StreamBatch};
use pika_core::mem_cap::MemOpClass;
use pika_core::model_catalog::default_model_catalog;
use pika_core::traits::{Clock, IntentSink, Meta};
use pika_core::{CoreError, CoreResult, DEFAULT_UID};
use serde_json::{Value, json};

const TEST_VAULT_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn cloud_cfg() -> WorkerConfig {
    WorkerConfig {
        auth_mode: AuthMode::None,
        nodes_enabled: false,
        relay_enabled: true,
        vault_key: Some(TEST_VAULT_KEY.to_owned()),
        cloud_conv_enabled: true,
        cloud_conv_accept_new: true,
        cloud_conv_insecure: true,
        cloud_conv_secret: Some("primary-secret-alpha-0123456789".to_owned()),
        cloud_conv_secret_next: Some("next-secret-beta-9876543210".to_owned()),
        ..Default::default()
    }
}

struct TestIntentSink<'a>(&'a common::SqliteTestMeta);
impl IntentSink for TestIntentSink<'_> {
    async fn register_intents(&self, intents: &[catalog::ObjectIntentRow]) -> CoreResult<()> {
        self.0
            .tx(|tx| catalog::insert_object_intents(tx, intents))
            .map_err(CoreError::Internal)
    }
}

#[test]
fn hmac_utf8_lengths_rotation_skew_and_origin_validation() {
    let secrets = CloudConvSecrets {
        primary: Some("primary-secret-01".to_owned()),
        next: Some("next-secret-02".to_owned()),
        send_key: HmacKeyId::Primary,
    };
    let uid = "用户-alpha";
    let conv_id = "cc_testconv_1234";
    let now_ms = 1_760_000_000_000i64;

    // Verify UTF-8 byte length (not char count) in canonical signing string!
    let input = build_hmac_signing_input(
        HmacDirection::C2e,
        HmacKeyId::Primary,
        now_ms,
        uid,
        conv_id,
        "post",
        "/__internal/cloud-conv/ingest/batch/",
        "7",
    );
    assert!(input.contains(&format!("{}:{uid}", uid.len())));
    assert_eq!(uid.len(), 12); // 2 x 3-byte UTF-8 chars + 6 ASCII bytes
    assert!(input.contains("\nPOST\n/__internal/cloud-conv/ingest/batch\n1:7"));

    // Sign with primary & verify live dual-key acceptance
    let hdrs = sign_cloud_conv_headers(
        &secrets,
        HmacDirection::C2e,
        uid,
        conv_id,
        "POST",
        "/__internal/cloud-conv/ingest/batch",
        "7",
        now_ms,
    )
    .unwrap();
    let v = verify_cloud_conv_headers(
        &hdrs,
        "POST",
        &secrets,
        HmacDirection::C2e,
        uid,
        conv_id,
        "/__internal/cloud-conv/ingest/batch",
        true,
        now_ms + 299_000,
    )
    .unwrap();
    assert_eq!(v.key_id, HmacKeyId::Primary);
    assert_eq!(v.scope_extra, "7");

    // Direction separation (`e2c` fails `c2e` verification)
    let err = verify_cloud_conv_headers(
        &hdrs,
        "POST",
        &secrets,
        HmacDirection::E2c,
        uid,
        conv_id,
        "/__internal/cloud-conv/ingest/batch",
        true,
        now_ms,
    )
    .unwrap_err();
    assert_eq!(err.status, 401);

    // Timestamp skew > 300s -> 401
    let skew_err = verify_cloud_conv_headers(
        &hdrs,
        "POST",
        &secrets,
        HmacDirection::C2e,
        uid,
        conv_id,
        "/__internal/cloud-conv/ingest/batch",
        true,
        now_ms + 300_001,
    )
    .unwrap_err();
    assert_eq!(skew_err.status, 401);

    // Wrong protocol header -> 400 unsupported_protocol_version BEFORE 401
    let mut bad_proto = hdrs.clone();
    for (k, val) in &mut bad_proto {
        if k.eq_ignore_ascii_case(HEADER_PROTO_WIRE) {
            *val = "99".to_owned();
        }
    }
    let proto_err = verify_cloud_conv_headers(
        &bad_proto,
        "POST",
        &secrets,
        HmacDirection::C2e,
        uid,
        conv_id,
        "/__internal/cloud-conv/ingest/batch",
        true,
        now_ms,
    )
    .unwrap_err();
    assert_eq!(proto_err.status, 400);
    assert_eq!(proto_err.code, "unsupported_protocol_version");

    // Rotation: switch send_key to Next and verify fingerprints
    let next_secrets = CloudConvSecrets {
        send_key: HmacKeyId::Next,
        ..secrets.clone()
    };
    let next_hdrs = sign_cloud_conv_headers(
        &next_secrets,
        HmacDirection::C2e,
        "",
        "",
        "GET",
        "/__internal/cloud-conv/auth-status",
        "",
        now_ms,
    )
    .unwrap();
    let v_next = verify_cloud_conv_headers(
        &next_hdrs,
        "GET",
        &secrets,
        HmacDirection::C2e,
        "",
        "",
        "/__internal/cloud-conv/auth-status",
        false,
        now_ms,
    )
    .unwrap();
    assert_eq!(v_next.key_id, HmacKeyId::Next);
    let st = next_secrets.build_auth_status("0.4.1");
    assert_eq!(st.proto, CLOUD_CONV_PROTO_VERSION);
    assert_eq!(st.primary_fp, secret_fingerprint(secrets.primary.as_deref()));
    assert_eq!(st.primary_fp.as_deref().unwrap().len(), 12);

    // Origin validator strict SSRF checks
    assert!(validate_cloud_https_origin("https://magpie.example.com").is_ok());
    assert!(validate_cloud_https_origin("http://magpie.example.com").is_err());
    assert!(validate_cloud_https_origin("https://127.0.0.1").is_err());
    assert!(validate_cloud_https_origin("https://10.0.0.1").is_err());
    assert!(validate_cloud_https_origin("https://169.254.169.254").is_err());
    assert!(validate_cloud_https_origin("https://[::ffff:127.0.0.1]").is_err());
    assert!(validate_cloud_https_origin("https://svc.internal").is_err());
    assert!(validate_cloud_https_origin("https://user:pass@magpie.example.com").is_err());
    assert!(validate_cloud_https_origin("https://magpie.example.com/path").is_err());

    assert!(validate_cloud_uid("alice_1"));
    assert!(!validate_cloud_uid("bad%20uid"));
    assert!(validate_conversation_id("cc_AbCd1234"));
    assert!(!validate_conversation_id("bad_id"));
}

#[test]
fn vault_magpie_unified_cloud_resolution_ssrf_guard_and_legacy_compat() {
    let h = WorkerHarness::new(cloud_cfg());

    // 1. Local/loopback `vault:magpie` MUST remain blocked from Cloud egress (SSRF protection).
    let (_, local_view) = put_magpie_settings(
        &h.meta,
        &h.clock,
        &h.ws,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieSettingsRequest {
            base_url: Some("http://127.0.0.1:3425".to_owned()),
            api_key: Some("local-key-123456".to_owned()),
            clear_api_key: false,
            node_overrides: None,
        },
    )
    .unwrap();
    assert_eq!(local_view["configured"], true);
    assert_eq!(local_view["cloudReady"], false);
    assert!(local_view["cloudIssue"].as_str().is_some());
    let err = resolve_magpie_cloud_credentials(&h.meta, &h.worker_cfg, DEFAULT_UID).unwrap_err();
    assert_eq!(err.status, 400);
    assert_eq!(err.code, "magpie_cloud_unconfigured");

    // 2. Public HTTPS `vault:magpie` WITHOUT an API key MUST NOT satisfy Cloud egress.
    let (_, keyless_view) = put_magpie_settings(
        &h.meta,
        &h.clock,
        &h.ws,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieSettingsRequest {
            base_url: Some("https://unified.example.com".to_owned()),
            api_key: None,
            clear_api_key: true,
            node_overrides: None,
        },
    )
    .unwrap();
    assert_eq!(keyless_view["cloudReady"], false);
    let err = resolve_magpie_cloud_credentials(&h.meta, &h.worker_cfg, DEFAULT_UID).unwrap_err();
    assert_eq!(err.status, 400);
    assert_eq!(err.code, "magpie_cloud_unconfigured");

    // 3. Public HTTPS `vault:magpie` WITH an API key automatically satisfies Cloud Conversations!
    let (_, unified_view) = put_magpie_settings(
        &h.meta,
        &h.clock,
        &h.ws,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieSettingsRequest {
            base_url: Some("https://unified.example.com/v1".to_owned()),
            api_key: Some("unified-key-123456".to_owned()),
            clear_api_key: false,
            node_overrides: None,
        },
    )
    .unwrap();
    assert_eq!(unified_view["configured"], true);
    assert_eq!(unified_view["cloudReady"], true);
    assert!(unified_view["cloudIssue"].is_null());
    let unified_creds =
        resolve_magpie_cloud_credentials(&h.meta, &h.worker_cfg, DEFAULT_UID).unwrap();
    assert_eq!(unified_creds.base_url, "https://unified.example.com");
    assert_eq!(unified_creds.api_key, "unified-key-123456");

    // N-1 GET /api/v1/settings/magpie-cloud reflects the unified config when legacy key is empty.
    let compat_view = get_magpie_cloud_settings_view(&h.meta, &h.worker_cfg).unwrap();
    assert_eq!(compat_view["configured"], true);
    assert_eq!(compat_view["baseUrl"], "https://unified.example.com");

    // 4. Legacy `put_magpie_cloud_settings` keeps origin-change key enforcement for N-1 clients.
    let err = put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://cloud-a.example.com".to_owned()),
            api_key: Some("   ".to_owned()),
        },
    )
    .unwrap_err();
    assert_eq!(err.status, 400);
    assert_eq!(err.code, "api_key_required_on_origin_change");

    // Valid legacy creation succeeds and takes precedence until unified Magpie is saved/cleared.
    let (_, view) = put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://cloud-a.example.com".to_owned()),
            api_key: Some("sk-cloud-secret-1111".to_owned()),
        },
    )
    .unwrap();
    assert_eq!(view["configured"], true);
    assert_eq!(view["baseUrl"], "https://cloud-a.example.com");

    // Same origin with omitted key preserves existing key
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://cloud-a.example.com".to_owned()),
            api_key: None,
        },
    )
    .unwrap();
    let creds = resolve_magpie_cloud_credentials(&h.meta, &h.worker_cfg, DEFAULT_UID).unwrap();
    assert_eq!(creds.base_url, "https://cloud-a.example.com");
    assert_eq!(creds.api_key, "sk-cloud-secret-1111");

    // Changing origin without a new non-empty apiKey -> 400 api_key_required_on_origin_change!
    let err = put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://cloud-b.example.com".to_owned()),
            api_key: None,
        },
    )
    .unwrap_err();
    assert_eq!(err.status, 400);
    assert_eq!(err.code, "api_key_required_on_origin_change");

    // 5. Updating or clearing unified `vault:magpie` clears stale legacy `vault:magpie_cloud`.
    put_magpie_settings(
        &h.meta,
        &h.clock,
        &h.ws,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieSettingsRequest {
            base_url: Some("https://final-unified.example.com".to_owned()),
            api_key: Some("sk-final-unified-2222".to_owned()),
            clear_api_key: false,
            node_overrides: None,
        },
    )
    .unwrap();
    let after_save =
        resolve_magpie_cloud_credentials(&h.meta, &h.worker_cfg, DEFAULT_UID).unwrap();
    assert_eq!(after_save.base_url, "https://final-unified.example.com");
    assert_eq!(after_save.api_key, "sk-final-unified-2222");

    delete_magpie_settings(&h.meta, &h.clock, &h.ws, &h.worker_cfg).unwrap();
    let err = resolve_magpie_cloud_credentials(&h.meta, &h.worker_cfg, DEFAULT_UID).unwrap_err();
    assert_eq!(err.status, 400);
    assert_eq!(err.code, "magpie_cloud_unconfigured");

    // Stage 4 direct providers & remote MCP
    put_cloud_providers(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutCloudProvidersRequest {
            providers: vec![PutCloudProviderInput {
                id: "openai-direct".to_owned(),
                name: Some("OpenAI Direct".to_owned()),
                api: Some("openai-completions".to_owned()),
                base_url: "https://api.openai.com/v1".to_owned(),
                api_key: Some("sk-openai-test-9999".to_owned()),
                headers: BTreeMap::new(),
                enabled: true,
                context_window: None,
                max_tokens: None,
            }],
        },
    )
    .unwrap();
    put_cloud_mcp(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutCloudMcpRequest {
            servers: vec![PutCloudMcpServerInput {
                id: "docs-mcp".to_owned(),
                name: Some("Docs".to_owned()),
                url: "https://mcp.example.com/v1".to_owned(),
                api_key: Some("tok-mcp-secret".to_owned()),
                clear_api_key: false,
                headers: BTreeMap::new(),
                allowed_tools: Some(vec!["search_docs".to_owned()]),
                enabled: true,
            }],
        },
    )
    .unwrap();
}

#[tokio::test]
async fn auth_mode_none_gate_cloud_browser_ws_csp_and_health() {
    // 1. AuthMode::None with cloud_conv_insecure=false -> 403 cloud_conv_auth_required across HTTP & WS
    let mut cfg = cloud_cfg();
    cfg.cloud_conv_insecure = false;
    let mut h = WorkerHarness::new(cfg);

    let r = h
        .call("/api/v1/settings/magpie-cloud", "GET", vec![], vec![])
        .await;
    assert_eq!(r.status, 403);
    assert_eq!(
        serde_json::from_slice::<Value>(&r.body).unwrap()["error"],
        "cloud_conv_auth_required"
    );

    let ws_denied = h
        .call(
            "/api/v1/node/connect",
            "GET",
            vec![
                ("upgrade", "websocket"),
                ("origin", "https://localhost"),
                ("host", "localhost"),
            ],
            vec![],
        )
        .await;
    assert_eq!(ws_denied.status, 403);
    assert_eq!(
        serde_json::from_slice::<Value>(&ws_denied.body).unwrap()["error"],
        "cloud_conv_auth_required"
    );

    // 2. nodes_enabled=true, AuthMode::None, nodes_insecure=false, cloud_conv_insecure=true:
    //    admits STRICTLY `WsKind::CloudBrowser` (NEVER physical nodes!).
    let mut mixed_cfg = cloud_cfg();
    mixed_cfg.nodes_enabled = true;
    mixed_cfg.nodes_insecure = false;
    mixed_cfg.cloud_conv_insecure = true;
    let mut hm = WorkerHarness::new(mixed_cfg);

    let ws_resp = hm
        .call(
            "/api/v1/node/connect",
            "GET",
            vec![
                ("upgrade", "websocket"),
                ("origin", "https://localhost"),
                ("host", "localhost"),
            ],
            vec![],
        )
        .await;
    let plan = ws_resp.ws_accept.expect("should accept CloudBrowser WS");
    assert_eq!(plan.attachment.kind, WsKind::CloudBrowser);
    assert!(plan.tags.iter().any(|t| t == "kind:cloud_browser"));
    assert_eq!(plan.initial_frames.len(), 2);
    let nodes_frame: Value = serde_json::from_str(&plan.initial_frames[1]).unwrap();
    assert_eq!(nodes_frame["type"], "nodes");
    assert_eq!(nodes_frame["items"].as_array().unwrap().len(), 0);

    // Socket is already registered by `WorkerHarness::call`; drain initial frames and verify
    // `open` -> refused `unknown_node` and `frame` -> close `nodes_disabled`.
    let cid = plan.attachment.conn_id.clone();
    let _ = hm.ws.take_inbox_json(&cid);
    on_ws_message(
        &hm.meta,
        &hm.ws,
        &hm.clock,
        &hm.id_gen,
        &cid,
        r#"{"type":"open","ref":"r1","nodeId":"n1","service":"pty"}"#,
    )
    .unwrap();
    on_ws_message(
        &hm.meta,
        &hm.ws,
        &hm.clock,
        &hm.id_gen,
        &cid,
        r#"{"type":"frame","channel":"ch-7","body":{"data":"abc"}}"#,
    )
    .unwrap();
    let sent = hm.ws.take_inbox_json(&cid);
    assert!(
        sent.iter()
            .any(|v| v["type"] == "refused" && v["ref"] == "r1" && v["code"] == "unknown_node")
    );
    assert!(
        sent.iter()
            .any(|v| v["type"] == "close" && v["channel"] == "ch-7" && v["code"] == "nodes_disabled")
    );

    // 3. CSP emitted by serve_ui when nodes_enabled=false && cloud_conv_enabled=true
    let mut cloud_only = WorkerHarness::new(cloud_cfg());
    let ui_resp = cloud_only.call("/", "GET", vec![], vec![]).await;
    assert_eq!(ui_resp.status, 200);
    assert!(
        ui_resp
            .headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("content-security-policy"))
    );

    // 4. `/api/health` emits `"cloud_conversations"` and `cloudCapabilities`
    let health = cloud_only.call("/api/health", "GET", vec![], vec![]).await;
    assert_eq!(health.status, 200);
    let hv: Value = serde_json::from_slice(&health.body).unwrap();
    let feats = hv["features"].as_array().unwrap();
    assert!(feats.iter().any(|f| f == "cloud_conversations"));
    let caps = hv["cloudCapabilities"].as_array().unwrap();
    assert!(caps.iter().any(|c| c == "messages"));
    assert!(caps.iter().any(|c| c == "drain"));

    // Drain-only health emits `["drain"]`
    let mut drain_cfg = WorkerConfig {
        cloud_conv_drain_mode: true,
        nodes_enabled: false,
        ..Default::default()
    };
    drain_cfg.auth_mode = AuthMode::None;
    let mut hd = WorkerHarness::new(drain_cfg);
    let dh = hd.call("/api/health", "GET", vec![], vec![]).await;
    let dhv: Value = serde_json::from_slice(&dh.body).unwrap();
    assert_eq!(dhv["cloudCapabilities"], json!(["drain"]));

    // Default single-user UID containing '%' rejected with 400 unsupported_cloud_uid
    let mut pct_cfg = cloud_cfg();
    pct_cfg.single_user = "bad%uid".to_owned();
    let mut hp = WorkerHarness::new(pct_cfg);
    let pr = hp
        .call("/api/v1/settings/magpie-cloud", "GET", vec![], vec![])
        .await;
    assert_eq!(pr.status, 400);
    assert_eq!(
        serde_json::from_slice::<Value>(&pr.body).unwrap()["error"],
        "unsupported_cloud_uid"
    );
}

#[test]
fn route_table_stage3_empty_action_body_and_query_validation() {
    let cfg = cloud_cfg();

    // Empty body with no Content-Type passes on seal / archive-repair
    assert!(parse_empty_or_empty_json_object_body(b"", None).is_ok());
    assert!(parse_empty_or_empty_json_object_body(b"{}", Some("application/json")).is_ok());
    assert_eq!(
        parse_empty_or_empty_json_object_body(b"   ", Some("application/json"))
            .unwrap_err()
            .status,
        400
    );
    assert_eq!(
        parse_empty_or_empty_json_object_body(&[b' '; 65], Some("application/json"))
            .unwrap_err()
            .status,
        413
    );
    assert_eq!(
        parse_empty_or_empty_json_object_body(b"{}", Some("text/plain"))
            .unwrap_err()
            .status,
        415
    );

    // Stage-3 route validation: beforeEntry + afterEntry rejected, afterRev rejected
    let RouteMatch::Matched(m_msg) = match_route("/api/v1/cloud/conversations/cc_abc123/messages")
    else {
        panic!("expected OwnerCloudConversationMessages");
    };
    assert_eq!(m_msg.id, RouteId::OwnerCloudConversationMessages);
    let err = m_msg
        .id
        .validate_stage3("GET", &m_msg, "beforeEntry=10&afterEntry=5", None, &cfg)
        .unwrap_err();
    assert_eq!(err.status, 400);

    let RouteMatch::Matched(m_ev) = match_route("/api/v1/cloud/conversations/cc_abc123/events")
    else {
        panic!("expected OwnerCloudConversationEvents");
    };
    let err = m_ev
        .id
        .validate_stage3("GET", &m_ev, "afterRev=3", None, &cfg)
        .unwrap_err();
    assert_eq!(err.status, 400);

    // Seal route allows missing Content-Type in Stage 3 (body checked in Stage 4)
    let RouteMatch::Matched(m_seal) = match_route("/api/v1/cloud/conversations/cc_abc123/seal")
    else {
        panic!("expected OwnerCloudConversationSeal");
    };
    assert!(
        m_seal
            .id
            .validate_stage3("POST", &m_seal, "", None, &cfg)
            .is_ok()
    );
    assert_eq!(
        m_seal
            .id
            .validate_stage3("POST", &m_seal, "", Some("text/plain"), &cfg)
            .unwrap_err()
            .status,
        415
    );
}

#[tokio::test]
async fn cloud_lifecycle_ingest_ownership_session_protection_memory_and_maintenance() {
    let mut h = WorkerHarness::new(cloud_cfg());
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie.example.com".to_owned()),
            api_key: Some("sk-magpie-live-123456".to_owned()),
        },
    )
    .unwrap();
    let cat = default_model_catalog();

    // 1. Create (`initializing`) with Idempotency-Key + conflict check
    let create_req = CloudConvCreateRpcReq {
        uid: DEFAULT_UID.to_owned(),
        idempotency_key: Some("idem-1".to_owned()),
        name: Some("My Cloud Chat".to_owned()),
        provider: Some("magpie".to_owned()),
        model: Some("claude-sonnet-4-5".to_owned()),
        thinking: Some("medium".to_owned()),
        service_tier: Some("standard".to_owned()),
        language: Some("English".to_owned()),
        tools: Some(CloudToolsPatch {
            memory: Some(true),
            web: Some(false),
            mcp: Some(false),
            browser: None,
        }),
        ..Default::default()
    };
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: init_conv,
        init_nonce,
        ..
    } = do_cloud_conv_create(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, Some(&cat), &create_req)
        .into_result()
        .unwrap()
    else {
        panic!("expected NeedsInit");
    };
    assert_eq!(init_conv.lifecycle_state, CloudLifecycleState::Initializing);
    let conv_id = init_conv.id.clone();
    let session_id = init_conv.session_id.clone();

    // Different params with same Idempotency-Key -> 409 idempotency_conflict
    let mut conflict_req = create_req.clone();
    conflict_req.name = Some("Different".to_owned());
    let conflict_err =
        do_cloud_conv_create(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, Some(&cat), &conflict_req)
            .into_result()
            .unwrap_err();
    assert_eq!(conflict_err.status, 409);
    assert_eq!(conflict_err.code, "idempotency_conflict");

    // 2. Activate CAS (`initializing -> active`)
    let act = do_cloud_conv_activate(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvActivateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: conv_id.clone(),
            init_nonce: init_nonce.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert!(matches!(act, CloudConvActivateRpcResp::Activated { .. }));

    // 3. Symmetric ingest ownership: physical node rejected (Conflict); cloud caller succeeds!
    // Also build a > 8,192-JSON-token system message containing `sections.memory` + echoed secret
    // so Owner `?omit_memory=1` exercises the `omit_memory_preview_bounded` streaming fallback!
    let huge_tokens = (0..4_500)
        .map(|i| format!(r#""k{i}":1"#))
        .collect::<Vec<_>>()
        .join(",");
    let line1 = json!({
        "type": "session",
        "id": session_id,
        "timestamp": "2026-01-01T00:00:00.000Z",
        "cwd": "/cloud",
        "version": 3
    })
    .to_string();
    let line2 = format!(
        r#"{{"type":"message","id":"m1","parentId":null,"timestamp":"2026-01-01T00:00:01.000Z","extra":{{{huge_tokens}}},"message":{{"role":"system","sections":{{"memory":"TOP_SECRET_USER_NOTE"}},"content":"prefix TOP_SECRET_USER_NOTE suffix","timestamp":1767225601000}}}}"#
    );
    let stream_key = format!("session:{session_id}");
    let make_batch = || Batch {
        client: None,
        streams: vec![StreamBatch {
            key: stream_key.clone(),
            kind: "session".to_owned(),
            offset: 0,
            lines: vec![line1.clone(), line2.clone()],
            staged_lines: vec![],
            path: None,
            meta: None,
            goal_md: None,
            plan_md: None,
        }],
    };
    let plan = do_ingest_heads(&h.meta, &IngestHeadsReq::from_batch(&make_batch())).unwrap();
    let intent_sink = TestIntentSink(&h.meta);

    // Physical node targeting a Cloud-owned stream MUST return `Conflict` (409)!
    let node_outcome = worker_prepare_ingest_for_caller(
        &h.engine_cfg,
        DEFAULT_UID,
        &IngestCaller::PhysicalNode,
        &plan,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        make_batch(),
        &intent_sink,
        None,
    )
    .await
    .unwrap();
    assert!(matches!(
        node_outcome,
        pika_core::ingest::PrepareOutcome::Conflict { ref key, .. } if key == &stream_key
    ));

    // Cloud caller targeting a non-owned stream MUST fail closed with `Forbidden` (403)!
    let cloud_caller = CloudIngestCaller {
        conversation_id: conv_id.clone(),
        session_id: session_id.clone(),
        archive_epoch: 1,
    };
    let mut foreign_batch = make_batch();
    foreign_batch.streams[0].key = "session:foreign-node-session".to_owned();
    let foreign_plan =
        do_ingest_heads(&h.meta, &IngestHeadsReq::from_batch(&foreign_batch)).unwrap();
    let cloud_err = worker_prepare_ingest_for_caller(
        &h.engine_cfg,
        DEFAULT_UID,
        &IngestCaller::CloudConv(cloud_caller.clone()),
        &foreign_plan,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        foreign_batch,
        &intent_sink,
        None,
    )
    .await
    .unwrap_err();
    assert!(matches!(cloud_err, CoreError::Forbidden(_)));

    // Cloud caller prepare + commit on its own session succeeds
    let prepared = match worker_prepare_ingest_for_caller(
        &h.engine_cfg,
        DEFAULT_UID,
        &IngestCaller::CloudConv(cloud_caller.clone()),
        &plan,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        make_batch(),
        &intent_sink,
        None,
    )
    .await
    .unwrap()
    {
        pika_core::ingest::PrepareOutcome::Prepared(p) => p,
        other => panic!("expected Prepared, got {other:?}"),
    };
    let rpc = CommitBatchRpc::from_cloud_prepared(
        DEFAULT_UID.to_owned(),
        cloud_caller,
        None,
        prepared,
    );
    let rpc_bytes = serde_json::to_vec(&rpc).unwrap();
    let (commit_resp, _) = do_commit_batch(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.prices,
        &h.sems,
        &rpc_bytes,
    )
    .await
    .unwrap();
    assert!(matches!(commit_resp, CommitBatchRpcResp::Committed { .. }));

    // 4. Verify `"Cloud"` device label, `cloudConversationId`, `409 cloud_session_active`,
    //    AND Owner `omit_memory=1` >8,192-token preview redaction!
    let list_resp = h.call("/api/v1/sessions", "GET", vec![], vec![]).await;
    assert_eq!(list_resp.status, 200);
    let list_json: Value = serde_json::from_slice(&list_resp.body).unwrap();
    let sess_item = &list_json["items"][0];
    assert_eq!(sess_item["device"], CLOUD_NODE_ID);
    assert_eq!(sess_item["deviceName"], "Cloud");
    assert_eq!(sess_item["cloudConversationId"], conv_id);

    // Owner preview with `omit_memory=1` on >8,192-token message MUST NOT leak memory secret!
    let entries_resp = h
        .call(
            &format!("/api/v1/sessions/{session_id}/entries?omit_memory=1"),
            "GET",
            vec![],
            vec![],
        )
        .await;
    assert_eq!(entries_resp.status, 200);
    let entries_text = String::from_utf8_lossy(&entries_resp.body);
    assert!(
        !entries_text.contains("TOP_SECRET_USER_NOTE"),
        "omit_memory=1 leaked memory block in >8192-token Owner preview!"
    );
    // Unredacted Owner raw entry MUST remain completely unaffected!
    let raw_resp = h
        .call(
            &format!("/api/v1/sessions/{session_id}/entries/1/raw"),
            "GET",
            vec![],
            vec![],
        )
        .await;
    assert_eq!(raw_resp.status, 200);
    assert!(
        String::from_utf8_lossy(&raw_resp.body).contains("TOP_SECRET_USER_NOTE"),
        "unredacted Owner /raw must remain untouched"
    );

    // Regular DELETE /api/v1/sessions/:sid MUST return 409 cloud_session_active!
    let del_sess = h
        .call(
            &format!("/api/v1/sessions/{session_id}"),
            "DELETE",
            vec![("origin", "https://localhost"), ("host", "localhost")],
            vec![],
        )
        .await;
    assert_eq!(del_sess.status, 409);
    let del_body: Value = serde_json::from_slice(&del_sess.body).unwrap();
    assert_eq!(del_body["error"], "cloud_session_active");
    assert_eq!(del_body["details"]["conversationId"], conv_id);

    // 5. Cloud Memory: create-only, scope-locked, atomic private_memory latch, permanent dedup, taint isolation
    let bad_mem = parse_cloud_memory_create_body(
        br#"{"conversationId":"cc_abc123","taskId":"t1","id":"existing","title":"T","body":"B"}"#,
        Some("t1"),
    )
    .unwrap_err();
    assert_eq!(bad_mem.status, 403);
    assert_eq!(bad_mem.code, "cloud_memory_create_only");

    let mem_create_req = parse_cloud_memory_create_body(
        serde_json::to_vec(&json!({
            "conversationId": conv_id,
            "taskId": "task-42",
            "title": "User prefers concise Rust",
            "body": "Always write idiomatic Rust without unwrap() in production paths."
        }))
        .unwrap()
        .as_slice(),
        Some("task-42"),
    )
    .unwrap();
    let saved1 =
        do_cloud_conv_memory_create(&h.meta, &h.clock, &h.id_gen, &mem_create_req)
            .into_result()
            .unwrap();
    assert!(saved1.created);
    let saved2 =
        do_cloud_conv_memory_create(&h.meta, &h.clock, &h.id_gen, &mem_create_req)
            .into_result()
            .unwrap();
    assert!(!saved2.created);
    assert_eq!(saved1.note_id, saved2.note_id);

    // Verify conversation is now irreversibly latched to `private_memory` -> PATCH enabling web/mcp fails 409 memory_already_exposed!
    let patch_web_err = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: conv_id.clone(),
            tools: Some(CloudToolsPatch {
                web: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(patch_web_err.status, 409);
    assert_eq!(patch_web_err.code, "memory_already_exposed");

    // Memory read returns bounded user-scope notes
    let mem_read = do_cloud_conv_memory_read(
        &h.meta,
        &h.clock,
        &CloudMemoryReadRpcReq {
            conversation_id: conv_id.clone(),
            query: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(mem_read["scope"], "user");
    assert_eq!(mem_read["notes"].as_array().unwrap().len(), 1);

    // 6. Config hydration, Meta callback (preserves owner title), List, Repair, Seal, Delete
    let cfg_val = do_cloud_conv_config(
        &h.meta,
        &h.worker_cfg,
        Some(&cat),
        &CloudConvConfigRpcReq {
            uid: DEFAULT_UID.to_owned(),
            conversation_id: conv_id.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(cfg_val["conversationId"], conv_id);
    assert_eq!(cfg_val["magpieCloud"]["apiKey"], "sk-magpie-live-123456");

    let meta_ok = do_cloud_conv_meta(
        &h.meta,
        &h.ws,
        &h.clock,
        &CloudConvMetaRpcReq {
            id: conv_id.clone(),
            archive_epoch: 1,
            meta_seq: 1,
            status: Some(CloudConversationStatus::Running),
            last_error: None,
            archive_state: None,
            auto_name: Some("Auto Overwrite Attempt".to_owned()),
            last_turn_at: Some(h.clock.now_ms()),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(meta_ok["ignored"], false);
    let fetched = do_cloud_conv_get(
        &h.meta,
        &CloudConvAccessRpcReq {
            id: conv_id.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(fetched.conversation.name.as_deref(), Some("My Cloud Chat"));

    // List `order=id`
    let list_page = do_cloud_conv_list(
        &h.meta,
        &CloudConvListRpcReq {
            order: CloudListOrder::Id,
            limit: 10,
            archived: None,
            include_sealed: true,
            cursor: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(list_page.items.len(), 1);

    // Archive repair begin + complete
    let rep_begin = do_cloud_conv_repair_begin(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &h.id_gen,
        &CloudConvRepairBeginRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: conv_id.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(rep_begin.archive_epoch, 2);
    let rep_done = do_cloud_conv_repair_complete(
        &h.meta,
        &h.clock,
        &CloudConvRepairCompleteRpcReq {
            id: conv_id.clone(),
            archive_epoch: 2,
        },
    )
    .into_result()
    .unwrap();
    assert!(rep_done.completed);

    // Seal (`active -> sealed`)
    let sha = "a".repeat(64);
    let sealed = do_cloud_conv_seal(
        &h.meta,
        &h.clock,
        &CloudConvSealRpcReq {
            id: conv_id.clone(),
            manifest: CloudSealManifest {
                sealed_entry_id: 5,
                sealed_entry_count: 5,
                sealed_inbox_count: 0,
                sealed_sha256: sha.clone(),
            },
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(sealed.sealed_entry_id, 5);

    // Sealed delete WITHOUT expectedSealed params MUST fail 409 sealed_condition_mismatch!
    let bad_del = do_cloud_conv_delete(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvDeleteRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: conv_id.clone(),
            drain_mode: false,
            expected_sealed_entry_id: None,
            expected_sealed_sha256: None,
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(bad_del.status, 409);
    assert_eq!(bad_del.code, "sealed_condition_mismatch");

    // Matching sealed delete transitions to `deleting` + queues `pending_cloud_purges`
    let del_ok = do_cloud_conv_delete(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvDeleteRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: conv_id.clone(),
            drain_mode: true,
            expected_sealed_entry_id: Some(5),
            expected_sealed_sha256: Some(sha),
        },
    )
    .into_result()
    .unwrap();
    assert!(!del_ok.already_deleted);

    // Split `plan_alarm_jobs` schedules `CloudMaintenance` separately in `cloud_jobs`!
    let alarm_plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), DEFAULT_UID).unwrap();
    assert_eq!(alarm_plan.cloud_jobs.len(), 1);

    // `do_cloud_maint_defer_disabled` pushes pending purge forward by +300s (zero 5s spin!)
    let deferred = do_cloud_maint_defer_disabled(&h.meta, &h.engine_cfg, &h.clock, DEFAULT_UID)
        .into_result()
        .unwrap();
    assert_eq!(deferred.deferred_purges, 1);
    assert_eq!(deferred.next_alarm_ms, h.clock.now_ms() + 300_000);

    // Advance clock past deferral, run CloudMaintenance begin -> commit -> tenant_cloud_empty
    h.clock.advance(301_000);
    let maint_begin = do_cloud_maint_begin(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &h.id_gen,
        &CloudMaintBeginRpcReq {
            uid: DEFAULT_UID.to_owned(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(maint_begin.purges.len(), 1);
    let claim_token = maint_begin.purges[0].claim_token.clone();

    // Sync purge done MUST NOT delete a claimed purge (`claim_token IS NULL` guard)!
    let sync_noop = do_cloud_conv_sync_purge_done(
        &h.meta,
        &CloudConvSyncPurgeDoneRpcReq {
            id: conv_id.clone(),
            init_nonce: init_nonce.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert!(!sync_noop.purged);

    let maint_commit = do_cloud_maint_commit(
        &h.meta,
        &h.clock,
        &CloudMaintCommitRpcReq {
            repairs: vec![],
            purges: vec![CloudPurgeResult::Completed {
                conversation_id: conv_id.clone(),
                claim_token,
            }],
            seal_reconciles: vec![],
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(maint_commit.purges_completed, 1);
    // Astra P2-04: Unexpired `cloud_idempotency_keys` ("idem-1") keeps tenant discoverable to
    // 15-min Cron & arms followup alarm until `SweepGc` clears all remaining cloud GC rows!
    assert!(!maint_commit.tenant_cloud_empty);
    assert!(maint_commit.followup_alarm_ms.is_some());

    let rec_pending_gc = do_reconcile_alarm_inspect(&h.meta, &h.clock)
        .into_result()
        .unwrap();
    assert!(!rec_pending_gc.tenant_cloud_empty);
    assert!(rec_pending_gc.alarm_armed);

    // Advance past 24h idempotency & retired-object grace TTL, run `SweepGc` to drain BOTH
    // expired idempotency keys AND withdrawn archive retired objects, then verify Cron sees empty!
    h.clock.advance(catalog::CLOUD_IDEMPOTENCY_TTL_MS + 1_000);
    let sweep_msg = pika_backend::jobs::JobMessage::SweepGc {
        uid: DEFAULT_UID.to_owned(),
        req_id: None,
    };
    let JobBeginRpcResp::SweepGc {
        expired_intents,
        due,
        has_more_sweeps,
        ..
    } = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &sweep_msg,
    )
    .unwrap()
    else {
        panic!("expected SweepGc");
    };
    assert!(
        !due.is_empty(),
        "withdrawn cloud archive retired objects must be swept before tenant_cloud_empty"
    );
    let sweep_permit = h.sems.try_acquire(MemOpClass::QueueSweepGc).unwrap();
    let sweep_out = worker_execute_sweep_gc(&h.objs, &h.clock, &sweep_permit, expired_intents, due)
        .await
        .unwrap();
    let _ = do_job_commit(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        JobCommitRpcReq::SweepGc {
            uid: DEFAULT_UID.to_owned(),
            succeeded_retired_ids: sweep_out.succeeded_ids,
            failed_retired_ids: sweep_out.failed_ids,
            has_more_sweeps: has_more_sweeps || sweep_out.has_more,
        },
    )
    .unwrap();

    let rec = do_reconcile_alarm_inspect(&h.meta, &h.clock)
        .into_result()
        .unwrap();
    assert!(rec.tenant_cloud_empty);
    assert!(!rec.alarm_armed);

    // 7. SweepGc fairness: `failed_retired_ids` gets +300s backoff and followup alarm!
    h.meta
        .tx(|tx| {
            catalog::insert_retired_object(tx, "u/default/fail.bin", None, false, h.clock.now_ms() - 10)
        })
        .unwrap();
    let gc_msg = pika_backend::jobs::JobMessage::SweepGc {
        uid: DEFAULT_UID.to_owned(),
        req_id: None,
    };
    let JobBeginRpcResp::SweepGc {
        expired_intents,
        due,
        has_more_sweeps,
        ..
    } = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &gc_msg,
    )
    .unwrap()
    else {
        panic!("expected SweepGc");
    };
    let failed_id = due[0].id;
    let permit = h.sems.try_acquire(MemOpClass::QueueSweepGc).unwrap();
    let _out = worker_execute_sweep_gc(&h.objs, &h.clock, &permit, expired_intents, due)
        .await
        .unwrap();
    let commit = do_job_commit(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        JobCommitRpcReq::SweepGc {
            uid: DEFAULT_UID.to_owned(),
            succeeded_retired_ids: vec![],
            failed_retired_ids: vec![failed_id],
            has_more_sweeps,
        },
    )
    .unwrap();
    assert!(commit.committed);
    assert_eq!(commit.followup_alarm_ms, Some(h.clock.now_ms() + 300_000));

    // 8. Double-option null clearing on PATCH & meta callbacks, plus initial web tool tainting
    let meta_clear: CloudConvMetaRpcReq = serde_json::from_value(json!({
        "archiveEpoch": 1,
        "metaSeq": 2,
        "lastError": null
    }))
    .unwrap();
    assert_eq!(meta_clear.last_error, Some(None));
    let meta_omit: CloudConvMetaRpcReq = serde_json::from_value(json!({
        "archiveEpoch": 1,
        "metaSeq": 2
    }))
    .unwrap();
    assert_eq!(meta_omit.last_error, None);

    let patch_clear: CloudConvPatchRpcReq = serde_json::from_value(json!({
        "language": null
    }))
    .unwrap();
    assert_eq!(patch_clear.language, Some(None));
    let patch_omit: CloudConvPatchRpcReq = serde_json::from_value(json!({})).unwrap();
    assert_eq!(patch_omit.language, None);

    let web_create = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        None,
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            tools: Some(CloudToolsPatch {
                web: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let CloudConvCreateRpcResp::NeedsInit { conversation: web_conv, .. } = web_create else {
        panic!("expected NeedsInit for web-enabled conversation");
    };
    assert_eq!(
        web_conv.data_access_mode,
        pika_core::catalog::CloudDataAccessMode::ExternalTools
    );
    assert!(!web_conv.tools.memory);
    assert!(web_conv.tools.web);
}

// ============================================================================
// 6. P0 #5 (`GET /models` provider="magpie" + Direct Providers),
//    P1 #1 (`includeArchived`), & P1 #4 (Seal DO error preservation)
// ============================================================================

#[test]
fn cloud_models_provider_routing_include_archived_and_seal_error_preservation() {
    let h = WorkerHarness::new(cloud_cfg());

    // 1. Neither Magpie Cloud nor Direct Providers configured -> 400 magpie_cloud_unconfigured
    let empty_err = do_cloud_model_sources(&h.meta, &h.worker_cfg, DEFAULT_UID)
        .into_result()
        .unwrap_err();
    assert_eq!(empty_err.status, 400);
    assert_eq!(empty_err.code, "magpie_cloud_unconfigured");

    // 2. Direct Provider ONLY (no Magpie Cloud) -> succeeds with magpie_cloud=None + direct_providers!
    put_cloud_providers(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutCloudProvidersRequest {
            providers: vec![
                PutCloudProviderInput {
                    id: "anthropic-direct".to_owned(),
                    name: Some("Anthropic Direct".to_owned()),
                    api: Some("anthropic-messages".to_owned()),
                    base_url: "https://api.anthropic.com/v1".to_owned(),
                    api_key: Some("sk-ant-direct-12345".to_owned()),
                    enabled: true,
                    headers: BTreeMap::new(),
                    context_window: None,
                    max_tokens: None,
                },
                PutCloudProviderInput {
                    id: "disabled-openai".to_owned(),
                    name: Some("Disabled".to_owned()),
                    api: Some("openai-completions".to_owned()),
                    base_url: "https://api.openai.com/v1".to_owned(),
                    api_key: Some("sk-disabled-12345".to_owned()),
                    enabled: false,
                    headers: BTreeMap::new(),
                    context_window: None,
                    max_tokens: None,
                },
            ],
        },
    )
    .unwrap();
    let direct_only = do_cloud_model_sources(&h.meta, &h.worker_cfg, DEFAULT_UID)
        .into_result()
        .unwrap();
    assert!(direct_only.magpie_cloud.is_none());
    assert_eq!(direct_only.direct_providers.len(), 1);
    assert_eq!(direct_only.direct_providers[0].id, "anthropic-direct");
    assert_eq!(direct_only.direct_providers[0].api, "anthropic-messages");

    // 3. Magpie Cloud + Direct Provider: Magpie `/v1/models` items MUST keep canonical `provider="magpie"`
    //    (preserving upstream `owned_by`/`provider` as optional `ownedBy`, NEVER overwriting `provider`!)
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie-cloud.example.com".to_owned()),
            api_key: Some("sk-magpie-cloud-xyz".to_owned()),
        },
    )
    .unwrap();
    let both = do_cloud_model_sources(&h.meta, &h.worker_cfg, DEFAULT_UID)
        .into_result()
        .unwrap();
    assert!(both.magpie_cloud.is_some());
    assert_eq!(both.direct_providers.len(), 1);

    let magpie_raw = json!({
        "object": "list",
        "data": [
            { "id": "claude-sonnet-4-5", "owned_by": "anthropic", "context_window": 200000 },
            { "id": "gpt-5", "provider": "openai", "name": "GPT-5", "contextWindow": 128000 }
        ]
    });
    let magpie_models = normalize_magpie_models_list(&magpie_raw);
    assert_eq!(magpie_models.len(), 2);
    assert_eq!(magpie_models[0]["provider"], "magpie");
    assert_eq!(magpie_models[0]["ownedBy"], "anthropic");
    assert_eq!(magpie_models[0]["contextWindow"], 200000);
    assert_eq!(magpie_models[1]["provider"], "magpie");
    assert_eq!(magpie_models[1]["ownedBy"], "openai");

    // Direct provider `/models` supports OpenAI/Anthropic `data[]` and Gemini `models[]`, AND
    // `build_cloud_models_response` keeps configured direct providers even with empty probed `models: []`!
    let gemini_models = normalize_direct_provider_models_list(
        &json!({
            "models": [
                { "name": "models/gemini-2.5-pro", "displayName": "Gemini 2.5 Pro", "inputTokenLimit": 1000000 }
            ]
        }),
        "gemini-direct",
        "google-generative-ai",
    );
    assert_eq!(gemini_models.len(), 1);
    assert_eq!(gemini_models[0]["id"], "gemini-2.5-pro");
    assert_eq!(gemini_models[0]["provider"], "gemini-direct");
    assert_eq!(gemini_models[0]["api"], "google-generative-ai");
    assert_eq!(gemini_models[0]["contextWindow"], 1_000_000);

    let combined = build_cloud_models_response(
        Some(magpie_models),
        vec![(both.direct_providers[0].clone(), Vec::new())],
        1_767_225_600_000,
    );
    let provs = combined["providers"].as_array().unwrap();
    assert_eq!(provs.len(), 2);
    assert_eq!(provs[0]["id"], "magpie");
    assert_eq!(provs[0]["configured"], true);
    assert_eq!(provs[0]["models"].as_array().unwrap().len(), 2);
    assert_eq!(provs[1]["id"], "anthropic-direct");
    assert_eq!(provs[1]["api"], "anthropic-messages");
    assert_eq!(provs[1]["configured"], true);
    assert_eq!(provs[1]["models"].as_array().unwrap().len(), 0);

    // 4. P1 #1: `GET /api/v1/cloud/conversations` `includeArchived` query parsing
    let q_inc_true = parse_cloud_conversations_list_query(
        &QueryParams::parse_strict("includeArchived=true&includeSealed=true").unwrap(),
    )
    .unwrap();
    assert_eq!(q_inc_true.archived, None);
    assert!(q_inc_true.include_sealed);

    let q_inc_one = parse_cloud_conversations_list_query(
        &QueryParams::parse_strict("includeArchived=1").unwrap(),
    )
    .unwrap();
    assert_eq!(q_inc_one.archived, None);

    let q_inc_false = parse_cloud_conversations_list_query(
        &QueryParams::parse_strict("includeArchived=false").unwrap(),
    )
    .unwrap();
    assert_eq!(q_inc_false.archived, Some(false));

    let q_arch_only = parse_cloud_conversations_list_query(
        &QueryParams::parse_strict("archived=true").unwrap(),
    )
    .unwrap();
    assert_eq!(q_arch_only.archived, Some(true));

    assert_eq!(
        parse_cloud_conversations_list_query(
            &QueryParams::parse_strict("archived=false&includeArchived=true").unwrap(),
        )
        .unwrap_err()
        .status,
        400
    );
    assert_eq!(
        parse_cloud_conversations_list_query(
            &QueryParams::parse_strict("includeArchived=yes").unwrap(),
        )
        .unwrap_err()
        .status,
        400
    );

    // 5. P1 #4: `parse_conv_do_upstream_error` preserves exact ConversationDO error codes & statuses
    let del_err = parse_conv_do_upstream_error(
        410,
        br#"{"error":"conversation_deleted","message":"Conversation has been purged","conversationId":"cc_abc123","initNonce":"nonce1"}"#,
        "cloud_conv_seal_failed",
    );
    assert_eq!(del_err.status, 410);
    assert_eq!(del_err.code, "conversation_deleted");
    assert_eq!(del_err.message, "Conversation has been purged");
    assert_eq!(
        del_err.details.as_deref(),
        Some(&json!({ "conversationId": "cc_abc123", "initNonce": "nonce1" }))
    );

    let nested_err = parse_conv_do_upstream_error(
        507,
        br#"{"error":{"code":"storage_full","message":"DO SQLite quota exceeded"}}"#,
        "cloud_conv_seal_failed",
    );
    assert_eq!(nested_err.status, 507);
    assert_eq!(nested_err.code, "storage_full");
    assert_eq!(nested_err.message, "DO SQLite quota exceeded");

    let code_err = parse_conv_do_upstream_error(
        404,
        br#"{"code":"not_found","message":"Conversation not initialized"}"#,
        "cloud_conv_seal_failed",
    );
    assert_eq!(code_err.status, 404);
    assert_eq!(code_err.code, "not_found");
    assert_eq!(code_err.message, "Conversation not initialized");

    let raw_500 = parse_conv_do_upstream_error(500, b"unexpected crash", "cloud_conv_seal_failed");
    assert_eq!(raw_500.status, 502);
    assert_eq!(raw_500.code, "cloud_conv_seal_failed");
    assert_eq!(raw_500.message, "unexpected crash");
}

// ============================================================================
// 7. Astra Audit Regressions: P0-03, P0-05, P1-01, P1-02, P1-09, P1-10, P2-03, P2-05
// ============================================================================

#[test]
fn astra_p0_03_p1_01_p1_02_patch_roundtrip_tools_mode_and_context_window() {
    let h = WorkerHarness::new(cloud_cfg());
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie-cloud.example.com".to_owned()),
            api_key: Some("sk-magpie-live-123456".to_owned()),
        },
    )
    .unwrap();

    // Helper: create & activate an Unrestricted conversation with populated metadata.
    let create_active = |name: &str| -> String {
        let created = do_cloud_conv_create(
            &h.meta,
            &h.worker_cfg,
            &h.clock,
            &h.id_gen,
            Some(&default_model_catalog()),
            &CloudConvCreateRpcReq {
                uid: DEFAULT_UID.to_owned(),
                name: Some(name.to_owned()),
                provider: Some("magpie".to_owned()),
                model: Some("custom-200k-model".to_owned()),
                thinking: Some("high".to_owned()),
                service_tier: Some("fast".to_owned()),
                language: Some("ja".to_owned()),
                ..Default::default()
            },
        )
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
        let act = do_cloud_conv_activate(
            &h.meta,
            &h.engine_cfg,
            &h.clock,
            &CloudConvActivateRpcReq {
                uid: DEFAULT_UID.to_owned(),
                id: conversation.id.clone(),
                init_nonce,
            },
        )
        .into_result()
        .unwrap();
        assert!(matches!(act, CloudConvActivateRpcResp::Activated { .. }));
        conversation.id
    };

    // 1. P1-01: Full double-serde round-trip (External JSON -> Edge DTO -> RPC JSON -> PikaDO DTO -> SQLite)
    let cid = create_active("Keep Me");

    // 1a. External `{"pinned": true}` MUST preserve name, name_source, thinking, serviceTier, language!
    let mut edge_dto: CloudConvPatchRpcReq =
        serde_json::from_slice(br#"{"pinned": true}"#).unwrap();
    edge_dto.uid = DEFAULT_UID.to_owned();
    edge_dto.id = cid.clone();
    let rpc_json = serde_json::to_string(&edge_dto).unwrap();
    let rpc_val: Value = serde_json::from_str(&rpc_json).unwrap();
    for omitted in ["name", "thinking", "serviceTier", "language"] {
        assert!(
            rpc_val.get(omitted).is_none(),
            "omitted field {omitted} must NOT serialize as null in RPC JSON: {rpc_json}"
        );
    }
    let do_dto: CloudConvPatchRpcReq = serde_json::from_str(&rpc_json).unwrap();
    let patched = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&default_model_catalog()),
        &do_dto,
    )
    .into_result()
    .unwrap();
    assert!(patched.conversation.pinned);
    assert_eq!(patched.conversation.name.as_deref(), Some("Keep Me"));
    assert_eq!(patched.conversation.name_source, CloudNameSource::Owner);
    assert_eq!(patched.conversation.thinking.as_deref(), Some("high"));
    assert_eq!(patched.conversation.service_tier.as_deref(), Some("fast"));
    assert_eq!(patched.conversation.language.as_deref(), Some("ja"));

    // 1b. Explicit `{"name": null}` MUST clear `name` and reset `name_source = Auto` while keeping others!
    let mut edge_clear: CloudConvPatchRpcReq =
        serde_json::from_slice(br#"{"name": null}"#).unwrap();
    edge_clear.uid = DEFAULT_UID.to_owned();
    edge_clear.id = cid.clone();
    let clear_rpc_json = serde_json::to_string(&edge_clear).unwrap();
    let clear_rpc_val: Value = serde_json::from_str(&clear_rpc_json).unwrap();
    assert_eq!(clear_rpc_val.get("name"), Some(&Value::Null));
    assert!(clear_rpc_val.get("thinking").is_none());
    let do_clear_dto: CloudConvPatchRpcReq = serde_json::from_str(&clear_rpc_json).unwrap();
    let cleared = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&default_model_catalog()),
        &do_clear_dto,
    )
    .into_result()
    .unwrap();
    assert_eq!(cleared.conversation.name, None);
    assert_eq!(cleared.conversation.name_source, CloudNameSource::Auto);
    assert_eq!(cleared.conversation.thinking.as_deref(), Some("high"));
    assert_eq!(cleared.conversation.service_tier.as_deref(), Some("fast"));
    assert_eq!(cleared.conversation.language.as_deref(), Some("ja"));

    // 1c. `CloudConvMetaRpcReq.last_error` double-serde round-trip (value -> omitted preserves -> null clears)
    let mut meta_set: CloudConvMetaRpcReq = serde_json::from_slice(
        br#"{"archiveEpoch": 1, "metaSeq": 1, "status": "error", "lastError": "boom"}"#,
    )
    .unwrap();
    meta_set.id = cid.clone();
    let meta_set_do: CloudConvMetaRpcReq =
        serde_json::from_str(&serde_json::to_string(&meta_set).unwrap()).unwrap();
    do_cloud_conv_meta(&h.meta, &h.ws, &h.clock, &meta_set_do)
        .into_result()
        .unwrap();
    assert_eq!(
        do_cloud_conv_get(&h.meta, &CloudConvAccessRpcReq { id: cid.clone() })
            .into_result()
            .unwrap()
            .conversation
            .last_error
            .as_deref(),
        Some("boom")
    );

    let mut meta_omit: CloudConvMetaRpcReq =
        serde_json::from_slice(br#"{"archiveEpoch": 1, "metaSeq": 2, "status": "idle"}"#).unwrap();
    meta_omit.id = cid.clone();
    let meta_omit_json = serde_json::to_string(&meta_omit).unwrap();
    assert!(
        serde_json::from_str::<Value>(&meta_omit_json)
            .unwrap()
            .get("lastError")
            .is_none()
    );
    let meta_omit_do: CloudConvMetaRpcReq = serde_json::from_str(&meta_omit_json).unwrap();
    do_cloud_conv_meta(&h.meta, &h.ws, &h.clock, &meta_omit_do)
        .into_result()
        .unwrap();
    assert_eq!(
        do_cloud_conv_get(&h.meta, &CloudConvAccessRpcReq { id: cid.clone() })
            .into_result()
            .unwrap()
            .conversation
            .last_error
            .as_deref(),
        Some("boom"),
        "omitted lastError across RPC round-trip must preserve existing last_error"
    );

    let mut meta_clear: CloudConvMetaRpcReq = serde_json::from_slice(
        br#"{"archiveEpoch": 1, "metaSeq": 3, "status": "idle", "lastError": null}"#,
    )
    .unwrap();
    meta_clear.id = cid.clone();
    let meta_clear_do: CloudConvMetaRpcReq =
        serde_json::from_str(&serde_json::to_string(&meta_clear).unwrap()).unwrap();
    do_cloud_conv_meta(&h.meta, &h.ws, &h.clock, &meta_clear_do)
        .into_result()
        .unwrap();
    assert_eq!(
        do_cloud_conv_get(&h.meta, &CloudConvAccessRpcReq { id: cid.clone() })
            .into_result()
            .unwrap()
            .conversation
            .last_error,
        None
    );

    // 2. P0-03: PATCH enabling `web` or `mcp` (with NO `dataAccessMode` in JSON, matching Web UI)
    //    MUST atomically force `tools.memory = false` AND latch `data_access_mode = ExternalTools`!
    let mut patch_web: CloudConvPatchRpcReq =
        serde_json::from_slice(br#"{"tools": {"web": true}}"#).unwrap();
    patch_web.uid = DEFAULT_UID.to_owned();
    patch_web.id = cid.clone();
    let patch_web_do: CloudConvPatchRpcReq =
        serde_json::from_str(&serde_json::to_string(&patch_web).unwrap()).unwrap();
    let web_resp = do_cloud_conv_patch(&h.meta, &h.worker_cfg, &h.clock, None, &patch_web_do)
        .into_result()
        .unwrap();
    assert_eq!(
        web_resp.conversation.data_access_mode,
        CloudDataAccessMode::ExternalTools
    );
    assert!(!web_resp.conversation.tools.memory);
    assert!(web_resp.conversation.tools.web);
    assert_eq!(web_resp.config_sync["dataAccessMode"], "external_tools");
    assert_eq!(web_resp.config_sync["tools"]["memory"], false);

    // Reload from SQLite via GET to prove persisted state matches!
    let reloaded = do_cloud_conv_get(&h.meta, &CloudConvAccessRpcReq { id: cid.clone() })
        .into_result()
        .unwrap();
    assert_eq!(
        reloaded.conversation.data_access_mode,
        CloudDataAccessMode::ExternalTools
    );
    assert!(!reloaded.conversation.tools.memory);

    // Attempting to re-enable `memory` after `ExternalTools` MUST fail `403 memory_tainted`!
    let taint_err = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        None,
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: cid.clone(),
            tools: Some(CloudToolsPatch {
                memory: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(taint_err.status, 403);
    assert_eq!(taint_err.code, "memory_tainted");

    // Enabling `mcp` on a fresh Unrestricted conversation ALSO latches `ExternalTools` + `memory=false`.
    let cid_mcp = create_active("MCP Conv");
    let mcp_resp = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        None,
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: cid_mcp,
            tools: Some(CloudToolsPatch {
                mcp: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(
        mcp_resp.conversation.data_access_mode,
        CloudDataAccessMode::ExternalTools
    );
    assert!(!mcp_resp.conversation.tools.memory);
    assert!(mcp_resp.conversation.tools.mcp);

    // Enabling `web` or `mcp` after `PrivateMemory` latch MUST fail `409 memory_already_exposed`!
    let cid_priv = create_active("Private Memory Conv");
    do_cloud_conv_memory_read(
        &h.meta,
        &h.clock,
        &CloudMemoryReadRpcReq {
            conversation_id: cid_priv.clone(),
            query: None,
        },
    )
    .into_result()
    .unwrap();
    let exposed_err = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        None,
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: cid_priv,
            tools: Some(CloudToolsPatch {
                web: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(exposed_err.status, 409);
    assert_eq!(exposed_err.code, "memory_already_exposed");

    // 3. P1-02: Unified available-input context window formula (`N-1`, `N`, `N+1` boundary)
    //    For default 200_000 window: maxTokens = 50_000, system reserve = 4_096 -> available = 145_904!
    assert_eq!(CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS, 4_096);
    assert_eq!(available_input_context_window(200_000, 50_000), 145_904);
    assert_eq!(available_input_context_window(2_000, 4_096), 0);

    let cid_win = create_active("Window Test");
    // N - 1 = 145_903 -> OK
    let ok_minus_1 = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        None,
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: cid_win.clone(),
            model: Some("target-200k-a".to_owned()),
            active_context_tokens: Some(145_903),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(ok_minus_1.conversation.model.as_deref(), Some("target-200k-a"));

    // N = 145_904 -> OK
    let ok_exact = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        None,
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: cid_win.clone(),
            model: Some("target-200k-b".to_owned()),
            active_context_tokens: Some(145_904),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(ok_exact.conversation.model.as_deref(), Some("target-200k-b"));

    // N + 1 = 145_905 -> REJECTED 409 context_exceeds_target_model_window (model unchanged!)
    let err_plus_1 = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        None,
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: cid_win.clone(),
            model: Some("target-200k-rejected".to_owned()),
            active_context_tokens: Some(145_905),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(err_plus_1.status, 409);
    assert_eq!(err_plus_1.code, "context_exceeds_target_model_window");

    // 160_000 (Astra counterexample: < 200_000 raw window but > 145_904 available!) -> REJECTED 409!
    let err_160k = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        None,
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: cid_win.clone(),
            model: Some("target-200k-rejected2".to_owned()),
            active_context_tokens: Some(160_000),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(err_160k.status, 409);
    assert_eq!(err_160k.code, "context_exceeds_target_model_window");
    assert_eq!(
        do_cloud_conv_get(&h.meta, &CloudConvAccessRpcReq { id: cid_win })
            .into_result()
            .unwrap()
            .conversation
            .model
            .as_deref(),
        Some("target-200k-b"),
        "rejected model switch must NOT mutate persisted PikaDO model"
    );

    // P1-02: `check_config_sync_upstream_result` MUST NEVER silently ignore 409/4xx/5xx/errors!
    assert!(check_config_sync_upstream_result(Ok((200, b"{}"))).is_ok());
    let sync_409 = check_config_sync_upstream_result(Ok((
        409,
        br#"{"error":"context_exceeds_target_model_window","message":"active context too large"}"#,
    )))
    .unwrap_err();
    assert_eq!(sync_409.status, 409);
    assert_eq!(sync_409.code, "context_exceeds_target_model_window");
    let sync_503 = check_config_sync_upstream_result(Ok((
        503,
        br#"{"error":"cloud_conv_paused","message":"paused"}"#,
    )))
    .unwrap_err();
    assert_eq!(sync_503.status, 503);
    assert_eq!(sync_503.code, "cloud_conv_paused");
    let sync_timeout = check_config_sync_upstream_result(Err(pika_backend::ApiError::new(
        504,
        "cloud_conv_timeout",
    )))
    .unwrap_err();
    assert_eq!(sync_timeout.status, 504);
    assert_eq!(sync_timeout.code, "cloud_conv_timeout");
}

#[tokio::test]
async fn astra_p1_09_rolling_cron_cursor_and_race_safe_markers() {
    use std::collections::{BTreeSet, HashMap};
    use std::sync::Mutex;

    struct MockCronBackend {
        objects: Mutex<BTreeMap<String, String>>,
        tenant_empty: Mutex<HashMap<String, bool>>,
        reconciled: Mutex<Vec<String>>,
        /// Optional hook triggered inside `delete_key` to simulate a concurrent create racing mid-delete!
        flip_non_empty_on_delete: Mutex<Option<String>>,
        now_ms: i64,
    }

    impl MockCronBackend {
        fn new(tenant_count: usize) -> Self {
            let mut objects = BTreeMap::new();
            let mut tenant_empty = HashMap::new();
            for i in 1..=tenant_count {
                let uid = format!("tenant-{i:04}");
                let key = cloud_active_tenant_key(&uid);
                objects.insert(key, json!({ "uid": uid, "updatedAt": 1_000 }).to_string());
                tenant_empty.insert(uid, false);
            }
            Self {
                objects: Mutex::new(objects),
                tenant_empty: Mutex::new(tenant_empty),
                reconciled: Mutex::new(Vec::new()),
                flip_non_empty_on_delete: Mutex::new(None),
                now_ms: 100_000,
            }
        }
    }

    impl CloudCronBackend for MockCronBackend {
        async fn get_text(&self, key: &str) -> Result<Option<String>, String> {
            Ok(self.objects.lock().unwrap().get(key).cloned())
        }
        async fn put_text(&self, key: &str, body: String) -> Result<(), String> {
            self.objects.lock().unwrap().insert(key.to_owned(), body);
            Ok(())
        }
        async fn delete_key(&self, key: &str) -> Result<(), String> {
            self.objects.lock().unwrap().remove(key);
            if let Some(race_uid) = self.flip_non_empty_on_delete.lock().unwrap().take() {
                self.tenant_empty.lock().unwrap().insert(race_uid, false);
            }
            Ok(())
        }
        async fn list_page(
            &self,
            prefix: &str,
            cursor: Option<&str>,
            limit: usize,
        ) -> Result<CloudCronListPage, String> {
            if cursor == Some("expired-corrupt-cursor") {
                return Err("cursor expired".to_owned());
            }
            let objs = self.objects.lock().unwrap();
            let mut matched: Vec<String> = objs
                .keys()
                .filter(|k| k.starts_with(prefix))
                .filter(|k| cursor.is_none_or(|c| k.as_str() > c))
                .cloned()
                .collect();
            let truncated = matched.len() > limit;
            if truncated {
                matched.truncate(limit);
            }
            let next_cursor = if truncated {
                matched.last().cloned()
            } else {
                None
            };
            Ok(CloudCronListPage {
                keys: matched,
                truncated,
                cursor: next_cursor,
            })
        }
        async fn reconcile_tenant(&self, uid: &str) -> Result<ReconcileAlarmResp, String> {
            self.reconciled.lock().unwrap().push(uid.to_owned());
            let empty = *self.tenant_empty.lock().unwrap().get(uid).unwrap_or(&true);
            Ok(ReconcileAlarmResp {
                alarm_armed: !empty,
                next_alarm_ms: (!empty).then_some(self.now_ms + 1_000),
                tenant_cloud_empty: empty,
            })
        }
        fn now_ms(&self) -> i64 {
            self.now_ms
        }
    }

    // 1. Verify 65, 128, and 129 long-lived active tenants ALL receive reconciliation across ticks!
    for total_tenants in [65usize, 128usize, 129usize] {
        let backend = MockCronBackend::new(total_tenants);
        let mut ticks = 0usize;
        let mut wrapped = false;
        while !wrapped && ticks < 10 {
            let stats = run_cloud_reconcile_cron_step(&backend).await.unwrap();
            assert_eq!(stats.skipped, 0, "cursor file must NOT count as skipped");
            assert_eq!(stats.failed, 0);
            assert!(stats.processed <= CLOUD_CRON_MAX_TENANTS);
            wrapped = stats.wrapped;
            ticks += 1;
        }
        assert!(wrapped, "cron must wrap after scanning all {total_tenants} tenants");
        assert!(
            backend
                .objects
                .lock()
                .unwrap()
                .contains_key(CLOUD_ACTIVE_TENANTS_CURSOR_KEY),
            "rolling cursor must be persisted under {CLOUD_ACTIVE_TENANTS_CURSOR_KEY}"
        );
        let seen: BTreeSet<String> = backend.reconciled.lock().unwrap().iter().cloned().collect();
        assert_eq!(
            seen.len(),
            total_tenants,
            "ALL {total_tenants} tenants (including #65/#128/#129) must be reconciled!"
        );
        // Verify wrap: next tick starts from page 1 again (no starvation on subsequent cycles).
        let after_wrap = run_cloud_reconcile_cron_step(&backend).await.unwrap();
        assert!(after_wrap.processed > 0);
    }

    // 2. Stale/expired cursor falls back cleanly to page 1.
    let stale_backend = MockCronBackend::new(5);
    stale_backend
        .put_text(
            CLOUD_ACTIVE_TENANTS_CURSOR_KEY,
            json!({ "cursor": "expired-corrupt-cursor", "updatedAt": 1 }).to_string(),
        )
        .await
        .unwrap();
    let recovered = run_cloud_reconcile_cron_step(&stale_backend).await.unwrap();
    assert_eq!(recovered.processed, 5);
    assert!(recovered.wrapped);

    // 3. Guarded marker deletion against concurrent creates:
    let race_backend = MockCronBackend::new(2);
    let u1 = "tenant-0001";
    let u2 = "tenant-0002";
    // Case A: u1 is non-empty -> guarded delete aborts and keeps marker!
    assert!(!delete_cloud_active_tenant_marker_guarded(&race_backend, u1).await);
    assert!(
        race_backend
            .objects
            .lock()
            .unwrap()
            .contains_key(&cloud_active_tenant_key(u1))
    );
    // Case B: u2 looks empty pre-delete, then concurrent create flips u2 non-empty DURING R2 delete
    // -> post-delete barrier IMMEDIATELY restores the marker!
    race_backend.tenant_empty.lock().unwrap().insert(u2.to_owned(), true);
    *race_backend.flip_non_empty_on_delete.lock().unwrap() = Some(u2.to_owned());
    assert!(!delete_cloud_active_tenant_marker_guarded(&race_backend, u2).await);
    assert!(
        race_backend
            .objects
            .lock()
            .unwrap()
            .contains_key(&cloud_active_tenant_key(u2)),
        "post-delete barrier must restore R2 marker when a concurrent create races mid-delete"
    );
    // Case C: u2 genuinely remains empty -> marker deleted cleanly!
    race_backend.tenant_empty.lock().unwrap().insert(u2.to_owned(), true);
    assert!(delete_cloud_active_tenant_marker_guarded(&race_backend, u2).await);
    assert!(
        !race_backend
            .objects
            .lock()
            .unwrap()
            .contains_key(&cloud_active_tenant_key(u2))
    );
    let _ = CLOUD_ACTIVE_TENANTS_PREFIX;
}

#[tokio::test]
async fn astra_p1_10_p0_05_p2_03_freeze_routes_order_id_stage1_capability_and_health_cloud_mode() {
    // 1. P1-10: `order=id` defaults `includeSealed = true`, while explicit `includeSealed=false` overrides.
    let q_id_default = parse_cloud_conversations_list_query(
        &QueryParams::parse_strict("order=id").unwrap(),
    )
    .unwrap();
    assert_eq!(q_id_default.order, CloudListOrder::Id);
    assert!(q_id_default.include_sealed);

    let q_id_false = parse_cloud_conversations_list_query(
        &QueryParams::parse_strict("order=id&includeSealed=false").unwrap(),
    )
    .unwrap();
    assert!(!q_id_false.include_sealed);

    let q_upd_default = parse_cloud_conversations_list_query(
        &QueryParams::parse_strict("order=updated").unwrap(),
    )
    .unwrap();
    assert!(!q_upd_default.include_sealed);

    // 2. P1-10: `GET /api/v1/cloud/freeze` & `POST /api/v1/cloud/freeze` (auth, CSRF, drain, counts, bump)
    // 2a. Disabled -> 404 cloud_conv_disabled
    let mut disabled_h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        cloud_conv_insecure: true,
        ..Default::default()
    });
    let dis_resp = disabled_h
        .call("/api/v1/cloud/freeze", "GET", vec![], vec![])
        .await;
    assert_eq!(dis_resp.status, 404);
    assert_eq!(
        serde_json::from_slice::<Value>(&dis_resp.body).unwrap()["error"],
        "cloud_conv_disabled"
    );

    // 2b. AuthMode::None without `cloud_conv_insecure` -> 403 cloud_conv_auth_required
    let mut no_auth_cfg = cloud_cfg();
    no_auth_cfg.cloud_conv_insecure = false;
    let mut no_auth_h = WorkerHarness::new(no_auth_cfg);
    let auth_err = no_auth_h
        .call("/api/v1/cloud/freeze", "GET", vec![], vec![])
        .await;
    assert_eq!(auth_err.status, 403);
    assert_eq!(
        serde_json::from_slice::<Value>(&auth_err.body).unwrap()["error"],
        "cloud_conv_auth_required"
    );

    // 2c. Enabled & Drain modes: seed 1 initializing, 1 active, 1 sealed, 1 deleting (+ pending purge)
    let mut drain_only_cfg = cloud_cfg();
    drain_only_cfg.cloud_conv_enabled = false;
    drain_only_cfg.cloud_conv_accept_new = false;
    drain_only_cfg.cloud_conv_drain_mode = true;
    let mut h = WorkerHarness::new(drain_only_cfg);
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie-cloud.example.com".to_owned()),
            api_key: Some("sk-magpie-live-123456".to_owned()),
        },
    )
    .unwrap();
    let seed_conv = |id_tag: &str| -> (String, String) {
        let out = do_cloud_conv_create(
            &h.meta,
            &h.worker_cfg,
            &h.clock,
            &h.id_gen,
            None,
            &CloudConvCreateRpcReq {
                uid: DEFAULT_UID.to_owned(),
                name: Some(id_tag.to_owned()),
                ..Default::default()
            },
        )
        .into_result()
        .unwrap();
        let CloudConvCreateRpcResp::NeedsInit {
            conversation,
            init_nonce,
            ..
        } = out
        else {
            panic!("expected NeedsInit");
        };
        (conversation.id, init_nonce)
    };
    let (_init_id, _) = seed_conv("init");
    let (active_id, active_nonce) = seed_conv("active");
    let (sealed_id, sealed_nonce) = seed_conv("sealed");
    let (del_id, del_nonce) = seed_conv("deleting");
    for (id, nonce) in [
        (&active_id, &active_nonce),
        (&sealed_id, &sealed_nonce),
        (&del_id, &del_nonce),
    ] {
        do_cloud_conv_activate(
            &h.meta,
            &h.engine_cfg,
            &h.clock,
            &CloudConvActivateRpcReq {
                uid: DEFAULT_UID.to_owned(),
                id: id.clone(),
                init_nonce: nonce.clone(),
            },
        )
        .into_result()
        .unwrap();
    }
    do_cloud_conv_seal(
        &h.meta,
        &h.clock,
        &CloudConvSealRpcReq {
            id: sealed_id,
            manifest: CloudSealManifest {
                sealed_entry_id: 1,
                sealed_entry_count: 1,
                sealed_inbox_count: 0,
                sealed_sha256: "b".repeat(64),
            },
        },
    )
    .into_result()
    .unwrap();
    do_cloud_conv_delete(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvDeleteRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: del_id,
            drain_mode: false,
            expected_sealed_entry_id: None,
            expected_sealed_sha256: None,
        },
    )
    .into_result()
    .unwrap();

    // GET /api/v1/cloud/freeze in drain mode returns exact audit counts!
    let get_frz = h.call("/api/v1/cloud/freeze", "GET", vec![], vec![]).await;
    assert_eq!(get_frz.status, 200);
    let gv: Value = serde_json::from_slice(&get_frz.body).unwrap();
    assert_eq!(gv["freezeGen"], 0);
    assert_eq!(gv["totalConversations"], 4);
    assert_eq!(gv["initializingCount"], 1);
    assert_eq!(gv["activeCount"], 1);
    assert_eq!(gv["sealedCount"], 1);
    assert_eq!(gv["deletingCount"], 1);
    assert_eq!(gv["pendingPurgesCount"], 1);

    // Cross-site POST /api/v1/cloud/freeze rejected by CSRF (403)!
    let csrf_err = h
        .call(
            "/api/v1/cloud/freeze",
            "POST",
            vec![("sec-fetch-site", "cross-site")],
            vec![],
        )
        .await;
    assert_eq!(csrf_err.status, 403);

    // Same-origin POST /api/v1/cloud/freeze (empty body) bumps freezeGen -> 1 and blocks new creates!
    let post_frz = h
        .call(
            "/api/v1/cloud/freeze",
            "POST",
            vec![
                ("host", "pika.example.com"),
                ("origin", "https://pika.example.com"),
            ],
            vec![],
        )
        .await;
    assert_eq!(post_frz.status, 200);
    let pv: Value = serde_json::from_slice(&post_frz.body).unwrap();
    assert_eq!(pv["freezeGen"], 1);
    assert_eq!(pv["totalConversations"], 4);

    let frozen_create = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        None,
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(frozen_create.status, 503);
    assert_eq!(frozen_create.code, "cloud_conv_frozen");

    // 3. P0-05: Live PikaDO Stage 1 capability probe & auth-status edge JSON contract
    let cap_ok = do_cloud_stage1_capability(&h.meta).into_result().unwrap();
    assert!(cap_ok.stage1_capable);
    assert_eq!(cap_ok.pika_do_schema_version, 1);

    // Drop one Stage 1 table -> `stage1Capable` flips to `false` (fail closed)!
    h.meta
        .tx(|tx| {
            tx.execute("DROP TABLE pending_cloud_purges", &[])?;
            Ok(())
        })
        .unwrap();
    let cap_missing = do_cloud_stage1_capability(&h.meta).into_result().unwrap();
    assert!(!cap_missing.stage1_capable);
    assert_eq!(cap_missing.pika_do_schema_version, 1);

    let secrets = cloud_cfg().cloud_conv_secrets();
    let mut edge_auth = secrets.build_auth_status("0.4.1");
    edge_auth.stage1_capable = Some(true);
    edge_auth.pika_do_schema_version = Some(1);
    let conv_auth: WorkerAuthStatus = serde_json::from_value(json!({
        "primaryFp": edge_auth.primary_fp,
        "nextFp": edge_auth.next_fp,
        "sendKey": "primary",
        "proto": "1",
        "workerVersion": "0.4.1"
    }))
    .unwrap();
    let agg_json = serde_json::to_value(AggregatedAuthStatus {
        edge: edge_auth,
        conv: conv_auth,
    })
    .unwrap();
    assert_eq!(agg_json["edge"]["stage1Capable"], true);
    assert_eq!(agg_json["edge"]["pikaDoSchemaVersion"], 1);
    assert!(agg_json["conv"].get("stage1Capable").is_none());

    // 4. P2-03: `/api/health` additive `cloudMode` alongside backward-compatible `cloudCapabilities`
    // 4a. Cloud fully off -> `cloudMode` omitted, `Cache-Control: no-store` always present
    let h_off = disabled_h.call("/api/health", "GET", vec![], vec![]).await;
    assert!(
        h_off
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v == "no-store")
    );
    let hv_off: Value = serde_json::from_slice(&h_off.body).unwrap();
    assert!(hv_off.get("cloudMode").is_none());
    assert!(hv_off.get("cloudCapabilities").is_none());

    // 4b. Simultaneous enabled + drain + pause -> `cloudCapabilities` preserved AND `cloudMode` exact!
    let mut mixed_cfg = cloud_cfg();
    mixed_cfg.cloud_conv_enabled = true;
    mixed_cfg.cloud_conv_accept_new = false;
    mixed_cfg.cloud_conv_drain_mode = true;
    mixed_cfg.cloud_conv_pause_exec = true;
    let mut h_mixed = WorkerHarness::new(mixed_cfg);
    let hm_resp = h_mixed.call("/api/health", "GET", vec![], vec![]).await;
    assert!(
        hm_resp
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v == "no-store")
    );
    let hv_mixed: Value = serde_json::from_slice(&hm_resp.body).unwrap();
    assert!(hv_mixed["cloudCapabilities"].is_array());
    assert_eq!(
        hv_mixed["cloudMode"],
        json!({
            "enabled": true,
            "acceptNew": false,
            "drainMode": true,
            "pauseExec": true,
        })
    );
}

#[tokio::test]
async fn astra_p2_05_worker_execute_sweep_gc_enforces_page_and_wall_clock_budgets() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
    use pika_core::gc::{MAX_SWEEP_TOTAL_PAGES, MAX_SWEEP_WALL_MS};
    use pika_core::traits::{MaybeSend, MultipartUploadedPart, ObjResult, ObjectListPage, Objects};

    struct BudgetObjects {
        inner: common::MemoryTestObjects,
        list_calls: AtomicUsize,
        advance_ms_per_list: i64,
        clock_ms: Arc<AtomicI64>,
    }

    struct AtomicClock(Arc<AtomicI64>);
    impl Clock for AtomicClock {
        fn now_ms(&self) -> i64 {
            self.0.load(Ordering::SeqCst)
        }
    }

    impl Objects for BudgetObjects {
        async fn head_size(&self, key: &str) -> ObjResult<u64> {
            self.inner.head_size(key).await
        }
        async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
            self.inner.put(key, data).await
        }
        async fn create_multipart(&self, key: &str) -> ObjResult<String> {
            self.inner.create_multipart(key).await
        }
        async fn upload_multipart_part(
            &self,
            key: &str,
            upload_id: &str,
            part_number: u16,
            data: &[u8],
        ) -> ObjResult<MultipartUploadedPart> {
            self.inner
                .upload_multipart_part(key, upload_id, part_number, data)
                .await
        }
        async fn complete_multipart(
            &self,
            key: &str,
            upload_id: &str,
            parts: &[MultipartUploadedPart],
        ) -> ObjResult<()> {
            self.inner.complete_multipart(key, upload_id, parts).await
        }
        async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
            self.inner.abort_multipart(key, upload_id).await
        }
        async fn get_range(&self, key: &str, start: u64, end_excl: u64) -> ObjResult<Vec<u8>> {
            self.inner.get_range(key, start, end_excl).await
        }
        async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
        where
            F: FnMut(&[u8]) -> anyhow::Result<()> + MaybeSend,
        {
            self.inner.get_stream(key, on_chunk).await
        }
        async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
            self.inner.delete_batch(keys).await
        }
        async fn list_page(
            &self,
            prefix: &str,
            cursor: Option<&str>,
            limit: usize,
        ) -> ObjResult<ObjectListPage> {
            self.list_calls.fetch_add(1, Ordering::SeqCst);
            if self.advance_ms_per_list > 0 {
                self.clock_ms
                    .fetch_add(self.advance_ms_per_list, Ordering::SeqCst);
            }
            self.inner.list_page(prefix, cursor, limit).await
        }
    }

    // 1. Invocation-wide `MAX_SWEEP_TOTAL_PAGES = 32` across 40 due prefixes
    let h = WorkerHarness::new(cloud_cfg());
    let clock_ms = Arc::new(AtomicI64::new(500_000));
    let clock = AtomicClock(Arc::clone(&clock_ms));
    let objs = BudgetObjects {
        inner: common::MemoryTestObjects::default(),
        list_calls: AtomicUsize::new(0),
        advance_ms_per_list: 0,
        clock_ms: Arc::clone(&clock_ms),
    };
    let mut due = Vec::new();
    for i in 0..40i64 {
        let prefix = format!("u/default/q/{i:03}/");
        objs.put(&format!("{prefix}obj.bin"), vec![9]).await.unwrap();
        due.push(catalog::RetiredObjectRow {
            id: i + 1,
            key_or_prefix: prefix,
            upload_id: None,
            is_prefix: true,
            delete_after: 1_000,
        });
    }
    let permit = h.sems.try_acquire(MemOpClass::QueueSweepGc).unwrap();
    let out = worker_execute_sweep_gc(&objs, &clock, &permit, 0, due)
        .await
        .unwrap();
    assert_eq!(objs.list_calls.load(Ordering::SeqCst), MAX_SWEEP_TOTAL_PAGES);
    assert_eq!(out.succeeded_ids.len(), MAX_SWEEP_TOTAL_PAGES);
    assert!(out.failed_ids.is_empty());
    assert!(out.has_more);
    assert!(out.stats.has_more);

    // 2. Invocation-wide 20 s wall-clock deadline (`MAX_SWEEP_WALL_MS = 20_000`)
    let clock_ms2 = Arc::new(AtomicI64::new(600_000));
    let clock2 = AtomicClock(Arc::clone(&clock_ms2));
    let objs2 = BudgetObjects {
        inner: common::MemoryTestObjects::default(),
        list_calls: AtomicUsize::new(0),
        advance_ms_per_list: 11_000, // 2 calls -> 22_000 ms >= 20_000 ms
        clock_ms: Arc::clone(&clock_ms2),
    };
    let mut due2 = Vec::new();
    for i in 0..5i64 {
        let prefix = format!("u/default/w/{i:03}/");
        objs2.put(&format!("{prefix}obj.bin"), vec![7]).await.unwrap();
        due2.push(catalog::RetiredObjectRow {
            id: i + 100,
            key_or_prefix: prefix,
            upload_id: None,
            is_prefix: true,
            delete_after: 1_000,
        });
    }
    let out2 = worker_execute_sweep_gc(&objs2, &clock2, &permit, 0, due2)
        .await
        .unwrap();
    assert_eq!(MAX_SWEEP_WALL_MS, 20_000);
    assert_eq!(objs2.list_calls.load(Ordering::SeqCst), 2);
    assert_eq!(out2.succeeded_ids.len(), 2);
    assert!(out2.has_more);
    assert!(out2.stats.has_more);
}

#[test]
fn astra_p1_02_bug1a_fail_closed_status_and_compensating_rollback() {
    // 1. `parse_conv_status_active_context_tokens` MUST fail closed with 503
    //    `cloud_conv_status_unavailable` on transport error, non-2xx, invalid JSON,
    //    null `contextUsage`, or omitted `contextUsage.tokens`, while permitting `tokens: 0`.
    assert_eq!(
        parse_conv_status_active_context_tokens(Ok((
            200,
            br#"{"contextUsage":{"tokens":0,"contextWindow":200000,"percent":0}}"#,
        )))
        .unwrap(),
        0
    );
    assert_eq!(
        parse_conv_status_active_context_tokens(Ok((
            200,
            br#"{"contextUsage":{"tokens":145904,"contextWindow":200000,"percent":73.0}}"#,
        )))
        .unwrap(),
        145_904
    );

    let fail_cases: Vec<Result<(u16, &[u8]), pika_backend::ApiError>> = vec![
        Ok((200, br#"{"contextUsage":null}"#)),
        Ok((200, br#"{"contextUsage":{}}"#)),
        Ok((200, br#"{}"#)),
        Ok((200, b"not-json")),
        Ok((503, br#"{"error":"isolate_busy"}"#)),
        Ok((500, b"boom")),
        Ok((404, br#"{"error":"not_found"}"#)),
        Err(pika_backend::ApiError::new(504, "cloud_conv_timeout")),
    ];
    for case in fail_cases {
        let err = parse_conv_status_active_context_tokens(case).unwrap_err();
        assert_eq!(err.status, 503);
        assert_eq!(err.code, "cloud_conv_status_unavailable");
        assert!(err
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v == "no-store"));
    }

    // 2. CAS-fenced compensating `PikaDO` rollback on `ConversationDO` 409 `config-sync` rejection:
    //    restores prior config fields & `data_access_mode`, bumps `config_revision` monotonically,
    //    rejects stale CAS revisions, and preserves concurrent out-of-band `private_memory` latches.
    let h = WorkerHarness::new(cloud_cfg());
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie.example.com".to_owned()),
            api_key: Some("sk-magpie-rollback-123".to_owned()),
        },
    )
    .unwrap();
    let cat = default_model_catalog();

    let CloudConvCreateRpcResp::NeedsInit {
        conversation: init_conv,
        init_nonce,
        ..
    } = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        Some(&cat),
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            name: Some("Rollback Test".to_owned()),
            provider: Some("magpie".to_owned()),
            model: Some("claude-sonnet-4-5".to_owned()),
            thinking: Some("low".to_owned()),
            service_tier: Some("standard".to_owned()),
            language: Some("English".to_owned()),
            tools: Some(CloudToolsPatch {
                memory: Some(true),
                web: Some(false),
                mcp: Some(false),
                browser: None,
            }),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap()
    else {
        panic!("expected NeedsInit");
    };
    let conv_id = init_conv.id.clone();
    do_cloud_conv_activate(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvActivateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: conv_id.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();

    // PATCH changes model, thinking, service_tier, language, and latches `external_tools`
    // (forcing `tools.memory = false`).
    let patched = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: conv_id.clone(),
            provider: Some("magpie".to_owned()),
            model: Some("gpt-4o".to_owned()),
            thinking: Some(Some("high".to_owned())),
            service_tier: Some(Some("fast".to_owned())),
            language: Some(Some("Japanese".to_owned())),
            tools: Some(CloudToolsPatch {
                memory: None,
                web: Some(true),
                mcp: None,
                browser: None,
            }),
            active_context_tokens: Some(10_000),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(patched.conversation.config_revision, 2);
    assert_eq!(
        patched.conversation.data_access_mode,
        CloudDataAccessMode::ExternalTools
    );
    assert_eq!(patched.conversation.model.as_deref(), Some("gpt-4o"));
    assert!(!patched.conversation.tools.memory);
    assert!(patched.conversation.tools.web);
    let snap = patched
        .previous_config
        .expect("PATCH must return rollback snapshot");
    assert_eq!(snap.expected_config_revision, 2);
    assert_eq!(
        snap.committed_data_access_mode,
        CloudDataAccessMode::ExternalTools
    );
    assert_eq!(snap.data_access_mode, CloudDataAccessMode::Unrestricted);
    assert_eq!(snap.model.as_deref(), Some("claude-sonnet-4-5"));

    // Simulate ConversationDO returning 409 on `POST /__internal/config-sync`: execute rollback.
    let rb = do_cloud_conv_patch_rollback(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRollbackRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: conv_id.clone(),
            snapshot: snap.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert!(rb.rolled_back);
    let restored_conv = rb.conversation.expect("rolled-back summary");
    assert_eq!(restored_conv.config_revision, 3);
    assert_eq!(
        restored_conv.data_access_mode,
        CloudDataAccessMode::Unrestricted
    );
    assert_eq!(restored_conv.model.as_deref(), Some("claude-sonnet-4-5"));
    assert_eq!(restored_conv.thinking.as_deref(), Some("low"));
    assert_eq!(restored_conv.service_tier.as_deref(), Some("standard"));
    assert_eq!(restored_conv.language.as_deref(), Some("English"));
    assert!(restored_conv.tools.memory);
    assert!(!restored_conv.tools.web);

    let restored_sync = rb.config_sync.expect("restored config_sync payload");
    assert_eq!(restored_sync["configRevision"], 3);
    assert_eq!(restored_sync["dataAccessMode"], "unrestricted");
    assert_eq!(restored_sync["model"], "claude-sonnet-4-5");
    assert_eq!(restored_sync["tools"]["memory"], true);
    assert_eq!(restored_sync["tools"]["web"], false);
    assert!(
        restored_sync["modelMeta"].is_object(),
        "restored config_sync must include resolved modelMeta"
    );

    // Reload directly from PikaDO SQLite to confirm persistence.
    let reloaded = do_cloud_conv_get(
        &h.meta,
        &CloudConvAccessRpcReq {
            id: conv_id.clone(),
        },
    )
    .into_result()
    .unwrap()
    .conversation;
    assert_eq!(reloaded.config_revision, 3);
    assert_eq!(reloaded.model.as_deref(), Some("claude-sonnet-4-5"));
    assert_eq!(reloaded.data_access_mode, CloudDataAccessMode::Unrestricted);

    // Stale CAS revision (2 != current 3) MUST NOT roll back or overwrite newer state!
    let stale_rb = do_cloud_conv_patch_rollback(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRollbackRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: conv_id.clone(),
            snapshot: snap,
        },
    )
    .into_result()
    .unwrap();
    assert!(!stale_rb.rolled_back);
    assert!(stale_rb.conversation.is_none());
    assert!(stale_rb.config_sync.is_none());

    // Out-of-band `private_memory` latch preservation: PATCH model (rev 3 -> 4, Unrestricted ->
    // Unrestricted), then latch `private_memory` via `do_cloud_conv_memory_read` (does not bump
    // `config_revision`), then roll back rev 4 -> model reverts to `claude-sonnet-4-5` (rev 5)
    // while `data_access_mode` MUST stay `PrivateMemory` (NEVER un-latched!).
    let patched2 = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: conv_id.clone(),
            model: Some("gpt-4o".to_owned()),
            active_context_tokens: Some(10_000),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(patched2.conversation.config_revision, 4);
    assert_eq!(
        patched2.conversation.data_access_mode,
        CloudDataAccessMode::Unrestricted
    );
    let snap2 = patched2.previous_config.unwrap();

    do_cloud_conv_memory_read(
        &h.meta,
        &h.clock,
        &CloudMemoryReadRpcReq {
            conversation_id: conv_id.clone(),
            query: None,
        },
    )
    .into_result()
    .unwrap();

    let rb2 = do_cloud_conv_patch_rollback(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRollbackRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: conv_id.clone(),
            snapshot: snap2,
        },
    )
    .into_result()
    .unwrap();
    assert!(rb2.rolled_back);
    let conv_after_rb2 = rb2.conversation.unwrap();
    assert_eq!(conv_after_rb2.config_revision, 5);
    assert_eq!(conv_after_rb2.model.as_deref(), Some("claude-sonnet-4-5"));
    assert_eq!(
        conv_after_rb2.data_access_mode,
        CloudDataAccessMode::PrivateMemory
    );
    assert!(!conv_after_rb2.tools.web);
    assert!(!conv_after_rb2.tools.mcp);
}

// ============================================================================
// 10. R2 Dual-Review Regressions (Opus P0-1, P1-3, P2-1/6/7/8/9/10/11;
//     Astra P0-03, P1-04/05/07/10/11, P2-03/05)
// ============================================================================

#[test]
fn opus_p0_1_do_meta_execute_uses_select_changes_despite_inflated_workerd_rows_written() {
    use std::sync::Mutex;
    use pika_core::catalog::CloudNameSource;
    use pika_core::traits::{Meta, MetaRead, MetaTx, SqlRow, SqlVal};
    use pika_edge::do_meta::{DoSqlDriver, execute_with_changes};

    /// Simulates Cloudflare `workerd` DO SQLite where `cursor.rowsWritten` counts BOTH the table
    /// write AND secondary index writes (e.g., `rowsWritten = changed + 2 >= 3` when updating
    /// `cloud_conversations.updated_at`, which participates in `idx_cloud_conversations_list`),
    /// while `SELECT changes()` returns the true SQLite modified-row count!
    struct MockWorkerdSqlDriver {
        conn: Mutex<rusqlite::Connection>,
        last_rows_written: std::sync::atomic::AtomicU64,
    }

    impl MockWorkerdSqlDriver {
        fn new_in_memory() -> Self {
            let conn = rusqlite::Connection::open_in_memory().unwrap();
            Self {
                conn: Mutex::new(conn),
                last_rows_written: std::sync::atomic::AtomicU64::new(0),
            }
        }

        fn to_rusqlite_params(params: &[SqlVal]) -> Vec<rusqlite::types::Value> {
            params
                .iter()
                .map(|v| match v {
                    SqlVal::Null => rusqlite::types::Value::Null,
                    SqlVal::Int(i) => rusqlite::types::Value::Integer(*i),
                    SqlVal::Real(f) => rusqlite::types::Value::Real(*f),
                    SqlVal::Text(s) => rusqlite::types::Value::Text(s.clone()),
                    SqlVal::Blob(b) => rusqlite::types::Value::Blob(b.clone()),
                })
                .collect()
        }

        fn from_rusqlite_ref(v: rusqlite::types::ValueRef<'_>) -> SqlVal {
            match v {
                rusqlite::types::ValueRef::Null => SqlVal::Null,
                rusqlite::types::ValueRef::Integer(i) => SqlVal::Int(i),
                rusqlite::types::ValueRef::Real(f) => SqlVal::Real(f),
                rusqlite::types::ValueRef::Text(b) => {
                    SqlVal::Text(String::from_utf8_lossy(b).into_owned())
                }
                rusqlite::types::ValueRef::Blob(b) => SqlVal::Blob(b.to_vec()),
            }
        }
    }

    impl DoSqlDriver for MockWorkerdSqlDriver {
        fn exec_and_drain(
            &self,
            sql: &str,
            params: &[SqlVal],
        ) -> anyhow::Result<(Vec<SqlRow>, u64, u64)> {
            let conn = self.conn.lock().unwrap();
            let bound = Self::to_rusqlite_params(params);
            let mut stmt = conn.prepare(sql)?;
            let col_count = stmt.column_count();
            if col_count > 0 {
                let mut rows_out = Vec::new();
                let mut rows = stmt.query(rusqlite::params_from_iter(bound.iter()))?;
                while let Some(r) = rows.next()? {
                    let mut vals = Vec::with_capacity(col_count);
                    for i in 0..col_count {
                        vals.push(Self::from_rusqlite_ref(r.get_ref(i)?));
                    }
                    rows_out.push(SqlRow(vals));
                }
                Ok((rows_out, 1, 0))
            } else {
                let changed = stmt.execute(rusqlite::params_from_iter(bound.iter()))?;
                // Inflate workerd billing `rowsWritten` to simulate table + secondary index writes
                // (e.g. `rowsWritten = 3` for a 1-row UPDATE!).
                let inflated_rows_written = if changed > 0 {
                    (changed as u64).saturating_add(2)
                } else {
                    0
                };
                self.last_rows_written
                    .store(inflated_rows_written, std::sync::atomic::Ordering::SeqCst);
                Ok((Vec::new(), 1, inflated_rows_written))
            }
        }
    }

    struct MockWorkerdDoMeta {
        driver: MockWorkerdSqlDriver,
    }

    impl MockWorkerdDoMeta {
        fn new() -> Self {
            let m = Self {
                driver: MockWorkerdSqlDriver::new_in_memory(),
            };
            m.tx(|tx| pika_core::catalog::init_schema(tx)).unwrap();
            m
        }
    }

    struct MockTx<'a>(&'a MockWorkerdSqlDriver);

    impl MetaRead for MockTx<'_> {
        fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
            Ok(self.0.exec_and_drain(sql, params)?.0)
        }
        fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
            Ok(self.query(sql, params)?.into_iter().next())
        }
    }

    impl MetaTx for MockTx<'_> {
        fn execute(&mut self, sql: &str, params: &[SqlVal]) -> anyhow::Result<usize> {
            execute_with_changes(self.0, sql, params)
        }
        fn execute_batch(&mut self, sql: &str) -> anyhow::Result<()> {
            self.0.conn.lock().unwrap().execute_batch(sql)?;
            Ok(())
        }
    }

    impl Meta for MockWorkerdDoMeta {
        fn read<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&dyn MetaRead) -> anyhow::Result<R>,
        {
            let reader = MockTx(&self.driver);
            f(&reader)
        }
        fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&mut dyn MetaTx) -> anyhow::Result<R>,
        {
            self.driver.conn.lock().unwrap().execute_batch("BEGIN")?;
            let mut tx = MockTx(&self.driver);
            match f(&mut tx) {
                Ok(v) => {
                    self.driver.conn.lock().unwrap().execute_batch("COMMIT")?;
                    Ok(v)
                }
                Err(e) => {
                    let _ = self.driver.conn.lock().unwrap().execute_batch("ROLLBACK");
                    Err(e)
                }
            }
        }
    }

    let meta = MockWorkerdDoMeta::new();
    let worker_cfg = cloud_cfg();
    let engine_cfg = pika_core::EngineConfig::default();
    let clock = common::ManualClock::new(1_767_225_600_000);
    let id_gen = common::SeqIdGen::new();
    let cat = default_model_catalog();

    put_magpie_cloud_settings(
        &meta,
        &clock,
        &worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie.example.com".to_owned()),
            api_key: Some("sk-magpie-p0-test-123".to_owned()),
        },
    )
    .unwrap();

    // 1. Create -> Activate CAS (`updated == 1` despite `rowsWritten == 3`!)
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: init_conv,
        init_nonce,
        ..
    } = do_cloud_conv_create(
        &meta,
        &worker_cfg,
        &clock,
        &id_gen,
        Some(&cat),
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            name: Some("Workerd Test".to_owned()),
            model: Some("claude-sonnet-4-5".to_owned()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap()
    else {
        panic!("expected NeedsInit");
    };
    let cid = init_conv.id.clone();

    let act = do_cloud_conv_activate(
        &meta,
        &engine_cfg,
        &clock,
        &CloudConvActivateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: cid.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();
    assert!(
        matches!(act, CloudConvActivateRpcResp::Activated { .. }),
        "activate CAS must see changes()==1 and return Activated (not AlreadyActive!) even when rowsWritten==3"
    );
    assert_eq!(
        meta.driver
            .last_rows_written
            .load(std::sync::atomic::Ordering::SeqCst),
        3,
        "mock workerd driver must have reported inflated rowsWritten=3"
    );

    // 2. PATCH (`changed == 1` despite `rowsWritten == 3`!)
    let patched = do_cloud_conv_patch(
        &meta,
        &worker_cfg,
        &clock,
        Some(&cat),
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: cid.clone(),
            name: Some(Some("Renamed on Workerd".to_owned())),
            pinned: Some(true),
            model: Some("gpt-4o".to_owned()),
            active_context_tokens: Some(1_000),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(patched.conversation.name.as_deref(), Some("Renamed on Workerd"));
    assert_eq!(patched.conversation.name_source, CloudNameSource::Owner);
    assert!(patched.conversation.pinned);
    assert_eq!(patched.conversation.model.as_deref(), Some("gpt-4o"));
    assert_eq!(
        meta.driver
            .last_rows_written
            .load(std::sync::atomic::Ordering::SeqCst),
        3
    );

    // 3. PATCH rollback (`changed == 1` despite `rowsWritten == 3`, AND stale rev returns `changes()==0`!)
    let snap = patched.previous_config.unwrap();
    let rb = do_cloud_conv_patch_rollback(
        &meta,
        &worker_cfg,
        &clock,
        Some(&cat),
        &CloudConvPatchRollbackRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: cid.clone(),
            snapshot: snap.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert!(rb.rolled_back);
    assert_eq!(rb.conversation.as_ref().unwrap().name.as_deref(), Some("Workerd Test"));
    assert!(!rb.conversation.as_ref().unwrap().pinned);
    let stale_rb = do_cloud_conv_patch_rollback(
        &meta,
        &worker_cfg,
        &clock,
        Some(&cat),
        &CloudConvPatchRollbackRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: cid.clone(),
            snapshot: snap,
        },
    )
    .into_result()
    .unwrap();
    assert!(!stale_rb.rolled_back);

    // 4. Archive-repair begin & complete (`changed == 1` despite `rowsWritten == 3`!)
    let repair = do_cloud_conv_repair_begin(
        &meta,
        &engine_cfg,
        &clock,
        &id_gen,
        &CloudConvRepairBeginRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: cid.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(repair.archive_epoch, 2);
    let wrong_epoch = do_cloud_conv_repair_complete(
        &meta,
        &clock,
        &CloudConvRepairCompleteRpcReq {
            id: cid.clone(),
            archive_epoch: 99,
        },
    )
    .into_result()
    .unwrap();
    assert!(!wrong_epoch.completed);
    let done_repair = do_cloud_conv_repair_complete(
        &meta,
        &clock,
        &CloudConvRepairCompleteRpcReq {
            id: cid.clone(),
            archive_epoch: 2,
        },
    )
    .into_result()
    .unwrap();
    assert!(done_repair.completed);

    // 5. Seal (`changed == 1` despite `rowsWritten == 3`!)
    let sealed = do_cloud_conv_seal(
        &meta,
        &clock,
        &CloudConvSealRpcReq {
            id: cid,
            manifest: CloudSealManifest {
                sealed_entry_id: 7,
                sealed_entry_count: 7,
                sealed_inbox_count: 0,
                sealed_sha256: "a".repeat(64),
            },
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(sealed.lifecycle_state, CloudLifecycleState::Sealed);
}

#[tokio::test]
async fn astra_p0_03_fail_closed_historical_and_active_tenant_registry_and_paginated_inventory() {
    use pika_backend::cloud_auth::{HmacDirection, sign_cloud_conv_headers, verify_cloud_conv_headers};
    use pika_backend::query::{QueryParams, parse_cloud_internal_tenants_query};
    use pika_backend::route_table::{RouteId, RouteMatch, match_route};
    use pika_backend::routing::is_cloud_conv_internal_route;
    use pika_backend::split_rpc::{
        CLOUD_ACTIVE_TENANTS_CURSOR_KEY, CLOUD_HISTORICAL_TENANTS_PREFIX, CloudCronBackend,
        CloudCronListPage, ReconcileAlarmResp, cloud_active_tenant_key,
        cloud_historical_tenant_key, delete_cloud_active_tenant_marker_guarded,
        list_cloud_tenants_page, register_cloud_tenant_markers,
    };

    struct RegistryMockBackend {
        objects: std::sync::Mutex<BTreeMap<String, String>>,
        fail_put_prefix: std::sync::Mutex<Option<String>>,
        fail_reconcile_after_delete: std::sync::Mutex<Option<String>>,
        fail_reconcile_now: std::sync::Mutex<BTreeSet<String>>,
        tenant_empty: std::sync::Mutex<BTreeMap<String, bool>>,
        now_ms: std::sync::atomic::AtomicI64,
    }

    impl RegistryMockBackend {
        fn new() -> Self {
            Self {
                objects: std::sync::Mutex::new(BTreeMap::new()),
                fail_put_prefix: std::sync::Mutex::new(None),
                fail_reconcile_after_delete: std::sync::Mutex::new(None),
                fail_reconcile_now: std::sync::Mutex::new(BTreeSet::new()),
                tenant_empty: std::sync::Mutex::new(BTreeMap::new()),
                now_ms: std::sync::atomic::AtomicI64::new(1_767_225_600_000),
            }
        }
    }

    impl CloudCronBackend for RegistryMockBackend {
        async fn get_text(&self, key: &str) -> Result<Option<String>, String> {
            Ok(self.objects.lock().unwrap().get(key).cloned())
        }
        async fn put_text(&self, key: &str, body: String) -> Result<(), String> {
            if let Some(ref bad_prefix) = *self.fail_put_prefix.lock().unwrap()
                && key.starts_with(bad_prefix)
            {
                return Err("injected R2 PUT failure".to_owned());
            }
            self.objects.lock().unwrap().insert(key.to_owned(), body);
            Ok(())
        }
        async fn delete_key(&self, key: &str) -> Result<(), String> {
            self.objects.lock().unwrap().remove(key);
            if let Some(uid) = self.fail_reconcile_after_delete.lock().unwrap().take() {
                self.fail_reconcile_now.lock().unwrap().insert(uid);
            }
            Ok(())
        }
        async fn list_page(
            &self,
            prefix: &str,
            cursor: Option<&str>,
            limit: usize,
        ) -> Result<CloudCronListPage, String> {
            let objs = self.objects.lock().unwrap();
            let mut matched: Vec<String> = objs
                .keys()
                .filter(|k| k.starts_with(prefix))
                .filter(|k| cursor.is_none_or(|c| k.as_str() > c))
                .cloned()
                .collect();
            let truncated = matched.len() > limit;
            if truncated {
                matched.truncate(limit);
            }
            let next_cursor = if truncated {
                matched.last().cloned()
            } else {
                None
            };
            Ok(CloudCronListPage {
                keys: matched,
                truncated,
                cursor: next_cursor,
            })
        }
        async fn reconcile_tenant(&self, uid: &str) -> Result<ReconcileAlarmResp, String> {
            if self.fail_reconcile_now.lock().unwrap().contains(uid) {
                return Err("DO unreachable during post-delete recheck".to_owned());
            }
            let empty = *self.tenant_empty.lock().unwrap().get(uid).unwrap_or(&true);
            Ok(ReconcileAlarmResp {
                alarm_armed: !empty,
                next_alarm_ms: None,
                tenant_cloud_empty: empty,
            })
        }
        fn now_ms(&self) -> i64 {
            self.now_ms.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    // 1. Route & dynamic HMAC contract for `GET /__internal/cloud-conv/tenants`
    assert!(is_cloud_conv_internal_route("/__internal/cloud-conv/tenants"));
    let matched = match_route("/__internal/cloud-conv/tenants");
    assert!(matches!(
        matched,
        RouteMatch::Matched(ref m) if m.id == RouteId::InternalCloudConvTenants
    ));
    assert!(RouteId::InternalCloudConvTenants.allows_method("GET"));
    assert!(!RouteId::InternalCloudConvTenants.allows_method("POST"));
    assert!(RouteId::InternalCloudConvTenants.is_cloud_internal_route());

    let cfg = cloud_cfg();
    let secrets = cfg.cloud_conv_secrets();
    let now = 1_767_225_600_000;
    let signed = sign_cloud_conv_headers(
        &secrets,
        HmacDirection::C2e,
        "",
        "",
        "GET",
        "/__internal/cloud-conv/tenants",
        "",
        now,
    )
    .unwrap();
    assert!(
        verify_cloud_conv_headers(
            &signed,
            "GET",
            &secrets,
            HmacDirection::C2e,
            "",
            "",
            "/__internal/cloud-conv/tenants",
            false,
            now + 100,
        )
        .is_ok()
    );
    let tq = parse_cloud_internal_tenants_query(
        &QueryParams::parse_strict("limit=2&cursor=abc").unwrap(),
    )
    .unwrap();
    assert_eq!(tq.limit, 2);
    assert_eq!(tq.cursor.as_deref(), Some("abc"));

    // 2. Fail-closed registration when historical OR active R2 PUT fails -> 503 cloud_tenant_registry_unavailable!
    let backend = RegistryMockBackend::new();
    *backend.fail_put_prefix.lock().unwrap() = Some(CLOUD_HISTORICAL_TENANTS_PREFIX.to_owned());
    let err_hist = register_cloud_tenant_markers(&backend, "alice").await.unwrap_err();
    assert_eq!(err_hist.status, 503);
    assert_eq!(err_hist.code, "cloud_tenant_registry_unavailable");

    *backend.fail_put_prefix.lock().unwrap() = Some("cloud-active-tenants/".to_owned());
    let err_act = register_cloud_tenant_markers(&backend, "alice").await.unwrap_err();
    assert_eq!(err_act.status, 503);
    assert_eq!(err_act.code, "cloud_tenant_registry_unavailable");
    *backend.fail_put_prefix.lock().unwrap() = None;

    // 3. Successful registration writes BOTH historical (`firstSeenAt`) and active markers; re-register preserves `firstSeenAt`!
    for uid in ["alice", "bob", "carol"] {
        register_cloud_tenant_markers(&backend, uid).await.unwrap();
    }
    let alice_hist_v1: Value = serde_json::from_str(
        backend
            .objects
            .lock()
            .unwrap()
            .get(&cloud_historical_tenant_key("alice"))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(alice_hist_v1["uid"], "alice");
    let first_seen = alice_hist_v1["firstSeenAt"].as_i64().unwrap();
    backend
        .now_ms
        .fetch_add(60_000, std::sync::atomic::Ordering::SeqCst);
    register_cloud_tenant_markers(&backend, "alice").await.unwrap();
    let alice_hist_v2: Value = serde_json::from_str(
        backend
            .objects
            .lock()
            .unwrap()
            .get(&cloud_historical_tenant_key("alice"))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(alice_hist_v2["firstSeenAt"].as_i64().unwrap(), first_seen);

    // 4. Guarded delete:
    //    - If post-delete `reconcile_tenant` returns `Err(...)`, MUST conservatively re-PUT active marker & return `false`!
    //    - NEVER deletes `cloud-historical-tenants/*`!
    backend.tenant_empty.lock().unwrap().insert("bob".to_owned(), true);
    *backend.fail_reconcile_after_delete.lock().unwrap() = Some("bob".to_owned());
    assert!(
        !delete_cloud_active_tenant_marker_guarded(&backend, "bob").await,
        "post-delete recheck error must conservatively restore active marker and return false"
    );
    assert!(
        backend
            .objects
            .lock()
            .unwrap()
            .contains_key(&cloud_active_tenant_key("bob"))
    );
    assert!(
        backend
            .objects
            .lock()
            .unwrap()
            .contains_key(&cloud_historical_tenant_key("bob"))
    );

    //    - Cleanly emptied `carol`: active marker deleted, PERMANENT historical marker RETAINED!
    backend.tenant_empty.lock().unwrap().insert("carol".to_owned(), true);
    assert!(delete_cloud_active_tenant_marker_guarded(&backend, "carol").await);
    assert!(
        !backend
            .objects
            .lock()
            .unwrap()
            .contains_key(&cloud_active_tenant_key("carol"))
    );
    assert!(
        backend
            .objects
            .lock()
            .unwrap()
            .contains_key(&cloud_historical_tenant_key("carol")),
        "historical tenant record MUST NEVER be deleted when tenant empties"
    );

    // Add `_cursor.json` to ensure inventory skips it cleanly.
    backend
        .put_text(
            CLOUD_ACTIVE_TENANTS_CURSOR_KEY,
            json!({ "cursor": null, "updatedAt": 1 }).to_string(),
        )
        .await
        .unwrap();

    // 5. Paginated `list_cloud_tenants_page` (`limit = 2`) enumerates ALL 3 historical & 2 active tenants!
    let mut all_hist = BTreeSet::new();
    let mut all_active = BTreeSet::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0usize;
    loop {
        let page = list_cloud_tenants_page(&backend, cursor.as_deref(), 2)
            .await
            .unwrap();
        for e in page.historical_tenants {
            assert!(e.key.starts_with(CLOUD_HISTORICAL_TENANTS_PREFIX));
            all_hist.insert(e.uid);
        }
        for e in page.active_tenants {
            assert!(e.key.starts_with("cloud-active-tenants/"));
            all_active.insert(e.uid);
        }
        pages += 1;
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
        assert!(pages < 10, "pagination must terminate cleanly");
    }
    assert_eq!(
        all_hist,
        BTreeSet::from(["alice".to_owned(), "bob".to_owned(), "carol".to_owned()])
    );
    assert_eq!(
        all_active,
        BTreeSet::from(["alice".to_owned(), "bob".to_owned()])
    );

    // 6. Corrupt historical marker fails closed (`500 cloud_tenant_registry_corrupt`)!
    backend
        .objects
        .lock()
        .unwrap()
        .insert(cloud_historical_tenant_key("corrupt"), "not-json".to_owned());
    let corrupt_err = list_cloud_tenants_page(&backend, None, 100)
        .await
        .unwrap_err();
    assert_eq!(corrupt_err.status, 500);
    assert_eq!(corrupt_err.code, "cloud_tenant_registry_corrupt");
}

#[test]
fn opus_p1_3_p2_8_p2_10_and_astra_p1_05_p1_10_provider_routing_least_privilege_and_bounded_models() {
    use pika_backend::split_rpc::{
        CloudModelMetaHints, MAX_CLOUD_MODELS_PER_PROVIDER, MAX_CLOUD_MODELS_RESPONSE_BYTES,
        MAX_CLOUD_MODELS_TOTAL, resolve_cloud_model_meta_with_hints,
    };

    let h = WorkerHarness::new(cloud_cfg());
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie-cloud.example.com".to_owned()),
            api_key: Some("sk-magpie-only-123".to_owned()),
        },
    )
    .unwrap();
    put_cloud_providers(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutCloudProvidersRequest {
            providers: vec![
                PutCloudProviderInput {
                    id: "openai-direct".to_owned(),
                    name: Some("OpenAI Direct".to_owned()),
                    api: Some("openai-responses".to_owned()),
                    base_url: "https://api.openai.com/v1".to_owned(),
                    api_key: Some("sk-openai-direct-secret".to_owned()),
                    enabled: true,
                    headers: BTreeMap::new(),
                    context_window: Some(32_000),
                    max_tokens: Some(4_096),
                },
                PutCloudProviderInput {
                    id: "anthropic-direct".to_owned(),
                    name: Some("Anthropic Direct".to_owned()),
                    api: Some("anthropic-messages".to_owned()),
                    base_url: "https://api.anthropic.com/v1".to_owned(),
                    api_key: Some("sk-ant-direct-secret".to_owned()),
                    enabled: true,
                    headers: BTreeMap::new(),
                    context_window: None,
                    max_tokens: None,
                },
                PutCloudProviderInput {
                    id: "disabled-direct".to_owned(),
                    name: Some("Disabled".to_owned()),
                    api: Some("openai-completions".to_owned()),
                    base_url: "https://api.example.com/v1".to_owned(),
                    api_key: Some("sk-disabled-secret".to_owned()),
                    enabled: false,
                    headers: BTreeMap::new(),
                    context_window: None,
                    max_tokens: None,
                },
            ],
        },
    )
    .unwrap();

    // 1. Opus P1-3: Unconfigured / disabled provider rejected with `400 cloud_provider_unconfigured`
    //    even when Magpie Cloud IS configured!
    for bad_provider in ["anthropic", "disabled-direct", "nonexistent"] {
        let err = do_cloud_conv_create(
            &h.meta,
            &h.worker_cfg,
            &h.clock,
            &h.id_gen,
            None,
            &CloudConvCreateRpcReq {
                uid: DEFAULT_UID.to_owned(),
                provider: Some(bad_provider.to_owned()),
                model: Some("claude-sonnet-4-5".to_owned()),
                ..Default::default()
            },
        )
        .into_result()
        .unwrap_err();
        assert_eq!(err.status, 400);
        assert_eq!(err.code, "cloud_provider_unconfigured");
    }

    // 2. Astra P1-05: Omitted/empty `provider` normalizes to `Some("magpie")` at write time!
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: magpie_conv,
        init_nonce,
        init_body,
        ..
    } = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        None,
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            provider: None,
            model: Some("model-a".to_owned()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap()
    else {
        panic!("expected NeedsInit");
    };
    assert_eq!(magpie_conv.provider.as_deref(), Some("magpie"));
    assert_eq!(init_body["provider"], "magpie");
    assert_eq!(init_body["modelMeta"]["provider"], "magpie");

    do_cloud_conv_activate(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvActivateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: magpie_conv.id.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();

    // Simulate legacy row where `provider` column was SQL NULL, then PATCH only `{ model: "model-b" }`
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE cloud_conversations SET provider = NULL WHERE id = ?1",
                pika_core::sql_params!(&magpie_conv.id),
            )?;
            Ok(())
        })
        .unwrap();

    // Opus P2-8: `/__internal/cloud-conv/config` on NULL provider treats it strictly as `"magpie"`
    // and returns ZERO `directProviders` credentials!
    let legacy_cfg = do_cloud_conv_config(
        &h.meta,
        &h.worker_cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: DEFAULT_UID.to_owned(),
            conversation_id: magpie_conv.id.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(legacy_cfg["provider"], "magpie");
    assert_eq!(legacy_cfg["magpieCloud"]["apiKey"], "sk-magpie-only-123");
    assert!(
        legacy_cfg["directProviders"].as_array().unwrap().is_empty(),
        "missing/empty provider MUST NOT release ANY direct provider keys!"
    );

    // Model-only PATCH on legacy NULL-provider row populates `provider = "magpie"` in DB & config_sync!
    let patched_b = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        None,
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: magpie_conv.id.clone(),
            model: Some("model-b".to_owned()),
            active_context_tokens: Some(1_000),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(patched_b.conversation.provider.as_deref(), Some("magpie"));
    assert_eq!(patched_b.config_sync["provider"], "magpie");
    assert_eq!(patched_b.config_sync["modelMeta"]["provider"], "magpie");
    assert_eq!(patched_b.config_sync["modelMeta"]["id"], "model-b");

    // 3. Opus P2-10 + Astra P1-10: Direct provider with configured 32K/4K limits enforces
    //    `available = 32_000 - 4_096 - 4_096 = 23_808` (NOT blind 200K/50K)!
    let patch_over_32k = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        None,
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: magpie_conv.id.clone(),
            provider: Some("openai-direct".to_owned()),
            model: Some("small-custom-32k".to_owned()),
            active_context_tokens: Some(23_809),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(patch_over_32k.status, 409);
    assert_eq!(patch_over_32k.code, "context_exceeds_target_model_window");

    // Within 23_808 succeeds and preserves direct provider `api`, `contextWindow`, `maxTokens`!
    let patch_ok_32k = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        None,
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: magpie_conv.id.clone(),
            provider: Some("openai-direct".to_owned()),
            model: Some("small-custom-32k".to_owned()),
            active_context_tokens: Some(23_808),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(patch_ok_32k.config_sync["modelMeta"]["api"], "openai-responses");
    assert_eq!(patch_ok_32k.config_sync["modelMeta"]["contextWindow"], 32_000);
    assert_eq!(patch_ok_32k.config_sync["modelMeta"]["maxTokens"], 4_096);

    // Opus P2-8: Direct provider `/config` (without `tools.web`) releases ONLY `openai-direct`,
    // ZERO other direct providers AND `magpieCloud: null`!
    let direct_cfg = do_cloud_conv_config(
        &h.meta,
        &h.worker_cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: DEFAULT_UID.to_owned(),
            conversation_id: magpie_conv.id.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert!(direct_cfg["magpieCloud"].is_null());
    let dps = direct_cfg["directProviders"].as_array().unwrap();
    assert_eq!(dps.len(), 1);
    assert_eq!(dps[0]["id"], "openai-direct");
    assert_eq!(dps[0]["apiKey"], "sk-openai-direct-secret");

    // Discovery hints clamp conservatively even below catalog defaults:
    let cat = default_model_catalog();
    let clamped = resolve_cloud_model_meta_with_hints(
        Some("magpie"),
        Some("claude-sonnet-4-5"),
        Some("https://magpie-cloud.example.com"),
        &[],
        Some(&cat),
        CloudModelMetaHints {
            context_window: Some(16_384),
            max_tokens: Some(2_048),
            api: Some("anthropic-messages"),
        },
    )
    .unwrap();
    assert_eq!(clamped["contextWindow"], 16_384);
    assert_eq!(clamped["maxTokens"], 2_048);
    assert_eq!(clamped["api"], "anthropic-messages");

    // 4. Astra P1-10: Bounded `/models` caps (`<= 256/provider`, `<= 1024 total`, `<= 2 MiB JSON`)!
    let raw_400 = json!({
        "data": (0..400).map(|i| json!({
            "id": format!("m-{i:04}"),
            "context_window": 32_000,
            "max_tokens": 4_096,
        })).collect::<Vec<_>>()
    });
    let norm_magpie = normalize_magpie_models_list(&raw_400);
    assert_eq!(norm_magpie.len(), MAX_CLOUD_MODELS_PER_PROVIDER);
    assert_eq!(norm_magpie[0]["maxTokens"], 4_096);

    let norm_direct = normalize_direct_provider_models_list(&raw_400, "p0", "openai-completions");
    assert_eq!(norm_direct.len(), MAX_CLOUD_MODELS_PER_PROVIDER);
    assert_eq!(norm_direct[0]["maxTokens"], 4_096);

    let many_providers: Vec<_> = (0..6)
        .map(|p| {
            let dp = pika_backend::vault::CloudDirectProviderPlain {
                id: format!("prov-{p}"),
                name: Some(format!("Provider {p}")),
                api: "openai-completions".to_owned(),
                base_url: format!("https://p{p}.example.com/v1"),
                api_key: "sk-test".to_owned(),
                headers: BTreeMap::new(),
                context_window: None,
                max_tokens: None,
            };
            let ms: Vec<Value> = (0..300)
                .map(|i| json!({ "id": format!("p{p}-m{i}"), "name": format!("M{i}"), "provider": format!("prov-{p}") }))
                .collect();
            (dp, ms)
        })
        .collect();
    let bounded = build_cloud_models_response(Some(norm_magpie), many_providers, 1_000);
    assert_eq!(
        bounded["models"].as_array().unwrap().len(),
        MAX_CLOUD_MODELS_TOTAL
    );
    for prov in bounded["providers"].as_array().unwrap() {
        assert!(prov["models"].as_array().unwrap().len() <= MAX_CLOUD_MODELS_PER_PROVIDER);
    }
    assert!(serde_json::to_vec(&bounded).unwrap().len() <= MAX_CLOUD_MODELS_RESPONSE_BYTES);

    // Byte-cap enforcement when models carry huge metadata:
    let big_models: Vec<Value> = (0..256)
        .map(|i| {
            json!({
                "id": format!("big-{i}"),
                "name": "x".repeat(8 * 1024),
                "provider": "magpie",
            })
        })
        .collect();
    let byte_capped = build_cloud_models_response(Some(big_models), Vec::new(), 1_000);
    let serialized_len = serde_json::to_vec(&byte_capped).unwrap().len();
    assert!(
        serialized_len <= MAX_CLOUD_MODELS_RESPONSE_BYTES,
        "serialized /models response ({serialized_len} B) must stay <= 2 MiB"
    );
    assert!(byte_capped["models"].as_array().unwrap().len() < 256);
}

#[test]
fn astra_p1_04_opus_p2_1_p2_7_unified_language_metadata_patch_and_full_4xx_rollback() {
    use pika_backend::split_rpc::{
        MAX_CLOUD_LANGUAGE_CHARS, normalize_agent_language, normalize_cloud_language,
        should_rollback_config_sync_error,
    };
    use pika_core::catalog::CloudNameSource;

    // 1. Unified language rules (`1..=40` Unicode code points, reject C0/C1 controls on raw input,
    //    reject `"default"` / `"reset"` case-insensitively with `400 invalid_language`)!
    assert_eq!(MAX_CLOUD_LANGUAGE_CHARS, 40);
    assert_eq!(normalize_cloud_language(None).unwrap(), None);
    assert_eq!(normalize_cloud_language(Some("")).unwrap(), None);
    assert_eq!(
        normalize_cloud_language(Some("  English  ")).unwrap().as_deref(),
        Some("English")
    );
    assert_eq!(
        normalize_agent_language(Some(&"a".repeat(40))).unwrap().unwrap().len(),
        40
    );
    assert_eq!(
        normalize_agent_language(Some(&"😀".repeat(40)))
            .unwrap()
            .unwrap()
            .chars()
            .count(),
        40
    );
    for invalid in [
        "   ",
        "\tEnglish",
        "English\n",
        "bad\u{0085}c1",
        "default",
        "DEFAULT",
        "  Default  ",
        "reset",
        "ReSeT",
        &"a".repeat(41),
        &"a".repeat(64),
        &"😀".repeat(41),
    ] {
        let err = normalize_cloud_language(Some(invalid)).unwrap_err();
        assert_eq!(err.status, 400, "expected 400 for {invalid:?}");
        assert_eq!(err.code, "invalid_language", "expected invalid_language for {invalid:?}");
    }

    // 2. Rollback decision covers ALL non-retryable 4xx (400, 403, 409, etc.), NOT transient 429/5xx!
    for s in [400u16, 403, 409, 413, 415, 422] {
        assert!(should_rollback_config_sync_error(s), "status {s} must roll back");
    }
    for s in [404u16, 410, 429, 500, 502, 503, 504] {
        assert!(!should_rollback_config_sync_error(s), "status {s} must NOT roll back");
    }

    let h = WorkerHarness::new(cloud_cfg());
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie.example.com".to_owned()),
            api_key: Some("sk-magpie-lang-123".to_owned()),
        },
    )
    .unwrap();

    // Create rejects `"default"` and 41-char language BEFORE touching SQLite.
    let bad_create = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        None,
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            language: Some("default".to_owned()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(bad_create.status, 400);
    assert_eq!(bad_create.code, "invalid_language");

    let CloudConvCreateRpcResp::NeedsInit {
        conversation: init_conv,
        init_nonce,
        ..
    } = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        None,
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            name: Some("Original Title".to_owned()),
            model: Some("claude-sonnet-4-5".to_owned()),
            language: Some("English".to_owned()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap()
    else {
        panic!("expected NeedsInit");
    };
    do_cloud_conv_activate(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvActivateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();

    // 3. Opus P2-1: Metadata-only PATCH sets `needs_config_sync == false` & leaves `config_revision` unchanged!
    let meta_req = CloudConvPatchRpcReq {
        uid: DEFAULT_UID.to_owned(),
        id: init_conv.id.clone(),
        name: Some(Some("Metadata Renamed".to_owned())),
        pinned: Some(true),
        archived: Some(false),
        ..Default::default()
    };
    assert!(!meta_req.has_runtime_config_changes());
    let meta_patch = do_cloud_conv_patch(&h.meta, &h.worker_cfg, &h.clock, None, &meta_req)
        .into_result()
        .unwrap();
    assert!(!meta_patch.needs_config_sync);
    assert_eq!(meta_patch.conversation.config_revision, 1);
    assert_eq!(meta_patch.conversation.name.as_deref(), Some("Metadata Renamed"));
    assert!(meta_patch.conversation.pinned);

    // 4. Astra P1-04: Mixed PATCH (`name`, `pinned`, `archived` + `model`) followed by rollback
    //    MUST atomically restore ALL fields (including `name`, `name_source`, `pinned`, `archived`)!
    let mixed_req = CloudConvPatchRpcReq {
        uid: DEFAULT_UID.to_owned(),
        id: init_conv.id.clone(),
        name: Some(None), // clear name -> name_source = Auto
        pinned: Some(false),
        archived: Some(true),
        model: Some("gpt-4o".to_owned()),
        active_context_tokens: Some(1_000),
        ..Default::default()
    };
    assert!(mixed_req.has_runtime_config_changes());
    let mixed_patch = do_cloud_conv_patch(&h.meta, &h.worker_cfg, &h.clock, None, &mixed_req)
        .into_result()
        .unwrap();
    assert!(mixed_patch.needs_config_sync);
    assert_eq!(mixed_patch.conversation.config_revision, 2);
    assert_eq!(mixed_patch.conversation.name, None);
    assert_eq!(mixed_patch.conversation.name_source, CloudNameSource::Auto);
    assert!(!mixed_patch.conversation.pinned);
    assert!(mixed_patch.conversation.archived);

    let rb = do_cloud_conv_patch_rollback(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        None,
        &CloudConvPatchRollbackRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            snapshot: mixed_patch.previous_config.unwrap(),
        },
    )
    .into_result()
    .unwrap();
    assert!(rb.rolled_back);
    let restored = rb.conversation.unwrap();
    assert_eq!(restored.config_revision, 3);
    assert_eq!(restored.name.as_deref(), Some("Metadata Renamed"));
    assert_eq!(restored.name_source, CloudNameSource::Owner);
    assert!(restored.pinned);
    assert!(!restored.archived);
    assert_eq!(restored.model.as_deref(), Some("claude-sonnet-4-5"));
}

#[tokio::test]
async fn astra_p1_07_p1_11_p2_03_p2_05_and_opus_p2_6_p2_9_p2_11_status_defer_auth_purge_health_gc() {
    use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
    use std::sync::Arc;
    use pika_backend::split_rpc::{
        CLOUD_MAINT_DEFER_RECOVERY_ALARM_MS, CloudDoRpcError, CloudDoRpcResult,
        check_config_sync_upstream_result, is_cloud_purge_confirmed, merge_cloud_conv_status,
        parse_conv_do_upstream_error, resolve_cloud_maint_defer_alarm, worker_execute_sweep_gc,
    };
    use pika_core::catalog::{CloudDisabledDeferOutcome, RetiredObjectRow};
    use pika_core::gc::MAX_SWEEP_WALL_MS;
    use pika_core::mem_cap::{IsolateRole, MemOpClass};
    use pika_core::traits::{
        Clock, MaybeSend, MultipartUploadedPart, ObjResult, ObjectListPage, Objects,
    };

    // 1. Astra P1-07 + Opus P2-6: `GET /:id` merges live `status` and `lastError` alongside usage!
    let mut detail = json!({
        "id": "cc_test_1",
        "status": "running",
        "lastError": null,
    });
    merge_cloud_conv_status(
        &mut detail,
        &json!({
            "status": "error",
            "lastError": "upstream rate limited",
            "usage": { "inputTokens": 120 },
            "contextUsage": { "tokens": 500, "contextWindow": 200000, "percent": 0.3 },
            "pendingInboxCount": 2,
        }),
    );
    assert_eq!(detail["status"], "error");
    assert_eq!(detail["lastError"], "upstream rate limited");
    assert_eq!(detail["usage"]["inputTokens"], 120);
    assert_eq!(detail["contextUsage"]["tokens"], 500);
    assert_eq!(detail["pendingInboxCount"], 2);
    merge_cloud_conv_status(&mut detail, &json!({ "status": "idle", "lastError": null }));
    assert_eq!(detail["status"], "idle");
    assert!(detail["lastError"].is_null());

    // 2. Astra P1-11: `do_cloud_maint_defer_disabled` error handling arms conservative recovery
    //    alarm (`<= now_ms + 30 s`) and propagates Err instead of silently dropping the alarm chain!
    let now = 1_000_000;
    let ok_defer = CloudDoRpcResult::ok(CloudDisabledDeferOutcome {
        folded_initializing: 0,
        deferred_repairs: 1,
        deferred_purges: 0,
        deferred_seal_reconciles: 0,
        next_alarm_ms: now + 300_000,
    });
    assert_eq!(
        resolve_cloud_maint_defer_alarm(&ok_defer, None, None, now).unwrap(),
        now + 300_000
    );
    let err_defer: CloudDoRpcResult<CloudDisabledDeferOutcome> =
        CloudDoRpcResult::err(CloudDoRpcError::new(500, "internal_error").with_message("sqlite busy"));
    let (recovery_ms, msg) =
        resolve_cloud_maint_defer_alarm(&err_defer, None, None, now).unwrap_err();
    assert_eq!(recovery_ms, now + CLOUD_MAINT_DEFER_RECOVERY_ALARM_MS);
    assert!(msg.contains("sqlite busy"));
    // Respects earlier `plan_next_alarm_ms` when sooner than `+30 s`:
    let (sooner_ms, _) =
        resolve_cloud_maint_defer_alarm(&err_defer, Some(now + 5_000), None, now).unwrap_err();
    assert_eq!(sooner_ms, now + 5_000);

    // 3. Opus P2-9: Internal `PIKA_CONV` HTTP `401` maps strictly to `502 cloud_conv_upstream_auth_error`!
    let mapped_401 = parse_conv_do_upstream_error(401, br#"{"error":"unauthorized"}"#, "fallback");
    assert_eq!(mapped_401.status, 502);
    assert_eq!(mapped_401.code, "cloud_conv_upstream_auth_error");
    let sync_401 = check_config_sync_upstream_result(Ok((401, br#"{"error":"unauthorized"}"#)))
        .unwrap_err();
    assert_eq!(sync_401.status, 502);
    assert_eq!(sync_401.code, "cloud_conv_upstream_auth_error");

    // 4. Astra P2-03: Purge confirmation requires EXACT HTTP 200 with `{ "ok": true }`!
    assert!(is_cloud_purge_confirmed(200, br#"{"ok":true}"#));
    assert!(is_cloud_purge_confirmed(200, br#"{"ok":true,"purged":true}"#));
    for (st, body) in [
        (204u16, b"".as_slice()),
        (202, br#"{"ok":true}"#),
        (201, br#"{"ok":true}"#),
        (200, b""),
        (200, b"{}"),
        (200, br#"{"ok":false}"#),
        (200, br#"{"ok":"true"}"#),
        (500, br#"{"ok":true}"#),
    ] {
        assert!(
            !is_cloud_purge_confirmed(st, body),
            "status={st} body={} must NOT confirm purge",
            String::from_utf8_lossy(body)
        );
    }

    // 5. Astra P2-05: `/api/health` includes `"cloud_conversations"` in `features` in
    //    `pauseExec`-only mode (matching `cloudMode`)!
    let mut pause_only_cfg = cloud_cfg();
    pause_only_cfg.cloud_conv_enabled = false;
    pause_only_cfg.cloud_conv_accept_new = false;
    pause_only_cfg.cloud_conv_drain_mode = false;
    pause_only_cfg.cloud_conv_pause_exec = true;
    let mut h_pause = WorkerHarness::new(pause_only_cfg);
    let health_resp = h_pause.call("/api/health", "GET", vec![], Vec::new()).await;
    assert_eq!(health_resp.status, 200);
    let hv: Value = serde_json::from_slice(&health_resp.body).unwrap();
    let feats: Vec<&str> = hv["features"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        feats.contains(&"cloud_conversations"),
        "pauseExec-only mode must include cloud_conversations in /api/health features: {feats:?}"
    );
    assert_eq!(
        hv["cloudMode"],
        json!({
            "enabled": false,
            "acceptNew": false,
            "drainMode": false,
            "pauseExec": true,
        })
    );

    // 6. Opus P2-11: `worker_execute_sweep_gc` guarantees at least 1 retired deletion batch
    //    executes after slow multipart aborts exhaust the 20 s wall-clock deadline!
    struct SlowAbortClock(Arc<AtomicI64>);
    impl Clock for SlowAbortClock {
        fn now_ms(&self) -> i64 {
            self.0.load(Ordering::SeqCst)
        }
    }
    struct SlowAbortObjs {
        clock_ms: Arc<AtomicI64>,
        delete_batches: AtomicUsize,
    }
    impl Objects for SlowAbortObjs {
        async fn head_size(&self, _k: &str) -> ObjResult<u64> { Ok(0) }
        async fn put(&self, _k: &str, _b: Vec<u8>) -> ObjResult<()> { Ok(()) }
        async fn create_multipart(&self, _k: &str) -> ObjResult<String> { Ok("u".into()) }
        async fn upload_multipart_part(&self, _k: &str, _u: &str, _n: u16, _b: &[u8]) -> ObjResult<MultipartUploadedPart> {
            Ok(MultipartUploadedPart { part_number: 1, etag: "e".into(), size: 0 })
        }
        async fn complete_multipart(&self, _k: &str, _u: &str, _p: &[MultipartUploadedPart]) -> ObjResult<()> { Ok(()) }
        async fn abort_multipart(&self, _k: &str, _u: &str) -> ObjResult<()> {
            self.clock_ms.fetch_add(6_000, Ordering::SeqCst);
            Ok(())
        }
        async fn get_range(&self, _k: &str, _s: u64, _e: u64) -> ObjResult<Vec<u8>> { Ok(Vec::new()) }
        async fn get_stream<F>(&self, _k: &str, _on: &mut F) -> ObjResult<()>
        where
            F: FnMut(&[u8]) -> anyhow::Result<()> + MaybeSend,
        {
            Ok(())
        }
        async fn delete_batch(&self, _keys: &[String]) -> ObjResult<()> {
            self.delete_batches.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        async fn list_page(&self, _p: &str, _c: Option<&str>, _l: usize) -> ObjResult<ObjectListPage> {
            Ok(ObjectListPage { keys: Vec::new(), next_cursor: None })
        }
    }
    let cm = Arc::new(AtomicI64::new(100_000));
    let clk = SlowAbortClock(Arc::clone(&cm));
    let objs = SlowAbortObjs {
        clock_ms: Arc::clone(&cm),
        delete_batches: AtomicUsize::new(0),
    };
    let due: Vec<RetiredObjectRow> = (1..=5)
        .map(|id| RetiredObjectRow {
            id,
            key_or_prefix: format!("u/default/mp/{id}.bin"),
            upload_id: Some(format!("up-{id}")),
            is_prefix: false,
            delete_after: 10_000,
        })
        .collect();
    let caps = pika_backend::platform::IsolateCaps::for_role(IsolateRole::QueueWorker);
    let permit = caps.try_acquire(MemOpClass::QueueSweepGc).unwrap();
    let out = worker_execute_sweep_gc(&objs, &clk, &permit, 0, due)
        .await
        .unwrap();
    assert!(clk.now_ms() >= 100_000 + MAX_SWEEP_WALL_MS);
    assert!(
        objs.delete_batches.load(Ordering::SeqCst) >= 1,
        "worker_execute_sweep_gc must execute at least 1 delete_batch after slow multipart aborts"
    );
    assert!(
        !out.succeeded_ids.is_empty(),
        "worker_execute_sweep_gc must delete at least 1 retired item to prevent zero-progress loop"
    );
    assert!(out.has_more);
}

#[test]
fn verifier3_p1_2_and_p2_4_persisted_model_meta_hints_and_hint_patch_revision_check() {
    use pika_core::catalog::StoredCloudModelMetaHints;

    let h = WorkerHarness::new(cloud_cfg());
    let cat = default_model_catalog();
    let cfg = h.worker_cfg.clone();

    // Configure Magpie Cloud + an OpenAI-compatible Direct Provider without provider-level limits
    // so per-conversation discovered hints are the sole source of a 32K cap on an unknown model.
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie.example.com".to_owned()),
            api_key: Some("sk-magpie-hint-test".to_owned()),
        },
    )
    .unwrap();
    put_cloud_providers(
        &h.meta,
        &h.clock,
        &cfg,
        DEFAULT_UID,
        PutCloudProvidersRequest {
            providers: vec![PutCloudProviderInput {
                id: "local-vllm".to_owned(),
                name: Some("Local vLLM".to_owned()),
                api: Some("openai-completions".to_owned()),
                base_url: "https://vllm.example.com/v1".to_owned(),
                api_key: Some("sk-vllm-secret".to_owned()),
                headers: BTreeMap::new(),
                enabled: true,
                context_window: None,
                max_tokens: None,
            }],
        },
    )
    .unwrap();

    // 1. Create with discovered 32K model hints -> persisted under `cloud:model_meta:<convId>`,
    //    surfaced in `init_body.modelMeta`, and preserved on subsequent `do_cloud_conv_config`!
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: init_conv,
        init_nonce,
        init_body,
        ..
    } = do_cloud_conv_create(
        &h.meta,
        &cfg,
        &h.clock,
        &h.id_gen,
        Some(&cat),
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            provider: Some("local-vllm".to_owned()),
            model: Some("qwen3-custom-32k".to_owned()),
            context_window: Some(32_768),
            max_tokens: Some(4_096),
            ..Default::default()
        },
    )
    .data
    .expect("create with 32K hints must succeed")
    else {
        panic!("expected NeedsInit");
    };
    assert_eq!(init_body["modelMeta"]["contextWindow"], 32_768);
    assert_eq!(init_body["modelMeta"]["maxTokens"], 4_096);
    assert_eq!(
        h.meta
            .read(|r| catalog::get_cloud_model_meta_hints(r, &init_conv.id))
            .unwrap(),
        Some(StoredCloudModelMetaHints {
            context_window: Some(32_768),
            max_tokens: Some(4_096),
            api: None,
        })
    );

    let act = do_cloud_conv_activate(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvActivateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            init_nonce: init_nonce.clone(),
        },
    );
    assert!(act.ok);

    // Subsequent `GET /__internal/cloud-conv/config` MUST preserve 32_768 / 4_096 (NOT 200_000!).
    let cfg_resp = do_cloud_conv_config(
        &h.meta,
        &cfg,
        Some(&cat),
        &CloudConvConfigRpcReq {
            uid: DEFAULT_UID.to_owned(),
            conversation_id: init_conv.id.clone(),
        },
    )
    .data
    .expect("config must succeed");
    assert_eq!(cfg_resp["modelMeta"]["contextWindow"], 32_768);
    assert_eq!(cfg_resp["modelMeta"]["maxTokens"], 4_096);

    // 2. Non-model PATCH (`language`) preserves `cloud:model_meta:<convId>` in BOTH `config_sync`
    //    and subsequent `do_cloud_conv_config`!
    let lang_patch = do_cloud_conv_patch(
        &h.meta,
        &cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            language: Some(Some("ja".to_owned())),
            ..Default::default()
        },
    )
    .data
    .expect("language patch must succeed");
    assert_eq!(lang_patch.conversation.config_revision, 2);
    assert_eq!(lang_patch.config_sync["modelMeta"]["contextWindow"], 32_768);
    assert_eq!(lang_patch.config_sync["modelMeta"]["maxTokens"], 4_096);

    // 3. P2 #4: Hints-only PATCH (`contextWindow`/`maxTokens`) requires context-window check,
    //    rejects overflow with 409, and bumps `config_revision` when it fits!
    let shrink_req_overflow = CloudConvPatchRpcReq {
        uid: DEFAULT_UID.to_owned(),
        id: init_conv.id.clone(),
        context_window: Some(16_384),
        max_tokens: Some(2_048),
        active_context_tokens: Some(12_000), // > available_input_context_window(16384, 2048) = 10240
        ..Default::default()
    };
    assert!(shrink_req_overflow.has_runtime_config_changes());
    assert!(shrink_req_overflow.has_model_meta_hints());
    assert!(shrink_req_overflow.requires_context_window_check());
    let overflow_res =
        do_cloud_conv_patch(&h.meta, &cfg, &h.clock, Some(&cat), &shrink_req_overflow);
    assert!(!overflow_res.ok);
    let err = overflow_res.error.unwrap();
    assert_eq!(err.status, 409);
    assert_eq!(err.code, "context_exceeds_target_model_window");
    // Unchanged in SQLite after 409 rejection:
    assert_eq!(
        h.meta
            .read(|r| catalog::get_cloud_model_meta_hints(r, &init_conv.id))
            .unwrap()
            .unwrap()
            .context_window,
        Some(32_768)
    );

    let shrink_ok = do_cloud_conv_patch(
        &h.meta,
        &cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            context_window: Some(16_384),
            max_tokens: Some(2_048),
            active_context_tokens: Some(5_000),
            ..Default::default()
        },
    )
    .data
    .expect("hints-only PATCH within window must succeed");
    assert!(shrink_ok.needs_config_sync);
    assert_eq!(
        shrink_ok.conversation.config_revision, 3,
        "hints-only PATCH must increment config_revision"
    );
    assert_eq!(shrink_ok.config_sync["configRevision"], 3);
    assert_eq!(shrink_ok.config_sync["modelMeta"]["contextWindow"], 16_384);
    assert_eq!(shrink_ok.config_sync["modelMeta"]["maxTokens"], 2_048);

    let cfg_after_shrink = do_cloud_conv_config(
        &h.meta,
        &cfg,
        Some(&cat),
        &CloudConvConfigRpcReq {
            uid: DEFAULT_UID.to_owned(),
            conversation_id: init_conv.id.clone(),
        },
    )
    .data
    .unwrap();
    assert_eq!(cfg_after_shrink["modelMeta"]["contextWindow"], 16_384);
    assert_eq!(cfg_after_shrink["modelMeta"]["maxTokens"], 2_048);

    // 4. Compensating rollback restores previous `cloud:model_meta:<convId>` (`32_768 / 4_096`)!
    let rb = do_cloud_conv_patch_rollback(
        &h.meta,
        &cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRollbackRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            snapshot: shrink_ok.previous_config.expect("snapshot"),
        },
    )
    .data
    .unwrap();
    assert!(rb.rolled_back);
    assert_eq!(rb.config_sync.unwrap()["modelMeta"]["contextWindow"], 32_768);
    let cfg_after_rb = do_cloud_conv_config(
        &h.meta,
        &cfg,
        Some(&cat),
        &CloudConvConfigRpcReq {
            uid: DEFAULT_UID.to_owned(),
            conversation_id: init_conv.id.clone(),
        },
    )
    .data
    .unwrap();
    assert_eq!(cfg_after_rb["modelMeta"]["contextWindow"], 32_768);
    assert_eq!(cfg_after_rb["modelMeta"]["maxTokens"], 4_096);

    // 5. Switching model without hints CLEARS old `cloud:model_meta:<convId>` so the new model
    //    does NOT inherit the old model's 32K cap!
    let switched = do_cloud_conv_patch(
        &h.meta,
        &cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            model: Some("qwen3-custom-large".to_owned()),
            active_context_tokens: Some(5_000),
            ..Default::default()
        },
    )
    .data
    .unwrap();
    assert_eq!(switched.config_sync["modelMeta"]["contextWindow"], 200_000);
    assert_eq!(
        h.meta
            .read(|r| catalog::get_cloud_model_meta_hints(r, &init_conv.id))
            .unwrap(),
        None,
        "switching model without hints must clear stale cloud:model_meta:<id>"
    );

    // 6. `api`-only PATCH on a Magpie conversation bumps `config_revision`, persists `api`,
    //    and does NOT require `/status` context-window check!
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: magpie_conv,
        init_nonce: magpie_nonce,
        ..
    } = do_cloud_conv_create(
        &h.meta,
        &cfg,
        &h.clock,
        &h.id_gen,
        Some(&cat),
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            model: Some("unknown-magpie-model".to_owned()),
            ..Default::default()
        },
    )
    .data
    .unwrap()
    else {
        panic!("expected NeedsInit");
    };
    assert!(
        do_cloud_conv_activate(
            &h.meta,
            &h.engine_cfg,
            &h.clock,
            &CloudConvActivateRpcReq {
                uid: DEFAULT_UID.to_owned(),
                id: magpie_conv.id.clone(),
                init_nonce: magpie_nonce.clone(),
            },
        )
        .ok
    );
    let api_only_req = CloudConvPatchRpcReq {
        uid: DEFAULT_UID.to_owned(),
        id: magpie_conv.id.clone(),
        api: Some("openai-responses".to_owned()),
        ..Default::default()
    };
    assert!(api_only_req.has_model_meta_hints());
    assert!(api_only_req.has_runtime_config_changes());
    assert!(!api_only_req.requires_context_window_check());
    let api_patched = do_cloud_conv_patch(&h.meta, &cfg, &h.clock, Some(&cat), &api_only_req)
        .data
        .unwrap();
    assert_eq!(api_patched.conversation.config_revision, 2);
    assert_eq!(api_patched.config_sync["modelMeta"]["api"], "openai-responses");
    let magpie_cfg_resp = do_cloud_conv_config(
        &h.meta,
        &cfg,
        Some(&cat),
        &CloudConvConfigRpcReq {
            uid: DEFAULT_UID.to_owned(),
            conversation_id: magpie_conv.id.clone(),
        },
    )
    .data
    .unwrap();
    assert_eq!(magpie_cfg_resp["modelMeta"]["api"], "openai-responses");

    // 7. Delete + sync purge removes `cloud:model_meta:<convId>` completely.
    assert!(
        do_cloud_conv_delete(
            &h.meta,
            &h.engine_cfg,
            &h.clock,
            &CloudConvDeleteRpcReq {
                uid: DEFAULT_UID.to_owned(),
                id: magpie_conv.id.clone(),
                expected_sealed_entry_id: None,
                expected_sealed_sha256: None,
                drain_mode: false,
            },
        )
        .ok
    );
    assert_eq!(
        h.meta
            .read(|r| catalog::get_cloud_model_meta_hints(r, &magpie_conv.id))
            .unwrap(),
        None
    );
    assert!(
        do_cloud_conv_sync_purge_done(
            &h.meta,
            &CloudConvSyncPurgeDoneRpcReq {
                id: magpie_conv.id.clone(),
                init_nonce: magpie_nonce,
            },
        )
        .ok
    );
}

// ============================================================================
// R4 Dual-Review Fixes: Astra P0-01, Astra P1-01, Opus P1-2, Astra P2-04, Opus P2-17
// ============================================================================

#[tokio::test]
async fn astra_p0_01_seal_pending_fault_injection_and_reconcile_edge_rpc() {
    use pika_backend::split_rpc::{
        CloudConvSealBeginRpcReq, CloudConvSealBeginRpcResp, SealReconcileProbeOutcome,
        classify_conv_status_for_seal_reconcile, do_cloud_conv_seal_begin, do_cloud_freeze_status,
    };
    use pika_core::catalog::{CLOUD_SEAL_RECONCILE_LEASE_MS, CloudSealReconcileResult};

    let h = WorkerHarness::new(cloud_cfg());
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie.example.com".to_owned()),
            api_key: Some("sk-magpie-seal-test".to_owned()),
        },
    )
    .unwrap();
    let cat = default_model_catalog();

    let CloudConvCreateRpcResp::NeedsInit {
        conversation: init_conv,
        init_nonce,
        ..
    } = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        Some(&cat),
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            model: Some("claude-sonnet-4-5".to_owned()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap()
    else {
        panic!("expected NeedsInit");
    };
    assert!(
        do_cloud_conv_activate(
            &h.meta,
            &h.engine_cfg,
            &h.clock,
            &CloudConvActivateRpcReq {
                uid: DEFAULT_UID.to_owned(),
                id: init_conv.id.clone(),
                init_nonce: init_nonce.clone(),
            },
        )
        .ok
    );

    // 1. Pre-intent `seal_pending` persisted BEFORE calling ConversationDO /seal.
    let begin_resp = do_cloud_conv_seal_begin(
        &h.meta,
        &h.clock,
        &CloudConvSealBeginRpcReq {
            id: init_conv.id.clone(),
        },
    )
    .into_result()
    .unwrap();
    let CloudConvSealBeginRpcResp::Pending {
        conversation_id,
        generation,
        next_reconcile_at,
    } = begin_resp
    else {
        panic!("expected Pending");
    };
    assert_eq!(conversation_id, init_conv.id);
    assert_eq!(generation, 1);
    assert_eq!(next_reconcile_at, h.clock.now_ms() + CLOUD_SEAL_RECONCILE_LEASE_MS);

    let got = do_cloud_conv_get(
        &h.meta,
        &CloudConvAccessRpcReq {
            id: init_conv.id.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert!(got.conversation.seal_pending);
    assert_eq!(
        do_cloud_freeze_status(&h.meta)
            .into_result()
            .unwrap()
            .seal_pending_count,
        1
    );

    // 2. Fault injection: ConversationDO committed seal, Edge crashed / lost response before
    //    `/cloud-conv-seal`, and operator turned `drain_mode` OFF!
    //    Plain DELETE MUST be unconditionally rejected with 409 `conversation_seal_pending`!
    let del_err = do_cloud_conv_delete(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvDeleteRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            drain_mode: false,
            expected_sealed_entry_id: None,
            expected_sealed_sha256: None,
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(del_err.status, 409);
    assert_eq!(del_err.code, "conversation_seal_pending");

    // PATCH, repair-begin, and memory read/write are also rejected while `seal_pending`.
    let patch_err = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            name: Some(Some("blocked".to_owned())),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(patch_err.status, 409);
    assert_eq!(patch_err.code, "conversation_seal_pending");

    let repair_err = do_cloud_conv_repair_begin(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &h.id_gen,
        &CloudConvRepairBeginRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(repair_err.status, 409);
    assert_eq!(repair_err.code, "conversation_seal_pending");

    // 3. Verify `classify_conv_status_for_seal_reconcile` fail-closed truth table!
    let sha = "c".repeat(64);
    assert!(matches!(
        classify_conv_status_for_seal_reconcile(&init_conv.id, Ok((500, b"{}"))),
        SealReconcileProbeOutcome::Ambiguous(_)
    ));
    assert!(matches!(
        classify_conv_status_for_seal_reconcile(
            &init_conv.id,
            Ok((200, br#"{"conversationId":"cc_other","sealed":false}"#))
        ),
        SealReconcileProbeOutcome::Ambiguous(_)
    ));
    assert_eq!(
        classify_conv_status_for_seal_reconcile(
            &init_conv.id,
            Ok((
                200,
                format!(r#"{{"conversationId":"{}","sealed":true}}"#, init_conv.id).as_bytes()
            ))
        ),
        SealReconcileProbeOutcome::NeedsSealFallback
    );
    assert!(matches!(
        classify_conv_status_for_seal_reconcile(
            &init_conv.id,
            Ok((
                200,
                format!(
                    r#"{{"conversationId":"{}","sealed":false,"sealInProgress":true}}"#,
                    init_conv.id
                )
                .as_bytes()
            ))
        ),
        SealReconcileProbeOutcome::Ambiguous(_)
    ));
    assert_eq!(
        classify_conv_status_for_seal_reconcile(
            &init_conv.id,
            Ok((
                200,
                format!(
                    r#"{{"conversationId":"{}","sealed":false,"sealInProgress":false}}"#,
                    init_conv.id
                )
                .as_bytes()
            ))
        ),
        SealReconcileProbeOutcome::ConfirmedNotSealed
    );
    let sealed_status_json = json!({
        "conversationId": init_conv.id,
        "sealed": true,
        "sealedEntryId": 12,
        "sealedEntryCount": 12,
        "sealedInboxCount": 2,
        "sealedSha256": sha,
    })
    .to_string();
    let probe = classify_conv_status_for_seal_reconcile(
        &init_conv.id,
        Ok((200, sealed_status_json.as_bytes())),
    );
    let SealReconcileProbeOutcome::ConfirmedSealed(recovered_manifest) = probe else {
        panic!("expected ConfirmedSealed, got {probe:?}");
    };
    assert_eq!(recovered_manifest.sealed_entry_id, 12);

    // 4. Advance clock past reconcile lease -> CloudMaintenance claims & completes registration!
    h.clock.advance(CLOUD_SEAL_RECONCILE_LEASE_MS + 100);
    let maint_begin = do_cloud_maint_begin(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &h.id_gen,
        &CloudMaintBeginRpcReq {
            uid: DEFAULT_UID.to_owned(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(maint_begin.seal_reconciles.len(), 1);
    assert_eq!(maint_begin.seal_reconciles[0].conversation_id, init_conv.id);

    let maint_commit = do_cloud_maint_commit(
        &h.meta,
        &h.clock,
        &CloudMaintCommitRpcReq {
            repairs: vec![],
            purges: vec![],
            seal_reconciles: vec![CloudSealReconcileResult::ConfirmedSealed {
                conversation_id: init_conv.id.clone(),
                manifest: recovered_manifest.clone(),
            }],
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(maint_commit.seals_completed, 1);

    let after_reconcile = do_cloud_conv_get(
        &h.meta,
        &CloudConvAccessRpcReq {
            id: init_conv.id.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(
        after_reconcile.conversation.lifecycle_state,
        CloudLifecycleState::Sealed
    );
    assert!(!after_reconcile.conversation.seal_pending);

    // 5. Even after reconciliation, plain DELETE without manifest still fails (409
    //    sealed_condition_mismatch), and verified DELETE WITH matching manifest succeeds!
    let unverified_del = do_cloud_conv_delete(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvDeleteRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            drain_mode: false,
            expected_sealed_entry_id: None,
            expected_sealed_sha256: None,
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(unverified_del.status, 409);
    assert_eq!(unverified_del.code, "sealed_condition_mismatch");

    let verified_del = do_cloud_conv_delete(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvDeleteRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            drain_mode: false,
            expected_sealed_entry_id: Some(12),
            expected_sealed_sha256: Some(sha),
        },
    )
    .into_result()
    .unwrap();
    assert!(!verified_del.already_deleted);
}

#[test]
fn astra_p1_01_patch_compensation_preserves_concurrent_metadata_edits() {
    let h = WorkerHarness::new(cloud_cfg());
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie.example.com".to_owned()),
            api_key: Some("sk-magpie-p1-01".to_owned()),
        },
    )
    .unwrap();
    let cat = default_model_catalog();

    let CloudConvCreateRpcResp::NeedsInit {
        conversation: init_conv,
        init_nonce,
        ..
    } = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        Some(&cat),
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            name: Some("Initial Title".to_owned()),
            model: Some("claude-sonnet-4-5".to_owned()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap()
    else {
        panic!("expected NeedsInit");
    };
    assert!(
        do_cloud_conv_activate(
            &h.meta,
            &h.engine_cfg,
            &h.clock,
            &CloudConvActivateRpcReq {
                uid: DEFAULT_UID.to_owned(),
                id: init_conv.id.clone(),
                init_nonce,
            },
        )
        .ok
    );

    // Case 1: Interleave PATCH A (runtime model change only) -> PATCH B (metadata name + pinned +
    // archived succeeds without bumping config_revision) -> PATCH A sync fails 4xx & compensates!
    let patch_a = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            model: Some("gpt-4o".to_owned()),
            active_context_tokens: Some(1_000),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(patch_a.conversation.config_revision, 2);
    let snap_a = patch_a.previous_config.expect("snapshot for runtime patch");
    assert!(snap_a.name.is_none());
    assert!(snap_a.pinned.is_none());
    assert!(snap_a.archived.is_none());

    let patch_b = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            name: Some(Some("Concurrent Winner".to_owned())),
            pinned: Some(true),
            archived: Some(true),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert!(!patch_b.needs_config_sync);
    assert_eq!(patch_b.conversation.config_revision, 2);
    assert!(patch_b.previous_config.is_none());

    let rb_a = do_cloud_conv_patch_rollback(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRollbackRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            snapshot: snap_a,
        },
    )
    .into_result()
    .unwrap();
    assert!(rb_a.rolled_back);
    let after_a = rb_a.conversation.unwrap();
    assert_eq!(after_a.config_revision, 3);
    assert_eq!(after_a.model.as_deref(), Some("claude-sonnet-4-5"));
    assert_eq!(after_a.name.as_deref(), Some("Concurrent Winner"));
    assert_eq!(after_a.name_source, CloudNameSource::Owner);
    assert!(after_a.pinned);
    assert!(after_a.archived);

    // Case 2: Combined PATCH C modifies model + name + pinned + archived; concurrent PATCH D
    // modifies ONLY name -> PATCH C rollback reverts model, pinned, and archived while retaining
    // PATCH D's name via per-field CAS!
    let patch_c = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            model: Some("gpt-4o".to_owned()),
            name: Some(Some("Patch C Name".to_owned())),
            pinned: Some(false),
            archived: Some(false),
            active_context_tokens: Some(1_000),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(patch_c.conversation.config_revision, 4);
    let snap_c = patch_c.previous_config.expect("snapshot for combined patch");

    let patch_d = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            name: Some(Some("Patch D Winner".to_owned())),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(patch_d.conversation.config_revision, 4);

    let rb_c = do_cloud_conv_patch_rollback(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRollbackRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: init_conv.id.clone(),
            snapshot: snap_c,
        },
    )
    .into_result()
    .unwrap();
    assert!(rb_c.rolled_back);
    let after_c = rb_c.conversation.unwrap();
    assert_eq!(after_c.config_revision, 5);
    assert_eq!(after_c.model.as_deref(), Some("claude-sonnet-4-5"));
    assert_eq!(
        after_c.name.as_deref(),
        Some("Patch D Winner"),
        "concurrent metadata edit to name must not be clobbered by combined PATCH rollback"
    );
    assert!(after_c.pinned, "untouched pinned field must revert cleanly");
    assert!(after_c.archived, "untouched archived field must revert cleanly");
}

#[test]
fn opus_p1_2_active_context_tokens_preferred_over_bytes_div_ceil_3() {
    // 1. Prefer `activeContextTokens` over `activeContextBytes.div_ceil(3)` and `contextUsage.tokens`
    //    (e.g., 2 x 512 KiB images => 1,500,000 bytes, raw bytes/3 = 500,000 tokens, image-aware
    //    activeContextTokens = 3,200 tokens!).
    let both_img = json!({
        "activeContextTokens": 3_200,
        "activeContextBytes": 1_500_000,
        "contextUsage": { "tokens": 500_000, "contextWindow": 200_000, "percent": 100.0 }
    })
    .to_string();
    assert_eq!(
        parse_conv_status_active_context_tokens(Ok((200, both_img.as_bytes()))).unwrap(),
        3_200
    );

    // 2. Fallback to `contextUsage.tokens` when `activeContextTokens` is absent (N-1 ConvDO).
    let legacy_cu = json!({
        "contextUsage": { "tokens": 12_345, "contextWindow": 200_000, "percent": 6.2 }
    })
    .to_string();
    assert_eq!(
        parse_conv_status_active_context_tokens(Ok((200, legacy_cu.as_bytes()))).unwrap(),
        12_345
    );

    // 3. Fallback to `activeContextBytes.div_ceil(3)` when only `activeContextBytes` is present.
    let bytes_only = json!({
        "activeContextBytes": 10_000
    })
    .to_string();
    assert_eq!(
        parse_conv_status_active_context_tokens(Ok((200, bytes_only.as_bytes()))).unwrap(),
        3_334
    );

    // 4. Still fails closed (503 cloud_conv_status_unavailable) when all three are absent.
    let empty_err =
        parse_conv_status_active_context_tokens(Ok((200, br#"{"status":"idle"}"#))).unwrap_err();
    assert_eq!(empty_err.status, 503);
    assert_eq!(empty_err.code, "cloud_conv_status_unavailable");

    // 5. End-to-end PATCH window check accepts image-heavy conversation using `activeContextTokens`!
    let h = WorkerHarness::new(cloud_cfg());
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie.example.com".to_owned()),
            api_key: Some("sk-magpie-p1-2".to_owned()),
        },
    )
    .unwrap();
    let cat = default_model_catalog();
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: conv,
        init_nonce,
        ..
    } = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        Some(&cat),
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            model: Some("claude-sonnet-4-5".to_owned()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap()
    else {
        panic!("expected NeedsInit");
    };
    assert!(
        do_cloud_conv_activate(
            &h.meta,
            &h.engine_cfg,
            &h.clock,
            &CloudConvActivateRpcReq {
                uid: DEFAULT_UID.to_owned(),
                id: conv.id.clone(),
                init_nonce,
            },
        )
        .ok
    );
    let parsed_tokens =
        parse_conv_status_active_context_tokens(Ok((200, both_img.as_bytes()))).unwrap();
    let switched = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        Some(&cat),
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: conv.id,
            model: Some("gpt-4o".to_owned()),
            active_context_tokens: Some(parsed_tokens),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(switched.conversation.model.as_deref(), Some("gpt-4o"));
}

#[tokio::test]
async fn astra_p2_04_tenant_cron_gc_discoverability_after_last_conversation_deleted() {
    use std::sync::Mutex;

    struct SingleTenantCronBackend<'a> {
        h: &'a WorkerHarness,
        r2: Mutex<BTreeMap<String, String>>,
    }

    impl CloudCronBackend for SingleTenantCronBackend<'_> {
        async fn get_text(&self, key: &str) -> Result<Option<String>, String> {
            Ok(self.r2.lock().unwrap().get(key).cloned())
        }
        async fn put_text(&self, key: &str, body: String) -> Result<(), String> {
            self.r2.lock().unwrap().insert(key.to_owned(), body);
            Ok(())
        }
        async fn delete_key(&self, key: &str) -> Result<(), String> {
            self.r2.lock().unwrap().remove(key);
            Ok(())
        }
        async fn list_page(
            &self,
            prefix: &str,
            _cursor: Option<&str>,
            limit: usize,
        ) -> Result<CloudCronListPage, String> {
            let keys: Vec<String> = self
                .r2
                .lock()
                .unwrap()
                .keys()
                .filter(|k| k.starts_with(prefix))
                .take(limit)
                .cloned()
                .collect();
            Ok(CloudCronListPage {
                keys,
                truncated: false,
                cursor: None,
            })
        }
        async fn reconcile_tenant(&self, _uid: &str) -> Result<ReconcileAlarmResp, String> {
            do_reconcile_alarm_inspect(&self.h.meta, &self.h.clock)
                .into_result()
                .map_err(|e| e.code)
        }
        fn now_ms(&self) -> i64 {
            self.h.clock.now_ms()
        }
    }

    let h = WorkerHarness::new(cloud_cfg());
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie.example.com".to_owned()),
            api_key: Some("sk-magpie-p2-04".to_owned()),
        },
    )
    .unwrap();
    let cat = default_model_catalog();

    // Create & activate last cloud conversation (no idempotency key).
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: conv,
        init_nonce,
        ..
    } = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        Some(&cat),
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            model: Some("claude-sonnet-4-5".to_owned()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap()
    else {
        panic!("expected NeedsInit");
    };
    assert!(
        do_cloud_conv_activate(
            &h.meta,
            &h.engine_cfg,
            &h.clock,
            &CloudConvActivateRpcReq {
                uid: DEFAULT_UID.to_owned(),
                id: conv.id.clone(),
                init_nonce: init_nonce.clone(),
            },
        )
        .ok
    );

    // Seed active-tenant marker and a retired R2 object (simulating cloud archive withdrawal).
    let active_key = cloud_active_tenant_key(DEFAULT_UID);
    let retired_delete_after = h.clock.now_ms() + 900_000;
    h.meta
        .tx(|tx| {
            catalog::insert_retired_object(
                tx,
                "u/default/sessions/cloud_withdrawn.pjl",
                None,
                false,
                retired_delete_after,
            )
        })
        .unwrap();

    // Delete & synchronously purge the LAST cloud conversation (`cloud_conversations == 0`,
    // `pending_cloud_purges == 0`), leaving ONLY `retired_objects`!
    let del = do_cloud_conv_delete(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvDeleteRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: conv.id.clone(),
            drain_mode: false,
            expected_sealed_entry_id: None,
            expected_sealed_sha256: None,
        },
    )
    .into_result()
    .unwrap();
    assert!(!del.already_deleted);

    let sync_done = do_cloud_conv_sync_purge_done(
        &h.meta,
        &CloudConvSyncPurgeDoneRpcReq {
            id: conv.id.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();
    assert!(sync_done.purged);
    assert!(
        !sync_done.tenant_cloud_empty,
        "tenant must NOT be marked empty while retired_objects remain for SweepGc"
    );

    // Cron reconcile MUST keep active-tenant marker AND arm alarm for `retired_delete_after`!
    let backend = SingleTenantCronBackend {
        h: &h,
        r2: Mutex::new(BTreeMap::from([(
            active_key.clone(),
            json!({ "uid": DEFAULT_UID, "updatedAt": h.clock.now_ms() }).to_string(),
        )])),
    };
    let inspect_future = do_reconcile_alarm_inspect(&h.meta, &h.clock)
        .into_result()
        .unwrap();
    assert!(!inspect_future.tenant_cloud_empty);
    assert!(inspect_future.alarm_armed);
    assert_eq!(inspect_future.next_alarm_ms, Some(retired_delete_after));

    let stats1 = run_cloud_reconcile_cron_step(&backend).await.unwrap();
    assert_eq!(stats1.processed, 1);
    assert_eq!(stats1.markers_deleted, 0);
    assert!(backend.r2.lock().unwrap().contains_key(&active_key));

    // Advance clock past `delete_after`, verify reconcile sees due GC work, then run SweepGc.
    h.clock.advance(901_000);
    let inspect_due = do_reconcile_alarm_inspect(&h.meta, &h.clock)
        .into_result()
        .unwrap();
    assert!(!inspect_due.tenant_cloud_empty);
    assert!(inspect_due.alarm_armed);
    assert_eq!(inspect_due.next_alarm_ms, Some(h.clock.now_ms() + 1_000));

    let gc_msg = pika_backend::jobs::JobMessage::SweepGc {
        uid: DEFAULT_UID.to_owned(),
        req_id: None,
    };
    let begin = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &gc_msg,
    )
    .unwrap();
    let JobBeginRpcResp::SweepGc {
        expired_intents,
        due,
        has_more_sweeps,
        ..
    } = begin
    else {
        panic!("expected SweepGc begin");
    };
    let permit = h.sems.try_acquire(MemOpClass::QueueSweepGc).unwrap();
    let outcome = worker_execute_sweep_gc(&h.objs, &h.clock, &permit, expired_intents, due)
        .await
        .unwrap();
    let _ = do_job_commit(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        JobCommitRpcReq::SweepGc {
            uid: DEFAULT_UID.to_owned(),
            succeeded_retired_ids: outcome.succeeded_ids,
            failed_retired_ids: outcome.failed_ids,
            has_more_sweeps: has_more_sweeps || outcome.has_more,
        },
    )
    .unwrap();

    // Now that retired objects are swept, tenant is truly empty and Cron deletes active marker!
    let stats2 = run_cloud_reconcile_cron_step(&backend).await.unwrap();
    assert_eq!(stats2.processed, 1);
    assert_eq!(stats2.markers_deleted, 1);
    assert!(!backend.r2.lock().unwrap().contains_key(&active_key));
}

#[test]
fn opus_p2_17_config_does_not_swallow_vault_decrypt_or_missing_key_errors() {
    let h = WorkerHarness::new(cloud_cfg());
    put_magpie_cloud_settings(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieCloudSettingsRequest {
            base_url: Some("https://magpie.example.com".to_owned()),
            api_key: Some("sk-magpie-real-key".to_owned()),
        },
    )
    .unwrap();
    put_cloud_providers(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutCloudProvidersRequest {
            providers: vec![PutCloudProviderInput {
                id: "direct-1".to_owned(),
                name: Some("Direct One".to_owned()),
                api: Some("openai-completions".to_owned()),
                base_url: "https://api.direct.example.com/v1".to_owned(),
                api_key: Some("sk-direct-real-key".to_owned()),
                enabled: true,
                headers: BTreeMap::new(),
                context_window: None,
                max_tokens: None,
            }],
        },
    )
    .unwrap();
    put_cloud_mcp(
        &h.meta,
        &h.clock,
        &h.worker_cfg,
        DEFAULT_UID,
        PutCloudMcpRequest {
            servers: vec![PutCloudMcpServerInput {
                id: "mcp-1".to_owned(),
                name: Some("MCP One".to_owned()),
                url: "https://mcp.example.com/rpc".to_owned(),
                api_key: Some("sk-mcp-real-key".to_owned()),
                clear_api_key: false,
                enabled: true,
                headers: BTreeMap::new(),
                allowed_tools: None,
            }],
        },
    )
    .unwrap();
    let cat = default_model_catalog();

    // Create 3 conversations: Magpie, Direct Provider, and Direct+MCP.
    let create_active = |provider: &str, enable_mcp: bool| -> String {
        let CloudConvCreateRpcResp::NeedsInit {
            conversation,
            init_nonce,
            ..
        } = do_cloud_conv_create(
            &h.meta,
            &h.worker_cfg,
            &h.clock,
            &h.id_gen,
            Some(&cat),
            &CloudConvCreateRpcReq {
                uid: DEFAULT_UID.to_owned(),
                provider: Some(provider.to_owned()),
                model: Some("gpt-4o".to_owned()),
                tools: Some(CloudToolsPatch {
                    memory: Some(!enable_mcp),
                    web: Some(false),
                    mcp: Some(enable_mcp),
                    browser: None,
                }),
                ..Default::default()
            },
        )
        .into_result()
        .unwrap()
        else {
            panic!("expected NeedsInit");
        };
        assert!(
            do_cloud_conv_activate(
                &h.meta,
                &h.engine_cfg,
                &h.clock,
                &CloudConvActivateRpcReq {
                    uid: DEFAULT_UID.to_owned(),
                    id: conversation.id.clone(),
                    init_nonce,
                },
            )
            .ok
        );
        conversation.id
    };

    let conv_magpie = create_active("magpie", false);
    let conv_direct = create_active("direct-1", false);
    let conv_mcp = create_active("magpie", true);

    // Wrong vault key MUST return 500 `vault_decrypt_failed` (NEVER Ok with null/empty!).
    let mut wrong_key_cfg = h.worker_cfg.clone();
    wrong_key_cfg.vault_key = Some("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff".to_owned());

    // Missing vault key MUST return 503 `vault_not_configured` (NEVER Ok with null/empty!).
    let mut missing_key_cfg = h.worker_cfg.clone();
    missing_key_cfg.vault_key = None;

    for (label, cid) in [
        ("magpie", &conv_magpie),
        ("direct", &conv_direct),
        ("mcp", &conv_mcp),
    ] {
        let wrong_err = do_cloud_conv_config(
            &h.meta,
            &wrong_key_cfg,
            Some(&cat),
            &CloudConvConfigRpcReq {
                uid: DEFAULT_UID.to_owned(),
                conversation_id: cid.clone(),
            },
        )
        .into_result()
        .unwrap_err();
        assert_eq!(wrong_err.status, 500, "{label}: wrong key must fail 500");
        assert_eq!(wrong_err.code, "vault_decrypt_failed", "{label}");

        let missing_err = do_cloud_conv_config(
            &h.meta,
            &missing_key_cfg,
            Some(&cat),
            &CloudConvConfigRpcReq {
                uid: DEFAULT_UID.to_owned(),
                conversation_id: cid.clone(),
            },
        )
        .into_result()
        .unwrap_err();
        assert_eq!(missing_err.status, 503, "{label}: missing key must fail 503");
        assert_eq!(missing_err.code, "vault_not_configured", "{label}");
    }

    // Contrast: genuinely unconfigured tenant (vault records deleted, valid key) still returns Ok
    // with `magpieCloud: null` / `directProviders: []` / `remoteMcpServers: []`.
    pika_backend::vault::delete_magpie_cloud_settings(&h.meta, &h.clock, &h.worker_cfg).unwrap();
    pika_backend::vault::delete_cloud_providers(&h.meta, &h.clock, &h.worker_cfg).unwrap();
    pika_backend::vault::delete_cloud_mcp(&h.meta, &h.clock, &h.worker_cfg).unwrap();

    let unconf_magpie = do_cloud_conv_config(
        &h.meta,
        &h.worker_cfg,
        Some(&cat),
        &CloudConvConfigRpcReq {
            uid: DEFAULT_UID.to_owned(),
            conversation_id: conv_magpie,
        },
    )
    .into_result()
    .unwrap();
    assert!(unconf_magpie["magpieCloud"].is_null());
    assert_eq!(unconf_magpie["directProviders"], json!([]));
    assert_eq!(unconf_magpie["remoteMcpServers"], json!([]));
}

#[test]
fn cloud_magpie_quota_route_and_sanitized_builder() {
    let RouteMatch::Matched(matched) = match_route("/api/v1/cloud/quota") else {
        panic!("expected /api/v1/cloud/quota to match");
    };
    assert_eq!(matched.id, RouteId::OwnerCloudQuota);
    assert!(matched.id.allows_method("GET"));
    assert!(matched.id.allows_method("HEAD"));
    assert!(!matched.id.allows_method("POST"));
    assert!(matched.id.is_cloud_owner_route());
    assert!(matched.id.is_api_v1());

    let now_ms = 1_798_100_000_000_i64;
    let future_reset = "2026-12-28T00:00:00Z";
    let past_reset = "2025-01-01T00:00:00Z";
    let quotas = json!({
        "object": "list",
        "data": [
            {
                "provider": "codex",
                "kind": "subscription",
                "pin": "codex/secret-acct-1",
                "user": "owner@example.com",
                "readAt": "2026-12-24T08:00:00Z",
                "windows": [
                    { "name": "weekly", "remaining": 56, "resetsAt": future_reset },
                    { "name": "5h", "remaining": 90, "resetsAt": past_reset }
                ]
            },
            {
                "provider": "token-zhang-s-gateway/claude",
                "kind": "subscription",
                "readAt": "2026-12-24T07:30:00Z",
                "windows": [{ "name": "weekly", "remaining": 100, "resetsAt": future_reset }]
            },
            {
                "provider": "token-zhang-s-gateway/claude",
                "kind": "subscription",
                "readAt": "2026-12-24T07:30:00Z",
                "windows": [{ "name": "weekly", "remaining": 20, "resetsAt": future_reset }]
            },
            {
                "provider": "token-zhang-s-gateway/claude",
                "kind": "subscription",
                "stale": true,
                "windows": [{ "name": "weekly", "remaining": 10 }]
            }
        ]
    });
    let accounts = json!({
        "object": "list",
        "data": [
            {
                "provider": "codex",
                "pin": "codex/secret-acct-1",
                "kind": "account",
                "on": true,
                "email": "owner@example.com",
                "models": ["gpt-6.3-astra", "gpt-6.2-sol"]
            }
        ]
    });
    let models = json!({
        "object": "list",
        "data": [
            { "id": "auto/gpt-6.2-sol", "owned_by": "codex" },
            { "id": "codex/gpt-6.3-astra", "owned_by": "codex" },
            { "id": "codex/gpt-6.2-sol", "owned_by": "codex" },
            { "id": "gpt-6.3-astra", "owned_by": "codex" },
            { "id": "gpt-6.2-sol", "owned_by": "codex" },
            { "id": "token-zhang-s-gateway/claude/claude-opus-5-6", "owned_by": "token-zhang-s-gateway" }
        ]
    });

    let report = build_cloud_magpie_quota_response(&quotas, Some(&accounts), Some(&models), now_ms)
        .expect("valid quota report");
    let raw_json = report.to_string();
    assert!(!raw_json.contains("secret-acct-1"));
    assert!(!raw_json.contains("owner@example.com"));
    assert_eq!(report["fetchedAt"], now_ms);

    let groups = report["groups"].as_array().unwrap();
    let codex = groups.iter().find(|g| g["provider"] == "codex").unwrap();
    assert_eq!(codex["shared"], true);
    assert!(codex.get("uncertain").is_none());
    let codex_ids: Vec<&str> = codex["catalogModelIds"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    // Concrete routes + non-auto bare alias map cleanly; auto-claimed bare/auto IDs stay excluded.
    assert!(codex_ids.contains(&"codex/gpt-6.3-astra"));
    assert!(codex_ids.contains(&"gpt-6.3-astra"));
    assert!(codex_ids.contains(&"codex/gpt-6.2-sol"));
    assert!(!codex_ids.contains(&"auto/gpt-6.2-sol"));
    assert!(!codex_ids.contains(&"gpt-6.2-sol"));
    // Expired past window dropped cleanly; only future weekly window remains.
    assert_eq!(codex["cards"][0]["windows"].as_array().unwrap().len(), 1);
    assert_eq!(codex["cards"][0]["windows"][0]["remaining"], 56.0);

    let claude = groups
        .iter()
        .find(|g| g["provider"] == "token-zhang-s-gateway/claude")
        .unwrap();
    assert_eq!(claude["uncertain"], true);
    assert_eq!(claude["cards"].as_array().unwrap().len(), 3);
    assert!(claude["cards"][2]["windows"].as_array().unwrap().is_empty());
    let claude_ids: Vec<&str> = claude["catalogModelIds"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(claude_ids.contains(&"token-zhang-s-gateway/claude/claude-opus-5-6"));

    // Rejects malformed upstream quota payload with 502.
    let bad = build_cloud_magpie_quota_response(&json!({ "error": "nope" }), None, None, now_ms)
        .unwrap_err();
    assert_eq!(bad.status, 502);
}
