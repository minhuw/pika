#![allow(dead_code)]

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use pika::ServerRuntime;
use pika::config::{AuthMode, ServerConfig};
use pika::http::{AppState, router};
use pika::meta::{RusqliteMeta, SqliteDb};
use pika::runtime::{RealZstd, SystemClock, UlidIdGen};
use pika_core::DEFAULT_UID;
use pika_core::ingest::{
    Batch, BatchResponse, CommitOutcome, PrepareOutcome, commit_batch_tx, prepare_batch,
};
use pika_core::pricing::PriceTable;
use pika_core::traits::Meta;
use rusqlite::types::ValueRef;
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

pub const DEVICE: &str = "laptop";
pub const SESSION_ID: &str = "7f3c2a10-5b1e-4c3d-9a8e-1f2e3d4c5b6a";
pub const RUN_ID: &str = "20261021-100000-abcd";
pub const WAIT: Duration = Duration::from_secs(5);

pub struct TestEnv {
    pub dir: TempDir,
    pub data_dir: PathBuf,
    pub runtime: ServerRuntime,
    pub store: Arc<RusqliteMeta>,
}

pub type Env = TestEnv;

impl TestEnv {
    /// Opens a fresh `AppState` backed by this environment's `data_dir` and eagerly initializes
    /// the default user (so `--auth password` without a password fails immediately).
    pub fn open_state(&self, mut config: ServerConfig) -> anyhow::Result<AppState> {
        config.data_dir = self.data_dir.clone();
        config.prices = None;
        let rt = ServerRuntime::open(config)?;
        let handle = rt.users.get_or_open(DEFAULT_UID)?;
        pika::http::visitor::cleanup(handle.meta.as_ref())?;
        Ok(rt.app_state())
    }

    /// Builds a `Router` backed by this environment's `data_dir`.
    pub fn app_with(&self, config: ServerConfig) -> anyhow::Result<Router> {
        Ok(router(self.open_state(config)?))
    }

    /// Builds a `Router` using this environment's existing `ServerRuntime` (sharing in-memory Relay/Nodes hubs).
    pub fn router(&self) -> Router {
        router(self.runtime.app_state())
    }
}

pub fn env_on(dir: TempDir) -> TestEnv {
    let data_dir = dir.path().join("data");
    let mut cfg = ServerConfig::new(data_dir.clone());
    cfg.auth = AuthMode::None;
    cfg.prices = None;
    let runtime = ServerRuntime::open(cfg).unwrap();
    let store = runtime.users.get_or_open(DEFAULT_UID).unwrap().meta.clone();
    TestEnv {
        dir,
        data_dir,
        runtime,
        store,
    }
}

pub fn env() -> TestEnv {
    env_on(tempfile::tempdir().unwrap())
}

pub fn env_with(mut config: ServerConfig) -> anyhow::Result<TestEnv> {
    let dir = tempfile::tempdir()?;
    let data_dir = dir.path().join("data");
    config.data_dir = data_dir.clone();
    config.prices = None;
    let runtime = ServerRuntime::open(config)?;
    let store = runtime.users.get_or_open(DEFAULT_UID)?.meta.clone();
    Ok(TestEnv {
        dir,
        data_dir,
        runtime,
        store,
    })
}

/// Creates device `id`, named `name`, with a token, and returns the token.
pub fn device_named(store: &RusqliteMeta, id: &str, name: &str) -> String {
    let token = format!("pika_{}", hex::encode(pika::util::random_bytes::<32>()));
    let hash = pika::util::sha256_hex(token.as_bytes());
    store
        .write_sql(|tx| {
            tx.execute("INSERT INTO devices (id, name, created_at) VALUES (?1, ?2, 1)", [id, name])?;
            tx.execute(
                "INSERT INTO tokens (name, hash, created_at) VALUES (?1, ?2, ?3)",
                rusqlite::params![id, hash, pika::util::now_ms()],
            )
        })
        .unwrap();
    token
}

/// `device_named` with the id as the name.
pub fn device(store: &RusqliteMeta, id: &str) -> String {
    device_named(store, id, id)
}

pub fn fixture(name: &str) -> Vec<String> {
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| env!("CARGO_MANIFEST_DIR").to_owned());
    let path = format!("{manifest_dir}/tests/fixtures/{name}");
    std::fs::read_to_string(path).unwrap().lines().map(str::to_owned).collect()
}

pub fn byte_len(lines: &[String]) -> u64 {
    lines.iter().map(|l| l.len() as u64 + 1).sum()
}

