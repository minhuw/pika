import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/workflow/runtime.js", async (o) => ({ ...(await o<object>()), runWorkflow: vi.fn() }));
vi.mock("../src/agent-runner.js", async (o) => ({ ...(await o<object>()), runAgent: vi.fn() }));

import { AgentManager } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import { getSubagentHost } from "../src/host-registry.js";
import subagentsExtension, { WORKFLOW_FILE_FLAG } from "../src/index.js";
import { runWorkflow } from "../src/workflow/runtime.js";
import * as b from "../test/helpers/boot-extension.js";

const script = 'export const meta = { name: "busy-test", description: "lease regression" }; return "done";';
type Run = { signal: AbortSignal; finish(s?: "completed" | "failed" | "killed"): void; fail(): void };
type Snap = { source: string; activities: { id: string; label: string }[] };
let env: b.Hermetic;
let activations: ReturnType<typeof b.makePi>[];
let runs: Run[];
let snapshots: Snap[];
const context = () => b.ctx({ mode: "print", isIdle: () => true });
const snap = () => snapshots.at(-1)!;
const busy = () => snap().activities.length !== 0;
const fire = (a: ReturnType<typeof b.makePi>, ev: string) => a.lifecycle.get(ev)?.({}, context());
const settle = async (fn: () => void) => (fn(), await b.flush());

