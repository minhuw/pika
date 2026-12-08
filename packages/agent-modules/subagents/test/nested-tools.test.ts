import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAvailableTypes, registerAgents, setFallbackSubagent } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { setScopeModelsEnabled } from "../src/model-scope.js";
import { createNestedSubagentTools, getMaxSubagentDepth, type NestedAgentManager, setMaxSubagentDepth } from "../src/nested-tools.js";
import { encodeCwd } from "../src/output-file.js";
import * as fx from "./helpers/suite-b-fixtures.js";

const MODELS = [
	{ id: "allowed", name: "Allowed", provider: "anthropic" },
	{ id: "blocked", name: "Blocked", provider: "anthropic" },
];
const temps = fx.createTempDirs("nested-tools-");
let cwd: string;
let manager: NestedAgentManager;
let records: Map<string, any>;
let spawn: ReturnType<typeof vi.fn>;
let spawnAndWait: ReturnType<typeof vi.fn>;

const writeAgent = (name: string, extra = "", dir = cwd) =>
	fx.writeAgentFile(dir, name, `---\ndescription: ${name}\ntools: read\n${extra}---\n${name}\n`);
const makeCtx = (executionCwd = cwd) => {
	const modelRegistry = fx.makeModelRegistry(MODELS, { find: (provider: string, id: string) => ({ provider, id }) });
	return { cwd: executionCwd, model: undefined, modelRegistry } as any;
};
const tools = (allowedSubagents: "all" | string[] = "all", depth = 1, maxSubagentDepth = 2, configCwd = cwd) =>
	createNestedSubagentTools({ manager, pi: {} as any, parentAgentId: "parent-1", depth, maxSubagentDepth, allowedSubagents, configCwd });
const exec = (tool: any, params: Record<string, unknown>, executionCwd = cwd) =>
	tool.execute("call-1", params, undefined, undefined, makeCtx(executionCwd));
const req = (subagent_type: string, extra: Record<string, unknown> = {}) => ({
	subagent_type,
	description: "work",
	prompt: "Do work",
	...extra,
});
const expectErr = (res: any, substr: string) => {
	expect(res.isError).toBe(true);
	expect(fx.textOf(res)).toContain(substr);
};
const expectSw = (type: string, prompt: string, opts: Record<string, unknown>) =>
	expect(spawnAndWait).toHaveBeenLastCalledWith(
		expect.anything(),
		expect.anything(),
		type,
		prompt,
		expect.objectContaining(opts),
		expect.any(Function),
	);

beforeEach(() => {
	cwd = temps.dir("nested-tools-test-");
	writeAgent("scout");
	writeAgent("reviewer");
	registerAgents(loadCustomAgents(cwd));
	records = new Map();
	spawn = vi.fn((_pi, _c, type, _p, opts) => {
		const id = `child-${records.size + 1}`;
		records.set(id, { id, type, status: "running", parentAgentId: opts.parentAgentId });
		return id;
	});
	spawnAndWait = vi.fn(async (_pi, _c, type, _p, opts) => {
		const id = `child-${records.size + 1}`;
		const record = { id, type, status: "completed", result: "done", parentAgentId: opts.parentAgentId };
		records.set(id, record);
		return { id, record };
	});
	const getRecord = (id: string) => records.get(id);
	manager = { spawn, spawnAndWait, awaitStartup: vi.fn(async () => {}), getRecord, resume: vi.fn() } as any;
});
afterEach(() => {
	setScopeModelsEnabled(false);
	temps.cleanup();
});