pub fn joined(lines: &[String]) -> Vec<u8> {
    lines.iter().flat_map(|l| l.bytes().chain(std::iter::once(b'\n'))).collect()
}

pub fn stream(key: &str, kind: &str, offset: u64, lines: &[String]) -> Value {
    json!({ "key": key, "kind": kind, "offset": offset, "lines": lines })
}

/// Ingests a batch directly into `env` as `device_id` via `pika_core::ingest` (safe from both sync and async tests).
pub fn ingest_as(env: &TestEnv, device_id: &str, batch: Value) -> Result<BatchResponse, pika_core::CoreError> {
    let batch: Batch = serde_json::from_value(batch).unwrap();
    let cfg = env.runtime.engine_config.clone();
    let meta = Arc::clone(&env.store);
    let objs = env.runtime.objects.clone();
    let device_owned = device_id.to_owned();
    let prices = env.runtime.prices.snapshot().table;

    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let local = tokio::task::LocalSet::new();
        local.block_on(&rt, async move {
            let mut attempt = 0u32;
            loop {
                attempt += 1;
                let prep = prepare_batch(
                    &cfg,
                    DEFAULT_UID,
                    meta.as_ref(),
                    &objs,
                    &RealZstd,
                    &SystemClock,
                    &UlidIdGen,
                    &batch,
                )
                .await?;
                let prepared = match prep {
                    PrepareOutcome::Prepared(p) => p,
                    PrepareOutcome::Conflict { key, length } => {
                        return Err(pika_core::CoreError::Conflict(format!("conflict on {key} at {length}")));
                    }
                    PrepareOutcome::Gap { key, length } => {
                        return Err(pika_core::CoreError::Conflict(format!("gap on {key} at {length}")));
                    }
                };
                match commit_batch_tx(
                    meta.as_ref(),
                    &cfg,
                    DEFAULT_UID,
                    &device_owned,
                    pika::util::now_ms(),
                    &prices,
                    &RealZstd,
                    &prepared,
                )? {
                    CommitOutcome::Committed(out) => return Ok(out),
                    CommitOutcome::Reprepare if attempt < 4 => continue,
                    CommitOutcome::Reprepare => {
                        return Err(pika_core::CoreError::Conflict("reprepare limit".into()));
                    }
                    CommitOutcome::Conflict { key, length } => {
                        return Err(pika_core::CoreError::Conflict(format!("conflict on {key} at {length}")));
                    }
                    CommitOutcome::Gap { key, length } => {
                        return Err(pika_core::CoreError::Conflict(format!("gap on {key} at {length}")));
                    }
                }
            }
        })
    })
    .join()
    .expect("ingest thread panicked")
}

/// Ingests a batch directly into `env` as `DEVICE`.
pub fn ingest(env: &TestEnv, batch: Value) -> Result<BatchResponse, pika_core::CoreError> {
    ingest_as(env, DEVICE, batch)
}

/// Uploads `lines` of a stream in batches of `chunk` lines as `DEVICE`.
pub fn upload(env: &TestEnv, key: &str, kind: &str, lines: &[String], chunk: usize) {
    upload_as(env, DEVICE, key, kind, lines, chunk);
}

/// Uploads `lines` of a stream in batches of `chunk` lines as `device_id`.
pub fn upload_as(env: &TestEnv, device_id: &str, key: &str, kind: &str, lines: &[String], chunk: usize) {
    let mut offset = 0;
    for part in lines.chunks(chunk) {
        let response = ingest_as(env, device_id, json!({ "streams": [stream(key, kind, offset, part)] })).unwrap();
        offset += byte_len(part);
        assert_eq!(response.streams[key].length, offset);
    }
}

/// Sets a `PriceTable` on `env` and reprices all sessions synchronously.
pub fn set_prices(env: &TestEnv, table: PriceTable) {
    env.runtime.prices.set(table.clone());
    env.store
        .tx(|tx| {
            let sids: Vec<i64> = tx
                .query("SELECT sid FROM sessions", &[])?
                .into_iter()
                .map(|r| r.get_i64(0))
                .collect::<anyhow::Result<_>>()?;
            for sid in sids {
                let sid_u32 = u32::try_from(sid)?;
                let _ = pika_core::reprice::reprice_session(tx, &RealZstd, &table, sid_u32)?;
            }
            Ok(())
        })
        .unwrap();
}

fn to_json(v: ValueRef) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => json!(i),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
        ValueRef::Blob(b) => json!(hex::encode(b)),
    }
}

