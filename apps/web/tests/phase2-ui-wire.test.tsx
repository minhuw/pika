import { act, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NodeRequestError } from "../src/nodes/channel";
import type { AgentThreadState } from "../src/nodes/client";
import type { AgentInfo, AgentStopTaskResult, AgentUIResponse, ConversationTools, PendingAgentUIRequest, SessionEntryRecord } from "../src/nodes/contract";
import {
	buildResolvedApprovalRecord,
	EMPTY_AGENT_MUTATION_META,
	settleApprovalRecord,
	settleApprovalRecordNotFound,
	type AgentMutationMeta,
} from "../src/nodes/optimistic-ledger";
import { AgentRail, type Inbox, type RailAgent } from "../src/nodes/workspace/AgentRail";
import { AgentThreadView, ApprovalCard, filterUnmatchedOptimisticPrompts, type OptimisticUserPrompt } from "../src/nodes/workspace/AgentThreadView";
import { ComposerDock } from "../src/nodes/workspace/ComposerDock";
import { ConversationCanvas, ConversationsSidebar } from "../src/nodes/workspace/ConversationsView";
import { DraftThreadView } from "../src/nodes/workspace/DraftThreadView";
import { FloatingHighlightsCard } from "../src/nodes/workspace/FloatingHighlightsCard";
import { ContextTelemetryTrigger } from "../src/nodes/workspace/hud/HudBezel";
import { emptyLayout } from "../src/nodes/workspace/inbox";
import { folderCheckout } from "./support/checkouts";
import { makeAgent as baseAgent, makeAgentEntry, makeDiffRequest, makeNodeView as baseNodeView, makeThread as baseThread } from "./support/workspace";

const HOME = "/Users/tester";
const makeAgent = (overrides: Partial<AgentInfo> = {}) => baseAgent({ agentId: "ag-1", sessionId: "sess-1", rootSessionId: "sess-1", cwd: `${HOME}/repo`, ...overrides });
const makeThread = (overrides: Partial<AgentThreadState> = {}) => baseThread({ agentId: "ag-1", sessionId: "sess-1", hydrationState: "hydrated", resolvedApprovals: [], ...overrides });
const makeEntry = (id: string, role: "user" | "assistant", text: string): SessionEntryRecord => makeAgentEntry(id, role, text);
const makeNodeView = (id: string, agents: AgentInfo[]) => baseNodeView(id, agents, { name: "mac-studio", home: HOME, capabilities: ["agent", "conversation", "files"] });

const threadEl = (agent: AgentInfo, thread: AgentThreadState, onRespond: (a: string, r: string, resp: AgentUIResponse) => Promise<void> = async () => {}) => (
	<AgentThreadView node="n1" nodeName="mac" home={HOME} agent={agent} thread={thread} connected onAttach={() => {}} onDetach={() => {}} onCommand={async () => {}} onRespond={onRespond} onStop={async () => {}} />
);
const convNoops = { onSpawnConversation: async () => {}, onUpdateTools: async () => {}, onAttach: () => {}, onDetach: () => {}, onCommand: async () => {}, onRespond: async () => {}, onStop: async () => {} };
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

afterEach(() => vi.useRealTimers());

