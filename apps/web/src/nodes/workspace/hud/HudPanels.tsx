import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { uiIcon } from "../../../components/icons";
import { Button, cn, Pressable } from "../../../components/ui";
import { formatContextWindow } from "../modelPreferences";
import { WorkingRing } from "../status";
import { CompactCompressIcon } from "./modelIcons";
import {
	type AgentContextCategory,
	fmtCost,
	fmtTok,
	type HudContextMap,
	type HudContextSegment,
	type HudUsageStats,
} from "./types";

export const severityTextTone = (pct: number) => (pct >= 90 ? "text-red" : pct >= 75 ? "text-yellow" : "text-muted");
export const severityBadgeTone = (pct: number) =>
	pct >= 90 ? "bg-red-soft text-red" : pct >= 75 ? "bg-yellow-soft text-yellow" : "bg-soft text-muted";

/** One filled bar of the real share, divided among categories without minima or gaps outside the fill. */
export function HudContextBar({
	share,
	segments,
	className,
	barAttrs,
}: {
	share?: number;
	segments: readonly HudContextSegment[];
	className?: string;
	barAttrs?: Record<string, string>;
}) {
	return (
		<span className={cn("relative flex overflow-hidden rounded-full", className)} {...barAttrs}>
			{share !== undefined && share > 0 && (
				<span
					className="flex h-full min-w-0 overflow-hidden rounded-full"
					style={{ width: `${Math.min(100, share).toFixed(2)}%` }}
					data-hud-ctx-fill=""
				>
					{segments.map((seg) => (
						<span
							key={seg.key}
							data-hud-ctx-segment={seg.key}
							className="h-full min-w-0"
							style={{ width: `${(seg.share * 100).toFixed(3)}%`, background: seg.color, opacity: seg.opacity }}
						/>
					))}
				</span>
			)}
		</span>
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

export function HudContextPanel({
	contextMap,
	barSegments,
	pctLabel,
	compacting,
	onCompact,
	disabled,
	onSelectContextCategory,
	onClose,
}: {
	contextMap: HudContextMap;
	barSegments: readonly HudContextSegment[];
	pctLabel?: string;
	compacting: boolean;
	onCompact?: () => void;
	disabled: boolean;
	onSelectContextCategory?: (category: AgentContextCategory) => void;
	onClose: () => void;
}) {
	const contextHasData = contextMap.hasData && (contextMap.used > 0 || (contextMap.hasShare && (contextMap.rawPct ?? 0) > 0));
	const tone = severityTextTone(contextMap.rawPct ?? 0);
	return (
		<div data-hud-context-breakdown="" data-hud-context-mode={contextMap.mode}>
			<div className="flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5">
					<span className="text-ui font-semibold text-ink">Context</span>
					{contextHasData && pctLabel && (
						<span className={cn("rounded-xs px-1.5 py-0.5 font-mono text-meta font-medium tnum", severityBadgeTone(contextMap.rawPct ?? 0))}>
							{pctLabel}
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
							onClose();
							onCompact();
						}}
						aria-label={compacting ? "Compacting context…" : `Compact context${pctLabel ? ` (${pctLabel} used)` : ""}`}
						data-hud-compact-btn=""
						data-hud-compacting={compacting ? "true" : undefined}
						data-context-usage-meter=""
						className={cn(
							"group/compact relative inline-flex h-6 shrink-0 items-center gap-1.5 overflow-hidden rounded-sm px-2 text-meta font-medium transition-[background-color,color,scale] duration-(--dur-micro) ease-(--ease-standard) outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-blue-glyph active:scale-[var(--scale-press)] disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none",
							compacting
								? "bg-soft text-muted"
								: (contextMap.rawPct ?? 0) >= 75
									? "bg-yellow-soft text-yellow hover:bg-yellow hover:text-page"
									: "bg-soft text-ink hover:bg-ink hover:text-page",
						)}
					>
						{compacting ? <WorkingRing size={14} /> : <CompactCompressIcon size={14} />}
						<span>{compacting ? "Compacting…" : "Compact"}</span>
						{!compacting && pctLabel && <span className="sr-only"> ({pctLabel})</span>}
					</Button>
				)}
			</div>

			{contextHasData ? (
				<>
					{contextMap.hasShare && contextMap.rawPct !== undefined && (
						<div className="relative mt-2.5">
							<HudContextBar
								share={contextMap.rawPct}
								segments={barSegments}
								className="h-[6px] w-full bg-soft"
								barAttrs={{ "data-hud-context-bar": "" }}
							/>
							{compacting && (
								<span
									aria-hidden="true"
									data-hud-context-compacting=""
									className="pika-hairline-sweep pointer-events-none absolute inset-0"
								/>
							)}
						</div>
					)}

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
													onClose();
													onSelectContextCategory(targetCategory);
												}
											: undefined
									}
									right={
										<span className="inline-flex items-baseline gap-2.5">
											<span className="font-mono text-meta font-medium text-ink">{fmtTok(row.val)}</span>
											{contextMap.hasShare && (
												<span className="w-8 text-right font-mono text-meta text-subtle">
													{row.val > 0 && sharePct === 0 ? "<1%" : `${sharePct}%`}
												</span>
											)}
										</span>
									}
								/>
							);
						})}
					</div>

					{contextMap.hasShare && contextMap.remaining !== undefined && (
						<div className="mt-2.5 flex items-center justify-between border-t border-line pt-2 text-meta tnum">
							<span className="font-mono text-subtle">
								{fmtTok(contextMap.used)} / {formatContextWindow(contextMap.window) ?? fmtTok(contextMap.window)}
							</span>
							<span className={cn("font-mono font-medium", tone)}>{fmtTok(contextMap.remaining)} free</span>
						</div>
					)}
				</>
			) : (
				<HudEmptyNotice text="No context window usage recorded yet." centered={false} />
			)}
		</div>
	);
}

