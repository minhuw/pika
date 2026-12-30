import { storageKey } from "../../lib/storage";
import {
	activate,
	activeTab,
	addTab,
	agentTab,
	agentTabId,
	allAgents,
	allTerminals,
	closeTab,
	createWorkspace,
	type DiffTab,
	type DraftTab,
	draftTab,
	type FileTab,
	focusPane,
	groupOf,
	type LspTargetTabSpec,
	pruneAgents,
	pruneTerminals,
	removeTerminal,
	replaceTab,
	restoreWorkspace,
	splitTab,
	storeWorkspace,
	tabOfAgent,
	tabOfTerminal,
	terminalTab,
	type Workspace,
	type WorkspaceTab,
} from "./model";
import { placeOpen } from "./placement";

export const OTHER = "other:";
export const WORKSPACE_KEY_PREFIX = "pika.nodes.workspace.";
export const WORKSPACE_VERSION = 2;

export interface FocusRequest {
	serial: number;
	place: string;
	tabId: string;
	terminalId?: string;
}

export interface WorkspacesSnapshot {
	layouts: ReadonlyMap<string, Workspace>;
	active?: string;
	focus?: FocusRequest;
}

export interface OpenOptions {
	sourceGroupId?: string;
	focus?: boolean;
}

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

const storage = (): Storage | undefined => {
	try {
		return globalThis.localStorage;
	} catch {
		return undefined;
	}
};

interface RelocateAgentArgs {
	fromPlace: string;
	fromTabId: string;
	toPlace: string;
	agentId: string;
	mountKey: string;
	samePlaceActivate: boolean;
	crossPlaceActivate: boolean;
	fromLayout: Workspace | undefined;
	hasSource: boolean;
}

/** Per-node workspace layouts (one per worktree place or "Other"), persisted in `localStorage`. */
export class NodeWorkspaces {
	readonly node: string;
	#layouts = new Map<string, Workspace>();
	#active: string | undefined;
	#known = new Set<string>();
	#knownAgents = new Set<string>();
	#focus: FocusRequest | undefined;
	#serial = 0;
	#pending = 0;
	#listed = false;
	#agentsListed = false;
	#restored = new Set<string>();
	#listeners = new Set<() => void>();
	#snapshot: WorkspacesSnapshot;
	#storage: Storage | undefined;

