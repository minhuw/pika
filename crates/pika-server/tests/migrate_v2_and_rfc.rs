use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::process::Command;

use pika::meta::RusqliteMeta;
use pika_core::catalog::get_blob_setting;
use pika_core::traits::{Meta, SqlVal};
use pika_core::util::sha256_hex;
use rusqlite::Connection;

fn sha256_file(path: &std::path::Path) -> String {
    let bytes = fs::read(path).expect("read file for sha256");
    sha256_hex(&bytes)
}

#[test]
fn pika_migrate_v2_preserves_legacy_data_read_only_and_token_cli_is_removed() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let src_db = tmp.path().join("v26-legacy.sqlite");
    let data_dir = tmp.path().join("v2-data");
    fs::create_dir_all(&data_dir).unwrap();

    // Build a realistic v26 SQLite database with legacy `devices` table, sessions, streams,
    // `local:<project>@<legacyDeviceId>` memory scopes, memory notes, and an existing node.
    {
        let conn = Connection::open(&src_db).expect("create v26 db");
        conn.execute_batch(
            "CREATE TABLE devices (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE streams (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                key TEXT UNIQUE NOT NULL,
                kind TEXT NOT NULL,
                device TEXT NOT NULL,
                length INTEGER NOT NULL DEFAULT 0,
                sealed_len INTEGER NOT NULL DEFAULT 0,
                line_count INTEGER NOT NULL DEFAULT 0,
                sealed_seq INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE sessions (
                sid INTEGER PRIMARY KEY,
                id TEXT UNIQUE NOT NULL,
                device TEXT NOT NULL,
                project TEXT,
                cwd TEXT,
                title TEXT,
                started_at INTEGER,
                last_at INTEGER NOT NULL DEFAULT 0,
                entry_count INTEGER NOT NULL DEFAULT 0,
                turn_count INTEGER NOT NULL DEFAULT 0,
                models TEXT NOT NULL DEFAULT '[]',
                input INTEGER NOT NULL DEFAULT 0,
                output INTEGER NOT NULL DEFAULT 0,
                cache_read INTEGER NOT NULL DEFAULT 0,
                cache_write INTEGER NOT NULL DEFAULT 0,
                cost REAL NOT NULL DEFAULT 0
            );
            CREATE TABLE memory_scopes (
                key TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                label TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE memory_notes (
                id TEXT PRIMARY KEY,
                scope_key TEXT NOT NULL,
                category TEXT NOT NULL,
                title TEXT NOT NULL,
                hook TEXT NOT NULL,
                body TEXT NOT NULL,
                provenance TEXT NOT NULL,
                revision INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                device_id TEXT
            );
            CREATE TABLE nodes (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                token_hash TEXT UNIQUE NOT NULL,
                created_at INTEGER NOT NULL
            );
            INSERT INTO devices (id, name, created_at)
            VALUES ('legacy-dev-1', 'Old MacBook Pro', 1700000000000);
            INSERT INTO streams (key, kind, device, length, sealed_len, line_count, sealed_seq)
            VALUES ('session:s-v26-1', 'session', 'legacy-dev-1', 512, 0, 2, 0);
            INSERT INTO sessions (sid, id, device, project, cwd, title, started_at, last_at, entry_count, turn_count)
            VALUES (1, 's-v26-1', 'legacy-dev-1', 'alpha', '/work/alpha', 'Legacy V26 Session', 1700000000000, 1700000005000, 2, 1);
            INSERT INTO memory_scopes (key, kind, label, created_at, updated_at)
            VALUES ('local:alpha@legacy-dev-1', 'local', 'alpha', 1700000000000, 1700000000000);
            INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, device_id)
            VALUES ('n-v26-1', 'local:alpha@legacy-dev-1', 'feedback', 'Keep tests green', 'Keep tests green', 'Always run cargo test.', 'agent', 1, 1700000000000, 1700000000000, 'legacy-dev-1');
            INSERT INTO nodes (id, name, token_hash, created_at)
            VALUES ('node-existing', 'Lab Box', 'deadbeef0123456789', 1700000000000);",
        )
        .expect("seed v26 db");
    }

    // Lock source file strictly read-only (0444) AND capture exact SHA-256 before migration.
    let hash_before = sha256_file(&src_db);
    let mut perms = fs::metadata(&src_db).unwrap().permissions();
    perms.set_mode(0o444);
    fs::set_permissions(&src_db, perms).unwrap();

    let bin = env!("CARGO_BIN_EXE_pika");

    // 1. Verify hard-removed `pika token` subcommand fails!
    let tok_out = Command::new(bin)
        .args(["--data-dir", data_dir.to_str().unwrap(), "token", "list"])
        .output()
        .expect("run pika token");
    assert!(
        !tok_out.status.success(),
        "`pika token` must be hard-removed in RFC-004"
    );

    // 2. Run `pika migrate-v2 <v26-sqlite-path>`
    let out = Command::new(bin)
        .args([
            "--data-dir",
            data_dir.to_str().unwrap(),
            "migrate-v2",
            src_db.to_str().unwrap(),
        ])
        .output()
        .expect("run pika migrate-v2");
    assert!(
        out.status.success(),
        "migrate-v2 failed: stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );

    // Source file MUST be byte-for-byte untouched!
    let hash_after = sha256_file(&src_db);
    assert_eq!(hash_before, hash_after, "source v26 sqlite file was modified!");

    // Verify target user SQLite preserved sessions.device, legacy device_name, memory scopes, and nodes!
    let target_db = data_dir.join("users").join("default.sqlite");
    assert!(target_db.exists(), "target user sqlite missing");
    let meta = RusqliteMeta::open(&target_db).expect("open migrated target");

    let (sess_dev, mem_scope, note_scope, legacy_names, node_name) = meta
        .read(|r| {
            let sd = r
                .query_opt("SELECT device FROM sessions WHERE id = 's-v26-1'", &[])?
                .expect("migrated session")
                .get_str(0)?
                .to_owned();
            let ms = r
                .query_opt(
                    "SELECT key FROM memory_scopes WHERE key = 'local:alpha@legacy-dev-1'",
                    &[],
                )?
                .expect("migrated local memory scope")
                .get_str(0)?
                .to_owned();
            let ns = r
                .query_opt("SELECT scope_key FROM memory_notes WHERE id = 'n-v26-1'", &[])?
                .expect("migrated memory note")
                .get_str(0)?
                .to_owned();
            let raw_names = get_blob_setting(r, "legacy_device_names")?
                .expect("legacy_device_names setting");
            let names: BTreeMap<String, String> = serde_json::from_slice(&raw_names)?;
            let nn = r
                .query_opt("SELECT name FROM nodes WHERE id = 'node-existing'", &[])?
                .expect("migrated node")
                .get_str(0)?
                .to_owned();
            Ok((sd, ms, ns, names, nn))
        })
        .expect("read migrated target");

    assert_eq!(sess_dev, "legacy-dev-1");
    assert_eq!(mem_scope, "local:alpha@legacy-dev-1");
    assert_eq!(note_scope, "local:alpha@legacy-dev-1");
    assert_eq!(
        legacy_names.get("legacy-dev-1").map(String::as_str),
        Some("Old MacBook Pro")
    );
    assert_eq!(node_name, "Lab Box");

    // 3. Adopt legacy-dev-1 onto node-existing via CLI `pika node adopt-device`
    let adopt_out = Command::new(bin)
        .args([
            "--data-dir",
            data_dir.to_str().unwrap(),
            "node",
            "adopt-device",
            "node-existing",
            "legacy-dev-1",
        ])
        .output()
        .expect("run pika node adopt-device");
    assert!(
        adopt_out.status.success(),
        "adopt-device failed: {}",
        String::from_utf8_lossy(&adopt_out.stderr)
    );

    let (rebound_dev, rebound_scope) = meta
        .read(|r| {
            let sd = r
                .query_opt("SELECT device FROM sessions WHERE id = 's-v26-1'", &[])?
                .unwrap()
                .get_str(0)?
                .to_owned();
            let ns = r
                .query_opt("SELECT scope_key FROM memory_notes WHERE id = 'n-v26-1'", &[])?
                .unwrap()
                .get_str(0)?
                .to_owned();
            let count = r
                .query_opt(
                    "SELECT COUNT(*) FROM memory_scopes WHERE key = ?1",
                    &[SqlVal::Text("local:alpha@node-existing".to_owned())],
                )?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(count, 1);
            Ok((sd, ns))
        })
        .expect("verify adopt-device");
    assert_eq!(rebound_dev, "node-existing");
    assert_eq!(rebound_scope, "local:alpha@node-existing");

    // Restore write permission so tempdir cleanup succeeds cleanly
    let mut perms_rw = fs::metadata(&src_db).unwrap().permissions();
    perms_rw.set_mode(0o644);
    fs::set_permissions(&src_db, perms_rw).unwrap();
}
