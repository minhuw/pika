use std::collections::BTreeSet;

use super::*;
use crate::traits::{Meta, MetaReadExt};
use crate::traits::test_support::RusqliteMeta;
use crate::ws_state::{NodeChannelRow, OfflineOwnerRow, RelayPresenceRow};

#[test]
fn catalog_schema_initializes_all_tables_and_indexes() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    let user_ver: i64 = meta
        .read(|r| Ok(r.query_scalar("PRAGMA user_version", &[])?.unwrap_or(0)))
        .unwrap();
    assert_eq!(user_ver, SCHEMA_USER_VERSION);
    let setting_ver = meta
        .read(|r| get_u64_setting(r, SETTING_SCHEMA_VERSION))
        .unwrap();
    assert_eq!(setting_ver, Some(SCHEMA_USER_VERSION as u64));

    let tables: BTreeSet<String> = meta
        .read(|r| {
            let rows = r.query(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
                &[],
            )?;
            rows.into_iter()
                .map(|row| Ok(row.get_str(0)?.to_owned()))
                .collect()
        })
        .unwrap();

    let expected = [
        // 43 non-derived state tables
        "settings",
        "auth_sessions",
        "pkce_codes",
        "rate_limits",
        "nodes",
        "join_tickets",
        "pending_node_deletes",
        "deleted_streams",
        "hidden_sessions",
        "memory_scopes",
        "memory_notes",
        "memory_revisions",
        "memory_dream_leases",
        "memory_dream_batches",
        "memory_checkpoints",
        "relay_rooms",
        "relay_room_members",
        "relay_room_messages",
        "relay_events",
        "relay_mailbox",
        "relay_boards",
        "relay_handles",
        "projects",
        "visitor_views",
        "owner_tokens",
        "node_channels",
        "relay_presence",
        "telemetry_hourly",
        "telemetry_anomalies",
        "workspaces",
        "node_agents",
        "bots",
        "bot_automations",
        "bot_webhooks",
        "bot_webhook_deliveries",
        "bot_runs",
        "bot_needs",
        "cloud_conversations",
        "deleted_cloud_conversations",
        "withdrawn_cloud_sessions",
        "pending_cloud_purges",
        "cloud_idempotency_keys",
        "cloud_memory_saves",
        // 27 catalog/derived/rollup/search/GC tables
        "streams",
        "tail_chunks",
        "segments",
        "sessions",
        "session_models",
        "session_assistant_ids",
        "stream_tool_calls",
        "stream_arena_calls",
        "session_arena_entries",
        "session_arena_links",
        "session_arena_heads",
        "session_arena_matches",
        "session_priced_calls",
        "session_links",
        "herder_runs",
        "herder_steps",
        "session_day",
        "session_activity_day",
        "tool_day",
        "session_commands",
        "search_hot",
        "index_dead_upto",
        "index_dead_doc",
        "index_segments",
        "flush_leases",
        "object_intents",
        "retired_objects",
    ];
    assert_eq!(expected.len(), 70);
    assert_eq!(NON_DERIVED_TABLES.len(), 43);
    for name in expected {
        assert!(tables.contains(name), "missing table {name}");
    }
    for removed in [
        "tokens",
        "devices",
        "pairings",
        "published_project_conflicts",
        "deck_projects",
        "visitor_day_key",
        "workspace_projects",
        "project_key_rebinds",
        "relay_online",
        "relay_remembered",
        "ws_rate_limits",
        "agent_sessions",
        "session_hidden",
        "session_dream",
        "documents",
    ] {
        assert!(!tables.contains(removed), "legacy table {removed} must be removed");
    }
    assert_eq!(tables.len(), 70);
    // Non-derived and reindex-clear manifests must be strictly disjoint.
    let non_derived_set: BTreeSet<&str> = NON_DERIVED_TABLES.iter().copied().collect();
    for derived in REINDEX_CLEAR_TABLES {
        assert!(
            !non_derived_set.contains(derived),
            "table {derived} listed in both NON_DERIVED_TABLES and REINDEX_CLEAR_TABLES"
        );
    }
    for required_non_derived in [
        "workspaces",
        "node_agents",
        "projects",
        "pkce_codes",
        "rate_limits",
        "relay_presence",
        "relay_handles",
        "bots",
        "bot_automations",
        "bot_webhooks",
        "bot_webhook_deliveries",
        "bot_runs",
        "bot_needs",
        "cloud_conversations",
        "deleted_cloud_conversations",
        "withdrawn_cloud_sessions",
        "pending_cloud_purges",
        "cloud_idempotency_keys",
        "cloud_memory_saves",
    ] {
        assert!(non_derived_set.contains(required_non_derived));
    }

    // Verify key indexes exist
    let indexes: BTreeSet<String> = meta
        .read(|r| {
            let rows = r.query(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'",
                &[],
            )?;
            rows.into_iter()
                .map(|row| Ok(row.get_str(0)?.to_owned()))
                .collect()
        })
        .unwrap();
    for idx in [
        "sessions_last",
        "sessions_node",
        "sessions_node_project",
        "sessions_price_gen",
        "sessions_project_key",
        "sessions_kind_last",
        "sessions_parent_child_link",
        "herder_runs_project_key",
        "idx_pkce_codes_expires",
        "idx_rate_limits_window",
        "idx_projects_published",
        "idx_projects_rebound",
        "idx_node_agents_workspace",
        "idx_node_agents_project_active",
        "idx_relay_rooms_workspace",
        "idx_relay_rooms_project",
        "idx_relay_rooms_kind_archived",
        "search_hot_doc",
        "retired_objects_due",
        "node_channels_token",
        "relay_presence_conn",
        "relay_presence_token",
        "relay_presence_remembered",
        "session_links_dream",
        "session_links_arena",
        "idx_session_arena_matches_order",
        "idx_bots_node",
        "idx_bot_automations_bot",
        "idx_bot_webhooks_bot",
        "idx_bot_webhook_deliveries_hook",
        "idx_bot_webhook_deliveries_bot",
        "idx_bot_webhook_deliveries_node",
        "idx_bot_runs_bot",
        "idx_bot_needs_bot",
        "idx_session_models_sid",
        "idx_session_day_sid",
        "idx_session_activity_day_sid",
        "idx_tool_day_sid",
        "idx_session_commands_sid",
        "idx_stream_tool_calls_memory",
        "idx_relay_mailbox_session_seq",
        "idx_relay_mailbox_sent_at",
        "idx_relay_mailbox_room",
        "idx_bot_webhook_deliveries_expires",
        "idx_segments_object",
        "idx_segments_sidecar",
        "idx_tail_chunks_staged_object",
        "idx_retired_objects_prefix_key",
        "idx_cloud_conversations_list",
        "idx_cloud_conversations_init_deadline",
        "idx_cloud_conversations_repair_deadline",
        "idx_pending_cloud_purges_due",
        "idx_cloud_idempotency_expires",
        "idx_cloud_memory_saves_rate",
    ] {
        assert!(indexes.contains(idx), "missing index {idx}");
    }
}

