//! Vault write contracts of the native server: parallel writes to one record all take effect and
//! raise its revision once each, a refused write changes nothing, and opening a legacy DB eagerly
//! runs Migration 5 (`migration:vault_providers_v1`).

mod common;

use std::collections::BTreeMap;
use std::sync::{Arc, Barrier};

use common::test_config;
use pika::ServerRuntime;
use pika::meta::RusqliteMeta;
use pika::runtime::SystemClock;
use pika::users::UserHandle;
use pika_backend::auth::WorkerConfig;
use pika_backend::vault::{
    PROVIDERS_NODE_STATUS_KEY, PROVIDERS_RECORD_KEY, VaultError, ack_node_providers_sync,
    delete_cloud_mcp, delete_cloud_providers, delete_magpie_settings, delete_providers_settings,
    encrypt_secret, get_node_providers_snapshot, put_cloud_mcp, put_cloud_providers,
    put_magpie_settings, put_providers_settings, resolve_cloud_direct_providers,
    resolve_cloud_mcp_servers, resolve_magpie_cloud_credentials,
};
use pika_core::catalog::{SETTING_MIGRATION_VAULT_PROVIDERS_V1, get_u64_setting};
use pika_core::traits::{Meta, SqlVal};
use serde_json::{Value, json};
use tempfile::TempDir;

const UID: &str = "default";
const PROVIDERS: &str = PROVIDERS_RECORD_KEY;
const NODE_STATUS: &str = PROVIDERS_NODE_STATUS_KEY;
const MCP: &str = "vault:cloud_mcp";
const CLOUD_RECORDS: [&str; 2] = [PROVIDERS, MCP];

const OLD_URL: &str = "https://old.example.com";
const NEW_URL: &str = "https://new.example.com";

fn key(name: &str) -> String {
    ["vault", "test", "value", name].join("-")
}

#[derive(Debug, Clone)]
enum Write {
    Magpie(Value),
    DeleteMagpie,
    Ack(&'static str, Value),
    UnifiedProviders(Value),
    DeleteAllProviders,
    CloudProviders(Value),
    DeleteCloudProviders,
    Mcp(Value),
    DeleteMcp,
}

impl Write {
    fn run(&self, v: &Vault) -> Result<Value, VaultError> {
        fn req<T: serde::de::DeserializeOwned>(body: &Value) -> T {
            serde_json::from_value(body.clone()).unwrap()
        }
        fn record<T: serde::Serialize>((record, _): (T, Value)) -> Value {
            serde_json::to_value(record).unwrap()
        }
        let (meta, clock, ws, cfg) = (v.store(), &SystemClock, v.user.ws.as_ref(), &v.cfg);
        match self {
            Self::Magpie(b) => put_magpie_settings(meta, clock, ws, cfg, UID, req(b)).map(record),
            Self::DeleteMagpie => delete_magpie_settings(meta, clock, ws, cfg, UID).map(record),
            Self::Ack(node, b) => {
                ack_node_providers_sync(meta, clock, ws, UID, node, req(b)).map(|()| Value::Null)
            }
            Self::UnifiedProviders(b) => {
                put_providers_settings(meta, clock, ws, cfg, UID, req(b)).map(record)
            }
            Self::DeleteAllProviders => {
                delete_providers_settings(meta, clock, ws, cfg, UID).map(record)
            }
            Self::CloudProviders(b) => {
                put_cloud_providers(meta, clock, cfg, UID, req(b)).map(record)
            }
            Self::DeleteCloudProviders => {
                delete_cloud_providers(meta, clock, cfg, UID).map(record)
            }
            Self::Mcp(b) => put_cloud_mcp(meta, clock, cfg, UID, req(b)),
            Self::DeleteMcp => delete_cloud_mcp(meta, clock, cfg),
        }
    }
}

fn put_entry(record: &str, id: &str, api_key: Option<&str>) -> Write {
    match record {
        PROVIDERS => Write::CloudProviders(json!({
            "providers": [{ "id": id, "baseUrl": OLD_URL, "apiKey": api_key }],
        })),
        MCP => Write::Mcp(json!({
            "servers": [{ "id": id, "url": OLD_URL, "apiKey": api_key }],
        })),
        other => panic!("not a cloud list record: {other}"),
    }
}

fn delete_all(record: &str) -> Write {
    match record {
        PROVIDERS => Write::DeleteCloudProviders,
        MCP => Write::DeleteMcp,
        other => panic!("not a cloud record: {other}"),
    }
}

struct Vault {
    user: Arc<UserHandle>,
    cfg: WorkerConfig,
    _rt: ServerRuntime,
    _dir: TempDir,
}

impl Vault {
    fn open() -> Self {
        let dir = TempDir::new().unwrap();
        let rt = ServerRuntime::open(test_config(&dir)).unwrap();
        let state = rt.app_state();
        Self {
            cfg: state.backend_config.as_ref().clone(),
            user: rt.users.get_or_open(UID).unwrap(),
            _rt: rt,
            _dir: dir,
        }
    }

