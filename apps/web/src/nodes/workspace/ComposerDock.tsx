import { AlertCircle, ArrowUp, Check, ChevronDown, Code, Crosshair, Globe, Image, Monitor, PenLine, Square, X } from "lucide-react";
import {
	memo,
	useCallback,
	useDeferredValue,
	useEffect,
	useId,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ChangeEvent,
	type ClipboardEvent,
	type DragEvent,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	type RefObject,
} from "react";
import { Icon, UI_ICON_STROKE } from "../../components/icons";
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
import { LIMITS, sanitize, type AgentContextCategory, type AgentImage, type AgentKind, type AgentThinkingLevel, type BotPermissionMode, type OrchestrationStateSnapshot } from "../contract";
import { rankPaths } from "../fuzzy";
import type { AgentMutationMeta } from "../optimistic-ledger";
import { resolveSlashCommands } from "../slash-commands";
import { useOptionalTargetAgentStream } from "./AgentStreamContext";
import { ContextTelemetryTrigger, type HudStripPopover } from "./hud/HudBezel";
import { useHudTelemetry } from "./hud/HudTelemetryContext";
import { matchCatalogEntry, useModelCatalog } from "./hud/modelCatalogClient";
import { inferMaker, MakerLogo, ServiceTierIcon } from "./hud/modelIcons";
import {
	SERVICE_TIERS,
	thinkingToChartEffort,
	TIER_META,
	type AgentTelemetrySnapshot,
	type ServiceTier,
} from "./hud/types";
import { ComposerLanguagePicker } from "./ComposerLanguagePicker";
import { ModeStatusPill } from "./ModeStatusPill";
import { cleanModelLabel, ModelPickerPopover } from "./ModelPickerPopover";
import { findModelMetadata, formatContextWindow, type HarnessModelProvider, type ModelPreferences } from "./modelPreferences";
import { WorkingRing } from "./status";
import { extractContextImages, prependSurfaceContext, type SurfaceContextChip, type SurfaceContextChipKind } from "./surfaceContext";
import { cycleThinkingLevel, ThinkingEffortPicker } from "./ThinkingEffortPicker";
import {
	applyAutocompleteInsertion,
	handleAutocompleteMenuKeyDown,
	SlashAutocompleteOptions,
	useHoverTimers,
	usePrewarmOnDraft,
} from "./threadCanvasHooks";
import { useDelayedPending } from "./useDelayedPending";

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

export type ComposerDeliveryMode = "steer" | "follow_up";

export interface ComposerSubmitPayload {
	message: string;
	images: AgentImage[];
	delivery: ComposerDeliveryMode;
}

export type AutocompleteTrigger =
	| { kind: "file"; query: string; start: number; end: number }
	| { kind: "slash"; query: string; start: number; end: number };

type ActiveHudPopover = "model" | HudStripPopover;

const MAX_AUTOCOMPLETE_ITEMS = 10;
const MAX_TEXTAREA_HEIGHT_PX = 192;

export const HUD_HOVER_OPEN_DELAY_MS = 90;
export const HUD_UPWARD_TRAVEL_GRACE_MS = 560;
export const HUD_SIDE_LEAVE_CLOSE_DELAY_MS = 260;
export const HUD_POPOVER_LEAVE_CLOSE_DELAY_MS = 240;
export const HUD_CLICK_AFTER_HOVER_GUARD_MS = 450;

const DELIVERY_OPTIONS: readonly { mode: ComposerDeliveryMode; label: string; hint: string }[] = [
	{ mode: "steer", label: "Steer", hint: "Redirect current turn" },
	{ mode: "follow_up", label: "Follow up", hint: "Queue after turn" },
];

const DOCK_ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

const SURFACE_CHIP_ICONS: Readonly<Record<SurfaceContextChipKind, typeof Code>> = {
	"code-selection": Code,
	"writing-range": PenLine,
	"compile-error": AlertCircle,
	"browser-url": Globe,
	"browser-pin": Crosshair,
	"desktop-display": Monitor,
	"desktop-frame": Image,
};

const TOOLBAR_TRIGGER_BASE =
	"inline-flex h-[28px] items-center gap-1.5 rounded-[6px] px-2 text-[13px] transition-colors duration-[120ms] outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45";

const supportsCssFieldSizing = () =>
	typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");

const hasPendingLane = (lanes: ReadonlySet<string> | undefined, suffixes: readonly string[]) =>
	Boolean(lanes && [...lanes].some((lane) => suffixes.some((suffix) => lane.endsWith(suffix))));

/** Detects an active `@file` mention or leading `/command` token at `cursor`. */
export function detectAutocompleteTrigger(text: string, cursor: number): AutocompleteTrigger | null {
	const safeCursor = Math.max(0, Math.min(cursor, text.length));
	const before = text.slice(0, safeCursor);

	const slashMatch = /^\/([^\s]*)$/.exec(before);
	if (slashMatch) return { kind: "slash", query: slashMatch[1] ?? "", start: 0, end: safeCursor };

	const fileMatch = /(?:^|\s)@([^\s@]*)$/.exec(before);
	if (fileMatch) {
		const query = fileMatch[1] ?? "";
		return { kind: "file", query, start: safeCursor - query.length - 1, end: safeCursor };
	}
	return null;
}

export function filterSlashCommands(query: string, commands: readonly HarnessSlashCommand[]): HarnessSlashCommand[] {
	const q = query.trim().toLowerCase();
	const normalized = commands
		.map((cmd) => ({ ...cmd, name: cmd.name.replace(/^\/+/, "").trim() }))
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
			resolve({ type: "image", data: result.slice(comma + 1), mimeType: file.type || "image/png" });
		};
		reader.onerror = () => reject(reader.error ?? new Error("Failed to read image"));
		reader.readAsDataURL(file);
	});
}

function MenuCheckIcon({ active }: { active: boolean }) {
	return <DropdownMenuIcon>{active ? <Check size={12} {...DOCK_ICON} className="shrink-0" /> : null}</DropdownMenuIcon>;
}

function SurfaceChipGlyph({ kind }: { kind: SurfaceContextChipKind }) {
	const Glyph = SURFACE_CHIP_ICONS[kind];
	return <Glyph size={11.5} {...DOCK_ICON} className="shrink-0 text-subtle" />;
}

