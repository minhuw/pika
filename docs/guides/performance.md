# Performance work

Use [Goal](../../packages/agent-modules/goal/README.md) for bounded performance investigations inside a session, and [Herder](../../packages/agent-modules/orchestration/README.md) (opt-in `herder` module) when an optimization needs isolated worktrees, checks, and confirmed delivery.

| Need | Start with | Expected result |
| --- | --- | --- |
| Investigate a bottleneck or tune a metric in-session | `/goal` | Continued work toward concrete checks until completed, blocked, or paused. |
| Deliver a verified multi-step optimization | `/herder` | Approved goal, isolated worktree implementation, independent verification, and confirmed delivery. |

## Work toward an objective

Use Goal for a specific, evidence-backed outcome such as investigating a slow build or latency regression:

```text
/goal --budget 100000 Investigate the slow build and identify its largest bottleneck with evidence
/goal status
/goal pause
```

Goal continues working toward the objective until it is completed, blocked, or paused. The optional token budget is soft; reaching it pauses the goal. Goal can also wait for external background subagent or Herder work, and does not schedule periodic monitoring.

## Measurement discipline

When comparing a baseline against an optimization, define the workload before editing code:

- Fix the input corpus, production execution path, warmup passes, and cache state across runs.
- Measure multiple alternating samples (A/B/A/B) rather than a single before/after run, and report median, min–max range, and sample count.
- Verify error counts and work counts stay identical so a faster run that skipped inputs or failed requests is never counted as an improvement.

## Verified delivery

When the investigation turns into a multi-file change that should pass full test and latency gates before landing on your checkout, start a [Herder](../../packages/agent-modules/orchestration/README.md) run:

```text
/herder optimize incremental indexing while keeping test and latency checks green
```

Herder freezes the approved acceptance criteria in `goal.md`, runs checks on every integrated task commit, verifies the final integration head, and asks for your confirmation before writing to your working tree.
