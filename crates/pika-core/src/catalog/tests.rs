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
        // 57 non-derived state tables
        "settings",
        "auth_sessions",
        "pkce_codes",
        "rate_limits",
        "nodes",
        "node_document_access",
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
        "relay_room_message_deletes",
        "relay_cloud_deliveries",
        "relay_events",
        "relay_mailbox",
        "relay_boards",
        "relay_handles",
        "projects",
        "project_repos",
        "visitor_views",
        "owner_tokens",
        "node_channels",
        "relay_presence",
        "telemetry_hourly",
        "telemetry_anomalies",
        "workspaces",
        "node_agents",
        "agent_reads",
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
        "bot_items",
        "waits",
        "revoked_node_tokens",
        "attention_items",
        "attention_closed",
        "cloud_agent_turn_bindings",
        "cloud_release_barriers",
        "cloud_agent_session_watermarks",
        "cloud_agent_inbox",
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
    assert_eq!(expected.len(), 89);
    assert_eq!(NON_DERIVED_TABLES.len(), 62);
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
        "bot_webhook_deliveries",
        "bot_runs",
        "bot_needs",
    ] {
        assert!(!tables.contains(removed), "legacy table {removed} must be removed");
    }
    assert_eq!(tables.len(), 89);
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
        "agent_reads",
        "projects",
        "project_repos",
        "pkce_codes",
        "rate_limits",
        "relay_presence",
        "relay_handles",
        "relay_cloud_deliveries",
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
        "bot_items",
        "waits",
        "revoked_node_tokens",
        "attention_items",
        "attention_closed",
        "cloud_agent_turn_bindings",
        "cloud_release_barriers",
        "cloud_agent_session_watermarks",
        "cloud_agent_inbox",
        "cloud_conversations",
        "deleted_cloud_conversations",
        "withdrawn_cloud_sessions",
        "pending_cloud_purges",
        "cloud_idempotency_keys",
        "cloud_memory_saves",
        "node_document_access",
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
        "idx_project_repos_legacy_default",
        "idx_project_repos_repo_key",
        "idx_project_repos_rebound",
        "idx_node_agents_workspace",
        "idx_node_agents_project_active",
        "idx_relay_rooms_workspace",
        "idx_relay_rooms_project",
        "idx_relay_rooms_kind_archived",
        "idx_relay_cloud_deliveries_due",
        "idx_relay_cloud_deliveries_rate",
        "search_hot_doc",
        "retired_objects_due",
        "node_channels_token",
        "relay_presence_conn",
        "relay_presence_token",
        "relay_presence_remembered",
        "session_links_dream",
        "session_links_arena",
        "session_links_arena_flag",
        "idx_session_arena_matches_order",
        "idx_bot_slugs_bot_status",
        "idx_bot_projects_project",
        "idx_bot_automations_due",
        "idx_bot_automations_next_run",
        "idx_bot_schedule_claims_bot_status",
        "idx_bot_schedule_claims_dispatched_last_attempt",
        "idx_bot_webhooks_bot",
        "idx_bot_webhook_outbox_pending",
        "idx_bot_webhook_outbox_bot",
        "idx_bot_usage_sources_bot_period",
        "idx_cloud_abort_outbox_bot_retry",
        "idx_cloud_abort_outbox_pending_retry",
        "idx_bot_node_epoch_acks_bot",
        "idx_waits_state_deadline",
        "idx_waits_kind_node_state",
        "idx_waits_conv_state",
        "idx_waits_bot_state",
        "idx_attention_items_state_updated",
        "idx_attention_items_bot_state",
        "idx_attention_items_conv",
        "idx_attention_items_agent_question_due",
        "idx_attention_items_seq",
        "idx_attention_items_bot_question",
        "idx_attention_items_agent_question_node",
        "idx_attention_closed_seq",
        "idx_session_models_sid",
        "idx_session_day_sid",
        "idx_session_activity_day_sid",
        "idx_tool_day_sid",
        "idx_session_commands_sid",
        "idx_stream_tool_calls_memory",
        "idx_relay_mailbox_session_seq",
        "idx_relay_mailbox_sent_at",
        "idx_relay_mailbox_room",
        "idx_relay_room_messages_id",
        "idx_segments_object",
        "idx_segments_sidecar",
        "idx_tail_chunks_staged_object",
        "idx_retired_objects_prefix_key",
        "idx_cloud_conversations_list",
        "idx_cloud_conversations_init_deadline",
        "idx_cloud_conversations_repair_deadline",
        "idx_cloud_conversations_bot_active",
        "idx_cloud_conversations_logical_key",
        "idx_cloud_conversations_released_expiry",
        "idx_cloud_conversations_release_after",
        "idx_cloud_conversations_release_next_attempt",
        "idx_cloud_agent_inbox_conv_wake",
        "idx_cloud_agent_turn_bindings_conv_session",
        "idx_cloud_release_barriers_deadline",
        "idx_pending_cloud_purges_due",
        "idx_cloud_idempotency_expires",
        "idx_cloud_memory_saves_rate",
        "streams_seal_due",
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
            scope: None,
        };
        insert_owner_token(tx, &tok)?;
        touch_owner_token(tx, "tok1", 200, Some("127.0.0.1"))?;
        let got_tok = get_owner_token_by_hash(tx, "abc")?.unwrap();
        assert_eq!(got_tok.last_seen_at, Some(200));
        assert_eq!(got_tok.scope, None);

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
fn bots_v2_catalog_crud_slugs_projects_webhooks_and_cascade_delete() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    meta.tx(|tx| {
        let t0: i64 = 1_765_152_000_000;
        let bot = BotV2Row {
            bot_id: "bot_1".into(),
            slug: "gardener".into(),
            name: "Gardener".into(),
            description: "Keeps repo tidy".into(),
            avatar: String::new(),
            soul_md: "# Soul".into(),
            preset: "proposer".into(),
            enabled: true,
            paused: false,
            bot_epoch: 1,
            default_model: Some("claude-sonnet".into()),
            default_thinking: None,
            budget_cap_usd_micros: Some(5_000_000),
            budget_cap_tokens: Some(1_000_000),
            budget_period: "monthly".into(),
            block_unpriced_models: false,
            created_at: t0,
            updated_at: t0,
        };
        insert_bot(tx, &bot)?;
        assert_eq!(get_bot_by_id(tx, "bot_1")?, Some(bot.clone()));
        assert_eq!(get_bot_by_slug(tx, "gardener")?, Some(bot.clone()));

        // Rename slug: old slug becomes tombstone alongside active slug (NO UNIQUE(bot_id)!)
        let renamed = rename_bot_slug_tx(tx, "bot_1", "caretaker", t0 + 100)?;
        assert_eq!(renamed.slug, "caretaker");
        assert_eq!(renamed.status, "active");
        assert_eq!(get_bot_by_slug(tx, "gardener")?, None);
        assert_eq!(get_bot_slug(tx, "gardener")?.unwrap().status, "tombstone");
        assert_eq!(get_bot_by_slug(tx, "caretaker")?.unwrap().bot_id, "bot_1");
        assert_eq!(list_bot_slugs(tx, "bot_1")?.len(), 2);

        // M:N bot_projects
        grant_bot_project(tx, "bot_1", "proj_a", t0)?;
        grant_bot_project(tx, "bot_1", "proj_b", t0)?;
        assert!(bot_has_project(tx, "bot_1", "proj_a")?);
        assert_eq!(list_bot_projects(tx, "bot_1")?, vec!["proj_a", "proj_b"]);
        assert_eq!(list_project_bots(tx, "proj_a")?, vec!["bot_1"]);
        assert!(revoke_bot_project(tx, "bot_1", "proj_b")?);
        assert_eq!(list_bot_projects(tx, "bot_1")?, vec!["proj_a"]);

        let auto = BotAutomationV2Row {
            id: "auto_1".into(),
            bot_id: "bot_1".into(),
            name: "Daily".into(),
            prompt: "Inspect PRs".into(),
            trigger_kind: "cron".into(),
            schedule_spec: "0 9 * * *".into(),
            timezone: "UTC".into(),
            project_id: Some("proj_a".into()),
            conversation_mode: "persistent".into(),
            overlap_policy: "skip".into(),
            max_turns: 24,
            enabled: true,
            revoked: false,
            missed_run_grace_min: 60,
            schedule_rev: 1,
            next_run_at: Some(t0 + 60_000),
            last_conv_id: None,
            last_status: None,
            created_at: t0,
            updated_at: t0,
        };
        insert_bot_automation(tx, &auto)?;
        assert_eq!(list_bot_automations(tx, "bot_1", 10)?, vec![auto]);

        let hook = BotWebhookV2Row {
            id: "whk_1".into(),
            bot_id: "bot_1".into(),
            automation_id: Some("auto_1".into()),
            name: "GH".into(),
            provider: "github".into(),
            secret_enc: r#"{"v":1,"alg":"aes-256-gcm","nonce":"aa","ct":"bb"}"#.into(),
            secret_preview: "••••1234".into(),
            event_filter_json: "{}".into(),
            project_id: Some("proj_a".into()),
            enabled: true,
            created_at: t0,
            updated_at: t0,
            last_delivery_at: None,
        };
        insert_bot_webhook(tx, &hook)?;

        let outbox = BotWebhookOutboxRow {
            receipt_id: "rcpt_1".into(),
            webhook_id: "whk_1".into(),
            bot_id: "bot_1".into(),
            dedup_key: "p:abc123".into(),
            conv_id: "cc_wh_1".into(),
            frozen_admission_id: "adm_1".into(),
            serialized_envelope: r#"{"event":"push"}"#.into(),
            content_digest: "deadbeef".into(),
            status: "pending".into(),
            expires_at: t0 + 3_600_000,
            created_at: t0,
            updated_at: t0,
        };
        let (row1, ins1) = insert_bot_webhook_outbox_idempotent(tx, &outbox)?;
        assert!(ins1);
        assert_eq!(row1, outbox);
        // Duplicate (webhook_id, dedup_key) returns existing row without inserting a second row
        let mut dup = outbox.clone();
        dup.receipt_id = "rcpt_2".into();
        let (row2, ins2) = insert_bot_webhook_outbox_idempotent(tx, &dup)?;
        assert!(!ins2);
        assert_eq!(row2.receipt_id, "rcpt_1");
        assert_eq!(list_pending_bot_webhook_outbox(tx, t0 + 1_000, 10)?.len(), 1);
        assert_eq!(expire_bot_webhook_outbox(tx, t0 + 3_600_000)?, 1);
        assert!(list_pending_bot_webhook_outbox(tx, t0 + 3_600_000, 10)?.is_empty());

        assert!(delete_bot_cascade(tx, "bot_1", t0 + 5_000)?.0);
        assert!(get_bot_by_id(tx, "bot_1")?.is_none());
        assert!(get_bot_by_slug(tx, "caretaker")?.is_none());
        assert!(list_bot_projects(tx, "bot_1")?.is_empty());
        assert!(list_bot_automations(tx, "bot_1", 10)?.is_empty());
        assert!(list_bot_webhooks(tx, "bot_1", 10)?.is_empty());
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

    // Verify cols_as("a") and cols_as("p")
    assert_eq!(
        BotAutomationV2Row::cols_as("a"),
        "a.id, a.bot_id, a.name, a.prompt, a.trigger_kind, a.schedule_spec, a.timezone, \
         a.project_id, a.conversation_mode, a.overlap_policy, a.max_turns, a.enabled, a.revoked, \
         a.missed_run_grace_min, a.schedule_rev, a.next_run_at, a.last_conv_id, a.last_status, \
         a.created_at, a.updated_at"
    );
    assert_eq!(
        ProjectRow::cols_as("p"),
        "p.id, p.name, p.collapsed, p.published, p.created_at, p.updated_at"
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

        // 3. Full-field join parity on `list_due_bot_automations` (cols_as("a"))
        //    and `list_projects_for_repo` (cols_as("p"))
        let bot = BotV2Row {
            bot_id: "bot_orig".into(),
            slug: "orig".into(),
            name: "Orig".into(),
            description: "desc".into(),
            avatar: "av".into(),
            soul_md: "soul".into(),
            preset: "operator".into(),
            enabled: true,
            paused: false,
            bot_epoch: 1,
            default_model: Some("m".into()),
            default_thinking: Some("high".into()),
            budget_cap_usd_micros: Some(1_000_000),
            budget_cap_tokens: Some(500_000),
            budget_period: "daily".into(),
            block_unpriced_models: true,
            created_at: 100,
            updated_at: 101,
        };
        insert_bot(tx, &bot)?;
        let full_auto = BotAutomationV2Row {
            id: "auto_full".into(),
            bot_id: "bot_orig".into(),
            name: "Full Auto".into(),
            prompt: "Do everything".into(),
            trigger_kind: "cron".into(),
            schedule_spec: "*/15 * * * *".into(),
            timezone: "America/Los_Angeles".into(),
            project_id: Some("proj_1".into()),
            conversation_mode: "fresh".into(),
            overlap_policy: "queue_one".into(),
            max_turns: 42,
            enabled: true,
            revoked: false,
            missed_run_grace_min: 120,
            schedule_rev: 2,
            next_run_at: Some(5_000),
            last_conv_id: Some("cc_prev".into()),
            last_status: Some("settled".into()),
            created_at: 2_000,
            updated_at: 5_001,
        };
        insert_bot_automation(tx, &full_auto)?;
        assert_eq!(list_due_bot_automations(tx, 6_000, 10)?, vec![full_auto]);

        let proj = ProjectRow {
            id: "proj_1".into(),
            name: Some("Pika Core".into()),
            collapsed: true,
            published: true,
            created_at: 100,
            updated_at: 200,
        };
        create_project(tx, &proj)?;
        link_project_repo(tx, "proj_1", "repo:https://github.com/org/pika", true, 200)?;
        assert_eq!(
            list_projects_for_repo(tx, "repo:https://github.com/org/pika")?,
            vec![proj]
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

#[test]
fn cloud_agent_turn_bindings_and_three_sink_inbox_invariants() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| {
        init_schema(tx)?;
        let bot = BotV2Row {
            bot_id: "bot_ev1".into(),
            slug: "ev-bot".into(),
            name: "Event Bot".into(),
            description: String::new(),
            avatar: String::new(),
            soul_md: String::new(),
            preset: "proposer".into(),
            enabled: true,
            paused: false,
            bot_epoch: 2,
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: "monthly".into(),
            block_unpriced_models: false,
            created_at: 100,
            updated_at: 100,
        };
        insert_bot(tx, &bot)?;

        let binding = CloudAgentTurnBindingRow {
            node_id: "node_auth".into(),
            session_id: "sess_1".into(),
            controller_gen: 1,
            issuing_admission_id: "adm_1".into(),
            conversation_id: "cc_bot1".into(),
            bot_id: Some("bot_ev1".into()),
            bot_epoch: Some(2),
            trigger_kind: "owner_chat".into(),
            trust_class: "owner_trusted".into(),
            project_id: Some("proj_a".into()),
            target_doc_id: None,
            target_room: None,
            parent_hops: 1,
            allowed_memory_scopes_json: r#"["bot:bot_ev1","project:proj_a"]"#.into(),
            created_at: 1_000,
            updated_at: 1_000,
        };
        record_cloud_agent_turn_binding_tx(tx, &binding)?;
        assert_eq!(
            get_cloud_agent_turn_binding(tx, "node_auth", "sess_1", 1)?,
            Some(binding.clone())
        );
        assert_eq!(
            get_cloud_agent_turn_binding_by_admission(tx, "adm_1")?,
            Some(binding)
        );

        // 1. Out-of-order seq=2 arrives first: applies catalog, enqueues wake, records usage.
        let ev2 = ingest_cloud_agent_event_tx(
            tx,
            &IngestCloudAgentEventParams {
                authenticated_node_id: "node_auth".into(),
                session_id: "sess_1".into(),
                controller_gen: 1,
                event_seq: 2,
                conversation_id: None,
                bot_id: None,
                bot_epoch: Some(2),
                admission_id: None,
                op_id: None,
                human_hinted: true,
                handed_off: false,
                summary: Some("seq 2 done".into()),
                event_type: None,
                agent_id: None,
                question: None,
                usage: Some(CloudAgentEventUsageInput {
                    turn_uuid: "turn_2".into(),
                    usd_micros: 1500,
                    tokens: 400,
                    pricing_status: BotUsagePricingStatus::Priced,
                    price_source_version: "v1".into(),
                    period_key: Some("2026-12".into()),
                }),
            },
            2_000,
        )?;
        assert!(!ev2.already_seen);
        assert!(ev2.catalog_applied);
        assert!(ev2.wake_enqueued);
        assert!(ev2.usage_recorded);
        assert_eq!(
            ev2.row.occurrence_id.as_deref(),
            Some("agent_ev:node_auth:sess_1:1:2")
        );
        assert!(ev2.row.human_hinted);

        // 2. Duplicate seq=2 is idempotent and does NOT double-bill usage.
        let dup2 = ingest_cloud_agent_event_tx(
            tx,
            &IngestCloudAgentEventParams {
                authenticated_node_id: "node_auth".into(),
                session_id: "sess_1".into(),
                controller_gen: 1,
                event_seq: 2,
                conversation_id: None,
                bot_id: None,
                bot_epoch: Some(2),
                admission_id: None,
                op_id: None,
                human_hinted: true,
                handed_off: false,
                summary: Some("seq 2 done".into()),
                event_type: None,
                agent_id: None,
                question: None,
                usage: Some(CloudAgentEventUsageInput {
                    turn_uuid: "turn_2".into(),
                    usd_micros: 1500,
                    tokens: 400,
                    pricing_status: BotUsagePricingStatus::Priced,
                    price_source_version: "v1".into(),
                    period_key: Some("2026-12".into()),
                }),
            },
            2_100,
        )?;
        assert!(dup2.already_seen);
        assert!(!dup2.usage_recorded);

        // 3. Delayed stale-epoch (bot_epoch=1 < bot.bot_epoch=2) out-of-order seq=1 arrives:
        //    catalog is skipped (seq 1 < max_seen 2), wake is skipped (stale epoch),
        //    YET Sink 3 usage STILL records into append-only ledger!
        let ev1 = ingest_cloud_agent_event_tx(
            tx,
            &IngestCloudAgentEventParams {
                authenticated_node_id: "node_auth".into(),
                session_id: "sess_1".into(),
                controller_gen: 1,
                event_seq: 1,
                conversation_id: None,
                bot_id: None,
                bot_epoch: Some(1),
                admission_id: None,
                op_id: None,
                human_hinted: false,
                handed_off: false,
                summary: Some("stale seq 1".into()),
                event_type: None,
                agent_id: None,
                question: None,
                usage: Some(CloudAgentEventUsageInput {
                    turn_uuid: "turn_1".into(),
                    usd_micros: 500,
                    tokens: 100,
                    pricing_status: BotUsagePricingStatus::Priced,
                    price_source_version: "v1".into(),
                    period_key: Some("2026-12".into()),
                }),
            },
            2_200,
        )?;
        assert!(!ev1.already_seen);
        assert!(!ev1.catalog_applied);
        assert_eq!(ev1.row.catalog_status, "skipped");
        assert!(!ev1.wake_enqueued);
        assert_eq!(ev1.row.wake_status, "skipped");
        assert!(ev1.usage_recorded);

        let wm = get_cloud_agent_session_watermark(tx, "node_auth", "sess_1")?.unwrap();
        assert_eq!((wm.max_seen_gen, wm.max_seen_seq), (1, 2));
        assert_eq!((wm.catalog_gen, wm.catalog_seq), (1, 2));

        let ledger = get_bot_budget_ledger(tx, "bot_ev1", "2026-12")?.unwrap();
        assert_eq!(ledger.usd_micros, 2000);
        assert_eq!(ledger.tokens, 500);

        // 4. Wake lifecycle transitions: pending -> wake_in_flight -> delivered.
        // A normal result waits until the oldest untried result of its chat is 15 s old.
        assert!(list_pending_cloud_agent_wakes(tx, 2_300, 10)?.is_empty());
        let due = 2_000 + AGENT_RESULT_WINDOW_MS;
        let pending = list_pending_cloud_agent_wakes(tx, due, 10)?;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].event_seq, 2);
        assert!(mark_cloud_agent_wake_in_flight_tx(tx, "node_auth", "sess_1", 1, 2, due)?);
        assert!(settle_cloud_agent_wake_tx(tx, "node_auth", "sess_1", 1, 2, "delivered", due + 100)?);
        assert!(list_pending_cloud_agent_wakes(tx, 2_400, 10)?.is_empty());

        // 5. Pause drain status additively exposes acked_node_ids & known_node_ids
        tx.execute(
            "INSERT INTO nodes (id, name, token_hash, created_at) VALUES ('n1', 'One', 'h1', 100), ('n2', 'Two', 'h2', 100)",
            &[],
        )?;
        let _ = pause_bot_tx(tx, "bot_ev1", 2_500)?;
        record_node_bot_epoch_ack_tx(tx, "n1", "bot_ev1", 3, 2_600)?;
        let status = compute_bot_pause_drain_status(tx, "bot_ev1", &["n1"])?.unwrap();
        assert_eq!(status.acked_node_ids, vec!["n1".to_owned()]);
        assert_eq!(status.known_node_ids, vec!["n1".to_owned(), "n2".to_owned()]);
        assert_eq!(status.offline_nodes.len(), 1);
        assert_eq!(status.offline_nodes[0].node_id, "n2");
        assert!(status.cascade_drained);
        Ok(())
    })
    .unwrap();
}

