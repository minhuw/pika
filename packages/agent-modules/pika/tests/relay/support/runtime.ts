import { afterEach, beforeEach, expect } from "vitest";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, type FauxProviderHandle, type FauxResponseFactory, type fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentSession, ExtensionAPI, ExtensionContext, ExtensionFactory, ExtensionUIContext, SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentHostContext } from "../../../../host-context.ts";
import relayExtension from "../../../relay/index.ts";
import { MESSAGE_TYPE, timing } from "../../../relay/protocol.ts";
import { shared } from "../../../relay/shared.ts";
import { git, queueToolCall, RecordingUI, recordSystem, sleep, startSession as startBaseSession, waitFor, Workspace as BaseWorkspace, type Harness as BaseHarness } from "../../support/runtime.ts";
import { FakeRelay, type PushedMessage } from "./relay-server.ts";

export { git, queueToolCall, RecordingUI as Notes, recordSystem, sleep, waitFor };
const DEFAULT_TIMING = { ...timing };
export const PEER = { kind: "session" as const, sessionId: "peer", device: "desktop", name: "Peer" };
export const STEER = { deliverAs: "steer", triggerTurn: true };
export const FOLLOW_UP = { deliverAs: "followUp", triggerTurn: true };
export const RELAY_TOOLS = ["relay_list", "relay_send", "relay_status"];
export type ReplySpec = string | AssistantMessage | FauxResponseFactory;
export type ToolArgs = Parameters<typeof fauxToolCall>[1];
export const replyMsg = (x: ReplySpec) => typeof x === "string" ? fauxAssistantMessage(x) : x;

export class Workspace extends BaseWorkspace {
	static override async create(): Promise<Workspace> {
		const ws = await BaseWorkspace.create({ prefix: "pi-relay-", project: "project", clearEnv: ["PI_RELAY_DISABLED"] });
		Object.assign(timing, DEFAULT_TIMING);
		return ws;
	}
}

let activeRelayHost: AgentHostContext | undefined;

export function setModes(sessionId: string, ...modes: string[]): void {
	const host = activeRelayHost;
	if (!host) throw new Error("setModes called outside relaySuite");
	const existing = host.sessionModes.read(sessionId);
	for (const m of existing) if (!modes.includes(m)) host.sessionModes.set(sessionId, m, false);
	for (const m of modes) host.sessionModes.set(sessionId, m, true);
}

export interface Sent { message: { customType: string; content: unknown; display?: boolean; details?: unknown }; options: unknown }
export interface SessionOptions {
	workspace: Workspace; extensions?: ExtensionFactory[]; extensionsBefore?: ExtensionFactory[]; noRelay?: boolean; extensionPaths?: string[];
	sessionManager?: SessionManager; cwd?: string; faux?: FauxProviderHandle; mode?: ExtensionContext["mode"]; ui?: ExtensionUIContext; failSend?: () => boolean; keepRecentTokens?: number;
}
export interface Harness extends BaseHarness { sent: Sent[]; readonly id: string; ask(prompt: string, ...replies: ReplySpec[]): Promise<void> }
export interface NotedHarness extends Harness { notes: RecordingUI; note(cmd?: string): Promise<NonNullable<RecordingUI["last"]>> }
export type OpenOptions = Partial<Omit<SessionOptions, "workspace">> & { workspace?: Workspace };
export interface RelaySuiteOptions { base?: string; connect?: boolean; beforeEach?: (env: { workspace: Workspace; relay: FakeRelay }) => void | Promise<void>; beforeCleanup?: () => void | Promise<void>; afterCleanup?: () => void | Promise<void> }
export interface RelaySuite {
	readonly workspace: Workspace; readonly relay: FakeRelay; readonly host: AgentHostContext;
	open(options?: OpenOptions | RecordingUI): Promise<Harness>; online(options?: OpenOptions | RecordingUI): Promise<Harness>;
	noted(options?: OpenOptions & { waitOnline?: boolean }): Promise<NotedHarness>; track<T extends Harness>(harness: T): T;
	welcomed(id: string): FakeRelay["connections"]; pushReply(h: Harness, msg: PushedMessage, reply: string): Promise<string>;
}

