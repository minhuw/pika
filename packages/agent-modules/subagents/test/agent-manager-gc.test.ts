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
}));

import { runAgent } from "../src/agent-runner.js";
import { mockCtx, mockPi, mockResolvedRun } from "./helpers/suite-a-fixtures.js";

const TEN_MINUTES = 10 * 60_000;
const TICK = 60_000;

describe("AgentManager — record GC & tombstones", () => {
	let manager: AgentManager;

	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		manager?.dispose();
		vi.useRealTimers();
	});

	async function spawnSettled(type: string, prompt: string, opts: { ageMs?: number; sessionFile?: string; session?: any } = {}) {
		mockResolvedRun(runAgent);
		manager ??= new AgentManager();
		const id = manager.spawn(mockPi, mockCtx, type, prompt, { description: prompt, isBackground: true });
		const record = manager.getRecord(id)!;
		await record.promise;
		if (opts.sessionFile !== undefined) record.sessionFile = opts.sessionFile;
		if (opts.session !== undefined) record.session = opts.session;
		if (opts.ageMs !== undefined) record.completedAt = Date.now() - opts.ageMs;
		return { id, record };
	}

	it("keeps recent records, sweeps repeatedly as they age out, and evicts + shuts down stale records (#242)", async () => {
		manager = new AgentManager();
		const recent = await spawnSettled("X", "recent", { ageMs: TEN_MINUTES - 2 * TICK });
		await vi.advanceTimersByTimeAsync(TICK);
		expect(manager.getRecord(recent.id)).toBeDefined();

		const dispose = vi.fn();
		const stale = await spawnSettled("X", "stale", { ageMs: TEN_MINUTES + 30_000, session: { dispose } });
		await vi.advanceTimersByTimeAsync(TICK);
		expect(manager.getRecord(stale.id)).toBeUndefined();
		expect(manager.listAgents().map((a) => a.id)).not.toContain(stale.id);
		expect(dispose).toHaveBeenCalled();

		const emit = vi.fn(async () => {});
		const dispose2 = vi.fn();
		const bound = await spawnSettled("X", "bound", {
			ageMs: TEN_MINUTES + 30_000,
			session: { dispose: dispose2, extensionRunner: { hasHandlers: (e: string) => e === "session_shutdown", emit } },
		});
		await vi.advanceTimersByTimeAsync(TICK);
		expect(manager.getRecord(bound.id)).toBeUndefined();
		expect(emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
		expect(emit.mock.invocationCallOrder[0]).toBeLessThan(dispose2.mock.invocationCallOrder[0]);

		const aging = await spawnSettled("X", "ages-out", { ageMs: TEN_MINUTES - 3 * TICK });
		await vi.advanceTimersByTimeAsync(TICK);
		expect(manager.getRecord(aging.id)).toBeDefined();
		await vi.advanceTimersByTimeAsync(TICK * 4);
		expect(manager.getRecord(aging.id)).toBeUndefined();
	});

	it("never evicts running or queued agents regardless of timestamp", async () => {
		vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
		manager = new AgentManager(undefined, 1);
		const liveId = manager.spawn(mockPi, mockCtx, "X", "live", { description: "live", isBackground: true });
		const queuedId = manager.spawn(mockPi, mockCtx, "X", "waiter", { description: "waiter", isBackground: true });
		const live = manager.getRecord(liveId)!;
		const queued = manager.getRecord(queuedId)!;
		expect([live.status, queued.status]).toEqual(["running", "queued"]);
		const dispose = vi.fn();
		live.session = { dispose } as any;
		live.completedAt = Date.now() - 10 * TEN_MINUTES;
		queued.completedAt = Date.now() - 10 * TEN_MINUTES;

		await vi.advanceTimersByTimeAsync(TICK * 5);
		expect(manager.getRecord(liveId)).toBeDefined();
		expect(dispose).not.toHaveBeenCalled();
		expect(manager.getRecord(queuedId)?.status).toBe("queued");
	});

	it("creates tombstones only for disk-persisted sessions, reserves handles, and prefers live agents over tombstones", async () => {
		manager = new AgentManager();
		await spawnSettled("recon", "ephemeral", { ageMs: TEN_MINUTES + 30_000 });
		await vi.advanceTimersByTimeAsync(TICK);
		expect(manager.resolveMention("recon")).toBeUndefined();
		expect(manager.listTombstones()).toHaveLength(0);

		await spawnSettled("recon", "audit the RPC path", { ageMs: TEN_MINUTES + 30_000, sessionFile: "/sessions/recon.jsonl" });
		await vi.advanceTimersByTimeAsync(TICK);
		expect(manager.resolveMention("recon")).toMatchObject({
			kind: "tombstone",
			entry: { handle: "recon", type: "recon", description: "audit the RPC path", sessionFile: "/sessions/recon.jsonl" },
		});

		vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
		const nextId = manager.spawn(mockPi, mockCtx, "recon", "second", { description: "second", isBackground: true });
		expect(manager.getRecord(nextId)!.handle).toBe("recon-2");
		expect(manager.resolveMention("recon")?.kind).toBe("tombstone");

		manager.getRecord(nextId)!.handle = "recon";
		expect(manager.resolveMention("recon")).toMatchObject({ kind: "live", record: { id: nextId } });
	});

	it("caps tombstones at 100 by dropping the oldest", async () => {
		manager = new AgentManager();
		for (let i = 0; i < 101; i++) {
			await spawnSettled("recon", `run-${i}`, {
				ageMs: TEN_MINUTES + 101_000 - i * 1000,
				sessionFile: `/sessions/${i}.jsonl`,
			});
		}
		await vi.advanceTimersByTimeAsync(TICK);
		expect(manager.listTombstones()).toHaveLength(100);
		expect(manager.resolveMention("recon")).toBeUndefined();
		expect(manager.resolveMention("recon-101")?.kind).toBe("tombstone");
	});

	it("supports verbatim handle reclaim (top-level only), dropTombstone name reuse, and clearCompleted reset", async () => {
		manager = new AgentManager();
		await spawnSettled("recon", "first", { ageMs: TEN_MINUTES + 30_000, sessionFile: "/sessions/first.jsonl" });
		manager.spawn(mockPi, mockCtx, "recon", "second", { description: "second", isBackground: true });
		await vi.advanceTimersByTimeAsync(TICK);

		vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
		const reclaimed = manager.spawn(mockPi, mockCtx, "recon", "resumed", {
			description: "first",
			isBackground: true,
			reclaim: { handle: "recon", alias: "auth-audit" },
		} as any);
		expect(manager.getRecord(reclaimed)).toMatchObject({ handle: "recon", alias: "auth-audit" });

		const nested = manager.spawn(mockPi, mockCtx, "recon", "child", {
			description: "child",
			parentAgentId: "parent-id",
			reclaim: { handle: "recon", alias: "auth-audit" },
		} as any);
		expect(manager.getRecord(nested)).toMatchObject({ handle: undefined, alias: undefined });

		manager.dispose();
		manager = new AgentManager();
		await spawnSettled("recon", "done", { ageMs: TEN_MINUTES + 30_000, sessionFile: "/sessions/done.jsonl" });
		await vi.advanceTimersByTimeAsync(TICK);
		expect(manager.resolveMention("recon")?.kind).toBe("tombstone");
		manager.dropTombstone("recon");
		expect(manager.resolveMention("recon")).toBeUndefined();
		expect(manager.listTombstones()).toHaveLength(0);

		vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
		const reused = manager.spawn(mockPi, mockCtx, "recon", "next", { description: "next", isBackground: true });
		expect(manager.getRecord(reused)!.handle).toBe("recon");

		manager.dispose();
		manager = new AgentManager();
		await spawnSettled("recon", "prior session", { ageMs: TEN_MINUTES + 30_000, sessionFile: "/sessions/prior.jsonl" });
		await vi.advanceTimersByTimeAsync(TICK);
		expect(manager.listTombstones()).toHaveLength(1);
		manager.clearCompleted(true);
		expect(manager.listTombstones()).toHaveLength(0);
		expect(manager.resolveMention("recon")).toBeUndefined();
	});
});
