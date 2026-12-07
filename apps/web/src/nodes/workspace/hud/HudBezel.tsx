import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../../../components/ui";
import { useOptionalTargetAgentStream, type AgentStreamTarget } from "../AgentStreamContext";
import type { HarnessContextUsage } from "../ComposerDock";
import { formatContextWindow } from "../modelPreferences";
import { WorkingRing } from "../status";
import { modelMetrics, type ModelCatalogEntry } from "./modelCatalogClient";
import { CompactCompressIcon, CubeTokensIcon, ReceiptCostIcon, ServiceTierIcon, WaterfallIcon, WrenchToolIcon } from "./modelIcons";
import {
	fmtCost,
	fmtDurationMs,
	fmtTok,
	TIER_META,
	type AgentTelemetrySnapshot,
	type ChartEffort,
	type ServiceTier,
} from "./types";

export interface HudBezelProps {
	telemetry?: AgentTelemetrySnapshot;
	contextUsage?: HarnessContextUsage;
	/** Optional explicit stream target override (defaults to enclosing `AgentStreamTargetProvider`). */
	streamTarget?: AgentStreamTarget | null;
	onCompact?: () => void;
	compacting?: boolean;
	activeCatalogModel?: ModelCatalogEntry;
	serviceTier?: ServiceTier;
	chartEffort?: ChartEffort;
	running?: boolean;
	disabled?: boolean;
	/** Optional controlled open state for mutual exclusion with sibling composer popovers. */
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	waterfallOpen: boolean;
	onToggleWaterfall: () => void;
	toolStatsOpen: boolean;
	onToggleToolStats: () => void;
}

export type ContextTelemetryTriggerProps = HudBezelProps;

function buildSparklinePoints(samples: readonly number[] | undefined): { points: string; lastX: number; lastY: number; hasData: boolean } {
	if (!samples || samples.length === 0) {
		return { points: "0,12 44,12", lastX: 44, lastY: 12, hasData: false };
	}
	const clean = samples.map((v) => (Number.isFinite(v) && v >= 0 ? v : 0));
	const maxVal = Math.max(120, ...clean);
	if (clean.length === 1) {
		const y = Math.round(12 - Math.min(10.5, (clean[0]! / maxVal) * 10.5));
		return { points: `0,${y} 44,${y}`, lastX: 44, lastY: y, hasData: true };
	}
	const coords = clean.map((v, i) => {
		const x = Math.round((i / (clean.length - 1)) * 44);
		const y = Number((12 - Math.min(10.5, (v / maxVal) * 10.5)).toFixed(1));
		return { x, y };
	});
	const last = coords[coords.length - 1]!;
	return {
		points: coords.map((c) => `${c.x},${c.y}`).join(" "),
		lastX: last.x,
		lastY: last.y,
		hasData: true,
	};
}