#[test]
fn cloud_agent_event_fallback_promotes_pending_binding_and_blocks_cross_node_spoofing() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| {
        init_schema(tx)?;
        let bot = BotV2Row {
            bot_id: "bot_fb".into(),
            slug: "fb-bot".into(),
            name: "Fallback Bot".into(),
            description: String::new(),
            avatar: String::new(),
            soul_md: String::new(),
            preset: "proposer".into(),
            enabled: true,
            paused: false,
            bot_epoch: 1,
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: "monthly".into(),
            block_unpriced_models: false,
            created_at: 100,
            updated_at: 100,
        };
        insert_bot(tx, &bot)?;

        let pending_op = CloudAgentTurnBindingRow {
            node_id: "node_good".into(),
            session_id: "pending:op_spawn_1".into(),
            controller_gen: 1,
            issuing_admission_id: "adm_fb_1".into(),
            conversation_id: "cc_fb_1".into(),
            bot_id: Some("bot_fb".into()),
            bot_epoch: Some(1),
            trigger_kind: "owner_chat".into(),
            trust_class: "owner_trusted".into(),
            project_id: Some("proj_fb".into()),
            target_doc_id: None,
            target_room: None,
            parent_hops: 0,
            allowed_memory_scopes_json: r#"["bot:bot_fb"]"#.into(),
            created_at: 1_000,
            updated_at: 1_000,
        };
        let pending_adm = CloudAgentTurnBindingRow {
            session_id: "pending:op_spawn_2".into(),
            issuing_admission_id: "adm_fb_2".into(),
            conversation_id: "cc_fb_2".into(),
            ..pending_op.clone()
        };
        record_cloud_agent_turn_binding_tx(tx, &pending_op)?;
        record_cloud_agent_turn_binding_tx(tx, &pending_adm)?;

        // Cross-node spoofing: node_evil guesses BOTH op_id and admission_id of node_good ->
        // MUST NOT steal or delete node_good's pending binding.
        let spoof = ingest_cloud_agent_event_tx(
            tx,
            &IngestCloudAgentEventParams {
                authenticated_node_id: "node_evil".into(),
                session_id: "sess_stolen".into(),
                controller_gen: 1,
                event_seq: 1,
                conversation_id: None,
                bot_id: None,
                bot_epoch: Some(1),
                admission_id: Some("adm_fb_1".into()),
                op_id: Some("op_spawn_1".into()),
                human_hinted: false,
                handed_off: false,
                summary: Some("spoofed".into()),
                event_type: None,
                agent_id: None,
                question: None,
                usage: None,
            },
            2_000,
        )?;
        assert!(!spoof.wake_enqueued);
        assert_eq!(spoof.row.wake_status, "skipped");
        assert!(spoof.row.conversation_id.is_none());
        assert!(get_pending_cloud_agent_turn_binding(tx, "node_good", "pending:op_spawn_1")?.is_some());
        assert!(get_cloud_agent_turn_binding_by_node_and_admission(tx, "node_evil", "adm_fb_1")?.is_none());

        // Fallback via op_id on authenticated node_good promotes pending:op_spawn_1 and deletes placeholder.
        let by_op = ingest_cloud_agent_event_tx(
            tx,
            &IngestCloudAgentEventParams {
                authenticated_node_id: "node_good".into(),
                session_id: "sess_promoted_op".into(),
                controller_gen: 1,
                event_seq: 1,
                conversation_id: None,
                bot_id: None,
                bot_epoch: None,
                admission_id: None,
                op_id: Some("op_spawn_1".into()),
                human_hinted: false,
                handed_off: false,
                summary: Some("done via op fallback".into()),
                event_type: None,
                agent_id: None,
                question: None,
                usage: None,
            },
            2_100,
        )?;
        assert!(by_op.wake_enqueued);
        assert_eq!(by_op.row.wake_status, "pending");
        assert_eq!(by_op.row.conversation_id.as_deref(), Some("cc_fb_1"));
        assert_eq!(by_op.row.bot_id.as_deref(), Some("bot_fb"));
        assert_eq!(by_op.row.bot_epoch, Some(1));
        assert!(get_pending_cloud_agent_turn_binding(tx, "node_good", "pending:op_spawn_1")?.is_none());
        assert!(get_cloud_agent_turn_binding(tx, "node_good", "sess_promoted_op", 1)?.is_some());

        // delete_pending_cloud_agent_turn_binding_tx refuses to delete non-pending bindings.
        assert_eq!(
            delete_pending_cloud_agent_turn_binding_tx(tx, "node_good", "sess_promoted_op")?,
            0
        );
        assert!(get_cloud_agent_turn_binding(tx, "node_good", "sess_promoted_op", 1)?.is_some());

        // Fallback via admission_id on authenticated node_good promotes pending:op_spawn_2 and deletes placeholder.
        let by_adm = ingest_cloud_agent_event_tx(
            tx,
            &IngestCloudAgentEventParams {
                authenticated_node_id: "node_good".into(),
                session_id: "sess_promoted_adm".into(),
                controller_gen: 1,
                event_seq: 1,
                conversation_id: None,
                bot_id: None,
                bot_epoch: Some(1),
                admission_id: Some("adm_fb_2".into()),
                op_id: None,
                human_hinted: false,
                handed_off: false,
                summary: Some("done via admission fallback".into()),
                event_type: None,
                agent_id: None,
                question: None,
                usage: None,
            },
            2_200,
        )?;
        assert!(by_adm.wake_enqueued);
        assert_eq!(by_adm.row.wake_status, "pending");
        assert_eq!(by_adm.row.conversation_id.as_deref(), Some("cc_fb_2"));
        assert!(get_pending_cloud_agent_turn_binding(tx, "node_good", "pending:op_spawn_2")?.is_none());
        assert!(get_cloud_agent_turn_binding(tx, "node_good", "sess_promoted_adm", 1)?.is_some());
        Ok(())
    })
    .unwrap();
}