#[test]
fn bind_param_chunking_and_row_bounds() {
    let items: Vec<i64> = (0..250).collect();
    let chunks: Vec<&[i64]> = chunk_params(&items, 1, 1).collect();
    assert_eq!(chunks.len(), 3);
    assert_eq!(chunks[0].len(), 89);
    assert_eq!(chunks[1].len(), 89);
    assert_eq!(chunks[2].len(), 72);

    let search_chunks: Vec<&[i64]> = chunk_params(&items[..25], 0, 9).collect();
    assert_eq!(search_chunks.len(), 3);
    assert_eq!(search_chunks[0].len(), 10);
    assert_eq!(search_chunks[1].len(), 10);
    assert_eq!(search_chunks[2].len(), 5);

    assert_eq!(placeholders(2, 3), "?2, ?3, ?4");
    assert_eq!(tuple_placeholders(1, 2, 3), "(?1, ?2, ?3), (?4, ?5, ?6)");

    assert!(assert_row_bound("tail_chunks", MAX_ENCODED_ROW_BYTES - 1).is_ok());
    assert!(assert_row_bound("tail_chunks", MAX_ENCODED_ROW_BYTES).is_err());
    assert!(assert_fold_bound(&vec![0u8; FOLD_MAX_BYTES - 1]).is_ok());
    assert!(assert_fold_bound(&vec![0u8; FOLD_MAX_BYTES]).is_err());
    assert!(assert_priced_calls_bound(&vec![0u8; PRICED_CALLS_MAX_BYTES]).is_ok());
    assert!(assert_priced_calls_bound(&vec![0u8; PRICED_CALLS_MAX_BYTES + 1]).is_err());
}

#[test]
fn tail_chunk_split_planner_bounds_rows() {
    let line_payload = vec![b'a'; 150_000];
    let oversized_payload = vec![b'b'; 400_000];
    let inputs = vec![
        TailLineInput {
            raw_line: &line_payload,
            line_index_entry: [1u8; 20],
            fact_bytes: b"f1",
        },
        TailLineInput {
            raw_line: &line_payload,
            line_index_entry: [2u8; 20],
            fact_bytes: b"f2",
        },
        TailLineInput {
            raw_line: &line_payload,
            line_index_entry: [3u8; 20],
            fact_bytes: b"f3",
        },
        TailLineInput {
            raw_line: &oversized_payload,
            line_index_entry: [4u8; 20],
            fact_bytes: b"f4",
        },
    ];
    let planned = plan_tail_chunk_splits(100, 0, &inputs, false).unwrap();
    assert_eq!(planned.len(), 3);
    assert_eq!(planned[0].line_count, 2);
    assert!(!planned[0].needs_staging);
    assert_eq!(planned[0].start_off, 100);
    assert_eq!(planned[1].line_count, 1);
    assert!(!planned[1].needs_staging);
    assert_eq!(planned[2].line_count, 1);
    assert!(planned[2].needs_staging);
    assert!(planned[2].inline_bytes.is_none());
    assert_eq!(planned[2].chunk_seq, 2);
}

