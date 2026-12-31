import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ComposerDock, detectAutocompleteTrigger, type HarnessSlashCommand } from "../src/nodes/workspace/ComposerDock";
import { ModelPickerPopover } from "../src/nodes/workspace/ModelPickerPopover";
import { ModeStatusPill } from "../src/nodes/workspace/ModeStatusPill";
import {
	findModelMetadata,
	formatContextWindow,
	formatModelKey,
	type HarnessModelProvider,
	loadModelPreferences,
	MAX_FAVORITE_MODELS,
	MAX_RECENT_MODELS,
	MODEL_PREFS_STORAGE_KEY,
	parseModelKey,
	recordRecentModel,
	saveLastSelection,
	toggleFavoriteModel,
} from "../src/nodes/workspace/modelPreferences";
import { buildLanguageSwitchCommand, resolveSessionLanguage } from "../src/nodes/workspace/sessionLanguage";
import { cycleThinkingLevel, ThinkingEffortPicker } from "../src/nodes/workspace/ThinkingEffortPicker";

beforeAll(() => {
	Element.prototype.scrollIntoView = () => {};
});

const SAMPLE_PROVIDERS: HarnessModelProvider[] = [
	{
		providerId: "anthropic",
		name: "Anthropic",
		configured: true,
		models: [
			{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 },
			{ id: "claude-haiku-3-5", name: "Claude 3.5 Haiku", reasoning: false, contextWindow: 200_000 },
		],
	},
	{
		providerId: "openai",
		name: "OpenAI",
		configured: true,
		models: [
			{ id: "gpt-5", name: "GPT-5", reasoning: true, contextWindow: 400_000 },
			{ id: "gpt-4o-mini", name: "GPT-4o Mini", reasoning: false, contextWindow: 128_000 },
		],
	},
	{
		providerId: "google",
		name: "Google Gemini",
		configured: false,
		models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", reasoning: true, contextWindow: 1_000_000 }],
	},
];

const SAMPLE_FILES = [
	"apps/web/src/nodes/workspace/ComposerDock.tsx",
	"apps/web/src/nodes/workspace/ModelPickerPopover.tsx",
	"apps/web/src/nodes/workspace/WorklogGroup.tsx",
	"apps/web/src/nodes/workspace/DraftThreadView.tsx",
	"apps/web/src/styles.css",
	"packages/protocol/src/protocol.ts",
	"packages/pika-node/src/agent-host.ts",
	"docs/specs/DESIGN_SYSTEM.md",
	"README.md",
	"AGENTS.md",
	"Cargo.toml",
	"package.json",
];

const SAMPLE_COMMANDS: HarnessSlashCommand[] = [
	{ name: "compact", description: "Compact conversation history", source: "builtin" },
	{ name: "new", description: "Start a fresh session", source: "builtin" },
	{ name: "swarm", description: "Toggle swarm coordination mode", source: "extension" },
	{ name: "goal", description: "Run toward an explicit goal", source: "extension" },
	{ name: "review", description: "Audit current diff", source: "skill" },
];

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);