describe("Phase 2B UI Wiring: Persistent 32px ApprovalCard settled row (Locked Decision #2)", () => {
	it("morphs Approve into a persistent 32px settled row, shows >350ms syncing hairline, and stays permanently after ACK at its chronological anchorEntryId", async () => {
		vi.useFakeTimers();
		const diffReq = makeDiffRequest("req-diff-1", { payload: { path: "src/status.tsx", tool: "edit", before: "old", after: "new", diff: "@@ -1 +1 @@\n-old\n+new" } });
		let resolveRpc: (() => void) | undefined;
		const onRespond = vi.fn(() => new Promise<void>((res) => { resolveRpc = res; }));
		const [e1, e2] = [makeEntry("u-1", "user", "Update status ring"), makeEntry("a-1", "assistant", "Proposing edit now.")];

		const { rerender } = render(threadEl(makeAgent({ runState: "waiting_approval", pendingRequests: [diffReq] }), makeThread({ runState: "waiting_approval", entries: [e1, e2] }), onRespond));
		const cardBefore = document.querySelector<HTMLElement>("[data-agent-approval='req-diff-1']")!;
		expect(cardBefore).not.toBeNull();
		expect(cardBefore.getAttribute("data-approval-phase")).toBe("pending");

		fireEvent.change(cardBefore.querySelector<HTMLInputElement>("[data-diff-review-note]")!, { target: { value: "Looks clean" } });
		fireEvent.click(cardBefore.querySelector("[data-diff-approve]")!);
		expect(onRespond).toHaveBeenCalledWith("ag-1", "req-diff-1", { choice: "approve", note: "Looks clean" });

		const inFlightRecord = buildResolvedApprovalRecord({ requestId: diffReq.id, request: diffReq, response: { choice: "approve", note: "Looks clean" }, anchorEntryId: "a-1" });
		rerender(threadEl(makeAgent({ runState: "running", pendingRequests: [] }), makeThread({ runState: "running", entries: [e1, e2], resolvedApprovals: [inFlightRecord] }), onRespond));

		const cardInFlight = document.querySelector<HTMLElement>("[data-agent-approval='req-diff-1']")!;
		expect(cardInFlight).toBe(cardBefore);
		expect(cardInFlight.getAttribute("data-approval-phase")).toBe("in_flight");
		expect(cardInFlight.querySelector("[data-approval-body-collapse]")?.getAttribute("data-approval-body-collapse")).toBe("collapsed");
		const settledRow = cardInFlight.querySelector<HTMLElement>("[data-approval-settled-row]")!;
		expect(settledRow).not.toBeNull();
		expect(settledRow.getAttribute("data-approval-tone")).toBe("positive");
		for (const text of ["Approved", "Apply edit to status.tsx", "Looks clean"]) expect(settledRow.textContent).toContain(text);
		expect(cardInFlight.querySelector("[data-approval-syncing-hairline]")).toBeNull();

		tick(360);
		expect(cardInFlight.querySelector("[data-approval-syncing-hairline]")).not.toBeNull();
		expect(cardInFlight.querySelector("[data-approval-syncing]")?.textContent).toBe("Syncing…");

		const settledRecord = settleApprovalRecord(inFlightRecord);
		const e3 = makeEntry("a-2", "assistant", "Applied the edit cleanly.");
		await act(async () => { resolveRpc?.(); });
		rerender(threadEl(makeAgent({ runState: "idle", pendingRequests: [] }), makeThread({ runState: "idle", entries: [e1, e2, e3], resolvedApprovals: [settledRecord] }), onRespond));

		tick(1_500);
		const cardSettled = document.querySelector<HTMLElement>("[data-agent-approval='req-diff-1']")!;
		expect(cardSettled).toBe(cardBefore);
		expect(cardSettled.getAttribute("data-approval-phase")).toBe("settled");
		expect(cardSettled.querySelector("[data-approval-syncing-hairline]")).toBeNull();
		expect(cardSettled.querySelector("[data-approval-settled-row]")?.textContent).toContain("Approved");

		const nodes = Array.from(document.querySelector("[data-agent-stream]")!.querySelectorAll("[data-entry-id], [data-agent-approval]")).map(
			(el) => el.getAttribute("data-entry-id") ?? el.getAttribute("data-agent-approval"),
		);
		expect(nodes).toEqual(["u-1", "a-1", "req-diff-1", "a-2"]);
	});

	it("preserves typed note & re-expands with rollback nudge on error, and settles calmly on not_found", async () => {
		const diffReq = makeDiffRequest("req-rb-1", { title: "Update auth guard", payload: { path: "src/auth.ts", before: "", after: "guard()", diff: "+guard()" } });
		let rejectRpc: ((err: Error) => void) | undefined;
		const onRespond = vi.fn(() => new Promise<void>((_res, rej) => { rejectRpc = rej; }));
		const e1 = makeEntry("u-1", "user", "Check auth");

		const { rerender } = render(threadEl(makeAgent({ runState: "waiting_approval", pendingRequests: [diffReq] }), makeThread({ runState: "waiting_approval", entries: [e1] }), onRespond));
		const card = document.querySelector<HTMLElement>("[data-agent-approval='req-rb-1']")!;
		fireEvent.change(card.querySelector<HTMLInputElement>("[data-diff-review-note]")!, { target: { value: "Keep strict null check" } });
		fireEvent.click(card.querySelector("[data-diff-approve]")!);

		const inFlight = buildResolvedApprovalRecord({ requestId: diffReq.id, request: diffReq, response: { choice: "approve", note: "Keep strict null check" }, anchorEntryId: "u-1" });
		rerender(threadEl(makeAgent({ runState: "running", pendingRequests: [] }), makeThread({ runState: "running", entries: [e1], resolvedApprovals: [inFlight] }), onRespond));
		expect(card.querySelector("[data-approval-body-collapse]")?.getAttribute("data-approval-body-collapse")).toBe("collapsed");

		await act(async () => { rejectRpc?.(new Error("Relay timeout")); });
		rerender(threadEl(makeAgent({ runState: "waiting_approval", pendingRequests: [diffReq] }), makeThread({ runState: "waiting_approval", entries: [e1], resolvedApprovals: [] }), onRespond));

		const restoredCard = document.querySelector<HTMLElement>("[data-agent-approval='req-rb-1']")!;
		expect(restoredCard).toBe(card);
		expect(restoredCard.querySelector("[data-approval-body-collapse]")?.getAttribute("data-approval-body-collapse")).toBe("expanded");
		expect(restoredCard.className).toContain("pika-rollback-nudge");
		expect(restoredCard.querySelector<HTMLInputElement>("[data-diff-review-note]")?.value).toBe("Keep strict null check");
		expect(restoredCard.querySelector("[data-approval-error]")?.textContent).toContain("Relay timeout");

		let rejectNotFound: ((err: Error) => void) | undefined;
		const onRespondNotFound = vi.fn(() => new Promise<void>((_res, rej) => { rejectNotFound = rej; }));
		const confirmReq: PendingAgentUIRequest = { id: "req-nf-1", method: "confirm", title: "Run build", message: "Run pnpm build?", createdAt: 1_700_000_000_000 };
		const nfRecord = settleApprovalRecordNotFound(buildResolvedApprovalRecord({ requestId: confirmReq.id, request: confirmReq, response: { confirmed: true }, anchorEntryId: null }));
		const { container, rerender: rerenderCard } = render(<ApprovalCard agentId="ag-1" request={confirmReq} onRespond={onRespondNotFound} />);
		fireEvent.click(container.querySelector("[data-approval-approve]")!);
		await act(async () => { rejectNotFound?.(new NodeRequestError({ code: "not_found", message: "Request already resolved" })); });
		rerenderCard(<ApprovalCard agentId="ag-1" resolved={nfRecord} onRespond={onRespondNotFound} />);
		expect(container.querySelector("[data-approval-settled-row]")?.getAttribute("data-approval-tone")).toBe("neutral");
		expect(container.querySelector("[data-approval-decision]")?.textContent).toBe("Handled elsewhere");
		expect(container.querySelector("[data-approval-error]")).toBeNull();
	});
});