#[test]
fn catalog_crud_roundtrips() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| {
        init_schema(tx)?;

        assert_eq!(get_u64_setting(tx, SETTING_TOMBSTONE_GEN)?, Some(0));
        assert_eq!(bump_u64_setting(tx, SETTING_TOMBSTONE_GEN)?, 1);
        assert_eq!(bump_u64_setting(tx, SETTING_TOMBSTONE_GEN)?, 2);

        let stream = insert_stream(tx, "session:s1", "session", "dev-1", Some("{}"))?;
        assert_eq!(stream.id, 1);
        update_stream_head(tx, stream.id, 128, 2, Some(b"fold"), 128)?;
        let loaded_stream = get_stream_by_key(tx, "session:s1")?.unwrap();
        assert_eq!(loaded_stream.length, 128);
        assert_eq!(loaded_stream.fold.as_deref(), Some(&b"fold"[..]));

        let tc = TailChunkRow {
            stream_id: stream.id,
            chunk_seq: 0,
            start_off: 0,
            end_off: 128,
            inline_bytes: Some(b"line1\nline2\n".to_vec()),
            staged_object: None,
            staged_bytes: 0,
            line_index: vec![0u8; 40],
            facts: b"facts".to_vec(),
        };
        insert_tail_chunk(tx, &tc)?;
        assert_eq!(list_tail_chunks(tx, stream.id)?, vec![tc]);

        let seg = SegmentRow {
            stream_id: stream.id,
            start_off: 0,
            end_off: 128,
            start_seq: 0,
            end_seq: 2,
            object: "u/default/s/00000001/j/0000000000000000-01.pjl".into(),
            sidecar: "u/default/s/00000001/d/0000000000000000-01.pdx".into(),
            pjl_bytes: 512,
            pdx_bytes: 256,
        };
        insert_segment(tx, &seg)?;
        assert_eq!(list_segments(tx, stream.id)?, vec![seg]);
        assert_eq!(delete_tail_chunks_upto(tx, stream.id, 0)?, 1);

        // RFC-007 §3.1.3 attempt_count half-split & 3-strike quarantine
        assert_eq!(record_stream_seal_attempt(tx, stream.id, 1_000)?, PoisonJobAction::Normal);
        assert_eq!(record_stream_seal_attempt(tx, stream.id, 2_000)?, PoisonJobAction::HalfSplit);
        assert_eq!(record_stream_seal_attempt(tx, stream.id, 3_000)?, PoisonJobAction::Quarantined);
        let q_stream = get_stream_by_id(tx, stream.id)?.unwrap();
        assert_eq!(q_stream.attempt_count, 3);
        assert_eq!(q_stream.quarantined_at, Some(3_000));
        reset_stream_seal_attempt(tx, stream.id)?;
        let r_stream = get_stream_by_id(tx, stream.id)?.unwrap();
        assert_eq!(r_stream.attempt_count, 0);
        assert_eq!(r_stream.quarantined_at, None);

        // RFC-004 v2 nodes, join_tickets, pending_node_deletes
        let node = NodeRow {
            id: "node-1".into(),
            name: "macbook".into(),
            token_hash: "nth1".into(),
            read_access: false,
            public_key: Some("spki1".into()),
            created_at: 100,
            last_seen_at: None,
            last_host: None,
        };
        insert_node(tx, &node)?;
        assert_eq!(get_node_by_id(tx, "node-1")?, Some(node.clone()));
        assert_eq!(get_node_by_token_hash(tx, "nth1")?, Some(node));

        let jt = JoinTicketRow {
            token_hash: "jth1".into(),
            expires_at: 600_100,
            created_at: 100,
            name: Some("macbook".into()),
            admin_client_json: None,
            claimed_node_spki_hash: None,
            claimed_response_json: None,
            claimed_at: None,
        };
        insert_join_ticket(tx, &jt)?;
        assert_eq!(get_join_ticket(tx, "jth1")?, Some(jt));
        assert_eq!(claim_join_ticket(tx, "jth1", "spki-hash", "{\"ok\":true}", 200)?, 1);
        assert_eq!(claim_join_ticket(tx, "jth1", "spki-hash", "{\"ok\":true}", 201)?, 0);

        let pkce = PkceCodeRow {
            code_hash: "pch1".into(),
            redirect_uri: "http://127.0.0.1:9999/cb".into(),
            code_challenge: "chal".into(),
            code_challenge_method: "S256".into(),
            client_name: "Pika Desktop".into(),
            issue_local_join_ticket: true,
            created_at: 100,
            expires_at: 200,
        };
        insert_pkce_code(tx, &pkce)?;
        assert_eq!(take_pkce_code(tx, "pch1")?, Some(pkce));
        assert_eq!(take_pkce_code(tx, "pch1")?, None);

        insert_pending_node_delete(tx, "node-1", "sess-root-1", 300)?;
        assert_eq!(list_pending_node_deletes(tx, "node-1", 10)?.len(), 1);
        assert_eq!(delete_pending_node_delete(tx, "node-1", "sess-root-1")?, 1);
        assert!(list_pending_node_deletes(tx, "node-1", 10)?.is_empty());

        insert_object_intents(
            tx,
            &[
                ObjectIntentRow {
                    key: "k1".into(),
                    upload_id: None,
                    expires_at: 2_000,
                },
                ObjectIntentRow {
                    key: "k2".into(),
                    upload_id: Some("up1".into()),
                    expires_at: 500,
                },
            ],
        )?;
        // k2 expired at now=1000
        assert!(!consume_unexpired_intents(tx, &["k1".into(), "k2".into()], 1_000)?);
        let expired = expire_intents_to_retired(tx, 1_000, 1_500)?;
        assert_eq!(expired, 1);
        let due = list_due_retired(tx, 1_500, 10)?;
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].key_or_prefix, "k2");
        assert_eq!(due[0].upload_id.as_deref(), Some("up1"));
        assert_eq!(delete_retired_ids(tx, &[due[0].id])?, 1);

        let tok = OwnerTokenRow {
            id: "tok1".into(),
            name: "desktop".into(),
            token_hash: "abc".into(),
            created_at: 100,
            last_seen_at: None,
            last_ip: None,
        };
        insert_owner_token(tx, &tok)?;
        touch_owner_token(tx, "tok1", 200, Some("127.0.0.1"))?;
        let got_tok = get_owner_token_by_hash(tx, "abc")?.unwrap();
        assert_eq!(got_tok.last_seen_at, Some(200));

        let nc = NodeChannelRow {
            channel: "ch1".into(),
            node_id: "n1".into(),
            node_conn_id: "nc1".into(),
            client_conn_id: "cc1".into(),
            owner_session_hash: None,
            owner_token_id: Some("tok1".into()),
            created_at: 100,
            last_seen_at: 100,
        };
        upsert_node_channel(tx, &nc)?;
        assert_eq!(channels_for_owner_token(tx, "tok1")?, vec![nc]);
        assert_eq!(delete_node_channels_for_conn(tx, "cc1")?, 1);

        let rp = RelayPresenceRow {
            session_id: "s1".into(),
            node_id: "d1".into(),
            conn_id: Some("c1".into()),
            token_hash: "th1".into(),
            host: "h1".into(),
            name: Some("n".into()),
            title: None,
            cwd: "/tmp".into(),
            project: "p".into(),
            model: Some("m".into()),
            busy: true,
            pi_version: None,
            connected_at: 10,
            state_since: 10,
            last_seen_at: 20,
            remembered_until_ms: 500,
            remembered_seq: 1,
        };
        upsert_relay_presence(tx, &rp)?;
        assert_eq!(get_relay_presence(tx, "s1")?, Some(rp));
        assert_eq!(online_conns_for_token_hash(tx, "th1")?, vec!["c1".to_owned()]);
        mark_relay_presence_offline(tx, "s1", "d1", 500, 1)?;
        let rem = OfflineOwnerRow {
            session_id: "s1".into(),
            node_id: "d1".into(),
            until_ms: 500,
            seq: 1,
        };
        assert_eq!(list_relay_remembered(tx)?, vec![rem]);
        assert_eq!(prune_relay_remembered(tx, 500)?, 1);

        assert_eq!(consume_rate_limit(tx, "ws:conn:c1", 200, 60_000, 2)?, None);
        assert_eq!(consume_rate_limit(tx, "ws:conn:c1", 250, 60_000, 2)?, None);
        assert!(consume_rate_limit(tx, "ws:conn:c1", 300, 60_000, 2)?.is_some());
        assert_eq!(delete_rate_limit(tx, "ws:conn:c1")?, 1);
        assert_eq!(delete_owner_token(tx, "tok1")?, 1);
        Ok(())
    })
    .unwrap();
}

#[test]
fn consume_unexpired_intents_is_atomic_on_partial_or_expired_and_dedups() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    meta.tx(|tx| {
        insert_object_intents(
            tx,
            &[
                ObjectIntentRow {
                    key: "u/default/a".into(),
                    upload_id: None,
                    expires_at: 100,
                },
                ObjectIntentRow {
                    key: "u/default/b".into(),
                    upload_id: Some("up1".into()),
                    expires_at: 200,
                },
                ObjectIntentRow {
                    key: "u/default/c".into(),
                    upload_id: None,
                    expires_at: 200,
                },
            ],
        )?;

        // One key expired (now = 150) -> returns Ok(false) with ZERO deletions!
        let ok = consume_unexpired_intents(
            tx,
            &["u/default/a".into(), "u/default/b".into()],
            150,
        )?;
        assert!(!ok);
        let remaining = tx.query("SELECT key FROM object_intents ORDER BY key", &[])?;
        assert_eq!(remaining.len(), 3);

        // Missing key alongside valid key -> Ok(false) with ZERO deletions!
        let ok = consume_unexpired_intents(
            tx,
            &["u/default/b".into(), "u/default/missing".into()],
            150,
        )?;
        assert!(!ok);
        let remaining = tx.query("SELECT key FROM object_intents ORDER BY key", &[])?;
        assert_eq!(remaining.len(), 3);

        // Duplicate valid keys succeed atomically!
        let ok = consume_unexpired_intents(
            tx,
            &[
                "u/default/b".into(),
                "u/default/b".into(),
                "u/default/c".into(),
            ],
            150,
        )?;
        assert!(ok);
        let remaining = tx.query("SELECT key FROM object_intents ORDER BY key", &[])?;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].get_str(0)?, "u/default/a");
        Ok(())
    })
    .unwrap();
}

