import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getCurrentSystemPrompt, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	type ExtensionUIContext,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";
import { createAgentHostContext, type AgentHostContext } from "../../../host-context.ts";
import { runScratchGc } from "../../gc.ts";
import {
	createModule as createScratchModule,
	SESSION_LINK_TYPE,
	settleScratchSweeps,
	TELEMETRY_TYPE,
} from "../../index.ts";
import { resolveCanonicalPath, scratchDir } from "../../policy.ts";
import { touchScratch } from "../../registry.ts";

export const SCRATCH_EXTENSION_PATH = fileURLToPath(new URL("../../index.ts", import.meta.url));
export const BRACED_HOME = `$${"{HOME}"}`;

export type ScratchSandbox = Awaited<ReturnType<typeof createScratchSandbox>>;
export type ScratchSessionHarness = Awaited<ReturnType<typeof startScratchSession>>;
export type ToolCall = ReturnType<typeof fauxToolCall>;
export type ToolCallHandler = (
	event: { toolName: string; input: unknown },
	ctx: ExtensionContext,
) => Promise<ToolCallEventResult | undefined>;

export const w = (filePath: string, content = "x\n") => fauxToolCall("write", { path: filePath, content });
export const ed = (filePath: string, oldText: string, newText: string) =>
	fauxToolCall("edit", { path: filePath, edits: [{ oldText, newText }] });
export const sh = (command: string) => fauxToolCall("bash", { command });
export const sc = (action: string, extra?: Record<string, unknown>) => fauxToolCall("scratch", { action, ...extra });
export const promptTitle = (target: string): string => `Allow write outside project (${resolveCanonicalPath(target)})?`;

export function expectContains(text: string | undefined, parts: readonly string[], label?: string): void {
	for (const part of parts) expect(text, label ?? part).toContain(part);
}

export async function createScratchSandbox(prefixOrOptions: string | { prefix?: string; createOutsideDir?: boolean } = "pi-scratch-test-") {
	const { prefix = "pi-scratch-test-", createOutsideDir = true } =
		typeof prefixOrOptions === "string" ? { prefix: prefixOrOptions } : prefixOrOptions;
	const sandboxRoot = await mkdtemp(path.join(os.tmpdir(), prefix));
	const [projectCwd, outsideDir, agentDir, sessionDir] = ["project", "outside", "agent", "sessions"].map((d) =>
		path.join(sandboxRoot, d),
	) as [string, string, string, string];
	await Promise.all(
		[projectCwd, ...(createOutsideDir ? [outsideDir] : []), agentDir, sessionDir].map((d) => mkdir(d, { recursive: true })),
	);
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	let host = createAgentHostContext({ config: { agentDir } });

	const startSession = (opts?: Partial<StartScratchSessionOptions>) =>
		startScratchSession({ cwd: projectCwd, agentDir, sessionDir, host, ...opts });
	async function withSession<T>(
		optsOrFn: Partial<StartScratchSessionOptions> | ((h: ScratchSessionHarness) => Promise<T>),
		maybeFn?: (h: ScratchSessionHarness) => Promise<T>,
	): Promise<T> {
		const [opts, fn] = typeof optsOrFn === "function" ? [undefined, optsOrFn] : [optsOrFn, maybeFn!];
		const h = await startSession(opts);
		try {
			return await fn(h);
		} finally {
			await h.dispose();
		}
	}

	return {
		sandboxRoot,
		projectCwd,
		outsideDir,
		agentDir,
		sessionDir,
		get host() {
			return host;
		},
		resetHost: () => {
			host = createAgentHostContext({ config: { agentDir } });
		},
		ws: (...parts: string[]) => path.join(scratchDir(projectCwd), ...parts),
		touch: (opts: Parameters<typeof touchScratch>[1]) => touchScratch(projectCwd, opts, agentDir),
		gc: (opts?: Partial<Parameters<typeof runScratchGc>[0]>) => runScratchGc({ cwd: projectCwd, agentDir, ...opts }),
		startSession,
		withSession,
		cleanup: async () => {
			await settleScratchSweeps(host);
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			await rm(sandboxRoot, { recursive: true, force: true });
		},
	};
}

export async function pinTempHome(homeDir: string) {
	const prevHome = process.env.HOME;
	await mkdir(homeDir, { recursive: true });
	const canonical = resolveCanonicalPath(homeDir);
	process.env.HOME = canonical;
	return {
		homeDir: canonical,
		restore: () => (prevHome === undefined ? delete process.env.HOME : (process.env.HOME = prevHome)),
	};
}

export const git = (cwd: string, args: string[]): string =>
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function initGitRepo(dir: string): void {
	fs.mkdirSync(dir, { recursive: true });
	for (const args of [["init"], ["config", "user.email", "test@example.com"], ["config", "user.name", "Test User"]]) git(dir, args);
}

