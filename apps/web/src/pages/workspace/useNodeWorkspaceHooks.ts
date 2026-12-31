import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { type PikaDesktopBridge, useDesktop } from "../../lib/desktop";
import { whenIdle } from "../../lib/onDemand";
import type { AgentReads } from "../../nodes/agentReads";
import { countedTitle, type PaneAlert, PaneAlerts, paneCounts } from "../../nodes/alerts";
import { type AgentDiffStat, type Change, ChangesSnapshot, ChangesStore, changeMode } from "../../nodes/changes";
import { type ClientSettingsSection, isClientSettingsSection } from "../../nodes/chrome/ClientSettingsView";
import { extractLocalNodeIdentity, type LocalDesktopNodeIdentity } from "../../nodes/chrome/folderPickerWiring";
import { preloadOverlays } from "../../nodes/chrome/OnDemand";
import { agentLabel, isConversationAgent, type NodesClient, type NodesSnapshot, type NodeView } from "../../nodes/client";
import { type AgentModelProviderCatalog, sanitize, type TerminalInfo } from "../../nodes/contract";
import { type EditorSnapshot, type EditorStore, isDirty } from "../../nodes/editor";
import type { EditorStores } from "../../nodes/editor-stores";
import { pruneCodeEditorModels, useChanges, usePageVisible } from "../../nodes/FilePanel";
import { sharedFileListCache } from "../../nodes/file-list-cache";
import { within } from "../../nodes/files";
import { currentKeymap, focusOf, type PageCommands, resolveKey } from "../../nodes/keys";
import { loadLayout, type NodesLayout, saveLayout } from "../../nodes/layout";
import { onScreenChange, SETTLE_MS, threadsOnScreen, windowInFront } from "../../nodes/onScreen";
import type { CompanionSessionOption } from "../../nodes/workspace/CompanionAgentPane";
import type { DesktopSidebarNode } from "../../nodes/workspace/DesktopModeSidebar";
import { agentInboxKey, type UnreadTurn } from "../../nodes/workspace/inbox";
import { activeTab, type Workspace } from "../../nodes/workspace/model";
import { placeOfTerminal, placePath, placeWords, type RailNode } from "../../nodes/workspace/places";
import { computeDiffHunks } from "../../nodes/workspace/reviewComments";
import { agentMark } from "../../nodes/workspace/status";
import { type NodeWorkspaces, OTHER } from "../../nodes/workspace/store";
import { preloadTerminalView } from "../../nodes/workspace/TerminalLayer";
import {
	collectKnownReposFromSnapshot,
	type UseWorkspaceProjectsResult,
	useWorkspaceProjects,
} from "../../nodes/workspace/useWorkspaceProjects";
import { agentAlertUrl, machineWorkspaceUrl } from "./store";

export { collectKnownReposFromSnapshot, type UseWorkspaceProjectsResult, useWorkspaceProjects };

export const EMPTY_NODES_SNAPSHOT: NodesSnapshot = { status: "loading", nodes: [] };
export const EMPTY_EDITORS_SNAPSHOT: EditorSnapshot = { tabs: [] };
export const EMPTY_MODEL_PROVIDERS: readonly AgentModelProviderCatalog[] = [];
export const NO_PLACES: ReadonlyMap<string, unknown> = new Map();
export const noopSubscribe = () => () => {};

const EMPTY_EDITOR_KEYS: ReadonlySet<string> = new Set();

export function useOpenSettingsEvent(onOpen: (section: ClientSettingsSection) => void, enabled = true) {
	useEffect(() => {
		if (!enabled) return;
		const onEvent = (event: Event) => {
			const detail = (event as CustomEvent<{ section?: unknown }>).detail;
			onOpen(isClientSettingsSection(detail?.section) ? detail.section : "general");
		};
		window.addEventListener("pika:open-settings", onEvent);
		return () => window.removeEventListener("pika:open-settings", onEvent);
	}, [enabled, onOpen]);
}

