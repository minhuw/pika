import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as reg from "../../runtime-registry.ts";
import { rootManager } from "../test/helpers/manager-probe.js";

vi.mock("../src/agent-runner.js", async (o) => ({ ...(await o<object>()), runAgent: vi.fn(), resumeAgent: vi.fn() }));
vi.mock("../src/mention-clone.js", () => ({ runMentionClone: vi.fn() }));

import type { AgentManager } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import * as fx from "../test/helpers/suite-b-fixtures.js";

let hermetic: fx.Hermetic | undefined;
let lifecycle: Map<string, any> | undefined;

function scriptAbortableRuns() {
	const signals = new Map<string, AbortSignal>();
	const resolvers = new Map<string, () => void>();
	vi.mocked(runAgent).mockImplementation((_c: any, _t: any, _p: any, opts: any) => {
		const id: string = opts.agentId;
		const signal: AbortSignal = opts.signal;
		signals.set(id, signal);
		return new Promise((resolve) => {
			const done = (aborted: boolean) => {
				resolvers.delete(id);
				const session = { sessionId: `sess-${id}`, sessionManager: { getSessionFile: () => undefined }, dispose: vi.fn() };
				resolve({ responseText: aborted ? "stopped" : "done", session, aborted, steered: false } as any);
			};
			resolvers.set(id, () => done(false));
			if (signal?.aborted) done(true);
			else signal?.addEventListener("abort", () => done(true), { once: true });
		});
	});
	return { signals, resolvers };
}

async function boot() {
	hermetic = fx.hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false } });
	const booted = fx.makePi();
	const bus = fx.dispatchingBus();
	booted.pi.events = bus;
	subagentsExtension(booted.pi);
	lifecycle = booted.lifecycle;
	const parentCtx = fx.ctx({ isProjectTrusted: () => true });
	await booted.lifecycle.get("session_start")({}, parentCtx);
	return { ...booted, bus, parentCtx, callChannel: fx.makeRpcClient(bus, "") };
}
const spawnBg = (mgr: AgentManager, pi: any, c: any, type: string, description: string, extra: Record<string, unknown> = {}) =>
	mgr.spawn(pi, c, type, `${description} task`, { description, isBackground: true, ...extra });

beforeEach(() => void vi.mocked(runAgent).mockReset());
afterEach(async () => {
	await lifecycle?.get("session_shutdown")?.();
	lifecycle = undefined;
	fx.clearSubagentGlobals();
	hermetic?.restore();
	hermetic = undefined;
	vi.restoreAllMocks();
});

