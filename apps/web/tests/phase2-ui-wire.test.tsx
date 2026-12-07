import { act, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NodeRequestError } from "../src/nodes/channel";
import type { AgentThreadState, NodeView } from "../src/nodes/client";
import type {
	AgentInfo,
	AgentStopTaskResult,
	AgentUIResponse,
	Checkout,
	ConversationTools,
	PendingAgentUIRequest,
	SessionEntryRecord,
} from "../src/nodes/contract";
import {
	buildResolvedApprovalRecord,
	EMPTY_AGENT_MUTATION_META,
	settleApprovalRecord,
	settleApprovalRecordNotFound,
	type AgentMutationMeta,
	type ResolvedApprovalRecord,
} from "../src/nodes/optimistic-ledger";
import { AgentRail, type Inbox, type RailAgent } from "../src/nodes/workspace/AgentRail";
import {
	AgentThreadView,
	ApprovalCard,
	filterUnmatchedOptimisticPrompts,
	type OptimisticUserPrompt,
} from "../src/nodes/workspace/AgentThreadView";
import { ComposerDock } from "../src/nodes/workspace/ComposerDock";
import { ConversationCanvas, ConversationsSidebar } from "../src/nodes/workspace/ConversationsView";
import { DraftThreadView } from "../src/nodes/workspace/DraftThreadView";
import { FloatingHighlightsCard } from "../src/nodes/workspace/FloatingHighlightsCard";
import { HudBezel } from "../src/nodes/workspace/hud/HudBezel";
import { emptyLayout } from "../src/nodes/workspace/inbox";

