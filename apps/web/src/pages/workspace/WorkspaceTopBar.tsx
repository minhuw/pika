import { type ReactNode, useMemo } from "react";
import { ModelMark } from "../../components/ModelName";
import { cx } from "../../components/ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui-shadcn/dropdown-menu";
import { bareModelOf } from "../../lib/model";
import { ActivityRail } from "../../nodes/chrome/ActivityRail";
import { BAR_BUTTON, WorkspaceTopStrip } from "../../nodes/chrome/Chrome";
import { getPikaArchiveSectionLabel } from "../../nodes/chrome/PikaArchiveView";
import { tip } from "../../nodes/chrome/Tooltips";
import {
	type AgentThreadState,
	agentLabel,
	homePath,
	isSpeculativeAgentId,
	liveBridge,
	type NodesClient,
	type NodesSnapshot,
	type NodeView,
	paneLabel,
	paneSession,
} from "../../nodes/client";
import { type AgentInfo, sanitize, type TerminalInfo } from "../../nodes/contract";
import type { EditorSnapshot } from "../../nodes/editor";
import type { Renderer } from "../../nodes/renderer";
import { InboxBadge } from "../../nodes/workspace/AgentRail";
import { AgentOverflowMenu } from "../../nodes/workspace/AgentThreadView";
import { parseCouncils, parseHerderRuns, parseSubagentTree } from "../../nodes/workspace/descendants";
import type { inboxBadge } from "../../nodes/workspace/inbox";
import type { MajorMode, ShellDomain } from "../../nodes/workspace/majorMode";
import type { WorkspaceTab } from "../../nodes/workspace/model";
import { BrowserTopActions, BrowserTopLeft, CodeTopTabs, DesktopTopActions, DesktopTopLeft } from "../../nodes/workspace/StudioBars";
import { AgentStatusBadge, markLabel, type PaneMark, paneMark, StatusGlyph } from "../../nodes/workspace/status";
import { summarizeSwarmBoard } from "../../nodes/workspace/swarm-board";
import type { useAgentWorkspaceActions } from "./useAgentWorkspaceActions";
import type { NotificationPermissionState } from "./useNodeWorkspaceHooks";
import type { useSurfaceModes } from "./useSurfaceModes";
import type { useTerminalPaneActions } from "./useTerminalPaneActions";
import { useWorkspaceShell, useWorkspaceShellState } from "./WorkspaceContext";

export interface WorkspaceActivityRailProps {
	snapshot: NodesSnapshot;
	darwinDesktop: boolean;
	relayOn: boolean;
	onlineSessions: number;
	needs: number;
	failed: number;
	working: number;
	permission: NotificationPermissionState;
	requestPermission: () => void;
	rendererFallback: Renderer | undefined;
	healthVersion: string | undefined;
	healthRevision: string | undefined;
	theme: "light" | "dark";
	onTheme: () => void;
	onSelectDomain: (next: ShellDomain) => void;
}

export function WorkspaceActivityRail({
	snapshot,
	darwinDesktop,
	relayOn,
	onlineSessions,
	needs,
	failed,
	working,
	permission,
	requestPermission,
	rendererFallback,
	healthVersion,
	healthRevision,
	theme,
	onTheme,
	onSelectDomain,
}: WorkspaceActivityRailProps) {
	const shell = useWorkspaceShell();
	const { domain, clientSettingsSection } = useWorkspaceShellState();
	const nodeHealthItems = useMemo(
		() =>
			snapshot.nodes.map((view) => ({
				id: view.info.id,
				name: view.info.name,
				online: view.info.online,
				...(view.info.host ? { detail: view.info.host } : {}),
			})),
		[snapshot.nodes],
	);
	return (
		<ActivityRail
			domain={domain}
			onSelectDomain={onSelectDomain}
			darwinDesktop={darwinDesktop}
			showChatrooms={relayOn}
			onlineSessions={onlineSessions}
			socket={snapshot.status}
			online={snapshot.nodes.filter((view) => view.info.online).length}
			nodes={snapshot.nodes.length}
			needs={needs}
			failed={failed}
			working={working}
			nodeItems={nodeHealthItems}
			{...(permission === "default" && snapshot.nodes.length > 0 ? { onNotify: requestPermission } : {})}
			{...(rendererFallback ? { renderer: rendererFallback } : {})}
			{...(healthVersion ? { version: healthVersion } : {})}
			{...(healthRevision ? { revision: healthRevision } : {})}
			theme={theme}
			onTheme={onTheme}
			settingsOpen={Boolean(clientSettingsSection)}
			onSettings={() => shell.toggleClientSettings("general")}
		/>
	);
}

