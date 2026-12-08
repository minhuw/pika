import { act, waitFor } from "@testing-library/react";
import { vi } from "vitest";
import type { WorkspaceSummary } from "../../src/lib/types";
import { NodesClient, type AgentThreadState, type NodeView } from "../../src/nodes/client";
import type {
	AgentAttachEntry,
	AgentInfo,
	AgentModelProviderCatalog,
	Checkout,
	ClientMessage,
	ClientRole,
	NodeMessage,
	PendingAgentUIRequest,
	TerminalInfo,
} from "../../src/nodes/contract";
import { type DevLatencyController, wrapWebSocketWithLatency } from "../../src/nodes/dev-latency";
import { clientIdentity, MemoryKeyStore } from "../../src/nodes/identity";
import { gitCheckout } from "./checkouts";
import { FakeNode, settle, socketTo } from "./fakeNode";

export const DEFAULT_HOME = "/home/me";
export const DEFAULT_REPO = `${DEFAULT_HOME}/repo`;

export const SAMPLE_CATALOG: AgentModelProviderCatalog[] = [
	{
		providerId: "anthropic",
		name: "Anthropic",
		configured: true,
		models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 }],
	},
];

export const MULTI_PROVIDER_CATALOG: AgentModelProviderCatalog[] = [
	{
		providerId: "anthropic",
		name: "Anthropic",
		configured: true,
		models: [
			{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 },
			{ id: "claude-haiku-3-5", name: "Claude 3.5 Haiku", reasoning: false, contextWindow: 200_000 },
		],
	},
	{
		providerId: "openai",
		name: "OpenAI",
		configured: true,
		models: [{ id: "gpt-5", name: "GPT-5", reasoning: true, contextWindow: 400_000 }],
	},
];

export function makeAgent(overrides?: Partial<AgentInfo>): AgentInfo;
export function makeAgent(id: string, overrides?: Partial<AgentInfo>): AgentInfo;
export function makeAgent(idOrOverrides: string | Partial<AgentInfo> = {}, extra: Partial<AgentInfo> = {}): AgentInfo {
	const overrides = typeof idOrOverrides === "string" ? { agentId: idOrOverrides, name: idOrOverrides, ...extra } : idOrOverrides;
	const id = overrides.agentId ?? "ag-1";
	return {
		agentId: id,
		sessionId: `sess-${id}`,
		rootSessionId: `sess-${id}`,
		name: id,
		cwd: DEFAULT_REPO,
		runState: "idle",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		pendingRequests: [],
		createdAt: 1_700_000_000_000,
		...overrides,
	};
}

export function makeConversation(overrides: Partial<AgentInfo> = {}): AgentInfo {
	const id = overrides.agentId ?? "conv-1";
	return makeAgent({
		agentId: id,
		sessionId: `sess-${id}`,
		rootSessionId: `sess-${id}`,
		name: "Chat One",
		kind: "conversation",
		cwd: `${DEFAULT_HOME}/.pika-node/conversations/${id}`,
		conversationTools: { memory: false, web: false, browser: false, mcp: false },
		...overrides,
	});
}

export function makeTerminal(overrides?: Partial<TerminalInfo>): TerminalInfo;
export function makeTerminal(id: string, overrides?: Partial<TerminalInfo>): TerminalInfo;
export function makeTerminal(idOrOverrides: string | Partial<TerminalInfo> = {}, extra: Partial<TerminalInfo> = {}): TerminalInfo {
	const overrides = typeof idOrOverrides === "string" ? { terminalId: idOrOverrides, title: idOrOverrides, ...extra } : idOrOverrides;
	return {
		terminalId: "t1",
		title: "bash",
		cwd: DEFAULT_REPO,
		cols: 80,
		rows: 24,
		pid: 42,
		createdAt: 1_700_000_000_000,
		argv: ["/bin/bash", "-l"],
		...overrides,
	};
}

