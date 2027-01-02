//! Bounded cleanup of control-plane rows that nothing reads any more. Each pass takes at most
//! [`RETENTION_BATCH_ROWS`] rows of a table, and says whether another pass has work.
//!
//! Never pruned by age: `cloud_agent_inbox` (a node resends unacknowledged events with no age limit,
//! and the row is what recognizes the replay, so only its text is blanked), `bot_usage_sources` (the
//! same for billing), and `cloud_agent_turn_bindings` (a session without one is `owner_trusted`).

use anyhow::Result;

use super::schema::{get_blob_setting, get_u64_setting, set_blob_setting, set_u64_setting};
use crate::sql_params;
use crate::traits::{MetaReadExt, MetaTx};

/// Most rows of one table that one pass deletes or blanks.
pub const RETENTION_BATCH_ROWS: usize = 200;
/// How long a finished schedule claim, room delivery, or Wait, and an expired operation deadline stay.
/// The longest that anything looks back at one is the 24 h that an approval or a Wait may take.
pub const CONTROL_PLANE_RETENTION_MS: i64 = 7 * DAY_MS;
/// How long a terminal `attention_items` row stays, as its tombstone in `attention_closed` does.
pub const ATTENTION_ITEMS_RETENTION_MS: i64 = 30 * DAY_MS;

/// When the last daily pruning finished. It stays unset while a batch was full.
pub const SETTING_LAST_RETENTION_PRUNE_MS: &str = "worker_last_retention_prune_ms";
/// The last `cloud_agent_inbox` key that the one-time blanking has seen, or [`INBOX_BLANKED`].
pub const SETTING_INBOX_BLANK_CURSOR: &str = "worker_inbox_blank_cursor";
const INBOX_BLANKED: &[u8] = b"done";

/// Prefix of the frozen deadlines of cloud agent operations: 8 bytes, big-endian, in milliseconds.
pub const CLOUD_OP_EXPIRY_PREFIX: &str = "cloud_op_exp:";

const DAY_MS: i64 = 86_400_000;

/// Blanks one batch of legacy inbox rows and, once a day, prunes one batch of each table. Returns
/// whether another pass should follow soon.
pub fn run_retention_tx(tx: &mut dyn MetaTx, now_ms: i64) -> Result<bool> {
    let blanking = blank_inbox_batch_tx(tx)?;
    let last = get_u64_setting(tx, SETTING_LAST_RETENTION_PRUNE_MS)?
        .and_then(|ts| i64::try_from(ts).ok());
    // After a clock that was set back, the stored time says nothing.
    let pruned_today =
        last.is_some_and(|ts| (0..DAY_MS).contains(&now_ms.saturating_sub(ts)));
    if pruned_today {
        return Ok(blanking);
    }
    let full = prune_batch_tx(tx, now_ms)?;
    if !full {
        let finished = u64::try_from(now_ms).unwrap_or(0);
        set_u64_setting(tx, SETTING_LAST_RETENTION_PRUNE_MS, finished)?;
    }
    Ok(blanking || full)
}

