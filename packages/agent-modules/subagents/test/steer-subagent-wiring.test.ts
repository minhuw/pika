import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
	return { ...actual, runAgent: vi.fn(), steerAgent: vi.fn() };
});

import { runAgent, steerAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { ctx, fakeSession, flush, makePi, textOf } from "./helpers/suite-b-fixtures.js";

let shutdown: (() => Promise<void>) | undefined;

beforeEach(() => {
	vi.mocked(steerAgent).mockReset();
	vi.mocked(runAgent).mockReset();
});
afterEach(async () => {
	await shutdown?.();
	shutdown = undefined;
});

async function bootAndSpawn(session?: any) {
	const { pi, tools, lifecycle } = makePi();
	subagentsExtension(pi);
	shutdown = async () => lifecycle.get("session_shutdown")?.();

	let onSession: ((s: any) => void) | undefined;
	vi.mocked(runAgent).mockImplementation(
		(_c: any, _t: any, _p: any, opts: any) =>
			new Promise(() => {
				onSession = (s: any) => opts.onSessionCreated?.(s);
			}) as any,
	);
	const spawnArgs = { prompt: "go", description: "steer wiring agent", subagent_type: "worker", run_in_background: true };
	const id = /Agent ID: (\S+)/.exec(textOf(await tools.get("Agent").execute("tc-spawn", spawnArgs, undefined, undefined, ctx())))![1];
	await flush();
	if (session) {
		onSession?.(session);
		await flush();
	}
	const steer = (message: string) =>
		tools.get("steer_subagent").execute("tc-steer", { agent_id: id, message }, undefined, undefined, ctx());
	return { pi, id, steer, create: (s: any) => onSession?.(s) };
}

describe("steer_subagent before the session exists", () => {
	it("queues steers without calling steerAgent and flushes them in order when the session arrives", async () => {
		const { pi, id, steer, create } = await bootAndSpawn();
		expect(textOf(await steer("first"))).toContain("queued");
		expect(pi.events.emit).toHaveBeenCalledWith("subagents:steered", { id, message: "first" });
		await steer("second");
		expect(steerAgent).not.toHaveBeenCalled();

		const sessionSteer = vi.fn().mockResolvedValue(undefined);
		create(fakeSession({ steer: sessionSteer }));
		await flush();
		expect(sessionSteer.mock.calls.map((c) => c[0])).toEqual(["first", "second"]);
	});
});

describe("steer_subagent once the session exists", () => {
	it("reports failure and emits no event when steerAgent throws", async () => {
		const { pi, steer } = await bootAndSpawn(fakeSession());
		vi.mocked(steerAgent).mockRejectedValueOnce(new Error("session closed"));
		const out = textOf(await steer("too late"));
		expect(out).toContain("Failed to steer agent");
		expect(out).toContain("session closed");
		expect(pi.events.emit).not.toHaveBeenCalledWith("subagents:steered", expect.objectContaining({ message: "too late" }));
	});

	it("delivers through steerAgent and announces the steer on success", async () => {
		const { pi, id, steer } = await bootAndSpawn(fakeSession());
		vi.mocked(steerAgent).mockResolvedValueOnce(undefined as any);
		const out = textOf(await steer("refocus"));
		expect(steerAgent).toHaveBeenCalledWith(expect.anything(), "refocus");
		expect(out).toContain("Steering message sent");
		expect(pi.events.emit).toHaveBeenCalledWith("subagents:steered", { id, message: "refocus" });
	});
});
