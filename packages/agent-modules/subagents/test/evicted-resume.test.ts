import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextManager } from "./helpers/manager-probe.js";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
	resumeAgent: vi.fn(),
}));

import { AgentManager } from "../src/agent-manager.js";
import { agentRecordEntryData, worktreeLost } from "../src/agent-record-entry.js";
import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import type { AgentRecord } from "../src/types.js";
import { createWorkflowHost } from "../src/workflow/host.js";
import {
	bootExtension,
	clearSubagentGlobals,
	createTempEnv,
	ctx,
	type Hermetic,
	hermeticDir,
	makeAgentRecord,
	mockSession,
	textOf,
} from "./helpers/suite-a-fixtures.js";

let hermetic: Hermetic | undefined;
let bootedLifecycle: Map<string, any> | undefined;
let sessionEnv: ReturnType<typeof createTempEnv>;
let sessionFile: string;

async function shutdownActive() {
	await bootedLifecycle?.get("session_shutdown")?.();
	clearSubagentGlobals();
	bootedLifecycle = undefined;
}

beforeEach(() => {
	hermetic = hermeticDir({ settings: { schedulingEnabled: false, outputTranscript: false } });
	sessionEnv = createTempEnv("pi-evicted-resume-");
	sessionFile = join(sessionEnv.dir, "child.jsonl");
	writeFileSync(sessionFile, "");
	vi.mocked(runAgent).mockReset();
});

afterEach(async () => {
	vi.useRealTimers();
	await shutdownActive();
	hermetic?.restore();
	hermetic = undefined;
	sessionEnv.restore();
});

function settleWith(text: string, file: string | undefined) {
	vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options: any) => {
		const session = mockSession({ sessionManager: { getSessionFile: () => file } });
		options.onSessionCreated?.(session);
		return { responseText: text, session, aborted: false, steered: false };
	});
}

async function boot(branch: any[]) {
	await shutdownActive();
	const getManager = nextManager();
	const b = bootExtension(subagentsExtension, { hermetic: false, branch });
	bootedLifecycle = b.lifecycle;
	const context = ctx({ sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => branch) } });
	const agent = (params: Record<string, unknown>) =>
		b.tools
			.get("Agent")
			.execute("tc", { description: "Review the change", subagent_type: "recon", ...params }, undefined, undefined, context);
	return { agent, manager: getManager()! };
}

async function finishedAgent(branch: any[], { inMemory = false } = {}): Promise<string> {
	settleWith("FIRST-RUN", inMemory ? undefined : sessionFile);
	const { agent } = await boot(branch);
	const res = await agent({ prompt: "Review the change.", run_in_background: false });
	await shutdownActive();
	return (res as any).details.agentId;
}