#[test]
fn owner_token_scope_upgrades_an_old_table() {
    let meta = RusqliteMeta::in_memory().unwrap();

    // An `owner_tokens` table from before the `scope` column, with one existing full token.
    meta.tx(|tx| {
        tx.execute_batch(
            "CREATE TABLE owner_tokens (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                token_hash TEXT NOT NULL UNIQUE,
                created_at INTEGER NOT NULL,
                last_seen_at INTEGER,
                last_ip TEXT
            ) WITHOUT ROWID;
            INSERT INTO owner_tokens (id, name, token_hash, created_at)
                VALUES ('tok_old', 'desktop', 'hash_old', 100);",
        )?;
        Ok(())
    })
    .unwrap();

    // Upgrade twice: the guarded migration runs once and keeps the old row as a full token.
    meta.tx(|tx| init_schema(tx)).unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    meta.read(|r| {
        assert_eq!(
            get_u64_setting(r, SETTING_OWNER_TOKENS_SCOPE_ADDED)?,
            Some(1),
            "the guarded additive migration must record its setting"
        );
        let ddl: String = r
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'owner_tokens'",
                &[],
            )?
            .expect("owner_tokens table must exist");
        assert!(ddl.contains("scope TEXT"), "owner_tokens must gain scope: {ddl}");
        let row = get_owner_token_by_hash(r, "hash_old")?.expect("old token row must survive");
        assert_eq!(row.name, "desktop");
        assert_eq!(row.scope, None, "an existing token stays a full token");
        Ok(())
    })
    .unwrap();
}

