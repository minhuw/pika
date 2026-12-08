use std::collections::BTreeMap;

use pika_core::traits::{Meta, Objects, ZstdCodec};
use serde::Deserialize;
use serde_json::{Value, json};
use url::form_urlencoded;

use crate::auth::{
    AUTHORIZE_CSP, AuthMode, LoginRequest, OwnerPrincipal, PkceTokenExchangeRequest,
    TurnHttpClient, authenticate_owner, build_callback_redirect_url, build_set_session_cookie,
    delete_auth_session, exchange_pkce_code, generate_authorize_csrf_token, handle_login,
    handle_logout, is_same_origin_or_public, issue_pkce_code, list_auth_sessions,
    list_owner_tokens, mint_owner_token, parse_authorize_params, parse_bearer_token,
    render_pkce_authorize_html, revoke_all_auth_sessions, revoke_owner_token, session_cookie_path,
    verify_authorize_csrf_token,
};
use crate::ui::user_mount_base;
use crate::ws_hub::{WS_CLOSE_UNAUTHORIZED, WsTransport, close_conns_by_tag};

use super::DispatchEnv;
use super::http::{
    HttpRequest, HttpResponse, check_csrf, clear_cookie_hdr, client_ip, is_https, map_auth_err,
    ok_json, or_ret, or_ret_some, parse_json_body, parse_json_or_default, pct_decode, qp_any,
    redirect_302,
};

pub(super) fn handle_pkce_token_exchange_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if parse_bearer_token(req.header("authorization")).is_some() {
        let resp = match authenticate_owner(
            env.meta,
            env.worker_cfg,
            env.clock,
            req.header("authorization"),
            None,
            None,
        ) {
            Ok(OwnerPrincipal::OwnerToken { .. }) => HttpResponse::err(403, "forbidden"),
            Ok(_) => HttpResponse::err(401, "unauthorized"),
            Err(e) => map_auth_err(e),
        };
        return resp.with_no_store();
    }
    if let Err(e) = check_csrf(req, env.worker_cfg, true) {
        return map_auth_err(e);
    }
    let body: PkceTokenExchangeRequest = or_ret!(parse_json_body(req));
    exchange_pkce_code(env.meta, env.clock, env.id_gen, body)
        .map_or_else(map_auth_err, |v| ok_json(&v))
        .with_no_store()
}

pub(super) fn handle_me_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if req.method != "GET" {
        return HttpResponse::err(405, "method_not_allowed");
    }
    let ip = client_ip(req, env.worker_cfg);
    let authenticated = if parse_bearer_token(req.header("authorization")).is_some() {
        match authenticate_owner(
            env.meta,
            env.worker_cfg,
            env.clock,
            req.header("authorization"),
            req.header("cookie"),
            Some(&ip),
        ) {
            Ok(_) => true,
            Err(e) => return map_auth_err(e).with_no_store(),
        }
    } else {
        match env.worker_cfg.auth_mode {
            AuthMode::None | AuthMode::Proxy => true,
            AuthMode::Password => authenticate_owner(
                env.meta,
                env.worker_cfg,
                env.clock,
                None,
                req.header("cookie"),
                Some(&ip),
            )
            .is_ok(),
        }
    };
    let password_required = env.worker_cfg.auth_mode == AuthMode::Password;
    HttpResponse::json(
        200,
        &json!({
            "authenticated": authenticated,
            "passwordRequired": password_required,
            "authMode": env.worker_cfg.auth_mode.as_str(),
        }),
    )
    .with_no_store()
}

