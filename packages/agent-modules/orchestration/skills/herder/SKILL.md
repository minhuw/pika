---
name: herder
description: Runs coding work as a durable, verified Herder run - an approved goal with checks, DAG agent steps in isolated git worktrees, serial integration, runtime verification, and delivery after user confirmation. Use after /herder or /herder resume, or when a Herder run is active and you need to plan, launch, verify, or deliver it.
disable-model-invocation: true
---

# Herder

Herder runs a coding goal to verified delivery using the unified `herder` tool. Work happens in agent **steps** executed on `WorkerRuntime`, each in a pooled git worktree under `<git-common-dir>/herder/worktrees/`; writing steps become commits that are **integrated** serially onto a hidden integration line (`refs/herder/<runId>/integration`). Every result is journaled, so a run survives crashes, stops, and new sessions without repeating finished work. Nothing touches the user's checkout or branches until the user confirms delivery.

Success is computed by the runtime from real check results and its own verifier gate. **Agent summaries, plan checkboxes, and commit messages are claims, not evidence.**

## Run lifecycle

1. **Start.** The user runs `/herder <goal>`, or call `herder { action: "start", goal }`. Herder creates the run directory (`goal.md`, `plan.md`, `notes.md`, `progress.md`, `journal.jsonl`) under `<git-common-dir>/herder/runs/<runId>/`.
2. **Clarify.** Read the relevant code first, then ask at most 5 clarifying questions (each with a recommended answer), skipping anything the code already answers. Under a propose-only policy, ask nothing and write assumptions into `goal.md`.
3. **Write `goal.md` and Approve.** Write acceptance criteria mapped to self-contained checks (`verify: check:<id>` or `verify: judge — rubric: "..."`), then call `herder { action: "plan" }` (or pass `goalMarkdown` directly). Herder validates `goal.md` and requests user approval via `StructuredUiBridge` (or auto-approves under a propose-only policy). Once approved, `goal.md` is frozen.
4. **Plan & Launch.** Write `plan.md` (or pass `planMarkdown` to `herder { action: "plan" }`) with `- [ ] T1 (AC-1) ...` task lines. Then call `herder { action: "launch", steps: [...], verify: true }` with a declarative DAG of steps (`id`, `prompt`, `role`, `task`, `dependsOn`, `gate`, `integrate`, `commitMessage`).
   - Disjoint steps with no shared files run in parallel automatically; dependent steps wait on `dependsOn`.
   - Writing steps are snapshotted to `refs/herder/<runId>/steps/<key>` and integrated serially onto `refs/herder/<runId>/integration` with integration checks. A `gate_failed` step that changed nothing has no commit, so fix attempts always keep the task's last real commit as their base.
   - Pass `background: true` for long launches; a `herder:launch` follow-up message reports completion (do not poll).
   - Pass `stop: true` to stop an in-flight background launch without abandoning the run.
   - Pass `checksOnly: true` to run checks at the current integration head (or a specific `commit`).
   - In **Foreman mode**, writing steps run on an approved Foreman worker route, and integrations pause after checks until the main agent personally inspects the diff/checks and approves via `herder { action: "review", commit, review }` (or integrates directly via `herder { action: "integrate", source, message, review }`).
5. **Verify.** With `verify: true` (default for writing launches, or call `herder { action: "launch", verify: true }`), Herder runs every check and spawns a fresh `verifier` worker for non-trivial runs, computing `met`, `not_met`, or `blocked` and appending `## Convergence N` to `plan.md`.
6. **Deliver.** Call `herder { action: "deliver", mode?: "series" | "branch" | "squash" | "uncommitted", curate?: boolean }` once verified `met`. Under a propose-only policy, **never** deliver — leave the verified run parked for user review.
7. **Status / Abort.** Use `herder { action: "status" }` to inspect the run and `herder { action: "abort" }` to abandon it.

## goal.md format

```markdown
# Goal: <one line>

## Intent
<≤5 lines: why and for whom>

## Acceptance criteria
- AC-1: WHEN <trigger> THE SYSTEM SHALL <observable outcome>. verify: check:unit-tests
- AC-2: <criterion>. verify: judge — rubric: "<binary statement>"

## Checks
| id | command | timeout | integrate |
| --- | --- | --- | --- |
| unit-tests | npm ci && npm test | 10m | yes |

## Constraints
- <must not change …>

## Out of scope
- <…>

## Budget
max_agents: 40
max_fix_attempts: 3
```

## Propose-only policy

When a propose-only policy is in effect:
- Ask the user nothing; write assumptions into `goal.md` or pass `decision: { question, answer }` to `herder { action: "plan" }`.
- `herder { action: "findings" }` selects recommended findings and their dependencies automatically; `herder { action: "plan" }` approves without dialogs.
- Never call `herder { action: "deliver" }`; leave verified runs parked for user review.
