import {
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	type ChangeEvent,
	type ClipboardEvent,
	type DragEvent,
	type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Icon } from "../../components/icons";
import { cx } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "../../components/ui-shadcn/dropdown-menu";
import { Popover, PopoverContent } from "../../components/ui-shadcn/popover";
import { classifyImageContent } from "../../lib/safe-image";
import { LIMITS, sanitize, type AgentImage, type AgentThinkingLevel } from "../contract";
import { rankPaths } from "../fuzzy";
import { ModeStatusPill } from "./ModeStatusPill";
import { ModelPickerPopover } from "./ModelPickerPopover";
import { findModelMetadata, formatContextWindow, type HarnessModelProvider, type ModelPreferences } from "./modelPreferences";
import {
	extractContextImages,
	prependSurfaceContext,
	type SurfaceContextChip,
	type SurfaceContextChipKind,
} from "./surfaceContext";
import { cycleThinkingLevel, ThinkingEffortPicker } from "./ThinkingEffortPicker";

export type { HarnessModelOption, HarnessModelProvider } from "./modelPreferences";

export interface HarnessContextUsage {
	tokens: number;
	contextWindow: number;
	percent: number;
}

export interface HarnessSlashCommand {
	name: string;
	description?: string;
	source?: "builtin" | "extension" | "prompt" | "skill";
}

export interface HarnessChangedFileSummary {
	count: number;
	added?: number;
	removed?: number;
}

export type ComposerDeliveryMode = "steer" | "follow_up";

export interface ComposerSubmitPayload {
	message: string;
	images: AgentImage[];
	delivery: ComposerDeliveryMode;
}

export type AutocompleteTrigger =
	| { kind: "file"; query: string; start: number; end: number }
	| { kind: "slash"; query: string; start: number; end: number };

const MAX_AUTOCOMPLETE_ITEMS = 10;
const MAX_TEXTAREA_HEIGHT_PX = 192; // max-h-48

/** Detects an active `@file` mention or leading `/command` token at `cursor`. */
export function detectAutocompleteTrigger(text: string, cursor: number): AutocompleteTrigger | null {
	const safeCursor = Math.max(0, Math.min(cursor, text.length));
	const before = text.slice(0, safeCursor);

	// Slash command autocomplete only triggers at the start of the input before whitespace.
	const slashMatch = /^\/([^\s]*)$/.exec(before);
	if (slashMatch) {
		return {
			kind: "slash",
			query: slashMatch[1] ?? "",
			start: 0,
			end: safeCursor,
		};
	}

	// @file mention autocomplete triggers at start of input or right after whitespace.
	const fileMatch = /(?:^|\s)@([^\s@]*)$/.exec(before);
	if (fileMatch) {
		const query = fileMatch[1] ?? "";
		const start = safeCursor - query.length - 1;
		return {
			kind: "file",
			query,
			start,
			end: safeCursor,
		};
	}

	return null;
}

function filterSlashCommands(query: string, commands: readonly HarnessSlashCommand[]): HarnessSlashCommand[] {
	const q = query.trim().toLowerCase();
	const normalized = commands
		.map((cmd) => ({
			...cmd,
			name: cmd.name.replace(/^\/+/, "").trim(),
		}))
		.filter((cmd) => cmd.name.length > 0);

	if (!q) return normalized.slice(0, MAX_AUTOCOMPLETE_ITEMS);

	const scored: Array<{ cmd: HarnessSlashCommand; rank: number; order: number }> = [];
	normalized.forEach((cmd, order) => {
		const lowerName = cmd.name.toLowerCase();
		const lowerDesc = (cmd.description ?? "").toLowerCase();
		if (lowerName.startsWith(q)) scored.push({ cmd, rank: 0, order });
		else if (lowerName.includes(q)) scored.push({ cmd, rank: 1, order });
		else if (lowerDesc.includes(q)) scored.push({ cmd, rank: 2, order });
	});

	scored.sort((a, b) => a.rank - b.rank || a.cmd.name.length - b.cmd.name.length || a.order - b.order);
	return scored.slice(0, MAX_AUTOCOMPLETE_ITEMS).map((entry) => entry.cmd);
}

function readFileAsAgentImage(file: File): Promise<AgentImage> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			const result = typeof reader.result === "string" ? reader.result : "";
			const comma = result.indexOf(",");
			if (comma < 0) return reject(new Error("Invalid image data"));
			resolve({
				type: "image",
				data: result.slice(comma + 1),
				mimeType: file.type || "image/png",
			});
		};
		reader.onerror = () => reject(reader.error ?? new Error("Failed to read image"));
		reader.readAsDataURL(file);
	});
}

