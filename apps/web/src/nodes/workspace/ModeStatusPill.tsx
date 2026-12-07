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
	goal: { label: "Goal", description: "Goal mode is active — autonomous multi-step execution toward the stated objective." },
	herder: { label: "Herder", description: "Herder workflow is active — structured plan, execution, and verification run." },
	swarm: { label: "Swarm", description: "Swarm mode is active — collaborating with peer agents on the shared message board." },
};

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

function runtimeModeMeta(mode: string): { label: string; description: string } {
	return RUNTIME_MODE_INFO[mode] ?? {
		label: mode.length > 0 ? mode[0]!.toUpperCase() + mode.slice(1) : mode,
		description: `Runtime mode "${mode}" is active in this session.`,
	};
}

export interface ModeStatusPillProps {
	sessionModes?: readonly string[];
	selfdrive?: boolean;
	onToggleSelfdrive?: (nextEnabled: boolean) => void;
	onToggleSwarm?: (nextEnabled: boolean) => void;
	swarmBoard?: Record<string, unknown>;
	onOpenSwarmBoard?: () => void;
	streamTarget?: AgentStreamTarget;
	syncing?: boolean;
	disabled?: boolean;
	side?: "top" | "bottom";
	align?: "start" | "center" | "end";
	className?: string;
}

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
	const swarmSummary = useMemo(() => summarizeSwarmBoard(stream?.swarmBoard ?? propSwarmBoard), [propSwarmBoard, stream?.swarmBoard]);

	const normalizedModes = useMemo(() => {
		const seen = new Set<string>();
		for (const raw of sessionModes ?? []) {
			const clean = raw.trim().toLowerCase();
			if (clean) seen.add(clean);
		}
		return [...seen];
	}, [sessionModes]);

	const isSelfdrive = selfdrive ?? normalizedModes.includes("selfdrive");
	const isSwarm = normalizedModes.includes("swarm");
	const showSwarmChip = isSwarm || swarmSummary.total > 0;
	const otherModes = useMemo(
		() => normalizedModes.filter((m) => m !== "selfdrive" && m !== "interactive" && m !== "swarm"),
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
		const parts = (["blocked", "doing", "todo", "settled"] as const)
			.filter((k) => swarmSummary[k] > 0)
			.map((k) => `${swarmSummary[k]} ${k}`);
		const base = isSwarm ? RUNTIME_MODE_INFO.swarm!.description : "Swarm board snapshot from this session.";
		const details = parts.length > 0 ? ` (${parts.join(", ")})` : "";
		return onOpenSwarmBoard ? `${base}${details} — click to open board` : `${base}${details}`;
	}, [isSwarm, onOpenSwarmBoard, swarmSummary]);

	const swarmChipBody = (
		<>
			<Layers size={12} {...ICON} className="shrink-0 opacity-80" />
			<span>Swarm</span>
			{swarmBadgeText && <span className={cx("tnum", swarmSummary.blocked > 0 ? "font-semibold" : "text-subtle")}>{swarmBadgeText}</span>}
		</>
	);

	return (
		<div className={cx("inline-flex items-center gap-1", className)} data-mode-bar="">
			<DropdownMenu>
				<DropdownMenuTrigger
					type="button"
					disabled={disabled || (!onToggleSelfdrive && !onToggleSwarm)}
					aria-label={`Mode: ${modeLabel}`}
					data-mode-pill=""
					data-mode={isSelfdrive ? "selfdrive" : "interactive"}
					data-tip={isSelfdrive ? "Selfdrive mode — autonomous execution with standing-approval guards" : "Interactive mode — asks before guarded approvals"}
					className={cx(
						"relative inline-flex h-[28px] items-center gap-1.5 overflow-hidden rounded-[6px] px-2 text-[13px] outline-none select-none ws-ghost focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-45",
						isSelfdrive && "bg-[var(--ws-active,var(--color-hover))] text-ink",
					)}
				>
					{syncing && <span aria-hidden="true" data-mode-syncing-hairline="" className="pika-hairline-sweep pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px]" />}
					{isSelfdrive ? <Zap size={13} {...ICON} className="shrink-0 text-accent" /> : <Crosshair size={13} {...ICON} className="shrink-0 text-muted" />}
					<span className={cx("truncate", isSelfdrive && "font-medium")}>{modeLabel}</span>
					<ChevronDown size={11} {...ICON} className="shrink-0 opacity-65" />
				</DropdownMenuTrigger>
				<DropdownMenuContent side={side} align={align} sideOffset={6} className="min-w-[235px]" data-mode-menu="">
					<DropdownMenuGroup>
						<DropdownMenuLabel>Execution mode</DropdownMenuLabel>
						{(
							[
								{ option: "interactive", label: "Interactive", hint: "Ask on approvals", target: false, active: !isSelfdrive },
								{ option: "selfdrive", label: "Selfdrive", hint: "Autonomous guards", target: true, active: isSelfdrive },
							] as const
						).map((item) => (
							<DropdownMenuItem
								key={item.option}
								onClick={() => isSelfdrive !== item.target && onToggleSelfdrive?.(item.target)}
								data-mode-option={item.option}
								data-selected={item.active ? "true" : undefined}
							>
								<DropdownMenuIcon>{item.active ? <Check size={12} {...ICON} className="shrink-0" /> : null}</DropdownMenuIcon>
								<span className={cx("shrink-0", item.active && "font-medium")}>{item.label}</span>
								<DropdownMenuHint className="ml-auto">{item.hint}</DropdownMenuHint>
							</DropdownMenuItem>
						))}
					</DropdownMenuGroup>
					{onToggleSwarm && (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuGroup>
								<DropdownMenuLabel>Coordination</DropdownMenuLabel>
								<DropdownMenuItem onClick={() => onToggleSwarm(!isSwarm)} data-mode-option="swarm" data-selected={isSwarm ? "true" : undefined}>
									<DropdownMenuIcon>{isSwarm ? <Check size={12} {...ICON} className="shrink-0" /> : null}</DropdownMenuIcon>
									<span className={cx("shrink-0", isSwarm && "font-medium")}>Swarm</span>
									<DropdownMenuHint className="ml-auto">
										{swarmSummary.blocked > 0 ? `${swarmSummary.blocked} blocked` : swarmSummary.active > 0 ? `${swarmSummary.active} active` : "Background board"}
									</DropdownMenuHint>
								</DropdownMenuItem>
							</DropdownMenuGroup>
						</>
					)}
					{otherModes.length > 0 && (
						<>
							<DropdownMenuSeparator />
							<div className="px-2 py-1 text-[11px] text-subtle">Active modes: {otherModes.map((m) => runtimeModeMeta(m).label).join(", ")}</div>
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
						{swarmChipBody}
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
							swarmSummary.blocked > 0 ? "bg-yellow-soft text-yellow" : "bg-[var(--ws-subtle,var(--color-soft))] text-muted",
						)}
					>
						{swarmChipBody}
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
