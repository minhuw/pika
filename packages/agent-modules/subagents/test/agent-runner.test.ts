import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempEnv, mockPi as pi } from "./helpers/suite-a-fixtures.js";

const {
	createAgentSession,
	defaultResourceLoaderCtor,
	loaderExtensionsRef,
	getAgentDir,
	sessionManagerInMemory,
	sessionManagerCreate,
	sessionManagerOpen,
	sessionManagerForkFrom,
	settingsManagerCreate,
	settingsManagerGetSessionDir,
	defaultAgentCfg,
} = vi.hoisted(() => {
	const settingsManagerGetSessionDir = vi.fn(() => undefined as string | undefined);
	return {
		createAgentSession: vi.fn(),
		defaultResourceLoaderCtor: vi.fn(),
		loaderExtensionsRef: {
			current: { extensions: [], errors: [], runtime: {} } as {
				extensions: Array<{ path: string; tools: Map<string, unknown> }>;
				errors: Array<{ path: string; error: string }>;
				runtime: Record<string, unknown>;
			},
		},
		getAgentDir: vi.fn(() => "/mock/agent-dir"),
		sessionManagerInMemory: vi.fn(() => ({ kind: "memory-session-manager" })),
		sessionManagerCreate: vi.fn(() => ({ kind: "persistent-session-manager" })),
		sessionManagerOpen: vi.fn((_path: string, _dir?: string) => ({
			kind: "reopened-session-manager",
			getHeader: () => ({ parentSession: "/sessions/parent.jsonl" }),
			getCwd: () => "/child-cwd",
		})),
		sessionManagerForkFrom: vi.fn(() => ({ kind: "forked-session-manager" })),
		settingsManagerGetSessionDir,
		settingsManagerCreate: vi.fn(() => ({ kind: "settings-manager", getSessionDir: settingsManagerGetSessionDir })),
		defaultAgentCfg: () => ({
			name: "recon",
			description: "recon",
			builtinToolNames: ["read"],
			extensions: false,
			skills: false,
			systemPrompt: "You are recon.",
			promptMode: "replace",
			inheritContext: false,
			runInBackground: false,
			isolated: false,
		}),
	};
});

vi.mock("@earendil-works/pi-coding-agent", async () => ({
	...(await vi.importActual<any>("@earendil-works/pi-coding-agent")),
	createAgentSession,
	createMcpExtension: () => () => {},
	createCodemodeExtension: () => () => {},
	createToolSearchExtension: () => () => {},
	defineTool: (definition: unknown) => definition,
	DefaultResourceLoader: class {
		opts: any;
		constructor(options: any) {
			this.opts = options;
			defaultResourceLoaderCtor(options);
		}
		async reload() {
			if (this.opts.noExtensions) loaderExtensionsRef.current = { extensions: [], errors: [], runtime: {} };
			else if (this.opts.extensionsOverride) loaderExtensionsRef.current = this.opts.extensionsOverride(loaderExtensionsRef.current);
		}
		getExtensions() {
			return loaderExtensionsRef.current;
		}
	},
	getAgentDir,
	SessionManager: {
		inMemory: sessionManagerInMemory,
		create: sessionManagerCreate,
		open: sessionManagerOpen,
		forkFrom: sessionManagerForkFrom,
	},
	SettingsManager: { create: settingsManagerCreate },
}));

vi.mock("../src/agent-types.js", () => ({
	BUILTIN_TOOL_NAMES: ["read", "bash", "edit", "write", "grep", "find", "ls"],
	getConfig: vi.fn(() => ({
		displayName: "recon",
		description: "recon",
		builtinToolNames: ["read"],
		extensions: false,
		skills: false,
		promptMode: "replace",
	})),
	getAgentConfig: vi.fn(() => defaultAgentCfg()),
	getMemoryToolNames: vi.fn(() => []),
	getReadOnlyMemoryToolNames: vi.fn(() => []),
	getToolNamesForType: vi.fn(() => ["read"]),
}));

vi.mock("../src/env.js", () => ({ detectEnv: vi.fn(async () => ({ isGitRepo: false, branch: "", platform: "linux" })) }));
vi.mock("../src/prompts.js", () => ({
	buildAgentPrompt: vi.fn(() => "system prompt"),
	inheritableParentPrompt: vi.fn((rendered: string) => rendered),
}));
vi.mock("../src/memory.js", () => ({ buildMemoryBlock: vi.fn(() => ""), buildReadOnlyMemoryBlock: vi.fn(() => "") }));
vi.mock("../src/skill-loader.js", () => ({ preloadSkills: vi.fn(() => []) }));
vi.mock("../src/nested-tools.js", () => ({
	getMaxSubagentDepth: vi.fn(() => 2),
	createNestedSubagentTools: vi.fn(() => [{ name: "Agent" }, { name: "get_subagent_result" }, { name: "steer_subagent" }]),
}));

import {
	extensionCanonicalName,
	extensionCanonicalNames,
	getAgentConversation,
	getDefaultMaxTurns,
	getGraceTurns,
	parseExtensionsSpec,
	parseExtSelectors,
	type RunOptions,
	resolveDefaultModel,
	resolveEffectiveMaxTurns,
	resolvePinnedCouncilModel,
	resumeAgent,
	runAgent,
	SUBAGENT_TOOL_NAMES,
	setDefaultMaxTurns,
	setGraceTurns,
	setRememberAgents,
} from "../src/agent-runner.js";
import { getAgentConfig, getConfig, getToolNamesForType } from "../src/agent-types.js";
import { DEFAULT_AGENTS } from "../src/default-agents.js";
import { createNestedSubagentTools } from "../src/nested-tools.js";
import { buildAgentPrompt } from "../src/prompts.js";
import { compileJsonSchema } from "../src/workflow/json-schema.js";

const BUILTINS_7 = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const STRUCTURED = (() => {
	const c = compileJsonSchema({ type: "object", properties: { answer: { type: "string" } }, required: ["answer"] });
	if (!c.ok) throw new Error(c.message);
	return c.compiled;
})();

const ctx = {
	cwd: "/tmp",
	model: undefined,
	modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
	getSystemPrompt: vi.fn(() => "parent prompt"),
	isProjectTrusted: vi.fn(() => true),
	sessionManager: { getBranch: vi.fn(() => []), getSessionFile: vi.fn(() => "/sessions/parent.jsonl") },
} as any;

let lastSession: ReturnType<typeof createSession>["session"] | undefined;

const baseCfg = {
	description: "Test",
	builtinToolNames: BUILTINS_7,
	extensions: true as boolean | string[],
	skills: false as boolean | string[],
	promptMode: "replace" as const,
};
const makeConfig = (o: Record<string, unknown> = {}) => ({ displayName: "test-agent", ...baseCfg, ...o });
const makeAgentConfig = (o: Record<string, unknown> = {}) => ({
	name: "test-agent",
	...baseCfg,
	systemPrompt: "Test.",
	inheritContext: false,
	runInBackground: false,
	...o,
});

const normExtPath = (k: string) => (k.includes("/") || k.includes(":") || k.startsWith("<") ? k : `/ext/${k}.ts`);
function withExtensions(spec: Record<string, string[]>) {
	loaderExtensionsRef.current = {
		extensions: Object.entries(spec).map(([k, tools]) => ({ path: normExtPath(k), tools: new Map(tools.map((n) => [n, {}])) })),
		errors: [],
		runtime: {},
	};
}

function mockRegistry(opts: Record<string, any>): string[] {
	const excluded = new Set<string>(opts.excludeTools ?? []);
	const customNames: string[] = (opts.customTools ?? []).map((t: any) => t.name);
	const all: string[] = opts.tools
		? [...opts.tools, ...customNames]
		: [...BUILTINS_7, ...loaderExtensionsRef.current.extensions.flatMap((e) => [...e.tools.keys()]), ...customNames];
	return [...new Set(all)].filter((t) => !excluded.has(t));
}

const txtMsg = (text: string, extra: Record<string, unknown> = {}) => ({ role: "assistant", content: [{ type: "text", text }], ...extra });

function createSession(finalText = "OK") {
	const listeners: Array<(event: any) => void> = [];
	let activeToolNames = ["read", "bash", "edit", "write"];
	const session = {
		messages: [] as any[],
		subscribe: vi.fn((l: (event: any) => void) => (listeners.push(l), () => {})),
		prompt: vi.fn(async (_text?: string, _options?: any): Promise<void> => {
			session.messages.push(txtMsg(finalText));
		}),
		abort: vi.fn(),
		steer: vi.fn(),
		getActiveToolNames: vi.fn(() => activeToolNames),
		setActiveToolsByName: vi.fn((names: string[]): void => {
			activeToolNames = [...names];
		}),
		getAllTools: vi.fn(() => {
			const opts = createAgentSession.mock.calls[0]?.[0];
			return opts ? mockRegistry(opts).map((name) => ({ name })) : [];
		}),
		getToolDefinition: vi.fn((_name: string): Record<string, unknown> | undefined => undefined),
		agent: { beforeToolCall: undefined } as { beforeToolCall?: (context: any, signal?: any) => Promise<any> },
		setSessionName: vi.fn(),
		bindExtensions: vi.fn(async () => {}),
		dispose: vi.fn(),
	};
	lastSession = session;
	return { session, listeners };
}

function prepareSession(finalText = "OK") {
	const created = createSession(finalText);
	createAgentSession.mockResolvedValue({ session: created.session });
	return created;
}

function setupAgent(
	overrides: Record<string, unknown> = {},
	opts: { toolNames?: string[] | null; ext?: Record<string, string[]>; finalText?: string } = {},
) {
	vi.mocked(getConfig).mockReturnValueOnce(makeConfig(overrides));
	vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig(overrides));
	if (opts.toolNames !== null) {
		vi.mocked(getToolNamesForType).mockReturnValueOnce(
			opts.toolNames ?? (overrides.builtinToolNames as string[] | undefined) ?? BUILTINS_7,
		);
	}
	if (opts.ext) withExtensions(opts.ext);
	return prepareSession(opts.finalText);
}

const runRecon = (opts: Partial<RunOptions> = {}, prompt = "go", c = ctx) => runAgent(c, "recon", prompt, { pi, ...opts });
const emit = (listeners: Array<(e: any) => void>, ...events: any[]) => {
	for (const event of events) for (const l of [...listeners]) l(event);
};
const nestedRuntime = (extra: Record<string, unknown> = {}) => ({ manager: {} as any, parentAgentId: "parent", depth: 1, ...extra });
const beforeCall = (s: ReturnType<typeof createSession>["session"], name: string) => s.agent.beforeToolCall?.({ toolCall: { name } });
const activityErrors = (fn: ReturnType<typeof vi.fn>, prefix = "extension-error:"): string[] =>
	fn.mock.calls.map((c) => c[0]?.toolName).filter((n): n is string => typeof n === "string" && n.startsWith(prefix));

const lastSessionOpts = (): Record<string, any> => createAgentSession.mock.calls[0][0];
const lastLoaderOpts = (): Record<string, unknown> => defaultResourceLoaderCtor.mock.calls[0][0];
const lastPromptExtras = (): Record<string, unknown> => vi.mocked(buildAgentPrompt).mock.lastCall![4] as Record<string, unknown>;
const lastToolsPassed = (): string[] => lastSessionOpts().tools ?? lastSession?.getActiveToolNames() ?? [];
const customToolNames = (): string[] => ((lastSessionOpts().customTools ?? []) as { name: string }[]).map((t) => t.name);
function customTool(name: string): { execute(id: string, params: unknown): Promise<unknown> } {
	const tool = ((lastSessionOpts().customTools ?? []) as { name: string }[]).find((t) => t.name === name);
	if (!tool) throw new Error(`no customTool named ${name}`);
	return tool as unknown as { execute(id: string, params: unknown): Promise<unknown> };
}

interface ScopeCheck {
	has?: string[];
	lacks?: string[];
	exact?: string[];
	override?: boolean;
	noExt?: boolean;
	addPaths?: string[] | null;
	err?: string | null;
	res?: string;
}

