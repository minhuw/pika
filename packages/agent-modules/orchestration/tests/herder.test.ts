import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentHostContext } from "../../host-context.ts";
import { hashGoal, parseGoal, splitTableRow } from "../src/herder/artifacts.ts";
import { baseRef, curatedRef, integrationRef } from "../src/herder/config.ts";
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

	it("takes over stale run locks atomically without displacing a live winner or allowing slow owners to overwrite/remove it", () => {
		const dir = mkdtempSync(join(tmpdir(), "herder-lock-"));
		try {
			const lockPath = join(dir, "lock");
			let nowMs = Date.parse("2026-12-23T00:00:00.000Z");
			const clock = () => new Date(nowMs);

			// 1. Original owner acquires lock, then goes stale.
			const owner1 = acquireLock(lockPath, "session-1", { now: clock, staleMs: 1_000 });
			nowMs += 5_000;

			// 2. Competitor B wins takeover right before competitor A takes the claim -> A must fail naming B, never displace B!
			let injected = false;
			expect(() =>
				acquireLock(lockPath, "session-a", {
					now: clock,
					staleMs: 1_000,
					hook: (point) => {
						if (point === "takeover" && !injected) {
							injected = true;
							acquireLock(lockPath, "session-b", { now: clock, staleMs: 1_000 });
						}
					},
				}),
			).toThrow(/locked by session session-b/);
			expect(readLock(lockPath)?.sessionId).toBe("session-b");

			// 3. Slow owner1 wakes up: heartbeat MUST fail without displacing session-b, and release MUST leave session-b intact.
			expect(() => owner1.heartbeat()).toThrow(/run lock lost to session session-b/);
			owner1.release();
			expect(readLock(lockPath)?.sessionId).toBe("session-b");

			// 4. Slow owner racing during heartbeat (successor takes over between reading and installing): fails cleanly.
			let armHeartbeatRace = false;
			const owner2 = acquireLock(lockPath, "session-b", {
				now: clock,
				staleMs: 1_000,
				hook: (point) => {
					if (point === "replace" && armHeartbeatRace) {
						armHeartbeatRace = false;
						nowMs += 5_000;
						acquireLock(lockPath, "session-c", { now: clock, staleMs: 1_000 });
					}
				},
			});
			armHeartbeatRace = true;
			expect(() => owner2.heartbeat()).toThrow(/run lock lost to session session-c/);
			expect(readLock(lockPath)?.sessionId).toBe("session-c");

			// 5. Abandoned claim file from a dead PID on this host is cleaned up on takeover.
			nowMs += 5_000;
			writeFileSync(
				`${lockPath}.deadclaim.claim`,
				`${JSON.stringify({ pid: 999999, host: hostname(), startedAt: clock().toISOString(), heartbeatAt: clock().toISOString(), sessionId: "dead" })}\n`,
			);
			const owner3 = acquireLock(lockPath, "session-d", { now: clock, staleMs: 1_000 });
			expect(readLock(lockPath)?.sessionId).toBe("session-d");
			owner3.release();
			expect(readLock(lockPath)).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves check table columns after unmatched backticks and keeps balanced code spans intact", () => {
		expect(splitTableRow("| lint | echo `unmatched | 30s | yes |")).toEqual(["lint", "echo `unmatched", "30s", "yes"]);
		expect(splitTableRow("| pipe | `a | b` | 2m | no |")).toEqual(["pipe", "`a | b`", "2m", "no"]);
		expect(splitTableRow("| esc | a \\| b | 1m | yes |")).toEqual(["esc", "a | b", "1m", "yes"]);

		const goal = parseGoal(`# Goal: Backtick resilience

## Acceptance criteria
- AC-1: Check passes. verify: check:lint, check:pipe

## Checks
| id | command | timeout | integrate |
| --- | --- | --- | --- |
| lint | echo \`unmatched | 30s | yes |
| pipe | \`echo a | cat\` | 2m | no |
`);
		expect(goal.checks).toEqual([
			{ id: "lint", command: "echo `unmatched", timeoutMs: 30_000, integrate: true },
			{ id: "pipe", command: "echo a | cat", timeoutMs: 120_000, integrate: false },
		]);
	});

	it("keeps the last real commit as base across fix steps even when a fix changes nothing and fails its gate", async () => {
		const repo = fixtures.create({ "README.md": "# fix base\n", "src/.keep": "" });
		const vcs = await openVcs(repo.dir);
		const roles = loadRoles({ cwd: repo.dir });

		const seenBases: Array<{ stepId: string; hasV1: boolean }> = [];
		let attemptCount = 0;

		const runtime = new WorkerRuntime({
			executor: async (ctx) => {
				attemptCount++;
				const stepId = ctx.request.stepId ?? "";
				const hasV1 = existsSync(join(ctx.cwd, "src/val.txt")) && readFileSync(join(ctx.cwd, "src/val.txt"), "utf8") === "v1\n";
				seenBases.push({ stepId, hasV1 });

				if (attemptCount === 1) {
					// Initial impl creates v1 (fails gate looking for v2).
					writeFileSync(join(ctx.cwd, "src/val.txt"), "v1\n");
					return { text: "wrote v1", usage: { input: 1, output: 1 } };
				}
				if (attemptCount === 2) {
					// Fix 1 changes nothing -> gate still fails (with different output marker via check file below).
					return { text: "changed nothing", usage: { input: 1, output: 1 } };
				}
				// Fix 2 MUST still see v1 from impl's real commit (not reverted to original base!).
				writeFileSync(join(ctx.cwd, "src/val.txt"), "v2\n");
				return { text: "fixed to v2", usage: { input: 1, output: 1 } };
			},
		});

		const base = repo.head();
		const counterFile = join(repo.commonDir, "gate-counter.txt");
		const checkCmd = `n=$(cat "${counterFile}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counterFile}"; grep -qx "v2" src/val.txt || { echo "FAIL attempt-$n"; exit 1; }`;
		const checks = [{ id: "want-v2", command: checkCmd, timeoutMs: 30_000, integrate: true }];
		const store = createRun(vcs.commonDir(), { title: "Fix base", base, repo: repo.dir, goal: SAMPLE_GOAL });
		await vcs.updateRef(baseRef(store.runId), base, null);
		await vcs.updateRef(integrationRef(store.runId), base, null);
		store.journal.append({ t: "goal.approved", sha256: hashGoal(SAMPLE_GOAL), checks, approvedBy: "user" });

		const outcome = await runHerderDag(
			{ runId: store.runId, store, vcs, runtime, ownerSessionId: "fix-base-s1", roles, checks },
			{
				steps: [{ id: "T1", task: "T1", role: "worker", prompt: "write v2", gate: "want-v2", maxFixAttempts: 2, message: "feat: v2" }],
			},
		);

		expect(outcome.status).toBe("completed");
		expect(seenBases.map((b) => b.hasV1)).toEqual([false, true, true]);
		expect(seenBases[0]!.stepId).toMatch(/^T1_/);
		expect(seenBases[1]!.stepId).toMatch(/^fix-T1-1_/);
		expect(seenBases[2]!.stepId).toMatch(/^fix-T1-2_/);
	});

	it("pins curated commits under refs/herder/<runId>/curated so interrupted curated deliveries survive git prune", async () => {
		const repo = fixtures.create({ "README.md": "# curate\n", "src/.keep": "" });
		const vcs = await openVcs(repo.dir);
		const roles = loadRoles({ cwd: repo.dir });

		const runtime = new WorkerRuntime({
			executor: async (ctx) => {
				if (ctx.role.name === "worker") {
					writeFileSync(join(ctx.cwd, "src/a.txt"), "hello\n");
					return { text: "wrote a", usage: { input: 1, output: 1 } };
				}
				if (ctx.role.name === "curator") {
					writeFileSync(join(ctx.cwd, "src/a.txt"), "hello\n");
					repo.git("-C", ctx.cwd, "add", "-A");
					repo.git("-C", ctx.cwd, "commit", "-q", "-m", "feat: curated clean commit");
					return { text: "curated", usage: { input: 1, output: 1 } };
				}
				return { text: "ok", usage: { input: 1, output: 1 } };
			},
		});

		const base = repo.head();
		const checks = [{ id: "has-a", command: 'test -f src/a.txt', timeoutMs: 30_000, integrate: true }];
		const store = createRun(vcs.commonDir(), { title: "Curate run", base, repo: repo.dir, goal: SAMPLE_GOAL });
		await vcs.updateRef(baseRef(store.runId), base, null);
		await vcs.updateRef(integrationRef(store.runId), base, null);
		store.journal.append({ t: "goal.approved", sha256: hashGoal(SAMPLE_GOAL), checks, approvedBy: "user" });

		const dagOutcome = await runHerderDag(
			{ runId: store.runId, store, vcs, runtime, ownerSessionId: "curate-s1", roles, checks },
			{ steps: [{ id: "T1", task: "T1", role: "worker", prompt: "write a", message: "feat: raw a" }] },
		);
		expect(dagOutcome.status).toBe("completed");
		store.journal.append({
			t: "verify.completed",
			head: dagOutcome.head,
			checks: [{ id: "has-a", commit: dagOutcome.head, exitCode: 0, timedOut: false, durationMs: 5, tail: "", logRef: store.outputs.put(""), passed: true }],
			verdict: "met",
			criteria: [{ id: "AC-1", status: "met", evidence: "ok" }],
			verifierRan: false,
		});

		// Simulate crash right during fastForward after delivery.started is journaled.
		const crashingVcs = {
			...vcs,
			fastForward: async () => {
				throw new Error("simulated crash during fastForward");
			},
		};
		await expect(
			deliver(
				{
					runId: store.runId,
					store,
					vcs: crashingVcs,
					runtime,
					ownerSessionId: "curate-s1",
					roles,
					checks,
					title: "Curate run",
					confirm: async () => true,
				},
				{ mode: "series", curate: true },
			),
		).rejects.toThrow(/simulated crash/);

		const curatedTip = await vcs.readRef(curatedRef(store.runId));
		expect(curatedTip).toBeTruthy();
		expect(curatedTip).not.toBe(dagOutcome.head);

		// Aggressive git prune must keep the curated tip reachable!
		repo.git("prune", "--expire=now");
		expect(repo.git("rev-list", "--all").split("\n")).toContain(curatedTip);

		// Retrying delivery finishes cleanly and removes refs/herder/<runId>/curated on cleanup.
		const retried = await deliver(
			{
				runId: store.runId,
				store: openRun(vcs.commonDir(), store.runId),
				vcs,
				runtime,
				ownerSessionId: "curate-s1",
				roles,
				checks,
				title: "Curate run",
				confirm: async () => true,
			},
			{ mode: "series" },
		);
		expect(retried.status).toBe("delivered");
		expect(await vcs.readRef(curatedRef(store.runId))).toBeNull();
		expect(repo.read("src/a.txt")).toBe("hello\n");
	});

	it("routes Herder writing steps to approved Foreman workers and requires main-agent review before direct and background integration", async () => {
		const repo = fixtures.create({ "README.md": "# foreman herder\n", "src/.keep": "" });
		const host = createAgentHostContext({
			foremanQuota: {
				fetchQuotaSlots: async () => [
					{ slot: 1, canonicalId: "model-a", providerGroup: "g1", status: "exhausted" },
					{ slot: 2, canonicalId: "model-b", providerGroup: "g2", status: "available" },
				],
			},
		});

		const spawnedModels: Array<{ role: string; model?: string; thinking?: string }> = [];
		let workerWriteSeq = 0;
		const runtime = new WorkerRuntime({
			host,
			executor: async (ctx) => {
				spawnedModels.push({ role: ctx.role.name, model: ctx.request.model, thinking: ctx.request.thinking });
				if (ctx.role.name === "worker") {
					workerWriteSeq += 1;
					writeFileSync(join(ctx.cwd, "src/greet.ts"), `export function greet() { return "hi-${workerWriteSeq}"; }\n`);
					return { text: `wrote greet v${workerWriteSeq}`, usage: { input: 2, output: 2 } };
				}
				return { text: "read-only ok", usage: { input: 1, output: 1 } };
			},
		});
		const kernel = new OrchestrationKernel(runtime, host);
		const modelRegistry = {
			find: (provider: string, id: string) => ({ provider, id }),
			getAvailable: () => [
				{ provider: "magpie", id: "model-a" },
				{ provider: "magpie", id: "model-b" },
			],
		};
		const h = createMockPiHarness({ sessionId: "herder-foreman-1", cwd: repo.dir, modelRegistry });
		registerHerder(h.pi, kernel);
		await h.emitLifecycle("session_start", { reason: "startup" });

		// Activate Foreman pool on host (slot 1 exhausted, slot 2 available, thinking high).
		kernel.setForemanPool("herder-foreman-1", {
			workers: [
				{ provider: "magpie", modelId: "model-a" },
				{ provider: "magpie", modelId: "model-b" },
			],
			thinking: "high",
		});

		host.structuredUi = { request: async () => ({ choice: "approve", approved: true }) };
		const tool = h.tools.get("herder");
		const started = await tool.execute("s-1", { action: "start", goal: "Foreman Herder test" }, undefined, undefined, h.ctx);
		const runId = started.details.runId as string;
		await tool.execute("p-1", { action: "plan", goalMarkdown: SAMPLE_GOAL, planMarkdown: SAMPLE_PLAN }, undefined, undefined, h.ctx);

		// 1. Foreground launch with integrate: true in Foreman mode refuses to prevent review deadlock.
		await expect(
			tool.execute(
				"l-fg-bad",
				{ action: "launch", steps: [{ id: "T1", task: "T1", role: "worker", prompt: "write greet" }] },
				undefined,
				undefined,
				h.ctx,
			),
		).rejects.toThrow(/background: true/);

		// 2. Foreground launch with integrate: false succeeds, routes writer to slot 2 (model-b), and leaves read-only explorer unpinned!
		const fgNoInt = await tool.execute(
			"l-fg-ok",
			{
				action: "launch",
				integrate: false,
				steps: [
					{ id: "read-1", role: "explorer", prompt: "inspect repo" },
					{ id: "T1", task: "T1", role: "worker", prompt: "write greet" },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		expect(fgNoInt.content[0].text).toContain("For Foreman review");
		expect(spawnedModels).toHaveLength(2);
		expect(spawnedModels).toContainEqual({ role: "explorer", model: undefined, thinking: undefined });
		expect(spawnedModels).toContainEqual({ role: "worker", model: "magpie/model-b", thinking: "high" });

		// 3. Direct integration requires nonblank review summary in Foreman mode.
		const stepCommit = fgNoInt.details.steps.T1.step.commit as string;
		await expect(
			tool.execute("int-no-review", { action: "integrate", source: stepCommit, message: "feat: greet" }, undefined, undefined, h.ctx),
		).rejects.toThrow(/requires a nonblank review summary/);

		const intOk = await tool.execute(
			"int-ok",
			{
				action: "integrate",
				source: stepCommit,
				message: "feat: greet",
				task: "T1",
				review: "Inspected diff and confirmed greet exports cleanly.",
			},
			undefined,
			undefined,
			h.ctx,
		);
		expect(intOk.details.status).toBe("integrated");

		// 4. Background launch with integrated writing step pauses after checks and notifies main session for review!
		const headBeforeBg = (await (await openVcs(repo.dir)).readRef(integrationRef(runId)))!;
		const bgLaunch = await tool.execute(
			"l-bg",
			{
				action: "launch",
				background: true,
				steps: [{ id: "T2", task: "T2", role: "worker", prompt: "write greet v2", fresh: true, message: "feat: greet v2" }],
			},
			undefined,
			undefined,
			h.ctx,
		);
		expect(bgLaunch.details.launch).toBe(2);

		// Wait for pending review notification on herder:launch.
		const waitReviewDeadline = Date.now() + 10_000;
		let reviewMsg: { message: any } | undefined;
		while (!reviewMsg && Date.now() < waitReviewDeadline) {
			reviewMsg = h.sentMessages.find((m) => m.message.customType === HERDER_LAUNCH_MESSAGE_TYPE && m.message.details?.pendingReview);
			if (!reviewMsg) await new Promise((r) => setTimeout(r, 25));
		}
		expect(reviewMsg).toBeDefined();
		const pending = reviewMsg!.message.details.pendingReview;
		expect(pending.parent).toBe(headBeforeBg);
		expect(pending.checks).toEqual([{ id: "has-greet", passed: true }]);

		// Head MUST NOT advance before review!
		expect(await (await openVcs(repo.dir)).readRef(integrationRef(runId))).toBe(headBeforeBg);

		// Status surfaces the pending review, and checksOnly can inspect the candidate commit while paused!
		const statusRes = await tool.execute("st-1", { action: "status" }, undefined, undefined, h.ctx);
		expect(statusRes.details.pendingReview.commit).toBe(pending.commit);
		const chkRes = await tool.execute(
			"chk-1",
			{ action: "launch", checksOnly: true, commit: pending.commit },
			undefined,
			undefined,
			h.ctx,
		);
		expect(chkRes.details.checks[0].passed).toBe(true);

		// Mismatched commit or blank review rejects WITHOUT cancelling pending review!
		await expect(
			tool.execute("rev-bad-sha", { action: "review", commit: "deadbeef", review: "looks good" }, undefined, undefined, h.ctx),
		).rejects.toThrow(/does not match/);
		await expect(
			tool.execute("rev-blank", { action: "review", commit: pending.commit, review: "   " }, undefined, undefined, h.ctx),
		).rejects.toThrow(/requires a nonblank review summary/);

		// Matching review unblocks integration and completes the launch!
		const revOk = await tool.execute(
			"rev-ok",
			{ action: "review", commit: pending.commit, review: "Verified diff and re-ran has-greet." },
			undefined,
			undefined,
			h.ctx,
		);
		expect(revOk.details.commit).toBe(pending.commit);

		const doneDeadline = Date.now() + 10_000;
		let settledMsg: { message: any } | undefined;
		while (!settledMsg && Date.now() < doneDeadline) {
			settledMsg = h.sentMessages.find(
				(m) => m.message.customType === HERDER_LAUNCH_MESSAGE_TYPE && m.message.details?.launch === 2 && m.message.details?.status === "completed",
			);
			if (!settledMsg) await new Promise((r) => setTimeout(r, 25));
		}
		expect(settledMsg).toBeDefined();
		expect(await (await openVcs(repo.dir)).readRef(integrationRef(runId))).toBe(pending.commit);

		// 5. Stopping a background launch while paused for Foreman review cancels the review and keeps integration head unmoved!
		const headBeforeStop = pending.commit;
		await tool.execute(
			"l-bg-stop",
			{
				action: "launch",
				background: true,
				steps: [{ id: "T3", task: "T3", role: "worker", prompt: "write greet v3", fresh: true, message: "feat: greet v3" }],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const waitStopReviewDeadline = Date.now() + 10_000;
		let pending3: any;
		while (!pending3 && Date.now() < waitStopReviewDeadline) {
			const msg = h.sentMessages.find(
				(m) => m.message.customType === HERDER_LAUNCH_MESSAGE_TYPE && m.message.details?.launch === 3 && m.message.details?.pendingReview,
			);
			pending3 = msg?.message.details.pendingReview;
			if (!pending3) await new Promise((r) => setTimeout(r, 25));
		}
		expect(pending3).toBeDefined();
		const stopped = await tool.execute("l-stop", { action: "launch", stop: true }, undefined, undefined, h.ctx);
		expect(stopped.details.status).toBe("stopped");
		expect(await (await openVcs(repo.dir)).readRef(integrationRef(runId))).toBe(headBeforeStop);

		await h.emitLifecycle("session_shutdown");
		await runtime.disposeSession("herder-foreman-1");
	});
});