export function makeThread(overrides: Partial<AgentThreadState> = {}): AgentThreadState {
	const id = overrides.agentId ?? "ag-1";
	return {
		agentId: id,
		attached: true,
		sessionId: `sess-${id}`,
		leafId: null,
		entries: [],
		hasMoreBefore: false,
		resync: false,
		generation: 1,
		runState: "idle",
		streamingMessages: [],
		bashExecutions: [],
		processes: [],
		loadedEntries: {},
		notices: [],
		...overrides,
	};
}

export function makeAgentEntry(
	id: string,
	role: "user" | "assistant",
	text: string,
	extra: Partial<AgentAttachEntry> = {},
): AgentAttachEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-12-07T10:00:00.000Z",
		message: { role, content: [{ type: "text", text }] },
		...extra,
	};
}

export function makeAgentEntries(id: string, count = 2): AgentAttachEntry[] {
	return Array.from({ length: count }, (_, idx) => {
		const i = idx + 1;
		return {
			id: `${id}-e${i}`,
			parentId: i === 1 ? null : `${id}-e${i - 1}`,
			type: "message",
			message: {
				role: i % 2 === 1 ? "user" : "assistant",
				content: i % 2 === 1 ? `prompt ${i}` : [{ type: "text", text: `reply ${i}` }],
			},
		};
	});
}

export function makeNodeView(
	id: string,
	agents: AgentInfo[] = [],
	opts: {
		name?: string;
		host?: string;
		home?: string;
		ready?: boolean;
		capabilities?: string[];
		terminals?: TerminalInfo[];
		checkouts?: Checkout[];
		fingerprint?: string;
		publicKey?: string;
	} = {},
): NodeView {
	const ready = opts.ready ?? true;
	const name = opts.name ?? id;
	const fp = opts.fingerprint ?? "f".repeat(64);
	return {
		info: {
			id,
			name,
			online: ready,
			...(opts.host ? { host: opts.host } : {}),
			...(opts.publicKey ? { publicKey: opts.publicKey } : {}),
		},
		pin: { node: id, fingerprint: fp, publicKey: "k", name, pinnedAt: 0 },
		link: ready
			? {
					kind: "ready",
					nodeFingerprint: fp,
					welcome: {
						type: "welcome",
						node: id,
						name,
						host: opts.host ?? `${name}.local`,
						home: opts.home ?? DEFAULT_HOME,
						version: "0.3.0",
						buildNumber: 2,
						activeRuns: 0,
						role: "admin",
						protocolVersion: 1,
						capabilities: opts.capabilities ?? ["agent", "checkouts", "conversation", "files"],
						limits: {
							maxRecordBytes: 1_000_000,
							maxSnapshotBytes: 1_000_000,
							maxReadBytes: 1_000_000,
							maxUploadBytes: 1_000_000,
							maxUploadChunkBytes: 65_536,
						},
					},
				}
			: { kind: "idle" },
		terminals: opts.terminals ?? [],
		agents,
		checkouts: opts.checkouts ?? [],
		listed: ready,
		agentsListed: ready,
		epoch: 1,
	} as unknown as NodeView;
}

export function makeDiffRequest(
	id = "req-diff-1",
	overrides: Partial<Extract<PendingAgentUIRequest, { method: "diff_review" }>> = {},
): Extract<PendingAgentUIRequest, { method: "diff_review" }> {
	return {
		id,
		method: "diff_review",
		title: "Apply edit to status.tsx",
		payload: {
			path: "apps/web/src/nodes/workspace/status.tsx",
			before: "const old = 1;",
			after: "const next = 2;",
			tool: "edit",
		},
		createdAt: 1_700_000_000_000,
		...overrides,
	};
}

export function makeWorkspaceSummary(id: string, overrides: Partial<WorkspaceSummary> = {}): WorkspaceSummary {
	const slug = overrides.slug ?? id.replace(/^ws-/, "");
	return {
		id,
		slug,
		name: overrides.name ?? id,
		roomName: `#ws-${slug}`,
		memberCount: 1,
		unreadCount: 0,
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
		...overrides,
	};
}