#[test]
fn search_index_catalog_helpers_and_90_bind_chunking() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    meta.tx(|tx| {
        // Insert > 90 segments, delete > 90 segments, insert > 90 dead_upto & dead_doc rows.
        let mut seg_ids = Vec::new();
        for i in 0..120u32 {
            let id = format!("seg_{i:03}");
            seg_ids.push(id.clone());
            insert_index_segment(
                tx,
                &IndexSegmentRow {
                    id,
                    byte_size: 100 + u64::from(i),
                    pix_bytes: 50,
                    ppos_bytes: 20,
                    pdc_bytes: 30 + u64::from(i),
                    min_key: [0u8; 18],
                    max_key: [1u8; 18],
                    docs: 1,
                    tokens: 5,
                    sid_bitmap: vec![1, 2],
                    rules_ver: 2,
                    built_gen: 1,
                },
            )?;
        }
        assert_eq!(list_index_segments(tx)?.len(), 120);
        assert_eq!(count_index_segments_by_ids(tx, &seg_ids)?, 120);
        assert_eq!(delete_index_segments(tx, &seg_ids)?, 120);
        assert!(list_index_segments(tx)?.is_empty());

        // Flush lease single-writer + merge disjoint/overlapping + TTL purge.
        assert!(try_acquire_flush_lease(tx, "f1", 0, 10, 5, 1_000, 500)?);
        assert!(!try_acquire_flush_lease(tx, "f2", 0, 10, 5, 1_000, 600)?);
        assert!(try_acquire_merge_lease(
            tx,
            "m1",
            &["a".into(), "b".into()],
            6,
            1_000,
            600
        )?);
        assert!(!try_acquire_merge_lease(
            tx,
            "m2",
            &["b".into(), "c".into()],
            6,
            1_000,
            600
        )?);
        assert!(try_acquire_merge_lease(
            tx,
            "m3",
            &["c".into(), "d".into()],
            4,
            1_000,
            600
        )?);
        // Active `'seal'` lease (lease_gen = 0) must NEVER suppress `min_open_lease_gen`.
        insert_seal_lease(tx, "seal:test-ulid-1", 42, 2_000)?;
        assert_eq!(min_open_lease_gen(tx, 600)?, Some(4));
        // Expired leases at `now_ms = 1_000` are excluded even before purge runs.
        assert_eq!(min_open_lease_gen(tx, 1_000)?, None);
        assert!(delete_live_flush_lease(tx, "m3", 600)?);
        assert!(!delete_live_flush_lease(tx, "m3", 600)?);
        assert_eq!(min_open_lease_gen(tx, 600)?, Some(5));
        assert_eq!(purge_expired_flush_leases(tx, 1_000)?, 2);
        assert_eq!(min_open_lease_gen(tx, 1_000)?, None);
        // Expired seal lease returns `false` from `delete_live_flush_lease` and deletes the stale row.
        assert!(!delete_live_flush_lease(tx, "seal:test-ulid-1", 2_000)?);
        assert!(get_flush_lease(tx, "seal:test-ulid-1")?.is_none());

        // > 90 bind-param chunking for dead_upto & dead_doc deletes.
        let mut sids = Vec::new();
        let mut doc_keys = Vec::new();
        for i in 1..=200u32 {
            sids.push(i);
            doc_keys.push((i, i * 2, 1u16));
            tx.execute(
                "INSERT INTO index_dead_upto (sid, upto_seq, gen, at) VALUES (?1, ?2, ?3, ?4)",
                &[
                    SqlVal::Int(i64::from(i)),
                    SqlVal::Int(10),
                    SqlVal::Int(1),
                    SqlVal::Int(100),
                ],
            )?;
            tx.execute(
                "INSERT INTO index_dead_doc (sid, seq, part, gen, at) VALUES (?1, ?2, 1, 1, 100)",
                &[SqlVal::Int(i64::from(i)), SqlVal::Int(i64::from(i * 2))],
            )?;
        }
        assert_eq!(list_dead_upto(tx)?.len(), 200);
        assert_eq!(list_dead_doc(tx)?.len(), 200);
        assert_eq!(delete_dead_upto_sids(tx, &sids)?, 200);
        assert_eq!(delete_dead_doc_keys(tx, &doc_keys)?, 200);
        assert!(list_dead_upto(tx)?.is_empty());
        assert!(list_dead_doc(tx)?.is_empty());
        Ok(())
    })
    .unwrap();
}

