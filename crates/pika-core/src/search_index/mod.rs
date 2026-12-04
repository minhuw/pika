//! `ObjectSearchIndex`: object-storage inverted search engine (`.pix`, `.ppos`, `.pdc`)
//! with CAS `'flush'`, size-tiered `'merge'`, `<= 24 h` zero-R2-read tombstone purge,
//! layout-invariant BM25 & `sort=newest`, `group=session` + visibility-stopped `exclude`,
//! and all-caller `.pdc` sibling-scope query-time scrubbing (`RFC-001` §1.2, `RFC-003`).

pub mod codec;
pub mod ops;
pub mod pipeline;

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
        MIN_MULTIPART_PART_BYTES, Meta, ObjResult, ObjectListPage, Objects, put_object_bytes,
        validate_multipart_part_sizes,
    };
    use std::cell::RefCell;

    #[derive(Default)]
    struct MultipartSpyObjects {
        inner: MemoryObjects,
        multipart_calls: RefCell<Vec<(String, Vec<usize>)>>,
    }

    impl Objects for MultipartSpyObjects {
        async fn head_size(&self, key: &str) -> ObjResult<u64> {
            self.inner.head_size(key).await
        }
        async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
            self.inner.put(key, data).await
        }
        async fn put_multipart<I>(&self, key: &str, parts: I) -> ObjResult<()>
        where
            I: IntoIterator<Item = Vec<u8>>,
        {
            let collected: Vec<Vec<u8>> = parts.into_iter().collect();
            let sizes: Vec<usize> = collected.iter().map(Vec::len).collect();
            validate_multipart_part_sizes(&sizes)?;
            self.multipart_calls
                .borrow_mut()
                .push((key.to_owned(), sizes));
            self.inner.put_multipart(key, collected).await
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
        ) -> ObjResult<crate::traits::MultipartUploadedPart> {
            self.inner
                .upload_multipart_part(key, upload_id, part_number, data)
                .await
        }
        async fn complete_multipart(
            &self,
            key: &str,
            upload_id: &str,
            parts: &[crate::traits::MultipartUploadedPart],
        ) -> ObjResult<()> {
            let sizes: Vec<usize> = parts.iter().map(|p| p.size).collect();
            validate_multipart_part_sizes(&sizes)?;
            self.multipart_calls
                .borrow_mut()
                .push((key.to_owned(), sizes));
            self.inner.complete_multipart(key, upload_id, parts).await
        }
        async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
            self.inner.abort_multipart(key, upload_id).await
        }
        async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
            self.inner.get_range(key, start, end_exclusive).await
        }
        async fn get_stream(
            &self,
            key: &str,
            on_chunk: &mut impl FnMut(&[u8]) -> anyhow::Result<()>,
        ) -> ObjResult<()> {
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
        ) -> ObjResult<ObjectListPage> {
            self.inner.list_page(prefix, cursor, limit).await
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
        put_object_bytes(&objs, "u/default/search/s1.pix", built.pix_bytes.clone())
            .await
            .unwrap();
        put_object_bytes(&objs, "u/default/search/s1.ppos", built.ppos_bytes.clone())
            .await
            .unwrap();
        put_object_bytes(&objs, "u/default/search/s1.pdc", built.pdc_bytes.clone())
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

        let pdc = PdcReader::open(&objs, "u/default/search/s1.pdc").await.unwrap();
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
        put_object_bytes(&objs, "u/default/search/big.pdc", big.pdc_bytes.clone())
            .await
            .unwrap();
        {
            let calls = objs.multipart_calls.borrow();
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
            catalog::upsert_session(
                tx,
                &SessionCatalogRow {
                    sid: 1,
                    id: "s1".into(),
                    device: "dev".into(),
                    kind: "agent".into(),
                    project: Some("proj".into()),
                    project_key: None,
                    cwd: None,
                    name: None,
                    title: Some("t".into()),
                    first_prompt: None,
                    version: Some(3),
                    header_parent: None,
                    started_at: Some(1000),
                    last_at: 2000,
                    entry_count: 5,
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
                },
            )?;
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
            catalog::upsert_session(
                tx,
                &SessionCatalogRow {
                    sid: 1,
                    id: "s1".into(),
                    device: "mac".into(),
                    kind: "agent".into(),
                    project: Some("proj".into()),
                    project_key: None,
                    cwd: None,
                    name: None,
                    title: Some("t".into()),
                    first_prompt: None,
                    version: Some(3),
                    header_parent: None,
                    started_at: Some(1_000),
                    last_at: 2_000,
                    entry_count: 1,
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
                },
            )?;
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
        use std::cell::Cell;

        struct SwapOnFirstGetObjects<'a> {
            inner: &'a MemoryObjects,
            meta: &'a RusqliteMeta,
            swapped: Cell<bool>,
            old_seg_id: String,
        }

        impl Objects for SwapOnFirstGetObjects<'_> {
            async fn head_size(&self, key: &str) -> ObjResult<u64> {
                if !self.swapped.get() && key.contains(&self.old_seg_id) {
                    self.swapped.set(true);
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
            async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
                self.inner.put(key, data).await
            }
            async fn put_multipart<I>(&self, key: &str, parts: I) -> ObjResult<()>
            where
                I: IntoIterator<Item = Vec<u8>>,
            {
                self.inner.put_multipart(key, parts).await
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
            ) -> ObjResult<crate::traits::MultipartUploadedPart> {
                self.inner
                    .upload_multipart_part(key, upload_id, part_number, data)
                    .await
            }
            async fn complete_multipart(
                &self,
                key: &str,
                upload_id: &str,
                parts: &[crate::traits::MultipartUploadedPart],
            ) -> ObjResult<()> {
                self.inner.complete_multipart(key, upload_id, parts).await
            }
            async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
                self.inner.abort_multipart(key, upload_id).await
            }
            async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
                self.inner.get_range(key, start, end_exclusive).await
            }
            async fn get_stream(
                &self,
                key: &str,
                on_chunk: &mut impl FnMut(&[u8]) -> anyhow::Result<()>,
            ) -> ObjResult<()> {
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
            ) -> ObjResult<ObjectListPage> {
                self.inner.list_page(prefix, cursor, limit).await
            }
        }

        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = MemoryObjects::default();
        let codec = RealZstd;
        let clock = FixedClock(10_000);
        let id_gen = SeqIdGen::new();

        meta.tx(|tx| {
            catalog::upsert_session(
                tx,
                &SessionCatalogRow {
                    sid: 1,
                    id: "s1".into(),
                    device: "mac".into(),
                    kind: "agent".into(),
                    project: Some("proj".into()),
                    project_key: None,
                    cwd: None,
                    name: None,
                    title: None,
                    first_prompt: None,
                    version: Some(3),
                    header_parent: None,
                    started_at: Some(1_000),
                    last_at: 2_000,
                    entry_count: 1,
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
                },
            )?;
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
            swapped: Cell::new(false),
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
        assert!(racing_objs.swapped.get());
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
            catalog::upsert_session(
                tx,
                &SessionCatalogRow {
                    sid: 1,
                    id: "s-dedup-merge".into(),
                    device: "mac".into(),
                    kind: "agent".into(),
                    project: Some("proj".into()),
                    project_key: None,
                    cwd: None,
                    name: None,
                    title: None,
                    first_prompt: None,
                    version: Some(3),
                    header_parent: None,
                    started_at: Some(1_000),
                    last_at: 2_000,
                    entry_count: 2,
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
                },
            )?;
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
}
