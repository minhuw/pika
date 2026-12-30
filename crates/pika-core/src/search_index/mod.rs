//! `ObjectSearchIndex`: object-storage inverted search engine (`.pix`, `.ppos`, `.pdc`)
//! with CAS `'flush'`, size-tiered `'merge'`, `<= 24 h` zero-R2-read tombstone purge,
//! layout-invariant BM25 & `sort=newest`, `group=session` + visibility-stopped `exclude`,
//! and all-caller `.pdc` sibling-scope query-time scrubbing (`RFC-001` §1.2, `RFC-003`).

pub mod codec;
pub mod ops;
pub mod pipeline;
pub mod validated_pdc;

pub use validated_pdc::ValidatedPdcReader;
pub use codec::{
    DocMeta, PDC_TARGET_FRAME_BYTES, PDC_ZSTD_LEVEL, PdcDoc, PdcReader, PdcWriter, PixFooter,
    PixReader, TermMeta, TermMetaSSTable, write_split_triplet,
};
pub use ops::{
    IndexSegmentInfo, TombstoneGcStatus, flush_search_hot, merge_index_segments,
    plan_size_tiered_merges, plan_tombstone_rewrites, purge_eligible_tombstones,
    sweep_search_tombstones, tombstone_gc_status,
};
pub use pipeline::{
    Candidate, CandidateWindow, GROUP_HITS, GROUP_LIMIT, GroupMode, GroupResolution, Hit,
    MAX_RELEVANCE_LIMIT, MAX_SEARCH_LIMIT, MAX_TREE_DEPTH, ObjectSearchIndex, ProjectionPlan,
    ProjectedHits, RECENCY_SECS, RELEVANCE_WINDOW, ReadScope, SEARCH_LIMIT, SNIPPET_TOKENS,
    SearchIndex, SearchPage, SearchPlan, SearchRequest, SearchRequestParams, SearchResults,
    SessionMatches, SortOrder, begin_search, build_snippet, decode_cursor, encode_cursor,
    finalize_search, is_search_busy, parse_search_request, render_snippet, resolve_groups,
    run_search,
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::EngineConfig;
    use crate::catalog::{self, SessionCatalogRow, init_schema};
    use crate::redact::RULES_VERSION;
    use crate::search_index::codec::{
        SplitInputDoc, decode_ppos_doc, decode_posting_block, decode_skip_table,
    };
    use crate::search_seam::{DocKey, SearchDoc, SearchKind, add_search_docs};
    use crate::traits::test_support::{FixedClock, MemoryObjects, RealZstd, RusqliteMeta, SeqIdGen};
    use crate::traits::{
        MIN_MULTIPART_PART_BYTES, Meta, NoopUploadIdSink, ObjResult, Objects, put_object_bytes,
        validate_multipart_part_sizes,
    };
    use std::sync::Mutex;

    fn test_session_row(
        id: &str,
        device: &str,
        title: Option<&str>,
        entry_count: i64,
    ) -> SessionCatalogRow {
        SessionCatalogRow {
            sid: 1,
            id: id.into(),
            device: device.into(),
            kind: "agent".into(),
            project: Some("proj".into()),
            project_id: None,
            project_id_explicit: false,
            project_key: None,
            cwd: None,
            name: None,
            title: title.map(str::to_owned),
            first_prompt: None,
            version: Some(3),
            header_parent: None,
            started_at: Some(1_000),
            last_at: 2_000,
            entry_count,
            turn_count: 1,
            models_json: "[]".into(),
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
            cost: 0.0,
            parent_session_id: None,
            is_child_link: false,
            link: None,
            child_count: 0,
            herder_run_id: None,
            repository: None,
            price_gen: 0,
        }
    }

    #[derive(Default)]
    struct MultipartSpyObjects {
        inner: MemoryObjects,
        multipart_calls: Mutex<Vec<(String, Vec<usize>)>>,
    }

    impl Objects for MultipartSpyObjects {
        crate::delegate_objects_methods!(
            head_size,
            put,
            create_multipart,
            upload_multipart_part,
            abort_multipart,
            get_range,
            get_range_stream,
            get_stream,
            delete_batch,
            list_page,
        );
        async fn complete_multipart(
            &self,
            key: &str,
            upload_id: &str,
            parts: &[crate::traits::MultipartUploadedPart],
        ) -> ObjResult<()> {
            let sizes: Vec<usize> = parts.iter().map(|p| p.size).collect();
            validate_multipart_part_sizes(&sizes)?;
            self.multipart_calls
                .lock()
                .unwrap()
                .push((key.to_owned(), sizes));
            self.inner.complete_multipart(key, upload_id, parts).await
        }
    }

    #[tokio::test]
    async fn pix_ppos_pdc_roundtrip_and_5mib_multipart_upload() {
        let objs = MultipartSpyObjects::default();
        let codec = RealZstd;

        let docs = vec![
            SplitInputDoc {
                key: DocKey { at_ms: 2000, sid: 2, seq: 1, part: 0 },
                kind: SearchKind::Assistant,
                entry_id: Some("e2".into()),
                rules_ver: RULES_VERSION,
                text: "alpha beta alpha".into(),
            },
            SplitInputDoc {
                key: DocKey { at_ms: 1000, sid: 1, seq: 0, part: 0 },
                kind: SearchKind::User,
                entry_id: Some("e1".into()),
                rules_ver: RULES_VERSION,
                text: "beta gamma".into(),
            },
        ];
        let built = write_split_triplet(&codec, docs).unwrap();
        put_object_bytes::<_, crate::StoreError, _>(&objs, "u/default/search/s1.pix", built.pix_bytes.clone(), &NoopUploadIdSink)
            .await
            .unwrap();
        put_object_bytes::<_, crate::StoreError, _>(&objs, "u/default/search/s1.ppos", built.ppos_bytes.clone(), &NoopUploadIdSink)
            .await
            .unwrap();
        put_object_bytes::<_, crate::StoreError, _>(&objs, "u/default/search/s1.pdc", built.pdc_bytes.clone(), &NoopUploadIdSink)
            .await
            .unwrap();

        let mut pix = PixReader::open(&objs, "u/default/search/s1.pix").await.unwrap();
        assert_eq!(pix.footer.doc_count, 2);
        let m0 = pix.get_doc_meta(&objs, 0).await.unwrap();
        assert_eq!(m0.sid, 2);
        let m1 = pix.get_doc_meta(&objs, 1).await.unwrap();
        assert_eq!(m1.sid, 1);

        let alpha_meta = pix.lookup_term(&objs, b"alpha").await.unwrap().unwrap();
        assert_eq!(alpha_meta.df, 1);
        assert_eq!(alpha_meta.total_tf, 2);
        let pbytes = objs
            .get_range(
                "u/default/search/s1.pix",
                alpha_meta.post_range.start,
                alpha_meta.post_range.end,
            )
            .await
            .unwrap();
        let (skips, body_rel_off) = decode_skip_table(&pbytes).unwrap();
        let block = decode_posting_block(&pbytes[body_rel_off..], 0).unwrap();
        assert_eq!(block.ords, vec![0]);
        assert_eq!(block.tfs, vec![2]);
        let ppos_bytes = objs
            .get_range(
                "u/default/search/s1.ppos",
                alpha_meta.ppos_range.start,
                alpha_meta.ppos_range.end,
            )
            .await
            .unwrap();
        let positions =
            decode_ppos_doc(&ppos_bytes[skips[0].ppos_block_rel_off as usize..], 0, 2).unwrap();
        assert_eq!(positions, vec![0, 2]);

        let pdc = ValidatedPdcReader::open(&objs, "u/default/search/s1.pdc").await.unwrap();
        let f0 = pdc
            .read_frames(&objs, &codec, m0.pdc_block, m0.pdc_block)
            .await
            .unwrap();
        assert_eq!(f0[0].1[m0.pdc_slot as usize].text, "alpha beta alpha");

        // >= 5 MiB multipart split upload (> 5 MiB incompressible payload).
        let mut big_docs = Vec::new();
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut alphabet = String::with_capacity(64 * 1024);
        for i in 0..200u32 {
            alphabet.clear();
            for j in 0..60_000 {
                if j % 17 == 16 {
                    alphabet.push(' ');
                    continue;
                }
                state = state
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                let ch = (b'!' + ((state >> 56) as u8 % 94)) as char;
                alphabet.push(ch);
            }
            big_docs.push(SplitInputDoc {
                key: DocKey { at_ms: 10_000 + i64::from(i), sid: 1, seq: i, part: 0 },
                kind: SearchKind::Assistant,
                entry_id: None,
                rules_ver: RULES_VERSION,
                text: alphabet.clone(),
            });
        }
        let big = write_split_triplet(&codec, big_docs).unwrap();
        assert!(big.pdc_bytes.len() > MIN_MULTIPART_PART_BYTES);
        put_object_bytes::<_, crate::StoreError, _>(&objs, "u/default/search/big.pdc", big.pdc_bytes.clone(), &NoopUploadIdSink)
            .await
            .unwrap();
        {
            let calls = objs.multipart_calls.lock().unwrap();
            assert_eq!(calls.len(), 1);
            assert_eq!(calls[0].0, "u/default/search/big.pdc");
            let part_sizes = &calls[0].1;
            assert!(part_sizes.len() >= 2);
            for &sz in &part_sizes[..part_sizes.len() - 1] {
                assert_eq!(sz, MIN_MULTIPART_PART_BYTES);
            }
        }
        assert_eq!(
            objs.get_all("u/default/search/big.pdc").await.unwrap().len(),
            big.pdc_bytes.len()
        );
    }

    #[tokio::test]
    async fn begin_search_enforces_hot_scan_budget_with_503() {
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(|tx| init_schema(tx)).unwrap();
        meta.tx(|tx| {
            catalog::upsert_session(tx, &test_session_row("s1", "dev", Some("t"), 5))?;
            let docs: Vec<SearchDoc> = (0..5u32)
                .map(|seq| SearchDoc {
                    key: DocKey { at_ms: 1000 + i64::from(seq), sid: 1, seq, part: 0 },
                    kind: SearchKind::User,
                    entry_id: None,
                    rules_ver: RULES_VERSION,
                    text_xxh3: u64::from(seq) + 1,
                    scrubbed_text: "hello hot world".into(),
                })
                .collect();
            add_search_docs(tx, &docs)?;
            Ok(())
        })
        .unwrap();

        let cfg = EngineConfig {
            hot_scan_budget_bytes: 20,
            ..Default::default()
        };
        let clock = FixedClock(5000);
        let objs = MemoryObjects::default();
        let codec = RealZstd;
        let err = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams {
                q: Some("hello"),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
        assert!(is_search_busy(&err), "expected 503 SearchBusy, got {err:?}");

        let id_gen = SeqIdGen::new();
        flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
            .await
            .unwrap();
        let ok = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams {
                q: Some("hello"),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        match ok {
            SearchResults::Entries(page) => assert_eq!(page.items.len(), 5),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn search_deduplicates_duplicate_hot_dockeys_and_purges_after_empty_merge() {
        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = MemoryObjects::default();
        let codec = RealZstd;
        let clock = FixedClock(10_000);
        let id_gen = SeqIdGen::new();

        meta.tx(|tx| {
            catalog::upsert_session(tx, &test_session_row("s1", "mac", Some("t"), 1))?;
            let doc = SearchDoc {
                key: DocKey {
                    at_ms: 1_000,
                    sid: 1,
                    seq: 0,
                    part: 0,
                },
                kind: SearchKind::User,
                entry_id: Some("e0".into()),
                rules_ver: RULES_VERSION,
                text_xxh3: 1,
                scrubbed_text: "unique zebra token".into(),
            };
            // Insert same DocKey twice into search_hot (e.g. direct re-ingest).
            add_search_docs(tx, &[doc.clone(), doc])?;
            Ok(())
        })
        .unwrap();

        // Must return exactly 1 hit (zero duplicate DocKeys in hot scan).
        let res = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams {
                q: Some("zebra"),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        match res {
            SearchResults::Entries(page) => assert_eq!(page.items.len(), 1),
            other => panic!("unexpected {other:?}"),
        }

        // Flush, retract entire session, then sweep_search_tombstones -> 100%-dead merge swaps out
        // to 0 segments and purges the tombstone cleanly!
        let seg = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
            .await
            .unwrap()
            .unwrap();
        meta.tx(|tx| {
            crate::search_seam::retract_search(
                tx,
                crate::search_seam::Retraction::UpTo {
                    sid: 1,
                    seq: u32::MAX,
                },
                20_000,
            )?;
            Ok(())
        })
        .unwrap();

        let clock2 = FixedClock(25_000);
        let purged = sweep_search_tombstones(&cfg, &meta, &objs, &codec, &clock2, &id_gen, "default")
            .await
            .unwrap();
        assert_eq!(purged, 1);
        meta.read(|r| {
            assert!(catalog::list_index_segments(r)?.is_empty());
            assert!(catalog::list_dead_upto(r)?.is_empty());
            let retired = catalog::list_due_retired(r, 25_000 + cfg.grace_delete_ms, 50)?;
            assert_eq!(retired.len(), 3, "all 3 objects of {} must be retired", seg.id);
            Ok(())
        })
        .unwrap();
    }

    #[tokio::test]
    async fn run_search_retries_on_concurrent_merge_object_miss_when_catalog_rev_changes() {
        use std::sync::atomic::{AtomicBool, Ordering};

        struct SwapOnFirstGetObjects<'a> {
            inner: &'a MemoryObjects,
            meta: &'a RusqliteMeta,
            swapped: AtomicBool,
            old_seg_id: String,
        }

        impl Objects for SwapOnFirstGetObjects<'_> {
            async fn head_size(&self, key: &str) -> ObjResult<u64> {
                if key.contains(&self.old_seg_id) && !self.swapped.swap(true, Ordering::SeqCst) {
                    // Simulate concurrent empty merge + GC that removed `old_seg_id` and bumped catalog_rev.
                    let _ = self.meta.tx(|tx| {
                        catalog::delete_index_segments(tx, std::slice::from_ref(&self.old_seg_id))?;
                        catalog::bump_catalog_rev(tx)?;
                        Ok(())
                    });
                    let _ = self.inner.delete_batch(&[key.to_owned()]).await;
                }
                self.inner.head_size(key).await
            }
            crate::delegate_objects_methods!(
                put,
                create_multipart,
                upload_multipart_part,
                complete_multipart,
                abort_multipart,
                get_range,
                get_range_stream,
                get_stream,
                delete_batch,
                list_page,
            );
        }

        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = MemoryObjects::default();
        let codec = RealZstd;
        let clock = FixedClock(10_000);
        let id_gen = SeqIdGen::new();

        meta.tx(|tx| {
            catalog::upsert_session(tx, &test_session_row("s1", "mac", None, 1))?;
            add_search_docs(
                tx,
                &[SearchDoc {
                    key: DocKey {
                        at_ms: 1_000,
                        sid: 1,
                        seq: 0,
                        part: 0,
                    },
                    kind: SearchKind::User,
                    entry_id: None,
                    rules_ver: RULES_VERSION,
                    text_xxh3: 1,
                    scrubbed_text: "transient mirage token".into(),
                }],
            )?;
            Ok(())
        })
        .unwrap();

        let seg = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
            .await
            .unwrap()
            .unwrap();

        let racing_objs = SwapOnFirstGetObjects {
            inner: &objs,
            meta: &meta,
            swapped: AtomicBool::new(false),
            old_seg_id: seg.id,
        };
        let res = run_search(
            &cfg,
            &meta,
            &racing_objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams {
                q: Some("mirage"),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(racing_objs.swapped.load(Ordering::SeqCst));
        match res {
            SearchResults::Entries(page) => assert!(page.items.is_empty()),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn merge_deduplicates_duplicate_dockeys_keeping_newest_ulid_segment() {
        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = MemoryObjects::default();
        let codec = RealZstd;
        let id_gen = SeqIdGen::new();

        meta.tx(|tx| {
            catalog::upsert_session(tx, &test_session_row("s-dedup-merge", "mac", None, 2))?;
            // Older segment has BOTH a higher max_key (at_ms=9000) and the shared DocKey (at_ms=1000)
            // with stale text, so list_index_segments (max_key DESC) puts the older segment first.
            add_search_docs(
                tx,
                &[
                    SearchDoc {
                        key: DocKey {
                            at_ms: 9_000,
                            sid: 1,
                            seq: 1,
                            part: 0,
                        },
                        kind: SearchKind::User,
                        entry_id: Some("e1".into()),
                        rules_ver: RULES_VERSION,
                        text_xxh3: 1,
                        scrubbed_text: "anchor high key".into(),
                    },
                    SearchDoc {
                        key: DocKey {
                            at_ms: 1_000,
                            sid: 1,
                            seq: 0,
                            part: 0,
                        },
                        kind: SearchKind::User,
                        entry_id: Some("e0".into()),
                        rules_ver: RULES_VERSION,
                        text_xxh3: 2,
                        scrubbed_text: "staleversion token".into(),
                    },
                ],
            )?;
            Ok(())
        })
        .unwrap();

        let clock1 = FixedClock(10_000);
        let seg_old = flush_search_hot(&cfg, &meta, &objs, &codec, &clock1, &id_gen, "default", true)
            .await
            .unwrap()
            .unwrap();

        // Newer segment has a lower max_key (1000) and updated text for the same DocKey.
        meta.tx(|tx| {
            add_search_docs(
                tx,
                &[SearchDoc {
                    key: DocKey {
                        at_ms: 1_000,
                        sid: 1,
                        seq: 0,
                        part: 0,
                    },
                    kind: SearchKind::User,
                    entry_id: Some("e0".into()),
                    rules_ver: RULES_VERSION,
                    text_xxh3: 3,
                    scrubbed_text: "freshversion token".into(),
                }],
            )?;
            Ok(())
        })
        .unwrap();

        let clock2 = FixedClock(20_000);
        let seg_new = flush_search_hot(&cfg, &meta, &objs, &codec, &clock2, &id_gen, "default", true)
            .await
            .unwrap()
            .unwrap();
        assert!(seg_new.id > seg_old.id);
        assert!(seg_old.max_key > seg_new.max_key);

        let merged = merge_index_segments(
            &cfg,
            &meta,
            &objs,
            &codec,
            &FixedClock(30_000),
            &id_gen,
            "default",
            &[seg_old.id, seg_new.id],
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(merged.docs, 2);

        let fresh = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &FixedClock(30_000),
            "default",
            &SearchRequestParams {
                q: Some("freshversion"),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let stale = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &FixedClock(30_000),
            "default",
            &SearchRequestParams {
                q: Some("staleversion"),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        match (fresh, stale) {
            (SearchResults::Entries(f), SearchResults::Entries(s)) => {
                assert_eq!(f.items.len(), 1);
                assert!(s.items.is_empty());
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn build_snippet_matches_reference_oracle_and_scales_linearly_on_dense_hits() {
        use crate::tokenizer::{ParsedQuery, parse_search_query, tokenize};

        // Reference O(H^2) oracle operating on sorted hit instances.
        let oracle_snippet = |text: &str, tokens: &[crate::tokenizer::Token], q: &ParsedQuery, max_tokens: usize| -> String {
            let mut instances: Vec<(usize, u32, u32)> = Vec::new();
            for (pi, clause) in q.clauses.iter().enumerate() {
                if clause.is_unsatisfiable || clause.tokens.is_empty() {
                    continue;
                }
                let m = clause.tokens.len();
                if tokens.len() < m {
                    continue;
                }
                for i in 0..=(tokens.len() - m) {
                    let ok = clause.tokens.iter().enumerate().all(|(j, qt)| {
                        let t = &tokens[i + j].term;
                        if qt.is_prefix { t.starts_with(&qt.term) } else { t == &qt.term }
                    });
                    if ok {
                        let base = tokens[i].pos;
                        instances.push((pi, base, base + (m as u32) - 1));
                    }
                }
            }
            instances.sort_unstable_by_key(|&(pi, sp, ep)| (sp, ep, pi));
            let n_doc = tokens.len();
            let n_tok = max_tokens.clamp(1, 64);
            let bytes = text.as_bytes();
            let mut sentence_starts = vec![0usize];
            for (pos_idx, tok) in tokens.iter().enumerate().skip(1) {
                let s = tok.byte_range.start as usize;
                let mut i = s;
                while i > 0 && matches!(bytes[i - 1], b' ' | b'\t' | b'\n' | b'\r') {
                    i -= 1;
                }
                if i < s && i > 0 && matches!(bytes[i - 1], b'.' | b':') {
                    sentence_starts.push(pos_idx);
                }
            }
            let n_phrase = q.clauses.len().max(1);
            let mut seen = vec![false; n_phrase];
            let mut score_window = |start_pos: usize| -> (i64, Option<(usize, usize)>) {
                seen.fill(false);
                let end_pos = start_pos + n_tok;
                let mut score = 0i64;
                let mut first = None;
                let mut last = 0usize;
                for &(pi, sp, ep) in &instances {
                    let sp_u = sp as usize;
                    if sp_u >= start_pos && sp_u < end_pos {
                        score += if seen[pi] { 1 } else { 1000 };
                        seen[pi] = true;
                        if first.is_none() {
                            first = Some(sp_u);
                        }
                        last = last.max(ep as usize + 1);
                    }
                }
                (score, first.map(|f| (f, last)))
            };
            let mut best_start = 0usize;
            let mut best_score = -1i64;
            for &(_, sp, _) in &instances {
                let sp_u = sp as usize;
                let (sc, span) = score_window(sp_u);
                let adj = if let Some((first, last)) = span {
                    let span_len = last.saturating_sub(first);
                    let mut a = first as isize - ((n_tok as isize - span_len as isize) / 2);
                    if a + n_tok as isize > n_doc as isize {
                        a = n_doc as isize - n_tok as isize;
                    }
                    a.max(0) as usize
                } else {
                    sp_u
                };
                if sc > best_score {
                    best_score = sc;
                    best_start = adj;
                }
                if n_doc > n_tok {
                    let mut jj = 0usize;
                    while jj + 1 < sentence_starts.len() && sentence_starts[jj + 1] <= sp_u {
                        jj += 1;
                    }
                    let sent_start = sentence_starts[jj];
                    if sent_start < sp_u {
                        let (mut ssc, _) = score_window(sent_start);
                        ssc += if sent_start == 0 { 120 } else { 100 };
                        if ssc > best_score {
                            best_score = ssc;
                            best_start = sent_start;
                        }
                    }
                }
            }
            let win_end = (best_start + n_tok).min(n_doc);
            let win_byte_start = if best_start == 0 { 0 } else { tokens[best_start].byte_range.start as usize };
            let win_byte_end = if win_end >= n_doc { text.len() } else { tokens[win_end - 1].byte_range.end as usize };
            let mut mark_ranges: Vec<std::ops::Range<usize>> = Vec::new();
            for &(_, sp, ep) in &instances {
                let sp_u = sp as usize;
                let ep_u = ep as usize;
                if ep_u < best_start || sp_u >= win_end {
                    continue;
                }
                let cs = sp_u.max(best_start);
                let ce = ep_u.min(win_end - 1);
                mark_ranges.push(tokens[cs].byte_range.start as usize..tokens[ce].byte_range.end as usize);
            }
            mark_ranges.sort_by_key(|r| (r.start, r.end));
            let mut merged: Vec<std::ops::Range<usize>> = Vec::new();
            for r in mark_ranges {
                if let Some(last) = merged.last_mut()
                    && r.start <= last.end
                {
                    last.end = last.end.max(r.end);
                } else {
                    merged.push(r);
                }
            }
            let mut out = String::new();
            if best_start > 0 {
                out.push('…');
            }
            let mut cur = win_byte_start;
            for r in merged {
                let rs = r.start.max(cur).min(win_byte_end);
                let re = r.end.max(rs).min(win_byte_end);
                if rs > cur {
                    out.push_str(&text[cur..rs]);
                }
                if re > rs {
                    out.push(crate::fold::MARK_START);
                    out.push_str(&text[rs..re]);
                    out.push(crate::fold::MARK_END);
                }
                cur = re;
            }
            if cur < win_byte_end {
                out.push_str(&text[cur..win_byte_end]);
            }
            if win_end < n_doc {
                out.push('…');
            }
            out
        };

        let cases = [
            (
                "Intro sentence without hits here. Second sentence: alpha appears once then filler words one two three four five six seven eight nine ten. Third sentence: alpha beta gamma alpha beta near each other.",
                "alpha beta",
            ),
            (
                "alpha alpha alpha. word1 word2 word3 word4 word5 word6 word7 word8 word9 word10 word11 word12. Context: beta gamma delta alpha beta.",
                "alpha \"beta gamma\"",
            ),
            (
                "prefix0 one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twentyone twentytwo twentythree twentyfour. target hit at end alpha",
                "alpha",
            ),
        ];
        for (text, query) in cases {
            let tokens = tokenize(text);
            let q = parse_search_query(query, false).unwrap();
            for max_toks in [1usize, 8, 24] {
                assert_eq!(
                    build_snippet(text, &tokens, &q, max_toks),
                    oracle_snippet(text, &tokens, &q, max_toks),
                    "snippet mismatch on query={query:?} max_toks={max_toks}"
                );
            }
        }

        // Dense 20,000-hit document: O(H log H) completes cleanly well under 1s even in debug mode.
        let mut dense = String::with_capacity(140_000);
        for i in 0..10_000usize {
            if i % 25 == 0 {
                dense.push_str("Section: ");
            }
            dense.push_str("alpha beta ");
        }
        let tokens = tokenize(&dense);
        let q = parse_search_query("alpha beta", false).unwrap();
        let t0 = std::time::Instant::now();
        let snippet = build_snippet(&dense, &tokens, &q, SNIPPET_TOKENS);
        let elapsed = t0.elapsed();
        assert!(snippet.contains(crate::fold::MARK_START));
        assert!(
            elapsed.as_secs_f64() < 2.0,
            "20k-hit build_snippet unexpectedly slow (quadratic regression?): {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn prefix_lookup_caps_terms_range_bytes_and_allowed_sids_all() {
        use crate::search_index::codec::{MAX_PHRASE_PREFIX_TERMS, MAX_PREFIX_TERMS};
        use crate::search_index::pipeline::AllowedSids;

        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = MemoryObjects::default();
        let codec = RealZstd;
        let clock = FixedClock(10_000);
        let id_gen = SeqIdGen::new();

        meta.tx(|tx| {
            catalog::upsert_session(tx, &test_session_row("s-pfx", "mac", Some("pfx"), 320))?;
            let docs: Vec<SearchDoc> = (0..320u32)
                .map(|i| SearchDoc {
                    key: DocKey {
                        at_ms: 1_000 + i64::from(i),
                        sid: 1,
                        seq: i,
                        part: 0,
                    },
                    kind: SearchKind::User,
                    entry_id: None,
                    rules_ver: RULES_VERSION,
                    text_xxh3: u64::from(i) + 1,
                    scrubbed_text: format!("anchor pfx{i:03} extra"),
                })
                .collect();
            add_search_docs(tx, &docs)?;
            Ok(())
        })
        .unwrap();

        let seg = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
            .await
            .unwrap()
            .unwrap();
        let (pix_key, _, _) = crate::index_triplet_keys("default", &seg.id);
        let pix = PixReader::open(&objs, &pix_key).await.unwrap();

        let default_terms = pix.lookup_prefix(&objs, b"pfx").await.unwrap();
        assert_eq!(default_terms.len(), MAX_PREFIX_TERMS);
        assert!(default_terms.iter().all(|(t, _)| t.starts_with(b"pfx")));

        let tighter = pix
            .lookup_prefix_bounded(&objs, b"pfx", MAX_PHRASE_PREFIX_TERMS, 1024)
            .await
            .unwrap();
        assert!(tighter.len() <= MAX_PHRASE_PREFIX_TERMS);
        assert!(!tighter.is_empty());

        // Phrase + prefix query (unclosed quote + prefix=true) succeeds cleanly under the tighter
        // MAX_PHRASE_PREFIX_TERMS (32) cap.
        let phrase_res = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams {
                q: Some("\"anchor pfx"),
                prefix: Some("1"),
                limit: Some(50),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        match phrase_res {
            SearchResults::Entries(page) => {
                assert_eq!(
                    page.items.len(),
                    MAX_PHRASE_PREFIX_TERMS,
                    "phrase+prefix must be capped at MAX_PHRASE_PREFIX_TERMS ({MAX_PHRASE_PREFIX_TERMS})"
                );
            }
            other => panic!("unexpected {other:?}"),
        }

        // Unfiltered Owner search uses AllowedSids::All (serde round-trips as "*"), while
        // filtered/exclude_hidden/Public searches materialize a Bitmap.
        let q = crate::tokenizer::parse_search_query("anchor", false).unwrap();
        let unfiltered_req = parse_search_request(&SearchRequestParams {
            q: Some("anchor"),
            ..Default::default()
        })
        .unwrap();
        let plan_all = meta
            .read(|r| Ok(begin_search(r, &cfg, &clock, "default", &unfiltered_req, Some(&q))?))
            .unwrap();
        assert_eq!(plan_all.allowed_sids, AllowedSids::All);
        let rt_plan: SearchPlan =
            serde_json::from_str(&serde_json::to_string(&plan_all).unwrap()).unwrap();
        assert_eq!(rt_plan.allowed_sids, AllowedSids::All);
        assert!(
            serde_json::from_str::<AllowedSids>("null").is_err(),
            "JSON null must fail closed instead of widening to AllowedSids::All"
        );

        let filtered_req = parse_search_request(&SearchRequestParams {
            q: Some("anchor"),
            device: Some("mac"),
            ..Default::default()
        })
        .unwrap();
        let plan_bm = meta
            .read(|r| Ok(begin_search(r, &cfg, &clock, "default", &filtered_req, Some(&q))?))
            .unwrap();
        assert!(matches!(plan_bm.allowed_sids, AllowedSids::Bitmap(_)));
    }

    #[tokio::test]
    async fn flush_hot_force_all_respects_budget_and_compaction_kway_merge_with_dict_spill() {
        use crate::search_index::ops::{
            commit_compact_splits_tx, execute_compact_splits_with_dict_spill_threshold,
            plan_compact_splits_tx, plan_flush_hot_tx,
        };
        use crate::traits::MetaIntentSink;

        let cfg = EngineConfig {
            flush_hot_bytes: 12_000,
            ..Default::default()
        };
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = MemoryObjects::default();
        let codec = RealZstd;
        let clock = FixedClock(10_000);
        let id_gen = SeqIdGen::new();

        // 1. Verify force_all=true strictly respects cfg.flush_hot_bytes (never usize::MAX) and
        //    poison-job byte_budget_override halving shrinks the batch further.
        let pad = "w".repeat(3_500);
        meta.tx(|tx| {
            catalog::upsert_session(tx, &test_session_row("s-budget", "mac", None, 20))?;
            let docs: Vec<SearchDoc> = (0..20u32)
                .map(|i| SearchDoc {
                    key: DocKey {
                        at_ms: 1_000 + i64::from(i),
                        sid: 1,
                        seq: i,
                        part: 0,
                    },
                    kind: SearchKind::User,
                    entry_id: None,
                    rules_ver: RULES_VERSION,
                    text_xxh3: u64::from(i) + 1,
                    scrubbed_text: format!("budgetdoc{i:02} {pad}"),
                })
                .collect();
            add_search_docs(tx, &docs)?;
            Ok(())
        })
        .unwrap();

        let plan_default = meta
            .tx(|tx| Ok(plan_flush_hot_tx(tx, &cfg, 10_000, &id_gen, true, None, None)?))
            .unwrap()
            .unwrap();
        assert!(plan_default.has_more, "force_all must remain bounded by cfg.flush_hot_bytes");
        assert!(plan_default.rows.len() < 20);
        // Release the lease and verify halved override yields an even smaller plan.
        meta.tx(|tx| catalog::delete_flush_lease(tx, &plan_default.lease_id))
            .unwrap();
        let plan_halved = meta
            .tx(|tx| Ok(plan_flush_hot_tx(tx, &cfg, 10_000, &id_gen, true, None, Some(6_000))?))
            .unwrap()
            .unwrap();
        assert!(plan_halved.rows.len() < plan_default.rows.len());
        meta.tx(|tx| catalog::delete_flush_lease(tx, &plan_halved.lease_id))
            .unwrap();

        // Drain all 20 docs through repeated bounded flushes.
        let mut flushes = 0usize;
        while flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
            .await
            .unwrap()
            .is_some()
        {
            flushes += 1;
            assert!(flushes <= 20, "bounded flush loop failed to drain");
        }
        assert!(flushes >= 3, "expected multiple bounded flushes, got {flushes}");

        // 2. Build 4 overlapping splits with 180 docs sharing `"commonterm"` (crossing 128-doc
        //    posting/.ppos blocks) + unique vocabulary, then compact with a tiny dict-spill
        //    threshold (256 B) to force DictSpillState spill + streaming copy into `.pix`.
        let cfg_merge = EngineConfig::default();
        let meta2 = RusqliteMeta::in_memory().unwrap();
        meta2.tx(init_schema).unwrap();
        let objs2 = MemoryObjects::default();
        let id_gen2 = SeqIdGen::new();

        meta2
            .tx(|tx| {
                catalog::upsert_session(tx, &test_session_row("s-merge", "mac", None, 200))?;
                Ok(())
            })
            .unwrap();

        let mut seg_ids = Vec::new();
        for batch in 0..4u32 {
            meta2
                .tx(|tx| {
                    let docs: Vec<SearchDoc> = (0..45u32)
                        .map(|j| {
                            let seq = j * 4 + batch;
                            let mut text = format!(
                                "commonterm phrasehit uniq_{seq:04} batch_{batch} "
                            );
                            for k in 0..40u32 {
                                let h = seq.wrapping_mul(2_654_435_761) ^ k.wrapping_mul(40_503);
                                text.push_str(&format!("t{h:08x}_{k:02}_{seq:04} "));
                            }
                            text.push_str("commonterm");
                            SearchDoc {
                                key: DocKey {
                                    at_ms: 5_000 + i64::from(seq) * 10,
                                    sid: 1,
                                    seq,
                                    part: 0,
                                },
                                kind: SearchKind::Assistant,
                                entry_id: None,
                                rules_ver: RULES_VERSION,
                                text_xxh3: u64::from(seq) + 1,
                                scrubbed_text: text,
                            }
                        })
                        .collect();
                    add_search_docs(tx, &docs)?;
                    Ok(())
                })
                .unwrap();
            let seg = flush_search_hot(
                &cfg_merge,
                &meta2,
                &objs2,
                &codec,
                &FixedClock(20_000 + i64::from(batch) * 1_000),
                &id_gen2,
                "default",
                true,
            )
            .await
            .unwrap()
            .unwrap();
            seg_ids.push(seg.id);
        }

        let compact_plan = meta2
            .tx(|tx| {
                Ok(plan_compact_splits_tx(
                    tx,
                    &cfg_merge,
                    30_000,
                    &id_gen2,
                    &seg_ids,
                    false,
                    usize::MAX,
                    usize::MAX,
                )?)
            })
            .unwrap()
            .unwrap();
        let sink = MetaIntentSink(&meta2);
        let outcome = execute_compact_splits_with_dict_spill_threshold(
            &cfg_merge,
            "default",
            &compact_plan,
            &objs2,
            &codec,
            &FixedClock(30_000),
            &id_gen2,
            &sink,
            256,
        )
        .await
        .unwrap();
        let (merged_seg, _) = meta2
            .tx(|tx| Ok(commit_compact_splits_tx(tx, &cfg_merge, "default", &outcome, 30_000)?))
            .unwrap();
        let merged_seg = merged_seg.expect("merged segment expected");
        assert_eq!(merged_seg.docs, 180);

        // Verify zero leftover object_intents, retired spill staging key recorded, and zero
        // leftover spill objects under staging/ or idx/.
        let expected_spill_key = crate::staging_key("default", &outcome.out_segment_id);
        meta2
            .read(|r| {
                let remaining_intents = r
                    .query_opt("SELECT COUNT(*) FROM object_intents", &[])?
                    .unwrap()
                    .get_i64(0)?;
                assert_eq!(remaining_intents, 0);
                let retired_now = catalog::list_due_retired(r, 30_000, 100)?;
                assert!(
                    retired_now.iter().any(|row| row.key_or_prefix == expected_spill_key),
                    "expected retired staging spill key {expected_spill_key}, got {retired_now:?}"
                );
                Ok(())
            })
            .unwrap();
        let staging_keys = objs2
            .list_page("u/default/staging/", None, 100)
            .await
            .unwrap()
            .keys;
        assert!(
            staging_keys.is_empty(),
            "spilled dict staging object must be deleted: {staging_keys:?}"
        );
        let idx_keys = objs2.list_page("u/default/idx/", None, 100).await.unwrap().keys;
        assert!(
            !idx_keys.iter().any(|k| k.ends_with(".dict.tmp")),
            "no .dict.tmp spill object should exist under idx/: {idx_keys:?}"
        );

        // Verify merged split serves exact multi-block phrase queries & unique terms.
        let phrase = run_search(
            &cfg_merge,
            &meta2,
            &objs2,
            &codec,
            &FixedClock(31_000),
            "default",
            &SearchRequestParams {
                q: Some("\"commonterm phrasehit\""),
                limit: Some(50),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        match phrase {
            SearchResults::Entries(page) => {
                assert_eq!(page.items.len(), 50);
                assert!(page.next_cursor.is_some());
            }
            other => panic!("unexpected {other:?}"),
        }
        let uniq = run_search(
            &cfg_merge,
            &meta2,
            &objs2,
            &codec,
            &FixedClock(31_000),
            "default",
            &SearchRequestParams {
                q: Some("uniq_0179"),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        match uniq {
            SearchResults::Entries(page) => assert_eq!(page.items.len(), 1),
            other => panic!("unexpected {other:?}"),
        }
    }
}
