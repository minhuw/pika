import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
	resumeAgent: vi.fn(),
}));

vi.mock("../src/worktree.js", () => ({
	createWorktree: vi.fn(),
	cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
	pruneWorktrees: vi.fn(async () => {}),
	isWorktreeIsolationEnabled: vi.fn(() => true),
}));

import { runAgent } from "../src/agent-runner.js";
import { pruneWorktrees } from "../src/worktree.js";
import { bgSpawn, makeRunResult, mockPi, mockResolvedRun } from "./helpers/suite-a-fixtures.js";

function boundSession(emit: (...args: any[]) => any = vi.fn(async () => {})) {
	return {
		dispose: vi.fn(),
		extensionRunner: { hasHandlers: vi.fn((event: string) => event === "session_shutdown"), emit: vi.fn(emit) },
	} as any;
}

function persistedSession(sessionFile = "/tmp/persisted-child.jsonl", emit: (...args: any[]) => any = vi.fn(async () => {})) {
	return {
		...boundSession(emit),
		messages: [
			{ role: "user", content: "task" },
			{ role: "assistant", content: [{ type: "text", text: "done" }] },
		],
		sessionManager: { getSessionFile: () => sessionFile },
		getSessionStats: () => ({ tokens: { input: 100, output: 50, cacheWrite: 0 }, contextUsage: { percent: 37.4 } }),
	} as any;
}

async function spawnCompleted(
	manager: AgentManager,
	session: any,
	opts: { notifyCreated?: boolean; spawnOpts?: Record<string, unknown> } = {},
) {
	if (opts.notifyCreated) {
		vi.mocked(runAgent).mockImplementation(async (_c, _t, _p, runOpts: any) => {
			runOpts.onSessionCreated?.(session);
			return makeRunResult({ session });
		});
	} else {
		mockResolvedRun(runAgent, { session });
	}
	const id = bgSpawn(manager, "test", opts.spawnOpts);
	await manager.getRecord(id)!.promise;
	return id;
}

async function assertDisposeAwaitsRelease(manager: AgentManager, session: any, release: () => void, beforeCheck?: () => Promise<void>) {
	const disposed = manager.dispose();
	let settled = false;
	void disposed.then(() => {
		settled = true;
	});
	await beforeCheck?.();
	for (let i = 0; i < 5; i++) await Promise.resolve();
	expect(settled).toBe(false);
	expect(session.dispose).not.toHaveBeenCalled();
	release();
	await disposed;
	expect(settled).toBe(true);
	expect(session.dispose).toHaveBeenCalledOnce();
}

