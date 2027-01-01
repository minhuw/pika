import { useQuery } from "@tanstack/react-query";
import {
	type ComponentProps,
	type Dispatch,
	type MutableRefObject,
	type ReactNode,
	type SetStateAction,
	useEffect,
	useMemo,
	useState,
} from "react";
import type { NavigateFunction } from "react-router";
import { useShallow } from "zustand/react/shallow";
import { cloudConversationTitle } from "../../cloud/useCloudConversations";
import { useSigningOut } from "../../components/Layout";
import { isProjectRoomVisible } from "../../components/messenger/helpers";
import type { PikaApi } from "../../lib/api";
import type { CloudConversationSummary } from "../../lib/cloud";
import { RELAY_ROOMS_KEY } from "../../lib/relay";
import { AddNodeModal } from "../../nodes/AddNodeModal";
import { CloneCheckoutDialog } from "../../nodes/CloneCheckoutDialog";
import { ClientSettingsView } from "../../nodes/chrome/ClientSettingsView";
import type { buildQuickRoots, makeNativeDirectoryPicker, makeNodeListFolders } from "../../nodes/chrome/folderPickerWiring";
import {
	AddCheckoutDialog,
	CheckoutSettingsDialog,
	ConfirmDialog,
	NewWorktreeDialog,
	QuickOpen,
	RemoveWorktreeDialog,
	UndoToast,
} from "../../nodes/chrome/OnDemand";
import { agentLabel, type NodesClient, type NodesSnapshot, type NodeView, nodeHasCapability, paneLabel } from "../../nodes/client";
import { type AgentModelProviderCatalog, type Checkout, sanitize, type TerminalInfo } from "../../nodes/contract";
import { useMessageDrafts } from "../../nodes/message-drafts";
import type { QuickOpenChatroomItem, QuickOpenConversationItem, QuickOpenThreadItem } from "../../nodes/QuickOpen";
import type { Renderer } from "../../nodes/renderer";
import type { RailAgent } from "../../nodes/workspace/AgentRail";
import { AgentSpawnDialog } from "../../nodes/workspace/AgentSpawnDialog";
import { DevLatencyHud } from "../../nodes/workspace/DevLatencyHud";
import { addTab, agentTab, closeTab, fileTab } from "../../nodes/workspace/model";
import { placeKey, placePath, type RailNode, worktreeCards } from "../../nodes/workspace/places";
import { loadAgentProjectBindings, saveAgentProjectBinding } from "../../nodes/workspace/projectContext";
import { agentMark } from "../../nodes/workspace/status";
import { OTHER, type WorkspaceHub } from "../../nodes/workspace/store";
import { CreateWorkspaceDialog, DeleteWorkspaceDialog, RenameWorkspaceDialog } from "../../nodes/workspace/WorkspaceDialogs";
import { selectClientSettingsOverlay, selectWorkspaceDialogs } from "./shellSelectors";
import { agentWorkspaceUrl, closeAgentTabInWorkspace, isAgentActiveForRemoval, type RemovingProjectTarget, workspaceUrl } from "./store";
import { EMPTY_MODEL_PROVIDERS, type NotificationPermissionState } from "./useNodeWorkspaceHooks";
import { useWorkspaceShell, useWorkspaceShellSelector } from "./WorkspaceContext";

export interface FolderPickerPropsResult {
	nodeName: string;
	home: string;
	quickRoots: ReturnType<typeof buildQuickRoots>;
	listFolders?: ReturnType<typeof makeNodeListFolders>;
	onPickNative?: ReturnType<typeof makeNativeDirectoryPicker>;
}

export interface ClientSettingsOverlayProps {
	client: NodesClient | null;
	snapshot: NodesSnapshot;
	darwinDesktop: boolean;
	aggregatedModelProviders: readonly AgentModelProviderCatalog[];
	refreshAllModels: () => void;
	permission: NotificationPermissionState;
	requestPermission: () => void;
	rendererFallback: Renderer | undefined;
	healthVersion: string | undefined;
	healthRevision: string | undefined;
	navigate: NavigateFunction;
	signOut: (() => Promise<void>) | undefined;
}

