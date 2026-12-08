import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { registerAgents } from "../src/agent-types.js";
import type { AgentRecord } from "../src/types.js";
import { addUsage } from "../src/usage.js";
import {
	bgSpawn,
	createTempEnv,
	fgSpawn,
	flushTick,
	makeRunResult,
	mockCtx,
	mockPi,
	mockResolvedRun,
	mockSession,
	recordFor,
	setupControllableRuns,
} from "./helpers/suite-a-fixtures.js";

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

import { type RunResult, resumeAgent, runAgent } from "../src/agent-runner.js";
import { cleanupWorktree, createWorktree, isWorktreeIsolationEnabled, pruneWorktrees } from "../src/worktree.js";

const managers: AgentManager[] = [];
let manager: AgentManager;
const makeManager = (...args: ConstructorParameters<typeof AgentManager>) => {
	manager = new AgentManager(...args);
	managers.push(manager);
	return manager;
};

beforeEach(() => makeManager());
afterEach(async () => {
	for (const m of managers.splice(0)) await m.dispose();
});

const WT = { path: "/wt/copy", branch: "pi-agent-x", baseSha: "abc", workPath: "/wt/copy" };
const wtAt = (tag: string) => ({ path: `/wt/${tag}`, branch: `pi-agent-${tag}`, baseSha: "abc", workPath: `/wt/${tag}` });
const rec = (id: string) => manager.getRecord(id)!;
const bg = (prompt = "test", opts: any = {}) => bgSpawn(manager, prompt, opts);
const fg = (prompt = "test", opts: any = {}) => fgSpawn(manager, prompt, opts);
const spawn = (prompt = "test", opts: any = {}, type = "worker") =>
	manager.spawn(mockPi, mockCtx, type, prompt, { description: prompt, ...opts });
const bgResume = (id: string, prompt: string, opts: any = {}) => manager.resume(id, prompt, undefined, { isBackground: true, ...opts });
const resolvedRun = (overrides?: Record<string, unknown>) => mockResolvedRun(runAgent, overrides);
const resolvedResume = (overrides: Record<string, unknown> = {}) =>
	vi.mocked(resumeAgent).mockResolvedValue({ text: "second", aborted: false, steered: false, ...overrides } as any);
const hangRun = () => vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
const hangResume = () => vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}));
const lastRunOpts = () => vi.mocked(runAgent).mock.lastCall![3];
const lastResumeOpts = () => vi.mocked(resumeAgent).mock.calls.at(-1)![2]!;
const flushImmediate = () => new Promise<void>((r) => setImmediate(r));

function deferMock<T>(mockFn: any, map: (...a: any[]) => T) {
	let resolve!: (v: T) => void;
	vi.mocked(mockFn).mockImplementationOnce(() => new Promise<T>((r) => void (resolve = r)));
	return (...a: any[]) => resolve(map(...a));
}

const deferredRun = () => deferMock<RunResult>(runAgent, (o?: Record<string, unknown>) => makeRunResult(o));
const deferredResume = () =>
	deferMock(resumeAgent, (o: Record<string, unknown> = {}) => ({ text: "second", aborted: false, steered: false, ...o }));
const deferredWorktree = (value: any) => deferMock(createWorktree, () => value);

const mockRunWith = (fn: (opts: any) => unknown) =>
	vi.mocked(runAgent).mockImplementation(async (_c, _t, _p, opts: any) => (await fn(opts), makeRunResult()));

const mockResumeWith = (fn: (opts: any) => unknown, text = "ok") =>
	vi.mocked(resumeAgent).mockImplementation(async (_s, _p, opts: any) => (await fn(opts), { text, aborted: false, steered: false }));

function deferSessionRun(session: any, responseText = "ok") {
	let createSession!: () => void;
	let finish!: () => void;
	vi.mocked(runAgent).mockImplementationOnce(
		(_c: any, _t: any, _p: any, opts: any) =>
			new Promise<any>((resolve) => {
				createSession = () => opts.onSessionCreated?.(session);
				finish = () => resolve(makeRunResult({ responseText, session }));
			}),
	);
	return { createSession: () => createSession(), finish: () => finish() };
}

const abortableRun = () =>
	vi
		.mocked(runAgent)
		.mockImplementation(
			(_c: any, _t: any, _p: any, opts: any) =>
				new Promise<any>((r) =>
					opts.signal?.addEventListener("abort", () => r(makeRunResult({ responseText: "", aborted: true })), { once: true }),
				),
		);

async function spawnSettled(opts: any = {}, responseText = "first"): Promise<string> {
	resolvedRun({ responseText });
	const id = bg("task", opts);
	await rec(id).promise;
	return id;
}

describe("AgentManager — Bug 1 race condition (resultConsumed vs onComplete)", () => {
	it.each([
		["reproduces bug: set after await", "after", false],
		["fix: pre-marked before await", "before", true],
		["normal case: never marked", "never", false],
	] as const)("%s", async (_label, when, expected) => {
		let seen: { record: AgentRecord; consumed: boolean | undefined } | undefined;
		makeManager((r) => void (seen = { record: r, consumed: r.resultConsumed }));
		resolvedRun();
		const record = rec(bg());
		if (when === "before") record.resultConsumed = true;
		await record.promise;
		if (when === "after") record.resultConsumed = true;
		expect(seen?.record).toBeDefined();
		if (expected) expect(seen!.consumed).toBe(true);
		else expect(seen!.consumed).toBeFalsy();
	});

	it("onComplete IS called for foreground agents (lifecycle symmetry)", async () => {
		const completed: AgentRecord[] = [];
		makeManager((r) => completed.push(r));
		resolvedRun();
		const { record } = await fg();
		expect(completed[0]).toBe(record);
		expect(completed[0]).toMatchObject({ status: "completed", resultConsumed: true });
	});
});

describe("AgentManager — spawnAndWait onSpawned + foreground output file wiring (#105)", () => {
	it("fields set on the record in onSpawned are visible when onSessionCreated fires", async () => {
		let capturedId: string | undefined;
		let outputFileSeenAtSessionCreated: string | undefined;
		mockRunWith(async (opts) => {
			await Promise.resolve();
			opts.onSessionCreated?.(mockSession());
			outputFileSeenAtSessionCreated = capturedId ? manager.getRecord(capturedId)?.outputFile : undefined;
		});
		await manager.spawnAndWait(mockPi, mockCtx, "worker", "test", { description: "test" }, (fgId) => {
			capturedId = fgId;
			rec(fgId).outputFile = "/fake/agent.jsonl";
		});
		expect(outputFileSeenAtSessionCreated).toBe("/fake/agent.jsonl");
	});

	it("onSpawned id matches the id returned by spawnAndWait", async () => {
		let spawnedId: string | undefined;
		resolvedRun();
		const { id } = await manager.spawnAndWait(mockPi, mockCtx, "worker", "test", { description: "test" }, (fgId) => {
			spawnedId = fgId;
		});
		expect(spawnedId).toBe(id);
	});

	it("restores the shared onSpawned callback before awaiting the foreground run", async () => {
		const finishFirst = deferredRun();
		vi.mocked(runAgent).mockResolvedValueOnce(makeRunResult({ responseText: "second" }));
		const firstCallback = vi.fn();
		const first = manager.spawnAndWait(mockPi, mockCtx, "worker", "first", { description: "first" }, firstCallback);
		const secondId = bg("second");
		expect(firstCallback).toHaveBeenCalledTimes(1);
		await rec(secondId).promise;
		finishFirst({ responseText: "first" });
		await first;
	});

	it("onComplete fires on the error path with resultConsumed=true", async () => {
		const completed: AgentRecord[] = [];
		makeManager((r) => completed.push(r));
		vi.mocked(runAgent).mockRejectedValue(new Error("agent failed"));
		const { record } = await fg();
		expect(completed[0]).toBe(record);
		expect(completed[0]).toMatchObject({ status: "error", resultConsumed: true });
	});
});

