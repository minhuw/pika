import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rootManager } from "../test/helpers/manager-probe.js";

vi.mock("../src/agent-runner.js", async (o) => ({ ...(await o<object>()), runAgent: vi.fn(), resumeAgent: vi.fn() }));
vi.mock("../src/mention-clone.js", () => ({ runMentionClone: vi.fn() }));

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { getAgentConfig, getAvailableTypes, getEnabledTypes, NO_FALLBACK, setFallbackSubagent } from "../src/agent-types.js";
import { PROTOCOL_VERSION } from "../src/cross-extension-rpc.js";
import subagentsExtension from "../src/index.js";
import { createNestedSubagentTools } from "../src/nested-tools.js";
import * as fx from "../test/helpers/suite-b-fixtures.js";

const HOLD_MS = 400;
const HIDDEN = "---\ndescription: Not for models\nmodel_visible: false\nisolation: off\n---\nHidden.\n";
const HDR = { type: "session", version: 3, id: "child-1", cwd: "/x", timestamp: "t", parentSession: "/p.jsonl" };
const NEVER = () => new Promise<void>(() => {});
const temps = fx.createTempDirs("reopen-outside-");
let hermetic: fx.Hermetic | undefined;
let lifecycle: Map<string, any> | undefined;

function emitTools(o: any, n = 0) {
	for (let i = 0; i < n; i++) {
		o.onToolActivity?.({ type: "start", toolName: "read" });
		o.onToolActivity?.({ type: "end", toolName: "read" });
	}
}
function scriptRun(opts: { tools?: number; hold?: Promise<void>; file?: string; sessionId?: string } = {}, once = false) {
	const impl = async (_c: any, _t: any, _p: any, o: any) => {
		const session = fx.fakeSession({ file: opts.file, id: opts.sessionId });
		o.onSessionCreated?.(session);
		emitTools(o, opts.tools);
		await opts.hold;
		return { responseText: "spawn answer", session, aborted: false, steered: false } as any;
	};
	if (once) vi.mocked(runAgent).mockImplementationOnce(impl);
	else vi.mocked(runAgent).mockImplementation(impl);
}
const scriptResume = (tools: number) =>
	vi.mocked(resumeAgent).mockImplementation(async (_s: any, _p: any, o: any) => (emitTools(o, tools), { text: "resumed answer" }) as any);

async function boot(settings: Record<string, unknown> = {}) {
	const cfg = { outputTranscript: false, schedulingEnabled: false, ...settings };
	hermetic = fx.hermeticDir({ settings: cfg, agentFiles: { "hidden-helper": HIDDEN } });
	const booted = fx.makePi();
	const bus = fx.dispatchingBus();
	booted.pi.events = bus;
	subagentsExtension(booted.pi);
	lifecycle = booted.lifecycle;
	await booted.lifecycle.get("session_start")({}, fx.ctx({ isProjectTrusted: () => true }));
	const events: Array<{ name: string; data: any }> = [];
	for (const name of ["subagents:started", "subagents:completed", "subagents:failed"]) bus.on(name, (data) => events.push({ name, data }));
	const rpc = fx.makeRpcClient(bus);
	const spawn = (options: any = {}, type = "worker", prompt = "go") =>
		rpc("spawn", { type, prompt, options: { description: "d", ...options } });
	const send = (agentId: string, text = "more") => rpc("send", { agentId, text });
	const reopen = (payload: Record<string, unknown>) => rpc("reopen", { type: "worker", prompt: "go", ...payload });
	const waitDone = (n: number) => vi.waitFor(() => expect(events.filter((e) => e.name === "subagents:completed")).toHaveLength(n));
	const notifs = () => booted.pi.sendMessage.mock.calls.filter((c: any[]) => c[0]?.customType === "subagent-notification");
	return { ...booted, bus, rpc, spawn, send, reopen, waitDone, events, notifs };
}
function runCleanup() {
	const spy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
	try {
		(rootManager() as any).cleanup();
	} finally {
		spy.mockRestore();
	}
}
const sessionsRoot = () => join(process.env.PI_CODING_AGENT_DIR!, "sessions");
function writeSession(dir: string, name: string, header: Record<string, unknown> | string = HDR) {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, name);
	writeFileSync(file, `${typeof header === "string" ? header : JSON.stringify(header)}\n{"type":"message"}\n`);
	return file;
}
const execAgent = (tools: Map<string, any>, subagent_type: string) =>
	tools.get("Agent").execute("tc", { prompt: "go", description: "x", subagent_type }, undefined, undefined, fx.ctx());