export function ClientSettingsOverlay({
	client,
	snapshot,
	darwinDesktop,
	aggregatedModelProviders,
	refreshAllModels,
	permission,
	requestPermission,
	rendererFallback,
	healthVersion,
	healthRevision,
	navigate,
	signOut,
}: ClientSettingsOverlayProps) {
	const shell = useWorkspaceShell();
	const { clientSettingsSection, settingsDirectNodeId } = useWorkspaceShellSelector(useShallow(selectClientSettingsOverlay));
	if (!clientSettingsSection) return null;
	return (
		<ClientSettingsView
			section={clientSettingsSection}
			onSelectSection={(next) => {
				shell.patch({ settingsDirectNodeId: undefined, clientSettingsSection: next });
			}}
			selectedNodeId={clientSettingsSection === "nodes" ? (settingsDirectNodeId ?? null) : null}
			onSelectNodeId={(nodeId) => {
				shell.patch({ settingsDirectNodeId: nodeId ?? undefined });
			}}
			onClose={shell.closeClientSettings}
			darwinDesktop={darwinDesktop}
			workspace={{
				client,
				nodes: snapshot.nodes,
				providers: aggregatedModelProviders,
				onRefreshAllModels: refreshAllModels,
				onAddNode: () => shell.setAddNodeOpen(true),
			}}
			notificationPermission={permission}
			onEnableNotifications={requestPermission}
			socket={snapshot.status}
			onlineNodes={snapshot.nodes.filter((view) => view.info.online).length}
			totalNodes={snapshot.nodes.length}
			{...(rendererFallback ? { renderer: rendererFallback } : {})}
			{...(healthVersion ? { version: healthVersion } : {})}
			{...(healthRevision ? { revision: healthRevision } : {})}
			onDocs={() => {
				shell.closeClientSettings();
				navigate("/docs");
			}}
			onOpenStatisticsVisitors={() => {
				shell.closeClientSettings();
				shell.setDomain("pika");
				shell.setPikaSection("statistics");
				shell.setLayout({ domain: "pika", railOpen: true });
				navigate("/workspace?view=visitors");
			}}
			{...(signOut ? { onSignOut: () => void signOut() } : {})}
		/>
	);
}

export interface WorkspaceDialogsLayerProps extends ClientSettingsOverlayProps {
	api: PikaApi;
	hub: WorkspaceHub;
	placeMenuNode: ReactNode;
	ready: NodeView | undefined;
	readyFiles: ReturnType<NodesClient["files"]> | undefined;
	onScreenInfo: TerminalInfo | undefined;
	place: string | undefined;
	roots: readonly { path: string; label: string }[];
	home: string;
	railNodes: ReadonlyMap<string, RailNode>;
	agentMap: ReadonlyMap<string, RailAgent>;
	modelCatalogs: ReadonlyMap<string, readonly AgentModelProviderCatalog[]>;
	viewOf: (node: string) => NodeView | undefined;
	checkoutOf: (node: string, checkoutId: string) => Checkout | undefined;
	homeOf: (node: string) => string;
	folderPickerProps: (node: string, titlePrefix: string) => FolderPickerPropsResult;
	nodeClient: () => NodesClient;
	openPlace: (node: string, next: string) => void;
	openEditor: (
		node: string,
		tab: ReturnType<typeof fileTab>,
		options?: { source?: string; focus?: boolean; at?: { line: number; column?: number } },
	) => string;
	cloudConversations?: readonly CloudConversationSummary[];
	relayOn?: boolean;
	onSelectThread: (key: string) => void;
	onSelectConversation: (id: string) => void;
	onSelectChatroom?: (roomName: string) => void;
	onOpenChatrooms?: () => void;
	/** Cloud documents by title. Absent where documents are off. */
	searchDocuments?: ComponentProps<typeof QuickOpen>["searchDocuments"];
	onSelectDocument?: (id: string) => void;
	newTerminal: (node: string, place: string, groupId?: string, argv?: string[]) => void;
	/** @deprecated Retained for prop compatibility; model providers now open unified tenant settings. */
	handleConnectProvider?: (nodeId: string, providerId?: string) => void;
	refreshWorkspaces: () => Promise<void>;
	workspaceSyncSeqRef: MutableRefObject<number>;
	setAgentWorkspaceOverrides: Dispatch<SetStateAction<Map<string, string | null>>>;
	onConfirmRemoveProject: (target: RemovingProjectTarget) => void;
	/** Remembers an owner's explicit M:N logical `projectId` (or `null` for Unscoped) on spawned agents. */
	onRememberAgentProject?: (targetNodeId: string, agentId: string, projectId: string | null) => void;
	/** Before a tab is closed without saving. */
	discardUnsaved: (node: string, tabId: string) => void;
}

