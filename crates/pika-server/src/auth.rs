use std::collections::HashMap;
use std::fmt;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

use anyhow::{Context, Result, anyhow, bail};
use argon2::Argon2;
use argon2::password_hash::phc::PasswordHash;
use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::{AuthMode, ServerConfig};
use crate::meta::SqliteDb;
use crate::util::{
    base64url_encode, constant_time_eq, encode_path_segment, hmac_sha256, is_hash, now_ms,
    random_bytes, random_secret, sha256_hex,
};

pub const SESSION_COOKIE: &str = "pika_session";
pub const SESSION_MAX_AGE_SECS: i64 = 30 * 24 * 3600;
/// Sessions and devices record when they were last seen at most this often.
pub const TOUCH_INTERVAL_MS: i64 = 60_000;
pub const MIN_PASSWORD_CHARS: usize = 12;
pub const OWNER_TOKEN_PREFIX: &str = "pko_";
pub const PKCE_TTL_MS: i64 = 60_000;
pub const PKCE_MAX_ACTIVE: usize = 16;
pub const PKCE_CSRF_TTL_MS: i64 = 600_000;
/// A random key that never leaves the database. It keys the fingerprint of the stored hash; pika 0.1 signed cookies
/// with it.
const DB_KEY_SETTING: &str = "cookie_key";
const PASSWORD_HASH_SETTING: &str = "password_hash";
const FINGERPRINT_SETTING: &str = "password_fingerprint";
const PKCE_CODES_SETTING: &str = "pkce_pending_codes";
const PKCE_CSRF_SECRET_SETTING: &str = "pkce_csrf_secret";

/// A device id: 1-64 characters of `[A-Za-z0-9._-]`. Devices from before 0.4 keep their name as their id; new ones
/// get a UUID.
pub fn valid_device_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
}

/// A device name as stored: trimmed, then 1-64 characters without control characters, U+2028, or U+2029. `None` when
/// it is not a valid name.
pub fn device_name(input: &str) -> Option<&str> {
    let name = input.trim();
    let count = name.chars().count();
    let forbidden = |c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}');
    ((1..=64).contains(&count) && !name.chars().any(forbidden)).then_some(name)
}