describe("AgentManager — nested runtime propagation", () => {
	it("stores nesting metadata and passes the owning manager/runtime to runAgent", async () => {
		resolvedRun();
		const id = spawn(
			"nested",
			{ isBackground: true, depth: 2, parentAgentId: "parent-1", maxSubagentDepth: 3, configCwd: "/trusted/config" },
			"scout",
		);
		await rec(id).promise;
		expect(rec(id)).toMatchObject({ depth: 2, parentAgentId: "parent-1", maxSubagentDepth: 3 });
		expect(runAgent).toHaveBeenLastCalledWith(
			mockCtx,
			"scout",
			"nested",
			expect.objectContaining({
				configCwd: "/trusted/config",
				nestedRuntime: { manager, parentAgentId: id, depth: 2, maxSubagentDepth: 3 },
			}),
		);
	});

	it("tells the runner which spawns are nested, so only top-level ones persist", async () => {
		resolvedRun();
		const child = spawn("child", { isBackground: true, depth: 2, parentAgentId: "parent-1" }, "scout");
		await rec(child).promise;
		expect(runAgent).toHaveBeenLastCalledWith(mockCtx, "scout", "child", expect.objectContaining({ nested: true }));
		const top = spawn("top", { isBackground: true }, "scout");
		await rec(top).promise;
		expect(runAgent).toHaveBeenLastCalledWith(mockCtx, "scout", "top", expect.objectContaining({ nested: false }));
	});

	it("defaults top-level subagents to depth one", async () => {
		resolvedRun();
		const id = spawn("top", { isBackground: true }, "scout");
		await rec(id).promise;
		expect(rec(id).depth).toBe(1);
		expect(lastRunOpts().nestedRuntime).toEqual(expect.objectContaining({ parentAgentId: id, depth: 1 }));
	});

	it.each([
		["nested background child", (parentId: string) => ({ depth: 2, parentAgentId: parentId })],
		["workflow child", () => ({ workflowId: "wf_run1" })],
	] as const)("starts a %s even when the concurrency pool is full", (_label, childOpts) => {
		hangRun();
		makeManager(undefined, 1);
		const holder = bg("holder");
		const childId = spawn("child", { isBackground: true, ...childOpts(holder) }, "scout");
		const siblingId = bg("sibling");
		expect([rec(holder).status, rec(childId).status, rec(siblingId).status]).toEqual(["running", "running", "queued"]);
	});

	it("gives a workflow's child no handle, so nothing can address it", () => {
		hangRun();
		expect(rec(spawn("child", { workflowId: "wf_run1" })).handle).toBeUndefined();
		expect(rec(spawn("mine")).handle).toBe("worker");
	});

	it("aborts owned children when the parent settles", async () => {
		const finishParent = deferredRun();
		abortableRun();
		const parentId = bg("parent");
		const childId = spawn("child", { isBackground: true, depth: 2, parentAgentId: parentId }, "scout");
		const grandchildId = spawn("grandchild", { isBackground: true, depth: 3, parentAgentId: childId }, "scout");
		finishParent();
		await rec(parentId).promise;
		expect(rec(childId).status).toBe("stopped");
		await rec(childId).promise;
		expect(rec(grandchildId).status).toBe("stopped");
	});

	it("aborts children spawned during a resumed turn", async () => {
		const parentId = await spawnSettled({}, "done");
		let childId = "";
		mockResumeWith(() => {
			hangRun();
			childId = spawn("child", { isBackground: true, depth: 2, parentAgentId: parentId }, "scout");
		}, "resumed");
		await manager.resume(parentId, "keep going");
		expect(rec(childId).status).toBe("stopped");
	});
});

describe("AgentManager — completion callbacks & cleanup timer", () => {
	it("does not let onComplete errors turn a completed agent into a failed run", async () => {
		makeManager(() => {
			throw new Error("stale extension context");
		});
		resolvedRun();
		const id = bg();
		await expect(rec(id).promise).resolves.toBe("done");
		expect(rec(id).status).toBe("completed");
	});

	it("cleanup timer does not keep the process alive on its own", () => {
		expect((manager as any).cleanupInterval.hasRef()).toBe(false);
	});
});

describe("AgentManager — Bug 3 clearCompleted", () => {
	it.each([
		["clearCompleted removes completed records", false, false, false, "completed", false],
		["clearCompleted removes error records", true, false, false, "error", false],
		["clearCompleted(true) preserves unread completed records", false, false, true, "completed", true],
		["clearCompleted(true) removes consumed completed records", false, true, true, "completed", false],
		["clearCompleted(true) preserves unread error records", true, false, true, "error", true],
	] as const)("%s", async (_label, fail, consumed, preserveUnread, status, kept) => {
		if (fail) vi.mocked(runAgent).mockRejectedValue(new Error("boom"));
		else resolvedRun();
		const id = bg();
		const record = rec(id);
		await record.promise;
		expect(record.status).toBe(status);
		if (consumed) record.resultConsumed = true;
		else expect(record.resultConsumed).toBeFalsy();
		expect(manager.listAgents()).toHaveLength(1);
		manager.clearCompleted(preserveUnread);
		if (kept) expect(manager.getRecord(id)).toBeDefined();
		else expect(manager.getRecord(id)).toBeUndefined();
	});

	it("clearCompleted does not remove running or queued agents", () => {
		makeManager(undefined, 1);
		hangRun();
		const id1 = bg("test1", { description: "running agent" });
		const id2 = bg("test2", { description: "queued agent" });
		expect([rec(id1).status, rec(id2).status]).toEqual(["running", "queued"]);
		manager.clearCompleted();
		expect(manager.getRecord(id1)).toBeDefined();
		expect(manager.getRecord(id2)).toBeDefined();
		manager.abort(id1);
		manager.abort(id2);
	});

	it("clearCompleted calls dispose on sessions of removed records", async () => {
		const session = mockSession();
		resolvedRun({ session });
		await rec(bg()).promise;
		manager.clearCompleted();
		expect(session.dispose).toHaveBeenCalledOnce();
	});

	it.each([
		["removes unread nested descendants along with their removed parent", true, false],
		["keeps an unread nested child while its parent stays", false, true],
	] as const)("clearCompleted(true) %s", async (_label, parentConsumed, kept) => {
		resolvedRun();
		const parentId = spawn("parent", { isBackground: true }, "general-purpose");
		const childId = spawn("child", { isBackground: true, depth: 2, parentAgentId: parentId }, "scout");
		const grandchildId = spawn("grandchild", { isBackground: true, depth: 3, parentAgentId: childId }, "scout");
		await Promise.all([parentId, childId, grandchildId].map((id) => rec(id).promise));
		if (parentConsumed) rec(parentId).resultConsumed = true;
		manager.clearCompleted(true);
		for (const id of [parentId, childId, grandchildId]) {
			if (kept) expect(manager.getRecord(id)).toBeDefined();
			else expect(manager.getRecord(id)).toBeUndefined();
		}
	});
});

describe("AgentManager — the usage hook fires once per assistant message", () => {
	it("fires once per message, with the same delta the record accumulates", async () => {
		const seen: any[] = [];
		makeManager(undefined, undefined, undefined, undefined, undefined, (r, u) => seen.push({ id: r.id, u }));
		mockRunWith((opts) => {
			opts.onAssistantUsage?.({ input: 100, output: 50, cacheWrite: 10, cost: 0.01 });
			opts.onAssistantUsage?.({ input: 200, output: 80, cacheWrite: 20, cost: 0.02 });
		});
		const id = bg();
		await rec(id).promise;
		expect(seen.map((s) => s.u)).toEqual([
			{ input: 100, output: 50, cacheWrite: 10, cost: 0.01 },
			{ input: 200, output: 80, cacheWrite: 20, cost: 0.02 },
		]);
		expect(seen.every((s) => s.id === id)).toBe(true);
	});

	it("fires once for a nested child, even though its spend is booked to ancestors too", async () => {
		const seen: any[] = [];
		makeManager(undefined, undefined, undefined, undefined, undefined, (_r, u) => seen.push(u));
		mockRunWith((opts) => opts.onAssistantUsage?.({ input: 10, output: 5, cacheWrite: 0, cost: 0.001 }));
		const parentId = bg("parent");
		await rec(parentId).promise;
		seen.length = 0;
		const childId = bg("child", {
			parentAgentId: parentId,
			onAssistantUsage: (u: any) => addUsage(rec(parentId).lifetimeUsage, u),
		});
		await rec(childId).promise;
		expect(seen).toEqual([{ input: 10, output: 5, cacheWrite: 0, cost: 0.001 }]);
		expect(rec(parentId).lifetimeUsage).toEqual({ input: 20, output: 10, cacheWrite: 0, cost: 0.002 });
		expect(rec(parentId).ownUsage).toEqual({ input: 10, output: 5, cacheWrite: 0, cost: 0.001 });
		expect(rec(childId).ownUsage).toEqual({ input: 10, output: 5, cacheWrite: 0, cost: 0.001 });
	});
});

