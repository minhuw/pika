//! Comprehensive real-SQLite integration tests for Commit 2 (`feat(cloud): unified AttentionItem
//! projection and PikaDO attention_seq`) in `pika-backend`.

#![cfg(not(target_arch = "wasm32"))]

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use pika_backend::auth::{AuthMode, WorkerConfig};
use pika_backend::bots::{
    CreateBotRequest, ResolveNeedRequest, create_bot, delete_bot, list_bot_needs,
    resolve_bot_need, resume_bot_with_transport, stop_bot,
};
use pika_backend::handlers::attention_routes::{
    AttentionResolveRequest, ack_attention, get_attention_item, list_attention,
    resolve_attention_item,
};
use pika_backend::handlers::{HandlerContext, HttpRequest, handle_http_request_with_ctx};
use pika_backend::maintenance::{
    DAILY_RECONCILE_MS, LEFTOVER_RETRY_MS, plan_alarm_jobs, run_alarm_tick,
};
use pika_backend::memory::{
    MAX_MEMORY_BODY_BYTES, MAX_MEMORY_HOOK_CHARS, MAX_MEMORY_TITLE_CHARS,
    read_cloud_scoped_memory_bounded_tx,
};
use pika_backend::platform::IsolateCaps;
use pika_backend::query::{AttentionListQuery, QueryParams, parse_attention_list_query};
use pika_backend::route_table::{RouteId, RouteMatch, match_route};
use pika_backend::split_rpc::{
    AttentionLookupRpcReq, CloudConvActivateRpcReq, CloudConvApprovalProjectionRpcReq,
    CloudConvApprovalSnapshotRpcReq, CloudConvCreateRpcReq, CloudConvCreateRpcResp,
    CloudConvDeleteRpcReq, CloudConvMetaRpcReq, CloudConvToolRpcReq,
    NoObjects, do_attention_lookup, do_cloud_conv_activate, do_cloud_conv_approval_projection,
    do_cloud_conv_approval_snapshot, do_cloud_conv_create_with_ws, do_cloud_conv_delete_with_ws,
    do_cloud_conv_meta, do_cloud_conv_tool,
};
use pika_backend::vault::{PutMagpieSettingsRequest, put_magpie_settings};
use pika_backend::ws_hub::{
    CAP_CLOUD_AGENT_V1, WsAttachment, WsKind, WsTransport, build_cloud_browser_initial_frames,
    build_node_browser_initial_frames, http_node_create, on_ws_close_at, on_ws_message,
};
use pika_core::EngineConfig;
use pika_core::catalog::{
    self, CloudAgentTurnBindingRow, CloudConversationStatus, CloudOwnerKind, CloudTrustClass,
    OwnerTokenRow, RegisterWaitParams, WaitKind, init_schema, insert_owner_token,
};
use pika_core::memory_search::{BOT_SCOPE_KIND, MemoryScope};
use pika_core::mem_cap::IsolateRole;
use pika_core::pricing::PriceTable;
use pika_core::rusqlite_meta::RusqliteMeta;
use pika_core::traits::{
    Clock, IdGen, MaybeSend, Meta, MetaReadExt, MultipartUploadedPart, ObjResult, ObjectListPage,
    Objects, ObjectsError, ZstdCodec, ZstdStreamDecoder, ZstdStreamEncoder,
};
use pika_core::util::sha256_hex;
use serde_json::{Value, json};

struct TestClock(AtomicU64);
impl TestClock {
    fn new(ms: i64) -> Self {
        Self(AtomicU64::new(ms as u64))
    }
    fn set(&self, ms: i64) {
        self.0.store(ms as u64, Ordering::SeqCst);
    }
    fn advance(&self, delta: i64) -> i64 {
        (self.0.fetch_add(delta as u64, Ordering::SeqCst) + delta as u64) as i64
    }
}
impl Clock for TestClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst) as i64
    }
}

struct SeqIds(AtomicU64);
impl SeqIds {
    fn new() -> Self {
        Self(AtomicU64::new(1))
    }
}
impl IdGen for SeqIds {
    fn random_u128(&self) -> u128 {
        let n = self.0.fetch_add(1, Ordering::SeqCst);
        0xa11e_0000_0000_0000_0000_0000_0000_0000u128 | u128::from(n)
    }
}

struct NoopZstd;
impl ZstdCodec for NoopZstd {
    fn compress(&self, input: &[u8], _level: i32) -> anyhow::Result<Vec<u8>> {
        Ok(input.to_vec())
    }
    fn decompress(&self, input: &[u8]) -> anyhow::Result<Vec<u8>> {
        Ok(input.to_vec())
    }
    fn new_stream_encoder(&self, _level: i32) -> anyhow::Result<Box<dyn ZstdStreamEncoder>> {
        anyhow::bail!("unused")
    }
    fn new_stream_decoder(&self) -> anyhow::Result<Box<dyn ZstdStreamDecoder>> {
        anyhow::bail!("unused")
    }
}

#[derive(Default)]
struct RecordingTransport {
    atts: Mutex<BTreeMap<String, WsAttachment>>,
    sent: Mutex<Vec<(String, String)>>,
}

impl RecordingTransport {
    fn register(&self, att: WsAttachment) {
        self.atts.lock().unwrap().insert(att.conn_id.clone(), att);
    }

    fn sent_frames_for(&self, conn_id: &str) -> Vec<Value> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .filter(|(cid, _)| cid == conn_id)
            .filter_map(|(_, raw)| serde_json::from_str(raw).ok())
            .collect()
    }

    fn clear_sent(&self) {
        self.sent.lock().unwrap().clear();
    }
}

impl WsTransport for RecordingTransport {
    fn send_text(&self, conn_id: &str, text: &str) -> bool {
        self.sent
            .lock()
            .unwrap()
            .push((conn_id.to_owned(), text.to_owned()));
        true
    }
    fn close_conn(&self, conn_id: &str, _code: u16, _reason: &str) -> bool {
        self.atts.lock().unwrap().remove(conn_id).is_some()
    }
    fn update_attachment(&self, conn_id: &str, att: &WsAttachment) {
        self.atts.lock().unwrap().insert(conn_id.to_owned(), att.clone());
    }
    fn get_attachment(&self, conn_id: &str) -> Option<WsAttachment> {
        self.atts.lock().unwrap().get(conn_id).cloned()
    }
    fn list_conns(&self) -> Vec<(String, WsAttachment)> {
        self.atts
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }
    fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, WsAttachment)> {
        self.atts
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, a)| a.tags().iter().any(|t| t == tag))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }
}

fn new_meta() -> RusqliteMeta {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    meta
}

fn test_cfg() -> WorkerConfig {
    WorkerConfig {
        auth_mode: AuthMode::None,
        nodes_enabled: true,
        nodes_insecure: true,
        cloud_conv_bound: true,
        cloud_conv_insecure: true,
        vault_key: Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into()),
        ..Default::default()
    }
}

fn setup_magpie(meta: &RusqliteMeta, cfg: &WorkerConfig, clock: &TestClock) {
    let ws = RecordingTransport::default();
    put_magpie_settings(
        meta,
        clock,
        &ws,
        cfg,
        "default",
        PutMagpieSettingsRequest {
            base_url: Some("https://magpie.example.com".into()),
            api_key: Some("sk-test-secret".into()),
            clear_api_key: false,
        },
    )
    .unwrap();
}

fn mk_browser_att(conn_id: &str, kind: WsKind, now: i64) -> WsAttachment {
    WsAttachment {
        conn_id: conn_id.into(),
        kind,
        accepted_at_ms: now,
        last_seen_ms: now,
        hello_done: true,
        node_id: None,
        token_hash: None,
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
        capabilities: Vec::new(),
        pairing_gen: None,
        tenant_id: None,
    }
}

fn mk_node_att(conn_id: &str, node_id: &str, now: i64, hello_done: bool) -> WsAttachment {
    WsAttachment {
        conn_id: conn_id.into(),
        kind: WsKind::Node,
        accepted_at_ms: now,
        last_seen_ms: now,
        hello_done,
        node_id: Some(node_id.into()),
        token_hash: Some(format!("tok_{node_id}")),
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
        capabilities: vec![CAP_CLOUD_AGENT_V1.to_owned()],
        pairing_gen: Some(1),
        tenant_id: Some("default".into()),
    }
}