describe("modelPreferences", () => {
	it("formats and parses model keys including nested slashes", () => {
		expect(formatModelKey("anthropic", "claude-sonnet-4-5")).toBe("anthropic/claude-sonnet-4-5");
		expect(parseModelKey("anthropic/claude-sonnet-4-5")).toEqual({ provider: "anthropic", modelId: "claude-sonnet-4-5" });
		expect(parseModelKey("openrouter/anthropic/claude-sonnet-4")).toEqual({ provider: "openrouter", modelId: "anthropic/claude-sonnet-4" });
		for (const bad of ["invalid", "/leading", "trailing/"]) expect(parseModelKey(bad)).toBeUndefined();
	});

	it("persists last selection, favorites, and MRU recents safely with caps", () => {
		expect(loadModelPreferences()).toEqual({ favorites: [], recents: [] });
		localStorage.setItem(MODEL_PREFS_STORAGE_KEY, "{not-json");
		expect(loadModelPreferences()).toEqual({ favorites: [], recents: [] });

		saveLastSelection({ provider: "anthropic", modelId: "claude-sonnet-4-5", thinking: "high" });
		expect(loadModelPreferences()).toEqual({
			lastModel: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
			lastThinking: "high",
			favorites: [],
			recents: ["anthropic/claude-sonnet-4-5"],
		});

		expect(toggleFavoriteModel("openai", "gpt-5").favorites).toEqual(["openai/gpt-5"]);
		expect(toggleFavoriteModel("openai", "gpt-5").favorites).toEqual([]);

		for (let i = 0; i < MAX_FAVORITE_MODELS + 5; i++) toggleFavoriteModel("prov", `model-${i}`);
		expect(loadModelPreferences().favorites).toHaveLength(MAX_FAVORITE_MODELS);

		for (let i = 0; i < MAX_RECENT_MODELS + 4; i++) recordRecentModel("prov", `recent-${i}`);
		const recents = loadModelPreferences().recents;
		expect(recents).toHaveLength(MAX_RECENT_MODELS);
		expect(recents[0]).toBe(`prov/recent-${MAX_RECENT_MODELS + 3}`);
		recordRecentModel("prov", `recent-${MAX_RECENT_MODELS}`);
		const promoted = loadModelPreferences().recents;
		expect(promoted[0]).toBe(`prov/recent-${MAX_RECENT_MODELS}`);
		expect(new Set(promoted).size).toBe(promoted.length);
	});

	it("looks up rich catalog metadata and formats context windows", () => {
		expect(findModelMetadata(SAMPLE_PROVIDERS, "anthropic", "claude-sonnet-4-5")).toEqual({
			providerId: "anthropic",
			providerName: "Anthropic",
			modelId: "claude-sonnet-4-5",
			modelName: "Claude Sonnet 4.5",
			reasoning: true,
			contextWindow: 200_000,
			configured: true,
		});
		expect(findModelMetadata(SAMPLE_PROVIDERS, undefined, "gpt-4o-mini")?.reasoning).toBe(false);
		expect(findModelMetadata(SAMPLE_PROVIDERS, "unknown", "missing")).toBeUndefined();
		for (const [n, out] of [
			[200_000, "200k"],
			[1_000_000, "1M"],
			[1_500_000, "1.5M"],
			[0, undefined],
		] as const) {
			expect(formatContextWindow(n)).toBe(out);
		}
	});
});

