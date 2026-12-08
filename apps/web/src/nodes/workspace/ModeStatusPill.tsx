import { Layers, Shield, X } from "lucide-react";
import { useMemo } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { cx } from "../../components/ui";
import type { BotPermissionMode, OrchestrationStateSnapshot } from "../contract";
import { type AgentStreamTarget, useOptionalTargetAgentStream } from "./AgentStreamContext";
import { parseOrchestrationView } from "./orchestration";

const RUNTIME_MODE_INFO: Readonly<Record<string, { label: string; description: string }>> = {
	goal: { label: "Goal", description: "Goal mode is active — autonomous multi-step execution toward the stated objective." },
	herder: { label: "Herder", description: "Herder workflow is active — structured plan, execution, and verification run." },
	swarm: { label: "Swarm", description: "Swarm mode is active — collaborating with peer agents on the shared message board." },
};

const BOT_PERMISSION_INFO: Readonly<Record<BotPermissionMode, { label: string; description: string }>> = {
	"read-only": {
		label: "Read only",
		description: "Runtime-enforced read-only mode — blocks file writes, shell commands, and mutating actions.",
	},
	"propose-only": {
		label: "Propose only",
		description: "Runtime-enforced propose-only mode — isolated worktree proposals only; blocks push, merge, and direct edits.",
	},
	"full-access": {
		label: "Full access",
		description: "Runtime-enforced full local tool access on the assigned host machine.",
	},
};

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

function runtimeModeMeta(mode: string): { label: string; description: string } {
	return (
		RUNTIME_MODE_INFO[mode] ?? {
			label: mode.length > 0 ? mode[0]!.toUpperCase() + mode.slice(1) : mode,
			description: `Runtime mode "${mode}" is active in this session.`,
		}
	);
}

export interface ModeStatusPillProps {
	sessionModes?: readonly string[];
	botPermissionMode?: BotPermissionMode;
	onToggleSwarm?: (nextEnabled: boolean) => void;
	orchestrationState?: OrchestrationStateSnapshot;
	swarmBoard?: Record<string, unknown>;
	onOpenSwarmBoard?: () => void;
	streamTarget?: AgentStreamTarget;
	disabled?: boolean;
	className?: string;
}

