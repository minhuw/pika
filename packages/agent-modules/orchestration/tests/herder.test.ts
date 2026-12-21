import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentHostContext } from "../../host-context.ts";
import { hashGoal } from "../src/herder/artifacts.ts";
import { baseRef, integrationRef } from "../src/herder/config.ts";
import { createIntegrator, deliver, runHerderDag } from "../src/herder/engine.ts";
import { openRun, registerHerder } from "../src/herder/index.ts";
import {
	acquireLock,
	activeRun,
	createRun,
	journalFs,
	readLock,
	runStatusMarkerPath,
	unfinishedRuns,
} from "../src/herder/journal.ts";
import { PROPOSE_ONLY_DELIVER_BLOCKED_MESSAGE } from "../src/herder/ui.ts";
import { OrchestrationKernel } from "../src/kernel.ts";
import { loadRoles } from "../src/roles.ts";
import { WorkerRuntime } from "../src/runtime.ts";
import { HERDER_LAUNCH_MESSAGE_TYPE, HERDER_RUN_EVENT } from "../src/types.ts";
import { openVcs } from "../src/vcs.ts";
import { createMockPiHarness, useGitFixtures } from "./support/git-fixture.ts";

const fixtures = useGitFixtures();

const SAMPLE_GOAL = `# Goal: Add greeting helper

## Intent
Provide a tested greeting helper.

## Acceptance criteria
- AC-1: WHEN greet is imported THE SYSTEM SHALL return hello. verify: check:has-greet

## Checks
| id | command | timeout | integrate |
| --- | --- | --- | --- |
| has-greet | grep -q "export function greet" src/greet.ts | 1m | yes |

## Constraints
- Keep README intact.
`;

const SAMPLE_PLAN = `# Plan

- [ ] T1 (AC-1) Implement greet helper
- [ ] T2 (AC-1) Add documentation note
`;

afterEach(() => {});

