//! RFC-008 Phase 1 core storage, schema, fold, collision-free `project_key`,
//! fail-closed publishing migration, `session-link`-only deletion closure, and GC tests.

mod common;

use std::collections::BTreeSet;

use serde_json::json;

use common::{
    CoreHarness, RusqliteMeta, empty_prices, hdr_line, session_link_line, stream_batch,
};
use pika_core::catalog::{self, NON_DERIVED_TABLES, REINDEX_CLEAR_TABLES};
use pika_core::gc::{
    ARCHIVED_PROJECT_ROOM_TTL_MS, delete_project_by_key_tx, plan_project_by_key, sweep_gc,
};
use pika_core::memory_search::load_memory_search_inputs;
use pika_core::traits::{Clock, Meta, SqlVal};
use pika_core::util;

const TS0: &str = "2026-06-01T10:00:00Z";

fn rfc_harness() -> CoreHarness {
    CoreHarness::new().with_uid_device("u1", "node-1")
}

fn user_msg(id: &str, text: &str) -> String {
    json!({
        "type": "message",
        "id": id,
        "timestamp": "2026-06-01T10:00:01Z",
        "message": { "role": "user", "content": text }
    })
    .to_string()
}

fn sbatch(id: &str, lines: Vec<String>, meta: Option<serde_json::Value>) -> pika_core::ingest::StreamBatch {
    stream_batch(&format!("session:{id}"), 0, lines, meta)
}

#[test]
fn non_derived_manifest_covers_rfc008_tables_and_is_disjoint_from_reindex_clear() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let non_derived: BTreeSet<&str> = NON_DERIVED_TABLES.iter().copied().collect();
    let derived: BTreeSet<&str> = REINDEX_CLEAR_TABLES.iter().copied().collect();

    for required in [
        "workspaces",
        "node_agents",
        "projects",
        "project_repos",
        "pkce_codes",
        "rate_limits",
        "relay_presence",
        "bots",
        "bot_slugs",
        "bot_projects",
        "bot_automations",
        "bot_schedule_claims",
        "bot_webhooks",
        "bot_webhook_outbox",
        "bot_budget_ledger",
        "bot_usage_sources",
        "cloud_abort_outbox",
        "bot_node_epoch_acks",
        "waits",
        "revoked_node_tokens",
        "attention_items",
        "attention_closed",
    ] {
        assert!(non_derived.contains(required), "missing {required} from NON_DERIVED_TABLES");
        assert!(!derived.contains(required), "{required} must not be in REINDEX_CLEAR_TABLES");
    }

    let overlap: Vec<&&str> = non_derived.intersection(&derived).collect();
    assert!(overlap.is_empty(), "tables in both manifests: {overlap:?}");

    let actual_tables: BTreeSet<String> = meta
        .read(|tx| {
            let rows = tx.query(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
                &[],
            )?;
            Ok(rows.into_iter().map(|r| r.get_str(0).unwrap().to_owned()).collect())
        })
        .unwrap();
    let raw_storage: BTreeSet<&str> = [
        "streams",
        "tail_chunks",
        "segments",
        "object_intents",
        "retired_objects",
    ]
    .into_iter()
    .collect();
    for table in &actual_tables {
        assert!(
            non_derived.contains(table.as_str())
                || derived.contains(table.as_str())
                || raw_storage.contains(table.as_str()),
            "table `{table}` is missing from NON_DERIVED_TABLES, REINDEX_CLEAR_TABLES, and raw storage"
        );
    }
}

