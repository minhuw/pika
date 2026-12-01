//! RFC-001 §8.1.1 Suite 1: Exhaustive bounded acyclic `stateright` model checks aligned 1:1 with
//! `crates/pika-core/src/` (`ingest.rs`, `seal.rs`, `gc.rs`, `read_pin.rs`, `search_index/ops.rs`,
//! `search_index/pipeline.rs`, `search_seam.rs`, `fold.rs`, `catalog.rs`) under a realistic
//! distributed fault model:
//!
//! 1. **Hardened GC & Multipart Lifecycle (`GcLifecycleModel`)**:
//!    `object_intents -> retired_objects -> sweep_gc` with partial `delete_batch` failures
//!    (Tx 1 -> partial/full `Objects` ops -> Tx 2 removing ONLY succeeded retired IDs),
//!    `abort_multipart`, stream prefix sweeps, bounded clock skew, and late-completing `PUT`s
//!    arriving after intent expiry + `sweep_gc` (tracked as isolated orphans awaiting
//!    reconciliation).
//! 2. **Unified Storage Safety (`UnifiedStorageModel`)**:
//!    `prepare_batch <-> commit_batch_tx <-> seal_stream <-> ReadPin <-> DELETE <-> sweep_gc`
//!    covering multi-stream atomic commits & rollbacks (`Committed | Reprepare | Conflict | Gap |
//!    Err`), inline + staged chunks, `VerifiedSealedOverlap`, racing ingest & seal workers,
//!    `ReadPin` Pass 1 / Pass 2 across all 3 tail modes (`InlineOnly`, `LargeInlineGt512k`,
//!    `StagedObject`), grace `DELETE`, partial `delete_batch` failures, bounded clock skew
//!    (`|skew| < grace - pin` between Worker/DO/GC/Reader clocks), and late-completing `PUT`s.
//! 3. **Multi-Segment Search Index Safety (`SearchIndexModel`)**:
//!    1:1 model of `search_hot` (`hot_seq` + `settings.flushed_hot_seq`), multiple immutable
//!    `index_segments` (`built_gen`, `sid_bitmap`, `docs`), `'flush'` and `'merge'` `flush_leases`
//!    with TTL expiry and `lease_gen`, `index_dead_upto` (inclusive `<= upto`, `u32::MAX`
//!    exclusively for `DELETE`), `index_dead_doc` (fine-grained `(sid, seq, part)` for late
//!    `nested_memory` `toolResult`), `session_dream` enter & unlink (preserving `dead_upto`),
//!    concurrent `flush_search_hot` + `merge_index_segments` (including 100%-dead empty swap),
//!    pinned search readers relying on `grace_delete_ms`, and `purge_eligible_tombstones`
//!    (`min_open_lease_gen` + `sid_bitmap` + `built_gen`) under crashes, expired leases, and
//!    bounded clock skew.
//!
//! Two-tier CI budget:
//! - Default `#[test]` suite (`cargo test -p pika-core --test suite1_stateright`) runs in <= 4–5s.
//! - `#[ignore]` `*_deep` tests explore wider bounds on demand.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

use stateright::{Checker, Model, Property};

// ============================================================================
// Shared Clock Skew & Checker Helpers
// ============================================================================

/// Base offset added to all discrete ticks so signed clock skews never underflow `u8`.
const BASE_TICK: i16 = 4;

/// Bounded per-component clock offsets relative to true wall-clock ticks.
/// Real `pika-core` defaults: `pin_ttl_ms = 600_000` (10m), `grace_delete_ms = 900_000` (15m),
/// margin = `300_000` (5m). In discrete ticks we use `PIN_TTL = 1`, `GRACE_TICKS = 4` (margin = 3),
/// and require `(do_skew - reader_skew) + (gc_skew - writer_skew) < GRACE_TICKS - PIN_TTL`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct ClockSkews {
    do_skew: i8,
    worker0_skew: i8,
    worker1_skew: i8,
    gc_skew: i8,
    reader_skew: i8,
}

impl ClockSkews {
    const fn zero() -> Self {
        Self {
            do_skew: 0,
            worker0_skew: 0,
            worker1_skew: 0,
            gc_skew: 0,
            reader_skew: 0,
        }
    }

    /// Knife-edge bounded skew (`|skew_a - skew_b| <= 1`, combined margin `2 < 3 = GRACE - PIN`):
    /// - Stretches `ReadPin` / search reader deadline (`do_skew = +1`, `reader_skew = 0`)
    /// - Accelerates GC expiry/deletion (`gc_skew = +1`, `worker0_skew = 0`)
    /// - Causes Worker 1's clock (`+1`) to outrun Worker 0's (`0`) on lease/intent TTL checks.
    const fn adversarial() -> Self {
        Self {
            do_skew: 1,
            worker0_skew: 0,
            worker1_skew: 1,
            gc_skew: 1,
            reader_skew: 0,
        }
    }

    /// Opposite bounded skew direction (`worker0` fast, `gc` slow, `reader` fast).
    const fn reverse() -> Self {
        Self {
            do_skew: 0,
            worker0_skew: 1,
            worker1_skew: 0,
            gc_skew: 0,
            reader_skew: 1,
        }
    }

    fn do_now(self, real_tick: u8) -> u8 {
        clock_now(real_tick, self.do_skew)
    }

    fn worker_now(self, w: u8, real_tick: u8) -> u8 {
        let skew = if w == 0 {
            self.worker0_skew
        } else {
            self.worker1_skew
        };
        clock_now(real_tick, skew)
    }

    fn gc_now(self, real_tick: u8) -> u8 {
        clock_now(real_tick, self.gc_skew)
    }

    fn reader_now(self, real_tick: u8) -> u8 {
        clock_now(real_tick, self.reader_skew)
    }
}

#[inline]
fn clock_now(real_tick: u8, skew: i8) -> u8 {
    u8::try_from(BASE_TICK + i16::from(real_tick) + i16::from(skew))
        .expect("clock_now stays within u8")
}

fn run_checked_with_threads<M>(label: &str, model: M, threads: usize) -> usize
where
    M: Model + Send + Sync + 'static,
    M::State: std::fmt::Debug + Clone + Eq + std::hash::Hash + Send + Sync + 'static,
    M::Action: std::fmt::Debug + Clone + PartialEq + Send + Sync,
{
    let started = Instant::now();
    let checker = model.checker().threads(threads).spawn_bfs().join();
    let unique = checker.unique_state_count();
    let total = checker.state_count();
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    eprintln!(
        "[stateright] {label}: unique_states={unique}, total_states={total}, elapsed={elapsed_ms:.1}ms"
    );
    checker.assert_properties();
    unique
}

/// Fast-tier runner: 2 checker threads per `#[test]` so Cargo's parallel test execution avoids
/// CPU oversubscription while still parallelizing larger BFS frontiers.
fn run_checked<M>(label: &str, model: M) -> usize
where
    M: Model + Send + Sync + 'static,
    M::State: std::fmt::Debug + Clone + Eq + std::hash::Hash + Send + Sync + 'static,
    M::Action: std::fmt::Debug + Clone + PartialEq + Send + Sync,
{
    run_checked_with_threads(label, model, 2)
}

/// Deep-tier runner (`#[ignore]`): 4 checker threads per test for multi-million-state models.
fn run_checked_deep<M>(label: &str, model: M) -> usize
where
    M: Model + Send + Sync + 'static,
    M::State: std::fmt::Debug + Clone + Eq + std::hash::Hash + Send + Sync + 'static,
    M::Action: std::fmt::Debug + Clone + PartialEq + Send + Sync,
{
    run_checked_with_threads(label, model, 4)
}

// ============================================================================
// Model 1: Hardened GC & Multipart Lifecycle
//   (object_intents -> retired_objects -> sweep_gc)
//   Aligned with `crates/pika-core/src/gc.rs` & `catalog.rs`
// ============================================================================