#[test]
fn bots_catalog_crud_reroute_expiry_and_cascade_delete() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    meta.tx(|tx| {
        assert_eq!(get_bot_sync_rev(tx)?, 0);
        assert_eq!(bump_bot_sync_rev(tx)?, 1);

        let t0: i64 = 1_765_152_000_000;
        let bot = BotRow {
            id: "bot_1".into(),
            slug: "gardener".into(),
            name: "Gardener".into(),
            description: "Keeps repo tidy".into(),
            avatar: String::new(),
            host_node_id: Some("node-a".into()),
            host_generation: 1,
            previous_host_node_id: None,
            host_moved_at: None,
            soul_md: "# Soul".into(),
            memory_md: "v1".into(),
            prev_memory_md: None,
            permission_mode: "propose-only".into(),
            default_model: Some("claude-sonnet".into()),
            default_thinking: None,
            default_cwd: None,
            tools_json: "{}".into(),
            chatrooms_json: "[]".into(),
            look_around_json: "{}".into(),
            memory_upkeep_json: "{}".into(),
            enabled: true,
            revision: 1,
            created_at: t0,
            updated_at: t0,
        };
        insert_bot(tx, &bot)?;
        assert_eq!(get_bot_by_id(tx, "bot_1")?, Some(bot.clone()));
        assert_eq!(get_bot_by_slug(tx, "gardener")?, Some(bot));
        assert!(node_has_bots_or_pending_deliveries(tx, "node-a")?);
        assert!(!node_has_bots_or_pending_deliveries(tx, "node-b")?);

        let auto = BotAutomationRow {
            id: "auto_1".into(),
            bot_id: "bot_1".into(),
            name: "Daily".into(),
            prompt: "Inspect PRs".into(),
            trigger_kind: "cron".into(),
            schedule_spec: "0 9 * * *".into(),
            timezone: "UTC".into(),
            event_filter_json: "{}".into(),
            permission_mode: None,
            cwd: None,
            enabled: true,
            missed_run_grace_min: 60,
            max_turns: 24,
            last_run_at: None,
            last_status: None,
            created_at: t0,
            updated_at: t0,
        };
        insert_bot_automation(tx, &auto)?;
        assert_eq!(list_bot_automations_for_node(tx, "node-a", 10)?, vec![auto]);

        let hook = BotWebhookRow {
            id: "whk_1".into(),
            bot_id: "bot_1".into(),
            automation_id: Some("auto_1".into()),
            name: "GH".into(),
            provider: "github".into(),
            secret_enc: r#"{"v":1,"alg":"aes-256-gcm","nonce":"aa","ct":"bb"}"#.into(),
            secret_preview: "••••1234".into(),
            event_filter_json: "{}".into(),
            enabled: true,
            created_at: t0,
            updated_at: t0,
            last_delivery_at: None,
        };
        insert_bot_webhook(tx, &hook)?;

        let deliv = BotWebhookDeliveryRow {
            id: "whd_1".into(),
            webhook_id: "whk_1".into(),
            bot_id: "bot_1".into(),
            automation_id: Some("auto_1".into()),
            target_node_id: Some("node-a".into()),
            provider: "github".into(),
            event_name: "pull_request".into(),
            delivery_id: "d-1".into(),
            headers_json: "{}".into(),
            payload_json: "{}".into(),
            status: "buffered".into(),
            error: None,
            received_at: t0,
            expires_at: t0 + 7 * 86_400_000,
            dispatched_at: None,
            acked_at: None,
        };
        insert_bot_webhook_delivery(tx, &deliv)?;
        assert_eq!(reroute_buffered_deliveries_for_bot(tx, "bot_1", Some("node-b"))?, 1);
        assert_eq!(
            list_pending_bot_deliveries_for_node(tx, "node-b", t0 + 86_400_000, 10)?.len(),
            1
        );
        assert_eq!(expire_bot_webhook_deliveries(tx, t0 + 8 * 86_400_000)?, 1);
        assert!(
            list_pending_bot_deliveries_for_node(tx, "node-b", t0 + 8 * 86_400_000, 10)?
                .is_empty()
        );

        let run = BotRunRow {
            id: "brun_1".into(),
            bot_id: "bot_1".into(),
            automation_id: Some("auto_1".into()),
            host_node_id: Some("node-a".into()),
            trigger_kind: "cron".into(),
            trigger_ref: None,
            permission_mode: "propose-only".into(),
            status: "succeeded".into(),
            session_id: Some("s1".into()),
            worker_branch: None,
            summary: Some("ok".into()),
            error: None,
            started_at: t0 + 3_600_000,
            finished_at: Some(t0 + 3_660_000),
        };
        upsert_bot_run(tx, &run)?;
        assert_eq!(list_bot_runs(tx, "bot_1", 10)?, vec![run]);

        let need = BotNeedRow {
            id: "bneed_1".into(),
            bot_id: "bot_1".into(),
            run_id: Some("brun_1".into()),
            host_node_id: Some("node-a".into()),
            kind: "proposal".into(),
            title: "Approve PR".into(),
            body: "Details".into(),
            metadata_json: "{}".into(),
            status: "open".into(),
            resolution: None,
            created_at: t0 + 3_660_000,
            resolved_at: None,
        };
        upsert_bot_need(tx, &need)?;

        let counts = bot_counts_map(tx)?;
        assert_eq!(
            counts.get("bot_1"),
            Some(&BotCounts { open_needs: 1, automations: 1, webhooks: 1 })
        );

        assert!(delete_bot_cascade(tx, "bot_1")?);
        assert!(get_bot_by_id(tx, "bot_1")?.is_none());
        assert!(list_bot_automations(tx, "bot_1", 10)?.is_empty());
        assert!(list_bot_webhooks(tx, "bot_1", 10)?.is_empty());
        assert!(list_bot_webhook_deliveries(tx, "whk_1", 10)?.is_empty());
        assert!(list_bot_runs(tx, "bot_1", 10)?.is_empty());
        assert!(list_bot_needs(tx, "bot_1", None, 10)?.is_empty());
        Ok(())
    })
    .unwrap();
}

#[test]
fn step2_search_hot_asymmetric_be_xxh3_and_wrong_len_blob_rejection() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    // Asymmetric big-endian value: BE != LE (0x0102030405060708 vs 0x0807060504030201)
    let hash_val: u64 = 0x0102_0304_0506_0708;
    let be_bytes = hash_val.to_be_bytes();
    assert_ne!(u64::from_le_bytes(be_bytes), hash_val);

    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO search_hot (hot_seq, sid, seq, part, at_ms, kind, entry_id, rules_ver, text_xxh3, text)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            sql_params!(
                10i64,
                7u32,
                3u32,
                2u16,
                1_700_000_000_000i64,
                4i64,
                Some("entry-abc"),
                9u32,
                be_bytes.as_slice(),
                "hello world",
            ),
        )?;
        Ok(())
    })
    .unwrap();

    let rows = meta
        .read(|r| list_search_hot_after(r, 0, 1024 * 1024, 10))
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].hot_seq, 10);
    assert_eq!(rows[0].sid, 7);
    assert_eq!(rows[0].seq, 3);
    assert_eq!(rows[0].part, 2);
    assert_eq!(rows[0].kind, 4);
    assert_eq!(rows[0].entry_id.as_deref(), Some("entry-abc"));
    assert_eq!(rows[0].rules_ver, 9);
    assert_eq!(rows[0].text_xxh3, hash_val);
    assert_eq!(rows[0].text, "hello world");

    // Preserve serde camelCase attributes on SearchHotRow
    let json = serde_json::to_value(&rows[0]).unwrap();
    assert_eq!(json["hotSeq"], 10);
    assert_eq!(json["textXxh3"], hash_val);
    let roundtrip: SearchHotRow = serde_json::from_value(json).unwrap();
    assert_eq!(roundtrip, rows[0]);

    // Wrong-length text_xxh3 BLOB (7 bytes) must fail decoding
    let bad_row = crate::traits::SqlRow(vec![
        SqlVal::Int(11),
        SqlVal::Int(1),
        SqlVal::Int(1),
        SqlVal::Int(0),
        SqlVal::Int(100),
        SqlVal::Int(1),
        SqlVal::Null,
        SqlVal::Int(1),
        SqlVal::Blob(vec![1, 2, 3, 4, 5, 6, 7]),
        SqlVal::Text("bad".into()),
    ]);
    let err = SearchHotRow::from_row(&bad_row).unwrap_err().to_string();
    assert!(err.contains("search_hot.text_xxh3"), "unexpected err: {err}");
}

