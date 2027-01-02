import { type MutableRefObject, type ReactNode, useCallback, useContext, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { CloudConversationCanvas } from "../../cloud/CloudConversationCanvas";
import { liveAgentsFromNodes, openLiveAgent } from "../../rich/LiveLinks";
import type { CloudConversationsController } from "../../cloud/useCloudConversations";
import { DesktopUpdateBanner } from "../../components/DesktopUpdateBanner";
import { type DocumentPlaces, DocumentPlacesContext } from "../../components/DocumentEmbed";
import { Icon } from "../../components/icons";
import { Button, Callout, IconButton, Pressable } from "../../components/ui";
import { PortalContainer } from "../../components/ui/portal";
import type { DocumentAgents, DocumentKeys, DocumentMachines } from "../../documents/host";
import { ApiContext } from "../../lib/api";
import { serverAddress } from "../../lib/documentRefs";
import { usePhoneViewport } from "../../lib/phone";
import type { IceServersResponse, LogicalProject, WorkspaceSummary } from "../../lib/types";
import { FleetCanvas, type FleetCanvasProps, type FleetNodeItem } from "../../nodes/chrome/FleetView";
import type { LocalDesktopNodeIdentity } from "../../nodes/chrome/folderPickerWiring";
import { PikaArchiveCanvas, type PikaArchiveSection } from "../../nodes/chrome/PikaArchiveView";
import { SidebarColumn, type SidebarColumnState, SidebarFrameProvider } from "../../nodes/chrome/SidebarColumn";
import { tip, WorkspaceTooltips } from "../../nodes/chrome/Tooltips";
import { WORKSPACE_ROOT } from "../../nodes/chrome/tokens";
import { type AgentThreadState, agentLabel, type NodesClient, type NodesSnapshot, type NodeView } from "../../nodes/client";
import {
	type AgentInfo,
	type AgentModelProviderCatalog,
	type AttentionResolveRequest,
	type AttentionUpdated,
	type Checkout,
	sanitize,
	type TerminalInfo,
} from "../../nodes/contract";
import type { EditorSnapshot, EditorStore } from "../../nodes/editor";
import { BrowserTab } from "../../nodes/panes/BrowserTab";
import { DesktopTab } from "../../nodes/panes/DesktopTab";
import type { Renderer } from "../../nodes/renderer";
import { requestSearchFocus } from "../../nodes/search-helpers";
import { resolveSlashCommands } from "../../nodes/slash-commands";
import { type AgentBotAssignmentProps, AgentOwnerMenu } from "../../nodes/workspace/AgentBotMenu";
import { NodeGlyph } from "../../nodes/workspace/AgentRail";
import { BotsCanvas } from "../../nodes/workspace/BotsView";
import type { BotAttentionFeed } from "../../nodes/workspace/bots/botActivity";
import { CodeStatusBar } from "../../nodes/workspace/CodeStatusBar";
import { CompanionAgentPane, type CompanionSessionOption } from "../../nodes/workspace/CompanionAgentPane";
import { type BotCatalogEntry, createBotNameLookup, deriveAgentActor, hasCloudCapability } from "../../nodes/workspace/cloudCollaboration";
import type { CollaborationPeer } from "../../nodes/workspace/collaboration";
import type {
	FloatingHighlightsChangedFile,
	FloatingHighlightsDiffStat,
	FloatingHighlightsTerminalItem,
} from "../../nodes/workspace/FloatingHighlightsCard";
import type { FileAgents } from "../../nodes/workspace/fileAgents";
import { NODE_STATE_LABELS, nodeLinkState } from "../../nodes/workspace/inbox";
import { LspReferenceDrawer } from "../../nodes/workspace/LspReferenceDrawer";
import { MachineCanvas } from "../../nodes/workspace/MachineCanvas";
import { type MajorMode, type ShellDomain, saveSessionMajorMode } from "../../nodes/workspace/majorMode";
import { newId, tabTerminals, type Workspace, type WorkspaceTab } from "../../nodes/workspace/model";
import { resolveAgentMemoryScope } from "../../nodes/workspace/projectContext";
import { CodeTerminalDrawer } from "../../nodes/workspace/StudioBars";
import type { SlotRegistry } from "../../nodes/workspace/slots";
import type { CodeContextSelection, SurfaceContextChip } from "../../nodes/workspace/surfaceContext";
import { TerminalLayer } from "../../nodes/workspace/TerminalLayer";
import { ThreadTabShell } from "../../nodes/workspace/ThreadTabShell";
import { WorkspaceView } from "../../nodes/workspace/WorkspaceView";
import { selectWorkspaceCanvas } from "./shellSelectors";
import type { useAgentWorkspaceActions } from "./useAgentWorkspaceActions";
import type { BotsWorkspaceController } from "./useBotsWorkspace";
import { type ChatroomsShellParts, ChatroomsWorkbenchCanvas, type ChatroomsWorkspaceController } from "./useChatroomsWorkspace";
import { EMPTY_MODEL_PROVIDERS } from "./useNodeWorkspaceHooks";
import type { useSurfaceModes } from "./useSurfaceModes";
import type { useTerminalPaneActions } from "./useTerminalPaneActions";
import type { SelectMajorModeTarget } from "./useWorkspaceCommands";
import { useCompanionOpen, useWorkspaceShell, useWorkspaceShellSelector } from "./WorkspaceContext";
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
	chatrooms?: { ctrl: ChatroomsWorkspaceController } & ChatroomsShellParts;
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
				<ChatroomsWorkbenchCanvas {...chatrooms} />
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

const LISTED_NODES = 6;

/** No node is chosen: the nodes themselves, because the sidebar lists agents and projects, and a new node has neither. */
function NodeChoice({
	nodes,
	onSelectNode,
	onFleet,
}: {
	nodes: readonly NodeView[];
	onSelectNode: (node: string) => void;
	onFleet: () => void;
}) {
	const listed = [...nodes.filter((view) => view.info.online), ...nodes.filter((view) => !view.info.online)].slice(0, LISTED_NODES);
	return (
		<div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-8" data-empty-state="" data-node-choice="">
			<div className="w-full max-w-[320px]">
				<h2 className="text-center text-ui font-semibold text-ink">Open a node</h2>
				<ul className="mt-3 space-y-0.5" aria-label="Nodes">
					{listed.map((view) => {
						const state = nodeLinkState(view);
						return (
							<li key={view.info.id}>
								<Pressable
									variant="row"
									className="flex h-7 gap-2 rounded-sm px-2 text-ui text-ink hover:bg-hover max-sm:h-11"
									onClick={() => onSelectNode(view.info.id)}
									data-choose-node={view.info.id}
								>
									<NodeGlyph state={state} labelled />
									<span className="min-w-0 flex-1 truncate">{sanitize(view.info.name)}</span>
									<span className="shrink-0 text-meta text-muted">{NODE_STATE_LABELS[state]}</span>
								</Pressable>
							</li>
						);
					})}
				</ul>
				{nodes.length > listed.length && (
					<div className="mt-2 text-center">
						<Button type="button" variant="ghost" onClick={onFleet} data-choose-node-fleet="">
							Show all {nodes.length} in Fleet
						</Button>
					</div>
				)}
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
	changedFilesTruncated?: boolean;
	worktreeDiffStat?: FloatingHighlightsDiffStat;
	localNodeIdentity?: LocalDesktopNodeIdentity;
	projectTerminals?: readonly FloatingHighlightsTerminalItem[];
	onNewProjectTerminal?: (() => void) | undefined;
	onSelectChangedFile: (path: string) => void;
	onOpenChangesSidebar?: () => void;
	onShowFiles?: () => void;
	onOpenPlaceMenu?: (anchor: HTMLElement) => void;
	onSelectSurfaceChip?: (chip: SurfaceContextChip) => void;
	fileAgents?: FileAgents;
	documentMachines?: DocumentMachines;
	/** For a document beside a chatroom. */
	documentAgents?: DocumentAgents;
	documentKeysRef?: MutableRefObject<DocumentKeys>;
	onOpenRoomAgent?: (sessionId: string) => void;
	onOpenRoomBot?: (botId: string) => void;
	appSidebarVisible?: boolean;
	codeBranch?: string;
	codeChangedCount?: number;
	onSelectChatroom: (room: string) => void;
	onSelectPeer?: (peer: CollaborationPeer) => void;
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
	/** The live feed of what waits for the owner, for Bot Home and Bot chat. */
	attention?: BotAttentionFeed;
	onResolveAttention?: (itemId: string, req: AttentionResolveRequest) => Promise<unknown>;
	/** Opens a document in Documents; missing where the server has none. */
	onOpenDocument?: (docId: string) => void;
	cloudCtrl: CloudConversationsController;
	chatroomsCtrl: ChatroomsWorkspaceController;
	surfaces: ReturnType<typeof useSurfaceModes>;
	terminalCtrl: ReturnType<typeof useTerminalPaneActions>;
	relayOn: boolean;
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
	| "onSelectPeer"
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
	onSelectPeer,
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
	const api = useContext(ApiContext);
	const { agentActions } = agentCtrl;
	const offline = !!sessionChoice && ready.link.kind !== "ready" && !!boundAgentInfo;
	const ownerAssignment = useMemo<AgentBotAssignmentProps | undefined>(() => {
		if (!boundAgentInfo || !api) return undefined;
		const actor = deriveAgentActor(boundAgentInfo, botNameOf);
		const connected = !offline && Boolean(client?.channel(ready.info.id));
		const isOwner = client?.clientRole(ready.info.id) === "admin";
		const assignmentBots = bots ?? [];
		if (!isOwner || !connected) return undefined;
		if (actor.kind === "bot" ? !client : assignmentBots.length === 0) return undefined;
		const remembered = agentProjectByKey?.[`${ready.info.id}:${boundAgentInfo.agentId}`];
		return {
			node: ready.info.id,
			agent: boundAgentInfo,
			runState: boundAgentThread?.runState ?? boundAgentInfo.runState,
			rosterRunState: boundAgentInfo.runState,
			connected,
			isOwner,
			cloudCapable: hasCloudCapability(ready),
			bots: assignmentBots,
			...(client ? { nodeClient: client } : {}),
			...(boundAgentInfo.controller?.scratchRestricted !== undefined
				? { scratchRestricted: boundAgentInfo.controller.scratchRestricted }
				: {}),
			...(logicalProjects !== undefined ? { logicalProjects } : {}),
			...(remembered !== undefined ? { rememberedProjectId: remembered } : {}),
			checkouts: ready.checkouts ?? [],
			...(client ? { onTakeOver: () => client.agentTakeOver(ready.info.id, boundAgentInfo.agentId, boundAgentInfo.sessionId) } : {}),
			onError: (message: string) => shell.reportActionError(new Error(message)),
			api,
		};
	}, [agentProjectByKey, api, boundAgentInfo, boundAgentThread, botNameOf, bots, client, logicalProjects, offline, ready, shell]);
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
			{...(offline && boundAgentInfo
				? { fallbackTitle: agentLabel(boundAgentInfo, ready.link.kind === "ready" ? ready.link.welcome?.home : undefined) }
				: {})}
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
						<AgentOwnerMenu
							actor={deriveAgentActor(boundAgentInfo, botNameOf)}
							explicit
							className="shrink-0"
							{...(ownerAssignment ? { assignment: ownerAssignment } : {})}
						/>
					)}
					<IconButton
						type="button"
						label="Open in Agent view"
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
						className="shrink-0 text-muted"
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
					</IconButton>
				</>
			}
			{...(atWindowTop && !phone
				? { atWindowTop }
				: { ...(atWindowTop ? { atWindowTop } : {}), onCollapse: () => companion.setOpen(false) })}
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
				{...(onSelectPeer ? { onSelectPeer } : {})}
				{...(bots ? { bots } : {})}
				compact
				hideHeader
			/>
		</CompanionAgentPane>
	);
}

