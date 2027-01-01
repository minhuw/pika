import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { type ComponentProps, useRef, useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentContextCategory, AgentContextDetailsResult, AgentInfo } from "../src/nodes/contract";
import { EditorStore } from "../src/nodes/editor";
import { useKeyDispatch } from "../src/nodes/chrome/useKeyDispatch";
import { actionShortcut, currentKeymap, type PageCommands, saveKeySettings } from "../src/nodes/keys";
import { LAYOUT_DEFAULTS } from "../src/nodes/layout";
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
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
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
	it("shows the usage strip at rest, collapses to the ring, and brings it back from the ring popover", () => {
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
		expect(bezel.getAttribute("data-hud-variant")).toBe("strip");
		expect(container.querySelector("[data-hud-loadout-capsule]")).toBeNull();
		expect(frame.textContent).not.toContain("·");

		expect(txt(container, "[data-model-picker-trigger]")).toContain("Claude Fable 5.2");
		expect(txt(container, "[data-thinking-picker]")).toContain("High");
		expect(attr(container, "[data-hud-effort-bars]", "data-hud-effort-bars")).toBe("3");
		expect(txt(container, "[data-hud-tier-pill]")).toContain("Fast");
		// Shown by default: the strip's numbers stand at rest, and no ring is drawn.
		expect(txt(container, "[data-hud-tps]")).toBe("84");
		expect(txt(container, "[data-hud-ttft]")).toContain("620ms");
		expect(container.querySelector("[data-hud-wf-trigger]")).not.toBeNull();
		expect(container.querySelector("[data-hud-context-map]")).not.toBeNull();
		expect(txt(container, "[data-hud-tools-trigger]")).toContain("11");
		expect(txt(container, "[data-hud-total-tokens]")).toBe("82.6k");
		expect(txt(container, "[data-hud-cost]")).toBe("$0.56");
		// The small-width ring is mounted beside the strip and hidden from 480 px up.
		const smallRing = q(container, "[data-hud-variant='ring']");
		expect(smallRing.className).toContain("@[480px]:hidden");
		expect(smallRing.querySelector("[data-hud-context-ring]")).not.toBeNull();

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

		// The strip carries a collapse button whose tooltip shows the shortcut.
		const collapse = q<HTMLButtonElement>(container, "[data-hud-collapse]");
		expect(collapse.getAttribute("aria-label")).toBe("Collapse usage strip");
		expect(collapse.getAttribute("data-tip")).toBe("Collapse usage strip");
		expect(collapse.getAttribute("data-tip-keys")).toBe(actionShortcut("usage.toggle"));
		fireEvent.click(collapse);
		expect(container.querySelector("[data-hud-variant='ring']")).not.toBeNull();
		expect(container.querySelector("[data-hud-context-ring]")).not.toBeNull();
		expect(container.querySelector("[data-hud-wf-trigger]")).toBeNull();
		expect(container.querySelector("[data-hud-tps]")).toBeNull();

		// Compact inside portaled Context card accepts mouseDown + click, invokes onCompact, and closes; compacting state disables button.
		const ring = q<HTMLButtonElement>(container, "[data-hud-telemetry-trigger]");
		fireEvent.click(ring);
		const reopenedTelemetry = q(document, "[data-hud-telemetry-popover]");
		expect(reopenedTelemetry.getAttribute("data-open")).toBe("true");
		const compactBtn = q<HTMLButtonElement>(reopenedTelemetry, "[data-hud-compact-btn]");
		expect(compactBtn.textContent).toContain("Compact");
		expect(compactBtn.getAttribute("data-context-usage-meter")).toBe("");
		fireEvent.mouseDown(compactBtn);
		fireEvent.click(compactBtn);
		expect(onCompact).toHaveBeenCalledTimes(1);
		expect(ring.getAttribute("aria-expanded")).toBe("false");
		expect(document.querySelector("[data-hud-telemetry-popover]")).toBeNull();

		// The ring popover's button brings the strip back, with the same shortcut in its tooltip.
		fireEvent.click(ring);
		const showStrip = q<HTMLButtonElement>(document, "[data-hud-show-strip]");
		expect(showStrip.getAttribute("aria-label")).toBe("Show usage strip");
		expect(showStrip.getAttribute("data-tip")).toBe("Show usage strip");
		expect(showStrip.getAttribute("data-tip-keys")).toBe(actionShortcut("usage.toggle"));
		fireEvent.click(showStrip);
		expect(container.querySelector("[data-hud-variant='strip']")).not.toBeNull();
		expect(q(container, "[data-hud-variant='ring']").className).toContain("@[480px]:hidden");
		expect(txt(container, "[data-hud-tps]")).toBe("84");

		rerender(dockEl({ ...baseProps, compacting: true }));
		expect(container.querySelector("[data-hud-telemetry-trigger]")).not.toBeNull();
		click(container, "[data-hud-telemetry-trigger]");
		expect(document.querySelector("[data-hud-context-compacting]")).not.toBeNull();
		expect(q<HTMLButtonElement>(document, "[data-hud-compact-btn]").disabled).toBe(true);
		fireEvent.keyDown(q(container, "[data-composer-dock]"), { key: "Escape" });
		expect(document.querySelector("[data-hud-telemetry-popover]")).toBeNull();
	});

	it("opens the ring details popover on click, pins it, and suppresses hover while ModelPicker is open", () => {
		const { container } = render(dockEl({ thinking: "high", serviceTier: "fast", telemetry: SAMPLE_TELEMETRY, onCompact: noop }));
		fireEvent.click(q(container, "[data-hud-collapse]"));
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

	it("draws breakdown colours in the context bar, a neutral total segment, and amber/red at 75/90", () => {
		const semantic: AgentTelemetrySnapshot = {
			...SAMPLE_TELEMETRY,
			contextBreakdown: {
				window: 200_000,
				systemPrompt: 3_600,
				toolDefinitions: 6_400,
				userMessages: 5_000,
				assistantText: 9_000,
				toolCalls: 4_000,
				toolResults: 68_000,
				thinking: 4_000,
			},
		};
		const view = render(dockEl({ telemetry: semantic, onCompact: noop }));
		const keys = (root: ParentNode) =>
			[...root.querySelectorAll("[data-hud-ctx-segment]")].map((el) => el.getAttribute("data-hud-ctx-segment"));
		const expected = ["systemPrompt", "toolDefinitions", "userMessages", "assistantText", "toolCalls", "toolResults", "thinking"];
		expect(keys(q(view.container, "[data-hud-context-map]"))).toEqual(expected);
		fireEvent.click(q(view.container, "[data-hud-telemetry-trigger]"));
		expect(keys(q(document, "[data-hud-context-bar]"))).toEqual(expected);
		expect(q(document, "[data-hud-context-bar]").innerHTML).toContain("--color-yellow");
		view.unmount();

		const summary = render(dockEl({ contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 }, onCompact: noop }));
		const one = [...summary.container.querySelectorAll("[data-hud-context-map] [data-hud-ctx-segment]")];
		expect(one).toHaveLength(1);
		expect(one[0]?.getAttribute("style")).toContain("--color-muted");
		summary.rerender(dockEl({ contextUsage: { tokens: 150_000, contextWindow: 200_000, percent: 75 }, onCompact: noop }));
		expect(
			summary.container.querySelector("[data-hud-context-map] [data-hud-ctx-segment]")?.getAttribute("style"),
		).toContain("--color-yellow");
		summary.rerender(dockEl({ contextUsage: { tokens: 180_000, contextWindow: 200_000, percent: 90 }, onCompact: noop }));
		expect(
			summary.container.querySelector("[data-hud-context-map] [data-hud-ctx-segment]")?.getAttribute("style"),
		).toContain("--color-red");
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

	it("degrades gracefully on older nodes without telemetry: shows only context and leaves absent parts out", () => {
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
		expect(container.querySelector("[data-hud-context-map]")).not.toBeNull();
		expect(txt(container, "[data-hud-ctx-pct]")).toBe("25%");
		for (const absent of [
			"[data-hud-tps]",
			"[data-hud-ttft]",
			"[data-hud-wf-trigger]",
			"[data-hud-tools-trigger]",
			"[data-hud-tokens-trigger]",
			"[data-hud-cost-trigger]",
		])
			expect(container.querySelector(absent), absent).toBeNull();
		click(container, "[data-hud-telemetry-trigger]");
		expect(document.querySelector("[data-hud-telemetry-popover]")).not.toBeNull();
		fireEvent.click(q(container, "[data-hud-collapse]"));
		expect(container.querySelector("[data-hud-context-ring]")).not.toBeNull();
		expect(txt(container, "[data-hud-ctx-pct]")).toBe("25%");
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

	it("reaches every usage panel from the strip parts and from the collapsed ring switcher", async () => {
		const { container } = render(dockEl({ thinking: "high", serviceTier: "fast", telemetry: SAMPLE_TELEMETRY, onCompact: noop }));
		const stripPairs = [
			["[data-hud-wf-trigger]", "[data-hud-waterfall-popover]"],
			["[data-hud-telemetry-trigger]", "[data-hud-telemetry-popover]"],
			["[data-hud-tools-trigger]", "[data-hud-tools-popover]"],
			["[data-hud-tokens-trigger]", "[data-hud-token-popover]"],
			["[data-hud-cost-trigger]", "[data-hud-cost-popover]"],
		] as const;
		for (const [triggerSel, popoverSel] of stripPairs) {
			const trigger = q<HTMLButtonElement>(container, triggerSel);
			fireEvent.click(trigger);
			await waitFor(() => expect(document.querySelector(popoverSel), popoverSel).not.toBeNull());
			fireEvent.click(trigger);
			await waitFor(() => expect(document.querySelector(popoverSel), popoverSel).toBeNull());
		}
		fireEvent.click(q(container, "[data-hud-collapse]"));
		const ring = q<HTMLButtonElement>(container, "[data-hud-telemetry-trigger]");
		fireEvent.click(ring);
		await waitFor(() => expect(document.querySelector("[data-hud-ring-switcher]")).not.toBeNull());
		for (const [panel, popoverSel] of [
			["waterfall", "[data-hud-waterfall-popover]"],
			["tools", "[data-hud-tools-popover]"],
			["tokens", "[data-hud-token-popover]"],
			["cost", "[data-hud-cost-popover]"],
			["context", "[data-hud-telemetry-popover]"],
		] as const) {
			fireEvent.click(await waitFor(() => q(document, `[data-hud-ring-panel="${panel}"]`)));
			await waitFor(() => expect(document.querySelector(popoverSel), popoverSel).not.toBeNull());
		}
	});

	it("keeps every open composer on one strip state through the workspace store", () => {
		const store = new WorkspaceShellStore({
			routeView: "workspace",
			hasNodeTarget: true,
			layout: { ...LAYOUT_DEFAULTS },
		});
		const { container } = render(
			<WorkspaceShellProvider store={store}>
				<ComposerDock providers={PROVIDERS} provider="anthropic" modelId="claude-fable-5-2" telemetry={SAMPLE_TELEMETRY} onCompact={noop} onSubmit={noop} />
				<ComposerDock providers={PROVIDERS} provider="anthropic" modelId="claude-fable-5-2" telemetry={SAMPLE_TELEMETRY} onCompact={noop} onSubmit={noop} />
			</WorkspaceShellProvider>,
		);
		const collapses = container.querySelectorAll<HTMLButtonElement>("[data-hud-collapse]");
		expect(collapses).toHaveLength(2);
		fireEvent.click(collapses[0]!);
		expect(container.querySelectorAll("[data-hud-variant='ring']")).toHaveLength(2);
		expect(container.querySelectorAll("[data-hud-variant='strip']")).toHaveLength(0);
		expect(store.getState().layout.usageStripOpen).toBe(false);
		fireEvent.click(q<HTMLButtonElement>(container, "[data-hud-telemetry-trigger]"));
		fireEvent.click(q<HTMLButtonElement>(document, "[data-hud-show-strip]"));
		expect(container.querySelectorAll("[data-hud-variant='strip']")).toHaveLength(2);
		const rings = [...container.querySelectorAll("[data-hud-variant='ring']")];
		expect(rings).toHaveLength(2);
		for (const ring of rings) expect(ring.className).toContain("@[480px]:hidden");
		expect(store.getState().layout.usageStripOpen).toBe(true);
	});

	it("toggles the strip by shortcut without moving focus, caret, draft or scroll", () => {
		function Harness() {
			const [store] = useState(
				() =>
					new WorkspaceShellStore({
						routeView: "workspace",
						hasNodeTarget: true,
						layout: { ...LAYOUT_DEFAULTS },
					}),
			);
			const commands = useRef<PageCommands>({
				"usage.toggle": () => store.setLayout({ usageStripOpen: !store.getState().layout.usageStripOpen }),
			});
			useKeyDispatch(commands);
			return (
				<WorkspaceShellProvider store={store}>
					<div data-scroll-container="" style={{ height: 200, overflow: "auto" }}>
						<div style={{ height: 900 }} />
						<ComposerDock
							providers={PROVIDERS}
							provider="anthropic"
							modelId="claude-fable-5-2"
							telemetry={SAMPLE_TELEMETRY}
							onCompact={noop}
							onSubmit={noop}
						/>
					</div>
				</WorkspaceShellProvider>
			);
		}
		const { container } = render(<Harness />);
		const textarea = q<HTMLTextAreaElement>(container, "[data-composer-textarea]");
		fireEvent.change(textarea, { target: { value: "Keep my draft" } });
		textarea.focus();
		textarea.setSelectionRange(2, 6);
		const outer = q<HTMLDivElement>(container, "[data-scroll-container]");
		textarea.scrollTop = 12;
		outer.scrollTop = 40;
		expect(container.querySelector("[data-hud-variant='strip']")).not.toBeNull();

		const chord = currentKeymap().bindings.get("usage.toggle")![0]!;
		const eventInit = {
			key: chord.key,
			code: `Key${chord.key.toUpperCase()}`,
			metaKey: chord.meta,
			ctrlKey: chord.ctrl,
			altKey: chord.alt,
			shiftKey: chord.shift,
		};
		expect(fireEvent.keyDown(textarea, eventInit)).toBe(false);
		expect(container.querySelector("[data-hud-variant='ring']")).not.toBeNull();
		expect(document.activeElement).toBe(textarea);
		expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([2, 6]);
		expect(textarea.value).toBe("Keep my draft");
		expect(textarea.scrollTop).toBe(12);
		expect(outer.scrollTop).toBe(40);

		expect(fireEvent.keyDown(textarea, eventInit)).toBe(false);
		expect(container.querySelector("[data-hud-variant='strip']")).not.toBeNull();
		expect(document.activeElement).toBe(textarea);
		expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([2, 6]);
	});

	it("switches by composer width: strip and small ring when shown, large ring and compact meter when collapsed", async () => {
		const callbacks: ResizeObserverCallback[] = [];
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(cb: ResizeObserverCallback) {
					callbacks.push(cb);
				}
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		const { container } = render(dockEl({ telemetry: SAMPLE_TELEMETRY, onCompact: noop }));
		const strip = q(container, "[data-hud-variant='strip']");
		expect(strip.className).toContain("@max-[480px]:hidden");
		const smallRing = q(container, "[data-hud-variant='ring']");
		expect(smallRing.className).toContain("@[480px]:hidden");
		const ringButton = q<HTMLButtonElement>(smallRing, "[data-hud-context-ring]");
		expect(ringButton.getAttribute("aria-label")).toContain("39%");
		expect(ringButton.getAttribute("data-tip")).toContain("39%");
		expect(q(smallRing, "[data-hud-ctx-pct]").className).toContain("@max-[320px]:hidden");
		const stripHtml = strip.innerHTML;
		for (const cls of ["@max-[440px]:hidden", "@max-[400px]:hidden", "@max-[360px]:hidden", "@max-[310px]:hidden"])
			expect(stripHtml, cls).not.toContain(cls);
		expect(q(strip, "[data-hud-ttft]").className).toContain("@max-[620px]:hidden");
		expect(q(strip, "[data-hud-tool-duration]").className).toContain("@max-[560px]:hidden");
		// Speed group: curve to number 6px, number to unit 4px, spare after the unit before TTFT (6px gap).
		expect(q(strip, "[data-hud-wf-trigger] > span").className).toContain("gap-1.5");
		expect(q(strip, "[data-hud-tps]").parentElement?.className).toContain("gap-1");
		const wfChildren = [...q(strip, "[data-hud-wf-trigger]").children];
		const spareIndex = wfChildren.findIndex((el) => el.getAttribute("data-hud-spare") === "tps");
		const ttftIndex = wfChildren.findIndex((el) => el.hasAttribute("data-hud-ttft"));
		expect(spareIndex).toBeGreaterThanOrEqual(0);
		expect(ttftIndex).toBeGreaterThan(spareIndex);
		expect(q(strip, "[data-hud-ttft]").className).toContain("ml-1.5");
		expect(q(strip, "[data-hud-ttft] span:last-child").className).toContain("min-w-[5ch]");
		// The strip's content starts where the composer text below starts.
		expect(q(strip, ":scope > div").style.paddingLeft).toBe("10px");

		const textarea = q<HTMLTextAreaElement>(container, "[data-composer-textarea]");
		fireEvent.change(textarea, { target: { value: "Keep me" } });
		textarea.focus();
		textarea.setSelectionRange(1, 4);
		fireEvent.click(ringButton);
		await waitFor(() => expect(document.querySelector("[data-hud-usage-popover]")).not.toBeNull());
		expect(document.querySelector("[data-hud-show-strip]")).toBeNull();
		act(() => {
			for (const cb of callbacks) {
				cb(
					[{ target: container.querySelector("[data-composer-dock]")!, contentRect: { width: 400 } } as unknown as ResizeObserverEntry],
					{} as ResizeObserver,
				);
			}
		});
		expect(document.querySelector("[data-hud-usage-popover]")).toBeNull();
		expect(document.activeElement).toBe(textarea);
		expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([1, 4]);
		expect(textarea.value).toBe("Keep me");

		fireEvent.click(q(container, "[data-hud-collapse]"));
		expect(q(container, "[data-hud-variant='ring']").className).toContain("@max-[480px]:hidden");
	});

	it("keeps one ring popover mounted while tabs swap panels and returns focus to the ring on Escape", async () => {
		const { container } = render(<ContextTelemetryTrigger variant="ring" telemetry={SAMPLE_TELEMETRY} onToggleUsage={noop} />);
		const ring = q<HTMLButtonElement>(container, "[data-hud-context-ring]");
		ring.focus();
		fireEvent.click(ring);
		await waitFor(() => expect(document.querySelector("[data-hud-usage-popover]")).not.toBeNull());
		const popover = q(document, "[data-hud-usage-popover]");
		expect(ring.getAttribute("aria-expanded")).toBe("true");
		const contextTab = await waitFor(() => q<HTMLButtonElement>(document, '[data-hud-ring-panel="context"]'));
		contextTab.focus();
		fireEvent.click(contextTab);
		await waitFor(() => expect(q(document, "[data-hud-usage-popover]").hasAttribute("data-hud-telemetry-popover")).toBe(true));
		expect(document.querySelector("[data-hud-usage-popover]")).toBe(popover);
		expect(document.activeElement).toBe(contextTab);
		expect(ring.getAttribute("aria-expanded")).toBe("true");
		fireEvent.keyDown(contextTab, { key: "ArrowLeft" });
		await waitFor(() => expect(document.querySelector("[data-hud-usage-popover]")?.hasAttribute("data-hud-cost-popover")).toBe(true));
		expect(document.activeElement?.getAttribute("data-hud-ring-panel")).toBe("cost");
		fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
		await waitFor(() => expect(document.querySelector("[data-hud-usage-popover]")).toBeNull());
		expect(document.activeElement).toBe(ring);
		expect(ring.getAttribute("aria-expanded")).toBe("false");
	});

	it("shows only reported cost and savings, with <$0.001 below a tenth of a cent", () => {
		const noCost: AgentTelemetrySnapshot = {
			...SAMPLE_TELEMETRY,
			usage: { ...SAMPLE_TELEMETRY.usage!, costUsd: undefined, cacheSavedUsd: undefined },
		};
		const view = render(dockEl({ provider: "gateway", modelId: "unmatched", telemetry: noCost, onCompact: noop }));
		expect(view.container.querySelector("[data-hud-cost-trigger]")).toBeNull();
		expect(view.container.querySelector("[data-hud-cost]")).toBeNull();
		fireEvent.click(q(view.container, "[data-hud-tokens-trigger]"));
		const tokenPanel = q(document, "[data-hud-token-breakdown]");
		expect(tokenPanel.textContent).toContain("Cached Write");
		expect(tokenPanel.textContent).toContain("6.3k");
		expect(tokenPanel.textContent).toContain("Input");
		expect(tokenPanel.textContent).toContain("12.1k");
		view.unmount();

		const tiny = render(
			dockEl({
				telemetry: { ...SAMPLE_TELEMETRY, usage: { ...SAMPLE_TELEMETRY.usage!, costUsd: 0.0002, cacheSavedUsd: undefined } },
				onCompact: noop,
			}),
		);
		expect(txt(tiny.container, "[data-hud-cost]")).toBe("<$0.001");
		expect(q(tiny.container, "[data-hud-cost-trigger]").getAttribute("aria-label")).toContain("<$0.001");
		fireEvent.click(q(tiny.container, "[data-hud-cost-trigger]"));
		const costPanel = q(document, "[data-hud-cost-breakdown]");
		expect(costPanel.textContent).toContain("Session Total");
		expect(costPanel.textContent).not.toContain("Cache Savings");
	});

	it("draws the context bar with its real share, no minima, and omits an unknown window", () => {
		const semantic: AgentTelemetrySnapshot = {
			...SAMPLE_TELEMETRY,
			contextBreakdown: {
				window: 1_000_000,
				systemPrompt: 12_000,
				toolDefinitions: 8_000,
				userMessages: 4_800,
				assistantText: 10_000,
				toolCalls: 3_000,
				toolResults: 14_000,
				thinking: 3_000,
			},
		};
		const view = render(dockEl({ telemetry: semantic, onCompact: noop }));
		const fill = q(view.container, "[data-hud-context-map] [data-hud-ctx-fill]");
		expect(fill.getAttribute("style")).toContain("5.48%");
		const segs = [...fill.querySelectorAll("[data-hud-ctx-segment]")];
		expect(segs.map((el) => el.getAttribute("data-hud-ctx-segment"))).toEqual([
			"systemPrompt",
			"toolDefinitions",
			"userMessages",
			"assistantText",
			"toolCalls",
			"toolResults",
			"thinking",
		]);
		expect(segs[0]?.getAttribute("style")).toContain("--color-muted");
		for (const seg of segs) expect(seg.className).not.toContain("min-w-[");
		view.unmount();

		const unknown = render(dockEl({ contextUsage: { tokens: 1_000, contextWindow: 0, percent: 0 }, onCompact: noop }));
		expect(unknown.container.querySelector("[data-hud-ctx-fill]")).toBeNull();
		expect(unknown.container.querySelector("[data-hud-ctx-pct]")).toBeNull();
		fireEvent.click(q(unknown.container, "[data-hud-telemetry-trigger]"));
		const panel = q(document, "[data-hud-context-breakdown]");
		expect(panel.textContent).toContain("Active context");
		expect(panel.textContent).not.toContain("free");
		expect(document.querySelector("[data-hud-context-bar]")).toBeNull();
		unknown.unmount();

		const fractional = render(dockEl({ contextUsage: { tokens: 149_200, contextWindow: 200_000, percent: 74.6 }, onCompact: noop }));
		const trigger = q<HTMLButtonElement>(fractional.container, "[data-hud-telemetry-trigger]");
		expect(txt(trigger, "[data-hud-ctx-pct]")).toBe("75%");
		expect(trigger.className).toContain("text-muted");
		expect(trigger.className).not.toContain("text-yellow");
		expect(q(fractional.container, "[data-hud-context-map] [data-hud-ctx-segment]").getAttribute("style")).toContain("--color-muted");
		fractional.rerender(dockEl({ contextUsage: { tokens: 150_000, contextWindow: 200_000, percent: 75 }, onCompact: noop }));
		expect(q(fractional.container, "[data-hud-telemetry-trigger]").className).toContain("text-yellow");
		expect(q(fractional.container, "[data-hud-context-map] [data-hud-ctx-segment]").getAttribute("style")).toContain("--color-yellow");
		fractional.rerender(dockEl({ contextUsage: { tokens: 180_000, contextWindow: 200_000, percent: 90 }, onCompact: noop }));
		expect(q(fractional.container, "[data-hud-telemetry-trigger]").className).toContain("text-red");
		expect(q(fractional.container, "[data-hud-context-map] [data-hud-ctx-segment]").getAttribute("style")).toContain("--color-red");
	});

	it("includes readings in accessible names and opens no panel without data", () => {
		const view = render(dockEl({ telemetry: SAMPLE_TELEMETRY, onCompact: noop }));
		expect(q(view.container, "[data-hud-wf-trigger]").getAttribute("aria-label")).toContain("84 tok/s");
		expect(q(view.container, "[data-hud-wf-trigger]").getAttribute("aria-label")).toContain("TTFT 620ms");
		expect(q(view.container, "[data-hud-tools-trigger]").getAttribute("aria-label")).toContain("11 calls");
		expect(q(view.container, "[data-hud-tools-trigger]").getAttribute("aria-label")).toContain("7.9s");
		expect(q(view.container, "[data-hud-tools-trigger]").getAttribute("aria-label")).toContain("1 error");
		expect(q(view.container, "[data-hud-tokens-trigger]").getAttribute("aria-label")).toContain("82.6k tokens");
		expect(q(view.container, "[data-hud-cost-trigger]").getAttribute("aria-label")).toContain("$0.56");
		expect(q(view.container, "[data-hud-context-map]").getAttribute("aria-label")).toContain("39%");
		view.unmount();

		const rateOnly = render(dockEl({ telemetry: { tokensPerSec: 72, sparkline: [40, 72] }, onCompact: noop }));
		expect(txt(rateOnly.container, "[data-hud-tps]")).toBe("72");
		expect(rateOnly.container.querySelector("[data-hud-wf-trigger]")).toBeNull();
		fireEvent.click(q(rateOnly.container, "[data-hud-speed-meter]"));
		expect(document.querySelector("[data-hud-waterfall-popover]")).toBeNull();
		rateOnly.unmount();
		const ringOnly = render(<ContextTelemetryTrigger variant="ring" telemetry={{ tokensPerSec: 72 }} />);
		expect(ringOnly.container.querySelector("[data-hud-context-ring]")).toBeNull();
		ringOnly.unmount();

		const turnsOnly = render(dockEl({ telemetry: { turns: SAMPLE_TELEMETRY.turns }, onCompact: noop }));
		const gaugeTrigger = q<HTMLButtonElement>(turnsOnly.container, "[data-hud-wf-trigger]");
		expect(gaugeTrigger.getAttribute("aria-label")).toContain("Inspect live turn waterfall");
		fireEvent.click(gaugeTrigger);
		expect(document.querySelector("[data-hud-waterfall-popover]")?.textContent).not.toContain("No turns recorded yet");
		turnsOnly.unmount();

		const ttftOnly = render(dockEl({ telemetry: { ttftMs: 280, turns: SAMPLE_TELEMETRY.turns }, onCompact: noop }));
		expect(ttftOnly.container.querySelector("[data-hud-wf-trigger]")).not.toBeNull();
		expect(q(ttftOnly.container, "[data-hud-ttft]").className).not.toContain("@max-[620px]:hidden");
		ttftOnly.unmount();

		const totalOnly = render(
			dockEl({
				telemetry: { usage: { input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 15 } },
				onCompact: noop,
			}),
		);
		fireEvent.click(q(totalOnly.container, "[data-hud-tokens-trigger]"));
		expect(q(document, "[data-hud-token-breakdown]").textContent).not.toContain("cached");
	});

	it("reserves spare width at the end of changing groups", () => {
		const view = render(dockEl({ telemetry: SAMPLE_TELEMETRY, onCompact: noop }));
		expect(q(view.container, "[data-hud-total-tokens]").className).toContain("min-w-[6ch]");
		expect(q(view.container, "[data-hud-cost]").className).toContain("min-w-[7ch]");
		expect(q(view.container, '[data-hud-spare="tps"]')).not.toBeNull();
		expect(q(view.container, '[data-hud-spare="tools-count"]')).not.toBeNull();
		expect(q(view.container, '[data-hud-spare="tools-duration"]')).not.toBeNull();
	});

	it("toggles once on key repeat, including after rebinding", () => {
		const toggles = vi.fn();
		function Harness() {
			const commands = useRef<PageCommands>({ "usage.toggle": toggles });
			useKeyDispatch(commands);
			return null;
		}
		render(<Harness />);
		const chord = currentKeymap().bindings.get("usage.toggle")![0]!;
		const event = {
			key: chord.key,
			code: `Key${chord.key.toUpperCase()}`,
			metaKey: chord.meta,
			ctrlKey: chord.ctrl,
			altKey: chord.alt,
			shiftKey: chord.shift,
		};
		fireEvent.keyDown(window, event);
		fireEvent.keyDown(window, { ...event, repeat: true });
		expect(toggles).toHaveBeenCalledTimes(1);
		saveKeySettings(JSON.stringify({ bindings: { "usage.toggle": "F8" } }));
		try {
			fireEvent.keyDown(window, { key: "F8", code: "F8" });
			fireEvent.keyDown(window, { key: "F8", code: "F8", repeat: true });
			expect(toggles).toHaveBeenCalledTimes(2);
		} finally {
			saveKeySettings(null);
		}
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
	it("renders Subagents, collapsed Chatrooms, and collapsed Changes rows with unread badge, last sender/preview, and click handler", () => {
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
					workers: [
						{ id: "sub-1", kind: "agent", role: "token-auditor", description: "Audit tokens", status: "running", updatedAt: Date.now() - 60_000 },
					],
					herderRuns: [],
					councils: [],
				}}
				changedFiles={[{ path: "src/auth.ts", insertions: 28, deletions: 9 }]}
				worktreeDiffStat={{ added: 28, removed: 9, files: 1 }}
			/>,
		);
		const card = q(container, "[data-floating-highlights]");
		const h3s = [...card.querySelectorAll("h3")];
		expect(h3s.map((h) => h.textContent)).toEqual(["Subagents"]);
		for (const heading of h3s) expect(heading.className).not.toContain("uppercase");
		expect(card.textContent).not.toContain("·");

		const chatroomsRow = q<HTMLButtonElement>(card, '[data-highlights-summary="chatrooms"]');
		expect(chatroomsRow.textContent).toContain("Chatrooms");
		expect(chatroomsRow.textContent).toContain("2");
		expect(txt(card, "[data-chatrooms-header-unread='2']")).toBe("2 new");
		expect(card.querySelector("[data-highlights-chatroom]")).toBeNull();
		fireEvent.click(chatroomsRow);
		expect(card.getAttribute("data-inspector-mode")).toBe("chatrooms");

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

	it("keeps Changes collapsed on overview and lists every file with sans-serif rows and per-file stats in the in-card drilldown", () => {
		const manyFiles = Array.from({ length: 6 }, (_, i) => ({ path: `src/file-${i + 1}.ts`, insertions: 10 + i, deletions: 2 + i }));
		const { container } = render(
			<FloatingHighlightsCard
				open
				onClose={noop}
				changedFiles={manyFiles}
				worktreeDiffStat={{ added: 75, removed: 27, files: 6 }}
			/>,
		);
		const card = q(container, "[data-floating-highlights]");
		const summaryRow = q<HTMLButtonElement>(card, '[data-highlights-summary="changes"]');
		expect(summaryRow.textContent).toContain("+75 −27");
		expect(card.querySelectorAll("[data-highlights-file]")).toHaveLength(0);
		fireEvent.click(summaryRow);
		const view = q(card, "[data-inspector-changes-view]");
		expect(view).not.toBeNull();
		const rows = view.querySelectorAll<HTMLButtonElement>("[data-highlights-file]");
		expect(rows).toHaveLength(6);
		expect(rows[0]?.innerHTML).not.toContain("font-reading");
		expect(rows[0]?.innerHTML).toContain("data-file-icon");
		expect(rows[0]?.textContent).toContain("+10 −2");
		const perFileStat = rows[0]?.querySelector("span:last-child");
		expect(perFileStat?.className).toContain("text-muted");
		expect(perFileStat?.className).not.toContain("text-subtle");
		expect(perFileStat?.className).not.toContain("text-green");
	});

	it("shows all 5 changed files in the drilldown without folding", () => {
		const fiveFiles = Array.from({ length: 5 }, (_, i) => ({ path: `src/file-${i + 1}.ts`, insertions: 4, deletions: 1 }));
		const { container } = render(<FloatingHighlightsCard open onClose={noop} changedFiles={fiveFiles} />);
		const card = q(container, "[data-floating-highlights]");
		const summaryRow = q<HTMLButtonElement>(card, '[data-highlights-summary="changes"]');
		expect(summaryRow.textContent).toContain("5");
		expect(card.querySelectorAll("[data-highlights-file]")).toHaveLength(0);
		fireEvent.click(summaryRow);
		expect(card.querySelectorAll("[data-highlights-file]")).toHaveLength(5);
		expect(q(card, '[data-highlights-see-all="changes"]')).toBeNull();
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
		click(container, '[data-highlights-summary="chatrooms"]');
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
		click(container, '[data-highlights-summary="chatrooms"]');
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
		click(container, '[data-highlights-summary="chatrooms"]');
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

	it("shows the strip when expanded and today's compact meter when collapsed, hiding it below 75% and toning amber/red at 75/90 without moving Stop", () => {
		const { container, rerender } = render(
			dockEl({ compact: true, contextUsage: { tokens: 100_000, contextWindow: 200_000, percent: 50 }, running: true }),
		);
		expect(container.querySelector("[data-hud-variant='strip']")).not.toBeNull();
		expect(container.querySelector("[data-context-usage-meter]")).toBeNull();
		expect(container.querySelector("[data-composer-stop]")).not.toBeNull();

		fireEvent.click(q(container, "[data-hud-collapse]"));
		expect(q(container, "[data-hud-variant='ring']").className).toContain("@max-[480px]:hidden");
		expect(container.querySelector("[data-context-usage-meter]")).toBeNull();
		expect(container.querySelector("[data-composer-stop]")).not.toBeNull();

		rerender(dockEl({ compact: true, contextUsage: { tokens: 150_000, contextWindow: 200_000, percent: 75 }, running: true }));
		const ring75 = q(container, "[data-context-usage-meter]")!;
		expect(ring75.className).toContain("text-yellow");
		expect(ring75.className).toContain("@[480px]:hidden");
		expect(q(ring75, "span:last-child").className).toContain("@[320px]:inline");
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