describe("ModelPickerPopover", () => {
	it("shows active model name, searches across providers, toggles favorites, and navigates with keyboard", () => {
		recordRecentModel("openai", "gpt-5");
		const onSelect = vi.fn();
		render(<ModelPickerPopover providers={SAMPLE_PROVIDERS} provider="anthropic" modelId="claude-sonnet-4-5" onSelect={onSelect} />);

		const trigger = q<HTMLButtonElement>("[data-model-picker-trigger]")!;
		expect(trigger.textContent).toContain("Claude Sonnet 4.5");
		fireEvent.click(trigger);

		const popover = q("[data-model-picker-popover]")!;
		const search = q<HTMLInputElement>("[data-model-picker-search]")!;
		expect(document.activeElement).toBe(search);

		expect(q("[data-model-section='recent'] [data-model-context]", popover)?.textContent).toBe("400k");
		const sonnetRow = q("[data-model-row='anthropic/claude-sonnet-4-5']", popover)!;
		expect(q("[data-model-reasoning]", sonnetRow)).not.toBeNull();
		expect(q("[data-model-context]", sonnetRow)?.textContent).toBe("200k");
		expect(sonnetRow.getAttribute("aria-selected")).toBe("true");

		fireEvent.click(q<HTMLButtonElement>("[data-model-favorite-toggle='anthropic/claude-sonnet-4-5']", popover)!);
		expect(onSelect).not.toHaveBeenCalled();
		expect(q("[data-model-section='favorites']", popover)).not.toBeNull();
		expect(loadModelPreferences().favorites).toContain("anthropic/claude-sonnet-4-5");

		fireEvent.change(search, { target: { value: "openai" } });
		expect(q("[data-model-section='recent']", popover)).toBeNull();
		expect(q("[data-model-row='openai/gpt-5']", popover)).not.toBeNull();
		expect(q("[data-model-row='anthropic/claude-haiku-3-5']", popover)).toBeNull();

		fireEvent.keyDown(search, { key: "ArrowDown" });
		fireEvent.keyDown(search, { key: "Enter" });
		expect(onSelect).toHaveBeenCalledWith("openai", "gpt-4o-mini");
		expect(q("[data-model-picker-popover]")).toBeNull();
	});

	it("handles unconfigured providers, Connect provider action, Escape dismissal, and Custom model ID fallback", () => {
		const onSelect = vi.fn();
		const onConnectProvider = vi.fn();
		render(
			<ModelPickerPopover providers={SAMPLE_PROVIDERS} canManageProviders onConnectProvider={onConnectProvider} onSelect={onSelect} />,
		);

		const trigger = q<HTMLButtonElement>("[data-model-picker-trigger]")!;
		expect(trigger.textContent).toContain("Select model");
		fireEvent.click(trigger);

		expect(q("[data-unconfigured-provider='google']")).toBeNull();
		fireEvent.click(q("[data-unconfigured-toggle]")!);
		const uncfg = q("[data-unconfigured-provider='google']")!;
		fireEvent.click(q("[data-connect-provider='google']", uncfg)!);
		expect(onConnectProvider).toHaveBeenCalledWith("google");
		expect(q("[data-model-picker-popover]")).toBeNull();

		fireEvent.click(trigger);
		fireEvent.click(q("[data-model-connect-provider]")!);
		expect(onConnectProvider).toHaveBeenCalledWith();

		fireEvent.click(trigger);
		fireEvent.click(q("[data-model-custom-toggle]")!);
		fireEvent.change(q("[data-custom-provider-input]")!, { target: { value: "ollama" } });
		fireEvent.change(q("[data-custom-model-input]")!, { target: { value: "qwen3-coder" } });
		fireEvent.click(q("[data-custom-model-submit]")!);
		expect(onSelect).toHaveBeenCalledWith("ollama", "qwen3-coder");
		expect(q("[data-model-picker-popover]")).toBeNull();

		fireEvent.click(trigger);
		const search = q<HTMLInputElement>("[data-model-picker-search]")!;
		fireEvent.change(search, { target: { value: "gemini" } });
		expect(q("[data-model-row='google/gemini-2.5-pro']")).not.toBeNull();
		fireEvent.keyDown(search, { key: "Escape" });
		expect(q("[data-model-picker-popover]")).toBeNull();
	});
});