#[test]
fn step2_index_segment_fixed_blob_len_rejection_and_checked_u64_writes() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    let min_key: [u8; 18] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18];
    let max_key: [u8; 18] = [18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
    let seg = IndexSegmentRow {
        id: "seg-good".into(),
        byte_size: 1000,
        pix_bytes: 200,
        ppos_bytes: 300,
        pdc_bytes: 500,
        min_key,
        max_key,
        docs: 42,
        tokens: 9001,
        sid_bitmap: vec![0xaa, 0xbb, 0xcc],
        rules_ver: 3,
        built_gen: 77,
    };

    meta.tx(|tx| insert_index_segment(tx, &seg)).unwrap();
    let got = meta.read(list_index_segments).unwrap();
    assert_eq!(got, vec![seg.clone()]);

    // Verify serde camelCase + serde_b64 attributes preserved
    let json = serde_json::to_value(&seg).unwrap();
    assert!(json["minKey"].is_string());
    assert!(json["maxKey"].is_string());
    assert!(json["sidBitmap"].is_string());
    let rt: IndexSegmentRow = serde_json::from_value(json).unwrap();
    assert_eq!(rt, seg);

    // Wrong-length min_key (17 bytes) and max_key (19 bytes) rejected
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO index_segments (id, byte_size, pix_bytes, ppos_bytes, pdc_bytes, min_key, max_key, docs, tokens, sid_bitmap, rules_ver, built_gen)
             VALUES ('seg-bad-min', 1, 1, 1, 1, ?1, ?2, 1, 1, ?3, 1, 1)",
            sql_params!(&[0u8; 17][..], &[0u8; 18][..], &[1u8][..]),
        )?;
        Ok(())
    })
    .unwrap();
    let err = meta.read(list_index_segments).unwrap_err().to_string();
    assert!(err.contains("index_segments.min_key"), "unexpected err: {err}");

    meta.tx(|tx| {
        tx.execute("DELETE FROM index_segments WHERE id = 'seg-bad-min'", &[])?;
        tx.execute(
            "INSERT INTO index_segments (id, byte_size, pix_bytes, ppos_bytes, pdc_bytes, min_key, max_key, docs, tokens, sid_bitmap, rules_ver, built_gen)
             VALUES ('seg-bad-max', 1, 1, 1, 1, ?1, ?2, 1, 1, ?3, 1, 1)",
            sql_params!(&[0u8; 18][..], &[0u8; 19][..], &[1u8][..]),
        )?;
        Ok(())
    })
    .unwrap();
    let err = meta.read(list_index_segments).unwrap_err().to_string();
    assert!(err.contains("index_segments.max_key"), "unexpected err: {err}");

    // Fallible i64::try_from(?): u64::MAX must fail write on IndexSegmentRow, TailChunkRow, SegmentRow
    let mut bad_idx = seg;
    bad_idx.id = "seg-overflow".into();
    bad_idx.byte_size = u64::MAX;
    assert!(meta.tx(|tx| insert_index_segment(tx, &bad_idx)).is_err());

    let bad_tc = TailChunkRow {
        stream_id: 1,
        chunk_seq: 0,
        start_off: 0,
        end_off: 10,
        inline_bytes: None,
        staged_object: Some("obj".into()),
        staged_bytes: u64::MAX,
        line_index: vec![],
        facts: vec![],
    };
    assert!(meta.tx(|tx| insert_tail_chunk(tx, &bad_tc)).is_err());

    let bad_seg = SegmentRow {
        stream_id: 1,
        start_off: 0,
        end_off: 10,
        start_seq: 0,
        end_seq: 1,
        object: "o".into(),
        sidecar: "s".into(),
        pjl_bytes: u64::MAX,
        pdx_bytes: 1,
    };
    assert!(meta.tx(|tx| insert_segment(tx, &bad_seg)).is_err());

    // Preserve serde attributes on TailChunkRow & SegmentRow
    let tc_ok = TailChunkRow { staged_bytes: 42, inline_bytes: Some(b"hi".to_vec()), ..bad_tc };
    let tc_json = serde_json::to_value(&tc_ok).unwrap();
    assert!(tc_json["inlineBytes"].is_string());
    assert_eq!(serde_json::from_value::<TailChunkRow>(tc_json).unwrap(), tc_ok);
    let seg_ok = SegmentRow { pjl_bytes: 123, pdx_bytes: 456, ..bad_seg };
    let seg_json = serde_json::to_value(&seg_ok).unwrap();
    assert_eq!(seg_json["pjlBytes"], 123);
    assert_eq!(serde_json::from_value::<SegmentRow>(seg_json).unwrap(), seg_ok);
}

#[test]
fn step2_negative_remembered_seq_clamps_and_infallible_u64_write() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    meta.tx(|tx| {
        // Direct SQL insert with negative remembered_seq
        tx.execute(
            "INSERT INTO relay_presence (session_id, node_id, conn_id, token_hash, host, cwd, project, busy, connected_at, state_since, last_seen_at, remembered_until_ms, remembered_seq)
             VALUES ('s-neg', 'n1', NULL, 'th', 'h', '/tmp', 'p', 0, 10, 20, 30, 9999, -42)",
            &[],
        )?;

        let presence = get_relay_presence(tx, "s-neg")?.unwrap();
        assert_eq!(presence.remembered_seq, 0);

        let remembered = list_relay_remembered(tx)?;
        assert_eq!(
            remembered,
            vec![OfflineOwnerRow {
                session_id: "s-neg".into(),
                node_id: "n1".into(),
                until_ms: 9999,
                seq: 0,
            }]
        );

        // Infallible `as i64` write conversion: u64::MAX writes as -1 without error, reads back clamped to 0
        let high = RelayPresenceRow {
            session_id: "s-wrap".into(),
            node_id: "n2".into(),
            conn_id: None,
            token_hash: "th2".into(),
            host: "h2".into(),
            name: None,
            title: None,
            cwd: "/".into(),
            project: "p".into(),
            model: None,
            busy: false,
            pi_version: None,
            connected_at: 100,
            state_since: 100,
            last_seen_at: 100,
            remembered_until_ms: 5000,
            remembered_seq: u64::MAX,
        };
        upsert_relay_presence(tx, &high)?;
        let raw_seq: i64 = tx
            .query_scalar(
                "SELECT remembered_seq FROM relay_presence WHERE session_id = 's-wrap'",
                &[],
            )?
            .unwrap();
        assert_eq!(raw_seq, -1);
        assert_eq!(get_relay_presence(tx, "s-wrap")?.unwrap().remembered_seq, 0);
        Ok(())
    })
    .unwrap();
}