	constructor(node: string, options: { storage?: Storage | undefined } = {}) {
		this.node = node;
		this.#storage = "storage" in options ? options.storage : storage();
		this.#load();
		this.#snapshot = this.#make();
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getSnapshot = (): WorkspacesSnapshot => this.#snapshot;
	get key(): string {
		return storageKey(`${WORKSPACE_KEY_PREFIX}${this.node}`);
	}
	get active(): string | undefined {
		return this.#active;
	}
	layout = (place: string): Workspace => this.#layouts.get(place) ?? createWorkspace();
	know = (terminalId: string): void => {
		this.#known.add(terminalId);
	};
	knowAgent = (agentId: string): void => {
		this.#knownAgents.add(agentId);
	};
	restoredFiles = (): ReadonlySet<string> => this.#restored;
	opened = (tabId: string): void => {
		this.#restored.delete(tabId);
	};
	placeOf = (terminalId: string): string | undefined => this.#findPlace((ws) => tabOfTerminal(ws, terminalId));
	placeOfAgent = (agentId: string): string | undefined => this.#findPlace((ws) => tabOfAgent(ws, agentId));

	setActive(place: string): void {
		if (this.#active === place) return;
		this.#active = place;
		this.#commit();
	}

	update(place: string, change: (ws: Workspace) => Workspace, focus?: { tabId: string; terminalId?: string }): void {
		const before = this.layout(place);
		const after = change(before);
		if (after === before && !focus) return;
		this.#layouts.set(place, after);
		if (focus) this.#focus = { serial: ++this.#serial, place, ...focus };
		this.#commit();
	}

	requestFocus(place: string, tabId: string, terminalId?: string): void {
		this.#focus = { serial: ++this.#serial, place, tabId, ...(terminalId ? { terminalId } : {}) };
		this.#emit();
	}

	holdNewTerminals(): () => void {
		this.#pending++;
		let done = false;
		return () => {
			if (done) return;
			done = true;
			this.#pending--;
		};
	}

	#reconcileKind(
		items: readonly { id: string; place: string; keepOnFirst: boolean; skipAutoAdd: boolean }[],
		first: boolean,
		known: Set<string>,
		prune: (ws: Workspace, exists: (id: string) => boolean) => Workspace,
		extractAll: (ws: Workspace) => string[],
		makeTab: (id: string) => WorkspaceTab,
		autoAdd: boolean,
		skipPrune = false,
	): void {
		const live = new Set(items.filter((item) => !first || item.keepOnFirst).map((item) => item.id));
		let changed = false;
		if (!skipPrune) {
			for (const [place, ws] of this.#layouts) {
				const pruned = prune(ws, (id) => live.has(id));
				if (pruned !== ws) {
					this.#layouts.set(place, pruned);
					changed = true;
				}
			}
			for (const id of [...known]) {
				if (!live.has(id)) {
					known.delete(id);
					changed = true;
				}
			}
		}
		for (const id of [...this.#layouts.values()].flatMap(extractAll)) {
			if (!known.has(id)) {
				known.add(id);
				changed = true;
			}
		}
		if (autoAdd) {
			for (const { id, place, skipAutoAdd } of [...items].reverse()) {
				if (known.has(id) || skipAutoAdd) continue;
				known.add(id);
				this.#layouts.set(place, addTab(this.layout(place), makeTab(id), { activate: false }));
				changed = true;
			}
		}
		if (changed) this.#commit();
	}

	reconcile(terminals: readonly { terminalId: string; place: string; exited?: boolean; keepExited?: boolean }[], listed: boolean): void {
		if (!listed) return;
		const first = !this.#listed;
		this.#listed = true;
		const items = terminals.map((t) => ({
			id: t.terminalId,
			place: t.place,
			keepOnFirst: !(t.exited && !t.keepExited),
			skipAutoAdd: Boolean(t.exited),
		}));
		this.#reconcileKind(items, first, this.#known, pruneTerminals, allTerminals, (id) => terminalTab(id), this.#pending === 0);
	}

	reconcileAgents(
		agents: readonly { agentId: string; place: string; exited?: boolean; spawning?: boolean }[],
		listed: boolean,
		options: { truncated?: boolean } = {},
	): void {
		if (!listed) return;
		const first = !this.#agentsListed;
		this.#agentsListed = true;
		const items = agents.map((a) => ({
			id: a.agentId,
			place: a.place,
			keepOnFirst: !a.exited,
			skipAutoAdd: Boolean(a.exited || a.spawning),
		}));
		this.#reconcileKind(items, first, this.#knownAgents, pruneAgents, allAgents, (id) => agentTab(id), true, options.truncated === true);
	}

	#findPlace(match: (ws: Workspace) => unknown): string | undefined {
		for (const [place, ws] of this.#layouts) if (match(ws)) return place;
		return undefined;
	}

	#tabFocusState(place: string, tabId: string) {
		const layout = this.#layouts.get(place);
		const tab = layout?.tabs[tabId];
		const group = layout ? groupOf(layout, tabId) : undefined;
		const wasActiveInGroup = Boolean(group && group.activeTabId === tabId);
		const wasActive = Boolean(layout && group && this.#active === place && layout.activeGroupId === group.id && wasActiveInGroup);
		return { layout, tab, wasActiveInGroup, wasActive };
	}

	#closeAgentElsewhere(agentId: string, exceptPlace: string): void {
		const elsewhere = this.placeOfAgent(agentId);
		if (elsewhere && elsewhere !== exceptPlace) {
			this.#layouts.set(elsewhere, closeTab(this.#layouts.get(elsewhere)!, agentTabId(agentId), { forget: true }));
		}
	}

	#relocateAgentTab(args: RelocateAgentArgs): void {
		const { fromPlace, fromTabId, toPlace, agentId, mountKey, samePlaceActivate, crossPlaceActivate, fromLayout, hasSource } = args;
		const nextTab = agentTab(agentId, mountKey);
		if (fromPlace === toPlace) {
			const current = this.layout(toPlace);
			const nextWs = hasSource
				? replaceTab(current, fromTabId, nextTab, { activate: samePlaceActivate })
				: addTab(current, nextTab, { activate: crossPlaceActivate });
			this.#layouts.set(toPlace, nextWs);
			return;
		}
		if (fromLayout?.tabs[fromTabId]) this.#layouts.set(fromPlace, closeTab(fromLayout, fromTabId, { forget: true }));
		const targetLayout = this.layout(toPlace);
		const existing = tabOfAgent(targetLayout, agentId);
		if (existing) {
			const upgraded: Workspace =
				existing.mountKey === mountKey
					? targetLayout
					: { ...targetLayout, tabs: { ...targetLayout.tabs, [existing.id]: { ...existing, mountKey } } };
			this.#layouts.set(toPlace, crossPlaceActivate ? activate(upgraded, existing.id) : upgraded);
		} else {
			this.#layouts.set(toPlace, addTab(targetLayout, nextTab, { activate: crossPlaceActivate }));
		}
	}

