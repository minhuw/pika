import { X } from "lucide-react";
import { useMemo } from "react";
import { UI_ICON_STROKE } from "../../../components/icons";
import { cx } from "../../../components/ui";
import { sanitize } from "../../contract";
import { fmtDurationMs, type AgentToolStatsTelemetry, type AgentTurnTelemetry } from "./types";

export interface ToolStatsPopoverProps {
	toolStats?: AgentToolStatsTelemetry;
	turns?: readonly AgentTurnTelemetry[];
	onSelectHotspot?: (callId: string) => void;
	onClose: () => void;
	onMouseEnter?: () => void;
	onMouseLeave?: () => void;
	className?: string;
}

function toolAccentVar(name: string, isError?: boolean): string {
	if (isError) return "var(--color-red)";
	const lower = name.toLowerCase();
	if (lower.includes("subagent") || lower.includes("agent") || lower.includes("herder") || lower.includes("council")) {
		return "var(--color-hud-agent)";
	}
	if (lower.includes("bash") || lower.includes("shell") || lower.includes("process")) {
		return "var(--color-blue)";
	}
	if (lower.includes("edit") || lower.includes("write") || lower.includes("relay") || lower.includes("mem")) {
		return "var(--color-green)";
	}
	return "var(--color-subtle)";
}

