//! RFC-009 Step 4B mandatory regression & acceptance tests:
//! - `DoRpcError` verbatim forwarding + allowlisted headers + `502` transport never `"unauthorized"`
//! - Typed `CoreError::BusySearch` (in-DO `FlushHot` + alarm, 0 extra RPCs) &
//!   `CoreError::CatalogRevConflict` (`"catalog_rev_conflict"` internal round-trip + 4-attempt retry)
//! - `matchit 0.7` routing, trailing-slash normalization, `/auth/*` & `/__internal/*` `404`/`405`
//!   parity, empty `:param` on `//`, webhooks, `OPTIONS` CORS `public_enabled`
//! - Exact 4-stage execution order, case-insensitive `BEARER`, Stage-2 CSRF before Stage-3 `405`,
//!   header-only `415` after `405`, `POST /__internal/preflight` (`do_preflight` +
//!   `filter_preflight_headers` + zero state mutation on `parse_json_or_default`)
//! - Strict raw-query validation matrix (`400 bad_request`) + `/auth/*` exemption
//! - Canonical `ApiError` golden serialization for every code in RFC-009 §6.2

mod common;

use std::sync::atomic::{AtomicUsize, Ordering};

use common::{WorkerHarness, json_body, pbkdf2_hash};
use pika_backend::auth::{AuthMode, TokenScope, WorkerConfig, mint_owner_token};
use pika_backend::handlers::ingest_core_err_api;
use pika_backend::platform::IsolateCaps;
use pika_backend::read::{ReadError, map_read_core_error, map_search_core_error};
use pika_backend::route_table::{RouteId, RouteMatch, match_route, route_entries};
use pika_backend::routing::{is_tail_ingest_route, resolve_worker_request};
use pika_backend::split_rpc::{
    AuthOperation, AuthOwnerReq, AuthOwnerResp, PREFLIGHT_ALLOWLIST_HEADERS, PreflightRpcReq,
    PreflightRpcResp, SearchPlanRpcOutcome, SearchPlanRpcReq, do_auth_node, do_auth_owner,
    do_preflight, do_search_plan_budgeted_with_limit, filter_preflight_headers,
    owner_scope_from_reply, worker_execute_search,
};
use pika_backend::{ApiError, DoRpcError};
use pika_core::catalog::{ATTENTION_ITEM_KINDS, OwnerTokenRow, insert_owner_token};
use pika_core::mem_cap::IsolateRole;
use pika_core::read_pin::ReadScope;
use pika_core::search_index::ReadScope as SearchScope;
use pika_core::search_index::pipeline::{
    ResolveGroupsInput, ResolveGroupsOutput, SearchCatalog, SearchPlan, SearchRequest,
    SearchRequestParams, parse_search_request,
};
use pika_core::tokenizer::ParsedQuery;
use pika_core::traits::Meta;
use pika_core::util::sha256_hex;
use pika_core::{CoreError, CoreResult, EngineConfig};
use pika_edge::cloud_edge::phone_resolve_refusal;
use serde_json::{Value, json};

// =========================================================================
// 1. DoRpcError forwarding, allowlisted headers, & typed BusySearch / CatalogRevConflict
// =========================================================================

