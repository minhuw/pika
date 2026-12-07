import {
	Bell, BookMarked, ChevronDown, ChevronRight, Ellipsis, Folder, FolderPlus, GitBranch, Layers,
	LayoutGrid, MessageSquare, Monitor, Plus, SquarePen, Trash2, X,
} from "lucide-react";
import {
	useCallback, useEffect, useMemo, useRef, useState,
	type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type MutableRefObject, type ReactNode,
} from "react";
import { Icon, UI_ICON_STROKE } from "../../components/icons";
import { cx } from "../../components/ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuIcon, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui-shadcn/dropdown-menu";
import { copyText } from "../../lib/clipboard";
import { storageKey } from "../../lib/storage";
import type { WorkspaceSummary } from "../../lib/types";
import { InlineRename } from "../chrome/InlineRename";
import { isMenuKey, menuAtPointer, menuBelow, useMenu, type MenuAnchor, type MenuEntry } from "../chrome/Menu";
import { tip } from "../chrome/Tooltips";
import { agentLabel, homePath, paneLabel, paneSession, type NodeView } from "../client";
import { sanitize, type Activity, type AgentInfo, type Checkout, type TerminalInfo } from "../contract";
import { actionShortcut, type PageCommands } from "../keys";
import {
	AGENT_GROUP_BY_OPTIONS, effectiveWorkspaceId, groupAgentsByDirectory, groupAgentsByMachine, groupAgentsByProject,
	groupAgentsByWorkspace, groupByLabel, isAgentGroupBy, type AgentGroupBy, type DirectoryGroupItem, type ProjectGroupItem,
} from "./agent-grouping";
import {
	agentInboxKey, attentionText, childActivities, clockInterval, elapsed, emptyLayout, flatLayout, holdLayout, InboxTracker,
	layoutInbox, NEED_LABELS, needKind, NODE_STATE_LABELS, nodeLinkState, SECTION_LABELS, SECTIONS, shortAgo,
	type InboxEntry, type InboxLayout, type NodeLinkState, type Placement, type Section,
} from "./inbox";
import { placeKey, type RailNode, type RailProject, type RailWorktree } from "./places";
import {
	addMenu, agentMenu, canonicalProjectMenu, checkoutMenu, directoryMenu, killNeedsConfirm, nodeMenu, otherMenu, projectMenu,
	sidebarBackgroundMenu, workspaceAssignSubmenu, workspaceGroupMenu, worktreeMenu,
	type CanonicalProjectTarget, type CheckoutMenuActions, type CheckoutMenuState,
} from "./rail-menus";
import { installRailTree } from "./rail-tree";
import { SidebarSearch } from "./SidebarSearch";
import { HOVER_ACTIONS_CLASS, SidebarHeader, useDebouncedAgentPrefetch, useSidebarSearch } from "./sidebarShared";
import { markLabel, sectionMark, StatusGlyph, WorkingRing, type PaneMark } from "./status";
import { OTHER } from "./store";

const RAIL_ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };
const SECTION_HEADING_LABELS: Record<AgentGroupBy, string> = { workspace: "Workspaces", machine: "Machines", directory: "Directories", recents: "Recents", project: "Projects" };
const VIEW_FOLD_PREFIX: Record<AgentGroupBy, string | null> = { workspace: "ws:", machine: "machine:", directory: "dir:", project: "proj:", recents: null };
const CARD_HEADING_BTN = "flex min-w-0 flex-1 items-center gap-1.5 rounded-[4px] py-0.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-accent";
const CARD_TITLE = "min-w-0 flex-1 truncate text-[13px] font-semibold tracking-[-0.01em] text-ink";
const PROP_STRIP = "mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-[18px] text-[11px] text-subtle";
const ROW_TAG_PILL = "shrink-0 rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.5 text-[11px] text-subtle";
const PROP_BADGE = "rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.2 text-[11px] font-medium text-muted";
const HOVER_HIDE = "group-focus-within:hidden group-hover:hidden";
const QUICK_NAV_BTN = "group flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[13px] font-medium transition-colors duration-[120ms] ws-nav-row";

function opt<T extends object>(obj: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
	return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export type { AgentGroupBy } from "./agent-grouping";

export interface RailAgent {
	key: string;
	node: NodeView;
	terminal?: TerminalInfo;
	agent?: AgentInfo;
	unread?: boolean;
	place: string;
	where?: string;
}

export interface Inbox {
	placements: ReadonlyMap<string, Placement>;
	layout: InboxLayout;
	now: number;
}

export type RailView = AgentGroupBy;

export interface RailPrefs {
	view: RailView;
	collapsed: Section[];
	folded: string[];
}

const railItemLabel = (item: RailAgent): string => (item.agent ? agentLabel(item.agent) : paneLabel(item.terminal!));
const railItemCwd = (item: RailAgent): string => (item.agent ? sanitize(item.agent.cwd) : paneSession(item.terminal!).cwd);
const railItemExited = (item: RailAgent): boolean => (item.agent ? item.agent.runState === "hibernated" || Boolean(item.agent.exited) : Boolean(item.terminal?.exited));
const railItemId = (item: RailAgent): string => (item.agent ? `agent:${item.agent.agentId}` : item.terminal!.terminalId);
const railItemTarget = (item: RailAgent): TerminalInfo | AgentInfo => item.agent ?? item.terminal!;

export function useInbox(agents: readonly RailAgent[], selected: string | undefined, hovering: boolean): Inbox {
	const tracker = useRef(new InboxTracker());
	const shown = useRef<InboxLayout>(emptyLayout());
	const [tick, setTick] = useState(0);
	const observed = useMemo(() => {
		const now = Date.now();
		const entries: InboxEntry[] = agents.map((item) =>
			item.agent ? { key: item.key, agent: item.agent, ...(item.unread ? { unread: true } : {}) } : { key: item.key, terminal: item.terminal! },
		);
		const { placements, nextAt } = tracker.current.observe(entries, now, selected);
		return { placements, nextAt, layout: layoutInbox(entries, placements), now };
	}, [agents, selected, tick]);
	const layout = hovering ? holdLayout(shown.current, observed.layout) : observed.layout;
	shown.current = layout;

	useEffect(() => {
		if (observed.nextAt === undefined) return;
		const timer = setTimeout(() => setTick((v) => v + 1), Math.max(0, observed.nextAt - Date.now()) + 5);
		return () => clearTimeout(timer);
	}, [observed.nextAt]);
	const interval = clockInterval(observed.layout);
	useEffect(() => {
		const timer = setInterval(() => setTick((v) => v + 1), interval);
		return () => clearInterval(timer);
	}, [interval]);
	return { placements: observed.placements, layout, now: observed.now };
}

export const RAIL_KEY = "pika.nodes.rail";
const RAIL_DEFAULTS: RailPrefs = { view: "project", collapsed: [], folded: [] };
const normalizeRailView = (raw: unknown): RailView =>
	isAgentGroupBy(raw) ? raw : raw === "projects" ? "project" : raw === "status" ? "recents" : RAIL_DEFAULTS.view;

export function loadRailPrefs(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): RailPrefs {
	try {
		const parsed: unknown = JSON.parse(storage?.getItem(storageKey(RAIL_KEY)) ?? "{}");
		if (!parsed || typeof parsed !== "object") return RAIL_DEFAULTS;
		const stored = parsed as Partial<Record<keyof RailPrefs, unknown>>;
		const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined);
		return {
			view: normalizeRailView(stored.view),
			collapsed: strings(stored.collapsed)?.filter((item): item is Section => (SECTIONS as readonly string[]).includes(item)) ?? RAIL_DEFAULTS.collapsed,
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
			} catch {}
			return next;
		});
	}, []);
	return [prefs, update];
}

const toggled = <T,>(list: readonly T[], item: T): T[] => (list.includes(item) ? list.filter((v) => v !== item) : [...list, item]);
const shouldShowNodes = (nodes: readonly NodeView[]): boolean => nodes.length > 1 || (nodes.length === 1 && nodeLinkState(nodes[0]!) !== "online");

export interface AgentRailProps {
	nodes: readonly NodeView[];
	agents: ReadonlyMap<string, RailAgent>;
	inbox: Inbox;
	selected?: string;
	currentNode?: string;
	currentPlace?: string;
	railNodeOf: (node: string) => RailNode | undefined;
	homeOf: (node: string) => string;
	onHover: (hovering: boolean) => void;
	onAgent: (key: string) => void;
	onNode: (node: string) => void;
	onPlace: (node: string, place: string) => void;
	canClosePane: (key: string) => boolean;
	onClosePane: (key: string) => void;
	onKill: (key: string, confirm: boolean) => void;
	header?: ReactNode;
	darwinDesktop?: boolean;
	onNewThread?: () => void;
	canNewThread?: boolean;
	onAddNode?: () => void;
	onManageNodes?: () => void;
	activeFleetCount?: number;
	activeFleetLabel?: string;
	onOpenActiveFleet?: () => void;
	onCollapse?: () => void;
	workspaces?: readonly WorkspaceSummary[];
	agentWorkspaceOverrides?: ReadonlyMap<string, string | null>;
	onCreateWorkspace?: () => void;
	onRenameWorkspace?: (workspace: WorkspaceSummary) => void;
	onDeleteWorkspace?: (workspace: WorkspaceSummary) => void;
	onOpenWorkspaceChatroom?: (workspace: WorkspaceSummary) => void;
	onAssignAgentWorkspace?: (nodeId: string, agentId: string, workspaceId: string | null) => void;
	onPrefetchAgent?: (nodeId: string, agentId: string) => void;
	ops?: RailOps;
	commands?: MutableRefObject<PageCommands>;
}

export interface RailOps {
	can: (node: string, capability: string) => boolean;
	connected: (node: string) => boolean;
	fingerprint: (node: string) => string | undefined;
	newTerminal: (node: string, place: string, agent: boolean) => void;
	newRpcAgent?: (node: string, place: string) => void;
	addCheckout: (node: string) => void;
	cloneCheckout?: (node: string) => void;
	openDesktop?: (node: string) => void;
	openBrowser?: (node: string, agentId: string) => void;
	archiveAgent?: (node: string, agentId: string, archived: boolean) => void;
	deleteAgent?: (node: string, agent: AgentInfo) => void;
	newWorktree: (node: string, checkoutId: string) => void;
	revealPlace: (node: string, place: string) => void;
	renameProject: (project: RailProject, name: string | null) => void;
	setCollapsed: (project: RailProject, collapsed: boolean) => void;
	renameCheckout: (node: string, checkout: Checkout, name: string | null) => void;
	checkoutSettings: (node: string, checkout: Checkout) => void;
	keepCheckout: (node: string, checkout: Checkout) => void;
	hideCheckout: (node: string, checkout: Checkout) => void;
	removeWorktree: (node: string, checkout: Checkout, worktree: RailWorktree) => void;
	renameAgent: (key: string, label: string | null) => void;
	markRead: (key: string) => void;
	markUnread: (key: string) => void;
	split: (key: string, direction: "row" | "column") => void;
	restart: (key: string) => void;
	repair: (node: string) => void;
}

export function agentMatches(agent: RailAgent, query: string): boolean {
	const needle = query.trim().toLowerCase();
	return !needle || [railItemLabel(agent), agent.where ?? "Other", agent.node.info.name, railItemCwd(agent)].some((t) => t.toLowerCase().includes(needle));
}

export function projectMatches(project: RailProject, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	const texts = [project.name, project.repository ?? ""];
	for (const { checkout, worktrees } of project.checkouts) {
		texts.push(sanitize(checkout.name), sanitize(checkout.path));
		for (const wt of worktrees) texts.push(wt.title, wt.meta ?? "");
	}
	return texts.some((t) => t.toLowerCase().includes(needle));
}

const projectRow = (node: string, project: RailProject) => `project:${node}\n${project.id}`;
const checkoutRow = (node: string, checkout: Checkout) => `checkout:${node}\n${checkout.id}`;
const placeRow = (node: string, place: string) => `place:${node}\n${place}`;
const OTHER_ROW = (node: string) => placeRow(node, OTHER);

function parseRow(id: string): { kind: "project" | "checkout" | "place"; node: string; rest: string } | undefined {
	const match = /^(project|checkout|place):([^\n]*)\n(.*)$/s.exec(id);
	return match ? { kind: match[1] as "project" | "checkout" | "place", node: match[2]!, rest: match[3]! } : undefined;
}

type Renaming = string | undefined;

