/** Pure workspace tab-group split tree model (MRU close fallback, pinned tabs, previews, closed-tab history). */

import type { DiffMode } from "../changes";
import { normalizePosixPath } from "../files";
import {
	type GroupTree,
	leaf,
	leaves,
	parseTree,
	placeBeside,
	removeLeaf,
	type Side,
	setRatio,
	siblingOf,
	type TreePath,
} from "./layout-tree";
import { type PaneTree, paneLeaf, paneLeaves, parsePanes, removePane } from "./panes";

interface BaseTab {
	id: string;
	pinned: boolean;
}
export interface TerminalTab extends BaseTab {
	kind: "terminal";
	panes: PaneTree;
	focused: string;
}
export interface FileTab extends BaseTab {
	kind: "file";
	path: string;
	preview: boolean;
}
export interface DiffTab extends BaseTab {
	kind: "diff";
	path: string;
	mode: DiffMode;
	from?: string;
}
export interface LspTargetTabSpec extends BaseTab {
	kind: "lsp-target";
	path: string;
	targetLine: number;
	column?: number;
	startLine?: number;
	generationId?: string;
}
export interface AgentTab extends BaseTab {
	kind: "agent";
	agentId: string;
	mountKey?: string;
}
export interface BrowserTabSpec extends BaseTab {
	kind: "browser";
	agentId: string;
}
export interface DesktopTabSpec extends BaseTab {
	kind: "desktop";
	nodeId: string;
	displayId?: string;
}
export interface DraftTab extends BaseTab {
	kind: "draft";
	initialCwd?: string;
	initialWorkspaceId?: string;
	mountKey?: string;
}
export type WorkspaceTab = TerminalTab | FileTab | DiffTab | LspTargetTabSpec | AgentTab | BrowserTabSpec | DesktopTabSpec | DraftTab;

export interface Group {
	id: string;
	tabOrder: string[];
	activeTabId?: string;
	mru: string[];
}
export interface ClosedTab {
	tab: WorkspaceTab;
	groupId: string;
	index: number;
}
export interface Workspace {
	root: GroupTree;
	groups: Readonly<Record<string, Group>>;
	tabs: Readonly<Record<string, WorkspaceTab>>;
	activeGroupId: string;
	closed: readonly ClosedTab[];
}
export interface AddOptions {
	groupId?: string;
	activate?: boolean;
	index?: number;
}
export interface StoredWorkspace {
	root: GroupTree;
	groups: Group[];
	tabs: WorkspaceTab[];
	activeGroupId: string;
}

export const CLOSED_LIMIT = 20;

