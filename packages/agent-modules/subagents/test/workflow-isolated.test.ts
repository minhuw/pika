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
import { ctx, makeWorkflowRequest } from "./helpers/suite-b-fixtures.js";

describe("the workflow host forwards an agent's `isolated`", () => {
	let manager: AgentManager;

	beforeEach(() => {
		vi.mocked(runAgent).mockReset();
		vi.mocked(runAgent).mockResolvedValue({ responseText: "done", session: { dispose: vi.fn() } as any, aborted: false, steered: false });
		registerAgents(new Map());
		manager = new AgentManager();
	});

	it.each([
		["hermit", { name: "hermit", isolated: true }, true],
		["open", { name: "open", isolated: false }, false],
		["plain", { name: "plain" }, undefined],
	])("forwards isolated=%s for %s", async (agentType, def, expected) => {
		registerAgents(new Map([[agentType, def as any]]));
		await createWorkflowHost({ pi: {} as any, ctx: ctx({}), manager }).spawnAgent(makeWorkflowRequest({ label: "impl", agentType }));
		expect((vi.mocked(runAgent).mock.calls[0]?.[3] as unknown as Record<string, unknown> | undefined)?.isolated).toBe(expected);
	});
});
