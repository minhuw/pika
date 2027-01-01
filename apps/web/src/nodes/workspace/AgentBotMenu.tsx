/**
 * Top-bar owner (`You` / Bot pill) dropdown & reusable Assign/Unassign menu entries for Cloud Bots.
 * Replaces the old inline assign chip row above the composer with a calm menu.
 */
import { Bot, Check, ChevronDown, User } from "lucide-react";
import { type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import { uiIcon } from "../../components/icons";
import { cn, Pressable } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import { ApiContext, type PikaApi } from "../../lib/api";
import type { LogicalProject } from "../../lib/types";
import type { NodesClient } from "../client";
import type { AgentInfo, AgentRunState, Checkout, NodeCloudControlMode } from "../contract";
import { ActorBadge } from "./AgentCollaboration";
import {
	type AgentActor,
	assignAction,
	assignBotWarning,
	type BotCatalogEntry,
	collaborationErrorCode,
	deriveAgentActor,
	isBotPausedForAssign,
	mapCollaborationError,
	takeOverAction,
} from "./cloudCollaboration";
import { UNSCOPED_PROJECT_VALUE } from "./ProjectContextSelector";
import {
	computeLocalProjectKey,
	normalizeCanonicalRepoKey,
	projectDisplayName,
	resolveCheckoutRepoKey,
	resolveDefaultProjectContext,
} from "./projectContext";

export interface AgentBotAssignmentProps {
	node: string;
	agent: AgentInfo;
	runState: AgentRunState;
	/** Live roster run state, guarding against a stale detached idle thread cache. */
	rosterRunState?: AgentRunState;
	connected: boolean;
	isOwner: boolean;
	cloudCapable: boolean;
	bots: readonly BotCatalogEntry[];
	nodeClient?: NodesClient | null;
	nodeCloudControlMode?: NodeCloudControlMode;
	scratchRestricted?: boolean;
	/** Explicit logical Project ID (`proj_...`) for the assign payload; `undefined` resolves from agent/remembered context. */
	projectId?: string | null;
	logicalProjects?: readonly LogicalProject[];
	activeProjectId?: string | null;
	rememberedProjectId?: string | null;
	checkouts?: readonly Checkout[];
	onTakeOver?: () => unknown;
	onError?: (message: string) => void;
	/** Optional API override (tests); otherwise `ApiContext`. */
	api?: PikaApi | null;
}

function resolveAgentRepoKey(agent: AgentInfo, node: string, checkouts: readonly Checkout[]): string | null {
	const rawKey = agent.projectKey?.trim();
	if (rawKey) return rawKey.startsWith("repo:") ? (normalizeCanonicalRepoKey(rawKey) ?? rawKey) : rawKey;
	if (agent.checkoutId) {
		const checkout = checkouts.find((item) => item.id === agent.checkoutId);
		const resolved = resolveCheckoutRepoKey(checkout, undefined, node);
		if (resolved) return resolved;
	}
	if (agent.cwd) return computeLocalProjectKey(node, agent.cwd);
	return null;
}

const ERROR_HINT_CLASS = "px-2 pb-1 pt-1 text-meta";

/**
 * The Bot assignment list rendered inside a `DropdownMenuContent` (owner pill or overflow menu).
 * Bot-controlled agents offer `Unassign Bot` (E2E `agent.take_over`, detaching the Bot and keeping owner control).
 */
export function AgentBotAssignmentItems(props: AgentBotAssignmentProps & { label?: string }): ReactNode {
	const {
		node,
		agent,
		runState,
		rosterRunState,
		connected,
		isOwner,
		cloudCapable,
		bots,
		nodeClient,
		scratchRestricted,
		projectId,
		logicalProjects,
		activeProjectId,
		rememberedProjectId,
		checkouts,
		onTakeOver,
		onError,
		label,
	} = props;
	const contextApi = useContext(ApiContext);
	const api = props.api !== undefined ? props.api : (contextApi ?? null);
	const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
	const [explicitProjectId, setExplicitProjectId] = useState<string | null | undefined>(undefined);
	const [projectMenuOpen, setProjectMenuOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [fetchedMode, setFetchedMode] = useState<NodeCloudControlMode | undefined>(undefined);
	const actor = useMemo(() => deriveAgentActor(agent), [agent]);
	const effectiveMode = props.nodeCloudControlMode ?? fetchedMode;

	const agentKey = `${agent.agentId}\n${agent.sessionId ?? ""}`;
	useEffect(() => {
		if (!agentKey) return;
		setSelectedBotId(null);
		setExplicitProjectId(undefined);
		setActionError(null);
		setProjectMenuOpen(false);
	}, [agentKey]);

	useEffect(() => {
		if (actor.kind !== "human" || !isOwner || !connected || !cloudCapable || !nodeClient) return;
		if (props.nodeCloudControlMode !== undefined || fetchedMode !== undefined) return;
		let cancelled = false;
		void nodeClient
			.nodeCloudControlStatus(node)
			.then((res) => {
				if (!cancelled) setFetchedMode(res?.mode);
			})
			.catch(() => {
				if (!cancelled) setFetchedMode(undefined);
			});
		return () => {
			cancelled = true;
		};
	}, [actor.kind, cloudCapable, connected, fetchedMode, isOwner, node, nodeClient, props.nodeCloudControlMode]);

	const runAction = async (action: () => unknown) => {
		if (busy) return;
		setActionError(null);
		setBusy(true);
		try {
			await action();
		} catch (cause) {
			const code = collaborationErrorCode(cause);
			const message = code
				? mapCollaborationError(code, cause instanceof Error ? cause.message : undefined).message
				: cause instanceof Error
					? cause.message
					: String(cause);
			setActionError(message);
			onError?.(message);
		} finally {
			setBusy(false);
		}
	};

	if (actor.kind === "bot") {
		const takeOver = takeOverAction({ actor, runState, rosterRunState, connected, isOwner, cloudCapable });
		const disabled = !takeOver.enabled || busy || !onTakeOver;
		return (
			<DropdownMenuGroup data-bot-assignment="bot">
				<DropdownMenuLabel>{label ?? "Bot control"}</DropdownMenuLabel>
				<DropdownMenuItem
					disabled={disabled}
					title={!takeOver.enabled ? takeOver.reason : undefined}
					onClick={() => {
						// Guard the action itself: a wait/turn may have started since the menu opened.
						if (!takeOver.enabled || busy || !onTakeOver) return;
						void runAction(onTakeOver);
					}}
					data-unassign-bot=""
				>
					<DropdownMenuIcon>
						<User {...uiIcon(14)} />
					</DropdownMenuIcon>
					<span className="min-w-0 truncate">{busy ? "Unassigning…" : "Unassign Bot"}</span>
				</DropdownMenuItem>
				{!takeOver.enabled && takeOver.reason && (
					<p className={cn(ERROR_HINT_CLASS, "text-subtle")} data-unassign-reason="">
						{takeOver.reason}
					</p>
				)}
				{actionError && (
					<p role="alert" className={cn(ERROR_HINT_CLASS, "text-red")} data-collaboration-error="">
						{actionError}
					</p>
				)}
			</DropdownMenuGroup>
		);
	}

	if (!isOwner || !connected || !api || bots.length === 0) return null;

	const assign = assignAction({ actor, runState, rosterRunState, connected, isOwner, cloudCapable });
	const repoKey = resolveAgentRepoKey(agent, node, checkouts ?? []);
	const boundAgentProjectId = agent.projectId !== undefined ? agent.projectId : rememberedProjectId;
	const explicitForResolution = explicitProjectId !== undefined ? explicitProjectId : boundAgentProjectId;
	const projectContext = resolveDefaultProjectContext({
		projects: logicalProjects ?? [],
		repoKey,
		activeSidebarProjectId: activeProjectId ?? null,
		explicitProjectId: explicitForResolution,
	});
	const effectiveProjectId = projectId !== undefined ? projectId : projectContext.projectId;
	const showProjectPicker = projectId === undefined && projectContext.mode === "multi";
	const selectedProjectName =
		projectContext.projectId !== null
			? (projectContext.candidates.find((project) => project.id === projectContext.projectId) ?? projectContext.candidates[0])
			: undefined;
	const selectedProjectLabel = selectedProjectName ? projectDisplayName(selectedProjectName) : "Unscoped";
	const selectedBot = bots.find((bot) => bot.id === selectedBotId && !isBotPausedForAssign(bot));
	const pausedBots = bots.filter((bot) => isBotPausedForAssign(bot));
	const warning = selectedBot
		? assignBotWarning(selectedBot, {
				...(effectiveMode ? { nodeCloudControlMode: effectiveMode } : {}),
				...(scratchRestricted !== undefined ? { scratchRestricted } : {}),
			})
		: undefined;

	const confirmAssign = (botId: string) => {
		// Guard the confirmation itself: a turn may have started while this confirmation stayed open.
		if (!assign.enabled || busy) return;
		return runAction(async () => {
			await api.assignNodeAgentToBot(node, agent.agentId, {
				botId,
				...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
				...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
				...(agent.controller?.controllerGeneration !== undefined && agent.controller.controllerGeneration >= 1
					? { expectedControllerGeneration: agent.controller.controllerGeneration }
					: {}),
			});
			setSelectedBotId(null);
		});
	};

	return (
		<DropdownMenuGroup data-bot-assignment="human">
			<DropdownMenuLabel>{label ?? "Assign to Bot"}</DropdownMenuLabel>
			{showProjectPicker && (
				<DropdownMenuSub open={projectMenuOpen} onOpenChange={setProjectMenuOpen}>
					<DropdownMenuSubTrigger data-assign-project-context="" data-project-context-select="">
						<span className="min-w-0 truncate">Project context</span>
						<span className="min-w-0 truncate text-meta font-normal text-subtle" data-project-context-value="">
							{selectedProjectLabel}
						</span>
					</DropdownMenuSubTrigger>
					<DropdownMenuSubContent data-assign-project-options="">
						{projectContext.candidates.map((project) => {
							const chosen = projectContext.projectId === project.id;
							return (
								<DropdownMenuItem
									key={project.id}
									data-project-context-option={project.id}
									closeOnClick={false}
									onClick={() => {
										setExplicitProjectId(project.id);
										setProjectMenuOpen(false);
									}}
								>
									<DropdownMenuIcon>{chosen ? <Check {...uiIcon(14)} /> : null}</DropdownMenuIcon>
									<span className="min-w-0 truncate">{projectDisplayName(project)}</span>
								</DropdownMenuItem>
							);
						})}
						<DropdownMenuItem
							data-project-context-option={UNSCOPED_PROJECT_VALUE}
							closeOnClick={false}
							onClick={() => {
								setExplicitProjectId(null);
								setProjectMenuOpen(false);
							}}
						>
							<DropdownMenuIcon>{projectContext.projectId === null ? <Check {...uiIcon(14)} /> : null}</DropdownMenuIcon>
							<span className="min-w-0 truncate">Unscoped</span>
						</DropdownMenuItem>
					</DropdownMenuSubContent>
				</DropdownMenuSub>
			)}
			{bots.map((bot) => {
				const botPaused = isBotPausedForAssign(bot);
				const disabledReason = botPaused ? `${bot.name} is paused` : assign.enabled ? undefined : assign.reason;
				const selected = selectedBot?.id === bot.id;
				return (
					<DropdownMenuItem
						key={bot.id}
						disabled={!assign.enabled || busy || botPaused}
						title={disabledReason}
						closeOnClick={false}
						onClick={() => setSelectedBotId(bot.id)}
						data-assign-bot={bot.id}
						data-selected={selected ? "true" : undefined}
					>
						<DropdownMenuIcon>{selected ? <Check {...uiIcon(14)} /> : <Bot {...uiIcon(14)} />}</DropdownMenuIcon>
						<span className="min-w-0 truncate">{bot.name}</span>
						{botPaused && <DropdownMenuHint>paused</DropdownMenuHint>}
					</DropdownMenuItem>
				);
			})}
			{!assign.enabled && assign.reason && (
				<p className={cn(ERROR_HINT_CLASS, "text-subtle")} data-assign-reason="">
					{assign.reason}
				</p>
			)}
			{assign.enabled && pausedBots.length > 0 && (
				<p className={cn(ERROR_HINT_CLASS, "text-subtle")} data-assign-paused-reason="">
					{pausedBots.map((bot) => `${bot.name} is paused`).join(" · ")}
				</p>
			)}
			{selectedBot && (
				<>
					{warning && (
						<p role="note" className={cn(ERROR_HINT_CLASS, "text-yellow")} data-assign-warning="">
							{warning}
						</p>
					)}
					<DropdownMenuItem
						disabled={busy || !assign.enabled}
						title={!assign.enabled ? assign.reason : undefined}
						closeOnClick={false}
						onClick={() => void confirmAssign(selectedBot.id)}
						data-assign-confirm-action=""
					>
						<DropdownMenuIcon>
							<Check {...uiIcon(14)} />
						</DropdownMenuIcon>
						<span className="min-w-0 truncate">{busy ? "Assigning…" : `Confirm assign to ${selectedBot.name}`}</span>
					</DropdownMenuItem>
					<DropdownMenuItem disabled={busy} closeOnClick={false} onClick={() => setSelectedBotId(null)} data-assign-cancel="">
						Cancel
					</DropdownMenuItem>
				</>
			)}
			{actionError && (
				<p role="alert" className={cn(ERROR_HINT_CLASS, "text-red")} data-collaboration-error="">
					{actionError}
				</p>
			)}
		</DropdownMenuGroup>
	);
}

export interface AgentOwnerMenuProps {
	actor: AgentActor;
	explicit?: boolean;
	className?: string;
	assignment?: AgentBotAssignmentProps;
}

/**
 * The top-bar owner pill (`You` / Bot) as a `DropdownMenu` trigger when Bot assignment is available;
 * otherwise the static `ActorBadge` exactly as before.
 */
export function AgentOwnerMenu({ actor, explicit = false, className, assignment }: AgentOwnerMenuProps) {
	const contextApi = useContext(ApiContext);
	if (actor.kind === "human" && !explicit) return null;
	if (!assignment) return <ActorBadge actor={actor} explicit={explicit} className={className} />;
	const api = assignment.api !== undefined ? assignment.api : (contextApi ?? null);
	const hasHumanItems = actor.kind === "human" && assignment.isOwner && assignment.connected && Boolean(api) && assignment.bots.length > 0;
	const hasBotItems = actor.kind === "bot" && Boolean(assignment.onTakeOver || assignment.isOwner);
	if (!hasHumanItems && !hasBotItems) return <ActorBadge actor={actor} explicit={explicit} className={className} />;

	const detail =
		actor.kind === "human"
			? actor.generation !== undefined
				? `Controlled by you (gen ${actor.generation})`
				: "Controlled by you"
			: `Controlled by ${actor.label}`;

	return (
		<DropdownMenu modal={false}>
			<DropdownMenuTrigger
				render={
					<Pressable
						type="button"
						aria-label={`${detail}. Open owner menu`}
						title={detail}
						data-agent-owner-menu=""
						data-actor-badge={actor.kind}
						{...(actor.kind === "bot"
							? {
									"data-controller-generation": String(actor.generation),
									...(actor.botId ? { "data-actor-bot-id": actor.botId } : {}),
									...(actor.execFloor ? { "data-exec-floor": actor.execFloor } : {}),
								}
							: actor.generation !== undefined
								? { "data-controller-generation": String(actor.generation) }
								: {})}
						className={cn(
							"inline-flex h-6 items-center gap-1 rounded-xs bg-soft px-1.5 text-meta font-medium text-muted select-none hover:bg-soft-hover hover:text-ink",
							className,
						)}
					>
						{actor.kind === "human" ? (
							<User {...uiIcon(14)} className="shrink-0 text-subtle" />
						) : (
							<Bot {...uiIcon(14)} className="shrink-0 text-subtle" />
						)}
						<span className="max-w-[140px] truncate">{actor.kind === "human" ? "You" : actor.label}</span>
						<ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle" aria-hidden="true" />
					</Pressable>
				}
			/>
			<DropdownMenuContent side="bottom" align="start" sideOffset={4} className="min-w-[220px]" data-agent-owner-content="">
				<AgentBotAssignmentItems {...assignment} />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
