import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { MarkdownFileResolverContext } from "../../components/Markdown";
import { cn } from "../../components/ui";
import { ApiContext, ApiError, apiErrorCode, type PikaApi } from "../../lib/api";
import type { LogicalProject, WorkspaceSummary } from "../../lib/types";
import { type AgentThreadState, agentLabel, type NodesClient, type NodeView } from "../client";
import type {
	AgentCommand,
	AgentContextCategory,
	AgentContextDetailsResult,
	AgentInfo,
	AgentSignal,
	AgentStopTaskResult,
	AgentThinkingLevel,
	AgentUIResponse,
	Checkout,
	ClientRole,
	StopTaskTarget,
	TerminalInfo,
} from "../contract";
import { isAgentSandboxState } from "../contract";
import type { NodeFiles } from "../files";
import type { LocalDesktopNodeIdentity } from "../chrome/folderPickerWiring";
import { projectPlace, type SendOutcome, useMessageDrafts } from "../message-drafts";
import type { AgentMutationMeta } from "../optimistic-ledger";
import { useOptionalWorkspaceRuntime } from "../runtime";
import type { AgentBotAssignmentProps } from "./AgentBotMenu";
import { BotCollaborationBar, NeedsUpgradeBanner } from "./AgentCollaboration";
import { type AgentStreamSource, AgentStreamTargetProvider, useAgentStreamSource, useAgentThread } from "./AgentStreamContext";
import { AgentBoardView } from "./AgentBoardView";
import { AgentDescendantOverlay, AgentHighlightsCard, AgentThreadTranscriptBody, buildAgentLiveComposerProps } from "./AgentThreadView";
import {
	ComposerAlertBanner,
	ComposerDock,
	type ComposerDockHandle,
	type ComposerDockProps,
	type ComposerSent,
	type ComposerSubmitPayload,
	type HarnessSlashCommand,
} from "./ComposerDock";
import { type BotCatalogEntry, createBotNameLookup, deriveAgentActor, hasCloudCapability, needsCloudUpgrade } from "./cloudCollaboration";
import type { CollaborationPeer } from "./collaboration";
import {
	DraftFolderPickerModal,
	type DraftNodeOption,
	DraftTargetRail,
	type DraftThreadSubmitParams,
	type OpenSpawnDialogContext,
	useDraftTargetController,
} from "./DraftThreadView";
import type {
	FloatingHighlightsChangedFile,
	FloatingHighlightsDiffStat,
	FloatingHighlightsTerminalItem,
} from "./FloatingHighlightsCard";
import { ContextDetailsDialog } from "./hud/ContextDetailsDialog";
import { type HarnessModelProvider, isThinkingLevel } from "./modelPreferences";
import { resolveAgentMemoryScope } from "./projectContext";
import { type SandboxStatusData, SandboxStatusPill } from "./SandboxStatusPill";
import type { SurfaceContextChip } from "./surfaceContext";
import {
	type ComposerServiceTierProp,
	type ComposerTelemetryProp,
	errorMessage,
	type HighlightsChatroomsProp,
	prefersReducedMotion,
	useAgentThreadController,
	useWorkspaceFileResolver,
} from "./threadCanvasHooks";

