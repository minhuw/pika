import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject, type ReactNode } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { useSignOut } from "../components/Layout";
import { ModelMark } from "../components/ModelName";
import { BUTTON, Callout, cx } from "../components/ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../components/ui-shadcn/dropdown-menu";
import { PortalContainer } from "../components/ui-shadcn/portal";
import { useApi, type PikaApi } from "../lib/api";
import { useCopyFeedback } from "../lib/clipboard";
import { getDesktopBridge, useDesktop } from "../lib/desktop";
import { bareModelOf } from "../lib/model";
import { whenIdle } from "../lib/onDemand";
import { RELAY_BADGE_POLL_MS, useHealth, useOnlineSessions } from "../lib/relay";
import { storageKey } from "../lib/storage";
import { useAppliedTheme, useTheme } from "../lib/theme";
import type { WorkspaceSummary } from "../lib/types";
import { countedTitle, paneCounts, PaneAlerts } from "../nodes/alerts";
import { changeMode, ChangesStore, type Change } from "../nodes/changes";
import { NodeRequestError } from "../nodes/channel";
import {
	agentLabel,
	homePath,
	isConversationAgent,
	isSpeculativeAgentId,
	liveBridge,
	NodesClient,
	paneLabel,
	paneSession,
	type NodesSnapshot,
	type NodeView,
} from "../nodes/client";
import { AddNodeModal } from "../nodes/AddNodeModal";
import { CloneCheckoutDialog } from "../nodes/CloneCheckoutDialog";
import type { CodeEditorSelection } from "../nodes/CodeEditor";
import {
	displayFingerprint,
	sanitize,
	type AgentImage,
	type AgentInfo,
	type AgentModelProviderCatalog,
	type Checkout,
	type ConversationTools,
	type NodeEvent,
	type ServiceTier,
	type TerminalInfo,
} from "../nodes/contract";
import { resolveSlashCommands } from "../nodes/slash-commands";
import { WorkspaceProjects, keyItemOf, ProjectKeys, type WorkspaceProjectsSnapshot } from "../nodes/workspace-projects";
import { EditorStore, isDirty, type EditorSnapshot } from "../nodes/editor";
import { ChangesPanel, diffControlAt, Explorer, pruneCodeEditorModels, useChanges, usePageVisible } from "../nodes/FilePanel";
import { baseName } from "../nodes/files";
import { currentKeymap, focusOf, resolveKey, type PageCommands } from "../nodes/keys";
import { LAYOUT_BOUNDS, LAYOUT_KEY, loadLayout, saveLayout, type NodesLayout } from "../nodes/layout";
import {
	ClosedPanes,
	closePane,
	keepsPaneOnExit,
	paneEvent,
	replacePane,
	rerunPane,
	shellPane,
	splitPane,
	type PaneHost,
} from "../nodes/panes/actions";
import { BrowserTab, type BrowserController, type BrowserInspectPinPayload, type BrowserLiveState } from "../nodes/panes/BrowserTab";
import { DesktopTab, type DesktopController, type DesktopLiveState, type DesktopSnapshotCapturePayload } from "../nodes/panes/DesktopTab";
import { focusNext, focusPrevious } from "../nodes/panes/pane-tree";
import { EnsureWorkspaceRuntime, NodesClientFactory, useWorkspaceRuntime } from "../nodes/runtime";
import { Splitter } from "../nodes/Splitter";
import { ActivityRail } from "../nodes/chrome/ActivityRail";
import { BAR_BUTTON, SidebarGlyph, WorkspaceTopStrip } from "../nodes/chrome/Chrome";
import { ClientSettingsView, isClientSettingsSection, type ClientSettingsSection } from "../nodes/chrome/ClientSettingsView";
import {
	buildQuickRoots,
	extractLocalNodeIdentity,
	makeNativeDirectoryPicker,
	makeNodeListFolders,
	type LocalDesktopNodeIdentity,
} from "../nodes/chrome/folderPickerWiring";
import type { ModeActivityMap } from "../nodes/chrome/ModeArcSwitcher";
import { menuBelow, useMenu, type MenuEntry } from "../nodes/chrome/Menu";
import {
	getPikaArchiveSectionLabel,
	PikaArchiveCanvas,
	PikaArchiveSidebar,
	type PikaArchiveSection,
} from "../nodes/chrome/PikaArchiveView";
import { WORKSPACE_ROOT } from "../nodes/chrome/tokens";
import {
	AddCheckoutDialog,
	CheckoutSettingsDialog,
	ConfirmDialog,
	NewWorktreeDialog,
	preloadOverlays,
	QuickOpen,
	RemoveWorktreeDialog,
	UndoToast,
} from "../nodes/chrome/OnDemand";
import type { UndoNotice } from "../nodes/chrome/RailDialogs";
import { WorkspaceTooltips, tip } from "../nodes/chrome/Tooltips";
import { AgentRail, InboxBadge, railAgents, useInbox, type RailOps } from "../nodes/workspace/AgentRail";
import { AgentSpawnDialog } from "../nodes/workspace/AgentSpawnDialog";
import { AgentStreamProvider } from "../nodes/workspace/AgentStreamContext";
import { AgentOverflowMenu } from "../nodes/workspace/AgentThreadView";
import { DevLatencyHud } from "../nodes/workspace/DevLatencyHud";
import {
	BrowserModeSidebar,
	type BrowserConsoleError,
	type BrowserPageItem,
	type BrowserPinnedElement,
} from "../nodes/workspace/BrowserModeSidebar";
import { CompanionAgentPane, DEFAULT_COMPANION_WIDTH, type CompanionSessionOption } from "../nodes/workspace/CompanionAgentPane";
import { ConversationCanvas, ConversationsSidebar, conversationKey, listConversations } from "../nodes/workspace/ConversationsView";
import { CreateWorkspaceDialog, DeleteWorkspaceDialog, RenameWorkspaceDialog } from "../nodes/workspace/WorkspaceDialogs";
import { collectLiveWorkspaceIds, reconcileWorkspaceOverrides } from "../nodes/workspace/agent-grouping";
import {
	DesktopModeSidebar,
	type DesktopSidebarDisplay,
	type DesktopSidebarNode,
	type DesktopSidebarSnapshot,
} from "../nodes/workspace/DesktopModeSidebar";
import type { DraftThreadSubmitParams } from "../nodes/workspace/DraftThreadView";
import { ThreadTabShell } from "../nodes/workspace/ThreadTabShell";
import { parseCouncils, parseHerderRuns, parseSubagentTree } from "../nodes/workspace/descendants";
import type { FloatingHighlightsChangedFile } from "../nodes/workspace/FloatingHighlightsCard";
import { agentIdOfKey, agentInboxKey, flatLayout, inboxBadge, inboxKey, nextNeeding, splitKey, stepKey } from "../nodes/workspace/inbox";
import { loadSessionMajorMode, saveSessionMajorMode, type MajorMode, type ShellDomain } from "../nodes/workspace/majorMode";
import type { ReviewComment } from "../nodes/workspace/reviewComments";
import { agentMark, markLabel, paneMark, StatusGlyph, type PaneMark } from "../nodes/workspace/status";
import {
	BrowserTopActions,
	BrowserTopLeft,
	CodeTerminalDrawer,
	CodeTopTabs,
	DesktopTopActions,
	DesktopTopLeft,
} from "../nodes/workspace/StudioBars";
import type { SurfaceContextChip } from "../nodes/workspace/surfaceContext";
import {
	activate,
	activeTab,
	addTab,
	agentTab,
	closeOthers,
	closeTab,
	diffTab,
	draftTab,
	fileTab,
	focusGroup,
	focusPane,
	groupOf,
	moveTab,
	newId,
	promote,
	reopenClosed,
	setPanes,
	setPinned,
	setSplitRatio,
	splitTab,
	tabOfAgent,
	tabOfTerminal,
	tabTerminals,
	terminalTab,
	type AgentTab,
	type DiffTab as DiffTabSpec,
	type DraftTab,
	type FileTab as FileTabSpec,
	type Workspace,
	type WorkspaceTab,
} from "../nodes/workspace/model";
import { paneLeaves } from "../nodes/workspace/panes";
import {
	placeKey,
	placeOfTerminal,
	placePath,
	placeWords,
	railNode,
	splitPlace,
	worktreeCards,
	type RailNode,
	type RailProject,
	type RailWorktree,
} from "../nodes/workspace/places";
import { SlotRegistry } from "../nodes/workspace/slots";
import { OTHER, type NodeWorkspaces } from "../nodes/workspace/store";
import type { SetupAction } from "../nodes/workspace/SetupFooter";
import { layerKey, preloadTerminalView, TerminalLayer, type LayerTerminal } from "../nodes/workspace/TerminalLayer";
import { WorkspaceView, type AgentThreadActions, type WorkspaceActions } from "../nodes/workspace/WorkspaceView";
import { ChatroomsPage } from "./Chatrooms";

export { NodesClientFactory };

/** The command that moves this browser's pending entry into the node's allowlist (NODE.md, "Enrolment"). */
export const enrolCommand = (clientFingerprint: string): string => `pika-node clients add ${clientFingerprint.slice(0, 32)}`;

const EMPTY: NodesSnapshot = { status: "loading", nodes: [] };

const noop = () => () => {};

/**
 * Loads the chunks Deck splits off: the terminal view at once, as most places show a terminal and the node's channel
 * takes a few round trips to open anyway; the overlays (dialogs, shortcuts help, quick open) once the browser is idle.
 * A failed preload is not reported here: the component's own load tries again when it renders and reports it there.
 */
function usePreloads() {
	useEffect(() => {
		const ignore = () => {};
		preloadTerminalView().catch(ignore);
		return whenIdle(() => void preloadOverlays().catch(ignore));
	}, []);
}

function useSnapshot(client: NodesClient | null): NodesSnapshot {
	return useSyncExternalStore(client?.subscribe ?? noop, client?.getSnapshot ?? (() => EMPTY));
}

export function WorkspacePage() {
	return (
		<EnsureWorkspaceRuntime>
			<WorkspacePageInner />
		</EnsureWorkspaceRuntime>
	);
}

type WorkspaceRouteView = "workspace" | "active" | "chatrooms";

function WorkspacePageInner() {
	const health = useHealth();
	const desktop = useDesktop();
	const navigate = useNavigate();
	const signOut = useSignOut();
	const { theme, toggle } = useTheme();
	const { pathname } = useLocation();
	const [fallbackDomain, setFallbackDomain] = useState<ShellDomain>("agents");
	const [fallbackPikaSection, setFallbackPikaSection] = useState<PikaArchiveSection>("sessions");
	const [fallbackSidebarOpen, setFallbackSidebarOpen] = useState(true);
	const [fallbackSettingsSection, setFallbackSettingsSection] = useState<ClientSettingsSection | null>(null);
	const darwinDesktop = desktop.bridge?.platform === "darwin";
	const relayOn = health.data?.features?.includes("relay") ?? false;
	const routeView: WorkspaceRouteView =
		pathname === "/workspace/active"
			? "active"
			: pathname === "/workspace/chatrooms" || pathname.startsWith("/workspace/chatrooms/")
				? "chatrooms"
				: "workspace";
	const isFallback = routeView === "workspace" && (health.isPending || !health.data?.features?.includes("nodes"));
	useEffect(() => {
		if (!isFallback) return;
		const onOpenSettings = (event: Event) => {
			const detail = (event as CustomEvent<{ section?: unknown }>).detail;
			const next = isClientSettingsSection(detail?.section) ? detail.section : "general";
			setFallbackSettingsSection(next);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing) return;
			if (document.querySelector("[data-keys-recording]")) return;
			const action = resolveKey(currentKeymap(), event, focusOf(event.target));
			if (action === "settings") {
				event.preventDefault();
				event.stopPropagation();
				setFallbackSettingsSection((current) => (current ? null : "general"));
				return;
			}
			if (action === "help" && !document.querySelector("[data-client-settings]")) {
				event.preventDefault();
				event.stopPropagation();
				setFallbackSettingsSection("shortcuts");
			}
		};
		window.addEventListener("pika:open-settings", onOpenSettings);
		window.addEventListener("keydown", onKeyDown, true);
		return () => {
			window.removeEventListener("pika:open-settings", onOpenSettings);
			window.removeEventListener("keydown", onKeyDown, true);
		};
	}, [isFallback]);
	if (routeView === "active" || routeView === "chatrooms") {
		return <NodesWorkspace onTheme={toggle} routeView={routeView} />;
	}
	if (isFallback) {
		const showSidebar = fallbackDomain === "pika" && fallbackSidebarOpen;
		return (
			<WorkspaceFrame
				darwinDesktop={darwinDesktop}
				activityRail={
					<ActivityRail
						domain={fallbackDomain}
						onSelectDomain={(next) => {
							setFallbackDomain(next);
							if (next === "pika") setFallbackSidebarOpen(true);
						}}
						darwinDesktop={darwinDesktop}
						showChatrooms={relayOn}
						socket="loading"
						online={0}
						nodes={0}
						{...(health.data?.version ? { version: health.data.version } : {})}
						{...(health.data?.revision ? { revision: health.data.revision } : {})}
						theme={theme}
						onTheme={toggle}
						settingsOpen={Boolean(fallbackSettingsSection)}
						onSettings={() => setFallbackSettingsSection((current) => (current ? null : "general"))}
					/>
				}
				sidebar={
					showSidebar ? (
						<aside className="flex w-[264px] shrink-0 flex-col bg-[var(--ws-shell,var(--color-sidebar))]" aria-label="Pika Archive">
							<PikaArchiveSidebar
								section={fallbackPikaSection}
								onSelectSection={setFallbackPikaSection}
								showActive={relayOn}
								darwinDesktop={darwinDesktop}
								onCollapse={() => setFallbackSidebarOpen(false)}
							/>
						</aside>
					) : undefined
				}
				topStrip={
					<WorkspaceTopStrip
						domain={fallbackDomain}
						majorMode="agent"
						sidebarOpen={showSidebar}
						{...(fallbackDomain === "pika" ? { onToggleSidebar: () => setFallbackSidebarOpen((open) => !open) } : {})}
						darwinDesktop={darwinDesktop}
						title={
							fallbackDomain === "pika"
								? getPikaArchiveSectionLabel(fallbackPikaSection)
								: fallbackDomain === "chatrooms"
									? "Chatrooms"
									: fallbackDomain === "conversations"
										? "Conversations"
										: "Agents"
						}
					/>
				}
				overlays={
					fallbackSettingsSection ? (
						<ClientSettingsView
							section={fallbackSettingsSection}
							onSelectSection={setFallbackSettingsSection}
							onClose={() => setFallbackSettingsSection(null)}
							darwinDesktop={darwinDesktop}
							socket="loading"
							onlineNodes={0}
							totalNodes={0}
							{...(health.data?.version ? { version: health.data.version } : {})}
							{...(health.data?.revision ? { revision: health.data.revision } : {})}
							onDocs={() => {
								setFallbackSettingsSection(null);
								navigate("/docs");
							}}
							onOpenStatisticsVisitors={() => {
								setFallbackSettingsSection(null);
								setFallbackDomain("pika");
								setFallbackPikaSection("statistics");
								setFallbackSidebarOpen(true);
								navigate("/workspace?view=visitors");
							}}
							{...(signOut ? { onSignOut: () => void signOut() } : {})}
						/>
					) : undefined
				}
			>
				{fallbackDomain === "pika" ? (
					<div className="flex min-h-0 flex-1 flex-col" data-workspace-subview={fallbackPikaSection === "active" ? "active" : undefined}>
						<PikaArchiveCanvas section={fallbackPikaSection} chatroomsPath="/workspace/chatrooms" />
					</div>
				) : fallbackDomain === "chatrooms" ? (
					<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-page text-ink" data-workspace-subview="chatrooms">
						<ChatroomsPage baseRoute="/workspace/chatrooms" />
					</div>
				) : health.isPending ? (
					<div className="p-8 text-muted" role="status">
						Loading…
					</div>
				) : (
					<WorkspaceEmpty title="Nodes are off on this server">
						Start pika with <code className="code-chip">PIKA_NODES=on</code> to reach terminals on your machines.
					</WorkspaceEmpty>
				)}
			</WorkspaceFrame>
		);
	}
	return <NodesWorkspace onTheme={toggle} routeView={routeView} />;
}

/** An empty workspace: what is missing and what to do, centred in the space it leaves. */
function WorkspaceEmpty({ title, children }: { title: string; children?: ReactNode }) {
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
 *
 * Far-left `ActivityRail` + optional Mode-Native Left Sidebar share the recessed `.ws-shell` ground; the right
 * stage floats inside `.ws-inset-sheet` (`rounded-[10px]`) with ONE unified 40 px top strip and zero bottom bar.
 */
function WorkspaceFrame({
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
						<div className="ws-inset-sheet flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-[var(--ws-line,var(--color-line))]">
							<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
						</div>
					</div>
				) : (
					<div className={cx("ws-inset-sheet flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", hasSidebar && "border-l border-[var(--ws-line,var(--color-line))]")}>
						{topStrip}
						<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
					</div>
				)}
				{overlays}
				<WorkspaceTooltips root={root} />
			</PortalContainer.Provider>
		</div>
	);
}

const V2_DEFAULT_RAIL = 272;

function loadInitialWorkspaceLayout(): NodesLayout {
	const loaded = loadLayout();
	try {
		const raw = globalThis.localStorage?.getItem(storageKey(LAYOUT_KEY));
		if (raw) {
			const parsed = JSON.parse(raw) as Record<string, unknown>;
			if (parsed && typeof parsed === "object" && typeof parsed.rail === "number") return loaded;
		}
	} catch {
		// Fall through to v2 slim sidebar default.
	}
	return { ...loaded, rail: V2_DEFAULT_RAIL };
}

/** The page's pane sizes and v2 shell state: live while dragging, stored when committed. */
function useLayout(): [NodesLayout, (change: Partial<NodesLayout>, commit?: boolean) => void] {
	const [layout, setLayout] = useState(loadInitialWorkspaceLayout);
	const update = useCallback((change: Partial<NodesLayout>, commit = true) => {
		setLayout((current) => {
			const next = { ...current, ...change };
			if (commit) saveLayout(next);
			return next;
		});
	}, []);
	return [layout, update];
}

/** Whether any open node's editor store has an unsaved tab. */
export function hasDirtyEditorTab(stores: Iterable<EditorStore>): boolean {
	for (const store of stores) {
		if (store.getSnapshot().tabs.some(isDirty)) return true;
	}
	return false;
}

const EMPTY_EDITOR_KEYS: ReadonlySet<string> = new Set();
const EMPTY_MODEL_PROVIDERS: readonly AgentModelProviderCatalog[] = [];

/** Per-node `agent.models` catalog cache, loaded on node readiness and refreshed after provider login/logout. */
function useNodeModelCatalog(client: NodesClient | null, snapshot: NodesSnapshot) {
	const [catalogs, setCatalogs] = useState<ReadonlyMap<string, readonly AgentModelProviderCatalog[]>>(() => new Map());
	const loadedEpoch = useRef(new Map<string, number>());
	const prevClient = useRef<NodesClient | null>(null);
	const latestClient = useRef(client);
	latestClient.current = client;

	const refreshModels = useCallback(async (nodeId: string) => {
		const activeClient = latestClient.current;
		if (!activeClient || !activeClient.capabilities(nodeId).has("agent")) return;
		try {
			const res = await activeClient.agentModels(nodeId);
			setCatalogs((current) => {
				const next = new Map(current);
				next.set(nodeId, res.providers);
				return next;
			});
		} catch {
			// Older daemon without `agent.models` or transient disconnect: keep existing/empty catalog quietly.
		}
	}, []);

	useEffect(() => {
		if (prevClient.current !== client) {
			prevClient.current = client;
			loadedEpoch.current.clear();
		}
		if (!client) return;
		for (const view of snapshot.nodes) {
			const nodeId = view.info.id;
			if (view.link.kind !== "ready" || !client.capabilities(nodeId).has("agent")) {
				if (view.link.kind !== "ready") loadedEpoch.current.delete(nodeId);
				continue;
			}
			if (loadedEpoch.current.get(nodeId) === view.epoch) continue;
			loadedEpoch.current.set(nodeId, view.epoch);
			void refreshModels(nodeId);
		}
	}, [client, snapshot, refreshModels]);

	return { catalogs, refreshModels };
}

/** One editor store per node, kept while the page is open: the content of every file and diff tab on that node. */
function useEditors(client: NodesClient | null, snapshot: NodesSnapshot): { editorFor: (node: string) => EditorStore; hasDirty: boolean } {
	const editors = useRef(new Map<string, EditorStore>());
	const latestClient = useRef(client);
	latestClient.current = client;
	const [hasDirty, setHasDirty] = useState(false);
	const syncDirty = useCallback(() => {
		setHasDirty(hasDirtyEditorTab(editors.current.values()));
	}, []);
	const editorFor = useCallback(
		(node: string) => {
			let store = editors.current.get(node);
			if (!store) {
				store = new EditorStore();
				// A store first asked for on a route change, with no new snapshot to run the effect below, has its files now.
				store.setFiles(latestClient.current?.files(node));
				store.subscribe(syncDirty);
				editors.current.set(node, store);
			}
			return store;
		},
		[syncDirty],
	);
	// Each store follows its node's channel: undefined while disconnected, a new file layer on each new channel.
	useEffect(() => {
		for (const [node, store] of editors.current) store.setFiles(client?.files(node));
	}, [client, snapshot]);
	useEffect(() => {
		const stores = editors.current;
		return () => {
			for (const [node, store] of stores) {
				store.dispose();
				pruneCodeEditorModels(node, EMPTY_EDITOR_KEYS);
			}
			stores.clear();
		};
	}, []);
	return { editorFor, hasDirty };
}

/**
 * Workspace's projects on the server (SPEC.md, "Deck"): each node's checkouts' project keys, asked for in batches as
 * checkouts appear, and the owner's presentation of each project. A server without the routes (an older one) leaves
 * every checkout a project of its own, unfolded, under its own name.
 */
function useWorkspaceProjects(
	api: PikaApi,
	snapshot: NodesSnapshot,
): { keys: ProjectKeys; keysVersion: number; presentation: WorkspaceProjects; projects: WorkspaceProjectsSnapshot } {
	const keys = useMemo(() => new ProjectKeys(async (items) => (await api.workspaceProjectKeys(items)).keys), [api]);
	const presentation = useMemo(
		() =>
			new WorkspaceProjects({
				list: () => api.workspaceProjects(),
				patch: (key, body) => api.patchWorkspaceProject(key, body),
				remove: (key) => api.deleteWorkspaceProject(key),
			}),
		[api],
	);
	useEffect(() => () => keys.dispose(), [keys]);
	useEffect(() => void presentation.load(), [presentation]);
	const keysVersion = useSyncExternalStore(keys.subscribe, keys.getVersion);
	const projects = useSyncExternalStore(presentation.subscribe, presentation.getSnapshot);
	useEffect(() => {
		keys.want(snapshot.nodes.flatMap((view) => (view.checkouts ?? []).map((checkout) => keyItemOf(view.info.id, checkout))));
	}, [keys, snapshot]);
	return { keys, keysVersion, presentation, projects };
}

/**
 * The page's shortcuts (`nodes/keys.ts`): one listener on the window, ahead of the terminal and Monaco, that runs the
 * action a key resolves to with focus where it is. Nothing runs while a dialog is open (except `mode.switcher`, which
 * toggles its own Arc Fan overlay closed cleanly).
 */
function useKeyDispatch(commands: MutableRefObject<PageCommands>) {
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing) return;
			const action = resolveKey(currentKeymap(), event, focusOf(event.target));
			if (document.querySelector("[aria-modal='true']")) {
				if (action !== "mode.switcher" || !document.querySelector("[data-mode-arc-overlay]")) return;
			}
			if (document.querySelector("[data-client-settings]")) {
				if (document.querySelector("[data-keys-recording]") || action !== "settings") return;
			}
			const run = action && commands.current[action];
			if (!run || run() === false) return;
			event.preventDefault();
			event.stopPropagation();
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [commands]);
}

const shown = (element: Element | null | undefined): element is HTMLElement =>
	element instanceof HTMLElement && element.getClientRects().length > 0;

/** Focuses the first element `selectors` names that is on screen; false when none is. */
function focusFirst(...selectors: string[]): boolean {
	for (const selector of selectors) {
		const element = [...document.querySelectorAll<HTMLElement>(selector)].find(shown);
		if (element) {
			element.focus();
			return true;
		}
	}
	return false;
}

/**
 * Focuses what `find` returns once it is on screen (a terminal placed next frame, Monaco loading), for up to 2 s;
 * then what `fallback` returns, if anything.
 */
