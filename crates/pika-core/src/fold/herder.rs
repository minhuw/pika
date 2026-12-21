use anyhow::anyhow;

use super::parse::{
    ExtractedLine, HerderLineFact, HerderStepFact, LineFactPayload, TailLineFacts,
};
use super::state::recompute_herder_meta_fields;
use crate::catalog::{self, HerderRunCatalogRow, HerderStepCatalogRow};
use crate::pdx::{HerderFoldCheckpoint, HerderStepCheckpoint};
use crate::traits::MetaTx;
use crate::{CoreError, CoreResult};

pub(super) fn extract_herder_line(
    seq: u32,
    offset: u64,
    wire_len: u32,
    get_str: impl Fn(&str, usize) -> Option<String>,
    get_int: impl Fn(&str) -> Option<i64>,
    get_time: impl Fn(&str) -> Option<i64>,
) -> ExtractedLine {
    let t = get_str("t", 128);
    let at = get_time("at");
    let step = match t.as_deref() {
        Some(kind_str @ ("step.started" | "step.completed" | "step.failed")) => {
            get_str("key", 512).map(|key| HerderStepFact {
                kind: kind_str.to_owned(),
                key,
                id: get_str("id", 256),
                task: get_str("task", 4096),
                role: get_str("role", 128),
                label: get_str("label", 512),
                phase: get_str("phase", 128),
                attempt: get_int("attempt"),
                launch: get_int("launch"),
                session_id: get_str("sessionId", 256),
                session_file: get_str("sessionFile", 1024),
                status: get_str("status", 128),
                commit_sha: get_str("commit", 128),
                error_class: get_str("errorClass", 256),
                message: get_str("message", 4096),
            })
        }
        _ => None,
    };
    let is_run_started = t.as_deref() == Some("run.started");
    ExtractedLine {
        facts: TailLineFacts {
            seq,
            offset,
            wire_len,
            entry_id: None,
            parent_id: None,
            entry_type: t.clone().unwrap_or_else(|| "invalid".to_owned()),
            role: None,
            custom_type: None,
            ts: at,
            tool_call_ids: Vec::new(),
            rehydrate_from_raw: false,
            payload: LineFactPayload::Herder(HerderLineFact {
                t: t.clone(),
                at,
                title: is_run_started.then(|| get_str("title", 1024)).flatten(),
                repo_path: is_run_started.then(|| get_str("repo", 1024)).flatten(),
                base: is_run_started.then(|| get_str("base", 256)).flatten(),
                session_id: is_run_started.then(|| get_str("sessionId", 256)).flatten(),
                sha256: matches!(t.as_deref(), Some("goal.approved" | "plan.updated"))
                    .then(|| get_str("sha256", 128))
                    .flatten(),
                verdict: (t.as_deref() == Some("verify.completed"))
                    .then(|| get_str("verdict", 256))
                    .flatten(),
                finished_status: (t.as_deref() == Some("run.finished"))
                    .then(|| get_str("status", 128))
                    .flatten(),
                step,
            }),
        },
        assistant_tool_calls: Vec::new(),
        tool_call_count: 0,
        doc_drafts: Vec::new(),
        tool_call_part_overflows: 0,
    }
}