export interface WorkspaceTopBarProps {
	client: NodesClient | null;
	darwinDesktop: boolean;
	sidebarShown: boolean;
	badge: ReturnType<typeof inboxBadge>;
	onSelectMajorMode: (next: MajorMode) => void;
	ready: NodeView | undefined;
	readyFiles: ReturnType<NodesClient["files"]> | undefined;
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
	terminalCtrl: ReturnType<typeof useTerminalPaneActions>;
	openBrowserTab: (node: string, agentId: string) => void;
	openDesktopTab: (node: string) => void;
	newTerminal: (node: string, place: string) => void;
}

export function WorkspaceTopBar(props: WorkspaceTopBarProps) {
	const shell = useWorkspaceShell();
	const { domain, layout, pikaSection, modeSwitcherOpen, codeTermOpen, busy } = useWorkspaceShellState();
	const {
		client,
		darwinDesktop,
		sidebarShown,
		badge,
		onSelectMajorMode,
		ready,
		readyFiles,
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
		terminalCtrl,
		openBrowserTab,
		openDesktopTab,
		newTerminal,
	} = props;

	const { activeConversation, agentActions, openDraftThread } = agentCtrl;
	const { actions } = terminalCtrl;

	const stripTitle =
		domain === "pika"
			? getPikaArchiveSectionLabel(pikaSection)
			: domain === "chatrooms"
				? "Chatrooms"
				: domain === "conversations"
					? activeConversation
						? agentLabel(activeConversation.agent)
						: "Conversations"
					: activeAgentInfo
						? agentLabel(activeAgentInfo)
						: activeWorkspaceTab?.kind === "draft"
							? "New thread"
							: activeWorkspaceTab?.kind === "file" || activeWorkspaceTab?.kind === "diff"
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

	const stripStatusBadge =
		domain === "agents" ? (
			activeAgentInfo && activeAgentRunState ? (
				<AgentStatusBadge agent={activeAgentInfo} runState={activeAgentRunState} />
			) : onScreenInfo ? (
				<PaneBadge terminal={onScreenInfo} />
			) : undefined
		) : undefined;

	const stripOverflow =
		domain === "agents" && layout.majorMode === "agent" && ready && place ? (
			activeAgentInfo && !isSpeculativeAgentId(activeAgentInfo.agentId) && agentActions ? (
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
						<button
							type="button"
							aria-haspopup="menu"
							aria-expanded={placeMenuOpen}
							onClick={(event) => openPlaceMenu(event.currentTarget)}
							className="inline-flex h-7 max-w-[260px] min-w-0 shrink items-center gap-1.5 rounded-[6px] px-2 text-[12px] ws-ghost"
							{...tip(currentPlacePath ? `${homePath(sanitize(currentPlacePath), home)}: switch worktree` : "Switch worktree")}
							data-workspace-place=""
						>
							<span className="min-w-0 truncate">{currentPlaceLabel}</span>
						</button>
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
			modeActivity={surfaces.modeActivity}
			modeSwitcherOpen={modeSwitcherOpen}
			onModeSwitcherOpenChange={(next) => shell.setModeSwitcherOpen(next)}
			sidebarOpen={sidebarShown}
			{...(domain !== "chatrooms"
				? {
						onToggleSidebar: () => shell.setLayout({ railOpen: !layout.railOpen }),
						sidebarBadge: domain === "agents" ? <InboxBadge badge={badge} /> : undefined,
					}
				: {})}
			darwinDesktop={darwinDesktop}
			title={stripTitle}
			statusBadge={stripStatusBadge}
			{...(domain === "agents" && ready && place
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
			{...(domain === "agents" && onScreenInfo && !activeAgentInfo ? { meta: <PaneDetail terminal={onScreenInfo} /> } : {})}
			{...(domain === "agents" && readyFiles ? { onQuickOpen: () => shell.setQuickOpen(true) } : {})}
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
							open: layout.companionOpen,
							onToggle: () => shell.setLayout({ companionOpen: !layout.companionOpen }),
						},
					}
				: {})}
			{...(domain === "agents" && layout.majorMode === "agent" && activeAgentInfo
				? (() => {
						const swarmSummary = summarizeSwarmBoard(activeAgentThread?.swarmBoard);
						return {
							highlights: {
								open: layout.highlightsOpen,
								onToggle: () => shell.setLayout({ highlightsOpen: !layout.highlightsOpen }),
								hasAlert: swarmSummary.blocked > 0,
								hasActivity: Boolean(
									swarmSummary.active > 0 ||
										(activeAgentThread?.processes?.length ?? 0) > 0 ||
										parseSubagentTree(activeAgentThread?.subagentsTelemetry).nodes.some((node) => node.running) ||
										(parseSubagentTree(activeAgentThread?.subagentsTelemetry).summaryCount ?? 0) > 0 ||
										parseHerderRuns(activeAgentThread?.herderRuns).some((run) => run.running) ||
										parseCouncils(activeAgentThread?.councils).some((council) => council.running),
								),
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
	const kind = terminal.status?.program?.kind;
	const label =
		mark === "waiting" ? (kind === "permission" ? "Needs permission" : kind === "auth" ? "Needs login" : "Waiting") : markLabel(mark);
	const ink: Partial<Record<PaneMark, string>> = { waiting: "text-yellow", error: "text-red", done: "text-green", working: "text-blue" };
	return (
		<span
			className={cx("inline-flex items-center gap-1 text-[12px] font-medium", ink[mark] ?? "text-muted")}
			{...tip(terminal.status?.program?.message)}
			data-pane-badge={mark}
		>
			<StatusGlyph mark={mark} size={11} />
			{label}
		</span>
	);
}

const Dot = () => (
	<span className="shrink-0 text-muted" aria-hidden="true">
		·
	</span>
);

/** The node, then the pane's pi session as its bridge reported it: name, cwd under the node's home, and model. */
export function PaneHeading({ node, terminal, home }: { node: string; terminal?: TerminalInfo; home?: string }) {
	const session = terminal && paneSession(terminal);
	const model = bareModelOf(session?.model);
	return (
		<span className="flex min-w-0 items-center gap-1.5 text-[13.5px]">
			<span className="shrink-0 font-medium">{node}</span>
			{session?.name && (
				<>
					<Dot />
					<span className="min-w-0 truncate font-medium" data-session-name="">
						{session.name}
					</span>
				</>
			)}
			{session && (
				<>
					<Dot />
					<span className="min-w-0 truncate text-muted" {...tip(session.cwd)} data-pane-cwd="">
						{homePath(session.cwd, home)}
					</span>
				</>
			)}
			{model && (
				<span className="inline-flex min-w-0 shrink items-center gap-1 text-muted" {...tip(session?.model)} data-pane-model="">
					<span className="mono truncate text-[11.5px]">{model}</span>
					<ModelMark model={model} size={12} className="shrink-0" />
				</span>
			)}
			{session?.disconnected && (
				<span
					className="shrink-0 text-[11.5px] text-muted"
					{...tip("pi's bridge to pika-node closed; this is the last session it reported")}
					data-bridge-disconnected=""
				>
					Bridge disconnected
				</span>
			)}
		</span>
	);
}

/** The pane status's detail: the dialog's message, and background activities. */
export function PaneDetail({ terminal }: { terminal: TerminalInfo }) {
	const status = terminal.status;
	if (!status) return null;
	const message = status.state === "waiting" ? status.program?.message : undefined;
	const activities = liveBridge(status)?.activityCount ?? 0;
	return (
		<span className="flex min-w-0 items-center gap-2 text-[12.5px] text-muted">
			<span className="shrink-0">
				<PaneBadge terminal={terminal} />
			</span>
			{message && (
				<span className="truncate" {...tip(message)}>
					{message}
				</span>
			)}
			{activities > 0 && (
				<span className="shrink-0">{activities === 1 ? "1 background activity" : `${activities} background activities`}</span>
			)}
		</span>
	);
}