#[tokio::test]
async fn step4b_do_rpc_error_forwarding_and_typed_search_contention() {
    // 1a. `403 read_access_denied` forwards verbatim (recall/client.ts:19 & memory/client.ts:42)
    let denied_body = serde_json::to_vec(&ApiError::new(403, "read_access_denied")).unwrap();
    let denied = DoRpcError::from_http_response(
        403,
        &[
            ("Cache-Control".into(), "no-store".into()),
            ("X-Custom-Drop".into(), "secret".into()),
        ],
        &denied_body,
    );
    let api = denied.to_api_error();
    assert_eq!(api.status, 403);
    assert_eq!(api.code, "read_access_denied");
    assert_eq!(api.headers, vec![("cache-control".into(), "no-store".into())]);

    // 1b. `405` preserves `Allow` header; `503` preserves `Retry-After`
    let mna_body = serde_json::to_vec(&ApiError::method_not_allowed("GET, POST")).unwrap();
    let mna = DoRpcError::from_http_response(
        405,
        &[("Allow".into(), "GET, POST".into())],
        &mna_body,
    );
    let mna_api = mna.to_api_error();
    assert_eq!(mna_api.status, 405);
    assert_eq!(mna_api.code, "method_not_allowed");
    assert_eq!(mna_api.headers, vec![("allow".into(), "GET, POST".into())]);

    // 1c. `502` transport failure NEVER becomes `"unauthorized"`
    let transport_502 = DoRpcError::from_http_response(502, &[], b"upstream DO reset");
    let t_api = transport_502.to_api_error();
    assert_eq!(t_api.status, 502);
    assert_eq!(t_api.code, "bad_gateway");
    assert_ne!(t_api.code, "unauthorized");

    // 1d. `CoreError::BusySearch` & `CoreError::CatalogRevConflict` round-trip through DO RPC
    let busy_api = ApiError::from_core_for_do_rpc(&CoreError::BusySearch("hot full".into()));
    assert_eq!(busy_api.status, 503);
    assert_eq!(busy_api.code, "search_busy");
    let busy_decoded = DoRpcError::from_http_response(
        503,
        &[("Retry-After".into(), "1".into())],
        &serde_json::to_vec(&busy_api).unwrap(),
    );
    assert!(matches!(busy_decoded.into_core_error(), CoreError::BusySearch(_)));

    let rev_api =
        ApiError::from_core_for_do_rpc(&CoreError::CatalogRevConflict("catalog_rev changed".into()));
    assert_eq!(rev_api.status, 503);
    assert_eq!(rev_api.code, "catalog_rev_conflict");
    let rev_decoded = DoRpcError::from_http_response(
        503,
        &[("Retry-After".into(), "1".into())],
        &serde_json::to_vec(&rev_api).unwrap(),
    );
    assert!(matches!(
        rev_decoded.into_core_error(),
        CoreError::CatalogRevConflict(_)
    ));

    // Public search mapper emits `503 service_unavailable` + `Retry-After: 1` WITHOUT `busy_search`
    let pub_rev = map_search_core_error(&CoreError::CatalogRevConflict("rev raced".into()));
    assert_eq!(pub_rev.status, 503);
    assert_eq!(pub_rev.error, "service_unavailable");
    assert_eq!(pub_rev.retry_after_secs, Some(1));
    assert!(!pub_rev.busy_search);

    // `worker_execute_search` retries `CatalogRevConflict` 4 attempts before failing cleanly
    struct AlwaysRevConflictCatalog<'a> {
        meta: &'a common::SqliteTestMeta,
        clock: &'a dyn pika_core::traits::Clock,
        attempts: AtomicUsize,
    }
    impl SearchCatalog for AlwaysRevConflictCatalog<'_> {
        async fn begin_search(&self, req: &SearchRequest, q: &ParsedQuery) -> CoreResult<SearchPlan> {
            self.attempts.fetch_add(1, Ordering::SeqCst);
            pika_backend::split_rpc::do_search_plan(
                &EngineConfig::default(),
                self.meta,
                self.clock,
                &SearchPlanRpcReq {
                    uid: "default".into(),
                    req: req.clone(),
                    q: q.clone(),
                },
            )
        }
        async fn resolve_groups(&self, _input: &ResolveGroupsInput) -> CoreResult<ResolveGroupsOutput> {
            let wire = ApiError::from_core_for_do_rpc(&CoreError::CatalogRevConflict(
                "catalog_rev changed".into(),
            ));
            let decoded = DoRpcError::from_http_response(
                503,
                &[("Retry-After".into(), "1".into())],
                &serde_json::to_vec(&wire).unwrap(),
            );
            Err(decoded.into_core_error())
        }
        async fn current_catalog_rev(&self) -> CoreResult<u64> {
            Ok(99)
        }
    }

    let h = WorkerHarness::none_auth();
    let caps = IsolateCaps::for_role(IsolateRole::EdgeWorker);
    let catalog = AlwaysRevConflictCatalog {
        meta: &h.meta,
        clock: &h.clock,
        attempts: AtomicUsize::new(0),
    };
    let params = SearchRequestParams {
        q: Some("needle"),
        scope: SearchScope::Owner,
        ..Default::default()
    };
    let err = worker_execute_search(
        &catalog,
        &h.objs,
        &h.codec,
        &h.clock,
        &caps,
        ReadScope::Owner,
        &params,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, CoreError::CatalogRevConflict(_)));
    assert_eq!(catalog.attempts.load(Ordering::SeqCst), 4);

    // 1e. `do_search_plan_budgeted_with_limit`: non-empty `search_hot` over budget -> `BusySearch`;
    // empty `search_hot` over budget -> `CompactSplitsNeeded` (zero infinite FlushHot loop!).
    let mut h2 = WorkerHarness::none_auth();
    let (_nid, pkn) = h2.create_node("search-node", true, None).await;
    let auth = format!("Bearer {pkn}");
    let r = h2
        .ingest_batch(
            &auth,
            json!({
                "streams": [{
                    "key": "session:s-hot",
                    "kind": "session",
                    "offset": 0,
                    "lines": [
                        serde_json::to_string(&json!({"type":"session","id":"s-hot","cwd":"/tmp/app","timestamp":"2026-01-01T00:00:00Z"})).unwrap(),
                        serde_json::to_string(&json!({"type":"message","id":"m1","timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"searchable alpha beta"}})).unwrap()
                    ]
                }]
            }),
        )
        .await;
    assert_eq!(r.status, 200);
    let sr = parse_search_request(&SearchRequestParams {
        q: Some("searchable"),
        scope: SearchScope::Owner,
        ..Default::default()
    })
    .unwrap();
    let q = pika_core::tokenizer::parse_search_query("searchable", false).unwrap();
    let plan_req = SearchPlanRpcReq {
        uid: "default".into(),
        req: sr.clone(),
        q: q.clone(),
    };
    let busy = do_search_plan_budgeted_with_limit(
        &EngineConfig::default(),
        &h2.meta,
        &h2.clock,
        &plan_req,
        16, // tiny cap forces budget exceeded while search_hot is non-empty
    )
    .unwrap();
    assert!(matches!(busy, SearchPlanRpcOutcome::BusySearch));

    // Clear `search_hot` -> budget exceeded now returns `CompactRequired`, NOT `BusySearch`.
    h2.meta
        .tx(|tx| {
            tx.execute("DELETE FROM search_hot", &[])?;
            Ok(())
        })
        .unwrap();
    let empty_hot = do_search_plan_budgeted_with_limit(
        &EngineConfig::default(),
        &h2.meta,
        &h2.clock,
        &plan_req,
        1, // even 1-byte cap with empty search_hot triggers CompactRequired
    )
    .unwrap();
    assert!(matches!(empty_hot, SearchPlanRpcOutcome::CompactRequired));
}

// =========================================================================
// 2. Routing, Trailing-Slash Normalization, `/auth/*` & `/__internal/*`, & `//`
// =========================================================================

#[tokio::test]
async fn step4b_routing_trailing_slashes_auth_internal_and_webhooks() {
    // Trailing-slash normalization before dispatch + `/__internal/tail-ingest/`
    let r1 = resolve_worker_request("/api/node/ingest/stage-line/", "", "", "default").unwrap();
    assert_eq!(r1.rel_path, "/api/node/ingest/stage-line");
    let r2 = resolve_worker_request("/__internal/tail-ingest/", "", "", "default").unwrap();
    assert_eq!(r2.rel_path, "/__internal/tail-ingest");
    assert!(is_tail_ingest_route(&r2.rel_path));
    assert!(is_tail_ingest_route("/__internal/tail-ingest/"));

    // Empty `:param` on `//` returns `404 NotFound`
    for empty_param in [
        "/api/v1/sessions//entries",
        "/api/v1/sessions//turns",
        "/api/v1/nodes//extra",
        "/api/public/webhooks/",
        "/api/public/webhooks/a/b",
        "/api/v1/workspace/projects/",
    ] {
        // Note: `/api/v1/workspace/projects/` normalizes to `/api/v1/workspace/projects` (OwnerDeckProjects),
        // whereas `/api/public/webhooks/` has no route at `/api/public/webhooks` -> NotFound!
        if empty_param == "/api/v1/workspace/projects/" {
            let m = match_route(empty_param);
            assert!(matches!(m, RouteMatch::Matched(ref mr) if mr.id == RouteId::OwnerDeckProjects));
        } else {
            assert_eq!(match_route(empty_param), RouteMatch::NotFound, "{empty_param}");
        }
    }

    // Multi-segment `/api/v1/workspace/projects/*key` preserves slashes + percent-decoding
    let proj_match = match_route("/api/v1/workspace/projects/repo:https://github.com/org/repo");
    match proj_match {
        RouteMatch::Matched(m) => {
            assert_eq!(m.id, RouteId::OwnerDeckProject);
            assert_eq!(m.param_decoded("key"), "repo:https://github.com/org/repo");
        }
        other => panic!("expected OwnerDeckProject, got {other:?}"),
    }

    // `/auth/*` & `/__internal/*` unknown paths return 404 (NEVER UI HTML); known routes return 405 Allow
    let mut h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        tail_ingest_secret: Some("tail-secret-123".into()),
        ..Default::default()
    });
    for unknown in ["/auth/nonexistent", "/auth/foo/bar", "/__internal/nonexistent"] {
        let resp = h.get(unknown).await;
        assert_eq!(resp.status, 404, "unknown={unknown}");
        assert_eq!(json_body(&resp), json!({ "error": "not_found" }));
    }

    for (method, path, hdrs) in [
        ("GET", "/auth/clients/token", vec![]),
        ("HEAD", "/auth/clients/token", vec![]),
        ("GET", "/__internal/tail-ingest", vec![("x-pika-tail-secret", "tail-secret-123")]),
        ("HEAD", "/__internal/tail-ingest", vec![("x-pika-tail-secret", "tail-secret-123")]),
        ("GET", "/__internal/tail-ingest/", vec![("x-pika-tail-secret", "tail-secret-123")]),
    ] {
        let resp = h.call(path, method, hdrs, vec![]).await;
        assert_eq!(resp.status, 405, "{method} {path}");
        assert_eq!(resp.header("allow"), Some("POST"), "{method} {path}");
        assert_eq!(json_body(&resp)["error"], "method_not_allowed");
    }

    // `/api/public/webhooks/:hookId`: GET/PUT -> 405 Allow: POST; `/a/b` -> 404; exempt from `public_enabled`
    let mut h_no_pub = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        public_enabled: false,
        ..Default::default()
    });
    assert_eq!(h_no_pub.get("/api/public/webhooks/hook-1").await.status, 405);
    assert_eq!(
        h_no_pub.call("/api/public/webhooks/hook-1", "PUT", vec![], vec![]).await.status,
        405
    );
    assert_eq!(h_no_pub.call("/api/public/webhooks/a/b", "POST", vec![], vec![]).await.status, 404);
    // `OPTIONS /api/public/{statistics,usage}` respects `public_enabled`
    assert_eq!(h_no_pub.call("/api/public/statistics", "OPTIONS", vec![], vec![]).await.status, 404);
    assert_eq!(h_no_pub.call("/api/public/usage", "OPTIONS", vec![], vec![]).await.status, 404);
    assert_eq!(h.call("/api/public/statistics", "OPTIONS", vec![], vec![]).await.status, 204);
    assert_eq!(h.call("/api/public/usage", "OPTIONS", vec![], vec![]).await.status, 204);
}

