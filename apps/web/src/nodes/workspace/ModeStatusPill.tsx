import { Check, ChevronDown, Crosshair, Layers, Zap } from "lucide-react";
import { useMemo } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { cx } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../components/ui-shadcn/dropdown-menu";
import { useOptionalTargetAgentStream, type AgentStreamTarget } from "./AgentStreamContext";
import { summarizeSwarmBoard } from "./swarm-board";

const RUNTIME_MODE_INFO: Readonly<Record<string, { label: string; description: string }>> = {
	goal: {
		label: "Goal",
		description: "Goal mode is active — autonomous multi-step execution toward the stated objective.",
	},
	herder: {
		label: "Herder",
		description: "Herder workflow is active — structured plan, execution, and verification run.",
	},
	swarm: {
		label: "Swarm",
		description: "Swarm mode is active — collaborating with peer agents on the shared message board.",
	},
};

function runtimeModeMeta(mode: string): { label: string; description: string } {
	const known = RUNTIME_MODE_INFO[mode];
	if (known) return known;
	const label = mode.length > 0 ? mode[0]!.toUpperCase() + mode.slice(1) : mode;
	return { label, description: `Runtime mode "${mode}" is active in this session.` };
}

function ModeGlyph({ selfdrive }: { selfdrive: boolean }) {
	return selfdrive ? (
		<Zap size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="shrink-0 text-accent" />
	) : (
		<Crosshair size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="shrink-0 text-muted" />
	);
}

function CheckGlyph() {
	return <Check size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="shrink-0" />;
}

function ChevronGlyph() {
	return <ChevronDown size={11} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="shrink-0 opacity-65" />;
}

export interface ModeStatusPillProps {
	/** Live session modes reported by `agent-host` (e.g. `["selfdrive", "goal", "herder", "swarm"]`). */
	sessionModes?: readonly string[];
	/** Optional explicit controlled override for Selfdrive (useful before session spawn, e.g. in `DraftThreadView`). */
	selfdrive?: boolean;
	onToggleSelfdrive?: (nextEnabled: boolean) => void;
	/** Optional handler to toggle Swarm coordination mode (`/swarm on` / `/swarm off`). */
	onToggleSwarm?: (nextEnabled: boolean) => void;
	/** Optional latest Swarm Board snapshot (from `AgentThreadState.swarmBoard` or live `AgentStreamStore`). */
	swarmBoard?: Record<string, unknown>;
	/** Optional click handler for the Swarm status chip (opens the floating Inspector Swarm Board). */
	onOpenSwarmBoard?: () => void;
	/** Optional isolated stream target so live `swarm_board` card updates reflect without root re-renders. */
	streamTarget?: AgentStreamTarget;
	/** Shows a subtle bottom hairline sweep when a selfdrive toggle mutation exceeds 350ms in flight. */
	syncing?: boolean;
	disabled?: boolean;
	side?: "top" | "bottom";
	align?: "start" | "center" | "end";
	className?: string;
}

/**
 * Native Pika execution mode selector built on Base UI `DropdownMenu`.
 * Toggles between Interactive (default) and Selfdrive (autonomous with standing-approval guards),
 * optionally toggles Swarm coordination mode, and renders quiet neutral-framed indicator chips
 * for active runtime modes (`goal`, `herder`, `swarm` with live doing/blocked card counts).
 */
