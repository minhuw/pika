import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
	return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import { addUsage } from "../src/usage.js";
import { clearSubagentGlobals, ctx, flush, type Hermetic, hermeticDir, makePi } from "./helpers/suite-b-fixtures.js";

type Spend = { input: number; output: number; cacheWrite: number; cacheRead?: number; cost?: number };
const FULL_SPEND: Spend = { input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: 0.0123 };
const FULL_USAGE = {
	input: 100,
	output: 50,
	cacheRead: 900,
	cacheWrite: 10,
	totalTokens: 1060,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0123 },
};
const doneRun = () => ({ responseText: "done", session: { dispose: vi.fn(), messages: [] } as any, aborted: false, steered: false });

function runSpending(usage?: Spend) {
	vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
		if (usage) opts.onAssistantUsage?.(usage);
		return doneRun();
	});
}

const spawn = (tools: Map<string, any>, tcId: string | undefined, extra: Record<string, unknown> = {}) =>
	tools
		.get("Agent")
		.execute(
			tcId,
			{ prompt: "go", description: "spend", subagent_type: "worker", run_in_background: false, ...extra },
			undefined,
			undefined,
			ctx(),
		);

const completedPayload = async (pi: any) => {
	await flush();
	return pi.events.emit.mock.calls.find((c: any[]) => c[0] === "subagents:completed")?.[1];
};

const usageEvents = (pi: any) => pi.events.emit.mock.calls.filter((c: any[]) => c[0] === "subagents:usage").map((c: any[]) => c[1]);