export function reply(node: FakeNode, id: string, result: unknown): void {
	void node.send({ type: "reply", id, result } as NodeMessage);
}

export function replyError(node: FakeNode, id: string, code: string, message = code): void {
	void node.send({ type: "reply", id, error: { code, message } } as NodeMessage);
}

export function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export interface Deferred<T = void> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (reason?: unknown) => void;
}

export function createDeferred<T = void>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

export const FAKE_TIMERS_OPTS = {
	toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "requestAnimationFrame", "cancelAnimationFrame"] as Array<
		"setTimeout" | "clearTimeout" | "setInterval" | "clearInterval" | "Date" | "requestAnimationFrame" | "cancelAnimationFrame"
	>,
};

const yieldTurn = () =>
	new Promise<void>((resolve) => {
		if (typeof setImmediate === "function") setImmediate(resolve);
		else queueMicrotask(resolve);
	});

/** Wait for async WebCrypto / socketTo / React effects while fake timers control setTimeout/rAF/Date. */
export async function waitUntil(predicate: () => boolean, label = "condition", timeoutMs = 5000): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (!predicate()) {
		if (performance.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
		await act(yieldTurn);
	}
}

/** Flush WebCrypto + socketTo + React updates cleanly while fake timers control setTimeout/rAF/Date. */
export async function flushAsync(turns = 6): Promise<void> {
	for (let i = 0; i < turns; i++) await act(yieldTurn);
}

export function installManualRaf() {
	let nextId = 1;
	const queue = new Map<number, FrameRequestCallback>();
	const origRaf = globalThis.requestAnimationFrame;
	const origCancel = globalThis.cancelAnimationFrame;
	vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
		const id = nextId++;
		queue.set(id, cb);
		return id;
	});
	vi.stubGlobal("cancelAnimationFrame", (id: number) => {
		queue.delete(id);
	});
	let now = 16;
	return {
		flushFrame: () => {
			now += 16;
			const batch = [...queue.entries()];
			queue.clear();
			for (const [, cb] of batch) cb(now);
		},
		restore: () => {
			vi.stubGlobal("requestAnimationFrame", origRaf);
			vi.stubGlobal("cancelAnimationFrame", origCancel);
		},
	};
}

export interface FakeNodeRpcOptions {
	home?: string;
	capabilities?: string[];
	role?: ClientRole;
	clientRole?: ClientRole;
	agents?: AgentInfo[];
	terminals?: TerminalInfo[];
	checkouts?: Checkout[];
	catalog?: AgentModelProviderCatalog[];
	attachEntries?: AgentAttachEntry[];
	onMessage?: (msg: ClientMessage, node: FakeNode) => boolean | void;
}

