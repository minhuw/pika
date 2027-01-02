import { Files, GitBranch, Search } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router";
import { useShallow } from "zustand/react/shallow";
import type { CloudConversationsController } from "../../cloud/useCloudConversations";
import { Icon, uiIcon } from "../../components/icons";
import { Callout, cn } from "../../components/ui";
import { Button, IconButton } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Pressable } from "../../components/ui/pressable";
import { useCopyFeedback } from "../../lib/clipboard";
import { type DesktopLocalNodeStatus, describeLocalNodeLinkIssue, useDesktop } from "../../lib/desktop";
import { useHealth } from "../../lib/relay";
import type { LogicalProject, WorkspaceSummary } from "../../lib/types";
import type { AgentDiffStat, Change } from "../../nodes/changes";
import { type PikaArchiveSection, PikaArchiveSidebar } from "../../nodes/chrome/PikaArchiveView";
import { tip } from "../../nodes/chrome/Tooltips";
import type { NodesClient, NodesSnapshot, NodeView } from "../../nodes/client";
import {
	type AttentionItem,
	type AttentionResolveRequest,
	displayFingerprint,
	type ParsedPairLink,
	parsePairLink,
	type TerminalInfo,
} from "../../nodes/contract";
import type { EditorStore } from "../../nodes/editor";
import { ChangesPanel, Explorer, type useChanges } from "../../nodes/FilePanel";
import { PairCommandBox, PairErrorView, PairFlow } from "../../nodes/PairFlow";
import { formatMonoCountdown, isPairErrorCode, setMemoryPendingPair } from "../../nodes/pair";
import { AgentRail, type AgentRailProps, type RailAgent, type useInbox } from "../../nodes/workspace/AgentRail";
import { BotsSidebar } from "../../nodes/workspace/BotsView";
import { BrowserModeSidebar } from "../../nodes/workspace/BrowserModeSidebar";
import type { LostAttentionItem } from "../../nodes/useAttention";
import type { BotAttentionFeed } from "../../nodes/workspace/bots/botActivity";
import { ConversationsSidebar } from "../../nodes/workspace/ConversationsView";
import { DesktopModeSidebar, type DesktopSidebarNode } from "../../nodes/workspace/DesktopModeSidebar";
import { activeTab, type FileTab as FileTabSpec, type Workspace } from "../../nodes/workspace/model";
import type { RailNode } from "../../nodes/workspace/places";
import { SearchPanel } from "../../nodes/workspace/SearchPanel";
import type { CodeContextSelection } from "../../nodes/workspace/surfaceContext";
import { selectWorkspaceSidebar } from "./shellSelectors";
import { enrolCommand, errorMessage } from "./store";
import type { useAgentWorkspaceActions, useServerWorkspaces } from "./useAgentWorkspaceActions";
import type { BotsWorkspaceController } from "./useBotsWorkspace";
import { ChatroomsWorkbenchSidebar, type ChatroomsWorkspaceController } from "./useChatroomsWorkspace";
import { DEFAULT_DESKTOP_DISPLAYS, type useSurfaceModes } from "./useSurfaceModes";
import type { useTerminalPaneActions } from "./useTerminalPaneActions";
import { useWorkspaceShell, useWorkspaceShellSelector } from "./WorkspaceContext";

export interface WorkspaceSidebarProps {
	client: NodesClient | null;
	snapshot: NodesSnapshot;
	ready: NodeView | undefined;
	readyFiles: ReturnType<NodesClient["files"]> | undefined;
	editors: EditorStore | undefined;
	workspace: Workspace | undefined;
	nodeId: string | undefined;
	place: string | undefined;
	home: string;
	root: string;
	roots: readonly { path: string; label: string }[];
	changesView: ReturnType<typeof useChanges>;
	activeId: string | undefined;
	railNodes: ReadonlyMap<string, RailNode>;
	homeOf: (node: string) => string;
	agentMap: ReadonlyMap<string, RailAgent>;
	inbox: ReturnType<typeof useInbox>;
	selectedKey: string | undefined;
	diffStatForAgent?: (agent: RailAgent) => AgentDiffStat | undefined;
	onOpenAgentChanges?: (agent: RailAgent) => void;
	needsOpenSignal?: number;
	needsOpenHandledSignal?: number;
	onNeedsOpenSignalHandled?: (signal: number) => void;
	canAgent: boolean;
	agentCtrl: ReturnType<typeof useAgentWorkspaceActions>;
	surfaces: ReturnType<typeof useSurfaceModes>;
	terminalCtrl: ReturnType<typeof useTerminalPaneActions>;
	serverWorkspaces: ReturnType<typeof useServerWorkspaces>;
	botsCtrl: BotsWorkspaceController;
	/** Opens an agent that a Bot controls, in Agents. */
	onOpenBotAgent: (nodeId: string, agentId: string) => void;
	cloudCtrl: CloudConversationsController;
	chatroomsCtrl: ChatroomsWorkspaceController;
	onSelectPikaSection: (section: PikaArchiveSection) => void;
	onRoot: (next: string) => void;
	onOpenChange: (change: Change) => void;
	onRefreshChanges: () => void;
	onOpenFile: (path: string, how: "preview" | "open") => void;
	onOpenSearchMatch: (path: string, at: { line: number; column: number }, how: "preview" | "open") => void;
	onAddToChat?: (selection: CodeContextSelection) => void;
	desktopSidebarNodes: readonly DesktopSidebarNode[];
	onSelectDesktopNode: (nodeId: string) => void;
	onHoverInbox: (hovering: boolean) => void;
	onSelectAgent: (key: string) => void;
	onSelectNode: (node: string) => void;
	onSelectPlace: (node: string, place: string) => void;
	onClosePane: (key: string) => void;
	onKillAgentOrTerminal: (key: string, confirm: boolean) => void;
	onOpenWorkspaceChatroom: (workspace: WorkspaceSummary) => void;
	attentionItems?: readonly AttentionItem[];
	lostAttention?: readonly LostAttentionItem[];
	/** The live feed itself, for the counts of the Bots. */
	attention?: BotAttentionFeed;
	attentionLink?: AgentRailProps["attentionLink"];
	onResolveAttention?: (itemId: string, req: AttentionResolveRequest) => unknown;
	onForgetAttention?: (itemId: string) => void;
	onAckAttention?: (attentionSeq: number) => unknown;
	onOpenAttentionDocument?: (docId: string) => void;
	onOpenAttentionBot?: (botId: string) => void;
	onOpenAttentionConversation?: (convId: string) => void;
	logicalProjects?: readonly LogicalProject[];
	onOpenProjectManager?: () => void;
}