// =========================================================================
// 3. 4-Stage Execution Order, Case-Insensitive BEARER, Feature Flags, & `POST /__internal/preflight`
// =========================================================================

#[tokio::test]
async fn step4b_four_stage_order_preflight_csrf_and_feature_flags() {
    let mut h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(pbkdf2_hash("secret-pass")),
        nodes_enabled: true,
        visitor_analytics_enabled: false,
        ..Default::default()
    });
    let cookie = h.login_cookie("secret-pass").await;
    let (_nid, pkn) = h.create_node("node-1", true, Some(&cookie)).await;
    let (_nid2, pkn_no_read) = h.create_node("node-noread", false, Some(&cookie)).await;
    h.worker_cfg.nodes_enabled = false;
    let pko = mint_owner_token(&h.meta, &h.clock, &h.id_gen, "cli").unwrap();
    let pko_auth = format!("Bearer {}", pko.token);
    let pkn_bearer = format!("BEARER {pkn}");

    // Case-insensitive `Authorization: BEARER pkn_...` -> `403 forbidden` on both `do_auth_owner`
    // and `/api/v1/sessions/s1/entries`, and `401` on `/api/v1/{me,login,logout}`!
    let lower_res = do_auth_owner(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &AuthOwnerReq {
            authorization: Some(pkn_bearer.clone()),
            cookie: None,
            operation: None,
        },
    );
    assert!(matches!(lower_res, Err(e) if e.status == 403 && e.error == "forbidden"));

    for ep in ["/api/v1/me", "/api/v1/login", "/api/v1/logout"] {
        let method = if ep == "/api/v1/me" { "GET" } else { "POST" };
        let resp = h
            .call(
                ep,
                method,
                vec![
                    ("authorization", &pkn_bearer),
                    ("content-type", "application/json"),
                ],
                b"{}".to_vec(),
            )
            .await;
        assert_eq!(resp.status, 401, "{method} {ep}");
    }

    // `do_auth_node` also accepts case-insensitive `BEARER` and returns `403 read_access_denied` when read_access=false
    let no_read = do_auth_node(
        &h.meta,
        &pika_backend::split_rpc::AuthNodeReq {
            authorization: Some(format!("bEaReR {pkn_no_read}")),
            require_read_access: true,
        },
    );
    assert!(matches!(no_read, Err(e) if e.status == 403 && e.error == "read_access_denied"));

    // Stage-2 Origin/Sec-Fetch-Site CSRF fires BEFORE Stage-3 `405` on `/api/v1/sessions/s1/entries`
    // & `/api/v1/model-catalog` & `/api/v1/logout` & `/api/v1/login`
    for path in [
        "/api/v1/sessions/s1/entries",
        "/api/v1/model-catalog",
        "/api/v1/logout",
        "/api/v1/login",
    ] {
        let resp = h
            .call(
                path,
                "POST",
                vec![
                    ("cookie", &cookie),
                    ("host", "pika.example"),
                    ("origin", "https://evil.example"),
                    ("content-type", "text/plain"),
                ],
                b"bad".to_vec(),
            )
            .await;
        assert_eq!(resp.status, 403, "POST {path} expected Stage-2 403 before 405/415");
        assert_eq!(json_body(&resp)["error"], "forbidden_origin");
    }

    // Stage-3 header-only `415` fires AFTER `405 Allow`
    let bad_ct_token = h
        .call(
            "/auth/clients/token",
            "POST",
            vec![("content-type", "text/plain")],
            b"x".to_vec(),
        )
        .await;
    assert_eq!(bad_ct_token.status, 415);
    assert_eq!(json_body(&bad_ct_token)["error"], "unsupported_media_type");

    let bad_ct_login = h
        .call(
            "/api/v1/login",
            "POST",
            vec![
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("content-type", "text/plain"),
            ],
            b"x".to_vec(),
        )
        .await;
    assert_eq!(bad_ct_login.status, 415);

    // Feature flags: `nodes_enabled == false` gates `/api/node/join`, `/api/v1/workspace/*`,
    // `/api/node/sync/{providers,bots}/*`, `/api/v1/node/connect`; does NOT gate `/api/v1/rtc/ice-servers`
    // or `/api/v1/workspaces`!
    assert_eq!(h.post_json("/api/node/join", vec![], json!({})).await.status, 404);
    assert_eq!(
        h.get_auth("/api/v1/workspace/projects", &pko_auth).await.status,
        404
    );
    assert_eq!(
        h.get_auth("/api/node/sync/providers", &format!("Bearer {pkn}"))
            .await
            .status,
        404
    );
    assert_eq!(
        h.get_auth("/api/node/sync/bots", &format!("Bearer {pkn}"))
            .await
            .status,
        404
    );
    assert_eq!(
        h.get_auth("/api/v1/node/connect", &pko_auth).await.status,
        404
    );
    assert_eq!(
        h.get_auth("/api/v1/workspaces", &pko_auth).await.status,
        200
    );
    assert_eq!(
        h.post_json(
            "/api/v1/rtc/ice-servers",
            vec![("authorization", &pko_auth)],
            json!({}),
        )
        .await
        .status,
        200
    );

    // `filter_preflight_headers` strips oversized custom headers while keeping only the allowlist
    let huge = "x".repeat(256 * 1024);
    let filtered = filter_preflight_headers(&[
        ("X-Custom-Bomb".into(), huge),
        ("Authorization".into(), pko_auth.clone()),
        ("Content-Type".into(), "text/plain".into()),
    ]);
    assert_eq!(filtered.len(), 2);
    assert!(filtered
        .iter()
        .all(|(k, _)| PREFLIGHT_ALLOWLIST_HEADERS.contains(&k.as_str())));

    // `POST /__internal/preflight` (`do_preflight`):
    // (a) `POST /api/public/visitor-view` with `!visitor_analytics_enabled` -> `{ shortCircuit: 204 }`
    let vv = do_preflight(
        &h.worker_cfg,
        &h.meta,
        &h.clock,
        "default",
        &PreflightRpcReq {
            method: "POST".into(),
            rel_path: "/api/public/visitor-view".into(),
            raw_query: String::new(),
            headers: vec![("content-type".into(), "application/json".into())],
            url_scheme: "https".into(),
            explicit_user_mount: false,
        },
    );
    match vv {
        PreflightRpcResp::ShortCircuit(sc) => assert_eq!(sc.status, 204),
        other => panic!("expected ShortCircuit 204, got {other:?}"),
    }

    // (b) `POST /api/v1/bots` with `text/plain` -> `{ shortCircuit: 415 }`
    let bots_415 = do_preflight(
        &h.worker_cfg,
        &h.meta,
        &h.clock,
        "default",
        &PreflightRpcReq {
            method: "POST".into(),
            rel_path: "/api/v1/bots".into(),
            raw_query: String::new(),
            headers: vec![
                ("authorization".into(), pko_auth.clone()),
                ("content-type".into(), "text/plain".into()),
            ],
            url_scheme: "https".into(),
            explicit_user_mount: false,
        },
    );
    match bots_415 {
        PreflightRpcResp::ShortCircuit(sc) => assert_eq!(sc.status, 415),
        other => panic!("expected ShortCircuit 415, got {other:?}"),
    }

    // (c) `POST /api/v1/nodes/join-tickets` with `Bearer pko_` (when nodes_enabled=true) -> `Proceed`,
    //     while account/credential management (`POST /api/v1/auth/sessions/revoke-all`) -> `{ shortCircuit: 403 }`
    let mut cfg_nodes_on = h.worker_cfg.clone();
    cfg_nodes_on.nodes_enabled = true;
    let jt_ok = do_preflight(
        &cfg_nodes_on,
        &h.meta,
        &h.clock,
        "default",
        &PreflightRpcReq {
            method: "POST".into(),
            rel_path: "/api/v1/nodes/join-tickets".into(),
            raw_query: String::new(),
            headers: vec![
                ("authorization".into(), format!("Bearer {}", pko.token)),
                ("content-type".into(), "application/json".into()),
            ],
            url_scheme: "https".into(),
            explicit_user_mount: false,
        },
    );
    match jt_ok {
        PreflightRpcResp::Proceed { .. } => {}
        other => panic!("expected Proceed for Bearer pko_ on join-tickets, got {other:?}"),
    }
    let auth_403 = do_preflight(
        &cfg_nodes_on,
        &h.meta,
        &h.clock,
        "default",
        &PreflightRpcReq {
            method: "POST".into(),
            rel_path: "/api/v1/auth/sessions/revoke-all".into(),
            raw_query: String::new(),
            headers: vec![
                ("authorization".into(), format!("Bearer {}", pko.token)),
                ("content-type".into(), "application/json".into()),
            ],
            url_scheme: "https".into(),
            explicit_user_mount: false,
        },
    );
    match auth_403 {
        PreflightRpcResp::ShortCircuit(sc) => assert_eq!(sc.status, 403),
        other => panic!("expected ShortCircuit 403, got {other:?}"),
    }

    // (d) `POST /api/v1/nodes?a=1&a=2` (interactive cookie passes Stage 2 -> hits Stage 3 400)
    let dup_400 = do_preflight(
        &cfg_nodes_on,
        &h.meta,
        &h.clock,
        "default",
        &PreflightRpcReq {
            method: "POST".into(),
            rel_path: "/api/v1/nodes".into(),
            raw_query: "a=1&a=2".into(),
            headers: vec![
                ("cookie".into(), cookie.clone()),
                ("host".into(), "pika.example".into()),
                ("origin".into(), "https://pika.example".into()),
                ("content-type".into(), "application/json".into()),
            ],
            url_scheme: "https".into(),
            explicit_user_mount: false,
        },
    );
    match dup_400 {
        PreflightRpcResp::ShortCircuit(sc) => {
            assert_eq!(sc.status, 400);
            let b: Value = serde_json::from_str(&sc.body).unwrap();
            assert_eq!(b["error"], "bad_request");
        }
        other => panic!("expected ShortCircuit 400, got {other:?}"),
    }

    // (e) `POST /api/v1/auth/sessions/revoke-all` (`parse_json_or_default`) -> `{ proceed: true }` with ZERO DB mutation!
    let before_sessions = h.query_i64("SELECT COUNT(*) FROM auth_sessions", &[]);
    assert!(before_sessions >= 1);
    let revoke_preflight = do_preflight(
        &cfg_nodes_on,
        &h.meta,
        &h.clock,
        "default",
        &PreflightRpcReq {
            method: "POST".into(),
            rel_path: "/api/v1/auth/sessions/revoke-all".into(),
            raw_query: String::new(),
            headers: vec![
                ("cookie".into(), cookie.clone()),
                ("host".into(), "pika.example".into()),
                ("origin".into(), "https://pika.example".into()),
                ("content-type".into(), "application/json".into()),
            ],
            url_scheme: "https".into(),
            explicit_user_mount: false,
        },
    );
    assert_eq!(revoke_preflight, PreflightRpcResp::Proceed(true));
    assert_eq!(
        h.query_i64("SELECT COUNT(*) FROM auth_sessions", &[]),
        before_sessions,
        "do_preflight must NEVER mutate state"
    );

    // Empty `entries?from=10&to=5` returns `404` on missing session (moved AFTER session lookup)
    let missing_entries = h
        .get_auth("/api/v1/sessions/missing-sid/entries?from=10&to=5", &format!("Bearer {}", pko.token))
        .await;
    assert_eq!(missing_entries.status, 404);
}