export interface ThreadTabShellProps {
	mode: "draft" | "agent";
	mountKey: string;
	node: string;
	nodeName: string;
	home: string;
	connected: boolean;
	/** A document can still add a selection to its disconnected session. */
	offlineDraft?: boolean;
	clientRole?: ClientRole;
	providers?: readonly HarnessModelProvider[];
	filePaths?: readonly string[];
	files?: NodeFiles;
	checkouts?: readonly Checkout[];
	activeWorktreePath?: string;
	initialWorkspaceId?: string;
	availableNodes?: readonly DraftNodeOption[];
	onSelectNode?: (nodeId: string, options?: { workspaceId?: string }) => void;
	workspaces?: readonly WorkspaceSummary[];
	onCreateWorkspace?: () => void;
	listFolders?: (dir: string) => Promise<string[]>;
	onPickNative?: (defaultPath?: string) => Promise<string | null>;
	onOpenSpawnDialog?: (context?: OpenSpawnDialogContext) => void;
	onSubmitDraft?: (params: DraftThreadSubmitParams) => Promise<SendOutcome>;
	agent?: AgentInfo;
	thread?: AgentThreadState;
	changedFileItems?: readonly FloatingHighlightsChangedFile[];
	changedFilesTruncated?: boolean;
	worktreeDiffStat?: FloatingHighlightsDiffStat;
	onOpenCodeChanges?: () => void;
	localNodeIdentity?: LocalDesktopNodeIdentity;
	nodeView?: NodeView;
	nodesClient?: NodesClient | null;
	projectTerminals?: readonly FloatingHighlightsTerminalItem[];
	onSelectTerminal?: (terminalId: string) => void;
	onNewProjectTerminal?: () => void;
	onKillTerminal?: (terminal: TerminalInfo) => void;
	onRestartTerminal?: (terminal: TerminalInfo) => void;
	onSelectChangedFile?: (path: string) => void;
	highlightsOpen?: boolean;
	onOpenHighlights?: () => void;
	onCloseHighlights?: () => void;
	onConnectProvider?: (providerId?: string) => void;
	onAttach?: (agentId: string) => void;
	onDetach?: (agentId: string) => void;
	onLoadMore?: (agentId: string, beforeEntryId: string) => Promise<void>;
	onReadEntry?: (agentId: string, entryId: string) => Promise<string>;
	onReadContextDetails?: (agentId: string, category: AgentContextCategory) => Promise<AgentContextDetailsResult>;
	onCommand?: (agentId: string, command: AgentCommand) => Promise<void>;
	onPrewarm?: (agentId: string) => void;
	onRespond?: (agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStop?: (agentId: string, signal?: AgentSignal) => Promise<void>;
	onStopTask?: (agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onArchive?: (agentId: string, archived: boolean) => Promise<void>;
	onDismissInterruption?: (agentId: string) => Promise<void>;
	onDelete?: (agent: AgentInfo) => void;
	onOpenBrowser?: (agentId: string) => void;
	onOpenShell?: () => void;
	surfaceChips?: readonly SurfaceContextChip[];
	onDismissSurfaceChip?: (id: string) => void;
	onConsumeSurfaceChips?: (chips: readonly SurfaceContextChip[]) => void;
	onSelectSurfaceChip?: (chip: SurfaceContextChip) => void;
	telemetry?: ComposerTelemetryProp;
	serviceTier?: ComposerServiceTierProp;
	onChangeServiceTier?: (tier: ComposerServiceTierProp) => void | Promise<void>;
	chatrooms?: HighlightsChatroomsProp;
	onSelectChatroom?: (room: string) => void;
	/** Navigates to a collaborating peer session/agent/room when clicking an inbound or outbound strip link. */
	onSelectPeer?: (peer: CollaborationPeer) => void;
	streamSource?: AgentStreamSource | null;
	availableCommands?: readonly HarnessSlashCommand[];
	learnedCommands?: readonly HarnessSlashCommand[];
	mutationMeta?: AgentMutationMeta;
	storeOwnedOptimistic?: boolean;
	compact?: boolean;
	hideHeader?: boolean;
	className?: string;
	/** Cloud Bot catalog (`GET /api/v1/bots`) used for actor display names & owner Assign. */
	bots?: readonly BotCatalogEntry[];
	/** Explicit logical Project ID (`proj_...`) when scoped; never a physical `repo:`/`local:` key. */
	projectId?: string | null;
	/** Logical Projects (`GET /api/v1/projects`) for M:N repo↔project context resolution & selector. */
	logicalProjects?: readonly LogicalProject[];
	/** Active sidebar logical Project ID (`proj_...`) used when a repo belongs to 2+ logical Projects. */
	activeProjectId?: string | null;
	/** Explicit logical Project ID (or `null` for Unscoped) remembered from launch for this Agent. */
	rememberedProjectId?: string | null | undefined;
	/** Optional canonical physical repo key for draft mode when known from `ProjectKeys`. */
	repoKey?: string | null;
	/** Opens the M:N Project Manager dialog. */
	onOpenProjectManager?: () => void;
}

const NOOP_ATTACH = () => {};
const NOOP_ASYNC = () => Promise.resolve();
const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_BOTS: readonly BotCatalogEntry[] = [];
/** Per-API-client latch once `GET /api/v1/bots` returns 404 / `bots_cloud_required` on standalone servers. */
const botsCloudUnavailableApis = new WeakSet<PikaApi>();

/** Unified 0-unmount Thread Canvas with single persistent `<ComposerDock>` and GPU FLIP glide across `draft <-> agent`. */
export function ThreadTabShell(props: ThreadTabShellProps) {
	const {
		mode,
		mountKey,
		node,
		nodeName,
		home,
		connected,
		clientRole,
		providers = [],
		checkouts = [],
		onOpenSpawnDialog,
		onSubmitDraft,
		agent,
		thread,
		changedFileItems,
		changedFilesTruncated,
		worktreeDiffStat,
		onOpenCodeChanges,
		localNodeIdentity,
		nodeView,
		nodesClient,
		projectTerminals,
		onSelectTerminal,
		onNewProjectTerminal,
		onKillTerminal,
		onRestartTerminal,
		onSelectChangedFile,
		onConnectProvider,
		onAttach = NOOP_ATTACH,
		onDetach = NOOP_ATTACH,
		onReadContextDetails,
		onCommand = NOOP_ASYNC,
		onPrewarm,
		onRespond = NOOP_ASYNC,
		onStop = NOOP_ASYNC,
		onStopTask,
		surfaceChips,
		onDismissSurfaceChip,
		onConsumeSurfaceChips,
		onSelectSurfaceChip,
		onSelectPeer,
		streamSource,
		storeOwnedOptimistic = false,
		compact = false,
		hideHeader = false,
		className,
		bots: botsProp,
		projectId,
		logicalProjects,
		activeProjectId,
		rememberedProjectId,
		repoKey,
		onOpenProjectManager,
	} = props;
	const isDraft = mode === "draft";
	const resolvedStreamSource = useAgentStreamSource(streamSource);
	const liveThread = useAgentThread(resolvedStreamSource, isDraft ? undefined : node, isDraft ? undefined : agent?.agentId, thread);
	const composerRef = useRef<ComposerDockHandle>(null);
	const shellRef = useRef<HTMLDivElement>(null);
	const savedBoardScrollRef = useRef<number | null>(null);
	const openerFocusRef = useRef<HTMLElement | null>(null);
	const [boardOpen, setBoardOpen] = useState(false);
	const keepsDrafts = useMessageDrafts() !== null;
	// Of the project it was begun in: another target, or a list of checkouts that comes late, must not take the text away.
	const [project] = useState(() => projectPlace(node, checkouts, props.activeWorktreePath));

	const draftController = useDraftTargetController({ ...props, nodeId: node, checkouts, providers, active: isDraft });
	const ctrl = useAgentThreadController({
		...props,
		thread: liveThread,
		active: !isDraft,
		resetDraftOnSwitch: false,
		onCommand,
		storeOwnedOptimistic,
		composerRef,
	});

	const openBoard = useCallback(() => {
		if (boardOpen) return;
		if (savedBoardScrollRef.current === null) {
			const scrollEl = shellRef.current?.querySelector<HTMLElement>("[data-agent-stream]");
			savedBoardScrollRef.current = scrollEl ? scrollEl.scrollTop : 0;
		}
		const active = typeof document !== "undefined" ? document.activeElement : null;
		openerFocusRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
		ctrl.setInspectedDescendant(null);
		setBoardOpen(true);
	}, [boardOpen, ctrl.setInspectedDescendant]);
	const closeBoard = useCallback(() => setBoardOpen(false), []);
	useEffect(() => {
		savedBoardScrollRef.current = null;
		openerFocusRef.current = null;
		setBoardOpen(false);
	}, [agent?.agentId]);
	useLayoutEffect(() => {
		if (boardOpen) return;
		const saved = savedBoardScrollRef.current;
		const opener = openerFocusRef.current;
		if (saved === null && opener === null) return;
		savedBoardScrollRef.current = null;
		openerFocusRef.current = null;
		if (saved !== null) {
			const scrollEl = shellRef.current?.querySelector<HTMLElement>("[data-agent-stream]");
			if (scrollEl) scrollEl.scrollTop = saved;
		}
		const target = opener ?? shellRef.current?.querySelector<HTMLElement>("[data-board-chip]") ?? null;
		if (target?.isConnected) target.focus({ preventScroll: true });
	}, [boardOpen]);
	useEffect(() => {
		if (!boardOpen) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			ctrl.setInspectedDescendant(null);
			setBoardOpen(false);
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [boardOpen, ctrl.setInspectedDescendant]);

	const runtime = useOptionalWorkspaceRuntime();
	const runtimeNodesClient = runtime?.client ?? null;
	const sandboxPillClient = nodesClient ?? runtimeNodesClient;
	const api = useContext(ApiContext);
	const sandboxPill = useMemo(() => {
		if (isDraft || !agent || !sandboxPillClient || !isAgentSandboxState(agent.sandbox)) return undefined;
		const sandbox = agent.sandbox;
		const supported = sandboxPillClient.hasCapability(node, "sandbox");
		if (!supported) return undefined;
		const command = (payload: AgentCommand) => sandboxPillClient.commandAgent(node, agent.agentId, payload, { skipOptimistic: true });
		const loadStatus = async (): Promise<SandboxStatusData | null> => {
			const res = await command({ type: "sandbox_status" });
			const data = (res?.data ?? null) as SandboxStatusData | null;
			return data && isAgentSandboxState(data.status) ? data : null;
		};
		return (
			<SandboxStatusPill
				sandbox={sandbox}
				supported={supported}
				disabled={!connected}
				onSetEnabled={async (enabled) => {
					await command({ type: "set_sandbox", enabled });
				}}
				onAllow={async (path, scope) => {
					await command({ type: "sandbox_allow", path, scope });
				}}
				onDeny={async (path) => {
					await command({ type: "sandbox_deny", path });
				}}
				onRefreshProbe={async () => {
					await sandboxPillClient.nodeSandboxStatus(node, true);
				}}
				onLoadStatus={loadStatus}
			/>
		);
	}, [agent, connected, isDraft, node, sandboxPillClient]);

	const agentId = agent?.agentId;
	const hasAgentController = Boolean(agent?.controller);

	const subscribeNodes = useCallback(
		(listener: () => void) => (sandboxPillClient ? sandboxPillClient.subscribe(listener) : NOOP_SUBSCRIBE()),
		[sandboxPillClient],
	);
	const getCollabNodeView = useCallback(
		() => (sandboxPillClient && !isDraft && agentId ? sandboxPillClient.getSnapshot().nodes.find((view) => view.info.id === node) : undefined),
		[agentId, isDraft, node, sandboxPillClient],
	);
	const collabNodeView = useSyncExternalStore(subscribeNodes, getCollabNodeView, () => undefined);
	const collabNodeVersion = collabNodeView
		? collabNodeView.link.kind === "ready"
			? collabNodeView.link.welcome.version
			: collabNodeView.info.version
		: undefined;
	const collabCloudCapable = hasCloudCapability(collabNodeView);
	const collabNeedsUpgrade = needsCloudUpgrade(collabNodeView);

	const [loadedCloudBots, setLoadedCloudBots] = useState<readonly BotCatalogEntry[] | null>(null);
	const botsUnavailableForApi = Boolean(api && botsCloudUnavailableApis.has(api));
	const shouldLoadCloudBots =
		botsProp === undefined &&
		loadedCloudBots === null &&
		Boolean(api) &&
		!botsUnavailableForApi &&
		!isDraft &&
		Boolean(agentId) &&
		(collabCloudCapable || hasAgentController);
	useEffect(() => {
		if (!shouldLoadCloudBots || !api) return;
		let cancelled = false;
		void api
			.bots()
			.then((res) => {
				if (!cancelled) setLoadedCloudBots(Array.isArray(res?.bots) ? (res.bots as unknown as readonly BotCatalogEntry[]) : EMPTY_BOTS);
			})
			.catch((cause) => {
				if ((cause instanceof ApiError && cause.status === 404) || apiErrorCode(cause) === "bots_cloud_required") {
					botsCloudUnavailableApis.add(api);
				}
				if (!cancelled) setLoadedCloudBots(EMPTY_BOTS);
			});
		return () => {
			cancelled = true;
		};
	}, [api, shouldLoadCloudBots]);

	const cloudBots = botsProp ?? loadedCloudBots ?? EMPTY_BOTS;
	const botNameOf = useMemo(() => createBotNameLookup(cloudBots), [cloudBots]);

	const boundAgentProjectId = agent?.projectId !== undefined ? agent.projectId : rememberedProjectId;
	const agentMemoryScope = useMemo(
		() =>
			boundAgentProjectId !== undefined
				? resolveAgentMemoryScope({
						agent,
						explicitProjectId: boundAgentProjectId,
						logicalProjects,
					})
				: undefined,
		[agent, boundAgentProjectId, logicalProjects],
	);

	const [collabBusy, setCollabBusy] = useState(false);
	const collaboration = useMemo(() => {
		if (isDraft || !agent || (!sandboxPillClient && !api)) return undefined;
		const actor = deriveAgentActor(agent, botNameOf);
		const showBar = actor.kind === "bot";
		const showUpgradeBanner = collabNeedsUpgrade && !(compact && actor.kind === "human");
		if (!showUpgradeBanner && !showBar) return undefined;
		const run = async (action: () => Promise<unknown>) => {
			if (collabBusy) return;
			setCollabBusy(true);
			try {
				await action();
			} finally {
				setCollabBusy(false);
			}
		};
		const onTakeOver = sandboxPillClient ? () => run(() => sandboxPillClient.agentTakeOver(node, agent.agentId, agent.sessionId)) : undefined;
		return (
			<div className={cn("mx-auto mb-2 w-full space-y-1.5", !compact && "max-w-chat")} data-agent-collaboration="">
				<NeedsUpgradeBanner
					nodeName={nodeName}
					{...(collabNodeVersion ? { version: collabNodeVersion } : {})}
					needsUpgrade={showUpgradeBanner}
				/>
				{showBar && (
					<BotCollaborationBar
						key={agent.agentId}
						actor={actor}
						runState={ctrl.runState}
						rosterRunState={agent.runState}
						connected={connected}
						isOwner={clientRole === "admin"}
						cloudCapable={collabCloudCapable}
						busy={collabBusy}
						{...(onTakeOver ? { onTakeOver } : {})}
					/>
				)}
			</div>
		);
	}, [
		agent,
		api,
		botNameOf,
		clientRole,
		collabBusy,
		collabCloudCapable,
		collabNeedsUpgrade,
		collabNodeVersion,
		compact,
		connected,
		ctrl.runState,
		isDraft,
		node,
		nodeName,
		sandboxPillClient,
	]);

	const assignment = useMemo<AgentBotAssignmentProps | undefined>(() => {
		if (isDraft || !agent || !api) return undefined;
		const actor = deriveAgentActor(agent, botNameOf);
		const isOwner = clientRole === "admin";
		const humanReady = actor.kind === "human" && isOwner && connected && cloudBots.length > 0;
		const botReady = actor.kind === "bot" && isOwner && Boolean(sandboxPillClient);
		if (!humanReady && !botReady) return undefined;
		return {
			node,
			agent,
			runState: ctrl.runState,
			rosterRunState: agent.runState,
			connected,
			isOwner,
			cloudCapable: collabCloudCapable,
			bots: cloudBots,
			...(sandboxPillClient ? { nodeClient: sandboxPillClient } : {}),
			...(agent.controller?.scratchRestricted !== undefined ? { scratchRestricted: agent.controller.scratchRestricted } : {}),
			...(projectId !== undefined ? { projectId } : {}),
			...(logicalProjects !== undefined ? { logicalProjects } : {}),
			...(activeProjectId !== undefined ? { activeProjectId } : {}),
			...(rememberedProjectId !== undefined ? { rememberedProjectId } : {}),
			checkouts,
			...(sandboxPillClient ? { onTakeOver: () => sandboxPillClient.agentTakeOver(node, agent.agentId, agent.sessionId) } : {}),
			onError: (message: string) => ctrl.setCommandError(message),
			api,
		};
	}, [
		activeProjectId,
		agent,
		api,
		botNameOf,
		checkouts,
		clientRole,
		cloudBots,
		collabCloudCapable,
		connected,
		ctrl.runState,
		ctrl.setCommandError,
		isDraft,
		logicalProjects,
		node,
		sandboxPillClient,
		projectId,
		rememberedProjectId,
	]);

	const [rollbackNudge, setRollbackNudge] = useState(false);
	const [inspectedContextCategory, setInspectedContextCategory] = useState<AgentContextCategory | null>(null);

	const composerSlotRef = useRef<HTMLDivElement>(null);
	const prevComposerTopRef = useRef<number | null>(null);
	const prevModeRef = useRef<"draft" | "agent">(mode);

	useLayoutEffect(() => {
		const previousMode = prevModeRef.current;
		prevModeRef.current = mode;
		if (previousMode === mode) return;
		const slotEl = composerSlotRef.current;
		const prevTop = prevComposerTopRef.current;
		prevComposerTopRef.current = null;
		if (!slotEl || prevTop === null || prefersReducedMotion()) return;

		const deltaY = prevTop - slotEl.getBoundingClientRect().top;
		if (!Number.isFinite(deltaY) || Math.abs(deltaY) < 1) return;

		slotEl.style.transition = "none";
		slotEl.style.transform = `translate3d(0, ${deltaY}px, 0)`;
		slotEl.style.willChange = "transform";
		void slotEl.getBoundingClientRect();
		slotEl.style.transition = "transform 240ms var(--ease-out-quint)";
		slotEl.style.transform = "translate3d(0, 0, 0)";

		const cleanup = () => {
			slotEl.style.transition = "";
			slotEl.style.transform = "";
			slotEl.style.willChange = "";
		};
		const timer = globalThis.setTimeout(cleanup, 260);
		const onEnd = (e: TransitionEvent) => {
			if (e.target === slotEl && e.propertyName === "transform") {
				globalThis.clearTimeout(timer);
				cleanup();
			}
		};
		slotEl.addEventListener("transitionend", onEnd);
		return () => {
			globalThis.clearTimeout(timer);
			slotEl.removeEventListener("transitionend", onEnd);
			cleanup();
		};
	}, [mode]);

	const streamTarget = useMemo(
		() => (!isDraft && resolvedStreamSource && ctrl.agentId ? { source: resolvedStreamSource, node, agentId: ctrl.agentId } : null),
		[ctrl.agentId, isDraft, node, resolvedStreamSource],
	);

	const resolvedServiceTier = !isDraft ? ctrl.hud.resolvedServiceTier : draftController.serviceTier;
	const resolvedOnChangeServiceTier = !isDraft ? ctrl.hud.resolvedOnChangeServiceTier : draftController.handleServiceTierChange;

	const clearRollbackNudge = useCallback(() => setRollbackNudge(false), []);

	const handleSubmit = (payload: ComposerSubmitPayload): ComposerSent | undefined => {
		if (!isDraft) return ctrl.submitAgentPrompt(payload);
		if (!onSubmitDraft) return { taken: Promise.resolve<SendOutcome>({ notTaken: true }) };
		let built: { params: DraftThreadSubmitParams; saveCustomCwd?: string };
		try {
			built = draftController.buildSubmitParams(payload);
			if (keepsDrafts) built.params.draftPlace = project;
		} catch (validationError) {
			setRollbackNudge(true);
			throw validationError;
		}
		const rollbackDraft = (failure: unknown, asyncRollback: boolean) => {
			prevComposerTopRef.current = composerSlotRef.current?.getBoundingClientRect().top ?? null;
			composerRef.current?.restoreLastDraft();
			draftController.setError(errorMessage(failure));
			setRollbackNudge(true);
			if (asyncRollback) queueMicrotask(() => composerRef.current?.focus());
		};

		prevComposerTopRef.current = composerSlotRef.current?.getBoundingClientRect().top ?? null;
		setRollbackNudge(false);
		ctrl.setCommandError(undefined);
		ctrl.setScrollPinTrigger((n) => n + 1);

		let submitPromise: Promise<SendOutcome>;
		try {
			submitPromise = Promise.resolve(onSubmitDraft(built.params));
		} catch (syncError) {
			rollbackDraft(syncError, false);
			throw syncError;
		}
		void submitPromise
			.then(() => draftController.recordRecentCustomCwd(built.saveCustomCwd))
			.catch((failure) => rollbackDraft(failure, true));
		return { taken: submitPromise };
	};

	const activeThinking: AgentThinkingLevel | undefined = isDraft
		? draftController.thinking
		: isThinkingLevel(agent?.thinking)
			? agent.thinking
			: undefined;
	const composerHudProps = {
		...(ctrl.hud.resolvedTelemetry !== undefined ? { telemetry: ctrl.hud.resolvedTelemetry } : {}),
		...(resolvedServiceTier !== undefined ? { serviceTier: resolvedServiceTier } : {}),
		...(resolvedOnChangeServiceTier ? { onChangeServiceTier: resolvedOnChangeServiceTier } : {}),
	} as unknown as Partial<ComposerDockProps>;

	const resolveMarkdownFile = useWorkspaceFileResolver(!isDraft, agent?.cwd, ctrl.resolvedAgentFilePaths, ctrl.recentFilePaths);

	return (
		<AgentStreamTargetProvider value={streamTarget}>
			<MarkdownFileResolverContext.Provider value={resolveMarkdownFile}>
				<div
					ref={shellRef}
					className={cn("relative flex min-h-0 min-w-0 flex-1 bg-page text-ink", className)}
					data-thread-shell={isDraft ? "draft" : "agent"}
					data-thread-mount-key={mountKey}
					{...(isDraft
						? { "data-draft-thread": "" }
						: agent
							? { "data-agent-thread": agent.agentId, "data-agent-status": ctrl.runState, "aria-label": agentLabel(agent, home) }
							: {})}
				>
					<div
						className={cn(
							"relative flex min-h-0 min-w-0 flex-1 flex-col",
							isDraft && "@container",
							isDraft && (compact ? "justify-end overflow-y-auto" : "justify-center overflow-y-auto"),
						)}
					>
						{!isDraft &&
							(agent ? (
								<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
									<div
										data-agent-transcript-surface=""
										data-board-hidden={boardOpen && !compact ? "" : undefined}
										className={cn(
											"flex min-h-0 min-w-0 flex-1 flex-col",
											boardOpen && !compact && "invisible pointer-events-none",
										)}
										aria-hidden={boardOpen && !compact ? true : undefined}
										inert={boardOpen && !compact ? true : undefined}
									>
										<AgentThreadTranscriptBody
											{...props}
											agent={agent}
											thread={liveThread}
											onAttach={onAttach}
											onDetach={onDetach}
											onCommand={onCommand}
											onRespond={onRespond}
											onStop={onStop}
											highlightsOpen={ctrl.effectiveHighlightsOpen && !boardOpen && !ctrl.inspectedDescendant}
											onCloseHighlights={ctrl.handleCloseHighlights}
											telemetry={ctrl.hud.resolvedTelemetry}
											mutationMeta={ctrl.effectiveMutationMeta}
											visibleOptimisticPrompts={ctrl.visibleOptimisticPrompts}
											scrollPinTrigger={ctrl.scrollPinTrigger}
											mountKey={mountKey}
											compact={compact}
											hideHeader={hideHeader}
											renderInspector={false}
											onOpenBoard={openBoard}
											onCommandError={ctrl.setCommandError}
											bots={cloudBots}
											{...(assignment ? { assignment } : {})}
											{...(onSelectPeer ? { onSelectPeer } : {})}
										/>
									</div>
									{!compact && !ctrl.inspectedDescendant && (
										<AgentHighlightsCard
											open={ctrl.effectiveHighlightsOpen && !boardOpen}
											onClose={ctrl.handleCloseHighlights}
											agent={agent}
											thread={liveThread}
											swarmActive={ctrl.swarmActive}
															home={home}
											projectTerminals={projectTerminals}
											onSelectTerminal={onSelectTerminal}
											onNewProjectTerminal={onNewProjectTerminal}
											onKillTerminal={onKillTerminal}
											onRestartTerminal={onRestartTerminal}
											changedFileItems={changedFileItems}
											changedFilesTruncated={changedFilesTruncated}
											worktreeDiffStat={worktreeDiffStat}
											onOpenCodeChanges={onOpenCodeChanges}
											onOpenBoard={openBoard}
											localNodeIdentity={localNodeIdentity}
											nodeView={nodeView}
											nodeId={node}
											nodeName={nodeName}
											nodesClient={sandboxPillClient}
											onSelectChangedFile={onSelectChangedFile}
											onSelectDescendant={ctrl.setInspectedDescendant}
											onStopTask={onStopTask}
											onOrchestrationCommand={ctrl.handleOrchestrationCommand}
											mutationMeta={ctrl.effectiveMutationMeta}
											highlightsHudProps={ctrl.hud.highlightsHudProps}
											connected={connected}
											{...(agentMemoryScope !== undefined
												? {
														resolvedProjectKey: agentMemoryScope.projectKey ?? null,
														resolvedProjectName: agentMemoryScope.projectName ?? null,
													}
												: {})}
										/>
									)}
									{boardOpen && !compact && (
										<div
											className="absolute inset-0 z-10 flex min-h-0 min-w-0 flex-col bg-page"
											data-agent-board-overlay=""
										>
											<AgentBoardView
												agent={agent}
												thread={liveThread}
												home={home}
												swarmActive={ctrl.swarmActive}
												connected={connected}
												onBack={closeBoard}
												onClearSettled={ctrl.handleClearSwarmSettled}
												onSelectDescendant={ctrl.setInspectedDescendant}
											/>
										</div>
									)}
								</div>
							) : (
								<div className="flex flex-1 items-center justify-center p-8 text-ui text-subtle" data-agent-missing="">
									Agent session is not available on {nodeName}.
								</div>
							))}

						{(isDraft || agent) && (
							<div
								ref={composerSlotRef}
								className={cn(
									"shrink-0 bg-page",
									isDraft
										? compact
											? "px-3 py-3"
											: cn(
													"py-8 pl-5 duration-[180ms] ease-(--ease-standard) motion-reduce:transition-none sm:transition-[padding-right]",
													ctrl.effectiveHighlightsOpen ? "inspector-safe-draft" : "pr-5",
												)
										: compact
											? "px-3 pt-2 pb-3"
											: "px-5 pt-1 pb-5",
									isDraft && rollbackNudge && draftController.error && "pika-rollback-nudge",
								)}
								data-thread-composer-slot={isDraft ? "draft" : "agent"}
							>
								{!isDraft && ctrl.commandError && (
									<div className={cn("mx-auto mb-2 w-full", !compact && "max-w-chat")}>
										<ComposerAlertBanner
											message={ctrl.commandError}
											onDismiss={() => ctrl.setCommandError(undefined)}
											dataAttr={{ "data-agent-command-error": "" }}
										/>
									</div>
								)}
								{!isDraft && collaboration}
								{isDraft && (
									<DraftTargetRail
										nodeId={node}
										nodeName={nodeName}
										availableNodes={props.availableNodes}
										onSelectNode={props.onSelectNode}
										workspaces={props.workspaces}
										onCreateWorkspace={props.onCreateWorkspace}
										logicalProjects={logicalProjects}
										repoKey={repoKey}
										activeProjectId={activeProjectId}
										onOpenProjectManager={onOpenProjectManager}
										home={home}
										controller={draftController}
										connected={connected}
										compact={compact}
										onOpenSpawnDialog={onOpenSpawnDialog}
									/>
								)}
								<ComposerDock
									composerRef={composerRef}
									{...(isDraft ? { draftPlace: project } : agent ? { draftPlace: { node, conversation: agent.agentId } } : {})}
									onMentionTriggerChange={isDraft ? draftController.setMentionRequested : undefined}
									onDraftActivity={isDraft && rollbackNudge ? clearRollbackNudge : undefined}
									nodeId={node}
									providers={providers}
									provider={isDraft ? draftController.provider : agent?.provider}
									modelId={isDraft ? draftController.modelId : agent?.model}
									onSelectModel={isDraft ? draftController.handleSelectModel : ctrl.handleSelectModel}
									canManageProviders={clientRole === "admin"}
									onConnectProvider={onConnectProvider}
									thinking={activeThinking}
									onThinkingChange={isDraft ? draftController.handleThinkingChange : ctrl.handleSelectThinking}
									{...(isDraft && draftController.responseLanguage ? { responseLanguage: draftController.responseLanguage } : {})}
									{...(isDraft ? { onChangeResponseLanguage: draftController.handleResponseLanguageChange } : {})}
									{...(isDraft ? {} : buildAgentLiveComposerProps({ agent, thread: liveThread, ctrl, onPrewarm, onOpenBoard: openBoard, compact }))}
									{...(sandboxPill ? { sandboxPill } : {})}
									{...(!isDraft && agent ? { onSelectContextCategory: setInspectedContextCategory } : {})}
									{...(surfaceChips ? { surfaceChips } : {})}
									{...(onDismissSurfaceChip ? { onDismissSurfaceChip } : {})}
									{...(onConsumeSurfaceChips ? { onConsumeSurfaceChips } : {})}
									{...(onSelectSurfaceChip ? { onSelectSurfaceChip } : {})}
									filePaths={isDraft ? draftController.resolvedFilePaths : ctrl.resolvedAgentFilePaths}
									{...(ctrl.recentFilePaths && ctrl.recentFilePaths.length > 0 ? { recentFilePaths: ctrl.recentFilePaths } : {})}
									filePathsLoading={isDraft ? draftController.filePathsLoading : ctrl.agentFilesLoading}
									availableCommands={ctrl.resolvedCommands}
									slashCommandKind="agent"
									running={ctrl.running}
									disabled={!connected}
									offlineDraft={!connected && !!props.offlineDraft}
									autoFocus={isDraft && !compact}
									error={isDraft ? draftController.error : undefined}
									{...(isDraft ? { onDismissError: () => draftController.setError(undefined) } : {})}
									placeholder={isDraft ? (compact ? "Ask anything…" : "Ask anything, @ to mention files, / for commands…") : undefined}
									onSubmit={handleSubmit}
									modelPreferences={isDraft ? draftController.prefs : ctrl.modelPrefs}
									onModelPreferencesChange={isDraft ? draftController.setPrefs : ctrl.setModelPrefs}
									compact={compact}
									{...composerHudProps}
									{...(compact ? { className: "max-w-none" } : {})}
								/>
							</div>
						)}
					</div>

					{!isDraft && agent && (
						<>
							<AgentDescendantOverlay
								selection={ctrl.inspectedDescendant}
								agentId={agent.agentId}
								thread={liveThread}
								swarmActive={ctrl.swarmActive}
								connected={connected}
								onClose={() => ctrl.setInspectedDescendant(null)}
								onStopTask={onStopTask}
								onSteerWorker={ctrl.handleSteerWorker}
								onOrchestrationCommand={ctrl.handleOrchestrationCommand}
								mutationMeta={ctrl.effectiveMutationMeta}
							/>
							<ContextDetailsDialog
								open={inspectedContextCategory !== null}
								initialCategory={inspectedContextCategory ?? "systemPrompt"}
								onOpenChange={(nextOpen) => {
									if (!nextOpen) setInspectedContextCategory(null);
								}}
								agent={agent}
								thread={liveThread}
								telemetry={ctrl.hud.resolvedTelemetry}
								contextUsage={agent.contextUsage}
								connected={connected}
								{...(onReadContextDetails ? { onReadContextDetails: (cat) => onReadContextDetails(agent.agentId, cat) } : {})}
							/>
						</>
					)}
					<DraftFolderPickerModal nodeName={nodeName} home={home} controller={draftController} />
				</div>
			</MarkdownFileResolverContext.Provider>
		</AgentStreamTargetProvider>
	);
}
