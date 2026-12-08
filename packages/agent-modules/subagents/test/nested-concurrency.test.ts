import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { createNestedSubagentTools } from "../src/nested-tools.js";

vi.mock("../src/agent-runner.js", async (o) => ({ ...(await o<object>()), runAgent: vi.fn(), resumeAgent: vi.fn() }));
vi.mock("../src/worktree.js", () => {
	const m = { createWorktree: vi.fn(), cleanupWorktree: vi.fn(() => ({ hasChanges: false })), pruneWorktrees: vi.fn() };
	return { ...m, isWorktreeIsolationEnabled: vi.fn(() => true) };
});

import { runAgent } from "../src/agent-runner.js";
import * as fx from "./helpers/suite-b-fixtures.js";

const mockPi = {} as any;
const mockCtx = { cwd: "/tmp" } as any;
const LIMIT_MSG = /Concurrent nested subagent limit reached\. You can run 2 nested subagents at once\. Do not retry\./;

function controllableRuns() {
	const resolvers = new Map<string, () => void>();
	vi.mocked(runAgent).mockClear();
	const ok = (p: string) => ({ responseText: `${p}-result`, session: { dispose: vi.fn() }, aborted: false, steered: false });
	vi.mocked(runAgent).mockImplementation((_c: any, _t: any, p: any) => new Promise<any>((r) => void resolvers.set(p, () => r(ok(p)))));
	return resolvers;
}
const top = (m: AgentManager, p: string) => m.spawn(mockPi, mockCtx, "worker", p, { description: p, isBackground: true });
const nested = (m: AgentManager, p: string, opts: any = {}) =>
	m.spawn(mockPi, mockCtx, "worker", p, { description: p, isBackground: true, parentAgentId: "parent", depth: 2, ...opts });

describe("maxConcurrentNested", () => {
	let manager: AgentManager;
	const setup = (limit = 2) => {
		const runs = controllableRuns();
		manager = new AgentManager(undefined, 10);
		manager.setMaxConcurrentNested(limit);
		return runs;
	};
	afterEach(() => void manager?.dispose());

	it("defaults to 10 and allows unlimited spawns at 0", () => {
		manager = new AgentManager();
		expect(manager.getMaxConcurrentNested()).toBe(10);
		manager.dispose();
		setup(0);
		for (const p of ["child-1", "child-2", "child-3"]) nested(manager, p);
		expect(() => nested(manager, "child-4")).not.toThrow();
	});

	it("caps running nested children, creates no record on refusal, and admits again after settle", async () => {
		const runs = setup();
		nested(manager, "child-1");
		nested(manager, "child-2");
		await fx.sleep(0);
		expect(() => nested(manager, "child-3")).toThrow(LIMIT_MSG);
		expect(
			manager
				.listAgents()
				.map((a) => a.description)
				.sort(),
		).toEqual(["child-1", "child-2"]);
		runs.get("child-1")?.();
		await fx.sleep(0);
		expect(() => nested(manager, "child-3")).not.toThrow();
	});

	it("exempts top-level and workflow agents in both directions", () => {
		setup();
		for (const p of ["a", "b", "c"]) top(manager, p);
		for (const p of ["wf-1", "wf-2", "wf-3"]) nested(manager, p, { workflowId: "wf" });
		expect(() => nested(manager, "child-1")).not.toThrow();
		expect(() => nested(manager, "child-2")).not.toThrow();
		expect(manager.getRecord(top(manager, "d"))?.status).toBe("running");
		expect(() => nested(manager, "wf-4", { workflowId: "wf" })).not.toThrow();
	});

	it.each([false, true])(
		"reaches the parent as a tool error from the nested Agent tool (run_in_background: %s)",
		async (run_in_background) => {
			setup();
			nested(manager, "child-1");
			nested(manager, "child-2");
			const base = { manager, pi: mockPi, parentAgentId: "parent", depth: 1, maxSubagentDepth: 3 };
			const [agent] = createNestedSubagentTools({ ...base, allowedSubagents: "all", configCwd: "/tmp" });
			const params = { subagent_type: "worker", description: "child-3", prompt: "child-3", run_in_background };
			const c = { cwd: "/tmp", model: undefined, modelRegistry: fx.makeModelRegistry([]) };
			const result = await (agent as any).execute("call-1", params, undefined, undefined, c);
			expect(result.isError).toBe(true);
			expect(fx.textOf(result)).toMatch(LIMIT_MSG);
			expect(manager.listAgents()).toHaveLength(2);
		},
	);
});
