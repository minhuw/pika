import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentThreadState } from "../src/nodes/client";
import type { AgentInfo } from "../src/nodes/contract";
import { EditorStore } from "../src/nodes/editor";
import type { TerminalSlots } from "../src/nodes/panes/slot-contract";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import {
	ComposerDock,
	HUD_CLICK_AFTER_HOVER_GUARD_MS,
	HUD_HOVER_OPEN_DELAY_MS,
	HUD_POPOVER_LEAVE_CLOSE_DELAY_MS,
	HUD_UPWARD_TRAVEL_GRACE_MS,
} from "../src/nodes/workspace/ComposerDock";
import { FloatingHighlightsCard } from "../src/nodes/workspace/FloatingHighlightsCard";
import { HudTelemetryContext } from "../src/nodes/workspace/hud/HudTelemetryContext";
import type { AgentChatroomSummary, AgentTelemetrySnapshot } from "../src/nodes/workspace/hud/types";
import { addTab, agentTab, createWorkspace } from "../src/nodes/workspace/model";
import type { HarnessModelProvider } from "../src/nodes/workspace/modelPreferences";
import { WorkspaceView, type AgentThreadActions, type WorkspaceActions } from "../src/nodes/workspace/WorkspaceView";

beforeAll(() => {
	Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const PROVIDERS: HarnessModelProvider[] = [
	{
		providerId: "anthropic",
		name: "Anthropic",
		configured: true,
		models: [{ id: "claude-fable-5-2", name: "Claude Fable 5.2", reasoning: true, contextWindow: 1_000_000 }],
	},
	{
		providerId: "openai",
		name: "OpenAI",
		configured: true,
		models: [{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 1_050_000 }],
	},
	{
		providerId: "google",
		name: "Google",
		configured: true,
		models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, contextWindow: 1_000_000 }],
	},
];

const SAMPLE_TELEMETRY: AgentTelemetrySnapshot = {
	tokensPerSec: 84,
	sparkline: [42, 65, 88, 76, 102, 84],
	ttftMs: 620,
	usage: {
		input: 12_100,
		cacheRead: 54_200,
		cacheWrite: 6_300,
		thinking: 6_100,
		output: 3_900,
		totalTokens: 82_600,
		costUsd: 0.56,
		cacheSavedUsd: 0.42,
	},
	contextBreakdown: {
		system: 20_000,
		cacheRead: 54_200,
		input: 12_100,
		thinking: 6_100,
		output: 3_900,
		window: 250_000,
	},
	turns: [
		{
			id: "t-1",
			turnIndex: 1,
			ttftMs: 480,
			thinkingMs: 1400,
			outputMs: 1100,
			toolMs: 400,
			tokensPerSec: 76,
			thinkingTokens: 600,
			outputTokens: 320,
			toolCount: 2,
			costUsd: 0.05,
		},
		{
			id: "t-2",
			turnIndex: 2,
			ttftMs: 620,
			thinkingMs: 3400,
			outputMs: 2100,
			toolMs: 4100,
			tokensPerSec: 84,
			thinkingTokens: 1400,
			outputTokens: 780,
			toolCount: 5,
			costUsd: 0.19,
			detail: "Turn #2  TTFT 0.62s  Thinking 3.4s (1.4k)  Output 2.1s (84 tok/s)  Tools 4.1s  $0.19",
		},
	],
	toolStats: {
		totalCalls: 11,
		errorCount: 1,
		totalDurationMs: 7900,
		byTool: [
			{ name: "Bash", calls: 3, errors: 1, totalMs: 4100 },
			{ name: "Edit", calls: 2, errors: 0, totalMs: 140 },
		],
		hotspots: [
			{ callId: "c-1", name: "Bash", summary: "pnpm test", durationMs: 2200 },
			{ callId: "c-2", name: "Bash", summary: "pnpm lint", durationMs: 1420, isError: true },
		],
	},
	chatrooms: [
		{
			room: "ws-auth",
			unread: 2,
			peerCount: 3,
			lastSender: "node-worker",
			lastPreview: "backoff patch green",
			lastAt: Date.now() - 12_000,
			isRep: true,
		},
		{
			room: "proj-pika",
			unread: 0,
			peerCount: 2,
		},
	],
};