const spying = (pi: ExtensionAPI, sent: Sent[], fail?: () => boolean): ExtensionAPI => new Proxy(pi, {
	get(target, name, receiver) {
		if (name === "sendMessage") return (message: Sent["message"], options?: unknown) => { if (fail?.()) throw new Error("sendMessage failed"); sent.push({ message, options }); return target.sendMessage(message as never, options as never); };
		const v = Reflect.get(target, name, receiver);
		return typeof v === "function" ? v.bind(target) : v;
	},
});
export async function startSession(options: SessionOptions): Promise<Harness> {
	const sent: Sent[] = [];
	const host = options.workspace.host;
	const base = await startBaseSession({
		...options,
		provider: "relay-test",
		models: ["test", "other"],
		extensions: [
			...(options.extensionsBefore ?? []),
			...(options.noRelay ? [] : [(pi: ExtensionAPI) => { relayExtension(spying(pi, sent, options.failSend), host); }]),
			...(options.extensions ?? []),
		],
	});
	return { runtime: base.runtime, faux: base.faux, errors: base.errors, sent, get session() { return base.runtime.session; }, get id() { return base.runtime.session.sessionId; }, ask: (prompt, ...replies) => { if (replies.length) base.faux.setResponses(replies.map(replyMsg)); return base.runtime.session.prompt(prompt); }, shutdown: () => base.shutdown() };
}

export const relayStatus = (sessionId: string, host: AgentHostContext | undefined = activeRelayHost): string | undefined =>
	host ? [...shared(host).members.values()].find((m) => m.sessionId === sessionId)?.member.status() : undefined;
export const waitOnline = (server: { online(id: string): unknown }, id: string, host: AgentHostContext | undefined = activeRelayHost) =>
	waitFor(() => server.online(id) !== undefined && relayStatus(id, host) === "online", 5_000, `${id} online`);
export const waitOffline = (server: { online(id: string): unknown }, id: string) =>
	waitFor(() => server.online(id) === undefined, 5_000, `${id} offline`);

export function relaySuite(options: RelaySuiteOptions = {}): RelaySuite {
	let workspace: Workspace | undefined;
	let relay: FakeRelay | undefined;
	const tracked = new Set<Harness>();
	const need = <T>(v: T | undefined): T => { if (!v) throw new Error("relaySuite used outside a test"); return v; };
	const track = <T extends Harness>(h: T): T => (tracked.add(h), h);
	const open = async (opts?: OpenOptions | RecordingUI) =>
		track(await startSession({ workspace: need(workspace), ...(opts instanceof RecordingUI ? { ui: opts.context() } : opts) }));
	const online = async (opts?: OpenOptions | RecordingUI) => {
		const h = await open(opts);
		await waitOnline(need(relay), h.id, need(workspace).host);
		return h;
	};
	const noted = async (opts: OpenOptions & { waitOnline?: boolean } = {}): Promise<NotedHarness> => {
		const notes = new RecordingUI();
		const h = await (opts.waitOnline === false ? open : online)({ ...opts, ui: notes.context() });
		return Object.assign(h, { notes, note: async (cmd = "/relay") => { await h.session.prompt(cmd); return notes.last!; } });
	};
	beforeEach(async () => {
		workspace = await Workspace.create();
		activeRelayHost = workspace.host;
		relay = await new FakeRelay().start(options.base);
		if (options.connect !== false) {
			workspace.enable({ serverUrl: relay.url, relay: relay.createBridge() });
		}
		await options.beforeEach?.({ workspace, relay });
	});
	afterEach(async () => {
		const [r, w, list] = [relay, workspace, [...tracked]];
		tracked.clear();
		try { await options.beforeCleanup?.(); for (const h of list) await h.shutdown(); }
		finally { relay = workspace = undefined; activeRelayHost = undefined; try { await r?.stop(); } finally { try { await w?.cleanup(); } finally { await options.afterCleanup?.(); } } }
		for (const h of list) expect(h.errors).toEqual([]);
	});
	return {
		get workspace() { return need(workspace); },
		get relay() { return need(relay); },
		get host() { return need(workspace).host; },
		open, online, noted, track,
		welcomed: (id) => need(relay).connections.filter((c) => c.hello?.id === id && c.welcomed),
		pushReply: async (h, msg, reply) => { setReplies(h, reply); const id = await need(relay).pushAck(h.id, msg); await waitReply(h, reply); return id; },
	};
}