#[test]
fn step2_rate_limit_projected_view_and_decode_sql_row_parity() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    assert_eq!(RateLimitRow::COLS, "count, window_start_ms");
    meta.tx(|tx| {
        assert_eq!(get_rate_limit(tx, "k1")?, None);
        let hit1 = record_rate_limit_hit(tx, "k1", 1_000, 60_000)?;
        assert_eq!(hit1, RateLimitRow { count: 1, window_start_ms: 1_000 });
        assert_eq!(get_rate_limit(tx, "k1")?, Some(hit1));
        let hit2 = record_rate_limit_hit(tx, "k1", 1_500, 60_000)?;
        assert_eq!(hit2, RateLimitRow { count: 2, window_start_ms: 1_000 });
        assert_eq!(get_rate_limit(tx, "k1")?, Some(hit2));
        Ok(())
    })
    .unwrap();

    // Verify #[macro_export] decode_sql_row! remains intact for multi-column cursor consumers
    // like pika-backend::memory::{MemoryNote, Lease, Batch, Revision} (scope_from_cursor + json_or_default).
    #[derive(Debug, PartialEq, Eq)]
    struct JoinedScope {
        key: String,
        kind: String,
        label: String,
    }
    #[derive(Debug, PartialEq, Eq)]
    struct MultiColJoinedRow {
        id: String,
        scope: JoinedScope,
        tags: Vec<String>,
        revision: i64,
    }
    fn scope_from_cursor(c: &mut crate::traits::RowCursor<'_>) -> anyhow::Result<JoinedScope> {
        Ok(JoinedScope {
            key: c.take()?,
            kind: c.take()?,
            label: c.take()?,
        })
    }

    let sql_row = crate::traits::SqlRow(vec![
        SqlVal::Text("note-1".into()),
        SqlVal::Text("project:pika".into()),
        SqlVal::Text("project".into()),
        SqlVal::Text("Pika".into()),
        SqlVal::Text(r#"["s1","s2"]"#.into()),
        SqlVal::Int(4),
    ]);
    let decode_joined = |r: &crate::traits::SqlRow| -> anyhow::Result<MultiColJoinedRow> {
        crate::decode_sql_row!(r => MultiColJoinedRow {
            id,
            scope: scope_from_cursor,
            tags: crate::traits::RowCursor::json_or_default,
            revision,
        })
    };
    let decoded = decode_joined(&sql_row).unwrap();
    assert_eq!(
        decoded,
        MultiColJoinedRow {
            id: "note-1".into(),
            scope: JoinedScope {
                key: "project:pika".into(),
                kind: "project".into(),
                label: "Pika".into(),
            },
            tags: vec!["s1".into(), "s2".into()],
            revision: 4,
        }
    );
}

