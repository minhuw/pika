import { Files, GitBranch, Search } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { CloudConversationsController } from "../../cloud/useCloudConversations";
import { UI_ICON_STROKE } from "../../components/icons";
import { BUTTON, Callout, cx } from "../../components/ui";
import { useCopyFeedback } from "../../lib/clipboard";
import { type DesktopLocalNodeStatus, describeLocalNodeLinkIssue, useDesktop } from "../../lib/desktop";
import { useHealth } from "../../lib/relay";
import type { WorkspaceSummary } from "../../lib/types";
import type { Change } from "../../nodes/changes";
import { SidebarGlyph } from "../../nodes/chrome/Chrome";
import { type PikaArchiveSection, PikaArchiveSidebar } from "../../nodes/chrome/PikaArchiveView";
import { tip } from "../../nodes/chrome/Tooltips";
import type { NodesClient, NodesSnapshot, NodeView } from "../../nodes/client";
import { displayFingerprint, type TerminalInfo } from "../../nodes/contract";
import type { EditorStore } from "../../nodes/editor";
import { ChangesPanel, Explorer, type useChanges } from "../../nodes/FilePanel";
import { LAYOUT_BOUNDS } from "../../nodes/layout";
import { Splitter } from "../../nodes/Splitter";
import { AgentRail, type RailAgent, type useInbox } from "../../nodes/workspace/AgentRail";
import { BotsSidebar } from "../../nodes/workspace/BotsView";
import { BrowserModeSidebar } from "../../nodes/workspace/BrowserModeSidebar";
import { ConversationsSidebar } from "../../nodes/workspace/ConversationsView";
import { DesktopModeSidebar, type DesktopSidebarNode } from "../../nodes/workspace/DesktopModeSidebar";
import { SearchPanel } from "../../nodes/workspace/SearchPanel";
import type { CodeContextSelection } from "../../nodes/workspace/surfaceContext";
import { activeTab, type FileTab as FileTabSpec, type Workspace } from "../../nodes/workspace/model";
import type { RailNode } from "../../nodes/workspace/places";
import { enrolCommand, errorMessage } from "./store";
import type { useAgentWorkspaceActions, useServerWorkspaces } from "./useAgentWorkspaceActions";
import type { BotsWorkspaceController } from "./useBotsWorkspace";
import { DEFAULT_DESKTOP_DISPLAYS, type useSurfaceModes } from "./useSurfaceModes";
import type { useTerminalPaneActions } from "./useTerminalPaneActions";
import { selectWorkspaceSidebar } from "./shellSelectors";
import { useWorkspaceShell, useWorkspaceShellSelector } from "./WorkspaceContext";
import { useShallow } from "zustand/react/shallow";

export interface WorkspaceSidebarProps {
	client: NodesClient | null;
	snapshot: NodesSnapshot;
	darwinDesktop: boolean;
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
	canAgent: boolean;
	agentCtrl: ReturnType<typeof useAgentWorkspaceActions>;
	surfaces: ReturnType<typeof useSurfaceModes>;
	terminalCtrl: ReturnType<typeof useTerminalPaneActions>;
	serverWorkspaces: ReturnType<typeof useServerWorkspaces>;
	botsCtrl: BotsWorkspaceController;
	cloudCtrl: CloudConversationsController;
	conversationRuntime: "cloud" | "node";
	onConversationRuntimeChange: (runtime: "cloud" | "node") => void;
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
}