describe("AgentManager — lifetime usage + compaction count are eagerly initialized", () => {
	it("spawn initializes lifetimeUsage to zeros and compactionCount to 0", () => {
		hangRun();
		const id = bg();
		const zero = { input: 0, output: 0, cacheWrite: 0, cost: 0 };
		expect(rec(id)).toMatchObject({ lifetimeUsage: zero, ownUsage: zero, compactionCount: 0 });
		manager.abort(id);
	});

	it("onAssistantUsage from runAgent accumulates into record.lifetimeUsage", async () => {
		let captured: any;
		mockRunWith((opts) => {
			captured = opts;
			opts.onAssistantUsage?.({ input: 100, output: 50, cacheWrite: 10, cost: 0.01 });
			opts.onAssistantUsage?.({ input: 200, output: 80, cacheWrite: 20, cost: 0.02 });
		});
		const id = bg();
		await rec(id).promise;
		expect(captured).toBeDefined();
		expect(rec(id).lifetimeUsage).toEqual({ input: 300, output: 130, cacheWrite: 30, cost: 0.03 });
	});

	it("updates the record before forwarding a spawn's activity and usage hooks", async () => {
		mockRunWith(async (opts) => {
			await flushTick();
			opts.onToolActivity?.({ type: "end", toolName: "read" });
			opts.onAssistantUsage?.({ input: 100, output: 20, cacheWrite: 0, cost: 0 });
		});
		const seen: { toolUses?: number; output?: number }[] = [];
		let id = "";
		const read = () => seen.push({ toolUses: manager.getRecord(id)?.toolUses, output: manager.getRecord(id)?.lifetimeUsage.output });
		id = spawn("test", { isBackground: true, onToolActivity: read, onAssistantUsage: read }, "general-purpose");
		await rec(id).promise;
		expect(seen).toEqual([
			{ toolUses: 1, output: 0 },
			{ toolUses: 1, output: 20 },
		]);
	});

	it("onCompaction from runAgent increments record.compactionCount", async () => {
		const compactSeen: any[] = [];
		mockRunWith((opts) => {
			opts.onCompaction?.({ reason: "threshold", tokensBefore: 12345 });
			opts.onCompaction?.({ reason: "manual", tokensBefore: 22222 });
		});
		makeManager(undefined, undefined, undefined, (record, info) =>
			compactSeen.push({ count: record.compactionCount, reason: info.reason }),
		);
		const id = bg();
		await rec(id).promise;
		expect(compactSeen).toEqual([
			{ count: 1, reason: "threshold" },
			{ count: 2, reason: "manual" },
		]);
		expect(rec(id).compactionCount).toBe(2);
	});

	it("resume() also accumulates usage and increments compactions on the same record", async () => {
		const id = await spawnSettled();
		expect(rec(id)).toMatchObject({ lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 }, compactionCount: 0 });
		mockResumeWith((opts) => {
			opts.onAssistantUsage?.({ input: 70, output: 30, cacheWrite: 5, cost: 0.007 });
			opts.onCompaction?.({ reason: "overflow", tokensBefore: 999 });
		}, "second");
		await manager.resume(id, "more");
		const expected = { input: 70, output: 30, cacheWrite: 5, cost: 0.007 };
		expect(rec(id)).toMatchObject({ lifetimeUsage: expected, ownUsage: expected, compactionCount: 1 });
	});

	describe("resume() turn-limit outcome (#368)", () => {
		it("hands the record's type, the explicit limit and the turn counter to the runner", async () => {
			const id = await spawnSettled();
			resolvedResume();
			const onTurnEnd = vi.fn();
			await manager.resume(id, "more", undefined, { maxTurns: 3, onTurnEnd });
			const opts = lastResumeOpts();
			expect(opts).toMatchObject({ type: "worker", maxTurns: 3 });
			opts.onTurnEnd?.(2);
			expect(onTurnEnd).toHaveBeenCalledWith(2);
			expect(rec(id).turnCount).toBe(2);
		});

		it("falls back to the limit the agent was spawned with when the caller passes none", async () => {
			const id = await spawnSettled({ invocation: { maxTurns: 50 } });
			resolvedResume();
			await manager.resume(id, "more");
			expect(lastResumeOpts().maxTurns).toBe(50);
			await (await bgResume(id, "again"))!.promise;
			expect(lastResumeOpts().maxTurns).toBe(50);
		});

		it("inline: abort() reaches the resumed run and the record stays stopped", async () => {
			const id = await spawnSettled();
			let runSignal: AbortSignal | undefined;
			let finish!: () => void;
			vi.mocked(resumeAgent).mockImplementation((_s, _p, opts) => {
				runSignal = opts.signal;
				return new Promise((r) => void (finish = () => r({ text: "partial", aborted: false, steered: false })));
			});
			const resumed = manager.resume(id, "more");
			await flushTick();
			expect(manager.abort(id)).toBe(true);
			expect(runSignal?.aborted).toBe(true);
			finish();
			await resumed;
			expect(rec(id)).toMatchObject({ status: "stopped", result: "partial" });
		});

		it("inline: a caller signal that is already aborted stops the resume before it runs", async () => {
			const id = await spawnSettled();
			let runSignal: AbortSignal | undefined;
			mockResumeWith((opts) => void (runSignal = opts.signal), "");
			const cancelled = new AbortController();
			cancelled.abort();
			await manager.resume(id, "more", cancelled.signal);
			expect(rec(id).status).toBe("stopped");
			expect(runSignal?.aborted).toBe(true);
		});

		it.each([
			["inline", false],
			["background", true],
		] as const)("%s: a steered resume ends steered, an aborted one aborted", async (_mode, isBackground) => {
			const id = await spawnSettled();
			const run = (p: string) => (isBackground ? bgResume(id, p).then((r) => r!.promise) : manager.resume(id, p));
			resolvedResume({ text: "wrapped", aborted: false, steered: true });
			await run("more");
			expect(rec(id)).toMatchObject({ status: "steered", result: "wrapped" });
			resolvedResume({ text: "cut", aborted: true, steered: true });
			await run("again");
			expect(rec(id)).toMatchObject({ status: "aborted", result: "cut" });
		});
	});
});

describe("AgentManager — isolation: worktree fails loud, no silent fallback", () => {
	async function runWorktreeCase(tag: string, setupCleanup: () => void, setupRun: () => void, expectedStatus: "completed" | "error") {
		vi.mocked(createWorktree).mockResolvedValueOnce(wtAt(tag) as never);
		setupCleanup();
		setupRun();
		const id = bg("go", { isolation: "worktree" });
		await manager.awaitStartup(id);
		await vi.waitFor(() => expect(rec(id).status).toBe(expectedStatus));
		return rec(id);
	}

	it.each([
		["awaitStartup rejects when createWorktree returns undefined", false],
		["foreground spawn rejects spawnAndWait when createWorktree returns undefined", true],
	] as const)("%s; no orphan record left behind", async (_label, foreground) => {
		vi.mocked(createWorktree).mockResolvedValueOnce(undefined);
		vi.mocked(runAgent).mockClear();
		const pending = foreground ? fg("test", { isolation: "worktree" }) : manager.awaitStartup(spawn("test", { isolation: "worktree" }));
		await expect(pending).rejects.toThrow(/isolation: "worktree"/);
		expect(manager.listAgents()).toEqual([]);
		expect(runAgent).not.toHaveBeenCalled();
	});

	it("never builds a worktree for a reopened conversation", async () => {
		vi.mocked(createWorktree).mockClear();
		resolvedRun();
		await fg("continue", { description: "reopen", isolation: "worktree", resumeSessionFile: "/sessions/child.jsonl" });
		expect(createWorktree).not.toHaveBeenCalled();
		expect(lastRunOpts().cwd).toBeUndefined();
	});

	it("a QUEUED foreground spawn rejects spawnAndWait too, not just the immediate one (#179)", async () => {
		vi.mocked(createWorktree).mockResolvedValueOnce(undefined);
		vi.mocked(runAgent).mockClear();
		const finishBlocker = deferredRun();
		manager.setMaxConcurrentForeground(1);
		const blocker = fg("blocker");
		const queued = fg("test", { isolation: "worktree" });
		expect(recordFor(manager, "test")?.status).toBe("queued");
		finishBlocker();
		await blocker;
		await expect(queued).rejects.toThrow(/isolation: "worktree"/);
		expect(runAgent).toHaveBeenCalledTimes(1);
	});

	it("keeps the concurrency slot accounting straight while the worktree is being created", async () => {
		const releaseCopy = deferredWorktree(undefined);
		vi.mocked(runAgent).mockClear();
		resolvedRun();
		makeManager(undefined, 1);
		const slowId = bg("slow", { isolation: "worktree" });
		const queuedId = bg("queued");
		expect(rec(queuedId).status).toBe("queued");
		expect(runAgent).not.toHaveBeenCalled();
		releaseCopy();
		await expect(manager.awaitStartup(slowId)).rejects.toThrow(/isolation: "worktree"/);
		await rec(queuedId).promise;
		expect(runAgent).toHaveBeenCalledTimes(1);
		expect(rec(queuedId).status).toBe("completed");
	});

	it("keeps a structured payload parseable when the worktree note is appended", async () => {
		const record = await runWorktreeCase(
			"a",
			() => vi.mocked(cleanupWorktree).mockReturnValueOnce({ hasChanges: true, branch: "pi-agent-a" } as never),
			() => resolvedRun({ responseText: "I edited two files", structuredJson: '{"answer":"42"}' }),
			"completed",
		);
		expect(JSON.parse(record.structuredJson!)).toEqual({ answer: "42" });
		expect(record.result).toContain("Changes saved to branch");
	});

	it.each([
		["in the completed result", "p", "commit failed", false],
		["in a failed run's error", "q", "index.lock exists", true],
	] as const)("surfaces a failed worktree preservation %s", async (_label, tag, errMsg, failRun) => {
		const wtResult = { hasChanges: true, path: `/wt/${tag}`, error: errMsg };
		const record = await runWorktreeCase(
			tag,
			() => vi.mocked(cleanupWorktree).mockResolvedValueOnce(wtResult),
			() =>
				failRun
					? vi.mocked(runAgent).mockRejectedValueOnce(new Error("provider exploded"))
					: resolvedRun({ responseText: "I edited two files" }),
			failRun ? "error" : "completed",
		);
		const note = `Worktree preservation failed: ${errMsg}; work kept at \`/wt/${tag}\`.`;
		if (failRun) expect(record.error).toBe(`provider exploded\n\n${note}`);
		else {
			expect(record.worktreeResult).toEqual(wtResult);
			expect(record.result).toContain(note);
		}
	});

	it("a stop that lands during the copy discards the worktree instead of running", async () => {
		const releaseCopy = deferredWorktree(WT);
		vi.mocked(cleanupWorktree).mockClear();
		vi.mocked(runAgent).mockClear();
		resolvedRun();
		const id = bg("stopped", { isolation: "worktree" });
		expect(manager.abort(id)).toBe(true);
		releaseCopy();
		await manager.awaitStartup(id);
		expect(runAgent).not.toHaveBeenCalled();
		expect(cleanupWorktree).toHaveBeenCalledWith(mockPi, "/tmp", WT, "stopped");
		expect(rec(id).status).toBe("stopped");
	});
});