function UpArrowGlyph() {
	return (
		<svg
			width="13"
			height="13"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.75}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M8 12.8V3.2M4.2 7 8 3.2 11.8 7" />
		</svg>
	);
}

function StopSquareGlyph() {
	return (
		<svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
			<rect x="2" y="2" width="8" height="8" rx="1.4" />
		</svg>
	);
}

function CheckGlyph() {
	return (
		<svg
			width="12"
			height="12"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M3.5 8.4 6.6 11.4 12.5 4.6" />
		</svg>
	);
}

function ChevronGlyph() {
	return (
		<svg
			width="9"
			height="9"
			viewBox="0 0 10 10"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.4}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0 opacity-65"
		>
			<path d="M2.25 3.75 5 6.5l2.75-2.75" />
		</svg>
	);
}

function ChipCloseGlyph() {
	return (
		<svg
			width="10"
			height="10"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.75}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0"
		>
			<path d="M18 6 6 18M6 6l12 12" />
		</svg>
	);
}

function SurfaceChipGlyph({ kind }: { kind: SurfaceContextChipKind }) {
	const paths = (() => {
		switch (kind) {
			case "code-selection":
				return (
					<>
						<path d="m16 18 6-6-6-6" />
						<path d="m8 6-6 6 6 6" />
					</>
				);
			case "writing-range":
				return (
					<>
						<path d="M12 20h9" />
						<path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
					</>
				);
			case "compile-error":
				return (
					<>
						<circle cx="12" cy="12" r="9" />
						<path d="M12 8v4.5M12 16h.01" />
					</>
				);
			case "browser-url":
				return (
					<>
						<circle cx="12" cy="12" r="9" />
						<path d="M3 12h18" />
						<path d="M12 3a13 13 0 0 1 0 18" />
						<path d="M12 3a13 13 0 0 0 0 18" />
					</>
				);
			case "browser-pin":
				return (
					<>
						<circle cx="12" cy="12" r="5" />
						<path d="M12 3v3M12 18v3M3 12h3M18 12h3" />
					</>
				);
			case "desktop-display":
				return (
					<>
						<rect x="2.5" y="3.5" width="19" height="13" rx="2" />
						<path d="M8 20.5h8M12 16.5v4" />
					</>
				);
			case "desktop-frame":
				return (
					<>
						<rect x="3.5" y="4.5" width="17" height="15" rx="2" />
						<circle cx="9" cy="9.5" r="1.25" />
						<path d="m20.5 15.5-4.5-4.5-6.5 6.5" />
					</>
				);
		}
	})();

	return (
		<svg
			width="11.5"
			height="11.5"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0 text-subtle"
		>
			{paths}
		</svg>
	);
}

/**
 * Quiet docked diff review strip rendered directly above the composer when workspace files have changed.
 */
export function ChangesReviewBar({
	changedFiles,
	onReviewChanges,
	disabled = false,
}: {
	changedFiles: HarnessChangedFileSummary;
	onReviewChanges?: () => void;
	disabled?: boolean;
}) {
	if (changedFiles.count <= 0) return null;
	const fileWord = changedFiles.count === 1 ? "file" : "files";
	const hasLineStats = changedFiles.added !== undefined || changedFiles.removed !== undefined;

	return (
		<div
			className="mx-1 mb-1.5 flex items-center justify-between gap-2 rounded-[8px] bg-[var(--ws-subtle,var(--color-soft))] px-3 py-1.5 text-[12px]"
			data-composer-diff-bar=""
		>
			<div className="flex min-w-0 items-center gap-2">
				<Icon name="file" size={12} className="shrink-0 text-muted" />
				<span className="truncate font-medium text-ink tnum">
					{changedFiles.count} {fileWord} changed
				</span>
				{hasLineStats && (
					<span className="flex shrink-0 items-center gap-1.5 font-mono text-[11.5px] text-subtle tnum" data-composer-diff-stats="">
						{changedFiles.added !== undefined && <span>+{changedFiles.added}</span>}
						{changedFiles.removed !== undefined && <span>-{changedFiles.removed}</span>}
					</span>
				)}
			</div>
			{onReviewChanges && (
				<button
					type="button"
					disabled={disabled}
					onClick={onReviewChanges}
					className="inline-flex h-[22px] items-center rounded-[5px] px-2 text-[11.5px] font-medium ws-ghost disabled:opacity-45"
					data-composer-review-changes=""
				>
					Review
				</button>
			)}
		</div>
	);
}

/**
 * Compact monochrome context-window meter (`ring + tabular %`). Clicking triggers conversation compaction.
 */
