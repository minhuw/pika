#[cfg(target_arch = "wasm32")]
mod wasm_impl {
    use anyhow::{Result, anyhow};
    use futures_util::StreamExt;
    use pika_core::traits::{
        MAX_DELETE_BATCH_KEYS, MultipartUploadedPart, ObjectListPage, Objects,
        validate_multipart_part_sizes,
    };
    use pika_core::{ObjResult, ObjectsError};
    use worker::{Bucket, Range, UploadedPart};

    use crate::platform::Semaphore;

    pub const MAX_JS_SAFE_INT: u64 = 9_007_199_254_740_991;
    pub const MAX_R2_MULTIPART_PARTS: usize = 10_000;
    pub const MAX_R2_LIST_LIMIT: usize = 1_000;

    #[derive(Clone)]
    pub struct R2Objects {
        bucket: Bucket,
        r2_sem: Semaphore,
    }

    impl R2Objects {
        pub fn new(bucket: Bucket, r2_sem: Semaphore) -> Self {
            Self { bucket, r2_sem }
        }
    }

    fn map_worker_err(op: &str, key: &str, err: worker::Error) -> ObjectsError {
        let msg = err.to_string();
        let lower = msg.to_ascii_lowercase();
        if lower.contains("nosuchkey")
            || lower.contains("nosuchupload")
            || lower.contains("not found")
            || lower.contains("404")
            || lower.contains("10007")
            || lower.contains("10024")
            || lower.contains("10040")
        {
            ObjectsError::NotFound(format!("{op}({key}): {msg}"))
        } else if lower.contains("preconditionfailed")
            || lower.contains("conflict")
            || lower.contains("409")
            || lower.contains("412")
        {
            ObjectsError::Conflict(format!("{op}({key}): {msg}"))
        } else if lower.contains("invalidrange")
            || lower.contains("invalidargument")
            || lower.contains("invalidpart")
            || lower.contains("entitytoosmall")
            || lower.contains("400")
            || lower.contains("416")
        {
            ObjectsError::InvalidInput(format!("{op}({key}): {msg}"))
        } else {
            ObjectsError::Transient(anyhow!("{op}({key}): {msg}"))
        }
    }

    impl Objects for R2Objects {
        async fn head_size(&self, key: &str) -> ObjResult<u64> {
            let _permit = self.r2_sem.acquire().await;
            let obj = self
                .bucket
                .head(key)
                .await
                .map_err(|e| map_worker_err("head", key, e))?;
            match obj {
                Some(meta) => Ok(meta.size()),
                None => Err(ObjectsError::NotFound(key.to_owned())),
            }
        }

        async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
            let _permit = self.r2_sem.acquire().await;
            let res = self
                .bucket
                .put(key, data)
                .execute()
                .await
                .map_err(|e| map_worker_err("put", key, e))?;
            match res {
                Some(_) => Ok(()),
                None => Err(ObjectsError::Conflict(format!(
                    "put({key}) rejected by precondition"
                ))),
            }
        }

        async fn create_multipart(&self, key: &str) -> ObjResult<String> {
            let _permit = self.r2_sem.acquire().await;
            let upload = self
                .bucket
                .create_multipart_upload(key)
                .execute()
                .await
                .map_err(|e| map_worker_err("create_multipart_upload", key, e))?;
            Ok(upload.upload_id().await)
        }

        async fn upload_multipart_part(
            &self,
            key: &str,
            upload_id: &str,
            part_number: u16,
            data: &[u8],
        ) -> ObjResult<MultipartUploadedPart> {
            let _permit = self.r2_sem.acquire().await;
            let upload = self
                .bucket
                .resume_multipart_upload(key, upload_id)
                .map_err(|e| map_worker_err("resume_multipart_upload", key, e))?;
            let uploaded = upload
                .upload_part(part_number, data.to_vec())
                .await
                .map_err(|e| map_worker_err("upload_part", key, e))?;
            Ok(MultipartUploadedPart {
                part_number: uploaded.part_number(),
                etag: uploaded.etag(),
                size: data.len(),
            })
        }

