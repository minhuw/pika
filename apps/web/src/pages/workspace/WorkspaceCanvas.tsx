import { type ReactNode, useMemo, useState } from "react";
import { CloudConversationCanvas } from "../../cloud/CloudConversationCanvas";
import type { CloudConversationsController } from "../../cloud/useCloudConversations";
import { BUTTON, Callout, cx } from "../../components/ui";
import { PortalContainer } from "../../components/ui-shadcn/portal";
import type { IceServersResponse, WorkspaceSummary } from "../../lib/types";
import { FleetCanvas, type FleetCanvasProps, type FleetNodeItem } from "../../nodes/chrome/FleetView";
import { PikaArchiveCanvas, type PikaArchiveSection } from "../../nodes/chrome/PikaArchiveView";
import { tip, WorkspaceTooltips } from "../../nodes/chrome/Tooltips";
import { WORKSPACE_ROOT } from "../../nodes/chrome/tokens";
import type { AgentThreadState, NodesClient, NodesSnapshot, NodeView } from "../../nodes/client";
import type { AgentInfo, AgentModelProviderCatalog, TerminalInfo } from "../../nodes/contract";
import type { EditorSnapshot, EditorStore } from "../../nodes/editor";
import { BrowserTab } from "../../nodes/panes/BrowserTab";
import { DesktopTab } from "../../nodes/panes/DesktopTab";
import type { Renderer } from "../../nodes/renderer";
import { requestSearchFocus } from "../../nodes/search-helpers";
import { resolveSlashCommands } from "../../nodes/slash-commands";
import { BotsCanvas } from "../../nodes/workspace/BotsView";
import { CompanionAgentPane, type CompanionSessionOption } from "../../nodes/workspace/CompanionAgentPane";
import { ConversationCanvas } from "../../nodes/workspace/ConversationsView";
import type { FloatingHighlightsChangedFile, FloatingHighlightsTerminalItem } from "../../nodes/workspace/FloatingHighlightsCard";
import { LspReferenceDrawer } from "../../nodes/workspace/LspReferenceDrawer";
import { type MajorMode, saveSessionMajorMode, type ShellDomain } from "../../nodes/workspace/majorMode";
import { newId, tabTerminals, type Workspace, type WorkspaceTab } from "../../nodes/workspace/model";
import { CodeStatusBar } from "../../nodes/workspace/CodeStatusBar";
import { CodeTerminalDrawer } from "../../nodes/workspace/StudioBars";
import type { CodeContextSelection, SurfaceContextChip } from "../../nodes/workspace/surfaceContext";
import type { SlotRegistry } from "../../nodes/workspace/slots";
import { TerminalLayer } from "../../nodes/workspace/TerminalLayer";
import { ThreadTabShell } from "../../nodes/workspace/ThreadTabShell";
import { WorkspaceView } from "../../nodes/workspace/WorkspaceView";
import { ChatroomsPage } from "../Chatrooms";
import type { useAgentWorkspaceActions } from "./useAgentWorkspaceActions";
import type { BotsWorkspaceController } from "./useBotsWorkspace";
import { EMPTY_MODEL_PROVIDERS } from "./useNodeWorkspaceHooks";
import type { useSurfaceModes } from "./useSurfaceModes";
import type { useTerminalPaneActions } from "./useTerminalPaneActions";
import { selectWorkspaceCanvas } from "./shellSelectors";
import { useWorkspaceShell, useWorkspaceShellSelector } from "./WorkspaceContext";
import { useShallow } from "zustand/react/shallow";
import { NodeGate } from "./WorkspaceSidebars";