// =========================================================================
// 4. Shared Raw-Query Validation Matrix (`400 bad_request`) & `/auth/*` Exemption
// =========================================================================

#[tokio::test]
async fn step4b_strict_raw_query_matrix_and_auth_pkce_exemption() {
    let mut h = WorkerHarness::none_auth();
    let (_nid, pkn) = h.create_node("q-node", true, None).await;
    let node_auth = format!("Bearer {pkn}");

    let bad_owner_queries = [
        "/api/v1/statistics?excludeUnpublished=",
        "/api/v1/statistics?days=7&days=7",
        "/api/v1/statistics?days=0",
        "/api/v1/usage?days=abc",
        "/api/v1/extension-usage?days=0",
        "/api/v1/telemetry?days=abc",
        "/api/v1/relay/rooms?includeArchived=",
        "/api/v1/relay/rooms/general?limit=abc",
        "/api/v1/relay/events?limit=abc",
        "/api/v1/search?q=hi&prefix=",
        "/api/v1/search?q=hi&limit=abc",
        "/api/v1/search?q=hi&limit=5&limit=5",
        "/api/v1/sessions/s1/entries?omit_memory=yes",
        "/api/v1/sessions/s1/entries?limit=abc",
        "/api/v1/sessions/s1/entries?from=abc",
        "/api/v1/sessions/s1/entries?after=abc",
        "/api/v1/sessions/s1/entries?to=abc",
        "/api/v1/sessions/s1/entries/0/raw?omit_memory=yes",
        "/api/v1/sessions/s1/entries/0/raw?omit_memory=1&omit_memory=1",
        "/api/v1/sessions/s1/updates?since=abc",
        "/api/v1/sessions/s1/updates?since=",
        "/api/v1/sessions/s1/turns?from=1&cursor=abc",
        "/api/v1/sessions/s1/turns?limit=abc",
        "/api/v1/herder/runs?limit=abc",
        "/api/v1/herder/runs/r1?from=abc",
    ];
    for uri in bad_owner_queries {
        let resp = h.get(uri).await;
        assert_eq!(resp.status, 400, "expected 400 for {uri}, got {}", resp.status);
        assert_eq!(json_body(&resp)["error"], "bad_request", "expected bad_request for {uri}");
    }

    // Agent memory empty `view=` rejected with `400 bad_request`
    let bad_mem = h.get_auth("/api/node/agent/memory?view=", &node_auth).await;
    assert_eq!(bad_mem.status, 400);
    assert_eq!(json_body(&bad_mem)["error"], "bad_request");

    // Valid edge values still accepted: `since=-1`, `days=all`, `excludeUnpublished=1`, `0`, `true`, `false`
    for ok_uri in [
        "/api/v1/statistics?days=all&excludeUnpublished=1",
        "/api/v1/statistics?days=7&excludeUnpublished=0",
        "/api/v1/usage?days=all&excludeUnpublished=true",
        "/api/v1/relay/rooms?includeArchived=false",
    ] {
        assert_eq!(h.get(ok_uri).await.status, 200, "expected 200 for {ok_uri}");
    }

    // `/auth/client/authorize` is EXEMPT from strict query validation (Desktop PKCE `local_join_ticket=1`)
    let pkce = h
        .call(
            "/auth/client/authorize?client_name=Desktop&redirect_uri=http%3A%2F%2F127.0.0.1%3A43210%2Fcallback&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&state=s1&local_join_ticket=1",
            "GET",
            vec![("host", "127.0.0.1:7171")],
            vec![],
        )
        .await;
    assert_eq!(pkce.status, 200, "pkce body: {}", String::from_utf8_lossy(&pkce.body));
}

