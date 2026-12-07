import { X } from "lucide-react";
import { useMemo, useState } from "react";
import { UI_ICON_STROKE } from "../../../components/icons";
import { cx } from "../../../components/ui";
import { fmtCost, fmtDurationMs, fmtTok, type AgentTurnTelemetry } from "./types";

export interface WaterfallPopoverProps {
	turns?: readonly AgentTurnTelemetry[];
	onClose: () => void;
	onMouseEnter?: () => void;
	onMouseLeave?: () => void;
	className?: string;
}

function buildTurnDetail(turn: AgentTurnTelemetry): string {
	if (turn.detail?.trim()) return turn.detail;
	const parts: string[] = [`Turn #${turn.turnIndex}`];
	parts.push(`TTFT ${fmtDurationMs(turn.ttftMs)}`);
	if (turn.thinkingMs > 0) {
		const thinkTok = turn.thinkingTokens ? ` (${fmtTok(turn.thinkingTokens)})` : "";
		parts.push(`Thinking ${fmtDurationMs(turn.thinkingMs)}${thinkTok}`);
	}
	if (turn.outputMs > 0) {
		const tps = turn.tokensPerSec ? ` (${Math.round(turn.tokensPerSec)} tok/s)` : "";
		parts.push(`Output ${fmtDurationMs(turn.outputMs)}${tps}`);
	}
	if (turn.toolMs > 0 || turn.toolCount > 0) {
		const count = turn.toolCount > 0 ? ` (${turn.toolCount})` : "";
		parts.push(`Tools ${fmtDurationMs(turn.toolMs)}${count}`);
	}
	if (typeof turn.costUsd === "number" && Number.isFinite(turn.costUsd) && turn.costUsd > 0) {
		parts.push(fmtCost(turn.costUsd));
	}
	return parts.join("  ");
}

