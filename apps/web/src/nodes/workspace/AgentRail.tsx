import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type MutableRefObject, type ReactNode } from "react";
import { Icon } from "../../components/icons";
import { cx } from "../../components/ui";
import { copyText } from "../../lib/clipboard";
import { storageKey } from "../../lib/storage";
import { SidebarGlyph } from "../chrome/Chrome";
import { InlineRename } from "../chrome/InlineRename";
import { isMenuKey, menuAtPointer, menuBelow, useMenu, type MenuAnchor, type MenuEntry } from "../chrome/Menu";
import { tip } from "../chrome/Tooltips";
import { agentLabel, homePath, paneLabel, paneSession, type NodeView } from "../client";
import { sanitize, type Activity, type AgentInfo, type Checkout, type TerminalInfo } from "../contract";
import { actionShortcut, type PageCommands } from "../keys";
import {
	agentInboxKey,
	attentionText,
	childActivities,
	clockInterval,
	elapsed,
	emptyLayout,
	flatLayout,
	holdLayout,
	InboxTracker,
	layoutInbox,
	NEED_LABELS,
	needKind,
	NODE_STATE_LABELS,
	nodeLinkState,
	SECTION_LABELS,
	SECTIONS,
	shortAgo,
	type InboxEntry,
	type InboxLayout,
	type NodeLinkState,
	type Placement,
	type Section,
} from "./inbox";
import { placeKey, type RailNode, type RailProject, type RailWorktree } from "./places";
import { addMenu, agentMenu, checkoutMenu, killNeedsConfirm, nodeMenu, otherMenu, projectMenu, worktreeMenu, type CheckoutMenuActions, type CheckoutMenuState } from "./rail-menus";
import { installRailTree } from "./rail-tree";
import { markLabel, sectionMark, StatusGlyph, type PaneMark } from "./status";
import { OTHER } from "./store";

/** One agent as the rail lists it: a terminal or managed RPC agent on some node, in some place (a worktree of a checkout, or "Other"). */
export interface RailAgent {
	key: string;
	node: NodeView;
	terminal?: TerminalInfo;
	agent?: AgentInfo;
	unread?: boolean;
	place: string;
	/** Its place in words (`branch · project`); absent in "Other". */
	where?: string;
}

function railItemLabel(item: RailAgent): string {
	return item.agent ? agentLabel(item.agent) : paneLabel(item.terminal!);
}

function railItemCwd(item: RailAgent): string {
	return item.agent ? sanitize(item.agent.cwd) : paneSession(item.terminal!).cwd;
}

function railItemExited(item: RailAgent): boolean {
	return item.agent ? item.agent.runState === "hibernated" || Boolean(item.agent.exited) : Boolean(item.terminal?.exited);
}

function railItemId(item: RailAgent): string {
	return item.agent ? `agent:${item.agent.agentId}` : item.terminal!.terminalId;
}

function railItemTarget(item: RailAgent): TerminalInfo | AgentInfo {
	return item.agent ?? item.terminal!;
}

export interface Inbox {
	placements: ReadonlyMap<string, Placement>;
	/** The order on screen, held while the pointer is over the rail. */
	layout: InboxLayout;
	/** The clock the rows' times read from. */
	now: number;
}

/**
 * Every agent's section and the rail's order, kept current by the node's events, a shared clock (each second while
 * something works, else every 30 s), and the end of each exit grace. While `hovering`, rows keep their places.
 */
export function useInbox(agents: readonly RailAgent[], selected: string | undefined, hovering: boolean): Inbox {
	const tracker = useRef(new InboxTracker());
	const shown = useRef<InboxLayout>(emptyLayout());
	const [tick, setTick] = useState(0);
	const observed = useMemo(() => {
		const now = Date.now();
		const entries: InboxEntry[] = agents.map((item) =>
			item.agent
				? { key: item.key, agent: item.agent, ...(item.unread ? { unread: true } : {}) }
				: { key: item.key, terminal: item.terminal! },
		);
		const { placements, nextAt } = tracker.current.observe(entries, now, selected);
		return { placements, nextAt, layout: layoutInbox(entries, placements), now };
		// tick: the clock, and the end of an exit grace.
	}, [agents, selected, tick]);
	const layout = hovering ? holdLayout(shown.current, observed.layout) : observed.layout;
	shown.current = layout;

	useEffect(() => {
		if (observed.nextAt === undefined) return;
		const timer = setTimeout(() => setTick((value) => value + 1), Math.max(0, observed.nextAt - Date.now()) + 5);
		return () => clearTimeout(timer);
	}, [observed.nextAt]);
	const interval = clockInterval(observed.layout);
	useEffect(() => {
		const timer = setInterval(() => setTick((value) => value + 1), interval);
		return () => clearInterval(timer);
	}, [interval]);
	return { placements: observed.placements, layout, now: observed.now };
}

// --- What the rail remembers ----------------------------------------------------------------------------------------

export type RailView = "status" | "projects";

export interface RailPrefs {
	view: RailView;
	/** Status sections the user folded. */
	collapsed: Section[];
	/**
	 * What the Projects view folds in this browser: nodes (by id), `node\n<project id>` for projects the server keeps
	 * nothing for (no key), and `node\nother:` for the "Other" group. The server keeps the rest's folding.
	 */
	folded: string[];
}

export const RAIL_KEY = "pika.nodes.rail";
const RAIL_DEFAULTS: RailPrefs = { view: "projects", collapsed: [], folded: [] };

export function loadRailPrefs(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): RailPrefs {
	try {
		const parsed: unknown = JSON.parse(storage?.getItem(storageKey(RAIL_KEY)) ?? "{}");
		if (!parsed || typeof parsed !== "object") return RAIL_DEFAULTS;
		const stored = parsed as Partial<Record<keyof RailPrefs, unknown>>;
		const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined);
		return {
			view: stored.view === "status" ? "status" : "projects",
			collapsed: (strings(stored.collapsed)?.filter((item): item is Section => (SECTIONS as readonly string[]).includes(item)) ?? RAIL_DEFAULTS.collapsed),
			folded: strings(stored.folded) ?? [],
		};
	} catch {
		return RAIL_DEFAULTS;
	}
}

function useRailPrefs(): [RailPrefs, (change: Partial<RailPrefs>) => void] {
	const [prefs, setPrefs] = useState(loadRailPrefs);
	const update = useCallback((change: Partial<RailPrefs>) => {
		setPrefs((current) => {
			const next = { ...current, ...change };
			try {
				globalThis.localStorage?.setItem(storageKey(RAIL_KEY), JSON.stringify(next));
			} catch {
				// Private browsing or a full quota: this page only.
			}
			return next;
		});
	}, []);
	return [prefs, update];
}

const toggled = <T,>(list: readonly T[], item: T): T[] => (list.includes(item) ? list.filter((value) => value !== item) : [...list, item]);

/** Show node strip / node headers only when 2+ nodes exist, or when the sole node needs actionable attention (offline/unpaired/connecting/error). */
function shouldShowNodes(nodes: readonly NodeView[]): boolean {
	if (nodes.length === 0) return false;
	if (nodes.length > 1) return true;
	return nodeLinkState(nodes[0]!) !== "online";
}

// --- The rail -------------------------------------------------------------------------------------------------------

export interface AgentRailProps {
	nodes: readonly NodeView[];
	agents: ReadonlyMap<string, RailAgent>;
	inbox: Inbox;
	/** The pane on screen, as `node\nterminalId`. */
	selected?: string;
	currentNode?: string;
	/** The place on screen on `currentNode`. */
	currentPlace?: string;
	/** A node's checkouts as projects; undefined until the node has listed its checkouts. */
	railNodeOf: (node: string) => RailNode | undefined;
	homeOf: (node: string) => string;
	onHover: (hovering: boolean) => void;
	onAgent: (key: string) => void;
	onNode: (node: string) => void;
	/** Shows a place's workspace. */
	onPlace: (node: string, place: string) => void;
	/** Closes the agent's pane in its workspace; absent for an agent that has none there. */
	canClosePane: (key: string) => boolean;
	onClosePane: (key: string) => void;
	/** Kills a live agent's terminal (asking first when `confirm`), or removes an exited one. */
	onKill: (key: string, confirm: boolean) => void;
	header?: ReactNode;
	/** Enables macOS `hiddenInset` drag region and left traffic-light clearance in the 40 px top header. */
	darwinDesktop?: boolean;
	/** Opens a fresh Draft Thread in the inset canvas (`New thread` action row below the header). */
	onNewThread?: () => void;
	/** Disables the `New thread` row when no ready node is available. */
	canNewThread?: boolean;
	/** Navigates to Nodes/Devices management (`Add node…` item inside the `⋯` menu). */
	onAddNode?: () => void;
	/** Collapses the left sidebar (`[◧]` button in the 40 px sidebar header). */
	onCollapse?: () => void;
	/** What the rail's menus do; without it, rows offer only opening, closing, copying, and killing. */
	ops?: RailOps;
	/** The page's shortcut handlers, where the rail puts its own (`rail.*`) while it shows. */
	commands?: MutableRefObject<PageCommands>;
}

