import { type Dispatch, type MutableRefObject, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NavigateFunction } from "react-router";
import type { Change } from "../../nodes/changes";
import { changeMode } from "../../nodes/changes";
import type { NodesClient, NodesSnapshot, NodeView } from "../../nodes/client";
import { type AgentInfo, type Checkout, type NodeEvent, sanitize, type TerminalInfo } from "../../nodes/contract";
import { type EditorStore, isDirty } from "../../nodes/editor";
import { pruneCodeEditorModels } from "../../nodes/FilePanel";
import {
	ClosedPanes,
	closePane,
	keepsPaneOnExit,
	type PaneHost,
	paneEvent,
	rerunPane,
	shellPane,
	splitPane,
} from "../../nodes/panes/actions";
import type { OpenAgentDraftOptions, RailOps } from "../../nodes/workspace/AgentRail";
import { agentsForCheckoutRemoval, type ProjectGroupItem } from "../../nodes/workspace/agent-grouping";
import { agentIdOfKey, agentInboxKey, splitKey } from "../../nodes/workspace/inbox";
import type { MajorMode } from "../../nodes/workspace/majorMode";
import {
	type AgentTab,
	activate,
	activeTab,
	addTab,
	closeOthers,
	closeTab,
	type DiffTab as DiffTabSpec,
	diffTab,
	type FileTab as FileTabSpec,
	fileTab,
	focusGroup,
	focusPane,
	groupOf,
	type LspTargetTabSpec,
	moveTab,
	promote,
	setPanes,
	setPinned,
	setSplitRatio,
	splitTab,
	tabOfAgent,
	tabOfTerminal,
	tabTerminals,
	terminalTab,
} from "../../nodes/workspace/model";
import { paneLeaves } from "../../nodes/workspace/panes";
import { placeOfTerminal, placePath, type RailNode, type RailProject, splitPlace } from "../../nodes/workspace/places";
import type { SetupAction } from "../../nodes/workspace/SetupFooter";
import type { SlotRegistry } from "../../nodes/workspace/slots";
import { OTHER, type WorkspaceHub } from "../../nodes/workspace/store";
import { type LayerTerminal, layerKey, MAX_BACKGROUND_LAYER_TERMINALS, selectLayerTerminals } from "../../nodes/workspace/TerminalLayer";
import type { WorkspaceActions } from "../../nodes/workspace/WorkspaceView";
import type { WorkspaceProjects } from "../../nodes/workspace-projects";
import { errorMessage, isAgentActiveForRemoval, type RemovingProjectTarget, type WorkspaceShellStore, workspaceUrl } from "./store";
import type { LatestWorkspaceRefs } from "./useAgentWorkspaceActions";
import { byData, EDITOR_FIELDS, focusWhenShown, shown } from "./useNodeWorkspaceHooks";

