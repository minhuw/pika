//! Local filesystem implementation of `pika_core::traits::Objects`.

use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use pika_core::traits::{
    IdGen, MAX_DELETE_BATCH_KEYS, MultipartUploadedPart, ObjResult, ObjectListPage, Objects,
    ObjectsError, validate_multipart_part_sizes,
};
use pika_core::util::sha256_hex;

use super::runtime::UlidIdGen;

const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const TMP_DIR: &str = ".tmp";
const MULTIPART_DIR: &str = ".multipart";

/// Content-addressed/keyed object store rooted at `<dataDir>/objects/`.
#[derive(Clone, Debug)]
pub struct LocalObjects {
    root: PathBuf,
}

impl LocalObjects {
    pub fn new(root: impl Into<PathBuf>) -> Result<Self> {
        let root = root.into();
        std::fs::create_dir_all(&root)
            .with_context(|| format!("create object store root {}", root.display()))?;
        std::fs::create_dir_all(root.join(TMP_DIR))
            .with_context(|| format!("create object store tmp dir {}", root.display()))?;
        std::fs::create_dir_all(root.join(MULTIPART_DIR))
            .with_context(|| format!("create object store multipart dir {}", root.display()))?;
        Ok(Self { root })
    }

    fn resolve_key(&self, key: &str) -> ObjResult<PathBuf> {
        let rel = validate_object_key(key)?;
        let mut path = self.root.clone();
        for seg in rel {
            path.push(seg);
        }
        Ok(path)
    }

    fn next_ulid() -> String {
        let now_ms = pika_core::traits::Clock::now_ms(&crate::runtime::SystemClock);
        UlidIdGen.next_ulid(now_ms)
    }
}

fn validate_object_key(key: &str) -> ObjResult<Vec<&str>> {
    if key.is_empty() {
        return Err(ObjectsError::InvalidInput("object key cannot be empty".to_owned()));
    }
    if key.contains('\0') || key.contains('\\') {
        return Err(ObjectsError::InvalidInput(format!("invalid character in object key {key:?}")));
    }
    if key.starts_with('/') || key.ends_with('/') {
        return Err(ObjectsError::InvalidInput(format!("object key must be relative without leading/trailing slash: {key:?}")));
    }
    let mut segs = Vec::new();
    for (idx, seg) in key.split('/').enumerate() {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(ObjectsError::InvalidInput(format!("invalid path segment in object key {key:?}")));
        }
        if idx == 0 && (seg == TMP_DIR || seg == MULTIPART_DIR) {
            return Err(ObjectsError::InvalidInput(format!("reserved prefix in object key {key:?}")));
        }
        segs.push(seg);
    }
    Ok(segs)
}

fn validate_prefix(prefix: &str) -> ObjResult<()> {
    if prefix.is_empty() {
        return Ok(());
    }
    if prefix.contains('\0') || prefix.contains('\\') || prefix.starts_with('/') {
        return Err(ObjectsError::InvalidInput(format!("invalid object prefix {prefix:?}")));
    }
    for (idx, seg) in prefix.split('/').enumerate() {
        if seg == "." || seg == ".." {
            return Err(ObjectsError::InvalidInput(format!("invalid segment in object prefix {prefix:?}")));
        }
        if idx == 0 && (seg == TMP_DIR || seg == MULTIPART_DIR) {
            return Err(ObjectsError::InvalidInput(format!("reserved object prefix {prefix:?}")));
        }
    }
    Ok(())
}

fn validate_upload_id(upload_id: &str) -> ObjResult<()> {
    if upload_id.is_empty()
        || upload_id == "."
        || upload_id == ".."
        || upload_id.contains('/')
        || upload_id.contains('\\')
        || upload_id.contains('\0')
    {
        return Err(ObjectsError::InvalidInput(format!("invalid multipart upload id {upload_id:?}")));
    }
    Ok(())
}

fn io_err(ctx: &str, err: std::io::Error) -> ObjectsError {
    ObjectsError::Transient(anyhow::Error::new(err).context(ctx.to_owned()))
}

fn sync_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let f = std::fs::File::open(dir)?;
        f.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
    Ok(())
}

