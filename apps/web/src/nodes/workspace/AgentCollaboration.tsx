/**
 * RFC-015 Phase 4 — Human↔Bot collaboration UI primitives:
 * - `ActorBadge` (authoritative `AgentInfo.controller` pill for rail & thread header)
 * - `NeedsUpgradeBanner` (tri-state Cloud `cloud_agent_v1 === "unsupported"` banner)
 * - `ComposerOwnerHintCue` (subtle Owner Hint line while a Bot controls the Agent)
 * - `BotCollaborationBar` (Owner Hint cue + E2E `agent.take_over` + Cloud `PikaDO` `agent.assign`)
 * - `PauseStatusLine` (authoritative `BotPauseDrainStatus` for current `botEpoch`)
 */
import { Bot, User } from "lucide-react";
import { useState } from "react";
import { uiIcon } from "../../components/icons";
import { cx } from "../../components/ui";
import { Button } from "../../components/ui-shadcn/button";
import type { BotPauseDrainStatus } from "../../lib/types";
import type { AgentRunState, NodeCloudControlMode } from "../contract";
import {
	type AgentActor,
	assignAction,
	assignBotWarning,
	type BotCatalogEntry,
	collaborationErrorCode,
	deriveBotPauseView,
	formatActorDescription,
	isBotPausedForAssign,
	mapCollaborationError,
	ownerHintAction,
	takeOverAction,
} from "./cloudCollaboration";

/**
 * Calm borderless actor pill derived strictly from `AgentInfo.controller`.
 * Bot actors always render; human actors render only when `explicit` (thread header),
 * keeping the sidebar rail uncluttered by default.
 */
export function ActorBadge({
	actor,
	explicit = false,
	className,
}: {
	actor: AgentActor;
	explicit?: boolean;
	className?: string;
}) {
	if (actor.kind === "human") {
		if (!explicit) return null;
		const detail = formatActorDescription(actor);
		return (
			<span
				role="status"
				aria-label={detail}
				title={detail}
				data-actor-badge="human"
				{...(actor.generation !== undefined ? { "data-controller-generation": String(actor.generation) } : {})}
				className={cx(
					"inline-flex h-6 items-center gap-1 rounded-xs bg-[var(--ws-subtle,var(--color-soft))] px-1.5 text-meta font-medium text-muted select-none",
					className,
				)}
			>
				<User {...uiIcon(14)} className="shrink-0 opacity-80" />
				<span>You</span>
			</span>
		);
	}
	const detail = formatActorDescription(actor);
	return (
		<span
			role="status"
			aria-label={detail}
			title={detail}
			data-actor-badge="bot"
			data-controller-generation={String(actor.generation)}
			{...(actor.botId ? { "data-actor-bot-id": actor.botId } : {})}
			{...(actor.execFloor ? { "data-exec-floor": actor.execFloor } : {})}
			className={cx(
				"inline-flex h-6 items-center gap-1 rounded-xs bg-[var(--ws-subtle,var(--color-soft))] px-1.5 text-meta font-medium text-muted select-none",
				className,
			)}
		>
			<Bot {...uiIcon(14)} className="shrink-0 opacity-80" />
			<span className="truncate">{actor.label}</span>
		</span>
	);
}

/**
 * Amber (`yellow`) banner shown ONLY when authoritative Cloud presence reports
 * `cloudAgentCapability === "unsupported"` (`< 0.11.0` online node without `cloud_agent_v1`).
 */
export function NeedsUpgradeBanner({
	nodeName,
	version,
	onUpgrade,
	needsUpgrade,
	className,
}: {
	nodeName: string;
	version?: string;
	onUpgrade?: () => void;
	needsUpgrade: boolean;
	className?: string;
}) {
	if (!needsUpgrade) return null;
	return (
		<div
			role="status"
			data-needs-upgrade-banner=""
			className={cx("flex items-center gap-2 rounded-sm border border-yellow/30 bg-yellow-soft/60 px-3 py-2 text-meta text-yellow", className)}
		>
			<span className="min-w-0">
				{nodeName} needs upgrade — Cloud Bot control (Assign, Take over) needs pika-node 0.11.0
				{version ? ` (current ${version})` : ""}. Human sessions keep working.
			</span>
			{onUpgrade && (
				<Button type="button" variant="outline" size="sm" className="h-7 shrink-0" onClick={onUpgrade} data-needs-upgrade-action="">
					Upgrade
				</Button>
			)}
		</div>
	);
}

