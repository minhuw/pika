import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
}));

import { runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import { type BootedExtension, bootExtension, ctx, execAgent, flush, makeRunResult, textOf } from "./helpers/suite-a-fixtures.js";

const COST = 0.0123;

function runSpending(cost: number) {
	vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
		opts.onAssistantUsage?.({ input: 1000, output: 200, cacheWrite: 0, cost });
		return makeRunResult();
	});
}

async function notificationText(pi: any): Promise<string> {
	for (let i = 0; i < 60 && pi.sendMessage.mock.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
	return pi.sendMessage.mock.calls.at(-1)?.[0]?.content ?? "";
}

describe("cost display", () => {
	let booted: BootedExtension | undefined;

	const boot = (settings: Record<string, unknown>) => {
		booted = bootExtension(subagentsExtension, { settings });
		return booted;
	};

	const spawn = (tools: Map<string, any>, run_in_background: boolean) =>
		execAgent(tools, { prompt: "go", description: "spend", subagent_type: "worker", run_in_background });

	beforeEach(() => {
		vi.mocked(runAgent).mockReset();
	});

	afterEach(async () => {
		await booted?.shutdown();
		booted = undefined;
		registerAgents(new Map());
	});

	it.each([
		["enabled & priced", true, COST, /1\.2k token, ~\$0\.0123/, true],
		["disabled", false, COST, undefined, false],
		["enabled & unpriced", true, 0, /1\.2k token/, false],
	] as const)("foreground result (%s)", async (_label, showCost, cost, pattern, hasDollar) => {
		const { tools } = boot({ showCost });
		runSpending(cost);
		const text = textOf(await spawn(tools, false));
		if (pattern) expect(text).toMatch(pattern);
		if (hasDollar) expect(text).toContain("~$0.0123");
		else expect(text).not.toContain("$");
	});

	it.each([
		["priced", COST, true],
		["unpriced", 0, false],
	] as const)("get_subagent_result (%s)", async (_label, cost, hasCost) => {
		const { tools } = boot({ showCost: true });
		runSpending(cost);
		await spawn(tools, false);
		await flush();
		const text = textOf(await tools.get("get_subagent_result").execute("tc-2", { agent_id: "worker" }, undefined, undefined, ctx()));
		if (hasCost) expect(text).toContain("Cost: ~$0.0123");
		else expect(text).not.toContain("Cost:");
	});

	it.each([
		["enabled & priced", true, COST, true],
		["disabled", false, COST, false],
		["enabled & unpriced", true, 0, false],
	] as const)("background completion notification (%s)", async (_label, showCost, cost, hasCost) => {
		const { pi, tools } = boot({ showCost, defaultJoinMode: "async" });
		runSpending(cost);
		await spawn(tools, true);
		const text = await notificationText(pi);
		if (hasCost) expect(text).toContain("<estimated_cost_usd>0.0123</estimated_cost_usd>");
		else {
			if (!showCost) expect(text).toContain("<total_tokens>");
			expect(text).not.toContain("estimated_cost_usd");
		}
	});
});