#[tokio::test]
async fn same_node_local_dirs_get_distinct_project_keys_and_isolated_delete() {
    let h = rfc_harness();
    let prices = empty_prices();
    let (root_a, root_b) = ("/work/client-a/api", "/work/client-b/api");
    let expected_key_a = util::local_project_key("node-1", root_a);
    let expected_key_b = util::local_project_key("node-1", root_b);
    assert_ne!(expected_key_a, expected_key_b);
    assert!(expected_key_a.starts_with("local:node-1:"));
    assert!(expected_key_b.starts_with("local:node-1:"));

    h.ingest_streams(
        &prices,
        vec![
            sbatch("sess-a", vec![hdr_line("sess-a", root_a, None, TS0), user_msg("m1", "a")], None),
            sbatch("sess-b", vec![hdr_line("sess-b", root_b, None, TS0), user_msg("m2", "b")], None),
        ],
    )
    .await;

    h.meta
        .tx(|tx| {
            for (idx, (pk, run_id)) in [(&expected_key_a, "run-a"), (&expected_key_b, "run-b")]
                .into_iter()
                .enumerate()
            {
                tx.execute(
                    "INSERT INTO herder_runs (rid, run_id, node_id, repo, project_key, status) VALUES (?1, ?2, 'node-1', 'api', ?3, 'done')",
                    &[SqlVal::Int((idx + 1) as i64), SqlVal::Text(run_id.into()), SqlVal::Text(pk.clone())],
                )?;
                tx.execute(
                    "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES (?1, 'project', 'api', 1, 1)",
                    &[SqlVal::Text(pk.clone())],
                )?;
                tx.execute(
                    "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, node_id) \
                     VALUES (?1, ?2, 'fact', 't', 'h', 'body', 'agent', 1, 1, 1, '[]', 'node-1')",
                    &[SqlVal::Text(format!("note-{idx}")), SqlVal::Text(pk.clone())],
                )?;
            }
            Ok(())
        })
        .unwrap();

    h.meta
        .read(|tx| {
            for (sid, key) in [("sess-a", &expected_key_a), ("sess-b", &expected_key_b)] {
                let row = tx
                    .query_opt("SELECT kind, project, project_key FROM sessions WHERE id = ?1", &[SqlVal::Text(sid.into())])?
                    .unwrap();
                assert_eq!(row.get_str(0)?, "agent");
                assert_eq!(row.get_opt_str(1)?, Some("api"));
                assert_eq!(row.get_opt_str(2)?, Some(key.as_str()));
            }
            Ok(())
        })
        .unwrap();

    let outcome = h
        .meta
        .tx(|tx| Ok(delete_project_by_key_tx(tx, &h.cfg, "u1", &expected_key_a, h.clock.now_ms())?))
        .unwrap()
        .expect("deleted client-a");
    assert_eq!(outcome.deleted_sessions, 1);
    assert_eq!(outcome.deleted_herder_runs, 1);

    for (sql, params, expect_some) in [
        ("SELECT 1 FROM sessions WHERE id = 'sess-a'", vec![], false),
        ("SELECT 1 FROM sessions WHERE id = 'sess-b'", vec![], true),
        ("SELECT 1 FROM herder_runs WHERE run_id = 'run-a'", vec![], false),
        ("SELECT 1 FROM herder_runs WHERE run_id = 'run-b'", vec![], true),
        ("SELECT 1 FROM memory_scopes WHERE key = ?1", vec![SqlVal::Text(expected_key_a)], false),
        ("SELECT 1 FROM memory_scopes WHERE key = ?1", vec![SqlVal::Text(expected_key_b)], true),
        ("SELECT 1 FROM memory_notes WHERE id = 'note-1'", vec![], true),
    ] {
        assert_eq!(h.meta.exists(sql, &params), expect_some, "mismatch for {sql}");
    }
}