function focusWhenShown(find: () => Element | null | undefined, fallback?: () => Element | null | undefined): () => void {
	let tries = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const step = () => {
		const element = find();
		if (shown(element)) element.focus();
		else if (++tries < 40) timer = setTimeout(step, 50);
		else {
			const other = fallback?.();
			if (shown(other)) other.focus();
		}
	};
	const frame = requestAnimationFrame(step);
	return () => {
		cancelAnimationFrame(frame);
		clearTimeout(timer);
	};
}

const byData = (attribute: string, value: string): HTMLElement | undefined =>
	[...document.querySelectorAll<HTMLElement>(`[${attribute}]`)].find((element) => element.getAttribute(attribute) === value);

const FOCUS_FILES = [
	"[data-file-panel] [data-changes] [aria-current='true']",
	"[data-file-panel] [data-changes] button[data-change]:not(:disabled)",
	"[data-file-panel] [data-file-tree] [aria-selected='true']",
	"[data-file-panel] [data-file-tree] [role='treeitem']",
	"[data-file-panel] [data-changes] button",
	// Nothing listed (not a repository, an empty folder): the panel's switch.
	"[data-file-panel] [data-activity][aria-pressed='true']",
];

type Permission = NotificationPermission | "unsupported";

/** The page's notification permission; asked for only from `request`, which a click calls. */
function useNotificationPermission(): [Permission, () => void] {
	const supported = typeof Notification !== "undefined";
	const [permission, setPermission] = useState<Permission>(supported ? Notification.permission : "unsupported");
	const request = useCallback(() => {
		if (supported) void Notification.requestPermission().then(setPermission);
	}, [supported]);
	return [permission, request];
}

/**
 * Browser notifications for panes that start waiting or finish while the page is hidden or shows another pane; a
 * click brings the page forward on that pane. The tab's title counts waiting and finished panes on every node.
 */
function usePaneAlerts(
	snapshot: NodesSnapshot,
	nodeId: string | undefined,
	terminalId: string | undefined,
	activeAgentId: string | undefined,
	show: (node: string, terminalId: string) => void,
	showAgent: (node: string, agentId: string) => void,
	working: number,
) {
	const desktop = useDesktop();
	const alerts = useRef(new PaneAlerts());
	const notifications = useRef(new Map<string, Notification>());
	const baseTitle = useRef(document.title);
	const showRef = useRef(show);
	showRef.current = show;
	const showAgentRef = useRef(showAgent);
	showAgentRef.current = showAgent;

	useEffect(() => {
		const visible = document.visibilityState === "visible";
		const fired = alerts.current.update(snapshot.nodes, { node: nodeId, terminalId, agentId: activeAgentId, visible });
		const onScreen =
			nodeId && activeAgentId ? `agent:${nodeId}:${activeAgentId}` : nodeId && terminalId ? `${nodeId}\n${terminalId}` : undefined;
		// Looking at the pane or agent thread answers its notification.
		if (visible && onScreen) {
			if (desktop.bridge) {
				const id =
					activeAgentId && nodeId ? `agent:${nodeId}:${activeAgentId}` : nodeId && terminalId ? `term:${nodeId}:${terminalId}` : undefined;
				if (id) desktop.bridge.closeNotification(id);
			} else {
				notifications.current.get(onScreen)?.close();
				notifications.current.delete(onScreen);
			}
		}
		if (desktop.bridge) {
			for (const alert of fired) {
				const id = alert.agentId ? `agent:${alert.node}:${alert.agentId}` : `term:${alert.node}:${alert.terminalId}`;
				const route = alert.agentId
					? `/workspace/${encodeURIComponent(alert.node)}/agent:${encodeURIComponent(alert.agentId)}`
					: `/workspace/${encodeURIComponent(alert.node)}/${encodeURIComponent(alert.terminalId)}`;
				desktop.bridge.notify({ id, title: alert.title, body: alert.body, route });
			}
			return;
		}
		if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
		for (const alert of fired) {
			const key = alert.agentId ? `agent:${alert.node}:${alert.agentId}` : `${alert.node}\n${alert.terminalId}`;
			let notification: Notification;
			try {
				notification = new Notification(alert.title, { body: alert.body, tag: `pika-node:${key}` });
			} catch (error) {
				// Android's Chrome allows notifications only from a service worker.
				console.warn("pika: a notification could not be shown", error);
				return;
			}
			notifications.current.get(key)?.close();
			notifications.current.set(key, notification);
			notification.onclick = () => {
				window.focus();
				if (alert.agentId) showAgentRef.current(alert.node, alert.agentId);
				else showRef.current(alert.node, alert.terminalId);
				notification.close();
			};
			notification.onclose = () => {
				if (notifications.current.get(key) === notification) notifications.current.delete(key);
			};
		}
	}, [snapshot, nodeId, terminalId, activeAgentId, desktop.bridge]);

	useEffect(() => {
		document.title = countedTitle(baseTitle.current, paneCounts(snapshot.nodes), working);
	}, [snapshot, working]);

	useEffect(() => {
		const open = notifications.current;
		const base = baseTitle.current;
		return () => {
			document.title = base;
			for (const notification of open.values()) notification.close();
			open.clear();
		};
	}, []);
}

const EMPTY_EDITORS: EditorSnapshot = { tabs: [] };

const NO_PLACES: ReadonlyMap<string, unknown> = new Map();

/**
 * The place a node shows: the one picked last while it is still listed, else the newest terminal's, else the first
 * worktree's, else "Other".
 */
function shownPlace(ws: NodeWorkspaces, view: NodeView, rail: RailNode | undefined): string {
	if (ws.active && (ws.active === OTHER || !rail || rail.places.has(ws.active))) return ws.active;
	const first = view.terminals[0];
	if (first) return ws.placeOf(first.terminalId) ?? placeOfTerminal(rail?.places ?? NO_PLACES, first);
	return rail?.places.keys().next().value ?? OTHER;
}

/** The pane that has focus in a workspace: the focused group's terminal tab's focused pane. */
function focusedTerminal(ws: Workspace | undefined): string | undefined {
	const tab = ws && activeTab(ws);
	return tab?.kind === "terminal" ? tab.focused : undefined;
}

/** The managed RPC agent that has focus in a workspace, if the active tab is an agent tab. */
function focusedAgent(ws: Workspace | undefined): string | undefined {
	const tab = ws && activeTab(ws);
	return tab?.kind === "agent" ? tab.agentId : undefined;
}

interface Killing {
	node: string;
	terminal?: TerminalInfo;
	agent?: AgentInfo;
}

interface Closing {
	node: string;
	place: string;
	tabId: string;
	name: string;
}

interface RemovingWorktree {
	node: string;
	checkout: Checkout;
	worktree: RailWorktree;
}

const INITIAL_BROWSER_LIVE_STATE: BrowserLiveState = {
	attached: false,
	mode: "view_only",
	url: "",
	title: "",
	leaseActive: false,
	busy: false,
	error: null,
	hasFrame: false,
};

const INITIAL_DESKTOP_LIVE_STATE: DesktopLiveState = {
	state: "opening",
	transport: "unknown",
	desktopMode: "view_only",
	leaseActive: false,
	canControl: false,
	interactive: false,
	busy: false,
	error: null,
};

const DEFAULT_DESKTOP_DISPLAYS: readonly DesktopSidebarDisplay[] = [{ id: "primary", label: "Display 1", active: true }];

function mimeFromDataUrl(dataUrl: string): string {
	const match = /^data:([^;,]+);base64,/i.exec(dataUrl);
	return match?.[1]?.trim().toLowerCase() || "image/jpeg";
}

