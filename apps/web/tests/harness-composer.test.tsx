import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
	ComposerDock,
	detectAutocompleteTrigger,
	type HarnessChangedFileSummary,
	type HarnessSlashCommand,
} from "../src/nodes/workspace/ComposerDock";
import { ModeStatusPill } from "../src/nodes/workspace/ModeStatusPill";
import { ModelPickerPopover } from "../src/nodes/workspace/ModelPickerPopover";
import {
	findModelMetadata,
	formatContextWindow,
	formatModelKey,
	loadModelPreferences,
	MAX_FAVORITE_MODELS,
	MAX_RECENT_MODELS,
	MODEL_PREFS_STORAGE_KEY,
	parseModelKey,
	recordRecentModel,
	saveLastSelection,
	toggleFavoriteModel,
	type HarnessModelProvider,
} from "../src/nodes/workspace/modelPreferences";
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
	"docs/specs/DESIGN.workspace.md",
	"README.md",
	"AGENTS.md",
	"Cargo.toml",
	"package.json",
];

const SAMPLE_COMMANDS: HarnessSlashCommand[] = [
	{ name: "compact", description: "Compact conversation history", source: "builtin" },
	{ name: "new", description: "Start a fresh session", source: "builtin" },
	{ name: "selfdrive", description: "Toggle autonomous selfdrive mode", source: "extension" },
	{ name: "goal", description: "Run toward an explicit goal", source: "extension" },
	{ name: "review", description: "Audit current diff", source: "skill" },
];

describe("modelPreferences", () => {
	it("formats and parses model keys including nested slashes", () => {
		expect(formatModelKey("anthropic", "claude-sonnet-4-5")).toBe("anthropic/claude-sonnet-4-5");
		expect(parseModelKey("anthropic/claude-sonnet-4-5")).toEqual({
			provider: "anthropic",
			modelId: "claude-sonnet-4-5",
		});
		expect(parseModelKey("openrouter/anthropic/claude-sonnet-4")).toEqual({
			provider: "openrouter",
			modelId: "anthropic/claude-sonnet-4",
		});
		expect(parseModelKey("invalid")).toBeUndefined();
		expect(parseModelKey("/leading")).toBeUndefined();
		expect(parseModelKey("trailing/")).toBeUndefined();
	});

	it("persists last selection, favorites, and MRU recents safely with caps", () => {
		expect(loadModelPreferences()).toEqual({ favorites: [], recents: [] });

		// Corrupted JSON falls back cleanly.
		localStorage.setItem(MODEL_PREFS_STORAGE_KEY, "{not-json");
		expect(loadModelPreferences()).toEqual({ favorites: [], recents: [] });

		saveLastSelection({ provider: "anthropic", modelId: "claude-sonnet-4-5", thinking: "high" });
		expect(loadModelPreferences()).toEqual({
			lastModel: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
			lastThinking: "high",
			favorites: [],
			recents: ["anthropic/claude-sonnet-4-5"],
		});

		// Toggle favorite on and off.
		const fav1 = toggleFavoriteModel("openai", "gpt-5");
		expect(fav1.favorites).toEqual(["openai/gpt-5"]);
		const fav2 = toggleFavoriteModel("openai", "gpt-5");
		expect(fav2.favorites).toEqual([]);

		// Enforce favorite cap (24).
		for (let i = 0; i < MAX_FAVORITE_MODELS + 5; i++) {
			toggleFavoriteModel("prov", `model-${i}`);
		}
		expect(loadModelPreferences().favorites).toHaveLength(MAX_FAVORITE_MODELS);

		// Enforce recent MRU order and cap (8).
		for (let i = 0; i < MAX_RECENT_MODELS + 4; i++) {
			recordRecentModel("prov", `recent-${i}`);
		}
		const recents = loadModelPreferences().recents;
		expect(recents).toHaveLength(MAX_RECENT_MODELS);
		expect(recents[0]).toBe(`prov/recent-${MAX_RECENT_MODELS + 3}`);
		// Re-recording an existing entry promotes it to front without duplicating.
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

		expect(formatContextWindow(200_000)).toBe("200k");
		expect(formatContextWindow(1_000_000)).toBe("1M");
		expect(formatContextWindow(1_500_000)).toBe("1.5M");
		expect(formatContextWindow(0)).toBeUndefined();
	});
});