export function ContextUsageMeter({
	usage,
	onCompact,
	disabled = false,
}: {
	usage: HarnessContextUsage;
	onCompact?: () => void;
	disabled?: boolean;
}) {
	const pct = Math.max(0, Math.min(100, Math.round(usage.percent)));
	const radius = 5;
	const circumference = 2 * Math.PI * radius;
	const dashOffset = circumference * (1 - pct / 100);
	const tokensLabel = formatContextWindow(usage.tokens) ?? String(usage.tokens);
	const windowLabel = formatContextWindow(usage.contextWindow) ?? String(usage.contextWindow);
	const tipText = `Context ${tokensLabel} / ${windowLabel} (${pct}%)${onCompact ? " — Click to compact" : ""}`;

	return (
		<button
			type="button"
			disabled={disabled || !onCompact}
			onClick={() => onCompact?.()}
			aria-label={onCompact ? `Context usage ${pct}%, click to compact` : `Context usage ${pct}%`}
			data-context-usage-meter=""
			data-tip={tipText}
			className={cx(
				"inline-flex h-[26px] items-center gap-1.5 rounded-[4px] px-1.5 text-[11.5px] text-muted transition-colors duration-100 outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
				onCompact && !disabled ? "hover:bg-hover hover:text-ink" : "opacity-75",
			)}
		>
			<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="shrink-0 -rotate-90">
				<circle cx="7" cy="7" r={radius} fill="none" stroke="currentColor" strokeOpacity={0.22} strokeWidth={1.6} />
				<circle
					cx="7"
					cy="7"
					r={radius}
					fill="none"
					stroke="currentColor"
					strokeWidth={1.6}
					strokeLinecap="round"
					strokeDasharray={circumference}
					strokeDashoffset={dashOffset}
				/>
			</svg>
			<span className="tnum">{pct}%</span>
		</button>
	);
}

export interface ComposerDockProps {
	/** Controlled draft value; omit for uncontrolled draft management. */
	value?: string;
	defaultValue?: string;
	onValueChange?: (value: string) => void;
	/** Controlled attached images; omit for uncontrolled image state. */
	images?: AgentImage[];
	onImagesChange?: (images: AgentImage[]) => void;
	/** Model catalog from `agent.models`. */
	providers?: readonly HarnessModelProvider[];
	provider?: string;
	modelId?: string;
	onSelectModel?: (provider: string, modelId: string) => void;
	canManageProviders?: boolean;
	onConnectProvider?: (providerId?: string) => void;
	thinking?: AgentThinkingLevel;
	onThinkingChange?: (level: AgentThinkingLevel) => void;
	sessionModes?: readonly string[];
	selfdrive?: boolean;
	onToggleSelfdrive?: (nextEnabled: boolean) => void;
	/** Live context usage for the compact meter; clicking invokes `onCompact`. */
	contextUsage?: HarnessContextUsage;
	onCompact?: () => void;
	/** Optional docked diff review strip shown above the composer when `count > 0`. */
	changedFiles?: HarnessChangedFileSummary;
	onReviewChanges?: () => void;
	/** Transparent removable surface context chips (code selection, browser pin, desktop frame, etc.). */
	surfaceChips?: readonly SurfaceContextChip[];
	onDismissSurfaceChip?: (id: string) => void;
	/** Workspace file paths for `@file` mention autocomplete. */
	filePaths?: readonly string[];
	/** Registered slash commands for `/` autocomplete. */
	availableCommands?: readonly HarnessSlashCommand[];
	running?: boolean;
	sending?: boolean;
	disabled?: boolean;
	placeholder?: string;
	autoFocus?: boolean;
	error?: string;
	onSubmit: (payload: ComposerSubmitPayload) => void | Promise<void>;
	onAbort?: () => void;
	modelPreferences?: ModelPreferences;
	onModelPreferencesChange?: (prefs: ModelPreferences) => void;
	/** Compact mode for narrow docked sidebars (e.g. `CompanionAgentPane` at 340px). */
	compact?: boolean;
	className?: string;
}

/**
 * Unified `8px`-radius GUI Harness 101 Composer Dock (`DESIGN.workspace.md`):
 * - Optional above-composer `ChangesReviewBar`
 * - Inline image attachments (picker, paste, drag-and-drop)
 * - Auto-growing borderless textarea with `@file` mention and `/` slash-command autocomplete
 * - Bottom control bar: `+` attach, `ModelPickerPopover`, `ThinkingEffortPicker`, `ModeStatusPill`,
 *   `ContextUsageMeter`, conditional Steer/Follow-up selector, and unified Send (`↑`) / Stop (`■`) button
 * - Keyboard shortcuts: `⌘⇧M` (model picker), `⌘⇧E` (cycle thinking), `Escape` (abort when running & empty)
 */