// =========================================================================
// 5. Canonical `ApiError` Golden Serialization Matrix (§6.2 #3)
// =========================================================================

#[test]
fn step4b_canonical_api_error_golden_matrix() {
    let cases: Vec<(&str, ApiError, Value)> = vec![
        (
            "gap",
            ApiError::new(409, "gap").with_details(json!({ "key": "session:s1", "length": 128 })),
            json!({ "error": "gap", "details": { "key": "session:s1", "length": 128 } }),
        ),
        (
            "conflict",
            ApiError::new(409, "conflict").with_details(json!({ "key": "session:s1", "length": 64 })),
            json!({ "error": "conflict", "details": { "key": "session:s1", "length": 64 } }),
        ),
        (
            "reprepare",
            ApiError::new(409, "reprepare").with_details(json!({ "retryable": true })),
            json!({ "error": "reprepare", "details": { "retryable": true } }),
        ),
        (
            "storage_inconsistency_ingest",
            ingest_core_err_api(&CoreError::StorageInconsistency(
                "corrupt key=session:s1 tail".into(),
            )),
            json!({
                "error": "storage_inconsistency",
                "message": "storage inconsistency: corrupt key=session:s1 tail",
                "details": { "retryable": false, "scope": "storage", "key": "session:s1" }
            }),
        ),
        (
            "invalid_staged_line",
            ingest_core_err_api(&CoreError::BadRequest(
                "invalid_staged_line stagedKey=u/staging/k1 key=session:s1: empty".into(),
            )),
            json!({
                "error": "invalid_staged_line",
                "message": "bad request: invalid_staged_line stagedKey=u/staging/k1 key=session:s1: empty",
                "details": { "stagedKey": "u/staging/k1", "key": "session:s1" }
            }),
        ),
        (
            "invalid_staged_utf8",
            ingest_core_err_api(&CoreError::BadRequest(
                "invalid_staged_utf8 stagedKey=u/staging/k2 key=session:s2: invalid utf8".into(),
            )),
            json!({
                "error": "invalid_staged_utf8",
                "message": "bad request: invalid_staged_utf8 stagedKey=u/staging/k2 key=session:s2: invalid utf8",
                "details": { "stagedKey": "u/staging/k2", "key": "session:s2" }
            }),
        ),
        (
            "payload_too_large_read",
            ApiError::from(map_read_core_error(&CoreError::PayloadTooLarge("too big".into()))),
            json!({ "error": "payload_too_large", "message": "too big" }),
        ),
        (
            "payload_too_large_search",
            ApiError::from(map_search_core_error(&CoreError::PayloadTooLarge("too big".into()))),
            json!({ "error": "payload_too_large", "message": "too big" }),
        ),
        (
            "search_busy",
            ApiError::search_busy(Some("hot busy")),
            json!({ "error": "search_busy", "message": "hot busy", "details": { "retryable": true } }),
        ),
        (
            "mem_pool_busy",
            ApiError::mem_pool_busy(Some("saturated")),
            json!({ "error": "mem_pool_busy", "message": "saturated", "details": { "retryable": true, "reason": "mem_pool_busy" } }),
        ),
        (
            "memory_full_user_null_project",
            ApiError::new(422, "memory_full").with_details(json!({
                "budget": "per_scope",
                "indexBytes": 9000,
                "indexLines": 210,
                "limitBytes": 8192,
                "limitLines": 200,
                "project": null
            })),
            json!({
                "error": "memory_full",
                "details": {
                    "budget": "per_scope",
                    "indexBytes": 9000,
                    "indexLines": 210,
                    "limitBytes": 8192,
                    "limitLines": 200,
                    "project": null
                }
            }),
        ),
        (
            "unknown_session_omits_empty_message",
            ApiError::from(ReadError::new(400, "unknown_session")),
            json!({ "error": "unknown_session" }),
        ),
    ];

    for (label, api, expected) in cases {
        let actual: Value = serde_json::to_value(&api).unwrap();
        assert_eq!(actual, expected, "golden mismatch for {label}");
        // Must have zero stray top-level fields beyond { error, message?, details? }
        for key in actual.as_object().unwrap().keys() {
            assert!(
                matches!(key.as_str(), "error" | "message" | "details"),
                "non-canonical top-level key {key:?} in {label}"
            );
        }
    }
}

