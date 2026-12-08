//! Shared zero-I/O `NoObjects` adapter, cross-domain wire DTOs, intent store, and internal helpers.

use std::cell::RefCell;
use std::collections::BTreeMap;

use pika_core::catalog::{ObjectIntentRow, SegmentRow, StreamRow, TailChunkRow};
use pika_core::traits::{
    MultipartUploadedPart, ObjResult, ObjectListPage, Objects, ObjectsError, SqlRow, SqlVal,
};
use pika_core::util::{base64_decode, base64url_encode};
use pika_core::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};

use super::DO_MAX_PLAN_RPC_BYTES;

macro_rules! impl_bi_from {
    ($a:ty, $b:ty { $($field:ident),* $(,)? }) => {
        impl From<$a> for $b {
            fn from(v: $a) -> Self {
                Self { $($field: v.$field),* }
            }
        }
        impl From<$b> for $a {
            fn from(v: $b) -> Self {
                Self { $($field: v.$field),* }
            }
        }
    };
}
pub(super) use impl_bi_from;

macro_rules! impl_in_memory_meta {
    ($Meta:ident => $Tx:ident) => {
        impl pika_core::traits::Meta for $Meta {
            fn read<F, R>(&self, f: F) -> anyhow::Result<R>
            where
                F: FnOnce(&dyn pika_core::traits::MetaRead) -> anyhow::Result<R>,
            {
                f(self)
            }

            fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
            where
                F: FnOnce(&mut dyn pika_core::traits::MetaTx) -> anyhow::Result<R>,
            {
                let mut tx = $Tx { parent: self };
                f(&mut tx)
            }
        }

        struct $Tx<'a> {
            parent: &'a $Meta,
        }

        impl pika_core::traits::MetaRead for $Tx<'_> {
            fn query(
                &self,
                sql: &str,
                params: &[pika_core::traits::SqlVal],
            ) -> anyhow::Result<Vec<pika_core::traits::SqlRow>> {
                self.parent.query(sql, params)
            }

            fn query_opt(
                &self,
                sql: &str,
                params: &[pika_core::traits::SqlVal],
            ) -> anyhow::Result<Option<pika_core::traits::SqlRow>> {
                self.parent.query_opt(sql, params)
            }
        }
    };
}
pub(super) use impl_in_memory_meta;

pub(super) fn decode_b64_bytes(b64: &str, err_msg: &str) -> CoreResult<Vec<u8>> {
    base64_decode(b64).ok_or_else(|| CoreError::BadRequest(err_msg.into()))
}

pub(super) fn decode_b64_array<const N: usize>(
    b64: &str,
    err_b64: &str,
    err_len: &str,
) -> CoreResult<[u8; N]> {
    decode_b64_bytes(b64, err_b64)?
        .try_into()
        .map_err(|_| CoreError::BadRequest(err_len.into()))
}

pub(super) fn downcast_core_err(err: anyhow::Error) -> CoreError {
    err.downcast::<CoreError>().unwrap_or_else(CoreError::Internal)
}

pub(super) fn exceeds_plan_rpc_cap<T: Serialize>(resp: &T) -> bool {
    serde_json::to_vec(resp).map(|v| v.len()).unwrap_or(0) > DO_MAX_PLAN_RPC_BYTES
}

/// Zero-I/O `Objects` implementation held by `PikaDO` so the Durable Object can NEVER perform R2 I/O.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoObjects;

impl NoObjects {
    fn forbidden(op: &str) -> ObjectsError {
        ObjectsError::InvalidInput(format!("r2_forbidden_in_do:{op}"))
    }
}

impl Objects for NoObjects {
    async fn head_size(&self, _key: &str) -> ObjResult<u64> {
        Err(Self::forbidden("head_size"))
    }

    async fn put(&self, _key: &str, _data: Vec<u8>) -> ObjResult<()> {
        Err(Self::forbidden("put"))
    }

    async fn put_multipart<I>(&self, _key: &str, _parts: I) -> ObjResult<()>
    where
        I: IntoIterator<Item = Vec<u8>>,
    {
        Err(Self::forbidden("put_multipart"))
    }