export function useTerminalPaneActions(params: {
	client: NodesClient | null;
	hub: WorkspaceHub;
	hubVersion: number;
	snapshot: NodesSnapshot;
	shell: WorkspaceShellStore;
	navigate: NavigateFunction;
	latest: MutableRefObject<LatestWorkspaceRefs>;
	revealed: MutableRefObject<string | undefined>;
	railNodes: ReadonlyMap<string, RailNode>;
	nodeId: string | undefined;
	routeTerminal: string | undefined;
	selected: NodeView | undefined;
	ready: NodeView | undefined;
	ws: ReturnType<WorkspaceHub["get"]> | undefined;
	place: string | undefined;
	slots: ReturnType<SlotRegistry["forNode"]> | undefined;
	editors: EditorStore | undefined;
	editorFor: (node: string) => EditorStore;
	peekEditor?: (node: string) => EditorStore | undefined;
	majorMode: MajorMode;
	codeTermOpen: boolean;
	codeDrawerTerminal: TerminalInfo | undefined;
	presentation: WorkspaceProjects;
	viewOf: (node: string) => NodeView | undefined;
	terminalOf: (node: string, terminalId: string) => TerminalInfo | undefined;
	placeFor: (node: string, item: Pick<TerminalInfo, "checkoutId" | "worktreePath">) => string;
	placeShown: (node: string) => string;
	newTerminal: (node: string, place: string, groupId?: string, argv?: string[]) => void;
	openPlace: (node: string, next: string) => void;
	openDraftThread: (node: string, where?: string, options?: OpenAgentDraftOptions) => void;
	openBrowserTab: (node: string, agentId: string) => void;
	openDesktopTab: (node: string) => void;
	openCodeSidebar: (sidebar: "files" | "search" | "changes", saveMode?: boolean) => void;
	archiveAgent: (node: string, agentId: string, archived: boolean) => Promise<void>;
	cancelSpawningTab: (node: string, agentId: string) => void;
	setPicked: Dispatch<SetStateAction<{ key: string; root: string } | undefined>>;
	pushBrowserConsoleError: (rawMessage: string, source?: string, line?: number) => void;
	nodeClient: () => NodesClient;
}) {
	const {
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
		majorMode,
		codeTermOpen,
		codeDrawerTerminal,
		presentation,
		viewOf,
		terminalOf,
		placeFor,
		placeShown,
		newTerminal,
		openPlace,
		openDraftThread,
		openBrowserTab,
		openDesktopTab,
		openCodeSidebar,
		archiveAgent,
		cancelSpawningTab,
		setPicked,
		pushBrowserConsoleError,
		nodeClient,
	} = params;

	/** Shows a pane: its place, its tab, and focus in it; the address follows. */
	const showPane = useCallback(
		(node: string, terminalId: string, explicitPlace?: string) => {
			const terminal = terminalOf(node, terminalId);
			if (!terminal) return;
			shell.setMachineOverviewNodeId(null);
			hub.get(node).reveal(explicitPlace ?? hub.get(node).placeOf(terminalId) ?? placeFor(node, terminal), terminalId);
			revealed.current = `${node}\n${terminalId}`;
			navigate(workspaceUrl(node, encodeURIComponent(terminalId)));
		},
		[hub, navigate, placeFor, revealed, shell, terminalOf],
	);

	/** Archived chats that an alert opened: their tab stays, though an archived chat has none else. */
	const keptArchived = useRef(new Set<string>());
	const keepArchived = useCallback((node: string, agentId: string) => void keptArchived.current.add(agentInboxKey(node, agentId)), []);

	// A pane or RPC agent named in the address (a link, a notification, a reload) shows once the node lists it.
	// Naming a target in the address exits any machine overview so the target is never hidden behind it.
	useEffect(() => {
		if (!nodeId || !routeTerminal || !railNodes.has(nodeId)) return;
		shell.setMachineOverviewNodeId(null);
		const key = `${nodeId}\n${routeTerminal}`;
		if (revealed.current === key) return;
		if (routeTerminal.startsWith("agent:")) {
			const routeAgentId = routeTerminal.slice("agent:".length);
			if (!selected?.agentsListed) return;
			const agent = selected.agents?.find((item) => item.agentId === routeAgentId);
			if (!agent) return;
			revealed.current = key;
			const nodeWs = hub.get(nodeId);
			nodeWs.revealAgent(nodeWs.placeOfAgent(routeAgentId) ?? placeFor(nodeId, agent), routeAgentId);
			return;
		}
		if (!selected?.listed) return;
		const terminal = selected.terminals.find((item) => item.terminalId === routeTerminal);
		if (!terminal) return;
		revealed.current = key;
		const nodeWs = hub.get(nodeId);
		nodeWs.reveal(nodeWs.placeOf(routeTerminal) ?? placeFor(nodeId, terminal), routeTerminal);
	}, [nodeId, routeTerminal, selected, railNodes, hub, placeFor, revealed, shell]);

	// Each listed node's terminals and RPC agents in its workspaces: gone ones leave, new ones get a tab in their place.
	useEffect(() => {
		for (const view of snapshot.nodes) {
			const rail = railNodes.get(view.info.id);
			if (view.link.kind !== "ready" || !rail) continue;
			const nodeWs = hub.get(view.info.id);
			nodeWs.reconcile(
				view.terminals.map((terminal) => ({
					terminalId: terminal.terminalId,
					place: nodeWs.placeOf(terminal.terminalId) ?? placeOfTerminal(rail.places, terminal),
					exited: Boolean(terminal.exited),
					keepExited: keepsPaneOnExit(terminal),
				})),
				view.listed,
			);
			nodeWs.reconcileAgents(
				(view.agents ?? [])
					.filter((agent) => !agent.archived || keptArchived.current.has(agentInboxKey(view.info.id, agent.agentId)))
					.map((agent) => ({
						agentId: agent.agentId,
						place: nodeWs.placeOfAgent(agent.agentId) ?? placeOfTerminal(rail.places, agent),
						exited: agent.runState === "hibernated" || Boolean(agent.exited),
						spawning: client?.isSpawningAgent(view.info.id, agent.agentId) ?? false,
					})),
				Boolean(view.agentsListed),
				{ truncated: Boolean(view.agentsTruncated) },
			);
		}
	}, [client, snapshot, railNodes, hub]);

	// Lazy-open persisted file and diff tabs only for the active (node, place) on activation; close removed tabs and LRU-dehydrate clean background tabs.
	useEffect(() => {
		if (!client) return;
		const activeNodeId = ready?.info.id;
		for (const view of snapshot.nodes) {
			const node = view.info.id;
			const files = client.files(node);
			if (!files) continue;
			const nodeWs = hub.get(node);
			const allOpen = new Map<string, FileTabSpec | DiffTabSpec | LspTargetTabSpec>();
			for (const layoutOf of nodeWs.getSnapshot().layouts.values()) {
				for (const tab of Object.values(layoutOf.tabs)) {
					if (tab.kind === "file" || tab.kind === "diff" || tab.kind === "lsp-target") allOpen.set(tab.id, tab);
				}
			}
			const visibleHere = new Map<string, FileTabSpec | DiffTabSpec | LspTargetTabSpec>();
			if (node === activeNodeId && place !== undefined) {
				const activeLayout = nodeWs.layout(place);
				for (const group of Object.values(activeLayout.groups)) {
					const active = activeTab(activeLayout, group.id);
					if (active && (active.kind === "file" || active.kind === "diff" || active.kind === "lsp-target")) {
						visibleHere.set(active.id, active);
					}
				}
			}

			const store = visibleHere.size > 0 ? editorFor(node) : peekEditor ? peekEditor(node) : allOpen.size > 0 ? editorFor(node) : undefined;
			if (!store) continue;
			store.setFiles(files);
			store.setWorkspaceKeys(new Set(allOpen.keys()));
			store.setPinnedKeys(new Set(visibleHere.keys()));

			for (const [key, tab] of visibleHere) {
				if (store.tab(key)) {
					store.touch(key);
					continue;
				}
				if (tab.kind === "diff") {
					void store.openDiff(tab.path, tab.mode, tab.from);
					continue;
				}
				if (tab.kind === "lsp-target") {
					void store.openLspTarget(client.lsp(node), tab.path, {
						targetLine: tab.targetLine,
						...(tab.column !== undefined ? { column: tab.column } : {}),
						...(tab.startLine !== undefined ? { startLine: tab.startLine } : {}),
						...(tab.generationId ? { generationId: tab.generationId } : {}),
					});
					continue;
				}
				void store.open(tab.path).then(() => {
					if (!nodeWs.restoredFiles().has(key)) return;
					const body = store.tab(key);
					if (body?.kind === "file" && (body.body.kind === "missing" || body.body.kind === "failed")) nodeWs.failedToOpen(key);
					else nodeWs.opened(key);
				});
			}
			for (const tab of store.getSnapshot().tabs) if (!allOpen.has(tab.key) && !store.isHeld(tab.key)) store.close(tab.key);
			pruneCodeEditorModels(node, new Set(store.getSnapshot().tabs.map((tab) => tab.key)));
		}
	}, [client, snapshot, hub, hubVersion, editorFor, peekEditor, ready?.info.id, place]);

	// Focus asked for by the workspace (a revealed pane, a new terminal, a draft thread, a file opened from the explorer).
	const focus = ws?.getSnapshot().focus;
	useEffect(() => {
		if (!focus || !ready || focus.place !== place) return;
		const node = ready.info.id;
		if (focus.terminalId) {
			const id = focus.terminalId;
			return focusWhenShown(() => byData("data-layer-terminal", layerKey(node, id))?.querySelector("[data-terminal-host] textarea"));
		}
		return focusWhenShown(
			() =>
				byData("data-tab-body", focus.tabId)?.querySelector("[data-composer-textarea]") ??
				[...(byData("data-tab-body", focus.tabId)?.querySelectorAll(EDITOR_FIELDS) ?? [])].filter(shown).at(-1),
			// Never away from somebody who is in the tab already.
			() =>
				byData("data-tab-body", focus.tabId)?.contains(document.activeElement)
					? undefined
					: byData("data-tab-id", focus.tabId)?.querySelector("[role='tab']"),
		);
		// Each request once, by its serial.
	}, [focus?.serial]);

	const openEditor = useCallback(
		(
			node: string,
			tab: FileTabSpec | DiffTabSpec | LspTargetTabSpec,
			options: { source?: string; sourceGroupId?: string; focus?: boolean; at?: { line: number; column?: number } } = {},
		): string => {
			shell.setMachineOverviewNodeId(null);
			const nodeWs = hub.get(node);
			const targetPlace = (options.source && nodeWs.placeOf(options.source)) || placeShown(node);
			const layoutOf = nodeWs.layout(targetPlace);
			const sourceTab = options.source ? tabOfTerminal(layoutOf, options.source) : undefined;
			const sourceGroupId = options.sourceGroupId ?? (sourceTab ? groupOf(layoutOf, sourceTab.id)?.id : undefined);
			nodeWs.openEditor(targetPlace, tab, { ...(sourceGroupId ? { sourceGroupId } : {}), ...(options.focus ? { focus: true } : {}) });
			const store = editorFor(node);
			store.setFiles(client?.files(node));
			if (tab.kind === "file") void store.open(tab.path, options.at);
			else if (tab.kind === "diff") void store.openDiff(tab.path, tab.mode, tab.from);
			else {
				void store.openLspTarget(client?.lsp(node), tab.path, {
					targetLine: tab.targetLine,
					...(tab.column !== undefined ? { column: tab.column } : {}),
					...(tab.startLine !== undefined ? { startLine: tab.startLine } : {}),
					...(tab.generationId ? { generationId: tab.generationId } : {}),
				});
			}
			return targetPlace;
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

	const closedPanes = useMemo(
		() => client && new ClosedPanes(client, (error) => shell.setActionError(errorMessage(error))),
		[client, shell],
	);

	const paneHost = useCallback(
		(node: string, targetPlace: string, tabId: string, focusPaneTarget = true): PaneHost | undefined => {
			if (!client || !closedPanes) return undefined;
			const nodeWs = hub.get(node);
			return {
				client,
				node,
				closed: closedPanes,
				read: () => {
					const tab = nodeWs.layout(targetPlace).tabs[tabId];
					return tab?.kind === "terminal" ? { tree: tab.panes, focused: tab.focused } : undefined;
				},
				write: (tab) => {
					for (const id of paneLeaves(tab.tree)) nodeWs.know(id);
					nodeWs.update(
						targetPlace,
						(current) => setPanes(current, tabId, tab.tree, tab.focused),
						focusPaneTarget ? { tabId, terminalId: tab.focused } : undefined,
					);
				},
				closeTab: () => nodeWs.update(targetPlace, (current) => closeTab(current, tabId, { forget: true })),
				terminal: (id) =>
					client
						.getSnapshot()
						.nodes.find((view) => view.info.id === node)
						?.terminals.find((item) => item.terminalId === id),
			};
		},
		[client, closedPanes, hub],
	);

	const onNodeEvent = useRef<(node: string, event: NodeEvent) => void>(() => {});
	useEffect(() => {
		if (!client) return;
		return client.onEvent((node, event) => onNodeEvent.current(node, event));
	}, [client]);

	onNodeEvent.current = (node, event) => {
		if (event.type === "agent.event") {
			const ev = event.event as Record<string, unknown> | undefined;
			const evType = typeof ev?.type === "string" ? ev.type : "";
			if (evType === "browser_console_error" || evType === "console_error") {
				const rawMessage = typeof ev?.message === "string" ? ev.message : typeof ev?.text === "string" ? ev.text : "";
				if (rawMessage.trim()) {
					const source = typeof ev?.source === "string" ? ev.source : typeof ev?.url === "string" ? ev.url : undefined;
					const line = typeof ev?.line === "number" ? ev.line : typeof ev?.lineNumber === "number" ? ev.lineNumber : undefined;
					pushBrowserConsoleError(rawMessage, source, line);
				}
			}
			return;
		}
		if (event.type === "term.exit" || event.type === "term.removed") {
			closedPanes?.event(node, event);
			const nodeWs = hub.get(node);
			const owner = nodeWs.placeOf(event.terminalId);
			const tab = owner ? tabOfTerminal(nodeWs.layout(owner), event.terminalId) : undefined;
			const host = owner && tab ? paneHost(node, owner, tab.id, false) : undefined;
			if (host) paneEvent(host, event);
			return;
		}
	};

	const splitFocused = (node: string, targetPlace: string, tabId: string, direction: "row" | "column") =>
		void shell.run(async () => {
			const host = paneHost(node, targetPlace, tabId);
			if (!host) return;
			const release = hub.get(node).holdNewTerminals();
			try {
				await splitPane(host, direction);
			} finally {
				release();
			}
		});

	const closePaneOf = (node: string, targetPlace: string, tabId: string, terminalId: string) =>
		void shell.run(async () => {
			const host = paneHost(node, targetPlace, tabId);
			if (host) await closePane(host, terminalId);
		});

	const setupAction = useRef<(node: string, terminalId: string, action: SetupAction) => Promise<void>>(async () => {});
	setupAction.current = (node, terminalId, action) =>
		shell.run(async () => {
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

	const newCodeDrawerTerminal = useCallback(() => {
		if (!client || !ready || !place) return;
		const node = ready.info.id;
		void shell.run(async () => {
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
	}, [client, hub, place, ready, shell]);

	const requestClose = (node: string, targetPlace: string, tabId: string) => {
		const nodeWs = hub.get(node);
		const tab = nodeWs.layout(targetPlace).tabs[tabId];
		if (!tab) return;
		if (tab.kind === "agent" && client?.isSpawningAgent(node, tab.agentId)) {
			cancelSpawningTab(node, tab.agentId);
			nodeWs.update(targetPlace, (current) => closeTab(current, tabId, { forget: true }));
			return;
		}
		const store = tab.kind === "file" ? editorFor(node) : undefined;
		const editor = store?.tab(tabId);
		const dirtySiblings = store && tab.kind === "file" ? store.dirtyHeldTabs(tabId) : [];
		if ((editor && isDirty(editor)) || dirtySiblings.length > 0) {
			const primary = editor && isDirty(editor) ? editor : dirtySiblings[0]!;
			const ask = (target = primary) => shell.setClosing({ node, place: targetPlace, tabId, name: target.name });
			// A document saves by itself, only not yet. What cannot be saved now is kept, and the workspace tells of it: there
			// is a question only if this browser cannot keep it.
			if (editor && isDirty(editor) && (editor.kind !== "file" || !editor.document)) return ask(editor);
			const toSave = [...(editor && isDirty(editor) ? [tabId] : []), ...dirtySiblings.map((sibling) => sibling.key)];
			void Promise.all(toSave.map((key) => store!.save(key))).then((results) => {
				if (results.every((saved) => saved === "saved" || saved === "skipped")) {
					const stillDirty = store!.tab(tabId);
					if (!(stillDirty && isDirty(stillDirty)) && !store!.hasDirtyHeldTabs(tabId)) {
						nodeWs.update(targetPlace, (current) => closeTab(current, tabId));
						return;
					}
				}
				const unkept = toSave
					.map((key) => store!.tab(key))
					.find((now) => now?.kind === "file" && isDirty(now) && (!now.document || now.document.unkept !== undefined));
				if (unkept) return ask(unkept);
				nodeWs.update(targetPlace, (current) => closeTab(current, tabId));
			});
			return;
		}
		nodeWs.update(targetPlace, (current) => closeTab(current, tabId, { forget: tab.kind === "draft" || tab.kind === "lsp-target" }));
	};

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
							(id) =>
								id !== tabId &&
								!current.tabs[id]?.pinned &&
								editors &&
								((editors.tab(id) && isDirty(editors.tab(id)!)) || editors.hasDirtyHeldTabs(id)),
						);
						if (dirtyOther) return requestClose(ready.info.id, place, dirtyOther);
						for (const id of group?.tabOrder ?? []) {
							if (id === tabId) continue;
							const other = current.tabs[id];
							if (other && !other.pinned && other.kind === "agent" && client?.isSpawningAgent(ready.info.id, other.agentId)) {
								cancelSpawningTab(ready.info.id, other.agentId);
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
					renamePane: (terminalId, label) => void shell.runOptimistic(() => nodeClient().renameTerminal(ready.info.id, terminalId, label)),
				}
			: undefined;

	const paneTabOf = (key: string): { node: string; place: string; tabId: string; terminalId?: string; agentId?: string } | undefined => {
		const agentId = agentIdOfKey(key);
		const { node, terminalId } = splitKey(key);
		if (viewOf(node)?.link.kind !== "ready") return undefined;
		const nodeWs = hub.get(node);
		if (agentId !== undefined) {
			const owner = nodeWs.placeOfAgent(agentId);
			const tab = owner ? tabOfAgent(nodeWs.layout(owner), agentId) : undefined;
			return owner && tab ? { node, place: owner, tabId: tab.id, agentId } : undefined;
		}
		const owner = nodeWs.placeOf(terminalId);
		const tab = owner ? tabOfTerminal(nodeWs.layout(owner), terminalId) : undefined;
		return owner && tab ? { node, place: owner, tabId: tab.id, terminalId } : undefined;
	};

	const report = (change: Promise<unknown>) => void change.catch((error: unknown) => shell.setActionError(errorMessage(error)));

	const executeRemoveProject = (target: RemovingProjectTarget) =>
		void shell.runOptimistic(async () => {
			const checkoutWork = target.checkouts.map(async ({ node, checkout }) => {
				await nodeClient().hideCheckout(node, checkout.id);
				const nodeWs = hub.get(node);
				const wasActive = nodeWs.active && splitPlace(nodeWs.active)?.checkoutId === checkout.id ? nodeWs.active : undefined;
				if (wasActive) nodeWs.setActive(OTHER);
				return { node, checkout, ...(wasActive ? { wasActive } : {}) };
			});
			const agentWork = target.agents.map(async ({ node, agent }) => {
				if (client?.isSpawningAgent(node, agent.agentId)) {
					cancelSpawningTab(node, agent.agentId);
					return undefined;
				}
				const nodeWs = hub.get(node);
				const owner = nodeWs.placeOfAgent(agent.agentId);
				const tab = owner ? tabOfAgent(nodeWs.layout(owner), agent.agentId) : undefined;
				await archiveAgent(node, agent.agentId, true);
				return { node, agentId: agent.agentId, ...(owner && tab ? { closed: { owner, tab } } : {}) };
			});
			const [checkoutResults, agentResults] = await Promise.all([Promise.allSettled(checkoutWork), Promise.allSettled(agentWork)]);

			const hiddenCheckouts: Array<{ node: string; checkout: Checkout; wasActive?: string }> = [];
			let firstCheckoutError: unknown;
			for (const result of checkoutResults) {
				if (result.status === "fulfilled") hiddenCheckouts.push(result.value);
				else if (firstCheckoutError === undefined) firstCheckoutError = result.reason;
			}

			const archivedAgents: Array<{ node: string; agentId: string; closed?: { owner: string; tab: AgentTab } }> = [];
			let firstArchiveError: unknown;
			for (const result of agentResults) {
				if (result.status === "fulfilled") {
					if (result.value) archivedAgents.push(result.value);
				} else if (firstArchiveError === undefined) {
					firstArchiveError = result.reason;
				}
			}

			if (target.checkouts.length > 0 && hiddenCheckouts.length === 0) {
				if (archivedAgents.length > 0) {
					await Promise.allSettled(
						archivedAgents.map(async ({ node, agentId, closed }) => {
							await archiveAgent(node, agentId, false);
							if (closed) {
								const nodeWs = hub.get(node);
								if (!nodeWs.placeOfAgent(agentId)) nodeWs.update(closed.owner, (current) => addTab(current, closed.tab));
							}
						}),
					);
				}
				throw firstCheckoutError ?? firstArchiveError;
			}

			if (hiddenCheckouts.length > 0 || archivedAgents.length > 0) {
				const count = archivedAgents.length;
				const message =
					count > 0
						? `Removed ${target.label} from Workspace and archived ${count === 1 ? "1 thread" : `${count} threads`}`
						: `Removed ${target.label} from Workspace`;
				shell.setNotice({
					id: Date.now(),
					message,
					undo: async () => {
						const restoreCheckouts = await Promise.allSettled(
							hiddenCheckouts.map(async ({ node, checkout, wasActive }) => {
								await nodeClient().unhideCheckout(node, checkout.id);
								if (wasActive) hub.get(node).setActive(wasActive);
							}),
						);
						const restoreAgents = await Promise.allSettled(
							archivedAgents.map(async ({ node, agentId, closed }) => {
								await archiveAgent(node, agentId, false);
								if (closed) {
									const nodeWs = hub.get(node);
									if (!nodeWs.placeOfAgent(agentId)) nodeWs.update(closed.owner, (current) => addTab(current, closed.tab));
								}
							}),
						);
						const undoFailure = [...restoreCheckouts, ...restoreAgents].find(
							(result): result is PromiseRejectedResult => result.status === "rejected",
						);
						if (undoFailure) throw undoFailure.reason;
					},
				});
			}

			if (firstCheckoutError !== undefined) throw firstCheckoutError;
			if (firstArchiveError !== undefined) throw firstArchiveError;
		});

	const requestRemoveProject = (target: RemovingProjectTarget) => {
		if (target.checkouts.length === 0 && target.agents.length === 0) return;
		if (target.agents.some(({ agent }) => isAgentActiveForRemoval(agent))) {
			shell.setRemovingProject(target);
			return;
		}
		executeRemoveProject(target);
	};

	const hideCheckout = (node: string, checkout: Checkout) => {
		const matched = agentsForCheckoutRemoval(viewOf(node), checkout, latest.current.railNodes.get(node), (item) => placeFor(node, item));
		requestRemoveProject({
			label: sanitize(checkout.name),
			checkouts: [{ node, checkout }],
			agents: matched.map((agent) => ({ node, agent })),
		});
	};

	const removeProject = (group: ProjectGroupItem) => {
		const checkouts: Array<{ node: string; checkout: Checkout }> = [];
		const seenCheckouts = new Set<string>();
		for (const { nodeId, project } of group.railProjects ?? []) {
			if (!client?.channel(nodeId)) continue;
			for (const { checkout } of project.checkouts) {
				const key = `${nodeId}\n${checkout.id}`;
				if (seenCheckouts.has(key)) continue;
				seenCheckouts.add(key);
				checkouts.push({ node: nodeId, checkout });
			}
		}
		const agentsByKey = new Map<string, { node: string; agent: AgentInfo }>();
		for (const item of group.agents) {
			const node = item.node.info.id;
			if (!client?.channel(node)) continue;
			const current = viewOf(node)?.agents?.find((a) => a.agentId === item.agent.agentId) ?? item.agent;
			if (current.archived) continue;
			agentsByKey.set(`${node}\n${current.agentId}`, { node, agent: current });
		}
		for (const { node, checkout } of checkouts) {
			for (const agent of agentsForCheckoutRemoval(viewOf(node), checkout, latest.current.railNodes.get(node), (item) =>
				placeFor(node, item),
			)) {
				agentsByKey.set(`${node}\n${agent.agentId}`, { node, agent });
			}
		}
		requestRemoveProject({
			label: group.displayName,
			checkouts,
			agents: [...agentsByKey.values()],
		});
	};

	const ops: RailOps = {
		can: (node, capability) => client?.capabilities(node).has(capability) ?? false,
		connected: (node) => Boolean(client?.channel(node)),
		fingerprint: (node) => viewOf(node)?.pin?.fingerprint,
		newTerminal: (node, where, agent) => {
			const listed = where === OTHER || latest.current.railNodes.get(node)?.places.has(where);
			newTerminal(node, listed ? where : OTHER, undefined, agent ? ["pi"] : undefined);
			if (latest.current.nodeId !== node) navigate(workspaceUrl(node));
		},
		newRpcAgent: (node, where, options) => openDraftThread(node, where, options),
		addCheckout: (node) => shell.setAddingCheckout(node),
		cloneCheckout: (node) => shell.setCloningCheckout(node),
		openDesktop: (node) => openDesktopTab(node),
		openBrowser: (node, agentId) => openBrowserTab(node, agentId),
		archiveAgent: (node, agentId, archived) => void shell.runOptimistic(() => archiveAgent(node, agentId, archived)),
		deleteAgent: (node, agent: AgentInfo) => shell.setDeletingAgent({ node, agent }),
		newWorktree: (node, checkoutId) => shell.setCreatingWorktree({ node, checkoutId }),
		revealPlace: (node, where) => {
			openPlace(node, where);
			setPicked(undefined);
			openCodeSidebar("files", false);
		},
		renameProject: (project: RailProject, name) => {
			if (project.serverKey) report(presentation.rename(project.serverKey, name));
		},
		setCollapsed: (project: RailProject, collapsed) => {
			if (project.serverKey) report(presentation.setCollapsed(project.serverKey, collapsed));
		},
		renameCheckout: (node, checkout, name) => void shell.runOptimistic(() => nodeClient().updateCheckout(node, checkout.id, { name })),
		checkoutSettings: (node, checkout) => shell.setEditingSettings({ node, checkoutId: checkout.id }),
		keepCheckout: (node, checkout) => void shell.runOptimistic(() => nodeClient().addCheckout(node, checkout.path)),
		hideCheckout,
		removeProject,
		removeWorktree: (node, checkout, worktree) => shell.setRemovingWorktree({ node, checkout, worktree }),
		repair: (node) => shell.setRepairing(node),
	};

	const activePlaceTerminalKeys = useMemo(() => {
		const keys = new Set<string>();
		const activeNodeId = ready?.info.id;
		if (!activeNodeId) return keys;
		if (ws && place !== undefined) {
			const activeLayout = ws.layout(place);
			for (const tab of Object.values(activeLayout.tabs)) {
				for (const id of tabTerminals(tab)) keys.add(layerKey(activeNodeId, id));
			}
		}
		if (codeTermOpen && majorMode === "code" && codeDrawerTerminal) {
			keys.add(layerKey(activeNodeId, codeDrawerTerminal.terminalId));
		}
		return keys;
	}, [ready?.info.id, ws, place, hubVersion, codeTermOpen, majorMode, codeDrawerTerminal]);

	const activeVisibleTerminalKeys = useMemo(() => {
		const keys: string[] = [];
		const activeNodeId = ready?.info.id;
		if (!activeNodeId) return keys;
		const seen = new Set<string>();
		if (ws && place !== undefined) {
			const activeLayout = ws.layout(place);
			for (const group of Object.values(activeLayout.groups)) {
				const active = activeTab(activeLayout, group.id);
				if (!active) continue;
				for (const id of tabTerminals(active)) {
					const key = layerKey(activeNodeId, id);
					if (!seen.has(key)) {
						seen.add(key);
						keys.push(key);
					}
				}
			}
		}
		if (codeTermOpen && majorMode === "code" && codeDrawerTerminal) {
			const key = layerKey(activeNodeId, codeDrawerTerminal.terminalId);
			if (!seen.has(key)) {
				seen.add(key);
				keys.push(key);
			}
		}
		return keys;
	}, [ready?.info.id, ws, place, hubVersion, codeTermOpen, majorMode, codeDrawerTerminal]);

	const [recentTerminalKeys, setRecentTerminalKeys] = useState<readonly string[]>([]);
	const activeVisibleSig = activeVisibleTerminalKeys.join("\0");

	useEffect(() => {
		if (!activeVisibleSig) return;
		const touched = activeVisibleSig.split("\0");
		setRecentTerminalKeys((prev) => {
			if (prev.length >= touched.length && touched.every((key, idx) => prev[prev.length - touched.length + idx] === key)) {
				return prev;
			}
			const touchedSet = new Set(touched);
			const next = prev.filter((key) => !touchedSet.has(key));
			next.push(...touched);
			const maxStored = Math.max(MAX_BACKGROUND_LAYER_TERMINALS * 4, touched.length + MAX_BACKGROUND_LAYER_TERMINALS);
			return next.length > maxStored ? next.slice(next.length - maxStored) : next;
		});
	}, [activeVisibleSig]);

	const layerTerminals = useMemo(() => {
		const candidates: LayerTerminal[] = [];
		if (!client) return candidates;
		for (const view of snapshot.nodes) {
			const channel = client.channel(view.info.id);
			if (view.link.kind !== "ready" || !channel) continue;
			const placed = new Set<string>();
			for (const layoutOf of hub.get(view.info.id).getSnapshot().layouts.values())
				for (const tab of Object.values(layoutOf.tabs)) for (const id of tabTerminals(tab)) placed.add(id);
			if (codeTermOpen && majorMode === "code" && ready?.info.id === view.info.id && codeDrawerTerminal) {
				placed.add(codeDrawerTerminal.terminalId);
			}
			for (const terminal of view.terminals) {
				if (placed.has(terminal.terminalId))
					candidates.push({ node: view.info.id, epoch: view.epoch, channel, terminal, home: view.link.welcome.home });
			}
		}
		return selectLayerTerminals(candidates, activePlaceTerminalKeys, recentTerminalKeys, MAX_BACKGROUND_LAYER_TERMINALS);
	}, [
		client,
		snapshot,
		hub,
		hubVersion,
		codeTermOpen,
		majorMode,
		ready?.info.id,
		codeDrawerTerminal,
		activePlaceTerminalKeys,
		recentTerminalKeys,
	]);

	const onLayerFocus = useCallback(
		(node: string, terminalId: string) => {
			const nodeWs = hub.get(node);
			const owner = nodeWs.placeOf(terminalId);
			if (owner) nodeWs.update(owner, (current) => focusPane(current, terminalId));
		},
		[hub],
	);
	const onLayerKill = useCallback((node: string, terminal: TerminalInfo) => shell.setKilling({ node, terminal }), [shell]);
	const killInspectorTerminal = useCallback(
		(node: string, terminal: TerminalInfo) => {
			if (!client) return;
			if (terminal.exited !== undefined) {
				void shell.runOptimistic(() => client.killTerminal(node, terminal.terminalId));
				return;
			}
			shell.setKilling({ node, terminal });
		},
		[client, shell],
	);
	const restartInspectorTerminal = useCallback(
		(node: string, terminal: TerminalInfo) => {
			if (!client) return;
			const nodeWs = hub.get(node);
			const owner = nodeWs.placeOf(terminal.terminalId);
			const tab = owner ? tabOfTerminal(nodeWs.layout(owner), terminal.terminalId) : undefined;
			if (owner && tab) {
				void setupAction.current(node, terminal.terminalId, "rerun").then(() => {
					if (nodeWs.active !== owner) nodeWs.setActive(owner);
					nodeWs.update(owner, (current) => activate(current, tab.id));
				});
				return;
			}
			const targetPlace = placeFor(node, terminal);
			void shell.run(async () => {
				const release = nodeWs.holdNewTerminals();
				try {
					const restarted = await client.restartTerminal(node, terminal.terminalId);
					nodeWs.know(restarted.terminalId);
					nodeWs.reveal(targetPlace, restarted.terminalId);
					revealed.current = `${node}\n${restarted.terminalId}`;
					navigate(workspaceUrl(node, encodeURIComponent(restarted.terminalId)));
				} finally {
					release();
				}
			});
		},
		[client, hub, navigate, placeFor, revealed, shell],
	);
	const onLayerOpen = useCallback(
		(node: string, terminalId: string, path: string, at?: { line: number; column?: number }) =>
			void openEditor(node, fileTab(path), { source: terminalId, ...(at ? { at } : {}) }),
		[openEditor],
	);

	return {
		keepArchived,
		showPane,
		openEditor,
		openChange,
		closePaneOf,
		onSetupAction,
		newCodeDrawerTerminal,
		actions,
		paneTabOf,
		executeRemoveProject,
		ops,
		layerTerminals,
		onLayerFocus,
		onLayerKill,
		onLayerOpen,
		killInspectorTerminal,
		restartInspectorTerminal,
	};
}
