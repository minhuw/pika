// Shared Pi AgentSessionRuntime test harness for the Language extension suites.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { getCurrentSystemPrompt, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxProvider, type FauxProviderHandle } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
	ModelRuntime, SessionManager, SettingsManager,
	type CreateAgentSessionRuntimeFactory, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { createAgentHostContext, type AgentHostConfig } from "../../../host-context.ts";
import { createModule as createLanguageModule } from "../../index.ts";

export const LANGUAGE_EXTENSION_PATH = fileURLToPath(new URL("../../index.ts", import.meta.url));
const WORK = "The language applies to what you write to the user; write messages to other agents, commit messages, and code comments in English unless the user or the project says otherwise.";
export const section = (base: string) => `<language>\nDefault response language: ${base}. A later language message overrides it. ${WORK} Keep code, identifiers, commands, and file paths unchanged.\n</language>`;
export const switchMessage = (active: string) => `Respond in ${active}, whatever language the user writes in. This overrides the default language. ${WORK} Keep code, identifiers, commands, and file paths unchanged.`;
export const resetMessage = (base: string) => `Ignore earlier language overrides. Respond in ${base}.`;
export const RESET_TO_USER = "Ignore earlier language overrides. Respond in the user's language.";

export type Message = { role: string; content: unknown };
export interface Captured { system: string; systems: number; conversation: Message[] }

export const capture = (messages: Parameters<typeof getCurrentSystemPrompt>[0]): Captured => {
	const copy = JSON.parse(JSON.stringify(messages)) as Message[];
	return { system: getCurrentSystemPrompt(messages), systems: copy.filter((m) => m.role === "system").length, conversation: copy.filter((m) => m.role !== "system") };
};
export const textOf = ({ content }: Message): string =>
	typeof content === "string" ? content : (content as { text?: string }[]).map((p) => p.text ?? "").join("");
export const afterPrompt = (request: Captured, prompt: string): string[] => {
	const texts = request.conversation.map(textOf);
	const start = texts.lastIndexOf(prompt);
	expect(start).toBeGreaterThanOrEqual(0);
	return texts.slice(start + 1);
};
export const languageMessages = (request: Captured) =>
	request.conversation.map(textOf).filter((t) => t.startsWith("Respond in ") || t.startsWith("Ignore earlier language overrides"));
export const expectUntouched = (request: Captured) => {
	expect(request.system).not.toContain("<language>");
	expect(languageMessages(request)).toEqual([]);
};
export const expectSamePrefix = (later: Captured, earlier: Captured): void => {
	expect(later.system).toBe(earlier.system);
	expect(later.systems).toBeLessThanOrEqual(earlier.systems);
	expect(JSON.stringify(later.conversation.slice(0, earlier.conversation.length))).toBe(JSON.stringify(earlier.conversation));
};

export interface LanguageTestEnv {
	readonly root: string; agentDir(): string; sessionDir(): string; cwd(): string; configPath(): string;
	writeConfig(value: unknown): Promise<void>; newManager(options?: { parentSession?: string }): SessionManager;
	track(d: { dispose(): Promise<void> }): void; untrack(d: { dispose(): Promise<void> }): void;
	setup(): Promise<void>; teardown(): Promise<void>;
}
export function createLanguageTestEnv(prefix = "pi-language-"): LanguageTestEnv {
	let root = "";
	let prevDir: string | undefined;
	const started: { dispose(): Promise<void> }[] = [];
	const [agentDir, sessionDir, cwd] = [() => join(root, "agent"), () => join(root, "sessions"), () => join(root, "work")];
	const configPath = () => join(agentDir(), "language.json");
	return {
		get root() { return root; },
		agentDir, sessionDir, cwd, configPath,
		writeConfig: (v) => writeFile(configPath(), typeof v === "string" ? v : JSON.stringify(v)),
		newManager: (opts) => SessionManager.create(cwd(), sessionDir(), opts),
		track(d) { started.push(d); },
		untrack(d) { const i = started.indexOf(d); if (i >= 0) started.splice(i, 1); },
		async setup() {
			root = await mkdtemp(join(tmpdir(), prefix));
			await Promise.all([agentDir(), sessionDir(), cwd()].map((p) => mkdir(p)));
			prevDir = process.env.PI_CODING_AGENT_DIR;
			process.env.PI_CODING_AGENT_DIR = agentDir();
		},
		async teardown() {
			try { for (const h of started.splice(0)) await h.dispose(); } finally {
				if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevDir;
				if (root) { await rm(root, { recursive: true, force: true }); root = ""; }
			}
		},
	};
}