	revealAgent(place: string, agentId: string, { focus = true }: { focus?: boolean } = {}): void {
		this.#knownAgents.add(agentId);
		const tabId = agentTabId(agentId);
		this.#closeAgentElsewhere(agentId, place);
		this.update(place, (ws) => {
			const existing = tabOfAgent(ws, agentId);
			return existing ? activate(ws, existing.id) : addTab(ws, agentTab(agentId));
		});
		this.#active = place;
		if (focus) this.#focus = { serial: ++this.#serial, place, tabId };
		this.#commit();
	}

	openDraft(place: string, initialCwd?: string, initialWorkspaceId?: string): DraftTab {
		const current = this.layout(place);
		const active = activeTab(current);
		const tab =
			active?.kind === "draft" && active.initialCwd === initialCwd && active.initialWorkspaceId === initialWorkspaceId
				? active
				: draftTab(initialCwd, undefined, undefined, initialWorkspaceId);
		if (tab !== active) this.#layouts.set(place, addTab(current, tab));
		this.#active = place;
		this.#focus = { serial: ++this.#serial, place, tabId: tab.id };
		this.#commit();
		return tab;
	}

	replaceDraftWithAgent(
		draftPlace: string,
		draftTabId: string,
		targetPlace: string,
		agentId: string,
		options: { activate?: boolean; mountKey?: string; focus?: boolean } = {},
	): { found: boolean; wasActive: boolean } {
		this.#knownAgents.add(agentId);
		const { layout: fromLayout, tab: sourceTab, wasActiveInGroup, wasActive } = this.#tabFocusState(draftPlace, draftTabId);
		const mountKey =
			options.mountKey ??
			(sourceTab && (sourceTab.kind === "draft" || sourceTab.kind === "agent") ? (sourceTab.mountKey ?? sourceTab.id) : draftTabId);
		const shouldActivate = options.activate ?? (sourceTab ? wasActive : true);
		const shouldFocus = options.focus ?? shouldActivate;
		this.#closeAgentElsewhere(agentId, targetPlace);
		this.#relocateAgentTab({
			fromPlace: draftPlace,
			fromTabId: draftTabId,
			toPlace: targetPlace,
			agentId,
			mountKey,
			samePlaceActivate: options.activate ?? wasActiveInGroup,
			crossPlaceActivate: shouldActivate,
			fromLayout,
			hasSource: Boolean(sourceTab),
		});
		if (shouldActivate) this.#active = targetPlace;
		if (shouldFocus) this.#focus = { serial: ++this.#serial, place: targetPlace, tabId: agentTabId(agentId) };
		this.#commit();
		return { found: Boolean(sourceTab), wasActive };
	}

	/** Moves an agent tab to `targetPlace` (or confirms its active status in place) while preserving `mountKey`. */
	moveAgentTabToPlace(agentId: string, targetPlace?: string): { found: boolean; wasActive: boolean; place?: string } {
		this.#knownAgents.add(agentId);
		const currentPlace = this.placeOfAgent(agentId);
		if (!currentPlace) return { found: false, wasActive: false };
		const tabId = agentTabId(agentId);
		const { layout: fromLayout, tab, wasActiveInGroup, wasActive } = this.#tabFocusState(currentPlace, tabId);
		const destPlace = targetPlace ?? currentPlace;
		if (currentPlace === destPlace) return { found: true, wasActive, place: destPlace };
		const mountKey = tab?.kind === "agent" ? (tab.mountKey ?? tab.id) : tabId;
		this.#closeAgentElsewhere(agentId, destPlace);
		this.#relocateAgentTab({
			fromPlace: currentPlace,
			fromTabId: tabId,
			toPlace: destPlace,
			agentId,
			mountKey,
			samePlaceActivate: wasActiveInGroup,
			crossPlaceActivate: wasActive,
			fromLayout,
			hasSource: true,
		});
		if (wasActive) this.#active = destPlace;
		this.#commit();
		return { found: true, wasActive, place: destPlace };
	}

	revertPendingAgentToDraft(pendingAgentId: string, restoredDraft: DraftTab): { found: boolean; wasActive: boolean; place?: string } {
		this.#knownAgents.delete(pendingAgentId);
		const currentPlace = this.placeOfAgent(pendingAgentId);
		if (!currentPlace) return { found: false, wasActive: false };
		const pendingTabId = agentTabId(pendingAgentId);
		const { layout: currentLayout, tab: pendingTab, wasActiveInGroup, wasActive } = this.#tabFocusState(currentPlace, pendingTabId);
		const fallbackMount = restoredDraft.mountKey ?? restoredDraft.id;
		const stableMountKey = pendingTab?.kind === "agent" ? (pendingTab.mountKey ?? fallbackMount) : fallbackMount;
		this.#layouts.set(
			currentPlace,
			replaceTab(currentLayout!, pendingTabId, { ...restoredDraft, mountKey: stableMountKey }, { activate: wasActiveInGroup }),
		);
		this.#commit();
		return { found: true, wasActive, place: currentPlace };
	}

	reveal(place: string, terminalId: string, { focus = true }: { focus?: boolean } = {}): void {
		this.#known.add(terminalId);
		const elsewhere = this.placeOf(terminalId);
		if (elsewhere && elsewhere !== place) this.#layouts.set(elsewhere, removeTerminal(this.#layouts.get(elsewhere)!, terminalId));
		let tabId = "";
		this.update(place, (ws) => {
			const existing = tabOfTerminal(ws, terminalId);
			if (existing) {
				tabId = existing.id;
				return focusPane(ws, terminalId);
			}
			const tab = terminalTab(terminalId);
			tabId = tab.id;
			return addTab(ws, tab);
		});
		this.#active = place;
		if (focus) this.#focus = { serial: ++this.#serial, place, tabId, terminalId };
		this.#commit();
	}

	openEditor(place: string, tab: FileTab | DiffTab | LspTargetTabSpec, options: OpenOptions = {}): string {
		let groupId = "";
		this.update(place, (ws) => {
			const placement = placeOpen(ws, options.sourceGroupId ?? ws.activeGroupId, tab.id);
			const before = ws.activeGroupId;
			let next: Workspace;
			if ("groupId" in placement) next = addTab(ws, tab, { groupId: placement.groupId });
			else {
				next = splitTab(addTab(ws, tab, { groupId: placement.splitRightOf }), tab.id, placement.splitRightOf, "right");
				const source = ws.groups[placement.splitRightOf]!;
				if (source.activeTabId) next = activate(next, source.activeTabId);
			}
			groupId = Object.values(next.groups).find((group) => group.tabOrder.includes(tab.id))!.id;
			next = activate(next, tab.id);
			return options.focus ? next : { ...next, activeGroupId: ws.groups[before] && next.groups[before] ? before : next.activeGroupId };
		});
		if (options.focus) this.requestFocus(place, tab.id);
		return groupId;
	}

	failedToOpen(tabId: string): void {
		if (!this.#restored.delete(tabId)) return;
		for (const [place, ws] of this.#layouts) {
			if (ws.tabs[tabId]) this.#layouts.set(place, closeTab(ws, tabId, { forget: true }));
		}
		this.#commit();
	}

	#load(): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(this.#storage?.getItem(this.key) ?? "null");
		} catch {
			return;
		}
		if (!parsed || typeof parsed !== "object") return;
		const stored = parsed as Record<string, unknown>;
		if (stored.version !== WORKSPACE_VERSION) return;
		if (stored.layouts && typeof stored.layouts === "object") {
			for (const [place, value] of Object.entries(stored.layouts as Record<string, unknown>)) {
				const ws = restoreWorkspace(value);
				if (!ws) continue;
				this.#layouts.set(place, ws);
				for (const tab of Object.values(ws.tabs)) if (tab.kind === "file") this.#restored.add(tab.id);
			}
		}
		if (Array.isArray(stored.known)) for (const id of stored.known) if (typeof id === "string") this.#known.add(id);
		if (typeof stored.active === "string") this.#active = stored.active;
	}

	#save(): void {
		const layouts: Record<string, unknown> = {};
		for (const [place, ws] of this.#layouts) layouts[place] = storeWorkspace(ws);
		try {
			this.#storage?.setItem(
				this.key,
				JSON.stringify({ version: WORKSPACE_VERSION, ...(this.#active ? { active: this.#active } : {}), known: [...this.#known], layouts }),
			);
		} catch {}
	}

	#make(): WorkspacesSnapshot {
		return {
			layouts: new Map(this.#layouts),
			...(this.#active ? { active: this.#active } : {}),
			...(this.#focus ? { focus: this.#focus } : {}),
		};
	}

	#commit(): void {
		this.#save();
		this.#emit();
	}

	#emit(): void {
		this.#snapshot = this.#make();
		for (const listener of this.#listeners) listener();
	}
}

export class WorkspaceHub {
	#stores = new Map<string, NodeWorkspaces>();
	#version = 0;
	#listeners = new Set<() => void>();
	#storage: Storage | undefined;

	constructor(options: { storage?: Storage | undefined } = {}) {
		this.#storage = "storage" in options ? options.storage : storage();
	}

	get(node: string): NodeWorkspaces {
		let store = this.#stores.get(node);
		if (!store) {
			store = new NodeWorkspaces(node, { storage: this.#storage });
			store.subscribe(() => {
				this.#version++;
				for (const listener of [...this.#listeners]) listener();
			});
			this.#stores.set(node, store);
		}
		return store;
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getVersion = (): number => this.#version;
}