export function ModeStatusPill({
	sessionModes,
	botPermissionMode,
	onToggleSwarm,
	orchestrationState: propOrchestrationState,
	swarmBoard: propSwarmBoard,
	onOpenSwarmBoard,
	streamTarget,
	disabled = false,
	className,
}: ModeStatusPillProps) {
	const stream = useOptionalTargetAgentStream(true, streamTarget);

	const normalizedModes = useMemo(() => {
		const seen = new Set<string>();
		for (const raw of sessionModes ?? []) {
			const clean = raw.trim().toLowerCase();
			if (clean) seen.add(clean);
		}
		return [...seen];
	}, [sessionModes]);

	const orchView = useMemo(
		() =>
			parseOrchestrationView(stream?.orchestrationState ?? propOrchestrationState, {
				swarmActive: normalizedModes.includes("swarm"),
				swarmBoard: stream?.swarmBoard ?? propSwarmBoard,
			}),
		[normalizedModes, propOrchestrationState, propSwarmBoard, stream?.orchestrationState, stream?.swarmBoard],
	);

	const isSwarm = orchView.swarmActive;
	const summary = orchView.summary;
	const showSwarmChip = isSwarm || summary.totalCards > 0 || summary.conflictWorkers > 0;
	const otherModes = useMemo(
		() => normalizedModes.filter((m) => m !== "selfdrive" && m !== "interactive" && m !== "swarm"),
		[normalizedModes],
	);

	const hasSwarmAlert = summary.blockedCards > 0 || summary.conflictWorkers > 0;
	const swarmBadgeText =
		summary.blockedCards > 0
			? `${summary.blockedCards} blocked`
			: summary.conflictWorkers > 0
				? `${summary.conflictWorkers} conflict`
				: summary.doingCards > 0
					? `${summary.doingCards} doing`
					: summary.todoCards > 0
						? `${summary.todoCards} todo`
						: summary.failedCards > 0
							? `${summary.failedCards} failed`
							: summary.doneCards > 0
								? `${summary.doneCards} done`
								: summary.totalCards > 0
									? `${summary.totalCards} settled`
									: undefined;

	const swarmTooltip = useMemo(() => {
		const parts: string[] = [];
		if (summary.blockedCards > 0) parts.push(`${summary.blockedCards} blocked`);
		if (summary.conflictWorkers > 0) parts.push(`${summary.conflictWorkers} conflict`);
		if (summary.doingCards > 0) parts.push(`${summary.doingCards} doing`);
		if (summary.todoCards > 0) parts.push(`${summary.todoCards} todo`);
		if (summary.settledCards > 0) parts.push(`${summary.settledCards} settled`);
		const base = isSwarm ? RUNTIME_MODE_INFO.swarm!.description : "Swarm orchestration snapshot from this session.";
		const details = parts.length > 0 ? ` (${parts.join(", ")})` : "";
		return onOpenSwarmBoard ? `${base}${details} — click to open inspector` : `${base}${details}`;
	}, [isSwarm, onOpenSwarmBoard, summary]);

	if (!botPermissionMode && !showSwarmChip && otherModes.length === 0) return null;

	const botPermissionMeta = botPermissionMode ? BOT_PERMISSION_INFO[botPermissionMode] : undefined;

	const swarmChipBody = (
		<>
			<Layers size={12} {...ICON} className="shrink-0 opacity-80" />
			<span>Swarm</span>
			{swarmBadgeText && <span className={cx("tnum", hasSwarmAlert ? "font-semibold" : "text-subtle")}>{swarmBadgeText}</span>}
		</>
	);

	return (
		<div className={cx("inline-flex items-center gap-1", className)} data-mode-bar="">
			{botPermissionMeta && botPermissionMode && (
				<span
					role="status"
					aria-label={`Bot permission: ${botPermissionMeta.label}`}
					data-bot-permission-pill={botPermissionMode}
					data-tip={botPermissionMeta.description}
					className={cx(
						"inline-flex h-[24px] items-center gap-1 rounded-[6px] px-2 text-[11px] font-medium select-none",
						botPermissionMode === "full-access"
							? "bg-yellow-soft text-yellow"
							: "bg-[var(--ws-subtle,var(--color-soft))] text-muted",
					)}
				>
					<Shield size={11} {...ICON} className="shrink-0 opacity-80" />
					<span>{botPermissionMeta.label}</span>
				</span>
			)}

			{showSwarmChip && (
				<div className="inline-flex items-center gap-0.5">
					{onOpenSwarmBoard ? (
						<button
							type="button"
							onClick={onOpenSwarmBoard}
							aria-label={swarmBadgeText ? `Swarm: ${swarmBadgeText}` : "Swarm"}
							data-runtime-mode="swarm"
							data-swarm-chip=""
							data-swarm-blocked={summary.blockedCards > 0 ? summary.blockedCards : undefined}
							data-swarm-conflict={summary.conflictWorkers > 0 ? summary.conflictWorkers : undefined}
							data-tip={swarmTooltip}
							className={cx(
								"inline-flex h-[24px] items-center gap-1 rounded-[6px] px-1.5 text-[11px] font-medium transition-colors duration-[120ms] outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
								hasSwarmAlert
									? "bg-yellow-soft text-yellow hover:opacity-85"
									: summary.doingCards > 0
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
							data-swarm-blocked={summary.blockedCards > 0 ? summary.blockedCards : undefined}
							data-swarm-conflict={summary.conflictWorkers > 0 ? summary.conflictWorkers : undefined}
							data-tip={swarmTooltip}
							className={cx(
								"inline-flex h-[24px] items-center gap-1 rounded-[6px] px-1.5 text-[11px] font-medium select-none",
								hasSwarmAlert ? "bg-yellow-soft text-yellow" : "bg-[var(--ws-subtle,var(--color-soft))] text-muted",
							)}
						>
							{swarmChipBody}
						</span>
					)}
					{isSwarm && onToggleSwarm && (
						<button
							type="button"
							disabled={disabled}
							onClick={() => onToggleSwarm(false)}
							aria-label="Turn off Swarm mode"
							data-mode-option="swarm"
							data-tip="Turn off Swarm mode"
							className="inline-flex size-6 items-center justify-center rounded-[6px] text-subtle transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-45"
						>
							<X size={11} {...ICON} className="shrink-0" />
						</button>
					)}
				</div>
			)}

			{otherModes.map((mode) => {
				const meta = runtimeModeMeta(mode);
				return (
					<span
						key={mode}
						role="status"
						aria-label={`${meta.label}: ${meta.description}`}
						data-runtime-mode={mode}
						data-tip={meta.description}
						className="inline-flex h-[24px] items-center rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 text-[11px] font-medium text-muted select-none"
					>
						{meta.label}
					</span>
				);
			})}
		</div>
	);
}
