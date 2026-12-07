import {
	useCallback,
	useEffect,
	useEffectEvent,
	useId,
	useMemo,
	useRef,
	useState,
	type ChangeEvent,
	type ClipboardEvent,
	type DragEvent,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
} from "react";
import { Icon } from "../../components/icons";
import { cx } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from "../../components/ui-shadcn/dropdown-menu";
import { Popover, PopoverContent } from "../../components/ui-shadcn/popover";
import { classifyImageContent } from "../../lib/safe-image";
import { PREWARM_DEBOUNCE_MS } from "../client";
import { LIMITS, sanitize, type AgentImage, type AgentKind, type AgentThinkingLevel } from "../contract";
import { rankPaths } from "../fuzzy";
import type { AgentMutationMeta } from "../optimistic-ledger";
import { resolveSlashCommands } from "../slash-commands";
import { useOptionalTargetAgentStream } from "./AgentStreamContext";
import { ContextTelemetryTrigger } from "./hud/HudBezel";
import { useHudTelemetry } from "./hud/HudTelemetryContext";
import { matchCatalogEntry, useModelCatalog } from "./hud/modelCatalogClient";
import { EffortBars, inferMaker, MakerLogo, ServiceTierIcon } from "./hud/modelIcons";
import { ToolStatsPopover } from "./hud/ToolStatsPopover";
import {
	SERVICE_TIERS,
	thinkingBarCount,
	thinkingDisplayLabel,
	thinkingToChartEffort,
	TIER_META,
	type AgentTelemetrySnapshot,
	type ServiceTier,
} from "./hud/types";
import { WaterfallPopover } from "./hud/WaterfallPopover";
import { ModeStatusPill } from "./ModeStatusPill";
import { cleanModelLabel, ModelPickerPopover } from "./ModelPickerPopover";
import { findModelMetadata, formatContextWindow, type HarnessModelProvider, type ModelPreferences } from "./modelPreferences";
import {
	extractContextImages,
	prependSurfaceContext,
	type SurfaceContextChip,
	type SurfaceContextChipKind,
} from "./surfaceContext";
import { WorkingRing } from "./status";
import { cycleThinkingLevel, THINKING_EFFORT_OPTIONS } from "./ThinkingEffortPicker";
import { useDelayedPending } from "./useDelayedPending";

function supportsCssFieldSizing(): boolean {
	return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");
}

function LiveWaterfallPopover({
	fallbackTelemetry,
	onClose,
}: {
	fallbackTelemetry?: AgentTelemetrySnapshot;
	onClose: () => void;
}) {
	const stream = useOptionalTargetAgentStream();
	const telemetry = stream?.telemetry ?? fallbackTelemetry;
	return <WaterfallPopover turns={telemetry?.turns} onClose={onClose} />;
}

function LiveToolStatsPopover({
	fallbackTelemetry,
	onClose,
}: {
	fallbackTelemetry?: AgentTelemetrySnapshot;
	onClose: () => void;
}) {
	const stream = useOptionalTargetAgentStream();
	const telemetry = stream?.telemetry ?? fallbackTelemetry;
	return <ToolStatsPopover toolStats={telemetry?.toolStats} turns={telemetry?.turns} onClose={onClose} />;
}

function LiveCompactContextUsageMeter({
	fallbackUsage,
	onCompact,
	compacting = false,
	disabled,
}: {
	fallbackUsage?: HarnessContextUsage;
	onCompact?: () => void;
	compacting?: boolean;
	disabled: boolean;
}) {
	const stream = useOptionalTargetAgentStream();
	const usage = stream?.contextUsage ?? fallbackUsage;
	if (!usage) return null;
	return <ContextUsageMeter usage={usage} onCompact={onCompact} compacting={compacting} disabled={disabled} />;
}

export type { HarnessModelOption, HarnessModelProvider } from "./modelPreferences";
export type { AgentTelemetrySnapshot, ServiceTier } from "./hud/types";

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

type ActiveHudPopover = "model" | "telemetry" | "waterfall" | "tools" | null;

const MAX_AUTOCOMPLETE_ITEMS = 10;
const MAX_TEXTAREA_HEIGHT_PX = 192; // max-h-48

export const HUD_HOVER_OPEN_DELAY_MS = 90;
export const HUD_UPWARD_TRAVEL_GRACE_MS = 560;
export const HUD_SIDE_LEAVE_CLOSE_DELAY_MS = 260;
export const HUD_POPOVER_LEAVE_CLOSE_DELAY_MS = 240;
export const HUD_CLICK_AFTER_HOVER_GUARD_MS = 450;

/** Detects an active `@file` mention or leading `/command` token at `cursor`. */
export function detectAutocompleteTrigger(text: string, cursor: number): AutocompleteTrigger | null {
	const safeCursor = Math.max(0, Math.min(cursor, text.length));
	const before = text.slice(0, safeCursor);

	const slashMatch = /^\/([^\s]*)$/.exec(before);
	if (slashMatch) {
		return {
			kind: "slash",
			query: slashMatch[1] ?? "",
			start: 0,
			end: safeCursor,
		};
	}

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

export function filterSlashCommands(query: string, commands: readonly HarnessSlashCommand[]): HarnessSlashCommand[] {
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
			className="mx-1 mb-1.5 flex items-center justify-between gap-2 rounded-[8px] bg-soft px-3 py-1.5 text-[12px]"
			data-composer-diff-bar=""
		>
			<div className="flex min-w-0 items-center gap-2">
				<Icon name="file" size={12} className="shrink-0 text-muted" />
				<span className="truncate font-medium text-ink tnum">
					{changedFiles.count} {fileWord} changed
				</span>
				{hasLineStats && (
					<span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] text-subtle tnum" data-composer-diff-stats="">
						{changedFiles.added !== undefined && <span style={{ color: "var(--color-green)" }}>+{changedFiles.added}</span>}
						{changedFiles.removed !== undefined && <span style={{ color: "var(--color-red)" }}>-{changedFiles.removed}</span>}
					</span>
				)}
			</div>
			{onReviewChanges && (
				<button
					type="button"
					disabled={disabled}
					onClick={onReviewChanges}
					className="inline-flex h-[24px] items-center rounded-[6px] px-2 text-[12px] font-medium ws-ghost disabled:opacity-45"
					data-composer-review-changes=""
				>
					Review
				</button>
			)}
		</div>
	);
}