describe("Phase 2B UI Wiring: baselineLastEntryId prompt dedup & hydration anti-flash", () => {
	it("anchors optimistic prompts on baselineLastEntryId so upward loadMore prepends never corrupt dedup", () => {
		const [e0, e1, e2, e3, e4] = [
			makeEntry("e0", "user", "Run tests"),
			makeEntry("e1", "assistant", "Earlier output"),
			makeEntry("e2", "user", "Run tests"),
			makeEntry("e3", "assistant", "Previous run passed"),
			makeEntry("e4", "user", "Run tests"),
		];
		const prompt: OptimisticUserPrompt = { id: "opt-1", agentId: "ag-1", text: "Run tests", imageCount: 0, baselineLastEntryId: "e3", waking: false, settled: true };
		expect(filterUnmatchedOptimisticPrompts([prompt], "ag-1", [e2, e3])).toHaveLength(1);
		expect(filterUnmatchedOptimisticPrompts([prompt], "ag-1", [e0, e1, e2, e3])).toHaveLength(1);
		expect(filterUnmatchedOptimisticPrompts([prompt], "ag-1", [e0, e1, e2, e3, e4])).toHaveLength(0);
	});

	it("suppresses empty-state flash while thread.hydrationState === 'loading' and shows delayed loading cue only past 200ms", () => {
		vi.useFakeTimers();
		const { rerender } = render(threadEl(makeAgent({ runState: "idle" }), makeThread({ hydrationState: "loading", entries: [] })));
		expect(document.querySelector("[data-agent-empty]")).toBeNull();
		expect(document.querySelector("[data-agent-attaching]")).toBeNull();

		tick(220);
		expect(document.querySelector("[data-agent-empty]")).toBeNull();
		expect(document.querySelector("[data-agent-attaching]")).not.toBeNull();

		rerender(threadEl(makeAgent({ runState: "idle" }), makeThread({ hydrationState: "hydrated", entries: [] })));
		expect(document.querySelector("[data-agent-empty]")).not.toBeNull();
	});
});