describe("AgentManager — onBeforeWorktreeCleanup", () => {
	function trace() {
		const order: string[] = [];
		vi.mocked(createWorktree).mockResolvedValue(WT);
		vi.mocked(cleanupWorktree)
			.mockReset()
			.mockImplementation(async () => (order.push("cleanup"), { hasChanges: false }));
		return order;
	}

	afterEach(() => {
		vi.mocked(createWorktree).mockReset();
		vi.mocked(cleanupWorktree)
			.mockReset()
			.mockImplementation(async () => ({ hasChanges: false }));
	});

	it.each([
		["fires with worktree path before cleanup", "worktree", false, false, ["hook", "cleanup"], ["/wt/copy"], "completed"],
		["cleans up anyway when the hook throws", "worktree", false, true, ["hook", "cleanup"], ["/wt/copy"], "completed"],
		["does not fire on error path, which still cleans up", "worktree", true, false, ["cleanup"], [], "error"],
		["does not fire for an agent with no worktree", undefined, false, false, [], [], "completed"],
	] as const)("%s", async (_label, isolation, failRun, throwHook, expectedOrder, expectedSeen, expectedStatus) => {
		const order = trace();
		const seen: string[] = [];
		if (failRun) vi.mocked(runAgent).mockRejectedValue(new Error("boom"));
		else resolvedRun();
		const { record } = await fg("test", {
			...(isolation ? { isolation } : {}),
			onBeforeWorktreeCleanup: async (path: string) => {
				order.push("hook");
				seen.push(path);
				if (throwHook) throw new Error("gate blew up");
			},
		});
		expect(seen).toEqual(expectedSeen);
		expect(order).toEqual(expectedOrder);
		expect(record.status).toBe(expectedStatus);
	});

	it("does not fire for a stop that lands while the repo is still being copied", async () => {
		const order = trace();
		const releaseCopy = deferredWorktree(WT);
		resolvedRun();
		const id = bg("stopped", { isolation: "worktree", onBeforeWorktreeCleanup: async () => order.push("hook") });
		expect(manager.abort(id)).toBe(true);
		releaseCopy();
		await manager.awaitStartup(id);
		expect(order).toEqual(["cleanup"]);
	});
});

describe("AgentManager — worktreeIsolation: false refuses worktrees", () => {
	afterEach(() => vi.mocked(isWorktreeIsolationEnabled).mockReturnValue(true));

	it("creates no worktree for an RPC-shaped spawn when the project disabled it", () => {
		vi.mocked(createWorktree).mockClear();
		vi.mocked(isWorktreeIsolationEnabled).mockReturnValue(false);
		const id = spawn("test", { isolation: "worktree" });
		expect(createWorktree).not.toHaveBeenCalled();
		expect(rec(id).worktree).toBeUndefined();
	});

	it("does not mask a genuine worktree failure while enabled", async () => {
		vi.mocked(createWorktree).mockResolvedValueOnce(undefined);
		vi.mocked(isWorktreeIsolationEnabled).mockReturnValue(true);
		await expect(manager.awaitStartup(spawn("test", { isolation: "worktree" }))).rejects.toThrow(/isolation: "worktree"/);
	});
});

describe("AgentManager — SpawnOptions.cwd passthrough (#96)", () => {
	it.each([
		["passes cwd as working dir and parent cwd as configCwd", { cwd: "/" }, { cwd: "/", configCwd: "/tmp" }],
		["without cwd, configCwd stays unset", {}, { cwd: undefined, configCwd: undefined }],
		["cwd: null (RPC 'unset') behaves like omitting cwd", { cwd: null as any }, { cwd: undefined, configCwd: undefined }],
		["no worktree — no worktreeBase, so no isolation block in prompt", {}, { worktreeBase: undefined }],
	] as const)("%s", async (_label, extra, expected) => {
		vi.mocked(runAgent).mockClear();
		resolvedRun();
		await rec(spawn("test", extra)).promise;
		for (const [k, v] of Object.entries(expected)) expect((lastRunOpts() as any)[k]).toBe(v);
	});

	it.each([
		[
			"cwd + isolation: worktree runs at workPath and targets cwd",
			{ cwd: "/", isolation: "worktree" },
			"/wt/copy/packages/api",
			"/wt/copy/packages/api",
			"/tmp",
			"/",
			true,
		],
		["plain worktree (no cwd) keeps root working dir", { isolation: "worktree" }, "/wt/copy/sub/dir", "/wt/copy", undefined, "/tmp", false],
	] as const)("%s", async (_label, opts, workPath, expectedCwd, expectedConfigCwd, expectedBase, checkRepo) => {
		vi.mocked(createWorktree).mockResolvedValueOnce({ ...WT, workPath });
		vi.mocked(runAgent).mockClear();
		resolvedRun();
		const id = spawn("test", opts);
		await manager.awaitStartup(id);
		await rec(id).promise;
		expect(lastRunOpts()).toMatchObject({ cwd: expectedCwd, worktreeBase: expectedBase });
		expect(lastRunOpts().configCwd).toBe(expectedConfigCwd);
		if (checkRepo) {
			expect(createWorktree).toHaveBeenCalledWith(mockPi, "/", id);
			expect(cleanupWorktree).toHaveBeenCalledWith(mockPi, "/", expect.anything(), "test");
		}
	});

	it("passes `workflow` to the runner exactly when the spawn carries a workflowId", async () => {
		vi.mocked(runAgent).mockClear();
		resolvedRun();
		await rec(spawn("test", { workflowId: "wf_abc123" })).promise;
		expect(lastRunOpts().workflow).toBe(true);
		await rec(spawn("test")).promise;
		expect(lastRunOpts().workflow).toBe(false);
	});

	it.each([
		["relative cwd", "relative/path", /absolute path/],
		["nonexistent cwd", "/nonexistent-pi-subagents-test-dir", /does not exist/],
		["regular file cwd", fileURLToPath(import.meta.url), /not a directory/],
		["non-string cwd (RPC junk)", 123 as any, /must be an absolute path/],
	] as const)("rejects %s immediately with no orphan record", (_label, cwd, pattern) => {
		vi.mocked(runAgent).mockClear();
		expect(() => spawn("test", { cwd })).toThrow(pattern);
		expect(manager.listAgents()).toEqual([]);
		expect(runAgent).not.toHaveBeenCalled();
	});
});

describe("AgentManager — abort() state machine", () => {
	it("returns false for an unknown id (no record, no side-effects)", () => expect(manager.abort("does-not-exist")).toBe(false));

	it("removes a queued agent from the queue and marks it stopped", () => {
		makeManager(undefined, 1);
		hangRun();
		bg("blocker");
		const queuedId = bg("queued");
		expect(rec(queuedId).status).toBe("queued");
		expect(manager.abort(queuedId)).toBe(true);
		expect(rec(queuedId).status).toBe("stopped");
		expect(rec(queuedId).completedAt).toBeGreaterThan(0);
		expect(manager.abort(queuedId)).toBe(false);
	});

	it("aborts a running agent by firing its AbortController and setting status='stopped'", () => {
		let receivedSignal: AbortSignal | undefined;
		vi.mocked(runAgent).mockImplementation((_c, _t, _p, opts: any) => ((receivedSignal = opts?.signal), new Promise(() => {})));
		const id = bg("p");
		expect(rec(id).status).toBe("running");
		expect(receivedSignal?.aborted).toBe(false);
		expect(manager.abort(id)).toBe(true);
		expect(rec(id).status).toBe("stopped");
		expect(rec(id).completedAt).toBeGreaterThan(0);
		expect(receivedSignal?.aborted).toBe(true);
	});

	it("returns false (and does not change status) for an already-completed agent", async () => {
		resolvedRun();
		const id = spawn("p", { isBackground: false });
		await rec(id).promise;
		expect(rec(id).status).toBe("completed");
		expect(manager.abort(id)).toBe(false);
		expect(rec(id).status).toBe("completed");
	});

	it("a user abort survives the agent settling — stays 'stopped', never 'completed'", async () => {
		const resolveRun = deferredRun();
		const id = bg("p");
		expect(rec(id).status).toBe("running");
		expect(manager.abort(id)).toBe(true);
		expect(rec(id).status).toBe("stopped");
		resolveRun({ responseText: "partial output" });
		await rec(id).promise;
		expect(rec(id)).toMatchObject({ status: "stopped", result: "partial output" });
	});
});

