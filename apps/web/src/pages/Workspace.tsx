import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { useCloudConversations } from "../cloud/useCloudConversations";
import { useSignOut } from "../components/Layout";
import { MarkdownFileOpenerContext, type MarkdownFileTarget } from "../components/Markdown";
import { useApi } from "../lib/api";
import { getDesktopBridge, useDesktop } from "../lib/desktop";
import {
	cloudCapabilitiesOf,
	cloudModeOf,
	hasCloudConversationsFeature,
	hasNodesFeature,
	hasWorkspaceFeature,
	RELAY_BADGE_POLL_MS,
	useHealth,
	useOnlineSessions,
} from "../lib/relay";
import { useAppliedTheme, useTheme } from "../lib/theme";
import { buildQuickRoots, makeNativeDirectoryPicker, makeNodeListFolders } from "../nodes/chrome/folderPickerWiring";
import { useMenu } from "../nodes/chrome/Menu";
import { nodeHasCapability, paneSession } from "../nodes/client";
import { type AgentModelProviderCatalog, sanitize, type TerminalInfo } from "../nodes/contract";
import { getLspBridge, subscribeLspBridge } from "../nodes/lsp-bridge-handle";
import { EnsureWorkspaceRuntime, NodesClientFactory, useWorkspaceRuntime } from "../nodes/runtime";
import { railAgents, useInbox } from "../nodes/workspace/AgentRail";
import { AgentStreamProvider } from "../nodes/workspace/AgentStreamContext";
import { DEFAULT_COMPANION_WIDTH } from "../nodes/workspace/CompanionAgentPane";
import { agentInboxKey, inboxBadge, inboxKey } from "../nodes/workspace/inbox";
import { loadSessionMajorMode, saveSessionMajorMode } from "../nodes/workspace/majorMode";
import { type AgentTab, activeTab, addTab, closeTab, diffTab, fileTab, lspTargetTab, terminalTab, type WorkspaceTab } from "../nodes/workspace/model";
import type { FloatingHighlightsTerminalItem } from "../nodes/workspace/FloatingHighlightsCard";
import { placeKey, placeOfTerminal, placePath, placeWords, projectTerminalsFor, type RailNode, railNode } from "../nodes/workspace/places";
import { SlotRegistry } from "../nodes/workspace/slots";
import { OTHER } from "../nodes/workspace/store";
import { cloudConversationWorkspaceUrl, enrolCommand, isAgentRunning, type WorkspaceRouteView, WorkspaceShellStore, workspaceUrl } from "./workspace/store";
import {
	type LatestWorkspaceRefs,
	useAgentUnreadTracking,
	useAgentWorkspaceActions,
	useServerWorkspaces,
} from "./workspace/useAgentWorkspaceActions";
import { useBotsWorkspace } from "./workspace/useBotsWorkspace";
import {
	buildCompanionSessions,
	buildDesktopSidebarNodes,
	EMPTY_EDITORS_SNAPSHOT,
	focusedAgent,
	focusedTerminal,
	hasDirtyEditorTab,
	NO_PLACES,
	noopSubscribe,
	resolvePlaceHeaderLabel,
	shownPlace,
	useEditors,
	useKeyDispatch,
	useLocalNodeStatus,
	useNodeModelCatalog,
	useNotificationPermission,
	useOpenSettingsEvent,
	usePaneAlerts,
	usePlaceChanges,
	usePreloads,
	useSnapshot,
	useWorkspaceProjects,
} from "./workspace/useNodeWorkspaceHooks";
import { useSurfaceModes } from "./workspace/useSurfaceModes";
import { useChatroomsWorkspace } from "./workspace/useChatroomsWorkspace";
import { useTerminalPaneActions } from "./workspace/useTerminalPaneActions";
import { useWorkspaceCommands } from "./workspace/useWorkspaceCommands";
import { WorkspaceFrame, WorkspaceMainCanvas } from "./workspace/WorkspaceCanvas";
import { selectWorkspaceContent } from "./workspace/shellSelectors";
import { useWorkspaceShell, useWorkspaceShellSelector, WorkspaceShellProvider } from "./workspace/WorkspaceContext";
import { ClientSettingsOverlay, WorkspaceDialogsLayer } from "./workspace/WorkspaceDialogsLayer";
import { WorkspaceConnectionError, WorkspaceFallback } from "./workspace/WorkspaceFallback";
import { WorkspaceSidebar } from "./workspace/WorkspaceSidebars";
import { PaneHeading, WorkspaceActivityRail, WorkspaceTopBar } from "./workspace/WorkspaceTopBar";
import { useShallow } from "zustand/react/shallow";

export { enrolCommand, hasDirtyEditorTab, NodesClientFactory, PaneHeading };

export function WorkspacePage() {
	return (
		<EnsureWorkspaceRuntime>
			<WorkspacePageInner />
		</EnsureWorkspaceRuntime>
	);
}

function WorkspacePageInner() {
	const health = useHealth();
	useTheme();
	const { pathname } = useLocation();
	const routeView: WorkspaceRouteView =
		pathname === "/workspace/active"
			? "active"
			: pathname === "/workspace/chatrooms" || pathname.startsWith("/workspace/chatrooms/")
				? "chatrooms"
				: pathname === "/workspace/cloud" || pathname.startsWith("/workspace/cloud/")
					? "cloud"
					: "workspace";
	const isFallback = (routeView === "workspace" || routeView === "cloud") && (health.isPending || !hasWorkspaceFeature(health.data));
	if (isFallback) return <WorkspaceFallback />;
	return <NodesWorkspace routeView={routeView} />;
}

