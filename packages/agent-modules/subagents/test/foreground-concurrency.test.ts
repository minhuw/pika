import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
	resumeAgent: vi.fn(),
}));

vi.mock("../src/worktree.js", () => ({
	createWorktree: vi.fn(),
	cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
	pruneWorktrees: vi.fn(),
	isWorktreeIsolationEnabled: vi.fn(() => true),
}));

import { runAgent } from "../src/agent-runner.js";
import { createWorktree } from "../src/worktree.js";
import { bgSpawn, fgSpawn, flushTick, mockCtx, mockPi, recordFor, setupControllableRuns } from "./helpers/suite-a-fixtures.js";

describe("maxConcurrentForeground", () => {
	let manager: AgentManager;

	const init = (fgLimit = 1, bgLimit?: number) => {
		manager?.dispose();
		const runs = setupControllableRuns(runAgent, { clear: true });
		manager = new AgentManager(undefined, bgLimit);
		if (fgLimit !== 0) manager.setMaxConcurrentForeground(fgLimit);
		return runs;
	};

	beforeEach(() => {
		vi.mocked(runAgent).mockClear();
	});

	afterEach(() => {
		manager?.dispose();
		vi.mocked(createWorktree).mockReset();
	});

	it("is unlimited by default, stays synchronous, and clamps negative limits to 0", () => {
		init(0);
		expect(manager.getMaxConcurrentForeground()).toBe(0);
		for (const p of ["a", "b", "c"]) void fgSpawn(manager, p);
		expect(runAgent).toHaveBeenCalledTimes(3);
		for (const p of ["a", "b", "c"]) expect(recordFor(manager, p).status).toBe("running");

		manager.setMaxConcurrentForeground(-3);
		expect(manager.getMaxConcurrentForeground()).toBe(0);
	});

	it("queues blocking spawns past the limit, drains FIFO, and drains immediately when cleared", async () => {
		const { settle } = init(1);
		const [first, second, third] = [fgSpawn(manager, "a"), fgSpawn(manager, "b"), fgSpawn(manager, "c")];
		expect(runAgent).toHaveBeenCalledTimes(1);
		expect([recordFor(manager, "b").status, recordFor(manager, "c").status]).toEqual(["queued", "queued"]);

		settle("a");
		expect(await first).toMatchObject({ record: { status: "completed", result: "a-result" } });
		expect([recordFor(manager, "b").status, recordFor(manager, "c").status]).toEqual(["running", "queued"]);

		settle("b");
		expect(await second).toMatchObject({ record: { result: "b-result" } });
		settle("c");
		expect(await third).toMatchObject({ record: { result: "c-result" } });

		init(1);
		for (const p of ["x", "y", "z"]) void fgSpawn(manager, p);
		expect(runAgent).toHaveBeenCalledTimes(1);
		manager.setMaxConcurrentForeground(0);
		expect(runAgent).toHaveBeenCalledTimes(3);
	});

	it("never queues nested children, workflow children, or detached spawns, and counts bypassQueue slots", () => {
		init(1);
		void fgSpawn(manager, "parent");
		expect(recordFor(manager, "parent").status).toBe("running");
		void fgSpawn(manager, "child", { parentAgentId: recordFor(manager, "parent").id, depth: 2 });
		expect(recordFor(manager, "child").status).toBe("running");
		expect(runAgent).toHaveBeenCalledTimes(2);

		init(1);
		for (const p of ["wf-a", "wf-b", "wf-c"]) void fgSpawn(manager, p, { workflowId: "wf1" });
		for (const p of ["wf-a", "wf-b", "wf-c"]) expect(recordFor(manager, p).status).toBe("running");
		expect(runAgent).toHaveBeenCalledTimes(3);
		void fgSpawn(manager, "mine-1");
		void fgSpawn(manager, "mine-2");
		expect([recordFor(manager, "mine-1").status, recordFor(manager, "mine-2").status]).toEqual(["running", "queued"]);

		init(1);
		void fgSpawn(manager, "holder");
		manager.spawn(mockPi, mockCtx, "worker", "rpc", { description: "rpc", isBackground: false });
		expect(recordFor(manager, "rpc").status).toBe("running");

		init(1);
		void fgSpawn(manager, "holder");
		void fgSpawn(manager, "scheduled", { bypassQueue: true });
		void fgSpawn(manager, "next");
		expect([recordFor(manager, "scheduled").status, recordFor(manager, "next").status]).toEqual(["running", "queued"]);
	});

	it("keeps foreground and background pools independent without head-of-line blocking", async () => {
		const { settle } = init(1, 1);
		bgSpawn(manager, "bg1");
		bgSpawn(manager, "bg2");
		expect([recordFor(manager, "bg1").status, recordFor(manager, "bg2").status]).toEqual(["running", "queued"]);

		void fgSpawn(manager, "fg1");
		void fgSpawn(manager, "fg2");
		expect([recordFor(manager, "fg1").status, recordFor(manager, "fg2").status, recordFor(manager, "bg2").status]).toEqual([
			"running",
			"queued",
			"queued",
		]);

		settle("bg1");
		await flushTick();
		expect([recordFor(manager, "bg2").status, recordFor(manager, "fg2").status]).toEqual(["running", "queued"]);
	});

	describe("cancellation", () => {
		it("resolves (never rejects) when a queued agent is aborted and does not resurrect on slot free", async () => {
			const { settle } = init(1);
			void fgSpawn(manager, "holder");
			const queued = fgSpawn(manager, "victim");
			expect(manager.abort(recordFor(manager, "victim").id)).toBe(true);

			const { record } = await queued;
			expect(record.status).toBe("stopped");
			expect(record.promise).toBeUndefined();
			expect(record.completedAt).toBeDefined();

			settle("holder");
			await flushTick();
			expect(runAgent).toHaveBeenCalledTimes(1);
		});

		it.each([
			[
				"caller signal aborts while queued (Esc)",
				(m: AgentManager) => {
					const ac = new AbortController();
					const queued = fgSpawn(m, "victim", { signal: ac.signal });
					expect(recordFor(m, "victim").status).toBe("queued");
					ac.abort();
					return queued;
				},
				"stopped",
			],
			[
				"abortAll() cancels queued waiter",
				(m: AgentManager) => {
					const queued = fgSpawn(m, "victim");
					m.abortAll();
					return queued;
				},
				"stopped",
			],
			[
				"dispose() releases queued waiter",
				(m: AgentManager) => {
					const queued = fgSpawn(m, "victim");
					void m.dispose();
					return queued;
				},
				undefined,
			],
		] as const)("releases queued waiter: %s", async (_label, trigger, expectedStatus) => {
			init(1);
			void fgSpawn(manager, "holder");
			const res = await trigger(manager);
			expect(res).toBeDefined();
			if (expectedStatus) expect(res.record.status).toBe(expectedStatus);
		});

		it("handles already-aborted signals both with pool on (never enqueued) and pool off (stopped immediately)", async () => {
			init(1);
			void fgSpawn(manager, "holder");
			const ac1 = new AbortController();
			ac1.abort();
			expect((await fgSpawn(manager, "victim", { signal: ac1.signal })).record.status).toBe("stopped");
			expect(runAgent).toHaveBeenCalledTimes(1);

			init(0);
			expect(manager.getMaxConcurrentForeground()).toBe(0);
			const ac2 = new AbortController();
			ac2.abort();
			void fgSpawn(manager, "doomed", { signal: ac2.signal });
			expect(recordFor(manager, "doomed").status).toBe("stopped");
			expect(recordFor(manager, "doomed").abortController?.signal.aborted).toBe(true);
		});
	});

	describe("slot accounting & mid-run limit changes", () => {
		it("frees slot on error and frees slot exactly once when a running agent is aborted", async () => {
			const rejectors = new Map<string, (e: unknown) => void>();
			vi.mocked(runAgent).mockImplementation(
				(_c: any, _t: any, prompt: any) =>
					new Promise<any>((_r, reject) => {
						rejectors.set(prompt as string, reject);
					}),
			);
			manager = new AgentManager();
			manager.setMaxConcurrentForeground(1);
			const errRun = fgSpawn(manager, "a");
			void fgSpawn(manager, "b");
			expect(recordFor(manager, "b").status).toBe("queued");
			rejectors.get("a")!(new Error("boom"));
			expect((await errRun).record.status).toBe("error");
			expect(recordFor(manager, "b").status).toBe("running");

			const { settle } = init(1);
			const first = fgSpawn(manager, "a");
			void fgSpawn(manager, "b");
			void fgSpawn(manager, "c");
			manager.abort(recordFor(manager, "a").id);
			settle("a");
			await first;
			expect([recordFor(manager, "b").status, recordFor(manager, "c").status]).toEqual(["running", "queued"]);
		});

		it("rethrows drain-time startup failure, marks resultConsumed, and keeps draining", async () => {
			const { settle } = init(1);
			vi.mocked(createWorktree).mockReturnValue(undefined as any);
			const first = fgSpawn(manager, "holder");
			const doomed = fgSpawn(manager, "doomed", { isolation: "worktree" });
			const after = fgSpawn(manager, "after");
			expect(recordFor(manager, "doomed").status).toBe("queued");

			settle("holder");
			await first;
			await expect(doomed).rejects.toThrow(/worktree/i);
			expect(recordFor(manager, "doomed")).toMatchObject({ status: "error", resultConsumed: true });
			expect(recordFor(manager, "after").status).toBe("running");
			settle("after");
			await after;
		});

		it("keeps slot accounting balanced when limit is cleared or enabled mid-run", async () => {
			const runs1 = init(1);
			const a1 = fgSpawn(manager, "a");
			manager.setMaxConcurrentForeground(0);
			runs1.settle("a");
			await a1;
			await flushTick();
			manager.setMaxConcurrentForeground(1);
			void fgSpawn(manager, "b");
			await flushTick();
			expect(recordFor(manager, "b").status).toBe("running");

			const runs2 = init(0);
			const a2 = fgSpawn(manager, "a");
			manager.setMaxConcurrentForeground(1);
			runs2.settle("a");
			await a2;
			await flushTick();
			void fgSpawn(manager, "b");
			void fgSpawn(manager, "c");
			await flushTick();
			expect([recordFor(manager, "b").status, recordFor(manager, "c").status]).toEqual(["running", "queued"]);
		});
	});

	it("tracks queued foreground in hasRunning/waitForAll, fires per-caller onSpawned on drain, and reports queue ahead count", async () => {
		const { settle } = init(1);
		void fgSpawn(manager, "a");
		void fgSpawn(manager, "b");
		expect(manager.hasRunning()).toBe(true);
		const all = manager.waitForAll();
		settle("a");
		await flushTick();
		settle("b");
		await all;
		expect(recordFor(manager, "b").status).toBe("completed");

		const runs2 = init(1);
		const [firstHook, secondHook] = [vi.fn(), vi.fn()];
		const first = manager.spawnAndWait(mockPi, mockCtx, "worker", "a", { description: "a" }, firstHook);
		const second = manager.spawnAndWait(mockPi, mockCtx, "worker", "b", { description: "b" }, secondHook);
		expect(firstHook).toHaveBeenCalledTimes(1);
		expect(secondHook).not.toHaveBeenCalled();
		runs2.settle("a");
		await first;
		expect(secondHook).toHaveBeenCalledTimes(1);
		expect(secondHook).toHaveBeenCalledWith(recordFor(manager, "b").id);
		expect(firstHook).toHaveBeenCalledTimes(1);
		runs2.settle("b");
		await second;

		init(1);
		const onQueued = vi.fn();
		void fgSpawn(manager, "holder");
		void fgSpawn(manager, "b", { onQueued });
		void fgSpawn(manager, "c", { onQueued });
		expect(onQueued).toHaveBeenNthCalledWith(1, recordFor(manager, "b").id, 0);
		expect(onQueued).toHaveBeenNthCalledWith(2, recordFor(manager, "c").id, 1);
	});
});