/** The rail's operations on projects, checkouts, worktrees, and agents, which the page runs (dialogs, requests, undo). */
export interface RailOps {
	/** Whether the node's daemon offers a capability (`welcome.capabilities`). */
	can: (node: string, capability: string) => boolean;
	connected: (node: string) => boolean;
	/** The node key this browser pinned. */
	fingerprint: (node: string) => string | undefined;
	/** A terminal in `place`'s worktree (the home directory for "Other"), running pi when `agent`. */
	newTerminal: (node: string, place: string, agent: boolean) => void;
	/** Starts a managed `AgentSession` in `place`'s worktree (or home for "Other"). */
	newRpcAgent?: (node: string, place: string) => void;
	addCheckout: (node: string) => void;
	cloneCheckout?: (node: string) => void;
	openDesktop?: (node: string) => void;
	openBrowser?: (node: string, agentId: string) => void;
	archiveAgent?: (node: string, agentId: string, archived: boolean) => void;
	deleteAgent?: (node: string, agent: AgentInfo) => void;
	newWorktree: (node: string, checkoutId: string) => void;
	/** Shows a place with its folder in the explorer. */
	revealPlace: (node: string, place: string) => void;
	/** The server's name for a project (with a key); null clears it. */
	renameProject: (project: RailProject, name: string | null) => void;
	/** Folds a project with a key, on the server. */
	setCollapsed: (project: RailProject, collapsed: boolean) => void;
	/** The node's name for a checkout; null clears it. */
	renameCheckout: (node: string, checkout: Checkout, name: string | null) => void;
	checkoutSettings: (node: string, checkout: Checkout) => void;
	/** Records a checkout found on its own (`checkout.add`), so it stays listed. */
	keepCheckout: (node: string, checkout: Checkout) => void;
	/** "Remove from Workspace" (`checkout.hide`), with an undo. */
	hideCheckout: (node: string, checkout: Checkout) => void;
	removeWorktree: (node: string, checkout: Checkout, worktree: RailWorktree) => void;
	renameAgent: (key: string, label: string | null) => void;
	markRead: (key: string) => void;
	markUnread: (key: string) => void;
	split: (key: string, direction: "row" | "column") => void;
	restart: (key: string) => void;
	repair: (node: string) => void;
}

/** What the filter field matches: an agent's name, where it is (branch and project), node, and folder. */
export function agentMatches(agent: RailAgent, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	return [railItemLabel(agent), agent.where ?? "Other", agent.node.info.name, railItemCwd(agent)].some((text) => text.toLowerCase().includes(needle));
}

/** Whether the filter names a project: its heading, repository, a checkout's name or path, or a worktree's branch or folder. */
export function projectMatches(project: RailProject, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	const texts = [project.name, project.repository ?? ""];
	for (const { checkout, worktrees } of project.checkouts) {
		texts.push(sanitize(checkout.name), sanitize(checkout.path));
		for (const worktree of worktrees) texts.push(worktree.title, worktree.meta ?? "");
	}
	return texts.some((text) => text.toLowerCase().includes(needle));
}

/** Row ids in the Projects view; each names its node and what it is. */
const projectRow = (node: string, project: RailProject) => `project:${node}\n${project.id}`;
const checkoutRow = (node: string, checkout: Checkout) => `checkout:${node}\n${checkout.id}`;
const placeRow = (node: string, place: string) => `place:${node}\n${place}`;
const OTHER_ROW = (node: string) => placeRow(node, OTHER);

/** A row id split into its kind, node, and the rest (a project id, a checkout id, a place). */
function parseRow(id: string): { kind: "project" | "checkout" | "place"; node: string; rest: string } | undefined {
	const match = /^(project|checkout|place):([^\n]*)\n(.*)$/s.exec(id);
	return match ? { kind: match[1] as "project" | "checkout" | "place", node: match[2]!, rest: match[3]! } : undefined;
}

/** The row a rename edits: an agent's key, a project's, or a checkout's row id. */
type Renaming = string | undefined;