async function runScope(
	overrides: Record<string, unknown>,
	ext: Record<string, string[]>,
	check: ScopeCheck,
	runOpts: Partial<RunOptions> = {},
) {
	setupAgent(overrides, { ext });
	const onToolActivity = vi.fn();
	const result = await runRecon({ onToolActivity, ...runOpts });
	if (check.res !== undefined) expect(result.responseText).toBe(check.res);
	const tools = lastToolsPassed();
	if (check.exact) expect(tools).toEqual(check.exact);
	for (const t of check.has ?? []) expect(tools).toContain(t);
	for (const t of check.lacks ?? []) expect(tools).not.toContain(t);
	if (check.override === true) expect(lastLoaderOpts().extensionsOverride).toBeDefined();
	if (check.override === false) expect(lastLoaderOpts().extensionsOverride).toBeUndefined();
	if (check.noExt !== undefined) expect(lastLoaderOpts().noExtensions).toBe(check.noExt);
	if (check.addPaths === null) expect(lastLoaderOpts().additionalExtensionPaths).toBeUndefined();
	else if (check.addPaths) expect(lastLoaderOpts().additionalExtensionPaths).toEqual(check.addPaths);
	if (check.err === null) expect(activityErrors(onToolActivity)).toEqual([]);
	else if (check.err !== undefined) expect(activityErrors(onToolActivity)).toEqual([expect.stringContaining(check.err)]);
}

beforeEach(() => {
	createAgentSession.mockReset();
	for (const m of [
		defaultResourceLoaderCtor,
		getAgentDir,
		sessionManagerInMemory,
		sessionManagerCreate,
		sessionManagerOpen,
		sessionManagerForkFrom,
		settingsManagerCreate,
		vi.mocked(createNestedSubagentTools),
	])
		m.mockClear();
	setRememberAgents(true);
	settingsManagerGetSessionDir.mockReset().mockReturnValue(undefined);
	loaderExtensionsRef.current = { extensions: [], errors: [], runtime: {} };
	lastSession = undefined;
});

describe("agent-runner final output capture", () => {
	it("returns the final assistant text even when no text_delta events were streamed", async () => {
		prepareSession("LOCKED");
		expect((await runRecon({}, "Say LOCKED")).responseText).toBe("LOCKED");
	});

	it("binds extensions before prompting", async () => {
		const { session } = prepareSession("BOUND");
		await runRecon({}, "Say BOUND");
		expect(session.bindExtensions).toHaveBeenCalledTimes(1);
		expect(session.bindExtensions).toHaveBeenCalledWith(expect.objectContaining({ onError: expect.any(Function) }));
		expect(session.bindExtensions.mock.invocationCallOrder[0]).toBeLessThan(session.prompt.mock.invocationCallOrder[0]);
	});

	it("passes effective cwd and agentDir to the loader and settings manager", async () => {
		prepareSession("CONFIGURED");
		await runRecon({ cwd: "/tmp/worktree" }, "Say CONFIGURED");
		expect(getAgentDir).toHaveBeenCalledTimes(1);
		expect(defaultResourceLoaderCtor).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/tmp/worktree", agentDir: "/mock/agent-dir" }));
		expect(settingsManagerCreate).toHaveBeenCalledWith("/tmp/worktree", "/mock/agent-dir", { projectTrusted: true });
		expect(sessionManagerCreate).toHaveBeenCalledWith("/tmp/worktree", undefined, expect.anything());
		expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/tmp/worktree", agentDir: "/mock/agent-dir" }));
	});

	it("carries the parent's project-trust decision into the child's settings and loader", async () => {
		prepareSession("UNTRUSTED");
		ctx.isProjectTrusted.mockReturnValueOnce(false);
		await runRecon();
		expect(settingsManagerCreate).toHaveBeenCalledWith(expect.any(String), "/mock/agent-dir", { projectTrusted: false });
		const settingsManager = settingsManagerCreate.mock.results[0].value;
		expect(lastLoaderOpts().settingsManager).toBe(settingsManager);
		expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ settingsManager }));
	});

	it("a cross-directory spawn keeps the parent project's settings but reports its cwd untrusted", async () => {
		prepareSession("CROSS");
		await runRecon({ cwd: "/target", configCwd: "/project" });
		expect(settingsManagerCreate).toHaveBeenCalledTimes(2);
		for (const call of settingsManagerCreate.mock.calls) expect(call).toEqual(["/project", "/mock/agent-dir", { projectTrusted: true }]);
		const sm = lastSessionOpts().settingsManager;
		expect(sm).not.toBe(lastLoaderOpts().settingsManager);
		expect(sm.isProjectTrusted()).toBe(false);
	});

	it("forwards pi's built-in extensions to the child loader, as pi's CLI does", async () => {
		prepareSession("BUILTINS");
		await runRecon({}, "Say BUILTINS");
		const factories = lastLoaderOpts().extensionFactories as Array<{ name: string; factory: unknown }>;
		expect(factories.map((f) => f.name)).toEqual(["codemode", "tool-search", "mcp"]);
		for (const f of factories) {
			expect(f).toMatchObject({ builtin: true, replaceable: true });
			expect(typeof f.factory).toBe("function");
		}
	});

	it("forwards worktreeBase to the prompt builder, and omits it otherwise", async () => {
		prepareSession("ISOLATED");
		await runRecon({ cwd: "/wt/copy", worktreeBase: "/repo" }, "Say ISOLATED");
		expect(lastPromptExtras()).toMatchObject({ worktreeBase: "/repo" });
		await runRecon({}, "Say ISOLATED");
		expect(lastPromptExtras()).not.toHaveProperty("worktreeBase");
	});

	it("marks a workflow child so its prompt says the final text is the return value", async () => {
		prepareSession("RAW");
		await runRecon({ workflow: true }, "List the files");
		expect(lastPromptExtras()).toMatchObject({ workflowChild: true });
		await runRecon({}, "List the files");
		expect(lastPromptExtras()).not.toHaveProperty("workflowChild");
	});

	it("leaves the block off a schema-bearing child, which answers through StructuredOutput", async () => {
		prepareSession("RAW");
		await runRecon({ workflow: true, structuredOutput: { schema: { type: "object" }, check: () => true } }, "List the files");
		expect(lastPromptExtras()).not.toHaveProperty("workflowChild");
	});

	it.each<[string, boolean]>([
		["passes the parent model runtime through the Pi 1.3 SDK boundary", true],
		["omits modelRuntime when the legacy registry does not expose one", false],
	])("%s", async (_label, hasRuntime) => {
		prepareSession("OK");
		const modelRuntime = { getAuth: vi.fn(), hasConfiguredAuth: vi.fn() };
		const c = hasRuntime ? { ...ctx, modelRegistry: { ...ctx.modelRegistry, runtime: modelRuntime } } : ctx;
		await runRecon({}, "go", c);
		if (hasRuntime) expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ modelRuntime }));
		else expect(lastSessionOpts()).not.toHaveProperty("modelRuntime");
	});

	it("suppresses AGENTS.md/CLAUDE.md/APPEND_SYSTEM.md for subagents", async () => {
		prepareSession("ISOLATED");
		await runRecon({}, "Say ISOLATED");
		expect(defaultResourceLoaderCtor).toHaveBeenCalledWith(
			expect.objectContaining({ noContextFiles: true, appendSystemPromptOverride: expect.any(Function) }),
		);
		expect((lastLoaderOpts().appendSystemPromptOverride as (s: string[]) => string[])(["would-be-loaded"])).toEqual([]);
	});

	it("resumeAgent also falls back to the final assistant message text", async () => {
		const { session } = createSession("RESUMED");
		const result = await resumeAgent(session as any, "Continue", { type: "recon" });
		expect([result.text, result.failure]).toEqual(["RESUMED", undefined]);
	});

	it("sets the agent name as session name before binding extensions", async () => {
		const { session } = prepareSession("NAMED");
		await runRecon();
		expect(session.setSessionName).toHaveBeenCalledWith("recon");
		expect(session.setSessionName.mock.invocationCallOrder[0]).toBeLessThan(session.bindExtensions.mock.invocationCallOrder[0]);
	});

	it("suffixes the session name with a short agentId so parallel spawns are distinguishable", async () => {
		const { session } = prepareSession("NAMED");
		await runRecon({ agentId: "a1b2c3d4e5f6" });
		expect(session.setSessionName).toHaveBeenCalledWith("recon#a1b2c3d4");
	});
});

describe("agent-runner failed-final-turn detection (#144)", () => {
	const errText = "retries exhausted: 529 overloaded";
	const errFinal = { role: "assistant", content: [], stopReason: "error", errorMessage: errText };
	const toolRes = { role: "toolResult", content: [] };
	const prevAns = txtMsg("PREVIOUS ANSWER", { stopReason: "stop" });
	const emptyStop = (stopReason: string) => ({ role: "assistant", content: [], stopReason });
	const partialErr = txtMsg("truncated answ", { stopReason: "error", errorMessage: "stream ended before message_stop" });
	const lenText = txtMsg("truncated but useful answer", { stopReason: "length" });

	function sessionEnding(...messages: any[]) {
		const { session } = createSession("");
		session.prompt = vi.fn(async () => void session.messages.push(...messages)) as any;
		return session;
	}

	it.each<[string, any[], string | undefined, string?]>([
		["empty provider error", [errFinal], errText],
		["earlier turn text + final error (no masking)", [txtMsg("partial progress"), toolRes, errFinal], errText, "partial progress"],
		["partial text in same final error message", [partialErr], "stream ended before message_stop", "truncated answ"],
		["token limit with no text (#144 residual)", [emptyStop("length")], "run hit the output token limit before producing any text"],
		["length stop with text completes", [lenText], undefined, "truncated but useful answer"],
		[
			"empty final turn with clean stop (walk-back preserved)",
			[txtMsg("did the work"), toolRes, emptyStop("stop")],
			undefined,
			"did the work",
		],
	])("%s", async (_label, messages, expectedFailure, expectedText) => {
		createAgentSession.mockResolvedValue({ session: sessionEnding(...messages) });
		const result = await runRecon();
		expect(result.failure).toBe(expectedFailure);
		if (expectedText !== undefined) expect(result.responseText).toBe(expectedText);
	});

	it.each<[string, any[], string, any[], string?]>([
		["resumeAgent applies same rule", [], "Continue", [errFinal]],
		[
			"empty failed resume does not leak prior answer (#144)",
			[{ role: "user", content: "first question" }, prevAns],
			"follow-up",
			[{ role: "user", content: "follow-up" }, errFinal],
			"",
		],
		["failed resume returns only its own partial text", [prevAns], "go", [txtMsg("new partial"), toolRes, errFinal], "new partial"],
	])("%s", async (_label, prior, prompt, appended, expectedText) => {
		const session = sessionEnding(...appended);
		session.messages.push(...prior);
		const result = await resumeAgent(session as any, prompt, { type: "recon" });
		expect(result.failure).toBe(errText);
		if (expectedText !== undefined) expect(result.text).toBe(expectedText);
	});

	it("collector: a toolResult/user message_start no longer wipes collected assistant text", async () => {
		const { session, listeners } = prepareSession("");
		session.prompt = vi.fn(async () =>
			emit(
				listeners,
				{ type: "message_start", message: { role: "assistant" } },
				{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "STREAMED" } },
				{ type: "message_start", message: { role: "toolResult" } },
				{ type: "message_start", message: { role: "user" } },
			),
		) as any;
		expect((await runRecon()).responseText).toBe("STREAMED");
	});
});