#[tokio::test]
async fn session_link_only_cascade_cross_project_children_and_late_orphan_parity() {
    let h = rfc_harness();
    let prices = empty_prices();
    let meta_alpha = Some(json!({ "repository": "https://github.com/org/alpha.git" }));
    let meta_beta = Some(json!({ "repository": "https://github.com/org/beta.git" }));
    let link_ts = "2026-06-01T10:00:00.500Z";

    h.ingest_streams(
        &prices,
        vec![
            sbatch("sess-root-a", vec![hdr_line("sess-root-a", "/work/alpha", None, TS0), user_msg("m1", "root alpha")], meta_alpha.clone()),
            sbatch(
                "sess-sub-b",
                vec![
                    hdr_line("sess-sub-b", "/work/beta", None, TS0),
                    session_link_line("l1", "sess-root-a", "researcher", link_ts),
                    user_msg("m2", "subagent in beta"),
                ],
                meta_beta.clone(),
            ),
            sbatch(
                "sess-sub-b2",
                vec![
                    hdr_line("sess-sub-b2", "/work/alpha", None, TS0),
                    session_link_line("l2", "sess-sub-b", "reviewer", link_ts),
                    user_msg("m3", "grandchild"),
                ],
                meta_alpha.clone(),
            ),
            sbatch(
                "sess-fork-f",
                vec![
                    hdr_line("sess-fork-f", "/work/beta", Some("/home/u/.pi/sessions/sess-root-a.jsonl"), TS0),
                    user_msg("m4", "independent fork"),
                ],
                meta_beta.clone(),
            ),
        ],
    )
    .await;

    h.meta
        .read(|tx| {
            for (sid, expected_child) in [
                ("sess-root-a", false),
                ("sess-sub-b", true),
                ("sess-sub-b2", true),
                ("sess-fork-f", false),
            ] {
                let row = tx
                    .query_opt("SELECT is_child_link FROM sessions WHERE id = ?1", &[SqlVal::Text(sid.into())])?
                    .unwrap();
                assert_eq!(row.get_bool(0)?, expected_child, "is_child_link mismatch for {sid}");
            }

            let plan_a = plan_project_by_key(tx, "repo:https://github.com/org/alpha")?;
            assert!(plan_a.sessions.contains("sess-root-a"));
            assert!(plan_a.sessions.contains("sess-sub-b"));
            assert!(plan_a.sessions.contains("sess-sub-b2"));
            assert!(!plan_a.sessions.contains("sess-fork-f"));
            assert_eq!(plan_a.cross_project_children.len(), 1);
            let child = &plan_a.cross_project_children[0];
            assert_eq!(child.session_id, "sess-sub-b");
            assert_eq!(child.project_key.as_deref(), Some("repo:https://github.com/org/beta"));
            assert_eq!(child.project_name.as_deref(), Some("beta"));
            assert_eq!(child.agent_type.as_deref(), Some("researcher"));

            let plan_b = plan_project_by_key(tx, "repo:https://github.com/org/beta")?;
            assert!(plan_b.sessions.contains("sess-fork-f"));
            assert!(!plan_b.sessions.contains("sess-sub-b"));
            Ok(())
        })
        .unwrap();

    let outcome = h
        .meta
        .tx(|tx| Ok(delete_project_by_key_tx(tx, &h.cfg, "u1", "repo:https://github.com/org/alpha", h.clock.now_ms())?))
        .unwrap()
        .unwrap();
    assert_eq!(outcome.deleted_sessions, 3);

    for (sid, exists) in [
        ("sess-root-a", false),
        ("sess-sub-b", false),
        ("sess-sub-b2", false),
        ("sess-fork-f", true),
    ] {
        assert_eq!(
            h.meta.exists("SELECT 1 FROM sessions WHERE id = ?1", &[SqlVal::Text(sid.into())]),
            exists
        );
    }

    // Late-arrival ingest parity (RFC-008 §4.1.3)
    h.ingest_streams(
        &prices,
        vec![
            sbatch(
                "sess-late-sub",
                vec![
                    hdr_line("sess-late-sub", "/work/alpha", None, TS0),
                    session_link_line("l3", "sess-root-a", "worker", link_ts),
                    user_msg("m5", "late subagent"),
                ],
                meta_alpha,
            ),
            sbatch(
                "sess-late-fork",
                vec![
                    hdr_line("sess-late-fork", "/work/beta", Some("/home/u/.pi/sessions/sess-root-a.jsonl"), TS0),
                    user_msg("m6", "late plain fork"),
                ],
                meta_beta,
            ),
        ],
    )
    .await;

    assert!(
        !h.meta.exists("SELECT 1 FROM sessions WHERE id = 'sess-late-sub'", &[]),
        "late session-link child of tombstoned parent must be auto-deleted"
    );
    assert!(
        h.meta.exists("SELECT 1 FROM sessions WHERE id = 'sess-late-fork'", &[]),
        "late plain /fork referencing deleted ancestor must remain intact"
    );
}