#[test]
fn migration_adds_cloud_conversations_release_next_attempt_at_column() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    // Simulate an existing database created before the `Astra P1-6` backoff column: drop the
    // `cloud_conversations` table, recreate the exact pre-change v2 DDL (without
    // `release_next_attempt_at`), and clear the guarded migration key.
    meta.tx(|tx| {
        tx.execute_batch("DROP TABLE cloud_conversations;")?;
        let legacy_ddl = CLOUD_CONVERSATIONS_V2_SCHEMA_SQL
            .replace("    release_next_attempt_at INTEGER,\n", "")
            .replace(
                r#"CREATE INDEX IF NOT EXISTS idx_cloud_conversations_release_next_attempt
    ON cloud_conversations(release_next_attempt_at ASC, id ASC)
    WHERE lifecycle_state = 'active' AND owner_kind = 'bot_automated' AND release_next_attempt_at IS NOT NULL;
"#,
                "",
            );
        assert!(!legacy_ddl.contains("release_next_attempt_at"));
        tx.execute_batch(&legacy_ddl)?;
        tx.execute(
            "DELETE FROM settings WHERE key = ?1",
            sql_params!(SETTING_MIGRATION_CLOUD_CONV_RELEASE_BACKOFF),
        )?;
        Ok(())
    })
    .unwrap();

    // Upgrade + idempotent re-run must add the column exactly once without PRAGMA.
    meta.tx(|tx| init_schema(tx)).unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    meta.read(|r| {
        assert_eq!(
            get_u64_setting(r, SETTING_MIGRATION_CLOUD_CONV_RELEASE_BACKOFF)?,
            Some(1),
            "guarded additive migration must record its setting"
        );
        let ddl: String = r
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cloud_conversations'",
                &[],
            )?
            .expect("cloud_conversations table must exist");
        assert!(
            ddl.contains("release_next_attempt_at"),
            "legacy cloud_conversations must gain release_next_attempt_at: {ddl}"
        );
        let _rows = r.query("SELECT release_next_attempt_at FROM cloud_conversations LIMIT 1", &[])?;
        Ok(())
    })
    .unwrap();
}

#[test]
fn migration_4_drops_relay_rooms_project_key_unique_and_allows_n_rooms_per_project() {
    let meta = RusqliteMeta::in_memory().unwrap();

    // Simulate a pre-Migration 4 database with a UNIQUE index on `relay_rooms(project_key)`.
    meta.tx(|tx| {
        tx.execute_batch(
            "CREATE TABLE relay_rooms (
                name TEXT PRIMARY KEY,
                topic TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                representative TEXT,
                next_seq INTEGER NOT NULL,
                kind TEXT NOT NULL DEFAULT 'custom' CHECK (kind IN ('workspace', 'project', 'custom')),
                workspace_id TEXT,
                project_key TEXT,
                archived_at INTEGER
            ) WITHOUT ROWID;
            CREATE UNIQUE INDEX idx_relay_rooms_project
                ON relay_rooms (project_key) WHERE project_key IS NOT NULL;
            INSERT INTO relay_rooms (name, created_at, updated_at, next_seq, kind, project_key)
                VALUES ('room-one', 100, 100, 1, 'custom', 'proj_shared');",
        )?;
        // Before Migration 4, inserting a second room for the same `project_key` fails UNIQUE.
        assert!(
            tx.execute(
                "INSERT INTO relay_rooms (name, created_at, updated_at, next_seq, kind, project_key)
                 VALUES ('room-two', 100, 100, 1, 'custom', 'proj_shared')",
                &[],
            )
            .is_err()
        );
        Ok(())
    })
    .unwrap();

    // Run `init_schema` (executes Migration 4 idempotently).
    meta.tx(|tx| init_schema(tx)).unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    meta.tx(|tx| {
        assert_eq!(
            get_u64_setting(tx, SETTING_MIGRATION_ROOMS_DROP_PROJECT_KEY_UNIQUE)?,
            Some(1)
        );
        let storage_key = tx
            .query_scalar::<String>(
                "SELECT storage_key FROM relay_rooms WHERE name = 'room-one'",
                &[],
            )?
            .expect("room-one survives the storage_key migration");
        assert_eq!(storage_key, "", "existing rooms fall back to their name as storage key");
        let idx_sql = tx
            .query_scalar::<String>(
                "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_relay_rooms_project' LIMIT 1",
                &[],
            )?
            .expect("idx_relay_rooms_project must exist");
        assert!(
            !idx_sql.to_ascii_uppercase().contains("UNIQUE"),
            "idx_relay_rooms_project must be non-unique after Migration 4: {idx_sql}"
        );
        // Multiple rooms sharing the exact same logical project_key now succeed!
        tx.execute(
            "INSERT INTO relay_rooms (name, created_at, updated_at, next_seq, kind, project_key)
             VALUES ('room-two', 200, 200, 1, 'custom', 'proj_shared'),
                    ('room-three', 300, 300, 1, 'custom', 'proj_shared')",
            &[],
        )?;
        assert_eq!(
            tx.query_scalar::<String>(
                "SELECT storage_key FROM relay_rooms WHERE name = 'room-two'",
                &[],
            )?
            .as_deref(),
            Some(""),
            "a room inserted without a storage key gets the empty default"
        );
        let count = tx.query_count(
            "SELECT COUNT(*) FROM relay_rooms WHERE project_key = 'proj_shared'",
            &[],
        )?;
        assert_eq!(count, 3);
        Ok(())
    })
    .unwrap();
}

#[test]
fn bot_slugs_active_lookup_reserved_rejection_and_tombstone_coexistence() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    meta.tx(|tx| {
        for reserved in ["all", "ALL", "everyone", "Everyone"] {
            assert!(is_reserved_bot_slug(reserved));
            let bad = BotV2Row {
                bot_id: "bot_bad".into(),
                slug: reserved.into(),
                name: "Bad".into(),
                description: String::new(),
                avatar: String::new(),
                soul_md: String::new(),
                preset: "proposer".into(),
                enabled: true,
                paused: false,
                bot_epoch: 1,
                default_model: None,
                default_thinking: None,
                budget_cap_usd_micros: None,
                budget_cap_tokens: None,
                budget_period: "monthly".into(),
                block_unpriced_models: false,
                created_at: 100,
                updated_at: 100,
            };
            assert!(insert_bot(tx, &bad).is_err(), "reserved slug {reserved} must fail");
            assert!(upsert_bot_slug_active(tx, reserved, "bot_bad", 100).is_err());
            assert_eq!(resolve_active_bot_by_slug(tx, reserved)?, None);
        }

        let bot = BotV2Row {
            bot_id: "bot_s1".into(),
            slug: "gardener".into(),
            name: "Gardener".into(),
            description: String::new(),
            avatar: String::new(),
            soul_md: String::new(),
            preset: "proposer".into(),
            enabled: true,
            paused: false,
            bot_epoch: 1,
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: "monthly".into(),
            block_unpriced_models: false,
            created_at: 100,
            updated_at: 100,
        };
        insert_bot(tx, &bot)?;
        assert_eq!(
            resolve_active_bot_by_slug(tx, "Gardener")?.map(|b| b.bot_id),
            Some("bot_s1".into())
        );

        let _ = rename_bot_slug_tx(tx, "bot_s1", "caretaker", 200)?;
        let slugs = list_bot_slugs(tx, "bot_s1")?;
        assert_eq!(slugs.len(), 2);
        assert!(slugs.iter().any(|s| s.slug == "gardener" && s.status == "tombstone"));
        assert!(slugs.iter().any(|s| s.slug == "caretaker" && s.status == "active"));

        assert_eq!(resolve_active_bot_by_slug(tx, "gardener")?, None);
        assert_eq!(
            resolve_active_bot_by_slug(tx, "caretaker")?.map(|b| b.bot_id),
            Some("bot_s1".into())
        );
        Ok(())
    })
    .unwrap();
}