describe("Phase 2B UI Wiring: Hover prefetch 120ms debounce & cancellation", () => {
	it("debounces onPrefetchAgent by 120ms and cancels cleanly on mouseleave in AgentRail and ConversationsSidebar", () => {
		vi.useFakeTimers();
		const onPrefetchRail = vi.fn();
		const codingAgent = makeAgent({ agentId: "ag-code-1", name: "Auth refactor" });
		const convAgent = makeAgent({ agentId: "conv-1", kind: "conversation", name: "Architecture chat" });
		const nodeView = makeNodeView("n1", [codingAgent, convAgent]);

		const railKey = "n1\nagent:ag-code-1";
		const railAgent: RailAgent = { key: railKey, node: nodeView, agent: codingAgent, place: "other:" };
		const layout = emptyLayout();
		layout.quiet.push(railKey);
		const now = Date.now();
		const inbox: Inbox = { placements: new Map([[railKey, { section: "quiet", since: now - 10_000, changedAt: now - 10_000, stale: false, held: false }]]), layout, now };

		const railView = render(
			<AgentRail nodes={[nodeView]} agents={new Map([[railKey, railAgent]])} inbox={inbox} railNodeOf={() => undefined} homeOf={() => HOME} onHover={() => {}} onAgent={() => {}} onNode={() => {}} onPlace={() => {}} canClosePane={() => false} onClosePane={() => {}} onKill={() => {}} onPrefetchAgent={onPrefetchRail} />,
		);
		const agentRow = railView.container.querySelector<HTMLButtonElement>("[data-agent-row='agent:ag-code-1']")!;
		expect(agentRow).not.toBeNull();

		fireEvent.mouseEnter(agentRow);
		tick(70);
		fireEvent.mouseLeave(agentRow);
		tick(200);
		expect(onPrefetchRail).not.toHaveBeenCalled();

		fireEvent.mouseEnter(agentRow);
		tick(125);
		expect(onPrefetchRail).toHaveBeenCalledTimes(1);
		expect(onPrefetchRail).toHaveBeenCalledWith("n1", "ag-code-1");
		railView.unmount();

		const onPrefetchConv = vi.fn();
		const convSidebar = render(<ConversationsSidebar nodes={[nodeView]} onSelect={() => {}} onNewConversation={() => {}} onPrefetchAgent={onPrefetchConv} />);
		const convRow = convSidebar.container.querySelector<HTMLButtonElement>("[data-conversation-row='conv-1']")!;
		expect(convRow).not.toBeNull();
		fireEvent.mouseEnter(convRow);
		tick(60);
		fireEvent.mouseLeave(convRow);
		tick(200);
		expect(onPrefetchConv).not.toHaveBeenCalled();

		fireEvent.focus(convRow);
		tick(125);
		expect(onPrefetchConv).toHaveBeenCalledTimes(1);
		expect(onPrefetchConv).toHaveBeenCalledWith("n1", "conv-1");
		convSidebar.unmount();
	});
});