describe("agent-runner usage callback wiring", () => {
	const msgEnd = (usage: any) => ({ type: "message_end", message: { role: "assistant", usage } });
	const u1 = { input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: { total: 0.002 } };
	const u2 = { input: 200, output: 80, cacheWrite: 20, cacheRead: 1800, cost: { total: 0.004 } };
	const e1 = { input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: 0.002 };
	const e2 = { input: 200, output: 80, cacheWrite: 20, cacheRead: 1800, cost: 0.004 };

	it.each<[string, any[], any[]]>([
		["forwards full usage from message_end events", [u1, u2], [e1, e2]],
		[
			"normalizes partial usage objects to 0 for missing fields",
			[{ input: 50 }],
			[{ input: 50, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 }],
		],
		["skips the callback when message_end has no usage field", [undefined], []],
	])("runAgent %s", async (_label, usages, expected) => {
		const { session, listeners } = prepareSession("OK");
		const cb = vi.fn();
		session.prompt = vi.fn(async () => {
			emit(listeners, ...usages.map(msgEnd));
			session.messages.push(txtMsg("OK"));
		});
		await runRecon({ onAssistantUsage: cb });
		expect(cb.mock.calls.map(([u]) => u)).toEqual(expected);
	});

	it("resumeAgent forwards usage on message_end the same way", async () => {
		const { session, listeners } = createSession("RESUMED");
		const seen: any[] = [];
		session.prompt = vi.fn(async () => {
			emit(listeners, msgEnd({ input: 10, output: 20, cacheWrite: 5, cacheRead: 90, cost: { total: 0.001 } }));
			session.messages.push(txtMsg("RESUMED"));
		});
		await resumeAgent(session as any, "continue", { type: "recon", onAssistantUsage: (u) => seen.push(u) });
		expect(seen).toEqual([{ input: 10, output: 20, cacheWrite: 5, cacheRead: 90, cost: 0.001 }]);
	});

	it("forwards compaction_end events to onCompaction (only when not aborted)", async () => {
		const { session, listeners } = prepareSession("OK");
		const seen: any[] = [];
		session.prompt = vi.fn(async () => {
			emit(
				listeners,
				{ type: "compaction_end", aborted: false, reason: "threshold", result: { tokensBefore: 12345 } },
				{ type: "compaction_end", aborted: true, reason: "manual", result: { tokensBefore: 99999 } },
			);
			session.messages.push(txtMsg("OK"));
		});
		await runRecon({ onCompaction: (info) => seen.push(info) });
		expect(seen).toEqual([{ reason: "threshold", tokensBefore: 12345 }]);
	});
});

describe("getAgentConversation", () => {
	const conv = (messages: unknown[]) => getAgentConversation({ messages } as never);

	it.each<[string, unknown[], string]>([
		["empty session returns empty string", [], ""],
		[
			"user + assistant exchange joined by blank lines",
			[{ role: "user", content: "hi" }, txtMsg("hello")],
			"[User]: hi\n\n[Assistant]: hello",
		],
		["accepts user content-blocks", [{ role: "user", content: [{ type: "text", text: "from blocks" }] }], "[User]: from blocks"],
	])("%s", (_label, messages, expected) => {
		expect(conv(messages)).toBe(expected);
	});

	it("emits a [Tool Calls] block listing each toolCall by name or toolName, falling back to 'unknown'", () => {
		const content = [
			{ type: "text", text: "calling tools" },
			{ type: "toolCall", name: "search" },
			{ type: "toolCall", toolName: "edit" },
			{ type: "toolCall" },
		];
		const out = conv([{ role: "assistant", content }]);
		expect(out).toContain("[Assistant]: calling tools");
		expect(out).toContain("[Tool Calls]:\n  Tool: search\n  Tool: edit\n  Tool: unknown");
	});

	it("truncates toolResult content beyond 200 chars and tags it with the tool name", () => {
		const out = conv([{ role: "toolResult", toolName: "bash", content: [{ type: "text", text: "x".repeat(300) }] }]);
		expect(out.startsWith("[Tool Result (bash)]: ")).toBe(true);
		expect(out.endsWith("...")).toBe(true);
		expect(out.length).toBe("[Tool Result (bash)]: ".length + 200 + 3);
	});

	it("emits [Tool Calls] but no [Assistant] when the assistant only made tool calls", () => {
		const out = conv([
			{ role: "user", content: "do it" },
			{ role: "assistant", content: [{ type: "toolCall", name: "search" }] },
		]);
		expect(out).toContain("[User]: do it");
		expect(out).not.toContain("[Assistant]:");
		expect(out).toContain("[Tool Calls]:\n  Tool: search");
	});
});

describe("agent-runner session persistence", () => {
	const runWithCfg = (overrides: Record<string, unknown> = {}, runOpts: Partial<RunOptions> = {}, prompt = "go") => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig(overrides));
		prepareSession("OK");
		return runRecon(runOpts, prompt);
	};
	const mockOpenHeader = (header: Record<string, unknown>) =>
		sessionManagerOpen.mockReturnValueOnce({
			kind: "reopened-session-manager",
			getHeader: () => header,
			getCwd: () => "/child-cwd",
		} as any);

	it.each<[string, boolean, Record<string, unknown>, Partial<RunOptions>, "persist" | "memory"]>([
		["persists by default, so a handle can reopen later", true, {}, {}, "persist"],
		["keeps session in memory when rememberAgents is off", false, {}, {}, "memory"],
		["leaves a nested child in memory", true, {}, { nested: true }, "memory"],
		["persists a nested child when frontmatter asks", true, { persistSession: true }, { nested: true }, "persist"],
	])("%s", async (_label, remember, overrides, runOpts, mode) => {
		setRememberAgents(remember);
		await runWithCfg(overrides, runOpts);
		if (mode === "persist") {
			expect(sessionManagerInMemory).not.toHaveBeenCalled();
			expect(sessionManagerCreate).toHaveBeenCalled();
			expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ sessionManager: { kind: "persistent-session-manager" } }));
		} else {
			expect(sessionManagerInMemory).toHaveBeenCalledWith("/tmp");
			expect(sessionManagerCreate).not.toHaveBeenCalled();
		}
	});

	it("lets frontmatter override rememberAgents in both directions", async () => {
		await runWithCfg({ persistSession: false });
		expect(sessionManagerInMemory).toHaveBeenCalled();
		expect(sessionManagerCreate).not.toHaveBeenCalled();

		sessionManagerInMemory.mockClear();
		setRememberAgents(false);
		await runWithCfg({ persistSession: true });
		expect(sessionManagerCreate).toHaveBeenCalled();
		expect(sessionManagerInMemory).not.toHaveBeenCalled();
	});

	it("reopens an existing session file instead of starting a new conversation", async () => {
		settingsManagerGetSessionDir.mockReturnValue("/normal/pi/sessions");
		await runWithCfg({}, { resumeSessionFile: "/sessions/recon.jsonl" }, "carry on");
		expect(sessionManagerCreate).not.toHaveBeenCalled();
		expect(sessionManagerInMemory).not.toHaveBeenCalled();
		expect(sessionManagerOpen).toHaveBeenCalledWith("/sessions/recon.jsonl", "/normal/pi/sessions");
	});

	it.each<[string, Record<string, unknown> | undefined]>([
		["reopens the child in place when this parent spawned it", undefined],
		["reopens in place a child whose header names no parent", {}],
	])("%s", async (_label, header) => {
		if (header) mockOpenHeader(header);
		await runWithCfg({}, { resumeSessionFile: "/sessions/explore.jsonl" }, "carry on");
		expect(sessionManagerForkFrom).not.toHaveBeenCalled();
		expect(createAgentSession).toHaveBeenCalledWith(
			expect.objectContaining({ sessionManager: expect.objectContaining({ kind: "reopened-session-manager" }) }),
		);
	});

	it("forks the child when another parent resumes it, leaving the original file to its own parent", async () => {
		settingsManagerGetSessionDir.mockReturnValue("/normal/pi/sessions");
		mockOpenHeader({ parentSession: "/sessions/original-parent.jsonl" });
		await runWithCfg({}, { resumeSessionFile: "/sessions/explore.jsonl" }, "carry on");
		expect(sessionManagerForkFrom).toHaveBeenCalledWith("/sessions/explore.jsonl", "/child-cwd", "/normal/pi/sessions", {
			parentSession: "/sessions/parent.jsonl",
		});
		expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ sessionManager: { kind: "forked-session-manager" } }));
	});

	it("does not prepend the parent's conversation to a reopened one", async () => {
		const parentCtx = {
			...ctx,
			sessionManager: {
				...ctx.sessionManager,
				getBranch: vi.fn(() => [{ type: "message", message: { role: "user", content: "PARENT-TURN" } }]),
			},
		};
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		const fresh = createSession("OK").session;
		createAgentSession.mockResolvedValueOnce({ session: fresh });
		await runRecon({ inheritContext: true }, "go", parentCtx);
		expect(String(fresh.prompt.mock.calls[0][0])).toContain("PARENT-TURN");

		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		const reopened = createSession("OK").session;
		createAgentSession.mockResolvedValueOnce({ session: reopened });
		await runRecon({ inheritContext: true, resumeSessionFile: "/sessions/explore.jsonl" }, "carry on", parentCtx);
		expect(reopened.prompt).toHaveBeenCalledWith("carry on");
	});

	it.each<[string, string | undefined, string, string]>([
		["uses pi's normal persistent session location and links to parent", undefined, "/tmp", "/normal/pi/sessions"],
		[
			"uses frontmatter sessionDir when configured",
			".seams/pi-sessions/seam-plan-reviewer",
			"/repo",
			"/repo/.seams/pi-sessions/seam-plan-reviewer",
		],
	])("%s", async (_label, sessionDir, cwd, expectedDir) => {
		settingsManagerGetSessionDir.mockReturnValue("/normal/pi/sessions");
		await runWithCfg({ persistSession: true, ...(sessionDir ? { sessionDir } : {}) }, sessionDir ? { cwd } : {});
		expect(sessionManagerInMemory).not.toHaveBeenCalled();
		expect(sessionManagerCreate).toHaveBeenCalledWith(cwd, expectedDir, { parentSession: "/sessions/parent.jsonl" });
		expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ sessionManager: { kind: "persistent-session-manager" } }));
	});
});

describe("agent-runner child-session hooks", () => {
	const HOOKS_KEY = Symbol.for("pi-extensions.child-session-hooks");
	const hookFactory = vi.fn();
	const registerHook = () =>
		void ((globalThis as Record<symbol, unknown>)[HOOKS_KEY] = new Set([{ name: "test-hook", extensionFactory: hookFactory }]));
	const persistentManagerWithLink = () => {
		const manager = { kind: "persistent-session-manager", appendCustomEntry: vi.fn() };
		sessionManagerCreate.mockReturnValueOnce(manager);
		return manager;
	};
	afterEach(() => void delete (globalThis as Record<symbol, unknown>)[HOOKS_KEY]);

	it.each([
		["all", { extensions: true }],
		["allowlist", { extensions: ["some-ext"] }],
		["none", { extensions: false }],
		["isolated", { extensions: true, isolated: true }],
	])("appends each hook's factory last, named, in extension mode %s", async (_mode, overrides) => {
		registerHook();
		persistentManagerWithLink();
		setupAgent(overrides, { toolNames: null });
		await runRecon();
		expect((lastLoaderOpts().extensionFactories as Array<{ name: string; factory: unknown }>).at(-1)).toEqual({
			name: "test-hook",
			factory: hookFactory,
		});
	});

	it("persists nested and persist_session: false children, with the parent header and a link entry", async () => {
		registerHook();
		settingsManagerGetSessionDir.mockReturnValue("/normal/pi/sessions");
		const parentCtx = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: vi.fn(() => "parent-session") } };
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: false }));
		const nested = persistentManagerWithLink();
		prepareSession("OK");

		await runRecon(
			{ nested: true, agentId: "child-1", parentAgentId: "parent-agent", parentToolCallId: "call-1", description: "look around" },
			"go",
			parentCtx,
		);

		expect(sessionManagerInMemory).not.toHaveBeenCalled();
		expect(sessionManagerCreate).toHaveBeenCalledWith("/tmp", "/normal/pi/sessions", { parentSession: "/sessions/parent.jsonl" });
		expect(nested.appendCustomEntry).toHaveBeenCalledWith("pi-extensions.session-link", {
			kind: "subagent",
			parentSessionId: "parent-session",
			parentSessionFile: "/sessions/parent.jsonl",
			parentToolCallId: "call-1",
			agentId: "child-1",
			parentAgentId: "parent-agent",
			agentType: "recon",
			description: "look around",
		});
		expect(nested.appendCustomEntry.mock.invocationCallOrder[0]).toBeLessThan(lastSession!.prompt.mock.invocationCallOrder[0]);
	});

	it("adds no link entry to a reopened session file", async () => {
		registerHook();
		const reopened = { kind: "reopened-session-manager", appendCustomEntry: vi.fn() };
		sessionManagerOpen.mockReturnValueOnce(reopened as any);
		prepareSession("OK");
		await runRecon({ resumeSessionFile: "/sessions/recon.jsonl" }, "carry on");
		expect(reopened.appendCustomEntry).not.toHaveBeenCalled();
	});

	it("without a hook, nested and persist_session: false children stay in memory with no extra factory", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: false }));
		prepareSession("OK");
		await runRecon();

		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		prepareSession("OK");
		await runRecon({ nested: true });

		expect(sessionManagerInMemory).toHaveBeenCalledTimes(2);
		expect(sessionManagerCreate).not.toHaveBeenCalled();
		for (const [opts] of defaultResourceLoaderCtor.mock.calls) {
			expect((opts.extensionFactories as Array<{ name: string }>).map((f) => f.name)).not.toContain("test-hook");
		}
	});
});