const rec = (id: string) => rootManager()!.getRecord(id)!;

beforeEach(() => {
	vi.mocked(runAgent).mockReset();
	vi.mocked(resumeAgent).mockReset();
});
afterEach(async () => {
	await lifecycle?.get("session_shutdown")?.();
	lifecycle = undefined;
	setFallbackSubagent(undefined);
	fx.clearSubagentGlobals();
	hermetic?.restore();
	hermetic = undefined;
	temps.cleanup();
	vi.restoreAllMocks();
});

describe("protocol version & model_visible: false", () => {
	it("ping answers 3 and keeps hidden types out of Agent tool, fallback, nested tools, and @mentions", async () => {
		const { rpc, tools } = await boot();
		expect(PROTOCOL_VERSION).toBe(3);
		expect(await rpc("ping", {})).toEqual({ success: true, data: { version: 3 } });
		expect(getAgentConfig("hidden-helper")?.modelVisible).toBe(false);
		expect(getEnabledTypes()).toContain("hidden-helper");
		expect(getAvailableTypes()).not.toContain("hidden-helper");
		const agent = tools.get("Agent");
		expect(agent.description).not.toMatch(/\bhidden-helper\b/i);
		expect(JSON.stringify(agent.parameters)).not.toMatch(/\bhidden-helper\b/);
		setFallbackSubagent(NO_FALLBACK);
		const denied = fx.textOf(await execAgent(tools, "hidden-helper"));
		expect(denied).toContain('Unknown or disabled agent type: "hidden-helper"');
		expect(denied).not.toMatch(/Available:.*\bhidden-helper\b/);
		expect(runAgent).not.toHaveBeenCalled();
		setFallbackSubagent("hidden-helper");
		expect(fx.textOf(await execAgent(tools, "nope"))).toContain(
			'The configured fallbackSubagent "hidden-helper" is itself unknown or disabled',
		);
		expect(runAgent).not.toHaveBeenCalled();
		setFallbackSubagent(undefined);
		scriptRun();
		expect(fx.textOf(await execAgent(tools, "hidden-helper"))).toContain('Note: Unknown agent type "hidden-helper"');
		expect(runAgent).toHaveBeenCalledWith(expect.anything(), "worker", "go", expect.anything());
		const base = { manager: {} as any, pi: {} as any, parentAgentId: "p", depth: 1, maxSubagentDepth: 3 };
		const [nested] = createNestedSubagentTools({ ...base, allowedSubagents: "all", configCwd: process.cwd() });
		expect(JSON.stringify(nested.parameters)).not.toMatch(/\bhidden-helper\b/);
		expect(JSON.stringify(nested.parameters)).toContain("worker");
		const p = { prompt: "go", description: "x", subagent_type: "hidden-helper" } as any;
		expect(fx.textOf(await nested.execute("tc", p, undefined, undefined, fx.ctx()))).toContain(
			'Unknown or disabled nested agent type: "hidden-helper"',
		);
	});

	it("blocks @type mention for hidden types but allows RPC spawn without worktree", async () => {
		const { lifecycle: lc, spawn } = await boot({ agentMentions: "direct" });
		scriptRun({ hold: NEVER() });
		const input = (text: string) => lc.get("input")({ type: "input", text, source: "interactive" }, fx.ctx());
		expect(await input("@hidden-helper do it")).toEqual({ action: "continue" });
		expect(runAgent).not.toHaveBeenCalled();
		expect(await input("@worker do it")).toEqual({ action: "handled" });
		vi.mocked(runAgent).mockClear();
		scriptRun();
		const cwd = realpathSync(process.cwd());
		const reply = await spawn({ description: "#1 t", cwd, isolation: "worktree" }, "hidden-helper", "work");
		expect(reply.success).toBe(true);
		expect(runAgent).toHaveBeenCalledWith(expect.anything(), "hidden-helper", "work", expect.objectContaining({ cwd }));
		expect(vi.mocked(runAgent).mock.calls[0][3].worktreeBase).toBeUndefined();
	});
});

