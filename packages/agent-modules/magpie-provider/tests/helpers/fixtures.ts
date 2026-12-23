import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEvent, Model, Provider, RefreshModelsContext, Usage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, InMemoryCredentialStore, normalizeContext } from "@earendil-works/pi-ai";
import type { AgentSession, CreateAgentSessionOptions, ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	createAgentSession,
	createEventBus,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, vi } from "vitest";

export function useTempAgentDir(prefix: string, extraEnv?: Record<string, string>) {
	const box = { dir: "" };
	beforeEach(() => {
		box.dir = mkdtempSync(join(tmpdir(), prefix));
		vi.stubEnv("PI_CODING_AGENT_DIR", box.dir);
		for (const [k, v] of Object.entries(extraEnv ?? {})) vi.stubEnv(k, v);
	});
	afterEach(() => {
		vi.restoreAllMocks(), vi.unstubAllGlobals(), vi.unstubAllEnvs();
		if (box.dir) rmSync(box.dir, { recursive: true, force: true });
	});
	return box;
}

export const stubFetch = (fn: (...args: any[]) => any) => {
	const mock = vi.fn(fn);
	return (vi.stubGlobal("fetch", mock), mock);
};
export const stubJson = (body: unknown) => stubFetch(async () => Response.json(body));
export const stubReject = (msg = "offline") => stubFetch(() => Promise.reject(new Error(msg)));
export const expectAuthFetch = (url: string, key: string, last = false, extra?: Record<string, unknown>) => {
	const exp = expect.objectContaining({ headers: { Authorization: `Bearer ${key}` }, ...extra });
	last ? expect(fetch).toHaveBeenLastCalledWith(url, exp) : expect(fetch).toHaveBeenCalledWith(url, exp);
};
export const idsOf = (xs: readonly { id: string }[]) => xs.map((m) => m.id);
export const msgCtx = (m: unknown[] | string = "Hi") =>
	normalizeContext({ messages: (typeof m === "string" ? [{ role: "user", content: m, timestamp: 0 }] : m) as AssistantMessage[] });

const defPub: RefreshModelsContext["publish"] = async ({ update }) => (update?.(), true);
type RefOpts = Partial<RefreshModelsContext>;
export const refreshCtx = (o: RefOpts = {}): RefreshModelsContext => ({
	allowNetwork: true,
	signal: new AbortController().signal,
	publish: defPub,
	...o,
});
export const ref = (p: Provider, o?: RefOpts) => p.refreshModels!(refreshCtx(o));
export async function startHttpServer(handler: RequestListener) {
	const server = createServer(handler);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	const close = () => (server.closeAllConnections(), new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res()))));
	return { server, port, origin: `http://127.0.0.1:${port}`, close };
}
export function createMockPi(overrides: Record<string, unknown> = {}) {
	const [handlers, commands] = [new Map<string, Array<(...args: any[]) => any>>(), new Map<string, any>()];
	const fnsA = {
		registerProvider: vi.fn(),
		registerTool: vi.fn(),
		appendEntry: vi.fn(),
		registerMcpServer: vi.fn(),
		unregisterMcpServer: vi.fn(),
	};
	const fnsB = { sendMessage: vi.fn(), getAllTools: vi.fn(() => []), getSettings: vi.fn(() => ({})), events: createEventBus() };
	const on = (e: string, fn: (...a: any[]) => any) => handlers.set(e, [...(handlers.get(e) ?? []), fn]);
	const registerCommand = (n: string, d: unknown) => commands.set(n, d);
	const pi = { on, registerCommand, ...fnsA, ...fnsB, ...overrides } as unknown as ExtensionAPI;
	const emit = async (e: string, payload: unknown, ctx: unknown) => {
		let res: unknown;
		for (const fn of handlers.get(e) ?? []) res = await fn(payload, ctx);
		return res;
	};
	return { pi, handlers, commands, emit, ...fnsA, ...fnsB };
}
export async function registerProviderAndSettle(runtime: ModelRuntime, provider: Provider<any>): Promise<void> {
	const pending: Promise<unknown>[] = [];
	const orig = runtime.refresh.bind(runtime);
	const spy = vi.spyOn(runtime, "refresh").mockImplementation((...a) => {
		const p = orig(...a);
		return (pending.push(p), p);
	});
	try {
		runtime.registerNativeProvider(provider), await Promise.allSettled(pending);
	} finally {
		spy.mockRestore();
	}
}
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const BASE_U = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
export const emptyUsage = (o: Partial<Usage> = {}): Usage => ({ ...BASE_U, cost: { ...ZERO }, ...o });
const BASE_M = { role: "assistant" as const, content: [], api: "openai-responses" as const, provider: "magpie", model: "codex/gpt-5.4" };
export const assistantMessage = (o: Partial<AssistantMessage> = {}): AssistantMessage => ({
	...BASE_M,
	usage: emptyUsage(),
	stopReason: "stop",
	timestamp: 1,
	...o,
});
const MA = { id: "codex/gpt-6-luna", name: "GPT-6 Luna", api: "openai-responses", provider: "magpie" };
const MB = { baseUrl: "http://127.0.0.1:3425/v1", reasoning: true, input: ["text"], contextWindow: 372000, maxTokens: 16384 };
const MC = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
export const magpieModel = (o: Partial<Model<any>> & Record<string, unknown> = {}) =>
	({ ...MA, ...MB, cost: { ...MC }, ...o }) as Model<any>;

