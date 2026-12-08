import { afterEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.js";
import type * as WorktreeModule from "../src/worktree.js";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.js")),
	runAgent: vi.fn(),
	resumeAgent: vi.fn(),
}));

vi.mock("../src/worktree.js", async () => ({
	...(await vi.importActual<typeof WorktreeModule>("../src/worktree.js")),
	createWorktree: vi.fn(),
	cleanupWorktree: vi.fn(async () => ({ hasChanges: false })),
	isWorktreeIsolationEnabled: vi.fn(() => true),
}));

import { AgentManager } from "../src/agent-manager.js";
import { resumeAgent, runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { createWorktree } from "../src/worktree.js";
import { agentIdOf, type BootedExtension, bootExtension, ctx, setupControllableRuns } from "./helpers/suite-a-fixtures.js";

let activeBoot: BootedExtension | undefined;

afterEach(async () => {
	await activeBoot?.shutdown();
	activeBoot = undefined;
	vi.mocked(runAgent).mockReset();
	vi.mocked(resumeAgent).mockReset();
	vi.mocked(createWorktree).mockReset();
	vi.useRealTimers();
});

async function setup(settings: Record<string, unknown> = {}) {
	await activeBoot?.shutdown();
	vi.useFakeTimers();
	const runs = setupControllableRuns(runAgent, { resumeAgentFn: resumeAgent, suffix: " done" });
	const b = bootExtension(subagentsExtension, {
		settings: { outputTranscript: false, schedulingEnabled: false, ...settings },
		trackEvents: true,
	});
	activeBoot = b;
	const parent = { running: true };
	const signal = new AbortController().signal;
	const parentCtx = ctx();
	Object.defineProperty(parentCtx, "signal", { get: () => (parent.running ? signal : undefined) });
	await b.lifecycle.get("session_start")({ type: "session_start" }, parentCtx);

	const spawn = (prompt: string, extra: Record<string, unknown> = {}) =>
		b.tools
			.get("Agent")
			.execute(
				`call-${prompt}`,
				{ prompt, description: prompt, subagent_type: "worker", run_in_background: true, ...extra },
				undefined,
				undefined,
				parentCtx,
			);
	const settle = async (prompt: string, ms = 0) => {
		runs.settle(prompt);
		await vi.advanceTimersByTimeAsync(ms);
	};
	const readResult = (agent_id: string) =>
		b.tools.get("get_subagent_result").execute("read", { agent_id }, undefined, undefined, parentCtx);
	const turnEnd = (stopReason = "toolUse") =>
		b.lifecycle.get("turn_end")?.({ type: "turn_end", message: { role: "assistant", stopReason } });
	const agentEnd = async (ms = 200) => {
		b.lifecycle.get("agent_end")({ type: "agent_end", messages: [] });
		if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
	};
	const sentMsgs = () => b.pi.sendMessage.mock.calls.map((c: any[]) => c[0]);
	const sentContents = (): string[] => sentMsgs().map((m: any) => m.content);
	const rpc = (channel: string, payload: unknown) => b.events.get(channel)(payload);
	return { b, runs, parent, spawn, settle, readResult, turnEnd, agentEnd, sentMsgs, sentContents, rpc };
}

describe("completion delivery to a running parent", () => {
	it("distinguishes resumed executions with identical results and preserves earlier pending execution on consume", async () => {
		const h = await setup();
		const spawnRes = await h.spawn("same");
		const id = agentIdOf(spawnRes);
		expect(spawnRes.details).toMatchObject({ agentId: id, executionId: expect.any(String) });
		expect(spawnRes.content[0].text).toContain(`Execution ID: ${spawnRes.details.executionId}`);
		await h.settle("same");
		h.turnEnd();
		const first = h.sentMsgs()[0].details;

		const resumeRes = await h.spawn("same", { resume: id });
		expect(resumeRes.details).toMatchObject({ agentId: id, executionId: expect.any(String) });
		expect(resumeRes.content[0].text).toContain(`Execution ID: ${resumeRes.details.executionId}`);
		await h.settle("same");
		h.turnEnd();
		const second = h.sentMsgs()[1].details;
		expect([first.id, second.id, first.resultPreview, second.resultPreview]).toEqual([id, id, "same done", "same done"]);
		expect([first.executionId, second.executionId]).toEqual([spawnRes.details.executionId, resumeRes.details.executionId]);
		expect(second.executionId).not.toBe(first.executionId);

		const h2 = await setup();
		const r1 = await h2.spawn("first");
		await h2.settle("first");
		const r2 = await h2.spawn("second", { resume: agentIdOf(r1) });
		await h2.settle("second");
		await h2.readResult(agentIdOf(r1));
		h2.turnEnd();
		expect(h2.b.pi.sendMessage).toHaveBeenCalledOnce();
		const msg = h2.sentMsgs()[0];
		expect(msg.details.executionId).toBe(r1.details.executionId);
		expect(msg.content).toContain("first done");
		expect(msg.content).not.toContain(r2.details.executionId);
	});

	it("holds completions until turn end or run end (including post-turn, ending-run, and aborted turns)", async () => {
		const h1 = await setup();
		await h1.spawn("alpha");
		await h1.settle("alpha", 60_000);
		expect(h1.b.pi.sendMessage).not.toHaveBeenCalled();
		h1.turnEnd();
		expect(h1.b.pi.sendMessage).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ content: expect.stringContaining("alpha done") }),
			{
				deliverAs: "steer",
				triggerTurn: true,
			},
		);

		for (const openAfterEnd of [false, true]) {
			const h = await setup();
			await h.spawn("alpha");
			h.turnEnd("stop");
			if (openAfterEnd) await h.agentEnd(0);
			await h.settle("alpha");
			if (openAfterEnd) {
				h.parent.running = false;
				h.b.lifecycle.get("agent_settled")?.({ type: "agent_settled", aborted: false });
				await vi.advanceTimersByTimeAsync(200);
			} else {
				await h.agentEnd();
			}
			expect(h.sentContents()).toEqual([expect.stringContaining("alpha done")]);
		}

		const hAbort = await setup();
		await hAbort.spawn("alpha");
		await hAbort.settle("alpha");
		hAbort.turnEnd("aborted");
		expect(hAbort.b.pi.sendMessage).not.toHaveBeenCalled();
		hAbort.parent.running = false;
		await hAbort.agentEnd();
		expect(hAbort.b.pi.sendMessage).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ content: expect.stringContaining("alpha done") }),
			{
				deliverAs: "steer",
				triggerTurn: true,
			},
		);
	});

	it("drops pending completions on session_shutdown and on RPC consume before boundary", async () => {
		const h1 = await setup();
		h1.parent.running = false;
		await h1.spawn("alpha");
		await h1.settle("alpha");
		await h1.b.lifecycle.get("session_shutdown")();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(h1.b.pi.sendMessage).not.toHaveBeenCalled();

		const h2 = await setup();
		const id = agentIdOf(await h2.spawn("alpha"));
		await h2.settle("alpha");
		await h2.rpc("subagents:rpc:consume", { requestId: "r1", agentId: id });
		h2.turnEnd();
		expect(h2.b.pi.events.emit).toHaveBeenCalledWith("subagents:rpc:consume:reply:r1", expect.objectContaining({ success: true }));
		expect(h2.b.pi.sendMessage).not.toHaveBeenCalled();
	});

	it("handles a completion pending while its agent is resumed (bg, fg, and pre-consumed)", async () => {
		const h1 = await setup();
		const id1 = agentIdOf(await h1.spawn("alpha"));
		await h1.settle("alpha");
		await h1.spawn("again", { resume: id1, run_in_background: true });
		h1.turnEnd();
		expect(h1.sentContents()).toEqual([expect.stringContaining("alpha done")]);
		await h1.settle("again");
		h1.turnEnd();
		expect(h1.sentContents()).toEqual([expect.stringContaining("alpha done"), expect.stringContaining("again done")]);

		const h2 = await setup();
		const id2 = agentIdOf(await h2.spawn("alpha"));
		await h2.settle("alpha");
		const inline = h2.spawn("again", { resume: id2, run_in_background: false });
		await vi.advanceTimersByTimeAsync(0);
		h2.runs.settle("again");
		await inline;
		h2.turnEnd();
		expect(h2.sentContents()).toEqual([expect.stringContaining("alpha done")]);
		expect(h2.sentContents()[0]).not.toContain("again done");

		const h3 = await setup();
		const id3 = agentIdOf(await h3.spawn("alpha"));
		await h3.settle("alpha");
		await h3.readResult(id3);
		await h3.spawn("again", { resume: id3, run_in_background: true });
		h3.turnEnd();
		expect(h3.b.pi.sendMessage).not.toHaveBeenCalled();
	});
});