/** What the sidebar lists in each place and studio mode; the frame draws the column around it. */
export function WorkspaceSidebar(props: WorkspaceSidebarProps) {
	const shell = useWorkspaceShell();
	const { layout, domain, pikaSection, busy } = useWorkspaceShellSelector(useShallow(selectWorkspaceSidebar));
	const closePhoneSidebar = () => {
		if (shell.getState().phoneSheet === "sidebar") shell.setPhoneSheet(null);
	};
	const thenClose =
		<T extends unknown[], R>(fn: (...args: T) => R) =>
		(...args: T): R => {
			const result = fn(...args);
			closePhoneSidebar();
			return result;
		};

	const telemetrySource = useMemo(
		() =>
			props.client
				? {
						get: (node: string, agentId: string) => props.client!.getAgentTelemetry(node, agentId),
						subscribe: (node: string, agentId: string, listener: () => void) =>
							props.client!.subscribeAgentTelemetry(node, agentId, listener),
					}
				: undefined,
		[props.client],
	);
	const hasNode = Boolean(props.nodeId);
	const isCodeSidebar = domain === "agents" && hasNode && (layout.majorMode === "code" || layout.majorMode === "writing");
	const isBrowserSidebar = domain === "agents" && hasNode && layout.majorMode === "browser";
	const isDesktopSidebar = domain === "agents" && layout.majorMode === "desktop";
	const isAgentSidebar = domain === "agents" && !isCodeSidebar && !isBrowserSidebar && !isDesktopSidebar;

	return (
		<section
			className="flex min-h-0 flex-1 flex-col"
			aria-label={
				domain === "pika"
					? "Pika Archive"
					: domain === "conversations"
						? "Conversations"
						: domain === "bots"
							? "Bots"
							: domain === "chatrooms"
								? "Chatrooms"
								: isCodeSidebar
									? "Files"
									: isBrowserSidebar
										? "Browser"
										: isDesktopSidebar
											? "Displays"
											: "Agents"
			}
			data-agent-list={isAgentSidebar ? "" : undefined}
			data-file-panel={isCodeSidebar ? "" : undefined}
		>
			{domain === "pika" ? (
				<PikaArchiveSidebar section={pikaSection} onSelectSection={thenClose(props.onSelectPikaSection)} />
			) : domain === "conversations" ? (
				<ConversationsSidebar
					cloudEnabled={props.cloudCtrl.enabled}
					cloudDrainMode={props.cloudCtrl.drainMode}
					cloudAcceptNew={props.cloudCtrl.acceptNew}
					conversations={props.cloudCtrl.conversations}
					loading={props.cloudCtrl.loadingList}
					listError={props.cloudCtrl.listError}
					onRetryList={() => void props.cloudCtrl.refreshList()}
					showArchived={props.cloudCtrl.showArchived}
					onToggleArchived={props.cloudCtrl.setShowArchived}
					hasMore={props.cloudCtrl.hasMoreConversations}
					loadingMore={props.cloudCtrl.loadingMoreConversations}
					onLoadMore={() => void props.cloudCtrl.loadMoreConversations()}
					hasVerifiedExport={props.cloudCtrl.hasVerifiedExport}
					verifiedExports={props.cloudCtrl.verifiedExports}
					{...(props.cloudCtrl.selectedId ? { selectedId: props.cloudCtrl.selectedId } : {})}
					isDraft={props.cloudCtrl.draftMode}
					onSelect={thenClose(props.cloudCtrl.selectConversation)}
					onNewConversation={thenClose(props.cloudCtrl.startNewDraft)}
					onTogglePin={(conv) => void props.cloudCtrl.patchConversation(conv.id, { pinned: !conv.pinned }, { allowNonSelected: true })}
					onArchive={(conv) => void props.cloudCtrl.patchConversation(conv.id, { archived: true }, { allowNonSelected: true })}
					onUnarchive={(conv) => void props.cloudCtrl.patchConversation(conv.id, { archived: false }, { allowNonSelected: true })}
					onDelete={(conv) => void props.cloudCtrl.deleteConversation(conv, { allowNonSelected: true })}
					onRepairArchive={(conv) => void props.cloudCtrl.repairArchive(conv.id, { allowNonSelected: true })}
					onExport={(conv) => void props.cloudCtrl.exportConversation(conv.id, { allowNonSelected: true })}
					commands={shell.commands}
				/>
			) : domain === "bots" ? (
				<BotsSidebar
					bots={props.botsCtrl.bots}
					nodes={props.snapshot.nodes}
					{...(props.logicalProjects !== undefined ? { projects: props.logicalProjects } : {})}
					{...(props.botsCtrl.selectedBotId ? { selectedBotId: props.botsCtrl.selectedBotId } : {})}
					loading={props.botsCtrl.loadingList}
					cloudUnavailable={Boolean(props.botsCtrl.cloudUnavailable)}
					{...(props.botsCtrl.cloudUnavailableMessage ? { cloudUnavailableMessage: props.botsCtrl.cloudUnavailableMessage } : {})}
					{...(props.attention ? { attention: props.attention } : {})}
					conversations={props.botsCtrl.conversations}
					homeConversationIds={props.botsCtrl.homeConversationIds}
					{...(props.botsCtrl.selectedConversationId ? { selectedConversationId: props.botsCtrl.selectedConversationId } : {})}
					draftIntent={props.botsCtrl.draftIntent}
					expandedBots={layout.expandedBots}
					onExpandedBotsChange={(expandedBots) => shell.setLayout({ expandedBots })}
					telemetrySource={telemetrySource}
					onSelectBot={thenClose(props.botsCtrl.setSelectedBotId)}
					onOpenHomeChat={thenClose(props.botsCtrl.openHomeChat)}
					onSelectConversation={thenClose(props.botsCtrl.selectConversation)}
					onOpenAgent={thenClose(props.onOpenBotAgent)}
					onOpenSwitcher={thenClose(props.botsCtrl.openSwitcher)}
					onCreateBot={thenClose(props.botsCtrl.handleCreateBot)}
					commands={shell.commands}
				/>
			) : domain === "chatrooms" ? (
				<ChatroomsWorkbenchSidebar ctrl={props.chatroomsCtrl} commands={shell.commands} onNavigate={closePhoneSidebar} />
			) : isCodeSidebar ? (
				<CodeSidebar
					sidebar={layout.sidebar}
					onSidebar={(sidebar) => shell.setLayout({ sidebar })}
					ready={props.ready}
					readyFiles={props.readyFiles}
					editors={props.editors}
					root={props.root}
					roots={props.roots}
					home={props.home}
					changesView={props.changesView}
					activeId={props.activeId}
					activePath={
						props.workspace && activeTab(props.workspace)?.kind === "file" ? (activeTab(props.workspace) as FileTabSpec).path : undefined
					}
					hidden={layout.hidden}
					onHidden={(hidden) => shell.setLayout({ hidden })}
					onRoot={props.onRoot}
					onOpenChange={thenClose(props.onOpenChange)}
					onRefreshChanges={props.onRefreshChanges}
					onOpenFile={thenClose(props.onOpenFile)}
					onOpenSearchMatch={thenClose(props.onOpenSearchMatch)}
					{...(props.onAddToChat ? { onAddToChat: props.onAddToChat } : {})}
				/>
			) : isBrowserSidebar ? (
				<BrowserModeSidebar
					activeUrl={props.surfaces.browserLiveState.url}
					activeTitle={props.surfaces.browserLiveState.title}
					recentPages={props.surfaces.browserRecentPages}
					pinnedElements={props.surfaces.browserPinnedElements}
					consoleErrors={props.surfaces.browserConsoleErrors}
					onNavigate={thenClose((url) => props.surfaces.browserControllerRef.current?.navigate("goto", url))}
					onSelectPin={thenClose(props.surfaces.handleSelectBrowserPin)}
					onRemovePin={props.surfaces.handleRemoveBrowserPin}
					onAskError={thenClose(props.surfaces.handleBrowserAskError)}
				/>
			) : isDesktopSidebar ? (
				<DesktopModeSidebar
					nodes={props.desktopSidebarNodes}
					{...(props.surfaces.activeDesktopNodeId ? { activeNodeId: props.surfaces.activeDesktopNodeId } : {})}
					onSelectNode={thenClose(props.onSelectDesktopNode)}
					displays={DEFAULT_DESKTOP_DISPLAYS}
					activeDisplayId={props.surfaces.desktopDisplayId}
					onSelectDisplay={props.surfaces.setDesktopDisplayId}
					leaseMode={props.surfaces.desktopLiveState.desktopMode}
					{...(props.surfaces.desktopLiveState.leaseHolder ? { leaseHolder: props.surfaces.desktopLiveState.leaseHolder } : {})}
					snapshots={props.surfaces.desktopSnapshots}
					onSelectSnapshot={thenClose(props.surfaces.handleSelectDesktopSnapshot)}
					onRemoveSnapshot={props.surfaces.handleRemoveDesktopSnapshot}
				/>
			) : (
				<AgentRail
					nodes={props.snapshot.nodes}
					agents={props.agentMap}
					inbox={props.inbox}
					{...(props.selectedKey ? { selected: props.selectedKey } : {})}
					{...(props.nodeId ? { currentNode: props.nodeId } : {})}
					{...(props.place ? { currentPlace: props.place } : {})}
					railNodeOf={(node) => props.railNodes.get(node)}
					homeOf={props.homeOf}
					onHover={props.onHoverInbox}
					onAgent={thenClose(props.onSelectAgent)}
					onNode={thenClose(props.onSelectNode)}
					onPlace={thenClose(props.onSelectPlace)}
					canClosePane={(key) => props.terminalCtrl.paneTabOf(key) !== undefined}
					onClosePane={props.onClosePane}
					onKill={props.onKillAgentOrTerminal}
					{...(() => {
						const targetNode =
							props.ready && props.canAgent
								? props.ready
								: props.snapshot.nodes.find((v) => v.link.kind === "ready" && props.terminalCtrl.ops.can(v.info.id, "agent"));
						const targetPlace = targetNode?.info.id === props.ready?.info.id ? props.place : undefined;
						return targetNode
							? { onNewThread: thenClose(() => props.agentCtrl.openDraftThread(targetNode.info.id, targetPlace)), canNewThread: !busy }
							: { canNewThread: false };
					})()}
					onAddNode={thenClose(() => shell.setAddNodeOpen(true))}
					onManageNodes={thenClose(() => shell.openClientSettings("nodes"))}
					workspaces={props.serverWorkspaces.workspaces}
					bots={props.botsCtrl.bots}
					agentWorkspaceOverrides={props.serverWorkspaces.agentWorkspaceOverrides}
					onCreateWorkspace={thenClose(() => shell.setCreatingWorkspace(true))}
					onRenameWorkspace={(ws) => shell.setRenamingWorkspace(ws)}
					onDeleteWorkspace={(ws) => shell.setDeletingWorkspace(ws)}
					onOpenWorkspaceChatroom={thenClose(props.onOpenWorkspaceChatroom)}
					onAssignAgentWorkspace={(targetNodeId, agentId, wid) =>
						void props.serverWorkspaces.handleAssignAgentWorkspace(targetNodeId, agentId, wid)
					}
					onOpenChanges={(targetNode, targetPlace) => {
						closePhoneSidebar();
						props.onSelectPlace(targetNode, targetPlace);
						shell.setLayout({ domain: "agents", majorMode: "code", railOpen: true, sidebar: "changes" });
					}}
					{...(props.onOpenAgentChanges ? { onOpenAgentChanges: thenClose(props.onOpenAgentChanges) } : {})}
					{...(props.diffStatForAgent ? { diffStatOf: props.diffStatForAgent } : {})}
					{...(props.needsOpenSignal !== undefined ? { needsOpenSignal: props.needsOpenSignal } : {})}
					{...(props.needsOpenHandledSignal !== undefined ? { needsOpenHandledSignal: props.needsOpenHandledSignal } : {})}
					{...(props.onNeedsOpenSignalHandled ? { onNeedsOpenSignalHandled: props.onNeedsOpenSignalHandled } : {})}
					telemetrySource={telemetrySource}
					{...(props.attentionItems ? { attentionItems: props.attentionItems } : {})}
					{...(props.lostAttention ? { lostAttention: props.lostAttention } : {})}
					attentionLink={props.attentionLink}
					{...(props.onResolveAttention ? { onResolveAttention: props.onResolveAttention } : {})}
					{...(props.onForgetAttention ? { onForgetAttention: props.onForgetAttention } : {})}
					{...(props.onAckAttention ? { onAckAttention: props.onAckAttention } : {})}
					{...(props.onOpenAttentionDocument ? { onOpenAttentionDocument: thenClose(props.onOpenAttentionDocument) } : {})}
					{...(props.onOpenAttentionBot ? { onOpenAttentionBot: thenClose(props.onOpenAttentionBot) } : {})}
					{...(props.onOpenAttentionConversation ? { onOpenAttentionConversation: thenClose(props.onOpenAttentionConversation) } : {})}
					{...(props.onOpenProjectManager ? { onOpenProjectManager: thenClose(props.onOpenProjectManager) } : {})}
					ops={props.terminalCtrl.ops}
					commands={shell.commands}
				/>
			)}
		</section>
	);
}