describe("Herder unified engine on WorkerRuntime", () => {
	it("executes a multi-step DAG with dependencies, verifies via verifier gate, delivers atomically, and cleans up worktrees/refs", async () => {
		const repo = fixtures.create({ "README.md": "# demo\n", "src/.keep": "" });
		const vcs = await openVcs(repo.dir);
		const roles = loadRoles({ cwd: repo.dir });
		const observedWorkers: string[] = [];

		const runtime = new WorkerRuntime({
			executor: async (ctx) => {
				observedWorkers.push(`${ctx.role.name}:${ctx.request.stepId ?? ""}`);
				if (ctx.role.name === "worker" && ctx.request.prompt.includes("Write greet.ts")) {
					writeFileSync(join(ctx.cwd, "src/greet.ts"), 'export function greet(name: string) { return `hello ${name}`; }\n');
					return { text: "Created src/greet.ts", usage: { input: 10, output: 10 } };
				}
				if (ctx.role.name === "worker" && ctx.request.prompt.includes("Update README")) {
					writeFileSync(join(ctx.cwd, "README.md"), "# demo\n\nIncludes greet helper.\n");
					return { text: "Updated README.md", usage: { input: 10, output: 10 } };
				}
				if (ctx.role.name === "verifier") {
					return {
						text: "Verified",
						data: {
							criteria: [{ id: "AC-1", status: "met", evidence: "check has-greet passed and src/greet.ts exports greet" }],
							gaps: [],
							blocked: [],
						},
						usage: { input: 10, output: 10 },
					};
				}
				return { text: "ok", usage: { input: 1, output: 1 } };
			},
		});

		const base = repo.head();
		const store = createRun(vcs.commonDir(), { title: "Add greeting helper", base, repo: repo.dir, goal: SAMPLE_GOAL });
		writeFileSync(store.paths.plan, SAMPLE_PLAN);
		await vcs.updateRef(baseRef(store.runId), base, null);
		await vcs.updateRef(integrationRef(store.runId), base, null);
		store.journal.append({
			t: "goal.approved",
			sha256: hashGoal(SAMPLE_GOAL),
			checks: [{ id: "has-greet", command: 'grep -q "export function greet" src/greet.ts', timeoutMs: 60_000, integrate: true }],
			approvedBy: "user",
		});

		const integrator = createIntegrator({
			runId: store.runId,
			store,
			vcs,
			checks: store.state().goal!.checks,
		});

		const dagOutcome = await runHerderDag(
			{
				runId: store.runId,
				store,
				vcs,
				runtime,
				ownerSessionId: "herder-sess-1",
				roles,
				checks: store.state().goal!.checks,
				integrator,
			},
			{
				steps: [
					{ id: "T1", task: "T1", role: "worker", prompt: "Write greet.ts", message: "feat: add greet helper" },
					{
						id: "T2",
						task: "T2",
						role: "worker",
						dependsOn: ["T1"],
						prompt: "Update README",
						message: "docs: document greet helper",
					},
				],
				verify: true,
			},
		);

		expect(dagOutcome.status).toBe("completed");
		expect(dagOutcome.verification?.verdict).toBe("met");
		expect(observedWorkers.some((w) => w.startsWith("worker:"))).toBe(true);
		expect(observedWorkers.some((w) => w.startsWith("verifier:"))).toBe(true);

		// Verify run can be delivered atomically to user's branch and cleans up worktrees & refs!
		const delivered = await deliver(
			{
				runId: store.runId,
				store,
				vcs,
				runtime,
				ownerSessionId: "herder-sess-1",
				roles,
				checks: store.state().goal!.checks,
				title: "Add greeting helper",
				confirm: async () => true,
			},
			{ mode: "series" },
		);

		expect(delivered.status).toBe("delivered");
		expect(repo.read("src/greet.ts")).toContain("export function greet");
		expect(repo.read("README.md")).toContain("Includes greet helper");
		expect(existsSync(store.paths.worktrees)).toBe(false);
		expect(await vcs.readRef(integrationRef(store.runId))).toBeNull();
		expect(repo.worktreeCount()).toBe(1);
	});

	it("wires unified herder tool actions (start, plan via StructuredUiBridge, findings, background launch, propose-only deliver refusal, abort) and HostBridge", async () => {
		const repo = fixtures.create({ "README.md": "# tool test\n", "src/.keep": "" });
		const host = createAgentHostContext();
		const runtime = new WorkerRuntime({
			host,
			executor: async (ctx) => {
				if (ctx.role.name === "worker") {
					writeFileSync(join(ctx.cwd, "src/greet.ts"), "export function greet() { return 'hi'; }\n");
				}
				return { text: "step ok", usage: { input: 2, output: 2 } };
			},
		});
		const kernel = new OrchestrationKernel(runtime, host);
		const h = createMockPiHarness({ sessionId: "herder-tool-1", cwd: repo.dir });
		registerHerder(h.pi, kernel);
		await h.emitLifecycle("session_start", { reason: "startup" });

		const reviewKinds: string[] = [];
		host.structuredUi = {
			request: async (kind, payload: any) => {
				reviewKinds.push(`${kind}:${payload?.variant ?? "picker"}`);
				if (kind === "findings_picker") return { selected: ["1"], note: "focus on #1" };
				return { choice: "approve", approved: true };
			},
		};

		const tool = h.tools.get("herder");
		expect(tool).toBeDefined();

		// 1. Findings picker via StructuredUiBridge
		const picked = await tool.execute(
			"f-1",
			{
				action: "findings",
				title: "Audit",
				findings: [
					{ id: "1", title: "Fix A", summary: "Fix A summary", recommended: true },
					{ id: "2", title: "Fix B", summary: "Fix B summary", recommended: false },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		expect(picked.details.selected).toEqual(["1"]);
		expect(reviewKinds).toContain("findings_picker:picker");

		// 2. Start run -> emits herder:run event + sets "herder" session mode + updates OrchestrationStateSnapshot
		const started = await tool.execute("s-1", { action: "start", goal: "Add greeting helper" }, undefined, undefined, h.ctx);
		const runId = started.details.runId as string;
		expect(runId).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
		expect(host.sessionModes.has("herder-tool-1", "herder")).toBe(true);
		expect(h.emittedEvents.some((e) => e.name === HERDER_RUN_EVENT)).toBe(true);
		expect(kernel.getSnapshot("herder-tool-1")?.herderRuns.some((r) => r.runId === runId)).toBe(true);

		// 3. Plan + goal approval via StructuredUiBridge
		const planned = await tool.execute(
			"p-1",
			{ action: "plan", goalMarkdown: SAMPLE_GOAL, planMarkdown: SAMPLE_PLAN },
			undefined,
			undefined,
			h.ctx,
		);
		expect(planned.details.approved).toBe(true);
		expect(planned.details).not.toHaveProperty("approvedBy");
		expect(reviewKinds).toContain("herder_review:goal");

		// 4. Background launch -> returns launch receipt + sends `herder:launch` follow-up
		const launched = await tool.execute(
			"l-1",
			{
				action: "launch",
				background: true,
				verify: true,
				steps: [{ id: "T1", task: "T1", role: "worker", prompt: "Implement greet", commitMessage: "feat: greet" }],
			},
			undefined,
			undefined,
			h.ctx,
		);
		expect(launched.details).toMatchObject({ runId, launch: 1 });

		// Wait for background launch to post herder:launch message
		const deadline = Date.now() + 10_000;
		while (!h.sentMessages.some((m) => m.message.customType === HERDER_LAUNCH_MESSAGE_TYPE) && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 25));
		}
		const launchMsg = h.sentMessages.find((m) => m.message.customType === HERDER_LAUNCH_MESSAGE_TYPE);
		expect(launchMsg?.message.details).toMatchObject({ runId, launch: 1 });

		// 5. Propose-only policy refuses deliver so verified worktrees stay parked for review
		host.proposeOnly.set({
			id: "herder-tool-1",
			commonDir: repo.commonDir,
			toplevel: repo.dir,
			text: "bot propose-only policy",
			since: new Date(Date.now() - 10_000).toISOString(),
		});
		await expect(tool.execute("d-1", { action: "deliver" }, undefined, undefined, h.ctx)).rejects.toThrow(
			PROPOSE_ONLY_DELIVER_BLOCKED_MESSAGE,
		);

		// 6. Abort via OrchestrationHostBridge stopTarget cleans up worktrees & refs
		host.proposeOnly.policies.clear();
		const stopRes = await kernel.bridge.stopTarget("herder-tool-1", { kind: "herder_run", runId });
		expect(stopRes).toEqual({ ok: true, stopped: true });
		expect(openRun(repo.commonDir, runId).state().status).toBe("abandoned");
		expect(host.sessionModes.has("herder-tool-1", "herder")).toBe(false);
		expect(repo.worktreeCount()).toBe(1);

		await h.emitLifecycle("session_shutdown");
		await runtime.disposeSession("herder-tool-1");
	});

	it("caches RunState incrementally, skips finished runs via terminal status marker without parsing journal.jsonl, and supports async heartbeat/progress", async () => {
		const repo = fixtures.create({ "README.md": "# cache\n" });
		const vcs = await openVcs(repo.dir);
		const base = repo.head();
		const run = createRun(vcs.commonDir(), { title: "Cached run", base, repo: repo.dir, goal: SAMPLE_GOAL });

		// Initial fold populates cache; subsequent appends update O(1) without re-reading journal.jsonl.
		expect(run.state().status).toBe("drafting");
		const readSpy = vi.spyOn(journalFs, "readFileSync");
		try {
			run.journal.append({
				t: "goal.approved",
				sha256: hashGoal(SAMPLE_GOAL),
				checks: [],
				approvedBy: "user",
			});
			expect(run.state().status).toBe("approved");
			expect(readSpy).not.toHaveBeenCalled();

			// Async progress rendering writes progress.md without blocking.
			await run.renderProgressAsync([{ id: "T1", text: "First task" }], run.state());
			expect(readFileSync(run.paths.progress, "utf8")).toContain("Status: approved");

			// Async lock heartbeat updates heartbeatAt atomically.
			const lock = acquireLock(run.paths.lock, "sess-async-lock");
			const beforeHb = lock.info.heartbeatAt;
			await new Promise((r) => setTimeout(r, 5));
			await lock.heartbeatAsync();
			expect(lock.info.heartbeatAt).not.toBe(beforeHb);
			expect(readLock(run.paths.lock)?.heartbeatAt).toBe(lock.info.heartbeatAt);
			lock.release();

			// External append invalidates cached state cleanly.
			const externalDecision = JSON.stringify({
				v: 1,
				t: "decision.recorded",
				at: new Date().toISOString(),
				question: "q1",
				answer: "a1",
			});
			appendFileSync(run.paths.journal, `${externalDecision}\n`, "utf8");
			expect(run.state().decisions).toHaveLength(1);
			expect(readSpy).toHaveBeenCalledTimes(1);

			// Finishing the run writes terminal status.json marker so unfinishedRuns/activeRun skip reading journal.jsonl.
			run.journal.append({ t: "run.finished", status: "abandoned", reason: "done" });
			expect(existsSync(runStatusMarkerPath(run.paths.dir))).toBe(true);
			readSpy.mockClear();
			expect(unfinishedRuns(vcs.commonDir())).toEqual([]);
			expect(activeRun(vcs.commonDir())).toBeNull();
			expect(readSpy).not.toHaveBeenCalled();
		} finally {
			readSpy.mockRestore();
		}
	});
});
