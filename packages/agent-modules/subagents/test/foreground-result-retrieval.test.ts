import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
}));

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { type BootedExtension, bootExtension, ctx, execAgent, makePi, mockResolvedRun, textOf } from "./helpers/suite-a-fixtures.js";

describe("issue #174: foreground agent that hits max_turns", () => {
	let booted: BootedExtension;

	beforeEach(() => {
		booted = bootExtension(subagentsExtension, { settings: { schedulingEnabled: false } });
	});

	afterEach(async () => {
		await booted.shutdown();
		vi.restoreAllMocks();
	});

	async function runForegroundSteeredAgent(tools: Map<string, any>) {
		mockResolvedRun(runAgent, { responseText: "THE-RESULT-PAYLOAD", steered: true });
		const res = await execAgent(
			tools,
			{
				prompt: "Perform a very thorough read-only codebase exploration.",
				description: "Locate organization-scope changes",
				subagent_type: "recon",
				max_turns: 20,
				run_in_background: false,
			},
			{ id: "tc-fg" },
		);
		const id = (res as any).details?.agentId as string | undefined;
		expect(id, "foreground spawn should have produced a record id in details").toBeTruthy();
		return { res, id: id as string };
	}

	const readResult = (tools: Map<string, any>, agent_id: string) =>
		tools.get("get_subagent_result").execute("tc-read", { agent_id }, undefined, undefined, ctx());

	it("keeps the record readable by its real id while hiding the id from model content and rejecting bogus ids", async () => {
		const { res, id } = await runForegroundSteeredAgent(booted.tools);
		expect(textOf(res)).toContain("wrapped up at the turn limit");
		expect(textOf(res)).not.toContain(id);
		expect(textOf(res)).not.toMatch(/Agent ID:/);

		const out = textOf(await readResult(booted.tools, id));
		expect(out).not.toContain("Agent not found");
		expect(out).toContain("THE-RESULT-PAYLOAD");

		expect(textOf(await readResult(booted.tools, "3f1320a7-74ec-422"))).toContain("Agent not found");
	});

	it("survives a separate child activation lifecycle, but IS evicted on session_before_switch", async () => {
		await booted.lifecycle.get("session_start")?.({}, ctx());
		const { id } = await runForegroundSteeredAgent(booted.tools);

		const child = makePi();
		subagentsExtension(child.pi);
		await child.lifecycle.get("session_start")?.({}, ctx());
		await child.lifecycle.get("session_shutdown")?.({}, ctx());

		const afterChild = textOf(await readResult(booted.tools, id));
		expect(afterChild).not.toContain("Agent not found");
		expect(afterChild).toContain("THE-RESULT-PAYLOAD");

		await booted.lifecycle.get("session_before_switch")?.();
		expect(textOf(await readResult(booted.tools, id))).toContain("Agent not found");
	});
});