describe("ModelPickerPopover", () => {
	it("shows active model name, searches across providers, toggles favorites, and navigates with keyboard", () => {
		recordRecentModel("openai", "gpt-5");
		const onSelect = vi.fn();

		render(<ModelPickerPopover providers={SAMPLE_PROVIDERS} provider="anthropic" modelId="claude-sonnet-4-5" onSelect={onSelect} />);

		const trigger = document.querySelector<HTMLButtonElement>("[data-model-picker-trigger]")!;
		expect(trigger.textContent).toContain("Claude Sonnet 4.5");

		fireEvent.click(trigger);

		const popover = document.querySelector("[data-model-picker-popover]")!;
		expect(popover).not.toBeNull();
		const search = document.querySelector<HTMLInputElement>("[data-model-picker-search]")!;
		expect(document.activeElement).toBe(search);

		// Recent section is visible before searching and shows context window & reasoning metadata.
		const recentSection = popover.querySelector("[data-model-section='recent']")!;
		expect(recentSection).not.toBeNull();
		expect(recentSection.querySelector("[data-model-context]")?.textContent).toBe("400k");
		const sonnetRow = popover.querySelector("[data-model-row='anthropic/claude-sonnet-4-5']")!;
		expect(sonnetRow.querySelector("[data-model-reasoning]")).not.toBeNull();
		expect(sonnetRow.querySelector("[data-model-context]")?.textContent).toBe("200k");
		expect(sonnetRow.getAttribute("aria-selected")).toBe("true");

		// Star a model -> moves into Favorites without closing or selecting.
		const starBtn = popover.querySelector<HTMLButtonElement>("[data-model-favorite-toggle='anthropic/claude-sonnet-4-5']")!;
		fireEvent.click(starBtn);
		expect(onSelect).not.toHaveBeenCalled();
		expect(popover.querySelector("[data-model-section='favorites']")).not.toBeNull();
		expect(loadModelPreferences().favorites).toContain("anthropic/claude-sonnet-4-5");

		// Search filters rows and hides Recent section.
		fireEvent.change(search, { target: { value: "openai" } });
		expect(popover.querySelector("[data-model-section='recent']")).toBeNull();
		expect(popover.querySelector("[data-model-row='openai/gpt-5']")).not.toBeNull();
		expect(popover.querySelector("[data-model-row='anthropic/claude-haiku-3-5']")).toBeNull();

		// ArrowDown moves to second OpenAI model (gpt-4o-mini) and Enter selects it.
		fireEvent.keyDown(search, { key: "ArrowDown" });
		fireEvent.keyDown(search, { key: "Enter" });
		expect(onSelect).toHaveBeenCalledWith("openai", "gpt-4o-mini");
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();
	});

	it("handles unconfigured providers, Connect provider action, Escape dismissal, and Custom model ID fallback", () => {
		const onSelect = vi.fn();
		const onConnectProvider = vi.fn();

		render(
			<ModelPickerPopover providers={SAMPLE_PROVIDERS} canManageProviders onConnectProvider={onConnectProvider} onSelect={onSelect} />,
		);

		const trigger = document.querySelector<HTMLButtonElement>("[data-model-picker-trigger]")!;
		expect(trigger.textContent).toContain("Select model");
		fireEvent.click(trigger);

		// Unconfigured providers start collapsed; expanding reveals dimmed models + Connect hint.
		expect(document.querySelector("[data-unconfigured-provider='google']")).toBeNull();
		fireEvent.click(document.querySelector("[data-unconfigured-toggle]")!);
		const uncfg = document.querySelector("[data-unconfigured-provider='google']")!;
		expect(uncfg).not.toBeNull();

		fireEvent.click(uncfg.querySelector("[data-connect-provider='google']")!);
		expect(onConnectProvider).toHaveBeenCalledWith("google");
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();

		// Re-open and test footer "Connect provider…" button.
		fireEvent.click(trigger);
		fireEvent.click(document.querySelector("[data-model-connect-provider]")!);
		expect(onConnectProvider).toHaveBeenCalledWith();

		// Re-open and test Custom model ID fallback form.
		fireEvent.click(trigger);
		fireEvent.click(document.querySelector("[data-model-custom-toggle]")!);
		fireEvent.change(document.querySelector("[data-custom-provider-input]")!, { target: { value: "ollama" } });
		fireEvent.change(document.querySelector("[data-custom-model-input]")!, { target: { value: "qwen3-coder" } });
		fireEvent.click(document.querySelector("[data-custom-model-submit]")!);
		expect(onSelect).toHaveBeenCalledWith("ollama", "qwen3-coder");
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();

		// Re-open and press Escape to close.
		fireEvent.click(trigger);
		const search = document.querySelector<HTMLInputElement>("[data-model-picker-search]")!;
		// Searching for an unconfigured model auto-expands unconfigured providers.
		fireEvent.change(search, { target: { value: "gemini" } });
		expect(document.querySelector("[data-model-row='google/gemini-2.5-pro']")).not.toBeNull();
		fireEvent.keyDown(search, { key: "Escape" });
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();
	});
});

