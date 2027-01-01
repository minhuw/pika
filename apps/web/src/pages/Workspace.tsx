import type { DocumentsClient } from "@pika/documents";
import { useQuery } from "@tanstack/react-query";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { Navigate, useHref, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { useShallow } from "zustand/react/shallow";
import { useBotConversations } from "../cloud/useBotConversations";
import { cloudConversationTitle, useCloudConversations } from "../cloud/useCloudConversations";
import { LateFailure } from "../components/LateFailure";
import { useSigningOut, useSignOut } from "../components/Layout";
import { MarkdownFileOpenerContext, type MarkdownFileTarget } from "../components/Markdown";
import { isProjectRoomVisible } from "../components/messenger/helpers";
import { Callout } from "../components/ui";
import type { DocumentAgents, DocumentKeys } from "../documents/host";
import { useApi } from "../lib/api";
import { CloudApiClient } from "../lib/cloud";
import { getDesktopBridge, useDesktop } from "../lib/desktop";
import { roomReturnOf } from "../lib/documentRefs";
import { late } from "../lib/late";
import { askBeforeLeaving } from "../lib/leaveGuard";
import { latePart, useLate } from "../lib/onDemand";
import {
	cloudCapabilitiesOf,
	cloudModeOf,
	hasCloudBotsFeature,
	hasCloudConversationsFeature,
	hasNodesFeature,
	hasWorkspaceFeature,
	RELAY_ROOMS_KEY,
	useDocumentsReachable,
	useHealth,
} from "../lib/relay";
import { applyThemePreference, readThemePreference, useAppliedTheme, useTheme } from "../lib/theme";
import { AgentReadContext, useAgentReads } from "../nodes/agentReads";
import { useAttentionAlerts, useBotAlerts } from "../nodes/bot-alerts";
import { needYou } from "../nodes/chrome/ActivityRail";
import { WorkspaceTopStrip } from "../nodes/chrome/Chrome";
import { CLIENT_SETTINGS_SECTIONS } from "../nodes/chrome/ClientSettingsView";
import { CommandPalette, toggleCommandPalette } from "../nodes/chrome/CommandPalette";
import {
	type CommandPaletteItem,
	GROUP_ACTIONS,
	GROUP_AGENTS,
	GROUP_BOTS,
	GROUP_CONVERSATIONS,
	GROUP_DOCUMENTS,
	GROUP_NODES,
	GROUP_ROOMS,
	GROUP_SETTINGS,
} from "../nodes/chrome/commandPaletteItems";
import { buildQuickRoots, makeNativeDirectoryPicker, makeNodeListFolders } from "../nodes/chrome/folderPickerWiring";
import { useMenu } from "../nodes/chrome/Menu";
import type { SwitcherEntry } from "../nodes/chrome/ModeArcSwitcher";
import { agentLabel, nodeHasCapability, paneSession } from "../nodes/client";
import { comesBack } from "../nodes/client/trust";
import { type AgentModelProviderCatalog, sanitize, type TerminalInfo } from "../nodes/contract";
import { KeptTextBar } from "../nodes/KeptTextBar";
import { getLspBridge, subscribeLspBridge } from "../nodes/lsp-bridge-handle";
import { projectPlace, useMessageDrafts } from "../nodes/message-drafts";
import { EnsureWorkspaceRuntime, NodesClientFactory, useWorkspaceRuntime } from "../nodes/runtime";
import { railAgents, useInbox } from "../nodes/workspace/AgentRail";
import { AgentStreamProvider } from "../nodes/workspace/AgentStreamContext";
import { DEFAULT_COMPANION_WIDTH } from "../nodes/workspace/CompanionAgentPane";
import { resolveTurnRunState } from "../nodes/workspace/cloudCollaboration";
import type { CollaborationPeer } from "../nodes/workspace/collaboration";
import type { FloatingHighlightsTerminalItem } from "../nodes/workspace/FloatingHighlightsCard";
import type { FileAgents, FileAgentTarget } from "../nodes/workspace/fileAgents";
import { fileChip } from "../nodes/workspace/fileReview";
import { agentInboxKey, inboxKey, shortAgo } from "../nodes/workspace/inbox";
import { loadSessionMajorMode, saveSessionMajorMode } from "../nodes/workspace/majorMode";
import {
	type AgentTab,
	activeTab,
	addTab,
	closeTab,
	diffTab,
	fileTab,
	lspTargetTab,
	terminalTab,
	type WorkspaceTab,
} from "../nodes/workspace/model";
import { ProjectManagerDialog } from "../nodes/workspace/ProjectManagerDialog";
import {
	placeKey,
	placeOfTerminal,
	placePath,
	placeWords,
	projectTerminalsFor,
	type RailNode,
	railNode,
	splitPlace,
} from "../nodes/workspace/places";
import { loadAgentProjectBindings, saveAgentProjectBinding } from "../nodes/workspace/projectContext";
import { SlotRegistry } from "../nodes/workspace/slots";
import { agentMark, markLabel } from "../nodes/workspace/status";
import { OTHER } from "../nodes/workspace/store";
import { chatComposerShown, fillActiveChatComposer } from "../nodes/workspace/surfaceContext";
import { selectWorkspaceContent } from "./workspace/shellSelectors";
import {
	cloudConversationWorkspaceUrl,
	documentWorkspaceUrl,
	enrolCommand,
	isAgentRunning,
	type WorkspaceRouteView,
	WorkspaceShellStore,
	workspaceUrl,
} from "./workspace/store";
import { type LatestWorkspaceRefs, useAgentWorkspaceActions, useServerWorkspaces } from "./workspace/useAgentWorkspaceActions";
import { useAlertLinks } from "./workspace/useAlertLinks";
import { useBotsWorkspace } from "./workspace/useBotsWorkspace";
import { useChatroomsWorkspace } from "./workspace/useChatroomsWorkspace";
import { useDocumentAgents, useDocumentMachines } from "./workspace/useDocumentAgents";
import {
	buildCompanionSessions,
	buildDesktopSidebarNodes,
	collectKnownReposFromSnapshot,
	EMPTY_EDITORS_SNAPSHOT,
	filesInFront,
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
import { useTerminalPaneActions } from "./workspace/useTerminalPaneActions";
import { useWorkspaceCommands } from "./workspace/useWorkspaceCommands";
import { CompanionDock, WorkspaceFrame, WorkspaceMainCanvas } from "./workspace/WorkspaceCanvas";
import { useSidebarColumn, useWorkspaceShell, useWorkspaceShellSelector, WorkspaceShellProvider } from "./workspace/WorkspaceContext";
import { ClientSettingsOverlay, WorkspaceDialogsLayer } from "./workspace/WorkspaceDialogsLayer";
import { WorkspaceConnectionError, WorkspaceFallback } from "./workspace/WorkspaceFallback";
import { WorkspaceSidebar } from "./workspace/WorkspaceSidebars";
import { PaneHeading, WorkspaceActivityRail, WorkspaceTopBar } from "./workspace/WorkspaceTopBar";

// The document engine and every mode load with the first document, not with the workspace.
const documents = late(() =>
	Promise.all([import("../documents/client"), import("../documents/DocumentsWorkspace")]).then(([{ documentsClientFor }, view]) => ({
		documentsClientFor,
		...view,
	})),
);
// The clients of documents load on their own outside the documents view, for the command palette.
const loadDocumentsClient = late(() => import("../documents/client"));
// Drawn only after `documents` has loaded, so a failure is told inside the frame of the workspace.
const DocumentsWorkspace = latePart(() => documents().then((module) => module.DocumentsWorkspace));

export { enrolCommand, hasDirtyEditorTab, NodesClientFactory, PaneHeading };

const normalizeWorktreePath = (path: string): string => path.replace(/\\/g, "/").replace(/\/+$/, "");

export function WorkspacePage() {
	return (
		<EnsureWorkspaceRuntime>
			<WorkspacePageInner />
		</EnsureWorkspaceRuntime>
	);
}

function WorkspacePageInner() {
	const health = useHealth();
	const { documents, failure } = useDocumentsReachable();
	useTheme();
	const { pathname } = useLocation();
	const routeView: WorkspaceRouteView =
		pathname === "/workspace/active"
			? "active"
			: pathname === "/workspace/chatrooms" || pathname.startsWith("/workspace/chatrooms/")
				? "chatrooms"
				: pathname === "/workspace/cloud" || pathname.startsWith("/workspace/cloud/")
					? "cloud"
					: pathname === "/workspace/documents" || pathname.startsWith("/workspace/documents/")
						? "documents"
						: "workspace";
	const isFallback =
		(routeView === "workspace" || routeView === "cloud" || (routeView === "documents" && !documents)) && !hasWorkspaceFeature(health.data);
	if (isFallback) return <WorkspaceFallback documents={documents} failure={failure} />;
	if (routeView === "documents" && !documents) return <Navigate to="/workspace" replace />;
	if (routeView === "workspace" && documents && !hasNodesFeature(health.data) && !hasCloudConversationsFeature(health.data)) {
		return <Navigate to={documentWorkspaceUrl()} replace />;
	}
	return <NodesWorkspace routeView={routeView} documentsEnabled={documents} />;
}

function NodesWorkspace({ routeView, documentsEnabled }: { routeView: WorkspaceRouteView; documentsEnabled: boolean }) {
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
			<NodesWorkspaceContent routeView={routeView} documentsEnabled={documentsEnabled} />
		</WorkspaceShellProvider>
	);
}

const DOMAIN_OF_ROUTE = { active: "fleet", chatrooms: "chatrooms", cloud: "conversations", documents: "documents" } as const;

function NodesWorkspaceContent({ routeView, documentsEnabled }: { routeView: WorkspaceRouteView; documentsEnabled: boolean }) {
	const shell = useWorkspaceShell();
	const { layout, domain, codeTermOpen, busy } = useWorkspaceShellSelector(useShallow(selectWorkspaceContent));
	const actionError = useWorkspaceShellSelector((state) => (state.domain === "documents" ? state.actionError : null));
	const { client, ensureClient, hub, recentTerminals, editors: editorStores, attention: attentionCtrl } = useWorkspaceRuntime();
	useEffect(() => {
		if (!client) ensureClient();
	}, [client, ensureClient]);

	const desktop = useDesktop();
	const darwinDesktop = desktop.bridge?.platform === "darwin";
	const signOut = useSignOut();
	const health = useHealth();
	const relayOn = health.data?.features?.includes("relay") ?? false;
	const cloudEnabled = hasCloudConversationsFeature(health.data);
	const cloudBotsAvailable = health.data ? hasCloudBotsFeature(health.data) : undefined;
	const cloudCapabilities = useMemo(() => cloudCapabilitiesOf(health.data), [health.data]);
	const cloudMode = useMemo(() => cloudModeOf(health.data), [health.data]);
	const snapshot = useSnapshot(client);
	const navigate = useNavigate();
	const { pathname, search, state: routeState } = useLocation();
	const theme = useAppliedTheme();
	const { node: routeNodeId, terminal: routeTerminal, conversationId: routeCloudId, documentId } = useParams();
	const [searchParams, setSearchParams] = useSearchParams();
	const resumeSessionId = searchParams.get("resume");
	// A document belongs to no node, so its docked agent picks one: the owner's choice, the node last shown, or any that is up.
	const [documentNodeId, setDocumentNodeId] = useState<string>();
	// An open document's composer belongs to its session even if another
	// machine is online. Use only sessions still present in the snapshot:
	// removing a machine or archiving the session must release the binding.
	const [attached, setAttached] = useState<{ documentId: string; node: string; agent: string }>();
	const retained =
		attached && attached.documentId === documentId && routeView === "documents"
			? snapshot.nodes.find(
					(item) => item.info.id === attached.node && item.agents?.some((a) => a.agentId === attached.agent && !a.archived),
				)
			: undefined;
	const lastNodeIdRef = useRef(routeNodeId);
	if (routeNodeId) lastNodeIdRef.current = routeNodeId;
	const isReady = (id: string | undefined) => snapshot.nodes.some((item) => item.info.id === id && item.link.kind === "ready");
	const nodeId =
		routeNodeId ??
		(routeView === "documents"
			? (retained?.info.id ??
				[documentNodeId, lastNodeIdRef.current].find(isReady) ??
				snapshot.nodes.find((item) => item.link.kind === "ready")?.info.id)
			: undefined);
	const selected = snapshot.nodes.find((item) => item.info.id === nodeId);

	const lastWorkspacePathRef = useRef<string>(routeView === "workspace" ? `${pathname}${search}` : "/workspace");
	if (routeView === "workspace") lastWorkspacePathRef.current = `${pathname}${search}`;

	const lastDocumentsPathRef = useRef(documentWorkspaceUrl());
	if (routeView === "documents") lastDocumentsPathRef.current = pathname;
	const documentKeysRef = useRef<DocumentKeys>({});

	const prevRouteViewRef = useRef<WorkspaceRouteView>(routeView);
	useEffect(() => {
		const prev = prevRouteViewRef.current;
		prevRouteViewRef.current = routeView;
		if (routeView === "chatrooms") shell.setDomain("chatrooms");
		else if (routeView === "active") shell.setDomain("fleet");
		else if (routeView === "cloud") {
			shell.setDomain("conversations");
		} else if (routeView === "documents") shell.setDomain("documents");
		// Leaving a route's own domain lands on Agents, unless what navigated here already chose another one.
		else if (prev !== "workspace" && shell.getState().domain === DOMAIN_OF_ROUTE[prev]) shell.setDomain("agents");
	}, [routeView, shell]);
	// Back pressed before the page that was navigated to is rendered: the route never changes here, but the domain already did.
	const renderedHref = useHref(pathname);
	useEffect(() => {
		if (routeView === "workspace") return;
		const onPopState = () => {
			if (window.location.pathname === renderedHref) shell.setDomain(DOMAIN_OF_ROUTE[routeView]);
		};
		window.addEventListener("popstate", onPopState);
		return () => window.removeEventListener("popstate", onPopState);
	}, [renderedHref, routeView, shell]);
	useEffect(() => {
		if (resumeSessionId) shell.setDomain("agents");
	}, [resumeSessionId, shell]);

	const placeMenu = useMenu();
	const { editorFor, peekEditor } = useEditors(editorStores, client);
	const kept = useSyncExternalStore(editorStores.subscribeKept, editorStores.getKept);
	const hubVersion = useSyncExternalStore(hub.subscribe, hub.getVersion);
	// A string, so that it is the same as long as the tabs in front are.
	const frontFiles = useSyncExternalStore(hub.subscribe, () => (nodeId ? filesInFront(hub.get(nodeId)).join("\n") : ""));
	const registry = useMemo(() => new SlotRegistry(), []);
	const rendererFallback = useSyncExternalStore(registry.subscribeRenderers, registry.fallback);
	const api = useApi();
	const {
		keys,
		keysVersion,
		presentation,
		projects: workspaceProjects,
		logicalProjects,
		createLogicalProject,
		updateLogicalProject,
		deleteLogicalProject,
		linkRepo,
		unlinkRepo,
	} = useWorkspaceProjects(api, snapshot);
	const [projectManagerOpen, setProjectManagerOpen] = useState(false);
	const [agentProjectByKey, setAgentProjectByKey] = useState<Record<string, string | null>>(() => loadAgentProjectBindings());
	const rememberAgentProject = useCallback((targetNodeId: string, agentId: string, projectId: string | null) => {
		const key = `${targetNodeId}:${agentId}`;
		setAgentProjectByKey((prev) => (prev[key] === projectId ? prev : saveAgentProjectBinding(prev, key, projectId)));
	}, []);
	const knownProjectRepos = useMemo(() => collectKnownReposFromSnapshot(snapshot, keys), [snapshot, keys, keysVersion]);
	const serverWorkspaces = useServerWorkspaces({ api, client, snapshot, domain, shell });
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
	const botsCloudClient = useMemo(() => new CloudApiClient(api), [api]);
	const botConversations = useBotConversations({
		client: botsCloudClient,
		enabled: cloudEnabled && cloudBotsAvailable === true && domain === "bots",
	});
	// Until there is a client the feed is empty without having been asked, and must not pass for `nothing waits`.
	const botAttention = client ? attentionCtrl : undefined;
	const botsCtrl = useBotsWorkspace({
		api,
		client,
		snapshot,
		domain,
		...(cloudBotsAvailable !== undefined ? { cloudBotsAvailable } : {}),
		...(cloudCtrl.models?.providers ? { cloudProviders: cloudCtrl.models.providers } : {}),
		...(botAttention ? { attention: botAttention } : {}),
		liveConversations: botConversations,
	});
	const chatroomsCtrl = useChatroomsWorkspace({ enabled: domain === "chatrooms", baseRoute: "/workspace/chatrooms", snapshot });
	// `?bot=` opens a bot's chat (an alert's click, a link in a room). It is taken out again, so the next one counts.
	const linkedBot = searchParams.get("bot");
	const { openBot } = botsCtrl;
	useEffect(() => {
		if (!linkedBot) return;
		shell.closeClientSettings();
		shell.setDomain("bots");
		shell.setLayout({ domain: "bots", railOpen: true });
		openBot(linkedBot);
		setSearchParams(
			(current) => {
				const next = new URLSearchParams(current);
				next.delete("bot");
				return next;
			},
			{ replace: true },
		);
	}, [linkedBot, openBot, setSearchParams, shell]);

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

	const handleConnectProvider = useCallback((_targetNodeId?: string, _providerId?: string) => shell.openClientSettings("models"), [shell]);

	const latest = useRef<LatestWorkspaceRefs>({ snapshot, railNodes, nodeId: routeNodeId, routeTerminal, domain });
	latest.current = { snapshot, railNodes, nodeId: routeNodeId, routeTerminal, domain };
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
		if (shell.getState().phoneSheet === "sidebar") shell.setPhoneSheet(null);
		hub.get(node).setActive(next);
		revealed.current = undefined;
		if (latest.current.nodeId !== node) navigate(workspaceUrl(node));
	};

	const newTerminal = useCallback(
		(node: string, targetPlace: string, groupId?: string, argv?: string[]) =>
			void shell.run(async () => {
				if (!client) return;
				if (shell.getState().phoneSheet === "sidebar") shell.setPhoneSheet(null);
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
			// Machine navigation always lands in the agents domain so agent/terminal/checkout
			// actions (which clear the overview) land on visible targets. A Fleet origin is
			// remembered only so the sidebar keeps Fleet highlighted while the overview shows.
			const fromFleet = domain === "fleet";
			if (domain !== "agents") shell.setDomain("agents");
			if (layout.majorMode !== "agent") shell.setLayout({ domain: "agents", majorMode: "agent" });
			shell.setMachineOverview(targetNodeId, fromFleet);
			revealed.current = undefined;
			navigate(workspaceUrl(targetNodeId));
		},
		[domain, layout.majorMode, navigate, shell],
	);
	// --- Active screen state ---------------------------------------------------------------------------------

	const connected = client && selected && selected.link.kind === "ready" ? selected : undefined;
	// A document on the screen stays while its node is away: what is typed is kept, and saved when the node is back.
	const lastReadyRef = useRef(connected);
	if (connected) lastReadyRef.current = connected;
	const held =
		!connected && lastReadyRef.current?.info.id === nodeId && selected && comesBack(selected.link) ? lastReadyRef.current : undefined;
	// Not beside a cloud document, where no file is on the screen: its dock has a draft of its own for a machine that is away.
	const holdsDocument =
		held !== undefined &&
		domain !== "documents" &&
		(peekEditor(held.info.id)
			?.getSnapshot()
			.tabs.some((tab) => tab.kind === "file" && tab.document !== undefined) ??
			false);
	const ready = connected ?? (holdsDocument ? held : undefined);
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
		onRememberAgentProject: rememberAgentProject,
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
	const boundAgentRunning = isAgentRunning(
		boundAgentInfo ? resolveTurnRunState(boundAgentThread?.runState, boundAgentInfo.runState) : undefined,
	);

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

	const reads = useAgentReads(snapshot, api, health.data, botsCtrl.bots);

	const agents = useMemo(
		() =>
			railAgents(snapshot.nodes, placeFor, whereOf).map((item) => {
				const unread = reads.unread.get(item.key);
				return unread ? { ...item, unread } : item;
			}),
		[snapshot, railNodes, placeFor, whereOf, reads.unread],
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

	const { changes, changesView, changedFiles, allChanges, changedFileItems, worktreeDiffStat, worktreeTop } = usePlaceChanges({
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
		// The page of a machine shows in this mode only, and choosing the machine changes the session, too.
		if (shell.getState().machineOverviewNodeId) return;
		const remembered = loadSessionMajorMode(activeSessionKey);
		if (remembered !== layout.majorMode) shell.setLayout({ majorMode: remembered });
	}, [activeSessionKey, layout.majorMode, shell]);

	const drafts = useMessageDrafts();
	const answersKept = useSyncExternalStore(
		drafts?.answers.all.subscribe ?? noopSubscribe,
		() => (drafts?.answers.all.get().length ?? 0) > 0,
	);
	// Answers go with their question, also when it was answered in another place.
	useEffect(() => {
		if (!answersKept) return;
		const listed = snapshot.nodes.filter((view) => view.link.kind === "ready" && view.agentsListed);
		drafts?.answers.settle(
			listed.flatMap((view) => view.agents ?? []),
			(agentId, requestId) =>
				listed.some((view) =>
					view.agentThreads?.get(agentId)?.resolvedApprovals?.some((item) => item.requestId === requestId && item.phase === "in_flight"),
				),
		);
	}, [answersKept, drafts, snapshot]);

	const front = domain === "agents" && layout.majorMode === "agent" && workspace ? activeTab(workspace) : undefined;
	const composerAgent =
		front?.kind === "draft"
			? undefined
			: front?.kind === "agent"
				? front.agentId
				: agentCtrl.companionDraft
					? undefined
					: boundAgentInfo?.agentId;
	const composerPlace =
		ready &&
		(composerAgent
			? { node: ready.info.id, conversation: composerAgent }
			: projectPlace(ready.info.id, ready.checkouts ?? [], (front?.kind === "draft" ? front.initialCwd : undefined) ?? placeRoot));

	const surfaces = useSurfaceModes({
		draftPlace: composerPlace,
		shell,
		files: readyFiles,
		draft: agentCtrl.companionDraft,
		snapshot,
		ready,
		domain,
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
		setPicked,
		pushBrowserConsoleError: surfaces.pushBrowserConsoleError,
		nodeClient,
	});

	// After the tabs were brought in line with the node's list, which would close the tab again.
	const attentionLink = useAlertLinks({
		params: searchParams,
		routeNodeId,
		routeTerminal,
		client,
		snapshot,
		shell,
		navigate,
		revealed,
		showAgent: agentCtrl.showAgent,
		keepArchived: terminalCtrl.keepArchived,
	});
	// The click on a notification can come while the settings of a Bot hold something unsaved.
	const openAlert = useCallback((url: string) => askBeforeLeaving(() => navigate(url)), [navigate]);
	usePaneAlerts(snapshot, openAlert, inbox.layout.working.length, reads.store, reads.unread);
	useBotAlerts(snapshot, client, openAlert);
	useAttentionAlerts(attentionCtrl.openItems, openAlert);

	const cmd = useWorkspaceCommands({
		shell,
		client,
		hub,
		navigate,
		routeView,
		documentsEnabled,
		lastDocumentsPathRef,
		documentKeysRef,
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
		agentOf,
		showPane: terminalCtrl.showPane,
		showAgent: agentCtrl.showAgent,
		openDraftThread: agentCtrl.openDraftThread,
		newTerminal,
		openCodeSidebar,
		toggleCommandPalette: () => toggleCommandPalette(setCommandPaletteOpen),
	});
	const selectManagedAgentByPeer = useCallback(
		(peer: CollaborationPeer, targetName?: string): boolean => {
			for (const view of snapshot.nodes) {
				const match = view.agents?.find((agent) =>
					peer.sessionId
						? agent.sessionId === peer.sessionId || agent.rootSessionId === peer.sessionId
						: Boolean(targetName) && (agent.name === targetName || sanitize(agent.name) === targetName),
				);
				if (!match) continue;
				const key = agentInboxKey(view.info.id, match.agentId);
				if (domain !== "agents") {
					shell.setDomain("agents");
					shell.setLayout({ domain: "agents", majorMode: "agent", railOpen: true });
				} else if (layout.majorMode !== "agent") {
					cmd.selectMajorMode("agent");
				}
				void cmd.goKey(key, agentMap.get(key)?.place);
				return true;
			}
			return false;
		},
		[agentMap, cmd, domain, layout.majorMode, shell, snapshot.nodes],
	);

	const handleSelectPeer = useCallback(
		(peer: CollaborationPeer) => {
			if (selectManagedAgentByPeer(peer)) return;
			if (peer.kind === "bot") {
				const botId =
					peer.botId ?? botsCtrl.bots.find((bot) => (peer.slug && bot.slug === peer.slug) || (peer.name && bot.name === peer.name))?.id;
				if (botId) {
					shell.setDomain("bots");
					shell.setLayout({ domain: "bots", railOpen: true });
					botsCtrl.openBot(botId);
					return;
				}
			}
			if (peer.sessionId) {
				shell.setDomain("chatrooms");
				shell.setLayout({ domain: "chatrooms", railOpen: true });
				navigate(`/workspace/chatrooms?dm=${encodeURIComponent(peer.sessionId)}`);
				return;
			}
			const named = peer.handle?.replace(/^@/, "").trim() || peer.name?.trim();
			if (named && selectManagedAgentByPeer(peer, named)) return;
			shell.setDomain("chatrooms");
			shell.setLayout({ domain: "chatrooms", railOpen: true });
			navigate("/workspace/chatrooms");
		},
		[botsCtrl, navigate, selectManagedAgentByPeer, shell],
	);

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

	const selectSwitcherEntry = (entry: SwitcherEntry) =>
		entry === "documents" ? cmd.handleSelectDomain("documents") : cmd.selectMajorMode(entry);
	const [loadedDocuments, setLoadedDocuments] = useState<{ api: typeof api; client: DocumentsClient }>();
	const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
	const [needsOpenSignal, setNeedsOpenSignal] = useState(0);
	const [needsOpenSignalHandled, setNeedsOpenSignalHandled] = useState(0);
	const { signingOut: paletteSigningOut } = useSigningOut();
	const paletteRoomsQuery = useQuery({
		queryKey: RELAY_ROOMS_KEY,
		queryFn: () => api.relayRooms(),
		enabled: commandPaletteOpen && relayOn && !paletteSigningOut,
		staleTime: 10_000,
	});
	const searchDocuments = useCallback(
		async (query: string) => {
			const { documentsClientFor } = await loadDocumentsClient();
			return (await documentsClientFor(api).list({ ...(query ? { query } : {}), limit: 50 })).items;
		},
		[api],
	);
	const paletteDocumentsQuery = useQuery({
		queryKey: ["documents", "palette", api.url("")],
		queryFn: async () => {
			const { documentsClientFor } = await loadDocumentsClient();
			return documentsClientFor(api).list({ limit: 50 });
		},
		enabled: commandPaletteOpen && documentsEnabled,
		staleTime: 30_000,
	});
	const paletteItems = useMemo<CommandPaletteItem[]>(() => {
		const items: CommandPaletteItem[] = [];
		const themePref = readThemePreference();
		const needsCount = inbox.layout.needs.length + Math.max(botsCtrl.totalBotNeeds, attentionCtrl.openItems.length);
		const newThreadNode =
			ready && client?.capabilities(ready.info.id).has("agent")
				? ready.info.id
				: snapshot.nodes.find((view) => view.link.kind === "ready" && client?.capabilities(view.info.id).has("agent"))?.info.id;
		const newThread = () => {
			if (!newThreadNode) return;
			shell.closeClientSettings();
			cmd.selectMajorMode("agent", { node: newThreadNode, draft: true });
		};
		const newDocument = () => {
			void (async () => {
				try {
					const { documentsClientFor } = await loadDocumentsClient();
					const client = documentsClientFor(api);
					const created = await client.create({ type: "text", title: "Untitled document", idempotencyKey: crypto.randomUUID() });
					shell.closeClientSettings();
					navigate(documentWorkspaceUrl(created.id));
				} catch (error) {
					shell.reportActionError(error);
				}
			})();
		};
		items.push(
			...(newThreadNode
				? [
						{
							id: "action:new-thread",
							group: GROUP_ACTIONS,
							title: "New agent",
							subtitle: "Agent",
							hint: "Agent",
							run: newThread,
						} satisfies CommandPaletteItem,
					]
				: []),
			...(cloudCtrl.enabled
				? [
						{
							id: "action:new-conversation",
							group: GROUP_ACTIONS,
							title: "New Cloud conversation",
							subtitle: "Conversation",
							hint: "Conversation",
							run: () => {
								shell.closeClientSettings();
								cloudCtrl.startNewDraft();
								if (domain !== "conversations") cmd.handleSelectDomain("conversations");
								navigate(cloudConversationWorkspaceUrl());
							},
						} satisfies CommandPaletteItem,
					]
				: []),
			...(documentsEnabled
				? [
						{
							id: "action:new-document",
							group: GROUP_ACTIONS,
							title: "New Document",
							subtitle: "Document",
							hint: "Document",
							run: newDocument,
						} satisfies CommandPaletteItem,
					]
				: []),
			{
				id: "action:open-needs",
				group: GROUP_ACTIONS,
				title: "Open Needs you",
				...(needsCount > 0 ? { subtitle: needYou(needsCount), tone: "yellow" as const, statusLabel: needYou(needsCount) } : {}),
				hint: "Needs you",
				run: () => {
					shell.closeClientSettings();
					shell.setDomain("agents");
					shell.setLayout({ domain: "agents", majorMode: "agent", railOpen: true });
					setNeedsOpenSignal((value) => value + 1);
					const first = inbox.layout.needs[0];
					if (first) void cmd.goKey(first, agentMap.get(first)?.place);
				},
			},
			{
				id: "action:theme-light",
				group: GROUP_ACTIONS,
				title: "Switch theme: Light",
				hint: themePref === "light" ? "Current" : undefined,
				run: () => applyThemePreference("light"),
			},
			{
				id: "action:theme-dark",
				group: GROUP_ACTIONS,
				title: "Switch theme: Dark",
				hint: themePref === "dark" ? "Current" : undefined,
				run: () => applyThemePreference("dark"),
			},
			{
				id: "action:theme-system",
				group: GROUP_ACTIONS,
				title: "Switch theme: System",
				hint: themePref === "system" ? "Current" : undefined,
				run: () => applyThemePreference("system"),
			},
		);
		for (const agent of agents) {
			const mark = agentMark(agent.agent);
			items.push({
				id: `agent:${agent.key}`,
				group: GROUP_AGENTS,
				title: agentLabel(agent.agent),
				...(agent.where ? { subtitle: agent.where } : {}),
				hint: agent.node.info.name,
				tone:
					mark === "waiting"
						? "yellow"
						: mark === "working" || mark === "stale"
							? "blue"
							: mark === "error"
								? "red"
								: mark === "done"
									? "green"
									: "neutral",
				statusLabel: markLabel(mark),
				run: () => {
					shell.closeClientSettings();
					cmd.selectMajorMode("agent", { node: agent.node.info.id, agentId: agent.agent.agentId });
				},
			});
		}
		if (cloudCtrl.enabled) {
			for (const conv of cloudCtrl.conversations) {
				items.push({
					id: `conversation:${conv.id}`,
					group: GROUP_CONVERSATIONS,
					title: cloudConversationTitle(conv),
					subtitle: shortAgo(conv.updatedAt ?? conv.createdAt, Date.now()),
					hint: conv.pinned ? "Pinned" : undefined,
					run: () => {
						shell.closeClientSettings();
						cloudCtrl.selectConversation(conv.id);
						if (domain !== "conversations") cmd.handleSelectDomain("conversations");
						navigate(cloudConversationWorkspaceUrl(conv.id));
					},
				});
			}
		}
		for (const bot of botsCtrl.bots) {
			items.push({
				id: `bot:${bot.id}`,
				group: GROUP_BOTS,
				title: bot.name,
				subtitle: `@${bot.slug}`,
				hint: bot.preset,
				run: () => {
					shell.closeClientSettings();
					shell.setDomain("bots");
					shell.setLayout({ domain: "bots", railOpen: true });
					botsCtrl.openBot(bot.id);
				},
			});
		}
		const docTypeLabel = (type: string): string =>
			({ text: "Text", latex: "LaTeX", typst: "LaTeX", slides: "Slides", table: "Table", diagram: "Diagram", web: "Web page" })[type] ??
			type;
		for (const doc of paletteDocumentsQuery.data?.items ?? []) {
			items.push({
				id: `document:${doc.id}`,
				group: GROUP_DOCUMENTS,
				title: doc.title,
				subtitle: shortAgo(doc.updatedAt, Date.now()),
				hint: docTypeLabel(doc.type),
				run: () => {
					shell.closeClientSettings();
					navigate(documentWorkspaceUrl(doc.id));
				},
			});
		}
		if (relayOn) {
			for (const room of paletteRoomsQuery.data?.items ?? []) {
				if (!isProjectRoomVisible(room)) continue;
				items.push({
					id: `room:${room.name}`,
					group: GROUP_ROOMS,
					title: `#${room.name}`,
					...(room.topic ? { subtitle: room.topic } : {}),
					hint: room.kind,
					run: () => {
						shell.closeClientSettings();
						cmd.handleSelectChatroom(room.name);
					},
				});
			}
		}
		for (const view of snapshot.nodes) {
			const online = view.link.kind === "ready";
			items.push({
				id: `node:${view.info.id}`,
				group: GROUP_NODES,
				title: view.info.name,
				hint: online ? "Online" : "Offline",
				tone: online ? "green" : "neutral",
				statusLabel: online ? "Online" : "Offline",
				run: () => {
					shell.closeClientSettings();
					openMachineOverview(view.info.id);
				},
			});
		}
		for (const section of CLIENT_SETTINGS_SECTIONS) {
			items.push({
				id: `settings:${section.id}`,
				group: GROUP_SETTINGS,
				title: section.label,
				hint: "Settings",
				run: () => shell.openClientSettings(section.id),
			});
		}
		return items;
	}, [
		agentCtrl,
		agents,
		agentMap,
		api,
		botsCtrl,
		client,
		cloudCtrl,
		cmd,
		domain,
		inbox.layout.needs,
		navigate,
		openMachineOverview,
		paletteDocumentsQuery.data,
		paletteRoomsQuery.data,
		place,
		ready,
		relayOn,
		shell,
		snapshot.nodes,
		attentionCtrl.openItems.length,
	]);
	const commandPalette = <CommandPalette open={commandPaletteOpen} onOpenChange={setCommandPaletteOpen} items={paletteItems} />;
	const wantsDocuments = domain === "documents" && documentsEnabled && api !== undefined;
	const documentsPart = useLate(documents, wantsDocuments);
	const documentsModule = documentsPart.value?.is;
	// Never the documents of the server the app was connected to before.
	const documentsClient = loadedDocuments?.api === api ? loadedDocuments.client : undefined;
	useEffect(() => {
		if (!wantsDocuments || !documentsModule || !api) return;
		try {
			setLoadedDocuments({ api, client: documentsModule.documentsClientFor(api) });
		} catch (error) {
			shell.reportActionError(error);
		}
	}, [api, documentsModule, shell, wantsDocuments]);
	// The controller holds either the active or the archived conversations; comments go to active ones.
	const { showArchived, setShowArchived } = cloudCtrl;
	useEffect(() => {
		if (domain === "documents" && showArchived) setShowArchived(false);
	}, [domain, setShowArchived, showArchived]);
	const allowNodeDocuments = useCallback(
		async (node: string) => {
			if (!api) throw new Error("You are not signed in");
			await api.patchNode(node, { documentAccess: true });
		},
		[api],
	);
	const dockAgentId = agentCtrl.companionDraft ? undefined : boundAgentInfo?.agentId;
	const stillAttached = !!retained;
	useEffect(() => {
		if (!documentId || routeView !== "documents" || agentCtrl.companionDraft) {
			setAttached(undefined);
		} else if (layout.companionOpen && readyId && dockAgentId) {
			setAttached((old) =>
				old?.documentId === documentId && old.node === readyId && old.agent === dockAgentId
					? old
					: { documentId, node: readyId, agent: dockAgentId },
			);
		} else if (!stillAttached) {
			setAttached(undefined);
		}
	}, [documentId, routeView, agentCtrl.companionDraft, layout.companionOpen, readyId, dockAgentId, stillAttached]);
	const offlineAgent = !ready && retained ? retained.agents?.find((agent) => agent.agentId === attached?.agent) : undefined;
	const dockNode = ready ?? (offlineAgent ? retained : undefined);
	const documentAgents = useDocumentAgents({
		onAllowNode: allowNodeDocuments,
		client,
		cloud: cloudCtrl,
		snapshot,
		surfaces,
		activeNodeId: dockNode?.info.id,
		activeAgentId: offlineAgent?.agentId ?? dockAgentId,
		onSelect: (node, agentId) => {
			setAttached(undefined);
			setDocumentNodeId(node);
			agentCtrl.setCompanionDraft(false);
			agentCtrl.setBoundAgentByNode((current) => ({ ...current, [node]: agentId }));
		},
	});

	const fileAgents: FileAgents | undefined = ready && {
		targets: documentAgents.targets.map((target): FileAgentTarget => {
			const { id, label, detail, mark, ref } = target;
			const reason =
				ref.nodeId === ready.info.id
					? undefined
					: ref.nodeId
						? `Runs on ${detail ?? "another machine"}, which does not have this file`
						: "Runs in the cloud, where this file does not exist";
			// On one machine its name tells nothing.
			return {
				id,
				label,
				agentId: ref.agentId,
				sessionId: ref.sessionId,
				...(mark ? { mark } : {}),
				...(reason ? { disabledReason: reason } : {}),
			};
		}),
		activeId: documentAgents.activeId,
		ask: async (targetId, selection, remark) => {
			const to = documentAgents.targets.find((each) => each.id === (targetId ?? documentAgents.activeId))?.ref;
			// A failure is told where the remark is, which stays there.
			const chip = await fileChip(readyFiles, selection, to?.agentId ? { agentId: to.agentId, sessionId: to.sessionId } : undefined);
			// At once: the composer that the words go into, and the draft that the chip goes into, belong to the agent chosen here.
			flushSync(() => {
				if (targetId && targetId !== documentAgents.activeId) documentAgents.select(targetId);
				if (layout.majorMode === "agent") openCodeSidebar("files");
				shell.setLayout({ companionOpen: true });
			});
			surfaces.pinSurfaceChip(chip);
			if (!(await chatComposerShown())) return false;
			fillActiveChatComposer(remark);
			return true;
		},
	};

	const documentMachines = useDocumentMachines(client, snapshot, ready?.info.id);
	const openDocumentAgents: DocumentAgents = { ...documentAgents, openAgents: () => cmd.handleSelectDomain("agents") };
	const fromRoom = documentId ? roomReturnOf(routeState) : undefined;
	const inTrash = searchParams.get("trash") === "1";

	const agentsMap = useMemo(() => new Map((ready?.agents ?? []).map((item) => [item.agentId, item])), [ready?.agents]);

	const unifiedAttentionCount = attentionCtrl.openItems.length;
	const waitingAgents = inbox.layout.needs.length + Math.max(botsCtrl.totalBotNeeds, unifiedAttentionCount);
	const failedAgents = inbox.layout.failed.length;
	const column = useSidebarColumn(
		[waitingAgents > 0 && needYou(waitingAgents), failedAgents > 0 && `${failedAgents} failed`].filter(Boolean).join(", "),
	);
	const activityRail = (
		<WorkspaceActivityRail
			snapshot={snapshot}
			cloudEnabled={cloudEnabled}
			documentsEnabled={documentsEnabled}
			botNeeds={botsCtrl.totalBotNeeds}
			botFailed={reads.botFailed}
			botUnread={reads.botUnread}
			attentionCount={unifiedAttentionCount}
			onSelectDomain={cmd.handleSelectDomain}
		/>
	);

	if (domain === "agents" && (snapshot.status === "insecure" || snapshot.status === "failed")) {
		return (
			<>
				<WorkspaceConnectionError
					domain={domain}
					majorMode={layout.majorMode}
					darwinDesktop={darwinDesktop}
					activityRail={activityRail}
					column={column}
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
				{commandPalette}
			</>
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
	const activeAgentRunState = activeAgentInfo ? resolveTurnRunState(activeAgentThread?.runState, activeAgentInfo.runState) : undefined;
	const activeAgentRunning = isAgentRunning(activeAgentRunState);
	const canAgent = Boolean(ready && client?.capabilities(ready.info.id).has("agent"));
	const canRtc = Boolean(ready && client?.capabilities(ready.info.id).has("rtc"));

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
		(changesView.status === "ready" ? changesView.branch : undefined) ?? (place ? rail?.places.get(place)?.worktree.meta : undefined);
	const codeChangedCount = changedFiles?.count ?? 0;

	const overlays = (
		<>
			{commandPalette}
			<WorkspaceDialogsLayer
				discardUnsaved={(node, tabId) => peekEditor(node)?.discardUnsaved(tabId)}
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
				{...(documentsEnabled && api ? { searchDocuments, onSelectDocument: (id: string) => navigate(documentWorkspaceUrl(id)) } : {})}
				newTerminal={newTerminal}
				handleConnectProvider={handleConnectProvider}
				refreshWorkspaces={serverWorkspaces.refreshWorkspaces}
				workspaceSyncSeqRef={serverWorkspaces.workspaceSyncSeqRef}
				setAgentWorkspaceOverrides={serverWorkspaces.setAgentWorkspaceOverrides}
				onConfirmRemoveProject={terminalCtrl.executeRemoveProject}
				onRememberAgentProject={rememberAgentProject}
			/>
			<ProjectManagerDialog
				open={projectManagerOpen}
				onOpenChange={setProjectManagerOpen}
				projects={logicalProjects}
				knownRepos={knownProjectRepos}
				onCreateProject={createLogicalProject}
				onUpdateProject={updateLogicalProject}
				onDeleteProject={deleteLogicalProject}
				onLinkRepo={(projectId, repoKey) => linkRepo(projectId, repoKey)}
				onUnlinkRepo={(projectId, repoKey) => unlinkRepo(projectId, repoKey)}
			/>
		</>
	);

	if (domain === "documents" && documentsEnabled) {
		const dockUpdate = ready && documentAgents.updateRequired?.({ sessionId: "", name: "", nodeId: ready.info.id });
		const dockAccess = !dockUpdate && ready ? documentAgents.missingAccess({ sessionId: "", name: "", nodeId: ready.info.id }) : undefined;
		const waiting = (
			<WorkspaceFrame
				darwinDesktop={darwinDesktop}
				activityRail={activityRail}
				column={column}
				overlays={overlays}
				topStrip={<WorkspaceTopStrip domain="documents" majorMode={layout.majorMode} title="Documents" />}
			>
				{documentsPart.error && (
					<div className="p-5">
						<LateFailure
							name="Documents"
							reason={documentsPart.error.reason}
							loading={documentsPart.loading}
							onRetry={documentsPart.retry}
						/>
					</div>
				)}
				{actionError && (
					<div className="p-8" role="alert">
						<Callout tone="red" title="Documents could not be loaded">
							{actionError}
						</Callout>
					</div>
				)}
			</WorkspaceFrame>
		);
		if (!documentsClient) return waiting;
		return (
			<AgentReadContext.Provider value={reads.store}>
				<AgentStreamProvider value={client}>
					<Suspense fallback={waiting}>
						<DocumentsWorkspace
							client={documentsClient}
							darwinDesktop={darwinDesktop}
							activityRail={activityRail}
							column={column}
							overlays={overlays}
							{...(documentId ? { documentId } : {})}
							onOpenDocument={(id) => navigate(documentWorkspaceUrl(id))}
							{...(fromRoom ? { room: { name: fromRoom.name, onBack: () => navigate(fromRoom.address) } } : {})}
							trash={inTrash}
							onLeaveTrash={() => inTrash && navigate(documentWorkspaceUrl(), { replace: true })}
							keysRef={documentKeysRef}
							agents={openDocumentAgents}
							machines={documentMachines}
							{...(dockUpdate ? { dockUpdate } : {})}
							{...(dockAccess ? { dockAccess } : {})}
							dock={
								dockNode && (canAgent || boundAgentInfo || offlineAgent)
									? (notice) => (
											<CompanionDock
												atWindowTop
												notice={notice}
												client={client}
												ready={dockNode}
												readyFiles={readyFiles}
												readyListFolders={readyListFolders}
												readyDraftPickNative={readyDraftPickNative}
												home={home}
												place={place}
												placeRoot={placeRoot}
												modelCatalogs={modelCatalogs}
												canAgent={canAgent}
												onSelectChatroom={cmd.handleSelectChatroom}
												onConnectProvider={handleConnectProvider}
												resolvedBoundAgentId={offlineAgent?.agentId ?? resolvedBoundAgentId}
												boundAgentInfo={offlineAgent ?? boundAgentInfo}
												boundAgentThread={offlineAgent ? dockNode.agentThreads?.get(offlineAgent.agentId) : boundAgentThread}
												companionWidth={companionWidth}
												setCompanionWidth={setCompanionWidth}
												companionSessions={companionSessions}
												selectMajorMode={cmd.selectMajorMode}
												agentCtrl={agentCtrl}
												surfaces={surfaces}
												bots={botsCtrl.bots}
												onSelectPeer={handleSelectPeer}
												logicalProjects={logicalProjects}
												agentProjectByKey={agentProjectByKey}
												onOpenProjectManager={() => setProjectManagerOpen(true)}
												sessionChoice={{
													sessions: documentAgents.dockable,
													activeId: documentAgents.activeId,
													onSelect: documentAgents.select,
												}}
											/>
										)
									: undefined
							}
						/>
					</Suspense>
				</AgentStreamProvider>
			</AgentReadContext.Provider>
		);
	}

	return (
		<AgentReadContext.Provider value={reads.store}>
			<AgentStreamProvider value={client}>
				<MarkdownFileOpenerContext.Provider value={ready ? onOpenMarkdownFile : undefined}>
					<WorkspaceFrame
						darwinDesktop={darwinDesktop}
						activityRail={activityRail}
						column={column}
						sidebar={
							domain !== "fleet" ? (
								<WorkspaceSidebar
									client={client}
									snapshot={snapshot}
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
									diffStatForAgent={(agent) => {
										const worktreePath = splitPlace(agent.place)?.worktreePath;
										if (!worktreeDiffStat || !worktreeTop || !worktreePath || ready?.info.id !== agent.node.info.id) return undefined;
										return normalizeWorktreePath(worktreePath) === normalizeWorktreePath(worktreeTop) ? worktreeDiffStat : undefined;
									}}
									onOpenAgentChanges={(agent) => {
										cmd.goKey(agent.key, agent.place);
										const node = agent.node.info.id;
										const worktreePath = splitPlace(agent.place)?.worktreePath ?? sanitize(agent.agent.worktreePath ?? agent.agent.cwd);
										setPicked(worktreePath ? { key: `${node}\n${agent.place}`, root: worktreePath } : undefined);
										saveSessionMajorMode(`${node}:${agent.agent.agentId}`, "code");
										shell.setDomain("agents");
										shell.setLayout({ domain: "agents", majorMode: "code", railOpen: true, sidebar: "changes" });
									}}
									needsOpenSignal={needsOpenSignal}
									needsOpenHandledSignal={needsOpenSignalHandled}
									onNeedsOpenSignalHandled={setNeedsOpenSignalHandled}
									canAgent={canAgent}
									agentCtrl={agentCtrl}
									surfaces={surfaces}
									terminalCtrl={terminalCtrl}
									serverWorkspaces={serverWorkspaces}
									botsCtrl={botsCtrl}
									{...(botAttention ? { attention: botAttention } : {})}
									onOpenBotAgent={(node, agentId) => cmd.selectMajorMode("agent", { node, agentId })}
									cloudCtrl={cloudCtrl}
									chatroomsCtrl={chatroomsCtrl}
									onSelectPikaSection={cmd.handleSelectPikaSection}
									onRoot={(next) => setPicked({ key: rootKey, root: next })}
									onOpenChange={(change) => ready && terminalCtrl.openChange(ready.info.id, change)}
									onRefreshChanges={() => void changes?.refresh()}
									onOpenFile={(path, how) =>
										ready && terminalCtrl.openEditor(ready.info.id, fileTab(path, how === "preview"), { focus: true })
									}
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
									attentionItems={attentionCtrl.openItems}
									attentionLink={attentionLink}
									onResolveAttention={attentionCtrl.resolve}
									onAckAttention={attentionCtrl.ack}
									onOpenAttentionDocument={(docId) => navigate(documentWorkspaceUrl(docId))}
									onOpenAttentionBot={(botId) => {
										shell.setDomain("bots");
										botsCtrl.openBot(botId);
									}}
									onOpenAttentionConversation={(convId) => {
										const botId =
											attentionCtrl.items.find((item) => item.convId === convId && item.botId)?.botId ??
											botsCtrl.conversations.find((conv) => conv.id === convId)?.botId;
										if (botId) {
											shell.setDomain("bots");
											shell.setLayout({ domain: "bots", railOpen: true });
											botsCtrl.openBotConversation(botId, convId);
											return;
										}
										cloudCtrl.selectConversation(convId);
										if (domain !== "conversations") cmd.handleSelectDomain("conversations");
									}}
									logicalProjects={logicalProjects}
									onOpenProjectManager={() => setProjectManagerOpen(true)}
								/>
							) : undefined
						}
						topStrip={
							domain === "bots" || domain === "chatrooms" || (domain === "conversations" && cloudCtrl.enabled) ? undefined : (
								<WorkspaceTopBar
									client={client}
									onSelectMajorMode={selectSwitcherEntry}
									documentsEnabled={documentsEnabled}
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
									bots={botsCtrl.bots}
									logicalProjects={logicalProjects}
									agentProjectByKey={agentProjectByKey}
								/>
							)
						}
						overlays={overlays}
					>
						<KeptTextBar
							kept={kept}
							nodes={snapshot.nodes.map(({ info, link }) => ({
								id: info.id,
								name: info.name,
								connected: link.kind === "ready",
								canSave: client?.capabilities(info.id).has("safe-write") ?? false,
							}))}
							{...(nodeId ? { returning: { node: nodeId, paths: frontFiles.split("\n") } } : {})}
							{...(ready ? { shown: ready.info.id } : {})}
							onOpen={(text) => {
								if (domain !== "agents") shell.setDomain("agents");
								terminalCtrl.openEditor(text.node, fileTab(text.path, false), { focus: true });
							}}
							onDiscard={(id) => void editorStores.kept.discard(id)}
						/>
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
							logicalProjects={logicalProjects}
							agentProjectByKey={agentProjectByKey}
							onOpenProjectManager={() => setProjectManagerOpen(true)}
							onCreateWorkspace={() => shell.setCreatingWorkspace(true)}
							changedFileItems={changedFileItems}
							changedFilesTruncated={changesView.status === "ready" && changesView.truncated}
							worktreeDiffStat={worktreeDiffStat}
							localNodeIdentity={localNodeIdentity}
							projectTerminals={projectTerminals}
							onNewProjectTerminal={ready && place ? () => newTerminal(ready.info.id, place) : undefined}
							onSelectChangedFile={onSelectChangedFile}
							onOpenChangesSidebar={() => openCodeSidebar("changes")}
							onShowFiles={() => openCodeSidebar("files")}
							{...(place ? { onOpenPlaceMenu: cmd.openPlaceMenu } : {})}
							{...(fileAgents ? { fileAgents } : {})}
							documentMachines={documentMachines}
							documentAgents={openDocumentAgents}
							documentKeysRef={documentKeysRef}
							onOpenRoomAgent={(sessionId) => handleSelectPeer({ kind: "session", sessionId })}
							onOpenRoomBot={(botId) => {
								// Leaves the address of the room, too: Back then leads to it again.
								cmd.handleSelectDomain("bots");
								botsCtrl.openBot(botId);
							}}
							appSidebarVisible={domain === "agents" && layout.railOpen && (layout.majorMode === "code" || layout.majorMode === "writing")}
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
							onSelectPeer={handleSelectPeer}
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
							{...(botAttention ? { attention: botAttention } : {})}
							{...(documentsEnabled ? { onOpenDocument: (docId: string) => navigate(documentWorkspaceUrl(docId)) } : {})}
							cloudCtrl={cloudCtrl}
							chatroomsCtrl={chatroomsCtrl}
							surfaces={surfaces}
							terminalCtrl={terminalCtrl}
							relayOn={relayOn}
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
		</AgentReadContext.Provider>
	);
}
