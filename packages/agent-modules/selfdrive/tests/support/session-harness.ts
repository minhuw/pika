// Shared in-process Pi AgentSession test harness for selfdrive test suites.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, type FauxProviderHandle, type FauxResponseFactory, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
	ModelRuntime, SessionManager, SettingsManager,
	type AgentSession, type AgentSessionRuntime, type CreateAgentSessionRuntimeFactory,
	type Extension, type ExtensionAPI, type ExtensionContext, type ExtensionFactory, type ExtensionUIContext, type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { grants, type StandingApproval } from "../../grants.ts";
import { CHILD_SESSION_HOOKS, runtime as selfdriveRuntime, type ChildSessionHook } from "../../index.ts";

export interface RecordedMessage { role: string; content: unknown }
export interface RecordedRequest { texts: string[] }
export interface RecordedToolResult { role: "toolResult"; toolName: string; isError: boolean; content: { type: string; text?: string }[]; details?: Record<string, unknown> }
export interface SimpleToolResult { isError: boolean; text: string }
export interface RecordedNote { message: string; type?: string }
export interface RecordedConfirm { title: string; body: string }
export interface RecordingUi { notes: RecordedNote[]; statuses: Map<string, string | undefined>; confirms: RecordedConfirm[]; control: { confirm: (title: string) => Promise<boolean> }; context: ExtensionUIContext }
export interface KeepAwakeCounter { started: number; killed: number }
export interface KeepAwakeStub { awake: KeepAwakeCounter; restore: () => void }
export interface StartSelfdriveSessionOptions {
	cwd: string; agentDir: string; sessionDir?: string; sessionManager?: SessionManager; api?: string; provider?: string;
	keepRecentTokens?: number; noExtensions?: boolean; additionalExtensionPaths?: string[];
	extensionFactories?: (ExtensionFactory | InlineExtension)[]; register?: (pi: ExtensionAPI) => void;
	script?: FauxResponseStep[]; settleTimeoutMs?: number; mode?: ExtensionContext["mode"]; bindAsChild?: boolean;
}
export interface SelfdriveSessionHarness extends RecordingUi {
	runtime: AgentSessionRuntime; faux: FauxProviderHandle; requests: RecordedRequest[]; script: FauxResponseStep[];
	readonly session: AgentSession; readonly id: string; readonly status: string | undefined;
	readonly lastNote: RecordedNote | undefined; readonly grant: StandingApproval | undefined;
	activeTools: () => string[]; command: (text: string) => Promise<void>; settle: (count: number, timeoutMs?: number) => Promise<void>;
	entries: () => Record<string, unknown>[]; tasks: () => Record<string, unknown>[];
	toolResults: () => RecordedToolResult[]; messages: () => { content: string; details: Record<string, unknown> }[];
	dispose: () => Promise<void>;
}
export interface StartGuardSessionOptions {
	cwd: string; agentDir: string; api?: string; provider?: string; noExtensions?: boolean;
	extensionFactories?: (ExtensionFactory | InlineExtension)[]; linkParentId?: string;
}
export interface GuardSessionHarness { faux: FauxProviderHandle; session: AgentSession; extensions: Extension[]; toolResults: () => SimpleToolResult[]; dispose: () => Promise<void> }
export interface StartChildSessionOptions { cwd: string; agentDir: string; extraFactories?: (ExtensionFactory | InlineExtension)[]; linkParentId?: string }

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export async function until(condition: () => boolean, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) { if (Date.now() > deadline) throw new Error("timed out waiting"); await sleep(5); }
}
export async function settle(session: AgentSession, requests: readonly unknown[], count: number, timeoutMs = 4_000): Promise<void> {
	await until(() => requests.length >= count, timeoutMs);
	await session.waitForIdle();
	await sleep(10);
	expect(requests.length).toBe(count);
}
export const textOf = ({ content }: { content: unknown }): string =>
	typeof content === "string" ? content : (content as { text?: string }[]).map((p) => p.text ?? "").join("");
export const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function initGitRepo(dir: string, files: Record<string, string>, initArgs: string[] = []): void {
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", ...initArgs);
	git(dir, "config", "user.email", "test@example.com");
	git(dir, "config", "user.name", "Test");
	for (const [rel, content] of Object.entries(files)) {
		const target = join(dir, rel);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	}
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "init");
}

export function scopeAgentDir(agentDir: string): () => void {
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	let restored = false;
	return () => {
		if (restored) return;
		restored = true;
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev;
	};
}