describe("Gaming HUD ComposerDock bezel, breakdown hover cards, and popovers", () => {
	it("renders 34px HUD bezel with sparkline, TTFT, Context Memory Map, Tool Stats, Token/Cost breakdowns, and mutually exclusive popovers", () => {
		const onCompact = vi.fn();

		const { container } = render(
			<ComposerDock
				providers={PROVIDERS}
				provider="anthropic"
				modelId="claude-fable-5-2"
				thinking="high"
				serviceTier="fast"
				telemetry={SAMPLE_TELEMETRY}
				onCompact={onCompact}
				onSelectModel={() => {}}
				onThinkingChange={() => {}}
				onSubmit={() => {}}
			/>,
		);

		// Outer HUD frame must NOT use overflow-hidden so hover Breakdown cards never clip.
		const frame = container.querySelector<HTMLElement>("[data-composer-frame]")!;
		expect(frame.className).not.toContain("overflow-hidden");

		const bezel = container.querySelector<HTMLElement>("[data-hud-bezel]")!;
		expect(bezel).not.toBeNull();
		expect(bezel.textContent).not.toContain("·");

		expect(container.querySelector("[data-hud-tps]")?.textContent).toBe("84");
		expect(container.querySelector("[data-hud-ttft]")?.textContent).toContain("620ms");
		expect(container.querySelector("[data-hud-ctx-pct]")?.textContent).toBe("39%");
		expect(container.querySelector("[data-hud-tool-count]")?.textContent).toBe("11");
		expect(container.querySelector("[data-hud-tool-errors]")?.textContent).toBe("1 err");
		expect(container.querySelector("[data-hud-total-tokens]")?.textContent).toBe("82.6k");
		expect(container.querySelector("[data-hud-cost]")?.textContent).toBe("$0.56");

		// Token & Cost hover breakdown cards contain full breakdown and conditional Cached Write for Claude.
		const tokCard = container.querySelector("[data-hud-token-breakdown]")!;
		expect(tokCard.textContent).toContain("Token Breakdown");
		expect(tokCard.textContent).toContain("Cached Read");
		expect(tokCard.textContent).toContain("Cached Write");
		expect(tokCard.textContent).toContain("75% cached");

		const costCard = container.querySelector("[data-hud-cost-breakdown]")!;
		expect(costCard.textContent).toContain("Cost Breakdown");
		expect(costCard.textContent).toContain("Fast");
		expect(costCard.textContent).toContain("Cache Savings");
		expect(costCard.textContent).toContain("-$0.42");
		expect(costCard.textContent).toContain("Session Total");

		// Context Breakdown hover/pinned card shows category rows, headroom, and dedicated Compact button.
		const ctxBar = container.querySelector<HTMLButtonElement>("[data-hud-context-map]")!;
		const ctxCard = container.querySelector<HTMLElement>("[data-hud-context-breakdown]")!;
		expect(ctxCard.textContent).toContain("Context Breakdown");
		expect(ctxCard.textContent).toContain("System");
		expect(ctxCard.textContent).toContain("Cached Read");
		expect(ctxCard.textContent).toContain("Input");
		expect(ctxCard.textContent).toContain("Thinking");
		expect(ctxCard.textContent).toContain("Output");
		expect(ctxCard.textContent).toContain("96.3k / 250k");
		expect(ctxCard.textContent).toContain("153.7k free");

		// Clicking the context bar pins/unpins the breakdown without accidentally firing Compact.
		expect(ctxBar.getAttribute("aria-expanded")).toBe("false");
		fireEvent.click(ctxBar);
		expect(ctxBar.getAttribute("aria-expanded")).toBe("true");
		expect(onCompact).not.toHaveBeenCalled();

		// Clicking the dedicated Compact button inside Context Breakdown fires onCompact and unpins.
		const compactBtn = container.querySelector<HTMLButtonElement>("[data-hud-compact-btn]")!;
		expect(compactBtn).not.toBeNull();
		expect(compactBtn.textContent).toContain("Compact");
		expect(compactBtn.getAttribute("data-context-usage-meter")).toBe("");
		fireEvent.click(compactBtn);
		expect(onCompact).toHaveBeenCalledTimes(1);
		expect(ctxBar.getAttribute("aria-expanded")).toBe("false");

		// Unified bottom Loadout capsule shows Model, 5-bar Effort, and Full Tier Name ("Fast").
		const capsule = container.querySelector("[data-hud-loadout-capsule]")!;
		expect(capsule.textContent).toContain("Claude Fable 5.2");
		expect(capsule.textContent).toContain("High");
		expect(capsule.querySelector("[data-hud-effort-bars]")?.getAttribute("data-hud-effort-bars")).toBe("3");
		expect(capsule.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Fast");

		// Open Live Turn Waterfall popover and inspect turn on hover.
		fireEvent.click(container.querySelector("[data-hud-wf-trigger]")!);
		const wfPop = container.querySelector("[data-hud-waterfall-popover]")!;
		expect(wfPop).not.toBeNull();
		fireEvent.mouseEnter(wfPop.querySelector("[data-waterfall-row='t-2']")!);
		expect(wfPop.querySelector("[data-waterfall-detail]")?.textContent).toContain("Turn #2");
		expect(wfPop.querySelector("[data-waterfall-detail]")?.textContent).toContain("84 tok/s");

		// Opening Tool Stats closes Waterfall (mutually exclusive).
		fireEvent.click(container.querySelector("[data-hud-tools-trigger]")!);
		expect(container.querySelector("[data-hud-waterfall-popover]")).toBeNull();
		const toolsPop = container.querySelector("[data-hud-tools-popover]")!;
		expect(toolsPop).not.toBeNull();
		expect(toolsPop.querySelector("[data-tool-wall-split]")?.textContent).toContain("Session Wall Time Split");
		expect(toolsPop.querySelector("[data-tool-stat-row='Bash']")?.textContent).toContain("(1 err)");
		expect(toolsPop.querySelector("[data-tool-hotspot='c-2']")?.textContent).toContain("Bash (err)");

		// Escape closes open HUD popover cleanly.
		fireEvent.keyDown(container.querySelector("[data-composer-dock]")!, { key: "Escape" });
		expect(container.querySelector("[data-hud-tools-popover]")).toBeNull();
	});

	it("degrades gracefully on older nodes without telemetry (falls back to legacy contextUsage and clean placeholders)", () => {
		const { container } = render(
			<ComposerDock
				providers={PROVIDERS}
				provider="google"
				modelId="gemini-4-neon"
				contextUsage={{ tokens: 50_000, contextWindow: 200_000, percent: 25 }}
				onSelectModel={() => {}}
				onSubmit={() => {}}
			/>,
		);

		// No fake hardcoded tok/s, TTFT, tokens, or cost!
		expect(container.querySelector("[data-hud-tps]")?.textContent).toBe("—");
		expect(container.querySelector("[data-hud-ttft]")?.textContent).toContain("—");
		expect(container.querySelector("[data-hud-total-tokens]")?.textContent).toBe("—");
		expect(container.querySelector("[data-hud-cost]")?.textContent).toBe("—");
		expect(container.querySelector("[data-hud-ctx-pct]")?.textContent).toBe("25%");

		// Opening Waterfall / Tool Stats without telemetry renders clean empty states.
		fireEvent.click(container.querySelector("[data-hud-wf-trigger]")!);
		expect(container.querySelector("[data-waterfall-empty]")).not.toBeNull();
		fireEvent.click(container.querySelector("[data-hud-tools-trigger]")!);
		expect(container.querySelector("[data-tool-stats-empty]")).not.toBeNull();
	});

	it("supports hover-to-open (90ms), 450ms click-after-hover guard, 560ms upward travel grace, and 240ms leave auto-close", () => {
		vi.useFakeTimers();

		const { container } = render(
			<ComposerDock
				providers={PROVIDERS}
				provider="anthropic"
				modelId="claude-fable-5-2"
				onSelectModel={() => {}}
				onSubmit={() => {}}
			/>,
		);

		const capsule = container.querySelector<HTMLElement>("[data-hud-loadout-capsule]")!;
		const trigger = container.querySelector<HTMLButtonElement>("[data-model-picker-trigger]")!;
		vi.spyOn(capsule, "getBoundingClientRect").mockReturnValue({
			top: 500,
			bottom: 528,
			left: 40,
			right: 360,
			width: 320,
			height: 28,
			x: 40,
			y: 500,
			toJSON: () => {},
		});

		// Hover opens after 90ms intent delay.
		fireEvent.mouseEnter(capsule);
		act(() => {
			vi.advanceTimersByTime(HUD_HOVER_OPEN_DELAY_MS - 10);
		});
		expect(container.querySelector("[data-model-picker-popover]")).toBeNull();
		act(() => {
			vi.advanceTimersByTime(20);
		});
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();

		// Clicking trigger within 450ms click-after-hover guard does NOT accidentally close it!
		act(() => {
			vi.advanceTimersByTime(200);
		});
		fireEvent.click(trigger);
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();

		// Leaving capsule upward gets generous 560ms travel grace; entering popover cancels close.
		fireEvent.mouseLeave(capsule, { clientY: 480 });
		act(() => {
			vi.advanceTimersByTime(HUD_UPWARD_TRAVEL_GRACE_MS - 60);
		});
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();

		const panel = container.querySelector("[data-model-intelligence-panel]")!;
		fireEvent.mouseEnter(panel);
		act(() => {
			vi.advanceTimersByTime(500);
		});
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();

		// Leaving popover auto-closes after 240ms.
		fireEvent.mouseLeave(panel);
		act(() => {
			vi.advanceTimersByTime(HUD_POPOVER_LEAVE_CLOSE_DELAY_MS + 10);
		});
		expect(container.querySelector("[data-model-picker-popover]")).toBeNull();

		// After >450ms post hover-open, clicking trigger toggles closed normally.
		fireEvent.mouseEnter(capsule);
		act(() => {
			vi.advanceTimersByTime(HUD_HOVER_OPEN_DELAY_MS + HUD_CLICK_AFTER_HOVER_GUARD_MS + 50);
		});
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();
		fireEvent.click(trigger);
		expect(container.querySelector("[data-model-picker-popover]")).toBeNull();
	});

	it("anchors the portaled ModelPickerPopover cleanly in compact mode and accepts clicks inside the portal without outside-mousedown dismissal", () => {
		const onSelectModel = vi.fn();

		const { container } = render(
			<ComposerDock
				compact
				providers={PROVIDERS}
				provider="anthropic"
				modelId="claude-fable-5-2"
				onSelectModel={onSelectModel}
				onSubmit={() => {}}
			/>,
		);

		const capsule = container.querySelector<HTMLElement>("[data-hud-loadout-capsule]")!;
		const trigger = container.querySelector<HTMLButtonElement>("[data-model-picker-trigger]")!;
		expect(capsule).not.toBeNull();

		// Open in compact mode -> renders portaled popover outside the composer dock.
		fireEvent.click(trigger);
		const portalPopover = document.querySelector<HTMLElement>("[data-model-picker-popover]")!;
		expect(portalPopover).not.toBeNull();
		expect(container.contains(portalPopover)).toBe(false);

		// Firing mousedown + click inside the portaled popover must NOT close it prematurely!
		const search = portalPopover.querySelector<HTMLInputElement>("[data-model-picker-search]")!;
		fireEvent.mouseDown(search);
		fireEvent.click(search);
		expect(document.querySelector("[data-model-picker-popover]")).not.toBeNull();

		// Clicking a model row inside the portaled popover selects it cleanly and closes.
		const geminiRow = portalPopover.querySelector<HTMLElement>("[data-model-row='google/gemini-4-neon']")!;
		fireEvent.mouseDown(geminiRow);
		fireEvent.click(geminiRow);
		expect(onSelectModel).toHaveBeenCalledWith("google", "gemini-4-neon");
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();
	});
});

describe("FloatingHighlightsCard Chatrooms & WorkspaceView tolerant telemetry pass-through", () => {
	it("renders Chatrooms section above Subagents and Changes with unread badge, last sender/preview, and click handler", () => {
		const onSelectChatroom = vi.fn();
		const chatrooms: AgentChatroomSummary[] = SAMPLE_TELEMETRY.chatrooms!;

		const { container } = render(
			<FloatingHighlightsCard
				open
				onClose={() => {}}
				modeLabel="Interactive"
				runState="running"
				chatrooms={chatrooms}
				onSelectChatroom={onSelectChatroom}
				subagentsTelemetry={{ agents: [{ id: "sub-1", name: "token-auditor", state: "done" }] }}
				changedFiles={[{ path: "src/auth.ts", insertions: 28, deletions: 9 }]}
			/>,
		);

		const card = container.querySelector<HTMLElement>("[data-floating-highlights]")!;
		const headings = [...card.querySelectorAll("h3")].map((h) => h.textContent);
		expect(headings).toEqual(["Overview", "Chatrooms", "Subagents", "Changes"]);
		for (const heading of card.querySelectorAll("h3")) {
			expect(heading.className).not.toContain("uppercase");
		}
		expect(card.textContent).not.toContain("·");

		const activeRoom = card.querySelector<HTMLButtonElement>("[data-highlights-chatroom='ws-auth']")!;
		expect(activeRoom.textContent).toContain("#ws-auth");
		expect(activeRoom.querySelector("[data-chatroom-unread='2']")?.textContent).toBe("2 new");
		expect(activeRoom.querySelector("[data-chatroom-preview]")?.textContent).toContain("@node-worker: backoff patch green");
		expect(activeRoom.textContent).toContain("3 agents, rep: you");

		const peerRoom = card.querySelector<HTMLButtonElement>("[data-highlights-chatroom='proj-pika']")!;
		expect(peerRoom.textContent).toContain("#proj-pika");
		expect(peerRoom.textContent).toContain("2 peers");

		fireEvent.click(activeRoom);
		expect(onSelectChatroom).toHaveBeenCalledWith("ws-auth");
	});

	it("separates UI-sans section headings from reading-font content rows, supports collapsing sections, and caps >4 items behind See all", () => {
		const manyFiles = Array.from({ length: 6 }, (_, i) => ({
			path: `src/file-${i + 1}.ts`,
			insertions: 10 + i,
			deletions: 2 + i,
		}));

		const { container } = render(
			<FloatingHighlightsCard
				open
				onClose={() => {}}
				modeLabel="Interactive"
				runState="idle"
				changedFiles={manyFiles}
			/>,
		);

		const card = container.querySelector<HTMLElement>("[data-floating-highlights]")!;
		const changesSection = card.querySelector<HTMLElement>('[data-highlights-section="changes"]')!;
		const heading = changesSection.querySelector("h3")!;
		expect(heading.className).toContain("font-sans");
		expect(changesSection.textContent).toContain("+75 -27");

		// Capped to 4 preview rows by default, rendered in Google Sans (`font-reading`).
		const initialRows = changesSection.querySelectorAll<HTMLButtonElement>("[data-highlights-file]");
		expect(initialRows).toHaveLength(4);
		expect(initialRows[0]?.innerHTML).toContain("font-reading");

		// Clicking "See all" reveals all 6 files; clicking "Show less" collapses back to 4.
		const seeAllBtn = changesSection.querySelector<HTMLButtonElement>('[data-highlights-see-all="changes"]')!;
		expect(seeAllBtn.textContent).toContain("See all (6)");
		fireEvent.click(seeAllBtn);
		expect(changesSection.querySelectorAll("[data-highlights-file]")).toHaveLength(6);
		expect(seeAllBtn.textContent).toBe("Show less");
		fireEvent.click(seeAllBtn);
		expect(changesSection.querySelectorAll("[data-highlights-file]")).toHaveLength(4);

		// Clicking the section header collapses the section body while keeping the title & count pill visible.
		const toggleBtn = changesSection.querySelector<HTMLButtonElement>('[data-highlights-toggle="changes"]')!;
		expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
		fireEvent.click(toggleBtn);
		expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
		expect(changesSection.querySelectorAll("[data-highlights-file]")).toHaveLength(0);
	});

	it("threads optional telemetry, serviceTier, and chatrooms through WorkspaceView into ComposerDock and FloatingHighlightsCard", () => {
		const onSelectChatroom = vi.fn();
		const onChangeServiceTier = vi.fn();

		let ws = createWorkspace("g1");
		ws = addTab(ws, agentTab("ag-hud-1"));

		const agentWithTelemetry = {
			agentId: "ag-hud-1",
			sessionId: "sess-1",
			rootSessionId: "sess-1",
			name: "HUD Agent",
			cwd: "/home/me/pika",
			runState: "idle",
			archived: false,
			pinned: false,
			generation: 1,
			leafId: null,
			pendingRequests: [],
			provider: "anthropic",
			model: "claude-fable-5-2",
			thinking: "high",
			createdAt: 1_700_000_000_000,
			serviceTier: "fast",
			telemetry: SAMPLE_TELEMETRY,
		} as unknown as AgentInfo;

		const slots: TerminalSlots = {
			attach: () => {},
			resizeEnd: () => {},
			command: () => false,
			offersFit: () => false,
		};
		const actions: WorkspaceActions = {
			activate: vi.fn(),
			focusGroup: vi.fn(),
			close: vi.fn(),
			closeOthers: vi.fn(),
			setPinned: vi.fn(),
			move: vi.fn(),
			split: vi.fn(),
			setRatio: vi.fn(),
			setPanes: vi.fn(),
			focusPane: vi.fn(),
			splitPane: vi.fn(),
			closePane: vi.fn(),
			newTerminal: vi.fn(),
			promote: vi.fn(),
			resizeEnd: vi.fn(),
		};
		const agentActions: AgentThreadActions = {
			attach: vi.fn(),
			detach: vi.fn(),
			command: vi.fn(async () => {}),
			respond: vi.fn(async () => {}),
			stop: vi.fn(async () => {}),
		};

		const { container } = render(
			<WorkspaceView
				node="n1"
				nodeName="mac"
				home="/home/me"
				ws={ws}
				modelProviders={PROVIDERS}
				highlightsOpen
				onSelectChatroom={onSelectChatroom}
				onChangeServiceTier={onChangeServiceTier}
				terminals={new Map()}
				agents={new Map([["ag-hud-1", agentWithTelemetry]])}
				agentThreads={new Map()}
				agentConnected
				agentActions={agentActions}
				editors={new EditorStore()}
				editorSnapshot={{ tabs: [] }}
				editorKeys={[]}
				slots={slots}
				theme="dark"
				diffInline={false}
				onDiffInline={() => {}}
				actions={actions}
				onLayout={() => {}}
			/>,
		);

		// HUD bezel automatically lights up from AgentInfo.telemetry!
		expect(container.querySelector("[data-hud-tps]")?.textContent).toBe("84");
		expect(container.querySelector("[data-hud-total-tokens]")?.textContent).toBe("82.6k");
		expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Fast");

		// Highlights panel automatically surfaces telemetry.chatrooms!
		const roomBtn = container.querySelector<HTMLButtonElement>("[data-highlights-chatroom='ws-auth']")!;
		expect(roomBtn).not.toBeNull();
		fireEvent.click(roomBtn);
		expect(onSelectChatroom).toHaveBeenCalledWith("ws-auth");
	});

	it("does not let local optimistic serviceTier shadow subsequent remote/daemon agent.serviceTier updates", () => {
		const onChangeServiceTier = vi.fn();

		let ws = createWorkspace("g1");
		ws = addTab(ws, agentTab("ag-tier-1"));

		const makeAgent = (serviceTier: "standard" | "fast" | "flex") =>
			({
				agentId: "ag-tier-1",
				sessionId: "sess-tier-1",
				rootSessionId: "sess-tier-1",
				name: "Tier Agent",
				cwd: "/home/me/pika",
				runState: "idle",
				archived: false,
				pinned: false,
				generation: 1,
				leafId: null,
				pendingRequests: [],
				provider: "openai",
				model: "gpt-6.2-astra",
				thinking: "high",
				createdAt: 1_700_000_000_000,
				serviceTier,
			}) as unknown as AgentInfo;

		const slots: TerminalSlots = {
			attach: () => {},
			resizeEnd: () => {},
			command: () => false,
			offersFit: () => false,
		};
		const actions: WorkspaceActions = {
			activate: vi.fn(),
			focusGroup: vi.fn(),
			close: vi.fn(),
			closeOthers: vi.fn(),
			setPinned: vi.fn(),
			move: vi.fn(),
			split: vi.fn(),
			setRatio: vi.fn(),
			setPanes: vi.fn(),
			focusPane: vi.fn(),
			splitPane: vi.fn(),
			closePane: vi.fn(),
			newTerminal: vi.fn(),
			promote: vi.fn(),
			resizeEnd: vi.fn(),
		};
		const agentActions: AgentThreadActions = {
			attach: vi.fn(),
			detach: vi.fn(),
			command: vi.fn(async () => {}),
			respond: vi.fn(async () => {}),
			stop: vi.fn(async () => {}),
		};

		const renderView = (serviceTier: "standard" | "fast" | "flex") => (
			<WorkspaceView
				node="n1"
				nodeName="mac"
				home="/home/me"
				ws={ws}
				modelProviders={PROVIDERS}
				onChangeServiceTier={onChangeServiceTier}
				terminals={new Map()}
				agents={new Map([["ag-tier-1", makeAgent(serviceTier)]])}
				agentThreads={new Map()}
				agentConnected
				agentActions={agentActions}
				editors={new EditorStore()}
				editorSnapshot={{ tabs: [] }}
				editorKeys={[]}
				slots={slots}
				theme="dark"
				diffInline={false}
				onDiffInline={() => {}}
				actions={actions}
				onLayout={() => {}}
			/>
		);

		const { container, rerender } = render(renderView("standard"));
		expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Standard");

		// Open Model Picker and switch locally from Standard -> Fast (optimistic UI).
		fireEvent.click(container.querySelector("[data-model-picker-trigger]")!);
		fireEvent.click(container.querySelector("[data-switch-tier='fast']")!);
		expect(onChangeServiceTier).toHaveBeenCalledWith("ag-tier-1", "fast");
		expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Fast");

		// Remote daemon pushes "flex" -> must override optimistic "fast" cleanly!
		rerender(renderView("flex"));
		expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Flex");

		// Switch locally from Flex -> Fast, daemon confirms "fast", then daemon remotely reverts to "standard".
		fireEvent.click(container.querySelector("[data-switch-tier='fast']")!);
		expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Fast");
		rerender(renderView("fast"));
		expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Fast");
		rerender(renderView("standard"));
		expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Standard");
	});

	it("AgentThreadView respects HudTelemetryContext without shadowing with stale agent metadata", () => {
		const onSelectChatroom = vi.fn();
		const onChangeServiceTier = vi.fn();

		const staleAgent: AgentInfo = {
			agentId: "ag-ctx-1",
			sessionId: "sess-ctx-1",
			rootSessionId: "sess-ctx-1",
			name: "Stale Agent",
			cwd: "/home/me/pika",
			runState: "idle",
			archived: false,
			pinned: false,
			generation: 1,
			leafId: null,
			pendingRequests: [],
			provider: "openai",
			model: "gpt-6.2-astra",
			thinking: "high",
			createdAt: 1_700_000_000_000,
			serviceTier: "standard",
			telemetry: {
				tokensPerSec: 12,
				chatrooms: [{ room: "stale-room", unread: 0, peerCount: 1 }],
			},
		};

		const liveTelemetry: AgentTelemetrySnapshot = {
			...SAMPLE_TELEMETRY,
			tokensPerSec: 118,
		};
		const liveChatrooms: AgentChatroomSummary[] = [{ room: "live-ctx-room", unread: 3, peerCount: 4 }];

		const { container } = render(
			<HudTelemetryContext.Provider
				value={{
					telemetry: liveTelemetry,
					serviceTier: "flex",
					onChangeServiceTier,
					chatrooms: liveChatrooms,
					onSelectChatroom,
				}}
			>
				<AgentThreadView
					node="n1"
					nodeName="mac"
					home="/home/me"
					agent={staleAgent}
					connected
					providers={PROVIDERS}
					highlightsOpen
					onAttach={() => {}}
					onDetach={() => {}}
					onCommand={async () => {}}
					onRespond={async () => {}}
					onStop={async () => {}}
				/>
			</HudTelemetryContext.Provider>,
		);

		// Context telemetry, serviceTier, and chatrooms must win over stale `agent` metadata.
		expect(container.querySelector("[data-hud-tps]")?.textContent).toBe("118");
		expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Flex");
		expect(container.querySelector("[data-highlights-chatroom='stale-room']")).toBeNull();

		const roomBtn = container.querySelector<HTMLButtonElement>("[data-highlights-chatroom='live-ctx-room']")!;
		expect(roomBtn).not.toBeNull();
		fireEvent.click(roomBtn);
		expect(onSelectChatroom).toHaveBeenCalledWith("live-ctx-room");

		fireEvent.click(container.querySelector("[data-model-picker-trigger]")!);
		fireEvent.click(container.querySelector("[data-switch-tier='fast']")!);
		expect(onChangeServiceTier).toHaveBeenCalledWith("fast");
	});

	it("WorkspaceView passes live thread telemetry, view chatrooms, callbacks, and rolls back optimistic serviceTier on RPC rejection without shadowing", async () => {
		const onSelectChatroom = vi.fn();
		const onError = vi.fn();
		let rejectTierChange: ((err: Error) => void) | undefined;
		const onChangeServiceTier = vi.fn(
			() =>
				new Promise<void>((_resolve, reject) => {
					rejectTierChange = reject;
				}),
		);

		let ws = createWorkspace("g1");
		ws = addTab(ws, agentTab("ag-shadow-1"));

		const staleAgent: AgentInfo = {
			agentId: "ag-shadow-1",
			sessionId: "sess-shadow-1",
			rootSessionId: "sess-shadow-1",
			name: "Shadow Guard Agent",
			cwd: "/home/me/pika",
			runState: "idle",
			archived: false,
			pinned: false,
			generation: 1,
			leafId: null,
			pendingRequests: [],
			provider: "openai",
			model: "gpt-6.2-astra",
			thinking: "high",
			createdAt: 1_700_000_000_000,
			serviceTier: "standard",
			telemetry: {
				tokensPerSec: 14,
				chatrooms: [{ room: "stale-agent-room", unread: 0, peerCount: 1 }],
			},
		};

		const liveThread = {
			agentId: "ag-shadow-1",
			attached: true,
			generation: 1,
			sessionId: "sess-shadow-1",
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
			telemetry: {
				...SAMPLE_TELEMETRY,
				tokensPerSec: 96,
			},
		} as unknown as AgentThreadState;

		const liveViewChatrooms: AgentChatroomSummary[] = [{ room: "live-ws-room", unread: 5, peerCount: 6 }];

		const slots: TerminalSlots = {
			attach: () => {},
			resizeEnd: () => {},
			command: () => false,
			offersFit: () => false,
		};
		const actions: WorkspaceActions = {
			activate: vi.fn(),
			focusGroup: vi.fn(),
			close: vi.fn(),
			closeOthers: vi.fn(),
			setPinned: vi.fn(),
			move: vi.fn(),
			split: vi.fn(),
			setRatio: vi.fn(),
			setPanes: vi.fn(),
			focusPane: vi.fn(),
			splitPane: vi.fn(),
			closePane: vi.fn(),
			newTerminal: vi.fn(),
			promote: vi.fn(),
			resizeEnd: vi.fn(),
		};
		const agentActions: AgentThreadActions = {
			attach: vi.fn(),
			detach: vi.fn(),
			command: vi.fn(async () => {}),
			respond: vi.fn(async () => {}),
			stop: vi.fn(async () => {}),
			onError,
		};

		const { container } = render(
			<WorkspaceView
				node="n1"
				nodeName="mac"
				home="/home/me"
				ws={ws}
				modelProviders={PROVIDERS}
				highlightsOpen
				chatrooms={liveViewChatrooms}
				onSelectChatroom={onSelectChatroom}
				onChangeServiceTier={onChangeServiceTier}
				terminals={new Map()}
				agents={new Map([["ag-shadow-1", staleAgent]])}
				agentThreads={new Map([["ag-shadow-1", liveThread]])}
				agentConnected
				agentActions={agentActions}
				editors={new EditorStore()}
				editorSnapshot={{ tabs: [] }}
				editorKeys={[]}
				slots={slots}
				theme="dark"
				diffInline={false}
				onDiffInline={() => {}}
				actions={actions}
				onLayout={() => {}}
			/>,
		);

		// Live thread.telemetry and view.chatrooms must NOT be shadowed by stale agent.telemetry.
		expect(container.querySelector("[data-hud-tps]")?.textContent).toBe("96");
		expect(container.querySelector("[data-highlights-chatroom='stale-agent-room']")).toBeNull();
		const roomBtn = container.querySelector<HTMLButtonElement>("[data-highlights-chatroom='live-ws-room']")!;
		expect(roomBtn).not.toBeNull();
		fireEvent.click(roomBtn);
		expect(onSelectChatroom).toHaveBeenCalledWith("live-ws-room");

		// Optimistic tier update must flow through WorkspaceView -> AgentThreadView -> ComposerDock AND roll back on rejection.
		expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Standard");
		fireEvent.click(container.querySelector("[data-model-picker-trigger]")!);
		fireEvent.click(container.querySelector("[data-switch-tier='fast']")!);
		expect(onChangeServiceTier).toHaveBeenCalledWith("ag-shadow-1", "fast");
		expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Fast");

		act(() => {
			rejectTierChange?.(new Error("RPC rejected"));
		});
		await waitFor(() => {
			expect(onError).toHaveBeenCalledTimes(1);
			expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Standard");
		});
	});
});