export function recordingUi() {
	const notes: { message: string; type?: string }[] = [];
	const statuses = new Map<string, string | undefined>();
	const control = { failStatus: false };
	const noop = () => {};
	const context = {
		select: async () => undefined, confirm: async () => false, input: async () => undefined, editor: async () => undefined, custom: async () => undefined,
		onTerminalInput: () => noop, setWorkingMessage: noop, setWorkingVisible: noop, setWorkingIndicator: noop, setHiddenThinkingLabel: noop, setWidget: noop,
		setFooter: noop, setHeader: noop, setTitle: noop, pasteToEditor: noop, setEditorText: noop, getEditorText: () => "",
		addAutocompleteProvider: noop, setEditorComponent: noop, getEditorComponent: () => undefined, getAllThemes: () => [], getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "UI not available" }), getToolsExpanded: () => false, setToolsExpanded: noop,
		notify: (message: string, type?: string) => { notes.push({ message, type }); },
		setStatus: (key: string, text: string | undefined) => { if (control.failStatus) throw new Error("stale context"); statuses.set(key, text); },
	} as unknown as ExtensionUIContext;
	return { notes, statuses, control, context };
}

export interface LanguageSessionRuntimeOptions {
	api?: string; provider?: string; sessionManager?: SessionManager; mode?: ExtensionContext["mode"];
	extension?: boolean; hostConfig?: AgentHostConfig; register?: (pi: ExtensionAPI) => void; bindAsChild?: boolean; configureFaux?: (faux: FauxProviderHandle) => void;
}
export async function createLanguageSessionRuntime(env: LanguageTestEnv, options: LanguageSessionRuntimeOptions = {}) {
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	const faux = fauxProvider({ api: options.api ?? "language-test-api", provider: options.provider ?? "language-test", models: [{ id: "test" }] });
	options.configureFaux?.(faux);
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } });
	const ui = recordingUi();
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd: runtimeCwd, agentDir: runtimeAgentDir, sessionManager, sessionStartEvent }) => {
		const useHostModule = options.extension !== false && options.hostConfig !== undefined;
		const services = await createAgentSessionServices({
			cwd: runtimeCwd, agentDir: runtimeAgentDir, settingsManager, modelRuntime,
			resourceLoaderOptions: {
				noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
				additionalExtensionPaths: options.extension === false || useHostModule ? [] : [LANGUAGE_EXTENSION_PATH],
				extensionFactories: [
					(pi) => { pi.registerProvider(faux.provider); options.register?.(pi); },
					...(useHostModule ? [createLanguageModule(createAgentHostContext({ config: { agentDir: runtimeAgentDir, ...options.hostConfig } }))] : []),
				],
			},
		});
		expect(services.resourceLoader.getExtensions().errors).toEqual([]);
		const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: faux.getModel("test") });
		return { ...created, services, diagnostics: services.diagnostics };
	};
	const runtime = await createAgentSessionRuntime(createRuntime, { cwd: env.cwd(), agentDir: env.agentDir(), sessionManager: options.sessionManager ?? env.newManager() });
	const errors: unknown[] = [];
	const bind = () => runtime.session.bindExtensions(options.bindAsChild ? {} : {
		mode: options.mode ?? "rpc", uiContext: ui.context, onError: (e) => { errors.push(e); },
		commandContextActions: {
			waitForIdle: () => runtime.session.waitForIdle(), newSession: (o) => runtime.newSession(o), fork: (id, o) => runtime.fork(id, o),
			navigateTree: (id, o) => runtime.session.navigateTree(id, o), switchSession: (p, o) => runtime.switchSession(p, o), reload: () => runtime.session.reload(),
		},
	});
	runtime.setRebindSession(bind);
	await bind();
	let disposed = false;
	const disposable = { async dispose() { if (!disposed) { disposed = true; env.untrack(disposable); await runtime.dispose(); } } };
	env.track(disposable);
	return { runtime, faux, ui, errors, dispose: disposable.dispose };
}