// =========================================================================
// 4. Phone tokens across mixed Edge / PikaDO versions (iOS phase 1, S1)
// =========================================================================

#[tokio::test]
async fn phone_token_mixed_versions() {
    let mut h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(pbkdf2_hash("secret-pass")),
        cloud_conv_bound: true,
        ..Default::default()
    });
    let _cookie = h.login_cookie("secret-pass").await;
    let insert_phone = |id: &str, token: &str| {
        let hash = sha256_hex(token.as_bytes());
        h.meta
            .tx(|tx| {
                insert_owner_token(
                    tx,
                    &OwnerTokenRow {
                        id: id.into(),
                        name: "Pika for iPhone".into(),
                        token_hash: hash.clone(),
                        created_at: 1,
                        last_seen_at: None,
                        last_ip: None,
                        scope: Some("phone".into()),
                    },
                )
            })
            .unwrap();
    };
    let phone = format!("pkp_{}", "P".repeat(43));
    insert_phone("tok_phone", &phone);
    let phone_signout = format!("pkp_{}", "Q".repeat(43));
    insert_phone("tok_phone_signout", &phone_signout);
    let phone_auth = format!("Bearer {phone}");
    let phone_signout_auth = format!("Bearer {phone_signout}");
    let full = mint_owner_token(&h.meta, &h.clock, &h.id_gen, "cli").unwrap();
    let full_auth = format!("Bearer {}", full.token);

    // Old Edge, new DO, a route the Edge answers: no `operation`, so `403 operation_required`.
    let err = do_auth_owner(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &AuthOwnerReq {
            authorization: Some(phone_auth.clone()),
            cookie: None,
            operation: None,
        },
    )
    .unwrap_err();
    assert_eq!((err.status, err.error), (403, "operation_required"));

    // New Edge, old DO: the old DO sends no `scope`, which is not enough for `pkp_` (401).
    let old_reply = AuthOwnerResp {
        ok: true,
        interactive: false,
        scope: None,
    };
    assert_eq!(
        owner_scope_from_reply(Some(&phone), &old_reply).unwrap_err().status,
        401
    );
    // ... and for everything else an absent `scope` means full, as today.
    assert_eq!(owner_scope_from_reply(Some(&full.token), &old_reply).unwrap(), TokenScope::Full);
    assert_eq!(owner_scope_from_reply(None, &old_reply).unwrap(), TokenScope::Full);
    let phone_reply = AuthOwnerResp {
        ok: true,
        interactive: false,
        scope: Some("phone".into()),
    };
    assert_eq!(owner_scope_from_reply(Some(&phone), &phone_reply).unwrap(), TokenScope::Phone);
    assert_eq!(
        owner_scope_from_reply(Some(&full.token), &phone_reply).unwrap_err().status,
        401
    );

    // A new Edge sends the operation for a route the DO knows; list and sign out are allowed.
    let list_op = AuthOperation {
        method: "GET".into(),
        path: "/api/v1/attention".into(),
    };
    let resp = do_auth_owner(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &AuthOwnerReq {
            authorization: Some(phone_auth.clone()),
            cookie: None,
            operation: Some(list_op),
        },
    )
    .unwrap();
    assert_eq!(resp.scope.as_deref(), Some("phone"));
    assert!(!resp.interactive);

    // Full tokens keep working with an operation present (a new Edge talking to a new DO).
    let sessions_op = AuthOperation {
        method: "GET".into(),
        path: "/api/v1/sessions".into(),
    };
    let resp = do_auth_owner(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &AuthOwnerReq {
            authorization: Some(full_auth.clone()),
            cookie: None,
            operation: Some(sessions_op),
        },
    )
    .unwrap();
    assert_eq!(resp.scope, None);

    // Release has no RouteId, so the phone token is refused (`403 forbidden`).
    let release_op = AuthOperation {
        method: "POST".into(),
        path: "/api/v1/cloud/conversations/cc_1/release".into(),
    };
    let err = do_auth_owner(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &AuthOwnerReq {
            authorization: Some(phone_auth.clone()),
            cookie: None,
            operation: Some(release_op.clone()),
        },
    )
    .unwrap_err();
    assert_eq!((err.status, err.error), (403, "forbidden"));
    // A full token is allowed there as before.
    let resp = do_auth_owner(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &AuthOwnerReq {
            authorization: Some(full_auth.clone()),
            cookie: None,
            operation: Some(release_op),
        },
    )
    .unwrap();
    assert!(resp.ok);

    // Forwarded routes go through the preflight of PikaDO: list and sign out work, others are 403.
    let resp = h
        .call("/api/v1/attention", "GET", vec![("authorization", &phone_auth)], vec![])
        .await;
    assert_eq!(resp.status, 200, "phone list: {}", common::body_str(&resp));
    let resp = h
        .call("/api/v1/sessions", "GET", vec![("authorization", &phone_auth)], vec![])
        .await;
    assert_eq!(resp.status, 403, "phone other route: {}", common::body_str(&resp));
    assert_eq!(json_body(&resp)["error"], "forbidden");
    let resp = h
        .call("/api/v1/sessions", "GET", vec![("authorization", &full_auth)], vec![])
        .await;
    assert_eq!(resp.status, 200, "full token sessions: {}", common::body_str(&resp));

    // `/me` keeps its `authenticate_owner` call and refuses a phone token with 403.
    let resp = h
        .call("/api/v1/me", "GET", vec![("authorization", &phone_auth)], vec![])
        .await;
    assert_eq!(resp.status, 403, "phone /me: {}", common::body_str(&resp));
    let resp = h
        .call("/api/v1/me", "GET", vec![("authorization", &full_auth)], vec![])
        .await;
    assert_eq!(resp.status, 200, "full /me: {}", common::body_str(&resp));

    // The socket's own `pko_`-only check refuses a phone token before `authenticate_owner`.
    let resp = h
        .call(
            "/api/v1/node/connect",
            "GET",
            vec![
                ("authorization", &phone_auth),
                ("upgrade", "websocket"),
                ("connection", "upgrade"),
            ],
            vec![],
        )
        .await;
    assert_eq!(resp.status, 401, "phone socket: {}", common::body_str(&resp));

    // Sign out works for a phone token and revokes only that row.
    let resp = h
        .call(
            "/api/v1/auth/clients/self",
            "DELETE",
            vec![("authorization", &phone_signout_auth)],
            vec![],
        )
        .await;
    assert_eq!(resp.status, 204, "phone sign out: {}", common::body_str(&resp));
    let resp = h
        .call(
            "/api/v1/auth/clients/self",
            "DELETE",
            vec![("authorization", &phone_signout_auth)],
            vec![],
        )
        .await;
    assert_eq!(resp.status, 401, "revoked phone token: {}", common::body_str(&resp));
}