beforeEach(() => {
	env = b.hermeticDir({ settings: { workflowsEnabled: true, schedulingEnabled: false, widgetMode: "off", fleetView: false } });
	[activations, snapshots, runs] = [[], [], []];
	vi.mocked(runWorkflow).mockImplementation(
		(opts) =>
			new Promise((res, rej) => {
				const finish = (status = "completed") => res({ status, meta: { name: "busy-test" }, agentCount: 0, replayedCount: 0 } as any);
				runs.push({ signal: opts.signal!, finish, fail: () => rej(new Error("startup failed")) });
			}),
	);
});
afterEach(async () => {
	for (const a of activations.reverse()) await fire(a, "session_shutdown");
	for (const r of runs) r.finish("killed");
	await b.flush();
	env.restore();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

function activate(flags = {}) {
	const a = b.makePi(flags);
	activations.push(a);
	a.pi.events.emit.mockImplementation((ch: string, v: any) => void (ch === "pi-extensions:activity" && snapshots.push(v)));
	a.pi.on.mockImplementation((ev: string, fn: (...args: any[]) => any) => {
		const prior = a.lifecycle.get(ev);
		a.lifecycle.set(ev, prior ? async (...args: any[]) => (await prior(...args), fn(...args)) : fn);
	});
	subagentsExtension(a.pi);
	return a;
}
async function boot(flags = {}) {
	const a = activate(flags);
	await fire(a, "session_start");
	return a;
}
const start = (a: ReturnType<typeof b.makePi>) =>
	a.tools.get("SubagentWorkflow").execute("wf", { script }, undefined, undefined, context());
const reqHandler = (a: ReturnType<typeof b.makePi>) =>
	a.pi.events.on.mock.calls.find(([ch]: [string]) => ch === "pi-extensions:activity-request")![1];
const startupFile = () => {
	const p = join(env.dir, "startup.js");
	writeFileSync(p, script);
	return p;
};

describe("workflow activity publication", () => {
	it.each(["completed", "failed", "killed"] as const)("holds a workflow-only headless run until %s", async (status) => {
		const a = await boot();
		expect(busy()).toBe(false);
		await start(a);
		expect([runs.length, busy()]).toEqual([1, true]);
		expect(runAgent).not.toHaveBeenCalled();
		await fire(a, "agent_settled");
		expect(snap().source).toBe("subagents");
		const exp = { label: "busy-test", kind: "workflow", state: "running", startedAt: expect.any(Number) };
		expect(snap().activities[0]).toMatchObject(exp);
		expect(busy()).toBe(true);
		await settle(() => runs[0].finish(status));
		expect(busy()).toBe(false);
	});

	it("publishes progress, releases on runtime rejection, and keeps concurrent workflows independent", async () => {
		const a = await boot();
		await start(a);
		const p1 = { type: "workflow_agent" as const, index: 0, label: "Inspect", state: "done" as const };
		const p2 = { type: "workflow_agent" as const, index: 1, label: "Implement", state: "start" as const };
		vi.mocked(runWorkflow).mock.calls.at(-1)![0].onProgress!([p1, p2]);
		expect(snap().activities[0]).toMatchObject({ label: "busy-test", kind: "workflow", progress: { completed: 1, total: 2 } });
		await settle(() => runs[0].fail());
		expect(busy()).toBe(false);
		await start(a);
		await start(a);
		const ids = snap().activities.map((r) => r.id);
		expect([ids.length, new Set(ids).size]).toEqual([2, 2]);
		await settle(() => runs[1].finish());
		expect(snap().activities.map((r) => r.id)).toEqual([ids[1]]);
		expect(busy()).toBe(true);
		await settle(() => runs[2].finish());
		expect(busy()).toBe(false);
	});

	it.each([false, true])("keeps the lease until both an agent and workflow finish (workflow first=%s)", async (wfFirst) => {
		const a = await boot();
		let finish!: (v: any) => void;
		vi.mocked(runAgent).mockImplementation(() => new Promise((r) => void (finish = r)));
		const p = { prompt: "work", description: "ordinary", subagent_type: "worker", run_in_background: true };
		await a.tools.get("Agent").execute("agent-call", p, undefined, undefined, context());
		await start(a);
		expect(busy()).toBe(true);
		const doneAgent = () => finish({ responseText: "done", aborted: false, steered: false });
		await settle(wfFirst ? () => runs[0].finish() : doneAgent);
		expect(busy()).toBe(true);
		await settle(wfFirst ? doneAgent : () => runs[0].finish());
		expect(busy()).toBe(false);
	});

	it("replays current activity and bounds large fleets with a counted overflow", async () => {
		const a = await boot();
		await start(a);
		const latest = snap();
		snapshots = [];
		const request = reqHandler(a);
		request({ consumer: "orca-bridge" });
		expect(snapshots).toEqual([latest]);
		await settle(() => runs[0].finish());
		const big = Array.from({ length: 140 }, (_, i) => ({ id: String(i), status: "running" }) as any);
		const list = vi.spyOn(AgentManager.prototype, "listAgents").mockReturnValue(big);
		request({});
		expect(snap().activities).toHaveLength(128);
		expect(snap().activities.at(-1)).toEqual({ id: "overflow", label: "13 more activities" });
		list.mockReturnValue([]);
		request({});
		expect(busy()).toBe(false);
	});

	it("claims startup workflow activity only after host owns session_start and isolates second activation", async () => {
		const a = activate({ [WORKFLOW_FILE_FLAG]: startupFile() });
		expect(snapshots).toHaveLength(0);
		expect(runWorkflow).not.toHaveBeenCalled();
		await fire(a, "session_start");
		const host = getSubagentHost();
		expect(host).toBeDefined();
		expect(busy()).toBe(true);
		const calls = snapshots.length;
		const child = await boot();
		await fire(child, "agent_settled");
		await fire(child, "session_shutdown");
		expect([getSubagentHost(), snapshots.length, busy()]).toEqual([host, calls, true]);
		await settle(() => runs[0].finish());
		expect(busy()).toBe(false);
	});

	it.each([false, true])("shutdown aborts and releases, with no late notifications (startup=%s)", async (startup) => {
		const a = await boot(startup ? { [WORKFLOW_FILE_FLAG]: startupFile() } : {});
		if (!startup) await start(a);
		expect(busy()).toBe(true);
		await fire(a, "session_shutdown");
		expect([runs[0].signal.aborted, busy(), getSubagentHost()]).toEqual([true, false, undefined]);
		const calls = snapshots.length;
		await settle(() => runs[0].finish("killed"));
		expect(snapshots).toHaveLength(calls);
		expect(a.pi.sendMessage).not.toHaveBeenCalled();
		expect(a.pi.appendEntry).not.toHaveBeenCalled();
	});

	it("keeps external-owned agents outside the lease and public resume/detach controls", async () => {
		const a = await boot();
		let finish!: (v: any) => void;
		vi.mocked(runAgent).mockImplementation(() => new Promise((r) => void (finish = r)));
		const spawn = vi.spyOn(AgentManager.prototype, "spawnAndWait");
		const base = { type: "worker", description: "owned", prompt: "work", isolated: true as const };
		const pending = getSubagentHost()!.spawnAndWait(a.pi, context(), { ...base, cwd: env.dir, metadata: { owner: "herder" } });
		await b.flush();
		const manager = spawn.mock.contexts[0] as AgentManager;
		const record = manager.listAgents()[0];
		expect([record.owner, busy(), manager.sendToBackground(record.id)]).toEqual(["herder", false, false]);
		for (const run_in_background of [false, true]) {
			const p = { prompt: "continue", description: "resume", subagent_type: "worker", resume: record.id, run_in_background };
			expect(b.textOf(await a.tools.get("Agent").execute("r", p, undefined, undefined, context()))).toContain("not found");
		}
		for (const name of ["get_subagent_result", "steer_subagent"]) {
			const res = await a.tools.get(name).execute("c", { agent_id: record.id, message: "steer" }, undefined, undefined, context());
			expect(b.textOf(res)).toContain("not found");
		}
		finish({ responseText: "done", aborted: false, steered: false });
		await pending;
	});
});
