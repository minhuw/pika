# Orchestration

Unified, headless Pika-native orchestration kernel replacing the legacy `subagents`, `delegation`, `herder`, and `council` modules with one cohesive runtime (`WorkerRuntime`), one reusable git worktree pool (`WorktreePool`), four unified LLM tools, and one host bridge (`OrchestrationHostBridge`).

## Architecture

- **Unified `WorkerRuntime` (`src/runtime.ts`)**: executes foreground and background workers across `agent`, `swarm`, `herder`, and `council` workloads with nested depth guards, per-role model overrides, live steering (`steer`), session resume (`resume` with fresh execution IDs), cascading descendant abort (`stop`), `pi-extensions.session-link` JSONL entries, `getChildSessionHooks()` propagation, and `CompletionOutbox` turn-boundary notifications.
- **Unified `WorktreePool` (`src/worktree.ts`)**: manages pooled read-only (`ro-<sha12>`) and read-write (`rw-<n>`) worktrees for Herder runs and isolated `isolation: "worktree"` worker checkouts under `<git-common-dir>/herder/worktrees/`. When an isolated worker finishes cleanly with changes, conflict-free changes auto-land into the main worktree and temporary worktrees/branches are removed; conflicting edits, dirty user-file collisions, propose-only sessions, or failed/blocked workers preserve the worktree and branch cleanly for inspection.
- **Built-in & Custom Roles (`agents/*.md`, `src/roles.ts`)**: ships `worker`, `explorer`, `analyst`, `verifier`, `tester`, `curator`, `resolver`, and pinned read-only council advisors (`council-caspar`, `council-melchior`, `council-balthasar`), layered with `<agentDir>/agents/*.md` and `<cwd>/.agents/*.md`.
- **Host Bridge (`src/kernel.ts`)**: registers `OrchestrationHostBridge` on `host.orchestration` (`AgentHostContext` in `packages/agent-modules/host-context.ts`), streaming unified `OrchestrationStateSnapshot` updates and handling `set_swarm`, `board_clear`, `worker_steer`, `worker_stop`, `herder_stop`, and `council_stop` commands.

## Tools

| Tool | Actions / Purpose |
| --- | --- |
| `worker` | `spawn \| status \| wait \| steer \| resume \| stop` — run foreground/background workers with optional `isolation: "worktree"` auto-land, `cardId` board linking, and Foreman `worker_slot` selection. |
| `board` | `list \| add \| update \| drop \| prune` — Swarm/Foreman Kanban board directly linked to `WorkerRuntime` (`drop` stops linked workers; Foreman worker completions stay open as `todo` awaiting coordinator review; child workers receive a restricted view; Arena candidates are excluded). |
| `foreman_arena` / `foreman_verdict` | Headless Blind Arena tools active while Foreman Arena is enabled: parallel quota-paired coding runs in pinned isolated worktrees, redacted A/B previews, blind verdict & adoption recording (`foreman-arena` v1 session entries). |
| `herder` | `start \| plan \| launch \| integrate \| review \| status \| deliver \| abort \| findings` — durable verified coding runs with goal approval (`StructuredUiBridge` or propose-only policy), DAG step execution on `WorkerRuntime` (with Foreman worker routing & paused main-agent integration review), check & verifier gates, atomic delivery/rollback, and audit findings picker. |
| `council` | Opt-in (`optionalModules: ["council"]` or `PIKA_OPTIONAL_MODULES=council`) two-round blinded deliberation across three pinned read-only advisors (`caspar` on `magpie/gemini-4-carbon` high, `melchior` on `magpie/gpt-6.3-astra` max, `balthasar` on `magpie/claude-fable-5-2` high) running directly on `WorkerRuntime`. |

## Slash Commands

- `/agents [list | status | model [role [model|reset]]]` — inspect roles, session worker status, and per-role model overrides.
- `/swarm [on | off | status | board [clear] | default [on | off]]` — toggle prompt-cache-safe Swarm mode, inspect or prune the board, or set the new-session default.
- `/foreman [on | off | status | board [clear] | arena [on|off|status] | concurrency [N] | <provider/model> ... [thinking]]` — toggle headless Foreman mode with an approved worker pool (remembered in `<agentDir>/foreman.json`), Blind Arena enabled by default, and mandatory coordinator/main-agent review gates.
- `/herder [<goal> | status | resume | deliver | abort | clean | help]` — start or manage a durable, verified Herder run.
- `/herder-improve` — read-only repository audit for prioritized improvements feeding into a Herder run.
- `/herder-simplify` — read-only repository audit for complexity reduction feeding into a Herder run.
- `/council [<topic> | status | stop [councilId]]` — convene or manage the opt-in three-model technical council.

## Verification

```bash
pnpm --filter @pika/agent-modules run test:orchestration
pnpm run test:gates
pnpm --filter @pika/agent-modules typecheck
pnpm run lint
```
