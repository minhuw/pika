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
    let decoded = read_pjl_range(dec, objs, key, &footer, 0, total_raw).await.unwrap();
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
