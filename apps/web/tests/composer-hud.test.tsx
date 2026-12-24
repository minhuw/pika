import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentContextCategory, AgentContextDetailsResult, AgentInfo } from "../src/nodes/contract";
import { EditorStore } from "../src/nodes/editor";
import type { TerminalSlots } from "../src/nodes/panes/slot-contract";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { ComposerDock, HUD_CLICK_AFTER_HOVER_GUARD_MS, HUD_HOVER_OPEN_DELAY_MS, HUD_POPOVER_LEAVE_CLOSE_DELAY_MS, HUD_UPWARD_TRAVEL_GRACE_MS } from "../src/nodes/workspace/ComposerDock";
import { FloatingHighlightsCard } from "../src/nodes/workspace/FloatingHighlightsCard";
import { ContextTelemetryTrigger, HUD_STRIP_HOVER_OPEN_DELAY_MS, HUD_STRIP_LEAVE_CLOSE_DELAY_MS } from "../src/nodes/workspace/hud/HudBezel";
import { cleanHotspotSummary } from "../src/nodes/workspace/hud/ToolStatsPopover";
import { HudTelemetryContext } from "../src/nodes/workspace/hud/HudTelemetryContext";
import type { AgentChatroomSummary, AgentTelemetrySnapshot } from "../src/nodes/workspace/hud/types";
import { addTab, agentTab, createWorkspace } from "../src/nodes/workspace/model";
import { cleanModelLabel, ModelPickerPopover } from "../src/nodes/workspace/ModelPickerPopover";
import type { HarnessModelProvider } from "../src/nodes/workspace/modelPreferences";
import { WorkspaceView, type AgentThreadActions, type WorkspaceActions } from "../src/nodes/workspace/WorkspaceView";
import { createDeferred, DEFAULT_HOME, makeAgent, makeThread } from "./support/workspace";

beforeAll(() => { Element.prototype.scrollIntoView = () => {}; });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const noop = () => {};
const asyncNoop = async () => {};
const q = <T extends Element = HTMLElement>(root: ParentNode, sel: string) => root.querySelector<T>(sel)!;
const click = (root: ParentNode, sel: string) => fireEvent.click(q(root, sel));
const txt = (root: ParentNode, sel: string) => root.querySelector(sel)?.textContent;
const attr = (root: ParentNode, sel: string, name: string) => root.querySelector(sel)?.getAttribute(name);
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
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
	{ providerId: "anthropic", name: "Anthropic", configured: true, models: [{ id: "claude-fable-5-2", name: "Claude Fable 5.2", reasoning: true, contextWindow: 1_000_000 }] },
	{ providerId: "openai", name: "OpenAI", configured: true, models: [{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 1_050_000 }] },
	{ providerId: "google", name: "Google", configured: true, models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, contextWindow: 1_000_000 }] },
];

const SAMPLE_TELEMETRY: AgentTelemetrySnapshot = {
	tokensPerSec: 84, sparkline: [42, 65, 88, 76, 102, 84], ttftMs: 620,
	usage: { input: 12_100, cacheRead: 54_200, cacheWrite: 6_300, thinking: 6_100, output: 3_900, totalTokens: 82_600, costUsd: 0.56, cacheSavedUsd: 0.42 },
	contextBreakdown: { systemPrompt: 12_000, toolDefinitions: 8_000, userMessages: 10_000, assistantText: 12_100, toolCalls: 8_200, toolResults: 40_000, thinking: 6_000, window: 250_000 },
	turns: [
		{ id: "t-1", turnIndex: 1, ttftMs: 480, thinkingMs: 1400, outputMs: 1100, toolMs: 400, tokensPerSec: 76, thinkingTokens: 600, outputTokens: 320, toolCount: 2, costUsd: 0.05 },
		{
			id: "t-2", turnIndex: 2, ttftMs: 620, thinkingMs: 3400, outputMs: 2100, toolMs: 4100, tokensPerSec: 84, thinkingTokens: 1400, outputTokens: 780, toolCount: 5, costUsd: 0.19,
			detail: "Turn #2  TTFT 0.62s  Thinking 3.4s (1.4k)  Output 2.1s (84 tok/s)  Tools 4.1s  $0.19",
		},
	],
	toolStats: {
		totalCalls: 11, errorCount: 1, totalDurationMs: 7900,
		byTool: [{ name: "Bash", calls: 3, errors: 1, totalMs: 4100 }, { name: "Edit", calls: 2, errors: 0, totalMs: 140 }],
		hotspots: [
			{ callId: "c-1", name: "Bash", summary: "pnpm test", durationMs: 2200 },
			{ callId: "c-2", name: "Bash", summary: "pnpm lint", durationMs: 1420, isError: true },
		],
	},
	chatrooms: [
		{ room: "ws-auth", unread: 2, peerCount: 3, lastSender: "node-worker", lastPreview: "backoff patch green", lastAt: Date.now() - 12_000, isRep: true },
		{ room: "proj-pika", unread: 0, peerCount: 2 },
	],
};

