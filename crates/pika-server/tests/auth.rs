mod common;

use std::io::{BufRead, BufReader, Write};
use std::net::{IpAddr, SocketAddr};
use std::process::Stdio;
use std::sync::mpsc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Method, Request, StatusCode, header};
use common::*;
use pika::config::{AuthMode, CookieSecure, ServerConfig};
use std::sync::Arc;
use pika::auth::Auth;
use pika::http::router;
use pika::meta::SqliteDb;
use serde_json::{Value, json};

const PASSWORD: &str = "correct horse battery";
const INGEST: &str = "/api/ingest/v1/batch";

/// A request under construction.
struct Req {
    builder: axum::http::request::Builder,
    body: Body,
    peer: Option<IpAddr>,
}

impl Req {
    fn new(method: Method, path: &str) -> Req {
        Req { builder: Request::builder().method(method).uri(path), body: Body::empty(), peer: None }
    }
    fn get(path: &str) -> Req {
        Req::new(Method::GET, path)
    }
    fn delete(path: &str) -> Req {
        Req::new(Method::DELETE, path)
    }
    fn post(path: &str, body: Value) -> Req {
        let mut r = Req::new(Method::POST, path).header("content-type", "application/json");
        r.body = Body::from(body.to_string());
        r
    }
    fn patch(path: &str, body: Value) -> Req {
        let mut r = Req::new(Method::PATCH, path).header("content-type", "application/json");
        r.body = Body::from(body.to_string());
        r
    }
    fn bearer(self, token: &str) -> Req {
        self.header("authorization", &format!("Bearer {token}"))
    }
    fn form(path: &str, text: &str) -> Req {
        let mut r = Req::new(Method::POST, path).header("content-type", "application/x-www-form-urlencoded");
        r.body = Body::from(text.to_owned());
        r
    }
    fn header(mut self, name: &str, value: &str) -> Req {
        self.builder = self.builder.header(name, value);
        self
    }
    fn cookie(self, cookie: &str) -> Req {
        self.header("cookie", cookie)
    }
    fn peer(mut self, ip: &str) -> Req {
        self.peer = Some(ip.parse().unwrap());
        self
    }
    async fn send(self, app: &Router) -> Reply {
        let mut request = self.builder.body(self.body).unwrap();
        if let Some(ip) = self.peer {
            request.extensions_mut().insert(ConnectInfo(SocketAddr::new(ip, 40000)));
        }
        common::send(app, request).await
    }
}

fn config(env: &Env) -> ServerConfig {
    let mut config = ServerConfig::new(env.dir.path().join("data"));
    config.password = Some(PASSWORD.into());
    config
}

fn app(env: &Env, config: ServerConfig) -> Router {
    env.app_with(config).unwrap()
}

async fn login(app: &Router, password: &str) -> Reply {
    login_reply(app, "", password).await
}

async fn logged_in(app: &Router) -> String {
    common::login(app, PASSWORD).await
}

fn batch(host: &str) -> Value {
    json!({ "client": { "host": host, "pikaVersion": "0.2.0" }, "streams": [] })
}

async fn ingest_with(app: &Router, token: &str, host: &str) -> StatusCode {
    Req::post(INGEST, batch(host)).header("authorization", &format!("Bearer {token}")).send(app).await.status
}

fn set_sql(env: &Env, sql: &str) {
    env.store.write_sql(|tx| tx.execute_batch(sql)).unwrap();
}

/// Every byte of the database files, to check that a secret never reached them.
fn db_bytes(env: &Env) -> Vec<u8> {
    let data = env.dir.path().join("data");
    ["pika.db", "pika.db-wal"].iter().filter_map(|f| std::fs::read(data.join(f)).ok()).flatten().collect()
}

fn contains(haystack: &[u8], needle: &str) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle.as_bytes())
}

#[tokio::test]
async fn password_mode_refuses_to_start_without_a_password() {
    let env = env();
    let mut config = ServerConfig::new(env.dir.path().join("data"));
    let Err(e) = env.open_state(config.clone()) else { panic!("started without a password") };
    assert!(e.downcast_ref::<pika::auth::NoPassword>().is_some(), "{e:#}");
    config.password = Some(String::new());
    assert!(env.open_state(config.clone()).is_err());
    for mode in [AuthMode::Proxy, AuthMode::None] {
        config.auth = mode;
        assert!(env.open_state(config.clone()).is_ok(), "{mode:?}");
    }

    let data = env.dir.path().join("cli");
    let out = pika(&data).args(["serve", "--bind", "127.0.0.1:0"]).output().unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert_eq!(
        String::from_utf8_lossy(&out.stderr).trim(),
        "pika: no password configured. Run 'pika password set', set PIKA_PASSWORD_FILE or PIKA_PASSWORD, or set \
         PIKA_AUTH=proxy if your reverse proxy authenticates (PIKA_AUTH=none disables authentication)."
    );
    for mode in ["proxy", "none"] {
        let mut child = pika(&data)
            .args(["serve", "--bind", "127.0.0.1:0"])
            .env("PIKA_AUTH", mode)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let lines: Vec<String> = BufReader::new(child.stdout.take().unwrap())
            .lines()
            .map_while(Result::ok)
            .take_while(|l| !l.contains("listening on"))
            .collect();
        let running = child.try_wait().unwrap().is_none();
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(running, "{mode}: {lines:?}");
        assert!(lines.iter().any(|l| l.contains("WARN") && l.contains(&format!("PIKA_AUTH={mode}"))), "{lines:?}");
    }
}