describe("agent-runner master tool allowlist", () => {
	const evilExt = { evil: ["Agent", "get_subagent_result", "steer_subagent", "ok_ext"] };
	const okExt = { ok: ["ok_ext"] };
	const subTools = ["Agent", "get_subagent_result", "steer_subagent"];

	it("extensions: true with extension tools — all 7 built-ins plus extension tools land in the allowlist", async () => {
		setupAgent({ extensions: true }, { ext: { mcp: ["mcp", "mcp_call"] } });
		await runRecon();
		const tools = lastToolsPassed();
		expect(tools).toHaveLength(BUILTINS_7.length + 2);
		expect(new Set(tools)).toEqual(new Set([...BUILTINS_7, "mcp", "mcp_call"]));
	});

	it.each<[string, Record<string, unknown>, Record<string, string[]>, string[], string[]]>([
		["enumerates tools across multiple loaded extensions", {}, { a: ["tool_a"], b: ["tool_b"] }, ["tool_a", "tool_b"], []],
		[
			"disallowedTools removes built-ins and extension tools",
			{ disallowedTools: ["bash", "mcp"] },
			{ mcp: ["mcp", "mcp_call"] },
			["mcp_call", "read"],
			["bash", "mcp"],
		],
		["EXCLUDED_TOOL_NAMES never reach allowlist", {}, evilExt, ["ok_ext"], subTools],
		["strips orchestration tools under extensions when nesting is OFF", {}, evilExt, ["ok_ext"], subTools],
	])("%s", (_l, overrides, ext, has, lacks) => runScope({ extensions: true, ...overrides }, ext, { has, lacks }));

	it("keeps nested tools unavailable without explicit opt-in", async () => {
		setupAgent({ extensions: false });
		await runRecon({ nestedRuntime: nestedRuntime() });
		expect(createNestedSubagentTools).not.toHaveBeenCalled();
		expect(lastToolsPassed()).not.toContain("Agent");
		expect(lastSessionOpts().customTools).toEqual([]);
	});

	it("injects scoped nested tools for an opted-in non-isolated agent", async () => {
		setupAgent({ extensions: false, allowedSubagents: ["scout"] });
		const manager = {} as any;
		await runRecon({ nestedRuntime: nestedRuntime({ manager, maxSubagentDepth: 3 }) });
		expect(createNestedSubagentTools).toHaveBeenCalledWith(
			expect.objectContaining({
				manager,
				parentAgentId: "parent",
				depth: 1,
				maxSubagentDepth: 3,
				allowedSubagents: ["scout"],
				configCwd: "/tmp",
			}),
		);
		expect(lastToolsPassed()).toEqual(expect.arrayContaining(subTools));
		expect(lastSessionOpts().customTools).toHaveLength(3);
	});

	it("gives the built-in general-purpose no nested tools as a workflow agent", async () => {
		setupAgent({ extensions: false, allowedSubagents: "all", isDefault: true });
		await runAgent(ctx, "general-purpose", "go", { pi, workflow: true, nestedRuntime: nestedRuntime({ parentAgentId: "wf-agent-0" }) });
		expect(createNestedSubagentTools).not.toHaveBeenCalled();
		expect(lastToolsPassed()).not.toContain("Agent");
		expect(lastPromptExtras()).not.toHaveProperty("delegationGuideline");
	});

	describe("the built-in worker", () => {
		async function runWorker(workflow: boolean) {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
			vi.mocked(getAgentConfig).mockReturnValueOnce({ ...DEFAULT_AGENTS.get("worker")!, extensions: false });
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			prepareSession("OK");
			await runAgent(ctx, "worker", "go", { pi, workflow, nestedRuntime: nestedRuntime() });
			return lastPromptExtras();
		}

		it("gets nested tools scoped to recon, with the re-delegation line", async () => {
			const extras = await runWorker(false);
			expect(createNestedSubagentTools).toHaveBeenCalledWith(expect.objectContaining({ allowedSubagents: ["recon"] }));
			expect(lastToolsPassed()).toContain("Agent");
			expect(extras).toMatchObject({ delegationGuideline: true });
		});

		it("gets no nested tools as a workflow agent", async () => {
			const extras = await runWorker(true);
			expect(createNestedSubagentTools).not.toHaveBeenCalled();
			expect(lastToolsPassed()).not.toContain("Agent");
			expect(extras).not.toHaveProperty("delegationGuideline");
		});
	});

	describe("the built-in general-purpose's re-delegation line", () => {
		it.each<[string, Record<string, unknown>, boolean]>([
			["is added when the built-in receives the nested Agent tool", { allowedSubagents: "all", isDefault: true }, true],
			["is left out when `Agent` is disallowed", { allowedSubagents: "all", isDefault: true, disallowedTools: ["Agent"] }, false],
			["is left out for a custom agent that delegates", { allowedSubagents: "all" }, false],
		])("%s", async (_label, overrides, expected) => {
			setupAgent({ extensions: false, ...overrides });
			await runAgent(ctx, "general-purpose", "go", { pi, nestedRuntime: nestedRuntime() });
			if (expected) expect(lastPromptExtras()).toMatchObject({ delegationGuideline: true });
			else expect(lastPromptExtras()).not.toHaveProperty("delegationGuideline");
		});
	});

	it("keeps a custom agent's opt-in nested tools as a workflow agent", async () => {
		setupAgent({ extensions: false, allowedSubagents: ["scout"] });
		await runAgent(ctx, "lead", "go", { pi, workflow: true, nestedRuntime: nestedRuntime({ parentAgentId: "wf-agent-0" }) });
		expect(createNestedSubagentTools).toHaveBeenCalled();
		expect(lastToolsPassed()).toContain("Agent");
	});

	it("keeps opt-in nested tools active UNDER EXTENSIONS despite the EXCLUDED-name collision", async () => {
		setupAgent({ extensions: true, allowedSubagents: "all" }, { ext: okExt });
		await runRecon({ nestedRuntime: nestedRuntime() });
		expect(lastSessionOpts().excludeTools ?? []).not.toContain("Agent");
		expect(lastSessionOpts().customTools).toHaveLength(3);
		expect(lastToolsPassed()).toEqual(expect.arrayContaining([...subTools, "ok_ext"]));
	});

	describe("disallowed_tools beats opt-in nested delegation", () => {
		async function runStructured(onPrompt?: (call: number) => Promise<void>, opts: Partial<RunOptions> = {}, finalText = "prose") {
			const { session } = setupAgent({ extensions: true }, { ext: okExt, finalText });
			if (onPrompt) {
				let calls = 0;
				session.prompt.mockImplementation(() => onPrompt(++calls));
			}
			return { session, result: await runRecon({ structuredOutput: STRUCTURED, ...opts }) };
		}

		it("denies the tool under the isolated static allowlist", async () => {
			setupAgent({ extensions: false, allowedSubagents: "all", disallowedTools: ["Agent"] });
			await runRecon({ nestedRuntime: nestedRuntime() });
			expect(lastToolsPassed()).not.toContain("Agent");
			expect(lastToolsPassed()).toEqual(expect.arrayContaining(["get_subagent_result", "steer_subagent"]));
		});

		it("denies the tool at the registry gate under extensions", async () => {
			setupAgent({ extensions: true, allowedSubagents: "all", disallowedTools: ["Agent"] }, { ext: okExt });
			await runRecon({ nestedRuntime: nestedRuntime() });
			expect(lastSessionOpts().excludeTools ?? []).toContain("Agent");
			expect(lastToolsPassed()).not.toContain("Agent");
		});

		it("blocks the tool at runtime even though it was injected as a customTool", async () => {
			const { session } = setupAgent({ extensions: true, allowedSubagents: "all", disallowedTools: ["Agent"] }, { ext: okExt });
			await runRecon({ nestedRuntime: nestedRuntime() });
			await expect(beforeCall(session, "Agent")).resolves.toMatchObject({ block: true });
			await expect(beforeCall(session, "steer_subagent")).resolves.not.toMatchObject({ block: true });
		});

		it.each<[string, Record<string, unknown>, boolean, boolean, boolean]>([
			["keeps StructuredOutput reachable with no tools: allowlist", { extensions: true }, true, true, false],
			["keeps StructuredOutput in static allowlist when extensions off", { extensions: false }, true, true, false],
			[
				"does not let disallowed_tools remove StructuredOutput",
				{ extensions: true, disallowedTools: ["StructuredOutput"] },
				true,
				true,
				false,
			],
			["injects nothing when no schema was asked for", { extensions: true }, false, false, true],
		])("%s", async (_label, overrides, withSchema, expectInjected, expectBlocked) => {
			const { session } = setupAgent(overrides, overrides.extensions ? { ext: okExt } : {});
			await runRecon(withSchema ? { structuredOutput: STRUCTURED } : {});
			if (expectInjected) expect(customToolNames()).toContain("StructuredOutput");
			else expect(customToolNames()).not.toContain("StructuredOutput");
			if (!overrides.extensions) expect(lastToolsPassed()).toContain("StructuredOutput");
			else if (expectBlocked) await expect(beforeCall(session, "StructuredOutput")).resolves.toMatchObject({ block: true });
			else await expect(beforeCall(session, "StructuredOutput")).resolves.not.toMatchObject({ block: true });
		});

		it("returns the captured payload and does not retry when the child complies", async () => {
			const { session, result } = await runStructured(
				async (n) => void (n === 1 && (await customTool("StructuredOutput").execute("tc-1", { answer: "42" }))),
				{},
				"prose nobody asked for",
			);
			expect([result.structuredJson, result.failure, result.structuredRetried]).toEqual([
				JSON.stringify({ answer: "42" }),
				undefined,
				undefined,
			]);
			expect(session.prompt).toHaveBeenCalledTimes(1);
		});

		it("prompts once more when the child answered in prose, and fails if it still does", async () => {
			const { session, result } = await runStructured(undefined, {}, "still just prose");
			expect(session.prompt).toHaveBeenCalledTimes(2);
			expect(String(session.prompt.mock.calls[1][0])).toMatch(/Call StructuredOutput now/);
			expect([result.structuredJson, result.structuredRetried]).toEqual([undefined, true]);
			expect(result.failure).toMatch(/StructuredOutput/);
		});

		it("recovers when the second prompt produces the payload", async () => {
			const { result } = await runStructured(
				async (n) => void (n === 2 && (await customTool("StructuredOutput").execute("tc-2", { answer: "late" }))),
			);
			expect([result.structuredJson, result.structuredRetried, result.failure]).toEqual([
				JSON.stringify({ answer: "late" }),
				true,
				undefined,
			]);
		});

		it("carries the validation error into the retry prompt", async () => {
			const { session } = await runStructured(
				async (n) => void (n === 1 && (await customTool("StructuredOutput").execute("tc-3", { wrong: 1 }))),
			);
			const retry = String(session.prompt.mock.calls[1][0]);
			expect(retry).toMatch(/did not match the required schema/);
			expect(retry).toContain("answer");
		});

		it("does not retry a child that was aborted", async () => {
			const controller = new AbortController();
			const { session } = await runStructured(async () => controller.abort(), { signal: controller.signal });
			expect(session.prompt).toHaveBeenCalledTimes(1);
		});

		it("a partial denial does not take down the whole nested set", async () => {
			setupAgent({ extensions: false, allowedSubagents: ["scout"], disallowedTools: ["get_subagent_result"] });
			await runRecon({ nestedRuntime: nestedRuntime({ maxSubagentDepth: 3 }) });
			const tools = lastToolsPassed();
			expect(tools).not.toContain("get_subagent_result");
			expect(tools).toEqual(expect.arrayContaining(["Agent", "steer_subagent"]));
		});
	});

	it.each<[string, Partial<RunOptions>]>([
		["suppresses nested tools in isolated mode even when opted in", { isolated: true, nestedRuntime: nestedRuntime() }],
		["injects no nested tools once the effective cap is reached", { nestedRuntime: nestedRuntime({ maxSubagentDepth: 1 }) }],
	])("%s", async (_label, runOpts) => {
		setupAgent({ extensions: false, allowedSubagents: "all" });
		await runRecon(runOpts);
		expect(createNestedSubagentTools).not.toHaveBeenCalled();
		expect(lastToolsPassed()).not.toContain("Agent");
	});

	it("passes the inherited depth cap through to the nested tools", async () => {
		setupAgent({ extensions: false, allowedSubagents: "all" });
		await runRecon({ nestedRuntime: nestedRuntime({ maxSubagentDepth: 3 }) });
		expect(createNestedSubagentTools).toHaveBeenLastCalledWith(expect.objectContaining({ maxSubagentDepth: 3 }));
	});

	it("extensions: false with disallowedTools — denylist applies to built-ins", async () => {
		setupAgent({ extensions: false, disallowedTools: ["bash"] });
		await runRecon();
		const tools = lastToolsPassed();
		expect(tools).not.toContain("bash");
		expect(tools).toEqual(BUILTINS_7.filter((t) => t !== "bash"));
	});

	it("dynamic mode: leaves the allowlist unset, denies via excludeTools, activates post-bind", async () => {
		const { session } = setupAgent({ extensions: true, disallowedTools: ["bash"] }, { ext: { mcp: ["mcp"] } });
		await runRecon();
		const opts = lastSessionOpts();
		expect(opts.tools).toBeUndefined();
		expect(new Set(opts.excludeTools)).toEqual(new Set([...Object.values(SUBAGENT_TOOL_NAMES), "bash"]));
		expect(session.setActiveToolsByName).toHaveBeenCalledTimes(1);
		expect(session.setActiveToolsByName.mock.invocationCallOrder[0]).toBeGreaterThan(session.bindExtensions.mock.invocationCallOrder[0]);
		const activated = new Set(session.setActiveToolsByName.mock.calls[0][0]);
		expect([activated.has("mcp"), activated.has("read"), activated.has("bash")]).toEqual([true, true, false]);
	});
});