/** Installs standard welcome metadata and RPC defaults on a `FakeNode`, recording every received message. */
export function wireFakeNodeRpc(fake: FakeNode, options: FakeNodeRpcOptions = {}) {
	const home = options.home ?? DEFAULT_HOME;
	const agents = options.agents ?? [];
	const terminals = options.terminals ?? [];
	const checkouts = options.checkouts ?? [];
	const catalog = options.catalog ?? SAMPLE_CATALOG;
	const rpcCalls: ClientMessage[] = [];
	let catalogCalls = 0;

	const baseWelcome = fake.welcome.bind(fake);
	fake.welcome = () => ({
		...baseWelcome(),
		home,
		...(options.role ? { role: options.role } : {}),
		...(options.clientRole ? { clientRole: options.clientRole } : {}),
		capabilities: [...new Set([...baseWelcome().capabilities, ...(options.capabilities ?? ["agent", "checkouts", "conversation"])])],
	});

	const baseOnMessage = fake.onMessage;
	fake.onMessage = (msg: ClientMessage, node: FakeNode) => {
		rpcCalls.push(msg);
		if (options.onMessage?.(msg, node) === true) return;
		if ("id" in msg) {
			switch (msg.type) {
				case "term.list":
					return reply(node, msg.id, { terminals });
				case "checkouts.list":
					return reply(node, msg.id, { checkouts, truncated: false });
				case "agent.list":
					return reply(node, msg.id, { agents: [...agents] });
				case "agent.models":
					catalogCalls++;
					return reply(node, msg.id, { providers: catalog });
				case "agent.attach": {
					const found = agents.find((a) => a.agentId === msg.agentId);
					return reply(node, msg.id, {
						...(found?.sessionId ? { sessionId: found.sessionId } : {}),
						...(found?.leafId !== undefined ? { leafId: found.leafId } : {}),
						entries: options.attachEntries ?? [],
						hasMoreBefore: false,
						resync: false,
						generation: found?.generation ?? 1,
						runState: found?.runState ?? "idle",
					});
				}
				case "agent.detach":
					return reply(node, msg.id, { detached: true });
				case "agent.command":
					return reply(node, msg.id, { response: { command: msg.command.type } });
				case "agent.stop":
					return reply(node, msg.id, { stopped: true });
				case "fs.list":
					return reply(node, msg.id, { paths: ["src/index.ts"], truncated: false, source: "git" });
				case "git.status":
					return reply(node, msg.id, { top: checkouts[0]?.path ?? DEFAULT_REPO, entries: [], truncated: false });
			}
		}
		baseOnMessage(msg, node);
	};

	return { rpcCalls, agents, terminals, checkouts, getCatalogCalls: () => catalogCalls };
}

export async function pinFakeNode(fake: FakeNode, name = "mac") {
	const store = new MemoryKeyStore();
	const id = await clientIdentity(store);
	fake.allowed.add(id.fingerprint);
	await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name, pinnedAt: 1 });
	return { store, identity: id };
}

export interface ConnectFakeClientOptions extends FakeNodeRpcOptions {
	nodeId?: string;
	nodeName?: string;
	repoPath?: string;
	latencyController?: DevLatencyController;
	slashStorage?: Storage;
	/** Use pair + confirmPin handshake instead of pre-pinning in store. */
	pairFlow?: boolean;
}

export async function connectFakeClient(options: ConnectFakeClientOptions = {}) {
	const nodeId = options.nodeId ?? "node-1";
	const nodeName = options.nodeName ?? "mac";
	const fake = await FakeNode.create(nodeId);
	const repo = gitCheckout("a", options.repoPath ?? DEFAULT_REPO);
	const checkouts = options.checkouts ?? [repo];
	const wired = wireFakeNodeRpc(fake, { ...options, checkouts });

	const baseCreate = socketTo(fake, nodeName);
	const create = options.latencyController
		? () => wrapWebSocketWithLatency(baseCreate(), options.latencyController!)
		: baseCreate;

	const store = options.pairFlow ? new MemoryKeyStore() : (await pinFakeNode(fake, nodeName)).store;
	const client = new NodesClient({
		socketUrl: "ws://pika.test/api/v1/node/connect",
		store,
		label: "Test",
		socket: { create },
		...(options.slashStorage ? { slashCommandStorage: options.slashStorage } : {}),
	});

	await client.start();
	if (options.pairFlow) {
		await settle();
		fake.allowed.add(client.getSnapshot().fingerprint!);
		client.pair(nodeId);
		await settle();
		await client.confirmPin(nodeId);
		await settle();
	} else {
		await waitFor(() => {
			const nv = client.getSnapshot().nodes.find((n) => n.info.id === nodeId);
			if (nv?.link.kind !== "ready" || !nv.agentsListed) throw new Error("not ready");
		});
	}

	return {
		node: fake,
		fake,
		client,
		store,
		repo,
		...wired,
		agentOf: (id = "ag-1") => client.getSnapshot().nodes[0]?.agents?.find((a) => a.agentId === id),
		threadOf: (id = "ag-1"): AgentThreadState | undefined => client.getSnapshot().nodes[0]?.agentThreads?.get(id),
	};
}