    fn store(&self) -> &RusqliteMeta {
        &self.user.meta
    }

    fn write(&self, write: &Write) {
        write.run(self).unwrap();
    }

    fn rows(&self) -> BTreeMap<String, String> {
        self.store()
            .with_reader(|conn| {
                let mut stmt =
                    conn.prepare("SELECT key, value FROM settings WHERE key LIKE 'vault:%'")?;
                let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
                Ok(rows.collect::<Result<_, _>>()?)
            })
            .unwrap()
    }

    fn record(&self, record: &str) -> Value {
        serde_json::from_str(&self.rows()[record]).unwrap()
    }

    fn magpie(&self) -> Value {
        let snap = get_node_providers_snapshot(
            self.store(),
            &SystemClock,
            self.user.ws.as_ref(),
            &self.cfg,
            UID,
            "node",
        )
        .unwrap();
        let magpie = snap["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["providerId"] == "magpie");
        json!([
            snap["snapshotRev"],
            magpie.and_then(|m| m.get("baseUrl")).cloned().unwrap_or(Value::Null),
            magpie.and_then(|m| m.get("apiKey")).cloned().unwrap_or(Value::Null),
        ])
    }

    fn entries(&self, record: &str) -> Vec<(String, Option<String>)> {
        let (store, cfg) = (self.store(), &self.cfg);
        match record {
            PROVIDERS => resolve_cloud_direct_providers(store, cfg, UID, None)
                .unwrap()
                .into_iter()
                .map(|p| (p.id, Some(p.api_key)))
                .collect(),
            MCP => resolve_cloud_mcp_servers(store, cfg, UID)
                .unwrap()
                .into_iter()
                .map(|s| (s.id, s.api_key))
                .collect(),
            other => panic!("not a cloud record: {other}"),
        }
    }

    fn parallel(&self, a: &Write, b: &Write) -> [Result<Value, VaultError>; 2] {
        let start = Barrier::new(2);
        std::thread::scope(|s| {
            let t1 = s.spawn(|| {
                start.wait();
                a.run(self)
            });
            let t2 = s.spawn(|| {
                start.wait();
                b.run(self)
            });
            [t1.join().unwrap(), t2.join().unwrap()]
        })
    }
}

#[test]
fn audit_24_parallel_writes_in_any_order_are_all_counted() {
    const THREADS: usize = 8;
    const ROUNDS: usize = 5;
    let nodes = ["n0", "n1", "n2", "n3", "n4", "n5", "n6", "n7"];
    let v = Vault::open();
    let start = Barrier::new(THREADS);
    std::thread::scope(|s| {
        for node in nodes {
            let (v, start) = (&v, &start);
            s.spawn(move || {
                start.wait();
                for round in 0..ROUNDS {
                    v.write(&Write::Ack(
                        node,
                        json!({ "tenantId": UID, "pairingGen": 1, "snapshotRev": round }),
                    ));
                    v.write(&Write::Magpie(json!({ "baseUrl": OLD_URL })));
                    v.write(&put_entry(PROVIDERS, node, Some(&key(node))));
                    v.write(&put_entry(MCP, node, None));
                }
            });
        }
    });
    // Both Magpie and CloudProviders serialize onto the single unified `vault:providers` record.
    assert_eq!(v.record(PROVIDERS)["revision"], 2 * THREADS * ROUNDS);
    assert_eq!(v.record(MCP)["revision"], THREADS * ROUNDS);
    let statuses = v.record(NODE_STATUS);
    assert_eq!(statuses.as_object().unwrap().keys().collect::<Vec<_>>(), nodes);
    assert!(
        statuses
            .as_object()
            .unwrap()
            .values()
            .all(|st| st["snapshotRev"] == ROUNDS - 1)
    );
    // Zero legacy vault keys written!
    let rows = v.rows();
    assert!(!rows.contains_key("vault:magpie"));
    assert!(!rows.contains_key("vault:magpie_cloud"));
    assert!(!rows.contains_key("vault:cloud_providers"));
    assert!(!rows.contains_key("vault:magpie:node_status"));
}

#[test]
fn audit_24_parallel_magpie_url_and_key_both_persist() {
    let v = Vault::open();
    v.write(&Write::Magpie(json!({ "baseUrl": OLD_URL, "apiKey": key("old") })));
    let start = Barrier::new(2);
    std::thread::scope(|s| {
        let (v, start) = (&v, &start);
        s.spawn(move || {
            start.wait();
            v.write(&Write::Magpie(json!({ "baseUrl": NEW_URL })));
        });
        s.spawn(move || {
            start.wait();
            v.write(&Write::Magpie(json!({ "apiKey": key("new") })));
        });
    });
    assert_eq!(v.magpie(), json!([3, NEW_URL, key("new")]));
    let creds = resolve_magpie_cloud_credentials(v.store(), &v.cfg, UID).unwrap();
    assert_eq!(creds.base_url, NEW_URL);
    assert_eq!(creds.api_key, key("new"));
}

#[test]
fn audit_24_a_cleared_magpie_key_does_not_come_back() {
    let v = Vault::open();
    v.write(&Write::Magpie(json!({ "baseUrl": OLD_URL, "apiKey": key("old") })));
    let [r1, r2] = v.parallel(
        &Write::Magpie(json!({ "clearApiKey": true })),
        &Write::Magpie(json!({ "baseUrl": NEW_URL })),
    );
    r1.unwrap();
    r2.unwrap();
    assert_eq!(v.magpie(), json!([3, NEW_URL, null]));
    let record = v.record(PROVIDERS);
    let magpie = record["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "magpie")
        .unwrap();
    assert!(magpie.get("encryptedApiKey").is_none() && magpie.get("keyHint").is_none());
}

#[test]
fn audit_24_a_magpie_delete_and_a_put_both_take_effect() {
    let v = Vault::open();
    v.write(&Write::Magpie(json!({ "baseUrl": OLD_URL, "apiKey": key("old") })));
    let [r1, r2] = v.parallel(&Write::DeleteMagpie, &Write::Magpie(json!({ "baseUrl": NEW_URL })));
    r1.unwrap();
    r2.unwrap();
    let magpie = v.magpie();
    assert_eq!(magpie[0], 3);
    assert_eq!(magpie[2], Value::Null);
    let has_magpie = v.record(PROVIDERS)["providers"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["id"] == "magpie");
    assert_eq!(magpie[1], if has_magpie { json!(NEW_URL) } else { Value::Null });
}

#[test]
fn audit_24_a_deleted_cloud_key_does_not_come_back() {
    for record in CLOUD_RECORDS {
        let v = Vault::open();
        v.write(&put_entry(record, "p", Some(&key("old"))));
        let [del, put] = v.parallel(&delete_all(record), &put_entry(record, "p", None));
        del.unwrap();
        let entries = v.entries(record);
        match (record, put) {
            (MCP, Ok(_)) => {
                assert_eq!(v.record(record)["revision"], 3);
                assert!(entries.is_empty() || entries == [("p".to_owned(), None)], "{entries:?}");
            }
            (_, Ok(_)) => {
                assert_eq!(v.record(record)["revision"], 3, "{record}");
                assert!(entries.is_empty(), "{record}: {entries:?}");
            }
            (_, Err(err)) => {
                assert_eq!(
                    (err.status, err.code),
                    (400, "api_key_required_on_origin_change"),
                    "{record}"
                );
                assert_eq!(v.record(record)["revision"], 2, "{record}");
                assert!(entries.is_empty(), "{record}: {entries:?}");
            }
        }
    }
}

#[test]
fn audit_24_a_cloud_write_without_a_key_keeps_the_stored_one() {
    let new = key("new");
    for record in CLOUD_RECORDS {
        let v = Vault::open();
        v.write(&put_entry(record, "p", Some(&key("old"))));
        let [r1, r2] = v.parallel(&put_entry(record, "p", Some(&new)), &put_entry(record, "p", None));
        r1.unwrap();
        r2.unwrap();
        assert_eq!(v.record(record)["revision"], 3, "{record}");
        let entries = v.entries(record);
        assert_eq!(entries.len(), 1, "{record}");
        assert_eq!(entries[0].1.as_ref(), Some(&new), "{record}");
    }
}

#[test]
fn audit_24_unified_providers_delete_and_refused_write_rollback() {
    let v = Vault::open();
    v.write(&Write::UnifiedProviders(json!({
        "providers": [
            { "id": "magpie", "baseUrl": OLD_URL, "apiKey": key("old") },
            { "id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": key("oa") },
        ]
    })));
    let before = v.rows();
    let err = Write::Magpie(json!({ "baseUrl": "ftp://example.com" }))
        .run(&v)
        .unwrap_err();
    assert_eq!((err.status, err.code), (400, "invalid_base_url"));
    assert_eq!(v.rows(), before);

    v.write(&Write::DeleteAllProviders);
    assert_eq!(v.record(PROVIDERS)["revision"], 2);
    assert!(v.record(PROVIDERS)["providers"].as_array().unwrap().is_empty());
}

#[test]
fn audit_24_native_server_open_meta_eagerly_runs_migration_5() {
    let dir = TempDir::new().unwrap();
    let cfg = test_config(&dir);
    let vault_key = cfg.vault_key.clone().expect("test_config populates vault_key");
    let db_path = dir.path().join("users").join(format!("{UID}.sqlite"));
    std::fs::create_dir_all(db_path.parent().unwrap()).unwrap();

    // Seed a pre-0.11.0 SQLite DB containing legacy `vault:magpie` + `vault:cloud_providers`.
    {
        let meta = RusqliteMeta::open(&db_path).unwrap();
        let magpie_ct = encrypt_secret(&vault_key, UID, "magpie", b"sk-legacy-lan-1").unwrap();
        let direct_ct =
            encrypt_secret(&vault_key, UID, "cloud_providers", b"sk-legacy-dir-2").unwrap();
        meta.tx(|tx| {
            tx.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                &[
                    SqlVal::Text("vault:magpie".to_owned()),
                    SqlVal::Text(
                        json!({
                            "version": 1,
                            "revision": 6,
                            "cleared": false,
                            "baseUrl": "https://magpie.example.com",
                            "encryptedApiKey": magpie_ct,
                            "keyHint": "••••an-1",
                            "updatedAt": 1000
                        })
                        .to_string(),
                    ),
                ],
            )?;
            tx.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                &[
                    SqlVal::Text("vault:cloud_providers".to_owned()),
                    SqlVal::Text(
                        json!({
                            "version": 1,
                            "revision": 3,
                            "providers": [{
                                "id": "openai",
                                "api": "openai-completions",
                                "baseUrl": "https://api.openai.com/v1",
                                "encryptedApiKey": direct_ct,
                                "keyHint": "••••ir-2",
                                "enabled": true,
                                "updatedAt": 1000
                            }],
                            "updatedAt": 1000
                        })
                        .to_string(),
                    ),
                ],
            )?;
            Ok(())
        })
        .unwrap();
    }