describe("agent-runner async extension tool registration", () => {
	function registerLate(extName: string, toolName: string) {
		const extPath = normExtPath(extName);
		const ext = loaderExtensionsRef.current.extensions.find((e) => e.path === extPath);
		if (!ext) throw new Error(`no loaded extension at ${extPath}`);
		ext.tools.set(toolName, {});
	}
	const setupAsync = (ext: Record<string, string[]>, extSelectors?: string[]) =>
		setupAgent({ extensions: true, extSelectors }, { toolNames: ["read"], ext });

	it("a tool registered during session_start reaches the active set", async () => {
		const { session } = setupAsync({ mcp: [] });
		session.bindExtensions.mockImplementation(async () => registerLate("mcp", "mcp_search"));
		await runRecon();
		expect(lastToolsPassed()).toContain("mcp_search");
	});

	it("a tool registered after bind is picked up on the next turn_end", async () => {
		const { session, listeners } = setupAsync({ mcp: [] });
		await runRecon();
		expect(session.getActiveToolNames()).not.toContain("mcp_search");
		registerLate("mcp", "mcp_search");
		emit(listeners, { type: "turn_end" });
		expect(session.getActiveToolNames()).toContain("mcp_search");
	});

	it("a deferred tool stays inactive until activated, then survives turn_end", async () => {
		const { session, listeners } = setupAsync({ mcp: ["mcp__srv__lookup"] });
		const registry = session.getAllTools.getMockImplementation();
		session.getAllTools.mockImplementation(() =>
			(registry?.() ?? []).map((t: { name: string }) => (t.name === "mcp__srv__lookup" ? { ...t, exposure: "deferred" } : t)),
		);
		await runRecon();
		expect(session.getActiveToolNames()).not.toContain("mcp__srv__lookup");
		session.setActiveToolsByName([...session.getActiveToolNames(), "mcp__srv__lookup"]);
		emit(listeners, { type: "turn_end" });
		expect(session.getActiveToolNames()).toContain("mcp__srv__lookup");
	});

	it.each<[string, string, Record<string, string[]>, string, string, string, string]>([
		["ext: admits late tool from selected ext only", "ext:foo", { foo: [], bar: [] }, "foo", "foo_late", "bar", "bar_late"],
		["ext:foo/bar narrows late-registered siblings", "ext:foo/keep_me", { foo: [] }, "foo", "keep_me", "foo", "drop_me"],
	])("%s", async (_label, sel, ext, keptExt, kept, dropExt, dropped) => {
		const { session, listeners } = setupAsync(ext, [sel]);
		await runRecon();
		registerLate(keptExt, kept);
		registerLate(dropExt, dropped);
		emit(listeners, { type: "turn_end" });
		expect(session.getActiveToolNames()).toContain(kept);
		expect(session.getActiveToolNames()).not.toContain(dropped);
	});

	it("beforeToolCall blocks an out-of-scope tool and delegates otherwise", async () => {
		const { session } = setupAsync({ foo: ["foo_tool"], bar: ["bar_tool"] }, ["ext:foo"]);
		await runRecon();
		await expect(beforeCall(session, "bar_tool")).resolves.toMatchObject({ block: true });
		await expect(beforeCall(session, "foo_tool")).resolves.toBeUndefined();
	});

	it("beforeToolCall preserves a hook pi installed before us", async () => {
		const { session } = setupAsync({ foo: ["foo_tool"] });
		const prior = vi.fn(async () => undefined);
		session.agent.beforeToolCall = prior;
		await runRecon();
		await beforeCall(session, "foo_tool");
		expect(prior).toHaveBeenCalledTimes(1);
	});

	it("scope outlives runAgent so resumed turns stay narrowed", async () => {
		const { session, listeners } = setupAsync({ foo: [], bar: [] }, ["ext:foo"]);
		await runRecon();
		await resumeAgent(session as any, "keep going", { type: "recon" });
		registerLate("foo", "foo_late");
		registerLate("bar", "bar_late");
		emit(listeners, { type: "turn_end" });
		expect(session.getActiveToolNames()).toContain("foo_late");
		expect(session.getActiveToolNames()).not.toContain("bar_late");
		await expect(beforeCall(session, "bar_late")).resolves.toMatchObject({ block: true });
	});

	it("isolated keeps the static allowlist — no live scoping installed", async () => {
		const { session } = setupAgent({ extensions: false }, { toolNames: ["read"], ext: { foo: ["foo_tool"] } });
		await runRecon({ isolated: true });
		expect(lastSessionOpts().tools).toEqual(["read"]);
		expect(session.setActiveToolsByName).not.toHaveBeenCalled();
		expect(session.agent.beforeToolCall).toBeUndefined();
	});
});

describe("agent-runner bare mcp__ entries in tools:", () => {
	const K = "mcp__srv__keep";
	const D = "mcp__srv__drop";
	const mcpOther = { mcp: [K, D], other: ["other_tool"] };
	const mcpWild = { mcp: ["mcp__srv__a", "mcp__srv__b", "mcp__other__c"] };
	const bridgeExt = { foo: ["foo_tool"], mcp: [K, D], bridges: ["codemode", "tool_search", "bridge_sibling"] };
	const denyExt = { foo: ["foo_tool"], mcp: [K, "codemode", "tool_search"] };
	const extFoo = { extSelectors: ["ext:foo"] };
	const denyBridge = { extSelectors: ["ext:foo"], disallowedTools: ["codemode", K] };

	it.each<[string, string, Record<string, string[]>, string[], string[], Record<string, unknown>?]>([
		["keeps named MCP tool, leaves non-MCP alone", K, mcpOther, [K, "other_tool"], [D]],
		["matches `*` patterns", "mcp__srv__*", mcpWild, ["mcp__srv__a", "mcp__srv__b"], ["mcp__other__c"]],
		["admits MCP + bridges via ext:", K, bridgeExt, ["foo_tool", K, "codemode", "tool_search"], [D, "bridge_sibling"], extFoo],
		["disallowed_tools beats bridge & MCP", K, denyExt, ["tool_search"], ["codemode", K], denyBridge],
	])("%s", async (_label, pattern, ext, expectedHas, expectedLacks, extra) => {
		const { session } = setupAgent({ extensions: true, mcpToolPatterns: [pattern], ...extra }, { toolNames: ["read"], ext });
		await runRecon();
		const active = session.getActiveToolNames();
		expect(active).toEqual(expect.arrayContaining(expectedHas));
		for (const t of expectedLacks) expect(active).not.toContain(t);
	});

	it("narrows MCP tools that register after spawn, as pi's MCP does once its servers connect", async () => {
		const { session, listeners } = setupAgent({ extensions: true, mcpToolPatterns: [K] }, { toolNames: ["read"], ext: { mcp: [] } });
		await runRecon();
		const mcp = loaderExtensionsRef.current.extensions.find((e) => e.path === "/ext/mcp.ts")!;
		mcp.tools.set(K, {});
		mcp.tools.set(D, {});
		emit(listeners, { type: "turn_end" });
		expect(session.getActiveToolNames()).toContain(K);
		expect(session.getActiveToolNames()).not.toContain(D);
		await expect(beforeCall(session, D)).resolves.toMatchObject({ block: true });
		await expect(beforeCall(session, K)).resolves.toBeUndefined();
	});

	it("warns when mcp__ entries cannot be honoured because extensions are off", async () => {
		setupAgent({ extensions: false, mcpToolPatterns: [K] }, { toolNames: ["read"] });
		const onToolActivity = vi.fn();
		await runRecon({ onToolActivity });
		expect(activityErrors(onToolActivity, "tools-error:")).toEqual([expect.stringContaining(K)]);
	});
});

describe("extensionCanonicalName", () => {
	it("strips .ts/.js from a single-file extension basename", () => {
		expect([extensionCanonicalName("/x/foo.ts"), extensionCanonicalName("/x/foo.js")]).toEqual(["foo", "foo"]);
	});
	it("uses the parent directory name for index.{ts,js} extensions", () => {
		expect([extensionCanonicalName("/x/foo/index.ts"), extensionCanonicalName("/x/foo/index.js")]).toEqual(["foo", "foo"]);
	});
	it("lowercases the result for case-insensitive matching", () => {
		expect([extensionCanonicalName("/x/MCP.ts"), extensionCanonicalName("/x/MyExt.js"), extensionCanonicalName("/x/Foo/index.ts")]).toEqual(
			["mcp", "myext", "foo"],
		);
	});
});