describe("AgentManager — steer()", () => {
	it("returns false for an unknown id", () => expect(manager.steer("nope", "hi")).toBe(false));

	it("delivers to a live session via session.steer()", () => {
		const steer = vi.fn(() => Promise.resolve());
		const run = deferSessionRun({ steer, dispose: vi.fn() });
		const id = bg("p");
		run.createSession();
		expect(manager.steer(id, "go left")).toBe(true);
		expect(steer).toHaveBeenCalledWith("go left");
	});

	it("queues onto pendingSteers when the session isn't ready yet", () => {
		hangRun();
		const id = bg("p");
		rec(id).session = undefined;
		expect(manager.steer(id, "first")).toBe(true);
		expect(manager.steer(id, "second")).toBe(true);
		expect(rec(id).pendingSteers).toEqual(["first", "second"]);
	});

	it("refuses to steer an agent that is no longer running", async () => {
		resolvedRun();
		const id = spawn("p", { isBackground: false });
		await rec(id).promise;
		expect(rec(id).status).toBe("completed");
		expect(manager.steer(id, "too late")).toBe(false);
	});
});

describe("AgentManager — parent abort, listAgents, abortAll, hasRunning, rejection", () => {
	it("parent abort signal forwarding (#44): aborts the child when the parent signal aborts", () => {
		hangRun();
		const parent = new AbortController();
		const id = spawn("p", { isBackground: false, signal: parent.signal });
		expect(rec(id).status).toBe("running");
		parent.abort();
		expect(rec(id).status).toBe("stopped");
		expect(rec(id).completedAt).toBeGreaterThan(0);
	});

	it("listAgents() returns records sorted by startedAt descending (most recent first)", () => {
		resolvedRun();
		const [a, b, c] = ["1", "2", "3"].map((p) => spawn(p));
		[rec(a).startedAt, rec(b).startedAt, rec(c).startedAt] = [100, 200, 300];
		expect(manager.listAgents().map((r) => r.id)).toEqual([c, b, a]);
	});

	it("abortAll stops both queued and running agents and returns the total count", () => {
		makeManager(undefined, 1);
		hangRun();
		const running = bg("r");
		const queued = bg("q");
		expect([rec(running).status, rec(queued).status]).toEqual(["running", "queued"]);
		expect(manager.abortAll()).toBe(2);
		expect([rec(running).status, rec(queued).status]).toEqual(["stopped", "stopped"]);
		expect(manager.hasRunning()).toBe(false);
	});

	it("abortAll returns 0 when there are no running or queued agents", () => expect(manager.abortAll()).toBe(0));

	it("hasRunning is true while a background agent is running, false after it completes", async () => {
		resolvedRun();
		expect(manager.hasRunning()).toBe(false);
		const id = bg("p");
		expect(manager.hasRunning()).toBe(true);
		await rec(id).promise;
		expect(manager.hasRunning()).toBe(false);
	});

	it("hasRunning is true when an agent is queued behind the concurrency limit", () => {
		makeManager(undefined, 1);
		hangRun();
		bg("r");
		bg("q");
		expect(manager.hasRunning()).toBe(true);
	});

	it("runAgent rejection sets status='error', captures error message, and stamps completedAt", async () => {
		vi.mocked(runAgent).mockRejectedValue(new Error("boom"));
		const record = rec(spawn("p", { isBackground: false }));
		await record.promise;
		expect(record).toMatchObject({ status: "error", error: "boom" });
		expect(record.completedAt).toBeGreaterThan(0);
	});
});

describe("AgentManager — resolved runs with a failed final turn map to error (#144)", () => {
	it.each([
		["sets status='error' and captures the provider message", "retries exhausted: 529 overloaded", ""],
		[
			"keeps earlier-turn text available as result context, never as clean completion",
			"provider died",
			"partial progress from an earlier turn",
		],
		["onComplete sees the error status (routes to subagents:failed in the host)", "boom", ""],
	] as const)("%s", async (_label, failure, responseText) => {
		const completed: AgentRecord[] = [];
		makeManager((r) => completed.push(r));
		resolvedRun({ responseText, failure });
		const record = rec(bg("p"));
		await record.promise;
		expect(record).toMatchObject({ status: "error", error: failure, result: responseText });
		expect(record.completedAt).toBeGreaterThan(0);
		expect(completed[0]?.status).toBe("error");
	});

	it("an external stop still wins over a late failure resolution", async () => {
		const resolveRun = deferredRun();
		const record = rec(bg("p"));
		record.status = "stopped";
		resolveRun({ responseText: "", failure: "late error" });
		await record.promise;
		expect(record.status).toBe("stopped");
		expect(record.error).toBeUndefined();
	});

	it.each([
		["empty text (no stale prior answer)", "", "retries exhausted on resume"],
		["partial text kept as result", "new partial progress", "provider died mid-turn"],
	] as const)("resume(): failed final turn maps to error (%s)", async (_label, text, failure) => {
		const id = await spawnSettled({}, "done");
		const record = rec(id);
		expect(record.status).toBe("completed");
		resolvedResume({ text, failure });
		await manager.resume(id, "more");
		expect(record).toMatchObject({ status: "error", error: failure, result: text });
	});
});

describe("AgentManager — pool slot accounting on settle", () => {
	it.each([
		["resolving", false],
		["failing", true],
	] as const)("a nested child %s does not free a pool slot it never held", async (_label, rejectChild) => {
		const handlers = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
		vi.mocked(runAgent).mockImplementation(
			(_c: any, _t: any, prompt: any) =>
				new Promise<any>((resolve, reject) => handlers.set(prompt, { resolve: () => resolve(makeRunResult()), reject })),
		);
		makeManager(undefined, 1);
		const parentId = bg("parent");
		const childId = spawn("child", { isBackground: true, depth: 2, parentAgentId: parentId }, "scout");
		const siblingId = bg("sibling");
		expect(rec(siblingId).status).toBe("queued");

		if (rejectChild) handlers.get("child")!.reject(new Error("child blew up"));
		else handlers.get("child")!.resolve();
		await rec(childId).promise;

		if (rejectChild) expect(rec(childId).status).toBe("error");
		expect(rec(siblingId).status).toBe("queued");
	});

	it("a top-level agent settling DOES free its slot", async () => {
		const { settle } = setupControllableRuns(runAgent);
		makeManager(undefined, 1);
		const parentId = bg("parent");
		const siblingId = bg("sibling");
		expect(rec(siblingId).status).toBe("queued");
		settle("parent");
		await rec(parentId).promise;
		expect(rec(siblingId).status).toBe("running");
	});
});

describe("AgentManager — drainQueue failure handling", () => {
	it("a spawn that throws at drain time errors that record and keeps draining", async () => {
		const completed: AgentRecord[] = [];
		makeManager((r) => completed.push(r), 1);
		const { settle } = setupControllableRuns(runAgent);
		vi.mocked(createWorktree).mockResolvedValueOnce(undefined);

		const firstId = bg("first");
		const boomId = bg("boom", { isolation: "worktree" });
		const lastId = bg("last");
		expect(rec(boomId).status).toBe("queued");
		settle("first");
		await rec(firstId).promise;

		expect(rec(boomId).status).toBe("error");
		expect(rec(boomId).error).toContain('isolation: "worktree"');
		expect(rec(boomId).completedAt).toBeGreaterThan(0);
		expect(completed.map((r) => r.id)).toContain(boomId);
		expect(rec(lastId).status).toBe("running");
	});

	it("a cwd deleted between enqueue and drain is caught by the re-validation", async () => {
		makeManager(undefined, 1);
		const { settle } = setupControllableRuns(runAgent);
		const firstId = bg("first");
		const gone = createTempEnv("pi-mgr-gone-");
		const goneId = bg("gone", { cwd: gone.dir });
		expect(rec(goneId).status).toBe("queued");
		gone.restore();
		settle("first");
		await rec(firstId).promise;
		expect(rec(goneId).status).toBe("error");
		expect(rec(goneId).error).toContain(gone.dir);
	});

	it("raising maxConcurrent releases queued agents immediately", () => {
		hangRun();
		makeManager(undefined, 1);
		bg("a");
		const bId = bg("b");
		expect(rec(bId).status).toBe("queued");
		manager.setMaxConcurrent(2);
		expect(rec(bId).status).toBe("running");
	});

	it("setMaxConcurrent clamps to at least 1", () => {
		makeManager(undefined, 4);
		manager.setMaxConcurrent(0);
		expect(manager.getMaxConcurrent()).toBe(1);
	});
});

