import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
}));

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import {
	agentIdOf,
	type BootedExtension,
	bootExtension,
	ctx,
	execAgent,
	flush,
	mockResolvedRun,
	textOf,
} from "./helpers/suite-a-fixtures.js";

describe("issue #108: unread completed background agents survive session events", () => {
	let booted: BootedExtension;

	beforeEach(() => {
		booted = bootExtension(subagentsExtension, { settings: { schedulingEnabled: false } });
	});

	afterEach(async () => {
		await booted.shutdown();
		vi.restoreAllMocks();
	});

	async function spawnCompletedBackgroundAgent(): Promise<string> {
		mockResolvedRun(runAgent, { responseText: "THE-RESULT-PAYLOAD" });
		const spawn = await execAgent(
			booted.tools,
			{ prompt: "go", description: "Review monero_en.rs in depth", subagent_type: "worker", run_in_background: true },
			{ id: "tc-spawn" },
		);
		const id = agentIdOf(spawn);
		await flush();
		return id;
	}

	const readResult = (agent_id: string, id = "tc-read") =>
		booted.tools.get("get_subagent_result").execute(id, { agent_id }, undefined, undefined, ctx());

	it.each(["session_before_switch", "session_start"] as const)("%s does NOT wipe an unread result", async (event) => {
		const id = await spawnCompletedBackgroundAgent();
		await booted.lifecycle.get(event)?.({}, ctx());
		const out = textOf(await readResult(id));
		expect(out).not.toContain("Agent not found");
		expect(out).toContain("THE-RESULT-PAYLOAD");
	});

	it("once read, session_before_switch DOES evict the consumed result", async () => {
		const id = await spawnCompletedBackgroundAgent();
		expect(textOf(await readResult(id, "tc-read1"))).toContain("THE-RESULT-PAYLOAD");
		await booted.lifecycle.get("session_before_switch")?.();
		expect(textOf(await readResult(id, "tc-read2"))).toContain("Agent not found");
	});
});