/** The left rail: project-grouped single-line threads (default) or Recents view, with an aligned 40 px header and expand-on-demand filter. */
export function AgentRail(props: AgentRailProps) {
	const [prefs, setPrefs] = useRailPrefs();
	const [renaming, setRenaming] = useState<Renaming>();
	const [filter, setFilter] = useState("");
	const [filterOpen, setFilterOpen] = useState(false);
	const filterFocusRequested = useRef(false);
	const list = useRef<HTMLDivElement>(null);
	const filterField = useRef<HTMLInputElement>(null);
	useEffect(() => (list.current ? installRailTree(list.current) : undefined), []);
	const rowMenu = useMenu();
	const { ops } = props;
	const showFilter = filterOpen || filter.length > 0;

	const openFilter = useCallback(() => {
		filterFocusRequested.current = true;
		setFilterOpen(true);
		if (filterField.current) {
			filterFocusRequested.current = false;
			filterField.current.focus();
			filterField.current.select();
		}
	}, []);

	useEffect(() => {
		if (showFilter && filterFocusRequested.current && filterField.current) {
			filterFocusRequested.current = false;
			filterField.current.focus();
			filterField.current.select();
		}
	}, [showFilter]);

	const findProject = (node: string, id: string) => props.railNodeOf(node)?.projects.find((project) => project.id === id);
	const findCheckout = (node: string, id: string) => {
		for (const project of props.railNodeOf(node)?.projects ?? []) for (const entry of project.checkouts) if (entry.checkout.id === id) return { project, entry };
		return undefined;
	};
	const nodeName = (node: string) => props.nodes.find((view) => view.info.id === node)?.info.name ?? node;
	const can = (node: string, capability: string) => ops?.can(node, capability) ?? false;
	const connected = (node: string) => ops?.connected(node) ?? false;

	// An agent's context menu, from the shared one; it opens outside the rows, whose containment would trap it.
	const onRowMenu = (key: string, at: MenuAt) => {
		const item = props.agents.get(key);
		if (!item) return;
		const label = railItemLabel(item);
		const cwd = railItemCwd(item);
		const node = item.node.info.id;
		const exited = railItemExited(item);
		const section = props.inbox.placements.get(key)?.section ?? "quiet";
		const sessionId = item.agent ? item.agent.sessionId : item.terminal?.status?.bridge?.session?.id;
		const hasPane = props.canClosePane(key);
		const kill = () => props.onKill(key, killNeedsConfirm(section));
		const items: MenuEntry[] = ops
			? agentMenu(
					{
						nodeName: item.node.info.name,
						exited,
						hasPane,
						unread: Boolean(item.agent ? item.unread : item.terminal?.status?.unread),
						section,
						...(sessionId ? { sessionId: sanitize(sessionId) } : {}),
						...(item.agent ? { archived: item.agent.archived } : {}),
						connected: connected(node),
						canRename: !item.agent && can(node, "term.rename"),
						canUnread: !item.agent && can(node, "pane.unread"),
						...(item.agent ? { isRpc: true } : {}),
					},
					{
						focus: () => props.onAgent(key),
						rename: () => setRenaming(key),
						markRead: () => ops.markRead(key),
						markUnread: () => ops.markUnread(key),
						split: (direction) => ops.split(key, direction),
						restart: () => ops.restart(key),
						copyCwd: () => void copyText(cwd),
						copySessionId: () => void copyText(sanitize(sessionId)),
						closePane: () => props.onClosePane(key),
						kill,
						remove: () => props.onKill(key, false),
						...(item.agent && ops.archiveAgent
							? { archive: () => ops.archiveAgent!(node, item.agent!.agentId, !item.agent!.archived) }
							: {}),
						...(item.agent && ops.deleteAgent ? { deleteAgent: () => ops.deleteAgent!(node, item.agent!) } : {}),
						...(item.agent && ops.openBrowser ? { openBrowser: () => ops.openBrowser!(node, item.agent!.agentId) } : {}),
					},
				)
			: [
					{ id: "open", label: "Open", icon: "terminal", run: () => props.onAgent(key) },
					...(hasPane ? [{ id: "close-pane", label: "Close Pane", icon: "close" as const, run: () => props.onClosePane(key) }] : []),
					"separator",
					{ id: "copy-cwd", label: "Copy Working Directory", icon: "copy", run: () => void copyText(cwd) },
					"separator",
					{ id: exited ? "remove" : "kill", label: exited ? "Remove…" : "Kill…", icon: exited ? "trash" : "kill", danger: true, run: () => props.onKill(key, true) },
				];
		rowMenu.open({ ...at, items, label, attrs: { "data-agent-menu": key } });
	};

	const fold = (key: string) => setPrefs({ folded: toggled(prefs.folded, key) });
	/** Whether a project is folded: on the server for one with a key, in this browser for one without. */
	const isCollapsed = (node: string, project: RailProject) => (project.serverKey && ops ? project.collapsed : prefs.folded.includes(`${node}\n${project.id}`));
	const toggleProject = (node: string, project: RailProject) => {
		if (project.serverKey && ops) ops.setCollapsed(project, !project.collapsed);
		else fold(`${node}\n${project.id}`);
	};
	const canCheckouts = (node: string) => can(node, "checkouts");

	const checkoutState = (node: string, checkout: Checkout): CheckoutMenuState => ({
		nodeName: nodeName(node),
		connected: connected(node),
		canCheckouts: canCheckouts(node),
		checkout,
		configured: checkout.source === "configured",
	});
	const checkoutActions = (node: string, checkout: Checkout, renameRow: string): CheckoutMenuActions | undefined =>
		ops && {
			rename: () => setRenaming(renameRow),
			settings: () => ops.checkoutSettings(node, checkout),
			reveal: () => {
				const main = checkout.kind === "folder" ? checkout.path : checkout.worktrees.find((worktree) => worktree.isMain)?.path;
				if (main) ops.revealPlace(node, placeKey(checkout.id, main));
			},
			copyPath: () => void copyText(checkout.path),
			keep: () => ops.keepCheckout(node, checkout),
			hide: () => ops.hideCheckout(node, checkout),
		};

	// A project heading's menu; with one checkout, the heading stands for it and offers its items too.
	const onProjectMenu = (node: string, project: RailProject, at: MenuAt) => {
		if (!ops) return;
		const only = project.checkouts.length === 1 ? project.checkouts[0]!.checkout : undefined;
		const row = projectRow(node, project);
		const actions = only && checkoutActions(node, only, row);
		const items = projectMenu(
			{
				nodeName: nodeName(node),
				connected: connected(node),
				canCheckouts: canCheckouts(node),
				persisted: project.serverKey !== null,
				collapsed: isCollapsed(node, project),
				...(project.repository ? { repository: project.repository } : {}),
				worktreeFrom: project.checkouts.map(({ checkout }) => ({ checkout, label: homePath(sanitize(checkout.path), props.homeOf(node)) })),
				...(only ? { checkout: checkoutState(node, only) } : {}),
			},
			{
				newWorktree: (checkoutId) => ops.newWorktree(node, checkoutId),
				rename: () => setRenaming(row),
				fold: () => toggleProject(node, project),
				copyRepository: () => void copyText(project.repository ?? ""),
				...(actions ? { checkout: { ...actions, rename: () => setRenaming(`${row}\ncheckout`) } } : {}),
			},
		);
		rowMenu.open({ ...at, items, label: project.name, attrs: { "data-project-menu": row } });
	};

	const onCheckoutMenu = (node: string, checkout: Checkout, at: MenuAt) => {
		const row = checkoutRow(node, checkout);
		const actions = checkoutActions(node, checkout, row);
		if (!actions) return;
		rowMenu.open({ ...at, items: checkoutMenu(checkoutState(node, checkout), actions), label: sanitize(checkout.name), attrs: { "data-checkout-menu": row } });
	};

	const onWorktreeMenu = (node: string, checkout: Checkout, worktree: RailWorktree, at: MenuAt) => {
		if (!ops) return;
		const items = worktreeMenu(
			{
				nodeName: nodeName(node),
				connected: connected(node),
				canCheckouts: canCheckouts(node),
				canAgent: can(node, "agent"),
				linked: worktree.linked,
				...(worktree.branch ? { branch: worktree.branch } : {}),
				prunable: worktree.prunable,
			},
			{
				newTerminal: () => ops.newTerminal(node, worktree.place, false),
				newAgent: () => ops.newTerminal(node, worktree.place, true),
				...(ops.newRpcAgent ? { newRpcAgent: () => ops.newRpcAgent!(node, worktree.place) } : {}),
				reveal: () => ops.revealPlace(node, worktree.place),
				copyPath: () => void copyText(worktree.path),
				copyBranch: () => void copyText(worktree.branch ?? ""),
				remove: () => ops.removeWorktree(node, checkout, worktree),
			},
		);
		rowMenu.open({ ...at, items, label: worktree.title, attrs: { "data-worktree-menu": placeRow(node, worktree.place) } });
	};

	const onOtherMenu = (node: string, at: MenuAt) => {
		if (!ops) return;
		const key = `${node}\n${OTHER}`;
		const items = otherMenu(
			{ nodeName: nodeName(node), connected: connected(node), folded: prefs.folded.includes(key), canAgent: can(node, "agent") },
			{
				newTerminal: () => ops.newTerminal(node, OTHER, false),
				newAgent: () => ops.newTerminal(node, OTHER, true),
				...(ops.newRpcAgent ? { newRpcAgent: () => ops.newRpcAgent!(node, OTHER) } : {}),
				fold: () => fold(key),
			},
		);
		rowMenu.open({ ...at, items, label: "Other", attrs: { "data-worktree-menu": OTHER_ROW(node) } });
	};

	const onNodeMenu = (node: string, at: MenuAt, foldable: boolean) => {
		if (!ops) return;
		const view = props.nodes.find((item) => item.info.id === node);
		const fingerprint = ops.fingerprint(node);
		const items = nodeMenu(
			{
				nodeName: nodeName(node),
				connected: connected(node),
				canCheckouts: canCheckouts(node),
				canRtc: can(node, "rtc"),
				...(fingerprint ? { fingerprint } : {}),
				pinned: Boolean(view?.pin),
				foldable,
				folded: prefs.folded.includes(node),
			},
			{
				newTerminal: () => ops.newTerminal(node, OTHER, false),
				addCheckout: () => ops.addCheckout(node),
				...(ops.cloneCheckout ? { cloneCheckout: () => ops.cloneCheckout!(node) } : {}),
				...(ops.openDesktop ? { openDesktop: () => ops.openDesktop!(node) } : {}),
				copyFingerprint: () => void copyText(fingerprint ?? ""),
				repair: () => ops.repair(node),
				fold: () => fold(node),
			},
		);
		rowMenu.open({ ...at, items, label: nodeName(node), attrs: { "data-node-menu": node } });
	};

	/** Unified header `⋯` menu: Projects / Recents grouping + repository / worktree / agent / node actions. */
	const onOptionsMenu = (button: HTMLElement) => {
		const viewEntries: MenuEntry[] = [
			{ kind: "header", label: "Group by" },
			{ id: "view-projects", label: "Projects", checked: prefs.view === "projects", run: () => setPrefs({ view: "projects" }) },
			{ id: "view-status", label: "Recents", checked: prefs.view === "status", run: () => setPrefs({ view: "status" }) },
		];
		const actionEntries: MenuEntry[] = [];
		if (ops) {
			const node = props.currentNode;
			const info = node && props.currentPlace && props.currentPlace !== OTHER ? props.railNodeOf(node)?.places.get(props.currentPlace) : undefined;
			const live = props.nodes.filter((view) => connected(view.info.id));
			actionEntries.push(
				...addMenu(
					{
						nodes: live.map((view) => ({ id: view.info.id, name: view.info.name, canCheckouts: canCheckouts(view.info.id), canAgent: can(view.info.id, "agent") })),
						offline: props.nodes.filter((view) => view.pin && !connected(view.info.id)).map((view) => view.info.name),
						unpaired: props.nodes.filter((view) => !view.pin).map((view) => ({ id: view.info.id, name: view.info.name })),
						...(node
							? {
									current: {
										node,
										...(info
											? {
													place: {
														place: info.worktree.place,
														name: info.checkout.checkout.kind === "folder" ? info.project.name : `${info.project.name} · ${info.worktree.label}`,
														checkout: info.checkout.checkout,
													},
												}
											: {}),
									},
								}
							: {}),
					},
					{
						newTerminal: (target, place, agent) => ops.newTerminal(target, place ?? OTHER, agent),
						...(ops.newRpcAgent ? { newRpcAgent: (target, place) => ops.newRpcAgent!(target, place ?? OTHER) } : {}),
						addCheckout: (target) => ops.addCheckout(target),
						newWorktree: (target, checkoutId) => ops.newWorktree(target, checkoutId),
						pair: (target) => props.onNode(target),
					},
				),
			);
		}
		const items: MenuEntry[] = [...viewEntries];
		if (actionEntries.length > 0) items.push("separator", ...actionEntries);
		if (props.onAddNode) {
			items.push("separator", { id: "add-node", label: "Add node…", icon: "node", run: props.onAddNode });
		}
		rowMenu.open({ ...menuBelow(button), items, label: "Sidebar", attrs: { "data-add-menu": "", "data-rail-options-menu": "" } });
	};

	/** Commits a rename typed in row `row`: an agent's label, a project's server name, or a checkout's node name. */
	const commitRename = (row: string, name: string | null) => {
		setRenaming(undefined);
		if (!ops) return;
		if (props.agents.has(row)) return ops.renameAgent(row, name);
		const checkoutOfHeading = row.endsWith("\ncheckout");
		const parsed = parseRow(checkoutOfHeading ? row.slice(0, -"\ncheckout".length) : row);
		if (!parsed) return;
		if (parsed.kind === "project") {
			const project = findProject(parsed.node, parsed.rest);
			if (!project) return;
			if (project.serverKey && !checkoutOfHeading) ops.renameProject(project, name);
			else if (project.checkouts.length === 1) ops.renameCheckout(parsed.node, project.checkouts[0]!.checkout, name);
		} else if (parsed.kind === "checkout") {
			const found = findCheckout(parsed.node, parsed.rest);
			if (found) ops.renameCheckout(parsed.node, found.entry.checkout, name);
		}
	};

	// The rail's keys (`rail.*` in keys.ts), on the row with focus.
	const focusedRow = () => (document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>("[data-sidebar-row]") : null);
	const railActions = useRef({ rename: (): boolean | void => false, remove: (): boolean | void => false });
	railActions.current = {
		rename: () => {
			const row = focusedRow();
			const id = row?.dataset.sidebarRow;
			if (!row || !id || !ops) return false;
			if (row.hasAttribute("data-agent-row")) {
				const node = props.agents.get(id)?.node.info.id;
				if (!node || !can(node, "term.rename") || !connected(node)) return false;
				setRenaming(id);
				return;
			}
			const parsed = parseRow(id);
			if (!parsed || parsed.kind === "place" || !connected(parsed.node)) return false;
			if (parsed.kind === "project") {
				const project = findProject(parsed.node, parsed.rest);
				if (!project || (!project.serverKey && (project.checkouts.length !== 1 || !canCheckouts(parsed.node)))) return false;
			} else if (!findCheckout(parsed.node, parsed.rest) || !canCheckouts(parsed.node)) return false;
			setRenaming(id);
		},
		remove: () => {
			const parsed = parseRow(focusedRow()?.dataset.sidebarRow ?? "");
			if (!ops || !parsed || !canCheckouts(parsed.node) || !connected(parsed.node)) return false;
			if (parsed.kind === "project") {
				const project = findProject(parsed.node, parsed.rest);
				if (project?.checkouts.length !== 1) return false;
				ops.hideCheckout(parsed.node, project.checkouts[0]!.checkout);
			} else if (parsed.kind === "checkout") {
				const found = findCheckout(parsed.node, parsed.rest);
				if (!found) return false;
				ops.hideCheckout(parsed.node, found.entry.checkout);
			} else {
				const info = props.railNodeOf(parsed.node)?.places.get(parsed.rest);
				if (!info?.worktree.linked) return false;
				ops.removeWorktree(parsed.node, info.checkout.checkout, info.worktree);
			}
		},
	};
	useEffect(() => {
		const commands = props.commands?.current;
		if (!commands) return;
		commands["rail.filter"] = openFilter;
		commands["rail.find"] = openFilter;
		commands["rail.rename"] = () => railActions.current.rename();
		commands["rail.remove"] = () => railActions.current.remove();
		return () => {
			for (const action of ["rail.filter", "rail.find", "rail.rename", "rail.remove"] as const) delete commands[action];
		};
	}, [props.commands, openFilter]);

	const viewProps = {
		...props,
		prefs,
		setPrefs,
		onRowMenu,
		onProjectMenu,
		onCheckoutMenu,
		onWorktreeMenu,
		onOtherMenu,
		onNodeMenu,
		isCollapsed,
		toggleProject,
		fold,
		commitRename,
		renaming,
		setRenaming,
		filter: filter.trim(),
	};
	const filterShortcut = actionShortcut("rail.filter");
	return (
		<>
			<div
				className={cx("flex h-10 shrink-0 items-center gap-1 pr-2", props.darwinDesktop ? "pl-7" : "pl-2.5")}
				data-rail-header=""
				{...(props.darwinDesktop ? { "data-electron-drag": "" } : {})}
			>
				{props.header}
				<div className="ml-auto flex shrink-0 items-center gap-0.5">
					<button
						type="button"
						className="flex size-7 shrink-0 items-center justify-center rounded-[6px] ws-ghost"
						aria-label={showFilter ? "Hide filter" : "Filter threads"}
						aria-pressed={showFilter}
						data-active={showFilter ? "true" : undefined}
						data-rail-filter-toggle=""
						onMouseDown={(event) => {
							if (showFilter) event.preventDefault();
						}}
						onClick={() => {
							if (showFilter) {
								setFilter("");
								setFilterOpen(false);
							} else {
								openFilter();
							}
						}}
						{...tip("Filter threads", "rail.filter")}
					>
						<svg
							width="14"
							height="14"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.5"
							strokeLinecap="round"
							strokeLinejoin="round"
							aria-hidden="true"
						>
							<circle cx="11" cy="11" r="7" />
							<path d="m20 20-3.8-3.8" />
						</svg>
					</button>
					<button
						type="button"
						className="flex size-7 shrink-0 items-center justify-center rounded-[6px] ws-ghost"
						aria-label="Sidebar options"
						aria-haspopup="menu"
						aria-expanded={rowMenu.openFor === "Sidebar"}
						data-rail-view={prefs.view}
						data-rail-add=""
						data-rail-menu=""
						{...tip("Grouping & actions")}
						onClick={(event) => (rowMenu.openFor === "Sidebar" ? rowMenu.close() : onOptionsMenu(event.currentTarget))}
					>
						<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
							<circle cx="6" cy="12" r="1.35" />
							<circle cx="12" cy="12" r="1.35" />
							<circle cx="18" cy="12" r="1.35" />
						</svg>
					</button>
					{props.onCollapse && (
						<button
							type="button"
							className="flex size-7 shrink-0 items-center justify-center rounded-[6px] ws-ghost"
							aria-label="Hide sidebar"
							aria-pressed={true}
							onClick={props.onCollapse}
							{...tip("Hide sidebar", "sidebar.left")}
							data-toggle-rail=""
						>
							<SidebarGlyph open />
						</button>
					)}
				</div>
			</div>
			{props.onNewThread && (
				<div className="shrink-0 px-2 pb-1">
					<button
						type="button"
						className="group flex h-8 w-full items-center gap-2 rounded-[7px] px-2.5 text-left text-[12.5px] font-medium text-ink ws-nav-row disabled:opacity-45"
						disabled={props.canNewThread === false}
						onClick={props.onNewThread}
						{...tip("New thread", "agent.new")}
						data-new-rpc-agent=""
					>
						<svg
							width="14"
							height="14"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.5"
							strokeLinecap="round"
							strokeLinejoin="round"
							className="shrink-0 text-muted transition-colors duration-[140ms] group-hover:text-ink"
							aria-hidden="true"
						>
							<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
							<path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z" />
						</svg>
						<span className="min-w-0 flex-1 truncate">New thread</span>
					</button>
				</div>
			)}
			{showFilter && (
				<div className="shrink-0 px-2 pb-1.5">
					<div className="relative flex items-center">
						<svg
							width="12"
							height="12"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.5"
							strokeLinecap="round"
							strokeLinejoin="round"
							className="pointer-events-none absolute left-2.5 text-subtle"
							aria-hidden="true"
						>
							<circle cx="11" cy="11" r="7" />
							<path d="m20 20-3.8-3.8" />
						</svg>
						<input
							ref={filterField}
							type="search"
							className="h-7 w-full rounded-[7px] bg-[var(--ws-subtle,var(--color-soft))] pr-2.5 pl-7 text-[12.5px] text-ink outline-none placeholder:text-subtle focus-visible:ring-1 focus-visible:ring-[var(--ws-line,var(--color-line-strong))]"
							placeholder={filterShortcut ? `Filter threads…  ${filterShortcut}` : "Filter threads…"}
							aria-label="Filter threads"
							value={filter}
							spellCheck={false}
							onChange={(event) => setFilter(event.target.value)}
							onBlur={() => {
								if (!filter.trim()) {
									setFilter("");
									setFilterOpen(false);
								}
							}}
							onKeyDown={(event) => {
								if (event.key === "Escape") {
									event.preventDefault();
									event.stopPropagation();
									setFilter("");
									setFilterOpen(false);
								} else if (event.key === "ArrowDown") {
									event.preventDefault();
									list.current?.querySelector<HTMLElement>("[data-sidebar-row]")?.focus();
								}
							}}
							data-rail-filter=""
							data-agent-filter=""
						/>
					</div>
				</div>
			)}
			<div
				ref={list}
				className="min-h-0 flex-1 overflow-y-auto pt-0.5 pb-3"
				onPointerEnter={() => props.onHover(true)}
				onPointerLeave={() => props.onHover(false)}
				data-rail-list={prefs.view}
			>
				{prefs.view === "status" ? <StatusView {...viewProps} /> : <ProjectsView {...viewProps} />}
			</div>
			{rowMenu.menu}
		</>
	);
}