const dockEl = (props: Partial<ComponentProps<typeof ComposerDock>> = {}) => (
	<ComposerDock providers={PROVIDERS} provider="anthropic" modelId="claude-fable-5-2" onSelectModel={noop} onThinkingChange={noop} onSubmit={noop} {...props} />
);
const STUB_SLOTS: TerminalSlots = { attach: noop, resizeEnd: noop, command: () => false, offersFit: () => false };
const makeWsActions = (): WorkspaceActions => ({
	activate: vi.fn(), focusGroup: vi.fn(), close: vi.fn(), closeOthers: vi.fn(), setPinned: vi.fn(), move: vi.fn(),
	split: vi.fn(), setRatio: vi.fn(), setPanes: vi.fn(), focusPane: vi.fn(), splitPane: vi.fn(), closePane: vi.fn(),
	newTerminal: vi.fn(), promote: vi.fn(), resizeEnd: vi.fn(),
});
const makeAgentActions = (onError?: (err: unknown) => void): AgentThreadActions => ({
	attach: vi.fn(), detach: vi.fn(), command: vi.fn(asyncNoop), respond: vi.fn(asyncNoop), stop: vi.fn(asyncNoop),
	...(onError ? { onError } : {}),
});
const hudAgent = (id: string, extra: Partial<AgentInfo> = {}) =>
	makeAgent(id, { cwd: "/home/me/pika", provider: "openai", model: "gpt-6.2-astra", thinking: "high", ...extra });

function workspaceViewEl(agentId: string, agent: AgentInfo, opts: Partial<ComponentProps<typeof WorkspaceView>> & { onError?: (err: unknown) => void } = {}) {
	const { onError, ...rest } = opts;
	return (
		<WorkspaceView
			node="n1" nodeName="mac" home={DEFAULT_HOME} ws={addTab(createWorkspace("g1"), agentTab(agentId))} modelProviders={PROVIDERS}
			terminals={new Map()} agents={new Map([[agentId, agent]])} agentThreads={new Map()}
			agentConnected agentActions={makeAgentActions(onError)} editors={new EditorStore()}
			editorSnapshot={{ tabs: [] }} editorKeys={[]} slots={STUB_SLOTS} theme="dark"
			diffInline={false} onDiffInline={noop} actions={makeWsActions()} onLayout={noop}
			{...rest}
		/>
	);
}

