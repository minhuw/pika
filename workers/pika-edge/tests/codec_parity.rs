mod common;

use common::{MemoryTestObjects, RealZstd};
use pika_core::fold::{PricedCallTuple, decode_priced_calls_chunk, pack_priced_calls_chunks};
use pika_core::pdx::{
    PdxEntryMeta, PdxFile, PdxFoldCheckpoint, PdxOwnerTraceSummaries, PdxStreamKind,
    RunProgressState, SectionTag, SessionFoldCheckpoint, decode_pdx, decode_pdx_header, encode_pdx,
    read_pdx_section,
};
use pika_core::pjl::{encode_pjl, fetch_pjl_footer, read_pjl_range};
use pika_core::pricing::ESTIMATED;
use pika_core::search_index::ValidatedPdcReader;
use pika_core::search_index::codec::{SplitInputDoc, write_split_triplet};
use pika_core::search_seam::{DocKey, SearchKind};
use pika_core::traits::{Objects, ZstdCodec};
use pika_edge::zstd_codec::StructuredZstdCodec;

fn pseudo_random_bytes(len: usize, mut seed: u64) -> Vec<u8> {
    (0..len)
        .map(|_| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 32) as u8
        })
        .collect()
}

async fn assert_pjl_roundtrip<E: ZstdCodec, D: ZstdCodec>(
    enc: &E,
    dec: &D,
    objs: &MemoryTestObjects,
    key: &str,
    lines: &[&[u8]],
    total_raw: u64,
) {
    let pjl = encode_pjl(enc, 0, 0, lines).unwrap();
    let pjl_len = pjl.len() as u64;
    objs.put(key, pjl).await.unwrap();
    let footer = fetch_pjl_footer(objs, key, pjl_len).await.unwrap();
    let decoded = read_pjl_range(dec, objs, key, &footer, 0, total_raw, None).await.unwrap();
    assert_eq!(decoded.len(), lines.len());
    for (got, expected) in decoded.iter().zip(lines) {
        assert_eq!(got.bytes.as_slice(), *expected);
    }
}

async fn assert_pdc_roundtrip<E: ZstdCodec, D: ZstdCodec>(
    enc: &E,
    dec: &D,
    objs: &MemoryTestObjects,
    key: &str,
    expected_text: &str,
) {
    let docs = vec![SplitInputDoc {
        key: DocKey { at_ms: 1_700_000_000_000, sid: 1, seq: 0, part: 0 },
        kind: SearchKind::User,
        entry_id: Some("e0".into()),
        rules_ver: 15,
        text: expected_text.into(),
    }];
    let triplet = write_split_triplet(enc, docs).unwrap();
    objs.put(key, triplet.pdc_bytes).await.unwrap();
    let reader = ValidatedPdcReader::open(objs, key).await.unwrap();
    let frames = reader.read_frames(objs, dec, 0, 0).await.unwrap();
    assert_eq!(frames[0].1[0].text, expected_text);
}

#[test]
fn bidirectional_zstd_parity_across_levels_and_sizes() {
    let (structured, real) = (StructuredZstdCodec, RealZstd);
    let large_rep =
        b"{\"type\":\"message\",\"role\":\"assistant\",\"text\":\"hello world \"}".repeat(18_000);
    let random_buf = pseudo_random_bytes(131_072, 0xDEAD_BEEF_CAFE_BABE);
    let payloads: [&[u8]; 5] = [b"", b"a", b"hello zstd parity!", &random_buf, &large_rep];

    for level in [-131_072, -5, 0, 1, 3, 7, 13, 19, 22] {
        for payload in payloads {
            let s_comp = structured.compress(payload, level).unwrap();
            assert_eq!(real.decompress(&s_comp).unwrap(), payload, "structured -> real level={level}");
            let r_comp = real.compress(payload, level).unwrap();
            assert_eq!(structured.decompress(&r_comp).unwrap(), payload, "real -> structured level={level}");
        }
    }
}