type MenuAt = { anchor: MenuAnchor };

type ViewProps = AgentRailProps & {
	prefs: RailPrefs;
	setPrefs: (change: Partial<RailPrefs>) => void;
	onRowMenu: (key: string, at: MenuAt) => void;
	onProjectMenu: (node: string, project: RailProject, at: MenuAt) => void;
	onCheckoutMenu: (node: string, checkout: Checkout, at: MenuAt) => void;
	onWorktreeMenu: (node: string, checkout: Checkout, worktree: RailWorktree, at: MenuAt) => void;
	onOtherMenu: (node: string, at: MenuAt) => void;
	onNodeMenu: (node: string, at: MenuAt, foldable: boolean) => void;
	isCollapsed: (node: string, project: RailProject) => boolean;
	toggleProject: (node: string, project: RailProject) => void;
	/** Folds or unfolds a key of `RailPrefs.folded`. */
	fold: (key: string) => void;
	commitRename: (row: string, name: string | null) => void;
	renaming: Renaming;
	setRenaming: (row: Renaming) => void;
	/** The filter field's text, trimmed; empty shows everything. */
	filter: string;
};

function Chevron({ open }: { open: boolean }) {
	return (
		<svg
			width="12"
			height="12"
			viewBox="0 0 12 12"
			className={cx("shrink-0 text-subtle transition-transform duration-[140ms] motion-reduce:transition-none", open && "rotate-90")}
			aria-hidden="true"
		>
			<path d="M4.25 2.75 7.5 6l-3.25 3.25" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
		</svg>
	);
}

function FolderGlyph({ className }: { className?: string }) {
	return (
		<svg
			width="13"
			height="13"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.5"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={cx("shrink-0 text-subtle", className)}
			aria-hidden="true"
		>
			<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
		</svg>
	);
}

/** Whether an agent shows under the filter. */
function shownByFilter(props: ViewProps, agent: RailAgent | undefined): boolean {
	if (!agent) return false;
	if (!props.filter) return true;
	return agentMatches(agent, props.filter);
}

/** The Recents (status) view: optional node strip when 2+ nodes or offline/unpaired, then only non-empty sections. */
function StatusView(props: ViewProps) {
	const { inbox, prefs, setPrefs, filter } = props;
	const matching = SECTIONS.reduce((count, section) => count + inbox.layout[section].filter((key) => shownByFilter(props, props.agents.get(key))).length, 0);
	return (
		<>
			<NodeStrip {...props} />
			{filter && matching === 0 && (
				<p className="px-3 py-2 text-[12px] text-subtle" role="status" data-no-matches="">
					No threads match “{filter}”
				</p>
			)}
			{!filter && matching === 0 && (
				<p className="px-3 py-2 text-[12px] text-subtle" data-empty-threads="">
					No threads yet
				</p>
			)}
			{SECTIONS.map((section) => {
				const keys = inbox.layout[section].filter((key) => shownByFilter(props, props.agents.get(key)));
				if (keys.length === 0) return null;
				const open = Boolean(filter) || !prefs.collapsed.includes(section);
				const id = `section:${section}`;
				return (
					<section key={section} aria-label={SECTION_LABELS[section]} data-rail-section={section}>
						<button
							type="button"
							className="flex h-7 w-full items-center gap-1.5 pr-3 pl-2.5 text-left text-[11.5px] font-medium text-subtle transition-colors duration-[140ms] hover:text-ink"
							aria-expanded={open}
							onClick={() => setPrefs({ collapsed: toggled(prefs.collapsed, section) })}
							data-sidebar-row={id}
							data-section-toggle={section}
						>
							<Chevron open={open} />
							<span className={cx(section === "needs" && "text-yellow")}>{SECTION_LABELS[section]}</span>
							<span className="font-normal text-subtle tnum">{keys.length}</span>
						</button>
						{open && (
							<ul className="space-y-0.5 px-1.5 pb-1.5">
								{keys.map((key) => {
									const agent = props.agents.get(key);
									const placement = inbox.placements.get(key);
									return agent && placement ? <AgentRow key={key} agent={agent} placement={placement} parent={id} indent="flat" {...props} /> : null;
								})}
							</ul>
						)}
					</section>
				);
			})}
		</>
	);
}

