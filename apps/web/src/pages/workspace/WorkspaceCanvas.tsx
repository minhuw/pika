import { type ReactNode, useMemo, useState } from "react";
import { CloudConversationCanvas } from "../../cloud/CloudConversationCanvas";
import type { CloudConversationsController } from "../../cloud/useCloudConversations";
import { DesktopUpdateBanner } from "../../components/DesktopUpdateBanner";
import { Icon } from "../../components/icons";
import { BUTTON, Callout, cx } from "../../components/ui";
import { PortalContainer } from "../../components/ui-shadcn/portal";
import type { IceServersResponse, LogicalProject, WorkspaceSummary } from "../../lib/types";
import { FleetCanvas, type FleetCanvasProps, type FleetNodeItem } from "../../nodes/chrome/FleetView";
import { PikaArchiveCanvas, type PikaArchiveSection } from "../../nodes/chrome/PikaArchiveView";
import { SidebarColumn, type SidebarColumnState, SidebarFrameProvider } from "../../nodes/chrome/SidebarColumn";
import { tip, WorkspaceTooltips } from "../../nodes/chrome/Tooltips";
import { WORKSPACE_ROOT } from "../../nodes/chrome/tokens";
import { agentLabel, type AgentThreadState, type NodesClient, type NodesSnapshot, type NodeView } from "../../nodes/client";
import type { AgentInfo, AgentModelProviderCatalog, Checkout, TerminalInfo } from "../../nodes/contract";
import type { EditorSnapshot, EditorStore } from "../../nodes/editor";
import { BrowserTab } from "../../nodes/panes/BrowserTab";
import { DesktopTab } from "../../nodes/panes/DesktopTab";
import type { Renderer } from "../../nodes/renderer";
import { requestSearchFocus } from "../../nodes/search-helpers";
import { resolveSlashCommands } from "../../nodes/slash-commands";
import { BotsCanvas } from "../../nodes/workspace/BotsView";
import { ActorBadge } from "../../nodes/workspace/AgentCollaboration";
import { type BotCatalogEntry, createBotNameLookup, deriveAgentActor } from "../../nodes/workspace/cloudCollaboration";
import { resolveAgentMemoryScope } from "../../nodes/workspace/projectContext";
import { CompanionAgentPane, type CompanionSessionOption } from "../../nodes/workspace/CompanionAgentPane";
import type { FloatingHighlightsChangedFile, FloatingHighlightsTerminalItem } from "../../nodes/workspace/FloatingHighlightsCard";
import { LspReferenceDrawer } from "../../nodes/workspace/LspReferenceDrawer";
import { MachineCanvas } from "../../nodes/workspace/MachineCanvas";
import { type MajorMode, saveSessionMajorMode, type ShellDomain } from "../../nodes/workspace/majorMode";
import { newId, tabTerminals, type Workspace, type WorkspaceTab } from "../../nodes/workspace/model";
import { CodeStatusBar } from "../../nodes/workspace/CodeStatusBar";
import { CodeTerminalDrawer } from "../../nodes/workspace/StudioBars";
import type { DocumentMachines } from "../../documents/host";
import type { FileAgents } from "../../nodes/workspace/fileAgents";
import type { CodeContextSelection, SurfaceContextChip } from "../../nodes/workspace/surfaceContext";
import type { SlotRegistry } from "../../nodes/workspace/slots";
import { TerminalLayer } from "../../nodes/workspace/TerminalLayer";
import { ThreadTabShell } from "../../nodes/workspace/ThreadTabShell";
import { WorkspaceView } from "../../nodes/workspace/WorkspaceView";
import type { useAgentWorkspaceActions } from "./useAgentWorkspaceActions";
import type { BotsWorkspaceController } from "./useBotsWorkspace";
import { ChatroomsWorkbenchCanvas, type ChatroomsWorkspaceController } from "./useChatroomsWorkspace";
import { EMPTY_MODEL_PROVIDERS } from "./useNodeWorkspaceHooks";
import type { useSurfaceModes } from "./useSurfaceModes";
import type { useTerminalPaneActions } from "./useTerminalPaneActions";
import type { SelectMajorModeTarget } from "./useWorkspaceCommands";
import { usePhoneViewport } from "../../lib/phone";
import { selectWorkspaceCanvas } from "./shellSelectors";
import { useCompanionOpen, useWorkspaceShell, useWorkspaceShellSelector } from "./WorkspaceContext";
import { useShallow } from "zustand/react/shallow";
import { NodeGate } from "./WorkspaceSidebars";

/** Shared non-node workspace domain canvases (`pika`, `fleet`, `chatrooms`) reused by connected & fallback shells. */
export function renderWorkspaceSharedDomain({
	domain,
	pikaSection,
	fleet,
	chatrooms,
}: {
	domain: ShellDomain;
	pikaSection: PikaArchiveSection;
	fleet: Omit<FleetCanvasProps, "chatroomsPath">;
	chatrooms?: {
		ctrl: ChatroomsWorkspaceController;
	};
}): ReactNode | null {
	if (domain === "pika") {
		return (
			<div className="flex min-h-0 flex-1 flex-col">
				<PikaArchiveCanvas section={pikaSection} />
			</div>
		);
	}
	if (domain === "fleet") {
		return (
			<div className="flex min-h-0 flex-1 flex-col" data-workspace-subview="active">
				<FleetCanvas {...fleet} chatroomsPath="/workspace/chatrooms" />
			</div>
		);
	}
	if (domain === "chatrooms" && chatrooms) {
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-page text-ink" data-workspace-subview="chatrooms">
				<ChatroomsWorkbenchCanvas ctrl={chatrooms.ctrl} />
			</div>
		);
	}
	return null;
}

