import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { Route, Routes, useLocation } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	isSpeculativeAgentId,
	NodesClient,
	type AgentThreadState,
	type OptimisticUserPrompt,
} from "../src/nodes/client";
import type {
	AgentAttachEntry,
	AgentInfo,
	AgentModelProviderCatalog,
	ClientMessage,
	NodeMessage,
} from "../src/nodes/contract";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { ConversationCanvas } from "../src/nodes/workspace/ConversationsView";
import { addTab, agentTab, tabOfAgent } from "../src/nodes/workspace/model";
import { NodeWorkspaces } from "../src/nodes/workspace/store";
import { ThreadTabShell } from "../src/nodes/workspace/ThreadTabShell";
import { NodesClientFactory, WorkspacePage } from "../src/pages/Workspace";
import { gitCheckout } from "./support/checkouts";
import { FakeNode, nodeCrypto, socketTo } from "./support/fakeNode";
import { renderWithApi } from "./support/render";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const HOME = "/home/me";

const SAMPLE_CATALOG: AgentModelProviderCatalog[] = [
	{
		providerId: "anthropic",
		name: "Anthropic",
		configured: true,
		models: [
			{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 },
		],
	},
];

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
	return {
		agentId: "ag-real-1",
		sessionId: "sess-real-1",
		rootSessionId: "sess-real-1",
		name: "Real Agent",
		cwd: `${HOME}/repo`,
		runState: "idle",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		pendingRequests: [],
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinking: "medium",
		pid: 4242,
		createdAt: 1_700_000_000_000,
		...overrides,
	};
}

function makeConversationAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
	return makeAgent({
		agentId: "conv-real-1",
		sessionId: "sess-conv-1",
		rootSessionId: "sess-conv-1",
		name: "CRDT Discussion",
		kind: "conversation",
		cwd: `${HOME}/.pika-node/conversations/conv-real-1`,
		conversationTools: { memory: true, web: false, browser: false, mcp: false },
		...overrides,
	});
}

function makeUserEntry(id: string, text: string): AgentAttachEntry {
	return {
		id,
		type: "message",
		timestamp: "2026-12-07T09:00:00.000Z",
		message: {
			role: "user",
			content: [{ type: "text", text }],
		},
	};
}

interface Deferred<T = void> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function LocationProbe() {
	const loc = useLocation();
	return <output data-location-path={loc.pathname} />;
}

interface HarnessOptions {
	initialAgents?: AgentInfo[];
	capabilities?: string[];
	initialPath?: string;
	onSpawn?: (msg: Extract<ClientMessage, { type: "agent.spawn" }>, node: FakeNode) => void;
	onSpawnConversation?: (msg: Extract<ClientMessage, { type: "conversation.spawn" }>, node: FakeNode) => void;
	onWorktreeCreate?: (msg: Extract<ClientMessage, { type: "worktree.create" }>, node: FakeNode) => void;
	onAttach?: (msg: Extract<ClientMessage, { type: "agent.attach" }>, node: FakeNode) => void;
	onCommand?: (msg: Extract<ClientMessage, { type: "agent.command" }>, node: FakeNode) => void;
	onStop?: (msg: Extract<ClientMessage, { type: "agent.stop" }>, node: FakeNode) => void;
}

async function mountWorkspaceHarness(options: HarnessOptions = {}) {
	const fake = await FakeNode.create("n1");
	const repo = gitCheckout("a", `${HOME}/repo`);
	const rpcCalls: Array<{ type: string; msg: ClientMessage }> = [];
	const agents = [...(options.initialAgents ?? [])];
	let catalogCalls = 0;

	const baseWelcome = fake.welcome.bind(fake);
	fake.welcome = () => ({
		...baseWelcome(),
		home: HOME,
		role: "admin",
		capabilities: [
			...baseWelcome().capabilities,
			"agent",
			"checkouts",
			...(options.capabilities ?? []),
		],
	});

	const baseOnMessage = fake.onMessage;
	fake.onMessage = (message: ClientMessage, node: FakeNode) => {
		rpcCalls.push({ type: message.type, msg: message });
		if ("id" in message) {
			if (message.type === "term.list") {
				return void node.send({ type: "reply", id: message.id, result: { terminals: [] } } as NodeMessage);
			}
			if (message.type === "checkouts.list") {
				return void node.send({ type: "reply", id: message.id, result: { checkouts: [repo], truncated: false } } as NodeMessage);
			}
			if (message.type === "agent.list") {
				return void node.send({ type: "reply", id: message.id, result: { agents: [...agents] } } as NodeMessage);
			}
			if (message.type === "agent.models") {
				catalogCalls++;
				return void node.send({ type: "reply", id: message.id, result: { providers: SAMPLE_CATALOG } } as NodeMessage);
			}
			if (message.type === "fs.list") {
				return void node.send({ type: "reply", id: message.id, result: { paths: ["src/index.ts"], truncated: false, source: "git" } } as NodeMessage);
			}
			if (message.type === "git.status") {
				return void node.send({ type: "reply", id: message.id, result: { top: `${HOME}/repo`, entries: [], truncated: false } } as NodeMessage);
			}
			if (message.type === "worktree.create" && options.onWorktreeCreate) {
				options.onWorktreeCreate(message, node);
				return;
			}
			if (message.type === "agent.spawn" && options.onSpawn) {
				options.onSpawn(message, node);
				return;
			}
			if (message.type === "conversation.spawn" && options.onSpawnConversation) {
				options.onSpawnConversation(message, node);
				return;
			}
			if (message.type === "agent.attach") {
				if (options.onAttach) {
					options.onAttach(message, node);
					return;
				}
				return void node.send({
					type: "reply",
					id: message.id,
					result: { entries: [], hasMoreBefore: false, resync: false, generation: 1, runState: "idle" },
				} as NodeMessage);
			}
			if (message.type === "agent.detach") {
				return void node.send({ type: "reply", id: message.id, result: { detached: true } } as NodeMessage);
			}
			if (message.type === "agent.command") {
				if (options.onCommand) {
					options.onCommand(message, node);
					return;
				}
				return void node.send({
					type: "reply",
					id: message.id,
					result: { response: { command: message.command.type } },
				} as NodeMessage);
			}
			if (message.type === "agent.stop") {
				if (options.onStop) {
					options.onStop(message, node);
					return;
				}
				return void node.send({ type: "reply", id: message.id, result: { stopped: true } } as NodeMessage);
			}
		}
		baseOnMessage(message, node);
	};

	const store = new MemoryKeyStore();
	const id = await clientIdentity(store);
	fake.allowed.add(id.fingerprint);
	await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: "mac", pinnedAt: 1 });

	let client!: NodesClient;
	const factory = (opts: ConstructorParameters<typeof NodesClient>[0]) => {
		client = new NodesClient({ ...opts, store, socket: { create: socketTo(fake) } });
		return client;
	};

	const fakeFetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("/api/health")) {
			return new Response(JSON.stringify({ ok: true, version: "0.3.0", basePath: "/", features: ["nodes"] }), { status: 200 });
		}
		if (url.includes("/api/v1/workspace/projects")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
		if (url.includes("/api/v1/workspace/project-keys")) return new Response(JSON.stringify({ keys: [] }), { status: 200 });
		if (url.includes("/api/v1/workspaces")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
		if (url.includes("/api/v1/agents")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
		return new Response(JSON.stringify({}), { status: 200 });
	}) as typeof fetch;

	const view = renderWithApi(
		<NodesClientFactory.Provider value={factory}>
			<LocationProbe />
			<Routes>
				<Route path="/workspace/:node?/:terminal?" element={<WorkspacePage />} />
			</Routes>
		</NodesClientFactory.Provider>,
		fakeFetch,
		options.initialPath ?? "/workspace/n1",
	);

	await waitFor(() => expect(catalogCalls).toBeGreaterThanOrEqual(1));
	await waitFor(() => {
		const nodeView = client.getSnapshot().nodes.find((n) => n.info.id === "n1");
		expect(nodeView?.link.kind).toBe("ready");
		expect(nodeView?.agentsListed).toBe(true);
	});

	return { fake, repo, client, rpcCalls, agents, view };
}

const FAKE_TIMERS_OPTS = {
	toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "requestAnimationFrame", "cancelAnimationFrame"] as Array<
		"setTimeout" | "clearTimeout" | "setInterval" | "clearInterval" | "Date" | "requestAnimationFrame" | "cancelAnimationFrame"
	>,
};

/** Wait for async WebCrypto / socketTo / React effects while fake timers control setTimeout/rAF/Date. */
async function waitUntil(predicate: () => boolean, label = "condition", timeoutMs = 5000): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (!predicate()) {
		if (performance.now() > deadline) {
			throw new Error(`Timed out waiting for ${label}`);
		}
		await act(async () => {
			await new Promise<void>((resolve) => {
				if (typeof setImmediate === "function") setImmediate(resolve);
				else queueMicrotask(resolve);
			});
		});
	}
}

/** Flush WebCrypto + socketTo + React updates cleanly while fake timers control setTimeout/rAF/Date. */
async function flushAsync(turns = 6) {
	for (let i = 0; i < turns; i++) {
		await act(async () => {
			await new Promise<void>((resolve) => {
				if (typeof setImmediate === "function") setImmediate(resolve);
				else queueMicrotask(resolve);
			});
		});
	}
}