#[test]
fn empty_multiframe_invalid_level_and_corrupt_checksum() {
    let (structured, real) = (StructuredZstdCodec, RealZstd);

    // Empty slice handling & bidirectional empty frame roundtrip
    assert!(structured.decompress(&[]).unwrap().is_empty());
    assert!(real.decompress(&structured.compress(&[], 3).unwrap()).unwrap().is_empty());
    assert!(structured.decompress(&real.compress(&[], 3).unwrap()).unwrap().is_empty());

    // Invalid compression levels rejected
    for lvl in [23, -131_073] {
        assert!(structured.compress(b"abc", lvl).is_err());
    }

    // Concatenated multi-frame parity (including RFC 8878 skippable frame)
    let mut combined = structured.compress(b"frame-one-", 3).unwrap();
    combined.extend_from_slice(&real.compress(b"frame-two-", 3).unwrap());
    combined.extend_from_slice(&0x184D_2A50u32.to_le_bytes());
    combined.extend_from_slice(&4u32.to_le_bytes());
    combined.extend_from_slice(b"SKIP");
    combined.extend_from_slice(&structured.compress(b"frame-three", 1).unwrap());
    assert_eq!(structured.decompress(&combined).unwrap(), b"frame-one-frame-two-frame-three");
    assert_eq!(real.decompress(&combined).unwrap(), b"frame-one-frame-two-frame-three");

    // Corrupt content checksum detection on a checksummed frame
    let mut enc = zstd::stream::Encoder::new(Vec::new(), 3).unwrap();
    enc.include_checksum(true).unwrap();
    std::io::Write::write_all(&mut enc, b"checksum verification payload").unwrap();
    let mut frame = enc.finish().unwrap();
    assert_eq!(structured.decompress(&frame).unwrap(), b"checksum verification payload");
    *frame.last_mut().unwrap() ^= 0xFF;
    assert!(structured.decompress(&frame).is_err(), "StructuredZstdCodec must verify content checksum");
    assert!(real.decompress(&frame).is_err());
}

#[tokio::test]
async fn pjl_cross_codec_parity_including_large_line_and_footer() {
    let (structured, real) = (StructuredZstdCodec, RealZstd);
    let l0 = format!("{{\"id\":\"e0\",\"text\":\"{}\"}}", "x".repeat(300_000));
    let l1 = "{\"id\":\"e1\",\"text\":\"second\"}";
    let l2 = "{\"id\":\"e2\",\"text\":\"third\"}";
    let lines: [&[u8]; 3] = [l0.as_bytes(), l1.as_bytes(), l2.as_bytes()];
    let total_raw: u64 = lines.iter().map(|l| l.len() as u64 + 1).sum();
    let objs = MemoryTestObjects::default();

    assert_pjl_roundtrip(&structured, &real, &objs, "seg.pjl", &lines, total_raw).await;
    assert_pjl_roundtrip(&real, &structured, &objs, "seg_r.pjl", &lines, total_raw).await;
}