describe("Phase 2B UI Wiring: Instant 0ms slash commands, Compact tactile state, unblocked Conversation tools & StopTask guard", () => {
	it("offers 0ms built-in slash commands in DraftThreadView and ConversationCanvas without waiting for agent.attach", () => {
		const draftView = render(<DraftThreadView nodeId="n1" nodeName="mac" home={HOME} checkouts={[folderCheckout("c", `${HOME}/pika`, { id: "c1" })]} onSubmitDraft={async () => {}} />);
		const draftInput = draftView.container.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		expect(draftInput.placeholder).toContain("/ for commands");
		fireEvent.change(draftInput, { target: { value: "/herd", selectionStart: 5 } });
		const draftPopup = document.querySelector("[data-composer-autocomplete='slash']")!;
		expect(draftPopup).not.toBeNull();
		expect(draftPopup.textContent).toContain("/herder");
		fireEvent.keyDown(draftInput, { key: "Tab" });
		expect(draftInput.value).toBe("/herder ");
		draftView.unmount();

		const convAgent = makeAgent({ agentId: "conv-1", kind: "conversation", name: "Chat" });
		const nodeView = makeNodeView("n1", [convAgent]);
		const settledApproval = settleApprovalRecord(buildResolvedApprovalRecord({
			requestId: "req-conv-1",
			request: { id: "req-conv-1", method: "confirm", title: "Allow web search", message: "Search the web?", createdAt: 1_700_000_000_000 },
			response: { confirmed: true },
			anchorEntryId: null,
		}));
		const convView = render(
			<ConversationCanvas nodes={[nodeView]} active={{ key: "n1\nconv-1", node: nodeView, agent: convAgent }} thread={makeThread({ agentId: "conv-1", resolvedApprovals: [settledApproval] })} {...convNoops} />,
		);
		expect(convView.container.querySelector("[data-agent-approval='req-conv-1'] [data-approval-settled-row]")?.textContent).toContain("Approved");

		const convInput = convView.container.querySelector<HTMLTextAreaElement>("[data-conversation-input]")!;
		fireEvent.change(convInput, { target: { value: "/me", selectionStart: 3 } });
		const convPopup = document.querySelector("[data-conversation-autocomplete='slash']")!;
		expect(convPopup).not.toBeNull();
		expect(convPopup.textContent).toContain("/memory");
		fireEvent.keyDown(convInput, { key: "Enter" });
		expect(convInput.value).toBe("/memory ");

		fireEvent.change(convInput, { target: { value: "/herder", selectionStart: 7 } });
		expect(document.querySelector("[data-conversation-autocomplete='slash']")).toBeNull();
		convView.unmount();
	});

	it("allows rapid concurrent Memory + Web toggles in ConversationCanvas without blocking disable lock", () => {
		const convAgent = makeAgent({ agentId: "conv-tools", kind: "conversation", conversationTools: { memory: false, web: false, browser: false, mcp: false } });
		const nodeView = makeNodeView("n1", [convAgent]);
		const toggled: Array<keyof ConversationTools> = [];
		const onToggleTool = vi.fn((_n: string, _a: string, tool: keyof ConversationTools) => { toggled.push(tool); return new Promise<void>(() => {}); });

		const { container } = render(
			<ConversationCanvas nodes={[nodeView]} active={{ key: "n1\nconv-tools", node: nodeView, agent: convAgent }} thread={makeThread({ agentId: "conv-tools" })} {...convNoops} onToggleTool={onToggleTool} />,
		);
		const webBtn = container.querySelector<HTMLButtonElement>("[data-conversation-tool='web']")!;
		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-conversation-tool='memory']")!);
		expect(webBtn.disabled).toBe(false);
		fireEvent.click(webBtn);
		expect(toggled).toEqual(["memory", "web"]);
	});

	it("renders the integrated top telemetry status strip on active ConversationCanvas and omits it on empty drafts", () => {
		const convAgent = makeAgent({
			agentId: "conv-hud",
			kind: "conversation",
			provider: "anthropic",
			model: "claude-sonnet-5-5",
			telemetry: {
				tokensPerSec: 92,
				ttftMs: 410,
				sparkline: [60, 78, 92],
				contextBreakdown: { systemPrompt: 4_000, toolDefinitions: 2_000, userMessages: 6_000, assistantText: 7_000, toolCalls: 4_000, toolResults: 10_000, thinking: 2_000, window: 200_000 },
				usage: { input: 6_000, output: 3_000, thinking: 2_000, cacheRead: 20_000, cacheWrite: 1_000, totalTokens: 32_000, costUsd: 0.08, cacheSavedUsd: 0.14 },
				toolStats: { totalCalls: 3, totalDurationMs: 220, errorCount: 0, byTool: [], hotspots: [] },
			} as unknown as AgentInfo["telemetry"],
		});
		const nodeView = makeNodeView("n1", [convAgent]);
		const onCommand = vi.fn(async () => {});

		const draftView = render(<ConversationCanvas nodes={[nodeView]} {...convNoops} onCommand={onCommand} />);
		expect(draftView.container.querySelector("[data-hud-bezel]")).toBeNull();
		draftView.unmount();

		const activeView = render(
			<ConversationCanvas nodes={[nodeView]} active={{ key: "n1\nconv-hud", node: nodeView, agent: convAgent }} thread={makeThread({ agentId: "conv-hud" })} {...convNoops} onCommand={onCommand} />,
		);
		const bezel = activeView.container.querySelector<HTMLElement>("[data-conversation-composer] [data-hud-bezel]")!;
		expect(bezel).not.toBeNull();
		expect(bezel.querySelector("[data-hud-tps]")?.textContent).toBe("92");
		expect(bezel.querySelector("[data-hud-ttft]")?.textContent).toContain("410ms");
		expect(bezel.querySelector("[data-hud-ctx-pct]")?.textContent).toBe("18%");
		expect(bezel.querySelector("[data-hud-tool-count]")?.textContent).toBe("3");
		expect(bezel.querySelector("[data-hud-total-tokens]")?.textContent).toBe("32.0k");
		expect(bezel.querySelector("[data-hud-cost]")?.textContent).toBe("$0.080");

		fireEvent.click(bezel.querySelector("[data-hud-telemetry-trigger]")!);
		fireEvent.click(bezel.querySelector("[data-hud-compact-btn]")!);
		expect(onCommand).toHaveBeenCalledWith("n1", "conv-hud", { type: "compact" });
		activeView.unmount();
	});

	it("shows immediate Compacting… tactile state in ContextTelemetryTrigger and dedups Compact & FloatingHighlightsCard Stop clicks", () => {
		const onCompact = vi.fn();
		const bezelEl = (compacting: boolean) => (
			<ContextTelemetryTrigger contextUsage={{ tokens: 120_000, contextWindow: 200_000, percent: 60 }} onCompact={onCompact} compacting={compacting} activePopover={null} onActivePopoverChange={() => {}} />
		);
		const { container, rerender } = render(bezelEl(false));
		const compactBtn = container.querySelector<HTMLButtonElement>("[data-hud-compact-btn]")!;
		expect(compactBtn.textContent).toContain("Compact");
		expect(compactBtn.disabled).toBe(false);
		fireEvent.click(compactBtn);
		expect(onCompact).toHaveBeenCalledTimes(1);

		rerender(bezelEl(true));
		expect(compactBtn.textContent).toContain("Compacting…");
		expect(compactBtn.disabled).toBe(true);
		expect(container.querySelector("[data-hud-context-compacting]")).not.toBeNull();
		fireEvent.click(compactBtn);
		expect(onCompact).toHaveBeenCalledTimes(1);

		const onStopTask = vi.fn(() => new Promise<AgentStopTaskResult>(() => {}));
		const meta: AgentMutationMeta = { ...EMPTY_AGENT_MUTATION_META, stoppingTasks: new Map([["council:c-1", 100]]) };
		const highlights = render(
			<FloatingHighlightsCard
				open
				onClose={() => {}}
				orchestrationState={{
					version: 1,
					sessionId: "s-1",
					updatedAt: 1,
					swarmActive: false,
					board: { version: 1, sessionId: "s-1", updatedAt: 1, cards: [] },
					workers: [],
					councils: [{ councilId: "c-1", title: "API design", status: "running", running: true, advisors: [] }],
					herderRuns: [{ runId: "r-1", title: "Refactor", status: "running", running: true, launchActive: false, completedSteps: 1, totalSteps: 3, steps: [] }],
				}}
				onStopTask={onStopTask}
				mutationMeta={meta}
				connected
			/>,
		);
		const councilStop = highlights.container.querySelector<HTMLButtonElement>("[data-highlights-stop-council='c-1']")!;
		expect(councilStop.disabled).toBe(true);
		expect(councilStop.getAttribute("data-stop-task-pending")).toBe("true");
		fireEvent.click(councilStop);
		expect(onStopTask).not.toHaveBeenCalled();

		const herderStop = highlights.container.querySelector<HTMLButtonElement>("[data-highlights-stop-herder='r-1']")!;
		fireEvent.click(herderStop);
		fireEvent.click(herderStop);
		expect(onStopTask).toHaveBeenCalledTimes(1);
		highlights.unmount();

		const composerLoading = render(<ComposerDock filePaths={[]} filePathsLoading onSubmit={() => {}} />);
		fireEvent.change(composerLoading.container.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!, { target: { value: "@", selectionStart: 1 } });
		expect(document.querySelector("[data-autocomplete-loading]")?.textContent).toContain("Indexing files…");
		composerLoading.unmount();

		const composerBoost = render(<ComposerDock filePaths={["src/a.ts", "src/b.ts", "src/modified.ts"]} recentFilePaths={["src/modified.ts"]} onSubmit={() => {}} />);
		fireEvent.change(composerBoost.container.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!, { target: { value: "@", selectionStart: 1 } });
		const fileOptions = within(document.querySelector<HTMLElement>("[data-composer-autocomplete='file']")!).getAllByRole("option");
		expect(fileOptions[0]?.getAttribute("data-autocomplete-option")).toBe("src/modified.ts");
		expect(fileOptions[0]?.textContent).toContain("modified");
		composerBoost.unmount();
	});
});