/** One subtle line above the composer while a Bot controls the agent. */
export function ComposerOwnerHintCue({ actor, className }: { actor: AgentActor; className?: string }) {
	if (actor.kind !== "bot") return null;
	return (
		<p role="note" data-owner-hint-cue="" className={cx("text-meta text-subtle", className)}>
			Owner Hint — {actor.label} stays in control. Take over to drive this Agent yourself.
		</p>
	);
}

export interface BotCollaborationBarProps {
	actor: AgentActor;
	runState: AgentRunState;
	connected: boolean;
	isOwner: boolean;
	cloudCapable: boolean;
	/** Cloud Bot catalog items (`GET /api/v1/bots`); only consulted for human actors. */
	assignBots?: readonly BotCatalogEntry[];
	/** Effective Cloud control ceiling reported by the node, when known. */
	nodeCloudControlMode?: NodeCloudControlMode;
	/** Scratch restriction flag from active session/controller state. */
	scratchRestricted?: boolean;
	onTakeOver?: () => void | Promise<void>;
	onAssign?: (botId: string) => void | Promise<void>;
	/** In-flight collaboration action (disables buttons while running). */
	busy?: boolean;
	/** Last action failure (already mapped to user-facing copy). */
	error?: string | null;
}

/**
 * 3-action Human↔Bot collaboration bar:
 * - Bot-controlled: Owner Hint cue + `Take over` (`agent.take_over` over E2E).
 * - Human-controlled (owner, connected): `Assign` from the Cloud Bot catalog
 *   (`POST /api/v1/nodes/:id/agents/:agentId/assign`) with inline disabled reasons
 *   for paused bots and propose-only/scratch confirmation warnings.
 */
export function BotCollaborationBar({
	actor,
	runState,
	connected,
	isOwner,
	cloudCapable,
	assignBots = [],
	nodeCloudControlMode,
	scratchRestricted,
	onTakeOver,
	onAssign,
	busy = false,
	error,
}: BotCollaborationBarProps) {
	const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const shownError = error ?? actionError;

	const runAction = async (fn: () => void | Promise<void>) => {
		if (busy) return;
		setActionError(null);
		try {
			await fn();
		} catch (cause) {
			const code = collaborationErrorCode(cause);
			setActionError(
				code
					? mapCollaborationError(code, cause instanceof Error ? cause.message : undefined).message
					: cause instanceof Error
						? cause.message
						: String(cause),
			);
		}
	};

	if (actor.kind === "bot") {
		const hint = ownerHintAction({ actor, runState, connected, isOwner, cloudCapable });
		const takeOver = takeOverAction({ actor, runState, connected, isOwner, cloudCapable });
		return (
			<div className="space-y-1.5" data-bot-collaboration-bar="bot">
				<div className="flex flex-wrap items-center gap-2">
					<p role="note" data-owner-hint-line="" className={cx("min-w-0 text-meta text-subtle", !hint.enabled && "text-muted")}>
						Controlled by {actor.label}. Typing sends an Owner Hint — {actor.label} stays in control.
					</p>
					{onTakeOver && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							className="h-7 shrink-0"
							disabled={!takeOver.enabled || busy}
							{...(takeOver.enabled ? {} : { title: takeOver.reason })}
							onClick={() => void runAction(onTakeOver)}
							data-take-over-action=""
						>
							Take over
						</Button>
					)}
				</div>
				{!takeOver.enabled && takeOver.reason && (
					<p className="text-meta text-subtle" data-take-over-reason="">
						{takeOver.reason}
					</p>
				)}
				{shownError && (
					<p role="alert" className="text-meta text-red" data-collaboration-error="">
						{shownError}
					</p>
				)}
			</div>
		);
	}

	if (!isOwner || !connected || !onAssign) return null;
	if (assignBots.length === 0 && !shownError) return null;

	const assign = assignAction({ actor, runState, connected, isOwner, cloudCapable });
	const selectedBot = assignBots.find((bot) => bot.id === selectedBotId && !isBotPausedForAssign(bot));
	const pausedBots = assignBots.filter((bot) => isBotPausedForAssign(bot));
	const warning = selectedBot
		? assignBotWarning(selectedBot, {
				...(nodeCloudControlMode ? { nodeCloudControlMode } : {}),
				...(scratchRestricted !== undefined ? { scratchRestricted } : {}),
			})
		: undefined;

	return (
		<div className="space-y-1.5" data-bot-collaboration-bar="human">
			<div className="flex flex-wrap items-center gap-2">
				<span className="text-meta text-subtle">Assign this agent to a Bot</span>
				{assignBots.map((bot) => {
					const botPaused = isBotPausedForAssign(bot);
					const disabledReason = botPaused ? `${bot.name} is paused` : assign.enabled ? undefined : assign.reason;
					return (
						<Button
							key={bot.id}
							type="button"
							variant={selectedBot?.id === bot.id ? "default" : "outline"}
							size="sm"
							className="h-7"
							disabled={!assign.enabled || busy || botPaused}
							{...(disabledReason ? { title: disabledReason } : {})}
							onClick={() => setSelectedBotId(bot.id)}
							data-assign-bot={bot.id}
							aria-pressed={selectedBot?.id === bot.id}
						>
							{bot.name}
						</Button>
					);
				})}
			</div>
			{!assign.enabled && assign.reason && (
				<p className="text-meta text-subtle" data-assign-reason="">
					{assign.reason}
				</p>
			)}
			{assign.enabled && pausedBots.length > 0 && (
				<p className="text-meta text-subtle" data-assign-paused-reason="">
					{pausedBots.map((bot) => `${bot.name} is paused`).join(" · ")}
				</p>
			)}
			{selectedBot && (
				<div className="flex flex-wrap items-center gap-2" data-assign-confirm="">
					{warning && (
						<p role="note" className="w-full text-meta text-yellow" data-assign-warning="">
							{warning}
						</p>
					)}
					<Button
						type="button"
						size="sm"
						className="h-7"
						disabled={busy}
						onClick={() =>
							void runAction(async () => {
								await onAssign(selectedBot.id);
								setSelectedBotId(null);
							})
						}
						data-assign-confirm-action=""
					>
						Confirm assign to {selectedBot.name}
					</Button>
					<Button type="button" variant="ghost" size="sm" className="h-7" onClick={() => setSelectedBotId(null)} data-assign-cancel="">
						Cancel
					</Button>
				</div>
			)}
			{shownError && (
				<p role="alert" className="text-meta text-red" data-collaboration-error="">
					{shownError}
				</p>
			)}
		</div>
	);
}

