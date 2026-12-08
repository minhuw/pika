use crate::catalog::{PRICED_CALLS_MAX_BYTES, assert_priced_calls_bound};
use crate::requests::MAX_TIME_MS;
use crate::traits::ZstdCodec;
use crate::{CoreError, CoreResult};

pub const OUTCOME_COMPLETED: u8 = 1;
pub const OUTCOME_FAILED: u8 = 2;
pub const OUTCOME_ABORTED: u8 = 3;
pub const OUTCOME_UNKNOWN: u8 = 4;

// ============================================================================
// Rollup Aggregations (session_day & session_priced_calls)
// ============================================================================

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct SessionDayAgg {
    pub requests: i64,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub cost: f64,
    pub estimated_cost: f64,
    pub unpriced_requests: i64,
    pub completed: i64,
    pub failed: i64,
    pub aborted: i64,
    pub unknown: i64,
    pub ttft_sum_ms: f64,
    pub ttft_calls: i64,
    pub rate_output_sum: f64,
    pub rate_elapsed_sum_ms: f64,
    pub rate_calls: i64,
}

impl SessionDayAgg {
    pub const BYTE_LEN: usize = 17 * 8;

    pub fn encode(&self) -> Vec<u8> {
        let words: [u64; 17] = [
            self.requests as u64,
            self.input as u64,
            self.output as u64,
            self.cache_read as u64,
            self.cache_write as u64,
            self.cost.to_bits(),
            self.estimated_cost.to_bits(),
            self.unpriced_requests as u64,
            self.completed as u64,
            self.failed as u64,
            self.aborted as u64,
            self.unknown as u64,
            self.ttft_sum_ms.to_bits(),
            self.ttft_calls as u64,
            self.rate_output_sum.to_bits(),
            self.rate_elapsed_sum_ms.to_bits(),
            self.rate_calls as u64,
        ];
        let mut out = Vec::with_capacity(Self::BYTE_LEN);
        for w in words {
            out.extend_from_slice(&w.to_le_bytes());
        }
        out
    }

    pub fn decode(bytes: &[u8]) -> CoreResult<Self> {
        if bytes.len() != Self::BYTE_LEN {
            return Err(CoreError::BadRequest(format!(
                "invalid session_day.agg len {} != {}",
                bytes.len(),
                Self::BYTE_LEN
            )));
        }
        let w = |idx: usize| u64::from_le_bytes(bytes[idx * 8..(idx + 1) * 8].try_into().unwrap());
        let i = |idx: usize| w(idx) as i64;
        let f = |idx: usize| f64::from_bits(w(idx));
        Ok(Self {
            requests: i(0),
            input: i(1),
            output: i(2),
            cache_read: i(3),
            cache_write: i(4),
            cost: f(5),
            estimated_cost: f(6),
            unpriced_requests: i(7),
            completed: i(8),
            failed: i(9),
            aborted: i(10),
            unknown: i(11),
            ttft_sum_ms: f(12),
            ttft_calls: i(13),
            rate_output_sum: f(14),
            rate_elapsed_sum_ms: f(15),
            rate_calls: i(16),
        })
    }

    pub(super) fn add_assign(&mut self, d: &Self) {
        self.requests += d.requests;
        self.input += d.input;
        self.output += d.output;
        self.cache_read += d.cache_read;
        self.cache_write += d.cache_write;
        self.cost += d.cost;
        self.estimated_cost += d.estimated_cost;
        self.unpriced_requests += d.unpriced_requests;
        self.completed += d.completed;
        self.failed += d.failed;
        self.aborted += d.aborted;
        self.unknown += d.unknown;
        self.ttft_sum_ms += d.ttft_sum_ms;
        self.ttft_calls += d.ttft_calls;
        self.rate_output_sum += d.rate_output_sum;
        self.rate_elapsed_sum_ms += d.rate_elapsed_sum_ms;
        self.rate_calls += d.rate_calls;
    }
}

pub fn call_outcome(stop_reason: Option<&str>, error_message: Option<&str>) -> u8 {
    if stop_reason == Some("aborted") {
        OUTCOME_ABORTED
    } else if stop_reason == Some("error")
        || error_message.is_some_and(|e| !e.trim().is_empty())
    {
        OUTCOME_FAILED
    } else if matches!(stop_reason, Some("stop" | "toolUse" | "length")) {
        OUTCOME_COMPLETED
    } else {
        OUTCOME_UNKNOWN
    }
}

pub fn plausible_timing_val(t: i64, start_at: Option<i64>, end_at: Option<i64>) -> bool {
    (0..=MAX_TIME_MS).contains(&t)
        && start_at.is_none_or(|s| t >= s.saturating_sub(60_000))
        && end_at.is_none_or(|e| t <= e.saturating_add(1_000))
}

