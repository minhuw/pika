/**
 * Regression suite for RFC-008 §4.4:
 * - `AgentManager.abortSubtree(id)` aborts a target subagent and its entire
 *   `parentAgentId` subtree (including background grandchildren that never
 *   inherited the parent's AbortSignal), while leaving siblings & root alive.
 * - `subagents:host:stop` and `runtime-registry.ts` `subagentsHostStop` bypass
 *   `isTopLevelAgent`, whereas `subagents:rpc:stop` retains its ownership guard.
 * - `activeDescendants` reflects live running/queued subagents at all depths.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getSubagentsHostStop,
	readActiveDescendants,
	readActiveDescendantsBySource,
	subscribeActiveDescendants,
} from "../../runtime-registry.ts";

vi.mock("../src/agent-runner.js", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
	return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});
vi.mock("../src/mention-clone.js", () => ({ runMentionClone: vi.fn() }));

const managers = vi.hoisted(() => [] as any[]);
vi.mock("../src/agent-manager.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/agent-manager.js")>();
	return {
		...actual,
		AgentManager: class extends actual.AgentManager {
			constructor(...args: ConstructorParameters<typeof actual.AgentManager>) {
				super(...args);
				managers.push(this);
			}
		},
	};
});
const rootManager = (): import("../src/agent-manager.js").AgentManager | undefined => managers[0];

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi } from "../test/helpers/boot-extension.js";

let hermetic: Hermetic | undefined;
let lifecycle: Map<string, any> | undefined;

function dispatchingBus() {
	const handlers = new Map<string, ((data: unknown) => void)[]>();
	return {
		emit: vi.fn((event: string, data: unknown) => {
			for (const h of [...(handlers.get(event) ?? [])]) h(data);
		}),
		on: vi.fn((event: string, handler: (data: unknown) => void) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			return () => handlers.set(event, (handlers.get(event) ?? []).filter((h) => h !== handler));
		}),
	};
}

/** Scripts `runAgent` so each run stays alive until its own `AbortSignal` fires (or manual resolve). */
function scriptAbortableRuns() {
	const signals = new Map<string, AbortSignal>();
	const resolvers = new Map<string, () => void>();
	vi.mocked(runAgent).mockImplementation((_ctx: any, _type: any, _prompt: any, options: any) => {
		const id: string = options.agentId;
		const signal: AbortSignal = options.signal;
		signals.set(id, signal);
		return new Promise((resolve) => {
			const done = (aborted: boolean) => {
				resolvers.delete(id);
				resolve({
					responseText: aborted ? "stopped" : "done",
					session: { sessionId: `sess-${id}`, sessionManager: { getSessionFile: () => undefined }, dispose: vi.fn() },
					aborted,
					steered: false,
				} as any);
			};
			resolvers.set(id, () => done(false));
			if (signal?.aborted) {
				done(true);
				return;
			}
			signal?.addEventListener("abort", () => done(true), { once: true });
		});
	});
	return { signals, resolvers };
}

async function boot() {
	hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false } });
	const booted = makePi();
	const bus = dispatchingBus();
	booted.pi.events = bus;
	subagentsExtension(booted.pi);
	lifecycle = booted.lifecycle;
	const parentCtx = ctx({ isProjectTrusted: () => true });
	await booted.lifecycle.get("session_start")({}, parentCtx);

	let seq = 0;
	const callChannel = async (channel: string, payload: Record<string, unknown>): Promise<any> => {
		const requestId = `req-${++seq}`;
		let reply: any;
		bus.on(`${channel}:reply:${requestId}`, (r) => {
			reply = r;
		});
		bus.emit(channel, { requestId, ...payload });
		await vi.waitFor(() => expect(reply).toBeDefined());
		return reply;
	};

	return { ...booted, bus, parentCtx, callChannel };
}

beforeEach(() => {
	managers.length = 0;
	vi.mocked(runAgent).mockReset();
});