describe("spawn options over RPC", () => {
	it("passes parentToolCallId/linkData, validates option types, and honors retain over cleanup", async () => {
		const { rpc, spawn, waitDone, pi } = await boot();
		scriptRun();
		const linkData = { origin: { id: 7, title: "X" } };
		const reply = await spawn({ parentToolCallId: "call-7", linkData });
		expect(reply.success).toBe(true);
		expect(vi.mocked(runAgent).mock.calls[0][3]).toMatchObject({ parentToolCallId: "call-7", linkData });
		await vi.waitFor(() => expect(pi.appendEntry).toHaveBeenCalled());
		expect(pi.appendEntry.mock.calls[0][1]).toMatchObject({ id: reply.data.id, toolCallId: "call-7" });
		const bad = (options: any) => rpc("spawn", { type: "worker", prompt: "go", options });
		expect((await bad({ parentToolCallId: 3 })).error).toBe("parentToolCallId must be a string");
		expect((await bad({ notifyParent: "no" })).error).toBe("notifyParent must be a boolean");
		const kept = (await spawn({ description: "kept", retain: true }, "worker", "a")).data.id;
		const gone = (await spawn({ description: "gone" }, "worker", "b")).data.id;
		await waitDone(3);
		runCleanup();
		expect(rec(kept)).toBeDefined();
		expect(rootManager()!.getRecord(gone)).toBeUndefined();
	});

	it.each([
		[{ agentId: "x" }, 'linkData key "agentId" collides with a standard session-link field'],
		[{ kind: "x" }, 'linkData key "kind" collides with a standard session-link field'],
		[[1, 2], "linkData must be a plain object"],
		[{ big: "x".repeat(9000) }, "linkData is too large"],
		[{ f: () => 1 }, "linkData is not JSON-serializable: linkData.f is a function"],
		[{ n: Number.NaN }, "linkData is not JSON-serializable: linkData.n is NaN"],
		[{ d: new Date(0) }, "linkData is not JSON-serializable: linkData.d is a Date object"],
	])("refuses invalid linkData %#", async (linkData, error) => {
		const { spawn } = await boot();
		scriptRun();
		const reply = await spawn({ linkData });
		expect(reply.success).toBe(false);
		expect(reply.error).toContain(error);
		expect(runAgent).not.toHaveBeenCalled();
	});

	it.each([
		[false, 0, 0],
		[undefined, 1, 2],
	])("notifyParent=%s controls notifications for spawn and send-resume", async (notifyParent, n1, n2) => {
		const { spawn, send, waitDone, notifs } = await boot();
		scriptRun();
		scriptResume(1);
		const opts =
			notifyParent === false ? { description: "q", isBackground: true, notifyParent: false } : { description: "l", isBackground: true };
		const { data } = await spawn(opts);
		await waitDone(1);
		if (n1 > 0) {
			await fx.sleep(HOLD_MS);
			expect(notifs()).toHaveLength(n1);
		}
		expect(await send(data.id)).toEqual({ success: true, data: { delivery: "resumed" } });
		await waitDone(2);
		await fx.sleep(HOLD_MS);
		expect(notifs()).toHaveLength(n2);
	});
});

describe("subagents:rpc:send", () => {
	it("steers running and queued agents, resumes settled agents, and rejects unknown/owned ids", async () => {
		const { spawn, send, waitDone } = await boot();
		scriptRun({ hold: NEVER() });
		const runningId = (await spawn()).data.id;
		await fx.flush();
		expect(await send(runningId, "also this")).toEqual({ success: true, data: { delivery: "steered" } });
		expect(rec(runningId).session!.steer).toHaveBeenCalledWith("also this");
		scriptRun();
		scriptResume(0);
		const settledId = (await spawn()).data.id;
		await vi.waitFor(() => expect(rec(settledId).status).toBe("completed"));
		expect(await send(settledId, "next")).toEqual({ success: true, data: { delivery: "resumed" } });
		expect(resumeAgent).toHaveBeenCalledWith(expect.anything(), "next", expect.anything());
		await waitDone(2);
		expect(await send("nope", "x")).toEqual({ success: false, error: 'Unknown agent "nope"' });
		runCleanup();
		expect(await send(settledId, "x")).toEqual({ success: false, error: `Unknown agent "${settledId}"` });
	});

	it("steers a queued agent and refuses an agent another agent owns", async () => {
		const { spawn, send, pi } = await boot({ maxConcurrent: 1 });
		scriptRun({ hold: NEVER() });
		await spawn({ description: "a", isBackground: true }, "worker", "first");
		const { data } = await spawn({ description: "b", isBackground: true }, "worker", "second");
		expect(rec(data.id).status).toBe("queued");
		expect(await send(data.id, "queued note")).toEqual({ success: true, data: { delivery: "steered" } });
		expect(rec(data.id).pendingSteers).toEqual(["queued note"]);
		const childId = rootManager()!.spawn(pi, fx.ctx(), "worker", "x", { description: "child", parentAgentId: "parent" } as any);
		expect(await send(childId, "x")).toEqual({ success: false, error: "Agent is owned by another agent or workflow" });
	});
});