/** Compact node strip: auto-hidden when 0 or 1 online node; shown when 2+ nodes exist or the sole node is offline/unpaired. */
function NodeStrip({ nodes, currentNode, onNode, onNodeMenu }: ViewProps) {
	if (!shouldShowNodes(nodes)) return null;
	return (
		<nav className="flex flex-wrap gap-x-1 gap-y-0.5 px-2 pb-1.5" aria-label="Nodes" data-node-strip="">
			{nodes.map((view) => {
				const state = nodeLinkState(view);
				const current = view.info.id === currentNode;
				return (
					<button
						key={view.info.id}
						type="button"
						aria-current={current ? "page" : undefined}
						data-active={current ? "true" : undefined}
						className="flex h-6 max-w-full items-center gap-1.5 rounded-[6px] px-2 text-[12px] ws-nav-row"
						{...tip(`${view.info.name}: ${NODE_STATE_LABELS[state]}${view.info.host ? ` (${view.info.host})` : ""}`)}
						onClick={() => onNode(view.info.id)}
						{...menuEvents((at) => onNodeMenu(view.info.id, at, false))}
						data-node={view.info.id}
						data-node-state={state}
					>
						<NodeGlyph state={state} labelled={state !== "online" && state !== "offline"} />
						<span className="truncate">{view.info.name}</span>
						{state !== "online" && state !== "offline" && <span className="shrink-0 text-subtle">{NODE_STATE_LABELS[state]}</span>}
					</button>
				);
			})}
		</nav>
	);
}

/** A node's link (Orca's host header): a solid dot online, a turning ring connecting, an alert, a struck dot offline. */
export function NodeGlyph({ state, labelled = false }: { state: NodeLinkState; labelled?: boolean }) {
	const label = NODE_STATE_LABELS[state];
	// Beside its own words the glyph is decoration; alone it names the state.
	const name = labelled ? { "aria-hidden": true } : { role: "img", "aria-label": label };
	return (
		<span className="inline-flex size-3 shrink-0 items-center justify-center" {...name} data-node-glyph={state}>
			{state === "online" ? (
				<span className="size-[6px] rounded-full bg-green-glyph" />
			) : state === "connecting" ? (
				<span className="ws-working-ring block size-[9px] rounded-full border-[1.5px] border-subtle border-t-transparent" />
			) : state === "error" ? (
				<svg width="12" height="12" viewBox="0 0 12 12" className="text-red-glyph" aria-hidden="true">
					<path d="M6 1 11.2 10.4H.8z" fill="currentColor" strokeLinejoin="round" />
					<path d="M6 4.6v2.6" stroke="var(--color-page)" strokeWidth="1.2" strokeLinecap="round" />
					<circle cx="6" cy="8.75" r=".65" fill="var(--color-page)" />
				</svg>
			) : state === "offline" ? (
				<svg width="10" height="10" viewBox="0 0 10 10" className="text-subtle" aria-hidden="true">
					<circle cx="5" cy="5" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
					<path d="M1.5 8.5 8.5 1.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
				</svg>
			) : (
				<span className="size-[6px] rounded-full border-[1.5px] border-dashed border-subtle" />
			)}
		</span>
	);
}

/** Inline hover action button on project, checkout, worktree, and Other rows. */
function InlineHoverButton({
	label,
	rowKey,
	onClick,
	attrs,
	children,
}: {
	label: string;
	rowKey: string;
	onClick: (button: HTMLElement) => void;
	attrs?: Record<string, string>;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			tabIndex={-1}
			className="flex size-[22px] items-center justify-center rounded-[5px] ws-ghost"
			aria-label={label}
			{...tip(label)}
			onClick={(event) => {
				event.stopPropagation();
				onClick(event.currentTarget);
			}}
			data-sidebar-action-for={rowKey}
			{...attrs}
		>
			{children}
		</button>
	);
}

function PlusIcon() {
	return (
		<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
			<path d="M6 2.5v7M2.5 6h7" />
		</svg>
	);
}

function DotsIcon() {
	return (
		<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
			<circle cx="2.5" cy="6" r="1.05" />
			<circle cx="6" cy="6" r="1.05" />
			<circle cx="9.5" cy="6" r="1.05" />
		</svg>
	);
}

/** Right-click and the menu key open a row's menu. */
const menuEvents = (open: (at: MenuAt) => void) => ({
	onContextMenu: (event: ReactMouseEvent<HTMLElement>) => {
		event.preventDefault();
		open(menuAtPointer(event));
	},
	onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
		if (!isMenuKey(event)) return;
		event.preventDefault();
		open(menuBelow(event.currentTarget));
	},
});

/** A worktree sub-row's markers: what git says about it besides its branch. */
function WorktreeMarkers({ worktree }: { worktree: RailWorktree }) {
	const marks = [worktree.detached && "detached", worktree.locked && "locked", worktree.prunable && "prunable"].filter((mark): mark is string => Boolean(mark));
	return (
		<>
			{marks.map((mark) => (
				<span key={mark} className="ml-1.5 text-[10.5px] text-subtle" {...tip(MARK_TIPS[mark])} data-worktree-mark={mark}>
					{mark}
				</span>
			))}
		</>
	);
}

const MARK_TIPS: Record<string, string> = {
	detached: "HEAD is detached: no branch is checked out",
	locked: "git worktree lock: git keeps it until unlocked",
	prunable: "Its folder is gone; removing it clears git's record",
};

/**
 * The default Projects view: collapsible projects with single-line 30 px thread rows directly underneath
 * when a project has 1 worktree, or crisp worktree sub-rows (`main`, `feat/x`) when it has 2+ worktrees.
 * Auto-hides node headers when a single online node is connected.
 */
function ProjectsView(props: ViewProps) {
	const { nodes, agents, inbox, prefs, currentNode, currentPlace, onNode, railNodeOf, homeOf, ops, filter, onNodeMenu } = props;
	const [more, setMore] = useState<string | undefined>();
	const order = useMemo(() => new Map(flatLayout(inbox.layout).map((key, index) => [key, index])), [inbox.layout]);
	const showNodeHeaders = shouldShowNodes(nodes);

	let filterMatches = 0;
	const renderedNodes = nodes.map((view) => {
		const node = view.info.id;
		const state = nodeLinkState(view);
		const rail = railNodeOf(node);
		const home = homeOf(node);
		const mine = [...agents.values()].filter((agent) => agent.node.info.id === node).sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));
		const byPlace = new Map<string, RailAgent[]>();
		for (const agent of mine) byPlace.set(agent.place, [...(byPlace.get(agent.place) ?? []), agent]);
		const active = node === currentNode ? currentPlace : undefined;
		const agentsOf = (project: RailProject) => project.checkouts.flatMap(({ worktrees }) => worktrees.flatMap((worktree) => byPlace.get(worktree.place) ?? []));
		const holds = (project: RailProject, place: string | undefined) => place !== undefined && project.checkouts.some(({ worktrees }) => worktrees.some((worktree) => worktree.place === place));
		const projects = rail?.projects ?? [];
		const shown = projects.filter((project) =>
			filter
				? projectMatches(project, filter) || agentsOf(project).some((agent) => shownByFilter(props, agent))
				: agentsOf(project).length > 0 || holds(project, active) || project.checkouts.some(({ checkout }) => checkout.source === "configured"),
		);
		const rest = filter ? [] : projects.filter((project) => !shown.includes(project));
		const others = (byPlace.get(OTHER) ?? []).filter((agent) => shownByFilter(props, agent));
		filterMatches += shown.length + others.length;
		const nodeRow = `node:${node}`;
		const nodeFolded = showNodeHeaders && !filter && prefs.folded.includes(node);
		const ready = view.link.kind === "ready";
		const block = (project: RailProject) => (
			<ProjectBlock
				key={project.id}
				{...props}
				node={node}
				home={home}
				project={project}
				byPlace={byPlace}
				active={active}
				parent={showNodeHeaders ? nodeRow : undefined}
			/>
		);
		return (
			<section key={node} aria-label={view.info.name} data-node-projects={node} data-node-state={state} className={cx(showNodeHeaders && "pb-1")}>
				{showNodeHeaders && (
					<button
						type="button"
						aria-current={node === currentNode ? "page" : undefined}
						aria-expanded={ops ? !nodeFolded : undefined}
						className={cx("mx-1.5 flex h-7 w-[calc(100%-12px)] items-center gap-2 rounded-[7px] px-2 text-left ws-nav-row", state !== "online" && "text-muted")}
						onClick={() => onNode(node)}
						{...(ops ? menuEvents((at) => onNodeMenu(node, at, true)) : {})}
						data-sidebar-row={nodeRow}
						data-node={node}
						data-node-state={state}
					>
						<NodeGlyph state={state} labelled={state !== "online"} />
						<span className="min-w-0 flex-1 truncate">
							<span className="text-[12px] font-medium text-ink">{view.info.name}</span>
							{view.info.host && <span className="ml-1.5 text-[11px] text-subtle">{view.info.host}</span>}
						</span>
						{nodeFolded && <span className="shrink-0 text-[11px] text-subtle">Collapsed</span>}
						{state !== "online" && <span className="shrink-0 text-[11px] text-subtle">{NODE_STATE_LABELS[state]}</span>}
					</button>
				)}
				{!nodeFolded && ready && !rail && (
					<p className="px-3 py-1.5 text-[12px] text-subtle" role="status">
						Listing repositories…
					</p>
				)}
				{!nodeFolded && ready && rail && projects.length === 0 && others.length === 0 && !filter && ops && (
					<div className="px-3 py-1.5 text-[12px] text-subtle" data-no-projects={node}>
						{ops.can(node, "checkouts") ? (
							<>
								No repositories yet.{" "}
								<button type="button" className="font-medium text-accent hover:underline" onClick={() => ops.addCheckout(node)} data-empty-add-checkout="">
									Add Repository…
								</button>
							</>
						) : (
							<span data-update-node="">Update pika-node on {view.info.name} to see its repositories and worktrees.</span>
						)}
					</div>
				)}
				{!nodeFolded && shown.map(block)}
				{!nodeFolded && others.length > 0 && (
					<OtherCard
						{...props}
						node={node}
						home={home}
						list={others}
						byPlace={byPlace}
						active={active}
						parent={showNodeHeaders ? nodeRow : undefined}
					/>
				)}
				{!nodeFolded && rest.length > 0 && (
					<>
						<button
							type="button"
							className="mx-1.5 flex h-7 w-[calc(100%-12px)] items-center gap-1.5 rounded-[7px] px-2.5 text-left text-[11.5px] text-subtle ws-nav-row"
							aria-expanded={more === node}
							onClick={() => setMore(more === node ? undefined : node)}
							data-sidebar-row={`more:${node}`}
							data-sidebar-parent={showNodeHeaders ? nodeRow : undefined}
							data-more-projects=""
						>
							{more === node ? "Fewer projects" : `${rest.length} more ${rest.length === 1 ? "project" : "projects"}`}
						</button>
						{more === node && rest.map(block)}
					</>
				)}
			</section>
		);
	});

	return (
		<>
			{filter && filterMatches === 0 && (
				<p className="px-3 py-2 text-[12px] text-subtle" role="status" data-no-matches="">
					No threads match “{filter}”
				</p>
			)}
			{renderedNodes}
		</>
	);
}