#[test]
fn webhook_outbox_and_relay_cloud_deliveries_dispatch_lifecycle() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    meta.tx(|tx| {
        let bot = BotV2Row {
            bot_id: "bot_d1".into(),
            slug: "helper".into(),
            name: "Helper".into(),
            description: String::new(),
            avatar: String::new(),
            soul_md: String::new(),
            preset: "proposer".into(),
            enabled: true,
            paused: false,
            bot_epoch: 1,
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: "monthly".into(),
            block_unpriced_models: false,
            created_at: 1_000,
            updated_at: 1_000,
        };
        insert_bot(tx, &bot)?;

        let wh_row = BotWebhookOutboxRow {
            receipt_id: "whr_1".into(),
            webhook_id: "whk_1".into(),
            bot_id: "bot_d1".into(),
            dedup_key: "p:abc".into(),
            conv_id: "hook:whr_1".into(),
            frozen_admission_id: "adm_wh_1".into(),
            serialized_envelope: r#"{"kind":"webhook"}"#.into(),
            content_digest: "deadbeef".into(),
            status: "pending".into(),
            expires_at: 1_000 + 3_600_000,
            created_at: 1_000,
            updated_at: 1_000,
        };
        let (_, inserted) = insert_bot_webhook_outbox_idempotent(tx, &wh_row)?;
        assert!(inserted);
        assert_eq!(list_due_bot_webhook_outbox(tx, 1_000, 10)?.len(), 1);
        match transition_webhook_outbox_to_dispatched_tx(tx, "whr_1", 1_100)? {
            DispatchWebhookOutboxOutcome::Dispatched { row, bot_epoch } => {
                assert_eq!(row.status, "dispatched");
                assert_eq!(bot_epoch, 1);
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
        assert!(update_bot_webhook_outbox_conv_id_tx(tx, "whr_1", "cc_hook_1", 1_150)?);
        assert!(settle_webhook_outbox_tx(tx, "whr_1", "settled", 1_200)?);
        assert!(list_due_bot_webhook_outbox(tx, 1_200, 10)?.is_empty());

        let deliv = RelayCloudDeliveryRow {
            delivery_id: "rcd_1".into(),
            room: "eng".into(),
            msg_id: "m1".into(),
            bot_id: "bot_d1".into(),
            trust_class: "owner_trusted".into(),
            trigger_kind: "room_mention_owner".into(),
            hops: 1,
            sender_json: r#"{"kind":"web"}"#.into(),
            text: "@helper check this".into(),
            bot_epoch: 1,
            status: "pending".into(),
            attempts: 0,
            next_retry_at: 2_000,
            created_at: 2_000,
            updated_at: 2_000,
            conv_id: None,
        };
        assert!(insert_relay_cloud_delivery_tx(tx, &deliv)?);
        assert!(!insert_relay_cloud_delivery_tx(tx, &deliv)?); // UNIQUE(room, msg_id, bot_id)
        assert_eq!(count_recent_bot_room_deliveries(tx, "bot_d1", "eng", 0)?, 1);
        assert_eq!(list_due_relay_cloud_deliveries(tx, 2_000, 10)?.len(), 1);
        assert!(matches!(
            dispatch_relay_cloud_delivery_with_conv_tx(tx, "rcd_1", "cc_test", 2_100)?,
            DispatchRelayCloudDeliveryOutcome::Dispatched(_)
        ));
        assert!(settle_relay_cloud_delivery_tx(tx, "rcd_1", "delivered", None, 2_200)?);
        assert!(list_due_relay_cloud_deliveries(tx, 2_200, 10)?.is_empty());
        Ok(())
    })
    .unwrap();
}

#[test]
fn migration_adds_last_attempt_at_to_delivery_queues_on_012_schema() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| {
        // Released 0.12.0 tables for the three delivery queues, before `last_attempt_at`.
        tx.execute_batch(
            "CREATE TABLE bot_schedule_claims (\n\
                 automation_id TEXT NOT NULL,\n\
                 schedule_rev INTEGER NOT NULL,\n\
                 utc_slot_ms INTEGER NOT NULL,\n\
                 bot_id TEXT NOT NULL,\n\
                 conv_id TEXT NOT NULL,\n\
                 occurrence_id TEXT NOT NULL,\n\
                 admission_id TEXT NOT NULL,\n\
                 frozen_envelope_json TEXT NOT NULL,\n\
                 content_digest TEXT NOT NULL,\n\
                 bot_epoch INTEGER NOT NULL,\n\
                 retry_until_ms INTEGER NOT NULL,\n\
                 status TEXT NOT NULL CHECK (status IN ('claimed', 'dispatched', 'settled', 'cancelled', 'once_completed')),\n\
                 created_at INTEGER NOT NULL,\n\
                 updated_at INTEGER NOT NULL,\n\
                 PRIMARY KEY (automation_id, schedule_rev, utc_slot_ms)\n\
             ) WITHOUT ROWID;\n\
             CREATE TABLE waits (\n\
                 wait_id TEXT PRIMARY KEY,\n\
                 kind TEXT NOT NULL CHECK (kind IN ('timer', 'node_online')),\n\
                 conversation_id TEXT NOT NULL,\n\
                 bot_id TEXT,\n\
                 target_node_id TEXT,\n\
                 producer TEXT NOT NULL DEFAULT 'pika_control' CHECK (producer = 'pika_control'),\n\
                 occurrence_id TEXT NOT NULL UNIQUE,\n\
                 state TEXT NOT NULL CHECK (state IN ('active', 'waking_event', 'waking_deadline', 'settled_event', 'settled_deadline', 'cancelled', 'dead_letter')),\n\
                 winner TEXT CHECK (winner IS NULL OR winner IN ('wait_event', 'wait_deadline', 'cancelled')),\n\
                 outbox_body TEXT,\n\
                 deadline_ms INTEGER NOT NULL,\n\
                 quota_held INTEGER NOT NULL DEFAULT 1 CHECK (quota_held IN (0, 1)),\n\
                 trigger_kind TEXT,\n\
                 target_doc_id TEXT,\n\
                 target_room TEXT,\n\
                 bot_epoch INTEGER,\n\
                 created_at INTEGER NOT NULL,\n\
                 updated_at INTEGER NOT NULL\n\
             ) WITHOUT ROWID;\n\
             CREATE TABLE cloud_agent_inbox (\n\
                 node_id TEXT NOT NULL,\n\
                 session_id TEXT NOT NULL,\n\
                 controller_gen INTEGER NOT NULL,\n\
                 event_seq INTEGER NOT NULL,\n\
                 conversation_id TEXT,\n\
                 bot_id TEXT,\n\
                 bot_epoch INTEGER,\n\
                 human_hinted INTEGER NOT NULL DEFAULT 0 CHECK (human_hinted IN (0, 1)),\n\
                 handed_off INTEGER NOT NULL DEFAULT 0 CHECK (handed_off IN (0, 1)),\n\
                 summary TEXT,\n\
                 payload_json TEXT NOT NULL DEFAULT '{}',\n\
                 catalog_status TEXT NOT NULL DEFAULT 'applied' CHECK (catalog_status IN ('applied', 'skipped')),\n\
                 wake_status TEXT NOT NULL CHECK (wake_status IN ('pending', 'wake_in_flight', 'delivered', 'skipped', 'dead_letter')),\n\
                 occurrence_id TEXT,\n\
                 usage_recorded INTEGER NOT NULL DEFAULT 0 CHECK (usage_recorded IN (0, 1)),\n\
                 created_at INTEGER NOT NULL,\n\
                 updated_at INTEGER NOT NULL,\n\
                 PRIMARY KEY (node_id, session_id, controller_gen, event_seq)\n\
             ) WITHOUT ROWID;\n",
        )?;
        init_schema(tx)?;
        for table in ["waits", "cloud_agent_inbox", "bot_schedule_claims"] {
            let ddl: String = tx
                .query_scalar(
                    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    sql_params!(table),
                )?
                .unwrap_or_default();
            assert!(ddl.contains("last_attempt_at"), "{table} must gain last_attempt_at: {ddl}");
        }
        assert_eq!(
            get_u64_setting(tx, crate::catalog::schema::SETTING_MIGRATION_DELIVERY_LAST_ATTEMPT_AT)?,
            Some(1)
        );
        let indexes: Vec<String> = tx.query_col(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bot_schedule_claims' ORDER BY name",
            &[],
        )?;
        assert!(indexes.iter().any(|n| n == "idx_bot_schedule_claims_dispatched_last_attempt"));
        assert!(!indexes.iter().any(|n| n == "idx_bot_schedule_claims_dispatched"));
        init_schema(tx)?;
        Ok(())
    })
    .unwrap();
}

#[test]
fn tool_revision_rises_once_and_only_for_direct_chats() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    // Simulate an existing 0.12.0 database that has not seen the new tool revision.
    meta.tx(|tx| {
        set_u64_setting(tx, SETTING_BOT_TOOLS_REV, 0)?;
        tx.execute_batch(
            "INSERT INTO cloud_conversations (id, init_nonce, session_id, config_revision, created_at, updated_at, owner_kind, bot_id, lifecycle_state, logical_key) \
             VALUES ('c_null', 'n1', 's1', 3, 1, 1, 'bot_persistent', 'bot_1', 'active', NULL), \
                    ('c_direct', 'n2', 's2', 5, 1, 1, 'bot_persistent', 'bot_1', 'active', 'direct:bot_1:proj_1'), \
                    ('c_room', 'n3', 's3', 2, 1, 1, 'bot_persistent', 'bot_1', 'active', 'room:ops'), \
                    ('c_auto', 'n4', 's4', 2, 1, 1, 'bot_persistent', 'bot_1', 'active', 'auto:auto_1'), \
                    ('c_human', 'n5', 's5', 4, 1, 1, 'human', NULL, 'active', NULL), \
                    ('c_automated', 'n6', 's6', 7, 1, 1, 'bot_automated', 'bot_1', 'active', NULL); \
             INSERT INTO cloud_conversations (id, init_nonce, session_id, config_revision, created_at, updated_at, owner_kind, bot_id, lifecycle_state, logical_key, sealed_entry_id, sealed_entry_count, sealed_inbox_count, sealed_sha256) \
             VALUES ('c_sealed', 'n7', 's7', 6, 1, 1, 'bot_persistent', 'bot_1', 'sealed', NULL, 1, 0, 0, '00');",
        )?;
        Ok(())
    })
    .unwrap();

    meta.tx(|tx| init_schema(tx)).unwrap();
    let rev = |id: &str| -> i64 {
        meta.read(|r| {
            r.query_scalar(
                "SELECT config_revision FROM cloud_conversations WHERE id = ?1",
                sql_params!(id),
            )
        })
        .unwrap()
        .unwrap()
    };
    assert_eq!(rev("c_null"), 4);
    assert_eq!(rev("c_direct"), 6);
    assert_eq!(rev("c_room"), 2);
    assert_eq!(rev("c_auto"), 2);
    assert_eq!(rev("c_human"), 4);
    assert_eq!(rev("c_automated"), 7);
    assert_eq!(rev("c_sealed"), 6);
    assert_eq!(
        meta.read(|r| get_u64_setting(r, SETTING_BOT_TOOLS_REV)).unwrap(),
        Some(BOT_TOOLS_REV)
    );

    // A second start at the same revision changes nothing.
    meta.tx(|tx| init_schema(tx)).unwrap();
    assert_eq!(rev("c_null"), 4);
    assert_eq!(rev("c_direct"), 6);
    assert_eq!(rev("c_room"), 2);
}

