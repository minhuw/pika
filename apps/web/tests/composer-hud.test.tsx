import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentContextCategory, AgentContextDetailsResult, AgentInfo } from "../src/nodes/contract";
import { EditorStore } from "../src/nodes/editor";
import type { TerminalSlots } from "../src/nodes/panes/slot-contract";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import {
	ComposerDock,
	HUD_CLICK_AFTER_HOVER_GUARD_MS,
	HUD_HOVER_OPEN_DELAY_MS,
	HUD_POPOVER_LEAVE_CLOSE_DELAY_MS,
	HUD_UPWARD_TRAVEL_GRACE_MS,
	isSlashCommandText,
} from "../src/nodes/workspace/ComposerDock";
import { FloatingHighlightsCard } from "../src/nodes/workspace/FloatingHighlightsCard";
import { ContextTelemetryTrigger } from "../src/nodes/workspace/hud/HudBezel";
import { HudTelemetryContext } from "../src/nodes/workspace/hud/HudTelemetryContext";
import type { AgentChatroomSummary, AgentTelemetrySnapshot } from "../src/nodes/workspace/hud/types";
import { cleanModelLabel, ModelPickerPopover } from "../src/nodes/workspace/ModelPickerPopover";
import { addTab, agentTab, createWorkspace, draftTab, splitTab, terminalTab } from "../src/nodes/workspace/model";
import type { HarnessModelProvider } from "../src/nodes/workspace/modelPreferences";
import type { SurfaceContextChip } from "../src/nodes/workspace/surfaceContext";
import { type AgentThreadActions, type WorkspaceActions, WorkspaceView } from "../src/nodes/workspace/WorkspaceView";
import { createDeferred, DEFAULT_HOME, makeAgent, makeThread } from "./support/workspace";

beforeAll(() => {
	Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const noop = () => {};
const asyncNoop = async () => {};
const q = <T extends Element = HTMLElement>(root: ParentNode, sel: string) => root.querySelector<T>(sel)!;
const click = (root: ParentNode, sel: string) => fireEvent.click(q(root, sel));
const txt = (root: ParentNode, sel: string) => root.querySelector(sel)?.textContent;
const attr = (root: ParentNode, sel: string, name: string) => root.querySelector(sel)?.getAttribute(name);
const advance = (ms: number) =>
	act(() => {
		vi.advanceTimersByTime(ms);
	});
const expectContains = (text: string | null | undefined, parts: readonly string[]) => {
	for (const p of parts) expect(text).toContain(p);
};
const expectOpenState = (root: ParentNode, pairs: ReadonlyArray<[string, "true" | "false"]>) => {
	for (const [sel, state] of pairs) {
		if (state === "true") expect(attr(root, sel, "data-open")).toBe("true");
		else expect(root.querySelector(sel)).toBeNull();
	}
};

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
const PINNED_CHIP: SurfaceContextChip = {
	id: "pin-1",
	kind: "browser-pin",
	label: "Pin · button.submit",
	selector: "button.submit",
	dismissible: true,
};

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
		systemPrompt: 12_000,
		toolDefinitions: 8_000,
		userMessages: 10_000,
		assistantText: 12_100,
		toolCalls: 8_200,
		toolResults: 40_000,
		thinking: 6_000,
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
		{ room: "proj-pika", unread: 0, peerCount: 2 },
	],
};

const dockEl = (props: Partial<ComponentProps<typeof ComposerDock>> = {}) => (
	<ComposerDock
		providers={PROVIDERS}
		provider="anthropic"
		modelId="claude-fable-5-2"
		onSelectModel={noop}
		onThinkingChange={noop}
		onSubmit={noop}
		{...props}
	/>
);
const STUB_SLOTS: TerminalSlots = { attach: noop, resizeEnd: noop, command: () => false, offersFit: () => false };
const makeWsActions = (): WorkspaceActions => ({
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
});
const makeAgentActions = (onError?: (err: unknown) => void): AgentThreadActions => ({
	attach: vi.fn(),
	detach: vi.fn(),
	command: vi.fn(asyncNoop),
	respond: vi.fn(asyncNoop),
	stop: vi.fn(asyncNoop),
	...(onError ? { onError } : {}),
});
const hudAgent = (id: string, extra: Partial<AgentInfo> = {}) =>
	makeAgent(id, { cwd: "/home/me/pika", provider: "openai", model: "gpt-6.2-astra", thinking: "high", ...extra });

function workspaceViewEl(
	agentId: string,
	agent: AgentInfo,
	opts: Partial<ComponentProps<typeof WorkspaceView>> & { onError?: (err: unknown) => void } = {},
) {
	const { onError, ...rest } = opts;
	return (
		<WorkspaceView
			node="n1"
			nodeName="mac"
			home={DEFAULT_HOME}
			ws={addTab(createWorkspace("g1"), agentTab(agentId))}
			modelProviders={PROVIDERS}
			terminals={new Map()}
			agents={new Map([[agentId, agent]])}
			agentThreads={new Map()}
			agentConnected
			agentActions={makeAgentActions(onError)}
			editors={new EditorStore()}
			editorSnapshot={{ tabs: [] }}
			editorKeys={[]}
			slots={STUB_SLOTS}
			theme="dark"
			diffInline={false}
			onDiffInline={noop}
			actions={makeWsActions()}
			onLayout={noop}
			{...rest}
		/>
	);
}

