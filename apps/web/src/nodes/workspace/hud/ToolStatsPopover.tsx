import { useMemo } from "react";
import { cx } from "../../../components/ui";
import { sanitize } from "../../contract";
import { fmtDurationMs, TURN_WALL_PHASES, type AgentToolStatsTelemetry, type AgentTurnTelemetry } from "./types";

export interface ToolStatsPopoverProps {
	toolStats?: AgentToolStatsTelemetry;
	turns?: readonly AgentTurnTelemetry[];
	onSelectHotspot?: (callId: string) => void;
	onClose?: () => void;
	className?: string;
}

const SHELL_TOOL_RE = /^(?:bash|sh|zsh|shell|exec|run)$/i;
const LEADING_CD_RE = /^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s*/;

/** Strips repeated leading `cd <dir> && ` boilerplate from shell hotspot summaries so the real command stands out. */
export function cleanHotspotSummary(toolName: string, rawSummary: string): string {
	let text = sanitize(rawSummary).replace(/\s+/g, " ").trim();
	if (!text || !SHELL_TOOL_RE.test(toolName.trim())) return text;
	while (LEADING_CD_RE.test(text)) {
		const next = text.replace(LEADING_CD_RE, "").trim();
		if (!next) break;
		text = next;
	}
	return text;
}

