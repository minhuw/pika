import {
	AlertCircle,
	ArrowUp,
	Check,
	ChevronDown,
	Code,
	Crosshair,
	FileText,
	Globe,
	Image,
	Monitor,
	Paperclip,
	PenLine,
	X,
} from "lucide-react";
import {
	type ChangeEvent,
	type ClipboardEvent,
	type DragEvent,
	memo,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useDeferredValue,
	useEffect,
	useId,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Icon, uiIcon } from "../../components/icons";
import { Alert, Button, cn, FileInput, IconButton, Pressable, Textarea } from "../../components/ui";
import { ComposerFrame, ComposerSubmitButton } from "../../components/ui/composer-frame";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import { Popover, PopoverContent } from "../../components/ui/popover";
import { isComposing } from "../../lib/composition";
import { classifyImageContent } from "../../lib/safe-image";
import type { ShrinkDeps } from "../../lib/shrinkImage";
import {
	type AgentContextCategory,
	type AgentImage,
	type AgentKind,
	type AgentThinkingLevel,
	type BotPermissionMode,
	LIMITS,
	type OrchestrationStateSnapshot,
	sanitize,
} from "../contract";
import { rankPaths } from "../fuzzy";
import { type DraftPlace, type SendOutcome, useMessageDrafts } from "../message-drafts";
import type { AgentMutationMeta } from "../optimistic-ledger";
import { useOptionalWorkspaceRuntime } from "../runtime";
import { resolveSlashCommands } from "../slash-commands";
import { useDraftField } from "../useDraftField";
import { useOptionalTargetAgentStream } from "./AgentStreamContext";
import { ComposerLanguagePicker } from "./ComposerLanguagePicker";
import { ContextTelemetryTrigger, type HudStripPopover } from "./hud/HudBezel";
import { useHudTelemetry } from "./hud/HudTelemetryContext";
import { matchCatalogEntry, useModelCatalog } from "./hud/modelCatalogClient";
import { inferMaker, MakerLogo, ServiceTierIcon } from "./hud/modelIcons";
import { type HudTelemetrySnapshot, SERVICE_TIERS, type ServiceTier, TIER_META } from "./hud/types";
import { useUsageStripState } from "./hud/UsageStripContext";
import { cleanModelLabel, ModelPickerPopover } from "./ModelPickerPopover";
import { ModeStatusPill } from "./ModeStatusPill";
import { type PictureProblem, useMessagePictures } from "./messagePictures";
import { findModelMetadata, formatContextWindow, type HarnessModelProvider, type ModelPreferences } from "./modelPreferences";
import { WorkingRing } from "./status";
import { contextPictures, prependSurfaceContext, type SurfaceContextChip, type SurfaceContextChipKind } from "./surfaceContext";
import { cycleThinkingLevel, ThinkingEffortPicker } from "./ThinkingEffortPicker";
import {
	applyAutocompleteInsertion,
	handleAutocompleteMenuKeyDown,
	SlashAutocompleteOptions,
	useHoverTimers,
	usePrewarmOnDraft,
} from "./threadCanvasHooks";
import { useDelayedPending } from "./useDelayedPending";

export type { AgentTelemetrySnapshot, ServiceTier } from "./hud/types";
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

export type ComposerDeliveryMode = "steer" | "follow_up";

export interface ComposerSubmitPayload {
	review?: import("./fileReview").DraftReview;
	message: string;
	images: AgentImage[];
	delivery: ComposerDeliveryMode;
	/** Outbox entry id, sent as `messageId` to nodes with `message-id` capability. */
	messageId?: string;
}