describe("Serene Single-Layer ComposerDock, on-demand Telemetry popover, and adaptive ModelPickerPopover", () => {
	it("renders serene single-layer composer at rest without permanent top bezel, and opens rich on-demand Telemetry & Context popover", () => {
		const onCompact = vi.fn();
		const baseProps = {
			thinking: "high" as const,
			serviceTier: "fast" as const,
			telemetry: SAMPLE_TELEMETRY,
			onCompact,
			onChangeServiceTier: vi.fn(),
		};
		const { container, rerender } = render(dockEl(baseProps));

		const frame = q(container, "[data-composer-frame]");
		// The class alone draws the frame: a utility for its edge would win over the edge on focus.
		expect(frame.className.trim()).toBe("surface-composer");
		expect(frame.className).not.toContain("overflow-hidden");
		const bezel = q(container, "[data-hud-bezel]");
		expect(bezel).not.toBeNull();
		expect(frame.contains(bezel)).toBe(true);
		expect(container.querySelector("[data-hud-loadout-capsule]")).toBeNull();
		expect(frame.textContent).not.toContain("·");

		expect(txt(container, "[data-model-picker-trigger]")).toContain("Claude Fable 5.2");
		expect(txt(container, "[data-thinking-picker]")).toContain("High");
		expect(attr(container, "[data-hud-effort-bars]", "data-hud-effort-bars")).toBe("3");
		expect(txt(container, "[data-hud-tier-pill]")).toContain("Fast");
		// Standalone telemetry lives only in the ring popover: no strip numbers at rest.
		expect(container.querySelector("[data-hud-tps]")).toBeNull();
		expect(container.querySelector("[data-hud-ttft]")).toBeNull();
		expect(container.querySelector("[data-hud-wf-trigger]")).toBeNull();

		const telemetryTrigger = q<HTMLButtonElement>(container, "[data-hud-telemetry-trigger]");
		expect(telemetryTrigger).not.toBeNull();
		expect(telemetryTrigger.getAttribute("aria-expanded")).toBe("false");
		expect(txt(telemetryTrigger, "[data-hud-ctx-pct]")).toBe("39%");
		expect(document.querySelector("[data-hud-telemetry-popover]")).toBeNull();

		// Context popover opens portaled without triggering onCompact.
		fireEvent.click(telemetryTrigger);
		expect(telemetryTrigger.getAttribute("aria-expanded")).toBe("true");
		const telemetryPopover = q(document, "[data-hud-telemetry-popover]");
		expect(container.contains(telemetryPopover)).toBe(false);
		expect(telemetryPopover.getAttribute("role")).toBe("dialog");
		expectOpenState(document, [
			["[data-hud-telemetry-popover]", "true"],
			["[data-hud-token-popover]", "false"],
			["[data-hud-cost-popover]", "false"],
		]);
		expect(onCompact).not.toHaveBeenCalled();
		expectContains(q(telemetryPopover, "[data-hud-context-breakdown]").textContent, [
			"Context",
			"System prompt",
			"Tool definitions",
			"User",
			"Assistant",
			"Tool calls",
			"Tool results",
			"Thinking",
			"96.3k / 250k",
			"153.7k free",
		]);

		// Ring has no strip tokens/cost triggers at rest.
		expect(container.querySelector("[data-hud-tokens-trigger]")).toBeNull();
		expect(container.querySelector("[data-hud-cost-trigger]")).toBeNull();

		// Compact inside portaled Context card accepts mouseDown + click, invokes onCompact, and closes; compacting state disables button.
		// (Popover already open from above; clicking the ring again would pin-toggle it shut.)
		const reopenedTelemetry = q(document, "[data-hud-telemetry-popover]");
		expect(reopenedTelemetry.getAttribute("data-open")).toBe("true");
		const compactBtn = q<HTMLButtonElement>(reopenedTelemetry, "[data-hud-compact-btn]");
		expect(compactBtn.textContent).toContain("Compact");
		expect(compactBtn.getAttribute("data-context-usage-meter")).toBe("");
		fireEvent.mouseDown(compactBtn);
		fireEvent.click(compactBtn);
		expect(onCompact).toHaveBeenCalledTimes(1);
		expect(telemetryTrigger.getAttribute("aria-expanded")).toBe("false");
		expect(document.querySelector("[data-hud-telemetry-popover]")).toBeNull();

		rerender(dockEl({ ...baseProps, compacting: true }));
		expect(container.querySelector("[data-hud-telemetry-trigger]")).not.toBeNull();
		// Ring is pinned open through compacting; open it fresh (toggle above closed it).
		click(container, "[data-hud-telemetry-trigger]");
		expect(document.querySelector("[data-hud-context-compacting]")).not.toBeNull();
		expect(q<HTMLButtonElement>(document, "[data-hud-compact-btn]").disabled).toBe(true);
		fireEvent.keyDown(q(container, "[data-composer-dock]"), { key: "Escape" });
		expect(document.querySelector("[data-hud-telemetry-popover]")).toBeNull();
	});

	it("opens the ring details popover on click, pins it, and suppresses hover while ModelPicker is open", () => {
		const { container } = render(dockEl({ thinking: "high", serviceTier: "fast", telemetry: SAMPLE_TELEMETRY, onCompact: noop }));
		const ring = q<HTMLButtonElement>(container, "[data-hud-telemetry-trigger]");
		expect(ring).not.toBeNull();
		expect(container.querySelector("[data-hud-context-ring]")).not.toBeNull();
		fireEvent.click(ring);
		expect(attr(document, "[data-hud-telemetry-popover]", "data-open")).toBe("true");
		fireEvent.click(ring);
		expect(document.querySelector("[data-hud-telemetry-popover]")?.getAttribute("data-open")).not.toBe("true");
		click(container, "[data-model-picker-trigger]");
		expect(document.querySelector("[data-model-picker-popover]")).not.toBeNull();
		fireEvent.mouseEnter(ring);
		expect(document.querySelector("[data-hud-telemetry-popover]")?.getAttribute("data-open")).not.toBe("true");
		expect(document.querySelector("[data-model-picker-popover]")).not.toBeNull();
	});

	it("renders Magpie-style semantic Context Breakdown (System prompt, Tool definitions, User, Assistant, Tool calls, Tool results, Thinking) and hides zero-token tool rows on non-tool chats", () => {
		const semanticTelemetry: AgentTelemetrySnapshot = {
			...SAMPLE_TELEMETRY,
			contextBreakdown: {
				window: 200_000,
				thinking: 4_000,
				systemPrompt: 3_600,
				toolDefinitions: 6_400,
				userMessages: 5_000,
				assistantText: 9_000,
				toolCalls: 4_000,
				toolResults: 68_000,
			},
		};
		const { container, rerender } = render(dockEl({ thinking: "high", telemetry: semanticTelemetry, onCompact: noop }));
		click(container, "[data-hud-telemetry-trigger]");
		const ctxCard = q(document, "[data-hud-context-breakdown]");
		expect(ctxCard.dataset.hudContextMode).toBe("semantic");
		expectContains(ctxCard.textContent, [
			"System prompt",
			"Tool definitions",
			"User",
			"Assistant",
			"Tool calls",
			"Tool results",
			"Thinking",
			"100.0k / 200k",
			"100.0k free",
		]);

		rerender(
			dockEl({
				thinking: "high",
				onCompact: noop,
				telemetry: {
					...SAMPLE_TELEMETRY,
					contextBreakdown: {
						window: 200_000,
						thinking: 1_000,
						systemPrompt: 2_000,
						toolDefinitions: 0,
						userMessages: 3_000,
						assistantText: 4_000,
						toolCalls: 0,
						toolResults: 0,
					},
				},
			}),
		);
		for (const k of ["systemPrompt", "userMessages", "assistantText", "thinking"])
			expect(ctxCard.querySelector(`[data-hud-ctx-row='${k}']`)).not.toBeNull();
		for (const k of ["toolDefinitions", "toolCalls", "toolResults"]) expect(ctxCard.querySelector(`[data-hud-ctx-row='${k}']`)).toBeNull();
	});

	it("cleans messy gateway model names like 'Grok 4.7 @ 500k', renders compact single-column picker for unmatched models, and expands benchmarks only for catalog-matched models", () => {
		expect(cleanModelLabel("Grok 4.7 @ 500k", "gateway/grok-4.7-custom")).toEqual({
			title: "Grok 4.7",
			contextTag: "500k",
			extractedContext: "500k",
		});
		expect(cleanModelLabel("Custom Model (200K)", "gateway/custom-200k")).toEqual({
			title: "Custom Model",
			contextTag: "200k",
			extractedContext: "200k",
		});

		const messyProviders: HarnessModelProvider[] = [
			{
				providerId: "gateway",
				name: "Custom Gateway",
				configured: true,
				models: [
					{ id: "xai-custom-unmatched", name: "Grok 4.7 @ 500k", reasoning: false },
					{ id: "claude-fable-5-2", name: "Claude Fable 5.2", reasoning: true, contextWindow: 1_000_000 },
				],
			},
		];

		const { container } = render(
			dockEl({ providers: messyProviders, provider: "gateway", modelId: "xai-custom-unmatched", serviceTier: "standard" }),
		);
		const trigger = q<HTMLButtonElement>(container, "[data-model-picker-trigger]");
		expect(trigger.textContent).toContain("Grok 4.7");
		expect(trigger.textContent).not.toContain("@ 500k");
		expect(txt(trigger, "[data-model-trigger-context]")).toBe("500k");
		expect(container.textContent).not.toContain("No thinking");
		expect(container.querySelector("[data-hud-tier-pill]")).toBeNull();

		fireEvent.click(trigger);
		const popover = q(document, "[data-model-picker-popover]");
		expect(popover).not.toBeNull();
		expect(attr(popover, "[data-model-intelligence-panel]", "data-picker-layout")).toBe("single");
		expect(popover.querySelector("[data-model-right-pane]")).toBeNull();
		expect(popover.querySelector("[data-model-chart-unavailable]")).toBeNull();

		const grokRow = q(popover, "[data-model-option='gateway/xai-custom-unmatched']");
		expect(grokRow).not.toBeNull();
		expect(grokRow.textContent).toContain("Grok 4.7");
		expect(grokRow.textContent).not.toContain("@ 500k");
		expect(txt(grokRow, "[data-model-context]")).toBe("500k");

		// Catalog-matched model renders 2-pane Intelligence Card + toggleable Benchmarks pane.
		const matchedView = render(
			<ModelPickerPopover providers={messyProviders} provider="gateway" modelId="claude-fable-5-2" onSelect={noop} />,
		);
		click(matchedView.container, "[data-model-picker-trigger]");
		const matchedPopover = [...document.querySelectorAll("[data-model-picker-popover][class*='menu-in']")].at(-1)!;
		expect(attr(matchedPopover, "[data-model-intelligence-panel]", "data-picker-layout")).toBe("split");
		expect(matchedPopover.querySelector("[data-model-right-pane]")).not.toBeNull();
		expect(matchedPopover.querySelector("[data-model-chart-svg]")).not.toBeNull();

		const benchToggle = q<HTMLButtonElement>(matchedPopover, "[data-model-benchmarks-toggle]");
		fireEvent.click(benchToggle);
		expect(attr(matchedPopover, "[data-model-intelligence-panel]", "data-picker-layout")).toBe("single");
		expect(matchedPopover.querySelector("[data-model-right-pane]")).toBeNull();
		fireEvent.click(benchToggle);
		expect(attr(matchedPopover, "[data-model-intelligence-panel]", "data-picker-layout")).toBe("split");
		expect(matchedPopover.querySelector("[data-model-right-pane]")).not.toBeNull();
	});

	it("degrades gracefully on older nodes without telemetry (falls back to legacy contextUsage and clean placeholders)", () => {
		const { container } = render(
			<ComposerDock
				providers={PROVIDERS}
				provider="google"
				modelId="gemini-4-neon"
				contextUsage={{ tokens: 50_000, contextWindow: 200_000, percent: 25 }}
				onSelectModel={noop}
				onSubmit={noop}
			/>,
		);
		expect(container.querySelector("[data-hud-context-ring]")).not.toBeNull();
		expect(txt(container, "[data-hud-ctx-pct]")).toBe("25%");
		expect(container.querySelector("[data-hud-tps]")).toBeNull();
		click(container, "[data-hud-telemetry-trigger]");
		expect(document.querySelector("[data-hud-telemetry-popover]")).not.toBeNull();
	});

	it("supports hover-to-open (90ms), 450ms click-after-hover guard, 560ms upward travel grace, and 240ms leave auto-close", () => {
		vi.useFakeTimers();
		const { container } = render(
			<ComposerDock providers={PROVIDERS} provider="anthropic" modelId="claude-fable-5-2" onSelectModel={noop} onSubmit={noop} />,
		);
		const trigger = q<HTMLButtonElement>(container, "[data-model-picker-trigger]");
		const triggerWrap = trigger.parentElement!;
		vi.spyOn(triggerWrap, "getBoundingClientRect").mockReturnValue({
			top: 500,
			bottom: 528,
			left: 40,
			right: 260,
			width: 220,
			height: 28,
			x: 40,
			y: 500,
			toJSON: noop,
		});

		fireEvent.mouseEnter(triggerWrap);
		advance(HUD_HOVER_OPEN_DELAY_MS - 10);
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();
		advance(20);
		expect(document.querySelector("[data-model-picker-popover]")).not.toBeNull();

		// Within 450ms guard, click keeps popover open; upward leave grants 560ms grace; entering panel cancels close.
		advance(200);
		fireEvent.click(trigger);
		expect(document.querySelector("[data-model-picker-popover]")).not.toBeNull();
		fireEvent.mouseLeave(triggerWrap, { clientY: 480 });
		advance(HUD_UPWARD_TRAVEL_GRACE_MS - 60);
		expect(document.querySelector("[data-model-picker-popover]")).not.toBeNull();

		const panel = q(document, "[data-model-intelligence-panel]");
		fireEvent.mouseEnter(panel);
		advance(500);
		expect(document.querySelector("[data-model-picker-popover]")).not.toBeNull();
		fireEvent.mouseLeave(panel);
		advance(HUD_POPOVER_LEAVE_CLOSE_DELAY_MS + 10);
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();

		// Past 450ms guard, clicking trigger closes normally.
		fireEvent.mouseEnter(triggerWrap);
		advance(HUD_HOVER_OPEN_DELAY_MS + HUD_CLICK_AFTER_HOVER_GUARD_MS + 50);
		expect(document.querySelector("[data-model-picker-popover]")).not.toBeNull();
		fireEvent.click(trigger);
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();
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
				onSubmit={noop}
			/>,
		);
		const trigger = q<HTMLButtonElement>(container, "[data-model-picker-trigger]");
		expect(trigger).not.toBeNull();

		fireEvent.click(trigger);
		const portalPopover = q(document, "[data-model-picker-popover]");
		expect(portalPopover).not.toBeNull();
		expect(container.contains(portalPopover)).toBe(false);

		const search = q<HTMLInputElement>(portalPopover, "[data-model-picker-search]");
		fireEvent.mouseDown(search);
		fireEvent.click(search);
		expect(document.querySelector("[data-model-picker-popover]")).not.toBeNull();

		const geminiRow = q(portalPopover, "[data-model-row='google/gemini-4-neon']");
		fireEvent.mouseDown(geminiRow);
		fireEvent.click(geminiRow);
		expect(onSelectModel).toHaveBeenCalledWith("google", "gemini-4-neon");
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();
	});

	it("ring popover switches speed, tools, tokens, cost and context panels", async () => {
		const { container } = render(<ContextTelemetryTrigger variant="ring" telemetry={SAMPLE_TELEMETRY} onCompact={noop} />);
		const ring = q<HTMLButtonElement>(container, "[data-hud-context-ring]");
		expect(ring).not.toBeNull();
		fireEvent.click(ring);
		await waitFor(() => expect(document.querySelector("[data-hud-telemetry-popover]")).not.toBeNull());
		await waitFor(() => expect(document.querySelector("[data-hud-ring-switcher]")).not.toBeNull());
		const switchTo = async (panel: string) => {
			await waitFor(() => expect(document.querySelector(`[data-hud-ring-panel="${panel}"]`)).not.toBeNull());
			fireEvent.click(document.querySelector<HTMLButtonElement>(`[data-hud-ring-panel="${panel}"]`)!);
		};
		await switchTo("waterfall");
		await waitFor(() => expect(document.querySelector("[data-hud-waterfall-popover]")).not.toBeNull());
		await switchTo("tools");
		await waitFor(() => expect(document.querySelector("[data-hud-tools-popover]")).not.toBeNull());
		expect(document.querySelector("[data-hud-waterfall-popover]")).toBeNull();
		await switchTo("tokens");
		await waitFor(() => expect(document.querySelector("[data-hud-token-popover]")).not.toBeNull());
		await switchTo("cost");
		await waitFor(() => expect(document.querySelector("[data-hud-cost-popover]")).not.toBeNull());
		await switchTo("context");
		await waitFor(() => expect(document.querySelector("[data-hud-telemetry-popover]")).not.toBeNull());
		expect(q(document, "[data-hud-compact-btn]")).not.toBeNull();
	});

	it("handles Base UI Escape and outside-press dismissal on standalone portaled ContextTelemetryTrigger without prematurely closing on hotspot or trigger clicks", () => {
		const onSelectHotspot = vi.fn();
		const { container } = render(
			<div>
				<button type="button" data-outside-target="">
					Outside
				</button>
				<ContextTelemetryTrigger telemetry={SAMPLE_TELEMETRY} onSelectHotspot={onSelectHotspot} />
			</div>,
		);
		const toolsTrigger = q<HTMLButtonElement>(container, "[data-hud-tools-trigger]");
		const outside = q<HTMLButtonElement>(container, "[data-outside-target]");

		fireEvent.click(toolsTrigger);
		const toolsPop = q(document, "[data-hud-tools-popover]");
		expect(toolsPop).not.toBeNull();
		expect(container.contains(toolsPop)).toBe(false);
		expect(toolsPop.getAttribute("role")).toBe("dialog");
		expect(toolsPop.getAttribute("aria-label")).toBe("Tool Execution and Latency");

		// Clicking a hotspot inside the portaled popover works without triggering outside dismissal.
		const hotspot = q<HTMLButtonElement>(toolsPop, "[data-tool-hotspot='c-1']");
		fireEvent.pointerDown(hotspot);
		fireEvent.mouseDown(hotspot);
		fireEvent.click(hotspot);
		expect(onSelectHotspot).toHaveBeenCalledWith("c-1");
		expect(document.querySelector("[data-hud-tools-popover]")).not.toBeNull();

		// Escape dismisses via Base UI.
		fireEvent.keyDown(document, { key: "Escape" });
		expect(document.querySelector("[data-hud-tools-popover]")).toBeNull();

		// Re-open, switch to waterfall via trigger click (strip clicks ignored as outside-press), then outside-press dismisses.
		fireEvent.click(toolsTrigger);
		expect(document.querySelector("[data-hud-tools-popover]")).not.toBeNull();
		const wfTrigger = q<HTMLButtonElement>(container, "[data-hud-wf-trigger]");
		fireEvent.pointerDown(wfTrigger);
		fireEvent.click(wfTrigger);
		expect(document.querySelector("[data-hud-tools-popover]")).toBeNull();
		expect(document.querySelector("[data-hud-waterfall-popover]")).not.toBeNull();

		fireEvent.pointerDown(outside);
		fireEvent.click(outside);
		expect(document.querySelector("[data-hud-waterfall-popover]")).toBeNull();
	});
});