#[tokio::test]
async fn conversation_skips_cwd_basename_fallback_and_persists_through_pdx() {
    let h = rfc_harness();
    let prices = empty_prices();

    h.ingest_streams(
        &prices,
        vec![
            sbatch(
                "conv-meta",
                vec![
                    hdr_line("conv-meta", "/home/u/.pika/conversations/conv-meta", None, TS0),
                    user_msg("m1", "general chat via stream meta"),
                ],
                Some(json!({ "kind": "conversation" })),
            ),
            sbatch(
                "conv-entry",
                vec![
                    hdr_line("conv-entry", "/home/u/.pika/conversations/conv-entry", None, TS0),
                    json!({
                        "type": "custom",
                        "customType": "pi-extensions.session-kind",
                        "id": "sk1",
                        "timestamp": "2026-06-01T10:00:00.200Z",
                        "data": { "kind": "conversation" }
                    })
                    .to_string(),
                    user_msg("m2", "general chat via session-kind entry"),
                ],
                None,
            ),
        ],
    )
    .await;

    for sid in ["conv-meta", "conv-entry"] {
        let row = h
            .meta
            .query_opt_row("SELECT kind, project, project_key FROM sessions WHERE id = ?1", &[SqlVal::Text(sid.into())])
            .unwrap();
        assert_eq!(row.get_str(0).unwrap(), "conversation", "{sid} kind");
        assert_eq!(row.get_opt_str(1).unwrap(), None, "{sid} project must be NULL");
        assert_eq!(row.get_opt_str(2).unwrap(), None, "{sid} project_key must be NULL");

        let stream_id = h.meta.stream(&format!("session:{sid}")).id;
        let pdx = h.seal_pdx(stream_id).await;
        let pika_core::pdx::PdxFoldCheckpoint::Session(cp) = pdx.fold_checkpoint else {
            panic!("expected session checkpoint");
        };
        assert_eq!(cp.kind, "conversation");
        assert_eq!(cp.project_key, None);
        assert!(!cp.is_child_link);
    }
}

#[tokio::test]
async fn published_projects_match_canonical_project_key_only() {
    let h = rfc_harness();
    let prices = empty_prices();

    h.ingest_streams(
        &prices,
        vec![
            sbatch(
                "s-api-a",
                vec![hdr_line("s-api-a", "/work/a/api", None, TS0), user_msg("m1", "a")],
                Some(json!({ "repository": "https://github.com/org-a/api.git" })),
            ),
            sbatch(
                "s-api-b",
                vec![hdr_line("s-api-b", "/work/b/api", None, TS0), user_msg("m2", "b")],
                Some(json!({ "repository": "https://github.com/org-b/api.git" })),
            ),
        ],
    )
    .await;

    h.meta
        .tx(|tx| {
            let published: BTreeSet<String> = [
                "repo:https://github.com/org-a/api".to_owned(),
                "api".to_owned(),
            ]
            .into_iter()
            .collect();
            catalog::set_published_projects(tx, &published)
        })
        .unwrap();

    h.meta
        .read(|tx| {
            let published = catalog::get_published_projects(tx)?;
            assert!(catalog::is_session_published(
                &published,
                Some("repo:https://github.com/org-a/api"),
            ));
            assert!(!catalog::is_session_published(
                &published,
                Some("repo:https://github.com/org-b/api"),
            ));
            assert!(!catalog::is_session_published(&published, None));
            Ok(())
        })
        .unwrap();
}

