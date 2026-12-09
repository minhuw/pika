import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { getCurrentSystemPrompt, InMemoryCredentialStore, type Model } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager,
	type AgentSession, type AgentSessionRuntime, type CreateAgentSessionRuntimeFactory, type ExtensionContext, type ExtensionFactory, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import {
	type AgentHostConfig,
	type AgentHostContext,
	createAgentHostContext,
	type DaemonDreamIpcBridge,
	type DaemonIngestIpcBridge,
	type DaemonIngestStatus,
	type DaemonIpcBridge,
	type DaemonRelayIpcBridge,
} from "../../../host-context.ts";
import { createModule as createPikaModule } from "../../index.ts";
import type { FakePika } from "./pika-server.ts";
import { MockProvider } from "./provider-server.ts";

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

export const OPENAI_PROVIDER = "pika-mock-openai";
export const openAiModel = (baseUrl: string): Model<"openai-completions"> => ({
	id: "mock-model", name: "Mock model", api: "openai-completions", provider: OPENAI_PROVIDER, baseUrl,
	reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4096,
}) as Model<"openai-completions">;

export interface RecordedIngestStream {
	sessionId: string;
	sessionFile: string;
	cwd: string;
	meta: Record<string, unknown>;
	pokes: number;
	closed: boolean;
}

export type RecordedHerderRun = Parameters<DaemonIngestIpcBridge["herderRun"]>[0];

/** In-memory mock of `DaemonIngestIpcBridge` recording daemon IPC stream notifications. */
export class FakeIngestBridge implements DaemonIngestIpcBridge {
	readonly streams = new Map<string, RecordedIngestStream>();
	readonly metaUpdates: Array<{ sessionId: string; meta: Record<string, unknown> }> = [];
	readonly herderRuns: RecordedHerderRun[] = [];
	statusOverride?: DaemonIngestStatus;

	openStream(params: { sessionId: string; sessionFile: string; cwd: string; meta?: Record<string, unknown> }): void {
		const meta = structuredClone(params.meta ?? {});
		this.streams.set(params.sessionId, {
			sessionId: params.sessionId,
			sessionFile: params.sessionFile,
			cwd: params.cwd,
			meta,
			pokes: 0,
			closed: false,
		});
		this.metaUpdates.push({ sessionId: params.sessionId, meta });
	}
	setMeta(params: { sessionId: string; meta: Record<string, unknown> }): void {
		const existing = this.streams.get(params.sessionId);
		const clone = structuredClone(params.meta);
		if (existing) existing.meta = clone;
		this.metaUpdates.push({ sessionId: params.sessionId, meta: clone });
	}
	poke(sessionId: string): void {
		const s = this.streams.get(sessionId);
		if (s) s.pokes++;
	}
	closeStream(sessionId: string): void {
		const s = this.streams.get(sessionId);
		if (s) s.closed = true;
	}
	herderRun(params: RecordedHerderRun): void {
		this.herderRuns.push(structuredClone(params));
	}
	async status(): Promise<DaemonIngestStatus> {
		return this.statusOverride ?? { enabled: true, state: "idle", pendingBytes: 0, trackedStreams: this.streams.size, serverUrl: "http://127.0.0.1:41999" };
	}
}

/** In-memory mock of `DaemonDreamIpcBridge` coordinating cross-session dream preemption. */
export class FakeDreamBridge implements DaemonDreamIpcBridge {
	private readonly listeners = new Set<(cwd: string) => void>();
	readonly activities: string[] = [];

	notifyActivity(cwd: string): void {
		this.activities.push(cwd);
	}
	triggerPreempt(cwd: string): void {
		for (const fn of [...this.listeners]) fn(cwd);
	}
	onPreempt(listener: (cwd: string) => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}
}

export const NOOP_RELAY_BRIDGE: DaemonRelayIpcBridge = {
	connect: () => ({ send: () => false, close: () => {} }),
	http: async () => ({ ok: false, status: 404, code: "not_found" }),
};

export interface WorkspaceOptions { prefix?: string; project?: string; clearEnv?: readonly string[]; onCleanup?: () => void }

/** Temp directory holding the agent dir, session dir, project cwd, and `AgentHostContext` of one test. */
export class Workspace {
	readonly project: string;
	readonly host: AgentHostContext;
	readonly ingest: FakeIngestBridge;
	readonly dream: FakeDreamBridge;
	private readonly onCleanup?: () => void;

	protected constructor(readonly root: string, project: string, onCleanup?: () => void) {
		this.project = project;
		this.onCleanup = onCleanup;
		this.ingest = new FakeIngestBridge();
		this.dream = new FakeDreamBridge();
		this.host = createAgentHostContext({ config: { agentDir: this.agentDir } });
	}

