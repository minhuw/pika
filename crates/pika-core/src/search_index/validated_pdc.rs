//! Sole domain `.pdc` reader in `pika-core` (`RFC-009` §3.2 seam 5): validates every stored
//! `kind` byte through [`SearchKind::from_u8`] so corrupt `.pdc` segments fail closed with
//! [`CoreError::BadRequest`] instead of leaking raw `u8` kinds into compaction or search results.

use edge_store::search::codec::{PdcDoc, PdcReader, decode_pdc_frame_with};

use crate::search_seam::SearchKind;
use crate::traits::{Objects, ZstdCodec};
use crate::{CoreError, CoreResult};

fn decode_search_kind(raw: u8) -> CoreResult<SearchKind> {
    SearchKind::from_u8(raw).map_err(|e| CoreError::BadRequest(format!("invalid pdc kind: {e}")))
}

#[derive(Clone, Debug)]
pub struct ValidatedPdcReader(PdcReader);

impl ValidatedPdcReader {
    pub async fn open(objs: &impl Objects, pdc_key: &str) -> CoreResult<Self> {
        Ok(Self(PdcReader::open(objs, pdc_key).await?))
    }

    pub fn from_raw(inner: PdcReader) -> Self {
        Self(inner)
    }

    #[inline]
    pub fn pdc_key(&self) -> &str {
        &self.0.pdc_key
    }

    #[inline]
    pub fn frame_offsets(&self) -> &[u64] {
        &self.0.frame_offsets
    }

    pub fn decode_frame(
        codec: &dyn ZstdCodec,
        frame_bytes: &[u8],
    ) -> CoreResult<Vec<PdcDoc<SearchKind>>> {
        decode_pdc_frame_with(codec, frame_bytes, decode_search_kind)
    }

    pub async fn read_frames(
        &self,
        objs: &impl Objects,
        codec: &dyn ZstdCodec,
        block_start: u32,
        block_end_inclusive: u32,
    ) -> CoreResult<Vec<(u32, Vec<PdcDoc<SearchKind>>)>> {
        self.0
            .read_frames_with(
                objs,
                codec,
                block_start,
                block_end_inclusive,
                decode_search_kind,
            )
            .await
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    fn collect_rs_files(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if path.is_dir() {
                collect_rs_files(&path, out);
            } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
                out.push(path);
            }
        }
    }

    /// Strips `#[cfg(test)]` tail sections so only production code in `crates/pika-core/src`
    /// is checked by the static bypass guard.
    fn production_prefix(src: &str) -> &str {
        src.split("#[cfg(test)]").next().unwrap_or(src)
    }

    /// RFC-009 §3.2 seam 5 / §8 Step 1 mandatory static guard:
    /// no production file in `crates/pika-core/src` may call `read_frames_with` or
    /// `decode_pdc_frame_with` directly outside `ValidatedPdcReader`.
    #[test]
    fn static_no_direct_pdc_read_bypass_outside_validated_pdc_reader() {
        let src_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let allowed = src_dir.join("search_index").join("validated_pdc.rs");
        let mut files = Vec::new();
        collect_rs_files(&src_dir, &mut files);
        assert!(!files.is_empty());

        for path in files {
            if path == allowed {
                continue;
            }
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if name == "tests.rs" {
                continue;
            }
            let content = fs::read_to_string(&path).unwrap();
            let prod = production_prefix(&content);
            for forbidden in ["read_frames_with", "decode_pdc_frame_with"] {
                assert!(
                    !prod.contains(forbidden),
                    "{} must not call `{forbidden}` directly in production code; use ValidatedPdcReader",
                    path.display()
                );
            }
        }
    }
}
