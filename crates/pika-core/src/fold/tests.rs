use super::*;
use crate::catalog::{self, SessionCatalogRow, SessionLinkRow, init_schema};
use crate::redact::RULES_VERSION;
use crate::search_seam::{DocKey, SearchDoc, SearchKind, add_search_docs};
use crate::traits::Meta;
use crate::traits::test_support::RusqliteMeta;

#[test]
fn retract_dream_subtree_uses_entry_count_before_stream_line_count_updated() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(init_schema).unwrap();

    meta.tx(|tx| {
        // Simulate mid-ingest state: stream row still has line_count = 0 while `sessions`
        // already recorded entry_count = 3 and search_hot holds seq 0..=2.
        let sr = catalog::insert_stream(tx, "session:s-dream", "session", "mac", None)?;
        catalog::upsert_session(
            tx,
            &SessionCatalogRow {
                sid: sr.id,
                id: "s-dream".into(),
                device: "mac".into(),
                kind: "agent".into(),
                project: Some("proj".into()),
                project_id: None,
                project_id_explicit: false,
                project_key: None,
                cwd: None,
                name: None,
                title: None,
                first_prompt: None,
                version: Some(3),
                header_parent: None,
                started_at: Some(1_000),
                last_at: 3_000,
                entry_count: 3,
                turn_count: 1,
                models_json: "[]".into(),
                input: 0,
                output: 0,
                cache_read: 0,
                cache_write: 0,
                cost: 0.0,
                parent_session_id: None,
                is_child_link: false,
                link: Some(r#"{"agentType":"memory-dream"}"#.into()),
                child_count: 0,
                herder_run_id: None,
                repository: None,
                price_gen: 0,
            },
        )?;
        catalog::upsert_session_link(
            tx,
            &SessionLinkRow {
                sid: sr.id,
                source: "entry".into(),
                seq: Some(2),
                kind: Some("subagent".into()),
                parent_session_id: None,
                parent_session_file: None,
                parent_tool_call_id: None,
                agent_id: None,
                parent_agent_id: None,
                workflow_id: None,
                agent_type: Some(MEMORY_DREAM_AGENT_TYPE.into()),
                description: None,
                herder_run_id: None,
                herder_step_key: None,
                herder_step_id: None,
                herder_role: None,
                herder_attempt: None,
                herder_launch: None,
                data: Some(r#"{"agentType":"memory-dream"}"#.into()),
            },
        )?;
        let docs: Vec<SearchDoc> = (0..3u32)
            .map(|seq| SearchDoc {
                key: DocKey {
                    at_ms: 1_000 + i64::from(seq),
                    sid: u32::try_from(sr.id).unwrap(),
                    seq,
                    part: 0,
                },
                rules_ver: RULES_VERSION,
                kind: SearchKind::User,
                entry_id: None,
                text_xxh3: u64::from(seq) + 1,
                scrubbed_text: format!("secret dream line {seq}"),
            })
            .collect();
        add_search_docs(tx, &docs)?;

        retract_dream_subtree(tx, "s-dream", 5_000)?;

        assert!(catalog::is_session_dream(tx, sr.id)?);
        assert!(catalog::is_session_hidden(tx, "s-dream")?);
        let hot_left = tx
            .query_opt("SELECT COUNT(*) FROM search_hot", &[])?
            .unwrap()
            .get_i64(0)?;
        assert_eq!(hot_left, 0, "all search_hot docs must be retracted");
        let dead = catalog::list_dead_upto(tx)?;
        assert_eq!(dead.len(), 1);
        assert_eq!(dead[0].sid, u32::try_from(sr.id).unwrap());
        assert_eq!(dead[0].upto_seq, 2);
        assert_ne!(dead[0].upto_seq, u32::MAX);
        Ok(())
    })
    .unwrap();
}

#[test]
fn herder_fold_evicts_terminal_steps_and_bounds_concurrent_open_steps() {
    use crate::EngineConfig;
    use crate::catalog::FOLD_MAX_BYTES;
    use crate::pdx::PdxStreamKind;

    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(init_schema).unwrap();
    let cfg = EngineConfig::default();

    let make_line = |seq: u32, payload: serde_json::Value| -> ExtractedLine {
        let raw = payload.to_string();
        extract_line(PdxStreamKind::HerderJournal, seq, u64::from(seq) * 100, &raw, &cfg)
    };

    meta.tx(|tx| {
        let sr = catalog::insert_stream(tx, "herder:run-bound", "herder", "mac", None)?;
        let FoldState::Herder(mut fold) = FoldState::new_herder("run-bound".to_owned(), "mac".to_owned()) else {
            unreachable!();
        };
        let mut seq = 0u32;

        // 1. 60 sequential steps with 4 KiB tasks & 2 KiB errors -> terminal steps evicted from
        //    `open_steps`, keeping `streams.fold` tiny (< 2 KiB) while preserving all 60 rows.
        let big_task = "T".repeat(3_800);
        let big_err = "E".repeat(2_000);
        let start_line = make_line(
            seq,
            serde_json::json!({"t": "run.started", "at": 1_000, "title": "Huge run", "repo": "/work/repo"}),
        );
        seq += 1;
        fold_herder_lines(tx, sr.id, None, &mut fold, &[&start_line])?;

        for i in 0..60u32 {
            let key = format!("seq-step-{i:03}");
            let s_line = make_line(
                seq,
                serde_json::json!({
                    "t": "step.started",
                    "at": 2_000 + i64::from(i) * 10,
                    "key": key,
                    "id": format!("id-{i}"),
                    "task": format!("{big_task}-{i}"),
                    "role": "worker",
                    "attempt": 1
                }),
            );
            seq += 1;
            let end_line = if i % 3 == 0 {
                make_line(
                    seq,
                    serde_json::json!({
                        "t": "step.failed",
                        "at": 2_005 + i64::from(i) * 10,
                        "key": key,
                        "attempt": 1,
                        "message": format!("{big_err}-{i}")
                    }),
                )
            } else {
                make_line(
                    seq,
                    serde_json::json!({
                        "t": "step.completed",
                        "at": 2_005 + i64::from(i) * 10,
                        "key": key,
                        "attempt": 1,
                        "status": "ok",
                        "commit": format!("{i:040x}")
                    }),
                )
            };
            seq += 1;
            fold_herder_lines(tx, sr.id, None, &mut fold, &[&s_line, &end_line])?;
        }

        assert!(fold.open_steps.is_empty(), "terminal steps must be evicted from open_steps");
        assert_eq!(fold.step_count, 60);
        let encoded_seq = FoldState::Herder(fold.clone()).encode_bounded()?;
        assert!(
            encoded_seq.len() < 2_048,
            "sequential 60-step fold should stay compact, got {} B",
            encoded_seq.len()
        );

        // 2. 20 concurrent open running steps (~80 KiB uncompressed) -> `encode_bounded` trims
        //    `open_steps` cleanly under 16 KiB `FOLD_MAX_BYTES` instead of failing with PayloadTooLarge.
        let mut open_first_seqs = Vec::new();
        for i in 0..20u32 {
            let key = format!("open-step-{i:03}");
            let s_line = make_line(
                seq,
                serde_json::json!({
                    "t": "step.started",
                    "at": 10_000 + i64::from(i) * 10,
                    "key": key,
                    "id": format!("oid-{i}"),
                    "task": format!("{big_task}-open-{i}"),
                    "role": "worker",
                    "attempt": 1
                }),
            );
            open_first_seqs.push((key, seq));
            seq += 1;
            fold_herder_lines(tx, sr.id, None, &mut fold, &[&s_line])?;
        }
        assert_eq!(fold.open_steps.len(), 20);
        assert_eq!(fold.step_count, 80);

        let encoded_bounded = FoldState::Herder(fold).encode_bounded()?;
        assert!(
            encoded_bounded.len() <= FOLD_MAX_BYTES,
            "bounded herder fold {} B > {FOLD_MAX_BYTES} B",
            encoded_bounded.len()
        );
        let FoldState::Herder(mut decoded) = FoldState::decode(&encoded_bounded)? else {
            panic!("expected Herder FoldState");
        };
        assert!(
            decoded.open_steps.len() < 20,
            "expected oldest concurrent open_steps trimmed, still had {}",
            decoded.open_steps.len()
        );

        // 3. Completing an oldest step that was trimmed from `open_steps` must reload its task,
        //    first_seq, and started_at from `herder_steps` without double-counting `step_count`.
        let (evicted_key, evicted_first_seq) = &open_first_seqs[0];
        assert!(!decoded.open_steps.iter().any(|s| s.key == *evicted_key));
        let complete_evicted = make_line(
            seq,
            serde_json::json!({
                "t": "step.completed",
                "at": 20_000,
                "key": evicted_key,
                "attempt": 1,
                "status": "ok",
                "commit": "abcdef0123456789"
            }),
        );
        fold_herder_lines(tx, sr.id, None, &mut decoded, &[&complete_evicted])?;
        assert_eq!(decoded.step_count, 80, "reloaded step must not double-count step_count");
        let row = catalog::get_herder_step(tx, sr.id, evicted_key)?.unwrap();
        assert_eq!(row.status, "ok");
        assert_eq!(row.first_seq, i64::from(*evicted_first_seq));
        assert_eq!(row.started_at, Some(10_000));
        assert_eq!(row.ended_at, Some(20_000));
        assert!(
            row.task.as_deref().is_some_and(|t| t.starts_with(&big_task)),
            "original 3.8 KiB task must be preserved from catalog on completion"
        );
        Ok(())
    })
    .unwrap();
}