describe("child-safe nested Agent tools", () => {
	it("documents background collection, allows any enabled type, and hands down depth cap", async () => {
		const [agent] = tools();
		expect(agent.description).toContain("does NOT notify you");
		expect(agent.description).toContain("get_subagent_result");
		expect((await exec(agent, req("reviewer", { description: "review evidence", prompt: "Review it" }))).isError).toBe(false);
		expectSw("reviewer", "Review it", { depth: 2, parentAgentId: "parent-1", maxSubagentDepth: 2, configCwd: cwd });
		expect((await exec(tools("all", 1, 3)[0], req("scout"))).isError).toBe(false);
		expectSw("scout", "Do work", { depth: 2, maxSubagentDepth: 3 });
	});

	it("roots discovery in inherited config without mutating global registry", async () => {
		const workCwd = temps.dir("nested-tools-work-");
		fx.writeAgentFile(workCwd, "intruder", "---\ndescription: intruder\n---\nintruder\n");
		expectErr(await exec(tools()[0], req("intruder"), workCwd), "Unknown or disabled");
		expect(spawnAndWait).not.toHaveBeenCalled();
		const otherCwd = temps.dir("nested-tools-config-");
		fx.writeAgentFile(otherCwd, "branch-only", "---\ndescription: branch-only\n---\nbranch-only\n");
		const before = getAvailableTypes();
		expect((await exec(tools("all", 1, 2, otherCwd)[0], req("branch-only"))).isError).toBe(false);
		expect(getAvailableTypes()).toEqual(before);
		expect(getAvailableTypes()).not.toContain("branch-only");
	});

	it("enforces allowlist, depth cap, disabled/unknown rejection, and ignores project fallback", async () => {
		const [limited] = tools(["scout"]);
		expectErr(await exec(limited, req("reviewer")), "not allowed");
		expect(spawnAndWait).not.toHaveBeenCalled();
		expect((await exec(limited, req("scout"))).isError).toBe(false);
		expect(spawnAndWait).toHaveBeenCalledTimes(1);
		expectErr(await exec(tools("all", 2, 2)[0], req("scout")), "depth=2, max=2");
		expect(spawnAndWait).toHaveBeenCalledTimes(1);
		writeAgent("disabled", "enabled: false\n");
		registerAgents(loadCustomAgents(cwd));
		for (const t of ["missing", "disabled"]) expectErr(await exec(tools()[0], req(t)), "Unknown or disabled");
		setFallbackSubagent("scout");
		try {
			expectErr(await exec(tools(["scout"])[0], req("definitely-missing")), "Unknown or disabled nested agent type");
			expect(spawnAndWait).toHaveBeenCalledTimes(1);
		} finally {
			setFallbackSubagent(undefined);
		}
	});

	it.each(["unknown/no-such-model", "anthropic/very-expensive", "anthropic/allowed", undefined, null])(
		"rejects raw model %s before spawning or resuming, regardless of scopeModels",
		async (model) => {
			setScopeModelsEnabled(true);
			const [agent] = tools();
			expect((agent.parameters as any).properties).not.toHaveProperty("model");
			expect(agent.description).toContain("configured model is authoritative");
			for (const extra of [{}, { run_in_background: true }, { resume: "child-1" }]) {
				expectErr(await exec(agent, req("scout", { model, ...extra })), "Model overrides are unavailable");
			}
			expect(spawn).not.toHaveBeenCalled();
			expect(spawnAndWait).not.toHaveBeenCalled();
			expect(manager.resume).not.toHaveBeenCalled();
		},
	);

	it("retains configured model under scopeModels and inherits exact parent model/ctx when unconfigured", async () => {
		const [agent] = tools();
		const context = makeCtx();
		context.model = { provider: "parent", id: "custom", cost: { input: 7 } };
		expect((await agent.execute("call", req("scout") as any, undefined, undefined, context)).isError).toBe(false);
		expect(spawnAndWait.mock.calls[0][4].model).toBe(context.model);
		expect(spawnAndWait.mock.calls[0][1]).toBe(context);
		writeAgent("scout", "model: anthropic/blocked\n");
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["anthropic/allowed"] }));
		setScopeModelsEnabled(true);
		expect((await exec(tools()[0], req("scout"))).isError).toBe(false);
		expect(spawnAndWait.mock.calls[1][4].model).toEqual({ provider: "anthropic", id: "blocked" });
	});

	it("supports background launches, queued steers, max_turns on resume, and ownership-scoping", async () => {
		const [agent, getResult, steer] = tools(["scout"]);
		expect(fx.textOf(await exec(agent, req("scout", { prompt: "Find them", run_in_background: true })))).toContain("child-1");
		const bgOpts = expect.objectContaining({ isBackground: true, depth: 2, parentAgentId: "parent-1" });
		expect(spawn).toHaveBeenCalledWith(expect.anything(), expect.anything(), "scout", "Find them", bgOpts);
		expect((await exec(getResult, { agent_id: "child-1" })).isError).toBe(false);
		expect((await exec(steer, { agent_id: "child-1", message: "focus on tests" })).isError).toBe(false);
		expect(records.get("child-1").pendingSteers).toEqual(["focus on tests"]);
		await exec(agent, req("scout", { resume: "child-1", prompt: "Continue", max_turns: 3 }));
		expect(manager.resume).toHaveBeenCalledWith("child-1", "Continue", undefined, expect.objectContaining({ maxTurns: 3 }));
		records.set("foreign", { id: "foreign", status: "running", result: "secret", parentAgentId: "other", session: { steer: vi.fn() } });
		expect((await exec(getResult, { agent_id: "foreign" })).isError).toBe(true);
		expect((await exec(steer, { agent_id: "foreign", message: "stop" })).isError).toBe(true);
		expect((await exec(agent, req("scout", { resume: "foreign", prompt: "Continue" }))).isError).toBe(true);
		expect(manager.resume).toHaveBeenCalledTimes(1);
	});

	it("reports background startup failures, waits for queued children, and aborts wait without aborting child", async () => {
		vi.mocked(manager.awaitStartup).mockRejectedValueOnce(new Error('Cannot run with isolation: "worktree"'));
		const [agent, getResult] = tools(["scout"]);
		expectErr(await exec(agent, req("scout", { run_in_background: true, isolation: "worktree" })), 'isolation: "worktree"');
		const queued: Record<string, unknown> = { id: "queued-child", status: "queued", parentAgentId: "parent-1" };
		records.set("queued-child", queued);
		setTimeout(() => {
			queued.status = "running";
			queued.promise = Promise.resolve().then(() => Object.assign(queued, { status: "completed", result: "queued done" }));
		}, 10);
		expect(fx.textOf(await exec(getResult, { agent_id: "queued-child", wait: true }))).toBe("queued done");
		const child = fx.deferred();
		const running = { id: "running-child", status: "running", parentAgentId: "parent-1", promise: child.promise };
		records.set(running.id, running);
		const ac = new AbortController();
		const p = (getResult as any).execute("call-abort", { agent_id: running.id, wait: true }, ac.signal, undefined, makeCtx());
		const outcome = p.then(
			() => "resolved",
			(e: unknown) => (e instanceof Error ? e.name : String(e)),
		);
		ac.abort();
		expect(await Promise.race([outcome, new Promise((r) => setTimeout(() => r("timed-out"), 100))])).toBe("AbortError");
		expect(running.status).toBe("running");
		child.resolve();
	});

	it("formats truncated foreground, aborted background, and failed partial outputs accurately", async () => {
		const [agent, getResult] = tools();
		const mkRec = (status: string, extra: Record<string, unknown>) => ({ id: "child-1", status, parentAgentId: "parent-1", ...extra });
		spawnAndWait.mockResolvedValueOnce({ id: "child-1", record: mkRec("steered", { result: "half an answer" }) });
		const fg = await exec(agent, req("scout"));
		expect(fg.isError).toBe(false);
		expect(fx.textOf(fg)).toContain("everything the agent produced is above");
		expect(fx.textOf(fg)).not.toContain("output is partial");
		expect(fx.textOf(fg).indexOf("half an answer")).toBeGreaterThan(0);
		records.set("child-1", mkRec("aborted", { result: "partial work" }));
		const bg = fx.textOf(await exec(getResult, { agent_id: "child-1" }));
		expect(bg).toContain("output may be incomplete");
		expect(bg).not.toContain("everything the agent produced is above");
		spawnAndWait.mockResolvedValueOnce({ id: "child-1", record: mkRec("error", { error: "provider exploded", result: "got this far" }) });
		const err = await exec(agent, req("scout"));
		expectErr(err, "provider exploded");
		expect(fx.textOf(err)).toContain("got this far");
	});

	it("attributes nested child token spend up the full ancestor chain on spawn and resume", async () => {
		const [agent] = tools();
		const zero = () => ({ input: 0, output: 0, cacheWrite: 0 });
		const spawnWithUsage = (u: any) => spawn.mockImplementationOnce((_p, _c, _t, _pr, o) => (o.onAssistantUsage?.(u), "child-1"));
		const parent = { id: "parent-1", status: "running", lifetimeUsage: zero() };
		records.set("parent-1", parent);
		spawnWithUsage({ input: 100, output: 20, cacheWrite: 5 });
		await exec(agent, req("scout", { run_in_background: true }));
		expect(parent.lifetimeUsage).toEqual({ input: 100, output: 20, cacheWrite: 5 });
		const top = { id: "top", status: "running", lifetimeUsage: zero() };
		const middle = { id: "parent-1", status: "running", parentAgentId: "top", lifetimeUsage: zero() };
		records.set("top", top);
		records.set("parent-1", middle);
		spawnWithUsage({ input: 7, output: 3, cacheWrite: 1 });
		await exec(agent, req("scout", { run_in_background: true }));
		expect([middle.lifetimeUsage, top.lifetimeUsage]).toEqual([
			{ input: 7, output: 3, cacheWrite: 1 },
			{ input: 7, output: 3, cacheWrite: 1 },
		]);
		const base = () => ({ input: 10, output: 2, cacheWrite: 0, cacheRead: 5, cost: 0.25 });
		[top.lifetimeUsage, middle.lifetimeUsage] = [base(), base()];
		const child = { id: "child-1", type: "scout", status: "completed", parentAgentId: "parent-1" };
		records.set("child-1", child);
		vi.mocked(manager.resume).mockImplementationOnce(async (_id, _p, _s, opts) => {
			opts?.onAssistantUsage?.({ input: 40, output: 15, cacheWrite: 4, cacheRead: 20, cost: 0.5 });
			return { ...child, result: "resumed done" } as any;
		});
		const resumed = await exec(agent, req("scout", { resume: "child-1", prompt: "Continue" }));
		const expected = { input: 50, output: 17, cacheWrite: 4, cacheRead: 25, cost: 0.75 };
		expect([resumed.isError, fx.textOf(resumed)]).toEqual([false, "resumed done"]);
		expect([middle.lifetimeUsage, top.lifetimeUsage]).toEqual([expected, expected]);
	});

	it("files a nested transcript under the root session, honoring output_transcript", async () => {
		records.set("parent-1", { id: "parent-1", status: "running", rootSessionId: "root-session" });
		spawnAndWait.mockImplementation(async (_p, _c, type, _pr, opts, onSpawned) => {
			const record = { id: "child-1", type, status: "completed", result: "done", parentAgentId: opts.parentAgentId };
			records.set("child-1", record);
			onSpawned?.("child-1");
			return { id: "child-1", record };
		});
		const transcriptRoot = join(tmpdir(), `pi-subagents-${process.getuid?.() ?? 0}`, encodeCwd(cwd));
		try {
			const [agent] = tools();
			await exec(agent, req("scout"));
			expect(records.get("child-1").outputFile).toContain(join("root-session", "tasks", "child-1.output"));
			writeAgent("quiet", "output_transcript: false\n");
			registerAgents(loadCustomAgents(cwd));
			records.delete("child-1");
			await exec(agent, req("quiet"));
			expect(records.get("child-1").outputFile).toBeUndefined();
		} finally {
			rmSync(transcriptRoot, { recursive: true, force: true });
		}
	});
});

describe("setMaxSubagentDepth clamping", () => {
	let prev: number;
	beforeEach(() => void (prev = getMaxSubagentDepth()));
	afterEach(() => void setMaxSubagentDepth(prev));
	it.each([
		[-1, 0],
		[2.9, 2],
		[3, 3],
	])("clamps %s -> %s", (input, expected) => {
		setMaxSubagentDepth(input);
		expect(getMaxSubagentDepth()).toBe(expected);
	});
});