/** An empty workspace: what is missing and what to do, centred in the space it leaves. */
export function WorkspaceEmpty({ title, children }: { title: string; children?: ReactNode }) {
	return (
		<div className="flex min-h-0 flex-1 items-center justify-center p-8" data-empty-state="">
			<div className="max-w-[420px] text-center">
				<h2 className="text-ui font-semibold text-ink">{title}</h2>
				{children && <p className="mt-1.5 text-talk text-muted">{children}</p>}
			</div>
		</div>
	);
}

/** The window: one sidebar, then the canvas under its bar. The frame owns the sidebar's column; a view passes only what it lists. */
export function WorkspaceFrame({
	activityRail,
	column,
	sidebar,
	topStrip,
	darwinDesktop = false,
	children,
	overlays,
}: {
	/** The places, the fleet, and Settings (`ActivityRail`), which hold `sidebar` between them. */
	activityRail: ReactNode;
	column: SidebarColumnState;
	sidebar?: ReactNode;
	/** The bar of the canvas. A view that draws its own puts `ShowSidebarButton` first in it. */
	topStrip?: ReactNode;
	darwinDesktop?: boolean;
	children: ReactNode;
	overlays?: ReactNode;
}) {
	const [root, setRoot] = useState<HTMLDivElement | null>(null);
	return (
		<div ref={setRoot} className="ws-shell relative flex h-full min-h-0 overflow-hidden" data-nodes-page="" {...WORKSPACE_ROOT}>
			<PortalContainer.Provider value={root}>
				<SidebarFrameProvider column={column} darwinDesktop={darwinDesktop} root={root}>
					{column.open && (
						<SidebarColumn column={column} darwinDesktop={darwinDesktop} content={sidebar}>
							{activityRail}
						</SidebarColumn>
					)}
					<div className="ws-inset-sheet flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
						{topStrip}
						<DesktopUpdateBanner />
						<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
					</div>
				</SidebarFrameProvider>
				{overlays}
				<WorkspaceTooltips root={root} />
			</PortalContainer.Provider>
		</div>
	);
}

export interface WorkspaceMainCanvasProps {
	client: NodesClient | null;
	snapshot: NodesSnapshot;
	selected: NodeView | undefined;
	ready: NodeView | undefined;
	readyFiles: ReturnType<NodesClient["files"]> | undefined;
	readyListFolders: ((path: string) => Promise<string[]>) | undefined;
	readyDraftPickNative: ((initialPath?: string) => Promise<string | null>) | undefined;
	home: string;
	place: string | undefined;
	placeRoot: string;
	workspace: Workspace | undefined;
	activeWorkspaceTab: WorkspaceTab | undefined;
	editors: EditorStore | undefined;
	editorSnapshot: EditorSnapshot;
	slots: ReturnType<SlotRegistry["forNode"]> | undefined;
	registry: SlotRegistry;
	agentsMap: ReadonlyMap<string, AgentInfo>;
	modelCatalogs: ReadonlyMap<string, readonly AgentModelProviderCatalog[]>;
	theme: "light" | "dark";
	lingerWarning: boolean;
	canAgent: boolean;
	workspaces?: readonly WorkspaceSummary[];
	logicalProjects?: readonly LogicalProject[];
	agentProjectByKey?: Readonly<Record<string, string | null>>;
	onOpenProjectManager?: () => void;
	onCreateWorkspace?: () => void;
	changedFileItems: readonly FloatingHighlightsChangedFile[] | undefined;
	projectTerminals?: readonly FloatingHighlightsTerminalItem[];
	onNewProjectTerminal?: (() => void) | undefined;
	onSelectChangedFile: (path: string) => void;
	onOpenChangesSidebar?: () => void;
	onShowFiles?: () => void;
	onOpenPlaceMenu?: (anchor: HTMLElement) => void;
	onSelectSurfaceChip?: (chip: SurfaceContextChip) => void;
	fileAgents?: FileAgents;
	documentMachines?: DocumentMachines;
	appSidebarVisible?: boolean;
	codeBranch?: string;
	codeChangedCount?: number;
	onSelectChatroom: (room: string) => void;
	onOpenMemory?: (scopeKey?: string) => void;
	onConnectProvider: (nodeId: string, providerId?: string) => void;
	onRefreshChanges: () => void;
	onLayout: () => void;
	mintIceServers: () => Promise<IceServersResponse>;
	resolvedBoundAgentId: string | undefined;
	boundAgentInfo: AgentInfo | undefined;
	boundAgentThread: AgentThreadState | undefined;
	boundAgentRunning: boolean;
	codeDrawerTerminal: TerminalInfo | undefined;
	companionWidth: number;
	setCompanionWidth: (width: number) => void;
	companionSessions: readonly CompanionSessionOption[];
	selectMajorMode: (mode: MajorMode, target?: SelectMajorModeTarget) => void;
	agentCtrl: ReturnType<typeof useAgentWorkspaceActions>;
	botsCtrl: BotsWorkspaceController;
	cloudCtrl: CloudConversationsController;
	chatroomsCtrl: ChatroomsWorkspaceController;
	surfaces: ReturnType<typeof useSurfaceModes>;
	terminalCtrl: ReturnType<typeof useTerminalPaneActions>;
	relayOn: boolean;
	needs: number;
	failed: number;
	working: number;
	onNotify?: () => void;
	rendererFallback: Renderer | undefined;
	healthVersion: string | undefined;
	healthRevision: string | undefined;
	onSelectNode?: (nodeId: string) => void;
	onSelectAgent?: (key: string) => void;
	onStopAgent?: (nodeId: string, agentId: string) => void;
	onNewTerminal?: (nodeId: string, place?: string) => void;
	onSelectCheckout?: (nodeId: string, checkout: Checkout) => void;
}