const HOME = "/Users/tester";

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
	return {
		agentId: "ag-1",
		sessionId: "sess-1",
		rootSessionId: "sess-1",
		cwd: `${HOME}/repo`,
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

function makeThread(overrides: Partial<AgentThreadState> = {}): AgentThreadState {
	return {
		agentId: "ag-1",
		attached: true,
		hydrationState: "hydrated",
		generation: 1,
		sessionId: "sess-1",
		leafId: null,
		entries: [],
		hasMoreBefore: false,
		resync: false,
		runState: "idle",
		streamingMessages: [],
		bashExecutions: [],
		herderRuns: {},
		processes: [],
		loadedEntries: {},
		notices: [],
		resolvedApprovals: [],
		...overrides,
	};
}

function makeEntry(id: string, role: "user" | "assistant", text: string): SessionEntryRecord {
	return {
		id,
		parentId: null,
		type: "message",
		message: { role, content: [{ type: "text", text }] },
	};
}

function makeNodeView(id: string, agents: AgentInfo[]): NodeView {
	return {
		info: { id, name: "mac-studio", online: true, lastSeenAt: Date.now() },
		link: {
			kind: "ready",
			nodeFingerprint: "fp-1",
			welcome: {
				type: "welcome",
				node: id,
				name: "mac-studio",
				host: "mac-studio.local",
				home: HOME,
				version: "0.3.0",
				protocolVersion: 1,
				capabilities: ["agent", "conversation", "files"],
				limits: {
					maxRecordBytes: 1_000_000,
					maxSnapshotBytes: 1_000_000,
					maxReadBytes: 1_000_000,
					maxUploadBytes: 1_000_000,
					maxUploadChunkBytes: 65_536,
				},
			},
		},
		terminals: [],
		agents,
		checkouts: [],
		listed: true,
		epoch: 1,
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("Phase 2B UI Wiring: Persistent 32px ApprovalCard settled row (Locked Decision #2)", () => {
	it("morphs Approve into a persistent 32px settled row, shows >350ms syncing hairline, and stays permanently after ACK at its chronological anchorEntryId", async () => {
		vi.useFakeTimers();

		const diffReq: PendingAgentUIRequest = {
			id: "req-diff-1",
			method: "diff_review",
			title: "Apply edit to status.tsx",
			createdAt: 1_700_000_000_000,
			payload: {
				path: "src/status.tsx",
				tool: "edit",
				before: "old",
				after: "new",
				diff: "@@ -1 +1 @@\n-old\n+new",
			},
		};

		let resolveRpc: (() => void) | undefined;
		const onRespond = vi.fn(
			(_agentId: string, _reqId: string, _resp: AgentUIResponse) =>
				new Promise<void>((res) => {
					resolveRpc = res;
				}),
		);

		const e1 = makeEntry("u-1", "user", "Update status ring");
		const e2 = makeEntry("a-1", "assistant", "Proposing edit now.");

		const { rerender } = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "waiting_approval", pendingRequests: [diffReq] })}
				thread={makeThread({ runState: "waiting_approval", entries: [e1, e2] })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={onRespond}
				onStop={async () => {}}
			/>,
		);

		const cardBefore = document.querySelector<HTMLElement>("[data-agent-approval='req-diff-1']")!;
		expect(cardBefore).not.toBeNull();
		expect(cardBefore.getAttribute("data-approval-phase")).toBe("pending");

		// Type a review note and click Approve.
		const noteInput = cardBefore.querySelector<HTMLInputElement>("[data-diff-review-note]")!;
		fireEvent.change(noteInput, { target: { value: "Looks clean" } });
		fireEvent.click(cardBefore.querySelector("[data-diff-approve]")!);
		expect(onRespond).toHaveBeenCalledWith("ag-1", "req-diff-1", { choice: "approve", note: "Looks clean" });

		// Simulate NodesClient 0ms projection: pendingRequests cleared, in_flight ResolvedApprovalRecord anchored at e2.
		const inFlightRecord = buildResolvedApprovalRecord({
			requestId: diffReq.id,
			request: diffReq,
			response: { choice: "approve", note: "Looks clean" },
			anchorEntryId: "a-1",
		});

		rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "running", pendingRequests: [] })}
				thread={makeThread({ runState: "running", entries: [e1, e2], resolvedApprovals: [inFlightRecord] })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={onRespond}
				onStop={async () => {}}
			/>,
		);

		// Same mounted DOM node morphs into the 32px monochrome settled row at 0ms; syncing cue suppressed < 350ms.
		const cardInFlight = document.querySelector<HTMLElement>("[data-agent-approval='req-diff-1']")!;
		expect(cardInFlight).toBe(cardBefore);
		expect(cardInFlight.getAttribute("data-approval-phase")).toBe("in_flight");
		expect(cardInFlight.querySelector("[data-approval-body-collapse]")?.getAttribute("data-approval-body-collapse")).toBe("collapsed");
		const settledRow = cardInFlight.querySelector<HTMLElement>("[data-approval-settled-row]")!;
		expect(settledRow).not.toBeNull();
		expect(settledRow.getAttribute("data-approval-tone")).toBe("positive");
		expect(settledRow.textContent).toContain("Approved");
		expect(settledRow.textContent).toContain("Apply edit to status.tsx");
		expect(settledRow.textContent).toContain("Looks clean");
		expect(cardInFlight.querySelector("[data-approval-syncing-hairline]")).toBeNull();

		// Past 350ms while still in flight -> subtle 1.5px top hairline sweep + Syncing… appear.
		act(() => {
			vi.advanceTimersByTime(360);
		});
		expect(cardInFlight.querySelector("[data-approval-syncing-hairline]")).not.toBeNull();
		expect(cardInFlight.querySelector("[data-approval-syncing]")?.textContent).toBe("Syncing…");

		// On ACK: transitions to permanent settled phase, new assistant entry appends AFTER the anchored row!
		const settledRecord = settleApprovalRecord(inFlightRecord);
		const e3 = makeEntry("a-2", "assistant", "Applied the edit cleanly.");
		await act(async () => {
			resolveRpc?.();
		});
		rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "idle", pendingRequests: [] })}
				thread={makeThread({ runState: "idle", entries: [e1, e2, e3], resolvedApprovals: [settledRecord] })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={onRespond}
				onStop={async () => {}}
			/>,
		);

		// Allow minHoldMs (300ms) + extra time to confirm hairline clears AND row NEVER auto-collapses out!
		act(() => {
			vi.advanceTimersByTime(1_500);
		});
		const cardSettled = document.querySelector<HTMLElement>("[data-agent-approval='req-diff-1']")!;
		expect(cardSettled).toBe(cardBefore);
		expect(cardSettled.getAttribute("data-approval-phase")).toBe("settled");
		expect(cardSettled.querySelector("[data-approval-syncing-hairline]")).toBeNull();
		expect(cardSettled.querySelector("[data-approval-settled-row]")?.textContent).toContain("Approved");

		// Verify chronological DOM ordering: a-1 -> req-diff-1 -> a-2.
		const stream = document.querySelector("[data-agent-stream]")!;
		const nodes = Array.from(stream.querySelectorAll("[data-entry-id], [data-agent-approval]")).map(
			(el) => el.getAttribute("data-entry-id") ?? el.getAttribute("data-agent-approval"),
		);
		expect(nodes).toEqual(["u-1", "a-1", "req-diff-1", "a-2"]);
	});

	it("preserves typed note & re-expands with rollback nudge on error, and settles calmly on not_found", async () => {
		const diffReq: PendingAgentUIRequest = {
			id: "req-rb-1",
			method: "diff_review",
			title: "Update auth guard",
			createdAt: 1_700_000_000_000,
			payload: { path: "src/auth.ts", before: "", after: "guard()", diff: "+guard()" },
		};

		let rejectRpc: ((err: Error) => void) | undefined;
		const onRespond = vi.fn(
			() =>
				new Promise<void>((_res, rej) => {
					rejectRpc = rej;
				}),
		);

		const e1 = makeEntry("u-1", "user", "Check auth");

		const { rerender } = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "waiting_approval", pendingRequests: [diffReq] })}
				thread={makeThread({ runState: "waiting_approval", entries: [e1] })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={onRespond}
				onStop={async () => {}}
			/>,
		);

		const card = document.querySelector<HTMLElement>("[data-agent-approval='req-rb-1']")!;
		const noteInput = card.querySelector<HTMLInputElement>("[data-diff-review-note]")!;
		fireEvent.change(noteInput, { target: { value: "Keep strict null check" } });
		fireEvent.click(card.querySelector("[data-diff-approve]")!);

		// Optimistic collapse to in_flight.
		const inFlight = buildResolvedApprovalRecord({
			requestId: diffReq.id,
			request: diffReq,
			response: { choice: "approve", note: "Keep strict null check" },
			anchorEntryId: "u-1",
		});
		rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "running", pendingRequests: [] })}
				thread={makeThread({ runState: "running", entries: [e1], resolvedApprovals: [inFlight] })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={onRespond}
				onStop={async () => {}}
			/>,
		);
		expect(card.querySelector("[data-approval-body-collapse]")?.getAttribute("data-approval-body-collapse")).toBe("collapsed");

		// Transient error rollback: removes in_flight record & restores pendingRequests.
		await act(async () => {
			rejectRpc?.(new Error("Relay timeout"));
		});
		rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "waiting_approval", pendingRequests: [diffReq] })}
				thread={makeThread({ runState: "waiting_approval", entries: [e1], resolvedApprovals: [] })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={onRespond}
				onStop={async () => {}}
			/>,
		);

		// Same mounted card smoothly re-expands with typed note intact + rollback nudge + inline red error strip!
		const restoredCard = document.querySelector<HTMLElement>("[data-agent-approval='req-rb-1']")!;
		expect(restoredCard).toBe(card);
		expect(restoredCard.querySelector("[data-approval-body-collapse]")?.getAttribute("data-approval-body-collapse")).toBe("expanded");
		expect(restoredCard.className).toContain("pika-rollback-nudge");
		expect(restoredCard.querySelector<HTMLInputElement>("[data-diff-review-note]")?.value).toBe("Keep strict null check");
		expect(restoredCard.querySelector("[data-approval-error]")?.textContent).toContain("Relay timeout");

		// Now verify `not_found` settles calmly in place to muted "Handled elsewhere" with no red error strip.
		let rejectNotFound: ((err: Error) => void) | undefined;
		const onRespondNotFound = vi.fn(
			() =>
				new Promise<void>((_res, rej) => {
					rejectNotFound = rej;
				}),
		);
		const confirmReq: PendingAgentUIRequest = {
			id: "req-nf-1",
			method: "confirm",
			title: "Run build",
			message: "Run pnpm build?",
			createdAt: 1_700_000_000_000,
		};
		const nfRecord = settleApprovalRecordNotFound(
			buildResolvedApprovalRecord({
				requestId: confirmReq.id,
				request: confirmReq,
				response: { confirmed: true },
				anchorEntryId: null,
			}),
		);
		const { container, rerender: rerenderCard } = render(
			<ApprovalCard agentId="ag-1" request={confirmReq} onRespond={onRespondNotFound} />,
		);
		fireEvent.click(container.querySelector("[data-approval-approve]")!);
		await act(async () => {
			rejectNotFound?.(new NodeRequestError({ code: "not_found", message: "Request already resolved" }));
		});
		rerenderCard(<ApprovalCard agentId="ag-1" resolved={nfRecord} onRespond={onRespondNotFound} />);
		expect(container.querySelector("[data-approval-settled-row]")?.getAttribute("data-approval-tone")).toBe("neutral");
		expect(container.querySelector("[data-approval-decision]")?.textContent).toBe("Handled elsewhere");
		expect(container.querySelector("[data-approval-error]")).toBeNull();
	});
});