const GC_INTENT_TTL: u8 = 2;
const GC_GRACE_TICKS: u8 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
enum GcObjKind {
    MultipartInProgress,
    Present,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct GcIntentEntry {
    expires_at: u8,
    is_multipart: bool,
    in_prefix: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
enum GcRetireTarget {
    SingleObj(u8),
    StreamPrefix,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct GcRetiredRow {
    rid: u8,
    target: GcRetireTarget,
    has_upload_id: bool,
    delete_after: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct GcInFlight {
    due_rows: Vec<GcRetiredRow>,
    succeeded_rids: Vec<u8>,
    pre_existing_objs: BTreeSet<u8>,
    objects_step_done: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct GcModelState {
    now_tick: u8,
    next_id: u8,
    next_rid: u8,
    fault_budget: u8,
    prefix_retired: bool,
    /// Physical `Objects` store: obj_id -> (GcObjKind, in_prefix).
    objects: BTreeMap<u8, (GcObjKind, bool)>,
    /// Async in-flight PUTs not yet landed in `Objects`: obj_id -> (is_multipart, in_prefix).
    pending_puts: BTreeMap<u8, (bool, bool)>,
    /// `object_intents` table: obj_id -> GcIntentEntry.
    intents: BTreeMap<u8, GcIntentEntry>,
    /// `retired_objects` table (strictly mirrors `catalog.rs` rows).
    retired: Vec<GcRetiredRow>,
    /// Live catalog-referenced objects.
    committed_live: BTreeSet<u8>,
    /// Objects whose late PUT arrived AFTER `object_intents` expiry + `sweep_gc` removed retired row.
    late_put_orphans: BTreeSet<u8>,
    /// Active two-phase `sweep_gc` (between Tx 1, Objects ops, and Tx 2).
    in_flight: Option<GcInFlight>,
    /// Safety violation flag: `retired_objects` row deleted while non-late-PUT object still present.
    retired_removed_prematurely: bool,
    /// Non-vacuity witnesses.
    saw_partial_delete: bool,
    saw_partial_batch_within_err: bool,
    saw_multipart_abort: bool,
    saw_prefix_sweep: bool,
    saw_late_put_orphan: bool,
    saw_reprepare_zero_mutation: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum GcAction {
    PrepareSinglePut { in_prefix: bool },
    PrepareMultipart,
    CompletePut(u8),
    CommitSuccess(u8),
    CommitReprepare(u8),
    DeleteRetireSingle(u8),
    DeleteRetirePrefix,
    SweepTx1,
    SweepObjsAllOk,
    SweepObjsPartial { physical_partial: bool },
    SweepObjsFailOrCrash,
    SweepTx2,
    Tick,
}

struct GcLifecycleModel {
    max_objects: u8,
    max_tick: u8,
    max_faults: u8,
    skews: ClockSkews,
}

impl GcLifecycleModel {
    fn has_pending_gc_work(&self, s: &GcModelState) -> bool {
        if s.in_flight.is_some() {
            return true;
        }
        let gc_now = self.skews.gc_now(s.now_tick);
        let has_expired_intent = s.intents.values().any(|i| i.expires_at <= gc_now);
        let has_due_retired = s.retired.iter().any(|r| r.delete_after <= gc_now);
        has_expired_intent || has_due_retired
    }

    fn apply_row_delete(s: &mut GcModelState, row: GcRetiredRow) {
        if row.has_upload_id {
            s.saw_multipart_abort = true;
        }
        match row.target {
            GcRetireTarget::SingleObj(id) => {
                // `gc.rs:86-95`: abort_multipart (if upload_id) then delete_batch removes object
                // whether `MultipartInProgress` or `Present`.
                s.objects.remove(&id);
                s.late_put_orphans.remove(&id);
            }
            GcRetireTarget::StreamPrefix => {
                // `gc.rs:105-146`: `list_page` + `chunked_delete_batch` removes all keys under prefix.
                let removed: Vec<u8> = s
                    .objects
                    .iter()
                    .filter(|(_, (_, in_pfx))| *in_pfx)
                    .map(|(&id, _)| id)
                    .collect();
                for id in removed {
                    s.objects.remove(&id);
                    s.late_put_orphans.remove(&id);
                }
                s.saw_prefix_sweep = true;
            }
        }
    }
}

impl Model for GcLifecycleModel {
    type State = GcModelState;
    type Action = GcAction;

    fn init_states(&self) -> Vec<Self::State> {
        vec![GcModelState {
            now_tick: 0,
            next_id: 0,
            next_rid: 0,
            fault_budget: self.max_faults,
            prefix_retired: false,
            objects: BTreeMap::new(),
            pending_puts: BTreeMap::new(),
            intents: BTreeMap::new(),
            retired: Vec::new(),
            committed_live: BTreeSet::new(),
            late_put_orphans: BTreeSet::new(),
            in_flight: None,
            retired_removed_prematurely: false,
            saw_partial_delete: false,
            saw_partial_batch_within_err: false,
            saw_multipart_abort: false,
            saw_prefix_sweep: false,
            saw_late_put_orphan: false,
            saw_reprepare_zero_mutation: false,
        }]
    }

    fn actions(&self, s: &Self::State, actions: &mut Vec<Self::Action>) {
        // Complete in-flight two-phase `sweep_gc` steps (while still allowing concurrent late PUTs).
        for &id in s.pending_puts.keys() {
            actions.push(GcAction::CompletePut(id));
        }

        if let Some(flight) = &s.in_flight {
            if !flight.objects_step_done {
                actions.push(GcAction::SweepObjsAllOk);
                if s.fault_budget > 0 {
                    actions.push(GcAction::SweepObjsFailOrCrash);
                    if flight.due_rows.len() >= 2 {
                        actions.push(GcAction::SweepObjsPartial {
                            physical_partial: false,
                        });
                        actions.push(GcAction::SweepObjsPartial {
                            physical_partial: true,
                        });
                    }
                }
            } else {
                actions.push(GcAction::SweepTx2);
            }
            return;
        }

        let gc_at_max = self.skews.gc_now(self.max_tick);
        let worker_now = self.skews.worker_now(0, s.now_tick);
        let do_now = self.skews.do_now(s.now_tick);

        // Allocate new objects early enough that abandoned intents expire before `max_tick`.
        if s.next_id < self.max_objects
            && s.now_tick == 0
            && worker_now + GC_INTENT_TTL <= gc_at_max
        {
            actions.push(GcAction::PrepareSinglePut { in_prefix: false });
            if !s.prefix_retired {
                actions.push(GcAction::PrepareSinglePut { in_prefix: true });
            }
            actions.push(GcAction::PrepareMultipart);
        }

        for (&id, intent) in &s.intents {
            // Can only commit once PUT/multipart landed in Objects (not still in pending_puts).
            if !s.pending_puts.contains_key(&id) && intent.expires_at > do_now {
                actions.push(GcAction::CommitSuccess(id));
            }
            if s.fault_budget > 0 && !s.saw_reprepare_zero_mutation {
                actions.push(GcAction::CommitReprepare(id));
            }
        }

        // Retire live objects only while their grace window fits within `max_tick`.
        if do_now + GC_GRACE_TICKS <= gc_at_max {
            let mut has_live_prefix_obj = false;
            for &id in &s.committed_live {
                let in_pfx = s.objects.get(&id).is_some_and(|&(_, p)| p);
                if in_pfx {
                    has_live_prefix_obj = true;
                } else {
                    actions.push(GcAction::DeleteRetireSingle(id));
                }
            }
            if has_live_prefix_obj && !s.prefix_retired {
                actions.push(GcAction::DeleteRetirePrefix);
            }
        }

        if self.has_pending_gc_work(s) {
            actions.push(GcAction::SweepTx1);
        }

        if s.now_tick < self.max_tick {
            actions.push(GcAction::Tick);
        }
    }

    fn next_state(&self, s: &Self::State, action: Self::Action) -> Option<Self::State> {
        let mut next = s.clone();
        let do_now = self.skews.do_now(next.now_tick);
        let worker_now = self.skews.worker_now(0, next.now_tick);
        let gc_now = self.skews.gc_now(next.now_tick);

        match action {
            GcAction::PrepareSinglePut { in_prefix } => {
                let id = next.next_id;
                next.next_id += 1;
                next.intents.insert(
                    id,
                    GcIntentEntry {
                        expires_at: worker_now + GC_INTENT_TTL,
                        is_multipart: false,
                        in_prefix,
                    },
                );
                next.pending_puts.insert(id, (false, in_prefix));
            }
            GcAction::PrepareMultipart => {
                let id = next.next_id;
                next.next_id += 1;
                next.intents.insert(
                    id,
                    GcIntentEntry {
                        expires_at: worker_now + GC_INTENT_TTL,
                        is_multipart: true,
                        in_prefix: false,
                    },
                );
                next.pending_puts.insert(id, (true, false));
            }
            GcAction::CompletePut(id) => {
                let (is_mp, in_prefix) = next.pending_puts.remove(&id)?;
                let kind = if is_mp {
                    GcObjKind::MultipartInProgress
                } else {
                    GcObjKind::Present
                };
                next.objects.insert(id, (kind, in_prefix));
                // If intent already expired AND retired row was already swept, this is a
                // late-completing PUT orphan awaiting out-of-band reconciliation!
                let tracked_in_intent = next.intents.contains_key(&id);
                let already_swept_rids: &[u8] = next
                    .in_flight
                    .as_ref()
                    .filter(|f| f.objects_step_done)
                    .map_or(&[], |f| f.succeeded_rids.as_slice());
                let will_be_swept = next.retired.iter().any(|r| {
                    !already_swept_rids.contains(&r.rid)
                        && (r.target == GcRetireTarget::SingleObj(id)
                            || (in_prefix && r.target == GcRetireTarget::StreamPrefix))
                });
                if !tracked_in_intent && !will_be_swept && !next.committed_live.contains(&id) {
                    next.late_put_orphans.insert(id);
                    next.saw_late_put_orphan = true;
                }
            }
            GcAction::CommitSuccess(id) => {
                let entry = *next.intents.get(&id)?;
                if entry.expires_at <= do_now || next.pending_puts.contains_key(&id) {
                    return None;
                }
                if entry.in_prefix && next.prefix_retired {
                    // Stream was already deleted before commit; retire unused staged/segment obj.
                    next.intents.remove(&id);
                    let rid = next.next_rid;
                    next.next_rid += 1;
                    next.retired.push(GcRetiredRow {
                        rid,
                        target: GcRetireTarget::SingleObj(id),
                        has_upload_id: false,
                        delete_after: do_now + GC_GRACE_TICKS,
                    });
                    return Some(next);
                }
                // Atomically consume unexpired intent and mark object live (`Present`).
                next.intents.remove(&id);
                next.objects
                    .insert(id, (GcObjKind::Present, entry.in_prefix));
                next.committed_live.insert(id);
            }
            GcAction::CommitReprepare(id) => {
                // `consume_unexpired_intents` checks without mutating `object_intents`.
                let _ = next.intents.get(&id)?;
                next.fault_budget -= 1;
                next.saw_reprepare_zero_mutation = true;
            }
            GcAction::DeleteRetireSingle(id) => {
                if !next.committed_live.remove(&id) {
                    return None;
                }
                let rid = next.next_rid;
                next.next_rid += 1;
                next.retired.push(GcRetiredRow {
                    rid,
                    target: GcRetireTarget::SingleObj(id),
                    has_upload_id: false,
                    delete_after: do_now + GC_GRACE_TICKS,
                });
            }
            GcAction::DeleteRetirePrefix => {
                next.prefix_retired = true;
                let prefix_live: Vec<u8> = next
                    .committed_live
                    .iter()
                    .copied()
                    .filter(|id| next.objects.get(id).is_some_and(|&(_, p)| p))
                    .collect();
                for id in prefix_live {
                    next.committed_live.remove(&id);
                }
                let rid = next.next_rid;
                next.next_rid += 1;
                next.retired.push(GcRetiredRow {
                    rid,
                    target: GcRetireTarget::StreamPrefix,
                    has_upload_id: false,
                    delete_after: do_now + GC_GRACE_TICKS,
                });
            }
            GcAction::SweepTx1 => {
                // Tx 1 (`gc.rs:65-67`): expire intents (`expires_at <= gc_now`) into
                // `retired_objects` (`delete_after = gc_now`), then read due `retired_objects`.
                let expired: Vec<(u8, GcIntentEntry)> = next
                    .intents
                    .iter()
                    .filter(|(_, v)| v.expires_at <= gc_now)
                    .map(|(&k, &v)| (k, v))
                    .collect();
                for (id, entry) in expired {
                    next.intents.remove(&id);
                    let rid = next.next_rid;
                    next.next_rid += 1;
                    next.retired.push(GcRetiredRow {
                        rid,
                        target: GcRetireTarget::SingleObj(id),
                        has_upload_id: entry.is_multipart,
                        delete_after: gc_now,
                    });
                }
                let due_rows: Vec<GcRetiredRow> = next
                    .retired
                    .iter()
                    .copied()
                    .filter(|r| r.delete_after <= gc_now)
                    .collect();
                if !due_rows.is_empty() {
                    next.in_flight = Some(GcInFlight {
                        due_rows,
                        succeeded_rids: Vec::new(),
                        pre_existing_objs: BTreeSet::new(),
                        objects_step_done: false,
                    });
                }
            }
            GcAction::SweepObjsAllOk => {
                let pre_existing: BTreeSet<u8> = next.objects.keys().copied().collect();
                let due = next.in_flight.as_ref()?.due_rows.clone();
                let mut ok_rids = Vec::with_capacity(due.len());
                for row in due {
                    Self::apply_row_delete(&mut next, row);
                    ok_rids.push(row.rid);
                }
                let flight = next.in_flight.as_mut()?;
                flight.succeeded_rids = ok_rids;
                flight.pre_existing_objs = pre_existing;
                flight.objects_step_done = true;
            }
            GcAction::SweepObjsPartial { physical_partial } => {
                // Mirrors `gc.rs:85-177`:
                // - Kind A: first due item succeeds -> added to `succeeded_rids`; remaining item(s)
                //   fail -> NOT added to `succeeded_rids` (stay in `retired_objects` for retry!).
                // - Kind B (`physical_partial == true`): a failed `delete_batch` ALSO physically
                //   deleted one key before returning `Err`, yet its `rid` stays out of
                //   `succeeded_rids` so the next sweep retries idempotently.
                let pre_existing: BTreeSet<u8> = next.objects.keys().copied().collect();
                let due = next.in_flight.as_ref()?.due_rows.clone();
                if due.len() < 2 {
                    return None;
                }
                next.fault_budget -= 1;
                Self::apply_row_delete(&mut next, due[0]);
                if physical_partial {
                    Self::apply_row_delete(&mut next, due[1]);
                    next.saw_partial_batch_within_err = true;
                }
                next.saw_partial_delete = true;
                let flight = next.in_flight.as_mut()?;
                flight.succeeded_rids = vec![due[0].rid];
                flight.pre_existing_objs = pre_existing;
                flight.objects_step_done = true;
            }
            GcAction::SweepObjsFailOrCrash => {
                // Outside-Tx Objects failure or worker crash: Tx 2 NEVER runs!
                next.fault_budget -= 1;
                next.in_flight = None;
            }
            GcAction::SweepTx2 => {
                // Tx 2 (`gc.rs:169-173`): delete ONLY `succeeded_rids` from `retired_objects`.
                let flight = next.in_flight.take()?;
                if !flight.objects_step_done {
                    return None;
                }
                for rid in &flight.succeeded_rids {
                    if let Some(row) = next.retired.iter().find(|r| r.rid == *rid).copied() {
                        match row.target {
                            GcRetireTarget::SingleObj(id) => {
                                if flight.pre_existing_objs.contains(&id)
                                    && next.objects.contains_key(&id)
                                {
                                    next.retired_removed_prematurely = true;
                                }
                            }
                            GcRetireTarget::StreamPrefix => {
                                let still_present = next.objects.iter().any(|(id, &(_, p))| {
                                    p && flight.pre_existing_objs.contains(id)
                                });
                                if still_present {
                                    next.retired_removed_prematurely = true;
                                }
                            }
                        }
                    }
                }
                next.retired
                    .retain(|r| !flight.succeeded_rids.contains(&r.rid));
            }
            GcAction::Tick => {
                next.now_tick += 1;
            }
        }
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("live_objects_never_deleted", |_, s: &Self::State| {
                s.committed_live
                    .iter()
                    .all(|id| matches!(s.objects.get(id), Some((GcObjKind::Present, _))))
            }),
            Property::always(
                "uploaded_active_intent_objects_never_deleted",
                |_, s: &Self::State| {
                    s.intents
                        .keys()
                        .all(|id| s.pending_puts.contains_key(id) || s.objects.contains_key(id))
                },
            ),
            Property::always(
                "retired_never_removed_before_object_delete",
                |_, s: &Self::State| !s.retired_removed_prematurely,
            ),
            Property::always(
                "late_put_orphans_never_in_live_catalog",
                |_, s: &Self::State| s.late_put_orphans.is_disjoint(&s.committed_live),
            ),
            Property::sometimes("partial_delete_batch_recovered", |_, s: &Self::State| {
                s.saw_partial_delete && s.retired.is_empty()
            }),
            Property::sometimes(
                "partial_batch_within_err_recovered",
                |_, s: &Self::State| s.saw_partial_batch_within_err && s.retired.is_empty(),
            ),
            Property::sometimes("multipart_aborted_and_cleaned", |_, s: &Self::State| {
                s.saw_multipart_abort
            }),
            Property::sometimes("prefix_sweep_reclaimed_objects", |_, s: &Self::State| {
                s.saw_prefix_sweep
            }),
            Property::sometimes(
                "late_put_after_intent_expiry_isolated",
                |_, s: &Self::State| s.saw_late_put_orphan,
            ),
            Property::sometimes("reprepare_preserves_intents", |_, s: &Self::State| {
                s.saw_reprepare_zero_mutation
            }),
            Property::eventually(
                "all_garbage_collected_or_tracked_as_late_orphan",
                |m: &Self, s: &Self::State| {
                    let accounted: BTreeSet<u8> = s
                        .committed_live
                        .union(&s.late_put_orphans)
                        .copied()
                        .collect();
                    let present: BTreeSet<u8> = s.objects.keys().copied().collect();
                    s.now_tick == m.max_tick
                        && s.in_flight.is_none()
                        && s.pending_puts.is_empty()
                        && !m.has_pending_gc_work(s)
                        && s.intents.is_empty()
                        && s.retired.is_empty()
                        && present == accounted
                },
            ),
        ]
    }
}

// ============================================================================
// Model 2: Unified Storage Safety Model
//   (prepare_batch <-> commit_batch_tx <-> seal_stream <-> ReadPin <-> DELETE <-> sweep_gc)
//   Aligned with `ingest.rs`, `seal.rs`, `read_pin.rs`, `gc.rs`, `catalog.rs`
// ============================================================================

const STORAGE_PIN_TTL: u8 = 1;
const STORAGE_INTENT_TTL: u8 = 2;
const STORAGE_GRACE_TICKS: u8 = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum TailStorageMode {
    InlineOnly,
    LargeInlineGt512k,
    StagedObject,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum StoredObj {
    /// `.pjl` segment or staged chunk carrying exact lines for `[start, start + lines.len())`.
    Pjl { sid: u8, start: u8, lines: Vec<u8> },
    /// `.pdx` sidecar belonging to a sealed segment of `sid`.
    Pdx { sid: u8 },
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct SegMeta {
    start: u8,
    end: u8,
    pjl_obj: u8,
    pdx_obj: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct TailChunkMeta {
    chunk_seq: u8,
    start: u8,
    end: u8,
    inline_lines: Option<Vec<u8>>,
    staged_obj: Option<u8>,
    is_large_inline: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
struct StreamCatalog {
    exists: bool,
    deleted: bool,
    length: u8,
    sealed_len: u8,
    next_chunk_seq: u8,
    segments: Vec<SegMeta>,
    tail_chunks: Vec<TailChunkMeta>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum StorageRetireTarget {
    Obj(u8),
    StreamPrefix(u8),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct StorageRetiredRow {
    rid: u8,
    target: StorageRetireTarget,
    delete_after: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct StorageGcInFlight {
    due_rows: Vec<StorageRetiredRow>,
    succeeded_rids: Vec<u8>,
    pre_existing_objs: BTreeSet<u8>,
    objects_step_done: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct VerifiedOverlapModel {
    sid: u8,
    sealed_len: u8,
    seg_pjl_objs: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct PreparedStreamModel {
    sid: u8,
    offset: u8,
    lines: Vec<u8>,
    mode: TailStorageMode,
    staged_obj: Option<u8>,
    inject_commit_err: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct IngestWorker {
    entries: Vec<PreparedStreamModel>,
    verified_overlaps: Vec<VerifiedOverlapModel>,
    intent_keys: Vec<u8>,
    pending_uploads: Vec<(u8, StoredObj)>,
    uploaded: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct SealWorker {
    sid: u8,
    expected_sealed_len: u8,
    max_chunk_seq: u8,
    lines: Vec<u8>,
    retired_staged: Vec<u8>,
    pjl_obj: u8,
    pdx_obj: u8,
    uploaded: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct PinnedTailRef {
    start: u8,
    end: u8,
    staged_obj: Option<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ActiveReadPin {
    sid: u8,
    deadline: u8,
    sealed_len: u8,
    snapshot_end: u8,
    pinned_segments: Vec<SegMeta>,
    inline_tail: Option<Vec<u8>>,
    tail_chunks: Vec<PinnedTailRef>,
    expected_lines: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum ReadOutcome {
    OkExact,
    Err404Deleted,
    Err503Unavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum BatchKind {
    /// Single-stream append on stream 0 at current length.
    AppendStream0,
    /// Overlapping replay on stream 0 from offset 0 (`[0..cur_len]` + next line), exercising
    /// `VerifiedSealedOverlap`, tail overlap slicing, and concurrent-seal `Reprepare`.
    OverlapReplayStream0,
    /// Multi-stream atomic batch touching stream 0 + stream 1 (both valid).
    MultiStreamOk,
    /// Multi-stream batch: stream 0 valid, stream 1 hits `Conflict` -> full rollback.
    MultiStreamConflict,
    /// Multi-stream batch: stream 0 valid, stream 1 hits `Gap` -> full rollback.
    MultiStreamGap,
    /// Multi-stream batch: stream 0 valid, stream 1 hits `CoreError` -> full rollback.
    MultiStreamErr,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct UnifiedStorageState {
    now_tick: u8,
    next_obj_id: u8,
    next_rid: u8,
    batches_started: u8,
    seals_started: u8,
    fault_budget: u8,
    /// SQLite catalog tables (`streams`, `segments`, `tail_chunks`, `deleted_streams`).
    streams: [StreamCatalog; 2],
    /// Ground-truth committed log oracle (updated ONLY on `CommitOutcome::Committed`).
    oracle_log: [Vec<u8>; 2],
    ever_created: [bool; 2],
    /// Physical `Objects` store.
    objects: BTreeMap<u8, StoredObj>,
    /// `object_intents` table.
    intents: BTreeMap<u8, u8>,
    /// `retired_objects` table.
    retired: Vec<StorageRetiredRow>,
    /// Objects that landed via delayed `IngestUploadOk` / `SealUploadOk` PUT after `object_intents`
    /// expiry + `sweep_gc` (isolated orphans awaiting reconciliation, never live-referenced).
    late_put_orphans: BTreeSet<u8>,
    /// Racing ingest workers (up to 2).
    ingest_workers: [Option<IngestWorker>; 2],
    /// Racing `seal_stream` workers (up to 2).
    seal_workers: [Option<SealWorker>; 2],
    /// Active `ReadPin` on stream 0.
    read_pin: Option<ActiveReadPin>,
    read_outcome: Option<ReadOutcome>,
    read_resolved_within_deadline: Option<bool>,
    staged_evict_used: bool,
    /// Active two-phase `sweep_gc`.
    gc_flight: Option<StorageGcInFlight>,
    /// Safety flags.
    saw_partial_batch_commit: bool,
    read_pin_data_corrupted: bool,
    retired_removed_prematurely: bool,
    /// Non-vacuity witnesses.
    saw_concurrent_seal_reprepare: bool,
    saw_seal_retry_concurrent: bool,
    saw_read_pin_sealed_fallback: bool,
    saw_partial_delete: bool,
    saw_late_put_after_gc: bool,
    saw_multistream_committed: bool,
    saw_multistream_rollback_conflict: bool,
    saw_multistream_rollback_gap: bool,
    saw_multistream_rollback_err: bool,
    saw_verified_sealed_overlap: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum StorageAction {
    PrepareBatch(u8, BatchKind),
    /// Models both on-time uploads and late-completing PUTs arriving after intent expiry + `sweep_gc`.
    IngestUploadOk(u8),
    IngestFailOrCrash(u8),
    IngestCommit(u8),
    SealStart(u8),
    /// Models both on-time segment uploads and late-completing PUTs arriving after intent expiry + `sweep_gc`.
    SealUploadOk(u8),
    SealFailOrCrash(u8),
    SealCommit(u8),
    AcquirePin,
    EvictRetiredStagedForFallback,
    ResolvePin,
    DeleteStream0,
    SweepTx1,
    SweepObjsAllOk,
    SweepObjsPartial,
    SweepObjsFailOrCrash,
    SweepTx2,
    Tick,
}

struct UnifiedStorageModel {
    tail_mode: TailStorageMode,
    max_lines_s0: u8,
    max_batches: u8,
    max_seals: u8,
    max_faults: u8,
    max_tick: u8,
    start_cutoff_tick: u8,
    enable_multistream_failures: bool,
    enable_read_pin: bool,
    enable_racing_seal: bool,
    enable_late_put: bool,
    enable_partial_gc: bool,
    skews: ClockSkews,
}

impl UnifiedStorageModel {
    fn line_payload(sid: u8, seq: u8) -> u8 {
        10 + sid * 20 + seq
    }

    fn conflict_payload(sid: u8, seq: u8) -> u8 {
        90 + sid * 20 + seq
    }

    fn live_referenced_objects(s: &UnifiedStorageState) -> BTreeSet<u8> {
        let mut live = BTreeSet::new();
        for st in &s.streams {
            if st.exists && !st.deleted {
                for seg in &st.segments {
                    live.insert(seg.pjl_obj);
                    live.insert(seg.pdx_obj);
                }
                for tc in &st.tail_chunks {
                    if let Some(k) = tc.staged_obj {
                        live.insert(k);
                    }
                }
            }
        }
        live
    }

    /// Reconstructs stream `[0, st.length)` from catalog `segments` + `tail_chunks` via `Objects`.
    fn reconstruct_stream(s: &UnifiedStorageState, sid: usize) -> Result<Vec<u8>, &'static str> {
        let st = &s.streams[sid];
        if !st.exists || st.deleted {
            return Ok(Vec::new());
        }
        let mut out = Vec::with_capacity(usize::from(st.length));
        let mut cur_off = 0u8;
        for seg in &st.segments {
            if seg.start != cur_off || seg.end <= seg.start {
                return Err("segment offset discontinuity");
            }
            if !matches!(s.objects.get(&seg.pdx_obj), Some(StoredObj::Pdx { sid: p }) if usize::from(*p) == sid)
            {
                return Err("missing or mismatched pdx object");
            }
            let Some(StoredObj::Pjl {
                sid: obj_sid,
                start: obj_start,
                lines,
            }) = s.objects.get(&seg.pjl_obj)
            else {
                return Err("missing pjl segment object");
            };
            if usize::from(*obj_sid) != sid || *obj_start != seg.start {
                return Err("segment pjl header mismatch");
            }
            let want_len = usize::from(seg.end - seg.start);
            if lines.len() != want_len {
                return Err("segment pjl length mismatch");
            }
            out.extend_from_slice(lines);
            cur_off = seg.end;
        }
        if cur_off != st.sealed_len {
            return Err("segments end != sealed_len");
        }
        for tc in &st.tail_chunks {
            if tc.start != cur_off || tc.end <= tc.start {
                return Err("tail_chunk offset discontinuity");
            }
            let want_len = usize::from(tc.end - tc.start);
            if let Some(inline) = &tc.inline_lines {
                if inline.len() != want_len {
                    return Err("inline tail chunk length mismatch");
                }
                out.extend_from_slice(inline);
            } else if let Some(stg_id) = tc.staged_obj {
                let Some(StoredObj::Pjl {
                    sid: obj_sid,
                    start: obj_start,
                    lines,
                }) = s.objects.get(&stg_id)
                else {
                    return Err("missing staged tail object");
                };
                if usize::from(*obj_sid) != sid || tc.start < *obj_start {
                    return Err("staged object bounds mismatch");
                }
                let lo = usize::from(tc.start - *obj_start);
                let hi = usize::from(tc.end - *obj_start);
                if hi > lines.len() || hi - lo != want_len {
                    return Err("staged slice out of bounds");
                }
                out.extend_from_slice(&lines[lo..hi]);
            } else {
                return Err("tail chunk has neither inline nor staged");
            }
            cur_off = tc.end;
        }
        if cur_off != st.length {
            return Err("tail_chunks end != stream length");
        }
        Ok(out)
    }

    fn has_pending_gc_work(&self, s: &UnifiedStorageState) -> bool {
        if s.gc_flight.is_some() {
            return true;
        }
        let gc_now = self.skews.gc_now(s.now_tick);
        s.intents.values().any(|&exp| exp <= gc_now)
            || s.retired.iter().any(|r| r.delete_after <= gc_now)
    }

    fn consume_unexpired_intents(intents: &mut BTreeMap<u8, u8>, keys: &[u8], now: u8) -> bool {
        let unique: BTreeSet<u8> = keys.iter().copied().collect();
        if !unique
            .iter()
            .all(|k| intents.get(k).is_some_and(|&exp| exp > now))
        {
            return false;
        }
        for k in unique {
            intents.remove(&k);
        }
        true
    }

    fn verify_tail_overlap(
        st: &StreamCatalog,
        objects: &BTreeMap<u8, StoredObj>,
        entry: &PreparedStreamModel,
    ) -> Result<usize, ()> {
        let mut cur_off = entry.offset;
        let mut new_start_idx = 0usize;
        let mut tail_map: BTreeMap<u8, u8> = BTreeMap::new();
        for tc in &st.tail_chunks {
            if let Some(inline) = &tc.inline_lines {
                for (i, &b) in inline.iter().enumerate() {
                    tail_map.insert(tc.start + i as u8, b);
                }
            } else if let Some(stg) = tc.staged_obj
                && let Some(StoredObj::Pjl { start, lines, .. }) = objects.get(&stg)
            {
                let lo = usize::from(tc.start - *start);
                let hi = usize::from(tc.end - *start);
                for (i, &b) in lines[lo..hi].iter().enumerate() {
                    tail_map.insert(tc.start + i as u8, b);
                }
            }
        }
        for (idx, &line_byte) in entry.lines.iter().enumerate() {
            let line_end = cur_off + 1;
            if line_end <= st.sealed_len {
                new_start_idx = idx + 1;
                cur_off = line_end;
                continue;
            }
            if line_end <= st.length {
                if tail_map.get(&cur_off) != Some(&line_byte) {
                    return Err(());
                }
                new_start_idx = idx + 1;
                cur_off = line_end;
                continue;
            }
            break;
        }
        Ok(new_start_idx)
    }

    fn record_put_arrival(next: &mut UnifiedStorageState, oid: u8, obj: StoredObj) {
        let obj_sid = match &obj {
            StoredObj::Pjl { sid, .. } | StoredObj::Pdx { sid } => *sid,
        };
        next.objects.insert(oid, obj);
        let in_intents = next.intents.contains_key(&oid);
        let already_swept_rids: &[u8] = next
            .gc_flight
            .as_ref()
            .filter(|f| f.objects_step_done)
            .map_or(&[], |f| f.succeeded_rids.as_slice());
        let will_be_swept = next.retired.iter().any(|r| {
            !already_swept_rids.contains(&r.rid)
                && (r.target == StorageRetireTarget::Obj(oid)
                    || r.target == StorageRetireTarget::StreamPrefix(obj_sid))
        });
        let live = Self::live_referenced_objects(next);
        if !in_intents && !will_be_swept && !live.contains(&oid) {
            next.late_put_orphans.insert(oid);
            next.saw_late_put_after_gc = true;
        }
    }

    fn apply_gc_row(s: &mut UnifiedStorageState, row: StorageRetiredRow) {
        match row.target {
            StorageRetireTarget::Obj(id) => {
                s.objects.remove(&id);
                s.late_put_orphans.remove(&id);
            }
            StorageRetireTarget::StreamPrefix(sid) => {
                let to_remove: Vec<u8> = s
                    .objects
                    .iter()
                    .filter_map(|(&id, obj)| match obj {
                        StoredObj::Pjl { sid: o, .. } | StoredObj::Pdx { sid: o } if *o == sid => {
                            Some(id)
                        }
                        _ => None,
                    })
                    .collect();
                for id in to_remove {
                    s.objects.remove(&id);
                    s.late_put_orphans.remove(&id);
                }
            }
        }
    }

    fn read_segments_range(
        s: &UnifiedStorageState,
        sid: u8,
        segs: &[SegMeta],
        req_start: u8,
        req_end: u8,
    ) -> Result<Vec<u8>, ReadOutcome> {
        let mut out = Vec::new();
        let mut covered = req_start;
        for seg in segs {
            if seg.end <= req_start || seg.start >= req_end {
                continue;
            }
            let c_start = req_start.max(seg.start);
            let c_end = req_end.min(seg.end);
            if c_start != covered {
                return Err(if s.streams[usize::from(sid)].deleted {
                    ReadOutcome::Err404Deleted
                } else {
                    ReadOutcome::Err503Unavailable
                });
            }
            let Some(StoredObj::Pjl { start, lines, .. }) = s.objects.get(&seg.pjl_obj) else {
                return Err(if s.streams[usize::from(sid)].deleted {
                    ReadOutcome::Err404Deleted
                } else {
                    ReadOutcome::Err503Unavailable
                });
            };
            let lo = usize::from(c_start - *start);
            let hi = usize::from(c_end - *start);
            out.extend_from_slice(&lines[lo..hi]);
            covered = c_end;
        }
        if covered != req_end {
            return Err(if s.streams[usize::from(sid)].deleted {
                ReadOutcome::Err404Deleted
            } else {
                ReadOutcome::Err503Unavailable
            });
        }
        Ok(out)
    }
}

impl Model for UnifiedStorageModel {
    type State = UnifiedStorageState;
    type Action = StorageAction;

    fn init_states(&self) -> Vec<Self::State> {
        vec![UnifiedStorageState {
            now_tick: 0,
            next_obj_id: 0,
            next_rid: 0,
            batches_started: 0,
            seals_started: 0,
            fault_budget: self.max_faults,
            streams: [StreamCatalog::default(), StreamCatalog::default()],
            oracle_log: [Vec::new(), Vec::new()],
            ever_created: [false, false],
            objects: BTreeMap::new(),
            intents: BTreeMap::new(),
            retired: Vec::new(),
            late_put_orphans: BTreeSet::new(),
            ingest_workers: [None, None],
            seal_workers: [None, None],
            read_pin: None,
            read_outcome: None,
            read_resolved_within_deadline: None,
            staged_evict_used: false,
            gc_flight: None,
            saw_partial_batch_commit: false,
            read_pin_data_corrupted: false,
            retired_removed_prematurely: false,
            saw_concurrent_seal_reprepare: false,
            saw_seal_retry_concurrent: false,
            saw_read_pin_sealed_fallback: false,
            saw_partial_delete: false,
            saw_late_put_after_gc: false,
            saw_multistream_committed: false,
            saw_multistream_rollback_conflict: false,
            saw_multistream_rollback_gap: false,
            saw_multistream_rollback_err: false,
            saw_verified_sealed_overlap: false,
        }]
    }

    fn actions(&self, s: &Self::State, actions: &mut Vec<Self::Action>) {
        // Progress active two-phase `sweep_gc`.
        if let Some(flight) = &s.gc_flight {
            if !flight.objects_step_done {
                actions.push(StorageAction::SweepObjsAllOk);
                if s.fault_budget > 0 {
                    actions.push(StorageAction::SweepObjsFailOrCrash);
                    if self.enable_partial_gc && flight.due_rows.len() >= 2 {
                        actions.push(StorageAction::SweepObjsPartial);
                    }
                }
            } else {
                actions.push(StorageAction::SweepTx2);
            }
            return;
        }

        let gc_at_max = self.skews.gc_now(self.max_tick);
        let do_now = self.skews.do_now(s.now_tick);

        // Progress active ingest workers.
        for w in 0..2u8 {
            let wi = usize::from(w);
            if let Some(iw) = &s.ingest_workers[wi] {
                if !iw.uploaded {
                    actions.push(StorageAction::IngestUploadOk(w));
                    if s.fault_budget > 0 {
                        actions.push(StorageAction::IngestFailOrCrash(w));
                    }
                } else {
                    actions.push(StorageAction::IngestCommit(w));
                }
            }
        }

        // Progress active seal workers.
        for w in 0..2u8 {
            let wi = usize::from(w);
            if let Some(sw) = &s.seal_workers[wi] {
                if !sw.uploaded {
                    actions.push(StorageAction::SealUploadOk(w));
                    if s.fault_budget > 0 {
                        actions.push(StorageAction::SealFailOrCrash(w));
                    }
                } else {
                    actions.push(StorageAction::SealCommit(w));
                }
            }
        }

        // Spawn new ingest batches at `now_tick <= start_cutoff_tick` (symmetry-breaking: pick
        // first idle slot; in-flight batches still span across all ticks and race with Seal/ReadPin/
        // Delete/Sweep/ClockSkew).
        let idle_ingest = if s.ingest_workers[0].is_none() {
            Some(0u8)
        } else if s.ingest_workers[1].is_none() {
            Some(1u8)
        } else {
            None
        };
        if let Some(w) = idle_ingest
            && s.batches_started < self.max_batches
            && !s.streams[0].deleted
            && s.now_tick <= self.start_cutoff_tick
        {
            let w_now = self.skews.worker_now(w, s.now_tick);
            if w_now + STORAGE_INTENT_TTL <= gc_at_max {
                if self.enable_multistream_failures {
                    if !s.streams[1].exists {
                        actions.push(StorageAction::PrepareBatch(w, BatchKind::MultiStreamOk));
                    } else if s.streams[1].length > 0 && s.streams[0].length < self.max_lines_s0 {
                        actions.push(StorageAction::PrepareBatch(
                            w,
                            BatchKind::OverlapReplayStream0,
                        ));
                        if !s.saw_multistream_rollback_conflict {
                            actions.push(StorageAction::PrepareBatch(
                                w,
                                BatchKind::MultiStreamConflict,
                            ));
                        }
                        if !s.saw_multistream_rollback_gap {
                            actions.push(StorageAction::PrepareBatch(w, BatchKind::MultiStreamGap));
                        }
                        if !s.saw_multistream_rollback_err {
                            actions.push(StorageAction::PrepareBatch(w, BatchKind::MultiStreamErr));
                        }
                    }
                } else if s.streams[0].length < self.max_lines_s0 {
                    actions.push(StorageAction::PrepareBatch(w, BatchKind::AppendStream0));
                    if s.streams[0].length > 0 {
                        actions.push(StorageAction::PrepareBatch(
                            w,
                            BatchKind::OverlapReplayStream0,
                        ));
                    }
                }
            }
        }

        // Spawn `seal_stream` workers on stream 0 whenever unsealed `tail_chunks` exist.
        let idle_seal = if s.seal_workers[0].is_none() {
            Some(0u8)
        } else if self.enable_racing_seal && s.seal_workers[1].is_none() {
            Some(1u8)
        } else {
            None
        };
        if let Some(w) = idle_seal
            && s.seals_started < self.max_seals
            && s.now_tick <= self.start_cutoff_tick
            && s.streams[0].exists
            && !s.streams[0].deleted
            && !s.streams[0].tail_chunks.is_empty()
        {
            let w_now = self.skews.worker_now(w, s.now_tick);
            if w_now + STORAGE_GRACE_TICKS <= gc_at_max {
                actions.push(StorageAction::SealStart(w));
            }
        }

        // `ReadPin` Pass 1 / Pass 2 on stream 0 (plus post-seal staged eviction to exercise fallback).
        if self.enable_read_pin && s.ever_created[0] {
            if s.read_pin.is_none()
                && s.read_outcome.is_none()
                && s.now_tick <= self.start_cutoff_tick
            {
                actions.push(StorageAction::AcquirePin);
            }
            if let Some(pin) = &s.read_pin
                && s.read_outcome.is_none()
            {
                let reader_now = self.skews.reader_now(s.now_tick);
                if !s.staged_evict_used
                    && reader_now <= pin.deadline
                    && s.streams[0].sealed_len >= pin.snapshot_end
                    && !s.streams[0].deleted
                    && pin
                        .tail_chunks
                        .iter()
                        .any(|tc| tc.staged_obj.is_some_and(|k| s.objects.contains_key(&k)))
                {
                    actions.push(StorageAction::EvictRetiredStagedForFallback);
                }
                if reader_now <= pin.deadline + 1 || s.now_tick == self.max_tick {
                    actions.push(StorageAction::ResolvePin);
                }
            }
        }

        // Grace `DELETE` of stream 0 (only while its grace window fits before `max_tick`).
        if s.streams[0].exists
            && !s.streams[0].deleted
            && s.now_tick <= self.start_cutoff_tick
            && do_now + STORAGE_GRACE_TICKS <= gc_at_max
        {
            actions.push(StorageAction::DeleteStream0);
        }

        if self.has_pending_gc_work(s) {
            actions.push(StorageAction::SweepTx1);
        }

        if s.now_tick < self.max_tick {
            let workers_idle = s.ingest_workers[0].is_none()
                && s.ingest_workers[1].is_none()
                && s.seal_workers[0].is_none()
                && s.seal_workers[1].is_none();
            let pin_inactive = s.read_pin.is_none() || s.read_outcome.is_some();
            // Partial-order reduction on post-cutoff idle ticks: once no new mutations can start
            // and no workers or ReadPin are active, run due GC before advancing time.
            let draining_tail = s.now_tick > self.start_cutoff_tick
                && workers_idle
                && pin_inactive
                && !actions.is_empty();
            if !draining_tail {
                actions.push(StorageAction::Tick);
            }
        }
    }

    fn next_state(&self, s: &Self::State, action: Self::Action) -> Option<Self::State> {
        let mut next = s.clone();
        let do_now = self.skews.do_now(next.now_tick);
        let gc_now = self.skews.gc_now(next.now_tick);

        match action {
            StorageAction::PrepareBatch(w, kind) => {
                let wi = usize::from(w);
                if next.ingest_workers[wi].is_some() {
                    return None;
                }
                let w_now = self.skews.worker_now(w, next.now_tick);
                next.batches_started += 1;

                // Build raw stream specs for this batch.
                let s0_len = next.streams[0].length;
                let s1_len = next.streams[1].length;
                let raw_specs: Vec<(u8, u8, Vec<u8>, TailStorageMode, bool)> = match kind {
                    BatchKind::AppendStream0 => vec![(
                        0,
                        s0_len,
                        vec![Self::line_payload(0, s0_len)],
                        self.tail_mode,
                        false,
                    )],
                    BatchKind::OverlapReplayStream0 => {
                        let mut lines: Vec<u8> =
                            (0..=s0_len).map(|seq| Self::line_payload(0, seq)).collect();
                        if lines.len() > usize::from(self.max_lines_s0) {
                            lines.truncate(usize::from(self.max_lines_s0));
                        }
                        vec![(0, 0, lines, self.tail_mode, false)]
                    }
                    BatchKind::MultiStreamOk => vec![
                        (
                            0,
                            s0_len,
                            vec![Self::line_payload(0, s0_len)],
                            self.tail_mode,
                            false,
                        ),
                        (
                            1,
                            0,
                            vec![Self::line_payload(1, 0)],
                            TailStorageMode::StagedObject,
                            false,
                        ),
                    ],
                    BatchKind::MultiStreamConflict => vec![
                        (
                            0,
                            s0_len,
                            vec![Self::line_payload(0, s0_len)],
                            self.tail_mode,
                            false,
                        ),
                        (
                            1,
                            0,
                            vec![Self::conflict_payload(1, 0), Self::line_payload(1, 1)],
                            TailStorageMode::InlineOnly,
                            false,
                        ),
                    ],
                    BatchKind::MultiStreamGap => vec![
                        (
                            0,
                            s0_len,
                            vec![Self::line_payload(0, s0_len)],
                            self.tail_mode,
                            false,
                        ),
                        (
                            1,
                            s1_len + 1,
                            vec![Self::line_payload(1, s1_len + 1)],
                            TailStorageMode::InlineOnly,
                            false,
                        ),
                    ],
                    BatchKind::MultiStreamErr => vec![
                        (
                            0,
                            s0_len,
                            vec![Self::line_payload(0, s0_len)],
                            self.tail_mode,
                            false,
                        ),
                        (
                            1,
                            s1_len,
                            vec![Self::line_payload(1, s1_len)],
                            TailStorageMode::InlineOnly,
                            true,
                        ),
                    ],
                };

                // Phase 1 (`ingest.rs:250-603`): verify sealed overlaps, register object_intents.
                let mut verified_overlaps = Vec::new();
                let mut entries = Vec::new();
                let mut intent_keys = Vec::new();
                let mut pending_uploads = Vec::new();

                for (sid, offset, lines, mode, inject_commit_err) in raw_specs {
                    let st = &next.streams[usize::from(sid)];
                    if !st.deleted && st.exists && offset < st.sealed_len && !lines.is_empty() {
                        // Range-verify against sealed `.pjl` objects in `Objects`.
                        let overlap_end = st.sealed_len.min(offset + lines.len() as u8);
                        let Ok(sealed_bytes) = Self::read_segments_range(
                            &next,
                            sid,
                            &st.segments,
                            offset,
                            overlap_end,
                        ) else {
                            return Some(next);
                        };
                        let want = &lines[..usize::from(overlap_end - offset)];
                        if sealed_bytes != want {
                            // PrepareOutcome::Conflict (zero mutations).
                            return Some(next);
                        }
                        verified_overlaps.push(VerifiedOverlapModel {
                            sid,
                            sealed_len: st.sealed_len,
                            seg_pjl_objs: st.segments.iter().map(|seg| seg.pjl_obj).collect(),
                        });
                    }

                    let staged_obj = if !st.deleted && mode == TailStorageMode::StagedObject {
                        let oid = next.next_obj_id;
                        next.next_obj_id += 1;
                        next.intents.insert(oid, w_now + STORAGE_INTENT_TTL);
                        intent_keys.push(oid);
                        pending_uploads.push((
                            oid,
                            StoredObj::Pjl {
                                sid,
                                start: offset,
                                lines: lines.clone(),
                            },
                        ));
                        Some(oid)
                    } else {
                        None
                    };

                    entries.push(PreparedStreamModel {
                        sid,
                        offset,
                        lines,
                        mode,
                        staged_obj,
                        inject_commit_err,
                    });
                }

                let uploaded = pending_uploads.is_empty();
                next.ingest_workers[wi] = Some(IngestWorker {
                    entries,
                    verified_overlaps,
                    intent_keys,
                    pending_uploads,
                    uploaded,
                });
            }
            StorageAction::IngestUploadOk(w) => {
                let wi = usize::from(w);
                let uploads = {
                    let iw = next.ingest_workers[wi].as_mut()?;
                    if iw.uploaded {
                        return None;
                    }
                    iw.uploaded = true;
                    std::mem::take(&mut iw.pending_uploads)
                };
                for (oid, obj) in uploads {
                    Self::record_put_arrival(&mut next, oid, obj);
                }
            }
            StorageAction::IngestFailOrCrash(w) => {
                let wi = usize::from(w);
                let _iw = next.ingest_workers[wi].take()?;
                next.fault_budget -= 1;
            }
            StorageAction::IngestCommit(w) => {
                let wi = usize::from(w);
                let iw = next.ingest_workers[wi].take()?;
                if !iw.uploaded {
                    return None;
                }
                // Snapshot SQLite catalog BEFORE running `commit_batch_tx` so we can verify
                // full atomic rollback on `Reprepare | Conflict | Gap | Err`!
                let backup_streams = next.streams.clone();
                let backup_intents = next.intents.clone();
                let backup_retired = next.retired.clone();
                let backup_next_rid = next.next_rid;
                let backup_oracle = next.oracle_log.clone();
                let backup_ever = next.ever_created;

                // Step 1 (`ingest.rs:725-766`): check VerifiedSealedOverlap BEFORE mutating intents!
                let mut reprepare_from_seal = false;
                for v in &iw.verified_overlaps {
                    let st = &next.streams[usize::from(v.sid)];
                    if st.deleted {
                        continue;
                    }
                    if !st.exists || st.sealed_len != v.sealed_len {
                        reprepare_from_seal = true;
                        break;
                    }
                    let cur_objs: Vec<u8> = st.segments.iter().map(|seg| seg.pjl_obj).collect();
                    if cur_objs != v.seg_pjl_objs {
                        reprepare_from_seal = true;
                        break;
                    }
                }
                if !reprepare_from_seal {
                    for e in &iw.entries {
                        let st = &next.streams[usize::from(e.sid)];
                        if st.deleted || e.lines.is_empty() || !st.exists {
                            continue;
                        }
                        if e.offset < st.sealed_len {
                            let covered = iw
                                .verified_overlaps
                                .iter()
                                .any(|v| v.sid == e.sid && v.sealed_len == st.sealed_len);
                            if !covered {
                                reprepare_from_seal = true;
                                break;
                            }
                        }
                    }
                }
                if reprepare_from_seal {
                    next.saw_concurrent_seal_reprepare = true;
                    if next.streams != backup_streams
                        || next.intents != backup_intents
                        || next.retired != backup_retired
                    {
                        next.saw_partial_batch_commit = true;
                    }
                    return Some(next);
                }

                // Step 2 (`ingest.rs:769`): atomically verify & consume unexpired `object_intents`.
                if !Self::consume_unexpired_intents(&mut next.intents, &iw.intent_keys, do_now) {
                    if next.streams != backup_streams
                        || next.intents != backup_intents
                        || next.retired != backup_retired
                    {
                        next.saw_partial_batch_commit = true;
                    }
                    return Some(next);
                }

                // Step 3 (`ingest.rs:778-1085`): process all streams in order; roll back entire
                // transaction on `Conflict | Gap | Err`!
                let mut retired_unused: Vec<u8> = Vec::new();
                enum TxOutcome {
                    Committed,
                    Conflict,
                    Gap,
                    Err,
                }
                let mut outcome = TxOutcome::Committed;
                for e in &iw.entries {
                    let si = usize::from(e.sid);
                    if next.streams[si].deleted {
                        if let Some(oid) = e.staged_obj {
                            retired_unused.push(oid);
                        }
                        continue;
                    }
                    if e.inject_commit_err {
                        outcome = TxOutcome::Err;
                        break;
                    }
                    if !next.streams[si].exists {
                        if e.offset > 0 {
                            outcome = TxOutcome::Gap;
                            break;
                        }
                        next.streams[si].exists = true;
                        next.ever_created[si] = true;
                    }
                    let cur_len = next.streams[si].length;
                    if e.offset > cur_len {
                        outcome = TxOutcome::Gap;
                        break;
                    }
                    let Ok(new_start_idx) =
                        Self::verify_tail_overlap(&next.streams[si], &next.objects, e)
                    else {
                        outcome = TxOutcome::Conflict;
                        break;
                    };
                    let new_lines = &e.lines[new_start_idx..];
                    if !new_lines.is_empty() {
                        let end_off = e.offset + e.lines.len() as u8;
                        let chunk_seq = next.streams[si].next_chunk_seq;
                        next.streams[si].next_chunk_seq += 1;
                        let (inline_lines, staged_obj, is_large_inline) = match e.mode {
                            TailStorageMode::InlineOnly => (Some(new_lines.to_vec()), None, false),
                            TailStorageMode::LargeInlineGt512k => {
                                (Some(new_lines.to_vec()), None, true)
                            }
                            TailStorageMode::StagedObject => (None, e.staged_obj, false),
                        };
                        next.streams[si].tail_chunks.push(TailChunkMeta {
                            chunk_seq,
                            start: cur_len,
                            end: end_off,
                            inline_lines,
                            staged_obj,
                            is_large_inline,
                        });
                        next.streams[si].length = end_off;
                        next.oracle_log[si].extend_from_slice(new_lines);
                    } else if let Some(oid) = e.staged_obj {
                        retired_unused.push(oid);
                    }
                }

                match outcome {
                    TxOutcome::Committed => {
                        for oid in retired_unused {
                            let rid = next.next_rid;
                            next.next_rid += 1;
                            next.retired.push(StorageRetiredRow {
                                rid,
                                target: StorageRetireTarget::Obj(oid),
                                delete_after: do_now + STORAGE_GRACE_TICKS,
                            });
                        }
                        if iw.entries.len() >= 2 {
                            next.saw_multistream_committed = true;
                        }
                        if !iw.verified_overlaps.is_empty() {
                            next.saw_verified_sealed_overlap = true;
                        }
                    }
                    TxOutcome::Conflict | TxOutcome::Gap | TxOutcome::Err => {
                        // Full `meta.tx` rollback (matching `commit_batch_tx` fix!).
                        next.streams = backup_streams.clone();
                        next.intents = backup_intents.clone();
                        next.retired = backup_retired.clone();
                        next.next_rid = backup_next_rid;
                        next.oracle_log = backup_oracle;
                        next.ever_created = backup_ever;
                        if next.streams != backup_streams
                            || next.intents != backup_intents
                            || next.retired != backup_retired
                        {
                            next.saw_partial_batch_commit = true;
                        }
                        match outcome {
                            TxOutcome::Conflict if iw.entries.len() >= 2 => {
                                next.saw_multistream_rollback_conflict = true;
                            }
                            TxOutcome::Gap if iw.entries.len() >= 2 => {
                                next.saw_multistream_rollback_gap = true;
                            }
                            TxOutcome::Err if iw.entries.len() >= 2 => {
                                next.saw_multistream_rollback_err = true;
                            }
                            _ => {}
                        }
                    }
                }
            }
            StorageAction::SealStart(w) => {
                let wi = usize::from(w);
                if next.seal_workers[wi].is_some() {
                    return None;
                }
                let st = &next.streams[0];
                if !st.exists || st.deleted || st.tail_chunks.is_empty() {
                    return None;
                }
                let expected_sealed_len = st.sealed_len;
                let max_chunk_seq = st.tail_chunks.last()?.chunk_seq;
                let mut assembled = Vec::new();
                let mut retired_staged = Vec::new();
                for tc in &st.tail_chunks {
                    if let Some(inline) = &tc.inline_lines {
                        assembled.extend_from_slice(inline);
                    } else if let Some(stg) = tc.staged_obj {
                        retired_staged.push(stg);
                        let Some(StoredObj::Pjl { start, lines, .. }) = next.objects.get(&stg)
                        else {
                            // `seal.rs:757`: missing staged chunk -> `RetryConcurrent`.
                            next.saw_seal_retry_concurrent = true;
                            return Some(next);
                        };
                        let lo = usize::from(tc.start - *start);
                        let hi = usize::from(tc.end - *start);
                        assembled.extend_from_slice(&lines[lo..hi]);
                    }
                }
                let w_now = self.skews.worker_now(w, next.now_tick);
                let pjl_obj = next.next_obj_id;
                next.next_obj_id += 1;
                let pdx_obj = next.next_obj_id;
                next.next_obj_id += 1;
                let exp = w_now + STORAGE_INTENT_TTL;
                next.intents.insert(pjl_obj, exp);
                next.intents.insert(pdx_obj, exp);
                next.seals_started += 1;
                next.seal_workers[wi] = Some(SealWorker {
                    sid: 0,
                    expected_sealed_len,
                    max_chunk_seq,
                    lines: assembled,
                    retired_staged,
                    pjl_obj,
                    pdx_obj,
                    uploaded: false,
                });
            }
            StorageAction::SealUploadOk(w) => {
                let wi = usize::from(w);
                let sw = next.seal_workers[wi].as_mut()?;
                if sw.uploaded {
                    return None;
                }
                let sid = sw.sid;
                let start = sw.expected_sealed_len;
                let lines = sw.lines.clone();
                let pjl_obj = sw.pjl_obj;
                let pdx_obj = sw.pdx_obj;
                sw.uploaded = true;
                Self::record_put_arrival(&mut next, pjl_obj, StoredObj::Pjl { sid, start, lines });
                Self::record_put_arrival(&mut next, pdx_obj, StoredObj::Pdx { sid });
            }
            StorageAction::SealFailOrCrash(w) => {
                let wi = usize::from(w);
                let _sw = next.seal_workers[wi].take()?;
                next.fault_budget -= 1;
            }
            StorageAction::SealCommit(w) => {
                let wi = usize::from(w);
                let sw = next.seal_workers[wi].take()?;
                if !sw.uploaded {
                    return None;
                }
                let w_now = self.skews.worker_now(w, next.now_tick);
                let si = usize::from(sw.sid);
                let st = &next.streams[si];
                let cur_max_seq = st.tail_chunks.last().map(|tc| tc.chunk_seq);
                if !st.exists
                    || st.deleted
                    || st.sealed_len != sw.expected_sealed_len
                    || cur_max_seq != Some(sw.max_chunk_seq)
                {
                    next.saw_seal_retry_concurrent = true;
                    return Some(next);
                }
                if !Self::consume_unexpired_intents(
                    &mut next.intents,
                    &[sw.pjl_obj, sw.pdx_obj],
                    w_now,
                ) {
                    next.saw_seal_retry_concurrent = true;
                    return Some(next);
                }
                let end_off = sw.expected_sealed_len + sw.lines.len() as u8;
                next.streams[si].segments.push(SegMeta {
                    start: sw.expected_sealed_len,
                    end: end_off,
                    pjl_obj: sw.pjl_obj,
                    pdx_obj: sw.pdx_obj,
                });
                next.streams[si]
                    .tail_chunks
                    .retain(|tc| tc.chunk_seq > sw.max_chunk_seq);
                next.streams[si].sealed_len = end_off;
                for stg in sw.retired_staged {
                    let rid = next.next_rid;
                    next.next_rid += 1;
                    next.retired.push(StorageRetiredRow {
                        rid,
                        target: StorageRetireTarget::Obj(stg),
                        delete_after: w_now + STORAGE_GRACE_TICKS,
                    });
                }
            }
            StorageAction::AcquirePin => {
                // `read_pin.rs:61-168`: Pass 1 snapshot on DO clock (`do_now`).
                let st = &next.streams[0];
                if st.deleted || !st.exists {
                    next.read_outcome = Some(ReadOutcome::Err404Deleted);
                    next.read_resolved_within_deadline = Some(true);
                } else {
                    let all_small_inline = st
                        .tail_chunks
                        .iter()
                        .all(|tc| tc.staged_obj.is_none() && !tc.is_large_inline);
                    let inline_tail = if all_small_inline {
                        let mut buf = Vec::new();
                        for tc in &st.tail_chunks {
                            if let Some(lines) = &tc.inline_lines {
                                buf.extend_from_slice(lines);
                            }
                        }
                        Some(buf)
                    } else {
                        None
                    };
                    let tail_chunks = st
                        .tail_chunks
                        .iter()
                        .map(|tc| PinnedTailRef {
                            start: tc.start,
                            end: tc.end,
                            staged_obj: tc.staged_obj,
                        })
                        .collect();
                    next.read_pin = Some(ActiveReadPin {
                        sid: 0,
                        deadline: do_now + STORAGE_PIN_TTL,
                        sealed_len: st.sealed_len,
                        snapshot_end: st.length,
                        pinned_segments: st.segments.clone(),
                        inline_tail,
                        tail_chunks,
                        expected_lines: next.oracle_log[0].clone(),
                    });
                }
            }
            StorageAction::EvictRetiredStagedForFallback => {
                // Simulates an already-retired (post-seal) staged object becoming unreadable
                // while a `ReadPin` holds a reference, exercising `read_pin.rs:383-405` fallback.
                let pin = next.read_pin.as_ref()?;
                let live_refs = Self::live_referenced_objects(&next);
                let target_stg = pin
                    .tail_chunks
                    .iter()
                    .filter_map(|tc| tc.staged_obj)
                    .find(|k| !live_refs.contains(k) && next.objects.contains_key(k))?;
                next.staged_evict_used = true;
                next.objects.remove(&target_stg);
            }
            StorageAction::ResolvePin => {
                // `read_pin.rs:290-507`: Pass 2 on Reader clock (`reader_now`).
                let pin = next.read_pin.clone()?;
                let reader_now = self.skews.reader_now(next.now_tick);
                let within_deadline = reader_now <= pin.deadline;
                next.read_resolved_within_deadline = Some(within_deadline);
                if !within_deadline {
                    next.read_outcome = Some(ReadOutcome::Err503Unavailable);
                    return Some(next);
                }

                let mut result_lines = Vec::new();
                // 1. Sealed prefix `[0, pin.sealed_len)`.
                if pin.sealed_len > 0 {
                    match Self::read_segments_range(
                        &next,
                        pin.sid,
                        &pin.pinned_segments,
                        0,
                        pin.sealed_len,
                    ) {
                        Ok(lines) => result_lines.extend(lines),
                        Err(err_outcome) => {
                            next.read_outcome = Some(err_outcome);
                            return Some(next);
                        }
                    }
                }
                // 2. Tail `[pin.sealed_len, pin.snapshot_end)`.
                if pin.snapshot_end > pin.sealed_len {
                    if let Some(buf) = &pin.inline_tail {
                        result_lines.extend_from_slice(buf);
                    } else {
                        for chunk in &pin.tail_chunks {
                            if let Some(stg_id) = chunk.staged_obj {
                                if let Some(StoredObj::Pjl { start, lines, .. }) =
                                    next.objects.get(&stg_id)
                                {
                                    let lo = usize::from(chunk.start - *start);
                                    let hi = usize::from(chunk.end - *start);
                                    result_lines.extend_from_slice(&lines[lo..hi]);
                                } else {
                                    // `read_pin.rs:383-405`: fallback to newly sealed `.pjl`!
                                    if next.streams[usize::from(pin.sid)].deleted {
                                        next.read_outcome = Some(ReadOutcome::Err404Deleted);
                                        return Some(next);
                                    }
                                    match Self::read_segments_range(
                                        &next,
                                        pin.sid,
                                        &next.streams[usize::from(pin.sid)].segments,
                                        chunk.start,
                                        chunk.end,
                                    ) {
                                        Ok(lines) => {
                                            next.saw_read_pin_sealed_fallback = true;
                                            result_lines.extend(lines);
                                        }
                                        Err(err_outcome) => {
                                            next.read_outcome = Some(err_outcome);
                                            return Some(next);
                                        }
                                    }
                                }
                            } else {
                                // `LargeInlineGt512k` (`read_pin.rs:421-502`): single MetaRead for
                                // `tail_chunks` OR sealed fallback!
                                let st = &next.streams[usize::from(pin.sid)];
                                if st.deleted {
                                    next.read_outcome = Some(ReadOutcome::Err404Deleted);
                                    return Some(next);
                                }
                                if let Some(tc) = st
                                    .tail_chunks
                                    .iter()
                                    .find(|tc| tc.start == chunk.start && tc.inline_lines.is_some())
                                {
                                    result_lines
                                        .extend_from_slice(tc.inline_lines.as_ref().unwrap());
                                } else {
                                    match Self::read_segments_range(
                                        &next,
                                        pin.sid,
                                        &st.segments,
                                        chunk.start,
                                        chunk.end,
                                    ) {
                                        Ok(lines) => {
                                            next.saw_read_pin_sealed_fallback = true;
                                            result_lines.extend(lines);
                                        }
                                        Err(err_outcome) => {
                                            next.read_outcome = Some(err_outcome);
                                            return Some(next);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if result_lines != pin.expected_lines {
                    next.read_pin_data_corrupted = true;
                }
                next.read_outcome = Some(ReadOutcome::OkExact);
            }
            StorageAction::DeleteStream0 => {
                // `gc.rs:381-411`: retire staged tail objects + stream prefix at `+grace_delete_ms`,
                // mark `deleted_streams`, remove stream catalog rows.
                let st = &mut next.streams[0];
                if !st.exists || st.deleted {
                    return None;
                }
                let staged: Vec<u8> = st
                    .tail_chunks
                    .iter()
                    .filter_map(|tc| tc.staged_obj)
                    .collect();
                st.deleted = true;
                st.segments.clear();
                st.tail_chunks.clear();
                let delete_after = do_now + STORAGE_GRACE_TICKS;
                for oid in staged {
                    let rid = next.next_rid;
                    next.next_rid += 1;
                    next.retired.push(StorageRetiredRow {
                        rid,
                        target: StorageRetireTarget::Obj(oid),
                        delete_after,
                    });
                }
                let rid = next.next_rid;
                next.next_rid += 1;
                next.retired.push(StorageRetiredRow {
                    rid,
                    target: StorageRetireTarget::StreamPrefix(0),
                    delete_after,
                });
            }
            StorageAction::SweepTx1 => {
                let expired: Vec<u8> = next
                    .intents
                    .iter()
                    .filter(|&(_, &exp)| exp <= gc_now)
                    .map(|(&k, _)| k)
                    .collect();
                for oid in expired {
                    next.intents.remove(&oid);
                    let rid = next.next_rid;
                    next.next_rid += 1;
                    next.retired.push(StorageRetiredRow {
                        rid,
                        target: StorageRetireTarget::Obj(oid),
                        delete_after: gc_now,
                    });
                }
                let due_rows: Vec<StorageRetiredRow> = next
                    .retired
                    .iter()
                    .copied()
                    .filter(|r| r.delete_after <= gc_now)
                    .collect();
                if !due_rows.is_empty() {
                    next.gc_flight = Some(StorageGcInFlight {
                        due_rows,
                        succeeded_rids: Vec::new(),
                        pre_existing_objs: BTreeSet::new(),
                        objects_step_done: false,
                    });
                }
            }
            StorageAction::SweepObjsAllOk => {
                let pre_existing: BTreeSet<u8> = next.objects.keys().copied().collect();
                let due = next.gc_flight.as_ref()?.due_rows.clone();
                let mut ok_rids = Vec::with_capacity(due.len());
                for row in due {
                    Self::apply_gc_row(&mut next, row);
                    ok_rids.push(row.rid);
                }
                let flight = next.gc_flight.as_mut()?;
                flight.succeeded_rids = ok_rids;
                flight.pre_existing_objs = pre_existing;
                flight.objects_step_done = true;
            }
            StorageAction::SweepObjsPartial => {
                let pre_existing: BTreeSet<u8> = next.objects.keys().copied().collect();
                let due = next.gc_flight.as_ref()?.due_rows.clone();
                if due.len() < 2 {
                    return None;
                }
                next.fault_budget -= 1;
                Self::apply_gc_row(&mut next, due[0]);
                next.saw_partial_delete = true;
                let flight = next.gc_flight.as_mut()?;
                flight.succeeded_rids = vec![due[0].rid];
                flight.pre_existing_objs = pre_existing;
                flight.objects_step_done = true;
            }
            StorageAction::SweepObjsFailOrCrash => {
                next.fault_budget -= 1;
                next.gc_flight = None;
            }
            StorageAction::SweepTx2 => {
                let flight = next.gc_flight.take()?;
                if !flight.objects_step_done {
                    return None;
                }
                for rid in &flight.succeeded_rids {
                    if let Some(row) = next.retired.iter().find(|r| r.rid == *rid).copied() {
                        match row.target {
                            StorageRetireTarget::Obj(oid) => {
                                if flight.pre_existing_objs.contains(&oid)
                                    && next.objects.contains_key(&oid)
                                {
                                    next.retired_removed_prematurely = true;
                                }
                            }
                            StorageRetireTarget::StreamPrefix(sid) => {
                                let still_present = next.objects.iter().any(|(id, obj)| {
                                    flight.pre_existing_objs.contains(id)
                                        && matches!(
                                            obj,
                                            StoredObj::Pjl { sid: o, .. } | StoredObj::Pdx { sid: o }
                                                if *o == sid
                                        )
                                });
                                if still_present {
                                    next.retired_removed_prematurely = true;
                                }
                            }
                        }
                    }
                }
                next.retired
                    .retain(|r| !flight.succeeded_rids.contains(&r.rid));
            }
            StorageAction::Tick => {
                next.now_tick += 1;
            }
        }
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        let mut props = vec![
            Property::always(
                "live_stream_data_intact_and_matches_committed_log",
                |_, s: &Self::State| {
                    (0..2).all(|sid| {
                        if !s.streams[sid].exists || s.streams[sid].deleted {
                            true
                        } else {
                            Self::reconstruct_stream(s, sid)
                                .is_ok_and(|lines| lines == s.oracle_log[sid])
                        }
                    })
                },
            ),
            Property::always(
                "every_catalog_referenced_live_object_exists",
                |_, s: &Self::State| {
                    Self::live_referenced_objects(s)
                        .iter()
                        .all(|oid| s.objects.contains_key(oid))
                },
            ),
            Property::always("zero_partial_batch_commits", |_, s: &Self::State| {
                !s.saw_partial_batch_commit
            }),
            Property::always(
                "read_pin_within_deadline_non_deleted_never_503",
                |_, s: &Self::State| {
                    !(s.read_outcome == Some(ReadOutcome::Err503Unavailable)
                        && !s.streams[0].deleted
                        && s.read_resolved_within_deadline == Some(true))
                },
            ),
            Property::always("read_pin_404_only_when_deleted", |_, s: &Self::State| {
                !(s.read_outcome == Some(ReadOutcome::Err404Deleted) && !s.streams[0].deleted)
            }),
            Property::always(
                "read_pin_never_returns_corrupted_or_truncated_data",
                |_, s: &Self::State| !s.read_pin_data_corrupted,
            ),
            Property::always(
                "retired_never_removed_before_object_delete",
                |_, s: &Self::State| !s.retired_removed_prematurely,
            ),
            Property::always(
                "late_put_orphans_never_referenced_by_catalog",
                |_, s: &Self::State| {
                    let live = Self::live_referenced_objects(s);
                    s.late_put_orphans.is_disjoint(&live)
                },
            ),
            Property::sometimes(
                "concurrent_seal_during_prepare_to_commit_triggers_reprepare",
                |_, s: &Self::State| s.saw_concurrent_seal_reprepare,
            ),
            Property::sometimes("verified_sealed_overlap_committed", |_, s: &Self::State| {
                s.saw_verified_sealed_overlap
            }),
            Property::eventually(
                "converges_and_reclaims_due_garbage",
                |m: &Self, s: &Self::State| {
                    let pin_done =
                        !m.enable_read_pin || s.read_pin.is_none() || s.read_outcome.is_some();
                    let gc_now = m.skews.gc_now(s.now_tick);
                    let live = Self::live_referenced_objects(s);
                    let unexpired_retired_objs: BTreeSet<u8> = s
                        .retired
                        .iter()
                        .filter(|r| r.delete_after > gc_now)
                        .filter_map(|r| match r.target {
                            StorageRetireTarget::Obj(oid) => Some(oid),
                            StorageRetireTarget::StreamPrefix(_) => None,
                        })
                        .collect();
                    let accounted: BTreeSet<u8> = live
                        .union(&s.late_put_orphans)
                        .copied()
                        .chain(unexpired_retired_objs)
                        .collect();
                    let present: BTreeSet<u8> = s.objects.keys().copied().collect();
                    s.now_tick == m.max_tick
                        && s.ingest_workers[0].is_none()
                        && s.ingest_workers[1].is_none()
                        && s.seal_workers[0].is_none()
                        && s.seal_workers[1].is_none()
                        && s.gc_flight.is_none()
                        && !m.has_pending_gc_work(s)
                        && s.intents.is_empty()
                        && s.retired.iter().all(|r| r.delete_after > gc_now)
                        && pin_done
                        && present.is_subset(&accounted)
                },
            ),
        ];

        if self.enable_read_pin && self.tail_mode != TailStorageMode::InlineOnly {
            props.push(Property::sometimes(
                "read_pin_sealed_fallback_within_deadline",
                |_, s: &Self::State| {
                    s.saw_read_pin_sealed_fallback && s.read_resolved_within_deadline == Some(true)
                },
            ));
        }
        if self.enable_racing_seal {
            props.push(Property::sometimes(
                "racing_seal_retry_concurrent",
                |_, s: &Self::State| s.saw_seal_retry_concurrent,
            ));
        }
        if self.enable_partial_gc {
            props.push(Property::sometimes(
                "partial_delete_batch_retried_and_reclaimed",
                |_, s: &Self::State| s.saw_partial_delete && s.retired.is_empty(),
            ));
        }
        if self.enable_late_put {
            props.push(Property::sometimes(
                "late_put_after_intent_expiry_isolated_as_orphan",
                |_, s: &Self::State| s.saw_late_put_after_gc,
            ));
        }
        if self.enable_multistream_failures {
            props.push(Property::sometimes(
                "multistream_atomic_commit",
                |_, s: &Self::State| s.saw_multistream_committed,
            ));
            props.push(Property::sometimes(
                "multistream_rollback_on_conflict",
                |_, s: &Self::State| s.saw_multistream_rollback_conflict,
            ));
            props.push(Property::sometimes(
                "multistream_rollback_on_gap",
                |_, s: &Self::State| s.saw_multistream_rollback_gap,
            ));
            props.push(Property::sometimes(
                "multistream_rollback_on_core_err",
                |_, s: &Self::State| s.saw_multistream_rollback_err,
            ));
        }

        props
    }
}

// ============================================================================
// Model 3: Multi-Segment Search Index Safety Model
//   Aligned 1:1 with `crates/pika-core/src/search_index/ops.rs`, `pipeline.rs`,
//   `search_seam.rs`, `fold.rs`, and `catalog.rs`
// ============================================================================

const SEARCH_PIN_TTL: u8 = 1;
const SEARCH_LEASE_TTL: u8 = 2;
const SEARCH_INTENT_TTL: u8 = 2;
const SEARCH_GRACE_TICKS: u8 = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
struct SearchDocKey {
    sid: u8,
    seq: u8,
    part: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct DeadUptoEntry {
    /// Inclusive (`doc.seq <= upto_seq`). `u8::MAX` is reserved EXCLUSIVELY for `DELETE`
    /// (mirrors `u32::MAX` in `search_seam.rs:110, 204`).
    upto_seq: u8,
    dead_gen: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct IndexSegMeta {
    seg_id: u8,
    built_gen: u8,
    sid_bitmap: u8,
    docs: Vec<SearchDocKey>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum LeaseKind {
    Flush { start_hot_seq: u8, max_hot_seq: u8 },
    Merge { input_ids: Vec<u8> },
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct FlushLeaseEntry {
    lease_id: u8,
    kind: LeaseKind,
    lease_gen: u8,
    expires_at: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct FlushJob {
    lease_id: u8,
    start_hot_seq: u8,
    max_hot_seq: u8,
    lease_gen: u8,
    seg_id: u8,
    docs: Vec<SearchDocKey>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct MergeJob {
    lease_id: u8,
    input_ids: Vec<u8>,
    lease_gen: u8,
    /// `None` when 100% of input docs were dead (`ops.rs:889-915`: 0 replacement splits!).
    out_seg_id: Option<u8>,
    new_docs: Vec<SearchDocKey>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct PinnedSearchReader {
    deadline: u8,
    pinned_seg_ids: Vec<u8>,
    hot_docs: Vec<SearchDocKey>,
    dead_upto: [Option<u8>; 2],
    dead_docs_mask: u32,
    allowed_sids: u8,
    expected_snapshot_visible: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct SearchIndexState {
    now_tick: u8,
    next_hot_seq: u8,
    flushed_hot_seq: u8,
    tombstone_gen: u8,
    next_seg_id: u8,
    next_lease_id: u8,
    fault_budget: u8,
    /// Per-stream emit progress, dream phase (`0=normal, 1=dream, 2=unlinked`), delete state.
    next_seq: [u8; 2],
    dream_phase: [u8; 2],
    deleted: [bool; 2],
    nested_mem_retracted: bool,
    /// Real catalog tables: `search_hot`, `index_segments`, `index_dead_upto`, `index_dead_doc`,
    /// `flush_leases`, `object_intents`, `retired_objects` (for split triplets).
    search_hot: Vec<(u8 /* hot_seq */, SearchDocKey)>,
    index_segments: Vec<IndexSegMeta>,
    index_dead_upto: [Option<DeadUptoEntry>; 2],
    index_dead_doc: BTreeMap<SearchDocKey, u8 /* gen */>,
    flush_leases: Vec<FlushLeaseEntry>,
    object_intents: BTreeMap<u8 /* seg_id */, u8 /* expires_at */>,
    retired_splits: BTreeMap<u8 /* seg_id */, u8 /* delete_after */>,
    /// Physical split triplet store (`Objects`): `seg_id -> docs`.
    split_objects: BTreeMap<u8, Vec<SearchDocKey>>,
    /// Concurrent flush workers (2) and merge workers (2).
    flush_workers: [Option<FlushJob>; 2],
    merge_workers: [Option<MergeJob>; 2],
    /// Optional pinned search reader relying on `grace_delete_ms`.
    reader_phase: u8, // 0 = not started, 1 = active, 2 = finished
    reader: Option<PinnedSearchReader>,
    /// Ground-truth oracle (NEVER cleared, so any dead-doc resurrection is caught immediately!).
    ever_retracted_upto: [Option<u8>; 2],
    ever_retracted_docs: u32,
    expected_visible: u32,
    /// Safety violation flags.
    premature_tombstone_purge: bool,
    reader_missing_split_within_grace: bool,
    reader_leaked_or_corrupt: bool,
    /// Non-vacuity witnesses.
    saw_stale_flush_reject: bool,
    saw_stale_merge_reject: bool,
    saw_empty_dead_merge: bool,
    saw_nested_memory_merge_cleanup: bool,
    saw_tombstone_purged: bool,
    saw_tombstone_held_by_open_lease: bool,
    saw_reader_survived_merge: bool,
    saw_multi_segment_merge: bool,
    saw_retired_split_reclaimed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum SearchIndexAction {
    EmitDoc(u8),
    RetractNestedMemoryDoc,
    EnterDream(u8),
    UnlinkDream(u8),
    DeleteStream(u8),
    StartFlush(u8),
    FlushFailOrCrash { w: u8, clean_lease: bool },
    FlushCommit(u8),
    StartMerge { w: u8, input_ids: Vec<u8> },
    MergeFailOrCrash { w: u8, clean_lease: bool },
    MergeCommit(u8),
    StartSearchReader,
    FinishSearchReader,
    PurgeTombstones,
    SweepGcSplits,
    Tick,
}

struct SearchIndexModel {
    max_seq_s0: u8,
    max_seq_s1: u8,
    max_faults: u8,
    max_tick: u8,
    mutation_cutoff_tick: u8,
    enable_dream: bool,
    enable_nested_mem: bool,
    enable_reader: bool,
    allow_clean_lease_crash: bool,
    skews: ClockSkews,
}

impl SearchIndexModel {
    #[inline]
    fn sid_bit(sid: u8) -> u8 {
        1u8 << sid
    }

    #[inline]
    fn doc_bit(k: SearchDocKey) -> u32 {
        debug_assert!(k.sid < 2 && k.seq < 8 && k.part < 2);
        1u32 << ((u32::from(k.sid) << 4) | (u32::from(k.seq) << 1) | u32::from(k.part))
    }

    #[inline]
    fn is_doc_dead_in_catalog(
        k: SearchDocKey,
        dead_upto: &[Option<DeadUptoEntry>; 2],
        dead_doc: &BTreeMap<SearchDocKey, u8>,
    ) -> bool {
        if dead_upto[usize::from(k.sid)].is_some_and(|e| k.seq <= e.upto_seq) {
            return true;
        }
        dead_doc.contains_key(&k)
    }

    #[inline]
    fn is_doc_ever_retracted(s: &SearchIndexState, k: SearchDocKey) -> bool {
        let si = usize::from(k.sid);
        s.deleted[si]
            || s.dream_phase[si] == 1
            || s.ever_retracted_upto[si].is_some_and(|u| k.seq <= u)
            || (s.ever_retracted_docs & Self::doc_bit(k)) != 0
    }

    /// Evaluates a live query strictly from SQLite tables (`sessions`, `search_hot`,
    /// `index_segments`, `index_dead_upto`, `index_dead_doc`) into a zero-alloc bitmask — NEVER
    /// peeking at the oracle! Returns `None` if a duplicate visible `SearchDocKey` is observed.
    fn live_query_mask(s: &SearchIndexState) -> Option<u32> {
        let mut mask: u32 = 0;
        for &(_, k) in &s.search_hot {
            if s.deleted[usize::from(k.sid)]
                || Self::is_doc_dead_in_catalog(k, &s.index_dead_upto, &s.index_dead_doc)
            {
                continue;
            }
            let bit = Self::doc_bit(k);
            if (mask & bit) != 0 {
                return None;
            }
            mask |= bit;
        }
        for seg in &s.index_segments {
            for &k in &seg.docs {
                if s.deleted[usize::from(k.sid)]
                    || Self::is_doc_dead_in_catalog(k, &s.index_dead_upto, &s.index_dead_doc)
                {
                    continue;
                }
                let bit = Self::doc_bit(k);
                if (mask & bit) != 0 {
                    return None;
                }
                mask |= bit;
            }
        }
        Some(mask)
    }

    /// Mirrors `ops.rs:73-108` (`purge_eligible_tombstones`) 1:1.
    fn run_purge_eligible_tombstones(s: &mut SearchIndexState, now: u8) -> usize {
        s.flush_leases.retain(|l| l.expires_at > now);
        let min_open_lease_gen = s.flush_leases.iter().map(|l| l.lease_gen).min();

        let is_eligible = |sid: u8, dead_gen: u8, segs: &[IndexSegMeta]| -> (bool, bool) {
            if min_open_lease_gen.is_some_and(|lg| lg < dead_gen) {
                let no_seg_blocks = !segs.iter().any(|seg| {
                    seg.built_gen < dead_gen && (seg.sid_bitmap & Self::sid_bit(sid)) != 0
                });
                return (false, no_seg_blocks);
            }
            let blocked_by_seg = segs
                .iter()
                .any(|seg| seg.built_gen < dead_gen && (seg.sid_bitmap & Self::sid_bit(sid)) != 0);
            (!blocked_by_seg, false)
        };

        let mut purged = 0usize;
        for sid in 0..2u8 {
            let si = usize::from(sid);
            let Some(entry) = s.index_dead_upto[si] else {
                continue;
            };
            let (elig, held_only_by_lease) = is_eligible(sid, entry.dead_gen, &s.index_segments);
            if held_only_by_lease {
                s.saw_tombstone_held_by_open_lease = true;
            }
            if elig {
                // Verify NO doc covered by this tombstone still exists in `search_hot` or any
                // live `index_segments` or any worker holding an active lease!
                let still_in_hot = s
                    .search_hot
                    .iter()
                    .any(|&(_, k)| k.sid == sid && k.seq <= entry.upto_seq);
                let still_in_segs = s.index_segments.iter().any(|seg| {
                    seg.docs
                        .iter()
                        .any(|&k| k.sid == sid && k.seq <= entry.upto_seq)
                });
                let still_in_open_flush = s.flush_workers.iter().flatten().any(|fj| {
                    s.flush_leases.iter().any(|l| l.lease_id == fj.lease_id)
                        && fj
                            .docs
                            .iter()
                            .any(|&k| k.sid == sid && k.seq <= entry.upto_seq)
                });
                let still_in_open_merge = s.merge_workers.iter().flatten().any(|mj| {
                    s.flush_leases.iter().any(|l| l.lease_id == mj.lease_id)
                        && mj
                            .new_docs
                            .iter()
                            .any(|&k| k.sid == sid && k.seq <= entry.upto_seq)
                });
                if still_in_hot || still_in_segs || still_in_open_flush || still_in_open_merge {
                    s.premature_tombstone_purge = true;
                }
                s.index_dead_upto[si] = None;
                purged += 1;
            }
        }
        let mut purge_doc = Vec::new();
        for (&k, &dead_gen) in &s.index_dead_doc {
            let (elig, held_only_by_lease) = is_eligible(k.sid, dead_gen, &s.index_segments);
            if held_only_by_lease {
                s.saw_tombstone_held_by_open_lease = true;
            }
            if elig {
                let still_in_hot = s.search_hot.iter().any(|&(_, hk)| hk == k);
                let still_in_segs = s.index_segments.iter().any(|seg| seg.docs.contains(&k));
                let still_in_open_flush = s.flush_workers.iter().flatten().any(|fj| {
                    s.flush_leases.iter().any(|l| l.lease_id == fj.lease_id) && fj.docs.contains(&k)
                });
                let still_in_open_merge = s.merge_workers.iter().flatten().any(|mj| {
                    s.flush_leases.iter().any(|l| l.lease_id == mj.lease_id)
                        && mj.new_docs.contains(&k)
                });
                if still_in_hot || still_in_segs || still_in_open_flush || still_in_open_merge {
                    s.premature_tombstone_purge = true;
                }
                purge_doc.push(k);
            }
        }
        purged += purge_doc.len();
        for k in purge_doc {
            s.index_dead_doc.remove(&k);
        }
        if purged > 0 {
            s.saw_tombstone_purged = true;
        }
        purged
    }

    fn seg_has_unapplied_tombstone(s: &SearchIndexState, seg: &IndexSegMeta) -> bool {
        let upto_hit = (0..2u8).any(|sid| {
            s.index_dead_upto[usize::from(sid)].is_some_and(|e| {
                seg.built_gen < e.dead_gen && (seg.sid_bitmap & Self::sid_bit(sid)) != 0
            })
        });
        let doc_hit = s
            .index_dead_doc
            .iter()
            .any(|(&k, &g)| seg.built_gen < g && (seg.sid_bitmap & Self::sid_bit(k.sid)) != 0);
        upto_hit || doc_hit
    }

    fn has_due_gc_splits(&self, s: &SearchIndexState) -> bool {
        let gc_now = self.skews.gc_now(s.now_tick);
        s.object_intents.values().any(|&exp| exp <= gc_now)
            || s.retired_splits.values().any(|&del_at| del_at <= gc_now)
    }

    fn can_purge_anything(&self, s: &SearchIndexState) -> bool {
        let gc_now = self.skews.gc_now(s.now_tick);
        if s.flush_leases.iter().any(|l| l.expires_at <= gc_now) {
            return true;
        }
        let min_open_lease_gen = s
            .flush_leases
            .iter()
            .filter(|l| l.expires_at > gc_now)
            .map(|l| l.lease_gen)
            .min();
        let elig = |sid: u8, dead_gen: u8| -> bool {
            !min_open_lease_gen.is_some_and(|lg| lg < dead_gen)
                && !s.index_segments.iter().any(|seg| {
                    seg.built_gen < dead_gen && (seg.sid_bitmap & Self::sid_bit(sid)) != 0
                })
        };
        (0..2u8)
            .any(|sid| s.index_dead_upto[usize::from(sid)].is_some_and(|e| elig(sid, e.dead_gen)))
            || s.index_dead_doc.iter().any(|(&k, &g)| elig(k.sid, g))
    }

    fn consume_intent(intents: &mut BTreeMap<u8, u8>, seg_id: u8, now: u8) -> bool {
        if intents.get(&seg_id).is_some_and(|&exp| exp > now) {
            intents.remove(&seg_id);
            true
        } else {
            false
        }
    }
}

impl Model for SearchIndexModel {
    type State = SearchIndexState;
    type Action = SearchIndexAction;

    fn init_states(&self) -> Vec<Self::State> {
        vec![SearchIndexState {
            now_tick: 0,
            next_hot_seq: 1,
            flushed_hot_seq: 0,
            tombstone_gen: 0,
            next_seg_id: 1,
            next_lease_id: 1,
            fault_budget: self.max_faults,
            next_seq: [0, 0],
            dream_phase: [0, 0],
            deleted: [false, false],
            nested_mem_retracted: false,
            search_hot: Vec::new(),
            index_segments: Vec::new(),
            index_dead_upto: [None, None],
            index_dead_doc: BTreeMap::new(),
            flush_leases: Vec::new(),
            object_intents: BTreeMap::new(),
            retired_splits: BTreeMap::new(),
            split_objects: BTreeMap::new(),
            flush_workers: [None, None],
            merge_workers: [None, None],
            reader_phase: 0,
            reader: None,
            ever_retracted_upto: [None, None],
            ever_retracted_docs: 0,
            expected_visible: 0,
            premature_tombstone_purge: false,
            reader_missing_split_within_grace: false,
            reader_leaked_or_corrupt: false,
            saw_stale_flush_reject: false,
            saw_stale_merge_reject: false,
            saw_empty_dead_merge: false,
            saw_nested_memory_merge_cleanup: false,
            saw_tombstone_purged: false,
            saw_tombstone_held_by_open_lease: false,
            saw_reader_survived_merge: false,
            saw_multi_segment_merge: false,
            saw_retired_split_reclaimed: false,
        }]
    }

    fn actions(&self, s: &Self::State, actions: &mut Vec<Self::Action>) {
        // 1. Ingest / Dream / Retract / Delete workload actions (bounded to `mutation_cutoff_tick`
        //    so concurrent flush/merge/retract/delete races happen freely while convergence finishes
        //    cleanly by `max_tick`).
        if s.now_tick <= self.mutation_cutoff_tick {
            // When testing dream enter/unlink, emit seq 0 pre-dream and seq >= 1 during/after dream
            // (exercises both dream suppression and post-unlink visibility without redundant
            // pre-dream multi-seq permutations; deep tier explores unconstrained).
            let allow_emit_s0 = !self.enable_dream
                || self.allow_clean_lease_crash
                || s.next_seq[0] == 0
                || s.dream_phase[0] >= 1;
            if !s.deleted[0] && s.next_seq[0] < self.max_seq_s0 && allow_emit_s0 {
                actions.push(SearchIndexAction::EmitDoc(0));
            }
            if self.enable_nested_mem
                && !s.deleted[0]
                && s.next_seq[0] >= 1
                && !s.nested_mem_retracted
                && s.dream_phase[0] == 0
            {
                actions.push(SearchIndexAction::RetractNestedMemoryDoc);
            }
            if self.enable_dream && !s.deleted[0] && s.dream_phase[0] == 0 && s.next_seq[0] >= 1 {
                actions.push(SearchIndexAction::EnterDream(0));
            }
            if self.enable_dream && !s.deleted[0] && s.dream_phase[0] == 1 {
                actions.push(SearchIndexAction::UnlinkDream(0));
            }
            if !s.deleted[0] && s.next_seq[0] >= 1 {
                actions.push(SearchIndexAction::DeleteStream(0));
            }

            let allow_emit_s1 =
                !self.enable_dream || self.allow_clean_lease_crash || s.next_seq[0] >= 1;
            if !s.deleted[1] && s.next_seq[1] < self.max_seq_s1 && allow_emit_s1 {
                actions.push(SearchIndexAction::EmitDoc(1));
            }
            if !s.deleted[1] && s.next_seq[1] >= 1 {
                actions.push(SearchIndexAction::DeleteStream(1));
            }
        }

        let gc_at_max = self.skews.gc_now(self.max_tick);

        // 2. Progress active flush workers.
        for w in 0..2u8 {
            let wi = usize::from(w);
            if let Some(fj) = &s.flush_workers[wi] {
                actions.push(SearchIndexAction::FlushCommit(w));
                if s.fault_budget > 0 {
                    if self.allow_clean_lease_crash {
                        actions.push(SearchIndexAction::FlushFailOrCrash {
                            w,
                            clean_lease: true,
                        });
                    }
                    let lease_expires_by_max = s
                        .flush_leases
                        .iter()
                        .find(|l| l.lease_id == fj.lease_id)
                        .is_some_and(|l| l.expires_at <= gc_at_max);
                    if lease_expires_by_max {
                        actions.push(SearchIndexAction::FlushFailOrCrash {
                            w,
                            clean_lease: false,
                        });
                    }
                }
            }
        }

        // Start a flush worker when unflushed `search_hot` rows exist and no unexpired `'flush'`
        // lease blocks that worker's clock (allows Worker 1 to steal expired lease from Worker 0!).
        let has_unflushed = s.search_hot.iter().any(|&(h, _)| h > s.flushed_hot_seq);
        let seg_cap_ok = s.index_segments.len() < 2
            || s.now_tick == self.max_tick
            || self.allow_clean_lease_crash;
        if has_unflushed && seg_cap_ok {
            for w in 0..2u8 {
                let wi = usize::from(w);
                if s.flush_workers[wi].is_some() {
                    continue;
                }
                let other_busy = s.flush_workers[1 - wi].is_some();
                if !other_busy && w == 1 {
                    continue;
                }
                let w_now = self.skews.worker_now(w, s.now_tick);
                let flush_lease_active = s
                    .flush_leases
                    .iter()
                    .any(|l| matches!(l.kind, LeaseKind::Flush { .. }) && l.expires_at > w_now);
                if !flush_lease_active {
                    actions.push(SearchIndexAction::StartFlush(w));
                }
            }
        }

        // 3. Progress active merge workers.
        for w in 0..2u8 {
            let wi = usize::from(w);
            if let Some(mj) = &s.merge_workers[wi] {
                actions.push(SearchIndexAction::MergeCommit(w));
                if s.fault_budget > 0 {
                    if self.allow_clean_lease_crash {
                        actions.push(SearchIndexAction::MergeFailOrCrash {
                            w,
                            clean_lease: true,
                        });
                    }
                    let lease_expires_by_max = s
                        .flush_leases
                        .iter()
                        .find(|l| l.lease_id == mj.lease_id)
                        .is_some_and(|l| l.expires_at <= gc_at_max);
                    if lease_expires_by_max {
                        actions.push(SearchIndexAction::MergeFailOrCrash {
                            w,
                            clean_lease: false,
                        });
                    }
                }
            }
        }

        // Start merge workers for:
        // (a) single-segment tombstone rewrites (`built_gen < dead_gen && sid_bitmap hit`), OR
        // (b) 2-segment merges (`index_segments.len() >= 2`, reducing segment count).
        // Partial-order reduction during pure post-mutation idle drain (`now_tick > mutation_cutoff`,
        // all workers idle, no active reader, no remaining faults): when 2 segments exist, merge
        // them together rather than branching across redundant single-segment drain orders.
        let pure_idle_drain = s.now_tick > self.mutation_cutoff_tick
            && s.flush_workers[0].is_none()
            && s.flush_workers[1].is_none()
            && s.merge_workers[0].is_none()
            && s.merge_workers[1].is_none()
            && s.reader_phase != 1
            && s.fault_budget == 0;
        if !s.index_segments.is_empty() {
            let mut candidate_sets: Vec<Vec<u8>> = Vec::new();
            if pure_idle_drain && s.index_segments.len() >= 2 {
                candidate_sets.push(vec![s.index_segments[0].seg_id, s.index_segments[1].seg_id]);
            } else {
                for seg in &s.index_segments {
                    if Self::seg_has_unapplied_tombstone(s, seg) {
                        candidate_sets.push(vec![seg.seg_id]);
                    }
                }
                if s.index_segments.len() >= 2 {
                    let pair = vec![s.index_segments[0].seg_id, s.index_segments[1].seg_id];
                    candidate_sets.push(pair);
                }
            }
            for w in 0..2u8 {
                let wi = usize::from(w);
                if s.merge_workers[wi].is_some() {
                    continue;
                }
                let other_busy = s.merge_workers[1 - wi].is_some();
                if !other_busy && w == 1 {
                    continue;
                }
                let w_now = self.skews.worker_now(w, s.now_tick);
                for input_ids in &candidate_sets {
                    let overlaps_active_lease = s.flush_leases.iter().any(|l| {
                        l.expires_at > w_now
                            && match &l.kind {
                                LeaseKind::Merge { input_ids: busy } => {
                                    busy.iter().any(|id| input_ids.contains(id))
                                }
                                LeaseKind::Flush { .. } => false,
                            }
                    });
                    if overlaps_active_lease {
                        continue;
                    }
                    // When another merge worker is active, slot 1 only steals an overlapping
                    // expired lease (avoids duplicate disjoint dual-worker permutations).
                    if other_busy {
                        let overlaps_other_worker = s.merge_workers[1 - wi]
                            .as_ref()
                            .is_some_and(|om| om.input_ids.iter().any(|id| input_ids.contains(id)));
                        if !overlaps_other_worker {
                            continue;
                        }
                    }
                    actions.push(SearchIndexAction::StartMerge {
                        w,
                        input_ids: input_ids.clone(),
                    });
                }
            }
        }

        // 4. Pinned search reader (`begin_search` -> `collect`/`project` within grace window).
        if self.enable_reader {
            if s.reader_phase == 0
                && s.now_tick <= self.mutation_cutoff_tick
                && !s.index_segments.is_empty()
            {
                actions.push(SearchIndexAction::StartSearchReader);
            }
            if let Some(reader) = &s.reader
                && s.reader_phase == 1
            {
                let reader_now = self.skews.reader_now(s.now_tick);
                if reader_now <= reader.deadline + 1 || s.now_tick == self.max_tick {
                    actions.push(SearchIndexAction::FinishSearchReader);
                }
            }
        }

        // 5. Standalone tombstone purge & GC split sweep.
        if self.can_purge_anything(s) {
            actions.push(SearchIndexAction::PurgeTombstones);
        }
        if self.has_due_gc_splits(s) {
            actions.push(SearchIndexAction::SweepGcSplits);
        }

        if s.now_tick < self.max_tick {
            let next_tick = s.now_tick + 1;
            let max_next = self
                .skews
                .worker_now(0, next_tick)
                .max(self.skews.worker_now(1, next_tick))
                .max(self.skews.gc_now(next_tick));
            let would_expire_active_worker = (0..2usize).any(|wi| {
                let flush_exp = s.flush_workers[wi].as_ref().is_some_and(|fj| {
                    s.flush_leases
                        .iter()
                        .any(|l| l.lease_id == fj.lease_id && l.expires_at <= max_next)
                });
                let merge_exp = s.merge_workers[wi].as_ref().is_some_and(|mj| {
                    s.flush_leases
                        .iter()
                        .any(|l| l.lease_id == mj.lease_id && l.expires_at <= max_next)
                });
                flush_exp || merge_exp
            });
            // Partial-order reduction on post-mutation idle ticks: once `now_tick > mutation_cutoff_tick`
            // and no pinned reader is active, postpone redundant ticking when workers are idle OR
            // fault budget is exhausted.
            let idle_workers = s.flush_workers[0].is_none()
                && s.flush_workers[1].is_none()
                && s.merge_workers[0].is_none()
                && s.merge_workers[1].is_none();
            let postpone_redundant = s.now_tick > self.mutation_cutoff_tick
                && (idle_workers || s.fault_budget == 0)
                && s.reader_phase != 1
                && !actions.is_empty();
            if (!would_expire_active_worker || s.fault_budget > 0) && !postpone_redundant {
                actions.push(SearchIndexAction::Tick);
            }
        }
    }

    fn next_state(&self, s: &Self::State, action: Self::Action) -> Option<Self::State> {
        let mut next = s.clone();
        let do_now = self.skews.do_now(next.now_tick);
        let gc_now = self.skews.gc_now(next.now_tick);

        match action {
            SearchIndexAction::EmitDoc(sid) => {
                let si = usize::from(sid);
                let seq = next.next_seq[si];
                next.next_seq[si] += 1;
                if !next.deleted[si] && next.dream_phase[si] != 1 {
                    let k0 = SearchDocKey { sid, seq, part: 0 };
                    let hs0 = next.next_hot_seq;
                    next.next_hot_seq += 1;
                    next.search_hot.push((hs0, k0));
                    next.expected_visible |= Self::doc_bit(k0);
                    // On stream 0 seq 0, also emit toolCall `part = 1` so late `nested_memory`
                    // `toolResult` retraction (`Retraction::Doc`) can retract part 1 while keeping part 0!
                    if self.enable_nested_mem && sid == 0 && seq == 0 {
                        let k1 = SearchDocKey { sid, seq, part: 1 };
                        let hs1 = next.next_hot_seq;
                        next.next_hot_seq += 1;
                        next.search_hot.push((hs1, k1));
                        next.expected_visible |= Self::doc_bit(k1);
                    }
                }
            }
            SearchIndexAction::RetractNestedMemoryDoc => {
                // `fold.rs:2414-2423` -> `search_seam::retract_search(Retraction::Doc { 0, 0, 1 })`.
                let k = SearchDocKey {
                    sid: 0,
                    seq: 0,
                    part: 1,
                };
                next.nested_mem_retracted = true;
                next.tombstone_gen += 1;
                let g = next.tombstone_gen;
                next.index_dead_doc.insert(k, g);
                next.search_hot.retain(|&(_, hk)| hk != k);
                let bit = Self::doc_bit(k);
                next.expected_visible &= !bit;
                next.ever_retracted_docs |= bit;
            }
            SearchIndexAction::EnterDream(sid) => {
                let si = usize::from(sid);
                next.dream_phase[si] = 1;
                if next.next_seq[si] > 0 {
                    let upto = next.next_seq[si] - 1;
                    debug_assert_ne!(upto, u8::MAX, "u8::MAX reserved exclusively for DELETE");
                    next.tombstone_gen += 1;
                    let g = next.tombstone_gen;
                    let merged_upto =
                        next.index_dead_upto[si].map_or(upto, |prev| prev.upto_seq.max(upto));
                    next.index_dead_upto[si] = Some(DeadUptoEntry {
                        upto_seq: merged_upto,
                        dead_gen: g,
                    });
                    next.ever_retracted_upto[si] =
                        Some(next.ever_retracted_upto[si].map_or(upto, |prev| prev.max(upto)));
                    next.search_hot
                        .retain(|&(_, hk)| !(hk.sid == sid && hk.seq <= upto));
                    for seq in 0..=upto {
                        for part in 0..2u8 {
                            next.expected_visible &=
                                !Self::doc_bit(SearchDocKey { sid, seq, part });
                        }
                    }
                }
            }
            SearchIndexAction::UnlinkDream(sid) => {
                // `fold.rs:2034-2039`: deletes from `session_dream`, preserving `index_dead_upto`!
                next.dream_phase[usize::from(sid)] = 2;
            }
            SearchIndexAction::DeleteStream(sid) => {
                // `gc.rs:372-379`: `Retraction::UpTo { sid, seq: u32::MAX }` (modeled as `u8::MAX`).
                let si = usize::from(sid);
                next.deleted[si] = true;
                next.tombstone_gen += 1;
                let g = next.tombstone_gen;
                next.index_dead_upto[si] = Some(DeadUptoEntry {
                    upto_seq: u8::MAX,
                    dead_gen: g,
                });
                next.ever_retracted_upto[si] = Some(u8::MAX);
                next.search_hot.retain(|&(_, hk)| hk.sid != sid);
                next.expected_visible &= !(0xFFFFu32 << (u32::from(sid) << 4));
            }
            SearchIndexAction::StartFlush(w) => {
                // `ops.rs:412-440`: purge expired leases, try acquire single-writer `'flush'` lease.
                let wi = usize::from(w);
                if next.flush_workers[wi].is_some() {
                    return None;
                }
                let w_now = self.skews.worker_now(w, next.now_tick);
                next.flush_leases.retain(|l| l.expires_at > w_now);
                if next
                    .flush_leases
                    .iter()
                    .any(|l| matches!(l.kind, LeaseKind::Flush { .. }))
                {
                    return None;
                }
                let start_hot_seq = next.flushed_hot_seq;
                let rows: Vec<(u8, SearchDocKey)> = next
                    .search_hot
                    .iter()
                    .copied()
                    .filter(|&(h, _)| h > start_hot_seq)
                    .collect();
                if rows.is_empty() {
                    return None;
                }
                let max_hot_seq = rows.last()?.0;
                let lease_gen = next.tombstone_gen;
                let lease_id = next.next_lease_id;
                next.next_lease_id += 1;
                next.flush_leases.push(FlushLeaseEntry {
                    lease_id,
                    kind: LeaseKind::Flush {
                        start_hot_seq,
                        max_hot_seq,
                    },
                    lease_gen,
                    expires_at: w_now + SEARCH_LEASE_TTL,
                });
                let seg_id = next.next_seg_id;
                next.next_seg_id += 1;
                next.object_intents
                    .insert(seg_id, w_now + SEARCH_INTENT_TTL);
                let mut dedup: BTreeSet<SearchDocKey> = BTreeSet::new();
                for (_, k) in rows {
                    dedup.insert(k);
                }
                let docs: Vec<SearchDocKey> = dedup.into_iter().collect();
                next.split_objects.insert(seg_id, docs.clone());
                next.flush_workers[wi] = Some(FlushJob {
                    lease_id,
                    start_hot_seq,
                    max_hot_seq,
                    lease_gen,
                    seg_id,
                    docs,
                });
            }
            SearchIndexAction::FlushFailOrCrash { w, clean_lease } => {
                let wi = usize::from(w);
                let fj = next.flush_workers[wi].take()?;
                next.fault_budget -= 1;
                if clean_lease {
                    next.flush_leases.retain(|l| l.lease_id != fj.lease_id);
                }
            }
            SearchIndexAction::FlushCommit(w) => {
                // `ops.rs:500-531`: CAS fence on lease_ok + flushed_hot_seq + unexpired intents.
                let wi = usize::from(w);
                let fj = next.flush_workers[wi].take()?;
                let w_now = self.skews.worker_now(w, next.now_tick);
                let lease_ok = next.flush_leases.iter().any(|l| {
                    l.lease_id == fj.lease_id
                        && matches!(l.kind, LeaseKind::Flush { .. })
                        && l.expires_at > w_now
                });
                if !lease_ok || next.flushed_hot_seq != fj.start_hot_seq {
                    next.flush_leases.retain(|l| l.lease_id != fj.lease_id);
                    next.saw_stale_flush_reject = true;
                    return Some(next);
                }
                if !Self::consume_intent(&mut next.object_intents, fj.seg_id, w_now) {
                    next.flush_leases.retain(|l| l.lease_id != fj.lease_id);
                    next.saw_stale_flush_reject = true;
                    return Some(next);
                }
                let mut sid_bitmap = 0u8;
                for k in &fj.docs {
                    sid_bitmap |= Self::sid_bit(k.sid);
                }
                next.flushed_hot_seq = fj.max_hot_seq;
                next.index_segments.push(IndexSegMeta {
                    seg_id: fj.seg_id,
                    built_gen: fj.lease_gen,
                    sid_bitmap,
                    docs: fj.docs,
                });
                next.search_hot.retain(|&(hs, _)| hs > fj.max_hot_seq);
                next.flush_leases.retain(|l| l.lease_id != fj.lease_id);
                Self::run_purge_eligible_tombstones(&mut next, w_now);
            }
            SearchIndexAction::StartMerge { w, input_ids } => {
                // `ops.rs:643-675` + Phase A filtering (`ops.rs:824-832`).
                let wi = usize::from(w);
                if next.merge_workers[wi].is_some() {
                    return None;
                }
                let w_now = self.skews.worker_now(w, next.now_tick);
                next.flush_leases.retain(|l| l.expires_at > w_now);
                let existing_count = next
                    .index_segments
                    .iter()
                    .filter(|seg| input_ids.contains(&seg.seg_id))
                    .count();
                if existing_count != input_ids.len() {
                    return None;
                }
                let overlaps_active = next.flush_leases.iter().any(|l| match &l.kind {
                    LeaseKind::Merge { input_ids: busy } => {
                        busy.iter().any(|id| input_ids.contains(id))
                    }
                    LeaseKind::Flush { .. } => false,
                });
                if overlaps_active {
                    return None;
                }

                let lease_gen = next.tombstone_gen;
                let lease_id = next.next_lease_id;
                next.next_lease_id += 1;
                next.flush_leases.push(FlushLeaseEntry {
                    lease_id,
                    kind: LeaseKind::Merge {
                        input_ids: input_ids.clone(),
                    },
                    lease_gen,
                    expires_at: w_now + SEARCH_LEASE_TTL,
                });

                // Snapshot `dead_upto` and `dead_docs` inside Tx 1 and stream-filter input docs.
                let dead_upto = next.index_dead_upto;
                let dead_doc = next.index_dead_doc.clone();
                let mut surviving = BTreeSet::new();
                for &seg_id in &input_ids {
                    let Some(docs) = next.split_objects.get(&seg_id) else {
                        next.flush_leases.retain(|l| l.lease_id != lease_id);
                        return Some(next);
                    };
                    for &k in docs {
                        if !Self::is_doc_dead_in_catalog(k, &dead_upto, &dead_doc) {
                            surviving.insert(k);
                        }
                    }
                }
                let new_docs: Vec<SearchDocKey> = surviving.into_iter().collect();
                let out_seg_id = if new_docs.is_empty() {
                    // 100%-dead merge (`ops.rs:889-915`): 0 replacement splits!
                    None
                } else {
                    let out_id = next.next_seg_id;
                    next.next_seg_id += 1;
                    next.object_intents
                        .insert(out_id, w_now + SEARCH_INTENT_TTL);
                    next.split_objects.insert(out_id, new_docs.clone());
                    Some(out_id)
                };
                next.merge_workers[wi] = Some(MergeJob {
                    lease_id,
                    input_ids,
                    lease_gen,
                    out_seg_id,
                    new_docs,
                });
            }
            SearchIndexAction::MergeFailOrCrash { w, clean_lease } => {
                let wi = usize::from(w);
                let mj = next.merge_workers[wi].take()?;
                next.fault_budget -= 1;
                if clean_lease {
                    next.flush_leases.retain(|l| l.lease_id != mj.lease_id);
                }
            }
            SearchIndexAction::MergeCommit(w) => {
                // `ops.rs:892-913` (100%-dead) and `ops.rs:1182-1215` (non-empty).
                let wi = usize::from(w);
                let mj = next.merge_workers[wi].take()?;
                let w_now = self.skews.worker_now(w, next.now_tick);
                let lease_ok = next.flush_leases.iter().any(|l| {
                    l.lease_id == mj.lease_id
                        && matches!(l.kind, LeaseKind::Merge { .. })
                        && l.expires_at > w_now
                });
                let still_present = next
                    .index_segments
                    .iter()
                    .filter(|seg| mj.input_ids.contains(&seg.seg_id))
                    .count()
                    == mj.input_ids.len();
                if !lease_ok || !still_present {
                    next.flush_leases.retain(|l| l.lease_id != mj.lease_id);
                    next.saw_stale_merge_reject = true;
                    return Some(next);
                }
                if let Some(out_id) = mj.out_seg_id
                    && !Self::consume_intent(&mut next.object_intents, out_id, w_now)
                {
                    next.flush_leases.retain(|l| l.lease_id != mj.lease_id);
                    next.saw_stale_merge_reject = true;
                    return Some(next);
                }

                // Check witness: did this merge physically drop a `nested_memory`-retracted doc
                // while keeping sibling `(0, 0, 0)` live?
                let nm_key = SearchDocKey {
                    sid: 0,
                    seq: 0,
                    part: 1,
                };
                let input_had_nm = next
                    .index_segments
                    .iter()
                    .filter(|seg| mj.input_ids.contains(&seg.seg_id))
                    .any(|seg| seg.docs.contains(&nm_key));
                if input_had_nm && !mj.new_docs.contains(&nm_key) {
                    next.saw_nested_memory_merge_cleanup = true;
                }
                if mj.input_ids.len() >= 2 {
                    next.saw_multi_segment_merge = true;
                }

                next.index_segments
                    .retain(|seg| !mj.input_ids.contains(&seg.seg_id));
                if let Some(out_id) = mj.out_seg_id {
                    let mut sid_bitmap = 0u8;
                    for k in &mj.new_docs {
                        sid_bitmap |= Self::sid_bit(k.sid);
                    }
                    next.index_segments.push(IndexSegMeta {
                        seg_id: out_id,
                        built_gen: mj.lease_gen,
                        sid_bitmap,
                        docs: mj.new_docs,
                    });
                } else {
                    next.saw_empty_dead_merge = true;
                }
                // Retire old split triplets at `commit_now + grace_delete_ms` (`ops.rs:905, 1206`).
                let delete_after = w_now + SEARCH_GRACE_TICKS;
                for old_id in &mj.input_ids {
                    next.retired_splits.insert(*old_id, delete_after);
                }
                next.flush_leases.retain(|l| l.lease_id != mj.lease_id);
                Self::run_purge_eligible_tombstones(&mut next, w_now);
            }
            SearchIndexAction::StartSearchReader => {
                // `pipeline.rs:370-607`: `begin_search` single `MetaRead` snapshot on DO clock.
                next.reader_phase = 1;
                let mut allowed_sids = 0u8;
                for sid in 0..2u8 {
                    if !next.deleted[usize::from(sid)] {
                        allowed_sids |= Self::sid_bit(sid);
                    }
                }
                let dead_upto = [
                    next.index_dead_upto[0].map(|e| e.upto_seq),
                    next.index_dead_upto[1].map(|e| e.upto_seq),
                ];
                let mut dead_docs_mask: u32 = 0;
                for &k in next.index_dead_doc.keys() {
                    dead_docs_mask |= Self::doc_bit(k);
                }
                let hot_docs: Vec<SearchDocKey> = next
                    .search_hot
                    .iter()
                    .map(|&(_, k)| k)
                    .filter(|&k| {
                        (allowed_sids & Self::sid_bit(k.sid)) != 0
                            && !dead_upto[usize::from(k.sid)].is_some_and(|u| k.seq <= u)
                            && (dead_docs_mask & Self::doc_bit(k)) == 0
                    })
                    .collect();
                let pinned_seg_ids: Vec<u8> = next
                    .index_segments
                    .iter()
                    .filter(|seg| (seg.sid_bitmap & allowed_sids) != 0)
                    .map(|seg| seg.seg_id)
                    .collect();
                next.reader = Some(PinnedSearchReader {
                    deadline: do_now + SEARCH_PIN_TTL,
                    pinned_seg_ids,
                    hot_docs,
                    dead_upto,
                    dead_docs_mask,
                    allowed_sids,
                    expected_snapshot_visible: next.expected_visible,
                });
            }
            SearchIndexAction::FinishSearchReader => {
                let reader = next.reader.take()?;
                next.reader_phase = 2;
                let reader_now = self.skews.reader_now(next.now_tick);
                if reader_now <= reader.deadline {
                    let mut saw_retired_pinned = false;
                    let mut collected_mask: u32 = 0;
                    for &k in &reader.hot_docs {
                        let bit = Self::doc_bit(k);
                        if (collected_mask & bit) != 0 {
                            next.reader_leaked_or_corrupt = true;
                        }
                        collected_mask |= bit;
                    }
                    for &seg_id in &reader.pinned_seg_ids {
                        if next.retired_splits.contains_key(&seg_id) {
                            saw_retired_pinned = true;
                        }
                        let Some(docs) = next.split_objects.get(&seg_id) else {
                            // Within pin/grace window, a retired split MUST NOT be missing!
                            next.reader_missing_split_within_grace = true;
                            return Some(next);
                        };
                        for &k in docs {
                            if (reader.allowed_sids & Self::sid_bit(k.sid)) == 0 {
                                continue;
                            }
                            let bit = Self::doc_bit(k);
                            if reader.dead_upto[usize::from(k.sid)].is_some_and(|u| k.seq <= u)
                                || (reader.dead_docs_mask & bit) != 0
                            {
                                continue;
                            }
                            if (collected_mask & bit) != 0 {
                                next.reader_leaked_or_corrupt = true;
                            }
                            collected_mask |= bit;
                        }
                    }
                    if collected_mask != reader.expected_snapshot_visible {
                        next.reader_leaked_or_corrupt = true;
                    }
                    if saw_retired_pinned {
                        next.saw_reader_survived_merge = true;
                    }
                }
            }
            SearchIndexAction::PurgeTombstones => {
                Self::run_purge_eligible_tombstones(&mut next, gc_now);
            }
            SearchIndexAction::SweepGcSplits => {
                let expired: Vec<u8> = next
                    .object_intents
                    .iter()
                    .filter(|&(_, &exp)| exp <= gc_now)
                    .map(|(&id, _)| id)
                    .collect();
                for id in expired {
                    next.object_intents.remove(&id);
                    next.retired_splits.insert(id, gc_now);
                }
                let due: Vec<u8> = next
                    .retired_splits
                    .iter()
                    .filter(|&(_, &del_at)| del_at <= gc_now)
                    .map(|(&id, _)| id)
                    .collect();
                for id in due {
                    next.split_objects.remove(&id);
                    next.retired_splits.remove(&id);
                    next.saw_retired_split_reclaimed = true;
                }
            }
            SearchIndexAction::Tick => {
                let next_tick = next.now_tick + 1;
                let max_next = self
                    .skews
                    .worker_now(0, next_tick)
                    .max(self.skews.worker_now(1, next_tick))
                    .max(self.skews.gc_now(next_tick));
                let expires_worker = (0..2usize).any(|wi| {
                    let flush_exp = next.flush_workers[wi].as_ref().is_some_and(|fj| {
                        next.flush_leases
                            .iter()
                            .any(|l| l.lease_id == fj.lease_id && l.expires_at <= max_next)
                    });
                    let merge_exp = next.merge_workers[wi].as_ref().is_some_and(|mj| {
                        next.flush_leases
                            .iter()
                            .any(|l| l.lease_id == mj.lease_id && l.expires_at <= max_next)
                    });
                    flush_exp || merge_exp
                });
                if expires_worker {
                    next.fault_budget -= 1;
                }
                next.now_tick = next_tick;
            }
        }
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        let mut props = vec![
            Property::always(
                "zero_duplicate_dockeys_across_hot_and_segments",
                |_, s: &Self::State| {
                    let mut seen: u32 = 0;
                    for &(_, k) in &s.search_hot {
                        let bit = Self::doc_bit(k);
                        if (seen & bit) != 0 {
                            return false;
                        }
                        seen |= bit;
                    }
                    for seg in &s.index_segments {
                        for &k in &seg.docs {
                            let bit = Self::doc_bit(k);
                            if (seen & bit) != 0 {
                                return false;
                            }
                            seen |= bit;
                        }
                    }
                    true
                },
            ),
            Property::always(
                "all_live_index_segments_present_in_objects",
                |_, s: &Self::State| {
                    s.index_segments
                        .iter()
                        .all(|seg| s.split_objects.contains_key(&seg.seg_id))
                },
            ),
            Property::always(
                "zero_leaked_deleted_dream_or_nested_memory_docs",
                |_, s: &Self::State| {
                    let Some(vis_mask) = Self::live_query_mask(s) else {
                        return false;
                    };
                    if vis_mask != s.expected_visible {
                        return false;
                    }
                    // Verify no visible doc was ever retracted (non-resurrection oracle check).
                    let ever_retracted_mask = s.ever_retracted_docs;
                    if (vis_mask & ever_retracted_mask) != 0 {
                        return false;
                    }
                    for &(_, k) in &s.search_hot {
                        if (vis_mask & Self::doc_bit(k)) != 0 && Self::is_doc_ever_retracted(s, k) {
                            return false;
                        }
                    }
                    for seg in &s.index_segments {
                        for &k in &seg.docs {
                            if (vis_mask & Self::doc_bit(k)) != 0
                                && Self::is_doc_ever_retracted(s, k)
                            {
                                return false;
                            }
                        }
                    }
                    true
                },
            ),
            Property::always(
                "zero_premature_tombstone_purge_or_resurrection",
                |_, s: &Self::State| !s.premature_tombstone_purge,
            ),
            Property::always(
                "u32_max_dead_upto_reserved_exclusively_for_delete",
                |_, s: &Self::State| {
                    (0..2usize).all(|si| {
                        s.index_dead_upto[si].is_none_or(|e| e.upto_seq != u8::MAX || s.deleted[si])
                    })
                },
            ),
            Property::always(
                "pinned_reader_never_sees_missing_split_or_leaked_doc",
                |_, s: &Self::State| {
                    !s.reader_missing_split_within_grace && !s.reader_leaked_or_corrupt
                },
            ),
            Property::sometimes("empty_100pct_dead_merge_swap", |_, s: &Self::State| {
                s.saw_empty_dead_merge
            }),
            Property::sometimes(
                "tombstone_purged_after_merge_and_lease_release",
                |_, s: &Self::State| s.saw_tombstone_purged,
            ),
            Property::sometimes("tombstone_held_back_by_open_lease", |_, s: &Self::State| {
                s.saw_tombstone_held_by_open_lease
            }),
            Property::sometimes("multi_segment_merge_executed", |_, s: &Self::State| {
                s.saw_multi_segment_merge
            }),
            Property::eventually(
                "converges_to_exact_visible_and_zero_tombstones",
                |m: &Self, s: &Self::State| {
                    s.now_tick == m.max_tick
                        && s.flush_workers[0].is_none()
                        && s.flush_workers[1].is_none()
                        && s.merge_workers[0].is_none()
                        && s.merge_workers[1].is_none()
                        && s.reader.is_none()
                        && s.search_hot.is_empty()
                        && s.index_dead_upto[0].is_none()
                        && s.index_dead_upto[1].is_none()
                        && s.index_dead_doc.is_empty()
                        && s.flush_leases.is_empty()
                        && !m.has_due_gc_splits(s)
                        && Self::live_query_mask(s) == Some(s.expected_visible)
                },
            ),
        ];

        if self.max_faults > 0 {
            props.push(Property::sometimes(
                "stale_flush_cas_rejected",
                |_, s: &Self::State| s.saw_stale_flush_reject,
            ));
            props.push(Property::sometimes(
                "stale_merge_cas_rejected",
                |_, s: &Self::State| s.saw_stale_merge_reject,
            ));
        }
        if self.enable_dream {
            props.push(Property::sometimes(
                "post_unlink_dream_doc_visible_while_pre_dream_suppressed",
                |_, s: &Self::State| {
                    let pre = Self::doc_bit(SearchDocKey {
                        sid: 0,
                        seq: 0,
                        part: 0,
                    });
                    let post = Self::doc_bit(SearchDocKey {
                        sid: 0,
                        seq: 1,
                        part: 0,
                    });
                    s.dream_phase[0] == 2
                        && !s.deleted[0]
                        && s.index_dead_upto[0].is_none()
                        && s.index_dead_upto[1].is_none()
                        && Self::live_query_mask(s)
                            .is_some_and(|vis| (vis & pre) == 0 && (vis & post) != 0)
                },
            ));
        }
        if self.enable_nested_mem {
            props.push(Property::sometimes(
                "nested_memory_retraction_across_flush_and_merge",
                |_, s: &Self::State| s.saw_nested_memory_merge_cleanup,
            ));
        }
        if self.enable_reader {
            props.push(Property::sometimes(
                "pinned_reader_survives_concurrent_merge_retirement",
                |_, s: &Self::State| s.saw_reader_survived_merge,
            ));
            props.push(Property::sometimes(
                "retired_splits_reclaimed_after_grace",
                |_, s: &Self::State| s.saw_retired_split_reclaimed && s.retired_splits.is_empty(),
            ));
        }

        props
    }
}

// ============================================================================
// Fast Tier Tests (Default CI Suite: target <= 4-5s total in debug mode)
// ============================================================================

#[test]
fn suite1_model1_gc_lifecycle_exhaustive() {
    for (name, skews) in [
        ("gc_lifecycle/zero_skew", ClockSkews::zero()),
        ("gc_lifecycle/adversarial_skew", ClockSkews::adversarial()),
    ] {
        run_checked(
            name,
            GcLifecycleModel {
                max_objects: 2,
                max_tick: 5,
                max_faults: 2,
                skews,
            },
        );
    }
}

#[test]
fn suite1_model2_unified_storage_read_pin_and_seal_exhaustive() {
    // All 3 tail storage modes (`InlineOnly`, `LargeInlineGt512k`, `StagedObject`) with
    // `ReadPin` Pass 1/2, concurrent `seal_stream`, `VerifiedSealedOverlap`, grace `DELETE`,
    // partial `sweep_gc`, late-completing `PUT`s, and knife-edge bounded clock skew.
    for (mode_name, tail_mode) in [
        ("inline_only", TailStorageMode::InlineOnly),
        ("large_inline_gt512k", TailStorageMode::LargeInlineGt512k),
        ("staged_object", TailStorageMode::StagedObject),
    ] {
        let is_staged = tail_mode == TailStorageMode::StagedObject;
        run_checked(
            &format!("unified_storage/{mode_name}"),
            UnifiedStorageModel {
                tail_mode,
                max_lines_s0: 2,
                max_batches: 2,
                max_seals: 1,
                max_faults: 1,
                max_tick: 5,
                start_cutoff_tick: 0,
                enable_multistream_failures: false,
                enable_read_pin: true,
                enable_racing_seal: false,
                enable_late_put: is_staged,
                enable_partial_gc: false,
                skews: ClockSkews::adversarial(),
            },
        );
    }
}

#[test]
fn suite1_model2_unified_storage_races_and_multistream_exhaustive() {
    // 1. Racing dual `seal_stream` workers + concurrent ingest + partial `sweep_gc` + late PUTs.
    run_checked(
        "unified_storage/racing_seal_and_ingest",
        UnifiedStorageModel {
            tail_mode: TailStorageMode::InlineOnly,
            max_lines_s0: 2,
            max_batches: 2,
            max_seals: 2,
            max_faults: 1,
            max_tick: 5,
            start_cutoff_tick: 0,
            enable_multistream_failures: false,
            enable_read_pin: false,
            enable_racing_seal: true,
            enable_late_put: true,
            enable_partial_gc: true,
            skews: ClockSkews::adversarial(),
        },
    );

    // 2. Multi-stream batch atomicity (`Committed | Reprepare | Conflict | Gap | Err` full
    //    rollback) + `VerifiedSealedOverlap` + concurrent `seal_stream` + staged chunks.
    run_checked(
        "unified_storage/multistream_atomicity",
        UnifiedStorageModel {
            tail_mode: TailStorageMode::StagedObject,
            max_lines_s0: 2,
            max_batches: 2,
            max_seals: 1,
            max_faults: 1,
            max_tick: 5,
            start_cutoff_tick: 0,
            enable_multistream_failures: true,
            enable_read_pin: false,
            enable_racing_seal: false,
            enable_late_put: true,
            enable_partial_gc: true,
            skews: ClockSkews::adversarial(),
        },
    );
}

#[test]
fn suite1_model3_search_index_dream_flush_merge_exhaustive() {
    // Multi-segment flush + merge + `session_dream` enter/unlink (preserving `dead_upto`) +
    // `DELETE` (`u32::MAX`) + stale flush/merge CAS rejection + 100%-dead merge swap +
    // open-lease tombstone holdback & purge under knife-edge bounded clock skew.
    run_checked(
        "search_index/dream_unlink_flush_merge",
        SearchIndexModel {
            max_seq_s0: 2,
            max_seq_s1: 1,
            max_faults: 1,
            max_tick: 2,
            mutation_cutoff_tick: 0,
            enable_dream: true,
            enable_nested_mem: false,
            enable_reader: false,
            allow_clean_lease_crash: false,
            skews: ClockSkews::adversarial(),
        },
    );
}

#[test]
fn suite1_model3_search_index_nested_memory_exhaustive() {
    // Fine-grained `nested_memory` `Retraction::Doc` `(sid, seq, part)` across flush + merge +
    // racing leases + tombstone purge under knife-edge bounded clock skew.
    run_checked(
        "search_index/nested_memory_flush_merge",
        SearchIndexModel {
            max_seq_s0: 1,
            max_seq_s1: 1,
            max_faults: 1,
            max_tick: 2,
            mutation_cutoff_tick: 0,
            enable_dream: false,
            enable_nested_mem: true,
            enable_reader: false,
            allow_clean_lease_crash: false,
            skews: ClockSkews::adversarial(),
        },
    );
}

#[test]
fn suite1_model3_search_index_pinned_reader_exhaustive() {
    // Pinned search reader relying on `grace_delete_ms` (`SEARCH_GRACE_TICKS = 4`) vs concurrent
    // merge retirement + GC split sweep + `nested_memory` + `DELETE` under knife-edge bounded
    // clock skew (`|skew| < grace - pin`).
    run_checked(
        "search_index/pinned_reader_grace_skew",
        SearchIndexModel {
            max_seq_s0: 1,
            max_seq_s1: 1,
            max_faults: 0,
            max_tick: 4,
            mutation_cutoff_tick: 0,
            enable_dream: false,
            enable_nested_mem: true,
            enable_reader: true,
            allow_clean_lease_crash: false,
            skews: ClockSkews::adversarial(),
        },
    );
}

// ============================================================================
// Deep Tier Tests (`#[ignore]`, on-demand wider bounds & multiple skew profiles)
// ============================================================================

#[test]
#[ignore]
fn suite1_model1_gc_lifecycle_deep() {
    for (name, skews) in [
        ("gc_lifecycle_deep/zero", ClockSkews::zero()),
        ("gc_lifecycle_deep/adversarial", ClockSkews::adversarial()),
        ("gc_lifecycle_deep/reverse", ClockSkews::reverse()),
    ] {
        run_checked_deep(
            name,
            GcLifecycleModel {
                max_objects: 3,
                max_tick: 7,
                max_faults: 2,
                skews,
            },
        );
    }
}

#[test]
#[ignore]
fn suite1_model2_unified_storage_deep() {
    for (skew_name, skews) in [
        ("zero", ClockSkews::zero()),
        ("adversarial", ClockSkews::adversarial()),
        ("reverse", ClockSkews::reverse()),
    ] {
        for (mode_name, tail_mode) in [
            ("inline_only", TailStorageMode::InlineOnly),
            ("large_inline_gt512k", TailStorageMode::LargeInlineGt512k),
            ("staged_object", TailStorageMode::StagedObject),
        ] {
            run_checked_deep(
                &format!("unified_storage_deep/{skew_name}/{mode_name}"),
                UnifiedStorageModel {
                    tail_mode,
                    max_lines_s0: 2,
                    max_batches: 2,
                    max_seals: 2,
                    max_faults: 1,
                    max_tick: 6,
                    start_cutoff_tick: 0,
                    enable_multistream_failures: false,
                    enable_read_pin: true,
                    enable_racing_seal: true,
                    enable_late_put: true,
                    enable_partial_gc: true,
                    skews,
                },
            );
        }
        run_checked_deep(
            &format!("unified_storage_deep/{skew_name}/multistream_with_read_pin"),
            UnifiedStorageModel {
                tail_mode: TailStorageMode::StagedObject,
                max_lines_s0: 2,
                max_batches: 2,
                max_seals: 1,
                max_faults: 1,
                max_tick: 6,
                start_cutoff_tick: 0,
                enable_multistream_failures: true,
                enable_read_pin: true,
                enable_racing_seal: false,
                enable_late_put: true,
                enable_partial_gc: true,
                skews,
            },
        );
    }
}

#[test]
#[ignore]
fn suite1_model3_search_index_multisegment_deep() {
    for (name, skews) in [
        ("zero", ClockSkews::zero()),
        ("adversarial", ClockSkews::adversarial()),
        ("reverse", ClockSkews::reverse()),
    ] {
        run_checked_deep(
            &format!("search_index_deep/{name}/dream_and_nested_mem"),
            SearchIndexModel {
                max_seq_s0: 2,
                max_seq_s1: 1,
                max_faults: 1,
                max_tick: 3,
                mutation_cutoff_tick: 0,
                enable_dream: true,
                enable_nested_mem: true,
                enable_reader: false,
                allow_clean_lease_crash: false,
                skews,
            },
        );
        run_checked_deep(
            &format!("search_index_deep/{name}/pinned_reader_with_faults"),
            SearchIndexModel {
                max_seq_s0: 1,
                max_seq_s1: 1,
                max_faults: 1,
                max_tick: 5,
                mutation_cutoff_tick: 0,
                enable_dream: false,
                enable_nested_mem: true,
                enable_reader: true,
                allow_clean_lease_crash: true,
                skews,
            },
        );
    }
}