type BlockProps = ViewProps & {
	node: string;
	home: string;
	byPlace: ReadonlyMap<string, RailAgent[]>;
	active: string | undefined;
	parent?: string;
	/** The filter names the project itself: all its agents show. */
	projectHit?: boolean;
};

/** The strongest state and count of a folded group's threads. */
function FoldedSummary({ list, inbox, open }: { list: readonly RailAgent[]; inbox: Inbox; open: boolean }) {
	if (open) return null;
	const strongest = strongestSection(list.map((agent) => inbox.placements.get(agent.key)?.section ?? "quiet"));
	return (
		<span className="flex shrink-0 items-center gap-1.5 group-focus-within:invisible group-hover:invisible">
			{strongest && <ThreadGlyph mark={STRONGEST_MARK[strongest]} />}
			{list.length > 0 && <span className="text-[11px] text-subtle tnum">{list.length}</span>}
		</span>
	);
}

/** One project: collapsible heading with hover `+` and `⋯`; flattens directly to threads when there is 1 worktree, or nests crisp worktree sub-rows when 2+. */
function ProjectBlock(props: BlockProps & { project: RailProject }) {
	const { node, home, project, byPlace, inbox, filter, ops, renaming, setRenaming, commitRename, isCollapsed, toggleProject, onProjectMenu, parent } = props;
	const row = projectRow(node, project);
	const open = Boolean(filter) || !isCollapsed(node, project);
	const list = project.checkouts.flatMap(({ worktrees }) => worktrees.flatMap((worktree) => byPlace.get(worktree.place) ?? []));
	const onlyEntry = !project.showPaths && project.checkouts.length === 1 ? project.checkouts[0] : undefined;
	const only = onlyEntry?.checkout;
	const singleWorktree = onlyEntry && onlyEntry.worktrees.length === 1 ? onlyEntry.worktrees[0] : undefined;
	const primaryWorktree = project.checkouts[0]?.worktrees.find((worktree) => worktree.isMain) ?? project.checkouts[0]?.worktrees[0];
	const canStartThread = Boolean(ops?.connected(node) && ops.can(node, "agent") && ops.newRpcAgent && primaryWorktree && !primaryWorktree.prunable);
	const editing = renaming === row || renaming === `${row}\ncheckout`;
	const hint = only ? homePath(sanitize(only.path), home) : project.repository;
	const projectHit = Boolean(filter) && projectMatches(project, filter);
	const singleWorktreeAgents = singleWorktree
		? (byPlace.get(singleWorktree.place) ?? []).filter((agent) => !filter || projectHit || shownByFilter(props, agent))
		: [];
	const hoverRightPad = ops ? (canStartThread ? "group-hover:pr-13 group-focus-within:pr-13" : "group-hover:pr-8 group-focus-within:pr-8") : undefined;

	return (
		<section aria-label={project.name} data-project={project.id} className="mb-0.5">
			<div className="group relative flex items-center">
				{editing && ops ? (
					<div className="flex h-[30px] w-full items-center pr-3 pl-6">
						<InlineRename
							initial={renaming === row && project.serverKey ? project.name : sanitize(only?.name ?? project.name)}
							label={`Rename ${project.name}`}
							onCommit={(next) => commitRename(renaming, next)}
							onCancel={() => setRenaming(undefined)}
						/>
					</div>
				) : (
					<button
						type="button"
						aria-expanded={open}
						className={cx(
							"mx-1.5 flex h-[30px] w-[calc(100%-12px)] items-center gap-1.5 rounded-[7px] px-2 text-left text-[12.5px] ws-nav-row",
							hoverRightPad,
						)}
						{...tip(project.repository ? `${project.name} (${project.repository})` : hint)}
						onClick={() => toggleProject(node, project)}
						{...(ops ? menuEvents((at) => onProjectMenu(node, project, at)) : {})}
						data-sidebar-row={row}
						data-sidebar-parent={parent}
						data-project-heading=""
					>
						<Chevron open={open} />
						<FolderGlyph />
						<span className="min-w-0 flex-1 truncate font-medium text-ink" data-project-name="">
							{project.name}
						</span>
						<FoldedSummary list={list} inbox={inbox} open={open} />
					</button>
				)}
				{ops && !editing && (
					<span className="pointer-events-none absolute inset-y-0 right-2 flex items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
						{canStartThread && primaryWorktree && (
							<InlineHoverButton
								label={`New thread in ${project.name}`}
								rowKey={row}
								onClick={() => ops.newRpcAgent!(node, primaryWorktree.place)}
								attrs={{ "data-project-new-thread": project.id }}
							>
								<PlusIcon />
							</InlineHoverButton>
						)}
						<InlineHoverButton
							label={`${project.name} actions`}
							rowKey={row}
							onClick={(button) => onProjectMenu(node, project, menuBelow(button))}
							attrs={{ "data-card-more": "", "aria-haspopup": "menu" }}
						>
							<DotsIcon />
						</InlineHoverButton>
					</span>
				)}
			</div>
			{open && singleWorktree ? (
				<>
					{singleWorktreeAgents.length > 0 && (
						<ul className="space-y-0.5 px-1.5" aria-label={`Threads in ${project.name}`}>
							{singleWorktreeAgents.map((agent) => {
								const placement = inbox.placements.get(agent.key);
								return placement ? <AgentRow key={agent.key} {...props} agent={agent} placement={placement} parent={row} indent="project" /> : null;
							})}
						</ul>
					)}
					{onlyEntry?.checkout.truncated && <p className="py-0.5 pr-3 pl-7 text-[11px] text-subtle">More worktrees than the node lists</p>}
				</>
			) : (
				open &&
				project.checkouts.map(({ checkout, worktrees }) => (
					<CheckoutBlock key={checkout.id} {...props} checkout={checkout} worktrees={worktrees} showPath={project.showPaths} parent={row} projectHit={projectHit} />
				))
			)}
		</section>
	);
}

/** A checkout's row (only beside other checkouts of its project), then its worktree sub-rows. */
function CheckoutBlock(props: BlockProps & { checkout: Checkout; worktrees: readonly RailWorktree[]; showPath: boolean }) {
	const { node, home, checkout, worktrees, showPath, ops, renaming, setRenaming, commitRename, onCheckoutMenu, onPlace, parent } = props;
	const row = checkoutRow(node, checkout);
	const path = homePath(sanitize(checkout.path), home);
	const main = worktrees.find((worktree) => worktree.isMain) ?? worktrees[0];
	return (
		<div data-checkout={checkout.id}>
			{showPath && (
				<div className="group relative flex items-center">
					{renaming === row && ops ? (
						<div className="flex h-6 w-full items-center pr-3 pl-6">
							<InlineRename initial={sanitize(checkout.name)} label={`Rename ${sanitize(checkout.name)} on this node`} onCommit={(next) => commitRename(row, next)} onCancel={() => setRenaming(undefined)} />
						</div>
					) : (
						<button
							type="button"
							className={cx(
								"mx-1.5 flex h-6 w-[calc(100%-12px)] items-center gap-1.5 rounded-[6px] pr-2 pl-5 text-left text-[11.5px] text-subtle ws-nav-row",
								ops && "group-hover:pr-8 group-focus-within:pr-8",
							)}
							{...tip(checkout.path)}
							onClick={() => main && onPlace(node, main.place)}
							onDoubleClick={() => ops?.connected(node) && ops.can(node, "checkouts") && setRenaming(row)}
							{...(ops ? menuEvents((at) => onCheckoutMenu(node, checkout, at)) : {})}
							data-sidebar-row={row}
							data-sidebar-parent={parent}
							data-checkout-row=""
						>
							<Icon name="folder" size={11} className="shrink-0 text-subtle" />
							<span className="min-w-0 flex-1 truncate font-mono text-[11px]" data-checkout-path="">
								{path}
							</span>
							{checkout.named && <span className="shrink-0 truncate text-[11px]">{sanitize(checkout.name)}</span>}
						</button>
					)}
					{ops && renaming !== row && (
						<span className="pointer-events-none absolute inset-y-0 right-2 flex items-center opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
							<InlineHoverButton
								label={`${path} actions`}
								rowKey={row}
								onClick={(button) => onCheckoutMenu(node, checkout, menuBelow(button))}
								attrs={{ "data-card-more": "", "aria-haspopup": "menu" }}
							>
								<DotsIcon />
							</InlineHoverButton>
						</span>
					)}
				</div>
			)}
			{worktrees.map((worktree) => (
				<WorktreeCard key={worktree.place} {...props} checkout={checkout} worktree={worktree} parent={showPath ? row : parent} />
			))}
			{checkout.truncated && <p className="py-0.5 pr-3 pl-7 text-[11px] text-subtle">More worktrees than the node lists</p>}
		</div>
	);
}

