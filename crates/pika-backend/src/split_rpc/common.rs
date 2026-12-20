//! Shared zero-I/O `NoObjects` adapter and internal RPC helpers.

use pika_core::traits::{MultipartUploadedPart, ObjResult, ObjectListPage, Objects, ObjectsError};
use pika_core::util::base64_decode;
use pika_core::{CoreError, CoreResult};
use serde::Serialize;

use super::DO_MAX_PLAN_RPC_BYTES;

pub(super) fn decode_b64_bytes(b64: &str, err_msg: &str) -> CoreResult<Vec<u8>> {
    base64_decode(b64).ok_or_else(|| CoreError::BadRequest(err_msg.into()))
}

pub(super) fn downcast_core_err(err: anyhow::Error) -> CoreError {
    err.downcast::<CoreError>().unwrap_or_else(CoreError::Internal)
}

#[derive(Default)]
struct CountingWriter(usize);

impl std::io::Write for CountingWriter {
    #[inline]
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        Ok(buf.len())
    }

    #[inline]
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Computes exact serialized JSON byte length in O(1) RAM without allocating a buffer.
pub(crate) fn json_serialized_len<T: Serialize>(val: &T) -> usize {
    let mut cw = CountingWriter(0);
    let _ = serde_json::to_writer(&mut cw, val);
    cw.0
}

#[allow(dead_code)]
pub(super) fn exceeds_plan_rpc_cap<T: Serialize>(resp: &T) -> bool {
    json_serialized_len(resp) > DO_MAX_PLAN_RPC_BYTES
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

    async fn get_stream<F>(&self, _key: &str, _on_chunk: &mut F) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> anyhow::Result<()> + pika_core::traits::MaybeSend,
    {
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