export function AgentRail(props: AgentRailProps) {
	const [prefs, setPrefs] = useRailPrefs();
	const [renaming, setRenaming] = useState<Renaming>();
	const [onlyNeeds, setOnlyNeeds] = useState(false);
	const list = useRef<HTMLDivElement>(null);
	useEffect(() => (list.current ? installRailTree(list.current) : undefined), []);
	const rowMenu = useMenu();
	const {
		nodes, agents, inbox, ops, railNodeOf, homeOf, workspaces, agentWorkspaceOverrides,
		onAgent, onNode, canClosePane, onClosePane, onKill, onPrefetchAgent,
		onNewThread, canNewThread, onAddNode, onManageNodes, onOpenActiveFleet,
		onCreateWorkspace, onRenameWorkspace, onDeleteWorkspace, onOpenWorkspaceChatroom, onAssignAgentWorkspace,
	} = props;
	const { query: filter, setQuery: setFilter, open: filterOpen, setOpen: setFilterOpen, inputRef: filterField, openSearch: openFilter } = useSidebarSearch(props.commands);
	const { schedule: schedulePrefetch, cancel: cancelPrefetch } = useDebouncedAgentPrefetch(onPrefetchAgent);

	const findProject = (node: string, id: string) => railNodeOf(node)?.projects.find((p) => p.id === id);
	const findCheckout = (node: string, id: string) => {
		for (const project of railNodeOf(node)?.projects ?? []) for (const entry of project.checkouts) if (entry.checkout.id === id) return { project, entry };
		return undefined;
	};
	const nodeName = (node: string) => nodes.find((v) => v.info.id === node)?.info.name ?? node;
	const can = (node: string, capability: string) => ops?.can(node, capability) ?? false;
	const connected = (node: string) => ops?.connected(node) ?? false;
	const canCheckouts = (node: string) => can(node, "checkouts");
	const nodeCaps = (node: string) => ({ nodeName: nodeName(node), connected: connected(node), canCheckouts: canCheckouts(node), canAgent: can(node, "agent") });
	const copy = (text: string) => () => void copyText(text);
	const fold = (key: string) => setPrefs({ folded: toggled(prefs.folded, key) });
	const isCollapsed = (node: string, project: RailProject) => (project.serverKey && ops ? project.collapsed : prefs.folded.includes(`${node}\n${project.id}`));
	const toggleProject = (node: string, project: RailProject) => (project.serverKey && ops ? ops.setCollapsed(project, !project.collapsed) : fold(`${node}\n${project.id}`));
	const newRpc = (node: string, place: string) => (ops?.newRpcAgent ? () => ops.newRpcAgent!(node, place) : undefined);
	const openMenu = (at: MenuAt, items: MenuEntry[], label: string, attrs: Record<string, string>) => rowMenu.open({ ...at, items, label, attrs });

	const onRowMenu = (key: string, at: MenuAt) => {
		const item = agents.get(key);
		if (!item) return;
		const { agent } = item;
		const label = railItemLabel(item);
		const cwd = railItemCwd(item);
		const node = item.node.info.id;
		const exited = railItemExited(item);
		const section = inbox.placements.get(key)?.section ?? "quiet";
		const sessionId = agent ? agent.sessionId : item.terminal?.status?.bridge?.session?.id;
		const hasPane = canClosePane(key);
		const currentWorkspaceId = agent ? effectiveWorkspaceId(item, agentWorkspaceOverrides) : null;
		const assignWorkspace = agent && onAssignAgentWorkspace ? (wid: string | null) => onAssignAgentWorkspace(node, agent.agentId, wid) : undefined;
		const items: MenuEntry[] = ops
			? agentMenu(
					{
						nodeName: item.node.info.name, exited, hasPane, section, connected: connected(node),
						unread: Boolean(agent ? item.unread : item.terminal?.status?.unread),
						canRename: !agent && can(node, "term.rename"),
						canUnread: !agent && can(node, "pane.unread"),
						...opt({ sessionId: sessionId ? sanitize(sessionId) : undefined, archived: agent?.archived }),
						...(agent ? { isRpc: true, workspaceId: currentWorkspaceId, workspaces: workspaces ?? [] } : {}),
					},
					{
						focus: () => onAgent(key), rename: () => setRenaming(key),
						markRead: () => ops.markRead(key), markUnread: () => ops.markUnread(key),
						split: (dir) => ops.split(key, dir), restart: () => ops.restart(key),
						copyCwd: copy(cwd), copySessionId: copy(sanitize(sessionId)),
						closePane: () => onClosePane(key), kill: () => onKill(key, killNeedsConfirm(section)), remove: () => onKill(key, false),
						...opt({
							archive: agent && ops.archiveAgent ? () => ops.archiveAgent!(node, agent.agentId, !agent.archived) : undefined,
							deleteAgent: agent && ops.deleteAgent ? () => ops.deleteAgent!(node, agent) : undefined,
							openBrowser: agent && ops.openBrowser ? () => ops.openBrowser!(node, agent.agentId) : undefined,
							assignWorkspace,
							createWorkspace: agent ? onCreateWorkspace : undefined,
						}),
					},
				)
			: [
					{ id: "open", label: "Open", icon: "terminal", run: () => onAgent(key) },
					...(assignWorkspace
						? [{ id: "move-workspace", label: "Move to Workspace", icon: "folder" as const, run: () => {}, submenu: workspaceAssignSubmenu(workspaces ?? [], currentWorkspaceId, assignWorkspace) }]
						: []),
					...(hasPane ? [{ id: "close-pane", label: "Close Pane", icon: "close" as const, run: () => onClosePane(key) }] : []),
					"separator",
					{ id: "copy-cwd", label: "Copy Working Directory", icon: "copy", run: copy(cwd) },
					"separator",
					{ id: exited ? "remove" : "kill", label: exited ? "Remove…" : "Kill…", icon: exited ? "trash" : "kill", danger: true, run: () => onKill(key, true) },
				];
		openMenu(at, items, label, { "data-agent-menu": key });
	};

	const checkoutState = (node: string, checkout: Checkout): CheckoutMenuState => ({
		nodeName: nodeName(node), connected: connected(node), canCheckouts: canCheckouts(node), checkout, configured: checkout.source === "configured",
	});
	const checkoutActions = (node: string, checkout: Checkout, renameRow: string): CheckoutMenuActions | undefined =>
		ops && {
			rename: () => setRenaming(renameRow), settings: () => ops.checkoutSettings(node, checkout), copyPath: copy(checkout.path),
			keep: () => ops.keepCheckout(node, checkout), hide: () => ops.hideCheckout(node, checkout),
			reveal: () => {
				const main = checkout.kind === "folder" ? checkout.path : checkout.worktrees.find((wt) => wt.isMain)?.path;
				if (main) ops.revealPlace(node, placeKey(checkout.id, main));
			},
		};

	const onProjectMenu = (node: string, project: RailProject, at: MenuAt) => {
		if (!ops) return;
		const onlyEntry = project.checkouts.length === 1 ? project.checkouts[0] : undefined;
		const only = onlyEntry?.checkout;
		const primary = onlyEntry ? (onlyEntry.worktrees.find((wt) => wt.isMain) ?? onlyEntry.worktrees[0]) : undefined;
		const canStartHere = Boolean(primary && !primary.prunable);
		const row = projectRow(node, project);
		const actions = only && checkoutActions(node, only, row);
		openMenu(
			at,
			projectMenu(
				{
					...nodeCaps(node), persisted: project.serverKey !== null, collapsed: isCollapsed(node, project),
					worktreeFrom: project.checkouts.map(({ checkout }) => ({ checkout, label: homePath(sanitize(checkout.path), homeOf(node)) })),
					...opt({ repository: project.repository || undefined, branch: primary?.branch || undefined, checkout: only ? checkoutState(node, only) : undefined }),
				},
				{
					newWorktree: (checkoutId) => ops.newWorktree(node, checkoutId), rename: () => setRenaming(row),
					fold: () => toggleProject(node, project), copyRepository: copy(project.repository ?? ""),
					...opt({
						newRpcAgent: canStartHere ? newRpc(node, primary!.place) : undefined,
						newTerminal: canStartHere ? () => ops.newTerminal(node, primary!.place, false) : undefined,
						copyBranch: primary?.branch ? copy(primary.branch) : undefined,
						checkout: actions ? { ...actions, rename: () => setRenaming(`${row}\ncheckout`) } : undefined,
					}),
				},
			),
			project.name,
			{ "data-project-menu": row },
		);
	};

	const onCanonicalProjectMenu = (group: ProjectGroupItem, at: MenuAt) => {
		const foldKey = `proj:${group.projectKey}`;
		const targets: CanonicalProjectTarget[] = [];
		const seen = new Set<string>();
		for (const { nodeId, project } of group.railProjects ?? []) {
			if (!connected(nodeId) || seen.has(nodeId)) continue;
			const wt = project.checkouts[0]?.worktrees.find((w) => w.isMain) ?? project.checkouts[0]?.worktrees[0];
			if (!wt || wt.prunable) continue;
			seen.add(nodeId);
			targets.push({ nodeId, nodeName: nodeName(nodeId), place: wt.place, canAgent: can(nodeId, "agent") });
		}
		openMenu(
			at,
			canonicalProjectMenu(
				{ folded: prefs.folded.includes(foldKey), targets, ...opt({ repository: group.repository || undefined, projectRoot: group.projectRoot || undefined }) },
				{
					fold: () => fold(foldKey),
					...opt({
						newRpcAgent: ops?.newRpcAgent ? (n: string, p: string) => ops.newRpcAgent!(n, p) : undefined,
						newTerminal: ops ? (n: string, p: string) => ops.newTerminal(n, p, false) : undefined,
						copyRepository: group.repository ? copy(group.repository) : undefined,
						copyPath: group.projectRoot ? copy(group.projectRoot) : undefined,
					}),
				},
			),
			group.displayName,
			{ "data-canonical-project-menu": group.projectKey },
		);
	};

	const onCheckoutMenu = (node: string, checkout: Checkout, at: MenuAt) => {
		const row = checkoutRow(node, checkout);
		const actions = checkoutActions(node, checkout, row);
		if (actions) openMenu(at, checkoutMenu(checkoutState(node, checkout), actions), sanitize(checkout.name), { "data-checkout-menu": row });
	};

	const onWorktreeMenu = (node: string, checkout: Checkout, worktree: RailWorktree, at: MenuAt) => {
		if (!ops) return;
		openMenu(
			at,
			worktreeMenu(
				{ ...nodeCaps(node), linked: worktree.linked, prunable: worktree.prunable, ...opt({ branch: worktree.branch || undefined }) },
				{
					newTerminal: () => ops.newTerminal(node, worktree.place, false), newAgent: () => ops.newTerminal(node, worktree.place, true),
					reveal: () => ops.revealPlace(node, worktree.place), copyPath: copy(worktree.path),
					copyBranch: copy(worktree.branch ?? ""), remove: () => ops.removeWorktree(node, checkout, worktree),
					...opt({ newRpcAgent: newRpc(node, worktree.place) }),
				},
			),
			worktree.title,
			{ "data-worktree-menu": placeRow(node, worktree.place) },
		);
	};

	const onOtherMenu = (node: string, at: MenuAt) => {
		if (!ops) return;
		const key = `${node}\n${OTHER}`;
		openMenu(
			at,
			otherMenu(
				{ nodeName: nodeName(node), connected: connected(node), folded: prefs.folded.includes(key), canAgent: can(node, "agent") },
				{
					newTerminal: () => ops.newTerminal(node, OTHER, false), newAgent: () => ops.newTerminal(node, OTHER, true),
					fold: () => fold(key), ...opt({ newRpcAgent: newRpc(node, OTHER) }),
				},
			),
			"Other",
			{ "data-worktree-menu": OTHER_ROW(node) },
		);
	};

	const onNodeMenu = (node: string, at: MenuAt, foldable: boolean, foldKey = node) => {
		if (!ops) return;
		const view = nodes.find((item) => item.info.id === node);
		const fingerprint = ops.fingerprint(node);
		const host = view?.info.host?.trim() ? sanitize(view.info.host.trim()) : undefined;
		openMenu(
			at,
			nodeMenu(
				{ ...nodeCaps(node), canRtc: can(node, "rtc"), pinned: Boolean(view?.pin), foldable, folded: prefs.folded.includes(foldKey), ...opt({ host, fingerprint }) },
				{
					newTerminal: () => ops.newTerminal(node, OTHER, false), addCheckout: () => ops.addCheckout(node),
					copyFingerprint: copy(fingerprint ?? ""), repair: () => ops.repair(node), fold: () => fold(foldKey),
					...opt({
						newRpcAgent: newRpc(node, OTHER),
						cloneCheckout: ops.cloneCheckout ? () => ops.cloneCheckout!(node) : undefined,
						openDesktop: ops.openDesktop ? () => ops.openDesktop!(node) : undefined,
						copyHost: host ? copy(host) : undefined,
						manageNode: onManageNodes,
					}),
				},
			),
			nodeName(node),
			{ "data-node-menu": node },
		);
	};

	const onWorkspaceMenu = (workspace: WorkspaceSummary, at: MenuAt) => {
		const foldKey = `ws:${workspace.id}`;
		openMenu(
			at,
			workspaceGroupMenu(
				{ workspace, folded: prefs.folded.includes(foldKey) },
				{
					openChatroom: () => onOpenWorkspaceChatroom?.(workspace), rename: () => onRenameWorkspace?.(workspace),
					deleteWorkspace: () => onDeleteWorkspace?.(workspace), fold: () => fold(foldKey),
				},
			),
			workspace.name,
			{ "data-workspace-menu": workspace.id },
		);
	};

	const onUngroupedWorkspaceMenu = (at: MenuAt) => {
		const foldKey = "ws:ungrouped";
		openMenu(
			at,
			[
				{ id: "fold-ungrouped", label: prefs.folded.includes(foldKey) ? "Expand" : "Collapse", icon: "fold", run: () => fold(foldKey) },
				...(onCreateWorkspace ? ["separator" as const, { id: "create-workspace", label: "New Workspace…", icon: "folder" as const, run: onCreateWorkspace }] : []),
			],
			"Ungrouped",
			{ "data-workspace-menu": "ungrouped" },
		);
	};

	const onDirectoryMenu = (group: DirectoryGroupItem, at: MenuAt) => {
		const foldKey = `dir:${group.key}`;
		const firstPlace = group.agents[0]?.place;
		const resolvedPlace = firstPlace && firstPlace !== OTHER ? firstPlace : OTHER;
		const canReveal = Boolean(ops && resolvedPlace !== OTHER && railNodeOf(group.nodeId)?.places.has(resolvedPlace));
		openMenu(
			at,
			directoryMenu(
				{ nodeName: group.nodeName, connected: connected(group.nodeId), canAgent: can(group.nodeId, "agent"), canReveal, folded: prefs.folded.includes(foldKey) },
				{
					copyPath: copy(group.cwd), fold: () => fold(foldKey),
					...opt({
						newRpcAgent: newRpc(group.nodeId, resolvedPlace),
						newTerminal: ops ? () => ops.newTerminal(group.nodeId, resolvedPlace, false) : undefined,
						reveal: canReveal && ops ? () => ops.revealPlace(group.nodeId, resolvedPlace) : undefined,
					}),
				},
			),
			group.label,
			{ "data-directory-menu": group.key },
		);
	};

	const onOptionsMenu = (button: HTMLElement) => {
		const items: MenuEntry[] = [
			{ kind: "header", label: "Group by" },
			...AGENT_GROUP_BY_OPTIONS.map((o) => ({ id: `view-${o.id}`, label: o.label, checked: prefs.view === o.id, run: () => setPrefs({ view: o.id }) })),
		];
		if (ops) {
			const node = props.currentNode;
			const info = node && props.currentPlace && props.currentPlace !== OTHER ? railNodeOf(node)?.places.get(props.currentPlace) : undefined;
			const place = info
				? { place: info.worktree.place, name: info.checkout.checkout.kind === "folder" ? info.project.name : `${info.project.name} · ${info.worktree.label}`, checkout: info.checkout.checkout }
				: undefined;
			const connectedNodes = nodes
				.filter((v) => connected(v.info.id))
				.map((v) => ({ id: v.info.id, name: v.info.name, canCheckouts: canCheckouts(v.info.id), canAgent: can(v.info.id, "agent") }));
			const actionEntries = addMenu(
				{
					nodes: connectedNodes,
					offline: nodes.filter((v) => v.pin && !connected(v.info.id)).map((v) => v.info.name),
					unpaired: nodes.filter((v) => !v.pin).map((v) => ({ id: v.info.id, name: v.info.name })),
					...(node ? { current: { node, ...opt({ place }) } } : {}),
				},
				{
					newTerminal: (target, atPlace, agent) => ops.newTerminal(target, atPlace ?? OTHER, agent),
					addCheckout: (target) => ops.addCheckout(target),
					newWorktree: (target, checkoutId) => ops.newWorktree(target, checkoutId),
					pair: (target) => onNode(target),
					...opt({ newRpcAgent: ops.newRpcAgent ? (target: string, atPlace: string | undefined) => ops.newRpcAgent!(target, atPlace ?? OTHER) : undefined }),
				},
			);
			if (actionEntries.length > 0) items.push("separator", ...actionEntries);
		}
		if (onAddNode || onManageNodes) {
			items.push("separator");
			if (onAddNode) items.push({ id: "add-node", label: "Add node…", icon: "node", run: onAddNode });
			if (onManageNodes) items.push({ id: "manage-nodes", label: "Manage nodes…", icon: "settings", run: onManageNodes });
		}
		openMenu(menuBelow(button), items, "Sidebar", { "data-add-menu": "", "data-rail-options-menu": "" });
	};

	const checkoutNodes = nodes.filter((view) => connected(view.info.id) && canCheckouts(view.info.id));

	const onAddProjectClick = (button: HTMLElement) => {
		if (!ops || checkoutNodes.length === 0) return;
		if (checkoutNodes.length === 1 && !ops.cloneCheckout) return ops.addCheckout(checkoutNodes[0]!.info.id);
		const mapNodes = (prefix: string, icon: "folder" | "branch", run: (id: string) => void): MenuEntry[] =>
			checkoutNodes.map((v) => ({ id: `${prefix}:${v.info.id}`, label: v.info.name, icon, run: () => run(v.info.id) }));
		const items: MenuEntry[] =
			checkoutNodes.length === 1
				? [
						{ id: `add-checkout:${checkoutNodes[0]!.info.id}`, label: "Add Existing Repository…", icon: "folder", run: () => ops.addCheckout(checkoutNodes[0]!.info.id) },
						{ id: `clone-checkout:${checkoutNodes[0]!.info.id}`, label: "Clone or Create Repository…", icon: "branch", run: () => ops.cloneCheckout!(checkoutNodes[0]!.info.id) },
					]
				: [
						{ kind: "header", label: "Add Existing Repository" },
						...mapNodes("add-checkout", "folder", (id) => ops.addCheckout(id)),
						...(ops.cloneCheckout
							? ["separator" as const, { kind: "header" as const, label: "Clone or Create Repository" }, ...mapNodes("clone-checkout", "branch", (id) => ops.cloneCheckout!(id))]
							: []),
					];
		openMenu(menuBelow(button), items, "Add Project", { "data-add-project-menu": "" });
	};

	const commitRename = (row: string, name: string | null) => {
		setRenaming(undefined);
		if (!ops) return;
		if (agents.has(row)) return ops.renameAgent(row, name);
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

	const focusedRow = () => (document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>("[data-sidebar-row]") : null);
	const railActions = useRef({ rename: (): boolean | void => false, remove: (): boolean | void => false });
	railActions.current = {
		rename: () => {
			const row = focusedRow();
			const id = row?.dataset.sidebarRow;
			if (!row || !id || !ops) return false;
			if (row.hasAttribute("data-agent-row")) {
				const node = agents.get(id)?.node.info.id;
				if (!node || !can(node, "term.rename") || !connected(node)) return false;
				return setRenaming(id);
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
				const info = railNodeOf(parsed.node)?.places.get(parsed.rest);
				if (!info?.worktree.linked) return false;
				ops.removeWorktree(parsed.node, info.checkout.checkout, info.worktree);
			}
		},
	};
	useEffect(() => {
		const commands = props.commands?.current;
		if (!commands) return;
		const rename = () => railActions.current.rename();
		const remove = () => railActions.current.remove();
		commands["rail.rename"] = rename;
		commands["rail.remove"] = remove;
		return () => {
			if (commands["rail.rename"] === rename) delete commands["rail.rename"];
			if (commands["rail.remove"] === remove) delete commands["rail.remove"];
		};
	}, [props.commands]);

	const onSidebarBackgroundMenu = (at: MenuAt) => {
		const viewFoldPrefix = VIEW_FOLD_PREFIX[prefs.view];
		const expandAll = () => {
			if (prefs.view === "recents") return setPrefs({ collapsed: [] });
			setPrefs({ folded: [] });
			if (ops) for (const v of nodes) for (const p of railNodeOf(v.info.id)?.projects ?? []) if (p.serverKey && p.collapsed) ops.setCollapsed(p, false);
		};
		const collapseAll = () => {
			if (prefs.view === "recents") return setPrefs({ collapsed: [...SECTIONS] });
			const nextFolded = new Set(prefs.folded);
			if (prefs.view === "workspace") {
				for (const ws of workspaces ?? []) nextFolded.add(`ws:${ws.id}`);
				nextFolded.add("ws:ungrouped");
			} else if (prefs.view === "machine") {
				for (const view of nodes) nextFolded.add(`machine:${view.info.id}`);
			} else if (prefs.view === "directory") {
				for (const agent of agents.values()) {
					const raw = agent.agent ? sanitize(agent.agent.cwd) : sanitize(agent.terminal?.cwd ?? "");
					nextFolded.add(`dir:${agent.node.info.id}\n${raw.replace(/\/+$/, "") || "/"}`);
				}
			} else if (prefs.view === "project") {
				for (const group of groupAgentsByProject(nodes, [...agents.values()], railNodeOf, new Map())) {
					if (group.singleNodeProject) {
						const { nodeId, project } = group.singleNodeProject;
						if (project.serverKey && ops) {
							if (!project.collapsed) ops.setCollapsed(project, true);
						} else nextFolded.add(`${nodeId}\n${project.id}`);
					} else nextFolded.add(`proj:${group.projectKey}`);
				}
				for (const view of nodes) nextFolded.add(`${view.info.id}\n${OTHER}`);
			}
			setPrefs({ folded: [...nextFolded] });
		};
		const hasServerCollapsed = prefs.view === "project" && nodes.some((v) => railNodeOf(v.info.id)?.projects.some((p) => p.serverKey && p.collapsed));
		const hasFoldedGroups =
			prefs.view === "recents"
				? prefs.collapsed.length > 0
				: hasServerCollapsed || (viewFoldPrefix ? prefs.folded.some((k) => k.startsWith(viewFoldPrefix) || (prefs.view === "project" && k.includes("\n"))) : prefs.folded.length > 0);
		openMenu(
			at,
			sidebarBackgroundMenu(
				{
					groupBy: prefs.view, groupByOptions: AGENT_GROUP_BY_OPTIONS,
					canNewThread: Boolean(onNewThread && canNewThread !== false),
					checkoutNodes: checkoutNodes.map((v) => ({ id: v.info.id, name: v.info.name })),
					hasFoldedGroups, canCollapseAll: nodes.length > 0 || agents.size > 0,
				},
				{
					...opt({
						newThread: onNewThread, addNode: onAddNode, createWorkspace: onCreateWorkspace,
						addCheckout: ops ? (nodeId: string) => ops.addCheckout(nodeId) : undefined,
						cloneCheckout: ops?.cloneCheckout ? (nodeId: string) => ops.cloneCheckout!(nodeId) : undefined,
					}),
					setGroupBy: (next) => {
						if (isAgentGroupBy(next)) setPrefs({ view: next });
					},
					expandAll, collapseAll,
				},
			),
			"Agents sidebar",
			{ "data-sidebar-bg-menu": "" },
		);
	};

	const order = useMemo(() => new Map(flatLayout(inbox.layout).map((key, index) => [key, index])), [inbox.layout]);
	const allAgents = useMemo(() => [...agents.values()], [agents]);
	const viewProps: ViewProps = {
		...props, prefs, setPrefs, order, allAgents, onRowMenu, onProjectMenu, onCanonicalProjectMenu, onCheckoutMenu,
		onWorktreeMenu, onOtherMenu, onNodeMenu, onWorkspaceMenu, onUngroupedWorkspaceMenu, onDirectoryMenu,
		onSchedulePrefetch: schedulePrefetch, onCancelPrefetch: cancelPrefetch, isCollapsed, toggleProject, fold,
		commitRename, renaming, setRenaming, filter: filter.trim(), onlyNeeds,
	};
	const filterShortcut = actionShortcut("rail.filter");
	const newThreadShortcut = actionShortcut("agent.new");
	const needsCount = inbox.layout.needs.length + inbox.layout.failed.length;
	const liveFleetCount = props.activeFleetCount ?? inbox.layout.working.length;
	const canAddProject = Boolean(ops && checkoutNodes.length > 0);
	const quickAddLabel =
		prefs.view === "workspace" && onCreateWorkspace ? "New Workspace" :
		prefs.view === "machine" && onAddNode ? "Add Machine" :
		onNewThread ? "New thread" : "New…";
	const onQuickAddClick = (button: HTMLElement) => {
		if (prefs.view === "workspace" && onCreateWorkspace) return onCreateWorkspace();
		if (prefs.view === "machine" && onAddNode) return onAddNode();
		if (onNewThread && canNewThread !== false) return onNewThread();
		onOptionsMenu(button);
	};

	return (
		<>
			<SidebarHeader
				{...opt({ darwinDesktop: props.darwinDesktop, onCollapse: props.onCollapse })}
				left={props.header ?? <span className="truncate text-[14px] font-semibold tracking-[-0.015em] text-ink" data-sidebar-heading="">Agents</span>}
				right={
					<button
						type="button" className="flex size-7 shrink-0 items-center justify-center rounded-[4px] ws-ghost"
						aria-label="Sidebar options" aria-haspopup="menu" aria-expanded={rowMenu.openFor === "Sidebar"}
						data-rail-view={prefs.view} data-rail-add="" data-rail-menu="" {...tip("Grouping & actions")}
						onClick={(e) => (rowMenu.openFor === "Sidebar" ? rowMenu.close() : onOptionsMenu(e.currentTarget))}
					>
						<Ellipsis size={15} {...RAIL_ICON} className="shrink-0" />
					</button>
				}
			/>

			<SidebarSearch
				inputRef={filterField} open={filterOpen} value={filter} onChange={setFilter} onOpen={openFilter} onClose={() => setFilterOpen(false)}
				onArrowDown={() => list.current?.querySelector<HTMLElement>("[data-sidebar-row]")?.focus()}
				placeholder={filterShortcut ? "Search threads, projects, machines…" : "Search…"}
				ariaLabel="Filter threads" tooltip="Search threads, projects & machines" tooltipAction="rail.filter"
				{...opt({ shortcut: filterShortcut })} toggleAttrs={{ "data-rail-filter-toggle": "" }} inputAttrs={{ "data-rail-filter": "", "data-agent-filter": "" }}
			/>

			{(onNewThread || onOpenActiveFleet) && (
				<div className="shrink-0 space-y-0.5 px-2 pb-2">
					{onNewThread && (
						<button type="button" disabled={canNewThread === false} onClick={onNewThread} {...tip("New thread", "agent.new")} data-new-rpc-agent="" className={cx(QUICK_NAV_BTN, "text-ink disabled:opacity-45")}>
							<SquarePen size={14} {...RAIL_ICON} className="shrink-0 text-muted transition-colors duration-[140ms] group-hover:text-ink" />
							<span className="min-w-0 flex-1 truncate">New thread</span>
							{newThreadShortcut && <span className="shrink-0 font-mono text-[11px] text-subtle">{newThreadShortcut}</span>}
						</button>
					)}
					{onOpenActiveFleet && (
						<button type="button" onClick={onOpenActiveFleet} {...tip("Open live agent overview")} data-open-active-fleet="" className={cx(QUICK_NAV_BTN, "text-muted hover:text-ink")}>
							<LayoutGrid size={14} {...RAIL_ICON} className="shrink-0 text-muted transition-colors duration-[140ms] group-hover:text-ink" />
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

			<div className="flex shrink-0 items-center gap-1 border-t border-[var(--ws-line,var(--color-line))] px-2 pt-2 pb-1.5" data-group-by-bar="">
				<DropdownMenu modal={false}>
					<DropdownMenuTrigger
						type="button" aria-label={`Group agents by ${groupByLabel(prefs.view)}`} data-group-by-trigger="" data-group-by-current={prefs.view}
						className="inline-flex h-[26px] min-w-0 items-center gap-1 rounded-[4px] px-1.5 text-[12px] font-medium text-muted transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
					>
						<span className="truncate">{SECTION_HEADING_LABELS[prefs.view]}</span>
						<ChevronDown size={12} {...RAIL_ICON} className="shrink-0 opacity-65" />
					</DropdownMenuTrigger>
					<DropdownMenuContent side="bottom" align="start" sideOffset={4} className="min-w-[164px]" data-group-by-menu="">
						{AGENT_GROUP_BY_OPTIONS.map((option) => (
							<DropdownMenuItem key={option.id} data-group-by-option={option.id} onClick={() => setPrefs({ view: option.id })}>
								<DropdownMenuIcon>{prefs.view === option.id ? <Icon name="check" size={12} /> : null}</DropdownMenuIcon>
								<span className={cx(prefs.view === option.id && "font-medium text-ink")}>{option.label}</span>
							</DropdownMenuItem>
						))}
					</DropdownMenuContent>
				</DropdownMenu>

				<div className="ml-auto flex shrink-0 items-center gap-0.5">
					<ToolbarButton
						label={onlyNeeds ? "Show all threads" : "Filter needs attention"}
						tipText={onlyNeeds ? "Showing threads needing attention (click to show all)" : needsCount > 0 ? `Needs attention (${needsCount})` : "Filter threads needing attention"}
						onClick={() => setOnlyNeeds((prev) => !prev)} className="relative"
						attrs={{ "aria-pressed": onlyNeeds, "data-active": onlyNeeds ? "true" : undefined, "data-rail-needs-filter": "" }}
					>
						<Bell size={14} {...RAIL_ICON} className="shrink-0" />
						{needsCount > 0 && <span className="pointer-events-none absolute top-1 right-1 size-[5.5px] rounded-full bg-yellow-glyph" aria-hidden="true" />}
					</ToolbarButton>
					{ops && (
						<ToolbarButton
							label="Add project" tipText={canAddProject ? "Add project / repository…" : "Connect a machine to add a repository"}
							disabled={!canAddProject} onClick={(e) => onAddProjectClick(e.currentTarget)} className="disabled:opacity-35" attrs={{ "data-rail-add-project": "" }}
						>
							<FolderPlus size={14} {...RAIL_ICON} className="shrink-0" />
						</ToolbarButton>
					)}
					{onAddNode && (
						<ToolbarButton label="Add machine" tipText="Add machine / node…" onClick={onAddNode} attrs={{ "data-rail-add-machine": "" }}>
							<Monitor size={14} {...RAIL_ICON} className="shrink-0" />
						</ToolbarButton>
					)}
					<ToolbarButton
						label={quickAddLabel} tipText={quickAddLabel} onClick={(e) => onQuickAddClick(e.currentTarget)}
						attrs={{ "data-rail-quick-add": "", ...(prefs.view === "workspace" && onCreateWorkspace ? { "data-new-workspace": "" } : {}) }}
					>
						<Plus size={13.5} {...RAIL_ICON} className="shrink-0" />
					</ToolbarButton>
				</div>
			</div>

			<div
				ref={list} className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-2 pt-0.5 pb-3" data-rail-list={prefs.view}
				onPointerEnter={() => props.onHover(true)} onPointerLeave={() => props.onHover(false)}
				onContextMenu={(event) => {
					event.preventDefault();
					onSidebarBackgroundMenu(menuAtPointer(event));
				}}
			>
				{prefs.view !== "recents" && <PinnedNeedsYou {...viewProps} />}
				{prefs.view === "workspace" ? <WorkspaceGroupView {...viewProps} />
					: prefs.view === "machine" ? <MachineGroupView {...viewProps} />
					: prefs.view === "directory" ? <DirectoryGroupView {...viewProps} />
					: prefs.view === "recents" ? <StatusView {...viewProps} />
					: <ProjectGroupView {...viewProps} />}
			</div>
			{rowMenu.menu}
		</>
	);
}

type MenuAt = { anchor: MenuAnchor };

type ViewProps = AgentRailProps & {
	prefs: RailPrefs;
	setPrefs: (change: Partial<RailPrefs>) => void;
	order: ReadonlyMap<string, number>;
	allAgents: readonly RailAgent[];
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
	fold: (key: string) => void;
	commitRename: (row: string, name: string | null) => void;
	renaming: Renaming;
	setRenaming: (row: Renaming) => void;
	filter: string;
	onlyNeeds: boolean;
};

const isFoldOpen = (props: ViewProps, key: string) => Boolean(props.filter) || !props.prefs.folded.includes(key);
const filterAgents = (props: ViewProps) => props.allAgents.filter((agent) => shownByFilter(props, agent));

function ToolbarButton({
	label, tipText, disabled, onClick, className, attrs, children,
}: {
	label: string; tipText: string; disabled?: boolean | undefined; onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
	className?: string | undefined; attrs?: Record<string, string | boolean | undefined>; children: ReactNode;
}) {
	return (
		<button type="button" aria-label={label} disabled={disabled} onClick={onClick} {...tip(tipText)} className={cx("flex size-[26px] items-center justify-center rounded-[4px] ws-ghost", className)} {...attrs}>
			{children}
		</button>
	);
}

function Chevron({ open }: { open: boolean }) {
	return <ChevronRight size={12} {...RAIL_ICON} className={cx("shrink-0 text-subtle transition-transform duration-[140ms] motion-reduce:transition-none", open && "rotate-90")} />;
}

function BranchTag({ branch, attr }: { branch: string; attr?: string | undefined }) {
	return (
		<span className="inline-flex items-center gap-1 font-mono text-muted" {...(attr ? { [attr]: "" } : {})}>
			<GitBranch size={11} {...RAIL_ICON} className="shrink-0" />
			<span>{sanitize(branch)}</span>
		</span>
	);
}

interface GroupCardProps {
	label: string; open: boolean; row: string; parent?: string | undefined;
	icon: ReactNode; title: ReactNode; titleClassName?: string | undefined; titleAttrs?: Record<string, string>;
	tipText?: string | undefined; onToggle: () => void; onMenu?: ((at: MenuAt) => void) | undefined;
	headerOverride?: ReactNode; headerExtra?: ReactNode; right?: ReactNode; restRight?: ReactNode; hoverActions?: ReactNode;
	properties?: ReactNode; propertiesAttrs?: Record<string, string>; propertiesClassName?: string | undefined;
	sectionClassName?: string | undefined; sectionAttrs?: Record<string, string | undefined>;
	buttonAttrs?: Record<string, string | undefined>; buttonClassName?: string | undefined; children?: ReactNode;
}

function GroupCard({
	label, open, row, parent, icon, title, titleClassName = CARD_TITLE, titleAttrs, tipText, onToggle, onMenu,
	headerOverride, headerExtra, right, restRight, hoverActions, properties, propertiesAttrs, propertiesClassName,
	sectionClassName, sectionAttrs, buttonAttrs, buttonClassName, children,
}: GroupCardProps) {
	return (
		<section aria-label={label} className={cx("overflow-hidden ws-card", sectionClassName)} {...sectionAttrs} {...(onMenu ? contextMenuOnly(onMenu) : {})}>
			<div className="group relative px-1.5 py-1">
				<div className="flex items-center gap-1.5">
					{headerOverride ?? (
						<button
							type="button" aria-expanded={open} className={cx(CARD_HEADING_BTN, buttonClassName)}
							{...(tipText ? tip(tipText) : {})} onClick={onToggle} {...(onMenu ? menuEvents(onMenu) : {})}
							data-sidebar-row={row} data-sidebar-parent={parent} {...buttonAttrs}
						>
							<Chevron open={open} />
							{icon}
							<span className={titleClassName} {...titleAttrs}>{title}</span>
							{headerExtra}
						</button>
					)}
					{(right || restRight || hoverActions) && (
						<div className="flex shrink-0 items-center gap-0.5">
							{right}
							{restRight && <span className={cx(hoverActions && HOVER_HIDE)}>{restRight}</span>}
							{hoverActions && <span className={cx("shrink-0", HOVER_ACTIONS_CLASS)}>{hoverActions}</span>}
						</div>
					)}
				</div>
				{properties && <div className={cx(PROP_STRIP, propertiesClassName)} {...propertiesAttrs}>{properties}</div>}
			</div>
			{open && children}
		</section>
	);
}

function RailEmptyNotice({ filter, empty, showNoThreads = false }: { filter: string; empty: boolean; showNoThreads?: boolean }) {
	if (!empty) return null;
	if (filter) return <p className="px-2 py-2 text-[12px] text-subtle" role="status" data-no-matches="">No threads match “{filter}”</p>;
	return showNoThreads ? <p className="px-2 py-2 text-[12px] text-subtle" data-empty-threads="">No threads yet</p> : null;
}

function AgentRowList({
	viewProps, agents, parent, indent = "flat", ariaLabel, className = "space-y-0.5 p-1", showNodeBadge, secondaryTagOf,
}: {
	viewProps: ViewProps; agents: readonly RailAgent[]; parent: string; indent?: RowIndent; ariaLabel?: string | undefined;
	className?: string; showNodeBadge?: boolean | undefined; secondaryTagOf?: ((agent: RailAgent) => string | undefined) | undefined;
}) {
	return (
		<ul className={className} aria-label={ariaLabel}>
			{agents.map((agent) => {
				const placement = viewProps.inbox.placements.get(agent.key);
				return placement ? (
					<AgentRow key={agent.key} {...viewProps} agent={agent} placement={placement} parent={parent} indent={indent} showNodeBadge={showNodeBadge} secondaryTag={secondaryTagOf?.(agent)} />
				) : null;
			})}
		</ul>
	);
}

function CardMoreButton({ label, rowKey, onClick, attrs = { "data-card-more": "" } }: { label: string; rowKey: string; onClick: (button: HTMLElement) => void; attrs?: Record<string, string> }) {
	return (
		<RailActionButton label={label} rowKey={rowKey} onClick={onClick} hasPopup attrs={attrs}>
			<Ellipsis size={13} {...RAIL_ICON} className="shrink-0" />
		</RailActionButton>
	);
}

function NewThreadButton({ label, rowKey, onClick, attrs }: { label: string; rowKey: string; onClick: () => void; attrs: Record<string, string> }) {
	return (
		<RailActionButton label={label} rowKey={rowKey} onClick={onClick} attrs={attrs}>
			<Plus size={13} {...RAIL_ICON} className="shrink-0" />
		</RailActionButton>
	);
}

function countRunning(list: readonly RailAgent[], inbox: Inbox): number {
	let count = 0;
	for (const item of list) if (inbox.placements.get(item.key)?.section === "working") count += 1;
	return count;
}

function formatNodeDuration(view: NodeView, state: NodeLinkState, now: number): string | undefined {
	if (state === "online" && typeof view.info.connectedAt === "number" && Number.isFinite(view.info.connectedAt)) {
		return Math.max(0, now - view.info.connectedAt) < 60_000 ? "just connected" : `up ${shortAgo(view.info.connectedAt, now)}`;
	}
	if (state !== "online" && typeof view.info.lastSeenAt === "number" && Number.isFinite(view.info.lastSeenAt)) {
		const ago = shortAgo(view.info.lastSeenAt, now);
		return ago === "now" ? "seen just now" : `seen ${ago} ago`;
	}
	return undefined;
}

function compactProjectTag(agent: RailAgent): string | undefined {
	const name = agent.agent?.projectName?.trim();
	return name ? sanitize(name) : agent.where?.split(" · ").map((s) => s.trim()).filter(Boolean).at(-1);
}

function RunningCountPill({ count }: { count: number }) {
	if (count <= 0) return null;
	return (
		<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-blue-soft px-1.5 py-0.5 text-[11px] font-medium text-blue tnum" data-running-count={count}>
			<span className="size-1.5 rounded-full bg-blue-glyph" aria-hidden="true" />
			{count}
		</span>
	);
}

function shownByFilter(props: ViewProps, agent: RailAgent | undefined): boolean {
	if (!agent) return false;
	if (props.onlyNeeds) {
		const section = props.inbox.placements.get(agent.key)?.section;
		if (section !== "needs" && section !== "failed") return false;
	}
	return !props.filter || agentMatches(agent, props.filter);
}

function StatusView(props: ViewProps) {
	const { inbox, prefs, setPrefs, filter } = props;
	const matching = SECTIONS.reduce((count, section) => count + inbox.layout[section].filter((key) => shownByFilter(props, props.agents.get(key))).length, 0);
	return (
		<>
			<NodeStrip {...props} />
			<RailEmptyNotice filter={filter} empty={matching === 0} showNoThreads />
			{SECTIONS.map((section) => {
				const sectionAgents = inbox.layout[section].map((key) => props.agents.get(key)).filter((a): a is RailAgent => shownByFilter(props, a));
				if (sectionAgents.length === 0) return null;
				const open = Boolean(filter) || !prefs.collapsed.includes(section);
				const id = `section:${section}`;
				const isNeeds = section === "needs";
				return (
					<section key={section} aria-label={SECTION_LABELS[section]} data-rail-section={section} className={cx("overflow-hidden", isNeeds ? "rounded-[4px] border border-yellow-glyph/25 bg-yellow-soft" : "ws-card")}>
						<button
							type="button" aria-expanded={open} onClick={() => setPrefs({ collapsed: toggled(prefs.collapsed, section) })}
							data-sidebar-row={id} data-section-toggle={section}
							className={cx("flex h-7 w-full items-center gap-1.5 px-2 text-left text-[11px] font-medium text-subtle transition-colors duration-[120ms] hover:text-ink", open && isNeeds && "border-b border-yellow-glyph/15")}
						>
							<Chevron open={open} />
							<span className={cx("flex-1 truncate", isNeeds ? "font-semibold text-yellow" : "text-muted")}>{SECTION_LABELS[section]}</span>
							<span className={cx("shrink-0 font-normal tnum", isNeeds ? "text-yellow" : "text-subtle")}>{sectionAgents.length}</span>
						</button>
						{open && <AgentRowList viewProps={props} agents={sectionAgents} parent={id} />}
					</section>
				);
			})}
		</>
	);
}

function NodeStrip({ nodes, currentNode, onNode, onNodeMenu, onlyAttention = false }: ViewProps & { onlyAttention?: boolean }) {
	const visible = onlyAttention ? nodes.some((v) => nodeLinkState(v) !== "online") : shouldShowNodes(nodes);
	if (!visible) return null;
	return (
		<nav className="flex flex-wrap gap-1 pb-0.5" aria-label="Nodes" data-node-strip="">
			{nodes.map((view) => {
				const state = nodeLinkState(view);
				const current = view.info.id === currentNode;
				const showText = state !== "online" && state !== "offline";
				return (
					<button
						key={view.info.id} type="button" aria-current={current ? "page" : undefined} data-active={current ? "true" : undefined}
						className="flex h-6 max-w-full items-center gap-1.5 rounded-[4px] border border-[var(--ws-line,var(--color-line))] px-2 text-[11px] ws-nav-row"
						{...tip(`${view.info.name}: ${NODE_STATE_LABELS[state]}${view.info.host ? ` (${view.info.host})` : ""}`)}
						onClick={() => onNode(view.info.id)} {...menuEvents((at) => onNodeMenu(view.info.id, at, false))}
						data-node={view.info.id} data-node-state={state}
					>
						<NodeGlyph state={state} labelled={showText} />
						<span className="truncate">{view.info.name}</span>
						{showText && <span className="shrink-0 text-subtle">{NODE_STATE_LABELS[state]}</span>}
					</button>
				);
			})}
		</nav>
	);
}

function PinnedNeedsYou(props: ViewProps) {
	const { inbox, agents, selected, onAgent, onRowMenu, nodes } = props;
	const keys = inbox.layout.needs.filter((key) => shownByFilter(props, agents.get(key)));
	if (keys.length === 0) return null;
	const multiNode = nodes.length > 1;
	return (
		<section aria-label="Needs you" data-pinned-needs-you="" className="rounded-[4px] border border-yellow-glyph/25 bg-yellow-soft p-1">
			<div className="flex items-center justify-between gap-2 px-2 pt-0.5 pb-1">
				<span className="text-[11px] font-semibold tracking-tight text-yellow">Needs you</span>
				<span className="rounded-full bg-yellow-soft px-1.5 py-0.2 text-[11px] font-semibold text-yellow tnum">{keys.length}</span>
			</div>
			<ul className="space-y-0.5">
				{keys.map((key) => {
					const agent = agents.get(key);
					const placement = inbox.placements.get(key);
					if (!agent || !placement) return null;
					const target = railItemTarget(agent);
					const current = key === selected;
					const attention = attentionText(target, placement, inbox.now) ?? NEED_LABELS[needKind(target)];
					const tag = multiNode ? agent.node.info.name : compactProjectTag(agent);
					return (
						<li key={key} className="ws-row group relative">
							<button
								type="button" aria-current={current ? "true" : undefined} data-active={current ? "true" : undefined}
								className={cx("flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left ws-nav-row", current && "bg-[var(--ws-pill,var(--color-raised))] shadow-[var(--ws-pill-shadow)]")}
								{...tip([attention, agent.where, agent.node.info.name].filter(Boolean).join(" · "))}
								onClick={() => onAgent(key)} {...menuEvents((at) => onRowMenu(key, at))}
								data-sidebar-row={`needs:${key}`} data-pinned-needs-row={railItemId(agent)}
							>
								<ThreadGlyph mark={sectionMark(placement.section, target, placement.stale)} />
								<span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{railItemLabel(agent)}</span>
								{tag && <span className={ROW_TAG_PILL}>{tag}</span>}
								<span className="shrink-0 text-[11px] text-yellow tnum"><StatusSlot placement={placement} now={inbox.now} /></span>
							</button>
						</li>
					);
				})}
			</ul>
		</section>
	);
}

function WorkspaceGroupView(props: ViewProps) {
	const { nodes, order, inbox, fold, filter, workspaces = [], agentWorkspaceOverrides, onCreateWorkspace, onOpenWorkspaceChatroom, onWorkspaceMenu } = props;
	const matchingAgents = filterAgents(props);
	const { groups, ungrouped } = useMemo(() => groupAgentsByWorkspace(matchingAgents, workspaces, order, agentWorkspaceOverrides), [matchingAgents, workspaces, order, agentWorkspaceOverrides]);
	const lower = filter.toLowerCase();
	const visibleGroups = filter
		? groups.filter((g) => g.agents.length > 0 || g.workspace.name.toLowerCase().includes(lower) || g.workspace.roomName.toLowerCase().includes(lower))
		: groups;
	const multiNode = nodes.length > 1;
	const ungroupedOpen = isFoldOpen(props, "ws:ungrouped");
	const secondaryTagOf = !multiNode ? compactProjectTag : undefined;

	return (
		<>
			<NodeStrip {...props} onlyAttention />
			<RailEmptyNotice filter={filter} empty={visibleGroups.length === 0 && ungrouped.length === 0} />
			{!filter && workspaces.length === 0 && (
				<div className="rounded-[4px] border border-[var(--ws-line,var(--color-line))] p-3 text-[12px] text-subtle" data-no-workspaces="">
					<p className="mb-1.5 leading-relaxed">Organize coding agents across repositories into Workspaces with dedicated chatrooms.</p>
					{onCreateWorkspace && (
						<button type="button" onClick={onCreateWorkspace} data-empty-create-workspace="" className="font-medium text-accent hover:underline">Create Workspace…</button>
					)}
				</div>
			)}
			{visibleGroups.map(({ workspace, agents: members, activeMemberCount }) => {
				const foldKey = `ws:${workspace.id}`;
				const open = isFoldOpen(props, foldKey);
				const row = `workspace:${workspace.id}`;
				const running = countRunning(members, inbox);
				const distinctRepos = new Set(members.map((m) => m.agent?.projectKey || m.agent?.projectRoot || m.place).filter(Boolean)).size;
				const unreadDot = workspace.unreadCount > 0 && (
					<span className="size-[6px] shrink-0 rounded-full bg-accent" aria-label={`${workspace.unreadCount} unread in ${workspace.roomName}`} data-workspace-unread="" />
				);
				return (
					<GroupCard
						key={workspace.id} label={workspace.name} open={open} row={row}
						icon={<Layers size={13} {...RAIL_ICON} className="shrink-0 text-subtle" />}
						title={workspace.name} titleAttrs={{ "data-workspace-name": "" }} tipText={`${workspace.name} (${workspace.roomName})`}
						onToggle={() => fold(foldKey)} onMenu={(at) => onWorkspaceMenu(workspace, at)}
						sectionAttrs={{ "data-workspace-group": workspace.id, "data-workspace-slug": workspace.slug }}
						buttonAttrs={{ "data-workspace-heading": workspace.id }}
						right={
							<>
								{onOpenWorkspaceChatroom ? (
									<button
										type="button" tabIndex={-1} aria-label={`Open ${workspace.name} chatroom`}
										data-workspace-open-chatroom={workspace.id} data-sidebar-action-for={row} {...tip(`Open ${workspace.roomName}`)}
										onClick={(e) => {
											e.stopPropagation();
											onOpenWorkspaceChatroom(workspace);
										}}
										className="inline-flex h-[22px] max-w-[104px] items-center gap-1 rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 font-mono text-[11px] text-muted transition-colors duration-[140ms] hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink"
									>
										<MessageSquare size={12} {...RAIL_ICON} className="shrink-0" />
										<span className="truncate">{workspace.roomName}</span>
										{unreadDot}
									</button>
								) : unreadDot}
								<span className="opacity-0 transition-opacity duration-[120ms] group-focus-within:opacity-100 group-hover:opacity-100">
									<CardMoreButton label={`${workspace.name} actions`} rowKey={row} onClick={(btn) => onWorkspaceMenu(workspace, menuBelow(btn))} attrs={{ "data-workspace-more": workspace.id }} />
								</span>
							</>
						}
						propertiesClassName="gap-x-2.5 tnum" propertiesAttrs={{ "data-workspace-properties": "" }}
						properties={
							<>
								<span><span data-workspace-count="">{activeMemberCount}</span> {activeMemberCount === 1 ? "agent" : "agents"}</span>
								{distinctRepos > 0 && <span>{distinctRepos} {distinctRepos === 1 ? "repo" : "repos"}</span>}
								{running > 0 && <span className="font-medium text-blue">{running} running</span>}
							</>
						}
					>
						{members.length > 0 ? (
							<AgentRowList viewProps={props} agents={members} parent={row} ariaLabel={`Agents in ${workspace.name}`} showNodeBadge={multiNode} secondaryTagOf={secondaryTagOf} />
						) : (
							<p className="px-3 py-2 text-[12px] text-subtle" data-workspace-empty={workspace.id}>No agents assigned</p>
						)}
					</GroupCard>
				);
			})}
			{ungrouped.length > 0 && (
				<section aria-label="Ungrouped" data-workspace-group="ungrouped" className="overflow-hidden ws-card" {...contextMenuOnly((at) => props.onUngroupedWorkspaceMenu(at))}>
					<button
						type="button" aria-expanded={ungroupedOpen} onClick={() => fold("ws:ungrouped")} {...menuEvents((at) => props.onUngroupedWorkspaceMenu(at))}
						data-sidebar-row="workspace:ungrouped"
						className="flex h-7 w-full items-center gap-1.5 rounded-[4px] px-1.5 text-left text-[12px] transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))]"
					>
						<Chevron open={ungroupedOpen} />
						<span className="min-w-0 flex-1 truncate font-medium text-muted">Ungrouped</span>
						<span className="shrink-0 text-[11px] text-subtle tnum">{ungrouped.length}</span>
					</button>
					{ungroupedOpen && (
						<AgentRowList viewProps={props} agents={ungrouped} parent="workspace:ungrouped" ariaLabel="Ungrouped agents" showNodeBadge={multiNode} secondaryTagOf={secondaryTagOf} />
					)}
				</section>
			)}
		</>
	);
}

function MachineGroupView(props: ViewProps) {
	const { nodes, order, inbox, fold, filter, currentNode, onNode, onNodeMenu, ops, railNodeOf } = props;
	const matchingAgents = filterAgents(props);
	const groups = useMemo(() => groupAgentsByMachine(nodes, matchingAgents, order), [nodes, matchingAgents, order]);
	const visibleGroups = filter ? groups.filter((g) => g.agents.length > 0 || g.node.info.name.toLowerCase().includes(filter.toLowerCase())) : groups;

	return (
		<>
			<RailEmptyNotice filter={filter} empty={visibleGroups.length === 0} />
			{visibleGroups.map(({ node: view, agents: list }) => {
				const nodeId = view.info.id;
				const state = nodeLinkState(view);
				const foldKey = `machine:${nodeId}`;
				const open = isFoldOpen(props, foldKey);
				const row = `node:${nodeId}`;
				const repoCount = railNodeOf(nodeId)?.projects.length ?? view.checkouts?.length;
				const running = countRunning(list, inbox);
				const durationLabel = formatNodeDuration(view, state, inbox.now);
				const welcome = view.link.kind === "ready" ? view.link.welcome : undefined;
				const hasDesktopRtc = (welcome?.capabilities ?? []).includes("rtc");
				const version = welcome?.version ?? view.info.version;
				const online = state === "online";
				return (
					<GroupCard
						key={nodeId} label={view.info.name} open={open} row={row} title={view.info.name}
						icon={<NodeGlyph state={state} labelled={state !== "online"} />}
						tipText={[view.info.name, view.info.host, version ? `v${version}` : undefined, NODE_STATE_LABELS[state]].filter(Boolean).join(" · ")}
						onToggle={() => {
							fold(foldKey);
							onNode(nodeId);
						}}
						onMenu={ops ? (at) => onNodeMenu(nodeId, at, true, foldKey) : undefined}
						sectionClassName={!online ? "opacity-75" : undefined}
						sectionAttrs={{ "data-machine-group": nodeId, "data-node-projects": nodeId, "data-node-state": state }}
						buttonAttrs={{ "aria-current": nodeId === currentNode ? "page" : undefined, "data-node": nodeId, "data-node-state": state }}
						restRight={
							<span
								className={cx("rounded-full px-1.5 py-0.5 text-[11px] font-medium", online ? "bg-green-soft text-green" : state === "error" ? "bg-red-soft text-red" : "bg-[var(--ws-subtle,var(--color-soft))] text-subtle")}
								data-machine-status-pill={state}
							>
								{NODE_STATE_LABELS[state]}
							</span>
						}
						hoverActions={
							ops && (
								<>
									{online && ops.can(nodeId, "checkouts") && (
										<RailActionButton label={`Add repository on ${view.info.name}`} rowKey={row} onClick={() => ops.addCheckout(nodeId)} attrs={{ "data-machine-add-checkout": nodeId }}>
											<FolderPlus size={12} {...RAIL_ICON} className="shrink-0" />
										</RailActionButton>
									)}
									{online && ops.can(nodeId, "agent") && ops.newRpcAgent && (
										<NewThreadButton label={`New thread on ${view.info.name}`} rowKey={row} onClick={() => ops.newRpcAgent!(nodeId, OTHER)} attrs={{ "data-machine-new-thread": nodeId }} />
									)}
									<CardMoreButton label={`${view.info.name} actions`} rowKey={row} onClick={(btn) => onNodeMenu(nodeId, menuBelow(btn), true, foldKey)} />
								</>
							)
						}
						propertiesClassName="mt-1.5 gap-y-1" propertiesAttrs={{ "data-machine-properties": "" }}
						properties={
							<>
								{view.info.host && <span className="max-w-[130px] truncate font-mono text-muted" data-machine-host="">{sanitize(view.info.host)}</span>}
								{repoCount !== undefined && repoCount > 0 && <span className="tnum" data-machine-repos="">{repoCount} {repoCount === 1 ? "repo" : "repos"}</span>}
								{running > 0 && <span className="font-medium text-blue tnum" data-machine-running="">{running} running</span>}
								{durationLabel && <span className="tnum" data-machine-duration="">{durationLabel}</span>}
								{hasDesktopRtc && <span className={PROP_BADGE} data-machine-cap="rtc">Desktop</span>}
								{version && !view.info.host && <span className="font-mono text-[11px] opacity-80">v{sanitize(version)}</span>}
							</>
						}
					>
						{list.length > 0 ? (
							<AgentRowList viewProps={props} agents={list} parent={row} ariaLabel={`Agents on ${view.info.name}`} secondaryTagOf={compactProjectTag} />
						) : (
							<p className="px-3 py-2 text-[12px] text-subtle">No active agents</p>
						)}
					</GroupCard>
				);
			})}
			{props.onAddNode && !filter && (
				<button
					type="button" onClick={props.onAddNode} data-machine-add-cta=""
					className="flex h-[28px] w-full items-center justify-center gap-1.5 rounded-[4px] border border-dashed border-[var(--ws-line-strong,var(--color-line-strong))] px-3 text-[12px] font-medium text-muted transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink"
				>
					<Monitor size={13.5} {...RAIL_ICON} className="shrink-0" />
					<span>Add machine</span>
				</button>
			)}
		</>
	);
}

function DirectoryGroupView(props: ViewProps) {
	const { nodes, order, inbox, fold, filter, homeOf, railNodeOf } = props;
	const matchingAgents = filterAgents(props);
	const groups = useMemo(() => groupAgentsByDirectory(matchingAgents, homeOf, order), [matchingAgents, homeOf, order]);
	const multiNode = nodes.length > 1;

	return (
		<>
			<NodeStrip {...props} onlyAttention />
			<RailEmptyNotice filter={filter} empty={groups.length === 0} showNoThreads />
			{groups.map((group) => {
				const row = `dir:${group.key}`;
				const open = isFoldOpen(props, row);
				const running = countRunning(group.agents, inbox);
				const firstPlace = group.agents[0]?.place;
				const branch = firstPlace && firstPlace !== OTHER ? railNodeOf(group.nodeId)?.places.get(firstPlace)?.worktree.branch : undefined;
				return (
					<GroupCard
						key={group.key} label={group.label} open={open} row={row}
						icon={<Folder size={14} {...RAIL_ICON} className="shrink-0 text-muted" />}
						title={group.label} titleClassName="min-w-0 flex-1 truncate font-mono text-[12px] font-medium text-ink"
						titleAttrs={{ "data-directory-label": "" }} tipText={`${group.cwd} · ${group.nodeName}`}
						onToggle={() => fold(row)} onMenu={(at) => props.onDirectoryMenu(group, at)}
						sectionAttrs={{ "data-directory-group": group.key, "data-directory-cwd": group.cwd }}
						headerExtra={<FoldedSummary list={group.agents} inbox={inbox} open={open} />}
						restRight={open ? (running > 0 ? <RunningCountPill count={running} /> : <span className="text-[11px] text-subtle tnum">{group.agents.length}</span>) : undefined}
						hoverActions={<CardMoreButton label={`${group.label} actions`} rowKey={row} onClick={(btn) => props.onDirectoryMenu(group, menuBelow(btn))} />}
						propertiesAttrs={{ "data-directory-properties": "" }}
						properties={
							(multiNode || branch || running > 0) && (
								<>
									<span>{group.nodeName}</span>
									{branch && <BranchTag branch={branch} />}
								</>
							)
						}
					>
						<AgentRowList viewProps={props} agents={group.agents} parent={row} ariaLabel={`Agents in ${group.label}`} />
					</GroupCard>
				);
			})}
		</>
	);
}

export function NodeGlyph({ state, labelled = false }: { state: NodeLinkState; labelled?: boolean }) {
	const name = labelled ? { "aria-hidden": true } : { role: "img", "aria-label": NODE_STATE_LABELS[state] };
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

function RailActionButton({
	label, rowKey, onClick, action, hasPopup = false, attrs, children,
}: {
	label: string; rowKey: string; onClick: (button: HTMLElement) => void;
	action?: string; hasPopup?: boolean; attrs?: Record<string, string>; children: ReactNode;
}) {
	return (
		<button
			type="button" tabIndex={-1} className="flex size-[22px] items-center justify-center rounded-[5px] ws-ghost"
			aria-label={label} aria-haspopup={hasPopup ? "menu" : undefined} {...tip(label)}
			onClick={(event) => {
				event.stopPropagation();
				onClick(event.currentTarget);
			}}
			data-sidebar-action-for={rowKey} {...(action ? { "data-row-action": action } : {})} {...attrs}
		>
			{children}
		</button>
	);
}

const contextMenuOnly = (open: (at: MenuAt) => void) => ({
	onContextMenu: (event: ReactMouseEvent<HTMLElement>) => {
		event.preventDefault();
		event.stopPropagation();
		open(menuAtPointer(event));
	},
});

const menuEvents = (open: (at: MenuAt) => void) => ({
	...contextMenuOnly(open),
	onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
		if (!isMenuKey(event)) return;
		event.preventDefault();
		event.stopPropagation();
		open(menuBelow(event.currentTarget));
	},
});

const MARK_TIPS: Record<string, string> = {
	detached: "HEAD is detached: no branch is checked out",
	locked: "git worktree lock: git keeps it until unlocked",
	prunable: "Its folder is gone; removing it clears git's record",
};

function WorktreeMarkers({ worktree }: { worktree: RailWorktree }) {
	const marks = [worktree.detached && "detached", worktree.locked && "locked", worktree.prunable && "prunable"].filter((m): m is string => Boolean(m));
	return (
		<>
			{marks.map((mark) => (
				<span key={mark} className="ml-1.5 text-[11px] text-subtle" {...tip(MARK_TIPS[mark])} data-worktree-mark={mark}>{mark}</span>
			))}
		</>
	);
}

function NodeSection({ node, children }: { node: NodeView; children: ReactNode }) {
	return (
		<section aria-label={node.info.name} data-node-projects={node.info.id} data-node-state={nodeLinkState(node)} className="space-y-2">
			{children}
		</section>
	);
}

function ProjectGroupView(props: ViewProps) {
	const { nodes, allAgents, order, currentNode, currentPlace, railNodeOf, homeOf, ops, filter } = props;
	const [more, setMore] = useState<string | undefined>();
	const multiNode = nodes.length > 1;

	const byPlaceByNode = useMemo(() => {
		const map = new Map<string, Map<string, RailAgent[]>>();
		for (const agent of [...allAgents].sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0))) {
			const nodeId = agent.node.info.id;
			let byPlace = map.get(nodeId);
			if (!byPlace) map.set(nodeId, (byPlace = new Map()));
			const list = byPlace.get(agent.place);
			if (list) list.push(agent);
			else byPlace.set(agent.place, [agent]);
		}
		return map;
	}, [allAgents, order]);

	const groups = useMemo(
		() => groupAgentsByProject(nodes, allAgents, railNodeOf, order, opt({ nodeId: currentNode, place: currentPlace })),
		[nodes, allAgents, railNodeOf, order, currentNode, currentPlace],
	);

	const lowerFilter = filter.toLowerCase();
	const visibleGroups = useMemo(
		() =>
			filter
				? groups.filter(
						(g) =>
							g.displayName.toLowerCase().includes(lowerFilter) ||
							g.projectKey.toLowerCase().includes(lowerFilter) ||
							Boolean(g.repository?.toLowerCase().includes(lowerFilter)) ||
							Boolean(g.singleNodeProject && projectMatches(g.singleNodeProject.project, filter)) ||
							Boolean(g.railProjects?.some(({ project }) => projectMatches(project, filter))) ||
							g.agents.some((agent) => shownByFilter(props, agent)),
					)
				: groups,
		[groups, filter, lowerFilter, props],
	);

	const shownSingleNodeIds = useMemo(
		() => new Set(groups.flatMap((g) => (g.singleNodeProject ? [`${g.singleNodeProject.nodeId}\n${g.singleNodeProject.project.id}`] : []))),
		[groups],
	);

	const renderProjectBlock = (nodeId: string, project: RailProject, extra: { displayName?: string; qualifier?: string; projectKey?: string } = {}) => (
		<ProjectBlock
			key={`${nodeId}\n${project.id}`} {...props} {...extra} node={nodeId} home={homeOf(nodeId)} project={project}
			showNodeBadge={multiNode} byPlace={byPlaceByNode.get(nodeId) ?? new Map<string, RailAgent[]>()}
			active={nodeId === currentNode ? currentPlace : undefined}
		/>
	);

	const otherCards = nodes.flatMap((view) => {
		const nodeId = view.info.id;
		const byPlace = byPlaceByNode.get(nodeId) ?? new Map<string, RailAgent[]>();
		const list = (byPlace.get(OTHER) ?? []).filter((agent) => !agent.agent?.projectKey && shownByFilter(props, agent));
		if (list.length === 0) return [];
		return [
			<OtherCard key={`other:${nodeId}`} {...props} node={nodeId} home={homeOf(nodeId)} list={list} byPlace={byPlace} active={nodeId === currentNode ? currentPlace : undefined} showNodeBadge={multiNode} />,
		];
	});

	const soleNode = nodes.length === 1 ? nodes[0] : undefined;
	const projectContent = (
		<>
			<RailEmptyNotice filter={filter} empty={visibleGroups.length + otherCards.length === 0} />
			{visibleGroups.map((group) =>
				group.singleNodeProject ? (
					renderProjectBlock(group.singleNodeProject.nodeId, group.singleNodeProject.project, { displayName: group.displayName, projectKey: group.projectKey, ...opt({ qualifier: group.qualifier }) })
				) : (
					<CanonicalProjectBlock key={group.projectKey} {...props} group={group} byPlaceByNode={byPlaceByNode} showNodeBadge={group.nodeIds.length > 1 || multiNode} />
				),
			)}
			{otherCards}
			{nodes.map((view) => {
				const nodeId = view.info.id;
				const rail = railNodeOf(nodeId);
				const ready = view.link.kind === "ready";
				const rest = filter
					? []
					: (rail?.projects ?? []).filter(
							(p) =>
								!shownSingleNodeIds.has(`${nodeId}\n${p.id}`) &&
								!groups.some((g) => g.agents.some((a) => a.node.info.id === nodeId) && g.repository && g.repository === p.repository),
						);
				const nodeMeta = (
					<>
						{ready && !rail && <p className="px-2 py-1.5 text-[12px] text-subtle" role="status">Listing repositories…</p>}
						{ready && rail && rail.projects.length === 0 && !allAgents.some((a) => a.node.info.id === nodeId) && !filter && ops && (
							<div className="rounded-[4px] border border-[var(--ws-line,var(--color-line))] p-3 text-[12px] text-subtle" data-no-projects={nodeId}>
								{ops.can(nodeId, "checkouts") ? (
									<div className="space-y-1.5">
										<p>No repositories yet.</p>
										<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
											<button type="button" className="font-medium text-accent hover:underline" onClick={() => ops.addCheckout(nodeId)} data-empty-add-checkout="">Add Repository…</button>
											{ops.cloneCheckout && (
												<button type="button" className="text-muted hover:text-ink hover:underline" onClick={() => ops.cloneCheckout!(nodeId)} data-empty-clone-checkout="">Clone or create…</button>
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
									type="button" aria-expanded={more === nodeId} onClick={() => setMore(more === nodeId ? undefined : nodeId)}
									data-sidebar-row={`more:${nodeId}`} data-more-projects=""
									className="flex h-7 w-full items-center gap-1.5 rounded-[4px] px-2 text-left text-[11px] text-subtle ws-nav-row"
								>
									{more === nodeId ? "Fewer projects" : `${rest.length} more ${rest.length === 1 ? "project" : "projects"}`}
								</button>
								{more === nodeId && rest.map((project) => renderProjectBlock(nodeId, project))}
							</div>
						)}
					</>
				);
				return soleNode ? <div key={`node-meta:${nodeId}`} className="space-y-2">{nodeMeta}</div> : <NodeSection key={`node-meta:${nodeId}`} node={view}>{nodeMeta}</NodeSection>;
			})}
		</>
	);

	return (
		<>
			<NodeStrip {...props} />
			{soleNode ? <NodeSection node={soleNode}>{projectContent}</NodeSection> : projectContent}
		</>
	);
}

type ProjectCardProps = Omit<GroupCardProps, "icon" | "title" | "titleAttrs" | "buttonAttrs" | "headerExtra" | "restRight" | "propertiesAttrs"> & {
	isGitRepo: boolean;
	qualifier?: string | undefined;
	list: readonly RailAgent[];
	inbox: Inbox;
	running: number;
	hideRight?: boolean | undefined;
};

function ProjectCard({ isGitRepo, qualifier, list, inbox, running, hideRight, hoverActions, ...card }: ProjectCardProps) {
	return (
		<GroupCard
			{...card} title={card.label} titleAttrs={{ "data-project-name": "" }}
			icon={isGitRepo ? <BookMarked size={14} {...RAIL_ICON} className="shrink-0 text-muted" /> : <Folder size={14} {...RAIL_ICON} className="shrink-0 text-muted" />}
			buttonAttrs={{ "data-project-heading": "" }}
			headerExtra={
				<>
					{qualifier && <span className="shrink-0 truncate text-[11px] text-subtle" data-project-qualifier="">{qualifier}</span>}
					<FoldedSummary list={list} inbox={inbox} open={card.open} />
				</>
			}
			restRight={!hideRight && card.open && running > 0 ? <RunningCountPill count={running} /> : undefined}
			hoverActions={!hideRight ? hoverActions : undefined}
			propertiesAttrs={{ "data-project-properties": "" }}
		/>
	);
}

function CanonicalProjectBlock(
	props: ViewProps & { group: ProjectGroupItem; byPlaceByNode: ReadonlyMap<string, Map<string, RailAgent[]>>; showNodeBadge: boolean },
) {
	const { group, byPlaceByNode, inbox, filter, fold, homeOf, currentNode, currentPlace, showNodeBadge } = props;
	const row = `proj:${group.projectKey}`;
	const open = isFoldOpen(props, row);
	const lowerFilter = filter.toLowerCase();
	const projectHit =
		Boolean(filter) &&
		(group.displayName.toLowerCase().includes(lowerFilter) ||
			group.projectKey.toLowerCase().includes(lowerFilter) ||
			Boolean(group.repository?.toLowerCase().includes(lowerFilter)));
	const list = group.agents.filter((a) => !filter || projectHit || shownByFilter(props, a));
	const matchingWorktreeCards =
		filter && group.railProjects
			? group.railProjects.flatMap(({ nodeId, project }) =>
					project.checkouts.flatMap(({ checkout, worktrees }) =>
						worktrees.length > 1
							? worktrees.filter((wt) => [wt.title, wt.meta ?? ""].some((t) => t.toLowerCase().includes(lowerFilter))).map((worktree) => ({ nodeId, checkout, worktree }))
							: [],
					),
				)
			: [];
	const worktreePlaces = new Set(matchingWorktreeCards.map(({ nodeId, worktree }) => `${nodeId}\n${worktree.place}`));
	const flatAgents = list.filter((agent) => !worktreePlaces.has(`${agent.node.info.id}\n${agent.place}`));
	const firstWorktree = group.railProjects?.[0]?.project.checkouts[0]?.worktrees.find((wt) => wt.isMain) ?? group.railProjects?.[0]?.project.checkouts[0]?.worktrees[0];
	const totalWorktrees = group.railProjects?.reduce((sum, rp) => sum + rp.project.checkouts.reduce((acc, c) => acc + c.worktrees.length, 0), 0) ?? 0;
	const shortRoot = group.projectRoot && group.nodeIds[0] ? homePath(sanitize(group.projectRoot), homeOf(group.nodeIds[0])) : undefined;
	const cleanRepoSlug = group.repository ? sanitize(group.repository).replace(/^https?:\/\//i, "").replace(/\.git$/i, "") : undefined;

	return (
		<ProjectCard
			label={group.displayName} open={open} row={row}
			isGitRepo={group.projectKey.startsWith("repo:") || Boolean(group.repository)}
			qualifier={group.qualifier} list={list} inbox={inbox} running={countRunning(list, inbox)}
			tipText={group.repository ? `${group.displayName} (${group.repository})` : (group.projectRoot ?? group.projectKey)}
			onToggle={() => fold(row)} onMenu={(at) => props.onCanonicalProjectMenu(group, at)}
			sectionAttrs={{ "data-project": group.projectKey, "data-project-key": group.projectKey }}
			hoverActions={<CardMoreButton label={`${group.displayName} actions`} rowKey={row} onClick={(btn) => props.onCanonicalProjectMenu(group, menuBelow(btn))} />}
			properties={
				<>
					{firstWorktree?.branch && <BranchTag branch={firstWorktree.branch} attr="data-project-branch" />}
					{totalWorktrees > 1 && <span className="tnum">{totalWorktrees} worktrees</span>}
					{group.nodeIds.length > 1 ? (
						<span className={cx(PROP_BADGE, "tnum")}>{group.nodeIds.length} machines</span>
					) : shortRoot ? (
						<span className="max-w-[160px] truncate font-mono opacity-80">{shortRoot}</span>
					) : null}
					{group.nodeIds.length > 1 && cleanRepoSlug && <span className="max-w-[150px] truncate font-mono opacity-80">{cleanRepoSlug}</span>}
				</>
			}
		>
			{(flatAgents.length > 0 || matchingWorktreeCards.length > 0) && (
				<div className="space-y-0.5 p-1">
					{flatAgents.length > 0 && (
						<AgentRowList viewProps={props} agents={flatAgents} parent={row} ariaLabel={`Threads in ${group.displayName}`} className="space-y-0.5" showNodeBadge={showNodeBadge} />
					)}
					{matchingWorktreeCards.map(({ nodeId, checkout, worktree }) => (
						<WorktreeCard
							key={`${nodeId}\n${worktree.place}`} {...props} node={nodeId} home={homeOf(nodeId)} checkout={checkout} worktree={worktree}
							byPlace={byPlaceByNode.get(nodeId) ?? new Map<string, RailAgent[]>()} active={nodeId === currentNode ? currentPlace : undefined}
							parent={row} projectHit={false} showNodeBadge={showNodeBadge}
						/>
					))}
				</div>
			)}
		</ProjectCard>
	);
}

type BlockProps = ViewProps & {
	node: string; home: string; byPlace: ReadonlyMap<string, RailAgent[]>; active: string | undefined;
	parent?: string | undefined; projectHit?: boolean | undefined; showNodeBadge?: boolean | undefined;
};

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

function ProjectBlock(props: BlockProps & { project: RailProject; displayName?: string | undefined; qualifier?: string | undefined; projectKey?: string | undefined }) {
	const {
		node, home, nodes, project, displayName, qualifier, projectKey, showNodeBadge, byPlace, inbox, filter, ops,
		renaming, setRenaming, commitRename, isCollapsed, toggleProject, onProjectMenu, parent,
	} = props;
	const row = projectRow(node, project);
	const headingLabel = displayName ?? project.name;
	const open = Boolean(filter) || !isCollapsed(node, project);
	const list = project.checkouts.flatMap(({ worktrees }) => worktrees.flatMap((wt) => byPlace.get(wt.place) ?? []));
	const onlyEntry = !project.showPaths && project.checkouts.length === 1 ? project.checkouts[0] : undefined;
	const only = onlyEntry?.checkout;
	const singleWorktree = onlyEntry && onlyEntry.worktrees.length === 1 ? onlyEntry.worktrees[0] : undefined;
	const primaryWorktree = project.checkouts[0]?.worktrees.find((wt) => wt.isMain) ?? project.checkouts[0]?.worktrees[0];
	const totalWorktrees = project.checkouts.reduce((sum, entry) => sum + entry.worktrees.length, 0);
	const canStartThread = Boolean(ops?.connected(node) && ops.can(node, "agent") && ops.newRpcAgent && primaryWorktree && !primaryWorktree.prunable);
	const editing = renaming === row || renaming === `${row}\ncheckout`;
	const shortPath = only ? homePath(sanitize(only.path), home) : undefined;
	const projectHit = Boolean(filter) && (projectMatches(project, filter) || headingLabel.toLowerCase().includes(filter.toLowerCase()));
	const singleWorktreeAgents = singleWorktree ? (byPlace.get(singleWorktree.place) ?? []).filter((a) => !filter || projectHit || shownByFilter(props, a)) : [];
	const nodeLabel = showNodeBadge ? nodes.find((v) => v.info.id === node)?.info.name : undefined;

	return (
		<ProjectCard
			label={headingLabel} open={open} row={row} parent={parent}
			isGitRepo={project.checkouts.some(({ checkout }) => checkout.kind === "git")}
			qualifier={qualifier} list={list} inbox={inbox} running={countRunning(list, inbox)}
			tipText={project.repository ? `${headingLabel} (${project.repository})` : shortPath}
			onToggle={() => toggleProject(node, project)} onMenu={ops && !editing ? (at) => onProjectMenu(node, project, at) : undefined}
			sectionAttrs={{ "data-project": project.id, ...(projectKey ? { "data-project-key": projectKey } : {}) }} hideRight={editing}
			headerOverride={
				editing && ops ? (
					<div className="flex h-[24px] min-w-0 flex-1 items-center pl-4">
						<InlineRename
							initial={renaming === row && project.serverKey ? project.name : sanitize(only?.name ?? project.name)}
							label={`Rename ${headingLabel}`} onCommit={(next) => commitRename(renaming, next)} onCancel={() => setRenaming(undefined)}
						/>
					</div>
				) : undefined
			}
			hoverActions={
				ops && (
					<>
						{canStartThread && primaryWorktree && (
							<NewThreadButton label={`New thread in ${headingLabel}`} rowKey={row} onClick={() => ops.newRpcAgent!(node, primaryWorktree.place)} attrs={{ "data-project-new-thread": project.id }} />
						)}
						<CardMoreButton label={`${headingLabel} actions`} rowKey={row} onClick={(btn) => onProjectMenu(node, project, menuBelow(btn))} />
					</>
				)
			}
			properties={
				<>
					{primaryWorktree?.branch && <BranchTag branch={primaryWorktree.branch} attr="data-project-branch" />}
					{totalWorktrees > 1 && <span className="tnum" data-project-worktrees="">{totalWorktrees} worktrees</span>}
					{shortPath ? (
						<span className="max-w-[160px] truncate font-mono opacity-80" data-project-path="">{shortPath}</span>
					) : project.checkouts.length > 1 ? (
						<span className="tnum">{project.checkouts.length} checkouts</span>
					) : null}
					{nodeLabel && <span className={PROP_BADGE}>{nodeLabel}</span>}
				</>
			}
		>
			{singleWorktree ? (
				(singleWorktreeAgents.length > 0 || Boolean(onlyEntry?.checkout.truncated)) && (
					<div className="p-1">
						{singleWorktreeAgents.length > 0 && (
							<AgentRowList viewProps={props} agents={singleWorktreeAgents} parent={row} ariaLabel={`Threads in ${headingLabel}`} className="space-y-0.5" showNodeBadge={showNodeBadge} />
						)}
						{onlyEntry?.checkout.truncated && <p className="px-2 py-1 text-[11px] text-subtle">More worktrees than the node lists</p>}
					</div>
				)
			) : (
				<div className="space-y-0.5 p-1">
					{project.checkouts.map(({ checkout, worktrees }) => (
						<CheckoutBlock key={checkout.id} {...props} checkout={checkout} worktrees={worktrees} showPath={project.showPaths} parent={row} projectHit={projectHit} />
					))}
				</div>
			)}
		</ProjectCard>
	);
}

function CheckoutBlock(props: BlockProps & { checkout: Checkout; worktrees: readonly RailWorktree[]; showPath: boolean }) {
	const { node, home, checkout, worktrees, showPath, ops, renaming, setRenaming, commitRename, onCheckoutMenu, onPlace, parent } = props;
	const row = checkoutRow(node, checkout);
	const path = homePath(sanitize(checkout.path), home);
	const main = worktrees.find((wt) => wt.isMain) ?? worktrees[0];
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
							type="button" className={cx("flex h-6 w-full items-center gap-1.5 rounded-[6px] px-2 text-left text-[12px] text-subtle ws-nav-row", ops && "group-hover:pr-8 group-focus-within:pr-8")}
							{...tip(checkout.path)} onClick={() => main && onPlace(node, main.place)}
							onDoubleClick={() => ops?.connected(node) && ops.can(node, "checkouts") && setRenaming(row)}
							{...(ops ? menuEvents((at) => onCheckoutMenu(node, checkout, at)) : {})}
							data-sidebar-row={row} data-sidebar-parent={parent} data-checkout-row=""
						>
							<Icon name="folder" size={11} className="shrink-0 text-subtle" />
							<span className="min-w-0 flex-1 truncate font-mono text-[11px]" data-checkout-path="">{path}</span>
							{checkout.named && <span className="shrink-0 truncate text-[11px]">{sanitize(checkout.name)}</span>}
						</button>
					)}
					{ops && renaming !== row && (
						<span className={cx("absolute inset-y-0 right-1", HOVER_ACTIONS_CLASS)}>
							<CardMoreButton label={`${path} actions`} rowKey={row} onClick={(btn) => onCheckoutMenu(node, checkout, menuBelow(btn))} />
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

function WorktreeCard(props: BlockProps & { checkout: Checkout; worktree: RailWorktree }) {
	const { node, home, checkout, worktree, byPlace, active, filter, projectHit, ops, onPlace, onWorktreeMenu, parent } = props;
	const row = placeRow(node, worktree.place);
	const list = (byPlace.get(worktree.place) ?? []).filter((a) => !filter || projectHit || shownByFilter(props, a));
	if (filter && !projectHit && list.length === 0 && ![worktree.title, worktree.meta ?? ""].some((t) => t.toLowerCase().includes(filter.toLowerCase()))) return null;
	const current = worktree.place === active;
	const canStartThread = Boolean(ops?.connected(node) && ops.can(node, "agent") && ops.newRpcAgent && !worktree.prunable);
	const hoverRightPad = ops ? (canStartThread ? "group-hover:pr-13 group-focus-within:pr-13" : "group-hover:pr-8 group-focus-within:pr-8") : undefined;
	return (
		<section aria-label={worktree.title} data-worktree-card={worktree.path} className="space-y-0.5" {...(ops ? contextMenuOnly((at) => onWorktreeMenu(node, checkout, worktree, at)) : {})}>
			<div className="group relative flex items-center">
				<button
					type="button" aria-current={current ? "true" : undefined} data-active={current ? "true" : undefined}
					className={cx("flex h-[28px] w-full items-center gap-1.5 rounded-[4px] px-2 text-left text-[12px] ws-nav-row", hoverRightPad, worktree.prunable && "text-subtle")}
					{...tip(`${worktree.title} · ${homePath(sanitize(worktree.path), home)}`)} onClick={() => onPlace(node, worktree.place)}
					{...(ops ? menuEvents((at) => onWorktreeMenu(node, checkout, worktree, at)) : {})}
					data-sidebar-row={row} data-sidebar-parent={parent} data-worktree-open="" data-main={worktree.isMain ? "" : undefined}
				>
					<Icon name={checkout.kind === "folder" ? "folder" : "branch"} size={12} className="shrink-0 text-subtle" />
					<span className="min-w-0 flex-1 truncate">
						<span className="font-medium" data-worktree-title="" {...(worktree.meta ? { "data-worktree-meta": "" } : {})}>{worktree.label}</span>
						<WorktreeMarkers worktree={worktree} />
					</span>
				</button>
				{ops && (
					<span className={cx("absolute inset-y-0 right-1", HOVER_ACTIONS_CLASS)}>
						{canStartThread && (
							<NewThreadButton label={`New thread in ${worktree.label}`} rowKey={row} onClick={() => ops.newRpcAgent!(node, worktree.place)} attrs={{ "data-worktree-new-thread": worktree.path }} />
						)}
						<CardMoreButton label={`${worktree.title} actions`} rowKey={row} onClick={(btn) => onWorktreeMenu(node, checkout, worktree, menuBelow(btn))} />
					</span>
				)}
			</div>
			{list.length > 0 && (
				<AgentRowList viewProps={props} agents={list} parent={row} indent="worktree" ariaLabel={`Threads in ${worktree.label}`} className="space-y-0.5" showNodeBadge={props.showNodeBadge} />
			)}
		</section>
	);
}

function OtherCard(props: BlockProps & { list: readonly RailAgent[] }) {
	const { node, list, inbox, fold, ops, onOtherMenu, parent } = props;
	const active = props.active === OTHER;
	const row = OTHER_ROW(node);
	const foldKey = `${node}\n${OTHER}`;
	const open = isFoldOpen(props, foldKey);
	const canStartThread = Boolean(ops?.connected(node) && ops.can(node, "agent") && ops.newRpcAgent);
	return (
		<GroupCard
			label="Other" open={open} row={row} parent={parent} title="Other"
			icon={<Folder size={14} {...RAIL_ICON} className="shrink-0 text-muted opacity-65" />}
			titleClassName="min-w-0 flex-1 truncate text-[13px] font-medium text-muted" buttonClassName="rounded-[5px] text-[13px]"
			tipText="Threads outside listed repositories" onToggle={() => fold(foldKey)} onMenu={ops ? (at) => onOtherMenu(node, at) : undefined}
			sectionAttrs={{ "data-worktree-card": OTHER }}
			buttonAttrs={{ "aria-current": active ? "true" : undefined, "data-active": active ? "true" : undefined, "data-worktree-open": "" }}
			headerExtra={<FoldedSummary list={list} inbox={inbox} open={open} />}
			hoverActions={
				ops && (
					<>
						{canStartThread && <NewThreadButton label="New thread in Home" rowKey={row} onClick={() => ops.newRpcAgent!(node, OTHER)} attrs={{ "data-other-new-thread": "" }} />}
						<CardMoreButton label="Other actions" rowKey={row} onClick={(btn) => onOtherMenu(node, menuBelow(btn))} />
					</>
				)
			}
		>
			{list.length > 0 && <AgentRowList viewProps={props} agents={list} parent={row} ariaLabel="Threads in Other" showNodeBadge={props.showNodeBadge} />}
		</GroupCard>
	);
}

const STRONGEST_MARK: Record<Exclude<Section, "quiet">, PaneMark> = { needs: "waiting", failed: "error", done: "done", working: "working" };

export function strongestSection(sections: readonly Section[]): Exclude<Section, "quiet"> | undefined {
	for (const section of ["needs", "failed", "done", "working"] as const) if (sections.includes(section)) return section;
	return undefined;
}

const MARK_DOT_CLASS: Partial<Record<PaneMark, string>> = {
	stale: "size-[10px] border-[1.5px] border-dashed border-subtle",
	waiting: "size-[6px] bg-yellow-glyph",
	error: "size-[6px] bg-red-glyph",
	done: "size-[6px] bg-green-glyph",
};

function ThreadGlyph({ mark, unread = false }: { mark: PaneMark; unread?: boolean }) {
	return (
		<span className="inline-flex size-3 shrink-0 items-center justify-center" role="img" aria-label={unread ? "Unread" : markLabel(mark)} data-pane-mark={mark} {...(unread ? { "data-unread": "" } : {})}>
			{mark === "working" ? <WorkingRing size={11} /> : <span className={cx("block rounded-full", MARK_DOT_CLASS[mark] ?? "size-[5px] bg-subtle/35")} />}
		</span>
	);
}

function StatusSlot({ placement, now }: { placement: Placement; now: number }) {
	if (placement.section === "working") return <>{placement.stale ? shortAgo(placement.changedAt, now) : elapsed(placement.since, now)}</>;
	return <>{shortAgo(placement.section === "quiet" ? placement.changedAt : placement.since, now)}</>;
}

type RowIndent = "flat" | "project" | "worktree";
const ROW_INDENT_CLASS: Record<RowIndent, string> = { flat: "px-2", project: "px-2", worktree: "pr-2 pl-5" };
const RENAME_INDENT_CLASS: Record<RowIndent, string> = { flat: "left-[28px]", project: "left-[28px]", worktree: "left-[40px]" };
const ACTIVITY_INDENT_PX: Record<RowIndent, number> = { flat: 28, project: 28, worktree: 40 };

function AgentRow({
	agent, placement, parent, indent, showNodeBadge = false, secondaryTag, inbox, selected, homeOf, onAgent,
	canClosePane, onClosePane, onKill, onRowMenu, onSchedulePrefetch, onCancelPrefetch, ops, renaming, setRenaming,
}: ViewProps & { agent: RailAgent; placement: Placement; parent: string; indent: RowIndent; showNodeBadge?: boolean | undefined; secondaryTag?: string | undefined }) {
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
	const nodeLabel = state !== "online" ? `${node.info.name} (${NODE_STATE_LABELS[state]})` : node.info.name;
	const tooltipText = [attention, agent.where, nodeLabel, homePath(railItemCwd(agent), homeOf(node.info.id))].filter(Boolean).join(" · ");
	const children = agent.terminal ? childActivities(agent.terminal) : [];
	const closable = canClosePane(key);
	const showKillAction = !closable && (!agent.agent || !exited);
	const scheduleThis = agent.agent && state === "online" ? () => onSchedulePrefetch?.(node.info.id, agent.agent!.agentId) : undefined;
	const cancelThis = agent.agent ? onCancelPrefetch : undefined;

	return (
		<li className="ws-row group relative" data-terminal={rowId} data-pane-state={mark} data-section={placement.section}>
			<button
				type="button" aria-current={current ? "true" : undefined} data-active={current ? "true" : undefined}
				className={cx(
					"flex h-[28px] w-full items-center gap-2 rounded-[4px] text-left ws-nav-row",
					ROW_INDENT_CLASS[indent],
					closable || showKillAction ? "group-focus-within:pr-[54px] group-hover:pr-[54px]" : "group-focus-within:pr-8 group-hover:pr-8",
					state !== "online" && "opacity-60",
				)}
				{...tip(tooltipText)} onClick={() => onAgent(key)}
				onMouseEnter={scheduleThis} onMouseLeave={cancelThis} onFocus={scheduleThis} onBlur={cancelThis}
				{...menuEvents((at) => onRowMenu(key, at))}
				data-sidebar-row={key} data-sidebar-parent={parent} data-agent-row={rowId}
				{...(state !== "online" ? { "data-row-node-state": state } : {})}
			>
				<ThreadGlyph mark={mark} unread={unread} />
				<span className={cx("min-w-0 flex-1 truncate text-[13px]", current || unread ? "font-medium text-ink" : "font-normal text-muted group-hover:text-ink", renaming === key && ops && "invisible")} data-agent-label="">
					{label}
				</span>
				{showNodeBadge && <span className={cx(ROW_TAG_PILL, HOVER_HIDE)} data-agent-node-badge={node.info.id}>{node.info.name}</span>}
				{!showNodeBadge && secondaryTag && <span className={cx("max-w-[76px] truncate", ROW_TAG_PILL, HOVER_HIDE)} data-agent-project-tag="">{secondaryTag}</span>}
				<span className={cx("shrink-0 text-[11px] text-subtle tnum", HOVER_HIDE)} data-status-slot=""><StatusSlot placement={placement} now={inbox.now} /></span>
			</button>
			{!agent.agent && agent.terminal && renaming === key && ops && (
				<div className={cx("absolute top-[1px] right-2 flex", RENAME_INDENT_CLASS[indent])}>
					<InlineRename
						initial={agent.terminal.label ?? label} label={`Rename ${label}`}
						onCommit={(next) => {
							setRenaming(undefined);
							ops.renameAgent(key, next);
						}}
						onCancel={() => setRenaming(undefined)}
					/>
				</div>
			)}
			<span className={cx("absolute inset-y-0 right-1.5", HOVER_ACTIONS_CLASS)} data-row-actions="">
				<RailActionButton label={`Actions for ${label}`} onClick={(btn) => onRowMenu(key, menuBelow(btn))} rowKey={key} action="more" hasPopup>
					<Ellipsis size={13} {...RAIL_ICON} className="shrink-0" />
				</RailActionButton>
				{closable && (
					<RailActionButton label={`Close ${label}'s pane`} onClick={() => onClosePane(key)} rowKey={key} action="close-pane">
						<X size={12} {...RAIL_ICON} />
					</RailActionButton>
				)}
				{showKillAction && (
					<RailActionButton label={exited ? `Remove ${label}` : `Kill ${label}`} onClick={() => onKill(key, ops ? !exited && killNeedsConfirm(placement.section) : true)} rowKey={key} action={exited ? "remove" : "kill"}>
						{exited ? <Trash2 size={12} {...RAIL_ICON} /> : <X size={12} {...RAIL_ICON} />}
					</RailActionButton>
				)}
			</span>
			{children.length > 0 && <ActivityRows activities={children} parentKey={key} parentLabel={label} now={inbox.now} indent={ACTIVITY_INDENT_PX[indent]} onOpen={() => onAgent(key)} />}
		</li>
	);
}

const ACTIVITY_ROWS = 4;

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
							type="button" className="flex h-6 w-full items-center gap-2 rounded-[6px] pr-2 text-left text-[12px] ws-nav-row"
							style={{ paddingLeft: indent }} {...tip(`${sanitize(activity.label)} (${markLabel(mark).toLowerCase()})`)} onClick={onOpen}
							data-sidebar-row={`${parentKey}\nactivity:${activity.source}\n${activity.id}`} data-sidebar-parent={parentKey} data-activity-row={activity.id}
						>
							<ThreadGlyph mark={mark} />
							<span className="min-w-0 flex-1 truncate">{sanitize(activity.label)}</span>
							{progress && <span className="shrink-0 text-[11px] text-subtle tnum">{progress}</span>}
							{activity.startedAt !== undefined && <span className="shrink-0 text-[11px] text-subtle tnum">{elapsed(activity.startedAt, now)}</span>}
						</button>
					</li>
				);
			})}
			{hidden > 0 && <li className="flex h-5 items-center text-[11px] text-subtle" style={{ paddingLeft: indent + 18 }}>{hidden} more</li>}
		</ul>
	);
}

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

export function InboxBadge({ badge }: { badge: { kind: "attention" | "working"; count: number } | undefined }) {
	if (!badge) return null;
	return (
		<span className="inline-flex items-center gap-1 text-[12px] tnum" data-inbox-badge={badge.kind}>
			<StatusGlyph mark={badge.kind === "attention" ? "waiting" : "working"} size={11} />
			<span className={badge.kind === "attention" ? "font-medium text-yellow" : "text-muted"}>{badge.count}</span>
		</span>
	);
}