describe("Phase 2B UI Wiring: baselineLastEntryId prompt dedup & hydration anti-flash", () => {
	it("anchors optimistic prompts on baselineLastEntryId so upward loadMore prepends never corrupt dedup", () => {
		const e0 = makeEntry("e0", "user", "Run tests");
		const e1 = makeEntry("e1", "assistant", "Earlier output");
		const e2 = makeEntry("e2", "user", "Run tests");
		const e3 = makeEntry("e3", "assistant", "Previous run passed");
		const e4 = makeEntry("e4", "user", "Run tests");

		const prompt: OptimisticUserPrompt = {
			id: "opt-1",
			agentId: "ag-1",
			text: "Run tests",
			imageCount: 0,
			baselineLastEntryId: "e3",
			waking: false,
			settled: true,
		};

		// Before loadMore: entries are [e2, e3] -> prompt still waiting for e4.
		expect(filterUnmatchedOptimisticPrompts([prompt], "ag-1", [e2, e3])).toHaveLength(1);

		// Upward loadMore prepends [e0, e1] -> entries are [e0, e1, e2, e3].
		// Old index-based dedup would have falsely matched e2/e3; baselineLastEntryId keeps opt-1 intact!
		expect(filterUnmatchedOptimisticPrompts([prompt], "ag-1", [e0, e1, e2, e3])).toHaveLength(1);

		// Once persisted e4 appends after e3 -> dedups cleanly!
		expect(filterUnmatchedOptimisticPrompts([prompt], "ag-1", [e0, e1, e2, e3, e4])).toHaveLength(0);
	});

	it("suppresses empty-state flash while thread.hydrationState === 'loading' and shows delayed loading cue only past 200ms", () => {
		vi.useFakeTimers();

		const { rerender } = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "idle" })}
				thread={makeThread({ hydrationState: "loading", entries: [] })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		// 0-200ms quiet window: no empty-state flash, no loading spinner flash.
		expect(document.querySelector("[data-agent-empty]")).toBeNull();
		expect(document.querySelector("[data-agent-attaching]")).toBeNull();

		// Past 200ms while still loading: calm loading indicator appears, still no empty-state flash.
		act(() => {
			vi.advanceTimersByTime(220);
		});
		expect(document.querySelector("[data-agent-empty]")).toBeNull();
		expect(document.querySelector("[data-agent-attaching]")).not.toBeNull();

		// Hydrated with 0 entries: now shows empty-state prompt hint.
		rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "idle" })}
				thread={makeThread({ hydrationState: "hydrated", entries: [] })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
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
		const railAgent: RailAgent = {
			key: railKey,
			node: nodeView,
			agent: codingAgent,
			place: "other:",
		};
		const layout = emptyLayout();
		layout.quiet.push(railKey);
		const now = Date.now();
		const inbox: Inbox = {
			placements: new Map([[railKey, { section: "quiet", since: now - 10_000, changedAt: now - 10_000, stale: false, held: false }]]),
			layout,
			now,
		};

		const railView = render(
			<AgentRail
				nodes={[nodeView]}
				agents={new Map([[railKey, railAgent]])}
				inbox={inbox}
				railNodeOf={() => undefined}
				homeOf={() => HOME}
				onHover={() => {}}
				onAgent={() => {}}
				onNode={() => {}}
				onPlace={() => {}}
				canClosePane={() => false}
				onClosePane={() => {}}
				onKill={() => {}}
				onPrefetchAgent={onPrefetchRail}
			/>,
		);

		const agentRow = railView.container.querySelector<HTMLButtonElement>("[data-agent-row='agent:ag-code-1']")!;
		expect(agentRow).not.toBeNull();

		// Leave before 120ms -> cancelled!
		fireEvent.mouseEnter(agentRow);
		act(() => {
			vi.advanceTimersByTime(70);
		});
		fireEvent.mouseLeave(agentRow);
		act(() => {
			vi.advanceTimersByTime(200);
		});
		expect(onPrefetchRail).not.toHaveBeenCalled();

		// Hover >= 120ms -> fires once!
		fireEvent.mouseEnter(agentRow);
		act(() => {
			vi.advanceTimersByTime(125);
		});
		expect(onPrefetchRail).toHaveBeenCalledTimes(1);
		expect(onPrefetchRail).toHaveBeenCalledWith("n1", "ag-code-1");
		railView.unmount();

		// ConversationsSidebar: same 120ms debounce & cancellation!
		const onPrefetchConv = vi.fn();
		const convSidebar = render(
			<ConversationsSidebar
				nodes={[nodeView]}
				onSelect={() => {}}
				onNewConversation={() => {}}
				onPrefetchAgent={onPrefetchConv}
			/>,
		);

		const convRow = convSidebar.container.querySelector<HTMLButtonElement>("[data-conversation-row='conv-1']")!;
		expect(convRow).not.toBeNull();
		fireEvent.mouseEnter(convRow);
		act(() => {
			vi.advanceTimersByTime(60);
		});
		fireEvent.mouseLeave(convRow);
		act(() => {
			vi.advanceTimersByTime(200);
		});
		expect(onPrefetchConv).not.toHaveBeenCalled();

		fireEvent.focus(convRow);
		act(() => {
			vi.advanceTimersByTime(125);
		});
		expect(onPrefetchConv).toHaveBeenCalledTimes(1);
		expect(onPrefetchConv).toHaveBeenCalledWith("n1", "conv-1");
		convSidebar.unmount();
	});
});

