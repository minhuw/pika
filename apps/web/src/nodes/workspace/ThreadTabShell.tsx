import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { MarkdownFileResolverContext } from "../../components/Markdown";
import { cx } from "../../components/ui";
import { ApiContext, ApiError, apiErrorCode, type PikaApi } from "../../lib/api";
import { agentLabel, type AgentThreadState } from "../client";
import { isAgentSandboxState, type NodeCloudControlMode } from "../contract";
import { useOptionalWorkspaceRuntime } from "../runtime";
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
import type { NodeFiles } from "../files";
import { projectPlace, type SendOutcome, useMessageDrafts } from "../message-drafts";
import type { AgentMutationMeta } from "../optimistic-ledger";
import { AgentStreamTargetProvider, useAgentStreamSource, useAgentThread, type AgentStreamSource } from "./AgentStreamContext";
import { AgentDescendantOverlay, AgentHighlightsCard, AgentThreadTranscriptBody, buildAgentLiveComposerProps } from "./AgentThreadView";
import { ComposerAlertBanner, ComposerDock, type ComposerDockHandle, type ComposerDockProps, type ComposerSent, type ComposerSubmitPayload, type HarnessSlashCommand } from "./ComposerDock";
import { BotCollaborationBar, NeedsUpgradeBanner } from "./AgentCollaboration";
import {
	type BotCatalogEntry,
	createBotNameLookup,
	deriveAgentActor,
	hasCloudCapability,
	needsCloudUpgrade,
} from "./cloudCollaboration";
import { SandboxStatusPill, type SandboxStatusData } from "./SandboxStatusPill";
import { DraftFolderPickerModal, DraftTargetHeader, useDraftTargetController, type DraftNodeOption, type DraftThreadSubmitParams, type OpenSpawnDialogContext } from "./DraftThreadView";
import { ContextDetailsDialog } from "./hud/ContextDetailsDialog";
import type { LogicalProject, WorkspaceSummary } from "../../lib/types";
import { computeLocalProjectKey, normalizeCanonicalRepoKey, resolveAgentMemoryScope, resolveCheckoutRepoKey, resolveDefaultProjectContext } from "./projectContext";
import { ProjectContextSelector } from "./ProjectContextSelector";
import type { FloatingHighlightsChangedFile, FloatingHighlightsTerminalItem } from "./FloatingHighlightsCard";
import { isThinkingLevel, type HarnessModelProvider } from "./modelPreferences";
import type { SurfaceContextChip } from "./surfaceContext";
import {
	errorMessage,
	prefersReducedMotion,
	useAgentThreadController,
	useWorkspaceFileResolver,
	type ComposerServiceTierProp,
	type ComposerTelemetryProp,
	type HighlightsChatroomsProp,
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
const EMPTY_LOGICAL_PROJECTS: readonly LogicalProject[] = [];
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
	const keepsDrafts = useMessageDrafts() !== null;
	// Of the project it was begun in: another target, or a list of checkouts that comes late, must not take the text away.
	const [project] = useState(() => projectPlace(node, checkouts, props.activeWorktreePath));

	const draftController = useDraftTargetController({ ...props, nodeId: node, checkouts, providers, active: isDraft });
	const ctrl = useAgentThreadController({ ...props, thread: liveThread, active: !isDraft, resetDraftOnSwitch: false, onCommand, storeOwnedOptimistic, composerRef });

	const runtime = useOptionalWorkspaceRuntime();
	const nodesClient = runtime?.client ?? null;
	const api = useContext(ApiContext);
	const sandboxPill = useMemo(() => {
		if (isDraft || !agent || !nodesClient || !isAgentSandboxState(agent.sandbox)) return undefined;
		const sandbox = agent.sandbox;
		const supported = nodesClient.hasCapability(node, "sandbox");
		if (!supported) return undefined;
		const command = (payload: AgentCommand) => nodesClient.commandAgent(node, agent.agentId, payload, { skipOptimistic: true });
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
				onSetEnabled={async (enabled) => { await command({ type: "set_sandbox", enabled }); }}
				onAllow={async (path, scope) => { await command({ type: "sandbox_allow", path, scope }); }}
				onDeny={async (path) => { await command({ type: "sandbox_deny", path }); }}
				onRefreshProbe={async () => { await nodesClient.nodeSandboxStatus(node, true); }}
				onLoadStatus={loadStatus}
			/>
		);
	}, [agent, connected, isDraft, node, nodesClient]);

	const agentId = agent?.agentId;
	const hasAgentController = Boolean(agent?.controller);

	const subscribeNodes = useCallback(
		(listener: () => void) => (nodesClient ? nodesClient.subscribe(listener) : NOOP_SUBSCRIBE()),
		[nodesClient],
	);
	const getCollabNodeView = useCallback(
		() => (nodesClient && !isDraft && agentId ? nodesClient.getSnapshot().nodes.find((view) => view.info.id === node) : undefined),
		[agentId, isDraft, node, nodesClient],
	);
	const collabNodeView = useSyncExternalStore(subscribeNodes, getCollabNodeView, () => undefined);
	const collabNodeVersion = collabNodeView ? (collabNodeView.link.kind === "ready" ? collabNodeView.link.welcome.version : collabNodeView.info.version) : undefined;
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

	const [nodeCloudControlMode, setNodeCloudControlMode] = useState<NodeCloudControlMode | undefined>(undefined);
	useEffect(() => {
		if (isDraft || !agentId || !nodesClient || !connected || !collabCloudCapable) {
			setNodeCloudControlMode(undefined);
			return;
		}
		let cancelled = false;
		void nodesClient
			.nodeCloudControlStatus(node)
			.then((res) => {
				if (!cancelled) setNodeCloudControlMode(res?.mode);
			})
			.catch(() => {
				if (!cancelled) setNodeCloudControlMode(undefined);
			});
		return () => {
			cancelled = true;
		};
	}, [agentId, collabCloudCapable, connected, isDraft, node, nodesClient]);

	const [assignProjectSelection, setAssignProjectSelection] = useState<{ agentId: string; projectId: string | null } | null>(null);
	const agentRepoKey = useMemo(() => {
		if (!agent) return null;
		const rawKey = agent.projectKey?.trim();
		if (rawKey) {
			return rawKey.startsWith("repo:") ? (normalizeCanonicalRepoKey(rawKey) ?? rawKey) : rawKey;
		}
		if (agent.checkoutId) {
			const checkout = checkouts.find((c) => c.id === agent.checkoutId);
			const resolved = resolveCheckoutRepoKey(checkout, undefined, node);
			if (resolved) return resolved;
		}
		if (agent.cwd) {
			return computeLocalProjectKey(node, agent.cwd);
		}
		return null;
	}, [agent, checkouts, node]);
	const explicitAssignProjectId =
		agent && assignProjectSelection?.agentId === agent.agentId ? assignProjectSelection.projectId : undefined;
	const boundAgentProjectId = agent?.projectId !== undefined ? agent.projectId : rememberedProjectId;
	const effectiveExplicitProjectId =
		explicitAssignProjectId !== undefined ? explicitAssignProjectId : boundAgentProjectId;
	const agentProjectContext = useMemo(
		() =>
			resolveDefaultProjectContext({
				projects: logicalProjects ?? EMPTY_LOGICAL_PROJECTS,
				repoKey: agentRepoKey,
				activeSidebarProjectId: activeProjectId ?? null,
				explicitProjectId: effectiveExplicitProjectId,
			}),
		[activeProjectId, agentRepoKey, effectiveExplicitProjectId, logicalProjects],
	);
	const effectiveAssignProjectId = projectId !== undefined ? projectId : agentProjectContext.projectId;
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
		if (isDraft || !agent || (!nodesClient && !api)) return undefined;
		const actor = deriveAgentActor(agent, botNameOf);
		const showHumanAssign = actor.kind === "human" && clientRole === "admin" && connected && Boolean(api) && cloudBots.length > 0;
		const showBar = actor.kind === "bot" || showHumanAssign;
		if (!collabNeedsUpgrade && !showBar) return undefined;
		const showAssignProjectSelector = showHumanAssign && projectId === undefined && agentProjectContext.mode === "multi";
		const run = async (action: () => Promise<unknown>) => {
			if (collabBusy) return;
			setCollabBusy(true);
			try {
				await action();
			} finally {
				setCollabBusy(false);
			}
		};
		const onTakeOver = nodesClient
			? () => run(() => nodesClient.agentTakeOver(node, agent.agentId, agent.sessionId))
			: undefined;
		const onAssign = api
			? (botId: string) =>
					run(() =>
						api.assignNodeAgentToBot(node, agent.agentId, {
							botId,
							...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
							...(effectiveAssignProjectId ? { projectId: effectiveAssignProjectId } : {}),
							...(agent.controller?.controllerGeneration !== undefined && agent.controller.controllerGeneration >= 1
								? { expectedControllerGeneration: agent.controller.controllerGeneration }
								: {}),
						}),
					)
			: undefined;
		return (
			<div className={cx("mx-auto mb-2 w-full space-y-1.5", !compact && "max-w-chat")} data-agent-collaboration="">
				<NeedsUpgradeBanner
					nodeName={nodeName}
					{...(collabNodeVersion ? { version: collabNodeVersion } : {})}
					needsUpgrade={collabNeedsUpgrade}
				/>
				{showAssignProjectSelector && (
					<div className="flex flex-wrap items-center gap-2" data-assign-project-context="">
						<span className="text-meta text-subtle">Project context</span>
						<ProjectContextSelector
							projects={logicalProjects ?? EMPTY_LOGICAL_PROJECTS}
							repoKey={agentRepoKey}
							activeSidebarProjectId={activeProjectId ?? null}
							value={effectiveExplicitProjectId}
							onChange={(nextProjectId) =>
								setAssignProjectSelection({ agentId: agent.agentId, projectId: nextProjectId })
							}
							{...(onOpenProjectManager ? { onOpenProjectManager } : {})}
							disabled={collabBusy || !connected}
							compact={compact}
							ariaLabel="Project context for Bot assignment"
						/>
					</div>
				)}
				<BotCollaborationBar
					key={agent.agentId}
					actor={actor}
					runState={ctrl.runState}
					connected={connected}
					isOwner={clientRole === "admin"}
					cloudCapable={collabCloudCapable}
					assignBots={cloudBots}
					{...(nodeCloudControlMode ? { nodeCloudControlMode } : {})}
					{...(agent.controller?.scratchRestricted !== undefined ? { scratchRestricted: agent.controller.scratchRestricted } : {})}
					busy={collabBusy}
					{...(onTakeOver ? { onTakeOver } : {})}
					{...(onAssign ? { onAssign } : {})}
				/>
			</div>
		);
	}, [
		activeProjectId,
		agent,
		agentProjectContext.mode,
		agentRepoKey,
		api,
		botNameOf,
		clientRole,
		cloudBots,
		collabBusy,
		collabCloudCapable,
		collabNeedsUpgrade,
		collabNodeVersion,
		compact,
		connected,
		ctrl.runState,
		effectiveAssignProjectId,
		effectiveExplicitProjectId,
		isDraft,
		logicalProjects,
		node,
		nodeCloudControlMode,
		nodeName,
		nodesClient,
		onOpenProjectManager,
		projectId,
	]);

	const [rollbackNudge, setRollbackNudge] = useState(false);
	const [draftHeaderExiting, setDraftHeaderExiting] = useState(false);
	const [draftHeaderExitActive, setDraftHeaderExitActive] = useState(false);
	const [inspectedContextCategory, setInspectedContextCategory] = useState<AgentContextCategory | null>(null);

	const composerSlotRef = useRef<HTMLDivElement>(null);
	const prevComposerTopRef = useRef<number | null>(null);
	const prevModeRef = useRef<"draft" | "agent">(mode);
	const draftExitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const draftExitRafRef = useRef<number | null>(null);

	useEffect(
		() => () => {
			if (draftExitTimerRef.current !== null) clearTimeout(draftExitTimerRef.current);
			if (draftExitRafRef.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(draftExitRafRef.current);
		},
		[],
	);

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

	const triggerDraftHeaderFadeOut = useCallback(() => {
		if (prefersReducedMotion()) return;
		if (draftExitTimerRef.current !== null) clearTimeout(draftExitTimerRef.current);
		if (draftExitRafRef.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(draftExitRafRef.current);
		setDraftHeaderExiting(true);
		setDraftHeaderExitActive(false);
		if (typeof requestAnimationFrame === "function") {
			draftExitRafRef.current = requestAnimationFrame(() => {
				draftExitRafRef.current = null;
				setDraftHeaderExitActive(true);
			});
		} else {
			setDraftHeaderExitActive(true);
		}
		draftExitTimerRef.current = setTimeout(() => {
			draftExitTimerRef.current = null;
			setDraftHeaderExiting(false);
			setDraftHeaderExitActive(false);
		}, 130);
	}, []);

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
			if (asyncRollback) {
				setDraftHeaderExiting(false);
				setDraftHeaderExitActive(false);
			}
			composerRef.current?.restoreLastDraft();
			draftController.setError(errorMessage(failure));
			setRollbackNudge(true);
			if (asyncRollback) queueMicrotask(() => composerRef.current?.focus());
		};

		prevComposerTopRef.current = composerSlotRef.current?.getBoundingClientRect().top ?? null;
		setRollbackNudge(false);
		ctrl.setCommandError(undefined);
		ctrl.setScrollPinTrigger((n) => n + 1);
		triggerDraftHeaderFadeOut();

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

	const activeThinking: AgentThinkingLevel | undefined = isDraft ? draftController.thinking : isThinkingLevel(agent?.thinking) ? agent.thinking : undefined;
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
				className={cx("relative flex min-h-0 min-w-0 flex-1 bg-[var(--ws-inset,var(--color-page))] text-ink", className)}
				data-thread-shell={isDraft ? "draft" : "agent"}
				data-thread-mount-key={mountKey}
				{...(isDraft ? { "data-draft-thread": "" } : agent ? { "data-agent-thread": agent.agentId, "data-agent-status": ctrl.runState, "aria-label": agentLabel(agent) } : {})}
			>
				<div className={cx("relative flex min-h-0 min-w-0 flex-1 flex-col", isDraft && (compact ? "justify-end overflow-y-auto" : "justify-center overflow-y-auto"))}>
					{isDraft ? (
						<div className={cx("mx-auto w-full shrink-0", compact ? "px-3 pt-3 pb-2" : "px-5 pt-8 pb-3")} data-draft-header-slot="">
							<div className={cx(!compact && "mx-auto max-w-chat")}>
							<DraftTargetHeader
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
							</div>
						</div>
					) : agent ? (
						<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
							{draftHeaderExiting && (
								<div
									aria-hidden="true"
									data-draft-header-exiting=""
									className={cx(
										"pointer-events-none absolute inset-x-0 top-0 z-10 mx-auto w-full transition-opacity duration-(--dur-micro) ease-(--ease-standard) motion-reduce:transition-none",
										compact ? "px-3 pt-3" : "px-5 pt-6",
										draftHeaderExitActive ? "opacity-0" : "opacity-100",
									)}
								>
									<div className={cx("space-y-2 px-0.5", !compact && "mx-auto max-w-chat")}>
										<div className="text-heading font-semibold text-ink">New Agent</div>
										<div className="flex flex-wrap items-center gap-2 text-meta text-muted">
											<span className="font-medium text-ink">{nodeName}</span>
											<span className="text-subtle">·</span>
											<span className="truncate font-medium text-ink">{draftController.targetTriggerLabel}</span>
										</div>
									</div>
								</div>
							)}
							<AgentThreadTranscriptBody
								{...props}
								agent={agent}
								thread={liveThread}
								onAttach={onAttach}
								onDetach={onDetach}
								onCommand={onCommand}
								onRespond={onRespond}
								onStop={onStop}
								highlightsOpen={ctrl.effectiveHighlightsOpen}
								onCloseHighlights={ctrl.handleCloseHighlights}
								telemetry={ctrl.hud.resolvedTelemetry}
								mutationMeta={ctrl.effectiveMutationMeta}
								visibleOptimisticPrompts={ctrl.visibleOptimisticPrompts}
								scrollPinTrigger={ctrl.scrollPinTrigger}
								mountKey={mountKey}
								compact={compact}
								hideHeader={hideHeader}
								renderInspector={false}
								onCommandError={ctrl.setCommandError}
								bots={cloudBots}
							/>
							{!compact && (
								<AgentHighlightsCard
									open={ctrl.effectiveHighlightsOpen}
									onClose={ctrl.handleCloseHighlights}
									agent={agent}
									thread={liveThread}
									swarmActive={ctrl.swarmActive}
									onClearSwarmSettled={ctrl.handleClearSwarmSettled}
									home={home}
									projectTerminals={projectTerminals}
									onSelectTerminal={onSelectTerminal}
									onNewProjectTerminal={onNewProjectTerminal}
									onKillTerminal={onKillTerminal}
									onRestartTerminal={onRestartTerminal}
									changedFileItems={changedFileItems}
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
						</div>
					) : (
						<div className="flex flex-1 items-center justify-center p-8 text-ui text-subtle" data-agent-missing="">
							Agent session is not available on {nodeName}.
						</div>
					)}

					{(isDraft || agent) && (
						<div
							ref={composerSlotRef}
							className={cx(
								"shrink-0 bg-[var(--ws-inset,var(--color-page))]",
								isDraft ? (compact ? "px-3 pt-1 pb-3" : "px-5 pt-0 pb-8") : compact ? "px-3 pt-2 pb-3" : "px-5 pt-1 pb-5",
								isDraft && rollbackNudge && draftController.error && "pika-rollback-nudge",
							)}
							data-thread-composer-slot={isDraft ? "draft" : "agent"}
						>
							{!isDraft && ctrl.commandError && (
								<div className={cx("mx-auto mb-2 w-full", !compact && "max-w-chat")}>
									<ComposerAlertBanner
										message={ctrl.commandError}
										onDismiss={() => ctrl.setCommandError(undefined)}
										dataAttr={{ "data-agent-command-error": "" }}
									/>
								</div>
							)}
							{!isDraft && collaboration}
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
								{...(isDraft ? {} : buildAgentLiveComposerProps({ agent, thread: liveThread, ctrl, onPrewarm, compact }))}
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
