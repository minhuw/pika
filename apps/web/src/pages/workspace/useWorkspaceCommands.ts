import { type MutableRefObject, useCallback, useRef } from "react";
import type { NavigateFunction } from "react-router";
import type { DocumentKeys } from "../../documents/host";
import { isPhoneViewport } from "../../lib/phone";
import type { WorkspaceSummary } from "../../lib/types";
import { type MenuEntry, menuBelow, type useMenu } from "../../nodes/chrome/Menu";
import type { PikaArchiveSection } from "../../nodes/chrome/PikaArchiveView";
import { homePath, type NodesClient, type NodeView } from "../../nodes/client";
import { type AgentInfo, sanitize } from "../../nodes/contract";
import { diffControlAt } from "../../nodes/FilePanel";
import { focusNext, focusPrevious } from "../../nodes/panes/pane-tree";
import { requestSearchFocus } from "../../nodes/search-helpers";
import type { useInbox } from "../../nodes/workspace/AgentRail";
import { agentIdOfKey, flatLayout, nextNeeding, splitKey, stepKey } from "../../nodes/workspace/inbox";
import { type MajorMode, type ShellDomain, saveSessionMajorMode } from "../../nodes/workspace/majorMode";
import {
	activate,
	activeTab,
	reopenClosed,
	tabOfAgent,
	tabTerminals,
	type Workspace,
	type WorkspaceTab,
} from "../../nodes/workspace/model";
import type { RailNode } from "../../nodes/workspace/places";
import { OTHER, type WorkspaceHub } from "../../nodes/workspace/store";
import { layerKey } from "../../nodes/workspace/TerminalLayer";
import type { WorkspaceActions } from "../../nodes/workspace/WorkspaceView";
import { documentWorkspaceUrl, type WorkspaceRouteView, type WorkspaceShellStore } from "./store";
import { byData, EDITOR_FIELDS, FOCUS_FILES, focusFirst, shown } from "./useNodeWorkspaceHooks";
import type { useSurfaceModes } from "./useSurfaceModes";

export interface SelectMajorModeTarget {
	node?: string;
	agentId?: string;
	draft?: boolean;
}

/**
 * Registers global workspace keyboard commands on `shell.commands` and provides domain/mode/place
 * navigation handlers (`selectMajorMode`, `handleSelectDomain`, `handleSelectChatroom`, `openPlaceMenu`).
 */