/// Computes `(ttft_ms, rate_output, rate_elapsed, rate_calls)` matching `breakdown.rs:279-331`.
pub fn compute_timing_metrics(
    outcome: u8,
    output: i64,
    start_at: Option<i64>,
    end_at: Option<i64>,
    sent_at: Option<i64>,
    first_token_at: Option<i64>,
) -> (Option<f64>, f64, f64, i64) {
    let req_at = sent_at
        .filter(|&t| plausible_timing_val(t, start_at, end_at))
        .or(start_at);
    let first_at = first_token_at.filter(|&t| plausible_timing_val(t, start_at, end_at));

    let ttft_ms = match (req_at, first_at) {
        (Some(r), Some(f)) if f >= r && end_at.is_none_or(|e| e >= f) => {
            Some((f as f64) - (r as f64))
        }
        _ => None,
    };

    let (rate_output, rate_elapsed, rate_calls) = match (req_at, end_at) {
        (Some(r), Some(e))
            if !matches!(outcome, OUTCOME_FAILED | OUTCOME_ABORTED) && output > 0 && e > r =>
        {
            (output as f64, (e as f64) - (r as f64), 1)
        }
        _ => (0.0, 0.0, 0),
    };

    (ttft_ms, rate_output, rate_elapsed, rate_calls)
}

#[derive(Clone, Debug, PartialEq)]
pub struct PricedCallTuple {
    pub seq: u32,
    pub turn_idx: Option<u32>,
    pub day: i64,
    pub model: Option<String>,
    pub tokens: [i64; 4],
    pub prev_cost: f64,
    pub pricing_state: u8,
}

pub fn encode_priced_call_tuples(tuples: &[PricedCallTuple]) -> CoreResult<Vec<u8>> {
    let mut out = Vec::new();
    let count = u32::try_from(tuples.len())
        .map_err(|_| CoreError::PayloadTooLarge("priced call tuple count exceeds u32".to_owned()))?;
    out.extend_from_slice(&count.to_le_bytes());
    for t in tuples {
        out.extend_from_slice(&t.seq.to_le_bytes());
        match t.turn_idx {
            Some(ti) => {
                out.push(1);
                out.extend_from_slice(&ti.to_le_bytes());
            }
            None => out.push(0),
        }
        out.extend_from_slice(&t.day.to_le_bytes());
        match &t.model {
            Some(m) => {
                let len = u32::try_from(m.len())
                    .map_err(|_| CoreError::PayloadTooLarge("model name exceeds u32".to_owned()))?;
                out.push(1);
                out.extend_from_slice(&len.to_le_bytes());
                out.extend_from_slice(m.as_bytes());
            }
            None => out.push(0),
        }
        for tok in t.tokens {
            out.extend_from_slice(&tok.to_le_bytes());
        }
        out.extend_from_slice(&t.prev_cost.to_le_bytes());
        out.push(t.pricing_state);
    }
    Ok(out)
}

pub fn decode_priced_call_tuples(raw: &[u8]) -> CoreResult<Vec<PricedCallTuple>> {
    let mut pos = 0usize;
    let take = |pos: &mut usize, n: usize| -> CoreResult<&[u8]> {
        let end = pos
            .checked_add(n)
            .filter(|&e| e <= raw.len())
            .ok_or_else(|| CoreError::BadRequest("EOF in priced_calls".to_owned()))?;
        let s = &raw[*pos..end];
        *pos = end;
        Ok(s)
    };
    let read_u32 = |pos: &mut usize| -> CoreResult<u32> {
        Ok(u32::from_le_bytes(take(pos, 4)?.try_into().unwrap()))
    };
    let read_i64 = |pos: &mut usize| -> CoreResult<i64> {
        Ok(i64::from_le_bytes(take(pos, 8)?.try_into().unwrap()))
    };
    let count = read_u32(&mut pos)? as usize;
    let mut out = Vec::with_capacity(count.min(raw.len().saturating_sub(pos)));
    for _ in 0..count {
        let seq = read_u32(&mut pos)?;
        let turn_idx = match take(&mut pos, 1)?[0] {
            0 => None,
            1 => Some(read_u32(&mut pos)?),
            other => {
                return Err(CoreError::BadRequest(format!(
                    "invalid turn_idx tag {other} in priced_calls"
                )));
            }
        };
        let day = read_i64(&mut pos)?;
        let model = match take(&mut pos, 1)?[0] {
            0 => None,
            1 => {
                let len = usize::try_from(read_u32(&mut pos)?)
                    .map_err(|_| CoreError::BadRequest("priced_calls model len overflow".to_owned()))?;
                let s = std::str::from_utf8(take(&mut pos, len)?)
                    .map_err(|e| CoreError::BadRequest(format!("invalid utf8 model: {e}")))?;
                Some(s.to_owned())
            }
            other => {
                return Err(CoreError::BadRequest(format!(
                    "invalid model tag {other} in priced_calls"
                )));
            }
        };
        let tokens = [
            read_i64(&mut pos)?,
            read_i64(&mut pos)?,
            read_i64(&mut pos)?,
            read_i64(&mut pos)?,
        ];
        let prev_cost = f64::from_le_bytes(take(&mut pos, 8)?.try_into().unwrap());
        let pricing_state = take(&mut pos, 1)?[0];
        out.push(PricedCallTuple {
            seq,
            turn_idx,
            day,
            model,
            tokens,
            prev_cost,
            pricing_state,
        });
    }
    if pos != raw.len() {
        return Err(CoreError::BadRequest("trailing bytes in priced_calls".to_owned()));
    }
    Ok(out)
}