/** Mode-native Left Sidebar for Code / Writing modes: Cursor-style single-row icon switcher (Files, Search, Changes). */
export function CodeSidebar({
	sidebar,
	onSidebar,
	ready,
	readyFiles,
	editors,
	root,
	roots,
	home,
	changesView,
	activeId,
	activePath,
	hidden,
	onHidden,
	onRoot,
	onOpenChange,
	onRefreshChanges,
	onOpenFile,
	onOpenSearchMatch,
	onAddToChat,
}: {
	sidebar: "files" | "search" | "changes";
	onSidebar: (next: "files" | "search" | "changes") => void;
	ready?: NodeView;
	readyFiles: ReturnType<NodesClient["files"]> | undefined;
	editors?: EditorStore;
	root: string;
	roots: readonly { path: string; label: string }[];
	home: string;
	changesView: ReturnType<typeof useChanges>;
	activeId?: string;
	activePath?: string;
	hidden: boolean;
	onHidden: (hidden: boolean) => void;
	onRoot: (root: string) => void;
	onOpenChange: (change: Change) => void;
	onRefreshChanges: () => void;
	onOpenFile: (path: string, how: "preview" | "open") => void;
	onOpenSearchMatch: (path: string, at: { line: number; column: number }, how: "preview" | "open") => void;
	onAddToChat?: (selection: CodeContextSelection) => void;
}) {
	const changeCount = changesView.status === "ready" ? changesView.count : 0;
	const tabBtn = (active: boolean) =>
		cn(
			"inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-sm transition-colors duration-[120ms] outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph",
			active ? "bg-hover text-ink" : "text-muted hover:bg-hover hover:text-ink",
		);

	return (
		<>
			<div className="flex shrink-0 items-center gap-1 px-2 pb-2" data-rail-header="">
				<div className="flex items-center gap-0.5" role="toolbar" aria-label="Explorer views">
					<IconButton
						type="button"
						label="Files"
						aria-pressed={sidebar === "files"}
						data-active={sidebar === "files" ? "true" : undefined}
						data-activity="files"
						onClick={() => onSidebar("files")}
						{...tip("Files")}
						className={cn(tabBtn(sidebar === "files"), "w-7")}
					>
						<Files {...uiIcon(16)} />
					</IconButton>
					<IconButton
						type="button"
						label="Search"
						aria-pressed={sidebar === "search"}
						data-active={sidebar === "search" ? "true" : undefined}
						data-activity="search"
						onClick={() => onSidebar("search")}
						{...tip("Search", "search.files")}
						className={cn(tabBtn(sidebar === "search"), "w-7")}
					>
						<Search {...uiIcon(16)} />
					</IconButton>
					<IconButton
						type="button"
						label={changeCount > 0 ? `Changes (${changeCount})` : "Changes"}
						aria-pressed={sidebar === "changes"}
						data-active={sidebar === "changes" ? "true" : undefined}
						data-activity="changes"
						onClick={() => onSidebar("changes")}
						{...tip("Changes")}
						className={cn(tabBtn(sidebar === "changes"), changeCount > 0 ? "w-auto px-1.5" : "w-7")}
					>
						<GitBranch {...uiIcon(16)} />
						{changeCount > 0 && (
							<span className="rounded-xs bg-accent-soft px-1 text-meta font-medium text-accent tnum">
								{changeCount.toLocaleString("en")}
							</span>
						)}
					</IconButton>
				</div>
			</div>
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden border-t border-line ws-card">
				{ready && editors ? (
					sidebar === "search" ? (
						<SearchPanel
							nodeView={ready}
							files={readyFiles || undefined}
							editors={editors}
							root={root}
							onOpenMatch={onOpenSearchMatch}
							{...(onAddToChat ? { onAddToChat } : {})}
							onRefreshChanges={onRefreshChanges}
						/>
					) : sidebar === "changes" ? (
						<ChangesPanel
							connected={Boolean(readyFiles)}
							root={root}
							view={changesView}
							home={home}
							{...(activeId ? { activeKey: activeId } : {})}
							onOpen={onOpenChange}
							onRefresh={onRefreshChanges}
						/>
					) : (
						<Explorer
							files={readyFiles || undefined}
							home={home}
							root={root}
							roots={roots}
							onRoot={onRoot}
							hidden={hidden}
							onHidden={onHidden}
							{...(activePath ? { activePath } : {})}
							onOpenFile={onOpenFile}
							{...(onAddToChat ? { onAddToChat: (path: string) => onAddToChat({ path }) } : {})}
						/>
					)
				) : (
					<p className="px-3 py-4 text-talk text-subtle">Connect a node to browse files.</p>
				)}
			</div>
		</>
	);
}

