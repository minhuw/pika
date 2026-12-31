import { type ReactNode, useContext, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { type CloudConversationsController, cloudConversationTitle } from "../../cloud/useCloudConversations";
import { Button, cn } from "../../components/ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui/dropdown-menu";
import { ApiContext } from "../../lib/api";
import type { LogicalProject } from "../../lib/types";
import { ActivityRail } from "../../nodes/chrome/ActivityRail";
import { BAR_BUTTON, WorkspaceTopStrip } from "../../nodes/chrome/Chrome";
import type { SwitcherEntry } from "../../nodes/chrome/ModeArcSwitcher";
import { getPikaArchiveSectionLabel } from "../../nodes/chrome/PikaArchiveView";
import { tip } from "../../nodes/chrome/Tooltips";
import {
	type AgentThreadState,
	agentLabel,
	homePath,
	type NodesClient,
	type NodesSnapshot,
	type NodeView,
	paneLabel,
	paneSession,
} from "../../nodes/client";
import { type AgentInfo, sanitize, type TerminalInfo } from "../../nodes/contract";
import type { EditorSnapshot } from "../../nodes/editor";
import { type AgentBotAssignmentProps, AgentOwnerMenu } from "../../nodes/workspace/AgentBotMenu";
import { AgentOverflowMenu } from "../../nodes/workspace/AgentThreadView";
import { type BotCatalogEntry, createBotNameLookup, deriveAgentActor, hasCloudCapability } from "../../nodes/workspace/cloudCollaboration";
import type { FloatingHighlightsTerminalItem } from "../../nodes/workspace/FloatingHighlightsCard";
import type { ShellDomain } from "../../nodes/workspace/majorMode";
import type { WorkspaceTab } from "../../nodes/workspace/model";
import { parseOrchestrationView } from "../../nodes/workspace/orchestration";
import { BrowserTopActions, BrowserTopLeft, CodeTopTabs, DesktopTopActions, DesktopTopLeft } from "../../nodes/workspace/StudioBars";
import { AgentStatusBadge, markLabel, type PaneMark, paneMark, StatusGlyph } from "../../nodes/workspace/status";
import { selectWorkspaceActivityRail, selectWorkspaceTopBar } from "./shellSelectors";
import type { useAgentWorkspaceActions } from "./useAgentWorkspaceActions";
import type { useSurfaceModes } from "./useSurfaceModes";
import type { useTerminalPaneActions } from "./useTerminalPaneActions";
import { useCompanionOpen, useWorkspaceShell, useWorkspaceShellSelector } from "./WorkspaceContext";

export interface WorkspaceActivityRailProps {
	snapshot: NodesSnapshot;
	cloudEnabled?: boolean;
	documentsEnabled?: boolean;
	onlineSessions: number;
	botNeeds?: number;
	botFailed?: number;
	botUnread?: number;
	attentionCount?: number;
	needs: number;
	failed: number;
	working: number;
	onSelectDomain: (next: ShellDomain) => void;
}

export function WorkspaceActivityRail({
	snapshot,
	cloudEnabled = true,
	documentsEnabled = false,
	onlineSessions,
	botNeeds = 0,
	botFailed = 0,
	botUnread = 0,
	attentionCount = 0,
	needs,
	failed,
	working,
	onSelectDomain,
}: WorkspaceActivityRailProps) {
	const shell = useWorkspaceShell();
	const { domain, clientSettingsSection, machineOverviewFromFleet } = useWorkspaceShellSelector(useShallow(selectWorkspaceActivityRail));
	return (
		<ActivityRail
			activeDomain={machineOverviewFromFleet ? "fleet" : domain}
			domain={domain}
			onSelectDomain={(next) => {
				shell.setPhoneSheet(null);
				onSelectDomain(next);
			}}
			showConversations={cloudEnabled}
			showDocuments={documentsEnabled}
			onlineSessions={onlineSessions}
			botNeeds={botNeeds}
			botFailed={botFailed}
			botUnread={botUnread}
			attentionCount={attentionCount}
			socket={snapshot.status}
			online={snapshot.nodes.filter((view) => view.info.online).length}
			nodes={snapshot.nodes.length}
			needs={needs}
			failed={failed}
			working={working}
			settingsOpen={Boolean(clientSettingsSection)}
			onSettings={() => shell.toggleClientSettings("general")}
		/>
	);
}

export interface WorkspaceTopBarProps {
	client: NodesClient | null;
	onSelectMajorMode: (next: SwitcherEntry) => void;
	documentsEnabled: boolean;
	ready: NodeView | undefined;
	place: string | undefined;
	home: string;
	currentPlaceLabel: string;
	currentPlacePath: string | undefined;
	placeMenuOpen: boolean;
	openPlaceMenu: (button: HTMLElement) => void;
	activeWorkspaceTab: WorkspaceTab | undefined;
	activeAgentInfo: AgentInfo | undefined;
	activeAgentThread: AgentThreadState | undefined;
	activeAgentRunState: AgentInfo["runState"] | undefined;
	activeAgentRunning: boolean;
	projectTerminals?: readonly FloatingHighlightsTerminalItem[];
	onScreenInfo: TerminalInfo | undefined;
	canAgent: boolean;
	canRtc: boolean;
	isSingleGroupCode: boolean;
	singleGroupTabs: readonly WorkspaceTab[];
	activeId: string | undefined;
	editorSnapshot: EditorSnapshot;
	resolvedBoundAgentId: string | undefined;
	surfaces: ReturnType<typeof useSurfaceModes>;
	agentCtrl: ReturnType<typeof useAgentWorkspaceActions>;
	cloudCtrl: CloudConversationsController;
	terminalCtrl: ReturnType<typeof useTerminalPaneActions>;
	openBrowserTab: (node: string, agentId: string) => void;
	openDesktopTab: (node: string) => void;
	newTerminal: (node: string, place: string) => void;
	bots?: readonly BotCatalogEntry[];
	logicalProjects?: readonly LogicalProject[];
	agentProjectByKey?: Readonly<Record<string, string | null>>;
}

export function WorkspaceTopBar(props: WorkspaceTopBarProps) {
	const shell = useWorkspaceShell();
	const companion = useCompanionOpen();
	const { domain, layout, pikaSection, machineOverviewNodeId, modeSwitcherOpen, codeTermOpen, busy } = useWorkspaceShellSelector(
		useShallow(selectWorkspaceTopBar),
	);
	const {
		client,
		onSelectMajorMode,
		documentsEnabled,
		ready,
		place,
		home,
		currentPlaceLabel,
		currentPlacePath,
		placeMenuOpen,
		openPlaceMenu,
		activeWorkspaceTab,
		activeAgentInfo,
		activeAgentThread,
		activeAgentRunState,
		activeAgentRunning,
		projectTerminals = [],
		onScreenInfo,
		canAgent,
		canRtc,
		isSingleGroupCode,
		singleGroupTabs,
		activeId,
		editorSnapshot,
		resolvedBoundAgentId,
		surfaces,
		agentCtrl,
		cloudCtrl,
		terminalCtrl,
		openBrowserTab,
		openDesktopTab,
		newTerminal,
		bots,
		logicalProjects,
		agentProjectByKey,
	} = props;

	const api = useContext(ApiContext);
	const botNameOf = useMemo(() => createBotNameLookup(bots), [bots]);

	const { agentActions, openDraftThread } = agentCtrl;
	const { actions } = terminalCtrl;
	const isMachineOverview =
		domain === "agents" && layout.majorMode === "agent" && Boolean(ready && machineOverviewNodeId === ready.info.id);

	const stripTitle =
		domain === "pika"
			? getPikaArchiveSectionLabel(pikaSection)
			: domain === "fleet"
				? "Active fleet"
				: domain === "chatrooms"
					? "Chatrooms"
					: domain === "bots"
						? "Bots"
						: domain === "conversations"
							? cloudCtrl.enabled && cloudCtrl.activeDetail && !cloudCtrl.draftMode
								? cloudConversationTitle(cloudCtrl.activeDetail)
								: "Conversations"
							: isMachineOverview && ready
								? ready.info.name
								: activeAgentInfo
									? agentLabel(activeAgentInfo, home)
									: activeWorkspaceTab?.kind === "draft"
										? "New thread"
										: activeWorkspaceTab?.kind === "file" ||
												activeWorkspaceTab?.kind === "diff" ||
												activeWorkspaceTab?.kind === "lsp-target"
											? sanitize(activeWorkspaceTab.path.split("/").pop() ?? activeWorkspaceTab.path)
											: activeWorkspaceTab?.kind === "browser"
												? "Browser"
												: activeWorkspaceTab?.kind === "desktop"
													? "Desktop"
													: onScreenInfo
														? paneLabel(onScreenInfo)
														: ready
															? ready.info.name
															: "Agents";

	const ownerAssignment = useMemo<AgentBotAssignmentProps | undefined>(() => {
		if (!ready || !activeAgentInfo || !api) return undefined;
		const isOwner = client?.clientRole(ready.info.id) === "admin";
		const connected = Boolean(client?.channel(ready.info.id));
		const actor = deriveAgentActor(activeAgentInfo, botNameOf);
		const assignmentBots = bots ?? [];
		if (!isOwner || !connected) return undefined;
		if (actor.kind === "bot" ? !client : assignmentBots.length === 0) return undefined;
		const remembered = agentProjectByKey?.[`${ready.info.id}:${activeAgentInfo.agentId}`];
		return {
			node: ready.info.id,
			agent: activeAgentInfo,
			runState: activeAgentRunState ?? activeAgentInfo.runState,
			rosterRunState: activeAgentInfo.runState,
			connected,
			isOwner,
			cloudCapable: hasCloudCapability(ready),
			bots: assignmentBots,
			...(client ? { nodeClient: client } : {}),
			...(activeAgentInfo.controller?.scratchRestricted !== undefined
				? { scratchRestricted: activeAgentInfo.controller.scratchRestricted }
				: {}),
			...(logicalProjects !== undefined ? { logicalProjects } : {}),
			...(remembered !== undefined ? { rememberedProjectId: remembered } : {}),
			checkouts: ready.checkouts ?? [],
			...(client ? { onTakeOver: () => client.agentTakeOver(ready.info.id, activeAgentInfo.agentId, activeAgentInfo.sessionId) } : {}),
			onError: (message: string) => shell.reportActionError(new Error(message)),
			api,
		};
	}, [activeAgentInfo, activeAgentRunState, agentProjectByKey, api, bots, botNameOf, client, logicalProjects, ready, shell]);

	const stripStatusBadge =
		domain === "agents" && !isMachineOverview ? (
			activeAgentInfo ? (
				<div className="flex shrink-0 items-center gap-1.5">
					<AgentOwnerMenu
						actor={deriveAgentActor(activeAgentInfo, botNameOf)}
						explicit
						className="shrink-0"
						{...(ownerAssignment ? { assignment: ownerAssignment } : {})}
					/>
					{activeAgentRunState && <AgentStatusBadge agent={activeAgentInfo} runState={activeAgentRunState} />}
				</div>
			) : onScreenInfo ? (
				<PaneBadge terminal={onScreenInfo} />
			) : undefined
		) : undefined;

	const stripOverflow =
		domain === "agents" && layout.majorMode === "agent" && !isMachineOverview && ready && place ? (
			activeAgentInfo && !client?.isSpawningAgent(ready.info.id, activeAgentInfo.agentId) && agentActions ? (
				<AgentOverflowMenu
					agent={activeAgentInfo}
					home={home}
					connected={Boolean(client?.channel(ready.info.id))}
					running={activeAgentRunning}
					compacting={Boolean(
						ready.agentThreads?.get(activeAgentInfo.agentId)?.compacting ||
							ready.agentMutationMeta?.get(activeAgentInfo.agentId)?.compactingSince,
					)}
					onCommand={agentActions.command}
					onStop={agentActions.stop}
					{...(agentActions.archive ? { onArchive: agentActions.archive } : {})}
					{...(agentActions.deleteSession ? { onDelete: agentActions.deleteSession } : {})}
					onOpenBrowser={(id) => openBrowserTab(ready.info.id, id)}
					onOpenShell={() => newTerminal(ready.info.id, place)}
					{...(canRtc ? { onOpenDesktop: () => openDesktopTab(ready.info.id) } : {})}
					onError={shell.reportActionError}
				/>
			) : (
				<WorkspaceOverflowMenu
					disabled={busy}
					onNewShell={() => newTerminal(ready.info.id, place)}
					{...(canAgent ? { onNewThread: () => openDraftThread(ready.info.id, place) } : {})}
					{...(canRtc ? { onOpenDesktop: () => openDesktopTab(ready.info.id) } : {})}
				/>
			)
		) : undefined;

	const studioLeft: ReactNode =
		domain !== "agents" ? undefined : isSingleGroupCode && actions ? (
			<CodeTopTabs
				tabs={singleGroupTabs}
				{...(activeId ? { activeTabId: activeId } : {})}
				editorSnapshot={editorSnapshot}
				onActivate={actions.activate}
				onClose={actions.close}
				fallback={
					ready && place ? (
						<Button
							type="button"
							variant="ghost"
							aria-haspopup="menu"
							aria-expanded={placeMenuOpen}
							onClick={(event) => openPlaceMenu(event.currentTarget)}
							className="inline-flex h-7 max-w-[260px] min-w-0 shrink items-center gap-1.5 rounded-sm px-2 text-ui"
							{...tip(currentPlacePath ? `${homePath(sanitize(currentPlacePath), home)}: switch worktree` : "Switch worktree")}
							data-workspace-place=""
						>
							<span className="min-w-0 truncate">{currentPlaceLabel}</span>
						</Button>
					) : undefined
				}
			/>
		) : layout.majorMode === "browser" ? (
			<BrowserTopLeft
				url={surfaces.browserLiveState.url}
				interactive={surfaces.browserLiveState.mode === "interactive"}
				onNavigate={(action, nextUrl) => surfaces.browserControllerRef.current?.navigate(action, nextUrl)}
			/>
		) : layout.majorMode === "desktop" ? (
			<DesktopTopLeft
				nodeName={surfaces.activeDesktopNodeName}
				displayLabel={surfaces.activeDesktopDisplay.label}
				transport={surfaces.desktopLiveState.transport}
			/>
		) : undefined;

	const studioActions: ReactNode =
		domain !== "agents" ? undefined : layout.majorMode === "browser" ? (
			<BrowserTopActions
				interactive={surfaces.browserLiveState.mode === "interactive"}
				busy={surfaces.browserLiveState.busy}
				disabled={!ready || !resolvedBoundAgentId || !client?.channel(ready.info.id)}
				pinMode={surfaces.browserPinMode}
				onTakeControl={() => void surfaces.browserControllerRef.current?.setControl("interactive", false)}
				onHandBackAndContinue={() => void surfaces.browserControllerRef.current?.handBackAndContinue()}
				onTogglePinMode={() => surfaces.setBrowserPinMode((active) => !active)}
			/>
		) : layout.majorMode === "desktop" ? (
			<DesktopTopActions
				interactive={surfaces.desktopLiveState.interactive}
				canControl={surfaces.desktopLiveState.canControl}
				connected={surfaces.desktopLiveState.state === "connected"}
				busy={surfaces.desktopLiveState.busy}
				snapshotMode={surfaces.desktopSnapshotMode}
				onTakeControl={() => void surfaces.desktopControllerRef.current?.setControl("interactive", false)}
				onHandBackAndContinue={() => void surfaces.desktopControllerRef.current?.handBackAndContinue()}
				onSendClipboard={(text) => surfaces.desktopControllerRef.current?.sendClipboard(text) ?? Promise.resolve()}
				onToggleSnapshotMode={() => surfaces.setDesktopSnapshotMode((active) => !active)}
			/>
		) : undefined;

	return (
		<WorkspaceTopStrip
			domain={domain}
			majorMode={layout.majorMode}
			onSelectMajorMode={onSelectMajorMode}
			documentsEnabled={documentsEnabled}
			modeActivity={surfaces.modeActivity}
			modeSwitcherOpen={modeSwitcherOpen}
			onModeSwitcherOpenChange={(next) => shell.setModeSwitcherOpen(next)}
			title={stripTitle}
			statusBadge={stripStatusBadge}
			{...(domain === "agents" && !isMachineOverview && ready && place
				? {
						place: {
							label: currentPlaceLabel,
							title: currentPlacePath ? `${homePath(sanitize(currentPlacePath), home)}: switch worktree` : "Switch worktree",
							open: placeMenuOpen,
							onOpen: openPlaceMenu,
						},
					}
				: {})}
			{...(studioLeft ? { studioLeft } : {})}
			{...(studioActions ? { studioActions } : {})}
			{...(domain === "agents" && !isMachineOverview && onScreenInfo && !activeAgentInfo
				? { meta: <PaneDetail terminal={onScreenInfo} /> }
				: {})}
			{...(domain === "agents" || domain === "conversations" ? { onQuickOpen: () => shell.setQuickOpen(true) } : {})}
			{...(domain === "agents" && layout.majorMode === "code" && ready && place
				? {
						codeTerminal: {
							open: codeTermOpen,
							onToggle: () => shell.setCodeTermOpen((open) => !open),
						},
					}
				: {})}
			{...(domain === "agents" && layout.majorMode !== "agent" && ready
				? {
						companion: {
							open: companion.open,
							onToggle: companion.toggle,
						},
					}
				: {})}
			{...(domain === "agents" && layout.majorMode === "agent" && !isMachineOverview && ready
				? (() => {
						const orchView = activeAgentInfo
							? parseOrchestrationView(activeAgentThread?.orchestrationState, {
									swarmActive: Boolean(activeAgentInfo.sessionModes?.some((m) => m.trim().toLowerCase() === "swarm")),
								})
							: undefined;
						const liveTerminals = projectTerminals.filter((item) => item.terminal.exited === undefined).length;
						const hasUnreadChatrooms = Boolean(activeAgentInfo?.telemetry?.chatrooms?.some((room) => room.unread > 0));
						return {
							highlights: {
								open: layout.highlightsOpen,
								onToggle: () => shell.setLayout({ highlightsOpen: !layout.highlightsOpen }),
								hasAlert: Boolean(orchView?.summary.hasAlert),
								hasActivity:
									Boolean(orchView?.summary.hasActivity) ||
									(activeAgentThread?.processes?.length ?? 0) > 0 ||
									liveTerminals > 0 ||
									hasUnreadChatrooms,
							},
						};
					})()
				: {})}
			overflowMenu={stripOverflow}
		/>
	);
}

/** Compact `⋯` overflow menu for non-agent workspace views (Draft thread, Shell, File/Diff, Empty). */
export function WorkspaceOverflowMenu({
	disabled,
	onNewThread,
	onNewShell,
	onOpenDesktop,
}: {
	disabled: boolean;
	onNewThread?: () => void;
	onNewShell: () => void;
	onOpenDesktop?: () => void;
}) {
	return (
		<DropdownMenu modal={false}>
			<DropdownMenuTrigger
				type="button"
				disabled={disabled}
				aria-label="Workspace actions"
				data-tip="Workspace actions"
				data-workspace-overflow-menu=""
				className={BAR_BUTTON}
			>
				<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
					<circle cx="3.5" cy="8" r="1.25" />
					<circle cx="8" cy="8" r="1.25" />
					<circle cx="12.5" cy="8" r="1.25" />
				</svg>
			</DropdownMenuTrigger>
			<DropdownMenuContent side="bottom" align="end" sideOffset={4} className="min-w-[180px]" data-workspace-overflow-content="">
				{onNewThread && (
					<DropdownMenuItem onClick={onNewThread} data-overflow-new-thread="">
						New Thread
					</DropdownMenuItem>
				)}
				<DropdownMenuItem onClick={onNewShell} data-new-terminal="">
					New Shell
				</DropdownMenuItem>
				{onOpenDesktop && (
					<DropdownMenuItem onClick={onOpenDesktop} data-open-desktop="">
						Open Desktop
					</DropdownMenuItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** The focused pane's state in the header: its glyph and what it means, in the state's own ink. */
export function PaneBadge({ terminal }: { terminal: TerminalInfo }) {
	const mark = paneMark(terminal);
	if (mark === "idle") return null;
	const label = markLabel(mark);
	const ink: Partial<Record<PaneMark, string>> = { waiting: "text-yellow", error: "text-red", done: "text-green", working: "text-blue" };
	return (
		<span className={cn("inline-flex items-center gap-1 text-meta font-medium", ink[mark] ?? "text-muted")} data-pane-badge={mark}>
			<StatusGlyph mark={mark} size={14} />
			{label}
		</span>
	);
}

const Dot = () => (
	<span className="shrink-0 text-muted" aria-hidden="true">
		·
	</span>
);

/** The node, then the pane's working directory under the node's home. */
export function PaneHeading({ node, terminal, home }: { node: string; terminal?: TerminalInfo; home?: string }) {
	const session = terminal && paneSession(terminal);
	return (
		<span className="flex min-w-0 items-center gap-1.5 text-ui">
			<span className="shrink-0 font-medium">{node}</span>
			{session && (
				<>
					<Dot />
					<span className="min-w-0 truncate text-muted" {...tip(session.cwd)} data-pane-cwd="">
						{homePath(session.cwd, home)}
					</span>
				</>
			)}
		</span>
	);
}

/** The pane status's detail badge, when non-idle. */
export function PaneDetail({ terminal }: { terminal: TerminalInfo }) {
	if (paneMark(terminal) === "idle") return null;
	return (
		<span className="flex min-w-0 items-center gap-2 text-ui text-muted">
			<span className="shrink-0">
				<PaneBadge terminal={terminal} />
			</span>
		</span>
	);
}