export function commitFile(dir: string, relPath: string, content: string, message = `commit ${relPath}`): void {
	const full = path.join(dir, relPath);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content, "utf8");
	git(dir, ["add", relPath]);
	git(dir, ["commit", "-m", message]);
}

export function createBareRemote(
	sandboxRoot: string,
	name: string,
	files: Record<string, string> = { "README.md": "seeded remote\n" },
): string {
	const remote = path.join(sandboxRoot, `${name}.git`);
	if (fs.existsSync(remote)) return remote;
	git(sandboxRoot, ["init", "--bare", remote]);
	const seed = path.join(sandboxRoot, `${name}-seed`);
	initGitRepo(seed);
	for (const [relPath, content] of Object.entries(files)) {
		const full = path.join(seed, relPath);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content, "utf8");
	}
	for (const args of [
		["add", ...Object.keys(files)],
		["commit", "-m", "init"],
		["remote", "add", "origin", remote],
		["push", "-u", "origin", "HEAD"],
	])
		git(seed, args);
	return remote;
}

export function loadToolCallHandler(host: AgentHostContext = createAgentHostContext()): ToolCallHandler {
	let toolCall: ToolCallHandler | undefined;
	createScratchModule(host)({
		on: (event: string, handler: ToolCallHandler) => {
			if (event === "tool_call") toolCall = handler;
		},
		registerTool: () => {},
		registerCommand: () => {},
	} as unknown as ExtensionAPI);
	return toolCall!;
}

export function makeHandlerCtx(
	cwd: string,
	opts: {
		hasUI?: boolean;
		child?: boolean;
		prompts?: string[];
		choice?: string | string[] | ((title: string) => string | Promise<string | undefined>);
		sessionId?: string;
	} = {},
): ExtensionContext {
	const hasUI = opts.hasUI ?? false;
	return {
		cwd,
		mode: hasUI ? "rpc" : "print",
		hasUI,
		ui: {
			select: hasUI
				? async (title: string) => {
						opts.prompts?.push(title);
						if (typeof opts.choice === "function") return opts.choice(title);
						return Array.isArray(opts.choice) ? (opts.choice.shift() ?? "Deny") : (opts.choice ?? "Deny");
					}
				: undefined,
		},
		sessionManager: {
			getSessionId: () => opts.sessionId ?? "handler-session",
			getEntries: () => (opts.child ? [{ type: "custom", customType: SESSION_LINK_TYPE, data: {} }] : []),
		},
	} as unknown as ExtensionContext;
}

export async function assertBlockedAndPrompted(
	toolCall: ToolCallHandler,
	toolName: string,
	cwd: string,
	cases: readonly [input: unknown, expectedPath: string][],
	options: { checkAllowOnce?: boolean } = {},
): Promise<void> {
	for (const [input, expectedPath] of cases) {
		const label = JSON.stringify(input);
		const expectedPrompt = [`Allow write outside project (${expectedPath})?`];
		const hp: string[] = [];
		const blocked = await toolCall({ toolName, input }, makeHandlerCtx(cwd, { hasUI: false, prompts: hp }));
		expect(blocked, label).toMatchObject({ block: true });
		expect(blocked?.reason, label).toContain(expectedPath);
		expect(hp).toEqual([]);

		const up: string[] = [];
		const denied = await toolCall({ toolName, input }, makeHandlerCtx(cwd, { hasUI: true, prompts: up, choice: "Deny" }));
		expect(denied, label).toMatchObject({ block: true });
		expect(up).toEqual(expectedPrompt);

		if (options.checkAllowOnce) {
			const ap: string[] = [];
			const ok = await toolCall({ toolName, input }, makeHandlerCtx(cwd, { hasUI: true, prompts: ap, choice: "Allow once" }));
			expect(ok, label).toBeUndefined();
			expect(ap).toEqual(expectedPrompt);
		}
	}
}

export async function assertAllowedUnprompted(
	toolCall: ToolCallHandler,
	toolName: string,
	cwd: string,
	inputs: readonly unknown[],
): Promise<void> {
	for (const input of inputs) {
		const prompts: string[] = [];
		const res = await toolCall({ toolName, input }, makeHandlerCtx(cwd, { hasUI: true, prompts, choice: "Deny" }));
		expect(res, JSON.stringify(input)).toBeUndefined();
		expect(prompts, JSON.stringify(input)).toEqual([]);
	}
}

export interface StartScratchSessionOptions {
	cwd: string;
	agentDir: string;
	sessionDir: string;
	host?: AgentHostContext;
	useScratchExtension?: boolean;
	binding?: "ui" | "headless" | "child";
	mode?: "tui" | "rpc" | "print" | "json";
	sessionManager?: SessionManager;
	selectHandler?: (title: string, options: string[]) => Promise<string | undefined>;
	choices?: string[];
	extraFactories?: ExtensionFactory[];
	api?: string;
	provider?: string;
	settleSweeps?: boolean;
}

