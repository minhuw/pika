mod common;

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;

use common::{pika_cli, pika_cli_ok};
use pika::meta::RusqliteMeta;
use pika_core::catalog::get_blob_setting;
use pika_core::traits::{Meta, SqlVal};
use pika_core::util::sha256_hex;
use rusqlite::Connection;

fn sha256_file(path: &std::path::Path) -> String {
    sha256_hex(&fs::read(path).expect("read file for sha256"))
}

#[test]
fn pika_migrate_v2_preserves_legacy_data_read_only_and_token_cli_is_removed() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let src_db = tmp.path().join("v26-legacy.sqlite");
    let data_dir = tmp.path().join("v2-data");
    fs::create_dir_all(&data_dir).unwrap();
    let data = data_dir.to_str().unwrap();

    // Build a realistic v26 SQLite database with legacy devices, sessions, streams, memory, and nodes.
    {
        let conn = Connection::open(&src_db).expect("create v26 db");
        conn.execute_batch(
            "CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
             CREATE TABLE streams (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, device TEXT NOT NULL, length INTEGER NOT NULL DEFAULT 0, sealed_len INTEGER NOT NULL DEFAULT 0, line_count INTEGER NOT NULL DEFAULT 0, sealed_seq INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE sessions (sid INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, device TEXT NOT NULL, project TEXT, cwd TEXT, title TEXT, started_at INTEGER, last_at INTEGER NOT NULL DEFAULT 0, entry_count INTEGER NOT NULL DEFAULT 0, turn_count INTEGER NOT NULL DEFAULT 0, models TEXT NOT NULL DEFAULT '[]', input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0);
             CREATE TABLE memory_scopes (key TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE memory_notes (id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL, hook TEXT NOT NULL, body TEXT NOT NULL, provenance TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, device_id TEXT);
             CREATE TABLE nodes (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL);
             INSERT INTO devices VALUES ('legacy-dev-1', 'Old MacBook Pro', 1700000000000);
             INSERT INTO streams (key, kind, device, length, sealed_len, line_count, sealed_seq) VALUES ('session:s-v26-1', 'session', 'legacy-dev-1', 512, 0, 2, 0);
             INSERT INTO sessions (sid, id, device, project, cwd, title, started_at, last_at, entry_count, turn_count) VALUES (1, 's-v26-1', 'legacy-dev-1', 'alpha', '/work/alpha', 'Legacy V26 Session', 1700000000000, 1700000005000, 2, 1);
             INSERT INTO memory_scopes VALUES ('local:alpha@legacy-dev-1', 'local', 'alpha', 1700000000000, 1700000000000);
             INSERT INTO memory_notes VALUES ('n-v26-1', 'local:alpha@legacy-dev-1', 'feedback', 'Keep tests green', 'Keep tests green', 'Always run cargo test.', 'agent', 1, 1700000000000, 1700000000000, 'legacy-dev-1');
             INSERT INTO nodes VALUES ('node-existing', 'Lab Box', 'deadbeef0123456789', 1700000000000);",
        )
        .expect("seed v26 db");
    }

    let hash_before = sha256_file(&src_db);
    let mut perms = fs::metadata(&src_db).unwrap().permissions();
    perms.set_mode(0o444);
    fs::set_permissions(&src_db, perms).unwrap();

    let bin = env!("CARGO_BIN_EXE_pika");

    // 1. Hard-removed `pika token` subcommand fails!
    assert!(!pika_cli(bin, data, &["token", "list"]).status.success(), "`pika token` must be hard-removed in RFC-004");

    // 2. `pika migrate-v2 <v26-sqlite-path>` leaves source byte-for-byte untouched!
    pika_cli_ok(bin, data, &["migrate-v2", src_db.to_str().unwrap()]);
    assert_eq!(hash_before, sha256_file(&src_db), "source v26 sqlite file was modified!");

    let target_db = data_dir.join("users").join("default.sqlite");
    assert!(target_db.exists(), "target user sqlite missing");
    let meta = RusqliteMeta::open(&target_db).expect("open migrated target");

    let (sess_dev, mem_scope, note_scope, legacy_names, node_name) = meta
        .read(|r| {
            let q = |sql: &str| Ok::<_, anyhow::Error>(r.query_opt(sql, &[])?.unwrap().get_str(0)?.to_owned());
            let raw_names = get_blob_setting(r, "legacy_device_names")?.expect("legacy_device_names setting");
            let names: BTreeMap<String, String> = serde_json::from_slice(&raw_names)?;
            Ok((
                q("SELECT device FROM sessions WHERE id = 's-v26-1'")?,
                q("SELECT key FROM memory_scopes WHERE key = 'local:alpha@legacy-dev-1'")?,
                q("SELECT scope_key FROM memory_notes WHERE id = 'n-v26-1'")?,
                names,
                q("SELECT name FROM nodes WHERE id = 'node-existing'")?,
            ))
        })
        .expect("read migrated target");

    assert_eq!((sess_dev.as_str(), mem_scope.as_str(), note_scope.as_str(), node_name.as_str()),
        ("legacy-dev-1", "local:alpha@legacy-dev-1", "local:alpha@legacy-dev-1", "Lab Box"));
    assert_eq!(legacy_names.get("legacy-dev-1").map(String::as_str), Some("Old MacBook Pro"));

    // 3. Adopt legacy-dev-1 onto node-existing via CLI `pika node adopt-device`
    pika_cli_ok(bin, data, &["node", "adopt-device", "node-existing", "legacy-dev-1"]);

    let (rebound_dev, rebound_scope) = meta
        .read(|r| {
            let sd = r.query_opt("SELECT device FROM sessions WHERE id = 's-v26-1'", &[])?.unwrap().get_str(0)?.to_owned();
            let ns = r.query_opt("SELECT scope_key FROM memory_notes WHERE id = 'n-v26-1'", &[])?.unwrap().get_str(0)?.to_owned();
            let count = r.query_opt("SELECT COUNT(*) FROM memory_scopes WHERE key = ?1", &[SqlVal::Text("local:alpha@node-existing".to_owned())])?.unwrap().get_i64(0)?;
            assert_eq!(count, 1);
            Ok((sd, ns))
        })
        .expect("verify adopt-device");
    assert_eq!((rebound_dev.as_str(), rebound_scope.as_str()), ("node-existing", "local:alpha@node-existing"));

    let mut perms_rw = fs::metadata(&src_db).unwrap().permissions();
    perms_rw.set_mode(0o644);
    fs::set_permissions(&src_db, perms_rw).unwrap();
}