describe("Agent({ resume }) once the live record is gone", () => {
	it("reopens saved session after reload (fg & bg) and after ten-minute eviction", async () => {
		const b1: any[] = [];
		const id1 = await finishedAgent(b1);
		settleWith("RESUMED-RUN", sessionFile);
		const fgRes = await (await boot(b1)).agent({ prompt: "Now check the tests.", resume: id1, run_in_background: false });
		const [, type, prompt, options] = vi.mocked(runAgent).mock.lastCall!;
		expect([type, prompt, options.resumeSessionFile, options.agentId, (fgRes as any).details.agentId]).toEqual([
			"recon",
			"Now check the tests.",
			sessionFile,
			id1,
			id1,
		]);
		expect(textOf(fgRes)).toContain("RESUMED-RUN");

		const b2: any[] = [];
		const id2 = await finishedAgent(b2);
		settleWith("RESUMED-RUN", sessionFile);
		const bgRes = await (await boot(b2)).agent({ prompt: "Continue.", resume: id2, run_in_background: true });
		expect(textOf(bgRes)).toContain("resumed from its saved session in background");
		expect(textOf(bgRes)).toContain(`Agent ID: ${id2}`);
		expect(vi.mocked(runAgent).mock.lastCall![3].resumeSessionFile).toBe(sessionFile);

		vi.useFakeTimers({ toFake: ["setInterval", "Date"] });
		const b3: any[] = [];
		settleWith("FIRST-RUN", sessionFile);
		const { agent, manager } = await boot(b3);
		const id3 = ((await agent({ prompt: "Review the change.", run_in_background: false })) as any).details.agentId;
		vi.advanceTimersByTime(11 * 60_000);
		expect(manager.getRecord(id3)).toBeUndefined();
		settleWith("RESUMED-RUN", sessionFile);
		const evictedRes = await agent({ prompt: "Continue.", resume: id3, run_in_background: false });
		expect(vi.mocked(runAgent).mock.lastCall![3].resumeSessionFile).toBe(sessionFile);
		expect((evictedRes as any).details.agentId).toBe(id3);
	});

	it("appends to existing transcript, assigns fresh handle on collision, and survives failed reopen", async () => {
		writeFileSync(join(hermetic!.dir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false, outputTranscript: true }));
		const b1: any[] = [];
		settleWith("FIRST-RUN", sessionFile);
		const first = await boot(b1);
		const id1 = ((await first.agent({ prompt: "Review the change.", run_in_background: false })) as any).details.agentId;
		const transcript = first.manager.getRecord(id1)!.outputFile!;
		settleWith("RESUMED-RUN", sessionFile);
		await (await boot(b1)).agent({ prompt: "Continue.", resume: id1, run_in_background: false });
		expect(readFileSync(transcript, "utf-8")).toContain("Review the change.");

		writeFileSync(join(hermetic!.dir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false, outputTranscript: false }));
		const b2: any[] = [];
		const id2 = await finishedAgent(b2);
		settleWith("OTHER", undefined);
		const second = await boot(b2);
		const other = ((await second.agent({ prompt: "Something else.", run_in_background: false })) as any).details.agentId;
		expect(second.manager.getRecord(other)!.handle).toBe("recon");
		settleWith("RESUMED-RUN", sessionFile);
		await second.agent({ prompt: "Continue.", resume: id2, run_in_background: false });
		expect(second.manager.getRecord(id2)!.handle).not.toBe("recon");

		const b3: any[] = [];
		const id3 = await finishedAgent(b3);
		vi.mocked(runAgent).mockRejectedValueOnce(new Error("provider unavailable"));
		await (await boot(b3)).agent({ prompt: "Continue.", resume: id3, run_in_background: false });
		settleWith("RESUMED-RUN", sessionFile);
		const retried = await (await boot(b3)).agent({ prompt: "Try again.", resume: id3, run_in_background: false });
		expect(vi.mocked(runAgent).mock.lastCall![3].resumeSessionFile).toBe(sessionFile);
		expect(textOf(retried)).toContain("RESUMED-RUN");
	});

	it.each([
		[
			"session file gone",
			{ deleteFile: true },
			(id: string) => ({ resume: id }),
			(id: string) => `Agent "${id}" cannot be resumed — its session is gone.`,
			true,
		],
		[
			"in-memory session",
			{ inMemory: true },
			(id: string) => ({ resume: id }),
			(id: string) => `Agent "${id}" cannot be resumed — its conversation was not saved`,
			false,
		],
		[
			"worktree lost",
			{ worktreeLost: true },
			(id: string) => ({ resume: id }),
			(id: string) => `Agent "${id}" cannot be resumed — its worktree no longer exists.`,
			true,
		],
		[
			"resume + schedule",
			{ scheduling: true },
			(id: string) => ({ resume: id, schedule: "+5m" }),
			() => "Cannot combine `schedule` with `resume`",
			false,
		],
		["unknown id", {}, () => ({ resume: "3f1320a7-74ec-422" }), () => "Agent not found", false],
	])("refuses without starting: %s", async (_label, opts, buildParams, buildMsg, exact) => {
		const branch: any[] = [];
		const id = await finishedAgent(branch, { inMemory: (opts as any).inMemory });
		if ((opts as any).deleteFile) rmSync(sessionFile);
		if ((opts as any).worktreeLost) branch.at(-1).data.worktreeLost = true;
		if ((opts as any).scheduling) {
			writeFileSync(join(hermetic!.dir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: true, outputTranscript: false }));
		}
		const out = textOf(await (await boot(branch)).agent({ prompt: "Continue.", ...buildParams(id) }));
		if (exact) expect(out).toBe(buildMsg(id));
		else expect(out).toContain(buildMsg(id));
		expect(runAgent).toHaveBeenCalledTimes(1);
	});
});