/**
 * Loads the chunks Deck splits off: the terminal view at once, as most places show a terminal and the node's channel
 * takes a few round trips to open anyway; the overlays (dialogs, shortcuts help, quick open) once the browser is idle.
 */
export function usePreloads() {
	useEffect(() => {
		const ignore = () => {};
		preloadTerminalView().catch(ignore);
		return whenIdle(() => void preloadOverlays().catch(ignore));
	}, []);
}

export function useSnapshot(client: NodesClient | null): NodesSnapshot {
	return useSyncExternalStore(client?.subscribe ?? noopSubscribe, client?.getSnapshot ?? (() => EMPTY_NODES_SNAPSHOT));
}

/** The page's pane sizes and v2 shell state: live while dragging, stored when committed. */
export function useLayout(): [NodesLayout, (change: Partial<NodesLayout>, commit?: boolean) => void] {
	const [layout, setLayout] = useState(loadLayout);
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

/** Per-node `agent.models` catalog cache, loaded immediately for the active node and staggered for background nodes. */
export function useNodeModelCatalog(client: NodesClient | null, snapshot: NodesSnapshot, priorityNodeId?: string) {
	const [catalogs, setCatalogs] = useState<ReadonlyMap<string, readonly AgentModelProviderCatalog[]>>(() => new Map());
	const loadedEpoch = useRef(new Map<string, number>());
	const pendingTimers = useRef(new Map<string, { epoch: number; timer: ReturnType<typeof setTimeout> }>());
	const prevClient = useRef<NodesClient | null>(null);
	const latestClient = useRef(client);
	latestClient.current = client;

	const clearPendingTimer = useCallback((nodeId: string) => {
		const pending = pendingTimers.current.get(nodeId);
		if (pending) {
			clearTimeout(pending.timer);
			pendingTimers.current.delete(nodeId);
		}
	}, []);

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
		const timers = pendingTimers.current;
		return () => {
			for (const pending of timers.values()) clearTimeout(pending.timer);
			timers.clear();
		};
	}, []);

	useEffect(() => {
		if (prevClient.current !== client) {
			prevClient.current = client;
			loadedEpoch.current.clear();
			for (const pending of pendingTimers.current.values()) clearTimeout(pending.timer);
			pendingTimers.current.clear();
		}
		if (!client) return;
		let deferredIndex = 0;
		for (const view of snapshot.nodes) {
			const nodeId = view.info.id;
			if (view.link.kind !== "ready" || !client.capabilities(nodeId).has("agent")) {
				if (view.link.kind !== "ready") {
					loadedEpoch.current.delete(nodeId);
					clearPendingTimer(nodeId);
				}
				continue;
			}
			if (loadedEpoch.current.get(nodeId) === view.epoch) continue;

			const isPriority = !priorityNodeId || nodeId === priorityNodeId || snapshot.nodes.length <= 1;
			if (isPriority) {
				clearPendingTimer(nodeId);
				loadedEpoch.current.set(nodeId, view.epoch);
				void refreshModels(nodeId);
				continue;
			}

			const existingPending = pendingTimers.current.get(nodeId);
			if (existingPending && existingPending.epoch === view.epoch) continue;
			clearPendingTimer(nodeId);
			deferredIndex += 1;
			const delayMs = Math.min(deferredIndex * 150, 900);
			const epoch = view.epoch;
			const timer = setTimeout(() => {
				const cur = pendingTimers.current.get(nodeId);
				if (!cur || cur.epoch !== epoch) return;
				pendingTimers.current.delete(nodeId);
				loadedEpoch.current.set(nodeId, epoch);
				void refreshModels(nodeId);
			}, delayMs);
			pendingTimers.current.set(nodeId, { epoch, timer });
		}
	}, [client, snapshot, priorityNodeId, refreshModels, clearPendingTimer]);

	return { catalogs, refreshModels };
}