/** The composer goes on at once. The message stays on this device until `taken` says how it ended. */
export interface ComposerSent {
	taken: Promise<SendOutcome>;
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

const DELIVERY_OPTIONS: readonly { mode: ComposerDeliveryMode; label: string }[] = [
	{ mode: "steer", label: "Steer" },
	{ mode: "follow_up", label: "Follow up" },
];

const SURFACE_CHIP_ICONS: Readonly<Record<SurfaceContextChipKind, typeof Code>> = {
	"code-selection": Code,
	"writing-range": PenLine,
	"compile-error": AlertCircle,
	"browser-url": Globe,
	"browser-pin": Crosshair,
	"desktop-display": Monitor,
	"desktop-frame": Image,
	"document-selection": FileText,
};

const TOOLBAR_TRIGGER_BASE =
	"inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-ui transition-colors duration-[120ms] outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-blue-glyph disabled:text-faint disabled:[&_*]:text-faint";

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
	const normalized = commands.map((cmd) => ({ ...cmd, name: cmd.name.replace(/^\/+/, "").trim() })).filter((cmd) => cmd.name.length > 0);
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

const PICTURE_PROBLEMS: Readonly<Record<PictureProblem, string>> = {
	room: "Does not fit in this message",
	count: `Only ${LIMITS.maxAgentImages} pictures fit in one message`,
	unreadable: "Cannot be read as a picture",
};

/** Said at a picture before the message is sent. */
function PictureNotes({ problem, still }: { problem: PictureProblem | undefined; still: boolean }) {
	if (problem) {
		return (
			<span className="shrink-0 text-meta text-yellow" data-picture-problem={problem}>
				{PICTURE_PROBLEMS[problem]}
			</span>
		);
	}
	if (!still) return null;
	return (
		<span className="shrink-0 text-meta text-muted" data-picture-still="">
			Only the first frame is sent
		</span>
	);
}

/** Its address has megabytes, so it is made only for another picture and not at each key press. */
const PictureThumb = memo(function PictureThumb({ data, mimeType, className }: { data: string; mimeType: string; className: string }) {
	const check = classifyImageContent({ data, mimeType });
	return check.kind === "allowed" ? <img src={check.src} alt="" className={className} /> : null;
});

function MenuCheckIcon({ active }: { active: boolean }) {
	return <DropdownMenuIcon>{active ? <Check {...uiIcon(14)} className="shrink-0" /> : null}</DropdownMenuIcon>;
}

function SurfaceChipGlyph({ kind }: { kind: SurfaceContextChipKind }) {
	const Glyph = SURFACE_CHIP_ICONS[kind];
	return <Glyph {...uiIcon(14)} className="shrink-0 text-muted" />;
}

/** A supported slash command at the start of the raw draft: `/compact`, `/language …`, or a name in `availableCommands`. Absolute paths such as `/Users/…` never match. */
export function isSlashCommandText(text: string, availableCommands?: readonly { name: string }[]): boolean {
	const match = /^\s*\/([^\s]+)/.exec(text);
	if (!match) return false;
	const token = (match[1] ?? "").replace(/^\/+/, "").toLowerCase();
	if (!token || token.includes("/")) return false;
	return (availableCommands ?? []).some((cmd) => cmd.name.replace(/^\/+/, "").trim().toLowerCase() === token);
}

const noSubscription = () => () => {};
/** Said at a picture that this device does not keep with the draft. It is sent all the same. */
export function UnkeptPicture({ image }: { image: { data: string } }) {
	const drafts = useMessageDrafts();
	const unkept = useSyncExternalStore(drafts?.subscribe ?? noSubscription, () => drafts?.isUnkept(image) ?? false);
	if (!unkept) return null;
	return (
		<span className="shrink-0 text-meta text-yellow" title="This picture can be sent, but it is gone after a reload" data-picture-unkept="">
			Will not be kept if you leave
		</span>
	);
}

export function LiveCompactContextUsageMeter(props: {
	fallbackUsage?: HarnessContextUsage;
	onCompact?: () => void;
	compacting?: boolean;
	disabled: boolean;
	className?: string;
}) {
	const stream = useOptionalTargetAgentStream();
	const usage = stream?.contextUsage ?? props.fallbackUsage;
	if (!usage) return null;
	// Serene compact footer: the ring rests below 75% and only speaks when compaction is near,
	// matching the 75/90 severity tones of `HudBezel` (`severityTextTone`).
	if (!props.compacting && usage.percent < 75) return null;
	return (
		<ContextUsageMeter
			usage={usage}
			onCompact={props.onCompact}
			compacting={props.compacting}
			disabled={props.disabled}
			className={props.className}
		/>
	);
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
		<Alert tone="danger" icon="alert" className={cn("text-meta text-red", className)} {...dataAttr}>
			<span className="flex items-start gap-2">
				<span className="min-w-0 flex-1 break-words">{message}</span>
				{onDismiss && (
					<IconButton
						label="Dismiss error"
						onClick={onDismiss}
						data-dismiss-alert=""
						className="-mr-1 -mt-0.5 size-5 shrink-0 rounded-xs text-red hover:bg-red/10 hover:text-red"
					>
						<X {...uiIcon(14)} />
					</IconButton>
				)}
			</span>
		</Alert>
	);
}