    async fn create_multipart(&self, _key: &str) -> ObjResult<String> {
        Err(Self::forbidden("create_multipart"))
    }

    async fn upload_multipart_part(
        &self,
        _key: &str,
        _upload_id: &str,
        _part_number: u16,
        _data: &[u8],
    ) -> ObjResult<MultipartUploadedPart> {
        Err(Self::forbidden("upload_multipart_part"))
    }

    async fn complete_multipart(
        &self,
        _key: &str,
        _upload_id: &str,
        _parts: &[MultipartUploadedPart],
    ) -> ObjResult<()> {
        Err(Self::forbidden("complete_multipart"))
    }

    async fn abort_multipart(&self, _key: &str, _upload_id: &str) -> ObjResult<()> {
        Err(Self::forbidden("abort_multipart"))
    }

    async fn get_range(&self, _key: &str, _start: u64, _end_exclusive: u64) -> ObjResult<Vec<u8>> {
        Err(Self::forbidden("get_range"))
    }

    async fn get_stream(
        &self,
        _key: &str,
        _on_chunk: &mut impl FnMut(&[u8]) -> anyhow::Result<()>,
    ) -> ObjResult<()> {
        Err(Self::forbidden("get_stream"))
    }

    async fn delete_batch(&self, _keys: &[String]) -> ObjResult<()> {
        Err(Self::forbidden("delete_batch"))
    }

