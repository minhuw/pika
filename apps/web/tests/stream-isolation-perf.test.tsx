import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CodeBlock } from "../src/components/code";
import { markdownComponents } from "../src/components/Markdown";
import { StreamingMarkdown } from "../src/components/StreamingMarkdown";
import { clearHighlightCache, getCachedHighlight, loadHighlighter } from "../src/lib/highlight";
import { NodesClient, type AgentThreadState } from "../src/nodes/client";
import type { AgentAttachEntry, AgentInfo, ClientMessage, NodeMessage } from "../src/nodes/contract";
import { DevLatencyController, getDevLatencyController, wrapWebSocketWithLatency } from "../src/nodes/dev-latency";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import type { WebSocketLike } from "../src/nodes/socket";
import { AgentStreamProvider } from "../src/nodes/workspace/AgentStreamContext";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { ConversationCanvas, conversationKey } from "../src/nodes/workspace/ConversationsView";
import { DevLatencyHud } from "../src/nodes/workspace/DevLatencyHud";
import { clearScrollOffsetCache, useLoadMoreScrollAnchor } from "../src/nodes/workspace/useStickyScroll";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
	localStorage.clear();
	clearScrollOffsetCache();
	clearHighlightCache();
	getDevLatencyController().reset();
	getDevLatencyController().setHudEnabled(false);
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const HOME = "/home/me";

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
	return {
		agentId: "ag-perf-1",
		sessionId: "sess-perf-1",
		rootSessionId: "sess-perf-1",
		name: "Perf Agent",
		cwd: `${HOME}/repo`,
		runState: "running",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: "ent-a1",
		pendingRequests: [],
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinking: "medium",
		createdAt: 1_700_000_000_000,
		contextUsage: { tokens: 20_000, contextWindow: 200_000, percent: 10 },
		telemetry: {
			tokensPerSec: 40,
			sparkline: [32, 40],
			ttftMs: 310,
		},
		...overrides,
	};
}

function makeThread(overrides: Partial<AgentThreadState> = {}): AgentThreadState {
	return {
		agentId: "ag-perf-1",
		attached: true,
		sessionId: "sess-perf-1",
		leafId: "ent-a1",
		entries: [],
		hasMoreBefore: false,
		resync: false,
		generation: 1,
		runState: "running",
		streamingMessages: [],
		bashExecutions: [],
		herderRuns: {},
		processes: [],
		loadedEntries: {},
		notices: [],
		...overrides,
	};
}

function makeEntry(id: string, role: "user" | "assistant", text: string, parentId: string | null = null): AgentAttachEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-12-07T10:00:00.000Z",
		message: {
			role,
			content: [{ type: "text", text }],
		},
	};
}

async function createConnectedClient(agent: AgentInfo, initialEntries: AgentAttachEntry[]) {
	const fake = await FakeNode.create("n1");
	const baseWelcome = fake.welcome.bind(fake);
	fake.welcome = () => ({
		...baseWelcome(),
		home: HOME,
		capabilities: [...baseWelcome().capabilities, "agent", "conversation"],
	});
	const baseOnMessage = fake.onMessage;
	fake.onMessage = (message: ClientMessage, node: FakeNode) => {
		if ("id" in message) {
			if (message.type === "term.list") {
				return void node.send({ type: "reply", id: message.id, result: { terminals: [] } } as NodeMessage);
			}
			if (message.type === "checkouts.list") {
				return void node.send({ type: "reply", id: message.id, result: { checkouts: [] } } as NodeMessage);
			}
			if (message.type === "agent.list") {
				return void node.send({ type: "reply", id: message.id, result: { agents: [agent] } } as NodeMessage);
			}
			if (message.type === "agent.attach") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: {
						sessionId: agent.sessionId,
						leafId: agent.leafId,
						entries: initialEntries,
						hasMoreBefore: false,
						resync: false,
						generation: agent.generation,
						runState: agent.runState,
					},
				} as NodeMessage);
			}
			if (message.type === "agent.detach") {
				return void node.send({ type: "reply", id: message.id, result: { ok: true } } as NodeMessage);
			}
		}
		baseOnMessage(message, node);
	};

	const store = new MemoryKeyStore();
	const id = await clientIdentity(store);
	fake.allowed.add(id.fingerprint);
	await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: "mac", pinnedAt: 1 });

	const client = new NodesClient({
		socketUrl: "ws://pika.test/x",
		store,
		label: "PerfTest",
		socket: { create: socketTo(fake) },
	});
	client.start();
	await waitFor(() => expect(client.getSnapshot().nodes[0]?.agentsListed).toBe(true));
	return { fake, client };
}

function installManualRaf() {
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
			for (const [, cb] of batch) {
				cb(now);
			}
		},
		restore: () => {
			vi.stubGlobal("requestAnimationFrame", origRaf);
			vi.stubGlobal("cancelAnimationFrame", origCancel);
		},
	};
}

function StreamLeafProbe({
	client,
	node,
	agentId,
	onCommit,
}: {
	client: NodesClient;
	node: string;
	agentId: string;
	onCommit: () => void;
}) {
	useSyncExternalStore(
		(cb) => client.subscribeAgentStream(node, agentId, cb),
		() => client.getAgentStreamSnapshot(node, agentId),
	);
	useEffect(() => {
		onCommit();
	});
	return null;
}

function SiblingAgentRailStub({ onRender }: { onRender: () => void }) {
	useEffect(() => {
		onRender();
	});
	return <aside data-rail-stub="" />;
}