describe("FloatingHighlightsCard Chatrooms & WorkspaceView tolerant telemetry pass-through", () => {
	it("renders Orchestration, Chatrooms, and Changes sections with unread badge, last sender/preview, and click handler", () => {
		const onSelectChatroom = vi.fn();
		const { container } = render(
			<FloatingHighlightsCard
				open
				onClose={noop}
				chatrooms={SAMPLE_TELEMETRY.chatrooms!}
				onSelectChatroom={onSelectChatroom}
				orchestrationState={{
					version: 1,
					sessionId: "s-1",
					updatedAt: 1,
					swarmActive: false,
					board: { version: 1, sessionId: "s-1", updatedAt: 1, cards: [] },
					workers: [{ id: "sub-1", kind: "agent", role: "token-auditor", description: "Audit tokens", status: "done" }],
					herderRuns: [],
					councils: [],
				}}
				changedFiles={[{ path: "src/auth.ts", insertions: 28, deletions: 9 }]}
			/>,
		);
		const card = q(container, "[data-floating-highlights]");
		const h3s = [...card.querySelectorAll("h3")];
		expect(h3s.map((h) => h.textContent)).toEqual(["Orchestration", "Chatrooms", "Changes"]);
		for (const heading of h3s) expect(heading.className).not.toContain("uppercase");
		expect(card.textContent).not.toContain("·");

		const chatroomsToggle = q<HTMLButtonElement>(card, '[data-highlights-toggle="chatrooms"]');
		expect(chatroomsToggle.getAttribute("aria-expanded")).toBe("false");
		expect(txt(card, "[data-chatrooms-header-unread='2']")).toBe("2 new");
		expect(card.querySelector("[data-highlights-chatroom]")).toBeNull();
		fireEvent.click(chatroomsToggle);
		expect(chatroomsToggle.getAttribute("aria-expanded")).toBe("true");

		const activeRoom = q<HTMLButtonElement>(card, "[data-highlights-chatroom='ws-auth']");
		expectContains(activeRoom.textContent, ["ws-auth", "2 new"]);
		expect(activeRoom.textContent).not.toContain("##");
		expect(activeRoom.getAttribute("data-tip")).toContain("#ws-auth");
		expect(activeRoom.getAttribute("data-tip")).toContain("3 agents, rep: you");
		expect(txt(activeRoom, "[data-chatroom-unread='2']")).toBe("2 new");
		expect(txt(activeRoom, "[data-chatroom-preview]")).toContain("@node-worker: backoff patch green");
		const readRoom = q(card, "[data-highlights-chatroom='proj-pika']");
		expectContains(readRoom.textContent, ["proj-pika"]);
		expect(readRoom.textContent).not.toContain("##");
		expect(readRoom.getAttribute("data-tip")).toContain("2 agents");
		expect(q(readRoom, "[data-chatroom-preview]")).toBeNull();

		fireEvent.click(activeRoom);
		expect(onSelectChatroom).toHaveBeenCalledWith("ws-auth");
	});

	it("separates UI-sans section headings from reading-font content rows, supports collapsing sections, and caps >4 items behind See all", () => {
		const manyFiles = Array.from({ length: 6 }, (_, i) => ({ path: `src/file-${i + 1}.ts`, insertions: 10 + i, deletions: 2 + i }));
		const { container } = render(<FloatingHighlightsCard open onClose={noop} changedFiles={manyFiles} />);
		const changesSection = q(q(container, "[data-floating-highlights]"), '[data-highlights-section="changes"]');
		expect(q(changesSection, "h3").className).toContain("font-sans");
		expect(changesSection.textContent).toContain("+75 −27");

		const initialRows = changesSection.querySelectorAll<HTMLButtonElement>("[data-highlights-file]");
		expect(initialRows).toHaveLength(4);
		expect(initialRows[0]?.innerHTML).not.toContain("font-reading");
		expect(initialRows[0]?.innerHTML).toContain("data-file-icon");
		expect(initialRows[0]?.textContent).toContain("+10 −2");
		const perFileStat = initialRows[0]?.querySelector("span:last-child");
		expect(perFileStat?.className).toContain("text-muted");
		expect(perFileStat?.className).not.toContain("text-subtle");
		expect(perFileStat?.className).not.toContain("text-green");

		const seeAllBtn = q<HTMLButtonElement>(changesSection, '[data-highlights-see-all="changes"]');
		expect(seeAllBtn.textContent).toContain("2 more");
		fireEvent.click(seeAllBtn);
		expect(changesSection.querySelectorAll("[data-highlights-file]")).toHaveLength(6);
		expect(seeAllBtn.textContent).toBe("Fewer");
		fireEvent.click(seeAllBtn);
		expect(changesSection.querySelectorAll("[data-highlights-file]")).toHaveLength(4);

		const toggleBtn = q<HTMLButtonElement>(changesSection, '[data-highlights-toggle="changes"]');
		expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
		fireEvent.click(toggleBtn);
		expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
		expect(changesSection.querySelectorAll("[data-highlights-file]")).toHaveLength(0);
	});

	it("shows all 5 changed files without folding and only folds when at least 2 rows would hide", () => {
		const fiveFiles = Array.from({ length: 5 }, (_, i) => ({ path: `src/file-${i + 1}.ts`, insertions: 4, deletions: 1 }));
		const { container } = render(<FloatingHighlightsCard open onClose={noop} changedFiles={fiveFiles} />);
		const changesSection = q(q(container, "[data-floating-highlights]"), '[data-highlights-section="changes"]');
		expect(changesSection.querySelectorAll("[data-highlights-file]")).toHaveLength(5);
		expect(q(changesSection, '[data-highlights-see-all="changes"]')).toBeNull();
	});

	it("uses the Sheet for the Inspector in a split workspace with a draft pane", () => {
		let ws = createWorkspace("g1");
		ws = addTab(ws, terminalTab("t-left", "term:t-left"), { groupId: "g1" });
		ws = addTab(ws, draftTab(DEFAULT_HOME, "draft:1"), { groupId: "g1" });
		ws = splitTab(ws, "draft:1", "g1", "right", "g2");
		const { container } = render(workspaceViewEl("ag-split", hudAgent("ag-split"), { ws, majorMode: "agent", highlightsOpen: true }));
		expect(container.querySelector("[data-group-split]")).not.toBeNull();
		expect(container.querySelector("[data-thread-composer-slot='draft']")).not.toBeNull();
		const sheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]');
		expect(sheet).not.toBeNull();
		expect(sheet?.hasAttribute("data-floating-highlights")).toBe(true);
		expect(sheet?.textContent).toContain("Inspector");
		expect(container.querySelector("aside[data-floating-highlights]")).toBeNull();
	});

	it("threads optional telemetry, serviceTier, and chatrooms through WorkspaceView into ComposerDock and FloatingHighlightsCard", () => {
		const onSelectChatroom = vi.fn();
		const agent = hudAgent("ag-hud-1", {
			name: "HUD Agent",
			provider: "anthropic",
			model: "claude-fable-5-2",
			serviceTier: "fast",
			telemetry: SAMPLE_TELEMETRY as unknown as AgentInfo["telemetry"],
		});
		const { container } = render(
			workspaceViewEl("ag-hud-1", agent, { highlightsOpen: true, onSelectChatroom, onChangeServiceTier: vi.fn() }),
		);
		expect(txt(container, "[data-hud-ctx-pct]")).toBe("39%");
		expect(txt(container, "[data-hud-tier-pill]")).toContain("Fast");
		click(container, '[data-highlights-toggle="chatrooms"]');
		const roomBtn = q<HTMLButtonElement>(container, "[data-highlights-chatroom='ws-auth']");
		expect(roomBtn).not.toBeNull();
		fireEvent.click(roomBtn);
		expect(onSelectChatroom).toHaveBeenCalledWith("ws-auth");
	});

	it("does not let local optimistic serviceTier shadow subsequent remote/daemon agent.serviceTier updates", () => {
		const onChangeServiceTier = vi.fn();
		const renderView = (serviceTier: "standard" | "fast" | "flex") =>
			workspaceViewEl("ag-tier-1", hudAgent("ag-tier-1", { name: "Tier Agent", serviceTier }), { onChangeServiceTier });

		const { container, rerender } = render(renderView("standard"));
		expect(container.querySelector("[data-hud-tier-pill]")).toBeNull();
		click(container, "[data-model-picker-trigger]");
		click(document, "[data-switch-tier='fast']");
		expect(onChangeServiceTier).toHaveBeenCalledWith("ag-tier-1", "fast");

		rerender(renderView("fast"));
		expect(txt(container, "[data-hud-tier-pill]")).toContain("Fast");
		rerender(renderView("flex"));
		expect(txt(container, "[data-hud-tier-pill]")).toContain("Flex");
		rerender(renderView("standard"));
		expect(container.querySelector("[data-hud-tier-pill]")).toBeNull();
	});

	it("AgentThreadView respects HudTelemetryContext without shadowing with stale agent metadata", () => {
		const onSelectChatroom = vi.fn();
		const onChangeServiceTier = vi.fn();
		const staleAgent = hudAgent("ag-ctx-1", {
			name: "Stale Agent",
			serviceTier: "standard",
			telemetry: { tokensPerSec: 12, chatrooms: [{ room: "stale-room", unread: 0, peerCount: 1 }] },
		});
		const liveChatrooms: AgentChatroomSummary[] = [{ room: "live-ctx-room", unread: 3, peerCount: 4 }];

		const { container } = render(
			<HudTelemetryContext.Provider
				value={{
					telemetry: { ...SAMPLE_TELEMETRY, tokensPerSec: 118 },
					serviceTier: "flex",
					onChangeServiceTier,
					chatrooms: liveChatrooms,
					onSelectChatroom,
				}}
			>
				<AgentThreadView
					node="n1"
					nodeName="mac"
					home={DEFAULT_HOME}
					agent={staleAgent}
					connected
					providers={PROVIDERS}
					highlightsOpen
					onAttach={noop}
					onDetach={noop}
					onCommand={asyncNoop}
					onRespond={asyncNoop}
					onStop={asyncNoop}
				/>
			</HudTelemetryContext.Provider>,
		);

		expect(txt(container, "[data-hud-ctx-pct]")).toBe("39%");
		expect(txt(container, "[data-hud-tier-pill]")).toContain("Flex");
		click(container, '[data-highlights-toggle="chatrooms"]');
		expect(container.querySelector("[data-highlights-chatroom='stale-room']")).toBeNull();
		const roomBtn = q<HTMLButtonElement>(container, "[data-highlights-chatroom='live-ctx-room']");
		expect(roomBtn).not.toBeNull();
		fireEvent.click(roomBtn);
		expect(onSelectChatroom).toHaveBeenCalledWith("live-ctx-room");
		click(container, "[data-model-picker-trigger]");
		click(document, "[data-switch-tier='fast']");
		expect(onChangeServiceTier).toHaveBeenCalledWith("fast");
	});

	it("WorkspaceView passes agent telemetry, view chatrooms, callbacks, and forwards serviceTier RPC rejection without shadowing", async () => {
		const onSelectChatroom = vi.fn();
		const onError = vi.fn();
		const tierDeferred = createDeferred<void>();
		const onChangeServiceTier = vi.fn(() => tierDeferred.promise);
		const liveAgent = hudAgent("ag-shadow-1", {
			name: "Shadow Guard Agent",
			serviceTier: "standard",
			telemetry: {
				...SAMPLE_TELEMETRY,
				tokensPerSec: 96,
				chatrooms: [{ room: "stale-agent-room", unread: 0, peerCount: 1 }],
			} as unknown as AgentInfo["telemetry"],
		});

		const { container } = render(
			workspaceViewEl("ag-shadow-1", liveAgent, {
				highlightsOpen: true,
				chatrooms: [{ room: "live-ws-room", unread: 5, peerCount: 6 }],
				onSelectChatroom,
				onChangeServiceTier,
				onError,
				agentThreads: new Map([["ag-shadow-1", makeThread({ agentId: "ag-shadow-1" })]]),
			}),
		);

		expect(txt(container, "[data-hud-ctx-pct]")).toBe("39%");
		click(container, '[data-highlights-toggle="chatrooms"]');
		expect(container.querySelector("[data-highlights-chatroom='stale-agent-room']")).toBeNull();
		const roomBtn = q<HTMLButtonElement>(container, "[data-highlights-chatroom='live-ws-room']");
		expect(roomBtn).not.toBeNull();
		fireEvent.click(roomBtn);
		expect(onSelectChatroom).toHaveBeenCalledWith("live-ws-room");

		expect(container.querySelector("[data-hud-tier-pill]")).toBeNull();
		click(container, "[data-model-picker-trigger]");
		click(document, "[data-switch-tier='fast']");
		expect(onChangeServiceTier).toHaveBeenCalledWith("ag-shadow-1", "fast");

		act(() => {
			tierDeferred.reject(new Error("RPC rejected"));
		});
		await waitFor(() => {
			expect(onError).toHaveBeenCalledTimes(1);
			expect(container.querySelector("[data-hud-tier-pill]")).toBeNull();
		});
	});

	it("opens ContextDetailsDialog on clicked HUD Context category, supports tab switching, tool search, and older-daemon local fallback", async () => {
		const readContextDetails = vi.fn(async (_agentId: string, category: AgentContextCategory): Promise<AgentContextDetailsResult> => {
			const base = {
				agentId: "ag-ctx-inspect",
				sessionId: "sess-ctx-inspect",
				source: "live" as const,
				category,
				provider: "anthropic",
				model: "claude-fable-5-2",
				window: 250_000,
				breakdown: SAMPLE_TELEMETRY.contextBreakdown!,
			};
			if (category === "systemPrompt") {
				return {
					...base,
					systemPrompt: {
						text: "# Identity\nYou are **Pika**.\n\n<docs>\nPi documentation:\n- Main documentation: /repo/README.md\n- Additional docs: /repo/docs\n</docs>",
						chars: 132,
						tokens: 12_000,
						sections: [
							{ title: "preamble", text: "# Identity\nYou are **Pika**.", tokens: 4_000 },
							{
								title: "docs",
								text: "<docs>\nPi documentation:\n- Main documentation: /repo/README.md\n- Additional docs: /repo/docs\n</docs>",
								tokens: 8_000,
							},
						],
					},
				};
			}
			if (category === "toolDefinitions") {
				return {
					...base,
					toolDefinitions: {
						count: 2,
						tokens: 8_000,
						tools: [
							{
								name: "read_file",
								description: "Read file contents from workspace",
								parameters: {
									type: "object",
									properties: { path: { type: "string", description: "Absolute file path" } },
									required: ["path"],
								},
								tokens: 3_000,
							},
							{
								name: "run_bash",
								description: "Execute shell command",
								parameters: {
									type: "object",
									properties: { command: { type: "string", description: "Shell command" } },
									required: ["command"],
								},
								tokens: 5_000,
							},
						],
					},
				};
			}
			return {
				...base,
				items: {
					category,
					totalCount: 1,
					tokens: 40_000,
					entries: [
						{
							index: 1,
							role: "toolResult",
							toolName: "read_file",
							toolCallId: "tc-9",
							text: "README contents",
							chars: 15,
							tokens: 40_000,
							pairedText: '{\n  "path": "README.md"\n}',
							pairedChars: 25,
							pairedTokens: 16,
						},
					],
				},
			};
		});

		const agent = hudAgent("ag-ctx-inspect", { telemetry: SAMPLE_TELEMETRY });
		const { container } = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={DEFAULT_HOME}
				agent={agent}
				connected
				providers={PROVIDERS}
				telemetry={SAMPLE_TELEMETRY}
				onAttach={noop}
				onDetach={noop}
				onReadContextDetails={readContextDetails}
				onCommand={asyncNoop}
				onRespond={asyncNoop}
				onStop={asyncNoop}
			/>,
		);

		// Open Context popover and click "System prompt" row -> closes popover & opens ContextDetailsDialog on System prompt.
		click(container, "[data-hud-telemetry-trigger]");
		const sysRow = q<HTMLButtonElement>(document, "[data-hud-ctx-row='systemPrompt']");
		expect(sysRow.tagName).toBe("BUTTON");
		fireEvent.click(sysRow);

		await waitFor(() => {
			expect(document.querySelector("[data-context-details-dialog]")).not.toBeNull();
			expect(readContextDetails).toHaveBeenCalledWith("ag-ctx-inspect", "systemPrompt");
			expect(txt(document, "[data-ctx-body='systemPrompt']")).toContain("You are Pika.");
			// Renders Markdown formatting inside sections via the shared `<Markdown>` viewer.
			expect(document.querySelector("[data-ctx-body='systemPrompt'] .prose-pika strong")?.textContent).toBe("Pika");
			// Unwraps outer `<docs>...</docs>` XML wrapper so bullet lists render as real `<ul><li>` instead of a flat HTML block.
			const docsSection = document.querySelector("[data-ctx-sys-section='docs']");
			expect(docsSection?.querySelectorAll("ul li").length).toBe(2);
			expect(docsSection?.textContent).not.toContain("<docs>");
		});
		expect(document.querySelector("[data-hud-telemetry-popover]")).toBeNull();

		// Switching System prompt view to full Markdown & Raw works cleanly.
		click(document, "[data-ctx-sys-view='markdown']");
		expect(document.querySelector("[data-ctx-body='systemPrompt'] .prose-pika h1")?.textContent).toBe("Identity");
		expect(document.querySelectorAll("[data-ctx-body='systemPrompt'] .prose-pika ul li").length).toBe(2);
		click(document, "[data-ctx-sys-view='raw']");
		expect(document.querySelector("[data-ctx-body='systemPrompt'] pre")?.textContent).toContain("<docs>");

		// Switch to Tool definitions tab -> sorted largest first ("run_bash" before "read_file"), expandable parameters & searchable.
		click(document, "[data-ctx-tab='toolDefinitions']");
		await waitFor(() => {
			expect(readContextDetails).toHaveBeenCalledWith("ag-ctx-inspect", "toolDefinitions");
			expect(document.querySelector("[data-ctx-tool-card='run_bash']")).not.toBeNull();
			expect(document.querySelector("[data-ctx-tool-card='read_file']")).not.toBeNull();
		});
		fireEvent.change(q<HTMLInputElement>(document, "[data-ctx-search]"), { target: { value: "read_file" } });
		expect(document.querySelector("[data-ctx-tool-card='read_file']")).not.toBeNull();
		expect(document.querySelector("[data-ctx-tool-card='run_bash']")).toBeNull();
		// Expand read_file card -> shows structured parameter "path" marked required.
		click(document, "[data-ctx-tool-card='read_file'] [data-slot='pressable']");
		expect(txt(document, "[data-ctx-tool-card='read_file']")).toContain("Absolute file path");
		expect(txt(document, "[data-ctx-tool-card='read_file']")).toContain("required");
		expect(document.querySelector("[data-ctx-tool-card='read_file'] [class*='yellow']")).toBeNull();

		// Switching back to cached System prompt does not trigger a duplicate RPC fetch.
		click(document, "[data-ctx-tab='systemPrompt']");
		expect(readContextDetails).toHaveBeenCalledTimes(2);

		// Tool results tab pairs Call arguments + Tool response together in one card.
		click(document, "[data-ctx-tab='toolResults']");
		await waitFor(() => {
			expect(readContextDetails).toHaveBeenCalledWith("ag-ctx-inspect", "toolResults");
			expect(txt(document, "[data-ctx-tool-call-part]")).toContain("README.md");
			expect(txt(document, "[data-ctx-tool-result-part]")).toContain("README contents");
		});

		// Fallback test: when an older daemon returns `unsupported`, reconstructs from thread entries gracefully.
		cleanup();
		const unsupportedRpc = vi.fn(async () => {
			const err = new Error("unknown request type: agent.context_details") as Error & { code?: string };
			err.code = "unsupported";
			throw err;
		});
		const fallbackThread = makeThread({
			agentId: "ag-legacy-node",
			entries: [
				{
					id: "e-snap",
					type: "custom",
					parentId: null,
					customType: "pi-extensions.context-snapshot",
					data: {
						sections: { preamble: "Legacy snapshot system prompt" },
						tools: [{ name: "legacy_tool", description: "From snapshot" }],
					},
				},
			],
		});
		const legacyAgent = hudAgent("ag-legacy-node", { telemetry: SAMPLE_TELEMETRY });
		const legacyRender = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={DEFAULT_HOME}
				agent={legacyAgent}
				thread={fallbackThread}
				connected
				providers={PROVIDERS}
				telemetry={SAMPLE_TELEMETRY}
				onAttach={noop}
				onDetach={noop}
				onReadContextDetails={unsupportedRpc}
				onCommand={asyncNoop}
				onRespond={asyncNoop}
				onStop={asyncNoop}
			/>,
		);
		click(legacyRender.container, "[data-hud-telemetry-trigger]");
		fireEvent.click(q<HTMLButtonElement>(document, "[data-hud-ctx-row='systemPrompt']"));
		await waitFor(() => {
			expect(txt(document, "[data-ctx-body='systemPrompt']")).toContain("Legacy snapshot system prompt");
		});
	});
});