/** Shared non-node workspace domain canvases (`pika`, `fleet`, `chatrooms`) reused by connected & fallback shells. */
export function renderWorkspaceSharedDomain({
	domain,
	pikaSection,
	fleet,
}: {
	domain: ShellDomain;
	pikaSection: PikaArchiveSection;
	fleet: Omit<FleetCanvasProps, "chatroomsPath">;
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
	if (domain === "chatrooms") {
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-page text-ink" data-workspace-subview="chatrooms">
				<ChatroomsPage baseRoute="/workspace/chatrooms" />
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
				<h2 className="text-[14px] font-semibold text-ink">{title}</h2>
				{children && <p className="mt-1.5 text-[13px] leading-[1.5] text-muted">{children}</p>}
			</div>
		</div>
	);
}

/**
 * Workspace v2 Codex-inspired recessed shell + rounded inset canvas sheet (`docs/specs/DESIGN.workspace.v2.md` §2).
 */
export function WorkspaceFrame({
	activityRail,
	sidebar,
	topStrip,
	darwinDesktop = false,
	children,
	overlays,
}: {
	activityRail: ReactNode;
	sidebar?: ReactNode;
	topStrip?: ReactNode;
	darwinDesktop?: boolean;
	children: ReactNode;
	overlays?: ReactNode;
}) {
	const [root, setRoot] = useState<HTMLDivElement | null>(null);
	const hasSidebar = Boolean(sidebar);
	const liftTopStripToTitlebar = darwinDesktop && !hasSidebar;
	return (
		<div ref={setRoot} className="ws-shell relative flex h-full min-h-0 overflow-hidden" data-nodes-page="" {...WORKSPACE_ROOT}>
			<PortalContainer.Provider value={root}>
				{activityRail}
				{sidebar}
				{liftTopStripToTitlebar ? (
					<div className="flex min-h-0 min-w-0 flex-1 flex-col">
						{topStrip ?? <div className="h-10 shrink-0" data-electron-drag="" aria-hidden="true" />}
						<div className="flex min-h-0 min-w-0 flex-1 flex-col md:px-1.5 md:pb-1.5">
							<div className="ws-inset-sheet flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-[var(--ws-line,var(--color-line))] md:rounded-[8px] md:border">
								<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
							</div>
						</div>
					</div>
				) : (
					<div className={cx("flex min-h-0 min-w-0 flex-1 flex-col", hasSidebar ? "md:py-1.5 md:pr-1.5 md:pl-0" : "md:p-1.5")}>
						<div
							className={cx(
								"ws-inset-sheet flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:rounded-[8px] md:border md:border-[var(--ws-line,var(--color-line))]",
								hasSidebar && "max-md:border-l max-md:border-[var(--ws-line,var(--color-line))]",
							)}
						>
							{topStrip}
							<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
						</div>
					</div>
				)}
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
	onCreateWorkspace?: () => void;
	changedFileItems: readonly FloatingHighlightsChangedFile[] | undefined;
	projectTerminals?: readonly FloatingHighlightsTerminalItem[];
	onNewProjectTerminal?: (() => void) | undefined;
	onSelectChangedFile: (path: string) => void;
	onOpenChangesSidebar?: () => void;
	onOpenPlaceMenu?: (anchor: HTMLElement) => void;
	onSelectSurfaceChip?: (chip: SurfaceContextChip) => void;
	codeBranch?: string;
	codeChangedCount?: number;
	onSelectChatroom: (room: string) => void;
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
	selectMajorMode: (mode: MajorMode) => void;
	agentCtrl: ReturnType<typeof useAgentWorkspaceActions>;
	botsCtrl: BotsWorkspaceController;
	cloudCtrl: CloudConversationsController;
	conversationRuntime: "cloud" | "node";
	onConversationRuntimeChange: (runtime: "cloud" | "node") => void;
	sidebarShown: boolean;
	darwinDesktop: boolean;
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
}

/** Active canvas surface across Pika Archive, Chatrooms, Conversations, and Agents studio modes. */
export function WorkspaceMainCanvas(props: WorkspaceMainCanvasProps) {
	const shell = useWorkspaceShell();
	const { domain, layout, pikaSection, codeTermOpen, actionError, actionErrorRequestId } = useWorkspaceShellSelector(useShallow(selectWorkspaceCanvas));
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
		onConnectProvider,
		onRefreshChanges,
		onLayout,
		mintIceServers,
		resolvedBoundAgentId,
		boundAgentInfo,
		boundAgentThread,
		boundAgentRunning,
		codeDrawerTerminal,
		companionWidth,
		setCompanionWidth,
		companionSessions,
		selectMajorMode,
		agentCtrl,
		botsCtrl,
		cloudCtrl,
		conversationRuntime,
		onConversationRuntimeChange,
		sidebarShown,
		darwinDesktop,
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
					loading={botsCtrl.loadingList || botsCtrl.loadingDetail}
					error={botsCtrl.error}
					onDismissError={botsCtrl.clearError}
					activeTab={botsCtrl.activeTab}
					onSelectTab={botsCtrl.setActiveTab}
					sidebarOpen={sidebarShown}
					onToggleSidebar={() => shell.setLayout({ railOpen: !layout.railOpen })}
					darwinDesktop={darwinDesktop}
					deliveriesByWebhook={botsCtrl.deliveriesByWebhook}
					providersByNode={modelCatalogs}
					clientRoleOf={(targetNodeId) => client?.clientRole(targetNodeId)}
					resolveCommands={(targetNodeId, agentId) =>
						client?.resolveCommands(targetNodeId, agentId, "bot") ?? resolveSlashCommands("bot")
					}
					storeOwnedOptimistic={Boolean(client)}
					onConnectProvider={onConnectProvider}
					onCreateBot={botsCtrl.handleCreateBot}
					onUpdateBot={botsCtrl.handleUpdateBot}
					onDeleteBot={botsCtrl.handleDeleteBot}
					onMoveBot={botsCtrl.handleMoveBot}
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
					onChangeServiceTier={agentCtrl.handleChangeServiceTier}
				/>
			</div>
		);
	}

	if (domain === "conversations") {
		const { activeConversation } = agentCtrl;
		const hasReadyPhysicalNode = snapshot.nodes.some((n) => n.link.kind === "ready");
		const showCloudCanvas =
			cloudCtrl.enabled && (conversationRuntime === "cloud" || (!hasReadyPhysicalNode && !activeConversation));
		if (showCloudCanvas) {
			return (
				<div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-workspace-subview="conversations">
					<CloudConversationCanvas
						ctrl={cloudCtrl}
						canSwitchToNodeDraft={hasReadyPhysicalNode}
						onSwitchToNodeDraft={() => {
							onConversationRuntimeChange("node");
							agentCtrl.setConversationDraft(true);
						}}
						onOpenCloudSettings={() => shell.openClientSettings("models")}
						onQuickOpen={() => shell.setQuickOpen(true)}
					/>
				</div>
			);
		}
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-workspace-subview="conversations">
				<ConversationCanvas
					nodes={snapshot.nodes}
					{...(activeConversation ? { active: activeConversation } : {})}
					{...(activeConversation ? { thread: activeConversation.node.agentThreads?.get(activeConversation.agent.agentId) } : {})}
					providersByNode={modelCatalogs}
					clientRoleOf={(targetNodeId) => client?.clientRole(targetNodeId)}
					onConnectProvider={(providerId, targetNodeId) => {
						const targetNode = targetNodeId ?? activeConversation?.node.info.id ?? ready?.info.id ?? snapshot.nodes[0]?.info.id;
						shell.openClientSettings("models", providerId === "magpie" ? undefined : targetNode);
					}}
					onSpawnConversation={agentCtrl.handleSpawnConversation}
					onChangeServiceTier={agentCtrl.handleChangeServiceTier}
					onToggleTool={agentCtrl.handleToggleConversationTool}
					onUpdateTools={agentCtrl.handleUpdateConversationTools}
					resolveCommands={(targetNodeId, agentId) =>
						client?.resolveCommands(targetNodeId, agentId, "conversation") ?? resolveSlashCommands("conversation")
					}
					{...(activeConversation
						? { mutationMeta: activeConversation.node.agentMutationMeta?.get(activeConversation.agent.agentId) }
						: {})}
					onAttach={agentCtrl.attachAgentRef}
					onDetach={agentCtrl.detachAgentRef}
					onLoadMore={async (targetNodeId, agentId, beforeEntryId) => {
						await client?.loadAgentEntries(targetNodeId, agentId, beforeEntryId, 100);
					}}
					onReadEntry={async (targetNodeId, agentId, entryId) => (client ? client.readAgentEntry(targetNodeId, agentId, entryId) : "")}
					onReadContextDetails={
						client ? async (targetNodeId, agentId, category) => client.readAgentContextDetails(targetNodeId, agentId, category) : undefined
					}
					onCommand={async (targetNodeId, agentId, command) => {
						await client?.commandAgent(targetNodeId, agentId, command);
					}}
					onPrewarm={(targetNodeId, agentId) => {
						void client?.prewarmAgent(targetNodeId, agentId);
					}}
					onRespond={async (targetNodeId, agentId, requestId, response) => {
						await client?.respondAgent(targetNodeId, agentId, requestId, response);
					}}
					onStop={async (targetNodeId, agentId, signal) => {
						await client?.stopAgent(targetNodeId, agentId, signal);
					}}
					onTogglePin={agentCtrl.toggleConversationPin}
					onArchive={agentCtrl.archiveConversation}
					onDelete={agentCtrl.deleteConversation}
					onQuickOpen={() => shell.setQuickOpen(true)}
					storeOwnedOptimistic={Boolean(client)}
					canSwitchToCloudDraft={cloudCtrl.enabled && !cloudCtrl.drainMode}
					onSwitchToCloudDraft={() => {
						onConversationRuntimeChange("cloud");
						cloudCtrl.startNewDraft();
					}}
				/>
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
							<span className="ml-2 font-mono text-[11px] opacity-80" data-error-request-id={actionErrorRequestId ?? ready?.errorRequestId}>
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
								onChangeServiceTier={(agentId, tier) => agentCtrl.handleChangeServiceTier(ready.info.id, agentId, tier)}
								onConnectProvider={(providerId) => onConnectProvider(ready.info.id, providerId)}
								onSubmitDraft={(tabId, params) => agentCtrl.submitDraftThread(ready.info.id, place!, tabId, params)}
								onOpenSpawnDialog={() => shell.setSpawningAgent({ node: ready.info.id, place: place! })}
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
								reviewComments={surfaces.reviewComments}
								onAddReviewComment={(comment) => surfaces.setReviewComments((prev) => [...prev, comment])}
								onRemoveReviewComment={(id) => surfaces.setReviewComments((prev) => prev.filter((item) => item.id !== id))}
								onClearReviewComments={() => surfaces.setReviewComments([])}
								onSendReviewComments={surfaces.handleSendReviewComments}
								sendingReviewComments={surfaces.sendingReviewComments}
								onRefreshChanges={onRefreshChanges}
								{...(readyFiles ? { onQuickOpen: () => shell.setQuickOpen(true) } : {})}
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

				{ready &&
					layout.majorMode !== "agent" &&
					(() => {
						const companionMode: "draft" | "agent" = !agentCtrl.companionDraft && boundAgentInfo && agentActions ? "agent" : "draft";
						const companionDraftSurfaceKey = agentCtrl.companionDraftKeyByNode[ready.info.id] ?? `companion-draft:${ready.info.id}`;
						const companionSurfaceKey =
							companionMode === "agent" && boundAgentInfo
								? (agentCtrl.companionAgentMountKey[`${ready.info.id}:${boundAgentInfo.agentId}`] ??
									`companion:${ready.info.id}:${boundAgentInfo.agentId}`)
								: companionDraftSurfaceKey;
						return (
							<CompanionAgentPane
								open={layout.companionOpen}
								width={companionWidth}
								onWidthChange={setCompanionWidth}
								sessions={companionSessions}
								{...(!agentCtrl.companionDraft && resolvedBoundAgentId ? { activeSessionId: resolvedBoundAgentId } : {})}
								onSelectSession={(sessionId) => {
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
									<button
										type="button"
										aria-label="Open in Agent view"
										data-companion-expand=""
										onClick={() => selectMajorMode("agent")}
										{...tip("Open in Agent view", "mode.agent")}
										className="flex size-6 shrink-0 items-center justify-center rounded-[5px] text-muted transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
									>
										<svg
											width="13"
											height="13"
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
								}
								onCollapse={() => shell.setLayout({ companionOpen: false })}
							>
								<ThreadTabShell
									key={companionSurfaceKey}
									mode={companionMode}
									mountKey={companionSurfaceKey}
									node={ready.info.id}
									nodeName={ready.info.name}
									home={home}
									connected={Boolean(client?.channel(ready.info.id))}
									{...(client?.clientRole(ready.info.id) ? { clientRole: client.clientRole(ready.info.id) } : {})}
									providers={modelCatalogs.get(ready.info.id) ?? EMPTY_MODEL_PROVIDERS}
									{...(readyFiles ? { files: readyFiles } : {})}
									checkouts={ready.checkouts ?? []}
									activeWorktreePath={placeRoot}
									{...(readyListFolders ? { listFolders: readyListFolders } : {})}
									{...(readyDraftPickNative ? { onPickNative: readyDraftPickNative } : {})}
									{...(place ? { onOpenSpawnDialog: () => shell.setSpawningAgent({ node: ready.info.id, place }) } : {})}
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
									compact
									hideHeader
								/>
							</CompanionAgentPane>
						);
					})()}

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