#[test]
fn migration_adds_event_type_and_agent_id_to_cloud_agent_inbox_on_012_schema() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| {
        // Released 0.12.0 `cloud_agent_inbox`, before `event_type` and `agent_id`.
        tx.execute_batch(
            "CREATE TABLE cloud_agent_inbox (\n\
                 node_id TEXT NOT NULL,\n\
                 session_id TEXT NOT NULL,\n\
                 controller_gen INTEGER NOT NULL,\n\
                 event_seq INTEGER NOT NULL,\n\
                 conversation_id TEXT,\n\
                 bot_id TEXT,\n\
                 bot_epoch INTEGER,\n\
                 human_hinted INTEGER NOT NULL DEFAULT 0 CHECK (human_hinted IN (0, 1)),\n\
                 handed_off INTEGER NOT NULL DEFAULT 0 CHECK (handed_off IN (0, 1)),\n\
                 summary TEXT,\n\
                 payload_json TEXT NOT NULL DEFAULT '{}',\n\
                 catalog_status TEXT NOT NULL DEFAULT 'applied' CHECK (catalog_status IN ('applied', 'skipped')),\n\
                 wake_status TEXT NOT NULL CHECK (wake_status IN ('pending', 'wake_in_flight', 'delivered', 'skipped', 'dead_letter')),\n\
                 occurrence_id TEXT,\n\
                 usage_recorded INTEGER NOT NULL DEFAULT 0 CHECK (usage_recorded IN (0, 1)),\n\
                 created_at INTEGER NOT NULL,\n\
                 updated_at INTEGER NOT NULL,\n\
                 PRIMARY KEY (node_id, session_id, controller_gen, event_seq)\n\
             ) WITHOUT ROWID;\n\
             INSERT INTO cloud_agent_inbox (node_id, session_id, controller_gen, event_seq, summary, wake_status, created_at, updated_at) \
             VALUES ('node_old', 'sess_old', 1, 1, 'old summary', 'delivered', 10, 10);",
        )?;
        init_schema(tx)?;
        let ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cloud_agent_inbox'",
                &[],
            )?
            .unwrap_or_default();
        assert!(ddl.contains("event_type"), "cloud_agent_inbox must gain event_type: {ddl}");
        assert!(ddl.contains("agent_id"), "cloud_agent_inbox must gain agent_id: {ddl}");
        assert_eq!(
            get_u64_setting(
                tx,
                crate::catalog::schema::SETTING_MIGRATION_CLOUD_AGENT_INBOX_EVENT_COLS
            )?,
            Some(1)
        );
        let old = get_cloud_agent_inbox_row(tx, "node_old", "sess_old", 1, 1)?
            .expect("old row survives");
        assert_eq!(old.summary.as_deref(), Some("old summary"));
        assert_eq!(old.event_type, None);
        assert_eq!(old.agent_id, None);
        init_schema(tx)?;
        Ok(())
    })
    .unwrap();
}

#[test]
fn room_delivery_pins_conv_id_and_resolves_legacy_by_created_time() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    meta.tx(|tx| {
        let bot = BotV2Row {
            bot_id: "bot_pin".into(),
            slug: "pin-bot".into(),
            name: "Pin Bot".into(),
            description: String::new(),
            avatar: String::new(),
            soul_md: String::new(),
            preset: "proposer".into(),
            enabled: true,
            paused: false,
            bot_epoch: 1,
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: "monthly".into(),
            block_unpriced_models: false,
            created_at: 1_000,
            updated_at: 1_000,
        };
        insert_bot(tx, &bot)?;
        let make = |id: &str, created_at: i64| CreateCloudConversationParams {
            id: id.into(),
            init_nonce: format!("nonce_{id}"),
            session_id: format!("sess_{id}"),
            init_deadline_ms: created_at + 60_000,
            data_access_mode: CloudDataAccessMode::Unrestricted,
            name: Some(format!("#eng {id}")),
            name_source: CloudNameSource::Owner,
            owner_kind: CloudOwnerKind::BotPersistent,
            bot_id: Some("bot_pin".into()),
            trust_class: CloudTrustClass::OwnerTrusted,
            logical_key: Some("room:eng:owner_trusted".into()),
            ..Default::default()
        };
        assert!(matches!(
            create_cloud_conversation(tx, &make("cc_old", 1_500), 1_500)?,
            CreateCloudConversationOutcome::Created(_)
        ));
        tx.execute(
            "UPDATE cloud_conversations \
             SET lifecycle_state = 'active', init_deadline_ms = NULL, archived = 1 \
             WHERE id = 'cc_old'",
            &[],
        )?;
        assert!(matches!(
            create_cloud_conversation(tx, &make("cc_new", 3_000), 3_000)?,
            CreateCloudConversationOutcome::Created(_)
        ));

        let deliv = RelayCloudDeliveryRow {
            delivery_id: "rcd_pin".into(),
            room: "eng".into(),
            msg_id: "m_pin".into(),
            bot_id: "bot_pin".into(),
            trust_class: "owner_trusted".into(),
            trigger_kind: "room_mention_owner".into(),
            hops: 1,
            sender_json: "{}".into(),
            text: "@pin-bot hi".into(),
            bot_epoch: 1,
            status: "pending".into(),
            attempts: 0,
            next_retry_at: 2_000,
            created_at: 2_000,
            updated_at: 2_000,
            conv_id: None,
        };
        assert!(insert_relay_cloud_delivery_tx(tx, &deliv)?);
        let DispatchRelayCloudDeliveryOutcome::Dispatched(dispatched) =
            dispatch_relay_cloud_delivery_with_conv_tx(tx, "rcd_pin", "cc_old", 2_100)?
        else {
            panic!("expected dispatched");
        };
        assert_eq!(dispatched.conv_id.as_deref(), Some("cc_old"));
        assert_eq!(
            get_relay_cloud_delivery(tx, "rcd_pin")?.unwrap().conv_id.as_deref(),
            Some("cc_old")
        );
        // A retry keeps the pinned id even after settlement schedules backoff.
        assert!(settle_relay_cloud_delivery_tx(
            tx,
            "rcd_pin",
            "dispatched",
            Some(9_000),
            2_200
        )?);
        let retried = get_relay_cloud_delivery(tx, "rcd_pin")?.unwrap();
        assert_eq!(retried.status, "dispatched");
        assert_eq!(retried.conv_id.as_deref(), Some("cc_old"));
        assert_eq!(retried.next_retry_at, 9_000);

        // Legacy row dispatched before the upgrade: only the one conversation created for this
        // key before dispatch (archived included) is a candidate; a later replacement is not.
        let legacy = RelayCloudDeliveryRow {
            delivery_id: "rcd_legacy".into(),
            msg_id: "m_legacy".into(),
            status: "pending".into(),
            next_retry_at: 2_500,
            updated_at: 2_500,
            ..deliv.clone()
        };
        assert!(insert_relay_cloud_delivery_tx(tx, &legacy)?);
        assert!(matches!(
            dispatch_relay_cloud_delivery_with_conv_tx(tx, "rcd_legacy", "cc_old", 2_500)?,
            DispatchRelayCloudDeliveryOutcome::Dispatched(_)
        ));
        tx.execute(
            "UPDATE relay_cloud_deliveries SET conv_id = NULL WHERE delivery_id = 'rcd_legacy'",
            &[],
        )?;
        let before = list_bot_conversations_by_logical_key_including_archived(
            tx,
            "bot_pin",
            "room:eng:owner_trusted",
            2_500,
        )?;
        assert_eq!(before.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), vec!["cc_old"]);
        let all = list_bot_conversations_by_logical_key_including_archived(
            tx,
            "bot_pin",
            "room:eng:owner_trusted",
            4_000,
        )?;
        assert_eq!(all.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), vec!["cc_old", "cc_new"]);
        assert!(bind_relay_cloud_delivery_conv_id_tx(tx, "rcd_legacy", "cc_old", 2_600)?);
        assert_eq!(
            get_relay_cloud_delivery(tx, "rcd_legacy")?.unwrap().conv_id.as_deref(),
            Some("cc_old")
        );

        // A failed init before dispatch keeps the row pending, unsent, with a future retry.
        let pending = RelayCloudDeliveryRow {
            delivery_id: "rcd_pending".into(),
            msg_id: "m_pending".into(),
            status: "pending".into(),
            next_retry_at: 2_000,
            updated_at: 2_000,
            ..deliv
        };
        assert!(insert_relay_cloud_delivery_tx(tx, &pending)?);
        assert!(defer_relay_cloud_delivery_pending_tx(tx, "rcd_pending", 7_000, 2_300)?);
        let deferred = get_relay_cloud_delivery(tx, "rcd_pending")?.unwrap();
        assert_eq!(deferred.status, "pending");
        assert_eq!(deferred.conv_id, None);
        assert_eq!(deferred.attempts, 1);
        assert_eq!(deferred.next_retry_at, 7_000);
        Ok(())
    })
    .unwrap();
}