export function ToolStatsPopover({ toolStats, turns, onSelectHotspot, className }: ToolStatsPopoverProps) {
	const totalCalls = toolStats?.totalCalls ?? 0;
	const errorCount = toolStats?.errorCount ?? 0;
	const totalDurationMs = toolStats?.totalDurationMs ?? 0;
	const byTool = toolStats?.byTool ?? [];
	const hotspots = toolStats?.hotspots ?? [];

	const wallSplit = useMemo(() => {
		const totals = { ttftMs: 0, thinkingMs: 0, outputMs: 0, toolMs: 0 };
		for (const turn of turns ?? []) {
			totals.ttftMs += Math.max(0, turn.ttftMs);
			totals.thinkingMs += Math.max(0, turn.thinkingMs);
			totals.outputMs += Math.max(0, turn.outputMs);
			totals.toolMs += Math.max(0, turn.toolMs);
		}
		if (totals.toolMs === 0 && totalDurationMs > 0) totals.toolMs = totalDurationMs;
		const totalMs = totals.ttftMs + totals.thinkingMs + totals.outputMs + totals.toolMs;
		if (totalMs <= 0) return null;
		const phases = TURN_WALL_PHASES.map((phase) => {
			const ms = totals[phase.key];
			const share = (ms / totalMs) * 100;
			return { ...phase, ms, share, pct: Math.round(share) };
		});
		const visiblePhases = phases.filter((p) => p.ms > 0);
		return { totalMs, phases, visiblePhases: visiblePhases.length > 0 ? visiblePhases : phases };
	}, [turns, totalDurationMs]);

	const sortedTools = useMemo(() => [...byTool].sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls), [byTool]);
	const showShareBar = sortedTools.length > 1;

	return (
		<div className={className}>
			<div className="flex items-baseline justify-between gap-2">
				<span className="text-[13px] font-semibold text-ink">Tools</span>
				{totalCalls > 0 && (
					<span className="inline-flex items-baseline gap-2 font-mono text-[11px] tnum">
						<span className="text-subtle">
							{totalCalls} {totalCalls === 1 ? "call" : "calls"}
						</span>
						{errorCount > 0 && <span className="font-medium text-red">{errorCount} err</span>}
						<span className="font-medium text-ink">{fmtDurationMs(totalDurationMs)}</span>
					</span>
				)}
			</div>

			{totalCalls === 0 && !wallSplit ? (
				<div className="mt-2.5 rounded-[6px] bg-soft px-2.5 py-2 text-center text-[11px] text-subtle" data-tool-stats-empty="">
					No tool executions recorded yet.
				</div>
			) : (
				<>
					{wallSplit && (
						<div className="mt-2.5" data-tool-wall-split="">
							<div className="flex items-baseline justify-between gap-2 text-[11px]">
								<span className="text-subtle">Wall time</span>
								<span className="font-mono font-medium text-ink tnum">{fmtDurationMs(wallSplit.totalMs)}</span>
							</div>
							<div className="mt-1.5 flex h-[6px] w-full gap-px overflow-hidden rounded-[2px] bg-soft">
								{wallSplit.phases.map((phase) =>
									phase.ms > 0 ? (
										<div
											key={phase.key}
											className="h-full min-w-[2px]"
											style={{ width: `${phase.share.toFixed(2)}%`, background: phase.color, opacity: phase.opacity }}
										/>
									) : null,
								)}
							</div>
							<div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
								{wallSplit.visiblePhases.map((phase) => (
									<span key={phase.key} className="inline-flex items-center gap-1.5">
										<span className="inline-block size-[6px] shrink-0 rounded-[1.5px]" style={{ background: phase.color, opacity: phase.opacity }} />
										<span className="text-muted">{phase.label}</span>
										<span className="font-mono font-medium text-ink tnum">{phase.ms > 0 && phase.pct === 0 ? "<1%" : `${phase.pct}%`}</span>
									</span>
								))}
							</div>
						</div>
					)}

					{sortedTools.length > 0 && (
						<div className={cx("mt-2.5", wallSplit && "border-t border-line pt-2.5")} data-tool-breakdown-list="">
							<div className="mb-1 flex items-center gap-2 text-[11px] text-subtle">
								<span className="min-w-0 flex-1">Tool</span>
								{showShareBar && <span className="w-11 shrink-0" aria-hidden="true" />}
								<span className="w-9 shrink-0 text-right">Calls</span>
								<span className="w-12 shrink-0 text-right">Total</span>
								<span className="w-12 shrink-0 text-right">Avg</span>
							</div>
							<div className="space-y-0.5">
								{sortedTools.map((entry) => {
									const sharePct = totalDurationMs > 0 ? Math.max(4, Math.round((entry.totalMs / totalDurationMs) * 100)) : 0;
									return (
										<div
											key={entry.name}
											data-tool-stat-row={entry.name}
											className="-mx-1.5 flex items-center gap-2 rounded-[6px] px-1.5 py-1 transition-colors hover:bg-hover"
										>
											<span className="flex min-w-0 flex-1 items-center gap-1.5">
												<span className="truncate text-[12px] font-medium text-ink">{sanitize(entry.name)}</span>
												{entry.errors > 0 && (
													<span className="shrink-0 rounded-[4px] bg-red-soft px-1 py-px font-mono text-[11px] font-medium text-red tnum">
														{entry.errors} err
													</span>
												)}
											</span>
											{showShareBar && (
												<div className="h-[4px] w-11 shrink-0 overflow-hidden rounded-[1.5px] bg-soft" aria-hidden="true">
													<div className="h-full rounded-[1.5px] bg-ink/30" style={{ width: `${sharePct}%` }} />
												</div>
											)}
											<span className="w-9 shrink-0 text-right font-mono text-[11px] text-muted tnum">{entry.calls}</span>
											<span className="w-12 shrink-0 text-right font-mono text-[11px] font-medium text-ink tnum">{fmtDurationMs(entry.totalMs)}</span>
											<span className="w-12 shrink-0 text-right font-mono text-[11px] text-subtle tnum">
												{fmtDurationMs(entry.calls > 0 ? entry.totalMs / entry.calls : 0)}
											</span>
										</div>
									);
								})}
							</div>
						</div>
					)}

					{hotspots.length > 0 && (
						<div className="mt-2.5 border-t border-line pt-2.5" data-tool-hotspots="">
							<div className="mb-1 text-[11px] font-medium text-subtle">Slowest</div>
							<div className="space-y-0.5">
								{hotspots.map((spot) => {
									const rawSummary = sanitize(spot.summary);
									const displaySummary = cleanHotspotSummary(spot.name, spot.summary);
									return (
										<button
											key={spot.callId}
											type="button"
											onClick={() => onSelectHotspot?.(spot.callId)}
											data-tool-hotspot={spot.callId}
											title={rawSummary || undefined}
											className="group -mx-1.5 flex w-[calc(100%+12px)] items-center gap-2 rounded-[6px] px-1.5 py-1 text-left transition-colors outline-none hover:bg-hover focus-visible:bg-hover"
										>
											<span
												className={cx(
													"shrink-0 rounded-[4px] px-1.5 py-px font-mono text-[11px]",
													spot.isError ? "bg-red-soft font-medium text-red" : "bg-soft text-muted",
												)}
											>
												{sanitize(spot.name)}
												{spot.isError ? " err" : ""}
											</span>
											<span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted transition-colors group-hover:text-ink">
												{displaySummary}
											</span>
											<span
												className={cx(
													"shrink-0 font-mono text-[11px] font-medium tnum",
													spot.isError ? "text-red" : "text-ink",
												)}
											>
												{fmtDurationMs(spot.durationMs)}
											</span>
										</button>
									);
								})}
							</div>
						</div>
					)}
				</>
			)}
		</div>
	);
}