describe("RFC-008 subagents host stop & activeDescendants", () => {
	it("aborts a child AND its background grandchild + great-grandchild while keeping siblings alive", async () => {
		const { pi, parentCtx, callChannel } = await boot();
		const { signals, resolvers } = scriptAbortableRuns();
		const mgr = rootManager()!;
		const observedTotals: number[] = [];
		const unsub = reg.subscribeActiveDescendants((total) => observedTotals.push(total));
		try {
			expect(reg.readActiveDescendantsBySource().subagents).toBe(0);
			const childId = spawnBg(mgr, pi, parentCtx, "worker", "child");
			const siblingId = spawnBg(mgr, pi, parentCtx, "worker", "sibling");
			const grandchildId = spawnBg(mgr, pi, parentCtx, "recon", "bg-grandchild", { parentAgentId: childId, depth: 2 });
			const greatGcId = spawnBg(mgr, pi, parentCtx, "recon", "bg-great-grandchild", { parentAgentId: grandchildId, depth: 3 });
			await fx.flush();

			expect(mgr.runningCountAllDepths()).toBe(4);
			expect(reg.readActiveDescendantsBySource().subagents).toBe(4);
			expect(reg.readActiveDescendants()).toBeGreaterThanOrEqual(4);
			const rpcStop = await callChannel("subagents:rpc:stop", { agentId: grandchildId });
			expect(rpcStop).toEqual({ success: false, error: "Agent is owned by another agent or workflow" });
			expect(mgr.getRecord(grandchildId)?.status).toBe("running");

			const hostStop = reg.getSubagentsHostStop();
			expect(hostStop).toBeTypeOf("function");
			expect(hostStop!(childId)).toEqual([childId, grandchildId, greatGcId]);
			for (const id of [childId, grandchildId, greatGcId]) {
				expect(signals.get(id)?.aborted).toBe(true);
				expect(mgr.getRecord(id)?.status).toBe("stopped");
			}
			expect(signals.get(siblingId)?.aborted).toBe(false);
			expect(mgr.getRecord(siblingId)?.status).toBe("running");
			expect(mgr.runningCountAllDepths()).toBe(1);
			expect(reg.readActiveDescendantsBySource().subagents).toBe(1);
			expect(observedTotals.at(-1)).toBe(1);

			resolvers.get(siblingId)?.();
			await vi.waitFor(() => expect(mgr.getRecord(siblingId)?.status).toBe("completed"));
			expect(mgr.runningCountAllDepths()).toBe(0);
			expect(reg.readActiveDescendantsBySource().subagents).toBe(0);
		} finally {
			unsub();
		}
	});

	it("allows subagents:host:stop to stop a nested grandchild directly without aborting its parent", async () => {
		const { pi, parentCtx, callChannel } = await boot();
		const { signals } = scriptAbortableRuns();
		const mgr = rootManager()!;
		const childId = spawnBg(mgr, pi, parentCtx, "worker", "child");
		const gcA = spawnBg(mgr, pi, parentCtx, "recon", "gc-a", { parentAgentId: childId, depth: 2 });
		const gcB = spawnBg(mgr, pi, parentCtx, "recon", "gc-b", { parentAgentId: childId, depth: 2 });
		const deep = spawnBg(mgr, pi, parentCtx, "recon", "deep-a", { parentAgentId: gcA, depth: 3 });
		await fx.flush();

		const stop = (subagentId: string) => callChannel("subagents:host:stop", { subagentId });
		expect(await stop(gcA)).toEqual({ success: true, data: { stopped: true, abortedIds: [gcA, deep] } });
		for (const id of [gcA, deep]) expect(signals.get(id)?.aborted).toBe(true);
		for (const id of [childId, gcB]) expect(signals.get(id)?.aborted).toBe(false);
		expect(mgr.runningCountAllDepths()).toBe(2);
		expect(await stop("does-not-exist")).toEqual({ success: true, data: { stopped: false, abortedIds: [] } });
	});

	it("cleans up on session_shutdown and isolates in-process child activations", async () => {
		const { pi, parentCtx } = await boot();
		const { signals } = scriptAbortableRuns();
		const mgr = rootManager()!;
		expect(reg.getSubagentsHostStop()).toBeTypeOf("function");
		expect(reg.readActiveDescendantsBySource().subagents).toBe(0);
		const childId = spawnBg(mgr, pi, parentCtx, "worker", "root-child");
		await fx.flush();
		expect(reg.readActiveDescendantsBySource().subagents).toBe(1);

		const childBoot = fx.makePi();
		childBoot.pi.events = fx.dispatchingBus();
		subagentsExtension(childBoot.pi);
		await childBoot.lifecycle.get("session_start")({}, fx.ctx({ isProjectTrusted: () => true }));
		expect(reg.readActiveDescendantsBySource().subagents).toBe(1);
		expect(reg.getSubagentsHostStop()).toBeTypeOf("function");

		await childBoot.lifecycle.get("session_shutdown")?.();
		expect(reg.readActiveDescendantsBySource().subagents).toBe(1);
		const hostStop = reg.getSubagentsHostStop();
		expect(hostStop).toBeTypeOf("function");
		expect(hostStop!(childId)).toEqual([childId]);
		expect(signals.get(childId)?.aborted).toBe(true);
		expect(reg.readActiveDescendantsBySource().subagents).toBe(0);

		await lifecycle?.get("session_shutdown")?.();
		lifecycle = undefined;
		expect(reg.getSubagentsHostStop()).toBeUndefined();
		expect(reg.readActiveDescendantsBySource().subagents).toBeUndefined();
	});
});