/** Left sidebar router across all workspace domains and studio modes, paired with the resize splitter. */
export function WorkspaceSidebar(props: WorkspaceSidebarProps) {
	const shell = useWorkspaceShell();
	const { layout, domain, pikaSection, busy } = useWorkspaceShellSelector(useShallow(selectWorkspaceSidebar));

	const isCodeSidebar = domain === "agents" && (layout.majorMode === "code" || layout.majorMode === "writing");
	const isBrowserSidebar = domain === "agents" && layout.majorMode === "browser";
	const isDesktopSidebar = domain === "agents" && layout.majorMode === "desktop";
	const isAgentSidebar = domain === "agents" && layout.majorMode === "agent";
	const collapseSidebar = () => shell.setLayout({ railOpen: false });

	return (
		<>
			<aside
				className="flex min-w-[200px] shrink-0 flex-col bg-[var(--ws-shell,var(--color-sidebar))]"
				style={{ width: layout.rail }}
				aria-label={
					domain === "pika"
						? "Pika Archive"
						: domain === "conversations"
							? "Conversations"
							: domain === "bots"
								? "Bots"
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
					<PikaArchiveSidebar
						section={pikaSection}
						onSelectSection={props.onSelectPikaSection}
						darwinDesktop={props.darwinDesktop}
						onCollapse={collapseSidebar}
					/>
				) : domain === "conversations" ? (
					<ConversationsSidebar
						nodes={props.snapshot.nodes}
						{...(props.conversationRuntime === "node" && props.agentCtrl.activeConversation
							? { selectedKey: props.agentCtrl.activeConversation.key }
							: {})}
						isDraft={props.conversationRuntime === "node" && props.agentCtrl.conversationDraft}
						darwinDesktop={props.darwinDesktop}
						onSelect={(key) => {
							props.onConversationRuntimeChange("node");
							props.agentCtrl.setConversationDraft(false);
							props.agentCtrl.setSelectedConversationKey(key);
						}}
						onNewConversation={() => {
							props.onConversationRuntimeChange("node");
							props.agentCtrl.setConversationDraft(true);
						}}
						onPrefetchAgent={props.agentCtrl.handlePrefetchAgent}
						onTogglePin={props.agentCtrl.toggleConversationPin}
						onArchive={props.agentCtrl.archiveConversation}
						onDelete={props.agentCtrl.deleteConversation}
						onCollapse={collapseSidebar}
						commands={shell.commands}
						cloudEnabled={props.cloudCtrl.enabled}
						cloudDrainMode={props.cloudCtrl.drainMode}
						cloudAcceptNew={props.cloudCtrl.acceptNew}
						cloudConversations={props.cloudCtrl.conversations}
						cloudLoadingList={props.cloudCtrl.loadingList}
						cloudListError={props.cloudCtrl.listError}
						onRetryCloudList={() => void props.cloudCtrl.refreshList()}
						cloudShowArchived={props.cloudCtrl.showArchived}
						onToggleCloudArchived={props.cloudCtrl.setShowArchived}
						cloudHasMore={props.cloudCtrl.hasMoreConversations}
						cloudLoadingMore={props.cloudCtrl.loadingMoreConversations}
						onLoadMoreCloud={() => void props.cloudCtrl.loadMoreConversations()}
						hasVerifiedCloudExport={props.cloudCtrl.hasVerifiedExport}
						cloudVerifiedExports={props.cloudCtrl.verifiedExports}
						onVerifyCloudBackupFile={props.cloudCtrl.verifyLocalBackupFile}
						{...(props.conversationRuntime === "cloud" && props.cloudCtrl.selectedId
							? { selectedCloudId: props.cloudCtrl.selectedId }
							: {})}
						isCloudDraft={props.conversationRuntime === "cloud" && props.cloudCtrl.draftMode}
						onSelectCloud={(id) => {
							props.onConversationRuntimeChange("cloud");
							props.cloudCtrl.selectConversation(id);
						}}
						onNewCloudConversation={() => {
							props.onConversationRuntimeChange("cloud");
							props.cloudCtrl.startNewDraft();
						}}
						onToggleCloudPin={(conv) =>
							void props.cloudCtrl.patchConversation(conv.id, { pinned: !conv.pinned }, { allowNonSelected: true })
						}
						onArchiveCloud={(conv) =>
							void props.cloudCtrl.patchConversation(conv.id, { archived: true }, { allowNonSelected: true })
						}
						onUnarchiveCloud={(conv) =>
							void props.cloudCtrl.patchConversation(conv.id, { archived: false }, { allowNonSelected: true })
						}
						onDeleteCloud={(conv, opts) =>
							void props.cloudCtrl.deleteConversation(conv, { ...opts, allowNonSelected: true })
						}
						onRepairCloudArchive={(conv) =>
							void props.cloudCtrl.repairArchive(conv.id, { allowNonSelected: true })
						}
						onExportCloud={(conv) =>
							void props.cloudCtrl.exportConversation(conv.id, { allowNonSelected: true })
						}
					/>
				) : domain === "bots" ? (
					<BotsSidebar
						bots={props.botsCtrl.bots}
						nodes={props.snapshot.nodes}
						{...(props.botsCtrl.selectedBotId ? { selectedBotId: props.botsCtrl.selectedBotId } : {})}
						loading={props.botsCtrl.loadingList}
						darwinDesktop={props.darwinDesktop}
						onSelectBot={props.botsCtrl.setSelectedBotId}
						onCreateBot={props.botsCtrl.handleCreateBot}
						onCollapse={collapseSidebar}
						commands={shell.commands}
					/>
				) : isCodeSidebar ? (
					<CodeSidebar
						sidebar={layout.sidebar}
						onSidebar={(sidebar) => shell.setLayout({ sidebar })}
						onCollapse={collapseSidebar}
						darwinDesktop={props.darwinDesktop}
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
						onOpenChange={props.onOpenChange}
						onRefreshChanges={props.onRefreshChanges}
						onOpenFile={props.onOpenFile}
						onOpenSearchMatch={props.onOpenSearchMatch}
						{...(props.onAddToChat ? { onAddToChat: props.onAddToChat } : {})}
					/>
				) : isBrowserSidebar ? (
					<BrowserModeSidebar
						activeUrl={props.surfaces.browserLiveState.url}
						activeTitle={props.surfaces.browserLiveState.title}
						recentPages={props.surfaces.browserRecentPages}
						pinnedElements={props.surfaces.browserPinnedElements}
						consoleErrors={props.surfaces.browserConsoleErrors}
						onNavigate={(url) => props.surfaces.browserControllerRef.current?.navigate("goto", url)}
						onSelectPin={props.surfaces.handleSelectBrowserPin}
						onRemovePin={props.surfaces.handleRemoveBrowserPin}
						onAskError={props.surfaces.handleBrowserAskError}
						onCollapse={collapseSidebar}
						darwinDesktop={props.darwinDesktop}
					/>
				) : isDesktopSidebar ? (
					<DesktopModeSidebar
						nodes={props.desktopSidebarNodes}
						{...(props.surfaces.activeDesktopNodeId ? { activeNodeId: props.surfaces.activeDesktopNodeId } : {})}
						onSelectNode={props.onSelectDesktopNode}
						displays={DEFAULT_DESKTOP_DISPLAYS}
						activeDisplayId={props.surfaces.desktopDisplayId}
						onSelectDisplay={props.surfaces.setDesktopDisplayId}
						leaseMode={props.surfaces.desktopLiveState.desktopMode}
						{...(props.surfaces.desktopLiveState.leaseHolder ? { leaseHolder: props.surfaces.desktopLiveState.leaseHolder } : {})}
						snapshots={props.surfaces.desktopSnapshots}
						onSelectSnapshot={props.surfaces.handleSelectDesktopSnapshot}
						onRemoveSnapshot={props.surfaces.handleRemoveDesktopSnapshot}
						onCollapse={collapseSidebar}
						darwinDesktop={props.darwinDesktop}
					/>
				) : (
					<AgentRail
						nodes={props.snapshot.nodes}
						agents={props.agentMap}
						inbox={props.inbox}
						darwinDesktop={props.darwinDesktop}
						{...(props.selectedKey ? { selected: props.selectedKey } : {})}
						{...(props.nodeId ? { currentNode: props.nodeId } : {})}
						{...(props.place ? { currentPlace: props.place } : {})}
						railNodeOf={(node) => props.railNodes.get(node)}
						homeOf={props.homeOf}
						onHover={props.onHoverInbox}
						onAgent={props.onSelectAgent}
						onNode={props.onSelectNode}
						onPlace={props.onSelectPlace}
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
								? { onNewThread: () => props.agentCtrl.openDraftThread(targetNode.info.id, targetPlace), canNewThread: !busy }
								: { canNewThread: false };
						})()}
						onAddNode={() => shell.setAddNodeOpen(true)}
						onManageNodes={() => shell.openClientSettings("nodes")}
						onCollapse={collapseSidebar}
						workspaces={props.serverWorkspaces.workspaces}
						agentWorkspaceOverrides={props.serverWorkspaces.agentWorkspaceOverrides}
						onCreateWorkspace={() => shell.setCreatingWorkspace(true)}
						onRenameWorkspace={(ws) => shell.setRenamingWorkspace(ws)}
						onDeleteWorkspace={(ws) => shell.setDeletingWorkspace(ws)}
						onOpenWorkspaceChatroom={props.onOpenWorkspaceChatroom}
						onAssignAgentWorkspace={(targetNodeId, agentId, wid) =>
							void props.serverWorkspaces.handleAssignAgentWorkspace(targetNodeId, agentId, wid)
						}
						onPrefetchAgent={props.agentCtrl.handlePrefetchAgent}
						ops={props.terminalCtrl.ops}
						commands={shell.commands}
					/>
				)}
			</aside>
			<Splitter
				name="rail"
				label="Resize sidebar"
				side="left"
				subtle
				value={layout.rail}
				min={LAYOUT_BOUNDS.rail[0]}
				max={LAYOUT_BOUNDS.rail[1]}
				onChange={(rail) => shell.setLayout({ rail }, false)}
				onCommit={(rail) => shell.setLayout({ rail })}
			/>
		</>
	);
}

