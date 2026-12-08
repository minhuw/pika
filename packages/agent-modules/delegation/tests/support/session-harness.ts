import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { getCurrentSystemPrompt, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager,
	type AgentSession, type AgentSessionRuntime, type CreateAgentSessionRuntimeFactory, type ExtensionAPI, type ExtensionContext, type ExtensionFactory, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import type { SessionModesRegistry, SwarmBoard, SwarmBoards, SwarmCard } from "../../board.ts";
import { registerCoach, type CoachOptions } from "../../coach.ts";
import { registerSwarm } from "../../swarm.ts";

export const DELEGATION_EXTENSION_PATH = fileURLToPath(new URL("../../index.ts", import.meta.url));
export const SESSION_LINK = "pi-extensions.session-link";
export const SESSION_MODES = Symbol.for("pi-extensions.session-modes");
export const SWARM_BOARDS = Symbol.for("pi-extensions.swarm-boards");
export const CHILD_SESSION_HOOKS = Symbol.for("pi-extensions.child-session-hooks");

export type { SessionModesRegistry };
type HookEntry = { name: string; extensionFactory: ExtensionFactory };
const globals = () => globalThis as Record<symbol, unknown>;

export function clearDelegationGlobals(): void {
	const g = globals();
	delete g[SESSION_MODES];
	delete g[SWARM_BOARDS];
	const hooks = g[CHILD_SESSION_HOOKS] as Set<HookEntry> | undefined;
	for (const h of hooks ?? []) if (h.name === "swarm-board") hooks!.delete(h);
}

export const getBoardRegistry = (): SwarmBoards => (globals()[SWARM_BOARDS] ??= { version: 1, boards: new Map(), listeners: new Set() }) as SwarmBoards;
export const getModeRegistry = (): SessionModesRegistry => (globals()[SESSION_MODES] ??= { modes: new Map(), listeners: new Set() }) as SessionModesRegistry;
export const getBoardHook = (): HookEntry | undefined => [...(globals()[CHILD_SESSION_HOOKS] as Set<HookEntry> | undefined) ?? []].find((h) => h.name === "swarm-board");
export const makeBoardCard = (id: string, status: SwarmCard["status"] = "todo", overrides: Partial<SwarmCard> = {}): SwarmCard =>
	({ id, title: `Task ${id}`, status, createdBy: "coordinator", updatedBy: "coordinator", createdAt: 1, updatedAt: 1, ...overrides });

export function publishBoardSnapshot(sessionId: string, cards: SwarmCard[]): SwarmBoard {
	const reg = getBoardRegistry();
	const board: SwarmBoard = { version: 1, sessionId, updatedAt: Math.max(Date.now(), (reg.boards.get(sessionId)?.updatedAt ?? 0) + 1), cards };
	reg.boards.set(sessionId, board);
	for (const listener of [...reg.listeners]) listener(board);
	return board;
}

export const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
export async function waitUntil(condition: () => boolean) {
	for (let tries = 0; tries < 200 && !condition(); tries++) await settle(5);
	expect(condition()).toBe(true);
}

export interface DelegationSandbox {
	root: string; agentDir: string; sessionDir: string; cwd: string;
	track: (d: { dispose(): Promise<void> }) => void; untrack: (d: { dispose(): Promise<void> }) => void; cleanup: () => Promise<void>;
}

export async function createDelegationSandbox(prefix = "pi-delegation-"): Promise<DelegationSandbox> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const [agentDir, sessionDir, cwd] = ["agent", "sessions", "work"].map((d) => join(root, d)) as [string, string, string];
	await Promise.all([agentDir, sessionDir, cwd].map((d) => mkdir(d)));
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	clearDelegationGlobals();
	const tracked: { dispose(): Promise<void> }[] = [];
	return {
		root, agentDir, sessionDir, cwd,
		track: (d) => tracked.push(d),
		untrack: (d) => { const idx = tracked.indexOf(d); if (idx >= 0) tracked.splice(idx, 1); },
		async cleanup() {
			try { for (const s of tracked.splice(0).reverse()) await s.dispose(); } finally {
				if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev;
				clearDelegationGlobals();
				await rm(root, { recursive: true, force: true });
			}
		},
	};
}

const baseUi = (overrides: Partial<Pick<ExtensionUIContext, "notify" | "setStatus">> = {}): ExtensionUIContext => {
	const target: Record<string, unknown> = {
		select: async () => undefined, confirm: async () => false, input: async () => undefined, editor: async () => undefined,
		custom: async () => undefined, onTerminalInput: () => () => {}, getEditorText: () => "", getAllThemes: () => [],
		getTheme: () => undefined, getEditorComponent: () => undefined, getToolsExpanded: () => false,
		setTheme: () => ({ success: false, error: "UI not available" }), ...overrides,
	};
	return new Proxy(target, { get: (t, p) => (typeof p === "string" ? (p in t ? t[p] : p === "then" ? undefined : () => {}) : undefined) }) as unknown as ExtensionUIContext;
};

export function createRecordingUi() {
	const notes: { message: string; type?: string }[] = [];
	const statuses = new Map<string, string | undefined>();
	const control = { failStatus: false };
	const context = baseUi({
		notify: (message: string, type?: string) => notes.push({ message, type }),
		setStatus: (key: string, text: string | undefined) => { if (control.failStatus) throw new Error("stale context"); statuses.set(key, text); },
	});
	return { notes, statuses, control, context };
}

export type CapturedMessage = { role: string; content: unknown; sections?: unknown; toolsAdded?: { name: string }[]; toolsRemoved?: unknown };
export interface CapturedRequest { system: string; systems: CapturedMessage[]; conversation: CapturedMessage[] }