/// Ensures `parent` exists under `root`, and fsyncs every directory that received a newly created
/// subdirectory entry so crash recovery never loses the directory chain.
fn ensure_parent_dir(root: &Path, parent: &Path) -> std::io::Result<()> {
    if parent.exists() {
        return Ok(());
    }
    let mut missing = Vec::new();
    let mut cur = Some(parent);
    while let Some(dir) = cur {
        if dir == root || dir.exists() || !dir.starts_with(root) {
            break;
        }
        missing.push(dir.to_path_buf());
        cur = dir.parent();
    }
    std::fs::create_dir_all(parent)?;
    for dir in missing.iter().rev() {
        if let Some(p) = dir.parent() {
            sync_dir(p)?;
        }
    }
    Ok(())
}

fn prune_empty_parents(root: &Path, path: &Path) {
    let mut cur = path.parent();
    while let Some(dir) = cur {
        if dir == root || !dir.starts_with(root) {
            break;
        }
        if dir.file_name().and_then(|s| s.to_str()).is_some_and(|n| n == TMP_DIR || n == MULTIPART_DIR) {
            break;
        }
        if std::fs::remove_dir(dir).is_err() {
            break;
        }
        cur = dir.parent();
    }
}

impl Objects for LocalObjects {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        let dest = self.resolve_key(key)?;
        let key_owned = key.to_owned();
        tokio::task::spawn_blocking(move || match std::fs::metadata(&dest) {
            Ok(meta) if meta.is_file() => Ok(meta.len()),
            Ok(_) => Err(ObjectsError::NotFound(key_owned)),
            Err(e) if e.kind() == ErrorKind::NotFound => Err(ObjectsError::NotFound(key_owned)),
            Err(e) => Err(io_err("head_size", e)),
        })
        .await
        .map_err(|e| ObjectsError::Transient(anyhow::anyhow!("head_size join failed: {e}")))?
    }

    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        let dest = self.resolve_key(key)?;
        let root = self.root.clone();
        let tmp_dir = self.root.join(TMP_DIR);
        let tmp_path = tmp_dir.join(Self::next_ulid());
        tokio::task::spawn_blocking(move || -> ObjResult<()> {
            std::fs::create_dir_all(&tmp_dir).map_err(|e| io_err("create tmp dir", e))?;
            let write_res: ObjResult<()> = (|| {
                let mut file =
                    std::fs::File::create(&tmp_path).map_err(|e| io_err("create tmp object", e))?;
                file.write_all(&data)
                    .map_err(|e| io_err("write tmp object", e))?;
                file.sync_all()
                    .map_err(|e| io_err("sync tmp object", e))?;
                drop(file);
                if let Some(parent) = dest.parent() {
                    ensure_parent_dir(&root, parent)
                        .map_err(|e| io_err("create object parent dir", e))?;
                }
                std::fs::rename(&tmp_path, &dest)
                    .map_err(|e| io_err("rename tmp object", e))?;
                if let Some(parent) = dest.parent() {
                    sync_dir(parent).map_err(|e| io_err("sync object parent dir", e))?;
                }
                Ok(())
            })();
            if write_res.is_err() {
                let _ = std::fs::remove_file(&tmp_path);
            }
            write_res
        })
        .await
        .map_err(|e| ObjectsError::Transient(anyhow::anyhow!("put join failed: {e}")))?
    }

    async fn create_multipart(&self, key: &str) -> ObjResult<String> {
        let _ = self.resolve_key(key)?;
        let upload_id = Self::next_ulid();
        let stage_dir = self.root.join(MULTIPART_DIR).join(&upload_id);
        let uid_c = upload_id.clone();
        tokio::task::spawn_blocking(move || -> ObjResult<String> {
            std::fs::create_dir_all(&stage_dir)
                .map_err(|e| io_err("create multipart stage dir", e))?;
            Ok(uid_c)
        })
        .await
        .map_err(|e| ObjectsError::Transient(anyhow::anyhow!("create_multipart join failed: {e}")))?
    }

    async fn upload_multipart_part(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<MultipartUploadedPart> {
        let _ = self.resolve_key(key)?;
        validate_upload_id(upload_id)?;
        if part_number == 0 {
            return Err(ObjectsError::InvalidInput(
                "multipart part_number must be >= 1".to_owned(),
            ));
        }
        let stage_dir = self.root.join(MULTIPART_DIR).join(upload_id);
        let part_path = stage_dir.join(format!("part-{part_number:06}"));
        let data_owned = data.to_vec();
        let uid_owned = upload_id.to_owned();
        tokio::task::spawn_blocking(move || -> ObjResult<MultipartUploadedPart> {
            if !stage_dir.is_dir() {
                return Err(ObjectsError::NotFound(format!(
                    "multipart upload {uid_owned}"
                )));
            }
            let etag = sha256_hex(&data_owned);
            let mut file = std::fs::File::create(&part_path)
                .map_err(|e| io_err("create multipart part file", e))?;
            file.write_all(&data_owned)
                .map_err(|e| io_err("write multipart part file", e))?;
            file.sync_all()
                .map_err(|e| io_err("sync multipart part file", e))?;
            let size = data_owned.len();
            Ok(MultipartUploadedPart {
                part_number,
                etag,
                size,
            })
        })
        .await
        .map_err(|e| {
            ObjectsError::Transient(anyhow::anyhow!("upload_multipart_part join failed: {e}"))
        })?
    }

    async fn complete_multipart(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[MultipartUploadedPart],
    ) -> ObjResult<()> {
        let dest = self.resolve_key(key)?;
        validate_upload_id(upload_id)?;
        if parts.is_empty() {
            return Err(ObjectsError::InvalidInput(
                "complete_multipart requires at least one part".to_owned(),
            ));
        }
        let mut ordered: Vec<u16> = parts.iter().map(|p| p.part_number).collect();
        ordered.sort_unstable();
        let root = self.root.clone();
        let stage_dir = self.root.join(MULTIPART_DIR).join(upload_id);
        let uid_owned = upload_id.to_owned();
        tokio::task::spawn_blocking(move || -> ObjResult<()> {
            if !stage_dir.is_dir() {
                return Err(ObjectsError::NotFound(format!(
                    "multipart upload {uid_owned}"
                )));
            }
            let mut sizes = Vec::with_capacity(ordered.len());
            for pn in &ordered {
                let p = stage_dir.join(format!("part-{pn:06}"));
                let meta = std::fs::metadata(&p).map_err(|e| {
                    if e.kind() == ErrorKind::NotFound {
                        ObjectsError::NotFound(format!("multipart part {pn}"))
                    } else {
                        io_err("stat multipart part", e)
                    }
                })?;
                sizes.push(usize::try_from(meta.len()).unwrap_or(usize::MAX));
            }
            validate_multipart_part_sizes(&sizes)?;

            let assembled = stage_dir.join("assembled");
            let res: ObjResult<()> = (|| {
                let mut out = std::fs::File::create(&assembled)
                    .map_err(|e| io_err("create multipart assembled file", e))?;
                let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
                for pn in &ordered {
                    let p = stage_dir.join(format!("part-{pn:06}"));
                    let mut inp = std::fs::File::open(&p)
                        .map_err(|e| io_err("open multipart part", e))?;
                    loop {
                        let n = inp
                            .read(&mut buf)
                            .map_err(|e| io_err("read multipart part", e))?;
                        if n == 0 {
                            break;
                        }
                        out.write_all(&buf[..n])
                            .map_err(|e| io_err("write multipart assembled", e))?;
                    }
                }
                out.sync_all()
                    .map_err(|e| io_err("sync multipart assembled file", e))?;
                drop(out);
                if let Some(parent) = dest.parent() {
                    ensure_parent_dir(&root, parent)
                        .map_err(|e| io_err("create multipart dest dir", e))?;
                }
                std::fs::rename(&assembled, &dest)
                    .map_err(|e| io_err("rename multipart object", e))?;
                if let Some(parent) = dest.parent() {
                    sync_dir(parent).map_err(|e| io_err("sync multipart dest dir", e))?;
                }
                Ok(())
            })();
            let _ = std::fs::remove_dir_all(&stage_dir);
            res
        })
        .await
        .map_err(|e| {
            ObjectsError::Transient(anyhow::anyhow!("complete_multipart join failed: {e}"))
        })?
    }

    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        let _ = self.resolve_key(key)?;
        validate_upload_id(upload_id)?;
        let stage_dir = self.root.join(MULTIPART_DIR).join(upload_id);
        tokio::task::spawn_blocking(move || match std::fs::remove_dir_all(&stage_dir) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(e) => Err(io_err("abort_multipart", e)),
        })
        .await
        .map_err(|e| ObjectsError::Transient(anyhow::anyhow!("abort_multipart join failed: {e}")))?
    }

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        if end_exclusive < start {
            return Err(ObjectsError::InvalidInput(format!(
                "invalid byte range {start}..{end_exclusive}"
            )));
        }
        let dest = self.resolve_key(key)?;
        let key_owned = key.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut file = match std::fs::File::open(&dest) {
                Ok(f) => f,
                Err(e) if e.kind() == ErrorKind::NotFound => return Err(ObjectsError::NotFound(key_owned)),
                Err(e) => return Err(io_err("open object range", e)),
            };
            let len = end_exclusive - start;
            if len == 0 {
                return Ok(Vec::new());
            }
            file.seek(SeekFrom::Start(start))
                .map_err(|e| io_err("seek object range", e))?;
            let mut out = Vec::with_capacity(usize::try_from(len).unwrap_or(0).min(1024 * 1024));
            file.take(len)
                .read_to_end(&mut out)
                .map_err(|e| io_err("read object range", e))?;
            Ok(out)
        })
        .await
        .map_err(|e| ObjectsError::Transient(anyhow::anyhow!("get_range join failed: {e}")))?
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
        if end_exclusive < start {
            return Err(ObjectsError::InvalidInput(format!(
                "invalid byte range {start}..{end_exclusive}"
            )));
        }
        let dest = self.resolve_key(key)?;
        let mut file = match std::fs::File::open(&dest) {
            Ok(f) => f,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                return Err(ObjectsError::NotFound(key.to_owned()));
            }
            Err(e) => return Err(io_err("open object range stream", e)),
        };
        let mut remaining = end_exclusive - start;
        if remaining == 0 {
            return Ok(());
        }
        file.seek(SeekFrom::Start(start))
            .map_err(|e| io_err("seek object range stream", e))?;
        let buf_len = STREAM_CHUNK_BYTES.min(usize::try_from(remaining).unwrap_or(STREAM_CHUNK_BYTES));
        let mut buf = vec![0u8; buf_len];
        while remaining > 0 {
            let want = buf.len().min(usize::try_from(remaining).unwrap_or(usize::MAX));
            let n = file
                .read(&mut buf[..want])
                .map_err(|e| io_err("read object range stream", e))?;
            if n == 0 {
                break;
            }
            remaining -= n as u64;
            on_chunk(&buf[..n]).map_err(ObjectsError::Transient)?;
        }
        Ok(())
    }

    async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> Result<()> + pika_core::traits::MaybeSend,
    {
        let dest = self.resolve_key(key)?;
        let mut file = match std::fs::File::open(&dest) {
            Ok(f) => f,
            Err(e) if e.kind() == ErrorKind::NotFound => return Err(ObjectsError::NotFound(key.to_owned())),
            Err(e) => return Err(io_err("open object stream", e)),
        };
        let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
        loop {
            let n = file
                .read(&mut buf)
                .map_err(|e| io_err("read object stream", e))?;
            if n == 0 {
                break;
            }
            on_chunk(&buf[..n]).map_err(ObjectsError::Transient)?;
        }
        Ok(())
    }

    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
        if keys.len() > MAX_DELETE_BATCH_KEYS {
            return Err(ObjectsError::InvalidInput(format!(
                "delete_batch key count {} exceeds MAX_DELETE_BATCH_KEYS ({MAX_DELETE_BATCH_KEYS})",
                keys.len()
            )));
        }
        let mut paths = Vec::with_capacity(keys.len());
        for key in keys {
            paths.push(self.resolve_key(key)?);
        }
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            for path in paths {
                match std::fs::remove_file(&path) {
                    Ok(()) => prune_empty_parents(&root, &path),
                    Err(e) if e.kind() == ErrorKind::NotFound => {}
                    Err(e) => return Err(io_err("delete_batch", e)),
                }
            }
            Ok(())
        })
        .await
        .map_err(|e| ObjectsError::Transient(anyhow::anyhow!("delete_batch join failed: {e}")))?
    }

    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> ObjResult<ObjectListPage> {
        validate_prefix(prefix)?;
        if limit == 0 {
            return Ok(ObjectListPage {
                keys: Vec::new(),
                next_cursor: None,
            });
        }
        let root = self.root.clone();
        let prefix_owned = prefix.to_owned();
        let cursor_owned = cursor.map(str::to_owned);

        let keys = tokio::task::spawn_blocking(move || -> ObjResult<Vec<String>> {
            let mut start_dir = root.clone();
            if let Some((dir_prefix, _)) = prefix_owned.rsplit_once('/') {
                let candidate = root.join(dir_prefix);
                if candidate.is_dir() {
                    start_dir = candidate;
                } else if !candidate.exists() {
                    return Ok(Vec::new());
                }
            }
            let mut found = Vec::new();
            collect_keys(&root, &start_dir, &prefix_owned, &mut found)
                .map_err(|e| ObjectsError::Transient(anyhow::Error::new(e).context("list_page")))?;
            found.sort();
            if let Some(c) = cursor_owned.as_deref() {
                found.retain(|k| k.as_str() > c);
            }
            Ok(found)
        })
        .await
        .map_err(|e| ObjectsError::Transient(anyhow::anyhow!("list_page join failed: {e}")))??;

        let has_more = keys.len() > limit;
        let page_keys: Vec<String> = keys.into_iter().take(limit).collect();
        let next_cursor = if has_more { page_keys.last().cloned() } else { None };
        Ok(ObjectListPage {
            keys: page_keys,
            next_cursor,
        })
    }
}