describe("worktreeLost, id reclaim, and workflow resume after eviction", () => {
	const wt = { path: "/wt/a", branch: "pi-agent-a", baseSha: "abc", workPath: "/wt/a" };

	it("tracks worktreeLost accurately and refuses reclaiming a live id", async () => {
		expect(worktreeLost({})).toBe(false);
		expect(worktreeLost({ worktree: wt, worktreeResult: { hasChanges: false } })).toBe(false);
		expect(worktreeLost({ worktree: wt, worktreeResult: { hasChanges: true, branch: "pi-agent-a" } })).toBe(true);
		expect(worktreeLost({ worktree: wt })).toBe(true);
		const base = { id: "a", type: "recon", description: "d", status: "completed", startedAt: 0 } as AgentRecord;
		expect(agentRecordEntryData(base)).not.toHaveProperty("worktreeLost", expect.anything());
		expect(agentRecordEntryData({ ...base, worktree: wt, worktreeResult: { hasChanges: true } }).worktreeLost).toBe(true);

		settleWith("FIRST-RUN", sessionFile);
		const manager = new AgentManager();
		const { id } = await manager.spawnAndWait({} as any, ctx(), "worker", "go", { description: "first" });
		expect(() =>
			manager.spawn({} as any, ctx(), "worker", "again", { description: "second", reclaim: { id }, resumeSessionFile: sessionFile }),
		).toThrow(id);
		expect(manager.getRecord(id)?.description).toBe("first");
		manager.dispose();
	});

	function evictingManager(file: string | undefined, firstRun: Partial<AgentRecord> = {}) {
		let live: AgentRecord | undefined;
		let duringReopen: ((record: AgentRecord, options: any) => void) | undefined;
		const spawnAndWait = vi.fn(
			async (_pi: any, _ctx: any, _type: string, _prompt: string, options: any, onSpawned?: (id: string) => void) => {
				const record = makeAgentRecord("child-7", {
					description: "worker",
					result: "done",
					sessionFile: file,
					...(options.reclaim ? { result: "fixed" } : firstRun),
				});
				if (options.reclaim) live = record;
				onSpawned?.(record.id);
				if (options.reclaim) duringReopen?.(record, options);
				return { id: record.id, record };
			},
		);
		return {
			manager: {
				spawnAndWait,
				resume: vi.fn(async () => undefined),
				getRecord: (id: string) => (live?.id === id ? live : undefined),
				abort: vi.fn(),
			} as unknown as AgentManager,
			spawnAndWait,
			onReopenRun(fn: (record: AgentRecord, options: any) => void) {
				duringReopen = fn;
			},
		};
	}

	const request = { agentId: "wf-agent-0", index: 0, prompt: "build it", label: "worker", agentType: "worker" };

	it("workflow host reopens saved session under same id and forwards reopened counters (#298)", async () => {
		const stub1 = evictingManager(sessionFile);
		const host1 = createWorkflowHost({ pi: {} as any, ctx: ctx(), manager: stub1.manager, workflowId: "wf-1" });
		await host1.spawnAgent(request);
		const resumed = await host1.resumeAgent?.("wf-agent-0", "fix the review findings");
		const [, , type, prompt, options] = stub1.spawnAndWait.mock.calls[1];
		expect([type, prompt]).toEqual(["worker", "fix the review findings"]);
		expect(options).toMatchObject({ resumeSessionFile: sessionFile, reclaim: { id: "child-7" }, workflowId: "wf-1" });
		expect(resumed).toMatchObject({ ok: true, text: "fixed" });

		const stub2 = evictingManager(sessionFile, { toolUses: 9, lifetimeUsage: { input: 900, output: 90, cacheWrite: 0 } });
		const snapshots: unknown[] = [];
		stub2.onReopenRun((record, opts) => {
			record.toolUses = 1;
			opts.onToolActivity?.({ type: "end", toolName: "read" });
			record.lifetimeUsage = { input: 30, output: 12, cacheWrite: 0 };
			opts.onAssistantUsage?.({ input: 30, output: 12, cacheWrite: 0 });
		});
		const host2 = createWorkflowHost({ pi: {} as any, ctx: ctx(), manager: stub2.manager });
		await host2.spawnAgent(request);
		await host2.resumeAgent?.("wf-agent-0", "fix it", undefined, (info) => snapshots.push(info));
		expect(snapshots.at(-1)).toEqual({ tokens: 42, outputTokens: 12, toolCalls: 1 });
	});

	it.each([
		[
			"dirty worktree refused",
			{ worktree: wt, worktreeResult: { hasChanges: true, branch: "pi-agent-a" } },
			false,
			{ ok: false, error: "Agent child-7 cannot be resumed — its worktree no longer exists." },
			1,
		],
		["clean worktree reopens", { worktree: wt, worktreeResult: { hasChanges: false } }, false, { ok: true, text: "fixed" }, 2],
		["missing session file refused", {}, true, { ok: false, error: "Agent child-7 cannot be resumed — its session is gone." }, 1],
	])("workflow resume: %s", async (_label, firstRun, deleteFile, expected, expectedCalls) => {
		const stub = evictingManager(sessionFile, firstRun);
		const host = createWorkflowHost({ pi: {} as any, ctx: ctx(), manager: stub.manager, workflowId: "wf-1" });
		await host.spawnAgent(request);
		if (deleteFile) rmSync(sessionFile);
		expect(await host.resumeAgent?.("wf-agent-0", "fix it")).toMatchObject(expected);
		expect(stub.spawnAndWait).toHaveBeenCalledTimes(expectedCalls);
	});
});
