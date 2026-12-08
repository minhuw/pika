import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { rootManager } from "./helpers/manager-probe.js";

vi.mock("../src/agent-runner.js", async (o) => ({ ...(await o<object>()), runAgent: vi.fn(), resumeAgent: vi.fn() }));
vi.mock("../src/worktree.js", async (o) => {
	const mocks = { createWorktree: vi.fn(), cleanupWorktree: vi.fn(() => ({ hasChanges: false })), pruneWorktrees: vi.fn(async () => {}) };
	return { ...(await o<object>()), ...mocks };
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import * as fx from "./helpers/suite-b-fixtures.js";

function mockSession(file?: string) {
	const runner = { hasHandlers: vi.fn((e: string) => e === "session_shutdown"), emit: vi.fn(async () => {}) };
	const stats = () => ({ contextUsage: { percent: file ? 42 : 18 } });
	const base = {
		dispose: vi.fn(),
		messages: file ? [{ role: "user" }, { role: "assistant" }] : [{ role: "user" }],
		getSessionStats: stats,
	};
	return { ...base, ...(file ? { sessionManager: { getSessionFile: () => file } } : {}), extensionRunner: runner } as any;
}

function scriptSession(
	session: any,
	hold?: { ready: ReturnType<typeof fx.deferred<void>>; finish: ReturnType<typeof fx.deferred<void>>; aborted?: boolean },
) {
	vi.mocked(runAgent).mockImplementation(async (_c, _t, _p, opts: any) => {
		opts.onSessionCreated?.(session);
		if (hold) {
			hold.ready.resolve();
			await hold.finish.promise;
		}
		return { responseText: hold?.aborted ? "" : "done", session, aborted: Boolean(hold?.aborted), steered: false } as any;
	});
}

describe("subagents:rpc:release", () => {
	let env: fx.Hermetic;
	let shutdown: (() => Promise<void>) | undefined;
	beforeEach(() => void (env = fx.hermeticDir({ settings: { schedulingEnabled: false, outputTranscript: false } })));
	afterEach(async () => {
		await shutdown?.();
		shutdown = undefined;
		fx.clearSubagentGlobals();
		env.restore();
		vi.restoreAllMocks();
	});

	async function boot() {
		const booted = fx.makePi();
		const bus = fx.dispatchingBus();
		booted.pi.events = bus;
		subagentsExtension(booted.pi);
		await booted.lifecycle.get("session_start")({}, fx.ctx());
		shutdown = () => booted.lifecycle.get("session_shutdown")();
		const rpc = fx.makeRpcClient(bus);
		const spawnRetained = async (description: string) => {
			const opts = { description, isBackground: true, retain: true, notifyParent: false };
			const reply = await rpc("spawn", { type: "worker", prompt: "analyze", options: opts });
			expect(reply.success).toBe(true);
			return reply.data.id as string;
		};
		return { ...booted, rpc, spawnRetained };
	}

	it.each([
		["persisted", "/tmp/council-r1.jsonl", 42],
		["in-memory", undefined, undefined],
	])("clears retain and tears down a settled retained %s session immediately", async (kind, file, expectedPct) => {
		const session = mockSession(file);
		scriptSession(session);
		const { rpc, spawnRetained } = await boot();
		const id = await spawnRetained(`retained-${kind}`);
		const mgr = rootManager()!;
		await mgr.getRecord(id)!.promise;
		expect(mgr.getRecord(id)!.retain).toBe(true);
		expect(mgr.getRecord(id)!.session).toBe(session);
		expect(session.dispose).not.toHaveBeenCalled();

		expect(await rpc("release", { agentId: id })).toEqual({ success: true });
		expect(mgr.getRecord(id)!.retain).toBe(false);
		expect(mgr.getRecord(id)!.session).toBeUndefined();
		if (file) {
			expect(mgr.getRecord(id)!.sessionFile).toBe(file);
			expect(mgr.getRecord(id)!.contextPercent).toBe(expectedPct);
		}
		await vi.waitFor(() => expect(session.dispose).toHaveBeenCalledOnce());
		if (file) expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it.each([
		["still-running", "/tmp/council-running.jsonl", false],
		["aborted unwinding", undefined, true],
	])("clears retain on a %s agent and tears down its session once settled", async (label, file, stopFirst) => {
		const session = mockSession(file);
		const hold = { ready: fx.deferred(), finish: fx.deferred(), aborted: stopFirst };
		scriptSession(session, hold);
		const { rpc, spawnRetained } = await boot();
		const id = await spawnRetained(`retained-${label}`);
		await hold.ready.promise;

		const mgr = rootManager()!;
		if (stopFirst) expect(await rpc("stop", { agentId: id })).toEqual({ success: true });
		expect(await rpc("release", { agentId: id })).toEqual({ success: true });
		expect(mgr.getRecord(id)!.retain).toBe(false);
		expect(mgr.getRecord(id)!.session).toBe(session);
		expect(session.dispose).not.toHaveBeenCalled();

		hold.finish.resolve();
		await mgr.getRecord(id)!.promise;
		expect(mgr.getRecord(id)!.session).toBeUndefined();
		await vi.waitFor(() => expect(session.dispose).toHaveBeenCalledOnce());
	});

	it("refuses to release non-top-level (nested child or workflow) agents", async () => {
		const childSession = mockSession("/tmp/nested-child.jsonl");
		scriptSession(childSession);
		const { pi, rpc } = await boot();
		const mgr = rootManager()!;
		const base = { isBackground: true, retain: true };
		const nestedId = mgr.spawn(pi, fx.ctx(), "worker", "nested", { ...base, description: "nested", parentAgentId: "parent-1" });
		const wfId = mgr.spawn(pi, fx.ctx(), "worker", "wf", { ...base, description: "wf", workflowId: "wf-1" });
		await Promise.all([mgr.getRecord(nestedId)!.promise, mgr.getRecord(wfId)!.promise]);
		for (const id of [nestedId, wfId]) {
			expect(await rpc("release", { agentId: id })).toEqual({ success: false, error: "Agent is owned by another agent or workflow" });
			expect(mgr.getRecord(id)!.retain).toBe(true);
		}
		expect(mgr.getRecord(nestedId)!.session).toBe(childSession);
	});
});

describe("AgentManager.release — record GC eligibility", () => {
	let manager: AgentManager;
	beforeEach(() => void vi.useFakeTimers());
	afterEach(async () => {
		await manager?.dispose();
		vi.useRealTimers();
	});

	it("makes a released retained record eligible for 10-minute cleanup eviction", async () => {
		scriptSession(mockSession("/tmp/gc-retained.jsonl"));
		manager = new AgentManager();
		const id = manager.spawn({} as any, { cwd: "/tmp" } as any, "worker", "retain-me", {
			description: "retain-me",
			isBackground: true,
			retain: true,
		});
		await manager.getRecord(id)!.promise;
		const record = manager.getRecord(id)!;
		record.completedAt = Date.now() - 11 * 60_000;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(manager.getRecord(id)).toBeDefined();
		expect(manager.release(id)).toBe(true);
		expect(record.retain).toBe(false);
		expect(record.session).toBeUndefined();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(manager.getRecord(id)).toBeUndefined();
	});
});