describe("subagents:rpc:reopen", () => {
	it("reopens a persisted child session after eviction, accepts hidden types, and passes thinkingLevel only when given", async () => {
		const { reopen, spawn, send, waitDone, notifs } = await boot();
		const file = writeSession(join(sessionsRoot(), "--x--"), "child.jsonl");
		scriptRun({ file, tools: 1 });
		const first = (await spawn({ description: "orig" })).data.id;
		await waitDone(1);
		runCleanup();
		expect((await send(first, "x")).error).toBe(`Unknown agent "${first}"`);
		vi.mocked(runAgent).mockClear();
		const opts = { description: "again", notifyParent: false, retain: true, isBackground: true, linkData: { ignored: 1 } };
		const reply = await reopen({ sessionFile: file, prompt: "continue", options: opts });
		expect([reply.success, reply.data.id !== first]).toEqual([true, true]);
		const [, type, prompt, runOpts] = vi.mocked(runAgent).mock.calls[0];
		expect([type, prompt, runOpts.linkData]).toEqual(["worker", "continue", undefined]);
		expect(runOpts).toMatchObject({ resumeSessionFile: realpathSync(file), keepSessionModel: true });
		const record = rec(reply.data.id);
		expect(record).toMatchObject({ notifyParent: false, retain: true, description: "again" });
		await vi.waitFor(() => expect(record.status).toBe("completed"));
		runCleanup();
		expect(rec(reply.data.id)).toBeDefined();
		await fx.sleep(HOLD_MS);
		expect(notifs()).toEqual([]);

		vi.mocked(runAgent).mockClear();
		const file2 = writeSession(join(sessionsRoot(), "a", "b"), "t.jsonl");
		expect((await reopen({ sessionFile: file2, type: "hidden-helper" })).success).toBe(true);
		expect(vi.mocked(runAgent).mock.calls[0][3].thinkingLevel).toBeUndefined();
		expect((await reopen({ sessionFile: file2, type: "hidden-helper", options: { thinkingLevel: "high" } })).success).toBe(true);
		expect(vi.mocked(runAgent).mock.calls[1][3].thinkingLevel).toBe("high");
	});

	it("refuses each invalid request with a clear error, before running anything", async () => {
		const { reopen } = await boot();
		scriptRun();
		const d = join(sessionsRoot(), "d");
		const good = writeSession(d, "good.jsonl");
		const outside = writeSession(temps.dir(), "o.jsonl");
		mkdirSync(join(d, "dir.jsonl"), { recursive: true });
		const link = join(d, "link.jsonl");
		symlinkSync(outside, link);
		const top = writeSession(d, "top.jsonl", { ...HDR, parentSession: undefined });
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ sessionFile: "rel/x.jsonl" }, 'sessionFile must be an absolute path: "rel/x.jsonl"'],
			[{ sessionFile: join(d, "missing.jsonl") }, "sessionFile does not exist"],
			[{ sessionFile: join(d, "dir.jsonl") }, "sessionFile is not a regular file"],
			[{ sessionFile: writeSession(d, "s.json") }, "sessionFile is not a .jsonl file"],
			[{ sessionFile: outside }, "sessionFile is outside the subagent session directory"],
			[{ sessionFile: link }, "sessionFile is outside the subagent session directory"],
			[{ sessionFile: writeSession(d, "garbage.jsonl", "not json") }, "sessionFile does not start with a Pi session header"],
			[{ sessionFile: writeSession(d, "msg.jsonl", { type: "message" }) }, "sessionFile does not start with a Pi session header"],
			[{ sessionFile: top }, "sessionFile is not a child session (its header has no parentSession)"],
			[{ sessionFile: good, type: "no-such-type" }, 'Unknown or disabled agent type: "no-such-type"'],
			[{ sessionFile: good, options: { cwd: "relative" } }, "SpawnOptions.cwd must be an absolute path"],
			[{ sessionFile: good, options: { retain: "yes" } }, "retain must be a boolean"],
		];
		for (const [payload, error] of cases) {
			const reply = await reopen(payload);
			expect(reply.success, error).toBe(false);
			expect(reply.error).toContain(error);
		}
		expect(runAgent).not.toHaveBeenCalled();
	});
});