describe("extensionCanonicalNames (#143 — package short name alias)", () => {
	const envs: Array<ReturnType<typeof createTempEnv>> = [];
	const stub = "export default () => {};";
	const pkg = (name: string | null, extensions: unknown, paths: string[]) => {
		const files: Record<string, string> = Object.fromEntries(paths.map((p) => [p, stub]));
		if (name !== null) files["package.json"] = JSON.stringify(extensions !== undefined ? { name, pi: { extensions } } : { name });
		return files;
	};
	const SRC = "src/index.ts";
	const DIST = "dist/index.js";
	const INNER = "node_modules/inner-ext/index.ts";
	const dirPkg = pkg("@scope/dir-pkg", ["./dist"], [DIST, "dist/other.js", "root-level.ts", "dist-v2/index.js"]);
	const dirExp = {
		[DIST]: ["dist", "dir-pkg"],
		"dist/other.js": ["other", "dir-pkg"],
		"root-level.ts": ["root-level"],
		"dist-v2/index.js": ["dist-v2"],
	};
	afterEach(() => {
		while (envs.length) envs.pop()!.restore();
	});

	it.each<[string, Record<string, string>, Record<string, string[]>]>([
		["aliases package index.ts to unscoped name", pkg("@tintinweb/Pi-Subagents", [`./${SRC}`], [SRC]), { [SRC]: ["src", "pi-subagents"] }],
		["aliases directory entry for dist/index.js", pkg("pi-web-access", ["./dist"], [DIST]), { [DIST]: ["dist", "pi-web-access"] }],
		["directory entry lends alias to files inside it only", dirPkg, dirExp],
		["no alias for loose file without package.json", pkg(null, undefined, ["foo.ts"]), { "foo.ts": ["foo"] }],
		["no alias when manifest declares other entry", pkg("@scope/other-ext", ["./src/other.ts"], [SRC]), { [SRC]: ["src"] }],
		["no alias when package.json has no pi manifest", pkg("just-a-project", undefined, [SRC]), { [SRC]: ["src"] }],
		["stops at node_modules boundary", pkg("consumer", [`./${INNER}`], [INNER]), { [INNER]: ["inner-ext"] }],
	])("%s", (_label, files, assertions) => {
		const env = createTempEnv("subagents-pkg-");
		envs.push(env);
		env.writeFiles(files);
		for (const [rel, expected] of Object.entries(assertions)) expect(extensionCanonicalNames(join(env.dir, rel))).toEqual(expected);
	});
});

describe("parseExtensionsSpec", () => {
	it.each<[string, string[], string[], string[], boolean]>([
		["classifies bare entries as names", ["mcp", "logger"], ["mcp", "logger"], [], false],
		["treats '*' as the wildcard", ["*"], [], [], true],
		["resolves a relative path against cwd and adds its canonical name", ["./rel/foo.ts"], ["foo"], ["/work/rel/foo.ts"], false],
		["keeps an absolute path as-is", ["/abs/bar.ts"], ["bar"], ["/abs/bar.ts"], false],
		["expands a leading ~ to the home directory", ["~/ext/baz.ts"], ["baz"], [`${homedir()}/ext/baz.ts`], false],
		["composes wildcard, names, and paths", ["*", "mcp", "/abs/foo.ts"], ["mcp", "foo"], ["/abs/foo.ts"], true],
		["lowercases bare-name entries — extension names match case-insensitively", ["Mcp", "LOGGER"], ["mcp", "logger"], [], false],
		["ignores empty entries (defensive — upstream parsers already strip them)", ["", "mcp", ""], ["mcp"], [], false],
	])("%s", (_label, input, names, paths, wildcard) => {
		const spec = parseExtensionsSpec(input, "/work");
		expect(spec.names).toEqual(new Set(names));
		expect(spec.paths).toEqual(paths);
		expect(spec.wildcard).toBe(wildcard);
	});
});

describe("agent-runner extension allowlist", () => {
	const ABS = "/abs/foo.ts";
	const BMCP = "builtin:mcp";
	const mcpOther = { mcp: ["mcp", "mcp_call"], other: ["other_tool"] };
	const builtInMcp = { [BMCP]: ["mcp_builtin_tool"], "builtin:codemode": ["codemode"], mcp: ["mcp_ext_tool"] };
	const defAndAbs = { default: ["default_tool"], [ABS]: ["foo_tool"] };
	const mcpPathOther = { mcp: ["mcp_tool"], [ABS]: ["foo_tool"], other: ["other_tool"] };
	const twoTools = ["mcp_tool", "foo_tool"];

	it.each<[string, string[], Record<string, string[]>, ScopeCheck, string[]?]>([
		["['*'] short-circuits like extensions: true", ["*"], { a: ["tool_a"] }, { override: false, addPaths: null, has: ["tool_a"] }],
		["['mcp'] keeps only mcp, drops others", ["mcp"], mcpOther, { has: ["mcp", "mcp_call"], lacks: ["other_tool"] }],
		["['builtin:mcp'] keeps built-in", [BMCP], builtInMcp, { has: ["mcp_builtin_tool"], lacks: ["codemode", "mcp_ext_tool"], err: null }],
		["absolute path added to loader paths", [ABS], { [ABS]: ["foo_tool"] }, { addPaths: [ABS], has: ["foo_tool"] }],
		["['*', path] keeps defaults + extra path", ["*", ABS], defAndAbs, { has: ["default_tool", "foo_tool"] }],
		[
			"['mcp', path] keeps only those two",
			["mcp", ABS],
			mcpPathOther,
			{ addPaths: [ABS], override: true, has: twoTools, lacks: ["other_tool"] },
		],
		["disallowedTools on allowlisted ext", ["mcp"], { mcp: ["mcp", "mcp_call"] }, { has: ["mcp_call"], lacks: ["mcp"] }, ["mcp"]],
		["warns on unmatched bare name", ["mcp", "typo"], { mcp: ["mcp_tool"] }, { res: "OK", err: 'extension-error:extension "typo"' }],
		["warns when path entry fails to load", ["/abs/missing.ts"], {}, { res: "OK", err: 'extension-error:extension "missing"' }],
		["matches ['Mcp'] case-insensitively", ["Mcp"], { mcp: ["mcp_tool"] }, { has: ["mcp_tool"], err: null }],
	])("%s", (_l, extensions, ext, check, disallowedTools) =>
		runScope({ extensions, ...(disallowedTools ? { disallowedTools } : {}) }, ext, check),
	);

	it("matches a package-installed extension by its package short name, not just its src dir (#143)", async () => {
		const env = createTempEnv("subagents-match-");
		try {
			env.writeFiles({
				"package.json": JSON.stringify({ name: "@tintinweb/pi-subagents", pi: { extensions: ["./src/index.ts"] } }),
				"src/index.ts": "export default () => {};",
			});
			setupAgent({ extensions: ["pi-subagents"] }, { ext: { [join(env.dir, "src", "index.ts")]: ["pkg_tool"] } });
			await runRecon();
			expect(lastToolsPassed()).toContain("pkg_tool");
		} finally {
			env.restore();
		}
	});
});

describe("agent-runner exclude_extensions", () => {
	const IN_BOTH = "in both extensions: and exclude_extensions:";
	const notifyMcp = { notify: ["notify_send"], mcp: ["mcp_tool"] };
	const onlyMcp = { mcp: ["mcp_tool"] };
	const mcpOther = { mcp: ["mcp_tool"], other: ["other_tool"] };
	const betaMcp = { beta: ["beta_tool"], mcp: ["mcp_tool"] };
	const builtInMcp = { "builtin:mcp": ["mcp_builtin_tool"], "builtin:codemode": ["codemode"] };
	type ExExtra = { ext?: boolean | string[]; sel?: string[]; iso?: boolean };

	it.each<[string, string, Record<string, string[]>, ScopeCheck, ExExtra?]>([
		["extensions: true + exclude", "notify", notifyMcp, { override: true, lacks: ["notify_send"], has: ["mcp_tool"], err: null }],
		["exclude builtin:mcp drops built-in MCP", "builtin:mcp", builtInMcp, { lacks: ["mcp_builtin_tool"], has: ["codemode"], err: null }],
		["['*'] + exclude", "notify", notifyMcp, { override: true, lacks: ["notify_send"], has: ["mcp_tool"] }, { ext: ["*"] }],
		["allowlist + exclude warns", "other", mcpOther, { has: ["mcp_tool"], lacks: ["other_tool"], err: IN_BOTH }, { ext: ["mcp", "other"] }],
		["exclude typo warns, all extensions load", "nope", onlyMcp, { has: ["mcp_tool"], err: 'exclude_extensions: "nope"' }],
		["extensions: false + exclude warns", "notify", {}, { override: false, err: "exclude_extensions has no effect" }, { ext: false }],
		["isolated + exclude nulled silently", "notify", { notify: ["notify_send"] }, { lacks: ["notify_send"], err: null }, { iso: true }],
		["ext: on excluded ext warns", "beta", betaMcp, { lacks: ["beta_tool"], err: "extension-error:ext:beta" }, { sel: ["ext:beta"] }],
		["exclude matches case-insensitively", "MCP", onlyMcp, { lacks: ["mcp_tool"], err: null }],
	])("%s", (_l, ex, ext, check, x = {}) =>
		runScope(
			{ extensions: x.ext ?? true, excludeExtensions: [ex], ...(x.sel ? { extSelectors: x.sel } : {}) },
			ext,
			check,
			x.iso ? { isolated: true } : {},
		),
	);
});

describe("agent-runner unknown built-in tools", () => {
	it.each<[string, string[], string[]]>([
		["emits a tools-error warning for each plain entry not in BUILTIN_TOOL_NAMES", ["read", "reed", "grep", "edt"], ['"reed"', '"edt"']],
		["stays quiet when all plain tool names are valid built-ins", ["read", "grep"], []],
	])("%s", async (_label, builtinToolNames, expectedSubstrings) => {
		setupAgent({ extensions: false, builtinToolNames });
		const onToolActivity = vi.fn();
		expect((await runRecon({ onToolActivity })).responseText).toBe("OK");
		const errors = activityErrors(onToolActivity, "tools-error:");
		expect(errors).toHaveLength(expectedSubstrings.length);
		for (const sub of expectedSubstrings) expect(errors.some((m) => m.includes(sub))).toBe(true);
	});
});

describe("agent-runner zero-tool spawns", () => {
	const unrecFoo = "resolved to nothing: unrecognized [Foo].";
	const unrecExt = "resolved to nothing: recognized but matched no tools in this session [ext:foo].";

	it("refuses when every entry is unknown and extensions are off", async () => {
		setupAgent({ extensions: false, builtinToolNames: ["Foo", "Bar"] });
		await expect(runRecon()).rejects.toThrow(
			"Agent 'recon' would be spawned with zero tools — refusing. Its tools list resolved to nothing: " +
				"unrecognized [Foo, Bar]. Fix the agent's tools frontmatter or pass a different subagent_type.",
		);
		expect(createAgentSession).not.toHaveBeenCalled();
	});

	it.each<[string, Record<string, unknown>, Record<string, string[]>?, string?]>([
		["isolated", { extensions: true, builtinToolNames: ["Foo"], isolated: true }],
		["no extension loaded", { extensions: true, builtinToolNames: ["Foo"] }],
		["the only valid built-in denied", { extensions: false, builtinToolNames: ["Foo", "read"], disallowedTools: ["read"] }],
		["only scope gate loaded", { extensions: true, builtinToolNames: ["Foo"] }, { "<inline:pi-subagents-scope>": [] }],
		["ext:-only not loaded", { extensions: true, builtinToolNames: [], extSelectors: ["ext:foo"] }, { bar: ["bar_tool"] }, unrecExt],
	])("refuses: %s", async (_label, agent, ext, message = unrecFoo) => {
		setupAgent(agent, { ext: ext ?? {} });
		await expect(runRecon()).rejects.toThrow(message);
	});

	const dummySchema = { structuredOutput: { schema: { type: "object" }, check: () => true } as RunOptions["structuredOutput"] };
	const extAndGone = { extensions: true, builtinToolNames: ["Foo"], extSelectors: ["ext:foo", "ext:gone"] };
	const mcpWithExt = { extensions: true, builtinToolNames: [], extSelectors: ["ext:foo"], mcpToolPatterns: ["mcp__s__t"] };
	it.each<[string, Record<string, unknown>, Record<string, string[]>?, Partial<RunOptions>?]>([
		["no tools: line, extensions off", { extensions: false, builtinToolNames: undefined }],
		["no tools: line, extensions on", { extensions: true, builtinToolNames: undefined }],
		["tools: *", { extensions: false, builtinToolNames: BUILTINS_7 }],
		["tools: none", { extensions: false, builtinToolNames: [] }],
		["an unknown name next to a valid one", { extensions: false, builtinToolNames: ["Foo", "read"] }],
		["an unknown name with extension tools loaded", { extensions: true, builtinToolNames: ["Foo"] }, { bar: ["bar_tool"] }],
		["an unknown name with injected StructuredOutput", { extensions: false, builtinToolNames: ["Foo"] }, {}, dummySchema],
		["unknown name next to loaded ext:foo", extAndGone, { foo: ["foo_tool"] }],
		["mcp__ next to unmatched ext:", mcpWithExt, { mcp: ["codemode"] }],
	])("starts: %s", async (_label, agent, ext, extra) => {
		setupAgent(agent, { ext: ext ?? {} });
		await runRecon(extra).catch((err: Error) => expect(err.message).not.toContain("zero tools"));
		expect(createAgentSession).toHaveBeenCalled();
	});
});