export async function startScratchSession(options: StartScratchSessionOptions) {
	const host = options.host ?? createAgentHostContext({ config: { agentDir: options.agentDir } });
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	const faux = fauxProvider({
		api: options.api ?? "scratch-test-api",
		provider: options.provider ?? "scratch-test",
		models: [{ id: "test" }],
	});
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } });
	const choiceQueue = options.choices ? [...options.choices] : undefined;
	const selectHandler = options.selectHandler ?? (choiceQueue ? async () => choiceQueue.shift() ?? "Deny" : undefined);
	const notes: { message: string; type?: string }[] = [];
	const prompts: { title: string; options: string[] }[] = [];
	const noop = () => {};
	const uiBase: Record<string, unknown> = {
		select: async (title: string, opts: string[]) => (prompts.push({ title, options: opts }), selectHandler?.(title, opts)),
		confirm: async () => false,
		input: async () => undefined,
		editor: async () => undefined,
		custom: async () => undefined,
		onTerminalInput: () => noop,
		getEditorText: () => "",
		getAllThemes: () => [],
		setTheme: () => ({ success: false, error: "UI not available" }),
		getToolsExpanded: () => false,
		notify: (message: string, type?: string) => notes.push({ message, type }),
	};
	const ui = {
		notes,
		prompts,
		context: new Proxy(uiBase, { get: (t, p) => (p in t ? t[p as string] : noop) }) as unknown as ExtensionUIContext,
	};
	const capturedSystems: string[] = [];
	faux.setResponses([({ messages }) => (capturedSystems.push(getCurrentSystemPrompt(messages)), fauxAssistantMessage("ok"))]);

	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd: c, agentDir: a, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd: c,
			agentDir: a,
			settingsManager,
			modelRuntime,
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [
					...(options.useScratchExtension === false ? [] : [createScratchModule(host)]),
					(pi) => pi.registerProvider(faux.provider),
					...(options.extraFactories ?? []),
				],
			},
		});
		expect(services.resourceLoader.getExtensions().errors).toEqual([]);
		const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: faux.getModel("test") });
		return { ...created, services, diagnostics: services.diagnostics };
	};

	let runtime: AgentSessionRuntime | undefined;
	let disposed = false;
	const unregisterFaux = () => modelRuntime.unregisterProvider(faux.provider.id);
	const errors: unknown[] = [];
	const binding = options.binding ?? "ui";

	try {
		runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: options.cwd,
			agentDir: options.agentDir,
			sessionManager: options.sessionManager ?? SessionManager.create(options.cwd, options.sessionDir),
		});
		const rt = runtime;
		const bind = () =>
			binding === "child"
				? rt.session.bindExtensions({})
				: binding === "headless"
					? rt.session.bindExtensions({ mode: options.mode ?? "print", onError: (err) => errors.push(err) })
					: rt.session.bindExtensions({
							mode: options.mode ?? "rpc",
							uiContext: ui.context,
							onError: (err) => errors.push(err),
							commandContextActions: {
								waitForIdle: () => rt.session.waitForIdle(),
								newSession: (o) => rt.newSession(o),
								fork: (id, o) => rt.fork(id, o),
								navigateTree: (id, o) => rt.session.navigateTree(id, o),
								switchSession: (p, o) => rt.switchSession(p, o),
								reload: () => rt.session.reload(),
							},
						});
		rt.setRebindSession(bind);
		await bind();
		if (options.settleSweeps !== false) await settleScratchSweeps(host);
	} catch (error) {
		try {
			await runtime?.dispose();
		} finally {
			disposed = true;
			unregisterFaux();
		}
		throw error;
	}

	const rt = runtime;
	return {
		runtime: rt,
		session: rt.session,
		faux,
		ui,
		get prompts() {
			return ui.prompts.map((p) => p.title);
		},
		get notes() {
			return ui.notes.map((n) => n.message);
		},
		errors,
		capturedSystems,
		runTurns: async (turns: (ToolCall | ToolCall[])[], prompt = "go") => {
			faux.setResponses([...turns.map((t) => fauxAssistantMessage(Array.isArray(t) ? t : [t])), fauxAssistantMessage("done")]);
			await rt.session.prompt(prompt);
		},
		telemetry: () =>
			rt.session.sessionManager
				.getEntries()
				.flatMap((e) => (e.type === "custom" && e.customType === TELEMETRY_TYPE ? [e.data as Record<string, unknown>] : [])),
		toolResults: () =>
			rt.session.sessionManager.getBranch().flatMap((entry) =>
				entry.type === "message" && entry.message.role === "toolResult"
					? [
							{
								isError: Boolean((entry.message as { isError?: boolean }).isError),
								text: ((entry.message as { content?: { text?: string }[] }).content ?? []).map((p) => p.text ?? "").join(""),
							},
						]
					: [],
			),
		dispose: async () => {
			if (disposed) return;
			disposed = true;
			try {
				await rt.dispose();
			} finally {
				unregisterFaux();
			}
		},
	};
}