export type CompanionDockProps = Pick<
	WorkspaceMainCanvasProps,
	| "client"
	| "readyFiles"
	| "readyListFolders"
	| "readyDraftPickNative"
	| "home"
	| "place"
	| "placeRoot"
	| "modelCatalogs"
	| "canAgent"
	| "logicalProjects"
	| "agentProjectByKey"
	| "onOpenProjectManager"
	| "onSelectSurfaceChip"
	| "onSelectChatroom"
	| "onConnectProvider"
	| "resolvedBoundAgentId"
	| "boundAgentInfo"
	| "boundAgentThread"
	| "companionWidth"
	| "setCompanionWidth"
	| "companionSessions"
	| "selectMajorMode"
	| "agentCtrl"
	| "surfaces"
> & {
	ready: NodeView;
	/** Replaces the bound-session switch: Documents lists the sessions of every node, not only this one's. */
	sessionChoice?: { sessions: readonly CompanionSessionOption[]; activeId: string | undefined; onSelect: (id: string) => void };
	/** Above the thread. */
	notice?: ReactNode;
	/** Beside the bar of the canvas, as in Documents. That bar then has the only button that hides and shows the agent. */
	atWindowTop?: boolean;
	/** Cloud Bot catalog for actor display names & owner Assign inside the docked agent. */
	bots?: readonly BotCatalogEntry[];
};

