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
	draftTab,
	focusPane,
	groupOf,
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
	type DiffTab,
	type DraftTab,
	type FileTab,
	type Workspace,
} from "./model";
import { placeOpen } from "./placement";

/** The place of a node's terminals that are in none of its listed worktrees (the rail's "Other" card). */
export const OTHER = "other:";

export const WORKSPACE_KEY_PREFIX = "pika.nodes.workspace.";
/** Version 2 keys workspaces by place (`places.ts`); version 1 layouts, by project path, are dropped. */
export const WORKSPACE_VERSION = 2;

/** Something on screen to take focus once it shows: a tab, and in a terminal tab, one pane. */
export interface FocusRequest {
	serial: number;
	place: string;
	tabId: string;
	terminalId?: string;
}

export interface WorkspacesSnapshot {
	/** Each place's workspace, by place (`placeKey`: checkout id and worktree path; or `OTHER`). */
	layouts: ReadonlyMap<string, Workspace>;
	/** The place on screen. */
	active?: string;
	focus?: FocusRequest;
}

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

const storage = (): Storage | undefined => {
	try {
		return globalThis.localStorage;
	} catch {
		return undefined;
	}
};

export interface OpenOptions {
	/** The group it is opened from (the terminal's group, for a link or the bridge); the active group by default. */
	sourceGroupId?: string;
	/** Focus the editor once it shows; otherwise focus stays where it is. */
	focus?: boolean;
}

/**
 * One node's workspaces, one per place (a worktree of a checkout, or "Other"), kept in `localStorage` per node. It
 * also remembers which of the node's terminals it has placed, so a terminal whose tab was closed is not given a new
 * one: only terminals new to this browser get a tab of their own.
 */
export class NodeWorkspaces {
	readonly node: string;
	#layouts = new Map<string, Workspace>();
	#active: string | undefined;
	#known = new Set<string>();
	#knownAgents = new Set<string>();
	#focus: FocusRequest | undefined;
	#serial = 0;
	#pending = 0;
	/** Whether the node has listed its terminals since this store was made (restored layouts are pruned then). */
	#listed = false;
	#agentsListed = false;
	/** File tabs read back from storage that have not opened yet: one that fails to is dropped. */
	#restored = new Set<string>();
	#listeners = new Set<() => void>();
	#snapshot: WorkspacesSnapshot;
	#storage: Storage | undefined;