/** The editor stores of the app (`EditorStores`), for this page. They stay when it goes; Monaco's models do not. */
export function useEditors(
	stores: EditorStores,
	client: NodesClient | null,
): { editorFor: (node: string) => EditorStore; peekEditor: (node: string) => EditorStore | undefined } {
	const editorFor = useCallback((node: string) => stores.for(node, client), [stores, client]);
	useEffect(
		() => () => {
			for (const [node] of stores.entries()) pruneCodeEditorModels(node, EMPTY_EDITOR_KEYS);
		},
		[stores],
	);
	return { editorFor, peekEditor: stores.peek };
}

/**
 * The page's shortcuts (`nodes/keys.ts`): one listener on the window, ahead of the terminal and Monaco, that runs the
 * action a key resolves to with focus where it is. Nothing runs while a dialog is open (except `mode.switcher`, which
 * toggles its own Arc Fan overlay closed cleanly).
 */
export function useKeyDispatch(commands: MutableRefObject<PageCommands>) {
	useEffect(() => {
		const run = (event: KeyboardEvent) => {
			// 229: Safari ends a composition before its last keydown, which then reports `isComposing: false`.
			if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
			const action = resolveKey(currentKeymap(), event, focusOf(event.target));
			if (document.querySelector("[aria-modal='true']")) {
				if (action !== "mode.switcher" || !document.querySelector("[data-mode-arc-overlay]")) return;
			}
			if (document.querySelector("[data-client-settings]")) {
				if (document.querySelector("[data-keys-recording]")) return;
				// Settings covers the workspace, but the Command Palette must still open from it:
				// its destination jumps close Settings (see `CommandPalette` items in Workspace.tsx).
				if (action !== "settings" && action !== "commandPalette") return;
			}
			const command = action && commands.current[action];
			if (!command || command() === false) return;
			event.preventDefault();
			event.stopPropagation();
		};
		// A document's canvas sees its keys first (Cmd+K makes a link there); the app's shortcuts take what it leaves.
		const inDocument = (event: KeyboardEvent) => event.target instanceof Element && event.target.closest("[data-document-canvas]") !== null;
		const onCapture = (event: KeyboardEvent) => {
			if (!inDocument(event)) run(event);
		};
		const onBubble = (event: KeyboardEvent) => {
			if (inDocument(event)) run(event);
		};
		window.addEventListener("keydown", onCapture, true);
		window.addEventListener("keydown", onBubble);
		return () => {
			window.removeEventListener("keydown", onCapture, true);
			window.removeEventListener("keydown", onBubble);
		};
	}, [commands]);
}

export const shown = (element: Element | null | undefined): element is HTMLElement =>
	element instanceof HTMLElement && element.getClientRects().length > 0;

/** Where one types in a file: Monaco, or the document editor. */
export const EDITOR_FIELDS = ".monaco-editor textarea, .doc-prose";

