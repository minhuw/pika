mod common;

use common::{MemoryTestObjects, RealZstd};
use pika_core::fold::{PricedCallTuple, decode_priced_calls_chunk, pack_priced_calls_chunks};
use pika_core::pdx::{
    PdxEntryMeta, PdxFile, PdxFoldCheckpoint, PdxOwnerTraceSummaries, PdxStreamKind, RunProgressState,
    SectionTag, SessionFoldCheckpoint, decode_pdx, decode_pdx_header, encode_pdx,
    read_pdx_section,
};
use pika_core::pjl::{encode_pjl, fetch_pjl_footer, read_pjl_range};
use pika_core::pricing::ESTIMATED;
use pika_core::search_index::codec::{PdcReader, SplitInputDoc, write_split_triplet};
use pika_core::search_seam::{DocKey, SearchKind};
use pika_core::traits::{Objects, ZstdCodec};
use pika_edge::zstd_codec::StructuredZstdCodec;

fn pseudo_random_bytes(len: usize, mut seed: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(len);
    for _ in 0..len {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        out.push((seed >> 32) as u8);
    }
    out
}

#[test]
fn bidirectional_zstd_parity_across_levels_and_sizes() {
    let structured = StructuredZstdCodec;
    let real = RealZstd;

    let large_repetitive = b"{\"type\":\"message\",\"role\":\"assistant\",\"text\":\"hello world \"}"
        .repeat(18_000); // > 1 MiB
    let random_buf = pseudo_random_bytes(131_072, 0xDEAD_BEEF_CAFE_BABE);
    let payloads: Vec<&[u8]> = vec![
        b"",
        b"a",
        b"hello zstd parity!",
        &random_buf,
        &large_repetitive,
    ];

    for level in [-131_072, -5, 0, 1, 3, 7, 13, 19, 22] {
        for payload in &payloads {
            let s_comp = structured.compress(payload, level).unwrap();
            let r_dec = real.decompress(&s_comp).unwrap();
            assert_eq!(r_dec.as_slice(), *payload, "structured -> real level={level}");

            let r_comp = real.compress(payload, level).unwrap();
            let s_dec = structured.decompress(&r_comp).unwrap();
            assert_eq!(s_dec.as_slice(), *payload, "real -> structured level={level}");
        }
    }
}

#[test]
fn empty_multiframe_invalid_level_and_corrupt_checksum() {
    let structured = StructuredZstdCodec;
    let real = RealZstd;

    // Empty slice handling: StructuredZstdCodec returns Ok(Vec::new()) directly,
    // and compressed empty frames roundtrip cleanly in both directions.
    assert_eq!(structured.decompress(&[]).unwrap(), Vec::<u8>::new());
    let empty_s = structured.compress(&[], 3).unwrap();
    let empty_r = real.compress(&[], 3).unwrap();
    assert_eq!(real.decompress(&empty_s).unwrap(), Vec::<u8>::new());
    assert_eq!(structured.decompress(&empty_r).unwrap(), Vec::<u8>::new());

    // Invalid compression levels rejected
    assert!(structured.compress(b"abc", 23).is_err());
    assert!(structured.compress(b"abc", -131_073).is_err());

    // Concatenated multi-frame parity (including skippable frame)
    let mut combined = structured.compress(b"frame-one-", 3).unwrap();
    combined.extend_from_slice(&real.compress(b"frame-two-", 3).unwrap());
    // RFC 8878 skippable frame magic 0x184D2A50 + len 4 + 4 payload bytes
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
    assert_eq!(
        structured.decompress(&frame).unwrap(),
        b"checksum verification payload"
    );
    let last = frame.len() - 1;
    frame[last] ^= 0xFF;
    assert!(
        structured.decompress(&frame).is_err(),
        "StructuredZstdCodec must verify content checksum"
    );
    assert!(real.decompress(&frame).is_err());
}

#[tokio::test]
async fn pjl_cross_codec_parity_including_large_line_and_footer() {
    let structured = StructuredZstdCodec;
    let real = RealZstd;

    let big_payload = "x".repeat(300_000);
    let l0 = format!("{{\"id\":\"e0\",\"text\":\"{big_payload}\"}}");
    let l1 = "{\"id\":\"e1\",\"text\":\"second\"}".to_owned();
    let l2 = "{\"id\":\"e2\",\"text\":\"third\"}".to_owned();
    let lines: Vec<&[u8]> = vec![l0.as_bytes(), l1.as_bytes(), l2.as_bytes()];

    // Structured encodes -> Real decodes
    let pjl_s = encode_pjl(&structured, 0, 0, &lines).unwrap();
    let pjl_s_len = pjl_s.len() as u64;
    let objs = MemoryTestObjects::default();
    objs.put("seg.pjl", pjl_s).await.unwrap();
    let footer = fetch_pjl_footer(&objs, "seg.pjl", pjl_s_len).await.unwrap();
    let total_raw: u64 = lines.iter().map(|l| l.len() as u64 + 1).sum();
    let decoded = read_pjl_range(&real, &objs, "seg.pjl", &footer, 0, total_raw)
        .await
        .unwrap();
    assert_eq!(decoded.len(), 3);
    assert_eq!(decoded[0].bytes, l0.as_bytes());
    assert_eq!(decoded[2].bytes, l2.as_bytes());

    // Real encodes -> Structured decodes
    let pjl_r = encode_pjl(&real, 0, 0, &lines).unwrap();
    let pjl_r_len = pjl_r.len() as u64;
    objs.put("seg_r.pjl", pjl_r).await.unwrap();
    let footer_r = fetch_pjl_footer(&objs, "seg_r.pjl", pjl_r_len).await.unwrap();
    let decoded_s = read_pjl_range(&structured, &objs, "seg_r.pjl", &footer_r, 0, total_raw)
        .await
        .unwrap();
    assert_eq!(decoded_s.len(), 3);
    assert_eq!(decoded_s[0].bytes, l0.as_bytes());
    assert_eq!(decoded_s[1].bytes, l1.as_bytes());
}

#[tokio::test]
async fn pdx_priced_calls_and_pdc_cross_codec_parity() {
    let structured = StructuredZstdCodec;
    let real = RealZstd;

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
        context_snapshots: vec![],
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
    let sec = read_pdx_section(&real, &objs, "seg.pdx", &header, SectionTag::Entries)
        .await
        .unwrap();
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
    let make_docs = || {
        vec![SplitInputDoc {
            key: DocKey {
                at_ms: 1_700_000_000_000,
                sid: 1,
                seq: 0,
                part: 0,
            },
            kind: SearchKind::User,
            entry_id: Some("e0".into()),
            rules_ver: 15,
            text: expected_text.into(),
        }]
    };
    let triplet_s = write_split_triplet(&structured, make_docs()).unwrap();
    objs.put("split.pdc", triplet_s.pdc_bytes).await.unwrap();
    let reader = PdcReader::open(&objs, "split.pdc").await.unwrap();
    let frames = reader.read_frames(&objs, &real, 0, 0).await.unwrap();
    assert_eq!(frames[0].1[0].text, expected_text);

    let triplet_r = write_split_triplet(&real, make_docs()).unwrap();
    objs.put("split_r.pdc", triplet_r.pdc_bytes).await.unwrap();
    let reader_r = PdcReader::open(&objs, "split_r.pdc").await.unwrap();
    let frames_s = reader_r.read_frames(&objs, &structured, 0, 0).await.unwrap();
    assert_eq!(frames_s[0].1[0].text, expected_text);
}