describe("ThinkingEffortPicker", () => {
	it("cycles thinking levels and renders dropdown selection for reasoning models", async () => {
		for (const [inp, out] of [
			[undefined, "minimal"],
			["off", "minimal"],
			["minimal", "low"],
			["low", "medium"],
			["medium", "high"],
			["high", "xhigh"],
			["xhigh", "off"],
			["max", "off"],
		] as const) {
			expect(cycleThinkingLevel(inp)).toBe(out);
		}
		const onChange = vi.fn();
		render(<ThinkingEffortPicker value="medium" reasoningSupported onChange={onChange} />);
		const trigger = q<HTMLButtonElement>("[data-thinking-picker]")!;
		expect(trigger.textContent).toContain("Medium");
		expect(trigger.disabled).toBe(false);
		fireEvent.click(trigger);
		fireEvent.click(await screen.findByText("Extra High"));
		expect(onChange).toHaveBeenCalledWith("xhigh");
	});

	it("previews hovered and keyboard-focused detents in the readout and supports the max detent", async () => {
		const onChange = vi.fn();
		render(<ThinkingEffortPicker value="medium" includeMax reasoningSupported onChange={onChange} />);
		fireEvent.click(q<HTMLButtonElement>("[data-thinking-picker]")!);
		expect(q("[data-thinking-menu]")).not.toBeNull();
		expect(q("[data-thinking-readout-label]")!.textContent).toBe("Medium");
		expect(q("[data-thinking-readout-scale]")!.textContent).toBe("3/6");

		const maxBtn = q<HTMLButtonElement>("[data-thinking-option='max']")!;
		fireEvent.mouseEnter(maxBtn);
		expect(q("[data-thinking-readout-label]")!.textContent).toBe("Max");
		expect(q("[data-thinking-readout-scale]")!.textContent).toBe("MAX");

		const group = maxBtn.parentElement!;
		fireEvent.mouseLeave(group);
		expect(q("[data-thinking-readout-label]")!.textContent).toBe("Medium");

		const medBtn = q<HTMLButtonElement>("[data-thinking-option='medium']")!;
		medBtn.focus();
		fireEvent.keyDown(group, { key: "ArrowRight" });
		expect(document.activeElement).toBe(q("[data-thinking-option='high']"));
		expect(q("[data-thinking-readout-label]")!.textContent).toBe("High");

		fireEvent.click(maxBtn);
		expect(onChange).toHaveBeenCalledWith("max");
		expect(q("[data-thinking-menu]")).toBeNull();
	});

	it("renders a disabled quiet indicator when reasoningSupported is explicitly false", () => {
		render(<ThinkingEffortPicker value="high" reasoningSupported={false} onChange={vi.fn()} />);
		const trigger = q<HTMLButtonElement>("[data-thinking-picker]")!;
		expect(trigger.disabled).toBe(true);
		expect(trigger.dataset.thinkingUnsupported).toBe("true");
		expect(trigger.textContent).toContain("No thinking");
		fireEvent.click(trigger);
		expect(q("[data-thinking-menu]")).toBeNull();
	});
});

describe("ModeStatusPill", () => {
	it("omits removed Interactive/Selfdrive dropdown, displays neutral runtime mode chips, and shows botPermissionMode badge", () => {
		const { rerender } = render(<ModeStatusPill sessionModes={["goal", "herder"]} />);

		expect(q("[data-mode-pill]")).toBeNull();

		const goalChip = q("[data-runtime-mode='goal']")!;
		const herderChip = q("[data-runtime-mode='herder']")!;
		expect(goalChip.textContent).toBe("Goal");
		expect(goalChip.dataset.tip).toContain("Goal mode");
		expect(herderChip.textContent).toBe("Herder");
		expect(herderChip.dataset.tip).toContain("Herder workflow");

		rerender(<ModeStatusPill sessionModes={[]} botPermissionMode="propose-only" />);
		const botPill = q("[data-bot-permission-pill='propose-only']")!;
		expect(botPill).not.toBeNull();
		expect(botPill.textContent).toContain("Propose only");

		rerender(<ModeStatusPill sessionModes={[]} />);
		expect(q("[data-mode-status-bar]")).toBeNull();
	});

	it("renders a clickable Board done/total chip without middle dots and supports inline Swarm disable", () => {
		const onToggleSwarm = vi.fn();
		const onOpenBoard = vi.fn();
		const { rerender } = render(<ModeStatusPill sessionModes={[]} onToggleSwarm={onToggleSwarm} onOpenBoard={onOpenBoard} />);

		expect(q("[data-swarm-chip]")).toBeNull();
		expect(q("[data-mode-pill]")).toBeNull();

		rerender(
			<ModeStatusPill
				sessionModes={["swarm"]}
				onToggleSwarm={onToggleSwarm}
				onOpenBoard={onOpenBoard}
				orchestrationState={{
					version: 1,
					sessionId: "sess-1",
					updatedAt: 1_765_152_000_000,
					swarmActive: true,
					board: {
						version: 1,
						sessionId: "sess-1",
						updatedAt: 1_765_152_000_000,
						cards: [
							{ id: "c1", title: "Blocked task", status: "blocked", agent: "auditor", updatedAt: 1 },
							{ id: "c2", title: "Doing task A", status: "doing", agent: "builder-1", updatedAt: 2 },
							{ id: "c3", title: "Doing task B", status: "doing", agent: "builder-2", updatedAt: 3 },
						],
					},
					workers: [],
					herderRuns: [],
					councils: [],
				}}
			/>,
		);

		const boardChip = q<HTMLButtonElement>("[data-board-chip]")!;
		expect(boardChip.dataset.swarmBlocked).toBe("1");
		expect(boardChip.dataset.boardDone).toBe("0");
		expect(boardChip.dataset.boardTotal).toBe("3");
		expect(boardChip.textContent).toContain("Board 0/3");
		expect(boardChip.textContent).not.toContain("·");
		fireEvent.click(boardChip);
		expect(onOpenBoard).toHaveBeenCalledTimes(1);

		const swarmOffBtn = q<HTMLButtonElement>("[data-mode-option='swarm']")!;
		expect(swarmOffBtn).not.toBeNull();
		fireEvent.click(swarmOffBtn);
		expect(onToggleSwarm).toHaveBeenCalledWith(false);
	});
});