export function captureRequest(messages: Parameters<typeof getCurrentSystemPrompt>[0]): CapturedRequest {
	const copy = JSON.parse(JSON.stringify(messages)) as CapturedMessage[];
	return { system: getCurrentSystemPrompt(messages), systems: copy.filter((m) => m.role === "system"), conversation: copy.filter((m) => m.role !== "system") };
}

export const fauxStep = (requests: CapturedRequest[], reply: () => ReturnType<FauxResponseFactory>): FauxResponseFactory =>
	({ messages }) => { requests.push(captureRequest(messages)); return reply(); };
export const textOf = (m: CapturedMessage): string => typeof m.content === "string" ? m.content : (m.content as { text?: string }[]).map((p) => p.text ?? "").join("");
export function afterPrompt(request: CapturedRequest, prompt: string): string[] {
	const texts = request.conversation.map(textOf);
	const start = texts.lastIndexOf(prompt);
	expect(start).toBeGreaterThanOrEqual(0);
	return texts.slice(start + 1);
}
export const branchCustom = <T>(session: AgentSession, customType: string): T[] =>
	session.sessionManager.getBranch().flatMap((e) => (e.type === "custom" && e.customType === customType ? [e.data as T] : []));
export const branchCustomMessages = (session: AgentSession, customType: string) =>
	session.sessionManager.getBranch().flatMap((e) => (e.type === "custom_message" && e.customType === customType ? [e] : []));

export interface CreateDelegationSessionOptions {
	sandbox: DelegationSandbox; sessionManager?: SessionManager; api?: string; provider?: string; contextWindow?: number;
	settings?: Parameters<typeof SettingsManager.inMemory>[0]; loadExtension?: boolean; coachOptions?: CoachOptions;
	extensionFactories?: ExtensionFactory[]; mode?: ExtensionContext["mode"]; ui?: "recording" | "quiet" | "none";
	bindAsChild?: boolean; commandContextActions?: boolean; defaultResponses?: number;
}

export async function createDelegationSession(options: CreateDelegationSessionOptions) {
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	const faux = fauxProvider({ api: options.api ?? "delegation-test-api", provider: options.provider ?? "delegation-test", models: [options.contextWindow === undefined ? { id: "test" } : { id: "test", contextWindow: options.contextWindow }] });
	const settingsManager = SettingsManager.inMemory(options.settings ?? { retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } });
	const ui = createRecordingUi();
	const uiMode = options.ui ?? "recording";
	const uiContext = uiMode === "recording" ? ui.context : uiMode === "quiet" ? baseUi() : undefined;
	const requests: CapturedRequest[] = [];
	if (options.defaultResponses && options.defaultResponses > 0) {
		const respond = fauxStep(requests, () => fauxAssistantMessage("ok"));
		faux.setResponses(Array.from({ length: options.defaultResponses }, () => respond));
	}
	const additionalExtensionPaths = (options.loadExtension ?? !options.coachOptions) ? [DELEGATION_EXTENSION_PATH] : [];
	let api: ExtensionAPI | undefined;
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd, agentDir, settingsManager, modelRuntime,
			resourceLoaderOptions: {
				noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, additionalExtensionPaths,
				extensionFactories: [
					(pi) => { pi.registerProvider(faux.provider); api = pi; },
					...(options.coachOptions ? [(pi: ExtensionAPI) => { registerCoach(pi, registerSwarm(pi), options.coachOptions); }] : []),
					...(options.extensionFactories ?? []),
				],
			},
		});
		expect(services.resourceLoader.getExtensions().errors).toEqual([]);
		return { ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: faux.getModel("test") })), services, diagnostics: services.diagnostics };
	};

	let runtime: AgentSessionRuntime | undefined;
	let disposed = false;
	const unregisterFaux = () => modelRuntime.unregisterProvider(faux.provider.id);
	const errors: unknown[] = [];
	try {
		runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: options.sandbox.cwd, agentDir: options.sandbox.agentDir,
			sessionManager: options.sessionManager ?? SessionManager.create(options.sandbox.cwd, options.sandbox.sessionDir),
		});
		const rt = runtime;
		const bind = () => options.bindAsChild ? rt.session.bindExtensions({}) : rt.session.bindExtensions({
			mode: options.mode ?? "rpc", ...(uiContext ? { uiContext } : {}), onError: (error) => errors.push(error),
			...((options.commandContextActions ?? true) ? {
				commandContextActions: {
					waitForIdle: () => rt.session.waitForIdle(), newSession: (o) => rt.newSession(o), fork: (id, o) => rt.fork(id, o),
					navigateTree: (id, o) => rt.session.navigateTree(id, o), switchSession: (p, o) => rt.switchSession(p, o), reload: () => rt.session.reload(),
				},
			} : {}),
		});
		rt.setRebindSession(bind);
		await bind();
	} catch (error) {
		try { await runtime?.dispose(); } finally { disposed = true; unregisterFaux(); }
		throw error;
	}

	const rt = runtime;
	const harness = {
		runtime: rt, faux, requests, errors, ui,
		get session() { return rt.session; },
		get sessionId() { return rt.session.sessionManager.getSessionId(); },
		get events() { return api!.events; },
		command: (text: string) => rt.session.prompt(text),
		dispose: async () => {
			if (disposed) return;
			disposed = true;
			options.sandbox.untrack(harness);
			try { await rt.dispose(); } finally { unregisterFaux(); }
		},
	};
	options.sandbox.track(harness);
	return harness;
}