/// A random UUID v4, lowercase and hyphenated, the id of a new device.
pub fn new_device_id() -> String {
    let mut bytes = random_bytes::<16>();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = hex::encode(bytes);
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/// The stored hash of a device key: 64 lowercase hex characters. `None` for a malformed key.
pub fn key_hash(key: &str) -> Option<String> {
    is_hash(key).then(|| sha256_hex(key.as_bytes()))
}

/// A device created by `create_device`, with its token, shown once.
pub struct NewDevice {
    pub id: String,
    pub name: String,
    pub token: String,
}

/// Creates a device named `name` with a new id and a token, with agents' read access unless `read_access` is false;
/// only the token's SHA-256 is stored.
pub fn create_device<D: SqliteDb + ?Sized>(store: &D, name: &str, read_access: bool) -> Result<NewDevice> {
    let Some(name) = device_name(name) else {
        bail!("device names use 1-64 characters, without control characters");
    };
    let id = new_device_id();
    let token = store.write_sql(|tx| {
        insert_device(tx, &id, name, now_ms())?;
        if !read_access {
            tx.execute("UPDATE devices SET read_access = 0 WHERE id = ?1", [&id])?;
        }
        insert_token(tx, &id, "cli")
    })?;
    Ok(NewDevice { id, name: name.to_owned(), token })
}

pub(crate) fn insert_device(tx: &Transaction, id: &str, name: &str, now: i64) -> rusqlite::Result<()> {
    tx.execute("INSERT INTO devices (id, name, created_at) VALUES (?1, ?2, ?3)", params![id, name, now])?;
    Ok(())
}

/// Inserts a token for device `id`, created via `cli` or `pairing`, and returns it; only its SHA-256 is stored.
pub(crate) fn insert_token(tx: &Transaction, id: &str, via: &str) -> rusqlite::Result<String> {
    let token = format!("pika_{}", hex::encode(random_bytes::<32>()));
    tx.execute(
        "INSERT INTO tokens (name, hash, created_at, created_via) VALUES (?1, ?2, ?3, ?4)",
        params![id, sha256_hex(token.as_bytes()), now_ms(), via],
    )?;
    Ok(token)
}

/// A device with a token; `created_at` and `created_via` describe the token.
pub struct Device {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub created_via: String,
    pub last_seen_at: Option<i64>,
    pub last_host: Option<String>,
    pub has_key: bool,
    /// Whether pi agents on the device may use the agent read API.
    pub read_access: bool,
}

/// Orders devices by name, case-insensitively, then by id.
pub fn by_name(a: (&str, &str), b: (&str, &str)) -> std::cmp::Ordering {
    a.1.to_lowercase().cmp(&b.1.to_lowercase()).then_with(|| a.0.cmp(b.0))
}

/// Devices with tokens, by name.
pub fn list_devices<D: SqliteDb + ?Sized>(store: &D) -> Result<Vec<Device>> {
    let mut devices = store.read_sql(|conn| {
        conn.prepare(
            "SELECT t.name, COALESCE(d.name, t.name), t.created_at, t.created_via, t.last_seen_at, t.last_host,
                    d.key_hash IS NOT NULL, COALESCE(d.read_access, 0)
             FROM tokens t LEFT JOIN devices d ON d.id = t.name",
        )?
        .query_map([], |r| {
            Ok(Device {
                id: r.get(0)?,
                name: r.get(1)?,
                created_at: r.get(2)?,
                created_via: r.get(3)?,
                last_seen_at: r.get(4)?,
                last_host: r.get(5)?,
                has_key: r.get(6)?,
                read_access: r.get(7)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
    })?;
    devices.sort_by(|a, b| by_name((&a.id, &a.name), (&b.id, &b.name)));
    Ok(devices)
}

/// Every device's name by id, with or without a token. A device without a row is shown by its id.
pub fn device_names(conn: &Connection) -> rusqlite::Result<HashMap<String, String>> {
    conn.prepare_cached("SELECT id, name FROM devices")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect()
}

/// The name of device `id`, if it has a row.
pub fn name_of(conn: &Connection, id: &str) -> rusqlite::Result<Option<String>> {
    conn.prepare_cached("SELECT name FROM devices WHERE id = ?1")?.query_row([id], |r| r.get(0)).optional()
}

/// Renames device `id`, with or without a token, and returns the stored name; `Ok(None)` when there is no such device.
/// `name` must be valid (see `device_name`).
pub fn rename_device<D: SqliteDb + ?Sized>(store: &D, id: &str, name: &str) -> Result<Option<String>> {
    Ok(update_device(store, id, Some(name), None)?.map(|(name, _)| name))
}

/// Renames device `id` and sets its read access, each when given, in one transaction, and returns its stored name and
/// read access; `Ok(None)` when there is no such device. A given `name` must be valid (see `device_name`).
pub fn update_device<D: SqliteDb + ?Sized>(
    store: &D,
    id: &str,
    name: Option<&str>,
    read_access: Option<bool>,
) -> Result<Option<(String, bool)>> {
    let name = match name.map(device_name) {
        Some(None) => bail!("device names use 1-64 characters, without control characters"),
        Some(Some(name)) => Some(name),
        None => None,
    };
    Ok(store.write_sql(|tx| {
        tx.query_row(
            "UPDATE devices SET name = COALESCE(?2, name), read_access = COALESCE(?3, read_access) WHERE id = ?1
             RETURNING name, read_access",
            params![id, name, read_access],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
    })?)
}

/// The device id that `given` names for the CLI's `action`, `revoke` (only devices with a token count), `rename`, or
/// `read-access`: a device id, else the name of exactly one device.
pub fn resolve_device<D: SqliteDb + ?Sized>(store: &D, given: &str, action: &str) -> Result<String> {
    let token = if action == "revoke" { " AND EXISTS (SELECT 1 FROM tokens WHERE tokens.name = devices.id)" } else { "" };
    let (by_id, mut by_name) = store.read_sql(|conn| {
        let by_id: Option<String> = conn
            .query_row(&format!("SELECT id FROM devices WHERE id = ?1{token}"), [given], |r| r.get(0))
            .optional()?;
        let by_name = conn
            .prepare(&format!("SELECT id FROM devices WHERE name = ?1{token}"))?
            .query_map([given], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        Ok::<_, rusqlite::Error>((by_id, by_name))
    })?;
    if let Some(id) = by_id {
        return Ok(id);
    }
    match by_name.len() {
        0 => bail!("no device {given:?}"),
        1 => Ok(by_name.remove(0)),
        _ => {
            by_name.sort();
            bail!("several devices are named {given:?}: {}; {action} by id", by_name.join(", "))
        }
    }
}

pub fn revoke_token<D: SqliteDb + ?Sized>(store: &D, id: &str) -> Result<bool> {
    Ok(!revoke_token_hashes(store, id)?.is_empty())
}

/// Revokes device `id`'s token and returns the hashes it deleted, so that connections made with them can be closed.
/// The device's row, with its name, key, and read access, stays.
pub fn revoke_token_hashes<D: SqliteDb + ?Sized>(store: &D, id: &str) -> Result<Vec<String>> {
    Ok(store.write_sql(|tx| delete_tokens(tx, id))?)
}

pub(crate) fn delete_tokens(tx: &Transaction, id: &str) -> rusqlite::Result<Vec<String>> {
    tx.prepare_cached("DELETE FROM tokens WHERE name = ?1 RETURNING hash")?.query_map([id], |r| r.get(0))?.collect()
}

/// The device id of a token and when it was last seen.
pub fn device_for_token<D: SqliteDb + ?Sized>(store: &D, token: &str) -> Result<Option<(String, Option<i64>)>> {
    let hash = sha256_hex(token.as_bytes());
    Ok(store.read_sql(|conn| {
        conn.prepare_cached("SELECT name, last_seen_at FROM tokens WHERE hash = ?1")?
            .query_row([hash], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
    })?)
}

/// Whether the device of a token has read access; `None` for an unknown or revoked token.
pub fn read_access_for_token<D: SqliteDb + ?Sized>(store: &D, token: &str) -> Result<Option<bool>> {
    let hash = sha256_hex(token.as_bytes());
    Ok(store.read_sql(|conn| {
        conn.prepare_cached(
            "SELECT COALESCE(d.read_access, 0) FROM tokens t LEFT JOIN devices d ON d.id = t.name WHERE t.hash = ?1",
        )?
        .query_row([hash], |r| r.get(0))
        .optional()
    })?)
}

/// The answer to `POST api/pair/v1/bind`.
#[derive(Debug, PartialEq, Eq)]
pub enum Bind {
    /// The device has this key now, or had it already.
    Bound,
    /// The token is missing, unknown, or revoked.
    Unauthorized,
    /// The device has another key, or another device has this one; bind never moves or overwrites a key.
    Conflict,
}

/// Gives the device of `token` the key whose hash is `key_hash`, when neither already has another.
pub fn bind_key<D: SqliteDb + ?Sized>(store: &D, token: &str, key_hash: &str) -> Result<Bind> {
    let hash = sha256_hex(token.as_bytes());
    Ok(store.write_sql(|tx| {
        let id: Option<String> =
            tx.query_row("SELECT name FROM tokens WHERE hash = ?1", [&hash], |r| r.get(0)).optional()?;
        let Some(id) = id else { return Ok::<_, rusqlite::Error>(Bind::Unauthorized) };
        let current: Option<Option<String>> =
            tx.query_row("SELECT key_hash FROM devices WHERE id = ?1", [&id], |r| r.get(0)).optional()?;
        match current {
            Some(Some(current)) => return Ok(if current == key_hash { Bind::Bound } else { Bind::Conflict }),
            Some(None) => {}
            // A token always has a device row; this one has none, so there is nothing to bind to.
            None => return Ok(Bind::Conflict),
        }
        if tx.query_row("SELECT 1 FROM devices WHERE key_hash = ?1", [key_hash], |_| Ok(())).optional()?.is_some() {
            return Ok(Bind::Conflict);
        }
        tx.execute("UPDATE devices SET key_hash = ?2 WHERE id = ?1", params![id, key_hash])?;
        Ok(Bind::Bound)
    })?)
}

/// Whether a device last seen at `last_seen_at` is due for `touch_device`.
pub fn touch_due(last_seen_at: Option<i64>, now: i64) -> bool {
    last_seen_at.is_none_or(|seen| seen <= now - TOUCH_INTERVAL_MS)
}

/// Records that a device uploaded from `host`, at most once per `TOUCH_INTERVAL_MS`.
pub fn touch_device<D: SqliteDb + ?Sized>(store: &D, id: &str, host: Option<&str>, now: i64) -> Result<bool> {
    Ok(store.write_sql(|tx| {
        tx.execute(
            "UPDATE tokens SET last_seen_at = ?2, last_host = COALESCE(?3, last_host)
             WHERE name = ?1 AND (last_seen_at IS NULL OR last_seen_at <= ?2 - ?4)",
            params![id, now, host, TOUCH_INTERVAL_MS],
        )
    })? > 0)
}

/// An argon2id PHC string with the `argon2` crate's default parameters and a random salt.
pub fn hash_password(password: &str) -> Result<String> {
    Argon2::default()
        .hash_password(password.as_bytes())
        .map(|hash| hash.to_string())
        .map_err(|e| anyhow!("hashing the password: {e}"))
}

/// Checks `given` against a PHC string; argon2 compares in constant time.
pub fn verify_password(phc: &str, given: &str) -> bool {
    PasswordHash::new(phc).is_ok_and(|hash| Argon2::default().verify_password(given.as_bytes(), &hash).is_ok())
}

pub fn stored_password_hash<D: SqliteDb + ?Sized>(store: &D) -> Result<Option<String>> {
    store
        .setting_sql(PASSWORD_HASH_SETTING)?
        .map(|value| String::from_utf8(value).context("the stored password hash is not UTF-8"))
        .transpose()
}

fn db_key<D: SqliteDb + ?Sized>(store: &D) -> Result<Vec<u8>> {
    store.setting_or_init_sql(DB_KEY_SETTING, || random_bytes::<32>().to_vec())
}

/// Identifies the stored hash: an HMAC of its PHC string keyed with the database key.
fn stored_fingerprint(key: &[u8], phc: &str) -> Vec<u8> {
    hmac_sha256(key, format!("pika-password:stored:{phc}").as_bytes()).to_vec()
}

fn upsert_setting(tx: &Transaction, key: &str, value: &[u8]) -> rusqlite::Result<()> {
    tx.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)", params![key, value])?;
    Ok(())
}

/// Stores a new password hash for `pika password set` and signs every browser out. Returns how many sessions ended.
pub fn set_password<D: SqliteDb + ?Sized>(store: &D, password: &str) -> Result<usize> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        bail!("the password needs at least {MIN_PASSWORD_CHARS} characters");
    }
    let phc = hash_password(password)?;
    let fingerprint = stored_fingerprint(&db_key(store)?, &phc);
    store.write_sql(|tx| {
        upsert_setting(tx, PASSWORD_HASH_SETTING, phc.as_bytes())?;
        upsert_setting(tx, FINGERPRINT_SETTING, &fingerprint)?;
        Ok(tx.execute("DELETE FROM auth_sessions", [])?)
    })
}

/// Removes the stored password hash and, when there was one, signs every browser out. Returns how many sessions ended,
/// or `None` when there was no stored hash.
pub fn clear_password<D: SqliteDb + ?Sized>(store: &D) -> Result<Option<usize>> {
    Ok(store.write_sql(|tx| {
        if tx.execute("DELETE FROM settings WHERE key = ?1", [PASSWORD_HASH_SETTING])? == 0 {
            return Ok::<_, rusqlite::Error>(None);
        }
        Ok(Some(tx.execute("DELETE FROM auth_sessions", [])?))
    })?)
}

/// `password` mode found no password; `pika serve` exits with status 2.
#[derive(Debug)]
pub struct NoPassword;

impl fmt::Display for NoPassword {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(
            "no password configured. Run 'pika password set', set PIKA_PASSWORD_FILE or PIKA_PASSWORD, or set \
             PIKA_AUTH=proxy if your reverse proxy authenticates (PIKA_AUTH=none disables authentication).",
        )
    }
}

impl std::error::Error for NoPassword {}

/// A password file's contents with one trailing newline removed.
pub fn read_password_file(path: &Path) -> Result<String> {
    let text = std::fs::read_to_string(path).with_context(|| format!("reading the password file {}", path.display()))?;
    let password = match text.strip_suffix('\n') {
        Some(rest) => rest.strip_suffix('\r').unwrap_or(rest),
        None => &text,
    };
    if password.is_empty() {
        bail!("the password file {} is empty", path.display());
    }
    Ok(password.to_owned())
}

enum Password {
    /// From `--password-file` or `--password`, hashed at startup.
    Hashed(String),
    /// The hash `pika password set` stored, read at each login so a new one applies at once.
    Stored,
}

/// How many password checks have started, run now, and ran at once at most.
#[derive(Clone, Copy, Debug, Default)]
pub struct PasswordChecks {
    pub started: usize,
    pub running: usize,
    pub peak: usize,
}

#[derive(Default)]
struct CheckCounters {
    started: AtomicUsize,
    running: AtomicUsize,
    peak: AtomicUsize,
}

/// Counts a running password check until dropped.
struct Running<'a>(&'a CheckCounters);

impl<'a> Running<'a> {
    fn enter(counters: &'a CheckCounters) -> Running<'a> {
        counters.started.fetch_add(1, Ordering::SeqCst);
        let running = counters.running.fetch_add(1, Ordering::SeqCst) + 1;
        counters.peak.fetch_max(running, Ordering::SeqCst);
        Running(counters)
    }
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.running.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Viewer authentication: the mode and, in `password` mode, the password.
pub struct Auth {
    mode: AuthMode,
    password: Option<Password>,
    checks: CheckCounters,
}

impl Auth {
    /// Resolves the password (file, then flag or environment, then stored hash) and signs every browser out when it
    /// differs from the one the server last started with. Fails with `NoPassword` when `password` mode has none.
    pub fn new<D: SqliteDb + ?Sized>(store: &D, config: &ServerConfig) -> Result<Auth> {
        match config.auth {
            AuthMode::Password => {}
            AuthMode::Proxy => {
                tracing::warn!(
                    "PIKA_AUTH=proxy: pika does not authenticate viewers; the reverse proxy must authenticate every \
                     path except api/ingest/, api/pair/, api/relay/, api/agent/, api/node/, and api/health"
                );
                return Ok(Auth { mode: config.auth, password: None, checks: CheckCounters::default() });
            }
            AuthMode::None => {
                tracing::warn!("PIKA_AUTH=none: authentication is off; anyone who can reach pika can read everything");
                return Ok(Auth { mode: config.auth, password: None, checks: CheckCounters::default() });
            }
        }
        let stored = stored_password_hash(store)?;
        let configured = match (&config.password_file, config.password.as_deref().filter(|p| !p.is_empty())) {
            (Some(path), _) => Some(("PIKA_PASSWORD_FILE", read_password_file(path)?)),
            (None, Some(password)) => Some(("PIKA_PASSWORD", password.to_owned())),
            (None, None) => None,
        };
        let (password, fingerprint) = match (configured, stored) {
            (Some((source, password)), stored) => {
                if stored.is_some() {
                    tracing::info!("using the password from {source}; the stored password hash is ignored");
                }
                // The fingerprint of a configured password is its argon2id hash, kept while the password matches it,
                // so a copy of the database allows no fast guessing.
                let previous = store.setting_sql(FINGERPRINT_SETTING)?.and_then(|v| String::from_utf8(v).ok());
                let phc = match previous {
                    Some(phc) if verify_password(&phc, &password) => phc,
                    _ => hash_password(&password)?,
                };
                let fingerprint = phc.clone().into_bytes();
                (Password::Hashed(phc), fingerprint)
            }
            (None, Some(phc)) => (Password::Stored, stored_fingerprint(&db_key(store)?, &phc)),
            (None, None) => return Err(NoPassword.into()),
        };
        let revoked = store.write_sql(|tx| {
            let previous: Option<Vec<u8>> = tx
                .query_row("SELECT value FROM settings WHERE key = ?1", [FINGERPRINT_SETTING], |r| r.get(0))
                .optional()?;
            if previous.is_some_and(|p| constant_time_eq(&p, &fingerprint)) {
                return Ok::<_, rusqlite::Error>(0);
            }
            upsert_setting(tx, FINGERPRINT_SETTING, &fingerprint)?;
            tx.execute("DELETE FROM auth_sessions", [])
        })?;
        if revoked > 0 {
            tracing::info!("the password changed; signed out {revoked} browser sessions");
        }
        Ok(Auth { mode: config.auth, password: Some(password), checks: CheckCounters::default() })
    }

    pub fn mode(&self) -> AuthMode {
        self.mode
    }

    pub fn password_required(&self) -> bool {
        self.mode == AuthMode::Password
    }

    pub fn password_checks(&self) -> PasswordChecks {
        PasswordChecks {
            started: self.checks.started.load(Ordering::SeqCst),
            running: self.checks.running.load(Ordering::SeqCst),
            peak: self.checks.peak.load(Ordering::SeqCst),
        }
    }

    /// Verifies a login password. argon2id is slow on purpose, so call this off the async runtime.
    pub fn check_password<D: SqliteDb + ?Sized>(&self, store: &D, given: &str) -> Result<bool> {
        let _running = Running::enter(&self.checks);
        Ok(match &self.password {
            None => false,
            Some(Password::Hashed(phc)) => verify_password(phc, given),
            Some(Password::Stored) => stored_password_hash(store)?.is_some_and(|phc| verify_password(&phc, given)),
        })
    }
}

/// A row of `auth_sessions`, a browser's login.
pub struct BrowserSession {
    pub id_hash: String,
    pub created_at: i64,
    pub last_seen_at: i64,
    pub expires_at: i64,
    pub user_agent: Option<String>,
    pub ip: Option<String>,
}

impl BrowserSession {
    /// The public id: the first 12 hex characters of the id hash.
    pub fn id(&self) -> &str {
        &self.id_hash[..12]
    }
}

/// Starts a session valid for `SESSION_MAX_AGE_SECS` and returns the cookie value; only its SHA-256 is stored.
/// Deletes expired sessions on the way.
pub fn create_session<D: SqliteDb + ?Sized>(store: &D, user_agent: Option<&str>, ip: Option<&str>) -> Result<String> {
    let id = random_secret();
    let now = now_ms();
    store.write_sql(|tx| {
        tx.execute("DELETE FROM auth_sessions WHERE expires_at <= ?1", [now])?;
        tx.execute(
            "INSERT INTO auth_sessions (id_hash, created_at, last_seen_at, expires_at, user_agent, ip)
             VALUES (?1, ?2, ?2, ?3, ?4, ?5)",
            params![sha256_hex(id.as_bytes()), now, now + SESSION_MAX_AGE_SECS * 1000, user_agent, ip],
        )?;
        Ok::<_, rusqlite::Error>(())
    })?;
    Ok(id)
}

/// The id hash of the live session a cookie value names. Records the visit at most once per `TOUCH_INTERVAL_MS` and
/// deletes the session when it has expired.
pub fn session_for_cookie<D: SqliteDb + ?Sized>(store: &D, value: &str) -> Result<Option<String>> {
    let hash = sha256_hex(value.as_bytes());
    let row: Option<(i64, i64)> = store.read_sql(|conn| {
        conn.prepare_cached("SELECT expires_at, last_seen_at FROM auth_sessions WHERE id_hash = ?1")?
            .query_row([&hash], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
    })?;
    let Some((expires_at, last_seen_at)) = row else { return Ok(None) };
    let now = now_ms();
    if expires_at <= now {
        store.write_sql(|tx| tx.execute("DELETE FROM auth_sessions WHERE id_hash = ?1", [&hash]))?;
        return Ok(None);
    }
    if last_seen_at <= now - TOUCH_INTERVAL_MS {
        store.write_sql(|tx| tx.execute("UPDATE auth_sessions SET last_seen_at = ?2 WHERE id_hash = ?1", params![hash, now]))?;
    }
    Ok(Some(hash))
}

/// Whether the session whose id hash is `id_hash` exists and has not expired, without recording a visit.
pub fn session_alive<D: SqliteDb + ?Sized>(store: &D, id_hash: &str) -> Result<bool> {
    let now = now_ms();
    Ok(store.read_sql(|conn| {
        conn.prepare_cached("SELECT 1 FROM auth_sessions WHERE id_hash = ?1 AND expires_at > ?2")?
            .query_row(params![id_hash, now], |_| Ok(()))
            .optional()
    })?
    .is_some())
}

/// Live sessions, newest first.
pub fn list_sessions<D: SqliteDb + ?Sized>(store: &D) -> Result<Vec<BrowserSession>> {
    let now = now_ms();
    Ok(store.read_sql(|conn| {
        conn.prepare(
            "SELECT id_hash, created_at, last_seen_at, expires_at, user_agent, ip FROM auth_sessions
             WHERE expires_at > ?1 ORDER BY created_at DESC, id_hash",
        )?
        .query_map([now], |r| {
            Ok(BrowserSession {
                id_hash: r.get(0)?,
                created_at: r.get(1)?,
                last_seen_at: r.get(2)?,
                expires_at: r.get(3)?,
                user_agent: r.get(4)?,
                ip: r.get(5)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
    })?)
}

pub fn delete_session<D: SqliteDb + ?Sized>(store: &D, id_hash: &str) -> Result<bool> {
    Ok(store.write_sql(|tx| tx.execute("DELETE FROM auth_sessions WHERE id_hash = ?1", [id_hash]))? > 0)
}

/// Deletes the sessions whose public id is `id`; returns their id hashes.
pub fn delete_session_by_id<D: SqliteDb + ?Sized>(store: &D, id: &str) -> Result<Vec<String>> {
    if id.len() != 12 || !id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Ok(Vec::new());
    }
    Ok(store.write_sql(|tx| {
        let hashes = tx
            .prepare("SELECT id_hash FROM auth_sessions WHERE substr(id_hash, 1, 12) = ?1")?
            .query_map([id], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        tx.execute("DELETE FROM auth_sessions WHERE substr(id_hash, 1, 12) = ?1", [id])?;
        Ok::<_, rusqlite::Error>(hashes)
    })?)
}

/// Signs every browser out; returns how many sessions ended.
pub fn revoke_all_sessions<D: SqliteDb + ?Sized>(store: &D) -> Result<usize> {
    Ok(store.write_sql(|tx| tx.execute("DELETE FROM auth_sessions", []))?)
}

// ---------------------------------------------------------------------------
// RFC-002 §5.1 `pko_` owner tokens & Loopback + PKCE (S256)
// ---------------------------------------------------------------------------

/// Whether `token` matches `^pko_[A-Za-z0-9_-]{43}$` (32 CSPRNG bytes in unpadded base64url).
pub fn valid_owner_token(token: &str) -> bool {
    let Some(rest) = token.strip_prefix(OWNER_TOKEN_PREFIX) else {
        return false;
    };
    rest.len() == 43
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Generates a fresh owner bearer token `pko_<43 base64url chars>`.
pub fn generate_owner_token() -> String {
    format!("{OWNER_TOKEN_PREFIX}{}", random_secret())
}

/// Validates and normalizes an owner token / client name (1..=64 chars, no control characters).
pub fn owner_token_name(input: &str) -> Option<&str> {
    device_name(input)
}

#[derive(Clone, Debug)]
pub struct OwnerTokenAuth {
    pub id: String,
    pub name: String,
    pub token_hash: String,
    pub last_seen_at: Option<i64>,
}

#[derive(Clone, Debug)]
pub struct OwnerTokenSummary {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub last_ip: Option<String>,
}

#[derive(Clone, Debug)]
pub struct OwnerTokenIssued {
    pub id: String,
    pub name: String,
    pub token: String,
}

/// Resolves a `Bearer pko_...` token against `owner_tokens`; returns `None` for malformed, unknown, or revoked tokens.
pub fn owner_token_for_bearer<D: SqliteDb + ?Sized>(
    store: &D,
    token: &str,
) -> Result<Option<OwnerTokenAuth>> {
    if !valid_owner_token(token) {
        return Ok(None);
    }
    let token_hash = sha256_hex(token.as_bytes());
    Ok(store.read_sql(|conn| {
        conn.prepare_cached(
            "SELECT id, name, token_hash, last_seen_at FROM owner_tokens WHERE token_hash = ?1",
        )?
        .query_row([&token_hash], |r| {
            Ok(OwnerTokenAuth {
                id: r.get(0)?,
                name: r.get(1)?,
                token_hash: r.get(2)?,
                last_seen_at: r.get(3)?,
            })
        })
        .optional()
    })?)
}

/// Checks whether owner token `id` still exists in `owner_tokens` (without updating `last_seen_at`).
pub fn owner_token_alive<D: SqliteDb + ?Sized>(store: &D, id: &str) -> Result<bool> {
    Ok(store
        .read_sql(|conn| {
            conn.prepare_cached("SELECT 1 FROM owner_tokens WHERE id = ?1")?
                .query_row([id], |_| Ok(()))
                .optional()
        })?
        .is_some())
}

/// Throttled `last_seen_at` & `last_ip` update (`TOUCH_INTERVAL_MS`).
pub fn touch_owner_token<D: SqliteDb + ?Sized>(
    store: &D,
    id: &str,
    ip: Option<&str>,
    now: i64,
) -> Result<bool> {
    Ok(store.write_sql(|tx| {
        tx.execute(
            "UPDATE owner_tokens
             SET last_seen_at = ?2, last_ip = COALESCE(?3, last_ip)
             WHERE id = ?1 AND (last_seen_at IS NULL OR last_seen_at <= ?2 - ?4)",
            params![id, now, ip, TOUCH_INTERVAL_MS],
        )
    })? > 0)
}

/// Lists minted owner tokens (metadata only — never returns `token_hash` or raw tokens).
pub fn list_owner_tokens<D: SqliteDb + ?Sized>(store: &D) -> Result<Vec<OwnerTokenSummary>> {
    Ok(store.read_sql(|conn| {
        conn.prepare(
            "SELECT id, name, created_at, last_seen_at, last_ip
             FROM owner_tokens
             ORDER BY created_at DESC, id",
        )?
        .query_map([], |r| {
            Ok(OwnerTokenSummary {
                id: r.get(0)?,
                name: r.get(1)?,
                created_at: r.get(2)?,
                last_seen_at: r.get(3)?,
                last_ip: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
    })?)
}

/// Mints and persists a new `pko_` owner token (`sha256_hex` stored, raw token returned once).
pub fn mint_owner_token<D: SqliteDb + ?Sized>(store: &D, name: &str, now: i64) -> Result<OwnerTokenIssued> {
    let Some(clean_name) = owner_token_name(name) else {
        bail!("owner token names use 1-64 characters, without control characters");
    };
    let id = new_device_id();
    let token = generate_owner_token();
    let token_hash = sha256_hex(token.as_bytes());
    store.write_sql(|tx| {
        tx.execute(
            "INSERT INTO owner_tokens (id, name, token_hash, created_at, last_seen_at, last_ip)
             VALUES (?1, ?2, ?3, ?4, NULL, NULL)",
            params![id, clean_name, token_hash, now],
        )
    })?;
    Ok(OwnerTokenIssued {
        id,
        name: clean_name.to_owned(),
        token,
    })
}

/// Revokes owner token `id`. Returns `true` when a row was deleted.
pub fn revoke_owner_token<D: SqliteDb + ?Sized>(store: &D, id: &str) -> Result<bool> {
    if id.is_empty() || id.len() > 64 {
        return Ok(false);
    }
    Ok(store.write_sql(|tx| tx.execute("DELETE FROM owner_tokens WHERE id = ?1", [id]))? > 0)
}

/// Validates strict loopback redirect URI: `http://127.0.0.1:<1024..=65535>/callback`.
/// Rejects `localhost`, `[::1]`, `https`, leading zeros, userinfo `@`, query `?`, fragment `#`, and any other path.
pub fn validate_loopback_redirect_uri(raw: &str) -> Option<String> {
    let rest = raw.strip_prefix("http://127.0.0.1:")?;
    let (port_str, path) = rest.split_once('/')?;
    if path != "callback" {
        return None;
    }
    if port_str.is_empty()
        || port_str.len() > 5
        || port_str.starts_with('0')
        || !port_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let port: u16 = port_str.parse().ok()?;
    if port < 1024 {
        return None;
    }
    Some(format!("http://127.0.0.1:{port}/callback"))
}

/// Validates PKCE `S256` challenge (43 unpadded base64url characters).
pub fn validate_pkce_challenge(challenge: &str, method: &str) -> bool {
    method == "S256"
        && challenge.len() == 43
        && challenge
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Validates RFC 7636 `code_verifier`: 43..=128 chars from `[A-Za-z0-9._~-]`.
pub fn validate_pkce_verifier(verifier: &str) -> bool {
    (43..=128).contains(&verifier.len())
        && verifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~'))
}

/// Validates non-empty OAuth `state` parameter (<= 256 chars, no control characters).
pub fn valid_pkce_state(raw: &str) -> Option<String> {
    let forbidden = |c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}');
    (!raw.trim().is_empty() && raw.chars().count() <= 256 && !raw.chars().any(forbidden))
        .then(|| raw.to_owned())
}

#[derive(Clone, Debug)]
pub struct PkceAuthorizeParams {
    pub redirect_uri: String,
    pub code_challenge: String,
    pub code_challenge_method: String,
    pub state: String,
    pub client_name: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PkceIssueError {
    TooManyPending,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PkcePendingCode {
    code_hash: String,
    code_challenge: String,
    redirect_uri: String,
    client_name: String,
    created_at: i64,
    expires_at: i64,
}

fn pkce_csrf_secret<D: SqliteDb + ?Sized>(store: &D) -> Result<Vec<u8>> {
    if let Some(existing) = store.setting_sql(PKCE_CSRF_SECRET_SETTING)? {
        return Ok(existing);
    }
    store.setting_or_init_sql(PKCE_CSRF_SECRET_SETTING, || random_bytes::<32>().to_vec())
}

fn pkce_csrf_payload(exp_ms: i64, uid: &str, principal_key: &str, params: &PkceAuthorizeParams) -> String {
    format!(
        "pkce-csrf|{}|{}|{}|{}|{}|{}",
        exp_ms,
        encode_path_segment(uid),
        encode_path_segment(principal_key),
        encode_path_segment(&params.redirect_uri),
        encode_path_segment(&params.code_challenge),
        encode_path_segment(&params.state),
    )
}

/// Generates an HMAC-SHA256 CSRF token bound to `(uid, principal_key, redirect_uri, code_challenge, state)`.
pub fn generate_authorize_csrf<D: SqliteDb + ?Sized>(
    store: &D,
    uid: &str,
    principal_key: &str,
    params: &PkceAuthorizeParams,
    now: i64,
) -> Result<String> {
    let key = pkce_csrf_secret(store)?;
    let exp_ms = now + PKCE_CSRF_TTL_MS;
    let payload = pkce_csrf_payload(exp_ms, uid, principal_key, params);
    let mac = hmac_sha256(&key, payload.as_bytes());
    Ok(format!("{exp_ms}.{}", hex::encode(mac)))
}

/// Verifies an HMAC-SHA256 CSRF token for `POST /auth/client/authorize`.
pub fn verify_authorize_csrf<D: SqliteDb + ?Sized>(
    store: &D,
    uid: &str,
    principal_key: &str,
    params: &PkceAuthorizeParams,
    submitted: &str,
    now: i64,
) -> Result<bool> {
    let Some((exp_str, sig_hex)) = submitted.trim().split_once('.') else {
        return Ok(false);
    };
    let Ok(exp_ms) = exp_str.parse::<i64>() else {
        return Ok(false);
    };
    if now > exp_ms || sig_hex.len() != 64 || !sig_hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Ok(false);
    }
    let Some(key) = store.setting_sql(PKCE_CSRF_SECRET_SETTING)? else {
        return Ok(false);
    };
    let payload = pkce_csrf_payload(exp_ms, uid, principal_key, params);
    let expected = format!("{exp_ms}.{}", hex::encode(hmac_sha256(&key, payload.as_bytes())));
    Ok(constant_time_eq(submitted.trim().as_bytes(), expected.as_bytes()))
}

fn load_pending_codes(tx: &Transaction) -> rusqlite::Result<Vec<PkcePendingCode>> {
    let raw: Option<Vec<u8>> = tx
        .query_row("SELECT value FROM settings WHERE key = ?1", [PKCE_CODES_SETTING], |r| r.get(0))
        .optional()?;
    Ok(raw
        .and_then(|bytes| serde_json::from_slice::<Vec<PkcePendingCode>>(&bytes).ok())
        .unwrap_or_default())
}

fn save_pending_codes(tx: &Transaction, codes: &[PkcePendingCode]) -> rusqlite::Result<()> {
    if codes.is_empty() {
        tx.execute("DELETE FROM settings WHERE key = ?1", [PKCE_CODES_SETTING])?;
    } else {
        let bytes = serde_json::to_vec(codes).unwrap_or_else(|_| b"[]".to_vec());
        upsert_setting(tx, PKCE_CODES_SETTING, &bytes)?;
    }
    Ok(())
}

/// Issues a single-use 60 s PKCE authorization code (max `PKCE_MAX_ACTIVE` per user store).
pub fn issue_pkce_code<D: SqliteDb + ?Sized>(
    store: &D,
    params: &PkceAuthorizeParams,
) -> Result<std::result::Result<String, PkceIssueError>> {
    issue_pkce_code_at(store, params, now_ms())
}

pub fn issue_pkce_code_at<D: SqliteDb + ?Sized>(
    store: &D,
    params: &PkceAuthorizeParams,
    now: i64,
) -> Result<std::result::Result<String, PkceIssueError>> {
    Ok(store.write_sql(|tx| -> rusqlite::Result<_> {
        let mut codes = load_pending_codes(tx)?;
        codes.retain(|c| c.expires_at > now);
        if codes.len() >= PKCE_MAX_ACTIVE {
            save_pending_codes(tx, &codes)?;
            return Ok(Err(PkceIssueError::TooManyPending));
        }
        let raw_code = random_secret();
        codes.push(PkcePendingCode {
            code_hash: sha256_hex(raw_code.as_bytes()),
            code_challenge: params.code_challenge.clone(),
            redirect_uri: params.redirect_uri.clone(),
            client_name: params.client_name.clone(),
            created_at: now,
            expires_at: now + PKCE_TTL_MS,
        });
        save_pending_codes(tx, &codes)?;
        Ok(Ok(raw_code))
    })?)
}

/// Atomically consumes a single-use PKCE code and mints a `pko_` token on valid S256 verifier + redirect match.
/// Wrong verifier / mismatched redirect / expired codes still consume the matched pending code.
pub fn exchange_pkce_code<D: SqliteDb + ?Sized>(
    store: &D,
    code: &str,
    redirect_uri: &str,
    code_verifier: &str,
) -> Result<Option<OwnerTokenIssued>> {
    exchange_pkce_code_at(store, code, redirect_uri, code_verifier, now_ms())
}

pub fn exchange_pkce_code_at<D: SqliteDb + ?Sized>(
    store: &D,
    code: &str,
    redirect_uri: &str,
    code_verifier: &str,
    now: i64,
) -> Result<Option<OwnerTokenIssued>> {
    if code.is_empty() {
        return Ok(None);
    }
    let code_hash = sha256_hex(code.as_bytes());
    let canonical_redirect = validate_loopback_redirect_uri(redirect_uri);
    Ok(store.write_sql(|tx| -> rusqlite::Result<_> {
        let mut codes = load_pending_codes(tx)?;
        let idx = codes
            .iter()
            .position(|c| constant_time_eq(c.code_hash.as_bytes(), code_hash.as_bytes()));
        let matched = idx.map(|i| codes.remove(i));
        codes.retain(|c| c.expires_at > now);
        save_pending_codes(tx, &codes)?;

        let Some(entry) = matched else {
            return Ok(None);
        };
        if entry.expires_at <= now || !validate_pkce_verifier(code_verifier) {
            return Ok(None);
        }
        let Some(canonical_redirect) = canonical_redirect else {
            return Ok(None);
        };
        if entry.redirect_uri != canonical_redirect {
            return Ok(None);
        }
        let derived = base64url_encode(&Sha256::digest(code_verifier.as_bytes()));
        if !constant_time_eq(entry.code_challenge.as_bytes(), derived.as_bytes()) {
            return Ok(None);
        }
        let id = new_device_id();
        let token = generate_owner_token();
        let token_hash = sha256_hex(token.as_bytes());
        tx.execute(
            "INSERT INTO owner_tokens (id, name, token_hash, created_at, last_seen_at, last_ip)
             VALUES (?1, ?2, ?3, ?4, NULL, NULL)",
            params![id, entry.client_name, token_hash, now],
        )?;
        Ok(Some(OwnerTokenIssued {
            id,
            name: entry.client_name,
            token,
        }))
    })?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_names_are_free_text_without_control_characters() {
        for (input, stored) in [
            ("Ana's MacBook Pro", "Ana's MacBook Pro"),
            ("  padded\t", "padded"),
            ("Büro-Rechner 2", "Büro-Rechner 2"),
            ("工作电脑", "工作电脑"),
            ("emoji 💻", "emoji 💻"),
            ("x", "x"),
        ] {
            assert_eq!(device_name(input), Some(stored), "{input:?}");
        }
        let long = "é".repeat(64);
        assert_eq!(device_name(&long), Some(long.as_str()), "64 characters count, not bytes");
        for input in [
            "",
            "   ",
            "a\nb",
            "a\tb",
            "bell\u{7}",
            "del\u{7f}",
            "next\u{85}line",
            "line\u{2028}sep",
            "para\u{2029}sep",
            &"a".repeat(65),
            &"é".repeat(65),
        ] {
            assert_eq!(device_name(input), None, "{input:?}");
        }
        // Whitespace at the ends, U+2028 included, is trimmed before the check.
        assert_eq!(device_name("\u{2028}ok\u{85}"), Some("ok"));
        assert_eq!(device_name(&format!(" {} ", "a".repeat(64))).map(str::len), Some(64));
    }

    #[test]
    fn device_ids_keep_the_old_name_rule() {
        assert!(valid_device_id("laptop") && valid_device_id("a.b_c-D9") && valid_device_id(&"a".repeat(64)));
        for id in ["", "has space", "ümlaut", "a/b", &"a".repeat(65)] {
            assert!(!valid_device_id(id), "{id:?}");
        }
    }

    #[test]
    fn new_device_ids_are_uuid_v4() {
        let ids: std::collections::HashSet<String> = (0..100).map(|_| new_device_id()).collect();
        assert_eq!(ids.len(), 100);
        for id in &ids {
            assert!(valid_device_id(id), "{id}");
            let bytes = id.as_bytes();
            assert_eq!(id.len(), 36);
            assert!([8, 13, 18, 23].iter().all(|&i| bytes[i] == b'-'), "{id}");
            assert!(id.bytes().all(|b| b == b'-' || matches!(b, b'0'..=b'9' | b'a'..=b'f')), "{id}");
            assert_eq!(bytes[14], b'4', "{id}");
            assert!(b"89ab".contains(&bytes[19]), "{id}");
        }
    }

    #[test]
    fn device_keys_are_64_lowercase_hex_characters() {
        let key = "0123456789abcdef".repeat(4);
        assert_eq!(key_hash(&key), Some(sha256_hex(key.as_bytes())));
        for key in [String::new(), "0".repeat(63), "0".repeat(65), key.to_uppercase(), "g".repeat(64)] {
            assert_eq!(key_hash(&key), None, "{key:?}");
        }
    }

    #[test]
    fn owner_token_format_and_loopback_pkce_validation() {
        let tok = generate_owner_token();
        assert_eq!(tok.len(), 47);
        assert!(tok.starts_with("pko_"));
        assert!(valid_owner_token(&tok));
        assert!(!valid_owner_token("pko_short"));
        assert!(!valid_owner_token(&format!("pika_{}", &tok[4..])));
        assert!(!valid_owner_token(&format!("{tok}A")));
        assert!(!valid_owner_token(&format!("pko_{}+", "a".repeat(42))));

        assert_eq!(
            validate_loopback_redirect_uri("http://127.0.0.1:1024/callback").as_deref(),
            Some("http://127.0.0.1:1024/callback")
        );
        assert_eq!(
            validate_loopback_redirect_uri("http://127.0.0.1:65535/callback").as_deref(),
            Some("http://127.0.0.1:65535/callback")
        );
        for bad in [
            "http://localhost:4000/callback",
            "https://127.0.0.1:4000/callback",
            "http://[::1]:4000/callback",
            "http://127.0.0.1:1023/callback",
            "http://127.0.0.1:80/callback",
            "http://127.0.0.1:01024/callback",
            "http://127.0.0.1:65536/callback",
            "http://127.0.0.1/callback",
            "http://user@127.0.0.1:4000/callback",
            "http://127.0.0.1:4000/callback?a=1",
            "http://127.0.0.1:4000/callback#frag",
            "http://127.0.0.1:4000/callback/",
            "http://127.0.0.1:4000/other",
            "http://evil.com/callback",
        ] {
            assert_eq!(validate_loopback_redirect_uri(bad), None, "{bad}");
        }

        let verifier = "a".repeat(43);
        let challenge = base64url_encode(&Sha256::digest(verifier.as_bytes()));
        assert!(validate_pkce_verifier(&verifier));
        assert!(!validate_pkce_verifier(&"a".repeat(42)));
        assert!(!validate_pkce_verifier(&"a".repeat(129)));
        assert!(validate_pkce_challenge(&challenge, "S256"));
        assert!(!validate_pkce_challenge(&challenge, "plain"));
        assert!(!validate_pkce_challenge("short", "S256"));
    }

    #[test]
    fn owner_tokens_crud_touch_and_pkce_single_use_and_expiry() {
        let meta = crate::meta::RusqliteMeta::open_in_memory().unwrap();
        let issued = mint_owner_token(&meta, "Desktop App", 1_000).unwrap();
        assert!(valid_owner_token(&issued.token));

        let found = owner_token_for_bearer(&meta, &issued.token).unwrap().unwrap();
        assert_eq!(found.id, issued.id);
        assert_eq!(found.token_hash, sha256_hex(issued.token.as_bytes()));
        assert!(owner_token_alive(&meta, &issued.id).unwrap());

        assert!(touch_owner_token(&meta, &issued.id, Some("127.0.0.1"), 2_000).unwrap());
        assert!(!touch_owner_token(&meta, &issued.id, Some("127.0.0.2"), 2_000 + TOUCH_INTERVAL_MS - 1).unwrap());
        assert!(touch_owner_token(&meta, &issued.id, Some("127.0.0.2"), 2_000 + TOUCH_INTERVAL_MS).unwrap());

        let listed = list_owner_tokens(&meta).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].last_ip.as_deref(), Some("127.0.0.2"));

        assert!(revoke_owner_token(&meta, &issued.id).unwrap());
        assert!(!owner_token_alive(&meta, &issued.id).unwrap());
        assert!(owner_token_for_bearer(&meta, &issued.token).unwrap().is_none());

        // PKCE cap at 16, expiry, and single-use consumption on mismatch.
        let verifier = "b".repeat(43);
        let challenge = base64url_encode(&Sha256::digest(verifier.as_bytes()));
        let params = PkceAuthorizeParams {
            redirect_uri: "http://127.0.0.1:4321/callback".into(),
            code_challenge: challenge,
            code_challenge_method: "S256".into(),
            state: "st-1".into(),
            client_name: "pika-desktop".into(),
        };
        let mut first_code = None;
        for i in 0..PKCE_MAX_ACTIVE {
            let code = issue_pkce_code_at(&meta, &params, 10_000).unwrap().unwrap();
            if i == 0 {
                first_code = Some(code);
            }
        }
        assert_eq!(issue_pkce_code_at(&meta, &params, 10_000).unwrap(), Err(PkceIssueError::TooManyPending));

        // Wrong verifier consumes first_code so subsequent valid verifier fails.
        let code0 = first_code.unwrap();
        assert!(exchange_pkce_code_at(&meta, &code0, &params.redirect_uri, "wrong", 10_500).unwrap().is_none());
        assert!(exchange_pkce_code_at(&meta, &code0, &params.redirect_uri, &verifier, 10_500).unwrap().is_none());

        // Advancing past 60 s prunes expired codes and allows new issuance.
        let fresh = issue_pkce_code_at(&meta, &params, 10_000 + PKCE_TTL_MS + 1).unwrap().unwrap();
        assert!(exchange_pkce_code_at(&meta, &fresh, &params.redirect_uri, &verifier, 10_000 + PKCE_TTL_MS * 2 + 2).unwrap().is_none());
    }
}