#[tokio::test]
async fn pdx_priced_calls_and_pdc_cross_codec_parity() {
    let (structured, real) = (StructuredZstdCodec, RealZstd);
    let pdx = PdxFile {
        stream_kind: PdxStreamKind::Session,
        start_off: 0,
        end_off: 128,
        start_seq: 0,
        end_seq: 1,
        entries: vec![PdxEntryMeta {
            seq: 0,
            offset: 0,
            entry_id: Some("m1".into()),
            parent_id: None,
            entry_type: "message".into(),
            role: Some("user".into()),
            custom_type: None,
            ts: Some(1_700_000_000_000),
            tool_call_ids: vec![],
            turn: Some(0),
        }],
        turns: vec![],
        model_calls: vec![],
        tool_calls: vec![],
        usage_events: vec![],
        herder_events: vec![],
        spokesman_rewrites: vec![],
        owner_trace_summaries: PdxOwnerTraceSummaries::default(),
        fold_checkpoint: PdxFoldCheckpoint::Session(SessionFoldCheckpoint {
            session_id: "sess-1".into(),
            device: "dev-1".into(),
            kind: "agent".into(),
            project: Some("proj".into()),
            project_key: Some("local:dev-1:0123456789abcdef".into()),
            is_child_link: false,
            entry_kind: None,
            cwd: Some("/tmp".into()),
            name: None,
            title: Some("Title".into()),
            first_prompt: Some("Hello".into()),
            version: Some(3),
            header_parent: None,
            started_at: Some(1_700_000_000_000),
            last_at: 1_700_000_001_000,
            entry_count: 1,
            turn_count: 1,
            models: vec!["claude-sonnet".into()],
            tokens: [10, 20, 0, 0],
            recorded_cost: 0.05,
            parent_session_id: None,
            link: None,
            child_count: 0,
            herder_run_id: None,
            repository: None,
            open_turn: None,
            run_in_progress: false,
            run_progress: RunProgressState::default(),
            last_llm_timing: None,
        }),
    };

    let pdx_s = encode_pdx(&structured, &pdx).unwrap();
    assert_eq!(decode_pdx(&real, &pdx_s).unwrap(), pdx);
    let pdx_r = encode_pdx(&real, &pdx).unwrap();
    assert_eq!(decode_pdx(&structured, &pdx_r).unwrap(), pdx);

    let header = decode_pdx_header(&pdx_s).unwrap();
    let objs = MemoryTestObjects::default();
    objs.put("seg.pdx", pdx_s).await.unwrap();
    let sec = read_pdx_section(&real, &objs, "seg.pdx", &header, SectionTag::Entries).await.unwrap();
    assert!(matches!(sec, Some(pika_core::pdx::PdxSection::Entries(e)) if e.len() == 1));

    // session_priced_calls cross roundtrip
    let tuples = vec![PricedCallTuple {
        seq: 1,
        turn_idx: Some(0),
        day: 1_700_000_000_000,
        model: Some("claude-sonnet".into()),
        tokens: [1_000, 500, 100, 0],
        prev_cost: 0.0,
        pricing_state: ESTIMATED as u8,
    }];
    let packed_s = pack_priced_calls_chunks(&structured, 0, &tuples).unwrap();
    assert_eq!(decode_priced_calls_chunk(&real, &packed_s[0].1).unwrap(), tuples);
    let packed_r = pack_priced_calls_chunks(&real, 0, &tuples).unwrap();
    assert_eq!(decode_priced_calls_chunk(&structured, &packed_r[0].1).unwrap(), tuples);

    // .pdc frames cross roundtrip
    let expected_text = "cloudflare worker structured zstd parity check";
    assert_pdc_roundtrip(&structured, &real, &objs, "split.pdc", expected_text).await;
    assert_pdc_roundtrip(&real, &structured, &objs, "split_r.pdc", expected_text).await;
}

fn stream_decode_chunked(codec: &dyn ZstdCodec, comp: &[u8], chunk_size: usize) -> anyhow::Result<Vec<u8>> {
    let mut dec = codec.new_stream_decoder()?;
    let mut out = Vec::new();
    for ch in comp.chunks(chunk_size) {
        dec.feed(ch, &mut |b| {
            out.extend_from_slice(b);
            Ok(())
        })?;
    }
    dec.finish(&mut |b| {
        out.extend_from_slice(b);
        Ok(())
    })?;
    Ok(out)
}