describe("child session shutdown (#242)", () => {
	let manager: AgentManager;

	afterEach(async () => {
		await manager?.dispose();
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it("emits session_shutdown before disposing evicted session, and skips emit when unhandled", async () => {
		manager = new AgentManager();
		const s1 = boundSession();
		await spawnCompleted(manager, s1);
		manager.clearCompleted();
		await vi.waitFor(() => expect(s1.dispose).toHaveBeenCalled());
		expect(s1.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
		expect(s1.extensionRunner.emit.mock.invocationCallOrder[0]).toBeLessThan(s1.dispose.mock.invocationCallOrder[0]);

		const s2 = boundSession();
		s2.extensionRunner.hasHandlers = vi.fn(() => false);
		await spawnCompleted(manager, s2);
		manager.clearCompleted();
		await vi.waitFor(() => expect(s2.dispose).toHaveBeenCalled());
		expect(s2.extensionRunner.emit).not.toHaveBeenCalled();
	});

	it("quit awaits shutdown handlers and times out hung handlers without blocking pruneWorktrees", async () => {
		manager = new AgentManager();
		let release!: () => void;
		const s1 = boundSession(
			() =>
				new Promise<void>((r) => {
					release = r;
				}),
		);
		await spawnCompleted(manager, s1);
		await assertDisposeAwaitsRelease(manager, s1, () => release());

		manager = new AgentManager();
		const hung = boundSession(() => new Promise<void>(() => {}));
		await spawnCompleted(manager, hung);
		vi.useFakeTimers();
		const disposed = manager.dispose(mockPi);
		await vi.advanceTimersByTimeAsync(5_000);
		await disposed;
		expect(hung.dispose).toHaveBeenCalledOnce();
		expect(pruneWorktrees).toHaveBeenCalled();
	});

	it("degrades on stubbed sessions without throwing unhandled rejections", async () => {
		const rejections: unknown[] = [];
		const onRejection = (err: unknown) => rejections.push(err);
		process.on("unhandledRejection", onRejection);
		try {
			manager = new AgentManager();
			const noRunner = { dispose: vi.fn() } as any;
			await spawnCompleted(manager, noRunner);
			manager.clearCompleted();
			await vi.waitFor(() => expect(noRunner.dispose).toHaveBeenCalled());

			await spawnCompleted(manager, {} as any);
			manager.clearCompleted();
			await expect(manager.dispose()).resolves.toBeUndefined();
			await new Promise((r) => setImmediate(r));
			expect(rejections).toEqual([]);
		} finally {
			process.off("unhandledRejection", onRejection);
		}
	});

	describe("immediate teardown for persisted child sessions", () => {
		it("detaches and tears down persisted sessions on completion and on error, snapshotting contextPercent and messageCount", async () => {
			let seen: { session: unknown; contextPercent?: number; messageCount?: number } | undefined;
			manager = new AgentManager((rec) => {
				seen = { session: rec.session, contextPercent: rec.contextPercent, messageCount: rec.messageCount };
			});
			const s1 = persistedSession("/tmp/child-a.jsonl");
			const id1 = await spawnCompleted(manager, s1, { notifyCreated: true });
			const rec1 = manager.getRecord(id1)!;
			expect(seen).toEqual({ session: undefined, contextPercent: 37.4, messageCount: 2 });
			expect(rec1).toMatchObject({ session: undefined, sessionFile: "/tmp/child-a.jsonl", contextPercent: 37.4, messageCount: 2 });
			await vi.waitFor(() => expect(s1.dispose).toHaveBeenCalledOnce());
			expect(s1.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
			expect(s1.extensionRunner.emit.mock.invocationCallOrder[0]).toBeLessThan(s1.dispose.mock.invocationCallOrder[0]);
			await manager.dispose();

			let seenOnErr: unknown = "unset";
			manager = new AgentManager((rec) => {
				seenOnErr = rec.session;
			});
			const s2 = persistedSession("/tmp/child-err.jsonl");
			vi.mocked(runAgent).mockImplementation(async (_c, _t, _p, opts: any) => {
				opts.onSessionCreated?.(s2);
				throw new Error("provider crashed");
			});
			const id2 = bgSpawn(manager, "test");
			await manager.getRecord(id2)!.promise;
			expect(seenOnErr).toBeUndefined();
			expect(manager.getRecord(id2)).toMatchObject({ session: undefined, contextPercent: 37.4 });
			await vi.waitFor(() => expect(s2.dispose).toHaveBeenCalledOnce());
		});

		it("keeps retain: true sessions attached until dispose and awaits in-flight persisted shutdowns", async () => {
			manager = new AgentManager();
			const retained = persistedSession("/tmp/retained.jsonl");
			const id1 = await spawnCompleted(manager, retained, { notifyCreated: true, spawnOpts: { retain: true } });
			expect(manager.getRecord(id1)!.session).toBe(retained);
			expect(retained.dispose).not.toHaveBeenCalled();
			await manager.dispose();
			expect(retained.dispose).toHaveBeenCalledOnce();

			manager = new AgentManager();
			let release!: () => void;
			const inFlight = persistedSession(
				"/tmp/in-flight.jsonl",
				() =>
					new Promise<void>((r) => {
						release = r;
					}),
			);
			const id2 = await spawnCompleted(manager, inFlight, { notifyCreated: true });
			expect(manager.getRecord(id2)!.session).toBeUndefined();
			await assertDisposeAwaitsRelease(manager, inFlight, () => release());
		});

		it("deduplicates shutdown and awaits completion when dispose() aborts a running persisted agent", async () => {
			manager = new AgentManager();
			let release!: () => void;
			const session = persistedSession(
				"/tmp/running-disposed.jsonl",
				() =>
					new Promise<void>((r) => {
						release = r;
					}),
			);
			let sessionCreated!: () => void;
			const ready = new Promise<void>((r) => {
				sessionCreated = r;
			});

			vi.mocked(runAgent).mockImplementation(async (_c, _t, _p, opts: any) => {
				opts.onSessionCreated?.(session);
				sessionCreated();
				await new Promise<void>((resolve) => {
					if (opts.signal?.aborted) resolve();
					else opts.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return makeRunResult({ responseText: "", session, aborted: true });
			});

			const id = bgSpawn(manager, "test");
			const runPromise = manager.getRecord(id)!.promise!;
			await ready;
			await assertDisposeAwaitsRelease(
				manager,
				session,
				() => release(),
				async () => {
					await runPromise;
					for (let i = 0; i < 5; i++) await Promise.resolve();
					expect(session.extensionRunner.emit).toHaveBeenCalledOnce();
				},
			);
			expect(session.extensionRunner.emit).toHaveBeenCalledOnce();
		});
	});
});