#[test]
fn step2_immutable_on_conflict_columns_and_bot_join_cols_as_parity() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    // Verify generated ON CONFLICT DO UPDATE SET clauses omit conflict & immutable columns.
    let nc_sql = NodeChannelRow::upsert_sql();
    assert!(nc_sql.contains("ON CONFLICT(channel) DO UPDATE SET"));
    assert!(!nc_sql.contains("created_at = excluded.created_at"));
    assert!(!nc_sql.contains("channel = excluded.channel"));

    let rp_sql = RelayPresenceRow::upsert_sql();
    assert!(rp_sql.contains("ON CONFLICT(session_id) DO UPDATE SET"));
    assert!(!rp_sql.contains("connected_at = excluded.connected_at"));
    assert!(!rp_sql.contains("session_id = excluded.session_id"));

    let run_sql = BotRunRow::upsert_sql();
    assert!(run_sql.contains("ON CONFLICT(id) DO UPDATE SET"));
    assert!(!run_sql.contains("id = excluded.id"));
    assert!(!run_sql.contains("bot_id = excluded.bot_id"));
    assert!(!run_sql.contains("started_at = excluded.started_at"));

    let need_sql = BotNeedRow::upsert_sql();
    assert!(need_sql.contains("ON CONFLICT(id) DO UPDATE SET"));
    assert!(!need_sql.contains("id = excluded.id"));
    assert!(!need_sql.contains("bot_id = excluded.bot_id"));
    assert!(!need_sql.contains("created_at = excluded.created_at"));

    // Verify cols_as("a") and cols_as("n")
    assert_eq!(
        BotAutomationRow::cols_as("a"),
        "a.id, a.bot_id, a.name, a.prompt, a.trigger_kind, a.schedule_spec, a.timezone, \
         a.event_filter_json, a.permission_mode, a.cwd, a.enabled, a.missed_run_grace_min, \
         a.max_turns, a.last_run_at, a.last_status, a.created_at, a.updated_at"
    );
    assert_eq!(
        BotNeedRow::cols_as("n"),
        "n.id, n.bot_id, n.run_id, n.node_id, n.kind, n.title, n.body, \
         n.metadata_json, n.status, n.resolution, n.created_at, n.resolved_at"
    );

    meta.tx(|tx| {
        // 1. NodeChannelRow immutable created_at on conflict
        let nc1 = NodeChannelRow {
            channel: "ch-imm".into(),
            node_id: "n1".into(),
            node_conn_id: "nc1".into(),
            client_conn_id: "cc1".into(),
            owner_session_hash: Some("sh1".into()),
            owner_token_id: Some("t1".into()),
            created_at: 100,
            last_seen_at: 100,
        };
        upsert_node_channel(tx, &nc1)?;
        let nc2 = NodeChannelRow {
            node_id: "n2".into(),
            node_conn_id: "nc2".into(),
            client_conn_id: "cc2".into(),
            owner_session_hash: None,
            owner_token_id: Some("t2".into()),
            created_at: 999, // immutable: must stay 100
            last_seen_at: 500,
            ..nc1.clone()
        };
        upsert_node_channel(tx, &nc2)?;
        let got_nc = get_node_channel(tx, "ch-imm")?.unwrap();
        assert_eq!(got_nc.created_at, 100);
        assert_eq!(got_nc.node_id, "n2");
        assert_eq!(got_nc.owner_session_hash, None);
        assert_eq!(got_nc.last_seen_at, 500);

        // 2. RelayPresenceRow immutable connected_at on conflict
        let rp1 = RelayPresenceRow {
            session_id: "rp-imm".into(),
            node_id: "n1".into(),
            conn_id: Some("c1".into()),
            token_hash: "th1".into(),
            host: "h1".into(),
            name: Some("old".into()),
            title: None,
            cwd: "/a".into(),
            project: "p1".into(),
            model: None,
            busy: false,
            pi_version: None,
            connected_at: 111,
            state_since: 111,
            last_seen_at: 111,
            remembered_until_ms: 0,
            remembered_seq: 1,
        };
        upsert_relay_presence(tx, &rp1)?;
        let rp2 = RelayPresenceRow {
            node_id: "n2".into(),
            name: Some("new".into()),
            busy: true,
            connected_at: 999, // immutable: must stay 111
            last_seen_at: 222,
            remembered_seq: 5,
            ..rp1.clone()
        };
        upsert_relay_presence(tx, &rp2)?;
        let got_rp = get_relay_presence(tx, "rp-imm")?.unwrap();
        assert_eq!(got_rp.connected_at, 111);
        assert_eq!(got_rp.node_id, "n2");
        assert_eq!(got_rp.name.as_deref(), Some("new"));
        assert!(got_rp.busy);
        assert_eq!(got_rp.remembered_seq, 5);

        // 3. Bots + BotRunRow (bot_id, started_at immutable) + BotNeedRow (id, bot_id, created_at immutable)
        let bot = BotRow {
            id: "bot_orig".into(),
            slug: "orig".into(),
            name: "Orig".into(),
            description: "desc".into(),
            avatar: "av".into(),
            host_node_id: Some("node-join".into()),
            host_generation: 2,
            previous_host_node_id: Some("node-prev".into()),
            host_moved_at: Some(50),
            soul_md: "soul".into(),
            memory_md: "mem".into(),
            prev_memory_md: Some("prev".into()),
            permission_mode: "full".into(),
            default_model: Some("m".into()),
            default_thinking: Some("high".into()),
            default_cwd: Some("/work".into()),
            tools_json: "{}".into(),
            chatrooms_json: "[]".into(),
            look_around_json: "{}".into(),
            memory_upkeep_json: "{}".into(),
            enabled: true,
            revision: 3,
            created_at: 100,
            updated_at: 101,
        };
        insert_bot(tx, &bot)?;

        let run1 = BotRunRow {
            id: "run_imm".into(),
            bot_id: "bot_orig".into(),
            automation_id: Some("auto_full".into()),
            host_node_id: Some("node-join".into()),
            trigger_kind: "cron".into(),
            trigger_ref: Some("ref1".into()),
            permission_mode: "propose-only".into(),
            status: "running".into(),
            session_id: None,
            worker_branch: None,
            summary: None,
            error: None,
            started_at: 1_000,
            finished_at: None,
        };
        upsert_bot_run(tx, &run1)?;
        let run2 = BotRunRow {
            bot_id: "bot_other".into(), // immutable: must stay "bot_orig"
            host_node_id: Some("node-updated".into()),
            status: "succeeded".into(),
            session_id: Some("sess-1".into()),
            worker_branch: Some("br-1".into()),
            summary: Some("done".into()),
            error: Some("none".into()),
            started_at: 9_999, // immutable: must stay 1_000
            finished_at: Some(2_000),
            ..run1.clone()
        };
        upsert_bot_run(tx, &run2)?;
        let got_run = get_bot_run_by_id(tx, "run_imm")?.unwrap();
        assert_eq!(got_run.bot_id, "bot_orig");
        assert_eq!(got_run.started_at, 1_000);
        assert_eq!(got_run.host_node_id.as_deref(), Some("node-updated"));
        assert_eq!(got_run.status, "succeeded");
        assert_eq!(got_run.session_id.as_deref(), Some("sess-1"));
        assert_eq!(got_run.worker_branch.as_deref(), Some("br-1"));
        assert_eq!(got_run.summary.as_deref(), Some("done"));
        assert_eq!(got_run.error.as_deref(), Some("none"));
        assert_eq!(got_run.finished_at, Some(2_000));

        let need1 = BotNeedRow {
            id: "need_imm".into(),
            bot_id: "bot_orig".into(),
            run_id: Some("run_imm".into()),
            host_node_id: Some("node-join".into()),
            kind: "approval".into(),
            title: "Original title".into(),
            body: "Original body".into(),
            metadata_json: r#"{"v":1}"#.into(),
            status: "open".into(),
            resolution: None,
            created_at: 3_000,
            resolved_at: None,
        };
        upsert_bot_need(tx, &need1)?;
        let need2 = BotNeedRow {
            bot_id: "bot_other".into(), // immutable: must stay "bot_orig"
            run_id: Some("run_2".into()),
            host_node_id: Some("node-join-2".into()),
            kind: "question".into(),
            title: "Updated title".into(),
            body: "Updated body".into(),
            metadata_json: r#"{"v":2}"#.into(),
            status: "resolved".into(),
            resolution: Some("approved".into()),
            created_at: 8_888, // immutable: must stay 3_000
            resolved_at: Some(4_000),
            ..need1.clone()
        };
        upsert_bot_need(tx, &need2)?;
        let got_need = get_bot_need_by_id(tx, "need_imm")?.unwrap();
        assert_eq!(got_need.id, "need_imm");
        assert_eq!(got_need.bot_id, "bot_orig");
        assert_eq!(got_need.created_at, 3_000);
        assert_eq!(got_need.run_id.as_deref(), Some("run_2"));
        assert_eq!(got_need.host_node_id.as_deref(), Some("node-join-2"));
        assert_eq!(got_need.kind, "question");
        assert_eq!(got_need.title, "Updated title");
        assert_eq!(got_need.body, "Updated body");
        assert_eq!(got_need.metadata_json, r#"{"v":2}"#);
        assert_eq!(got_need.status, "resolved");
        assert_eq!(got_need.resolution.as_deref(), Some("approved"));
        assert_eq!(got_need.resolved_at, Some(4_000));

        // 4. Full-field parity on list_bot_automations_for_node (cols_as("a"))
        //    and list_bot_needs_for_node (cols_as("n")) with ALL optional fields populated
        let full_auto = BotAutomationRow {
            id: "auto_full".into(),
            bot_id: "bot_orig".into(),
            name: "Full Auto".into(),
            prompt: "Do everything".into(),
            trigger_kind: "event".into(),
            schedule_spec: "*/15 * * * *".into(),
            timezone: "America/Los_Angeles".into(),
            event_filter_json: r#"{"events":["push"]}"#.into(),
            permission_mode: Some("propose-only".into()),
            cwd: Some("/repo/app".into()),
            enabled: false,
            missed_run_grace_min: 120,
            max_turns: 42,
            last_run_at: Some(5_000),
            last_status: Some("failed".into()),
            created_at: 2_000,
            updated_at: 5_001,
        };
        insert_bot_automation(tx, &full_auto)?;
        assert_eq!(
            list_bot_automations_for_node(tx, "node-join", 10)?,
            vec![full_auto]
        );

        // `bot_orig` is hosted on "node-join", so list_bot_needs_for_node("node-join")
        // returns `got_need` with every field decoded via `BotNeedRow::cols_as("n")`.
        assert_eq!(
            list_bot_needs_for_node(tx, "node-join", 10)?,
            vec![got_need]
        );

        // Also verify StreamToolCallRow decode parity
        let stc = StreamToolCallRow {
            sid: 99,
            call_id: "call_1".into(),
            call_seq: Some(5),
            turn_idx: Some(2),
            name: Some("bash".into()),
            started_at: Some(1_234),
            part: Some(1),
            is_memory: true,
        };
        upsert_stream_tool_call_assistant(tx, &stc)?;
        assert_eq!(get_stream_tool_call(tx, 99, "call_1")?, Some(stc));
        Ok(())
    })
    .unwrap();
}