export function ComposerDock({
	value: controlledValue,
	defaultValue = "",
	onValueChange,
	images: controlledImages,
	onImagesChange,
	providers = [],
	provider,
	modelId,
	onSelectModel,
	canManageProviders = false,
	onConnectProvider,
	thinking,
	onThinkingChange,
	sessionModes,
	selfdrive,
	onToggleSelfdrive,
	contextUsage,
	onCompact,
	changedFiles,
	onReviewChanges,
	surfaceChips,
	onDismissSurfaceChip,
	filePaths = [],
	availableCommands = [],
	running = false,
	sending = false,
	disabled = false,
	placeholder,
	autoFocus = false,
	error,
	onSubmit,
	onAbort,
	modelPreferences,
	onModelPreferencesChange,
	compact = false,
	className,
}: ComposerDockProps) {
	const [localDraft, setLocalDraft] = useState(defaultValue);
	const draft = controlledValue ?? localDraft;

	const [localImages, setLocalImages] = useState<AgentImage[]>([]);
	const images = controlledImages ?? localImages;

	const [delivery, setDelivery] = useState<ComposerDeliveryMode>("steer");
	const [submitting, setSubmitting] = useState(false);
	const [modelPickerOpen, setModelPickerOpen] = useState(false);
	const [dragActive, setDragActive] = useState(false);
	const [caret, setCaret] = useState(draft.length);
	const [autocompleteIndex, setAutocompleteIndex] = useState(0);
	const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);

	const composingRef = useRef(false);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const composerBoxRef = useRef<HTMLDivElement>(null);
	const autocompleteListId = useId();

	const setDraft = (next: string) => {
		if (controlledValue === undefined) setLocalDraft(next);
		onValueChange?.(next);
	};

	const setImages = (next: AgentImage[] | ((prev: AgentImage[]) => AgentImage[])) => {
		const resolved = typeof next === "function" ? next(images) : next;
		if (controlledImages === undefined) setLocalImages(resolved);
		onImagesChange?.(resolved);
	};

	// Auto-grow textarea height smoothly up to `max-h-48` (192px).
	useEffect(() => {
		const el = textareaRef.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = draft.length > 0 ? `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT_PX)}px` : "";
	}, [draft]);

	useEffect(() => {
		if (autoFocus) {
			textareaRef.current?.focus();
		}
	}, [autoFocus]);

	const activeModelMeta = useMemo(() => findModelMetadata(providers, provider, modelId), [modelId, provider, providers]);

	const effectiveCaret = Math.min(caret, draft.length);
	const trigger = useMemo(() => detectAutocompleteTrigger(draft, effectiveCaret), [draft, effectiveCaret]);
	const triggerKey = trigger ? `${trigger.kind}:${trigger.start}:${trigger.query}` : null;

	const fileSuggestions = useMemo(() => {
		if (trigger?.kind !== "file" || filePaths.length === 0) return [];
		return rankPaths(trigger.query, filePaths, MAX_AUTOCOMPLETE_ITEMS).map((item) => item.path);
	}, [filePaths, trigger]);

	const slashSuggestions = useMemo(() => {
		if (trigger?.kind !== "slash" || availableCommands.length === 0) return [];
		return filterSlashCommands(trigger.query, availableCommands);
	}, [availableCommands, trigger]);

	const suggestionCount = trigger?.kind === "file" ? fileSuggestions.length : trigger?.kind === "slash" ? slashSuggestions.length : 0;
	const autocompleteOpen = Boolean(trigger && suggestionCount > 0 && triggerKey !== dismissedTriggerKey && !disabled);
	const activeSuggestionIndex = suggestionCount > 0 ? Math.min(autocompleteIndex, suggestionCount - 1) : 0;

	const applyAutocomplete = (index: number) => {
		if (!trigger) return;
		let insertion: string | undefined;
		if (trigger.kind === "file") {
			const picked = fileSuggestions[index];
			if (!picked) return;
			insertion = `@${picked} `;
		} else {
			const picked = slashSuggestions[index];
			if (!picked) return;
			insertion = `/${picked.name.replace(/^\/+/, "")} `;
		}

		const nextText = `${draft.slice(0, trigger.start)}${insertion}${draft.slice(trigger.end)}`;
		const nextCaret = trigger.start + insertion.length;
		setDraft(nextText);
		setCaret(nextCaret);
		setAutocompleteIndex(0);
		setDismissedTriggerKey(null);

		queueMicrotask(() => {
			const el = textareaRef.current;
			if (!el) return;
			el.focus();
			el.setSelectionRange(nextCaret, nextCaret);
		});
	};

	const appendImageFiles = async (files: FileList | readonly File[]) => {
		const next: AgentImage[] = [];
		for (const file of Array.from(files)) {
			if (!file.type.startsWith("image/")) continue;
			if (images.length + next.length >= LIMITS.maxAgentImages) break;
			try {
				next.push(await readFileAsAgentImage(file));
			} catch {
				// Ignore unreadable file.
			}
		}
		if (next.length > 0) {
			setImages((current) => [...current, ...next].slice(0, LIMITS.maxAgentImages));
		}
	};

	const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
		if (event.target.files) void appendImageFiles(event.target.files);
		event.target.value = "";
	};

	const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const pastedFiles: File[] = [];
		if (event.clipboardData?.files?.length) {
			for (const file of Array.from(event.clipboardData.files)) {
				if (file.type.startsWith("image/")) pastedFiles.push(file);
			}
		} else if (event.clipboardData?.items?.length) {
			for (const item of Array.from(event.clipboardData.items)) {
				if (item.kind === "file" && item.type.startsWith("image/")) {
					const file = item.getAsFile();
					if (file) pastedFiles.push(file);
				}
			}
		}
		if (pastedFiles.length > 0) void appendImageFiles(pastedFiles);
	};

	const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
		if (disabled) return;
		if (event.dataTransfer?.types?.includes("Files")) {
			event.preventDefault();
			if (!dragActive) setDragActive(true);
		}
	};

	const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
		if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
			setDragActive(false);
		}
	};

	const handleDrop = (event: DragEvent<HTMLDivElement>) => {
		setDragActive(false);
		if (disabled) return;
		const files = event.dataTransfer?.files;
		if (files && files.length > 0) {
			const imageFiles = Array.from(files).filter((file) => file.type.startsWith("image/"));
			if (imageFiles.length > 0) {
				event.preventDefault();
				void appendImageFiles(imageFiles);
			}
		}
	};

	const hasTextDraft = draft.trim().length > 0;
	const hasDraft = hasTextDraft || images.length > 0;
	const isBusy = sending || submitting;
	const canSubmit = !disabled && !isBusy && hasDraft;
	const showStopButton = running && !hasDraft;
	const showDeliverySelector = running && hasTextDraft;

	const submitPrompt = async () => {
		if (!canSubmit) return;
		const rawDraft = draft;
		const prevImages = [...images];
		const activeChips = surfaceChips ?? [];
		const baseMessage = draft.trim() || "(image)";
		const message = activeChips.length > 0 ? prependSurfaceContext(baseMessage, activeChips) : baseMessage;
		const contextImages = activeChips.length > 0 ? extractContextImages(activeChips) : [];
		const seenImages = new Set<string>();
		const attachedImages: AgentImage[] = [];
		for (const img of [...images, ...contextImages]) {
			if (attachedImages.length >= LIMITS.maxAgentImages) break;
			const key = `${img.mimeType}:${img.data}`;
			if (seenImages.has(key)) continue;
			seenImages.add(key);
			attachedImages.push(img);
		}

		setSubmitting(true);
		setDismissedTriggerKey(null);
		if (controlledValue === undefined) setLocalDraft("");
		if (controlledImages === undefined) setLocalImages([]);
		setCaret(0);

		try {
			await onSubmit({ message, images: attachedImages, delivery });
			if (controlledValue !== undefined) onValueChange?.("");
			if (controlledImages !== undefined) onImagesChange?.([]);
		} catch {
			if (controlledValue === undefined) setLocalDraft((cur) => (cur === "" ? rawDraft : cur));
			if (controlledImages === undefined && prevImages.length > 0) {
				setLocalImages((cur) => (cur.length === 0 ? prevImages : cur));
			}
		} finally {
			setSubmitting(false);
		}
	};

	const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (autocompleteOpen) {
			if (event.key === "ArrowDown") {
				event.preventDefault();
				setAutocompleteIndex((current) => (current + 1) % suggestionCount);
				return;
			}
			if (event.key === "ArrowUp") {
				event.preventDefault();
				setAutocompleteIndex((current) => (current - 1 + suggestionCount) % suggestionCount);
				return;
			}
			if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
				if (composingRef.current || event.nativeEvent.isComposing) return;
				event.preventDefault();
				applyAutocomplete(activeSuggestionIndex);
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				setDismissedTriggerKey(triggerKey);
				return;
			}
		}

		if (event.key === "Enter" && !event.shiftKey) {
			if (composingRef.current || event.nativeEvent.isComposing) return;
			event.preventDefault();
			void submitPrompt();
		}
	};

	const handleDockKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		const mod = event.metaKey || event.ctrlKey;
		if (mod && event.shiftKey && !event.altKey) {
			const lower = event.key.toLowerCase();
			if (lower === "m" && !disabled) {
				event.preventDefault();
				setModelPickerOpen((open) => !open);
				return;
			}
			if (lower === "e" && !disabled && activeModelMeta?.reasoning !== false && onThinkingChange) {
				event.preventDefault();
				onThinkingChange(cycleThinkingLevel(thinking));
				return;
			}
		}

		if (event.key === "Escape" && !event.defaultPrevented) {
			if (running && !hasDraft && !autocompleteOpen && !modelPickerOpen && !disabled) {
				event.preventDefault();
				onAbort?.();
			}
		}
	};

	const computedPlaceholder =
		placeholder ??
		(running
			? delivery === "steer"
				? compact
					? "Steer agent…"
					: "Steer the agent, or type @file…"
				: compact
					? "Queue follow-up…"
					: "Queue a follow-up message…"
			: compact
				? "Ask anything…"
				: "Ask anything, @ to mention files, / for commands…");

	return (
		<div className={cx("mx-auto w-full max-w-[680px]", className)} onKeyDown={handleDockKeyDown} data-composer-dock="">
			{error && (
				<p role="alert" className="mb-1.5 px-1 text-[12px] text-red" data-composer-error="">
					{error}
				</p>
			)}

			{changedFiles && changedFiles.count > 0 && (
				<ChangesReviewBar changedFiles={changedFiles} onReviewChanges={onReviewChanges} disabled={disabled} />
			)}

			<div
				ref={composerBoxRef}
				onDragOver={handleDragOver}
				onDragLeave={handleDragLeave}
				onDrop={handleDrop}
				className={cx(
					"rounded-[6px] border border-[var(--ws-line-strong,var(--color-line-strong))] bg-[var(--ws-inset,var(--color-page))] transition-colors duration-[120ms] focus-within:border-accent",
					dragActive && "ring-2 ring-accent/50",
				)}
				data-composer-frame=""
			>
				{autocompleteOpen && (
					<Popover open modal={false}>
						<PopoverContent
							anchor={composerBoxRef.current}
							side="top"
							align="start"
							sideOffset={6}
							initialFocus={false}
							finalFocus={false}
							className="menu-in w-[min(460px,calc(100vw-24px))] p-1"
							data-composer-autocomplete={trigger?.kind}
						>
							<div
								id={autocompleteListId}
								role="listbox"
								aria-label={trigger?.kind === "file" ? "File mentions" : "Slash commands"}
								className="max-h-60 overflow-y-auto"
							>
								{trigger?.kind === "file" &&
									fileSuggestions.map((filePath, index) => {
										const cleanPath = sanitize(filePath);
										const slash = cleanPath.lastIndexOf("/");
										const fileName = slash >= 0 ? cleanPath.slice(slash + 1) : cleanPath;
										const dirName = slash > 0 ? cleanPath.slice(0, slash) : "";
										const active = index === activeSuggestionIndex;
										return (
											<div
												key={filePath}
												id={`${autocompleteListId}-${index}`}
												role="option"
												tabIndex={-1}
												aria-selected={active}
												data-autocomplete-option={filePath}
												data-highlighted={active ? "" : undefined}
												onMouseDown={(event) => event.preventDefault()}
												onMouseEnter={() => setAutocompleteIndex(index)}
												onClick={() => applyAutocomplete(index)}
												className={cx(
													"flex h-[26px] cursor-default items-center gap-2 rounded-[4px] px-2 text-[12.5px] text-ink select-none",
													active && "bg-menu-hi",
												)}
											>
												<Icon name="file" size={12} className="shrink-0 text-muted" />
												<span className="shrink-0 font-mono text-[12px] font-medium text-ink">{fileName}</span>
												{dirName && <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-subtle">{dirName}</span>}
											</div>
										);
									})}

								{trigger?.kind === "slash" &&
									slashSuggestions.map((cmd, index) => {
										const active = index === activeSuggestionIndex;
										const cleanName = sanitize(cmd.name);
										return (
											<div
												key={cmd.name}
												id={`${autocompleteListId}-${index}`}
												role="option"
												tabIndex={-1}
												aria-selected={active}
												data-autocomplete-option={`/${cmd.name}`}
												data-highlighted={active ? "" : undefined}
												onMouseDown={(event) => event.preventDefault()}
												onMouseEnter={() => setAutocompleteIndex(index)}
												onClick={() => applyAutocomplete(index)}
												className={cx(
													"flex min-h-[28px] cursor-default items-center gap-2 rounded-[4px] px-2 py-1 text-[12.5px] text-ink select-none",
													active && "bg-menu-hi",
												)}
											>
												<span className="shrink-0 font-mono text-[12px] font-medium text-ink">/{cleanName}</span>
												{cmd.description && (
													<span className="min-w-0 flex-1 truncate text-[12px] text-muted">{sanitize(cmd.description)}</span>
												)}
												{cmd.source && <span className="ml-auto shrink-0 text-[10.5px] text-subtle">{cmd.source}</span>}
											</div>
										);
									})}
							</div>
						</PopoverContent>
					</Popover>
				)}

				{surfaceChips && surfaceChips.length > 0 && (
					<div className="flex flex-wrap items-center gap-1.5 px-3 pt-2.5" data-surface-context-strip="">
						{surfaceChips.map((chip) => {
							const cleanLabel = sanitize(chip.label.trim()) || chip.kind;
							const chipImageCheck = chip.image
								? classifyImageContent({
										mimeType: chip.image.mimeType,
										data: chip.image.data.replace(/^data:[^;,]+;base64,/i, ""),
									})
								: undefined;
							const chipThumb = chipImageCheck?.kind === "allowed" ? chipImageCheck.src : undefined;
							return (
								<span
									key={chip.id}
									data-surface-chip={chip.id}
									data-surface-chip-kind={chip.kind}
									className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-[var(--ws-subtle,var(--color-soft))] py-0.5 pr-1.5 pl-2 text-[11.5px] text-muted"
								>
									{chipThumb ? (
										<img src={chipThumb} alt="" className="size-3.5 shrink-0 rounded-full object-cover" />
									) : (
										<SurfaceChipGlyph kind={chip.kind} />
									)}
									<span className="max-w-[220px] truncate text-ink">{cleanLabel}</span>
									{chip.dismissible !== false && onDismissSurfaceChip && (
										<button
											type="button"
											disabled={disabled}
											onClick={() => onDismissSurfaceChip(chip.id)}
											aria-label={`Remove ${cleanLabel}`}
											data-dismiss-surface-chip={chip.id}
											className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-subtle transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
										>
											<ChipCloseGlyph />
										</button>
									)}
								</span>
							);
						})}
					</div>
				)}

				{images.length > 0 && (
					<div className="flex flex-wrap gap-1.5 px-3 pt-2.5" data-composer-images="">
						{images.map((img, index) => {
							const check = classifyImageContent(img);
							const safeUrl = check.kind === "allowed" ? check.src : undefined;
							const shortMime = img.mimeType.replace(/^image\//, "").toUpperCase();
							return (
								<div
									key={`${img.mimeType}-${index}`}
									className="inline-flex items-center gap-1.5 rounded-[5px] border border-line bg-sidebar px-1.5 py-1 text-[11.5px] text-muted"
									data-composer-image-chip={index}
								>
									{safeUrl && <img src={safeUrl} alt="" className="size-7 rounded-[3px] object-cover" />}
									<span className="font-mono text-[10.5px] text-subtle">{shortMime}</span>
									<button
										type="button"
										disabled={disabled}
										onClick={() => setImages((current) => current.filter((_, i) => i !== index))}
										aria-label="Remove attached image"
										data-remove-image={index}
										className="inline-flex size-4 items-center justify-center rounded-[3px] text-muted hover:bg-hover hover:text-ink"
									>
										<ChipCloseGlyph />
									</button>
								</div>
							);
						})}
					</div>
				)}

				<textarea
					ref={textareaRef}
					value={draft}
					rows={1}
					disabled={disabled}
					placeholder={computedPlaceholder}
					aria-label="Prompt composer"
					aria-autocomplete="list"
					aria-controls={autocompleteOpen ? autocompleteListId : undefined}
					aria-activedescendant={autocompleteOpen ? `${autocompleteListId}-${activeSuggestionIndex}` : undefined}
					onChange={(event) => {
						setDraft(event.target.value);
						setCaret(event.target.selectionStart ?? event.target.value.length);
						setAutocompleteIndex(0);
						setDismissedTriggerKey(null);
					}}
					onClick={(event) => {
						setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
					}}
					onKeyUp={(event) => {
						if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Escape") {
							setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
						}
					}}
					onSelect={(event) => {
						setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
					}}
					onKeyDown={handleTextareaKeyDown}
					onPaste={handlePaste}
					onCompositionStart={() => {
						composingRef.current = true;
					}}
					onCompositionEnd={() => {
						composingRef.current = false;
					}}
					data-composer-textarea=""
					data-agent-composer=""
					className={cx(
						"block max-h-48 w-full resize-none overflow-y-auto border-0 bg-transparent px-3 leading-[1.45] text-ink outline-none placeholder:text-subtle",
						compact ? "min-h-[38px] pt-2 pb-1 text-[13px]" : "min-h-[42px] pt-2.5 pb-1 text-[13.5px]",
					)}
				/>

				<div className="flex flex-wrap items-center justify-between gap-1.5 px-2 pt-1 pb-2" data-composer-controls="">
					<div className="flex flex-wrap items-center gap-0.5">
						<input
							ref={fileInputRef}
							type="file"
							accept="image/*"
							multiple
							hidden
							onChange={handleFileInputChange}
							data-composer-file-input=""
							data-agent-image-input=""
						/>
						<button
							type="button"
							disabled={disabled || images.length >= LIMITS.maxAgentImages}
							onClick={() => fileInputRef.current?.click()}
							aria-label="Attach image"
							data-tip="Attach image"
							data-composer-attach=""
							className="inline-flex size-[26px] items-center justify-center rounded-[4px] text-muted transition-colors duration-100 outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45"
						>
							<Icon name="plus" size={14} />
						</button>

						<ModelPickerPopover
							providers={providers}
							provider={provider}
							modelId={modelId}
							disabled={disabled || !onSelectModel}
							open={modelPickerOpen}
							onOpenChange={setModelPickerOpen}
							onSelect={(nextProvider, nextModelId) => onSelectModel?.(nextProvider, nextModelId)}
							canManageProviders={canManageProviders}
							onConnectProvider={onConnectProvider}
							preferences={modelPreferences}
							onPreferencesChange={onModelPreferencesChange}
							side="top"
							align="start"
						/>

						<ThinkingEffortPicker
							value={thinking}
							onChange={(level) => onThinkingChange?.(level)}
							reasoningSupported={activeModelMeta?.reasoning}
							disabled={disabled || !onThinkingChange}
							side="top"
							align="start"
						/>

						<ModeStatusPill
							sessionModes={sessionModes}
							selfdrive={selfdrive}
							onToggleSelfdrive={onToggleSelfdrive}
							disabled={disabled}
							side="top"
							align="start"
						/>
					</div>

					<div className="ml-auto flex items-center gap-1.5">
						{contextUsage && <ContextUsageMeter usage={contextUsage} onCompact={onCompact} disabled={disabled} />}

						{showDeliverySelector && (
							<DropdownMenu>
								<DropdownMenuTrigger
									type="button"
									disabled={disabled}
									aria-label={`Delivery mode: ${delivery === "steer" ? "Steer" : "Follow up"}`}
									data-composer-delivery=""
									data-delivery-mode={delivery}
									className="inline-flex h-[26px] items-center gap-1 rounded-[4px] border border-line bg-sidebar px-2 text-[11.5px] font-medium text-ink outline-none select-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-45"
								>
									<span>{delivery === "steer" ? "Steer" : "Follow up"}</span>
									<ChevronGlyph />
								</DropdownMenuTrigger>
								<DropdownMenuContent side="top" align="end" sideOffset={6} className="min-w-[215px]">
									<DropdownMenuItem onClick={() => setDelivery("steer")} data-delivery-option="steer">
										<DropdownMenuIcon>{delivery === "steer" ? <CheckGlyph /> : null}</DropdownMenuIcon>
										<span className={cx("shrink-0", delivery === "steer" && "font-medium")}>Steer</span>
										<DropdownMenuHint className="ml-auto">Redirect current turn</DropdownMenuHint>
									</DropdownMenuItem>
									<DropdownMenuItem onClick={() => setDelivery("follow_up")} data-delivery-option="follow_up">
										<DropdownMenuIcon>{delivery === "follow_up" ? <CheckGlyph /> : null}</DropdownMenuIcon>
										<span className={cx("shrink-0", delivery === "follow_up" && "font-medium")}>Follow up</span>
										<DropdownMenuHint className="ml-auto">Queue after turn</DropdownMenuHint>
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
						)}

						{showStopButton ? (
							<button
								type="button"
								disabled={disabled}
								onClick={() => onAbort?.()}
								aria-label="Stop generation"
								data-tip="Stop"
								data-tip-keys="Esc"
								data-composer-stop=""
								className="inline-flex size-7 items-center justify-center rounded-full bg-ink text-page transition-opacity duration-100 outline-none hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-35"
							>
								<StopSquareGlyph />
							</button>
						) : (
							<button
								type="button"
								disabled={!canSubmit}
								onClick={() => void submitPrompt()}
								aria-label={running ? (delivery === "steer" ? "Steer agent" : "Queue follow-up") : "Send prompt"}
								data-tip={running ? (delivery === "steer" ? "Steer" : "Queue follow-up") : "Send"}
								data-tip-keys="Enter"
								data-composer-send=""
								data-agent-send=""
								className={cx(
									"inline-flex h-7 items-center justify-center gap-1 rounded-full bg-ink text-page transition-opacity duration-100 outline-none not-disabled:hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-30",
									running && hasDraft ? "px-2.5 text-[12px] font-medium" : "w-7",
								)}
							>
								{running && hasDraft && <span>{delivery === "steer" ? "Steer" : "Queue"}</span>}
								<UpArrowGlyph />
							</button>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
