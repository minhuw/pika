# Council

Use `/council <topic>` or the `council` tool to convene a three-model, read-only technical council for difficult architectural, design, and tradeoff decisions. Council replaces the single `expert` subagent with a structured two-round deliberation across three frontier models from distinct model families.

Council is an **opt-in** module (`AGENT_OPTIONAL_MODULES.council` in `packages/agent-modules/manifest.ts`) and is not loaded by default. Enable it by adding `"optionalModules": ["council"]` to `$PIKA_NODE_HOME/config.json` (or setting `PIKA_OPTIONAL_MODULES=council`), which loads it after Subagents and strictly before `pika/index.ts`. When enabled, the `council` tool registers inactive by default (`defaultActive: false`) so ordinary sessions incur no tool-schema, `<tools>`, or `<rules>` overhead, and activates automatically on `/council <topic>`, restored council branches, or when a prompt explicitly mentions `council`.

```text
/council                                show usage and the three pinned council advisors
/council <topic or design question>     instruct the main session to convene the council asynchronously and synthesize the follow-up report
/council status                         show active background council deliberations (or usage when none are running)
/council stop [councilId]               cancel all active council deliberations, or a specific run by ID
```

## Pinned Council Advisors

The council's three advisor definitions live in `extensions/council/agents/` and are loaded by Subagents with `model_visible: false` and `isolation: off`:

| Member ID | Agent definition | Pinned model | Thinking | Tools |
| --- | --- | --- | --- | --- |
| `caspar` | `council-caspar` | `magpie/gemini-4-carbon` | `high` | `read, bash, grep, find, ls` (read-only) |
| `melchior` | `council-melchior` | `magpie/gpt-6.2-astra` | `xhigh` | `read, bash, grep, find, ls` (read-only) |
| `balthasar` | `council-balthasar` | `magpie/claude-fable-5-2` | `high` | `read, bash, grep, find, ls` (read-only) |

Because `model_visible: false` is set on all three definitions, ordinary `Agent` calls, nested subagent tools, `@type` mentions, and workflows cannot spawn them directly or fall back to them. They are spawned exclusively over Subagents' cross-extension RPC (`subagents:rpc:spawn` and `subagents:rpc:send`, protocol >= 3). Raw `model` overrides on the `council` tool are rejected so the panel's model diversity is always preserved.

## Two-Round Deliberation Flow

```ts
council({
  topic: "Design the retry and idempotency contract for batch ingestion",
  paths: ["src/ingest/batch.ts", "src/ingest/types.ts"],
  rounds: 2,
  members: ["caspar", "melchior", "balthasar"]
})
```

| Parameter | Description |
| --- | --- |
| `topic` | Required non-empty design question, architecture problem, or technical tradeoff. |
| `paths` | Optional list of repository files or directories for advisors to inspect first. |
| `rounds` | `1` (independent proposals only) or `2` (independent proposals + anonymized peer cross-examination). Defaults to `2`. |
| `members` | Optional subset of `["caspar", "melchior", "balthasar"]` with at least 2 distinct members. Defaults to all three. |

1. **Fast Preflight & Async Round 1 Launch:** `council` verifies Subagents RPC protocol `>= 3` (`subagents:rpc:ping`) and checks `ctx.modelRegistry` upfront to ensure every selected member's pinned model is registered and available with configured credentials (failing fast before any subagent spawns and never falling back to the parent session model). It then spawns the selected `council-<member>` agents in parallel via `subagents:rpc:spawn` (`notifyParent: false`, `retain: rounds === 2`, `isBackground: true`, `bypassQueue: true`). Once at least 2 Round 1 spawns succeed, the tool returns a launch receipt (`council-<id>`) immediately instead of blocking the parent turn. End your turn and wait for the completion report — never poll, sleep, or call `council` again to wait for an in-flight deliberation.
2. **Background Round 1 & Round 2 — Anonymized Cross-Examination:** Advisors inspect the codebase in the background with read-only tools and produce structured Round 1 proposals (`### 1. Proposed Design / API Contract`, `### 2. Key Tradeoffs & Assumptions`, `### 3. Edge Cases & Failure Modes`). While active, the footer displays progress (for example `council R1 (0/3)` -> `council R2 (1/3)`, or `council ×N` when multiple deliberations run concurrently). When `rounds` is `2`, each surviving advisor session is resumed in parallel via `subagents:rpc:send` with the other advisors' Round 1 proposals labeled only as `Peer A` and `Peer B`. Each advisor responds with `### 1. Adopt`, `### 2. Critique`, and `### 3. Revised Design & Verdict` (`Stance: converged` or `Stance: tradeoff`).
3. **Follow-Up Delivery, Resilience & Cancellation:** Completion events are consumed synchronously via `subagents:rpc:consume` so background subagent notifications never interrupt the parent turn. When deliberation finishes (or fails after launch because fewer than 2 Round 1 advisors succeed), `council` releases retained sessions, clears footer status, and delivers the report automatically via `pi.sendMessage` (`customType: "council-report"`, `{ triggerTurn: true, deliverAs: "followUp" }`). While missing or unauthenticated pinned models fail fast during preflight before any subagent spawns, runtime Round 1/Round 2 failures after spawn retain `>= 2` resilience: if one member fails at runtime while at least two succeed, deliberation completes with the surviving members and reports the failure. Aborting `AbortSignal` during Round 1 spawn launch, running `/council stop [councilId]`, or triggering session shutdown / session switch immediately stops and releases active council subagents via `subagents:rpc:stop` and `subagents:rpc:release` without sending a follow-up report.

## Bias Controls

Multi-LLM deliberation is vulnerable to brand bias, position bias, verbosity bias, and sycophantic herding. Council mitigates all four structurally:

- **Identity blinding:** Peer proposals in Round 2 are labeled `Peer A` and `Peer B`, and any self-referential model or agent identifiers are scrubbed before cross-examination.
- **Counterbalanced position-swap:** `rotatePeersForMember` assigns peer labels in cyclic order starting at `(selfIndex + 1) % N`. In a three-member council `[M0, M1, M2]`, `M0` sees `(Peer A = M1, Peer B = M2)`, `M1` sees `(Peer A = M2, Peer B = M0)`, and `M2` sees `(Peer A = M0, Peer B = M1)` — every proposal is evaluated once in first position and once in second position.
- **Verbosity normalization & anti-herding rubric:** Round 2 explicitly instructs advisors to judge proposals strictly on `file:line` codebase evidence and architectural simplicity, ignoring response length, formatting polish, or rhetorical confidence, and to refuse majority herding when codebase evidence contradicts a claim.
- **Stake-free parent synthesis:** The parent session did not write any of the proposals in Round 1 or Round 2, so it adjudicates the returned report without self-preference bias.

## Development

```bash
npm run test:council
npm run typecheck
```