#[test]
fn structured_stream_decoder_chunking_small_frames_large_frames_and_corruption() {
    let structured = StructuredZstdCodec;
    let real = RealZstd;

    // 1. 9 B empty zstd frame (magic 4B + desc 1B + FCS 1B + empty last block 3B = 9 B).
    let empty_frame = real.compress(&[], 3).unwrap();
    assert_eq!(empty_frame.len(), 9, "expected 9 B empty zstd frame");

    // 2. 13 B empty .pdx section (u32 len = 0 -> 4 zero bytes compressed).
    let empty_pdx_sec = real.compress(&0u32.to_le_bytes(), 3).unwrap();
    assert_eq!(empty_pdx_sec.len(), 13, "expected 13 B empty .pdx section");

    // 3. < 18 B RLE frame expanding past 64 KiB scratch (10 B RFC 8878 single RLE block -> 100 KiB).
    let rle_len: usize = 100 * 1024;
    let rle_raw = vec![0x41u8; rle_len];
    let rle_hdr: u32 = ((rle_len as u32) << 3) | (1 << 1) | 1; // last=1, type=RLE(1), size=100 KiB
    let rle_frame: Vec<u8> = vec![
        0x28,
        0xB5,
        0x2F,
        0xFD, // RFC 8878 magic
        0x00, // FHD: Window_Descriptor present, no FCS/checksum/dict
        0x38, // Window_Descriptor: 128 KiB window
        (rle_hdr & 0xFF) as u8,
        ((rle_hdr >> 8) & 0xFF) as u8,
        ((rle_hdr >> 16) & 0xFF) as u8,
        0x41, // repeated byte 'A'
    ];
    assert_eq!(rle_frame.len(), 10);
    assert!(rle_frame.len() < 18 && rle_raw.len() > 64 * 1024);

    // 4. Multi-block > 512 KiB frame.
    let multi_raw = pseudo_random_bytes(600 * 1024, 0xCAFE_0001);
    let multi_frame = real.compress(&multi_raw, 3).unwrap();

    // Feed every frame in 1-byte, 7-byte, and 256 KiB chunks through BOTH codecs.
    let cases: [(&str, &[u8], &[u8]); 4] = [
        ("9B empty", &empty_frame, &[]),
        ("13B empty pdx", &empty_pdx_sec, &0u32.to_le_bytes()),
        ("<18B RLE >64KiB", &rle_frame, &rle_raw),
        ("600KiB multi-block", &multi_frame, &multi_raw),
    ];
    for (label, comp, expected) in cases {
        for chunk_sz in [1usize, 7, 256 * 1024] {
            assert_eq!(
                stream_decode_chunked(&structured, comp, chunk_sz).unwrap(),
                expected,
                "StructuredZstdStreamDecoder {label} chunk={chunk_sz}"
            );
            assert_eq!(
                stream_decode_chunked(&real, comp, chunk_sz).unwrap(),
                expected,
                "RealZstd stream decoder {label} chunk={chunk_sz}"
            );
        }
    }

    // 5. 32 MiB frame streaming round-trip (256 KiB chunks).
    let big_32m = vec![0x5Au8; 32 * 1024 * 1024];
    let big_32m_comp = real.compress(&big_32m, 3).unwrap();
    let decoded_32m = stream_decode_chunked(&structured, &big_32m_comp, 256 * 1024).unwrap();
    assert_eq!(decoded_32m.len(), big_32m.len());
    assert_eq!(decoded_32m[0], 0x5A);
    assert_eq!(decoded_32m[decoded_32m.len() - 1], 0x5A);

    // 6. 0-byte truncated stream rejected (`initialized == false`).
    assert!(
        stream_decode_chunked(&structured, &[], 1).is_err(),
        "0-byte stream must fail closed"
    );
    assert!(stream_decode_chunked(&real, &[], 1).is_err());

    // 7. Truncated partial frame (header only / mid-block) rejected (`Ok((0, 0))` with carry).
    assert!(stream_decode_chunked(&structured, &multi_frame[..10], 7).is_err());
    assert!(stream_decode_chunked(&structured, &multi_frame[..multi_frame.len() - 5], 64 * 1024).is_err());

    // 8. Corrupt content checksum rejected EVEN WHEN final block > 64 KiB leaves `can_collect() > 0`!
    let payload_100k = pseudo_random_bytes(100 * 1024, 0x1234_5678);
    let mut enc = zstd::stream::Encoder::new(Vec::new(), 3).unwrap();
    enc.include_checksum(true).unwrap();
    enc.set_pledged_src_size(Some(payload_100k.len() as u64)).unwrap();
    std::io::Write::write_all(&mut enc, &payload_100k).unwrap();
    let valid_100k = enc.finish().unwrap();
    assert_eq!(
        stream_decode_chunked(&structured, &valid_100k, 256 * 1024).unwrap(),
        payload_100k
    );
    let mut bad_cksum = valid_100k.clone();
    *bad_cksum.last_mut().unwrap() ^= 0xFF;
    assert!(
        stream_decode_chunked(&structured, &bad_cksum, 256 * 1024).is_err(),
        "corrupt checksum with >64KiB final block (can_collect > 0) must fail closed"
    );

    // 9. Mismatched `Frame_Content_Size` rejected EVEN WHEN final block > 64 KiB leaves `can_collect() > 0`!
    // Frame layout for pledged 100 KiB (single-segment + 4-byte FCS + checksum):
    // bytes [0..4] magic, [4] FHD (FCS_Field_Size=2 => 4B FCS, Single_Segment=1 => no Window_Descriptor),
    // bytes [5..9] little-endian u32 FCS. Patch FCS by +1 without changing the block payload!
    let mut bad_fcs = valid_100k.clone();
    let fhd = bad_fcs[4];
    let single_seg = (fhd & 0x20) != 0;
    let fcs_offset = if single_seg { 5 } else { 6 };
    bad_fcs[fcs_offset] = bad_fcs[fcs_offset].wrapping_add(1);
    assert!(
        stream_decode_chunked(&structured, &bad_fcs, 256 * 1024).is_err(),
        "mismatched Frame_Content_Size with >64KiB final block must fail closed"
    );

    // 10. Trailing garbage AND concatenated second frame rejected (single-frame contract).
    let mut trailing = empty_frame.clone();
    trailing.extend_from_slice(b"EXTRA");
    assert!(stream_decode_chunked(&structured, &trailing, 1).is_err());
    assert!(stream_decode_chunked(&structured, &trailing, 256 * 1024).is_err());
    assert!(stream_decode_chunked(&real, &trailing, 256 * 1024).is_err());

    let mut two_frames = rle_frame.clone();
    two_frames.extend_from_slice(&empty_frame);
    assert!(stream_decode_chunked(&structured, &two_frames, 7).is_err());
    assert!(stream_decode_chunked(&real, &two_frames, 7).is_err());
}