describe("Serene Single-Layer ComposerDock, on-demand Telemetry popover, and adaptive ModelPickerPopover", () => {
	it("renders serene single-layer composer at rest without permanent top bezel, and opens rich on-demand Telemetry & Context popover", () => {
		const onCompact = vi.fn();
		const baseProps = { thinking: "high" as const, serviceTier: "fast" as const, telemetry: SAMPLE_TELEMETRY, onCompact, onChangeServiceTier: vi.fn() };
		const { container, rerender } = render(dockEl(baseProps));

		const frame = q(container, "[data-composer-frame]");
		expect(frame.className).toContain("surface-composer");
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
		for (const [sel, val] of [
			["[data-hud-tps]", "84"], ["[data-hud-tool-count]", "11"], ["[data-hud-tool-errors]", "1 err"],
			["[data-hud-total-tokens]", "82.6k"], ["[data-hud-cost]", "$0.56"],
		] as const) expect(txt(bezel, sel)).toBe(val);
		expect(txt(bezel, "[data-hud-ttft]")).toContain("620ms");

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
		expectOpenState(document, [["[data-hud-telemetry-popover]", "true"], ["[data-hud-token-popover]", "false"], ["[data-hud-cost-popover]", "false"]]);
		expect(onCompact).not.toHaveBeenCalled();
		expectContains(q(telemetryPopover, "[data-hud-context-breakdown]").textContent, [
			"Context", "System prompt", "Tool definitions", "User", "Assistant", "Tool calls", "Tool results", "Thinking", "96.3k / 250k", "153.7k free",
		]);

		// Token & Cost popovers are mutually exclusive with Context.
		click(bezel, "[data-hud-tokens-trigger]");
		expectOpenState(document, [["[data-hud-token-popover]", "true"], ["[data-hud-telemetry-popover]", "false"], ["[data-hud-cost-popover]", "false"]]);
		expectContains(txt(document, "[data-hud-token-popover]"), ["Token Breakdown", "Cached Read", "Cached Write", "75% cached", "82.6k tokens"]);

		click(bezel, "[data-hud-cost-trigger]");
		expectOpenState(document, [["[data-hud-cost-popover]", "true"], ["[data-hud-token-popover]", "false"], ["[data-hud-telemetry-popover]", "false"]]);
		expectContains(txt(document, "[data-hud-cost-popover]"), ["Cost Breakdown", "Fast", "Cache Savings", "-$0.42", "Session Total"]);

		// Compact inside portaled Context card accepts mouseDown + click, invokes onCompact, and closes; compacting state disables button.
		fireEvent.click(telemetryTrigger);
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
		expect(txt(container, "[data-hud-telemetry-trigger]")).toContain("Compacting…");
		click(container, "[data-hud-telemetry-trigger]");
		expect(document.querySelector("[data-hud-context-compacting]")).not.toBeNull();
		expect(q<HTMLButtonElement>(document, "[data-hud-compact-btn]").disabled).toBe(true);

		// Waterfall -> hover turn -> Tool Stats (mutually exclusive) -> Escape closes.
		click(container, "[data-hud-wf-trigger]");
		const wfPop = q(document, "[data-hud-waterfall-popover]");
		expect(wfPop).not.toBeNull();
		expect(container.contains(wfPop)).toBe(false);
		expect(document.querySelector("[data-hud-telemetry-popover]")).toBeNull();
		fireEvent.mouseEnter(q(wfPop, "[data-waterfall-row='t-2']"));
		expectContains(txt(wfPop, "[data-waterfall-detail]"), ["Turn #2", "84 tok/s"]);

		click(container, "[data-hud-tools-trigger]");
		expect(document.querySelector("[data-hud-waterfall-popover]")).toBeNull();
		const toolsPop = q(document, "[data-hud-tools-popover]");
		expect(toolsPop).not.toBeNull();
		expect(container.contains(toolsPop)).toBe(false);
		const wallSplitTxt = txt(toolsPop, "[data-tool-wall-split]") ?? "";
		expect(wallSplitTxt).toContain("Wall time");
		expect(wallSplitTxt.indexOf("TTFT")).toBeLessThan(wallSplitTxt.indexOf("Thinking"));
		expect(wallSplitTxt.indexOf("Thinking")).toBeLessThan(wallSplitTxt.indexOf("Output"));
		expect(wallSplitTxt.indexOf("Output")).toBeLessThan(wallSplitTxt.indexOf("Tools"));
		expect(txt(toolsPop, "[data-tool-stat-row='Bash']")).toContain("1 err");
		expectContains(txt(toolsPop, "[data-tool-hotspot='c-2']"), ["Bash err", "pnpm lint"]);
		expect(cleanHotspotSummary("bash", "cd /Users/minhuw/Code/carrel && ls docs/ 2>/dev/null")).toBe("ls docs/ 2>/dev/null");
		expect(cleanHotspotSummary("Bash", 'cd "/Users/me/My Repo" && pnpm test')).toBe("pnpm test");
		expect(cleanHotspotSummary("read", "cd /tmp && keep")).toBe("cd /tmp && keep");

		fireEvent.keyDown(q(container, "[data-composer-dock]"), { key: "Escape" });
		expect(document.querySelector("[data-hud-tools-popover]")).toBeNull();
	});

	it("opens Performance Waterfall, Context, Tools, Token, and Cost split cards on hover, switches seamlessly, pins on click, and suppresses hover while ModelPicker is open", () => {
		vi.useFakeTimers();
		const { container } = render(dockEl({ thinking: "high", serviceTier: "fast", telemetry: SAMPLE_TELEMETRY, onCompact: noop }));
		const wfTrigger = q<HTMLButtonElement>(container, "[data-hud-wf-trigger]");
		const costTrigger = q<HTMLButtonElement>(container, "[data-hud-cost-trigger]");

		// Hover-intent opens Waterfall; gliding across siblings switches at 0ms.
		fireEvent.mouseEnter(wfTrigger);
		expect(document.querySelector("[data-hud-waterfall-popover]")).toBeNull();
		advance(HUD_STRIP_HOVER_OPEN_DELAY_MS + 10);
		expect(document.querySelector("[data-hud-waterfall-popover]")).not.toBeNull();

		fireEvent.mouseEnter(q(container, "[data-hud-telemetry-trigger]"));
		expect(document.querySelector("[data-hud-waterfall-popover]")).toBeNull();
		expect(attr(document, "[data-hud-telemetry-popover]", "data-open")).toBe("true");

		fireEvent.mouseEnter(q(container, "[data-hud-tools-trigger]"));
		expect(document.querySelector("[data-hud-telemetry-popover]")).toBeNull();
		expect(document.querySelector("[data-hud-tools-popover]")).not.toBeNull();

		fireEvent.mouseEnter(q(container, "[data-hud-tokens-trigger]"));
		expect(document.querySelector("[data-hud-tools-popover]")).toBeNull();
		expectOpenState(document, [["[data-hud-token-popover]", "true"], ["[data-hud-cost-popover]", "false"]]);

		fireEvent.mouseEnter(costTrigger);
		expectOpenState(document, [["[data-hud-token-popover]", "false"], ["[data-hud-cost-popover]", "true"]]);

		// Entering popover cancels close; leaving closes after grace delay.
		const costHost = q(document, "[data-hud-cost-popover]");
		fireEvent.mouseLeave(costTrigger, { clientY: 100 });
		fireEvent.mouseEnter(costHost);
		advance(HUD_STRIP_LEAVE_CLOSE_DELAY_MS + 200);
		expect(attr(document, "[data-hud-cost-popover]", "data-open")).toBe("true");
		fireEvent.mouseLeave(costHost, { clientY: 0 });
		advance(HUD_STRIP_LEAVE_CLOSE_DELAY_MS + 20);
		expect(document.querySelector("[data-hud-cost-popover]")).toBeNull();

		// Clicking hover-opened trigger pins it across mouseLeave; second click unpins.
		fireEvent.mouseEnter(wfTrigger);
		advance(HUD_STRIP_HOVER_OPEN_DELAY_MS + 10);
		expect(document.querySelector("[data-hud-waterfall-popover]")).not.toBeNull();
		fireEvent.click(wfTrigger);
		fireEvent.mouseLeave(wfTrigger, { clientY: 500 });
		advance(HUD_STRIP_LEAVE_CLOSE_DELAY_MS + 200);
		expect(document.querySelector("[data-hud-waterfall-popover]")).not.toBeNull();
		fireEvent.click(wfTrigger);
		expect(document.querySelector("[data-hud-waterfall-popover]")).toBeNull();

		// Hover is suppressed while ModelPicker is open.
		click(container, "[data-model-picker-trigger]");
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();
		fireEvent.mouseEnter(wfTrigger);
		advance(HUD_STRIP_HOVER_OPEN_DELAY_MS + 100);
		expect(document.querySelector("[data-hud-waterfall-popover]")).toBeNull();
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();
	});

	it("renders Magpie-style semantic Context Breakdown (System prompt, Tool definitions, User, Assistant, Tool calls, Tool results, Thinking) and hides zero-token tool rows on non-tool chats", () => {
		const semanticTelemetry: AgentTelemetrySnapshot = {
			...SAMPLE_TELEMETRY,
			contextBreakdown: {
				window: 200_000, thinking: 4_000,
				systemPrompt: 3_600, toolDefinitions: 6_400, userMessages: 5_000, assistantText: 9_000, toolCalls: 4_000, toolResults: 68_000,
			},
		};
		const { container, rerender } = render(dockEl({ thinking: "high", telemetry: semanticTelemetry, onCompact: noop }));
		click(container, "[data-hud-telemetry-trigger]");
		const ctxCard = q(document, "[data-hud-context-breakdown]");
		expect(ctxCard.dataset.hudContextMode).toBe("semantic");
		expectContains(ctxCard.textContent, [
			"System prompt", "Tool definitions", "User", "Assistant", "Tool calls", "Tool results", "Thinking", "100.0k / 200k", "100.0k free",
		]);

		rerender(dockEl({
			thinking: "high", onCompact: noop,
			telemetry: {
				...SAMPLE_TELEMETRY,
				contextBreakdown: {
					window: 200_000, thinking: 1_000,
					systemPrompt: 2_000, toolDefinitions: 0, userMessages: 3_000, assistantText: 4_000, toolCalls: 0, toolResults: 0,
				},
			},
		}));
		for (const k of ["systemPrompt", "userMessages", "assistantText", "thinking"]) expect(ctxCard.querySelector(`[data-hud-ctx-row='${k}']`)).not.toBeNull();
		for (const k of ["toolDefinitions", "toolCalls", "toolResults"]) expect(ctxCard.querySelector(`[data-hud-ctx-row='${k}']`)).toBeNull();
	});

	it("cleans messy gateway model names like 'Grok 4.7 @ 500k', renders compact single-column picker for unmatched models, and expands benchmarks only for catalog-matched models", () => {
		expect(cleanModelLabel("Grok 4.7 @ 500k", "gateway/grok-4.7-custom")).toEqual({ title: "Grok 4.7", contextTag: "500k", extractedContext: "500k" });
		expect(cleanModelLabel("Custom Model (200K)", "gateway/custom-200k")).toEqual({ title: "Custom Model", contextTag: "200k", extractedContext: "200k" });

		const messyProviders: HarnessModelProvider[] = [{
			providerId: "gateway", name: "Custom Gateway", configured: true,
			models: [
				{ id: "xai-custom-unmatched", name: "Grok 4.7 @ 500k", reasoning: false },
				{ id: "claude-fable-5-2", name: "Claude Fable 5.2", reasoning: true, contextWindow: 1_000_000 },
			],
		}];

		const { container } = render(dockEl({ providers: messyProviders, provider: "gateway", modelId: "xai-custom-unmatched", serviceTier: "standard" }));
		const trigger = q<HTMLButtonElement>(container, "[data-model-picker-trigger]");
		expect(trigger.textContent).toContain("Grok 4.7");
		expect(trigger.textContent).not.toContain("@ 500k");
		expect(txt(trigger, "[data-model-trigger-context]")).toBe("500k");
		expect(container.textContent).not.toContain("No thinking");
		expect(container.querySelector("[data-hud-tier-pill]")).toBeNull();

		fireEvent.click(trigger);
		const popover = q(container, "[data-model-picker-popover]");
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
		const matchedView = render(<ModelPickerPopover providers={messyProviders} provider="gateway" modelId="claude-fable-5-2" onSelect={noop} />);
		click(matchedView.container, "[data-model-picker-trigger]");
		const matchedPopover = q(document, "[data-model-picker-popover][class*='menu-in']");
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
			<ComposerDock providers={PROVIDERS} provider="google" modelId="gemini-4-neon" contextUsage={{ tokens: 50_000, contextWindow: 200_000, percent: 25 }} onSelectModel={noop} onSubmit={noop} />,
		);
		expect(container.querySelector("[data-hud-bezel]")).not.toBeNull();
		for (const [sel, val] of [
			["[data-hud-ctx-pct]", "25%"], ["[data-hud-tps]", "—"], ["[data-hud-total-tokens]", "—"], ["[data-hud-cost]", "—"],
		] as const) expect(txt(container, sel)).toBe(val);
		expect(txt(container, "[data-hud-ttft]")).toContain("—");
		click(container, "[data-hud-wf-trigger]");
		expect(document.querySelector("[data-waterfall-empty]")).not.toBeNull();
		click(container, "[data-hud-tools-trigger]");
		expect(document.querySelector("[data-tool-stats-empty]")).not.toBeNull();
	});

	it("supports hover-to-open (90ms), 450ms click-after-hover guard, 560ms upward travel grace, and 240ms leave auto-close", () => {
		vi.useFakeTimers();
		const { container } = render(<ComposerDock providers={PROVIDERS} provider="anthropic" modelId="claude-fable-5-2" onSelectModel={noop} onSubmit={noop} />);
		const trigger = q<HTMLButtonElement>(container, "[data-model-picker-trigger]");
		const triggerWrap = trigger.parentElement!;
		vi.spyOn(triggerWrap, "getBoundingClientRect").mockReturnValue({ top: 500, bottom: 528, left: 40, right: 260, width: 220, height: 28, x: 40, y: 500, toJSON: noop });

		fireEvent.mouseEnter(triggerWrap);
		advance(HUD_HOVER_OPEN_DELAY_MS - 10);
		expect(container.querySelector("[data-model-picker-popover]")).toBeNull();
		advance(20);
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();

		// Within 450ms guard, click keeps popover open; upward leave grants 560ms grace; entering panel cancels close.
		advance(200);
		fireEvent.click(trigger);
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();
		fireEvent.mouseLeave(triggerWrap, { clientY: 480 });
		advance(HUD_UPWARD_TRAVEL_GRACE_MS - 60);
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();

		const panel = q(container, "[data-model-intelligence-panel]");
		fireEvent.mouseEnter(panel);
		advance(500);
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();
		fireEvent.mouseLeave(panel);
		advance(HUD_POPOVER_LEAVE_CLOSE_DELAY_MS + 10);
		expect(container.querySelector("[data-model-picker-popover]")).toBeNull();

		// Past 450ms guard, clicking trigger closes normally.
		fireEvent.mouseEnter(triggerWrap);
		advance(HUD_HOVER_OPEN_DELAY_MS + HUD_CLICK_AFTER_HOVER_GUARD_MS + 50);
		expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();
		fireEvent.click(trigger);
		expect(container.querySelector("[data-model-picker-popover]")).toBeNull();
	});

	it("anchors the portaled ModelPickerPopover cleanly in compact mode and accepts clicks inside the portal without outside-mousedown dismissal", () => {
		const onSelectModel = vi.fn();
		const { container } = render(<ComposerDock compact providers={PROVIDERS} provider="anthropic" modelId="claude-fable-5-2" onSelectModel={onSelectModel} onSubmit={noop} />);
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

	it("handles Base UI Escape and outside-press dismissal on standalone portaled ContextTelemetryTrigger without prematurely closing on hotspot or trigger clicks", () => {
		const onSelectHotspot = vi.fn();
		const { container } = render(
			<div>
				<button type="button" data-outside-target="">Outside</button>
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
				open onClose={noop}
				chatrooms={SAMPLE_TELEMETRY.chatrooms!} onSelectChatroom={onSelectChatroom}
				orchestrationState={{
					version: 1, sessionId: "s-1", updatedAt: 1, swarmActive: false,
					board: { version: 1, sessionId: "s-1", updatedAt: 1, cards: [] },
					workers: [{ id: "sub-1", kind: "agent", role: "token-auditor", description: "Audit tokens", status: "done" }],
					herderRuns: [], councils: [],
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
		expectContains(activeRoom.textContent, ["#ws-auth", "3 agents, rep: you"]);
		expect(txt(activeRoom, "[data-chatroom-unread='2']")).toBe("2 new");
		expect(txt(activeRoom, "[data-chatroom-preview]")).toContain("@node-worker: backoff patch green");
		expectContains(q(card, "[data-highlights-chatroom='proj-pika']").textContent, ["#proj-pika", "2 peers"]);

		fireEvent.click(activeRoom);
		expect(onSelectChatroom).toHaveBeenCalledWith("ws-auth");
	});

	it("separates UI-sans section headings from reading-font content rows, supports collapsing sections, and caps >4 items behind See all", () => {
		const manyFiles = Array.from({ length: 6 }, (_, i) => ({ path: `src/file-${i + 1}.ts`, insertions: 10 + i, deletions: 2 + i }));
		const { container } = render(<FloatingHighlightsCard open onClose={noop} changedFiles={manyFiles} />);
		const changesSection = q(q(container, "[data-floating-highlights]"), '[data-highlights-section="changes"]');
		expect(q(changesSection, "h3").className).toContain("font-sans");
		expect(changesSection.textContent).toContain("+75 -27");

		const initialRows = changesSection.querySelectorAll<HTMLButtonElement>("[data-highlights-file]");
		expect(initialRows).toHaveLength(4);
		expect(initialRows[0]?.innerHTML).toContain("font-reading");

		const seeAllBtn = q<HTMLButtonElement>(changesSection, '[data-highlights-see-all="changes"]');
		expect(seeAllBtn.textContent).toContain("See all (6)");
		fireEvent.click(seeAllBtn);
		expect(changesSection.querySelectorAll("[data-highlights-file]")).toHaveLength(6);
		expect(seeAllBtn.textContent).toBe("Show less");
		fireEvent.click(seeAllBtn);
		expect(changesSection.querySelectorAll("[data-highlights-file]")).toHaveLength(4);

		const toggleBtn = q<HTMLButtonElement>(changesSection, '[data-highlights-toggle="changes"]');
		expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
		fireEvent.click(toggleBtn);
		expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
		expect(changesSection.querySelectorAll("[data-highlights-file]")).toHaveLength(0);
	});

	it("threads optional telemetry, serviceTier, and chatrooms through WorkspaceView into ComposerDock and FloatingHighlightsCard", () => {
		const onSelectChatroom = vi.fn();
		const agent = hudAgent("ag-hud-1", { name: "HUD Agent", provider: "anthropic", model: "claude-fable-5-2", serviceTier: "fast", telemetry: SAMPLE_TELEMETRY as unknown as AgentInfo["telemetry"] });
		const { container } = render(workspaceViewEl("ag-hud-1", agent, { highlightsOpen: true, onSelectChatroom, onChangeServiceTier: vi.fn() }));
		expect(txt(container, "[data-hud-tps]")).toBe("84");
		expect(txt(container, "[data-hud-total-tokens]")).toBe("82.6k");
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
		click(container, "[data-switch-tier='fast']");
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
			name: "Stale Agent", serviceTier: "standard",
			telemetry: { tokensPerSec: 12, chatrooms: [{ room: "stale-room", unread: 0, peerCount: 1 }] },
		});
		const liveChatrooms: AgentChatroomSummary[] = [{ room: "live-ctx-room", unread: 3, peerCount: 4 }];

		const { container } = render(
			<HudTelemetryContext.Provider value={{ telemetry: { ...SAMPLE_TELEMETRY, tokensPerSec: 118 }, serviceTier: "flex", onChangeServiceTier, chatrooms: liveChatrooms, onSelectChatroom }}>
				<AgentThreadView
					node="n1" nodeName="mac" home={DEFAULT_HOME} agent={staleAgent} connected providers={PROVIDERS} highlightsOpen
					onAttach={noop} onDetach={noop} onCommand={asyncNoop} onRespond={asyncNoop} onStop={asyncNoop}
				/>
			</HudTelemetryContext.Provider>,
		);

		expect(txt(container, "[data-hud-tps]")).toBe("118");
		expect(txt(container, "[data-hud-tier-pill]")).toContain("Flex");
		click(container, '[data-highlights-toggle="chatrooms"]');
		expect(container.querySelector("[data-highlights-chatroom='stale-room']")).toBeNull();
		const roomBtn = q<HTMLButtonElement>(container, "[data-highlights-chatroom='live-ctx-room']");
		expect(roomBtn).not.toBeNull();
		fireEvent.click(roomBtn);
		expect(onSelectChatroom).toHaveBeenCalledWith("live-ctx-room");
		click(container, "[data-model-picker-trigger]");
		click(container, "[data-switch-tier='fast']");
		expect(onChangeServiceTier).toHaveBeenCalledWith("fast");
	});

	it("WorkspaceView passes agent telemetry, view chatrooms, callbacks, and forwards serviceTier RPC rejection without shadowing", async () => {
		const onSelectChatroom = vi.fn();
		const onError = vi.fn();
		const tierDeferred = createDeferred<void>();
		const onChangeServiceTier = vi.fn(() => tierDeferred.promise);
		const liveAgent = hudAgent("ag-shadow-1", {
			name: "Shadow Guard Agent", serviceTier: "standard",
			telemetry: { ...SAMPLE_TELEMETRY, tokensPerSec: 96, chatrooms: [{ room: "stale-agent-room", unread: 0, peerCount: 1 }] } as unknown as AgentInfo["telemetry"],
		});

		const { container } = render(
			workspaceViewEl("ag-shadow-1", liveAgent, {
				highlightsOpen: true, chatrooms: [{ room: "live-ws-room", unread: 5, peerCount: 6 }],
				onSelectChatroom, onChangeServiceTier, onError, agentThreads: new Map([["ag-shadow-1", makeThread({ agentId: "ag-shadow-1" })]]),
			}),
		);

		expect(txt(container, "[data-hud-tps]")).toBe("96");
		click(container, '[data-highlights-toggle="chatrooms"]');
		expect(container.querySelector("[data-highlights-chatroom='stale-agent-room']")).toBeNull();
		const roomBtn = q<HTMLButtonElement>(container, "[data-highlights-chatroom='live-ws-room']");
		expect(roomBtn).not.toBeNull();
		fireEvent.click(roomBtn);
		expect(onSelectChatroom).toHaveBeenCalledWith("live-ws-room");

		expect(container.querySelector("[data-hud-tier-pill]")).toBeNull();
		click(container, "[data-model-picker-trigger]");
		click(container, "[data-switch-tier='fast']");
		expect(onChangeServiceTier).toHaveBeenCalledWith("ag-shadow-1", "fast");

		act(() => { tierDeferred.reject(new Error("RPC rejected")); });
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
				node="n1" nodeName="mac" home={DEFAULT_HOME} agent={agent} connected providers={PROVIDERS}
				telemetry={SAMPLE_TELEMETRY} onAttach={noop} onDetach={noop} onReadContextDetails={readContextDetails}
				onCommand={asyncNoop} onRespond={asyncNoop} onStop={asyncNoop}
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
		click(document, "[data-ctx-tool-card='read_file'] [role='button']");
		expect(txt(document, "[data-ctx-tool-card='read_file']")).toContain("Absolute file path");
		expect(txt(document, "[data-ctx-tool-card='read_file']")).toContain("required");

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
				node="n1" nodeName="mac" home={DEFAULT_HOME} agent={legacyAgent} thread={fallbackThread} connected providers={PROVIDERS}
				telemetry={SAMPLE_TELEMETRY} onAttach={noop} onDetach={noop} onReadContextDetails={unsupportedRpc}
				onCommand={asyncNoop} onRespond={asyncNoop} onStop={asyncNoop}
			/>,
		);
		click(legacyRender.container, "[data-hud-telemetry-trigger]");
		fireEvent.click(q<HTMLButtonElement>(document, "[data-hud-ctx-row='systemPrompt']"));
		await waitFor(() => {
			expect(txt(document, "[data-ctx-body='systemPrompt']")).toContain("Legacy snapshot system prompt");
		});
	});
});