describe("ThinkingEffortPicker", () => {
	it("cycles thinking levels and renders dropdown selection for reasoning models", async () => {
		expect(cycleThinkingLevel(undefined)).toBe("minimal");
		expect(cycleThinkingLevel("off")).toBe("minimal");
		expect(cycleThinkingLevel("minimal")).toBe("low");
		expect(cycleThinkingLevel("low")).toBe("medium");
		expect(cycleThinkingLevel("medium")).toBe("high");
		expect(cycleThinkingLevel("high")).toBe("xhigh");
		expect(cycleThinkingLevel("xhigh")).toBe("off");
		expect(cycleThinkingLevel("max")).toBe("off");

		const onChange = vi.fn();
		render(<ThinkingEffortPicker value="medium" reasoningSupported onChange={onChange} />);

		const trigger = document.querySelector<HTMLButtonElement>("[data-thinking-picker]")!;
		expect(trigger.textContent).toContain("Medium");
		expect(trigger.disabled).toBe(false);

		fireEvent.click(trigger);
		const xhigh = await screen.findByText("Extra High");
		fireEvent.click(xhigh);
		expect(onChange).toHaveBeenCalledWith("xhigh");
	});

	it("renders a disabled quiet indicator when reasoningSupported is explicitly false", () => {
		const onChange = vi.fn();
		render(<ThinkingEffortPicker value="high" reasoningSupported={false} onChange={onChange} />);

		const trigger = document.querySelector<HTMLButtonElement>("[data-thinking-picker]")!;
		expect(trigger.disabled).toBe(true);
		expect(trigger.dataset.thinkingUnsupported).toBe("true");
		expect(trigger.textContent).toContain("No thinking");
		fireEvent.click(trigger);
		expect(document.querySelector("[data-thinking-menu]")).toBeNull();
	});
});