/** One worktree sub-row (rendered when a project has 2+ worktrees or checkouts): single-line branch label + markers + threads underneath. */
function WorktreeCard(props: BlockProps & { checkout: Checkout; worktree: RailWorktree }) {
	const { node, home, checkout, worktree, byPlace, active, inbox, filter, projectHit, ops, onPlace, onWorktreeMenu, parent } = props;
	const row = placeRow(node, worktree.place);
	const list = (byPlace.get(worktree.place) ?? []).filter((agent) => !filter || projectHit || shownByFilter(props, agent));
	const worktreeMatchesFilter = !filter || projectHit || list.length > 0 || [worktree.title, worktree.meta ?? ""].some((text) => text.toLowerCase().includes(filter.toLowerCase()));
	if (!worktreeMatchesFilter) return null;
	const current = worktree.place === active;
	const canStartThread = Boolean(ops?.connected(node) && ops.can(node, "agent") && ops.newRpcAgent && !worktree.prunable);
	const hoverRightPad = ops ? (canStartThread ? "group-hover:pr-13 group-focus-within:pr-13" : "group-hover:pr-8 group-focus-within:pr-8") : undefined;
	return (
		<section aria-label={worktree.title} data-worktree-card={worktree.path}>
			<div className="group relative flex items-center">
				<button
					type="button"
					aria-current={current ? "true" : undefined}
					data-active={current ? "true" : undefined}
					className={cx(
						"mx-1.5 flex h-[28px] w-[calc(100%-12px)] items-center gap-1.5 rounded-[7px] pr-2 pl-5 text-left text-[12px] ws-nav-row",
						hoverRightPad,
						worktree.prunable && "text-subtle",
					)}
					{...tip(`${worktree.title} · ${homePath(sanitize(worktree.path), home)}`)}
					onClick={() => onPlace(node, worktree.place)}
					{...(ops ? menuEvents((at) => onWorktreeMenu(node, checkout, worktree, at)) : {})}
					data-sidebar-row={row}
					data-sidebar-parent={parent}
					data-worktree-open=""
					data-main={worktree.isMain ? "" : undefined}
				>
					<Icon name={checkout.kind === "folder" ? "folder" : "branch"} size={12} className="shrink-0 text-subtle" />
					<span className="min-w-0 flex-1 truncate">
						<span className="font-medium" data-worktree-title="" {...(worktree.meta ? { "data-worktree-meta": "" } : {})}>
							{worktree.label}
						</span>
						<WorktreeMarkers worktree={worktree} />
					</span>
				</button>
				{ops && (
					<span className="pointer-events-none absolute inset-y-0 right-2 flex items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
						{canStartThread && (
							<InlineHoverButton
								label={`New thread in ${worktree.label}`}
								rowKey={row}
								onClick={() => ops.newRpcAgent!(node, worktree.place)}
								attrs={{ "data-worktree-new-thread": worktree.path }}
							>
								<PlusIcon />
							</InlineHoverButton>
						)}
						<InlineHoverButton
							label={`${worktree.title} actions`}
							rowKey={row}
							onClick={(button) => onWorktreeMenu(node, checkout, worktree, menuBelow(button))}
							attrs={{ "data-card-more": "", "aria-haspopup": "menu" }}
						>
							<DotsIcon />
						</InlineHoverButton>
					</span>
				)}
			</div>
			{list.length > 0 && (
				<ul className="space-y-0.5 px-1.5" aria-label={`Threads in ${worktree.label}`}>
					{list.map((agent) => {
						const placement = inbox.placements.get(agent.key);
						return placement ? <AgentRow key={agent.key} {...props} agent={agent} placement={placement} parent={row} indent="worktree" /> : null;
					})}
				</ul>
			)}
		</section>
	);
}

/** The node's "Other" group: only rendered when non-empty, using the exact same collapsible heading + single-line 30 px thread rows. */
function OtherCard(props: BlockProps & { list: readonly RailAgent[] }) {
	const { node, list, inbox, filter, prefs, fold, ops, onOtherMenu, parent } = props;
	const active = props.active === OTHER;
	const row = OTHER_ROW(node);
	const open = Boolean(filter) || !prefs.folded.includes(`${node}\n${OTHER}`);
	const canStartThread = Boolean(ops?.connected(node) && ops.can(node, "agent") && ops.newRpcAgent);
	const hoverRightPad = ops ? (canStartThread ? "group-hover:pr-13 group-focus-within:pr-13" : "group-hover:pr-8 group-focus-within:pr-8") : undefined;
	return (
		<section aria-label="Other" data-worktree-card={OTHER} className="mb-0.5">
			<div className="group relative flex items-center">
				<button
					type="button"
					aria-current={active ? "true" : undefined}
					aria-expanded={open}
					data-active={active ? "true" : undefined}
					className={cx(
						"mx-1.5 flex h-[30px] w-[calc(100%-12px)] items-center gap-1.5 rounded-[7px] px-2 text-left text-[12.5px] ws-nav-row",
						hoverRightPad,
					)}
					{...tip("Threads outside listed repositories")}
					onClick={() => fold(`${node}\n${OTHER}`)}
					{...(ops ? menuEvents((at) => onOtherMenu(node, at)) : {})}
					data-sidebar-row={row}
					data-sidebar-parent={parent}
					data-worktree-open=""
				>
					<Chevron open={open} />
					<FolderGlyph className="opacity-65" />
					<span className="min-w-0 flex-1 truncate font-medium text-muted">Other</span>
					<FoldedSummary list={list} inbox={inbox} open={open} />
				</button>
				{ops && (
					<span className="pointer-events-none absolute inset-y-0 right-2 flex items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
						{canStartThread && (
							<InlineHoverButton
								label="New thread in Home"
								rowKey={row}
								onClick={() => ops.newRpcAgent!(node, OTHER)}
								attrs={{ "data-other-new-thread": "" }}
							>
								<PlusIcon />
							</InlineHoverButton>
						)}
						<InlineHoverButton
							label="Other actions"
							rowKey={row}
							onClick={(button) => onOtherMenu(node, menuBelow(button))}
							attrs={{ "data-card-more": "", "aria-haspopup": "menu" }}
						>
							<DotsIcon />
						</InlineHoverButton>
					</span>
				)}
			</div>
			{open && list.length > 0 && (
				<ul className="space-y-0.5 px-1.5" aria-label="Threads in Other">
					{list.map((agent) => {
						const placement = inbox.placements.get(agent.key);
						return placement ? <AgentRow key={agent.key} {...props} agent={agent} placement={placement} parent={row} indent="project" /> : null;
					})}
				</ul>
			)}
		</section>
	);
}

const STRONGEST_MARK: Record<Exclude<Section, "quiet">, PaneMark> = { needs: "waiting", failed: "error", done: "done", working: "working" };

/** The section that says the most of a folded group's agents, for its dot: needs you, failed, done, working. */
export function strongestSection(sections: readonly Section[]): Exclude<Section, "quiet"> | undefined {
	for (const section of ["needs", "failed", "done", "working"] as const) if (sections.includes(section)) return section;
	return undefined;
}

/** Subtle status glyph for single-line 30 px thread rows: turning ring when working, 6 px semantic dot when needs/failed/unread, whisper-quiet dot when idle. */
function ThreadGlyph({ mark, unread = false }: { mark: PaneMark; unread?: boolean }) {
	const label = unread ? "Unread" : markLabel(mark);
	return (
		<span
			className="inline-flex size-3 shrink-0 items-center justify-center"
			role="img"
			aria-label={label}
			data-pane-mark={mark}
			{...(unread ? { "data-unread": "" } : {})}
		>
			{mark === "working" ? (
				<span className="ws-working-ring block size-[10px] rounded-full border-[1.5px] border-blue-glyph border-t-transparent motion-reduce:border-t-blue-glyph/40" />
			) : mark === "stale" ? (
				<span className="block size-[10px] rounded-full border-[1.5px] border-dashed border-subtle" />
			) : mark === "waiting" ? (
				<span className="block size-[6px] rounded-full bg-yellow-glyph" />
			) : mark === "error" ? (
				<span className="block size-[6px] rounded-full bg-red-glyph" />
			) : mark === "done" ? (
				<span className="block size-[6px] rounded-full bg-green-glyph" />
			) : (
				<span className="block size-[5px] rounded-full bg-subtle/35" />
			)}
		</span>
	);
}

/** Quiet 11 px tabular relative age (or elapsed duration while running). */
function StatusSlot({ placement, now }: { placement: Placement; now: number }) {
	switch (placement.section) {
		case "working":
			return <>{placement.stale ? shortAgo(placement.changedAt, now) : elapsed(placement.since, now)}</>;
		case "quiet":
			return <>{shortAgo(placement.changedAt, now)}</>;
		default:
			return <>{shortAgo(placement.since, now)}</>;
	}
}