export function ToolStatsPopover({
	toolStats,
	turns,
	onSelectHotspot,
	onClose,
	onMouseEnter,
	onMouseLeave,
	className,
}: ToolStatsPopoverProps) {
	const totalCalls = toolStats?.totalCalls ?? 0;
	const totalDurationMs = toolStats?.totalDurationMs ?? 0;
	const byTool = toolStats?.byTool ?? [];
	const hotspots = toolStats?.hotspots ?? [];

	const wallSplit = useMemo(() => {
		let ttftMs = 0;
		let thinkingMs = 0;
		let outputMs = 0;
		let toolMs = 0;
		for (const turn of turns ?? []) {
			ttftMs += Math.max(0, turn.ttftMs);
			thinkingMs += Math.max(0, turn.thinkingMs);
			outputMs += Math.max(0, turn.outputMs);
			toolMs += Math.max(0, turn.toolMs);
		}
		if (toolMs === 0 && totalDurationMs > 0) {
			toolMs = totalDurationMs;
		}
		const totalMs = ttftMs + thinkingMs + outputMs + toolMs;
		if (totalMs <= 0) return null;
		return {
			totalMs,
			ttftPct: Math.round((ttftMs / totalMs) * 100),
			thinkPct: Math.round((thinkingMs / totalMs) * 100),
			outPct: Math.round((outputMs / totalMs) * 100),
			toolPct: Math.round((toolMs / totalMs) * 100),
		};
	}, [turns, totalDurationMs]);

	const sortedTools = useMemo(() => [...byTool].sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls), [byTool]);

	return (
		<div
			onMouseEnter={onMouseEnter}
			onMouseLeave={onMouseLeave}
			className={cx("absolute right-0 bottom-full z-40 w-[min(480px,calc(100vw-24px))] pb-2", className)}
		>
			<div
				role="dialog"
				aria-label="Tool Execution and Latency"
				data-hud-tools-popover=""
				className="surface-popover hud-pop w-full rounded-[14px] border border-menu-line bg-float p-4 text-[12px] text-ink shadow-[var(--shadow-popover,var(--shadow-float))]"
			>
			<div className="flex items-center justify-between gap-2 border-b border-line pb-2.5">
				<div className="flex items-center gap-2">
					<span className="text-[13px] font-semibold text-ink">Tool Execution &amp; Latency</span>
					{totalCalls > 0 && (
						<span className="font-mono text-[11px] text-subtle tnum">
							{totalCalls} {totalCalls === 1 ? "call" : "calls"} {fmtDurationMs(totalDurationMs)}
						</span>
					)}
				</div>
				<button
					type="button"
					onClick={onClose}
					aria-label="Close Tool Execution and Latency"
					data-close-tool-stats=""
					className="flex size-6 items-center justify-center rounded-[6px] text-subtle transition-colors hover:bg-hover hover:text-ink"
				>
					<X size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
				</button>
			</div>

			{totalCalls === 0 && !wallSplit ? (
				<div
					className="mt-3 rounded-[8px] bg-soft px-3 py-3.5 text-center text-[12px] text-subtle"
					data-tool-stats-empty=""
				>
					No tool executions recorded in this session yet.
				</div>
			) : (
				<>
					{wallSplit && (
						<div className="mt-3 space-y-1.5" data-tool-wall-split="">
							<div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
								<span>
									Session Wall Time Split (<strong className="font-mono text-ink tnum">{fmtDurationMs(wallSplit.totalMs)}</strong>)
								</span>
								<span className="flex gap-2.5 font-mono text-[11px] tnum">
									<span>
										Tools <strong style={{ color: "var(--color-blue)" }}>{wallSplit.toolPct}%</strong>
									</span>
									<span>
										Thinking <strong style={{ color: "var(--color-hud-think)" }}>{wallSplit.thinkPct}%</strong>
									</span>
									<span>
										Output <strong className="text-ink">{wallSplit.outPct}%</strong>
									</span>
									<span>
										TTFT <strong style={{ color: "var(--color-yellow)" }}>{wallSplit.ttftPct}%</strong>
									</span>
								</span>
							</div>
							<div className="flex h-2 w-full gap-px overflow-hidden rounded-full bg-soft">
								{wallSplit.ttftPct > 0 && <div style={{ width: `${wallSplit.ttftPct}%`, background: "var(--color-yellow)" }} />}
								{wallSplit.thinkPct > 0 && <div style={{ width: `${wallSplit.thinkPct}%`, background: "var(--color-hud-think)" }} />}
								{wallSplit.outPct > 0 && <div style={{ width: `${wallSplit.outPct}%`, background: "var(--color-ink)" }} />}
								{wallSplit.toolPct > 0 && <div style={{ width: `${wallSplit.toolPct}%`, background: "var(--color-blue)" }} />}
							</div>
						</div>
					)}

					{sortedTools.length > 0 && (
						<div className="mt-3.5 space-y-1.5" data-tool-breakdown-list="">
							<div className="grid grid-cols-12 px-1.5 font-mono text-[11px] text-subtle">
								<span className="col-span-3">Tool</span>
								<span className="col-span-4">Time Share</span>
								<span className="col-span-2 text-right">Calls</span>
								<span className="col-span-3 text-right">Total / Avg</span>
							</div>
							<div className="space-y-0.5 font-mono text-[11px] tnum">
								{sortedTools.map((entry) => {
									const sharePct = totalDurationMs > 0 ? Math.max(2, Math.round((entry.totalMs / totalDurationMs) * 100)) : 0;
									const avgMs = entry.calls > 0 ? entry.totalMs / entry.calls : 0;
									return (
										<div
											key={entry.name}
											data-tool-stat-row={entry.name}
											className="grid grid-cols-12 items-center rounded-[6px] px-1.5 py-1 transition-colors hover:bg-hover"
										>
											<span className="col-span-3 truncate font-medium text-ink">{sanitize(entry.name)}</span>
											<div className="col-span-4 pr-2">
												<div className="h-1.5 w-full overflow-hidden rounded-full bg-soft">
													<div
														className="h-full rounded-full"
														style={{ width: `${sharePct}%`, background: toolAccentVar(entry.name) }}
													/>
												</div>
											</div>
											<span className="col-span-2 text-right text-muted">
												{entry.calls}
												{entry.errors > 0 && (
													<span className="ml-1" style={{ color: "var(--color-red)" }}>
														({entry.errors} err)
													</span>
												)}
											</span>
											<span className="col-span-3 text-right">
												<strong className="text-ink">{fmtDurationMs(entry.totalMs)}</strong>{" "}
												<span className="text-subtle">/ {fmtDurationMs(avgMs)}</span>
											</span>
										</div>
									);
								})}
							</div>
						</div>
					)}

					{hotspots.length > 0 && (
						<div className="mt-3 border-t border-line pt-2.5" data-tool-hotspots="">
							<div className="mb-1.5 font-mono text-[11px] text-subtle">Slowest Hotspots</div>
							<div className="space-y-0.5 font-mono text-[11px] tnum">
								{hotspots.map((spot) => (
									<button
										key={spot.callId}
										type="button"
										onClick={() => onSelectHotspot?.(spot.callId)}
										data-tool-hotspot={spot.callId}
										className="flex w-full items-center justify-between gap-2 rounded-[6px] px-1.5 py-1 text-left transition-colors hover:bg-hover"
									>
										<span className="min-w-0 truncate">
											<span style={{ color: toolAccentVar(spot.name, spot.isError) }}>
												{sanitize(spot.name)}
												{spot.isError ? " (err)" : ""}
											</span>{" "}
											<span className="text-muted">{sanitize(spot.summary)}</span>
										</span>
										<span
											className="shrink-0 font-semibold"
											style={{ color: spot.isError ? "var(--color-red)" : "var(--color-ink)" }}
										>
											{fmtDurationMs(spot.durationMs)}
										</span>
									</button>
								))}
							</div>
						</div>
					)}
				</>
			)}
			</div>
		</div>
	);
}