export function useWorkspaceCommands(params: {
	shell: WorkspaceShellStore;
	client: NodesClient | null;
	hub: WorkspaceHub;
	navigate: NavigateFunction;
	routeView: WorkspaceRouteView;
	documentsEnabled: boolean;
	lastDocumentsPathRef: MutableRefObject<string>;
	documentKeysRef: MutableRefObject<DocumentKeys>;
	lastWorkspacePathRef: MutableRefObject<string>;
	prevSessionKeyRef: MutableRefObject<string | undefined>;
	revealed: MutableRefObject<string | undefined>;
	activeSessionKey: string | undefined;
	domain: ShellDomain;
	majorMode: MajorMode;
	railOpen: boolean;
	highlightsOpen: boolean;
	usageStripOpen: boolean;
	companionOpen: boolean;
	busy: boolean;
	ready: NodeView | undefined;
	ws: ReturnType<WorkspaceHub["get"]> | undefined;
	rail: RailNode | undefined;
	place: string | undefined;
	home: string;
	workspace: Workspace | undefined;
	onScreen: string | undefined;
	resolvedBoundAgentId: string | undefined;
	selectedKey: string | undefined;
	inbox: ReturnType<typeof useInbox>;
	actions: WorkspaceActions | undefined;
	placeMenu: ReturnType<typeof useMenu>;
	surfaces: ReturnType<typeof useSurfaceModes>;
	agentOf: (node: string, agentId: string) => AgentInfo | undefined;
	showPane: (node: string, terminalId: string, place?: string) => void;
	showAgent: (node: string, agentId: string, place?: string) => void;
	openDraftThread: (node: string, where?: string) => void;
	newTerminal: (node: string, place: string) => void;
	openCodeSidebar: (sidebar: "files" | "search" | "changes", saveMode?: boolean) => void;
	/** Toggles the global Command Palette (registered as the `commandPalette` page command); false declines the chord. */
	toggleCommandPalette?: () => boolean | void;
}) {
	const {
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
		majorMode,
		railOpen,
		highlightsOpen,
		usageStripOpen,
		companionOpen,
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
		actions,
		placeMenu,
		surfaces,
		agentOf,
		showPane,
		showAgent,
		openDraftThread,
		newTerminal,
		openCodeSidebar,
		toggleCommandPalette,
	} = params;

	const selectMajorMode = useCallback(
		(next: MajorMode, target?: SelectMajorModeTarget) => {
			shell.setMachineOverviewNodeId(null);
			if (next === "agent") {
				const targetNode = target?.node ?? ready?.info.id;
				if (target?.draft && targetNode) {
					shell.setDomain("agents");
					shell.setLayout({ domain: "agents", majorMode: "agent" });
					openDraftThread(targetNode, targetNode === ready?.info.id ? place : undefined);
					return;
				}
				const targetAgentId = target?.agentId ?? (domain === "documents" ? resolvedBoundAgentId : undefined);
				if (targetNode && targetAgentId && agentOf(targetNode, targetAgentId)) {
					const key = `${targetNode}:${targetAgentId}`;
					saveSessionMajorMode(key, "agent");
					prevSessionKeyRef.current = key;
					shell.setDomain("agents");
					shell.setLayout({ domain: "agents", majorMode: "agent" });
					showAgent(targetNode, targetAgentId);
					return;
				}
			}
			if (activeSessionKey) saveSessionMajorMode(activeSessionKey, next);
			if (domain !== "agents") {
				shell.setDomain("agents");
				if (routeView !== "workspace") navigate(lastWorkspacePathRef.current);
			}
			if (next === "code") {
				shell.setLayout({ domain: "agents", majorMode: "code", railOpen: true });
				if (ready && ws && place) {
					const current = ws.layout(place);
					const currentTab = activeTab(current);
					if (!currentTab || currentTab.kind === "agent" || currentTab.kind === "draft") {
						const codeTab = Object.values(current.tabs).find(
							(tab) => tab.kind === "file" || tab.kind === "diff" || tab.kind === "lsp-target",
						);
						if (codeTab) ws.update(place, (state) => activate(state, codeTab.id), { tabId: codeTab.id });
					}
				}
			} else if (next === "browser") {
				surfaces.setBrowserPinMode(false);
				shell.setLayout({ domain: "agents", majorMode: "browser", railOpen: true });
			} else if (next === "desktop") {
				surfaces.setDesktopSnapshotMode(false);
				if (ready && !surfaces.desktopNodeId) surfaces.setDesktopNodeId(ready.info.id);
				shell.setLayout({ domain: "agents", majorMode: "desktop", railOpen: true });
			} else {
				shell.setLayout({ domain: "agents", majorMode: next });
				if (next === "agent" && ready && ws && place) {
					const current = ws.layout(place);
					const currentTab = activeTab(current);
					if (!currentTab || (currentTab.kind !== "agent" && currentTab.kind !== "draft")) {
						const rememberAgentMode = (id: string) => {
							const key = `${ready.info.id}:${id}`;
							saveSessionMajorMode(key, "agent");
							prevSessionKeyRef.current = key;
						};
						const boundTab = resolvedBoundAgentId ? tabOfAgent(current, resolvedBoundAgentId) : undefined;
						if (boundTab) {
							rememberAgentMode(boundTab.agentId);
							ws.update(place, (state) => activate(state, boundTab.id), { tabId: boundTab.id });
						} else if (
							resolvedBoundAgentId &&
							(ready.agents ?? []).some((agent) => agent.agentId === resolvedBoundAgentId && !agent.archived)
						) {
							rememberAgentMode(resolvedBoundAgentId);
							showAgent(ready.info.id, resolvedBoundAgentId);
						} else {
							const threadTab = Object.values(current.tabs).find((tab) => tab.kind === "agent" || tab.kind === "draft");
							if (threadTab) {
								if (threadTab.kind === "agent") rememberAgentMode(threadTab.agentId);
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
			agentOf,
			client,
			domain,
			lastWorkspacePathRef,
			navigate,
			openDraftThread,
			place,
			prevSessionKeyRef,
			ready,
			resolvedBoundAgentId,
			routeView,
			shell,
			showAgent,
			surfaces,
			ws,
		],
	);

	const lastNonFleetDomainRef = useRef<Exclude<ShellDomain, "fleet">>(domain === "fleet" ? "agents" : domain);
	if (domain !== "fleet") lastNonFleetDomainRef.current = domain;

	const handleSelectDomain = useCallback(
		(next: ShellDomain) => {
			if (next === "fleet" && domain === "fleet") {
				const target = lastNonFleetDomainRef.current;
				shell.setDomain(target);
				if (target === "pika") shell.setLayout({ domain: "pika", railOpen: true });
				else if (target === "conversations") shell.setLayout({ domain: "conversations", railOpen: true });
				else if (target === "bots") shell.setLayout({ domain: "bots", railOpen: true });
				else if (target !== "documents") shell.setLayout({ domain: target });
				if (target === "documents") navigate(lastDocumentsPathRef.current);
				else if (routeView === "active") navigate(target === "chatrooms" ? "/workspace/chatrooms" : lastWorkspacePathRef.current);
				return;
			}
			if (next === "agents" && domain === "agents" && majorMode !== "agent") {
				selectMajorMode("agent");
				return;
			}
			shell.setDomain(next);
			if (next === "documents") {
				// The rail returns to the open document; pressed again there, it goes to the list.
				navigate(domain === "documents" ? documentWorkspaceUrl() : lastDocumentsPathRef.current);
			} else if (next === "fleet") {
				shell.setLayout({ domain: "fleet" });
				if (routeView === "chatrooms" || routeView === "documents") navigate(lastWorkspacePathRef.current);
			} else if (next === "pika") {
				shell.setLayout({ domain: "pika", railOpen: true });
				if (routeView !== "workspace") navigate(lastWorkspacePathRef.current);
			} else if (next === "chatrooms") {
				shell.setLayout({ domain: "chatrooms", railOpen: true });
				if (routeView !== "chatrooms") navigate("/workspace/chatrooms");
			} else if (next === "conversations") {
				shell.setLayout({ domain: "conversations", railOpen: true });
				if (routeView !== "workspace" && routeView !== "cloud") navigate(lastWorkspacePathRef.current);
			} else if (next === "bots") {
				shell.setLayout({ domain: "bots", railOpen: true });
				if (routeView !== "workspace") navigate(lastWorkspacePathRef.current);
			} else {
				shell.setLayout({ domain: "agents" });
				if (routeView !== "workspace") navigate(lastWorkspacePathRef.current);
			}
		},
		[domain, lastDocumentsPathRef, lastWorkspacePathRef, majorMode, navigate, routeView, selectMajorMode, shell],
	);

	const handleSelectChatroom = useCallback(
		(room: string) => {
			const clean = room.trim().replace(/^#/, "");
			shell.setDomain("chatrooms");
			shell.setLayout({ domain: "chatrooms", railOpen: true });
			navigate(clean ? `/workspace/chatrooms/${encodeURIComponent(clean)}` : "/workspace/chatrooms");
		},
		[navigate, shell],
	);

	const handleOpenWorkspaceChatroom = useCallback(
		(targetWs: WorkspaceSummary) => handleSelectChatroom(targetWs.roomName),
		[handleSelectChatroom],
	);

	const handleSelectPikaSection = useCallback(
		(next: PikaArchiveSection) => {
			shell.setPikaSection(next);
		},
		[shell],
	);

	const handleOpenMemory = useCallback(
		(scopeKey?: string) => {
			shell.setDomain("pika");
			shell.setPikaSection("memory");
			shell.setLayout({ domain: "pika", railOpen: true });
			navigate(scopeKey ? `/workspace?scope=${encodeURIComponent(scopeKey)}` : "/workspace");
		},
		[navigate, shell],
	);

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

	const goKey = (key: string | undefined, explicitPlace?: string) => {
		if (!key) return false;
		shell.setMachineOverviewNodeId(null);
		const agentId = agentIdOfKey(key);
		const { node, terminalId } = splitKey(key);
		if (agentId !== undefined) showAgent(node, agentId, explicitPlace);
		else showPane(node, terminalId, explicitPlace);
	};

	// Populate global keyboard command dispatch table.
	const page = shell.commands.current;
	const tabsOf = () => (workspace ? (workspace.groups[workspace.activeGroupId]?.tabOrder ?? []) : []);
	const activeId = workspace ? activeTab(workspace)?.id : undefined;
	const focusTabInPlace = (tabId: string) => {
		const tab = ws!.layout(place!).tabs[tabId];
		ws!.requestFocus(place!, tabId, tab?.kind === "terminal" ? tab.focused : undefined);
	};
	const stepTab = (step: 1 | -1) => {
		const order = tabsOf();
		if (!actions || order.length === 0) return false;
		const at = activeId ? order.indexOf(activeId) : -1;
		const next = order[(at + step + order.length) % order.length]!;
		actions.activate(next);
		focusTabInPlace(next);
	};

	page.help = () => shell.openClientSettings("shortcuts");
	page.quickOpen = () => {
		shell.setQuickOpen(true);
	};
	page.commandPalette = () => toggleCommandPalette?.();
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
			focusTabInPlace(id);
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
			tab.kind === "draft" || tab.kind === "lsp-target"
				? false
				: tab.kind === "agent"
					? liveAgents.has(tab.agentId) && !ws.placeOfAgent(tab.agentId)
					: tab.kind === "browser" || tab.kind === "desktop"
						? true
						: tabTerminals(tab).every((id) => live.has(id) && !ws.placeOf(id));
		ws.update(place, (current) => reopenClosed(current, usable));
		const reopened = activeTab(ws.layout(place));
		if (reopened) focusTabInPlace(reopened.id);
	};
	page["sidebar.left"] = () => {
		if (isPhoneViewport()) shell.setPhoneSheet(shell.getState().phoneSheet === "sidebar" ? null : "sidebar");
		else shell.setLayout({ railOpen: !railOpen });
	};
	const withFocusedPane = (fn: (tab: Extract<WorkspaceTab, { kind: "terminal" }>, act: WorkspaceActions) => false | undefined) => {
		const tab = workspace && activeTab(workspace);
		if (!tab || tab.kind !== "terminal" || !actions) return false;
		return fn(tab, actions);
	};
	page["split.right"] = () => withFocusedPane((tab, act) => void act.splitPane(tab.id, "row"));
	page["split.down"] = () => withFocusedPane((tab, act) => void act.splitPane(tab.id, "column"));
	page["split.focusNext"] = () =>
		withFocusedPane((tab, act) => (tab.panes.type === "leaf" ? false : void act.focusPane(tab.id, focusNext(tab.panes, tab.focused))));
	page["split.focusPrevious"] = () =>
		withFocusedPane((tab, act) => (tab.panes.type === "leaf" ? false : void act.focusPane(tab.id, focusPrevious(tab.panes, tab.focused))));
	page["split.close"] = () => withFocusedPane((tab, act) => void act.closePane(tab.id, tab.focused));
	page["focus.terminal"] = () => {
		const id = onScreen;
		if (ready && id) {
			const textarea = byData("data-layer-terminal", layerKey(ready.info.id, id))?.querySelector<HTMLElement>(
				"[data-terminal-host] textarea",
			);
			if (textarea && shown(textarea.closest("[data-layer-terminal]"))) return void textarea.focus();
		}
		return focusFirst("[data-layer-terminal][data-visible] [data-terminal-host] textarea");
	};
	page["focus.files"] = () => {
		if (!ready) return false;
		if (focusFirst(...FOCUS_FILES)) return;
		openCodeSidebar("files");
		let tries = 0;
		const retry = () => {
			if (!focusFirst(...FOCUS_FILES.slice(0, -1)) && ++tries < 20) setTimeout(retry, 50);
			else if (tries >= 20) focusFirst(...FOCUS_FILES);
		};
		setTimeout(retry, 0);
	};
	page["focus.editor"] = () => {
		const group = workspace && document.querySelector(`[data-group-id="${CSS.escape(workspace.activeGroupId)}"]`);
		const inGroup = [...(group?.querySelectorAll(EDITOR_FIELDS) ?? [])].filter(shown);
		const editor =
			inGroup.at(-1) ?? [...(document.querySelector("[data-workspace]")?.querySelectorAll(EDITOR_FIELDS) ?? [])].filter(shown).at(-1);
		if (editor) return void editor.focus();
		return false;
	};
	page["diff.next"] = () => diffControlAt(document.activeElement)?.go("next") ?? false;
	page["diff.previous"] = () => diffControlAt(document.activeElement)?.go("previous") ?? false;
	page["files.toggle"] = () => {
		if (!ready || domain === "documents") return false;
		if (domain === "agents" && majorMode === "code" && railOpen) {
			selectMajorMode("agent");
		} else {
			selectMajorMode("code");
			shell.setLayout({ sidebar: "files" });
		}
	};
	const openSearchInFiles = (replace: boolean) => {
		if (!ready || domain === "documents") return false;
		const rawSelection = typeof window !== "undefined" ? (window.getSelection()?.toString() ?? "") : "";
		const seeded = rawSelection.trim();
		const singleLineSeed = seeded && !seeded.includes("\n") && seeded.length <= 200 ? seeded : undefined;
		openCodeSidebar("search");
		requestSearchFocus({ replace, ...(singleLineSeed ? { query: singleLineSeed } : {}) });
	};
	page["search.files"] = () => openSearchInFiles(false);
	page["search.replace"] = () => openSearchInFiles(true);
	page["chat.addSelection"] = () => {
		// In Documents the open document owns this key and "comment" (`DocumentsWorkspace`).
		if (domain === "documents") return documentKeysRef.current.askAgent?.() ?? false;
		if (!ready) return false;
		if (surfaces.codeSelection) {
			surfaces.addCodeSelectionToChat(surfaces.codeSelection);
			return;
		}
		const tab = workspace && activeTab(workspace);
		if (tab && (tab.kind === "file" || tab.kind === "diff" || tab.kind === "lsp-target")) {
			surfaces.addCodeSelectionToChat({ path: tab.path });
			return;
		}
		return false;
	};
	// The switcher stands in the bar of Agents; from Documents its key goes there and opens it.
	page["mode.switcher"] = () => {
		if (domain !== "documents") return shell.setModeSwitcherOpen((open) => !open);
		handleSelectDomain("agents");
		shell.setModeSwitcherOpen(true);
	};
	for (const mode of ["agent", "code", "writing", "browser", "desktop"] as const) {
		page[`mode.${mode}`] = () => selectMajorMode(mode);
	}
	page["doc.comment"] = () => (domain === "documents" ? (documentKeysRef.current.comment?.() ?? false) : false);
	page["mode.documents"] = () => (documentsEnabled ? handleSelectDomain("documents") : false);
	page["highlights.toggle"] = () => shell.setLayout({ highlightsOpen: !highlightsOpen });
	page["usage.toggle"] = () => shell.setLayout({ usageStripOpen: !usageStripOpen });
	page["companion.toggle"] = () => {
		if (domain === "documents" && documentKeysRef.current.showAgent?.()) return;
		if (isPhoneViewport()) shell.setPhoneSheet(shell.getState().phoneSheet === "agent" ? null : "agent");
		else shell.setLayout({ companionOpen: !companionOpen });
	};
	page.settings = () => shell.toggleClientSettings("general");

	return {
		activeId,
		goKey,
		selectMajorMode,
		handleSelectDomain,
		handleSelectChatroom,
		handleOpenWorkspaceChatroom,
		handleSelectPikaSection,
		handleOpenMemory,
		openPlaceMenu,
	};
}