const CODE_SIDEBAR_ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

/** Mode-native Left Sidebar for Code / Writing modes: Cursor-style single-row icon switcher (Files, Search, Changes). */
export function CodeSidebar({
	sidebar,
	onSidebar,
	onCollapse,
	darwinDesktop = false,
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
	onCollapse: () => void;
	darwinDesktop?: boolean;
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
		cx(
			"inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-[6px] transition-colors duration-[120ms] outline-none focus-visible:outline-2 focus-visible:outline-accent",
			active
				? "bg-[var(--ws-hover,var(--color-hover))] text-ink"
				: "text-muted hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink",
		);

	return (
		<>
			<div
				className={cx("flex h-10 shrink-0 items-center gap-1 pr-2", darwinDesktop ? "pl-7" : "pl-2")}
				data-rail-header=""
				{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
			>
				<div className="flex items-center gap-0.5" role="toolbar" aria-label="Explorer views">
					<button
						type="button"
						aria-label="Files"
						aria-pressed={sidebar === "files"}
						data-active={sidebar === "files" ? "true" : undefined}
						data-activity="files"
						onClick={() => onSidebar("files")}
						{...tip("Files")}
						className={cx(tabBtn(sidebar === "files"), "w-7")}
					>
						<Files size={15} {...CODE_SIDEBAR_ICON} />
					</button>
					<button
						type="button"
						aria-label="Search"
						aria-pressed={sidebar === "search"}
						data-active={sidebar === "search" ? "true" : undefined}
						data-activity="search"
						onClick={() => onSidebar("search")}
						{...tip("Search", "search.files")}
						className={cx(tabBtn(sidebar === "search"), "w-7")}
					>
						<Search size={15} {...CODE_SIDEBAR_ICON} />
					</button>
					<button
						type="button"
						aria-label={changeCount > 0 ? `Changes (${changeCount})` : "Changes"}
						aria-pressed={sidebar === "changes"}
						data-active={sidebar === "changes" ? "true" : undefined}
						data-activity="changes"
						onClick={() => onSidebar("changes")}
						{...tip("Changes")}
						className={cx(tabBtn(sidebar === "changes"), changeCount > 0 ? "px-1.5" : "w-7")}
					>
						<GitBranch size={15} {...CODE_SIDEBAR_ICON} />
						{changeCount > 0 && (
							<span className="rounded-[4px] bg-accent-soft px-1 text-[11px] font-medium text-accent tnum">
								{changeCount.toLocaleString("en")}
							</span>
						)}
					</button>
				</div>
				<button
					type="button"
					className="ml-auto flex size-7 shrink-0 items-center justify-center rounded-[6px] ws-ghost"
					aria-label="Hide sidebar"
					aria-pressed={true}
					onClick={onCollapse}
					{...tip("Hide sidebar", "sidebar.left")}
					data-toggle-rail=""
				>
					<SidebarGlyph open />
				</button>
			</div>
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden border-t border-[var(--ws-line,var(--color-line))] ws-card">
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
					<p className="px-3 py-4 text-[12px] text-subtle">Connect a node to browse files.</p>
				)}
			</div>
		</>
	);
}