function LiveCompactContextUsageMeter(props: {
	fallbackUsage?: HarnessContextUsage;
	onCompact?: () => void;
	compacting?: boolean;
	disabled: boolean;
}) {
	const stream = useOptionalTargetAgentStream();
	const usage = stream?.contextUsage ?? props.fallbackUsage;
	if (!usage) return null;
	return <ContextUsageMeter usage={usage} onCompact={props.onCompact} compacting={props.compacting} disabled={props.disabled} />;
}

/** Restrained Graphite Flat Compact inline alert banner shown directly above a composer. */
export function ComposerAlertBanner({
	message,
	onDismiss,
	className,
	dataAttr,
}: {
	message: string;
	onDismiss?: () => void;
	className?: string;
	dataAttr?: Record<string, string>;
}) {
	return (
		<div
			role="alert"
			className={cx(
				"flex items-start gap-2 rounded-[8px] border border-red/20 bg-red-soft px-3 py-2 text-[12px] leading-[1.45] text-red",
				className,
			)}
			{...dataAttr}
		>
			<AlertCircle size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="mt-[2px] shrink-0 text-red-glyph" />
			<span className="min-w-0 flex-1 break-words">{message}</span>
			{onDismiss && (
				<button
					type="button"
					aria-label="Dismiss error"
					onClick={onDismiss}
					data-dismiss-alert=""
					className="-mr-1 inline-flex size-5 shrink-0 items-center justify-center rounded-[4px] text-red/75 transition-colors duration-[120ms] hover:bg-red/10 hover:text-red focus-visible:outline-2 focus-visible:outline-accent"
				>
					<X size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
				</button>
			)}
		</div>
	);
}

/** Compact monochrome context-window meter (`ring + tabular %`). Used in narrow `compact` panes. */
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
			onClick={() => !compacting && onCompact?.()}
			aria-label={compacting ? "Compacting context…" : onCompact ? `Context usage ${pct}%, click to compact` : `Context usage ${pct}%`}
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
							strokeDashoffset={circumference * (1 - pct / 100)}
						/>
					</svg>
					<span className="tnum">{pct}%</span>
				</>
			)}
		</button>
	);
}

export interface ComposerDockHandle {
	getDraft: () => string;
	setDraft: (next: string | ((cur: string) => string)) => void;
	restoreDraft: (text: string, images?: AgentImage[]) => void;
	restoreLastDraft: () => void;
	clearDraft: () => void;
	focus: () => void;
}

export interface ComposerDockProps {
	value?: string;
	defaultValue?: string;
	onValueChange?: (value: string) => void;
	/** Edge-triggered notification when `@` mention presence flips (avoids parent re-renders per keystroke). */
	onMentionTriggerChange?: (hasMention: boolean) => void;
	/** Optional edge-triggered callback invoked on user edits (e.g. clearing a rollback nudge only while active). */
	onDraftActivity?: () => void;
	/** Imperative handle for restoring/clearing uncontrolled local drafts on async rollback without lifting state. */
	composerRef?: RefObject<ComposerDockHandle | null>;
	/** When this key changes, clears uncontrolled local draft & images (e.g. switching agents in `AgentThreadView`). */
	resetKey?: string;
	images?: AgentImage[];
	onImagesChange?: (images: AgentImage[]) => void;
	providers?: readonly HarnessModelProvider[];
	provider?: string;
	modelId?: string;
	/** Target node id for node-scoped lookups such as Magpie quota. */
	nodeId?: string;
	switchingModel?: boolean;
	onSelectModel?: (provider: string, modelId: string, serviceTier?: ServiceTier, thinking?: AgentThinkingLevel) => void;
	canManageProviders?: boolean;
	onConnectProvider?: (providerId?: string) => void;
	thinking?: AgentThinkingLevel;
	onThinkingChange?: (level: AgentThinkingLevel) => void;
	serviceTier?: ServiceTier;
	onChangeServiceTier?: (tier: ServiceTier) => void | Promise<void>;
	responseLanguage?: string;
	sessionDefaultLanguage?: string;
	sessionLanguagePinned?: boolean;
	onChangeResponseLanguage?: (language: string | undefined) => void | Promise<void>;
	telemetry?: AgentTelemetrySnapshot;
	sessionModes?: readonly string[];
	botPermissionMode?: BotPermissionMode;
	onToggleSwarm?: (nextEnabled: boolean) => void;
	orchestrationState?: OrchestrationStateSnapshot;
	onOpenSwarmBoard?: () => void;
	contextUsage?: HarnessContextUsage;
	onCompact?: () => void;
	compacting?: boolean;
	onSelectContextCategory?: (category: AgentContextCategory) => void;
	mutationMeta?: AgentMutationMeta;
	surfaceChips?: readonly SurfaceContextChip[];
	onDismissSurfaceChip?: (id: string) => void;
	onConsumeSurfaceChips?: (chips: readonly SurfaceContextChip[]) => void;
	onSelectSurfaceChip?: (chip: SurfaceContextChip) => void;
	filePaths?: readonly string[];
	recentFilePaths?: readonly string[];
	filePathsLoading?: boolean;
	availableCommands?: readonly HarnessSlashCommand[];
	slashCommandKind?: AgentKind;
	running?: boolean;
	sending?: boolean;
	disabled?: boolean;
	placeholder?: string;
	autoFocus?: boolean;
	error?: string;
	onDismissError?: () => void;
	onSubmit: (payload: ComposerSubmitPayload) => void | Promise<void>;
	onAbort?: () => void;
	onPrewarm?: () => void;
	canPrewarm?: boolean;
	prewarmScopeKey?: string;
	modelPreferences?: ModelPreferences;
	onModelPreferencesChange?: (prefs: ModelPreferences) => void;
	/** Surface identity (`"agent"` for coding threads/bots, `"conversation"` for repo-less chat). */
	surface?: "agent" | "conversation";
	/** Show the top integrated telemetry strip (`HudBezel`). Defaults to `!compact`. */
	showHudStrip?: boolean;
	/** Optional trailing toolbar slot rendered beside the send/stop button (e.g. Conversation tool toggles). */
	toolsBar?: ReactNode;
	/** Optional external ref synced to the composer textarea element. */
	textareaRef?: RefObject<HTMLTextAreaElement | null>;
	compact?: boolean;
	className?: string;
}

