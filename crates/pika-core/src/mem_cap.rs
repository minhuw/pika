//! Pika's bounded-memory policy (`RFC-007` §3.3) layered on the domain-blind
//! `edge_store::mem_cap` primitives (`RFC-009` §3.2 seam 3): isolate role capacities,
//! operation-class byte permits, and [`PikaMemoryPoolExt`], which converts `StoreError` into
//! [`CoreError`] at the `pika-core` boundary.

use std::future::Future;

pub use edge_store::mem_cap::*;

use crate::traits::MaybeSend;
use crate::{CoreError, CoreResult};

// ============================================================================
// RFC-007 §3.3 Pool Capacities & Operation-Class Byte Permits
// ============================================================================

pub const POOL_CAPACITY_PIKA_DO: usize = 16 * 1024 * 1024;
pub const POOL_CAPACITY_EDGE_WORKER: usize = 80 * 1024 * 1024;
pub const POOL_CAPACITY_QUEUE_WORKER: usize = 80 * 1024 * 1024;

// PikaDO operation permits
pub const PERMIT_DO_CONTROL_RPC: usize = 512 * 1024;
pub const PERMIT_DO_WS_MSG: usize = 512 * 1024;
pub const PERMIT_DO_COMMIT_BATCH: usize = 8 * 1024 * 1024;
pub const PERMIT_DO_ALARM_ENQUEUE: usize = 1024 * 1024;

// EdgeWorker operation permits
pub const PERMIT_EDGE_SMALL_API: usize = 512 * 1024;
pub const PERMIT_EDGE_PAGED_READ: usize = 8 * 1024 * 1024;
pub const PERMIT_EDGE_PUBLIC_TWO_PASS_READ: usize = 16 * 1024 * 1024;
pub const PERMIT_EDGE_SEARCH: usize = 16 * 1024 * 1024;
pub const PERMIT_EDGE_INGEST_PREPARE: usize = 24 * 1024 * 1024;

// QueueWorker operation permits
pub const PERMIT_QUEUE_SEAL_SLICE: usize = 48 * 1024 * 1024;
pub const PERMIT_QUEUE_FLUSH_HOT: usize = 48 * 1024 * 1024;
pub const PERMIT_QUEUE_COMPACT_SPLITS: usize = 64 * 1024 * 1024;
pub const PERMIT_QUEUE_SWEEP_GC: usize = 8 * 1024 * 1024;
pub const PERMIT_QUEUE_REPRICE: usize = 8 * 1024 * 1024;

/// Isolate role determining the [`IsolateMemoryPool`] capacity (`RFC-007` §3.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum IsolateRole {
    PikaDo,
    EdgeWorker,
    QueueWorker,
}

impl IsolateRole {
    #[inline]
    pub const fn capacity_bytes(self) -> usize {
        match self {
            Self::PikaDo => POOL_CAPACITY_PIKA_DO,
            Self::EdgeWorker => POOL_CAPACITY_EDGE_WORKER,
            Self::QueueWorker => POOL_CAPACITY_QUEUE_WORKER,
        }
    }
}

/// Operation class with upfront worst-case byte permit (`RFC-007` §3.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MemOpClass {
    DoControlRpc,
    DoWsMsg,
    DoCommitBatch,
    DoAlarmEnqueue,
    EdgeSmallApi,
    EdgePagedRead,
    EdgePublicTwoPassRead,
    EdgeSearch,
    EdgeIngestPrepare,
    QueueSealSlice,
    QueueFlushHot,
    QueueCompactSplits,
    QueueSweepGc,
    QueueReprice,
}

impl MemOpClass {
    #[inline]
    pub const fn permit_bytes(self) -> usize {
        match self {
            Self::DoControlRpc => PERMIT_DO_CONTROL_RPC,
            Self::DoWsMsg => PERMIT_DO_WS_MSG,
            Self::DoCommitBatch => PERMIT_DO_COMMIT_BATCH,
            Self::DoAlarmEnqueue => PERMIT_DO_ALARM_ENQUEUE,
            Self::EdgeSmallApi => PERMIT_EDGE_SMALL_API,
            Self::EdgePagedRead => PERMIT_EDGE_PAGED_READ,
            Self::EdgePublicTwoPassRead => PERMIT_EDGE_PUBLIC_TWO_PASS_READ,
            Self::EdgeSearch => PERMIT_EDGE_SEARCH,
            Self::EdgeIngestPrepare => PERMIT_EDGE_INGEST_PREPARE,
            Self::QueueSealSlice => PERMIT_QUEUE_SEAL_SLICE,
            Self::QueueFlushHot => PERMIT_QUEUE_FLUSH_HOT,
            Self::QueueCompactSplits => PERMIT_QUEUE_COMPACT_SPLITS,
            Self::QueueSweepGc => PERMIT_QUEUE_SWEEP_GC,
            Self::QueueReprice => PERMIT_QUEUE_REPRICE,
        }
    }
}

/// Role- and operation-class-aware acquisition on [`IsolateMemoryPool`] returning [`CoreResult`].
pub trait PikaMemoryPoolExt {
    /// Builds a pool sized for `role`.
    fn for_role(role: IsolateRole) -> Self
    where
        Self: Sized;

    /// Immediate non-blocking acquisition of `op`'s worst-case permit.
    fn try_acquire_class(&self, op: MemOpClass) -> CoreResult<MemPermit>;

