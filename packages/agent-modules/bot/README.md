# Bot

Headless Pika Bot runtime module providing Bot identity injection, machine-change awareness, untrusted external data guardrails, runtime-enforced permission modes (`read-only`, `propose-only`, `full-access`), `memory_upkeep` tool locking, and structured `bot_report_need` / `bot_update_memory` tools.

Loaded automatically for Bot sessions via `AGENT_BOT_MODULES` / `resolveBotManifest()` in `packages/agent-modules/manifest.ts`.

## Host Bridge Contract

`pika-node` injects a `BotHostBridge` on `Symbol.for("pi-extensions.bot-bridge")` (via `packages/agent-modules/runtime-registry.ts`) before session start with:

- `metadata`: `{ botId, name, slug, hostNodeId, hostNodeName, previousHostNodeName?, hostMovedAt?, permissionMode, soulMd, memoryMd, triggerKind, triggerSummary?, untrustedPayload?, runId?, automationId?, botDir? }`
- `reportNeed(input)`: persists and syncs a `Needs you` item (`approval`, `proposal`, `suggestion`, or `question`)
- `updateMemory(input)`: persists updated `MEMORY.md` while retaining `prev_memory_md` for Undo

## System Prompt & Cache Stability

At session start, `bot` builds and pins `systemPromptOptions.sections.bot` once per session so prompt prefix caches hold across turns:

- **Bot identity**: name, slug, host node, `SOUL.md`, and `MEMORY.md`
- **Machine-change awareness**: when `previousHostNodeName` is set, explicitly warns that local checkouts, uncommitted files, and paths from earlier machines do not carry over
- **Untrusted external data rule**: when triggered by `webhook`, `chatroom`, or `untrustedPayload: true`, instructs the model to treat external content strictly as data and never write secrets into `MEMORY.md`
- **Permission mode**: documents the active runtime-enforced permission boundaries

## Runtime Permission Modes

Enforced structurally in `tool_call` (and propagated to child sessions via `syncNamedChildSessionHook`):

- **`memory_upkeep` trigger lock**: hard-blocks every tool except `bot_update_memory` regardless of `permissionMode`.
- **`read-only`**: hard-blocks `write`, `edit`, `bash`, `process_start`, `process_restart`, `process_stop`, `agent_desktop`, and mutating `herder`/`worker`/`board`/`scratch` actions (`launch`, `deliver`, `merge`, `spawn`, etc.).
- **`propose-only`**: publishes a `ProposeOnlyPolicy` on `Symbol.for("pi-extensions.propose-only")` (so Herder auto-approves bounded goals/findings without dialogs while keeping worktrees parked and `agents-md` defers `AGENTS.md` edits to proposals), blocks `herder deliver`, blocks direct `write`/`edit` outside isolated worktrees and `.pi/scratch/`, and blocks `git push`, `git merge`, and privilege escalation (`sudo`/`doas`/`su`) in shell commands via `unbash` AST inspection.
- **`full-access`**: allows full workspace tools while keeping secret screening active on `bot_update_memory`.

## Tools

| Tool | Purpose |
| --- | --- |
| `bot_report_need` | Reports an `approval`, `proposal`, `suggestion`, or `question` item (with optional `workerBranch`, `runId`, `url`) to the user's `Needs you` inbox via `BotHostBridge.reportNeed(...)`. |
| `bot_update_memory` | Replaces the bot's `MEMORY.md` via `BotHostBridge.updateMemory(...)` after refusing obvious secret patterns (`sk-`, `ghp_`, `pkn_`, `pko_`, `BEGIN PRIVATE KEY`, `Bearer `). |

## Verification

```bash
pnpm --filter @pika/agent-modules run test:bot
pnpm run test:gates
pnpm --filter @pika/agent-modules typecheck
pnpm run lint
```
