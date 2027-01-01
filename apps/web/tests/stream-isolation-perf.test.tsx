import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CodeBlock } from "../src/components/code";
import { markdownComponents } from "../src/components/Markdown";
import { StreamingMarkdown } from "../src/components/StreamingMarkdown";
import { clearHighlightCache, getCachedHighlight, loadHighlighter } from "../src/lib/highlight";
import type { AgentThreadState, NodesClient } from "../src/nodes/client";
import type { AgentAttachEntry, AgentInfo, NodeMessage } from "../src/nodes/contract";
import { DevLatencyController, getDevLatencyController, wrapWebSocketWithLatency } from "../src/nodes/dev-latency";
import type { WebSocketLike } from "../src/nodes/socket";
import { AgentStreamProvider } from "../src/nodes/workspace/AgentStreamContext";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { DevLatencyHud } from "../src/nodes/workspace/DevLatencyHud";
import { clearScrollOffsetCache, useLoadMoreScrollAnchor } from "../src/nodes/workspace/useStickyScroll";
import { type FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { installMatchMedia } from "./support/media";
import {
	makeAgent as baseAgent,
	makeThread as baseThread,
	connectFakeClient,
	DEFAULT_HOME,
	installManualRaf,
	makeAgentEntry,
} from "./support/workspace";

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

const HOME = DEFAULT_HOME;
const makeAgent = (overrides: Partial<AgentInfo> = {}) =>
	baseAgent({
		agentId: "ag-perf-1",
		sessionId: "sess-perf-1",
		rootSessionId: "sess-perf-1",
		name: "Perf Agent",
		runState: "running",
		leafId: "ent-a1",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinking: "medium",
		contextUsage: { tokens: 20_000, contextWindow: 200_000, percent: 10 },
		telemetry: { tokensPerSec: 40, sparkline: [32, 40], ttftMs: 310 },
		...overrides,
	});
const makeThread = (overrides: Partial<AgentThreadState> = {}) =>
	baseThread({ agentId: "ag-perf-1", sessionId: "sess-perf-1", leafId: "ent-a1", runState: "running", ...overrides });
const makeEntry = (id: string, role: "user" | "assistant", text: string, parentId: string | null = null) =>
	makeAgentEntry(id, role, text, { parentId });

const createConnectedClient = (agent: AgentInfo, attachEntries: AgentAttachEntry[]) =>
	connectFakeClient({ nodeId: "n1", capabilities: ["terminal", "files", "agent"], agents: [agent], checkouts: [], attachEntries });

const sendEv = (fake: FakeNode, agent: AgentInfo, seq: number, event: Record<string, unknown>) =>
	fake.send({ type: "agent.event", agentId: agent.agentId, generation: agent.generation, seq, event } as NodeMessage);

const teardown = async (unmount: () => void, client: NodesClient) => {
	unmount();
	client.dispose();
	await act(() => settle(10));
};

const noopThreadHandlers = {
	onAttach: () => {},
	onDetach: () => {},
	onCommand: async () => {},
	onRespond: async () => {},
	onStop: async () => {},
};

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
	useEffect(() => onCommit());
	return null;
}

function SiblingAgentRailStub({ onRender }: { onRender: () => void }) {
	useEffect(() => onRender());
	return <aside data-rail-stub="" />;
}

