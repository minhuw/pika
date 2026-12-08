import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextManager } from "./helpers/manager-probe.js";

vi.mock("../src/agent-runner.js", async (o) => ({ ...(await o<object>()), runAgent: vi.fn() }));
vi.mock("../src/worktree.js", async (o) => {
	const m1 = { createWorktree: vi.fn(), cleanupWorktree: vi.fn(async () => ({ hasChanges: false })) };
	return { ...(await o<object>()), ...m1, isWorktreeIsolationEnabled: vi.fn(() => true) };
});

import { AgentManager } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { createNestedSubagentTools } from "../src/nested-tools.js";
import { cleanupWorktree, createWorktree, type WorktreeInfo } from "../src/worktree.js";
import * as fx from "./helpers/suite-b-fixtures.js";

type WtGate = ReturnType<typeof fx.deferred<WorktreeInfo | undefined>>;
type RunHandle = { prompt: string; signal?: AbortSignal; resolve: (text?: string) => void };
const temps = fx.createTempDirs("wait-wt-startup-");
let tempDir: string;
let teardown: (() => Promise<void>) | undefined;

const makeCtx = (cwd: string) => {
	const sessionManager = { getSessionId: vi.fn(() => "s-wt"), getBranch: vi.fn(() => []) };
	return fx.ctx({ cwd, modelRegistry: fx.makeModelRegistry([]), sessionManager });
};
const fakeWt = (id: string): WorktreeInfo => {
	const path = join(tempDir, `wt-${id}`);
	return { path, workPath: path, branch: `pi-agent-${id}`, baseSha: "abc1234" };
};
const exec = (tool: any, params: Record<string, unknown>, c: any, signal?: AbortSignal) => tool.execute("tc", params, signal, undefined, c);
const waitTool = (tool: any, id: string, c: any, signal?: AbortSignal) => exec(tool, { agent_id: id, wait: true }, c, signal);
const expectStatus = (res: any, status: string, part: string) => {
	const text = fx.textOf(res);
	expect(text).toContain(`Status: ${status}`);
	expect(text).toContain(part);
	expect(text).not.toContain("still running");
};
function mockRuns() {
	const handles: RunHandle[] = [];
	const ok = (text = "DONE") => ({ responseText: text, session: { dispose: vi.fn() } as any, aborted: false, steered: false });
	const impl = (_c: any, _t: any, prompt: string, opts: any) =>
		new Promise((res) => void handles.push({ prompt, signal: opts.signal, resolve: (t) => res(ok(t)) })) as any;
	vi.mocked(runAgent).mockImplementation(impl);
	return handles;
}
async function abortWait(tool: any, id: string, c: any) {
	const ac = new AbortController();
	const rm = vi.spyOn(ac.signal, "removeEventListener");
	const onErr = (e: unknown) => (e instanceof Error ? e.name : String(e));
	const outcome = waitTool(tool, id, c, ac.signal).then(() => "resolved", onErr);
	ac.abort();
	expect(await Promise.race([outcome, new Promise<string>((r) => setTimeout(() => r("timed-out"), 100))])).toBe("AbortError");
	expect(rm).toHaveBeenCalledTimes(1);
}

beforeEach(() => {
	tempDir = temps.dir();
	vi.mocked(runAgent).mockReset();
	vi.mocked(createWorktree).mockReset();
	vi.mocked(cleanupWorktree).mockReset();
	vi.mocked(cleanupWorktree).mockResolvedValue({ hasChanges: false });
});
afterEach(async () => {
	await teardown?.();
	teardown = undefined;
	temps.cleanup();
});