export function HudTokensPanel({ usageStats }: { usageStats: HudUsageStats }) {
	const totalLabel = usageStats.scope === "conversation" ? "Conversation total" : "Session Total";
	return (
		<div>
			<div className="flex items-center justify-between gap-2">
				<span className="text-ui font-semibold text-ink">Token Breakdown</span>
				{usageStats.cacheHitPct !== undefined && (
					<span className="font-mono text-meta font-medium text-green tnum">{usageStats.cacheHitPct}% cached</span>
				)}
			</div>
			{usageStats.tokenRows.length > 0 && (
				<HudProportionalBar
					items={usageStats.tokenRows.map((r) => ({ key: r.label, val: r.val, color: r.color }))}
					total={usageStats.totalTok}
				/>
			)}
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
				<span className="text-subtle">{totalLabel}</span>
				<span className="font-mono font-semibold text-ink">{fmtTok(usageStats.totalTok)} tokens</span>
			</div>
		</div>
	);
}

export function HudCostPanel({ usageStats }: { usageStats: HudUsageStats }) {
	const totalCost = usageStats.totalCost;
	if (totalCost === undefined) return null;
	const totalLabel = usageStats.scope === "conversation" ? "Conversation total" : "Session Total";
	return (
		<div>
			<div className="flex items-center justify-between gap-2">
				<span className="text-ui font-semibold text-ink">Cost Breakdown</span>
			</div>
			{usageStats.costRows.length > 0 && (
				<HudProportionalBar
					items={usageStats.costRows.map((r) => ({ key: r.label, val: r.cost, color: r.color }))}
					total={totalCost}
				/>
			)}
			{usageStats.costRows.length > 0 && (
				<div className="mt-2 space-y-0.5 text-meta tnum">
					{usageStats.costRows.map((row) => (
						<HudBreakdownRow
							key={row.label}
							color={row.color}
							label={row.label}
							right={
								<span className="inline-flex items-baseline gap-2.5 font-mono text-meta">
									<span className="text-subtle">{totalCost > 0 ? Math.round((row.cost / totalCost) * 100) : 0}%</span>
									<span className="w-12 text-right font-medium text-ink">{fmtCost(row.cost)}</span>
								</span>
							}
						/>
					))}
				</div>
			)}
			<div className="mt-2.5 space-y-1 border-t border-line pt-2 text-meta tnum">
				{usageStats.cacheSaved !== undefined && usageStats.cacheSaved > 0 && (
					<div className="flex items-center justify-between">
						<span className="text-subtle">Cache Savings</span>
						<span className="font-mono font-medium text-green">-{fmtCost(usageStats.cacheSaved)}</span>
					</div>
				)}
				<div className="flex items-center justify-between">
					<span className="text-subtle">{totalLabel}</span>
					<span className="font-mono font-semibold text-ink">{fmtCost(totalCost)}</span>
				</div>
			</div>
		</div>
	);
}