describe("AgentManager — pendingSteers flush", () => {
	it("delivers steers queued before the session existed, in order, then clears them", async () => {
		const steer = vi.fn().mockResolvedValue(undefined);
		const run = deferSessionRun({ steer, dispose: vi.fn() });
		const id = bg("p");
		manager.steer(id, "first correction");
		manager.steer(id, "second correction");
		expect(rec(id).pendingSteers).toEqual(["first correction", "second correction"]);
		run.createSession();
		run.finish();
		await rec(id).promise;
		expect(steer.mock.calls.map((c) => c[0])).toEqual(["first correction", "second correction"]);
		expect(rec(id).pendingSteers).toBeUndefined();
	});

	it("fires onSteered for a queued and a delivered steer, never for a refused one", async () => {
		const steer = vi.fn().mockResolvedValue(undefined);
		const run = deferSessionRun({ steer, dispose: vi.fn() });
		const onSteered = vi.fn();
		makeManager(undefined, undefined, undefined, undefined, undefined, undefined, onSteered);
		const id = bg("p");
		const record = rec(id);
		expect(manager.steer(id, "before session")).toBe(true);
		expect(onSteered).toHaveBeenLastCalledWith(record, "before session");
		run.createSession();
		expect(manager.steer(id, "live")).toBe(true);
		expect(steer).toHaveBeenLastCalledWith("live");
		expect(onSteered).toHaveBeenLastCalledWith(record, "live");
		expect(onSteered).toHaveBeenCalledTimes(2);
		run.finish();
		await record.promise;
		expect(manager.steer(id, "too late")).toBe(false);
		expect(onSteered).toHaveBeenCalledTimes(2);
	});

	it("a steer that rejects does not fail the run", async () => {
		const run = deferSessionRun({ steer: vi.fn().mockRejectedValue(new Error("session closed")), dispose: vi.fn() });
		const id = bg("p");
		manager.steer(id, "hello");
		run.createSession();
		run.finish();
		await expect(rec(id).promise).resolves.toBe("ok");
		expect(rec(id).status).toBe("completed");
	});
});

describe("AgentManager — waitForAll", () => {
	const flushTwice = async () => {
		await flushImmediate();
		await flushImmediate();
	};

	it("waits for agents that were still QUEUED when it was called", async () => {
		const { settle } = setupControllableRuns(runAgent);
		makeManager(undefined, 1);
		const ids = ["a", "b", "c"].map((p) => bg(p));
		expect(rec(ids[1]).status).toBe("queued");
		let settled = false;
		const all = manager.waitForAll().then(() => void (settled = true));
		await flushImmediate();
		settle("a");
		await flushTwice();
		expect(settled, "waitForAll resolved while agents were still queued").toBe(false);
		for (const p of ["b", "c"]) {
			settle(p);
			await flushTwice();
		}
		await all;
		expect(settled).toBe(true);
		for (const id of ids) expect(rec(id).status, id).toBe("completed");
	});

	it("resolves immediately when nothing is pending", async () => {
		await expect(manager.waitForAll()).resolves.toBeUndefined();
	});

	it("waits for an agent whose worktree is still being created", async () => {
		const releaseCopy = deferredWorktree(WT);
		vi.mocked(runAgent).mockClear();
		resolvedRun();
		bg("copying", { isolation: "worktree" });
		let settled = false;
		const all = manager.waitForAll().then(() => void (settled = true));
		await flushImmediate();
		expect(settled, "waitForAll resolved while the worktree was still being created").toBe(false);
		expect(runAgent).not.toHaveBeenCalled();
		releaseCopy();
		await all;
		expect(runAgent).toHaveBeenCalledTimes(1);
	});

	it("does not reject when an agent fails", async () => {
		vi.mocked(runAgent).mockRejectedValue(new Error("boom"));
		const id = bg("p");
		await expect(manager.waitForAll()).resolves.toBeUndefined();
		expect(rec(id).status).toBe("error");
	});
});

describe("AgentManager — dispose prunes worktree repos", () => {
	it("prunes the process cwd and every repo a worktree was created from", async () => {
		vi.mocked(createWorktree).mockResolvedValueOnce(WT);
		vi.mocked(pruneWorktrees).mockClear().mockResolvedValue(undefined);
		resolvedRun();
		const id = spawn("p", { cwd: "/", isolation: "worktree" });
		await manager.awaitStartup(id);
		await rec(id).promise;
		await manager.dispose();
		expect(pruneWorktrees).not.toHaveBeenCalled();
		await manager.dispose(mockPi);
		expect(pruneWorktrees).toHaveBeenCalledWith(mockPi, process.cwd());
		expect(pruneWorktrees).toHaveBeenCalledWith(mockPi, "/");
	});
});

describe("AgentManager — background resume", () => {
	const mockActivityResume = () =>
		mockResumeWith((opts) => {
			opts.onToolActivity?.({ type: "end", toolName: "grep" });
			opts.onAssistantUsage?.({ input: 5, output: 3, cacheWrite: 0, cost: 0 });
		});

	async function setupBlockedResume(deferBlocker = false) {
		makeManager(undefined, 1);
		const id = await spawnSettled();
		const releaseBlocker = deferBlocker ? deferredRun() : (hangRun(), undefined);
		const blockerId = bg("blocker");
		hangResume();
		vi.mocked(resumeAgent).mockClear();
		return { id, blockerId, releaseBlocker };
	}

	async function spawnTracked() {
		const [onComplete, onStart] = [vi.fn(), vi.fn()];
		makeManager(onComplete, undefined, onStart);
		const id = await spawnSettled();
		onComplete.mockClear();
		onStart.mockClear();
		return { id, onComplete, onStart };
	}

	it("returns immediately with a running record + promise, then settles and fires onComplete", async () => {
		const { id, onComplete } = await spawnTracked();
		const finish = deferredResume();
		const record = await bgResume(id, "keep going");
		expect(record?.status).toBe("running");
		expect(record?.promise).toBeDefined();
		expect(onComplete).not.toHaveBeenCalled();
		finish({ text: "second" });
		await record!.promise;
		expect(rec(id)).toMatchObject({ status: "completed", result: "second" });
		expect(onComplete).toHaveBeenCalledTimes(1);
	});

	it("a failed final turn on a background resume maps to error and still notifies", async () => {
		const { id, onComplete } = await spawnTracked();
		resolvedResume({ text: "partial", failure: "provider exploded" });
		await (await bgResume(id, "again"))!.promise;
		expect(rec(id)).toMatchObject({ status: "error", error: "provider exploded", result: "partial" });
		expect(onComplete).toHaveBeenCalledTimes(1);
	});

	it("forwards activity/usage callbacks to the resumed run", async () => {
		const id = await spawnSettled();
		const onToolActivity = vi.fn();
		const onAssistantUsage = vi.fn();
		mockActivityResume();
		await (await bgResume(id, "go", { onToolActivity, onAssistantUsage }))!.promise;
		const usage = { input: 5, output: 3, cacheWrite: 0, cost: 0 };
		expect(onToolActivity).toHaveBeenCalledWith({ type: "end", toolName: "grep" });
		expect(onAssistantUsage).toHaveBeenCalledWith(usage);
		expect(rec(id)).toMatchObject({ toolUses: 1, lifetimeUsage: usage, ownUsage: usage });
	});

	it.each([
		["foreground", false],
		["background", true],
	] as const)("updates the record before forwarding a %s resume's activity and usage hooks", async (_mode, isBackground) => {
		const id = await spawnSettled();
		mockActivityResume();
		const seen: { toolUses: number; output: number }[] = [];
		const read = () => seen.push({ toolUses: rec(id).toolUses, output: rec(id).lifetimeUsage.output });
		const record = await manager.resume(id, "go", undefined, { isBackground, onToolActivity: read, onAssistantUsage: read });
		await record?.promise;
		expect(seen).toEqual([
			{ toolUses: 1, output: 0 },
			{ toolUses: 1, output: 3 },
		]);
	});

	it("queues a background resume when the concurrency pool is full", async () => {
		const { id, blockerId } = await setupBlockedResume();
		expect(rec(blockerId).status).toBe("running");
		expect((await bgResume(id, "later"))?.status).toBe("queued");
		expect(resumeAgent).not.toHaveBeenCalled();
	});

	it("foreground resume awaits inline and reports lifecycle without a notification", async () => {
		const { id, onComplete, onStart } = await spawnTracked();
		resolvedResume({ text: "inline result" });
		const record = await manager.resume(id, "sync");
		expect(record).toMatchObject({ status: "completed", result: "inline result" });
		expect(onStart).toHaveBeenCalledTimes(1);
		expect(onComplete).toHaveBeenCalledTimes(1);
		expect(onComplete.mock.calls[0][0].resultConsumed).toBe(true);
	});

	it("refuses to background-resume an agent whose run is still in flight", async () => {
		const { id, onComplete } = await spawnTracked();
		vi.mocked(resumeAgent).mockClear();
		hangResume();
		const first = await bgResume(id, "go");
		expect(first?.status).toBe("running");
		const liveController = rec(id).abortController;
		expect(await bgResume(id, "go again")).toBeUndefined();
		expect(resumeAgent).toHaveBeenCalledTimes(1);
		expect(rec(id).abortController).toBe(liveController);
		expect(rec(id).status).toBe("running");
		expect(onComplete).not.toHaveBeenCalled();
		expect(manager.abort(id)).toBe(true);
		expect(liveController!.signal.aborted).toBe(true);
	});

	it("refuses to background-resume an agent that is still queued", async () => {
		const { id } = await setupBlockedResume();
		expect((await bgResume(id, "later"))?.status).toBe("queued");
		expect(await bgResume(id, "later again")).toBeUndefined();
		expect(resumeAgent).not.toHaveBeenCalled();
	});

	it("fires onStarted when the run starts, not when a queued resume is registered", async () => {
		const { id, releaseBlocker } = await setupBlockedResume(true);
		const onStarted = vi.fn();
		const record = await bgResume(id, "later", { onStarted });
		expect(record?.status).toBe("queued");
		expect(onStarted).not.toHaveBeenCalled();
		releaseBlocker!({ responseText: "blocker done" });
		await rec(record!.id).promise?.catch(() => {});
		await flushTick();
		expect(rec(id).status).toBe("running");
		expect(onStarted).toHaveBeenCalledTimes(1);
	});

	it("never fires onStarted for a queued resume that is stopped before it drains", async () => {
		const { id } = await setupBlockedResume();
		const onStarted = vi.fn();
		await bgResume(id, "later", { onStarted });
		expect(manager.abort(id)).toBe(true);
		expect(rec(id).status).toBe("stopped");
		expect(onStarted).not.toHaveBeenCalled();
	});
});