describe("`group` join mode — one notification per turn's batch", () => {
	function worktreeAfter(ms: number, ok = true) {
		vi.mocked(createWorktree).mockImplementationOnce(async () => {
			await new Promise((r) => setTimeout(r, ms));
			return ok ? ({ path: "/tmp/wt", branch: "b", baseSha: "s", workPath: "/tmp/wt" } as any) : undefined;
		});
	}

	it("groups worktree spawns finishing apart, ignores late worktree failures, and batches pre-turn-end completions once", async () => {
		const h1 = await setup({ defaultJoinMode: "group" });
		worktreeAfter(0);
		worktreeAfter(500);
		const calls1 = Promise.all([h1.spawn("fast-copy", { isolation: "worktree" }), h1.spawn("slow-copy", { isolation: "worktree" })]);
		await vi.advanceTimersByTimeAsync(500);
		await calls1;
		h1.turnEnd();
		h1.runs.settle("fast-copy");
		await h1.settle("slow-copy", 1_000);
		h1.turnEnd();
		expect(h1.sentContents()).toEqual([expect.stringContaining("Background agent group completed: 2 agent(s) finished")]);

		const h2 = await setup({ defaultJoinMode: "group" });
		worktreeAfter(500, false);
		const calls2 = Promise.allSettled([h2.spawn("doomed", { isolation: "worktree" }), h2.spawn("sibling")]);
		await vi.advanceTimersByTimeAsync(500);
		expect((await calls2)[0].status).toBe("rejected");
		h2.turnEnd();
		await h2.settle("sibling", 1_000);
		h2.turnEnd();
		expect(h2.sentContents()).toEqual([expect.stringContaining("sibling done")]);

		const h3 = await setup({ defaultJoinMode: "group" });
		await Promise.all([h3.spawn("one"), h3.spawn("two")]);
		h3.runs.settle("one");
		await h3.settle("two", 1_000);
		expect(h3.b.pi.sendMessage).not.toHaveBeenCalled();
		h3.turnEnd();
		expect(h3.sentContents()).toEqual([expect.stringMatching(/^Background agent group completed: 2 agent\(s\) finished/)]);
		const details = h3.sentMsgs()[0].details;
		expect(details.executionId).toEqual(expect.any(String));
		expect(details.others[0].executionId).toEqual(expect.any(String));
		expect(details.others[0].executionId).not.toBe(details.executionId);
	});

	it.each(["spawn", "resume"] as const)("groups an immediate %s completion before returning", async (mode) => {
		const h = await setup({ defaultJoinMode: "group" });
		let firstId: string | undefined;
		let initialExecId: string | undefined;
		if (mode === "resume") {
			const initial = await h.spawn("initial");
			firstId = agentIdOf(initial);
			initialExecId = initial.details.executionId;
			await h.settle("initial");
			h.turnEnd();
			h.b.pi.sendMessage.mockClear();
		}
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const origStartup = AgentManager.prototype.awaitStartup;
		const origResume = AgentManager.prototype.resume;
		const spy =
			mode === "spawn"
				? vi.spyOn(AgentManager.prototype, "awaitStartup").mockImplementation(function (this: AgentManager, id) {
						const startup = origStartup.call(this, id);
						return this.getRecord(id)?.description === "fast" ? startup.then(() => gate) : startup;
					})
				: vi.spyOn(AgentManager.prototype, "resume").mockImplementation(function (this: AgentManager, ...args) {
						return origResume.apply(this, args).then(async (record) => {
							await gate;
							return record;
						});
					});
		try {
			const prompt = mode === "spawn" ? "fast" : "again";
			const gatedPromise = h.spawn(prompt, firstId ? { resume: firstId } : {});
			const sibling = await h.spawn("sibling");
			await h.settle(prompt);
			release();
			const gated = await gatedPromise;
			h.turnEnd();
			expect(h.b.pi.sendMessage).not.toHaveBeenCalled();
			await h.settle("sibling");
			h.turnEnd();
			expect(h.b.pi.sendMessage).toHaveBeenCalledOnce();
			const msg = h.sentMsgs()[0];
			expect(msg.content).toContain(`${prompt} done`);
			expect(msg.content).toContain("sibling done");
			expect([msg.details.executionId, ...msg.details.others.map((d: any) => d.executionId)].sort()).toEqual(
				[gated.details.executionId, sibling.details.executionId].sort(),
			);
			if (initialExecId) expect(gated.details.executionId).not.toBe(initialExecId);
			await vi.advanceTimersByTimeAsync(30_000);
			h.turnEnd();
			expect(h.b.pi.sendMessage).toHaveBeenCalledOnce();
		} finally {
			spy.mockRestore();
		}
	});

	it("separates later executions, captures pre-registration completions, and snapshots completions before resume", async () => {
		const h1 = await setup({ defaultJoinMode: "group" });
		const f1 = await h1.spawn("alpha");
		await h1.spawn("beta");
		h1.turnEnd();
		await h1.settle("alpha");
		const r1 = await h1.spawn("again", { resume: agentIdOf(f1) });
		await h1.settle("again");
		h1.turnEnd();
		await h1.settle("beta");
		h1.turnEnd();
		const msgs = h1.sentMsgs();
		expect(msgs).toHaveLength(2);
		expect(msgs[0].content).toContain("again done");
		expect(msgs[0].content).toContain(`<execution-id>${r1.details.executionId}</execution-id>`);
		expect(msgs[1].content).toContain("alpha done");
		expect(msgs[1].content).toContain("beta done");
		expect(msgs[1].content).not.toContain("again done");
		expect(msgs[1].content).toContain(`<execution-id>${f1.details.executionId}</execution-id>`);

		const h2 = await setup({ defaultJoinMode: "group" });
		const f2 = await h2.spawn("alpha");
		await h2.spawn("beta");
		await h2.settle("alpha");
		const r2 = await h2.spawn("again", { resume: agentIdOf(f2) });
		await h2.settle("again");
		await h2.settle("beta");
		h2.turnEnd();
		const msg2 = h2.sentMsgs()[0];
		for (const s of [
			"alpha done",
			"again done",
			"beta done",
			`<execution-id>${f2.details.executionId}</execution-id>`,
			`<execution-id>${r2.details.executionId}</execution-id>`,
		]) {
			expect(msg2.content).toContain(s);
		}
		const execIds = [msg2.details, ...msg2.details.others].map((d: any) => d.executionId);
		expect(execIds).toEqual(expect.arrayContaining([f2.details.executionId, r2.details.executionId]));

		const h3 = await setup({ defaultJoinMode: "group" });
		const [first, second] = await Promise.all([h3.spawn("alpha"), h3.spawn("beta")]);
		const [alphaId, betaId] = [agentIdOf(first), agentIdOf(second)];
		h3.turnEnd();
		await h3.settle("alpha");
		await h3.spawn("again", { resume: alphaId });
		await h3.settle("beta");
		h3.turnEnd();
		const grouped = h3.sentMsgs()[0];
		const [alpha, beta] = [grouped.details, ...grouped.details.others];
		expect(alpha).toMatchObject({ id: alphaId, status: "completed", resultPreview: "alpha done", executionId: expect.any(String) });
		expect(grouped.content).toContain("alpha done");
		expect(beta).toMatchObject({ id: betaId, executionId: expect.any(String) });
		expect(alpha.executionId).not.toBe(beta.executionId);
		await h3.settle("again");
		h3.turnEnd();
		const resumed = h3.sentMsgs()[1].details;
		expect(resumed).toMatchObject({ id: alphaId, resultPreview: "again done", executionId: expect.any(String) });
		expect(resumed.executionId).not.toBe(alpha.executionId);
	});

	it.each([false, true])("keeps a queued abort suppressed after resume (consume resumed: %s)", async (consumeResumed) => {
		const h = await setup({ defaultJoinMode: "group", maxConcurrent: 2 });
		const initial = await h.spawn("initial");
		await h.settle("initial");
		h.turnEnd();
		h.b.pi.sendMessage.mockClear();

		const sibling = await h.spawn("sibling");
		const blocker = await h.spawn("blocker");
		const stopped = await h.spawn("queued", { resume: agentIdOf(initial) });
		expect(stopped.content[0].text).toContain("queued in background");
		h.turnEnd();
		await h.rpc("subagents:rpc:stop", { requestId: "stop-queued", agentId: agentIdOf(initial) });
		const resumed = await h.spawn("resumed", { resume: agentIdOf(initial) });
		expect(resumed.details.executionId).not.toBe(stopped.details.executionId);
		await h.settle("blocker");
		await h.settle("resumed");
		if (consumeResumed) await h.readResult(agentIdOf(initial));
		h.turnEnd();
		await h.settle("sibling");
		h.turnEnd();

		const content = h.sentContents().join("\n");
		expect(content).not.toContain(stopped.details.executionId);
		for (const s of ["sibling done", "blocker done", sibling.details.executionId, blocker.details.executionId])
			expect(content).toContain(s);
		expect(content.includes("resumed done")).toBe(!consumeResumed);
		expect(content.includes(resumed.details.executionId)).toBe(!consumeResumed);
	});

	it("omits consumed group members and delivers lone or off-turn spawns as single notifications", async () => {
		const h1 = await setup({ defaultJoinMode: "group" });
		const [first] = await Promise.all([h1.spawn("read-early"), h1.spawn("unread")]);
		h1.turnEnd();
		h1.runs.settle("read-early");
		await h1.settle("unread");
		await h1.readResult(agentIdOf(first));
		h1.turnEnd();
		expect(h1.sentContents()[0]).toContain("unread done");
		expect(h1.sentContents()[0]).not.toContain("read-early done");

		for (const endBeforeSettle of [true, false]) {
			const h = await setup({ defaultJoinMode: "group" });
			await h.spawn("solo");
			if (endBeforeSettle) h.turnEnd();
			await h.settle("solo", 1_000);
			h.turnEnd();
			expect(h.sentContents()).toEqual([expect.not.stringMatching(/^Background agent group completed/)]);
			expect(h.sentContents()[0]).toContain("solo done");
		}

		const h3 = await setup({ defaultJoinMode: "group" });
		h3.parent.running = false;
		await h3.spawn("mentioned");
		await h3.settle("mentioned", 1_000);
		expect(h3.sentContents()).toEqual([expect.stringContaining("mentioned done")]);
	});
});