function ThreadHarness({
	client,
	compact = false,
	highlightsOpen,
	onParentRender,
	onRailRender,
	onLeafCommit,
}: {
	client: NodesClient;
	compact?: boolean;
	highlightsOpen?: boolean;
	onParentRender?: () => void;
	onRailRender?: () => void;
	onLeafCommit?: () => void;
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
			{onRailRender && <SiblingAgentRailStub onRender={onRailRender} />}
			{onLeafCommit && agent && <StreamLeafProbe client={client} node="n1" agentId={agent.agentId} onCommit={onLeafCommit} />}
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={agent}
				thread={thread}
				connected={nodeView?.link.kind === "ready"}
				compact={compact}
				{...(highlightsOpen !== undefined ? { highlightsOpen } : {})}
				{...noopThreadHandlers}
				onAttach={(id) => void client.attachAgent("n1", id)}
				onDetach={(id) => client.detachAgent("n1", id)}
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
				if (el) Object.defineProperty(el, "scrollHeight", { configurable: true, get: getHeight });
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
		const { fake, client } = await createConnectedClient(initialAgent, [
			makeEntry("ent-u1", "user", "Explain the split store architecture"),
			makeEntry("ent-a1", "assistant", "Earlier completed answer with [frozen ref](https://example.com).", "ent-u1"),
		]);

		let parentRenderCount = 0;
		let railRenderCount = 0;
		let leafStreamCommits = 0;
		const completedLinkSpy = vi.spyOn(markdownComponents as Record<string, (...args: unknown[]) => unknown>, "a");
		const restoreMedia = installMatchMedia((query) => query === "(prefers-reduced-motion: reduce)");

		const { container, unmount } = render(
			<ThreadHarness
				client={client}
				highlightsOpen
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
		await act(() => settle(25));

		const raf = installManualRaf();
		try {
			const completedElBefore = container.querySelector("[data-entry-id='ent-a1']");
			const [baseParent, baseRail, baseLinks, baseLeaf] = [
				parentRenderCount,
				railRenderCount,
				completedLinkSpy.mock.calls.length,
				leafStreamCommits,
			];

			const frames = 5;
			let seq = 1;
			for (let frame = 0; frame < frames; frame++) {
				for (let d = 0; d < 20; d++) {
					await sendEv(fake, initialAgent, seq++, {
						type: "message_update",
						agentId: initialAgent.agentId,
						messageId: "msg-burst-1",
						contentIndex: 0,
						kind: "text_delta",
						delta: `t${frame * 20 + d} `,
					});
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

			expect(parentRenderCount - baseParent).toBe(0);
			expect(railRenderCount - baseRail).toBe(0);
			expect(completedLinkSpy.mock.calls.length - baseLinks).toBe(0);
			expect(leafStreamCommits - baseLeaf).toBeGreaterThan(0);
			expect(leafStreamCommits - baseLeaf).toBeLessThanOrEqual(frames);
			expect(container.querySelector("[data-entry-id='ent-a1']")).toBe(completedElBefore);

			const streamingSurface = container.querySelector("[data-agent-streaming='msg-burst-1']");
			expect(streamingSurface).not.toBeNull();
			expect(streamingSurface?.textContent).toContain("t0 ");
			expect(streamingSurface?.textContent).toContain("t99");
			const liveTps = container.querySelector("[data-hud-tps]");
			expect(liveTps?.textContent).toBe("80");
			expect(liveTps?.className).toContain("tnum");
			expect(container.querySelector('[data-hud-spare="tps"]')?.getAttribute("style")).toContain("1ch");
			expect(container.querySelector("[data-hud-variant='strip']")).not.toBeNull();
			const ctxPct = container.querySelector("[data-hud-ctx-pct]");
			expect(ctxPct?.textContent).toBe("50%");
			expect(ctxPct?.className).toContain("w-[4ch]");
			expect(container.querySelector("[data-chatrooms-header-unread='20']")?.textContent).toBe("20 new");
			fireEvent.click(container.querySelector<HTMLButtonElement>('[data-highlights-summary="chatrooms"]')!);
			expect(container.querySelector("[data-highlights-chatroom='live-room'] [data-chatroom-unread='20']")?.textContent).toBe("20 new");
		} finally {
			raf.restore();
			restoreMedia();
			await teardown(unmount, client);
		}
	});

	it("preserves identical DOM node identity (prevEl === nextEl), 20px footer slot, and expanded thinking continuity across streaming -> entry_appended handoff", async () => {
		const agent = makeAgent({ agentId: "ag-handoff-1", leafId: "ent-u1" });
		const { fake, client } = await createConnectedClient(agent, [makeEntry("ent-u1", "user", "Summarize the change")]);
		const { container, unmount } = render(<ThreadHarness client={client} />);
		await waitFor(() => expect(container.querySelector("[data-entry-id='ent-u1']")).not.toBeNull());

		await sendEv(fake, agent, 1, {
			type: "message_update",
			agentId: agent.agentId,
			messageId: "msg-live-1",
			contentIndex: 0,
			kind: "thinking_delta",
			delta: "Inspecting handoffKeys continuity across live and settled surfaces.",
		});
		await sendEv(fake, agent, 2, {
			type: "message_update",
			agentId: agent.agentId,
			messageId: "msg-live-1",
			contentIndex: 1,
			kind: "text_delta",
			delta: "Final answer paragraph for zero-flicker handoff.",
		});
		await waitFor(() => expect(container.querySelector("[data-agent-streaming='msg-live-1']")).not.toBeNull());

		const liveThinking = container.querySelector<HTMLElement>("[data-thinking-block]")!;
		expect(liveThinking.dataset.thinkingExpanded).toBe("false");
		fireEvent.click(liveThinking.querySelector("[data-thinking-trigger]")!);
		expect(liveThinking.dataset.thinkingExpanded).toBe("true");

		const prevSurfaceEl = container.querySelector<HTMLElement>("[data-agent-streaming='msg-live-1']")!;
		const prevFooter = prevSurfaceEl.querySelector<HTMLElement>("[data-assistant-footer-slot='streaming']")!;
		expect(prevFooter.className).toContain("h-[16px]");

		await sendEv(fake, agent, 3, {
			type: "entry_appended",
			agentId: agent.agentId,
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
		});
		await waitFor(() => expect(container.querySelector("[data-agent-assistant][data-entry-id='ent-a2']")).not.toBeNull());

		const nextSurfaceEl = container.querySelector<HTMLElement>("[data-agent-assistant][data-entry-id='ent-a2']")!;
		expect(nextSurfaceEl).toBe(prevSurfaceEl);
		expect(container.querySelector("[data-agent-streaming]")).toBeNull();
		const nextFooter = nextSurfaceEl.querySelector<HTMLElement>("[data-assistant-footer-slot='settled']")!;
		expect(nextFooter).toBe(prevFooter);
		expect(nextFooter.className).toContain("h-[16px]");

		const settledWorklog = container.querySelector<HTMLElement>("[data-worklog-group]")!;
		expect(settledWorklog.dataset.worklogExpanded).toBe("true");
		expect(settledWorklog.textContent).toContain("Inspecting handoffKeys continuity across live and settled surfaces.");
		fireEvent.click(settledWorklog.querySelector("[data-worklog-summary]")!);
		expect(settledWorklog.dataset.worklogExpanded).toBe("false");

		await teardown(unmount, client);
	});

	it("FrozenMarkdownBlock renders once and never re-parses completed blocks while the tail grows", () => {
		const componentsRecord = markdownComponents as Record<string, (...args: unknown[]) => unknown>;
		const linkRenderSpy = vi.spyOn(componentsRecord, "a");
		const tableRenderSpy = vi.spyOn(componentsRecord, "table");
		const basePrefix =
			"# Section Title\n\nFirst completed paragraph with a [reference link](https://example.com).\n\n| Key | Value |\n| --- | --- |\n| Latency | 0ms |\n\n```ts\nconst answer = 42;\n```\n";

		const { container, rerender } = render(<StreamingMarkdown text={`${basePrefix}Tail chunk 0`} streaming reducedMotion />);
		expect(linkRenderSpy).toHaveBeenCalledTimes(1);
		expect(tableRenderSpy).toHaveBeenCalledTimes(1);
		const [headingBefore, linkBefore, codeBefore] = [
			container.querySelector("h1"),
			container.querySelector("a"),
			container.querySelector("[data-code-block]"),
		];

		for (let i = 1; i <= 10; i++)
			rerender(<StreamingMarkdown text={`${basePrefix}Tail chunk 0${" more words".repeat(i)}`} streaming reducedMotion />);
		expect(linkRenderSpy).toHaveBeenCalledTimes(1);
		expect(tableRenderSpy).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain("more words");

		rerender(<StreamingMarkdown text={`${basePrefix}Tail chunk 0${" more words".repeat(10)}`} streaming={false} reducedMotion />);
		expect(linkRenderSpy).toHaveBeenCalledTimes(1);
		expect(tableRenderSpy).toHaveBeenCalledTimes(1);
		expect(container.querySelector("h1")).toBe(headingBefore);
		expect(container.querySelector("a")).toBe(linkBefore);
		expect(container.querySelector("[data-code-block]")).toBe(codeBefore);
	});

	it("CodeBlock hits synchronous highlightCache on mount (0 raw-text flash) and preserves highlighted prefix while streaming", async () => {
		await loadHighlighter();
		const snippet = "export function add(a: number, b: number): number {\n  return a + b;\n}";
		const first = render(<CodeBlock code={snippet} language="ts" />);
		await waitFor(() => expect(first.container.querySelector("code.hljs")).not.toBeNull());
		expect(getCachedHighlight(snippet, "ts")).not.toBeNull();
		first.unmount();

		const second = render(<CodeBlock code={snippet} language="ts" />);
		const syncCodeEl = second.container.querySelector("code.hljs");
		expect(syncCodeEl).not.toBeNull();
		expect(syncCodeEl?.innerHTML).toContain("hljs-keyword");
		second.unmount();

		vi.useFakeTimers();
		const part1 = "const value = 1;";
		const streamView = render(<CodeBlock code={part1} language="ts" streaming />);
		expect(streamView.container.querySelector("code.hljs")).not.toBeNull();
		streamView.rerender(<CodeBlock code={`${part1}\nconst nextValue = 2;`} language="ts" streaming />);
		const streamingCodeEl = streamView.container.querySelector("code.hljs");
		expect(streamingCodeEl).not.toBeNull();
		expect(streamingCodeEl?.innerHTML).toContain("hljs-keyword");
		expect(streamingCodeEl?.textContent).toContain("const nextValue = 2;");
	});

	it("useStickyScroll detaches on upward scroll, shows unread Jump-to-bottom chip, re-pins near bottom / on click, and useLoadMoreScrollAnchor preserves prepend offset", () => {
		const entries: AgentAttachEntry[] = [makeEntry("e-1", "user", "Line 1"), makeEntry("e-2", "assistant", "Answer 1")];
		const viewFor = (runState: AgentInfo["runState"], list: AgentAttachEntry[]) => (
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState })}
				thread={makeThread({ runState, entries: list })}
				connected
				{...noopThreadHandlers}
			/>
		);
		const { container, rerender } = render(viewFor("idle", entries));
		const scrollEl = container.querySelector<HTMLDivElement>("[data-agent-stream]")!;
		let mockScrollHeight = 1200;
		Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: () => mockScrollHeight });
		Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => 400 });
		scrollEl.scrollTop = 800;

		expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();
		fireEvent.wheel(scrollEl, { deltaY: -120 });
		scrollEl.scrollTop = 300;
		fireEvent.scroll(scrollEl);
		const jumpChip = container.querySelector<HTMLButtonElement>("[data-jump-to-bottom]")!;
		expect(jumpChip).not.toBeNull();
		expect(jumpChip.dataset.jumpUnread).toBe("false");
		expect(container.querySelector("[data-jump-unread-dot]")).toBeNull();

		mockScrollHeight = 1400;
		rerender(viewFor("running", [...entries, makeEntry("e-3", "assistant", "Fresh streamed output")]));
		expect(scrollEl.scrollTop).toBe(300);
		expect(container.querySelector<HTMLElement>("[data-jump-to-bottom]")?.dataset.jumpUnread).toBe("true");
		expect(container.querySelector("[data-jump-unread-dot]")).not.toBeNull();

		scrollEl.scrollTop = 1400 - 400 - 12;
		fireEvent.scroll(scrollEl);
		expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();

		fireEvent.wheel(scrollEl, { deltaY: -80 });
		scrollEl.scrollTop = 200;
		fireEvent.scroll(scrollEl);
		const chipAgain = container.querySelector<HTMLButtonElement>("[data-jump-to-bottom]")!;
		expect(chipAgain).not.toBeNull();
		fireEvent.click(chipAgain);
		expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();

		let anchorHeight = 600;
		let anchorEl: HTMLDivElement | null = null;
		const onEl = (el: HTMLDivElement | null) => {
			anchorEl = el;
		};
		const anchorView = render(<LoadMoreAnchorHarness ids={["e-3", "e-4"]} getHeight={() => anchorHeight} onElement={onEl} />);
		anchorEl!.scrollTop = 40;
		fireEvent.scroll(anchorEl!);
		anchorHeight = 920;
		anchorView.rerender(<LoadMoreAnchorHarness ids={["e-1", "e-2", "e-3", "e-4"]} getHeight={() => anchorHeight} onElement={onEl} />);
		expect(anchorEl!.scrollTop).toBe(360);
	});

	it.each([
		["large", false, "agent"],
		["docked", true, "agent"],
		["cloud", false, "conversation"],
	] as const)("floats the button inside the reserved end room of the %s transcript, so that no text moves", (name, compact, surface) => {
		const { container } = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ agentId: `ag-room-${name}`, runState: "idle" })}
				thread={makeThread({ runState: "idle", entries: [makeEntry("r-1", "user", "Q"), makeEntry("r-2", "assistant", "A")] })}
				connected
				compact={compact}
				surface={surface}
				{...noopThreadHandlers}
			/>,
		);
		const scrollEl = container.querySelector<HTMLDivElement>("[data-agent-stream], [data-conversation-stream]")!;
		const endOf = () => scrollEl.className.split(" ").filter((cls) => /^(p|pb|py)-/.test(cls));
		Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: () => 1200 });
		Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => 400 });
		expect(endOf()).toEqual(["pb-10"]);
		fireEvent.wheel(scrollEl, { deltaY: -120 });
		scrollEl.scrollTop = 300;
		fireEvent.scroll(scrollEl);
		const room = container.querySelector<HTMLElement>("[data-jump-to-bottom]")!.parentElement!;
		// The transcript keeps pb-10 at all times; the chip floats inside the reserved room.
		expect([endOf(), room.className]).toEqual([["pb-10"], expect.stringContaining("absolute")]);
		expect(room.className).not.toContain("shrink-0");
		expect(scrollEl.scrollTop).toBe(300);
	});

	it("useStickyScroll never shows false-positive Jump to bottom on non-scrollable content, settled bottom gestures, or ResizeObserver layout shrink", () => {
		const observedCallbacks: Array<() => void> = [];
		const OrigRO = globalThis.ResizeObserver;
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(cb: ResizeObserverCallback) {
					observedCallbacks.push(() => cb([], this as unknown as ResizeObserver));
				}
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		try {
			const entries = [makeEntry("e-short-1", "user", "Short question"), makeEntry("e-short-2", "assistant", "Short reply")];
			const { container, unmount } = render(
				<AgentThreadView
					node="n1"
					nodeName="mac"
					home={HOME}
					agent={makeAgent({ agentId: "ag-short-scroll", runState: "idle" })}
					thread={makeThread({ runState: "idle", entries })}
					connected
					{...noopThreadHandlers}
				/>,
			);
			const scrollEl = container.querySelector<HTMLDivElement>("[data-agent-stream]")!;
			let mockScrollHeight = 380;
			let mockClientHeight = 400;
			Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: () => mockScrollHeight });
			Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => mockClientHeight });
			scrollEl.scrollTop = 0;

			fireEvent.wheel(scrollEl, { deltaY: -120 });
			for (const key of ["ArrowUp", "PageUp", "Home"]) fireEvent.keyDown(scrollEl, { key });
			fireEvent.touchStart(scrollEl, { touches: [{ clientY: 100 }] });
			fireEvent.touchMove(scrollEl, { touches: [{ clientY: 160 }] });
			fireEvent.touchEnd(scrollEl);
			expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();

			mockScrollHeight = 1200;
			mockClientHeight = 400;
			scrollEl.scrollTop = 790;
			fireEvent.wheel(scrollEl, { deltaY: -8 });
			fireEvent.scroll(scrollEl);
			expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();

			fireEvent.wheel(scrollEl, { deltaY: -160 });
			scrollEl.scrollTop = 260;
			fireEvent.scroll(scrollEl);
			expect(container.querySelector("[data-jump-to-bottom]")).not.toBeNull();

			mockScrollHeight = 390;
			scrollEl.scrollTop = 0;
			act(() => {
				for (const cb of observedCallbacks) cb();
			});
			expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();
			unmount();
		} finally {
			vi.stubGlobal("ResizeObserver", OrigRO);
		}
	});

	it("useStickyScroll follows a clientHeight shrink while pinned (pb-10 tail room stays at the bottom distance) but preserves detached scrollback and never marks viewport resize unread", () => {
		// Capture the ResizeObserver callbacks the hook registers on the scroll
		// element / content, so the test can fire them after mutating the mocked
		// viewport geometry (same pattern as the layout-shrink test above).
		const observedCallbacks: Array<() => void> = [];
		const OrigRO = globalThis.ResizeObserver;
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(cb: ResizeObserverCallback) {
					observedCallbacks.push(() => cb([], this as unknown as ResizeObserver));
				}
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		// Reduced motion makes startFollowLoop snap synchronously to maxScrollTop,
		// so a shrink-follow is observable right after the observer callback.
		const restoreMedia = installMatchMedia((query) => query === "(prefers-reduced-motion: reduce)");
		try {
			// Distinct agentId so no stored scroll offset leaks in from other tests.
			const { container, unmount } = render(
				<AgentThreadView
					node="n1"
					nodeName="mac"
					home={HOME}
					agent={makeAgent({ agentId: "ag-shrink-follow", runState: "idle" })}
					thread={makeThread({ runState: "idle", entries: [makeEntry("s-1", "user", "Q"), makeEntry("s-2", "assistant", "A")] })}
					connected
					{...noopThreadHandlers}
				/>,
			);
			const scrollEl = container.querySelector<HTMLDivElement>("[data-agent-stream]")!;
			const mockScrollHeight = 1200;
			let mockClientHeight = 400;
			Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: () => mockScrollHeight });
			Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => mockClientHeight });
			const distanceFromBottom = () => mockScrollHeight - mockClientHeight - scrollEl.scrollTop;
			const fireResize = () =>
				act(() => {
					for (const cb of observedCallbacks) cb();
				});

			// Pinned at the bottom: scrollTop == maxScrollTop, pb-10 tail room in
			// place, no Jump-to-bottom chip.
			scrollEl.scrollTop = 800; // 1200 - 400
			expect(scrollEl.className).toContain("pb-10");
			expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();
			// Sync the observer baselines to the mocked 400px viewport (the hook
			// captured jsdom's 0px clientHeight at mount).
			fireResize();
			expect(scrollEl.scrollTop).toBe(800);

			// Context tray mounts (~37px): clientHeight shrinks 400 -> 363,
			// scrollHeight unchanged. Pinned mode must follow the new bottom so
			// the last line rests in the pb-10 tail room, not slammed above the
			// composer at the old distance.
			mockClientHeight = 363;
			fireResize();
			expect(scrollEl.scrollTop).toBe(837); // 1200 - 363
			expect(distanceFromBottom()).toBe(0);
			expect(scrollEl.className).toContain("pb-10");
			expect(container.querySelector("[data-jump-to-bottom]")).toBeNull();

			// Detach by scrolling up into scrollback.
			fireEvent.wheel(scrollEl, { deltaY: -120 });
			scrollEl.scrollTop = 300;
			fireEvent.scroll(scrollEl);
			const chip = container.querySelector<HTMLButtonElement>("[data-jump-to-bottom]")!;
			expect(chip).not.toBeNull();
			expect(chip.dataset.jumpUnread).toBe("false");

			// Viewport shrinks again while detached: scrollback position is
			// preserved verbatim and the resize alone never marks unread.
			mockClientHeight = 326;
			fireResize();
			expect(scrollEl.scrollTop).toBe(300);
			expect(container.querySelector<HTMLButtonElement>("[data-jump-to-bottom]")).not.toBeNull();
			expect(container.querySelector<HTMLElement>("[data-jump-to-bottom]")?.dataset.jumpUnread).toBe("false");
			expect(container.querySelector("[data-jump-unread-dot]")).toBeNull();
			unmount();
		} finally {
			restoreMedia();
			vi.stubGlobal("ResizeObserver", OrigRO);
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
			send: (text) => {
				deliveredOutbound.push(JSON.parse(text).n as number);
			},
			close() {},
		};
		let rngFlip = false;
		const controller = new DevLatencyController({ preset: "bursty", hudEnabled: false });
		const wrapped = wrapWebSocketWithLatency(rawSocket, controller, () => ((rngFlip = !rngFlip) ? 0.99 : 0.01));
		wrapped.onmessage = (event) => {
			deliveredInbound.push(JSON.parse(String(event.data)).n as number);
		};

		for (let n = 0; n < 100; n++) {
			wrapped.send(JSON.stringify({ n }));
			rawSocket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ n }) }));
			vi.advanceTimersByTime(5);
		}
		vi.advanceTimersByTime(10_000);

		const expected = Array.from({ length: 100 }, (_, i) => i);
		expect(deliveredOutbound).toEqual(expected);
		expect(deliveredInbound).toEqual(expected);
		expect(controller.getStats()).toMatchObject({ outboundFrames: 100, inboundFrames: 100 });

		const shared = getDevLatencyController();
		shared.setHudEnabled(false);
		const hud = render(<DevLatencyHud />);
		expect(hud.container.querySelector("[data-dev-latency-hud]")).toBeNull();
		act(() => shared.setHudEnabled(true));
		expect(hud.container.querySelector("[data-dev-latency-hud]")).not.toBeNull();
		for (const preset of ["150ms", "300ms", "bursty", "off"] as const) {
			fireEvent.click(hud.container.querySelector(`[data-dev-latency-preset='${preset}']`)!);
			expect(shared.getState().preset).toBe(preset);
		}
		fireEvent.click(hud.container.querySelector("[data-dev-latency-close]")!);
		expect(hud.container.querySelector("[data-dev-latency-hud]")).toBeNull();
	});

	it("clears stale processes in FloatingHighlightsCard and thread.processes when processes_state: [] arrives after a structural event", async () => {
		const agent = makeAgent({ agentId: "ag-proc-1", leafId: "proc-u1" });
		const { fake, client } = await createConnectedClient(agent, [makeEntry("proc-u1", "user", "Run background server")]);
		const { container, unmount } = render(<ThreadHarness client={client} highlightsOpen />);
		await waitFor(() => expect(container.querySelector("[data-entry-id='proc-u1']")).not.toBeNull());

		await sendEv(fake, agent, 1, {
			type: "processes_state",
			agentId: agent.agentId,
			processes: [{ id: "proc-dev", name: "vite dev", status: "running" }],
		});
		await waitFor(() => expect(container.querySelector("[data-highlights-process='proc-dev']")).not.toBeNull());

		await sendEv(fake, agent, 2, {
			type: "entry_appended",
			agentId: agent.agentId,
			entry: makeEntry("proc-a1", "assistant", "Started vite dev.", "proc-u1"),
		});
		await waitFor(() => expect(client.getSnapshot().nodes[0]?.agentThreads?.get(agent.agentId)?.processes).toHaveLength(1));

		await sendEv(fake, agent, 3, { type: "processes_state", agentId: agent.agentId, processes: [] });
		await waitFor(() => expect(container.querySelector("[data-highlights-process='proc-dev']")).toBeNull());
		expect(container.querySelector("[data-highlights-section='processes']")).toBeNull();
		expect(client.getAgentStreamSnapshot("n1", agent.agentId)).toMatchObject({ hasProcesses: true, processes: [] });

		await sendEv(fake, agent, 4, {
			type: "entry_appended",
			agentId: agent.agentId,
			entry: makeEntry("proc-a2", "assistant", "Stopped vite dev.", "proc-a1"),
		});
		await waitFor(() => expect(container.querySelector("[data-entry-id='proc-a2']")).not.toBeNull());
		expect(client.getSnapshot().nodes[0]?.agentThreads?.get(agent.agentId)?.processes).toEqual([]);
		expect(container.querySelector("[data-highlights-process='proc-dev']")).toBeNull();
		await teardown(unmount, client);
	});

	it("useLoadMoreScrollAnchor resets baseline without misfiring prepend adjustment across thread switches", () => {
		let anchorHeight = 400;
		let anchorEl: HTMLDivElement | null = null;
		const onEl = (el: HTMLDivElement | null) => {
			anchorEl = el;
		};
		const view = render(
			<LoadMoreAnchorHarness ids={["eA1", "eA2"]} threadKey="n1:ag-short:sess-A" getHeight={() => anchorHeight} onElement={onEl} />,
		);
		anchorEl!.scrollTop = 20;
		fireEvent.scroll(anchorEl!);

		anchorHeight = 1200;
		const bIds = Array.from({ length: 10 }, (_, i) => `eB${i + 1}`);
		view.rerender(<LoadMoreAnchorHarness ids={bIds} threadKey="n1:ag-long:sess-B" getHeight={() => anchorHeight} onElement={onEl} />);
		expect(anchorEl!.scrollTop).toBe(20);

		anchorEl!.scrollTop = 50;
		fireEvent.scroll(anchorEl!);
		anchorHeight = 1550;
		view.rerender(
			<LoadMoreAnchorHarness ids={["eB0", ...bIds]} threadKey="n1:ag-long:sess-B" getHeight={() => anchorHeight} onElement={onEl} />,
		);
		expect(anchorEl!.scrollTop).toBe(400);
	});

	it("updates compact ContextUsageMeter live from AgentStreamStore with 0 parent re-renders", async () => {
		const agent = makeAgent({
			agentId: "ag-compact-ctx",
			leafId: "c-u1",
			contextUsage: { tokens: 152_000, contextWindow: 200_000, percent: 76 },
		});
		const { fake, client } = await createConnectedClient(agent, [makeEntry("c-u1", "user", "Compact companion prompt")]);
		let parentRenders = 0;
		const { container, unmount } = render(
			<ThreadHarness
				client={client}
				compact
				highlightsOpen={false}
				onParentRender={() => {
					parentRenders += 1;
				}}
			/>,
		);
		await waitFor(() => expect(container.querySelector("[data-hud-collapse]")).not.toBeNull());
		fireEvent.click(container.querySelector("[data-hud-collapse]")!);
		await waitFor(() => expect(container.querySelector("[data-context-usage-meter]")).not.toBeNull());
		await act(() => settle(25));

		expect(container.querySelector("[data-context-usage-meter]")?.textContent).toContain("76%");
		const baseline = parentRenders;
		await fake.send({
			type: "agent.status",
			agent: { ...agent, updatedAt: 1_700_000_005_000, contextUsage: { tokens: 160_000, contextWindow: 200_000, percent: 80 } },
		} as NodeMessage);
		await waitFor(() => expect(container.querySelector("[data-context-usage-meter]")?.textContent).toContain("80%"));
		expect(parentRenders - baseline).toBe(0);
		await teardown(unmount, client);
	});

	it("keeps an expanded live WorklogGroupView open when a later merged entry introduces a handoffKey, and clears all aliases on collapse", async () => {
		const agent = makeAgent({ agentId: "ag-merge-wl", leafId: "wl-e1" });
		const { fake, client } = await createConnectedClient(agent, [
			makeEntry("wl-u1", "user", "Run two tool steps"),
			{
				type: "message",
				id: "wl-e1",
				parentId: "wl-u1",
				timestamp: "2026-12-07T10:00:01.000Z",
				message: { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "README.md" } }] },
			},
		]);
		const { container, unmount } = render(<ThreadHarness client={client} />);
		await waitFor(() => expect(container.querySelector("[data-worklog-group]")).not.toBeNull());

		const worklog = container.querySelector<HTMLElement>("[data-worklog-group]")!;
		expect(worklog.dataset.worklogExpanded).toBe("false");
		fireEvent.click(worklog.querySelector("[data-worklog-summary]")!);
		expect(worklog.dataset.worklogExpanded).toBe("true");

		await sendEv(fake, agent, 1, {
			type: "entry_appended",
			agentId: agent.agentId,
			entry: {
				type: "message",
				id: "wl-tr1",
				parentId: "wl-e1",
				timestamp: "2026-12-07T10:00:02.000Z",
				message: { role: "toolResult", toolCallId: "tc-1", toolName: "read", isError: false, content: [{ type: "text", text: "ok" }] },
			},
		});
		await sendEv(fake, agent, 2, {
			type: "message_update",
			agentId: agent.agentId,
			messageId: "msg-step-2",
			contentIndex: 0,
			kind: "thinking_delta",
			delta: "Planning second tool call.",
		});
		await waitFor(() => expect(container.querySelector("[data-worklog-step='msg-step-2:live-thinking']")).not.toBeNull());
		// Folded into the single active WorklogGroupView — never split into a duplicate second spinning thinking row.
		expect(container.querySelector("[data-thinking-block]")).toBeNull();
		expect(container.querySelector("[data-agent-streaming='msg-step-2']")).toBeNull();
		expect(container.querySelectorAll("[data-worklog-group]").length).toBe(1);
		expect(container.querySelector("[data-worklog-thinking-summary]")?.textContent).toBe("Thinking");

		await sendEv(fake, agent, 3, {
			type: "entry_appended",
			agentId: agent.agentId,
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
		});
		await waitFor(() => expect(container.querySelector("[data-worklog-summary]")?.textContent).toContain("2 tools"));
		expect(client.getAgentStreamSnapshot("n1", agent.agentId).handoffKeys.get("wl-e2")).toBe("msg-step-2");
		const mergedWorklog = container.querySelector<HTMLElement>("[data-worklog-group]")!;
		expect(mergedWorklog.dataset.worklogExpanded).toBe("true");
		fireEvent.click(mergedWorklog.querySelector("[data-worklog-summary]")!);
		expect(mergedWorklog.dataset.worklogExpanded).toBe("false");
		await teardown(unmount, client);
	});

	it("never renders toolcall_delta JSON arguments as streaming assistant prose and shows a compact Preparing indicator instead", async () => {
		const agent = makeAgent({ agentId: "ag-toolcall-stream", leafId: "tc-u1" });
		const { fake, client } = await createConnectedClient(agent, [makeEntry("tc-u1", "user", "Edit schema.rs")]);
		const { container, unmount } = render(<ThreadHarness client={client} />);
		await waitFor(() => expect(container.querySelector("[data-entry-id='tc-u1']")).not.toBeNull());

		await sendEv(fake, agent, 1, {
			type: "message_update",
			agentId: agent.agentId,
			messageId: "msg-tc-1",
			contentIndex: 0,
			kind: "toolcall_start",
			delta: "",
			toolName: "edit",
		});
		await sendEv(fake, agent, 2, {
			type: "message_update",
			agentId: agent.agentId,
			messageId: "msg-tc-1",
			contentIndex: 0,
			kind: "toolcall_delta",
			delta: '{"path":"schema.rs","oldText":"PRAGMA user_version = 1;"}',
		});

		const indicator = await waitFor(() => {
			const el = container.querySelector<HTMLElement>("[data-streaming-toolcall='msg-tc-1']");
			expect(el).not.toBeNull();
			return el!;
		});
		expect(indicator.textContent).toContain("Preparing edit…");
		expect(container.querySelector("[data-agent-streaming='msg-tc-1']")).toBeNull();
		expect(container.textContent).not.toContain("oldText");

		await sendEv(fake, agent, 3, {
			type: "entry_appended",
			agentId: agent.agentId,
			entry: {
				type: "message",
				id: "tc-e1",
				parentId: "tc-u1",
				timestamp: "2026-12-07T10:00:05.000Z",
				message: { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "edit", arguments: { path: "schema.rs" } }] },
			},
		});
		await waitFor(() => expect(container.querySelector("[data-worklog-group]")).not.toBeNull());
		expect(container.querySelector("[data-streaming-toolcall='msg-tc-1']")).toBeNull();
		await teardown(unmount, client);
	});
});