pub(super) fn handle_login_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if req.method != "POST" {
        return HttpResponse::err(405, "method_not_allowed");
    }
    let ip = client_ip(req, env.worker_cfg);
    if parse_bearer_token(req.header("authorization")).is_some() {
        match authenticate_owner(
            env.meta,
            env.worker_cfg,
            env.clock,
            req.header("authorization"),
            req.header("cookie"),
            Some(&ip),
        ) {
            Ok(p) if p.is_owner_token() => return HttpResponse::err(403, "forbidden"),
            Ok(_) => {}
            Err(e) => return map_auth_err(e).with_no_store(),
        }
    }
    if let Err(e) = check_csrf(req, env.worker_cfg, false) {
        return map_auth_err(e);
    }
    let body: LoginRequest =
        if req.body.is_empty() && env.worker_cfg.auth_mode != AuthMode::Password {
            LoginRequest::default()
        } else {
            or_ret!(parse_json_body(req))
        };
    let ua = req.header("user-agent");
    match handle_login(env.meta, env.worker_cfg, env.clock, env.id_gen, &ip, ua, body) {
        Ok(Some((_sid, raw_token))) => {
            let c_path =
                session_cookie_path(&env.worker_cfg.base_path, env.uid, req.explicit_user_mount);
            let cookie = build_set_session_cookie(
                &raw_token,
                &c_path,
                env.worker_cfg.session_ttl_ms / 1000,
                is_https(req, env.worker_cfg),
            );
            HttpResponse::json(200, &json!({ "authenticated": true }))
                .with_header("set-cookie", cookie)
                .with_no_store()
        }
        Ok(None) => HttpResponse::json(200, &json!({ "authenticated": true })).with_no_store(),
        Err(e) => map_auth_err(e).with_no_store(),
    }
}

pub(super) fn handle_logout_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if req.method != "POST" {
        return HttpResponse::err(405, "method_not_allowed");
    }
    let uses_bearer = parse_bearer_token(req.header("authorization")).is_some();
    if let Err(e) = check_csrf(req, env.worker_cfg, uses_bearer) {
        return map_auth_err(e);
    }
    let ip = client_ip(req, env.worker_cfg);
    match authenticate_owner(
        env.meta,
        env.worker_cfg,
        env.clock,
        req.header("authorization"),
        req.header("cookie"),
        Some(&ip),
    ) {
        Ok(p) if p.is_owner_token() => return HttpResponse::err(403, "forbidden"),
        Ok(_) => {}
        Err(e) => return map_auth_err(e).with_no_store(),
    }
    let closed_sid = handle_logout(env.meta, req.header("cookie")).ok().flatten();
    if let Some(sid) = closed_sid {
        close_conns_by_tag(
            env.meta,
            env.ws_transport,
            &format!("osess:{sid}"),
            WS_CLOSE_UNAUTHORIZED,
            "logged_out",
        );
    }
    let clear = clear_cookie_hdr(req, env.worker_cfg, env.uid);
    ok_json(&json!({ "authenticated": env.worker_cfg.auth_mode != AuthMode::Password }))
        .with_header("set-cookie", clear)
        .with_no_store()
}