function Fingerprint({ label, value, attr }: { label: string; value: string; attr: string }) {
	return (
		<div className="mt-2" {...{ [`data-${attr}`]: value }}>
			<div className="text-meta text-muted">{label}</div>
			<div className="font-mono text-ui select-all">{displayFingerprint(value)}</div>
		</div>
	);
}

function CommandLine({ command }: { command: string }) {
	const { copied, copy } = useCopyFeedback();
	return (
		<div className="mt-2 flex items-stretch rounded-sm border border-line bg-code" data-enrol-command={command}>
			<code className="min-w-0 flex-1 overflow-x-auto px-3 py-2 font-mono text-ui whitespace-nowrap select-all">{command}</code>
			<Pressable
				type="button"
				className="shrink-0 border-l border-line px-3 text-ui text-muted hover:text-ink"
				onClick={() => void copy(command)}
			>
				{copied ? "Copied" : "Copy"}
			</Pressable>
		</div>
	);
}

function Panel({ children }: { children: ReactNode }) {
	return <div className="w-full max-w-[640px] overflow-y-auto px-8 pt-8 pb-10 text-ui max-sm:px-4">{children}</div>;
}

/** A node that is not ready: pairing, confirming its key, a changed key, or why its channel is closed. */
export function NodeGate({ client, view, fingerprint }: { client: NodesClient; view: NodeView; fingerprint?: string }) {
	const navigate = useNavigate();
	const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot);
	const [busy, setBusy] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [pastedLink, setPastedLink] = useState<ParsedPairLink | null>(null);
	const name = view.info.name;
	const link = view.link;

	useEffect(() => {
		setPastedLink(null);
	}, [view.info.id]);

	const handlePastedLink = (parsed: ParsedPairLink) => {
		if (parsed.nodeId !== view.info.id) {
			setMemoryPendingPair(parsed);
			navigate(`/pair/${encodeURIComponent(parsed.nodeId)}`);
		}
		setPastedLink(parsed);
	};

	const run = async (action: () => Promise<void>) => {
		setBusy(true);
		setActionError(null);
		try {
			await action();
		} catch (error) {
			setActionError(errorMessage(error));
		} finally {
			setBusy(false);
		}
	};

	if (pastedLink) {
		const targetView = pastedLink.nodeId === view.info.id ? view : snapshot.nodes.find((item) => item.info.id === pastedLink.nodeId);
		return (
			<Panel>
				<PairFlow
					key={`${pastedLink.nodeId}:${pastedLink.pid}`}
					client={client}
					parsed={pastedLink}
					{...(targetView ? { view: targetView } : {})}
					onCancel={() => {
						client.cancelPairConnect(pastedLink.nodeId);
						setPastedLink(null);
					}}
					onConnected={() => setPastedLink(null)}
				/>
			</Panel>
		);
	}

	if (link.kind === "closed" && link.code === "node_key_changed") {
		return (
			<Panel>
				<Callout tone="red" title={`${name}'s key changed`}>
					<p>
						The node answered with a different key than the one this browser pinned, so the channel was closed before anything was sent. If
						you reinstalled pika-node or reset its identity on {name}, forget the pin and pair again. Otherwise, something between you and
						the node may be impersonating it.
					</p>
					{link.pinnedFingerprint && <Fingerprint label="Pinned key" value={link.pinnedFingerprint} attr="pinned-fingerprint" />}
					{link.nodeFingerprint && <Fingerprint label="Key it presented" value={link.nodeFingerprint} attr="presented-fingerprint" />}
					<Button
						type="button"
						variant="secondary"
						className="mt-4"
						disabled={busy}
						onClick={() => void run(() => client.forgetPin(view.info.id))}
					>
						Forget the pin
					</Button>
				</Callout>
			</Panel>
		);
	}

	if (link.kind === "closed" && isPairErrorCode(link.code)) {
		return (
			<Panel>
				<PairErrorView
					code={link.code}
					machineName={name}
					onBack={() => client.cancelPairConnect(view.info.id)}
					onPairWithFingerprint={() => client.pair(view.info.id)}
				/>
			</Panel>
		);
	}

	if (link.kind === "awaiting_approval") {
		return (
			<Panel>
				<PairAwaitingBanner
					pid={link.pid}
					checkCode={link.checkCode}
					expiresMono={link.expiresMono}
					onCancel={() => client.cancelPairConnect(view.info.id)}
				/>
			</Panel>
		);
	}

	if (link.kind === "enrol" && fingerprint && view.legacyEnrolRequested) {
		return (
			<Panel>
				<h2 className="text-heading font-semibold text-ink">Allow this browser on {name}</h2>
				<p className="mt-2 text-muted">
					{name} does not know this browser's key yet. On {name}, run:
				</p>
				<CommandLine command={enrolCommand(link.clientFingerprint)} />
				<p className="mt-4 text-muted">It prints this browser's fingerprint and the node's. Check both against these:</p>
				<Fingerprint label="This browser" value={link.clientFingerprint} attr="enrol-client" />
				<Fingerprint label={name} value={link.nodeFingerprint} attr="enrol-node" />
				<p className="mt-4 text-muted">The request expires 10 minutes after this attempt.</p>
				<Button type="button" variant="default" className="mt-4" onClick={() => client.pair(view.info.id)} data-enrol-done="">
					I ran it
				</Button>
			</Panel>
		);
	}

	if (link.kind === "confirm") {
		return (
			<Panel>
				<h2 className="text-heading font-semibold text-ink">Confirm {name}'s key</h2>
				<p className="mt-2 text-muted">
					{name} allows this browser. Before anything is sent to it, confirm that this is the node fingerprint{" "}
					<code className="code-chip">pika-node clients add</code> printed (or <code className="code-chip">pika-node fingerprint</code>{" "}
					prints on {name}):
				</p>
				<Fingerprint label={name} value={link.nodeFingerprint} attr="confirm-node" />
				<div className="mt-5 flex gap-2">
					<Button
						type="button"
						variant="default"
						disabled={busy}
						onClick={() => void run(() => client.confirmPin(view.info.id))}
						data-confirm-pin=""
					>
						It matches, pin it
					</Button>
					<Button type="button" variant="secondary" disabled={busy} onClick={() => client.rejectPin(view.info.id)}>
						It doesn't match
					</Button>
				</div>
				{actionError && <p className="mt-3 text-red">{actionError}</p>}
			</Panel>
		);
	}

	const showUnpairedPairV2 =
		view.info.online &&
		((!view.pin && (link.kind === "idle" || link.kind === "closed")) ||
			(link.kind === "enrol" && !view.legacyEnrolRequested) ||
			(Boolean(view.pin) && link.kind === "idle"));

	return (
		<Panel>
			{!showUnpairedPairV2 && <h2 className="text-heading font-semibold text-ink">{name}</h2>}
			<NodeLinkState view={view} client={client} onPastedLink={handlePastedLink} />
		</Panel>
	);
}