/** Compact monochrome context-window meter (`ring + tabular %`). Used in narrow `compact` panes. */
export function ContextUsageMeter({
	usage,
	onCompact,
	compacting = false,
	disabled = false,
	className,
}: {
	usage: HarnessContextUsage;
	onCompact?: () => void;
	compacting?: boolean;
	disabled?: boolean;
	className?: string;
}) {
	const hasShare = Number.isFinite(usage.contextWindow) && usage.contextWindow > 0;
	if (!compacting && !hasShare) return null;
	const rawPct = hasShare ? Math.max(0, Math.min(100, usage.percent)) : 0;
	const pct = Math.round(rawPct);
	const radius = 5;
	const circumference = 2 * Math.PI * radius;
	const tokensLabel = formatContextWindow(usage.tokens) ?? String(usage.tokens);
	const windowLabel = formatContextWindow(usage.contextWindow) ?? String(usage.contextWindow);
	const tipText = compacting
		? "Compacting context…"
		: hasShare
			? `Context ${tokensLabel} / ${windowLabel} (${pct}%)${onCompact ? " — Click to compact" : ""}`
			: `Context ${tokensLabel} tokens${onCompact ? " — Click to compact" : ""}`;

	return (
		<Pressable
			disabled={disabled || compacting || !onCompact}
			aria-busy={compacting || undefined}
			onClick={() => !compacting && onCompact?.()}
			aria-label={compacting ? "Compacting context…" : onCompact ? `Context usage ${pct}%, click to compact` : `Context usage ${pct}%`}
			data-context-usage-meter=""
			data-hud-compacting={compacting ? "true" : undefined}
			data-tip={tipText}
			data-context-pct={pct}
			className={cn(
				"h-7 rounded-sm px-2 text-ui",
				// 75/90 severity tones, matching `HudBezel.severityTextTone`.
				rawPct >= 90 ? "text-red" : rawPct >= 75 ? "text-yellow" : "text-muted",
				onCompact && !disabled && !compacting && "hover:bg-hover",
				className,
			)}
		>
			{compacting ? (
				<>
					<WorkingRing size={14} />
					<span>Compacting…</span>
				</>
			) : (
				<>
					<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="shrink-0 -rotate-90">
						<circle cx="7" cy="7" r={radius} fill="none" stroke="currentColor" strokeOpacity={0.65} strokeWidth={1.6} />
						<circle
							cx="7"
							cy="7"
							r={radius}
							fill="none"
							stroke="currentColor"
							strokeWidth={1.6}
							strokeLinecap="round"
							strokeDasharray={circumference}
							strokeDashoffset={circumference * (1 - rawPct / 100)}
						/>
					</svg>
					{/* The narrow pane has the ring; the number is in its label and tooltip. */}
					<span className="hidden tnum @[320px]:inline">{pct}%</span>
				</>
			)}
		</Pressable>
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
	/** The conversation whose draft this is. It is kept on this device; without a place the text lives as long as the composer. */
	draftPlace?: DraftPlace;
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
	telemetry?: HudTelemetrySnapshot;
	sessionModes?: readonly string[];
	botPermissionMode?: BotPermissionMode;
	/** Optional slot rendered beside `ModeStatusPill` (e.g. `SandboxStatusPill`, `RFC-013` §9). */
	sandboxPill?: ReactNode;
	onToggleSwarm?: (nextEnabled: boolean) => void;
	orchestrationState?: OrchestrationStateSnapshot;
	onOpenBoard?: () => void;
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
	/** Keep text editable while the document's dock is disconnected. Send stays disabled. */
	offlineDraft?: boolean;
	/** Keep text editable while sending is blocked for another reason, which the caller shows. */
	draftWhileDisabled?: boolean;
	placeholder?: string;
	autoFocus?: boolean;
	error?: string;
	onDismissError?: () => void;
	onSubmit: (payload: ComposerSubmitPayload) => void | Promise<void> | ComposerSent;
	onAbort?: () => void;
	onPrewarm?: () => void;
	canPrewarm?: boolean;
	prewarmScopeKey?: string;
	modelPreferences?: ModelPreferences;
	onModelPreferencesChange?: (prefs: ModelPreferences) => void;
	/** Surface identity (`"agent"` for coding threads/bots, `"conversation"` for repo-less chat). */
	surface?: "agent" | "conversation";
	/** Show the usage strip and its collapsed ring/meter (`HudBezel`). Defaults to true. */
	showHudStrip?: boolean;
	/** Optional trailing toolbar slot rendered beside the send/stop button (e.g. Conversation tool toggles). */
	toolsBar?: ReactNode;
	/** Optional external ref synced to the composer textarea element. */
	textareaRef?: RefObject<HTMLTextAreaElement | null>;
	compact?: boolean;
	className?: string;
	/** Decoding and encoding of pictures (for deterministic tests). */
	shrink?: ShrinkDeps;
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
	draftPlace,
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
	sandboxPill,
	onToggleSwarm,
	orchestrationState,
	onOpenBoard,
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
	offlineDraft = false,
	draftWhileDisabled = false,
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
	shrink,
}: ComposerDockProps) {
	const isConversation = surface === "conversation";
	const enableImages = !isConversation;
	const enableFileMentions = !isConversation;
	const showModePill = !isConversation;
	const allowDeliverySelector = !isConversation;
	const effectiveShowHudStrip = showHudStrip ?? true;
	const usageStrip = useUsageStripState();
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

	const drafts = useMessageDrafts();
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const {
		field,
		fieldRef,
		text: draft,
		images,
		textRef: draftRef,
		imagesRef,
		composingRef,
		loading: picturesLoading,
		setLocalText: setLocalDraft,
		setLocalImages,
		followStored,
		write: writeDraft,
		keep: keepDraft,
		empty: emptyDraft,
	} = useDraftField({
		drafts,
		place: draftPlace,
		area: textareaRef,
		defaultText: defaultValue,
		text: controlledValue,
		images: controlledImages,
	});

	const resolvedCommandsForSlash = useMemo(
		() => resolveSlashCommands(slashCommandKind, availableCommands),
		[availableCommands, slashCommandKind],
	);
	const isSlashDraft = isSlashCommandText(draft, resolvedCommandsForSlash);
	const chipPictures = useMemo(() => contextPictures(isSlashDraft ? [] : (surfaceChips ?? [])), [isSlashDraft, surfaceChips]);
	const ofChips = useMemo(() => [...chipPictures.values()], [chipPictures]);
	const compose = useCallback(
		(text: string, chips: readonly SurfaceContextChip[] = surfaceChips ?? []) => {
			const message = text.trim() || "(image)";
			return chips.length > 0 ? prependSurfaceContext(message, chips) : message;
		},
		[surfaceChips],
	);
	const frameBytes = useOptionalWorkspaceRuntime()?.client?.maxFrameBytes;
	const { plan, fits } = useMessagePictures({ own: images, ofChips, text: draft, compose, frameBytes, shrink });

	const [delivery, setDelivery] = useState<ComposerDeliveryMode>("steer");
	const [submitting, setSubmitting] = useState(false);
	/** For each file that is being read, the conversation it was chosen for. */
	const [reading, setReading] = useState<readonly string[]>([]);
	const placeKey = draftPlace ? JSON.stringify([draftPlace.node, draftPlace.conversation]) : "";
	const picturesComing = picturesLoading + reading.filter((key) => key === placeKey).length;
	const [activePopover, setActivePopover] = useState<ActiveHudPopover>(null);
	const [modelOpenedByHover, setModelOpenedByHover] = useState(false);
	const [effortMenuOpen, setEffortMenuOpen] = useState(false);
	const [dragActive, setDragActive] = useState(false);
	const [caret, setCaret] = useState(draft.length);
	const [autocompleteIndex, setAutocompleteIndex] = useState(0);
	const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);
	const [capsuleEl, setCapsuleEl] = useState<HTMLDivElement | null>(null);
	const [dockNarrow, setDockNarrow] = useState(false);

	const fileInputRef = useRef<HTMLInputElement>(null);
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
	const lastSubmittedRef = useRef<{ text: string; images: AgentImage[] } | null>(null);
	const narrowUsageRef = useRef<boolean | null>(null);
	const prevHasMentionRef = useRef(/(?:^|\s)@/.test(draft));
	const prevResetKeyRef = useRef<string | undefined>(resetKey);
	const modelHover = useHoverTimers();
	const autocompleteListId = useId();

	useEffect(() => {
		if (prevResetKeyRef.current === resetKey) return;
		prevResetKeyRef.current = resetKey;
		lastSubmittedRef.current = null;
		prevHasMentionRef.current = false;
		if (!field) {
			if (controlledValue === undefined) setLocalDraft("");
			if (controlledImages === undefined) setLocalImages([]);
		}
		setCaret(0);
		setDismissedTriggerKey(null);
		onMentionTriggerChange?.(false);
	}, [controlledImages, controlledValue, field, onMentionTriggerChange, resetKey, setLocalDraft, setLocalImages]);

	useEffect(() => {
		const el = dockWrapRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const update = (w: number) => {
			setDockNarrow(w > 0 && w < 720);
			const narrow = w > 0 && w < 480;
			if (narrowUsageRef.current !== null && narrowUsageRef.current !== narrow) {
				setActivePopover((cur) => (cur !== null && cur !== "model" ? null : cur));
			}
			narrowUsageRef.current = narrow;
		};
		update(el.getBoundingClientRect().width);
		const ro = new ResizeObserver((entries) => update(entries[0]?.contentRect.width ?? el.getBoundingClientRect().width));
		ro.observe(el);
		return () => ro.disconnect();
	}, []);

	const modelPickerOpen = activePopover === "model";
	const stripPopover: HudStripPopover = activePopover !== null && activePopover !== "model" ? activePopover : null;
	const catalog = useModelCatalog(modelPickerOpen || stripPopover !== null || Boolean(telemetry?.usage));

	useEffect(() => {
		setActivePopover((cur) => (cur !== null && cur !== "model" ? null : cur));
	}, [usageStrip.open]);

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
			if (field) keepDraft(next, imagesRef.current);
			onValueChange?.(next);
			notifyDraftEdges(next);
		},
		[controlledValue, field, imagesRef, keepDraft, notifyDraftEdges, onValueChange, setLocalDraft],
	);

	const setImages = useCallback(
		(next: AgentImage[] | ((prev: AgentImage[]) => AgentImage[])) => {
			if (field) {
				const resolved = typeof next === "function" ? next(imagesRef.current) : next;
				setLocalImages(resolved);
				keepDraft(draftRef.current, resolved);
				onImagesChange?.(resolved);
			} else if (controlledImages === undefined) {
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
		[controlledImages, draftRef, field, imagesRef, keepDraft, onImagesChange, setLocalImages],
	);

	useImperativeHandle(
		composerRef,
		() => ({
			getDraft: () => draftRef.current,
			setDraft: (next) => {
				if (field) {
					setDraft(typeof next === "function" ? next(draftRef.current) : next);
				} else if (controlledValue === undefined) {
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
			// With a place, the draft itself says what comes back after a failure, and what stays when the conversation changes.
			restoreDraft: (text, restoredImages) => {
				if (field) return;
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
				if (field) return;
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
				if (field) return;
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
		[
			controlledImages,
			controlledValue,
			draftRef,
			field,
			notifyDraftEdges,
			onImagesChange,
			onMentionTriggerChange,
			onValueChange,
			setDraft,
			setLocalDraft,
			setLocalImages,
		],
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
		() =>
			!activeCatalogModel
				? effectiveServiceTier
				: activeCatalogModel.tiers.includes(effectiveServiceTier)
					? effectiveServiceTier
					: "standard",
		[activeCatalogModel, effectiveServiceTier],
	);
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
	const autocompleteOpen = Boolean(
		trigger && (suggestionCount > 0 || showFileStatusRow) && triggerKey !== dismissedTriggerKey && !disabled,
	);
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
		const chosen = Array.from(files).filter((file) => file.type.startsWith("image/"));
		setReading((cur) => [...cur, ...chosen.map(() => placeKey)]);
		for (const file of chosen) {
			try {
				next.push(await readFileAsAgentImage(file));
			} catch {
				// Ignore unreadable file.
			}
		}
		setReading((cur) => {
			const others = cur.filter((key) => key !== placeKey);
			return [...others, ...cur.filter((key) => key === placeKey).slice(chosen.length)];
		});
		if (next.length === 0) return;
		// Another conversation was opened while the files were read.
		if (field && drafts && draftPlace && fieldRef.current !== field) drafts.attach(draftPlace, next);
		else setImages((cur) => [...cur, ...next]);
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
	const placeUnkept = useSyncExternalStore(drafts?.subscribe ?? noSubscription, () =>
		drafts && draftPlace ? drafts.isPlaceUnkept(draftPlace) : false,
	);
	const hasDraft = hasTextDraft || (enableImages && images.length > 0);
	const canSubmit =
		!disabled &&
		!(sending || submitting) &&
		picturesComing === 0 &&
		plan.ready &&
		plan.problems.size === 0 &&
		!plan.textTooLong &&
		hasDraft;
	const showStopButton = running && !hasDraft;
	const showDeliverySelector = allowDeliverySelector && running && hasTextDraft;

	const cancelPrewarmTimer = usePrewarmOnDraft({ canPrewarm, disabled, hasDraft, scopeKey: prewarmScopeKey, onPrewarm });
	const pendingSubmitAfterCompositionRef = useRef(false);

	const submitPrompt = async (overrideDraft?: string) => {
		// Case B9: clicking Send during active IME composition ends composition cleanly and sends once.
		if (composingRef.current && overrideDraft === undefined) {
			if (pendingSubmitAfterCompositionRef.current) return;
			pendingSubmitAfterCompositionRef.current = true;
			textareaRef.current?.blur();
			queueMicrotask(() => {
				if (!pendingSubmitAfterCompositionRef.current) return;
				pendingSubmitAfterCompositionRef.current = false;
				composingRef.current = false;
				const committed = textareaRef.current?.value ?? draftRef.current;
				if (committed !== draftRef.current) setDraft(committed);
				void submitPrompt(committed);
			});
			return;
		}
		const effectiveDraft = overrideDraft ?? draft;
		const effectiveHasDraft = effectiveDraft.trim().length > 0 || (enableImages && images.length > 0);
		if (overrideDraft === undefined) {
			if (!canSubmit || !fits()) return;
		} else {
			if (
				disabled ||
				sending ||
				submitting ||
				picturesComing !== 0 ||
				!plan.ready ||
				plan.problems.size !== 0 ||
				plan.textTooLong ||
				!effectiveHasDraft ||
				!fits()
			)
				return;
		}
		cancelPrewarmTimer();
		const rawDraft = effectiveDraft;
		const prevImages = [...images];
		// A slash command goes out intact: no surface context prepended, and no chips consumed, so a
		// tracked/pinned chip still rides the next normal message. Field sends therefore also get an empty chip set.
		const slashCommand = isSlashCommandText(rawDraft, resolvedCommands);
		const activeChips = slashCommand ? [] : (surfaceChips ?? []);
		lastSubmittedRef.current = { text: rawDraft, images: prevImages };
		emptyDraft();
		const pending = field?.send(rawDraft, prevImages, new Set(activeChips.map((chip) => chip.id)));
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
			const chips = activeChips.some((chip) => chip.kind === "code-selection" && chip.resolveForSend)
				? await Promise.all(
						activeChips.map((chip) => (chip.kind === "code-selection" && chip.resolveForSend ? chip.resolveForSend() : chip)),
					)
				: activeChips;
			const review = chips.some((chip) => chip.kind === "code-selection" && chip.prepareReview)
				? { chips, text: rawDraft.trim() || "(image)" }
				: undefined;
			const result = onSubmit({
				message: compose(rawDraft, chips),
				images: plan.images,
				delivery,
				...(review && { review }),
				...(pending?.id ? { messageId: pending.id } : {}),
			});
			if (result && "taken" in result) {
				void result.taken.then(
					(outcome) => {
						if (!outcome) pending?.taken();
						else pending?.failed(outcome.agentId && draftPlace ? { node: draftPlace.node, conversation: outcome.agentId } : undefined);
					},
					() => pending?.failed(),
				);
			} else {
				await result;
				pending?.taken();
			}
			if (controlledValue !== undefined) onValueChange?.("");
			if (controlledImages !== undefined) onImagesChange?.([]);
			if (activeChips.length > 0) onConsumeSurfaceChips?.(activeChips);
		} catch {
			lastSubmittedRef.current = null;
			if (pending) {
				pending.failed();
			} else {
				if (controlledValue === undefined) setLocalDraft((cur) => (cur === "" ? rawDraft : cur));
				if (controlledImages === undefined && prevImages.length > 0) setLocalImages((cur) => (cur.length === 0 ? prevImages : cur));
			}
		} finally {
			setSubmitting(false);
		}
	};

	const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		// Also the arrows and Tab: they choose among the candidates of the input method.
		if (composingRef.current || isComposing(event)) return;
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
		if (isComposing(event)) return;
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
				onThinkingChange(cycleThinkingLevel(thinking, activeModelMeta?.thinkingLevels));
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
		else if (openedByHoverAtRef.current === 0 || performance.now() - openedByHoverAtRef.current > HUD_CLICK_AFTER_HOVER_GUARD_MS)
			closeModelPicker();
	};

	const syncCaret = (el: HTMLTextAreaElement) => {
		const nextCaret = el.selectionStart ?? el.value.length;
		setCaret((cur) => (cur === nextCaret ? cur : nextCaret));
	};

	const computedPlaceholder =
		placeholder ??
		(running ? (delivery === "steer" ? "Steer agent…" : "Queue follow-up…") : "Ask anything…");

	const tierTriggerCommon =
		!compact && effectiveTierForModel !== "standard"
			? {
					type: "button" as const,
					"aria-label": `Service tier: ${TIER_META[effectiveTierForModel].name}`,
					"data-hud-tier-pill": "",
					"data-service-tier": effectiveTierForModel,
					className: cn(
						TOOLBAR_TRIGGER_BASE,
						"font-medium @max-[380px]:hidden @max-[520px]:[&>span]:hidden",
						effectiveTierForModel === "fast" ? "bg-soft text-ink hover:bg-soft-hover" : "bg-green-soft text-green hover:bg-green-soft-hover",
					),
				}
			: null;

	const tierTriggerInner = tierTriggerCommon && (
		<>
			<ServiceTierIcon tier={effectiveTierForModel} size={14} />
			<span>{TIER_META[effectiveTierForModel].name}</span>
			{canChangeServiceTier && <ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle @max-[520px]:hidden" />}
		</>
	);

	const usageTriggerProps = {
		telemetry,
		contextUsage,
		onCompact,
		compacting: isCompacting,
		onSelectContextCategory,
		running,
		disabled,
		activePopover: stripPopover,
		onActivePopoverChange: (next: HudStripPopover) => {
			modelHover.cancelOpen();
			modelHover.cancelClose();
			setActivePopover(next);
		},
		suppressHover: modelPickerOpen || effortMenuOpen || autocompleteOpen,
		onToggleUsage: usageStrip.toggle,
		contentInset: compact ? 12 : 16,
	};

	return (
		<div
			ref={dockWrapRef}
			className={cn(
				"relative mx-auto w-full @container",
				compact ? "flex max-w-[680px] flex-col" : "max-w-chat",
				className,
			)}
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

			<ComposerFrame
				frameRef={composerBoxRef}
				compact={compact}
				overflowHidden={compact}
				dragActive={dragActive}
				header={
					effectiveShowHudStrip && usageStrip.open ? (
						<ContextTelemetryTrigger variant="strip" className="@max-[480px]:hidden" {...usageTriggerProps} />
					) : undefined
				}
				frameProps={{
					...({ "data-composer-frame": "", ...(isConversation ? { "data-conversation-composer": "" } : {}) } as Record<string, string>),
					onDragOver: (e: DragEvent<HTMLDivElement>) => {
						if (enableImages && !disabled && e.dataTransfer?.types?.includes("Files")) {
							e.preventDefault();
							if (!dragActive) setDragActive(true);
						}
					},
					onDragLeave: (e: DragEvent<HTMLDivElement>) => {
						if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragActive(false);
					},
					onDrop: (e: DragEvent<HTMLDivElement>) => {
						setDragActive(false);
						if (!enableImages || disabled || !e.dataTransfer?.files?.length) return;
						const imageFiles = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith("image/"));
						if (imageFiles.length > 0) {
							e.preventDefault();
							void appendImageFiles(imageFiles);
						}
					},
				}}
				overlay={
					<Popover open={autocompleteOpen} modal={false}>
						<PopoverContent
							anchor={composerBoxRef}
							side="top"
							align="start"
							sideOffset={6}
							initialFocus={false}
							finalFocus={false}
							className="surface-popover w-[min(460px,calc(100vw-24px))] rounded-md border border-menu-line bg-float p-1 shadow-[var(--shadow-popover,var(--shadow-float))]"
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
											<Pressable
												key={filePath}
												variant="row"
												id={`${autocompleteListId}-${index}`}
												role="option"
												tabIndex={-1}
												aria-selected={active}
												data-autocomplete-option={filePath}
												data-highlighted={active ? "" : undefined}
												onMouseDown={(e) => e.preventDefault()}
												onMouseEnter={() => setAutocompleteIndex(index)}
												onClick={() => applyAutocomplete(index)}
												className={cn(
													"h-7 cursor-default gap-2 rounded-sm px-2 text-meta text-ink select-none",
													active && "bg-menu-hi",
												)}
											>
												<Icon name="file" {...uiIcon(14)} className="shrink-0 text-muted" />
												<span className="shrink-0 font-mono text-meta font-medium text-ink">{fileName}</span>
												{dirName && <span className="min-w-0 flex-1 truncate font-mono text-meta text-subtle">{dirName}</span>}
												{recentFilePathSet.has(filePath) && (
													<span className="ml-auto shrink-0 rounded-xs bg-soft px-1.5 py-px text-meta font-medium text-subtle">
														modified
													</span>
												)}
											</Pressable>
										);
									})}

								{showFileStatusRow && (
									<div
										className="flex h-7 items-center gap-2 px-2 text-meta text-subtle select-none"
										data-autocomplete-status=""
										{...(filePathsLoading ? { "data-autocomplete-loading": "" } : { "data-autocomplete-empty": "" })}
									>
										{filePathsLoading && <WorkingRing size={14} />}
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
				}
				controlsLeft={
					<>
						{enableImages && (
							<>
								<FileInput
									ref={fileInputRef}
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
								<IconButton
									label="Attach image"
									disabled={disabled || picturesComing > 0 || images.length + ofChips.length + picturesComing >= LIMITS.maxAgentImages}
									onClick={() => fileInputRef.current?.click()}
									data-tip="Attach image"
									data-composer-attach=""
									className="text-muted hover:bg-hover hover:text-ink"
								>
									{compact ? <Paperclip {...uiIcon()} /> : <Icon name="plus" {...uiIcon(14)} />}
								</IconButton>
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
							className="relative inline-flex min-w-0 shrink items-center"
						>
							<Button
								type="button"
								variant="ghost"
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
								className={cn(
									"relative h-7 min-w-0 max-w-[248px] shrink justify-start overflow-hidden px-2 text-ui text-muted hover:bg-hover hover:text-ink @max-[308px]:max-w-[140px]",
									modelPickerOpen && "bg-hover",
									modelId?.trim() ? "font-medium text-ink" : onSelectModel ? "font-medium text-ink" : "text-muted",
								)}
							>
								{showSwitchingHairline && (
									<span
										aria-hidden="true"
										data-model-switching-hairline=""
										className="pika-hairline-sweep pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px]"
									/>
								)}
								{!compact && (
									<span className="inline-flex size-3.5 shrink-0 items-center justify-center">
										<MakerLogo maker={activeMaker} size={14} />
									</span>
								)}
								<span
									className={cn(
										"min-w-0 truncate font-medium",
										compact ? "text-meta font-medium text-muted" : "hud-model-title text-ui text-ink",
									)}
								>
									{compact ? activeCleanModel.title.replace(/^Claude /, "") : activeCleanModel.title}
								</span>
								{!compact && activeCleanModel.contextTag && (
									<span
										className="shrink-0 font-mono text-meta font-normal text-subtle tnum @max-[420px]:hidden"
										data-model-trigger-context=""
									>
										{activeCleanModel.contextTag}
									</span>
								)}
								<ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle @max-[420px]:hidden" />
							</Button>
						</div>

						{/* With no model selected there is no effort to choose; the picker rests hidden in compact. */}
						{!(compact && !modelId?.trim()) && (
							<ThinkingEffortPicker
								value={thinking}
								onChange={(nextLevel) => onThinkingChange?.(nextLevel)}
								reasoningSupported={!reasoningUnsupported}
								{...(activeModelMeta?.thinkingLevels ? { supportedLevels: activeModelMeta.thinkingLevels } : {})}
								hideWhenUnsupported
								includeMax
								disabled={disabled || !onThinkingChange}
								open={effortMenuOpen}
								onOpenChange={(next) => {
									setEffortMenuOpen(next);
									if (next) closeModelPicker();
								}}
								showChevron={compact}
								showBars
								className={cn(
									TOOLBAR_TRIGGER_BASE,
									"text-muted hover:bg-hover hover:text-ink @max-[520px]:[&>span.truncate]:hidden @max-[320px]:hidden",
									// Compact speaks one calm voice with the model label: text-meta, medium, muted.
									compact && "font-medium text-meta",
								)}
							/>
						)}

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
														<ServiceTierIcon tier={tier} size={14} />
														<span className={cn("shrink-0", active && "font-medium")}>{TIER_META[tier].name}</span>
														{TIER_META[tier].tag && <DropdownMenuHint className="ml-auto">{TIER_META[tier].tag}</DropdownMenuHint>}
													</DropdownMenuItem>
												);
											})}
										</DropdownMenuGroup>
									</DropdownMenuContent>
								</DropdownMenu>
							) : (
								<Button variant="ghost" {...tierTriggerCommon} disabled={disabled || !onSelectModel} onClick={handleModelTriggerClick}>
									{tierTriggerInner}
								</Button>
							))}

						{sandboxPill}
						{showModePill && (
							<ModeStatusPill
								sessionModes={sessionModes}
								botPermissionMode={botPermissionMode}
								onToggleSwarm={onToggleSwarm}
								orchestrationState={orchestrationState}
								onOpenBoard={onOpenBoard}
								disabled={disabled}
								className="@max-[440px]:hidden @max-[520px]:[&_span]:hidden"
							/>
						)}
					</>
				}
				controlsRight={
					<>
						{toolsBar}
						{/* The language stays one slash away (`/language`) even when this resting compact row omits it. */}
						{onChangeResponseLanguage &&
							// While running, and in compact at the session default with no explicit switch, the picker rests hidden.
							!running &&
							!(
								compact &&
								sessionDefaultLanguage &&
								(!responseLanguage || responseLanguage.toLowerCase() === sessionDefaultLanguage.toLowerCase())
							) && (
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
									className="inline-flex h-7 items-center gap-1 rounded-sm bg-soft px-2 text-ui font-medium text-ink transition-colors duration-[120ms] outline-none select-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph disabled:text-faint disabled:[&_*]:text-faint"
								>
									<span>{delivery === "steer" ? "Steer" : "Follow up"}</span>
									<ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle" />
								</DropdownMenuTrigger>
								<DropdownMenuContent side="top" align="end" sideOffset={6} className="min-w-[140px]">
									{DELIVERY_OPTIONS.map((opt) => (
										<DropdownMenuItem key={opt.mode} onClick={() => setDelivery(opt.mode)} data-delivery-option={opt.mode}>
											<MenuCheckIcon active={delivery === opt.mode} />
											<span className={cn("shrink-0", delivery === opt.mode && "font-medium")}>{opt.label}</span>
										</DropdownMenuItem>
									))}
								</DropdownMenuContent>
							</DropdownMenu>
						)}

						{effectiveShowHudStrip && usageStrip.open && (
							<ContextTelemetryTrigger
								variant="ring"
								className="@[480px]:hidden"
								{...usageTriggerProps}
								onToggleUsage={undefined}
							/>
						)}

						{effectiveShowHudStrip && !usageStrip.open && (
							<>
								<ContextTelemetryTrigger variant="ring" className="@max-[480px]:hidden" {...usageTriggerProps} />
								<LiveCompactContextUsageMeter
									className="@[480px]:hidden"
									fallbackUsage={contextUsage}
									onCompact={onCompact}
									compacting={isCompacting}
									disabled={disabled}
								/>
							</>
						)}

						{showStopButton ? (
							<ComposerSubmitButton
								label={
									isConversation
										? isAborting
											? "Stopping response"
											: "Stop response"
										: isAborting
											? "Stopping generation"
											: "Stop generation"
								}
								stopping={isAborting}
								disabled={disabled || isAborting}
								aria-busy={isAborting || undefined}
								onClick={() => !isAborting && onAbort?.()}
								data-tip={isAborting ? "Stopping…" : "Stop"}
								data-tip-keys={isAborting ? undefined : "Esc"}
								data-composer-stop=""
								data-composer-aborting={isAborting ? "true" : undefined}
								{...(isConversation
									? { "data-conversation-abort": "", ...(isAborting ? { "data-conversation-aborting": "true" } : {}) }
									: {})}
								className="shrink-0"
							>
								<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="shrink-0">
									<rect x="3" y="3" width="8" height="8" fill="currentColor" />
								</svg>
								{isAborting && <span className="sr-only">Stopping…</span>}
							</ComposerSubmitButton>
						) : (
							<ComposerSubmitButton
								label={
									isConversation ? "Send message" : running ? (delivery === "steer" ? "Steer agent" : "Queue follow-up") : "Send prompt"
								}
								disabled={!canSubmit}
								onClick={() => void submitPrompt()}
								data-tip={running ? (delivery === "steer" ? "Steer" : "Queue follow-up") : "Send"}
								data-tip-keys="Enter"
								data-composer-send=""
								{...(isConversation ? { "data-conversation-send": "" } : { "data-agent-send": "" })}
								className="shrink-0"
							>
								{running && hasDraft && <span className="sr-only">{delivery === "steer" ? "Steer" : "Queue"}</span>}
								<ArrowUp {...uiIcon(14)} className="shrink-0" />
							</ComposerSubmitButton>
						)}
					</>
				}
			>
				<div className={cn(compact ? "-mx-2.5 -mt-2" : "-mx-3 -mt-2.5")}>
					{surfaceChips && surfaceChips.length > 0 && (
						<div
							className={cn("flex flex-wrap items-center gap-1.5", compact ? "px-3 pt-2.5 pb-0.5" : "px-4 pt-3 pb-0.5")}
							data-surface-context-strip=""
						>
							{surfaceChips.map((chip) => {
								const cleanLabel = sanitize(chip.label.trim()) || chip.kind;
								const chipPicture = chipPictures.get(chip.id);
								const chipThumb = chipPicture && classifyImageContent(chipPicture).kind === "allowed";
								const canJump = Boolean(chip.file && onSelectSurfaceChip);
								const hasDismiss = chip.dismissible !== false && Boolean(onDismissSurfaceChip);
								const chipTitle = chip.file
									? `${chip.file}${chip.startLine ? `:${chip.startLine}${chip.endLine && chip.endLine > chip.startLine ? `-${chip.endLine}` : ""}` : ""}`
									: cleanLabel;
								// A tracked selection in the open document needs only its section;
								// the document title is structural (`documentTitle`), never split from the label text.
								const displayLabel =
									chip.kind === "document-selection" &&
									chip.tracked &&
									chip.documentTitle &&
									cleanLabel.startsWith(`${chip.documentTitle} · `)
										? cleanLabel.slice(chip.documentTitle.length + 3)
										: cleanLabel;
								return (
									<span
										key={chip.id}
										data-surface-chip={chip.id}
										data-surface-chip-kind={chip.kind}
										title={chipTitle}
										className={cn(
											"inline-flex h-6 max-w-full items-center gap-1 rounded-xs bg-soft text-meta font-medium text-ink",
											hasDismiss ? "pr-1 pl-2" : "px-2",
										)}
									>
										{canJump ? (
											<Pressable
												onClick={() => onSelectSurfaceChip?.(chip)}
												data-open-surface-chip={chip.id}
												className="min-w-0 max-w-[240px] shrink text-ink hover:text-accent"
											>
												{chipThumb ? (
													<PictureThumb {...chipPicture} className="size-3.5 shrink-0 rounded-full object-cover" />
												) : (
													<SurfaceChipGlyph kind={chip.kind} />
												)}
												<span className="truncate">{displayLabel}</span>
											</Pressable>
										) : (
											<span className={cn("inline-flex min-w-0 items-center gap-1.5 text-ink", !compact && "max-w-[240px]")}>
												{chipThumb ? (
													<PictureThumb {...chipPicture} className="size-3.5 shrink-0 rounded-full object-cover" />
												) : (
													<SurfaceChipGlyph kind={chip.kind} />
												)}
												<span className="truncate">{displayLabel}</span>
											</span>
										)}
										{chipPicture && (
											<PictureNotes problem={plan.problems.get(chipPicture.data)} still={plan.stills.has(chipPicture.data)} />
										)}
										{chip.image && <UnkeptPicture image={chip.image} />}
										{hasDismiss && (
											<IconButton
												label={`Remove ${displayLabel}`}
												disabled={disabled}
												onClick={() => onDismissSurfaceChip?.(chip.id)}
												data-dismiss-surface-chip={chip.id}
												className="size-4 shrink-0 rounded-full text-muted hover:bg-hover hover:text-ink"
											>
												<X {...uiIcon(14)} className="shrink-0" />
											</IconButton>
										)}
									</span>
								);
							})}
						</div>
					)}

					{enableImages && images.length > 0 && (
						<div className="flex flex-wrap gap-1.5 px-3.5 pt-2.5" data-composer-images="">
							{images.map((img, index) => {
								return (
									<div
										key={`${img.mimeType}-${index}`}
										className="inline-flex items-center gap-1.5 rounded-sm bg-soft px-1.5 py-1 text-meta text-muted"
										data-composer-image-chip={index}
									>
										<PictureThumb data={img.data} mimeType={img.mimeType} className="size-7 rounded-xs object-cover" />
										<span className="font-mono text-meta text-subtle">{img.mimeType.replace(/^image\//, "").toUpperCase()}</span>
										<PictureNotes problem={plan.problems.get(img.data)} still={plan.stills.has(img.data)} />
										{field && <UnkeptPicture image={img} />}
										<IconButton
											label="Remove attached image"
											disabled={disabled}
											onClick={() => setImages((cur) => cur.filter((_, i) => i !== index))}
											data-remove-image={index}
											className="size-4 rounded-xs text-muted hover:bg-hover hover:text-ink"
										>
											<X {...uiIcon(14)} className="shrink-0" />
										</IconButton>
									</div>
								);
							})}
						</div>
					)}

					{plan.textTooLong && (
						<div className="px-3.5 pt-2 text-meta text-yellow" role="status" data-picture-text-too-long="">
							The text leaves no room for pictures
						</div>
					)}

					{offlineDraft && (
						<div className="px-3 pt-2 text-meta text-muted" role="status" data-composer-offline="">
							Offline.
						</div>
					)}
					{placeUnkept && images.length === 0 && (
						<div className="px-3 pt-2 text-meta text-yellow" role="status" data-composer-unkept="">
							This device could not keep your draft. Leave this page open until it is sent.
						</div>
					)}
					<Textarea
						ref={setTextareaElement}
						value={draft}
						rows={1}
						disabled={disabled && !offlineDraft && !draftWhileDisabled}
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
						onCompositionEnd={(event) => {
							composingRef.current = false;
							const committed = event.currentTarget.value;
							if (committed !== draftRef.current) setDraft(committed);
							if (pendingSubmitAfterCompositionRef.current) {
								pendingSubmitAfterCompositionRef.current = false;
								void submitPrompt(committed);
								return;
							}
							writeDraft();
							followStored();
						}}
						onBlur={followStored}
						data-composer-textarea=""
						{...(isConversation ? { "data-conversation-input": "" } : { "data-agent-composer": "" })}
						className={cn(
							"max-h-48 resize-none overflow-y-auto border-0 bg-transparent px-0 py-0 font-reading text-ink shadow-none [field-sizing:content] focus:border-transparent focus:shadow-none placeholder:text-subtle disabled:bg-transparent",
							compact ? "min-h-[40px] px-3 pt-2 pb-1 text-talk" : "min-h-[42px] px-4 pt-2.5 pb-1.5 text-read",
						)}
					/>
				</div>
			</ComposerFrame>
		</div>
	);
});