describe("AgentManager — names as additive aliases", () => {
	const spawnNamed = (type: string, name?: string) => spawn("go", { ...(name !== undefined && { name }), isBackground: true }, type);

	it.each([
		["assigns type handle as well as alias", "auth-audit", "recon", "auth-audit"],
		["slugs untypeable name rather than rejecting", "Auth Audit!", "recon", "auth-audit"],
		["numbers alias colliding with own type handle", "recon", "recon", "recon-2"],
		["refuses reserved main handle", "main", "recon", "main-2"],
		["gives unnamed agent no alias", undefined, "recon", undefined],
	] as const)("%s", (_label, name, expectedHandle, expectedAlias) => {
		resolvedRun();
		const record = rec(spawnNamed("recon", name));
		expect(record.handle).toBe(expectedHandle);
		expect(record.alias).toBe(expectedAlias);
	});

	it("reaches the same agent by either name", () => {
		resolvedRun();
		const id = spawnNamed("recon", "auth-audit");
		expect(manager.resolveMention("auth-audit")).toMatchObject({ kind: "live", record: { id } });
		expect(manager.resolveMention("recon")).toMatchObject({ kind: "live", record: { id } });
	});

	it("stops a later type handle from colliding with an existing alias", () => {
		resolvedRun();
		spawnNamed("reviewer", "recon");
		expect(rec(spawnNamed("recon")).handle).toBe("recon-2");
	});

	it("never names a nested child, however it was spawned", () => {
		resolvedRun();
		const id = spawn("go", { name: "child", parentAgentId: "parent-1", isBackground: true }, "recon");
		expect(rec(id).alias).toBeUndefined();
		expect(rec(id).handle).toBeUndefined();
		expect(manager.resolveMention("child")).toBeUndefined();
	});

	it.each([
		["persisted session", "/sessions/recon.jsonl"],
		["in-memory session", undefined],
	] as const)("captures sessionFile for %s", async (_label, file) => {
		mockRunWith((opts) => opts.onSessionCreated?.({ dispose: vi.fn(), sessionManager: { getSessionFile: () => file } }));
		const id = spawnNamed("recon");
		await rec(id).promise;
		expect(rec(id).sessionFile).toBe(file);
	});
});

