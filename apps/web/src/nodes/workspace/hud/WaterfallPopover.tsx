import { useMemo, useState } from "react";
import { cx } from "../../../components/ui";
import { fmtCost, fmtDurationMs, fmtTok, TURN_WALL_PHASES, type AgentTurnTelemetry } from "./types";

export interface WaterfallPopoverProps {
	turns?: readonly AgentTurnTelemetry[];
	onClose?: () => void;
	className?: string;
}

function buildTurnDetailParts(turn: AgentTurnTelemetry): readonly string[] {
	const parts: string[] = [`TTFT ${fmtDurationMs(turn.ttftMs)}`];
	if (turn.thinkingMs > 0) parts.push(`Thinking ${fmtDurationMs(turn.thinkingMs)}${turn.thinkingTokens ? ` (${fmtTok(turn.thinkingTokens)})` : ""}`);
	if (turn.outputMs > 0) parts.push(`Output ${fmtDurationMs(turn.outputMs)}${turn.tokensPerSec ? ` (${Math.round(turn.tokensPerSec)} tok/s)` : ""}`);
	if (turn.toolMs > 0 || turn.toolCount > 0) parts.push(`Tools ${fmtDurationMs(turn.toolMs)}${turn.toolCount > 0 ? ` (${turn.toolCount})` : ""}`);
	if (typeof turn.costUsd === "number" && Number.isFinite(turn.costUsd) && turn.costUsd > 0) parts.push(fmtCost(turn.costUsd));
	return parts;
}

export function WaterfallPopover({ turns, className }: WaterfallPopoverProps) {
	const list = turns ?? [];
	const [hoveredId, setHoveredId] = useState<string | null>(null);

	const stats = useMemo(() => {
		if (list.length === 0) return { maxMs: 1, avgTps: undefined, p50TtftMs: undefined };
		let maxMs = 1;
		const tpsVals: number[] = [];
		const ttftVals: number[] = [];
		for (const turn of list) {
			const tot = Math.max(0, turn.ttftMs) + Math.max(0, turn.thinkingMs) + Math.max(0, turn.outputMs) + Math.max(0, turn.toolMs);
			if (tot > maxMs) maxMs = tot;
			if (typeof turn.tokensPerSec === "number" && Number.isFinite(turn.tokensPerSec) && turn.tokensPerSec > 0) tpsVals.push(turn.tokensPerSec);
			if (typeof turn.ttftMs === "number" && Number.isFinite(turn.ttftMs) && turn.ttftMs >= 0) ttftVals.push(turn.ttftMs);
		}
		ttftVals.sort((a, b) => a - b);
		return {
			maxMs,
			avgTps: tpsVals.length > 0 ? Math.round(tpsVals.reduce((s, v) => s + v, 0) / tpsVals.length) : undefined,
			p50TtftMs: ttftVals.length > 0 ? ttftVals[Math.floor(ttftVals.length / 2)] : undefined,
		};
	}, [list]);

	const activeTurn = (hoveredId ? list.find((t) => t.id === hoveredId) : undefined) ?? list[list.length - 1];

	return (
		<div className={className}>
			<div className="flex items-baseline justify-between gap-2">
				<span className="text-[13px] font-semibold text-ink">Turns</span>
				{(stats.avgTps !== undefined || stats.p50TtftMs !== undefined) && (
					<span className="inline-flex items-baseline gap-2.5 font-mono text-[11px] text-subtle tnum">
						{stats.avgTps !== undefined && (
							<span>
								avg <span className="font-medium text-ink">{stats.avgTps}</span> tok/s
							</span>
						)}
						{stats.p50TtftMs !== undefined && (
							<span>
								p50 <span className="font-medium text-ink">{fmtDurationMs(stats.p50TtftMs)}</span>
							</span>
						)}
					</span>
				)}
			</div>

			{list.length === 0 ? (
				<div className="mt-2.5 rounded-[6px] bg-soft px-2.5 py-2 text-center text-[11px] text-subtle" data-waterfall-empty="">
					No turns recorded yet.
				</div>
			) : (
				<>
					<div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted">
						{TURN_WALL_PHASES.map((phase) => (
							<span key={phase.key} className="inline-flex items-center gap-1.5">
								<span className="inline-block size-[6px] shrink-0 rounded-[1.5px]" style={{ background: phase.color, opacity: phase.opacity }} />
								<span>{phase.label}</span>
							</span>
						))}
					</div>

					<div className="mt-2 max-h-[210px] space-y-0.5 overflow-y-auto -mx-1.5 px-1.5" data-waterfall-list="">
						{list.map((turn) => {
							const totMs = Math.max(0, turn.ttftMs) + Math.max(0, turn.thinkingMs) + Math.max(0, turn.outputMs) + Math.max(0, turn.toolMs);
							const isSelected = activeTurn?.id === turn.id;
							return (
								<button
									type="button"
									key={turn.id}
									aria-label={`Turn #${turn.turnIndex}`}
									data-waterfall-row={turn.id}
									onMouseEnter={() => setHoveredId(turn.id)}
									onFocus={() => setHoveredId(turn.id)}
									className={cx(
										"flex w-full cursor-default items-center gap-2 rounded-[6px] px-1.5 py-1 text-left transition-colors outline-none hover:bg-hover focus-visible:bg-hover",
										isSelected && "bg-hover",
									)}
								>
									<span className="w-8 shrink-0 font-mono text-[11px] text-muted tnum">#{turn.turnIndex}</span>
									<div className="flex h-[6px] flex-1 items-center gap-px overflow-hidden rounded-[2px] bg-soft">
										{TURN_WALL_PHASES.map((phase) =>
											turn[phase.key] > 0 ? (
												<div
													key={phase.key}
													className="h-full min-w-[2px] first:rounded-l-[2px] last:rounded-r-[2px]"
													style={{
														width: `${((turn[phase.key] / stats.maxMs) * 100).toFixed(2)}%`,
														background: phase.color,
														opacity: phase.opacity,
													}}
												/>
											) : null,
										)}
									</div>
									<span className="w-11 shrink-0 text-right font-mono text-[11px] text-subtle tnum">{fmtDurationMs(totMs)}</span>
									<span className="w-14 shrink-0 text-right font-mono text-[11px] font-medium text-ink tnum">
										{turn.tokensPerSec ? `${Math.round(turn.tokensPerSec)} t/s` : "—"}
									</span>
								</button>
							);
						})}
					</div>

					{activeTurn && (
						<div className="mt-2.5 border-t border-line pt-2 font-mono text-[11px] text-muted tnum" data-waterfall-detail="">
							{activeTurn.detail?.trim() ? (
								activeTurn.detail
							) : (
								<div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
									<span className="font-medium text-ink">Turn #{activeTurn.turnIndex}</span>
									{buildTurnDetailParts(activeTurn).map((part) => (
										<span key={part}>{part}</span>
									))}
								</div>
							)}
						</div>
					)}
				</>
			)}
		</div>
	);
}
