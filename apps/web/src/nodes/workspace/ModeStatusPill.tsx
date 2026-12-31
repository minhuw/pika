import { Layers, Shield, X } from "lucide-react";
import { useMemo } from "react";
import { uiIcon } from "../../components/icons";
import { cn, IconButton, Pressable } from "../../components/ui";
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
	onOpenBoard?: () => void;
	streamTarget?: AgentStreamTarget;
	disabled?: boolean;
	className?: string;
}

export function ModeStatusPill({
	sessionModes,
	botPermissionMode,
	onToggleSwarm,
	orchestrationState: propOrchestrationState,
	onOpenBoard,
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
			}),
		[normalizedModes, propOrchestrationState, stream?.orchestrationState],
	);

	const isSwarm = orchView.swarmActive;
	const summary = orchView.summary;
	const totalCards = orchView.cards.length;
	const doneCards = orchView.cards.filter((card) => card.status === "done").length;
	const showBoardChip = totalCards > 0;
	const showSwarmChip = !showBoardChip && (isSwarm || summary.conflictWorkers > 0);
	const showChip = showBoardChip || showSwarmChip;
	const otherModes = useMemo(() => normalizedModes.filter((m) => m !== "interactive" && m !== "swarm"), [normalizedModes]);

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

	const chipTooltip = useMemo(() => {
		const parts: string[] = [];
		if (summary.blockedCards > 0) parts.push(`${summary.blockedCards} blocked`);
		if (summary.conflictWorkers > 0) parts.push(`${summary.conflictWorkers} conflict`);
		if (summary.doingCards > 0) parts.push(`${summary.doingCards} doing`);
		if (summary.todoCards > 0) parts.push(`${summary.todoCards} todo`);
		if (summary.settledCards > 0) parts.push(`${summary.settledCards} settled`);
		const base = showBoardChip
			? `Session Kanban board (${doneCards}/${totalCards} done)`
			: isSwarm
				? RUNTIME_MODE_INFO.swarm!.description
				: "Swarm orchestration snapshot from this session.";
		const details = parts.length > 0 ? ` (${parts.join(", ")})` : "";
		return onOpenBoard ? `${base}${details} — click to open board` : `${base}${details}`;
	}, [doneCards, isSwarm, onOpenBoard, showBoardChip, summary, totalCards]);

	if (!botPermissionMode && !showChip && otherModes.length === 0) return null;

	const botPermissionMeta = botPermissionMode ? BOT_PERMISSION_INFO[botPermissionMode] : undefined;

	const swarmChipBody = (
		<>
			<Layers {...uiIcon(14)} className="shrink-0 opacity-80" />
			<span>Swarm</span>
			{swarmBadgeText && <span className={cn("tnum", hasSwarmAlert ? "font-semibold" : "text-subtle")}>{swarmBadgeText}</span>}
		</>
	);
	const boardChipBody = (
		<>
			<Layers {...uiIcon(14)} className="shrink-0 opacity-80" />
			<span>Board</span>{" "}
			<span className={cn("tabular-nums", hasSwarmAlert ? "font-semibold" : "text-subtle")}>
				{doneCards}/{totalCards}
			</span>
		</>
	);
	const chipTone = hasSwarmAlert
		? "bg-yellow-soft text-yellow hover:opacity-85"
		: summary.doingCards > 0
			? "bg-soft text-ink hover:bg-hover"
			: "bg-soft text-muted hover:bg-hover hover:text-ink";

	return (
		<div className={cn("inline-flex items-center gap-1", className)} data-mode-bar="">
			{botPermissionMeta && botPermissionMode && (
				<span
					role="status"
					aria-label={`Bot permission: ${botPermissionMeta.label}`}
					data-bot-permission-pill={botPermissionMode}
					data-tip={botPermissionMeta.description}
					className={cn(
						"inline-flex h-6 items-center gap-1 rounded-sm px-2 text-meta font-medium select-none",
						botPermissionMode === "full-access" ? "bg-yellow-soft text-yellow" : "bg-soft text-muted",
					)}
				>
					<Shield {...uiIcon(14)} className="shrink-0 opacity-80" />
					<span>{botPermissionMeta.label}</span>
				</span>
			)}

			{showChip && (
				<div className="inline-flex items-center gap-0.5">
					{onOpenBoard ? (
						<Pressable
							type="button"
							onClick={onOpenBoard}
							aria-label={
								showBoardChip
									? `Board ${doneCards}/${totalCards}`
									: swarmBadgeText
										? `Swarm: ${swarmBadgeText}`
										: "Swarm"
							}
							data-runtime-mode={isSwarm ? "swarm" : undefined}
							data-swarm-chip=""
							data-board-chip={showBoardChip ? "" : undefined}
							data-board-done={showBoardChip ? doneCards : undefined}
							data-board-total={showBoardChip ? totalCards : undefined}
							data-swarm-blocked={summary.blockedCards > 0 ? summary.blockedCards : undefined}
							data-swarm-conflict={summary.conflictWorkers > 0 ? summary.conflictWorkers : undefined}
							data-tip={chipTooltip}
							className={cn(
								"inline-flex h-6 items-center gap-1 rounded-sm px-1.5 text-meta font-medium transition-colors duration-[120ms] outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-blue-glyph",
								chipTone,
							)}
						>
							{showBoardChip ? boardChipBody : swarmChipBody}
						</Pressable>
					) : (
						<span
							role="status"
							aria-label={
								showBoardChip
									? `Board ${doneCards}/${totalCards}`
									: swarmBadgeText
										? `Swarm: ${swarmBadgeText}`
										: `Swarm: ${RUNTIME_MODE_INFO.swarm!.description}`
							}
							data-runtime-mode={isSwarm ? "swarm" : undefined}
							data-swarm-chip=""
							data-board-chip={showBoardChip ? "" : undefined}
							data-board-done={showBoardChip ? doneCards : undefined}
							data-board-total={showBoardChip ? totalCards : undefined}
							data-swarm-blocked={summary.blockedCards > 0 ? summary.blockedCards : undefined}
							data-swarm-conflict={summary.conflictWorkers > 0 ? summary.conflictWorkers : undefined}
							data-tip={chipTooltip}
							className={cn(
								"inline-flex h-6 items-center gap-1 rounded-sm px-1.5 text-meta font-medium select-none",
								hasSwarmAlert ? "bg-yellow-soft text-yellow" : "bg-soft text-muted",
							)}
						>
							{showBoardChip ? boardChipBody : swarmChipBody}
						</span>
					)}
					{isSwarm && onToggleSwarm && (
						<IconButton
							type="button"
							disabled={disabled}
							onClick={() => onToggleSwarm(false)}
							data-mode-option="swarm"
							data-tip="Turn off Swarm mode"
							className="inline-flex size-6 items-center justify-center rounded-sm text-muted transition-colors duration-[120ms] outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph disabled:opacity-45"
							label="Turn off Swarm mode"
						>
							<X {...uiIcon(14)} className="shrink-0" />
						</IconButton>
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
						className="inline-flex h-6 items-center rounded-sm bg-soft px-1.5 text-meta font-medium text-muted select-none"
					>
						{meta.label}
					</span>
				);
			})}
		</div>
	);
}