#[tokio::test]
async fn pjl_cursor_32mib_frame_and_corrupt_checksum_maps_to_storage_inconsistency() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use pika_core::pjl::{
        LineIndexEntry, PJL_MAX_LINE_BYTES, StreamingPjlWriter, decode_pjl_footer_from_object,
    };
    use pika_core::pjl_cursor::PjlFrameCursor;
    use pika_core::object_writer::{BufferedObjectWriter, SlabPool};
    use pika_core::traits::{NoopUploadIdSink, ObjResult};
    use pika_core::{CoreError, StoreError};

    struct SpyObjects {
        inner: MemoryTestObjects,
        range_stream_calls: AtomicUsize,
    }

    impl Objects for SpyObjects {
        async fn head_size(&self, key: &str) -> ObjResult<u64> {
            self.inner.head_size(key).await
        }
        async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
            self.inner.put(key, data).await
        }
        async fn create_multipart(&self, key: &str) -> ObjResult<String> {
            self.inner.create_multipart(key).await
        }
        async fn upload_multipart_part(
            &self,
            key: &str,
            upload_id: &str,
            part_number: u16,
            data: &[u8],
        ) -> ObjResult<pika_core::traits::MultipartUploadedPart> {
            self.inner
                .upload_multipart_part(key, upload_id, part_number, data)
                .await
        }
        async fn complete_multipart(
            &self,
            key: &str,
            upload_id: &str,
            parts: &[pika_core::traits::MultipartUploadedPart],
        ) -> ObjResult<()> {
            self.inner.complete_multipart(key, upload_id, parts).await
        }
        async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
            self.inner.abort_multipart(key, upload_id).await
        }
        async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
            self.inner.get_range(key, start, end_exclusive).await
        }
        async fn get_range_stream<F>(
            &self,
            key: &str,
            start: u64,
            end_exclusive: u64,
            on_chunk: &mut F,
        ) -> ObjResult<()>
        where
            F: FnMut(&[u8]) -> anyhow::Result<()> + pika_core::traits::MaybeSend,
        {
            self.range_stream_calls.fetch_add(1, Ordering::SeqCst);
            let bytes = self.inner.get_range(key, start, end_exclusive).await?;
            for chunk in bytes.chunks(64 * 1024) {
                on_chunk(chunk).map_err(pika_core::ObjectsError::Transient)?;
            }
            Ok(())
        }
        async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
        where
            F: FnMut(&[u8]) -> anyhow::Result<()> + pika_core::traits::MaybeSend,
        {
            self.inner.get_stream(key, on_chunk).await
        }
        async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
            self.inner.delete_batch(keys).await
        }
        async fn list_page(
            &self,
            prefix: &str,
            cursor: Option<&str>,
            limit: usize,
        ) -> ObjResult<pika_core::traits::ObjectListPage> {
            self.inner.list_page(prefix, cursor, limit).await
        }
    }

    let structured = StructuredZstdCodec;
    let spy = SpyObjects {
        inner: MemoryTestObjects::default(),
        range_stream_calls: AtomicUsize::new(0),
    };

    // Build a 32 MiB - 1 line via StreamingPjlWriter (exercises streaming oversized encode).
    let big_len = PJL_MAX_LINE_BYTES - 1;
    let mut big_line = vec![b'X'; big_len];
    big_line[0] = b'{';
    big_line[big_len - 1] = b'}';

    let pool = SlabPool::new(2);
    let mut writer = StreamingPjlWriter::new(BufferedObjectWriter::new("big32m.pjl", &pool), 0, 0);
    let big_entry = writer
        .push_line::<_, StoreError, _>(&spy, &structured, &big_line, &NoopUploadIdSink)
        .await
        .unwrap();
    let (written, end_off, line_count) = writer
        .finish::<_, StoreError, _>(&spy, &structured, &NoopUploadIdSink)
        .await
        .unwrap();
    assert_eq!(line_count, 1);
    assert_eq!(end_off, PJL_MAX_LINE_BYTES as u64);
    assert!(written > 0);

    // Stream-decode the 32 MiB frame via PjlFrameCursor -> strictly 1 get_range_stream subrequest!
    let mut cursor = PjlFrameCursor::open(&spy, "big32m.pjl").await.unwrap();
    assert_eq!(spy.range_stream_calls.load(Ordering::SeqCst), 0);
    let frame = cursor.next_frame(&spy, &structured, None).await.unwrap().unwrap();
    assert_eq!(spy.range_stream_calls.load(Ordering::SeqCst), 1);
    assert_eq!(frame.line_bytes(0).unwrap().2.len(), big_len);
    assert!(cursor.next_frame(&spy, &structured, None).await.unwrap().is_none());

    // Passthrough that 32 MiB frame after a pending normal line and verify round-trip.
    let src_footer = cursor.footer().clone();
    let mut w2 = StreamingPjlWriter::new(BufferedObjectWriter::new("pass32m.pjl", &pool), 0, 0);
    w2.push_line::<_, StoreError, _>(&spy, &structured, b"{\"pre\":1}", &NoopUploadIdSink)
        .await
        .unwrap();
    w2.push_passthrough_frame::<_, StoreError, _>(
        &spy,
        &structured,
        "big32m.pjl",
        src_footer.frames[0].comp_off,
        src_footer.frames[0].comp_len,
        big_entry,
        &NoopUploadIdSink,
    )
    .await
    .unwrap();
    let (_, _, count2) = w2
        .finish::<_, StoreError, _>(&spy, &structured, &NoopUploadIdSink)
        .await
        .unwrap();
    assert_eq!(count2, 2);
    let mut c2 = PjlFrameCursor::open(&spy, "pass32m.pjl").await.unwrap();
    let f0 = c2.next_frame(&spy, &structured, None).await.unwrap().unwrap();
    assert_eq!(f0.line_bytes(0).unwrap().2, b"{\"pre\":1}");
    let f1 = c2.next_frame(&spy, &structured, None).await.unwrap().unwrap();
    assert_eq!(f1.line_bytes(0).unwrap().2.len(), big_len);
    assert_eq!(LineIndexEntry::from_line(f1.line_bytes(0).unwrap().2).unwrap(), big_entry);

    // Corrupt checksum in a PJL frame must surface CoreError::StorageInconsistency (NOT Transient/503 unavailable).
    let raw_line = vec![b'C'; 100 * 1024];
    let mut raw_with_nl = raw_line.clone();
    raw_with_nl.push(b'\n');
    let mut enc = zstd::stream::Encoder::new(Vec::new(), 3).unwrap();
    enc.include_checksum(true).unwrap();
    std::io::Write::write_all(&mut enc, &raw_with_nl).unwrap();
    let mut comp_frame = enc.finish().unwrap();
    *comp_frame.last_mut().unwrap() ^= 0xFF;

    // Build a valid PJL object and splice in the checksum-corrupted frame bytes of matching length.
    let valid_pjl = encode_pjl(&structured, 0, 0, &[&raw_line]).unwrap();
    let mut valid_footer = decode_pjl_footer_from_object(&valid_pjl).unwrap();
    valid_footer.frames[0].comp_off = 0;
    valid_footer.frames[0].comp_len = comp_frame.len() as u32;
    spy.put("bad_cksum.pjl", comp_frame).await.unwrap();
    let mut bad_cur = PjlFrameCursor::from_footer("bad_cksum.pjl", valid_footer);
    let err = bad_cur.next_frame(&spy, &structured, None).await.unwrap_err();
    assert!(
        matches!(err, CoreError::StorageInconsistency(_)),
        "expected StorageInconsistency on corrupt checksum, got {err:?}"
    );
}