	static async create(options: WorkspaceOptions = {}): Promise<Workspace> {
		const ws = new Workspace(await mkdtemp(join(tmpdir(), options.prefix ?? "pi-pika-")), options.project ?? "project", options.onCleanup);
		for (const dir of [ws.agentDir, ws.sessionDir, ws.cwd]) await mkdir(dir, { recursive: true });
		for (const name of ["PIKA_DISABLED", ...(options.clearEnv ?? [])]) delete process.env[name];
		process.env.PI_CODING_AGENT_DIR = ws.agentDir;
		return ws;
	}

	get agentDir() { return join(this.root, "agent"); }
	get sessionDir() { return join(this.root, "sessions"); }
	get cwd() { return join(this.root, this.project); }
	get pikaDir() { return join(this.agentDir, "pika"); }

	configure(config: Partial<AgentHostConfig>, daemon?: DaemonIpcBridge | null): void {
		this.host.config = { agentDir: this.agentDir, ...config };
		if (daemon !== undefined) this.host.daemon = daemon ?? undefined;
	}

	enable(options: {
		serverUrl?: string;
		pika?: FakePika;
		relay?: DaemonRelayIpcBridge;
		ingest?: DaemonIngestIpcBridge;
		dream?: DaemonDreamIpcBridge;
		config?: Partial<AgentHostConfig>;
	} = {}): void {
		const serverUrl = options.serverUrl ?? options.pika?.url ?? "http://127.0.0.1:41999";
		this.host.config = { agentDir: this.agentDir, serverUrl, ...options.config };
		this.host.daemon = {
			agentHttp: options.pika
				? (req) => options.pika!.handleAgentHttp(req)
				: async () => ({ ok: false, status: 404, code: "not_found" }),
			relay: options.relay ?? NOOP_RELAY_BRIDGE,
			ingest: options.ingest ?? this.ingest,
			dream: options.dream ?? this.dream,
		};
	}

	disableDaemon(): void {
		this.host.daemon = undefined;
	}

	async cleanup(): Promise<void> {
		this.onCleanup?.();
		await rm(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

export interface SessionOptions {
	workspace: Workspace; extensions?: ExtensionFactory[]; extensionPaths?: string[]; sessionManager?: SessionManager; cwd?: string;
	openAiBaseUrl?: string; faux?: FauxProviderHandle; provider?: string; api?: string; models?: string[]; tools?: string[];
	keepRecentTokens?: number; ui?: ExtensionUIContext; mode?: ExtensionContext["mode"]; bindAsChild?: boolean;
}
export interface Harness { runtime: AgentSessionRuntime; readonly session: AgentSession; faux: FauxProviderHandle; errors: unknown[]; shutdown(): Promise<void> }

export async function startSession(options: SessionOptions): Promise<Harness> {
	const cwd = options.cwd ?? options.workspace.cwd;
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	const provider = options.provider ?? "pika-test";
	const models = (options.models ?? ["test"]).map((id) => ({ id })) as [{ id: string }, ...{ id: string }[]];
	const faux = options.faux ?? fauxProvider({ api: options.api ?? `${provider}-api`, provider, models });
	const baseUrl = options.openAiBaseUrl;
	const settingsManager = SettingsManager.inMemory({
		defaultTools: options.tools ?? [], retry: { enabled: false },
		compaction: { enabled: false, ...(options.keepRecentTokens !== undefined ? { keepRecentTokens: options.keepRecentTokens } : {}) },
	});
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd: runtimeCwd, agentDir, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd: runtimeCwd, agentDir, settingsManager, modelRuntime,
			resourceLoaderOptions: {
				noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
				additionalExtensionPaths: options.extensionPaths,
				extensionFactories: [
					(pi) => {
						pi.registerProvider(faux.provider);
						if (baseUrl) pi.registerProvider(OPENAI_PROVIDER, { baseUrl, apiKey: "test-key", api: "openai-completions", models: [{ ...openAiModel(baseUrl) }] });
					},
					...(options.extensions ?? []),
				],
			},
		});
		expect(services.resourceLoader.getExtensions().errors).toEqual([]);
		const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: baseUrl ? openAiModel(baseUrl) : (faux.getModel(models[0].id) ?? faux.getModel()) });
		return { ...created, services, diagnostics: services.diagnostics };
	};
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd, agentDir: options.workspace.agentDir, sessionManager: options.sessionManager ?? SessionManager.create(cwd, options.workspace.sessionDir),
	});
	const errors: unknown[] = [];
	const bind = () => runtime.session.bindExtensions(options.bindAsChild ? {} : {
		mode: options.mode ?? "rpc", ...(options.ui ? { uiContext: options.ui } : {}), onError: (error) => { errors.push(error); },
		commandContextActions: {
			waitForIdle: () => runtime.session.waitForIdle(), newSession: (o) => runtime.newSession(o), fork: (id, o) => runtime.fork(id, o),
			navigateTree: (id, o) => runtime.session.navigateTree(id, o), switchSession: (p, o) => runtime.switchSession(p, o), reload: () => runtime.session.reload(),
		},
	});
	runtime.setRebindSession(bind);
	await bind();
	let closed = false;
	return {
		runtime, faux, errors,
		get session() { return runtime.session; },
		async shutdown() { if (closed) return; closed = true; await runtime.dispose(); },
	};
}