function shortUrlLabel(rawUrl: string): string {
	const clean = rawUrl.trim().replace(/^https?:\/\//i, "");
	return clean.endsWith("/") && clean.indexOf("/") === clean.length - 1 ? clean.slice(0, -1) : clean || rawUrl.trim();
}

function NodesWorkspace({ onTheme, routeView }: { onTheme: () => void; routeView: WorkspaceRouteView }) {
	const { client, ensureClient, hub, recentTerminals } = useWorkspaceRuntime();
	useEffect(() => {
		if (!client) ensureClient();
	}, [client, ensureClient]);
	const desktop = useDesktop();
	const darwinDesktop = desktop.bridge?.platform === "darwin";
	const signOut = useSignOut();
	const health = useHealth();
	const relayOn = health.data?.features?.includes("relay") ?? false;
	const snapshot = useSnapshot(client);
	const navigate = useNavigate();
	const { pathname, search } = useLocation();
	const theme = useAppliedTheme();
	const { node: nodeId, terminal: routeTerminal } = useParams();
	const [searchParams, setSearchParams] = useSearchParams();
	const resumeSessionId = searchParams.get("resume");
	const selected = snapshot.nodes.find((item) => item.info.id === nodeId);
	const [layout, setLayout] = useLayout();
	const lastWorkspacePathRef = useRef<string>(routeView === "workspace" ? `${pathname}${search}` : "/workspace");
	if (routeView === "workspace") {
		lastWorkspacePathRef.current = `${pathname}${search}`;
	}
	const [domain, setDomain] = useState<ShellDomain>(() =>
		routeView === "chatrooms"
			? "chatrooms"
			: routeView === "active"
				? "pika"
				: nodeId || routeTerminal || resumeSessionId
					? "agents"
					: layout.domain,
	);
	const [pikaSection, setPikaSection] = useState<PikaArchiveSection>(() => (routeView === "active" ? "active" : "sessions"));
	const prevRouteViewRef = useRef<WorkspaceRouteView>(routeView);
	useEffect(() => {
		const prev = prevRouteViewRef.current;
		prevRouteViewRef.current = routeView;
		if (routeView === "chatrooms") {
			setDomain("chatrooms");
		} else if (routeView === "active") {
			setDomain("pika");
			setPikaSection("active");
		} else if (prev !== "workspace") {
			setDomain("agents");
		}
	}, [routeView]);
	useEffect(() => {
		if (resumeSessionId) setDomain("agents");
	}, [resumeSessionId]);
	const placeMenu = useMenu();
	const onlineRelaySessions = useOnlineSessions(relayOn && (domain === "agents" || domain === "pika") ? RELAY_BADGE_POLL_MS : false);
	const onlineSessions = onlineRelaySessions.sessions.data?.items.length ?? 0;
	const { editorFor, hasDirty } = useEditors(client, snapshot);
	const hubVersion = useSyncExternalStore(hub.subscribe, hub.getVersion);
	const registry = useMemo(() => new SlotRegistry(), []);
	const rendererFallback = useSyncExternalStore(registry.subscribeRenderers, registry.fallback);
	const api = useApi();
	const { keys, keysVersion, presentation, projects: workspaceProjects } = useWorkspaceProjects(api, snapshot);
	// RFC-008 server-authoritative Workspaces + agent workspace assignments.
	const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
	const [agentWorkspaceOverrides, setAgentWorkspaceOverrides] = useState<Map<string, string | null>>(() => new Map());
	const agentWorkspaceOverridesRef = useRef(agentWorkspaceOverrides);
	agentWorkspaceOverridesRef.current = agentWorkspaceOverrides;
	const assignWorkspaceSeqRef = useRef<Map<string, number>>(new Map());
	const assignWorkspaceConfirmedSeqRef = useRef<Map<string, number>>(new Map());
	const assignWorkspaceInFlightRef = useRef<Map<string, number>>(new Map());
	const assignWorkspaceBaselineRef = useRef<Map<string, { hadPrev: boolean; value: string | null }>>(new Map());
	const prevLiveWorkspaceIdsRef = useRef<Map<string, string | null>>(new Map());
	const workspaceSyncSeqRef = useRef(0);
	const workspaceFetchSeqRef = useRef(0);
	const [creatingWorkspace, setCreatingWorkspace] = useState(false);
	const [renamingWorkspace, setRenamingWorkspace] = useState<WorkspaceSummary | null>(null);
	const [deletingWorkspace, setDeletingWorkspace] = useState<WorkspaceSummary | null>(null);
	const refreshWorkspaces = useCallback(async () => {
		const fetchSeq = ++workspaceFetchSeqRef.current;
		const seqAtStart = workspaceSyncSeqRef.current;
		try {
			const [wsRes, agentsRes] = await Promise.all([
				api.workspaces().catch(() => null),
				api.agents({ kind: "agent" }).catch(() => null),
			]);
			if (workspaceFetchSeqRef.current !== fetchSeq) return;
			if (wsRes?.items) setWorkspaces(wsRes.items);
			if (agentsRes?.items && workspaceSyncSeqRef.current === seqAtStart) {
				setAgentWorkspaceOverrides((current) => {
					const next = new Map<string, string | null>();
					for (const item of agentsRes.items) {
						next.set(`${item.nodeId}\n${item.agentId}`, item.workspaceId ?? null);
					}
					for (const inFlightKey of assignWorkspaceInFlightRef.current.keys()) {
						if (current.has(inFlightKey)) {
							next.set(inFlightKey, current.get(inFlightKey) ?? null);
						}
					}
					return next;
				});
			}
		} catch {
			// Older server without `/api/v1/workspaces`: stay empty quietly.
		}
	}, [api]);
	// Refresh Workspaces on mount and whenever returning to the coding Agents domain.
	const prevDomainForWorkspacesRef = useRef<ShellDomain | null>(null);
	useEffect(() => {
		const prev = prevDomainForWorkspacesRef.current;
		prevDomainForWorkspacesRef.current = domain;
		if (prev === null || (domain === "agents" && prev !== "agents")) {
			void refreshWorkspaces();
		}
	}, [domain, refreshWorkspaces]);
	// Reconcile live `workspace.sync` -> `agent.status` `workspaceId` transitions so stale mount-time
	// overrides never shadow live moves (and refresh Workspaces so counts/new rooms stay current).
	useEffect(() => {
		const currentLive = collectLiveWorkspaceIds(snapshot.nodes);
		const result = reconcileWorkspaceOverrides(
			prevLiveWorkspaceIdsRef.current,
			currentLive,
			agentWorkspaceOverridesRef.current,
		);
		prevLiveWorkspaceIdsRef.current = currentLive;
		if (result.changedKeys.length > 0) {
			workspaceSyncSeqRef.current += 1;
		}
		if (result.overrideRemoved) {
			setAgentWorkspaceOverrides(result.nextOverrides);
		}
		if (result.externalChangedKeys.length > 0 || result.firstSeenConflicts.length > 0) {
			void refreshWorkspaces();
		}
	}, [snapshot.nodes, refreshWorkspaces]);
	// RFC-008 repo-less Conversations domain state.
	const conversations = useMemo(() => listConversations(snapshot.nodes), [snapshot.nodes]);
	const [selectedConversationKey, setSelectedConversationKey] = useState<string | undefined>();
	const [conversationDraft, setConversationDraft] = useState(false);
	const activeConversation = useMemo(() => {
		if (conversationDraft) return undefined;
		if (selectedConversationKey) {
			const matched = conversations.find((item) => item.key === selectedConversationKey);
			if (matched) return matched;
		}
		return conversations[0];
	}, [conversationDraft, conversations, selectedConversationKey]);
	// Each node's checkouts as projects, worktrees, and places, once it has listed them.
	const railNodes = useMemo(() => {
		const out = new Map<string, RailNode>();
		for (const view of snapshot.nodes) {
			if (view.checkouts)
				out.set(view.info.id, railNode(view.info.id, view.checkouts, { keyOf: (item) => keys.keyOf(item), rows: workspaceProjects.rows }));
		}
		return out;
		// keysVersion: a key learned regroups.
	}, [snapshot, keys, keysVersion, workspaceProjects]);
	const [quickOpen, setQuickOpen] = useState(false);
	const [modeSwitcherOpen, setModeSwitcherOpen] = useState(false);
	const [codeTermOpen, setCodeTermOpen] = useState(false);
	const [companionWidth, setCompanionWidth] = useState(DEFAULT_COMPANION_WIDTH);
	const [companionDraft, setCompanionDraft] = useState(false);
	const [boundAgentByNode, setBoundAgentByNode] = useState<Record<string, string>>({});
	const [companionDraftKeyByNode, setCompanionDraftKeyByNode] = useState<Record<string, string>>({});
	const [companionAgentMountKey, setCompanionAgentMountKey] = useState<Record<string, string>>({});
	const pendingSpawnsRef = useRef(
		new Map<
			string,
			{
				node: string;
				nonce: string;
				pendingId: string;
				draftPlace: string;
				targetPlace: string;
				originalDraftTab: DraftTab;
				createWorktreeBranch?: string;
				promotedAgentId?: string;
				cancelled: boolean;
			}
		>(),
	);
	const pendingCompanionSpawnsRef = useRef(
		new Map<
			string,
			{
				node: string;
				nonce: string;
				pendingId: string;
				surfaceKey: string;
				targetPlace: string;
				createWorktreeBranch?: string;
				majorMode: MajorMode;
			}
		>(),
	);
	const pendingConversationsRef = useRef(new Map<string, { node: string; nonce: string; pendingKey: string }>());
	const selectedConversationKeyRef = useRef<string | undefined>(selectedConversationKey);
	const boundAgentByNodeRef = useRef<Record<string, string>>(boundAgentByNode);
	useEffect(() => {
		selectedConversationKeyRef.current = selectedConversationKey;
	}, [selectedConversationKey]);
	useEffect(() => {
		boundAgentByNodeRef.current = boundAgentByNode;
	}, [boundAgentByNode]);
	const [codeSelection, setCodeSelection] = useState<CodeEditorSelection | null>(null);
	const [pinnedSurfaceChips, setPinnedSurfaceChips] = useState<SurfaceContextChip[]>([]);
	const [dismissedAutoChipKeys, setDismissedAutoChipKeys] = useState<ReadonlySet<string>>(() => new Set());
	const [reviewComments, setReviewComments] = useState<ReviewComment[]>([]);
	const [sendingReviewComments, setSendingReviewComments] = useState(false);
	const [browserLiveState, setBrowserLiveState] = useState<BrowserLiveState>(INITIAL_BROWSER_LIVE_STATE);
	const [browserPinMode, setBrowserPinMode] = useState(false);
	const [browserRecentPages, setBrowserRecentPages] = useState<BrowserPageItem[]>([]);
	const [browserPinnedElements, setBrowserPinnedElements] = useState<BrowserPinnedElement[]>([]);
	const [browserEventErrors, setBrowserEventErrors] = useState<BrowserConsoleError[]>([]);
	const browserPinImagesRef = useRef(new Map<string, string>());
	const browserControllerRef = useRef<BrowserController | null>(null);
	const [desktopNodeId, setDesktopNodeId] = useState<string | undefined>(undefined);
	const [desktopDisplayId, setDesktopDisplayId] = useState<string>("primary");
	const [desktopLiveState, setDesktopLiveState] = useState<DesktopLiveState>(INITIAL_DESKTOP_LIVE_STATE);
	const [desktopSnapshotMode, setDesktopSnapshotMode] = useState(false);
	const [desktopSnapshots, setDesktopSnapshots] = useState<DesktopSidebarSnapshot[]>([]);
	const desktopSnapshotImagesRef = useRef(new Map<string, string>());
	const desktopControllerRef = useRef<DesktopController | null>(null);
	const attachCountsRef = useRef(new Map<string, number>());
	const [killing, setKilling] = useState<Killing | null>(null);
	const [closing, setClosing] = useState<Closing | null>(null);
	const [addingCheckout, setAddingCheckout] = useState<string | null>(null);
	const [cloningCheckout, setCloningCheckout] = useState<string | null>(null);
	const [addNodeOpen, setAddNodeOpen] = useState(false);
	const [creatingWorktree, setCreatingWorktree] = useState<{ node: string; checkoutId: string } | null>(null);
	const [removingWorktree, setRemovingWorktree] = useState<RemovingWorktree | null>(null);
	const [editingSettings, setEditingSettings] = useState<{ node: string; checkoutId: string } | null>(null);
	const [spawningAgent, setSpawningAgent] = useState<{ node: string; place: string } | null>(null);
	const [clientSettingsSection, setClientSettingsSection] = useState<ClientSettingsSection | null>(null);
	const [settingsDirectNodeId, setSettingsDirectNodeId] = useState<string | undefined>(undefined);
	const [deletingAgent, setDeletingAgent] = useState<{ node: string; agent: AgentInfo } | null>(null);
	const [unreadAgents, setUnreadAgents] = useState<ReadonlySet<string>>(() => new Set());
	const [repairing, setRepairing] = useState<string | null>(null);
	const [notice, setNotice] = useState<UndoNotice | null>(null);
	const [busy, setBusy] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [actionErrorRequestId, setActionErrorRequestId] = useState<string | null>(null);
	const [lingerWarning, setLingerWarning] = useState(false);
	const [localNodeIdentity, setLocalNodeIdentity] = useState<LocalDesktopNodeIdentity | undefined>(undefined);
	const desktopBridge = desktop.bridge ?? getDesktopBridge();
	const [permission, requestPermission] = useNotificationPermission();
	const { catalogs: modelCatalogs, refreshModels } = useNodeModelCatalog(client, snapshot);
	const aggregatedModelProviders = useMemo(() => {
		const list: AgentModelProviderCatalog[] = [];
		for (const providers of modelCatalogs.values()) list.push(...providers);
		return list;
	}, [modelCatalogs]);
	const openClientSettings = useCallback((section: ClientSettingsSection = "general", directNodeId?: string) => {
		setSettingsDirectNodeId(directNodeId);
		setClientSettingsSection(section);
	}, []);
	const closeClientSettings = useCallback(() => {
		setClientSettingsSection(null);
		setSettingsDirectNodeId(undefined);
	}, []);
	useEffect(() => {
		const onOpenSettings = (event: Event) => {
			const detail = (event as CustomEvent<{ section?: unknown }>).detail;
			const next = isClientSettingsSection(detail?.section) ? detail.section : "general";
			openClientSettings(next);
		};
		window.addEventListener("pika:open-settings", onOpenSettings);
		return () => window.removeEventListener("pika:open-settings", onOpenSettings);
	}, [openClientSettings]);
	const refreshAllModels = useCallback(() => {
		for (const view of snapshot.nodes) {
			if (view.link.kind === "ready") void refreshModels(view.info.id);
		}
	}, [refreshModels, snapshot.nodes]);
	const handleConnectProvider = useCallback(
		(nodeId: string, providerId?: string) => {
			openClientSettings("models", providerId === "magpie" ? undefined : nodeId);
		},
		[openClientSettings],
	);
	const commands = useRef<PageCommands>({});
	useKeyDispatch(commands);
	usePreloads();
	const latest = useRef({ snapshot, railNodes, nodeId, routeTerminal, domain });
	latest.current = { snapshot, railNodes, nodeId, routeTerminal, domain };

	const viewOf = useCallback((node: string) => latest.current.snapshot.nodes.find((item) => item.info.id === node), []);
	const terminalOf = useCallback(
		(node: string, terminalId: string) => viewOf(node)?.terminals.find((item) => item.terminalId === terminalId),
		[viewOf],
	);
	const agentOf = useCallback((node: string, agentId: string) => viewOf(node)?.agents?.find((item) => item.agentId === agentId), [viewOf]);
	const checkoutOf = (node: string, checkoutId: string) => viewOf(node)?.checkouts?.find((item) => item.id === checkoutId);
	const homeOf = (node: string) => {
		const link = viewOf(node)?.link;
		return link?.kind === "ready" ? link.welcome.home : "/";
	};
	/**
	 * Where a terminal or RPC agent is: the worktree its node places it in (`checkoutId`, `worktreePath`, following its
	 * shell's cwd), else "Other". A hidden checkout's items fall to "Other" at once, and an undo brings them back.
	 */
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
	/** A place in words, for a row's second line: `branch · project`. */
	const whereOf = useCallback((node: string, place: string) => placeWords(latest.current.railNodes.get(node)?.places.get(place)), []);

	// --- Placing terminals, agents, and opening files --------------------------------------------------------

	const clearAgentUnread = useCallback((node: string, agentId: string) => {
		const key = agentInboxKey(node, agentId);
		setUnreadAgents((current) => {
			if (!current.has(key)) return current;
			const next = new Set(current);
			next.delete(key);
			return next;
		});
	}, []);

	const revealed = useRef<string | undefined>(undefined);
	/** Shows a pane: its place, its tab, and focus in it; the address follows. */
	const showPane = useCallback(
		(node: string, terminalId: string, place?: string) => {
			const terminal = terminalOf(node, terminalId);
			if (!terminal) return;
			hub.get(node).reveal(place ?? hub.get(node).placeOf(terminalId) ?? placeFor(node, terminal), terminalId);
			revealed.current = `${node}\n${terminalId}`;
			navigate(`/workspace/${encodeURIComponent(node)}/${encodeURIComponent(terminalId)}`);
		},
		[hub, navigate, placeFor, terminalOf],
	);

	/** Shows a managed RPC agent tab: its place, its tab, and the address; ThreadTabShell owns attach/detach. */
	const showAgent = useCallback(
		(node: string, agentId: string, place?: string) => {
			const agent = agentOf(node, agentId);
			if (!agent) return;
			const ws = hub.get(node);
			ws.revealAgent(place ?? ws.placeOfAgent(agentId) ?? placeFor(node, agent), agentId);
			clearAgentUnread(node, agentId);
			setCompanionDraft(false);
			setBoundAgentByNode((current) => (current[node] === agentId ? current : { ...current, [node]: agentId }));
			if (!isSpeculativeAgentId(agentId)) {
				revealed.current = `${node}\nagent:${agentId}`;
				navigate(`/workspace/${encodeURIComponent(node)}/agent:${encodeURIComponent(agentId)}`);
			} else if (latest.current.nodeId !== node || latest.current.routeTerminal) {
				revealed.current = undefined;
				navigate(`/workspace/${encodeURIComponent(node)}`);
			}
		},
		[agentOf, clearAgentUnread, hub, navigate, placeFor],
	);

	// Atomically promote speculative `pending:<nonce>` tabs/panes/conversations in the same commit as `NodesClient`.
	useEffect(() => {
		if (!client) return;
		return client.onSpeculativePromoted((promotedNode, pendingId, realAgent, nonce) => {
			const tracked = pendingSpawnsRef.current.get(nonce);
			if (tracked && tracked.node === promotedNode) {
				if (tracked.cancelled) return;
				tracked.promotedAgentId = realAgent.agentId;
				const targetWs = hub.get(promotedNode);
				const daemonPlace = placeFor(promotedNode, realAgent);
				const resolvedPlace = tracked.createWorktreeBranch
					? tracked.targetPlace
					: daemonPlace !== OTHER
						? daemonPlace
						: tracked.targetPlace;
				const promo = targetWs.promoteAgentTab(pendingId, realAgent.agentId, resolvedPlace);
				// Only update route if the user is STILL actively viewing this tab on this node (never yank navigation!).
				if (
					promo.found &&
					promo.wasActive &&
					latest.current.nodeId === promotedNode &&
					latest.current.domain === "agents"
				) {
					revealed.current = `${promotedNode}\nagent:${realAgent.agentId}`;
					navigate(`/workspace/${encodeURIComponent(promotedNode)}/agent:${encodeURIComponent(realAgent.agentId)}`, {
						replace: true,
					});
				}
				return;
			}

			const comp = pendingCompanionSpawnsRef.current.get(nonce);
			if (comp && comp.node === promotedNode) {
				const targetWs = hub.get(promotedNode);
				const daemonPlace = placeFor(promotedNode, realAgent);
				const resolvedPlace = comp.createWorktreeBranch
					? comp.targetPlace
					: daemonPlace !== OTHER
						? daemonPlace
						: comp.targetPlace;
				targetWs.knowAgent(realAgent.agentId);
				targetWs.update(resolvedPlace, (current) =>
					tabOfAgent(current, realAgent.agentId) ? current : addTab(current, agentTab(realAgent.agentId), { activate: false }),
				);
				saveSessionMajorMode(`${promotedNode}:${realAgent.agentId}`, comp.majorMode);
				setCompanionAgentMountKey((prev) => ({
					...prev,
					[`${promotedNode}:${realAgent.agentId}`]: comp.surfaceKey,
				}));
				setBoundAgentByNode((current) =>
					current[promotedNode] === pendingId ? { ...current, [promotedNode]: realAgent.agentId } : current,
				);
				if (boundAgentByNodeRef.current[promotedNode] === pendingId) {
					boundAgentByNodeRef.current = { ...boundAgentByNodeRef.current, [promotedNode]: realAgent.agentId };
				}
				return;
			}

			const conv = pendingConversationsRef.current.get(nonce);
			if (conv && conv.node === promotedNode) {
				const realKey = conversationKey(promotedNode, realAgent.agentId);
				setSelectedConversationKey((current) => (current === conv.pendingKey ? realKey : current));
			}
		});
	}, [client, hub, navigate, placeFor]);

	// A pane or RPC agent named in the address (a link, a notification, a reload) shows once the node lists it.
	useEffect(() => {
		if (!nodeId || !routeTerminal || !railNodes.has(nodeId)) return;
		const key = `${nodeId}\n${routeTerminal}`;
		if (revealed.current === key) return;
		if (routeTerminal.startsWith("agent:")) {
			const routeAgentId = routeTerminal.slice("agent:".length);
			if (!selected?.agentsListed) return;
			const agent = selected.agents?.find((item) => item.agentId === routeAgentId);
			if (!agent) return;
			revealed.current = key;
			const ws = hub.get(nodeId);
			ws.revealAgent(ws.placeOfAgent(routeAgentId) ?? placeFor(nodeId, agent), routeAgentId);
			clearAgentUnread(nodeId, routeAgentId);
			return;
		}
		if (!selected?.listed) return;
		const terminal = selected.terminals.find((item) => item.terminalId === routeTerminal);
		if (!terminal) return;
		revealed.current = key;
		const ws = hub.get(nodeId);
		ws.reveal(ws.placeOf(routeTerminal) ?? placeFor(nodeId, terminal), routeTerminal);
	}, [nodeId, routeTerminal, selected, railNodes, hub, placeFor, clearAgentUnread]);

	// Each listed node's terminals and RPC agents in its workspaces: gone ones leave, new ones get a tab in their place.
	useEffect(() => {
		for (const view of snapshot.nodes) {
			const rail = railNodes.get(view.info.id);
			if (view.link.kind !== "ready" || !rail) continue;
			const ws = hub.get(view.info.id);
			ws.reconcile(
				view.terminals.map((terminal) => ({
					terminalId: terminal.terminalId,
					place: ws.placeOf(terminal.terminalId) ?? placeOfTerminal(rail.places, terminal),
					exited: Boolean(terminal.exited),
					keepExited: keepsPaneOnExit(terminal),
				})),
				view.listed,
			);
			ws.reconcileAgents(
				(view.agents ?? [])
					.filter((agent) => !agent.archived)
					.map((agent) => ({
						agentId: agent.agentId,
						place: ws.placeOfAgent(agent.agentId) ?? placeOfTerminal(rail.places, agent),
						exited: agent.runState === "hibernated" || Boolean(agent.exited),
					})),
				Boolean(view.agentsListed),
			);
		}
	}, [snapshot, railNodes, hub]);

	// Every file and diff tab's content in its node's editor store; restored files that cannot be read go.
	useEffect(() => {
		if (!client) return;
		for (const view of snapshot.nodes) {
			const node = view.info.id;
			const files = client.files(node);
			if (!files) continue;
			const store = editorFor(node);
			store.setFiles(files);
			const ws = hub.get(node);
			const wanted = new Map<string, FileTabSpec | DiffTabSpec>();
			for (const layoutOf of ws.getSnapshot().layouts.values())
				for (const tab of Object.values(layoutOf.tabs)) if (tab.kind === "file" || tab.kind === "diff") wanted.set(tab.id, tab);
			for (const [key, tab] of wanted) {
				if (store.tab(key)) continue;
				if (tab.kind === "diff") {
					void store.openDiff(tab.path, tab.mode, tab.from);
					continue;
				}
				void store.open(tab.path).then(() => {
					if (!ws.restoredFiles().has(key)) return;
					const body = store.tab(key);
					if (body?.kind === "file" && (body.body.kind === "missing" || body.body.kind === "failed")) ws.failedToOpen(key);
					else ws.opened(key);
				});
			}
			for (const tab of store.getSnapshot().tabs) if (!wanted.has(tab.key)) store.close(tab.key);
			pruneCodeEditorModels(node, new Set(wanted.keys()));
		}
	}, [client, snapshot, hub, hubVersion, editorFor]);

	/**
	 * Opens a file or diff tab by the placement rule: beside the terminal it came from (`source`), else beside the
	 * focused group. Focus moves to it only when `focus` says so.
	 */
	const openEditor = useCallback(
		(
			node: string,
			tab: FileTabSpec | DiffTabSpec,
			options: { source?: string; focus?: boolean; at?: { line: number; column?: number } } = {},
		): string => {
			const ws = hub.get(node);
			const place = (options.source && ws.placeOf(options.source)) || placeShown(node);
			const layoutOf = ws.layout(place);
			const sourceTab = options.source ? tabOfTerminal(layoutOf, options.source) : undefined;
			const sourceGroupId = sourceTab ? groupOf(layoutOf, sourceTab.id)?.id : undefined;
			ws.openEditor(place, tab, { ...(sourceGroupId ? { sourceGroupId } : {}), ...(options.focus ? { focus: true } : {}) });
			const store = editorFor(node);
			store.setFiles(client?.files(node));
			if (tab.kind === "file") void store.open(tab.path, options.at);
			else void store.openDiff(tab.path, tab.mode, tab.from);
			return place;
		},
		[client, editorFor, hub, placeShown],
	);

	const openChange = useCallback(
		(node: string, change: Change) => {
			if (change.submodule) return;
			const mode = changeMode(change);
			openEditor(node, mode ? diffTab(change.path, mode, change.from) : fileTab(change.path));
		},
		[openEditor],
	);

	// The bridge's /pika-open and /pika-diff open beside the pane that asked, which comes on screen. A tab in the
	// background ignores them (NODE.md, "Requests from the bridge"). A pane whose terminal ends loses its leaf.
	const onNodeEvent = useRef<(node: string, event: NodeEvent) => void>(() => {});
	useEffect(() => {
		if (!client) return;
		return client.onEvent((node, event) => onNodeEvent.current(node, event));
	}, [client]);
	// Terminals hung up by closing their pane leave the node's list once they exit.
	const closedPanes = useMemo(
		() => client && new ClosedPanes(client, (error) => setActionError(error instanceof Error ? error.message : String(error))),
		[client],
	);

	// --- Panes -----------------------------------------------------------------------------------------------

	/** The `PaneHost` for one terminal tab, read fresh each time; `focus` sends focus to the pane it leaves focused. */
	const paneHost = useCallback(
		(node: string, place: string, tabId: string, focus = true): PaneHost | undefined => {
			if (!client || !closedPanes) return undefined;
			const ws = hub.get(node);
			return {
				client,
				node,
				closed: closedPanes,
				read: () => {
					const tab = ws.layout(place).tabs[tabId];
					return tab?.kind === "terminal" ? { tree: tab.panes, focused: tab.focused } : undefined;
				},
				write: (tab) => {
					for (const id of paneLeaves(tab.tree)) ws.know(id);
					ws.update(
						place,
						(current) => setPanes(current, tabId, tab.tree, tab.focused),
						focus ? { tabId, terminalId: tab.focused } : undefined,
					);
				},
				closeTab: () => ws.update(place, (current) => closeTab(current, tabId, { forget: true })),
				// The client's list now, not the last render's: an event can arrive before the render that lists its terminal.
				terminal: (id) =>
					client
						.getSnapshot()
						.nodes.find((view) => view.info.id === node)
						?.terminals.find((item) => item.terminalId === id),
			};
		},
		[client, closedPanes, hub],
	);

	const reportActionError = useCallback((error: unknown) => {
		setActionError(error instanceof Error ? error.message : String(error));
		setActionErrorRequestId(error instanceof NodeRequestError && error.requestId ? error.requestId : null);
	}, []);

	const run = useCallback(
		async (action: () => Promise<unknown>) => {
			setBusy(true);
			setActionError(null);
			setActionErrorRequestId(null);
			try {
				await action();
			} catch (error) {
				reportActionError(error);
			} finally {
				setBusy(false);
			}
		},
		[reportActionError],
	);

	/** Runs optimistic per-entity mutations without setting the global `busy` lock (prevents lock bleed to unrelated controls). */
	const runOptimistic = useCallback(
		async (action: () => Promise<unknown>) => {
			setActionError(null);
			setActionErrorRequestId(null);
			try {
				await action();
			} catch (error) {
				reportActionError(error);
			}
		},
		[reportActionError],
	);

	onNodeEvent.current = (node, event) => {
		if (event.type === "agent.event") {
			const ev = event.event as Record<string, unknown> | undefined;
			const evType = typeof ev?.type === "string" ? ev.type : "";
			if (evType === "browser_console_error" || evType === "console_error") {
				const rawMessage = typeof ev?.message === "string" ? ev.message : typeof ev?.text === "string" ? ev.text : "";
				if (rawMessage.trim()) {
					const source = typeof ev?.source === "string" ? ev.source : typeof ev?.url === "string" ? ev.url : undefined;
					const line = typeof ev?.line === "number" ? ev.line : typeof ev?.lineNumber === "number" ? ev.lineNumber : undefined;
					setBrowserEventErrors((prev) =>
						[
							{
								id: `bc-${Date.now()}-${prev.length}`,
								message: sanitize(rawMessage),
								...(source ? { source: sanitize(source) } : {}),
								...(line !== undefined ? { line } : {}),
								timestamp: Date.now(),
							},
							...prev,
						].slice(0, 50),
					);
				}
			}
			return;
		}
		if (event.type === "term.exit" || event.type === "term.removed") {
			closedPanes?.event(node, event);
			const ws = hub.get(node);
			const place = ws.placeOf(event.terminalId);
			const tab = place ? tabOfTerminal(ws.layout(place), event.terminalId) : undefined;
			const host = place && tab ? paneHost(node, place, tab.id, false) : undefined;
			if (host) paneEvent(host, event);
			return;
		}
		if (event.type !== "pane.open" && event.type !== "pane.diff") return;
		if (document.visibilityState !== "visible") return;
		const tab = event.type === "pane.open" ? fileTab(event.path) : diffTab(event.path, event.staged ? "staged" : "worktree");
		const at =
			event.type === "pane.open" && event.line ? { line: event.line, ...(event.column ? { column: event.column } : {}) } : undefined;
		const place = openEditor(node, tab, { source: event.terminalId, ...(at ? { at } : {}) });
		const ws = hub.get(node);
		if (ws.active !== place) ws.setActive(place);
		if (latest.current.nodeId !== node) navigate(`/workspace/${encodeURIComponent(node)}/${encodeURIComponent(event.terminalId)}`);
	};

	/**
	 * A new terminal in `place`'s worktree (the node's home for "Other"), in `groupId` (the focused group by default),
	 * with focus; `argv` runs in it.
	 */
	const newTerminal = useCallback(
		(node: string, place: string, groupId?: string, argv?: string[]) =>
			void run(async () => {
				if (!client) return;
				const ws = hub.get(node);
				const release = ws.holdNewTerminals();
				try {
					const created = await client.createTerminal(node, { cols: 80, rows: 24 }, placePath(place), argv);
					ws.know(created.terminalId);
					const tab = terminalTab(created.terminalId);
					ws.update(place, (current) => addTab(current, tab, groupId ? { groupId } : {}), {
						tabId: tab.id,
						terminalId: created.terminalId,
					});
					if (ws.active !== place) ws.setActive(place);
				} finally {
					release();
				}
			}),
		[client, hub, run],
	);

	const splitFocused = (node: string, place: string, tabId: string, direction: "row" | "column") =>
		void run(async () => {
			const host = paneHost(node, place, tabId);
			if (!host) return;
			const release = hub.get(node).holdNewTerminals();
			try {
				await splitPane(host, direction);
			} finally {
				release();
			}
		});

	const closePaneOf = (node: string, place: string, tabId: string, terminalId: string) =>
		void run(async () => {
			const host = paneHost(node, place, tabId);
			if (host) await closePane(host, terminalId);
		});

	/** An exited setup terminal's footer: Rerun or Open shell here put a new terminal in its pane; Close ends both. */
	const setupAction = useRef<(node: string, terminalId: string, action: SetupAction) => Promise<void>>(async () => {});
	setupAction.current = (node, terminalId, action) =>
		run(async () => {
			const nodeWs = hub.get(node);
			const owner = nodeWs.placeOf(terminalId);
			const tab = owner ? tabOfTerminal(nodeWs.layout(owner), terminalId) : undefined;
			const host = owner && tab ? paneHost(node, owner, tab.id) : undefined;
			if (!host) return;
			if (action === "close") return await closePane(host, terminalId);
			const release = nodeWs.holdNewTerminals();
			try {
				if (action === "rerun") await rerunPane(host, terminalId);
				else await shellPane(host, terminalId);
			} finally {
				release();
			}
		});
	const onSetupAction = useCallback(
		(node: string, terminalId: string, action: SetupAction) => setupAction.current(node, terminalId, action),
		[],
	);

	/** Closes a tab, asking first when its file has unsaved edits. A terminal tab's terminals keep running. */
	const requestClose = (node: string, place: string, tabId: string) => {
		const ws = hub.get(node);
		const tab = ws.layout(place).tabs[tabId];
		if (!tab) return;
		if (tab.kind === "agent" && isSpeculativeAgentId(tab.agentId)) {
			const nonce = client?.getSpeculativeNonce(node, tab.agentId);
			if (nonce) {
				const tracked = pendingSpawnsRef.current.get(nonce);
				if (tracked) tracked.cancelled = true;
				client?.cancelSpeculativeThread(node, nonce);
			}
			ws.update(place, (current) => closeTab(current, tabId, { forget: true }));
			return;
		}
		const editor = tab.kind === "file" ? editorFor(node).tab(tabId) : undefined;
		if (editor && isDirty(editor)) {
			setClosing({ node, place, tabId, name: editor.name });
			return;
		}
		ws.update(place, (current) => closeTab(current, tabId, { forget: tab.kind === "draft" }));
	};

	// --- What is on screen -----------------------------------------------------------------------------------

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
	const prevActiveAgentForCompanionRef = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!readyId || !activeAgent) {
			prevActiveAgentForCompanionRef.current = activeAgent;
			return;
		}
		if (prevActiveAgentForCompanionRef.current === activeAgent) return;
		prevActiveAgentForCompanionRef.current = activeAgent;
		setCompanionDraft(false);
		setBoundAgentByNode((current) => (current[readyId] === activeAgent ? current : { ...current, [readyId]: activeAgent }));
	}, [readyId, activeAgent]);
	const resolvedBoundAgentId = useMemo(() => {
		if (!ready) return undefined;
		const liveAgents = (ready.agents ?? []).filter((a) => !a.archived);
		const remembered = boundAgentByNode[ready.info.id];
		if (remembered && liveAgents.some((a) => a.agentId === remembered)) return remembered;
		if (activeAgent && liveAgents.some((a) => a.agentId === activeAgent)) return activeAgent;
		const tabAgent = workspace
			? Object.values(workspace.tabs).find((t): t is AgentTab => t.kind === "agent" && liveAgents.some((a) => a.agentId === t.agentId))
			: undefined;
		if (tabAgent) return tabAgent.agentId;
		const inPlace = place ? liveAgents.find((a) => placeFor(ready.info.id, a) === place) : undefined;
		return (inPlace ?? liveAgents[0])?.agentId;
	}, [activeAgent, boundAgentByNode, place, placeFor, ready, workspace]);
	const boundAgentInfo = ready && resolvedBoundAgentId ? ready.agents?.find((item) => item.agentId === resolvedBoundAgentId) : undefined;
	const boundAgentThread = ready && resolvedBoundAgentId ? ready.agentThreads?.get(resolvedBoundAgentId) : undefined;
	const boundAgentRunState = boundAgentInfo ? (boundAgentThread?.runState ?? boundAgentInfo.runState) : undefined;
	const boundAgentRunning =
		boundAgentRunState === "running" || boundAgentRunState === "waiting_approval" || boundAgentRunState === "queued";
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
	// The header's session: the pane on screen, else (an editor or diff in focus) the place's last focused pane.
	const headerInfo = ready && place ? recentTerminals.shown(ready.info.id, place, onScreen, ready.terminals) : undefined;
	const editors = ready ? editorFor(ready.info.id) : undefined;
	const editorSnapshot = useSyncExternalStore(editors?.subscribe ?? noop, editors?.getSnapshot ?? (() => EMPTY_EDITORS));
	const readyFiles = ready && client?.files(ready.info.id);

	// Track RFC-004 agents that transitioned from running -> waiting_approval / idle while not actively focused.
	const prevAgentStatuses = useRef(new Map<string, AgentInfo["runState"]>());
	useEffect(() => {
		const prev = prevAgentStatuses.current;
		const nextPrev = new Map<string, AgentInfo["runState"]>();
		const toAdd: string[] = [];
		const toRemove: string[] = [];
		for (const view of snapshot.nodes) {
			for (const agent of view.agents ?? []) {
				const key = agentInboxKey(view.info.id, agent.agentId);
				nextPrev.set(key, agent.runState);
				const was = prev.get(key);
				const isFocused = ready?.info.id === view.info.id && activeAgent === agent.agentId && document.visibilityState === "visible";
				if (was === "running" && (agent.runState === "waiting_approval" || agent.runState === "idle") && !isFocused) {
					toAdd.push(key);
				} else if (isFocused || agent.runState === "running") {
					toRemove.push(key);
				}
			}
		}
		prevAgentStatuses.current = nextPrev;
		if (toAdd.length || toRemove.length) {
			setUnreadAgents((current) => {
				let changed = false;
				const next = new Set(current);
				for (const key of toAdd) {
					if (!next.has(key)) {
						next.add(key);
						changed = true;
					}
				}
				for (const key of toRemove) {
					if (next.delete(key)) changed = true;
				}
				return changed ? next : current;
			});
		}
	}, [snapshot, ready?.info.id, activeAgent]);

	// Check Linux systemd user linger status and local node identity once per Desktop session.
	useEffect(() => {
		const localNode = desktopBridge?.localNode;
		if (!localNode) {
			setLocalNodeIdentity(undefined);
			return;
		}
		let cancelled = false;
		void localNode
			.getStatus()
			.then((status) => {
				if (cancelled) return;
				const raw = status.lingerStatus?.toLowerCase() ?? "";
				setLingerWarning(raw === "no" || raw.includes("linger=no"));
				setLocalNodeIdentity(extractLocalNodeIdentity(status));
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [desktopBridge]);

	// Handle ?resume=<sessionId> deep link from Dashboard or SessionView.
	const resumedRef = useRef<string | null>(null);
	useEffect(() => {
		if (!resumeSessionId || !ready || !client) return;
		const key = `${ready.info.id}\n${resumeSessionId}`;
		if (resumedRef.current === key) return;
		resumedRef.current = key;
		void (async () => {
			try {
				const resumed = await client.resumeAgent(ready.info.id, resumeSessionId);
				if (isConversationAgent(resumed)) {
					setDomain("conversations");
					setLayout({ domain: "conversations", railOpen: true });
					setConversationDraft(false);
					setSelectedConversationKey(conversationKey(ready.info.id, resumed.agentId));
					setSearchParams(
						(prev) => {
							const next = new URLSearchParams(prev);
							next.delete("resume");
							return next;
						},
						{ replace: true },
					);
					return;
				}
				const targetWs = hub.get(ready.info.id);
				const targetPlace = placeFor(ready.info.id, resumed);
				targetWs.knowAgent(resumed.agentId);
				targetWs.revealAgent(targetPlace, resumed.agentId);
				setSearchParams(
					(prev) => {
						const next = new URLSearchParams(prev);
						next.delete("resume");
						return next;
					},
					{ replace: true },
				);
				navigate(`/workspace/${encodeURIComponent(ready.info.id)}/agent:${encodeURIComponent(resumed.agentId)}`, { replace: true });
			} catch (error) {
				if (error instanceof NodeRequestError && error.code === "origin_unavailable") {
					setActionError(
						`Origin unavailable: the original session JSONL for ${resumeSessionId} is no longer on ${ready.info.name}. Open its transcript in Dashboard instead.`,
					);
					setActionErrorRequestId(error.requestId ?? null);
				} else {
					reportActionError(error);
				}
				setSearchParams(
					(prev) => {
						const next = new URLSearchParams(prev);
						next.delete("resume");
						return next;
					},
					{ replace: true },
				);
			}
		})();
	}, [resumeSessionId, ready, client, hub, placeFor, navigate, setLayout, setSearchParams, reportActionError]);

	// The rail's inbox: every agent on every node, by what the user has to do; held still while the pointer is on it.
	const [hovering, setHovering] = useState(false);
	const agents = useMemo(
		() =>
			railAgents(snapshot.nodes, placeFor, whereOf).map((item) =>
				item.agent && unreadAgents.has(item.key) ? { ...item, unread: true } : item,
			),
		[snapshot, railNodes, placeFor, whereOf, unreadAgents],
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
	usePaneAlerts(snapshot, ready?.info.id, onScreen, activeAgent, showPane, showAgent, inbox.layout.working.length);

	// Electron dock badge count = waiting approval/needs + failed panes/agents.
	useEffect(() => {
		desktop.bridge?.setBadgeCount(inbox.layout.needs.length + inbox.layout.failed.length);
	}, [desktop.bridge, inbox.layout.needs.length, inbox.layout.failed.length]);

	// The explorer's folder: the worktree on screen ("Other": the focused or last focused pane's), or one picked by hand
	// until the place changes.
	const [picked, setPicked] = useState<{ key: string; root: string }>();
	const rootKey = `${ready?.info.id}\n${place}`;
	// With an editor in focus, the place's last focused pane: opening a file must not move the tree under it.
	const rootPane = onScreenInfo ?? headerInfo;
	const placeRoot =
		(place && placePath(place)) ??
		(activeAgentInfo ? sanitize(activeAgentInfo.cwd) : undefined) ??
		(rootPane ? paneSession(rootPane).cwd : home);
	const root = picked?.key === rootKey ? picked.root : placeRoot;
	// The node's worktrees, for the explorer's folder menu and quick open.
	const roots = useMemo(
		() => [...(rail?.places.values() ?? [])].map((info) => ({ path: info.worktree.path, label: placeWords(info) ?? info.worktree.title })),
		[rail],
	);

	// git's changes for the folder, polled while the list or a diff of this node shows.
	const changes = useMemo(
		() => (readyFiles && editors ? new ChangesStore(readyFiles, root, { onChanged: (paths) => editors.refreshDiffs(paths) }) : undefined),
		[readyFiles, editors, root],
	);
	useEffect(() => () => changes?.dispose(), [changes]);
	const changesView = useChanges(changes);
	const visible = usePageVisible();
	const diffOpen = editorSnapshot.tabs.some((tab) => tab.kind === "diff");
	const codeSidebarChanges =
		domain === "agents" &&
		(layout.majorMode === "code" || layout.majorMode === "writing") &&
		layout.railOpen &&
		layout.sidebar === "changes";
	useEffect(
		() => changes?.setActive(visible && (codeSidebarChanges || diffOpen || Boolean(resolvedBoundAgentId))),
		[changes, visible, codeSidebarChanges, diffOpen, resolvedBoundAgentId],
	);
	const changedFiles = changesView.status === "ready" && changesView.count > 0 ? { count: changesView.count } : undefined;
	const allChanges = useMemo(() => {
		if (changesView.status !== "ready") return [] as Change[];
		const seen = new Set<string>();
		const out: Change[] = [];
		for (const group of ["conflicts", "unstaged", "staged", "untracked"] as const) {
			for (const item of changesView.groups[group]) {
				if (seen.has(item.path)) continue;
				seen.add(item.path);
				out.push(item);
			}
		}
		return out;
	}, [changesView]);
	const changedFileItems: readonly FloatingHighlightsChangedFile[] | undefined = useMemo(
		() => (allChanges.length > 0 ? allChanges.map((change) => ({ path: change.path })) : undefined),
		[allChanges],
	);
	const activeSessionKey =
		ready && resolvedBoundAgentId && !isSpeculativeAgentId(resolvedBoundAgentId)
			? `${ready.info.id}:${resolvedBoundAgentId}`
			: undefined;
	const prevSessionKeyRef = useRef<string | undefined>(activeSessionKey);
	useEffect(() => {
		if (prevSessionKeyRef.current === activeSessionKey) return;
		prevSessionKeyRef.current = activeSessionKey;
		if (!activeSessionKey) return;
		const remembered = loadSessionMajorMode(activeSessionKey);
		if (remembered !== layout.majorMode) {
			setLayout({ majorMode: remembered });
		}
	}, [activeSessionKey, layout.majorMode, setLayout]);

	// Unsaved edits on any open node ask before the page goes.
	useEffect(() => {
		if (!hasDirty) return;
		const warn = (event: BeforeUnloadEvent) => event.preventDefault();
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [hasDirty]);

	// Focus asked for by the workspace (a revealed pane, a new terminal, a draft thread, a file opened from the explorer).
	const focus = ws?.getSnapshot().focus;
	useEffect(() => {
		if (!focus || !ready || focus.place !== place) return;
		const node = ready.info.id;
		if (focus.terminalId) {
			const id = focus.terminalId;
			return focusWhenShown(() => byData("data-layer-terminal", layerKey(node, id))?.querySelector(".xterm-helper-textarea"));
		}
		// Composer textarea (for draft/agent tabs), or Monaco editor (in a diff, the modified side), else the tab button.
		return focusWhenShown(
			() =>
				byData("data-tab-body", focus.tabId)?.querySelector("[data-composer-textarea]") ??
				[...(byData("data-tab-body", focus.tabId)?.querySelectorAll(".monaco-editor textarea") ?? [])].filter(shown).at(-1),
			() => byData("data-tab-id", focus.tabId)?.querySelector("[role='tab']"),
		);
		// Each request once, by its serial.
	}, [focus?.serial]);

	// Every terminal a workspace on a ready node shows (including the code-mode bottom terminal drawer), drawn once by the layer.
	const layerTerminals = useMemo(() => {
		const out: LayerTerminal[] = [];
		if (!client) return out;
		for (const view of snapshot.nodes) {
			const channel = client.channel(view.info.id);
			if (view.link.kind !== "ready" || !channel) continue;
			const placed = new Set<string>();
			for (const layoutOf of hub.get(view.info.id).getSnapshot().layouts.values())
				for (const tab of Object.values(layoutOf.tabs)) for (const id of tabTerminals(tab)) placed.add(id);
			if (codeTermOpen && layout.majorMode === "code" && ready?.info.id === view.info.id && codeDrawerTerminal) {
				placed.add(codeDrawerTerminal.terminalId);
			}
			for (const terminal of view.terminals) {
				if (placed.has(terminal.terminalId))
					out.push({ node: view.info.id, epoch: view.epoch, channel, terminal, home: view.link.welcome.home });
			}
		}
		return out;
		// hubVersion: a tab placed or closed changes what is drawn.
	}, [client, snapshot, hub, hubVersion, codeTermOpen, layout.majorMode, ready?.info.id, codeDrawerTerminal]);

	const onLayerFocus = useCallback(
		(node: string, terminalId: string) => {
			const nodeWs = hub.get(node);
			const owner = nodeWs.placeOf(terminalId);
			if (owner) nodeWs.update(owner, (current) => focusPane(current, terminalId));
		},
		[hub],
	);
	const onLayerKill = useCallback((node: string, terminal: TerminalInfo) => setKilling({ node, terminal }), []);
	const onLayerOpen = useCallback(
		(node: string, terminalId: string, path: string, at?: { line: number; column?: number }) =>
			void openEditor(node, fileTab(path), { source: terminalId, ...(at ? { at } : {}) }),
		[openEditor],
	);
	const onSeen = useCallback((node: string, terminalId: string) => client?.seen(node, terminalId), [client]);
	const slots = useMemo(() => (ready ? registry.forNode(ready.info.id) : undefined), [registry, ready]);
	const onLayout = useCallback(() => registry.layoutChanged(), [registry]);

	/** Opens a zero-modal Draft Thread tab immediately in the active workspace pane. */
	const openDraftThread = useCallback(
		(node: string, where?: string) => {
			const listed = where !== undefined && (where === OTHER || latest.current.railNodes.get(node)?.places.has(where));
			const targetPlace = listed ? where : placeShown(node);
			const initialCwd = placePath(targetPlace);
			hub.get(node).openDraft(targetPlace, initialCwd);
			if (latest.current.nodeId !== node || latest.current.routeTerminal) {
				revealed.current = undefined;
				navigate(`/workspace/${encodeURIComponent(node)}`);
			}
		},
		[hub, navigate, placeShown],
	);

	/**
	 * Submits a Draft Thread with 0ms speculative handoff:
	 * 1. Synchronously creates a synthetic `pending:<nonce>` agent + store-owned optimistic user bubble and
	 *    replaces the draft tab in place (preserving `mountKey` so `<ThreadTabShell>` & `<ComposerDock>` never unmount).
	 * 2. Optionally creates an isolated worktree, spawns the managed RPC agent, promotes `pending:<nonce> -> realId`
	 *    silently in place (never yanking navigation if the user switched tabs mid-spawn), attaches, enables
	 *    `/selfdrive` if toggled, and sends the initial prompt.
	 * 3. On worktree/spawn failure, smoothly rolls the tab back to draft mode so `<ThreadTabShell>` restores
	 *    draft text, attached images, inline error alert, and composer focus.
	 */
	const submitDraftThread = useCallback(
		async (node: string, draftPlace: string, draftTabId: string, params: DraftThreadSubmitParams) => {
			if (!client) throw new Error("Workspace is not connected.");
			const targetWs = hub.get(node);
			let cwd = params.cwd;
			let targetPlace = draftPlace;
			if (!params.createWorktreeBranch && params.checkoutId) {
				const candidatePlace = placeKey(params.checkoutId, params.cwd);
				if (latest.current.railNodes.get(node)?.places.has(candidatePlace)) {
					targetPlace = candidatePlace;
				}
			}

			const existingSource = targetWs.layout(draftPlace).tabs[draftTabId];
			const mountKey = (existingSource?.kind === "draft" ? existingSource.mountKey : undefined) ?? draftTabId;
			const originalDraftTab: DraftTab =
				existingSource?.kind === "draft"
					? { ...existingSource, mountKey }
					: draftTab(params.cwd, draftTabId, mountKey);

			const spec = client.beginSpeculativeThread(node, {
				kind: "agent",
				cwd,
				...(params.checkoutId ? { checkoutId: params.checkoutId } : {}),
				...(params.provider ? { provider: params.provider } : {}),
				...(params.model ? { model: params.model } : {}),
				...(params.thinking ? { thinking: params.thinking } : {}),
				...(params.serviceTier ? { serviceTier: params.serviceTier } : {}),
				...(params.selfdrive ? { selfdrive: true } : {}),
				message: params.message,
				images: params.images,
				phase: params.createWorktreeBranch && params.checkoutId ? "creating_worktree" : "spawning",
			});

			const tracked = {
				node,
				nonce: spec.nonce,
				pendingId: spec.pendingId,
				draftPlace,
				targetPlace,
				originalDraftTab,
				...(params.createWorktreeBranch ? { createWorktreeBranch: params.createWorktreeBranch } : {}),
				promotedAgentId: undefined as string | undefined,
				cancelled: false,
			};
			pendingSpawnsRef.current.set(spec.nonce, tracked);

			// Commit `draft -> pending:<nonce>` synchronously at t = 0ms preserving `mountKey`.
			targetWs.replaceDraftWithAgent(draftPlace, draftTabId, targetPlace, spec.pendingId, {
				activate: true,
				mountKey,
				focus: true,
			});

			if (params.createWorktreeBranch && params.checkoutId) {
				const release = targetWs.holdNewTerminals();
				try {
					const result = await client.createWorktree(node, {
						checkoutId: params.checkoutId,
						name: params.createWorktreeBranch,
						cols: 80,
						rows: 24,
					});
					cwd = result.worktree.path;
					targetPlace = placeKey(result.checkout.id, result.worktree.path);
					tracked.targetPlace = targetPlace;
					if (result.setupTerminal) {
						targetWs.know(result.setupTerminal.terminalId);
						targetWs.update(targetPlace, (current) => addTab(current, terminalTab(result.setupTerminal!.terminalId), { activate: false }));
					}
				} catch (error) {
					pendingSpawnsRef.current.delete(spec.nonce);
					client.failSpeculativeThread(node, spec.nonce);
					if (!tracked.cancelled) {
						targetWs.revertPendingAgentToDraft(spec.pendingId, originalDraftTab);
					}
					throw error;
				} finally {
					release();
				}

				if (tracked.cancelled || client.isSpeculativeCancelled(node, spec.nonce)) {
					pendingSpawnsRef.current.delete(spec.nonce);
					return;
				}
				client.updateSpeculativeThread(node, spec.nonce, {
					phase: "spawning",
					cwd,
					checkoutId: params.checkoutId,
					worktreePath: cwd,
				});
			}

			const useFastSpawn = client.hasCapability(node, "agent.fast_spawn");
			let spawnRes: Awaited<ReturnType<NodesClient["spawnAgentDetailed"]>>;
			try {
				spawnRes = await client.spawnAgentDetailed(
					node,
					{
						cwd,
						...(params.provider ? { provider: params.provider } : {}),
						...(params.model ? { model: params.model } : {}),
						...(params.thinking ? { thinking: params.thinking } : {}),
						...(params.serviceTier ? { serviceTier: params.serviceTier } : {}),
						...(useFastSpawn
							? {
									clientNonce: spec.nonce,
									autoAttach: true,
									deferHydration: true,
									...(params.selfdrive ? { selfdrive: true } : {}),
									initialPrompt: {
										message: params.message,
										...(params.images.length > 0 ? { images: params.images } : {}),
									},
								}
							: {}),
					},
					{ speculativeNonce: spec.nonce },
				);
			} catch (error) {
				pendingSpawnsRef.current.delete(spec.nonce);
				client.failSpeculativeThread(node, spec.nonce);
				if (!tracked.cancelled) {
					targetWs.revertPendingAgentToDraft(spec.pendingId, originalDraftTab);
				}
				throw error;
			}
			const created = spawnRes.agent;

			const wasCancelled = tracked.cancelled || client.isSpeculativeCancelled(node, spec.nonce);
			pendingSpawnsRef.current.delete(spec.nonce);
			if (wasCancelled) {
				client.releaseSpeculativeQueue(node, created.agentId, { rejectError: new Error("Thread cancelled before start.") });
				targetWs.knowAgent(created.agentId);
				const autoPlace = targetWs.placeOfAgent(created.agentId);
				if (autoPlace) {
					const autoTab = tabOfAgent(targetWs.layout(autoPlace), created.agentId);
					if (autoTab) {
						targetWs.update(autoPlace, (current) => closeTab(current, autoTab.id, { forget: true }));
					}
				}
				return;
			}

			// Fallback promotion if listener did not already promote (idempotent).
			if (!tracked.promotedAgentId) {
				const daemonPlace = placeFor(node, created);
				const resolvedPlace = params.createWorktreeBranch ? targetPlace : daemonPlace !== OTHER ? daemonPlace : targetPlace;
				const promo = targetWs.promoteAgentTab(spec.pendingId, created.agentId, resolvedPlace);
				if (
					promo.found &&
					promo.wasActive &&
					latest.current.nodeId === node &&
					latest.current.domain === "agents"
				) {
					revealed.current = `${node}\nagent:${created.agentId}`;
					navigate(`/workspace/${encodeURIComponent(node)}/agent:${encodeURIComponent(created.agentId)}`, {
						replace: true,
					});
				}
			}

			let clearPhase = !spawnRes.promptAccepted;
			try {
				if (!spawnRes.attached) {
					await client.attachAgent(node, created.agentId).catch(() => {});
				}
				if (!spawnRes.promptAccepted) {
					if (params.selfdrive) {
						await client.commandAgent(
							node,
							created.agentId,
							{ type: "prompt", message: "/selfdrive" },
							{ skipOptimistic: true, bypassBootstrapQueue: true },
						);
					}
					await client.commandAgent(
						node,
						created.agentId,
						{
							type: "prompt",
							message: params.message,
							...(params.images.length > 0 ? { images: params.images } : {}),
						},
						{ optimisticPromptId: spec.initialPromptId, bypassBootstrapQueue: true },
					);
				}
			} catch (error) {
				clearPhase = true;
				reportActionError(error);
			} finally {
				if (clearPhase) {
					client.clearSpeculativePhase(node, created.agentId);
				}
				client.releaseSpeculativeQueue(node, created.agentId);
			}
		},
		[client, hub, navigate, placeFor, reportActionError],
	);

	// --- Commands --------------------------------------------------------------------------------------------

	const actions: WorkspaceActions | undefined =
		ready && ws && place && slots
			? {
					activate: (tabId) => ws.update(place, (current) => activate(current, tabId)),
					focusGroup: (groupId) => ws.update(place, (current) => focusGroup(current, groupId)),
					close: (tabId) => requestClose(ready.info.id, place, tabId),
					closeOthers: (tabId) => {
						const current = ws.layout(place);
						const group = groupOf(current, tabId);
						const dirtyOther = group?.tabOrder.find(
							(id) => id !== tabId && !current.tabs[id]?.pinned && editors?.tab(id) && isDirty(editors.tab(id)!),
						);
						if (dirtyOther) return requestClose(ready.info.id, place, dirtyOther);
						for (const id of group?.tabOrder ?? []) {
							if (id === tabId) continue;
							const other = current.tabs[id];
							if (other && !other.pinned && other.kind === "agent" && isSpeculativeAgentId(other.agentId)) {
								const nonce = client?.getSpeculativeNonce(ready.info.id, other.agentId);
								if (nonce) {
									const tracked = pendingSpawnsRef.current.get(nonce);
									if (tracked) tracked.cancelled = true;
									client?.cancelSpeculativeThread(ready.info.id, nonce);
								}
							}
						}
						ws.update(place, (next) => closeOthers(next, tabId));
					},
					setPinned: (tabId, pinned) => ws.update(place, (current) => setPinned(current, tabId, pinned)),
					move: (tabId, groupId, index) => ws.update(place, (current) => moveTab(current, tabId, groupId, index)),
					split: (tabId, groupId, side) => ws.update(place, (current) => splitTab(current, tabId, groupId, side)),
					setRatio: (path, ratio) => ws.update(place, (current) => setSplitRatio(current, path, ratio)),
					setPanes: (tabId, tree) => ws.update(place, (current) => setPanes(current, tabId, tree)),
					focusPane: (tabId, terminalId) => ws.update(place, (current) => focusPane(current, terminalId), { tabId, terminalId }),
					splitPane: (tabId, direction) => splitFocused(ready.info.id, place, tabId, direction),
					closePane: (tabId, terminalId) => closePaneOf(ready.info.id, place, tabId, terminalId),
					newTerminal: (groupId) => newTerminal(ready.info.id, place, groupId),
					promote: (tabId) => {
						const tab = ws.layout(place).tabs[tabId];
						if (tab?.kind === "file" && tab.preview) ws.update(place, (current) => promote(current, tabId));
					},
					resizeEnd: () => slots.resizeEnd(),
				}
			: undefined;

	const page = commands.current;
	const tabsOf = () => (workspace ? (workspace.groups[workspace.activeGroupId]?.tabOrder ?? []) : []);
	const activeId = workspace ? activeTab(workspace)?.id : undefined;
	const stepTab = (step: 1 | -1) => {
		const order = tabsOf();
		if (!actions || order.length === 0) return false;
		const at = activeId ? order.indexOf(activeId) : -1;
		const next = order[(at + step + order.length) % order.length]!;
		actions.activate(next);
		ws!.requestFocus(
			place!,
			next,
			ws!.layout(place!).tabs[next]?.kind === "terminal" ? (ws!.layout(place!).tabs[next] as { focused: string }).focused : undefined,
		);
	};
	const goKey = (key: string | undefined) => {
		if (!key) return false;
		const agentId = agentIdOfKey(key);
		if (agentId !== undefined) {
			const { node } = splitKey(key);
			showAgent(node, agentId);
			return;
		}
		const { node, terminalId } = splitKey(key);
		showPane(node, terminalId);
	};
	page.help = () => openClientSettings("shortcuts");
	// Taken even when there is nothing to open, so the browser's print dialog never shows on this page.
	page.quickOpen = () => {
		if (readyFiles) setQuickOpen(true);
	};
	// Agents in the rail's order, attention first.
	page["pane.next"] = () => goKey(stepKey(flatLayout(inbox.layout), selectedKey, 1));
	page["pane.previous"] = () => goKey(stepKey(flatLayout(inbox.layout), selectedKey, -1));
	page["pane.waiting"] = () => goKey(nextNeeding(inbox.layout, selectedKey));
	page["agent.new"] = () => {
		if (!ready || !client?.capabilities(ready.info.id).has("agent") || !place || busy) return false;
		openDraftThread(ready.info.id, place);
	};
	page["terminal.new"] = () => (ready && place && !busy ? newTerminal(ready.info.id, place) : false);
	page["tab.next"] = () => stepTab(1);
	page["tab.previous"] = () => stepTab(-1);
	for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9] as const) {
		page[`tab.${n}`] = () => {
			const order = tabsOf();
			const id = n === 9 ? order.at(-1) : order[n - 1];
			if (!id || !actions) return false;
			actions.activate(id);
			const tab = workspace!.tabs[id];
			ws!.requestFocus(place!, id, tab?.kind === "terminal" ? tab.focused : undefined);
		};
	}
	page["tab.close"] = () => (actions && activeId ? actions.close(activeId) : false);
	page["tab.reopen"] = () => {
		if (!ws || !place || !ready) return false;
		const live = new Set(ready.terminals.filter((item) => !item.exited).map((item) => item.terminalId));
		const liveAgents = new Set(
			(ready.agents ?? []).filter((item) => item.runState !== "hibernated" && !item.archived && !item.exited).map((item) => item.agentId),
		);
		const usable = (tab: WorkspaceTab) =>
			tab.kind === "draft"
				? false
				: tab.kind === "agent"
					? liveAgents.has(tab.agentId) && !ws.placeOfAgent(tab.agentId)
					: tab.kind === "browser" || tab.kind === "desktop"
						? true
						: tabTerminals(tab).every((id) => live.has(id) && !ws.placeOf(id));
		ws.update(place, (current) => reopenClosed(current, usable));
		const reopened = activeTab(ws.layout(place));
		if (reopened) ws.requestFocus(place, reopened.id, reopened.kind === "terminal" ? reopened.focused : undefined);
	};
	page["sidebar.left"] = () => setLayout({ railOpen: !layout.railOpen });
	/** The terminal tab focus is in, with its pane. */
	const focusedPane = () => {
		if (!workspace) return undefined;
		const tab = activeTab(workspace);
		return tab?.kind === "terminal" ? tab : undefined;
	};
	page["split.right"] = () => {
		const tab = focusedPane();
		if (!tab || !actions) return false;
		actions.splitPane(tab.id, "row");
	};
	page["split.down"] = () => {
		const tab = focusedPane();
		if (!tab || !actions) return false;
		actions.splitPane(tab.id, "column");
	};
	page["split.focusNext"] = () => {
		const tab = focusedPane();
		if (!tab || tab.panes.type === "leaf" || !actions) return false;
		actions.focusPane(tab.id, focusNext(tab.panes, tab.focused));
	};
	page["split.focusPrevious"] = () => {
		const tab = focusedPane();
		if (!tab || tab.panes.type === "leaf" || !actions) return false;
		actions.focusPane(tab.id, focusPrevious(tab.panes, tab.focused));
	};
	page["split.close"] = () => {
		const tab = focusedPane();
		if (!tab || !actions) return false;
		actions.closePane(tab.id, tab.focused);
	};
	page["focus.terminal"] = () => {
		const id = onScreen;
		if (ready && id) {
			const textarea = byData("data-layer-terminal", layerKey(ready.info.id, id))?.querySelector<HTMLElement>(".xterm-helper-textarea");
			if (textarea && shown(textarea.closest("[data-layer-terminal]"))) return void textarea.focus();
		}
		return focusFirst("[data-layer-terminal][data-visible] .xterm-helper-textarea");
	};
	page["focus.files"] = () => {
		if (!ready) return false;
		if (focusFirst(...FOCUS_FILES)) return;
		// The mode-native Explorer is not showing: switch to Code mode with the Left Sidebar open, then focus.
		if (activeSessionKey) saveSessionMajorMode(activeSessionKey, "code");
		setDomain("agents");
		setLayout({ domain: "agents", majorMode: "code", railOpen: true, sidebar: "files" });
		let tries = 0;
		const retry = () => {
			if (!focusFirst(...FOCUS_FILES.slice(0, -1)) && ++tries < 20) setTimeout(retry, 50);
			else if (tries >= 20) focusFirst(...FOCUS_FILES);
		};
		setTimeout(retry, 0);
	};
	page["focus.editor"] = () => {
		const group = workspace && document.querySelector(`[data-group-id="${CSS.escape(workspace.activeGroupId)}"]`);
		const inGroup = [...(group?.querySelectorAll(".monaco-editor textarea") ?? [])].filter(shown);
		// In a diff, the right-hand (modified) side.
		const editor = inGroup.at(-1) ?? [...document.querySelectorAll("[data-workspace] .monaco-editor textarea")].filter(shown).at(-1);
		if (editor) return void editor.focus();
		return false;
	};
	page["diff.next"] = () => {
		const control = diffControlAt(document.activeElement);
		return control ? control.go("next") : false;
	};
	page["diff.previous"] = () => {
		const control = diffControlAt(document.activeElement);
		return control ? control.go("previous") : false;
	};

	/** The workspace tab and place an agent's pane or thread is in, when it has one on a ready node. */
	const paneTabOf = (key: string): { node: string; place: string; tabId: string; terminalId?: string; agentId?: string } | undefined => {
		const agentId = agentIdOfKey(key);
		if (agentId !== undefined) {
			const { node } = splitKey(key);
			if (viewOf(node)?.link.kind !== "ready") return undefined;
			const nodeWs = hub.get(node);
			const owner = nodeWs.placeOfAgent(agentId);
			const tab = owner ? tabOfAgent(nodeWs.layout(owner), agentId) : undefined;
			return owner && tab ? { node, place: owner, tabId: tab.id, agentId } : undefined;
		}
		const { node, terminalId } = splitKey(key);
		if (viewOf(node)?.link.kind !== "ready") return undefined;
		const nodeWs = hub.get(node);
		const owner = nodeWs.placeOf(terminalId);
		const tab = owner ? tabOfTerminal(nodeWs.layout(owner), terminalId) : undefined;
		return owner && tab ? { node, place: owner, tabId: tab.id, terminalId } : undefined;
	};

	// --- The rail's operations ---------------------------------------------------------------------------------

	/** Shows a node's place in the workspace. */
	const openPlace = (node: string, next: string) => {
		hub.get(node).setActive(next);
		revealed.current = undefined;
		if (latest.current.nodeId !== node) navigate(`/workspace/${encodeURIComponent(node)}`);
	};
	const listFoldersFor = (node: string) => makeNodeListFolders(client?.files(node));
	const quickRootsFor = (node: string) => buildQuickRoots(viewOf(node)?.checkouts, homeOf(node));
	const nativePickerFor = (node: string, title: string) =>
		makeNativeDirectoryPicker(viewOf(node), localNodeIdentity, desktopBridge, { title, buttonLabel: "Select Folder" });
	const readyListFolders = makeNodeListFolders(readyFiles || undefined);
	const readyDraftPickNative = ready ? nativePickerFor(ready.info.id, `Choose working directory on ${ready.info.name}`) : undefined;
	const nodeClient = () => {
		if (!client) throw new Error("Workspace is not connected.");
		return client;
	};
	/** A change that needs no busy state (folding), its failure shown. */
	const report = (change: Promise<unknown>) =>
		void change.catch((error: unknown) => setActionError(error instanceof Error ? error.message : String(error)));
	/** "Remove from Workspace": the checkout is hidden at once; Undo unhides it, for five seconds. */
	const hideCheckout = (node: string, checkout: Checkout) =>
		void runOptimistic(async () => {
			await nodeClient().hideCheckout(node, checkout.id);
			const ws = hub.get(node);
			const wasActive = ws.active && splitPlace(ws.active)?.checkoutId === checkout.id ? ws.active : undefined;
			if (wasActive) ws.setActive(OTHER);
			setNotice({
				id: Date.now(),
				message: `Removed ${sanitize(checkout.name)} from Workspace`,
				undo: async () => {
					await nodeClient().unhideCheckout(node, checkout.id);
					if (wasActive) hub.get(node).setActive(wasActive);
				},
			});
		});
	const openBrowserTab = useCallback(
		(node: string, agentId: string) => {
			setCompanionDraft(false);
			setBoundAgentByNode((current) => ({ ...current, [node]: agentId }));
			saveSessionMajorMode(`${node}:${agentId}`, "browser");
			setDomain("agents");
			setLayout({ domain: "agents", majorMode: "browser", railOpen: true });
			if (latest.current.nodeId !== node) navigate(`/workspace/${encodeURIComponent(node)}`);
		},
		[navigate, setLayout],
	);

	const openDesktopTab = useCallback(
		(node: string) => {
			setDesktopNodeId(node);
			if (activeSessionKey) saveSessionMajorMode(activeSessionKey, "desktop");
			setDomain("agents");
			setLayout({ domain: "agents", majorMode: "desktop", railOpen: true });
			if (latest.current.nodeId !== node) navigate(`/workspace/${encodeURIComponent(node)}`);
		},
		[activeSessionKey, navigate, setLayout],
	);

	const archiveAgent = useCallback(
		async (node: string, agentId: string, archived: boolean) => {
			if (!client) return;
			const targetWs = hub.get(node);
			const owner = archived ? targetWs.placeOfAgent(agentId) : undefined;
			const tab = owner ? tabOfAgent(targetWs.layout(owner), agentId) : undefined;
			if (archived && owner && tab) {
				targetWs.update(owner, (current) => closeTab(current, tab.id, { forget: true }));
			}
			try {
				await client.archiveAgent(node, agentId, archived);
			} catch (error) {
				if (archived && owner && tab) {
					targetWs.update(owner, (current) => addTab(current, tab));
				}
				throw error;
			}
		},
		[client, hub],
	);

	const handlePrefetchAgent = useCallback(
		(targetNodeId: string, agentId: string) => {
			if (isSpeculativeAgentId(agentId)) return;
			void client?.prefetchAgent(targetNodeId, agentId, { limit: 80 });
		},
		[client],
	);

	const ops: RailOps = {
		can: (node, capability) => client?.capabilities(node).has(capability) ?? false,
		connected: (node) => Boolean(client?.channel(node)),
		fingerprint: (node) => viewOf(node)?.pin?.fingerprint,
		newTerminal: (node, where, agent) => {
			const listed = where === OTHER || latest.current.railNodes.get(node)?.places.has(where);
			newTerminal(node, listed ? where : OTHER, undefined, agent ? ["pi"] : undefined);
			if (latest.current.nodeId !== node) navigate(`/workspace/${encodeURIComponent(node)}`);
		},
		newRpcAgent: (node, where) => {
			openDraftThread(node, where);
		},
		addCheckout: (node) => setAddingCheckout(node),
		cloneCheckout: (node) => setCloningCheckout(node),
		openDesktop: (node) => openDesktopTab(node),
		openBrowser: (node, agentId) => openBrowserTab(node, agentId),
		archiveAgent: (node, agentId, archived) => void runOptimistic(() => archiveAgent(node, agentId, archived)),
		deleteAgent: (node, agent) => setDeletingAgent({ node, agent }),
		newWorktree: (node, checkoutId) => setCreatingWorktree({ node, checkoutId }),
		revealPlace: (node, where) => {
			openPlace(node, where);
			setPicked(undefined);
			setDomain("agents");
			setLayout({ domain: "agents", majorMode: "code", railOpen: true, sidebar: "files" });
		},
		renameProject: (project: RailProject, name) => {
			if (project.serverKey) report(presentation.rename(project.serverKey, name));
		},
		setCollapsed: (project: RailProject, collapsed) => {
			if (project.serverKey) report(presentation.setCollapsed(project.serverKey, collapsed));
		},
		renameCheckout: (node, checkout, name) => void runOptimistic(() => nodeClient().updateCheckout(node, checkout.id, { name })),
		checkoutSettings: (node, checkout) => setEditingSettings({ node, checkoutId: checkout.id }),
		keepCheckout: (node, checkout) => void runOptimistic(() => nodeClient().addCheckout(node, checkout.path)),
		hideCheckout,
		removeWorktree: (node, checkout, worktree) => setRemovingWorktree({ node, checkout, worktree }),
		renameAgent: (key, label) =>
			void runOptimistic(async () => {
				const agentId = agentIdOfKey(key);
				const { node, terminalId } = splitKey(key);
				if (agentId !== undefined) {
					const op = client?.beginOptimisticAgentName(node, agentId, label);
					op?.commit(label);
					return;
				}
				await client?.renameTerminal(node, terminalId, label);
			}),
		markRead: (key) => {
			const agentId = agentIdOfKey(key);
			if (agentId !== undefined) {
				const { node } = splitKey(key);
				clearAgentUnread(node, agentId);
				return;
			}
			const { node, terminalId } = splitKey(key);
			client?.seen(node, terminalId);
		},
		markUnread: (key) => {
			const agentId = agentIdOfKey(key);
			if (agentId !== undefined) {
				setUnreadAgents((current) => {
					if (current.has(key)) return current;
					const next = new Set(current);
					next.add(key);
					return next;
				});
				return;
			}
			const { node, terminalId } = splitKey(key);
			client?.markUnread(node, terminalId);
		},
		split: (key, direction) => {
			const found = paneTabOf(key);
			if (!found || !found.terminalId) return;
			hub.get(found.node).update(found.place, (current) => focusPane(current, found.terminalId!));
			splitFocused(found.node, found.place, found.tabId, direction);
		},
		restart: (key) =>
			void run(async () => {
				if (agentIdOfKey(key) !== undefined) return;
				const { node, terminalId } = splitKey(key);
				const old = terminalOf(node, terminalId);
				if (!client || !old?.exited) return;
				const ws = hub.get(node);
				const place = placeFor(node, old);
				const found = paneTabOf(key);
				// The node starts it again with its env and role, and removes the old one; an older node gets a copy started here.
				const onNode = client.capabilities(node).has("term.restart");
				// A login shell's own argv (`[shell, "-l"]`) is the default: no argv, so it does not run inside another.
				const argv = old.argv.length === 2 && old.argv[1] === "-l" ? undefined : old.argv;
				const release = ws.holdNewTerminals();
				try {
					const created = onNode
						? await client.restartTerminal(node, terminalId)
						: await client.createTerminal(node, { cols: old.cols, rows: old.rows }, old.cwd, argv);
					ws.know(created.terminalId);
					const host = found && paneHost(found.node, found.place, found.tabId);
					if (!(host && replacePane(host, terminalId, created.terminalId, true)) && !ws.placeOf(created.terminalId))
						ws.reveal(place, created.terminalId);
					if (!onNode) {
						if (old.label) await client.renameTerminal(node, created.terminalId, old.label).catch(() => {});
						await client.killTerminal(node, terminalId);
					}
					navigate(`/workspace/${encodeURIComponent(node)}/${encodeURIComponent(created.terminalId)}`);
				} finally {
					release();
				}
			}),
		repair: (node) => setRepairing(node),
	};

	// --- Drawing ---------------------------------------------------------------------------------------------

	const agentsMap = useMemo(() => new Map((ready?.agents ?? []).map((item) => [item.agentId, item])), [ready?.agents]);
	const readyRef = useRef(ready);
	readyRef.current = ready;
	const readyNodeId = ready?.info.id;
	const agentActions: AgentThreadActions | undefined = useMemo(
		() =>
			readyNodeId && client
				? {
						attach: (agentId) => {
							if (isSpeculativeAgentId(agentId)) return;
							const refKey = `${readyNodeId}\0${agentId}`;
							const prevCount = attachCountsRef.current.get(refKey) ?? 0;
							attachCountsRef.current.set(refKey, prevCount + 1);
							if (prevCount > 0) return;
							const thread = readyRef.current?.agentThreads?.get(agentId);
							const afterEntryId = thread?.entries.at(-1)?.id;
							void client.attachAgent(readyNodeId, agentId, { ...(afterEntryId ? { afterEntryId } : {}) }).catch(reportActionError);
						},
						detach: (agentId) => {
							if (isSpeculativeAgentId(agentId)) return;
							const refKey = `${readyNodeId}\0${agentId}`;
							const nextCount = Math.max(0, (attachCountsRef.current.get(refKey) ?? 1) - 1);
							if (nextCount > 0) {
								attachCountsRef.current.set(refKey, nextCount);
								return;
							}
							attachCountsRef.current.delete(refKey);
							void client.detachAgent(readyNodeId, agentId).catch(() => {});
						},
						loadMore: async (agentId, beforeEntryId) => {
							await client.loadAgentEntries(readyNodeId, agentId, beforeEntryId, 100);
						},
						readEntry: async (agentId, entryId) => client.readAgentEntry(readyNodeId, agentId, entryId),
						command: async (agentId, command) => {
							await client.commandAgent(readyNodeId, agentId, command);
						},
						prewarm: (agentId) => {
							void client.prewarmAgent(readyNodeId, agentId);
						},
						respond: async (agentId, requestId, response) => {
							await client.respondAgent(readyNodeId, agentId, requestId, response);
						},
						stop: async (agentId, signal) => {
							await client.stopAgent(readyNodeId, agentId, signal);
						},
						stopTask: async (agentId, target) => client.stopAgentTask(readyNodeId, agentId, target),
						archive: async (agentId, archived) => {
							await archiveAgent(readyNodeId, agentId, archived);
						},
						deleteSession: (agent) => {
							setDeletingAgent({ node: readyNodeId, agent });
						},
						openBrowser: (agentId) => {
							openBrowserTab(readyNodeId, agentId);
						},
						openShell: () => {
							if (place) newTerminal(readyNodeId, place);
						},
						onError: reportActionError,
					}
				: undefined,
		[client, readyNodeId, reportActionError, archiveAgent, openBrowserTab, newTerminal, place],
	);
	const selectMajorMode = useCallback(
		(next: MajorMode) => {
			if (activeSessionKey) saveSessionMajorMode(activeSessionKey, next);
			if (domain !== "agents") {
				setDomain("agents");
				if (routeView !== "workspace") navigate(lastWorkspacePathRef.current);
			}
			if (next === "code") {
				setLayout({ domain: "agents", majorMode: "code", railOpen: true });
				if (ready && ws && place) {
					const current = ws.layout(place);
					const currentTab = activeTab(current);
					if (!currentTab || currentTab.kind === "agent" || currentTab.kind === "draft") {
						const codeTab = Object.values(current.tabs).find((tab) => tab.kind === "file" || tab.kind === "diff");
						if (codeTab) ws.update(place, (state) => activate(state, codeTab.id), { tabId: codeTab.id });
					}
				}
			} else if (next === "browser") {
				setBrowserPinMode(false);
				setLayout({ domain: "agents", majorMode: "browser", railOpen: true });
			} else if (next === "desktop") {
				setDesktopSnapshotMode(false);
				if (ready && !desktopNodeId) setDesktopNodeId(ready.info.id);
				setLayout({ domain: "agents", majorMode: "desktop", railOpen: true });
			} else {
				setLayout({ domain: "agents", majorMode: next });
				if (next === "agent" && ready && ws && place) {
					const current = ws.layout(place);
					const currentTab = activeTab(current);
					if (!currentTab || (currentTab.kind !== "agent" && currentTab.kind !== "draft")) {
						const boundTab = resolvedBoundAgentId ? tabOfAgent(current, resolvedBoundAgentId) : undefined;
						if (boundTab) {
							const boundKey = `${ready.info.id}:${boundTab.agentId}`;
							saveSessionMajorMode(boundKey, "agent");
							prevSessionKeyRef.current = boundKey;
							ws.update(place, (state) => activate(state, boundTab.id), { tabId: boundTab.id });
						} else if (
							resolvedBoundAgentId &&
							(ready.agents ?? []).some((agent) => agent.agentId === resolvedBoundAgentId && !agent.archived)
						) {
							const boundKey = `${ready.info.id}:${resolvedBoundAgentId}`;
							saveSessionMajorMode(boundKey, "agent");
							prevSessionKeyRef.current = boundKey;
							showAgent(ready.info.id, resolvedBoundAgentId);
						} else {
							const threadTab = Object.values(current.tabs).find((tab) => tab.kind === "agent" || tab.kind === "draft");
							if (threadTab) {
								if (threadTab.kind === "agent") {
									const threadKey = `${ready.info.id}:${threadTab.agentId}`;
									saveSessionMajorMode(threadKey, "agent");
									prevSessionKeyRef.current = threadKey;
								}
								ws.update(place, (state) => activate(state, threadTab.id), { tabId: threadTab.id });
							} else if (client?.capabilities(ready.info.id).has("agent")) {
								openDraftThread(ready.info.id, place);
							}
						}
					}
				}
			}
		},
		[
			activeSessionKey,
			client,
			desktopNodeId,
			domain,
			navigate,
			openDraftThread,
			place,
			ready,
			resolvedBoundAgentId,
			routeView,
			setLayout,
			showAgent,
			ws,
		],
	);

	const handleSelectDomain = useCallback(
		(next: ShellDomain) => {
			if (next === "agents" && domain === "agents" && layout.majorMode !== "agent") {
				selectMajorMode("agent");
				return;
			}
			setDomain(next);
			if (next === "pika") {
				setLayout({ domain: "pika", railOpen: true });
				if (routeView === "chatrooms") navigate(lastWorkspacePathRef.current);
			} else if (next === "chatrooms") {
				setLayout({ domain: "chatrooms" });
				if (routeView !== "chatrooms") navigate("/workspace/chatrooms");
			} else if (next === "conversations") {
				setLayout({ domain: "conversations", railOpen: true });
				if (routeView !== "workspace") navigate(lastWorkspacePathRef.current);
			} else {
				setLayout({ domain: "agents" });
				if (routeView !== "workspace") navigate(lastWorkspacePathRef.current);
			}
		},
		[domain, layout.majorMode, navigate, routeView, selectMajorMode, setLayout],
	);

	const handleSelectChatroom = useCallback(
		(room: string) => {
			const clean = room.trim().replace(/^#/, "");
			if (!clean) return;
			setDomain("chatrooms");
			setLayout({ domain: "chatrooms" });
			navigate(`/workspace/chatrooms/${encodeURIComponent(clean)}`);
		},
		[navigate, setLayout],
	);

	const handleOpenWorkspaceChatroom = useCallback(
		(workspace: WorkspaceSummary) => {
			handleSelectChatroom(workspace.roomName);
		},
		[handleSelectChatroom],
	);

	const handleChangeServiceTier = useCallback(
		async (targetNodeId: string, agentId: string, tier: ServiceTier) => {
			if (!client) return;
			await client.setAgentServiceTier(targetNodeId, agentId, tier);
		},
		[client],
	);

	const handleAssignAgentWorkspace = useCallback(
		async (targetNodeId: string, agentId: string, workspaceId: string | null) => {
			const key = `${targetNodeId}\n${agentId}`;
			const seq = (assignWorkspaceSeqRef.current.get(key) ?? 0) + 1;
			assignWorkspaceSeqRef.current.set(key, seq);
			const prevInFlight = assignWorkspaceInFlightRef.current.get(key) ?? 0;
			if (prevInFlight === 0) {
				const hadPrev = agentWorkspaceOverridesRef.current.has(key);
				const prevOverride = hadPrev ? (agentWorkspaceOverridesRef.current.get(key) ?? null) : null;
				assignWorkspaceBaselineRef.current.set(key, { hadPrev, value: prevOverride });
			}
			assignWorkspaceInFlightRef.current.set(key, prevInFlight + 1);

			const ledgerOp = client?.beginOptimisticAgentWorkspace(targetNodeId, agentId, workspaceId);
			setAgentWorkspaceOverrides((current) => {
				const next = new Map(current);
				next.set(key, workspaceId);
				return next;
			});
			try {
				await api.assignAgentWorkspace(targetNodeId, agentId, workspaceId);
				workspaceSyncSeqRef.current += 1;
				ledgerOp?.commit();
				if (seq > (assignWorkspaceConfirmedSeqRef.current.get(key) ?? 0)) {
					assignWorkspaceConfirmedSeqRef.current.set(key, seq);
					assignWorkspaceBaselineRef.current.set(key, { hadPrev: true, value: workspaceId });
				}
				void refreshWorkspaces();
			} catch (error) {
				ledgerOp?.rollback(error instanceof Error ? error.message : String(error));
				if (assignWorkspaceSeqRef.current.get(key) === seq) {
					const baseline = assignWorkspaceBaselineRef.current.get(key);
					setAgentWorkspaceOverrides((current) => {
						const next = new Map(current);
						if (!baseline || !baseline.hadPrev) next.delete(key);
						else next.set(key, baseline.value);
						return next;
					});
				}
				reportActionError(error);
			} finally {
				const remaining = (assignWorkspaceInFlightRef.current.get(key) ?? 1) - 1;
				if (remaining <= 0) {
					assignWorkspaceInFlightRef.current.delete(key);
					assignWorkspaceBaselineRef.current.delete(key);
				} else {
					assignWorkspaceInFlightRef.current.set(key, remaining);
				}
			}
		},
		[api, client, refreshWorkspaces, reportActionError],
	);

	const handleSpawnConversation = useCallback(
		async (
			targetNodeId: string,
			input: {
				message: string;
				provider?: string;
				model?: string;
				thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
				serviceTier?: ServiceTier;
				conversationTools: { browser: boolean; mcp: boolean; memory: boolean; web: boolean };
			},
		) => {
			if (!client) throw new Error("Workspace is not connected.");
			const spec = client.beginSpeculativeThread(targetNodeId, {
				kind: "conversation",
				cwd: "",
				conversationTools: input.conversationTools,
				...(input.provider ? { provider: input.provider } : {}),
				...(input.model ? { model: input.model } : {}),
				...(input.thinking ? { thinking: input.thinking } : {}),
				...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
				message: input.message,
				phase: "spawning",
			});
			const pendingKey = conversationKey(targetNodeId, spec.pendingId);
			pendingConversationsRef.current.set(spec.nonce, { node: targetNodeId, nonce: spec.nonce, pendingKey });
			setConversationDraft(false);
			setSelectedConversationKey(pendingKey);

			const useFastSpawn = client.hasCapability(targetNodeId, "agent.fast_spawn");
			let spawnRes: Awaited<ReturnType<NodesClient["spawnConversationDetailed"]>>;
			try {
				spawnRes = await client.spawnConversationDetailed(
					targetNodeId,
					{
						...(input.provider ? { provider: input.provider } : {}),
						...(input.model ? { model: input.model } : {}),
						...(input.thinking ? { thinking: input.thinking } : {}),
						...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
						conversationTools: input.conversationTools,
						...(useFastSpawn
							? {
									clientNonce: spec.nonce,
									autoAttach: true,
									deferHydration: true,
									initialPrompt: { message: input.message },
								}
							: {}),
					},
					{ speculativeNonce: spec.nonce },
				);
			} catch (error) {
				pendingConversationsRef.current.delete(spec.nonce);
				client.failSpeculativeThread(targetNodeId, spec.nonce);
				if (selectedConversationKeyRef.current === pendingKey) {
					setSelectedConversationKey(undefined);
					setConversationDraft(true);
				}
				throw error;
			} finally {
				pendingConversationsRef.current.delete(spec.nonce);
			}
			const created = spawnRes.agent;

			// If the user aborted/cancelled mid-spawn, do NOT select or send the initial prompt (avoids re-waking the stopped agent).
			if (client.isSpeculativeCancelled(targetNodeId, spec.nonce)) {
				client.releaseSpeculativeQueue(targetNodeId, created.agentId, {
					rejectError: new Error("Thread cancelled before start."),
				});
				if (selectedConversationKeyRef.current === pendingKey) {
					setSelectedConversationKey(undefined);
					setConversationDraft(true);
				}
				return;
			}

			// Fallback selection promotion if listener didn't run (idempotent; never yanks if user switched away).
			const realKey = conversationKey(targetNodeId, created.agentId);
			setSelectedConversationKey((current) => (current === pendingKey ? realKey : current));

			let clearPhase = !spawnRes.promptAccepted;
			try {
				if (!spawnRes.promptAccepted) {
					await client.commandAgent(
						targetNodeId,
						created.agentId,
						{ type: "prompt", message: input.message },
						{ optimisticPromptId: spec.initialPromptId, bypassBootstrapQueue: true },
					);
				}
			} catch (error) {
				clearPhase = true;
				throw error;
			} finally {
				if (clearPhase) {
					client.clearSpeculativePhase(targetNodeId, created.agentId);
				}
				client.releaseSpeculativeQueue(targetNodeId, created.agentId);
			}
		},
		[client],
	);

	const handleUpdateConversationTools = useCallback(
		async (targetNodeId: string, agentId: string, tools: ConversationTools) => {
			if (!client) throw new Error("Workspace is not connected.");
			await client.updateConversationTools(targetNodeId, agentId, tools);
		},
		[client],
	);

	const handleToggleConversationTool = useCallback(
		async (targetNodeId: string, agentId: string, tool: keyof ConversationTools) => {
			if (!client) throw new Error("Workspace is not connected.");
			await client.toggleConversationTool(targetNodeId, agentId, tool);
		},
		[client],
	);

	const handleAttachConversation = useCallback(
		(targetNodeId: string, agentId: string) => {
			if (!client || isSpeculativeAgentId(agentId)) return;
			const refKey = `${targetNodeId}\0${agentId}`;
			const prevCount = attachCountsRef.current.get(refKey) ?? 0;
			attachCountsRef.current.set(refKey, prevCount + 1);
			if (prevCount > 0) return;
			const view = snapshot.nodes.find((item) => item.info.id === targetNodeId);
			const thread = view?.agentThreads?.get(agentId);
			const afterEntryId = thread?.entries.at(-1)?.id;
			void client.attachAgent(targetNodeId, agentId, { ...(afterEntryId ? { afterEntryId } : {}) }).catch(reportActionError);
		},
		[client, reportActionError, snapshot.nodes],
	);

	const handleDetachConversation = useCallback(
		(targetNodeId: string, agentId: string) => {
			if (!client || isSpeculativeAgentId(agentId)) return;
			const refKey = `${targetNodeId}\0${agentId}`;
			const nextCount = Math.max(0, (attachCountsRef.current.get(refKey) ?? 1) - 1);
			if (nextCount > 0) {
				attachCountsRef.current.set(refKey, nextCount);
				return;
			}
			attachCountsRef.current.delete(refKey);
			void client.detachAgent(targetNodeId, agentId).catch(() => {});
		},
		[client],
	);

	const handleSelectPikaSection = useCallback(
		(next: PikaArchiveSection) => {
			setPikaSection(next);
			if (routeView === "active" && next !== "active") {
				navigate("/workspace", { replace: true });
			}
		},
		[navigate, routeView],
	);

	const onSelectChangedFile = useCallback(
		(filePath: string) => {
			if (!ready) return;
			const match = allChanges.find((item) => item.path === filePath);
			if (match) openChange(ready.info.id, match);
			else openEditor(ready.info.id, diffTab(filePath, "worktree"), { focus: true });
			if (activeSessionKey) saveSessionMajorMode(activeSessionKey, "code");
			setDomain("agents");
			setLayout({ domain: "agents", majorMode: "code", railOpen: true, sidebar: "changes" });
		},
		[activeSessionKey, allChanges, openChange, openEditor, ready, setLayout],
	);

	const mintIceServers = useCallback(
		() => (api ? api.mintIceServers() : Promise.resolve({ iceServers: [], ttl: 0, provider: "none" })),
		[api],
	);

	// Track visited browser pages in `browser-mode` for `BrowserModeSidebar`.
	useEffect(() => {
		const url = browserLiveState.url.trim();
		if (!url) return;
		const title = browserLiveState.title.trim() || undefined;
		setBrowserRecentPages((prev) => {
			const filtered = prev.filter((item) => item.url !== url).map((item) => ({ ...item, active: false }));
			return [{ url, ...(title ? { title } : {}), active: true, visitedAt: Date.now() }, ...filtered].slice(0, 20);
		});
	}, [browserLiveState.url, browserLiveState.title]);

	// Re-measure terminal layer slots whenever studio layout geometry changes.
	useEffect(() => {
		onLayout();
	}, [layout.companionOpen, companionWidth, codeTermOpen, layout.majorMode, onLayout]);

	const sendToBoundAgent = useCallback(
		async (message: string, images?: AgentImage[]) => {
			if (!message.trim()) return;
			if (layout.majorMode !== "agent" && !layout.companionOpen) {
				setLayout({ companionOpen: true });
			}
			if (!ready || !resolvedBoundAgentId || !agentActions) return;
			try {
				await agentActions.command(resolvedBoundAgentId, {
					type: boundAgentRunning ? "follow_up" : "prompt",
					message,
					...(images && images.length > 0 ? { images } : {}),
				});
			} catch (error) {
				reportActionError(error);
				throw error;
			}
		},
		[agentActions, boundAgentRunning, layout.companionOpen, layout.majorMode, ready, reportActionError, resolvedBoundAgentId, setLayout],
	);

	const submitCompanionDraft = useCallback(
		async (params: DraftThreadSubmitParams) => {
			if (!client || !ready) throw new Error("Workspace is not connected.");
			const node = ready.info.id;
			const targetWs = hub.get(node);
			let cwd = params.cwd;
			let targetPlace = place ?? OTHER;
			const surfaceKey = companionDraftKeyByNode[node] ?? `companion-draft:${node}`;

			const spec = client.beginSpeculativeThread(node, {
				kind: "agent",
				cwd,
				...(params.checkoutId ? { checkoutId: params.checkoutId } : {}),
				...(params.provider ? { provider: params.provider } : {}),
				...(params.model ? { model: params.model } : {}),
				...(params.thinking ? { thinking: params.thinking } : {}),
				...(params.serviceTier ? { serviceTier: params.serviceTier } : {}),
				...(params.selfdrive ? { selfdrive: true } : {}),
				message: params.message,
				images: params.images,
				phase: params.createWorktreeBranch && params.checkoutId ? "creating_worktree" : "spawning",
			});

			const compTracked = {
				node,
				nonce: spec.nonce,
				pendingId: spec.pendingId,
				surfaceKey,
				targetPlace,
				...(params.createWorktreeBranch ? { createWorktreeBranch: params.createWorktreeBranch } : {}),
				majorMode: layout.majorMode,
			};
			pendingCompanionSpawnsRef.current.set(spec.nonce, compTracked);
			saveSessionMajorMode(`${node}:${spec.pendingId}`, layout.majorMode);
			setCompanionAgentMountKey((prev) => ({ ...prev, [`${node}:${spec.pendingId}`]: surfaceKey }));
			boundAgentByNodeRef.current = { ...boundAgentByNodeRef.current, [node]: spec.pendingId };
			setBoundAgentByNode((current) => ({ ...current, [node]: spec.pendingId }));
			setCompanionDraft(false);

			const cleanupCompanionPending = (restoreDraft: boolean) => {
				pendingCompanionSpawnsRef.current.delete(spec.nonce);
				setCompanionAgentMountKey((prev) => {
					if (!(`${node}:${spec.pendingId}` in prev)) return prev;
					const next = { ...prev };
					delete next[`${node}:${spec.pendingId}`];
					return next;
				});
				if (boundAgentByNodeRef.current[node] === spec.pendingId) {
					setBoundAgentByNode((current) => {
						if (current[node] !== spec.pendingId) return current;
						const next = { ...current };
						delete next[node];
						return next;
					});
					const nextRef = { ...boundAgentByNodeRef.current };
					delete nextRef[node];
					boundAgentByNodeRef.current = nextRef;
					if (restoreDraft) setCompanionDraft(true);
				}
			};

			const rollbackCompanion = () => {
				client.failSpeculativeThread(node, spec.nonce);
				cleanupCompanionPending(true);
			};

			if (params.createWorktreeBranch && params.checkoutId) {
				const release = targetWs.holdNewTerminals();
				try {
					const result = await client.createWorktree(node, {
						checkoutId: params.checkoutId,
						name: params.createWorktreeBranch,
						cols: 80,
						rows: 24,
					});
					cwd = result.worktree.path;
					targetPlace = placeKey(result.checkout.id, result.worktree.path);
					compTracked.targetPlace = targetPlace;
					if (result.setupTerminal) {
						targetWs.know(result.setupTerminal.terminalId);
						targetWs.update(targetPlace, (current) => addTab(current, terminalTab(result.setupTerminal!.terminalId), { activate: false }));
					}
				} catch (error) {
					rollbackCompanion();
					throw error;
				} finally {
					release();
				}
				if (client.isSpeculativeCancelled(node, spec.nonce)) {
					cleanupCompanionPending(true);
					return;
				}
				client.updateSpeculativeThread(node, spec.nonce, {
					phase: "spawning",
					cwd,
					checkoutId: params.checkoutId,
					worktreePath: cwd,
				});
			}

			const useFastSpawn = client.hasCapability(node, "agent.fast_spawn");
			let spawnRes: Awaited<ReturnType<NodesClient["spawnAgentDetailed"]>>;
			try {
				spawnRes = await client.spawnAgentDetailed(
					node,
					{
						cwd,
						...(params.provider ? { provider: params.provider } : {}),
						...(params.model ? { model: params.model } : {}),
						...(params.thinking ? { thinking: params.thinking } : {}),
						...(params.serviceTier ? { serviceTier: params.serviceTier } : {}),
						...(useFastSpawn
							? {
									clientNonce: spec.nonce,
									autoAttach: true,
									deferHydration: true,
									...(params.selfdrive ? { selfdrive: true } : {}),
									initialPrompt: {
										message: params.message,
										...(params.images.length > 0 ? { images: params.images } : {}),
									},
								}
							: {}),
					},
					{ speculativeNonce: spec.nonce },
				);
			} catch (error) {
				rollbackCompanion();
				throw error;
			} finally {
				pendingCompanionSpawnsRef.current.delete(spec.nonce);
			}
			const created = spawnRes.agent;

			// If the user aborted/cancelled mid-spawn, do NOT add a tab or send prompts (avoids re-waking the stopped agent).
			if (client.isSpeculativeCancelled(node, spec.nonce)) {
				client.releaseSpeculativeQueue(node, created.agentId, {
					rejectError: new Error("Thread cancelled before start."),
				});
				targetWs.knowAgent(created.agentId);
				const autoPlace = targetWs.placeOfAgent(created.agentId);
				if (autoPlace) {
					const autoTab = tabOfAgent(targetWs.layout(autoPlace), created.agentId);
					if (autoTab) {
						targetWs.update(autoPlace, (current) => closeTab(current, autoTab.id, { forget: true }));
					}
				}
				cleanupCompanionPending(true);
				return;
			}

			const daemonPlace = placeFor(node, created);
			const resolvedPlace = params.createWorktreeBranch ? targetPlace : daemonPlace !== OTHER ? daemonPlace : targetPlace;
			targetWs.knowAgent(created.agentId);
			targetWs.update(resolvedPlace, (current) =>
				tabOfAgent(current, created.agentId) ? current : addTab(current, agentTab(created.agentId), { activate: false }),
			);
			saveSessionMajorMode(`${node}:${created.agentId}`, layout.majorMode);
			setCompanionAgentMountKey((prev) => ({ ...prev, [`${node}:${created.agentId}`]: surfaceKey }));
			setBoundAgentByNode((current) =>
				current[node] === spec.pendingId ? { ...current, [node]: created.agentId } : current,
			);

			let clearPhase = !spawnRes.promptAccepted;
			try {
				if (!spawnRes.attached) {
					await client.attachAgent(node, created.agentId).catch(() => {});
				}
				if (!spawnRes.promptAccepted) {
					if (params.selfdrive) {
						await client.commandAgent(
							node,
							created.agentId,
							{ type: "prompt", message: "/selfdrive" },
							{ skipOptimistic: true, bypassBootstrapQueue: true },
						);
					}
					await client.commandAgent(
						node,
						created.agentId,
						{
							type: "prompt",
							message: params.message,
							...(params.images.length > 0 ? { images: params.images } : {}),
						},
						{ optimisticPromptId: spec.initialPromptId, bypassBootstrapQueue: true },
					);
				}
			} catch (error) {
				clearPhase = true;
				reportActionError(error);
			} finally {
				if (clearPhase) {
					client.clearSpeculativePhase(node, created.agentId);
				}
				client.releaseSpeculativeQueue(node, created.agentId);
			}
		},
		[client, companionDraftKeyByNode, hub, layout.majorMode, place, placeFor, ready, reportActionError],
	);

	const newCodeDrawerTerminal = useCallback(() => {
		if (!client || !ready || !place) return;
		const node = ready.info.id;
		void run(async () => {
			const targetWs = hub.get(node);
			const release = targetWs.holdNewTerminals();
			try {
				const created = await client.createTerminal(node, { cols: 80, rows: 12 }, placePath(place));
				targetWs.know(created.terminalId);
				targetWs.update(place, (current) => addTab(current, terminalTab(created.terminalId), { activate: false }));
			} finally {
				release();
			}
		});
	}, [client, hub, place, ready, run]);

	const handleSendReviewComments = useCallback(
		async (prompt: string) => {
			if (!prompt.trim() || sendingReviewComments) return;
			setSendingReviewComments(true);
			try {
				await sendToBoundAgent(prompt);
				setReviewComments([]);
			} finally {
				setSendingReviewComments(false);
			}
		},
		[sendToBoundAgent, sendingReviewComments],
	);

	const handleBrowserInspectPin = useCallback(
		(payload: BrowserInspectPinPayload) => {
			const selector =
				payload.result.selector?.trim() ||
				(payload.result.tagName
					? payload.result.tagName.toLowerCase()
					: `point(${payload.point.x.toFixed(2)},${payload.point.y.toFixed(2)})`);
			const pinId = `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
			const pin: BrowserPinnedElement = {
				id: pinId,
				selector,
				...(payload.result.text ? { text: payload.result.text } : {}),
				...(payload.result.tagName ? { tagName: payload.result.tagName } : {}),
				...(payload.result.ariaLabel ? { ariaLabel: payload.result.ariaLabel } : {}),
				...(payload.result.box ? { box: payload.result.box } : {}),
			};
			if (payload.imageDataUrl) {
				browserPinImagesRef.current.set(pinId, payload.imageDataUrl);
			}
			setBrowserPinnedElements((prev) => [pin, ...prev].slice(0, 30));
			const chip: SurfaceContextChip = {
				id: `browser-pin:${pinId}`,
				kind: "browser-pin",
				label: `Pin · ${selector}`,
				...(payload.url ? { url: payload.url } : {}),
				selector,
				...(payload.result.text ? { snippet: payload.result.text } : {}),
				...(payload.result.box ? { box: payload.result.box } : {}),
				...(payload.imageDataUrl
					? {
							image: {
								mimeType: mimeFromDataUrl(payload.imageDataUrl),
								data: payload.imageDataUrl,
								name: `${selector}.jpg`,
							},
						}
					: {}),
				dismissible: true,
			};
			setPinnedSurfaceChips((prev) => [...prev.filter((item) => item.id !== chip.id), chip]);
			if (!layout.companionOpen) setLayout({ companionOpen: true });
		},
		[layout.companionOpen, setLayout],
	);

	const handleSelectBrowserPin = useCallback(
		(pin: BrowserPinnedElement) => {
			const imageDataUrl = browserPinImagesRef.current.get(pin.id);
			const chip: SurfaceContextChip = {
				id: `browser-pin:${pin.id}`,
				kind: "browser-pin",
				label: `Pin · ${pin.selector}`,
				...(browserLiveState.url ? { url: browserLiveState.url } : {}),
				selector: pin.selector,
				...(pin.text ? { snippet: pin.text } : {}),
				...(pin.box ? { box: pin.box } : {}),
				...(imageDataUrl ? { image: { mimeType: mimeFromDataUrl(imageDataUrl), data: imageDataUrl, name: `${pin.selector}.jpg` } } : {}),
				dismissible: true,
			};
			setPinnedSurfaceChips((prev) => [...prev.filter((item) => item.id !== chip.id), chip]);
			if (!layout.companionOpen) setLayout({ companionOpen: true });
		},
		[browserLiveState.url, layout.companionOpen, setLayout],
	);

	const handleRemoveBrowserPin = useCallback((id: string) => {
		browserPinImagesRef.current.delete(id);
		setBrowserPinnedElements((prev) => prev.filter((item) => item.id !== id));
		setPinnedSurfaceChips((prev) => prev.filter((item) => item.id !== `browser-pin:${id}`));
	}, []);

	const handleBrowserHandBackAndContinue = useCallback(() => {
		void sendToBoundAgent("Handed browser control back — please continue.");
	}, [sendToBoundAgent]);

	const handleBrowserAskError = useCallback(
		(err: BrowserConsoleError) => {
			const loc = err.source ? (err.line !== undefined ? `${err.source}:${err.line}` : err.source) : undefined;
			const detail = loc ? `${err.message} (${loc})` : err.message;
			if (ready && resolvedBoundAgentId && agentActions) {
				void sendToBoundAgent(`Please investigate this browser console error:\n\n${detail}`);
				return;
			}
			const chip: SurfaceContextChip = {
				id: `browser-error:${err.id ?? err.message}`,
				kind: "compile-error",
				label: `Console · ${err.message}`,
				...(err.source ? { file: err.source } : {}),
				...(err.line !== undefined ? { startLine: err.line } : {}),
				snippet: detail,
				dismissible: true,
			};
			setPinnedSurfaceChips((prev) => [...prev.filter((item) => item.id !== chip.id), chip]);
			if (!layout.companionOpen) setLayout({ companionOpen: true });
		},
		[agentActions, layout.companionOpen, ready, resolvedBoundAgentId, sendToBoundAgent, setLayout],
	);

	const handleDesktopCaptureSnapshot = useCallback(
		(payload: DesktopSnapshotCapturePayload) => {
			const snapId = `snap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
			const label = payload.kind === "crop" ? `Desktop crop (${payload.rect.x.toFixed(2)},${payload.rect.y.toFixed(2)})` : "Desktop frame";
			const snapshotItem: DesktopSidebarSnapshot = {
				id: snapId,
				label,
				timestamp: payload.timestamp,
				rect: payload.rect,
			};
			if (payload.imageDataUrl) {
				desktopSnapshotImagesRef.current.set(snapId, payload.imageDataUrl);
			}
			setDesktopSnapshots((prev) => [snapshotItem, ...prev].slice(0, 30));
			const chip: SurfaceContextChip = {
				id: `desktop-frame:${snapId}`,
				kind: "desktop-frame",
				label,
				box: payload.rect,
				...(payload.imageDataUrl
					? {
							image: {
								mimeType: mimeFromDataUrl(payload.imageDataUrl),
								data: payload.imageDataUrl,
								name: `${snapId}.jpg`,
							},
						}
					: {}),
				dismissible: true,
			};
			setPinnedSurfaceChips((prev) => [...prev.filter((item) => item.id !== chip.id), chip]);
			if (!layout.companionOpen) setLayout({ companionOpen: true });
		},
		[layout.companionOpen, setLayout],
	);

	const handleSelectDesktopSnapshot = useCallback(
		(snap: DesktopSidebarSnapshot) => {
			const imageDataUrl = desktopSnapshotImagesRef.current.get(snap.id);
			const chip: SurfaceContextChip = {
				id: `desktop-frame:${snap.id}`,
				kind: "desktop-frame",
				label: snap.label,
				...(snap.rect ? { box: snap.rect } : {}),
				...(imageDataUrl ? { image: { mimeType: mimeFromDataUrl(imageDataUrl), data: imageDataUrl, name: `${snap.id}.jpg` } } : {}),
				dismissible: true,
			};
			setPinnedSurfaceChips((prev) => [...prev.filter((item) => item.id !== chip.id), chip]);
			if (!layout.companionOpen) setLayout({ companionOpen: true });
		},
		[layout.companionOpen, setLayout],
	);

	const handleRemoveDesktopSnapshot = useCallback((id: string) => {
		desktopSnapshotImagesRef.current.delete(id);
		setDesktopSnapshots((prev) => prev.filter((item) => item.id !== id));
		setPinnedSurfaceChips((prev) => prev.filter((item) => item.id !== `desktop-frame:${id}`));
	}, []);

	const handleDesktopHandBackAndContinue = useCallback(() => {
		void sendToBoundAgent("Handed desktop control back — please continue.");
	}, [sendToBoundAgent]);

	const activeDesktopNodeId = desktopNodeId ?? ready?.info.id ?? snapshot.nodes[0]?.info.id;
	const activeDesktopNodeView = activeDesktopNodeId ? snapshot.nodes.find((item) => item.info.id === activeDesktopNodeId) : undefined;
	const activeDesktopNodeName = activeDesktopNodeView?.info.name ?? ready?.info.name ?? "Desktop";
	const activeDesktopDisplay = DEFAULT_DESKTOP_DISPLAYS.find((item) => item.id === desktopDisplayId) ?? DEFAULT_DESKTOP_DISPLAYS[0]!;

	const browserConsoleErrors = useMemo(() => {
		const out: BrowserConsoleError[] = [...browserEventErrors];
		if (browserLiveState.error) {
			out.unshift({ id: "browser-stream-error", message: browserLiveState.error });
		}
		return out;
	}, [browserEventErrors, browserLiveState.error]);

	const activeSurfaceChips: readonly SurfaceContextChip[] = useMemo(() => {
		if (layout.majorMode === "code" || layout.majorMode === "writing") {
			const chips: SurfaceContextChip[] = [];
			if (codeSelection) {
				const rangeLabel =
					codeSelection.endLine > codeSelection.startLine
						? `${baseName(codeSelection.path)}:L${codeSelection.startLine}-${codeSelection.endLine}`
						: `${baseName(codeSelection.path)}:L${codeSelection.startLine}`;
				chips.push({
					id: "code-selection",
					kind: "code-selection",
					label: rangeLabel,
					file: codeSelection.path,
					startLine: codeSelection.startLine,
					endLine: codeSelection.endLine,
					snippet: codeSelection.snippet,
					dismissible: true,
				});
			}
			for (const chip of pinnedSurfaceChips) {
				if (chip.kind === "code-selection" || chip.kind === "writing-range" || chip.kind === "compile-error") {
					chips.push(chip);
				}
			}
			return chips;
		}
		if (layout.majorMode === "browser") {
			const chips: SurfaceContextChip[] = [];
			const url = browserLiveState.url.trim();
			if (url) {
				const autoId = `browser-url:${url}`;
				if (!dismissedAutoChipKeys.has(autoId)) {
					chips.push({
						id: autoId,
						kind: "browser-url",
						label: shortUrlLabel(url),
						url,
						dismissible: true,
					});
				}
			}
			for (const chip of pinnedSurfaceChips) {
				if (chip.kind === "browser-pin" || chip.kind === "compile-error") chips.push(chip);
			}
			return chips;
		}
		if (layout.majorMode === "desktop") {
			const chips: SurfaceContextChip[] = [];
			if (activeDesktopNodeId) {
				const autoId = `desktop-display:${activeDesktopNodeId}:${activeDesktopDisplay.id}`;
				if (!dismissedAutoChipKeys.has(autoId)) {
					chips.push({
						id: autoId,
						kind: "desktop-display",
						label: `${activeDesktopNodeName} · ${activeDesktopDisplay.label}`,
						dismissible: true,
					});
				}
			}
			for (const chip of pinnedSurfaceChips) {
				if (chip.kind === "desktop-frame") chips.push(chip);
			}
			return chips;
		}
		return [];
	}, [
		activeDesktopDisplay.id,
		activeDesktopDisplay.label,
		activeDesktopNodeId,
		activeDesktopNodeName,
		browserLiveState.url,
		codeSelection,
		dismissedAutoChipKeys,
		layout.majorMode,
		pinnedSurfaceChips,
	]);

	const dismissSurfaceChip = useCallback((id: string) => {
		if (id === "code-selection") {
			setCodeSelection(null);
			return;
		}
		if (id.startsWith("browser-url:") || id.startsWith("desktop-display:")) {
			setDismissedAutoChipKeys((current) => {
				const next = new Set(current);
				next.add(id);
				return next;
			});
			return;
		}
		setPinnedSurfaceChips((current) => current.filter((chip) => chip.id !== id));
	}, []);

	const modeActivity: ModeActivityMap = useMemo(
		() => ({
			code: { active: (changedFiles?.count ?? 0) > 0, tone: "warn" },
			browser: {
				active: browserLiveState.attached || browserLiveState.leaseActive,
				tone: "accent",
			},
			desktop: {
				active: desktopLiveState.state === "connected",
				tone: "ok",
			},
		}),
		[browserLiveState.attached, browserLiveState.leaseActive, changedFiles?.count, desktopLiveState.state],
	);

	// Workspace v2 Major Mode & surface shortcuts (`keys.ts`).
	page["files.toggle"] = () => {
		if (!ready) return false;
		if (domain === "agents" && layout.majorMode === "code" && layout.railOpen) {
			selectMajorMode("agent");
		} else {
			selectMajorMode("code");
			setLayout({ sidebar: "files" });
		}
	};
	page["mode.switcher"] = () => setModeSwitcherOpen((open) => !open);
	page["mode.agent"] = () => selectMajorMode("agent");
	page["mode.code"] = () => selectMajorMode("code");
	page["mode.writing"] = () => selectMajorMode("writing");
	page["mode.browser"] = () => selectMajorMode("browser");
	page["mode.desktop"] = () => selectMajorMode("desktop");
	page["highlights.toggle"] = () => setLayout({ highlightsOpen: !layout.highlightsOpen });
	page["companion.toggle"] = () => setLayout({ companionOpen: !layout.companionOpen });
	page.settings = () => setClientSettingsSection((current) => (current ? null : "general"));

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

	const activityRail = (
		<ActivityRail
			domain={domain}
			onSelectDomain={handleSelectDomain}
			darwinDesktop={darwinDesktop}
			showChatrooms={relayOn}
			onlineSessions={onlineSessions}
			socket={snapshot.status}
			online={snapshot.nodes.filter((view) => view.info.online).length}
			nodes={snapshot.nodes.length}
			needs={inbox.layout.needs.length}
			failed={inbox.layout.failed.length}
			working={inbox.layout.working.length}
			nodeItems={nodeHealthItems}
			{...(permission === "default" && snapshot.nodes.length > 0 ? { onNotify: requestPermission } : {})}
			{...(rendererFallback ? { renderer: rendererFallback } : {})}
			{...(health.data?.version ? { version: health.data.version } : {})}
			{...(health.data?.revision ? { revision: health.data.revision } : {})}
			theme={theme}
			onTheme={onTheme}
			settingsOpen={Boolean(clientSettingsSection)}
			onSettings={() => {
				if (clientSettingsSection) closeClientSettings();
				else openClientSettings("general");
			}}
		/>
	);

	const clientSettingsOverlay = clientSettingsSection ? (
		<ClientSettingsView
			section={clientSettingsSection}
			onSelectSection={(next) => {
				setSettingsDirectNodeId(undefined);
				setClientSettingsSection(next);
			}}
			onClose={closeClientSettings}
			darwinDesktop={darwinDesktop}
			workspace={{
				client,
				nodes: snapshot.nodes,
				providers: aggregatedModelProviders,
				onRefreshAllModels: refreshAllModels,
				onAddNode: () => setAddNodeOpen(true),
			}}
			{...(settingsDirectNodeId ? { initialDirectProvidersNodeId: settingsDirectNodeId } : {})}
			notificationPermission={permission}
			onEnableNotifications={requestPermission}
			socket={snapshot.status}
			onlineNodes={snapshot.nodes.filter((view) => view.info.online).length}
			totalNodes={snapshot.nodes.length}
			{...(rendererFallback ? { renderer: rendererFallback } : {})}
			{...(health.data?.version ? { version: health.data.version } : {})}
			{...(health.data?.revision ? { revision: health.data.revision } : {})}
			onDocs={() => {
				closeClientSettings();
				navigate("/docs");
			}}
			onOpenStatisticsVisitors={() => {
				closeClientSettings();
				setDomain("pika");
				setPikaSection("statistics");
				setLayout({ domain: "pika", railOpen: true });
				navigate("/workspace?view=visitors");
			}}
			{...(signOut ? { onSignOut: () => void signOut() } : {})}
		/>
	) : null;

	if ((domain === "agents" || domain === "conversations") && (snapshot.status === "insecure" || snapshot.status === "failed")) {
		return (
			<WorkspaceFrame
				darwinDesktop={darwinDesktop}
				activityRail={activityRail}
				topStrip={
					<WorkspaceTopStrip
						domain={domain}
						majorMode={layout.majorMode}
						sidebarOpen={false}
						darwinDesktop={darwinDesktop}
						title={domain === "conversations" ? "Conversations" : "Agents"}
					/>
				}
				overlays={clientSettingsOverlay}
			>
				<div className="p-8">
					{snapshot.status === "insecure" ? (
						<Callout tone="red" title="Nodes need a secure context">
							This page reached pika over plain http, where browsers offer no WebCrypto. Open pika over https (or on localhost) to use
							nodes.
						</Callout>
					) : (
						<Callout tone="red" title="This browser's node key could not be loaded">
							{snapshot.failure}
						</Callout>
					)}
				</div>
			</WorkspaceFrame>
		);
	}

	const activeWorkspaceTab = workspace ? activeTab(workspace) : undefined;
	const activeAgentRunState = activeAgentInfo ? (activeAgentThread?.runState ?? activeAgentInfo.runState) : undefined;
	const activeAgentRunning =
		activeAgentRunState === "running" || activeAgentRunState === "waiting_approval" || activeAgentRunState === "queued";
	const canAgent = Boolean(ready && client?.capabilities(ready.info.id).has("agent"));
	const canRtc = Boolean(ready && client?.capabilities(ready.info.id).has("rtc"));
	const isCodeSidebar = domain === "agents" && (layout.majorMode === "code" || layout.majorMode === "writing");
	const isBrowserSidebar = domain === "agents" && layout.majorMode === "browser";
	const isDesktopSidebar = domain === "agents" && layout.majorMode === "desktop";
	const isAgentSidebar = domain === "agents" && layout.majorMode === "agent";
	const sidebarShown = domain !== "chatrooms" && layout.railOpen;

	const singleGroupTabs: readonly WorkspaceTab[] = (() => {
		if (!workspace) return [];
		const groupIds = Object.keys(workspace.groups);
		if (groupIds.length !== 1) return [];
		const onlyGroup = workspace.groups[groupIds[0]!];
		if (!onlyGroup) return [];
		return onlyGroup.tabOrder.map((id) => workspace.tabs[id]).filter((tab): tab is WorkspaceTab => tab !== undefined);
	})();
	const isSingleGroupCode =
		domain === "agents" && layout.majorMode === "code" && Boolean(workspace) && Object.keys(workspace!.groups).length === 1;

	const companionSessions: CompanionSessionOption[] = (() => {
		if (!ready) return [];
		const live = (ready.agents ?? []).filter((agent) => !agent.archived && !isConversationAgent(agent));
		const ordered = [...live].sort((a, b) => {
			const aHere = place && placeFor(ready.info.id, a) === place ? 0 : 1;
			const bHere = place && placeFor(ready.info.id, b) === place ? 0 : 1;
			return aHere - bHere;
		});
		return ordered.map((agent) => {
			const agentPlace = placeFor(ready.info.id, agent);
			const detail = whereOf(ready.info.id, agentPlace);
			const thread = ready.agentThreads?.get(agent.agentId);
			const runState = thread?.runState ?? agent.runState;
			return {
				id: agent.agentId,
				label: agentLabel(agent),
				...(detail ? { detail } : {}),
				mark: agentMark({ ...agent, runState }),
			};
		});
	})();

	const desktopSidebarNodes: DesktopSidebarNode[] = snapshot.nodes.map((view) => ({
		id: view.info.id,
		name: view.info.name,
		online: view.info.online,
		rtcCapable: Boolean(client?.capabilities(view.info.id).has("rtc")),
	}));

	const openPlaceMenu = (button: HTMLElement) => {
		if (!ready || !place) return;
		if (placeMenu.openFor === "Worktrees") {
			placeMenu.close();
			return;
		}
		const items: MenuEntry[] = [];
		for (const project of rail?.projects ?? []) {
			items.push({ kind: "header", label: project.name });
			for (const { worktrees } of project.checkouts) {
				for (const worktree of worktrees) {
					items.push({
						id: `place:${worktree.place}`,
						label: worktree.meta ? `${worktree.title} · ${worktree.meta}` : worktree.title,
						hint: homePath(sanitize(worktree.path), home),
						checked: worktree.place === place,
						run: () => {
							hub.get(ready.info.id).setActive(worktree.place);
							revealed.current = undefined;
						},
					});
				}
			}
		}
		if (items.length) items.push("separator");
		items.push({
			id: `place:${OTHER}`,
			label: "Other terminals",
			checked: place === OTHER,
			run: () => {
				hub.get(ready.info.id).setActive(OTHER);
				revealed.current = undefined;
			},
		});
		placeMenu.open({ ...menuBelow(button), items, label: "Worktrees", attrs: { "data-place-menu": "" } });
	};

	const currentPlaceInfo = place ? rail?.places.get(place) : undefined;
	const currentPlacePath = place ? placePath(place) : undefined;
	const currentPlaceLabel =
		placeWords(currentPlaceInfo) ??
		(place === OTHER ? "Other" : currentPlacePath ? sanitize(currentPlacePath.slice(currentPlacePath.lastIndexOf("/") + 1)) : "Other");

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
				<AgentBadge agent={activeAgentInfo} runState={activeAgentRunState} />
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
					onError={reportActionError}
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
							aria-expanded={placeMenu.openFor === "Worktrees"}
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
				url={browserLiveState.url}
				interactive={browserLiveState.mode === "interactive"}
				onNavigate={(action, nextUrl) => browserControllerRef.current?.navigate(action, nextUrl)}
			/>
		) : layout.majorMode === "desktop" ? (
			<DesktopTopLeft nodeName={activeDesktopNodeName} displayLabel={activeDesktopDisplay.label} transport={desktopLiveState.transport} />
		) : undefined;

	const studioActions: ReactNode =
		domain !== "agents" ? undefined : layout.majorMode === "browser" ? (
			<BrowserTopActions
				interactive={browserLiveState.mode === "interactive"}
				busy={browserLiveState.busy}
				disabled={!ready || !resolvedBoundAgentId || !client?.channel(ready.info.id)}
				pinMode={browserPinMode}
				onTakeControl={() => void browserControllerRef.current?.setControl("interactive", false)}
				onHandBackAndContinue={() => void browserControllerRef.current?.handBackAndContinue()}
				onTogglePinMode={() => setBrowserPinMode((active) => !active)}
			/>
		) : layout.majorMode === "desktop" ? (
			<DesktopTopActions
				interactive={desktopLiveState.interactive}
				canControl={desktopLiveState.canControl}
				connected={desktopLiveState.state === "connected"}
				busy={desktopLiveState.busy}
				snapshotMode={desktopSnapshotMode}
				onTakeControl={() => void desktopControllerRef.current?.setControl("interactive", false)}
				onHandBackAndContinue={() => void desktopControllerRef.current?.handBackAndContinue()}
				onSendClipboard={(text) => desktopControllerRef.current?.sendClipboard(text) ?? Promise.resolve()}
				onToggleSnapshotMode={() => setDesktopSnapshotMode((active) => !active)}
			/>
		) : undefined;

	const topStrip = (
		<WorkspaceTopStrip
			domain={domain}
			majorMode={layout.majorMode}
			onSelectMajorMode={selectMajorMode}
			modeActivity={modeActivity}
			modeSwitcherOpen={modeSwitcherOpen}
			onModeSwitcherOpenChange={setModeSwitcherOpen}
			sidebarOpen={sidebarShown}
			{...(domain !== "chatrooms"
				? {
						onToggleSidebar: () => setLayout({ railOpen: !layout.railOpen }),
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
							open: placeMenu.openFor === "Worktrees",
							onOpen: openPlaceMenu,
						},
					}
				: {})}
			{...(studioLeft ? { studioLeft } : {})}
			{...(studioActions ? { studioActions } : {})}
			{...(domain === "agents" && onScreenInfo && !activeAgentInfo ? { meta: <PaneDetail terminal={onScreenInfo} /> } : {})}
			{...(domain === "agents" && readyFiles ? { onQuickOpen: () => setQuickOpen(true) } : {})}
			{...(domain === "agents" && layout.majorMode === "code" && ready && place
				? {
						codeTerminal: {
							open: codeTermOpen,
							onToggle: () => setCodeTermOpen((open) => !open),
						},
					}
				: {})}
			{...(domain === "agents" && layout.majorMode !== "agent" && ready
				? {
						companion: {
							open: layout.companionOpen,
							onToggle: () => setLayout({ companionOpen: !layout.companionOpen }),
						},
					}
				: {})}
			{...(domain === "agents" && layout.majorMode === "agent" && activeAgentInfo
				? {
						highlights: {
							open: layout.highlightsOpen,
							onToggle: () => setLayout({ highlightsOpen: !layout.highlightsOpen }),
							hasActivity: Boolean(
								(activeAgentThread?.processes?.length ?? 0) > 0 ||
									parseSubagentTree(activeAgentThread?.subagentsTelemetry).nodes.some((node) => node.running) ||
									(parseSubagentTree(activeAgentThread?.subagentsTelemetry).summaryCount ?? 0) > 0 ||
									parseHerderRuns(activeAgentThread?.herderRuns).some((run) => run.running) ||
									parseCouncils(activeAgentThread?.councils).some((council) => council.running),
							),
						},
					}
				: {})}
			overflowMenu={stripOverflow}
		/>
	);

	const sidebar = sidebarShown ? (
		<>
			<aside
				className="flex min-w-[200px] shrink-0 flex-col bg-[var(--ws-shell,var(--color-sidebar))]"
				style={{ width: layout.rail }}
				aria-label={
					domain === "pika"
						? "Pika Archive"
						: domain === "conversations"
							? "Conversations"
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
						onSelectSection={handleSelectPikaSection}
						onlineSessions={onlineSessions}
						showActive={relayOn}
						darwinDesktop={darwinDesktop}
						onCollapse={() => setLayout({ railOpen: false })}
					/>
				) : domain === "conversations" ? (
					<ConversationsSidebar
						nodes={snapshot.nodes}
						{...(activeConversation ? { selectedKey: activeConversation.key } : {})}
						isDraft={conversationDraft}
						darwinDesktop={darwinDesktop}
						onSelect={(key) => {
							setConversationDraft(false);
							setSelectedConversationKey(key);
						}}
						onNewConversation={() => setConversationDraft(true)}
						onPrefetchAgent={handlePrefetchAgent}
						onTogglePin={(targetNodeId, agent) => {
							void runOptimistic(() => client!.toggleAgentPin(targetNodeId, agent.agentId));
						}}
						onArchive={(targetNodeId, agent) => {
							void runOptimistic(() => client!.archiveAgent(targetNodeId, agent.agentId, true));
						}}
						onDelete={(targetNodeId, agent) => setDeletingAgent({ node: targetNodeId, agent })}
						onCollapse={() => setLayout({ railOpen: false })}
					/>
				) : isCodeSidebar ? (
					<CodeSidebar
						sidebar={layout.sidebar}
						onSidebar={(sidebar) => setLayout({ sidebar })}
						onCollapse={() => setLayout({ railOpen: false })}
						darwinDesktop={darwinDesktop}
						ready={ready}
						readyFiles={readyFiles}
						editors={editors}
						root={root}
						roots={roots}
						home={home}
						changesView={changesView}
						activeId={activeId}
						activePath={workspace && activeTab(workspace)?.kind === "file" ? (activeTab(workspace) as FileTabSpec).path : undefined}
						hidden={layout.hidden}
						onHidden={(hidden) => setLayout({ hidden })}
						onRoot={(next) => setPicked({ key: rootKey, root: next })}
						onOpenChange={(change) => {
							if (ready) openChange(ready.info.id, change);
						}}
						onRefreshChanges={() => void changes?.refresh()}
						onOpenFile={(path, how) => {
							if (ready) openEditor(ready.info.id, fileTab(path, how === "preview"), { focus: true });
						}}
					/>
				) : isBrowserSidebar ? (
					<BrowserModeSidebar
						activeUrl={browserLiveState.url}
						activeTitle={browserLiveState.title}
						recentPages={browserRecentPages}
						pinnedElements={browserPinnedElements}
						consoleErrors={browserConsoleErrors}
						onNavigate={(url) => browserControllerRef.current?.navigate("goto", url)}
						onSelectPin={handleSelectBrowserPin}
						onRemovePin={handleRemoveBrowserPin}
						onAskError={handleBrowserAskError}
						onCollapse={() => setLayout({ railOpen: false })}
						darwinDesktop={darwinDesktop}
					/>
				) : isDesktopSidebar ? (
					<DesktopModeSidebar
						nodes={desktopSidebarNodes}
						{...(activeDesktopNodeId ? { activeNodeId: activeDesktopNodeId } : {})}
						onSelectNode={(nextNodeId) => {
							setDesktopNodeId(nextNodeId);
							if (latest.current.nodeId !== nextNodeId) navigate(`/workspace/${encodeURIComponent(nextNodeId)}`);
						}}
						displays={DEFAULT_DESKTOP_DISPLAYS}
						activeDisplayId={desktopDisplayId}
						onSelectDisplay={setDesktopDisplayId}
						leaseMode={desktopLiveState.desktopMode}
						{...(desktopLiveState.leaseHolder ? { leaseHolder: desktopLiveState.leaseHolder } : {})}
						snapshots={desktopSnapshots}
						onSelectSnapshot={handleSelectDesktopSnapshot}
						onRemoveSnapshot={handleRemoveDesktopSnapshot}
						onCollapse={() => setLayout({ railOpen: false })}
						darwinDesktop={darwinDesktop}
					/>
				) : (
					<AgentRail
						nodes={snapshot.nodes}
						agents={agentMap}
						inbox={inbox}
						darwinDesktop={darwinDesktop}
						{...(selectedKey ? { selected: selectedKey } : {})}
						{...(nodeId ? { currentNode: nodeId } : {})}
						{...(place ? { currentPlace: place } : {})}
						railNodeOf={(node) => railNodes.get(node)}
						homeOf={homeOf}
						onHover={setHovering}
						onAgent={(key) => {
							const agentId = agentIdOfKey(key);
							const { node, terminalId } = splitKey(key);
							if (agentId !== undefined) showAgent(node, agentId, agentMap.get(key)?.place);
							else showPane(node, terminalId, agentMap.get(key)?.place);
						}}
						onNode={(node) => navigate(`/workspace/${encodeURIComponent(node)}`)}
						onPlace={(node, next) => {
							hub.get(node).setActive(next);
							revealed.current = undefined;
							navigate(`/workspace/${encodeURIComponent(node)}`);
						}}
						canClosePane={(key) => paneTabOf(key) !== undefined}
						onClosePane={(key) => {
							const found = paneTabOf(key);
							if (!found) return;
							if (found.agentId) hub.get(found.node).update(found.place, (current) => closeTab(current, found.tabId));
							else if (found.terminalId) closePaneOf(found.node, found.place, found.tabId, found.terminalId);
						}}
						onKill={(key, confirm) => {
							const agent = agentMap.get(key);
							if (!agent) return;
							if (agent.agent) {
								if (confirm) setKilling({ node: agent.node.info.id, agent: agent.agent });
								else void runOptimistic(() => client!.stopAgent(agent.node.info.id, agent.agent!.agentId));
								return;
							}
							if (!agent.terminal) return;
							if (confirm) setKilling({ node: agent.node.info.id, terminal: agent.terminal });
							else void runOptimistic(() => client!.killTerminal(agent.node.info.id, agent.terminal!.terminalId));
						}}
						{...(ready && place && canAgent ? { onNewThread: () => openDraftThread(ready.info.id, place), canNewThread: !busy } : {})}
						onAddNode={() => setAddNodeOpen(true)}
						onManageNodes={() => openClientSettings("nodes")}
						activeFleetCount={Math.max(inbox.layout.working.length, onlineSessions)}
						activeFleetLabel={relayOn ? "Active fleet" : "Sessions"}
						onOpenActiveFleet={() => {
							setDomain("pika");
							setPikaSection(relayOn ? "active" : "sessions");
							setLayout({ domain: "pika", railOpen: true });
							if (routeView === "chatrooms" || routeView === "active") navigate("/workspace");
						}}
						onCollapse={() => setLayout({ railOpen: false })}
						workspaces={workspaces}
						agentWorkspaceOverrides={agentWorkspaceOverrides}
						onCreateWorkspace={() => setCreatingWorkspace(true)}
						onRenameWorkspace={(ws) => setRenamingWorkspace(ws)}
						onDeleteWorkspace={(ws) => setDeletingWorkspace(ws)}
						onOpenWorkspaceChatroom={handleOpenWorkspaceChatroom}
						onAssignAgentWorkspace={(targetNodeId, agentId, wid) => {
							void handleAssignAgentWorkspace(targetNodeId, agentId, wid);
						}}
						onPrefetchAgent={handlePrefetchAgent}
						ops={ops}
						commands={commands}
					/>
				)}
			</aside>
			<Splitter
				name="rail"
				label="Resize sidebar"
				side="left"
				value={layout.rail}
				min={LAYOUT_BOUNDS.rail[0]}
				max={LAYOUT_BOUNDS.rail[1]}
				onChange={(rail) => setLayout({ rail }, false)}
				onCommit={(rail) => setLayout({ rail })}
			/>
		</>
	) : undefined;

	const overlays = (
		<>
			{placeMenu.menu}
			{quickOpen && ready && readyFiles && (
				<QuickOpen
					key={ready.info.id}
					files={readyFiles}
					{...(onScreenInfo ? { terminal: onScreenInfo } : {})}
					{...(place && placePath(place) ? { root: placePath(place)! } : {})}
					roots={roots.map((item) => item.path)}
					home={home}
					onClose={() => setQuickOpen(false)}
					onPick={(path) => {
						setQuickOpen(false);
						openEditor(ready.info.id, fileTab(path), { focus: true });
					}}
				/>
			)}
			{killing && (killing.agent || killing.terminal) && (
				<ConfirmDialog
					title={killing.agent ? "Stop this agent?" : killing.terminal!.exited ? "Remove this terminal?" : "Kill this terminal?"}
					confirmLabel={killing.agent ? "Stop" : killing.terminal!.exited ? "Remove" : "Kill"}
					busy={busy}
					onCancel={() => setKilling(null)}
					onConfirm={() =>
						void run(async () => {
							if (killing.agent) await client?.stopAgent(killing.node, killing.agent.agentId);
							else if (killing.terminal) await client?.killTerminal(killing.node, killing.terminal.terminalId);
							setKilling(null);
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
			{spawningAgent && (() => {
				const spawnNodeName = viewOf(spawningAgent.node)?.info.name ?? spawningAgent.node;
				const spawnListFolders = listFoldersFor(spawningAgent.node);
				const spawnPickNative = nativePickerFor(spawningAgent.node, `Choose working directory on ${spawnNodeName}`);
				return (
					<AgentSpawnDialog
						key={`${spawningAgent.node}:${spawningAgent.place}`}
						nodeName={spawnNodeName}
						defaultCwd={placePath(spawningAgent.place) ?? homeOf(spawningAgent.node)}
						home={homeOf(spawningAgent.node)}
						{...(spawnListFolders ? { listFolders: spawnListFolders } : {})}
						quickRoots={quickRootsFor(spawningAgent.node)}
						{...(spawnPickNative ? { onPickNative: spawnPickNative } : {})}
						providers={modelCatalogs.get(spawningAgent.node) ?? EMPTY_MODEL_PROVIDERS}
						canManageProviders={client?.clientRole(spawningAgent.node) === "admin"}
						onConnectProvider={(providerId) => handleConnectProvider(spawningAgent.node, providerId)}
						onSpawn={async (params) => {
							const { node, place: targetPlace } = spawningAgent;
							const ws = hub.get(node);
							const created = await nodeClient().spawnAgent(node, params);
							ws.knowAgent(created.agentId);
							const tab = agentTab(created.agentId);
							ws.update(targetPlace, (current) => addTab(current, tab), { tabId: tab.id });
							if (ws.active !== targetPlace) ws.setActive(targetPlace);
							setSpawningAgent(null);
							await client?.attachAgent(node, created.agentId).catch(() => {});
							navigate(`/workspace/${encodeURIComponent(node)}/agent:${encodeURIComponent(created.agentId)}`);
						}}
						onCancel={() => setSpawningAgent(null)}
					/>
				);
			})()}
			{closing && (
				<ConfirmDialog
					title={`Close ${closing.name}?`}
					confirmLabel="Close without saving"
					onCancel={() => setClosing(null)}
					onConfirm={() => {
						hub.get(closing.node).update(closing.place, (current) => closeTab(current, closing.tabId));
						setClosing(null);
					}}
				>
					Its edits are not saved on {viewOf(closing.node)?.info.name ?? "the node"}.
				</ConfirmDialog>
			)}
			{deletingAgent && (
				<ConfirmDialog
					title={`Delete ${agentLabel(deletingAgent.agent)}?`}
					confirmLabel="Delete session"
					onCancel={() => setDeletingAgent(null)}
					onConfirm={() => {
						const { node, agent } = deletingAgent;
						setDeletingAgent(null);
						const targetWs = hub.get(node);
						const owner = targetWs.placeOfAgent(agent.agentId);
						const tab = owner ? tabOfAgent(targetWs.layout(owner), agent.agentId) : undefined;
						if (owner && tab) targetWs.update(owner, (current) => closeTab(current, tab.id, { forget: true }));
						void runOptimistic(async () => {
							try {
								// Tombstone rail/sidebar row at 0ms, run owner-first recursive delete on server,
								// then delete local agent + JSONL on origin node (rolling back tombstone + tab on failure).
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
							} catch (error) {
								if (owner && tab) targetWs.update(owner, (current) => addTab(current, tab));
								throw error;
							}
						});
					}}
				>
					This recursively deletes the session and its descendants from Pika first, then removes the local agent and session file on{" "}
					{viewOf(deletingAgent.node)?.info.name ?? "the node"}. <strong className="font-medium text-ink">It cannot be undone.</strong>
				</ConfirmDialog>
			)}
			{cloningCheckout && (() => {
				const cloneNodeName = viewOf(cloningCheckout)?.info.name ?? cloningCheckout;
				const cloneListFolders = listFoldersFor(cloningCheckout);
				const clonePickNative = nativePickerFor(cloningCheckout, `Choose folder on ${cloneNodeName}`);
				return (
					<CloneCheckoutDialog
						key={cloningCheckout}
						nodeName={cloneNodeName}
						home={homeOf(cloningCheckout)}
						{...(cloneListFolders ? { listFolders: cloneListFolders } : {})}
						quickRoots={quickRootsFor(cloningCheckout)}
						{...(clonePickNative ? { onPickNative: clonePickNative } : {})}
						onClone={async (params) => {
							const node = cloningCheckout;
							const added = await nodeClient().cloneCheckout(node, params);
							setCloningCheckout(null);
							const first = worktreeCards(added)[0];
							if (first) openPlace(node, first.place);
						}}
						onCreate={async (params) => {
							const node = cloningCheckout;
							const added = await nodeClient().createCheckout(node, params);
							setCloningCheckout(null);
							const first = worktreeCards(added)[0];
							if (first) openPlace(node, first.place);
						}}
						onCancel={() => setCloningCheckout(null)}
					/>
				);
			})()}
			{addingCheckout && (() => {
				const addNodeName = viewOf(addingCheckout)?.info.name ?? addingCheckout;
				const addListFolders = listFoldersFor(addingCheckout);
				const addPickNative = nativePickerFor(addingCheckout, `Choose a folder on ${addNodeName}`);
				return (
					<AddCheckoutDialog
						key={addingCheckout}
						nodeName={addNodeName}
						home={homeOf(addingCheckout)}
						{...(addListFolders ? { listFolders: addListFolders } : {})}
						quickRoots={quickRootsFor(addingCheckout)}
						{...(addPickNative ? { onPickNative: addPickNative } : {})}
						onSwitchToClone={() => {
							const node = addingCheckout;
							setAddingCheckout(null);
							setCloningCheckout(node);
						}}
						onAdd={async (path) => {
							const node = addingCheckout;
							const added = await nodeClient().addCheckout(node, path);
							setAddingCheckout(null);
							const first = worktreeCards(added)[0];
							if (first) openPlace(node, first.place);
						}}
						onCancel={() => setAddingCheckout(null)}
					/>
				);
			})()}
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
							setCreatingWorktree(null);
							openPlace(node, created);
							// The setup script's terminal, so its progress shows.
							if (result.setupTerminal) ws.reveal(created, result.setupTerminal.terminalId);
						} finally {
							release();
						}
						if (startAgent) newTerminal(node, created, undefined, ["pi"]);
					}}
					onCancel={() => setCreatingWorktree(null)}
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
						setRemovingWorktree(null);
						const branch = result.branch;
						if (branch) {
							const name = sanitize(branch.name);
							setNotice({
								id: Date.now(),
								message: branch.deleted
									? `Removed the worktree and the branch ${name}`
									: `Removed the worktree; kept the branch ${name}: ${sanitize(branch.message ?? "git refused to delete it")}`,
							});
						}
					}}
					onCancel={() => setRemovingWorktree(null)}
				/>
			)}
			{editingSettings && checkoutOf(editingSettings.node, editingSettings.checkoutId) && (
				<CheckoutSettingsDialog
					checkoutName={sanitize(checkoutOf(editingSettings.node, editingSettings.checkoutId)!.name)}
					checkout={checkoutOf(editingSettings.node, editingSettings.checkoutId)!}
					home={homeOf(editingSettings.node)}
					onSave={async (settings) => {
						await nodeClient().updateCheckout(editingSettings.node, editingSettings.checkoutId, { settings });
						setEditingSettings(null);
					}}
					onCancel={() => setEditingSettings(null)}
				/>
			)}
			{repairing && (
				<ConfirmDialog
					title={`Pair ${viewOf(repairing)?.info.name ?? "the node"} again?`}
					confirmLabel="Forget the Key"
					busy={busy}
					onCancel={() => setRepairing(null)}
					onConfirm={() => {
						const node = repairing;
						void run(async () => {
							await client?.forgetPin(node);
							setRepairing(null);
							navigate(`/workspace/${encodeURIComponent(node)}`);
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
						setCreatingWorkspace(false);
						void refreshWorkspaces();
					}}
					onCancel={() => setCreatingWorkspace(false)}
				/>
			)}
			{renamingWorkspace && (
				<RenameWorkspaceDialog
					workspace={renamingWorkspace}
					onRename={async (id, name) => {
						await api.renameWorkspace(id, { name });
						setRenamingWorkspace(null);
						void refreshWorkspaces();
					}}
					onCancel={() => setRenamingWorkspace(null)}
				/>
			)}
			{deletingWorkspace && (
				<DeleteWorkspaceDialog
					workspace={deletingWorkspace}
					onDelete={async (removedId) => {
						await api.deleteWorkspace(removedId);
						workspaceSyncSeqRef.current += 1;
						setDeletingWorkspace(null);
						setAgentWorkspaceOverrides((current) => {
							const next = new Map(current);
							for (const [key, val] of next) {
								if (val === removedId) next.set(key, null);
							}
							return next;
						});
						void refreshWorkspaces();
					}}
					onCancel={() => setDeletingWorkspace(null)}
				/>
			)}
			{clientSettingsOverlay}
			{addNodeOpen && (
				<AddNodeModal
					{...(client?.identitySpki() ? { adminSpki: client.identitySpki()! } : {})}
					{...(client?.identitySpkiBytes() ? { adminSpkiBytes: client.identitySpkiBytes()! } : {})}
					{...(client?.identityFingerprint() ? { adminFingerprint: client.identityFingerprint()! } : {})}
					serverUrl={api.origin || (typeof window !== "undefined" ? window.location.origin : "https://pika.local")}
					onClose={() => setAddNodeOpen(false)}
				/>
			)}
			{notice && <UndoToast key={notice.id} notice={notice} onDone={() => setNotice(null)} />}
			{import.meta.env.DEV ? <DevLatencyHud /> : null}
		</>
	);

	return (
		<AgentStreamProvider value={client}>
		<WorkspaceFrame
			darwinDesktop={darwinDesktop}
			activityRail={activityRail}
			sidebar={sidebar}
			topStrip={domain === "conversations" && sidebarShown ? undefined : topStrip}
			overlays={overlays}
		>
			{domain === "pika" ? (
				<div className="flex min-h-0 flex-1 flex-col" data-workspace-subview={pikaSection === "active" ? "active" : undefined}>
					<PikaArchiveCanvas
						section={pikaSection}
						chatroomsPath="/workspace/chatrooms"
					/>
				</div>
			) : domain === "chatrooms" ? (
				<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-page text-ink" data-workspace-subview="chatrooms">
					<ChatroomsPage baseRoute="/workspace/chatrooms" />
				</div>
			) : domain === "conversations" ? (
				<div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-workspace-subview="conversations">
					<ConversationCanvas
						nodes={snapshot.nodes}
						{...(activeConversation ? { active: activeConversation } : {})}
						{...(activeConversation
							? { thread: activeConversation.node.agentThreads?.get(activeConversation.agent.agentId) }
							: {})}
						providersByNode={modelCatalogs}
						clientRoleOf={(targetNodeId) => client?.clientRole(targetNodeId)}
						onConnectProvider={(providerId, targetNodeId) => {
							const targetNode = targetNodeId ?? activeConversation?.node.info.id ?? ready?.info.id ?? snapshot.nodes[0]?.info.id;
							openClientSettings("models", providerId === "magpie" ? undefined : targetNode);
						}}
						onSpawnConversation={handleSpawnConversation}
						onChangeServiceTier={handleChangeServiceTier}
						onToggleTool={handleToggleConversationTool}
						onUpdateTools={handleUpdateConversationTools}
						resolveCommands={(targetNodeId, agentId) =>
							client?.resolveCommands(targetNodeId, agentId, "conversation") ?? resolveSlashCommands("conversation")
						}
						{...(activeConversation
							? { mutationMeta: activeConversation.node.agentMutationMeta?.get(activeConversation.agent.agentId) }
							: {})}
						onAttach={handleAttachConversation}
						onDetach={handleDetachConversation}
						onLoadMore={async (targetNodeId, agentId, beforeEntryId) => {
							await client?.loadAgentEntries(targetNodeId, agentId, beforeEntryId, 100);
						}}
						onReadEntry={async (targetNodeId, agentId, entryId) => {
							if (!client) return "";
							return client.readAgentEntry(targetNodeId, agentId, entryId);
						}}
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
						onTogglePin={(targetNodeId, agent) => {
							void runOptimistic(() => client!.toggleAgentPin(targetNodeId, agent.agentId));
						}}
						onArchive={(targetNodeId, agent) => {
							void runOptimistic(() => client!.archiveAgent(targetNodeId, agent.agentId, true));
						}}
						onDelete={(targetNodeId, agent) => setDeletingAgent({ node: targetNodeId, agent })}
						storeOwnedOptimistic={Boolean(client)}
					/>
				</div>
			) : (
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
									<span
										className="ml-2 font-mono text-[11px] opacity-80"
										data-error-request-id={actionErrorRequestId ?? ready?.errorRequestId}
									>
										Request ID: {actionErrorRequestId ?? ready?.errorRequestId}
									</span>
								)}
								{actionError && (
									<button
										type="button"
										className={cx(BUTTON.quiet, "ml-2 h-6 px-1.5")}
										onClick={() => {
											setActionError(null);
											setActionErrorRequestId(null);
										}}
									>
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
											pinMode={browserPinMode}
											onPinModeChange={setBrowserPinMode}
											onInspectPin={handleBrowserInspectPin}
											onHandBackAndContinue={handleBrowserHandBackAndContinue}
											onBrowserStateChange={setBrowserLiveState}
											controllerRef={browserControllerRef}
										/>
									) : (
										<WorkspaceEmpty title="No agent session bound">
											Start a thread in the companion panel to attach a live browser viewport.
										</WorkspaceEmpty>
									)
								) : activeDesktopNodeId && layout.majorMode === "desktop" ? (
									<DesktopTab
										key={`${activeDesktopNodeId}:${desktopDisplayId}`}
										node={activeDesktopNodeId}
										nodeName={activeDesktopNodeName}
										{...(client?.channel(activeDesktopNodeId) ? { channel: client.channel(activeDesktopNodeId) } : {})}
										{...(client?.clientRole(activeDesktopNodeId) ? { clientRole: client.clientRole(activeDesktopNodeId) } : {})}
										displayId={desktopDisplayId}
										mintIceServers={mintIceServers}
										hideToolbar
										snapshotMode={desktopSnapshotMode}
										onSnapshotModeChange={setDesktopSnapshotMode}
										onCaptureSnapshot={handleDesktopCaptureSnapshot}
										onHandBackAndContinue={handleDesktopHandBackAndContinue}
										onDesktopStateChange={setDesktopLiveState}
										controllerRef={desktopControllerRef}
									/>
								) : ready && workspace && editors && slots && actions ? (
									<WorkspaceView
										node={ready.info.id}
										nodeName={ready.info.name}
										home={home}
										ws={workspace}
										majorMode={layout.majorMode}
										highlightsOpen={layout.highlightsOpen}
										onCloseHighlights={() => setLayout({ highlightsOpen: false })}
										{...(client?.channel(ready.info.id) ? { channel: client.channel(ready.info.id) } : {})}
										{...(client?.clientRole(ready.info.id) ? { clientRole: client.clientRole(ready.info.id) } : {})}
										checkouts={ready.checkouts ?? []}
										activeWorktreePath={placeRoot}
										{...(readyFiles ? { files: readyFiles } : {})}
										{...(readyListFolders ? { listFolders: readyListFolders } : {})}
										{...(readyDraftPickNative ? { onPickNative: readyDraftPickNative } : {})}
										modelProviders={modelCatalogs.get(ready.info.id) ?? EMPTY_MODEL_PROVIDERS}
										{...(changedFiles ? { changedFiles } : {})}
										{...(changedFileItems ? { changedFileItems } : {})}
										onSelectChangedFile={onSelectChangedFile}
										onSelectChatroom={handleSelectChatroom}
										onChangeServiceTier={(agentId, tier) => handleChangeServiceTier(ready.info.id, agentId, tier)}
										onReviewChanges={() => {
											if (activeSessionKey) saveSessionMajorMode(activeSessionKey, "code");
											setDomain("agents");
											setLayout({ domain: "agents", majorMode: "code", railOpen: true, sidebar: "changes" });
										}}
										onConnectProvider={(providerId) => handleConnectProvider(ready.info.id, providerId)}
										onSubmitDraft={(tabId, params) => submitDraftThread(ready.info.id, place!, tabId, params)}
										onOpenSpawnDialog={() => setSpawningAgent({ node: ready.info.id, place: place! })}
										terminals={new Map(ready.terminals.map((item) => [item.terminalId, item]))}
										agents={agentsMap}
										agentThreads={ready.agentThreads}
										{...(ready.agentMutationMeta ? { agentMutationMeta: ready.agentMutationMeta } : {})}
										learnedCommands={client?.learnedCommands(ready.info.id, "agent") ?? ready.learnedCommands?.agent}
										agentConnected={Boolean(client?.channel(ready.info.id))}
										storeOwnedOptimistic={Boolean(client)}
										supportsAtomicConfig={Boolean(client?.hasCapability(ready.info.id, "agent.atomic_config"))}
										{...(agentActions ? { agentActions } : {})}
										editors={editors}
										editorSnapshot={editorSnapshot}
										editorKeys={editorSnapshot.tabs.map((tab) => tab.key)}
										slots={slots}
										theme={theme}
										diffInline={layout.diffInline}
										onDiffInline={(diffInline) => setLayout({ diffInline })}
										onEditorSelectionChange={setCodeSelection}
										reviewComments={reviewComments}
										onAddReviewComment={(comment) => setReviewComments((prev) => [...prev, comment])}
										onRemoveReviewComment={(id) => setReviewComments((prev) => prev.filter((item) => item.id !== id))}
										onClearReviewComments={() => setReviewComments([])}
										onSendReviewComments={handleSendReviewComments}
										sendingReviewComments={sendingReviewComments}
										onRefreshChanges={() => void changes?.refresh()}
										{...(readyFiles ? { onQuickOpen: () => setQuickOpen(true) } : {})}
										actions={actions}
										onLayout={onLayout}
									/>
								) : client && selected ? (
									<NodeGate client={client} view={selected} fingerprint={snapshot.fingerprint} />
								) : (
									<div className="flex flex-1">
										<WorkspaceEmpty
											title={snapshot.nodes.length ? "Pick a node" : snapshot.status === "open" ? "No nodes yet" : "Connecting…"}
										>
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
									onNewTerminal={newCodeDrawerTerminal}
									onClose={() => setCodeTermOpen(false)}
									onLayout={onLayout}
								/>
							)}
						</div>

						{ready && layout.majorMode !== "agent" && (() => {
							const companionMode: "draft" | "agent" = !companionDraft && boundAgentInfo && agentActions ? "agent" : "draft";
							const companionDraftSurfaceKey = companionDraftKeyByNode[ready.info.id] ?? `companion-draft:${ready.info.id}`;
							const companionSurfaceKey =
								companionMode === "agent" && boundAgentInfo
									? (companionAgentMountKey[`${ready.info.id}:${boundAgentInfo.agentId}`] ??
										`companion:${ready.info.id}:${boundAgentInfo.agentId}`)
									: companionDraftSurfaceKey;
							return (
								<CompanionAgentPane
									open={layout.companionOpen}
									width={companionWidth}
									onWidthChange={setCompanionWidth}
									sessions={companionSessions}
									{...(!companionDraft && resolvedBoundAgentId ? { activeSessionId: resolvedBoundAgentId } : {})}
									onSelectSession={(sessionId) => {
										saveSessionMajorMode(`${ready.info.id}:${sessionId}`, layout.majorMode);
										setCompanionDraft(false);
										setBoundAgentByNode((current) => ({ ...current, [ready.info.id]: sessionId }));
									}}
									{...(canAgent
										? {
												onNewSession: () => {
													setCompanionDraftKeyByNode((prev) => ({
														...prev,
														[ready.info.id]: `companion-draft:${ready.info.id}:${newId("cd-")}`,
													}));
													setCompanionDraft(true);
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
									onCollapse={() => setLayout({ companionOpen: false })}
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
										{...(place ? { onOpenSpawnDialog: () => setSpawningAgent({ node: ready.info.id, place }) } : {})}
										onSubmitDraft={submitCompanionDraft}
										{...(companionMode === "agent" && boundAgentInfo
											? { agent: boundAgentInfo, thread: boundAgentThread }
											: {})}
										highlightsOpen={false}
										availableCommands={
											client
												? client.resolveCommands(
														ready.info.id,
														companionMode === "agent" ? boundAgentInfo?.agentId : undefined,
														"agent",
													)
												: resolveSlashCommands(
														"agent",
														companionMode === "agent" ? boundAgentThread?.availableCommands : undefined,
														ready.learnedCommands?.agent,
													)
										}
										learnedCommands={client?.learnedCommands(ready.info.id, "agent") ?? ready.learnedCommands?.agent}
										{...(companionMode === "agent" &&
										boundAgentInfo &&
										ready.agentMutationMeta?.get(boundAgentInfo.agentId)
											? { mutationMeta: ready.agentMutationMeta.get(boundAgentInfo.agentId) }
											: {})}
										storeOwnedOptimistic={Boolean(client)}
										supportsAtomicConfig={Boolean(client?.hasCapability(ready.info.id, "agent.atomic_config"))}
										surfaceChips={activeSurfaceChips}
										onDismissSurfaceChip={dismissSurfaceChip}
										onConnectProvider={(providerId) => handleConnectProvider(ready.info.id, providerId)}
										{...(agentActions
											? {
													onAttach: agentActions.attach,
													onDetach: agentActions.detach,
													...(agentActions.loadMore ? { onLoadMore: agentActions.loadMore } : {}),
													...(agentActions.readEntry ? { onReadEntry: agentActions.readEntry } : {}),
													onCommand: agentActions.command,
													...(agentActions.prewarm ? { onPrewarm: agentActions.prewarm } : {}),
													onRespond: agentActions.respond,
													onStop: agentActions.stop,
													...(agentActions.stopTask ? { onStopTask: agentActions.stopTask } : {}),
													...(agentActions.archive ? { onArchive: agentActions.archive } : {}),
													...(agentActions.deleteSession ? { onDelete: agentActions.deleteSession } : {}),
												}
											: {})}
										{...(companionMode === "agent" && boundAgentInfo && !isSpeculativeAgentId(boundAgentInfo.agentId)
											? {
													onChangeServiceTier: (tier) =>
														handleChangeServiceTier(ready.info.id, boundAgentInfo.agentId, tier).catch((err) => {
															reportActionError(err);
															throw err;
														}),
												}
											: {})}
										onSelectChatroom={handleSelectChatroom}
										compact
										hideHeader
									/>
								</CompanionAgentPane>
							);
						})()}

						<TerminalLayer
							registry={registry}
							terminals={layerTerminals}
							theme={theme}
							onFocus={onLayerFocus}
							onKill={onLayerKill}
							onOpenFile={onLayerOpen}
							onSeen={onSeen}
							onSetupAction={onSetupAction}
						/>
					</div>
				</section>
			)}
		</WorkspaceFrame>
		</AgentStreamProvider>
	);
}

/** Mode-native Left Sidebar for Code / Writing modes: borderless Changes & Explorer switcher on the recessed shell ground. */
function CodeSidebar({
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
}: {
	sidebar: "files" | "changes";
	onSidebar: (next: "files" | "changes") => void;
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
}) {
	return (
		<>
			<div
				className={cx("flex h-10 shrink-0 items-center gap-1 pr-2", darwinDesktop ? "pl-7" : "pl-2.5")}
				data-rail-header=""
				{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
			>
				<span className="truncate text-[13.5px] font-semibold tracking-[-0.015em] text-ink" data-sidebar-heading="">
					Explorer
				</span>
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
			<div className="shrink-0 px-2 pb-2" role="toolbar" aria-label="Explorer views">
				<div className="grid grid-cols-2 rounded-[4px] border border-[var(--ws-line,var(--color-line))] bg-[var(--ws-subtle,var(--color-soft))] p-0.5 text-[12px]">
					<button
						type="button"
						aria-pressed={sidebar === "files"}
						data-active={sidebar === "files" ? "true" : undefined}
						data-activity="files"
						onClick={() => onSidebar("files")}
						className={cx(
							"flex h-[26px] items-center justify-center rounded-[3px] transition-colors duration-[120ms]",
							sidebar === "files" ? "bg-[var(--ws-pill,var(--color-raised))] font-medium text-ink" : "text-muted hover:text-ink",
						)}
					>
						Files
					</button>
					<button
						type="button"
						aria-pressed={sidebar === "changes"}
						data-active={sidebar === "changes" ? "true" : undefined}
						data-activity="changes"
						onClick={() => onSidebar("changes")}
						className={cx(
							"flex h-[26px] items-center justify-center gap-1.5 rounded-[3px] transition-colors duration-[120ms]",
							sidebar === "changes" ? "bg-[var(--ws-pill,var(--color-raised))] font-medium text-ink" : "text-muted hover:text-ink",
						)}
					>
						<span>Changes</span>
						{changesView.status === "ready" && changesView.count > 0 && (
							<span className="rounded-[3px] bg-accent-soft px-1.5 text-[11px] font-medium text-accent tnum">
								{changesView.count.toLocaleString("en")}
							</span>
						)}
					</button>
				</div>
			</div>
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden border-t border-[var(--ws-line,var(--color-line))] ws-card">
				{ready && editors ? (
					sidebar === "changes" ? (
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
						/>
					)
				) : (
					<p className="px-3 py-4 text-[12px] text-subtle">Connect a node to browse files.</p>
				)}
			</div>
		</>
	);
}

/** Compact `⋯` overflow menu for non-agent workspace views (Draft thread, Shell, File/Diff, Empty). */
function WorkspaceOverflowMenu({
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

const AGENT_STATUS_LABELS: Record<AgentInfo["runState"], string> = {
	idle: "Idle",
	running: "Working",
	waiting_input: "Waiting",
	waiting_approval: "Waiting for approval",
	interrupted: "Interrupted",
	hibernated: "Hibernated",
	queued: "Queued",
};

/** The focused agent's state in the header: its glyph and what it means, in the state's own ink. */
function AgentBadge({ agent, runState }: { agent: AgentInfo; runState: AgentInfo["runState"] }) {
	const mark = agentMark({ ...agent, runState });
	const ink: Partial<Record<PaneMark, string>> = { waiting: "text-yellow", error: "text-red", done: "text-green", working: "text-blue" };
	return (
		<span
			className={cx("inline-flex shrink-0 items-center gap-1 text-[12px] font-medium", ink[mark] ?? "text-muted")}
			data-pane-badge={mark}
			data-agent-header-status={runState}
		>
			<StatusGlyph mark={mark} size={11} />
			{AGENT_STATUS_LABELS[runState]}
		</span>
	);
}

/** The focused pane's state in the header: its glyph and what it means, in the state's own ink. */
function PaneBadge({ terminal }: { terminal: TerminalInfo }) {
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
function NodeGate({ client, view, fingerprint }: { client: NodesClient; view: NodeView; fingerprint?: string }) {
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
			setActionError(error instanceof Error ? error.message : String(error));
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
function PaneDetail({ terminal }: { terminal: TerminalInfo }) {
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

function NodeLinkState({ view, client }: { view: NodeView; client: NodesClient }) {
	const desktop = useDesktop();
	const [localStatus, setLocalStatus] = useState<{
		matchesLocal: boolean;
		running: boolean;
		error?: string;
	} | null>(null);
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
				matchesLocal: prev?.matchesLocal ?? true,
				running: Boolean(res.status?.running ?? res.ok),
				...(res.error ? { error: res.error } : res.status?.startError ? { error: res.status.startError } : {}),
			}));
		} catch (error) {
			setLocalStatus((prev) => ({
				matchesLocal: prev?.matchesLocal ?? true,
				running: false,
				error: error instanceof Error ? error.message : String(error),
			}));
		} finally {
			setStartingLocal(false);
		}
	};

	const link = view.link;
	const id = view.info.id;
	if (!view.info.online) {
		const showLocalControls = Boolean(localStatus?.matchesLocal && desktop.bridge?.localNode?.start);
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
				{showLocalControls && (
					<div className="mt-4 flex items-center gap-3">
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
							<span className="text-[12.5px] text-muted" role="status">
								Local daemon running; waiting for server connection…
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