/// Folds newly appended Herder journal lines inside `Meta::tx`.
pub fn fold_herder_lines(
    tx: &mut dyn MetaTx,
    stream_id: i64,
    meta_json: Option<&str>,
    fold: &mut HerderFoldCheckpoint,
    lines: &[&ExtractedLine],
) -> CoreResult<()> {
    for line in lines {
        let f = &line.facts;
        let LineFactPayload::Herder(hf) = &f.payload else {
            return Err(CoreError::Internal(anyhow!(
                "session fact passed to fold_herder_lines"
            )));
        };
        fold.event_count = f.seq.saturating_add(1);
        if let Some(at) = hf.at {
            fold.last_at = fold.last_at.max(at);
            if fold.started_at.is_none() {
                fold.started_at = Some(at);
            }
        }
        match hf.t.as_deref().unwrap_or("") {
            "run.started" => {
                if fold.title.is_none() {
                    fold.title = hf.title.clone();
                    fold.repo_path = hf.repo_path.clone();
                    fold.base = hf.base.clone();
                }
                if hf.session_id.is_some() {
                    fold.session_id = hf.session_id.clone();
                }
            }
            "goal.approved" => {
                fold.goal_approved = true;
                fold.goal_sha256 = hf.sha256.clone();
            }
            "plan.updated" => {
                fold.plan_sha256 = hf.sha256.clone();
            }
            "step.started" | "step.completed" | "step.failed" => {
                if let Some(st) = &hf.step {
                    let pos = fold.open_steps.iter().position(|s| s.key == st.key);
                    let mut step = match pos {
                        Some(idx) => fold.open_steps[idx].clone(),
                        None => match catalog::get_herder_step(tx, stream_id, &st.key)? {
                            Some(existing) => HerderStepCheckpoint {
                                key: existing.key,
                                id: existing.id,
                                task: existing.task,
                                role: existing.role,
                                label: existing.label,
                                phase: existing.phase,
                                status: existing.status,
                                attempts: existing.attempts,
                                launch: existing.launch,
                                session_id: existing.session_id,
                                session_file: existing.session_file,
                                commit_sha: existing.commit_sha,
                                error: existing.error,
                                started_at: existing.started_at,
                                ended_at: existing.ended_at,
                                first_seq: u32::try_from(existing.first_seq).unwrap_or(f.seq),
                            },
                            None => {
                                fold.step_count = fold.step_count.saturating_add(1);
                                HerderStepCheckpoint {
                                    key: st.key.clone(),
                                    id: None,
                                    task: None,
                                    role: None,
                                    label: None,
                                    phase: None,
                                    status: String::new(),
                                    attempts: 0,
                                    launch: None,
                                    session_id: None,
                                    session_file: None,
                                    commit_sha: None,
                                    error: None,
                                    started_at: None,
                                    ended_at: None,
                                    first_seq: f.seq,
                                }
                            }
                        },
                    };
                    if st.session_id.is_some() {
                        step.session_id = st.session_id.clone();
                    }
                    if st.session_file.is_some() {
                        step.session_file = st.session_file.clone();
                    }
                    step.attempts = step.attempts.max(st.attempt.unwrap_or(0));
                    match st.kind.as_str() {
                        "step.started" => {
                            step.id = st.id.clone().or(step.id);
                            step.task = st.task.clone().or(step.task);
                            step.role = st.role.clone().or(step.role);
                            step.label = st.label.clone().or(step.label);
                            step.phase = st.phase.clone().or(step.phase);
                            step.launch = st.launch.or(step.launch);
                            step.status = "running".to_owned();
                            step.error = None;
                            step.ended_at = None;
                            step.started_at = step.started_at.or(hf.at);
                        }
                        "step.completed" => {
                            step.status = st.status.clone().unwrap_or_else(|| "ok".to_owned());
                            step.commit_sha = st.commit_sha.clone().or(step.commit_sha);
                            step.error = None;
                            step.ended_at = hf.at;
                        }
                        _ => {
                            let stopped = st.error_class.as_deref() == Some("stopped");
                            step.status = if stopped { "stopped" } else { "failed" }.to_owned();
                            step.error = st.message.clone();
                            step.ended_at = hf.at;
                        }
                    }
                    catalog::upsert_herder_step(
                        tx,
                        &HerderStepCatalogRow {
                            rid: stream_id,
                            key: step.key.clone(),
                            id: step.id.clone(),
                            task: step.task.clone(),
                            role: step.role.clone(),
                            label: step.label.clone(),
                            phase: step.phase.clone(),
                            status: step.status.clone(),
                            attempts: step.attempts,
                            launch: step.launch,
                            session_id: step.session_id.clone(),
                            session_file: step.session_file.clone(),
                            commit_sha: step.commit_sha.clone(),
                            error: step.error.clone(),
                            started_at: step.started_at,
                            ended_at: step.ended_at,
                            first_seq: i64::from(step.first_seq),
                        },
                    )?;
                    if st.kind == "step.started" {
                        match pos {
                            Some(idx) => fold.open_steps[idx] = step,
                            None => fold.open_steps.push(step),
                        }
                    } else if let Some(idx) = pos {
                        // Terminal step (`step.completed` / `step.failed`) is persisted in
                        // `herder_steps`; evict from checkpoint so `streams.fold` stays < 16 KiB.
                        fold.open_steps.remove(idx);
                    }
                }
            }
            "verify.completed" => fold.verdict = hf.verdict.clone(),
            "delivery.completed" => fold.delivered = true,
            "run.finished" => fold.finished_status = hf.finished_status.clone(),
            _ => {}
        }
    }

    fold.status = fold
        .finished_status
        .clone()
        .unwrap_or_else(|| {
            if fold.delivered {
                "delivered"
            } else if fold.goal_approved {
                "approved"
            } else {
                "drafting"
            }
            .to_owned()
        });
    recompute_herder_meta_fields(tx, meta_json, fold)?;

    catalog::upsert_herder_run(
        tx,
        &HerderRunCatalogRow {
            rid: stream_id,
            run_id: fold.run_id.clone(),
            device: fold.device.clone(),
            repo: fold.repo.clone(),
            project_key: fold.project_key.clone(),
            repo_path: fold.repo_path.clone(),
            title: fold.title.clone(),
            base: fold.base.clone(),
            session_id: fold.session_id.clone(),
            status: fold.status.clone(),
            verdict: fold.verdict.clone(),
            goal_sha256: fold.goal_sha256.clone(),
            plan_sha256: fold.plan_sha256.clone(),
            goal_md: None,
            plan_md: None,
            goal_approved: fold.goal_approved,
            delivered: fold.delivered,
            finished_status: fold.finished_status.clone(),
            started_at: fold.started_at,
            last_at: fold.last_at,
            event_count: i64::from(fold.event_count),
            step_count: i64::from(fold.step_count),
        },
    )?;

    Ok(())
}