pub fn encode_priced_calls_chunk(
    codec: &dyn ZstdCodec,
    tuples: &[PricedCallTuple],
) -> CoreResult<Vec<u8>> {
    let raw = encode_priced_call_tuples(tuples)?;
    let comp = codec.compress(&raw, 3)?;
    assert_priced_calls_bound(&comp)?;
    Ok(comp)
}

pub fn decode_priced_calls_chunk(
    codec: &dyn ZstdCodec,
    calls_zst: &[u8],
) -> CoreResult<Vec<PricedCallTuple>> {
    let raw = codec.decompress(calls_zst)?;
    decode_priced_call_tuples(&raw)
}

/// Packs `tuples` into `session_priced_calls` chunks each `<= PRICED_CALLS_MAX_BYTES` (`256 KiB`).
///
/// Uses a single-compression fast path when the full slice fits, and ratio-guided
/// exponential probing + binary search when splitting across multiple chunks.
pub fn pack_priced_calls_chunks(
    codec: &dyn ZstdCodec,
    start_chunk_idx: i64,
    tuples: &[PricedCallTuple],
) -> CoreResult<Vec<(i64, Vec<u8>)>> {
    if tuples.is_empty() {
        return Ok(Vec::new());
    }

    let compress_slice = |slice: &[PricedCallTuple]| -> CoreResult<Vec<u8>> {
        let raw = encode_priced_call_tuples(slice)?;
        Ok(codec.compress(&raw, 3)?)
    };

    let mut out = Vec::new();
    let mut chunk_idx = start_chunk_idx;
    let mut pos = 0usize;
    while pos < tuples.len() {
        let rest = &tuples[pos..];
        let full_comp = compress_slice(rest)?;
        if full_comp.len() <= PRICED_CALLS_MAX_BYTES {
            out.push((chunk_idx, full_comp));
            break;
        }
        if rest.len() == 1 {
            assert_priced_calls_bound(&full_comp)?;
        }

        let est = ((rest.len() as u128 * PRICED_CALLS_MAX_BYTES as u128)
            / full_comp.len().max(1) as u128) as usize;
        let est = est.clamp(1, rest.len() - 1);
        let c_est = compress_slice(&rest[..est])?;

        let (mut lo, mut hi, mut best) = if c_est.len() <= PRICED_CALLS_MAX_BYTES {
            let mut cur_lo = est;
            let mut cur_best = c_est;
            let cur_hi;
            loop {
                let next = cur_lo.saturating_mul(2).min(rest.len());
                if next >= rest.len() {
                    cur_hi = rest.len();
                    break;
                }
                let c_next = compress_slice(&rest[..next])?;
                if c_next.len() <= PRICED_CALLS_MAX_BYTES {
                    cur_lo = next;
                    cur_best = c_next;
                } else {
                    cur_hi = next;
                    break;
                }
            }
            (cur_lo, cur_hi, cur_best)
        } else {
            let mut cur_hi = est;
            let mut probe = (est / 2).max(1);
            let cur_lo;
            let cur_best;
            loop {
                let c_probe = compress_slice(&rest[..probe])?;
                if c_probe.len() <= PRICED_CALLS_MAX_BYTES {
                    cur_lo = probe;
                    cur_best = c_probe;
                    break;
                }
                if probe == 1 {
                    assert_priced_calls_bound(&c_probe)?;
                }
                cur_hi = probe;
                probe = (probe / 2).max(1);
            }
            (cur_lo, cur_hi, cur_best)
        };

        while lo + 1 < hi {
            let mid = lo + (hi - lo) / 2;
            let c_mid = compress_slice(&rest[..mid])?;
            if c_mid.len() <= PRICED_CALLS_MAX_BYTES {
                lo = mid;
                best = c_mid;
            } else {
                hi = mid;
            }
        }

        assert_priced_calls_bound(&best)?;
        out.push((chunk_idx, best));
        chunk_idx += 1;
        pos += lo;
    }
    Ok(out)
}