describe("parseExtSelectors", () => {
	it.each<[string, string[], string[], Record<string, string[]>]>([
		["bare ext:foo → name only, no narrowing", ["ext:foo"], ["foo"], {}],
		["ext:foo/bar → name plus a narrowing entry", ["ext:foo/bar"], ["foo"], { foo: ["bar"] }],
		["multiple ext:foo/* entries union", ["ext:foo/a", "ext:foo/b"], ["foo"], { foo: ["a", "b"] }],
		["ext:foo + ext:foo/bar → narrowing wins", ["ext:foo", "ext:foo/bar"], ["foo"], { foo: ["bar"] }],
		["splits on the first / so tool names may contain /", ["ext:foo/bar/baz"], ["foo"], { foo: ["bar/baz"] }],
		["skips empty name and empty tool halves", ["ext:", "ext:foo/"], ["foo"], {}],
		["lowercases the extension name but preserves tool-name case", ["ext:Mcp/SomeTool", "ext:FOO"], ["mcp", "foo"], { mcp: ["SomeTool"] }],
	])("%s", (_label, input, names, narrowing) => {
		const parsed = parseExtSelectors(input);
		expect(parsed.extNames).toEqual(new Set(names));
		expect(parsed.narrowing.size).toBe(Object.keys(narrowing).length);
		for (const [k, v] of Object.entries(narrowing)) expect(parsed.narrowing.get(k)).toEqual(new Set(v));
	});
});

describe("agent-runner ext: tool selectors", () => {
	const ABS = "/abs/foo.ts";
	const E_FOO = "extension-error:ext:foo";
	const fooOther = { foo: ["foo_tool"], other: ["other_tool"] };
	const fooBarBaz = { foo: ["bar", "baz"] };
	const fooBarOther = { ...fooBarBaz, other: ["other_tool"] };
	const aFoo = { a: ["a_tool"], foo: ["foo_tool"] };
	const absFooOther = { [ABS]: ["foo_tool"], other: ["other_tool"] };
	const fooTwo = { foo: ["foo_tool", "foo_other"] };
	const allPlusFoo = [...BUILTINS_7, "foo_tool"];
	const fooRead = ["foo_tool", "read"];
	type ExtExtra = { tools?: string[]; ext?: boolean | string[]; deny?: string[]; iso?: boolean };

	it.each<[string, string, Record<string, string[]>, ScopeCheck, ExtExtra?]>([
		["ext: flips to allowlist", "ext:foo", fooOther, { has: ["foo_tool"], lacks: ["other_tool", "read"], override: false }, { tools: [] }],
		["'*' + ext: keeps all built-ins", "ext:foo", fooOther, { has: allPlusFoo, lacks: ["other_tool"] }, { tools: BUILTINS_7 }],
		["ext:foo/bar narrows to one tool", "ext:foo/bar", fooBarBaz, { has: ["read", "bar"], lacks: ["baz"] }],
		["ext:foo orphaned (ext off)", "ext:foo", fooOther, { noExt: true, exact: ["read"], lacks: ["foo_tool"], err: E_FOO }, { ext: false }],
		["ext: cannot pull excluded ext", "ext:foo", aFoo, { lacks: ["foo_tool", "a_tool"], err: E_FOO }, { ext: ["a"] }],
		["['*'] survives ext:", "ext:foo/bar", fooBarOther, { override: false, has: ["bar"], lacks: ["baz", "other_tool"] }, { ext: ["*"] }],
		["warns on unmatched ext: name", "ext:ghost", { real: ["real_tool"] }, { res: "OK", err: "extension-error:ext:ghost" }],
		["isolated ignores ext:", "ext:foo", { foo: ["foo_tool"] }, { has: ["read"], lacks: ["foo_tool"], noExt: true }, { iso: true }],
		["ext: + path-loaded ext", "ext:foo", absFooOther, { addPaths: [ABS], has: fooRead, lacks: ["other_tool"], err: null }, { ext: [ABS] }],
		["ext:foo/Bar is case-sensitive", "ext:foo/Bar", { foo: ["Bar", "bar"] }, { has: ["Bar"], lacks: ["bar"] }],
		["disallowedTools removes ext:", "ext:foo", fooTwo, { has: ["read", "foo_other"], lacks: ["foo_tool"] }, { deny: ["foo_tool"] }],
	])("%s", (_l, sel, ext, check, x = {}) =>
		runScope(
			{
				extensions: x.ext ?? true,
				builtinToolNames: x.tools ?? ["read"],
				extSelectors: [sel],
				...(x.deny ? { disallowedTools: x.deny } : {}),
			},
			ext,
			check,
			x.iso ? { isolated: true } : {},
		),
	);

	describe("the agent file's `isolated` wins over the spawn option", () => {
		it.each<[string, boolean | undefined, boolean | undefined, boolean]>([
			["isolated: true in the file applies when the spawn omits it", true, undefined, true],
			["isolated: true in the file overrides a spawn's isolated: false", true, false, true],
			["isolated: false in the file overrides a spawn's isolated: true", false, true, false],
			["the spawn option decides when the file leaves isolated unset", undefined, true, true],
		])("%s", async (_label, fileIsolated, optionIsolated, expectIsolated) => {
			setupAgent(
				{ extensions: true, builtinToolNames: ["read"], extSelectors: ["ext:foo"], isolated: fileIsolated },
				{ ext: { foo: ["foo_tool"] } },
			);
			await runRecon({ isolated: optionIsolated });
			if (expectIsolated) expect(lastToolsPassed()).not.toContain("foo_tool");
			else expect(lastToolsPassed()).toContain("foo_tool");
			expect(lastLoaderOpts().noExtensions).toBe(expectIsolated);
		});
	});
});

describe("agent-runner thinking level inheritance", () => {
	it.each<[string, string | undefined, string | undefined, string | undefined, string | undefined]>([
		["inherits the parent session level when neither option nor agent config sets one", "medium", undefined, undefined, "medium"],
		["prefers an explicit option over the parent session level", "medium", undefined, "high", "high"],
		["prefers the agent config over the parent session level", "medium", "low", undefined, "low"],
		["omits thinkingLevel when nothing sets it, so pi applies its own default", undefined, undefined, undefined, undefined],
	])("%s", async (_label, parentLevel, agentThinking, optionLevel, expected) => {
		prepareSession("OK");
		if (agentThinking) vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ thinking: agentThinking }) as any);
		await runRecon(
			optionLevel ? { thinkingLevel: optionLevel as any } : {},
			"go",
			parentLevel ? ({ ...ctx, thinkingLevel: parentLevel } as any) : ctx,
		);
		if (expected) expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ thinkingLevel: expected }));
		else expect(lastSessionOpts()).not.toHaveProperty("thinkingLevel");
	});
});

describe("resolveEffectiveMaxTurns", () => {
	let prevDefault: number | undefined;
	beforeEach(() => void (prevDefault = getDefaultMaxTurns()));
	afterEach(() => {
		setDefaultMaxTurns(prevDefault);
		vi.mocked(getAgentConfig).mockImplementation(defaultAgentCfg as any);
	});

	it.each<[string, number | undefined, number | undefined, number | undefined, number | undefined]>([
		["prefers an explicit value over the agent's own and the project default", 20, 7, 3, 3],
		["falls back to the agent's own max_turns", 20, 7, undefined, 7],
		["falls back to the project default when the agent sets none", 20, undefined, undefined, 20],
		["is unlimited when nothing sets a limit", undefined, undefined, undefined, undefined],
		["treats an explicit 0 as unlimited rather than as 'no opinion'", 20, 7, 0, undefined],
	])("%s", (_label, projectDefault, agentMaxTurns, explicit, expected) => {
		setDefaultMaxTurns(projectDefault);
		vi.mocked(getAgentConfig).mockReturnValue(makeAgentConfig(agentMaxTurns !== undefined ? { maxTurns: agentMaxTurns } : {}) as any);
		expect(resolveEffectiveMaxTurns("test-agent", explicit)).toBe(expected);
	});
});

describe("agent-runner turn limits", () => {
	type TurnExp = { steer: number; abort: boolean; steered?: boolean; aborted?: boolean };
	type TurnCfg = { defaultMax?: number | null; grace?: number; maxTurns?: number };
	let prevMax: number | undefined;
	let prevGrace: number;

	beforeEach(() => {
		prevMax = getDefaultMaxTurns();
		prevGrace = getGraceTurns();
	});
	afterEach(() => {
		setDefaultMaxTurns(prevMax);
		setGraceTurns(prevGrace);
	});

	function sessionWithTurns(turns: number) {
		const { session, listeners } = createSession("OK");
		session.prompt.mockImplementation(async () => {
			for (let i = 0; i < turns; i++) emit(listeners, { type: "turn_end" });
			session.messages.push(txtMsg("OK"));
		});
		return session;
	}

	function assertLimits(
		session: ReturnType<typeof createSession>["session"],
		result: { steered?: boolean; aborted?: boolean },
		exp: TurnExp,
	) {
		expect(session.steer).toHaveBeenCalledTimes(exp.steer);
		if (exp.steer > 0) expect(session.steer.mock.calls[0][0]).toContain("turn limit");
		if (exp.abort) expect(session.abort).toHaveBeenCalled();
		else expect(session.abort).not.toHaveBeenCalled();
		if (exp.steered !== undefined) expect(result.steered).toBe(exp.steered);
		if (exp.aborted !== undefined) expect(result.aborted).toBe(exp.aborted);
	}

	async function runWithTurns(turns: number, options: Record<string, unknown> = {}) {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		const session = sessionWithTurns(turns);
		createAgentSession.mockResolvedValue({ session });
		return { session, result: await runRecon(options) };
	}

	it.each<[string, number, TurnCfg, TurnExp]>([
		["does not steer or abort below limit", 3, { maxTurns: 5 }, { steer: 0, abort: false, steered: false }],
		["steers once on reaching limit, no abort", 5, { grace: 5, maxTurns: 5 }, { steer: 1, abort: false, steered: true }],
		["does not re-steer once soft limit latched", 8, { grace: 5, maxTurns: 5 }, { steer: 1, abort: false }],
		["hard-aborts once grace turns used up", 7, { grace: 2, maxTurns: 5 }, { steer: 1, abort: true, aborted: true }],
		["keeps running through grace window", 7, { grace: 3, maxTurns: 5 }, { steer: 1, abort: false, steered: true, aborted: false }],
		["treats maxTurns 0 as unlimited", 30, { maxTurns: 0 }, { steer: 0, abort: false }],
		["unlimited when nothing configures limit", 30, { defaultMax: null }, { steer: 0, abort: false }],
		["falls back to global default", 4, { defaultMax: 4, grace: 5 }, { steer: 1, abort: false }],
		["explicit maxTurns beats global default", 4, { defaultMax: 2, grace: 5, maxTurns: 10 }, { steer: 0, abort: false }],
	])("%s", async (_label, turns, cfg, exp) => {
		if (cfg.defaultMax !== undefined) setDefaultMaxTurns(cfg.defaultMax ?? undefined);
		if (cfg.grace !== undefined) setGraceTurns(cfg.grace);
		const { session, result } = await runWithTurns(turns, cfg.maxTurns !== undefined ? { maxTurns: cfg.maxTurns } : {});
		assertLimits(session, result, exp);
	});

	it("reports each turn to the caller's counter", async () => {
		const onTurnEnd = vi.fn();
		await runWithTurns(3, { maxTurns: 10, onTurnEnd });
		expect(onTurnEnd.mock.calls.map((c) => c[0])).toEqual([1, 2, 3]);
	});

	describe("on resume (#368)", () => {
		const resumeWithTurns = async (turns: number, options: Partial<Parameters<typeof resumeAgent>[2]> = {}) => {
			const session = sessionWithTurns(turns);
			return { session, result: await resumeAgent(session as any, "keep going", { type: "recon", ...options }) };
		};

		it.each<[string, number, number | undefined, TurnExp]>([
			["steers once on reaching the limit, and does not abort", 5, 5, { steer: 1, abort: false, steered: true, aborted: false }],
			["hard-aborts once the grace turns are used up", 7, 2, { steer: 1, abort: true, aborted: true }],
			["does not steer or abort below the limit", 3, undefined, { steer: 0, abort: false, steered: false, aborted: false }],
		])("%s", async (_label, turns, grace, exp) => {
			if (grace !== undefined) setGraceTurns(grace);
			const { session, result } = await resumeWithTurns(turns, { maxTurns: 5 });
			assertLimits(session, result, exp);
		});

		it("reports each resumed turn to the caller's counter", async () => {
			const onTurnEnd = vi.fn();
			await resumeWithTurns(3, { maxTurns: 10, onTurnEnd });
			expect(onTurnEnd.mock.calls.map((c) => c[0])).toEqual([1, 2, 3]);
		});
	});
});