afterEach(async () => {
	await lifecycle?.get("session_shutdown")?.();
	lifecycle = undefined;
	delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
	delete (globalThis as any)[Symbol.for("pi-subagents:host")];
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
		const unsub = subscribeActiveDescendants((total) => observedTotals.push(total));
		try {
			expect(readActiveDescendantsBySource().subagents).toBe(0);

			// Spawn top-level child + unrelated sibling
			const childId = mgr.spawn(pi, parentCtx, "worker", "child task", {
				description: "child",
				isBackground: true,
			});
			const siblingId = mgr.spawn(pi, parentCtx, "worker", "sibling task", {
				description: "sibling",
				isBackground: true,
			});
			// Child spawns a background grandchild (no parent AbortSignal inherited, matching nested-tools.ts!)
			const grandchildId = mgr.spawn(pi, parentCtx, "recon", "bg grandchild task", {
				description: "bg-grandchild",
				parentAgentId: childId,
				depth: 2,
				isBackground: true,
			});
			// Grandchild spawns a deeper background great-grandchild
			const greatGrandchildId = mgr.spawn(pi, parentCtx, "recon", "bg great-grandchild task", {
				description: "bg-great-grandchild",
				parentAgentId: grandchildId,
				depth: 3,
				isBackground: true,
			});

			await flush();

			expect(mgr.runningCountAllDepths()).toBe(4);
			expect(readActiveDescendantsBySource().subagents).toBe(4);
			expect(readActiveDescendants()).toBeGreaterThanOrEqual(4);

			// Cross-extension `subagents:rpc:stop` MUST keep its `isTopLevelAgent` guard and refuse nested children!
			const rpcRefusal = await callChannel("subagents:rpc:stop", { agentId: grandchildId });
			expect(rpcRefusal).toEqual({
				success: false,
				error: "Agent is owned by another agent or workflow",
			});
			expect(mgr.getRecord(grandchildId)?.status).toBe("running");

			// Trusted host stop via runtime-registry stops child + background grandchild + great-grandchild
			const hostStop = getSubagentsHostStop();
			expect(hostStop).toBeTypeOf("function");
			const abortedIds = hostStop!(childId);

			expect(abortedIds).toEqual([childId, grandchildId, greatGrandchildId]);
			expect(signals.get(childId)?.aborted).toBe(true);
			expect(signals.get(grandchildId)?.aborted).toBe(true);
			expect(signals.get(greatGrandchildId)?.aborted).toBe(true);
			expect(mgr.getRecord(childId)?.status).toBe("stopped");
			expect(mgr.getRecord(grandchildId)?.status).toBe("stopped");
			expect(mgr.getRecord(greatGrandchildId)?.status).toBe("stopped");

			// Sibling remains alive and running
			expect(signals.get(siblingId)?.aborted).toBe(false);
			expect(mgr.getRecord(siblingId)?.status).toBe("running");
			expect(mgr.runningCountAllDepths()).toBe(1);
			expect(readActiveDescendantsBySource().subagents).toBe(1);
			expect(observedTotals.at(-1)).toBe(1);

			// Finish sibling cleanly -> activeDescendants drops to 0
			resolvers.get(siblingId)?.();
			await vi.waitFor(() => expect(mgr.getRecord(siblingId)?.status).toBe("completed"));
			expect(mgr.runningCountAllDepths()).toBe(0);
			expect(readActiveDescendantsBySource().subagents).toBe(0);
		} finally {
			unsub();
		}
	});

	it("allows subagents:host:stop to stop a nested grandchild directly without aborting its parent", async () => {
		const { pi, parentCtx, callChannel } = await boot();
		const { signals } = scriptAbortableRuns();
		const mgr = rootManager()!;

		const childId = mgr.spawn(pi, parentCtx, "worker", "child", {
			description: "child",
			isBackground: true,
		});
		const grandchildA = mgr.spawn(pi, parentCtx, "recon", "grandchild A", {
			description: "gc-a",
			parentAgentId: childId,
			depth: 2,
			isBackground: true,
		});
		const grandchildB = mgr.spawn(pi, parentCtx, "recon", "grandchild B", {
			description: "gc-b",
			parentAgentId: childId,
			depth: 2,
			isBackground: true,
		});
		const deepChild = mgr.spawn(pi, parentCtx, "recon", "deep under A", {
			description: "deep-a",
			parentAgentId: grandchildA,
			depth: 3,
			isBackground: true,
		});

		await flush();

		const reply = await callChannel("subagents:host:stop", { subagentId: grandchildA });
		expect(reply).toEqual({
			success: true,
			data: { stopped: true, abortedIds: [grandchildA, deepChild] },
		});
		expect(signals.get(grandchildA)?.aborted).toBe(true);
		expect(signals.get(deepChild)?.aborted).toBe(true);
		// Parent and sibling grandchild stay running
		expect(signals.get(childId)?.aborted).toBe(false);
		expect(signals.get(grandchildB)?.aborted).toBe(false);
		expect(mgr.runningCountAllDepths()).toBe(2);

		// Stopping unknown id returns stopped: false cleanly
		const missing = await callChannel("subagents:host:stop", { subagentId: "does-not-exist" });
		expect(missing).toEqual({ success: true, data: { stopped: false, abortedIds: [] } });
	});

	it("cleans up runtime-registry host stop and activeDescendants on session_shutdown", async () => {
		await boot();
		expect(getSubagentsHostStop()).toBeTypeOf("function");
		expect(readActiveDescendantsBySource().subagents).toBe(0);

		await lifecycle?.get("session_shutdown")?.();
		lifecycle = undefined;

		expect(getSubagentsHostStop()).toBeUndefined();
		expect(readActiveDescendantsBySource().subagents).toBeUndefined();
	});

	it("does not clobber root subagentsHostStop or activeDescendants when an in-process child activates and shuts down", async () => {
		const { pi, parentCtx } = await boot();
		const { signals } = scriptAbortableRuns();
		const mgr = rootManager()!;

		const childId = mgr.spawn(pi, parentCtx, "worker", "live root child", {
			description: "root-child",
			isBackground: true,
		});
		await flush();
		expect(readActiveDescendantsBySource().subagents).toBe(1);

		// Second in-process activation (simulating a child subagent spawned with `extensions: true`).
		const childBoot = makePi();
		childBoot.pi.events = dispatchingBus();
		subagentsExtension(childBoot.pi);
		await childBoot.lifecycle.get("session_start")({}, ctx({ isProjectTrusted: () => true }));

		// Root's live count and stop hook must survive child session_start unchanged.
		expect(readActiveDescendantsBySource().subagents).toBe(1);
		expect(getSubagentsHostStop()).toBeTypeOf("function");

		// Child shuts down: root's count and stop hook must still survive intact.
		await childBoot.lifecycle.get("session_shutdown")?.();
		expect(readActiveDescendantsBySource().subagents).toBe(1);
		const hostStop = getSubagentsHostStop();
		expect(hostStop).toBeTypeOf("function");

		expect(hostStop!(childId)).toEqual([childId]);
		expect(signals.get(childId)?.aborted).toBe(true);
		expect(readActiveDescendantsBySource().subagents).toBe(0);
	});
});
