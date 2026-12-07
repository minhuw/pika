import { useEffect, useMemo, useRef, useState } from "react";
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
	waterfallOpen: boolean;
	onToggleWaterfall: () => void;
	toolStatsOpen: boolean;
	onToggleToolStats: () => void;
}

function buildSparklinePoints(samples: readonly number[] | undefined): { points: string; lastX: number; lastY: number; hasData: boolean } {
	if (!samples || samples.length === 0) {
		return { points: "0,12 48,12", lastX: 48, lastY: 12, hasData: false };
	}
	const clean = samples.map((v) => (Number.isFinite(v) && v >= 0 ? v : 0));
	const maxVal = Math.max(120, ...clean);
	if (clean.length === 1) {
		const y = Math.round(12 - Math.min(10.5, (clean[0]! / maxVal) * 10.5));
		return { points: `0,${y} 48,${y}`, lastX: 48, lastY: y, hasData: true };
	}
	const coords = clean.map((v, i) => {
		const x = Math.round((i / (clean.length - 1)) * 48);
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

export function HudBezel({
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
	waterfallOpen,
	onToggleWaterfall,
	toolStatsOpen,
	onToggleToolStats,
}: HudBezelProps) {
	const stream = useOptionalTargetAgentStream(true, streamTarget);
	const telemetry = stream?.telemetry ?? propTelemetry;
	const contextUsage = stream?.contextUsage ?? propContextUsage;
	const [contextPinned, setContextPinned] = useState(false);
	const contextWrapRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!contextPinned) return;
		const onPointerDown = (event: MouseEvent) => {
			if (!contextWrapRef.current?.contains(event.target as Node)) {
				setContextPinned(false);
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") setContextPinned(false);
		};
		document.addEventListener("mousedown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("mousedown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [contextPinned]);

	const spark = useMemo(() => buildSparklinePoints(telemetry?.sparkline), [telemetry?.sparkline]);
	const liveTps =
		typeof telemetry?.tokensPerSec === "number" && Number.isFinite(telemetry.tokensPerSec)
			? Math.round(telemetry.tokensPerSec)
			: undefined;
	const liveTtft =
		typeof telemetry?.ttftMs === "number" && Number.isFinite(telemetry.ttftMs) ? fmtDurationMs(telemetry.ttftMs) : undefined;

	// Context Memory Map (proportional 5-segment map when breakdown available, graceful single-bar fallback for legacy contextUsage)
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

	// Usage & Cost Breakdown computations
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

		// Derive per-category cost from catalog pricing if available; respect telemetry.usage.costUsd when provided.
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

		// Scale category estimates proportionally if server reported an authoritative costUsd.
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

	return (
		<div
			data-hud-bezel=""
			className="flex min-h-[34px] flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-t-[5px] border-b border-line bg-[var(--color-hud-bezel)] px-3 py-1.5 font-mono text-[11px] leading-none select-none tnum sm:flex-nowrap"
		>
			{/* 1. Left: Speed Meter (tok/s sparkline + TTFT + on-demand Waterfall Icon) */}
			<div className="flex shrink-0 items-center gap-2.5">
				<div className="inline-flex h-[22px] items-center gap-1.5" data-hud-speed-meter="">
					<svg width="46" height="14" viewBox="0 0 48 14" aria-hidden="true" className="shrink-0 overflow-visible">
						<line x1="0" y1="12.5" x2="48" y2="12.5" stroke="var(--color-line-strong)" strokeWidth={1} />
						<polyline
							fill="none"
							stroke={spark.hasData ? "var(--color-ink)" : "var(--color-subtle)"}
							strokeOpacity={spark.hasData ? 1 : 0.4}
							strokeWidth={1.35}
							strokeLinecap="round"
							strokeLinejoin="round"
							points={spark.points}
						/>
						<circle
							cx={spark.lastX}
							cy={spark.lastY}
							r={2}
							fill={running ? "var(--color-blue)" : spark.hasData ? "var(--color-blue)" : "var(--color-subtle)"}
							opacity={spark.hasData || running ? 1 : 0.45}
						/>
					</svg>
					<span className="font-semibold text-ink">
						<span data-hud-tps="">{liveTps !== undefined ? liveTps : "—"}</span>{" "}
						<span className="text-[10.5px] font-normal text-subtle">tok/s</span>
					</span>
				</div>

				<span className="inline-flex h-[22px] items-center text-[11px] text-subtle" data-hud-ttft="">
					TTFT&nbsp;<span className="text-muted">{liveTtft ?? "—"}</span>
				</span>

				<button
					type="button"
					onClick={onToggleWaterfall}
					aria-label="Inspect live turn waterfall"
					aria-expanded={waterfallOpen}
					data-hud-wf-trigger=""
					title="Inspect live turn waterfall"
					className={cx(
						"inline-flex h-[22px] w-[22px] items-center justify-center rounded-[4px] border border-line text-muted transition-colors hover:bg-hover hover:text-ink",
						waterfallOpen && "border-line-strong bg-[var(--ws-active,var(--color-hover))] text-ink",
					)}
				>
					<WaterfallIcon size={11} />
				</button>
			</div>

			{/* 2. Center: Context Memory Map (Proportional Live Bar + Hover Context Breakdown Card with Compact Action) */}
			<div
				ref={contextWrapRef}
				className="group/ctx relative flex h-[22px] min-w-[96px] max-w-[164px] flex-1 items-center"
				data-hud-context-wrap=""
			>
				<button
					type="button"
					onClick={() => {
						if (contextMap.hasData) setContextPinned((cur) => !cur);
					}}
					aria-expanded={contextPinned}
					aria-label={contextMap.hasData ? `Context window ${contextMap.pct}% used — hover or click for breakdown` : "Context Memory Map"}
					data-hud-context-map=""
					className={cx(
						"flex h-[22px] w-full items-center gap-2 rounded-[4px] px-1 transition-colors outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
						contextMap.hasData ? "hover:bg-hover" : "cursor-default opacity-80",
						contextPinned && "bg-hover",
					)}
				>
					<div className="relative flex h-[9px] flex-1 gap-[1.5px] overflow-hidden rounded-[3px] border border-line-strong bg-page p-[1px]">
						{contextMap.segments.map((seg) => (
							<div
								key={seg.key}
								className="h-full rounded-[1px] transition-[width] duration-(--dur-meter) ease-(--ease-out-quint) motion-reduce:transition-none"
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
					<span
						className={cx(
							"shrink-0 text-[11px]",
							contextMap.hasData
								? contextMap.pct >= 90
									? "font-medium text-red"
									: contextMap.pct >= 75
										? "font-medium text-yellow"
										: "text-muted"
								: "text-subtle",
						)}
						data-hud-ctx-pct=""
					>
						{contextMap.hasData ? `${contextMap.pct}%` : "—"}
					</span>
				</button>

				{/* Hover / Pinned Context Breakdown Floating Card (with dedicated Compact button on header right) */}
				<div
					className={cx(
						"absolute bottom-full left-1/2 z-40 -translate-x-1/2 pb-2 font-sans transition-[opacity,translate] duration-(--dur-enter) ease-(--ease-out-expo) motion-reduce:transition-none",
						contextPinned
							? "pointer-events-auto translate-y-0 opacity-100"
							: "pointer-events-none translate-y-1 opacity-0 group-focus-within/ctx:pointer-events-auto group-focus-within/ctx:translate-y-0 group-focus-within/ctx:opacity-100 group-hover/ctx:pointer-events-auto group-hover/ctx:translate-y-0 group-hover/ctx:opacity-100",
					)}
				>
					<div
						data-hud-context-breakdown=""
						className="w-[288px] max-w-[calc(100vw-24px)] rounded-[6px] border border-menu-line bg-float p-3 text-[11.5px] leading-[1.45] text-ink shadow-[var(--ws-float-shadow,var(--shadow-float))]"
					>
						{contextMap.hasData ? (
							<>
								<div className="flex items-center justify-between gap-2 border-b border-line pb-2">
									<div className="flex min-w-0 items-center gap-1.5">
										<span className="text-[12px] font-semibold text-ink">Context Breakdown</span>
										<span
											className={cx(
												"rounded-[3px] px-1 py-px font-mono text-[10.5px] font-medium tnum",
												contextMap.pct >= 90
													? "bg-red-soft text-red"
													: contextMap.pct >= 75
														? "bg-yellow-soft text-yellow"
														: "bg-soft text-subtle",
											)}
										>
											{contextMap.pct}%
										</span>
									</div>
									{onCompact && (
										<button
											type="button"
											disabled={disabled || compacting}
											aria-busy={compacting || undefined}
											onClick={() => {
												if (compacting) return;
												setContextPinned(false);
												onCompact();
											}}
											aria-label={compacting ? "Compacting context…" : `Compact context (${contextMap.pct}% used)`}
											data-hud-compact-btn=""
											data-hud-compacting={compacting ? "true" : undefined}
											data-context-usage-meter=""
											className={cx(
												"group/compact relative inline-flex h-[22px] shrink-0 items-center gap-1.5 overflow-hidden rounded-[4px] border px-2 text-[11px] font-medium transition-[background-color,border-color,color,scale] duration-(--dur-micro) ease-(--ease-standard) outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent active:scale-[var(--scale-press)] disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none",
												compacting
													? "border-line-strong bg-soft text-muted"
													: contextMap.pct >= 75
														? "border-yellow/45 bg-yellow-soft text-yellow hover:border-yellow hover:bg-yellow hover:text-page"
														: "border-line-strong bg-soft text-ink hover:border-accent hover:bg-accent hover:text-on-accent",
											)}
										>
											{compacting ? <WorkingRing size={10} /> : <CompactCompressIcon size={11} />}
											<span>{compacting ? "Compacting…" : "Compact"}</span>
											{!compacting && <span className="sr-only"> ({contextMap.pct}%)</span>}
										</button>
									)}
								</div>

								{/* Proportional Memory Map Bar against Full Context Window */}
								<div className="mt-2.5 mb-2.5 flex h-[8px] w-full gap-[1.5px] overflow-hidden rounded-[3px] border border-line bg-page p-[1px]">
									{contextMap.segments.map((seg) => (
										<div
											key={seg.key}
											className="h-full rounded-[1px] transition-[width] duration-(--dur-meter) ease-(--ease-out-quint) motion-reduce:transition-none"
											style={{ width: `${seg.width.toFixed(1)}%`, background: seg.color, opacity: seg.opacity }}
										/>
									))}
								</div>

								{/* Per-category Context Usage Rows */}
								<div className="space-y-0.5 tnum">
									{contextMap.rows.map((row) => {
										const sharePct = contextMap.window > 0 ? Math.round((row.val / contextMap.window) * 100) : 0;
										return (
											<div key={row.key} className="flex items-center justify-between py-0.5">
												<span className="inline-flex items-center gap-2 text-muted">
													<span
														className="inline-block h-2.5 w-[2.5px] rounded-[1px]"
														style={{ background: row.color, opacity: row.opacity }}
													/>
													<span>{row.label}</span>
												</span>
												<span className="inline-flex items-baseline gap-2.5">
													<span className="font-medium text-ink">{fmtTok(row.val)}</span>
													<span className="w-7 text-right text-[10.5px] text-subtle">{sharePct}%</span>
												</span>
											</div>
										);
									})}
								</div>

								<div className="mt-2 flex items-center justify-between border-t border-line pt-2 tnum">
									<span className="text-subtle">
										{fmtTok(contextMap.used)} / {formatContextWindow(contextMap.window) ?? fmtTok(contextMap.window)}
									</span>
									<span
										className={cx(
											"font-medium",
											contextMap.pct >= 90 ? "text-red" : contextMap.pct >= 75 ? "text-yellow" : "text-muted",
										)}
									>
										{fmtTok(contextMap.remaining)} free
									</span>
								</div>
							</>
						) : (
							<div className="text-center text-[11.5px] text-subtle">No context window usage recorded yet.</div>
						)}
					</div>
				</div>
			</div>

			{/* 3. Top-Right: Tool Stats | Cube + Total Tokens | Receipt + Total Session Cost */}
			<div className="flex shrink-0 items-center gap-1.5">
				<button
					type="button"
					onClick={onToggleToolStats}
					aria-label="Inspect tool call count and execution latency"
					aria-expanded={toolStatsOpen}
					data-hud-tools-trigger=""
					title="Inspect tool call count and execution latency"
					className={cx(
						"inline-flex h-[22px] items-center gap-1.5 rounded-[4px] border border-line px-2 text-[11px] leading-none text-muted transition-colors hover:bg-hover hover:text-ink",
						toolStatsOpen && "border-line-strong bg-[var(--ws-active,var(--color-hover))] text-ink",
					)}
				>
					<WrenchToolIcon size={11} />
					<span className="text-ink" data-hud-tool-count="">
						{toolCalls}
					</span>
					{toolDurationMs > 0 && <span data-hud-tool-duration="">{fmtDurationMs(toolDurationMs)}</span>}
					{toolErrors > 0 && (
						<span style={{ color: "var(--color-red)" }} data-hud-tool-errors="">
							{toolErrors} err
						</span>
					)}
				</button>

				<span className="mx-0.5 hidden h-3.5 w-px bg-line-strong sm:inline" aria-hidden="true" />

				{/* Isometric Cube SVG + Total Tokens + Hover Token Breakdown Card */}
				<div className="group relative hidden items-center sm:flex" data-hud-tokens-wrap="">
					<button
						type="button"
						aria-label="Total session tokens"
						data-hud-tokens-trigger=""
						className="inline-flex h-[22px] cursor-default items-center gap-1.5 rounded-[4px] px-1.5 text-[11px] leading-none text-muted transition-colors hover:bg-hover"
					>
						<CubeTokensIcon size={12} />
						<span className="font-medium text-ink" data-hud-total-tokens="">
							{usageStats ? fmtTok(usageStats.totalTok) : "—"}
						</span>
					</button>

					<div className="pointer-events-none absolute right-0 bottom-full z-40 translate-y-1 pb-2 font-sans opacity-0 transition-[opacity,translate] duration-(--dur-enter) ease-(--ease-out-expo) group-focus-within:pointer-events-auto group-focus-within:translate-y-0 group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:translate-y-0 group-hover:opacity-100 motion-reduce:transition-none">
						<div
							data-hud-token-breakdown=""
							className="w-[252px] rounded-[6px] border border-menu-line bg-float p-3 text-[11.5px] leading-[1.45] text-ink shadow-[var(--ws-float-shadow,var(--shadow-float))]"
						>
							{usageStats ? (
								<>
									<div className="flex items-center justify-between border-b border-line pb-2">
										<span className="text-[12px] font-semibold text-ink">Token Breakdown</span>
										<span className="text-[11px] font-medium tnum" style={{ color: "var(--color-green)" }}>
											{usageStats.cacheHitPct}% cached
										</span>
									</div>
									<div className="mt-2.5 mb-2 flex h-1.5 w-full gap-[1.5px] overflow-hidden rounded-[2px] bg-line">
										{usageStats.tokenRows.map((row) => {
											if (row.val <= 0 || usageStats.totalTok <= 0) return null;
											const pct = Math.max(2, (row.val / usageStats.totalTok) * 100);
											return (
												<div
													key={row.label}
													className="h-full rounded-[1px]"
													style={{ width: `${pct.toFixed(1)}%`, background: row.color }}
												/>
											);
										})}
									</div>
									<div className="space-y-0.5 tnum">
										{usageStats.tokenRows.map((row) => {
											const pct = usageStats.totalTok > 0 ? Math.round((row.val / usageStats.totalTok) * 100) : 0;
											return (
												<div key={row.label} className="flex items-center justify-between py-0.5">
													<span className="inline-flex items-center gap-2 text-muted">
														<span className="inline-block h-2.5 w-[2.5px] rounded-[1px]" style={{ background: row.color }} />
														<span>{row.label}</span>
													</span>
													<span className="inline-flex items-baseline gap-2.5">
														<span className="font-medium text-ink">{fmtTok(row.val)}</span>
														<span className="w-7 text-right text-[10.5px] text-subtle">{pct}%</span>
													</span>
												</div>
											);
										})}
									</div>
									<div className="mt-2 flex items-center justify-between border-t border-line pt-2 tnum">
										<span className="text-subtle">Total</span>
										<span className="font-semibold text-ink">{fmtTok(usageStats.totalTok)} tokens</span>
									</div>
								</>
							) : (
								<div className="text-center text-[11.5px] text-subtle">No token usage recorded yet.</div>
							)}
						</div>
					</div>
				</div>

				{/* Receipt SVG + Session Cost + Hover Cost Breakdown Card */}
				<div className="group relative hidden items-center sm:flex" data-hud-cost-wrap="">
					<button
						type="button"
						aria-label="Total session cost"
						data-hud-cost-trigger=""
						className="inline-flex h-[22px] cursor-default items-center gap-1.5 rounded-[4px] px-1.5 text-[11px] leading-none text-muted transition-colors hover:bg-hover"
					>
						<ReceiptCostIcon size={12} />
						<span className="font-medium text-ink" data-hud-cost="">
							{usageStats?.totalCost !== undefined ? fmtCost(usageStats.totalCost) : "—"}
						</span>
					</button>

					<div className="pointer-events-none absolute right-0 bottom-full z-40 translate-y-1 pb-2 font-sans opacity-0 transition-[opacity,translate] duration-(--dur-enter) ease-(--ease-out-expo) group-focus-within:pointer-events-auto group-focus-within:translate-y-0 group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:translate-y-0 group-hover:opacity-100 motion-reduce:transition-none">
						<div
							data-hud-cost-breakdown=""
							className="w-[264px] rounded-[6px] border border-menu-line bg-float p-3 text-[11.5px] leading-[1.45] text-ink shadow-[var(--ws-float-shadow,var(--shadow-float))]"
						>
							{usageStats && usageStats.totalCost !== undefined ? (
								<>
									<div className="flex items-center justify-between gap-2 border-b border-line pb-2">
										<span className="text-[12px] font-semibold text-ink">Cost Breakdown</span>
										<span className="inline-flex items-center gap-1 text-[10.5px] text-subtle">
											<ServiceTierIcon tier={usageStats.resolvedTier} size={10} />
											<span>{TIER_META[usageStats.resolvedTier].name}</span>
										</span>
									</div>
									<div className="mt-2.5 mb-2 flex h-1.5 w-full gap-[1.5px] overflow-hidden rounded-[2px] bg-line">
										{usageStats.costRows.map((row) => {
											if (row.cost <= 0 || !usageStats.totalCost || usageStats.totalCost <= 0) return null;
											const pct = Math.max(2, (row.cost / usageStats.totalCost) * 100);
											return (
												<div
													key={row.label}
													className="h-full rounded-[1px]"
													style={{ width: `${pct.toFixed(1)}%`, background: row.color }}
												/>
											);
										})}
									</div>
									<div className="space-y-0.5 tnum">
										{usageStats.costRows.map((row) => {
											const pct = usageStats.totalCost && usageStats.totalCost > 0 ? Math.round((row.cost / usageStats.totalCost) * 100) : 0;
											return (
												<div key={row.label} className="flex items-center justify-between py-0.5">
													<span className="inline-flex items-center gap-2 text-muted">
														<span className="inline-block h-2.5 w-[2.5px] rounded-[1px]" style={{ background: row.color }} />
														<span>{row.label}</span>
													</span>
													<span className="inline-flex items-baseline gap-2.5">
														<span className="text-[10.5px] text-subtle">{pct}%</span>
														<span className="w-12 text-right font-medium text-ink">{fmtCost(row.cost)}</span>
													</span>
												</div>
											);
										})}
									</div>
									<div className="mt-2 flex items-center justify-between border-t border-line pt-2 text-[11px] tnum">
										<span className="text-subtle">Cache Savings</span>
										<span className="font-medium" style={{ color: "var(--color-green)" }}>
											-{fmtCost(usageStats.cacheSaved)}
										</span>
									</div>
									<div className="mt-1.5 flex items-center justify-between border-t border-line pt-1.5 tnum">
										<span className="text-subtle">Session Total</span>
										<span className="font-semibold text-ink">{fmtCost(usageStats.totalCost)}</span>
									</div>
								</>
							) : (
								<div className="text-center text-[11.5px] text-subtle">No session cost recorded yet.</div>
							)}
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}