#[tokio::test]
async fn project_key_rebinds_apply_on_ingest_and_memory_search() {
    let h = rfc_harness();
    let prices = empty_prices();
    let local_key = util::local_project_key("node-1", "/work/my-app");
    let repo_key = "repo:https://github.com/acme/my-app";

    h.meta
        .tx(|tx| {
            catalog::upsert_project_key_rebind(tx, &local_key, repo_key, h.clock.now_ms())?;
            tx.execute(
                "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES (?1, 'project', 'my-app', 1, 1)",
                &[SqlVal::Text(repo_key.into())],
            )?;
            tx.execute(
                "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, node_id) \
                 VALUES ('n-repo', ?1, 'fact', 'Repo Note', 'h', 'migrated repo memory', 'agent', 1, 1, 1, '[]', 'node-1')",
                &[SqlVal::Text(repo_key.into())],
            )?;
            Ok(())
        })
        .unwrap();

    h.ingest_streams(
        &prices,
        vec![sbatch(
            "sess-rebound",
            vec![hdr_line("sess-rebound", "/work/my-app", None, TS0), user_msg("m1", "after adopt")],
            None,
        )],
    )
    .await;

    h.meta
        .read(|tx| {
            let row = tx
                .query_opt("SELECT project_key FROM sessions WHERE id = 'sess-rebound'", &[])?
                .unwrap();
            assert_eq!(row.get_opt_str(0)?, Some(repo_key));

            let (_scopes, notes) = load_memory_search_inputs(
                tx,
                Some(&local_key),
                Some("my-app"),
            )?;
            assert!(notes.iter().any(|n| n.id == "n-repo"));
            Ok(())
        })
        .unwrap();
}

#[tokio::test]
async fn sweep_gc_deletes_archived_project_rooms_older_than_30_days_only() {
    let now = 1_750_000_000_000i64;
    let h = CoreHarness::with_clock(now);

    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, project_key, archived_at) \
                 VALUES ('proj-old', 'old', 1, 1, 2, 'project', 'repo:github.com/o/old', ?1)",
                &[SqlVal::Int(now - ARCHIVED_PROJECT_ROOM_TTL_MS - 1_000)],
            )?;
            tx.execute(
                "INSERT INTO cloud_conversations \
                 (id, lifecycle_state, init_nonce, session_id, created_at, updated_at, logical_key) \
                 VALUES ('cc_old', 'active', 'n', 's_old', 1, 1, 'room:proj-old:owner_trusted')",
                &[],
            )?;
            tx.execute(
                "INSERT INTO relay_room_messages (room, seq, id, from_json, text, mentions_json, notified_json, urgent, hops, at) \
                 VALUES ('proj-old', 1, 'm1', '{}', 'hi', '[]', '[]', 0, 0, 1)",
                &[],
            )?;
            tx.execute(
                "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, project_key, archived_at) \
                 VALUES ('proj-recent', 'recent', 1, 1, 2, 'project', 'repo:github.com/o/recent', ?1)",
                &[SqlVal::Int(now - 5 * 86_400_000)],
            )?;
            tx.execute(
                "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, workspace_id, archived_at) \
                 VALUES ('ws-keep', 'keep', 1, 1, 1, 'workspace', 'ws_1', NULL)",
                &[],
            )?;
            tx.execute(
                "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, archived_at) \
                 VALUES ('custom-keep', 'keep', 1, 1, 1, 'custom', NULL)",
                &[],
            )?;
            Ok(())
        })
        .unwrap();

    sweep_gc(&h.cfg, &h.meta, &h.objs, &h.clock, 100).await.unwrap();
    for (sql, expected) in [
        ("SELECT 1 FROM relay_rooms WHERE name = 'proj-old'", false),
        ("SELECT 1 FROM relay_room_messages WHERE room = 'proj-old'", false),
        ("SELECT 1 FROM relay_rooms WHERE name = 'proj-recent'", true),
        ("SELECT 1 FROM relay_rooms WHERE name = 'ws-keep'", true),
        ("SELECT 1 FROM relay_rooms WHERE name = 'custom-keep'", true),
    ] {
        assert_eq!(h.meta.exists(sql, &[]), expected, "{sql}");
    }

    h.clock.set(now + ARCHIVED_PROJECT_ROOM_TTL_MS);
    sweep_gc(&h.cfg, &h.meta, &h.objs, &h.clock, 100).await.unwrap();
    assert!(!h.meta.exists("SELECT 1 FROM relay_rooms WHERE name = 'proj-recent'", &[]));
    let old_key = h
        .meta
        .read(|r| {
            Ok(r.query_opt(
                "SELECT logical_key FROM cloud_conversations WHERE id = 'cc_old'",
                &[],
            )?
            .and_then(|row| row.get_opt_str(0).ok().flatten().map(str::to_owned)))
        })
        .unwrap();
    assert_eq!(old_key, None);
}