describe("Phase 3: Speculative ThreadTabShell, Store-Owned Optimistic Prompts & 0-Unmount FLIP Handoff", () => {
	it("renders 0ms user bubble, preserves ComposerDock mountCount === 1 & focus, runs FLIP + staged status across 300ms RTT + 1.2s cold fork, and preserves bubble DOM identity via handoffKeys", async () => {
		let spawnMsgId: string | null = null;
		let attachMsgId: string | null = null;
		let promptMsgId: string | null = null;
		const spawned = makeAgent({
			agentId: "ag-cold-1",
			sessionId: "sess-cold-1",
			rootSessionId: "sess-cold-1",
			name: "Auth Refactor",
			runState: "running",
		});

		const { fake, client, agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				spawnMsgId = msg.id;
				agents.push(spawned);
				// 1.2s cold fork latency
				setTimeout(() => {
					void node.send({ type: "reply", id: msg.id, result: { agent: spawned } } as NodeMessage);
					void node.send({ type: "agent.created", agent: spawned } as NodeMessage);
				}, 1200);
			},
			onAttach: (msg, node) => {
				attachMsgId = msg.id;
				// 300ms synthetic RTT for attach hydration
				setTimeout(() => {
					void node.send({
						type: "reply",
						id: msg.id,
						result: { entries: [], hasMoreBefore: false, resync: false, generation: 1, runState: "running" },
					} as NodeMessage);
				}, 300);
			},
			onCommand: (msg, node) => {
				promptMsgId = msg.id;
				// 300ms synthetic RTT for command ACK
				setTimeout(() => {
					void node.send({
						type: "reply",
						id: msg.id,
						result: { response: { command: msg.command.type } },
					} as NodeMessage);
				}, 300);
			},
		});

		// Open Draft Thread before switching to fake timers for deterministic timing assertions.
		const newAgentBtn = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-new-rpc-agent]");
			if (!btn) throw new Error("new agent button missing");
			return btn;
		});
		fireEvent.click(newAgentBtn);
		await waitFor(() => expect(document.querySelector("[data-draft-thread]")).not.toBeNull());

		// Capture ComposerDock & textarea DOM identity + observe zero unmounts/remounts across transitions.
		const workspaceRoot = document.querySelector<HTMLElement>("[data-workspace]")!;
		const dockBefore = document.querySelector<HTMLElement>("[data-composer-dock]")!;
		const textareaBefore = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		const slotEl = document.querySelector<HTMLElement>("[data-thread-composer-slot]")!;
		expect(dockBefore).not.toBeNull();
		expect(textareaBefore).not.toBeNull();

		// Stub composer slot rect so draft -> agent registers a real vertical delta for GPU FLIP.
		vi.spyOn(slotEl, "getBoundingClientRect").mockImplementation(() => {
			const top = slotEl.getAttribute("data-thread-composer-slot") === "draft" ? 240 : 600;
			return {
				x: 0,
				y: top,
				top,
				left: 0,
				bottom: top + 120,
				right: 760,
				width: 760,
				height: 120,
				toJSON: () => ({}),
			} as DOMRect;
		});

		let dockMountEvents = 1;
		const observer = new MutationObserver((records) => {
			for (const rec of records) {
				for (const added of rec.addedNodes) {
					if (added instanceof HTMLElement && (added.matches("[data-composer-dock]") || added.querySelector("[data-composer-dock]"))) {
						dockMountEvents++;
					}
				}
			}
		});
		observer.observe(workspaceRoot, { childList: true, subtree: true });

		vi.useFakeTimers(FAKE_TIMERS_OPTS);

		// Focus composer, type prompt, submit!
		act(() => {
			textareaBefore.focus();
		});
		expect(document.activeElement).toBe(textareaBefore);

		act(() => {
			fireEvent.change(textareaBefore, { target: { value: "Refactor auth middleware" } });
		});
		act(() => {
			fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);
		});
		await waitUntil(() => spawnMsgId !== null, "agent.spawn RPC");

		// === t = 0ms (during 1.2s cold fork) ===
		expect(document.querySelector("[data-draft-thread]")).toBeNull();
		const pendingThreadEl = document.querySelector<HTMLElement>("[data-agent-thread]");
		expect(pendingThreadEl).not.toBeNull();
		expect(isSpeculativeAgentId(pendingThreadEl?.getAttribute("data-agent-thread") ?? undefined)).toBe(true);

		// 0ms user bubble appears immediately with pika-bubble-morph!
		const bubbleAtZero = document.querySelector<HTMLElement>("[data-agent-optimistic-prompt]");
		expect(bubbleAtZero).not.toBeNull();
		expect(bubbleAtZero?.textContent).toContain("Refactor auth middleware");
		expect(bubbleAtZero?.className).toContain("pika-bubble-morph");

		// ComposerDock never unmounted & activeElement focus preserved!
		expect(document.querySelector("[data-composer-dock]")).toBe(dockBefore);
		expect(document.querySelector("[data-agent-composer]")).toBe(textareaBefore);
		expect(document.activeElement).toBe(textareaBefore);
		expect(textareaBefore.value).toBe("");
		expect(textareaBefore.disabled).toBe(false);
		expect(dockMountEvents).toBe(1);

		// GPU FLIP glide transform was applied with --ease-out-quint.
		expect(slotEl.style.transition).toContain("240ms");
		expect(slotEl.style.transition).toContain("--ease-out-quint");

		// Quiet window (< 200ms): staged status is NOT flashed yet!
		expect(document.querySelector("[data-agent-pending-status]")).toBeNull();
		await act(async () => {
			vi.advanceTimersByTime(100);
		});
		expect(document.querySelector("[data-agent-pending-status]")).toBeNull();

		// Past 200ms threshold (still inside 1.2s cold fork): subtle staged status appears!
		await act(async () => {
			vi.advanceTimersByTime(150);
		});
		expect(document.querySelector("[data-agent-pending-status]")?.textContent).toContain("Starting agent…");
		expect(spawnMsgId).not.toBeNull();

		// === t = 1200ms: cold fork agent.spawn resolves -> promotes pending:<nonce> -> ag-cold-1 ===
		await act(async () => {
			vi.advanceTimersByTime(950);
		});
		await waitUntil(
			() => document.querySelector("[data-agent-thread='ag-cold-1']") !== null && attachMsgId !== null,
			"ag-cold-1 promotion & attach RPC",
		);

		expect(document.querySelector("[data-agent-thread='ag-cold-1']")).not.toBeNull();
		// ComposerDock STILL mountCount === 1 and focus STILL preserved across pending -> realId!
		expect(document.querySelector("[data-composer-dock]")).toBe(dockBefore);
		expect(document.querySelector("[data-agent-composer]")).toBe(textareaBefore);
		expect(document.activeElement).toBe(textareaBefore);
		expect(dockMountEvents).toBe(1);

		// Optimistic bubble DOM node identity preserved across pending -> realId!
		const bubbleAfterPromote = document.querySelector<HTMLElement>("[data-agent-optimistic-prompt]");
		expect(bubbleAfterPromote).toBe(bubbleAtZero);
		// Zero duplicate rail rows!
		expect(document.querySelectorAll("[data-agent-row]").length).toBe(1);

		// While agent.attach (300ms RTT) is in flight, staged status shows hydrating/attaching cleanly.
		expect(attachMsgId).not.toBeNull();
		expect(document.querySelector("[data-agent-pending-status]")?.textContent).toContain("Hydrating session…");

		// === t = 1500ms: attach resolves, then command sends (300ms RTT) ===
		await act(async () => {
			vi.advanceTimersByTime(300);
		});
		await waitUntil(() => promptMsgId !== null, "initial prompt agent.command RPC");
		expect(promptMsgId).not.toBeNull();

		await act(async () => {
			vi.advanceTimersByTime(300);
		});
		await waitUntil(
			() => (client.getSnapshot().nodes[0]?.agentThreads?.get("ag-cold-1")?.optimisticPrompts?.[0]?.settled ?? false) === true,
			"prompt command ACK",
		);

		// Daemon echoes persisted user entry_appended -> handoffKeys preserves exact bubble DOM node!
		const surfaceIdBefore = bubbleAtZero?.getAttribute("data-user-surface");
		expect(surfaceIdBefore).toBeTruthy();

		await act(async () => {
			await fake.send({
				type: "agent.event",
				agentId: "ag-cold-1",
				generation: 1,
				event: {
					type: "entry_appended",
					entry: makeUserEntry("u-entry-1", "Refactor auth middleware"),
				},
			} as NodeMessage);
		});
		await waitUntil(() => document.querySelector("[data-entry-id='u-entry-1']") !== null, "persisted user entry");

		// handoffKeys continuity: exact same DOM node, now persisted (data-entry-id="u-entry-1"), pika-bubble-morph removed!
		const persistedBubble = document.querySelector<HTMLElement>("[data-entry-id='u-entry-1']");
		expect(persistedBubble).not.toBeNull();
		expect(persistedBubble).toBe(bubbleAtZero);
		expect(persistedBubble?.getAttribute("data-user-surface")).toBe(surfaceIdBefore);
		expect(persistedBubble?.className).not.toContain("pika-bubble-morph");
		expect(document.querySelector("[data-agent-optimistic-prompt]")).toBeNull();
		expect(client.getAgentStreamSnapshot("n1", "ag-cold-1").handoffKeys.get("u-entry-1")).toBe(surfaceIdBefore);

		observer.disconnect();
		view.unmount();
	});

	it("produces zero duplicate rail rows when agent.created arrives BEFORE agent.spawn reply (both with clientNonce and N-1 without clientNonce)", async () => {
		for (const includeClientNonce of [true, false]) {
			localStorage.clear();
			const spawnReplyGate = createDeferred<void>();
			const createdAgent = makeAgent({
				agentId: includeClientNonce ? "ag-race-n" : "ag-race-n1",
				sessionId: "sess-race",
				rootSessionId: "sess-race",
				name: includeClientNonce ? "Race N" : "Race N-1",
				runState: "running",
			});

			let liveClient: NodesClient | undefined;
			const { client, agents, view } = await mountWorkspaceHarness({
				onSpawn: (msg, node) => {
					agents.push(createdAgent);
					// Broadcast agent.created FIRST, BEFORE replying to agent.spawn!
					const pending = liveClient?.getSnapshot().nodes[0]?.agents?.find((a) => isSpeculativeAgentId(a.agentId));
					const activeNonce = pending ? liveClient?.getSpeculativeNonce("n1", pending.agentId) : undefined;
					const eventPayload =
						includeClientNonce && activeNonce
							? { type: "agent.created", agent: createdAgent, clientNonce: activeNonce }
							: { type: "agent.created", agent: createdAgent };
					void node.send(eventPayload as NodeMessage);
					void spawnReplyGate.promise.then(() => {
						void node.send({ type: "reply", id: msg.id, result: { agent: createdAgent } } as NodeMessage);
					});
				},
			});
			liveClient = client;

			const newAgentBtn = await waitFor(() => {
				const btn = document.querySelector<HTMLButtonElement>("[data-new-rpc-agent]");
				if (!btn) throw new Error("new agent button missing");
				return btn;
			});
			fireEvent.click(newAgentBtn);
			await waitFor(() => expect(document.querySelector("[data-draft-thread]")).not.toBeNull());

			const dockBefore = document.querySelector<HTMLElement>("[data-composer-dock]")!;
			const composer = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
			fireEvent.change(composer, { target: { value: "Race order test" } });
			fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);

			// Early agent.created promotes immediately BEFORE agent.spawn reply arrives, with ZERO duplicates!
			await waitFor(() => expect(document.querySelector(`[data-agent-thread='${createdAgent.agentId}']`)).not.toBeNull());
			expect(document.querySelector("[data-composer-dock]")).toBe(dockBefore);
			expect(document.querySelectorAll("[data-agent-row]").length).toBe(1);
			expect(client.getSnapshot().nodes[0]?.agents?.length).toBe(1);
			expect(document.querySelectorAll("[data-agent-optimistic-prompt]").length).toBe(1);

			// Now release the late agent.spawn reply -> still ZERO duplicates and prompt settles cleanly!
			spawnReplyGate.resolve();
			await waitFor(() => {
				const prompts = client.getSnapshot().nodes[0]?.agentThreads?.get(createdAgent.agentId)?.optimisticPrompts ?? [];
				expect(prompts[0]?.settled).toBe(true);
			});
			expect(document.querySelectorAll("[data-agent-row]").length).toBe(1);
			expect(client.getSnapshot().nodes[0]?.agents?.length).toBe(1);
			expect(document.querySelector("[data-composer-dock]")).toBe(dockBefore);

			view.unmount();
		}
	});

	it("does NOT yank navigation when user switches tabs mid-spawn, and preserves store-owned optimistic prompts across tab switches during spawn and hibernated wake", async () => {
		const existingAgent = makeAgent({
			agentId: "ag-existing",
			sessionId: "sess-existing",
			rootSessionId: "sess-existing",
			name: "Existing Agent",
			runState: "idle",
		});
		const hibernatedAgent = makeAgent({
			agentId: "ag-hib",
			sessionId: "sess-hib",
			rootSessionId: "sess-hib",
			name: "Hibernated Agent",
			runState: "hibernated",
		});
		const bgSpawned = makeAgent({
			agentId: "ag-bg-1",
			sessionId: "sess-bg-1",
			rootSessionId: "sess-bg-1",
			name: "Background Spawn",
			runState: "running",
		});

		const spawnGate = createDeferred<void>();
		const hibCmdGate = createDeferred<void>();
		const { agents, view } = await mountWorkspaceHarness({
			initialAgents: [existingAgent, hibernatedAgent],
			onSpawn: (msg, node) => {
				agents.push(bgSpawned);
				void spawnGate.promise.then(() => {
					void node.send({ type: "reply", id: msg.id, result: { agent: bgSpawned } } as NodeMessage);
					void node.send({ type: "agent.created", agent: bgSpawned } as NodeMessage);
				});
			},
			onCommand: (msg, node) => {
				if (msg.agentId === "ag-hib") {
					void hibCmdGate.promise.then(() => {
						void node.send({
							type: "reply",
							id: msg.id,
							result: { response: { command: msg.command.type } },
						} as NodeMessage);
					});
					return;
				}
				void node.send({
					type: "reply",
					id: msg.id,
					result: { response: { command: msg.command.type } },
				} as NodeMessage);
			},
		});

		// 1. Open draft and submit while agent.spawn is held (cold fork in flight).
		const newAgentBtn = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-new-rpc-agent]");
			if (!btn) throw new Error("new agent button missing");
			return btn;
		});
		fireEvent.click(newAgentBtn);
		await waitFor(() => expect(document.querySelector("[data-draft-thread]")).not.toBeNull());

		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!, {
			target: { value: "Build distributed cache" },
		});
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);
		await waitFor(() => expect(document.querySelector("[data-agent-optimistic-prompt]")?.textContent).toContain("Build distributed cache"));

		// 2. Switch away mid-spawn to ag-existing via the left rail.
		const existingRow = await waitFor(() => {
			const row = document.querySelector<HTMLButtonElement>("[data-agent-row*='ag-existing']");
			if (!row) throw new Error("existing agent row missing");
			return row;
		});
		fireEvent.click(existingRow);
		await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-existing']")).not.toBeNull());
		expect(document.querySelector("[data-location-path]")?.getAttribute("data-location-path")).toBe("/workspace/n1/agent:ag-existing");

		// 3. Resolve spawn while user is viewing ag-existing -> MUST NOT yank navigation back!
		spawnGate.resolve();
		await waitFor(() => {
			expect(document.querySelector("[data-agent-row*='ag-bg-1']")).not.toBeNull();
		});
		expect(document.querySelector("[data-agent-thread='ag-existing']")).not.toBeNull();
		expect(document.querySelector("[data-location-path]")?.getAttribute("data-location-path")).toBe("/workspace/n1/agent:ag-existing");

		// 4. Switch to ag-bg-1 -> store-owned user bubble is STILL visible!
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-row*='ag-bg-1']")!);
		await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-bg-1']")).not.toBeNull());
		expect(document.querySelector("[data-agent-optimistic-prompt]")?.textContent).toContain("Build distributed cache");

		// 5. Switch to hibernated ag-hib, submit prompt (1-4s wake RTT held), switch away & back -> bubble survives AND composer is unlocked for non-blocking follow-up!
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-row*='ag-hib']")!);
		await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-hib']")).not.toBeNull());
		const hibComposer = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(hibComposer, { target: { value: "Wake up and inspect logs" } });
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);
		await waitFor(() => expect(document.querySelector("[data-agent-optimistic-prompt]")?.textContent).toContain("Wake up and inspect logs"));
		// Non-blocking: composer is cleared and unlocked immediately during the 1-4s wake!
		expect(hibComposer.value).toBe("");
		expect(hibComposer.disabled).toBe(false);

		// Switch away to ag-existing, then back to ag-hib while wake is STILL in flight!
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-row*='ag-existing']")!);
		await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-existing']")).not.toBeNull());
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-row*='ag-hib']")!);
		await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-hib']")).not.toBeNull());
		expect(document.querySelector("[data-agent-optimistic-prompt]")?.textContent).toContain("Wake up and inspect logs");

		hibCmdGate.resolve();
		view.unmount();
	});

	it("cleans up gracefully when the pending tab is closed mid-spawn (stops late-resolving agent, sends no prompt)", async () => {
		const existingAgent = makeAgent({
			agentId: "ag-keep",
			sessionId: "sess-keep",
			rootSessionId: "sess-keep",
			name: "Keep Me",
			runState: "idle",
		});
		const lateSpawned = makeAgent({
			agentId: "ag-late-cancel",
			sessionId: "sess-late-cancel",
			rootSessionId: "sess-late-cancel",
			name: "Cancelled Late",
			runState: "running",
		});
		const spawnGate = createDeferred<void>();
		const stoppedIds: string[] = [];
		const promptedAgentIds: string[] = [];

		const { client, agents, view } = await mountWorkspaceHarness({
			initialAgents: [existingAgent],
			onSpawn: (msg, node) => {
				agents.push(lateSpawned);
				void spawnGate.promise.then(() => {
					void node.send({ type: "reply", id: msg.id, result: { agent: lateSpawned } } as NodeMessage);
				});
			},
			onCommand: (msg, node) => {
				promptedAgentIds.push(msg.agentId);
				void node.send({ type: "reply", id: msg.id, result: { response: { command: msg.command.type } } } as NodeMessage);
			},
			onStop: (msg, node) => {
				stoppedIds.push(msg.agentId);
				void node.send({ type: "reply", id: msg.id, result: { stopped: true } } as NodeMessage);
			},
		});

		// Open Draft and submit.
		fireEvent.click(await waitFor(() => document.querySelector<HTMLButtonElement>("[data-new-rpc-agent]")!));
		await waitFor(() => expect(document.querySelector("[data-draft-thread]")).not.toBeNull());

		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!, {
			target: { value: "Cancel me before spawn finishes" },
		});
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);
		const pendingThread = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-agent-thread]");
			if (!el || !isSpeculativeAgentId(el.getAttribute("data-agent-thread") ?? undefined)) throw new Error("pending not open");
			return el;
		});
		const pendingId = pendingThread.getAttribute("data-agent-thread")!;

		// Close the pending tab mid-spawn via keyboard shortcut (`tab.close`: Ctrl+Shift+Alt+W / Cmd+Ctrl+W).
		fireEvent.keyDown(window, { key: "w", ctrlKey: true, shiftKey: true, altKey: true });
		fireEvent.keyDown(window, { key: "w", metaKey: true, ctrlKey: true });

		// Speculative agent is immediately removed from store and active tab switches cleanly without crash.
		await waitFor(() => {
			const snapAgents = client.getSnapshot().nodes[0]?.agents ?? [];
			expect(snapAgents.some((a) => a.agentId === pendingId)).toBe(false);
		});
		expect(document.querySelector(`[data-agent-thread='${pendingId}']`)).toBeNull();

		// Late spawn resolves: client automatically sends agent.stop and NEVER sends the cancelled prompt!
		spawnGate.resolve();
		await waitFor(() => expect(stoppedIds).toContain("ag-late-cancel"));
		expect(promptedAgentIds).not.toContain("ag-late-cancel");
		expect(document.querySelector("[data-agent-thread='ag-late-cancel']")).toBeNull();

		view.unmount();
	});

	it("rolls back cleanly on spawn failure and worktree.create failure, restoring draft text, attached images, inline error, and focus without corrupting real agents", async () => {
		const realAgent = makeAgent({
			agentId: "ag-intact",
			sessionId: "sess-intact",
			rootSessionId: "sess-intact",
			name: "Intact Agent",
			runState: "idle",
		});
		const spawnFailGate = createDeferred<void>();
		const worktreeFailGate = createDeferred<void>();

		const { client, view } = await mountWorkspaceHarness({
			initialAgents: [realAgent],
			onSpawn: (msg, node) => {
				void spawnFailGate.promise.then(() => {
					void node.send({
						type: "reply",
						id: msg.id,
						error: { code: "spawn_failed", message: "Spawn quota exceeded" },
					} as NodeMessage);
				});
			},
			onWorktreeCreate: (msg, node) => {
				void worktreeFailGate.promise.then(() => {
					void node.send({
						type: "reply",
						id: msg.id,
						error: { code: "worktree_failed", message: "Branch feat/bad already exists" },
					} as NodeMessage);
				});
			},
		});

		// Open Draft Thread.
		fireEvent.click(await waitFor(() => document.querySelector<HTMLButtonElement>("[data-new-rpc-agent]")!));
		await waitFor(() => expect(document.querySelector("[data-draft-thread]")).not.toBeNull());

		const dockBefore = document.querySelector<HTMLElement>("[data-composer-dock]")!;
		const textarea = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		const fileInput = document.querySelector<HTMLInputElement>("[data-composer-file-input]")!;

		// Attach an image and enter draft prompt text.
		const pngFile = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "diagram.png", { type: "image/png" });
		fireEvent.change(fileInput, { target: { files: [pngFile] } });
		await waitFor(() => expect(document.querySelector("[data-composer-image-chip='0']")).not.toBeNull());

		fireEvent.change(textarea, { target: { value: "Deploy emergency fix" } });
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);

		// t = 0ms: transitioned to speculative agent with optimistic bubble & image count.
		await waitFor(() => {
			const bubble = document.querySelector("[data-agent-optimistic-prompt]");
			expect(bubble?.textContent).toContain("Deploy emergency fix");
			expect(bubble?.textContent).toContain("1 attached image(s)");
		});
		expect(textarea.value).toBe("");

		// Reject agent.spawn -> smooth 0-unmount rollback to Draft restoring text, image chip, inline error, and focus!
		spawnFailGate.resolve();
		await waitFor(() => expect(document.querySelector("[data-draft-thread]")).not.toBeNull());
		await waitFor(() => expect(document.querySelector("[data-composer-error]")?.textContent).toContain("Spawn quota exceeded"));

		expect(document.querySelector("[data-composer-dock]")).toBe(dockBefore);
		expect(document.querySelector("[data-agent-composer]")).toBe(textarea);
		expect(textarea.value).toBe("Deploy emergency fix");
		expect(document.querySelector("[data-composer-image-chip='0']")).not.toBeNull();
		expect(document.activeElement).toBe(textarea);

		// Existing real agent is completely intact and no pending:<nonce> remains.
		const nodeAgents = client.getSnapshot().nodes[0]?.agents ?? [];
		expect(nodeAgents.map((a) => a.agentId)).toEqual(["ag-intact"]);

		// Now test worktree.create failure rollback too!
		fireEvent.click(document.querySelector<HTMLElement>("[data-draft-worktree-toggle]")!);
		const branchInput = await waitFor(() => document.querySelector<HTMLInputElement>("[data-draft-branch-input]")!);
		fireEvent.change(branchInput, { target: { value: "feat/bad" } });
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);

		await waitFor(() => expect(document.querySelector("[data-agent-optimistic-prompt]")?.textContent).toContain("Deploy emergency fix"));
		worktreeFailGate.resolve();

		await waitFor(() => expect(document.querySelector("[data-draft-thread]")).not.toBeNull());
		await waitFor(() =>
			expect(document.querySelector("[data-composer-error]")?.textContent).toContain("Branch feat/bad already exists"),
		);
		expect(textarea.value).toBe("Deploy emergency fix");
		expect(document.querySelector("[data-composer-image-chip='0']")).not.toBeNull();
		expect(document.querySelector("[data-composer-dock]")).toBe(dockBefore);

		view.unmount();
	});

	it("gives CompanionAgentPane full 0-unmount speculative handoff + spawn failure rollback parity", async () => {
		// Pre-seed layout into Code mode with CompanionAgentPane open.
		localStorage.setItem(
			"pika.nodes.layout",
			JSON.stringify({ domain: "agents", majorMode: "code", companionOpen: true, railOpen: true, sidebar: "files" }),
		);

		let spawnAttempt = 0;
		const compSpawnGate = createDeferred<void>();
		const compFailGate = createDeferred<void>();
		const compAgent = makeAgent({
			agentId: "ag-comp-1",
			sessionId: "sess-comp-1",
			rootSessionId: "sess-comp-1",
			name: "Companion Thread",
			runState: "running",
		});

		const { agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				spawnAttempt++;
				if (spawnAttempt === 1) {
					agents.push(compAgent);
					void compSpawnGate.promise.then(() => {
						void node.send({ type: "reply", id: msg.id, result: { agent: compAgent } } as NodeMessage);
						void node.send({ type: "agent.created", agent: compAgent } as NodeMessage);
					});
				} else {
					void compFailGate.promise.then(() => {
						void node.send({
							type: "reply",
							id: msg.id,
							error: { code: "spawn_failed", message: "Companion spawn failed" },
						} as NodeMessage);
					});
				}
			},
		});

		const companionPane = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-companion-agent]");
			if (!el) throw new Error("companion pane not open");
			return el;
		});
		await waitFor(() => expect(companionPane.querySelector("[data-draft-thread]")).not.toBeNull());

		const dockBefore = companionPane.querySelector<HTMLElement>("[data-composer-dock]")!;
		const textareaBefore = companionPane.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		textareaBefore.focus();
		expect(document.activeElement).toBe(textareaBefore);

		fireEvent.change(textareaBefore, { target: { value: "Review this component" } });
		fireEvent.click(companionPane.querySelector<HTMLButtonElement>("[data-agent-send]")!);

		// t = 0ms: optimistic bubble inside Companion, SAME ComposerDock & textarea & focus!
		await waitFor(() =>
			expect(companionPane.querySelector("[data-agent-optimistic-prompt]")?.textContent).toContain("Review this component"),
		);
		expect(companionPane.querySelector("[data-composer-dock]")).toBe(dockBefore);
		expect(companionPane.querySelector("[data-agent-composer]")).toBe(textareaBefore);
		expect(document.activeElement).toBe(textareaBefore);

		// Promote pending -> ag-comp-1: STILL same ComposerDock & textarea!
		compSpawnGate.resolve();
		await waitFor(() => expect(companionPane.querySelector("[data-agent-thread='ag-comp-1']")).not.toBeNull());
		expect(companionPane.querySelector("[data-composer-dock]")).toBe(dockBefore);
		expect(companionPane.querySelector("[data-agent-composer]")).toBe(textareaBefore);

		// Start a second Companion draft session that fails -> rolls back cleanly restoring text & error!
		fireEvent.click(companionPane.querySelector<HTMLButtonElement>("[data-companion-session-picker]")!);
		const newSessionItem = await waitFor(() => document.querySelector<HTMLElement>("[data-companion-new-session]")!);
		fireEvent.click(newSessionItem);
		await waitFor(() => expect(companionPane.querySelector("[data-draft-thread]")).not.toBeNull());

		const secondTextarea = companionPane.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(secondTextarea, { target: { value: "Companion rollback prompt" } });
		fireEvent.click(companionPane.querySelector<HTMLButtonElement>("[data-agent-send]")!);

		await waitFor(() =>
			expect(companionPane.querySelector("[data-agent-optimistic-prompt]")?.textContent).toContain("Companion rollback prompt"),
		);
		compFailGate.resolve();

		await waitFor(() => expect(companionPane.querySelector("[data-draft-thread]")).not.toBeNull());
		await waitFor(() =>
			expect(companionPane.querySelector("[data-composer-error]")?.textContent).toContain("Companion spawn failed"),
		);
		expect(companionPane.querySelector<HTMLTextAreaElement>("[data-agent-composer]")?.value).toBe("Companion rollback prompt");

		view.unmount();
	});

	it("transitions ConversationCanvas at t = 0ms with optimistic bubble, delayed status, handoffKeys continuity, never flashing empty copy, and rolls back cleanly on spawn failure", async () => {
		let convAttempt = 0;
		let convCmdReceived = false;
		const convAgent = makeConversationAgent({
			agentId: "conv-live-1",
			sessionId: "sess-conv-live-1",
			rootSessionId: "sess-conv-live-1",
			name: "CRDT Primer",
			runState: "running",
		});

		const { fake, client, agents, view } = await mountWorkspaceHarness({
			capabilities: ["conversation"],
			onSpawnConversation: (msg, node) => {
				convAttempt++;
				if (convAttempt === 1) {
					agents.push(convAgent);
					// 1.2s cold spawn latency
					setTimeout(() => {
						void node.send({ type: "reply", id: msg.id, result: { agent: convAgent } } as NodeMessage);
						void node.send({ type: "agent.created", agent: convAgent } as NodeMessage);
					}, 1200);
				} else {
					// 300ms RTT failure
					setTimeout(() => {
						void node.send({
							type: "reply",
							id: msg.id,
							error: { code: "conversation_failed", message: "Conversation worker unavailable" },
						} as NodeMessage);
					}, 300);
				}
			},
			onCommand: (msg, node) => {
				convCmdReceived = true;
				setTimeout(() => {
					void node.send({
						type: "reply",
						id: msg.id,
						result: { response: { command: msg.command.type } },
					} as NodeMessage);
				}, 300);
			},
		});

		// Navigate to Conversations domain via ActivityRail.
		const convDomainBtn = await waitFor(() => document.querySelector<HTMLButtonElement>("[data-rail-domain='conversations']")!);
		fireEvent.click(convDomainBtn);
		await waitFor(() => expect(document.querySelector("[data-conversation-draft-empty]")).not.toBeNull());

		vi.useFakeTimers(FAKE_TIMERS_OPTS);

		const input = document.querySelector<HTMLTextAreaElement>("[data-conversation-input]")!;
		act(() => {
			input.focus();
			fireEvent.change(input, { target: { value: "Explain CRDTs in 3 bullets" } });
		});
		act(() => {
			fireEvent.click(document.querySelector<HTMLButtonElement>("[data-conversation-send]")!);
		});
		await waitUntil(() => convAttempt === 1, "first conversation.spawn RPC");

		// === t = 0ms: textarea cleared immediately, bubble appears, NEVER flashes empty copy! ===
		expect(input.value).toBe("");
		expect(document.querySelector("[data-conversation-draft-empty]")).toBeNull();
		expect(document.querySelector("[data-conversation-empty]")).toBeNull();

		const bubbleAtZero = document.querySelector<HTMLElement>("[data-conversation-optimistic-prompt]");
		expect(bubbleAtZero).not.toBeNull();
		expect(bubbleAtZero?.textContent).toContain("Explain CRDTs in 3 bullets");
		expect(bubbleAtZero?.className).toContain("pika-bubble-morph");
		expect(document.querySelector("[data-conversation-pending-status]")).toBeNull();

		// At t = 250ms: delayed staged status "Starting conversation…" appears.
		await act(async () => {
			vi.advanceTimersByTime(250);
		});
		expect(document.querySelector("[data-conversation-pending-status]")?.textContent).toContain("Starting conversation…");

		// At t = 1200ms: conversation.spawn resolves -> promotes to conv-live-1 with exact same bubble DOM node!
		await act(async () => {
			vi.advanceTimersByTime(950);
		});
		await waitUntil(
			() => document.querySelector("[data-conversation-id='conv-live-1']") !== null && convCmdReceived,
			"conv-live-1 promotion & initial prompt RPC",
		);

		expect(document.querySelector("[data-conversation-id='conv-live-1']")).not.toBeNull();
		expect(document.querySelector("[data-conversation-empty]")).toBeNull();
		expect(document.querySelector("[data-conversation-optimistic-prompt]")).toBe(bubbleAtZero);

		// Complete command RTT (300ms), then daemon sends persisted entry_appended -> handoffKeys continuity!
		await act(async () => {
			vi.advanceTimersByTime(300);
		});
		await waitUntil(
			() => (client.getSnapshot().nodes[0]?.agentThreads?.get("conv-live-1")?.optimisticPrompts?.[0]?.settled ?? false) === true,
			"conversation command ACK",
		);

		await act(async () => {
			await fake.send({
				type: "agent.event",
				agentId: "conv-live-1",
				generation: 1,
				event: {
					type: "entry_appended",
					entry: makeUserEntry("conv-u-1", "Explain CRDTs in 3 bullets"),
				},
			} as NodeMessage);
		});
		await waitUntil(() => document.querySelector("[data-entry-id='conv-u-1']") !== null, "persisted conversation entry");

		const persistedConvBubble = document.querySelector<HTMLElement>("[data-entry-id='conv-u-1']");
		expect(persistedConvBubble).toBe(bubbleAtZero);
		expect(persistedConvBubble?.className).not.toContain("pika-bubble-morph");
		expect(document.querySelector("[data-conversation-optimistic-prompt]")).toBeNull();
		expect(client.getAgentStreamSnapshot("n1", "conv-live-1").handoffKeys.has("conv-u-1")).toBe(true);

		// Now test Conversation spawn failure rollback!
		act(() => {
			fireEvent.click(document.querySelector<HTMLButtonElement>("[data-new-conversation]")!);
		});
		await waitUntil(() => document.querySelector("[data-conversation-draft-empty]") !== null, "new conversation draft");

		act(() => {
			fireEvent.change(input, { target: { value: "This conversation fails" } });
		});
		act(() => {
			fireEvent.click(document.querySelector<HTMLButtonElement>("[data-conversation-send]")!);
		});
		await waitUntil(() => convAttempt === 2, "second conversation.spawn RPC");

		// Immediate 0ms clear + speculative bubble
		expect(input.value).toBe("");
		expect(document.querySelector("[data-conversation-optimistic-prompt]")?.textContent).toContain("This conversation fails");

		// Reject at 300ms -> restores draft mode, text, error alert, and focus!
		await act(async () => {
			vi.advanceTimersByTime(300);
		});
		await waitUntil(
			() =>
				document.querySelector("[data-conversation-draft-empty]") !== null &&
				document.querySelector("[data-conversation-error]") !== null,
			"conversation rollback to draft",
		);
		await flushAsync();

		expect(document.querySelector("[data-conversation-draft-empty]")).not.toBeNull();
		expect(input.value).toBe("This conversation fails");
		expect(document.querySelector("[data-conversation-error]")?.textContent).toContain("Conversation worker unavailable");
		expect(document.activeElement).toBe(input);

		view.unmount();
	});

	it("handles standalone ConversationCanvas draft -> optimistic handoff and rollback without NodesClient", async () => {
		const spawnGate = createDeferred<void>();
		const onSpawn = vi.fn().mockImplementation(() => spawnGate.promise);
		const capableNode = {
			info: { id: "mac", name: "Mac", online: true },
			link: { kind: "ready" as const, welcome: { home: HOME, capabilities: ["agent", "conversation"] } },
			epoch: 1,
			terminals: [],
			listed: true,
			agents: [],
			agentsListed: true,
		};

		const view = render(
			<ConversationCanvas
				nodes={[capableNode as never]}
				onSpawnConversation={onSpawn}
				onUpdateTools={async () => {}}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const input = view.container.querySelector<HTMLTextAreaElement>("[data-conversation-input]")!;
		fireEvent.change(input, { target: { value: "Standalone draft prompt" } });
		fireEvent.click(view.container.querySelector<HTMLButtonElement>("[data-conversation-send]")!);

		// Immediate 0ms clear & optimistic bubble
		expect(input.value).toBe("");
		expect(view.container.querySelector("[data-conversation-draft-empty]")).toBeNull();
		expect(view.container.querySelector("[data-conversation-optimistic-prompt]")?.textContent).toContain(
			"Standalone draft prompt",
		);

		// Reject -> restores draft text & error!
		spawnGate.reject(new Error("Standalone spawn error"));
		await waitFor(() =>
			expect(view.container.querySelector("[data-conversation-error]")?.textContent).toContain("Standalone spawn error"),
		);
		expect(input.value).toBe("Standalone draft prompt");
		expect(view.container.querySelector("[data-conversation-draft-empty]")).not.toBeNull();

		view.unmount();
	});

	it("skips FLIP transform and draft header exit ghost under prefers-reduced-motion: reduce", () => {
		vi.stubGlobal(
			"matchMedia",
			vi.fn().mockImplementation((query: string) => ({
				matches: query === "(prefers-reduced-motion: reduce)",
				media: query,
				onchange: null,
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
				addListener: vi.fn(),
				removeListener: vi.fn(),
				dispatchEvent: vi.fn(),
			})),
		);

		const pendingAgent = makeAgent({ agentId: "pending:rm-1", runState: "queued" });
		const pendingThread: AgentThreadState = {
			agentId: "pending:rm-1",
			attached: true,
			sessionId: "",
			leafId: null,
			entries: [],
			hasMoreBefore: false,
			resync: false,
			generation: 0,
			runState: "queued",
			streamingMessages: [],
			bashExecutions: [],
			herderRuns: {},
			processes: [],
			notices: [],
			loadedEntries: {},
			optimisticPrompts: [
				{
					id: "opt-rm-1",
					agentId: "pending:rm-1",
					text: "Reduced motion check",
					imageCount: 0,
					baselineLastEntryId: null,
					waking: true,
					settled: false,
				} satisfies OptimisticUserPrompt,
			],
			speculativePhase: "spawning",
			speculativeNonce: "rm-1",
		};

		const view = render(
			<ThreadTabShell
				mode="draft"
				mountKey="mk-rm"
				node="n1"
				nodeName="Mac"
				home={HOME}
				connected
				checkouts={[gitCheckout("a", `${HOME}/repo`)]}
				onSubmitDraft={async () => {}}
				storeOwnedOptimistic
			/>,
		);

		const slotEl = view.container.querySelector<HTMLElement>("[data-thread-composer-slot]")!;
		const dockEl = view.container.querySelector<HTMLElement>("[data-composer-dock]")!;
		vi.spyOn(slotEl, "getBoundingClientRect").mockImplementation(() => {
			const top = slotEl.getAttribute("data-thread-composer-slot") === "draft" ? 200 : 620;
			return { x: 0, y: top, top, left: 0, bottom: top + 100, right: 700, width: 700, height: 100, toJSON: () => ({}) } as DOMRect;
		});

		fireEvent.change(view.container.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!, {
			target: { value: "Reduced motion check" },
		});
		fireEvent.click(view.container.querySelector<HTMLButtonElement>("[data-agent-send]")!);

		view.rerender(
			<ThreadTabShell
				mode="agent"
				mountKey="mk-rm"
				node="n1"
				nodeName="Mac"
				home={HOME}
				connected
				agent={pendingAgent}
				thread={pendingThread}
				storeOwnedOptimistic
			/>,
		);

		expect(view.container.querySelector("[data-composer-dock]")).toBe(dockEl);
		expect(slotEl.style.transform).toBe("");
		expect(slotEl.style.transition).toBe("");
		expect(view.container.querySelector("[data-draft-header-exiting]")).toBeNull();

		view.unmount();
	});

	it("preserves strict wire ordering (spawn -> attach -> /selfdrive -> initial prompt -> queued follow-ups) when follow-ups are sent during spawn and post-promotion attach", async () => {
		const spawnGate = createDeferred<void>();
		const attachGate = createDeferred<void>();
		const spawned = makeAgent({
			agentId: "ag-order-1",
			sessionId: "sess-order-1",
			rootSessionId: "sess-order-1",
			name: "Ordered Agent",
			runState: "running",
		});
		const wireLog: string[] = [];

		const { agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				wireLog.push("agent.spawn");
				agents.push(spawned);
				void spawnGate.promise.then(() => {
					void node.send({ type: "reply", id: msg.id, result: { agent: spawned } } as NodeMessage);
					void node.send({ type: "agent.created", agent: spawned } as NodeMessage);
				});
			},
			onAttach: (msg, node) => {
				wireLog.push(`agent.attach:${msg.agentId}`);
				void attachGate.promise.then(() => {
					void node.send({
						type: "reply",
						id: msg.id,
						result: { entries: [], hasMoreBefore: false, resync: false, generation: 1, runState: "running" },
					} as NodeMessage);
				});
			},
			onCommand: (msg, node) => {
				const text = "message" in msg.command ? msg.command.message : "";
				wireLog.push(`agent.command:${msg.command.type}:${text}`);
				void node.send({
					type: "reply",
					id: msg.id,
					result: { response: { command: msg.command.type } },
				} as NodeMessage);
			},
		});

		fireEvent.click(await waitFor(() => document.querySelector<HTMLButtonElement>("[data-new-rpc-agent]")!));
		await waitFor(() => expect(document.querySelector("[data-draft-thread]")).not.toBeNull());

		// Enable /selfdrive on Draft before submitting initial prompt.
		fireEvent.click(document.querySelector<HTMLElement>("[data-mode-pill]")!);
		const selfdriveOpt = await waitFor(() => document.querySelector<HTMLElement>("[data-mode-option='selfdrive']")!);
		fireEvent.click(selfdriveOpt);

		const composer = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(composer, { target: { value: "Initial task" } });
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);

		await waitFor(() => expect(wireLog).toContain("agent.spawn"));
		expect(document.querySelector("[data-agent-optimistic-prompt]")?.textContent).toContain("Initial task");

		// Follow-up #1 typed while `pending:<nonce>` is STILL spawning!
		fireEvent.change(composer, { target: { value: "Follow-up during spawn" } });
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);
		await waitFor(() => expect(document.querySelectorAll("[data-agent-optimistic-prompt]").length).toBe(2));

		// Resolve spawn while attach is STILL held -> follow-up #1 MUST NOT overtake attach / /selfdrive / initial prompt!
		spawnGate.resolve();
		await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-order-1']")).not.toBeNull());
		await waitFor(() => expect(wireLog).toContain("agent.attach:ag-order-1"));
		expect(wireLog.filter((item) => item.startsWith("agent.command:"))).toEqual([]);

		// Follow-up #2 typed AFTER promotion while `agent.attach` is STILL in flight!
		fireEvent.change(composer, { target: { value: "Follow-up during attach" } });
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);
		await waitFor(() => expect(document.querySelectorAll("[data-agent-optimistic-prompt]").length).toBe(3));
		expect(wireLog.filter((item) => item.startsWith("agent.command:"))).toEqual([]);

		// Release attach -> verify STRICT wire order: spawn -> attach -> /selfdrive -> Initial task -> Follow-up #1 -> Follow-up #2!
		attachGate.resolve();
		await waitFor(() => expect(wireLog.filter((item) => item.startsWith("agent.command:")).length).toBe(4));

		const commandLog = wireLog.filter((item) => item.startsWith("agent.command:"));
		expect(commandLog).toEqual([
			"agent.command:prompt:/selfdrive",
			"agent.command:prompt:Initial task",
			"agent.command:steer:Follow-up during spawn",
			"agent.command:steer:Follow-up during attach",
		]);
		expect(wireLog.indexOf("agent.spawn")).toBeLessThan(wireLog.indexOf("agent.attach:ag-order-1"));
		expect(wireLog.indexOf("agent.attach:ag-order-1")).toBeLessThan(wireLog.indexOf("agent.command:prompt:/selfdrive"));

		view.unmount();
	});

	it("aborts cancelled Companion and Conversation mid-spawn cleanly without leaking speculative records, adding tabs, or re-waking stopped agents", async () => {
		localStorage.setItem(
			"pika.nodes.layout",
			JSON.stringify({ domain: "agents", majorMode: "code", companionOpen: true, railOpen: true, sidebar: "files" }),
		);

		const compSpawnGate = createDeferred<void>();
		const convSpawnGate = createDeferred<void>();
		const compLate = makeAgent({
			agentId: "ag-comp-cancelled",
			sessionId: "sess-comp-cancelled",
			rootSessionId: "sess-comp-cancelled",
			name: "Cancelled Companion",
			runState: "running",
		});
		const convLate = makeConversationAgent({
			agentId: "conv-cancelled",
			sessionId: "sess-conv-cancelled",
			rootSessionId: "sess-conv-cancelled",
			name: "Cancelled Conv",
			runState: "running",
		});
		const stoppedIds: string[] = [];
		const attachedIds: string[] = [];
		const commandedIds: string[] = [];

		const { client, agents, view } = await mountWorkspaceHarness({
			capabilities: ["conversation"],
			onSpawn: (msg, node) => {
				agents.push(compLate);
				void compSpawnGate.promise.then(() => {
					void node.send({ type: "reply", id: msg.id, result: { agent: compLate } } as NodeMessage);
				});
			},
			onSpawnConversation: (msg, node) => {
				agents.push(convLate);
				void convSpawnGate.promise.then(() => {
					void node.send({ type: "reply", id: msg.id, result: { agent: convLate } } as NodeMessage);
				});
			},
			onAttach: (msg, node) => {
				attachedIds.push(msg.agentId);
				void node.send({
					type: "reply",
					id: msg.id,
					result: { entries: [], hasMoreBefore: false, resync: false, generation: 1, runState: "idle" },
				} as NodeMessage);
			},
			onCommand: (msg, node) => {
				commandedIds.push(msg.agentId);
				void node.send({
					type: "reply",
					id: msg.id,
					result: { response: { command: msg.command.type } },
				} as NodeMessage);
			},
			onStop: (msg, node) => {
				stoppedIds.push(msg.agentId);
				void node.send({ type: "reply", id: msg.id, result: { stopped: true } } as NodeMessage);
			},
		});

		// 1. Companion mid-spawn abort via Stop button!
		const companionPane = await waitFor(() => document.querySelector<HTMLElement>("[data-companion-agent]")!);
		await waitFor(() => expect(companionPane.querySelector("[data-draft-thread]")).not.toBeNull());
		fireEvent.change(companionPane.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!, {
			target: { value: "Abort companion mid-spawn" },
		});
		fireEvent.click(companionPane.querySelector<HTMLButtonElement>("[data-agent-send]")!);

		const pendingCompId = await waitFor(() => {
			const el = companionPane.querySelector<HTMLElement>("[data-agent-thread]");
			const id = el?.getAttribute("data-agent-thread") ?? undefined;
			if (!isSpeculativeAgentId(id)) throw new Error("pending companion not mounted");
			return id!;
		});

		// Click Stop while spawning -> cancels speculative record cleanly.
		fireEvent.click(await waitFor(() => companionPane.querySelector<HTMLButtonElement>("[data-composer-stop]")!));
		await waitFor(() => expect(companionPane.querySelector(`[data-agent-thread='${pendingCompId}']`)).toBeNull());

		// Late spawn resolves -> stops ag-comp-cancelled, does NOT attach, does NOT send prompt, does NOT leak pending record!
		compSpawnGate.resolve();
		await waitFor(() => expect(stoppedIds).toContain("ag-comp-cancelled"));
		// Allow any post-spawn microtasks to run and verify zero attach / prompt / leaked pending agent!
		await new Promise((r) => setTimeout(r, 30));
		expect(attachedIds).not.toContain("ag-comp-cancelled");
		expect(commandedIds).not.toContain("ag-comp-cancelled");
		expect((client.getSnapshot().nodes[0]?.agents ?? []).some((a) => isSpeculativeAgentId(a.agentId))).toBe(false);
		// Verify `speculativeByPendingId` was unconditionally deleted (no short-circuit leak): sending a command to `pendingCompId` rejects immediately instead of queueing on a leaked record!
		await expect(client.commandAgent("n1", pendingCompId, { type: "prompt", message: "probe" })).rejects.toThrow(
			/no longer active/i,
		);

		// 2. Conversation mid-spawn abort via Stop button!
		fireEvent.click(await waitFor(() => document.querySelector<HTMLButtonElement>("[data-rail-domain='conversations']")!));
		await waitFor(() => expect(document.querySelector("[data-conversation-draft-empty]")).not.toBeNull());

		const convInput = document.querySelector<HTMLTextAreaElement>("[data-conversation-input]")!;
		fireEvent.change(convInput, { target: { value: "Abort conversation mid-spawn" } });
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-conversation-send]")!);
		await waitFor(() => expect(document.querySelector("[data-conversation-abort]")).not.toBeNull());

		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-conversation-abort]")!);
		convSpawnGate.resolve();
		await waitFor(() => expect(stoppedIds).toContain("conv-cancelled"));
		await new Promise((r) => setTimeout(r, 30));
		expect(commandedIds).not.toContain("conv-cancelled");

		view.unmount();
	});

	it("does NOT leak failed draft text, error banner, or focus into another conversation when the user switches mid-spawn", async () => {
		const convB = makeConversationAgent({
			agentId: "conv-b",
			sessionId: "sess-conv-b",
			rootSessionId: "sess-conv-b",
			name: "Existing Conv B",
			runState: "idle",
		});
		const failGate = createDeferred<void>();

		const { view } = await mountWorkspaceHarness({
			capabilities: ["conversation"],
			initialAgents: [convB],
			onSpawnConversation: (msg, node) => {
				void failGate.promise.then(() => {
					void node.send({
						type: "reply",
						id: msg.id,
						error: { code: "spawn_failed", message: "Draft A failed" },
					} as NodeMessage);
				});
			},
		});

		fireEvent.click(await waitFor(() => document.querySelector<HTMLButtonElement>("[data-rail-domain='conversations']")!));
		await waitFor(() => expect(document.querySelector("[data-conversation-id='conv-b']")).not.toBeNull());

		// Start New Conversation draft A and submit while spawn is held.
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-new-conversation]")!);
		await waitFor(() => expect(document.querySelector("[data-conversation-draft-empty]")).not.toBeNull());
		const input = document.querySelector<HTMLTextAreaElement>("[data-conversation-input]")!;
		fireEvent.change(input, { target: { value: "Draft A should not leak into B" } });
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-conversation-send]")!);
		await waitFor(() =>
			expect(document.querySelector("[data-conversation-optimistic-prompt]")?.textContent).toContain(
				"Draft A should not leak into B",
			),
		);

		// Switch mid-spawn to Existing Conv B.
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-conversation-row='conv-b']")!);
		await waitFor(() => expect(document.querySelector("[data-conversation-id='conv-b']")).not.toBeNull());
		expect(input.value).toBe("");

		// Reject Draft A -> MUST stay on Conv B with zero text/error leakage!
		failGate.resolve();
		await new Promise((r) => setTimeout(r, 40));

		expect(document.querySelector("[data-conversation-id='conv-b']")).not.toBeNull();
		expect(document.querySelector("[data-conversation-error]")).toBeNull();
		expect(input.value).toBe("");

		view.unmount();
	});

	it("preserves mountKey when same-place promoteAgentTab upgrades an existing realAgentId tab and promotes Companion on synchronous agent.created without effect lag", async () => {
		// Part A: Same-place promoteAgentTab when realAgentId tab was already added by concurrent syncAgents.
		const wsStore = new NodeWorkspaces("n1");
		const place = "p1";
		const draft = wsStore.openDraft(place, `${HOME}/repo`);
		const mountKey = draft.mountKey ?? draft.id;
		wsStore.replaceDraftWithAgent(place, draft.id, place, "pending:race-same-place", { activate: true, mountKey });
		// Simulate concurrent N-1 syncAgents adding `agentTab("ag-same-place")` in the same place before promotion.
		wsStore.update(place, (current) => addTab(current, agentTab("ag-same-place"), { activate: false }));
		expect(tabOfAgent(wsStore.layout(place), "ag-same-place")?.mountKey).toBeUndefined();

		const promo = wsStore.promoteAgentTab("pending:race-same-place", "ag-same-place", place);
		expect(promo.found).toBe(true);
		expect(promo.wasActive).toBe(true);
		expect(tabOfAgent(wsStore.layout(place), "ag-same-place")?.mountKey).toBe(mountKey);

		// Part B: Instant/synchronous `agent.created` inside CompanionAgentPane (no `boundAgentByNodeRef` effect lag).
		localStorage.setItem(
			"pika.nodes.layout",
			JSON.stringify({ domain: "agents", majorMode: "code", companionOpen: true, railOpen: true, sidebar: "files" }),
		);
		const syncAgent = makeAgent({
			agentId: "ag-sync-comp",
			sessionId: "sess-sync-comp",
			rootSessionId: "sess-sync-comp",
			name: "Sync Companion",
			runState: "running",
		});
		const { agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				agents.push(syncAgent);
				// Send agent.created + reply immediately with zero artificial delay.
				void node.send({ type: "agent.created", agent: syncAgent } as NodeMessage);
				void node.send({ type: "reply", id: msg.id, result: { agent: syncAgent } } as NodeMessage);
			},
		});

		const companionPane = await waitFor(() => document.querySelector<HTMLElement>("[data-companion-agent]")!);
		await waitFor(() => expect(companionPane.querySelector("[data-draft-thread]")).not.toBeNull());
		const dockBefore = companionPane.querySelector<HTMLElement>("[data-composer-dock]")!;
		fireEvent.change(companionPane.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!, {
			target: { value: "Instant companion promotion" },
		});
		fireEvent.click(companionPane.querySelector<HTMLButtonElement>("[data-agent-send]")!);

		await waitFor(() => expect(companionPane.querySelector("[data-agent-thread='ag-sync-comp']")).not.toBeNull());
		expect(companionPane.querySelector("[data-composer-dock]")).toBe(dockBefore);

		view.unmount();
	});

	it("uses 1-RTT agent.fast_spawn (autoAttach + deferHydration + selfdrive + initialPrompt + clientNonce) with 0 agent.attach and 0 agent.command RPCs, and flushes queued follow-ups cleanly", async () => {
		const spawnMessages: Array<Extract<ClientMessage, { type: "agent.spawn" }>> = [];
		const attachCalls: string[] = [];
		const commandMessages: Array<Extract<ClientMessage, { type: "agent.command" }>> = [];
		const spawnGate = createDeferred<void>();
		const fastAgent = makeAgent({
			agentId: "ag-fast-1",
			sessionId: "sess-fast-1",
			rootSessionId: "sess-fast-1",
			name: "Fast Spawn Thread",
			runState: "running",
			sessionModes: ["selfdrive"],
		});

		const { fake, client, agents, view } = await mountWorkspaceHarness({
			capabilities: ["agent.fast_spawn"],
			onSpawn: (msg, node) => {
				spawnMessages.push(msg);
				agents.push(fastAgent);
				void spawnGate.promise.then(() => {
					void node.send({
						type: "reply",
						id: msg.id,
						result: {
							agent: fastAgent,
							clientNonce: msg.clientNonce,
							attached: true,
							promptAccepted: true,
							availableCommands: [
								{ name: "compact", description: "Compact", source: "builtin" },
								{ name: "deploy-fast", description: "Custom fast skill", source: "skill" },
							],
						},
					} as NodeMessage);
				});
			},
			onAttach: (msg, node) => {
				attachCalls.push(msg.agentId);
				void node.send({
					type: "reply",
					id: msg.id,
					result: { entries: [], hasMoreBefore: false, resync: false, generation: 1, runState: "running" },
				} as NodeMessage);
			},
			onCommand: (msg, node) => {
				commandMessages.push(msg);
				void node.send({
					type: "reply",
					id: msg.id,
					result: { response: { command: msg.command.type } },
				} as NodeMessage);
			},
		});

		expect(client.hasCapability("n1", "agent.fast_spawn")).toBe(true);

		fireEvent.click(await waitFor(() => document.querySelector<HTMLButtonElement>("[data-new-rpc-agent]")!));
		await waitFor(() => expect(document.querySelector("[data-draft-thread]")).not.toBeNull());

		const dockBefore = document.querySelector<HTMLElement>("[data-composer-dock]")!;
		const textarea = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		const fileInput = document.querySelector<HTMLInputElement>("[data-composer-file-input]")!;

		// Enable /selfdrive + attach image + type initial prompt.
		fireEvent.click(document.querySelector<HTMLElement>("[data-mode-pill]")!);
		fireEvent.click(await waitFor(() => document.querySelector<HTMLElement>("[data-mode-option='selfdrive']")!));
		const pngFile = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "spec.png", { type: "image/png" });
		fireEvent.change(fileInput, { target: { files: [pngFile] } });
		await waitFor(() => expect(document.querySelector("[data-composer-image-chip='0']")).not.toBeNull());

		textarea.focus();
		fireEvent.change(textarea, { target: { value: "Ship fast_spawn now" } });
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);

		await waitFor(() => expect(spawnMessages).toHaveLength(1));
		const spawnReq = spawnMessages[0]!;
		expect(spawnReq.clientNonce).toBeTruthy();
		expect(spawnReq.autoAttach).toBe(true);
		expect(spawnReq.deferHydration).toBe(true);
		expect(spawnReq.selfdrive).toBe(true);
		expect(spawnReq.initialPrompt?.message).toBe("Ship fast_spawn now");
		expect(spawnReq.initialPrompt?.images).toHaveLength(1);

		// Capture 0ms optimistic bubble DOM node and queue a follow-up while spawn is in flight.
		const initialBubble = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-agent-optimistic-prompt]");
			if (!el) throw new Error("initial bubble missing");
			return el;
		});
		fireEvent.change(textarea, { target: { value: "Follow-up after fast spawn" } });
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);
		await waitFor(() => expect(document.querySelectorAll("[data-agent-optimistic-prompt]").length).toBe(2));

		// Resolve 1-RTT fast_spawn reply!
		spawnGate.resolve();
		await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-fast-1']")).not.toBeNull());

		// Wait for queued follow-up to flush and verify ZERO agent.attach and ONLY the queued follow-up in agent.command!
		await waitFor(() => expect(commandMessages).toHaveLength(1));
		expect(attachCalls).toEqual([]);
		expect(commandMessages[0]!.agentId).toBe("ag-fast-1");
		expect(commandMessages[0]!.command).toMatchObject({ type: "steer", message: "Follow-up after fast spawn" });

		// Same ComposerDock, same textarea, zero duplicate rail rows, hydrated thread state & availableCommands applied!
		expect(document.querySelector("[data-composer-dock]")).toBe(dockBefore);
		expect(document.querySelector("[data-agent-composer]")).toBe(textarea);
		expect(document.querySelectorAll("[data-agent-row]").length).toBe(1);
		const thread = client.getSnapshot().nodes[0]?.agentThreads?.get("ag-fast-1");
		expect(thread?.attached).toBe(true);
		expect(thread?.hydrationState).toBe("hydrated");
		expect(thread?.speculativePhase).toBe("hydrating");
		expect(thread?.availableCommands?.some((c) => c.name === "deploy-fast")).toBe(true);
		expect(client.resolveCommands("n1", "ag-fast-1", "agent").some((c) => c.name === "deploy-fast")).toBe(true);

		// Daemon emits persisted user entry_appended -> handoffKeys preserves exact bubble DOM node; assistant delta clears speculativePhase!
		await act(async () => {
			await fake.send({
				type: "agent.event",
				agentId: "ag-fast-1",
				generation: 1,
				event: { type: "entry_appended", entry: makeUserEntry("u-fast-1", "Ship fast_spawn now") },
			} as NodeMessage);
		});
		await waitFor(() => expect(document.querySelector("[data-entry-id='u-fast-1']")).not.toBeNull());
		expect(document.querySelector("[data-entry-id='u-fast-1']")).toBe(initialBubble);

		await act(async () => {
			await fake.send({
				type: "agent.event",
				agentId: "ag-fast-1",
				generation: 1,
				event: {
					type: "entry_appended",
					entry: {
						id: "a-fast-1",
						parentId: "u-fast-1",
						type: "message",
						message: { role: "assistant", content: [{ type: "text", text: "Done!" }] },
					},
				},
			} as NodeMessage);
		});
		await waitFor(() => expect(client.getSnapshot().nodes[0]?.agentThreads?.get("ag-fast-1")?.speculativePhase).toBeUndefined());

		// Also verify ZERO attach RPCs happened even after entries arrived.
		expect(attachCalls).toEqual([]);
		view.unmount();
	});

	it("uses 1-RTT agent.fast_spawn for ConversationCanvas and CompanionAgentPane, and falls back seamlessly on N-1 daemons or partial replies", async () => {
		// Part A: 1-RTT Conversation & Companion fast_spawn (0 agent.attach, 0 agent.command).
		localStorage.setItem(
			"pika.nodes.layout",
			JSON.stringify({ domain: "agents", majorMode: "code", companionOpen: true, railOpen: true, sidebar: "files" }),
		);
		const compSpawnMsgs: Array<Extract<ClientMessage, { type: "agent.spawn" }>> = [];
		const convSpawnMsgs: Array<Extract<ClientMessage, { type: "conversation.spawn" }>> = [];
		const fastAttachCalls: string[] = [];
		const fastCommandCalls: string[] = [];

		const compFast = makeAgent({ agentId: "ag-comp-fast", sessionId: "s-cf", rootSessionId: "s-cf", runState: "running" });
		const convFast = makeConversationAgent({ agentId: "conv-fast-1", sessionId: "s-convf", rootSessionId: "s-convf", runState: "running" });

		const fastHarness = await mountWorkspaceHarness({
			capabilities: ["conversation", "agent.fast_spawn"],
			onSpawn: (msg, node) => {
				compSpawnMsgs.push(msg);
				fastHarness.agents.push(compFast);
				void node.send({
					type: "reply",
					id: msg.id,
					result: { agent: compFast, clientNonce: msg.clientNonce, attached: true, promptAccepted: true },
				} as NodeMessage);
			},
			onSpawnConversation: (msg, node) => {
				convSpawnMsgs.push(msg);
				fastHarness.agents.push(convFast);
				void node.send({
					type: "reply",
					id: msg.id,
					result: { agent: convFast, clientNonce: msg.clientNonce, attached: true, promptAccepted: true },
				} as NodeMessage);
			},
			onAttach: (msg, node) => {
				fastAttachCalls.push(msg.agentId);
				void node.send({
					type: "reply",
					id: msg.id,
					result: { entries: [], hasMoreBefore: false, resync: false, generation: 1, runState: "running" },
				} as NodeMessage);
			},
			onCommand: (msg, node) => {
				fastCommandCalls.push(`${msg.agentId}:${msg.command.type}`);
				void node.send({
					type: "reply",
					id: msg.id,
					result: { response: { command: msg.command.type } },
				} as NodeMessage);
			},
		});

		// Companion 1-RTT fast_spawn
		const companionPane = await waitFor(() => document.querySelector<HTMLElement>("[data-companion-agent]")!);
		await waitFor(() => expect(companionPane.querySelector("[data-draft-thread]")).not.toBeNull());
		fireEvent.change(companionPane.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!, {
			target: { value: "Fast companion prompt" },
		});
		fireEvent.click(companionPane.querySelector<HTMLButtonElement>("[data-agent-send]")!);
		await waitFor(() => expect(companionPane.querySelector("[data-agent-thread='ag-comp-fast']")).not.toBeNull());

		expect(compSpawnMsgs).toHaveLength(1);
		expect(compSpawnMsgs[0]).toMatchObject({
			autoAttach: true,
			deferHydration: true,
			initialPrompt: { message: "Fast companion prompt" },
		});
		expect(compSpawnMsgs[0]!.clientNonce).toBeTruthy();

		// Conversation 1-RTT fast_spawn
		fireEvent.click(await waitFor(() => document.querySelector<HTMLButtonElement>("[data-rail-domain='conversations']")!));
		await waitFor(() => expect(document.querySelector("[data-conversation-draft-empty]")).not.toBeNull());
		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-conversation-input]")!, {
			target: { value: "Fast conversation prompt" },
		});
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-conversation-send]")!);
		await waitFor(() => expect(document.querySelector("[data-conversation-id='conv-fast-1']")).not.toBeNull());

		expect(convSpawnMsgs).toHaveLength(1);
		expect(convSpawnMsgs[0]).toMatchObject({
			autoAttach: true,
			deferHydration: true,
			initialPrompt: { message: "Fast conversation prompt" },
		});
		expect(convSpawnMsgs[0]!.clientNonce).toBeTruthy();

		// Allow microtasks/effects to settle and confirm ZERO redundant attach/command RPCs!
		await new Promise((r) => setTimeout(r, 30));
		expect(fastAttachCalls).toEqual([]);
		expect(fastCommandCalls).toEqual([]);
		fastHarness.view.unmount();

		// Part B: N-1 fallback when daemon lacks `agent.fast_spawn` (omits additive fields, runs spawn -> attach -> prompt)
		// AND defensive fallback when daemon replies without `attached`/`promptAccepted`.
		for (const advertiseCap of [false, true]) {
			localStorage.clear();
			const spawnReqs: Array<Extract<ClientMessage, { type: "agent.spawn" }>> = [];
			const wireOrder: string[] = [];
			const fbAgent = makeAgent({
				agentId: advertiseCap ? "ag-partial-fb" : "ag-n1-fb",
				sessionId: "s-fb",
				rootSessionId: "s-fb",
				runState: "running",
			});

			const fbHarness = await mountWorkspaceHarness({
				capabilities: advertiseCap ? ["agent.fast_spawn"] : [],
				onSpawn: (msg, node) => {
					spawnReqs.push(msg);
					wireOrder.push("spawn");
					fbHarness.agents.push(fbAgent);
					// Reply omits `attached` and `promptAccepted` (N-1 / partial daemon behavior).
					void node.send({ type: "reply", id: msg.id, result: { agent: fbAgent } } as NodeMessage);
				},
				onAttach: (msg, node) => {
					wireOrder.push("attach");
					void node.send({
						type: "reply",
						id: msg.id,
						result: { entries: [], hasMoreBefore: false, resync: false, generation: 1, runState: "running" },
					} as NodeMessage);
				},
				onCommand: (msg, node) => {
					wireOrder.push(`command:${msg.command.type}`);
					void node.send({
						type: "reply",
						id: msg.id,
						result: { response: { command: msg.command.type } },
					} as NodeMessage);
				},
			});

			fireEvent.click(await waitFor(() => document.querySelector<HTMLButtonElement>("[data-new-rpc-agent]")!));
			await waitFor(() => expect(document.querySelector("[data-draft-thread]")).not.toBeNull());
			fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!, {
				target: { value: "Fallback check" },
			});
			fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);

			await waitFor(() => expect(wireOrder).toContain("command:prompt"));
			expect(wireOrder).toEqual(["spawn", "attach", "command:prompt"]);
			if (!advertiseCap) {
				expect(spawnReqs[0]!.clientNonce).toBeUndefined();
				expect(spawnReqs[0]!.autoAttach).toBeUndefined();
				expect(spawnReqs[0]!.deferHydration).toBeUndefined();
				expect(spawnReqs[0]!.initialPrompt).toBeUndefined();
			} else {
				expect(spawnReqs[0]!.autoAttach).toBe(true);
				expect(spawnReqs[0]!.initialPrompt?.message).toBe("Fallback check");
			}
			fbHarness.view.unmount();
		}
	});

	it("marks only the initial prompt settled on fast_spawn promptAccepted, preserving queued follow-ups across both promotion orders", async () => {
		for (const emitCreatedBeforeSpawnReply of [false, true]) {
			localStorage.clear();
			const agentId = emitCreatedBeforeSpawnReply ? "ag-fast-pre" : "ag-fast-direct";
			const spawnGate = createDeferred<void>();
			const followUpCommandGate = createDeferred<void>();
			let capturedSpawnMsg: Extract<ClientMessage, { type: "agent.spawn" }> | undefined;
			const commandMessages: Array<Extract<ClientMessage, { type: "agent.command" }>> = [];
			const targetAgent = makeAgent({
				agentId,
				sessionId: `sess-${agentId}`,
				rootSessionId: `sess-${agentId}`,
				name: "Queued Followup Fast Spawn",
				runState: "running",
			});

			const serverEntries: AgentAttachEntry[] = [];
			const { fake, client, agents, view } = await mountWorkspaceHarness({
				capabilities: ["agent.fast_spawn"],
				onAttach: (msg, node) => {
					void node.send({
						type: "reply",
						id: msg.id,
						result: {
							entries: [...serverEntries],
							hasMoreBefore: false,
							resync: false,
							generation: 1,
							runState: "running",
						},
					} as NodeMessage);
				},
				onSpawn: (msg, node) => {
					capturedSpawnMsg = msg;
					agents.push(targetAgent);
					void spawnGate.promise.then(() => {
						void node.send({
							type: "reply",
							id: msg.id,
							result: {
								agent: targetAgent,
								clientNonce: msg.clientNonce,
								attached: true,
								promptAccepted: true,
							},
						} as NodeMessage);
					});
				},
				onCommand: (msg, node) => {
					commandMessages.push(msg);
					void followUpCommandGate.promise.then(() => {
						void node.send({
							type: "reply",
							id: msg.id,
							result: { response: { command: msg.command.type } },
						} as NodeMessage);
					});
				},
			});

			fireEvent.click(await waitFor(() => document.querySelector<HTMLButtonElement>("[data-new-rpc-agent]")!));
			await waitFor(() => expect(document.querySelector("[data-draft-thread]")).not.toBeNull());

			const textarea = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
			fireEvent.change(textarea, { target: { value: "Initial fast prompt" } });
			fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);
			await waitFor(() => expect(capturedSpawnMsg).toBeDefined());

			// Queue a follow-up while fast_spawn is still in flight.
			fireEvent.change(textarea, { target: { value: "Queued follow-up while spawning" } });
			fireEvent.click(document.querySelector<HTMLButtonElement>("[data-agent-send]")!);
			await waitFor(() => expect(document.querySelectorAll("[data-agent-optimistic-prompt]").length).toBe(2));

			if (emitCreatedBeforeSpawnReply) {
				// Already-promoted path: `agent.created` promotes `pending:<nonce>` before `agent.spawn` replies.
				await act(async () => {
					await fake.send({
						type: "agent.created",
						agent: targetAgent,
						clientNonce: capturedSpawnMsg!.clientNonce,
					} as NodeMessage);
				});
				await waitFor(() => expect(document.querySelector(`[data-agent-thread='${agentId}']`)).not.toBeNull());

				// Assistant reply to the initial prompt arrives before `agent.spawn` reply resolves!
				const preAssistantEntry: AgentAttachEntry = {
					id: `a-${agentId}-1`,
					parentId: null,
					type: "message",
					message: { role: "assistant", content: [{ type: "text", text: "Reply to initial prompt" }] },
				};
				serverEntries.push(preAssistantEntry);
				await act(async () => {
					await fake.send({
						type: "agent.event",
						agentId,
						generation: 1,
						event: {
							type: "entry_appended",
							entry: preAssistantEntry,
						},
					} as NodeMessage);
				});
				await waitFor(() =>
					expect(client.getSnapshot().nodes[0]?.agentThreads?.get(agentId)?.entries.some((e) => e.id === `a-${agentId}-1`)).toBe(true),
				);
			}

			// Resolve `agent.spawn` with `{ attached: true, promptAccepted: true }`.
			spawnGate.resolve();
			await waitFor(() => expect(document.querySelector(`[data-agent-thread='${agentId}']`)).not.toBeNull());
			await waitFor(() => expect(commandMessages).toHaveLength(1));
			expect(commandMessages[0]!.command).toMatchObject({ type: "steer", message: "Queued follow-up while spawning" });

			if (!emitCreatedBeforeSpawnReply) {
				// Immediately after first-promotion (before entries arrive), ONLY the initial prompt is settled.
				const promptsAfterSpawn = client.getSnapshot().nodes[0]?.agentThreads?.get(agentId)?.optimisticPrompts ?? [];
				expect(promptsAfterSpawn).toHaveLength(2);
				expect(promptsAfterSpawn[0]).toMatchObject({ text: "Initial fast prompt", settled: true });
				expect(promptsAfterSpawn[1]).toMatchObject({ text: "Queued follow-up while spawning", settled: false });

				// Now initial prompt's user + assistant entries arrive while follow-up RPC is still in flight.
				await act(async () => {
					await fake.send({
						type: "agent.event",
						agentId,
						generation: 1,
						event: { type: "entry_appended", entry: makeUserEntry(`u-${agentId}-1`, "Initial fast prompt") },
					} as NodeMessage);
					await fake.send({
						type: "agent.event",
						agentId,
						generation: 1,
						event: {
							type: "entry_appended",
							entry: {
								id: `a-${agentId}-1`,
								parentId: `u-${agentId}-1`,
								type: "message",
								message: { role: "assistant", content: [{ type: "text", text: "Reply to initial prompt" }] },
							},
						},
					} as NodeMessage);
				});
			}

			// In BOTH orders, the initial prompt retired/reconciled while the queued follow-up MUST remain intact & unsettled!
			await waitFor(() => {
				const remaining = client.getSnapshot().nodes[0]?.agentThreads?.get(agentId)?.optimisticPrompts ?? [];
				expect(remaining).toHaveLength(1);
				expect(remaining[0]).toMatchObject({ text: "Queued follow-up while spawning", settled: false });
			});
			const visibleOptBubbles = document.querySelectorAll<HTMLElement>("[data-agent-optimistic-prompt]");
			expect(visibleOptBubbles).toHaveLength(1);
			const followUpBubble = visibleOptBubbles[0]!;
			expect(followUpBubble.textContent).toContain("Queued follow-up while spawning");

			if (emitCreatedBeforeSpawnReply) {
				// Because `a-pre-1` was already present before the follow-up dispatched, resolving the follow-up's
				// own RPC marks it `settled: true` without dropping it against the earlier turn's assistant reply.
				followUpCommandGate.resolve();
				await waitFor(() => {
					const remaining = client.getSnapshot().nodes[0]?.agentThreads?.get(agentId)?.optimisticPrompts ?? [];
					expect(remaining).toHaveLength(1);
					expect(remaining[0]?.settled).toBe(true);
				});
			}

			// Persisted user entry for the queued follow-up arrives and reconciles with exact DOM node identity.
			await act(async () => {
				await fake.send({
					type: "agent.event",
					agentId,
					generation: 1,
					event: { type: "entry_appended", entry: makeUserEntry(`u-${agentId}-2`, "Queued follow-up while spawning") },
				} as NodeMessage);
			});
			if (!emitCreatedBeforeSpawnReply) {
				followUpCommandGate.resolve();
			}
			await waitFor(() => expect(document.querySelector(`[data-entry-id='u-${agentId}-2']`)).not.toBeNull());
			expect(document.querySelector(`[data-entry-id='u-${agentId}-2']`)).toBe(followUpBubble);
			expect(client.getSnapshot().nodes[0]?.agentThreads?.get(agentId)?.optimisticPrompts ?? []).toEqual([]);

			view.unmount();
		}
	});
});
