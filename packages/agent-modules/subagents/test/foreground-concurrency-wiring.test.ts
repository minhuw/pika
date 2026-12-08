import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
	resumeAgent: vi.fn(),
}));

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { type BootedExtension, bootExtension, execAgent, flush, setupControllableRuns, textOf } from "./helpers/suite-a-fixtures.js";

let activeBoot: BootedExtension | undefined;

beforeEach(() => {
	vi.mocked(runAgent).mockReset();
});

afterEach(async () => {
	await activeBoot?.shutdown();
	activeBoot = undefined;
});

function boot(settings: Record<string, unknown> = {}) {
	activeBoot = bootExtension(subagentsExtension, {
		settings: { outputTranscript: false, maxConcurrentForeground: 1, ...settings },
	});
	const runs = setupControllableRuns(runAgent, { suffix: "-RESULT", onSessionCreated: true });
	const callFg = (prompt: string, opts: { signal?: AbortSignal; onUpdate?: (u: any) => void } = {}) =>
		execAgent(
			activeBoot!.tools,
			{ prompt, description: prompt, subagent_type: "worker", run_in_background: false },
			{ id: `tc-${prompt}`, ...opts },
		);
	return { ...activeBoot, ...runs, callFg };
}

describe("maxConcurrentForeground, through the Agent tool", () => {
	it("serializes blocking calls one at a time, shows/clears queued status, and returns each result", async () => {
		const { settle, callFg } = boot();
		const [firstUpdates, secondUpdates]: [any[], any[]] = [[], []];
		const first = callFg("alpha", { onUpdate: (u) => firstUpdates.push(u) });
		const second = callFg("beta", { onUpdate: (u) => secondUpdates.push(u) });
		await flush();

		expect(runAgent).toHaveBeenCalledTimes(1);
		expect(secondUpdates.map((u) => u.details?.activity).some((a: string) => a?.includes("waiting for a foreground slot"))).toBe(true);
		expect(secondUpdates.at(-1)?.details?.status).toBe("running");
		expect(firstUpdates.every((u) => !u.details?.activity?.includes("queued"))).toBe(true);

		settle("alpha");
		expect(textOf(await first)).toContain("alpha-RESULT");
		await flush();
		expect(runAgent).toHaveBeenCalledTimes(2);
		expect(secondUpdates.at(-1)?.details?.activity).not.toContain("waiting for a foreground slot");

		settle("beta");
		expect(textOf(await second)).toContain("beta-RESULT");
	});

	it("resolves a queued call as STOPPED when interrupted without resurrecting it", async () => {
		const { settle, callFg } = boot();
		const controller = new AbortController();
		const first = callFg("alpha");
		const second = callFg("beta", { signal: controller.signal });
		await flush();

		controller.abort();
		const result = await second;
		expect(textOf(result)).toContain("STOPPED BY THE USER");
		expect(result.isError).toBeFalsy();

		settle("alpha");
		await first;
		await flush();
		expect(runAgent).toHaveBeenCalledTimes(1);
	});

	it("leaves blocking calls unbounded when maxConcurrentForeground is 0", async () => {
		const { settle, callFg } = boot({ maxConcurrentForeground: 0 });
		const calls = ["a", "b", "c"].map((p) => callFg(p));
		await flush();
		expect(runAgent).toHaveBeenCalledTimes(3);
		for (const p of ["a", "b", "c"]) settle(p);
		await Promise.all(calls);
	});
});