let counter = 0;
export const newId = (prefix: string): string =>
	`${prefix}${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
export const fileTabId = (path: string): string => `file:${normalizePosixPath(path)}`;
export const diffTabId = (path: string, mode: DiffMode): string => `diff:${mode}:${normalizePosixPath(path)}`;
export const lspTargetTabId = (path: string): string => `lsp-target:${normalizePosixPath(path)}`;
export const agentTabId = (agentId: string): string => `agent:${agentId}`;
export const browserTabId = (agentId: string): string => `browser:${agentId}`;
export const desktopTabId = (nodeId: string, displayId?: string): string =>
	displayId ? `desktop:${nodeId}:${displayId}` : `desktop:${nodeId}`;

export const createWorkspace = (groupId = newId("g")): Workspace => ({
	root: leaf(groupId),
	groups: { [groupId]: { id: groupId, tabOrder: [], mru: [] } },
	tabs: {},
	activeGroupId: groupId,
	closed: [],
});

export const terminalTab = (terminalId: string, id = newId("term:")): TerminalTab => ({
	kind: "terminal",
	id,
	panes: paneLeaf(terminalId),
	focused: terminalId,
	pinned: false,
});
export const fileTab = (path: string, preview = false): FileTab => {
	const normalized = normalizePosixPath(path);
	return { kind: "file", id: fileTabId(normalized), path: normalized, preview, pinned: false };
};
export const diffTab = (path: string, mode: DiffMode, from?: string): DiffTab => {
	const normalized = normalizePosixPath(path);
	const normalizedFrom = from ? normalizePosixPath(from) : undefined;
	return {
		kind: "diff",
		id: diffTabId(normalized, mode),
		path: normalized,
		mode,
		...(normalizedFrom ? { from: normalizedFrom } : {}),
		pinned: false,
	};
};
export const lspTargetTab = (
	path: string,
	targetLine: number,
	options: { column?: number; startLine?: number; generationId?: string } = {},
): LspTargetTabSpec => {
	const normalized = normalizePosixPath(path);
	return {
		kind: "lsp-target",
		id: lspTargetTabId(normalized),
		path: normalized,
		targetLine: Math.max(1, Math.trunc(targetLine)),
		...(options.column !== undefined ? { column: Math.max(1, Math.trunc(options.column)) } : {}),
		...(options.startLine !== undefined ? { startLine: Math.max(1, Math.trunc(options.startLine)) } : {}),
		...(options.generationId ? { generationId: options.generationId } : {}),
		pinned: false,
	};
};
export const agentTab = (agentId: string, mountKey?: string): AgentTab => ({
	kind: "agent",
	id: agentTabId(agentId),
	agentId,
	...(mountKey ? { mountKey } : {}),
	pinned: false,
});
export const browserTab = (agentId: string): BrowserTabSpec => ({ kind: "browser", id: browserTabId(agentId), agentId, pinned: false });
export const desktopTab = (nodeId: string, displayId?: string): DesktopTabSpec => ({
	kind: "desktop",
	id: desktopTabId(nodeId, displayId),
	nodeId,
	...(displayId ? { displayId } : {}),
	pinned: false,
});
export const draftTab = (initialCwd?: string, id = newId("draft:"), mountKey?: string, initialWorkspaceId?: string): DraftTab => ({
	kind: "draft",
	id,
	...(initialCwd ? { initialCwd } : {}),
	...(initialWorkspaceId ? { initialWorkspaceId } : {}),
	...(mountKey ? { mountKey } : {}),
	pinned: false,
});

export const tabTerminals = (tab: WorkspaceTab): string[] => (tab.kind === "terminal" ? paneLeaves(tab.panes) : []);
export const groupOf = (ws: Workspace, tabId: string): Group | undefined =>
	Object.values(ws.groups).find((g) => g.tabOrder.includes(tabId));
export const tabOfTerminal = (ws: Workspace, terminalId: string): TerminalTab | undefined =>
	Object.values(ws.tabs).find((t): t is TerminalTab => t.kind === "terminal" && paneLeaves(t.panes).includes(terminalId));
export const tabOfAgent = (ws: Workspace, agentId: string): AgentTab | undefined => {
	const tab = ws.tabs[agentTabId(agentId)];
	return tab?.kind === "agent" ? tab : undefined;
};
export const allTerminals = (ws: Workspace): string[] => Object.values(ws.tabs).flatMap(tabTerminals);
export const allAgents = (ws: Workspace): string[] =>
	Object.values(ws.tabs)
		.filter((t): t is AgentTab => t.kind === "agent")
		.map((t) => t.agentId);
export const groupOrder = (ws: Workspace): Group[] => leaves(ws.root).map((id) => ws.groups[id]!);
export const activeTab = (ws: Workspace, groupId = ws.activeGroupId): WorkspaceTab | undefined => {
	const id = ws.groups[groupId]?.activeTabId;
	return id ? ws.tabs[id] : undefined;
};

const clampIndex = (ws: Workspace, group: Group, pinned: boolean, index: number): number => {
	const pins = group.tabOrder.filter((id) => ws.tabs[id]?.pinned).length;
	return pinned ? Math.min(Math.max(0, index), pins) : Math.min(Math.max(pins, index), group.tabOrder.length);
};
const withGroup = (ws: Workspace, group: Group): Workspace => ({ ...ws, groups: { ...ws.groups, [group.id]: group } });
const withTab = (ws: Workspace, tab: WorkspaceTab): Workspace => ({ ...ws, tabs: { ...ws.tabs, [tab.id]: tab } });
const touch = (mru: readonly string[], tabId: string): string[] => [...mru.filter((id) => id !== tabId), tabId];

export function activate(ws: Workspace, tabId: string): Workspace {
	const group = groupOf(ws, tabId);
	if (!group || (group.activeTabId === tabId && ws.activeGroupId === group.id && group.mru.at(-1) === tabId)) return ws;
	return { ...withGroup(ws, { ...group, activeTabId: tabId, mru: touch(group.mru, tabId) }), activeGroupId: group.id };
}

export const focusGroup = (ws: Workspace, groupId: string): Workspace =>
	ws.groups[groupId] && ws.activeGroupId !== groupId ? { ...ws, activeGroupId: groupId } : ws;

export function addTab(ws: Workspace, tab: WorkspaceTab, options: AddOptions = {}): Workspace {
	const existing = ws.tabs[tab.id];
	const shouldActivate = options.activate ?? true;
	if (existing && groupOf(ws, tab.id)) {
		let next = ws;
		if (existing.kind === "file" && existing.preview && tab.kind === "file" && !tab.preview) next = promote(next, tab.id);
		if (existing.kind === "diff" && tab.kind === "diff" && existing.from !== tab.from) {
			next = withTab(next, { ...existing, ...(tab.from ? { from: tab.from } : {}) });
		}
		if (existing.kind === "lsp-target" && tab.kind === "lsp-target") {
			next = withTab(next, { ...tab, pinned: existing.pinned });
		}
		if (
			((existing.kind === "agent" && tab.kind === "agent") || (existing.kind === "draft" && tab.kind === "draft")) &&
			tab.mountKey &&
			existing.mountKey !== tab.mountKey
		) {
			next = withTab(next, { ...existing, mountKey: tab.mountKey });
		}
		return shouldActivate ? activate(next, tab.id) : next;
	}
	const group = ws.groups[options.groupId ?? ws.activeGroupId] ?? ws.groups[ws.activeGroupId]!;
	let order = [...group.tabOrder];
	let mru = group.mru;
	const tabs = { ...ws.tabs, [tab.id]: tab };
	const preview =
		tab.kind === "file" && tab.preview
			? order.find((id) => {
					const o = ws.tabs[id];
					return o?.kind === "file" && o.preview;
				})
			: undefined;
	let index: number;
	if (preview) {
		index = order.indexOf(preview);
		order.splice(index, 1);
		mru = mru.filter((id) => id !== preview);
		delete tabs[preview];
	} else {
		const anchor = group.activeTabId ? order.indexOf(group.activeTabId) : -1;
		index = clampIndex(ws, group, tab.pinned, options.index ?? (anchor >= 0 ? anchor + 1 : order.length));
	}
	order.splice(index, 0, tab.id);
	order = [...new Set(order)];
	const activeTabId = shouldActivate || !group.activeTabId || group.activeTabId === preview ? tab.id : group.activeTabId;
	const next: Group = { ...group, tabOrder: order, activeTabId, mru: activeTabId === tab.id ? touch(mru, tab.id) : [tab.id, ...mru] };
	return { ...ws, tabs, groups: { ...ws.groups, [group.id]: next }, activeGroupId: shouldActivate ? group.id : ws.activeGroupId };
}

export function promote(ws: Workspace, tabId: string): Workspace {
	const tab = ws.tabs[tabId];
	return tab?.kind === "file" && tab.preview ? withTab(ws, { ...tab, preview: false }) : ws;
}

function withoutTab(group: Group, tabId: string): Group {
	const order = group.tabOrder.filter((id) => id !== tabId);
	const mru = group.mru.filter((id) => id !== tabId && order.includes(id));
	let activeTabId = group.activeTabId;
	if (activeTabId === tabId) {
		const at = group.tabOrder.indexOf(tabId);
		activeTabId = mru.at(-1) ?? order[at] ?? order[at - 1];
	}
	return { id: group.id, tabOrder: order, mru, ...(activeTabId ? { activeTabId } : {}) };
}

function collapse(ws: Workspace, groupId: string): Workspace {
	const group = ws.groups[groupId];
	if (!group || group.tabOrder.length > 0) return ws;
	const root = removeLeaf(ws.root, groupId);
	if (!root) return ws;
	const groups = { ...ws.groups };
	delete groups[groupId];
	return {
		...ws,
		root,
		groups,
		activeGroupId: ws.activeGroupId === groupId ? (siblingOf(ws.root, groupId) ?? leaves(root)[0]!) : ws.activeGroupId,
	};
}

export function closeTab(ws: Workspace, tabId: string, { forget = false }: { forget?: boolean } = {}): Workspace {
	const group = groupOf(ws, tabId);
	const tab = ws.tabs[tabId];
	if (!group || !tab) return ws;
	const tabs = { ...ws.tabs };
	delete tabs[tabId];
	// Ephemeral read-only `lsp-target` tabs are always auto-forgotten across both `closeTab` and `closeOthers` (`RFC-011` §4.3.2 #2).
	const shouldForget = forget || tab.kind === "lsp-target";
	const closed = shouldForget
		? ws.closed
		: [...ws.closed, { tab, groupId: group.id, index: group.tabOrder.indexOf(tabId) }].slice(-CLOSED_LIMIT);
	return collapse({ ...withGroup(ws, withoutTab(group, tabId)), tabs, closed }, group.id);
}

export function closeOthers(ws: Workspace, tabId: string): Workspace {
	const group = groupOf(ws, tabId);
	if (!group) return ws;
	let next = activate(ws, tabId);
	for (const id of group.tabOrder) if (id !== tabId && !ws.tabs[id]?.pinned) next = closeTab(next, id);
	return next;
}

export function reopenClosed(ws: Workspace, usable: (tab: WorkspaceTab) => boolean = () => true): Workspace {
	const closed = [...ws.closed];
	while (closed.length > 0) {
		const entry = closed.pop()!;
		if (ws.tabs[entry.tab.id] || !usable(entry.tab)) continue;
		const groupId = ws.groups[entry.groupId] ? entry.groupId : ws.activeGroupId;
		return addTab({ ...ws, closed }, entry.tab, { groupId, ...(groupId === entry.groupId ? { index: entry.index } : {}) });
	}
	return closed.length === ws.closed.length ? ws : { ...ws, closed };
}

export function moveTab(ws: Workspace, tabId: string, toGroupId: string, index?: number): Workspace {
	const from = groupOf(ws, tabId);
	const tab = ws.tabs[tabId];
	const target = ws.groups[toGroupId];
	if (!from || !tab || !target) return ws;
	if (from.id === toGroupId) {
		const order = from.tabOrder.filter((id) => id !== tabId);
		order.splice(clampIndex(ws, { ...from, tabOrder: order }, tab.pinned, index ?? from.tabOrder.indexOf(tabId)), 0, tabId);
		return activate(withGroup(ws, { ...from, tabOrder: order }), tabId);
	}
	let next = withGroup(ws, withoutTab(from, tabId));
	const anchor = target.activeTabId ? target.tabOrder.indexOf(target.activeTabId) + 1 : target.tabOrder.length;
	const order = [...target.tabOrder];
	order.splice(clampIndex(next, target, tab.pinned, index ?? anchor), 0, tabId);
	next = {
		...withGroup(next, { ...target, tabOrder: order, activeTabId: tabId, mru: touch(target.mru, tabId) }),
		activeGroupId: toGroupId,
	};
	return collapse(next, from.id);
}

export function splitTab(ws: Workspace, tabId: string, targetGroupId: string, side: Side, groupId = newId("g")): Workspace {
	const from = groupOf(ws, tabId);
	if (!from || !ws.groups[targetGroupId] || (from.id === targetGroupId && from.tabOrder.length === 1)) return ws;
	return moveTab(
		{
			...ws,
			root: placeBeside(ws.root, groupId, targetGroupId, side),
			groups: { ...ws.groups, [groupId]: { id: groupId, tabOrder: [], mru: [] } },
		},
		tabId,
		groupId,
		0,
	);
}

export function setPinned(ws: Workspace, tabId: string, pinned: boolean): Workspace {
	const tab = ws.tabs[tabId];
	const group = groupOf(ws, tabId);
	if (!tab || !group || tab.pinned === pinned) return ws;
	const next = withTab(ws, { ...tab, pinned, ...(tab.kind === "file" && pinned ? { preview: false } : {}) } as WorkspaceTab);
	const order = group.tabOrder.filter((id) => id !== tabId);
	order.splice(order.filter((id) => next.tabs[id]?.pinned).length, 0, tabId);
	return withGroup(next, { ...group, tabOrder: order });
}

export const setSplitRatio = (ws: Workspace, path: TreePath, ratio: number): Workspace => ({ ...ws, root: setRatio(ws.root, path, ratio) });

export function setPanes(ws: Workspace, tabId: string, panes: PaneTree | null, focused?: string): Workspace {
	const tab = ws.tabs[tabId];
	if (tab?.kind !== "terminal") return ws;
	if (!panes) return closeTab(ws, tabId, { forget: true });
	const ids = paneLeaves(panes);
	const focus = focused && ids.includes(focused) ? focused : ids.includes(tab.focused) ? tab.focused : ids[0]!;
	return withTab(ws, { ...tab, panes, focused: focus });
}

export function focusPane(ws: Workspace, terminalId: string): Workspace {
	const tab = tabOfTerminal(ws, terminalId);
	return tab ? activate(tab.focused === terminalId ? ws : withTab(ws, { ...tab, focused: terminalId }), tab.id) : ws;
}

export function removeTerminal(ws: Workspace, terminalId: string): Workspace {
	const tab = tabOfTerminal(ws, terminalId);
	if (!tab) return ws;
	const rest = removePane(tab.panes, terminalId);
	return rest ? setPanes(ws, tab.id, rest.tree, tab.focused === terminalId ? rest.successor : tab.focused) : setPanes(ws, tab.id, null);
}

const filterClosed = (ws: Workspace, keep: (tab: WorkspaceTab) => boolean): Workspace => {
	const closed = ws.closed.filter((entry) => keep(entry.tab));
	return closed.length === ws.closed.length ? ws : { ...ws, closed };
};

export function pruneTerminals(ws: Workspace, exists: (terminalId: string) => boolean): Workspace {
	let next = ws;
	for (const id of allTerminals(ws)) if (!exists(id)) next = removeTerminal(next, id);
	return filterClosed(next, (tab) => tabTerminals(tab).every(exists));
}

export function pruneAgents(ws: Workspace, exists: (agentId: string) => boolean): Workspace {
	const next = dropTabs(ws, (tab) => (tab.kind === "agent" || tab.kind === "browser") && !exists(tab.agentId));
	return filterClosed(next, (tab) => (tab.kind !== "agent" && tab.kind !== "browser") || exists(tab.agentId));
}

export function dropTabs(ws: Workspace, drop: (tab: WorkspaceTab) => boolean): Workspace {
	let next = ws;
	for (const tab of Object.values(ws.tabs)) if (drop(tab)) next = closeTab(next, tab.id, { forget: true });
	return next;
}

export function replaceTab(ws: Workspace, tabId: string, replacement: WorkspaceTab, options: { activate?: boolean } = {}): Workspace {
	const group = groupOf(ws, tabId);
	if (!group) return addTab(ws, replacement, { activate: options.activate ?? true });
	const shouldActivate = options.activate ?? group.activeTabId === tabId;
	if (tabId === replacement.id) return shouldActivate ? activate(ws, replacement.id) : ws;
	const withReplacement = addTab(ws, replacement, { groupId: group.id, index: group.tabOrder.indexOf(tabId), activate: shouldActivate });
	const withoutOld = closeTab(withReplacement, tabId, { forget: true });
	return shouldActivate ? activate(withoutOld, replacement.id) : withoutOld;
}

export function storeWorkspace(ws: Workspace): StoredWorkspace {
	const kept = dropTabs(ws, (t) => t.kind === "diff" || t.kind === "lsp-target" || t.kind === "desktop" || t.kind === "draft");
	return { root: kept.root, groups: groupOrder(kept), tabs: Object.values(kept.tabs), activeGroupId: kept.activeGroupId };
}

function parseTab(value: unknown): WorkspaceTab | undefined {
	if (!value || typeof value !== "object") return undefined;
	const tab = value as Record<string, unknown>;
	const pinned = tab.pinned === true;
	if (tab.kind === "terminal" && typeof tab.id === "string") {
		const panes = parsePanes(tab.panes);
		if (!panes) return undefined;
		const ids = paneLeaves(panes);
		const focused = typeof tab.focused === "string" && ids.includes(tab.focused) ? tab.focused : ids[0]!;
		return { kind: "terminal", id: tab.id, panes, focused, pinned };
	}
	if (tab.kind === "file" && typeof tab.path === "string" && tab.path.startsWith("/"))
		return { ...fileTab(tab.path, tab.preview === true), pinned };
	if (tab.kind === "agent" && typeof tab.agentId === "string" && tab.agentId.length > 0) return { ...agentTab(tab.agentId), pinned };
	if (tab.kind === "browser" && typeof tab.agentId === "string" && tab.agentId.length > 0) return { ...browserTab(tab.agentId), pinned };
	if (tab.kind === "desktop" && typeof tab.nodeId === "string" && tab.nodeId.length > 0) {
		return { ...desktopTab(tab.nodeId, typeof tab.displayId === "string" ? tab.displayId : undefined), pinned };
	}
	return undefined;
}

export function restoreWorkspace(value: unknown): Workspace | undefined {
	if (!value || typeof value !== "object") return undefined;
	const stored = value as Record<string, unknown>;
	const root = parseTree(stored.root);
	if (!root || !Array.isArray(stored.groups) || !Array.isArray(stored.tabs)) return undefined;
	const tabs: Record<string, WorkspaceTab> = {};
	const terminals = new Set<string>();
	for (const item of stored.tabs) {
		const tab = parseTab(item);
		if (!tab || tabs[tab.id] || tabTerminals(tab).some((id) => terminals.has(id))) continue;
		for (const id of tabTerminals(tab)) terminals.add(id);
		tabs[tab.id] = tab;
	}
	const groups: Record<string, Group> = {};
	const placed = new Set<string>();
	const normalizeStoredTabId = (id: unknown): string | undefined => {
		if (typeof id !== "string") return undefined;
		if (id.startsWith("file:")) return fileTabId(id.slice(5));
		return id;
	};
	for (const item of stored.groups as unknown[]) {
		if (!item || typeof item !== "object") continue;
		const group = item as Record<string, unknown>;
		if (typeof group.id !== "string" || !Array.isArray(group.tabOrder)) continue;
		const order: string[] = [];
		for (const rawId of group.tabOrder as unknown[]) {
			const id = normalizeStoredTabId(rawId);
			if (id && tabs[id] && !placed.has(id)) {
				placed.add(id);
				order.push(id);
			}
		}
		const pinnedFirst = [...order.filter((id) => tabs[id]!.pinned), ...order.filter((id) => !tabs[id]!.pinned)];
		const mru: string[] = [];
		if (Array.isArray(group.mru)) {
			for (const rawId of group.mru as unknown[]) {
				const id = normalizeStoredTabId(rawId);
				if (id && pinnedFirst.includes(id) && !mru.includes(id)) mru.push(id);
			}
		}
		const normalizedActive = normalizeStoredTabId(group.activeTabId);
		const active = normalizedActive && pinnedFirst.includes(normalizedActive) ? normalizedActive : (mru.at(-1) ?? pinnedFirst[0]);
		groups[group.id] = { id: group.id, tabOrder: pinnedFirst, mru, ...(active ? { activeTabId: active } : {}) };
	}
	for (const id of Object.keys(tabs)) if (!placed.has(id)) delete tabs[id];
	const leafIds = leaves(root);
	if (leafIds.some((id) => !groups[id])) return undefined;
	for (const id of Object.keys(groups)) if (!leafIds.includes(id)) delete groups[id];
	let ws: Workspace = {
		root,
		groups,
		tabs,
		activeGroupId: typeof stored.activeGroupId === "string" && groups[stored.activeGroupId] ? stored.activeGroupId : leafIds[0]!,
		closed: [],
	};
	for (const id of leafIds) ws = collapse(ws, id);
	return ws;
}