export const setReplies = (h: Harness, ...items: ReplySpec[]) => h.faux.setResponses(items.map(replyMsg));
export const appendReplies = (h: Harness, ...items: ReplySpec[]) => h.faux.appendResponses(items.map(replyMsg));
export const textOf = (message: unknown): string => { const c = (message as { content?: unknown } | undefined)?.content; return typeof c === "string" ? c : Array.isArray(c) ? c.map((p: { type?: string; text?: string }) => (p.type === undefined || p.type === "text") ? p.text ?? "" : "").join("") : ""; };
export const texts = (session: AgentSession, role: string): string[] => session.messages.filter((m) => m.role === role).map(textOf);
export const waitReply = (h: Harness, text: string, timeoutMs = 5_000) => waitFor(() => texts(h.session, "assistant").includes(text), timeoutMs, text);
export const sentOf = (h: Harness, customType: string) => h.sent.filter((s) => s.message.customType === customType);
export const relayMsgs = (h: Harness) => h.session.messages.filter((m) => m.role === "custom" && (m as { customType?: string }).customType === MESSAGE_TYPE);
export const customEntries = (h: Harness, customType: string) => h.session.sessionManager.getEntries().filter((e) => e.type === "custom" && e.customType === customType);
export const branchCustom = (h: Harness, type: "custom" | "custom_message", customType: string) => h.session.sessionManager.getBranch().filter((e) => e.type === type && e.customType === customType);
export const toolResults = (h: Harness, tool: string) => h.session.messages.filter((m) => m.role === "toolResult" && m.toolName === tool).map((m) => { const r = m as { content: { text?: string }[]; isError: boolean }; return { text: r.content.map((p) => p.text ?? "").join(""), isError: r.isError }; });
export async function runTool(h: Harness, name: string, args: ToolArgs, prompt = name, after = "done") { queueToolCall(h, name, args, after); await h.session.prompt(prompt); return toolResults(h, name).at(-1)!; }
export const statusLines = (h: Harness) => toolResults(h, "relay_status").at(-1)!.text.split("\n").map((l) => l.replace(/, sent \d+s ago/, ""));

export function gate(reply: AssistantMessage | string = "first answer", onCall?: (ctx: { messages: Message[] }, opts?: Record<string, unknown>) => void) {
	let release!: () => void; let started!: () => void;
	const [released, begun] = [new Promise<void>((r) => { release = r; }), new Promise<void>((r) => { started = r; })];
	return { step: (async (ctx, opts) => { onCall?.(ctx, opts as Record<string, unknown> | undefined); started(); await released; return replyMsg(reply) as AssistantMessage; }) as FauxResponseFactory, release, started: begun };
}
export async function busyTurn(h: Harness, first: AssistantMessage | string, rest: ReplySpec[] = [], promptText = "work on something", onCall?: (ctx: { messages: Message[] }, opts?: Record<string, unknown>) => void) {
	const g = gate(first, onCall);
	const prompt = h.ask(promptText, g.step, ...rest);
	await g.started;
	return { ...g, prompt, finish: async (waitForReply?: string) => { g.release(); await prompt; if (waitForReply) await waitReply(h, waitForReply); } };
}
let fakeEntryId = 0;
export const fakeEntries = {
	user: (text = "hi"): SessionEntry => ({ type: "message", id: `e${++fakeEntryId}`, parentId: null, timestamp: "", message: { role: "user", content: text, timestamp: 0 } }) as SessionEntry,
	customMsg: (customType: string, details: unknown): SessionEntry => ({ type: "custom_message", id: `e${++fakeEntryId}`, parentId: null, timestamp: "", customType, content: "", display: false, details }) as SessionEntry,
	compaction: (firstKeptEntryId: string): SessionEntry => ({ type: "compaction", id: `e${++fakeEntryId}`, parentId: null, timestamp: "", summary: "s", firstKeptEntryId, tokensBefore: 1 }) as SessionEntry,
};