describe("ComposerDock", () => {
	it("detects @file and /slash triggers accurately without false positives on email addresses", () => {
		expect(detectAutocompleteTrigger("@app", 4)).toEqual({ kind: "file", query: "app", start: 0, end: 4 });
		expect(detectAutocompleteTrigger("check @src/foo", 14)).toEqual({ kind: "file", query: "src/foo", start: 6, end: 14 });
		expect(detectAutocompleteTrigger("email user@example.com", 22)).toBeNull();
		expect(detectAutocompleteTrigger("/comp", 5)).toEqual({ kind: "slash", query: "comp", start: 0, end: 5 });
		expect(detectAutocompleteTrigger("hello /comp", 11)).toBeNull();
		expect(detectAutocompleteTrigger("/compact now", 12)).toBeNull();
	});

	it("supports @file mention autocomplete with fuzzy filtering, keyboard navigation, insertion, and Escape dismissal", () => {
		const onSubmit = vi.fn();
		render(<ComposerDock providers={SAMPLE_PROVIDERS} filePaths={SAMPLE_FILES} availableCommands={SAMPLE_COMMANDS} onSubmit={onSubmit} />);
		const textarea = q<HTMLTextAreaElement>("[data-composer-textarea]")!;

		fireEvent.change(textarea, { target: { value: "Inspect @dock", selectionStart: 13 } });
		expect(within(q("[data-composer-autocomplete='file']")!).getByText("ComposerDock.tsx")).toBeTruthy();

		fireEvent.keyDown(textarea, { key: "Enter" });
		expect(onSubmit).not.toHaveBeenCalled();
		expect(textarea.value).toBe("Inspect @apps/web/src/nodes/workspace/ComposerDock.tsx ");
		expect(q("[data-composer-autocomplete]")).toBeNull();

		fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } });
		expect(q("[data-composer-autocomplete='file']")!.querySelectorAll("[data-autocomplete-option]").length).toBe(10);
		fireEvent.keyDown(textarea, { key: "Escape" });
		expect(q("[data-composer-autocomplete]")).toBeNull();
	});

	it("supports / slash-command autocomplete and Tab/Enter completion", () => {
		const onSubmit = vi.fn();
		render(<ComposerDock providers={SAMPLE_PROVIDERS} availableCommands={SAMPLE_COMMANDS} onSubmit={onSubmit} />);
		const textarea = q<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "/sw", selectionStart: 3 } });

		const popup = q("[data-composer-autocomplete='slash']")!;
		expect(popup.textContent).toContain("/swarm");
		expect(popup.textContent).toContain("Toggle swarm coordination mode");
		fireEvent.keyDown(textarea, { key: "Tab" });
		expect(onSubmit).not.toHaveBeenCalled();
		expect(textarea.value).toBe("/swarm ");
		expect(q("[data-composer-autocomplete]")).toBeNull();
	});

	it("renders dismissible error banner, ContextUsageMeter, Send/Stop/Steer transitions, and keyboard shortcuts", async () => {
		const [onSubmit, onAbort, onDismissError, onCompact, onThinkingChange] = [vi.fn(async () => {}), vi.fn(), vi.fn(), vi.fn(), vi.fn()];
		const baseProps = {
			providers: SAMPLE_PROVIDERS,
			provider: "anthropic",
			modelId: "claude-sonnet-4-5",
			thinking: "medium" as const,
			onSelectModel: () => {},
			onThinkingChange,
			onSubmit,
			onAbort,
		};

		const { rerender } = render(
			<ComposerDock
				{...baseProps}
				contextUsage={{ tokens: 84_000, contextWindow: 200_000, percent: 42 }}
				onCompact={onCompact}
				error="Nothing to compact (session too small)"
				onDismissError={onDismissError}
				running={false}
			/>,
		);

		expect(q("[data-composer-diff-bar]")).toBeNull();
		const alert = q("[data-composer-error]")!;
		expect(alert.getAttribute("role")).toBe("alert");
		expect(alert.textContent).toContain("Nothing to compact (session too small)");
		fireEvent.click(q("[data-dismiss-alert]", alert)!);
		expect(onDismissError).toHaveBeenCalledTimes(1);

		fireEvent.click(q<HTMLButtonElement>("[data-hud-telemetry-trigger]")!);
		const meter = q<HTMLButtonElement>("[data-context-usage-meter]")!;
		expect(meter.textContent).toContain("42%");
		fireEvent.click(meter);
		expect(onCompact).toHaveBeenCalledTimes(1);

		const dock = q<HTMLDivElement>("[data-composer-dock]")!;
		fireEvent.keyDown(dock, { key: "M", metaKey: true, shiftKey: true });
		expect(q("[data-model-picker-popover]")).not.toBeNull();
		fireEvent.keyDown(dock, { key: "M", metaKey: true, shiftKey: true });
		expect(q("[data-model-picker-popover]")).toBeNull();
		fireEvent.keyDown(dock, { key: "E", metaKey: true, shiftKey: true });
		expect(onThinkingChange).toHaveBeenCalledWith("high");

		rerender(<ComposerDock {...baseProps} running />);
		expect(q("[data-composer-stop]")).not.toBeNull();
		expect(q("[data-composer-delivery]")).toBeNull();

		const textarea = q<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.keyDown(textarea, { key: "Escape" });
		expect(onAbort).toHaveBeenCalledTimes(1);

		fireEvent.change(textarea, { target: { value: "Switch to vitest" } });
		expect(q("[data-composer-stop]")).toBeNull();
		const deliveryTrigger = q<HTMLButtonElement>("[data-composer-delivery]")!;
		expect(deliveryTrigger.textContent).toContain("Steer");
		fireEvent.keyDown(textarea, { key: "Escape" });
		expect(onAbort).toHaveBeenCalledTimes(1);

		fireEvent.click(deliveryTrigger);
		fireEvent.click(await screen.findByText("Follow up"));
		fireEvent.click(q("[data-composer-send]")!);
		await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ message: "Switch to vitest", images: [], delivery: "follow_up" }));
	});

	it("respects IME composition and preserves draft if onSubmit rejects", async () => {
		const onSubmit = vi.fn(async () => {
			throw new Error("Network failure");
		});
		render(<ComposerDock onSubmit={onSubmit} />);
		const textarea = q<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "Keep my prompt" } });

		fireEvent.compositionStart(textarea);
		fireEvent.keyDown(textarea, { key: "Enter" });
		expect(onSubmit).not.toHaveBeenCalled();
		fireEvent.compositionEnd(textarea);

		fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
		expect(onSubmit).not.toHaveBeenCalled();

		fireEvent.keyDown(textarea, { key: "Enter" });
		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(textarea.value).toBe("Keep my prompt"));
	});

	it("leaves Escape to the input method while a composition runs", () => {
		const [onSubmit, onAbort] = [vi.fn(async () => {}), vi.fn()];
		render(<ComposerDock onSubmit={onSubmit} running onAbort={onAbort} />);
		const textarea = q<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "东门" } });
		fireEvent.compositionStart(textarea, { data: "东门" });
		fireEvent.keyDown(textarea, { key: "Escape", isComposing: true, keyCode: 229 });
		fireEvent.compositionEnd(textarea, { data: "东门" });
		// Safari reports the key that ends a composition only by its code.
		fireEvent.keyDown(textarea, { key: "Escape", keyCode: 229 });
		expect(onAbort).not.toHaveBeenCalled();
		fireEvent.change(textarea, { target: { value: "" } });
		fireEvent.keyDown(textarea, { key: "Escape", keyCode: 27 });
		expect(onAbort).toHaveBeenCalledTimes(1);
	});

	it("renders controlled image attachments, removes chips, and disables thinking shortcut for non-reasoning models", async () => {
		const [onSubmit, onThinkingChange, onImagesChange] = [vi.fn(async () => {}), vi.fn(), vi.fn()];
		const sampleImg = { type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgo=" };
		render(
			<ComposerDock
				providers={SAMPLE_PROVIDERS}
				provider="anthropic"
				modelId="claude-haiku-3-5"
				thinking="medium"
				onThinkingChange={onThinkingChange}
				images={[sampleImg]}
				onImagesChange={onImagesChange}
				onSubmit={onSubmit}
			/>,
		);

		expect(q<HTMLButtonElement>("[data-thinking-picker]")!.disabled).toBe(true);
		fireEvent.keyDown(q("[data-composer-dock]")!, { key: "E", metaKey: true, shiftKey: true });
		expect(onThinkingChange).not.toHaveBeenCalled();

		expect(q("[data-composer-image-chip='0']")).not.toBeNull();
		const sendBtn = q<HTMLButtonElement>("[data-composer-send]")!;
		expect(sendBtn.disabled).toBe(false);
		fireEvent.click(sendBtn);
		await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ message: "(image)", images: [sampleImg], delivery: "steer" }));

		fireEvent.click(q("[data-remove-image='0']")!);
		expect(onImagesChange).toHaveBeenCalledWith([]);
	});

	it("renders inline language indicator & switcher popover with presets, pinned default reset, and custom input validation", async () => {
		const onChangeResponseLanguage = vi.fn();
		const { rerender } = render(
			<ComposerDock
				providers={SAMPLE_PROVIDERS}
				responseLanguage="简体中文"
				sessionDefaultLanguage="简体中文"
				sessionLanguagePinned
				onChangeResponseLanguage={onChangeResponseLanguage}
				onSubmit={vi.fn()}
			/>,
		);

		const trigger = q<HTMLButtonElement>("[data-language-picker]")!;
		expect(trigger.dataset.activeLanguage).toBe("简体中文");
		expect(trigger.textContent).toContain("简体中文");

		fireEvent.click(trigger);
		const menu = await waitFor(() => {
			const el = q("[data-language-menu]");
			if (!el) throw new Error("language menu not open");
			return el;
		});
		// Pinned with non-Auto base hides Auto and marks 简体中文 as Default.
		expect(q("[data-language-option='auto']", menu)).toBeNull();
		expect(q("[data-language-option='简体中文']", menu)?.textContent).toContain("Default");

		fireEvent.click(q<HTMLButtonElement>("[data-language-option='English']", menu)!);
		expect(onChangeResponseLanguage).toHaveBeenCalledWith("English");

		// Re-render as switched away from pinned default: Reset button appears and custom input validates.
		rerender(
			<ComposerDock
				providers={SAMPLE_PROVIDERS}
				responseLanguage="English"
				sessionDefaultLanguage="简体中文"
				sessionLanguagePinned
				onChangeResponseLanguage={onChangeResponseLanguage}
				onSubmit={vi.fn()}
			/>,
		);
		expect(q<HTMLButtonElement>("[data-language-picker]")!.dataset.languageSwitched).toBe("true");
		fireEvent.click(q<HTMLButtonElement>("[data-language-picker]")!);
		const switchedMenu = await waitFor(() => {
			const el = q("[data-language-menu]");
			if (!el) throw new Error("language menu not open");
			return el;
		});

		const customInput = q<HTMLInputElement>("[data-language-custom-input]", switchedMenu)!;
		fireEvent.change(customInput, { target: { value: "reset" } });
		fireEvent.click(q<HTMLButtonElement>("[data-language-custom-apply]", switchedMenu)!);
		expect(q("[data-language-custom-error]", switchedMenu)).not.toBeNull();

		fireEvent.change(customInput, { target: { value: "Français" } });
		fireEvent.click(q<HTMLButtonElement>("[data-language-custom-apply]", switchedMenu)!);
		expect(onChangeResponseLanguage).toHaveBeenCalledWith("Français");

		fireEvent.click(q<HTMLButtonElement>("[data-language-picker]")!);
		const resetBtn = await waitFor(() => {
			const el = q<HTMLButtonElement>("[data-language-reset]");
			if (!el) throw new Error("reset button not found");
			return el;
		});
		fireEvent.click(resetBtn);
		expect(onChangeResponseLanguage).toHaveBeenLastCalledWith(undefined);
	});
});