        async fn complete_multipart(
            &self,
            key: &str,
            upload_id: &str,
            parts: &[MultipartUploadedPart],
        ) -> ObjResult<()> {
            let sizes: Vec<usize> = parts.iter().map(|p| p.size).collect();
            validate_multipart_part_sizes(&sizes)?;
            if parts.len() > MAX_R2_MULTIPART_PARTS {
                return Err(ObjectsError::InvalidInput(format!(
                    "multipart upload part count {} exceeds R2 limit ({MAX_R2_MULTIPART_PARTS})",
                    parts.len()
                )));
            }
            let _permit = self.r2_sem.acquire().await;
            let upload = self
                .bucket
                .resume_multipart_upload(key, upload_id)
                .map_err(|e| map_worker_err("resume_multipart_upload", key, e))?;
            let worker_parts: Vec<UploadedPart> = parts
                .iter()
                .map(|p| UploadedPart::new(p.part_number, p.etag.clone()))
                .collect();
            upload
                .complete(worker_parts)
                .await
                .map_err(|e| map_worker_err("complete_multipart_upload", key, e))?;
            Ok(())
        }

        async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
            let _permit = self.r2_sem.acquire().await;
            let upload = self
                .bucket
                .resume_multipart_upload(key, upload_id)
                .map_err(|e| map_worker_err("resume_multipart_upload", key, e))?;
            upload
                .abort()
                .await
                .map_err(|e| map_worker_err("abort_multipart", key, e))
        }

        async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
            if start > end_exclusive {
                return Err(ObjectsError::InvalidInput(format!(
                    "invalid range {start}..{end_exclusive} for {key}"
                )));
            }
            if start == end_exclusive {
                let sz = self.head_size(key).await?;
                if start > sz {
                    return Err(ObjectsError::InvalidInput(format!(
                        "range start {start} > object size {sz} for {key}"
                    )));
                }
                return Ok(Vec::new());
            }
            let length = end_exclusive - start;
            if start > MAX_JS_SAFE_INT || length > MAX_JS_SAFE_INT {
                return Err(ObjectsError::InvalidInput(format!(
                    "range {start}..{end_exclusive} exceeds JS MAX_SAFE_INTEGER for {key}"
                )));
            }

            let _permit = self.r2_sem.acquire().await;
            let obj = self
                .bucket
                .get(key)
                .range(Range::OffsetWithLength {
                    offset: start,
                    length,
                })
                .execute()
                .await
                .map_err(|e| map_worker_err("get_range", key, e))?
                .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
            let actual_len = length.min(obj.size().saturating_sub(start));
            let cap = usize::try_from(actual_len).map_err(|_| {
                ObjectsError::InvalidInput(format!(
                    "range length {actual_len} exceeds usize for {key}"
                ))
            })?;
            let body = obj
                .body()
                .ok_or_else(|| ObjectsError::NotFound(format!("missing R2 body for {key}")))?;
            let mut stream = body
                .stream()
                .map_err(|e| map_worker_err("get_range_stream", key, e))?;
            let mut out = Vec::new();
            out.try_reserve_exact(cap).map_err(|e| {
                ObjectsError::Transient(anyhow!(
                    "get_range({key}) reserve {cap} bytes failed: {e}"
                ))
            })?;
            while let Some(chunk_res) = stream.next().await {
                let chunk = chunk_res.map_err(|e| map_worker_err("get_range_chunk", key, e))?;
                out.extend_from_slice(&chunk);
            }
            Ok(out)
        }

        async fn get_range_stream<F>(
            &self,
            key: &str,
            start: u64,
            end_exclusive: u64,
            on_chunk: &mut F,
        ) -> ObjResult<()>
        where
            F: FnMut(&[u8]) -> Result<()> + pika_core::traits::MaybeSend,
        {
            if start > end_exclusive {
                return Err(ObjectsError::InvalidInput(format!(
                    "invalid range {start}..{end_exclusive} for {key}"
                )));
            }
            if start == end_exclusive {
                let sz = self.head_size(key).await?;
                if start > sz {
                    return Err(ObjectsError::InvalidInput(format!(
                        "range start {start} > object size {sz} for {key}"
                    )));
                }
                return Ok(());
            }
            let length = end_exclusive - start;
            if start > MAX_JS_SAFE_INT || length > MAX_JS_SAFE_INT {
                return Err(ObjectsError::InvalidInput(format!(
                    "range {start}..{end_exclusive} exceeds JS MAX_SAFE_INTEGER for {key}"
                )));
            }

            let _permit = self.r2_sem.acquire().await;
            let obj = self
                .bucket
                .get(key)
                .range(Range::OffsetWithLength {
                    offset: start,
                    length,
                })
                .execute()
                .await
                .map_err(|e| map_worker_err("get_range_stream", key, e))?
                .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
            let body = obj
                .body()
                .ok_or_else(|| ObjectsError::NotFound(format!("missing R2 body for {key}")))?;
            let mut stream = body
                .stream()
                .map_err(|e| map_worker_err("get_range_stream_open", key, e))?;
            while let Some(chunk_res) = stream.next().await {
                let chunk =
                    chunk_res.map_err(|e| map_worker_err("get_range_stream_chunk", key, e))?;
                if !chunk.is_empty() {
                    on_chunk(&chunk).map_err(ObjectsError::Transient)?;
                }
            }
            Ok(())
        }

        async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
        where
            F: FnMut(&[u8]) -> Result<()> + pika_core::traits::MaybeSend,
        {
            let _permit = self.r2_sem.acquire().await;
            let obj = self
                .bucket
                .get(key)
                .execute()
                .await
                .map_err(|e| map_worker_err("get_stream", key, e))?
                .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
            let body = obj
                .body()
                .ok_or_else(|| ObjectsError::NotFound(format!("missing R2 body for {key}")))?;
            let mut stream = body
                .stream()
                .map_err(|e| map_worker_err("get_stream_open", key, e))?;
            while let Some(chunk_res) = stream.next().await {
                let chunk = chunk_res.map_err(|e| map_worker_err("get_stream_chunk", key, e))?;
                on_chunk(&chunk).map_err(ObjectsError::Transient)?;
            }
            Ok(())
        }

        async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
            if keys.is_empty() {
                return Ok(());
            }
            if keys.len() > MAX_DELETE_BATCH_KEYS {
                return Err(ObjectsError::InvalidInput(format!(
                    "delete_batch key count {} exceeds MAX_DELETE_BATCH_KEYS ({MAX_DELETE_BATCH_KEYS})",
                    keys.len()
                )));
            }
            let _permit = self.r2_sem.acquire().await;
            let refs: Vec<&str> = keys.iter().map(String::as_str).collect();
            self.bucket
                .delete_multiple(refs)
                .await
                .map_err(|e| map_worker_err("delete_batch", &keys[0], e))
        }

        async fn list_page(
            &self,
            prefix: &str,
            cursor: Option<&str>,
            limit: usize,
        ) -> ObjResult<ObjectListPage> {
            if limit == 0 {
                return Ok(ObjectListPage {
                    keys: Vec::new(),
                    next_cursor: None,
                });
            }
            let limit_u32 = u32::try_from(limit.min(MAX_R2_LIST_LIMIT)).unwrap_or(1000);
            let _permit = self.r2_sem.acquire().await;
            let mut req = self.bucket.list().prefix(prefix).limit(limit_u32);
            if let Some(c) = cursor {
                req = req.cursor(c);
            }
            let listed = req
                .execute()
                .await
                .map_err(|e| map_worker_err("list_page", prefix, e))?;
            let keys = listed.objects().into_iter().map(|o| o.key()).collect();
            let next_cursor = if listed.truncated() {
                listed.cursor()
            } else {
                None
            };
            Ok(ObjectListPage { keys, next_cursor })
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use wasm_impl::{MAX_JS_SAFE_INT, MAX_R2_LIST_LIMIT, MAX_R2_MULTIPART_PARTS, R2Objects};