export { RecordingUI } from "./ui.ts";
export interface ToolCallHarness { readonly session: AgentSession; faux: FauxProviderHandle; systems?: string[] }
export interface ToolResult { text: string; isError: boolean; details: unknown }

export const recordSystem = (systems: string[], answer: () => ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory =>
	({ messages }) => { systems.push(getCurrentSystemPrompt(messages)); return answer(); };

export function queueToolCall(h: Pick<ToolCallHarness, "faux" | "systems">, name: string, args: Parameters<typeof fauxToolCall>[1], after = "done"): void {
	const first = () => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
	const second = () => fauxAssistantMessage(after);
	h.faux.appendResponses(h.systems ? [recordSystem(h.systems, first), recordSystem(h.systems, second)] : [first(), second()]);
}

export async function callTool(h: ToolCallHarness, name: string, args: Parameters<typeof fauxToolCall>[1], after = "done"): Promise<ToolResult> {
	queueToolCall(h, name, args, after);
	await h.session.prompt(`call ${name}`);
	const result = h.session.messages.filter((m) => m.role === "toolResult" && m.toolName === name).at(-1) as
		{ content: { type: string; text?: string }[]; isError: boolean; details: unknown } | undefined;
	if (!result) throw new Error(`${name} was not called`);
	return { text: result.content.map((p) => p.text ?? "").join(""), isError: result.isError, details: result.details };
}

export async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5_000, label = "condition", intervalMs = 10): Promise<number> {
	const started = Date.now();
	for (;;) {
		if (await check()) return Date.now() - started;
		if (Date.now() - started > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
		await sleep(intervalMs);
	}
}

export const readText = (path: string): Promise<string> => readFile(path, "utf8");
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export const jsonlEntries = async (file: string): Promise<Record<string, any>[]> =>
	(await readText(file)).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
export const spooledNames = async (dir: string): Promise<string[]> =>
	(await readdir(dir).catch(() => [])).filter((name) => !name.endsWith(".tmp"));

export function git(cwd: string, ...args: string[]): string {
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
	return execFileSync("git", ["-C", cwd, "-c", "user.name=pika", "-c", "user.email=pika@example.com", "-c", "init.defaultBranch=main", ...args], { env, encoding: "utf8" });
}

export async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
	const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
	for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
	try { return await fn(); } finally {
		for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
	}
}

export interface IngestSuite {
	workspace: Workspace;
	readonly host: AgentHostContext;
	readonly ingest: FakeIngestBridge;
	pikaExtension(): ExtensionFactory;
	open(options?: Partial<Omit<SessionOptions, "workspace">> & { workspace?: Workspace }): Promise<Harness>;
	provider(): Promise<MockProvider>;
	track<T extends { shutdown(): Promise<void> } | { stop(): Promise<void> }>(resource: T): T;
	tempDir(prefix?: string): Promise<string>;
	waitStream(h: Harness, timeoutMs?: number, label?: string): Promise<string>;
}

/** Registers beforeEach/afterEach for Workspace + FakeIngestBridge and auto-cleans tracked sessions and temp dirs. */
export function ingestSuite(options: { beforeEach?: () => void | Promise<void>; afterEach?: () => void | Promise<void>; restoreMocks?: boolean } = {}): IngestSuite {
	const cleanups: (() => Promise<void>)[] = [];
	const env: IngestSuite = {
		workspace: undefined as unknown as Workspace,
		get host() { return env.workspace.host; },
		get ingest() { return env.workspace.ingest; },
		pikaExtension: () => createPikaModule(env.workspace.host),
		open: async (opts = {}) => env.track(await startSession({ workspace: env.workspace, ...opts })),
		provider: async () => env.track(await new MockProvider().start()),
		track<T extends { shutdown(): Promise<void> } | { stop(): Promise<void> }>(resource: T): T {
			cleanups.push(() => ("shutdown" in resource ? resource.shutdown() : resource.stop()));
			return resource;
		},
		async tempDir(prefix = "pika-test-") {
			const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
			cleanups.push(() => rm(dir, { recursive: true, force: true }));
			return dir;
		},
		async waitStream(h: Harness, timeoutMs = 5_000, label = "stream open") {
			const sid = h.session.sessionId;
			await waitFor(() => env.ingest.streams.has(sid), timeoutMs, label);
			return sid;
		},
	};
	beforeEach(async () => { await options.beforeEach?.(); env.workspace = await Workspace.create(); });
	afterEach(async () => {
		try {
			if (options.restoreMocks) vi.restoreAllMocks();
			for (const close of cleanups.splice(0).reverse()) await close();
			await options.afterEach?.();
		} finally { await env.workspace.cleanup(); }
	});
	return env;
}