    async fn list_page(
        &self,
        _prefix: &str,
        _cursor: Option<&str>,
        _limit: usize,
    ) -> ObjResult<ObjectListPage> {
        Err(Self::forbidden("list_page"))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectIntentDto {
    pub key: String,
    pub upload_id: Option<String>,
    pub expires_at: i64,
}

impl_bi_from!(ObjectIntentRow, ObjectIntentDto { key, upload_id, expires_at });

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentDto {
    pub stream_id: i64,
    pub start_off: i64,
    pub end_off: i64,
    pub start_seq: i64,
    pub end_seq: i64,
    pub object: String,
    pub sidecar: String,
    pub pjl_bytes: u64,
    pub pdx_bytes: u64,
}

impl_bi_from!(SegmentRow, SegmentDto {
    stream_id, start_off, end_off, start_seq, end_seq, object, sidecar, pjl_bytes, pdx_bytes,
});

impl SegmentDto {
    pub(super) fn to_sql_row(&self) -> SqlRow {
        SqlRow(vec![
            SqlVal::Int(self.stream_id),
            SqlVal::Int(self.start_off),
            SqlVal::Int(self.end_off),
            SqlVal::Int(self.start_seq),
            SqlVal::Int(self.end_seq),
            SqlVal::Text(self.object.clone()),
            SqlVal::Text(self.sidecar.clone()),
            SqlVal::Int(i64::try_from(self.pjl_bytes).unwrap_or(0)),
            SqlVal::Int(i64::try_from(self.pdx_bytes).unwrap_or(0)),
        ])
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailChunkMetaDto {
    pub stream_id: i64,
    pub chunk_seq: i64,
    pub start_off: i64,
    pub end_off: i64,
    pub staged_object: Option<String>,
    pub staged_bytes: u64,
    pub inline_present: bool,
    pub line_index_b64: String,
    #[serde(default)]
    pub facts_b64: String,
}

impl From<TailChunkRow> for TailChunkMetaDto {
    fn from(tc: TailChunkRow) -> Self {
        Self {
            stream_id: tc.stream_id,
            chunk_seq: tc.chunk_seq,
            start_off: tc.start_off,
            end_off: tc.end_off,
            staged_object: tc.staged_object,
            staged_bytes: tc.staged_bytes,
            inline_present: tc.inline_bytes.is_some(),
            line_index_b64: base64url_encode(&tc.line_index),
            facts_b64: base64url_encode(&tc.facts),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamHeadDto {
    pub id: i64,
    pub key: String,
    pub kind: String,
    pub device: String,
    pub length: i64,
    pub sealed_len: i64,
    pub line_count: i64,
    pub sealed_seq: i64,
    pub meta: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fold_b64: Option<String>,
    pub attempt_count: i64,
    pub quarantined_at: Option<i64>,
}

impl StreamHeadDto {
    pub(super) fn to_sql_row(&self, fold_bytes: Option<Vec<u8>>, fold_off: i64) -> SqlRow {
        SqlRow(vec![
            SqlVal::Int(self.id),
            SqlVal::Text(self.key.clone()),
            SqlVal::Text(self.kind.clone()),
            SqlVal::Text(self.device.clone()),
            SqlVal::Int(self.length),
            SqlVal::Int(self.sealed_len),
            SqlVal::Int(self.line_count),
            SqlVal::Int(self.sealed_seq),
            self.meta.clone().into(),
            fold_bytes.into(),
            SqlVal::Int(fold_off),
            SqlVal::Int(self.attempt_count),
            self.quarantined_at.into(),
        ])
    }
}

impl From<StreamRow> for StreamHeadDto {
    fn from(s: StreamRow) -> Self {
        Self {
            id: s.id,
            key: s.key,
            kind: s.kind,
            device: s.device,
            length: s.length,
            sealed_len: s.sealed_len,
            line_count: s.line_count,
            sealed_seq: s.sealed_seq,
            meta: s.meta,
            fold_b64: s.fold.map(|b| base64url_encode(&b)),
            attempt_count: s.attempt_count,
            quarantined_at: s.quarantined_at,
        }
    }
}

#[derive(Default)]
pub(super) struct IntentStore {
    live: RefCell<BTreeMap<String, i64>>,
    captured: RefCell<Vec<ObjectIntentDto>>,
}

impl IntentStore {
    pub(super) fn try_query_count(&self, sql: &str, params: &[SqlVal]) -> Option<SqlRow> {
        if sql.contains("COUNT(*)") && sql.contains("FROM object_intents") {
            Some(self.count_unexpired(params))
        } else {
            None
        }
    }

    pub(super) fn try_execute(&self, sql: &str, params: &[SqlVal]) -> Option<usize> {
        if sql.contains("INTO object_intents") {
            return Some(self.insert_from_params(params));
        }
        if sql.contains("DELETE FROM object_intents") {
            return Some(self.delete_from_params(params));
        }
        None
    }

    pub(super) fn count_unexpired(&self, params: &[SqlVal]) -> SqlRow {
        let now_ms = match params.first() {
            Some(SqlVal::Int(v)) => *v,
            _ => 0,
        };
        let intents = self.live.borrow();
        let cnt = params
            .iter()
            .skip(1)
            .filter(|p| {
                matches!(p, SqlVal::Text(k) if intents.get(k).is_some_and(|exp| *exp > now_ms))
            })
            .count();
        SqlRow(vec![SqlVal::Int(cnt as i64)])
    }

    pub(super) fn insert_from_params(&self, params: &[SqlVal]) -> usize {
        let mut map = self.live.borrow_mut();
        let mut list = self.captured.borrow_mut();
        for chunk in params.as_chunks::<3>().0 {
            if let (SqlVal::Text(key), up_val, SqlVal::Int(exp)) =
                (&chunk[0], &chunk[1], &chunk[2])
            {
                let upload_id = match up_val {
                    SqlVal::Text(s) => Some(s.clone()),
                    _ => None,
                };
                map.insert(key.clone(), *exp);
                list.push(ObjectIntentDto {
                    key: key.clone(),
                    upload_id,
                    expires_at: *exp,
                });
            }
        }
        params.len() / 3
    }

    pub(super) fn delete_from_params(&self, params: &[SqlVal]) -> usize {
        let mut map = self.live.borrow_mut();
        params
            .iter()
            .filter(|p| matches!(p, SqlVal::Text(k) if map.remove(k).is_some()))
            .count()
    }

    pub(super) fn take_captured(&self) -> Vec<ObjectIntentDto> {
        std::mem::take(&mut *self.captured.borrow_mut())
    }
}