/**
 * Compact monochrome context-window meter (`ring + tabular %`). Used in narrow `compact` panes.
 */
export function ContextUsageMeter({
	usage,
	onCompact,
	compacting = false,
	disabled = false,
}: {
	usage: HarnessContextUsage;
	onCompact?: () => void;
	compacting?: boolean;
	disabled?: boolean;
}) {
	const pct = Math.max(0, Math.min(100, Math.round(usage.percent)));
	const radius = 5;
	const circumference = 2 * Math.PI * radius;
	const dashOffset = circumference * (1 - pct / 100);
	const tokensLabel = formatContextWindow(usage.tokens) ?? String(usage.tokens);
	const windowLabel = formatContextWindow(usage.contextWindow) ?? String(usage.contextWindow);
	const tipText = compacting
		? "Compacting context…"
		: `Context ${tokensLabel} / ${windowLabel} (${pct}%)${onCompact ? " — Click to compact" : ""}`;

	return (
		<button
			type="button"
			disabled={disabled || compacting || !onCompact}
			aria-busy={compacting || undefined}
			onClick={() => {
				if (!compacting) onCompact?.();
			}}
			aria-label={
				compacting
					? "Compacting context…"
					: onCompact
						? `Context usage ${pct}%, click to compact`
						: `Context usage ${pct}%`
			}
			data-context-usage-meter=""
			data-hud-compacting={compacting ? "true" : undefined}
			data-tip={tipText}
			className={cx(
				"inline-flex h-[28px] items-center gap-1.5 rounded-[6px] px-2 text-[12px] text-muted transition-colors duration-[120ms] outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
				onCompact && !disabled && !compacting ? "hover:bg-hover hover:text-ink" : "opacity-75",
			)}
		>
			{compacting ? (
				<>
					<WorkingRing size={11} />
					<span>Compacting…</span>
				</>
			) : (
				<>
					<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="shrink-0 -rotate-90">
						<circle cx="7" cy="7" r={radius} fill="none" stroke="currentColor" strokeOpacity={0.2} strokeWidth={1.6} />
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
				</>
			)}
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
	switchingModel?: boolean;
	onSelectModel?: (
		provider: string,
		modelId: string,
		serviceTier?: ServiceTier,
		thinking?: AgentThinkingLevel,
	) => void;
	/** True when the connected daemon advertises `"agent.atomic_config"`, enabling 1-RPC `set_model` with `thinking`. */
	supportsAtomicConfig?: boolean;
	canManageProviders?: boolean;
	onConnectProvider?: (providerId?: string) => void;
	thinking?: AgentThinkingLevel;
	onThinkingChange?: (level: AgentThinkingLevel) => void;
	/** Optional live Service Tier (`standard` | `fast` | `flex`) & setter. */
	serviceTier?: ServiceTier;
	onChangeServiceTier?: (tier: ServiceTier) => void | Promise<void>;
	/** Optional live HUD telemetry snapshot (degrades gracefully on older nodes without telemetry). */
	telemetry?: AgentTelemetrySnapshot;
	sessionModes?: readonly string[];
	selfdrive?: boolean;
	onToggleSelfdrive?: (nextEnabled: boolean) => void;
	/** Live context usage for the Context Memory Map; clicking invokes `onCompact`. */
	contextUsage?: HarnessContextUsage;
	onCompact?: () => void;
	/** True while a context compaction command is in flight (shows tactile `Compacting…` feedback & dedups clicks). */
	compacting?: boolean;
	/** Per-agent optimistic mutation metadata from `NodesClient`'s `OptimisticLedger`. */
	mutationMeta?: AgentMutationMeta;
	/** Optional docked diff review strip shown above the composer when `count > 0`. */
	changedFiles?: HarnessChangedFileSummary;
	onReviewChanges?: () => void;
	/** Transparent removable surface context chips (code selection, browser pin, desktop frame, etc.). */
	surfaceChips?: readonly SurfaceContextChip[];
	onDismissSurfaceChip?: (id: string) => void;
	/** Workspace file paths for `@file` mention autocomplete. */
	filePaths?: readonly string[];
	/** Recently modified / changed workspace file paths boosted to the top on empty `@` query. */
	recentFilePaths?: readonly string[];
	/** True while workspace file paths are loading on a cold cache miss. */
	filePathsLoading?: boolean;
	/** Registered slash commands for `/` autocomplete (falls back to 3-tier built-ins at 0ms). */
	availableCommands?: readonly HarnessSlashCommand[];
	/** Slash command profile (`agent` by default; `conversation` for repo-less chats). */
	slashCommandKind?: AgentKind;
	running?: boolean;
	sending?: boolean;
	disabled?: boolean;
	placeholder?: string;
	autoFocus?: boolean;
	error?: string;
	onSubmit: (payload: ComposerSubmitPayload) => void | Promise<void>;
	onAbort?: () => void;
	/** Silent typing-triggered pre-warm callback for hibernated agents (Locked Decision #1). */
	onPrewarm?: () => void;
	/** True when `connected && runState === "hibernated" && !agent.archived`. */
	canPrewarm?: boolean;
	/** Optional agent scope key so switching agents inside a mounted dock cancels any pending pre-warm timer. */
	prewarmScopeKey?: string;
	modelPreferences?: ModelPreferences;
	onModelPreferencesChange?: (prefs: ModelPreferences) => void;
	/** Compact mode for narrow docked sidebars (e.g. `CompanionAgentPane` at 340px). */
	compact?: boolean;
	className?: string;
}

/**
 * Serene Single-Layer ComposerDock:
 * - Optional quiet borderless `ChangesReviewBar`
 * - Mutually exclusive floating popovers (`ModelPickerPopover`, on-demand `ContextTelemetryTrigger` card,
 *   `Live Turn Waterfall`, `Tool Execution & Latency`)
 * - Single `.surface-composer` container (`rounded-[12px]`, subtle hairline border, gentle focus state)
 * - Auto-growing borderless textarea with `@file` mention and `/` slash-command autocomplete
 * - Borderless bottom toolbar: `+` attach, clean Model trigger (`MakerLogo` + cleaned title + optional quiet
 *   context suffix), Thinking Effort trigger (hidden quietly on non-reasoning models), active Service Tier pill,
 *   `ModeStatusPill`, quiet micro Context Ring + on-demand Telemetry popover, conditional Steer/Follow-up selector,
 *   and crisp circular Send/Stop button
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
	switchingModel = false,
	onSelectModel,
	supportsAtomicConfig = false,
	canManageProviders = false,
	onConnectProvider,
	thinking,
	onThinkingChange,
	serviceTier: propServiceTier,
	onChangeServiceTier: propOnChangeServiceTier,
	telemetry: propTelemetry,
	sessionModes,
	selfdrive,
	onToggleSelfdrive,
	contextUsage,
	onCompact,
	compacting = false,
	mutationMeta,
	changedFiles,
	onReviewChanges,
	surfaceChips,
	onDismissSurfaceChip,
	filePaths = [],
	recentFilePaths,
	filePathsLoading = false,
	availableCommands,
	slashCommandKind = "agent",
	running = false,
	sending = false,
	disabled = false,
	placeholder,
	autoFocus = false,
	error,
	onSubmit,
	onAbort,
	onPrewarm,
	canPrewarm = false,
	prewarmScopeKey,
	modelPreferences,
	onModelPreferencesChange,
	compact = false,
	className,
}: ComposerDockProps) {
	const hudCtx = useHudTelemetry();
	const telemetry = propTelemetry ?? hudCtx?.telemetry;
	const effectiveServiceTier: ServiceTier = propServiceTier ?? hudCtx?.serviceTier ?? "standard";
	const rawServiceTierHandler = propOnChangeServiceTier ?? hudCtx?.onChangeServiceTier;
	const canChangeServiceTier = Boolean(rawServiceTierHandler);
	const handleChangeServiceTier = useCallback(
		(tier: ServiceTier) => {
			const handler = propOnChangeServiceTier ?? hudCtx?.onChangeServiceTier;
			if (!handler) return;
			try {
				const result = handler(tier);
				if (result && typeof (result as PromiseLike<unknown>).then === "function") {
					void Promise.resolve(result).catch(() => {});
				}
			} catch {
				// Errors are reported by the upstream ledger / owner handler.
			}
		},
		[hudCtx, propOnChangeServiceTier],
	);

	const [localDraft, setLocalDraft] = useState(defaultValue);
	const draft = controlledValue ?? localDraft;

	const [localImages, setLocalImages] = useState<AgentImage[]>([]);
	const images = controlledImages ?? localImages;

	const [delivery, setDelivery] = useState<ComposerDeliveryMode>("steer");
	const [submitting, setSubmitting] = useState(false);
	const [activePopover, setActivePopover] = useState<ActiveHudPopover>(null);
	const [modelOpenedByHover, setModelOpenedByHover] = useState(false);
	const [effortMenuOpen, setEffortMenuOpen] = useState(false);
	const [dragActive, setDragActive] = useState(false);
	const [caret, setCaret] = useState(draft.length);
	const [autocompleteIndex, setAutocompleteIndex] = useState(0);
	const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);

	const [capsuleEl, setCapsuleEl] = useState<HTMLDivElement | null>(null);
	const [dockNarrow, setDockNarrow] = useState(false);
	const composingRef = useRef(false);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const composerBoxRef = useRef<HTMLDivElement>(null);
	const dockWrapRef = useRef<HTMLDivElement>(null);
	const lastMeasuredDraftRef = useRef<string>("");
	const lastMeasuredHeightRef = useRef<string>("");

	useEffect(() => {
		const el = dockWrapRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const update = (width: number) => setDockNarrow(width > 0 && width < 720);
		update(el.getBoundingClientRect().width);
		const ro = new ResizeObserver((entries) => {
			const w = entries[0]?.contentRect.width ?? el.getBoundingClientRect().width;
			update(w);
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, []);
	const modelOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const modelCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const openedByHoverAtRef = useRef<number>(0);
	const autocompleteListId = useId();

	const modelPickerOpen = activePopover === "model";
	const telemetryOpen = activePopover === "telemetry";
	const waterfallOpen = activePopover === "waterfall";
	const toolStatsOpen = activePopover === "tools";

	const catalog = useModelCatalog(modelPickerOpen || telemetryOpen || Boolean(telemetry?.usage));

	const cancelModelOpenTimer = useCallback(() => {
		if (modelOpenTimerRef.current !== null) {
			clearTimeout(modelOpenTimerRef.current);
			modelOpenTimerRef.current = null;
		}
	}, []);

	const cancelModelCloseTimer = useCallback(() => {
		if (modelCloseTimerRef.current !== null) {
			clearTimeout(modelCloseTimerRef.current);
			modelCloseTimerRef.current = null;
		}
	}, []);

	useEffect(() => {
		return () => {
			cancelModelOpenTimer();
			cancelModelCloseTimer();
		};
	}, [cancelModelCloseTimer, cancelModelOpenTimer]);

	const openModelPicker = useCallback(
		(byHover: boolean) => {
			cancelModelCloseTimer();
			cancelModelOpenTimer();
			setModelOpenedByHover(byHover);
			if (byHover) {
				openedByHoverAtRef.current = performance.now();
			} else {
				openedByHoverAtRef.current = 0;
			}
			setActivePopover("model");
		},
		[cancelModelCloseTimer, cancelModelOpenTimer],
	);

	const closeModelPicker = useCallback(() => {
		cancelModelCloseTimer();
		cancelModelOpenTimer();
		openedByHoverAtRef.current = 0;
		setModelOpenedByHover(false);
		setActivePopover((cur) => (cur === "model" ? null : cur));
	}, [cancelModelCloseTimer, cancelModelOpenTimer]);

	const scheduleModelClose = useCallback(
		(delayMs: number) => {
			cancelModelCloseTimer();
			modelCloseTimerRef.current = setTimeout(() => {
				modelCloseTimerRef.current = null;
				closeModelPicker();
			}, delayMs);
		},
		[cancelModelCloseTimer, closeModelPicker],
	);

	// Close inline HUD popovers on outside click (Base UI portal Popover handles outside-press in compact mode).
	useEffect(() => {
		if (activePopover === null || (compact && activePopover === "model")) return;
		const onPointerDown = (event: MouseEvent) => {
			if (!dockWrapRef.current?.contains(event.target as Node)) {
				cancelModelOpenTimer();
				cancelModelCloseTimer();
				setActivePopover(null);
			}
		};
		document.addEventListener("mousedown", onPointerDown);
		return () => document.removeEventListener("mousedown", onPointerDown);
	}, [activePopover, cancelModelCloseTimer, cancelModelOpenTimer, compact]);

	const setDraft = (next: string) => {
		if (controlledValue === undefined) setLocalDraft(next);
		onValueChange?.(next);
	};

	const setImages = (next: AgentImage[] | ((prev: AgentImage[]) => AgentImage[])) => {
		const resolved = typeof next === "function" ? next(images) : next;
		if (controlledImages === undefined) setLocalImages(resolved);
		onImagesChange?.(resolved);
	};

	// Auto-grow textarea height smoothly up to `max-h-48` (192px) without forced layout reflow on empty/unchanged drafts.
	useEffect(() => {
		const el = textareaRef.current;
		if (!el || supportsCssFieldSizing()) return;
		if (draft.length === 0) {
			lastMeasuredDraftRef.current = "";
			if (lastMeasuredHeightRef.current !== "" || el.style.height !== "") {
				el.style.height = "";
				lastMeasuredHeightRef.current = "";
			}
			return;
		}
		if (lastMeasuredDraftRef.current === draft) return;
		lastMeasuredDraftRef.current = draft;

		const measure = () => {
			el.style.height = "auto";
			const nextHeight = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT_PX)}px`;
			if (nextHeight !== lastMeasuredHeightRef.current || el.style.height !== nextHeight) {
				el.style.height = nextHeight;
				lastMeasuredHeightRef.current = nextHeight;
			}
		};

		if (typeof requestAnimationFrame !== "function") {
			measure();
			return;
		}
		const rafId = requestAnimationFrame(measure);
		return () => cancelAnimationFrame(rafId);
	}, [draft]);

	useEffect(() => {
		if (autoFocus) {
			textareaRef.current?.focus();
		}
	}, [autoFocus]);

	const activeModelMeta = useMemo(() => findModelMetadata(providers, provider, modelId), [modelId, provider, providers]);
	const activeCatalogModel = useMemo(
		() => matchCatalogEntry(catalog.models, provider, modelId),
		[catalog.models, modelId, provider],
	);

	const effectiveTierForModel: ServiceTier = useMemo(() => {
		if (!activeCatalogModel) return effectiveServiceTier;
		return activeCatalogModel.tiers.includes(effectiveServiceTier) ? effectiveServiceTier : "standard";
	}, [activeCatalogModel, effectiveServiceTier]);

	const activeMaker = activeCatalogModel?.maker ?? inferMaker(provider, modelId);
	const activeCleanModel = useMemo(
		() =>
			cleanModelLabel(
				activeModelMeta?.modelName,
				modelId,
				activeCatalogModel?.name,
				activeModelMeta?.contextWindow,
				activeCatalogModel?.contextLabel,
			),
		[activeCatalogModel?.contextLabel, activeCatalogModel?.name, activeModelMeta?.contextWindow, activeModelMeta?.modelName, modelId],
	);
	const chartEffort = thinkingToChartEffort(thinking);

	const effectiveCaret = Math.min(caret, draft.length);
	const trigger = useMemo(() => detectAutocompleteTrigger(draft, effectiveCaret), [draft, effectiveCaret]);
	const triggerKey = trigger ? `${trigger.kind}:${trigger.start}:${trigger.query}` : null;

	const recentFilePathSet = useMemo(() => {
		const set = new Set<string>();
		if (recentFilePaths) {
			for (const path of recentFilePaths) {
				const clean = path.trim();
				if (clean) set.add(clean);
			}
		}
		return set;
	}, [recentFilePaths]);

	const resolvedCommands = useMemo(
		() => resolveSlashCommands(slashCommandKind, availableCommands),
		[availableCommands, slashCommandKind],
	);

	const fileSuggestions = useMemo(() => {
		if (trigger?.kind !== "file") return [];
		if (trigger.query === "") {
			const out: string[] = [];
			const seen = new Set<string>();
			if (recentFilePaths && recentFilePaths.length > 0) {
				for (const path of recentFilePaths) {
					const clean = path.trim();
					if (!clean || seen.has(clean)) continue;
					seen.add(clean);
					out.push(clean);
					if (out.length >= MAX_AUTOCOMPLETE_ITEMS) return out;
				}
			}
			for (const path of filePaths) {
				if (seen.has(path)) continue;
				seen.add(path);
				out.push(path);
				if (out.length >= MAX_AUTOCOMPLETE_ITEMS) break;
			}
			return out;
		}
		const hasRecent = recentFilePaths !== undefined && recentFilePaths.length > 0;
		if (filePaths.length === 0 && !hasRecent) return [];
		const pool = hasRecent ? Array.from(new Set([...recentFilePaths, ...filePaths])) : filePaths;
		return rankPaths(trigger.query, pool, MAX_AUTOCOMPLETE_ITEMS).map((item) => item.path);
	}, [filePaths, recentFilePaths, trigger]);

	const slashSuggestions = useMemo(() => {
		if (trigger?.kind !== "slash" || resolvedCommands.length === 0) return [];
		return filterSlashCommands(trigger.query, resolvedCommands);
	}, [resolvedCommands, trigger]);

	const suggestionCount = trigger?.kind === "file" ? fileSuggestions.length : trigger?.kind === "slash" ? slashSuggestions.length : 0;
	const showFileStatusRow =
		trigger?.kind === "file" &&
		fileSuggestions.length === 0 &&
		(filePathsLoading || (trigger.query.length > 0 && filePaths.length > 0));
	const autocompleteOpen = Boolean(
		trigger && (suggestionCount > 0 || showFileStatusRow) && triggerKey !== dismissedTriggerKey && !disabled,
	);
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

	const firePrewarm = useEffectEvent(() => {
		onPrewarm?.();
	});
	const prewarmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const prevHasDraftRef = useRef(false);
	const prevPrewarmScopeRef = useRef(prewarmScopeKey);

	const cancelPrewarmTimer = useCallback(() => {
		if (prewarmTimerRef.current !== null) {
			clearTimeout(prewarmTimerRef.current);
			prewarmTimerRef.current = null;
		}
	}, []);

	useEffect(() => {
		if (prevPrewarmScopeRef.current !== prewarmScopeKey) {
			prevPrewarmScopeRef.current = prewarmScopeKey;
			cancelPrewarmTimer();
			prevHasDraftRef.current = hasDraft;
			return;
		}
		const wasNonEmpty = prevHasDraftRef.current;
		prevHasDraftRef.current = hasDraft;
		if (!canPrewarm || disabled || !onPrewarm || !hasDraft) {
			cancelPrewarmTimer();
			return;
		}
		if (!wasNonEmpty && prewarmTimerRef.current === null) {
			prewarmTimerRef.current = setTimeout(() => {
				prewarmTimerRef.current = null;
				firePrewarm();
			}, PREWARM_DEBOUNCE_MS);
		}
	}, [canPrewarm, cancelPrewarmTimer, disabled, hasDraft, onPrewarm, prewarmScopeKey]);

	useEffect(() => () => cancelPrewarmTimer(), [cancelPrewarmTimer]);

	const submitPrompt = async () => {
		if (!canSubmit) return;
		cancelPrewarmTimer();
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
			if (suggestionCount > 0 && event.key === "ArrowDown") {
				event.preventDefault();
				setAutocompleteIndex((current) => (current + 1) % suggestionCount);
				return;
			}
			if (suggestionCount > 0 && event.key === "ArrowUp") {
				event.preventDefault();
				setAutocompleteIndex((current) => (current - 1 + suggestionCount) % suggestionCount);
				return;
			}
			if (suggestionCount > 0 && (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey))) {
				if (composingRef.current || event.nativeEvent.isComposing) return;
				if (event.key === "Enter" && trigger?.kind === "slash") {
					const picked = slashSuggestions[activeSuggestionIndex];
					if (picked && draft.trim().toLowerCase() === `/${picked.name.replace(/^\/+/, "").toLowerCase()}`) {
						event.preventDefault();
						setDismissedTriggerKey(triggerKey);
						void submitPrompt();
						return;
					}
				}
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
				if (modelPickerOpen) closeModelPicker();
				else openModelPicker(false);
				return;
			}
			if (lower === "e" && !disabled && activeModelMeta?.reasoning !== false && onThinkingChange) {
				event.preventDefault();
				onThinkingChange(cycleThinkingLevel(thinking));
				return;
			}
		}

		if (event.key === "Escape" && !event.defaultPrevented) {
			if (activePopover !== null) {
				event.preventDefault();
				cancelModelOpenTimer();
				cancelModelCloseTimer();
				setActivePopover(null);
				return;
			}
			if (running && !hasDraft && !autocompleteOpen && !disabled && !isAborting) {
				event.preventDefault();
				onAbort?.();
			}
		}
	};

	const handleCapsuleMouseEnter = () => {
		cancelModelCloseTimer();
		if (disabled || !onSelectModel || modelPickerOpen || effortMenuOpen || compact) return;
		cancelModelOpenTimer();
		modelOpenTimerRef.current = setTimeout(() => {
			modelOpenTimerRef.current = null;
			openModelPicker(true);
		}, HUD_HOVER_OPEN_DELAY_MS);
	};

	const handleCapsuleMouseLeave = (event: ReactMouseEvent<HTMLDivElement>) => {
		cancelModelOpenTimer();
		if (!modelPickerOpen || compact) return;
		const rect = event.currentTarget.getBoundingClientRect();
		const movingUp = event.clientY <= rect.top + 4;
		scheduleModelClose(movingUp ? HUD_UPWARD_TRAVEL_GRACE_MS : HUD_SIDE_LEAVE_CLOSE_DELAY_MS);
	};

	const handleModelTriggerClick = () => {
		if (disabled || !onSelectModel) return;
		cancelModelOpenTimer();
		if (!modelPickerOpen) {
			openModelPicker(false);
		} else if (openedByHoverAtRef.current === 0 || performance.now() - openedByHoverAtRef.current > HUD_CLICK_AFTER_HOVER_GUARD_MS) {
			closeModelPicker();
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

	const reasoningUnsupported = activeModelMeta?.reasoning === false;
	const pendingLanes = mutationMeta?.pendingLanes;
	const hasModelLanePending = Boolean(
		pendingLanes &&
			[...pendingLanes].some((lane) => lane.endsWith(":model") || lane.endsWith(":thinking") || lane.endsWith(":serviceTier")),
	);
	const isModelSyncing = Boolean(switchingModel || hasModelLanePending);
	const showSwitchingHairline = useDelayedPending(isModelSyncing, { showDelayMs: 350, minHoldMs: 300 });
	const isSelfdriveSyncing = Boolean(pendingLanes && [...pendingLanes].some((lane) => lane.endsWith(":selfdrive")));
	const showSelfdriveHairline = useDelayedPending(isSelfdriveSyncing, { showDelayMs: 350, minHoldMs: 300 });
	const isCompacting = Boolean(compacting || mutationMeta?.compactingSince);
	const isAborting = Boolean(mutationMeta?.abortingSince);
	const effortOptions = useMemo(
		() => [
			...THINKING_EFFORT_OPTIONS,
			{ level: "max" as const, label: "Max", description: "Peak reasoning budget", bars: 5 },
		],
		[],
	);

	return (
		<div
			ref={dockWrapRef}
			className={cx("relative mx-auto w-full", compact ? "max-w-[680px]" : "max-w-[780px]", className)}
			onKeyDown={handleDockKeyDown}
			data-composer-dock=""
		>
			{error && (
				<p role="alert" className="mb-1.5 px-1 text-[12px] text-red" data-composer-error="">
					{error}
				</p>
			)}

			{changedFiles && changedFiles.count > 0 && (
				<ChangesReviewBar changedFiles={changedFiles} onReviewChanges={onReviewChanges} disabled={disabled} />
			)}

			{/* Mutually-exclusive HUD Popovers anchored cleanly above the HUD frame */}
			{!compact && waterfallOpen && (
				<LiveWaterfallPopover fallbackTelemetry={telemetry} onClose={() => setActivePopover(null)} />
			)}
			{!compact && toolStatsOpen && (
				<LiveToolStatsPopover fallbackTelemetry={telemetry} onClose={() => setActivePopover(null)} />
			)}
			<ModelPickerPopover
				providers={providers}
				provider={provider}
				modelId={modelId}
				disabled={disabled || !onSelectModel}
				open={modelPickerOpen}
				onOpenChange={(next) => {
					if (next) openModelPicker(false);
					else closeModelPicker();
				}}
				onSelect={(nextProvider, nextModelId, nextServiceTier, nextThinking) => {
					const tierToSend =
						nextServiceTier !== undefined && nextServiceTier !== effectiveTierForModel ? nextServiceTier : undefined;
					if (supportsAtomicConfig && nextThinking !== undefined) {
						onSelectModel?.(nextProvider, nextModelId, tierToSend, nextThinking);
					} else if (tierToSend !== undefined) {
						onSelectModel?.(nextProvider, nextModelId, tierToSend);
					} else {
						onSelectModel?.(nextProvider, nextModelId);
					}
				}}
				thinking={thinking}
				onThinkingChange={onThinkingChange}
				supportsAtomicConfig={supportsAtomicConfig}
				serviceTier={effectiveTierForModel}
				onChangeServiceTier={canChangeServiceTier ? handleChangeServiceTier : undefined}
				renderTrigger={false}
				position={compact || dockNarrow ? "portal" : "inline-hud"}
				anchor={compact || dockNarrow ? capsuleEl : null}
				openedByHover={modelOpenedByHover}
				onPopoverMouseEnter={cancelModelCloseTimer}
				onPopoverMouseLeave={() => {
					if (!compact) scheduleModelClose(HUD_POPOVER_LEAVE_CLOSE_DELAY_MS);
				}}
				canManageProviders={canManageProviders}
				onConnectProvider={onConnectProvider}
				preferences={modelPreferences}
				onPreferencesChange={onModelPreferencesChange}
				side="top"
				align="start"
			/>

			{/* Serene Single-Layer Composer Surface (NO overflow-hidden so on-demand popovers never clip) */}
			<div
				ref={composerBoxRef}
				onDragOver={handleDragOver}
				onDragLeave={handleDragLeave}
				onDrop={handleDrop}
				className={cx(
					"surface-composer rounded-[12px] border border-line-strong bg-raised shadow-[var(--shadow-composer,var(--shadow-hud))] transition-colors duration-[120ms] focus-within:border-ink/25",
					dragActive && "ring-2 ring-accent/40",
				)}
				data-composer-frame=""
			>
				<Popover open={autocompleteOpen} modal={false}>
					<PopoverContent
						anchor={composerBoxRef}
						side="top"
						align="start"
						sideOffset={6}
						initialFocus={false}
						finalFocus={false}
						className="surface-popover w-[min(460px,calc(100vw-24px))] rounded-[12px] border border-menu-line bg-float p-1 shadow-[var(--shadow-popover,var(--shadow-float))]"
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
												"flex h-[28px] cursor-default items-center gap-2 rounded-[6px] px-2 text-[12px] text-ink select-none",
												active && "bg-menu-hi",
											)}
										>
											<Icon name="file" size={12} className="shrink-0 text-muted" />
											<span className="shrink-0 font-mono text-[12px] font-medium text-ink">{fileName}</span>
											{dirName && <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-subtle">{dirName}</span>}
											{recentFilePathSet.has(filePath) && (
												<span className="ml-auto shrink-0 rounded-[4px] bg-soft px-1.5 py-px text-[11px] font-medium text-subtle">
													modified
												</span>
											)}
										</div>
									);
								})}

							{showFileStatusRow && (
								<div
									className="flex h-[28px] items-center gap-2 px-2 text-[12px] text-subtle select-none"
									data-autocomplete-status=""
									{...(filePathsLoading ? { "data-autocomplete-loading": "" } : { "data-autocomplete-empty": "" })}
								>
									{filePathsLoading && <WorkingRing size={10} />}
									<span>{filePathsLoading ? "Indexing files…" : "No matching files"}</span>
								</div>
							)}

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
												"flex min-h-[28px] cursor-default items-center gap-2 rounded-[6px] px-2 py-1 text-[12px] text-ink select-none",
												active && "bg-menu-hi",
											)}
										>
											<span className="shrink-0 font-mono text-[12px] font-medium text-ink">/{cleanName}</span>
											{cmd.description && (
												<span className="min-w-0 flex-1 truncate text-[12px] text-muted">{sanitize(cmd.description)}</span>
											)}
											{cmd.source && <span className="ml-auto shrink-0 text-[11px] text-subtle">{cmd.source}</span>}
										</div>
									);
								})}
						</div>
					</PopoverContent>
				</Popover>

				{/* Integrated Hairline Top Telemetry Strip inside `.surface-composer` (absent on empty drafts & compact panes) */}
				{!compact && (
					<ContextTelemetryTrigger
						telemetry={telemetry}
						contextUsage={contextUsage}
						onCompact={onCompact}
						compacting={isCompacting}
						activeCatalogModel={activeCatalogModel}
						serviceTier={effectiveTierForModel}
						chartEffort={chartEffort}
						running={running}
						disabled={disabled}
						open={telemetryOpen}
						onOpenChange={(next) => {
							cancelModelOpenTimer();
							cancelModelCloseTimer();
							setActivePopover(next ? "telemetry" : null);
						}}
						waterfallOpen={waterfallOpen}
						onToggleWaterfall={() => {
							cancelModelOpenTimer();
							cancelModelCloseTimer();
							setActivePopover((cur) => (cur === "waterfall" ? null : "waterfall"));
						}}
						toolStatsOpen={toolStatsOpen}
						onToggleToolStats={() => {
							cancelModelOpenTimer();
							cancelModelCloseTimer();
							setActivePopover((cur) => (cur === "tools" ? null : "tools"));
						}}
					/>
				)}

				{surfaceChips && surfaceChips.length > 0 && (
					<div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-2.5" data-surface-context-strip="">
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
									className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-soft py-0.5 pr-1.5 pl-2.5 text-[11px] text-muted"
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
					<div className="flex flex-wrap gap-1.5 px-3.5 pt-2.5" data-composer-images="">
						{images.map((img, index) => {
							const check = classifyImageContent(img);
							const safeUrl = check.kind === "allowed" ? check.src : undefined;
							const shortMime = img.mimeType.replace(/^image\//, "").toUpperCase();
							return (
								<div
									key={`${img.mimeType}-${index}`}
									className="inline-flex items-center gap-1.5 rounded-[6px] bg-soft px-1.5 py-1 text-[11px] text-muted"
									data-composer-image-chip={index}
								>
									{safeUrl && <img src={safeUrl} alt="" className="size-7 rounded-[4px] object-cover" />}
									<span className="font-mono text-[11px] text-subtle">{shortMime}</span>
									<button
										type="button"
										disabled={disabled}
										onClick={() => setImages((current) => current.filter((_, i) => i !== index))}
										aria-label="Remove attached image"
										data-remove-image={index}
										className="inline-flex size-4 items-center justify-center rounded-[4px] text-muted transition-colors hover:bg-hover hover:text-ink"
									>
										<ChipCloseGlyph />
									</button>
								</div>
							);
						})}
					</div>
				)}

				{/* Borderless Prompt Composer */}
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
						const nextValue = event.target.value;
						const nextCaret = event.target.selectionStart ?? nextValue.length;
						setDraft(nextValue);
						setCaret((cur) => (cur === nextCaret ? cur : nextCaret));
						setAutocompleteIndex((cur) => (cur === 0 ? cur : 0));
						setDismissedTriggerKey((cur) => (cur === null ? cur : null));
					}}
					onClick={(event) => {
						const nextCaret = event.currentTarget.selectionStart ?? event.currentTarget.value.length;
						setCaret((cur) => (cur === nextCaret ? cur : nextCaret));
					}}
					onKeyUp={(event) => {
						if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Escape") {
							const nextCaret = event.currentTarget.selectionStart ?? event.currentTarget.value.length;
							setCaret((cur) => (cur === nextCaret ? cur : nextCaret));
						}
					}}
					onSelect={(event) => {
						const nextCaret = event.currentTarget.selectionStart ?? event.currentTarget.value.length;
						setCaret((cur) => (cur === nextCaret ? cur : nextCaret));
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
						"block max-h-48 w-full resize-none overflow-y-auto border-0 bg-transparent font-reading text-ink outline-none [field-sizing:content] placeholder:text-subtle",
						compact ? "min-h-[40px] px-3 pt-2.5 pb-1 text-[13px] leading-[1.5]" : "min-h-[46px] px-4 pt-3 pb-1.5 text-[15px] leading-[1.55]",
					)}
				/>

				{/* Effortless Borderless Bottom Toolbar (38px, zero iron-box capsule!) */}
				<div className="flex min-h-[38px] flex-wrap items-center justify-between gap-1.5 px-2.5 pt-1 pb-2" data-composer-controls="">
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
							className="inline-flex size-[28px] items-center justify-center rounded-[6px] text-muted transition-colors duration-[120ms] outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45"
						>
							<Icon name="plus" size={14} />
						</button>

						{/* Clean Borderless Model Trigger (hover opens adaptive ModelPickerPopover) */}
						<div
							ref={setCapsuleEl}
							onMouseEnter={handleCapsuleMouseEnter}
							onMouseLeave={handleCapsuleMouseLeave}
							className="relative inline-flex items-center"
						>
							<button
								type="button"
								disabled={disabled || !onSelectModel}
								aria-haspopup="dialog"
								aria-expanded={modelPickerOpen}
								aria-busy={isModelSyncing || undefined}
								aria-label={modelId?.trim() ? `Model: ${activeCleanModel.title}` : "Select model"}
								data-model-picker-trigger=""
								data-model-switching={isModelSyncing ? "true" : undefined}
								data-tip={isModelSyncing ? "Switching model…" : "Switch model"}
								data-tip-keys="⌘⇧M"
								onClick={handleModelTriggerClick}
								className={cx(
									"relative inline-flex h-[28px] max-w-[248px] items-center gap-1.5 overflow-hidden rounded-[6px] px-2 text-[13px] transition-colors duration-[120ms] outline-none select-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45",
									modelPickerOpen && "bg-hover",
									modelId?.trim() ? "font-medium text-ink" : "text-muted hover:text-ink",
								)}
							>
								{showSwitchingHairline && (
									<span
										aria-hidden="true"
										data-model-switching-hairline=""
										className="pika-hairline-sweep pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px]"
									/>
								)}
								<span className="inline-flex size-3.5 shrink-0 items-center justify-center">
									<MakerLogo maker={activeMaker} size={14} />
								</span>
								<span className="hud-model-title truncate text-[13px] font-medium text-ink">
									{activeCleanModel.title}
								</span>
								{!compact && activeCleanModel.contextTag && (
									<span className="shrink-0 font-mono text-[12px] font-normal text-subtle tnum" data-model-trigger-context="">
										{activeCleanModel.contextTag}
									</span>
								)}
								<ChevronGlyph />
							</button>
						</div>

						{/* Thinking Effort Trigger (omitted/hidden quietly when model does not support reasoning) */}
						{reasoningUnsupported ? (
							/* Hidden disabled anchor keeps non-reasoning keyboard/test invariants without visual noise. */
							<button
								type="button"
								hidden
								disabled
								aria-hidden="true"
								tabIndex={-1}
								data-thinking-picker=""
								data-thinking-unsupported="true"
							/>
						) : (
							<DropdownMenu
								open={effortMenuOpen}
								onOpenChange={(next) => {
									setEffortMenuOpen(next);
									if (next) closeModelPicker();
								}}
							>
								<DropdownMenuTrigger
									type="button"
									disabled={disabled || !onThinkingChange}
									aria-label={`Thinking effort: ${thinkingDisplayLabel(thinking)}`}
									data-thinking-picker=""
									data-thinking-level={thinking ?? "medium"}
									data-tip="Thinking effort"
									data-tip-keys="⌘⇧E"
									className="inline-flex h-[28px] items-center gap-1.5 rounded-[6px] px-2 text-[13px] text-muted transition-colors duration-[120ms] outline-none select-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45"
								>
									<EffortBars bars={thinkingBarCount(thinking)} />
									<span className="truncate">{thinkingDisplayLabel(thinking)}</span>
								</DropdownMenuTrigger>
								<DropdownMenuContent side="top" align="start" sideOffset={6} className="min-w-[210px]" data-thinking-menu="">
									<DropdownMenuGroup>
										<DropdownMenuLabel>Thinking effort</DropdownMenuLabel>
										{effortOptions.map((option) => {
											const active = option.level === (thinking ?? "medium");
											return (
												<DropdownMenuItem
													key={option.level}
													onClick={() => onThinkingChange?.(option.level)}
													data-thinking-option={option.level}
													data-selected={active ? "true" : undefined}
												>
													<DropdownMenuIcon>{active ? <CheckGlyph /> : null}</DropdownMenuIcon>
													<span className={cx("shrink-0", active && "font-medium")}>{option.label}</span>
													<DropdownMenuHint className="ml-auto">{option.description}</DropdownMenuHint>
												</DropdownMenuItem>
											);
										})}
									</DropdownMenuGroup>
								</DropdownMenuContent>
							</DropdownMenu>
						)}

						{/* Service Tier Pill: shown compactly only when Fast / Flex is active (default Standard stays clutter-free) */}
						{!compact && effectiveTierForModel !== "standard" &&
							(canChangeServiceTier ? (
								<DropdownMenu>
									<DropdownMenuTrigger
										type="button"
										disabled={disabled}
										aria-label={`Service tier: ${TIER_META[effectiveTierForModel].name}`}
										data-hud-tier-pill=""
										data-service-tier={effectiveTierForModel}
										className={cx(
											"inline-flex h-[28px] items-center gap-1.5 rounded-[6px] px-2 text-[13px] font-medium transition-colors duration-[120ms] outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45",
											effectiveTierForModel === "fast"
												? "bg-yellow-soft text-yellow hover:opacity-85"
												: "bg-green-soft text-green hover:opacity-85",
										)}
									>
										<ServiceTierIcon tier={effectiveTierForModel} size={11} />
										<span>{TIER_META[effectiveTierForModel].name}</span>
										<ChevronGlyph />
									</DropdownMenuTrigger>
									<DropdownMenuContent side="top" align="start" sideOffset={6} className="min-w-[180px]" data-service-tier-menu="">
										<DropdownMenuGroup>
											<DropdownMenuLabel>Service tier</DropdownMenuLabel>
											{(activeCatalogModel?.tiers ?? SERVICE_TIERS).map((tier) => {
												const active = tier === effectiveTierForModel;
												return (
													<DropdownMenuItem
														key={tier}
														onClick={() => handleChangeServiceTier(tier)}
														data-service-tier-option={tier}
														data-selected={active ? "true" : undefined}
													>
														<DropdownMenuIcon>{active ? <CheckGlyph /> : null}</DropdownMenuIcon>
														<ServiceTierIcon tier={tier} size={11} />
														<span className={cx("shrink-0", active && "font-medium")}>{TIER_META[tier].name}</span>
														{TIER_META[tier].tag && (
															<DropdownMenuHint className="ml-auto">{TIER_META[tier].tag}</DropdownMenuHint>
														)}
													</DropdownMenuItem>
												);
											})}
										</DropdownMenuGroup>
									</DropdownMenuContent>
								</DropdownMenu>
							) : (
								<button
									type="button"
									disabled={disabled || !onSelectModel}
									onClick={handleModelTriggerClick}
									aria-label={`Service tier: ${TIER_META[effectiveTierForModel].name}`}
									data-hud-tier-pill=""
									data-service-tier={effectiveTierForModel}
									className={cx(
										"inline-flex h-[28px] items-center gap-1.5 rounded-[6px] px-2 text-[13px] font-medium transition-colors duration-[120ms] outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45",
										effectiveTierForModel === "fast"
											? "bg-yellow-soft text-yellow hover:opacity-85"
											: "bg-green-soft text-green hover:opacity-85",
									)}
								>
									<ServiceTierIcon tier={effectiveTierForModel} size={11} />
									<span>{TIER_META[effectiveTierForModel].name}</span>
								</button>
							))}

						<ModeStatusPill
							sessionModes={sessionModes}
							selfdrive={selfdrive}
							onToggleSelfdrive={onToggleSelfdrive}
							syncing={showSelfdriveHairline}
							disabled={disabled}
							side="top"
							align="start"
						/>
					</div>

					<div className="ml-auto flex items-center gap-1.5">
						{showDeliverySelector && (
							<DropdownMenu>
								<DropdownMenuTrigger
									type="button"
									disabled={disabled}
									aria-label={`Delivery mode: ${delivery === "steer" ? "Steer" : "Follow up"}`}
									data-composer-delivery=""
									data-delivery-mode={delivery}
									className="inline-flex h-[28px] items-center gap-1 rounded-[6px] bg-soft px-2 text-[12px] font-medium text-ink transition-colors duration-[120ms] outline-none select-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-45"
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

						{/* Compact narrow-pane context meter only (full mode renders the integrated top telemetry strip without duplicating here) */}
						{compact && (
							<LiveCompactContextUsageMeter
								fallbackUsage={contextUsage}
								onCompact={onCompact}
								compacting={isCompacting}
								disabled={disabled}
							/>
						)}

						{showStopButton ? (
							<button
								type="button"
								disabled={disabled || isAborting}
								aria-busy={isAborting || undefined}
								onClick={() => {
									if (!isAborting) onAbort?.();
								}}
								aria-label={isAborting ? "Stopping generation" : "Stop generation"}
								data-tip={isAborting ? "Stopping…" : "Stop"}
								data-tip-keys={isAborting ? undefined : "Esc"}
								data-composer-stop=""
								data-composer-aborting={isAborting ? "true" : undefined}
								className={cx(
									"inline-flex h-[28px] items-center justify-center gap-1.5 rounded-full transition-[background-color,color,opacity,scale] duration-(--dur-micro) ease-(--ease-standard) outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent active:scale-[var(--scale-press)] disabled:opacity-45 motion-reduce:transition-none",
									isAborting
										? "bg-soft px-2.5 text-[12px] font-medium text-muted"
										: "size-[28px] bg-ink text-page hover:opacity-85",
								)}
							>
								<StopSquareGlyph />
								{isAborting && <span>Stopping…</span>}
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
									"inline-flex h-[28px] items-center justify-center gap-1 rounded-full bg-ink text-page transition-[opacity,scale] duration-(--dur-micro) ease-(--ease-standard) outline-none not-disabled:hover:opacity-85 not-disabled:active:scale-[var(--scale-press)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-25 motion-reduce:transition-none",
									running && hasDraft ? "px-2.5 text-[12px] font-medium" : "size-[28px]",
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
