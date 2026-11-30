//! RFC-001 §8.1.1 Suite 1: Exhaustive bounded acyclic `stateright` model checks for:
//! 1. `(object_intents -> retired_objects -> sweep_gc)` across crash/expiry/reprepare/delete-after-R2 interleavings.
//! 2. `(single-writer search_hot CAS flush <-> session_dream / unlink / DELETE <-> tombstone_gen purge)`.
//! 3. `(seal-safe ReadPin Pass 1/Pass 2 <-> concurrent seal / grace DELETE / sweep_gc)` (inline <512 KiB & staged >=512 KiB).

use std::collections::{BTreeMap, BTreeSet};

use stateright::{Checker, Model, Property};

// ============================================================================
// Model 1: (object_intents -> retired_objects -> sweep_gc)
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
enum ObjKind {
    MultipartInProgress,
    Present,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum ObjLifecycle {
    PendingIntent,
    LiveCommitted,
    Retired(u8 /* delete_after */),
    Collected,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct IntentEntry {
    expires_at: u8,
    is_multipart: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct GcInFlight {
    aborted_multipart: Vec<u8>,
    orphaned_staging: Vec<u8>,
    due_retired: Vec<u8>,
    retired_from_expired: Vec<(u8, u8 /* delete_after */)>,
    objects_step_done: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct GcModelState {
    now_tick: u8,
    next_id: u8,
    reprepare_used: bool,
    gc_fail_used: bool,
    /// Object storage map: object_id -> ObjKind (absent means deleted / not created).
    objects: BTreeMap<u8, ObjKind>,
    /// Intent table: object_id -> IntentEntry.
    intents: BTreeMap<u8, IntentEntry>,
    /// Retired table: object_id -> delete_after_tick.
    retired: BTreeMap<u8, u8>,
    /// Objects referenced by live catalog rows (segments or active tail_chunks).
    committed_live: BTreeSet<u8>,
    /// Lifecycle tracking per allocated object (strictly progressive).
    lifecycle: BTreeMap<u8, ObjLifecycle>,
    /// Track whether any retired row was removed while object still existed in `objects`.
    retired_removed_prematurely: bool,
    /// Active two-phase `sweep_gc` state between Tx 1, Objects ops, and Tx 2.
    in_flight: Option<GcInFlight>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum GcAction {
    PreparePut,
    PrepareMultipart,
    CommitSuccess(u8),
    CommitReprepare(u8),
    DeleteRetireLive(u8),
    SweepTx1,
    SweepObjsOk,
    SweepObjsFailOrCrash,
    SweepTx2,
    Tick,
}

struct GcIntentLifecycleModel {
    max_objects: u8,
    max_tick: u8,
}

impl GcIntentLifecycleModel {
    fn has_pending_gc_work(s: &GcModelState) -> bool {
        if s.in_flight.is_some() {
            return true;
        }
        let has_expired_intent = s.intents.values().any(|i| i.expires_at <= s.now_tick);
        let has_due_retired = s.retired.values().any(|&d| d <= s.now_tick);
        let has_orphan_put = s.objects.iter().any(|(&id, _)| {
            !s.intents.contains_key(&id)
                && !s.committed_live.contains(&id)
                && !s.retired.contains_key(&id)
        });
        has_expired_intent || has_due_retired || has_orphan_put
    }
}

impl Model for GcIntentLifecycleModel {
    type State = GcModelState;
    type Action = GcAction;

    fn init_states(&self) -> Vec<Self::State> {
        vec![GcModelState {
            now_tick: 0,
            next_id: 0,
            reprepare_used: false,
            gc_fail_used: false,
            objects: BTreeMap::new(),
            intents: BTreeMap::new(),
            retired: BTreeMap::new(),
            committed_live: BTreeSet::new(),
            lifecycle: BTreeMap::new(),
            retired_removed_prematurely: false,
            in_flight: None,
        }]
    }

    fn actions(&self, s: &Self::State, actions: &mut Vec<Self::Action>) {
        if let Some(flight) = &s.in_flight {
            if !flight.objects_step_done {
                actions.push(GcAction::SweepObjsOk);
                if !s.gc_fail_used {
                    actions.push(GcAction::SweepObjsFailOrCrash);
                }
            } else {
                actions.push(GcAction::SweepTx2);
            }
            return;
        }

        if s.next_id < self.max_objects && s.now_tick == 0 {
            actions.push(GcAction::PreparePut);
            actions.push(GcAction::PrepareMultipart);
        }

        for (&id, intent) in &s.intents {
            if intent.expires_at > s.now_tick {
                actions.push(GcAction::CommitSuccess(id));
                if !s.reprepare_used {
                    actions.push(GcAction::CommitReprepare(id));
                }
            } else if !s.reprepare_used {
                // Expired intent inside commit_batch triggers Reprepare with 0 deletions.
                actions.push(GcAction::CommitReprepare(id));
            }
        }

        for &id in &s.committed_live {
            if s.now_tick + 2 <= self.max_tick {
                actions.push(GcAction::DeleteRetireLive(id));
            }
        }

        if Self::has_pending_gc_work(s) {
            actions.push(GcAction::SweepTx1);
        }

        if s.now_tick < self.max_tick {
            actions.push(GcAction::Tick);
        }
    }

    fn next_state(&self, s: &Self::State, action: Self::Action) -> Option<Self::State> {
        let mut next = s.clone();
        match action {
            GcAction::PreparePut => {
                let id = next.next_id;
                next.next_id += 1;
                next.objects.insert(id, ObjKind::Present);
                next.intents.insert(
                    id,
                    IntentEntry {
                        expires_at: next.now_tick + 2,
                        is_multipart: false,
                    },
                );
                next.lifecycle.insert(id, ObjLifecycle::PendingIntent);
            }
            GcAction::PrepareMultipart => {
                let id = next.next_id;
                next.next_id += 1;
                next.objects.insert(id, ObjKind::MultipartInProgress);
                next.intents.insert(
                    id,
                    IntentEntry {
                        expires_at: next.now_tick + 2,
                        is_multipart: true,
                    },
                );
                next.lifecycle.insert(id, ObjLifecycle::PendingIntent);
            }
            GcAction::CommitSuccess(id) => {
                // Consume unexpired intent atomically & complete multipart upload if needed.
                let entry = next.intents.get(&id)?.clone();
                if entry.expires_at <= next.now_tick {
                    return None;
                }
                next.intents.remove(&id);
                next.objects.insert(id, ObjKind::Present);
                next.committed_live.insert(id);
                next.lifecycle.insert(id, ObjLifecycle::LiveCommitted);
            }
            GcAction::CommitReprepare(id) => {
                // Verify intent WITHOUT mutating `intents` (even if valid alongside another failed check).
                let _ = next.intents.get(&id)?;
                next.reprepare_used = true;
            }
            GcAction::DeleteRetireLive(id) => {
                next.committed_live.remove(&id);
                let delete_after = next.now_tick + 2;
                next.retired.insert(id, delete_after);
                next.lifecycle.insert(id, ObjLifecycle::Retired(delete_after));
            }
            GcAction::SweepTx1 => {
                // Tx 1: expire intents -> retired_objects (and track aborted multipart + orphans) + query due retired.
                let expired_ids: Vec<u8> = next
                    .intents
                    .iter()
                    .filter(|(_, v)| v.expires_at <= next.now_tick)
                    .map(|(&k, _)| k)
                    .collect();
                let mut aborted_multipart = Vec::new();
                let mut retired_from_expired = Vec::new();
                for id in expired_ids {
                    if let Some(entry) = next.intents.remove(&id) {
                        if entry.is_multipart {
                            aborted_multipart.push(id);
                        }
                        let del_at = next.now_tick;
                        next.retired.insert(id, del_at);
                        next.lifecycle.insert(id, ObjLifecycle::Retired(del_at));
                        retired_from_expired.push((id, del_at));
                    }
                }
                let orphaned_staging: Vec<u8> = next
                    .objects
                    .keys()
                    .copied()
                    .filter(|id| {
                        !next.intents.contains_key(id)
                            && !next.committed_live.contains(id)
                            && !next.retired.contains_key(id)
                    })
                    .collect();
                let due_retired: Vec<u8> = next
                    .retired
                    .iter()
                    .filter(|&(_, &del_at)| del_at <= next.now_tick)
                    .map(|(&id, _)| id)
                    .collect();
                next.in_flight = Some(GcInFlight {
                    aborted_multipart,
                    orphaned_staging,
                    due_retired,
                    retired_from_expired,
                    objects_step_done: false,
                });
            }
            GcAction::SweepObjsOk => {
                let flight = next.in_flight.as_mut()?;
                for id in &flight.aborted_multipart {
                    if matches!(next.objects.get(id), Some(ObjKind::MultipartInProgress)) {
                        next.objects.remove(id);
                    }
                }
                for id in &flight.orphaned_staging {
                    next.objects.remove(id);
                    next.lifecycle.insert(*id, ObjLifecycle::Collected);
                }
                for id in &flight.due_retired {
                    next.objects.remove(id);
                }
                flight.objects_step_done = true;
            }
            GcAction::SweepObjsFailOrCrash => {
                // Outside-Tx Objects call fails/crashes: Tx 2 NEVER runs, so `retired_objects` stays intact!
                next.gc_fail_used = true;
                next.in_flight = None;
            }
            GcAction::SweepTx2 => {
                let flight = next.in_flight.take()?;
                if !flight.objects_step_done {
                    return None;
                }
                for id in flight.due_retired {
                    if next.objects.contains_key(&id) {
                        next.retired_removed_prematurely = true;
                    }
                    next.retired.remove(&id);
                    next.lifecycle.insert(id, ObjLifecycle::Collected);
                }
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
                    .all(|id| matches!(s.objects.get(id), Some(ObjKind::Present)))
            }),
            Property::always("unexpired_intent_objects_never_deleted", |_, s: &Self::State| {
                s.intents.iter().all(|(id, entry)| {
                    if entry.expires_at > s.now_tick {
                        s.objects.contains_key(id)
                    } else {
                        true
                    }
                })
            }),
            Property::always("retired_never_removed_before_object_delete", |_, s: &Self::State| {
                !s.retired_removed_prematurely
            }),
            Property::eventually("all_garbage_collected_by_max_tick", |m, s: &Self::State| {
                s.now_tick == m.max_tick
                    && s.in_flight.is_none()
                    && !Self::has_pending_gc_work(s)
                    && s.intents.is_empty()
                    && s.retired.is_empty()
                    && s.objects.keys().copied().collect::<BTreeSet<_>>() == s.committed_live
            }),
        ]
    }
}

// ============================================================================
// Model 2: (search_hot CAS flush <-> session_dream / unlink / DELETE <-> tombstone_gen purge)
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
struct DocKey {
    sid: u8,
    seq: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct FlushWorker {
    lease_gen: u64,
    expected_hot_seq: u64,
    docs: BTreeMap<DocKey, u8 /* gen */>,
    max_tomb_gen_seen: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct SearchModelState {
    /// Per stream (0..2): next seq to emit (0..=max_seq).
    next_seq: [u8; 2],
    /// Dream transition step per stream: 0 = never dreamed, 1 = actively dreamed, 2 = unlinked.
    dream_phase: [u8; 2],
    /// Whether stream is hard/grace-deleted.
    deleted: [bool; 2],
    /// Suppressed docs up to sequence (inclusive) tracked in `index_dead_upto`.
    dead_upto: [Option<u8>; 2],
    /// Hot search docs currently in `search_hot` -> write gen.
    search_hot: BTreeMap<DocKey, u8>,
    /// Monotonic `'flush'` lease generation and CAS `flushed_hot_seq`.
    flush_lease_gen: u64,
    flushed_hot_seq: u64,
    /// Two concurrent flush workers racing on `lease_gen` / `flushed_hot_seq` CAS.
    workers: [Option<FlushWorker>; 2],
    /// Bounds concurrent lease steal/race to keep the state graph finite & acyclic.
    race_used: bool,
    /// Monotonically published merged base index.
    published_base: BTreeMap<DocKey, u8>,
    last_applied_tomb_gen: u64,
    /// Tombstones: DocKey -> del_gen.
    tombstones: BTreeMap<DocKey, u64>,
    tombstone_gen: u64,
    /// Optional reader lease pinning `built_gen` (`0 -> 1 (held) -> 2 (released)`).
    lease_phase: u8,
    reader_snapshot: Option<(u64, BTreeMap<DocKey, u8>)>,
    /// Expected visible docs derived incrementally by operational semantics.
    expected_visible: BTreeSet<DocKey>,
    /// Invariant flag: detects if a tombstone covering an unmerged base doc was purged too early.
    premature_tombstone_purge: bool,
    /// Non-vacuity witness: stale worker (`lease_gen < gen`) was rejected by CAS.
    saw_stale_flush_reject: bool,
    /// Non-vacuity witness: `published_base` contained tombstoned docs before removal.
    saw_base_tombstone_cleanup: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum SearchAction {
    EmitDoc(u8),
    EnterDream(u8),
    UnlinkDream(u8),
    DeleteStream(u8),
    StartFlush(u8),
    FinishFlushPublish(u8),
    AcquireReaderLease,
    ReleaseReaderLease,
}

struct SearchFlushDreamModel {
    max_seq_per_stream: u8,
}

impl SearchFlushDreamModel {
    fn query_visible(s: &SearchModelState) -> Vec<DocKey> {
        // Real query checks `search_hot ∪ published_base`, dedups by DocKey, subtracts tombstones
        // and `index_dead_upto` (plus `deleted`). Count in Vec to detect any duplicates!
        let mut by_key: BTreeMap<DocKey, u8> = s.published_base.clone();
        for (&k, &v) in &s.search_hot {
            by_key.insert(k, v);
        }
        let mut out = Vec::new();
        for (k, _) in by_key {
            let sid = usize::from(k.sid);
            if s.deleted[sid] || s.dream_phase[sid] == 1 {
                continue;
            }
            if let Some(upto) = s.dead_upto[sid]
                && k.seq <= upto
            {
                continue;
            }
            if s.tombstones.contains_key(&k) {
                continue;
            }
            out.push(k);
        }
        out
    }

    fn flush_needed(s: &SearchModelState) -> bool {
        if !s.search_hot.is_empty() {
            return true;
        }
        let cutoff = match &s.reader_snapshot {
            Some((held, _)) => s.tombstone_gen.min(*held),
            None => s.tombstone_gen,
        };
        s.tombstones
            .values()
            .any(|&g| g > s.last_applied_tomb_gen || g <= cutoff)
    }
}

impl Model for SearchFlushDreamModel {
    type State = SearchModelState;
    type Action = SearchAction;

    fn init_states(&self) -> Vec<Self::State> {
        vec![SearchModelState {
            next_seq: [0, 0],
            dream_phase: [0, 0],
            deleted: [false, false],
            dead_upto: [None, None],
            search_hot: BTreeMap::new(),
            flush_lease_gen: 0,
            flushed_hot_seq: 0,
            workers: [None, None],
            race_used: false,
            published_base: BTreeMap::new(),
            last_applied_tomb_gen: 0,
            tombstones: BTreeMap::new(),
            tombstone_gen: 0,
            lease_phase: 0,
            reader_snapshot: None,
            expected_visible: BTreeSet::new(),
            premature_tombstone_purge: false,
            saw_stale_flush_reject: false,
            saw_base_tombstone_cleanup: false,
        }]
    }

    fn actions(&self, s: &Self::State, actions: &mut Vec<Self::Action>) {
        // Stream 0 exercises full Emit(seq 0..2) -> EnterDream -> UnlinkDream -> Emit -> Delete.
        // Stream 1 serves as a concurrent sibling stream (Emit seq 0 -> Delete).
        if !s.deleted[0] && s.next_seq[0] < self.max_seq_per_stream {
            actions.push(SearchAction::EmitDoc(0));
        }
        if !s.deleted[0] && s.dream_phase[0] == 0 {
            actions.push(SearchAction::EnterDream(0));
        }
        if !s.deleted[0] && s.dream_phase[0] == 1 {
            actions.push(SearchAction::UnlinkDream(0));
        }
        if !s.deleted[0] {
            actions.push(SearchAction::DeleteStream(0));
        }

        if !s.deleted[1] && s.next_seq[1] < 1 {
            actions.push(SearchAction::EmitDoc(1));
        }
        if !s.deleted[1] {
            actions.push(SearchAction::DeleteStream(1));
        }

        let no_workers = s.workers[0].is_none() && s.workers[1].is_none();
        for w in 0..2u8 {
            let wi = usize::from(w);
            let other = 1 - wi;
            if s.workers[wi].is_none() {
                if no_workers && Self::flush_needed(s) {
                    actions.push(SearchAction::StartFlush(w));
                } else if s.workers[other].is_some() && !s.race_used {
                    actions.push(SearchAction::StartFlush(w));
                }
            } else {
                actions.push(SearchAction::FinishFlushPublish(w));
            }
        }

        if s.lease_phase == 0 && !s.published_base.is_empty() {
            actions.push(SearchAction::AcquireReaderLease);
        }
        if s.lease_phase == 1 {
            actions.push(SearchAction::ReleaseReaderLease);
        }
    }

    fn next_state(&self, s: &Self::State, action: Self::Action) -> Option<Self::State> {
        let mut next = s.clone();
        match action {
            SearchAction::EmitDoc(sid) => {
                let i = usize::from(sid);
                let seq = next.next_seq[i];
                next.next_seq[i] += 1;
                // Only non-dream non-deleted streams emit to search_hot.
                if !next.deleted[i] && next.dream_phase[i] != 1 {
                    let key = DocKey { sid, seq };
                    next.search_hot.insert(key, seq + 1);
                    next.expected_visible.insert(key);
                }
            }
            SearchAction::EnterDream(sid) => {
                let i = usize::from(sid);
                next.dream_phase[i] = 1;
                if next.next_seq[i] > 0 {
                    let upto = next.next_seq[i] - 1;
                    next.dead_upto[i] = Some(next.dead_upto[i].map_or(upto, |prev| prev.max(upto)));
                    next.tombstone_gen += 1;
                    let g = next.tombstone_gen;
                    next.search_hot.retain(|k, _| !(k.sid == sid && k.seq <= upto));
                    for seq in 0..=upto {
                        let k = DocKey { sid, seq };
                        next.tombstones.insert(k, g);
                        next.expected_visible.remove(&k);
                    }
                }
            }
            SearchAction::UnlinkDream(sid) => {
                let i = usize::from(sid);
                // Leaving session_dream preserves `index_dead_upto[sid]` (never resurrects suppressed docs).
                next.dream_phase[i] = 2;
            }
            SearchAction::DeleteStream(sid) => {
                let i = usize::from(sid);
                next.deleted[i] = true;
                next.dead_upto[i] = Some(u8::MAX);
                next.tombstone_gen += 1;
                let g = next.tombstone_gen;
                next.search_hot.retain(|k, _| k.sid != sid);
                for seq in 0..next.next_seq[i] {
                    let k = DocKey { sid, seq };
                    next.tombstones.insert(k, g);
                    next.expected_visible.remove(&k);
                }
            }
            SearchAction::StartFlush(w) => {
                let wi = usize::from(w);
                if next.workers[1 - wi].is_some() {
                    next.race_used = true;
                }
                next.flush_lease_gen += 1;
                next.workers[wi] = Some(FlushWorker {
                    lease_gen: next.flush_lease_gen,
                    expected_hot_seq: next.flushed_hot_seq,
                    docs: next.search_hot.clone(),
                    max_tomb_gen_seen: next.tombstone_gen,
                });
            }
            SearchAction::FinishFlushPublish(w) => {
                let wi = usize::from(w);
                let worker = next.workers[wi].take()?;
                // CAS check: stale worker (`lease_gen < flush_lease_gen` or stale `flushed_hot_seq`)
                // MUST be rejected with zero mutations to `published_base`, `search_hot`, or `tombstones`!
                if worker.lease_gen < next.flush_lease_gen
                    || worker.expected_hot_seq != next.flushed_hot_seq
                {
                    next.saw_stale_flush_reject = true;
                    return Some(next);
                }
                next.flushed_hot_seq += 1;

                // Apply snapped hot docs unless suppressed by a tombstone or dead_upto!
                for (k, v) in worker.docs {
                    let sid = usize::from(k.sid);
                    let dead = next.deleted[sid]
                        || next.dead_upto[sid].is_some_and(|u| k.seq <= u);
                    if !dead && !next.tombstones.contains_key(&k) {
                        next.published_base.insert(k, v);
                    }
                    // Delete ONLY unchanged `(key, ver)` from `search_hot`.
                    if next.search_hot.get(&k) == Some(&v) {
                        next.search_hot.remove(&k);
                    }
                }

                // Inspect `published_base` BEFORE removing tombstoned docs (`del_gen <= max_tomb_gen_seen`).
                let base_had_tombstoned = next.published_base.keys().any(|k| {
                    next.tombstones
                        .get(k)
                        .is_some_and(|&g| g <= worker.max_tomb_gen_seen)
                });
                if base_had_tombstoned {
                    next.saw_base_tombstone_cleanup = true;
                }

                // Apply all tombstones <= max_tomb_gen_seen against `published_base`.
                for (k, &del_gen) in &next.tombstones {
                    if del_gen <= worker.max_tomb_gen_seen {
                        next.published_base.remove(k);
                    }
                }
                next.last_applied_tomb_gen =
                    next.last_applied_tomb_gen.max(worker.max_tomb_gen_seen);

                // Purge ONLY tombstones with del_gen <= safe_cutoff!
                // Safe cutoff MUST NOT exceed `max_tomb_gen_seen` (what was applied to base)
                // OR an active reader's `built_gen`.
                let safe_cutoff = match &next.reader_snapshot {
                    Some((held, _)) => worker.max_tomb_gen_seen.min(*held),
                    None => worker.max_tomb_gen_seen,
                };
                if safe_cutoff > worker.max_tomb_gen_seen {
                    next.premature_tombstone_purge = true;
                }
                let post_base_or_reader_dead = next.published_base.keys().any(|k| {
                    let i = usize::from(k.sid);
                    let is_dead = next.dead_upto[i].is_some_and(|u| k.seq <= u) || next.deleted[i];
                    is_dead
                        && next
                            .tombstones
                            .get(k)
                            .is_some_and(|&g| g <= safe_cutoff)
                }) || next.reader_snapshot.as_ref().is_some_and(|(held, base)| {
                    base.keys().any(|k| {
                        next.tombstones
                            .get(k)
                            .is_some_and(|&g| g <= safe_cutoff && g > *held)
                    })
                });
                if post_base_or_reader_dead {
                    next.premature_tombstone_purge = true;
                }
                next.tombstones.retain(|_, &mut g| g > safe_cutoff);
            }
            SearchAction::AcquireReaderLease => {
                next.lease_phase = 1;
                next.reader_snapshot =
                    Some((next.last_applied_tomb_gen, next.published_base.clone()));
            }
            SearchAction::ReleaseReaderLease => {
                next.lease_phase = 2;
                next.reader_snapshot = None;
            }
        }
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("zero_duplicate_dockeys", |_, s: &Self::State| {
                let vis = Self::query_visible(s);
                let dedup: BTreeSet<DocKey> = vis.iter().copied().collect();
                vis.len() == dedup.len()
            }),
            Property::always("zero_leaked_suppressed_or_deleted_docs", |_, s: &Self::State| {
                Self::query_visible(s).into_iter().all(|k| {
                    let i = usize::from(k.sid);
                    !s.deleted[i]
                        && s.dream_phase[i] != 1
                        && !s.dead_upto[i].is_some_and(|u| k.seq <= u)
                })
            }),
            Property::always("active_reader_snapshot_never_resurrects_dead_docs", |_, s: &Self::State| {
                let Some((_, base)) = &s.reader_snapshot else {
                    return true;
                };
                base.keys().all(|k| {
                    let i = usize::from(k.sid);
                    let suppressed = s.deleted[i]
                        || s.dream_phase[i] == 1
                        || s.dead_upto[i].is_some_and(|u| k.seq <= u);
                    !suppressed || s.tombstones.contains_key(k)
                })
            }),
            Property::always("zero_premature_tombstone_purge", |_, s: &Self::State| {
                !s.premature_tombstone_purge
            }),
            Property::sometimes("stale_flush_lease_rejected", |_, s: &Self::State| {
                s.saw_stale_flush_reject
            }),
            Property::sometimes("published_base_tombstones_cleaned_before_purge", |_, s: &Self::State| {
                s.saw_base_tombstone_cleanup
            }),
            Property::eventually("converges_to_exact_expected_visible", |_, s: &Self::State| {
                !Self::flush_needed(s)
                    && s.workers[0].is_none()
                    && s.workers[1].is_none()
                    && Self::query_visible(s).into_iter().collect::<BTreeSet<_>>() == s.expected_visible
            }),
        ]
    }
}

// ============================================================================
// Model 3: (seal-safe ReadPin Pass 1/Pass 2 <-> concurrent seal / grace DELETE / sweep_gc)
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum TailStorageMode {
    InlineOnly,
    LargeInlineGt512k,
    StagedObject,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum ObjRef {
    StagedTail = 0,
    SealedSeg = 1,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct PinnedSnapshot {
    deadline_tick: u8,
    uses_inline_buffer: bool,
    uses_staged: bool,
    pinned_sealed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum ReadOutcome {
    OkFullLines,
    Err404Deleted,
    Err503Unavailable,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ReadPinModelState {
    mode: TailStorageMode,
    now_tick: u8,
    sealed: bool,
    deleted: bool,
    /// Whether unsealed SQLite `tail_chunks` rows still exist (`seal` deletes them immediately).
    tail_rows_present: bool,
    /// Object existence flags: [StagedTail, SealedSeg].
    obj_exists: [bool; 2],
    /// Retired object delete_after ticks (`None` = not retired/deleted).
    retired_at: [Option<u8>; 2],
    /// Bounds concurrent post-seal staged eviction to keep model finite.
    staged_evict_used: bool,
    /// ReadPin Pass 1 snapshot (`None` before pin acquired).
    pin: Option<PinnedSnapshot>,
    /// Final Pass 2 outcome.
    outcome: Option<ReadOutcome>,
    /// Recorded tick when pin resolved.
    resolved_within_deadline: Option<bool>,
    /// Non-vacuity witness: Pass 2 fell back to sealed `.pjl` within deadline.
    exercised_sealed_fallback_within_deadline: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum ReadPinAction {
    AcquirePin,
    ConcurrentSeal,
    ConcurrentDelete,
    EvictStagedAfterSeal,
    SweepDueRetired,
    ResolvePin,
    Tick,
}

struct ReadPinSealDeleteModel {
    mode: TailStorageMode,
    max_tick: u8,
}

impl ReadPinSealDeleteModel {
    fn has_due_retired(s: &ReadPinModelState) -> bool {
        (0..2).any(|i| s.obj_exists[i] && s.retired_at[i].is_some_and(|t| t <= s.now_tick))
    }
}

impl Model for ReadPinSealDeleteModel {
    type State = ReadPinModelState;
    type Action = ReadPinAction;

    fn init_states(&self) -> Vec<Self::State> {
        vec![ReadPinModelState {
            mode: self.mode,
            now_tick: 0,
            sealed: false,
            deleted: false,
            tail_rows_present: true,
            obj_exists: [self.mode == TailStorageMode::StagedObject, false],
            retired_at: [None, None],
            staged_evict_used: false,
            pin: None,
            outcome: None,
            resolved_within_deadline: None,
            exercised_sealed_fallback_within_deadline: false,
        }]
    }

    fn actions(&self, s: &Self::State, actions: &mut Vec<Self::Action>) {
        if s.pin.is_none() && s.outcome.is_none() {
            actions.push(ReadPinAction::AcquirePin);
        }
        if !s.sealed && !s.deleted {
            actions.push(ReadPinAction::ConcurrentSeal);
        }
        if !s.deleted {
            actions.push(ReadPinAction::ConcurrentDelete);
        }
        if s.sealed
            && s.obj_exists[ObjRef::StagedTail as usize]
            && !s.staged_evict_used
        {
            actions.push(ReadPinAction::EvictStagedAfterSeal);
        }
        if Self::has_due_retired(s) {
            actions.push(ReadPinAction::SweepDueRetired);
        }
        if s.pin.is_some() && s.outcome.is_none() {
            actions.push(ReadPinAction::ResolvePin);
        }
        if s.now_tick < self.max_tick {
            actions.push(ReadPinAction::Tick);
        }
    }

    fn next_state(&self, s: &Self::State, action: Self::Action) -> Option<Self::State> {
        let mut next = s.clone();
        match action {
            ReadPinAction::AcquirePin => {
                if next.deleted {
                    next.outcome = Some(ReadOutcome::Err404Deleted);
                    next.resolved_within_deadline = Some(true);
                } else {
                    next.pin = Some(PinnedSnapshot {
                        // 10-minute Pin TTL mapped to +2 ticks (< +3 ticks 15-minute GC grace window).
                        deadline_tick: next.now_tick + 2,
                        uses_inline_buffer: !next.sealed && next.mode == TailStorageMode::InlineOnly,
                        uses_staged: !next.sealed && next.mode == TailStorageMode::StagedObject,
                        pinned_sealed: next.sealed,
                    });
                }
            }
            ReadPinAction::ConcurrentSeal => {
                next.sealed = true;
                next.tail_rows_present = false;
                next.obj_exists[ObjRef::SealedSeg as usize] = true;
                if next.obj_exists[ObjRef::StagedTail as usize] {
                    // `seal` retires staged object at now + 15m (+3 ticks).
                    next.retired_at[ObjRef::StagedTail as usize] = Some(next.now_tick + 3);
                }
            }
            ReadPinAction::ConcurrentDelete => {
                next.deleted = true;
                next.tail_rows_present = false;
                let grace_at = next.now_tick + 3;
                for i in 0..2 {
                    if next.obj_exists[i] {
                        let existing = next.retired_at[i];
                        next.retired_at[i] = Some(existing.map_or(grace_at, |old| old.min(grace_at)));
                    }
                }
            }
            ReadPinAction::EvictStagedAfterSeal => {
                next.staged_evict_used = true;
                next.obj_exists[ObjRef::StagedTail as usize] = false;
                next.retired_at[ObjRef::StagedTail as usize] = None;
            }
            ReadPinAction::SweepDueRetired => {
                for i in 0..2 {
                    if next.obj_exists[i] && next.retired_at[i].is_some_and(|t| t <= next.now_tick) {
                        next.obj_exists[i] = false;
                        next.retired_at[i] = None;
                    }
                }
            }
            ReadPinAction::ResolvePin => {
                let pin = next.pin.clone()?;
                let within_deadline = next.now_tick <= pin.deadline_tick;
                next.resolved_within_deadline = Some(within_deadline);
                if !within_deadline {
                    next.outcome = Some(ReadOutcome::Err503Unavailable);
                } else if pin.pinned_sealed {
                    if next.obj_exists[ObjRef::SealedSeg as usize] {
                        next.outcome = Some(ReadOutcome::OkFullLines);
                    } else if next.deleted {
                        next.outcome = Some(ReadOutcome::Err404Deleted);
                    } else {
                        next.outcome = Some(ReadOutcome::Err503Unavailable);
                    }
                } else if pin.uses_inline_buffer {
                    // Inline tail < 512 KiB was captured directly in Pass 1!
                    next.outcome = Some(ReadOutcome::OkFullLines);
                } else if pin.uses_staged {
                    if next.obj_exists[ObjRef::StagedTail as usize] {
                        next.outcome = Some(ReadOutcome::OkFullLines);
                    } else if next.deleted {
                        next.outcome = Some(ReadOutcome::Err404Deleted);
                    } else if next.sealed && next.obj_exists[ObjRef::SealedSeg as usize] {
                        // Fallback to sealed `.pjl` segment when staged chunk is missing after concurrent `seal`!
                        next.exercised_sealed_fallback_within_deadline = true;
                        next.outcome = Some(ReadOutcome::OkFullLines);
                    } else {
                        next.outcome = Some(ReadOutcome::Err503Unavailable);
                    }
                } else {
                    // LargeInlineGt512k: Pass 2 queries SQLite `tail_chunks` OR falls back to sealed `.pjl`!
                    if next.tail_rows_present {
                        next.outcome = Some(ReadOutcome::OkFullLines);
                    } else if next.deleted {
                        next.outcome = Some(ReadOutcome::Err404Deleted);
                    } else if next.sealed && next.obj_exists[ObjRef::SealedSeg as usize] {
                        next.exercised_sealed_fallback_within_deadline = true;
                        next.outcome = Some(ReadOutcome::OkFullLines);
                    } else {
                        next.outcome = Some(ReadOutcome::Err503Unavailable);
                    }
                }
            }
            ReadPinAction::Tick => {
                next.now_tick += 1;
            }
        }
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        let mut props = vec![
            Property::always("within_deadline_non_deleted_never_503", |_, s: &Self::State| {
                !(s.outcome == Some(ReadOutcome::Err503Unavailable)
                    && !s.deleted
                    && s.resolved_within_deadline == Some(true))
            }),
            Property::always("404_only_when_deleted", |_, s: &Self::State| {
                !(s.outcome == Some(ReadOutcome::Err404Deleted) && !s.deleted)
            }),
            Property::always("sealed_after_grace_only_if_deleted_or_segment_exists", |_, s: &Self::State| {
                if s.sealed && !s.deleted {
                    s.obj_exists[ObjRef::SealedSeg as usize]
                } else {
                    true
                }
            }),
            Property::eventually("all_pins_and_sweeps_resolve", |m: &Self, s: &Self::State| {
                s.now_tick == m.max_tick && s.outcome.is_some() && !Self::has_due_retired(s)
            }),
        ];
        if self.mode != TailStorageMode::InlineOnly {
            props.push(Property::sometimes(
                "within_deadline_concurrent_seal_fallback_exercised",
                |_, s: &Self::State| s.exercised_sealed_fallback_within_deadline,
            ));
        }
        props
    }
}

#[test]
fn suite1_model1_gc_intent_lifecycle_exhaustive() {
    GcIntentLifecycleModel {
        max_objects: 2,
        max_tick: 4,
    }
    .checker()
    .threads(4)
    .spawn_bfs()
    .join()
    .assert_properties();
}

#[test]
fn suite1_model2_search_flush_dream_exhaustive() {
    SearchFlushDreamModel {
        max_seq_per_stream: 2,
    }
    .checker()
    .threads(4)
    .spawn_bfs()
    .join()
    .assert_properties();
}

#[test]
fn suite1_model3_read_pin_seal_delete_inline_and_staged_exhaustive() {
    for mode in [
        TailStorageMode::InlineOnly,
        TailStorageMode::LargeInlineGt512k,
        TailStorageMode::StagedObject,
    ] {
        ReadPinSealDeleteModel { mode, max_tick: 6 }
            .checker()
            .threads(4)
            .spawn_bfs()
            .join()
            .assert_properties();
    }
}