function WorkspaceRootHarness({
	client,
	onParentRender,
	onRailRender,
	onLeafCommit,
}: {
	client: NodesClient;
	onParentRender: () => void;
	onRailRender: () => void;
	onLeafCommit: () => void;
}) {
	const snap = useSyncExternalStore(client.subscribe, client.getSnapshot);
	useEffect(() => {
		onParentRender();
	});
	const nodeView = snap.nodes[0];
	const agent = nodeView?.agents?.[0];
	const thread = agent ? nodeView?.agentThreads?.get(agent.agentId) : undefined;
	return (
		<AgentStreamProvider value={client}>
			<SiblingAgentRailStub onRender={onRailRender} />
			{agent && <StreamLeafProbe client={client} node="n1" agentId={agent.agentId} onCommit={onLeafCommit} />}
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={agent}
				thread={thread}
				connected={nodeView?.link.kind === "ready"}
				highlightsOpen
				onAttach={(id) => void client.attachAgent("n1", id)}
				onDetach={(id) => client.detachAgent("n1", id)}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>
		</AgentStreamProvider>
	);
}

function AgentHandoffHarness({
	client,
	compact = false,
	highlightsOpen,
	onParentRender,
}: {
	client: NodesClient;
	compact?: boolean;
	highlightsOpen?: boolean;
	onParentRender?: () => void;
}) {
	const snap = useSyncExternalStore(client.subscribe, client.getSnapshot);
	useEffect(() => {
		onParentRender?.();
	});
	const nodeView = snap.nodes[0];
	const agent = nodeView?.agents?.[0];
	const thread = agent ? nodeView?.agentThreads?.get(agent.agentId) : undefined;
	return (
		<AgentStreamProvider value={client}>
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={agent}
				thread={thread}
				connected={nodeView?.link.kind === "ready"}
				compact={compact}
				{...(highlightsOpen !== undefined ? { highlightsOpen } : {})}
				onAttach={(id) => void client.attachAgent("n1", id)}
				onDetach={(id) => client.detachAgent("n1", id)}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>
		</AgentStreamProvider>
	);
}

function ConversationHandoffHarness({ client }: { client: NodesClient }) {
	const snap = useSyncExternalStore(client.subscribe, client.getSnapshot);
	const nodeView = snap.nodes[0]!;
	const agent = nodeView.agents?.[0];
	const active = agent ? { key: conversationKey(nodeView.info.id, agent.agentId), node: nodeView, agent } : undefined;
	const thread = agent ? nodeView.agentThreads?.get(agent.agentId) : undefined;
	return (
		<AgentStreamProvider value={client}>
			<ConversationCanvas
				nodes={snap.nodes}
				active={active}
				thread={thread}
				onSpawnConversation={async () => {}}
				onUpdateTools={async () => {}}
				onAttach={(n, id) => void client.attachAgent(n, id)}
				onDetach={(n, id) => client.detachAgent(n, id)}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>
		</AgentStreamProvider>
	);
}

function LoadMoreAnchorHarness({
	ids,
	threadKey,
	getHeight,
	onElement,
}: {
	ids: string[];
	threadKey?: string | null;
	getHeight: () => number;
	onElement: (el: HTMLDivElement | null) => void;
}) {
	const scrollRef = useRef<HTMLDivElement>(null);
	useLoadMoreScrollAnchor(scrollRef, ids[0] ?? null, ids.length, threadKey);
	return (
		<div
			ref={(el) => {
				scrollRef.current = el;
				if (el) {
					Object.defineProperty(el, "scrollHeight", { configurable: true, get: getHeight });
				}
				onElement(el);
			}}
		>
			{ids.join(",")}
		</div>
	);
}