type RowIndent = "flat" | "project" | "worktree";

const ROW_INDENT_CLASS: Record<RowIndent, string> = {
	flat: "px-2",
	project: "pr-2 pl-5",
	worktree: "pr-2 pl-7",
};

const RENAME_INDENT_CLASS: Record<RowIndent, string> = {
	flat: "left-[28px]",
	project: "left-[40px]",
	worktree: "left-[48px]",
};

const ACTIVITY_INDENT_PX: Record<RowIndent, number> = {
	flat: 28,
	project: 40,
	worktree: 48,
};

/** Single-line 30 px thread row: subtle status glyph, truncated 12.5 px title, quiet 11 px relative age swapping on hover to `⋯` + close/stop. */
function AgentRow({
	agent,
	placement,
	parent,
	indent,
	inbox,
	selected,
	homeOf,
	onAgent,
	canClosePane,
	onClosePane,
	onKill,
	onRowMenu,
	ops,
	renaming,
	setRenaming,
}: ViewProps & { agent: RailAgent; placement: Placement; parent: string; indent: RowIndent }) {
	const { node, key } = agent;
	const target = railItemTarget(agent);
	const rowId = railItemId(agent);
	const exited = railItemExited(agent);
	const state = nodeLinkState(node);
	const mark = sectionMark(placement.section, target, placement.stale);
	const current = key === selected;
	const unread = placement.section === "done" && !placement.held;
	const label = railItemLabel(agent);
	const attention = attentionText(target, placement, inbox.now) ?? (placement.section === "needs" ? NEED_LABELS[needKind(target)] : undefined);
	const home = homeOf(node.info.id);
	const cwd = railItemCwd(agent);
	const shortCwd = homePath(cwd, home);
	const nodeLabel = state !== "online" ? `${node.info.name} (${NODE_STATE_LABELS[state]})` : node.info.name;
	const tooltipText = [attention, agent.where, nodeLabel, shortCwd].filter(Boolean).join(" · ");
	const children = agent.terminal ? childActivities(agent.terminal) : [];
	const closable = canClosePane(key);
	const showKillAction = !closable && (!agent.agent || !exited);
	const canRenameThis = !agent.agent && agent.terminal !== undefined;

	return (
		<li className="ws-row group relative" data-terminal={rowId} data-pane-state={mark} data-section={placement.section}>
			<button
				type="button"
				aria-current={current ? "true" : undefined}
				data-active={current ? "true" : undefined}
				className={cx(
					"flex h-[30px] w-full items-center gap-2 rounded-[7px] text-left ws-nav-row",
					ROW_INDENT_CLASS[indent],
					closable || showKillAction ? "group-focus-within:pr-[54px] group-hover:pr-[54px]" : "group-focus-within:pr-8 group-hover:pr-8",
					state !== "online" && "opacity-60",
				)}
				{...tip(tooltipText)}
				onClick={() => onAgent(key)}
				{...menuEvents((at) => onRowMenu(key, at))}
				data-sidebar-row={key}
				data-sidebar-parent={parent}
				data-agent-row={rowId}
				{...(state !== "online" ? { "data-row-node-state": state } : {})}
			>
				<ThreadGlyph mark={mark} unread={unread} />
				<span
					className={cx(
						"min-w-0 flex-1 truncate text-[12.5px]",
						current || unread ? "font-medium text-ink" : "font-normal text-muted group-hover:text-ink",
						renaming === key && ops && "invisible",
					)}
					data-agent-label=""
				>
					{label}
				</span>
				<span className="shrink-0 text-[11px] text-subtle tnum group-focus-within:hidden group-hover:hidden" data-status-slot="">
					<StatusSlot placement={placement} now={inbox.now} />
				</span>
			</button>
			{canRenameThis && renaming === key && ops && (
				<div className={cx("absolute top-[1px] right-2 flex", RENAME_INDENT_CLASS[indent])}>
					<InlineRename
						initial={agent.terminal!.label ?? label}
						label={`Rename ${label}`}
						onCommit={(next) => {
							setRenaming(undefined);
							ops.renameAgent(key, next);
						}}
						onCancel={() => setRenaming(undefined)}
					/>
				</div>
			)}
			<span
				className="pointer-events-none absolute inset-y-0 right-1.5 flex items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100"
				data-row-actions=""
			>
				<RowAction
					label={`Actions for ${label}`}
					onClick={(button) => onRowMenu(key, menuBelow(button))}
					rowKey={key}
					action="more"
					hasPopup
				>
					<DotsIcon />
				</RowAction>
				{closable && (
					<RowAction label={`Close ${label}'s pane`} onClick={() => onClosePane(key)} rowKey={key} action="close-pane">
						<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
							<path d="M3 3l6 6M9 3l-6 6" />
						</svg>
					</RowAction>
				)}
				{showKillAction && (
					<RowAction
						label={exited ? `Remove ${label}` : `Kill ${label}`}
						onClick={() => onKill(key, ops ? !exited && killNeedsConfirm(placement.section) : true)}
						rowKey={key}
						action={exited ? "remove" : "kill"}
					>
						<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
							{exited ? (
								<path d="M2.5 3.5h7M4.5 3.5V2.5h3v1M3.5 3.5l.5 6.5h4l.5-6.5" />
							) : (
								<path d="M3 3l6 6M9 3l-6 6" />
							)}
						</svg>
					</RowAction>
				)}
			</span>
			{children.length > 0 && <ActivityRows activities={children} parentKey={key} parentLabel={label} now={inbox.now} indent={ACTIVITY_INDENT_PX[indent]} onOpen={() => onAgent(key)} />}
		</li>
	);
}

function RowAction({
	label,
	onClick,
	rowKey,
	action,
	hasPopup = false,
	children,
}: {
	label: string;
	onClick: (button: HTMLElement) => void;
	rowKey: string;
	action: string;
	hasPopup?: boolean;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			tabIndex={-1}
			className="flex size-[22px] items-center justify-center rounded-[5px] ws-ghost"
			aria-label={label}
			aria-haspopup={hasPopup ? "menu" : undefined}
			{...tip(label)}
			onClick={(event) => {
				event.stopPropagation();
				onClick(event.currentTarget);
			}}
			data-sidebar-action-for={rowKey}
			data-row-action={action}
		>
			{children}
		</button>
	);
}

/** How many of a pane's background activities show as rows; the rest are counted. */
const ACTIVITY_ROWS = 4;

/** A pane's background activities (subagents, Herder steps) under it, indented; each opens the pane. */
function ActivityRows({ activities, parentKey, parentLabel, now, indent, onOpen }: { activities: Activity[]; parentKey: string; parentLabel: string; now: number; indent: number; onOpen: () => void }) {
	const shown = activities.slice(0, ACTIVITY_ROWS);
	const hidden = activities.length - shown.length;
	return (
		<ul aria-label={`${parentLabel}'s background activities`} data-activities={parentKey}>
			{shown.map((activity) => {
				const mark: PaneMark = activity.state === "waiting" ? "waiting" : "working";
				const progress = activity.progress ? `${activity.progress.completed}/${activity.progress.total}` : undefined;
				return (
					<li key={`${activity.source}\n${activity.id}`}>
						<button
							type="button"
							className="flex h-6 w-full items-center gap-2 rounded-[6px] pr-2 text-left text-[12px] ws-nav-row"
							style={{ paddingLeft: indent }}
							{...tip(`${sanitize(activity.label)} (${markLabel(mark).toLowerCase()})`)}
							onClick={onOpen}
							data-sidebar-row={`${parentKey}\nactivity:${activity.source}\n${activity.id}`}
							data-sidebar-parent={parentKey}
							data-activity-row={activity.id}
						>
							<ThreadGlyph mark={mark} />
							<span className="min-w-0 flex-1 truncate">{sanitize(activity.label)}</span>
							{progress && <span className="shrink-0 text-[11px] text-subtle tnum">{progress}</span>}
							{activity.startedAt !== undefined && <span className="shrink-0 text-[11px] text-subtle tnum">{elapsed(activity.startedAt, now)}</span>}
						</button>
					</li>
				);
			})}
			{hidden > 0 && (
				<li className="flex h-5 items-center text-[11px] text-subtle" style={{ paddingLeft: indent + 18 }}>
					{hidden} more
				</li>
			)}
		</ul>
	);
}

/**
 * RFC-004 agent-first rail: tracks managed `AgentSession` threads exclusively (excluding archived threads);
 * auxiliary `term.*` shells open in `ShellTab` without polluting `AgentRail` or `Inbox`.
 */
export function railAgents(
	nodes: readonly NodeView[],
	placeOf: (node: string, item: Pick<TerminalInfo, "checkoutId" | "worktreePath">) => string,
	whereOf: (node: string, place: string) => string | undefined = () => undefined,
): RailAgent[] {
	return nodes.flatMap((view) =>
		(view.agents ?? [])
			.filter((agent) => !agent.archived)
			.map((agent) => {
				const place = placeOf(view.info.id, agent);
				const where = place === OTHER ? undefined : whereOf(view.info.id, place);
				return { key: agentInboxKey(view.info.id, agent.agentId), node: view, agent, place, ...(where ? { where } : {}) };
			}),
	);
}

/** The rail's badge, beside the button that shows it while it is hidden. */
export function InboxBadge({ badge }: { badge: { kind: "attention" | "working"; count: number } | undefined }) {
	if (!badge) return null;
	return (
		<span className="inline-flex items-center gap-1 text-[11.5px] tnum" data-inbox-badge={badge.kind}>
			<StatusGlyph mark={badge.kind === "attention" ? "waiting" : "working"} size={11} />
			<span className={badge.kind === "attention" ? "font-medium text-yellow" : "text-muted"}>{badge.count}</span>
		</span>
	);
}