/** Active canvas surface across Pika Archive, Chatrooms, Conversations, and Agents studio modes. */
/** Messages of rooms that stand outside of the chatrooms, as in the Inspector, name their documents by title, too. */
export function WorkspaceMainCanvas(props: WorkspaceMainCanvasProps) {
	const api = useContext(ApiContext);
	const openDocument = useRef(props.onOpenDocument);
	openDocument.current = props.onOpenDocument;
	const hasDocuments = props.onOpenDocument !== undefined;
	const places = useMemo<DocumentPlaces | undefined>(() => {
		if (!api || !hasDocuments) return undefined;
		const open = (id: string) => openDocument.current?.(id);
		return { server: serverAddress(api.url("")), open, openFull: open };
	}, [api, hasDocuments]);
	return (
		<DocumentPlacesContext.Provider value={places}>
			<MainCanvas {...props} />
		</DocumentPlacesContext.Provider>
	);
}

function MainCanvas(props: WorkspaceMainCanvasProps) {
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
		changedFilesTruncated,
		worktreeDiffStat,
		localNodeIdentity,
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
		selectMajorMode,
		agentCtrl,
		botsCtrl,
		attention,
		onResolveAttention,
		onOpenDocument,
		cloudCtrl,
		chatroomsCtrl,
		documentAgents,
		documentMachines,
		documentKeysRef,
		onOpenRoomAgent,
		onOpenRoomBot,
		surfaces,
		terminalCtrl,
		relayOn,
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
	const liveAgents = useMemo(() => liveAgentsFromNodes(snapshot.nodes), [snapshot.nodes]);
	const openCloudAgent = useCallback(
		(agentId: string) => {
			openLiveAgent(liveAgents, selectMajorMode, agentId);
		},
		[liveAgents, selectMajorMode],
	);
	const subscribeAttentionUpdated = useCallback(
		(listener: (event: AttentionUpdated) => void) => (client ? client.onAttentionUpdated(listener) : () => {}),
		[client],
	);
	const subscribeAttentionReconnect = useCallback(
		(listener: () => void) => {
			if (!client) return () => {};
			let connected = client.getSnapshot().status === "open";
			return client.subscribe(() => {
				const next = client.getSnapshot().status === "open";
				if (next && !connected) listener();
				connected = next;
			});
		},
		[client],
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
			...(documentAgents && {
				beside: {
					agents: documentAgents,
					...(documentMachines ? { machines: documentMachines } : {}),
					...(documentKeysRef ? { keysRef: documentKeysRef } : {}),
				},
			}),
			...(onOpenRoomAgent ? { onOpenAgent: onOpenRoomAgent } : {}),
			...(onOpenRoomBot ? { onOpenBot: onOpenRoomBot } : {}),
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
					{...(attention ? { attention } : {})}
					{...(client ? { onAttentionUpdated: subscribeAttentionUpdated, onAttentionReconnect: subscribeAttentionReconnect } : {})}
					{...(onResolveAttention ? { onResolveAttention } : {})}
					items={botsCtrl.botItems}
					onLoadItem={botsCtrl.handleLoadBotItem}
					onCreateItem={botsCtrl.handleCreateBotItem}
					onUpdateItem={botsCtrl.handleUpdateBotItem}
					onDeleteItem={botsCtrl.handleDeleteBotItem}
					conversations={botsCtrl.botConversations}
					homeConversationId={botsCtrl.selectedBotId && botsCtrl.homeConversationIds.get(botsCtrl.selectedBotId)}
					selectedConversationId={botsCtrl.selectedConversationId}
					draftIntent={botsCtrl.draftIntent}
					onSelectConversation={botsCtrl.selectConversation}
					onConversationCreated={botsCtrl.handleConversationCreated}
					onConversationUpdated={botsCtrl.handleConversationUpdated}
					switcherOpen={botsCtrl.switcherOpen}
					onSwitcherOpenChange={botsCtrl.setSwitcherOpen}
					boardOpen={botsCtrl.boardOpen}
					onBoardOpenChange={botsCtrl.setBoardOpen}
					botHomeOpen={layout.botHomeOpen}
					onBotHomeOpenChange={(botHomeOpen) => shell.setLayout({ botHomeOpen })}
					settingsTarget={botsCtrl.settingsTarget}
					onSettingsTargetChange={botsCtrl.setSettingsTarget}
					onOpenAgent={(node, agentId) => selectMajorMode("agent", { node, agentId })}
					{...(onOpenDocument ? { onOpenDocument } : {})}
					loading={botsCtrl.loadingList || botsCtrl.loadingDetail}
					error={botsCtrl.error}
					onDismissError={botsCtrl.clearError}
					cloudUnavailable={botsCtrl.cloudUnavailable}
					cloudUnavailableMessage={botsCtrl.cloudUnavailableMessage}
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
					onRunAutomation={botsCtrl.handleRunAutomation}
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
						liveAgents={liveAgents}
						onOpenAgent={openCloudAgent}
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
							<span className="ml-2 font-mono text-meta text-subtle" data-error-request-id={actionErrorRequestId ?? ready?.errorRequestId}>
								Request ID: {actionErrorRequestId ?? ready?.errorRequestId}
							</span>
						)}
						{actionError && (
							<Button type="button" variant="ghost" size="xs" className="ml-2 px-1.5" onClick={shell.clearActionError}>
								Dismiss
							</Button>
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
									<Pressable
										type="button"
										onClick={() => {
											client.dismissJustPaired(ready.info.id);
											shell.openClientSettings("nodes", ready.info.id);
										}}
										className="text-ui font-medium text-blue hover:underline"
										data-pair-manage-settings=""
									>
										Manage in Settings
									</Pressable>
									<IconButton
										type="button"
										label="Dismiss"
										size="icon-xs"
										onClick={() => client.dismissJustPaired(ready.info.id)}
										className="rounded-xs text-green"
									>
										<Icon name="close" size={14} />
									</IconButton>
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
									Start an agent in the companion panel to attach a live browser viewport.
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
									{...(changedFilesTruncated !== undefined ? { changedFilesTruncated } : {})}
									{...(worktreeDiffStat ? { worktreeDiffStat } : {})}
									{...(localNodeIdentity ? { localNodeIdentity } : {})}
									onOpenCodeChanges={onOpenChangesSidebar}
									{...(projectTerminals ? { projectTerminals } : {})}
									onSelectTerminal={(terminalId) => terminalCtrl.showPane(ready.info.id, terminalId)}
									{...(onNewProjectTerminal ? { onNewProjectTerminal } : {})}
									onKillTerminal={(terminal) => terminalCtrl.killInspectorTerminal(ready.info.id, terminal)}
									onRestartTerminal={(terminal) => terminalCtrl.restartInspectorTerminal(ready.info.id, terminal)}
									onSelectChangedFile={onSelectChangedFile}
									onSelectChatroom={onSelectChatroom}
									{...(props.onSelectPeer ? { onSelectPeer: props.onSelectPeer } : {})}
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
								{snapshot.nodes.length > 0 ? (
									<NodeChoice
										nodes={snapshot.nodes}
										onSelectNode={(id) => onSelectNode?.(id)}
										onFleet={() => {
											shell.setDomain("fleet");
											shell.setLayout({ domain: "fleet" });
										}}
									/>
								) : (
									<WorkspaceEmpty title={snapshot.status === "open" ? "No nodes yet" : "Connecting…"}>
										{snapshot.status === "open" && (
											<>
												Create a node credential with <code className="code-chip">pika node create &lt;name&gt;</code> and start pika-node
												with it.
											</>
										)}
									</WorkspaceEmpty>
								)}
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
