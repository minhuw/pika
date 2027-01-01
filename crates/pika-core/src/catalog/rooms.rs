//! Relay room deletion and staged message cleanup.

use anyhow::Result;

use crate::sql_params;
use crate::traits::{MetaReadExt, MetaTx};

/// Old messages of one deleted room removed per maintenance tick.
pub const ROOM_MESSAGE_DELETE_BATCH: i64 = 10_000;
/// Messages a room may hold and still be deleted inline in the request.
const ROOM_MESSAGE_DELETE_INLINE_MAX: i64 = 10_000;
/// Deleted rooms whose messages one maintenance tick cleans.
const ROOM_MESSAGE_DELETE_ROOMS_PER_TICK: i64 = 8;

/// Deletes a room at once; many messages are removed later by [`sweep_deleted_room_messages_tx`].
pub fn delete_relay_room_tx(tx: &mut dyn MetaTx, room: &str, queued_at: i64) -> Result<usize> {
    let storage_key = tx
        .query_scalar::<String>(
            "SELECT storage_key FROM relay_rooms WHERE name = ?1",
            sql_params!(room),
        )?
        .filter(|key| !key.is_empty())
        .unwrap_or_else(|| room.to_owned());
    let has_backlog = tx.exists(
        "SELECT 1 FROM relay_room_messages WHERE room = ?1 AND seq IN \
         (SELECT seq FROM relay_room_messages WHERE room = ?1 ORDER BY seq LIMIT 1 OFFSET ?2)",
        sql_params!(&storage_key, ROOM_MESSAGE_DELETE_INLINE_MAX),
    )?;
    if has_backlog {
        tx.execute(
            "INSERT INTO relay_room_message_deletes (storage_key, queued_at) VALUES (?1, ?2) \
             ON CONFLICT(storage_key) DO NOTHING",
            sql_params!(&storage_key, queued_at),
        )?;
    } else {
        tx.execute(
            "DELETE FROM relay_room_messages WHERE room = ?1",
            sql_params!(&storage_key),
        )?;
    }
    tx.execute(
        "DELETE FROM relay_cloud_deliveries WHERE room = ?1",
        sql_params!(room),
    )?;
    tx.execute(
        "DELETE FROM relay_room_members WHERE room = ?1",
        sql_params!(room),
    )?;
    let deleted = tx.execute("DELETE FROM relay_rooms WHERE name = ?1", sql_params!(room))?;
    crate::gc::delete_room_memory_scope(tx, room)?;
    release_room_conversation_keys_tx(tx, room)?;
    Ok(deleted)
}

/// Clears `room:<room>:*` keys of Bot conversations; they stay readable, and a new room gets new ones.
pub fn release_room_conversation_keys_tx(tx: &mut dyn MetaTx, room: &str) -> Result<()> {
    let prefix = format!("room:{room}:");
    let upper = format!("room:{room};");
    tx.execute(
        "UPDATE cloud_conversations SET logical_key = NULL \
         WHERE logical_key >= ?1 AND logical_key < ?2",
        sql_params!(&prefix, &upper),
    )?;
    Ok(())
}

/// Deletes old messages of deleted rooms in bounded batches; returns whether more remain.
pub fn sweep_deleted_room_messages_tx(tx: &mut dyn MetaTx) -> Result<bool> {
    let keys: Vec<String> = tx.query_col(
        "SELECT storage_key FROM relay_room_message_deletes \
         ORDER BY queued_at ASC, storage_key ASC LIMIT ?1",
        sql_params!(ROOM_MESSAGE_DELETE_ROOMS_PER_TICK),
    )?;
    let mut has_more = false;
    for key in keys {
        tx.execute(
            "DELETE FROM relay_room_messages WHERE room = ?1 AND seq IN \
             (SELECT seq FROM relay_room_messages WHERE room = ?1 ORDER BY seq LIMIT ?2)",
            sql_params!(&key, ROOM_MESSAGE_DELETE_BATCH),
        )?;
        if tx.exists(
            "SELECT 1 FROM relay_room_messages WHERE room = ?1 LIMIT 1",
            sql_params!(&key),
        )? {
            has_more = true;
        } else {
            tx.execute(
                "DELETE FROM relay_room_message_deletes WHERE storage_key = ?1",
                sql_params!(&key),
            )?;
        }
    }
    if !has_more {
        has_more = tx.exists("SELECT 1 FROM relay_room_message_deletes LIMIT 1", &[])?;
    }
    Ok(has_more)
}