/** The Docked Right Agent (`docs/specs/DESIGN_SYSTEM.md`, "Docked agent"), beside every human-driven mode and Documents. */
export function CompanionDock({
	client,
	ready,
	readyFiles,
	readyListFolders,
	readyDraftPickNative,
	home,
	place,
	placeRoot,
	modelCatalogs,
	canAgent,
	logicalProjects,
	agentProjectByKey,
	onOpenProjectManager,
	onSelectSurfaceChip,
	onSelectChatroom,
	onConnectProvider,
	resolvedBoundAgentId,
	boundAgentInfo,
	boundAgentThread,
	companionWidth,
	setCompanionWidth,
	companionSessions,
	selectMajorMode,
	agentCtrl,
	surfaces,
	sessionChoice,
	notice,
	atWindowTop = false,
	bots,
}: CompanionDockProps) {
	const shell = useWorkspaceShell();
	const layout = useWorkspaceShellSelector((state) => state.layout);
	const botNameOf = useMemo(() => createBotNameLookup(bots), [bots]);
	const { agentActions } = agentCtrl;
	const offline = !!sessionChoice && ready.link.kind !== "ready" && !!boundAgentInfo;
	const companionMode: "draft" | "agent" = !agentCtrl.companionDraft && boundAgentInfo && (agentActions || offline) ? "agent" : "draft";
	const companionDraftSurfaceKey = agentCtrl.companionDraftKeyByNode[ready.info.id] ?? `companion-draft:${ready.info.id}`;
	const companionSurfaceKey =
		companionMode === "agent" && boundAgentInfo
			? (agentCtrl.companionAgentMountKey[`${ready.info.id}:${boundAgentInfo.agentId}`] ??
				`companion:${ready.info.id}:${boundAgentInfo.agentId}`)
			: companionDraftSurfaceKey;
	const phone = usePhoneViewport();
	const companion = useCompanionOpen();
	return (
		<CompanionAgentPane
			open={companion.open}
			width={companionWidth}
			onWidthChange={setCompanionWidth}
			sessions={sessionChoice?.sessions ?? companionSessions}
			{...(offline && boundAgentInfo ? { fallbackTitle: agentLabel(boundAgentInfo, ready.link.kind === "ready" ? ready.link.welcome?.home : undefined) } : {})}
			{...(sessionChoice
				? sessionChoice.activeId && !agentCtrl.companionDraft
					? { activeSessionId: sessionChoice.activeId }
					: {}
				: !agentCtrl.companionDraft && resolvedBoundAgentId
					? { activeSessionId: resolvedBoundAgentId }
					: {})}
			onSelectSession={(sessionId) => {
				if (sessionChoice) return sessionChoice.onSelect(sessionId);
				saveSessionMajorMode(`${ready.info.id}:${sessionId}`, layout.majorMode);
				agentCtrl.setCompanionDraft(false);
				agentCtrl.setBoundAgentByNode((current) => ({ ...current, [ready.info.id]: sessionId }));
			}}
			{...(canAgent
				? {
						onNewSession: () => {
							agentCtrl.setCompanionDraftKeyByNode((prev) => ({
								...prev,
								[ready.info.id]: `companion-draft:${ready.info.id}:${newId("cd-")}`,
							}));
							agentCtrl.setCompanionDraft(true);
						},
					}
				: {})}
			headerActions={
				<>
					{companionMode === "agent" && boundAgentInfo && (
						<ActorBadge actor={deriveAgentActor(boundAgentInfo, botNameOf)} explicit className="shrink-0" />
					)}
					<button
						type="button"
						aria-label="Open in Agent view"
						data-companion-expand=""
						onClick={() =>
							selectMajorMode(
								"agent",
								companionMode === "agent" && boundAgentInfo
									? { node: ready.info.id, agentId: boundAgentInfo.agentId }
									: { node: ready.info.id, draft: true },
							)
						}
						{...tip("Open in Agent view", "mode.agent")}
						className="flex size-7 shrink-0 items-center justify-center rounded-sm text-muted transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-glyph"
					>
						<svg
							width="16"
							height="16"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.5"
							strokeLinecap="round"
							strokeLinejoin="round"
							aria-hidden="true"
						>
							<path d="M15 3h6v6" />
							<path d="M9 21H3v-6" />
							<path d="M21 3l-7 7" />
							<path d="M3 21l7-7" />
						</svg>
					</button>
				</>
			}
			{...(atWindowTop && !phone ? { atWindowTop } : { ...(atWindowTop ? { atWindowTop } : {}), onCollapse: () => companion.setOpen(false) })}
		>
			{notice}
			<ThreadTabShell
				key={companionSurfaceKey}
				mode={companionMode}
				mountKey={companionSurfaceKey}
				node={ready.info.id}
				nodeName={ready.info.name}
				home={home}
				connected={!offline && Boolean(client?.channel(ready.info.id))}
				offlineDraft={offline}
				{...(client?.clientRole(ready.info.id) ? { clientRole: client.clientRole(ready.info.id) } : {})}
				providers={modelCatalogs.get(ready.info.id) ?? EMPTY_MODEL_PROVIDERS}
				{...(readyFiles ? { files: readyFiles } : {})}
				checkouts={ready.checkouts ?? []}
				activeWorktreePath={placeRoot}
				{...(logicalProjects !== undefined ? { logicalProjects } : {})}
				{...(boundAgentInfo && agentProjectByKey && `${ready.info.id}:${boundAgentInfo.agentId}` in agentProjectByKey
					? { rememberedProjectId: agentProjectByKey[`${ready.info.id}:${boundAgentInfo.agentId}`] }
					: {})}
				{...(onOpenProjectManager ? { onOpenProjectManager } : {})}
				{...(readyListFolders ? { listFolders: readyListFolders } : {})}
				{...(readyDraftPickNative ? { onPickNative: readyDraftPickNative } : {})}
				{...(place
					? {
							onOpenSpawnDialog: (ctx) =>
								shell.setSpawningAgent({
									node: ready.info.id,
									place,
									...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
									...(ctx && ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
									...(ctx?.projectLabel ? { projectLabel: ctx.projectLabel } : {}),
									...(ctx?.repoKey !== undefined ? { repoKey: ctx.repoKey } : {}),
								}),
						}
					: {})}
				onSubmitDraft={agentCtrl.submitCompanionDraft}
				{...(companionMode === "agent" && boundAgentInfo ? { agent: boundAgentInfo, thread: boundAgentThread } : {})}
				highlightsOpen={false}
				availableCommands={
					client
						? client.resolveCommands(ready.info.id, companionMode === "agent" ? boundAgentInfo?.agentId : undefined, "agent")
						: resolveSlashCommands(
								"agent",
								companionMode === "agent" ? boundAgentThread?.availableCommands : undefined,
								ready.learnedCommands?.agent,
							)
				}
				learnedCommands={client?.learnedCommands(ready.info.id, "agent") ?? ready.learnedCommands?.agent}
				{...(companionMode === "agent" && boundAgentInfo && ready.agentMutationMeta?.get(boundAgentInfo.agentId)
					? { mutationMeta: ready.agentMutationMeta.get(boundAgentInfo.agentId) }
					: {})}
				storeOwnedOptimistic={Boolean(client)}
				surfaceChips={surfaces.activeSurfaceChips}
				onDismissSurfaceChip={surfaces.dismissSurfaceChip}
				onConsumeSurfaceChips={surfaces.consumeSurfaceChips}
				{...(onSelectSurfaceChip ? { onSelectSurfaceChip } : {})}
				onConnectProvider={(providerId) => onConnectProvider(ready.info.id, providerId)}
				{...(agentActions
					? {
							onAttach: agentActions.attach,
							onDetach: agentActions.detach,
							...(agentActions.loadMore ? { onLoadMore: agentActions.loadMore } : {}),
							...(agentActions.readEntry ? { onReadEntry: agentActions.readEntry } : {}),
							...(agentActions.readContextDetails ? { onReadContextDetails: agentActions.readContextDetails } : {}),
							onCommand: agentActions.command,
							...(agentActions.prewarm ? { onPrewarm: agentActions.prewarm } : {}),
							onRespond: agentActions.respond,
							onStop: agentActions.stop,
							...(agentActions.stopTask ? { onStopTask: agentActions.stopTask } : {}),
							...(agentActions.archive ? { onArchive: agentActions.archive } : {}),
							...(agentActions.dismissInterruption ? { onDismissInterruption: agentActions.dismissInterruption } : {}),
							...(agentActions.deleteSession ? { onDelete: agentActions.deleteSession } : {}),
						}
					: {})}
				{...(companionMode === "agent" && boundAgentInfo && !client?.isSpawningAgent(ready.info.id, boundAgentInfo.agentId)
					? {
							onChangeServiceTier: (tier) =>
								agentCtrl.handleChangeServiceTier(ready.info.id, boundAgentInfo.agentId, tier).catch((err) => {
									shell.reportActionError(err);
									throw err;
								}),
						}
					: {})}
				onSelectChatroom={onSelectChatroom}
				{...(bots ? { bots } : {})}
				compact
				hideHeader
			/>
		</CompanionAgentPane>
	);
}

/** Active canvas surface across Pika Archive, Chatrooms, Conversations, and Agents studio modes. */
export function WorkspaceMainCanvas(props: WorkspaceMainCanvasProps) {
	const shell = useWorkspaceShell();
	const { domain, layout, pikaSection, machineOverviewNodeId, codeTermOpen, actionError, actionErrorRequestId } = useWorkspaceShellSelector(
		useShallow(selectWorkspaceCanvas),
	);
	const {
		client,
		snapshot,
		selected,
		ready,
		readyFiles,
		readyListFolders,
		readyDraftPickNative,
		home,
		place,
		placeRoot,
		workspace,
		activeWorkspaceTab,
		editors,
		editorSnapshot,
		slots,
		registry,
		agentsMap,
		modelCatalogs,
		theme,
		lingerWarning,
		canAgent,
		workspaces,
		logicalProjects,
		onOpenProjectManager,
		onCreateWorkspace,
		changedFileItems,
		projectTerminals,
		onNewProjectTerminal,
		onSelectChangedFile,
		onOpenChangesSidebar,
		onOpenPlaceMenu,
		onSelectSurfaceChip,
		codeBranch,
		codeChangedCount,
		onSelectChatroom,
		onOpenMemory,
		onConnectProvider,
		onRefreshChanges,
		onLayout,
		mintIceServers,
		resolvedBoundAgentId,
		boundAgentInfo,
		boundAgentRunning,
		codeDrawerTerminal,
		agentCtrl,
		botsCtrl,
		cloudCtrl,
		chatroomsCtrl,
		surfaces,
		terminalCtrl,
		relayOn,
		needs,
		failed,
		working,
		onNotify,
		rendererFallback,
		healthVersion,
		healthRevision,
		onSelectNode,
		onSelectAgent,
		onStopAgent,
		onNewTerminal,
		onSelectCheckout,
	} = props;

	const availableAgentNodes = useMemo(
		() =>
			snapshot.nodes
				.filter((v) => v.link.kind === "ready" && (client ? client.capabilities(v.info.id).has("agent") : true))
				.map((v) => ({ id: v.info.id, name: v.info.name })),
		[client, snapshot.nodes],
	);

	const fleetNodes: readonly FleetNodeItem[] = useMemo(
		() =>
			snapshot.nodes.map((view) => ({
				id: view.info.id,
				name: view.info.name,
				online: view.info.online,
				...(view.info.host ? { detail: view.info.host } : {}),
			})),
		[snapshot.nodes],
	);

	const sharedDomainCanvas = renderWorkspaceSharedDomain({
		domain,
		pikaSection,
		fleet: {
			socket: snapshot.status,
			online: snapshot.nodes.filter((view) => view.info.online).length,
			nodes: snapshot.nodes.length,
			needs,
			failed,
			working,
			nodeItems: fleetNodes,
			relayOn,
			...(onNotify ? { onNotify } : {}),
			...(rendererFallback ? { renderer: rendererFallback } : {}),
			...(healthVersion ? { version: healthVersion } : {}),
			...(healthRevision ? { revision: healthRevision } : {}),
			onManageNodes: () => shell.openClientSettings("nodes"),
			...(onSelectNode ? { onSelectNode } : {}),
		},
		chatrooms: {
			ctrl: chatroomsCtrl,
		},
	});
	if (sharedDomainCanvas) return sharedDomainCanvas;

	if (domain === "bots") {
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-workspace-subview="bots">
				<BotsCanvas
					bots={botsCtrl.bots}
					detail={botsCtrl.detail}
					nodes={snapshot.nodes}
					{...(logicalProjects !== undefined ? { projects: logicalProjects } : {})}
					cloudClient={botsCtrl.cloudClient}
					cloudProviders={cloudCtrl.models?.providers ?? EMPTY_MODEL_PROVIDERS}
					sseSupported={cloudCtrl.capabilities.has("sse")}
					selectedConversationId={botsCtrl.selectedConversationId}
					onSelectConversation={botsCtrl.setSelectedConversationId}
					loading={botsCtrl.loadingList || botsCtrl.loadingDetail}
					error={botsCtrl.error}
					onDismissError={botsCtrl.clearError}
					cloudUnavailable={botsCtrl.cloudUnavailable}
					cloudUnavailableMessage={botsCtrl.cloudUnavailableMessage}
					activeTab={botsCtrl.activeTab}
					onSelectTab={botsCtrl.setActiveTab}
					deliveriesByWebhook={botsCtrl.deliveriesByWebhook}
					providersByNode={modelCatalogs}
					clientRoleOf={(targetNodeId) => client?.clientRole(targetNodeId)}
					resolveCommands={(targetNodeId, agentId) =>
						client?.resolveCommands(targetNodeId, agentId, "agent") ?? resolveSlashCommands("agent")
					}
					storeOwnedOptimistic={Boolean(client)}
					onConnectProvider={onConnectProvider}
					onCreateBot={botsCtrl.handleCreateBot}
					onUpdateBot={botsCtrl.handleUpdateBot}
					onDeleteBot={botsCtrl.handleDeleteBot}
					onPauseBot={botsCtrl.handlePauseBot}
					onResumeBot={botsCtrl.handleResumeBot}
					onRefreshPauseStatus={botsCtrl.handleRefreshPauseStatus}
					onGrantProject={botsCtrl.handleGrantProject}
					onRevokeProject={botsCtrl.handleRevokeProject}
					onUndoMemory={botsCtrl.handleUndoMemory}
					onCreateAutomation={botsCtrl.handleCreateAutomation}
					onUpdateAutomation={botsCtrl.handleUpdateAutomation}
					onDeleteAutomation={botsCtrl.handleDeleteAutomation}
					onTriggerRun={botsCtrl.handleTriggerRun}
					onStopRun={botsCtrl.handleStopRun}
					onCreateWebhook={botsCtrl.handleCreateWebhook}
					onUpdateWebhook={botsCtrl.handleUpdateWebhook}
					onDeleteWebhook={botsCtrl.handleDeleteWebhook}
					onRotateWebhook={botsCtrl.handleRotateWebhook}
					onLoadDeliveries={botsCtrl.handleLoadDeliveries}
					onResolveNeed={botsCtrl.handleResolveNeed}
					onSpawnBotChat={botsCtrl.handleSpawnBotChat}
					onAttachAgent={agentCtrl.attachAgentRef}
					onDetachAgent={agentCtrl.detachAgentRef}
					onLoadMoreEntries={async (targetNodeId, agentId, beforeEntryId) => {
						await client?.loadAgentEntries(targetNodeId, agentId, beforeEntryId, 100);
					}}
					onReadEntry={async (targetNodeId, agentId, entryId) => (client ? client.readAgentEntry(targetNodeId, agentId, entryId) : "")}
					onReadContextDetails={
						client ? async (targetNodeId, agentId, category) => client.readAgentContextDetails(targetNodeId, agentId, category) : undefined
					}
					onCommandAgent={async (targetNodeId, agentId, command) => {
						await client?.commandAgent(targetNodeId, agentId, command);
					}}
					onPrewarmAgent={(targetNodeId, agentId) => {
						void client?.prewarmAgent(targetNodeId, agentId);
					}}
					onRespondAgent={async (targetNodeId, agentId, requestId, response) => {
						await client?.respondAgent(targetNodeId, agentId, requestId, response);
					}}
					onStopAgent={async (targetNodeId, agentId, signal) => {
						await client?.stopAgent(targetNodeId, agentId, signal);
					}}
					onStopAgentTask={async (targetNodeId, agentId, target) => {
						if (!client) throw new Error("Workspace is not connected.");
						return client.stopAgentTask(targetNodeId, agentId, target);
					}}
					dismissInterruptionOn={agentCtrl.dismissInterruptionOn}
					onChangeServiceTier={agentCtrl.handleChangeServiceTier}
					onSelectChatroom={onSelectChatroom}
				/>
			</div>
		);
	}

	if (domain === "conversations") {
		if (cloudCtrl.enabled) {
			return (
				<div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-workspace-subview="conversations">
					<CloudConversationCanvas
						ctrl={cloudCtrl}
						{...(logicalProjects !== undefined ? { logicalProjects } : {})}
						{...(onOpenProjectManager ? { onOpenProjectManager } : {})}
						onOpenCloudSettings={() => shell.openClientSettings("models")}
						onQuickOpen={() => shell.setQuickOpen(true)}
					/>
				</div>
			);
		}
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-workspace-subview="conversations">
				<WorkspaceEmpty title="Cloud Conversations are not enabled on this server">
					Conversations run on Cloudflare Workers (<code className="code-chip">workers/pika-conv</code>). Switch to{" "}
					<code className="code-chip">Agents</code> to chat with local coding agents on your nodes.
				</WorkspaceEmpty>
			</div>
		);
	}

	const { agentActions } = agentCtrl;

	return (
		<section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="Workspace">
			{lingerWarning && (
				<div className="shrink-0 px-3 pt-2" data-linger-banner="">
					<Callout tone="yellow" title="Linux user linger is disabled">
						Background agents stop when your desktop session logs out unless linger is enabled. Run{" "}
						<code className="code-chip">loginctl enable-linger $USER</code> to keep <code className="code-chip">pika-node</code> alive.
					</Callout>
				</div>
			)}
			{(actionError || ready?.error) && (
				<div className="shrink-0 px-3 pt-2">
					<Callout tone="red">
						<span>{actionError ?? ready?.error}</span>
						{(actionErrorRequestId ?? ready?.errorRequestId) && (
							<span className="ml-2 font-mono text-meta opacity-80" data-error-request-id={actionErrorRequestId ?? ready?.errorRequestId}>
								Request ID: {actionErrorRequestId ?? ready?.errorRequestId}
							</span>
						)}
						{actionError && (
							<button type="button" className={cx(BUTTON.quiet, "ml-2 h-6 px-1.5")} onClick={shell.clearActionError}>
								Dismiss
							</button>
						)}
					</Callout>
				</div>
			)}
			{/* The terminal layer lives here whatever shows, so no terminal is built again for a node or place switch. */}
			<div className="relative flex min-h-0 flex-1">
				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					{ready && ready.justPairedAt !== undefined && client && (
						<div className="shrink-0 px-6 pt-3 pb-1 max-sm:px-4">
							<div
								role="status"
								data-pair-connected-banner={ready.info.id}
								className="mx-auto flex w-full max-w-[680px] flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-sm border border-green/25 bg-green-soft px-3.5 py-2 text-ui text-green"
							>
								<div className="flex min-w-0 items-center gap-2">
									<Icon name="checkCircle" size={14} className="shrink-0 text-green" />
									<span className="font-medium sm:truncate">This browser is now connected to {ready.info.name}.</span>
								</div>
								<div className="flex shrink-0 items-center gap-2">
									<button
										type="button"
										onClick={() => {
											client.dismissJustPaired(ready.info.id);
											shell.openClientSettings("nodes", ready.info.id);
										}}
										className="text-ui font-medium text-blue hover:underline"
										data-pair-manage-settings=""
									>
										Manage in Settings
									</button>
									<button
										type="button"
										aria-label="Dismiss"
										onClick={() => client.dismissJustPaired(ready.info.id)}
										className="inline-flex size-6 items-center justify-center rounded-xs text-green/80 hover:bg-hover hover:text-green"
									>
										<Icon name="close" size={14} />
									</button>
								</div>
							</div>
						</div>
					)}
					<div className="relative flex min-h-0 min-w-0 flex-1">
						{ready && layout.majorMode === "browser" ? (
							resolvedBoundAgentId ? (
								<BrowserTab
									key={`${ready.info.id}:${resolvedBoundAgentId}`}
									node={ready.info.id}
									nodeName={ready.info.name}
									agentId={resolvedBoundAgentId}
									{...(client?.channel(ready.info.id) ? { channel: client.channel(ready.info.id) } : {})}
									agentRunning={boundAgentRunning}
									hideToolbar
									pinMode={surfaces.browserPinMode}
									onPinModeChange={surfaces.setBrowserPinMode}
									onInspectPin={surfaces.handleBrowserInspectPin}
									onHandBackAndContinue={surfaces.handleBrowserHandBackAndContinue}
									onBrowserStateChange={surfaces.setBrowserLiveState}
									controllerRef={surfaces.browserControllerRef}
								/>
							) : (
								<WorkspaceEmpty title="No agent session bound">
									Start a thread in the companion panel to attach a live browser viewport.
								</WorkspaceEmpty>
							)
						) : surfaces.activeDesktopNodeId && layout.majorMode === "desktop" ? (
							<DesktopTab
								key={`${surfaces.activeDesktopNodeId}:${surfaces.desktopDisplayId}`}
								node={surfaces.activeDesktopNodeId}
								nodeName={surfaces.activeDesktopNodeName}
								{...(client?.channel(surfaces.activeDesktopNodeId) ? { channel: client.channel(surfaces.activeDesktopNodeId) } : {})}
								{...(client?.clientRole(surfaces.activeDesktopNodeId)
									? { clientRole: client.clientRole(surfaces.activeDesktopNodeId) }
									: {})}
								displayId={surfaces.desktopDisplayId}
								mintIceServers={mintIceServers}
								hideToolbar
								snapshotMode={surfaces.desktopSnapshotMode}
								onSnapshotModeChange={surfaces.setDesktopSnapshotMode}
								onCaptureSnapshot={surfaces.handleDesktopCaptureSnapshot}
								onHandBackAndContinue={surfaces.handleDesktopHandBackAndContinue}
								onDesktopStateChange={surfaces.setDesktopLiveState}
								controllerRef={surfaces.desktopControllerRef}
							/>
						) : ready && layout.majorMode === "agent" && machineOverviewNodeId === ready.info.id ? (
							<MachineCanvas
								nodeView={ready}
								client={client}
								home={home}
								canAgent={canAgent}
								{...(client?.clientRole(ready.info.id) ? { clientRole: client.clientRole(ready.info.id) } : {})}
								onSelectAgent={(key) => onSelectAgent?.(key)}
								{...(onStopAgent ? { onStopAgent } : {})}
								onNewThread={(targetNodeId, targetPlace) => agentCtrl.openDraftThread(targetNodeId, targetPlace)}
								{...(onNewTerminal ? { onNewTerminal } : {})}
								onSelectTerminal={(targetNodeId, terminalId) => terminalCtrl.showPane(targetNodeId, terminalId)}
								{...(onSelectCheckout ? { onSelectCheckout } : {})}
								onAddCheckout={(targetNodeId) => shell.setAddingCheckout(targetNodeId)}
								onCloneCheckout={(targetNodeId) => shell.setCloningCheckout(targetNodeId)}
								onOpenSettings={(targetNodeId) => shell.openClientSettings("nodes", targetNodeId)}
							/>
						) : ready && workspace && editors && slots && terminalCtrl.actions ? (
							<>
								<WorkspaceView
									node={ready.info.id}
									nodeName={ready.info.name}
									nodeView={ready}
									client={client}
									home={home}
								ws={workspace}
								majorMode={layout.majorMode}
								highlightsOpen={layout.highlightsOpen}
								onOpenHighlights={() => shell.setLayout({ highlightsOpen: true })}
								onCloseHighlights={() => shell.setLayout({ highlightsOpen: false })}
								{...(client?.channel(ready.info.id) ? { channel: client.channel(ready.info.id) } : {})}
								{...(client?.clientRole(ready.info.id) ? { clientRole: client.clientRole(ready.info.id) } : {})}
								checkouts={ready.checkouts ?? []}
								activeWorktreePath={placeRoot}
								availableNodes={availableAgentNodes}
								onSelectDraftNode={(nextNodeId, opts) => agentCtrl.openDraftThread(nextNodeId, undefined, opts)}
								{...(workspaces !== undefined ? { workspaces } : {})}
								{...(logicalProjects !== undefined ? { logicalProjects } : {})}
								{...(props.agentProjectByKey !== undefined ? { agentProjectByKey: props.agentProjectByKey } : {})}
								{...(onOpenProjectManager ? { onOpenProjectManager } : {})}
								bots={botsCtrl.bots}
								{...(onCreateWorkspace ? { onCreateWorkspace } : {})}
								{...(readyFiles ? { files: readyFiles } : {})}
								{...(readyListFolders ? { listFolders: readyListFolders } : {})}
								{...(readyDraftPickNative ? { onPickNative: readyDraftPickNative } : {})}
								modelProviders={modelCatalogs.get(ready.info.id) ?? EMPTY_MODEL_PROVIDERS}
								{...(changedFileItems ? { changedFileItems } : {})}
								{...(projectTerminals ? { projectTerminals } : {})}
								onSelectTerminal={(terminalId) => terminalCtrl.showPane(ready.info.id, terminalId)}
								{...(onNewProjectTerminal ? { onNewProjectTerminal } : {})}
								onKillTerminal={(terminal) => terminalCtrl.killInspectorTerminal(ready.info.id, terminal)}
								onRestartTerminal={(terminal) => terminalCtrl.restartInspectorTerminal(ready.info.id, terminal)}
								onSelectChangedFile={onSelectChangedFile}
								onSelectChatroom={onSelectChatroom}
								{...(onOpenMemory ? { onOpenMemory } : {})}
								{...(() => {
									const memScope = resolveAgentMemoryScope({
										agent: boundAgentInfo,
										nodeId: ready.info.id,
										agentProjectByKey: props.agentProjectByKey,
										logicalProjects,
										fallbackRoot: placeRoot,
									});
									return {
										...(memScope.projectKey ? { projectKey: memScope.projectKey } : {}),
										...(memScope.projectName ? { projectName: memScope.projectName } : {}),
									};
								})()}
								onChangeServiceTier={(agentId, tier) => agentCtrl.handleChangeServiceTier(ready.info.id, agentId, tier)}
								onConnectProvider={(providerId) => onConnectProvider(ready.info.id, providerId)}
								onSubmitDraft={(tabId, params) => agentCtrl.submitDraftThread(ready.info.id, place!, tabId, params)}
								onOpenSpawnDialog={(ctx) =>
									shell.setSpawningAgent({
										node: ready.info.id,
										place: place!,
										...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
										...(ctx && ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
										...(ctx?.projectLabel ? { projectLabel: ctx.projectLabel } : {}),
										...(ctx?.repoKey !== undefined ? { repoKey: ctx.repoKey } : {}),
									})
								}
								terminals={new Map(ready.terminals.map((item) => [item.terminalId, item]))}
								agents={agentsMap}
								agentThreads={ready.agentThreads}
								{...(ready.agentMutationMeta ? { agentMutationMeta: ready.agentMutationMeta } : {})}
								learnedCommands={client?.learnedCommands(ready.info.id, "agent") ?? ready.learnedCommands?.agent}
								agentConnected={Boolean(client?.channel(ready.info.id))}
								storeOwnedOptimistic={Boolean(client)}
								{...(agentActions ? { agentActions } : {})}
								editors={editors}
								editorSnapshot={editorSnapshot}
								editorKeys={editorSnapshot.tabs.map((tab) => tab.key)}
								slots={slots}
								theme={theme}
								diffInline={layout.diffInline}
								onDiffInline={(diffInline) => shell.setLayout({ diffInline })}
								onEditorSelectionChange={surfaces.setCodeSelection}
								onAddToChat={(selection: CodeContextSelection) => surfaces.addCodeSelectionToChat(selection)}
								onAddToNewChat={(selection: CodeContextSelection) => {
									agentCtrl.setCompanionDraftKeyByNode((prev) => ({
										...prev,
										[ready.info.id]: `companion-draft:${ready.info.id}:${newId("cd-")}`,
									}));
									agentCtrl.setCompanionDraft(true);
									surfaces.addCodeSelectionToChat(selection);
								}}
								onFindInFiles={(query: string) => {
									shell.setDomain("agents");
									shell.setLayout({ domain: "agents", majorMode: "code", railOpen: true, sidebar: "search" });
									requestSearchFocus({ replace: false, query });
								}}
								surfaceChips={surfaces.activeSurfaceChips}
								onDismissSurfaceChip={surfaces.dismissSurfaceChip}
								onConsumeSurfaceChips={surfaces.consumeSurfaceChips}
								{...(onSelectSurfaceChip ? { onSelectSurfaceChip } : {})}
								{...(props.fileAgents ? { fileAgents: props.fileAgents } : {})}
								{...(props.documentMachines ? { documentMachines: props.documentMachines } : {})}
								{...(props.appSidebarVisible !== undefined ? { appSidebarVisible: props.appSidebarVisible } : {})}
								reviewComments={surfaces.reviewComments}
								onAddReviewComment={(comment) => surfaces.setReviewComments((prev) => [...prev, comment])}
								onRemoveReviewComment={(id) => surfaces.setReviewComments((prev) => prev.filter((item) => item.id !== id))}
								onClearReviewComments={() => surfaces.setReviewComments([])}
								onSendReviewComments={surfaces.handleSendReviewComments}
								sendingReviewComments={surfaces.sendingReviewComments}
								onRefreshChanges={onRefreshChanges}
								{...(readyFiles ? { onQuickOpen: () => shell.setQuickOpen(true) } : {})}
								{...(readyFiles && props.onShowFiles ? { onShowFiles: props.onShowFiles } : {})}
								actions={terminalCtrl.actions}
								onLayout={onLayout}
							/>
							<LspReferenceDrawer home={home} />
							</>
						) : client && selected ? (
							<NodeGate client={client} view={selected} fingerprint={snapshot.fingerprint} />
						) : (
							<div className="flex flex-1">
								<WorkspaceEmpty title={snapshot.nodes.length ? "Pick a node" : snapshot.status === "open" ? "No nodes yet" : "Connecting…"}>
									{snapshot.nodes.length > 0 && (
										<>Choose a node at the top of the agent list, or an agent under it, to open its workspace.</>
									)}
									{snapshot.nodes.length === 0 && snapshot.status === "open" && (
										<>
											Create a node credential with <code className="code-chip">pika node create &lt;name&gt;</code> and start pika-node
											with it.
										</>
									)}
								</WorkspaceEmpty>
							</div>
						)}
					</div>

					{ready && place && layout.majorMode === "code" && (
						<CodeTerminalDrawer
							open={codeTermOpen}
							{...(codeDrawerTerminal ? { terminal: codeDrawerTerminal } : {})}
							{...(slots ? { slots } : {})}
							conflictsWithMainPane={Boolean(
								codeDrawerTerminal &&
									activeWorkspaceTab?.kind === "terminal" &&
									tabTerminals(activeWorkspaceTab).includes(codeDrawerTerminal.terminalId),
							)}
							onNewTerminal={terminalCtrl.newCodeDrawerTerminal}
							onClose={() => shell.setCodeTermOpen(false)}
							onLayout={onLayout}
							{...(terminalCtrl.actions?.renamePane ? { onRename: terminalCtrl.actions.renamePane } : {})}
						/>
					)}

					{ready && layout.majorMode === "code" && (
						<CodeStatusBar
							nodeId={ready.info.id}
							nodeView={ready}
							client={client}
							{...(client?.clientRole(ready.info.id) ? { clientRole: client.clientRole(ready.info.id) } : {})}
							activeTab={activeWorkspaceTab}
							{...(codeBranch ? { branch: codeBranch } : {})}
							{...(codeChangedCount !== undefined ? { changedFileCount: codeChangedCount } : {})}
							{...(onOpenPlaceMenu ? { onOpenPlaceMenu } : {})}
							{...(onOpenChangesSidebar ? { onOpenChanges: onOpenChangesSidebar } : {})}
						/>
					)}
				</div>

				{ready && layout.majorMode !== "agent" && <CompanionDock {...props} ready={ready} bots={botsCtrl.bots} />}

				<TerminalLayer
					registry={registry}
					terminals={terminalCtrl.layerTerminals}
					theme={theme}
					onFocus={terminalCtrl.onLayerFocus}
					onKill={terminalCtrl.onLayerKill}
					onOpenFile={terminalCtrl.onLayerOpen}
					onSetupAction={terminalCtrl.onSetupAction}
				/>
			</div>
		</section>
	);
}