function Fingerprint({ label, value, attr }: { label: string; value: string; attr: string }) {
	return (
		<div className="mt-2" {...{ [`data-${attr}`]: value }}>
			<div className="text-[12px] text-muted">{label}</div>
			<div className="font-mono text-[14px] tracking-[0.02em] select-all">{displayFingerprint(value)}</div>
		</div>
	);
}

function CommandLine({ command }: { command: string }) {
	const { copied, copy } = useCopyFeedback();
	return (
		<div className="mt-2 flex items-stretch rounded-sm border border-line bg-code" data-enrol-command={command}>
			<code className="min-w-0 flex-1 overflow-x-auto px-3 py-2 font-mono text-[13px] whitespace-nowrap select-all">{command}</code>
			<button
				type="button"
				className="shrink-0 border-l border-line px-3 text-[12.5px] text-muted hover:text-ink"
				onClick={() => void copy(command)}
			>
				{copied ? "Copied" : "Copy"}
			</button>
		</div>
	);
}

function Panel({ children }: { children: ReactNode }) {
	return <div className="w-full max-w-[640px] overflow-y-auto px-8 pt-8 pb-10 text-[14px] max-sm:px-4">{children}</div>;
}

/** A node that is not ready: pairing, confirming its key, a changed key, or why its channel is closed. */
export function NodeGate({ client, view, fingerprint }: { client: NodesClient; view: NodeView; fingerprint?: string }) {
	const [busy, setBusy] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const name = view.info.name;
	const link = view.link;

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
					<button
						type="button"
						className={cx(BUTTON.secondary, "mt-4")}
						disabled={busy}
						onClick={() => void run(() => client.forgetPin(view.info.id))}
					>
						Forget the pin
					</button>
				</Callout>
			</Panel>
		);
	}

	if (link.kind === "enrol" && fingerprint) {
		return (
			<Panel>
				<h2 className="text-[18px] font-semibold">Allow this browser on {name}</h2>
				<p className="mt-2 text-muted">
					{name} does not know this browser's key yet. On {name}, run:
				</p>
				<CommandLine command={enrolCommand(link.clientFingerprint)} />
				<p className="mt-4 text-muted">It prints this browser's fingerprint and the node's. Check both against these:</p>
				<Fingerprint label="This browser" value={link.clientFingerprint} attr="enrol-client" />
				<Fingerprint label={name} value={link.nodeFingerprint} attr="enrol-node" />
				<p className="mt-4 text-muted">The request expires 10 minutes after this attempt.</p>
				<button type="button" className={cx(BUTTON.primary, "mt-4")} onClick={() => client.pair(view.info.id)} data-enrol-done="">
					I ran it
				</button>
			</Panel>
		);
	}

	if (link.kind === "confirm") {
		return (
			<Panel>
				<h2 className="text-[18px] font-semibold">Confirm {name}'s key</h2>
				<p className="mt-2 text-muted">
					{name} allows this browser. Before anything is sent to it, confirm that this is the node fingerprint{" "}
					<code className="code-chip">pika-node clients add</code> printed (or <code className="code-chip">pika-node fingerprint</code>{" "}
					prints on {name}):
				</p>
				<Fingerprint label={name} value={link.nodeFingerprint} attr="confirm-node" />
				<div className="mt-5 flex gap-2">
					<button
						type="button"
						className={BUTTON.primary}
						disabled={busy}
						onClick={() => void run(() => client.confirmPin(view.info.id))}
						data-confirm-pin=""
					>
						It matches, pin it
					</button>
					<button type="button" className={BUTTON.secondary} disabled={busy} onClick={() => client.rejectPin(view.info.id)}>
						It doesn't match
					</button>
				</div>
				{actionError && <p className="mt-3 text-red">{actionError}</p>}
			</Panel>
		);
	}

	return (
		<Panel>
			<h2 className="text-[18px] font-semibold">{name}</h2>
			<NodeLinkState view={view} client={client} />
		</Panel>
	);
}

