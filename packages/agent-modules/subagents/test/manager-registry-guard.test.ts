import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAgentConfig, registerAgents } from "../src/agent-types.js";
import { getSubagentHost } from "../src/host-registry.js";
import subagentsExtension from "../src/index.js";

vi.mock("../src/agent-runner.js", async (o) => ({ ...(await o<object>()), runAgent: vi.fn() }));

import { runAgent } from "../src/agent-runner.js";
import * as fx from "./helpers/suite-b-fixtures.js";

let env: fx.Hermetic;
let activations: ReturnType<typeof fx.makePi>[];

beforeEach(() => {
	env = fx.hermeticDir({ settings: { schedulingEnabled: false } });
	activations = [];
	fx.clearSubagentGlobals();
	vi.mocked(runAgent).mockResolvedValue({ responseText: "done", session: { dispose: vi.fn() } as any, aborted: false, steered: false });
});
afterEach(async () => {
	for (const a of activations.reverse()) await a.lifecycle.get("session_shutdown")?.({}, fx.ctx());
	fx.clearSubagentGlobals();
	env.restore();
	vi.clearAllMocks();
});

async function boot() {
	const a = fx.makePi();
	activations.push(a);
	subagentsExtension(a.pi);
	await a.lifecycle.get("session_start")?.({ reason: "startup" }, fx.ctx());
	return a;
}
const request = () => ({ type: "worker", prompt: "go", description: "host test", isolated: true as const, cwd: env.dir });

describe("local host registry lifecycle", () => {
	it("registers only after session_start; a child cannot replace or release the root", async () => {
		const root = fx.makePi();
		activations.push(root);
		subagentsExtension(root.pi);
		expect(getSubagentHost()).toBeUndefined();
		await root.lifecycle.get("session_start")?.({ reason: "startup" }, fx.ctx());
		const host = getSubagentHost();
		expect(host).toBeDefined();
		expect((globalThis as any)[Symbol.for("pi-subagents:manager")]).toBeUndefined();
		const child = await boot();
		expect(getSubagentHost()).toBe(host);
		await child.lifecycle.get("session_shutdown")?.({}, fx.ctx());
		expect(getSubagentHost()).toBe(host);
		await root.lifecycle.get("session_shutdown")?.({}, fx.ctx());
		expect(getSubagentHost()).toBeUndefined();
	});

	it("exposes local fleet without mutation capabilities and rejects invalid/unisolated requests", async () => {
		const root = await boot();
		const host = getSubagentHost()!;
		const roTools = ["read", "bash", "grep", "find", "ls"];
		expect(host.describeTypes().map((t) => t.name)).toEqual(["recon", "worker", "analyst"]);
		expect(host.resolveType("RECON")).toMatchObject({ name: "recon", displayName: "Recon", readOnly: true, builtinToolNames: roTools });
		expect(host.resolveType("worker")).toMatchObject({ readOnly: false });
		expect(host.resolveType("analyst")).toMatchObject({
			name: "analyst",
			displayName: "Analyst",
			readOnly: true,
			builtinToolNames: roTools,
		});
		expect([host.resolveType("reviewer"), host.resolveType("council-melchior")]).toEqual([undefined, undefined]);
		for (const cap of ["spawn", "abort", "steer", "getRecord"]) expect(host).not.toHaveProperty(cap);

		await expect(host.spawnAndWait(root.pi, fx.ctx(), { ...request(), type: "missing" })).rejects.toThrow("Unknown or disabled");
		await expect(host.spawnAndWait(root.pi, fx.ctx(), { ...request(), isolated: false } as any)).rejects.toThrow("isolated: true");
		registerAgents(new Map([["unisolated", { ...getAgentConfig("worker")!, name: "unisolated", isolated: false }]]));
		const uniso = host.spawnAndWait(root.pi, fx.ctx(), { ...request(), type: "unisolated" });
		await expect(uniso).rejects.toThrow("cannot satisfy the host's mandatory isolation");
		expect(runAgent).not.toHaveBeenCalled();
	});

	it.each([
		{ parentAgentId: "forged", depth: 99, rootSessionId: "forged" },
		{ configCwd: "/forged", outputDir: "/forged" },
		{ sessionFile: "/forged/session.jsonl" },
		{ reclaimHandle: "stolen" },
	])("does not forward forged internal capabilities: %j", async (forged) => {
		const root = await boot();
		await getSubagentHost()!.spawnAndWait(root.pi, fx.ctx(), { ...request(), ...forged } as any);
		const options = vi.mocked(runAgent).mock.calls.at(-1)![3];
		for (const [k, v] of Object.entries(forged)) expect((options as any)[k]).not.toBe(v);
		expect(options).toMatchObject({ isolated: true, inheritContext: false });
	});
});