	constructor(node: string, options: { storage?: Storage } = {}) {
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

	/** A place's workspace, new and empty the first time. */
	layout(place: string): Workspace {
		return this.#layouts.get(place) ?? createWorkspace();
	}

	get active(): string | undefined {
		return this.#active;
	}

	setActive(place: string): void {
		if (this.#active === place) return;
		this.#active = place;
		this.#commit();
	}

	/** Changes a place's workspace; `focus` asks for a tab (and pane) to take focus once it shows. */
	update(place: string, change: (ws: Workspace) => Workspace, focus?: { tabId: string; terminalId?: string }): void {
		const before = this.layout(place);
		const after = change(before);
		if (after === before && !focus) return;
		this.#layouts.set(place, after);
		if (focus) this.#focus = { serial: ++this.#serial, place, ...focus };
		this.#commit();
	}

	/** Asks for focus on a tab that is already there. */
	requestFocus(place: string, tabId: string, terminalId?: string): void {
		this.#focus = { serial: ++this.#serial, place, tabId, ...(terminalId ? { terminalId } : {}) };
		this.#emit();
	}

	/** While a terminal this window asked for is being created, its arrival does not give it a tab of its own. */
	holdNewTerminals(): () => void {
		this.#pending++;
		let done = false;
		return () => {
			if (done) return;
			done = true;
			this.#pending--;
		};
	}

	/** A terminal this window placed itself (a pane it split, or a new terminal it put in a tab). */
	know(terminalId: string): void {
		this.#known.add(terminalId);
	}

	/**
	 * The node's terminals now, each with its place. Once the node has listed them (`listed`), terminals that are
	 * gone leave every workspace (on the first listing, exited ones too, but for those that `keepExited`, a setup
	 * script's: a restored layout keeps live panes only); terminals new to this browser get a tab in their place's
	 * active group, shown only where the group had nothing.
	 */
	reconcile(terminals: readonly { terminalId: string; place: string; exited?: boolean; keepExited?: boolean }[], listed: boolean): void {
		if (!listed) return;
		const first = !this.#listed;
		this.#listed = true;
		const live = new Set(terminals.filter((item) => !(first && item.exited && !item.keepExited)).map((item) => item.terminalId));
		let changed = false;
		for (const [place, ws] of this.#layouts) {
			const pruned = pruneTerminals(ws, (id) => live.has(id));
			if (pruned !== ws) {
				this.#layouts.set(place, pruned);
				changed = true;
			}
		}
		for (const id of [...this.#known]) {
			if (live.has(id)) continue;
			this.#known.delete(id);
			changed = true;
		}
		for (const id of [...this.#layouts.values()].flatMap(allTerminals)) {
			if (this.#known.has(id)) continue;
			this.#known.add(id);
			changed = true;
		}
		if (this.#pending === 0) {
			// Oldest first, so the newest ends up after the others.
			for (const { terminalId, place, exited } of [...terminals].reverse()) {
				if (this.#known.has(terminalId) || exited) continue;
				this.#known.add(terminalId);
				this.#layouts.set(place, addTab(this.layout(place), terminalTab(terminalId), { activate: false }));
				changed = true;
			}
		}
		if (changed) this.#commit();
	}

	/** The place whose workspace shows `terminalId`, if any. */
	placeOf(terminalId: string): string | undefined {
		for (const [place, ws] of this.#layouts) if (tabOfTerminal(ws, terminalId)) return place;
		return undefined;
	}

	/** The place whose workspace shows `agentId`, if any. */
	placeOfAgent(agentId: string): string | undefined {
		for (const [place, ws] of this.#layouts) if (tabOfAgent(ws, agentId)) return place;
		return undefined;
	}

	knowAgent(agentId: string): void {
		this.#knownAgents.add(agentId);
	}

	reconcileAgents(agents: readonly { agentId: string; place: string; exited?: boolean }[], listed: boolean): void {
		if (!listed) return;
		const first = !this.#agentsListed;
		this.#agentsListed = true;
		const live = new Set(agents.filter((item) => !(first && item.exited)).map((item) => item.agentId));
		let changed = false;
		for (const [place, ws] of this.#layouts) {
			const pruned = pruneAgents(ws, (id) => live.has(id));
			if (pruned !== ws) {
				this.#layouts.set(place, pruned);
				changed = true;
			}
		}
		for (const id of [...this.#knownAgents]) {
			if (live.has(id)) continue;
			this.#knownAgents.delete(id);
			changed = true;
		}
		for (const id of [...this.#layouts.values()].flatMap(allAgents)) {
			if (this.#knownAgents.has(id)) continue;
			this.#knownAgents.add(id);
			changed = true;
		}
		for (const { agentId, place, exited } of [...agents].reverse()) {
			if (this.#knownAgents.has(agentId) || exited || agentId.startsWith("pending:")) continue;
			this.#knownAgents.add(agentId);
			this.#layouts.set(place, addTab(this.layout(place), agentTab(agentId), { activate: false }));
			changed = true;
		}
		if (changed) this.#commit();
	}

	revealAgent(place: string, agentId: string, { focus = true }: { focus?: boolean } = {}): void {
		this.#knownAgents.add(agentId);
		const elsewhere = this.placeOfAgent(agentId);
		const tabId = agentTabId(agentId);
		if (elsewhere && elsewhere !== place) {
			this.#layouts.set(elsewhere, closeTab(this.#layouts.get(elsewhere)!, tabId, { forget: true }));
		}
		this.update(place, (ws) => {
			const existing = tabOfAgent(ws, agentId);
			if (existing) return activate(ws, existing.id);
			return addTab(ws, agentTab(agentId));
		});
		this.#active = place;
		if (focus) this.#focus = { serial: ++this.#serial, place, tabId };
		this.#commit();
	}

	/** Opens a transient Draft Thread tab in `place` (reusing the active draft tab if already open for the same path). */
	openDraft(place: string, initialCwd?: string): DraftTab {
		const current = this.layout(place);
		const active = activeTab(current);
		if (active?.kind === "draft" && active.initialCwd === initialCwd) {
			this.#active = place;
			this.#focus = { serial: ++this.#serial, place, tabId: active.id };
			this.#commit();
			return active;
		}
		const tab = draftTab(initialCwd);
		this.#layouts.set(place, addTab(current, tab));
		this.#active = place;
		this.#focus = { serial: ++this.#serial, place, tabId: tab.id };
		this.#commit();
		return tab;
	}

	/**
	 * Replaces a submitted Draft Thread tab (or pending speculative Agent tab) with `agentId`,
	 * preserving `mountKey` for 0-unmount `<ThreadTabShell>` transitions and respecting active-tab
	 * focus (never yanking the user away if they switched tabs while spawning).
	 */
	replaceDraftWithAgent(
		draftPlace: string,
		draftTabId: string,
		targetPlace: string,
		agentId: string,
		options: { activate?: boolean; mountKey?: string; focus?: boolean } = {},
	): { found: boolean; wasActive: boolean } {
		this.#knownAgents.add(agentId);
		const tabId = agentTabId(agentId);
		const sourceLayout = this.#layouts.get(draftPlace);
		const sourceTab = sourceLayout?.tabs[draftTabId];
		const sourceGroup = sourceLayout ? groupOf(sourceLayout, draftTabId) : undefined;
		const wasActiveInGroup = Boolean(sourceGroup && sourceGroup.activeTabId === draftTabId);
		const wasActive = Boolean(
			sourceLayout &&
				sourceGroup &&
				this.#active === draftPlace &&
				sourceLayout.activeGroupId === sourceGroup.id &&
				wasActiveInGroup,
		);
		const stableMountKey =
			options.mountKey ??
			(sourceTab && (sourceTab.kind === "draft" || sourceTab.kind === "agent")
				? (sourceTab.mountKey ?? sourceTab.id)
				: draftTabId);
		const shouldActivate = options.activate ?? (sourceTab ? wasActive : true);
		const shouldFocus = options.focus ?? shouldActivate;

		const elsewhere = this.placeOfAgent(agentId);
		if (elsewhere && elsewhere !== targetPlace) {
			this.#layouts.set(elsewhere, closeTab(this.#layouts.get(elsewhere)!, tabId, { forget: true }));
		}

		const nextAgentTab = agentTab(agentId, stableMountKey);
		if (draftPlace === targetPlace) {
			const current = this.layout(targetPlace);
			const nextWs = sourceTab
				? replaceTab(current, draftTabId, nextAgentTab, { activate: options.activate ?? wasActiveInGroup })
				: addTab(current, nextAgentTab, { activate: shouldActivate });
			this.#layouts.set(targetPlace, nextWs);
		} else {
			if (sourceLayout?.tabs[draftTabId]) {
				this.#layouts.set(draftPlace, closeTab(sourceLayout, draftTabId, { forget: true }));
			}
			const targetLayout = this.layout(targetPlace);
			const existing = tabOfAgent(targetLayout, agentId);
			if (existing) {
				const upgraded: Workspace =
					existing.mountKey === stableMountKey
						? targetLayout
						: {
								...targetLayout,
								tabs: { ...targetLayout.tabs, [existing.id]: { ...existing, mountKey: stableMountKey } },
							};
				this.#layouts.set(targetPlace, shouldActivate ? activate(upgraded, existing.id) : upgraded);
			} else {
				this.#layouts.set(targetPlace, addTab(targetLayout, nextAgentTab, { activate: shouldActivate }));
			}
		}

		if (shouldActivate) {
			this.#active = targetPlace;
		}
		if (shouldFocus) {
			this.#focus = { serial: ++this.#serial, place: targetPlace, tabId };
		}
		this.#commit();
		return { found: Boolean(sourceTab), wasActive };
	}

	/**
	 * Atomically promotes a speculative `pending:<nonce>` AgentTab to `realAgentId`, preserving its
	 * `mountKey` and active-tab status. If the user closed the pending tab mid-spawn, marks `realAgentId`
	 * known without resurrecting a closed tab (`found: false`). If the user switched to another tab or place
	 * mid-spawn, promotes silently in place (`wasActive: false`) without yanking focus.
	 */
	promoteAgentTab(
		pendingAgentId: string,
		realAgentId: string,
		targetPlace?: string,
	): { found: boolean; wasActive: boolean; place?: string } {
		this.#knownAgents.add(realAgentId);
		const currentPlace = this.placeOfAgent(pendingAgentId);
		if (!currentPlace) {
			this.#knownAgents.delete(pendingAgentId);
			return { found: false, wasActive: false };
		}
		const currentLayout = this.#layouts.get(currentPlace)!;
		const pendingTabId = agentTabId(pendingAgentId);
		const pendingTab = currentLayout.tabs[pendingTabId];
		const group = groupOf(currentLayout, pendingTabId);
		const wasActiveInGroup = Boolean(group && group.activeTabId === pendingTabId);
		const wasActive = Boolean(
			group &&
				this.#active === currentPlace &&
				currentLayout.activeGroupId === group.id &&
				wasActiveInGroup,
		);
		const stableMountKey =
			pendingTab?.kind === "agent" ? (pendingTab.mountKey ?? pendingTab.id) : pendingTabId;
		const destPlace = targetPlace ?? currentPlace;

		const realTabId = agentTabId(realAgentId);
		const elsewhere = this.placeOfAgent(realAgentId);
		if (elsewhere && elsewhere !== destPlace) {
			this.#layouts.set(elsewhere, closeTab(this.#layouts.get(elsewhere)!, realTabId, { forget: true }));
		}

		const promotedTab = agentTab(realAgentId, stableMountKey);
		if (currentPlace === destPlace) {
			this.#layouts.set(
				destPlace,
				replaceTab(this.layout(destPlace), pendingTabId, promotedTab, { activate: wasActiveInGroup }),
			);
		} else {
			this.#layouts.set(currentPlace, closeTab(currentLayout, pendingTabId, { forget: true }));
			const destLayout = this.layout(destPlace);
			const existing = tabOfAgent(destLayout, realAgentId);
			if (existing) {
				const upgraded: Workspace = {
					...destLayout,
					tabs: { ...destLayout.tabs, [existing.id]: { ...existing, mountKey: stableMountKey } },
				};
				this.#layouts.set(destPlace, wasActive ? activate(upgraded, existing.id) : upgraded);
			} else {
				this.#layouts.set(destPlace, addTab(destLayout, promotedTab, { activate: wasActive }));
			}
			if (wasActive) {
				this.#active = destPlace;
			}
		}

		this.#knownAgents.delete(pendingAgentId);
		this.#commit();
		return { found: true, wasActive, place: destPlace };
	}

	/**
	 * Smoothly reverts a failed speculative `pending:<nonce>` AgentTab back into its original `DraftTab`
	 * preserving `mountKey` so `<ThreadTabShell>` never unmounts and restores user input/focus cleanly.
	 */
	revertPendingAgentToDraft(
		pendingAgentId: string,
		restoredDraft: DraftTab,
	): { found: boolean; wasActive: boolean; place?: string } {
		this.#knownAgents.delete(pendingAgentId);
		const currentPlace = this.placeOfAgent(pendingAgentId);
		if (!currentPlace) return { found: false, wasActive: false };
		const currentLayout = this.#layouts.get(currentPlace)!;
		const pendingTabId = agentTabId(pendingAgentId);
		const pendingTab = currentLayout.tabs[pendingTabId];
		const group = groupOf(currentLayout, pendingTabId);
		const wasActiveInGroup = Boolean(group && group.activeTabId === pendingTabId);
		const wasActive = Boolean(
			group &&
				this.#active === currentPlace &&
				currentLayout.activeGroupId === group.id &&
				wasActiveInGroup,
		);
		const stableMountKey =
			pendingTab?.kind === "agent"
				? (pendingTab.mountKey ?? restoredDraft.mountKey ?? restoredDraft.id)
				: (restoredDraft.mountKey ?? restoredDraft.id);
		const nextDraft: DraftTab = { ...restoredDraft, mountKey: stableMountKey };
		this.#layouts.set(
			currentPlace,
			replaceTab(currentLayout, pendingTabId, nextDraft, { activate: wasActiveInGroup }),
		);
		this.#commit();
		return { found: true, wasActive, place: currentPlace };
	}

	/**
	 * Shows `terminalId` in `place`'s workspace: its tab activated and its pane focused, or, when no tab there has
	 * it, a new tab in the active group (taking it out of another place's workspace, as a terminal shows once).
	 */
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

	/**
	 * Opens a file or diff tab by the placement rule (`placeOpen`) from `sourceGroupId`. A preview tab replaces the
	 * group's preview. Focus goes to it only when `focus` asks.
	 */
	openEditor(place: string, tab: FileTab | DiffTab, options: OpenOptions = {}): string {
		let groupId = "";
		this.update(place, (ws) => {
			const placement = placeOpen(ws, options.sourceGroupId ?? ws.activeGroupId, tab.id);
			const before = ws.activeGroupId;
			let next: Workspace;
			if ("groupId" in placement) next = addTab(ws, tab, { groupId: placement.groupId });
			else {
				// A new group to the right, then the tab into it; focus stays with the source unless asked.
				const added = addTab(ws, tab, { groupId: placement.splitRightOf });
				next = splitTab(added, tab.id, placement.splitRightOf, "right");
				// Its old group shows what it showed.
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

	/** Marks file tabs read back from storage; `opened` and `failedToOpen` settle them. */
	restoredFiles(): ReadonlySet<string> {
		return this.#restored;
	}

	opened(tabId: string): void {
		this.#restored.delete(tabId);
	}

	/** A restored file that could not be opened: its tabs go, unremembered. */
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
		// Another version's layout is not read: the page starts afresh.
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
			this.#storage?.setItem(this.key, JSON.stringify({ version: WORKSPACE_VERSION, ...(this.#active ? { active: this.#active } : {}), known: [...this.#known], layouts }));
		} catch {
			// Private browsing or a full quota: the layout lasts for this page only.
		}
	}

	#make(): WorkspacesSnapshot {
		return { layouts: new Map(this.#layouts), ...(this.#active ? { active: this.#active } : {}), ...(this.#focus ? { focus: this.#focus } : {}) };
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

/** Every node's workspaces, made on first use, with one subscription for them all. */
export class WorkspaceHub {
	#stores = new Map<string, NodeWorkspaces>();
	#version = 0;
	#listeners = new Set<() => void>();
	#storage: Storage | undefined;

	constructor(options: { storage?: Storage } = {}) {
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

	/** Changes with every change to any node's workspaces. */
	getVersion = (): number => this.#version;
}