describe("agent-runner abort signal forwarding", () => {
	const abortedSignal = () => {
		const c = new AbortController();
		c.abort();
		return c.signal;
	};

	it("does not prompt when the signal fired before session creation", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		const { session } = prepareSession("SHOULD NOT RUN");
		await expect(runRecon({ signal: abortedSignal() })).rejects.toThrow();
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("resumeAgent does not prompt when its signal is already aborted", async () => {
		const { session } = createSession("SHOULD NOT RUN");
		await resumeAgent(session as any, "continue", { type: "recon", signal: abortedSignal() });
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("aborts the session when the parent signal fires mid-run", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		const controller = new AbortController();
		const { session } = prepareSession("OK");
		session.prompt.mockImplementation(async () => {
			controller.abort();
			session.messages.push(txtMsg("OK"));
		});
		await runRecon({ signal: controller.signal });
		expect(session.abort).toHaveBeenCalled();
	});

	it("removes its listener once the run settles", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		const controller = new AbortController();
		const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
		const { session } = prepareSession("OK");
		await runRecon({ signal: controller.signal });
		expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
		controller.abort();
		expect(session.abort).not.toHaveBeenCalled();
	});

	it("registers nothing when no signal is supplied", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		const { session } = prepareSession("OK");
		await runRecon();
		expect(session.abort).not.toHaveBeenCalled();
	});
});

describe("resolveDefaultModel", () => {
	const parent = { provider: "anthropic", id: "parent-model" } as any;
	const haiku = { provider: "anthropic", id: "claude-haiku-4-5" } as any;
	const registry = (available?: any[], miss = false) => ({
		find: vi.fn((provider: string, id: string) => (miss ? undefined : ({ provider, id } as any))),
		getAvailable: available ? () => available : undefined,
	});

	it.each<[string, any, ReturnType<typeof registry>, string | undefined, any, boolean?]>([
		["returns the configured model when the registry has it available", parent, registry([haiku]), "anthropic/claude-haiku-4-5", haiku],
		["falls back to the parent when the model is NOT in the available set", parent, registry([haiku]), "openai/gpt-5", parent],
		["trusts `find` when the registry cannot enumerate availability", parent, registry(undefined), "anthropic/claude-haiku-4-5", haiku],
		["falls back to the parent when the registry cannot find the model", parent, registry(undefined, true), "anthropic/nope", parent],
		["falls back to the parent for a model string with no provider prefix", parent, registry([haiku]), "haiku", parent, false],
		["returns the parent model when no model is configured", parent, registry([haiku]), undefined, parent],
		["returns undefined when neither a config model nor a parent model exists", undefined, registry([haiku]), undefined, undefined],
	])("%s", (_label, parentModel, reg, configModel, expected, expectFindCalled) => {
		const res = resolveDefaultModel(parentModel, reg as any, configModel);
		if (expected === parent || expected === undefined) expect(res).toBe(expected);
		else expect(res).toEqual(expected);
		if (expectFindCalled === false) expect(reg.find).not.toHaveBeenCalled();
	});
});

describe("resolvePinnedCouncilModel and council advisor model pinning", () => {
	const parentModel = { provider: "anthropic", id: "parent-model" } as any;
	const casparModel = { provider: "magpie", id: "gemini-4-carbon" } as any;
	const otherModel = { provider: "openai", id: "gpt-5" } as any;
	const CASPAR = "magpie/gemini-4-carbon";
	const PIN = 'Pinned model "magpie/gemini-4-carbon" for council advisor "council-caspar"';
	const UNAVAIL = `${PIN} is not available (missing credentials or unavailable provider).`;
	const findCaspar = (provider: string, id: string) => (provider === "magpie" && id === "gemini-4-carbon" ? casparModel : undefined);

	function mockCouncilCasparConfig() {
		const cfg = DEFAULT_AGENTS.get("council-caspar")!;
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ displayName: cfg.displayName ?? cfg.name, extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce({ ...cfg, extensions: false });
	}

	const councilCtx = (opts: { registered?: boolean; available?: any[]; auth?: boolean } = {}) => ({
		...ctx,
		model: parentModel,
		modelRegistry: {
			find: vi.fn(opts.registered === false ? () => undefined : findCaspar),
			getAvailable: vi.fn(() => opts.available ?? [casparModel, parentModel]),
			...(opts.auth !== undefined ? { hasConfiguredAuth: vi.fn(() => opts.auth) } : {}),
		},
	});

	it("resolvePinnedCouncilModel throws when configModel or modelRegistry is missing", () => {
		expect(() =>
			resolvePinnedCouncilModel({ find: () => casparModel, getAvailable: () => [casparModel] }, undefined, "council-caspar"),
		).toThrow('Council advisor "council-caspar" has no pinned model configured.');
		expect(() => resolvePinnedCouncilModel(undefined, CASPAR, "council-caspar")).toThrow(
			`${PIN} cannot be verified because modelRegistry is unavailable.`,
		);
	});

	it("resolvePinnedCouncilModel throws when the pinned model is unregistered or unavailable", () => {
		const cases: Array<[any, string]> = [
			[{ find: () => undefined, getAvailable: () => [] }, `${PIN} is not registered.`],
			[{ find: () => casparModel, getAvailable: () => [otherModel] }, UNAVAIL],
			[{ find: () => casparModel, getAvailable: () => [casparModel], hasConfiguredAuth: () => false }, UNAVAIL],
		];
		for (const [reg, msg] of cases) expect(() => resolvePinnedCouncilModel(reg, CASPAR, "council-caspar")).toThrow(msg);
	});

	it.each<[string, Parameters<typeof councilCtx>[0], Partial<RunOptions>, string]>([
		["not registered", { registered: false, available: [parentModel] }, {}, `${PIN} is not registered.`],
		[
			"options.model attempts override",
			{ available: [casparModel, otherModel], auth: true },
			{ model: otherModel },
			'Council advisor "council-caspar" has pinned model "magpie/gemini-4-carbon" and cannot be overridden.',
		],
	])("runAgent throws when council-caspar's pinned model is %s", async (_l, cOpts, rOpts, msg) => {
		mockCouncilCasparConfig();
		await expect(runAgent(councilCtx(cOpts), "council-caspar", "Deliberate", { pi, ...rOpts })).rejects.toThrow(msg);
		expect(createAgentSession).not.toHaveBeenCalled();
	});

	it("runAgent throws when council-caspar's pinned model is excluded from getAvailable() or lacks auth", async () => {
		for (const opts of [
			{ available: [parentModel], auth: true },
			{ available: [casparModel], auth: false },
		]) {
			mockCouncilCasparConfig();
			await expect(runAgent(councilCtx(opts), "council-caspar", "Deliberate", { pi })).rejects.toThrow(`${PIN} is not available`);
			expect(createAgentSession).not.toHaveBeenCalled();
		}
	});

	it("runAgent succeeds with the pinned model when magpie/gemini-4-carbon is registered and available", async () => {
		mockCouncilCasparConfig();
		prepareSession("CASPAR VERDICT");
		const result = await runAgent(councilCtx({ auth: true }), "council-caspar", "Deliberate", { pi });
		expect(result.responseText).toBe("CASPAR VERDICT");
		expect(createAgentSession).toHaveBeenCalledTimes(1);
		expect(lastSessionOpts().model).toBe(casparModel);
	});
});

describe("runAgent post-creation setup cleanup", () => {
	type Session = ReturnType<typeof createSession>["session"];
	const boom = (msg: string) => () => {
		throw new Error(msg);
	};

	it.each<[string, (s: Session) => void, string]>([
		["setSessionName throws", (s) => s.setSessionName.mockImplementation(boom("setSessionName boom")), "setSessionName boom"],
		["bindExtensions rejects", (s) => s.bindExtensions.mockRejectedValue(new Error("bindExtensions failed")), "bindExtensions failed"],
		[
			"dispose also throws (preserves original)",
			(s) => (
				s.bindExtensions.mockRejectedValue(new Error("original bind failure")), s.dispose.mockImplementation(boom("dispose failure"))
			),
			"original bind failure",
		],
	])("disposes child AgentSession when %s", async (_label, arm, expectedErr) => {
		const { session } = prepareSession("never reached");
		arm(session);
		await expect(runAgent(ctx, "worker", "do work", { pi })).rejects.toThrow(expectedErr);
		expect(session.dispose).toHaveBeenCalledTimes(1);
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("emits session_shutdown and disposes the child AgentSession if onSessionCreated throws", async () => {
		const { session } = prepareSession("never reached");
		const emitShutdown = vi.fn(async () => {});
		(session as any).extensionRunner = { hasHandlers: vi.fn((e: string) => e === "session_shutdown"), emit: emitShutdown };

		await expect(runAgent(ctx, "worker", "do work", { pi, onSessionCreated: boom("onSessionCreated boom") })).rejects.toThrow(
			"onSessionCreated boom",
		);
		expect(emitShutdown).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
		expect(session.dispose).toHaveBeenCalledTimes(1);
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("unsubscribes earlier listeners and disposes the child AgentSession if subscription setup throws", async () => {
		const { session } = prepareSession("never reached");
		const firstUnsubscribe = vi.fn();
		let calls = 0;
		session.subscribe.mockImplementation(() => {
			if (++calls === 1) return firstUnsubscribe;
			throw new Error("subscribe boom");
		});
		await expect(runAgent(ctx, "worker", "do work", { pi })).rejects.toThrow("subscribe boom");
		expect(firstUnsubscribe).toHaveBeenCalledTimes(1);
		expect(session.dispose).toHaveBeenCalledTimes(1);
		expect(session.prompt).not.toHaveBeenCalled();
	});
});