pub(super) fn handle_pkce_authorize_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if parse_bearer_token(req.header("authorization")).is_some() {
        return HttpResponse::err(403, "forbidden").with_no_store();
    }

    let mount_base = user_mount_base(&env.worker_cfg.base_path, env.uid, req.explicit_user_mount);
    let auth_res =
        authenticate_owner(env.meta, env.worker_cfg, env.clock, None, req.header("cookie"), None);

    let principal = match auth_res {
        Ok(p) => p,
        Err(_) => {
            if req.method == "GET" {
                let target = if req.query.is_empty() {
                    format!("{mount_base}/auth/client/authorize")
                } else {
                    format!("{mount_base}/auth/client/authorize?{}", req.query)
                };
                let encoded: String = form_urlencoded::byte_serialize(target.as_bytes()).collect();
                return redirect_302(format!("{mount_base}/login?next={encoded}"));
            }
            return HttpResponse::err(401, "unauthorized").with_no_store();
        }
    };

    if req.method == "GET" {
        let q = req.query_params();
        let params = or_ret!(parse_authorize_params(&q).map_err(|e| map_auth_err(e).with_no_store()));
        let csrf_token = or_ret!(
            generate_authorize_csrf_token(
                env.meta,
                env.clock,
                env.id_gen,
                env.uid,
                &principal,
                &params,
            )
            .map_err(|e| map_auth_err(e).with_no_store())
        );
        let html = render_pkce_authorize_html(&mount_base, env.uid, &params, &csrf_token);
        return HttpResponse {
            status: 200,
            headers: vec![
                ("content-type".to_owned(), "text/html; charset=utf-8".to_owned()),
                ("content-security-policy".to_owned(), AUTHORIZE_CSP.to_owned()),
                ("cache-control".to_owned(), "no-store".to_owned()),
            ],
            body: html.into_bytes(),
            ws_accept: None,
        };
    }

    if req.method == "POST" {
        if let Some(sfs) = req.header("sec-fetch-site")
            && sfs.trim().eq_ignore_ascii_case("cross-site")
        {
            return HttpResponse::err(403, "forbidden_origin").with_no_store();
        }
        // Non-browser clients without Origin/Referer still verify the HMAC-signed CSRF token below.
        if let Err(e) = is_same_origin_or_public(
            req.header("origin"),
            req.header("referer"),
            req.header("host"),
            is_https(req, env.worker_cfg),
            env.worker_cfg.public_origin.as_deref(),
        ) {
            return map_auth_err(e).with_no_store();
        }

        let ct = req
            .header("content-type")
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();

        let mut param_map = req.query_params();
        let approved: bool;
        if ct == "application/json" {
            let Ok(v) = serde_json::from_slice::<BTreeMap<String, Value>>(&req.body) else {
                return HttpResponse::err(400, "invalid_json").with_no_store();
            };
            approved = matches!(v.get("approve"), Some(Value::Bool(true)))
                || matches!(v.get("approve").and_then(Value::as_str), Some("1" | "true"));
            for (k, val) in v {
                if let Some(s) = val.as_str()
                    && (!s.is_empty() || !param_map.contains_key(&k))
                {
                    param_map.insert(k, s.to_owned());
                }
            }
        } else if ct == "application/x-www-form-urlencoded"
            || (req.body.is_empty() && !req.query.is_empty())
        {
            let mut body_map = BTreeMap::new();
            let src = if !req.body.is_empty() {
                req.body.as_slice()
            } else {
                req.query.as_bytes()
            };
            for (k, v) in form_urlencoded::parse(src) {
                body_map.insert(k.into_owned(), v.into_owned());
            }
            approved = matches!(
                body_map.get("approve").map(String::as_str),
                Some("1" | "true")
            );
            for (k, v) in body_map {
                if !v.is_empty() || !param_map.contains_key(&k) {
                    param_map.insert(k, v);
                }
            }
        } else {
            return HttpResponse::err(415, "unsupported_media_type").with_no_store();
        };

        let params = or_ret!(
            parse_authorize_params(&param_map).map_err(|e| map_auth_err(e).with_no_store())
        );
        let csrf_submitted = qp_any(&param_map, &["csrf_token", "_csrf", "csrf"]);
        if let Err(e) = verify_authorize_csrf_token(
            env.meta,
            env.clock,
            env.uid,
            &principal,
            &params,
            csrf_submitted,
        ) {
            return map_auth_err(e).with_no_store();
        }
        if !approved {
            return HttpResponse::err(403, "access_denied").with_no_store();
        }
        let code = or_ret!(
            issue_pkce_code(env.meta, env.clock, env.id_gen, &params)
                .map_err(|e| map_auth_err(e).with_no_store())
        );
        return redirect_302(build_callback_redirect_url(
            &params.redirect_uri,
            &code,
            params.state.as_deref(),
        ));
    }

    HttpResponse::err(405, "method_not_allowed").with_no_store()
}

fn revoke_owner_client_resp<M: Meta>(
    meta: &M,
    ws_transport: &dyn WsTransport,
    id: &str,
    override_hash: Option<&str>,
) -> HttpResponse {
    match revoke_owner_token(meta, id) {
        Ok(Some(hash)) => {
            let tag_hash = override_hash.unwrap_or(&hash);
            close_conns_by_tag(
                meta,
                ws_transport,
                &format!("otok:{tag_hash}"),
                WS_CLOSE_UNAUTHORIZED,
                "owner_token_revoked",
            );
            HttpResponse::empty(204).with_no_store()
        }
        Ok(None) => HttpResponse::err(404, "unknown_client"),
        Err(e) => map_auth_err(e),
    }
}