pub fn query(store: &RusqliteMeta, sql: &str) -> Vec<BTreeMap<String, Value>> {
    store
        .read_sql(|conn| {
            let mut stmt = conn.prepare(sql)?;
            let names: Vec<String> = stmt.column_names().map(str::to_owned).collect();
            let rows = stmt.query_map([], |row| {
                Ok(names.iter().enumerate().map(|(i, n)| (n.clone(), to_json(row.get_ref(i).unwrap()))).collect())
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap()
}

pub fn one(store: &RusqliteMeta, sql: &str) -> BTreeMap<String, Value> {
    let mut rows = query(store, sql);
    assert_eq!(rows.len(), 1, "{sql}");
    rows.remove(0)
}

pub struct Reply {
    pub status: StatusCode,
    pub headers: header::HeaderMap,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or_else(|_| panic!("not JSON: {}", self.text()))
    }

    pub fn set_cookie(&self) -> String {
        self.headers.get(header::SET_COOKIE).expect("Set-Cookie").to_str().unwrap().to_owned()
    }

    /// The `name=value` pair of the Set-Cookie header.
    pub fn cookie(&self) -> String {
        self.set_cookie().split(';').next().unwrap().to_owned()
    }
}

pub async fn send(app: &Router, request: Request<Body>) -> Reply {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap().to_vec();
    Reply { status, headers, body }
}

pub async fn login_reply(app: &Router, base: &str, password: &str) -> Reply {
    let request = Request::post(format!("{base}/api/v1/login"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "password": password }).to_string()))
        .unwrap();
    send(app, request).await
}

/// Logs in at `{base}/api/v1/login` (pass `""` for the root base path) and returns the session cookie `name=value`.
pub async fn login_at(app: &Router, base: &str, password: &str) -> String {
    let reply = login_reply(app, base, password).await;
    assert_eq!(reply.status, StatusCode::OK, "login failed: {}", reply.text());
    reply.cookie()
}

/// Logs in at `/api/v1/login` and returns the session cookie `name=value`.
pub async fn login(app: &Router, password: &str) -> String {
    login_at(app, "", password).await
}

/// Percent-encodes everything but RFC 3986 unreserved characters, for a path segment or query value.
pub fn encode(s: &str) -> String {
    pika::util::encode_path_segment(s)
}

/// The `pika` binary with no `PIKA_*` settings from the environment and offline pricing.
pub fn pika_cmd() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_pika"));
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("PIKA_") {
            command.env_remove(key);
        }
    }
    command.env("PIKA_PRICES", "off");
    command
}

/// The `pika` binary pointed at `data`, with no `PIKA_*` settings from the environment.
pub fn pika(data: &Path) -> Command {
    let mut command = pika_cmd();
    command.arg("--data-dir").arg(data);
    command
}

/// Runs `pika --data-dir <data> <args...>`; returns exit success, stdout, and stderr.
pub fn pika_cli(data: &Path, args: &[&str]) -> (bool, String, String) {
    let out = pika(data).args(args).output().unwrap();
    (out.status.success(), String::from_utf8(out.stdout).unwrap(), String::from_utf8(out.stderr).unwrap())
}

/// Starts `pika serve --bind 127.0.0.1:0` with `PIKA_AUTH=none` and `env`; returns `(child, addr, listening_line)`,
/// or its exit status and error output when it does not start.
pub fn spawn_serve(data: &Path, env: &[(&str, &str)]) -> Result<(Child, String, String), String> {
    let mut command = pika(data);
    command.args(["serve", "--bind", "127.0.0.1:0"]).env("PIKA_AUTH", "none").envs(env.iter().copied());
    let mut child = command.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let listening =
        BufReader::new(child.stdout.take().unwrap()).lines().map_while(Result::ok).find(|l| l.contains("listening on"));
    match listening {
        Some(line) => {
            let addr = line.split("http://").nth(1).unwrap().split('/').next().unwrap().to_owned();
            Ok((child, addr, line))
        }
        None => {
            let out = child.wait_with_output().unwrap();
            Err(format!("{:?}: {}", out.status.code(), String::from_utf8_lossy(&out.stderr)))
        }
    }
}

/// Polls until `check` holds within `timeout`, sleeping `step` between checks.
pub async fn wait_until_for(what: &str, timeout: Duration, step: Duration, mut check: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + timeout;
    while !check() {
        assert!(tokio::time::Instant::now() < deadline, "{what} never happened");
        tokio::time::sleep(step).await;
    }
}

/// Polls until `check` holds within `WAIT`, checking every 10 ms.
pub async fn wait_until(what: &str, check: impl FnMut() -> bool) {
    wait_until_for(what, WAIT, Duration::from_millis(10), check).await;
}