/**
 * Quiet Micro Context Ring trigger (`14px SVG ring + tabular %`) in the bottom-right composer toolbar.
 * Hovering or clicking reveals an on-demand `.surface-popover` Telemetry & Context Card containing
 * Context Memory Map + Compact action, live `tok/s` sparkline + `TTFT`, Session Tokens & Cost, and
 * 1-click links to Live Turn Waterfall and Tool Execution Stats.
 */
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
	open: controlledOpen,
	onOpenChange,
	waterfallOpen,
	onToggleWaterfall,
	toolStatsOpen,
	onToggleToolStats,
}: ContextTelemetryTriggerProps) {
	const stream = useOptionalTargetAgentStream(true, streamTarget);
	const telemetry = stream?.telemetry ?? propTelemetry;
	const contextUsage = stream?.contextUsage ?? propContextUsage;
	const [localOpen, setLocalOpen] = useState(false);
	const isOpen = controlledOpen ?? localOpen;
	const [detailTab, setDetailTab] = useState<"tokens" | "cost">("tokens");
	const wrapRef = useRef<HTMLDivElement>(null);

	const setOpen = useCallback(
		(next: boolean) => {
			if (controlledOpen === undefined) setLocalOpen(next);
			onOpenChange?.(next);
		},
		[controlledOpen, onOpenChange],
	);

	useEffect(() => {
		if (!isOpen) return;
		const onPointerDown = (event: MouseEvent) => {
			if (!wrapRef.current?.contains(event.target as Node)) {
				setOpen(false);
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") setOpen(false);
		};
		document.addEventListener("mousedown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("mousedown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [isOpen, setOpen]);

	const spark = useMemo(() => buildSparklinePoints(telemetry?.sparkline), [telemetry?.sparkline]);
	const liveTps =
		typeof telemetry?.tokensPerSec === "number" && Number.isFinite(telemetry.tokensPerSec)
			? Math.round(telemetry.tokensPerSec)
			: undefined;
	const liveTtft =
		typeof telemetry?.ttftMs === "number" && Number.isFinite(telemetry.ttftMs) ? fmtDurationMs(telemetry.ttftMs) : undefined;

	// Proportional 5-segment Context Memory Map when breakdown available; graceful single-bar fallback for legacy contextUsage.
	const contextMap = useMemo(() => {
		const cb = telemetry?.contextBreakdown;
		if (cb && cb.window > 0) {
			const used = cb.system + cb.cacheRead + cb.input + cb.thinking + cb.output;
			const denom = Math.max(cb.window, used);
			const remaining = Math.max(0, cb.window - used);
			const pct = Math.max(0, Math.min(100, Math.round((used / cb.window) * 100)));
			const seg = (val: number) => (val > 0 ? Math.max(1.5, (val / denom) * 100) : 0);
			const rows = [
				{ key: "system", label: "System", val: cb.system, color: "var(--color-subtle)", opacity: 0.65 },
				{ key: "cacheRead", label: "Cached Read", val: cb.cacheRead, color: "var(--color-green)", opacity: 0.9 },
				{ key: "input", label: "Input", val: cb.input, color: "var(--color-blue)", opacity: 1 },
				{ key: "thinking", label: "Thinking", val: cb.thinking, color: "var(--color-hud-think)", opacity: 1 },
				{ key: "output", label: "Output", val: cb.output, color: "var(--color-ink)", opacity: 1 },
			];
			return {
				hasData: true,
				pct,
				used,
				window: cb.window,
				remaining,
				rows,
				segments: rows
					.map((r) => ({ key: r.key, width: seg(r.val), color: r.color, opacity: r.opacity }))
					.filter((s) => s.width > 0),
			};
		}
		if (contextUsage) {
			const pct = Math.max(0, Math.min(100, Math.round(contextUsage.percent)));
			const used = Math.max(0, contextUsage.tokens);
			const window = Math.max(1, contextUsage.contextWindow);
			const remaining = Math.max(0, window - used);
			const rows = [{ key: "legacy", label: "Active Context", val: used, color: "var(--color-blue)", opacity: 0.85 }];
			return {
				hasData: true,
				pct,
				used,
				window,
				remaining,
				rows,
				segments: pct > 0 ? [{ key: "legacy", width: pct, color: "var(--color-blue)", opacity: 0.85 }] : [],
			};
		}
		return {
			hasData: false,
			pct: 0,
			used: 0,
			window: 0,
			remaining: 0,
			rows: [] as Array<{ key: string; label: string; val: number; color: string; opacity: number }>,
			segments: [] as Array<{ key: string; width: number; color: string; opacity: number }>,
		};
	}, [contextUsage, telemetry?.contextBreakdown]);

	// Session token & cost breakdown computations.
	const usageStats = useMemo(() => {
		const u = telemetry?.usage;
		if (!u) return null;
		const pm = activeCatalogModel ? modelMetrics(activeCatalogModel, serviceTier, chartEffort) : undefined;
		const hasCW = pm ? pm.priceCacheWrite != null : u.cacheWrite > 0;
		const inputTok = hasCW ? u.input : u.input + u.cacheWrite;
		const cwTok = hasCW ? u.cacheWrite : 0;
		const crTok = u.cacheRead;
		const thinkTok = u.thinking;
		const outTok = u.output;
		const computedTotal = inputTok + cwTok + crTok + thinkTok + outTok;
		const totalTok = u.totalTokens > 0 ? u.totalTokens : computedTotal;
		const promptTotal = inputTok + cwTok + crTok;
		const cacheHitPct = promptTotal > 0 ? Math.round((crTok / promptTotal) * 100) : 0;

		const tokenRows = [
			{ label: "Cached Read", val: crTok, color: "var(--color-green)" },
			...(hasCW ? [{ label: "Cached Write", val: cwTok, color: "var(--color-yellow)" }] : []),
			{ label: "Input", val: inputTok, color: "var(--color-blue)" },
			{ label: "Thinking", val: thinkTok, color: "var(--color-hud-think)" },
			{ label: "Output", val: outTok, color: "var(--color-ink)" },
		];

		let cInput = 0;
		let cCR = 0;
		let cCW = 0;
		let cThink = 0;
		let cOut = 0;
		let cacheSaved = u.cacheSavedUsd ?? 0;

		if (pm) {
			cInput = (inputTok / 1e6) * pm.priceIn;
			cCR = (crTok / 1e6) * pm.priceCacheRead;
			cCW = hasCW && pm.priceCacheWrite != null ? (cwTok / 1e6) * pm.priceCacheWrite : 0;
			cThink = (thinkTok / 1e6) * pm.priceOut;
			cOut = (outTok / 1e6) * pm.priceOut;
			if (u.cacheSavedUsd === undefined) {
				cacheSaved = (crTok / 1e6) * Math.max(0, pm.priceIn - pm.priceCacheRead);
			}
		}

		const estimatedTotal = cInput + cCR + cCW + cThink + cOut;
		const totalCost = typeof u.costUsd === "number" && Number.isFinite(u.costUsd) ? u.costUsd : pm ? estimatedTotal : undefined;

		if (totalCost !== undefined && estimatedTotal > 0 && Math.abs(totalCost - estimatedTotal) > 1e-6) {
			const ratio = totalCost / estimatedTotal;
			cInput *= ratio;
			cCR *= ratio;
			cCW *= ratio;
			cThink *= ratio;
			cOut *= ratio;
		}

		const costRows =
			totalCost !== undefined
				? [
						{ label: "Thinking", cost: cThink, color: "var(--color-hud-think)" },
						{ label: "Output", cost: cOut, color: "var(--color-ink)" },
						{ label: "Input", cost: cInput, color: "var(--color-blue)" },
						...(hasCW ? [{ label: "Cached Write", cost: cCW, color: "var(--color-yellow)" }] : []),
						{ label: "Cached Read", cost: cCR, color: "var(--color-green)" },
					]
				: [];

		const resolvedTier: ServiceTier = pm ? pm.tier : serviceTier;

		return {
			totalTok,
			cacheHitPct,
			tokenRows,
			totalCost,
			costRows,
			cacheSaved,
			resolvedTier,
		};
	}, [telemetry?.usage, activeCatalogModel, serviceTier, chartEffort]);

	const toolStats = telemetry?.toolStats;
	const toolCalls = toolStats?.totalCalls ?? 0;
	const toolDurationMs = toolStats?.totalDurationMs ?? 0;
	const toolErrors = toolStats?.errorCount ?? 0;

	// Stay completely absent on empty draft threads that have no context, telemetry, or compact action.
	if (!contextMap.hasData && !telemetry && !onCompact) {
		return null;
	}

	const radius = 5;
	const circumference = 2 * Math.PI * radius;
	const dashOffset = circumference * (1 - (contextMap.hasData ? contextMap.pct : 0) / 100);
	const severityTone =
		contextMap.hasData && contextMap.pct >= 90
			? "text-red"
			: contextMap.hasData && contextMap.pct >= 75
				? "text-yellow"
				: "text-muted";

	return (
		<div ref={wrapRef} className="group/telemetry relative inline-flex items-center" data-hud-telemetry-wrap="">
			{/* Quiet Micro Context Ring Button */}
			<button
				type="button"
				onClick={() => setOpen(!isOpen)}
				aria-haspopup="dialog"
				aria-expanded={isOpen}
				aria-busy={compacting || undefined}
				aria-label={
					compacting
						? "Compacting context…"
						: contextMap.hasData
							? `Context ${contextMap.pct}% used — open telemetry and context details`
							: "Open telemetry and context details"
				}
				data-hud-telemetry-trigger=""
				data-hud-compacting={compacting ? "true" : undefined}
				className={cx(
					"inline-flex h-[28px] items-center gap-1.5 rounded-[6px] px-2 text-[12px] transition-colors duration-[120ms] outline-none select-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
					severityTone,
					isOpen && "bg-hover text-ink",
				)}
			>
				{compacting ? (
					<>
						<WorkingRing size={12} />
						<span className="text-[12px] text-muted">Compacting…</span>
					</>
				) : (
					<>
						<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="shrink-0">
							<g className="-rotate-90" style={{ transformOrigin: "7px 7px" }}>
								<circle cx="7" cy="7" r={radius} fill="none" stroke="currentColor" strokeOpacity={0.2} strokeWidth={1.6} />
								{contextMap.hasData && (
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
										className="transition-[stroke-dashoffset] duration-(--dur-meter) ease-(--ease-out-quint) motion-reduce:transition-none"
									/>
								)}
							</g>
							{running && <circle cx="7" cy="7" r={1.6} fill="var(--color-blue)" className="running-dot" />}
						</svg>
						{contextMap.hasData && (
							<span className={cx("text-[12px] tnum", contextMap.pct >= 75 && "font-medium")} data-hud-ctx-pct="">
								{contextMap.pct}%
							</span>
						)}
					</>
				)}
			</button>

			{/* On-Demand Telemetry & Context Card */}
			<div
				className={cx(
					"absolute right-0 bottom-full z-40 pb-2 font-sans transition-[opacity,translate] duration-(--dur-enter) ease-(--ease-out-expo) motion-reduce:transition-none",
					isOpen
						? "visible pointer-events-auto translate-y-0 opacity-100"
						: "invisible pointer-events-none translate-y-1 opacity-0 group-focus-within/telemetry:visible group-focus-within/telemetry:pointer-events-auto group-focus-within/telemetry:translate-y-0 group-focus-within/telemetry:opacity-100 group-hover/telemetry:visible group-hover/telemetry:pointer-events-auto group-hover/telemetry:translate-y-0 group-hover/telemetry:opacity-100",
				)}
			>
				<div
					role="dialog"
					aria-label="Session telemetry and context"
					data-hud-telemetry-popover=""
					data-open={isOpen ? "true" : "false"}
					className="surface-popover w-[316px] max-w-[calc(100vw-24px)] rounded-[14px] border border-menu-line bg-float p-3.5 text-[12px] leading-[1.45] text-ink shadow-[var(--shadow-popover,var(--shadow-float))]"
				>
					{/* 1. Context Memory Map + Compact Action */}
					<div data-hud-context-breakdown="">
						<div className="flex items-center justify-between gap-2">
							<div className="flex min-w-0 items-center gap-1.5">
								<span className="text-[13px] font-semibold text-ink">Context</span>
								{contextMap.hasData && (
									<span
										className={cx(
											"rounded-[4px] px-1.5 py-0.5 font-mono text-[11px] font-medium tnum",
											contextMap.pct >= 90
												? "bg-red-soft text-red"
												: contextMap.pct >= 75
													? "bg-yellow-soft text-yellow"
													: "bg-soft text-muted",
										)}
									>
										{contextMap.pct}%
									</span>
								)}
							</div>
							{onCompact && (
								<button
									type="button"
									disabled={disabled || compacting}
									aria-busy={compacting || undefined}
									onClick={() => {
										if (compacting) return;
										setOpen(false);
										onCompact();
									}}
									aria-label={compacting ? "Compacting context…" : `Compact context (${contextMap.pct}% used)`}
									data-hud-compact-btn=""
									data-hud-compacting={compacting ? "true" : undefined}
									data-context-usage-meter=""
									className={cx(
										"group/compact relative inline-flex h-[24px] shrink-0 items-center gap-1.5 overflow-hidden rounded-[6px] px-2 text-[11px] font-medium transition-[background-color,color,scale] duration-(--dur-micro) ease-(--ease-standard) outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent active:scale-[var(--scale-press)] disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none",
										compacting
											? "bg-soft text-muted"
											: contextMap.pct >= 75
												? "bg-yellow-soft text-yellow hover:bg-yellow hover:text-page"
												: "bg-soft text-ink hover:bg-ink hover:text-page",
									)}
								>
									{compacting ? <WorkingRing size={10} /> : <CompactCompressIcon size={11} />}
									<span>{compacting ? "Compacting…" : "Compact"}</span>
									{!compacting && <span className="sr-only"> ({contextMap.pct}%)</span>}
								</button>
							)}
						</div>

						{contextMap.hasData ? (
							<>
								<div className="relative mt-2.5 flex h-[7px] w-full gap-[1.5px] overflow-hidden rounded-full bg-soft">
									{contextMap.segments.map((seg) => (
										<div
											key={seg.key}
											className="h-full rounded-full transition-[width] duration-(--dur-meter) ease-(--ease-out-quint) motion-reduce:transition-none"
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

								<div className="mt-2 space-y-0.5 text-[12px] tnum">
									{contextMap.rows.map((row) => {
										const sharePct = contextMap.window > 0 ? Math.round((row.val / contextMap.window) * 100) : 0;
										return (
											<div key={row.key} className="flex items-center justify-between py-0.5">
												<span className="inline-flex items-center gap-2 text-muted">
													<span
														className="inline-block h-2.5 w-[2.5px] rounded-full"
														style={{ background: row.color, opacity: row.opacity }}
													/>
													<span>{row.label}</span>
												</span>
												<span className="inline-flex items-baseline gap-2.5">
													<span className="font-mono text-[11px] font-medium text-ink">{fmtTok(row.val)}</span>
													<span className="w-7 text-right font-mono text-[11px] text-subtle">{sharePct}%</span>
												</span>
											</div>
										);
									})}
								</div>

								<div className="mt-2 flex items-center justify-between text-[11px] tnum">
									<span className="font-mono text-subtle">
										{fmtTok(contextMap.used)} / {formatContextWindow(contextMap.window) ?? fmtTok(contextMap.window)}
									</span>
									<span
										className={cx(
											"font-mono font-medium",
											contextMap.pct >= 90 ? "text-red" : contextMap.pct >= 75 ? "text-yellow" : "text-muted",
										)}
									>
										{fmtTok(contextMap.remaining)} free
									</span>
								</div>
							</>
						) : (
							<div className="mt-2 rounded-[6px] bg-soft px-2.5 py-2 text-[11px] text-subtle">
								No context window usage recorded yet.
							</div>
						)}
					</div>

					{/* 2. Live Speed Sparkline, TTFT & Waterfall Trigger */}
					<div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-3">
						<div className="flex min-w-0 items-center gap-2.5">
							<div className="inline-flex items-center gap-1.5" data-hud-speed-meter="">
								<svg width="44" height="14" viewBox="0 0 44 14" aria-hidden="true" className="shrink-0 overflow-visible">
									<line x1="0" y1="12.5" x2="44" y2="12.5" stroke="var(--color-line)" strokeWidth={1} />
									<polyline
										fill="none"
										stroke={spark.hasData ? "var(--color-ink)" : "var(--color-subtle)"}
										strokeOpacity={spark.hasData ? 0.9 : 0.35}
										strokeWidth={1.35}
										strokeLinecap="round"
										strokeLinejoin="round"
										points={spark.points}
									/>
									<circle
										cx={spark.lastX}
										cy={spark.lastY}
										r={2}
										fill={running || spark.hasData ? "var(--color-blue)" : "var(--color-subtle)"}
										opacity={spark.hasData || running ? 1 : 0.4}
									/>
								</svg>
								<span className="font-mono text-[12px] font-semibold text-ink tnum">
									<span data-hud-tps="">{liveTps !== undefined ? liveTps : "—"}</span>{" "}
									<span className="text-[11px] font-normal text-subtle">tok/s</span>
								</span>
							</div>
							<span className="font-mono text-[11px] text-subtle tnum" data-hud-ttft="">
								TTFT <span className="text-muted">{liveTtft ?? "—"}</span>
							</span>
						</div>

						<button
							type="button"
							onClick={() => {
								setOpen(false);
								onToggleWaterfall();
							}}
							aria-label="Inspect live turn waterfall"
							aria-expanded={waterfallOpen}
							data-hud-wf-trigger=""
							className={cx(
								"inline-flex h-[24px] shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-[11px] font-medium text-muted transition-colors hover:bg-hover hover:text-ink",
								waterfallOpen && "bg-hover text-ink",
							)}
						>
							<WaterfallIcon size={11} />
							<span>Waterfall</span>
						</button>
					</div>

					{/* 3. Session Tokens, Cost & Tool Stats */}
					<div className="mt-3 border-t border-line pt-3">
						<div className="flex items-center justify-between gap-2">
							<div className="flex items-center gap-1">
								<button
									type="button"
									onClick={() => setDetailTab("tokens")}
									aria-pressed={detailTab === "tokens"}
									data-hud-tokens-trigger=""
									className={cx(
										"inline-flex h-[24px] items-center gap-1.5 rounded-[6px] px-2 text-[11px] transition-colors",
										detailTab === "tokens" && usageStats ? "bg-soft font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink",
									)}
								>
									<CubeTokensIcon size={12} />
									<span className="font-mono font-medium text-ink tnum" data-hud-total-tokens="">
										{usageStats ? fmtTok(usageStats.totalTok) : "—"}
									</span>
								</button>
								<button
									type="button"
									onClick={() => setDetailTab("cost")}
									aria-pressed={detailTab === "cost"}
									data-hud-cost-trigger=""
									className={cx(
										"inline-flex h-[24px] items-center gap-1.5 rounded-[6px] px-2 text-[11px] transition-colors",
										detailTab === "cost" && usageStats ? "bg-soft font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink",
									)}
								>
									<ReceiptCostIcon size={12} />
									<span className="font-mono font-medium text-ink tnum" data-hud-cost="">
										{usageStats?.totalCost !== undefined ? fmtCost(usageStats.totalCost) : "—"}
									</span>
								</button>
							</div>

							<button
								type="button"
								onClick={() => {
									setOpen(false);
									onToggleToolStats();
								}}
								aria-label="Inspect tool call count and execution latency"
								aria-expanded={toolStatsOpen}
								data-hud-tools-trigger=""
								className={cx(
									"inline-flex h-[24px] shrink-0 items-center gap-1.5 rounded-[6px] px-2 font-mono text-[11px] text-muted transition-colors tnum hover:bg-hover hover:text-ink",
									toolStatsOpen && "bg-hover text-ink",
								)}
							>
								<WrenchToolIcon size={11} />
								<span className="text-ink" data-hud-tool-count="">
									{toolCalls}
								</span>
								{toolDurationMs > 0 && <span data-hud-tool-duration="">{fmtDurationMs(toolDurationMs)}</span>}
								{toolErrors > 0 && (
									<span className="text-red" data-hud-tool-errors="">
										{toolErrors} err
									</span>
								)}
							</button>
						</div>

						{usageStats && (
							<div className="mt-2.5">
								{/* Token Breakdown panel */}
								<div data-hud-token-breakdown="" className={cx(detailTab !== "tokens" && "hidden")}>
									<div className="flex items-center justify-between text-[11px]">
										<span className="text-subtle">Token Breakdown</span>
										<span className="font-mono font-medium text-green tnum">{usageStats.cacheHitPct}% cached</span>
									</div>
									<div className="mt-1.5 space-y-0.5 text-[11px] tnum">
										{usageStats.tokenRows.map((row) => {
											const pct = usageStats.totalTok > 0 ? Math.round((row.val / usageStats.totalTok) * 100) : 0;
											return (
												<div key={row.label} className="flex items-center justify-between py-0.5">
													<span className="inline-flex items-center gap-2 text-muted">
														<span className="inline-block h-2 w-[2.5px] rounded-full" style={{ background: row.color }} />
														<span>{row.label}</span>
													</span>
													<span className="inline-flex items-baseline gap-2.5 font-mono">
														<span className="font-medium text-ink">{fmtTok(row.val)}</span>
														<span className="w-7 text-right text-subtle">{pct}%</span>
													</span>
												</div>
											);
										})}
									</div>
								</div>

								{/* Cost Breakdown panel */}
								<div data-hud-cost-breakdown="" className={cx(detailTab !== "cost" && "hidden")}>
									{usageStats.totalCost !== undefined ? (
										<>
											<div className="flex items-center justify-between text-[11px]">
												<span className="text-subtle">Cost Breakdown</span>
												<span className="inline-flex items-center gap-1 text-muted">
													<ServiceTierIcon tier={usageStats.resolvedTier} size={11} />
													<span>{TIER_META[usageStats.resolvedTier].name}</span>
												</span>
											</div>
											<div className="mt-1.5 space-y-0.5 text-[11px] tnum">
												{usageStats.costRows.map((row) => {
													const pct =
														usageStats.totalCost && usageStats.totalCost > 0
															? Math.round((row.cost / usageStats.totalCost) * 100)
															: 0;
													return (
														<div key={row.label} className="flex items-center justify-between py-0.5">
															<span className="inline-flex items-center gap-2 text-muted">
																<span className="inline-block h-2 w-[2.5px] rounded-full" style={{ background: row.color }} />
																<span>{row.label}</span>
															</span>
															<span className="inline-flex items-baseline gap-2.5 font-mono">
																<span className="text-subtle">{pct}%</span>
																<span className="w-12 text-right font-medium text-ink">{fmtCost(row.cost)}</span>
															</span>
														</div>
													);
												})}
											</div>
											<div className="mt-1.5 flex items-center justify-between border-t border-line pt-1.5 text-[11px] tnum">
												<span className="text-subtle">Cache Savings</span>
												<span className="font-mono font-medium text-green">-{fmtCost(usageStats.cacheSaved)}</span>
											</div>
											<div className="mt-1 flex items-center justify-between text-[11px] tnum">
												<span className="text-subtle">Session Total</span>
												<span className="font-mono font-semibold text-ink">{fmtCost(usageStats.totalCost)}</span>
											</div>
										</>
									) : (
										<div className="rounded-[6px] bg-soft px-2.5 py-2 text-center text-[11px] text-subtle">
											No session cost recorded yet.
										</div>
									)}
								</div>
							</div>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}

/** Backwards-compatible export alias for direct test/module imports. */
export const HudBezel = ContextTelemetryTrigger;
