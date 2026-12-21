use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::catalog;
use crate::fold::{
    MAX_PRICED_CALLS_PER_CHUNK, MAX_PRICED_CALLS_RAW_BYTES, PricedCallTuple, SessionDayAgg,
    for_each_priced_call_in_chunk, pack_priced_calls_chunks, priced_call_tuple_raw_len,
};
use crate::pricing::{ESTIMATED, PriceTable, RECORDED, UNPRICED};
use crate::traits::{MetaReadExt, MetaTx, ZstdCodec};
use crate::{CoreError, CoreResult, sql_params};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepriceChunkResult {
    pub processed: usize,
    pub changed_calls: usize,
    pub has_more: bool,
}

/// Prices a single assistant call against `table`, leaving `RECORDED` calls untouched.
pub(crate) fn price_assistant_call(
    table: &PriceTable,
    model: Option<&str>,
    tokens: [i64; 4],
    recorded_cost: f64,
    pricing_state: u8,
) -> (f64, u8) {
    if pricing_state == RECORDED as u8 {
        return (recorded_cost, pricing_state);
    }
    match model.and_then(|m| table.get(m)) {
        Some(price) => (
            price.cost(tokens[0], tokens[1], tokens[2], tokens[3]),
            ESTIMATED as u8,
        ),
        None => (0.0, UNPRICED as u8),
    }
}

fn eval_reprice_tuple(
    t: &PricedCallTuple,
    table: &PriceTable,
) -> Option<(f64, u8, f64, f64, i64)> {
    if t.pricing_state == RECORDED as u8 {
        return None;
    }
    let (new_cost, new_state) = price_assistant_call(
        table,
        t.model.as_deref(),
        t.tokens,
        t.prev_cost,
        t.pricing_state,
    );
    if new_cost == t.prev_cost && new_state == t.pricing_state {
        return None;
    }
    let old_est = if t.pricing_state == ESTIMATED as u8 {
        t.prev_cost
    } else {
        0.0
    };
    let new_est = if new_state == ESTIMATED as u8 {
        new_cost
    } else {
        0.0
    };
    let old_unp = i64::from(t.pricing_state == UNPRICED as u8);
    let new_unp = i64::from(new_state == UNPRICED as u8);
    Some((
        new_cost,
        new_state,
        new_cost - t.prev_cost,
        new_est - old_est,
        new_unp - old_unp,
    ))
}