export function stubKeepAwake(): KeepAwakeStub {
	const saved = selfdriveRuntime.keepAwake;
	const awake: KeepAwakeCounter = { started: 0, killed: 0 };
	selfdriveRuntime.keepAwake = () => { awake.started++; return { kill: () => { awake.killed++; } }; };
	let restored = false;
	return { awake, restore: () => { if (!restored) { restored = true; selfdriveRuntime.keepAwake = saved; } } };
}

export function createRecordingUi(): RecordingUi {
	const notes: RecordedNote[] = [];
	const statuses = new Map<string, string | undefined>();
	const confirms: RecordedConfirm[] = [];
	const control = { confirm: (_title: string): Promise<boolean> => Promise.resolve(true) };
	const noop = () => {};
	const context = {
		select: async () => undefined, input: async () => undefined, editor: async () => undefined, custom: async () => undefined,
		confirm: (title: string, body: string) => { confirms.push({ title, body }); return control.confirm(title); },
		onTerminalInput: () => noop, setWorkingMessage: noop, setWorkingVisible: noop, setWorkingIndicator: noop, setHiddenThinkingLabel: noop,
		setWidget: noop, setFooter: noop, setHeader: noop, setTitle: noop, pasteToEditor: noop, setEditorText: noop, getEditorText: () => "",
		addAutocompleteProvider: noop, setEditorComponent: noop, getEditorComponent: () => undefined, getAllThemes: () => [], getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "UI not available" }), getToolsExpanded: () => false, setToolsExpanded: noop,
		notify: (message: string, type?: string) => { notes.push({ message, type }); },
		setStatus: (key: string, text: string | undefined) => { statuses.set(key, text); },
	} as unknown as ExtensionUIContext;
	return { notes, statuses, confirms, control, context };
}

export function childHookFactories(): InlineExtension[] {
	const hooks = (globalThis as Record<symbol, unknown>)[CHILD_SESSION_HOOKS];
	return hooks instanceof Set
		? [...(hooks as Set<ChildSessionHook>)].filter((h) => typeof h?.name === "string" && typeof h.extensionFactory === "function").map((h) => ({ name: h.name, factory: h.extensionFactory }))
		: [];
}

async function createBaseDeps(api: string, provider: string, keepRecentTokens?: number) {
	return {
		faux: fauxProvider({ api, provider, models: [{ id: "test" }] }),
		modelRuntime: await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false }),
		settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false, ...(keepRecentTokens !== undefined ? { keepRecentTokens } : {}) } }),
	};
}

function makeServices(
	opts: { cwd: string; agentDir: string; noExtensions?: boolean; additionalExtensionPaths?: string[]; extensionFactories: (ExtensionFactory | InlineExtension)[] },
	deps: { settingsManager: SettingsManager; modelRuntime: ModelRuntime },
) {
	return createAgentSessionServices({
		cwd: opts.cwd, agentDir: opts.agentDir, settingsManager: deps.settingsManager, modelRuntime: deps.modelRuntime,
		resourceLoaderOptions: {
			...(opts.noExtensions !== undefined ? { noExtensions: opts.noExtensions } : {}),
			noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			...(opts.additionalExtensionPaths ? { additionalExtensionPaths: opts.additionalExtensionPaths } : {}),
			extensionFactories: opts.extensionFactories,
		},
	});
}

