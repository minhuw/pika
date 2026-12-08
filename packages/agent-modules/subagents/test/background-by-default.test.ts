import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
}));

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { type BootedExtension, bootExtension, execAgent, mockResolvedRun, textOf } from "./helpers/suite-a-fixtures.js";

const SESSION_MODES_KEY = Symbol.for("pi-extensions.session-modes");
const g = globalThis as Record<symbol, unknown>;

describe("backgroundByDefault & swarm mode background default", () => {
	let booted: BootedExtension | undefined;

	afterEach(async () => {
		delete g[SESSION_MODES_KEY];
		await booted?.shutdown();
		booted = undefined;
		vi.clearAllMocks();
	});

	it.each([
		["inline by default", undefined, undefined, {}, true],
		["background when backgroundByDefault enabled", { backgroundByDefault: true }, undefined, {}, false],
		["inline when run_in_background=false", undefined, undefined, { run_in_background: false }, true],
		["background when swarm mode active on session s1", undefined, { s1: ["swarm"] }, {}, false],
		["inline when run_in_background=false in swarm mode", undefined, { s1: ["swarm"] }, { run_in_background: false }, true],
		["inline when swarm mode active only on another session", undefined, { s2: ["swarm"] }, {}, true],
	] as const)("%s", async (_label, settings, modes, params, expectInline) => {
		if (modes) {
			g[SESSION_MODES_KEY] = {
				modes: new Map(Object.entries(modes).map(([id, m]) => [id, new Set(m)])),
				listeners: new Set(),
			};
		}
		booted = bootExtension(subagentsExtension, { settings });
		mockResolvedRun(runAgent, { responseText: "THE-PAYLOAD" });

		const out = textOf(await execAgent(booted.tools, { prompt: "go", description: "d", subagent_type: "worker", ...params }, { id: "tc" }));
		if (expectInline) {
			expect(out).toContain("THE-PAYLOAD");
			expect(out).not.toContain("started in background");
		} else {
			expect(out).toContain("Agent ID:");
			expect(out).not.toContain("THE-PAYLOAD");
		}
	});

	it("starts a six-way fan-out concurrently instead of queueing the tail", async () => {
		booted = bootExtension(subagentsExtension);
		vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}) as any);
		const outs: string[] = [];
		for (let i = 0; i < 6; i++) {
			outs.push(
				textOf(
					await execAgent(booted.tools, { prompt: "go", description: "d", subagent_type: "worker", run_in_background: true }, { id: "tc" }),
				),
			);
		}
		expect(outs).toHaveLength(6);
		for (const out of outs) expect(out).not.toContain("queued");
	});
});