describe("lifecycle events", () => {
	it("carry sessionId, sessionFile and per-run tool counts for spawn, send-resume and reopen", async () => {
		const { reopen, spawn, send, waitDone, events } = await boot();
		const file = writeSession(join(sessionsRoot(), "lc"), "s.jsonl", { type: "session", id: "x", parentSession: "/p.jsonl" });
		for (const tools of [2, 3, 2]) scriptRun({ tools, file, sessionId: "sess-lc" }, true);
		const { data } = await spawn({ description: "lc" });
		await waitDone(1);
		expect(rec(data.id).session).toBeUndefined();
		expect(events[0]).toEqual({ name: "subagents:started", data: { id: data.id, type: "worker", description: "lc" } });
		const exp1 = { id: data.id, status: "completed", toolUses: 2, runToolUses: 2, sessionFile: file, sessionId: "sess-lc" };
		expect(events[1].data).toMatchObject(exp1);
		await send(data.id);
		await waitDone(2);
		expect(resumeAgent).not.toHaveBeenCalled();
		expect(vi.mocked(runAgent).mock.calls[1]?.[3]).toMatchObject({ resumeSessionFile: file, keepSessionModel: true });
		const sid = events[1].data.sessionId;
		expect(events[2]).toMatchObject({ name: "subagents:started", data: { id: data.id, sessionFile: file, sessionId: sid } });
		expect(events[3].data).toMatchObject({ id: data.id, toolUses: 5, runToolUses: 3, sessionFile: file, sessionId: "sess-lc" });
		const reopened = (await reopen({ sessionFile: file, prompt: "again" })).data.id;
		await waitDone(3);
		expect(events[4]).toMatchObject({ name: "subagents:started", data: { id: reopened } });
		expect(events[5].data).toMatchObject({ id: reopened, toolUses: 2, runToolUses: 2, sessionFile: file });
	});

	it("uses in-memory resumeAgent on send when spawn passes retain: true", async () => {
		const { spawn, send, waitDone, events } = await boot();
		const file = writeSession(join(sessionsRoot(), "lc-retain"), "s.jsonl", { type: "session", id: "x", parentSession: "/p.jsonl" });
		scriptRun({ tools: 2, file });
		scriptResume(3);
		const { data } = await spawn({ description: "lc-retain", retain: true });
		await waitDone(1);
		expect(rec(data.id).session).toBeDefined();
		await send(data.id);
		await waitDone(2);
		expect(resumeAgent).toHaveBeenCalledOnce();
		expect(runAgent).toHaveBeenCalledOnce();
		const sid = events[1].data.sessionId;
		expect(events[2]).toMatchObject({ name: "subagents:started", data: { id: data.id, sessionFile: file, sessionId: sid } });
		expect(events[3].data).toMatchObject({ id: data.id, toolUses: 5, runToolUses: 3, sessionFile: file, sessionId: sid });
	});

	it("reports a stop while queued as failed, without notifying the parent", async () => {
		const { rpc, spawn, events, notifs, pi } = await boot({ maxConcurrent: 1 });
		scriptRun({ hold: NEVER() });
		await spawn({ description: "a", isBackground: true }, "worker", "first");
		const qId = (await spawn({ description: "b", isBackground: true }, "worker", "second")).data.id;
		expect(await rpc("stop", { agentId: qId })).toEqual({ success: true });
		const failed = events.filter((e) => e.name === "subagents:failed");
		expect(failed).toHaveLength(1);
		expect(failed[0].data).toMatchObject({ id: qId, status: "stopped", toolUses: 0, runToolUses: 0 });
		expect(events.some((e) => e.name === "subagents:started" && e.data.id === qId)).toBe(false);
		expect(pi.appendEntry.mock.calls.some((c: any[]) => c[0] === "subagents:record" && c[1].id === qId)).toBe(true);
		await fx.sleep(HOLD_MS);
		expect(notifs()).toEqual([]);
	});
});
