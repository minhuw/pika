import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage as msg, fauxProvider, fauxToolCall as call, type FauxProviderHandle, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { AgentSession, ModelRegistry, ModelRuntime, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPiAgentRunner, modelRuntimeOf, type PiRunnerOptions } from "../../src/agents/session.ts";
import { createRun } from "../../src/run/store.ts";
import { AgentError, type AgentRunRequest, type ErrorClass, type OutputStore, type StepSessionInfo } from "../../src/types.ts";
import { fakeRole } from "../support/fake-runner.ts";
import { useTempDirs } from "../support/git-fixture.ts";
import { withGlobalKey } from "../support/helpers.ts";

const makeTemp = useTempDirs("herder-agents-"), HOOKS_KEY = Symbol.for("pi-extensions.child-session-hooks");
const NUM_SCHEMA = { type: "object", properties: { n: { type: "number" } }, required: ["n"] };
const badNum = () => msg([call("StructuredOutput", { n: "not a number" })]);
const hang: FauxResponseStep = (_c, o) => new Promise((done) => { o?.signal?.addEventListener("abort", () => done(msg("", { stopReason: "aborted" })), { once: true }); });
const toolNames = (ctx: Parameters<Extract<FauxResponseStep, Function>>[0]) => getCurrentTools(ctx.messages).map((t) => t.name).sort();
const makeOutputs = () => {
	const stored: string[] = [];
	const outputs: OutputStore = { put: (c) => { stored.push(String(c)); return `outputs/${stored.length}.txt`; }, read: () => "" };
	return { stored, outputs };
};

let dir: string, cwd: string, runtime: ModelRuntime, faux: FauxProviderHandle;

beforeEach(async () => {
	dir = makeTemp(); cwd = join(dir, "wt");
	mkdirSync(cwd); mkdirSync(join(dir, "agent"));
	runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	faux = fauxProvider({ api: "herder-faux-api", provider: "herder-faux", models: [{ id: "main", reasoning: true }, { id: "other", reasoning: true }] });
	runtime.registerNativeProvider(faux.provider);
});

const runner = (options: Partial<PiRunnerOptions> = {}) => createPiAgentRunner({
	modelRuntime: runtime, agentDir: join(dir, "agent"), inheritModel: () => faux.getModel("main"), inheritThinking: () => "low",
	settings: () => SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }), ...options,
});
const request = (overrides: Partial<AgentRunRequest> = {}): AgentRunRequest =>
	({ role: fakeRole("worker"), prompt: "do the task", cwd, signal: new AbortController().signal, timeoutMs: 10_000, stallMs: 10_000, ...overrides });
const run = (overrides?: Partial<AgentRunRequest>, options?: Partial<PiRunnerOptions>) => runner(options).run(request(overrides));
async function rejection(promise: Promise<unknown>): Promise<AgentError> {
	const error = await promise.then(() => undefined, (failure: unknown) => failure);
	expect(error).toBeInstanceOf(AgentError);
	return error as AgentError;
}

