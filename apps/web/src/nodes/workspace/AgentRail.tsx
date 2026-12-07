import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type MutableRefObject, type ReactNode } from "react";
import { Icon } from "../../components/icons";
import { cx } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "../../components/ui-shadcn/dropdown-menu";
import { copyText } from "../../lib/clipboard";
import { storageKey } from "../../lib/storage";
import type { WorkspaceSummary } from "../../lib/types";
import { SidebarGlyph } from "../chrome/Chrome";
import { InlineRename } from "../chrome/InlineRename";
import { isMenuKey, menuAtPointer, menuBelow, useMenu, type MenuAnchor, type MenuEntry } from "../chrome/Menu";
import { tip } from "../chrome/Tooltips";
import { agentLabel, homePath, paneLabel, paneSession, type NodeView } from "../client";
import { sanitize, type Activity, type AgentInfo, type Checkout, type TerminalInfo } from "../contract";
import { actionShortcut, type PageCommands } from "../keys";
import {
	AGENT_GROUP_BY_OPTIONS,
	effectiveWorkspaceId,
	groupAgentsByDirectory,
	groupAgentsByMachine,
	groupAgentsByProject,
	groupAgentsByWorkspace,
	groupByLabel,
	isAgentGroupBy,
	type AgentGroupBy,
	type DirectoryGroupItem,
	type ProjectGroupItem,
} from "./agent-grouping";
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
import {
	addMenu,
	agentMenu,
	canonicalProjectMenu,
	checkoutMenu,
	directoryMenu,
	killNeedsConfirm,
	nodeMenu,
	otherMenu,
	projectMenu,
	sidebarBackgroundMenu,
	workspaceGroupMenu,
	worktreeMenu,
	type CanonicalProjectTarget,
	type CheckoutMenuActions,
	type CheckoutMenuState,
} from "./rail-menus";
import { installRailTree } from "./rail-tree";
import { markLabel, sectionMark, StatusGlyph, WorkingRing, type PaneMark } from "./status";
import { OTHER } from "./store";

export type { AgentGroupBy } from "./agent-grouping";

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

export type RailView = AgentGroupBy;

export interface RailPrefs {
	view: RailView;
	/** Status sections the user folded. */
	collapsed: Section[];
	/**
	 * What grouped views fold in this browser: workspaces (`ws:<id>`), canonical projects (`proj:<key>`),
	 * machines (`node:<id>`), directories (`dir:<key>`), legacy nodes (by id), `node\n<project id>`, and `node\nother:`.
	 */
	folded: string[];
}

export const RAIL_KEY = "pika.nodes.rail";
const RAIL_DEFAULTS: RailPrefs = { view: "project", collapsed: [], folded: [] };

function normalizeRailView(raw: unknown): RailView {
	if (isAgentGroupBy(raw)) return raw;
	if (raw === "projects") return "project";
	if (raw === "status") return "recents";
	return RAIL_DEFAULTS.view;
}