describe("top-level get_subagent_result(wait: true) during async worktree startup", () => {
	function bootTop(wtGate: WtGate) {
		const { pi, tools, lifecycle } = fx.makePi();
		const getManager = nextManager();
		subagentsExtension(pi);
		teardown = () => lifecycle.get("session_shutdown")?.();
		const manager = getManager()!;
		const c = makeCtx(tempDir);
		const runs = mockRuns();
		vi.mocked(createWorktree).mockImplementationOnce(() => wtGate.promise);
		return { tools, manager, c, runs, getRes: tools.get("get_subagent_result") };
	}

	async function setupQueued(wtGate: WtGate, prompt = "wt-task", releaseSlot = true) {
		const env = bootTop(wtGate);
		for (let i = 0; i < env.manager.getMaxConcurrent(); i++) {
			const p = { prompt: `fill-${i}`, description: `fill ${i}`, subagent_type: "worker", run_in_background: true };
			await exec(env.tools.get("Agent"), p, env.c);
		}
		const wtParams = { prompt, description: "wt task", subagent_type: "worker", run_in_background: true, isolation: "worktree" };
		const spawnRes = await exec(env.tools.get("Agent"), wtParams, env.c);
		expect(fx.textOf(spawnRes)).toContain("queued in background");
		const wtId = /Agent ID: (\S+)/.exec(fx.textOf(spawnRes))![1];
		const record = env.manager.getRecord(wtId)!;
		if (releaseSlot) {
			env.runs.shift()!.resolve("filler-done");
			await fx.flush();
			expect(createWorktree).toHaveBeenCalledTimes(1);
			expect([record.status, record.startGate, record.promise]).toEqual(["running", undefined, undefined]);
		} else expect(record.status).toBe("queued");
		return { ...env, wtId, record };
	}

	it.each([
		["running startup", "wt-task", true, "WORKTREE-TOP-RESULT"],
		["queued state", "queued-wt-task", false, "QUEUED-WT-RESULT"],
	])("waits from %s through delayed worktree startup and completion", async (_label, prompt, releaseSlot, payload) => {
		const wtGate = fx.deferred<WorktreeInfo | undefined>();
		const { c, wtId, record, runs, getRes } = await setupQueued(wtGate, prompt, releaseSlot);
		const waitPromise = waitTool(getRes, wtId, c);
		if (!releaseSlot) {
			runs.shift()!.resolve("filler-done");
			await fx.flush();
			expect([record.status, record.promise]).toEqual(["running", undefined]);
		}
		expect(await fx.isPending(waitPromise)).toBe(true);
		wtGate.resolve(fakeWt(wtId));
		await fx.flush();
		expect(record.promise).toBeDefined();
		expect(await fx.isPending(waitPromise)).toBe(true);
		const wtRun = runs.find((r) => r.prompt === prompt)!;
		expect(wtRun).toBeDefined();
		wtRun.resolve(payload);
		expectStatus(await waitPromise, "completed", payload);
	});

	it("settles cleanly with error status when queued or immediate worktree startup fails", async () => {
		const g1 = fx.deferred<WorktreeInfo | undefined>();
		const q = await setupQueued(g1);
		const w1 = waitTool(q.getRes, q.wtId, q.c);
		expect(await fx.isPending(w1)).toBe(true);
		g1.resolve(undefined);
		expectStatus(await w1, "error", 'Cannot run with isolation: "worktree"');
		await teardown?.();

		const g2 = fx.deferred<WorktreeInfo | undefined>();
		const imm = bootTop(g2);
		const p = { prompt: "immediate-wt", description: "wt", subagent_type: "worker", run_in_background: true, isolation: "worktree" };
		const spawnPromise = exec(imm.tools.get("Agent"), p, imm.c);
		await fx.flush();
		const [record] = imm.manager.listAgents();
		expect([record?.status, record.promise]).toEqual(["running", undefined]);
		const w2 = waitTool(imm.getRes, record.id, imm.c);
		expect(await fx.isPending(w2)).toBe(true);
		g2.resolve(undefined);
		await expect(spawnPromise).rejects.toThrow('Cannot run with isolation: "worktree"');
		expectStatus(await w2, "error", 'Cannot run with isolation: "worktree"');
	});

	it("respects caller abort during worktree startup wait without aborting the child", async () => {
		const wtGate = fx.deferred<WorktreeInfo | undefined>();
		const { c, wtId, runs, getRes } = await setupQueued(wtGate);
		await abortWait(getRes, wtId, c);
		wtGate.resolve(fakeWt(wtId));
		await fx.flush();
		const wtRun = runs.find((r) => r.prompt === "wt-task")!;
		expect(wtRun?.signal?.aborted).toBe(false);
		wtRun.resolve("AFTER-ABORT-RESULT");
		await fx.flush();
		expectStatus(await exec(getRes, { agent_id: wtId }, c), "completed", "AFTER-ABORT-RESULT");
	});
});