export function NodeLinkState({ view, client }: { view: NodeView; client: NodesClient }) {
	const desktop = useDesktop();
	const health = useHealth();
	const [localStatus, setLocalStatus] = useState<(DesktopLocalNodeStatus & { matchesLocal: boolean; error?: string }) | null>(null);
	const [startingLocal, setStartingLocal] = useState(false);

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
						<button
							type="button"
							className={BUTTON.primary}
							disabled={startingLocal}
							onClick={() => void handleStartLocalNode()}
							data-start-local-node=""
						>
							{startingLocal ? "Starting local node…" : localStatus?.running ? "Restart local node" : "Start local node"}
						</button>
						{localStatus?.running && !startingLocal && (
							<span className="text-[12px] text-muted" role="status" data-local-node-status-text="">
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
	if (!view.pin && (link.kind === "idle" || link.kind === "closed")) {
		return (
			<>
				{link.kind === "closed" && link.code === "fingerprint_mismatch" && (
					<div className="mt-3">
						<Callout tone="red" title="Not pinned">
							The fingerprints did not match, so this browser pinned nothing and sent nothing. Check that you ran the command on the right
							machine.
						</Callout>
					</div>
				)}
				<p className="mt-2 text-muted">
					This browser has not been paired with {view.info.name}. Pairing shows a command to run there, then asks you to confirm the node's
					fingerprint.
				</p>
				<button type="button" className={cx(BUTTON.primary, "mt-4")} onClick={() => client.pair(id)} data-pair-node="">
					Pair this browser
				</button>
			</>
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
			<button type="button" className={cx(BUTTON.secondary, "mt-4")} onClick={() => client.retry(id)}>
				Try again
			</button>
		</>
	);
}

// Re-export type convenience for callers
export type { TerminalInfo };