export function loadRailPrefs(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): RailPrefs {
	try {
		const parsed: unknown = JSON.parse(storage?.getItem(storageKey(RAIL_KEY)) ?? "{}");
		if (!parsed || typeof parsed !== "object") return RAIL_DEFAULTS;
		const stored = parsed as Partial<Record<keyof RailPrefs, unknown>>;
		const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined);
		return {
			view: normalizeRailView(stored.view),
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
	/** Opens the Add Node / Machine enrollment dialog directly inside Workspace. */
	onAddNode?: () => void;
	/** Navigates to Nodes/Devices management inside Pika Archive. */
	onManageNodes?: () => void;
	/** Live count of active/working sessions surfaced beside the Active fleet quick row. */
	activeFleetCount?: number;
	/** Quiet label for the Active fleet / Sessions quick row (defaults to `"Active fleet"`). */
	activeFleetLabel?: string;
	/** Opens the live Active fleet / Agent overview view. */
	onOpenActiveFleet?: () => void;
	/** Collapses the left sidebar (`[◧]` button in the 40 px sidebar header). */
	onCollapse?: () => void;
	/** RFC-008 server-authoritative Workspaces for the `Workspace` group view & `Move to Workspace` menu. */
	workspaces?: readonly WorkspaceSummary[];
	/** Server-authoritative `workspaceId` overrides keyed by `${nodeId}\n${agentId}`. */
	agentWorkspaceOverrides?: ReadonlyMap<string, string | null>;
	/** Opens the Create Workspace dialog. */
	onCreateWorkspace?: () => void;
	/** Opens the Rename Workspace dialog. */
	onRenameWorkspace?: (workspace: WorkspaceSummary) => void;
	/** Opens the Delete Workspace confirmation dialog. */
	onDeleteWorkspace?: (workspace: WorkspaceSummary) => void;
	/** Opens the Workspace's 1:1 `#ws-*` Chatroom directly in the Chatrooms domain. */
	onOpenWorkspaceChatroom?: (workspace: WorkspaceSummary) => void;
	/** Moves a coding Agent to `workspaceId` (or `null` to ungroup) via server-authoritative `PUT /api/v1/workspaces/agents/:nodeId/:agentId`. */
	onAssignAgentWorkspace?: (nodeId: string, agentId: string, workspaceId: string | null) => void;
	/** Optional read-only thread prefetch callback (`120ms` hover/focus debounced on managed RPC agent rows). */
	onPrefetchAgent?: (nodeId: string, agentId: string) => void;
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
	const [onlyNeeds, setOnlyNeeds] = useState(false);
	const filterFocusRequested = useRef(false);
	const list = useRef<HTMLDivElement>(null);
	const filterField = useRef<HTMLInputElement>(null);
	const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => (list.current ? installRailTree(list.current) : undefined), []);
	const rowMenu = useMenu();
	const { ops, onPrefetchAgent } = props;
	const showFilter = filterOpen || filter.length > 0;

	const cancelPrefetch = useCallback(() => {
		if (prefetchTimerRef.current !== null) {
			clearTimeout(prefetchTimerRef.current);
			prefetchTimerRef.current = null;
		}
	}, []);

	const schedulePrefetch = useCallback(
		(nodeId: string, agentId: string) => {
			cancelPrefetch();
			if (!onPrefetchAgent) return;
			prefetchTimerRef.current = setTimeout(() => {
				prefetchTimerRef.current = null;
				onPrefetchAgent(nodeId, agentId);
			}, 120);
		},
		[cancelPrefetch, onPrefetchAgent],
	);

	useEffect(() => cancelPrefetch, [cancelPrefetch]);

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
		const currentWorkspaceId = item.agent ? effectiveWorkspaceId(item, props.agentWorkspaceOverrides) : null;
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
						...(item.agent ? { isRpc: true, workspaceId: currentWorkspaceId, workspaces: props.workspaces ?? [] } : {}),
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
						...(item.agent && props.onAssignAgentWorkspace
							? { assignWorkspace: (wid) => props.onAssignAgentWorkspace!(node, item.agent!.agentId, wid) }
							: {}),
						...(item.agent && props.onCreateWorkspace ? { createWorkspace: props.onCreateWorkspace } : {}),
					},
				)
			: [
					{ id: "open", label: "Open", icon: "terminal", run: () => props.onAgent(key) },
					...(item.agent && props.onAssignAgentWorkspace
						? [
								{
									id: "move-workspace",
									label: "Move to Workspace",
									icon: "folder" as const,
									run: () => {},
									submenu: [
										...(props.workspaces ?? []).map((ws) => ({
											id: `move-workspace:${ws.id}`,
											label: ws.name,
											checked: currentWorkspaceId === ws.id,
											run: () => props.onAssignAgentWorkspace!(node, item.agent!.agentId, ws.id),
										})),
										...(currentWorkspaceId
											? [
													"separator" as const,
													{
														id: "ungroup-workspace",
														label: "Ungroup",
														icon: "close" as const,
														run: () => props.onAssignAgentWorkspace!(node, item.agent!.agentId, null),
													},
												]
											: []),
									],
								},
							]
						: []),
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

	// A project heading's menu; with one checkout, the heading stands for it and offers New Agent / Shell / checkout actions too.
	const onProjectMenu = (node: string, project: RailProject, at: MenuAt) => {
		if (!ops) return;
		const onlyEntry = project.checkouts.length === 1 ? project.checkouts[0] : undefined;
		const only = onlyEntry?.checkout;
		const primaryWorktree = onlyEntry ? (onlyEntry.worktrees.find((wt) => wt.isMain) ?? onlyEntry.worktrees[0]) : undefined;
		const canStartHere = Boolean(primaryWorktree && !primaryWorktree.prunable);
		const row = projectRow(node, project);
		const actions = only && checkoutActions(node, only, row);
		const items = projectMenu(
			{
				nodeName: nodeName(node),
				connected: connected(node),
				canCheckouts: canCheckouts(node),
				canAgent: can(node, "agent"),
				persisted: project.serverKey !== null,
				collapsed: isCollapsed(node, project),
				...(project.repository ? { repository: project.repository } : {}),
				...(primaryWorktree?.branch ? { branch: primaryWorktree.branch } : {}),
				worktreeFrom: project.checkouts.map(({ checkout }) => ({ checkout, label: homePath(sanitize(checkout.path), props.homeOf(node)) })),
				...(only ? { checkout: checkoutState(node, only) } : {}),
			},
			{
				...(canStartHere && ops.newRpcAgent ? { newRpcAgent: () => ops.newRpcAgent!(node, primaryWorktree!.place) } : {}),
				...(canStartHere ? { newTerminal: () => ops.newTerminal(node, primaryWorktree!.place, false) } : {}),
				newWorktree: (checkoutId) => ops.newWorktree(node, checkoutId),
				rename: () => setRenaming(row),
				fold: () => toggleProject(node, project),
				...(primaryWorktree?.branch ? { copyBranch: () => void copyText(primaryWorktree.branch!) } : {}),
				copyRepository: () => void copyText(project.repository ?? ""),
				...(actions ? { checkout: { ...actions, rename: () => setRenaming(`${row}\ncheckout`) } } : {}),
			},
		);
		rowMenu.open({ ...at, items, label: project.name, attrs: { "data-project-menu": row } });
	};

	const onCanonicalProjectMenu = (group: ProjectGroupItem, at: MenuAt) => {
		const foldKey = `proj:${group.projectKey}`;
		const targets: CanonicalProjectTarget[] = [];
		const seenNodes = new Set<string>();
		for (const { nodeId, project } of group.railProjects ?? []) {
			if (!connected(nodeId) || seenNodes.has(nodeId)) continue;
			const wt = project.checkouts[0]?.worktrees.find((w) => w.isMain) ?? project.checkouts[0]?.worktrees[0];
			if (!wt || wt.prunable) continue;
			seenNodes.add(nodeId);
			targets.push({ nodeId, nodeName: nodeName(nodeId), place: wt.place, canAgent: can(nodeId, "agent") });
		}
		const items = canonicalProjectMenu(
			{
				folded: prefs.folded.includes(foldKey),
				...(group.repository ? { repository: group.repository } : {}),
				...(group.projectRoot ? { projectRoot: group.projectRoot } : {}),
				targets,
			},
			{
				...(ops?.newRpcAgent ? { newRpcAgent: (targetNode, place) => ops.newRpcAgent!(targetNode, place) } : {}),
				...(ops ? { newTerminal: (targetNode, place) => ops.newTerminal(targetNode, place, false) } : {}),
				fold: () => fold(foldKey),
				...(group.repository ? { copyRepository: () => void copyText(group.repository!) } : {}),
				...(group.projectRoot ? { copyPath: () => void copyText(group.projectRoot!) } : {}),
			},
		);
		rowMenu.open({ ...at, items, label: group.displayName, attrs: { "data-canonical-project-menu": group.projectKey } });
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

	const onNodeMenu = (node: string, at: MenuAt, foldable: boolean, foldKey = node) => {
		if (!ops) return;
		const view = props.nodes.find((item) => item.info.id === node);
		const fingerprint = ops.fingerprint(node);
		const host = view?.info.host?.trim() ? sanitize(view.info.host.trim()) : undefined;
		const items = nodeMenu(
			{
				nodeName: nodeName(node),
				connected: connected(node),
				canCheckouts: canCheckouts(node),
				canAgent: can(node, "agent"),
				canRtc: can(node, "rtc"),
				...(host ? { host } : {}),
				...(fingerprint ? { fingerprint } : {}),
				pinned: Boolean(view?.pin),
				foldable,
				folded: prefs.folded.includes(foldKey),
			},
			{
				...(ops.newRpcAgent ? { newRpcAgent: () => ops.newRpcAgent!(node, OTHER) } : {}),
				newTerminal: () => ops.newTerminal(node, OTHER, false),
				addCheckout: () => ops.addCheckout(node),
				...(ops.cloneCheckout ? { cloneCheckout: () => ops.cloneCheckout!(node) } : {}),
				...(ops.openDesktop ? { openDesktop: () => ops.openDesktop!(node) } : {}),
				...(host ? { copyHost: () => void copyText(host) } : {}),
				copyFingerprint: () => void copyText(fingerprint ?? ""),
				...(props.onManageNodes ? { manageNode: props.onManageNodes } : {}),
				repair: () => ops.repair(node),
				fold: () => fold(foldKey),
			},
		);
		rowMenu.open({ ...at, items, label: nodeName(node), attrs: { "data-node-menu": node } });
	};

	const onWorkspaceMenu = (workspace: WorkspaceSummary, at: MenuAt) => {
		const foldKey = `ws:${workspace.id}`;
		const items = workspaceGroupMenu(
			{ workspace, folded: prefs.folded.includes(foldKey) },
			{
				openChatroom: () => props.onOpenWorkspaceChatroom?.(workspace),
				rename: () => props.onRenameWorkspace?.(workspace),
				deleteWorkspace: () => props.onDeleteWorkspace?.(workspace),
				fold: () => fold(foldKey),
			},
		);
		rowMenu.open({ ...at, items, label: workspace.name, attrs: { "data-workspace-menu": workspace.id } });
	};

	const onUngroupedWorkspaceMenu = (at: MenuAt) => {
		const foldKey = "ws:ungrouped";
		const folded = prefs.folded.includes(foldKey);
		const items: MenuEntry[] = [
			{ id: "fold-ungrouped", label: folded ? "Expand" : "Collapse", icon: "fold", run: () => fold(foldKey) },
			...(props.onCreateWorkspace ? ["separator" as const, { id: "create-workspace", label: "New Workspace…", icon: "folder" as const, run: props.onCreateWorkspace }] : []),
		];
		rowMenu.open({ ...at, items, label: "Ungrouped", attrs: { "data-workspace-menu": "ungrouped" } });
	};

	const onDirectoryMenu = (group: DirectoryGroupItem, at: MenuAt) => {
		const foldKey = `dir:${group.key}`;
		const firstPlace = group.agents[0]?.place;
		const resolvedPlace = firstPlace && firstPlace !== OTHER ? firstPlace : OTHER;
		const canReveal = Boolean(ops && resolvedPlace !== OTHER && props.railNodeOf(group.nodeId)?.places.has(resolvedPlace));
		const items = directoryMenu(
			{
				nodeName: group.nodeName,
				connected: connected(group.nodeId),
				canAgent: can(group.nodeId, "agent"),
				canReveal,
				folded: prefs.folded.includes(foldKey),
			},
			{
				...(ops?.newRpcAgent ? { newRpcAgent: () => ops.newRpcAgent!(group.nodeId, resolvedPlace) } : {}),
				...(ops ? { newTerminal: () => ops.newTerminal(group.nodeId, resolvedPlace, false) } : {}),
				...(canReveal && ops ? { reveal: () => ops.revealPlace(group.nodeId, resolvedPlace) } : {}),
				copyPath: () => void copyText(group.cwd),
				fold: () => fold(foldKey),
			},
		);
		rowMenu.open({ ...at, items, label: group.label, attrs: { "data-directory-menu": group.key } });
	};

	/** Unified header `⋯` menu: 5-mode Group by + repository / worktree / agent / node actions. */
	const onOptionsMenu = (button: HTMLElement) => {
		const viewEntries: MenuEntry[] = [
			{ kind: "header", label: "Group by" },
			...AGENT_GROUP_BY_OPTIONS.map((opt) => ({
				id: `view-${opt.id}`,
				label: opt.label,
				checked: prefs.view === opt.id,
				run: () => setPrefs({ view: opt.id }),
			})),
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
		if (props.onAddNode || props.onManageNodes) {
			items.push("separator");
			if (props.onAddNode) {
				items.push({ id: "add-node", label: "Add node…", icon: "node", run: props.onAddNode });
			}
			if (props.onManageNodes) {
				items.push({ id: "manage-nodes", label: "Manage nodes…", icon: "settings", run: props.onManageNodes });
			}
		}
		rowMenu.open({ ...menuBelow(button), items, label: "Sidebar", attrs: { "data-add-menu": "", "data-rail-options-menu": "" } });
	};

	const checkoutNodes = props.nodes.filter((view) => connected(view.info.id) && canCheckouts(view.info.id));

	const onAddProjectClick = (button: HTMLElement) => {
		if (!ops || checkoutNodes.length === 0) return;
		if (checkoutNodes.length === 1 && !ops.cloneCheckout) {
			ops.addCheckout(checkoutNodes[0]!.info.id);
			return;
		}
		if (checkoutNodes.length === 1) {
			const only = checkoutNodes[0]!;
			const items: MenuEntry[] = [
				{ id: `add-checkout:${only.info.id}`, label: "Add Existing Repository…", icon: "folder", run: () => ops.addCheckout(only.info.id) },
				{ id: `clone-checkout:${only.info.id}`, label: "Clone or Create Repository…", icon: "branch", run: () => ops.cloneCheckout!(only.info.id) },
			];
			rowMenu.open({ ...menuBelow(button), items, label: "Add Project", attrs: { "data-add-project-menu": "" } });
			return;
		}
		const items: MenuEntry[] = [
			{ kind: "header", label: "Add Existing Repository" },
			...checkoutNodes.map((view) => ({
				id: `add-checkout:${view.info.id}`,
				label: view.info.name,
				icon: "folder" as const,
				run: () => ops.addCheckout(view.info.id),
			})),
			...(ops.cloneCheckout
				? [
						"separator" as const,
						{ kind: "header" as const, label: "Clone or Create Repository" },
						...checkoutNodes.map((view) => ({
							id: `clone-checkout:${view.info.id}`,
							label: view.info.name,
							icon: "branch" as const,
							run: () => ops.cloneCheckout!(view.info.id),
						})),
					]
				: []),
		];
		rowMenu.open({ ...menuBelow(button), items, label: "Add Project", attrs: { "data-add-project-menu": "" } });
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

	const onSidebarBackgroundMenu = (at: MenuAt) => {
		const viewFoldPrefix =
			prefs.view === "workspace"
				? "ws:"
				: prefs.view === "machine"
					? "machine:"
					: prefs.view === "directory"
						? "dir:"
						: prefs.view === "project"
							? "proj:"
							: null;
		const expandAll = () => {
			if (prefs.view === "recents") {
				setPrefs({ collapsed: [] });
				return;
			}
			setPrefs({ folded: [] });
			if (ops) {
				for (const view of props.nodes) {
					for (const project of props.railNodeOf(view.info.id)?.projects ?? []) {
						if (project.serverKey && project.collapsed) ops.setCollapsed(project, false);
					}
				}
			}
		};
		const collapseAll = () => {
			if (prefs.view === "recents") {
				setPrefs({ collapsed: [...SECTIONS] });
				return;
			}
			const nextFolded = new Set(prefs.folded);
			if (prefs.view === "workspace") {
				for (const ws of props.workspaces ?? []) nextFolded.add(`ws:${ws.id}`);
				nextFolded.add("ws:ungrouped");
			} else if (prefs.view === "machine") {
				for (const view of props.nodes) nextFolded.add(`machine:${view.info.id}`);
			} else if (prefs.view === "directory") {
				for (const agent of props.agents.values()) {
					const rawCwd = agent.agent ? sanitize(agent.agent.cwd) : sanitize(agent.terminal?.cwd ?? "");
					const cwd = rawCwd.replace(/\/+$/, "") || "/";
					nextFolded.add(`dir:${agent.node.info.id}\n${cwd}`);
				}
			} else if (prefs.view === "project") {
				const groups = groupAgentsByProject(props.nodes, [...props.agents.values()], props.railNodeOf, new Map());
				for (const group of groups) {
					if (group.singleNodeProject) {
						const { nodeId, project } = group.singleNodeProject;
						if (project.serverKey && ops) {
							if (!project.collapsed) ops.setCollapsed(project, true);
						} else {
							nextFolded.add(`${nodeId}\n${project.id}`);
						}
					} else {
						nextFolded.add(`proj:${group.projectKey}`);
					}
				}
				for (const view of props.nodes) {
					nextFolded.add(`${view.info.id}\n${OTHER}`);
				}
			}
			setPrefs({ folded: [...nextFolded] });
		};
		const hasServerCollapsed =
			prefs.view === "project" &&
			props.nodes.some((view) => props.railNodeOf(view.info.id)?.projects.some((p) => p.serverKey && p.collapsed));
		const hasFoldedGroups =
			prefs.view === "recents"
				? prefs.collapsed.length > 0
				: hasServerCollapsed ||
					(viewFoldPrefix ? prefs.folded.some((k) => k.startsWith(viewFoldPrefix) || (prefs.view === "project" && k.includes("\n"))) : prefs.folded.length > 0);
		const items = sidebarBackgroundMenu(
			{
				groupBy: prefs.view,
				groupByOptions: AGENT_GROUP_BY_OPTIONS,
				canNewThread: Boolean(props.onNewThread && props.canNewThread !== false),
				checkoutNodes: checkoutNodes.map((v) => ({ id: v.info.id, name: v.info.name })),
				hasFoldedGroups,
				canCollapseAll: props.nodes.length > 0 || props.agents.size > 0,
			},
			{
				...(props.onNewThread ? { newThread: props.onNewThread } : {}),
				...(ops ? { addCheckout: (nodeId) => ops.addCheckout(nodeId) } : {}),
				...(ops?.cloneCheckout ? { cloneCheckout: (nodeId) => ops.cloneCheckout!(nodeId) } : {}),
				...(props.onAddNode ? { addNode: props.onAddNode } : {}),
				...(props.onCreateWorkspace ? { createWorkspace: props.onCreateWorkspace } : {}),
				setGroupBy: (next) => {
					if (isAgentGroupBy(next)) setPrefs({ view: next });
				},
				expandAll,
				collapseAll,
			},
		);
		rowMenu.open({ ...at, items, label: "Agents sidebar", attrs: { "data-sidebar-bg-menu": "" } });
	};

	const viewProps = {
		...props,
		prefs,
		setPrefs,
		onRowMenu,
		onProjectMenu,
		onCanonicalProjectMenu,
		onCheckoutMenu,
		onWorktreeMenu,
		onOtherMenu,
		onNodeMenu,
		onWorkspaceMenu,
		onUngroupedWorkspaceMenu,
		onDirectoryMenu,
		onSchedulePrefetch: schedulePrefetch,
		onCancelPrefetch: cancelPrefetch,
		isCollapsed,
		toggleProject,
		fold,
		commitRename,
		renaming,
		setRenaming,
		filter: filter.trim(),
		onlyNeeds,
	};
	const filterShortcut = actionShortcut("rail.filter");
	const newThreadShortcut = actionShortcut("agent.new");
	const needsCount = props.inbox.layout.needs.length + props.inbox.layout.failed.length;
	const liveFleetCount = props.activeFleetCount ?? props.inbox.layout.working.length;
	const canAddProject = Boolean(ops && checkoutNodes.length > 0);
	const sectionHeadingLabel =
		prefs.view === "workspace"
			? "Workspaces"
			: prefs.view === "machine"
				? "Machines"
				: prefs.view === "directory"
					? "Directories"
					: prefs.view === "recents"
						? "Recents"
						: "Projects";
	const quickAddLabel =
		prefs.view === "workspace" && props.onCreateWorkspace
			? "New Workspace"
			: prefs.view === "machine" && props.onAddNode
				? "Add Machine"
				: props.onNewThread
					? "New thread"
					: "New…";
	const onQuickAddClick = (button: HTMLElement) => {
		if (prefs.view === "workspace" && props.onCreateWorkspace) {
			props.onCreateWorkspace();
			return;
		}
		if (prefs.view === "machine" && props.onAddNode) {
			props.onAddNode();
			return;
		}
		if (props.onNewThread && props.canNewThread !== false) {
			props.onNewThread();
			return;
		}
		onOptionsMenu(button);
	};

	return (
		<>
			{/* 40 px macOS titlebar header: clean title + options + hide sidebar */}
			<div
				className={cx("flex h-10 shrink-0 items-center gap-1 pr-2", props.darwinDesktop ? "pl-7" : "pl-2.5")}
				data-rail-header=""
				{...(props.darwinDesktop ? { "data-electron-drag": "" } : {})}
			>
				{props.header ?? (
					<span className="truncate text-[13px] font-semibold tracking-[-0.015em] text-ink" data-sidebar-heading="">
						Agents
					</span>
				)}
				<div className="ml-auto flex shrink-0 items-center gap-0.5">
					<button
						type="button"
						className="flex size-7 shrink-0 items-center justify-center rounded-[4px] ws-ghost"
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
							className="flex size-7 shrink-0 items-center justify-center rounded-[4px] ws-ghost"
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

			{/* Orca-style top Search pill: button at rest, live filter input in-place when active */}
			<div className="shrink-0 px-2 pb-1.5">
				{showFilter ? (
					<div className="relative flex items-center">
						<svg
							width="13.5"
							height="13.5"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.6"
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
							className="h-[28px] w-full rounded-[4px] border border-[var(--ws-line-strong,var(--color-line-strong))] bg-[var(--ws-inset,var(--color-page))] pr-2.5 pl-8 text-[12px] text-ink outline-none placeholder:text-subtle focus-visible:border-accent"
							placeholder={filterShortcut ? `Search threads, projects, machines…` : "Search…"}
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
				) : (
					<button
						type="button"
						aria-label="Filter threads"
						aria-pressed={false}
						data-rail-filter-toggle=""
						onClick={openFilter}
						{...tip("Search threads, projects & machines", "rail.filter")}
						className="flex h-[28px] w-full items-center gap-2 rounded-[4px] border border-[var(--ws-line,var(--color-line))] bg-[var(--ws-subtle,var(--color-soft))] px-2.5 text-left text-[12px] text-muted transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink"
					>
						<svg
							width="13.5"
							height="13.5"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.6"
							strokeLinecap="round"
							strokeLinejoin="round"
							className="shrink-0 text-subtle"
							aria-hidden="true"
						>
							<circle cx="11" cy="11" r="7" />
							<path d="m20 20-3.8-3.8" />
						</svg>
						<span className="min-w-0 flex-1 truncate">Search</span>
						{filterShortcut && <span className="shrink-0 font-mono text-[11px] text-subtle">{filterShortcut}</span>}
					</button>
				)}
			</div>

			{/* Orca-style primary quick navigation rows: New thread + Active fleet */}
			{(props.onNewThread || props.onOpenActiveFleet) && (
				<div className="shrink-0 space-y-0.5 px-2 pb-2">
					{props.onNewThread && (
						<button
							type="button"
							className="group flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[12px] font-medium text-ink transition-colors duration-[120ms] ws-nav-row disabled:opacity-45"
							disabled={props.canNewThread === false}
							onClick={props.onNewThread}
							{...tip("New thread", "agent.new")}
							data-new-rpc-agent=""
						>
							<svg
								width="14.5"
								height="14.5"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.6"
								strokeLinecap="round"
								strokeLinejoin="round"
								className="shrink-0 text-muted transition-colors duration-[140ms] group-hover:text-ink"
								aria-hidden="true"
							>
								<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
								<path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z" />
							</svg>
							<span className="min-w-0 flex-1 truncate">New thread</span>
							{newThreadShortcut && <span className="shrink-0 font-mono text-[11px] text-subtle">{newThreadShortcut}</span>}
						</button>
					)}
					{props.onOpenActiveFleet && (
						<button
							type="button"
							className="group flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[12px] font-medium text-muted transition-colors duration-[120ms] ws-nav-row hover:text-ink"
							onClick={props.onOpenActiveFleet}
							{...tip("Open live agent overview")}
							data-open-active-fleet=""
						>
							<DashboardGlyph className="text-muted transition-colors duration-[140ms] group-hover:text-ink" />
							<span className="min-w-0 flex-1 truncate">{props.activeFleetLabel ?? "Active fleet"}</span>
							{liveFleetCount > 0 && (
								<span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-muted tnum" data-active-fleet-count="">
									<span className="size-[6.5px] rounded-full bg-green-glyph" aria-hidden="true" />
									{liveFleetCount}
								</span>
							)}
						</button>
					)}
				</div>
			)}

			{/* Orca-style Section Toolbar above group cards: [Projects ▾]  [🔔] [📁+] [🖥+] [+] */}
			<div
				className="flex shrink-0 items-center gap-1 border-t border-[var(--ws-line,var(--color-line))] px-2 pt-2 pb-1.5"
				data-group-by-bar=""
			>
				<DropdownMenu modal={false}>
					<DropdownMenuTrigger
						type="button"
						aria-label={`Group agents by ${groupByLabel(prefs.view)}`}
						data-group-by-trigger=""
						data-group-by-current={prefs.view}
						className="inline-flex h-[26px] min-w-0 items-center gap-1 rounded-[4px] px-1.5 text-[12px] font-medium text-muted transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
					>
						<span className="truncate">{sectionHeadingLabel}</span>
						<svg
							width="11"
							height="11"
							viewBox="0 0 12 12"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.6"
							strokeLinecap="round"
							strokeLinejoin="round"
							className="shrink-0 opacity-65"
							aria-hidden="true"
						>
							<path d="m3 4.5 3 3 3-3" />
						</svg>
					</DropdownMenuTrigger>
					<DropdownMenuContent side="bottom" align="start" sideOffset={4} className="min-w-[164px]" data-group-by-menu="">
						{AGENT_GROUP_BY_OPTIONS.map((option) => (
							<DropdownMenuItem
								key={option.id}
								data-group-by-option={option.id}
								onClick={() => setPrefs({ view: option.id })}
							>
								<DropdownMenuIcon>
									{prefs.view === option.id ? <Icon name="check" size={12} /> : null}
								</DropdownMenuIcon>
								<span className={cx(prefs.view === option.id && "font-medium text-ink")}>{option.label}</span>
							</DropdownMenuItem>
						))}
					</DropdownMenuContent>
				</DropdownMenu>

				<div className="ml-auto flex shrink-0 items-center gap-0.5">
					<button
						type="button"
						aria-label={onlyNeeds ? "Show all threads" : "Filter needs attention"}
						aria-pressed={onlyNeeds}
						data-active={onlyNeeds ? "true" : undefined}
						data-rail-needs-filter=""
						onClick={() => setOnlyNeeds((prev) => !prev)}
						{...tip(onlyNeeds ? "Showing threads needing attention (click to show all)" : needsCount > 0 ? `Needs attention (${needsCount})` : "Filter threads needing attention")}
						className="relative flex size-[26px] items-center justify-center rounded-[4px] ws-ghost"
					>
						<BellGlyph />
						{needsCount > 0 && (
							<span className="pointer-events-none absolute top-1 right-1 size-[5.5px] rounded-full bg-yellow-glyph" aria-hidden="true" />
						)}
					</button>

					{ops && (
						<button
							type="button"
							aria-label="Add project"
							disabled={!canAddProject}
							data-rail-add-project=""
							onClick={(event) => onAddProjectClick(event.currentTarget)}
							{...tip(canAddProject ? "Add project / repository…" : "Connect a machine to add a repository")}
							className="flex size-[26px] items-center justify-center rounded-[4px] ws-ghost disabled:opacity-35"
						>
							<FolderPlusGlyph />
						</button>
					)}

					{props.onAddNode && (
						<button
							type="button"
							aria-label="Add machine"
							data-rail-add-machine=""
							onClick={props.onAddNode}
							{...tip("Add machine / node…")}
							className="flex size-[26px] items-center justify-center rounded-[4px] ws-ghost"
						>
							<ServerPlusGlyph />
						</button>
					)}

					<button
						type="button"
						aria-label={quickAddLabel}
						data-rail-quick-add=""
						{...(prefs.view === "workspace" && props.onCreateWorkspace ? { "data-new-workspace": "" } : {})}
						onClick={(event) => onQuickAddClick(event.currentTarget)}
						{...tip(quickAddLabel)}
						className="flex size-[26px] items-center justify-center rounded-[4px] ws-ghost"
					>
						<PlusIcon size={13.5} />
					</button>
				</div>
			</div>

			<div
				ref={list}
				className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-2 pt-0.5 pb-3"
				onPointerEnter={() => props.onHover(true)}
				onPointerLeave={() => props.onHover(false)}
				onContextMenu={(event) => {
					event.preventDefault();
					onSidebarBackgroundMenu(menuAtPointer(event));
				}}
				data-rail-list={prefs.view}
			>
				{prefs.view !== "recents" && <PinnedNeedsYou {...viewProps} />}
				{prefs.view === "workspace" ? (
					<WorkspaceGroupView {...viewProps} />
				) : prefs.view === "machine" ? (
					<MachineGroupView {...viewProps} />
				) : prefs.view === "directory" ? (
					<DirectoryGroupView {...viewProps} />
				) : prefs.view === "recents" ? (
					<StatusView {...viewProps} />
				) : (
					<ProjectGroupView {...viewProps} />
				)}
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
	onCanonicalProjectMenu: (group: ProjectGroupItem, at: MenuAt) => void;
	onCheckoutMenu: (node: string, checkout: Checkout, at: MenuAt) => void;
	onWorktreeMenu: (node: string, checkout: Checkout, worktree: RailWorktree, at: MenuAt) => void;
	onOtherMenu: (node: string, at: MenuAt) => void;
	onNodeMenu: (node: string, at: MenuAt, foldable: boolean, foldKey?: string) => void;
	onWorkspaceMenu: (workspace: WorkspaceSummary, at: MenuAt) => void;
	onUngroupedWorkspaceMenu: (at: MenuAt) => void;
	onDirectoryMenu: (group: DirectoryGroupItem, at: MenuAt) => void;
	onSchedulePrefetch?: (nodeId: string, agentId: string) => void;
	onCancelPrefetch?: () => void;
	isCollapsed: (node: string, project: RailProject) => boolean;
	toggleProject: (node: string, project: RailProject) => void;
	/** Folds or unfolds a key of `RailPrefs.folded`. */
	fold: (key: string) => void;
	commitRename: (row: string, name: string | null) => void;
	renaming: Renaming;
	setRenaming: (row: Renaming) => void;
	/** The filter field's text, trimmed; empty shows everything. */
	filter: string;
	/** When true, only threads needing user attention or failed are shown. */
	onlyNeeds: boolean;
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
			width="13.5"
			height="13.5"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.6"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={cx("shrink-0 text-muted", className)}
			aria-hidden="true"
		>
			<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
		</svg>
	);
}

function RepoGlyph({ className }: { className?: string }) {
	return (
		<svg
			width="13.5"
			height="13.5"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.6"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={cx("shrink-0 text-muted", className)}
			aria-hidden="true"
		>
			<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />
			<path d="M8 7h6" />
		</svg>
	);
}

function BranchGlyph({ className }: { className?: string }) {
	return (
		<svg
			width="10.5"
			height="10.5"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.75"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={cx("shrink-0", className)}
			aria-hidden="true"
		>
			<circle cx="6" cy="6" r="2.2" />
			<circle cx="18" cy="8" r="2.2" />
			<circle cx="6" cy="18" r="2.2" />
			<path d="M6 8.2v7.6M18 10.2a6 6 0 0 1-6 6H8.2" />
		</svg>
	);
}

function countRunning(list: readonly RailAgent[], inbox: Inbox): number {
	let count = 0;
	for (const item of list) {
		if (inbox.placements.get(item.key)?.section === "working") count += 1;
	}
	return count;
}

function formatNodeDuration(view: NodeView, state: NodeLinkState, now: number): string | undefined {
	if (state === "online" && typeof view.info.connectedAt === "number" && Number.isFinite(view.info.connectedAt)) {
		const diff = Math.max(0, now - view.info.connectedAt);
		if (diff < 60_000) return "just connected";
		return `up ${shortAgo(view.info.connectedAt, now)}`;
	}
	if (state !== "online" && typeof view.info.lastSeenAt === "number" && Number.isFinite(view.info.lastSeenAt)) {
		const ago = shortAgo(view.info.lastSeenAt, now);
		return ago === "now" ? "seen just now" : `seen ${ago} ago`;
	}
	return undefined;
}

function compactProjectTag(agent: RailAgent): string | undefined {
	const name = agent.agent?.projectName?.trim();
	if (name) return sanitize(name);
	if (agent.where) {
		const parts = agent.where.split(" · ").map((s) => s.trim()).filter(Boolean);
		return parts[parts.length - 1];
	}
	return undefined;
}

function RunningCountPill({ count }: { count: number }) {
	if (count <= 0) return null;
	return (
		<span
			className="inline-flex shrink-0 items-center gap-1 rounded-full bg-blue-soft px-1.5 py-0.5 text-[10px] font-medium text-blue tnum"
			data-running-count={count}
		>
			<span className="size-1.5 rounded-full bg-blue-glyph" aria-hidden="true" />
			{count}
		</span>
	);
}

function DashboardGlyph({ className }: { className?: string }) {
	return (
		<svg
			width="14.5"
			height="14.5"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.6"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={cx("shrink-0", className)}
			aria-hidden="true"
		>
			<rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
			<rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
			<rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
			<rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
		</svg>
	);
}

function BellGlyph({ className }: { className?: string }) {
	return (
		<svg
			width="13.5"
			height="13.5"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.6"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={cx("shrink-0", className)}
			aria-hidden="true"
		>
			<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
			<path d="M13.73 21a2 2 0 0 1-3.46 0" />
		</svg>
	);
}

function FolderPlusGlyph({ size = 14, className }: { size?: number; className?: string }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.6"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={cx("shrink-0", className)}
			aria-hidden="true"
		>
			<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
			<path d="M12 11v5M9.5 13.5h5" />
		</svg>
	);
}

function ServerPlusGlyph({ size = 14, className }: { size?: number; className?: string }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.6"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={cx("shrink-0", className)}
			aria-hidden="true"
		>
			<rect x="3" y="4" width="18" height="12" rx="2" />
			<path d="M8 20h6M12 16v4" />
			<path d="M12 7.5v5M9.5 10h5" />
		</svg>
	);
}

/** Whether an agent shows under the filter. */
function shownByFilter(props: ViewProps, agent: RailAgent | undefined): boolean {
	if (!agent) return false;
	if (props.onlyNeeds) {
		const section = props.inbox.placements.get(agent.key)?.section;
		if (section !== "needs" && section !== "failed") return false;
	}
	if (!props.filter) return true;
	return agentMatches(agent, props.filter);
}

/** The Recents (status) view: optional node strip when 2+ nodes or offline/unpaired, then crisp card sections. */
function StatusView(props: ViewProps) {
	const { inbox, prefs, setPrefs, filter } = props;
	const matching = SECTIONS.reduce((count, section) => count + inbox.layout[section].filter((key) => shownByFilter(props, props.agents.get(key))).length, 0);
	return (
		<>
			<NodeStrip {...props} />
			{filter && matching === 0 && (
				<p className="px-2 py-2 text-[12px] text-subtle" role="status" data-no-matches="">
					No threads match “{filter}”
				</p>
			)}
			{!filter && matching === 0 && (
				<p className="px-2 py-2 text-[12px] text-subtle" data-empty-threads="">
					No threads yet
				</p>
			)}
			{SECTIONS.map((section) => {
				const keys = inbox.layout[section].filter((key) => shownByFilter(props, props.agents.get(key)));
				if (keys.length === 0) return null;
				const open = Boolean(filter) || !prefs.collapsed.includes(section);
				const id = `section:${section}`;
				const isNeeds = section === "needs";
				return (
					<section
						key={section}
						aria-label={SECTION_LABELS[section]}
						data-rail-section={section}
						className={cx(
							"overflow-hidden",
							isNeeds ? "rounded-[4px] border border-yellow-glyph/25 bg-yellow-soft" : "ws-card",
						)}
					>
						<button
							type="button"
							className={cx(
								"flex h-7 w-full items-center gap-1.5 px-2 text-left text-[11px] font-medium text-subtle transition-colors duration-[120ms] hover:text-ink",
								open && isNeeds && "border-b border-yellow-glyph/15",
							)}
							aria-expanded={open}
							onClick={() => setPrefs({ collapsed: toggled(prefs.collapsed, section) })}
							data-sidebar-row={id}
							data-section-toggle={section}
						>
							<Chevron open={open} />
							<span className={cx("flex-1 truncate", isNeeds ? "font-semibold text-yellow" : "text-muted")}>{SECTION_LABELS[section]}</span>
							<span className={cx("shrink-0 font-normal tnum", isNeeds ? "text-yellow" : "text-subtle")}>{keys.length}</span>
						</button>
						{open && (
							<ul className="space-y-0.5 p-1">
								{keys.map((key) => {
									const agent = props.agents.get(key);
									const placement = inbox.placements.get(key);
									return agent && placement ? (
										<AgentRow key={key} agent={agent} placement={placement} parent={id} indent="flat" {...props} />
									) : null;
								})}
							</ul>
						)}
					</section>
				);
			})}
		</>
	);
}

/** Compact node strip: auto-hidden when 0 or 1 online node; when `onlyAttention` is set, only shown if any node is offline/unpaired/connecting/error. */
function NodeStrip({ nodes, currentNode, onNode, onNodeMenu, onlyAttention = false }: ViewProps & { onlyAttention?: boolean }) {
	const visible = onlyAttention ? nodes.some((view) => nodeLinkState(view) !== "online") : shouldShowNodes(nodes);
	if (!visible) return null;
	return (
		<nav className="flex flex-wrap gap-1 pb-0.5" aria-label="Nodes" data-node-strip="">
			{nodes.map((view) => {
				const state = nodeLinkState(view);
				const current = view.info.id === currentNode;
				return (
					<button
						key={view.info.id}
						type="button"
						aria-current={current ? "page" : undefined}
						data-active={current ? "true" : undefined}
						className="flex h-6 max-w-full items-center gap-1.5 rounded-[4px] border border-[var(--ws-line,var(--color-line))] px-2 text-[11px] ws-nav-row"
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

/** Crisp 1.5 px stroke Workspace icon (RFC-008: zero emoji/Unicode glyphs). */
function WorkspaceGlyph({ className }: { className?: string }) {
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
			<path d="M12 3 3 7.5 12 12l9-4.5L12 3Z" />
			<path d="m3 12 9 4.5 9-4.5" />
			<path d="m3 16.5 9 4.5 9-4.5" />
		</svg>
	);
}

/** Crisp 1.5 px stroke Chatroom glyph for inline Workspace -> `#ws-*` action. */
function ChatroomGlyph() {
	return (
		<svg
			width="12"
			height="12"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.6"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z" />
		</svg>
	);
}

/** Pinned "Needs you" attention card rendered cleanly at the top of grouped views when any Agent requires user attention. */
function PinnedNeedsYou(props: ViewProps) {
	const { inbox, agents, selected, onAgent, onRowMenu, nodes } = props;
	const keys = inbox.layout.needs.filter((key) => shownByFilter(props, agents.get(key)));
	if (keys.length === 0) return null;
	const multiNode = nodes.length > 1;
	return (
		<section
			aria-label="Needs you"
			data-pinned-needs-you=""
			className="rounded-[4px] border border-yellow-glyph/25 bg-yellow-soft p-1"
		>
			<div className="flex items-center justify-between gap-2 px-2 pt-0.5 pb-1">
				<span className="text-[11px] font-semibold tracking-tight text-yellow">Needs you</span>
				<span className="rounded-full bg-yellow-soft px-1.5 py-0.2 text-[10.5px] font-semibold text-yellow tnum">
					{keys.length}
				</span>
			</div>
			<ul className="space-y-0.5">
				{keys.map((key) => {
					const agent = agents.get(key);
					const placement = inbox.placements.get(key);
					if (!agent || !placement) return null;
					const target = railItemTarget(agent);
					const rowId = railItemId(agent);
					const label = railItemLabel(agent);
					const current = key === selected;
					const mark = sectionMark(placement.section, target, placement.stale);
					const attention = attentionText(target, placement, inbox.now) ?? NEED_LABELS[needKind(target)];
					const tag = multiNode ? agent.node.info.name : compactProjectTag(agent);
					return (
						<li key={key} className="ws-row group relative">
							<button
								type="button"
								aria-current={current ? "true" : undefined}
								data-active={current ? "true" : undefined}
								className={cx(
									"flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left ws-nav-row",
									current && "bg-[var(--ws-pill,var(--color-raised))] shadow-[var(--ws-pill-shadow)]",
								)}
								{...tip([attention, agent.where, agent.node.info.name].filter(Boolean).join(" · "))}
								onClick={() => onAgent(key)}
								{...menuEvents((at) => onRowMenu(key, at))}
								data-sidebar-row={`needs:${key}`}
								data-pinned-needs-row={rowId}
							>
								<ThreadGlyph mark={mark} />
								<span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">{label}</span>
								{tag && (
									<span className="shrink-0 rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.5 text-[10px] text-subtle">
										{tag}
									</span>
								)}
								<span className="shrink-0 text-[11px] text-yellow tnum">
									<StatusSlot placement={placement} now={inbox.now} />
								</span>
							</button>
						</li>
					);
				})}
			</ul>
		</section>
	);
}

/** RFC-008 Workspace group view: adaptive Workspace property cards with clickable `#ws-*` chatroom chip, agent/repo counts, and Ungrouped card. */
function WorkspaceGroupView(props: ViewProps) {
	const {
		nodes,
		agents,
		inbox,
		prefs,
		fold,
		filter,
		workspaces = [],
		agentWorkspaceOverrides,
		onCreateWorkspace,
		onOpenWorkspaceChatroom,
		onWorkspaceMenu,
	} = props;
	const order = useMemo(() => new Map(flatLayout(inbox.layout).map((key, index) => [key, index])), [inbox.layout]);
	const matchingAgents = [...agents.values()].filter((agent) => shownByFilter(props, agent));
	const { groups, ungrouped } = useMemo(
		() => groupAgentsByWorkspace(matchingAgents, workspaces, order, agentWorkspaceOverrides),
		[matchingAgents, workspaces, order, agentWorkspaceOverrides],
	);
	const visibleGroups = filter
		? groups.filter(
				(g) =>
					g.agents.length > 0 ||
					g.workspace.name.toLowerCase().includes(filter.toLowerCase()) ||
					g.workspace.roomName.toLowerCase().includes(filter.toLowerCase()),
			)
		: groups;
	const multiNode = nodes.length > 1;
	const ungroupedFoldKey = "ws:ungrouped";
	const ungroupedOpen = Boolean(filter) || !prefs.folded.includes(ungroupedFoldKey);

	return (
		<>
			<NodeStrip {...props} onlyAttention />
			{filter && visibleGroups.length === 0 && ungrouped.length === 0 && (
				<p className="px-2 py-2 text-[12px] text-subtle" role="status" data-no-matches="">
					No threads match “{filter}”
				</p>
			)}
			{!filter && workspaces.length === 0 && (
				<div className="rounded-[4px] border border-[var(--ws-line,var(--color-line))] p-3 text-[12px] text-subtle" data-no-workspaces="">
					<p className="mb-1.5 leading-relaxed">Organize coding agents across repositories into Workspaces with dedicated chatrooms.</p>
					{onCreateWorkspace && (
						<button
							type="button"
							onClick={onCreateWorkspace}
							data-empty-create-workspace=""
							className="font-medium text-accent hover:underline"
						>
							Create Workspace…
						</button>
					)}
				</div>
			)}
			{visibleGroups.map(({ workspace, agents: members, activeMemberCount }) => {
				const foldKey = `ws:${workspace.id}`;
				const open = Boolean(filter) || !prefs.folded.includes(foldKey);
				const row = `workspace:${workspace.id}`;
				const running = countRunning(members, inbox);
				const distinctRepos = new Set(members.map((m) => m.agent?.projectKey || m.agent?.projectRoot || m.place).filter(Boolean)).size;
				return (
					<section
						key={workspace.id}
						aria-label={workspace.name}
						data-workspace-group={workspace.id}
						data-workspace-slug={workspace.slug}
						className="overflow-hidden ws-card"
						{...contextMenuOnly((at) => onWorkspaceMenu(workspace, at))}
					>
						<div className="group px-1.5 py-1">
							<div className="flex items-center gap-1.5">
								<button
									type="button"
									aria-expanded={open}
									className="flex min-w-0 flex-1 items-center gap-1.5 rounded-[4px] py-0.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-accent"
									{...tip(`${workspace.name} (${workspace.roomName})`)}
									onClick={() => fold(foldKey)}
									{...menuEvents((at) => onWorkspaceMenu(workspace, at))}
									data-sidebar-row={row}
									data-workspace-heading={workspace.id}
								>
									<Chevron open={open} />
									<WorkspaceGlyph />
									<span className="min-w-0 flex-1 truncate text-[13px] font-semibold tracking-[-0.01em] text-ink" data-workspace-name="">
										{workspace.name}
									</span>
								</button>
								<div className="flex shrink-0 items-center gap-0.5">
									{onOpenWorkspaceChatroom && (
										<button
											type="button"
											tabIndex={-1}
											aria-label={`Open ${workspace.name} chatroom`}
											data-workspace-open-chatroom={workspace.id}
											data-sidebar-action-for={row}
											onClick={(event) => {
												event.stopPropagation();
												onOpenWorkspaceChatroom(workspace);
											}}
											{...tip(`Open ${workspace.roomName}`)}
											className="inline-flex h-[22px] max-w-[104px] items-center gap-1 rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 font-mono text-[10.5px] text-muted transition-colors duration-[140ms] hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink"
										>
											<ChatroomGlyph />
											<span className="truncate">{workspace.roomName}</span>
											{workspace.unreadCount > 0 && (
												<span
													className="size-[6px] shrink-0 rounded-full bg-accent"
													aria-label={`${workspace.unreadCount} unread in ${workspace.roomName}`}
													data-workspace-unread=""
												/>
											)}
										</button>
									)}
									{!onOpenWorkspaceChatroom && workspace.unreadCount > 0 && (
										<span
											className="size-[6px] shrink-0 rounded-full bg-accent"
											aria-label={`${workspace.unreadCount} unread in ${workspace.roomName}`}
											data-workspace-unread=""
										/>
									)}
									<span className="opacity-0 transition-opacity duration-[120ms] group-focus-within:opacity-100 group-hover:opacity-100">
										<InlineHoverButton
											label={`${workspace.name} actions`}
											rowKey={row}
											onClick={(button) => onWorkspaceMenu(workspace, menuBelow(button))}
											attrs={{ "data-workspace-more": workspace.id, "aria-haspopup": "menu" }}
										>
											<DotsIcon />
										</InlineHoverButton>
									</span>
								</div>
							</div>
							{/* Workspace Property Strip */}
							<div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 pl-[18px] text-[11px] text-subtle tnum" data-workspace-properties="">
								<span>
									<span data-workspace-count="">{activeMemberCount}</span> {activeMemberCount === 1 ? "agent" : "agents"}
								</span>
								{distinctRepos > 0 && (
									<span>
										{distinctRepos} {distinctRepos === 1 ? "repo" : "repos"}
									</span>
								)}
								{running > 0 && <span className="font-medium text-blue">{running} running</span>}
							</div>
						</div>
						{open &&
							(members.length > 0 ? (
								<ul className="space-y-0.5 p-1" aria-label={`Agents in ${workspace.name}`}>
									{members.map((agent) => {
										const placement = inbox.placements.get(agent.key);
										return placement ? (
											<AgentRow
												key={agent.key}
												{...props}
												agent={agent}
												placement={placement}
												parent={row}
												indent="flat"
												showNodeBadge={multiNode}
												secondaryTag={!multiNode ? compactProjectTag(agent) : undefined}
											/>
										) : null;
									})}
								</ul>
							) : (
								<p className="px-3 py-2 text-[11.5px] text-subtle" data-workspace-empty={workspace.id}>
									No agents assigned
								</p>
							))}
					</section>
				);
			})}
			{ungrouped.length > 0 && (
				<section
					aria-label="Ungrouped"
					data-workspace-group="ungrouped"
					className="overflow-hidden ws-card"
					{...contextMenuOnly((at) => props.onUngroupedWorkspaceMenu(at))}
				>
					<button
						type="button"
						aria-expanded={ungroupedOpen}
						className="flex h-7 w-full items-center gap-1.5 rounded-[4px] px-1.5 text-left text-[12px] transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))]"
						onClick={() => fold(ungroupedFoldKey)}
						{...menuEvents((at) => props.onUngroupedWorkspaceMenu(at))}
						data-sidebar-row="workspace:ungrouped"
					>
						<Chevron open={ungroupedOpen} />
						<span className="min-w-0 flex-1 truncate font-medium text-muted">Ungrouped</span>
						<span className="shrink-0 text-[11px] text-subtle tnum">{ungrouped.length}</span>
					</button>
					{ungroupedOpen && (
						<ul className="space-y-0.5 p-1" aria-label="Ungrouped agents">
							{ungrouped.map((agent) => {
								const placement = inbox.placements.get(agent.key);
								return placement ? (
									<AgentRow
										key={agent.key}
										{...props}
										agent={agent}
										placement={placement}
										parent="workspace:ungrouped"
										indent="flat"
										showNodeBadge={multiNode}
										secondaryTag={!multiNode ? compactProjectTag(agent) : undefined}
									/>
								) : null;
							})}
						</ul>
					)}
				</section>
			)}
		</>
	);
}

/** RFC-008 Machine group view: adaptive Machine property cards backed by live NodeView properties (status, host, repos, running, uptime/last seen, Desktop RTC, version). */
function MachineGroupView(props: ViewProps) {
	const { nodes, agents, inbox, prefs, fold, filter, currentNode, onNode, onNodeMenu, ops, railNodeOf } = props;
	const order = useMemo(() => new Map(flatLayout(inbox.layout).map((key, index) => [key, index])), [inbox.layout]);
	const matchingAgents = [...agents.values()].filter((agent) => shownByFilter(props, agent));
	const groups = useMemo(() => groupAgentsByMachine(nodes, matchingAgents, order), [nodes, matchingAgents, order]);
	const visibleGroups = filter
		? groups.filter((g) => g.agents.length > 0 || g.node.info.name.toLowerCase().includes(filter.toLowerCase()))
		: groups;

	return (
		<>
			{filter && visibleGroups.length === 0 && (
				<p className="px-2 py-2 text-[12px] text-subtle" role="status" data-no-matches="">
					No threads match “{filter}”
				</p>
			)}
			{visibleGroups.map(({ node: view, agents: list }) => {
				const nodeId = view.info.id;
				const state = nodeLinkState(view);
				const foldKey = `machine:${nodeId}`;
				const open = Boolean(filter) || !prefs.folded.includes(foldKey);
				const row = `node:${nodeId}`;
				const rail = railNodeOf(nodeId);
				const repoCount = rail?.projects.length ?? view.checkouts?.length;
				const running = countRunning(list, inbox);
				const durationLabel = formatNodeDuration(view, state, inbox.now);
				const caps = view.link.kind === "ready" ? (view.link.welcome?.capabilities ?? []) : [];
				const hasDesktopRtc = caps.includes("rtc");
				const version = view.link.kind === "ready" ? (view.link.welcome?.version ?? view.info.version) : view.info.version;
				const online = state === "online";
				return (
					<section
						key={nodeId}
						aria-label={view.info.name}
						data-machine-group={nodeId}
						data-node-projects={nodeId}
						data-node-state={state}
						className={cx("overflow-hidden ws-card", !online && "opacity-75")}
						{...(ops ? contextMenuOnly((at) => onNodeMenu(nodeId, at, true, foldKey)) : {})}
					>
						<div className="group px-1.5 py-1">
							<div className="flex items-center gap-1.5">
								<button
									type="button"
									aria-current={nodeId === currentNode ? "page" : undefined}
									aria-expanded={open}
									className="flex min-w-0 flex-1 items-center gap-1.5 rounded-[4px] py-0.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-accent"
									{...tip([view.info.name, view.info.host, version ? `v${version}` : undefined, NODE_STATE_LABELS[state]].filter(Boolean).join(" · "))}
									onClick={() => {
										fold(foldKey);
										onNode(nodeId);
									}}
									{...(ops ? menuEvents((at) => onNodeMenu(nodeId, at, true, foldKey)) : {})}
									data-sidebar-row={row}
									data-node={nodeId}
									data-node-state={state}
								>
									<Chevron open={open} />
									<NodeGlyph state={state} labelled={state !== "online"} />
									<span className="min-w-0 flex-1 truncate text-[13px] font-semibold tracking-[-0.01em] text-ink">
										{view.info.name}
									</span>
								</button>
								<div className="flex shrink-0 items-center gap-0.5">
									<span
										className={cx(
											"rounded-full px-1.5 py-0.5 text-[10px] font-medium",
											ops && "group-focus-within:hidden group-hover:hidden",
											online
												? "bg-green-soft text-green"
												: state === "error"
													? "bg-red-soft text-red"
													: "bg-[var(--ws-subtle,var(--color-soft))] text-subtle",
										)}
										data-machine-status-pill={state}
									>
										{NODE_STATE_LABELS[state]}
									</span>
									{ops && (
										<span className="pointer-events-none flex items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
											{online && ops.can(nodeId, "checkouts") && (
												<InlineHoverButton
													label={`Add repository on ${view.info.name}`}
													rowKey={row}
													onClick={() => ops.addCheckout(nodeId)}
													attrs={{ "data-machine-add-checkout": nodeId }}
												>
													<FolderPlusGlyph size={12} />
												</InlineHoverButton>
											)}
											{online && ops.can(nodeId, "agent") && ops.newRpcAgent && (
												<InlineHoverButton
													label={`New thread on ${view.info.name}`}
													rowKey={row}
													onClick={() => ops.newRpcAgent!(nodeId, OTHER)}
													attrs={{ "data-machine-new-thread": nodeId }}
												>
													<PlusIcon />
												</InlineHoverButton>
											)}
											<InlineHoverButton
												label={`${view.info.name} actions`}
												rowKey={row}
												onClick={(button) => onNodeMenu(nodeId, menuBelow(button), true, foldKey)}
												attrs={{ "data-card-more": "", "aria-haspopup": "menu" }}
											>
												<DotsIcon />
											</InlineHoverButton>
										</span>
									)}
								</div>
							</div>
							{/* Machine Property Strip */}
							<div
								className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 pl-[18px] text-[11px] text-subtle"
								data-machine-properties=""
							>
								{view.info.host && (
									<span className="max-w-[130px] truncate font-mono text-muted" data-machine-host="">
										{sanitize(view.info.host)}
									</span>
								)}
								{repoCount !== undefined && repoCount > 0 && (
									<span className="tnum" data-machine-repos="">
										{repoCount} {repoCount === 1 ? "repo" : "repos"}
									</span>
								)}
								{running > 0 && (
									<span className="font-medium text-blue tnum" data-machine-running="">
										{running} running
									</span>
								)}
								{durationLabel && (
									<span className="tnum" data-machine-duration="">
										{durationLabel}
									</span>
								)}
								{hasDesktopRtc && (
									<span
										className="rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.2 text-[10px] font-medium text-muted"
										data-machine-cap="rtc"
									>
										Desktop
									</span>
								)}
								{version && !view.info.host && (
									<span className="font-mono text-[10.5px] opacity-80">v{sanitize(version)}</span>
								)}
							</div>
						</div>
						{open &&
							(list.length > 0 ? (
								<ul className="space-y-0.5 p-1" aria-label={`Agents on ${view.info.name}`}>
									{list.map((agent) => {
										const placement = inbox.placements.get(agent.key);
										return placement ? (
											<AgentRow
												key={agent.key}
												{...props}
												agent={agent}
												placement={placement}
												parent={row}
												indent="flat"
												secondaryTag={compactProjectTag(agent)}
											/>
										) : null;
									})}
								</ul>
							) : (
								<p className="px-3 py-2 text-[11.5px] text-subtle">No active agents</p>
							))}
					</section>
				);
			})}
			{props.onAddNode && !filter && (
				<button
					type="button"
					onClick={props.onAddNode}
					data-machine-add-cta=""
					className="flex h-[28px] w-full items-center justify-center gap-1.5 rounded-[4px] border border-dashed border-[var(--ws-line-strong,var(--color-line-strong))] px-3 text-[12px] font-medium text-muted transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink"
				>
					<ServerPlusGlyph size={13.5} />
					<span>Add machine</span>
				</button>
			)}
		</>
	);
}

/** RFC-008 Directory group view: adaptive Directory property cards grouped by `(nodeId, cwd)`. */
function DirectoryGroupView(props: ViewProps) {
	const { nodes, agents, inbox, prefs, fold, filter, homeOf, railNodeOf } = props;
	const order = useMemo(() => new Map(flatLayout(inbox.layout).map((key, index) => [key, index])), [inbox.layout]);
	const matchingAgents = [...agents.values()].filter((agent) => shownByFilter(props, agent));
	const groups = useMemo(() => groupAgentsByDirectory(matchingAgents, homeOf, order), [matchingAgents, homeOf, order]);
	const multiNode = nodes.length > 1;

	return (
		<>
			<NodeStrip {...props} onlyAttention />
			{filter && groups.length === 0 && (
				<p className="px-2 py-2 text-[12px] text-subtle" role="status" data-no-matches="">
					No threads match “{filter}”
				</p>
			)}
			{!filter && groups.length === 0 && (
				<p className="px-2 py-2 text-[12px] text-subtle" data-empty-threads="">
					No threads yet
				</p>
			)}
			{groups.map((group) => {
				const foldKey = `dir:${group.key}`;
				const open = Boolean(filter) || !prefs.folded.includes(foldKey);
				const row = `dir:${group.key}`;
				const running = countRunning(group.agents, inbox);
				const firstPlace = group.agents[0]?.place;
				const branch = firstPlace && firstPlace !== OTHER ? railNodeOf(group.nodeId)?.places.get(firstPlace)?.worktree.branch : undefined;
				return (
					<section
						key={group.key}
						aria-label={group.label}
						data-directory-group={group.key}
						data-directory-cwd={group.cwd}
						className="overflow-hidden ws-card"
						{...contextMenuOnly((at) => props.onDirectoryMenu(group, at))}
					>
						<div className="group px-1.5 py-1">
							<div className="flex items-center gap-1.5">
								<button
									type="button"
									aria-expanded={open}
									className="flex min-w-0 flex-1 items-center gap-1.5 rounded-[4px] py-0.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-accent"
									{...tip(`${group.cwd} · ${group.nodeName}`)}
									onClick={() => fold(foldKey)}
									{...menuEvents((at) => props.onDirectoryMenu(group, at))}
									data-sidebar-row={row}
								>
									<Chevron open={open} />
									<FolderGlyph />
									<span className="min-w-0 flex-1 truncate font-mono text-[12px] font-medium text-ink" data-directory-label="">
										{group.label}
									</span>
									<FoldedSummary list={group.agents} inbox={inbox} open={open} />
								</button>
								<div className="flex shrink-0 items-center gap-0.5">
									<span className="group-focus-within:hidden group-hover:hidden">
										{open && running > 0 ? (
											<RunningCountPill count={running} />
										) : (
											open && <span className="text-[10.5px] text-subtle tnum">{group.agents.length}</span>
										)}
									</span>
									<span className="pointer-events-none flex items-center opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
										<InlineHoverButton
											label={`${group.label} actions`}
											rowKey={row}
											onClick={(button) => props.onDirectoryMenu(group, menuBelow(button))}
											attrs={{ "data-card-more": "", "aria-haspopup": "menu" }}
										>
											<DotsIcon />
										</InlineHoverButton>
									</span>
								</div>
							</div>
							{(multiNode || branch || running > 0) && (
								<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-[18px] text-[11px] text-subtle" data-directory-properties="">
									<span>{group.nodeName}</span>
									{branch && (
										<span className="inline-flex items-center gap-1 font-mono text-muted">
											<BranchGlyph />
											<span>{sanitize(branch)}</span>
										</span>
									)}
								</div>
							)}
						</div>
						{open && (
							<ul className="space-y-0.5 p-1" aria-label={`Agents in ${group.label}`}>
								{group.agents.map((agent) => {
									const placement = inbox.placements.get(agent.key);
									return placement ? <AgentRow key={agent.key} {...props} agent={agent} placement={placement} parent={row} indent="flat" /> : null;
								})}
							</ul>
						)}
					</section>
				);
			})}
		</>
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
				<WorkingRing size={10} className="text-subtle" />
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

function PlusIcon({ size = 12 }: { size?: number }) {
	return (
		<svg width={size} height={size} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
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

/** Right-click and the menu key open a row's or card's menu without bubbling to the empty-sidebar background menu. */
const menuEvents = (open: (at: MenuAt) => void) => ({
	onContextMenu: (event: ReactMouseEvent<HTMLElement>) => {
		event.preventDefault();
		event.stopPropagation();
		open(menuAtPointer(event));
	},
	onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
		if (!isMenuKey(event)) return;
		event.preventDefault();
		event.stopPropagation();
		open(menuBelow(event.currentTarget));
	},
});

/** Card-level right-click handler so clicking anywhere on a card frame (outside child rows) opens that card's menu cleanly. */
const contextMenuOnly = (open: (at: MenuAt) => void) => ({
	onContextMenu: (event: ReactMouseEvent<HTMLElement>) => {
		event.preventDefault();
		event.stopPropagation();
		open(menuAtPointer(event));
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
 * RFC-008 Project group view: groups coding Agents strictly by canonical `projectKey` (`repo:<url>` merges
 * checkouts across machines with subtle Node badges; duplicate basenames disambiguate via trailing parent or org/host).
 * Preserves full single-node worktree/checkout interactions via `ProjectBlock`.
 */
function ProjectGroupView(props: ViewProps) {
	const { nodes, agents, inbox, currentNode, currentPlace, railNodeOf, homeOf, ops, filter } = props;
	const [more, setMore] = useState<string | undefined>();
	const order = useMemo(() => new Map(flatLayout(inbox.layout).map((key, index) => [key, index])), [inbox.layout]);
	const allAgents = useMemo(() => [...agents.values()], [agents]);
	const multiNode = nodes.length > 1;

	const byPlaceByNode = useMemo(() => {
		const map = new Map<string, Map<string, RailAgent[]>>();
		const sorted = [...allAgents].sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));
		for (const agent of sorted) {
			const nodeId = agent.node.info.id;
			let byPlace = map.get(nodeId);
			if (!byPlace) {
				byPlace = new Map();
				map.set(nodeId, byPlace);
			}
			const list = byPlace.get(agent.place);
			if (list) list.push(agent);
			else byPlace.set(agent.place, [agent]);
		}
		return map;
	}, [allAgents, order]);

	const groups = useMemo(
		() =>
			groupAgentsByProject(nodes, allAgents, railNodeOf, order, {
				...(currentNode ? { nodeId: currentNode } : {}),
				...(currentPlace ? { place: currentPlace } : {}),
			}),
		[nodes, allAgents, railNodeOf, order, currentNode, currentPlace],
	);

	const lowerFilter = filter.toLowerCase();
	const visibleGroups = useMemo(() => {
		if (!filter) return groups;
		return groups.filter((group) => {
			if (group.displayName.toLowerCase().includes(lowerFilter)) return true;
			if (group.projectKey.toLowerCase().includes(lowerFilter)) return true;
			if (group.repository?.toLowerCase().includes(lowerFilter)) return true;
			if (group.singleNodeProject && projectMatches(group.singleNodeProject.project, filter)) return true;
			if (group.railProjects?.some(({ project }) => projectMatches(project, filter))) return true;
			return group.agents.some((agent) => shownByFilter(props, agent));
		});
	}, [groups, filter, lowerFilter, props]);

	const shownSingleNodeIds = useMemo(() => {
		const set = new Set<string>();
		for (const group of groups) {
			if (group.singleNodeProject) {
				set.add(`${group.singleNodeProject.nodeId}\n${group.singleNodeProject.project.id}`);
			}
		}
		return set;
	}, [groups]);

	const otherCards = nodes.flatMap((view) => {
		const nodeId = view.info.id;
		const byPlace = byPlaceByNode.get(nodeId) ?? new Map<string, RailAgent[]>();
		const list = (byPlace.get(OTHER) ?? []).filter((agent) => !agent.agent?.projectKey && shownByFilter(props, agent));
		if (list.length === 0) return [];
		return [
			<OtherCard
				key={`other:${nodeId}`}
				{...props}
				node={nodeId}
				home={homeOf(nodeId)}
				list={list}
				byPlace={byPlace}
				active={nodeId === currentNode ? currentPlace : undefined}
				showNodeBadge={multiNode}
			/>,
		];
	});

	const filterMatches = visibleGroups.length + otherCards.length;
	const soleNode = nodes.length === 1 ? nodes[0] : undefined;

	const projectContent = (
		<>
			{filter && filterMatches === 0 && (
				<p className="px-2 py-2 text-[12px] text-subtle" role="status" data-no-matches="">
					No threads match “{filter}”
				</p>
			)}
			{visibleGroups.map((group) => {
				if (group.singleNodeProject) {
					const { nodeId, project } = group.singleNodeProject;
					const byPlace = byPlaceByNode.get(nodeId) ?? new Map<string, RailAgent[]>();
					return (
						<ProjectBlock
							key={`${nodeId}\n${project.id}`}
							{...props}
							node={nodeId}
							home={homeOf(nodeId)}
							project={project}
							displayName={group.displayName}
							{...(group.qualifier ? { qualifier: group.qualifier } : {})}
							projectKey={group.projectKey}
							showNodeBadge={multiNode}
							byPlace={byPlace}
							active={nodeId === currentNode ? currentPlace : undefined}
						/>
					);
				}
				return (
					<CanonicalProjectBlock
						key={group.projectKey}
						{...props}
						group={group}
						byPlaceByNode={byPlaceByNode}
						showNodeBadge={group.nodeIds.length > 1 || multiNode}
					/>
				);
			})}
			{otherCards}
			{nodes.map((view) => {
				const nodeId = view.info.id;
				const state = nodeLinkState(view);
				const rail = railNodeOf(nodeId);
				const ready = view.link.kind === "ready";
				const byPlace = byPlaceByNode.get(nodeId) ?? new Map<string, RailAgent[]>();
				const rest = filter
					? []
					: (rail?.projects ?? []).filter((project) => !shownSingleNodeIds.has(`${nodeId}\n${project.id}`) && !groups.some((g) => g.agents.some((a) => a.node.info.id === nodeId) && g.repository && g.repository === project.repository));
				const nodeHasAnyAgents = allAgents.some((a) => a.node.info.id === nodeId);
				const nodeMeta = (
					<>
						{ready && !rail && (
							<p className="px-2 py-1.5 text-[12px] text-subtle" role="status">
								Listing repositories…
							</p>
						)}
						{ready && rail && rail.projects.length === 0 && !nodeHasAnyAgents && !filter && ops && (
							<div className="rounded-[4px] border border-[var(--ws-line,var(--color-line))] p-3 text-[12px] text-subtle" data-no-projects={nodeId}>
								{ops.can(nodeId, "checkouts") ? (
									<div className="space-y-1.5">
										<p>No repositories yet.</p>
										<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
											<button
												type="button"
												className="font-medium text-accent hover:underline"
												onClick={() => ops.addCheckout(nodeId)}
												data-empty-add-checkout=""
											>
												Add Repository…
											</button>
											{ops.cloneCheckout && (
												<button
													type="button"
													className="text-muted hover:text-ink hover:underline"
													onClick={() => ops.cloneCheckout!(nodeId)}
													data-empty-clone-checkout=""
												>
													Clone or create…
												</button>
											)}
										</div>
									</div>
								) : (
									<span data-update-node="">Update pika-node on {view.info.name} to see its repositories and worktrees.</span>
								)}
							</div>
						)}
						{rest.length > 0 && (
							<div className="space-y-2">
								<button
									type="button"
									className="flex h-7 w-full items-center gap-1.5 rounded-[4px] px-2 text-left text-[11px] text-subtle ws-nav-row"
									aria-expanded={more === nodeId}
									onClick={() => setMore(more === nodeId ? undefined : nodeId)}
									data-sidebar-row={`more:${nodeId}`}
									data-more-projects=""
								>
									{more === nodeId ? "Fewer projects" : `${rest.length} more ${rest.length === 1 ? "project" : "projects"}`}
								</button>
								{more === nodeId &&
									rest.map((project) => (
										<ProjectBlock
											key={`${nodeId}\n${project.id}`}
											{...props}
											node={nodeId}
											home={homeOf(nodeId)}
											project={project}
											showNodeBadge={multiNode}
											byPlace={byPlace}
											active={nodeId === currentNode ? currentPlace : undefined}
										/>
									))}
							</div>
						)}
					</>
				);
				if (soleNode) return <div key={`node-meta:${nodeId}`} className="space-y-2">{nodeMeta}</div>;
				return (
					<section key={`node-meta:${nodeId}`} aria-label={view.info.name} data-node-projects={nodeId} data-node-state={state} className="space-y-2">
						{nodeMeta}
					</section>
				);
			})}
		</>
	);

	return (
		<>
			<NodeStrip {...props} />
			{soleNode ? (
				<section aria-label={soleNode.info.name} data-node-projects={soleNode.info.id} data-node-state={nodeLinkState(soleNode)} className="space-y-2">
					{projectContent}
				</section>
			) : (
				projectContent
			)}
		</>
	);
}

/** Multi-node merged `repo:<url>` or canonical `local:<nodeId>:<hash>` adaptive project card. */
function CanonicalProjectBlock(
	props: ViewProps & {
		group: ProjectGroupItem;
		byPlaceByNode: ReadonlyMap<string, Map<string, RailAgent[]>>;
		showNodeBadge: boolean;
	},
) {
	const { group, byPlaceByNode, inbox, filter, prefs, fold, homeOf, currentNode, currentPlace, showNodeBadge } = props;
	const foldKey = `proj:${group.projectKey}`;
	const row = `proj:${group.projectKey}`;
	const open = Boolean(filter) || !prefs.folded.includes(foldKey);
	const lowerFilter = filter.toLowerCase();
	const projectHit =
		Boolean(filter) &&
		(group.displayName.toLowerCase().includes(lowerFilter) ||
			group.projectKey.toLowerCase().includes(lowerFilter) ||
			Boolean(group.repository?.toLowerCase().includes(lowerFilter)));
	const list = group.agents.filter((agent) => !filter || projectHit || shownByFilter(props, agent));
	const hint = group.repository ? `${group.displayName} (${group.repository})` : group.projectRoot ?? group.projectKey;
	const matchingWorktreeCards =
		filter && group.railProjects
			? group.railProjects.flatMap(({ nodeId, project }) =>
					project.checkouts.flatMap(({ checkout, worktrees }) =>
						worktrees.length > 1
							? worktrees
									.filter((wt) =>
										[wt.title, wt.meta ?? ""].some((text) => text.toLowerCase().includes(lowerFilter)),
									)
									.map((worktree) => ({ nodeId, checkout, worktree }))
							: [],
					),
				)
			: [];
	const worktreePlaces = new Set(matchingWorktreeCards.map(({ nodeId, worktree }) => `${nodeId}\n${worktree.place}`));
	const flatAgents = list.filter((agent) => !worktreePlaces.has(`${agent.node.info.id}\n${agent.place}`));
	const running = countRunning(list, inbox);
	const isGitRepo = group.projectKey.startsWith("repo:") || Boolean(group.repository);
	const firstWorktree = group.railProjects?.[0]?.project.checkouts[0]?.worktrees.find((wt) => wt.isMain) ?? group.railProjects?.[0]?.project.checkouts[0]?.worktrees[0];
	const totalWorktrees = group.railProjects?.reduce((sum, rp) => sum + rp.project.checkouts.reduce((acc, c) => acc + c.worktrees.length, 0), 0) ?? 0;
	const shortRoot = group.projectRoot && group.nodeIds[0] ? homePath(sanitize(group.projectRoot), homeOf(group.nodeIds[0])) : undefined;
	const cleanRepoSlug = group.repository ? sanitize(group.repository).replace(/^https?:\/\//i, "").replace(/\.git$/i, "") : undefined;
	const hasBody = flatAgents.length > 0 || matchingWorktreeCards.length > 0;

	return (
		<section
			aria-label={group.displayName}
			data-project={group.projectKey}
			data-project-key={group.projectKey}
			className="overflow-hidden ws-card"
			{...contextMenuOnly((at) => props.onCanonicalProjectMenu(group, at))}
		>
			<div className="group px-1.5 py-1">
				<div className="flex items-center gap-1.5">
					<button
						type="button"
						aria-expanded={open}
						className="flex min-w-0 flex-1 items-center gap-1.5 rounded-[4px] py-0.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-accent"
						{...tip(hint)}
						onClick={() => fold(foldKey)}
						{...menuEvents((at) => props.onCanonicalProjectMenu(group, at))}
						data-sidebar-row={row}
						data-project-heading=""
					>
						<Chevron open={open} />
						{isGitRepo ? <RepoGlyph /> : <FolderGlyph />}
						<span className="min-w-0 flex-1 truncate text-[13px] font-semibold tracking-[-0.01em] text-ink" data-project-name="">
							{group.displayName}
						</span>
						{group.qualifier && (
							<span className="shrink-0 truncate text-[10.5px] text-subtle" data-project-qualifier="">
								{group.qualifier}
							</span>
						)}
						<FoldedSummary list={list} inbox={inbox} open={open} />
					</button>
					<div className="flex shrink-0 items-center gap-0.5">
						{open && running > 0 && (
							<span className="group-focus-within:hidden group-hover:hidden">
								<RunningCountPill count={running} />
							</span>
						)}
						<span className="pointer-events-none flex items-center opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
							<InlineHoverButton
								label={`${group.displayName} actions`}
								rowKey={row}
								onClick={(button) => props.onCanonicalProjectMenu(group, menuBelow(button))}
								attrs={{ "data-card-more": "", "aria-haspopup": "menu" }}
							>
								<DotsIcon />
							</InlineHoverButton>
						</span>
					</div>
				</div>
				{/* Project Property Strip */}
				<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-[18px] text-[11px] text-subtle" data-project-properties="">
					{firstWorktree?.branch && (
						<span className="inline-flex items-center gap-1 font-mono text-muted" data-project-branch="">
							<BranchGlyph />
							<span>{sanitize(firstWorktree.branch)}</span>
						</span>
					)}
					{totalWorktrees > 1 && <span className="tnum">{totalWorktrees} worktrees</span>}
					{group.nodeIds.length > 1 ? (
						<span className="rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.2 text-[10px] font-medium text-muted tnum">
							{group.nodeIds.length} machines
						</span>
					) : (
						shortRoot && <span className="max-w-[160px] truncate font-mono opacity-80">{shortRoot}</span>
					)}
					{group.nodeIds.length > 1 && cleanRepoSlug && (
						<span className="max-w-[150px] truncate font-mono opacity-80">{cleanRepoSlug}</span>
					)}
				</div>
			</div>
			{open && hasBody && (
				<div className="space-y-0.5 p-1">
					{flatAgents.length > 0 && (
						<ul className="space-y-0.5" aria-label={`Threads in ${group.displayName}`}>
							{flatAgents.map((agent) => {
								const placement = inbox.placements.get(agent.key);
								return placement ? (
									<AgentRow key={agent.key} {...props} agent={agent} placement={placement} parent={row} indent="flat" showNodeBadge={showNodeBadge} />
								) : null;
							})}
						</ul>
					)}
					{matchingWorktreeCards.map(({ nodeId, checkout, worktree }) => (
						<WorktreeCard
							key={`${nodeId}\n${worktree.place}`}
							{...props}
							node={nodeId}
							home={homeOf(nodeId)}
							checkout={checkout}
							worktree={worktree}
							byPlace={byPlaceByNode.get(nodeId) ?? new Map<string, RailAgent[]>()}
							active={nodeId === currentNode ? currentPlace : undefined}
							parent={row}
							projectHit={false}
							showNodeBadge={showNodeBadge}
						/>
					))}
				</div>
			)}
		</section>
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
	/** Render a subtle neutral Node badge on nested Agent rows when multiple nodes are connected. */
	showNodeBadge?: boolean;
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

/** One adaptive project card: header with real git/folder properties (branch, worktrees, short path, node) and hover `+` / `⋯`, plus threads or worktrees underneath. */
function ProjectBlock(
	props: BlockProps & {
		project: RailProject;
		displayName?: string;
		qualifier?: string;
		projectKey?: string;
	},
) {
	const { node, home, nodes, project, displayName, qualifier, projectKey, showNodeBadge, byPlace, inbox, filter, ops, renaming, setRenaming, commitRename, isCollapsed, toggleProject, onProjectMenu, parent } = props;
	const row = projectRow(node, project);
	const headingLabel = displayName ?? project.name;
	const open = Boolean(filter) || !isCollapsed(node, project);
	const list = project.checkouts.flatMap(({ worktrees }) => worktrees.flatMap((worktree) => byPlace.get(worktree.place) ?? []));
	const onlyEntry = !project.showPaths && project.checkouts.length === 1 ? project.checkouts[0] : undefined;
	const only = onlyEntry?.checkout;
	const singleWorktree = onlyEntry && onlyEntry.worktrees.length === 1 ? onlyEntry.worktrees[0] : undefined;
	const primaryWorktree = project.checkouts[0]?.worktrees.find((worktree) => worktree.isMain) ?? project.checkouts[0]?.worktrees[0];
	const totalWorktrees = project.checkouts.reduce((sum, entry) => sum + entry.worktrees.length, 0);
	const isGitRepo = project.checkouts.some(({ checkout }) => checkout.kind === "git");
	const canStartThread = Boolean(ops?.connected(node) && ops.can(node, "agent") && ops.newRpcAgent && primaryWorktree && !primaryWorktree.prunable);
	const editing = renaming === row || renaming === `${row}\ncheckout`;
	const hint = only ? homePath(sanitize(only.path), home) : project.repository;
	const projectHit = Boolean(filter) && (projectMatches(project, filter) || headingLabel.toLowerCase().includes(filter.toLowerCase()));
	const singleWorktreeAgents = singleWorktree
		? (byPlace.get(singleWorktree.place) ?? []).filter((agent) => !filter || projectHit || shownByFilter(props, agent))
		: [];
	const running = countRunning(list, inbox);
	const nodeLabel = showNodeBadge ? nodes.find((v) => v.info.id === node)?.info.name : undefined;
	const shortPath = only ? homePath(sanitize(only.path), home) : undefined;
	const hasBody = singleWorktree ? singleWorktreeAgents.length > 0 || Boolean(onlyEntry?.checkout.truncated) : project.checkouts.length > 0;

	return (
		<section
			aria-label={headingLabel}
			data-project={project.id}
			{...(projectKey ? { "data-project-key": projectKey } : {})}
			className="overflow-hidden ws-card"
			{...(ops && !editing ? contextMenuOnly((at) => onProjectMenu(node, project, at)) : {})}
		>
			<div className="group relative px-1.5 py-1">
				<div className="flex items-center gap-1.5">
					{editing && ops ? (
						<div className="flex h-[24px] min-w-0 flex-1 items-center pl-4">
							<InlineRename
								initial={renaming === row && project.serverKey ? project.name : sanitize(only?.name ?? project.name)}
								label={`Rename ${headingLabel}`}
								onCommit={(next) => commitRename(renaming, next)}
								onCancel={() => setRenaming(undefined)}
							/>
						</div>
					) : (
						<button
							type="button"
							aria-expanded={open}
							className="flex min-w-0 flex-1 items-center gap-1.5 rounded-[4px] py-0.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-accent"
							{...tip(project.repository ? `${headingLabel} (${project.repository})` : hint)}
							onClick={() => toggleProject(node, project)}
							{...(ops ? menuEvents((at) => onProjectMenu(node, project, at)) : {})}
							data-sidebar-row={row}
							data-sidebar-parent={parent}
							data-project-heading=""
						>
							<Chevron open={open} />
							{isGitRepo ? <RepoGlyph /> : <FolderGlyph />}
							<span className="min-w-0 flex-1 truncate text-[13px] font-semibold tracking-[-0.01em] text-ink" data-project-name="">
								{headingLabel}
							</span>
							{qualifier && (
								<span className="shrink-0 truncate text-[10.5px] text-subtle" data-project-qualifier="">
									{qualifier}
								</span>
							)}
							<FoldedSummary list={list} inbox={inbox} open={open} />
						</button>
					)}
					{!editing && (
						<div className="flex shrink-0 items-center gap-0.5">
							{open && running > 0 && (
								<span className={cx(ops && "group-focus-within:hidden group-hover:hidden")}>
									<RunningCountPill count={running} />
								</span>
							)}
							{ops && (
								<span className="pointer-events-none flex items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
									{canStartThread && primaryWorktree && (
										<InlineHoverButton
											label={`New thread in ${headingLabel}`}
											rowKey={row}
											onClick={() => ops.newRpcAgent!(node, primaryWorktree.place)}
											attrs={{ "data-project-new-thread": project.id }}
										>
											<PlusIcon />
										</InlineHoverButton>
									)}
									<InlineHoverButton
										label={`${headingLabel} actions`}
										rowKey={row}
										onClick={(button) => onProjectMenu(node, project, menuBelow(button))}
										attrs={{ "data-card-more": "", "aria-haspopup": "menu" }}
									>
										<DotsIcon />
									</InlineHoverButton>
								</span>
							)}
						</div>
					)}
				</div>
				{/* Project Property Strip (sibling outside data-project-heading button) */}
				<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-[18px] text-[11px] text-subtle" data-project-properties="">
					{primaryWorktree?.branch && (
						<span className="inline-flex items-center gap-1 font-mono text-muted" data-project-branch="">
							<BranchGlyph />
							<span>{sanitize(primaryWorktree.branch)}</span>
						</span>
					)}
					{totalWorktrees > 1 && (
						<span className="tnum" data-project-worktrees="">
							{totalWorktrees} worktrees
						</span>
					)}
					{shortPath ? (
						<span className="max-w-[160px] truncate font-mono opacity-80" data-project-path="">
							{shortPath}
						</span>
					) : (
						project.checkouts.length > 1 && <span className="tnum">{project.checkouts.length} checkouts</span>
					)}
					{nodeLabel && (
						<span className="rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.2 text-[10px] font-medium text-muted">
							{nodeLabel}
						</span>
					)}
				</div>
			</div>
			{open && singleWorktree ? (
				hasBody && (
					<div className="p-1">
						{singleWorktreeAgents.length > 0 && (
							<ul className="space-y-0.5" aria-label={`Threads in ${headingLabel}`}>
								{singleWorktreeAgents.map((agent) => {
									const placement = inbox.placements.get(agent.key);
									return placement ? (
										<AgentRow key={agent.key} {...props} agent={agent} placement={placement} parent={row} indent="flat" showNodeBadge={showNodeBadge} />
									) : null;
								})}
							</ul>
						)}
						{onlyEntry?.checkout.truncated && <p className="px-2 py-1 text-[11px] text-subtle">More worktrees than the node lists</p>}
					</div>
				)
			) : (
				open && (
					<div className="space-y-0.5 p-1">
						{project.checkouts.map(({ checkout, worktrees }) => (
							<CheckoutBlock key={checkout.id} {...props} checkout={checkout} worktrees={worktrees} showPath={project.showPaths} parent={row} projectHit={projectHit} />
						))}
					</div>
				)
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
		<div data-checkout={checkout.id} className="space-y-0.5">
			{showPath && (
				<div className="group relative flex items-center">
					{renaming === row && ops ? (
						<div className="flex h-6 w-full items-center pr-2 pl-2">
							<InlineRename initial={sanitize(checkout.name)} label={`Rename ${sanitize(checkout.name)} on this node`} onCommit={(next) => commitRename(row, next)} onCancel={() => setRenaming(undefined)} />
						</div>
					) : (
						<button
							type="button"
							className={cx(
								"flex h-6 w-full items-center gap-1.5 rounded-[6px] px-2 text-left text-[11.5px] text-subtle ws-nav-row",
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
						<span className="pointer-events-none absolute inset-y-0 right-1 flex items-center opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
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
			{checkout.truncated && <p className="px-2 py-0.5 text-[11px] text-subtle">More worktrees than the node lists</p>}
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
		<section
			aria-label={worktree.title}
			data-worktree-card={worktree.path}
			className="space-y-0.5"
			{...(ops ? contextMenuOnly((at) => onWorktreeMenu(node, checkout, worktree, at)) : {})}
		>
			<div className="group relative flex items-center">
				<button
					type="button"
					aria-current={current ? "true" : undefined}
					data-active={current ? "true" : undefined}
					className={cx(
						"flex h-[28px] w-full items-center gap-1.5 rounded-[4px] px-2 text-left text-[12px] ws-nav-row",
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
					<span className="pointer-events-none absolute inset-y-0 right-1 flex items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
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
				<ul className="space-y-0.5" aria-label={`Threads in ${worktree.label}`}>
					{list.map((agent) => {
						const placement = inbox.placements.get(agent.key);
						return placement ? <AgentRow key={agent.key} {...props} agent={agent} placement={placement} parent={row} indent="worktree" showNodeBadge={props.showNodeBadge} /> : null;
					})}
				</ul>
			)}
		</section>
	);
}

/** The node's "Other" group: only rendered when non-empty, matching the adaptive card system. */
function OtherCard(props: BlockProps & { list: readonly RailAgent[] }) {
	const { node, list, inbox, filter, prefs, fold, ops, onOtherMenu, parent } = props;
	const active = props.active === OTHER;
	const row = OTHER_ROW(node);
	const open = Boolean(filter) || !prefs.folded.includes(`${node}\n${OTHER}`);
	const canStartThread = Boolean(ops?.connected(node) && ops.can(node, "agent") && ops.newRpcAgent);
	return (
		<section
			aria-label="Other"
			data-worktree-card={OTHER}
			className="overflow-hidden ws-card"
			{...(ops ? contextMenuOnly((at) => onOtherMenu(node, at)) : {})}
		>
			<div className="group relative flex items-center px-1.5 py-1">
				<button
					type="button"
					aria-current={active ? "true" : undefined}
					aria-expanded={open}
					data-active={active ? "true" : undefined}
					className="flex min-w-0 flex-1 items-center gap-1.5 rounded-[5px] py-0.5 text-left text-[12.5px] outline-none focus-visible:outline-2 focus-visible:outline-accent"
					{...tip("Threads outside listed repositories")}
					onClick={() => fold(`${node}\n${OTHER}`)}
					{...(ops ? menuEvents((at) => onOtherMenu(node, at)) : {})}
					data-sidebar-row={row}
					data-sidebar-parent={parent}
					data-worktree-open=""
				>
					<Chevron open={open} />
					<FolderGlyph className="opacity-65" />
					<span className="min-w-0 flex-1 truncate text-[13px] font-medium text-muted">Other</span>
					<FoldedSummary list={list} inbox={inbox} open={open} />
				</button>
				{ops && (
					<span className="pointer-events-none flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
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
				<ul className="space-y-0.5 p-1" aria-label="Threads in Other">
					{list.map((agent) => {
						const placement = inbox.placements.get(agent.key);
						return placement ? <AgentRow key={agent.key} {...props} agent={agent} placement={placement} parent={row} indent="flat" showNodeBadge={props.showNodeBadge} /> : null;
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
				<WorkingRing size={11} />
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
	project: "px-2",
	worktree: "pr-2 pl-5",
};

const RENAME_INDENT_CLASS: Record<RowIndent, string> = {
	flat: "left-[28px]",
	project: "left-[28px]",
	worktree: "left-[40px]",
};

const ACTIVITY_INDENT_PX: Record<RowIndent, number> = {
	flat: 28,
	project: 28,
	worktree: 40,
};

/** Single-line 30 px thread row: subtle status glyph, truncated 12.5 px title, quiet 11 px relative age swapping on hover to `⋯` + close/stop. */
function AgentRow({
	agent,
	placement,
	parent,
	indent,
	showNodeBadge = false,
	secondaryTag,
	inbox,
	selected,
	homeOf,
	onAgent,
	canClosePane,
	onClosePane,
	onKill,
	onRowMenu,
	onSchedulePrefetch,
	onCancelPrefetch,
	ops,
	renaming,
	setRenaming,
}: ViewProps & { agent: RailAgent; placement: Placement; parent: string; indent: RowIndent; showNodeBadge?: boolean; secondaryTag?: string | undefined }) {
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
					"flex h-[28px] w-full items-center gap-2 rounded-[4px] text-left ws-nav-row",
					ROW_INDENT_CLASS[indent],
					closable || showKillAction ? "group-focus-within:pr-[54px] group-hover:pr-[54px]" : "group-focus-within:pr-8 group-hover:pr-8",
					state !== "online" && "opacity-60",
				)}
				{...tip(tooltipText)}
				onClick={() => onAgent(key)}
				onMouseEnter={agent.agent && state === "online" ? () => onSchedulePrefetch?.(node.info.id, agent.agent!.agentId) : undefined}
				onMouseLeave={agent.agent ? onCancelPrefetch : undefined}
				onFocus={agent.agent && state === "online" ? () => onSchedulePrefetch?.(node.info.id, agent.agent!.agentId) : undefined}
				onBlur={agent.agent ? onCancelPrefetch : undefined}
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
				{showNodeBadge && (
					<span
						className="shrink-0 rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.5 text-[10px] text-subtle group-focus-within:hidden group-hover:hidden"
						data-agent-node-badge={node.info.id}
					>
						{node.info.name}
					</span>
				)}
				{!showNodeBadge && secondaryTag && (
					<span
						className="max-w-[76px] shrink-0 truncate rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.5 text-[10px] text-subtle group-focus-within:hidden group-hover:hidden"
						data-agent-project-tag=""
					>
						{secondaryTag}
					</span>
				)}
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
 * RFC-008 coding Agents rail: tracks managed coding `AgentSession` threads exclusively
 * (excluding archived threads AND repo-less `kind === "conversation"` threads, which live in the Conversations domain).
 */
export function railAgents(
	nodes: readonly NodeView[],
	placeOf: (node: string, item: Pick<TerminalInfo, "checkoutId" | "worktreePath">) => string,
	whereOf: (node: string, place: string) => string | undefined = () => undefined,
): RailAgent[] {
	return nodes.flatMap((view) =>
		(view.agents ?? [])
			.filter((agent) => !agent.archived && agent.kind !== "conversation")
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
