import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSubagentHost } from "../src/host-registry.js";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
}));

import { runAgent } from "../src/agent-runner.js";
import { getAllTypes, getAvailableTypes, NO_FALLBACK, registerAgents, setFallbackSubagent } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import { type BootedExtension, bootExtension, ctx, execAgent, mockResolvedRun, textOf } from "./helpers/suite-a-fixtures.js";

const AGENT_FILES = {
	scout: "---\ndescription: Scout\ntools: read\n---\nScout.\n",
	retired: "---\ndescription: Retired\ntools: read\nenabled: false\n---\nRetired.\n",
};

describe("fallbackSubagent gates dispatch through the real Agent tool", () => {
	let booted: BootedExtension;
	const testCtx = () => ctx({ cwd: booted.hermetic!.dir });

	beforeEach(() => {
		booted = bootExtension(subagentsExtension, { agentFiles: AGENT_FILES });
		vi.mocked(runAgent).mockReset();
	});

	afterEach(async () => {
		setFallbackSubagent(undefined);
		await booted.shutdown();
		registerAgents(new Map());
	});

	it.each([false, true])("refuses an unknown type without spawning (run_in_background: %s)", async (background) => {
		setFallbackSubagent(NO_FALLBACK);
		const result = await execAgent(
			booted.tools,
			{ prompt: "do it", description: "typo dispatch", subagent_type: "definitely-missing", run_in_background: background },
			{ context: testCtx() },
		);
		expect(textOf(result)).toContain('Unknown or disabled agent type: "definitely-missing"');
		expect(textOf(result)).toContain("scout");
		expect(runAgent).not.toHaveBeenCalled();
	});

	it("falls back to worker with a note on both foreground and background when unset", async () => {
		mockResolvedRun(runAgent);
		const fg = await execAgent(
			booted.tools,
			{ prompt: "do it", description: "typo dispatch", subagent_type: "definitely-missing" },
			{ id: "tc-2", context: testCtx() },
		);
		expect(textOf(fg)).toContain('Note: Unknown agent type "definitely-missing"');
		expect(runAgent).toHaveBeenCalledWith(expect.anything(), "worker", "do it", expect.anything());

		vi.mocked(runAgent).mockReturnValue(new Promise(() => {}) as any);
		const bg = await execAgent(
			booted.tools,
			{ prompt: "do it", description: "typo dispatch", subagent_type: "definitely-missing", run_in_background: true },
			{ id: "tc-3", context: testCtx() },
		);
		expect(textOf(bg)).toContain('Note: Unknown agent type "definitely-missing"');
		expect(textOf(bg)).toContain("started in background");
	});

	it("refuses a disabled type and rejects cross-extension host spawns under NO_FALLBACK", async () => {
		setFallbackSubagent(NO_FALLBACK);
		expect(getAllTypes()).toContain("retired");
		expect(getAvailableTypes()).not.toContain("retired");

		const result = await execAgent(
			booted.tools,
			{ prompt: "do it", description: "disabled dispatch", subagent_type: "retired" },
			{ id: "tc-4", context: testCtx() },
		);
		expect(textOf(result)).toContain("Unknown or disabled agent type");
		expect(runAgent).not.toHaveBeenCalled();

		await booted.lifecycle.get("session_start")?.({ reason: "startup" }, testCtx());
		await expect(
			getSubagentHost()!.spawnAndWait(booted.pi, testCtx(), {
				type: "definitely-missing",
				prompt: "do it",
				description: "host",
				isolated: true,
				cwd: booted.hermetic!.dir,
			}),
		).rejects.toThrow(/Unknown or disabled agent type/);
		expect(runAgent).not.toHaveBeenCalled();
	});

	it("never persists a blank type into a scheduled job and never blocks resume", async () => {
		await booted.lifecycle.get("session_start")({}, testCtx());
		const scheduled = await execAgent(
			booted.tools,
			{ prompt: "later", description: "blank type", subagent_type: "   ", schedule: "+1h" },
			{ id: "tc-5", context: testCtx() },
		);
		expect(textOf(scheduled)).toContain("Scheduled");
		const storeDir = join(booted.hermetic!.dir, ".pi", "subagent-schedules");
		const jobs = readdirSync(storeDir)
			.filter((f) => f.endsWith(".json"))
			.flatMap((f) => JSON.parse(readFileSync(join(storeDir, f), "utf-8")).jobs ?? []);
		expect(jobs).toHaveLength(1);
		expect(jobs[0].subagent_type).toBe("worker");

		mockResolvedRun(runAgent, { responseText: "first" });
		const spawned = await execAgent(
			booted.tools,
			{ prompt: "start", description: "live agent", subagent_type: "scout", run_in_background: false },
			{ id: "tc-6", context: testCtx() },
		);
		const id = /Agent ID: (\S+)/.exec(textOf(spawned))?.[1] ?? (spawned as any).details?.agentId;
		expect(id).toBeTruthy();

		setFallbackSubagent(NO_FALLBACK);
		const resumed = await execAgent(
			booted.tools,
			{ resume: id, prompt: "keep going", description: "resume", subagent_type: "deleted-since" },
			{ id: "tc-7", context: testCtx() },
		);
		expect(textOf(resumed)).not.toContain("Unknown or disabled agent type");
	});
});
