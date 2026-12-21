import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentHostContext } from "../../host-context.ts";
import type { OrchestrationStateSnapshot } from "../../orchestration-contract.ts";
import { OrchestrationKernel } from "../src/kernel.ts";
import { WorkerRuntime } from "../src/runtime.ts";
import { clearSwarmBoardsForTests, registerSwarmBoard } from "../src/swarm/board.ts";
import { registerSwarmMode } from "../src/swarm/mode.ts";
import { createMockPiHarness } from "./support/git-fixture.ts";

afterEach(() => {
	clearSwarmBoardsForTests();
	vi.useRealTimers();
});

describe("OrchestrationHostBridge & activeDescendants", () => {
	it("publishes snapshots, dispatches control commands, stops targets, and updates activeDescendants", async () => {
		const steered: string[] = [];
		const runtime = new WorkerRuntime({
			executor: async (ctx) => {
				ctx.onSession({
					id: `s-${ctx.workerId}`,
					session: {
						steer: async (msg: string) => {
							steered.push(msg);
						},
						abort: async () => {},
						dispose: () => {},
						extensionRunner: { hasHandlers: () => false },
					} as any,
				});
				return new Promise((resolve) => {
					ctx.signal.addEventListener("abort", () => resolve({ text: "", aborted: true, usage: { input: 0, output: 0 } }));
				});
			},
		});

		const host = createAgentHostContext();
		const kernel = new OrchestrationKernel(runtime, host);
		expect(host.orchestrationBridge).toBe(kernel.bridge);

		const snapshots: OrchestrationStateSnapshot[] = [];
		const unsub = kernel.bridge.subscribe((snap) => snapshots.push(snap));

		const h = createMockPiHarness({ sessionId: "bridge-s1" });
		const isOn = registerSwarmMode(h.pi, kernel);
		registerSwarmBoard(h.pi, kernel, isOn);
		await h.emitLifecycle("session_start", { reason: "startup" });

		// Toggle swarm via dispatchCommand.
		const offRes = await kernel.bridge.dispatchCommand("bridge-s1", { action: "set_swarm", enabled: false });
		expect(offRes.ok).toBe(true);
		expect(offRes.snapshot?.swarmActive).toBe(false);

		const onRes = await kernel.bridge.dispatchCommand("bridge-s1", { action: "set_swarm", enabled: true });
		expect(onRes.ok).toBe(true);
		expect(onRes.snapshot?.swarmActive).toBe(true);

		// Spawn worker and verify active count + activeDescendants integration.
		const handle = runtime.spawn({
			ownerSessionId: "bridge-s1",
			kind: "swarm",
			role: "worker",
			prompt: "work",
			cwd: h.ctx.cwd,
			background: true,
		});
		expect(kernel.bridge.countActive("bridge-s1")).toBe(1);
		expect(host.activeDescendants.readTotal()).toBeGreaterThanOrEqual(1);

		// Steer via bridge.
		const steerRes = await kernel.bridge.dispatchCommand("bridge-s1", {
			action: "worker_steer",
			workerId: handle.workerId,
			message: "adjust plan",
		});
		expect(steerRes.ok).toBe(true);
		expect(steered).toEqual(["adjust plan"]);

		// Stop via stopTarget using canonical "worker" kind.
		const stopRes = await kernel.bridge.stopTarget("bridge-s1", { kind: "worker", workerId: handle.workerId });
		expect(stopRes).toEqual({ ok: true, stopped: true, abortedIds: [handle.workerId] });
		await handle.promise;
		expect(kernel.bridge.countActive("bridge-s1")).toBe(0);

		// Stopping an already stopped worker reports alreadyStopped.
		const again = await kernel.bridge.stopTarget("bridge-s1", { kind: "worker", workerId: handle.workerId });
		expect(again).toEqual({ ok: true, stopped: false, alreadyStopped: true });

		// Board clear prunes settled cards.
		await h.tools.get("board").execute("add-done", { action: "add", title: "Done item", status: "done" }, undefined, undefined, h.ctx);
		const clearRes = await kernel.bridge.dispatchCommand("bridge-s1", { action: "board_clear" });
		expect(clearRes.ok).toBe(true);
		expect(clearRes.snapshot?.board.cards.every((c) => c.status !== "done" && c.status !== "failed")).toBe(true);

		// Herder stop delegate wiring.
		let stoppedHerder: string | undefined;
		kernel.registerSessionHandlers("bridge-s1", {
			stopHerder: (runId, scope) => {
				stoppedHerder = `${runId}:${scope}`;
				return true;
			},
		});
		const herderRes = await kernel.bridge.dispatchCommand("bridge-s1", {
			action: "herder_stop",
			runId: "20261208-000000-1234",
			scope: "run",
		});
		expect(herderRes.ok).toBe(true);
		expect(stoppedHerder).toBe("20261208-000000-1234:run");

		expect(snapshots.length).toBeGreaterThan(0);
		unsub();
		await h.emitLifecycle("session_shutdown");
		await runtime.disposeSession("bridge-s1");
	});

	it("clamps and sanitizes getSnapshot() to @pika/protocol wire bounds while keeping full WorkerExecutionResult.output", async () => {
		const oversizedOutput = "A".repeat(90 * 1024);
		const oversizedError = "E".repeat(24 * 1024);
		const oversizedDesc = "D".repeat(8 * 1024);
		const oversizedDiff = "X".repeat(24 * 1024);
		const runtime = new WorkerRuntime({
			executor: async (ctx) => {
				if (ctx.request.prompt === "fail") {
					throw new Error(oversizedError);
				}
				return { text: oversizedOutput, usage: { input: 1, output: 1 } };
			},
			acquireWorktree: () => ({
				workerId: "w",
				repoRoot: "/tmp/repo",
				commonDir: "/tmp/repo/.git",
				path: "/tmp/repo/.git/herder/worktrees/workers/w",
				branch: "pika/worker/w\nwith-newline",
				baseHead: "abc123\tdef",
				vcs: {} as any,
			}),
			finalizeWorktree: (lease) => ({
				path: lease.path,
				branch: lease.branch,
				baseHead: lease.baseHead,
				status: "conflict",
				conflictFiles: Array.from({ length: 600 }, (_, i) => `src/file-${i}.ts`),
				diffStat: oversizedDiff,
			}),
		});

		const kernel = new OrchestrationKernel(runtime);
		kernel.ensureSession("bounds-s1");

		// Spawn 1 huge-output worker with worktree + 1 failed huge-error worker + 270 extra workers (> 256 cap).
		const bigHandle = runtime.spawn({
			ownerSessionId: "bounds-s1",
			kind: "agent",
			role: "worker",
			description: oversizedDesc,
			prompt: "big",
			cwd: "/tmp/repo",
			isolation: "worktree",
			background: true,
		});
		const bigResult = await bigHandle.promise;
		// Full untruncated output MUST remain intact for tool results!
		expect(bigResult.output.length).toBe(90 * 1024);

		const errHandle = runtime.spawn({
			ownerSessionId: "bounds-s1",
			kind: "agent",
			role: "worker",
			prompt: "fail",
			cwd: "/tmp/repo",
			background: true,
		});
		await errHandle.promise;

		for (let i = 0; i < 270; i++) {
			const h = runtime.spawn({
				ownerSessionId: "bounds-s1",
				kind: "agent",
				role: "worker",
				prompt: `p-${i}`,
				cwd: "/tmp/repo",
				background: true,
			});
			await h.promise;
		}

		// Populate > 64 herderRuns and > 64 councils with multiline & control-char titles/labels.
		for (let i = 0; i < 70; i++) {
			kernel.upsertHerderRun("bounds-s1", {
				runId: `run-${i}`,
				title: `Run ${i}\nmultiline\x07title ${"T".repeat(300)}`,
				status: "running\nok",
				running: i === 69,
				launchActive: i === 69,
				goal: "G".repeat(32 * 1024),
				planSummary: "P".repeat(32 * 1024),
				completedSteps: 5,
				totalSteps: 3, // deliberately invalid > totalSteps to verify clamping
				steps: [
					{
						stepId: `step-${i}`,
						label: `Step\n${i}\t${"L".repeat(300)}`,
						status: "ok",
						running: false,
						summary: "S".repeat(16 * 1024),
					},
				],
			});
			kernel.upsertCouncil("bounds-s1", {
				councilId: `council-${i}`,
				title: `Council\n${i}\r\n${"C".repeat(300)}`,
				status: "running",
				running: i === 69,
				phase: "Round 1\nPhase",
				advisors: [
					{
						advisorId: "caspar",
						label: `Caspar\n${"M".repeat(300)}`,
						status: "done",
						running: false,
						summary: "R".repeat(16 * 1024),
					},
				],
			});
		}

		const snapshot = kernel.getSnapshot("bounds-s1")!;
		expect(snapshot).toBeDefined();

		const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
		expect(snapshot.workers.length).toBeLessThanOrEqual(256);
		expect(snapshot.herderRuns.length).toBeLessThanOrEqual(64);
		expect(snapshot.councils.length).toBeLessThanOrEqual(64);
		expect(Buffer.byteLength(JSON.stringify(snapshot), "utf8")).toBeLessThanOrEqual(768 * 1024);

		for (const w of snapshot.workers) {
			if (w.output !== undefined) expect(Buffer.byteLength(w.output, "utf8")).toBeLessThanOrEqual(64 * 1024);
			if (w.error !== undefined) expect(Buffer.byteLength(w.error, "utf8")).toBeLessThanOrEqual(16 * 1024);
			if (w.description !== undefined) expect(Buffer.byteLength(w.description, "utf8")).toBeLessThanOrEqual(4 * 1024);
			if (w.worktree) {
				expect(CONTROL.test(w.worktree.branch)).toBe(false);
				expect(w.worktree.branch.length).toBeLessThanOrEqual(255);
				expect(w.worktree.conflictFiles?.length ?? 0).toBeLessThanOrEqual(512);
				if (w.worktree.diffStat !== undefined) {
					expect(Buffer.byteLength(w.worktree.diffStat, "utf8")).toBeLessThanOrEqual(16 * 1024);
				}
			}
		}

		for (const run of snapshot.herderRuns) {
			expect(CONTROL.test(run.title)).toBe(false);
			expect(run.title.length).toBeLessThanOrEqual(256);
			expect(CONTROL.test(run.status)).toBe(false);
			expect(run.completedSteps!).toBeLessThanOrEqual(run.totalSteps!);
			for (const step of run.steps) {
				expect(CONTROL.test(step.label)).toBe(false);
				expect(step.label.length).toBeLessThanOrEqual(256);
			}
		}

		for (const council of snapshot.councils) {
			expect(CONTROL.test(council.title)).toBe(false);
			expect(council.title.length).toBeLessThanOrEqual(256);
			if (council.phase !== undefined) expect(CONTROL.test(council.phase)).toBe(false);
			for (const adv of council.advisors) {
				expect(CONTROL.test(adv.label)).toBe(false);
				expect(adv.label.length).toBeLessThanOrEqual(256);
			}
		}

		await runtime.disposeSession("bounds-s1");
	});

	it("coalesces rapid non-terminal worker updates via trailing timer, flushes immediately on terminal transitions, and tracks active counts incrementally", async () => {
		vi.useFakeTimers();
		let triggerTool!: (name: string | undefined) => void;
		let finishWorker!: () => void;
		const runtime = new WorkerRuntime({
			executor: async (ctx) => {
				triggerTool = (name) => ctx.onActiveTool(name);
				await new Promise<void>((resolve) => {
					finishWorker = resolve;
				});
				return { text: "done", usage: { input: 1, output: 1 } };
			},
		});
		const host = createAgentHostContext();
		const kernel = new OrchestrationKernel(runtime, host, { snapshotThrottleMs: 150 });
		kernel.ensureSession("throttle-s1");

		const broadcasts: OrchestrationStateSnapshot[] = [];
		const unsub = kernel.subscribe((snap) => broadcasts.push(snap));

		const handle = runtime.spawn({
			ownerSessionId: "throttle-s1",
			kind: "agent",
			role: "worker",
			prompt: "work",
			cwd: "/tmp",
			background: true,
		});
		// "started" flushes immediately.
		expect(broadcasts).toHaveLength(1);
		expect(kernel.countActive("throttle-s1")).toBe(1);
		expect(kernel.countActive()).toBe(1);

		// Burst of 20 non-terminal tool updates must NOT broadcast synchronously.
		for (let i = 0; i < 20; i++) {
			triggerTool(`tool-${i}`);
		}
		expect(broadcasts).toHaveLength(1);

		// One trailing broadcast after throttle window with latest tool state.
		await vi.advanceTimersByTimeAsync(150);
		expect(broadcasts).toHaveLength(2);
		expect(broadcasts[1]!.workers[0]?.activeTool).toBe("tool-19");

		// Another burst followed immediately by settlement flushes right away without waiting 150ms.
		triggerTool("final-tool");
		expect(broadcasts).toHaveLength(2);
		finishWorker();
		await handle.promise;
		expect(broadcasts).toHaveLength(3);
		expect(broadcasts[2]!.workers[0]?.status).toBe("done");
		expect(kernel.countActive("throttle-s1")).toBe(0);
		expect(kernel.countActive()).toBe(0);

		// No stray duplicate broadcast when the cancelled timer window passes.
		await vi.advanceTimersByTimeAsync(200);
		expect(broadcasts).toHaveLength(3);

		// Verify deduplicated active counting across herderRuns and councils with/without active workers.
		kernel.upsertHerderRun("throttle-s1", {
			runId: "run-1",
			title: "Run 1",
			status: "running",
			running: true,
			launchActive: true,
			steps: [],
		});
		expect(kernel.countActive("throttle-s1")).toBe(1);
		kernel.upsertHerderRun("throttle-s1", {
			runId: "run-1",
			title: "Run 1",
			status: "delivered",
			running: false,
			launchActive: false,
			steps: [],
		});
		expect(kernel.countActive("throttle-s1")).toBe(0);

		unsub();
		await runtime.disposeSession("throttle-s1");
	});
});