#[tokio::test]
async fn password_sources_take_precedence_in_order() {
    let env = env();
    pika::auth::set_password(&env.store, "the-stored-password").unwrap();
    let file = env.dir.path().join("password");
    std::fs::write(&file, "the-file-password\n").unwrap();

    // The stored hash alone.
    let mut c = config(&env);
    c.password = None;
    let a = app(&env, c.clone());
    assert_eq!(login(&a, "the-stored-password").await.status, StatusCode::OK);

    // The password beats the stored hash.
    c.password = Some("the-env-password".into());
    let a = app(&env, c.clone());
    assert_eq!(login(&a, "the-stored-password").await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(login(&a, "the-env-password").await.status, StatusCode::OK);

    // The file beats both, without its trailing newline.
    c.password_file = Some(file.clone());
    let a = app(&env, c.clone());
    assert_eq!(login(&a, "the-env-password").await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(login(&a, "the-file-password\n").await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(login(&a, "the-file-password").await.status, StatusCode::OK);
    std::fs::write(&file, "keeps\n\n").unwrap();
    let a = app(&env, c.clone());
    assert_eq!(login(&a, "keeps\n").await.status, StatusCode::OK);

    std::fs::write(&file, "\n").unwrap();
    assert!(env.open_state(c.clone()).is_err());
    c.password_file = Some(env.dir.path().join("missing"));
    assert!(env.open_state(c.clone()).is_err());

    // A server on the stored hash picks up `password set` at once.
    let mut c = config(&env);
    c.password = None;
    let a = app(&env, c);
    pika::auth::set_password(&env.store, "a-newer-password").unwrap();
    assert_eq!(login(&a, "the-stored-password").await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(login(&a, "a-newer-password").await.status, StatusCode::OK);
    assert!(pika::auth::set_password(&env.store, "too-short").is_err());
}

#[tokio::test]
async fn password_set_stores_argon2id_and_signs_everyone_out() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let open_meta = || pika::meta::RusqliteMeta::open(&data.join("users").join("default.sqlite")).unwrap();
    let user_db_bytes = || -> Vec<u8> {
        let users = data.join("users");
        ["default.sqlite", "default.sqlite-wal"]
            .iter()
            .filter_map(|f| std::fs::read(users.join(f)).ok())
            .flatten()
            .collect()
    };
    let set = |input: &str| {
        let mut child = pika(&data).args(["password", "set"]).stdin(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        child.wait_with_output().unwrap()
    };
    let out = set("short\n");
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&out.stderr).contains("at least 12 characters"));
    assert_eq!(pika::auth::stored_password_hash(&open_meta()).unwrap(), None);

    assert!(set("first-password-1\n").status.success());
    let meta = open_meta();
    let hash = pika::auth::stored_password_hash(&meta).unwrap().unwrap();
    assert!(hash.starts_with("$argon2id$v=19$"), "{hash}");
    assert!(!contains(&user_db_bytes(), "first-password-1"));

    let mut c = ServerConfig::new(data.clone());
    c.password = None;
    let rt = pika::ServerRuntime::open(c.clone()).unwrap();
    let a = pika::http::router(rt.app_state());
    let cookie = logged_in_with(&a, "first-password-1").await;
    assert_eq!(Req::get("/api/v1/sessions").cookie(&cookie).send(&a).await.status, StatusCode::OK);

    let out = set("second-password-2\n");
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("signed out 1 browser sessions"));
    assert_eq!(Req::get("/api/v1/sessions").cookie(&cookie).send(&a).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(login(&a, "first-password-1").await.status, StatusCode::UNAUTHORIZED);
    let cookie = logged_in_with(&a, "second-password-2").await;

    // Restarting on the stored hash keeps the sessions made after `password set`.
    let rt = pika::ServerRuntime::open(c.clone()).unwrap();
    let a = pika::http::router(rt.app_state());
    assert_eq!(Req::get("/api/v1/sessions").cookie(&cookie).send(&a).await.status, StatusCode::OK);

    // Clearing the stored password signs everyone out at once, without a restart.
    let out = pika(&data).args(["password", "clear"]).output().unwrap();
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("signed out 1 browser sessions"), "{out:?}");
    assert_eq!(pika::auth::stored_password_hash(&meta).unwrap(), None);
    assert_eq!(Req::get("/api/v1/sessions").cookie(&cookie).send(&a).await.status, StatusCode::UNAUTHORIZED);
    let count: i64 = meta
        .with_reader(|conn| Ok(conn.query_row("SELECT COUNT(*) FROM auth_sessions", [], |r| r.get(0))?))
        .unwrap();
    assert_eq!(count, 0);
    let out = pika(&data).args(["password", "clear"]).output().unwrap();
    assert!(String::from_utf8_lossy(&out.stderr).contains("no stored password"), "{out:?}");
    let rt = pika::ServerRuntime::open(c).unwrap();
    let Err(e) = rt.app_state().users.get_or_open("default") else { panic!("started without a password") };
    assert!(e.downcast_ref::<pika::auth::NoPassword>().is_some());
}

async fn logged_in_with(app: &Router, password: &str) -> String {
    let r = login(app, password).await;
    assert_eq!(r.status, StatusCode::OK);
    r.cookie()
}

#[tokio::test]
async fn sessions_live_on_the_server() {
    let env = env();
    let mut c = config(&env);
    c.base_path = "/pika".into();
    let a = app(&env, c);
    let r = Req::post("/pika/api/v1/login", json!({ "password": PASSWORD })).send(&a).await;
    assert_eq!(r.status, StatusCode::OK);
    let set_cookie = r.set_cookie();
    for part in ["Path=/pika/", "Max-Age=2592000", "HttpOnly", "SameSite=Lax"] {
        assert!(set_cookie.split("; ").any(|p| p == part), "{part}: {set_cookie}");
    }
    assert!(!set_cookie.contains("Secure"), "{set_cookie}");
    let cookie = r.cookie();
    let value = cookie.strip_prefix("pika_session=").unwrap();
    assert_eq!(value.len(), 43);
    assert!(value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'), "{value}");
    // Only the id's SHA-256 is stored.
    let row = one(&env.store, "SELECT * FROM auth_sessions");
    assert_eq!(row["id_hash"], json!(pika::util::sha256_hex(value.as_bytes())));
    assert!(!contains(&db_bytes(&env), value));

    let me = Req::get("/pika/api/v1/me").cookie(&cookie).send(&a).await.json();
    assert_eq!(me, json!({ "authenticated": true, "passwordRequired": true, "authMode": "password" }));
    assert_eq!(Req::get("/pika/api/v1/facets").cookie(&cookie).send(&a).await.status, StatusCode::OK);

    // A cookie that 0.1 would have accepted with its database key is refused.
    let key = env.store.setting_or_init_sql("cookie_key", || pika::util::random_bytes::<32>().to_vec()).unwrap();
    let expires = pika::util::now_ms() + 3_600_000;
    let password = pika::util::sha256_hex(PASSWORD.as_bytes());
    let signature = pika::util::hmac_sha256(&key, format!("pika-session:{expires}:{password}").as_bytes());
    let old = format!("pika_auth={expires}.{}", hex::encode(signature));
    assert_eq!(Req::get("/pika/api/v1/facets").cookie(&old).send(&a).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(Req::get("/pika/api/v1/me").cookie(&old).send(&a).await.json()["authenticated"], false);

    // Form posts are refused: state changes need a JSON body.
    let form = Req::form("/pika/api/v1/logout", "").cookie(&cookie).send(&a).await;
    assert_eq!(form.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    let form = Req::form("/pika/api/v1/login", &format!("password={PASSWORD}")).send(&a).await;
    assert_eq!(form.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(Req::get("/pika/api/v1/facets").cookie(&cookie).send(&a).await.status, StatusCode::OK);

    let r = Req::post("/pika/api/v1/logout", json!({})).cookie(&cookie).send(&a).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.set_cookie(), "pika_session=; Path=/pika/; Max-Age=0; HttpOnly; SameSite=Lax");
    assert_eq!(Req::get("/pika/api/v1/facets").cookie(&cookie).send(&a).await.status, StatusCode::UNAUTHORIZED);
    assert!(query(&env.store, "SELECT * FROM auth_sessions").is_empty());
}

#[tokio::test]
async fn sessions_can_be_listed_and_revoked() {
    let env = env();
    let a = app(&env, config(&env));
    let login_from = |ip: &'static str, agent: &'static str| {
        let a = a.clone();
        async move {
            let r = Req::post("/api/v1/login", json!({ "password": PASSWORD })).peer(ip).header("user-agent", agent).send(&a).await;
            assert_eq!(r.status, StatusCode::OK);
            r.cookie()
        }
    };
    let first = login_from("10.0.0.1", "Firefox").await;
    set_sql(&env, "UPDATE auth_sessions SET created_at = created_at - 1000");
    let second = login_from("10.0.0.2", "Chrome").await;

    let r = Req::get("/api/v1/auth/sessions").cookie(&second).send(&a).await;
    assert_eq!(r.status, StatusCode::OK);
    let items = r.json()["items"].as_array().unwrap().clone();
    assert_eq!(items.len(), 2);
    assert_eq!((&items[0]["userAgent"], &items[0]["ip"], &items[0]["current"]), (&json!("Chrome"), &json!("10.0.0.2"), &json!(true)));
    assert_eq!((&items[1]["userAgent"], &items[1]["ip"], &items[1]["current"]), (&json!("Firefox"), &json!("10.0.0.1"), &json!(false)));
    for item in &items {
        let id = item["id"].as_str().unwrap();
        assert!(id.len() == 12 && id.bytes().all(|b| b.is_ascii_hexdigit()), "{id}");
        for key in ["createdAt", "lastSeenAt", "expiresAt"] {
            assert!(item[key].as_str().unwrap().ends_with('Z'), "{key}");
        }
    }

    // Deleting another session signs it out; deleting the current one clears the cookie too.
    let first_id = items[1]["id"].as_str().unwrap().to_owned();
    let r = Req::delete(&format!("/api/v1/auth/sessions/{first_id}")).cookie(&second).send(&a).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    assert!(r.headers.get(header::SET_COOKIE).is_none());
    assert_eq!(Req::get("/api/v1/facets").cookie(&first).send(&a).await.status, StatusCode::UNAUTHORIZED);
    let r = Req::delete(&format!("/api/v1/auth/sessions/{first_id}")).cookie(&second).send(&a).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    let second_id = items[0]["id"].as_str().unwrap().to_owned();
    let r = Req::delete(&format!("/api/v1/auth/sessions/{second_id}")).cookie(&second).send(&a).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    assert!(r.set_cookie().contains("Max-Age=0"));
    assert_eq!(Req::get("/api/v1/facets").cookie(&second).send(&a).await.status, StatusCode::UNAUTHORIZED);

    // Sign out everywhere, this browser included.
    let one_more = logged_in(&a).await;
    let another = logged_in(&a).await;
    let r = Req::post("/api/v1/auth/sessions/revoke-all", json!({})).cookie(&one_more).send(&a).await;
    assert_eq!((r.status, r.json()), (StatusCode::OK, json!({})));
    assert!(r.set_cookie().contains("Max-Age=0"));
    for cookie in [&one_more, &another] {
        assert_eq!(Req::get("/api/v1/facets").cookie(cookie).send(&a).await.status, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(Req::post("/api/v1/auth/sessions/revoke-all", json!({})).send(&a).await.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn sessions_expire_and_record_visits_once_a_minute() {
    let env = env();
    let a = app(&env, config(&env));
    let cookie = logged_in(&a).await;
    let last_seen = || one(&env.store, "SELECT last_seen_at FROM auth_sessions")["last_seen_at"].as_i64().unwrap();

    let recent = pika::util::now_ms() - 30_000;
    set_sql(&env, &format!("UPDATE auth_sessions SET last_seen_at = {recent}"));
    assert_eq!(Req::get("/api/v1/facets").cookie(&cookie).send(&a).await.status, StatusCode::OK);
    assert_eq!(last_seen(), recent);
    let stale = pika::util::now_ms() - 61_000;
    set_sql(&env, &format!("UPDATE auth_sessions SET last_seen_at = {stale}"));
    assert_eq!(Req::get("/api/v1/facets").cookie(&cookie).send(&a).await.status, StatusCode::OK);
    assert!(last_seen() > stale + 60_000);

    set_sql(&env, &format!("UPDATE auth_sessions SET expires_at = {}", pika::util::now_ms() - 1));
    assert_eq!(Req::get("/api/v1/facets").cookie(&cookie).send(&a).await.status, StatusCode::UNAUTHORIZED);
    assert!(query(&env.store, "SELECT * FROM auth_sessions").is_empty());
    assert_eq!(Req::get("/api/v1/me").cookie(&cookie).send(&a).await.json()["authenticated"], false);

    // Logging in deletes expired sessions.
    let cookie = logged_in(&a).await;
    set_sql(&env, "UPDATE auth_sessions SET expires_at = 1");
    logged_in(&a).await;
    assert_eq!(query(&env.store, "SELECT * FROM auth_sessions").len(), 1);
    assert_eq!(Req::get("/api/v1/facets").cookie(&cookie).send(&a).await.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_password_change_between_starts_signs_everyone_out() {
    let env = env();
    let a = app(&env, config(&env));
    let cookie = logged_in(&a).await;
    // Same password: the session survives a restart.
    let a = app(&env, config(&env));
    assert_eq!(Req::get("/api/v1/facets").cookie(&cookie).send(&a).await.status, StatusCode::OK);
    let mut c = config(&env);
    c.password = Some("a different password".into());
    let a = app(&env, c.clone());
    assert_eq!(Req::get("/api/v1/facets").cookie(&cookie).send(&a).await.status, StatusCode::UNAUTHORIZED);
    assert!(!contains(&db_bytes(&env), "a different password"));
    assert!(!contains(&db_bytes(&env), PASSWORD));
}

fn fingerprint(env: &Env) -> String {
    String::from_utf8_lossy(&env.store.setting_sql("password_fingerprint").unwrap().unwrap()).into_owned()
}

#[tokio::test]
async fn a_configured_password_is_fingerprinted_with_argon2id_only() {
    let env = env();
    let a = app(&env, config(&env));
    let cookie = logged_in(&a).await;
    let first = fingerprint(&env);
    assert!(first.starts_with("$argon2id$v=19$"), "{first}");
    assert!(pika::auth::verify_password(&first, PASSWORD));
    // No fast hash of the password reaches the database: neither its SHA-256 nor an HMAC with the database key.
    let bytes = db_bytes(&env);
    assert!(!contains(&bytes, &pika::util::sha256_hex(PASSWORD.as_bytes())));
    if let Some(key) = env.store.setting_sql("cookie_key").unwrap() {
        for source in ["configured", "PIKA_PASSWORD"] {
            let hmac = pika::util::hmac_sha256(&key, format!("pika-password:{source}:{PASSWORD}").as_bytes());
            assert!(!bytes.windows(32).any(|w| w == hmac), "{source}");
        }
    }

    // A restart with the same password keeps the fingerprint and the sessions.
    let a = app(&env, config(&env));
    assert_eq!(fingerprint(&env), first);
    assert_eq!(Req::get("/api/v1/facets").cookie(&cookie).send(&a).await.status, StatusCode::OK);
    // A new password replaces it and signs everyone out.
    let mut c = config(&env);
    c.password = Some("a different password".into());
    let a = app(&env, c);
    let second = fingerprint(&env);
    assert!(second.starts_with("$argon2id$") && second != first, "{second}");
    assert!(pika::auth::verify_password(&second, "a different password"));
    assert_eq!(Req::get("/api/v1/facets").cookie(&cookie).send(&a).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(login(&a, "a different password").await.status, StatusCode::OK);
}

#[tokio::test]
async fn the_secure_attribute_follows_cookie_secure() {
    let env = env();
    let cases = [
        (CookieSecure::Auto, false, Some("https"), false),
        (CookieSecure::Auto, true, Some("https"), true),
        (CookieSecure::Auto, true, Some("HTTPS"), true),
        (CookieSecure::Auto, true, Some("http"), false),
        (CookieSecure::Auto, true, None, false),
        (CookieSecure::Always, false, None, true),
        (CookieSecure::Never, true, Some("https"), false),
    ];
    for (secure, trust, proto, expected) in cases {
        let mut c = config(&env);
        c.cookie_secure = secure;
        c.trust_proxy = trust;
        let a = app(&env, c);
        let mut r = Req::post("/api/v1/login", json!({ "password": PASSWORD }));
        if let Some(proto) = proto {
            r = r.header("x-forwarded-proto", proto);
        }
        let set_cookie = r.send(&a).await.set_cookie();
        assert_eq!(set_cookie.ends_with("; Secure"), expected, "{secure:?} {trust} {proto:?}: {set_cookie}");
        let cookie = set_cookie.split(';').next().unwrap().to_owned();
        let mut r = Req::post("/api/v1/logout", json!({})).cookie(&cookie);
        if let Some(proto) = proto {
            r = r.header("x-forwarded-proto", proto);
        }
        assert_eq!(r.send(&a).await.set_cookie().ends_with("; Secure"), expected);
    }
}

#[tokio::test]
async fn the_client_ip_comes_from_the_proxy_only_when_trusted() {
    let env = env();
    let a = app(&env, config(&env));
    // Untrusted: a different X-Forwarded-For on every attempt still counts against the socket peer.
    for i in 0..5 {
        let r = Req::post("/api/v1/login", json!({ "password": "wrong" }))
            .peer("192.0.2.7")
            .header("x-forwarded-for", &format!("203.0.113.{i}"))
            .send(&a)
            .await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED, "{i}");
    }
    let r = Req::post("/api/v1/login", json!({ "password": PASSWORD }))
        .peer("192.0.2.7")
        .header("x-forwarded-for", "203.0.113.99")
        .send(&a)
        .await;
    assert_eq!(r.status, StatusCode::TOO_MANY_REQUESTS);
    let r = Req::post("/api/v1/login", json!({ "password": PASSWORD }))
        .peer("192.0.2.8")
        .header("x-forwarded-for", "203.0.113.99")
        .send(&a)
        .await;
    assert_eq!(r.status, StatusCode::OK);
    let sessions = query(&env.store, "SELECT ip FROM auth_sessions");
    assert_eq!(sessions[0]["ip"], json!("192.0.2.8"));

    // Trusted: the rightmost X-Forwarded-For address is the client.
    let trusted = common::env();
    let mut c = config(&trusted);
    c.trust_proxy = true;
    let a = app(&trusted, c);
    for _ in 0..5 {
        let r = Req::post("/api/v1/login", json!({ "password": "wrong" }))
            .peer("127.0.0.1")
            .header("x-forwarded-for", "198.51.100.1, 203.0.113.5")
            .send(&a)
            .await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    }
    let blocked = Req::post("/api/v1/login", json!({ "password": PASSWORD }))
        .peer("127.0.0.1")
        .header("x-forwarded-for", "203.0.113.5")
        .send(&a)
        .await;
    assert_eq!(blocked.status, StatusCode::TOO_MANY_REQUESTS);
    let r = Req::post("/api/v1/login", json!({ "password": PASSWORD }))
        .peer("127.0.0.1")
        .header("x-forwarded-for", "203.0.113.5, 203.0.113.6")
        .send(&a)
        .await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(one(&trusted.store, "SELECT ip FROM auth_sessions")["ip"], json!("203.0.113.6"));
}

#[tokio::test]
async fn failed_logins_are_rate_limited() {
    let env = env();
    let mut c = config(&env);
    c.trust_proxy = true;
    let a = app(&env, c);
    let attempt = |ip: String, password: &'static str| {
        let a = a.clone();
        async move { Req::post("/api/v1/login", json!({ "password": password })).header("x-forwarded-for", &ip).send(&a).await }
    };
    for _ in 0..5 {
        let r = attempt("10.1.0.1".into(), "wrong").await;
        assert_eq!((r.status, r.json()), (StatusCode::UNAUTHORIZED, json!({ "error": "invalid_password" })));
    }
    // Blocked without checking the password, even the right one.
    let r = attempt("10.1.0.1".into(), PASSWORD).await;
    assert_eq!(r.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(r.json()["error"], "too_many_attempts");
    let retry = r.json()["retryAfter"].as_u64().unwrap();
    assert!((899..=900).contains(&retry), "{retry}");
    assert_eq!(r.headers[header::RETRY_AFTER].to_str().unwrap(), retry.to_string());
    assert!(r.headers.get(header::SET_COOKIE).is_none());

    // A success clears that IP's failures.
    for _ in 0..4 {
        assert_eq!(attempt("10.1.0.2".into(), "wrong").await.status, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(attempt("10.1.0.2".into(), PASSWORD).await.status, StatusCode::OK);
    for _ in 0..5 {
        assert_eq!(attempt("10.1.0.2".into(), "wrong").await.status, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(attempt("10.1.0.2".into(), "wrong").await.status, StatusCode::TOO_MANY_REQUESTS);

    // 100 failures an hour across all clients block everyone; 14 so far.
    for i in 0..86 {
        assert_eq!(attempt(format!("10.2.{}.{}", i / 4, i % 4), "wrong").await.status, StatusCode::UNAUTHORIZED, "{i}");
    }
    let r = attempt("10.3.0.1".into(), PASSWORD).await;
    assert_eq!(r.status, StatusCode::TOO_MANY_REQUESTS);
    assert!(r.json()["retryAfter"].as_u64().unwrap() > 3500);
}

/// Sends a wrong password from `ip` and drops the request once its password check has started, as a client that
/// disconnects does.
async fn abandon_login(a: &Router, auth: &Arc<Auth>, ip: &str) {
    let started = auth.password_checks().started;
    let request = Req::post("/api/v1/login", json!({ "password": "wrong" })).header("x-forwarded-for", ip).send(a);
    tokio::pin!(request);
    while auth.password_checks().started == started {
        tokio::select! {
            biased;
            r = &mut request => panic!("the login finished with {}", r.status),
            _ = tokio::time::sleep(Duration::from_millis(1)) => {}
        }
    }
}

#[tokio::test]
async fn abandoned_logins_count_and_password_checks_stay_bounded() {
    let env = env();
    let mut c = config(&env);
    c.trust_proxy = true;
    let state = env.open_state(c).unwrap();
    let auth = state.users.get_or_open("default").unwrap().auth.clone();
    let a = router(state);
    // Clients that disconnect mid-check leave argon2 running; the next checks wait for those to finish.
    for i in 0..8 {
        abandon_login(&a, &auth, &format!("10.6.0.{i}")).await;
    }
    // Five abandoned attempts are that address's five failures.
    for _ in 0..5 {
        abandon_login(&a, &auth, "10.5.0.1").await;
    }
    let r = Req::post("/api/v1/login", json!({ "password": PASSWORD })).header("x-forwarded-for", "10.5.0.1").send(&a).await;
    assert_eq!(r.status, StatusCode::TOO_MANY_REQUESTS);
    while auth.password_checks().running > 0 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let checks = auth.password_checks();
    assert_eq!(checks.started, 13);
    assert!(checks.peak <= pika::ratelimit::MAX_PASSWORD_CHECKS, "{checks:?}");
    // Others still log in, and parallel logins share the checks.
    let logins: Vec<_> = (0..6)
        .map(|i| {
            let a = a.clone();
            tokio::spawn(async move {
                let r = Req::post("/api/v1/login", json!({ "password": PASSWORD }))
                    .header("x-forwarded-for", &format!("10.7.0.{i}"))
                    .send(&a)
                    .await;
                r.status
            })
        })
        .collect();
    for login in logins {
        assert_eq!(login.await.unwrap(), StatusCode::OK);
    }
    assert!(auth.password_checks().peak <= pika::ratelimit::MAX_PASSWORD_CHECKS);
}

#[tokio::test]
async fn ipv6_clients_share_the_limits_of_their_64() {
    let env = env();
    let a = app(&env, config(&env));
    for i in 1..=5 {
        let r = Req::post("/api/v1/login", json!({ "password": "wrong" })).peer(&format!("2001:db8:1:2::{i}")).send(&a).await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED, "{i}");
    }
    let r = Req::post("/api/v1/login", json!({ "password": PASSWORD })).peer("2001:db8:1:2:ffff:ffff:ffff:ffff").send(&a).await;
    assert_eq!(r.status, StatusCode::TOO_MANY_REQUESTS);
    let r = Req::post("/api/v1/login", json!({ "password": PASSWORD })).peer("2001:db8:1:3::1").send(&a).await;
    assert_eq!(r.status, StatusCode::OK);
    // The session list still shows the full address.
    assert_eq!(one(&env.store, "SELECT ip FROM auth_sessions")["ip"], json!("2001:db8:1:3::1"));

    // Pairing starts count the same way, and an IPv4-mapped address counts as the IPv4 address.
    for i in 1..=5 {
        assert_eq!(start(&a, &format!("2001:db8:9:9::{i}"), json!({ "device": "box" })).await.status, StatusCode::OK);
    }
    assert_eq!(start(&a, "2001:db8:9:9::99", json!({ "device": "box" })).await.status, StatusCode::TOO_MANY_REQUESTS);
    set_sql(&env, "DELETE FROM pairings");
    for _ in 0..5 {
        assert_eq!(start(&a, "::ffff:192.0.2.9", json!({ "device": "box" })).await.status, StatusCode::OK);
    }
    assert_eq!(start(&a, "192.0.2.9", json!({ "device": "box" })).await.status, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn me_reports_the_mode() {
    let env = env();
    let a = app(&env, config(&env));
    let me = Req::get("/api/v1/me").send(&a).await.json();
    assert_eq!(me, json!({ "authenticated": false, "passwordRequired": true, "authMode": "password" }));
    for (mode, name) in [(AuthMode::Proxy, "proxy"), (AuthMode::None, "none")] {
        let mut c = config(&env);
        c.auth = mode;
        let a = app(&env, c);
        let me = Req::get("/api/v1/me").send(&a).await.json();
        assert_eq!(me, json!({ "authenticated": true, "passwordRequired": false, "authMode": name }));
        // The read API and the management routes are open; the proxy guards them.
        for path in ["/api/v1/sessions", "/api/v1/facets", "/api/v1/devices", "/api/v1/pairings", "/api/v1/auth/sessions"] {
            assert_eq!(Req::get(path).send(&a).await.status, StatusCode::OK, "{name} {path}");
        }
        assert_eq!(login(&a, "anything").await.json(), json!({ "authenticated": true }));
    }
}

#[tokio::test]
async fn management_routes_need_a_login_in_password_mode() {
    let env = env();
    let a = app(&env, config(&env));
    let requests = [
        Req::get("/api/v1/sessions"),
        Req::get("/api/v1/auth/sessions"),
        Req::delete("/api/v1/auth/sessions/0123456789ab"),
        Req::post("/api/v1/auth/sessions/revoke-all", json!({})),
        Req::post("/api/v1/logout", json!({})),
        Req::get("/api/v1/devices"),
        Req::delete(&format!("/api/v1/devices/{DEVICE}")),
        Req::patch(&format!("/api/v1/devices/{DEVICE}"), json!({ "name": "x" })),
        Req::get("/api/v1/pairings"),
        Req::post("/api/v1/pairings/ABCD-EFGH/approve", json!({})),
        Req::post("/api/v1/pairings/ABCD-EFGH/deny", json!({})),
    ];
    for r in requests {
        let r = r.cookie("pika_session=forged").send(&a).await;
        assert_eq!((r.status, r.json()), (StatusCode::UNAUTHORIZED, json!({ "error": "unauthorized" })));
    }
    // Health, ingest, and pairing stay open.
    assert_eq!(Req::get("/api/health").send(&a).await.status, StatusCode::OK);
    assert_eq!(Req::post(INGEST, batch("x")).send(&a).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(Req::post("/api/pair/v1/start", json!({ "device": "box" })).send(&a).await.status, StatusCode::OK);
}

#[tokio::test]
async fn devices_can_be_listed_and_revoked() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let mut cfg = ServerConfig::new(data.clone());
    cfg.password = Some(PASSWORD.into());
    let rt = pika::ServerRuntime::open(cfg).unwrap();
    let handle = rt.app_state().users.get_or_open("default").unwrap();
    let meta = handle.meta.clone();
    let add_device = |id: &str, name: &str| -> String {
        let token = format!("pika_{}", hex::encode(pika::util::random_bytes::<32>()));
        let hash = pika::util::sha256_hex(token.as_bytes());
        meta.with_immediate_tx(|tx| {
            tx.execute("INSERT INTO devices (id, name, created_at) VALUES (?1, ?2, 1)", [id, name])?;
            tx.execute(
                "INSERT INTO tokens (name, hash, created_at) VALUES (?1, ?2, ?3)",
                rusqlite::params![id, hash, pika::util::now_ms()],
            )?;
            Ok(())
        })
        .unwrap();
        token
    };
    let token = add_device(DEVICE, DEVICE);
    add_device("desktop", "desktop");
    add_device("b-id", "Desktop");
    let a = pika::http::router(rt.app_state());
    let cookie = logged_in(&a).await;

    // By name case-insensitively, then by id.
    let r = Req::get("/api/v1/devices").cookie(&cookie).send(&a).await;
    let items = r.json()["items"].as_array().unwrap().clone();
    let listed: Vec<(&str, &str)> = items.iter().map(|d| (d["id"].as_str().unwrap(), d["name"].as_str().unwrap())).collect();
    assert_eq!(listed, [("b-id", "Desktop"), ("desktop", "desktop"), (DEVICE, DEVICE)]);
    let keys: Vec<&str> = items[2].as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, ["id", "name", "createdAt", "createdVia", "hasKey", "readAccess"]);
    assert_eq!((&items[2]["createdVia"], &items[2]["hasKey"]), (&json!("cli"), &json!(false)));

    // Ingest records the device's last upload at most once a minute.
    assert_eq!(ingest_with(&a, &token, "laptop.lan").await, StatusCode::OK);
    let r = Req::get("/api/v1/devices").cookie(&cookie).send(&a).await;
    let laptop = r.json()["items"][2].clone();
    assert_eq!(laptop["lastHost"], "laptop.lan");
    assert!(laptop["lastSeenAt"].as_str().unwrap().ends_with('Z'));
    let recent = pika::util::now_ms() - 30_000;
    meta.with_immediate_tx(|tx| {
        tx.execute_batch(&format!("UPDATE tokens SET last_seen_at = {recent} WHERE name = '{DEVICE}'"))?;
        Ok(())
    })
    .unwrap();
    assert_eq!(ingest_with(&a, &token, "elsewhere").await, StatusCode::OK);
    let (seen_at, host): (i64, Option<String>) = meta
        .with_reader(|conn| {
            Ok(conn.query_row(
                &format!("SELECT last_seen_at, last_host FROM tokens WHERE name = '{DEVICE}'"),
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?)
        })
        .unwrap();
    assert_eq!((seen_at, host.as_deref()), (recent, Some("laptop.lan")));
    let stale = pika::util::now_ms() - 61_000;
    meta.with_immediate_tx(|tx| {
        tx.execute_batch(&format!("UPDATE tokens SET last_seen_at = {stale} WHERE name = '{DEVICE}'"))?;
        Ok(())
    })
    .unwrap();
    assert_eq!(ingest_with(&a, &token, "elsewhere").await, StatusCode::OK);
    let (seen_at, host): (i64, Option<String>) = meta
        .with_reader(|conn| {
            Ok(conn.query_row(
                &format!("SELECT last_seen_at, last_host FROM tokens WHERE name = '{DEVICE}'"),
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?)
        })
        .unwrap();
    assert!(seen_at > stale + 60_000);
    assert_eq!(host.as_deref(), Some("elsewhere"));

    // `pika token list` shows it too: id, name, created, via, last upload, host, read access, sorted like the route.
    let out = pika(&data).args(["token", "list"]).output().unwrap();
    let listing = String::from_utf8(out.stdout).unwrap();
    let ids: Vec<&str> = listing.lines().map(|l| l.split('\t').next().unwrap()).collect();
    assert_eq!(ids, ["b-id", "desktop", DEVICE], "{listing}");
    let line = listing.lines().find(|l| l.starts_with("laptop\t")).unwrap();
    let fields: Vec<&str> = line.split('\t').collect();
    assert_eq!((fields.len(), fields[1], fields[3], fields[5], fields[6]), (7, DEVICE, "cli", "elsewhere", "read"), "{line}");
    assert!(fields[2].ends_with('Z') && fields[4].ends_with('Z'), "{line}");
    assert!(listing.lines().any(|l| l.starts_with("b-id\tDesktop\t") && l.ends_with("\tcli\tnever\t-\tread")), "{listing}");

    // Revoking refuses the token at once and keeps the device's row.
    let r = Req::delete(&format!("/api/v1/devices/{DEVICE}")).cookie(&cookie).send(&a).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    assert_eq!(ingest_with(&a, &token, "laptop.lan").await, StatusCode::UNAUTHORIZED);
    let r = Req::delete(&format!("/api/v1/devices/{DEVICE}")).cookie(&cookie).send(&a).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    let name: String = meta
        .with_reader(|conn| Ok(conn.query_row("SELECT name FROM devices WHERE id = ?1", [DEVICE], |r| r.get(0))?))
        .unwrap();
    assert_eq!(name, DEVICE);
    assert_eq!(Req::delete("/api/v1/devices/not%20an%20id").cookie(&cookie).send(&a).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn devices_can_be_renamed() {
    let env = env();
    common::device(&env.store, DEVICE);
    // A device without a token, such as one known only from its uploads.
    set_sql(&env, "INSERT INTO devices (id, name, created_at) VALUES ('old-desk', 'old-desk', 1)");
    let a = app(&env, config(&env));
    let cookie = logged_in(&a).await;
    let rename = |id: &str, body: Value| {
        let (a, cookie, path) = (a.clone(), cookie.clone(), format!("/api/v1/devices/{id}"));
        async move { Req::patch(&path, body).cookie(&cookie).send(&a).await }
    };

    let r = rename(DEVICE, json!({ "name": "  Ana's MacBook Pro  " })).await;
    assert_eq!((r.status, r.json()), (StatusCode::OK, json!({ "id": DEVICE, "name": "Ana's MacBook Pro", "readAccess": true })));
    let r = Req::get("/api/v1/devices").cookie(&cookie).send(&a).await;
    assert_eq!(r.json()["items"][0]["name"], "Ana's MacBook Pro");
    let r = rename("old-desk", json!({ "name": "Büro" })).await;
    assert_eq!((r.status, r.json()), (StatusCode::OK, json!({ "id": "old-desk", "name": "Büro", "readAccess": true })));
    assert_eq!(one(&env.store, "SELECT name FROM devices WHERE id = 'old-desk'")["name"], "Büro");

    for body in [json!({}), json!({ "name": "" }), json!({ "name": "   " }), json!({ "name": 7 }), json!({ "name": "a\nb" })] {
        let r = rename(DEVICE, body.clone()).await;
        assert_eq!((r.status, r.json()), (StatusCode::BAD_REQUEST, json!({ "error": "invalid_name" })), "{body}");
    }
    for id in ["nobody", "not%20an%20id"] {
        let r = rename(id, json!({ "name": "x" })).await;
        assert_eq!((r.status, r.json()), (StatusCode::NOT_FOUND, json!({ "error": "unknown_device" })), "{id}");
    }
    let r = Req::new(Method::PATCH, &format!("/api/v1/devices/{DEVICE}"))
        .header("content-type", "application/x-www-form-urlencoded")
        .cookie(&cookie)
        .send(&a)
        .await;
    assert_eq!(r.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
}

async fn start(a: &Router, ip: &str, body: Value) -> Reply {
    Req::post("/api/pair/v1/start", body).peer(ip).send(a).await
}

async fn poll(a: &Router, pairing_id: &str) -> Reply {
    Req::post("/api/pair/v1/poll", json!({ "pairingId": pairing_id })).send(a).await
}

fn is_uuid(id: &str) -> bool {
    let groups: Vec<&str> = id.split('-').collect();
    groups.iter().map(|g| g.len()).collect::<Vec<_>>() == [8, 4, 4, 4, 12]
        && id.chars().all(|c| c == '-' || c.is_ascii_digit() || ('a'..='f').contains(&c))
        && groups[2].starts_with('4')
        && "89ab".contains(&groups[3][..1])
}

fn is_code(code: &str) -> bool {
    let alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    code.len() == 9
        && code.char_indices().all(|(i, c)| if i == 4 { c == '-' } else { alphabet.contains(c) })
}

#[tokio::test]
async fn pairing_start_validates_and_limits() {
    let env = env();
    let a = app(&env, config(&env));
    let invalid = [
        json!({}),
        json!({ "device": "" }),
        json!({ "device": "   " }),
        json!({ "device": "a".repeat(65) }),
        json!({ "device": "é".repeat(65) }),
        json!({ "device": "tab\there" }),
        json!({ "device": "line\u{2028}break" }),
        json!({ "device": "next\u{85}line" }),
        json!({ "device": 7 }),
        json!({ "device": "box", "host": "h".repeat(256) }),
        // The name is checked before the key.
        json!({ "device": "", "key": "nope" }),
    ];
    for body in invalid {
        let r = start(&a, "10.0.0.1", body.clone()).await;
        assert_eq!((r.status, r.json()), (StatusCode::BAD_REQUEST, json!({ "error": "invalid_device" })), "{body}");
    }
    let r = Req::form("/api/pair/v1/start", "device=box").send(&a).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    for key in [json!("nope"), json!("A".repeat(64)), json!("a".repeat(63)), json!("a".repeat(65)), json!("g".repeat(64)), json!(7)] {
        let r = start(&a, "10.0.0.1", json!({ "device": "box", "key": key })).await;
        let expected = if key.is_string() { json!({ "error": "invalid_key" }) } else { json!({ "error": "invalid_device" }) };
        assert_eq!((r.status, r.json()), (StatusCode::BAD_REQUEST, expected), "{key}");
    }

    let r = start(&a, "10.0.0.1", json!({ "device": "é".repeat(64), "host": "h".repeat(255), "pikaVersion": "0.2.0" })).await;
    assert_eq!(r.status, StatusCode::OK);
    let body = r.json();
    let keys: Vec<&str> = body.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, ["pairingId", "code", "expiresAt", "expiresIn", "interval"]);
    assert_eq!(body["pairingId"].as_str().unwrap().len(), 43);
    assert!(is_code(body["code"].as_str().unwrap()), "{body}");
    assert_eq!((&body["expiresIn"], &body["interval"]), (&json!(600), &json!(2)));
    assert!(body["expiresAt"].as_str().unwrap().ends_with('Z'));

    // Five starts per client IP in ten minutes.
    for _ in 0..4 {
        assert_eq!(start(&a, "10.0.0.1", json!({ "device": "box" })).await.status, StatusCode::OK);
    }
    let r = start(&a, "10.0.0.1", json!({ "device": "box" })).await;
    assert_eq!(r.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(r.json()["error"], "too_many_attempts");
    let retry = r.json()["retryAfter"].as_u64().unwrap();
    assert!((599..=600).contains(&retry), "{retry}");
    assert_eq!(r.headers[header::RETRY_AFTER].to_str().unwrap(), retry.to_string());

    // Ten pending pairings at a time.
    for _ in 0..5 {
        assert_eq!(start(&a, "10.0.0.2", json!({ "device": "box" })).await.status, StatusCode::OK);
    }
    // Starts refused for too many pairings do not count against the client.
    for _ in 0..6 {
        let r = start(&a, "10.0.0.3", json!({ "device": "box" })).await;
        assert_eq!((r.status, r.json()), (StatusCode::TOO_MANY_REQUESTS, json!({ "error": "too_many_pairings" })));
    }
    let codes: Vec<String> = query(&env.store, "SELECT code FROM pairings").iter().map(|r| r["code"].to_string()).collect();
    assert_eq!(codes.len(), 10);
    assert_eq!(codes.iter().collect::<std::collections::BTreeSet<_>>().len(), 10);
    // Expired pairings no longer count.
    set_sql(&env, &format!("UPDATE pairings SET expires_at = {}", pika::util::now_ms() - 1));
    assert_eq!(start(&a, "10.0.0.3", json!({ "device": "box" })).await.status, StatusCode::OK);
    // Long-expired ones are deleted.
    set_sql(&env, "UPDATE pairings SET expires_at = 1");
    assert_eq!(start(&a, "10.0.0.4", json!({ "device": "box" })).await.status, StatusCode::OK);
    assert_eq!(query(&env.store, "SELECT * FROM pairings").len(), 1);
}

#[tokio::test]
async fn an_approved_pairing_hands_out_its_token_once() {
    let env = env();
    let mut c = config(&env);
    c.base_path = "/pika".into();
    let a = env.app_with(c).unwrap();
    let r = Req::post("/pika/api/pair/v1/start", json!({ "device": " Work laptop ", "host": "wl.lan", "pikaVersion": "0.2.0" }))
        .peer("10.9.0.1")
        .send(&a)
        .await;
    assert_eq!(r.status, StatusCode::OK);
    let pairing_id = r.json()["pairingId"].as_str().unwrap().to_owned();
    let code = r.json()["code"].as_str().unwrap().to_owned();
    assert!(!contains(&db_bytes(&env), &pairing_id));

    assert_eq!(Req::get("/pika/api/v1/pairings").send(&a).await.status, StatusCode::UNAUTHORIZED);
    let r = Req::post("/pika/api/v1/login", json!({ "password": PASSWORD })).send(&a).await;
    let cookie = r.cookie();
    let r = Req::get("/pika/api/v1/pairings").cookie(&cookie).send(&a).await;
    let items = r.json()["items"].as_array().unwrap().clone();
    assert_eq!(items.len(), 1);
    let item = &items[0];
    let keys: Vec<&str> = item.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, ["code", "name", "host", "ip", "pikaVersion", "requestedAt", "expiresAt"]);
    assert_eq!(
        (&item["code"], &item["name"], &item["host"], &item["ip"], &item["pikaVersion"]),
        (&json!(code), &json!("Work laptop"), &json!("wl.lan"), &json!("10.9.0.1"), &json!("0.2.0"))
    );
    assert!(item["requestedAt"].as_str().unwrap() < item["expiresAt"].as_str().unwrap());

    let pending = Req::post("/pika/api/pair/v1/poll", json!({ "pairingId": pairing_id })).send(&a).await;
    assert_eq!((pending.status, pending.json()), (StatusCode::OK, json!({ "status": "pending" })));

    // Codes match without the hyphen and in any case.
    let loose = code.replace('-', "").to_lowercase();
    let r = Req::post(&format!("/pika/api/v1/pairings/{loose}/approve"), json!({})).cookie(&cookie).send(&a).await;
    assert_eq!(r.status, StatusCode::OK);
    let device = r.json()["device"].as_str().unwrap().to_owned();
    assert!(is_uuid(&device), "{device}");
    assert_eq!(r.json(), json!({ "device": device, "name": "Work laptop", "continued": false }));
    let r = Req::get("/pika/api/v1/pairings").cookie(&cookie).send(&a).await;
    assert_eq!(r.json()["items"], json!([]));
    let r = Req::post(&format!("/pika/api/v1/pairings/{code}/approve"), json!({})).cookie(&cookie).send(&a).await;
    assert_eq!((r.status, r.json()), (StatusCode::NOT_FOUND, json!({ "error": "unknown_pairing" })));
    // No device or token exists until the device polls.
    assert!(query(&env.store, &format!("SELECT * FROM tokens WHERE name = '{device}'")).is_empty());
    assert!(query(&env.store, &format!("SELECT * FROM devices WHERE id = '{device}'")).is_empty());

    let r = Req::post("/pika/api/pair/v1/poll", json!({ "pairingId": pairing_id })).send(&a).await;
    assert_eq!(r.status, StatusCode::OK);
    let body = r.json();
    let token = body["token"].as_str().unwrap().to_owned();
    assert!(token.starts_with("pika_"));
    assert_eq!(
        body,
        json!({ "status": "approved", "device": device, "name": "Work laptop", "token": token, "continued": false })
    );
    let row = one(&env.store, &format!("SELECT name, key_hash, created_at FROM devices WHERE id = '{device}'"));
    assert_eq!((&row["name"], &row["key_hash"]), (&json!("Work laptop"), &Value::Null));
    assert!(row["created_at"].as_i64().unwrap() > pika::util::now_ms() - 60_000);
    let r = Req::post("/pika/api/pair/v1/poll", json!({ "pairingId": pairing_id })).send(&a).await;
    assert_eq!((r.status, r.json()), (StatusCode::NOT_FOUND, json!({ "error": "unknown_pairing" })));

    let r = Req::post("/pika/api/ingest/v1/batch", batch("wl.lan")).header("authorization", &format!("Bearer {token}")).send(&a).await;
    assert_eq!(r.status, StatusCode::OK);
    let row = one(&env.store, &format!("SELECT created_via, hash, last_host FROM tokens WHERE name = '{device}'"));
    assert_eq!((&row["created_via"], &row["last_host"]), (&json!("pairing"), &json!("wl.lan")));
    assert_eq!(row["hash"], json!(pika::util::sha256_hex(token.as_bytes())));
    // Neither secret was ever written to the database.
    let bytes = db_bytes(&env);
    assert!(!contains(&bytes, &token) && !contains(&bytes, &token["pika_".len()..]));
    assert!(!contains(&bytes, &pairing_id));
}

#[tokio::test]
async fn pairings_can_be_denied_or_expire() {
    let env = env();
    let a = app(&env, config(&env));
    let cookie = logged_in(&a).await;
    let r = start(&a, "10.0.0.1", json!({ "device": "box" })).await;
    let (id, code) = (r.json()["pairingId"].as_str().unwrap().to_owned(), r.json()["code"].as_str().unwrap().to_owned());
    let r = Req::post(&format!("/api/v1/pairings/{code}/deny"), json!({})).cookie(&cookie).send(&a).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    let r = Req::post(&format!("/api/v1/pairings/{code}/deny"), json!({})).cookie(&cookie).send(&a).await;
    assert_eq!((r.status, r.json()), (StatusCode::NOT_FOUND, json!({ "error": "unknown_pairing" })));
    assert_eq!(poll(&a, &id).await.json(), json!({ "status": "denied" }));
    assert_eq!(poll(&a, &id).await.status, StatusCode::NOT_FOUND);

    let r = start(&a, "10.0.0.1", json!({ "device": "box" })).await;
    let (id, code) = (r.json()["pairingId"].as_str().unwrap().to_owned(), r.json()["code"].as_str().unwrap().to_owned());
    set_sql(&env, &format!("UPDATE pairings SET expires_at = {}", pika::util::now_ms() - 1));
    assert_eq!(Req::get("/api/v1/pairings").cookie(&cookie).send(&a).await.json()["items"], json!([]));
    let r = Req::post(&format!("/api/v1/pairings/{code}/approve"), json!({})).cookie(&cookie).send(&a).await;
    assert_eq!((r.status, r.json()), (StatusCode::NOT_FOUND, json!({ "error": "unknown_pairing" })));
    let r = Req::post(&format!("/api/v1/pairings/{code}/deny"), json!({})).cookie(&cookie).send(&a).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    assert_eq!(poll(&a, &id).await.json(), json!({ "status": "expired" }));
    assert_eq!(poll(&a, &id).await.status, StatusCode::NOT_FOUND);

    // Unknown ids and codes.
    let r = poll(&a, "not-a-pairing").await;
    assert_eq!((r.status, r.json()), (StatusCode::NOT_FOUND, json!({ "error": "unknown_pairing" })));
    assert_eq!(Req::post("/api/pair/v1/poll", json!({})).send(&a).await.status, StatusCode::NOT_FOUND);
    for code in ["ZZZZ-ZZZZ", "nonsense"] {
        let r = Req::post(&format!("/api/v1/pairings/{code}/approve"), json!({})).cookie(&cookie).send(&a).await;
        assert_eq!(r.status, StatusCode::NOT_FOUND, "{code}");
    }
}

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OTHER_KEY: &str = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

/// Starts a pairing, with `token` as the bearer when given; returns its id and code.
async fn start_as(a: &Router, body: Value, token: Option<&str>) -> (String, String) {
    let mut request = Req::post("/api/pair/v1/start", body).peer("10.0.0.1");
    if let Some(token) = token {
        request = request.bearer(token);
    }
    let r = request.send(a).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.json());
    (r.json()["pairingId"].as_str().unwrap().to_owned(), r.json()["code"].as_str().unwrap().to_owned())
}

async fn pairing_items(a: &Router, cookie: &str) -> Vec<Value> {
    Req::get("/api/v1/pairings").cookie(cookie).send(a).await.json()["items"].as_array().unwrap().clone()
}

async fn approve(a: &Router, cookie: &str, code: &str, body: Value) -> Reply {
    Req::post(&format!("/api/v1/pairings/{code}/approve"), body).cookie(cookie).send(a).await
}

fn key_hash_of(env: &Env, id: &str) -> Value {
    one(&env.store, &format!("SELECT key_hash FROM devices WHERE id = '{id}'"))["key_hash"].clone()
}

#[tokio::test]
async fn a_pairing_from_a_known_install_continues_its_device() {
    let env = env();
    let old = common::device_named(&env.store, DEVICE, "Laptop");
    let a = app(&env, config(&env));
    let cookie = logged_in(&a).await;

    // Recognized by its current token. The start answer never tells.
    let r = Req::post("/api/pair/v1/start", json!({ "device": "new name", "key": KEY })).peer("10.0.0.1").bearer(&old).send(&a).await;
    let body = r.json();
    let keys: Vec<&str> = body.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, ["pairingId", "code", "expiresAt", "expiresIn", "interval"]);
    let (id, code) = (r.json()["pairingId"].as_str().unwrap().to_owned(), r.json()["code"].as_str().unwrap().to_owned());
    let items = pairing_items(&a, &cookie).await;
    assert_eq!(items[0]["name"], "new name");
    assert_eq!(items[0]["match"], json!({ "id": DEVICE, "name": "Laptop", "by": "token", "active": true }));
    assert!(!contains(&db_bytes(&env), KEY));

    // `continues` omitted continues the match, under its current name.
    let r = approve(&a, &cookie, &code, json!({})).await;
    assert_eq!((r.status, r.json()), (StatusCode::OK, json!({ "device": DEVICE, "name": "Laptop", "continued": true })));
    // The old token works until the device collects the new one.
    assert_eq!(ingest_with(&a, &old, "x").await, StatusCode::OK);
    let r = poll(&a, &id).await;
    let token = r.json()["token"].as_str().unwrap().to_owned();
    assert_eq!(
        r.json(),
        json!({ "status": "approved", "device": DEVICE, "name": "Laptop", "token": token, "continued": true })
    );
    assert_eq!(ingest_with(&a, &old, "x").await, StatusCode::UNAUTHORIZED);
    assert_eq!(ingest_with(&a, &token, "x").await, StatusCode::OK);
    assert_eq!(one(&env.store, &format!("SELECT created_via FROM tokens WHERE name = '{DEVICE}'"))["created_via"], "pairing");
    // The key now points at the device.
    assert_eq!(key_hash_of(&env, DEVICE), json!(pika::util::sha256_hex(KEY.as_bytes())));
    assert_eq!(Req::get("/api/v1/devices").cookie(&cookie).send(&a).await.json()["items"][0]["hasKey"], true);

    // Recognized by its key after the token is gone; a bearer that resolves to nothing is ignored.
    assert_eq!(Req::delete(&format!("/api/v1/devices/{DEVICE}")).cookie(&cookie).send(&a).await.status, StatusCode::NO_CONTENT);
    let (id, code) = start_as(&a, json!({ "device": "laptop", "key": KEY }), Some("pika_unknown")).await;
    let items = pairing_items(&a, &cookie).await;
    assert_eq!(items[0]["match"], json!({ "id": DEVICE, "name": "Laptop", "by": "key", "active": false }));
    let r = approve(&a, &cookie, &code, json!({ "name": "  Laptop 2 " })).await;
    assert_eq!(r.json(), json!({ "device": DEVICE, "name": "Laptop 2", "continued": true }));
    let r = poll(&a, &id).await;
    assert_eq!((&r.json()["device"], &r.json()["name"], &r.json()["continued"]), (&json!(DEVICE), &json!("Laptop 2"), &json!(true)));
    assert_eq!(one(&env.store, &format!("SELECT name FROM devices WHERE id = '{DEVICE}'"))["name"], "Laptop 2");

    // An unknown bearer and no key: no match.
    start_as(&a, json!({ "device": "box" }), Some("pika_unknown")).await;
    assert!(pairing_items(&a, &cookie).await[0].get("match").is_none());
}

#[tokio::test]
async fn approval_chooses_the_device_to_continue() {
    let env = env();
    let laptop = common::device_named(&env.store, DEVICE, "Laptop");
    // A device known only from its uploads, without a token.
    set_sql(&env, "INSERT INTO devices (id, name, created_at) VALUES ('old-desk', 'Old desk', 1)");
    let a = app(&env, config(&env));
    let cookie = logged_in(&a).await;

    // `null` makes a new device even when the request was recognized, named as requested.
    let (id, code) = start_as(&a, json!({ "device": "Second laptop" }), Some(&laptop)).await;
    let r = approve(&a, &cookie, &code, json!({ "continues": null })).await;
    let device = r.json()["device"].as_str().unwrap().to_owned();
    assert!(is_uuid(&device) && device != DEVICE, "{device}");
    assert_eq!(r.json(), json!({ "device": device, "name": "Second laptop", "continued": false }));
    let r = poll(&a, &id).await;
    assert_eq!((&r.json()["device"], &r.json()["continued"]), (&json!(device), &json!(false)));
    // The recognized device keeps its token.
    assert_eq!(ingest_with(&a, &laptop, "x").await, StatusCode::OK);

    // Without a match, omitted `continues` makes a new device too.
    let (_, code) = start_as(&a, json!({ "device": "box" }), None).await;
    let r = approve(&a, &cookie, &code, json!({ "name": "Box" })).await;
    assert_eq!((&r.json()["name"], &r.json()["continued"]), (&json!("Box"), &json!(false)));
    assert!(is_uuid(r.json()["device"].as_str().unwrap()));

    // An id continues that device, with or without a token, named as it is unless `name` says otherwise.
    let (id, code) = start_as(&a, json!({ "device": "desk" }), None).await;
    for (body, error) in [
        (json!({ "continues": "nobody" }), (StatusCode::NOT_FOUND, json!({ "error": "unknown_device" }))),
        (json!({ "continues": "old-desk", "name": "" }), (StatusCode::BAD_REQUEST, json!({ "error": "invalid_name" }))),
        (json!({ "name": "a\u{2029}b" }), (StatusCode::BAD_REQUEST, json!({ "error": "invalid_name" }))),
        (json!({ "name": "x".repeat(65) }), (StatusCode::BAD_REQUEST, json!({ "error": "invalid_name" }))),
    ] {
        let r = approve(&a, &cookie, &code, body.clone()).await;
        assert_eq!((r.status, r.json()), error, "{body}");
    }
    let r = approve(&a, &cookie, &code, json!({ "continues": "old-desk" })).await;
    assert_eq!(r.json(), json!({ "device": "old-desk", "name": "Old desk", "continued": true }));
    let r = poll(&a, &id).await;
    assert_eq!((&r.json()["device"], &r.json()["name"], &r.json()["continued"]), (&json!("old-desk"), &json!("Old desk"), &json!(true)));
    assert_eq!(query(&env.store, "SELECT * FROM tokens WHERE name = 'old-desk'").len(), 1);

    // A continued device's current token stops working.
    let (id, code) = start_as(&a, json!({ "device": "anything" }), None).await;
    let r = approve(&a, &cookie, &code, json!({ "continues": DEVICE, "name": "Laptop again" })).await;
    assert_eq!(r.json(), json!({ "device": DEVICE, "name": "Laptop again", "continued": true }));
    let token = poll(&a, &id).await.json()["token"].as_str().unwrap().to_owned();
    assert_eq!(ingest_with(&a, &laptop, "x").await, StatusCode::UNAUTHORIZED);
    assert_eq!(ingest_with(&a, &token, "x").await, StatusCode::OK);
}

#[tokio::test]
async fn a_key_moves_to_the_device_it_was_last_paired_as() {
    let env = env();
    let a = app(&env, config(&env));
    let cookie = logged_in(&a).await;
    let (id, code) = start_as(&a, json!({ "device": "first", "key": KEY }), None).await;
    let first = approve(&a, &cookie, &code, json!({})).await.json()["device"].as_str().unwrap().to_owned();
    poll(&a, &id).await;
    assert_eq!(key_hash_of(&env, &first), json!(pika::util::sha256_hex(KEY.as_bytes())));

    // Paired again from the same install as a new device: the key moves.
    let (id, code) = start_as(&a, json!({ "device": "second", "key": KEY }), None).await;
    assert_eq!(pairing_items(&a, &cookie).await[0]["match"]["id"], json!(first));
    let second = approve(&a, &cookie, &code, json!({ "continues": null })).await.json()["device"].as_str().unwrap().to_owned();
    // Approval alone moves nothing.
    assert_eq!(key_hash_of(&env, &first), json!(pika::util::sha256_hex(KEY.as_bytes())));
    poll(&a, &id).await;
    assert_eq!(key_hash_of(&env, &first), Value::Null);
    assert_eq!(key_hash_of(&env, &second), json!(pika::util::sha256_hex(KEY.as_bytes())));

    // A pairing without a key leaves the device's key alone.
    let (id, code) = start_as(&a, json!({ "device": "x" }), None).await;
    approve(&a, &cookie, &code, json!({ "continues": second })).await;
    poll(&a, &id).await;
    assert_eq!(key_hash_of(&env, &second), json!(pika::util::sha256_hex(KEY.as_bytes())));
}

#[tokio::test]
async fn bind_gives_a_device_its_key_once() {
    let env = env();
    let laptop = common::device(&env.store, DEVICE);
    let desktop = common::device(&env.store, "desktop");
    let a = app(&env, config(&env));
    let bind = |token: Option<&str>, body: Value| {
        let (a, token) = (a.clone(), token.map(str::to_owned));
        async move {
            let mut request = Req::post("/api/pair/v1/bind", body);
            if let Some(token) = token {
                request = request.bearer(&token);
            }
            request.send(&a).await
        }
    };

    for token in [None, Some("pika_unknown")] {
        let r = bind(token, json!({ "key": KEY })).await;
        assert_eq!((r.status, r.json()), (StatusCode::UNAUTHORIZED, json!({ "error": "unauthorized" })));
    }
    for body in [json!({}), json!({ "key": "short" }), json!({ "key": KEY.to_uppercase() }), json!({ "key": 1 })] {
        let r = bind(Some(&laptop), body.clone()).await;
        assert_eq!((r.status, r.json()), (StatusCode::BAD_REQUEST, json!({ "error": "invalid_key" })), "{body}");
    }
    assert_eq!(bind(Some(&laptop), json!({ "key": KEY })).await.status, StatusCode::NO_CONTENT);
    assert_eq!(key_hash_of(&env, DEVICE), json!(pika::util::sha256_hex(KEY.as_bytes())));
    // The same key again is fine; another key, or this key for another device, is a conflict.
    assert_eq!(bind(Some(&laptop), json!({ "key": KEY })).await.status, StatusCode::NO_CONTENT);
    let r = bind(Some(&laptop), json!({ "key": OTHER_KEY })).await;
    assert_eq!((r.status, r.json()), (StatusCode::CONFLICT, json!({ "error": "key_conflict" })));
    let r = bind(Some(&desktop), json!({ "key": KEY })).await;
    assert_eq!((r.status, r.json()), (StatusCode::CONFLICT, json!({ "error": "key_conflict" })));
    assert_eq!(key_hash_of(&env, DEVICE), json!(pika::util::sha256_hex(KEY.as_bytes())));
    assert_eq!(key_hash_of(&env, "desktop"), Value::Null);
    assert_eq!(bind(Some(&desktop), json!({ "key": OTHER_KEY })).await.status, StatusCode::NO_CONTENT);
    assert!(!contains(&db_bytes(&env), KEY));
}


#[tokio::test]
async fn polls_for_unknown_or_pending_pairings_do_not_wait_for_the_writer() {
    let env = env();
    let now = pika::util::now_ms();
    let request =
        pika::pairing::Request { device: "box", host: None, ip: None, pika_version: None, token_hash: None, key_hash: None };
    let pairing_id = pika::pairing::start(&env.store, &request, now).unwrap().unwrap().pairing_id;
    let (held, wait_held) = mpsc::channel();
    let (release, wait_release) = mpsc::channel::<()>();
    let store = env.store.clone();
    let holder = std::thread::spawn(move || {
        store
            .write_sql(|_| {
                held.send(()).unwrap();
                wait_release.recv().unwrap();
                Ok::<_, rusqlite::Error>(())
            })
            .unwrap()
    });
    wait_held.recv().unwrap();
    let (done, answers) = mpsc::channel();
    let store = env.store.clone();
    std::thread::spawn(move || {
        let unknown = pika::pairing::poll(&store, "not-a-pairing", now).unwrap().is_none();
        let pending = matches!(pika::pairing::poll(&store, &pairing_id, now).unwrap(), Some(pika::pairing::Poll::Pending));
        done.send((unknown, pending)).unwrap();
    });
    let answered = answers.recv_timeout(Duration::from_secs(2));
    release.send(()).unwrap();
    holder.join().unwrap();
    assert_eq!(answered, Ok((true, true)));
}

/// Starts `pika serve` with `PIKA_AUTH=none` and `env`; returns its listening line, or its exit status and error output
/// when it does not start.
fn serve_with(data: &std::path::Path, env: &[(&str, &str)]) -> Result<String, String> {
    let (mut child, _, line) = spawn_serve(data, env)?;
    child.kill().unwrap();
    child.wait().unwrap();
    Ok(line)
}

#[tokio::test]
async fn trust_proxy_accepts_only_switch_values() {
    let env = env();
    let data = env.dir.path().join("cli");
    for value in ["1", "true", "YES", "on"] {
        let line = serve_with(&data, &[("PIKA_TRUST_PROXY", value)]).unwrap();
        assert!(line.contains("trusting X-Forwarded-For"), "{value}: {line}");
    }
    for value in ["", "0", "false", "No", "off"] {
        let line = serve_with(&data, &[("PIKA_TRUST_PROXY", value)]).unwrap();
        assert!(!line.contains("trusting"), "{value:?}: {line}");
    }
    for value in ["maybe", "2", "enabled"] {
        let e = serve_with(&data, &[("PIKA_TRUST_PROXY", value)]).unwrap_err();
        assert!(e.starts_with("Some(2): ") && e.contains(&format!("invalid value '{value}' for '--trust-proxy'")), "{e}");
    }
}

/// Runs `pika token ...`; returns its exit success, stdout, and stderr.
fn token_cli(data: &std::path::Path, args: &[&str]) -> (bool, String, String) {
    let mut full = Vec::with_capacity(args.len() + 1);
    full.push("token");
    full.extend_from_slice(args);
    pika_cli(data, &full)
}

#[test]
fn the_token_cli_names_devices_by_id_or_unique_name() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let (ok, token, created) = token_cli(&data, &["create", "  Ana's laptop  "]);
    assert!(ok, "{created}");
    let token = token.strip_suffix('\n').unwrap();
    assert!(token.starts_with("pika_") && !token.contains('\n'), "{token}");
    let id = created.strip_prefix("created device ").unwrap().strip_suffix(" (Ana's laptop)\n").unwrap().to_owned();
    assert!(is_uuid(&id), "{created}");
    let (ok, _, error) = token_cli(&data, &["create", "bad\u{7}name"]);
    assert!(!ok && error.starts_with("pika: device names use 1-64 characters"), "{error}");

    let (_, _, created) = token_cli(&data, &["create", "twin"]);
    let twin1 = created.split(' ').nth(2).unwrap().to_owned();
    let (_, _, created) = token_cli(&data, &["create", "twin"]);
    let twin2 = created.split(' ').nth(2).unwrap().to_owned();
    let (_, listing, _) = token_cli(&data, &["list"]);
    let names: Vec<&str> = listing.lines().map(|l| l.split('\t').nth(1).unwrap()).collect();
    assert_eq!(names, ["Ana's laptop", "twin", "twin"], "{listing}");
    assert!(listing.lines().all(|l| l.split('\t').count() == 7 && l.ends_with("\tread")), "{listing}");

    // Ambiguous names name the ids; unknown ones fail.
    let (ok, _, error) = token_cli(&data, &["revoke", "twin"]);
    let mut twins = [twin1.clone(), twin2.clone()];
    twins.sort();
    assert!(!ok, "{error}");
    assert_eq!(error, format!("pika: several devices are named \"twin\": {}, {}; revoke by id\n", twins[0], twins[1]));
    let (ok, _, error) = token_cli(&data, &["rename", "twin", "x"]);
    assert!(!ok && error.ends_with("; rename by id\n"), "{error}");
    let (ok, _, error) = token_cli(&data, &["revoke", "nobody"]);
    assert_eq!((ok, error.as_str()), (false, "pika: no device \"nobody\"\n"));

    // By id, then by a name only one device has.
    let (ok, _, renamed) = token_cli(&data, &["rename", &twin1, "  Twin one "]);
    assert!(ok, "{renamed}");
    let (ok, _, revoked) = token_cli(&data, &["revoke", "twin"]);
    assert_eq!((ok, revoked), (true, format!("revoked twin ({twin2})\n")));
    let (ok, _, revoked) = token_cli(&data, &["revoke", &id]);
    assert_eq!((ok, revoked), (true, format!("revoked Ana's laptop ({id})\n")));
    // A revoked device keeps its row: it can be renamed, but not revoked again.
    let (ok, _, error) = token_cli(&data, &["revoke", &id]);
    assert_eq!((ok, error), (false, format!("pika: no device \"{id}\"\n")));
    let (ok, _, _) = token_cli(&data, &["rename", "Ana's laptop", "Ana's old laptop"]);
    assert!(ok);
    let (ok, _, error) = token_cli(&data, &["rename", &id, ""]);
    assert!(!ok && error.starts_with("pika: device names use"), "{error}");
    let (_, listing, _) = token_cli(&data, &["list"]);
    assert_eq!(listing.lines().map(|l| l.split('\t').take(2).collect::<Vec<_>>().join(" ")).collect::<Vec<_>>(), [format!("{twin1} Twin one")]);
    let meta = pika::meta::RusqliteMeta::open(&data.join("users").join("default.sqlite")).unwrap();
    let name: String = meta
        .with_reader(|conn| Ok(conn.query_row("SELECT name FROM devices WHERE id = ?1", [&id], |r| r.get(0))?))
        .unwrap();
    assert_eq!(name, "Ana's old laptop");
}