describe("ModeStatusPill", () => {
	it("toggles between Interactive and Selfdrive and displays adjacent neutral runtime mode chips", async () => {
		const onToggle = vi.fn();
		const { rerender } = render(<ModeStatusPill sessionModes={["goal", "herder"]} onToggleSelfdrive={onToggle} />);

		const trigger = document.querySelector<HTMLButtonElement>("[data-mode-pill]")!;
		expect(trigger.dataset.mode).toBe("interactive");
		expect(trigger.textContent).toContain("Interactive");

		// Adjacent runtime mode chips render with explanatory tooltips.
		const goalChip = document.querySelector<HTMLElement>("[data-runtime-mode='goal']")!;
		const herderChip = document.querySelector<HTMLElement>("[data-runtime-mode='herder']")!;
		expect(goalChip.textContent).toBe("Goal");
		expect(goalChip.dataset.tip).toContain("Goal mode");
		expect(herderChip.textContent).toBe("Herder");
		expect(herderChip.dataset.tip).toContain("Herder workflow");

		fireEvent.click(trigger);
		const selfdriveItem = await screen.findByText("Selfdrive");
		fireEvent.click(selfdriveItem);
		expect(onToggle).toHaveBeenCalledWith(true);

		rerender(<ModeStatusPill sessionModes={["selfdrive", "swarm"]} onToggleSelfdrive={onToggle} />);
		expect(document.querySelector<HTMLElement>("[data-mode-pill]")!.dataset.mode).toBe("selfdrive");
		expect(document.querySelector<HTMLElement>("[data-runtime-mode='swarm']")?.textContent).toBe("Swarm");

		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-mode-pill]")!);
		const interactiveItem = await screen.findByText("Interactive");
		fireEvent.click(interactiveItem);
		expect(onToggle).toHaveBeenCalledWith(false);
	});

	it("toggles Swarm coordination mode in the dropdown and renders a clickable Swarm status chip without middle dots", async () => {
		const onToggleSelfdrive = vi.fn();
		const onToggleSwarm = vi.fn();
		const onOpenSwarmBoard = vi.fn();
		const { rerender } = render(
			<ModeStatusPill
				sessionModes={["interactive"]}
				onToggleSelfdrive={onToggleSelfdrive}
				onToggleSwarm={onToggleSwarm}
				onOpenSwarmBoard={onOpenSwarmBoard}
			/>,
		);

		expect(document.querySelector("[data-swarm-chip]")).toBeNull();

		// Open dropdown and toggle Swarm on.
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-mode-pill]")!);
		const swarmOption = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-mode-option='swarm']");
			if (!el) throw new Error("Swarm dropdown option missing");
			return el;
		});
		fireEvent.click(swarmOption);
		expect(onToggleSwarm).toHaveBeenCalledWith(true);

		// Re-render with Swarm active and a live board containing 1 blocked + 2 doing cards.
		rerender(
			<ModeStatusPill
				sessionModes={["interactive", "swarm"]}
				onToggleSelfdrive={onToggleSelfdrive}
				onToggleSwarm={onToggleSwarm}
				onOpenSwarmBoard={onOpenSwarmBoard}
				swarmBoard={{
					version: 1,
					updatedAt: 1_765_152_000_000,
					cards: [
						{ id: "c1", title: "Blocked task", status: "blocked", agent: "auditor" },
						{ id: "c2", title: "Doing task A", status: "doing", agent: "builder-1" },
						{ id: "c3", title: "Doing task B", status: "doing", agent: "builder-2" },
					],
				}}
			/>,
		);

		const swarmChip = document.querySelector<HTMLButtonElement>("[data-swarm-chip]")!;
		expect(swarmChip).not.toBeNull();
		expect(swarmChip.dataset.swarmBlocked).toBe("1");
		expect(swarmChip.textContent).toContain("Swarm");
		expect(swarmChip.textContent).toContain("1 blocked");
		expect(swarmChip.textContent).not.toContain("·");

		fireEvent.click(swarmChip);
		expect(onOpenSwarmBoard).toHaveBeenCalledTimes(1);

		// Toggle Swarm off via dropdown.
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-mode-pill]")!);
		const swarmOptionOn = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-mode-option='swarm']");
			if (!el) throw new Error("Swarm dropdown option missing");
			return el;
		});
		expect(swarmOptionOn.dataset.selected).toBe("true");
		fireEvent.click(swarmOptionOn);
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

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "Inspect @dock", selectionStart: 13 } });

		const popup = document.querySelector("[data-composer-autocomplete='file']")!;
		expect(popup).not.toBeNull();
		expect(within(popup as HTMLElement).getByText("ComposerDock.tsx")).toBeTruthy();

		// Press Enter to insert `@path ` cleanly without submitting the prompt.
		fireEvent.keyDown(textarea, { key: "Enter" });
		expect(onSubmit).not.toHaveBeenCalled();
		expect(textarea.value).toBe("Inspect @apps/web/src/nodes/workspace/ComposerDock.tsx ");
		expect(document.querySelector("[data-composer-autocomplete]")).toBeNull();

		// Trigger `@` with empty query -> capped at 10 suggestions; Escape dismisses.
		fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } });
		const allPopup = document.querySelector("[data-composer-autocomplete='file']")!;
		expect(allPopup.querySelectorAll("[data-autocomplete-option]").length).toBe(10);
		fireEvent.keyDown(textarea, { key: "Escape" });
		expect(document.querySelector("[data-composer-autocomplete]")).toBeNull();
	});

	it("supports / slash-command autocomplete and Tab/Enter completion", () => {
		const onSubmit = vi.fn();
		render(<ComposerDock providers={SAMPLE_PROVIDERS} availableCommands={SAMPLE_COMMANDS} onSubmit={onSubmit} />);

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "/se", selectionStart: 3 } });

		const popup = document.querySelector("[data-composer-autocomplete='slash']")!;
		expect(popup).not.toBeNull();
		expect(popup.textContent).toContain("/selfdrive");
		expect(popup.textContent).toContain("Toggle autonomous selfdrive mode");

		fireEvent.keyDown(textarea, { key: "Tab" });
		expect(onSubmit).not.toHaveBeenCalled();
		expect(textarea.value).toBe("/selfdrive ");
		expect(document.querySelector("[data-composer-autocomplete]")).toBeNull();
	});

	it("renders ChangesReviewBar, ContextUsageMeter, Send/Stop/Steer transitions, and keyboard shortcuts", async () => {
		const onSubmit = vi.fn(async () => {});
		const onAbort = vi.fn();
		const onReviewChanges = vi.fn();
		const onCompact = vi.fn();
		const onThinkingChange = vi.fn();
		const changedFiles: HarnessChangedFileSummary = { count: 4, added: 120, removed: 18 };

		const { rerender } = render(
			<ComposerDock
				providers={SAMPLE_PROVIDERS}
				provider="anthropic"
				modelId="claude-sonnet-4-5"
				thinking="medium"
				onSelectModel={() => {}}
				onThinkingChange={onThinkingChange}
				contextUsage={{ tokens: 84_000, contextWindow: 200_000, percent: 42 }}
				onCompact={onCompact}
				changedFiles={changedFiles}
				onReviewChanges={onReviewChanges}
				running={false}
				onSubmit={onSubmit}
				onAbort={onAbort}
			/>,
		);

		// ChangesReviewBar above composer.
		const diffBar = document.querySelector("[data-composer-diff-bar]")!;
		expect(diffBar.textContent).toContain("4 files changed");
		expect(diffBar.textContent).toContain("+120");
		expect(diffBar.textContent).toContain("-18");
		fireEvent.click(document.querySelector("[data-composer-review-changes]")!);
		expect(onReviewChanges).toHaveBeenCalledTimes(1);

		// ContextUsageMeter click triggers compact.
		const meter = document.querySelector<HTMLButtonElement>("[data-context-usage-meter]")!;
		expect(meter.textContent).toContain("42%");
		fireEvent.click(meter);
		expect(onCompact).toHaveBeenCalledTimes(1);

		// Keyboard shortcuts on dock: Cmd+Shift+M opens model picker, Cmd+Shift+E cycles thinking.
		const dock = document.querySelector<HTMLDivElement>("[data-composer-dock]")!;
		fireEvent.keyDown(dock, { key: "M", metaKey: true, shiftKey: true });
		expect(document.querySelector("[data-model-picker-popover]")).not.toBeNull();
		fireEvent.keyDown(dock, { key: "M", metaKey: true, shiftKey: true });
		expect(document.querySelector("[data-model-picker-popover]")).toBeNull();

		fireEvent.keyDown(dock, { key: "E", metaKey: true, shiftKey: true });
		expect(onThinkingChange).toHaveBeenCalledWith("high");

		// Running with empty input: shows Stop button, hides delivery selector, Escape aborts.
		rerender(
			<ComposerDock
				providers={SAMPLE_PROVIDERS}
				provider="anthropic"
				modelId="claude-sonnet-4-5"
				thinking="medium"
				onSelectModel={() => {}}
				onThinkingChange={onThinkingChange}
				running
				onSubmit={onSubmit}
				onAbort={onAbort}
			/>,
		);
		expect(document.querySelector("[data-composer-stop]")).not.toBeNull();
		expect(document.querySelector("[data-composer-delivery]")).toBeNull();

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.keyDown(textarea, { key: "Escape" });
		expect(onAbort).toHaveBeenCalledTimes(1);

		// Running with text draft: shows Steer/Follow-up selector + Send button; Escape does NOT abort.
		fireEvent.change(textarea, { target: { value: "Switch to vitest" } });
		expect(document.querySelector("[data-composer-stop]")).toBeNull();
		const deliveryTrigger = document.querySelector<HTMLButtonElement>("[data-composer-delivery]")!;
		expect(deliveryTrigger.textContent).toContain("Steer");

		fireEvent.keyDown(textarea, { key: "Escape" });
		expect(onAbort).toHaveBeenCalledTimes(1);

		// Switch delivery to Follow up and submit.
		fireEvent.click(deliveryTrigger);
		fireEvent.click(await screen.findByText("Follow up"));
		fireEvent.click(document.querySelector("[data-composer-send]")!);
		await waitFor(() =>
			expect(onSubmit).toHaveBeenCalledWith({
				message: "Switch to vitest",
				images: [],
				delivery: "follow_up",
			}),
		);
	});

	it("respects IME composition and preserves draft if onSubmit rejects", async () => {
		const onSubmit = vi.fn(async () => {
			throw new Error("Network failure");
		});
		render(<ComposerDock onSubmit={onSubmit} />);

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "Keep my prompt" } });

		// IME composition Enter does not submit.
		fireEvent.compositionStart(textarea);
		fireEvent.keyDown(textarea, { key: "Enter" });
		expect(onSubmit).not.toHaveBeenCalled();
		fireEvent.compositionEnd(textarea);

		// Shift+Enter does not submit.
		fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
		expect(onSubmit).not.toHaveBeenCalled();

		// Normal Enter submits; failure restores draft.
		fireEvent.keyDown(textarea, { key: "Enter" });
		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(textarea.value).toBe("Keep my prompt"));
	});

	it("renders controlled image attachments, removes chips, and disables thinking shortcut for non-reasoning models", async () => {
		const onSubmit = vi.fn(async () => {});
		const onThinkingChange = vi.fn();
		const onImagesChange = vi.fn();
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

		// Non-reasoning model shows No thinking and ignores Cmd+Shift+E.
		expect(document.querySelector<HTMLButtonElement>("[data-thinking-picker]")!.disabled).toBe(true);
		fireEvent.keyDown(document.querySelector("[data-composer-dock]")!, { key: "E", metaKey: true, shiftKey: true });
		expect(onThinkingChange).not.toHaveBeenCalled();

		// Image preview chip renders with remove button, and Send is enabled even with empty text.
		expect(document.querySelector("[data-composer-image-chip='0']")).not.toBeNull();
		const sendBtn = document.querySelector<HTMLButtonElement>("[data-composer-send]")!;
		expect(sendBtn.disabled).toBe(false);
		fireEvent.click(sendBtn);
		await waitFor(() =>
			expect(onSubmit).toHaveBeenCalledWith({
				message: "(image)",
				images: [sampleImg],
				delivery: "steer",
			}),
		);

		// Clicking remove chip invokes onImagesChange with empty array.
		fireEvent.click(document.querySelector("[data-remove-image='0']")!);
		expect(onImagesChange).toHaveBeenCalledWith([]);
	});
});