pub(super) fn dispatch_owner_auth_routes<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    principal: &OwnerPrincipal,
    req: &HttpRequest,
    subpath: &str,
) -> Option<HttpResponse>
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let cur_session_hash = match principal {
        OwnerPrincipal::Cookie { session_hash } => Some(session_hash.as_str()),
        _ => None,
    };

    if req.method == "GET" && subpath == "/auth/sessions" {
        return Some(
            list_auth_sessions(env.meta, cur_session_hash, env.clock.now_ms()).map_or_else(
                map_auth_err,
                |list| ok_json(&json!({ "items": list })).with_no_store(),
            ),
        );
    }
    if req.method == "POST" && subpath == "/auth/sessions/revoke-all" {
        let ids = match revoke_all_auth_sessions(env.meta, None) {
            Ok(ids) => ids,
            Err(e) => return Some(map_auth_err(e)),
        };
        for sid in &ids {
            close_conns_by_tag(
                env.meta,
                env.ws_transport,
                &format!("osess:{sid}"),
                WS_CLOSE_UNAUTHORIZED,
                "session_revoked",
            );
        }
        return Some(
            ok_json(&json!({}))
                .with_header("set-cookie", clear_cookie_hdr(req, env.worker_cfg, env.uid))
                .with_no_store(),
        );
    }
    if req.method == "DELETE" && subpath.starts_with("/auth/sessions/") {
        let sid = pct_decode(subpath.strip_prefix("/auth/sessions/").unwrap_or(""));
        let hashes = match delete_auth_session(env.meta, &sid) {
            Ok(h) => h,
            Err(e) => return Some(map_auth_err(e)),
        };
        if hashes.is_empty() {
            return Some(HttpResponse::err(404, "unknown_session"));
        }
        let mut revoked_current = false;
        for h in &hashes {
            if cur_session_hash == Some(h.as_str()) {
                revoked_current = true;
            }
            close_conns_by_tag(
                env.meta,
                env.ws_transport,
                &format!("osess:{h}"),
                WS_CLOSE_UNAUTHORIZED,
                "session_revoked",
            );
        }
        let mut resp = HttpResponse::empty(204).with_no_store();
        if revoked_current {
            resp = resp.with_header("set-cookie", clear_cookie_hdr(req, env.worker_cfg, env.uid));
        }
        return Some(resp);
    }

    if req.method == "GET" && subpath == "/auth/clients" {
        return Some(list_owner_tokens(env.meta).map_or_else(map_auth_err, |c| {
            ok_json(&json!({ "items": c })).with_no_store()
        }));
    }
    if req.method == "POST" && subpath == "/auth/clients" {
        #[derive(Deserialize, Default)]
        struct MintBody {
            #[serde(default)]
            name: Option<String>,
            #[serde(default)]
            label: Option<String>,
        }
        let body: MintBody = or_ret_some!(parse_json_or_default(req));
        let label = body
            .name
            .or(body.label)
            .unwrap_or_else(|| "Owner Token".to_owned());
        return Some(mint_owner_token(env.meta, env.clock, env.id_gen, &label).map_or_else(
            map_auth_err,
            |issued| HttpResponse::json(201, &issued).with_no_store(),
        ));
    }
    if req.method == "DELETE" && subpath == "/auth/clients/self" {
        let OwnerPrincipal::OwnerToken { id, token_hash, .. } = principal else {
            return Some(HttpResponse::err(401, "unauthorized").with_no_store());
        };
        return Some(revoke_owner_client_resp(
            env.meta,
            env.ws_transport,
            id,
            Some(token_hash),
        ));
    }
    if req.method == "DELETE" && subpath.starts_with("/auth/clients/") {
        let id = pct_decode(subpath.strip_prefix("/auth/clients/").unwrap_or(""));
        return Some(revoke_owner_client_resp(env.meta, env.ws_transport, &id, None));
    }

    None
}