describe("serene compact footer, slash-command bypass, and recessed tray", () => {
	it("recognizes only supported slash commands, never absolute paths", () => {
		const commands = [{ name: "compact" }, { name: "language" }, { name: "/swarm" }];
		expect(isSlashCommandText("/compact", commands)).toBe(true);
		expect(isSlashCommandText("  /language English", commands)).toBe(true);
		expect(isSlashCommandText("/swarm on", commands)).toBe(true);
		expect(isSlashCommandText("/Users/me/notes.txt please read", commands)).toBe(false);
		expect(isSlashCommandText("/unknown", commands)).toBe(false);
		expect(isSlashCommandText("please /compact", commands)).toBe(false);
	});

	it("sends /compact and /language intact with chips attached, and the chips ride the next normal message", async () => {
		const onSubmit = vi.fn(async (_payload: { message: string }) => {});
		const onConsumeSurfaceChips = vi.fn();
		const chips = [PINNED_CHIP];
		const { container, rerender } = render(
			<ComposerDock
				compact
				providers={PROVIDERS}
				provider="anthropic"
				modelId="claude-fable-5-2"
				onSelectModel={noop}
				onThinkingChange={noop}
				surfaceChips={chips}
				onConsumeSurfaceChips={onConsumeSurfaceChips}
				onSubmit={onSubmit}
			/>,
		);
		const textarea = q<HTMLTextAreaElement>(container, "[data-composer-textarea]")!;

		fireEvent.change(textarea, { target: { value: "/compact" } });
		fireEvent.keyDown(textarea, { key: "Enter" });
		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
		expect(onSubmit.mock.calls[0]![0].message).toBe("/compact");
		expect(onConsumeSurfaceChips).not.toHaveBeenCalled();
		expect(container.querySelector("[data-surface-chip='pin-1']")).not.toBeNull();

		rerender(
			<ComposerDock
				compact
				providers={PROVIDERS}
				provider="anthropic"
				modelId="claude-fable-5-2"
				onSelectModel={noop}
				onThinkingChange={noop}
				surfaceChips={chips}
				onConsumeSurfaceChips={onConsumeSurfaceChips}
				onSubmit={onSubmit}
			/>,
		);
		fireEvent.change(textarea, { target: { value: "/language English" } });
		fireEvent.keyDown(textarea, { key: "Enter" });
		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
		expect(onSubmit.mock.calls[1]![0].message).toBe("/language English");
		expect(onConsumeSurfaceChips).not.toHaveBeenCalled();

		rerender(
			<ComposerDock
				compact
				providers={PROVIDERS}
				provider="anthropic"
				modelId="claude-fable-5-2"
				onSelectModel={noop}
				onThinkingChange={noop}
				surfaceChips={chips}
				onConsumeSurfaceChips={onConsumeSurfaceChips}
				onSubmit={onSubmit}
			/>,
		);
		fireEvent.change(textarea, { target: { value: "Explain the pin" } });
		fireEvent.keyDown(textarea, { key: "Enter" });
		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(3));
		const normal = onSubmit.mock.calls[2]![0].message as string;
		expect(normal).toContain("<workspace_context>");
		expect(normal).toContain("Explain the pin");
		expect(onConsumeSurfaceChips).toHaveBeenCalledTimes(1);
	});

	it("hides the compact language picker at the default and while running, and shows it when switched", () => {
		const base = {
			compact: true,
			providers: PROVIDERS,
			provider: "anthropic",
			modelId: "claude-fable-5-2",
			onSelectModel: noop,
			onThinkingChange: noop,
			onSubmit: noop,
			onChangeResponseLanguage: noop,
		};
		const { container, rerender } = render(
			<ComposerDock {...base} responseLanguage="简体中文" sessionDefaultLanguage="简体中文" sessionLanguagePinned />,
		);
		// Pinned at its default: one slash away (`/language`), hidden in the resting compact row.
		expect(container.querySelector("[data-language-picker]")).toBeNull();

		rerender(<ComposerDock {...base} responseLanguage="English" sessionDefaultLanguage="简体中文" sessionLanguagePinned />);
		expect(container.querySelector("[data-language-picker]")).not.toBeNull();

		rerender(<ComposerDock {...base} responseLanguage="English" sessionDefaultLanguage="简体中文" sessionLanguagePinned running />);
		expect(container.querySelector("[data-language-picker]")).toBeNull();

		rerender(<ComposerDock {...base} responseLanguage="English" running={false} />);
		expect(container.querySelector("[data-language-picker]")).not.toBeNull();
	});

	it("hides the compact context ring below 75% and tones it amber/red at 75/90, without moving Stop", () => {
		const { container, rerender } = render(
			dockEl({ compact: true, contextUsage: { tokens: 100_000, contextWindow: 200_000, percent: 50 }, running: true }),
		);
		expect(container.querySelector("[data-context-usage-meter]")).toBeNull();
		expect(container.querySelector("[data-composer-stop]")).not.toBeNull();

		rerender(dockEl({ compact: true, contextUsage: { tokens: 150_000, contextWindow: 200_000, percent: 75 }, running: true }));
		const ring75 = q(container, "[data-context-usage-meter]")!;
		expect(ring75.className).toContain("text-yellow");
		expect(container.querySelector("[data-composer-stop]")).not.toBeNull();

		rerender(dockEl({ compact: true, contextUsage: { tokens: 180_000, contextWindow: 200_000, percent: 90 }, running: true }));
		expect(q(container, "[data-context-usage-meter]").className).toContain("text-red");

		rerender(
			dockEl({ compact: true, contextUsage: { tokens: 20_000, contextWindow: 200_000, percent: 10 }, compacting: true, running: true }),
		);
		expect(container.querySelector("[data-context-usage-meter]")).not.toBeNull();
	});

	it("speaks model and effort in one calm compact voice, hides effort without a model, and voices Select model", () => {
		const { container, rerender } = render(dockEl({ compact: true, thinking: "high" }));
		const modelTitle = q<HTMLElement>(q<HTMLButtonElement>(container, "[data-model-picker-trigger]")!, "span");
		expect(modelTitle.className).toContain("text-meta");
		expect(modelTitle.className).toContain("font-medium");
		expect(modelTitle.className).toContain("text-muted");
		const effort = q(container, "[data-thinking-picker]")!;
		expect(effort.className).toContain("text-meta");
		expect(effort.className).toContain("font-medium");
		expect(effort.className).toContain("text-muted");
		// Effort bars stay hidden above 308px in compact too (`showChevron` path).
		expect(effort.querySelector("[data-hud-effort-bars]")?.className).toContain("@max-[308px]:inline-flex");

		rerender(
			<ComposerDock compact provider="anthropic" modelId="" onSelectModel={noop} onThinkingChange={noop} thinking="high" onSubmit={noop} />,
		);
		expect(container.querySelector("[data-thinking-picker]")).toBeNull();
		const trigger = q<HTMLButtonElement>(container, "[data-model-picker-trigger]")!;
		expect(trigger.textContent).toContain("Select model");
		expect(trigger.className).toContain("text-ink");
		expect(trigger.className).toContain("font-medium");
	});

	it("renders borderless soft context chips directly inside the single-box composer and shortens only a tracked document chip to its section", () => {
		const trackedChip: SurfaceContextChip = {
			id: "document:doc-1:§2",
			kind: "document-selection",
			label: "Paper · §2 Method",
			tracked: true,
			documentTitle: "Paper",
			document: { id: "doc-1", title: "Paper", type: "paper", anchors: ["§2"] },
			dismissible: true,
		};
		const { container } = render(dockEl({ compact: true, surfaceChips: [trackedChip], onDismissSurfaceChip: noop }));
		const strip = q(container, "[data-surface-context-strip]")!;
		expect(strip.className).not.toContain("bg-sidebar");
		expect(strip.className).not.toContain("bg-soft");
		expect(strip.className).not.toContain("border-b");
		const chip = q(container, "[data-surface-chip='document:doc-1:§2']")!;
		expect(chip.className).toContain("bg-soft");
		expect(chip.className).toContain("rounded-xs");
		expect(chip.className).not.toContain("border");
		expect(chip.textContent).toContain("§2 Method");
		expect(chip.textContent).not.toContain("Paper");
		expect(chip.getAttribute("title")).toBe("Paper · §2 Method");

		cleanup();
		const untracked: SurfaceContextChip = { ...trackedChip, tracked: undefined };
		const second = render(dockEl({ compact: true, surfaceChips: [untracked], onDismissSurfaceChip: noop }));
		expect(second.container.querySelector("[data-surface-chip='document:doc-1:§2']")?.textContent).toContain("Paper · §2 Method");
	});
});