describe("reporting subagent usage back to the parent session", () => {
	let hermetic: Hermetic;

	function boot(settings: Record<string, unknown>) {
		hermetic = hermeticDir({ settings });
		const booted = makePi();
		subagentsExtension(booted.pi);
		return booted;
	}

	function mockNestedSpend(pi: any, depth?: number) {
		let nested = false;
		vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
			opts.onAssistantUsage?.({ input: 100, output: 50, cacheWrite: 0, cost: 0.01 });
			if (!nested) {
				nested = true;
				const { manager, parentAgentId } = opts.nestedRuntime;
				const childId = manager.spawn(pi, ctx(), "worker", "sub", {
					description: "nested",
					isBackground: false,
					parentAgentId,
					...(depth != null ? { depth } : {}),
					onAssistantUsage: (u: any) => addUsage(manager.getRecord(parentAgentId).lifetimeUsage, u),
				});
				await manager.getRecord(childId).promise;
			}
			return doneRun();
		});
		return () => nested;
	}

	beforeEach(() => {
		vi.mocked(runAgent).mockReset();
		vi.mocked(resumeAgent).mockReset();
	});

	afterEach(() => {
		clearSubagentGlobals();
		registerAgents(new Map());
		hermetic?.restore();
	});

	it("attaches complete pi Usage once per spend and carries subsequent runs separately", async () => {
		const { tools } = boot({ reportUsage: true });
		runSpending(FULL_SPEND);
		expect((await spawn(tools, "tc-1")).usage).toEqual(FULL_USAGE);

		runSpending();
		expect((await spawn(tools, "tc-2")).usage).toBeUndefined();

		runSpending({ input: 7, output: 3, cacheWrite: 0, cost: 0.002 });
		const third = await spawn(tools, "tc-3");
		expect(third.usage.totalTokens).toBe(10);
		expect(third.usage.cost.total).toBe(0.002);
	});

	it.each([
		["setting is off", { reportUsage: false }],
		["default setting", {}],
	])("attaches nothing when %s without altering text result", async (_label, settings) => {
		const { tools } = boot(settings);
		runSpending({ input: 100, output: 50, cacheWrite: 10, cost: 0.0123 });
		const result = await spawn(tools, "tc-1");
		expect(result.usage).toBeUndefined();
		expect(result.content[0].text).toContain("Agent completed");
	});

	it("withholds usage without toolCallId, drains on next Agent or get_subagent_result, and handles unpriced/empty runs", async () => {
		const { tools } = boot({ reportUsage: true });
		runSpending({ input: 100, output: 50, cacheWrite: 10, cost: 0.0123 });
		expect((await spawn(tools, undefined)).usage).toBeUndefined();

		runSpending();
		const real = await spawn(tools, "tc-2");
		expect(real.usage.cost.total).toBe(0.0123);
		expect(real.usage.totalTokens).toBe(160);
		expect((await spawn(tools, "tc-3")).usage).toBeUndefined();

		runSpending({ input: 100, output: 50, cacheWrite: 10, cost: 0 });
		const unpriced = await spawn(tools, "tc-4");
		expect(unpriced.usage.totalTokens).toBe(160);
		expect(unpriced.usage.cost.total).toBe(0);

		runSpending({ input: 100, output: 50, cacheWrite: 10, cost: 0.0123 });
		await spawn(tools, undefined);
		await flush();
		const viaGet = await tools.get("get_subagent_result").execute("tc-5", { agent_id: "nope" }, undefined, undefined, ctx());
		expect(viaGet.usage.cost.total).toBe(0.0123);
	});

	it.each([true, false])("reports resume spend (run_in_background=%s)", async (bg) => {
		const { pi, tools } = boot({ reportUsage: true });
		runSpending({ input: 100, output: 50, cacheWrite: 0, cost: 0.01 });
		await spawn(tools, "tc-1");
		const id = (await completedPayload(pi))?.id;

		vi.mocked(resumeAgent).mockImplementation(async (_s: any, _p: any, opts: any) => {
			opts.onAssistantUsage?.({ input: 7, output: 3, cacheWrite: 0, cost: 0.002 });
			return { text: "resumed", aborted: false, steered: false };
		});

		const resumed = await spawn(tools, "tc-2", { prompt: "more", resume: id, run_in_background: bg });
		if (bg) {
			await flush();
			runSpending();
			const reported = [resumed.usage, (await spawn(tools, "tc-3")).usage].filter(Boolean);
			expect(reported).toHaveLength(1);
			expect(reported[0].cost.total).toBe(0.002);
			expect(reported[0].totalTokens).toBe(10);
		} else {
			expect(resumed.usage.totalTokens).toBe(10);
			expect(resumed.usage.cost.total).toBe(0.002);
		}
	});

	it("counts a nested child's spend once on the top-level agent's report", async () => {
		const { pi, tools } = boot({ reportUsage: true });
		const didNest = mockNestedSpend(pi);
		const result = await spawn(tools, "tc-1");
		expect(didNest()).toBe(true);
		expect(result.usage.totalTokens).toBe(300);
		expect(result.usage.cost.total).toBeCloseTo(0.02, 10);
	});

	describe("the lifecycle event payload", () => {
		it("carries complete pi Usage, preserves legacy tokens, omits empty spend, and reports zero-cost unpriced spend", async () => {
			const { pi, tools } = boot({ reportUsage: false, showCost: false });
			runSpending(FULL_SPEND);
			await spawn(tools, "tc-1");
			const payload = await completedPayload(pi);
			expect(payload.usage).toEqual(FULL_USAGE);
			expect(payload.tokens).toEqual({ input: 100, output: 50, total: 160 });

			pi.events.emit.mockClear();
			runSpending();
			await spawn(tools, "tc-2");
			const empty = await completedPayload(pi);
			expect(empty.usage).toBeUndefined();
			expect(empty.tokens).toBeUndefined();

			pi.events.emit.mockClear();
			runSpending({ input: 100, output: 50, cacheWrite: 0, cost: 0 });
			await spawn(tools, "tc-3");
			const unpriced = (await completedPayload(pi)).usage;
			expect(unpriced.totalTokens).toBe(150);
			expect(unpriced.cost.total).toBe(0);
		});
	});

	describe("the per-message `subagents:usage` event", () => {
		it("emits metadata and usage regardless of reportUsage, and skips zero-spend messages", async () => {
			const { pi, tools } = boot({ reportUsage: false, showCost: false });
			runSpending(FULL_SPEND);
			await spawn(tools, "tc-1", { thinking: "low" });
			const events = usageEvents(pi);
			expect(events).toHaveLength(1);
			expect(events[0]).toMatchObject({ type: "worker", description: "spend", thinking: "low", depth: 1, usage: FULL_USAGE });
			expect(typeof events[0].id).toBe("string");
			expect(events[0]).not.toHaveProperty("parentAgentId");
			expect(events[0]).not.toHaveProperty("workflowId");

			pi.events.emit.mockClear();
			runSpending({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 });
			await spawn(tools, "tc-2");
			expect(usageEvents(pi)).toHaveLength(0);
		});

		it("carries requestedThinking only when the session clamped the requested level", async () => {
			const { pi, tools } = boot({});
			let spawned = false;
			vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
				if (spawned) {
					opts.onSessionCreated?.({
						dispose: vi.fn(),
						subscribe: vi.fn(() => () => {}),
						messages: [],
						model: { provider: "anthropic", id: "claude-haiku-4-5" },
						thinkingLevel: "low",
					});
				}
				opts.onAssistantUsage?.({ input: 10, output: 5, cacheWrite: 0, cost: 0.001 });
				if (!spawned) {
					spawned = true;
					const { manager, parentAgentId } = opts.nestedRuntime;
					const childId = manager.spawn(pi, ctx(), "worker", "sub", {
						description: "clamped",
						isBackground: false,
						parentAgentId,
						depth: 2,
						invocation: { thinking: "minimal" },
					});
					await manager.getRecord(childId).promise;
				}
				return doneRun();
			});

			await spawn(tools, "tc-1");
			const events = usageEvents(pi);
			expect(events.find((e: any) => e.description === "clamped")).toMatchObject({ thinking: "low", requestedThinking: "minimal" });
			expect(events.find((e: any) => e.description === "spend")).not.toHaveProperty("requestedThinking");
		});

		it("emits the last subagents:usage before subagents:disposed on shutdown", async () => {
			const { pi, tools, lifecycle } = boot({});
			let fake: any;
			vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
				fake = {
					dispose: vi.fn(() => opts.onAssistantUsage?.({ input: 10, output: 5, cacheWrite: 0, cost: 0.001 })),
					subscribe: vi.fn(() => () => {}),
					messages: [],
				};
				opts.onSessionCreated?.(fake);
				return new Promise(() => {});
			});

			await spawn(tools, "tc-1", { run_in_background: true });
			await lifecycle.get("session_shutdown")?.({}, ctx());

			const calls = pi.events.emit.mock.calls;
			const names = calls.map((c: any[]) => c[0]);
			const usageIdx = calls.findIndex((c: any[]) => c[0] === "subagents:usage" && c[1]?.usage?.cost?.total === 0.001);
			expect(fake.dispose).toHaveBeenCalledTimes(1);
			expect(usageIdx).toBeGreaterThan(-1);
			expect(usageIdx).toBeLessThan(names.lastIndexOf("subagents:disposed"));
			expect(names.at(-1)).toBe("subagents:disposed");
		});

		it("reports a nested child's message once under the child's own id", async () => {
			const { pi, tools } = boot({});
			mockNestedSpend(pi, 2);
			await spawn(tools, "tc-1");
			const events = usageEvents(pi);
			expect(events).toHaveLength(2);
			const parent = events.find((e: any) => e.description === "spend");
			expect(events.find((e: any) => e.description === "nested")).toMatchObject({ depth: 2, parentAgentId: parent.id });
			expect(events.reduce((sum: number, e: any) => sum + e.usage.cost.total, 0)).toBeCloseTo(0.02, 10);
		});
	});
});