/** Modal, dialog, popover, toast, and dev HUD layer extracted out of `NodesWorkspace`. */
export function WorkspaceDialogsLayer(props: WorkspaceDialogsLayerProps) {
	const drafts = useMessageDrafts();
	const shell = useWorkspaceShell();
	const {
		api,
		client,
		hub,
		navigate,
		placeMenuNode,
		ready,
		readyFiles,
		onScreenInfo,
		place,
		roots,
		home,
		railNodes,
		agentMap,
		modelCatalogs,
		viewOf,
		checkoutOf,
		homeOf,
		folderPickerProps,
		nodeClient,
		openPlace,
		openEditor,
		onSelectThread,
		onSelectConversation,
		onSelectChatroom,
		onOpenChatrooms,
		searchDocuments,
		onSelectDocument,
		relayOn = false,
		newTerminal,
		refreshWorkspaces,
		workspaceSyncSeqRef,
		setAgentWorkspaceOverrides,
		onConfirmRemoveProject,
		onRememberAgentProject,
		discardUnsaved,
	} = props;

	const finishCheckoutMutation = (node: string, added: Checkout, close: () => void) => {
		close();
		const first = worktreeCards(added)[0];
		if (first) openPlace(node, first.place);
	};

	const {
		quickOpen,
		killing,
		spawningAgent,
		closing,
		deletingAgent,
		cloningCheckout,
		addingCheckout,
		creatingWorktree,
		removingWorktree,
		removingProject,
		editingSettings,
		repairing,
		creatingWorkspace,
		renamingWorkspace,
		deletingWorkspace,
		addNodeOpen,
		notice,
		busy,
	} = useWorkspaceShellSelector(useShallow(selectWorkspaceDialogs));

	const spawningNodeId = spawningAgent?.node;
	const spawningSandboxSupported = Boolean(spawningNodeId && nodeHasCapability(viewOf(spawningNodeId), "sandbox"));
	const [sandboxDefaultByNode, setSandboxDefaultByNode] = useState<Record<string, boolean | undefined>>({});
	useEffect(() => {
		if (!spawningAgent || !spawningSandboxSupported || !client || typeof client.nodeSandboxStatus !== "function") return;
		const targetNode = spawningAgent.node;
		let cancelled = false;
		void client
			.nodeSandboxStatus(targetNode)
			.then((res) => {
				if (cancelled) return;
				const enabled = res?.diagnostic?.defaultEnabled;
				setSandboxDefaultByNode((prev) => (prev[targetNode] === enabled ? prev : { ...prev, [targetNode]: enabled }));
			})
			.catch(() => {
				if (cancelled) return;
				setSandboxDefaultByNode((prev) => (prev[targetNode] === undefined ? prev : { ...prev, [targetNode]: undefined }));
			});
		return () => {
			cancelled = true;
		};
	}, [client, spawningAgent, spawningSandboxSupported]);
	const spawningSandboxDefault = spawningNodeId ? sandboxDefaultByNode[spawningNodeId] : undefined;

	const multiNode = props.snapshot.nodes.length > 1;
	const quickOpenThreads = useMemo<QuickOpenThreadItem[]>(() => {
		if (!quickOpen) return [];
		const items: QuickOpenThreadItem[] = [];
		for (const item of agentMap.values()) {
			items.push({
				key: item.key,
				id: item.agent.agentId,
				label: agentLabel(item.agent),
				...(item.where ? { subtitle: item.where } : {}),
				...(multiNode ? { nodeName: item.node.info.name } : {}),
				mark: agentMark(item.agent),
				updatedAt: item.agent.updatedAt ?? item.agent.createdAt ?? 0,
			});
		}
		items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
		return items;
	}, [quickOpen, agentMap, multiNode]);

	const quickOpenConversations = useMemo<QuickOpenConversationItem[]>(() => {
		if (!quickOpen) return [];
		return (props.cloudConversations ?? []).map((conv) => ({
			key: conv.id,
			id: conv.id,
			label: cloudConversationTitle(conv),
			...(conv.pinned ? { pinned: true } : {}),
			updatedAt: conv.updatedAt ?? conv.createdAt ?? 0,
		}));
	}, [quickOpen, props.cloudConversations]);

	const { signingOut } = useSigningOut();
	const quickOpenRoomsQuery = useQuery({
		queryKey: RELAY_ROOMS_KEY,
		queryFn: () => api.relayRooms(),
		enabled: quickOpen && relayOn && !signingOut,
		staleTime: 10_000,
	});
	const quickOpenChatrooms = useMemo<QuickOpenChatroomItem[]>(() => {
		if (!quickOpen || !relayOn) return [];
		const items = quickOpenRoomsQuery.data?.items ?? [];
		return items
			.filter((room) => isProjectRoomVisible(room))
			.map((room) => ({
				name: room.name,
				...(room.topic ? { topic: room.topic } : {}),
				...(room.kind ? { kind: room.kind } : {}),
				memberCount: room.members.length,
				onlineCount: room.members.filter((m) => m.online || m.state !== "offline").length,
			}));
	}, [quickOpen, relayOn, quickOpenRoomsQuery.data]);

	return (
		<>
			{placeMenuNode}
			{quickOpen && (
				<QuickOpen
					key={ready?.info.id ?? "global"}
					{...(ready && readyFiles ? { files: readyFiles } : {})}
					{...(onScreenInfo ? { terminal: onScreenInfo } : {})}
					{...(place && placePath(place) ? { root: placePath(place)! } : {})}
					roots={roots.map((item) => item.path)}
					home={home}
					threads={quickOpenThreads}
					conversations={quickOpenConversations}
					{...(relayOn ? { chatrooms: quickOpenChatrooms } : {})}
					{...(searchDocuments && onSelectDocument
						? {
								searchDocuments,
								onPickDocument: (id: string) => {
									shell.setQuickOpen(false);
									onSelectDocument(id);
								},
							}
						: {})}
					onClose={() => shell.setQuickOpen(false)}
					onPickThread={(key) => {
						shell.setQuickOpen(false);
						onSelectThread(key);
					}}
					onPickConversation={(key) => {
						shell.setQuickOpen(false);
						onSelectConversation(key);
					}}
					{...(relayOn && onSelectChatroom
						? {
								onPickChatroom: (roomName: string) => {
									shell.setQuickOpen(false);
									onSelectChatroom(roomName);
								},
							}
						: {})}
					{...(relayOn && onOpenChatrooms
						? {
								onOpenChatrooms: () => {
									shell.setQuickOpen(false);
									onOpenChatrooms();
								},
							}
						: {})}
					{...(ready && readyFiles
						? {
								onPick: (path: string) => {
									shell.setQuickOpen(false);
									if (shell.getState().domain !== "agents") {
										shell.setDomain("agents");
										shell.setLayout({ domain: "agents" });
									}
									openEditor(ready.info.id, fileTab(path), { focus: true });
								},
							}
						: {})}
				/>
			)}
			{killing && (killing.agent || killing.terminal) && (
				<ConfirmDialog
					title={killing.agent ? "Stop this agent?" : killing.terminal!.exited ? "Remove this terminal?" : "Kill this terminal?"}
					confirmLabel={killing.agent ? "Stop" : killing.terminal!.exited ? "Remove" : "Kill"}
					locked={busy}
					onCancel={() => shell.setKilling(null)}
					onConfirm={() =>
						void shell.run(async () => {
							if (killing.agent) await client?.stopAgent(killing.node, killing.agent.agentId);
							else if (killing.terminal) await client?.killTerminal(killing.node, killing.terminal.terminalId);
							shell.setKilling(null);
						})
					}
				>
					{killing.agent
						? `Sends SIGTERM to ${agentLabel(killing.agent)} on ${viewOf(killing.node)?.info.name ?? "the node"}. Its pending work stops.`
						: killing.terminal!.exited
							? "Its last screen goes away."
							: `Sends SIGTERM to ${paneLabel(killing.terminal!)} (pid ${killing.terminal!.pid}) on ${viewOf(killing.node)?.info.name ?? "the node"}. Anything running in it stops.`}
				</ConfirmDialog>
			)}
			{spawningAgent && (
				<AgentSpawnDialog
					key={`${spawningAgent.node}:${spawningAgent.place}:${spawningAgent.cwd ?? ""}:${spawningAgent.projectId === null ? "__null__" : (spawningAgent.projectId ?? "")}`}
					nodeId={spawningAgent.node}
					{...folderPickerProps(spawningAgent.node, "Choose working directory on")}
					defaultCwd={spawningAgent.cwd ?? placePath(spawningAgent.place) ?? homeOf(spawningAgent.node)}
					providers={modelCatalogs.get(spawningAgent.node) ?? EMPTY_MODEL_PROVIDERS}
					canManageProviders={client?.clientRole(spawningAgent.node) === "admin"}
					sandboxSupported={spawningSandboxSupported}
					{...(spawningSandboxDefault !== undefined ? { sandboxDefault: spawningSandboxDefault } : {})}
					{...(spawningAgent.projectId !== undefined ? { projectId: spawningAgent.projectId } : {})}
					{...(spawningAgent.projectLabel ? { projectLabel: spawningAgent.projectLabel } : {})}
					onConnectProvider={() => shell.openClientSettings("models")}
					onSpawn={async (params) => {
						const { node, place: targetPlace } = spawningAgent;
						const ws = hub.get(node);
						const created = await nodeClient().spawnAgent(node, params);
						if (params.projectId !== undefined) {
							saveAgentProjectBinding(loadAgentProjectBindings(), `${node}:${created.agentId}`, params.projectId);
							onRememberAgentProject?.(node, created.agentId, params.projectId);
						}
						ws.knowAgent(created.agentId);
						const tab = agentTab(created.agentId);
						ws.update(targetPlace, (current) => addTab(current, tab), { tabId: tab.id });
						if (ws.active !== targetPlace) ws.setActive(targetPlace);
						shell.setSpawningAgent(null);
						await client?.attachAgent(node, created.agentId).catch(() => {});
						navigate(agentWorkspaceUrl(node, created.agentId));
					}}
					onCancel={() => shell.setSpawningAgent(null)}
				/>
			)}
			{closing && (
				<ConfirmDialog
					title={`Close ${closing.name}?`}
					confirmLabel="Close without saving"
					onCancel={() => shell.setClosing(null)}
					onConfirm={() => {
						discardUnsaved(closing.node, closing.tabId);
						hub.get(closing.node).update(closing.place, (current) => closeTab(current, closing.tabId));
						shell.setClosing(null);
					}}
				>
					Its edits are not saved on {viewOf(closing.node)?.info.name ?? "the node"}.
				</ConfirmDialog>
			)}
			{deletingAgent && (
				<ConfirmDialog
					title={`Delete ${agentLabel(deletingAgent.agent)}?`}
					confirmLabel="Delete session"
					onCancel={() => shell.setDeletingAgent(null)}
					onConfirm={() => {
						const { node, agent } = deletingAgent;
						shell.setDeletingAgent(null);
						const targetWs = hub.get(node);
						const closed = closeAgentTabInWorkspace(targetWs, agent.agentId);
						void shell.runOptimistic(async () => {
							try {
								if (agent.sessionId) {
									const sessionId = agent.sessionId;
									if (client) {
										await client.deleteAgent(node, sessionId, {
											beforeNodeDelete: async () => {
												await api.deleteSession(sessionId);
											},
										});
									} else {
										await api.deleteSession(sessionId);
									}
								} else {
									await client?.stopAgent(node, agent.agentId);
								}
								drafts?.forget({ node, conversation: agent.agentId });
							} catch (error) {
								if (closed) targetWs.update(closed.owner, (current) => addTab(current, closed.tab));
								throw error;
							}
						});
					}}
				>
					This recursively deletes the session and its descendants from Pika first, then removes the local agent and session file on{" "}
					{viewOf(deletingAgent.node)?.info.name ?? "the node"}. <strong className="font-medium text-ink">It cannot be undone.</strong>
				</ConfirmDialog>
			)}
			{cloningCheckout && (
				<CloneCheckoutDialog
					key={cloningCheckout}
					{...folderPickerProps(cloningCheckout, "Choose folder on")}
					onClone={async (params) => {
						const node = cloningCheckout;
						finishCheckoutMutation(node, await nodeClient().cloneCheckout(node, params), () => shell.setCloningCheckout(null));
					}}
					onCreate={async (params) => {
						const node = cloningCheckout;
						finishCheckoutMutation(node, await nodeClient().createCheckout(node, params), () => shell.setCloningCheckout(null));
					}}
					onCancel={() => shell.setCloningCheckout(null)}
				/>
			)}
			{addingCheckout && (
				<AddCheckoutDialog
					key={addingCheckout}
					{...folderPickerProps(addingCheckout, "Choose a folder on")}
					onSwitchToClone={() => {
						const node = addingCheckout;
						shell.patch({ addingCheckout: null, cloningCheckout: node });
					}}
					onAdd={async (path) => {
						const node = addingCheckout;
						finishCheckoutMutation(node, await nodeClient().addCheckout(node, path), () => shell.setAddingCheckout(null));
					}}
					onCancel={() => shell.setAddingCheckout(null)}
				/>
			)}
			{creatingWorktree && checkoutOf(creatingWorktree.node, creatingWorktree.checkoutId) && (
				<NewWorktreeDialog
					projectName={
						railNodes
							.get(creatingWorktree.node)
							?.projects.find((item) => item.checkouts.some((entry) => entry.checkout.id === creatingWorktree.checkoutId))?.name ?? ""
					}
					checkout={checkoutOf(creatingWorktree.node, creatingWorktree.checkoutId)!}
					home={homeOf(creatingWorktree.node)}
					onCreate={async ({ name, base, startAgent }) => {
						const { node, checkoutId } = creatingWorktree;
						const ws = hub.get(node);
						const release = ws.holdNewTerminals();
						let created: string;
						try {
							const result = await nodeClient().createWorktree(node, { checkoutId, name, base, cols: 80, rows: 24 });
							created = placeKey(result.checkout.id, result.worktree.path);
							shell.setCreatingWorktree(null);
							openPlace(node, created);
							if (result.setupTerminal) ws.reveal(created, result.setupTerminal.terminalId);
						} finally {
							release();
						}
						if (startAgent) newTerminal(node, created, undefined, ["pi"]);
					}}
					onCancel={() => shell.setCreatingWorktree(null)}
				/>
			)}
			{removingWorktree && (
				<RemoveWorktreeDialog
					nodeName={viewOf(removingWorktree.node)?.info.name ?? "the node"}
					path={sanitize(removingWorktree.worktree.path)}
					home={homeOf(removingWorktree.node)}
					{...(removingWorktree.worktree.branch ? { branch: removingWorktree.worktree.branch } : {})}
					prunable={removingWorktree.worktree.prunable}
					liveTerminals={
						viewOf(removingWorktree.node)?.terminals.filter(
							(terminal) =>
								!terminal.exited &&
								terminal.checkoutId === removingWorktree.checkout.id &&
								terminal.worktreePath === removingWorktree.worktree.path,
						).length ?? 0
					}
					onRemove={async ({ deleteBranch, force }) => {
						const { node, checkout, worktree } = removingWorktree;
						const result = await nodeClient().removeWorktree(node, {
							checkoutId: checkout.id,
							path: worktree.path,
							...(deleteBranch ? { deleteBranch } : {}),
							...(force ? { force } : {}),
						});
						const ws = hub.get(node);
						if (ws.active === worktree.place) {
							const main = result.checkout.worktrees.find((item) => item.isMain);
							ws.setActive(main ? placeKey(result.checkout.id, main.path) : OTHER);
						}
						shell.setRemovingWorktree(null);
						const branch = result.branch;
						if (branch) {
							const name = sanitize(branch.name);
							shell.setNotice({
								id: Date.now(),
								message: branch.deleted
									? `Removed the worktree and the branch ${name}`
									: `Removed the worktree; kept the branch ${name}: ${sanitize(branch.message ?? "git refused to delete it")}`,
							});
						}
					}}
					onCancel={() => shell.setRemovingWorktree(null)}
				/>
			)}
			{removingProject &&
				(() => {
					const activeCount = removingProject.agents.filter(({ agent }) => isAgentActiveForRemoval(agent)).length;
					const totalCount = removingProject.agents.length;
					const activeText = activeCount === 1 ? "1 agent is" : `${activeCount} agents are`;
					const archiveText = totalCount === 1 ? "this agent" : `all ${totalCount} agents`;
					const pronoun = totalCount === 1 ? "it" : "them";
					return (
						<ConfirmDialog
							label="remove-project"
							title={`Remove ${removingProject.label} from Workspace?`}
							confirmLabel="Remove & Archive"
							busy={busy}
							onCancel={() => shell.setRemovingProject(null)}
							onConfirm={() => {
								const target = removingProject;
								shell.setRemovingProject(null);
								onConfirmRemoveProject(target);
							}}
						>
							{activeText} currently running or waiting for approval. Removing {removingProject.label} archives {archiveText} from the
							sidebar (you can undo or resume {pronoun} later).
						</ConfirmDialog>
					);
				})()}
			{editingSettings && checkoutOf(editingSettings.node, editingSettings.checkoutId) && (
				<CheckoutSettingsDialog
					checkoutName={sanitize(checkoutOf(editingSettings.node, editingSettings.checkoutId)!.name)}
					checkout={checkoutOf(editingSettings.node, editingSettings.checkoutId)!}
					home={homeOf(editingSettings.node)}
					onSave={async (settings) => {
						await nodeClient().updateCheckout(editingSettings.node, editingSettings.checkoutId, { settings });
						shell.setEditingSettings(null);
					}}
					onCancel={() => shell.setEditingSettings(null)}
				/>
			)}
			{repairing && (
				<ConfirmDialog
					title={`Pair ${viewOf(repairing)?.info.name ?? "the node"} again?`}
					confirmLabel="Forget the Key"
					locked={busy}
					onCancel={() => shell.setRepairing(null)}
					onConfirm={() => {
						const node = repairing;
						void shell.run(async () => {
							await client?.forgetPin(node);
							shell.setRepairing(null);
							navigate(workspaceUrl(node));
						});
					}}
				>
					This browser forgets the node's pinned key and closes its channel. Pairing again shows the fingerprint to check. The node's
					terminals keep running.
				</ConfirmDialog>
			)}
			{creatingWorkspace && (
				<CreateWorkspaceDialog
					onCreate={async (name) => {
						await api.createWorkspace(name);
						shell.setCreatingWorkspace(false);
						void refreshWorkspaces();
					}}
					onCancel={() => shell.setCreatingWorkspace(false)}
				/>
			)}
			{renamingWorkspace && (
				<RenameWorkspaceDialog
					workspace={renamingWorkspace}
					onRename={async (id, name) => {
						await api.renameWorkspace(id, { name });
						shell.setRenamingWorkspace(null);
						void refreshWorkspaces();
					}}
					onCancel={() => shell.setRenamingWorkspace(null)}
				/>
			)}
			{deletingWorkspace && (
				<DeleteWorkspaceDialog
					workspace={deletingWorkspace}
					onDelete={async (removedId) => {
						await api.deleteWorkspace(removedId);
						workspaceSyncSeqRef.current += 1;
						shell.setDeletingWorkspace(null);
						setAgentWorkspaceOverrides((current) => {
							const next = new Map(current);
							for (const [key, val] of next) {
								if (val === removedId) next.set(key, null);
							}
							return next;
						});
						void refreshWorkspaces();
					}}
					onCancel={() => shell.setDeletingWorkspace(null)}
				/>
			)}
			<ClientSettingsOverlay
				client={props.client}
				snapshot={props.snapshot}
				darwinDesktop={props.darwinDesktop}
				aggregatedModelProviders={props.aggregatedModelProviders}
				refreshAllModels={props.refreshAllModels}
				permission={props.permission}
				requestPermission={props.requestPermission}
				rendererFallback={props.rendererFallback}
				healthVersion={props.healthVersion}
				healthRevision={props.healthRevision}
				navigate={props.navigate}
				signOut={props.signOut}
			/>
			{addNodeOpen && (
				<AddNodeModal
					{...(client?.identitySpki() ? { adminSpki: client.identitySpki()! } : {})}
					{...(client?.identitySpkiBytes() ? { adminSpkiBytes: client.identitySpkiBytes()! } : {})}
					serverUrl={api.origin || (typeof window !== "undefined" ? window.location.origin : "https://pika.local")}
					onClose={() => shell.setAddNodeOpen(false)}
				/>
			)}
			{notice && <UndoToast key={notice.id} notice={notice} onDone={() => shell.setNotice(null)} />}
			{import.meta.env.DEV ? <DevLatencyHud /> : null}
		</>
	);
}