/// Synchronously reprices a single session using `session_priced_calls` (zero `.pdx`/R2 reads) in
/// bounded O(1)-chunk RAM (`RFC-009` §6.1 `4A.2`):
/// - Pass 1 streams `0..=old_max_idx` read-only via `for_each_priced_call_in_chunk` to check
///   whether any call changes (returning `Ok(0)` with zero writes if unchanged).
/// - Pass 2 streams `0..=old_max_idx`, flushes repriced batches (`<= 2_048` tuples / `<= 256 KiB`
///   raw) into disjoint indices starting at `old_max_idx + 1`, then atomically deletes `<= old_max_idx`.
pub fn reprice_session(
    tx: &mut dyn MetaTx,
    codec: &dyn ZstdCodec,
    table: &PriceTable,
    sid: u32,
) -> CoreResult<usize> {
    let sid_i64 = i64::from(sid);
    let Some(old_max_idx) = catalog::max_session_priced_calls_chunk_idx(tx, sid_i64)? else {
        return Ok(0);
    };

    // Pass 1: read-only scan across chunks `chunk_idx > -1 && chunk_idx <= old_max_idx`.
    let mut changed_calls = 0usize;
    let mut cost_delta = 0.0f64;
    let mut day_deltas: BTreeMap<(i64, String), (f64, f64, i64)> = BTreeMap::new();
    let mut after_idx = -1i64;
    while let Some((chunk_idx, zst)) =
        catalog::get_next_session_priced_calls_chunk(tx, sid_i64, after_idx, old_max_idx)?
    {
        after_idx = chunk_idx;
        for_each_priced_call_in_chunk(codec, &zst, |t| {
            if let Some((_new_cost, _new_state, dcost, dest, dunp)) = eval_reprice_tuple(&t, table)
            {
                cost_delta += dcost;
                let model_key = t.model.unwrap_or_default();
                let entry = day_deltas.entry((t.day, model_key)).or_insert((0.0, 0.0, 0));
                entry.0 += dcost;
                entry.1 += dest;
                entry.2 += dunp;
                changed_calls += 1;
            }
            Ok(())
        })?;
    }

    if changed_calls == 0 {
        return Ok(0);
    }

    // Pass 2: stream chunks `0..=old_max_idx` into disjoint indices starting at `old_max_idx + 1`.
    let mut next_new_idx = old_max_idx
        .checked_add(1)
        .ok_or_else(|| CoreError::PayloadTooLarge("session_priced_calls chunk_idx overflow".into()))?;
    let mut batch: Vec<PricedCallTuple> = Vec::new();
    let mut batch_raw_bytes = 4usize;

    let flush_batch = |tx: &mut dyn MetaTx,
                       batch: &mut Vec<PricedCallTuple>,
                       batch_raw_bytes: &mut usize,
                       next_new_idx: &mut i64|
     -> CoreResult<()> {
        if batch.is_empty() {
            return Ok(());
        }
        let packed = pack_priced_calls_chunks(codec, *next_new_idx, batch)?;
        let count = i64::try_from(packed.len())?;
        for (idx, comp) in packed {
            catalog::upsert_session_priced_calls_chunk(tx, sid_i64, idx, &comp)?;
        }
        *next_new_idx = next_new_idx.checked_add(count).ok_or_else(|| {
            CoreError::PayloadTooLarge("session_priced_calls chunk_idx overflow".into())
        })?;
        batch.clear();
        *batch_raw_bytes = 4;
        Ok(())
    };

    let mut after_idx = -1i64;
    while let Some((chunk_idx, zst)) =
        catalog::get_next_session_priced_calls_chunk(tx, sid_i64, after_idx, old_max_idx)?
    {
        after_idx = chunk_idx;
        for_each_priced_call_in_chunk(codec, &zst, |mut t| {
            if let Some((new_cost, new_state, _, _, _)) = eval_reprice_tuple(&t, table) {
                t.prev_cost = new_cost;
                t.pricing_state = new_state;
            }
            let tlen = priced_call_tuple_raw_len(&t);
            if !batch.is_empty()
                && (batch.len() >= MAX_PRICED_CALLS_PER_CHUNK
                    || batch_raw_bytes.saturating_add(tlen) > MAX_PRICED_CALLS_RAW_BYTES)
            {
                flush_batch(tx, &mut batch, &mut batch_raw_bytes, &mut next_new_idx)?;
            }
            batch_raw_bytes = batch_raw_bytes.saturating_add(tlen);
            batch.push(t);
            Ok(())
        })?;
    }
    flush_batch(tx, &mut batch, &mut batch_raw_bytes, &mut next_new_idx)?;

    tx.execute(
        "DELETE FROM session_priced_calls WHERE sid = ?1 AND chunk_idx <= ?2",
        sql_params![sid_i64, old_max_idx],
    )?;

    // Update `sessions.cost` preserving any non-model summary usage costs and unchanged calls.
    if let Some(cur_cost) = tx.query_scalar::<f64>(
        "SELECT cost FROM sessions WHERE sid = ?1",
        sql_params![sid_i64],
    )? {
        let updated_cost = (cur_cost + cost_delta).max(0.0);
        tx.execute(
            "UPDATE sessions SET cost = ?2 WHERE sid = ?1",
            sql_params![sid_i64, updated_cost],
        )?;
    }

    // Apply deltas to `session_day` (`bucket_kind = 1`).
    for ((day, model), (dcost, dest, dunp)) in day_deltas {
        if let Some(bytes) = catalog::get_session_day_agg(tx, day, sid_i64, 1, &model)? {
            let mut agg = SessionDayAgg::decode(&bytes)?;
            agg.cost = (agg.cost + dcost).max(0.0);
            agg.estimated_cost = (agg.estimated_cost + dest).max(0.0);
            agg.unpriced_requests = (agg.unpriced_requests + dunp).max(0);
            catalog::upsert_session_day_agg(tx, day, sid_i64, 1, &model, &agg.encode())?;
        }
    }

    Ok(changed_calls)
}

/// Resumable background reprice step: processes up to `limit` (default `50`) sessions whose
/// `price_gen < target_price_gen` inside one `Meta::tx`, updating `sessions.price_gen` and
/// bumping `settings.derived_generation` whenever any call changed.
pub fn reprice_chunk(
    tx: &mut dyn MetaTx,
    codec: &dyn ZstdCodec,
    table: &PriceTable,
    target_price_gen: u64,
    limit: usize,
) -> CoreResult<RepriceChunkResult> {
    let target_i64 = i64::try_from(target_price_gen)
        .map_err(|_| CoreError::BadRequest("target_price_gen exceeds i64".to_owned()))?;
    let limit_i64 = i64::try_from(limit.max(1))
        .map_err(|_| CoreError::BadRequest("reprice limit exceeds i64".to_owned()))?;

    let sids = tx.query_col::<u32>(
        "SELECT sid FROM sessions WHERE price_gen < ?1 ORDER BY sid ASC LIMIT ?2",
        sql_params![target_i64, limit_i64],
    )?;

    let mut processed = 0usize;
    let mut changed_calls = 0usize;
    for sid in sids {
        let changed = reprice_session(tx, codec, table, sid)?;
        tx.execute(
            "UPDATE sessions SET price_gen = ?2 WHERE sid = ?1",
            sql_params![sid, target_i64],
        )?;
        processed += 1;
        changed_calls += changed;
    }

    if changed_calls > 0 {
        catalog::bump_derived_generation(tx)?;
    }

    let has_more = tx.exists(
        "SELECT 1 FROM sessions WHERE price_gen < ?1",
        sql_params![target_i64],
    )?;

    Ok(RepriceChunkResult {
        processed,
        changed_calls,
        has_more,
    })
}
