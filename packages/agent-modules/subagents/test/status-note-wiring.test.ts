import { afterEach, describe, expect, it, vi } from "vitest";
import { getSubagentHost } from "../src/host-registry.js";

vi.mock("../src/agent-runner.js", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
	return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import {
	ctx as baseCtx,
	bindSessionStart,
	clearSubagentGlobals,
	deferred,
	dispatchingBus,
	makePi,
	sleep,
	textOf,
} from "./helpers/suite-b-fixtures.js";

const ctx = () => baseCtx({ cwd: "/tmp" });

function boot(useBus = false) {
	clearSubagentGlobals();
	const b = makePi();
	if (useBus) b.pi.events = dispatchingBus();
	subagentsExtension(b.pi);
	const exec = (tool: string, params: Record<string, unknown>, signal?: AbortSignal) =>
		b.tools.get(tool).execute("tc", params, signal, undefined, ctx());
	return { ...b, exec };
}

async function spawnNested(pi: any, parentAgentId?: string) {
	const { manager, parentAgentId: fallbackParent } = vi.mocked(runAgent).mock.calls[0][3].nestedRuntime!;
	pi.events.emit.mockClear();
	pi.appendEntry.mockClear();
	pi.sendMessage.mockClear();
	const id = manager.spawn(pi, ctx(), "worker", "nested", {
		description: "nested child",
		isBackground: true,
		parentAgentId: parentAgentId ?? fallbackParent,
		depth: 2,
		maxSubagentDepth: 2,
	});
	await sleep(0);
	return id;
}

afterEach(() => {
	clearSubagentGlobals();
	vi.restoreAllMocks();
});

describe("status note reaches the parent through the real handlers", () => {
	it("foreground turn-limit abort -> flags incomplete outcome without instructing re-spawn", async () => {
		vi.mocked(runAgent).mockResolvedValue({
			responseText: "partial work so far",
			session: { dispose: vi.fn() } as any,
			aborted: true,
			steered: false,
		});
		const { exec } = boot();
		const out = textOf(await exec("Agent", { prompt: "go", description: "d", subagent_type: "worker", run_in_background: false }));
		for (const s of [
			"aborted at the turn limit",
			"partial work so far",
			"everything the agent produced is above",
			"the task is unfinished",
		]) {
			expect(out).toContain(s);
		}
		for (const s of ["STOPPED BY THE USER", "re-spawn", "get_subagent_result"]) expect(out).not.toContain(s);
	});

	it("foreground user-stop -> flags STOPPED BY THE USER without instructing re-spawn or asking", async () => {
		const gate = deferred<any>();
		vi.mocked(runAgent).mockReturnValue(gate.promise as any);
		const { exec } = boot();
		const parent = new AbortController();
		const call = exec("Agent", { prompt: "go", description: "d", subagent_type: "worker", run_in_background: false }, parent.signal);
		await new Promise((r) => setImmediate(r));
		parent.abort();
		gate.resolve({ responseText: "partial work so far", session: { dispose: vi.fn() }, aborted: false, steered: false });

		const out = textOf(await call);
		for (const s of ["STOPPED BY THE USER", "everything the agent produced is above", "the task is unfinished"]) expect(out).toContain(s);
		for (const s of ["re-spawn", "ask before"]) expect(out).not.toContain(s);
	});

	it("hides nested records from top-level tools, registry, transcripts, and lifecycle", async () => {
		vi.mocked(runAgent).mockResolvedValue({
			responseText: "nested result",
			session: { dispose: vi.fn() } as any,
			aborted: false,
			steered: false,
		});
		const { pi, exec } = boot();
		const topId = (
			await exec("Agent", { subagent_type: "worker", prompt: "top", description: "top-level owner", run_in_background: false })
		).details.agentId;
		expect(topId).toBeTruthy();
		expect(getSubagentHost() ?? {}).not.toHaveProperty("getRecord");

		const id = await spawnNested(pi, topId);
		expect((globalThis as any)[Symbol.for("pi-subagents:manager")]).toBeUndefined();
		for (const [name, params] of [
			["get_subagent_result", { agent_id: id }],
			["steer_subagent", { agent_id: id, message: "stop" }],
			["Agent", { resume: id, prompt: "continue", description: "resume", subagent_type: "worker" }],
		] as const) {
			expect(textOf(await exec(name, params))).toContain("Agent not found");
		}
		for (const ch of ["subagents:started", "subagents:completed", "subagents:failed"]) {
			expect(pi.events.emit).not.toHaveBeenCalledWith(ch, expect.objectContaining({ id }));
		}
		expect(pi.appendEntry).not.toHaveBeenCalledWith("subagents:record", expect.objectContaining({ id }));
		expect(pi.sendMessage).not.toHaveBeenCalled();
	});

	it("background user-stop -> get_subagent_result flags STOPPED BY THE USER (not completed)", async () => {
		vi.mocked(runAgent).mockReturnValue(new Promise(() => {}) as any);
		const { pi, lifecycle, exec } = boot(true);
		await bindSessionStart(lifecycle, { cwd: "/tmp" });

		const spawn = await exec("Agent", { prompt: "go", description: "d", subagent_type: "worker", run_in_background: true });
		const id = textOf(spawn).match(/Agent ID: (\S+)/)?.[1];
		expect(id, "background spawn should surface an agent id").toBeTruthy();

		pi.events.emit("subagents:rpc:stop", { requestId: "r1", agentId: id });
		const out = textOf(await exec("get_subagent_result", { agent_id: id }));
		expect(out).toContain("STOPPED BY THE USER");
		expect(out).toContain("the task was NOT finished");
		expect(out).not.toContain("Done");
		expect(out).not.toContain("everything the agent produced is above");
	});
});

describe("subagents:compacted", () => {
	const mockCompactions = (events: Array<{ reason: string; tokensBefore: number }>) =>
		vi.mocked(runAgent).mockImplementation(async (_ctx: any, _type: any, _prompt: any, opts: any) => {
			for (const info of events) opts.onCompaction?.(info);
			return { responseText: "done", session: { dispose: vi.fn() } as any, aborted: false, steered: false };
		});

	it("emits documented payload for top-level compaction and counts repeats", async () => {
		mockCompactions([{ reason: "threshold", tokensBefore: 12345 }]);
		const first = boot();
		await first.exec("Agent", { prompt: "go", description: "compacting agent", subagent_type: "worker" });
		expect(first.pi.events.emit).toHaveBeenCalledWith(
			"subagents:compacted",
			expect.objectContaining({
				id: expect.any(String),
				type: "worker",
				description: "compacting agent",
				reason: "threshold",
				tokensBefore: 12345,
				compactionCount: 1,
			}),
		);

		mockCompactions([
			{ reason: "overflow", tokensBefore: 1 },
			{ reason: "overflow", tokensBefore: 2 },
		]);
		const second = boot();
		await second.exec("Agent", { prompt: "go", description: "twice", subagent_type: "worker" });
		const counts = second.pi.events.emit.mock.calls
			.filter((c: any[]) => c[0] === "subagents:compacted")
			.map((c: any[]) => c[1].compactionCount);
		expect(counts).toEqual([1, 2]);
	});

	it("stays silent for a nested child, like every other lifecycle event", async () => {
		mockCompactions([{ reason: "threshold", tokensBefore: 999 }]);
		const { pi, exec } = boot();
		await exec("Agent", { prompt: "go", description: "parent", subagent_type: "worker" });
		await spawnNested(pi);
		expect(pi.events.emit).not.toHaveBeenCalledWith("subagents:compacted", expect.anything());
	});
});
