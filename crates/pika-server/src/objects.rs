//! Local filesystem implementation of `pika_core::traits::Objects`.

use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use pika_core::traits::{
    IdGen, MAX_DELETE_BATCH_KEYS, ObjResult, ObjectListPage, Objects, ObjectsError,
    validate_multipart_part_sizes,
};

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

    pub fn root(&self) -> &Path {
        &self.root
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
        let now_ms = crate::util::now_ms();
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
                if let Some(parent) = dest.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| io_err("create object parent dir", e))?;
                }
                std::fs::rename(&tmp_path, &dest)
                    .map_err(|e| io_err("rename tmp object", e))?;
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

    async fn put_multipart<I>(&self, key: &str, parts: I) -> ObjResult<()>
    where
        I: IntoIterator<Item = Vec<u8>>,
    {
        let dest = self.resolve_key(key)?;
        let parts_vec: Vec<Vec<u8>> = parts.into_iter().collect();
        let sizes: Vec<usize> = parts_vec.iter().map(Vec::len).collect();
        validate_multipart_part_sizes(&sizes)?;

        let stage_dir = self.root.join(MULTIPART_DIR).join(Self::next_ulid());
        tokio::task::spawn_blocking(move || -> ObjResult<()> {
            std::fs::create_dir_all(&stage_dir)
                .map_err(|e| io_err("create multipart stage dir", e))?;
            let assembled = stage_dir.join("assembled");
            let res: ObjResult<()> = (|| {
                let mut file = std::fs::File::create(&assembled)
                    .map_err(|e| io_err("create multipart assembled file", e))?;
                for part in &parts_vec {
                    file.write_all(part)
                        .map_err(|e| io_err("write multipart part", e))?;
                }
                file.sync_all()
                    .map_err(|e| io_err("sync multipart assembled file", e))?;
                if let Some(parent) = dest.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| io_err("create multipart dest dir", e))?;
                }
                std::fs::rename(&assembled, &dest)
                    .map_err(|e| io_err("rename multipart object", e))?;
                Ok(())
            })();
            let _ = std::fs::remove_dir_all(&stage_dir);
            res
        })
        .await
        .map_err(|e| ObjectsError::Transient(anyhow::anyhow!("put_multipart join failed: {e}")))?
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

    async fn get_stream(
        &self,
        key: &str,
        on_chunk: &mut impl FnMut(&[u8]) -> Result<()>,
    ) -> ObjResult<()> {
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
        if dir == root {
            if let Some(name) = entry.file_name().to_str() {
                if name == TMP_DIR || name == MULTIPART_DIR {
                    continue;
                }
            }
        }
        if ft.is_dir() {
            collect_keys(root, &path, prefix, out)?;
        } else if ft.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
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
    }
    Ok(())
}
