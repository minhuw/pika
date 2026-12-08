use super::*;
use crate::catalog::{self, SessionCatalogRow, SessionLinkRow, init_schema};
use crate::redact::RULES_VERSION;
use crate::search_seam::{DocKey, SearchDoc, SearchKind, add_search_docs};
use crate::traits::Meta;
use crate::traits::test_support::RusqliteMeta;

#[test]
fn refresh_hidden_and_dream_retracts_using_entry_count_before_stream_line_count_updated() {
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

        refresh_hidden_and_dream(tx, "s-dream", 5_000)?;

        assert!(
            tx.query_opt(
                "SELECT 1 FROM session_dream WHERE sid = ?1",
                &[crate::traits::SqlVal::Int(sr.id)]
            )?
            .is_some()
        );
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
