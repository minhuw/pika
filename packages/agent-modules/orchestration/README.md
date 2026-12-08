# Orchestration

Unified, headless Pika-native orchestration kernel replacing the legacy `subagents`, `delegation`, `herder`, and `council` modules with one cohesive runtime (`WorkerRuntime`), one reusable git worktree pool (`WorktreePool`), four unified LLM tools, and one host bridge (`OrchestrationHostBridge`).

## Architecture

- **Unified `WorkerRuntime` (`src/runtime.ts`)**: executes foreground and background workers across `agent`, `swarm`, `herder`, and `council` workloads with nested depth guards, per-role model overrides, live steering (`steer`), session resume (`resume` with fresh execution IDs), cascading descendant abort (`stop`), `pi-extensions.session-link` JSONL entries, `getChildSessionHooks()` propagation, and `CompletionOutbox` turn-boundary notifications.
- **Unified `WorktreePool` (`src/worktree.ts`)**: manages pooled read-only (`ro-<sha12>`) and read-write (`rw-<n>`) worktrees for Herder runs and isolated `isolation: "worktree"` worker checkouts under `<git-common-dir>/herder/worktrees/`. When an isolated worker finishes cleanly with changes, conflict-free changes auto-land into the main worktree and temporary worktrees/branches are removed; conflicting edits, dirty user-file collisions, standing-approval sessions, or failed/blocked workers preserve the worktree and branch cleanly for inspection.
- **Built-in & Custom Roles (`agents/*.md`, `src/roles.ts`)**: ships `worker`, `explorer` (aliased as `recon`), `analyst`, `verifier`, `tester`, `curator`, `resolver`, and pinned read-only council advisors (`council-caspar`, `council-melchior`, `council-balthasar`), layered with `<agentDir>/agents/*.md` and `<cwd>/.agents/*.md`.
- **Host Bridge (`src/kernel.ts`)**: registers `OrchestrationHostBridge` at `Symbol.for("pi-pika.orchestration")` via `runtime-registry.ts`, streaming unified `OrchestrationStateSnapshot` updates and handling `set_swarm`, `board_clear`, `worker_steer`, `worker_stop`, `herder_stop`, and `council_stop` commands.

## Tools

| Tool | Actions / Purpose |
| --- | --- |
| `worker` | `spawn \| status \| wait \| steer \| resume \| stop` — run foreground/background workers with optional `isolation: "worktree"` auto-land and `cardId` board linking. |
| `board` | `list \| add \| update \| drop \| prune` — Swarm Kanban board directly linked to `WorkerRuntime` (`drop` stops linked workers; child workers receive a restricted view allowing `list`, `add` todo, and updating their own card to `doing`/`blocked`). |
| `herder` | `start \| plan \| launch \| status \| deliver \| abort \| findings` — durable verified coding runs with goal approval (`StructuredUiBridge` or standing approval), DAG step execution on `WorkerRuntime`, check & verifier gates, atomic delivery/rollback, and audit findings picker. |
| `council` | Opt-in (`optionalModules: ["council"]` or `PIKA_OPTIONAL_MODULES=council`) two-round blinded deliberation across three pinned read-only advisors running directly on `WorkerRuntime`. |

## Slash Commands

- `/agents [list | status | model [role [model|reset]]]` — inspect roles, session worker status, and per-role model overrides.
- `/swarm [on | off | status | board [clear] | default [on | off]]` — toggle prompt-cache-safe Swarm mode, inspect or prune the board, or set the new-session default.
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