export async function startSelfdriveSession(options: StartSelfdriveSessionOptions): Promise<SelfdriveSessionHarness> {
	const deps = await createBaseDeps(options.api ?? "selfdrive-test-api", options.provider ?? "selfdrive-test", options.keepRecentTokens);
	const { faux } = deps;
	const ui = createRecordingUi();
	const requests: RecordedRequest[] = [];
	let api: ExtensionAPI | undefined;
	const script = [...(options.script ?? [])];
	const respond: FauxResponseFactory = (context, streamOptions, state, model) => {
		requests.push({ texts: (context.messages as unknown as RecordedMessage[]).filter((m) => m.role !== "system").map(textOf) });
		const step = script.shift();
		return typeof step === "function" ? step(context, streamOptions, state, model) : step ?? fauxAssistantMessage("ok");
	};
	faux.setResponses(Array.from({ length: 200 }, () => respond));

	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd: runtimeCwd, agentDir: runtimeAgentDir, sessionManager, sessionStartEvent }) => {
		const services = await makeServices({
			cwd: runtimeCwd, agentDir: runtimeAgentDir, noExtensions: options.noExtensions, additionalExtensionPaths: options.additionalExtensionPaths,
			extensionFactories: [(pi) => { pi.registerProvider(faux.provider); api = pi; options.register?.(pi); }, ...(options.extensionFactories ?? [])],
		}, deps);
		expect(services.resourceLoader.getExtensions().errors).toEqual([]);
		const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: faux.getModel("test") });
		return { ...created, services, diagnostics: services.diagnostics };
	};
	const sessionManager = options.sessionManager ?? (options.sessionDir ? SessionManager.create(options.cwd, options.sessionDir) : SessionManager.inMemory(options.cwd));
	const runtime = await createAgentSessionRuntime(createRuntime, { cwd: options.cwd, agentDir: options.agentDir, sessionManager });
	const bind = () => runtime.session.bindExtensions(options.bindAsChild ? {} : {
		mode: options.mode ?? "rpc", uiContext: ui.context,
		commandContextActions: {
			waitForIdle: () => runtime.session.waitForIdle(), newSession: (o) => runtime.newSession(o),
			fork: (id, o) => runtime.fork(id, o), navigateTree: (id, o) => runtime.session.navigateTree(id, o),
			switchSession: (p, o) => runtime.switchSession(p, o), reload: () => runtime.session.reload(),
		},
	});
	runtime.setRebindSession(bind);
	await bind();

	let disposed = false;
	const defaultSettleTimeoutMs = options.settleTimeoutMs ?? 4_000;
	const branch = () => runtime.session.sessionManager.getBranch();
	return {
		runtime, faux, requests, script, ...ui,
		get session() { return runtime.session; },
		get id() { return runtime.session.sessionManager.getSessionId(); },
		get status() { return ui.statuses.get("selfdrive"); },
		get lastNote() { return ui.notes.at(-1); },
		get grant() { return grants().find((g) => g.id === runtime.session.sessionManager.getSessionId()); },
		activeTools: () => api!.getActiveTools(),
		command: (text: string) => runtime.session.prompt(text),
		settle: (count: number, timeoutMs = defaultSettleTimeoutMs) => settle(runtime.session, requests, count, timeoutMs),
		entries: () => branch().flatMap((e) => e.type === "custom" && e.customType === "selfdrive" ? [e.data as Record<string, unknown>] : []),
		tasks: () => branch().flatMap((e) => e.type === "custom" && e.customType === "selfdrive-task" ? [e.data as Record<string, unknown>] : []),
		toolResults: () => branch().flatMap((e) => e.type === "message" && e.message.role === "toolResult" ? [e.message as unknown as RecordedToolResult] : []),
		messages: () => branch().flatMap((e) => e.type === "custom_message" && e.customType === "selfdrive" ? [{ content: e.content as string, details: e.details as Record<string, unknown> }] : []),
		dispose: async () => { if (!disposed) { disposed = true; await runtime.dispose(); } },
	};
}

const extractSimpleToolResults = (session: AgentSession): SimpleToolResult[] =>
	session.sessionManager.getBranch().flatMap((e) => e.type === "message" && e.message.role === "toolResult"
		? [{ isError: Boolean(e.message.isError), text: e.message.content.map((p) => (p.type === "text" ? p.text : "")).join("") }] : []);

export async function startGuardSession(options: StartGuardSessionOptions): Promise<GuardSessionHarness> {
	const deps = await createBaseDeps(options.api ?? `selfdrive-guard-${Math.random()}`, options.provider ?? "selfdrive-guard");
	const sessionManager = SessionManager.inMemory(options.cwd);
	if (options.linkParentId) sessionManager.appendCustomEntry("pi-extensions.session-link", { kind: "subagent", parentSessionId: options.linkParentId, agentType: "worker" });
	const services = await makeServices({
		cwd: options.cwd, agentDir: options.agentDir, noExtensions: options.noExtensions,
		extensionFactories: [(pi) => pi.registerProvider(deps.faux.provider), ...(options.extensionFactories ?? [])],
	}, deps);
	const loaded = services.resourceLoader.getExtensions();
	expect(loaded.errors).toEqual([]);
	const { session } = await createAgentSessionFromServices({ services, sessionManager, model: deps.faux.getModel("test") });
	await session.bindExtensions({});
	let disposed = false;
	return {
		faux: deps.faux, session, extensions: loaded.extensions, toolResults: () => extractSimpleToolResults(session),
		dispose: async () => {
			if (disposed) return;
			disposed = true;
			if (session.extensionRunner.hasHandlers("session_shutdown")) await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		},
	};
}

export const startChildSession = (options: StartChildSessionOptions): Promise<GuardSessionHarness> =>
	startGuardSession({
		cwd: options.cwd, agentDir: options.agentDir, api: `selfdrive-child-${Math.random()}`, provider: "selfdrive-child",
		noExtensions: true, extensionFactories: [...(options.extraFactories ?? []), ...childHookFactories()], linkParentId: options.linkParentId,
	});