/** Focuses the first element `selectors` names that is on screen; false when none is. */
export function focusFirst(...selectors: string[]): boolean {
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
export function focusWhenShown(find: () => Element | null | undefined, fallback?: () => Element | null | undefined): () => void {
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

export const byData = (attribute: string, value: string): HTMLElement | undefined =>
	[...document.querySelectorAll<HTMLElement>(`[${attribute}]`)].find((element) => element.getAttribute(attribute) === value);

export const FOCUS_FILES = [
	"[data-file-panel] [data-changes] [aria-current='true']",
	"[data-file-panel] [data-changes] button[data-change]:not(:disabled)",
	"[data-file-panel] [data-file-tree] [aria-selected='true']",
	"[data-file-panel] [data-file-tree] [role='treeitem']",
	"[data-file-panel] [data-changes] button",
	// Nothing listed (not a repository, an empty folder): the panel's switch.
	"[data-file-panel] [data-activity][aria-pressed='true']",
];

export type NotificationPermissionState = NotificationPermission | "unsupported";

/** The page's notification permission; asked for only from `request`, which a click calls. */
export function useNotificationPermission(): [NotificationPermissionState, () => void] {
	const supported = typeof Notification !== "undefined";
	const [permission, setPermission] = useState<NotificationPermissionState>(supported ? Notification.permission : "unsupported");
	const request = useCallback(() => {
		if (supported) void Notification.requestPermission().then(setPermission);
	}, [supported]);
	return [permission, request];
}

const alertKey = (alert: PaneAlert): string =>
	alert.agentId === undefined ? `restart:${alert.node}:${alert.restart}` : `agent:${alert.node}:${alert.agentId}`;

/** Where a press on a browser notification leads. */
const alertUrl = (alert: PaneAlert): string =>
	alert.agentId === undefined ? machineWorkspaceUrl(alert.node) : agentAlertUrl(alert.node, alert.agentId);

/**
 * Browser notifications for managed agents that start waiting, finish, or were cut off by a restart while their thread is
 * not on screen (`onScreen.ts`); a click brings the page forward on that agent, or on the machine when the alert is for
 * many. Coming to the thread closes its notification. The tab's title counts waiting agents on every node.
 */
export function usePaneAlerts(
	snapshot: NodesSnapshot,
	open: (url: string) => void,
	working: number,
	reads: AgentReads,
	unread: ReadonlyMap<string, UnreadTurn>,
) {
	const finished = useRef(new Map<string, string>());
	const { bridge } = useDesktop();
	const alerts = useRef(new PaneAlerts());
	const notifications = useRef(new Map<string, Notification>());
	const held = useRef(new Set<() => void>());
	const baseTitle = useRef(document.title);
	const openRef = useRef(open);
	openRef.current = open;

	const close = useCallback((id: string) => {
		notifications.current.get(id)?.close();
		notifications.current.delete(id);
		finished.current.delete(id);
	}, []);
	const closeSeen = useCallback(() => {
		for (const [key, { node, agentId }] of threadsOnScreen()) if (!reads.getSnapshot().has(key)) close(`agent:${node}:${agentId}`);
	}, [close, reads]);
	useEffect(() => (bridge ? undefined : onScreenChange(closeSeen)), [bridge, closeSeen]);

	const show = useCallback((alert: PaneAlert) => {
		const id = alertKey(alert);
		if ((alert.kind === "done" || alert.kind === "failed") && alert.agentId !== undefined)
			finished.current.set(id, agentInboxKey(alert.node, alert.agentId));
		else finished.current.delete(id);
		if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
		let notification: Notification;
		try {
			notification = new Notification(alert.title, { body: alert.body, tag: `pika-node:${id}` });
		} catch (error) {
			console.warn("pika: a notification could not be shown", error);
			return;
		}
		notifications.current.get(id)?.close();
		notifications.current.set(id, notification);
		notification.onclick = () => {
			window.focus();
			openRef.current(alertUrl(alert));
			notification.close();
		};
		notification.onclose = () => {
			if (notifications.current.get(id) === notification) notifications.current.delete(id);
		};
	}, []);

	useEffect(() => {
		if (bridge) return;
		const canAlert = typeof Notification !== "undefined" && Notification.permission === "granted";
		// The store has observed this snapshot even when React has not yet
		// committed the corresponding sidebar update.
		const current = reads.getSnapshot();
		const fired = alerts.current.update(snapshot.nodes, { shown: threadsOnScreen(), canAlert }, current, reads.isLoaded());
		for (const [id, key] of finished.current) if (!current.has(key)) close(id);
		closeSeen();
		if (!fired.length) return;
		if (!windowInFront()) return fired.forEach(show);
		// In the window in front the thread may be on its way to the screen: then it needs no alert. The next snapshot
		// does not tell of the event again, so only the end of the page cuts the wait short.
		const settled = () => {
			clearTimeout(timer);
			held.current.delete(settled);
			const shown = threadsOnScreen();
			for (const alert of fired) if (alert.agentId === undefined || !shown.has(agentInboxKey(alert.node, alert.agentId))) show(alert);
		};
		const timer = setTimeout(settled, SETTLE_MS);
		held.current.add(settled);
	}, [snapshot, bridge, reads, unread, close, closeSeen, show]);

	useEffect(() => {
		document.title = countedTitle(baseTitle.current, paneCounts(snapshot.nodes), working);
	}, [snapshot, working]);

	useEffect(() => {
		const open = notifications.current;
		const base = baseTitle.current;
		const waiting = held.current;
		return () => {
			for (const settled of [...waiting]) settled();
			document.title = base;
			for (const notification of open.values()) notification.close();
			open.clear();
		};
	}, []);
}

/**
 * The place a node shows: the one picked last while it is still listed, else the newest terminal's, else the first
 * worktree's, else "Other".
 */
export function shownPlace(ws: NodeWorkspaces, view: NodeView, rail: RailNode | undefined): string {
	if (ws.active && (ws.active === OTHER || !rail || rail.places.has(ws.active))) return ws.active;
	const first = view.terminals[0];
	if (first) return ws.placeOf(first.terminalId) ?? placeOfTerminal(rail?.places ?? NO_PLACES, first);
	return rail?.places.keys().next().value ?? OTHER;
}

/** The files whose tabs are in front where a node shows its tabs: they open when it connects. Without a chosen place, those of every one. */
export function filesInFront(ws: NodeWorkspaces): string[] {
	const layouts = ws.active ? [ws.layout(ws.active)] : [...ws.getSnapshot().layouts.values()];
	return layouts.flatMap((layout) =>
		Object.keys(layout.groups).flatMap((group) => {
			const tab = activeTab(layout, group);
			return tab?.kind === "file" ? [tab.path] : [];
		}),
	);
}

/** The pane that has focus in a workspace: the focused group's terminal tab's focused pane. */
export function focusedTerminal(ws: Workspace | undefined): string | undefined {
	const tab = ws && activeTab(ws);
	return tab?.kind === "terminal" ? tab.focused : undefined;
}

/** The managed RPC agent that has focus in a workspace, if the active tab is an agent tab. */
export function focusedAgent(ws: Workspace | undefined): string | undefined {
	const tab = ws && activeTab(ws);
	return tab?.kind === "agent" ? tab.agentId : undefined;
}

/** Reads local desktop daemon status (`lingerWarning` and local node identity) when running inside Electron. */
export function useLocalNodeStatus(desktopBridge: PikaDesktopBridge | undefined) {
	const [lingerWarning, setLingerWarning] = useState(false);
	const [localNodeIdentity, setLocalNodeIdentity] = useState<LocalDesktopNodeIdentity | undefined>(undefined);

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

	return { lingerWarning, localNodeIdentity };
}

/** Line totals per changed path when every required diff is open, else only the changed-file count from git.status. */
export interface DerivedDiffStats {
	worktree?: AgentDiffStat;
	byPath: ReadonlyMap<string, { insertions: number; deletions: number }>;
}

export function deriveDiffStats(changesView: ChangesSnapshot, tabs: EditorSnapshot["tabs"]): DerivedDiffStats {
	const byPath = new Map<string, { insertions: number; deletions: number }>();
	if (changesView.status !== "ready" || changesView.count <= 0) return { byPath };
	const readyDiffs = tabs.filter(
		(tab): tab is Extract<EditorSnapshot["tabs"][number], { kind: "diff" }> =>
			tab.kind === "diff" && tab.status === "ready" && !tab.blocked,
	);
	const pending = new Map<string, { insertions: number; deletions: number; complete: boolean }>();
	const seenModes = new Set<string>();
	let added = 0;
	let removed = 0;
	let requiredModes = 0;
	let complete = true;
	for (const group of ["conflicts", "unstaged", "staged", "untracked"] as const) {
		for (const change of changesView.groups[group]) {
			let entry = pending.get(change.path);
			if (!entry) {
				entry = { insertions: 0, deletions: 0, complete: true };
				pending.set(change.path, entry);
			}
			const mode = changeMode(change);
			const key = `${change.path}\0${mode ?? "conflict"}`;
			if (seenModes.has(key)) continue;
			seenModes.add(key);
			if (!mode) {
				entry.complete = false;
				complete = false;
				continue;
			}
			requiredModes += 1;
			const tab = readyDiffs.find((candidate) => candidate.path === change.path && candidate.mode === mode);
			if (!tab) {
				entry.complete = false;
				complete = false;
				continue;
			}
			let insertions = 0;
			let deletions = 0;
			for (const hunk of computeDiffHunks(tab.original, tab.modified)) {
				insertions += hunk.newCount;
				deletions += hunk.oldCount;
			}
			entry.insertions += insertions;
			entry.deletions += deletions;
			added += insertions;
			removed += deletions;
		}
	}
	for (const [path, entry] of pending) {
		if (entry.complete && (entry.insertions > 0 || entry.deletions > 0)) {
			byPath.set(path, { insertions: entry.insertions, deletions: entry.deletions });
		}
	}
	if (complete && requiredModes > 0) return { worktree: { added, removed, files: changesView.count }, byPath };
	return { worktree: { files: changesView.count }, byPath };
}

/** Tracks git changes for the active place root and derives flattened change lists for inspector & sidebars. */
export function usePlaceChanges({
	readyFiles,
	editors,
	root,
	domain,
	layout,
	editorSnapshot,
	resolvedBoundAgentId,
	boundAgentRunning = false,
}: {
	readyFiles: ReturnType<NodesClient["files"]> | undefined;
	editors: EditorStore | undefined;
	root: string;
	domain: string;
	layout: NodesLayout;
	editorSnapshot: EditorSnapshot;
	resolvedBoundAgentId: string | undefined;
	boundAgentRunning?: boolean;
}) {
	const [changesState, setChangesState] = useState<{
		store: ChangesStore;
		files: NonNullable<ReturnType<NodesClient["files"]>>;
		editors: EditorStore;
		root: string;
	}>();
	useEffect(() => {
		if (!readyFiles || !editors) {
			setChangesState(undefined);
			return;
		}
		const store = new ChangesStore(readyFiles, root, { onChanged: (paths) => editors.refreshDiffs(paths) });
		setChangesState({ store, files: readyFiles, editors, root });
		return () => {
			store.dispose();
		};
	}, [readyFiles, editors, root]);
	const changes =
		changesState && changesState.files === readyFiles && changesState.editors === editors && changesState.root === root
			? changesState.store
			: undefined;
	const changesView = useChanges(changes);
	const visible = usePageVisible();
	const diffOpen = editorSnapshot.tabs.some((tab) => tab.kind === "diff");
	const codeSidebarChanges =
		domain === "agents" &&
		(layout.majorMode === "code" || layout.majorMode === "writing") &&
		layout.railOpen &&
		layout.sidebar === "changes";
	const inspectorOpen = domain === "agents" && layout.majorMode === "agent" && layout.highlightsOpen;
	const pollingActive = visible && (codeSidebarChanges || diffOpen || inspectorOpen);
	useEffect(() => changes?.setActive(pollingActive), [changes, pollingActive]);

	// When not actively polling in Agent mode, run a single one-shot refresh on place open (for ModeArcSwitcher
	// activity dots) and then refresh strictly on demand when an FS-mutating tool completes or the agent settles
	// — zero 3s background polling while Changes sidebar, Diff tabs, and Session Inspector are closed.
	useEffect(() => {
		if (!changes || !readyFiles || !visible || pollingActive || !resolvedBoundAgentId) return;
		if (changes.getSnapshot().status === "loading") {
			void changes.refresh();
		}
		return sharedFileListCache.onStale(readyFiles, (mutatedRoot) => {
			if (!mutatedRoot || within(mutatedRoot, root) || within(root, mutatedRoot)) {
				void changes.refresh();
			}
		});
	}, [changes, pollingActive, readyFiles, resolvedBoundAgentId, root, visible]);

	const prevBoundRunningRef = useRef(boundAgentRunning);
	useEffect(() => {
		const wasRunning = prevBoundRunningRef.current;
		prevBoundRunningRef.current = boundAgentRunning;
		if (wasRunning && !boundAgentRunning && changes && visible && !pollingActive && resolvedBoundAgentId) {
			void changes.refresh();
		}
	}, [boundAgentRunning, changes, pollingActive, resolvedBoundAgentId, visible]);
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
	const derivedDiff = useMemo(() => deriveDiffStats(changesView, editorSnapshot.tabs), [changesView, editorSnapshot.tabs]);
	const changedFileItems = useMemo(
		() =>
			allChanges.length > 0
				? allChanges.map((change) => {
						const line = derivedDiff.byPath.get(change.path);
						return line ? { path: change.path, insertions: line.insertions, deletions: line.deletions } : { path: change.path };
					})
				: undefined,
		[allChanges, derivedDiff],
	);
	return {
		changes,
		changesView,
		changedFiles,
		allChanges,
		changedFileItems,
		worktreeDiffStat: derivedDiff.worktree,
		worktreeTop: changesView.status === "ready" ? changesView.top : undefined,
	};
}

/** Builds ordered companion agent options for the Code / Browser / Desktop companion pane switcher. */
export function buildCompanionSessions(
	ready: NodeView | undefined,
	place: string | undefined,
	placeFor: (node: string, item: Pick<TerminalInfo, "checkoutId" | "worktreePath">) => string,
	whereOf: (node: string, targetPlace: string) => string | undefined,
): CompanionSessionOption[] {
	if (!ready) return [];
	const live = (ready.agents ?? []).filter((agent) => !agent.archived && !isConversationAgent(agent));
	const ordered = [...live].sort((a, b) => {
		const aHere = place && placeFor(ready.info.id, a) === place ? 0 : 1;
		const bHere = place && placeFor(ready.info.id, b) === place ? 0 : 1;
		return aHere - bHere;
	});
	const readyHome = ready.link.kind === "ready" ? ready.link.welcome?.home : undefined;
	return ordered.map((agent) => {
		const agentPlace = placeFor(ready.info.id, agent);
		const detail = whereOf(ready.info.id, agentPlace);
		const thread = ready.agentThreads?.get(agent.agentId);
		return {
			id: agent.agentId,
			label: agentLabel(agent, readyHome),
			...(detail ? { detail } : {}),
			mark: agentMark({ ...agent, runState: thread?.runState ?? agent.runState }),
		};
	});
}

/** Builds Desktop mode node selector items with WebRTC capability flags. */
export function buildDesktopSidebarNodes(snapshot: NodesSnapshot, client: NodesClient | null): DesktopSidebarNode[] {
	return snapshot.nodes.map((view) => ({
		id: view.info.id,
		name: view.info.name,
		online: view.info.online,
		rtcCapable: Boolean(client?.capabilities(view.info.id).has("rtc")),
	}));
}

/** Computes the human-readable current worktree / place label shown in the top bar switcher. */
export function resolvePlaceHeaderLabel(
	place: string | undefined,
	rail: RailNode | undefined,
): {
	currentPlacePath: string | undefined;
	currentPlaceLabel: string;
} {
	const currentPlaceInfo = place ? rail?.places.get(place) : undefined;
	const currentPlacePath = place ? placePath(place) : undefined;
	const currentPlaceLabel =
		placeWords(currentPlaceInfo) ??
		(place === OTHER ? "Other" : currentPlacePath ? sanitize(currentPlacePath.slice(currentPlacePath.lastIndexOf("/") + 1)) : "Other");
	return { currentPlacePath, currentPlaceLabel };
}