// =========================================================================
// 5. Every route and method through the real preflight with a phone token
// =========================================================================

const WALK_METHODS: &[&str] = &[
    "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "PROPFIND", "get",
];

fn walk_config(mode: AuthMode) -> WorkerConfig {
    WorkerConfig {
        auth_mode: mode,
        password_hash: Some(pbkdf2_hash("pw")),
        cloud_conv_bound: true,
        documents_enabled: true,
        nodes_enabled: true,
        relay_enabled: true,
        agent_enabled: true,
        public_enabled: true,
        ..Default::default()
    }
}

fn concrete_path(pattern: &str) -> String {
    pattern
        .split('/')
        .map(|segment| {
            if segment.starts_with(':') || segment.starts_with('*') {
                "x1"
            } else {
                segment
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn insert_walk_phone(h: &WorkerHarness, id: &str, token: &str, scope: Option<&str>) {
    let hash = sha256_hex(token.as_bytes());
    h.meta
        .tx(|tx| {
            insert_owner_token(
                tx,
                &OwnerTokenRow {
                    id: id.into(),
                    name: id.into(),
                    token_hash: hash.clone(),
                    created_at: 1,
                    last_seen_at: None,
                    last_ip: None,
                    scope: scope.map(str::to_owned),
                },
            )
        })
        .unwrap();
}

#[tokio::test]
async fn walk_every_route_through_the_real_preflight() {
    let mut expected_phone = vec![
        "DELETE /api/v1/auth/clients/self".to_owned(),
        "GET /api/v1/attention".to_owned(),
        "GET /api/v1/attention/x1".to_owned(),
    ];
    expected_phone.sort();
    // The auth RPC passes `POST resolve` as `NeedsBody`; the Edge runs the final check after the
    // lookup (section C step 4), while `PikaDO`'s preflight cannot read the body and refuses it.
    let mut expected_phone_rpc = expected_phone.clone();
    expected_phone_rpc.push("POST /api/v1/attention/x1/resolve".to_owned());
    expected_phone_rpc.sort();
    for required in [
        RouteId::NodeRelaySessions,
        RouteId::NodeRelayRooms,
        RouteId::NodeRelayRoom,
    ] {
        assert!(
            route_entries().iter().any(|(_, id)| *id == required),
            "the walk must include {required:?}"
        );
    }

    for mode in [AuthMode::Password, AuthMode::None, AuthMode::Proxy] {
        let mut h = WorkerHarness::new(walk_config(mode));
        let phone = format!("pkp_{}", "P".repeat(43));
        insert_walk_phone(&h, "walk_phone", &phone, Some("phone"));
        let auth = format!("Bearer {phone}");
        let mut allowed = Vec::new();
        let mut rpc_allowed = Vec::new();
        for (pattern, id) in route_entries() {
            let path = concrete_path(pattern);
            for &method in WALK_METHODS {
                let label = format!("{method} {path}");
                let rpc = do_auth_owner(
                    &h.meta,
                    &h.worker_cfg,
                    &h.clock,
                    &AuthOwnerReq {
                        authorization: Some(auth.clone()),
                        cookie: None,
                        operation: Some(AuthOperation {
                            method: method.to_owned(),
                            path: path.clone(),
                        }),
                    },
                );
                if rpc.is_ok() {
                    rpc_allowed.push(label.clone());
                }

                let revokes_self = *id == RouteId::OwnerAuthClientsSelf && method == "DELETE";
                let token = if revokes_self {
                    let fresh = format!("pkp_{}", "R".repeat(43));
                    insert_walk_phone(&h, "walk_phone_revoke", &fresh, Some("phone"));
                    format!("Bearer {fresh}")
                } else {
                    auth.clone()
                };
                let headers = vec![
                    ("authorization", token.as_str()),
                    ("content-type", "application/json"),
                    ("upgrade", "websocket"),
                    ("connection", "upgrade"),
                ];
                let resp = h.call(&path, method, headers, b"{}".to_vec()).await;
                let expected_status = match (*id, method) {
                    (RouteId::OwnerAttention, "GET") => Some(200),
                    (RouteId::OwnerAttentionItem, "GET") => Some(404),
                    (RouteId::OwnerAuthClientsSelf, "DELETE") => Some(204),
                    _ => None,
                };
                if let Some(status) = expected_status {
                    assert_eq!(
                        resp.status,
                        status,
                        "{mode:?}: phone token may do {label}: {}",
                        common::body_str(&resp)
                    );
                    allowed.push(label.clone());
                    if revokes_self {
                        let again = h
                            .call(
                                &path,
                                method,
                                vec![("authorization", token.as_str())],
                                b"{}".to_vec(),
                            )
                            .await;
                        assert_eq!(
                            again.status, 401,
                            "{mode:?}: a revoked phone token must be refused on {label}"
                        );
                    }
                    continue;
                }
                if matches!(resp.status, 401 | 403) {
                    continue;
                }
                let plain = h
                    .call(
                        &path,
                        method,
                        vec![
                            ("content-type", "application/json"),
                            ("upgrade", "websocket"),
                            ("connection", "upgrade"),
                        ],
                        b"{}".to_vec(),
                    )
                    .await;
                assert_eq!(
                    (plain.status, common::body_str(&plain)),
                    (resp.status, common::body_str(&resp)),
                    "{mode:?}: phone token changed {label}, which should answer before owner auth"
                );
            }
        }
        allowed.sort();
        rpc_allowed.sort();
        assert_eq!(
            allowed, expected_phone,
            "{mode:?}: exact list of what a phone token may do"
        );
        assert_eq!(
            rpc_allowed, expected_phone_rpc,
            "{mode:?}: the auth RPC allows the list plus resolve as NeedsBody"
        );

        // The Edge-only release path is in no route table, so it is always refused.
        assert!(matches!(
            match_route("/api/v1/cloud/conversations/c1/release"),
            RouteMatch::NotFound
        ));
        for &method in WALK_METHODS {
            let err = do_auth_owner(
                &h.meta,
                &h.worker_cfg,
                &h.clock,
                &AuthOwnerReq {
                    authorization: Some(auth.clone()),
                    cookie: None,
                    operation: Some(AuthOperation {
                        method: method.to_owned(),
                        path: "/api/v1/cloud/conversations/c1/release".to_owned(),
                    }),
                },
            )
            .unwrap_err();
            assert_eq!(
                (err.status, err.error),
                (403, "forbidden"),
                "{mode:?}: release {method}"
            );
        }
    }

    // The resolve final check, action by action against every item kind (section C step 4).
    for &action in &["approve", "deny", "answer", "resolve", "dismiss"] {
        for &kind in ATTENTION_ITEM_KINDS {
            let allowed = matches!(
                (action, kind),
                ("approve" | "deny", "host_approval")
                    | ("answer" | "dismiss", "bot_question")
                    | ("answer" | "dismiss", "agent_question")
            );
            let refusal = phone_resolve_refusal(TokenScope::Phone, action, kind, None);
            assert_eq!(
                refusal.is_none(),
                allowed,
                "phone resolve {action} of {kind}"
            );
            if let Some(api) = refusal {
                assert_eq!((api.status, api.code.as_str()), (403, "forbidden"));
            }
            assert!(
                phone_resolve_refusal(TokenScope::Full, action, kind, None).is_none(),
                "full token resolve {action} of {kind}"
            );
        }
    }
}