fn collect_keys(root: &Path, dir: &Path, prefix: &str, out: &mut Vec<String>) -> std::io::Result<()> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        let ft = entry.file_type()?;
        if dir == root
            && let Some(name) = entry.file_name().to_str()
            && (name == TMP_DIR || name == MULTIPART_DIR)
        {
            continue;
        }
        if ft.is_dir() {
            collect_keys(root, &path, prefix, out)?;
        } else if ft.is_file()
            && let Ok(rel) = path.strip_prefix(root)
        {
            let key = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            if key.starts_with(prefix) {
                out.push(key);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use pika_core::traits::{MIN_MULTIPART_PART_BYTES, Objects, put_multipart_parts};

    use super::*;

    #[tokio::test]
    async fn put_and_put_multipart_sync_parent_dirs_and_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let objs = LocalObjects::new(dir.path()).unwrap();

        // Nested key exercises ensure_parent_dir + rename + parent dir fsync.
        let k1 = "u/default/s/00000001/j/0000000000000000-01TEST.pjl";
        objs.put(k1, b"hello durable world".to_vec()).await.unwrap();
        assert_eq!(objs.head_size(k1).await.unwrap(), 19);
        assert_eq!(objs.get_all(k1).await.unwrap(), b"hello durable world");

        // Overwrite existing key in already-existing parent directory.
        objs.put(k1, b"updated bytes".to_vec()).await.unwrap();
        assert_eq!(objs.get_all(k1).await.unwrap(), b"updated bytes");

        // Single-part and multi-part (>= 5 MiB) multipart uploads.
        let k2 = "u/default/idx/01SPLIT.pix";
        put_multipart_parts(&objs, k2, vec![b"single-part-data".to_vec()])
            .await
            .unwrap();
        assert_eq!(objs.get_all(k2).await.unwrap(), b"single-part-data");

        let k3 = "u/default/s/00000002/j/big.pjl";
        let part1 = vec![b'A'; MIN_MULTIPART_PART_BYTES];
        let part2 = b"tail-bytes".to_vec();
        put_multipart_parts(&objs, k3, vec![part1.clone(), part2.clone()])
            .await
            .unwrap();
        assert_eq!(
            objs.head_size(k3).await.unwrap(),
            (MIN_MULTIPART_PART_BYTES + part2.len()) as u64
        );
        let tail = objs
            .get_range(
                k3,
                MIN_MULTIPART_PART_BYTES as u64,
                (MIN_MULTIPART_PART_BYTES + part2.len()) as u64,
            )
            .await
            .unwrap();
        assert_eq!(tail, part2);

        // Streaming range read across chunk boundary matches exact slice.
        let mut streamed = Vec::new();
        let mut chunk_count = 0usize;
        objs.get_range_stream(
            k3,
            (MIN_MULTIPART_PART_BYTES - 100_000) as u64,
            (MIN_MULTIPART_PART_BYTES + part2.len()) as u64,
            &mut |c| {
                chunk_count += 1;
                streamed.extend_from_slice(c);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert!(chunk_count >= 2);
        assert_eq!(streamed.len(), 100_000 + part2.len());
        assert_eq!(&streamed[100_000..], part2.as_slice());

        // No leftover files in .tmp or .multipart.
        assert_eq!(
            std::fs::read_dir(dir.path().join(TMP_DIR)).unwrap().count(),
            0
        );
        assert_eq!(
            std::fs::read_dir(dir.path().join(MULTIPART_DIR))
                .unwrap()
                .count(),
            0
        );

        // Delete & prune empty parents cleanly.
        objs.delete_batch(&[k1.to_owned(), k2.to_owned(), k3.to_owned()])
            .await
            .unwrap();
        let page = objs.list_page("u/", None, 100).await.unwrap();
        assert!(page.keys.is_empty());
    }
}