function NodesWorkspace({ routeView }: { routeView: WorkspaceRouteView }) {
	const health = useHealth();
	const { node: nodeId, terminal: routeTerminal } = useParams();
	const [searchParams] = useSearchParams();
	const resumeSessionId = searchParams.get("resume");
	const defaultDomain = !hasNodesFeature(health.data) && hasCloudConversationsFeature(health.data) ? "conversations" : undefined;
	const [shellStore] = useState(
		() =>
			new WorkspaceShellStore({
				routeView,
				hasNodeTarget: Boolean(nodeId || routeTerminal || resumeSessionId),
				...(defaultDomain ? { defaultDomain } : {}),
			}),
	);
	return (
		<WorkspaceShellProvider store={shellStore}>
			<NodesWorkspaceContent routeView={routeView} />
		</WorkspaceShellProvider>
	);
}

function NodesWorkspaceContent({ routeView }: { routeView: WorkspaceRouteView }) {
	const shell = useWorkspaceShell();
	const { layout, domain, codeTermOpen, busy } = useWorkspaceShellSelector(useShallow(selectWorkspaceContent));
	const { client, ensureClient, hub, recentTerminals } = useWorkspaceRuntime();
	useEffect(() => {
		if (!client) ensureClient();
	}, [client, ensureClient]);

	const desktop = useDesktop();
	const darwinDesktop = desktop.bridge?.platform === "darwin";
	const signOut = useSignOut();
	const health = useHealth();
	const relayOn = health.data?.features?.includes("relay") ?? false;
	const cloudEnabled = hasCloudConversationsFeature(health.data);
	const cloudCapabilities = useMemo(() => cloudCapabilitiesOf(health.data), [health.data]);
	const cloudMode = useMemo(() => cloudModeOf(health.data), [health.data]);
	const snapshot = useSnapshot(client);
	const navigate = useNavigate();
	const { pathname, search } = useLocation();
	const theme = useAppliedTheme();
	const { node: nodeId, terminal: routeTerminal, conversationId: routeCloudId } = useParams();
	const [searchParams, setSearchParams] = useSearchParams();
	const resumeSessionId = searchParams.get("resume");
	const selected = snapshot.nodes.find((item) => item.info.id === nodeId);

	const lastWorkspacePathRef = useRef<string>(routeView === "workspace" ? `${pathname}${search}` : "/workspace");
	if (routeView === "workspace") lastWorkspacePathRef.current = `${pathname}${search}`;

	const prevRouteViewRef = useRef<WorkspaceRouteView>(routeView);
	useEffect(() => {
		const prev = prevRouteViewRef.current;
		prevRouteViewRef.current = routeView;
		if (routeView === "chatrooms") shell.setDomain("chatrooms");
		else if (routeView === "active") shell.setDomain("fleet");
		else if (routeView === "cloud") {
			shell.setDomain("conversations");
		} else if (prev !== "workspace") shell.setDomain("agents");
	}, [routeView, shell]);
	useEffect(() => {
		if (resumeSessionId) shell.setDomain("agents");
	}, [resumeSessionId, shell]);

	const placeMenu = useMenu();
	const onlineRelaySessions = useOnlineSessions(relayOn && domain !== "chatrooms" ? RELAY_BADGE_POLL_MS : false);
	const onlineSessions = onlineRelaySessions.sessions.data?.items.length ?? 0;
	const { editorFor, peekEditor, hasDirty } = useEditors(client, snapshot);
	const hubVersion = useSyncExternalStore(hub.subscribe, hub.getVersion);
	const registry = useMemo(() => new SlotRegistry(), []);
	const rendererFallback = useSyncExternalStore(registry.subscribeRenderers, registry.fallback);
	const api = useApi();
	const { keys, keysVersion, presentation, projects: workspaceProjects } = useWorkspaceProjects(api, snapshot);
	const serverWorkspaces = useServerWorkspaces({ api, client, snapshot, domain, shell });
	const botsCtrl = useBotsWorkspace({ api, client, snapshot, domain });
	const chatroomsCtrl = useChatroomsWorkspace({ enabled: domain === "chatrooms", baseRoute: "/workspace/chatrooms" });
	const cloudCtrl = useCloudConversations({
		enabled: cloudEnabled,
		capabilities: cloudCapabilities,
		cloudMode,
		client,
		socketStatus: snapshot.status,
		routeConversationId: routeView === "cloud" ? routeCloudId : undefined,
		onNavigateCloud: (id) => {
			if (routeView === "cloud" || domain === "conversations") {
				navigate(cloudConversationWorkspaceUrl(id), { replace: true });
			}
		},
	});

	const railNodes = useMemo(() => {
		const out = new Map<string, RailNode>();
		for (const view of snapshot.nodes) {
			if (view.checkouts)
				out.set(view.info.id, railNode(view.info.id, view.checkouts, { keyOf: (item) => keys.keyOf(item), rows: workspaceProjects.rows }));
		}
		return out;
	}, [snapshot, keys, keysVersion, workspaceProjects]);

	const [companionWidth, setCompanionWidth] = useState(DEFAULT_COMPANION_WIDTH);
	const [hovering, setHovering] = useState(false);
	const [picked, setPicked] = useState<{ key: string; root: string }>();
	const desktopBridge = desktop.bridge ?? getDesktopBridge();
	const { lingerWarning, localNodeIdentity } = useLocalNodeStatus(desktopBridge);
	const [permission, requestPermission] = useNotificationPermission();
	const priorityNodeId = nodeId ?? snapshot.nodes[0]?.info.id;
	useEffect(() => {
		client?.setPriorityNode?.(priorityNodeId);
	}, [client, priorityNodeId]);
	const { catalogs: modelCatalogs, refreshModels } = useNodeModelCatalog(client, snapshot, priorityNodeId);
	const aggregatedModelProviders = useMemo(() => {
		const list: AgentModelProviderCatalog[] = [];
		for (const providers of modelCatalogs.values()) list.push(...providers);
		return list;
	}, [modelCatalogs]);

	useOpenSettingsEvent(shell.openClientSettings);
	useKeyDispatch(shell.commands);
	usePreloads();

	const refreshAllModels = useCallback(() => {
		for (const view of snapshot.nodes) if (view.link.kind === "ready") void refreshModels(view.info.id);
		if (cloudEnabled) void cloudCtrl.refreshModels();
	}, [cloudCtrl, cloudEnabled, refreshModels, snapshot.nodes]);

	const handleConnectProvider = useCallback(
		(targetNodeId: string, providerId?: string) => shell.openClientSettings("models", providerId === "magpie" ? undefined : targetNodeId),
		[shell],
	);

	const latest = useRef<LatestWorkspaceRefs>({ snapshot, railNodes, nodeId, routeTerminal, domain });
	latest.current = { snapshot, railNodes, nodeId, routeTerminal, domain };
	const revealed = useRef<string | undefined>(undefined);

	const viewOf = useCallback((node: string) => latest.current.snapshot.nodes.find((item) => item.info.id === node), []);
	const terminalOf = useCallback(
		(node: string, terminalId: string) => viewOf(node)?.terminals.find((item) => item.terminalId === terminalId),
		[viewOf],
	);
	const agentOf = useCallback((node: string, agentId: string) => viewOf(node)?.agents?.find((item) => item.agentId === agentId), [viewOf]);
	const checkoutOf = (node: string, checkoutId: string) => viewOf(node)?.checkouts?.find((item) => item.id === checkoutId);
	const homeOf = (node: string) =>
		viewOf(node)?.link.kind === "ready" ? (viewOf(node)!.link as { welcome: { home: string } }).welcome.home : "/";
	const placeFor = useCallback(
		(node: string, item: Pick<TerminalInfo, "checkoutId" | "worktreePath">) =>
			placeOfTerminal(latest.current.railNodes.get(node)?.places ?? NO_PLACES, item),
		[],
	);
	const placeShown = useCallback(
		(node: string) => {
			const view = viewOf(node);
			return view ? shownPlace(hub.get(node), view, latest.current.railNodes.get(node)) : (hub.get(node).active ?? OTHER);
		},
		[hub, viewOf],
	);
	const whereOf = useCallback(
		(node: string, targetPlace: string) => placeWords(latest.current.railNodes.get(node)?.places.get(targetPlace)),
		[],
	);
	const nodeClient = () => {
		if (!client) throw new Error("Workspace is not connected.");
		return client;
	};
	const openPlace = (node: string, next: string) => {
		hub.get(node).setActive(next);
		revealed.current = undefined;
		if (latest.current.nodeId !== node) navigate(workspaceUrl(node));
	};

	const newTerminal = useCallback(
		(node: string, targetPlace: string, groupId?: string, argv?: string[]) =>
			void shell.run(async () => {
				if (!client) return;
				shell.setMachineOverviewNodeId(null);
				const nodeWs = hub.get(node);
				const release = nodeWs.holdNewTerminals();
				try {
					const created = await client.createTerminal(node, { cols: 80, rows: 24 }, placePath(targetPlace), argv);
					nodeWs.know(created.terminalId);
					const tab = terminalTab(created.terminalId);
					nodeWs.update(targetPlace, (current) => addTab(current, tab, groupId ? { groupId } : {}), {
						tabId: tab.id,
						terminalId: created.terminalId,
					});
					if (nodeWs.active !== targetPlace) nodeWs.setActive(targetPlace);
				} finally {
					release();
				}
			}),
		[client, hub, shell],
	);

	const openMachineOverview = useCallback(
		(targetNodeId: string) => {
			if (domain !== "agents") shell.setDomain("agents");
			if (layout.majorMode !== "agent") shell.setLayout({ domain: "agents", majorMode: "agent" });
			shell.setMachineOverviewNodeId(targetNodeId);
			revealed.current = undefined;
			navigate(workspaceUrl(targetNodeId));
		},
		[domain, layout.majorMode, navigate, shell],
	);

	// --- Active screen state ---------------------------------------------------------------------------------

	const ready = client && selected && selected.link.kind === "ready" ? selected : undefined;
	const home = ready?.link.kind === "ready" ? ready.link.welcome.home : "/";
	const ws = ready ? hub.get(ready.info.id) : undefined;
	const rail = ready ? railNodes.get(ready.info.id) : undefined;
	const place = ready && ws ? shownPlace(ws, ready, rail) : undefined;
	const workspace = ws && place ? ws.layout(place) : undefined;
	const onScreen = focusedTerminal(workspace);
	const onScreenInfo = ready && onScreen ? ready.terminals.find((item) => item.terminalId === onScreen) : undefined;
	const activeAgent = focusedAgent(workspace);
	const activeAgentInfo = ready && activeAgent ? ready.agents?.find((item) => item.agentId === activeAgent) : undefined;
	const activeAgentThread = ready && activeAgent ? ready.agentThreads?.get(activeAgent) : undefined;
	const readyId = ready?.info.id;

	const enterSurfaceMode = useCallback(
		(node: string, majorMode: "browser" | "desktop", sessionKey?: string) => {
			if (sessionKey) saveSessionMajorMode(sessionKey, majorMode);
			shell.setDomain("agents");
			shell.setLayout({ domain: "agents", majorMode, railOpen: true });
			if (latest.current.nodeId !== node) navigate(workspaceUrl(node));
		},
		[navigate, shell],
	);

	const openBrowserTabRef = useRef<(node: string, agentId: string) => void>(() => {});
	const openBrowserTab = useCallback((node: string, agentId: string) => openBrowserTabRef.current(node, agentId), []);

	const agentCtrl = useAgentWorkspaceActions({
		client,
		hub,
		snapshot,
		shell,
		majorMode: layout.majorMode,
		ready,
		place,
		resumeSessionId,
		setSearchParams,
		navigate,
		latest,
		revealed,
		viewOf,
		agentOf,
		placeFor,
		placeShown,
		newTerminal,
		openBrowserTab,
		onAssignAgentWorkspace: serverWorkspaces.handleAssignAgentWorkspace,
	});

	openBrowserTabRef.current = (node, agentId) => {
		agentCtrl.setCompanionDraft(false);
		agentCtrl.setBoundAgentByNode((current) => ({ ...current, [node]: agentId }));
		enterSurfaceMode(node, "browser", `${node}:${agentId}`);
	};

	const prevActiveAgentForCompanionRef = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!readyId || !activeAgent) {
			prevActiveAgentForCompanionRef.current = activeAgent;
			return;
		}
		if (prevActiveAgentForCompanionRef.current === activeAgent) return;
		prevActiveAgentForCompanionRef.current = activeAgent;
		agentCtrl.setCompanionDraft(false);
		agentCtrl.setBoundAgentByNode((current) => (current[readyId] === activeAgent ? current : { ...current, [readyId]: activeAgent }));
	}, [readyId, activeAgent, agentCtrl]);

	const resolvedBoundAgentId = useMemo(() => {
		if (!ready) return undefined;
		const liveAgents = (ready.agents ?? []).filter((a) => !a.archived);
		const remembered = agentCtrl.boundAgentByNode[ready.info.id];
		if (remembered && liveAgents.some((a) => a.agentId === remembered)) return remembered;
		if (activeAgent && liveAgents.some((a) => a.agentId === activeAgent)) return activeAgent;
		const tabAgent = workspace
			? Object.values(workspace.tabs).find((t): t is AgentTab => t.kind === "agent" && liveAgents.some((a) => a.agentId === t.agentId))
			: undefined;
		if (tabAgent) return tabAgent.agentId;
		const inPlace = place ? liveAgents.find((a) => placeFor(ready.info.id, a) === place) : undefined;
		return (inPlace ?? liveAgents[0])?.agentId;
	}, [activeAgent, agentCtrl.boundAgentByNode, place, placeFor, ready, workspace]);

	const boundAgentInfo = ready && resolvedBoundAgentId ? ready.agents?.find((item) => item.agentId === resolvedBoundAgentId) : undefined;
	const boundAgentThread = ready && resolvedBoundAgentId ? ready.agentThreads?.get(resolvedBoundAgentId) : undefined;
	const boundAgentRunning = isAgentRunning(boundAgentInfo ? (boundAgentThread?.runState ?? boundAgentInfo.runState) : undefined);

	const codeDrawerTerminal = useMemo(() => {
		if (!ready) return undefined;
		const live = ready.terminals.filter((t) => !t.exited);
		if (live.length === 0) return undefined;
		if (place) {
			const inPlace = live.find((t) => (ws?.placeOf(t.terminalId) ?? placeFor(ready.info.id, t)) === place);
			if (inPlace) return inPlace;
		}
		return live[0];
	}, [place, placeFor, ready, ws]);

	const headerInfo = ready && place ? recentTerminals.shown(ready.info.id, place, onScreen, ready.terminals) : undefined;
	const editors = ready ? editorFor(ready.info.id) : undefined;
	const editorSnapshot = useSyncExternalStore(editors?.subscribe ?? noopSubscribe, editors?.getSnapshot ?? (() => EMPTY_EDITORS_SNAPSHOT));
	const readyFiles = ready && client?.files(ready.info.id);

	useAgentUnreadTracking(snapshot, ready?.info.id, activeAgent, agentCtrl.setUnreadAgents);

	const agents = useMemo(
		() =>
			railAgents(snapshot.nodes, placeFor, whereOf).map((item) =>
				agentCtrl.unreadAgents.has(item.key) ? { ...item, unread: true } : item,
			),
		[snapshot, railNodes, placeFor, whereOf, agentCtrl.unreadAgents],
	);
	const agentMap = useMemo(() => new Map(agents.map((agent) => [agent.key, agent])), [agents]);
	const selectedKey = ready
		? activeAgent
			? agentInboxKey(ready.info.id, activeAgent)
			: onScreen
				? inboxKey(ready.info.id, onScreen)
				: undefined
		: undefined;
	const inbox = useInbox(agents, selectedKey, hovering);
	const badge = inboxBadge(inbox.layout);

	useEffect(() => {
		desktop.bridge?.setBadgeCount(inbox.layout.needs.length + inbox.layout.failed.length);
	}, [desktop.bridge, inbox.layout.needs.length, inbox.layout.failed.length]);

	const rootKey = `${ready?.info.id}\n${place}`;
	const rootPane = onScreenInfo ?? headerInfo;
	const placeRoot =
		(place && placePath(place)) ??
		(activeAgentInfo ? sanitize(activeAgentInfo.cwd) : undefined) ??
		(rootPane ? paneSession(rootPane).cwd : home);
	const root = picked?.key === rootKey ? picked.root : placeRoot;
	const roots = useMemo(
		() => [...(rail?.places.values() ?? [])].map((info) => ({ path: info.worktree.path, label: placeWords(info) ?? info.worktree.title })),
		[rail],
	);

	const { changes, changesView, changedFiles, allChanges, changedFileItems } = usePlaceChanges({
		readyFiles,
		editors,
		root,
		domain,
		layout,
		editorSnapshot,
		resolvedBoundAgentId,
		boundAgentRunning,
	});

	const projectTerminals: readonly FloatingHighlightsTerminalItem[] = useMemo(() => {
		if (!ready) return [];
		void hubVersion;
		return projectTerminalsFor({
			terminals: ready.terminals,
			place,
			rail,
			placeOf: (id) => ws?.placeOf(id),
			placeRoot,
			home,
		}).map((item) => ({
			...item,
			active: item.terminal.terminalId === onScreen,
		}));
	}, [home, hubVersion, onScreen, place, placeRoot, rail, ready, ws]);

	const activeSessionKey =
		ready && resolvedBoundAgentId && !client?.isSpawningAgent(ready.info.id, resolvedBoundAgentId)
			? `${ready.info.id}:${resolvedBoundAgentId}`
			: undefined;
	const prevSessionKeyRef = useRef<string | undefined>(activeSessionKey);
	useEffect(() => {
		if (prevSessionKeyRef.current === activeSessionKey) return;
		prevSessionKeyRef.current = activeSessionKey;
		if (!activeSessionKey) return;
		const remembered = loadSessionMajorMode(activeSessionKey);
		if (remembered !== layout.majorMode) shell.setLayout({ majorMode: remembered });
	}, [activeSessionKey, layout.majorMode, shell]);

	const surfaces = useSurfaceModes({
		shell,
		snapshot,
		ready,
		majorMode: layout.majorMode,
		companionOpen: layout.companionOpen,
		changedFileCount: changedFiles?.count ?? 0,
		resolvedBoundAgentId,
		boundAgentRunning,
		agentActions: agentCtrl.agentActions,
	});

	const openDesktopTab = useCallback(
		(node: string) => {
			surfaces.setDesktopNodeId(node);
			enterSurfaceMode(node, "desktop", activeSessionKey);
		},
		[activeSessionKey, enterSurfaceMode, surfaces],
	);

	const openCodeSidebar = useCallback(
		(sidebar: "files" | "search" | "changes", saveMode = true) => {
			if (saveMode && activeSessionKey) saveSessionMajorMode(activeSessionKey, "code");
			shell.setDomain("agents");
			shell.setLayout({ domain: "agents", majorMode: "code", railOpen: true, sidebar });
		},
		[activeSessionKey, shell],
	);

	const slots = useMemo(() => (ready ? registry.forNode(ready.info.id) : undefined), [registry, ready]);
	const onLayout = useCallback(() => registry.layoutChanged(), [registry]);
	useEffect(() => {
		onLayout();
	}, [layout.companionOpen, companionWidth, codeTermOpen, layout.majorMode, onLayout]);

	const terminalCtrl = useTerminalPaneActions({
		client,
		hub,
		hubVersion,
		snapshot,
		shell,
		navigate,
		latest,
		revealed,
		railNodes,
		nodeId,
		routeTerminal,
		selected,
		ready,
		ws,
		place,
		slots,
		editors,
		editorFor,
		peekEditor,
		hasDirty,
		majorMode: layout.majorMode,
		codeTermOpen,
		codeDrawerTerminal,
		presentation,
		viewOf,
		terminalOf,
		placeFor,
		placeShown,
		newTerminal,
		openPlace,
		openDraftThread: agentCtrl.openDraftThread,
		openBrowserTab,
		openDesktopTab,
		openCodeSidebar,
		archiveAgent: agentCtrl.archiveAgent,
		cancelSpawningTab: agentCtrl.cancelSpawningTab,
		clearAgentUnread: agentCtrl.clearAgentUnread,
		setPicked,
		pushBrowserConsoleError: surfaces.pushBrowserConsoleError,
		nodeClient,
	});

	usePaneAlerts(snapshot, ready?.info.id, activeAgent, agentCtrl.showAgent, inbox.layout.working.length);

	const cmd = useWorkspaceCommands({
		shell,
		client,
		hub,
		navigate,
		routeView,
		lastWorkspacePathRef,
		prevSessionKeyRef,
		revealed,
		activeSessionKey,
		domain,
		majorMode: layout.majorMode,
		railOpen: layout.railOpen,
		highlightsOpen: layout.highlightsOpen,
		companionOpen: layout.companionOpen,
		busy,
		ready,
		ws,
		rail,
		place,
		home,
		workspace,
		onScreen,
		resolvedBoundAgentId,
		selectedKey,
		inbox,
		actions: terminalCtrl.actions,
		placeMenu,
		surfaces,
		showPane: terminalCtrl.showPane,
		showAgent: agentCtrl.showAgent,
		openDraftThread: agentCtrl.openDraftThread,
		newTerminal,
		openCodeSidebar,
	});

	const onSelectChangedFile = useCallback(
		(filePath: string) => {
			if (!ready) return;
			const match = allChanges.find((item) => item.path === filePath);
			if (match) terminalCtrl.openChange(ready.info.id, match);
			else terminalCtrl.openEditor(ready.info.id, diffTab(filePath, "worktree"), { focus: true });
			openCodeSidebar("changes");
		},
		[allChanges, openCodeSidebar, ready, terminalCtrl],
	);

	const onOpenMarkdownFile = useCallback(
		(target: MarkdownFileTarget) => {
			if (!ready || target.isDir) return;
			terminalCtrl.openEditor(ready.info.id, fileTab(target.path), {
				focus: true,
				...(target.line !== undefined ? { at: { line: target.line } } : {}),
			});
			if (layout.majorMode !== "code") openCodeSidebar("files");
		},
		[layout.majorMode, openCodeSidebar, ready, terminalCtrl],
	);

	// Connect lazily loaded Monaco `LspBridge` to Workspace host hooks & LSP-capable connected nodes (`RFC-011` §4.3).
	const lspBridge = useSyncExternalStore(subscribeLspBridge, getLspBridge);
	const registeredLspNodesRef = useRef(new Map<string, () => void>());
	useEffect(() => {
		if (!lspBridge) return;
		lspBridge.setHost({
			openFileTab: (targetNodeId, filePath, opts) => {
				terminalCtrl.openEditor(targetNodeId, fileTab(filePath), {
					focus: opts?.focus ?? true,
					...(opts?.sourceGroupId ? { sourceGroupId: opts.sourceGroupId } : {}),
					...(opts?.line !== undefined ? { at: { line: opts.line, ...(opts.column !== undefined ? { column: opts.column } : {}) } } : {}),
				});
				if (layout.majorMode !== "code") openCodeSidebar("files");
			},
			openReadOnlyTargetTab: (targetNodeId, filePath, opts) => {
				terminalCtrl.openEditor(
					targetNodeId,
					lspTargetTab(filePath, opts.targetLine, {
						...(opts.column !== undefined ? { column: opts.column } : {}),
						...(opts.startLine !== undefined ? { startLine: opts.startLine } : {}),
						...(opts.generationId ? { generationId: opts.generationId } : {}),
					}),
					{ focus: opts.focus ?? true },
				);
				if (layout.majorMode !== "code") openCodeSidebar("files");
			},
			onFixWithAgent: surfaces.pinSurfaceChip,
		});
	}, [layout.majorMode, lspBridge, openCodeSidebar, surfaces.pinSurfaceChip, terminalCtrl]);

	useEffect(() => {
		const registered = registeredLspNodesRef.current;
		if (!lspBridge || !client) {
			for (const unsub of registered.values()) unsub();
			registered.clear();
			return;
		}
		const activeCapable = new Set<string>();
		for (const view of snapshot.nodes) {
			if (!nodeHasCapability(view, "lsp")) continue;
			const targetNodeId = view.info.id;
			activeCapable.add(targetNodeId);
			const files = client.files(targetNodeId);
			const store = editorFor(targetNodeId);
			if (!registered.has(targetNodeId)) {
				const lsp = client.lsp(targetNodeId);
				if (!lsp) continue;
				const unsub = lspBridge.registerNode(targetNodeId, lsp, {
					...(files ? { files } : {}),
					editorStore: store,
				});
				registered.set(targetNodeId, unsub);
			} else {
				lspBridge.updateNodeServices(targetNodeId, {
					...(files ? { files } : {}),
					editorStore: store,
				});
			}
		}
		for (const [targetNodeId, unsub] of [...registered]) {
			if (!activeCapable.has(targetNodeId)) {
				unsub();
				registered.delete(targetNodeId);
			}
		}
	}, [client, editorFor, lspBridge, snapshot.nodes]);

	useEffect(
		() => () => {
			for (const unsub of registeredLspNodesRef.current.values()) unsub();
			registeredLspNodesRef.current.clear();
		},
		[],
	);

	const mintIceServers = useCallback(
		() => (api ? api.mintIceServers() : Promise.resolve({ iceServers: [], ttl: 0, provider: "none" })),
		[api],
	);

	const agentsMap = useMemo(() => new Map((ready?.agents ?? []).map((item) => [item.agentId, item])), [ready?.agents]);

	const activityRail = (
		<WorkspaceActivityRail
			snapshot={snapshot}
			darwinDesktop={darwinDesktop}
			cloudEnabled={cloudEnabled}
			onlineSessions={onlineSessions}
			needs={inbox.layout.needs.length}
			failed={inbox.layout.failed.length}
			working={inbox.layout.working.length}
			botNeeds={botsCtrl.totalBotNeeds}
			onSelectDomain={cmd.handleSelectDomain}
		/>
	);

	if (domain === "agents" && (snapshot.status === "insecure" || snapshot.status === "failed")) {
		return (
			<WorkspaceConnectionError
				domain={domain}
				majorMode={layout.majorMode}
				darwinDesktop={darwinDesktop}
				activityRail={activityRail}
				snapshot={snapshot}
				overlays={
					<ClientSettingsOverlay
						client={client}
						snapshot={snapshot}
						darwinDesktop={darwinDesktop}
						aggregatedModelProviders={aggregatedModelProviders}
						refreshAllModels={refreshAllModels}
						permission={permission}
						requestPermission={requestPermission}
						rendererFallback={rendererFallback}
						healthVersion={health.data?.version}
						healthRevision={health.data?.revision}
						navigate={navigate}
						signOut={signOut}
					/>
				}
			/>
		);
	}

	const folderPickerProps = (node: string, titlePrefix: string) => {
		const nodeName = viewOf(node)?.info.name ?? node;
		const listFolders = makeNodeListFolders(client?.files(node));
		const onPickNative = makeNativeDirectoryPicker(viewOf(node), localNodeIdentity, desktopBridge, {
			title: `${titlePrefix} ${nodeName}`,
			buttonLabel: "Select Folder",
		});
		return {
			nodeName,
			home: homeOf(node),
			quickRoots: buildQuickRoots(viewOf(node)?.checkouts, homeOf(node)),
			...(listFolders ? { listFolders } : {}),
			...(onPickNative ? { onPickNative } : {}),
		};
	};
	const readyListFolders = makeNodeListFolders(readyFiles || undefined);
	const readyDraftPickNative = ready
		? makeNativeDirectoryPicker(viewOf(ready.info.id), localNodeIdentity, desktopBridge, {
				title: `Choose working directory on ${ready.info.name}`,
				buttonLabel: "Select Folder",
			})
		: undefined;

	const activeWorkspaceTab = workspace ? activeTab(workspace) : undefined;
	const activeAgentRunState = activeAgentInfo ? (activeAgentThread?.runState ?? activeAgentInfo.runState) : undefined;
	const activeAgentRunning = isAgentRunning(activeAgentRunState);
	const canAgent = Boolean(ready && client?.capabilities(ready.info.id).has("agent"));
	const canRtc = Boolean(ready && client?.capabilities(ready.info.id).has("rtc"));
	const sidebarShown = domain !== "fleet" && layout.railOpen;

	const singleGroupTabs: readonly WorkspaceTab[] = (() => {
		if (!workspace) return [];
		const groupIds = Object.keys(workspace.groups);
		if (groupIds.length !== 1) return [];
		const onlyGroup = workspace.groups[groupIds[0]!];
		return onlyGroup ? onlyGroup.tabOrder.map((id) => workspace.tabs[id]).filter((tab): tab is WorkspaceTab => tab !== undefined) : [];
	})();
	const isSingleGroupCode =
		domain === "agents" &&
		layout.majorMode === "code" &&
		Boolean(workspace) &&
		Object.keys(workspace!.groups).length === 1 &&
		activeWorkspaceTab?.kind !== "terminal";

	const companionSessions = buildCompanionSessions(ready, place, placeFor, whereOf);
	const desktopSidebarNodes = buildDesktopSidebarNodes(snapshot, client);
	const { currentPlacePath, currentPlaceLabel } = resolvePlaceHeaderLabel(place, rail);
	const codeBranch =
		(changesView.status === "ready" ? changesView.branch : undefined) ??
		(place ? rail?.places.get(place)?.worktree.meta : undefined);
	const codeChangedCount = changedFiles?.count ?? 0;

	return (
		<AgentStreamProvider value={client}>
			<MarkdownFileOpenerContext.Provider value={ready ? onOpenMarkdownFile : undefined}>
				<WorkspaceFrame
				darwinDesktop={darwinDesktop}
				activityRail={activityRail}
				sidebar={
					sidebarShown ? (
						<WorkspaceSidebar
							client={client}
							snapshot={snapshot}
							darwinDesktop={darwinDesktop}
							ready={ready}
							readyFiles={readyFiles}
							editors={editors}
							workspace={workspace}
							nodeId={nodeId}
							place={place}
							home={home}
							root={root}
							roots={roots}
							changesView={changesView}
							activeId={cmd.activeId}
							railNodes={railNodes}
							homeOf={homeOf}
							agentMap={agentMap}
							inbox={inbox}
							selectedKey={selectedKey}
							canAgent={canAgent}
							agentCtrl={agentCtrl}
							surfaces={surfaces}
							terminalCtrl={terminalCtrl}
							serverWorkspaces={serverWorkspaces}
							botsCtrl={botsCtrl}
							cloudCtrl={cloudCtrl}
							chatroomsCtrl={chatroomsCtrl}
							onSelectPikaSection={cmd.handleSelectPikaSection}
							onRoot={(next) => setPicked({ key: rootKey, root: next })}
							onOpenChange={(change) => ready && terminalCtrl.openChange(ready.info.id, change)}
							onRefreshChanges={() => void changes?.refresh()}
							onOpenFile={(path, how) => ready && terminalCtrl.openEditor(ready.info.id, fileTab(path, how === "preview"), { focus: true })}
							onOpenSearchMatch={(path, at, how) =>
								ready && terminalCtrl.openEditor(ready.info.id, fileTab(path, how === "preview"), { focus: true, at })
							}
							onAddToChat={(selection) => surfaces.addCodeSelectionToChat(selection)}
							desktopSidebarNodes={desktopSidebarNodes}
							onSelectDesktopNode={(nextNodeId) => {
								surfaces.setDesktopNodeId(nextNodeId);
								if (latest.current.nodeId !== nextNodeId) navigate(workspaceUrl(nextNodeId));
							}}
							onHoverInbox={setHovering}
							onSelectAgent={(key) => void cmd.goKey(key, agentMap.get(key)?.place)}
							onSelectNode={openMachineOverview}
							onSelectPlace={(node, next) => {
								shell.setMachineOverviewNodeId(null);
								hub.get(node).setActive(next);
								revealed.current = undefined;
								navigate(workspaceUrl(node));
							}}
							onClosePane={(key) => {
								const found = terminalCtrl.paneTabOf(key);
								if (found?.agentId) hub.get(found.node).update(found.place, (current) => closeTab(current, found.tabId));
							}}
							onKillAgentOrTerminal={(key, confirm) => {
								const agent = agentMap.get(key);
								if (!agent) return;
								if (confirm) shell.setKilling({ node: agent.node.info.id, agent: agent.agent });
								else void shell.runOptimistic(() => client!.stopAgent(agent.node.info.id, agent.agent.agentId));
							}}
							onOpenWorkspaceChatroom={cmd.handleOpenWorkspaceChatroom}
						/>
					) : undefined
				}
				topStrip={
					domain === "bots" || domain === "chatrooms" || (domain === "conversations" && sidebarShown) ? undefined : (
						<WorkspaceTopBar
							client={client}
							darwinDesktop={darwinDesktop}
							sidebarShown={sidebarShown}
							badge={badge}
							onSelectMajorMode={cmd.selectMajorMode}
							ready={ready}
							place={place}
							home={home}
							currentPlaceLabel={currentPlaceLabel}
							currentPlacePath={currentPlacePath}
							placeMenuOpen={placeMenu.openFor === "Worktrees"}
							openPlaceMenu={cmd.openPlaceMenu}
							activeWorkspaceTab={activeWorkspaceTab}
							activeAgentInfo={activeAgentInfo}
							activeAgentThread={activeAgentThread}
							activeAgentRunState={activeAgentRunState}
							activeAgentRunning={activeAgentRunning}
							projectTerminals={projectTerminals}
							onScreenInfo={onScreenInfo}
							canAgent={canAgent}
							canRtc={canRtc}
							isSingleGroupCode={isSingleGroupCode}
							singleGroupTabs={singleGroupTabs}
							activeId={cmd.activeId}
							editorSnapshot={editorSnapshot}
							resolvedBoundAgentId={resolvedBoundAgentId}
							surfaces={surfaces}
							agentCtrl={agentCtrl}
							cloudCtrl={cloudCtrl}
							terminalCtrl={terminalCtrl}
							openBrowserTab={openBrowserTab}
							openDesktopTab={openDesktopTab}
							newTerminal={newTerminal}
						/>
					)
				}
				overlays={
					<WorkspaceDialogsLayer
						api={api}
						client={client}
						hub={hub}
						snapshot={snapshot}
						darwinDesktop={darwinDesktop}
						aggregatedModelProviders={aggregatedModelProviders}
						refreshAllModels={refreshAllModels}
						permission={permission}
						requestPermission={requestPermission}
						rendererFallback={rendererFallback}
						healthVersion={health.data?.version}
						healthRevision={health.data?.revision}
						navigate={navigate}
						signOut={signOut}
						placeMenuNode={placeMenu.menu}
						ready={ready}
						readyFiles={readyFiles}
						onScreenInfo={onScreenInfo}
						place={place}
						roots={roots}
						home={home}
						railNodes={railNodes}
						agentMap={agentMap}
						modelCatalogs={modelCatalogs}
						viewOf={viewOf}
						checkoutOf={checkoutOf}
						homeOf={homeOf}
						folderPickerProps={folderPickerProps}
						nodeClient={nodeClient}
						openPlace={openPlace}
						openEditor={terminalCtrl.openEditor}
						cloudConversations={cloudCtrl.enabled ? cloudCtrl.conversations : []}
						relayOn={relayOn}
						onSelectThread={(key) => {
							if (domain !== "agents") {
								shell.setDomain("agents");
								shell.setLayout({ domain: "agents", majorMode: "agent", railOpen: true });
							} else if (layout.majorMode !== "agent") {
								cmd.selectMajorMode("agent");
							}
							void cmd.goKey(key, agentMap.get(key)?.place);
						}}
						onSelectConversation={(id) => {
							cloudCtrl.selectConversation(id);
							if (domain !== "conversations") cmd.handleSelectDomain("conversations");
						}}
						onSelectChatroom={cmd.handleSelectChatroom}
						onOpenChatrooms={() => cmd.handleSelectDomain("chatrooms")}
						newTerminal={newTerminal}
						handleConnectProvider={handleConnectProvider}
						refreshWorkspaces={serverWorkspaces.refreshWorkspaces}
						workspaceSyncSeqRef={serverWorkspaces.workspaceSyncSeqRef}
						setAgentWorkspaceOverrides={serverWorkspaces.setAgentWorkspaceOverrides}
						onConfirmRemoveProject={terminalCtrl.executeRemoveProject}
					/>
				}
			>
				<WorkspaceMainCanvas
					client={client}
					snapshot={snapshot}
					selected={selected}
					ready={ready}
					readyFiles={readyFiles}
					readyListFolders={readyListFolders}
					readyDraftPickNative={readyDraftPickNative}
					home={home}
					place={place}
					placeRoot={placeRoot}
					workspace={workspace}
					activeWorkspaceTab={activeWorkspaceTab}
					editors={editors}
					editorSnapshot={editorSnapshot}
					slots={slots}
					registry={registry}
					agentsMap={agentsMap}
					modelCatalogs={modelCatalogs}
					theme={theme}
					lingerWarning={lingerWarning}
					canAgent={canAgent}
					workspaces={serverWorkspaces.workspaces}
					onCreateWorkspace={() => shell.setCreatingWorkspace(true)}
					changedFileItems={changedFileItems}
					projectTerminals={projectTerminals}
					onNewProjectTerminal={ready && place ? () => newTerminal(ready.info.id, place) : undefined}
					onSelectChangedFile={onSelectChangedFile}
					onOpenChangesSidebar={() => openCodeSidebar("changes")}
					{...(place ? { onOpenPlaceMenu: cmd.openPlaceMenu } : {})}
					onSelectSurfaceChip={(chip) => {
						if (!ready || !chip.file) return;
						if (layout.majorMode !== "code") openCodeSidebar("files");
						terminalCtrl.openEditor(ready.info.id, fileTab(chip.file, false), {
							focus: true,
							...(chip.startLine ? { at: { line: chip.startLine, column: 1 } } : {}),
						});
					}}
					{...(codeBranch ? { codeBranch } : {})}
					codeChangedCount={codeChangedCount}
					onSelectChatroom={cmd.handleSelectChatroom}
					onOpenMemory={cmd.handleOpenMemory}
					onConnectProvider={handleConnectProvider}
					onRefreshChanges={() => void changes?.refresh()}
					onLayout={onLayout}
					mintIceServers={mintIceServers}
					resolvedBoundAgentId={resolvedBoundAgentId}
					boundAgentInfo={boundAgentInfo}
					boundAgentThread={boundAgentThread}
					boundAgentRunning={boundAgentRunning}
					codeDrawerTerminal={codeDrawerTerminal}
					companionWidth={companionWidth}
					setCompanionWidth={setCompanionWidth}
					companionSessions={companionSessions}
					selectMajorMode={cmd.selectMajorMode}
					agentCtrl={agentCtrl}
					botsCtrl={botsCtrl}
					cloudCtrl={cloudCtrl}
					chatroomsCtrl={chatroomsCtrl}
					sidebarShown={sidebarShown}
					darwinDesktop={darwinDesktop}
					surfaces={surfaces}
					terminalCtrl={terminalCtrl}
					relayOn={relayOn}
					needs={inbox.layout.needs.length}
					failed={inbox.layout.failed.length}
					working={inbox.layout.working.length}
					{...(permission === "default" && snapshot.nodes.length > 0 ? { onNotify: requestPermission } : {})}
					rendererFallback={rendererFallback}
					healthVersion={health.data?.version}
					healthRevision={health.data?.revision}
					onSelectNode={openMachineOverview}
					onSelectAgent={(key) => void cmd.goKey(key, agentMap.get(key)?.place)}
					onStopAgent={(targetNodeId, targetAgentId) => {
						if (!client) return;
						void shell.runOptimistic(() => client.stopAgent(targetNodeId, targetAgentId));
					}}
					onNewTerminal={(targetNodeId, targetPlace) => {
						const resolvedPlace = targetPlace ?? hub.get(targetNodeId).active ?? OTHER;
						newTerminal(targetNodeId, resolvedPlace);
					}}
					onSelectCheckout={(targetNodeId, checkout) => {
						const mainWt = checkout.worktrees?.find((w) => w.isMain) ?? checkout.worktrees?.[0];
						const targetPlace = mainWt ? placeKey(checkout.id, mainWt.path) : OTHER;
						shell.setMachineOverviewNodeId(null);
						hub.get(targetNodeId).setActive(targetPlace);
						revealed.current = undefined;
						navigate(workspaceUrl(targetNodeId));
					}}
				/>
			</WorkspaceFrame>
			</MarkdownFileOpenerContext.Provider>
		</AgentStreamProvider>
	);
}