/// Deletes one batch of each table, and returns whether one of them was full.
fn prune_batch_tx(tx: &mut dyn MetaTx, now_ms: i64) -> Result<bool> {
    let limit = i64::try_from(RETENTION_BATCH_ROWS)?;
    let cutoff = now_ms.saturating_sub(CONTROL_PLANE_RETENTION_MS).max(0);
    let attention_cutoff = now_ms.saturating_sub(ATTENTION_ITEMS_RETENTION_MS).max(0);
    let cutoff_u64 = u64::try_from(cutoff)?;
    // A delivery id is `rcd_<ULID>`, so the primary key sorts by creation. A row is older than its last
    // update, which decides.
    let delivery_bound = format!("rcd_{}", ulid::Ulid::from_parts(cutoff_u64 + 1, 0));
    // The key range up to the character after `:`.
    let expiry_end = format!("{};", CLOUD_OP_EXPIRY_PREFIX.trim_end_matches(':'));

    let deleted = [
        // Through `bots`, because the index on the claims begins with the Bot.
        tx.execute(
            "DELETE FROM bot_schedule_claims \
             WHERE (automation_id, schedule_rev, utc_slot_ms) IN ( \
                 SELECT c.automation_id, c.schedule_rev, c.utc_slot_ms \
                 FROM bots b CROSS JOIN bot_schedule_claims c ON c.bot_id = b.bot_id \
                     AND c.status IN ('settled', 'cancelled', 'once_completed') \
                 WHERE c.updated_at <= ?1 LIMIT ?2)",
            sql_params!(cutoff, limit),
        )?,
        tx.execute(
            "DELETE FROM relay_cloud_deliveries WHERE delivery_id IN ( \
                 SELECT delivery_id FROM relay_cloud_deliveries \
                 WHERE delivery_id < ?1 AND status IN ('delivered', 'dead_letter', 'cancelled') \
                     AND updated_at <= ?2 \
                 ORDER BY delivery_id LIMIT ?3)",
            sql_params!(delivery_bound, cutoff, limit),
        )?,
        tx.execute(
            "DELETE FROM attention_items WHERE item_id IN ( \
                 SELECT item_id FROM attention_items \
                 WHERE state IN ('completed', 'denied', 'expired', 'cancelled', 'unknown', \
                     'resolved', 'dismissed') AND updated_at <= ?1 \
                   AND NOT (kind = 'bot_question' AND EXISTS ( \
                       SELECT 1 FROM cloud_agent_inbox w \
                       WHERE w.node_id = '@owner' AND w.session_id = attention_items.item_id \
                         AND w.controller_gen = 0 AND w.event_seq = 1 AND w.wake_status = 'skipped' \
                   )) \
                 LIMIT ?2)",
            sql_params!(attention_cutoff, limit),
        )?,
        tx.execute(
            "DELETE FROM waits WHERE wait_id IN ( \
                 SELECT wait_id FROM waits \
                 WHERE state IN ('settled_event', 'settled_deadline', 'cancelled', 'dead_letter') \
                     AND deadline_ms <= ?1 LIMIT ?2)",
            sql_params!(cutoff, limit),
        )?,
        tx.execute(
            "DELETE FROM settings WHERE key IN ( \
                 SELECT key FROM settings \
                 WHERE key >= ?1 AND key < ?2 AND LENGTH(value) = 8 AND value <= ?3 LIMIT ?4)",
            sql_params!(CLOUD_OP_EXPIRY_PREFIX, expiry_end, cutoff_u64.to_be_bytes().as_slice(), limit),
        )?,
    ];
    // Acknowledgements of nodes that were deleted before this was done with the node. One of them
    // keeps its node in the list that a paused Bot waits for.
    tx.execute(
        "DELETE FROM bot_node_epoch_acks WHERE node_id NOT IN (SELECT id FROM nodes)",
        &[],
    )?;
    Ok(deleted.contains(&RETENTION_BATCH_ROWS))
}