describe("Phase 1 Stream Isolation & Perf Guarantees", () => {
	it("100 message_update + 20 telemetry ticks cause 0 parent/root/rail/completed-item re-renders, <= 1 rAF commit per frame in stream leaf, and update HudBezel + FloatingHighlightsCard live", async () => {
		const initialAgent = makeAgent();
		const initialEntries: AgentAttachEntry[] = [
			makeEntry("ent-u1", "user", "Explain the split store architecture", null),
			makeEntry("ent-a1", "assistant", "Earlier completed answer with [frozen ref](https://example.com).", "ent-u1"),
		];
		const { fake, client } = await createConnectedClient(initialAgent, initialEntries);

		let parentRenderCount = 0;
		let railRenderCount = 0;
		let leafStreamCommits = 0;
		const componentsRecord = markdownComponents as Record<string, (...args: unknown[]) => unknown>;
		const completedLinkSpy = vi.spyOn(componentsRecord, "a");

		// Install reduced-motion matchMedia so StreamingMarkdown reveals text immediately on rAF flush.
		const origMatchMedia = window.matchMedia;
		vi.stubGlobal(
			"matchMedia",
			vi.fn().mockImplementation((query: string) => ({
				matches: query === "(prefers-reduced-motion: reduce)",
				media: query,
				addEventListener: () => {},
				removeEventListener: () => {},
				addListener: () => {},
				removeListener: () => {},
				dispatchEvent: () => false,
			})),
		);

		const { container, unmount } = render(
			<WorkspaceRootHarness
				client={client}
				onParentRender={() => {
					parentRenderCount += 1;
				}}
				onRailRender={() => {
					railRenderCount += 1;
				}}
				onLeafCommit={() => {
					leafStreamCommits += 1;
				}}
			/>,
		);
		await waitFor(() => expect(container.querySelector("[data-entry-id='ent-a1']")).not.toBeNull());
		// Allow initial attach / list requests to settle completely before measuring stream isolation.
		await act(() => settle(25));

		const raf = installManualRaf();
		try {
			const completedElBefore = container.querySelector("[data-entry-id='ent-a1']");
			const baselineParentRenders = parentRenderCount;
			const baselineRailRenders = railRenderCount;
			const baselineCompletedLinks = completedLinkSpy.mock.calls.length;
			const baselineLeafCommits = leafStreamCommits;

			// Emit 100 message_update deltas + 20 telemetry-only agent.status ticks across 5 frames (20 deltas + 4 telemetry ticks per frame).
			const frames = 5;
			let seq = 1;
			for (let frame = 0; frame < frames; frame++) {
				for (let d = 0; d < 20; d++) {
					const idx = frame * 20 + d;
					await fake.send({
						type: "agent.event",
						agentId: initialAgent.agentId,
						generation: initialAgent.generation,
						seq: seq++,
						event: {
							type: "message_update",
							agentId: initialAgent.agentId,
							messageId: "msg-burst-1",
							contentIndex: 0,
							kind: "text_delta",
							delta: `t${idx} `,
						},
					} as NodeMessage);
				}
				for (let t = 0; t < 4; t++) {
					const tick = frame * 4 + t + 1;
					const pct = 10 + tick * 2;
					await fake.send({
						type: "agent.status",
						agent: {
							...initialAgent,
							updatedAt: 1_700_000_000_000 + tick * 250,
							contextUsage: { tokens: pct * 2_000, contextWindow: 200_000, percent: pct },
							telemetry: {
								tokensPerSec: 60 + tick,
								sparkline: [40, 50, 60 + tick],
								ttftMs: 280,
								chatrooms: [{ room: "live-room", peerCount: 2, unread: tick }],
							},
						},
					} as NodeMessage);
				}
				await act(async () => {
					await settle(15);
					raf.flushFrame();
				});
			}

			// 0 root/Workspace re-renders, 0 AgentRail re-renders, and 0 completed grouped item re-renders!
			expect(parentRenderCount - baselineParentRenders).toBe(0);
			expect(railRenderCount - baselineRailRenders).toBe(0);
			expect(completedLinkSpy.mock.calls.length - baselineCompletedLinks).toBe(0);
			// Stream leaf committed at most once per animation frame!
			expect(leafStreamCommits - baselineLeafCommits).toBeGreaterThan(0);
			expect(leafStreamCommits - baselineLeafCommits).toBeLessThanOrEqual(frames);

			// Completed historical entry DOM node was never touched or replaced.
			expect(container.querySelector("[data-entry-id='ent-a1']")).toBe(completedElBefore);

			// Stream leaf rendered all 100 deltas.
			const streamingSurface = container.querySelector("[data-agent-streaming='msg-burst-1']");
			expect(streamingSurface).not.toBeNull();
			expect(streamingSurface?.textContent).toContain("t0 ");
			expect(streamingSurface?.textContent).toContain("t99");

			// HudBezel and FloatingHighlightsCard subscribed directly and reflected the 20th telemetry tick (80 tok/s, 50% ctx, 20 unread).
			expect(container.querySelector("[data-hud-tps]")?.textContent).toBe("80");
			expect(container.querySelector("[data-hud-ctx-pct]")?.textContent).toBe("50%");
			expect(container.querySelector("[data-highlights-chatroom='live-room'] [data-chatroom-unread='20']")?.textContent).toBe("20 new");
		} finally {
			raf.restore();
			vi.stubGlobal("matchMedia", origMatchMedia);
			unmount();
			client.dispose();
			await act(() => settle(10));
		}
	});

	it("preserves identical DOM node identity (prevEl === nextEl), 20px footer slot, and expanded thinking continuity across streaming -> entry_appended handoff", async () => {
		const initialAgent = makeAgent({ agentId: "ag-handoff-1", leafId: "ent-u1" });
		const initialEntries: AgentAttachEntry[] = [makeEntry("ent-u1", "user", "Summarize the change", null)];
		const { fake, client } = await createConnectedClient(initialAgent, initialEntries);

		const { container, unmount } = render(<AgentHandoffHarness client={client} />);
		await waitFor(() => expect(container.querySelector("[data-entry-id='ent-u1']")).not.toBeNull());

		// Stream thinking + text deltas on messageId "msg-live-1".
		await fake.send({
			type: "agent.event",
			agentId: initialAgent.agentId,
			generation: initialAgent.generation,
			seq: 1,
			event: {
				type: "message_update",
				agentId: initialAgent.agentId,
				messageId: "msg-live-1",
				contentIndex: 0,
				kind: "thinking_delta",
				delta: "Inspecting handoffKeys continuity across live and settled surfaces.",
			},
		} as NodeMessage);
		await fake.send({
			type: "agent.event",
			agentId: initialAgent.agentId,
			generation: initialAgent.generation,
			seq: 2,
			event: {
				type: "message_update",
				agentId: initialAgent.agentId,
				messageId: "msg-live-1",
				contentIndex: 1,
				kind: "text_delta",
				delta: "Final answer paragraph for zero-flicker handoff.",
			},
		} as NodeMessage);

		await waitFor(() => expect(container.querySelector("[data-agent-streaming='msg-live-1']")).not.toBeNull());

		// Expand StreamingThinkingBlock while live.
		const liveThinking = container.querySelector<HTMLElement>("[data-thinking-block]")!;
		expect(liveThinking.dataset.thinkingExpanded).toBe("false");
		fireEvent.click(liveThinking.querySelector("[data-thinking-trigger]")!);
		expect(liveThinking.dataset.thinkingExpanded).toBe("true");

		// Capture live AssistantMessageSurface DOM node and fixed 20px footer slot before handoff.
		const prevSurfaceEl = container.querySelector<HTMLElement>("[data-agent-streaming='msg-live-1']")!;
		const prevFooter = prevSurfaceEl.querySelector<HTMLElement>("[data-assistant-footer-slot='streaming']")!;
		expect(prevFooter.className).toContain("h-[16px]");

		// Deliver persisted assistant entry_appended -> synchronous handoff.
		await fake.send({
			type: "agent.event",
			agentId: initialAgent.agentId,
			generation: initialAgent.generation,
			seq: 3,
			event: {
				type: "entry_appended",
				agentId: initialAgent.agentId,
				entry: {
					type: "message",
					id: "ent-a2",
					parentId: "ent-u1",
					timestamp: "2026-12-07T10:00:05.000Z",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "Inspecting handoffKeys continuity across live and settled surfaces." },
							{ type: "text", text: "Final answer paragraph for zero-flicker handoff." },
						],
					},
				},
			},
		} as NodeMessage);

		await waitFor(() => expect(container.querySelector("[data-agent-assistant][data-entry-id='ent-a2']")).not.toBeNull());

		const nextSurfaceEl = container.querySelector<HTMLElement>("[data-agent-assistant][data-entry-id='ent-a2']")!;
		// Exact same DOM node identity (0 unmount/flicker)!
		expect(nextSurfaceEl).toBe(prevSurfaceEl);
		expect(container.querySelector("[data-agent-streaming]")).toBeNull();

		// Fixed 20px footer slot crossfaded cleanly to settled action bar with 0px shift.
		const nextFooter = nextSurfaceEl.querySelector<HTMLElement>("[data-assistant-footer-slot='settled']")!;
		expect(nextFooter).toBe(prevFooter);
		expect(nextFooter.className).toContain("h-[16px]");

		// Controlled thinking disclosure carried seamlessly from StreamingThinkingBlock -> WorklogGroupView!
		const settledWorklog = container.querySelector<HTMLElement>("[data-worklog-group]")!;
		expect(settledWorklog.dataset.worklogExpanded).toBe("true");
		expect(settledWorklog.textContent).toContain("Inspecting handoffKeys continuity across live and settled surfaces.");

		// Collapsing settled worklog updates controlled state cleanly.
		fireEvent.click(settledWorklog.querySelector("[data-worklog-summary]")!);
		expect(settledWorklog.dataset.worklogExpanded).toBe("false");

		unmount();
		client.dispose();
		await act(() => settle(10));
	});

	it("preserves identical DOM node identity across streaming -> entry_appended handoff in ConversationCanvas", async () => {
		const convAgent = makeAgent({
			agentId: "conv-handoff-1",
			kind: "conversation",
			leafId: "conv-u1",
		});
		const initialEntries: AgentAttachEntry[] = [makeEntry("conv-u1", "user", "Hello conversation", null)];
		const { fake, client } = await createConnectedClient(convAgent, initialEntries);

		const { container, unmount } = render(<ConversationHandoffHarness client={client} />);
		await waitFor(() => expect(container.querySelector("[data-entry-id='conv-u1']")).not.toBeNull());

		await fake.send({
			type: "agent.event",
			agentId: convAgent.agentId,
			generation: convAgent.generation,
			seq: 1,
			event: {
				type: "message_update",
				agentId: convAgent.agentId,
				messageId: "conv-msg-1",
				contentIndex: 0,
				kind: "text_delta",
				delta: "Streaming conversation answer.",
			},
		} as NodeMessage);

		await waitFor(() => expect(container.querySelector("[data-conversation-streaming='conv-msg-1']")).not.toBeNull());
		const prevEl = container.querySelector<HTMLElement>("[data-conversation-streaming='conv-msg-1']")!;

		await fake.send({
			type: "agent.event",
			agentId: convAgent.agentId,
			generation: convAgent.generation,
			seq: 2,
			event: {
				type: "entry_appended",
				agentId: convAgent.agentId,
				entry: makeEntry("conv-a1", "assistant", "Streaming conversation answer.", "conv-u1"),
			},
		} as NodeMessage);

		await waitFor(() => expect(container.querySelector("[data-agent-assistant][data-entry-id='conv-a1']")).not.toBeNull());
		const nextEl = container.querySelector<HTMLElement>("[data-agent-assistant][data-entry-id='conv-a1']")!;
		expect(nextEl).toBe(prevEl);

		unmount();
		client.dispose();
		await act(() => settle(10));
	});

	it("FrozenMarkdownBlock renders once and never re-parses completed blocks while the tail grows", () => {
		const componentsRecord = markdownComponents as Record<string, (...args: unknown[]) => unknown>;
		const linkRenderSpy = vi.spyOn(componentsRecord, "a");
		const tableRenderSpy = vi.spyOn(componentsRecord, "table");

		const basePrefix = [
			"# Section Title",
			"",
			"First completed paragraph with a [reference link](https://example.com).",
			"",
			"| Key | Value |",
			"| --- | --- |",
			"| Latency | 0ms |",
			"",
			"```ts",
			"const answer = 42;",
			"```",
			"",
		].join("\n");

		const { container, rerender } = render(<StreamingMarkdown text={`${basePrefix}Tail chunk 0`} streaming reducedMotion />);
		expect(linkRenderSpy).toHaveBeenCalledTimes(1);
		expect(tableRenderSpy).toHaveBeenCalledTimes(1);

		const headingElBefore = container.querySelector("h1");
		const linkElBefore = container.querySelector("a");
		const codeBlockElBefore = container.querySelector("[data-code-block]");

		// Grow the active tail paragraph across 10 incremental updates.
		for (let i = 1; i <= 10; i++) {
			rerender(<StreamingMarkdown text={`${basePrefix}Tail chunk 0${" more words".repeat(i)}`} streaming reducedMotion />);
		}

		// Completed blocks [0..3] rendered ONCE and NEVER re-parsed across all 10 tail updates!
		expect(linkRenderSpy).toHaveBeenCalledTimes(1);
		expect(tableRenderSpy).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain("more words");

		// Transitioning to settled (`streaming={false}`) still keeps completed blocks untouched and preserves DOM nodes.
		rerender(<StreamingMarkdown text={`${basePrefix}Tail chunk 0${" more words".repeat(10)}`} streaming={false} reducedMotion />);
		expect(linkRenderSpy).toHaveBeenCalledTimes(1);
		expect(tableRenderSpy).toHaveBeenCalledTimes(1);
		expect(container.querySelector("h1")).toBe(headingElBefore);
		expect(container.querySelector("a")).toBe(linkElBefore);
		expect(container.querySelector("[data-code-block]")).toBe(codeBlockElBefore);
	});

	it("CodeBlock hits synchronous highlightCache on mount (0 raw-text flash) and preserves highlighted prefix while streaming", async () => {
		await loadHighlighter();
		const snippet = "export function add(a: number, b: number): number {\n  return a + b;\n}";

		// First mount populates highlightCache.
		const first = render(<CodeBlock code={snippet} language="ts" />);
		await waitFor(() => expect(first.container.querySelector("code.hljs")).not.toBeNull());
		expect(getCachedHighlight(snippet, "ts")).not.toBeNull();
		first.unmount();

		// Remount hits cache synchronously on the initial render frame (zero async wait, zero raw-text flash!).
		const second = render(<CodeBlock code={snippet} language="ts" />);
		const syncCodeEl = second.container.querySelector("code.hljs");
		expect(syncCodeEl).not.toBeNull();
		expect(syncCodeEl?.innerHTML).toContain("hljs-keyword");
		second.unmount();

		// Open streaming fence keeps highlighted HTML prefix + raw tail during 150ms throttle window.
		vi.useFakeTimers();
		const part1 = "const value = 1;";
		const part2 = `${part1}\nconst nextValue = 2;`;
		const streamView = render(<CodeBlock code={part1} language="ts" streaming />);
		expect(streamView.container.querySelector("code.hljs")).not.toBeNull();

		streamView.rerender(<CodeBlock code={part2} language="ts" streaming />);
		const streamingCodeEl = streamView.container.querySelector("code.hljs");
		expect(streamingCodeEl).not.toBeNull();
		expect(streamingCodeEl?.innerHTML).toContain("hljs-keyword");
		expect(streamingCodeEl?.textContent).toContain("const nextValue = 2;");
	});

	it("useStickyScroll detaches on upward scroll, shows unread Jump-to-bottom chip, re-pins near bottom / on click, and useLoadMoreScrollAnchor preserves prepend offset", () => {
		const entries: AgentAttachEntry[] = [
			makeEntry("e-1", "user", "Line 1"),
			makeEntry("e-2", "assistant", "Answer 1"),
		];
		const { container, rerender } = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "idle" })}
				thread={makeThread({ runState: "idle", entries })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const scrollEl = container.querySelector<HTMLDivElement>("[data-agent-stream]")!;
		let mockScrollHeight = 1200;
		const mockClientHeight = 400;
		Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: () => mockScrollHeight });
		Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => mockClientHeight });
		scrollEl.scrollTop = 800;

		// Initially pinned -> no Jump to bottom chip.
		expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();

		// Upward wheel + scroll > 48px away from bottom detaches immediately.
		fireEvent.wheel(scrollEl, { deltaY: -120 });
		scrollEl.scrollTop = 300;
		fireEvent.scroll(scrollEl);

		const jumpChip = container.querySelector<HTMLButtonElement>("[data-jump-to-bottom]")!;
		expect(jumpChip).not.toBeNull();
		expect(jumpChip.dataset.jumpUnread).toBe("false");
		expect(container.querySelector("[data-jump-unread-dot]")).toBeNull();

		// New content arrives while detached -> marks unread dot without hijacking scrollTop!
		mockScrollHeight = 1400;
		rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "running" })}
				thread={makeThread({
					runState: "running",
					entries: [...entries, makeEntry("e-3", "assistant", "Fresh streamed output")],
				})}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		expect(scrollEl.scrollTop).toBe(300);
		expect(container.querySelector<HTMLElement>("[data-jump-to-bottom]")?.dataset.jumpUnread).toBe("true");
		expect(container.querySelector("[data-jump-unread-dot]")).not.toBeNull();

		// Scrolling back within <= 24px of bottom auto re-pins and clears unread.
		scrollEl.scrollTop = 1400 - 400 - 12;
		fireEvent.scroll(scrollEl);
		expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();

		// Detach again and click "Jump to bottom" chip to re-pin.
		fireEvent.wheel(scrollEl, { deltaY: -80 });
		scrollEl.scrollTop = 200;
		fireEvent.scroll(scrollEl);
		const chipAgain = container.querySelector<HTMLButtonElement>("[data-jump-to-bottom]")!;
		expect(chipAgain).not.toBeNull();
		fireEvent.click(chipAgain);
		expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();

		// Verify useLoadMoreScrollAnchor shifts scrollTop by exact prepended height delta in useLayoutEffect.
		let anchorHeight = 600;
		let anchorEl: HTMLDivElement | null = null;
		const anchorView = render(
			<LoadMoreAnchorHarness
				ids={["e-3", "e-4"]}
				getHeight={() => anchorHeight}
				onElement={(el) => {
					anchorEl = el;
				}}
			/>,
		);
		anchorEl!.scrollTop = 40;
		fireEvent.scroll(anchorEl!);

		// Prepend earlier entries adding +320px height above viewport.
		anchorHeight = 920;
		anchorView.rerender(
			<LoadMoreAnchorHarness
				ids={["e-1", "e-2", "e-3", "e-4"]}
				getHeight={() => anchorHeight}
				onElement={(el) => {
					anchorEl = el;
				}}
			/>,
		);
		expect(anchorEl!.scrollTop).toBe(360);
	});

	it("useStickyScroll never shows false-positive Jump to bottom on non-scrollable content, settled bottom gestures, or ResizeObserver layout shrink", () => {
		const observedCallbacks: Array<() => void> = [];
		const OrigResizeObserver = globalThis.ResizeObserver;
		class MockResizeObserver {
			constructor(cb: ResizeObserverCallback) {
				observedCallbacks.push(() => cb([], this as unknown as ResizeObserver));
			}
			observe() {}
			unobserve() {}
			disconnect() {}
		}
		vi.stubGlobal("ResizeObserver", MockResizeObserver);

		try {
			const entries: AgentAttachEntry[] = [
				makeEntry("e-short-1", "user", "Short question"),
				makeEntry("e-short-2", "assistant", "Short reply"),
			];
			const { container, unmount } = render(
				<AgentThreadView
					node="n1"
					nodeName="mac"
					home={HOME}
					agent={makeAgent({ agentId: "ag-short-scroll", runState: "idle" })}
					thread={makeThread({ runState: "idle", entries })}
					connected
					onAttach={() => {}}
					onDetach={() => {}}
					onCommand={async () => {}}
					onRespond={async () => {}}
					onStop={async () => {}}
				/>,
			);

			const scrollEl = container.querySelector<HTMLDivElement>("[data-agent-stream]")!;
			let mockScrollHeight = 380;
			let mockClientHeight = 400;
			Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: () => mockScrollHeight });
			Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => mockClientHeight });
			scrollEl.scrollTop = 0;

			// 1. Non-scrollable container (`scrollHeight <= clientHeight + 2`): upward wheel, touch, and keys MUST NOT detach!
			fireEvent.wheel(scrollEl, { deltaY: -120 });
			fireEvent.keyDown(scrollEl, { key: "ArrowUp" });
			fireEvent.keyDown(scrollEl, { key: "PageUp" });
			fireEvent.keyDown(scrollEl, { key: "Home" });
			fireEvent.touchStart(scrollEl, { touches: [{ clientY: 100 }] });
			fireEvent.touchMove(scrollEl, { touches: [{ clientY: 160 }] });
			fireEvent.touchEnd(scrollEl);
			expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();

			// 2. Scrollable container ALREADY settled near bottom (`dist <= 24px`): upward wheel without moving > 24px MUST NOT detach!
			mockScrollHeight = 1200;
			mockClientHeight = 400;
			scrollEl.scrollTop = 790; // dist = 10px <= 24px
			fireEvent.wheel(scrollEl, { deltaY: -8 });
			fireEvent.scroll(scrollEl);
			expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();

			// 3. Genuinely scrolling up away from overflowing content DOES detach...
			fireEvent.wheel(scrollEl, { deltaY: -160 });
			scrollEl.scrollTop = 260; // dist = 540px > 24px
			fireEvent.scroll(scrollEl);
			expect(container.querySelector("[data-jump-to-bottom]")).not.toBeNull();

			// 4. ...and ResizeObserver re-checks layout when viewport grows or content collapses so Jump to bottom clears immediately!
			mockScrollHeight = 390;
			scrollEl.scrollTop = 0;
			act(() => {
				for (const cb of observedCallbacks) cb();
			});
			expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();

			unmount();
		} finally {
			vi.stubGlobal("ResizeObserver", OrigResizeObserver);
		}
	});

	it("preserves strict FIFO counter order across 100 outbound + 100 inbound frames under worst-case jitter and supports 1-click DevLatencyHud presets", () => {
		vi.useFakeTimers();

		const deliveredOutbound: number[] = [];
		const deliveredInbound: number[] = [];

		const rawSocket: WebSocketLike = {
			readyState: 1,
			onopen: null,
			onmessage: null,
			onclose: null,
			onerror: null,
			send(text: string) {
				deliveredOutbound.push(JSON.parse(text).n as number);
			},
			close() {},
		};

		// Worst-case oscillating RNG (0.99, 0.01, 0.99, 0.01...) attempting to invert delivery times.
		let rngFlip = false;
		const hostileRng = () => {
			rngFlip = !rngFlip;
			return rngFlip ? 0.99 : 0.01;
		};

		const controller = new DevLatencyController({ preset: "bursty", hudEnabled: false });
		const wrapped = wrapWebSocketWithLatency(rawSocket, controller, hostileRng);
		wrapped.onmessage = (event) => {
			deliveredInbound.push(JSON.parse(String(event.data)).n as number);
		};

		for (let n = 0; n < 100; n++) {
			wrapped.send(JSON.stringify({ n }));
			rawSocket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ n }) }));
			vi.advanceTimersByTime(5);
		}

		// Flush all queued FIFO timers.
		vi.advanceTimersByTime(10_000);

		const expected = Array.from({ length: 100 }, (_, i) => i);
		expect(deliveredOutbound).toEqual(expected);
		expect(deliveredInbound).toEqual(expected);
		expect(controller.getStats().outboundFrames).toBe(100);
		expect(controller.getStats().inboundFrames).toBe(100);

		// Verify DevLatencyHud stays hidden when disabled and switches presets in 1 click when enabled.
		const shared = getDevLatencyController();
		shared.setHudEnabled(false);
		const hud = render(<DevLatencyHud />);
		expect(hud.container.querySelector("[data-dev-latency-hud]")).toBeNull();

		act(() => {
			shared.setHudEnabled(true);
		});
		expect(hud.container.querySelector("[data-dev-latency-hud]")).not.toBeNull();

		fireEvent.click(hud.container.querySelector("[data-dev-latency-preset='150ms']")!);
		expect(shared.getState().preset).toBe("150ms");

		fireEvent.click(hud.container.querySelector("[data-dev-latency-preset='300ms']")!);
		expect(shared.getState().preset).toBe("300ms");

		fireEvent.click(hud.container.querySelector("[data-dev-latency-preset='bursty']")!);
		expect(shared.getState().preset).toBe("bursty");

		fireEvent.click(hud.container.querySelector("[data-dev-latency-preset='off']")!);
		expect(shared.getState().preset).toBe("off");

		fireEvent.click(hud.container.querySelector("[data-dev-latency-close]")!);
		expect(hud.container.querySelector("[data-dev-latency-hud]")).toBeNull();
	});

	it("clears stale processes in FloatingHighlightsCard and thread.processes when processes_state: [] arrives after a structural event", async () => {
		const initialAgent = makeAgent({ agentId: "ag-proc-1", leafId: "proc-u1" });
		const initialEntries: AgentAttachEntry[] = [makeEntry("proc-u1", "user", "Run background server", null)];
		const { fake, client } = await createConnectedClient(initialAgent, initialEntries);

		const { container, unmount } = render(<AgentHandoffHarness client={client} highlightsOpen />);
		await waitFor(() => expect(container.querySelector("[data-entry-id='proc-u1']")).not.toBeNull());

		// 1. Live processes_state adds a running process.
		await fake.send({
			type: "agent.event",
			agentId: initialAgent.agentId,
			generation: initialAgent.generation,
			seq: 1,
			event: {
				type: "processes_state",
				agentId: initialAgent.agentId,
				processes: [{ id: "proc-dev", name: "vite dev", status: "running" }],
			},
		} as NodeMessage);
		await waitFor(() => expect(container.querySelector("[data-highlights-process='proc-dev']")).not.toBeNull());

		// 2. Structural entry_appended mirrors processes into thread.processes.
		await fake.send({
			type: "agent.event",
			agentId: initialAgent.agentId,
			generation: initialAgent.generation,
			seq: 2,
			event: {
				type: "entry_appended",
				agentId: initialAgent.agentId,
				entry: makeEntry("proc-a1", "assistant", "Started vite dev.", "proc-u1"),
			},
		} as NodeMessage);
		await waitFor(() =>
			expect(client.getSnapshot().nodes[0]?.agentThreads?.get(initialAgent.agentId)?.processes).toHaveLength(1),
		);

		// 3. Subsequent processes_state: [] must immediately clear FloatingHighlightsCard Tasks AND update thread.processes on next structural event!
		await fake.send({
			type: "agent.event",
			agentId: initialAgent.agentId,
			generation: initialAgent.generation,
			seq: 3,
			event: {
				type: "processes_state",
				agentId: initialAgent.agentId,
				processes: [],
			},
		} as NodeMessage);
		await waitFor(() => expect(container.querySelector("[data-highlights-process='proc-dev']")).toBeNull());
		expect(container.querySelector("[data-highlights-section='tasks']")).toBeNull();
		expect(client.getAgentStreamSnapshot("n1", initialAgent.agentId).hasProcesses).toBe(true);
		expect(client.getAgentStreamSnapshot("n1", initialAgent.agentId).processes).toEqual([]);

		// 4. Subsequent structural event preserves cleared [] instead of resurrecting stale thread.processes.
		await fake.send({
			type: "agent.event",
			agentId: initialAgent.agentId,
			generation: initialAgent.generation,
			seq: 4,
			event: {
				type: "entry_appended",
				agentId: initialAgent.agentId,
				entry: makeEntry("proc-a2", "assistant", "Stopped vite dev.", "proc-a1"),
			},
		} as NodeMessage);
		await waitFor(() => expect(container.querySelector("[data-entry-id='proc-a2']")).not.toBeNull());
		expect(client.getSnapshot().nodes[0]?.agentThreads?.get(initialAgent.agentId)?.processes).toEqual([]);
		expect(container.querySelector("[data-highlights-process='proc-dev']")).toBeNull();

		unmount();
		client.dispose();
		await act(() => settle(10));
	});

	it("useLoadMoreScrollAnchor resets baseline without misfiring prepend adjustment across thread switches", () => {
		let anchorHeight = 400;
		let anchorEl: HTMLDivElement | null = null;
		const view = render(
			<LoadMoreAnchorHarness
				ids={["eA1", "eA2"]}
				threadKey="n1:ag-short:sess-A"
				getHeight={() => anchorHeight}
				onElement={(el) => {
					anchorEl = el;
				}}
			/>,
		);
		anchorEl!.scrollTop = 20;
		fireEvent.scroll(anchorEl!);

		// Switch to a different cached thread with a new leading key, more entries, and taller scrollHeight (+800px).
		anchorHeight = 1200;
		view.rerender(
			<LoadMoreAnchorHarness
				ids={["eB1", "eB2", "eB3", "eB4", "eB5", "eB6", "eB7", "eB8", "eB9", "eB10"]}
				threadKey="n1:ag-long:sess-B"
				getHeight={() => anchorHeight}
				onElement={(el) => {
					anchorEl = el;
				}}
			/>,
		);
		// Must NOT apply a bogus +800px prepend adjustment across thread switch!
		expect(anchorEl!.scrollTop).toBe(20);

		// Prepending earlier entries on the SAME threadKey still preserves scroll anchor by exact +delta.
		anchorEl!.scrollTop = 50;
		fireEvent.scroll(anchorEl!);
		anchorHeight = 1550;
		view.rerender(
			<LoadMoreAnchorHarness
				ids={["eB0", "eB1", "eB2", "eB3", "eB4", "eB5", "eB6", "eB7", "eB8", "eB9", "eB10"]}
				threadKey="n1:ag-long:sess-B"
				getHeight={() => anchorHeight}
				onElement={(el) => {
					anchorEl = el;
				}}
			/>,
		);
		expect(anchorEl!.scrollTop).toBe(400);
	});

	it("updates compact ContextUsageMeter live from AgentStreamStore with 0 parent re-renders", async () => {
		const initialAgent = makeAgent({
			agentId: "ag-compact-ctx",
			leafId: "c-u1",
			contextUsage: { tokens: 20_000, contextWindow: 200_000, percent: 10 },
		});
		const initialEntries: AgentAttachEntry[] = [makeEntry("c-u1", "user", "Compact companion prompt", null)];
		const { fake, client } = await createConnectedClient(initialAgent, initialEntries);

		let parentRenders = 0;
		const { container, unmount } = render(
			<AgentHandoffHarness
				client={client}
				compact
				highlightsOpen={false}
				onParentRender={() => {
					parentRenders += 1;
				}}
			/>,
		);
		await waitFor(() => expect(container.querySelector("[data-context-usage-meter]")).not.toBeNull());
		await act(() => settle(25));

		expect(container.querySelector("[data-context-usage-meter]")?.textContent).toContain("10%");
		const baselineParentRenders = parentRenders;

		// Telemetry/contextUsage-only agent.status tick bypasses root #emit().
		await fake.send({
			type: "agent.status",
			agent: {
				...initialAgent,
				updatedAt: 1_700_000_005_000,
				contextUsage: { tokens: 128_000, contextWindow: 200_000, percent: 64 },
			},
		} as NodeMessage);

		await waitFor(() => expect(container.querySelector("[data-context-usage-meter]")?.textContent).toContain("64%"));
		expect(parentRenders - baselineParentRenders).toBe(0);

		unmount();
		client.dispose();
		await act(() => settle(10));
	});

	it("keeps an expanded live WorklogGroupView open when a later merged entry introduces a handoffKey, and clears all aliases on collapse", async () => {
		const initialAgent = makeAgent({ agentId: "ag-merge-wl", leafId: "wl-e1" });
		const initialEntries: AgentAttachEntry[] = [
			makeEntry("wl-u1", "user", "Run two tool steps", null),
			{
				type: "message",
				id: "wl-e1",
				parentId: "wl-u1",
				timestamp: "2026-12-07T10:00:01.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "README.md" } }],
				},
			},
		];
		const { fake, client } = await createConnectedClient(initialAgent, initialEntries);

		const { container, unmount } = render(<AgentHandoffHarness client={client} />);
		await waitFor(() => expect(container.querySelector("[data-worklog-group]")).not.toBeNull());

		// 1. User expands live WorklogGroupView formed from attached disk entry `wl-e1` (no handoffKey yet -> keyed by `item.id`).
		const worklog = container.querySelector<HTMLElement>("[data-worklog-group]")!;
		expect(worklog.dataset.worklogExpanded).toBe("false");
		fireEvent.click(worklog.querySelector("[data-worklog-summary]")!);
		expect(worklog.dataset.worklogExpanded).toBe("true");

		// 2. A subsequent live streaming turn produces `wl-e2` (with handoffKey `"msg-step-2"`) that merges into the SAME WorklogBlock (`worklog:wl-e1`).
		await fake.send({
			type: "agent.event",
			agentId: initialAgent.agentId,
			generation: initialAgent.generation,
			seq: 1,
			event: {
				type: "entry_appended",
				agentId: initialAgent.agentId,
				entry: {
					type: "message",
					id: "wl-tr1",
					parentId: "wl-e1",
					timestamp: "2026-12-07T10:00:02.000Z",
					message: { role: "toolResult", toolCallId: "tc-1", toolName: "read", isError: false, content: [{ type: "text", text: "ok" }] },
				},
			},
		} as NodeMessage);
		await fake.send({
			type: "agent.event",
			agentId: initialAgent.agentId,
			generation: initialAgent.generation,
			seq: 2,
			event: {
				type: "message_update",
				agentId: initialAgent.agentId,
				messageId: "msg-step-2",
				contentIndex: 0,
				kind: "thinking_delta",
				delta: "Planning second tool call.",
			},
		} as NodeMessage);
		await waitFor(() => expect(container.querySelector("[data-agent-streaming='msg-step-2']")).not.toBeNull());

		await fake.send({
			type: "agent.event",
			agentId: initialAgent.agentId,
			generation: initialAgent.generation,
			seq: 3,
			event: {
				type: "entry_appended",
				agentId: initialAgent.agentId,
				entry: {
					type: "message",
					id: "wl-e2",
					parentId: "wl-tr1",
					timestamp: "2026-12-07T10:00:03.000Z",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "Planning second tool call." },
							{ type: "toolCall", id: "tc-2", name: "bash", arguments: { command: "echo hi" } },
						],
					},
				},
			},
		} as NodeMessage);

		// Worklog now contains both tool steps + thinking and has handoffKey("wl-e2") === "msg-step-2", yet MUST stay expanded!
		await waitFor(() => expect(container.querySelector("[data-worklog-summary]")?.textContent).toContain("2 tools"));
		expect(client.getAgentStreamSnapshot("n1", initialAgent.agentId).handoffKeys.get("wl-e2")).toBe("msg-step-2");
		const mergedWorklog = container.querySelector<HTMLElement>("[data-worklog-group]")!;
		expect(mergedWorklog.dataset.worklogExpanded).toBe("true");

		// 3. Collapsing clears all key aliases so it stays cleanly collapsed.
		fireEvent.click(mergedWorklog.querySelector("[data-worklog-summary]")!);
		expect(mergedWorklog.dataset.worklogExpanded).toBe("false");

		unmount();
		client.dispose();
		await act(() => settle(10));
	});
});
