import { ChevronRight } from "lucide-react";
import {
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
import { Button, cn, Pressable } from "../../../components/ui";
import { Popover, PopoverContent } from "../../../components/ui/popover";
import { Tabs, TabsList, TabsTab } from "../../../components/ui/tabs";
import { type AgentStreamTarget, useOptionalTargetAgentStream } from "../AgentStreamContext";
import type { HarnessContextUsage } from "../ComposerDock";
import { formatContextWindow } from "../modelPreferences";
import { WorkingRing } from "../status";
import { useHoverTimers } from "../threadCanvasHooks";
import { type ModelCatalogEntry, modelMetrics } from "./modelCatalogClient";
import { CompactCompressIcon, CubeTokensIcon, ReceiptCostIcon, ServiceTierIcon, WrenchToolIcon } from "./modelIcons";
import { ToolStatsPopover } from "./ToolStatsPopover";
import {
	type AgentContextCategory,
	type AgentTelemetrySnapshot,
	type ChartEffort,
	fmtCost,
	fmtDurationMs,
	fmtTok,
	type ServiceTier,
	TIER_META,
} from "./types";
import { WaterfallPopover } from "./WaterfallPopover";

export type HudStripPopover = "waterfall" | "context" | "tools" | "tokens" | "cost" | null;

export const HUD_STRIP_HOVER_OPEN_DELAY_MS = 90;
export const HUD_STRIP_UPWARD_GRACE_MS = 280;
export const HUD_STRIP_LEAVE_CLOSE_DELAY_MS = 160;

export interface ContextTelemetryTriggerProps {
	telemetry?: AgentTelemetrySnapshot;
	contextUsage?: HarnessContextUsage;
	streamTarget?: AgentStreamTarget | null;
	onCompact?: () => void;
	compacting?: boolean;
	activeCatalogModel?: ModelCatalogEntry;
	serviceTier?: ServiceTier;
	chartEffort?: ChartEffort;
	running?: boolean;
	disabled?: boolean;
	activePopover?: HudStripPopover;
	onActivePopoverChange?: (next: HudStripPopover) => void;
	suppressHover?: boolean;
	onSelectHotspot?: (callId: string) => void;
	onSelectContextCategory?: (category: AgentContextCategory) => void;
	/** Compact ring placement (standalone control row): no top bar; the ring opens the detail popovers. */
	variant?: "strip" | "ring";
}

const HUD_TRIGGER_BASE =
	"inline-flex h-6 shrink-0 items-center rounded-xs px-1.5 transition-colors duration-[120ms] outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-blue-glyph";

const severityTextTone = (pct: number) => (pct >= 90 ? "text-red" : pct >= 75 ? "text-yellow" : "text-muted");
const severityBadgeTone = (pct: number) =>
	pct >= 90 ? "bg-red-soft text-red" : pct >= 75 ? "bg-yellow-soft text-yellow" : "bg-soft text-muted";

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
	paddingClass?: string;
	ariaLabel: string;
	dialogAttrs: Record<string, string>;
	wrapRef: RefObject<HTMLDivElement | null>;
	onDismiss: () => void;
	onMouseEnter: () => void;
	onMouseLeave: (event: ReactMouseEvent<HTMLDivElement>) => void;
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
				initialFocus={false}
				finalFocus={false}
				aria-label={props.ariaLabel}
				data-open={props.open ? "true" : "false"}
				{...props.dialogAttrs}
				onMouseDown={(e) => e.nativeEvent.stopPropagation()}
				onMouseEnter={props.onMouseEnter}
				onMouseLeave={props.onMouseLeave}
				className={cn(
					"surface-popover max-w-[calc(100vw-24px)] rounded-md border border-menu-line bg-float font-sans text-meta text-ink shadow-[var(--shadow-popover,var(--shadow-float))]",
					props.paddingClass ?? "p-3.5",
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
	onSelect,
}: {
	activePanel: HudStripPopover;
	onSelect: (panel: Exclude<HudStripPopover, null>) => void;
}) {
	return (
		<Tabs
			value={activePanel}
			onValueChange={(value) => {
				if (typeof value === "string") onSelect(value as Exclude<HudStripPopover, null>);
			}}
			className="mb-2.5 border-b border-line pb-2"
		>
			<TabsList variant="bare" activateOnFocus aria-label="Usage details" data-hud-ring-switcher="" className="gap-0.5">
				{(
					[
						["waterfall", "Speed"],
						["tools", "Tools"],
						["tokens", "Tokens"],
						["cost", "Cost"],
						["context", "Context"],
					] as const
				).map(([panel, label]) => (
					<TabsTab
						key={panel}
						value={panel}
						data-hud-ring-panel={panel}
						className={cn(
							"inline-flex h-6 items-center rounded-xs px-2 text-meta font-medium transition-colors",
							activePanel === panel ? "bg-soft text-ink" : "text-subtle hover:bg-hover hover:text-ink",
						)}
					>
						{label}
					</TabsTab>
				))}
			</TabsList>
		</Tabs>
	);
}

function HudBreakdownRow(props: {
	color: string;
	opacity?: number;
	label: string;
	right: ReactNode;
	rowKey?: string;
	onClick?: () => void;
}) {
	if (props.onClick) {
		return (
			<Pressable
				onClick={props.onClick}
				aria-label={`Inspect ${props.label} details`}
				{...(props.rowKey ? { "data-hud-ctx-row": props.rowKey } : {})}
				className="group/row -mx-1.5 flex w-[calc(100%+12px)] items-center justify-between rounded-xs px-1.5 py-1 text-left transition-colors duration-[120ms] hover:bg-hover"
			>
				<span className="inline-flex min-w-0 items-center gap-2 text-muted transition-colors group-hover/row:text-ink">
					<span
						className="inline-block h-2.5 w-[2.5px] shrink-0 rounded-full"
						style={{ background: props.color, ...(props.opacity !== undefined ? { opacity: props.opacity } : {}) }}
					/>
					<span className="truncate">{props.label}</span>
				</span>
				<span className="inline-flex shrink-0 items-center gap-1">
					{props.right}
					<ChevronRight
						{...uiIcon(14)}
						className="text-subtle opacity-0 transition-opacity duration-[120ms] group-hover/row:opacity-100 group-focus-visible/row:opacity-100"
					/>
				</span>
			</Pressable>
		);
	}
	return (
		<div className="flex items-center justify-between py-0.5" {...(props.rowKey ? { "data-hud-ctx-row": props.rowKey } : {})}>
			<span className="inline-flex items-center gap-2 text-muted">
				<span
					className="inline-block h-2.5 w-[2.5px] rounded-full"
					style={{ background: props.color, ...(props.opacity !== undefined ? { opacity: props.opacity } : {}) }}
				/>
				<span>{props.label}</span>
			</span>
			{props.right}
		</div>
	);
}

function HudProportionalBar({
	items,
	total,
	className,
}: {
	items: readonly { key: string; val: number; color: string }[];
	total: number;
	className?: string;
}) {
	return (
		<div className={cn("mt-2.5 flex h-[6px] w-full gap-px overflow-hidden rounded-full bg-soft", className)}>
			{items.map((row) =>
				row.val > 0 && total > 0 ? (
					<div
						key={row.key}
						className="h-full min-w-[2px]"
						style={{ width: `${((row.val / total) * 100).toFixed(2)}%`, background: row.color }}
					/>
				) : null,
			)}
		</div>
	);
}

function HudEmptyNotice({ text, centered = true }: { text: string; centered?: boolean }) {
	return <div className={cn("mt-2.5 rounded-sm bg-soft px-2.5 py-2 text-meta text-subtle", centered && "text-center")}>{text}</div>;
}

/** Integrated top telemetry status strip inside `.surface-composer` with five mutually-exclusive popovers. */
export function ContextTelemetryTrigger({
	telemetry: propTelemetry,
	contextUsage: propContextUsage,
	streamTarget,
	onCompact,
	compacting = false,
	activeCatalogModel,
	serviceTier = "standard",
	chartEffort = "high",
	running = false,
	disabled = false,
	activePopover: controlledActivePopover,
	onActivePopoverChange,
	suppressHover = false,
	onSelectHotspot,
	onSelectContextCategory,
	variant = "strip",
}: ContextTelemetryTriggerProps) {
	const stream = useOptionalTargetAgentStream(true, streamTarget);
	const telemetry = stream?.telemetry ?? propTelemetry;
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
	const liveTps =
		typeof telemetry?.tokensPerSec === "number" && Number.isFinite(telemetry.tokensPerSec) ? Math.round(telemetry.tokensPerSec) : undefined;
	const liveTtft = typeof telemetry?.ttftMs === "number" && Number.isFinite(telemetry.ttftMs) ? fmtDurationMs(telemetry.ttftMs) : undefined;

	const contextMap = useMemo(() => {
		const cb = telemetry?.contextBreakdown;
		if (cb && cb.window > 0) {
			const allRows = [
				{ key: "systemPrompt", label: "System prompt", val: cb.systemPrompt, color: "var(--color-subtle)", opacity: 0.7 },
				{ key: "toolDefinitions", label: "Tool definitions", val: cb.toolDefinitions, color: "var(--color-yellow)", opacity: 0.95 },
				{ key: "userMessages", label: "User", val: cb.userMessages, color: "var(--color-blue)", opacity: 1 },
				{ key: "assistantText", label: "Assistant", val: cb.assistantText, color: "var(--color-ink)", opacity: 1 },
				{ key: "toolCalls", label: "Tool calls", val: cb.toolCalls, color: "var(--color-hud-agent)", opacity: 0.95 },
				{ key: "toolResults", label: "Tool results", val: cb.toolResults, color: "var(--color-green)", opacity: 0.95 },
				{ key: "thinking", label: "Thinking", val: cb.thinking, color: "var(--color-hud-think)", opacity: 1 },
			];
			const used = allRows.reduce((sum, r) => sum + r.val, 0);
			const rows = allRows.filter((r) => r.val > 0);
			const denom = Math.max(cb.window, used);
			return {
				hasData: true,
				mode: "semantic" as const,
				pct: Math.max(0, Math.min(100, Math.round((used / cb.window) * 100))),
				used,
				window: cb.window,
				remaining: Math.max(0, cb.window - used),
				rows: rows.length > 0 ? rows : allRows,
				segments: allRows
					.map((r) => ({ key: r.key, width: r.val > 0 ? Math.max(1.5, (r.val / denom) * 100) : 0, color: r.color, opacity: r.opacity }))
					.filter((s) => s.width > 0),
			};
		}
		if (contextUsage) {
			const pct = Math.max(0, Math.min(100, Math.round(contextUsage.percent)));
			const used = Math.max(0, contextUsage.tokens);
			const window = Math.max(1, contextUsage.contextWindow);
			return {
				hasData: true,
				mode: "summary" as const,
				pct,
				used,
				window,
				remaining: Math.max(0, window - used),
				rows: [{ key: "active", label: "Active Context", val: used, color: "var(--color-blue)", opacity: 0.85 }],
				segments: pct > 0 ? [{ key: "active", width: pct, color: "var(--color-blue)", opacity: 0.85 }] : [],
			};
		}
		return {
			hasData: false,
			mode: "summary" as const,
			pct: 0,
			used: 0,
			window: 0,
			remaining: 0,
			rows: [] as Array<{ key: string; label: string; val: number; color: string; opacity: number }>,
			segments: [] as Array<{ key: string; width: number; color: string; opacity: number }>,
		};
	}, [contextUsage, telemetry?.contextBreakdown]);

	const usageStats = useMemo(() => {
		const u = telemetry?.usage;
		if (!u) return null;
		const pm = activeCatalogModel ? modelMetrics(activeCatalogModel, serviceTier, chartEffort) : undefined;
		const hasCW = pm ? pm.priceCacheWrite != null : u.cacheWrite > 0;
		const inputTok = hasCW ? u.input : u.input + u.cacheWrite;
		const cwTok = hasCW ? u.cacheWrite : 0;
		const totalTok = u.totalTokens > 0 ? u.totalTokens : inputTok + cwTok + u.cacheRead + u.thinking + u.output;
		const promptTotal = inputTok + cwTok + u.cacheRead;
		const cacheHitPct = promptTotal > 0 ? Math.round((u.cacheRead / promptTotal) * 100) : 0;
		const tokenRows = [
			{ label: "Cached Read", val: u.cacheRead, color: "var(--color-green)" },
			...(hasCW ? [{ label: "Cached Write", val: cwTok, color: "var(--color-yellow)" }] : []),
			{ label: "Input", val: inputTok, color: "var(--color-blue)" },
			{ label: "Thinking", val: u.thinking, color: "var(--color-hud-think)" },
			{ label: "Output", val: u.output, color: "var(--color-ink)" },
		];
		const rawCosts = pm
			? [
					{ label: "Thinking", cost: (u.thinking / 1e6) * pm.priceOut, color: "var(--color-hud-think)" },
					{ label: "Output", cost: (u.output / 1e6) * pm.priceOut, color: "var(--color-ink)" },
					{ label: "Input", cost: (inputTok / 1e6) * pm.priceIn, color: "var(--color-blue)" },
					...(hasCW
						? [
								{
									label: "Cached Write",
									cost: pm.priceCacheWrite != null ? (cwTok / 1e6) * pm.priceCacheWrite : 0,
									color: "var(--color-yellow)",
								},
							]
						: []),
					{ label: "Cached Read", cost: (u.cacheRead / 1e6) * pm.priceCacheRead, color: "var(--color-green)" },
				]
			: [
					{ label: "Thinking", cost: 0, color: "var(--color-hud-think)" },
					{ label: "Output", cost: 0, color: "var(--color-ink)" },
					{ label: "Input", cost: 0, color: "var(--color-blue)" },
					...(hasCW ? [{ label: "Cached Write", cost: 0, color: "var(--color-yellow)" }] : []),
					{ label: "Cached Read", cost: 0, color: "var(--color-green)" },
				];
		const estimatedTotal = rawCosts.reduce((s, r) => s + r.cost, 0);
		const totalCost = typeof u.costUsd === "number" && Number.isFinite(u.costUsd) ? u.costUsd : pm ? estimatedTotal : undefined;
		const scale =
			totalCost !== undefined && estimatedTotal > 0 && Math.abs(totalCost - estimatedTotal) > 1e-6 ? totalCost / estimatedTotal : 1;
		const cacheSaved = u.cacheSavedUsd ?? (pm ? (u.cacheRead / 1e6) * Math.max(0, pm.priceIn - pm.priceCacheRead) : 0);
		return {
			totalTok,
			cacheHitPct,
			tokenRows,
			totalCost,
			costRows: totalCost !== undefined ? rawCosts.map((r) => ({ ...r, cost: r.cost * scale })) : [],
			cacheSaved,
			resolvedTier: (pm ? pm.tier : serviceTier) as ServiceTier,
		};
	}, [telemetry?.usage, activeCatalogModel, serviceTier, chartEffort]);

	if (!contextMap.hasData && !telemetry && !onCompact) return null;

	const toolStats = telemetry?.toolStats;
	const toolCalls = toolStats?.totalCalls ?? 0;
	const toolDurationMs = toolStats?.totalDurationMs ?? 0;
	const toolErrors = toolStats?.errorCount ?? 0;

	const circumferenceForRing = 2 * Math.PI * 5;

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

	const rightBtnClass = "gap-1 font-mono text-meta text-muted tnum";

	return (
		<div
			ref={wrapRef}
			data-hud-bezel=""
			data-hud-telemetry-wrap=""
			className={cn(
				"group/hud relative flex items-center justify-between gap-2 font-sans text-meta text-muted select-none",
				variant === "ring" ? "h-7" : "h-7 rounded-t-md px-3",
			)}
		>
			{variant !== "ring" ? (
				<>
					<Button
						variant="ghost"
						size="xs"
						ref={wfTriggerRef}
						{...triggerProps("waterfall", "Inspect live turn waterfall", "min-w-0 gap-2")}
						data-hud-wf-trigger=""
						data-hud-speed-meter=""
					>
						<span className="inline-flex items-center gap-1.5">
							<svg width="34" height="12" viewBox="0 0 44 14" aria-hidden="true" className="shrink-0 overflow-visible">
								<line x1="0" y1="12.5" x2="44" y2="12.5" stroke="var(--color-line)" strokeWidth={1} />
								<polyline
									fill="none"
									stroke={spark.hasData ? "var(--color-muted)" : "var(--color-subtle)"}
									strokeOpacity={spark.hasData ? 0.8 : 0.35}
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
									opacity={spark.hasData || running ? 0.92 : 0.4}
								/>
							</svg>
							<span className="font-mono text-meta tnum">
								<span className="font-medium text-muted transition-colors group-hover/hud:text-ink" data-hud-tps="">
									{liveTps ?? "—"}
								</span>{" "}
								<span className="text-subtle">tok/s</span>
							</span>
						</span>
						<span className="hidden font-mono text-meta text-subtle tnum sm:inline" data-hud-ttft="">
							TTFT <span className="text-muted">{liveTtft ?? "—"}</span>
						</span>
					</Button>

					<span className="h-2.5 w-px shrink-0 bg-line" aria-hidden="true" />

					<Button
						variant="ghost"
						size="xs"
						ref={contextTriggerRef}
						{...triggerProps(
							"context",
							compacting
								? "Compacting context…"
								: contextMap.hasData
									? `Context ${contextMap.pct}% used — hover or click for context breakdown`
									: "Inspect context usage details",
							cn("min-w-0 flex-1 justify-center gap-2", contextMap.hasData ? severityTextTone(contextMap.pct) : "text-muted"),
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
								<span className="relative flex h-[4px] w-full max-w-[112px] min-w-[44px] gap-px overflow-hidden rounded-full bg-line/70 xl:max-w-[144px] 2xl:max-w-[172px]">
									{contextMap.segments.map((seg) => (
										<span
											key={seg.key}
											className="h-full min-w-[1.5px] first:rounded-l-full last:rounded-r-full transition-[width] duration-(--dur-meter) ease-(--ease-out-quint) motion-reduce:transition-none"
											style={{ width: `${seg.width.toFixed(1)}%`, background: seg.color, opacity: seg.opacity }}
										/>
									))}
								</span>
								{contextMap.hasData && (
									<span className={cn("shrink-0 font-mono text-meta tnum", contextMap.pct >= 75 && "font-medium")} data-hud-ctx-pct="">
										{contextMap.pct}%
									</span>
								)}
							</>
						)}
					</Button>

					<span className="h-2.5 w-px shrink-0 bg-line" aria-hidden="true" />

					<div className="flex shrink-0 items-center gap-0.5">
						<Button
							variant="ghost"
							size="xs"
							ref={toolsTriggerRef}
							{...triggerProps("tools", "Inspect tool call count and execution latency", rightBtnClass)}
							data-hud-tools-trigger=""
						>
							<WrenchToolIcon size={14} />
							<span className="font-medium text-muted transition-colors group-hover/hud:text-ink" data-hud-tool-count="">
								{toolCalls}
							</span>
							{toolDurationMs > 0 && (
								<span className="hidden text-subtle sm:inline" data-hud-tool-duration="">
									{fmtDurationMs(toolDurationMs)}
								</span>
							)}
							{toolErrors > 0 && (
								<span className="text-red" data-hud-tool-errors="">
									{toolErrors} err
								</span>
							)}
						</Button>

						<Button
							variant="ghost"
							size="xs"
							ref={tokensTriggerRef}
							{...triggerProps("tokens", "Inspect session token breakdown", rightBtnClass)}
							data-hud-tokens-trigger=""
						>
							<CubeTokensIcon size={14} />
							<span className="font-medium text-muted transition-colors group-hover/hud:text-ink" data-hud-total-tokens="">
								{usageStats ? fmtTok(usageStats.totalTok) : "—"}
							</span>
						</Button>

						<Button
							variant="ghost"
							size="xs"
							ref={costTriggerRef}
							{...triggerProps("cost", "Inspect session cost breakdown", rightBtnClass)}
							data-hud-cost-trigger=""
						>
							<ReceiptCostIcon size={14} />
							<span className="font-medium text-muted transition-colors group-hover/hud:text-ink" data-hud-cost="">
								{usageStats?.totalCost !== undefined ? fmtCost(usageStats.totalCost) : "—"}
							</span>
						</Button>
					</div>
				</>
			) : (
				<Button
					variant="ghost"
					size="xs"
					ref={contextTriggerRef}
					{...triggerProps(
						"context",
						compacting
							? "Compacting context…"
							: contextMap.hasData
								? `Context ${contextMap.pct}% used — click for usage details`
								: "Inspect usage details",
						cn("gap-1.5", contextMap.hasData ? severityTextTone(contextMap.pct) : "text-muted"),
					)}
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
								strokeDashoffset={circumferenceForRing * (1 - contextMap.pct / 100)}
							/>
						</svg>
					)}
					{contextMap.hasData && (
						<span className={cn("font-mono text-meta tnum", contextMap.pct >= 75 && "font-medium")} data-hud-ctx-pct="">
							{contextMap.pct}%
						</span>
					)}
				</Button>
			)}

			<HudPopoverCard
				open={activePanel === "waterfall"}
				anchor={variant === "ring" ? contextTriggerRef : wfTriggerRef}
				align={variant === "ring" ? "end" : "start"}
				widthClass="w-[min(420px,calc(100vw-24px))]"
				ariaLabel="Live Turn Waterfall"
				dialogAttrs={{ "data-hud-waterfall-popover": "" }}
				wrapRef={wrapRef}
				onDismiss={() => dismissPanel("waterfall")}
				onMouseEnter={handlePopoverEnter}
				onMouseLeave={handlePopoverLeave}
			>
				{variant === "ring" && (
					<HudRingPanelSwitcher
						activePanel={activePanel}
						onSelect={(panel) => {
							pinnedRef.current = true;
							setActivePanel(panel);
						}}
					/>
				)}
				<WaterfallPopover turns={telemetry?.turns} onClose={closePopover} />
			</HudPopoverCard>

			<HudPopoverCard
				open={activePanel === "context"}
				anchor={contextTriggerRef}
				align={variant === "ring" ? "end" : "center"}
				widthClass="w-[308px]"
				ariaLabel="Context window breakdown"
				dialogAttrs={{ "data-hud-telemetry-popover": "", "data-hud-context-popover": "" }}
				wrapRef={wrapRef}
				onDismiss={() => dismissPanel("context")}
				onMouseEnter={handlePopoverEnter}
				onMouseLeave={handlePopoverLeave}
			>
				{variant === "ring" && (
					<HudRingPanelSwitcher
						activePanel={activePanel}
						onSelect={(panel) => {
							pinnedRef.current = true;
							setActivePanel(panel);
						}}
					/>
				)}
				<div data-hud-context-breakdown="" data-hud-context-mode={contextMap.mode}>
					<div className="flex items-center justify-between gap-2">
						<div className="flex min-w-0 items-center gap-1.5">
							<span className="text-ui font-semibold text-ink">Context</span>
							{contextMap.hasData && (
								<span className={cn("rounded-xs px-1.5 py-0.5 font-mono text-meta font-medium tnum", severityBadgeTone(contextMap.pct))}>
									{contextMap.pct}%
								</span>
							)}
						</div>
						{onCompact && (
							<Button
								type="button"
								variant="secondary"
								size="xs"
								disabled={disabled || compacting}
								aria-busy={compacting || undefined}
								onClick={() => {
									if (compacting) return;
									closePopover();
									onCompact();
								}}
								aria-label={compacting ? "Compacting context…" : `Compact context (${contextMap.pct}% used)`}
								data-hud-compact-btn=""
								data-hud-compacting={compacting ? "true" : undefined}
								data-context-usage-meter=""
								className={cn(
									"group/compact relative inline-flex h-6 shrink-0 items-center gap-1.5 overflow-hidden rounded-sm px-2 text-meta font-medium transition-[background-color,color,scale] duration-(--dur-micro) ease-(--ease-standard) outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-blue-glyph active:scale-[var(--scale-press)] disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none",
									compacting
										? "bg-soft text-muted"
										: contextMap.pct >= 75
											? "bg-yellow-soft text-yellow hover:bg-yellow hover:text-page"
											: "bg-soft text-ink hover:bg-ink hover:text-page",
								)}
							>
								{compacting ? <WorkingRing size={14} /> : <CompactCompressIcon size={14} />}
								<span>{compacting ? "Compacting…" : "Compact"}</span>
								{!compacting && <span className="sr-only"> ({contextMap.pct}%)</span>}
							</Button>
						)}
					</div>

					{contextMap.hasData ? (
						<>
							<div className="relative mt-2.5 flex h-[6px] w-full gap-px overflow-hidden rounded-full bg-soft">
								{contextMap.segments.map((seg) => (
									<div
										key={seg.key}
										className="h-full min-w-[2px] first:rounded-l-full last:rounded-r-full transition-[width] duration-(--dur-meter) ease-(--ease-out-quint) motion-reduce:transition-none"
										style={{ width: `${seg.width.toFixed(1)}%`, background: seg.color, opacity: seg.opacity }}
									/>
								))}
								{compacting && (
									<span
										aria-hidden="true"
										data-hud-context-compacting=""
										className="pika-hairline-sweep pointer-events-none absolute inset-0"
									/>
								)}
							</div>

							<div className="mt-2 space-y-0.5 text-meta tnum">
								{contextMap.rows.map((row) => {
									const sharePct = contextMap.window > 0 ? Math.round((row.val / contextMap.window) * 100) : 0;
									const targetCategory: AgentContextCategory =
										contextMap.mode === "semantic" ? (row.key as AgentContextCategory) : "systemPrompt";
									return (
										<HudBreakdownRow
											key={row.key}
											rowKey={row.key}
											color={row.color}
											opacity={row.opacity}
											label={row.label}
											onClick={
												onSelectContextCategory
													? () => {
															closePopover();
															onSelectContextCategory(targetCategory);
														}
													: undefined
											}
											right={
												<span className="inline-flex items-baseline gap-2.5">
													<span className="font-mono text-meta font-medium text-ink">{fmtTok(row.val)}</span>
													<span className="w-8 text-right font-mono text-meta text-subtle">
														{row.val > 0 && sharePct === 0 ? "<1%" : `${sharePct}%`}
													</span>
												</span>
											}
										/>
									);
								})}
							</div>

							<div className="mt-2.5 flex items-center justify-between border-t border-line pt-2 text-meta tnum">
								<span className="font-mono text-subtle">
									{fmtTok(contextMap.used)} / {formatContextWindow(contextMap.window) ?? fmtTok(contextMap.window)}
								</span>
								<span className={cn("font-mono font-medium", severityTextTone(contextMap.pct))}>{fmtTok(contextMap.remaining)} free</span>
							</div>
						</>
					) : (
						<HudEmptyNotice text="No context window usage recorded yet." centered={false} />
					)}
				</div>
			</HudPopoverCard>

			<HudPopoverCard
				open={activePanel === "tools"}
				anchor={variant === "ring" ? contextTriggerRef : toolsTriggerRef}
				align={variant === "ring" ? "end" : "end"}
				widthClass="w-[min(368px,calc(100vw-24px))]"
				ariaLabel="Tool Execution and Latency"
				dialogAttrs={{ "data-hud-tools-popover": "" }}
				wrapRef={wrapRef}
				onDismiss={() => dismissPanel("tools")}
				onMouseEnter={handlePopoverEnter}
				onMouseLeave={handlePopoverLeave}
			>
				{variant === "ring" && (
					<HudRingPanelSwitcher
						activePanel={activePanel}
						onSelect={(panel) => {
							pinnedRef.current = true;
							setActivePanel(panel);
						}}
					/>
				)}
				<ToolStatsPopover
					toolStats={telemetry?.toolStats}
					turns={telemetry?.turns}
					onSelectHotspot={onSelectHotspot}
					onClose={closePopover}
				/>
			</HudPopoverCard>

			<HudPopoverCard
				open={activePanel === "tokens"}
				anchor={variant === "ring" ? contextTriggerRef : tokensTriggerRef}
				align={variant === "ring" ? "end" : "end"}
				widthClass="w-[308px]"
				ariaLabel="Session token breakdown"
				dialogAttrs={{ "data-hud-token-popover": "", "data-hud-token-breakdown": "" }}
				wrapRef={wrapRef}
				onDismiss={() => dismissPanel("tokens")}
				onMouseEnter={handlePopoverEnter}
				onMouseLeave={handlePopoverLeave}
			>
				{variant === "ring" && (
					<HudRingPanelSwitcher
						activePanel={activePanel}
						onSelect={(panel) => {
							pinnedRef.current = true;
							setActivePanel(panel);
						}}
					/>
				)}
				<div className="flex items-center justify-between gap-2">
					<span className="text-ui font-semibold text-ink">Token Breakdown</span>
					{usageStats && <span className="font-mono text-meta font-medium text-green tnum">{usageStats.cacheHitPct}% cached</span>}
				</div>
				{usageStats ? (
					<>
						<HudProportionalBar
							items={usageStats.tokenRows.map((r) => ({ key: r.label, val: r.val, color: r.color }))}
							total={usageStats.totalTok}
						/>
						<div className="mt-2 space-y-0.5 text-meta tnum">
							{usageStats.tokenRows.map((row) => (
								<HudBreakdownRow
									key={row.label}
									color={row.color}
									label={row.label}
									right={
										<span className="inline-flex items-baseline gap-2.5 font-mono text-meta">
											<span className="font-medium text-ink">{fmtTok(row.val)}</span>
											<span className="w-7 text-right text-subtle">
												{usageStats.totalTok > 0 ? Math.round((row.val / usageStats.totalTok) * 100) : 0}%
											</span>
										</span>
									}
								/>
							))}
						</div>
						<div className="mt-2.5 flex items-center justify-between border-t border-line pt-2 text-meta tnum">
							<span className="text-subtle">Session Total</span>
							<span className="font-mono font-semibold text-ink">{fmtTok(usageStats.totalTok)} tokens</span>
						</div>
					</>
				) : (
					<HudEmptyNotice text="No token usage recorded yet." />
				)}
			</HudPopoverCard>

			<HudPopoverCard
				open={activePanel === "cost"}
				anchor={variant === "ring" ? contextTriggerRef : costTriggerRef}
				align={variant === "ring" ? "end" : "end"}
				widthClass="w-[308px]"
				ariaLabel="Session cost breakdown"
				dialogAttrs={{ "data-hud-cost-popover": "", "data-hud-cost-breakdown": "" }}
				wrapRef={wrapRef}
				onDismiss={() => dismissPanel("cost")}
				onMouseEnter={handlePopoverEnter}
				onMouseLeave={handlePopoverLeave}
			>
				{variant === "ring" && (
					<HudRingPanelSwitcher
						activePanel={activePanel}
						onSelect={(panel) => {
							pinnedRef.current = true;
							setActivePanel(panel);
						}}
					/>
				)}
				<div className="flex items-center justify-between gap-2">
					<span className="text-ui font-semibold text-ink">Cost Breakdown</span>
					{usageStats && (
						<span className="inline-flex items-center gap-1 text-meta text-muted">
							<ServiceTierIcon tier={usageStats.resolvedTier} size={14} />
							<span>{TIER_META[usageStats.resolvedTier].name}</span>
						</span>
					)}
				</div>
				{usageStats?.totalCost !== undefined ? (
					<>
						<HudProportionalBar
							items={usageStats.costRows.map((r) => ({ key: r.label, val: r.cost, color: r.color }))}
							total={usageStats.totalCost}
						/>
						<div className="mt-2 space-y-0.5 text-meta tnum">
							{usageStats.costRows.map((row) => (
								<HudBreakdownRow
									key={row.label}
									color={row.color}
									label={row.label}
									right={
										<span className="inline-flex items-baseline gap-2.5 font-mono text-meta">
											<span className="text-subtle">
												{usageStats.totalCost && usageStats.totalCost > 0 ? Math.round((row.cost / usageStats.totalCost) * 100) : 0}%
											</span>
											<span className="w-12 text-right font-medium text-ink">{fmtCost(row.cost)}</span>
										</span>
									}
								/>
							))}
						</div>
						<div className="mt-2.5 space-y-1 border-t border-line pt-2 text-meta tnum">
							<div className="flex items-center justify-between">
								<span className="text-subtle">Cache Savings</span>
								<span className="font-mono font-medium text-green">-{fmtCost(usageStats.cacheSaved)}</span>
							</div>
							<div className="flex items-center justify-between">
								<span className="text-subtle">Session Total</span>
								<span className="font-mono font-semibold text-ink">{fmtCost(usageStats.totalCost)}</span>
							</div>
						</div>
					</>
				) : (
					<HudEmptyNotice text="No session cost recorded yet." />
				)}
			</HudPopoverCard>
		</div>
	);
}
