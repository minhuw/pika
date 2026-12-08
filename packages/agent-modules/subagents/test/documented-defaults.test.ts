import { beforeEach, describe, expect, it, vi } from "vitest";

const HEAVY_REIMPORT_MS = 60_000;

describe("documented defaults (README:441)", () => {
	beforeEach(() => {
		vi.resetModules();
	});

	it(
		"agent-runner defaults: graceTurns=5 and defaultMaxTurns=undefined",
		async () => {
			const { getGraceTurns, getDefaultMaxTurns } = await import("../src/agent-runner.js");
			expect(getGraceTurns()).toBe(5);
			expect(getDefaultMaxTurns()).toBeUndefined();
		},
		HEAVY_REIMPORT_MS,
	);

	it("nested depth, concurrency pools, invocation fallback, and model scope defaults match docs", async () => {
		const { getMaxSubagentDepth } = await import("../src/nested-tools.js");
		expect(getMaxSubagentDepth()).toBe(2);

		const { AgentManager } = await import("../src/agent-manager.js");
		const manager = new AgentManager();
		try {
			expect(manager.getMaxConcurrent()).toBe(10);
			expect(manager.getMaxConcurrentForeground()).toBe(0);
		} finally {
			manager.dispose();
		}

		const { resolveAgentInvocationConfig } = await import("../src/invocation-config.js");
		expect(resolveAgentInvocationConfig(undefined, {}).runInBackground).toBe(false);
		expect(resolveAgentInvocationConfig(undefined, {}, { defaultRunInBackground: true }).runInBackground).toBe(true);
		expect(resolveAgentInvocationConfig(undefined, {}, { defaultRunInBackground: false }).runInBackground).toBe(false);
		expect(resolveAgentInvocationConfig(undefined, { run_in_background: false }, { defaultRunInBackground: true }).runInBackground).toBe(
			false,
		);
		expect(resolveAgentInvocationConfig(undefined, { run_in_background: true }, { defaultRunInBackground: false }).runInBackground).toBe(
			true,
		);

		const { isScopeModelsEnabled } = await import("../src/model-scope.js");
		expect(isScopeModelsEnabled()).toBe(false);
	});
});