describe("AgentManager — effective model and thinking write-back", () => {
	const haiku = { provider: "anthropic", id: "claude-haiku-4-5" };
	const sonnet = { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" };
	const codex = { provider: "openai-codex", id: "gpt-5.6-sol" };
	const pre = { modelName: "pre-session", modelId: "pre/session", thinking: "high" as const };
	const sonnetExp = { modelName: "sonnet 4.6", modelId: "anthropic/claude-sonnet-4-6", thinking: "high" };
	const codexExp = { modelName: "gpt-5.6-sol", modelId: "openai-codex/gpt-5.6-sol", thinking: "xhigh" };

	const lowMax = { thinking: "low", requestedThinking: "max" } as const;
	const haikuKeep = { thinking: "max", modelName: "claude-haiku-4-5" };

	it.each([
		["relabels record with runtime model", pre, { model: sonnet, thinkingLevel: "high" }, sonnetExp, "skip"],
		["keeps requested level when clamped", { thinking: "max" }, { model: haiku, thinkingLevel: "high" }, { thinking: "high" }, "max"],
		["records no request when honored", { thinking: "high" }, { model: haiku, thinkingLevel: "high" }, undefined, undefined],
		["preserves prior requestedThinking", lowMax, { model: haiku, thinkingLevel: "minimal" }, { thinking: "minimal" }, "max"],
		["creates invocation when omitted", undefined, { model: codex, thinkingLevel: "xhigh" }, codexExp, "skip"],
		["keeps level when session reports none", { thinking: "max" }, { model: haiku }, haikuKeep, undefined],
		["leaves invocation alone without model", { thinking: "max" }, {}, { thinking: "max" }, "skip"],
	] as const)("%s", async (_label, invocation, runtime, match, reqThinking) => {
		mockRunWith((opts) => opts.onSessionCreated?.({ dispose: vi.fn(), ...runtime }));
		const id = spawn("go", { isBackground: true, invocation }, "recon");
		await rec(id).promise;
		if (match) expect(rec(id).invocation).toMatchObject(match);
		if (reqThinking !== "skip") expect(rec(id).invocation!.requestedThinking).toBe(reqThinking);
	});
});

describe("AgentManager — the agent file's `isolation` wins over the spawn option", () => {
	const wt = wtAt("a");
	afterEach(() => {
		registerAgents(new Map());
		vi.mocked(isWorktreeIsolationEnabled).mockReturnValue(true);
	});

	it.each([
		["file isolation: worktree applies and tags record", "worktree", undefined, "walled", undefined, true, 1, true],
		["file isolation: off refuses spawn isolation: worktree", "off", "worktree", "walled", undefined, true, 0, false],
		["spawn option decides when file leaves isolation unset", undefined, "worktree", "walled", undefined, true, 1, false],
		["project switch still refuses file isolation: worktree", "worktree", undefined, "walled", undefined, false, 0, false],
		["unregistered type keeps spawn option", "off", "worktree", "not-registered", undefined, true, 1, false],
		["workflow child ignores file isolation: worktree when omitted", "worktree", undefined, "walled", "wf-1", true, 0, false],
		["workflow child uses script isolation despite file isolation: off", "off", "worktree", "walled", "wf-1", true, 1, false],
	] as const)("%s", async (_label, fileIso, optIso, type, workflowId, enabled, expectedCalls, expectTagged) => {
		vi.mocked(isWorktreeIsolationEnabled).mockReturnValue(enabled);
		registerAgents(new Map([["walled", { name: "walled", isolation: fileIso } as any]]));
		vi.mocked(createWorktree)
			.mockReset()
			.mockResolvedValue(wt as never);
		resolvedRun();
		const id = spawn("go", { isBackground: true, ...(optIso && { isolation: optIso }), ...(workflowId && { workflowId }) }, type);
		await manager.awaitStartup(id);
		expect(createWorktree).toHaveBeenCalledTimes(expectedCalls);
		if (expectedCalls > 0) expect(rec(id).worktree).toEqual(wt);
		else expect(rec(id).worktree).toBeUndefined();
		if (expectTagged) expect(rec(id).invocation?.isolation).toBe("worktree");
	});
});

describe("AgentManager — the agent file's service tier wins over the spawn option", () => {
	afterEach(() => registerAgents(new Map()));

	it.each([
		["standard", "fast", "standard"],
		[undefined, "fast", "fast"],
	] as const)("file tier %s with spawn tier %s runs at %s", async (fileTier, spawnTier, expected) => {
		registerAgents(new Map([["tiered", { name: "tiered", serviceTier: fileTier } as any]]));
		resolvedRun();
		const id = spawn("go", { isBackground: true, serviceTier: spawnTier }, "tiered");
		await manager.awaitStartup(id);
		expect(rec(id).serviceTier).toBe(expected);
		expect(lastRunOpts()).toMatchObject({ serviceTier: expected });
	});
});

describe("host-owned foreground controls", () => {
	it("rejects interactive controls while honoring host cancellation", async () => {
		const controller = new AbortController();
		abortableRun();
		const id = spawn("owned", {
			isBackground: false,
			signal: controller.signal,
			metadata: { owner: "herder", rootActionId: "action-1", planId: "plan-1" },
		});
		expect(rec(id)).toMatchObject({ owner: "herder", rootActionId: "action-1", planId: "plan-1" });
		expect(manager.abort(id)).toBe(false);
		expect(manager.steer(id, "take over")).toBe(false);
		expect(manager.sendToBackground(id)).toBe(false);
		expect(await manager.resume(id, "take over")).toBeUndefined();
		controller.abort();
		await rec(id).promise;
		expect(rec(id).status).toBe("stopped");
	});
});

describe("AgentManager — reopening released persisted sessions on resume", () => {
	let env: ReturnType<typeof createTempEnv>;
	let sessionFile: string;

	beforeEach(() => {
		env = createTempEnv("pi-mgr-reopen-");
		env.writeFiles({ "child.jsonl": "" });
		sessionFile = join(env.dir, "child.jsonl");
	});
	afterEach(() => env.restore());

	const makePersistedSession = (pct = 24, extra: any[] = []) =>
		mockSession({
			sessionId: "sess-1",
			messages: [{ role: "user", content: "initial" }, { role: "assistant", content: [{ type: "text", text: "first" }] }, ...extra],
			sessionManager: { getSessionFile: () => sessionFile },
			getSessionStats: () => ({ tokens: { input: 50, output: 20, cacheWrite: 0 }, contextUsage: { percent: pct } }),
			extensionRunner: { hasHandlers: vi.fn(() => false), emit: vi.fn(async () => {}) },
		});

	const mockSessionRun = (session: any, responseText: string) =>
		vi.mocked(runAgent).mockImplementationOnce(async (_c, _t, _p, opts: any) => {
			opts.onSessionCreated?.(session);
			return makeRunResult({ responseText, session });
		});

	it("foreground resume reopens record.sessionFile with keepSessionModel: true, preserves id, and tears down again", async () => {
		const firstSession = makePersistedSession(22);
		mockSessionRun(firstSession, "first done");
		const { id, record: initial } = await fg("first prompt", { description: "persisted worker", isolated: true, serviceTier: "fast" });
		expect(initial).toMatchObject({ contextPercent: 22, messageCount: 2 });
		expect(initial.session).toBeUndefined();
		expect(manager.canResume(initial)).toBe(true);
		await vi.waitFor(() => expect(firstSession.dispose).toHaveBeenCalledOnce());

		const secondSession = makePersistedSession(48, [
			{ role: "user", content: "follow-up" },
			{ role: "assistant", content: [{ type: "text", text: "second done" }] },
		]);
		let sessionSeen: unknown;
		vi.mocked(resumeAgent).mockClear();
		mockSessionRun(secondSession, "second done");
		const resumed = await manager.resume(id, "follow-up", undefined, { maxTurns: 9, onSessionCreated: (s) => void (sessionSeen = s) });

		expect(resumeAgent).not.toHaveBeenCalled();
		expect(vi.mocked(runAgent).mock.lastCall!.slice(0, 3)).toEqual([mockCtx, "worker", "follow-up"]);
		expect(lastRunOpts()).toMatchObject({
			pi: mockPi,
			agentId: id,
			resumeSessionFile: sessionFile,
			keepSessionModel: true,
			maxTurns: 9,
			isolated: true,
			serviceTier: "fast",
		});
		expect(sessionSeen).toBe(secondSession);
		expect(resumed).toMatchObject({ id, result: "second done", contextPercent: 48, messageCount: 4 });
		expect(resumed?.session).toBeUndefined();
		await vi.waitFor(() => expect(secondSession.dispose).toHaveBeenCalledOnce());
	});

	it("background resume reopens record.sessionFile, flushes pending steers, and tears down on completion", async () => {
		const onComplete = vi.fn();
		makeManager(onComplete);
		mockSessionRun(makePersistedSession(15), "first");
		const id = bg("start", { description: "bg worker" });
		await rec(id).promise;
		onComplete.mockClear();

		const reopenedSession = makePersistedSession(61);
		const run = deferSessionRun(reopenedSession, "bg resumed");
		const record = await bgResume(id, "continue in bg");
		expect(record).toMatchObject({ id, status: "running" });
		expect(manager.steer(id, "check edge case")).toBe(true);

		run.createSession();
		run.finish();
		await record!.promise;
		expect(reopenedSession.steer).toHaveBeenCalledWith("check edge case");
		expect(record).toMatchObject({ status: "completed", result: "bg resumed", contextPercent: 61 });
		expect(record?.session).toBeUndefined();
		expect(onComplete).toHaveBeenCalledOnce();
		await vi.waitFor(() => expect(reopenedSession.dispose).toHaveBeenCalledOnce());
	});

	it("canResume returns false when sessionFile is deleted or worktreeLost is true", async () => {
		mockSessionRun(makePersistedSession(), "done");
		const { id, record } = await fg("go", { description: "check canResume" });
		expect(manager.canResume(id)).toBe(true);

		record.worktree = { path: "/gone", branch: "pi-agent-x", baseSha: "abc", workPath: "/gone" };
		record.worktreeResult = { hasChanges: true, branch: "pi-agent-x" };
		expect(manager.canResume(id)).toBe(false);
		expect(await manager.resume(id, "nope")).toBeUndefined();

		record.worktreeResult = { hasChanges: false };
		expect(manager.canResume(id)).toBe(true);

		rmSync(sessionFile);
		expect(manager.canResume(id)).toBe(false);
		expect(await manager.resume(id, "nope")).toBeUndefined();
	});
});

describe("AgentManager — throwing onStart callback isolation and cleanup", () => {
	afterEach(() => {
		vi.mocked(runAgent).mockReset();
		vi.mocked(resumeAgent).mockReset();
	});

	const expectIdle = () => {
		expect((manager as any).runningBackground).toBe(0);
		expect((manager as any).inFlightRuns.size).toBe(0);
	};

	function setupThrowingOnStart(message: string, initiallyArmed = true) {
		let armed = initiallyArmed;
		const onStart = vi.fn(() => {
			if (armed) throw new Error(message);
		});
		const onComplete = vi.fn();
		makeManager(onComplete, 1, onStart);
		return { onStart, onComplete, arm: () => (armed = true) };
	}

	async function spawnResumable() {
		vi.mocked(runAgent).mockResolvedValueOnce(makeRunResult({ responseText: "initial" }));
		return (await fg("init", { description: "resumable" })).id;
	}

	async function assertNextBgRunsImmediately(name: string, responseText: string) {
		const finish = deferredRun();
		const id = bg(name);
		expect(rec(id).status).toBe("running");
		finish({ responseText });
		await rec(id).promise;
		expect(rec(id).status).toBe("completed");
		expect((manager as any).runningBackground).toBe(0);
	}

	it("startAgent isolates a throwing onStart on immediate background spawn without leaking pool slots", async () => {
		const { onStart, onComplete } = setupThrowingOnStart("stale extension context");
		resolvedRun();
		const id1 = bg("first");
		await manager.awaitStartup(id1);
		await expect(rec(id1).promise).resolves.toBe("done");
		expect(onStart).toHaveBeenCalledTimes(1);
		expect(rec(id1).status).toBe("completed");
		expect(onComplete).toHaveBeenCalledTimes(1);
		expectIdle();
		expect((manager as any).startups.size).toBe(0);
		await assertNextBgRunsImmediately("second", "second done");
	});

	it("startAgent isolates a throwing onStart on queued drain and foreground spawnAndWait", async () => {
		const { onStart } = setupThrowingOnStart("onStart boom");
		manager.setMaxConcurrentForeground(1);
		const finishFirst = deferredRun();
		vi.mocked(runAgent)
			.mockResolvedValueOnce(makeRunResult({ responseText: "queued done" }))
			.mockResolvedValueOnce(makeRunResult({ responseText: "fg done" }));
		const [id1, id2] = [bg("first"), bg("second")];
		expect(rec(id2).status).toBe("queued");
		finishFirst({ responseText: "first done" });
		await rec(id1).promise;
		await vi.waitFor(() => expect(rec(id2).status).toBe("completed"));
		expect((manager as any).runningBackground).toBe(0);
		const fgRes = await fg("fg");
		expect(fgRes.record).toMatchObject({ status: "completed", result: "fg done" });
		expect((manager as any).runningForeground).toBe(0);
		expect((manager as any).inFlightRuns.size).toBe(0);
		expect(onStart).toHaveBeenCalledTimes(3);
	});

	it("startResume isolates a throwing onStart on immediate background resume without leaking state", async () => {
		const { onComplete, arm } = setupThrowingOnStart("stale resume listener", false);
		const id = await spawnResumable();
		onComplete.mockClear();
		arm();
		const finishResume = deferredResume();
		const record = await bgResume(id, "continue");
		expect(record?.status).toBe("running");
		expect(record?.promise).toBeDefined();
		expect((manager as any).runningBackground).toBe(1);
		finishResume({ text: "resumed ok" });
		await record!.promise;
		expect(record).toMatchObject({ status: "completed", result: "resumed ok" });
		expect(onComplete).toHaveBeenCalledTimes(1);
		expectIdle();
		await assertNextBgRunsImmediately("next", "after resume");
	});

	it("startResume isolates a throwing onStart when drained from the background queue", async () => {
		const { onComplete, arm } = setupThrowingOnStart("queued resume onStart boom", false);
		const id = await spawnResumable();
		const finishBlocker = deferredRun();
		const blockerId = bg("blocker");
		onComplete.mockClear();
		vi.mocked(resumeAgent).mockResolvedValueOnce({ text: "queued resume ok" } as any);
		expect((await bgResume(id, "later"))?.status).toBe("queued");
		arm();
		finishBlocker({ responseText: "blocker done" });
		await rec(blockerId).promise;
		await vi.waitFor(() => expect(rec(id).status).toBe("completed"));
		expect(rec(id).result).toBe("queued resume ok");
		expectIdle();
	});
});
