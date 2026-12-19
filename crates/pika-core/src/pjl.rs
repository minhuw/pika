//! `.pjl` archive primitives re-exported from `edge-store::archive::pjl`, plus the checked
//! `TryFrom<&SegmentRow> for PjlSegmentRef` seam (`RFC-009` §3.2 seam 1).

pub use edge_store::archive::pjl::*;

use crate::catalog::SegmentRow;
use crate::CoreError;

impl TryFrom<&SegmentRow> for PjlSegmentRef {
    type Error = CoreError;

    fn try_from(row: &SegmentRow) -> Result<Self, Self::Error> {
        let start_off = u64::try_from(row.start_off).map_err(|_| {
            CoreError::StorageInconsistency(format!(
                "negative segment start_off {} for {}",
                row.start_off, row.object
            ))
        })?;
        let end_off = u64::try_from(row.end_off).map_err(|_| {
            CoreError::StorageInconsistency(format!(
                "negative segment end_off {} for {}",
                row.end_off, row.object
            ))
        })?;
        if end_off < start_off {
            return Err(CoreError::StorageInconsistency(format!(
                "inverted segment range [{start_off}, {end_off}) for {}",
                row.object
            )));
        }
        Ok(Self {
            start_off,
            end_off,
            object: row.object.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::traits::Objects;
    use crate::traits::test_support::{MemoryObjects, RealZstd};

    #[test]
    fn segment_row_try_from_rejects_negative_and_inverted_bounds() {
        let valid = SegmentRow {
            stream_id: 1,
            start_off: 0,
            end_off: 100,
            start_seq: 0,
            end_seq: 1,
            object: "u/default/s/00000001/j/seg.pjl".into(),
            sidecar: "u/default/s/00000001/d/seg.pdx".into(),
            pjl_bytes: 50,
            pdx_bytes: 0,
        };
        let r = PjlSegmentRef::try_from(&valid).unwrap();
        assert_eq!(r.start_off, 0);
        assert_eq!(r.end_off, 100);
        assert_eq!(r.object, valid.object);

        let neg_start = SegmentRow {
            start_off: -1,
            ..valid.clone()
        };
        assert!(matches!(
            PjlSegmentRef::try_from(&neg_start).unwrap_err(),
            CoreError::StorageInconsistency(_)
        ));

        let neg_end = SegmentRow {
            end_off: -5,
            ..valid.clone()
        };
        assert!(matches!(
            PjlSegmentRef::try_from(&neg_end).unwrap_err(),
            CoreError::StorageInconsistency(_)
        ));

        let inverted = SegmentRow {
            start_off: 200,
            end_off: 100,
            ..valid
        };
        assert!(matches!(
            PjlSegmentRef::try_from(&inverted).unwrap_err(),
            CoreError::StorageInconsistency(_)
        ));
    }

    #[tokio::test]
    async fn segment_row_overlap_roundtrip_via_pjl_segment_ref() {
        let z = RealZstd;
        let objs = MemoryObjects::default();
        let l0 = b"{\"seq\":0}";
        let l1 = b"{\"seq\":1}";
        let l2 = b"{\"seq\":2}";
        let p1 = encode_pjl(&z, 0, 0, &[l0, l1]).unwrap();
        let f1 = decode_pjl_footer_from_object(&p1).unwrap();
        let p2 = encode_pjl(&z, f1.end_off, 2, &[l2]).unwrap();
        let f2 = decode_pjl_footer_from_object(&p2).unwrap();

        let p1_len = u64::try_from(p1.len()).unwrap();
        let p2_len = u64::try_from(p2.len()).unwrap();
        objs.put("u/default/seg1.pjl", p1).await.unwrap();
        objs.put("u/default/seg2.pjl", p2).await.unwrap();
        let segs = [
            SegmentRow {
                stream_id: 1,
                start_off: i64::try_from(f1.start_off).unwrap(),
                end_off: i64::try_from(f1.end_off).unwrap(),
                start_seq: i64::from(f1.start_seq),
                end_seq: i64::from(f1.start_seq + f1.line_count),
                object: "u/default/seg1.pjl".into(),
                sidecar: "u/default/seg1.pdx".into(),
                pjl_bytes: p1_len,
                pdx_bytes: 0,
            },
            SegmentRow {
                stream_id: 1,
                start_off: i64::try_from(f2.start_off).unwrap(),
                end_off: i64::try_from(f2.end_off).unwrap(),
                start_seq: i64::from(f2.start_seq),
                end_seq: i64::from(f2.start_seq + f2.line_count),
                object: "u/default/seg2.pjl".into(),
                sidecar: "u/default/seg2.pdx".into(),
                pjl_bytes: p2_len,
                pdx_bytes: 0,
            },
        ];
        let seg_refs: Vec<PjlSegmentRef> = segs
            .iter()
            .map(PjlSegmentRef::try_from)
            .collect::<Result<_, _>>()
            .unwrap();
        let l3 = b"{\"seq\":3}";
        assert_eq!(
            verify_segments_overlap(&objs, &seg_refs, 0, f2.end_off, &[l0, l1, l2, l3])
                .await
                .unwrap(),
            OverlapVerify::Matched {
                matched_lines: 3,
                next_off: f2.end_off,
                next_seq: 3,
            }
        );
    }
}