    /// Cancel-safe FIFO acquisition of `op`'s worst-case permit.
    fn acquire_class(&self, op: MemOpClass) -> impl Future<Output = CoreResult<MemPermit>> + MaybeSend;

    /// Acquires `op`'s permit racing caller-provided `timeout_fut` (e.g. a `2 s` Tokio sleep or
    /// Cloudflare `worker::Delay`), failing with [`CoreError::MemPoolBusy`] on timeout.
    fn acquire_class_with_timeout<T: Future + MaybeSend>(
        &self,
        op: MemOpClass,
        timeout_fut: T,
    ) -> impl Future<Output = CoreResult<MemPermit>> + MaybeSend;
}

impl PikaMemoryPoolExt for IsolateMemoryPool {
    fn for_role(role: IsolateRole) -> Self {
        Self::new(role.capacity_bytes())
    }

    fn try_acquire_class(&self, op: MemOpClass) -> CoreResult<MemPermit> {
        self.try_acquire(op.permit_bytes()).map_err(CoreError::from)
    }

    fn acquire_class(&self, op: MemOpClass) -> impl Future<Output = CoreResult<MemPermit>> + MaybeSend {
        let fut = self.acquire(op.permit_bytes());
        async move { fut.await.map_err(CoreError::from) }
    }

    fn acquire_class_with_timeout<T: Future + MaybeSend>(
        &self,
        op: MemOpClass,
        timeout_fut: T,
    ) -> impl Future<Output = CoreResult<MemPermit>> + MaybeSend {
        let pool = self.clone();
        async move {
            pool.acquire_with_timeout(op.permit_bytes(), timeout_fut)
                .await
                .map_err(CoreError::from)
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn role_and_permit_constants_match_rfc007() {
        assert_eq!(IsolateRole::PikaDo.capacity_bytes(), 16 << 20);
        assert_eq!(IsolateRole::EdgeWorker.capacity_bytes(), 80 << 20);
        assert_eq!(IsolateRole::QueueWorker.capacity_bytes(), 80 << 20);
        assert_eq!(MemOpClass::DoControlRpc.permit_bytes(), 512 << 10);
        assert_eq!(MemOpClass::DoWsMsg.permit_bytes(), 512 << 10);
        assert_eq!(MemOpClass::DoCommitBatch.permit_bytes(), 8 << 20);
        assert_eq!(MemOpClass::DoAlarmEnqueue.permit_bytes(), 1 << 20);
        assert_eq!(MemOpClass::EdgeSmallApi.permit_bytes(), 512 << 10);
        assert_eq!(MemOpClass::EdgePagedRead.permit_bytes(), 8 << 20);
        assert_eq!(MemOpClass::EdgePublicTwoPassRead.permit_bytes(), 16 << 20);
        assert_eq!(MemOpClass::EdgeSearch.permit_bytes(), 16 << 20);
        assert_eq!(MemOpClass::EdgeIngestPrepare.permit_bytes(), 24 << 20);
        assert_eq!(MemOpClass::QueueSealSlice.permit_bytes(), 48 << 20);
        assert_eq!(MemOpClass::QueueFlushHot.permit_bytes(), 48 << 20);
        assert_eq!(MemOpClass::QueueCompactSplits.permit_bytes(), 64 << 20);
        assert_eq!(MemOpClass::QueueSweepGc.permit_bytes(), 8 << 20);
        assert_eq!(MemOpClass::QueueReprice.permit_bytes(), 8 << 20);
    }

    #[tokio::test]
    async fn isolate_memory_pool_fifo_shedding_and_cancel_safety() {
        let pool = IsolateMemoryPool::for_role(IsolateRole::EdgeWorker);
        // Acquire 3 x 24 MiB = 72 MiB (8 MiB left).
        let p1 = pool.try_acquire_class(MemOpClass::EdgeIngestPrepare).unwrap();
        let p2 = pool.try_acquire_class(MemOpClass::EdgeIngestPrepare).unwrap();
        let p3 = pool.try_acquire_class(MemOpClass::EdgeIngestPrepare).unwrap();
        assert_eq!(pool.available_bytes(), 8 << 20);

        // 16 MiB search times out cleanly with 503 MemPoolBusy.
        let err = pool
            .acquire_class_with_timeout(
                MemOpClass::EdgeSearch,
                tokio::time::sleep(Duration::from_millis(25)),
            )
            .await
            .err()
            .expect("expected timeout");
        assert_eq!(err.http_status(), 503);
        assert!(matches!(err, CoreError::MemPoolBusy(_)));
        assert_eq!(pool.shed_count(), 1);

        // Queue a 16 MiB waiter, release p1 after 10ms, waiter succeeds.
        let pool_clone = pool.clone();
        let waiter = tokio::spawn(async move {
            pool_clone
                .acquire_class_with_timeout(
                    MemOpClass::EdgeSearch,
                    tokio::time::sleep(Duration::from_secs(2)),
                )
                .await
        });
        tokio::time::sleep(Duration::from_millis(10)).await;
        drop(p1);
        let p4 = waiter.await.unwrap().unwrap();
        assert_eq!(p4.bytes(), 16 << 20);
        drop((p2, p3, p4));
        assert_eq!(pool.available_bytes(), 80 << 20);
    }

    #[tokio::test]
    async fn acquire_class_awaits_capacity() {
        let pool = IsolateMemoryPool::for_role(IsolateRole::PikaDo);
        let p = pool.acquire_class(MemOpClass::DoCommitBatch).await.unwrap();
        assert_eq!(p.bytes(), 8 << 20);
    }
}