#[test]
fn migration_adds_relay_cloud_delivery_conv_id_column() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    meta.tx(|tx| {
        tx.execute_batch(
            "DROP TABLE relay_cloud_deliveries;\n\
             CREATE TABLE relay_cloud_deliveries (\n\
                 delivery_id TEXT PRIMARY KEY,\n\
                 room TEXT NOT NULL,\n\
                 msg_id TEXT NOT NULL,\n\
                 bot_id TEXT NOT NULL,\n\
                 trust_class TEXT NOT NULL,\n\
                 trigger_kind TEXT NOT NULL,\n\
                 hops INTEGER NOT NULL,\n\
                 sender_json TEXT NOT NULL,\n\
                 text TEXT NOT NULL,\n\
                 bot_epoch INTEGER NOT NULL,\n\
                 status TEXT NOT NULL DEFAULT 'pending',\n\
                 attempts INTEGER NOT NULL DEFAULT 0,\n\
                 next_retry_at INTEGER NOT NULL,\n\
                 created_at INTEGER NOT NULL,\n\
                 updated_at INTEGER NOT NULL,\n\
                 UNIQUE (room, msg_id, bot_id)\n\
             ) WITHOUT ROWID;\n",
        )?;
        tx.execute(
            "DELETE FROM settings WHERE key = ?1",
            sql_params!(crate::catalog::schema::SETTING_MIGRATION_CLOUD_DELIVERY_CONV_ID),
        )?;
        init_schema(tx)?;
        let ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'relay_cloud_deliveries'",
                &[],
            )?
            .unwrap_or_default();
        assert!(ddl.contains("conv_id"), "legacy table must gain conv_id: {ddl}");
        Ok(())
    })
    .unwrap();
}

#[test]
fn migration_adds_cloud_conversation_repair_failures_column() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    meta.tx(|tx| {
        tx.execute_batch("ALTER TABLE cloud_conversations DROP COLUMN repair_failures;")?;
        tx.execute(
            "DELETE FROM settings WHERE key = ?1",
            sql_params!(crate::catalog::schema::SETTING_MIGRATION_CLOUD_CONV_REPAIR_FAILURES),
        )?;
        init_schema(tx)?;
        let ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cloud_conversations'",
                &[],
            )?
            .unwrap_or_default();
        assert!(ddl.contains("repair_failures"), "cloud_conversations must gain repair_failures: {ddl}");
        Ok(())
    })
    .unwrap();
}

#[test]
fn migration_adds_capacity_and_continued_from_columns_on_012_schema() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| {
        // Released 0.12.0 `cloud_conversations` table, before capacity and continuation columns.
        tx.execute_batch(
            "CREATE TABLE settings (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;
             CREATE TABLE cloud_conversations (
                 id                    TEXT PRIMARY KEY,
                 lifecycle_state       TEXT NOT NULL DEFAULT 'initializing'
                                       CHECK (lifecycle_state IN ('initializing', 'active', 'sealed', 'released', 'deleting')),
                 init_deadline_ms      INTEGER,
                 init_nonce            TEXT NOT NULL,
                 config_revision       INTEGER NOT NULL DEFAULT 1,
                 meta_seq              INTEGER NOT NULL DEFAULT 0,
                 archive_epoch         INTEGER NOT NULL DEFAULT 1,
                 repair_state          TEXT NOT NULL DEFAULT 'none'
                                       CHECK (repair_state IN ('none', 'pending')),
                 repair_deadline_ms    INTEGER,
                 sealed_entry_id       INTEGER,
                 sealed_entry_count    INTEGER,
                 sealed_inbox_count    INTEGER,
                 sealed_sha256         TEXT,
                 data_access_mode      TEXT NOT NULL DEFAULT 'unrestricted'
                                       CHECK (data_access_mode IN ('unrestricted', 'private_memory', 'external_tools')),
                 name                  TEXT,
                 name_source           TEXT NOT NULL DEFAULT 'auto' CHECK (name_source IN ('auto', 'owner')),
                 provider              TEXT,
                 model                 TEXT,
                 thinking              TEXT CHECK (thinking IS NULL OR thinking IN ('off','minimal','low','medium','high','xhigh','max')),
                 service_tier          TEXT CHECK (service_tier IS NULL OR service_tier IN ('standard','fast','flex')),
                 language              TEXT,
                 tools_json            TEXT NOT NULL DEFAULT '{\"memory\":true,\"web\":false,\"mcp\":false,\"browser\":false}',
                 session_id            TEXT NOT NULL UNIQUE,
                 pinned                INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
                 archived              INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
                 status                TEXT NOT NULL DEFAULT 'idle'
                                       CHECK (status IN ('idle','running','queued','paused','interrupted','error')),
                 last_error            TEXT,
                 archive_state         TEXT NOT NULL DEFAULT 'ok'
                                       CHECK (archive_state IN ('ok','pending','paused','desynced')),
                 created_at            INTEGER NOT NULL,
                 updated_at            INTEGER NOT NULL,
                 last_turn_at          INTEGER,
                 project_id            TEXT,
                 owner_kind            TEXT NOT NULL DEFAULT 'human'
                                       CHECK (owner_kind IN ('human', 'bot_persistent', 'bot_automated')),
                 bot_id                TEXT,
                 trust_class           TEXT NOT NULL DEFAULT 'owner_trusted'
                                       CHECK (trust_class IN ('owner_trusted', 'untrusted_external')),
                 logical_key           TEXT,
                 release_after_ms      INTEGER,
                 release_next_attempt_at INTEGER,
                 archive_expires_at_ms INTEGER,
                 CHECK ((lifecycle_state = 'initializing') = (init_deadline_ms IS NOT NULL)),
                 CHECK ((repair_state = 'pending') = (repair_deadline_ms IS NOT NULL)),
                 CHECK (lifecycle_state = 'active' OR repair_state = 'none'),
                 CHECK ((lifecycle_state = 'sealed') = (sealed_entry_id IS NOT NULL)),
                 CHECK ((lifecycle_state = 'sealed') = (sealed_entry_count IS NOT NULL)),
                 CHECK ((lifecycle_state = 'sealed') = (sealed_inbox_count IS NOT NULL)),
                 CHECK ((lifecycle_state = 'sealed') = (sealed_sha256 IS NOT NULL)),
                 CHECK ((lifecycle_state = 'released') = (archive_expires_at_ms IS NOT NULL))
             ) WITHOUT ROWID;",
        )?;
        tx.execute(
            "INSERT INTO cloud_conversations \
                (id, lifecycle_state, init_nonce, session_id, created_at, updated_at) \
             VALUES ('cc_012', 'active', 'n_012', 's_012', 10, 20)",
            &[],
        )?;
        set_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_RELEASED_STATE, 1)?;
        set_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_RELEASE_BACKOFF, 1)?;
        init_schema(tx)?;
        init_schema(tx)?;
        let ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cloud_conversations'",
                &[],
            )?
            .unwrap_or_default();
        for col in ["storage_bytes", "storage_limit_bytes", "continued_from"] {
            assert!(ddl.contains(col), "cloud_conversations must gain {col}: {ddl}");
        }
        let row = get_cloud_conversation(tx, "cc_012")?.expect("legacy row preserved");
        assert_eq!(row.storage_bytes, 0);
        assert_eq!(row.storage_limit_bytes, 0);
        assert_eq!(row.continued_from, None);
        assert_eq!(
            get_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_CAPACITY_COLUMNS)?,
            Some(1)
        );
        assert_eq!(
            get_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_CONTINUED_FROM)?,
            Some(1)
        );
        Ok(())
    })
    .unwrap();
}

#[test]
fn attention_items_pragma_free_upgrade_backfills_seq_and_closed() {
    let meta = RusqliteMeta::in_memory().unwrap();
    // Simulate a pre-v2 `0.11.0` DB whose `attention_items` table has ONLY the legacy 12 columns
    // (NO `attention_seq`, NO `source`, NO `priority`, NO `attention_closed`, and no migration key).
    meta.tx(|tx| {
        tx.execute_batch(
            "CREATE TABLE settings (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;\n\
             CREATE TABLE attention_items (\n\
                 item_id TEXT PRIMARY KEY,\n\
                 kind TEXT NOT NULL,\n\
                 conv_id TEXT,\n\
                 bot_id TEXT,\n\
                 state TEXT NOT NULL,\n\
                 tool_name TEXT,\n\
                 frozen_policy_target_json TEXT,\n\
                 target_summary TEXT,\n\
                 expires_at INTEGER,\n\
                 proj_rev INTEGER NOT NULL DEFAULT 1,\n\
                 created_at INTEGER NOT NULL,\n\
                 updated_at INTEGER NOT NULL\n\
             ) WITHOUT ROWID;",
        )?;
        set_u64_setting(tx, SETTING_MIGRATION_BOTS_V2_CUTOVER, 1)?;
        tx.execute(
            "INSERT INTO attention_items \
                (item_id, kind, conv_id, bot_id, state, tool_name, target_summary, proj_rev, created_at, updated_at) \
             VALUES \
                ('old_b', 'host_approval', 'cc_1', 'bot_1', 'open', 'bash', 'Run cmd', 1, 1000, 2000), \
                ('old_a', 'host_approval', 'cc_1', 'bot_1', 'completed', 'bash', 'Done cmd', 2, 1000, 1500), \
                ('old_c', 'isolated_quota_full', NULL, 'bot_1', 'open', NULL, 'Quota', 1, 1000, 2500)",
            &[],
        )?;
        Ok(())
    })
    .unwrap();

    // First upgrade + idempotent re-run of `init_schema` must succeed without PRAGMA.
    meta.tx(|tx| init_schema(tx)).unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    meta.read(|r| {
        assert_eq!(get_u64_setting(r, SETTING_ATTENTION_V2_COLS_ADDED)?, Some(1));
        assert_eq!(get_attention_seq(r)?, 3);

        let a = get_attention_item(r, "old_a")?.unwrap();
        let b = get_attention_item(r, "old_b")?.unwrap();
        let c = get_attention_item(r, "old_c")?.unwrap();
        // Deterministic `(updated_at ASC, item_id ASC)` backfill order: old_a (1500), old_b (2000), old_c (2500)
        assert_eq!(a.attention_seq, 1);
        assert_eq!(b.attention_seq, 2);
        assert_eq!(c.attention_seq, 3);
        assert_eq!(a.source, "conv");
        assert_eq!(a.priority, "normal");

        // Terminal legacy row `old_a` was also recorded in `attention_closed`!
        let closed = list_attention_closed_since(r, 0, 50)?;
        assert_eq!(closed.len(), 1);
        assert_eq!(closed[0].item_id, "old_a");
        assert_eq!(closed[0].closed_state, "completed");
        assert_eq!(closed[0].attention_seq, 1);
        Ok(())
    })
    .unwrap();
}

