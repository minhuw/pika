import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
	resumeAgent: vi.fn(),
}));

vi.mock("../src/worktree.js", () => ({
	createWorktree: vi.fn(),
	cleanupWorktree: vi.fn(async () => ({ hasChanges: false })),
	pruneWorktrees: vi.fn(async () => {}),
	isWorktreeIsolationEnabled: vi.fn(() => false),
}));

import { AgentManager } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { createWorkflowHost } from "../src/workflow/host.js";
import { ctx, makeModelRegistry, makeWorkflowRequest } from "./helpers/suite-b-fixtures.js";

const pi = {} as any;
const spawnRequest = (overrides = {}) => makeWorkflowRequest({ label: "impl", ...overrides });

function configCollector(into: Record<string, unknown>[]) {
	return (info: Record<string, unknown>) => {
		const { recordId: _recordId, ...rest } = info;
		if (Object.keys(rest).length > 0) into.push(rest);
	};
}

function childSessionReports(session: { model?: unknown; thinkingLevel?: string }) {
	vi.mocked(runAgent).mockImplementation(async (_ctx: any, _type: any, _prompt: any, opts: any) => {
		opts.onSessionCreated?.({ dispose: vi.fn(), ...session } as any);
		return { responseText: "done", session: { dispose: vi.fn() } as any, aborted: false, steered: false };
	});
}

describe("the workflow host reports a child's effective configuration", () => {
	let manager: AgentManager;
	const haiku = { provider: "anthropic", id: "claude-haiku-4-5", name: "Haiku 4.5" };
	const opus = { provider: "anthropic", id: "claude-opus-4-6", name: "Opus 4.6" };

	beforeEach(() => {
		vi.mocked(runAgent).mockReset();
		registerAgents(new Map());
		manager = new AgentManager();
	});

	it("reports configured, inherited, clamped-thinking, and authoritative-over-parent models", async () => {
		childSessionReports({ model: haiku });
		registerAgents(new Map([["pinned", { name: "pinned", model: "haiku" } as any]]));
		const r1: Record<string, unknown>[] = [];
		await createWorkflowHost({
			pi,
			ctx: ctx({ modelRegistry: { find: vi.fn(() => haiku), getAvailable: vi.fn(() => [haiku]) } }),
			manager,
		}).spawnAgent(spawnRequest({ agentType: "pinned", onResolved: configCollector(r1) }));
		expect(r1).toHaveLength(1);
		expect(r1[0]).toMatchObject({ modelId: "anthropic/claude-haiku-4-5", modelName: "haiku 4.5" });

		childSessionReports({ model: { provider: "anthropic", id: "claude-sonnet-4-6" } });
		const r2: Record<string, unknown>[] = [];
		await createWorkflowHost({ pi, ctx: ctx({}), manager }).spawnAgent(spawnRequest({ onResolved: configCollector(r2) }));
		expect(r2[0]?.modelId).toBe("anthropic/claude-sonnet-4-6");

		childSessionReports({ model: haiku, thinkingLevel: "low" });
		const r3: Record<string, unknown>[] = [];
		await createWorkflowHost({ pi, ctx: ctx({}), manager }).spawnAgent(spawnRequest({ effort: "max", onResolved: configCollector(r3) }));
		expect(r3[0]).toMatchObject({ thinking: "low", requestedThinking: "max" });

		const r4: Record<string, unknown>[] = [];
		await createWorkflowHost({ pi, ctx: ctx({}), manager }).spawnAgent(spawnRequest({ effort: "low", onResolved: configCollector(r4) }));
		expect(r4[0]?.requestedThinking).toBeUndefined();

		vi.mocked(runAgent).mockClear();
		registerAgents(new Map([["pinned", { name: "pinned", model: "anthropic/claude-haiku-4-5" } as any]]));
		childSessionReports({ model: haiku });
		const r5: Record<string, unknown>[] = [];
		await createWorkflowHost({ pi, ctx: ctx({ model: opus, modelRegistry: makeModelRegistry([haiku, opus]) }), manager }).spawnAgent(
			spawnRequest({ agentType: "pinned", onResolved: configCollector(r5) }),
		);
		expect(vi.mocked(runAgent).mock.calls[0]?.[3]?.model).toBe(haiku);
		expect(r5[0]?.requestedModel).toBeUndefined();
	});

	it("omits config reports when session reports no model, while still reporting recordId upfront", async () => {
		childSessionReports({});
		const configOnly: Record<string, unknown>[] = [];
		await createWorkflowHost({ pi, ctx: ctx({}), manager }).spawnAgent(spawnRequest({ onResolved: configCollector(configOnly) }));
		expect(configOnly).toEqual([]);

		const raw: { recordId?: string }[] = [];
		await createWorkflowHost({ pi, ctx: ctx({}), manager }).spawnAgent(
			spawnRequest({ onResolved: (info: { recordId?: string }) => raw.push(info) }),
		);
		expect(raw).toHaveLength(1);
		const recordId = raw[0]?.recordId;
		expect(recordId).toBeTruthy();
		expect(recordId).not.toBe("wf-agent-0");
		expect(manager.getRecord(recordId!)).toBeDefined();
	});
});