export function ModeStatusPill({
	sessionModes,
	selfdrive,
	onToggleSelfdrive,
	onToggleSwarm,
	swarmBoard: propSwarmBoard,
	onOpenSwarmBoard,
	streamTarget,
	syncing = false,
	disabled = false,
	side = "top",
	align = "start",
	className,
}: ModeStatusPillProps) {
	const stream = useOptionalTargetAgentStream(true, streamTarget);
	const effectiveSwarmBoard = stream?.swarmBoard ?? propSwarmBoard;
	const swarmSummary = useMemo(() => summarizeSwarmBoard(effectiveSwarmBoard), [effectiveSwarmBoard]);

	const normalizedModes = useMemo(() => {
		const out: string[] = [];
		const seen = new Set<string>();
		for (const raw of sessionModes ?? []) {
			const clean = raw.trim().toLowerCase();
			if (!clean || seen.has(clean)) continue;
			seen.add(clean);
			out.push(clean);
		}
		return out;
	}, [sessionModes]);

	const isSelfdrive = selfdrive ?? normalizedModes.includes("selfdrive");
	const isSwarm = normalizedModes.includes("swarm");
	const showSwarmChip = isSwarm || swarmSummary.total > 0;
	const otherModes = useMemo(
		() => normalizedModes.filter((mode) => mode !== "selfdrive" && mode !== "interactive" && mode !== "swarm"),
		[normalizedModes],
	);

	const modeLabel = isSelfdrive ? "Selfdrive" : "Interactive";
	const swarmBadgeText =
		swarmSummary.blocked > 0
			? `${swarmSummary.blocked} blocked`
			: swarmSummary.doing > 0
				? `${swarmSummary.doing} doing`
				: swarmSummary.todo > 0
					? `${swarmSummary.todo} todo`
					: swarmSummary.failed > 0
						? `${swarmSummary.failed} failed`
						: swarmSummary.done > 0
							? `${swarmSummary.done} done`
							: swarmSummary.total > 0
								? `${swarmSummary.total} settled`
								: undefined;

	const swarmTooltip = useMemo(() => {
		const parts: string[] = [];
		if (swarmSummary.blocked > 0) parts.push(`${swarmSummary.blocked} blocked`);
		if (swarmSummary.doing > 0) parts.push(`${swarmSummary.doing} doing`);
		if (swarmSummary.todo > 0) parts.push(`${swarmSummary.todo} todo`);
		if (swarmSummary.settled > 0) parts.push(`${swarmSummary.settled} settled`);
		const base = isSwarm ? RUNTIME_MODE_INFO.swarm!.description : "Swarm board snapshot from this session.";
		const details = parts.length > 0 ? ` (${parts.join(", ")})` : "";
		return onOpenSwarmBoard ? `${base}${details} — click to open board` : `${base}${details}`;
	}, [isSwarm, onOpenSwarmBoard, swarmSummary]);

	return (
		<div className={cx("inline-flex items-center gap-1", className)} data-mode-bar="">
			<DropdownMenu>
				<DropdownMenuTrigger
					type="button"
					disabled={disabled || (!onToggleSelfdrive && !onToggleSwarm)}
					aria-label={`Mode: ${modeLabel}`}
					data-mode-pill=""
					data-mode={isSelfdrive ? "selfdrive" : "interactive"}
					data-tip={
						isSelfdrive
							? "Selfdrive mode — autonomous execution with standing-approval guards"
							: "Interactive mode — asks before guarded approvals"
					}
					className={cx(
						"relative inline-flex h-[28px] items-center gap-1.5 overflow-hidden rounded-[6px] px-2 text-[13px] ws-ghost outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45",
						isSelfdrive && "bg-[var(--ws-active,var(--color-hover))] text-ink",
					)}
				>
					{syncing && (
						<span
							aria-hidden="true"
							data-mode-syncing-hairline=""
							className="pika-hairline-sweep pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px]"
						/>
					)}
					<ModeGlyph selfdrive={isSelfdrive} />
					<span className={cx("truncate", isSelfdrive && "font-medium")}>{modeLabel}</span>
					<ChevronGlyph />
				</DropdownMenuTrigger>
				<DropdownMenuContent side={side} align={align} sideOffset={6} className="min-w-[235px]" data-mode-menu="">
					<DropdownMenuGroup>
						<DropdownMenuLabel>Execution mode</DropdownMenuLabel>
						<DropdownMenuItem
							onClick={() => {
								if (isSelfdrive) onToggleSelfdrive?.(false);
							}}
							data-mode-option="interactive"
							data-selected={!isSelfdrive ? "true" : undefined}
						>
							<DropdownMenuIcon>{!isSelfdrive ? <CheckGlyph /> : null}</DropdownMenuIcon>
							<span className={cx("shrink-0", !isSelfdrive && "font-medium")}>Interactive</span>
							<DropdownMenuHint className="ml-auto">Ask on approvals</DropdownMenuHint>
						</DropdownMenuItem>
						<DropdownMenuItem
							onClick={() => {
								if (!isSelfdrive) onToggleSelfdrive?.(true);
							}}
							data-mode-option="selfdrive"
							data-selected={isSelfdrive ? "true" : undefined}
						>
							<DropdownMenuIcon>{isSelfdrive ? <CheckGlyph /> : null}</DropdownMenuIcon>
							<span className={cx("shrink-0", isSelfdrive && "font-medium")}>Selfdrive</span>
							<DropdownMenuHint className="ml-auto">Autonomous guards</DropdownMenuHint>
						</DropdownMenuItem>
					</DropdownMenuGroup>
					{onToggleSwarm && (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuGroup>
								<DropdownMenuLabel>Coordination</DropdownMenuLabel>
								<DropdownMenuItem
									onClick={() => onToggleSwarm(!isSwarm)}
									data-mode-option="swarm"
									data-selected={isSwarm ? "true" : undefined}
								>
									<DropdownMenuIcon>{isSwarm ? <CheckGlyph /> : null}</DropdownMenuIcon>
									<span className={cx("shrink-0", isSwarm && "font-medium")}>Swarm</span>
									<DropdownMenuHint className="ml-auto">
										{swarmSummary.blocked > 0
											? `${swarmSummary.blocked} blocked`
											: swarmSummary.active > 0
												? `${swarmSummary.active} active`
												: "Background board"}
									</DropdownMenuHint>
								</DropdownMenuItem>
							</DropdownMenuGroup>
						</>
					)}
					{otherModes.length > 0 && (
						<>
							<DropdownMenuSeparator />
							<div className="px-2 py-1 text-[11px] text-subtle">
								Active modes: {otherModes.map((m) => runtimeModeMeta(m).label).join(", ")}
							</div>
						</>
					)}
				</DropdownMenuContent>
			</DropdownMenu>

			{showSwarmChip &&
				(onOpenSwarmBoard ? (
					<button
						type="button"
						onClick={onOpenSwarmBoard}
						aria-label={swarmBadgeText ? `Swarm: ${swarmBadgeText}` : "Swarm"}
						data-runtime-mode="swarm"
						data-swarm-chip=""
						data-swarm-blocked={swarmSummary.blocked > 0 ? swarmSummary.blocked : undefined}
						data-tip={swarmTooltip}
						className={cx(
							"inline-flex h-[24px] items-center gap-1 rounded-[6px] px-1.5 text-[11px] font-medium transition-colors duration-[120ms] outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
							swarmSummary.blocked > 0
								? "bg-yellow-soft text-yellow hover:opacity-85"
								: swarmSummary.doing > 0
									? "bg-[var(--ws-subtle,var(--color-soft))] text-ink hover:bg-[var(--ws-hover,var(--color-hover))]"
									: "bg-[var(--ws-subtle,var(--color-soft))] text-muted hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink",
						)}
					>
						<Layers size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="shrink-0 opacity-80" />
						<span>Swarm</span>
						{swarmBadgeText && (
							<span className={cx("tnum", swarmSummary.blocked > 0 ? "font-semibold" : "text-subtle")}>
								{swarmBadgeText}
							</span>
						)}
					</button>
				) : (
					<span
						role="status"
						aria-label={swarmBadgeText ? `Swarm: ${swarmBadgeText}` : `Swarm: ${RUNTIME_MODE_INFO.swarm!.description}`}
						data-runtime-mode="swarm"
						data-swarm-chip=""
						data-swarm-blocked={swarmSummary.blocked > 0 ? swarmSummary.blocked : undefined}
						data-tip={swarmTooltip}
						className={cx(
							"inline-flex h-[22px] items-center gap-1 rounded-[5px] px-1.5 text-[11px] font-medium select-none",
							swarmSummary.blocked > 0
								? "bg-yellow-soft text-yellow"
								: "bg-[var(--ws-subtle,var(--color-soft))] text-muted",
						)}
					>
						<Layers size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="shrink-0 opacity-80" />
						<span>Swarm</span>
						{swarmBadgeText && (
							<span className={cx("tnum", swarmSummary.blocked > 0 ? "font-semibold" : "text-subtle")}>
								{swarmBadgeText}
							</span>
						)}
					</span>
				))}

			{otherModes.map((mode) => {
				const meta = runtimeModeMeta(mode);
				return (
					<span
						key={mode}
						role="status"
						aria-label={`${meta.label}: ${meta.description}`}
						data-runtime-mode={mode}
						data-tip={meta.description}
						className="inline-flex h-[22px] items-center rounded-[5px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 text-[11px] font-medium text-muted select-none"
					>
						{meta.label}
					</span>
				);
			})}
		</div>
	);
}