#[test]
fn attention_seq_monotonicity_incident_reopen_delete_cascade_and_prune() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();

    meta.tx(|tx| {
        let bot = BotV2Row {
            bot_id: "bot_att_1".into(),
            slug: "attbot".into(),
            name: "Att Bot".into(),
            description: String::new(),
            avatar: String::new(),
            soul_md: String::new(),
            preset: "proposer".into(),
            enabled: true,
            paused: false,
            bot_epoch: 1,
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: "monthly".into(),
            block_unpriced_models: false,
            created_at: 1_000,
            updated_at: 1_000,
        };
        insert_bot(tx, &bot)?;

        // 1. Strict `attention_seq` monotonicity on upsert: insert (1) -> update (2) -> stale (stays 2) ->
        //    terminal (3 + attention_closed) -> regression rejected (stays 3).
        let mut appr = AttentionItemRow {
            item_id: "appr_mono_1".into(),
            kind: "host_approval".into(),
            conv_id: Some("cc_m1".into()),
            bot_id: Some("bot_att_1".into()),
            state: "open".into(),
            tool_name: Some("agent_spawn".into()),
            frozen_policy_target_json: Some(r#"{"triggerKind":"owner_chat"}"#.into()),
            target_summary: Some("Spawn worker".into()),
            expires_at: Some(99_000),
            proj_rev: 1,
            created_at: 1_000,
            updated_at: 1_000,
            source: "conv".into(),
            title: Some("Approve agent_spawn".into()),
            body: None,
            metadata_json: None,
            resolution: None,
            resolved_at: None,
            node_id: None,
            doc_id: None,
            priority: "normal".into(),
            attention_seq: 0,
        };
        let r1 = upsert_attention_item_monotone_tx(tx, &appr)?;
        assert_eq!(r1.outcome, AttentionUpsertOutcome::Inserted);
        assert_eq!(r1.attention_seq, 1);

        // `resolve_local_attention_item_tx` MUST reject `host_approval`!
        assert_eq!(
            resolve_local_attention_item_tx(tx, "appr_mono_1", "dismissed", None, 1_050)?,
            Err(LocalAttentionResolveError::ApprovalOwnedByConversationDo)
        );
        assert_eq!(get_attention_seq(tx)?, 1);

        appr.proj_rev = 2;
        appr.state = "executing".into();
        appr.updated_at = 1_100;
        let r2 = upsert_attention_item_monotone_tx(tx, &appr)?;
        assert_eq!(r2.outcome, AttentionUpsertOutcome::Updated);
        assert_eq!(r2.attention_seq, 2);

        // Stale rev replay must NOT bump `attention_seq`.
        let r_stale = upsert_attention_item_monotone_tx(tx, &appr)?;
        assert_eq!(r_stale.outcome, AttentionUpsertOutcome::IgnoredStaleRev);
        assert_eq!(r_stale.attention_seq, 2);
        assert_eq!(get_attention_seq(tx)?, 2);

        // Terminal update advances seq to 3 and writes `attention_closed`.
        appr.proj_rev = 3;
        appr.state = "completed".into();
        appr.updated_at = 1_200;
        let r3 = upsert_attention_item_monotone_tx(tx, &appr)?;
        assert_eq!(r3.outcome, AttentionUpsertOutcome::Updated);
        assert_eq!(r3.attention_seq, 3);

        // Terminal -> open regression rejected with ZERO seq bump.
        appr.proj_rev = 4;
        appr.state = "open".into();
        appr.updated_at = 1_300;
        let r_reg = upsert_attention_item_monotone_tx(tx, &appr)?;
        assert_eq!(r_reg.outcome, AttentionUpsertOutcome::IgnoredTerminalRegression);
        assert_eq!(r_reg.attention_seq, 3);
        assert_eq!(get_attention_seq(tx)?, 3);

        // 2. `open_or_coalesce_incident_attention_tx`: coalesce open `isolated_quota_full`,
        //    dismiss it, then re-open -> mints fresh ID without violating terminal monotonicity!
        let q_params = IncidentAttentionParams {
            kind: "isolated_quota_full",
            source: "pika",
            bot_id: Some("bot_att_1"),
            node_id: None,
            conv_id: None,
            doc_id: None,
            title: Some("Quota reached"),
            body: Some("128 active"),
            target_summary: Some("128 active"),
            metadata_json: None,
            priority: "high",
        };
        let q1 = open_or_coalesce_incident_attention_tx(tx, &q_params, 2_000)?;
        assert_eq!(q1.outcome, AttentionUpsertOutcome::Inserted);
        assert_eq!(q1.attention_seq, 4);
        assert_eq!(q1.item.item_id, "isolated_quota_full:bot_att_1:4");

        let q2 = open_or_coalesce_incident_attention_tx(tx, &q_params, 2_100)?;
        assert_eq!(q2.outcome, AttentionUpsertOutcome::Updated);
        assert_eq!(q2.item.item_id, q1.item.item_id);
        assert_eq!(q2.item.proj_rev, 2);
        assert_eq!(q2.attention_seq, 5);

        let dismissed = resolve_local_attention_item_tx(
            tx,
            &q1.item.item_id,
            "dismissed",
            Some("ack"),
            2_200,
        )?
        .unwrap();
        assert_eq!(dismissed.state, "dismissed");
        assert_eq!(dismissed.attention_seq, 6);

        let q3 = open_or_coalesce_incident_attention_tx(tx, &q_params, 2_300)?;
        assert_eq!(q3.outcome, AttentionUpsertOutcome::Inserted);
        assert_ne!(q3.item.item_id, q1.item.item_id);
        assert_eq!(q3.item.item_id, "isolated_quota_full:bot_att_1:7");
        assert_eq!(q3.attention_seq, 7);
        assert_eq!(get_attention_item(tx, &q1.item.item_id)?.unwrap().state, "dismissed");

        // 3. Monotone ack watermark.
        assert_eq!(set_attention_acked_seq(tx, 5)?, 5);
        assert_eq!(set_attention_acked_seq(tx, 3)?, 5);
        assert_eq!(get_attention_acked_seq(tx)?, 5);

        // 4. `delete_bot_cascade` writes `cancelled` tombstones into `attention_closed` with monotonic seq.
        let seq_before_del = get_attention_seq(tx)? as i64;
        assert!(delete_bot_cascade(tx, "bot_att_1", 3_000)?.0);
        let closed_after_del = list_attention_closed_since(tx, seq_before_del, 50)?;
        assert_eq!(closed_after_del.len(), 3);
        assert!(closed_after_del.iter().all(|c| c.closed_state == "cancelled"));
        assert!(closed_after_del.windows(2).all(|w| w[0].attention_seq < w[1].attention_seq));
        assert!(
            list_attention_items_filtered(
                tx,
                &AttentionListFilter {
                    bot_id: Some("bot_att_1".into()),
                    limit: 50,
                    ..Default::default()
                }
            )?
            .is_empty()
        );

        // 5. `prune_attention_closed_tx` caps count & prunes expired tombstones.
        let pruned_cap = prune_attention_closed_tx(tx, 3_000, 2, ATTENTION_CLOSED_RETENTION_MS)?;
        assert_eq!(pruned_cap, 1);
        let remaining = list_attention_closed_since(tx, 0, 50)?;
        assert_eq!(remaining.len(), 2);

        let pruned_age = prune_attention_closed_tx(
            tx,
            3_000 + ATTENTION_CLOSED_RETENTION_MS + 1,
            2_000,
            ATTENTION_CLOSED_RETENTION_MS,
        )?;
        assert_eq!(pruned_age, 2);
        assert!(list_attention_closed_since(tx, 0, 50)?.is_empty());
        Ok(())
    })
    .unwrap();
}

/// The web computes the same id (`apps/web/tests/agent-question.test.tsx` has the same value).
#[test]
fn agent_question_item_id_is_the_one_the_web_computes() {
    assert_eq!(
        agent_question_item_id("node-1", "agent-1", "req-1"),
        "agentq_c85c1e4e758c98d024706d3bea5ba461e2ea91b4f3331ce2cb9f7b3f31dd8ce4"
    );
}