    // Opening via ServerRuntime -> UserRegistry::open_meta runs Migration 5 eagerly!
    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open(UID).unwrap();
    let marker = user
        .meta
        .read(|r| get_u64_setting(r, SETTING_MIGRATION_VAULT_PROVIDERS_V1))
        .unwrap();
    assert_eq!(marker, Some(1));
    assert_eq!(
        pika_backend::vault::current_providers_snapshot_rev(user.meta.as_ref()).unwrap(),
        6
    );
    let creds =
        resolve_magpie_cloud_credentials(user.meta.as_ref(), &rt.app_state().backend_config, UID)
            .unwrap();
    assert_eq!(creds.api_key, "sk-legacy-lan-1");
    let direct = resolve_cloud_direct_providers(
        user.meta.as_ref(),
        &rt.app_state().backend_config,
        UID,
        None,
    )
    .unwrap();
    assert_eq!(direct.len(), 1);
    assert_eq!(direct[0].api_key, "sk-legacy-dir-2");
}

#[test]
fn audit_24_native_server_migration_5_preserves_same_url_distinct_keys_and_emits_kind() {
    let dir = TempDir::new().unwrap();
    let cfg = test_config(&dir);
    let vault_key = cfg.vault_key.clone().expect("test_config populates vault_key");
    let db_path = dir.path().join("users").join(format!("{UID}.sqlite"));
    std::fs::create_dir_all(db_path.parent().unwrap()).unwrap();

    // Seed pre-0.11.0 SQLite DB where legacy `vault:magpie` and `vault:magpie_cloud` share the
    // exact same normalized URL (`https://magpie.example.com`) with distinct API keys.
    {
        let meta = RusqliteMeta::open(&db_path).unwrap();
        let node_ct = encrypt_secret(&vault_key, UID, "magpie", b"sk-node-only-key").unwrap();
        let cloud_ct =
            encrypt_secret(&vault_key, UID, "magpie_cloud", b"sk-cloud-only-key").unwrap();
        meta.tx(|tx| {
            tx.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                &[
                    SqlVal::Text("vault:magpie".to_owned()),
                    SqlVal::Text(
                        json!({
                            "version": 1,
                            "revision": 4,
                            "cleared": false,
                            "baseUrl": "https://magpie.example.com/v1/",
                            "encryptedApiKey": node_ct,
                            "keyHint": "••••-key",
                            "updatedAt": 1000
                        })
                        .to_string(),
                    ),
                ],
            )?;
            tx.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                &[
                    SqlVal::Text("vault:magpie_cloud".to_owned()),
                    SqlVal::Text(
                        json!({
                            "version": 1,
                            "revision": 2,
                            "baseUrl": "https://magpie.example.com",
                            "encryptedApiKey": cloud_ct,
                            "keyHint": "••••-key",
                            "updatedAt": 1100
                        })
                        .to_string(),
                    ),
                ],
            )?;
            Ok(())
        })
        .unwrap();
    }

    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open(UID).unwrap();
    let backend_cfg = &rt.app_state().backend_config;

    // Cloud resolves canonical `"magpie"` with Cloud key.
    let creds = resolve_magpie_cloud_credentials(user.meta.as_ref(), backend_cfg, UID).unwrap();
    assert_eq!(creds.base_url, "https://magpie.example.com");
    assert_eq!(creds.api_key, "sk-cloud-only-key");

    // Node snapshot preserves BOTH `"magpie"` and `"magpie-local"` with `"kind": "magpie"`.
    let snap = get_node_providers_snapshot(
        user.meta.as_ref(),
        &SystemClock,
        user.ws.as_ref(),
        backend_cfg,
        UID,
        "node-1",
    )
    .unwrap();
    let provs = snap["providers"].as_array().unwrap();
    assert_eq!(provs.len(), 2);
    assert_eq!(provs[0]["providerId"], "magpie");
    assert_eq!(provs[0]["kind"], "magpie");
    assert_eq!(provs[0]["baseUrl"], "https://magpie.example.com");
    assert_eq!(provs[0]["apiKey"], "sk-cloud-only-key");
    assert_eq!(provs[1]["providerId"], "magpie-local");
    assert_eq!(provs[1]["kind"], "magpie");
    assert_eq!(provs[1]["baseUrl"], "https://magpie.example.com");
    assert_eq!(provs[1]["apiKey"], "sk-node-only-key");
}
