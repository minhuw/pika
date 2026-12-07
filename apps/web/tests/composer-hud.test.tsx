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
import {
	HUD_STRIP_HOVER_OPEN_DELAY_MS,
	HUD_STRIP_LEAVE_CLOSE_DELAY_MS,
} from "../src/nodes/workspace/hud/HudBezel";
import { HudTelemetryContext } from "../src/nodes/workspace/hud/HudTelemetryContext";
import type { AgentChatroomSummary, AgentTelemetrySnapshot } from "../src/nodes/workspace/hud/types";
import { addTab, agentTab, createWorkspace } from "../src/nodes/workspace/model";
import { cleanModelLabel, ModelPickerPopover } from "../src/nodes/workspace/ModelPickerPopover";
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

describe("Serene Single-Layer ComposerDock, on-demand Telemetry popover, and adaptive ModelPickerPopover", () => {
	it("renders serene single-layer composer at rest without permanent top bezel, and opens rich on-demand Telemetry & Context popover", () => {
		const onCompact = vi.fn();
		const onChangeServiceTier = vi.fn();

		const { container, rerender } = render(
			<ComposerDock
				providers={PROVIDERS}
				provider="anthropic"
				modelId="claude-fable-5-2"
				thinking="high"
				serviceTier="fast"
				telemetry={SAMPLE_TELEMETRY}
				onCompact={onCompact}
				onChangeServiceTier={onChangeServiceTier}
				onSelectModel={() => {}}
				onThinkingChange={() => {}}
				onSubmit={() => {}}
			/>,
		);

		// Single-layer `.surface-composer` frame must NOT use overflow-hidden and hosts the integrated top telemetry strip.
		const frame = container.querySelector<HTMLElement>("[data-composer-frame]")!;
		expect(frame.className).toContain("surface-composer");
		expect(frame.className).not.toContain("overflow-hidden");
		const bezel = container.querySelector<HTMLElement>("[data-hud-bezel]")!;
		expect(bezel).not.toBeNull();
		expect(frame.contains(bezel)).toBe(true);
		expect(container.querySelector("[data-hud-loadout-capsule]")).toBeNull();
		expect(frame.textContent).not.toContain("·");

		// Calm resting toolbar: borderless Model trigger, Thinking effort, active Fast pill, and integrated top telemetry strip.
		const modelTrigger = container.querySelector<HTMLButtonElement>("[data-model-picker-trigger]")!;
		expect(modelTrigger.textContent).toContain("Claude Fable 5.2");
		expect(container.querySelector("[data-thinking-picker]")?.textContent).toContain("High");
		expect(container.querySelector("[data-hud-effort-bars]")?.getAttribute("data-hud-effort-bars")).toBe("3");
		expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Fast");

		// Live speed, TTFT, tokens, cost, and tool counts live directly on the quiet integrated top strip.
		expect(bezel.querySelector("[data-hud-tps]")?.textContent).toBe("84");
		expect(bezel.querySelector("[data-hud-ttft]")?.textContent).toContain("620ms");
		expect(bezel.querySelector("[data-hud-tool-count]")?.textContent).toBe("11");
		expect(bezel.querySelector("[data-hud-tool-errors]")?.textContent).toBe("1 err");
		expect(bezel.querySelector("[data-hud-total-tokens]")?.textContent).toBe("82.6k");
		expect(bezel.querySelector("[data-hud-cost]")?.textContent).toBe("$0.56");

		const telemetryTrigger = container.querySelector<HTMLButtonElement>("[data-hud-telemetry-trigger]")!;
		expect(telemetryTrigger).not.toBeNull();
		expect(telemetryTrigger.getAttribute("aria-expanded")).toBe("false");
		expect(telemetryTrigger.querySelector("[data-hud-ctx-pct]")?.textContent).toBe("39%");

		const telemetryPopover = container.querySelector<HTMLElement>("[data-hud-telemetry-popover]")!;
		expect(telemetryPopover.getAttribute("data-open")).toBe("false");

		// Clicking the integrated Context bar opens its focused Context Breakdown card without accidentally compacting.
		fireEvent.click(telemetryTrigger);
		expect(telemetryTrigger.getAttribute("aria-expanded")).toBe("true");
		expect(telemetryPopover.getAttribute("data-open")).toBe("true");
		expect(container.querySelector("[data-hud-token-popover]")?.getAttribute("data-open")).toBe("false");
		expect(container.querySelector("[data-hud-cost-popover]")?.getAttribute("data-open")).toBe("false");
		expect(onCompact).not.toHaveBeenCalled();

		// Context Memory Map + breakdown + headroom live exclusively in the Context card.
		const ctxCard = telemetryPopover.querySelector<HTMLElement>("[data-hud-context-breakdown]")!;
		expect(ctxCard.textContent).toContain("Context");
		expect(ctxCard.textContent).toContain("System");
		expect(ctxCard.textContent).toContain("Cached Read");
		expect(ctxCard.textContent).toContain("Input");
		expect(ctxCard.textContent).toContain("Thinking");
		expect(ctxCard.textContent).toContain("Output");
		expect(ctxCard.textContent).toContain("96.3k / 250k");
		expect(ctxCard.textContent).toContain("153.7k free");

		// Token Breakdown and Cost Breakdown are separate split popovers (mutually exclusive with Context).
		fireEvent.click(bezel.querySelector("[data-hud-tokens-trigger]")!);
		const tokPopover = container.querySelector<HTMLElement>("[data-hud-token-popover]")!;
		expect(tokPopover.getAttribute("data-open")).toBe("true");
		expect(telemetryPopover.getAttribute("data-open")).toBe("false");
		expect(container.querySelector("[data-hud-cost-popover]")?.getAttribute("data-open")).toBe("false");
		expect(tokPopover.textContent).toContain("Token Breakdown");
		expect(tokPopover.textContent).toContain("Cached Read");
		expect(tokPopover.textContent).toContain("Cached Write");
		expect(tokPopover.textContent).toContain("75% cached");
		expect(tokPopover.textContent).toContain("82.6k tokens");

		fireEvent.click(bezel.querySelector("[data-hud-cost-trigger]")!);
		const costPopover = container.querySelector<HTMLElement>("[data-hud-cost-popover]")!;
		expect(costPopover.getAttribute("data-open")).toBe("true");
		expect(tokPopover.getAttribute("data-open")).toBe("false");
		expect(telemetryPopover.getAttribute("data-open")).toBe("false");
		expect(costPopover.textContent).toContain("Cost Breakdown");
		expect(costPopover.textContent).toContain("Fast");
		expect(costPopover.textContent).toContain("Cache Savings");
		expect(costPopover.textContent).toContain("-$0.42");
		expect(costPopover.textContent).toContain("Session Total");

		// Clicking Compact inside the Context card invokes onCompact and closes the popover.
		fireEvent.click(telemetryTrigger);
		expect(telemetryPopover.getAttribute("data-open")).toBe("true");
		const compactBtn = telemetryPopover.querySelector<HTMLButtonElement>("[data-hud-compact-btn]")!;
		expect(compactBtn.textContent).toContain("Compact");
		expect(compactBtn.getAttribute("data-context-usage-meter")).toBe("");
		fireEvent.click(compactBtn);
		expect(onCompact).toHaveBeenCalledTimes(1);
		expect(telemetryTrigger.getAttribute("aria-expanded")).toBe("false");

		// Compacting state shows subtle tactile Compacting… feedback on both trigger and button.
		rerender(
			<ComposerDock
				providers={PROVIDERS}
				provider="anthropic"
				modelId="claude-fable-5-2"
				thinking="high"
				serviceTier="fast"
				telemetry={SAMPLE_TELEMETRY}
				onCompact={onCompact}
				compacting
				onChangeServiceTier={onChangeServiceTier}
				onSelectModel={() => {}}
				onThinkingChange={() => {}}
				onSubmit={() => {}}
			/>,
		);
		expect(container.querySelector("[data-hud-telemetry-trigger]")?.textContent).toContain("Compacting…");
		expect(container.querySelector("[data-hud-context-compacting]")).not.toBeNull();
		expect(container.querySelector<HTMLButtonElement>("[data-hud-compact-btn]")?.disabled).toBe(true);

		// Open Live Turn Waterfall popover from Telemetry card and inspect turn on hover.
		fireEvent.click(container.querySelector("[data-hud-telemetry-trigger]")!);
		fireEvent.click(container.querySelector("[data-hud-wf-trigger]")!);
		const wfPop = container.querySelector("[data-hud-waterfall-popover]")!;
		expect(wfPop).not.toBeNull();
		expect(container.querySelector("[data-hud-telemetry-popover]")?.getAttribute("data-open")).toBe("false");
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

	it("opens Performance Waterfall, Context, Tools, Token, and Cost split cards on hover, switches seamlessly, pins on click, and suppresses hover while ModelPicker is open", () => {
		vi.useFakeTimers();

		const { container } = render(
			<ComposerDock
				providers={PROVIDERS}
				provider="anthropic"
				modelId="claude-fable-5-2"
				thinking="high"
				serviceTier="fast"
				telemetry={SAMPLE_TELEMETRY}
				onCompact={() => {}}
				onSelectModel={() => {}}
				onThinkingChange={() => {}}
				onSubmit={() => {}}
			/>,
		);

		const wfTrigger = container.querySelector<HTMLButtonElement>("[data-hud-wf-trigger]")!;
		const ctxTrigger = container.querySelector<HTMLButtonElement>("[data-hud-telemetry-trigger]")!;
		const toolsTrigger = container.querySelector<HTMLButtonElement>("[data-hud-tools-trigger]")!;
		const tokensTrigger = container.querySelector<HTMLButtonElement>("[data-hud-tokens-trigger]")!;
		const costTrigger = container.querySelector<HTMLButtonElement>("[data-hud-cost-trigger]")!;

		// 1. Hovering Performance opens Live Turn Waterfall after the hover-intent delay.
		fireEvent.mouseEnter(wfTrigger);
		expect(container.querySelector("[data-hud-waterfall-popover]")).toBeNull();
		act(() => {
			vi.advanceTimersByTime(HUD_STRIP_HOVER_OPEN_DELAY_MS + 10);
		});
		expect(container.querySelector("[data-hud-waterfall-popover]")).not.toBeNull();

		// 2. Gliding across sibling triggers while in hover-peek switches instantaneously (0ms) and stays mutually exclusive.
		fireEvent.mouseEnter(ctxTrigger);
		expect(container.querySelector("[data-hud-waterfall-popover]")).toBeNull();
		expect(container.querySelector("[data-hud-telemetry-popover]")?.getAttribute("data-open")).toBe("true");

		fireEvent.mouseEnter(toolsTrigger);
		expect(container.querySelector("[data-hud-telemetry-popover]")?.getAttribute("data-open")).toBe("false");
		expect(container.querySelector("[data-hud-tools-popover]")).not.toBeNull();

		fireEvent.mouseEnter(tokensTrigger);
		expect(container.querySelector("[data-hud-tools-popover]")).toBeNull();
		expect(container.querySelector("[data-hud-token-popover]")?.getAttribute("data-open")).toBe("true");
		expect(container.querySelector("[data-hud-cost-popover]")?.getAttribute("data-open")).toBe("false");

		fireEvent.mouseEnter(costTrigger);
		expect(container.querySelector("[data-hud-token-popover]")?.getAttribute("data-open")).toBe("false");
		expect(container.querySelector("[data-hud-cost-popover]")?.getAttribute("data-open")).toBe("true");

		// 3. Moving pointer up into the Cost popover cancels close and keeps it open; leaving closes after grace delay.
		fireEvent.mouseLeave(costTrigger, { clientY: 100 });
		fireEvent.mouseEnter(container.querySelector("[data-hud-cost-popover]")!.parentElement!);
		act(() => {
			vi.advanceTimersByTime(HUD_STRIP_LEAVE_CLOSE_DELAY_MS + 200);
		});
		expect(container.querySelector("[data-hud-cost-popover]")?.getAttribute("data-open")).toBe("true");

		fireEvent.mouseLeave(container.querySelector("[data-hud-cost-popover]")!.parentElement!, { clientY: 0 });
		act(() => {
			vi.advanceTimersByTime(HUD_STRIP_LEAVE_CLOSE_DELAY_MS + 20);
		});
		expect(container.querySelector("[data-hud-cost-popover]")?.getAttribute("data-open")).toBe("false");

		// 4. Clicking a hover-opened trigger pins it (does NOT flash closed) and keeps it open after mouseLeave.
		fireEvent.mouseEnter(wfTrigger);
		act(() => {
			vi.advanceTimersByTime(HUD_STRIP_HOVER_OPEN_DELAY_MS + 10);
		});
		expect(container.querySelector("[data-hud-waterfall-popover]")).not.toBeNull();
		fireEvent.click(wfTrigger);
		fireEvent.mouseLeave(wfTrigger, { clientY: 500 });
		act(() => {
			vi.advanceTimersByTime(HUD_STRIP_LEAVE_CLOSE_DELAY_MS + 200);
		});
		expect(container.querySelector("[data-hud-waterfall-popover]")).not.toBeNull();
		// Clicking again unpins and closes.
		fireEvent.click(wfTrigger);
		expect(container.querySelector("[data-hud-waterfall-popover]")).toBeNull();

		// 5. While ModelPicker is open, hovering across the top telemetry strip is suppressed so upward travel never hijacks it.
		fireEvent.click(container.querySelector("[data-model-picker-trigger]")!);
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();
		fireEvent.mouseEnter(wfTrigger);
		act(() => {
			vi.advanceTimersByTime(HUD_STRIP_HOVER_OPEN_DELAY_MS + 100);
		});
		expect(container.querySelector("[data-hud-waterfall-popover]")).toBeNull();
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();
	});

	it("renders Magpie-style semantic Context Breakdown (System prompt, Tool definitions, User, Assistant, Tool calls, Tool results, Thinking) and hides zero-token tool rows on non-tool chats", () => {
		const semanticTelemetry: AgentTelemetrySnapshot = {
			...SAMPLE_TELEMETRY,
			contextBreakdown: {
				system: 10_000,
				cacheRead: 60_000,
				input: 20_000,
				thinking: 4_000,
				output: 6_000,
				window: 200_000,
				systemPrompt: 3_600,
				toolDefinitions: 6_400,
				userMessages: 5_000,
				assistantText: 9_000,
				toolCalls: 4_000,
				toolResults: 68_000,
			},
		};

		const { container, rerender } = render(
			<ComposerDock
				providers={PROVIDERS}
				provider="anthropic"
				modelId="claude-fable-5-2"
				thinking="high"
				telemetry={semanticTelemetry}
				onCompact={() => {}}
				onSelectModel={() => {}}
				onThinkingChange={() => {}}
				onSubmit={() => {}}
			/>,
		);

		fireEvent.click(container.querySelector("[data-hud-telemetry-trigger]")!);
		const ctxCard = container.querySelector<HTMLElement>("[data-hud-context-breakdown]")!;
		expect(ctxCard.dataset.hudContextMode).toBe("semantic");
		expect(ctxCard.textContent).toContain("System prompt");
		expect(ctxCard.textContent).toContain("Tool definitions");
		expect(ctxCard.textContent).toContain("User");
		expect(ctxCard.textContent).toContain("Assistant");
		expect(ctxCard.textContent).toContain("Tool calls");
		expect(ctxCard.textContent).toContain("Tool results");
		expect(ctxCard.textContent).toContain("Thinking");
		expect(ctxCard.textContent).toContain("100.0k / 200k");
		expect(ctxCard.textContent).toContain("100.0k free");

		// Pure conversation with zero tool calls/results omits those empty rows cleanly.
		rerender(
			<ComposerDock
				providers={PROVIDERS}
				provider="anthropic"
				modelId="claude-fable-5-2"
				thinking="high"
				telemetry={{
					...SAMPLE_TELEMETRY,
					contextBreakdown: {
						system: 2_000,
						cacheRead: 4_000,
						input: 2_000,
						thinking: 1_000,
						output: 1_000,
						window: 200_000,
						systemPrompt: 2_000,
						toolDefinitions: 0,
						userMessages: 3_000,
						assistantText: 4_000,
						toolCalls: 0,
						toolResults: 0,
					},
				}}
				onCompact={() => {}}
				onSelectModel={() => {}}
				onThinkingChange={() => {}}
				onSubmit={() => {}}
			/>,
		);
		expect(ctxCard.querySelector("[data-hud-ctx-row='systemPrompt']")).not.toBeNull();
		expect(ctxCard.querySelector("[data-hud-ctx-row='userMessages']")).not.toBeNull();
		expect(ctxCard.querySelector("[data-hud-ctx-row='assistantText']")).not.toBeNull();
		expect(ctxCard.querySelector("[data-hud-ctx-row='thinking']")).not.toBeNull();
		expect(ctxCard.querySelector("[data-hud-ctx-row='toolDefinitions']")).toBeNull();
		expect(ctxCard.querySelector("[data-hud-ctx-row='toolCalls']")).toBeNull();
		expect(ctxCard.querySelector("[data-hud-ctx-row='toolResults']")).toBeNull();
	});

	it("cleans messy gateway model names like 'Grok 4.7 @ 500k', renders compact single-column picker for unmatched models, and expands benchmarks only for catalog-matched models", () => {
		// Unit checks for smart model name splitting.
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

		// 1. ComposerDock cleans "Grok 4.7 @ 500k" -> title "Grok 4.7" + quiet "500k" suffix, hides noisy "No thinking", hides default Standard pill.
		const { container } = render(
			<ComposerDock
				providers={messyProviders}
				provider="gateway"
				modelId="xai-custom-unmatched"
				serviceTier="standard"
				onSelectModel={() => {}}
				onThinkingChange={() => {}}
				onSubmit={() => {}}
			/>,
		);

		const trigger = container.querySelector<HTMLButtonElement>("[data-model-picker-trigger]")!;
		expect(trigger.textContent).toContain("Grok 4.7");
		expect(trigger.textContent).not.toContain("@ 500k");
		expect(trigger.querySelector("[data-model-trigger-context]")?.textContent).toBe("500k");
		// Non-reasoning model hides thinking button cleanly (no boxed "No thinking" text) and default Standard tier adds zero clutter.
		expect(container.textContent).not.toContain("No thinking");
		expect(container.querySelector("[data-hud-tier-pill]")).toBeNull();

		// 2. Opening ModelPickerPopover on an unmatched custom model renders compact single-column with ZERO empty dashed chart void!
		fireEvent.click(trigger);
		const popover = container.querySelector<HTMLElement>("[data-model-picker-popover]")!;
		expect(popover).not.toBeNull();
		expect(popover.querySelector("[data-model-intelligence-panel]")?.getAttribute("data-picker-layout")).toBe("single");
		expect(popover.querySelector("[data-model-right-pane]")).toBeNull();
		expect(popover.querySelector("[data-model-chart-unavailable]")).toBeNull();

		const grokRow = popover.querySelector<HTMLElement>("[data-model-option='gateway/xai-custom-unmatched']")!;
		expect(grokRow).not.toBeNull();
		expect(grokRow.textContent).toContain("Grok 4.7");
		expect(grokRow.textContent).not.toContain("@ 500k");
		expect(grokRow.querySelector("[data-model-context]")?.textContent).toBe("500k");

		// 3. Standalone ModelPickerPopover on a catalog-matched model renders the progressive 2-pane Intelligence Card + toggle!
		const matchedView = render(
			<ModelPickerPopover
				providers={messyProviders}
				provider="gateway"
				modelId="claude-fable-5-2"
				onSelect={() => {}}
			/>,
		);
		fireEvent.click(matchedView.container.querySelector("[data-model-picker-trigger]")!);
		const matchedPopover = document.querySelector<HTMLElement>("[data-model-picker-popover][class*='menu-in']")!;
		expect(matchedPopover.querySelector("[data-model-intelligence-panel]")?.getAttribute("data-picker-layout")).toBe("split");
		expect(matchedPopover.querySelector("[data-model-right-pane]")).not.toBeNull();
		expect(matchedPopover.querySelector("[data-model-chart-svg]")).not.toBeNull();

		// Clicking Benchmarks toggle collapses cleanly to single-column and expands back on demand.
		const benchToggle = matchedPopover.querySelector<HTMLButtonElement>("[data-model-benchmarks-toggle]")!;
		fireEvent.click(benchToggle);
		expect(matchedPopover.querySelector("[data-model-intelligence-panel]")?.getAttribute("data-picker-layout")).toBe("single");
		expect(matchedPopover.querySelector("[data-model-right-pane]")).toBeNull();
		fireEvent.click(benchToggle);
		expect(matchedPopover.querySelector("[data-model-intelligence-panel]")?.getAttribute("data-picker-layout")).toBe("split");
		expect(matchedPopover.querySelector("[data-model-right-pane]")).not.toBeNull();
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

		// Integrated top strip renders legacy 25% with clean placeholders (no fake tok/s).
		expect(container.querySelector("[data-hud-bezel]")).not.toBeNull();
		expect(container.querySelector("[data-hud-ctx-pct]")?.textContent).toBe("25%");
		expect(container.querySelector("[data-hud-tps]")?.textContent).toBe("—");
		expect(container.querySelector("[data-hud-ttft]")?.textContent).toContain("—");
		expect(container.querySelector("[data-hud-total-tokens]")?.textContent).toBe("—");
		expect(container.querySelector("[data-hud-cost]")?.textContent).toBe("—");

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

		const trigger = container.querySelector<HTMLButtonElement>("[data-model-picker-trigger]")!;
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
			toJSON: () => {},
		});

		// Hover opens after 90ms intent delay.
		fireEvent.mouseEnter(triggerWrap);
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

		// Leaving trigger upward gets generous 560ms travel grace; entering popover cancels close.
		fireEvent.mouseLeave(triggerWrap, { clientY: 480 });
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
		fireEvent.mouseEnter(triggerWrap);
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

		const trigger = container.querySelector<HTMLButtonElement>("[data-model-picker-trigger]")!;
		expect(trigger).not.toBeNull();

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
		expect(headings).toEqual(["Chatrooms", "Subagents", "Changes"]);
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
		// Calm default Standard tier stays clutter-free in the resting toolbar.
		expect(container.querySelector("[data-hud-tier-pill]")).toBeNull();

		// Open Model Picker and switch Standard -> Fast: delegates to ledger/parent handler without local shadowing.
		fireEvent.click(container.querySelector("[data-model-picker-trigger]")!);
		fireEvent.click(container.querySelector("[data-switch-tier='fast']")!);
		expect(onChangeServiceTier).toHaveBeenCalledWith("ag-tier-1", "fast");

		// Projected/remote daemon updates reflect immediately without local optimistic shadowing.
		rerender(renderView("fast"));
		expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Fast");
		rerender(renderView("flex"));
		expect(container.querySelector("[data-hud-tier-pill]")?.textContent).toContain("Flex");
		rerender(renderView("standard"));
		expect(container.querySelector("[data-hud-tier-pill]")).toBeNull();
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

		// Service tier changes delegate to parent/ledger and surface RPC rejections via onError without stale local shadow state.
		expect(container.querySelector("[data-hud-tier-pill]")).toBeNull();
		fireEvent.click(container.querySelector("[data-model-picker-trigger]")!);
		fireEvent.click(container.querySelector("[data-switch-tier='fast']")!);
		expect(onChangeServiceTier).toHaveBeenCalledWith("ag-shadow-1", "fast");

		act(() => {
			rejectTierChange?.(new Error("RPC rejected"));
		});
		await waitFor(() => {
			expect(onError).toHaveBeenCalledTimes(1);
			expect(container.querySelector("[data-hud-tier-pill]")).toBeNull();
		});
	});
});
