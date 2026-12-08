import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager, type OnAgentComplete } from "../src/agent-manager.js";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
	resumeAgent: vi.fn(),
}));

vi.mock("../src/worktree.js", () => ({
	createWorktree: vi.fn(),
	cleanupWorktree: vi.fn(async () => ({ hasChanges: false })),
	pruneWorktrees: vi.fn(async () => {}),
	isWorktreeIsolationEnabled: vi.fn(() => true),
}));

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { bgSpawn, fgSpawn, flushTick, mockCtx, mockPi, mockSession, recordFor, setupControllableRuns } from "./helpers/suite-a-fixtures.js";

describe("AgentManager.sendToBackground", () => {
	let manager: AgentManager;
	let onComplete: ReturnType<typeof vi.fn<OnAgentComplete>>;

	const init = (bgLimit?: number, fgLimit?: number) => {
		const runs = setupControllableRuns(runAgent, { clear: true, onSessionCreated: true });
		manager = new AgentManager(onComplete, bgLimit);
		if (fgLimit != null) manager.setMaxConcurrentForeground(fgLimit);
		return runs;
	};

	beforeEach(() => {
		vi.mocked(runAgent).mockClear();
		vi.mocked(resumeAgent).mockClear();
		onComplete = vi.fn<OnAgentComplete>();
	});

	afterEach(async () => {
		await manager?.dispose();
	});

	it("keeps the same run going and settles it as a background run with resultConsumed=false", async () => {
		const { settle } = init();
		const waiting = fgSpawn(manager, "live");
		await flushTick();
		const record = recordFor(manager, "live");
		const { promise, session, abortController } = record;

		expect(manager.sendToBackground(record.id)).toBe(true);
		expect(record).toMatchObject({ status: "running", promise, session, abortController, isBackground: true, blocking: false });
		expect(abortController?.signal.aborted).toBe(false);
		expect(onComplete).not.toHaveBeenCalled();

		settle("live");
		await waiting;
		expect(record).toMatchObject({ status: "completed", result: "live-result", resultConsumed: false });
		expect(onComplete).toHaveBeenCalledTimes(1);
	});

	it.each([false, true])("detaches parent Esc after handoff (wasQueued=%s)", async (wasQueued) => {
		const { settle } = init(undefined, wasQueued ? 1 : undefined);
		const parent = new AbortController();
		let holderWait: Promise<any> | undefined;
		if (wasQueued) {
			holderWait = fgSpawn(manager, "holder");
			await flushTick();
		}
		const target = fgSpawn(manager, "target", { signal: parent.signal });
		await flushTick();
		if (wasQueued) {
			expect(recordFor(manager, "target").status).toBe("queued");
			settle("holder");
			await holderWait;
			await flushTick();
		}
		const record = recordFor(manager, "target");
		expect(record.status).toBe("running");
		expect(manager.sendToBackground(record.id)).toBe(true);

		parent.abort();
		expect(record.status).toBe("running");
		expect(record.abortController?.signal.aborted).toBe(false);
		settle("target");
		await target;
	});

	it("leaves a parent Esc BEFORE handoff as a normal foreground stop", async () => {
		vi.mocked(runAgent).mockImplementation(
			(_c: any, _t: any, _p: any, options: any) =>
				new Promise<any>((resolve) => {
					options.onSessionCreated?.(mockSession());
					options.signal.addEventListener("abort", () =>
						resolve({ responseText: "partial", session: mockSession(), aborted: true, steered: false }),
					);
				}),
		);
		manager = new AgentManager(onComplete);
		const parent = new AbortController();
		const waiting = fgSpawn(manager, "stopped", { signal: parent.signal });
		await flushTick();
		const record = recordFor(manager, "stopped");

		parent.abort();
		expect(manager.sendToBackground(record.id)).toBe(false);
		await waiting;
		expect(record).toMatchObject({ status: "stopped", isBackground: false, resultConsumed: true });
		expect(onComplete).toHaveBeenCalledTimes(1);
	});

	it("is single-use, balances counters on racing settle, and refuses foreground resumes", async () => {
		const runs1 = init(1);
		const wait1 = fgSpawn(manager, "live");
		await flushTick();
		const rec1 = recordFor(manager, "live");
		expect(manager.sendToBackground(rec1.id)).toBe(true);
		expect(manager.sendToBackground(rec1.id)).toBe(false);
		runs1.settle("live");
		await wait1;
		expect(manager.sendToBackground(rec1.id)).toBe(false);
		bgSpawn(manager, "after1");
		await flushTick();
		expect(recordFor(manager, "after1").status).toBe("running");
		await manager.dispose();

		const runs2 = init(1);
		const wait2 = fgSpawn(manager, "reusable");
		await flushTick();
		const rec2 = recordFor(manager, "reusable");
		runs2.settle("reusable");
		await wait2;
		expect(rec2.status).toBe("completed");
		let finishResume!: () => void;
		vi.mocked(resumeAgent).mockImplementation(
			() =>
				new Promise<any>((resolve) => {
					finishResume = () => resolve({ text: "resumed" });
				}),
		);
		const resuming = manager.resume(rec2.id, "keep going");
		await flushTick();
		expect(rec2).toMatchObject({ status: "running", isBackground: false });
		expect(manager.sendToBackground(rec2.id)).toBe(false);
		finishResume();
		await resuming;
		bgSpawn(manager, "after2");
		await flushTick();
		expect(recordFor(manager, "after2").status).toBe("running");
		await manager.dispose();

		onComplete.mockClear();
		const runs3 = init(1);
		const wait3 = fgSpawn(manager, "racing");
		await flushTick();
		const rec3 = recordFor(manager, "racing");
		runs3.settle("racing");
		expect(manager.sendToBackground(rec3.id)).toBe(true);
		await wait3;
		await flushTick();
		expect(rec3).toMatchObject({ status: "completed", resultConsumed: false });
		expect(onComplete).toHaveBeenCalledTimes(1);
		bgSpawn(manager, "after3");
		await flushTick();
		expect(recordFor(manager, "after3").status).toBe("running");
	});

	it("refuses nested, workflow, detached, background, unknown, and queued blocking runs", async () => {
		const runs1 = init();
		const ownerWait = fgSpawn(manager, "owner");
		await flushTick();
		const owner = recordFor(manager, "owner");
		const childWait = fgSpawn(manager, "child", { parentAgentId: owner.id });
		const workflowWait = fgSpawn(manager, "workflow-child", { workflowId: "wf-1" });
		manager.spawn(mockPi, mockCtx, "worker", "detached", { description: "detached", isBackground: false });
		const background = bgSpawn(manager, "background");
		await flushTick();

		for (const p of ["child", "workflow-child", "detached", "background"]) {
			expect(recordFor(manager, p).status).toBe("running");
			expect(manager.sendToBackground(recordFor(manager, p).id)).toBe(false);
		}
		expect(manager.getRecord(background)?.isBackground).toBe(true);
		expect(manager.sendToBackground("no-such-agent")).toBe(false);
		expect(manager.sendToBackground(owner.id)).toBe(true);
		for (const p of ["owner", "child", "workflow-child", "detached", "background"]) runs1.settle(p);
		await Promise.all([ownerWait, childWait, workflowWait]);
		await manager.dispose();

		const runs2 = init(undefined, 1);
		const first = fgSpawn(manager, "holder");
		const queued = fgSpawn(manager, "queued");
		await flushTick();
		expect(manager.sendToBackground(recordFor(manager, "queued").id)).toBe(false);
		runs2.settle("holder");
		await first;
		await flushTick();
		runs2.settle("queued");
		await queued;
	});

	it("moves the slot from the foreground pool to the background pool", async () => {
		const { settle } = init(1, 1);
		const handedOff = fgSpawn(manager, "handoff");
		await flushTick();
		const record = recordFor(manager, "handoff");
		const blockedFg = fgSpawn(manager, "next-blocking");
		bgSpawn(manager, "next-bg");
		await flushTick();
		expect([recordFor(manager, "next-blocking").status, recordFor(manager, "next-bg").status]).toEqual(["queued", "running"]);
		const laterBg = bgSpawn(manager, "later-bg");
		await flushTick();
		expect(manager.getRecord(laterBg)?.status).toBe("queued");

		expect(manager.sendToBackground(record.id)).toBe(true);
		await flushTick();
		expect(recordFor(manager, "next-blocking").status).toBe("running");

		settle("next-bg");
		await flushTick();
		expect(manager.getRecord(laterBg)?.status).toBe("queued");

		settle("handoff");
		await handedOff;
		await flushTick();
		expect(manager.getRecord(laterBg)?.status).toBe("running");

		settle("next-blocking");
		await blockedFg;
	});
});