export function WaterfallPopover({ turns, onClose, onMouseEnter, onMouseLeave, className }: WaterfallPopoverProps) {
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
			if (typeof turn.tokensPerSec === "number" && Number.isFinite(turn.tokensPerSec) && turn.tokensPerSec > 0) {
				tpsVals.push(turn.tokensPerSec);
			}
			if (typeof turn.ttftMs === "number" && Number.isFinite(turn.ttftMs) && turn.ttftMs >= 0) {
				ttftVals.push(turn.ttftMs);
			}
		}
		const avgTps = tpsVals.length > 0 ? Math.round(tpsVals.reduce((sum, v) => sum + v, 0) / tpsVals.length) : undefined;
		ttftVals.sort((a, b) => a - b);
		const p50TtftMs = ttftVals.length > 0 ? ttftVals[Math.floor(ttftVals.length / 2)] : undefined;
		return { maxMs, avgTps, p50TtftMs };
	}, [list]);

	const hoveredTurn = hoveredId ? list.find((t) => t.id === hoveredId) : undefined;

	return (
		<div
			onMouseEnter={onMouseEnter}
			onMouseLeave={onMouseLeave}
			className={cx("absolute bottom-full left-0 z-40 w-[min(540px,calc(100vw-24px))] pb-2", className)}
		>
			<div
				role="dialog"
				aria-label="Live Turn Waterfall"
				data-hud-waterfall-popover=""
				className="surface-popover hud-pop w-full rounded-[14px] border border-menu-line bg-float p-4 text-[12px] text-ink shadow-[var(--shadow-popover,var(--shadow-float))]"
			>
			<div className="flex items-center justify-between gap-2 border-b border-line pb-2.5">
				<div className="flex items-center gap-2">
					<span className="text-[13px] font-semibold text-ink">Live Turn Waterfall</span>
					<span className="font-mono text-[11px] text-subtle">
						{list.length > 0 ? "hover any segment to inspect step" : "no turns recorded yet"}
					</span>
				</div>
				<button
					type="button"
					onClick={onClose}
					aria-label="Close Live Turn Waterfall"
					data-close-waterfall=""
					className="flex size-6 items-center justify-center rounded-[6px] text-subtle transition-colors hover:bg-hover hover:text-ink"
				>
					<X size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
				</button>
			</div>

			<div className="mt-2.5 flex flex-wrap items-center gap-3 text-[11px] text-muted">
				<span className="inline-flex items-center gap-1.5">
					<span className="size-2 rounded-full" style={{ background: "var(--color-yellow)" }} />
					TTFT
				</span>
				<span className="inline-flex items-center gap-1.5">
					<span className="size-2 rounded-full" style={{ background: "var(--color-hud-think)" }} />
					Thinking
				</span>
				<span className="inline-flex items-center gap-1.5">
					<span className="size-2 rounded-full" style={{ background: "var(--color-ink)" }} />
					Output
				</span>
				<span className="inline-flex items-center gap-1.5">
					<span className="size-2 rounded-full" style={{ background: "var(--color-blue)" }} />
					Tool Exec
				</span>
				{(stats.avgTps !== undefined || stats.p50TtftMs !== undefined) && (
					<span className="ml-auto flex gap-3 font-mono text-[11px] text-subtle tnum">
						{stats.avgTps !== undefined && <span>avg {stats.avgTps} tok/s</span>}
						{stats.p50TtftMs !== undefined && <span>p50 TTFT {fmtDurationMs(stats.p50TtftMs)}</span>}
					</span>
				)}
			</div>

			{list.length === 0 ? (
				<div
					className="mt-3 rounded-[8px] bg-soft px-3 py-3.5 text-center text-[12px] text-subtle"
					data-waterfall-empty=""
				>
					Send a prompt to inspect per-turn TTFT, thinking, output, and tool timing.
				</div>
			) : (
				<>
					<div className="mt-2.5 max-h-[220px] space-y-1 overflow-y-auto font-mono text-[11px] tnum" data-waterfall-list="">
						{list.map((turn) => {
							const totMs =
								Math.max(0, turn.ttftMs) +
								Math.max(0, turn.thinkingMs) +
								Math.max(0, turn.outputMs) +
								Math.max(0, turn.toolMs);
							const widthOf = (ms: number) => (ms > 0 ? `${Math.max(2, (ms / stats.maxMs) * 100).toFixed(1)}%` : "0%");
							return (
								<button
									type="button"
									key={turn.id}
									data-waterfall-row={turn.id}
									onMouseEnter={() => setHoveredId(turn.id)}
									onFocus={() => setHoveredId(turn.id)}
									className="flex w-full cursor-default items-center gap-2 rounded-[6px] px-2 py-1 text-left transition-colors outline-none hover:bg-hover focus-visible:bg-hover"
								>
									<span className="w-14 shrink-0 text-muted">Turn #{turn.turnIndex}</span>
									<div className="flex h-2 flex-1 items-center gap-[2px] overflow-hidden rounded-full bg-soft">
										{turn.ttftMs > 0 && <div className="h-full rounded-full" style={{ width: widthOf(turn.ttftMs), background: "var(--color-yellow)" }} />}
										{turn.thinkingMs > 0 && (
											<div className="h-full rounded-full" style={{ width: widthOf(turn.thinkingMs), background: "var(--color-hud-think)" }} />
										)}
										{turn.outputMs > 0 && <div className="h-full rounded-full" style={{ width: widthOf(turn.outputMs), background: "var(--color-ink)" }} />}
										{turn.toolMs > 0 && <div className="h-full rounded-full" style={{ width: widthOf(turn.toolMs), background: "var(--color-blue)" }} />}
									</div>
									<span className="w-12 shrink-0 text-right text-subtle">{fmtDurationMs(totMs)}</span>
									<span className="w-14 shrink-0 text-right text-ink">
										{turn.tokensPerSec ? `${Math.round(turn.tokensPerSec)} t/s` : "—"}
									</span>
								</button>
							);
						})}
					</div>

					<div
						className="mt-3 rounded-[8px] bg-soft px-3 py-2 font-mono text-[11px] text-muted tnum"
						data-waterfall-detail=""
					>
						{hoveredTurn
							? buildTurnDetail(hoveredTurn)
							: "Hover any turn or phase bar above to inspect exact TTFT, thinking tokens, tool execution time, and cost."}
					</div>
				</>
			)}
			</div>
		</div>
	);
}