function PairAwaitingBanner({
	pid,
	checkCode,
	expiresMono,
	onCancel,
}: {
	pid: string;
	checkCode: string;
	expiresMono: number;
	onCancel: () => void;
}) {
	const [monoNow, setMonoNow] = useState(() => performance.now());
	useEffect(() => {
		setMonoNow(performance.now());
		const timer = setInterval(() => setMonoNow(performance.now()), 1_000);
		const exactEnd = setTimeout(() => setMonoNow(performance.now()), Math.max(0, expiresMono - performance.now()) + 20);
		return () => {
			clearInterval(timer);
			clearTimeout(exactEnd);
		};
	}, [expiresMono]);
	if (monoNow >= expiresMono) {
		return (
			<div data-pair-ended={pid}>
				<h2 className="text-heading font-semibold text-ink">This request has ended.</h2>
				<div className="mt-4">
					<Callout tone="red" icon="clock">
						<p className="text-ui text-red">This request has ended. Make a fresh invite before trying again.</p>
					</Callout>
				</div>
				<div className="mt-5">
					<Button type="button" variant="outline" onClick={onCancel} data-pair-cancel="">
						Back
					</Button>
				</div>
			</div>
		);
	}
	const countdown = formatMonoCountdown(expiresMono, monoNow);
	return (
		<div data-pair-waiting={pid}>
			<div className="inline-flex items-center gap-1.5 rounded-full bg-yellow-soft px-2.5 py-1 text-meta font-medium text-yellow">
				<span className="size-1.5 rounded-full bg-yellow-glyph" aria-hidden="true" />
				<span>Waiting for approval</span>
			</div>
			<h2 className="mt-3 text-heading font-semibold text-ink">Allow on your other browser</h2>
			<p className="mt-2 text-ui text-muted">
				Check that this 4-digit code matches what appears on your other device before pressing Allow.
			</p>
			<div className="mt-5 rounded-md bg-soft px-6 py-5 text-center">
				<div className="text-meta text-muted">Check code</div>
				<div className="mt-1.5 font-mono text-title font-semibold text-ink tnum" data-pair-check-code={checkCode}>
					{checkCode}
				</div>
			</div>
			<div className="mt-4 flex items-center justify-center gap-1.5 text-meta text-muted tnum">
				<Icon name="clock" size={14} />
				<span>Expires in {countdown}</span>
			</div>
			<div className="mt-5 flex justify-center">
				<Button type="button" variant="outline" onClick={onCancel} data-pair-cancel="">
					Cancel
				</Button>
			</div>
		</div>
	);
}