#[tokio::test]
async fn streaming_pdx_encode_and_large_legacy_section_decoders_with_structured_codec() {
    use pika_core::object_writer::{BufferedObjectWriter, SlabPool};
    use pika_core::pdx::{
        MAX_PDX_SECTION_STREAM_THRESHOLD, PdxSpokesmanRewrite, PdxToolCall, PdxTurn,
        RewriteDecodeAction, ToolArgsMode, TurnDecodeAction, encode_pdx_streaming,
        read_pdx_spokesman_rewrites_streaming, read_pdx_tool_calls_streaming,
        read_pdx_turns_streaming, should_stream_pdx_section,
    };
    use pika_core::{CoreError, CoreResult};

    let structured = StructuredZstdCodec;
    let objs = MemoryTestObjects::default();
    let pool = SlabPool::new(2);

    // Construct legacy-style > 2 MiB raw ToolCalls, Turns, and SpokesmanRewrites sections.
    let huge_nums_args = format!(
        "{{\"nums\":[{}],\"command\":\"cargo test --all\"}}",
        "0,".repeat(1_200_000) + "0"
    );
    assert!(huge_nums_args.len() > MAX_PDX_SECTION_STREAM_THRESHOLD);

    let huge_prompt = "P".repeat(MAX_PDX_SECTION_STREAM_THRESHOLD + 64);
    let huge_rewrite = "R".repeat(MAX_PDX_SECTION_STREAM_THRESHOLD + 64);

    let pdx = PdxFile {
        stream_kind: PdxStreamKind::Session,
        start_off: 0,
        end_off: 1024,
        start_seq: 0,
        end_seq: 5,
        entries: vec![],
        turns: vec![PdxTurn {
            idx: 0,
            start_seq: 0,
            end_seq: 2,
            user_text: huge_prompt,
            user_text_spill: None,
            at: Some(1_700_000_000_000),
            duration_ms: 10,
            model_calls: 1,
            tool_calls: 1,
            tool_errors: 0,
            tokens: [10, 20, 0, 0],
            recorded_cost: 0.01,
            final_text: Some("final answer".into()),
            final_text_spill: None,
            start_custom_type: None,
        }],
        model_calls: vec![],
        tool_calls: vec![PdxToolCall {
            call_id: "call-big".into(),
            name: Some("bash".into()),
            arguments: Some(huge_nums_args),
            turn: Some(0),
            call_seq: Some(1),
            result_seq: Some(2),
            is_error: Some(false),
            started_at: Some(100),
            ended_at: Some(200),
            duration_ms: Some(100),
            output_size: Some(99),
        }],
        usage_events: vec![],
        herder_events: vec![],
        spokesman_rewrites: vec![
            PdxSpokesmanRewrite {
                seq: 3,
                target_entry_id: "e2".into(),
                original_text: "orig".into(),
                rewritten_text: huge_rewrite,
                original_model: Some("m1".into()),
                spokesman_model: Some("m2".into()),
            },
            PdxSpokesmanRewrite {
                seq: 4,
                target_entry_id: "e3".into(),
                original_text: String::new(),
                rewritten_text: String::new(),
                original_model: None,
                spokesman_model: None,
            },
        ],
        owner_trace_summaries: PdxOwnerTraceSummaries::default(),
        fold_checkpoint: PdxFoldCheckpoint::Session(SessionFoldCheckpoint {
            session_id: "sess-big".into(),
            device: "dev-1".into(),
            kind: "agent".into(),
            project: None,
            project_key: None,
            is_child_link: false,
            entry_kind: None,
            cwd: None,
            name: None,
            title: None,
            first_prompt: None,
            version: Some(3),
            header_parent: None,
            started_at: Some(1_700_000_000_000),
            last_at: 1_700_000_001_000,
            entry_count: 5,
            turn_count: 1,
            models: vec![],
            tokens: [10, 20, 0, 0],
            recorded_cost: 0.01,
            parent_session_id: None,
            link: None,
            child_count: 0,
            herder_run_id: None,
            repository: None,
            open_turn: None,
            run_in_progress: false,
            run_progress: RunProgressState::default(),
            last_llm_timing: None,
        }),
    };

    let writer = BufferedObjectWriter::new("legacy_big.pdx", &pool);
    let noop_sink = |_: &str, _: &str| -> CoreResult<()> { Ok(()) };
    encode_pdx_streaming::<_, CoreError, _>(&structured, pdx, writer, &objs, &noop_sink)
        .await
        .unwrap();

    let pdx_bytes = objs.get_all("legacy_big.pdx").await.unwrap();
    let header = decode_pdx_header(&pdx_bytes).unwrap();
    assert!(should_stream_pdx_section(header.section(SectionTag::ToolCalls).unwrap()));
    assert!(should_stream_pdx_section(header.section(SectionTag::Turns).unwrap()));
    assert!(should_stream_pdx_section(header.section(SectionTag::SpokesmanRewrites).unwrap()));

    // Stream ToolCalls -> zero-DOM summary extracted, arguments dropped, all metadata intact.
    let mut tcs = Vec::new();
    read_pdx_tool_calls_streaming(
        &structured,
        &objs,
        "legacy_big.pdx",
        &header,
        ToolArgsMode::DropAndSummarize,
        |_| true,
        |tc| {
            tcs.push(tc);
            Ok(())
        },
    )
    .await
    .unwrap();
    assert_eq!(tcs.len(), 1);
    assert_eq!(tcs[0].tool_call.call_id, "call-big");
    assert_eq!(tcs[0].tool_call.arguments, None);
    assert_eq!(tcs[0].tool_call.output_size, Some(99));
    assert_eq!(tcs[0].summary_160.as_deref(), Some("cargo test --all"));

    // Stream Turns -> trimmed to 200 chars with was_truncated_in_decode = true, final_text dropped.
    let mut turns = Vec::new();
    read_pdx_turns_streaming(
        &structured,
        &objs,
        "legacy_big.pdx",
        &header,
        |_, _, _| TurnDecodeAction::Bounded {
            max_user_text_chars: Some(200),
            drop_final_text: true,
        },
        |t| {
            turns.push(t);
            Ok(())
        },
    )
    .await
    .unwrap();
    assert_eq!(turns.len(), 1);
    assert!(turns[0].was_truncated_in_decode);
    assert!(turns[0].final_text_dropped_in_decode);
    assert_eq!(turns[0].turn.user_text.len(), 200);
    assert_eq!(turns[0].turn.final_text, None);

    // Stream SpokesmanRewrites -> MetadataOnly tracks both huge rewrite and empty sentinel in O(1) RAM.
    let mut rews = Vec::new();
    read_pdx_spokesman_rewrites_streaming(
        &structured,
        &objs,
        "legacy_big.pdx",
        &header,
        |_, _| RewriteDecodeAction::MetadataOnly,
        |r| {
            rews.push(r);
            Ok(())
        },
    )
    .await
    .unwrap();
    assert_eq!(rews.len(), 2);
    assert!(!rews[0].is_empty_sentinel);
    assert!(rews[0].has_non_whitespace_rewritten);
    assert!(rews[0].rewrite.rewritten_text.is_empty());
    assert!(rews[1].is_empty_sentinel);
    assert!(!rews[1].has_non_whitespace_rewritten);
}
