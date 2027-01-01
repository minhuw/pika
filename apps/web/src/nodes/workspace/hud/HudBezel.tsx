import { Gauge, PanelTopClose, PanelTopOpen } from "lucide-react";
import {
	type ComponentProps,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { uiIcon } from "../../../components/icons";
import { Button, cn, IconButton } from "../../../components/ui";
import { Popover, PopoverContent } from "../../../components/ui/popover";
import { Tabs, TabsList, TabsTab } from "../../../components/ui/tabs";
import { tip } from "../../chrome/Tooltips";
import { type AgentStreamTarget, useOptionalTargetAgentStream } from "../AgentStreamContext";
import type { HarnessContextUsage } from "../ComposerDock";
import { WorkingRing } from "../status";
import { useHoverTimers } from "../threadCanvasHooks";
import { HudContextBar, HudContextPanel, HudCostPanel, HudTokensPanel, severityTextTone } from "./HudPanels";
import { CubeTokensIcon, ReceiptCostIcon, WrenchToolIcon } from "./modelIcons";
import { ToolStatsPopover } from "./ToolStatsPopover";
import {
	type AgentContextCategory,
	fmtCost,
	fmtDurationMs,
	fmtTok,
	type HudContextMap,
	type HudContextSegment,
	type HudTelemetrySnapshot,
	type HudUsageStats,
} from "./types";
import { WaterfallPopover } from "./WaterfallPopover";

export type HudStripPopover = "waterfall" | "context" | "tools" | "tokens" | "cost" | null;

const HUD_PANEL_ORDER: readonly Exclude<HudStripPopover, null>[] = ["waterfall", "tools", "tokens", "cost", "context"];

const HUD_PANEL_LABELS: Readonly<Record<Exclude<HudStripPopover, null>, string>> = {
	waterfall: "Speed",
	tools: "Tools",
	tokens: "Tokens",
	cost: "Cost",
	context: "Context",
};

const RING_PANEL_META: Readonly<
	Record<
		Exclude<HudStripPopover, null>,
		{ widthClass: string; ariaLabel: string; dialogAttrs: Record<string, string> }
	>
> = {
	waterfall: {
		widthClass: "w-[min(420px,calc(100vw-24px))]",
		ariaLabel: "Live Turn Waterfall",
		dialogAttrs: { "data-hud-waterfall-popover": "" },
	},
	tools: {
		widthClass: "w-[min(368px,calc(100vw-24px))]",
		ariaLabel: "Tool Execution and Latency",
		dialogAttrs: { "data-hud-tools-popover": "" },
	},
	tokens: {
		widthClass: "w-[308px]",
		ariaLabel: "Session token breakdown",
		dialogAttrs: { "data-hud-token-popover": "", "data-hud-token-breakdown": "" },
	},
	cost: {
		widthClass: "w-[308px]",
		ariaLabel: "Session cost breakdown",
		dialogAttrs: { "data-hud-cost-popover": "", "data-hud-cost-breakdown": "" },
	},
	context: {
		widthClass: "w-[308px]",
		ariaLabel: "Context window breakdown",
		dialogAttrs: { "data-hud-telemetry-popover": "", "data-hud-context-popover": "" },
	},
};

export const HUD_STRIP_HOVER_OPEN_DELAY_MS = 90;
export const HUD_STRIP_UPWARD_GRACE_MS = 280;
export const HUD_STRIP_LEAVE_CLOSE_DELAY_MS = 160;

export interface ContextTelemetryTriggerProps {
	telemetry?: HudTelemetrySnapshot;
	contextUsage?: HarnessContextUsage;
	streamTarget?: AgentStreamTarget | null;
	onCompact?: () => void;
	compacting?: boolean;
	running?: boolean;
	disabled?: boolean;
	activePopover?: HudStripPopover;
	onActivePopoverChange?: (next: HudStripPopover) => void;
	suppressHover?: boolean;
	onSelectHotspot?: (callId: string) => void;
	onSelectContextCategory?: (category: AgentContextCategory) => void;
	/** Collapses the strip from its end button, or shows it again from the ring popover. */
	onToggleUsage?: () => void;
	/** Compact ring placement (standalone control row): no top bar; the ring opens the detail popovers. */
	variant?: "strip" | "ring";
	/** Extra root classes, e.g. the width-driven visibility of the large or small form. */
	className?: string;
	/** Where the text below starts inside the composer card; the strip aligns its first part to it. */
	contentInset?: number;
}

const HUD_TRIGGER_BASE =
	"inline-flex h-6 shrink-0 items-center rounded-xs px-1.5 transition-colors duration-[120ms] outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-blue-glyph";

function buildSparklinePoints(samples: readonly number[] | undefined) {
	if (!samples || samples.length === 0) return { points: "0,12 44,12", lastX: 44, lastY: 12, hasData: false };
	const clean = samples.map((v) => (Number.isFinite(v) && v >= 0 ? v : 0));
	const maxVal = Math.max(120, ...clean);
	if (clean.length === 1) {
		const y = Math.round(12 - Math.min(10.5, (clean[0]! / maxVal) * 10.5));
		return { points: `0,${y} 44,${y}`, lastX: 44, lastY: y, hasData: true };
	}
	const coords = clean.map((v, i) => ({
		x: Math.round((i / (clean.length - 1)) * 44),
		y: Number((12 - Math.min(10.5, (v / maxVal) * 10.5)).toFixed(1)),
	}));
	const last = coords[coords.length - 1]!;
	return { points: coords.map((c) => `${c.x},${c.y}`).join(" "), lastX: last.x, lastY: last.y, hasData: true };
}

function HudPopoverCard(props: {
	open: boolean;
	anchor: RefObject<HTMLButtonElement | null>;
	align: "start" | "center" | "end";
	widthClass: string;
	ariaLabel: string;
	dialogAttrs: Record<string, string>;
	wrapRef: RefObject<HTMLDivElement | null>;
	onDismiss: () => void;
	onMouseEnter: () => void;
	onMouseLeave: (event: ReactMouseEvent<HTMLDivElement>) => void;
	initialFocus?: ComponentProps<typeof PopoverContent>["initialFocus"];
	finalFocus?: ComponentProps<typeof PopoverContent>["finalFocus"];
	children: ReactNode;
}) {
	return (
		<Popover
			open={props.open}
			modal={false}
			onOpenChange={(next, details) => {
				if (next) return;
				if (details.reason === "outside-press" && props.wrapRef.current?.contains(details.event.target as Node)) return;
				props.onDismiss();
			}}
		>
			<PopoverContent
				anchor={props.anchor}
				side="top"
				align={props.align}
				sideOffset={8}
				collisionPadding={12}
				initialFocus={props.initialFocus ?? false}
				finalFocus={props.finalFocus ?? false}
				aria-label={props.ariaLabel}
				data-open={props.open ? "true" : "false"}
				{...props.dialogAttrs}
				onMouseDown={(e) => e.nativeEvent.stopPropagation()}
				onMouseEnter={props.onMouseEnter}
				onMouseLeave={props.onMouseLeave}
				className={cn(
					"surface-popover max-w-[calc(100vw-24px)] rounded-md border border-menu-line bg-float p-3.5 font-sans text-meta text-ink shadow-[var(--shadow-popover,var(--shadow-float))]",
					props.widthClass,
					!props.open && "pointer-events-none",
				)}
			>
				{props.children}
			</PopoverContent>
		</Popover>
	);
}

function HudRingPanelSwitcher({
	activePanel,
	panels,
	onSelect,
	onShowStrip,
}: {
	activePanel: HudStripPopover;
	panels: readonly Exclude<HudStripPopover, null>[];
	onSelect: (panel: Exclude<HudStripPopover, null>) => void;
	onShowStrip?: () => void;
}) {
	const shown = HUD_PANEL_ORDER.filter((panel) => panels.includes(panel));
	if (shown.length <= 1 && !onShowStrip) return null;
	return (
		<div className="mb-2.5 flex items-center gap-1.5 border-b border-line pb-2">
			{shown.length > 1 && (
				<Tabs
					value={activePanel ?? shown[0]}
					onValueChange={(value) => {
						if (typeof value === "string") onSelect(value as Exclude<HudStripPopover, null>);
					}}
					className="min-w-0 flex-1"
				>
					<TabsList variant="bare" activateOnFocus aria-label="Usage details" data-hud-ring-switcher="" className="gap-0.5">
						{shown.map((panel) => (
							<TabsTab
								key={panel}
								value={panel}
								data-hud-ring-panel={panel}
								className={cn(
									"inline-flex h-6 items-center rounded-xs px-1.5 text-meta font-medium transition-colors",
									activePanel === panel ? "bg-soft text-ink" : "text-subtle hover:bg-hover hover:text-ink",
								)}
							>
								{HUD_PANEL_LABELS[panel]}
							</TabsTab>
						))}
					</TabsList>
				</Tabs>
			)}
			{onShowStrip && (
				<IconButton
					label="Show usage strip"
					size="icon-xs"
					onClick={onShowStrip}
					{...tip("Show usage strip", "usage.toggle")}
					data-hud-show-strip=""
					className={cn("shrink-0 text-muted hover:bg-hover hover:text-ink", shown.length <= 1 && "ml-auto")}
				>
					<PanelTopOpen {...uiIcon(14)} />
				</IconButton>
			)}
		</div>
	);
}

/** Integrated top telemetry status strip inside `.surface-composer` with five mutually-exclusive popovers. */
export function ContextTelemetryTrigger({
	telemetry: propTelemetry,
	contextUsage: propContextUsage,
	streamTarget,
	onCompact,
	compacting = false,
	running = false,
	disabled = false,
	activePopover: controlledActivePopover,
	onActivePopoverChange,
	suppressHover = false,
	onSelectHotspot,
	onSelectContextCategory,
	onToggleUsage,
	variant = "strip",
	className,
	contentInset = 16,
}: ContextTelemetryTriggerProps) {
	const stream = useOptionalTargetAgentStream(true, streamTarget);
	const telemetry: HudTelemetrySnapshot | undefined = stream?.telemetry ?? propTelemetry;
	const contextUsage = stream?.contextUsage ?? propContextUsage;

	const [localActive, setLocalActive] = useState<HudStripPopover>(null);
	const isControlledUnified = controlledActivePopover !== undefined;
	const activePanel: HudStripPopover = isControlledUnified ? controlledActivePopover : localActive;

	const pinnedRef = useRef(false);
	const hoverTimers = useHoverTimers();
	const wrapRef = useRef<HTMLDivElement>(null);
	const wfTriggerRef = useRef<HTMLButtonElement>(null);
	const contextTriggerRef = useRef<HTMLButtonElement>(null);
	const toolsTriggerRef = useRef<HTMLButtonElement>(null);
	const tokensTriggerRef = useRef<HTMLButtonElement>(null);
	const costTriggerRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		if (activePanel === null) pinnedRef.current = false;
	}, [activePanel]);

	useEffect(() => {
		if (suppressHover) hoverTimers.cancelOpen();
	}, [hoverTimers, suppressHover]);

	const setActivePanel = useCallback(
		(next: HudStripPopover) => {
			if (isControlledUnified) {
				onActivePopoverChange?.(next);
				return;
			}
			setLocalActive(next);
		},
		[isControlledUnified, onActivePopoverChange],
	);

	const closePopover = useCallback(() => {
		hoverTimers.cancelOpen();
		hoverTimers.cancelClose();
		pinnedRef.current = false;
		setActivePanel(null);
	}, [hoverTimers, setActivePanel]);

	const toggleUsage = useCallback(() => {
		closePopover();
		onToggleUsage?.();
	}, [closePopover, onToggleUsage]);

	const dismissPanel = useCallback(
		(panel: Exclude<HudStripPopover, null>) => {
			if (activePanel === panel) closePopover();
		},
		[activePanel, closePopover],
	);

	const scheduleClose = useCallback(
		(delayMs: number) => hoverTimers.scheduleClose(delayMs, () => !pinnedRef.current && setActivePanel(null)),
		[hoverTimers, setActivePanel],
	);

	const handleTriggerEnter = useCallback(
		(panel: Exclude<HudStripPopover, null>) => {
			if (suppressHover) return;
			hoverTimers.cancelClose();
			if (pinnedRef.current && activePanel !== null) return;
			hoverTimers.cancelOpen();
			if (activePanel === panel) return;
			if (activePanel !== null) {
				pinnedRef.current = false;
				setActivePanel(panel);
			} else {
				hoverTimers.scheduleOpen(HUD_STRIP_HOVER_OPEN_DELAY_MS, () => {
					pinnedRef.current = false;
					setActivePanel(panel);
				});
			}
		},
		[activePanel, hoverTimers, setActivePanel, suppressHover],
	);

	const handleTriggerLeave = useCallback(
		(e: ReactMouseEvent<HTMLButtonElement>) => {
			hoverTimers.cancelOpen();
			if (activePanel === null || pinnedRef.current) return;
			const rect = e.currentTarget.getBoundingClientRect();
			const movingUp = rect.height > 0 && e.clientY <= rect.top + 4;
			scheduleClose(movingUp ? HUD_STRIP_UPWARD_GRACE_MS : HUD_STRIP_LEAVE_CLOSE_DELAY_MS);
		},
		[activePanel, hoverTimers, scheduleClose],
	);

	const handlePopoverEnter = useCallback(() => {
		hoverTimers.cancelClose();
		hoverTimers.cancelOpen();
	}, [hoverTimers]);

	const handlePopoverLeave = useCallback(
		(e?: ReactMouseEvent<HTMLDivElement>) => {
			if (activePanel === null || pinnedRef.current) return;
			const rect = e?.currentTarget.getBoundingClientRect();
			const side = e?.currentTarget.dataset.side;
			const movingTowardStrip = Boolean(
				e && rect && rect.height > 0 && (side === "bottom" ? e.clientY <= rect.top + 4 : e.clientY >= rect.bottom - 4),
			);
			scheduleClose(movingTowardStrip ? HUD_STRIP_UPWARD_GRACE_MS : HUD_STRIP_LEAVE_CLOSE_DELAY_MS);
		},
		[activePanel, scheduleClose],
	);

	const handleTriggerClick = useCallback(
		(panel: Exclude<HudStripPopover, null>) => {
			hoverTimers.cancelOpen();
			hoverTimers.cancelClose();
			if (activePanel === panel && pinnedRef.current) {
				pinnedRef.current = false;
				setActivePanel(null);
			} else {
				pinnedRef.current = true;
				setActivePanel(panel);
			}
		},
		[activePanel, hoverTimers, setActivePanel],
	);

	const spark = useMemo(() => buildSparklinePoints(telemetry?.sparkline), [telemetry?.sparkline]);
	const rawTps = telemetry?.tokensPerSec;
	const roundedTps = typeof rawTps === "number" && Number.isFinite(rawTps) && rawTps > 0 ? Math.round(rawTps) : undefined;
	const liveTps = roundedTps !== undefined && roundedTps > 0 ? roundedTps : undefined;
	const rawTtft = telemetry?.ttftMs;
	const ttftLabel = typeof rawTtft === "number" && Number.isFinite(rawTtft) && rawTtft > 0 ? fmtDurationMs(rawTtft) : undefined;
	const liveTtft = ttftLabel && ttftLabel !== "0ms" ? ttftLabel : undefined;

	const contextMap = useMemo<HudContextMap>(() => {
		const cb = telemetry?.contextBreakdown;
		if (cb && cb.window > 0) {
			const allRows = [
				{ key: "systemPrompt", label: "System prompt", val: cb.systemPrompt, color: "var(--color-muted)", opacity: 0.9 },
				{ key: "toolDefinitions", label: "Tool definitions", val: cb.toolDefinitions, color: "var(--color-yellow)", opacity: 0.95 },
				{ key: "userMessages", label: "User", val: cb.userMessages, color: "var(--color-blue)", opacity: 1 },
				{ key: "assistantText", label: "Assistant", val: cb.assistantText, color: "var(--color-ink)", opacity: 1 },
				{ key: "toolCalls", label: "Tool calls", val: cb.toolCalls, color: "var(--color-hud-agent)", opacity: 0.95 },
				{ key: "toolResults", label: "Tool results", val: cb.toolResults, color: "var(--color-green)", opacity: 0.95 },
				{ key: "thinking", label: "Thinking", val: cb.thinking, color: "var(--color-hud-think)", opacity: 1 },
			];
			const used = allRows.reduce((sum, r) => sum + r.val, 0);
			const rows = allRows.filter((r) => r.val > 0);
			const shown = rows.length > 0 ? rows : allRows;
			const hasShare = cb.window > 0;
			const rawPct = hasShare ? Math.max(0, Math.min(100, (used / cb.window) * 100)) : undefined;
			return {
				hasData: true,
				mode: "semantic",
				hasShare,
				...(rawPct !== undefined ? { rawPct } : {}),
				pct: rawPct !== undefined ? Math.round(rawPct) : 0,
				used,
				window: cb.window,
				...(hasShare ? { remaining: Math.max(0, cb.window - used) } : {}),
				rows: shown,
				segments: shown.map((r) => ({
					key: r.key,
					share: used > 0 ? r.val / used : 0,
					color: r.color,
					opacity: r.opacity,
				})),
			};
		}
		if (contextUsage) {
			const used = Math.max(0, contextUsage.tokens);
			const window =
				typeof contextUsage.contextWindow === "number" && Number.isFinite(contextUsage.contextWindow) && contextUsage.contextWindow > 0
					? contextUsage.contextWindow
					: 0;
			const hasShare = window > 0;
			const rawPct = hasShare ? Math.max(0, Math.min(100, (used / window) * 100)) : undefined;
			return {
				hasData: true,
				mode: "summary",
				hasShare,
				...(rawPct !== undefined ? { rawPct } : {}),
				pct: rawPct !== undefined ? Math.round(rawPct) : 0,
				used,
				window,
				...(hasShare ? { remaining: Math.max(0, window - used) } : {}),
				rows: [{ key: "active", label: "Active context", val: used, color: "var(--color-muted)", opacity: 0.8 }],
				segments: [{ key: "active", share: 1, color: "var(--color-muted)", opacity: 0.8 }],
			};
		}
		return {
			hasData: false,
			mode: "summary",
			hasShare: false,
			pct: 0,
			used: 0,
			window: 0,
			rows: [],
			segments: [],
		};
	}, [contextUsage, telemetry?.contextBreakdown]);

	const usageStats = useMemo<HudUsageStats | null>(() => {
		const u = telemetry?.usage;
		if (!u) return null;
		const inputTok = u.input;
		const cwTok = u.cacheWrite;
		const totalTok = u.totalTokens > 0 ? u.totalTokens : inputTok + cwTok + u.cacheRead + u.thinking + u.output;
		const promptTotal = inputTok + cwTok + u.cacheRead;
		const cacheHitPct = promptTotal > 0 ? Math.round((u.cacheRead / promptTotal) * 100) : undefined;
		const tokenRows = [
			{ label: "Cached Read", val: u.cacheRead, color: "var(--color-green)" },
			{ label: "Cached Write", val: cwTok, color: "var(--color-yellow)" },
			{ label: "Input", val: inputTok, color: "var(--color-blue)" },
			{ label: "Thinking", val: u.thinking, color: "var(--color-hud-think)" },
			{ label: "Output", val: u.output, color: "var(--color-ink)" },
		].filter((row) => row.val > 0);
		const reported = u.costBreakdown;
		const reportedTotal = typeof u.costUsd === "number" && Number.isFinite(u.costUsd) && u.costUsd > 0 ? u.costUsd : undefined;
		const breakdownTotal =
			typeof reported?.total === "number" && Number.isFinite(reported.total) && reported.total > 0 ? reported.total : undefined;
		const totalCost = reportedTotal ?? breakdownTotal;
		const costRows =
			totalCost === undefined
				? []
				: [
						{ label: "Output", cost: reported?.output ?? 0, color: "var(--color-ink)" },
						{ label: "Input", cost: reported?.input ?? 0, color: "var(--color-blue)" },
						{ label: "Cached Write", cost: reported?.cacheWrite ?? 0, color: "var(--color-yellow)" },
						{ label: "Cached Read", cost: reported?.cacheRead ?? 0, color: "var(--color-green)" },
					].filter((row) => row.cost > 0);
		const cacheSaved =
			typeof u.cacheSavedUsd === "number" && Number.isFinite(u.cacheSavedUsd) && u.cacheSavedUsd > 0 ? u.cacheSavedUsd : undefined;
		return {
			scope: u.scope ?? "session",
			totalTok,
			...(cacheHitPct !== undefined ? { cacheHitPct } : {}),
			tokenRows,
			...(totalCost !== undefined ? { totalCost } : {}),
			costRows,
			...(cacheSaved !== undefined ? { cacheSaved } : {}),
		};
	}, [telemetry?.usage]);

	const toolStats = telemetry?.toolStats;
	const toolCalls = toolStats?.totalCalls ?? 0;
	const toolDurationMs = toolStats?.totalDurationMs ?? 0;
	const toolDurationLabel = toolDurationMs > 0 ? fmtDurationMs(toolDurationMs) : undefined;
	const toolErrors = toolStats?.errorCount ?? 0;
	const showToolCount = toolStats !== undefined && toolCalls > 0;
	const showToolDuration = toolStats !== undefined && toolDurationLabel !== undefined && toolDurationLabel !== "0ms";
	const showToolErrors = toolStats !== undefined && toolErrors > 0;
	const showTools = showToolCount || showToolDuration || showToolErrors;
	const hasTurnWall = (telemetry?.turns ?? []).some((t) => t.ttftMs + t.thinkingMs + t.outputMs + t.toolMs > 0);
	const hasToolsPanel =
		showTools || (toolStats?.byTool?.length ?? 0) > 0 || (toolStats?.hotspots?.length ?? 0) > 0 || hasTurnWall;
	const showToolsTrigger = hasToolsPanel;

	const turns = telemetry?.turns ?? [];
	const hasTurns = turns.length > 0;
	const showTps = liveTps !== undefined;
	const showTtft = liveTtft !== undefined;
	const showSpeed = showTps || showTtft;
	const showSpeedCurve = showTps && spark.hasData;
	const speedPanelAvailable = hasTurns;
	const showSpeedTrigger = showSpeed || speedPanelAvailable;
	const contextHasData =
		contextMap.hasData && (contextMap.used > 0 || (contextMap.hasShare && (contextMap.rawPct ?? 0) > 0));
	const showContext = contextHasData || compacting;
	const hasTokens = usageStats !== null && usageStats.totalTok > 0;
	const hasCost = usageStats !== null && usageStats.totalCost !== undefined && usageStats.totalCost > 0;
	const hasRight = showToolsTrigger || hasTokens || hasCost;

	const panelAvailability: Readonly<Record<Exclude<HudStripPopover, null>, boolean>> = {
		waterfall: speedPanelAvailable,
		context: showContext,
		tools: hasToolsPanel,
		tokens: hasTokens,
		cost: hasCost,
	};
	const availablePanels = HUD_PANEL_ORDER.filter((panel) => panelAvailability[panel]);
	const hasStripContent = showSpeedTrigger || showContext || hasRight;
	if (variant === "ring" ? availablePanels.length === 0 : !hasStripContent) return null;

	const circumferenceForRing = 2 * Math.PI * 5;
	const rawPct = contextMap.rawPct;
	const pctLabel =
		contextHasData && contextMap.hasShare && rawPct !== undefined
			? contextMap.pct === 0 && contextMap.used > 0
				? "<1%"
				: `${contextMap.pct}%`
			: undefined;
	const contextReading = contextHasData
		? pctLabel
			? `Context ${pctLabel} used`
			: `Context ${fmtTok(contextMap.used)} tokens`
		: "Context usage details";
	const severityBarColor = (rawPct ?? 0) >= 90 ? "var(--color-red)" : (rawPct ?? 0) >= 75 ? "var(--color-yellow)" : undefined;
	const barSegments: readonly HudContextSegment[] = severityBarColor
		? [{ key: "severity", share: 1, color: severityBarColor, opacity: 1 }]
		: contextMap.segments;
	const tpsSpare = showTps ? Math.max(0, 3 - String(liveTps).length) : 0;
	const toolCountSpare = showToolCount ? Math.max(0, 3 - String(toolCalls).length) : 0;
	const toolDurationSpare = showToolDuration ? Math.max(0, 5 - toolDurationLabel.length) : 0;
	const totalTokLabel = hasTokens ? fmtTok(usageStats!.totalTok) : undefined;
	const costLabel = hasCost ? fmtCost(usageStats!.totalCost!) : undefined;
	const scopeWord = usageStats?.scope === "conversation" ? "conversation" : "session";
	const ringDefaultPanel: Exclude<HudStripPopover, null> = panelAvailability.context ? "context" : availablePanels[0]!;
	const ttftHiddenClass = showTps ? "@max-[620px]:hidden" : "";

	const speedReadingParts = [
		showTps ? `${liveTps} tok/s` : undefined,
		showTtft ? `TTFT ${liveTtft}` : undefined,
	].filter((part): part is string => part !== undefined);
	const speedAriaLabel = speedPanelAvailable
		? `Inspect live turn waterfall${speedReadingParts.length > 0 ? ` — ${speedReadingParts.join(", ")}` : ""}`
		: speedReadingParts.join(", ");
	const toolReadingParts = [
		showToolCount ? `${toolCalls} ${toolCalls === 1 ? "call" : "calls"}` : undefined,
		showToolDuration ? toolDurationLabel : undefined,
		showToolErrors ? `${toolErrors} ${toolErrors === 1 ? "error" : "errors"}` : undefined,
	].filter((part): part is string => part !== undefined);
	const toolsAriaLabel = `Inspect tool call count and execution latency${toolReadingParts.length > 0 ? ` — ${toolReadingParts.join(", ")}` : ""}`;
	const tokensAriaLabel = `Inspect ${scopeWord} token breakdown${totalTokLabel ? ` — ${totalTokLabel} tokens` : ""}`;
	const costAriaLabel = `Inspect ${scopeWord} cost breakdown${costLabel ? ` — ${costLabel}` : ""}`;
	const contextAriaLabel = compacting ? "Compacting context…" : `${contextReading} — hover or click for context breakdown`;
	const ringAriaLabel = compacting ? "Compacting context…" : `${contextReading} — click for usage details`;
	const ringTip = compacting ? "Compacting context…" : contextReading;

	const triggerProps = (panel: Exclude<HudStripPopover, null>, ariaLabel: string, extraClass?: string) => {
		const open = activePanel === panel;
		return {
			type: "button" as const,
			onMouseEnter: () => handleTriggerEnter(panel),
			onMouseLeave: handleTriggerLeave,
			onClick: () => handleTriggerClick(panel),
			"aria-haspopup": "dialog" as const,
			"aria-label": ariaLabel,
			"aria-expanded": open,
			className: cn(HUD_TRIGGER_BASE, extraClass, open && "bg-hover text-ink"),
		};
	};

	const rightBtnClass = "gap-0 font-mono text-meta text-muted tnum";

	const speedContent = (
		<>
			{(showSpeedCurve || showTps) && (
				<span className="inline-flex items-center gap-1.5">
					{showSpeedCurve && (
						<svg width="34" height="12" viewBox="0 0 44 14" aria-hidden="true" className="shrink-0 overflow-visible">
							<line x1="0" y1="12.5" x2="44" y2="12.5" stroke="var(--color-line)" strokeWidth={1} />
							<polyline
								fill="none"
								stroke="var(--color-muted)"
								strokeOpacity={0.8}
								strokeWidth={1.3}
								strokeLinecap="round"
								strokeLinejoin="round"
								points={spark.points}
							/>
							<circle
								cx={spark.lastX}
								cy={spark.lastY}
								r={1.85}
								fill={running ? "var(--color-blue-glyph)" : "var(--color-subtle)"}
								opacity={0.92}
							/>
						</svg>
					)}
					{showTps && (
						<span className="inline-flex items-baseline gap-1 font-mono text-meta tnum">
							<span
								className="font-medium text-muted transition-colors group-hover/hud:text-ink tnum"
								data-hud-tps=""
							>
								{liveTps}
							</span>
							<span className="text-subtle">tok/s</span>
						</span>
					)}
				</span>
			)}
			{tpsSpare > 0 && (
				<span
					aria-hidden="true"
					className="inline-block shrink-0 font-mono"
					style={{ width: `${tpsSpare}ch` }}
					data-hud-spare="tps"
				/>
			)}
			{showTtft && (
				<span
					className={cn(
						"inline-flex items-baseline gap-1 font-mono text-meta text-subtle tnum",
						ttftHiddenClass,
						(showSpeedCurve || showTps) && "ml-1.5",
					)}
					data-hud-ttft=""
				>
					<span>TTFT</span>
					<span className="inline-block min-w-[5ch] text-left text-muted">{liveTtft}</span>
				</span>
			)}
		</>
	);

	const contextPanelBody = (
		<HudContextPanel
			contextMap={contextMap}
			barSegments={barSegments}
			{...(pctLabel ? { pctLabel } : {})}
			compacting={compacting}
			{...(onCompact ? { onCompact } : {})}
			disabled={disabled}
			{...(onSelectContextCategory ? { onSelectContextCategory } : {})}
			onClose={closePopover}
		/>
	);
	const tokensPanelBody = hasTokens && usageStats ? <HudTokensPanel usageStats={usageStats} /> : null;
	const costPanelBody = hasCost && usageStats ? <HudCostPanel usageStats={usageStats} /> : null;
	const toolsPanelBody = <ToolStatsPopover toolStats={telemetry?.toolStats} turns={telemetry?.turns} onSelectHotspot={onSelectHotspot} onClose={closePopover} />;
	const speedPanelBody = <WaterfallPopover turns={telemetry?.turns} onClose={closePopover} />;

	const ringSwitcher =
		variant === "ring" ? (
			<HudRingPanelSwitcher
				activePanel={activePanel}
				panels={availablePanels}
				onSelect={(panel) => {
					pinnedRef.current = true;
					setActivePanel(panel);
				}}
				onShowStrip={onToggleUsage ? toggleUsage : undefined}
			/>
		) : null;

	const ringPanel =
		activePanel === "waterfall"
			? speedPanelBody
			: activePanel === "tools"
				? toolsPanelBody
				: activePanel === "context"
					? contextPanelBody
					: activePanel === "tokens"
						? tokensPanelBody
						: activePanel === "cost"
							? costPanelBody
							: null;
	const ringMeta = activePanel ? RING_PANEL_META[activePanel] : RING_PANEL_META.context;

	return (
		<div
			ref={wrapRef}
			data-hud-bezel=""
			data-hud-telemetry-wrap=""
			data-hud-variant={variant}
			className={cn(
				"group/hud relative font-sans text-meta text-muted select-none",
				variant === "ring" ? "flex h-7 items-center" : "@container w-full",
				className,
			)}
		>
			{variant !== "ring" ? (
				<div
					className="flex h-7 min-w-0 flex-nowrap items-center justify-between gap-1 whitespace-nowrap"
					style={{ paddingLeft: Math.max(0, contentInset - 6), paddingRight: Math.max(0, contentInset - 5) }}
				>
					{showSpeedTrigger &&
						(speedPanelAvailable ? (
							<Button
								variant="ghost"
								size="xs"
								ref={wfTriggerRef}
								{...triggerProps("waterfall", speedAriaLabel, "min-w-0 gap-0")}
								data-hud-wf-trigger=""
								data-hud-speed-meter=""
							>
								{showSpeed ? speedContent : <Gauge {...uiIcon(14)} className="shrink-0" />}
							</Button>
						) : (
							<span
								className="inline-flex h-6 shrink-0 items-center gap-0 px-1.5 font-mono text-meta text-muted tnum"
								data-hud-speed-meter=""
							>
								{speedContent}
							</span>
						))}

					{showContext && (
						<Button
							variant="ghost"
							size="xs"
							ref={contextTriggerRef}
							{...triggerProps(
								"context",
								contextAriaLabel,
								cn("min-w-0 flex-1 justify-start gap-0", contextHasData ? severityTextTone(rawPct ?? 0) : "text-muted"),
							)}
							aria-busy={compacting || undefined}
							data-hud-telemetry-trigger=""
							data-hud-context-map=""
							data-hud-compacting={compacting ? "true" : undefined}
						>
							{compacting ? (
								<>
									<WorkingRing size={14} />
									<span className="text-meta text-muted">Compacting…</span>
								</>
							) : (
								<>
									<HudContextBar
										share={contextMap.hasShare ? rawPct : undefined}
										segments={barSegments}
										className="h-[4px] max-w-[112px] min-w-[44px] flex-1 bg-line/70 @[560px]:max-w-[144px]"
										barAttrs={{ "data-hud-ctx-bar": "" }}
									/>
									{contextHasData && pctLabel && (
										<span
											className={cn(
												"ml-1.5 inline-block w-[4ch] text-left font-mono text-meta tnum",
												(rawPct ?? 0) >= 75 && "font-medium",
											)}
											data-hud-ctx-pct=""
										>
											{pctLabel}
										</span>
									)}
									{contextHasData && !pctLabel && (
										<span className="ml-1.5 font-mono text-meta tnum" data-hud-ctx-total="">
											{fmtTok(contextMap.used)}
										</span>
									)}
								</>
							)}
						</Button>
					)}

					{hasRight && (
						<div className="flex shrink-0 items-center gap-1">
							{showToolsTrigger && (
								<Button
									variant="ghost"
									size="xs"
									ref={toolsTriggerRef}
									{...triggerProps("tools", toolsAriaLabel, rightBtnClass)}
									data-hud-tools-trigger=""
								>
									<WrenchToolIcon size={14} />
									{showToolCount && (
										<span
											className="ml-1 inline-block font-medium text-muted transition-colors group-hover/hud:text-ink tnum"
											data-hud-tool-count=""
										>
											{toolCalls}
										</span>
									)}
									{showToolDuration && (
										<span
											className={cn("text-subtle tnum @max-[560px]:hidden", showToolCount ? "ml-1.5" : "ml-1")}
											data-hud-tool-duration=""
										>
											{toolDurationLabel}
										</span>
									)}
									{showToolErrors && (
										<span
											className={cn(
												"text-red @max-[620px]:hidden",
												showToolCount || showToolDuration ? "ml-1.5" : "ml-1",
											)}
											data-hud-tool-errors=""
										>
											{toolErrors} err
										</span>
									)}
									{toolCountSpare > 0 && (
										<span
											aria-hidden="true"
											className="inline-block shrink-0 font-mono"
											style={{ width: `${toolCountSpare}ch` }}
											data-hud-spare="tools-count"
										/>
									)}
									{showToolDuration && toolDurationSpare > 0 && (
										<span
											aria-hidden="true"
											className="inline-block shrink-0 font-mono @max-[560px]:hidden"
											style={{ width: `${toolDurationSpare}ch` }}
											data-hud-spare="tools-duration"
										/>
									)}
								</Button>
							)}

							{hasTokens && (
								<Button
									variant="ghost"
									size="xs"
									ref={tokensTriggerRef}
									{...triggerProps("tokens", tokensAriaLabel, rightBtnClass)}
									data-hud-tokens-trigger=""
								>
									<CubeTokensIcon size={14} />
									<span
										className="ml-1 inline-block min-w-[6ch] text-left font-medium text-muted transition-colors group-hover/hud:text-ink tnum"
										data-hud-total-tokens=""
									>
										{totalTokLabel}
									</span>
								</Button>
							)}

							{hasCost && (
								<Button
									variant="ghost"
									size="xs"
									ref={costTriggerRef}
									{...triggerProps("cost", costAriaLabel, rightBtnClass)}
									data-hud-cost-trigger=""
								>
									<ReceiptCostIcon size={14} />
									<span
										className="ml-1 inline-block min-w-[7ch] text-left font-medium text-muted transition-colors group-hover/hud:text-ink tnum"
										data-hud-cost=""
									>
										{costLabel}
									</span>
								</Button>
							)}
						</div>
					)}

					{onToggleUsage && (
						<IconButton
							label="Collapse usage strip"
							size="icon-xs"
							onClick={toggleUsage}
							{...tip("Collapse usage strip", "usage.toggle")}
							data-hud-collapse=""
							className="shrink-0 text-muted hover:bg-hover hover:text-ink"
						>
							<PanelTopClose {...uiIcon(14)} />
						</IconButton>
					)}
				</div>
			) : (
				<Button
					variant="ghost"
					size="xs"
					ref={contextTriggerRef}
					{...triggerProps(
						ringDefaultPanel,
						ringAriaLabel,
						cn("gap-1.5", contextHasData ? severityTextTone(rawPct ?? 0) : "text-muted"),
					)}
					aria-expanded={activePanel !== null}
					{...tip(ringTip)}
					aria-busy={compacting || undefined}
					data-hud-telemetry-trigger=""
					data-hud-context-ring=""
					data-hud-compacting={compacting ? "true" : undefined}
				>
					{compacting ? (
						<WorkingRing size={14} />
					) : (
						<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="shrink-0 -rotate-90">
							<circle cx="7" cy="7" r={5} fill="none" stroke="currentColor" strokeOpacity={0.65} strokeWidth={1.6} />
							<circle
								cx="7"
								cy="7"
								r={5}
								fill="none"
								stroke="currentColor"
								strokeWidth={1.6}
								strokeLinecap="round"
								strokeDasharray={circumferenceForRing}
								strokeDashoffset={circumferenceForRing * (1 - (rawPct ?? 0) / 100)}
							/>
						</svg>
					)}
					{contextHasData && pctLabel && (
						<span
							className={cn(
								"w-[4ch] font-mono text-meta tnum @max-[320px]:hidden",
								(rawPct ?? 0) >= 75 && "font-medium",
							)}
							data-hud-ctx-pct=""
						>
							{pctLabel}
						</span>
					)}
				</Button>
			)}

			{variant === "ring" ? (
				<HudPopoverCard
					open={activePanel !== null}
					anchor={contextTriggerRef}
					align="end"
					widthClass={ringMeta.widthClass}
					ariaLabel={ringMeta.ariaLabel}
					dialogAttrs={{ ...ringMeta.dialogAttrs, "data-hud-usage-popover": "" }}
					wrapRef={wrapRef}
					onDismiss={closePopover}
					onMouseEnter={handlePopoverEnter}
					onMouseLeave={handlePopoverLeave}
					initialFocus={(openType) => openType === "keyboard"}
					finalFocus={(closeType) => closeType === "keyboard"}
				>
					{ringSwitcher}
					{ringPanel}
				</HudPopoverCard>
			) : (
				<>
					{panelAvailability.waterfall && (
						<HudPopoverCard
							open={activePanel === "waterfall"}
							anchor={wfTriggerRef}
							align="start"
							widthClass="w-[min(420px,calc(100vw-24px))]"
							ariaLabel="Live Turn Waterfall"
							dialogAttrs={{ "data-hud-waterfall-popover": "" }}
							wrapRef={wrapRef}
							onDismiss={() => dismissPanel("waterfall")}
							onMouseEnter={handlePopoverEnter}
							onMouseLeave={handlePopoverLeave}
						>
							{speedPanelBody}
						</HudPopoverCard>
					)}

					{panelAvailability.context && (
						<HudPopoverCard
							open={activePanel === "context"}
							anchor={contextTriggerRef}
							align="center"
							widthClass="w-[308px]"
							ariaLabel="Context window breakdown"
							dialogAttrs={{ "data-hud-telemetry-popover": "", "data-hud-context-popover": "" }}
							wrapRef={wrapRef}
							onDismiss={() => dismissPanel("context")}
							onMouseEnter={handlePopoverEnter}
							onMouseLeave={handlePopoverLeave}
						>
							{contextPanelBody}
						</HudPopoverCard>
					)}

					{panelAvailability.tools && (
						<HudPopoverCard
							open={activePanel === "tools"}
							anchor={toolsTriggerRef}
							align="end"
							widthClass="w-[min(368px,calc(100vw-24px))]"
							ariaLabel="Tool Execution and Latency"
							dialogAttrs={{ "data-hud-tools-popover": "" }}
							wrapRef={wrapRef}
							onDismiss={() => dismissPanel("tools")}
							onMouseEnter={handlePopoverEnter}
							onMouseLeave={handlePopoverLeave}
						>
							{toolsPanelBody}
						</HudPopoverCard>
					)}

					{panelAvailability.tokens && (
						<HudPopoverCard
							open={activePanel === "tokens"}
							anchor={tokensTriggerRef}
							align="end"
							widthClass="w-[308px]"
							ariaLabel="Session token breakdown"
							dialogAttrs={{ "data-hud-token-popover": "", "data-hud-token-breakdown": "" }}
							wrapRef={wrapRef}
							onDismiss={() => dismissPanel("tokens")}
							onMouseEnter={handlePopoverEnter}
							onMouseLeave={handlePopoverLeave}
						>
							{tokensPanelBody}
						</HudPopoverCard>
					)}

					{panelAvailability.cost && (
						<HudPopoverCard
							open={activePanel === "cost"}
							anchor={costTriggerRef}
							align="end"
							widthClass="w-[308px]"
							ariaLabel="Session cost breakdown"
							dialogAttrs={{ "data-hud-cost-popover": "", "data-hud-cost-breakdown": "" }}
							wrapRef={wrapRef}
							onDismiss={() => dismissPanel("cost")}
							onMouseEnter={handlePopoverEnter}
							onMouseLeave={handlePopoverLeave}
						>
							{costPanelBody}
						</HudPopoverCard>
					)}
				</>
			)}
		</div>
	);
}