export function NodeLinkState({
	view,
	client,
	onPastedLink,
}: {
	view: NodeView;
	client: NodesClient;
	onPastedLink?: (parsed: ParsedPairLink) => void;
}) {
	const desktop = useDesktop();
	const health = useHealth();
	const [localStatus, setLocalStatus] = useState<(DesktopLocalNodeStatus & { matchesLocal: boolean; error?: string }) | null>(null);
	const [startingLocal, setStartingLocal] = useState(false);
	const [pasteOpen, setPasteOpen] = useState(false);
	const [pasteValue, setPasteValue] = useState("");
	const [pasteError, setPasteError] = useState<string | null>(null);

	useEffect(() => {
		setPasteOpen(false);
		setPasteValue("");
		setPasteError(null);
	}, [view.info.id]);

	useEffect(() => {
		const localNode = desktop.bridge?.localNode;
		if (view.info.online || !localNode) {
			setLocalStatus(null);
			return;
		}
		let cancelled = false;
		const refresh = () => {
			void localNode
				.getStatus()
				.then((status) => {
					if (cancelled) return;
					const matchesLocal = Boolean(
						status.nodeRegistered && (!status.nodePublicKey || !view.info.publicKey || status.nodePublicKey === view.info.publicKey),
					);
					setLocalStatus({
						...status,
						matchesLocal,
						running: Boolean(status.running),
						...(status.startError ? { error: status.startError } : {}),
					});
				})
				.catch(() => {});
		};
		refresh();
		const timer = setInterval(refresh, 3_000);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [desktop.bridge, view.info.online, view.info.publicKey]);

	const handleStartLocalNode = async () => {
		const startFn = desktop.bridge?.localNode?.start;
		if (!startFn || startingLocal) return;
		setStartingLocal(true);
		try {
			const res = await startFn();
			setLocalStatus((prev) => ({
				...prev,
				...res.status,
				matchesLocal: prev?.matchesLocal ?? true,
				running: Boolean(res.status?.running ?? res.ok),
				...(res.error ? { error: res.error } : res.status?.startError ? { error: res.status.startError } : {}),
			}));
		} catch (error) {
			setLocalStatus((prev) => ({
				...prev,
				matchesLocal: prev?.matchesLocal ?? true,
				running: false,
				error: errorMessage(error),
			}));
		} finally {
			setStartingLocal(false);
		}
	};

	const link = view.link;
	const id = view.info.id;
	if (!view.info.online) {
		const showLocalControls = Boolean(localStatus?.matchesLocal && desktop.bridge?.localNode?.start);
		const linkIssue = showLocalControls
			? describeLocalNodeLinkIssue(localStatus, {
					...(health.data?.version ? { serverVersion: health.data.version } : {}),
					...(desktop.config?.origin ? { currentOrigin: desktop.config.origin, currentBasePath: desktop.config.basePath } : {}),
				})
			: null;
		return (
			<>
				<p className="mt-2 text-muted">This node is offline. It connects again when pika-node reaches the server.</p>
				{showLocalControls && localStatus?.error && (
					<div className="mt-3">
						<Callout tone="yellow" title="Local pika-node did not start">
							{localStatus.error}
						</Callout>
					</div>
				)}
				{showLocalControls && !localStatus?.error && linkIssue && (
					<div className="mt-3" data-local-node-link-issue="">
						<Callout tone={linkIssue.tone} title={linkIssue.title}>
							{linkIssue.detail}
						</Callout>
					</div>
				)}
				{showLocalControls && (
					<div className="mt-4 flex flex-wrap items-center gap-3">
						<Button
							type="button"
							variant="default"
							disabled={startingLocal}
							onClick={() => void handleStartLocalNode()}
							data-start-local-node=""
						>
							{startingLocal ? "Starting local node…" : localStatus?.running ? "Restart local node" : "Start local node"}
						</Button>
						{localStatus?.running && !startingLocal && (
							<span className="text-meta text-muted" role="status" data-local-node-status-text="">
								{localStatus.linkError
									? `Local daemon${localStatus.daemonVersion ? ` v${localStatus.daemonVersion}` : ""} running · ${localStatus.linkError}`
									: `Local daemon${localStatus.daemonVersion ? ` v${localStatus.daemonVersion}` : ""} running; waiting for server connection…`}
							</span>
						)}
					</div>
				)}
			</>
		);
	}
	if (link.kind === "opening" || link.kind === "handshaking")
		return (
			<p className="mt-2 text-muted" role="status">
				Connecting…
			</p>
		);
	if (
		(!view.pin && (link.kind === "idle" || link.kind === "closed")) ||
		(link.kind === "enrol" && !view.legacyEnrolRequested) ||
		(Boolean(view.pin) && link.kind === "idle")
	) {
		const submitPasted = () => {
			const parsed = parsePairLink(pasteValue, id);
			if (!parsed) {
				setPasteError("Paste a full pair link or <nodeId>#<token> code.");
				return;
			}
			setPasteError(null);
			onPastedLink?.(parsed);
		};

		return (
			<div data-unpaired-node-gate={id}>
				{link.kind === "closed" && link.code === "fingerprint_mismatch" && (
					<div className="mb-4">
						<Callout tone="red" title="Not pinned">
							The fingerprints did not match, so this browser pinned nothing and sent nothing. Check that you ran the command on the right
							machine.
						</Callout>
					</div>
				)}

				<h2 className="text-heading font-semibold text-ink">Connect this browser to {view.info.name}</h2>
				<p className="mt-2 text-ui text-muted">
					Run this command in a terminal on {view.info.name}. It opens a one-time link that connects this browser — no codes to compare by
					eye.
				</p>

				<div className="mt-4">
					<PairCommandBox />
				</div>

				<p className="mt-2.5 flex items-center gap-1.5 text-meta text-muted">
					<Icon name="clock" size={14} className="shrink-0" />
					<span>Each link works once and expires after 5 minutes.</span>
				</p>

				<div className="mt-6 border-t border-line pt-5">
					<div className="flex flex-wrap items-center justify-between gap-3">
						<div className="min-w-0">
							<div className="text-ui font-medium text-ink">Already have a link or code?</div>
							<div className="mt-0.5 text-meta text-muted">Useful if {view.info.name} uses a different address than this tab.</div>
						</div>
						<Button
							type="button"
							variant="outline"
							onClick={() => {
								setPasteOpen((prev) => !prev);
								setPasteError(null);
							}}
							data-paste-pair-link-toggle=""
						>
							<Icon name="link" size={14} />
							<span>Paste link</span>
						</Button>
					</div>

					{pasteOpen && (
						<form
							className="mt-3 space-y-2"
							onSubmit={(event) => {
								event.preventDefault();
								submitPasted();
							}}
							data-paste-pair-link-form=""
						>
							<div className="flex items-center gap-2 max-sm:flex-col max-sm:items-stretch">
								<Input
									mono
									value={pasteValue}
									onChange={(event) => {
										setPasteValue(event.target.value);
										setPasteError(null);
									}}
									placeholder={`https://…/pair/${id}#…`}
									aria-label="Paste pair link"
									spellCheck={false}
									autoComplete="off"
									className="flex-1 text-meta"
									data-paste-pair-link-input=""
								/>
								<Button type="submit" data-paste-pair-link-submit="">
									Continue
								</Button>
							</div>
							{pasteError && (
								<p role="alert" className="text-meta text-red">
									{pasteError}
								</p>
							)}
						</form>
					)}
				</div>

				<p className="mt-6 text-meta text-muted">
					Using an older pika-node?{" "}
					<Pressable type="button" onClick={() => client.pair(id)} className="font-medium text-blue hover:underline" data-pair-node="">
						Pair with fingerprint instead
					</Pressable>
				</p>
			</div>
		);
	}
	const code = link.kind === "closed" || link.kind === "refused" ? link.code : undefined;
	const reason: Record<string, string> = {
		client_removed: "This browser's key was removed from the node's allowlist.",
		client_not_allowed: "The node does not allow this browser's key.",
		handshake_failed: "The handshake failed.",
		handshake_timeout: "The node did not finish the handshake in time.",
		unsupported_version: "The node speaks another protocol version; update pika-node.",
		too_many_channels: "Too many channels are open to this node or from this browser.",
	};
	return (
		<>
			{code && (
				<div className="mt-3">
					<Callout tone="red" title="The channel closed">
						{reason[code] ?? `Closed with ${code}.`}
						{view.error && <div className="mt-1">{view.error}</div>}
					</Callout>
				</div>
			)}
			<Button type="button" variant="secondary" className="mt-4" onClick={() => client.retry(id)}>
				Try again
			</Button>
		</>
	);
}

// Re-export type convenience for callers
export type { TerminalInfo };