export const eventStream = (...events: AssistantMessageEvent[]) => {
	const s = createAssistantMessageEventStream();
	for (const e of events) s.push(e);
	return s;
};
export async function drain<T>(stream: AsyncIterable<T>): Promise<T[]> {
	const out: T[] = [];
	for await (const item of stream) out.push(item);
	return out;
}
export const sseText = (events: unknown[], done = false) =>
	`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}${done ? "data: [DONE]\n\n" : ""}`;
export const sseResponse = (text: string, headers: Record<string, string> = {}) =>
	new Response(text, { status: 200, headers: { "content-type": "text/event-stream", ...headers } });
export const chatSse = (text = "ok", model = "test-model") => {
	const base = { id: "chat-1", object: "chat.completion.chunk", created: 1, model };
	const u = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
	const c1 = { ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] };
	return sseText([c1, { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: u }], true);
};
export const messagesSse = (text = "ok", model = "claude-sonnet-4-6") => {
	const u = { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	const msg = { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: u };
	const ev = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
	const d1 = ev("message_start", { message: msg }) + ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
	const d2 = ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } }) + ev("content_block_stop", { index: 0 });
	const d3 = ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { input_tokens: 1, output_tokens: 1 } });
	return d1 + d2 + d3 + ev("message_stop", {});
};
export const responsesSse = (text = "ok", id = "resp_1") => {
	const b = { type: "message", id: "msg_1", role: "assistant" };
	const u = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } };
	const content = [{ type: "output_text", text, annotations: [] }];
	const e1 = { type: "response.output_item.added", item: { ...b, status: "in_progress", content: [] } };
	const e2 = { type: "response.content_part.added", part: { type: "output_text", text: "", annotations: [] } };
	const e3 = { type: "response.output_text.delta", delta: text };
	const e4 = { type: "response.output_item.done", item: { ...b, status: "completed", content } };
	return sseText([e1, e2, e3, e4, { type: "response.completed", response: { id, status: "completed", usage: u } }]);
};

export async function withFakeTimers<T>(fn: () => Promise<T>): Promise<T> {
	vi.useFakeTimers();
	try {
		return await fn();
	} finally {
		vi.useRealTimers();
	}
}
export async function catchError(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (error) {
		return (expect(error).toBeInstanceOf(Error), error as Error);
	}
	throw new Error("Expected promise to reject");
}
export function catchSync(fn: () => unknown): unknown {
	try {
		fn();
	} catch (error) {
		return error;
	}
	throw new Error("Expected function to throw");
}
export function deferred<T = void>() {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}
type PullFn = (c: ReadableStreamDefaultController<Uint8Array>, n: number) => void;
export function pullStream(onPull: PullFn, strategy?: QueuingStrategy<Uint8Array>) {
	let count = 0;
	const cancel = vi.fn();
	const body = new ReadableStream<Uint8Array>({ pull: (c) => onPull(c, ++count), cancel }, strategy);
	return { body, cancel, pulls: () => count };
}

type BindOpts = Parameters<AgentSession["bindExtensions"]>[0];
type Picked = "cwd" | "agentDir" | "model" | "modelRuntime" | "sessionManager" | "settingsManager" | "thinkingLevel" | "noTools";
type SettingsArg = Parameters<typeof SettingsManager.inMemory>[0];
type ExtraA = { cwd: string; credentials?: InMemoryCredentialStore; modelsStorePath?: string; settings?: SettingsArg };
type ExtraB = {
	extensionFactories?: ExtensionFactory[];
	additionalExtensionPaths?: string[];
	bindExtensions?: BindOpts | ((s: AgentSession) => BindOpts) | false;
};
export type MagpieTestSessionOptions = Pick<CreateAgentSessionOptions, Picked> & ExtraA & ExtraB;
type RtOpts = Partial<Parameters<typeof ModelRuntime.create>[0]>;
export const createRuntime = (dir?: string, o: RtOpts = {}) => {
	const store = dir ? { modelsStorePath: join(dir, "models-cache.json") } : {};
	return ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, ...store, ...o });
};
export async function createMagpieTestSession(o: MagpieTestSessionOptions) {
	const agentDir = o.agentDir ?? o.cwd;
	const settingsManager = o.settingsManager ?? SettingsManager.inMemory(o.settings ?? { defaultTools: [] });
	const rtOpts = { credentials: o.credentials ?? new InMemoryCredentialStore(), modelsStorePath: o.modelsStorePath };
	const modelRuntime = o.modelRuntime ?? (await createRuntime(undefined, rtOpts));
	const flags = { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true };
	const { cwd, additionalExtensionPaths, extensionFactories, model, thinkingLevel, noTools } = o;
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		...flags,
		additionalExtensionPaths,
		extensionFactories,
	});
	await resourceLoader.reload();
	expect(resourceLoader.getExtensions().errors).toEqual([]);
	const sessionManager = o.sessionManager ?? SessionManager.inMemory(cwd);
	const base = { cwd, agentDir, modelRuntime, model, resourceLoader, sessionManager, settingsManager, thinkingLevel, noTools };
	const { session } = await createAgentSession(base);
	if (o.bindExtensions !== false) {
		const onError = (e: { error: string }) => {
			throw new Error(e.error);
		};
		try {
			await session.bindExtensions(typeof o.bindExtensions === "function" ? o.bindExtensions(session) : (o.bindExtensions ?? { onError }));
		} catch (error) {
			session.dispose();
			throw error;
		}
	}
	return { session, modelRuntime, resourceLoader, sessionManager, settingsManager };
}