/// Blanks the payload, and the summary of a finished wake, in the next batch of rows that an earlier
/// build stored in full. It walks the table once by its key; afterwards a call reads only the marker.
fn blank_inbox_batch_tx(tx: &mut dyn MetaTx) -> Result<bool> {
    type InboxKey = (String, String, i64, i64);
    let marker = get_blob_setting(tx, SETTING_INBOX_BLANK_CURSOR)?;
    let from: InboxKey = match marker.as_deref() {
        Some(INBOX_BLANKED) => return Ok(false),
        Some(cursor) => serde_json::from_slice(cursor)?,
        None => (String::new(), String::new(), 0, 0),
    };
    let batch: Vec<InboxKey> = tx.query_map(
        "SELECT node_id, session_id, controller_gen, event_seq FROM cloud_agent_inbox \
         WHERE (node_id, session_id, controller_gen, event_seq) > (?1, ?2, ?3, ?4) \
         ORDER BY node_id, session_id, controller_gen, event_seq LIMIT ?5",
        sql_params!(&from.0, &from.1, from.2, from.3, i64::try_from(RETENTION_BATCH_ROWS)?),
        |row| Ok((row.col(0)?, row.col(1)?, row.col(2)?, row.col(3)?)),
    )?;
    let has_more = batch.len() == RETENTION_BATCH_ROWS;
    if let Some(to) = batch.last() {
        tx.execute(
            "UPDATE cloud_agent_inbox SET payload_json = '{}', \
                 summary = CASE WHEN wake_status IN ('pending', 'wake_in_flight') THEN summary END \
             WHERE (node_id, session_id, controller_gen, event_seq) > (?1, ?2, ?3, ?4) \
               AND (node_id, session_id, controller_gen, event_seq) <= (?5, ?6, ?7, ?8) \
               AND (payload_json <> '{}' \
                    OR (summary IS NOT NULL AND wake_status NOT IN ('pending', 'wake_in_flight')))",
            sql_params!(&from.0, &from.1, from.2, from.3, &to.0, &to.1, to.2, to.3),
        )?;
        if has_more {
            set_blob_setting(tx, SETTING_INBOX_BLANK_CURSOR, &serde_json::to_vec(to)?)?;
        }
    }
    if !has_more {
        set_blob_setting(tx, SETTING_INBOX_BLANK_CURSOR, INBOX_BLANKED)?;
    }
    Ok(has_more)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{
        IngestCloudAgentEventParams, get_cloud_agent_inbox_row, ingest_cloud_agent_event_tx,
        init_schema, settle_cloud_agent_wake_tx, sweep_expired_archived_project_rooms,
    };
    use crate::rusqlite_meta::RusqliteMeta;
    use crate::traits::{Meta, SqlVal};

    const NOW_MS: i64 = 1_780_000_000_000;

    fn new_meta() -> RusqliteMeta {
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(|tx| init_schema(tx).map(|_| ())).unwrap();
        meta
    }

    fn count(meta: &RusqliteMeta, sql: &str) -> i64 {
        meta.read(|r| r.query_count(sql, &[])).unwrap()
    }

    fn exec(meta: &RusqliteMeta, sql: &str, params: &[SqlVal]) {
        meta.tx(|tx| tx.execute(sql, params)).unwrap();
    }

    fn run(meta: &RusqliteMeta, now_ms: i64) -> bool {
        meta.tx(|tx| run_retention_tx(tx, now_ms)).unwrap()
    }

    fn event(seq: i64, conversation_id: Option<&str>) -> IngestCloudAgentEventParams {
        IngestCloudAgentEventParams {
            authenticated_node_id: "node_1".into(),
            session_id: "sess_1".into(),
            controller_gen: 1,
            event_seq: seq,
            conversation_id: conversation_id.map(str::to_owned),
            bot_id: None,
            bot_epoch: None,
            admission_id: None,
            op_id: None,
            human_hinted: false,
            handed_off: false,
            summary: Some("what the agent did".into()),
            event_type: None,
            agent_id: None,
            question: None,
            usage: None,
        }
    }

    #[test]
    fn the_inbox_keeps_a_summary_only_while_its_wake_is_due() {
        let meta = new_meta();
        let row = |seq| {
            meta.read(|r| get_cloud_agent_inbox_row(r, "node_1", "sess_1", 1, seq)).unwrap().unwrap()
        };
        let settle = |status: &str| {
            meta.tx(|tx| settle_cloud_agent_wake_tx(tx, "node_1", "sess_1", 1, 1, status, 20)).unwrap()
        };
        meta.tx(|tx| ingest_cloud_agent_event_tx(tx, &event(1, Some("cc_1")), 10)).unwrap();
        assert_eq!((row(1).wake_status.as_str(), row(1).payload_json.as_str()), ("pending", "{}"));
        assert!(settle("pending"));
        assert_eq!(row(1).summary.as_deref(), Some("what the agent did"));
        assert!(settle("delivered"));
        assert_eq!((row(1).wake_status.as_str(), row(1).summary), ("delivered", None));

        // An event of nobody's conversation wakes nothing.
        meta.tx(|tx| ingest_cloud_agent_event_tx(tx, &event(2, None), 10)).unwrap();
        assert_eq!((row(2).wake_status.as_str(), row(2).summary), ("skipped", None));

        // However late the node resends an event, it is recognized.
        let late = 10 + 1_000 * DAY_MS;
        while run(&meta, late) {}
        let replay = meta
            .tx(|tx| ingest_cloud_agent_event_tx(tx, &event(1, Some("cc_1")), late))
            .unwrap();
        assert!(replay.already_seen && !replay.wake_enqueued);
        assert_eq!(count(&meta, "SELECT COUNT(*) FROM cloud_agent_inbox"), 2);
    }

    #[test]
    fn legacy_inbox_rows_are_blanked_in_batches_and_stay() {
        let meta = new_meta();
        exec(
            &meta,
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 450) \
             INSERT INTO cloud_agent_inbox (node_id, session_id, controller_gen, event_seq, summary, \
                 payload_json, wake_status, created_at, updated_at) \
             SELECT 'node_' || (i % 3), 'sess_' || (i % 7), i % 2, i, 'text', '{\"big\":1}', \
                 CASE i % 5 WHEN 0 THEN 'pending' WHEN 1 THEN 'wake_in_flight' WHEN 2 THEN 'delivered' \
                     WHEN 3 THEN 'skipped' ELSE 'dead_letter' END, 5, 5 FROM n",
            &[],
        );
        let full = "SELECT COUNT(*) FROM cloud_agent_inbox WHERE payload_json <> '{}'";
        assert!(run(&meta, NOW_MS));
        assert_eq!(count(&meta, full), 250);
        assert!(run(&meta, NOW_MS));
        assert_eq!(count(&meta, full), 50);
        assert!(!run(&meta, NOW_MS));
        assert_eq!(count(&meta, full), 0);
        assert_eq!(count(&meta, "SELECT COUNT(*) FROM cloud_agent_inbox WHERE updated_at = 5"), 450);
        let of_due = "SELECT COUNT(*) FROM cloud_agent_inbox \
                      WHERE (summary = 'text') = (wake_status IN ('pending', 'wake_in_flight')) \
                          OR (summary IS NULL AND wake_status NOT IN ('pending', 'wake_in_flight'))";
        assert_eq!(count(&meta, of_due), 450);
        let marker = meta.read(|r| get_blob_setting(r, SETTING_INBOX_BLANK_CURSOR)).unwrap();
        assert_eq!(marker.as_deref(), Some(INBOX_BLANKED));
        assert!(!run(&meta, NOW_MS));
    }

    /// Adds `count` rows to each table, with a status and an age, as `<table>-<name>-<i>`.
    fn fill(meta: &RusqliteMeta, name: &str, count: i64, terminal: bool, at: i64) {
        let rows = |sql: &str, params: &[SqlVal]| {
            let head = format!(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {count}) {sql}"
            );
            exec(meta, &head, params);
        };
        let state = |done: &'static str, open: &'static str| if terminal { done } else { open };
        rows(
            "INSERT INTO bot_schedule_claims (automation_id, schedule_rev, utc_slot_ms, bot_id, conv_id, \
                 occurrence_id, admission_id, frozen_envelope_json, content_digest, bot_epoch, \
                 retry_until_ms, status, created_at, updated_at) \
             SELECT ?1, 1, i, 'bot_1', 'cc', 'o', 'a', '{}', 'd', 1, ?3, ?2, ?3, ?3 FROM n",
            sql_params!(name, state("settled", "dispatched"), at),
        );
        let ulid = ulid::Ulid::from_parts(u64::try_from(at).unwrap(), 0).to_string();
        rows(
            "INSERT INTO relay_cloud_deliveries (delivery_id, room, msg_id, bot_id, trust_class, \
                 trigger_kind, hops, sender_json, text, bot_epoch, status, next_retry_at, created_at, \
                 updated_at) \
             SELECT 'rcd_' || substr(?4, 1, 16) || printf('%010d', i + ?5), ?1, ?1 || i, 'bot_1', \
                 'owner_trusted', 'room_mention_owner', 1, '{}', 't', 1, ?2, ?3, ?3, ?3 FROM n",
            sql_params!(name, state("delivered", "pending"), at, ulid, i64::try_from(name.len()).unwrap() * 1_000),
        );
        rows(
            "INSERT INTO attention_items (item_id, kind, state, created_at, updated_at) \
             SELECT ?1 || i, 'bot_need', ?2, ?3, ?3 FROM n",
            sql_params!(name, state("dismissed", "open"), at),
        );
        rows(
            "INSERT INTO waits (wait_id, kind, conversation_id, occurrence_id, state, deadline_ms, \
                 created_at, updated_at) \
             SELECT ?1 || i, 'timer', 'cc', ?1 || i, ?2, ?3, 1, 1 FROM n",
            sql_params!(name, state("cancelled", "waking_event"), at),
        );
        if terminal {
            rows(
                "INSERT INTO settings (key, value) SELECT 'cloud_op_exp:' || ?1 || i, ?2 FROM n",
                sql_params!(name, at.to_be_bytes().as_slice()),
            );
        }
    }

    const PRUNED: [&str; 5] = [
        "bot_schedule_claims",
        "relay_cloud_deliveries",
        "attention_items",
        "waits",
        "settings WHERE key LIKE 'cloud_op_exp:%'",
    ];

    fn counts(meta: &RusqliteMeta) -> [i64; 5] {
        PRUNED.map(|from| count(meta, &format!("SELECT COUNT(*) FROM {from}")))
    }

    fn add_bot(meta: &RusqliteMeta) {
        exec(
            meta,
            "INSERT INTO bots (bot_id, slug, name, created_at, updated_at) VALUES ('bot_1', 's', 'n', 1, 1)",
            &[],
        );
    }

    #[test]
    fn only_old_terminal_rows_are_pruned_200_at_a_time_and_once_a_day() {
        let meta = new_meta();
        add_bot(&meta);
        fill(&meta, "old", 450, true, NOW_MS - 31 * DAY_MS);
        fill(&meta, "old-but-due", 3, false, NOW_MS - 31 * DAY_MS);
        fill(&meta, "recent", 5, true, NOW_MS - 7 * DAY_MS + 1);
        exec(
            &meta,
            "INSERT INTO bot_usage_sources (source_key, bot_id, period_key, usd_micros, tokens, \
                 pricing_status, price_source_version, created_at) \
             VALUES ('k', 'bot_1', '2020-01', 1, 1, 'priced', 'v', 1)",
            &[],
        );
        exec(
            &meta,
            "INSERT INTO cloud_agent_turn_bindings (node_id, session_id, controller_gen, \
                 issuing_admission_id, conversation_id, trigger_kind, trust_class, created_at, updated_at) \
             VALUES ('n', 's', 1, 'a', 'c', 'owner_chat', 'untrusted_external', 1, 1)",
            &[],
        );
        // Not a deadline, although it is as old as one can be.
        exec(&meta, "INSERT INTO settings (key, value) VALUES ('cloud_op_exq', ?1)", sql_params!([0u8; 8].as_slice()));

        assert!(run(&meta, NOW_MS));
        assert_eq!(counts(&meta), [258, 258, 258, 258, 255]);
        assert!(run(&meta, NOW_MS + 1));
        assert_eq!(counts(&meta), [58, 58, 58, 58, 55]);
        assert!(!run(&meta, NOW_MS));
        assert_eq!(counts(&meta), [8, 8, 8, 8, 5]);

        // What becomes old later on the same day waits for the next one.
        assert!(!run(&meta, NOW_MS + DAY_MS - 1));
        assert_eq!(counts(&meta), [8, 8, 8, 8, 5]);
        assert!(!run(&meta, NOW_MS + DAY_MS));
        assert_eq!(counts(&meta), [3, 3, 8, 3, 0]);
        assert!(!run(&meta, NOW_MS + 24 * DAY_MS));
        assert_eq!(counts(&meta), [3, 3, 3, 3, 0]);

        for table in ["bot_usage_sources", "cloud_agent_turn_bindings", "settings WHERE key = 'cloud_op_exq'"] {
            assert_eq!(count(&meta, &format!("SELECT COUNT(*) FROM {table}")), 1, "{table}");
        }
    }

    #[test]
    fn a_question_whose_answer_wake_is_skipped_stays_past_retention() {
        let meta = new_meta();
        add_bot(&meta);
        let old = NOW_MS - 31 * DAY_MS;
        for (item_id, wake_status) in [("held", "skipped"), ("gone", "delivered")] {
            exec(
                &meta,
                "INSERT INTO attention_items (item_id, kind, state, created_at, updated_at) \
                 VALUES (?1, 'bot_question', 'resolved', ?2, ?2)",
                sql_params!(item_id, old),
            );
            exec(
                &meta,
                "INSERT INTO cloud_agent_inbox (node_id, session_id, controller_gen, event_seq, \
                     payload_json, wake_status, created_at, updated_at) \
                 VALUES ('@owner', ?1, 0, 1, '{}', ?2, ?3, ?3)",
                sql_params!(item_id, wake_status, old),
            );
        }
        assert!(!run(&meta, NOW_MS));
        assert_eq!(
            count(&meta, "SELECT COUNT(*) FROM attention_items WHERE item_id = 'held'"),
            1
        );
        assert_eq!(
            count(&meta, "SELECT COUNT(*) FROM attention_items WHERE item_id = 'gone'"),
            0
        );
    }

    #[test]
    fn a_clock_near_zero_prunes_nothing() {
        let meta = new_meta();
        add_bot(&meta);
        fill(&meta, "new", 2, true, 1_000);
        assert!(!run(&meta, 2_000));
        assert_eq!(counts(&meta), [2; 5]);
    }

    #[test]
    fn a_swept_project_room_takes_its_deliveries_along() {
        let meta = new_meta();
        fill(&meta, "proj-gone", 2, false, 1_000);
        fill(&meta, "proj-live", 1, false, 1_000 + DAY_MS);
        for (name, archived_at) in [("proj-gone", Some(1_000)), ("proj-live", None)] {
            exec(
                &meta,
                "INSERT INTO relay_rooms (name, created_at, updated_at, next_seq, kind, archived_at) \
                 VALUES (?1, 1, 1, 1, 'project', ?2)",
                sql_params!(name, archived_at),
            );
        }
        assert_eq!(meta.tx(|tx| sweep_expired_archived_project_rooms(tx, 2_000)).unwrap(), 1);
        let rooms: Vec<String> =
            meta.read(|r| r.query_col("SELECT room FROM relay_cloud_deliveries", &[])).unwrap();
        assert_eq!(rooms, ["proj-live"]);
    }
}