export interface PauseStatusLineProps {
	/** Authoritative pause drain status from `GET /api/v1/bots/:id/pause-status` or `GET /api/v1/bots/:id`. */
	pauseStatus?: BotPauseDrainStatus | null;
	/** Current Bot epoch; stale drain status from a different epoch is ignored. */
	currentBotEpoch?: number;
	/** Optional node summaries to resolve pending connected node IDs to display names. */
	nodes?: readonly { id: string; name: string }[];
}

/**
 * Authoritative pause drain status line for a Bot (`BotPauseFence.tla`).
 * Driven strictly by real `BotPauseDrainStatus` for the current `botEpoch` — never
 * inferred from legacy `enabled === false`.
 */
export function PauseStatusLine({ pauseStatus, currentBotEpoch, nodes }: PauseStatusLineProps) {
	const view = deriveBotPauseView(pauseStatus, {
		...(currentBotEpoch !== undefined ? { currentBotEpoch } : {}),
		nodeNameOf: (nodeId) => nodes?.find((node) => node.id === nodeId)?.name,
	});
	if (view.phase === "none") return null;

	const offlineNames = view.offlineNodes.map((node) => node.name.trim() || node.nodeId);

	if (view.phase === "pause_committed") {
		const pendingParts: string[] = [];
		if (view.pendingCloudCount > 0) {
			pendingParts.push(
				`${view.pendingCloudCount} Cloud ${view.pendingCloudCount === 1 ? "conversation" : "conversations"}`,
			);
		}
		if (view.pendingConnectedNodeNames.length > 0) {
			pendingParts.push(view.pendingConnectedNodeNames.join(", "));
		}
		const primaryText =
			pendingParts.length > 0
				? `Paused — draining ${pendingParts.join(" and ")}.`
				: "Paused — draining active work.";

		return (
			<div role="status" className="mt-1 space-y-0.5 text-meta text-subtle" data-pause-status="pause_committed">
				<p>{primaryText}</p>
				{offlineNames.length > 0 && (
					<p className="text-meta text-yellow" data-pause-offline-nodes="">
						Offline: {offlineNames.join(", ")} — will fence on reconnect
					</p>
				)}
			</div>
		);
	}

	return (
		<div role="status" className="mt-1 space-y-0.5 text-meta text-subtle" data-pause-status="cascade_drained">
			<p>Paused — Cloud conversations and connected nodes drained.</p>
			{offlineNames.length > 0 && (
				<p className="text-meta text-yellow" data-pause-offline-nodes="">
					Offline: {offlineNames.join(", ")} — will fence on reconnect
				</p>
			)}
		</div>
	);
}