/** Serene Single-Layer ComposerDock (`.surface-composer`, `@file`/`/` autocomplete, HUD popovers, and borderless controls). */
export const ComposerDock = memo(function ComposerDock({
	value: controlledValue,
	defaultValue = "",
	onValueChange,
	onMentionTriggerChange,
	onDraftActivity,
	composerRef,
	resetKey,
	images: controlledImages,
	onImagesChange,
	providers = [],
	provider,
	modelId,
	nodeId,
	switchingModel = false,
	onSelectModel,
	canManageProviders = false,
	onConnectProvider,
	thinking,
	onThinkingChange,
	serviceTier: propServiceTier,
	onChangeServiceTier: propOnChangeServiceTier,
	responseLanguage,
	sessionDefaultLanguage,
	sessionLanguagePinned = false,
	onChangeResponseLanguage,
	telemetry: propTelemetry,
	sessionModes,
	botPermissionMode,
	onToggleSwarm,
	orchestrationState,
	onOpenSwarmBoard,
	contextUsage,
	onCompact,
	compacting = false,
	onSelectContextCategory,
	mutationMeta,
	surfaceChips,
	onDismissSurfaceChip,
	onConsumeSurfaceChips,
	onSelectSurfaceChip,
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
	onDismissError,
	onSubmit,
	onAbort,
	onPrewarm,
	canPrewarm = false,
	prewarmScopeKey,
	modelPreferences,
	onModelPreferencesChange,
	surface = "agent",
	showHudStrip,
	toolsBar,
	textareaRef: externalTextareaRef,
	compact = false,
	className,
}: ComposerDockProps) {
	const isConversation = surface === "conversation";
	const enableImages = !isConversation;
	const enableFileMentions = !isConversation;
	const showModePill = !isConversation;
	const allowDeliverySelector = !isConversation;
	const effectiveShowHudStrip = showHudStrip ?? !compact;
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
	const setTextareaElement = useCallback(
		(el: HTMLTextAreaElement | null) => {
			textareaRef.current = el;
			if (externalTextareaRef) externalTextareaRef.current = el;
		},
		[externalTextareaRef],
	);
	const composerBoxRef = useRef<HTMLDivElement>(null);
	const dockWrapRef = useRef<HTMLDivElement>(null);
	const lastMeasuredDraftRef = useRef("");
	const lastMeasuredHeightRef = useRef("");
	const openedByHoverAtRef = useRef(0);
	const draftRef = useRef(draft);
	useLayoutEffect(() => {
		draftRef.current = draft;
	}, [draft]);
	const lastSubmittedRef = useRef<{ text: string; images: AgentImage[] } | null>(null);
	const prevHasMentionRef = useRef(/(?:^|\s)@/.test(draft));
	const prevResetKeyRef = useRef<string | undefined>(resetKey);
	const modelHover = useHoverTimers();
	const autocompleteListId = useId();

	useEffect(() => {
		if (prevResetKeyRef.current === resetKey) return;
		prevResetKeyRef.current = resetKey;
		lastSubmittedRef.current = null;
		prevHasMentionRef.current = false;
		if (controlledValue === undefined) setLocalDraft("");
		if (controlledImages === undefined) setLocalImages([]);
		setCaret(0);
		setDismissedTriggerKey(null);
		onMentionTriggerChange?.(false);
	}, [controlledImages, controlledValue, onMentionTriggerChange, resetKey]);

	useEffect(() => {
		const el = dockWrapRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const update = (w: number) => setDockNarrow(w > 0 && w < 720);
		update(el.getBoundingClientRect().width);
		const ro = new ResizeObserver((entries) => update(entries[0]?.contentRect.width ?? el.getBoundingClientRect().width));
		ro.observe(el);
		return () => ro.disconnect();
	}, []);

	const modelPickerOpen = activePopover === "model";
	const stripPopover: HudStripPopover = activePopover !== null && activePopover !== "model" ? activePopover : null;
	const catalog = useModelCatalog(modelPickerOpen || stripPopover !== null || Boolean(telemetry?.usage));

	const openModelPicker = useCallback(
		(byHover: boolean) => {
			modelHover.cancelClose();
			modelHover.cancelOpen();
			setModelOpenedByHover(byHover);
			openedByHoverAtRef.current = byHover ? performance.now() : 0;
			setActivePopover("model");
		},
		[modelHover],
	);

	const closeModelPicker = useCallback(() => {
		modelHover.cancelClose();
		modelHover.cancelOpen();
		openedByHoverAtRef.current = 0;
		setModelOpenedByHover(false);
		setActivePopover((cur) => (cur === "model" ? null : cur));
	}, [modelHover]);

	const scheduleModelClose = useCallback(
		(delayMs: number) => modelHover.scheduleClose(delayMs, closeModelPicker),
		[closeModelPicker, modelHover],
	);

	useEffect(() => {
		if (activePopover !== "model" || compact || dockNarrow) return;
		const onPointerDown = (event: MouseEvent) => {
			if (!dockWrapRef.current?.contains(event.target as Node)) {
				modelHover.cancelOpen();
				modelHover.cancelClose();
				setActivePopover(null);
			}
		};
		document.addEventListener("mousedown", onPointerDown);
		return () => document.removeEventListener("mousedown", onPointerDown);
	}, [activePopover, compact, dockNarrow, modelHover]);

	const notifyDraftEdges = useCallback(
		(next: string) => {
			if (onMentionTriggerChange) {
				const hasMention = /(?:^|\s)@/.test(next);
				if (hasMention !== prevHasMentionRef.current) {
					prevHasMentionRef.current = hasMention;
					onMentionTriggerChange(hasMention);
				}
			}
			onDraftActivity?.();
		},
		[onDraftActivity, onMentionTriggerChange],
	);

	const setDraft = useCallback(
		(next: string) => {
			if (controlledValue === undefined) setLocalDraft(next);
			onValueChange?.(next);
			notifyDraftEdges(next);
		},
		[controlledValue, notifyDraftEdges, onValueChange],
	);

	const setImages = useCallback(
		(next: AgentImage[] | ((prev: AgentImage[]) => AgentImage[])) => {
			if (controlledImages === undefined) {
				setLocalImages((prev) => {
					const resolved = typeof next === "function" ? next(prev) : next;
					onImagesChange?.(resolved);
					return resolved;
				});
			} else {
				const resolved = typeof next === "function" ? next(controlledImages) : next;
				onImagesChange?.(resolved);
			}
		},
		[controlledImages, onImagesChange],
	);

	useImperativeHandle(
		composerRef,
		() => ({
			getDraft: () => draftRef.current,
			setDraft: (next) => {
				if (controlledValue === undefined) {
					setLocalDraft((cur) => {
						const resolved = typeof next === "function" ? next(cur) : next;
						notifyDraftEdges(resolved);
						return resolved;
					});
				} else {
					const resolved = typeof next === "function" ? next(draftRef.current) : next;
					onValueChange?.(resolved);
					notifyDraftEdges(resolved);
				}
			},
			restoreDraft: (text, restoredImages) => {
				if (controlledValue === undefined) {
					setLocalDraft((cur) => (cur === "" ? text : cur));
				} else if (draftRef.current === "") {
					onValueChange?.(text);
				}
				if (restoredImages && restoredImages.length > 0) {
					if (controlledImages === undefined) {
						setLocalImages((cur) => (cur.length === 0 ? restoredImages : cur));
					} else if (controlledImages.length === 0) {
						onImagesChange?.(restoredImages);
					}
				}
			},
			restoreLastDraft: () => {
				const last = lastSubmittedRef.current;
				if (!last) return;
				lastSubmittedRef.current = null;
				if (controlledValue === undefined) {
					setLocalDraft((cur) => (cur === "" ? last.text : cur));
				} else if (draftRef.current === "") {
					onValueChange?.(last.text);
				}
				if (last.images.length > 0) {
					if (controlledImages === undefined) {
						setLocalImages((cur) => (cur.length === 0 ? last.images : cur));
					} else if (controlledImages.length === 0) {
						onImagesChange?.(last.images);
					}
				}
			},
			clearDraft: () => {
				lastSubmittedRef.current = null;
				if (controlledValue === undefined) setLocalDraft("");
				else onValueChange?.("");
				if (controlledImages === undefined) setLocalImages([]);
				else onImagesChange?.([]);
				setCaret(0);
				if (prevHasMentionRef.current) {
					prevHasMentionRef.current = false;
					onMentionTriggerChange?.(false);
				}
			},
			focus: () => textareaRef.current?.focus(),
		}),
		[controlledImages, controlledValue, notifyDraftEdges, onImagesChange, onMentionTriggerChange, onValueChange],
	);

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
		if (autoFocus) textareaRef.current?.focus();
	}, [autoFocus]);

	const activeModelMeta = useMemo(() => findModelMetadata(providers, provider, modelId), [modelId, provider, providers]);
	const activeCatalogModel = useMemo(() => matchCatalogEntry(catalog.models, provider, modelId), [catalog.models, modelId, provider]);
	const effectiveTierForModel: ServiceTier = useMemo(
		() => (!activeCatalogModel ? effectiveServiceTier : activeCatalogModel.tiers.includes(effectiveServiceTier) ? effectiveServiceTier : "standard"),
		[activeCatalogModel, effectiveServiceTier],
	);
	const activeMaker = activeCatalogModel?.maker ?? inferMaker(provider, modelId);
	const activeCleanModel = useMemo(
		() => cleanModelLabel(activeModelMeta?.modelName, modelId, activeCatalogModel?.name, activeModelMeta?.contextWindow, activeCatalogModel?.contextLabel),
		[activeCatalogModel?.contextLabel, activeCatalogModel?.name, activeModelMeta?.contextWindow, activeModelMeta?.modelName, modelId],
	);
	const chartEffort = thinkingToChartEffort(thinking);

	const trigger = useMemo(() => {
		const detected = detectAutocompleteTrigger(draft, Math.min(caret, draft.length));
		if (!enableFileMentions && detected?.kind === "file") return null;
		return detected;
	}, [caret, draft, enableFileMentions]);
	const triggerKey = trigger ? `${trigger.kind}:${trigger.start}:${trigger.query}` : null;

	const recentFilePathSet = useMemo(() => {
		const set = new Set<string>();
		for (const p of recentFilePaths ?? []) {
			const clean = p.trim();
			if (clean) set.add(clean);
		}
		return set;
	}, [recentFilePaths]);

	const resolvedCommands = useMemo(() => resolveSlashCommands(slashCommandKind, availableCommands), [availableCommands, slashCommandKind]);

	// Memoize the deduplicated file pool strictly on (filePaths, recentFilePaths) so typing `@query` never rebuilds a 50k Set.
	const filePool = useMemo(() => {
		if (!recentFilePaths || recentFilePaths.length === 0) return filePaths;
		const seen = new Set<string>();
		const out: string[] = [];
		for (const raw of recentFilePaths) {
			const clean = raw.trim();
			if (clean && !seen.has(clean)) {
				seen.add(clean);
				out.push(clean);
			}
		}
		for (const path of filePaths) {
			if (!seen.has(path)) {
				seen.add(path);
				out.push(path);
			}
		}
		return out;
	}, [filePaths, recentFilePaths]);

	const deferredFileQuery = useDeferredValue(trigger?.kind === "file" ? trigger.query : "");

	const fileSuggestions = useMemo(() => {
		if (trigger?.kind !== "file") return [];
		if (deferredFileQuery === "") {
			return filePool.slice(0, MAX_AUTOCOMPLETE_ITEMS);
		}
		if (filePool.length === 0) return [];
		return rankPaths(deferredFileQuery, filePool, MAX_AUTOCOMPLETE_ITEMS).map((item) => item.path);
	}, [deferredFileQuery, filePool, trigger?.kind]);

	const slashSuggestions = useMemo(
		() => (trigger?.kind === "slash" && resolvedCommands.length > 0 ? filterSlashCommands(trigger.query, resolvedCommands) : []),
		[resolvedCommands, trigger],
	);

	const suggestionCount = trigger?.kind === "file" ? fileSuggestions.length : trigger?.kind === "slash" ? slashSuggestions.length : 0;
	const showFileStatusRow =
		trigger?.kind === "file" && fileSuggestions.length === 0 && (filePathsLoading || (deferredFileQuery.length > 0 && filePool.length > 0));
	const autocompleteOpen = Boolean(trigger && (suggestionCount > 0 || showFileStatusRow) && triggerKey !== dismissedTriggerKey && !disabled);
	const activeSuggestionIndex = suggestionCount > 0 ? Math.min(autocompleteIndex, suggestionCount - 1) : 0;

	const applyAutocomplete = (index: number) => {
		if (!trigger) return;
		const insertion =
			trigger.kind === "file"
				? fileSuggestions[index]
					? `@${fileSuggestions[index]} `
					: undefined
				: slashSuggestions[index]
					? `/${slashSuggestions[index]!.name.replace(/^\/+/, "")} `
					: undefined;
		if (!insertion) return;
		applyAutocompleteInsertion({
			text: draft,
			start: trigger.start,
			end: trigger.end,
			insertion,
			textareaRef,
			setText: setDraft,
			setCaret,
			setIndex: setAutocompleteIndex,
			setDismissed: setDismissedTriggerKey,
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
		if (next.length > 0) setImages((cur) => [...cur, ...next].slice(0, LIMITS.maxAgentImages));
	};

	const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const pasted: File[] = event.clipboardData?.files?.length
			? Array.from(event.clipboardData.files).filter((f) => f.type.startsWith("image/"))
			: Array.from(event.clipboardData?.items ?? [])
					.filter((i) => i.kind === "file" && i.type.startsWith("image/"))
					.map((i) => i.getAsFile())
					.filter((f): f is File => f !== null);
		if (pasted.length > 0) void appendImageFiles(pasted);
	};

	const hasTextDraft = draft.trim().length > 0;
	const hasDraft = hasTextDraft || (enableImages && images.length > 0);
	const canSubmit = !disabled && !(sending || submitting) && hasDraft;
	const showStopButton = running && !hasDraft;
	const showDeliverySelector = allowDeliverySelector && running && hasTextDraft;

	const cancelPrewarmTimer = usePrewarmOnDraft({ canPrewarm, disabled, hasDraft, scopeKey: prewarmScopeKey, onPrewarm });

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

		lastSubmittedRef.current = { text: rawDraft, images: prevImages };
		setSubmitting(true);
		setDismissedTriggerKey(null);
		if (controlledValue === undefined) setLocalDraft("");
		if (controlledImages === undefined) setLocalImages([]);
		setCaret(0);
		if (prevHasMentionRef.current) {
			prevHasMentionRef.current = false;
			onMentionTriggerChange?.(false);
		}
		try {
			const result = onSubmit({ message, images: attachedImages, delivery });
			if (result && typeof (result as PromiseLike<unknown>).then === "function") {
				await result;
			}
			if (controlledValue !== undefined) onValueChange?.("");
			if (controlledImages !== undefined) onImagesChange?.([]);
			if (activeChips.length > 0) onConsumeSurfaceChips?.(activeChips);
		} catch {
			lastSubmittedRef.current = null;
			if (controlledValue === undefined) setLocalDraft((cur) => (cur === "" ? rawDraft : cur));
			if (controlledImages === undefined && prevImages.length > 0) setLocalImages((cur) => (cur.length === 0 ? prevImages : cur));
		} finally {
			setSubmitting(false);
		}
	};

	const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (
			autocompleteOpen &&
			handleAutocompleteMenuKeyDown({
				event,
				suggestionCount,
				activeIndex: activeSuggestionIndex,
				isSlash: trigger?.kind === "slash",
				currentText: draft,
				pickedSlashName: slashSuggestions[activeSuggestionIndex]?.name,
				composing: composingRef.current,
				onIndexChange: setAutocompleteIndex,
				onDismiss: () => setDismissedTriggerKey(triggerKey),
				onApply: applyAutocomplete,
				onSubmitExactSlash: () => void submitPrompt(),
			})
		) {
			return;
		}
		if (event.key === "Enter" && !event.shiftKey) {
			if (composingRef.current || event.nativeEvent.isComposing) return;
			event.preventDefault();
			void submitPrompt();
		}
	};

	const reasoningUnsupported = activeModelMeta?.reasoning === false;
	const pendingLanes = mutationMeta?.pendingLanes;
	const isModelSyncing = Boolean(switchingModel || hasPendingLane(pendingLanes, [":model", ":thinking", ":serviceTier"]));
	const showSwitchingHairline = useDelayedPending(isModelSyncing, { showDelayMs: 350, minHoldMs: 300 });
	const isCompacting = Boolean(compacting || mutationMeta?.compactingSince);
	const isAborting = Boolean(mutationMeta?.abortingSince);

	const handleDockKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey) {
			const lower = event.key.toLowerCase();
			if (lower === "m" && !disabled) {
				event.preventDefault();
				if (modelPickerOpen) closeModelPicker();
				else openModelPicker(false);
				return;
			}
			if (lower === "e" && !disabled && !reasoningUnsupported && onThinkingChange) {
				event.preventDefault();
				onThinkingChange(cycleThinkingLevel(thinking));
				return;
			}
		}
		if (event.key === "Escape" && !event.defaultPrevented) {
			if (activePopover !== null) {
				event.preventDefault();
				modelHover.cancelOpen();
				modelHover.cancelClose();
				setActivePopover(null);
			} else if (running && !hasDraft && !autocompleteOpen && !disabled && !isAborting) {
				event.preventDefault();
				onAbort?.();
			}
		}
	};

	const handleModelTriggerClick = () => {
		if (disabled || !onSelectModel) return;
		modelHover.cancelOpen();
		if (!modelPickerOpen) openModelPicker(false);
		else if (openedByHoverAtRef.current === 0 || performance.now() - openedByHoverAtRef.current > HUD_CLICK_AFTER_HOVER_GUARD_MS) closeModelPicker();
	};

	const syncCaret = (el: HTMLTextAreaElement) => {
		const nextCaret = el.selectionStart ?? el.value.length;
		setCaret((cur) => (cur === nextCaret ? cur : nextCaret));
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

	const tierTriggerCommon =
		!compact && effectiveTierForModel !== "standard"
			? {
					type: "button" as const,
					"aria-label": `Service tier: ${TIER_META[effectiveTierForModel].name}`,
					"data-hud-tier-pill": "",
					"data-service-tier": effectiveTierForModel,
					className: cx(
						TOOLBAR_TRIGGER_BASE,
						"font-medium",
						effectiveTierForModel === "fast" ? "bg-yellow-soft text-yellow hover:opacity-85" : "bg-green-soft text-green hover:opacity-85",
					),
				}
			: null;

	const tierTriggerInner = tierTriggerCommon && (
		<>
			<ServiceTierIcon tier={effectiveTierForModel} size={11} />
			<span>{TIER_META[effectiveTierForModel].name}</span>
			{canChangeServiceTier && <ChevronDown size={11} {...DOCK_ICON} className="shrink-0 opacity-65" />}
		</>
	);

	return (
		<div
			ref={dockWrapRef}
			className={cx("relative mx-auto w-full", compact ? "max-w-[680px]" : "max-w-[720px] xl:max-w-[820px] 2xl:max-w-[900px] min-[1920px]:max-w-[980px]", className)}
			onKeyDown={handleDockKeyDown}
			data-composer-dock=""
		>
			{error && (
				<ComposerAlertBanner
					message={error}
					{...(onDismissError ? { onDismiss: onDismissError } : {})}
					className="mb-2"
					dataAttr={isConversation ? { "data-composer-error": "", "data-conversation-error": "" } : { "data-composer-error": "" }}
				/>
			)}

			<ModelPickerPopover
				providers={providers}
				provider={provider}
				modelId={modelId}
				{...(nodeId ? { nodeId } : {})}
				disabled={disabled || !onSelectModel}
				open={modelPickerOpen}
				onOpenChange={(next) => (next ? openModelPicker(false) : closeModelPicker())}
				onSelect={(nextProvider, nextModelId, nextServiceTier, nextThinking) => {
					const tierToSend = nextServiceTier !== undefined && nextServiceTier !== effectiveTierForModel ? nextServiceTier : undefined;
					if (nextThinking !== undefined) onSelectModel?.(nextProvider, nextModelId, tierToSend, nextThinking);
					else if (tierToSend !== undefined) onSelectModel?.(nextProvider, nextModelId, tierToSend);
					else onSelectModel?.(nextProvider, nextModelId);
				}}
				thinking={thinking}
				serviceTier={effectiveTierForModel}
				onChangeServiceTier={canChangeServiceTier ? handleChangeServiceTier : undefined}
				renderTrigger={false}
				position={compact || dockNarrow ? "portal" : "inline-hud"}
				anchor={compact || dockNarrow ? capsuleEl : null}
				openedByHover={modelOpenedByHover}
				onPopoverMouseEnter={modelHover.cancelClose}
				onPopoverMouseLeave={() => !compact && scheduleModelClose(HUD_POPOVER_LEAVE_CLOSE_DELAY_MS)}
				canManageProviders={canManageProviders}
				onConnectProvider={onConnectProvider}
				preferences={modelPreferences}
				onPreferencesChange={onModelPreferencesChange}
				side="top"
				align="start"
			/>

			<div
				ref={composerBoxRef}
				onDragOver={(e: DragEvent<HTMLDivElement>) => {
					if (enableImages && !disabled && e.dataTransfer?.types?.includes("Files")) {
						e.preventDefault();
						if (!dragActive) setDragActive(true);
					}
				}}
				onDragLeave={(e: DragEvent<HTMLDivElement>) => {
					if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragActive(false);
				}}
				onDrop={(e: DragEvent<HTMLDivElement>) => {
					setDragActive(false);
					if (!enableImages || disabled || !e.dataTransfer?.files?.length) return;
					const imageFiles = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith("image/"));
					if (imageFiles.length > 0) {
						e.preventDefault();
						void appendImageFiles(imageFiles);
					}
				}}
				className={cx(
					"surface-composer rounded-[14px] border border-line-strong bg-raised shadow-[var(--shadow-composer,var(--shadow-hud))] transition-colors duration-[120ms] focus-within:border-ink/25",
					dragActive && "ring-2 ring-accent/40",
				)}
				data-composer-frame=""
				{...(isConversation ? { "data-conversation-composer": "" } : {})}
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
						{...(isConversation && trigger ? { "data-conversation-autocomplete": trigger.kind } : {})}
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
											onMouseDown={(e) => e.preventDefault()}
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
												<span className="ml-auto shrink-0 rounded-[4px] bg-soft px-1.5 py-px text-[11px] font-medium text-subtle">modified</span>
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

							{trigger?.kind === "slash" && (
								<SlashAutocompleteOptions
									listId={autocompleteListId}
									suggestions={slashSuggestions}
									activeIndex={activeSuggestionIndex}
									onHover={setAutocompleteIndex}
									onPick={applyAutocomplete}
								/>
							)}
						</div>
					</PopoverContent>
				</Popover>

				{effectiveShowHudStrip && (
					<ContextTelemetryTrigger
						telemetry={telemetry}
						contextUsage={contextUsage}
						onCompact={onCompact}
						compacting={isCompacting}
						onSelectContextCategory={onSelectContextCategory}
						activeCatalogModel={activeCatalogModel}
						serviceTier={effectiveTierForModel}
						chartEffort={chartEffort}
						running={running}
						disabled={disabled}
						activePopover={stripPopover}
						onActivePopoverChange={(next) => {
							modelHover.cancelOpen();
							modelHover.cancelClose();
							setActivePopover(next);
						}}
						suppressHover={modelPickerOpen || effortMenuOpen || autocompleteOpen}
					/>
				)}

				{surfaceChips && surfaceChips.length > 0 && (
					<div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-2.5" data-surface-context-strip="">
						{surfaceChips.map((chip) => {
							const cleanLabel = sanitize(chip.label.trim()) || chip.kind;
							const chipCheck = chip.image
								? classifyImageContent({ mimeType: chip.image.mimeType, data: chip.image.data.replace(/^data:[^;,]+;base64,/i, "") })
								: undefined;
							const chipThumb = chipCheck?.kind === "allowed" ? chipCheck.src : undefined;
							const canJump = Boolean(chip.file && onSelectSurfaceChip);
							const chipTitle = chip.file
								? `${chip.file}${chip.startLine ? `:${chip.startLine}${chip.endLine && chip.endLine > chip.startLine ? `-${chip.endLine}` : ""}` : ""}`
								: cleanLabel;
							return (
								<span
									key={chip.id}
									data-surface-chip={chip.id}
									data-surface-chip-kind={chip.kind}
									title={chipTitle}
									className="inline-flex max-w-full items-center gap-1 rounded-full bg-soft py-0.5 pr-1.5 pl-2 text-[11px] text-muted"
								>
									{canJump ? (
										<button
											type="button"
											onClick={() => onSelectSurfaceChip?.(chip)}
											data-open-surface-chip={chip.id}
											className="inline-flex min-w-0 max-w-[240px] items-center gap-1.5 text-left text-ink transition-colors hover:text-accent outline-none"
										>
											{chipThumb ? <img src={chipThumb} alt="" className="size-3.5 shrink-0 rounded-full object-cover" /> : <SurfaceChipGlyph kind={chip.kind} />}
											<span className="truncate">{cleanLabel}</span>
										</button>
									) : (
										<span className="inline-flex min-w-0 max-w-[240px] items-center gap-1.5 text-ink">
											{chipThumb ? <img src={chipThumb} alt="" className="size-3.5 shrink-0 rounded-full object-cover" /> : <SurfaceChipGlyph kind={chip.kind} />}
											<span className="truncate">{cleanLabel}</span>
										</span>
									)}
									{chip.dismissible !== false && onDismissSurfaceChip && (
										<button
											type="button"
											disabled={disabled}
											onClick={() => onDismissSurfaceChip(chip.id)}
											aria-label={`Remove ${cleanLabel}`}
											data-dismiss-surface-chip={chip.id}
											className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-subtle transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
										>
											<X size={11} {...DOCK_ICON} className="shrink-0" />
										</button>
									)}
								</span>
							);
						})}
					</div>
				)}

				{enableImages && images.length > 0 && (
					<div className="flex flex-wrap gap-1.5 px-3.5 pt-2.5" data-composer-images="">
						{images.map((img, index) => {
							const check = classifyImageContent(img);
							const safeUrl = check.kind === "allowed" ? check.src : undefined;
							return (
								<div
									key={`${img.mimeType}-${index}`}
									className="inline-flex items-center gap-1.5 rounded-[6px] bg-soft px-1.5 py-1 text-[11px] text-muted"
									data-composer-image-chip={index}
								>
									{safeUrl && <img src={safeUrl} alt="" className="size-7 rounded-[4px] object-cover" />}
									<span className="font-mono text-[11px] text-subtle">{img.mimeType.replace(/^image\//, "").toUpperCase()}</span>
									<button
										type="button"
										disabled={disabled}
										onClick={() => setImages((cur) => cur.filter((_, i) => i !== index))}
										aria-label="Remove attached image"
										data-remove-image={index}
										className="inline-flex size-4 items-center justify-center rounded-[4px] text-muted transition-colors hover:bg-hover hover:text-ink"
									>
										<X size={11} {...DOCK_ICON} className="shrink-0" />
									</button>
								</div>
							);
						})}
					</div>
				)}

				<textarea
					ref={setTextareaElement}
					value={draft}
					rows={1}
					disabled={disabled}
					placeholder={computedPlaceholder}
					aria-label={isConversation ? "Conversation message" : "Prompt composer"}
					aria-autocomplete="list"
					aria-controls={autocompleteOpen ? autocompleteListId : undefined}
					aria-activedescendant={autocompleteOpen ? `${autocompleteListId}-${activeSuggestionIndex}` : undefined}
					onChange={(e) => {
						setDraft(e.target.value);
						syncCaret(e.target);
						setAutocompleteIndex((cur) => (cur === 0 ? cur : 0));
						setDismissedTriggerKey((cur) => (cur === null ? cur : null));
					}}
					onClick={(e) => syncCaret(e.currentTarget)}
					onKeyUp={(e) => {
						if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Escape") syncCaret(e.currentTarget);
					}}
					onSelect={(e) => syncCaret(e.currentTarget)}
					onKeyDown={handleTextareaKeyDown}
					onPaste={enableImages ? handlePaste : undefined}
					onCompositionStart={() => {
						composingRef.current = true;
					}}
					onCompositionEnd={() => {
						composingRef.current = false;
					}}
					data-composer-textarea=""
					{...(isConversation ? { "data-conversation-input": "" } : { "data-agent-composer": "" })}
					className={cx(
						"block max-h-48 w-full resize-none overflow-y-auto border-0 bg-transparent font-reading text-ink outline-none [field-sizing:content] placeholder:text-subtle",
						compact ? "min-h-[40px] px-3 pt-2.5 pb-1 text-[13px] leading-[1.5]" : "min-h-[42px] px-4 pt-2.5 pb-1.5 text-[14px] leading-[1.55]",
					)}
				/>

				<div className="flex min-h-[38px] flex-wrap items-center justify-between gap-1.5 px-2.5 pt-1 pb-2" data-composer-controls="">
					<div className="flex flex-wrap items-center gap-0.5">
						{enableImages && (
							<>
								<input
									ref={fileInputRef}
									type="file"
									accept="image/*"
									multiple
									hidden
									onChange={(e: ChangeEvent<HTMLInputElement>) => {
										if (e.target.files) void appendImageFiles(e.target.files);
										e.target.value = "";
									}}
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
							</>
						)}

						<div
							ref={setCapsuleEl}
							onMouseEnter={() => {
								modelHover.cancelClose();
								if (!disabled && onSelectModel && !modelPickerOpen && !effortMenuOpen && !compact) {
									modelHover.scheduleOpen(HUD_HOVER_OPEN_DELAY_MS, () => openModelPicker(true));
								}
							}}
							onMouseLeave={(e: ReactMouseEvent<HTMLDivElement>) => {
								modelHover.cancelOpen();
								if (!modelPickerOpen || compact) return;
								const movingUp = e.clientY <= e.currentTarget.getBoundingClientRect().top + 4;
								scheduleModelClose(movingUp ? HUD_UPWARD_TRAVEL_GRACE_MS : HUD_SIDE_LEAVE_CLOSE_DELAY_MS);
							}}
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
									"relative max-w-[248px] overflow-hidden hover:bg-hover",
									TOOLBAR_TRIGGER_BASE,
									modelPickerOpen && "bg-hover",
									modelId?.trim() ? "font-medium text-ink" : "text-muted hover:text-ink",
								)}
							>
								{showSwitchingHairline && (
									<span aria-hidden="true" data-model-switching-hairline="" className="pika-hairline-sweep pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px]" />
								)}
								<span className="inline-flex size-3.5 shrink-0 items-center justify-center">
									<MakerLogo maker={activeMaker} size={14} />
								</span>
								<span className="hud-model-title truncate text-[13px] font-medium text-ink">{activeCleanModel.title}</span>
								{!compact && activeCleanModel.contextTag && (
									<span className="shrink-0 font-mono text-[12px] font-normal text-subtle tnum" data-model-trigger-context="">
										{activeCleanModel.contextTag}
									</span>
								)}
								<ChevronDown size={11} {...DOCK_ICON} className="shrink-0 opacity-65" />
							</button>
						</div>

						<ThinkingEffortPicker
							value={thinking}
							onChange={(nextLevel) => onThinkingChange?.(nextLevel)}
							reasoningSupported={!reasoningUnsupported}
							hideWhenUnsupported
							includeMax
							disabled={disabled || !onThinkingChange}
							open={effortMenuOpen}
							onOpenChange={(next) => {
								setEffortMenuOpen(next);
								if (next) closeModelPicker();
							}}
							showChevron={false}
							className={cx(TOOLBAR_TRIGGER_BASE, "text-muted hover:bg-hover hover:text-ink")}
						/>

						{tierTriggerCommon &&
							(canChangeServiceTier ? (
								<DropdownMenu>
									<DropdownMenuTrigger {...tierTriggerCommon} disabled={disabled}>
										{tierTriggerInner}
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
														<MenuCheckIcon active={active} />
														<ServiceTierIcon tier={tier} size={11} />
														<span className={cx("shrink-0", active && "font-medium")}>{TIER_META[tier].name}</span>
														{TIER_META[tier].tag && <DropdownMenuHint className="ml-auto">{TIER_META[tier].tag}</DropdownMenuHint>}
													</DropdownMenuItem>
												);
											})}
										</DropdownMenuGroup>
									</DropdownMenuContent>
								</DropdownMenu>
							) : (
								<button {...tierTriggerCommon} disabled={disabled || !onSelectModel} onClick={handleModelTriggerClick}>
									{tierTriggerInner}
								</button>
							))}

						{showModePill && (
							<ModeStatusPill
								sessionModes={sessionModes}
								botPermissionMode={botPermissionMode}
								onToggleSwarm={onToggleSwarm}
								orchestrationState={orchestrationState}
								onOpenSwarmBoard={onOpenSwarmBoard}
								disabled={disabled}
							/>
						)}
					</div>

					<div className="ml-auto flex items-center gap-1.5">
						{toolsBar}
						{onChangeResponseLanguage && (
							<ComposerLanguagePicker
								{...(responseLanguage ? { language: responseLanguage } : {})}
								{...(sessionDefaultLanguage ? { sessionDefault: sessionDefaultLanguage } : {})}
								pinned={sessionLanguagePinned}
								disabled={disabled || running}
								{...(running ? { disabledHint: "Switch language after the current turn finishes" } : {})}
								compact={compact}
								onOpen={() => {
									closeModelPicker();
									setEffortMenuOpen(false);
								}}
								onSelect={onChangeResponseLanguage}
							/>
						)}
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
									<ChevronDown size={11} {...DOCK_ICON} className="shrink-0 opacity-65" />
								</DropdownMenuTrigger>
								<DropdownMenuContent side="top" align="end" sideOffset={6} className="min-w-[215px]">
									{DELIVERY_OPTIONS.map((opt) => (
										<DropdownMenuItem key={opt.mode} onClick={() => setDelivery(opt.mode)} data-delivery-option={opt.mode}>
											<MenuCheckIcon active={delivery === opt.mode} />
											<span className={cx("shrink-0", delivery === opt.mode && "font-medium")}>{opt.label}</span>
											<DropdownMenuHint className="ml-auto">{opt.hint}</DropdownMenuHint>
										</DropdownMenuItem>
									))}
								</DropdownMenuContent>
							</DropdownMenu>
						)}

						{compact && <LiveCompactContextUsageMeter fallbackUsage={contextUsage} onCompact={onCompact} compacting={isCompacting} disabled={disabled} />}

						{showStopButton ? (
							<button
								type="button"
								disabled={disabled || isAborting}
								aria-busy={isAborting || undefined}
								onClick={() => !isAborting && onAbort?.()}
								aria-label={
									isConversation
										? isAborting
											? "Stopping response"
											: "Stop response"
										: isAborting
											? "Stopping generation"
											: "Stop generation"
								}
								data-tip={isAborting ? "Stopping…" : "Stop"}
								data-tip-keys={isAborting ? undefined : "Esc"}
								data-composer-stop=""
								data-composer-aborting={isAborting ? "true" : undefined}
								{...(isConversation
									? { "data-conversation-abort": "", ...(isAborting ? { "data-conversation-aborting": "true" } : {}) }
									: {})}
								className={cx(
									"inline-flex h-[28px] items-center justify-center gap-1.5 rounded-[6px] transition-[background-color,color,opacity,scale] duration-(--dur-micro) ease-(--ease-standard) outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent active:scale-[var(--scale-press)] disabled:opacity-45 motion-reduce:transition-none",
									isAborting ? "bg-soft px-2.5 text-[12px] font-medium text-muted" : "size-[28px] bg-ink text-page hover:opacity-85",
								)}
							>
								<Square size={10} fill="currentColor" stroke="none" aria-hidden="true" className="shrink-0" />
								{isAborting && <span>Stopping…</span>}
							</button>
						) : (
							<button
								type="button"
								disabled={!canSubmit}
								onClick={() => void submitPrompt()}
								aria-label={isConversation ? "Send message" : running ? (delivery === "steer" ? "Steer agent" : "Queue follow-up") : "Send prompt"}
								data-tip={running ? (delivery === "steer" ? "Steer" : "Queue follow-up") : "Send"}
								data-tip-keys="Enter"
								data-composer-send=""
								{...(isConversation ? { "data-conversation-send": "" } : { "data-agent-send": "" })}
								className={cx(
									"inline-flex h-[28px] items-center justify-center gap-1 rounded-[6px] bg-ink text-page transition-[opacity,scale] duration-(--dur-micro) ease-(--ease-standard) outline-none not-disabled:hover:opacity-85 not-disabled:active:scale-[var(--scale-press)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-25 motion-reduce:transition-none",
									running && hasDraft ? "px-2.5 text-[12px] font-medium" : "size-[28px]",
								)}
							>
								{running && hasDraft && <span>{delivery === "steer" ? "Steer" : "Queue"}</span>}
								<ArrowUp size={14} strokeWidth={1.85} absoluteStrokeWidth aria-hidden="true" className="shrink-0" />
							</button>
						)}
					</div>
				</div>
			</div>
		</div>
	);
});