describe("nested get_subagent_result(wait: true) during async worktree startup", () => {
	function setupNested(wtGate: WtGate) {
		const manager = new AgentManager(undefined, 10);
		teardown = () => manager.dispose();
		const pi = { events: { emit: vi.fn(), on: vi.fn(() => vi.fn()) } } as any;
		const c = makeCtx(tempDir);
		const runs = mockRuns();
		vi.mocked(createWorktree).mockImplementationOnce(() => wtGate.promise);
		const s1 = { description: "nested wt", isBackground: true, isolation: "worktree" as const };
		const id = manager.spawn(pi, c, "worker", "nested-wt-task", { ...s1, parentAgentId: "parent-1", depth: 2, maxSubagentDepth: 3 });
		const record = manager.getRecord(id)!;
		expect([record.status, record.promise]).toEqual(["running", undefined]);
		const t1 = { manager, pi, parentAgentId: "parent-1", depth: 1, maxSubagentDepth: 3 };
		const [, getResult] = createNestedSubagentTools({ ...t1, allowedSubagents: "all", configCwd: tempDir });
		return { manager, c, id, record, getResult: getResult as any, run: () => runs[0] };
	}

	it("waits through delayed worktree startup and run completion before returning", async () => {
		const wtGate = fx.deferred<WorktreeInfo | undefined>();
		const { c, id, record, getResult, run } = setupNested(wtGate);
		const waitPromise = waitTool(getResult, id, c);
		expect(await fx.isPending(waitPromise)).toBe(true);
		wtGate.resolve(fakeWt(id));
		await fx.flush();
		expect(record.promise).toBeDefined();
		expect(await fx.isPending(waitPromise)).toBe(true);
		run()?.resolve("WORKTREE-NESTED-RESULT");
		const res = await waitPromise;
		expect([res.isError, fx.textOf(res)]).toEqual([false, "WORKTREE-NESTED-RESULT"]);
	});

	it("settles as error on startup failure and as stopped when child is aborted during startup", async () => {
		const g1 = fx.deferred<WorktreeInfo | undefined>();
		const s1 = setupNested(g1);
		const w1 = waitTool(s1.getResult, s1.id, s1.c);
		expect(await fx.isPending(w1)).toBe(true);
		g1.resolve(undefined);
		const r1 = await w1;
		expect(r1.isError).toBe(true);
		expect(fx.textOf(r1)).toContain("Agent failed:");
		expect(fx.textOf(r1)).toContain('Cannot run with isolation: "worktree"');
		await teardown?.();

		const g2 = fx.deferred<WorktreeInfo | undefined>();
		const s2 = setupNested(g2);
		const w2 = waitTool(s2.getResult, s2.id, s2.c);
		expect(await fx.isPending(w2)).toBe(true);
		expect(s2.manager.abort(s2.id)).toBe(true);
		g2.resolve(fakeWt(s2.id));
		const r2 = await w2;
		expect(r2.isError).toBe(false);
		expect(fx.textOf(r2)).toContain("STOPPED BY THE USER");
		expect(fx.textOf(r2)).not.toContain("is running");
		expect(cleanupWorktree).toHaveBeenCalledTimes(1);
	});

	it("respects caller abort during nested worktree startup wait without aborting the child", async () => {
		const wtGate = fx.deferred<WorktreeInfo | undefined>();
		const { c, id, getResult, run } = setupNested(wtGate);
		await abortWait(getResult, id, c);
		wtGate.resolve(fakeWt(id));
		await fx.flush();
		expect(run()?.signal?.aborted).toBe(false);
		run()?.resolve("NESTED-AFTER-ABORT");
		await fx.flush();
		const completed = await exec(getResult, { agent_id: id }, c);
		expect([completed.isError, fx.textOf(completed)]).toEqual([false, "NESTED-AFTER-ABORT"]);
	});
});