#[allow(clippy::too_many_arguments)]
fn create_active_bot_conv(
    meta: &RusqliteMeta,
    cfg: &WorkerConfig,
    clock: &TestClock,
    ids: &SeqIds,
    bot_id: &str,
    owner_kind: CloudOwnerKind,
    trust_class: CloudTrustClass,
    name: &str,
) -> String {
    let created = do_cloud_conv_create_with_ws(
        meta,
        cfg,
        clock,
        ids,
        None,
        None,
        &CloudConvCreateRpcReq {
            uid: "default".into(),
            name: Some(name.into()),
            owner_kind: Some(owner_kind),
            bot_id: Some(bot_id.into()),
            trust_class: Some(trust_class),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let (conv_id, init_nonce) = match created {
        CloudConvCreateRpcResp::NeedsInit {
            conversation,
            init_nonce,
            ..
        } => (conversation.id, init_nonce),
        CloudConvCreateRpcResp::Existing { conversation } => return conversation.id,
    };
    do_cloud_conv_activate(
        meta,
        &EngineConfig::edge_default(),
        clock,
        &CloudConvActivateRpcReq {
            uid: "default".into(),
            id: conv_id.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();
    conv_id
}

#[test]
fn attention_routes_match_methods_and_strict_query_validation() {
    let cfg = test_cfg();
    assert!(matches!(
        match_route("/api/v1/attention"),
        RouteMatch::Matched(m) if m.id == RouteId::OwnerAttention
    ));
    assert!(matches!(
        match_route("/api/v1/attention/ack"),
        RouteMatch::Matched(m) if m.id == RouteId::OwnerAttentionAck
    ));
    assert!(matches!(
        match_route("/api/v1/attention/item_123/resolve"),
        RouteMatch::Matched(m)
            if m.id == RouteId::OwnerAttentionResolve && m.param_raw("id") == Some("item_123")
    ));
    assert!(RouteId::OwnerAttention.is_api_v1());
    assert!(RouteId::OwnerAttention.is_no_store_error());
    assert!(RouteId::OwnerAttentionResolve.is_api_v1());
    assert!(RouteId::OwnerAttentionAck.is_api_v1());

    // Wrong method -> 405 with Allow
    let RouteMatch::Matched(m_list) = match_route("/api/v1/attention") else {
        panic!("expected OwnerAttention");
    };
    let err_405 = m_list
        .id
        .validate_stage3("POST", &m_list, "", Some("application/json"), &cfg)
        .unwrap_err();
    assert_eq!(err_405.status, 405);

    // Missing Content-Type on POST resolve -> 415
    let RouteMatch::Matched(m_res) = match_route("/api/v1/attention/item_1/resolve") else {
        panic!("expected OwnerAttentionResolve");
    };
    let err_415 = m_res
        .id
        .validate_stage3("POST", &m_res, "", None, &cfg)
        .unwrap_err();
    assert_eq!(err_415.status, 415);

    // Valid & invalid query params
    let ok_qp = QueryParams::parse_strict("sinceSeq=5&state=open&kind=bot_question&botId=bot_1&limit=200").unwrap();
    let parsed = parse_attention_list_query(&ok_qp).unwrap();
    assert_eq!(parsed.since_seq, Some(5));
    assert_eq!(parsed.state.as_deref(), Some("open"));
    assert_eq!(parsed.kind.as_deref(), Some("bot_question"));
    assert_eq!(parsed.bot_id.as_deref(), Some("bot_1"));
    assert_eq!(parsed.limit, 200);

    assert!(parse_attention_list_query(&QueryParams::parse_strict("limit=201").unwrap()).is_err());
    assert!(parse_attention_list_query(&QueryParams::parse_strict("limit=0").unwrap()).is_err());
    assert!(parse_attention_list_query(&QueryParams::parse_strict("sinceSeq=-1").unwrap()).is_err());
    assert!(parse_attention_list_query(&QueryParams::parse_strict("kind=bogus").unwrap()).is_err());
    assert!(parse_attention_list_query(&QueryParams::parse_strict("state=bogus").unwrap()).is_err());
}

#[tokio::test]
async fn attention_ws_welcome_broadcasts_delta_sync_ack_and_resolves() {
    let meta = new_meta();
    let clock = TestClock::new(100_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);

    // Register BOTH a NodeBrowser and a CloudBrowser socket.
    transport.register(mk_browser_att("nb_1", WsKind::NodeBrowser, clock.now_ms()));
    transport.register(mk_browser_att("cb_1", WsKind::CloudBrowser, clock.now_ms()));

    // Initial browser welcome frames carry `attentionSeq: 0`.
    let nb_welcome: Value =
        serde_json::from_str(&build_node_browser_initial_frames(&meta, &transport)[0]).unwrap();
    let cb_welcome: Value =
        serde_json::from_str(&build_cloud_browser_initial_frames(&meta)[0]).unwrap();
    assert_eq!(nb_welcome["type"], "welcome");
    assert_eq!(nb_welcome["attentionSeq"], 0);
    assert_eq!(cb_welcome["type"], "welcome");
    assert_eq!(cb_welcome["attentionSeq"], 0);

    let bot_val = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "Ops Bot".into(),
            slug: Some("opsbot".into()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("operator".into()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            enabled: Some(true),
            project_ids: None,
        },
    )
    .unwrap();
    let bot_id = bot_val["bot"]["id"].as_str().unwrap().to_owned();
    let conv_id = create_active_bot_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        &bot_id,
        CloudOwnerKind::BotPersistent,
        CloudTrustClass::OwnerTrusted,
        "Ops Chat",
    );

    // 1. Project a `host_approval` -> bumps seq to 1 and broadcasts `attention_updated` to BOTH browsers.
    let p1 = do_cloud_conv_approval_projection(
        &meta,
        &clock,
        Some(&transport),
        &CloudConvApprovalProjectionRpcReq {
            item_id: "appr_ws_1".into(),
            kind: "host_approval".into(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            source: Some("conv".into()),
            priority: Some("high".into()),
            state: "open".into(),
            tool_name: Some("agent_spawn".into()),
            title: Some("Approve agent_spawn".into()),
            target_summary: Some("Spawn worker".into()),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert!(p1.ok);
    assert_eq!(p1.outcome, "inserted");
    assert_eq!(p1.attention_seq, 1);

    for cid in ["nb_1", "cb_1"] {
        let frames = transport.sent_frames_for(cid);
        assert_eq!(frames.len(), 1, "expected 1 broadcast on {cid}");
        assert_eq!(frames[0]["type"], "attention_updated");
        assert_eq!(frames[0]["attentionSeq"], 1);
        assert_eq!(frames[0]["itemId"], "appr_ws_1");
        assert_eq!(frames[0]["kind"], "host_approval");
        assert_eq!(frames[0]["state"], "open");
        assert_eq!(frames[0]["convId"], conv_id);
        assert_eq!(frames[0]["botId"], bot_id);
    }

    // Stale rev replay MUST NOT bump `attentionSeq` or broadcast!
    transport.clear_sent();
    let stale = do_cloud_conv_approval_projection(
        &meta,
        &clock,
        Some(&transport),
        &CloudConvApprovalProjectionRpcReq {
            item_id: "appr_ws_1".into(),
            kind: "host_approval".into(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            state: "open".into(),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(stale.outcome, "ignored_stale_rev");
    assert_eq!(stale.attention_seq, 1);
    assert!(transport.sent_frames_for("nb_1").is_empty());
    assert!(transport.sent_frames_for("cb_1").is_empty());

    // Direct `PikaDO` resolve on `host_approval` MUST return `409 approval_owned_by_conversation_do`,
    // and legacy `/api/v1/bots/:id/needs/:needId/resolve` MUST keep returning `409 approval_owned_by_conversation_do`!
    let err_host = resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "appr_ws_1",
        &AttentionResolveRequest {
            action: "approve".into(),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(err_host.status, 409);
    assert_eq!(err_host.code, "approval_owned_by_conversation_do");

    let err_legacy = resolve_bot_need(
        &meta,
        &clock,
        &transport,
        &bot_id,
        "appr_ws_1",
        ResolveNeedRequest {
            status: "resolved".into(),
            resolution: None,
        },
    )
    .unwrap_err();
    assert_eq!(err_legacy.status, 409);
    assert_eq!(err_legacy.code, "approval_owned_by_conversation_do");

    // `GET /api/v1/bots/:id/needs` surfaces enriched `BotAttentionView` fields.
    let bot_needs = list_bot_needs(&meta, &bot_id, Some("open")).unwrap();
    assert_eq!(bot_needs["needs"][0]["attentionSeq"], 1);
    assert_eq!(bot_needs["needs"][0]["source"], "conv");
    assert_eq!(bot_needs["needs"][0]["priority"], "high");
    assert_eq!(bot_needs["needs"][0]["title"], "Approve agent_spawn");

    // 2. `bot_memory_proposal` approve writes archival `memory_notes` under `bot:<botId>` in ONE TX!
    clock.advance(1_000);
    let p_mem = do_cloud_conv_approval_projection(
        &meta,
        &clock,
        Some(&transport),
        &CloudConvApprovalProjectionRpcReq {
            item_id: "memprop_1".into(),
            kind: "bot_memory_proposal".into(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            source: Some("conv".into()),
            state: "open".into(),
            title: Some("Deploy runbook".into()),
            body: Some("Always verify canary metrics before promoting.".into()),
            metadata: Some(json!({
                "title": "Deploy runbook",
                "body": "Always verify canary metrics before promoting.",
                "hook": "canary check before promote",
                "category": "project"
            })),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(p_mem.attention_seq, 2);

    transport.clear_sent();
    let res_mem = resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "memprop_1",
        &AttentionResolveRequest {
            action: "approve".into(),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(res_mem.ok);
    assert_eq!(res_mem.item.state, "resolved");
    assert_eq!(res_mem.attention_seq, 3);
    let note_id = res_mem.note_id.clone().expect("memory note must be created");
    assert_eq!(transport.sent_frames_for("nb_1").len(), 1);
    assert_eq!(transport.sent_frames_for("cb_1").len(), 1);

    // Verify note actually exists in `memory_notes` under `bot:<botId>`!
    let bot_scope = MemoryScope {
        key: format!("bot:{bot_id}"),
        kind: BOT_SCOPE_KIND.to_owned(),
        label: "Ops Bot".to_owned(),
    };
    let mem_view = meta
        .read(|r| Ok(read_cloud_scoped_memory_bounded_tx(r, &bot_scope, None).unwrap()))
        .unwrap();
    let notes = mem_view["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0]["id"], note_id);
    assert_eq!(mem_view["scope"], format!("bot:{bot_id}"));
    assert_eq!(notes[0]["title"], "Deploy runbook");

    // Idempotent retry on approved memory proposal MUST NOT duplicate the note or bump seq!
    let res_mem_dup = resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "memprop_1",
        &AttentionResolveRequest {
            action: "approve".into(),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(res_mem_dup.already_resolved);
    assert_eq!(res_mem_dup.attention_seq, 3);
    let mem_view_after = meta
        .read(|r| Ok(read_cloud_scoped_memory_bounded_tx(r, &bot_scope, None).unwrap()))
        .unwrap();
    assert_eq!(mem_view_after["notes"].as_array().unwrap().len(), 1);

    // 3. `bot_question` lookup + local answer resolve + `doc_proposal` dismiss.
    let p_q = do_cloud_conv_approval_projection(
        &meta,
        &clock,
        Some(&transport),
        &CloudConvApprovalProjectionRpcReq {
            item_id: "q_1".into(),
            kind: "bot_question".into(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            source: Some("conv".into()),
            state: "open".into(),
            title: Some("Which region?".into()),
            body: Some("Deploy to us-east or eu-west?".into()),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(p_q.attention_seq, 4);

    let lookup = do_attention_lookup(
        &meta,
        &AttentionLookupRpcReq {
            item_id: "q_1".into(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(lookup.kind, "bot_question");
    assert_eq!(lookup.conv_id.as_deref(), Some(conv_id.as_str()));

    let res_q = resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "q_1",
        &AttentionResolveRequest {
            action: "answer".into(),
            answers: Some(vec!["us-east".into()]),
            from: Some("chat".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(res_q.item.state, "resolved");
    assert_eq!(res_q.item.question.answers, Some(vec!["us-east".to_owned()]));
    assert_eq!(res_q.item.question.answered_from.as_deref(), Some("chat"));
    assert!(res_q.item.resolution.is_none());
    assert_eq!(res_q.attention_seq, 5);

    // 4. `GET /api/v1/attention?sinceSeq=2` delta sync returns exact items + closed tombstones.
    let delta = list_attention(
        &meta,
        &AttentionListQuery {
            since_seq: Some(2),
            limit: 50,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(delta.attention_seq, 5);
    assert!(!delta.has_more);
    assert_eq!(delta.items.len(), 2);
    assert_eq!(delta.items[0].item_id, "memprop_1");
    assert_eq!(delta.items[1].item_id, "q_1");
    assert_eq!(delta.closed.len(), 2);
    assert_eq!(delta.closed[0].item_id, "memprop_1");
    assert_eq!(delta.closed[0].closed_state, "resolved");
    assert_eq!(delta.closed[1].item_id, "q_1");
    assert_eq!(delta.closed[1].closed_state, "resolved");

    // Browser welcome now reflects updated head `attentionSeq: 5`!
    let nb_welcome_after: Value =
        serde_json::from_str(&build_node_browser_initial_frames(&meta, &transport)[0]).unwrap();
    assert_eq!(nb_welcome_after["attentionSeq"], 5);

    // 5. HTTP dispatch through `handle_http_request_with_ctx` for `GET /api/v1/attention` and `POST /api/v1/attention/ack`.
    let caps = IsolateCaps::for_role(IsolateRole::PikaDo);
    let prices = PriceTable::default();
    let engine_cfg = EngineConfig::edge_default();
    let req_get = HttpRequest {
        method: "GET".into(),
        rel_path: "/api/v1/attention".into(),
        query: "sinceSeq=2".into(),
        headers: Vec::new(),
        body: Vec::new(),
        url_scheme: "https".into(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (resp_get, _) = handle_http_request_with_ctx(
        &cfg,
        &engine_cfg,
        &meta,
        &NoObjects,
        &NoopZstd,
        &clock,
        &ids,
        &caps,
        &prices,
        &transport,
        None,
        &HandlerContext::default(),
        "default",
        &req_get,
    )
    .await;
    assert_eq!(resp_get.status, 200);
    let get_json: Value = serde_json::from_slice(&resp_get.body).unwrap();
    assert_eq!(get_json["attentionSeq"], 5);
    assert_eq!(get_json["items"].as_array().unwrap().len(), 2);
    assert_eq!(get_json["closed"].as_array().unwrap().len(), 2);

    let req_ack = HttpRequest {
        method: "POST".into(),
        rel_path: "/api/v1/attention/ack".into(),
        query: String::new(),
        headers: vec![("content-type".into(), "application/json".into())],
        body: br#"{"attentionSeq":5}"#.to_vec(),
        url_scheme: "https".into(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (resp_ack, _) = handle_http_request_with_ctx(
        &cfg,
        &engine_cfg,
        &meta,
        &NoObjects,
        &NoopZstd,
        &clock,
        &ids,
        &caps,
        &prices,
        &transport,
        None,
        &HandlerContext::default(),
        "default",
        &req_ack,
    )
    .await;
    assert_eq!(resp_ack.status, 200);
    let ack_json: Value = serde_json::from_slice(&resp_ack.body).unwrap();
    assert_eq!(ack_json["ok"], true);
    assert_eq!(ack_json["ackedSeq"], 5);
    assert_eq!(ack_attention(&meta, 2).unwrap(), 5);

    // 6. `delete_bot` broadcasts `cancelled` updates and populates `attention_closed`.
    transport.clear_sent();
    delete_bot(&meta, &clock, &transport, &bot_id).unwrap();
    let del_frames = transport.sent_frames_for("nb_1");
    assert!(!del_frames.is_empty());
    assert!(del_frames.iter().all(|f| f["state"] == "cancelled"));
}

#[test]
fn incident_attention_bot_paused_bot_failure_node_offline_and_quota_reopen() {
    let meta = new_meta();
    let clock = TestClock::new(500_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);

    transport.register(mk_browser_att("cb_inc", WsKind::CloudBrowser, clock.now_ms()));

    // Register a node that is currently offline.
    let node_val = http_node_create(&meta, &clock, &ids, "MacStudio", Some("studio.local")).unwrap();
    let node_id = node_val["id"].as_str().unwrap().to_owned();

    let bot_val = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "Incident Bot".into(),
            slug: Some("incbot".into()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("operator".into()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            enabled: Some(true),
            project_ids: None,
        },
    )
    .unwrap();
    let bot_id = bot_val["bot"]["id"].as_str().unwrap().to_owned();

    // 1. `stop_bot` with offline node -> projects `bot_paused` + broadcasts WS.
    transport.clear_sent();
    stop_bot(&meta, &clock, &transport, &bot_id).unwrap();
    let paused_list = list_attention(
        &meta,
        &AttentionListQuery {
            state: Some("open".into()),
            kind: Some("bot_paused".into()),
            limit: 20,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(paused_list.items.len(), 1);
    assert!(paused_list.items[0].body.as_deref().unwrap().contains("MacStudio"));
    assert!(
        transport
            .sent_frames_for("cb_inc")
            .iter()
            .any(|f| f["kind"] == "bot_paused" && f["state"] == "open")
    );

    // `resume_bot_with_transport` auto-resolves open `bot_paused` + broadcasts WS.
    transport.clear_sent();
    resume_bot_with_transport(&meta, &clock, &transport, &bot_id).unwrap();
    let paused_after = list_attention(
        &meta,
        &AttentionListQuery {
            state: Some("open".into()),
            kind: Some("bot_paused".into()),
            limit: 20,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(paused_after.items.is_empty());
    assert!(
        transport
            .sent_frames_for("cb_inc")
            .iter()
            .any(|f| f["kind"] == "bot_paused" && f["state"] == "resolved")
    );

    // 2. `bot_failure` on `do_cloud_conv_meta` Error + auto-resolve on Idle recovery.
    let conv_id = create_active_bot_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        &bot_id,
        CloudOwnerKind::BotPersistent,
        CloudTrustClass::OwnerTrusted,
        "Worker Conv",
    );
    transport.clear_sent();
    do_cloud_conv_meta(
        &meta,
        &transport,
        &clock,
        &CloudConvMetaRpcReq {
            id: conv_id.clone(),
            archive_epoch: 1,
            meta_seq: 1,
            status: Some(CloudConversationStatus::Error),
            last_error: Some(Some("Upstream LLM 503".into())),
            archive_state: None,
            auto_name: None,
            last_turn_at: None,
            storage_bytes: None,
            storage_limit_bytes: None,
        },
    )
    .into_result()
    .unwrap();
    let failures = list_attention(
        &meta,
        &AttentionListQuery {
            state: Some("open".into()),
            kind: Some("bot_failure".into()),
            limit: 20,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(failures.items.len(), 1);
    assert_eq!(failures.items[0].priority, "high");
    assert_eq!(failures.items[0].body.as_deref(), Some("Upstream LLM 503"));
    assert!(
        transport
            .sent_frames_for("cb_inc")
            .iter()
            .any(|f| f["kind"] == "bot_failure" && f["state"] == "open")
    );

    // Recovering to Idle with `last_error: None` auto-resolves open `bot_failure`!
    transport.clear_sent();
    do_cloud_conv_meta(
        &meta,
        &transport,
        &clock,
        &CloudConvMetaRpcReq {
            id: conv_id.clone(),
            archive_epoch: 1,
            meta_seq: 2,
            status: Some(CloudConversationStatus::Idle),
            last_error: Some(None),
            archive_state: None,
            auto_name: None,
            last_turn_at: None,
            storage_bytes: None,
            storage_limit_bytes: None,
        },
    )
    .into_result()
    .unwrap();
    assert!(
        list_attention(
            &meta,
            &AttentionListQuery {
                state: Some("open".into()),
                kind: Some("bot_failure".into()),
                limit: 20,
                ..Default::default()
            },
        )
        .unwrap()
        .items
        .is_empty()
    );
    assert!(
        transport
            .sent_frames_for("cb_inc")
            .iter()
            .any(|f| f["kind"] == "bot_failure" && f["state"] == "resolved")
    );

    // 3. `node_offline` on disconnect when node has an active `node_online` wait or live Bot binding,
    //    auto-resolved on node reconnect `hello`!
    meta.tx(|tx| {
        catalog::register_wait_tx(
            tx,
            &RegisterWaitParams {
                wait_id: "w_offline_1".into(),
                kind: WaitKind::NodeOnline,
                conversation_id: conv_id.clone(),
                bot_id: Some(bot_id.clone()),
                target_node_id: Some(node_id.clone()),
                occurrence_id: "occ_w_1".into(),
                ttl_ms: Some(600_000),
                target_node_already_online: false,
                trigger_kind: Some("owner_chat".into()),
                target_doc_id: None,
                target_room: None,
                bot_epoch: Some(1),
            },
            clock.now_ms(),
        )?;
        Ok(())
    })
    .unwrap();

    transport.register(mk_node_att("node_conn_1", &node_id, clock.now_ms(), true));
    transport.clear_sent();
    on_ws_close_at(&meta, &transport, "node_conn_1", clock.advance(1_000)).unwrap();
    let offline_items = list_attention(
        &meta,
        &AttentionListQuery {
            state: Some("open".into()),
            kind: Some("node_offline".into()),
            limit: 20,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(offline_items.items.len(), 1);
    assert_eq!(offline_items.items[0].node_id.as_deref(), Some(node_id.as_str()));
    assert!(
        transport
            .sent_frames_for("cb_inc")
            .iter()
            .any(|f| f["kind"] == "node_offline" && f["state"] == "open")
    );

    // Node reconnects via `hello` -> auto-resolves open `node_offline`!
    transport.register(mk_node_att("node_conn_2", &node_id, clock.advance(1_000), false));
    transport.clear_sent();
    on_ws_message(
        &meta,
        &transport,
        &clock,
        &ids,
        "node_conn_2",
        r#"{"type":"hello","capabilities":["cloud_agent_v1"],"pairingGen":1}"#,
    )
    .unwrap();
    assert!(
        list_attention(
            &meta,
            &AttentionListQuery {
                state: Some("open".into()),
                kind: Some("node_offline".into()),
                limit: 20,
                ..Default::default()
            },
        )
        .unwrap()
        .items
        .is_empty()
    );
    assert!(
        transport
            .sent_frames_for("cb_inc")
            .iter()
            .any(|f| f["kind"] == "node_offline" && f["state"] == "resolved")
    );

    // Also test `node_offline` triggered purely by a live Bot turn binding (no active wait).
    meta.tx(|tx| {
        catalog::cancel_wait_tx(tx, "w_offline_1", clock.now_ms())?;
        catalog::record_cloud_agent_turn_binding_tx(
            tx,
            &CloudAgentTurnBindingRow {
                node_id: node_id.clone(),
                session_id: "sess_bind_1".into(),
                controller_gen: 1,
                issuing_admission_id: "adm_bind_1".into(),
                conversation_id: conv_id.clone(),
                bot_id: Some(bot_id.clone()),
                bot_epoch: Some(1),
                trigger_kind: "owner_chat".into(),
                trust_class: "owner_trusted".into(),
                project_id: None,
                target_doc_id: None,
                target_room: None,
                parent_hops: 0,
                allowed_memory_scopes_json: "[]".into(),
                created_at: clock.now_ms(),
                updated_at: clock.now_ms(),
            },
        )?;
        Ok(())
    })
    .unwrap();
    on_ws_close_at(&meta, &transport, "node_conn_2", clock.advance(1_000)).unwrap();
    let offline_from_binding = list_attention(
        &meta,
        &AttentionListQuery {
            state: Some("open".into()),
            kind: Some("node_offline".into()),
            limit: 20,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(offline_from_binding.items.len(), 1);

    // 4. `isolated_quota_full` dismiss-then-reopen through `do_cloud_conv_create_with_ws`!
    for i in 0..128 {
        create_active_bot_conv(
            &meta,
            &cfg,
            &clock,
            &ids,
            &bot_id,
            CloudOwnerKind::BotAutomated,
            CloudTrustClass::UntrustedExternal,
            &format!("Auto {i}"),
        );
    }
    transport.clear_sent();
    let quota_err1 = do_cloud_conv_create_with_ws(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        Some(&transport),
        &CloudConvCreateRpcReq {
            uid: "default".into(),
            name: Some("Auto 129".into()),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(quota_err1.status, 429);

    let q_open_1 = list_attention(
        &meta,
        &AttentionListQuery {
            state: Some("open".into()),
            kind: Some("isolated_quota_full".into()),
            limit: 20,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(q_open_1.items.len(), 1);
    let first_quota_id = q_open_1.items[0].item_id.clone();
    assert_eq!(q_open_1.items[0].priority, "high");
    assert!(
        transport
            .sent_frames_for("cb_inc")
            .iter()
            .any(|f| f["kind"] == "isolated_quota_full" && f["itemId"] == first_quota_id)
    );

    // Dismiss it, then hit quota again -> MUST mint a fresh itemId and re-surface cleanly!
    resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        &first_quota_id,
        &AttentionResolveRequest {
            action: "dismiss".into(),
            reason: Some("clearing slots".into()),
            ..Default::default()
        },
    )
    .unwrap();

    let _ = do_cloud_conv_create_with_ws(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        Some(&transport),
        &CloudConvCreateRpcReq {
            uid: "default".into(),
            name: Some("Auto 130".into()),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id),
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();

    let q_open_2 = list_attention(
        &meta,
        &AttentionListQuery {
            state: Some("open".into()),
            kind: Some("isolated_quota_full".into()),
            limit: 20,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(q_open_2.items.len(), 1);
    assert_ne!(q_open_2.items[0].item_id, first_quota_id);
}

#[tokio::test]
async fn conversation_delete_closes_open_attention_items_broadcasts_ws_and_rejects_late_projections() {
    let meta = new_meta();
    let clock = TestClock::new(200_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let engine_cfg = EngineConfig::edge_default();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);

    transport.register(mk_browser_att("nb_del", WsKind::NodeBrowser, clock.now_ms()));
    transport.register(mk_browser_att("cb_del", WsKind::CloudBrowser, clock.now_ms()));

    let bot_val = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "Cleanup Bot".into(),
            slug: Some("cleanbot".into()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("operator".into()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            enabled: Some(true),
            project_ids: None,
        },
    )
    .unwrap();
    let bot_id = bot_val["bot"]["id"].as_str().unwrap().to_owned();
    let conv_id = create_active_bot_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        &bot_id,
        CloudOwnerKind::BotPersistent,
        CloudTrustClass::OwnerTrusted,
        "Delete Target Conv",
    );

    // Project open approval, executing approval, open question, and an already-terminal denied item.
    for (item_id, kind, state) in [
        ("appr_del_open", "host_approval", "open"),
        ("appr_del_exec", "host_approval", "executing"),
        ("q_del_open", "bot_question", "open"),
        ("appr_del_denied", "host_approval", "denied"),
    ] {
        let p = do_cloud_conv_approval_projection(
            &meta,
            &clock,
            Some(&transport),
            &CloudConvApprovalProjectionRpcReq {
                item_id: item_id.into(),
                kind: kind.into(),
                conv_id: Some(conv_id.clone()),
                bot_id: Some(bot_id.clone()),
                state: state.into(),
                title: Some(format!("Item {item_id}")),
                proj_rev: 1,
                ..Default::default()
            },
        )
        .into_result()
        .unwrap();
        assert!(p.ok);
    }

    let seq_before = meta.read(catalog::get_attention_seq).unwrap() as i64;
    transport.clear_sent();
    clock.advance(1_000);

    let del_resp = do_cloud_conv_delete_with_ws(
        &meta,
        &engine_cfg,
        &clock,
        Some(&transport),
        &CloudConvDeleteRpcReq {
            uid: "default".into(),
            id: conv_id.clone(),
            drain_mode: false,
            expected_sealed_entry_id: None,
            expected_sealed_sha256: None,
        },
    )
    .into_result()
    .unwrap();
    assert!(!del_resp.already_deleted);

    // Open list MUST be empty.
    let open_list = list_attention(
        &meta,
        &AttentionListQuery {
            state: Some("open".into()),
            limit: 50,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(open_list.items.is_empty());

    // Delta sync `GET /api/v1/attention?sinceSeq=<before>` returns all 3 cancelled items in `closed[]`.
    let delta = list_attention(
        &meta,
        &AttentionListQuery {
            since_seq: Some(seq_before),
            limit: 50,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(delta.closed.len(), 3);
    assert!(delta.closed.iter().all(|c| c.closed_state == "cancelled"));
    let closed_ids: std::collections::BTreeSet<&str> =
        delta.closed.iter().map(|c| c.item_id.as_str()).collect();
    assert_eq!(
        closed_ids,
        std::collections::BTreeSet::from(["appr_del_open", "appr_del_exec", "q_del_open"])
    );

    // Both browser tabs received 3 `attention_updated` cancellation broadcasts!
    for cid in ["nb_del", "cb_del"] {
        let frames = transport.sent_frames_for(cid);
        assert_eq!(frames.len(), 3, "expected 3 cancellation frames on {cid}");
        assert!(frames.iter().all(|f| {
            f["type"] == "attention_updated"
                && f["state"] == "cancelled"
                && f["convId"] == conv_id
        }));
    }

    // A late non-terminal projection racing after deletion MUST be rejected with 410!
    let late_err = do_cloud_conv_approval_projection(
        &meta,
        &clock,
        Some(&transport),
        &CloudConvApprovalProjectionRpcReq {
            item_id: "appr_late_race".into(),
            kind: "host_approval".into(),
            conv_id: Some(conv_id),
            bot_id: Some(bot_id),
            state: "open".into(),
            title: Some("Late approval".into()),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(late_err.status, 410);
    assert_eq!(late_err.code, "conversation_deleted");
}

#[tokio::test]
async fn bot_memory_proposal_exact_cap_no_truncation_and_over_cap_rejected_400() {
    let meta = new_meta();
    let clock = TestClock::new(300_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let engine_cfg = EngineConfig::edge_default();
    let caps = IsolateCaps::for_role(IsolateRole::PikaDo);
    let prices = PriceTable::default();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);

    let bot_val = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "Memory Bot".into(),
            slug: Some("membot".into()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("proposer".into()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            enabled: Some(true),
            project_ids: None,
        },
    )
    .unwrap();
    let bot_id = bot_val["bot"]["id"].as_str().unwrap().to_owned();
    let conv_id = create_active_bot_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        &bot_id,
        CloudOwnerKind::BotPersistent,
        CloudTrustClass::OwnerTrusted,
        "Memory Conv",
    );

    // Exact 120-char multi-byte title, exact 150-char multi-byte hook, exact 8,192-byte multi-byte body.
    let title_prefix = "记忆标题—"; // 5 Unicode chars (15 UTF-8 bytes)
    let exact_title = format!(
        "{title_prefix}{}",
        "T".repeat(MAX_MEMORY_TITLE_CHARS - title_prefix.chars().count())
    );
    assert_eq!(exact_title.chars().count(), MAX_MEMORY_TITLE_CHARS);

    let hook_prefix = "检索钩子—"; // 5 Unicode chars
    let exact_hook = format!(
        "{hook_prefix}{}",
        "H".repeat(MAX_MEMORY_HOOK_CHARS - hook_prefix.chars().count())
    );
    assert_eq!(exact_hook.chars().count(), MAX_MEMORY_HOOK_CHARS);

    let body_prefix = "中文记忆内容🚀—"; // 25 UTF-8 bytes (3*6 + 4 + 3)
    let body_suffix = "—TAIL_MARKER";
    let pad_bytes = MAX_MEMORY_BODY_BYTES - body_prefix.len() - body_suffix.len();
    let exact_body = format!("{body_prefix}{}{body_suffix}", "b".repeat(pad_bytes));
    assert_eq!(exact_body.len(), MAX_MEMORY_BODY_BYTES);
    assert_eq!(MAX_MEMORY_BODY_BYTES, 8_192);
    assert_eq!(MAX_MEMORY_TITLE_CHARS, 120);
    assert_eq!(MAX_MEMORY_HOOK_CHARS, 150);

    // 1. Project & approve at exact cap (without duplicating `body` in `metadata`, matching `pika-conv`).
    let proj_ok = do_cloud_conv_approval_projection(
        &meta,
        &clock,
        Some(&transport),
        &CloudConvApprovalProjectionRpcReq {
            item_id: "memprop_exact_1".into(),
            kind: "bot_memory_proposal".into(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            source: Some("conv".into()),
            state: "open".into(),
            tool_name: Some("bot_propose_memory".into()),
            title: Some(exact_title.clone()),
            body: Some(exact_body.clone()),
            target_summary: Some(format!("Memory proposal: {exact_title}")),
            metadata: Some(json!({
                "title": exact_title,
                "hook": exact_hook,
                "category": "project",
                "scopeKey": format!("bot:{bot_id}"),
            })),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert!(proj_ok.ok);
    assert_eq!(proj_ok.outcome, "inserted");

    let req_approve = HttpRequest {
        method: "POST".into(),
        rel_path: "/api/v1/attention/memprop_exact_1/resolve".into(),
        query: String::new(),
        headers: vec![("content-type".into(), "application/json".into())],
        body: br#"{"action":"approve"}"#.to_vec(),
        url_scheme: "https".into(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (resp_approve, _) = handle_http_request_with_ctx(
        &cfg,
        &engine_cfg,
        &meta,
        &NoObjects,
        &NoopZstd,
        &clock,
        &ids,
        &caps,
        &prices,
        &transport,
        None,
        &HandlerContext::default(),
        "default",
        &req_approve,
    )
    .await;
    assert_eq!(resp_approve.status, 200, "{}", String::from_utf8_lossy(&resp_approve.body));
    let approve_json: Value = serde_json::from_slice(&resp_approve.body).unwrap();
    let note_id = approve_json["noteId"].as_str().expect("noteId required");

    let (stored_title, stored_hook, stored_body): (String, String, String) = meta
        .read(|r| {
            let row = r
                .query_opt(
                    "SELECT title, hook, body FROM memory_notes WHERE id = ?1",
                    &[pika_core::traits::SqlVal::Text(note_id.to_owned())],
                )?
                .expect("memory_notes row must exist");
            Ok((
                row.get_str(0)?.to_owned(),
                row.get_str(1)?.to_owned(),
                row.get_str(2)?.to_owned(),
            ))
        })
        .unwrap();
    assert_eq!(stored_title, exact_title);
    assert_eq!(stored_hook, exact_hook);
    assert_eq!(stored_body, exact_body);
    assert_eq!(stored_body.len(), MAX_MEMORY_BODY_BYTES);
    assert!(stored_body.ends_with(body_suffix));

    // Also verify legacy payload shape (where `metadata.body` duplicates the exact 8,192-byte body)
    // passes `check_attention_row_bound` and approves with zero truncation!
    let proj_legacy_ok = do_cloud_conv_approval_projection(
        &meta,
        &clock,
        Some(&transport),
        &CloudConvApprovalProjectionRpcReq {
            item_id: "memprop_exact_legacy_1".into(),
            kind: "bot_memory_proposal".into(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            source: Some("conv".into()),
            state: "open".into(),
            tool_name: Some("bot_propose_memory".into()),
            title: Some(exact_title.clone()),
            body: Some(exact_body.clone()),
            metadata: Some(json!({
                "title": exact_title,
                "body": exact_body,
                "hook": exact_hook,
                "category": "reference",
            })),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert!(proj_legacy_ok.ok);
    let legacy_res = resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "memprop_exact_legacy_1",
        &AttentionResolveRequest {
            action: "approve".into(),
            ..Default::default()
        },
    )
    .unwrap();
    let legacy_note_id = legacy_res.note_id.expect("legacy noteId required");
    let legacy_stored_body: String = meta
        .read(|r| {
            r.query_scalar(
                "SELECT body FROM memory_notes WHERE id = ?1",
                &[pika_core::traits::SqlVal::Text(legacy_note_id)],
            )
        })
        .unwrap()
        .expect("legacy note body must exist");
    assert_eq!(legacy_stored_body, exact_body);
    assert_eq!(legacy_stored_body.len(), MAX_MEMORY_BODY_BYTES);

    // 2. Projection ingest MUST reject over-cap (`8,193` bytes, `121` title chars, `151` hook chars) with 400!
    let over_body = format!("{exact_body}x");
    assert_eq!(over_body.len(), MAX_MEMORY_BODY_BYTES + 1);
    let proj_over_body = do_cloud_conv_approval_projection(
        &meta,
        &clock,
        Some(&transport),
        &CloudConvApprovalProjectionRpcReq {
            item_id: "memprop_over_body_proj".into(),
            kind: "bot_memory_proposal".into(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            state: "open".into(),
            title: Some("Valid title".into()),
            body: Some(over_body.clone()),
            metadata: Some(json!({ "title": "Valid title" })),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(proj_over_body.status, 400);
    assert_eq!(proj_over_body.code, "bad_request");

    let over_title = format!("{exact_title}Z");
    let proj_over_title = do_cloud_conv_approval_projection(
        &meta,
        &clock,
        Some(&transport),
        &CloudConvApprovalProjectionRpcReq {
            item_id: "memprop_over_title_proj".into(),
            kind: "bot_memory_proposal".into(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            state: "open".into(),
            title: Some(over_title.clone()),
            body: Some("Valid body".into()),
            metadata: Some(json!({ "title": over_title })),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(proj_over_title.status, 400);
    assert_eq!(proj_over_title.code, "bad_request");

    let over_hook = format!("{exact_hook}Q");
    let proj_over_hook = do_cloud_conv_approval_projection(
        &meta,
        &clock,
        Some(&transport),
        &CloudConvApprovalProjectionRpcReq {
            item_id: "memprop_over_hook_proj".into(),
            kind: "bot_memory_proposal".into(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            state: "open".into(),
            title: Some("Valid title".into()),
            body: Some("Valid body".into()),
            metadata: Some(json!({ "title": "Valid title", "hook": over_hook })),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(proj_over_hook.status, 400);
    assert_eq!(proj_over_hook.code, "bad_request");

    // 3. Even if a tampered or pre-upgrade over-cap row already exists in `attention_items`,
    //    approving it MUST return explicit `400 bad_request` (NEVER silently truncate or save)!
    for (item_id, row_title, row_body, row_meta) in [
        (
            "memprop_tampered_body",
            "Tampered body",
            over_body.as_str(),
            json!({ "title": "Tampered body" }),
        ),
        (
            "memprop_tampered_title",
            over_title.as_str(),
            "Valid body",
            json!({ "title": over_title }),
        ),
        (
            "memprop_tampered_hook",
            "Tampered hook",
            "Valid body",
            json!({ "title": "Tampered hook", "hook": over_hook }),
        ),
    ] {
        meta.tx(|tx| {
            catalog::upsert_attention_item_monotone_tx(
                tx,
                &catalog::AttentionItemRow {
                    item_id: item_id.into(),
                    kind: "bot_memory_proposal".into(),
                    conv_id: Some(conv_id.clone()),
                    bot_id: Some(bot_id.clone()),
                    state: "open".into(),
                    tool_name: Some("bot_propose_memory".into()),
                    frozen_policy_target_json: None,
                    target_summary: Some("Tampered proposal".into()),
                    expires_at: None,
                    proj_rev: 1,
                    created_at: clock.now_ms(),
                    updated_at: clock.now_ms(),
                    source: "conv".into(),
                    title: Some(row_title.into()),
                    body: Some(row_body.into()),
                    metadata_json: Some(row_meta.to_string()),
                    resolution: None,
                    resolved_at: None,
                    node_id: None,
                    doc_id: None,
                    priority: "normal".into(),
                    attention_seq: 0,
                },
            )?;
            Ok(())
        })
        .unwrap();

        let err = resolve_attention_item(
            &meta,
            &clock,
            &ids,
            &transport,
            item_id,
            &AttentionResolveRequest {
                action: "approve".into(),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(err.status, 400, "item {item_id} should reject with 400");
        assert_eq!(err.code, "bad_request", "item {item_id} should reject with bad_request");

        // Item remains `open` and NO extra `memory_notes` row was written!
        let stored = meta
            .read(|r| catalog::get_attention_item(r, item_id))
            .unwrap()
            .unwrap();
        assert_eq!(stored.state, "open");
    }

    let total_notes: i64 = meta
        .read(|r| r.query_scalar("SELECT COUNT(*) FROM memory_notes", &[]))
        .unwrap()
        .unwrap_or(0);
    assert_eq!(total_notes, 2, "only the two exact-cap approved proposals may exist in memory_notes");
}

struct EmptyObjects;

impl Objects for EmptyObjects {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        Err(ObjectsError::NotFound(key.to_owned()))
    }
    async fn put(&self, _key: &str, _data: Vec<u8>) -> ObjResult<()> {
        Ok(())
    }
    async fn create_multipart(&self, _key: &str) -> ObjResult<String> {
        Ok("upload_noop".to_owned())
    }
    async fn upload_multipart_part(
        &self,
        _key: &str,
        _upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<MultipartUploadedPart> {
        Ok(MultipartUploadedPart {
            part_number,
            etag: format!("etag-{part_number}"),
            size: data.len(),
        })
    }
    async fn complete_multipart(
        &self,
        _key: &str,
        _upload_id: &str,
        _parts: &[MultipartUploadedPart],
    ) -> ObjResult<()> {
        Ok(())
    }
    async fn abort_multipart(&self, _key: &str, _upload_id: &str) -> ObjResult<()> {
        Ok(())
    }
    async fn get_range(&self, key: &str, _start: u64, _end_exclusive: u64) -> ObjResult<Vec<u8>> {
        Err(ObjectsError::NotFound(key.to_owned()))
    }
    async fn get_stream<F>(&self, key: &str, _on_chunk: &mut F) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> anyhow::Result<()> + MaybeSend,
    {
        Err(ObjectsError::NotFound(key.to_owned()))
    }
    async fn delete_batch(&self, _keys: &[String]) -> ObjResult<()> {
        Ok(())
    }
    async fn list_page(
        &self,
        _prefix: &str,
        _cursor: Option<&str>,
        _limit: usize,
    ) -> ObjResult<ObjectListPage> {
        Ok(ObjectListPage {
            keys: Vec::new(),
            next_cursor: None,
        })
    }
}

fn seed_closed_tombstone(meta: &RusqliteMeta, item_id: &str, closed_at: i64) {
    meta.tx(|tx| {
        let _ = catalog::upsert_attention_item_monotone_tx(
            tx,
            &catalog::AttentionItemRow {
                item_id: item_id.to_owned(),
                kind: "bot_question".to_owned(),
                conv_id: None,
                bot_id: None,
                state: "resolved".to_owned(),
                tool_name: None,
                frozen_policy_target_json: None,
                target_summary: None,
                expires_at: None,
                proj_rev: 1,
                created_at: closed_at,
                updated_at: closed_at,
                source: "pika".to_owned(),
                title: Some(format!("Closed {item_id}")),
                body: None,
                metadata_json: None,
                resolution: Some("done".to_owned()),
                resolved_at: Some(closed_at),
                node_id: None,
                doc_id: None,
                priority: "normal".to_owned(),
                attention_seq: 0,
            },
        )?;
        Ok(())
    })
    .unwrap();
}

fn closed_tombstone_ids(meta: &RusqliteMeta) -> Vec<String> {
    meta.read(|r| {
        r.query_col(
            "SELECT item_id FROM attention_closed \
             WHERE attention_seq > 0 \
             ORDER BY attention_seq ASC, item_id ASC",
            &[],
        )
    })
    .unwrap()
}

#[tokio::test]
async fn attention_closed_maintenance_prunes_aged_tombstones_and_schedules_exact_deadline() {
    let retention = catalog::ATTENTION_CLOSED_RETENTION_MS;
    let engine_cfg = EngineConfig::edge_default();

    // --- 1. `plan_alarm_jobs` (Cloudflare `PikaDO::alarm()`) ---
    let meta = new_meta();
    let base: i64 = 1_750_000_000_000;
    let aged_old_ts = base - retention - 10_000;
    let aged_boundary_ts = base - retention - 1; // age == retention + 1 -> pruned
    let keep_boundary_ts = base - retention; // age == retention -> survives
    let recent_ts = base - 5_000;

    seed_closed_tombstone(&meta, "att_aged_old", aged_old_ts);
    seed_closed_tombstone(&meta, "att_aged_boundary", aged_boundary_ts);
    seed_closed_tombstone(&meta, "att_keep_boundary", keep_boundary_ts);
    seed_closed_tombstone(&meta, "att_recent", recent_ts);

    let plan1 = plan_alarm_jobs(&engine_cfg, &meta, base, "default").unwrap();
    assert_eq!(plan1.ws_pruned.pruned_attention_closed, 2);
    assert_eq!(
        closed_tombstone_ids(&meta),
        vec!["att_keep_boundary", "att_recent"]
    );
    // Oldest surviving tombstone is `att_keep_boundary` (closed_at = base - retention):
    // exact expiry timestamp is `closed_at + retention + 1 == base + 1`.
    assert_eq!(plan1.next_alarm_ms, Some(keep_boundary_ts + retention + 1));
    assert_eq!(plan1.next_alarm_ms, Some(base + 1));

    // At `base + 1`, `att_keep_boundary` hits `age == retention + 1` and is pruned,
    // while `att_recent` survives and `next_alarm_ms` advances to `recent_ts + retention + 1`.
    let plan2 = plan_alarm_jobs(&engine_cfg, &meta, base + 1, "default").unwrap();
    assert_eq!(plan2.ws_pruned.pruned_attention_closed, 1);
    assert_eq!(closed_tombstone_ids(&meta), vec!["att_recent"]);
    assert_eq!(plan2.next_alarm_ms, Some(recent_ts + retention + 1));

    // Exact boundary check on `att_recent`: at `age == retention`, it still survives.
    let plan_at_exact = plan_alarm_jobs(&engine_cfg, &meta, recent_ts + retention, "default").unwrap();
    assert_eq!(plan_at_exact.ws_pruned.pruned_attention_closed, 0);
    assert_eq!(closed_tombstone_ids(&meta), vec!["att_recent"]);
    assert_eq!(plan_at_exact.next_alarm_ms, Some(recent_ts + retention + 1));

    // At `age == retention + 1`, `att_recent` is pruned and `next_alarm_ms` becomes `None`.
    let plan_done = plan_alarm_jobs(&engine_cfg, &meta, recent_ts + retention + 1, "default").unwrap();
    assert_eq!(plan_done.ws_pruned.pruned_attention_closed, 1);
    assert!(closed_tombstone_ids(&meta).is_empty());
    assert_eq!(plan_done.next_alarm_ms, None);

    // --- 2. `run_alarm_tick` (native `pika-server`) ---
    let native_meta = new_meta();
    let clock = TestClock::new(base);
    let ids = SeqIds::new();
    let caps = IsolateCaps::for_role(IsolateRole::QueueWorker);
    let prices = PriceTable::default();
    let near_expiry_ts = base - retention + 3_600_000; // expires in 1h + 1ms (< DAILY_RECONCILE_MS)

    seed_closed_tombstone(&native_meta, "nat_aged_old", aged_old_ts);
    seed_closed_tombstone(&native_meta, "nat_aged_boundary", aged_boundary_ts);
    seed_closed_tombstone(&native_meta, "nat_keep_boundary", keep_boundary_ts);
    seed_closed_tombstone(&native_meta, "nat_near_expiry", near_expiry_ts);

    let tick1 = run_alarm_tick(
        &engine_cfg,
        &native_meta,
        &EmptyObjects,
        &NoopZstd,
        &clock,
        &ids,
        &caps,
        &prices,
        "default",
    )
    .await
    .unwrap();
    assert!(tick1.failures.is_empty(), "{:?}", tick1.failures);
    assert!(tick1.deferred.is_empty(), "{:?}", tick1.deferred);
    assert_eq!(tick1.ws_pruned.pruned_attention_closed, 2);
    assert_eq!(
        closed_tombstone_ids(&native_meta),
        vec!["nat_keep_boundary", "nat_near_expiry"]
    );
    assert_eq!(tick1.next_alarm_ms, Some(keep_boundary_ts + retention + 1));

    clock.set(base + 1);
    let tick2 = run_alarm_tick(
        &engine_cfg,
        &native_meta,
        &EmptyObjects,
        &NoopZstd,
        &clock,
        &ids,
        &caps,
        &prices,
        "default",
    )
    .await
    .unwrap();
    assert!(tick2.failures.is_empty(), "{:?}", tick2.failures);
    assert_eq!(tick2.ws_pruned.pruned_attention_closed, 1);
    assert_eq!(closed_tombstone_ids(&native_meta), vec!["nat_near_expiry"]);
    assert_eq!(tick2.next_alarm_ms, Some(near_expiry_ts + retention + 1));

    clock.set(near_expiry_ts + retention + 1);
    let tick3 = run_alarm_tick(
        &engine_cfg,
        &native_meta,
        &EmptyObjects,
        &NoopZstd,
        &clock,
        &ids,
        &caps,
        &prices,
        "default",
    )
    .await
    .unwrap();
    assert!(tick3.failures.is_empty(), "{:?}", tick3.failures);
    assert_eq!(tick3.ws_pruned.pruned_attention_closed, 1);
    assert!(closed_tombstone_ids(&native_meta).is_empty());
    assert_eq!(
        native_meta
            .read(|r| catalog::next_attention_closed_prune_ms(r, retention))
            .unwrap(),
        None
    );
    // Native tick only has the daily reconcile deadline remaining once `attention_closed` is empty.
    assert_eq!(tick3.next_alarm_ms, Some(base + DAILY_RECONCILE_MS));
}

#[tokio::test]
async fn attention_closed_maintenance_leftover_drains_large_backlog_for_plan_and_tick() {
    let retention = catalog::ATTENTION_CLOSED_RETENTION_MS;
    let batch = catalog::ATTENTION_CLOSED_PRUNE_BATCH_LIMIT;
    let aged_count = batch + 50;
    let engine_cfg = EngineConfig::edge_default();
    let now: i64 = 1_760_000_000_000;
    let aged_ts = now - retention - 60_000;
    let recent_ts = now - 10_000;

    let seed_backlog = |meta: &RusqliteMeta| {
        meta.tx(|tx| {
            for i in 0..aged_count {
                let _ = catalog::upsert_attention_item_monotone_tx(
                    tx,
                    &catalog::AttentionItemRow {
                        item_id: format!("aged_{i:04}"),
                        kind: "bot_question".to_owned(),
                        conv_id: None,
                        bot_id: None,
                        state: "resolved".to_owned(),
                        tool_name: None,
                        frozen_policy_target_json: None,
                        target_summary: None,
                        expires_at: None,
                        proj_rev: 1,
                        created_at: aged_ts + i as i64,
                        updated_at: aged_ts + i as i64,
                        source: "pika".to_owned(),
                        title: Some(format!("Aged {i}")),
                        body: None,
                        metadata_json: None,
                        resolution: Some("done".to_owned()),
                        resolved_at: Some(aged_ts + i as i64),
                        node_id: None,
                        doc_id: None,
                        priority: "normal".to_owned(),
                        attention_seq: 0,
                    },
                )?;
            }
            for i in 0..2 {
                let _ = catalog::upsert_attention_item_monotone_tx(
                    tx,
                    &catalog::AttentionItemRow {
                        item_id: format!("recent_{i:04}"),
                        kind: "bot_question".to_owned(),
                        conv_id: None,
                        bot_id: None,
                        state: "resolved".to_owned(),
                        tool_name: None,
                        frozen_policy_target_json: None,
                        target_summary: None,
                        expires_at: None,
                        proj_rev: 1,
                        created_at: recent_ts + i as i64,
                        updated_at: recent_ts + i as i64,
                        source: "pika".to_owned(),
                        title: Some(format!("Recent {i}")),
                        body: None,
                        metadata_json: None,
                        resolution: Some("done".to_owned()),
                        resolved_at: Some(recent_ts + i as i64),
                        node_id: None,
                        doc_id: None,
                        priority: "normal".to_owned(),
                        attention_seq: 0,
                    },
                )?;
            }
            Ok(())
        })
        .unwrap();
    };

    // --- 1. `plan_alarm_jobs` ---
    let plan_meta = new_meta();
    seed_backlog(&plan_meta);

    let plan1 = plan_alarm_jobs(&engine_cfg, &plan_meta, now, "default").unwrap();
    assert_eq!(plan1.ws_pruned.pruned_attention_closed, batch);
    assert_eq!(plan1.next_alarm_ms, Some(now + LEFTOVER_RETRY_MS));
    assert_eq!(closed_tombstone_ids(&plan_meta).len(), 52);

    let plan2 = plan_alarm_jobs(&engine_cfg, &plan_meta, now + LEFTOVER_RETRY_MS, "default").unwrap();
    assert_eq!(plan2.ws_pruned.pruned_attention_closed, 50);
    assert_eq!(
        closed_tombstone_ids(&plan_meta),
        vec!["recent_0000", "recent_0001"]
    );
    assert_eq!(plan2.next_alarm_ms, Some(recent_ts + retention + 1));

    // --- 2. `run_alarm_tick` ---
    let tick_meta = new_meta();
    seed_backlog(&tick_meta);
    let clock = TestClock::new(now);
    let ids = SeqIds::new();
    let caps = IsolateCaps::for_role(IsolateRole::QueueWorker);
    let prices = PriceTable::default();

    let tick1 = run_alarm_tick(
        &engine_cfg,
        &tick_meta,
        &EmptyObjects,
        &NoopZstd,
        &clock,
        &ids,
        &caps,
        &prices,
        "default",
    )
    .await
    .unwrap();
    assert!(tick1.failures.is_empty(), "{:?}", tick1.failures);
    assert_eq!(tick1.ws_pruned.pruned_attention_closed, batch);
    assert_eq!(tick1.next_alarm_ms, Some(now + LEFTOVER_RETRY_MS));
    assert_eq!(closed_tombstone_ids(&tick_meta).len(), 52);

    clock.set(now + LEFTOVER_RETRY_MS);
    let tick2 = run_alarm_tick(
        &engine_cfg,
        &tick_meta,
        &EmptyObjects,
        &NoopZstd,
        &clock,
        &ids,
        &caps,
        &prices,
        "default",
    )
    .await
    .unwrap();
    assert!(tick2.failures.is_empty(), "{:?}", tick2.failures);
    assert_eq!(tick2.ws_pruned.pruned_attention_closed, 50);
    assert_eq!(
        closed_tombstone_ids(&tick_meta),
        vec!["recent_0000", "recent_0001"]
    );
    assert_eq!(tick2.next_alarm_ms, Some(now + DAILY_RECONCILE_MS));
}

/// P1-3: a terminal projection on an otherwise idle DO must surface the
/// `attention_closed` prune deadline (so the DO layer arms its maintenance
/// alarm), and the cron reconcile inspect must report due/future/over-cap
/// tombstone work. Before the fix both were invisible: terminal projections
/// never armed an alarm and cron ignored `attention_closed`, so a stream of
/// terminal projections on an idle DO bypassed retention indefinitely.
#[tokio::test]
async fn terminal_projection_arms_attention_prune_and_cron_reconcile_sees_tombstones() {
    use pika_backend::split_rpc::do_reconcile_alarm_inspect;

    let meta = new_meta();
    let now: i64 = 1_750_000_000_000;
    let clock = TestClock::new(now);
    let retention = catalog::ATTENTION_CLOSED_RETENTION_MS;

    // Idle DO: no tombstones yet — reconcile reports no alarm.
    let idle = do_reconcile_alarm_inspect(&meta, &clock).into_result().unwrap();
    assert!(!idle.alarm_armed, "idle DO must not arm: {idle:?}");
    assert_eq!(idle.next_alarm_ms, None);

    // Terminal projection lands a tombstone and returns the prune deadline.
    let resp = do_cloud_conv_approval_projection(
        &meta,
        &clock,
        None,
        &CloudConvApprovalProjectionRpcReq {
            item_id: "doc_prop_idle_1".into(),
            kind: "doc_proposal".into(),
            source: Some("docs".into()),
            state: "resolved".into(),
            title: Some("Proposed edit".into()),
            proj_rev: 2,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(resp.outcome, "inserted");
    assert_eq!(resp.next_attention_prune_ms, Some(now + retention + 1));

    // Cron reconcile now sees the future prune deadline and arms for it.
    let armed = do_reconcile_alarm_inspect(&meta, &clock).into_result().unwrap();
    assert!(armed.alarm_armed, "cron must see tombstone deadline: {armed:?}");
    assert_eq!(armed.next_alarm_ms, Some(now + retention + 1));

    // Aging the tombstone past retention makes the work due immediately.
    let aged_now = now + retention + 1;
    clock.set(aged_now);
    let due = do_reconcile_alarm_inspect(&meta, &clock).into_result().unwrap();
    assert_eq!(due.next_alarm_ms, Some(aged_now + 1_000));

    // Over-cap alone (fresh tombstones) also counts as due work for cron.
    let meta2 = new_meta();
    let clock2 = TestClock::new(now);
    for i in 0..(catalog::ATTENTION_CLOSED_MAX_ROWS + 1) {
        seed_closed_tombstone(&meta2, &format!("att_cap_{i:04}"), now);
    }
    let over = do_reconcile_alarm_inspect(&meta2, &clock2).into_result().unwrap();
    assert_eq!(over.next_alarm_ms, Some(now + 1_000));
    assert!(over.alarm_armed);
}

#[test]
fn runtime_failure_of_an_automation_names_it_and_carries_its_id() {
    let meta = new_meta();
    let clock = TestClock::new(500_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);
    let now = clock.now_ms();
    meta.tx(|tx| {
        catalog::insert_bot(
            tx,
            &catalog::BotV2Row {
                bot_id: "bot_auto".into(),
                slug: "autobot".into(),
                name: "Auto Bot".into(),
                description: String::new(),
                avatar: String::new(),
                soul_md: String::new(),
                preset: "operator".into(),
                enabled: true,
                paused: false,
                bot_epoch: 1,
                default_model: None,
                default_thinking: None,
                budget_cap_usd_micros: None,
                budget_cap_tokens: None,
                budget_period: "monthly".into(),
                block_unpriced_models: false,
                created_at: now,
                updated_at: now,
            },
        )?;
        for (id, name, mode) in [
            ("auto_keep", "Nightly triage", "persistent"),
            ("auto_fresh", "Hourly digest", "fresh"),
        ] {
            catalog::insert_bot_automation(
                tx,
                &catalog::BotAutomationV2Row {
                    id: id.into(),
                    bot_id: "bot_auto".into(),
                    name: name.into(),
                    prompt: "go".into(),
                    trigger_kind: "interval".into(),
                    schedule_spec: "1h".into(),
                    timezone: "UTC".into(),
                    project_id: None,
                    conversation_mode: mode.into(),
                    overlap_policy: "skip".into(),
                    max_turns: 8,
                    enabled: true,
                    revoked: false,
                    missed_run_grace_min: 10,
                    schedule_rev: 1,
                    next_run_at: Some(now),
                    last_conv_id: None,
                    last_status: None,
                    created_at: now,
                    updated_at: now,
                },
            )?;
        }
        Ok(())
    })
    .unwrap();

    let make = |kind: CloudOwnerKind, trust: CloudTrustClass, key: Option<&str>| -> String {
        let CloudConvCreateRpcResp::NeedsInit { conversation, init_nonce, .. } =
            do_cloud_conv_create_with_ws(
                &meta,
                &cfg,
                &clock,
                &ids,
                None,
                None,
                &CloudConvCreateRpcReq {
                    uid: "default".into(),
                    owner_kind: Some(kind),
                    bot_id: Some("bot_auto".into()),
                    trust_class: Some(trust),
                    logical_key: key.map(str::to_owned),
                    ..Default::default()
                },
            )
            .into_result()
            .unwrap()
        else {
            panic!("expected NeedsInit");
        };
        do_cloud_conv_activate(
            &meta,
            &EngineConfig::edge_default(),
            &clock,
            &CloudConvActivateRpcReq {
                uid: "default".into(),
                id: conversation.id.clone(),
                init_nonce,
            },
        )
        .into_result()
        .unwrap();
        conversation.id
    };
    let trusted = CloudTrustClass::OwnerTrusted;
    let persistent = make(CloudOwnerKind::BotPersistent, trusted, Some("auto:auto_keep"));
    let fresh = make(CloudOwnerKind::BotAutomated, trusted, None);
    let chat = make(CloudOwnerKind::BotPersistent, trusted, None);
    let hook = make(
        CloudOwnerKind::BotAutomated,
        CloudTrustClass::UntrustedExternal,
        Some("hook:whr_1"),
    );
    // A fresh run has no logical key; its claim says which schedule it runs for.
    meta.tx(|tx| {
        let claimed = catalog::claim_due_schedule_slot_tx(
            tx,
            &catalog::ClaimScheduleSlotParams {
                automation_id: "auto_fresh".into(),
                bot_id: "bot_auto".into(),
                utc_slot_ms: now,
                next_run_at: Some(now + 3_600_000),
                conv_id: fresh.clone(),
                occurrence_id: "sched:auto_fresh:1:1".into(),
                admission_id: "adm_1".into(),
                frozen_envelope_json: "{}".into(),
                content_digest: "d".into(),
                retry_until_ms: now + 60_000,
            },
            now,
        )?;
        assert!(matches!(claimed, catalog::ClaimScheduleSlotOutcome::Claimed(_)));
        Ok(())
    })
    .unwrap();

    let fail = |conv_id: &str, meta_seq: i64| {
        do_cloud_conv_meta(
            &meta,
            &transport,
            &clock,
            &CloudConvMetaRpcReq {
                id: conv_id.to_owned(),
                archive_epoch: 1,
                meta_seq,
                status: Some(CloudConversationStatus::Error),
                last_error: Some(Some("Upstream LLM 503".into())),
                archive_state: None,
                auto_name: None,
                last_turn_at: None,
                storage_bytes: None,
                storage_limit_bytes: None,
            },
        )
        .into_result()
        .unwrap();
        list_attention(
            &meta,
            &AttentionListQuery {
                state: Some("open".into()),
                kind: Some("bot_failure".into()),
                limit: 20,
                ..Default::default()
            },
        )
        .unwrap()
        .items
        .into_iter()
        .find(|i| i.conv_id.as_deref() == Some(conv_id))
        .map(|i| serde_json::to_value(i).unwrap())
        .unwrap()
    };

    for (conv_id, auto_id, name) in [
        (&persistent, "auto_keep", "Nightly triage"),
        (&fresh, "auto_fresh", "Hourly digest"),
    ] {
        let item = fail(conv_id, 1);
        assert_eq!(item["title"], format!("{name} failed"));
        assert_eq!(item["body"], "Upstream LLM 503");
        assert_eq!(item["metadata"]["automationId"], auto_id);
        assert_eq!(item["metadata"]["automationName"], name);
        assert_eq!(item["metadata"]["conversationId"], **conv_id);
        assert_eq!(item["metadata"]["error"], "Upstream LLM 503");
    }
    for conv_id in [&chat, &hook] {
        let item = fail(conv_id, 1);
        assert_eq!(item["title"], "Bot conversation error");
        assert!(item["metadata"].get("automationId").is_none());
    }

    // A deleted schedule can neither be named nor run again.
    meta.tx(|tx| catalog::delete_bot_automation(tx, "bot_auto", "auto_keep"))
        .unwrap();
    let item = fail(&persistent, 2);
    assert_eq!(item["title"], "Bot conversation error");
    assert!(item["metadata"].get("automationId").is_none());
}

#[test]
fn stored_search_query_reaches_approve_but_no_public_view() {
    let meta = new_meta();
    let clock = TestClock::new(500_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);
    let bot_val = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "Search Bot".into(),
            slug: Some("searchbot".into()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("operator".into()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            enabled: Some(true),
            project_ids: None,
        },
    )
    .unwrap();
    let bot_id = bot_val["bot"]["id"].as_str().unwrap().to_owned();
    let conv_id = create_active_bot_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        &bot_id,
        CloudOwnerKind::BotPersistent,
        CloudTrustClass::OwnerTrusted,
        "Search Conv",
    );

    // What `pika-conv` sent before it kept queries out of approvals.
    let target = |tool: &str| json!({ "toolName": tool, "triggerKind": "owner_chat", "query": "tiger-lily layoffs" });
    let cases = [
        ("apr_web", "mcp__magpie_web_search__web_search", "Search the web"),
        ("apr_recall", "recall_search", "Search past sessions"),
    ];
    for (id, tool, _) in cases {
        do_cloud_conv_approval_projection(
            &meta,
            &clock,
            None,
            &CloudConvApprovalProjectionRpcReq {
                item_id: id.into(),
                kind: "host_approval".into(),
                conv_id: Some(conv_id.clone()),
                bot_id: Some(bot_id.clone()),
                state: "open".into(),
                tool_name: Some(tool.into()),
                title: Some(format!("Approve {tool}")),
                target_summary: Some("Web search: tiger-lily layoffs".into()),
                frozen_policy_target: Some(target(tool)),
                proj_rev: 1,
                ..Default::default()
            },
        )
        .into_result()
        .unwrap();
    }

    let list = serde_json::to_value(
        list_attention(&meta, &AttentionListQuery { limit: 20, ..Default::default() }).unwrap(),
    )
    .unwrap();
    let needs = list_bot_needs(&meta, &bot_id, None).unwrap();
    for (view, items) in [("attention", &list["items"]), ("bot needs", &needs["needs"])] {
        assert!(!items.to_string().contains("tiger-lily"), "{view}: {items}");
        for (id, tool, label) in cases {
            let item = items.as_array().unwrap().iter().find(|i| i["itemId"] == id).unwrap();
            assert_eq!(item["targetSummary"], label, "{view}");
            assert_eq!(
                item["frozenPolicyTarget"],
                json!({ "toolName": tool, "triggerKind": "owner_chat" }),
                "{view}"
            );
        }
    }

    // Approve still gets the exact target that `ConversationDO` compares with its own.
    for (id, tool, _) in cases {
        let snap = do_cloud_conv_approval_snapshot(
            &meta,
            &CloudConvApprovalSnapshotRpcReq {
                approval_id: id.into(),
                conversation_id: Some(conv_id.clone()),
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                node_ceiling: None,
            },
        )
        .into_result()
        .unwrap();
        assert_eq!(snap.frozen_policy_target, Some(target(tool)));
        assert!(!snap.snap_paused);
        assert_ne!(snap.snap_policy_effect, pika_core::policy::PolicyEffect::Deny);
    }

    // Other tools keep their target and summary.
    do_cloud_conv_approval_projection(
        &meta,
        &clock,
        None,
        &CloudConvApprovalProjectionRpcReq {
            item_id: "apr_spawn".into(),
            kind: "host_approval".into(),
            conv_id: Some(conv_id),
            bot_id: Some(bot_id.clone()),
            state: "open".into(),
            tool_name: Some("agent_spawn".into()),
            target_summary: Some("Spawn agent on node n1".into()),
            frozen_policy_target: Some(json!({ "toolName": "agent_spawn", "nodeId": "n1" })),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let needs = list_bot_needs(&meta, &bot_id, None).unwrap();
    let spawn = needs["needs"].as_array().unwrap().iter().find(|i| i["itemId"] == "apr_spawn").unwrap();
    assert_eq!(spawn["targetSummary"], "Spawn agent on node n1");
    assert_eq!(spawn["frozenPolicyTarget"]["nodeId"], "n1");
}

fn detail_request(item_id: &str, headers: Vec<(String, String)>) -> HttpRequest {
    HttpRequest {
        method: "GET".into(),
        rel_path: format!("/api/v1/attention/{item_id}"),
        query: String::new(),
        headers,
        body: Vec::new(),
        url_scheme: "https".into(),
        explicit_user_mount: false,
        peer_ip: None,
    }
}

fn detail_item_row(item_id: &str, kind: &str, bot_id: Option<&str>, at: i64) -> catalog::AttentionItemRow {
    catalog::AttentionItemRow {
        item_id: item_id.into(),
        kind: kind.into(),
        conv_id: Some("cc_detail".into()),
        bot_id: bot_id.map(str::to_owned),
        state: "open".into(),
        tool_name: Some("tool_x".into()),
        frozen_policy_target_json: Some(json!({ "toolName": "tool_x" }).to_string()),
        target_summary: Some("Do a thing".into()),
        expires_at: Some(at + 60_000),
        proj_rev: 1,
        created_at: at,
        updated_at: at,
        source: "conv".into(),
        title: Some(format!("Title {kind}")),
        body: Some(format!("Body {kind}")),
        metadata_json: Some(json!({ "kind": kind }).to_string()),
        resolution: None,
        resolved_at: None,
        node_id: None,
        doc_id: None,
        priority: "normal".into(),
        attention_seq: 0,
    }
}

#[tokio::test]
async fn one_item_by_id_for_every_kind() {
    let meta = new_meta();
    let clock = TestClock::new(700_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);
    let bot_val = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "Detail Bot".into(),
            slug: Some("detailbot".into()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("operator".into()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            enabled: Some(true),
            project_ids: None,
        },
    )
    .unwrap();
    let bot_id = bot_val["bot"]["id"].as_str().unwrap().to_owned();
    let mut expected = Vec::new();
    for (i, kind) in catalog::ATTENTION_ITEM_KINDS.iter().enumerate() {
        let item_id = format!("item_{i}_{kind}");
        meta.tx(|tx| {
            catalog::upsert_attention_item_monotone_tx(
                tx,
                &detail_item_row(&item_id, kind, Some(&bot_id), clock.now_ms() + i as i64),
            )?;
            Ok(())
        })
        .unwrap();
        expected.push(item_id);
    }

    let caps = IsolateCaps::for_role(IsolateRole::PikaDo);
    let prices = PriceTable::default();
    let engine_cfg = EngineConfig::edge_default();
    for (kind, item_id) in catalog::ATTENTION_ITEM_KINDS.iter().zip(expected.iter()) {
        let req = detail_request(item_id, Vec::new());
        let (resp, _) = handle_http_request_with_ctx(
            &cfg,
            &engine_cfg,
            &meta,
            &NoObjects,
            &NoopZstd,
            &clock,
            &ids,
            &caps,
            &prices,
            &transport,
            None,
            &HandlerContext::default(),
            "default",
            &req,
        )
        .await;
        assert_eq!(resp.status, 200, "{kind}");
        assert!(
            resp.headers
                .iter()
                .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v == "no-store"),
            "{kind}: detail must be no-store"
        );
        let body: Value = serde_json::from_slice(&resp.body).unwrap();
        assert_eq!(body["item"]["itemId"], item_id.as_str());
        assert_eq!(body["item"]["kind"], *kind);
        assert_eq!(body["item"]["botName"], "Detail Bot");
        assert_eq!(body["item"]["title"], format!("Title {kind}"));
        assert_eq!(body["item"]["metadata"]["kind"], *kind);
        assert_eq!(body["call"], Value::Null);
        assert_eq!(body["phoneApprove"]["allowed"], false);
        assert_eq!(body["phoneApprove"]["code"], "approval_check_unavailable");
    }

    // Unknown id -> 404 not_found, still no-store.
    let req = detail_request("no_such_item", Vec::new());
    let (resp, _) = handle_http_request_with_ctx(
        &cfg,
        &engine_cfg,
        &meta,
        &NoObjects,
        &NoopZstd,
        &clock,
        &ids,
        &caps,
        &prices,
        &transport,
        None,
        &HandlerContext::default(),
        "default",
        &req,
    )
    .await;
    assert_eq!(resp.status, 404);
    let body: Value = serde_json::from_slice(&resp.body).unwrap();
    assert_eq!(body["error"], "not_found");
    assert!(
        resp.headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v == "no-store")
    );

    // A phone token is an owner credential for this route too.
    let phone = format!("pkp_{}", "Z".repeat(43));
    let token_hash = sha256_hex(phone.as_bytes());
    meta.tx(|tx| {
        insert_owner_token(
            tx,
            &OwnerTokenRow {
                id: "tok_phone_detail".into(),
                name: "Pika for iPhone".into(),
                token_hash,
                created_at: 1,
                last_seen_at: None,
                last_ip: None,
                scope: Some("phone".into()),
            },
        )
    })
    .unwrap();
    let req = detail_request(
        &expected[1],
        vec![("authorization".into(), format!("Bearer {phone}"))],
    );
    let (resp, _) = handle_http_request_with_ctx(
        &cfg,
        &engine_cfg,
        &meta,
        &NoObjects,
        &NoopZstd,
        &clock,
        &ids,
        &caps,
        &prices,
        &transport,
        None,
        &HandlerContext::default(),
        "default",
        &req,
    )
    .await;
    assert_eq!(resp.status, 200, "phone token detail: {}", String::from_utf8_lossy(&resp.body));
}

#[test]
fn list_names_the_bot() {
    let meta = new_meta();
    let clock = TestClock::new(800_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);
    let make_bot = |name: &str, slug: &str| {
        create_bot(
            &meta,
            &clock,
            &ids,
            &transport,
            CreateBotRequest {
                name: name.into(),
                slug: Some(slug.into()),
                description: None,
                avatar: None,
                soul_md: None,
                preset: Some("operator".into()),
                default_model: None,
                default_thinking: None,
                budget_cap_usd_micros: None,
                budget_cap_tokens: None,
                budget_period: None,
                block_unpriced_models: None,
                enabled: Some(true),
                project_ids: None,
            },
        )
        .unwrap()["bot"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let bot_a = make_bot("Alpha Bot", "alphabot");
    let bot_b = make_bot("Beta Bot", "betabot");
    for (item_id, bot_id, kind) in [
        ("a1", Some(bot_a.as_str()), "bot_question"),
        ("a2", Some(bot_a.as_str()), "bot_need"),
        ("b1", Some(bot_b.as_str()), "bot_failure"),
        ("n1", None, "node_offline"),
    ] {
        meta.tx(|tx| {
            catalog::upsert_attention_item_monotone_tx(
                tx,
                &detail_item_row(item_id, kind, bot_id, clock.now_ms()),
            )?;
            Ok(())
        })
        .unwrap();
    }
    let list = list_attention(
        &meta,
        &AttentionListQuery {
            limit: 50,
            ..Default::default()
        },
    )
    .unwrap();
    let names: BTreeMap<&str, Option<&str>> = list
        .items
        .iter()
        .map(|item| (item.item_id.as_str(), item.bot_name.as_deref()))
        .collect();
    assert_eq!(names["a1"], Some("Alpha Bot"));
    assert_eq!(names["a2"], Some("Alpha Bot"));
    assert_eq!(names["b1"], Some("Beta Bot"));
    assert_eq!(names["n1"], None);

    let value = serde_json::to_value(&list).unwrap();
    let items = value["items"].as_array().unwrap();
    let by_id = |id: &str| items.iter().find(|item| item["itemId"] == id).unwrap();
    assert_eq!(by_id("a1")["botName"], "Alpha Bot");
    assert!(by_id("n1").get("botName").is_none());

    // Replies to resolve do not carry botName; the app keeps the name it knows.
    let resolved = resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "a1",
        &AttentionResolveRequest {
            action: "answer".into(),
            reason: None,
            answers: Some(vec!["Work".into()]),
            from: Some("chat".into()),
            resolution: None,
        },
    )
    .unwrap();
    let resolved_value = serde_json::to_value(&resolved).unwrap();
    assert!(resolved_value["item"].get("botName").is_none());
}

#[tokio::test]
async fn ack_is_not_taken_for_an_item_id() {
    assert!(matches!(
        match_route("/api/v1/attention/ack"),
        RouteMatch::Matched(m) if m.id == RouteId::OwnerAttentionAck
    ));
    assert!(matches!(
        match_route("/api/v1/attention/item_42"),
        RouteMatch::Matched(m)
            if m.id == RouteId::OwnerAttentionItem && m.param_raw("id") == Some("item_42")
    ));

    let meta = new_meta();
    let clock = TestClock::new(900_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);
    meta.tx(|tx| {
        catalog::upsert_attention_item_monotone_tx(
            tx,
            &detail_item_row("ack", "bot_question", None, clock.now_ms()),
        )?;
        Ok(())
    })
    .unwrap();
    let caps = IsolateCaps::for_role(IsolateRole::PikaDo);
    let prices = PriceTable::default();
    let engine_cfg = EngineConfig::edge_default();

    // GET /api/v1/attention/ack is the ack route with the wrong method (405), not item id "ack".
    let req = HttpRequest {
        method: "GET".into(),
        rel_path: "/api/v1/attention/ack".into(),
        query: String::new(),
        headers: Vec::new(),
        body: Vec::new(),
        url_scheme: "https".into(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (resp, _) = handle_http_request_with_ctx(
        &cfg,
        &engine_cfg,
        &meta,
        &NoObjects,
        &NoopZstd,
        &clock,
        &ids,
        &caps,
        &prices,
        &transport,
        None,
        &HandlerContext::default(),
        "default",
        &req,
    )
    .await;
    assert_eq!(resp.status, 405);
    assert!(
        resp.headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("allow") && v.contains("POST")),
        "ack route keeps its Allow header"
    );

    // POST /api/v1/attention/ack still acknowledges the sequence.
    let req = HttpRequest {
        method: "POST".into(),
        rel_path: "/api/v1/attention/ack".into(),
        query: String::new(),
        headers: vec![("content-type".into(), "application/json".into())],
        body: br#"{"attentionSeq":3}"#.to_vec(),
        url_scheme: "https".into(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (resp, _) = handle_http_request_with_ctx(
        &cfg,
        &engine_cfg,
        &meta,
        &NoObjects,
        &NoopZstd,
        &clock,
        &ids,
        &caps,
        &prices,
        &transport,
        None,
        &HandlerContext::default(),
        "default",
        &req,
    )
    .await;
    assert_eq!(resp.status, 200);
    let body: Value = serde_json::from_slice(&resp.body).unwrap();
    assert_eq!(body["ackedSeq"], 3);
}

// ============================================================================
// Bot Board commit 2: answer in one transaction
// ============================================================================

fn question_metadata(questions: &[(&str, &[&str])]) -> String {
    let questions: Vec<Value> = questions
        .iter()
        .map(|(question, options)| {
            json!({
                "question": question,
                "options": options.iter().map(|label| json!({ "label": label })).collect::<Vec<_>>(),
            })
        })
        .collect();
    json!({ "questions": questions }).to_string()
}

#[allow(clippy::too_many_arguments)]
fn bot_question_row(
    item_id: &str,
    bot_id: &str,
    conv_id: &str,
    metadata_json: Option<String>,
    title: Option<&str>,
    body: Option<&str>,
    state: &str,
    resolution: Option<&str>,
    at: i64,
) -> catalog::AttentionItemRow {
    catalog::AttentionItemRow {
        item_id: item_id.into(),
        kind: "bot_question".into(),
        conv_id: Some(conv_id.into()),
        bot_id: Some(bot_id.into()),
        state: state.into(),
        tool_name: None,
        frozen_policy_target_json: None,
        target_summary: None,
        expires_at: None,
        proj_rev: 2,
        created_at: at,
        updated_at: at,
        source: "conv".into(),
        title: title.map(str::to_owned),
        body: body.map(str::to_owned),
        metadata_json,
        resolution: resolution.map(str::to_owned),
        resolved_at: (state != "open").then_some(at),
        node_id: None,
        doc_id: None,
        priority: "normal".into(),
        attention_seq: 0,
    }
}

fn insert_question(meta: &RusqliteMeta, row: &catalog::AttentionItemRow) -> catalog::AttentionItemRow {
    meta.tx(|tx| Ok(catalog::upsert_attention_item_monotone_tx(tx, row)?.item))
        .unwrap()
}

fn create_test_bot(meta: &RusqliteMeta, clock: &TestClock, ids: &SeqIds, transport: &RecordingTransport) -> String {
    create_bot(
        meta,
        clock,
        ids,
        transport,
        CreateBotRequest {
            name: "Answer Bot".into(),
            slug: None,
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("proposer".into()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            project_ids: None,
            enabled: Some(true),
        },
    )
    .unwrap()["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn answer_req(answers: &[&str], from: Option<&str>) -> AttentionResolveRequest {
    AttentionResolveRequest {
        action: "answer".into(),
        reason: None,
        answers: Some(answers.iter().map(|a| (*a).to_owned()).collect()),
        from: from.map(str::to_owned),
        resolution: None,
    }
}

fn owner_wake_count(meta: &RusqliteMeta, question_id: &str) -> i64 {
    meta.read(|r| {
        r.query_scalar(
            "SELECT COUNT(*) FROM cloud_agent_inbox WHERE node_id = '@owner' AND session_id = ?1",
            pika_core::sql_params!(question_id),
        )
    })
    .unwrap()
    .unwrap_or(0)
}

#[test]
fn first_answer_wins_and_the_second_gets_its_words_and_place() {
    let meta = new_meta();
    let clock = TestClock::new(100_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    let meta_json = question_metadata(&[("Which branch?", &["main", "feature"]), ("When?", &["now", "later"])]);
    let row = insert_question(
        &meta,
        &bot_question_row(
            "ask_first",
            &bot_id,
            "cc_answer",
            Some(meta_json),
            Some("Which branch?"),
            None,
            "open",
            None,
            100_000,
        ),
    );

    let first = resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "ask_first",
        &answer_req(&["main", "later"], Some("bot_home")),
    )
    .unwrap();
    assert_eq!(first.item.state, "resolved");
    assert_eq!(first.item.question.questions.len(), 2);
    assert_eq!(first.item.question.questions[0].question, "Which branch?");
    assert_eq!(first.item.question.questions[0].options.len(), 2);
    assert_eq!(first.item.question.answers, Some(vec!["main".to_owned(), "later".to_owned()]));
    assert_eq!(first.item.question.answered_from.as_deref(), Some("bot_home"));
    assert_eq!(first.item.question.delivery.as_deref(), Some("pending"));
    assert!(first.item.resolution.is_none());
    assert!(first.item.metadata.is_none());
    assert!(!first.already_resolved);
    assert_eq!(owner_wake_count(&meta, "ask_first"), 1);

    let wake = meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, "@owner", "ask_first", 0, 1))
        .unwrap()
        .unwrap();
    assert_eq!(wake.wake_status, "pending");
    assert_eq!(wake.occurrence_id.as_deref(), Some("attention_answer:ask_first"));
    assert_eq!(wake.conversation_id.as_deref(), Some("cc_answer"));
    assert_eq!(wake.bot_id.as_deref(), Some(bot_id.as_str()));

    // A second answer from another device is refused with the winner's words and place.
    let second = resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "ask_first",
        &answer_req(&["feature", "now"], Some("needs_you")),
    )
    .unwrap_err();
    assert_eq!((second.status, second.code.as_str()), (409, "already_answered"));
    let details = second.details.expect("details.item");
    assert_eq!(details["item"]["answers"], json!(["main", "later"]));
    assert_eq!(details["item"]["answeredFrom"], "bot_home");
    assert_eq!(details["item"]["delivery"], "pending");
    assert_eq!(details["item"]["state"], "resolved");
    assert!(details["item"].get("resolution").is_none());
    assert!(details["item"].get("metadata").is_none());
    assert_eq!(owner_wake_count(&meta, "ask_first"), 1);
    let needs = list_bot_needs(&meta, &bot_id, None).unwrap();
    let need = needs["needs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|need| need["itemId"] == "ask_first")
        .expect("answered question in Bot needs");
    assert_eq!(need["resolution"], "main, later");
    assert_eq!(need["answers"], json!(["main", "later"]));
    assert_eq!(need["answeredFrom"], "bot_home");

    // The stored row is still the first answer.
    let stored = meta.read(|r| catalog::get_attention_item(r, "ask_first")).unwrap().unwrap();
    assert_eq!(stored.state, "resolved");
    assert_eq!(row.item_id, "ask_first");
}

#[test]
fn the_answer_message_quotes_questions_as_json() {
    let row = pika_core::catalog::AttentionItemRow {
        item_id: "ask_quoted".into(),
        kind: "bot_question".into(),
        conv_id: Some("cc_1".into()),
        bot_id: Some("bot_1".into()),
        state: "resolved".into(),
        tool_name: None,
        frozen_policy_target_json: None,
        target_summary: None,
        expires_at: None,
        proj_rev: 2,
        created_at: 1,
        updated_at: 2,
        source: "conv".into(),
        title: None,
        body: None,
        metadata_json: Some(
            json!({"questions": [{"question": "Which \"branch\"?\nNow", "options": [{"label": "main"}]}]})
                .to_string(),
        ),
        resolution: Some(json!({"answers": ["main"], "from": "chat"}).to_string()),
        resolved_at: Some(2),
        node_id: None,
        doc_id: None,
        priority: "normal".into(),
        attention_seq: 0,
    };
    assert_eq!(
        pika_backend::questions::answer_message(&row),
        "Answer to \"Which \\\"branch\\\"?\\nNow\":\nmain"
    );
}

#[test]
fn same_answer_again_makes_no_second_wake() {
    let meta = new_meta();
    let clock = TestClock::new(110_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    let meta_json = question_metadata(&[("Which branch?", &["main", "feature"]), ("When?", &["now", "later"])]);
    insert_question(
        &meta,
        &bot_question_row(
            "ask_same",
            &bot_id,
            "cc_same",
            Some(meta_json),
            None,
            None,
            "open",
            None,
            110_000,
        ),
    );
    let first = resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "ask_same",
        &answer_req(&["main", "later"], Some("chat")),
    )
    .unwrap();
    assert!(!first.already_resolved);
    let seq = first.attention_seq;
    assert_eq!(owner_wake_count(&meta, "ask_same"), 1);

    // The same answers from another place: 200 alreadyResolved, first place kept, no second wake.
    let again = resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "ask_same",
        &answer_req(&["  main  ", "later"], Some("needs_you")),
    )
    .unwrap();
    assert!(again.already_resolved);
    assert_eq!(again.attention_seq, seq);
    assert_eq!(again.item.question.answers, Some(vec!["main".to_owned(), "later".to_owned()]));
    assert_eq!(again.item.question.answered_from.as_deref(), Some("chat"));
    assert_eq!(owner_wake_count(&meta, "ask_same"), 1);
}

#[test]
fn dismiss_after_an_answer_is_refused() {
    let meta = new_meta();
    let clock = TestClock::new(120_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    let meta_json = question_metadata(&[("Which branch?", &["main", "feature"])]);
    insert_question(
        &meta,
        &bot_question_row(
            "ask_dismiss",
            &bot_id,
            "cc_dismiss",
            Some(meta_json),
            None,
            None,
            "open",
            None,
            120_000,
        ),
    );
    resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "ask_dismiss",
        &answer_req(&["main"], Some("item")),
    )
    .unwrap();

    let dismissed = resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "ask_dismiss",
        &AttentionResolveRequest {
            action: "dismiss".into(),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!((dismissed.status, dismissed.code.as_str()), (409, "already_resolved"));
    let details = dismissed.details.expect("details.item");
    assert_eq!(details["item"]["answers"], json!(["main"]));
    assert_eq!(details["item"]["answeredFrom"], "item");
    let stored = meta.read(|r| catalog::get_attention_item(r, "ask_dismiss")).unwrap().unwrap();
    assert_eq!(stored.state, "resolved");
    assert_eq!(owner_wake_count(&meta, "ask_dismiss"), 1);

    // A question dismissed first refuses a late answer with the state in details.item.
    let open_json = question_metadata(&[("Which branch?", &["main", "feature"])]);
    insert_question(
        &meta,
        &bot_question_row(
            "ask_late",
            &bot_id,
            "cc_dismiss",
            Some(open_json),
            None,
            None,
            "open",
            None,
            120_000,
        ),
    );
    let dismissed = resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "ask_late",
        &AttentionResolveRequest {
            action: "dismiss".into(),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(dismissed.item.state, "dismissed");
    let late = resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        "ask_late",
        &answer_req(&["main"], Some("chat")),
    )
    .unwrap_err();
    assert_eq!((late.status, late.code.as_str()), (409, "already_resolved"));
    let details = late.details.expect("details.item");
    assert_eq!(details["item"]["state"], "dismissed");
    assert!(details["item"].get("answers").is_none());
    assert_eq!(owner_wake_count(&meta, "ask_late"), 0);
}

#[test]
fn answers_need_one_text_for_each_question() {
    let meta = new_meta();
    let clock = TestClock::new(130_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    let meta_json = question_metadata(&[("Which branch?", &["main", "feature"]), ("When?", &["now", "later"])]);
    insert_question(
        &meta,
        &bot_question_row(
            "ask_limits",
            &bot_id,
            "cc_limits",
            Some(meta_json),
            None,
            None,
            "open",
            None,
            130_000,
        ),
    );
    let resolve = |req: &AttentionResolveRequest| {
        resolve_attention_item(&meta, &clock, &ids, &transport, "ask_limits", req)
    };

    assert_eq!(resolve(&AttentionResolveRequest { action: "answer".into(), ..Default::default() }).unwrap_err().code, "bad_request");
    assert_eq!(resolve(&answer_req(&["main"], Some("chat"))).unwrap_err().code, "bad_request");
    assert_eq!(
        resolve(&answer_req(&["main", "later", "extra"], Some("chat"))).unwrap_err().code,
        "bad_request"
    );
    assert_eq!(
        resolve(&answer_req(&["main", "   "], Some("chat"))).unwrap_err().code,
        "bad_request"
    );
    assert_eq!(resolve(&answer_req(&["main", "later"], None)).unwrap_err().code, "bad_request");
    assert_eq!(
        resolve(&answer_req(&["main", "later"], Some("elsewhere"))).unwrap_err().code,
        "bad_request"
    );
    let too_large = resolve(&answer_req(
        &[&"a".repeat(16_500), &"b".repeat(16_500)],
        Some("chat"),
    ))
    .unwrap_err();
    assert_eq!((too_large.status, too_large.code.as_str()), (400, "answer_too_large"));

    // Nothing was saved and no wake was made.
    let stored = meta.read(|r| catalog::get_attention_item(r, "ask_limits")).unwrap().unwrap();
    assert_eq!(stored.state, "open");
    assert_eq!(owner_wake_count(&meta, "ask_limits"), 0);
}

#[test]
fn old_question_is_shown_as_one_without_options() {
    let meta = new_meta();
    let clock = TestClock::new(140_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);

    // An old open row: one question from body, no options, metadata kept.
    insert_question(
        &meta,
        &bot_question_row(
            "ask_old_open",
            &bot_id,
            "cc_old",
            Some(json!({ "kind": "question" }).to_string()),
            Some("Old title"),
            Some("Old body?"),
            "open",
            None,
            140_000,
        ),
    );
    // An old answered row: the resolution text is one answer with no place.
    insert_question(
        &meta,
        &bot_question_row(
            "ask_old_answered",
            &bot_id,
            "cc_old",
            None,
            Some("Old title only"),
            None,
            "resolved",
            Some("yes"),
            140_000,
        ),
    );

    let detail = get_attention_item(&meta, "ask_old_open").unwrap();
    assert_eq!(detail.item.question.questions.len(), 1);
    assert_eq!(detail.item.question.questions[0].question, "Old body?");
    assert!(detail.item.question.questions[0].options.is_empty());
    assert!(detail.item.question.answers.is_none());
    assert!(detail.item.metadata.is_some());

    let detail = get_attention_item(&meta, "ask_old_answered").unwrap();
    assert_eq!(detail.item.question.questions.len(), 1);
    assert_eq!(detail.item.question.questions[0].question, "Old title only");
    assert_eq!(detail.item.question.answers, Some(vec!["yes".to_owned()]));
    assert!(detail.item.question.answered_from.is_none());
    assert!(detail.item.question.delivery.is_none());
    assert!(detail.item.resolution.is_none());

    let list = list_attention(
        &meta,
        &AttentionListQuery {
            limit: 50,
            ..Default::default()
        },
    )
    .unwrap();
    let old_open = list.items.iter().find(|i| i.item_id == "ask_old_open").unwrap();
    assert_eq!(old_open.question.questions.len(), 1);
    let old_answered = list.items.iter().find(|i| i.item_id == "ask_old_answered").unwrap();
    assert_eq!(old_answered.question.answers, Some(vec!["yes".to_owned()]));
}


// ============================================================================
// Bot Board commit 7: bot_ask for bot_report_need
// ============================================================================

fn ask_questions() -> Value {
    json!({
        "questions": [
            {
                "question": "Which branch?",
                "options": [
                    { "label": "main", "detail": "only main" },
                    { "label": "feature" }
                ]
            },
            {
                "question": "When?",
                "options": [{ "label": "now" }, { "label": "later" }]
            }
        ]
    })
}

fn ask_tool(
    meta: &RusqliteMeta,
    transport: &RecordingTransport,
    clock: &TestClock,
    ids: &SeqIds,
    conv_id: &str,
    task_id: &str,
    args: Value,
) -> Result<Value, pika_backend::api_error::ApiError> {
    do_cloud_conv_tool(
        meta,
        transport,
        clock,
        ids,
        &CloudConvToolRpcReq {
            conversation_id: conv_id.into(),
            task_id: task_id.into(),
            tool: "bot_ask".into(),
            args,
            owner_approved: false,
            hops: 0,
        },
    )
    .into_result()
}

#[test]
fn bot_ask_makes_one_row_for_one_task() {
    let meta = new_meta();
    let clock = TestClock::new(150_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);
    transport.register(mk_browser_att("nb", WsKind::NodeBrowser, clock.now_ms()));
    transport.register(mk_browser_att("cb", WsKind::CloudBrowser, clock.now_ms()));
    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "Ask Bot".into(),
            slug: Some("askbot".into()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("proposer".into()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            enabled: Some(true),
            project_ids: None,
        },
    )
    .unwrap()["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let conv_id = create_active_bot_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        &bot_id,
        CloudOwnerKind::BotPersistent,
        CloudTrustClass::OwnerTrusted,
        "Ask Chat",
    );
    transport.clear_sent();

    let result = ask_tool(&meta, &transport, &clock, &ids, &conv_id, "task_1", ask_questions()).unwrap();
    let expected_id = format!(
        "ask_{}",
        sha256_hex(format!("{conv_id}\ntask_1").as_bytes())
    );
    assert_eq!(result["ok"], true);
    assert_eq!(result["itemId"], expected_id);
    assert_eq!(result["state"], "open");

    let row = meta
        .read(|r| catalog::get_attention_item(r, &expected_id))
        .unwrap()
        .expect("question row");
    assert_eq!(row.kind, "bot_question");
    assert_eq!(row.source, "conv");
    assert_eq!(row.state, "open");
    assert_eq!(row.conv_id.as_deref(), Some(conv_id.as_str()));
    assert_eq!(row.bot_id.as_deref(), Some(bot_id.as_str()));
    assert_eq!(row.title.as_deref(), Some("Which branch?"));
    assert_eq!(row.resolution, None);
    assert_eq!(row.proj_rev, 1);
    let metadata: Value = serde_json::from_str(row.metadata_json.as_deref().unwrap()).unwrap();
    assert_eq!(metadata.as_object().unwrap().len(), 1);
    assert_eq!(metadata["questions"].as_array().unwrap().len(), 2);
    assert_eq!(metadata["questions"][0]["question"], "Which branch?");
    assert_eq!(metadata["questions"][0]["options"][0], json!({"label": "main", "detail": "only main"}));
    assert_eq!(metadata["questions"][0]["options"][1], json!({"label": "feature"}));
    assert_eq!(metadata["questions"][1]["options"].as_array().unwrap().len(), 2);

    for conn in ["nb", "cb"] {
        let frames = transport.sent_frames_for(conn);
        assert_eq!(frames.len(), 1, "{conn}");
        assert_eq!(frames[0]["type"], "attention_updated");
        assert_eq!(frames[0]["itemId"], expected_id);
        assert_eq!(frames[0]["kind"], "bot_question");
        assert_eq!(frames[0]["state"], "open");
    }

    // The same task id replays the row as it is, with no new broadcast.
    clock.advance(1_000);
    transport.clear_sent();
    let replay = ask_tool(
        &meta,
        &transport,
        &clock,
        &ids,
        &conv_id,
        "task_1",
        json!({"questions":[{"question":"A different question?","options":[{"label":"a"},{"label":"b"}]}]}),
    )
    .unwrap();
    assert_eq!(replay["itemId"], expected_id);
    assert_eq!(replay["state"], "open");
    let unchanged = meta
        .read(|r| catalog::get_attention_item(r, &expected_id))
        .unwrap()
        .unwrap();
    assert_eq!(unchanged.title.as_deref(), Some("Which branch?"));
    assert!(transport.sent.lock().unwrap().is_empty());

    // Limits at the edge.
    let bad = |args: Value| ask_tool(&meta, &transport, &clock, &ids, &conv_id, "task_bad", args).unwrap_err();
    assert_eq!(bad(json!({"questions": []})).code, "bad_request");
    assert_eq!(bad(json!({})).code, "bad_request");
    assert_eq!(
        bad(json!({"questions":[
            {"question":"Q1","options":[{"label":"a"},{"label":"b"}]},
            {"question":"Q2","options":[{"label":"a"},{"label":"b"}]},
            {"question":"Q3","options":[{"label":"a"},{"label":"b"}]},
            {"question":"Q4","options":[{"label":"a"},{"label":"b"}]}
        ]})).code,
        "bad_request"
    );
    assert_eq!(
        bad(json!({"questions":[{"question":"Q","options":[{"label":"a"}]}]})).code,
        "bad_request"
    );
    assert_eq!(
        bad(json!({"questions":[{"question":"Q","options":[{"label":"a"},{"label":"a"}]}]})).code,
        "bad_request"
    );
    assert_eq!(
        bad(json!({"questions":[{"question":"","options":[{"label":"a"},{"label":"b"}]}]})).code,
        "bad_request"
    );
    assert_eq!(
        bad(json!({"questions":[{"question":"Q","options":[{"label":"a"},{"label":"b"},{"label":"c"},{"label":"d"},{"label":"e"}]}]})).code,
        "bad_request"
    );
    assert_eq!(
        bad(json!({"questions":[{"question":"x".repeat(1_001),"options":[{"label":"a"},{"label":"b"}]}]})).code,
        "bad_request"
    );
    assert_eq!(
        bad(json!({"questions":[{"question":"Q","options":[{"label":"x".repeat(81)},{"label":"b"}]}]})).code,
        "bad_request"
    );
    assert_eq!(
        bad(json!({"questions":[{"question":"Q","options":[{"label":"a","detail":"x".repeat(161)},{"label":"b"}]}]})).code,
        "bad_request"
    );
    // A long first question is cut to 256 characters in the title.
    let long_question = "q".repeat(1_000);
    let ok = ask_tool(
        &meta,
        &transport,
        &clock,
        &ids,
        &conv_id,
        "task_long",
        json!({"questions":[{"question":long_question,"options":[{"label":"a"},{"label":"b"}]}]}),
    )
    .unwrap();
    let long_row = meta
        .read(|r| catalog::get_attention_item(r, ok["itemId"].as_str().unwrap()))
        .unwrap()
        .unwrap();
    assert_eq!(long_row.title.as_deref().unwrap().chars().count(), 256);
}

#[test]
fn a_new_ask_cancels_the_open_one_of_this_chat() {
    let meta = new_meta();
    let clock = TestClock::new(160_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);
    transport.register(mk_browser_att("cb", WsKind::CloudBrowser, clock.now_ms()));
    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "Cancel Bot".into(),
            slug: Some("cancelbot".into()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("proposer".into()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            enabled: Some(true),
            project_ids: None,
        },
    )
    .unwrap()["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let conv_id = create_active_bot_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        &bot_id,
        CloudOwnerKind::BotPersistent,
        CloudTrustClass::OwnerTrusted,
        "Cancel Chat",
    );
    let other_conv = create_active_bot_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        &bot_id,
        CloudOwnerKind::BotPersistent,
        CloudTrustClass::OwnerTrusted,
        "Other Chat",
    );

    let first = ask_tool(&meta, &transport, &clock, &ids, &conv_id, "task_1", ask_questions()).unwrap();
    let first_id = first["itemId"].as_str().unwrap().to_owned();
    let other = ask_tool(&meta, &transport, &clock, &ids, &other_conv, "task_1", ask_questions()).unwrap();
    let other_id = other["itemId"].as_str().unwrap().to_owned();
    transport.clear_sent();
    clock.advance(10);

    let second = ask_tool(&meta, &transport, &clock, &ids, &conv_id, "task_2", ask_questions()).unwrap();
    let second_id = second["itemId"].as_str().unwrap().to_owned();
    assert_ne!(first_id, second_id);
    let closed = meta
        .read(|r| catalog::get_attention_item(r, &first_id))
        .unwrap()
        .unwrap();
    assert_eq!(closed.state, "cancelled");
    assert_eq!(closed.resolution.as_deref(), Some("replaced"));
    assert_eq!(closed.resolved_at, Some(160_010));
    let open = meta
        .read(|r| catalog::get_attention_item(r, &second_id))
        .unwrap()
        .unwrap();
    assert_eq!(open.state, "open");
    // The other chat's question is untouched.
    let untouched = meta
        .read(|r| catalog::get_attention_item(r, &other_id))
        .unwrap()
        .unwrap();
    assert_eq!(untouched.state, "open");
    // Both the cancelled row and the new row are broadcast.
    let frames = transport.sent_frames_for("cb");
    assert_eq!(frames.len(), 2);
    assert!(frames.iter().any(|f| f["itemId"] == first_id && f["state"] == "cancelled"));
    assert!(frames.iter().any(|f| f["itemId"] == second_id && f["state"] == "open"));
    // The cancelled row is a tombstone in attention_closed.
    let tombstone = meta
        .read(|r| catalog::list_attention_closed_since(r, 0, 20))
        .unwrap()
        .into_iter()
        .find(|c| c.item_id == first_id)
        .expect("cancelled tombstone");
    assert_eq!(tombstone.closed_state, "cancelled");
    // Replaying the old task id returns its cancelled state and changes nothing.
    let replay = ask_tool(&meta, &transport, &clock, &ids, &conv_id, "task_1", ask_questions()).unwrap();
    assert_eq!(replay["itemId"], first_id);
    assert_eq!(replay["state"], "cancelled");
}

#[test]
fn bot_ask_without_task_id_is_refused() {
    let meta = new_meta();
    let clock = TestClock::new(170_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);
    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "No Task Bot".into(),
            slug: Some("notaskbot".into()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("proposer".into()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            enabled: Some(true),
            project_ids: None,
        },
    )
    .unwrap()["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let conv_id = create_active_bot_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        &bot_id,
        CloudOwnerKind::BotPersistent,
        CloudTrustClass::OwnerTrusted,
        "No Task Chat",
    );
    for task_id in ["", "   ", "0", " 0 "] {
        let err = ask_tool(&meta, &transport, &clock, &ids, &conv_id, task_id, ask_questions()).unwrap_err();
        assert_eq!((err.status, err.code.as_str()), (400, "missing_task_id"), "task id {task_id:?}");
    }
    let count: i64 = meta
        .read(|r| r.query_scalar("SELECT COUNT(*) FROM attention_items", &[]))
        .unwrap()
        .unwrap_or(0);
    assert_eq!(count, 0);
}