describe("Phase 2B UI Wiring: Instant 0ms slash commands, Compact tactile state, unblocked Conversation tools & StopTask guard", () => {
	it("offers 0ms built-in slash commands in DraftThreadView and ConversationCanvas without waiting for agent.attach", () => {
		const checkouts: Checkout[] = [
			{
				id: "c1",
				kind: "folder",
				name: "pika",
				project: "pika",
				source: "configured",
				path: `${HOME}/pika`,
				worktrees: [],
				settings: {},
			},
		];

		// 1. DraftThreadView without availableCommands prop -> 0ms agent builtins work!
		const draftView = render(
			<DraftThreadView
				nodeId="n1"
				nodeName="mac"
				home={HOME}
				checkouts={checkouts}
				onSubmitDraft={async () => {}}
			/>,
		);
		const draftInput = draftView.container.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		expect(draftInput.placeholder).toContain("/ for commands");
		fireEvent.change(draftInput, { target: { value: "/self", selectionStart: 5 } });
		const draftPopup = document.querySelector("[data-composer-autocomplete='slash']")!;
		expect(draftPopup).not.toBeNull();
		expect(draftPopup.textContent).toContain("/selfdrive");
		fireEvent.keyDown(draftInput, { key: "Tab" });
		expect(draftInput.value).toBe("/selfdrive ");
		draftView.unmount();

		// 2. ConversationCanvas -> 0ms conversation builtins work (and excludes coding-only /herder)!
		const convAgent = makeAgent({ agentId: "conv-1", kind: "conversation", name: "Chat" });
		const nodeView = makeNodeView("n1", [convAgent]);
		const settledApproval: ResolvedApprovalRecord = settleApprovalRecord(
			buildResolvedApprovalRecord({
				requestId: "req-conv-1",
				request: {
					id: "req-conv-1",
					method: "confirm",
					title: "Allow web search",
					message: "Search the web?",
					createdAt: 1_700_000_000_000,
				},
				response: { confirmed: true },
				anchorEntryId: null,
			}),
		);
		const convView = render(
			<ConversationCanvas
				nodes={[nodeView]}
				active={{ key: "n1\nconv-1", node: nodeView, agent: convAgent }}
				thread={makeThread({ agentId: "conv-1", resolvedApprovals: [settledApproval] })}
				onSpawnConversation={async () => {}}
				onUpdateTools={async () => {}}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		// Persistent 32px settled approval row renders inside ConversationCanvas too.
		expect(convView.container.querySelector("[data-agent-approval='req-conv-1'] [data-approval-settled-row]")?.textContent).toContain(
			"Approved",
		);

		const convInput = convView.container.querySelector<HTMLTextAreaElement>("[data-conversation-input]")!;
		fireEvent.change(convInput, { target: { value: "/me", selectionStart: 3 } });
		const convPopup = document.querySelector("[data-conversation-autocomplete='slash']")!;
		expect(convPopup).not.toBeNull();
		expect(convPopup.textContent).toContain("/memory");
		fireEvent.keyDown(convInput, { key: "Enter" });
		expect(convInput.value).toBe("/memory ");

		// Coding-only `/herder` is NOT offered in conversation profile.
		fireEvent.change(convInput, { target: { value: "/herder", selectionStart: 7 } });
		expect(document.querySelector("[data-conversation-autocomplete='slash']")).toBeNull();
		convView.unmount();
	});

	it("allows rapid concurrent Memory + Web toggles in ConversationCanvas without blocking disable lock", () => {
		const convAgent = makeAgent({
			agentId: "conv-tools",
			kind: "conversation",
			conversationTools: { memory: false, web: false, browser: false, mcp: false },
		});
		const nodeView = makeNodeView("n1", [convAgent]);
		const toggled: Array<keyof ConversationTools> = [];
		const onToggleTool = vi.fn(
			(_nodeId: string, _agentId: string, tool: keyof ConversationTools) => {
				toggled.push(tool);
				return new Promise<void>(() => {}); // stays pending in flight
			},
		);

		const { container } = render(
			<ConversationCanvas
				nodes={[nodeView]}
				active={{ key: "n1\nconv-tools", node: nodeView, agent: convAgent }}
				thread={makeThread({ agentId: "conv-tools" })}
				onSpawnConversation={async () => {}}
				onToggleTool={onToggleTool}
				onUpdateTools={async () => {}}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const memBtn = container.querySelector<HTMLButtonElement>("[data-conversation-tool='memory']")!;
		const webBtn = container.querySelector<HTMLButtonElement>("[data-conversation-tool='web']")!;
		fireEvent.click(memBtn);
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
				contextBreakdown: {
					system: 4_000,
					cacheRead: 20_000,
					input: 6_000,
					thinking: 2_000,
					output: 3_000,
					window: 200_000,
				},
				usage: {
					input: 6_000,
					output: 3_000,
					thinking: 2_000,
					cacheRead: 20_000,
					cacheWrite: 1_000,
					totalTokens: 32_000,
					costUsd: 0.08,
					cacheSavedUsd: 0.14,
				},
				toolStats: { totalCalls: 3, totalDurationMs: 220, errorCount: 0, byTool: [], hotspots: [] },
			},
		});
		const nodeView = makeNodeView("n1", [convAgent]);
		const onCommand = vi.fn(async () => {});

		// Empty draft omits the telemetry strip.
		const draftView = render(
			<ConversationCanvas
				nodes={[nodeView]}
				onSpawnConversation={async () => {}}
				onUpdateTools={async () => {}}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		expect(draftView.container.querySelector("[data-hud-bezel]")).toBeNull();
		draftView.unmount();

		// Active conversation renders the full top hairline status strip inside `.surface-composer` with split popovers & Compact.
		const activeView = render(
			<ConversationCanvas
				nodes={[nodeView]}
				active={{ key: "n1\nconv-hud", node: nodeView, agent: convAgent }}
				thread={makeThread({ agentId: "conv-hud" })}
				onSpawnConversation={async () => {}}
				onUpdateTools={async () => {}}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		const composer = activeView.container.querySelector<HTMLElement>("[data-conversation-composer]")!;
		const bezel = composer.querySelector<HTMLElement>("[data-hud-bezel]")!;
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

	it("shows immediate Compacting… tactile state in HudBezel and dedups Compact & FloatingHighlightsCard Stop clicks", () => {
		const onCompact = vi.fn();
		const { container, rerender } = render(
			<HudBezel
				contextUsage={{ tokens: 120_000, contextWindow: 200_000, percent: 60 }}
				onCompact={onCompact}
				compacting={false}
				waterfallOpen={false}
				onToggleWaterfall={() => {}}
				toolStatsOpen={false}
				onToggleToolStats={() => {}}
			/>,
		);

		const compactBtn = container.querySelector<HTMLButtonElement>("[data-hud-compact-btn]")!;
		expect(compactBtn.textContent).toContain("Compact");
		expect(compactBtn.disabled).toBe(false);
		fireEvent.click(compactBtn);
		expect(onCompact).toHaveBeenCalledTimes(1);

		rerender(
			<HudBezel
				contextUsage={{ tokens: 120_000, contextWindow: 200_000, percent: 60 }}
				onCompact={onCompact}
				compacting={true}
				waterfallOpen={false}
				onToggleWaterfall={() => {}}
				toolStatsOpen={false}
				onToggleToolStats={() => {}}
			/>,
		);
		expect(compactBtn.textContent).toContain("Compacting…");
		expect(compactBtn.disabled).toBe(true);
		expect(container.querySelector("[data-hud-context-compacting]")).not.toBeNull();
		fireEvent.click(compactBtn);
		expect(onCompact).toHaveBeenCalledTimes(1);

		// FloatingHighlightsCard double-click Stop guard via mutationMeta.stoppingTasks.
		const onStopTask = vi.fn(() => new Promise<AgentStopTaskResult>(() => {}));
		const meta: AgentMutationMeta = {
			...EMPTY_AGENT_MUTATION_META,
			stoppingTasks: new Map([["council:c-1", 100]]),
		};
		const highlights = render(
			<FloatingHighlightsCard
				open
				onClose={() => {}}
				councils={{ "c-1": { councilId: "c-1", title: "API design", status: "running", advisors: [] } }}
				herderRuns={{ "r-1": { runId: "r-1", title: "Refactor", status: "running", completedSteps: 1, totalSteps: 3 } }}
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

		// Un-guarded Herder stop button locks immediately on first click so double-click sends only 1 RPC.
		const herderStop = highlights.container.querySelector<HTMLButtonElement>("[data-highlights-stop-herder='r-1']")!;
		fireEvent.click(herderStop);
		fireEvent.click(herderStop);
		expect(onStopTask).toHaveBeenCalledTimes(1);
		highlights.unmount();

		// ComposerDock boosts changed files at top on empty `@` query and renders Indexing files… while loading.
		const composerLoading = render(
			<ComposerDock filePaths={[]} filePathsLoading onSubmit={() => {}} />,
		);
		const ta1 = composerLoading.container.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(ta1, { target: { value: "@", selectionStart: 1 } });
		expect(document.querySelector("[data-autocomplete-loading]")?.textContent).toContain("Indexing files…");
		composerLoading.unmount();

		const composerBoost = render(
			<ComposerDock
				filePaths={["src/a.ts", "src/b.ts", "src/modified.ts"]}
				recentFilePaths={["src/modified.ts"]}
				onSubmit={() => {}}
			/>,
		);
		const ta2 = composerBoost.container.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(ta2, { target: { value: "@", selectionStart: 1 } });
		const fileOptions = within(document.querySelector<HTMLElement>("[data-composer-autocomplete='file']")!).getAllByRole("option");
		expect(fileOptions[0]?.getAttribute("data-autocomplete-option")).toBe("src/modified.ts");
		expect(fileOptions[0]?.textContent).toContain("modified");
		composerBoost.unmount();
	});
});