describe("Pi agent runner", () => {
	it("returns the final assistant text, usage, events, and a stored transcript", async () => {
		const { stored, outputs } = makeOutputs(), events: string[] = [];
		faux.setResponses([msg("all done")]);
		const res = await run({ onEvent: (k) => events.push(k) }, { outputs });
		expect(res).toMatchObject({ text: "all done", transcriptRef: "outputs/1.txt", usage: { input: expect.any(Number), output: expect.any(Number) } });
		expect([res.data, res.usage!.output > 0, JSON.parse(stored[0]!).map((m: { role: string }) => m.role).filter((r: string) => r !== "system")])
			.toEqual([undefined, true, ["user", "assistant"]]);
		expect(events).toEqual(expect.arrayContaining(["agent_start", "message_end"]));
	});

	it("restricts tools to the role, strips writers from read-only roles, and blocks patterns/modifiers", async () => {
		const seen: string[][] = [];
		const record: FauxResponseStep = (ctx) => { seen.push(toolNames(ctx)); return msg("ok"); };
		faux.setResponses([record, record, (ctx) => { seen.push(toolNames(ctx)); return msg([call("StructuredOutput", {})]); }, msg("ok"), record, record, record, record]);
		await run({ role: fakeRole("worker") });
		await run({ role: { ...fakeRole("reviewer"), tools: ["read", "edit", "write", "grep"] } });
		await run({ role: fakeRole("reviewer"), schema: { type: "object", properties: {} } });
		for (const tools of [["-bash"], ["*"], ["read", "powershell"], ["read", "+edit", "write"]]) await run({ role: { ...fakeRole("reviewer"), tools } });
		expect(seen).toEqual([["bash", "edit", "read", "write"], ["grep", "read"], ["StructuredOutput", "bash", "read"], [], [], ["read"], ["read"]]);
	});

	it("ignores project settings and installs no packages in the worktree", async () => {
		const record = join(dir, "npm-invoked"), npm = join(dir, "fake-npm.mjs");
		writeFileSync(npm, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(record)}, process.argv.slice(2).join(" ") + "\\n");`);
		const settings = JSON.stringify({ packages: ["npm:herder-test-not-a-package", "git:github.com/example/herder-test"], npmCommand: [process.execPath, npm], retry: { enabled: false }, compaction: { enabled: false } });
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "settings.json"), settings);
		writeFileSync(join(cwd, ".pi", "SYSTEM.md"), "PROJECT SYSTEM PROMPT");
		writeFileSync(join(dir, "agent", "settings.json"), settings);
		let systemPrompt = "";
		faux.setResponses([(ctx) => { systemPrompt = getCurrentSystemPrompt(ctx.messages); return msg("ok"); }]);
		await run({}, { settings: undefined });
		expect([existsSync(record), readdirSync(join(cwd, ".pi")).sort(), readdirSync(cwd), readdirSync(join(dir, "agent")).sort(), systemPrompt.includes("PROJECT SYSTEM PROMPT")])
			.toEqual([false, ["SYSTEM.md", "settings.json"], [".pi"], ["settings.json"], false]);
	});

	it("validates structured output, accepts corrected payloads, and re-prompts prose endings", async () => {
		const schema = { type: "object", properties: { verdict: { type: "string", enum: ["pass", "fail"] }, score: { type: "number" } }, required: ["verdict", "score"] };
		let rejectionText = "", reminder = "";
		faux.setResponses([
			msg([call("StructuredOutput", { verdict: "maybe" })]),
			(ctx) => { const last = ctx.messages.at(-1); if (last?.role === "toolResult") rejectionText = last.content.map((p) => p.type === "text" ? p.text : "").join(""); return msg([call("StructuredOutput", { verdict: "pass", score: 3 })]); },
			msg("reported"), msg("here is my answer in prose"),
			(ctx) => { const last = ctx.messages.at(-1); if (last?.role === "user") reminder = typeof last.content === "string" ? last.content : last.content.map((p) => p.type === "text" ? p.text : "").join(""); return msg([call("StructuredOutput", { ok: true })]); },
			msg("done"),
		]);
		expect((await run({ schema })).data).toEqual({ verdict: "pass", score: 3 });
		expect(rejectionText).toMatch(/score|verdict/);
		expect((await run({ schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } })).data).toEqual({ ok: true });
		expect(reminder).toContain("did not call StructuredOutput");
	});

	it.each([
		["three rejected tool calls", [badNum(), badNum(), badNum(), msg("never")], NUM_SCHEMA],
		["three prose endings", [msg("prose"), msg("prose"), msg("prose"), msg("prose")], { type: "object", properties: {} }],
	])("fails with invalid_output after %s", async (_label, responses, schema) => {
		faux.setResponses(responses);
		expect([(await rejection(run({ schema }))).errorClass, faux.state.callCount]).toEqual(["invalid_output", 3]);
	});

	it("counts rejected+prose and parallel rejected calls in one turn as one attempt each", async () => {
		const badId = (id: string) => call("StructuredOutput", { n: "not a number" }, { id });
		faux.setResponses([badNum(), msg("prose"), badNum(), msg("prose"), msg([call("StructuredOutput", { n: 1 })]), msg("done"), msg([badId("a"), badId("b"), badId("c")]), msg([call("StructuredOutput", { n: 2 })]), msg("done")]);
		expect([(await run({ schema: NUM_SCHEMA })).data, (await run({ schema: NUM_SCHEMA })).data]).toEqual([{ n: 1 }, { n: 2 }]);
	});

	it("does not re-prompt after watchdog failure and attaches transcripts to all failure classes", async () => {
		const ac = new AbortController();
		faux.setResponses([msg("prose"), msg("late"), msg("late")]);
		expect((await rejection(run({ signal: ac.signal, onEvent: (k) => { if (k === "agent_end") ac.abort(); }, schema: { type: "object", properties: {} } }))).message).toBe("aborted");
		await new Promise((d) => setTimeout(d, 100));
		expect(faux.state.callCount).toBe(1);

		const { stored, outputs } = makeOutputs();
		faux.setResponses([msg("", { stopReason: "error", errorMessage: "529 overloaded" }), badNum(), badNum(), badNum(), hang, hang]);
		const provider = await rejection(run({}, { outputs })), invalid = await rejection(run({ schema: NUM_SCHEMA }, { outputs })), stall = await rejection(run({ stallMs: 150 }, { outputs }));
		const c2 = new AbortController(), pending = run({ signal: c2.signal }, { outputs });
		setTimeout(() => c2.abort(), 100);
		const aborted = await rejection(pending);
		expect([provider, invalid, stall, aborted].map((e) => [e.errorClass, e.transcriptRef])).toEqual([["transient", "outputs/1.txt"], ["invalid_output", "outputs/2.txt"], ["stall", "outputs/3.txt"], ["fatal", "outputs/4.txt"]]);
		expect([aborted.message, JSON.parse(stored[1]!).filter((m: { role: string }) => m.role === "toolResult").length, JSON.parse(stored[2]!).map((m: { role: string }) => m.role).includes("user")]).toEqual(["aborted", 3, true]);
	});

	it("enforces stall, wall-clock timeout, large timer limits, and prompt/pre-aborted signals", async () => {
		faux.setResponses([hang]);
		const t0 = Date.now();
		expect((await rejection(run({ stallMs: 150, timeoutMs: 10_000 }))).errorClass).toBe("stall");
		expect(Date.now() - t0).toBeLessThan(3_000);

		const slow = fauxProvider({ api: "herder-slow-api", provider: "herder-slow", models: [{ id: "slow" }], tokensPerSecond: 40 });
		runtime.registerNativeProvider(slow.provider);
		slow.setResponses([msg("word ".repeat(400)), msg("word ".repeat(10))]);
		const events: string[] = [];
		expect((await rejection(run({ stallMs: 400, timeoutMs: 700, onEvent: (k) => events.push(k) }, { inheritModel: () => slow.getModel("slow") }))).errorClass).toBe("timeout");
		expect(events.filter((k) => k === "message_update").length).toBeGreaterThan(3);
		expect((await run({ timeoutMs: 2 ** 40, stallMs: 2 ** 40 }, { inheritModel: () => slow.getModel("slow") })).text).toBe("word ".repeat(10).trim());

		let providerSignal: AbortSignal | undefined;
		faux.setResponses([(c, o) => { providerSignal = o?.signal; return (hang as Extract<FauxResponseStep, Function>)(c, o, faux.state, faux.getModel()); }]);
		const ac = new AbortController(), active = run({ signal: ac.signal });
		await new Promise((d) => setTimeout(d, 100));
		const t1 = Date.now(); ac.abort();
		expect(await rejection(active)).toMatchObject({ errorClass: "fatal", message: "aborted" });
		expect([Date.now() - t1 < 2_000, providerSignal?.aborted]).toEqual([true, true]);

		const callsBefore = faux.state.callCount, pre = new AbortController(); pre.abort();
		expect([(await rejection(run({ signal: pre.signal }))).errorClass, faux.state.callCount]).toEqual(["fatal", callsBefore]);
	});

	it.each<[string, ErrorClass]>([
		["429 Too Many Requests: rate limit exceeded", "rate_limit"], ["401 Unauthorized: invalid x-api-key", "auth"],
		["529 overloaded_error", "transient"], ["You exceeded your current quota, please check your plan and billing details", "usage_limit"],
		["context window exceeded by the request", "fatal"],
	])("classifies a run ending with provider error %j", async (message, errorClass) => {
		faux.setResponses([msg("", { stopReason: "error", errorMessage: message })]);
		expect(await rejection(run())).toMatchObject({ errorClass, message });
	});

	it("resolves models/thinking, fails fatally on bad inputs, scopes context files, and disposes sessions", async () => {
		const seen: { model: string; reasoning: unknown }[] = [];
		const record: FauxResponseStep = (_c, o, _s, m) => { seen.push({ model: m.id, reasoning: o?.reasoning }); return msg("ok"); };
		faux.setResponses([record, record, record]);
		await run();
		await run({ role: { ...fakeRole("worker"), model: "herder-faux/other", thinking: "high" } });
		await run({ role: { ...fakeRole("worker"), thinking: "minimal" }, effort: "medium" });
		expect(seen).toEqual([{ model: "main", reasoning: "low" }, { model: "other", reasoning: "high" }, { model: "main", reasoning: "medium" }]);

		const beforeBad = faux.state.callCount;
		for (const bad of [{ role: { ...fakeRole("worker"), model: "herder-faux/missing" } }, { effort: "extreme" }, { schema: { type: "string" } }])
			expect((await rejection(run(bad))).errorClass).toBe("fatal");
		expect(faux.state.callCount).toBe(beforeBad);

		writeFileSync(join(dir, "AGENTS.md"), "MAIN CHECKOUT RULES");
		writeFileSync(join(cwd, "AGENTS.md"), "WORKTREE RULES");
		writeFileSync(join(dir, "agent", "AGENTS.md"), "GLOBAL RULES");
		let prompt = "";
		faux.setResponses([(c) => { prompt = getCurrentSystemPrompt(c.messages); return msg("ok"); }]);
		await run({ role: { ...fakeRole("worker"), prompt: "ROLE PROMPT TEXT" } });
		expect([prompt.includes("WORKTREE RULES"), prompt.includes("GLOBAL RULES"), prompt.includes("ROLE PROMPT TEXT"), prompt.includes("MAIN CHECKOUT RULES")]).toEqual([true, true, true, false]);

		const dispose = vi.spyOn(AgentSession.prototype, "dispose");
		try {
			faux.setResponses([msg("ok"), msg("", { stopReason: "error", errorMessage: "503" }), hang]);
			await run(); await rejection(run()); await rejection(run({ stallMs: 100 }));
			expect(dispose).toHaveBeenCalledTimes(3);
		} finally { dispose.mockRestore(); }
	});

	it("persists sessions with session-link entry and keeps sessions in memory without a run", async () => {
		const store = createRun(join(dir, "common"), { title: "t", base: "b0", repo: join(dir, "myrepo") }), seen: StepSessionInfo[] = [];
		faux.setResponses([msg("ok"), msg("ok"), msg("ok")]);
		await run({ step: { key: "impl-0", id: "impl", task: "T1", attempt: 2, launch: 1 }, onSession: (i) => seen.push(i) }, { sessions: { dir: store.paths.sessions, runId: store.runId, repo: "myrepo", parentSessionId: "main-session" } });
		const [fileName] = readdirSync(store.paths.sessions), file = join(store.paths.sessions, fileName!);
		expect([readdirSync(store.paths.sessions).length, seen]).toEqual([1, [{ id: expect.any(String), file }]]);
		const entries = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
		const link = entries.findIndex((e) => e.type === "custom" && e.customType === "pi-extensions.session-link");
		const prompt = entries.findIndex((e) => e.type === "message" && e.message.role === "user");
		expect([entries[0], link > 0 && link < prompt, entries[link].data, entries.filter((e) => e.type === "message" && e.message.role !== "system").map((e) => e.message.role)]).toMatchObject([
			{ type: "session", id: seen[0]!.id }, true,
			{ kind: "herder-step", parentSessionId: "main-session", agentType: "worker", description: "T1", herder: { runId: store.runId, stepKey: "impl-0", stepId: "impl", task: "T1", role: "worker", attempt: 2, launch: 1, repo: "myrepo" } },
			["user", "assistant"],
		]);

		const memSeen: StepSessionInfo[] = [], sessions = join(dir, "sessions");
		await run({ onSession: (i) => memSeen.push(i) });
		expect(memSeen).toEqual([{ id: expect.any(String) }]);
		await run({ role: fakeRole("verifier") }, { sessions: { dir: sessions, runId: "20260101-000000-abcd", repo: "r" } });
		const vLink = readFileSync(join(sessions, readdirSync(sessions)[0]!), "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.customType === "pi-extensions.session-link");
		expect(vLink.data).toEqual({ kind: "herder-step", agentType: "verifier", herder: { runId: "20260101-000000-abcd", stepKey: "verifier", stepId: "verifier", role: "verifier", attempt: 1, repo: "r" } });
	});

	it("loads child-session hooks, shuts them down, keeps fffind/ffgrep active, and locates modelRuntimeOf", async () => {
		const hookLog: string[] = [];
		const lifecycleHook = (pi: ExtensionAPI) => {
			pi.on("session_start", (_e, ctx) => { hookLog.push(`start:${ctx.sessionManager.getSessionFile() ? "file" : "memory"}`); });
			pi.on("before_provider_request", () => { hookLog.push("request"); });
			pi.on("turn_end", () => { hookLog.push("turn"); });
			pi.on("session_shutdown", () => { hookLog.push("shutdown"); });
		};
		await withGlobalKey(HOOKS_KEY, new Set<unknown>([{ name: "test-hook", extensionFactory: lifecycleHook }, { name: "broken" }]), async () => {
			faux.setResponses([msg("ok")]);
			expect((await run({}, { sessions: { dir: join(dir, "sessions"), runId: "20260101-000000-abcd", repo: "r" } })).text).toBe("ok");
			expect([hookLog[0], hookLog.includes("turn"), hookLog.at(-1)]).toEqual(["start:file", true, "shutdown"]);
		});

		const fffHook = (pi: ExtensionAPI) => {
			for (const name of ["fffind", "ffgrep", "fff_extra"])
				pi.registerTool({ name, label: name, description: name, parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }) });
			pi.on("session_start", () => { pi.setActiveTools([...new Set([...pi.getActiveTools(), "fffind", "ffgrep", "fff_extra"])]); });
		};
		await withGlobalKey(HOOKS_KEY, new Set<unknown>([{ name: "fff", extensionFactory: fffHook }]), async () => {
			const seen: string[][] = [];
			const record: FauxResponseStep = (c) => { seen.push(toolNames(c)); return msg("ok"); };
			faux.setResponses([record, (c) => { seen.push(toolNames(c)); return msg([call("StructuredOutput", {})]); }, msg("ok"), record, record]);
			await run({ role: { ...fakeRole("explorer"), write: false, tools: ["read", "grep", "find", "ls", "bash"] } });
			await run({ role: { ...fakeRole("worker"), write: true, tools: ["read", "edit", "write", "bash", "grep", "find", "ls"] }, schema: { type: "object", properties: {} } });
			await run({ role: { ...fakeRole("reviewer"), write: false, tools: ["read", "grep"] } });
			await run({ role: fakeRole("reviewer") });
			expect(seen).toEqual([
				["bash", "fffind", "ffgrep", "find", "grep", "ls", "read"],
				["StructuredOutput", "bash", "edit", "fffind", "ffgrep", "find", "grep", "ls", "read", "write"],
				["ffgrep", "grep", "read"], ["bash", "read"],
			]);
		});

		expect([modelRuntimeOf(new ModelRegistry(runtime)), modelRuntimeOf({ runtime }), modelRuntimeOf({}), modelRuntimeOf(undefined)]).toEqual([runtime, runtime, undefined, undefined]);
	});
});