describe("sessionLanguage", () => {
	it("resolves pinned base, fallback, mid-session switches, resets, and builds minimal slash commands", () => {
		expect(resolveSessionLanguage([], "简体中文")).toEqual({ active: "简体中文", pinned: false, switched: false });
		const pinnedEntries = [{ id: "e1", parentId: null, type: "custom", customType: "language", data: { base: "简体中文" } }];
		const pinned = resolveSessionLanguage(pinnedEntries);
		expect(pinned).toEqual({ base: "简体中文", active: "简体中文", pinned: true, switched: false });
		expect(buildLanguageSwitchCommand("简体中文", pinned)).toBeUndefined();
		expect(buildLanguageSwitchCommand("English", pinned)).toBe("/language English");

		const switched = resolveSessionLanguage([
			...pinnedEntries,
			{ id: "e2", parentId: "e1", type: "custom", customType: "language", data: { active: "English" } },
		]);
		expect(switched).toEqual({ base: "简体中文", active: "English", pinned: true, switched: true });
		expect(buildLanguageSwitchCommand("简体中文", switched)).toBe("/language reset");
		expect(buildLanguageSwitchCommand(undefined, switched)).toBe("/language reset");

		const reset = resolveSessionLanguage([
			...pinnedEntries,
			{ id: "e2", parentId: "e1", type: "custom", customType: "language", data: { active: "English" } },
			{ id: "e3", parentId: "e2", type: "custom", customType: "language", data: { active: null, reset: true } },
		]);
		expect(reset).toEqual({ base: "简体中文", active: "简体中文", pinned: true, switched: false });

		const fallback = resolveSessionLanguage([
			{ id: "e1", parentId: null, type: "custom", customType: "language", data: { base: null, fallback: "日本語" } },
		]);
		expect(fallback).toEqual({ base: "日本語", active: "日本語", pinned: true, switched: false });
	});
});
