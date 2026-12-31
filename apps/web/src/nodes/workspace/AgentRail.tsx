import {
	Bell,
	ChevronDown,
	ChevronRight,
	Ellipsis,
	Folder,
	FolderCog,
	FolderPlus,
	Layers,
	MessageSquare,
	Monitor,
	Plus,
	SquarePen,
	X,
} from "lucide-react";
import {
	type MutableRefObject,
	memo,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Icon, uiIcon } from "../../components/icons";
import { Button, cn, Collapsible, CollapsiblePanel, CollapsibleTrigger, IconButton, Pressable } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import { copyText } from "../../lib/clipboard";
import { bareModelOf } from "../../lib/model";
import { storageKey } from "../../lib/storage";
import type { WorkspaceSummary } from "../../lib/types";
import type { AgentDiffStat } from "../changes";
import { InlineRename } from "../chrome/InlineRename";
import { isMenuKey, type MenuAnchor, type MenuEntry, menuAtPointer, menuBelow, useMenu } from "../chrome/Menu";
import { tip } from "../chrome/Tooltips";
import { agentLabel, homePath, type NodeView } from "../client";
import { type AgentInfo, type AttentionItem, type AttentionResolveRequest, type Checkout, sanitize, type TerminalInfo } from "../contract";
import type { ActionId, PageCommands } from "../keys";
import { countOpenAttention, isOpenAttentionItem } from "../useAttention";
import { ActorBadge } from "./AgentCollaboration";
import { AttentionSidebarRow, attentionMatchesFilter } from "./AttentionFeed";
import {
	AGENT_GROUP_BY_OPTIONS,
	type AgentGroupBy,
	type DirectoryGroupItem,
	effectiveWorkspaceId,
	groupAgentsByDirectory,
	groupAgentsByMachine,
	groupAgentsByProject,
	groupAgentsByWorkspace,
	groupByLabel,
	isAgentGroupBy,
	type ProjectGroupItem,
} from "./agent-grouping";
import { type BotCatalogEntry, createBotNameLookup, deriveAgentActor, formatActorDescription } from "./cloudCollaboration";
import {
	agentInboxKey,
	attentionText,
	cutOffByRestart,
	elapsed,
	emptyLayout,
	flatLayout,
	holdLayout,
	type InboxEntry,
	type InboxLayout,
	InboxTracker,
	layoutInbox,
	NEED_LABELS,
	NODE_STATE_LABELS,
	type NodeLinkState,
	needKind,
	nodeLinkState,
	type Placement,
	SECTION_LABELS,
	SECTIONS,
	type Section,
	STALE_MS,
	shortAgo,
	shortNeeds,
	type UnreadTurn,
	unreadBesideCutOff,
} from "./inbox";
import { placeKey, type RailNode, type RailProject, type RailWorktree } from "./places";
import {
	agentMenu,
	type CanonicalProjectTarget,
	type CheckoutMenuActions,
	type CheckoutMenuState,
	canonicalProjectMenu,
	checkoutMenu,
	directoryMenu,
	killNeedsConfirm,
	nodeMenu,
	otherMenu,
	projectMenu,
	railCreateMenu,
	railOptionsMenu,
	sidebarBackgroundMenu,
	workspaceAssignSubmenu,
	workspaceGroupMenu,
	worktreeMenu,
} from "./rail-menus";
import { installRailTree } from "./rail-tree";
import { SidebarSearch } from "./SidebarSearch";
import { HOVER_ACTIONS_CLASS, ROW_END, RowDraft, SidebarHeader, useDebouncedAgentPrefetch, useSidebarSearch } from "./sidebarShared";
import { markLabel, type PaneMark, sectionMark, WorkingRing } from "./status";
import { OTHER } from "./store";

const SECTION_HEADING_LABELS: Record<AgentGroupBy, string> = {
	workspace: "Workspaces",
	machine: "Machines",
	directory: "Directories",
	recents: "Recents",
	project: "Projects",
};
const VIEW_FOLD_PREFIX: Record<AgentGroupBy, string | null> = {
	workspace: "ws:",
	machine: "machine:",
	directory: "dir:",
	project: "proj:",
	recents: null,
};
const CARD_HEADING_BTN =
	"flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-sm px-1.5 text-left outline-none transition-colors duration-[120ms] hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph focus-visible:ring-0";
const CARD_TITLE = "min-w-0 flex-1 truncate text-ui font-medium text-ink";
const TREE_BRANCH_LIST = "mt-0.5 ml-[11px] pl-1";
const isDefaultBranch = (branch: string | undefined): boolean => !branch || branch === "main" || branch === "master";
const ROW_TAG_PILL = "shrink-0 rounded-xs bg-soft px-1.5 py-px text-meta text-subtle";
const ROW_TAG_PILL_ACTIVE = "shrink-0 rounded-xs bg-page/60 px-1.5 py-px text-meta text-muted";
/** Tags give way to the name unless the sidebar was dragged wider than its default; the row's tooltip says them too. */
const ROW_TAG_ROOM = "hidden max-w-[76px] truncate @min-[280px]/sidebar:inline-block";
/** What waits for the owner is the one part of the sidebar with a ground of colour. `ws-needs` keeps its greys readable. */
const NEEDS_GROUND = "ws-needs rounded-sm bg-yellow-soft";
const HOVER_HIDE = "group-has-[:focus-visible]:hidden group-hover:hidden";
/** `.ws-row` and folded sections clip what they paint, so the focus ring of a row lies inside it. */
const RING_INSIDE =
	"focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph";
const PROJECT_TILE =
	"inline-flex size-5 shrink-0 items-center justify-center rounded-xs bg-page text-meta font-semibold text-muted transition-colors group-hover:text-ink";
const ROW_ACTIONS_TOP = "absolute top-0.5 right-1 rounded-xs";

/** Model display name for a compact rail row: bare id, title-cased, with any reasoning-effort suffix left out. */
export function agentModelLabel(model: string | undefined): string | undefined {
	const bare = bareModelOf(model);
	if (!bare) return undefined;
	const cleaned = bare
		.replace(/(?:[:@\s]|[-_])(?:off|minimal|low|medium|high|xhigh|max)$/i, "")
		.replace(/\s*\((?:off|minimal|low|medium|high|xhigh|max)\)$/i, "")
		.trim();
	if (!cleaned) return undefined;
	const tokens = cleaned.split(/[-_\s]+/).filter(Boolean);
	const merged: string[] = [];
	for (const token of tokens) {
		const prev = merged.at(-1);
		if (/^\d+$/.test(token) && prev !== undefined && /^\d+(\.\d+)*$/.test(prev)) merged[merged.length - 1] = `${prev}.${token}`;
		else merged.push(token);
	}
	return merged
		.map((token) => {
			const lower = token.toLowerCase();
			if (lower === "gpt" || lower === "glm" || lower === "ai") return lower.toUpperCase();
			return lower.charAt(0).toUpperCase() + lower.slice(1);
		})
		.join(" ");
}

export function projectTileLetter(label: string): string {
	const first = [...label.trim()][0] ?? "?";
	return first.toUpperCase();
}

export type { AgentDiffStat };

function opt<T extends object>(obj: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
	return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export type { AgentGroupBy } from "./agent-grouping";

export interface RailAgent {
	key: string;
	node: NodeView;
	agent: AgentInfo;
	unread?: UnreadTurn;
	place: string;
	where?: string;
	diffStat?: AgentDiffStat;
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

const railItemLabel = (item: RailAgent): string =>
	agentLabel(item.agent, item.node.link.kind === "ready" ? item.node.link.welcome?.home : undefined);
const railItemCwd = (item: RailAgent): string => sanitize(item.agent.cwd);
/** Nothing runs that one could stop. */
const railItemExited = (item: RailAgent): boolean =>
	item.agent.runState === "hibernated" || Boolean(item.agent.exited) || Boolean(cutOffByRestart(item.agent));
const railItemId = (item: RailAgent): string => `agent:${item.agent.agentId}`;

function createSharedClock(intervalMs: number) {
	const listeners = new Set<() => void>();
	let timer: ReturnType<typeof setInterval> | null = null;
	let currentNow = 0;

	return {
		subscribe(listener: () => void): () => void {
			if (listeners.size === 0) {
				currentNow = Date.now();
				timer = setInterval(() => {
					currentNow = Date.now();
					for (const cb of listeners) cb();
				}, intervalMs);
			}
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
				if (listeners.size === 0 && timer !== null) {
					clearInterval(timer);
					timer = null;
				}
			};
		},
		getSnapshot(): number {
			return listeners.size > 0 ? currentNow : Date.now();
		},
	};
}

const secondClock = createSharedClock(1_000);
const slowClock = createSharedClock(30_000);

/** Isolated leaf component that subscribes to a single shared 1s ticker only while visible working rows exist. */
export const ElapsedTime = memo(function ElapsedTime({ since, fallbackNow }: { since: number; fallbackNow: number }) {
	const now = useSyncExternalStore(secondClock.subscribe, secondClock.getSnapshot, () => fallbackNow);
	return <>{elapsed(since, now)}</>;
});

const RelativeTime = memo(function RelativeTime({ at, fallbackNow }: { at: number; fallbackNow: number }) {
	const now = useSyncExternalStore(slowClock.subscribe, slowClock.getSnapshot, () => fallbackNow);
	return <>{shortAgo(at, now)}</>;
});

export function useInbox(agents: readonly RailAgent[], selected: string | undefined, hovering: boolean): Inbox {
	const tracker = useRef(new InboxTracker());
	const shown = useRef<InboxLayout>(emptyLayout());
	const [tick, setTick] = useState(0);
	const observed = useMemo(() => {
		const now = Date.now();
		const entries: InboxEntry[] = agents.map((item) => ({
			key: item.key,
			agent: item.agent,
			...(item.unread ? { unread: item.unread } : {}),
		}));
		const { placements, nextAt } = tracker.current.observe(entries, now, selected);
		let nextWakeAt = nextAt;
		for (const placement of placements.values()) {
			if (placement.section === "working" && !placement.held && !placement.stale) {
				const staleAt = placement.changedAt + STALE_MS;
				nextWakeAt = nextWakeAt === undefined ? staleAt : Math.min(nextWakeAt, staleAt);
			}
		}
		return { placements, nextAt: nextWakeAt, layout: layoutInbox(entries, placements), now };
	}, [agents, selected, tick]);
	const layout = hovering ? holdLayout(shown.current, observed.layout) : observed.layout;
	shown.current = layout;

	useEffect(() => {
		if (observed.nextAt === undefined) return;
		const timer = setTimeout(() => setTick((v) => v + 1), Math.max(0, observed.nextAt - Date.now()) + 5);
		return () => clearTimeout(timer);
	}, [observed.nextAt]);
	return { placements: observed.placements, layout, now: observed.now };
}

export const RAIL_KEY = "pika.nodes.rail";
const RAIL_DEFAULTS: RailPrefs = { view: "project", collapsed: [], folded: [] };
const normalizeRailView = (raw: unknown): RailView => (isAgentGroupBy(raw) ? raw : RAIL_DEFAULTS.view);

export function loadRailPrefs(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): RailPrefs {
	try {
		const parsed: unknown = JSON.parse(storage?.getItem(storageKey(RAIL_KEY)) ?? "{}");
		if (!parsed || typeof parsed !== "object") return RAIL_DEFAULTS;
		const stored = parsed as Partial<Record<keyof RailPrefs, unknown>>;
		const strings = (value: unknown) =>
			Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
		return {
			view: normalizeRailView(stored.view),
			collapsed:
				strings(stored.collapsed)?.filter((item): item is Section => (SECTIONS as readonly string[]).includes(item)) ??
				RAIL_DEFAULTS.collapsed,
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
	onNewThread?: () => void;
	canNewThread?: boolean;
	onAddNode?: () => void;
	onManageNodes?: () => void;
	workspaces?: readonly WorkspaceSummary[];
	bots?: readonly BotCatalogEntry[];
	agentWorkspaceOverrides?: ReadonlyMap<string, string | null>;
	onCreateWorkspace?: () => void;
	onRenameWorkspace?: (workspace: WorkspaceSummary) => void;
	onDeleteWorkspace?: (workspace: WorkspaceSummary) => void;
	onOpenWorkspaceChatroom?: (workspace: WorkspaceSummary) => void;
	onAssignAgentWorkspace?: (nodeId: string, agentId: string, workspaceId: string | null) => void;
	onPrefetchAgent?: (nodeId: string, agentId: string) => void;
	attentionItems?: readonly AttentionItem[];
	attentionLink?: { itemId: string; onReveal: () => void } | undefined;
	onResolveAttention?: (itemId: string, req: AttentionResolveRequest) => unknown;
	onAckAttention?: (attentionSeq: number) => unknown;
	onOpenAttentionDocument?: (docId: string) => void;
	onOpenAttentionBot?: (botId: string) => void;
	onOpenAttentionConversation?: (convId: string) => void;
	onOpenProjectManager?: () => void;
	onOpenChanges?: (node: string, place: string) => void;
	onOpenAgentChanges?: (agent: RailAgent) => void;
	diffStatOf?: (agent: RailAgent) => AgentDiffStat | undefined;
	needsOpenSignal?: number;
	needsOpenHandledSignal?: number;
	onNeedsOpenSignalHandled?: (signal: number) => void;
	ops?: RailOps;
	commands?: MutableRefObject<PageCommands>;
}

export interface OpenAgentDraftOptions {
	cwd?: string;
	workspaceId?: string;
}

export interface RailOps {
	can: (node: string, capability: string) => boolean;
	connected: (node: string) => boolean;
	fingerprint: (node: string) => string | undefined;
	newTerminal: (node: string, place: string, agent: boolean) => void;
	newRpcAgent?: (node: string, place: string, options?: OpenAgentDraftOptions) => void;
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
	removeProject?: (group: ProjectGroupItem) => void;
	removeWorktree: (node: string, checkout: Checkout, worktree: RailWorktree) => void;
	repair: (node: string) => void;
}

export function agentMatches(agent: RailAgent, query: string): boolean {
	const needle = query.trim().toLowerCase();
	return (
		!needle ||
		[railItemLabel(agent), agent.where ?? "Other", agent.node.info.name, railItemCwd(agent)].some((t) => t.toLowerCase().includes(needle))
	);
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
	const [needsOpen, setNeedsOpen] = useState(false);
	const [quietOpen, setQuietOpen] = useState(false);
	const list = useRef<HTMLDivElement>(null);
	useEffect(() => (list.current ? installRailTree(list.current) : undefined), []);
	const rowMenu = useMenu();
	const {
		nodes,
		agents,
		inbox,
		ops,
		railNodeOf,
		homeOf,
		workspaces,
		agentWorkspaceOverrides,
		onAgent,
		onNode,
		canClosePane,
		onClosePane,
		onKill,
		onPrefetchAgent,
		onNewThread,
		canNewThread,
		onAddNode,
		onManageNodes,
		onCreateWorkspace,
		onRenameWorkspace,
		onDeleteWorkspace,
		onOpenWorkspaceChatroom,
		onAssignAgentWorkspace,
	} = props;
	const {
		query: filter,
		setQuery: setFilter,
		open: filterOpen,
		setOpen: setFilterOpen,
		inputRef: filterField,
	} = useSidebarSearch(props.commands);
	const { schedule: schedulePrefetch, cancel: cancelPrefetch } = useDebouncedAgentPrefetch(onPrefetchAgent);

	const findProject = (node: string, id: string) => railNodeOf(node)?.projects.find((p) => p.id === id);
	const findCheckout = (node: string, id: string) => {
		for (const project of railNodeOf(node)?.projects ?? [])
			for (const entry of project.checkouts) if (entry.checkout.id === id) return { project, entry };
		return undefined;
	};
	const nodeName = (node: string) => nodes.find((v) => v.info.id === node)?.info.name ?? node;
	const can = (node: string, capability: string) => ops?.can(node, capability) ?? false;
	const connected = (node: string) => ops?.connected(node) ?? false;
	const nodeCaps = (node: string) => ({ nodeName: nodeName(node), connected: connected(node), canAgent: can(node, "agent") });
	const copy = (text: string) => () => void copyText(text);
	const fold = (key: string) => setPrefs({ folded: toggled(prefs.folded, key) });
	const isCollapsed = (node: string, project: RailProject) =>
		project.serverKey && ops ? project.collapsed : prefs.folded.includes(`${node}\n${project.id}`);
	const toggleProject = (node: string, project: RailProject) =>
		project.serverKey && ops ? ops.setCollapsed(project, !project.collapsed) : fold(`${node}\n${project.id}`);
	const newRpc = (node: string, place: string, options?: OpenAgentDraftOptions) =>
		ops?.newRpcAgent ? () => (options ? ops.newRpcAgent!(node, place, options) : ops.newRpcAgent!(node, place)) : undefined;
	const openMenu = (at: MenuAt, items: MenuEntry[], label: string, attrs: Record<string, string>) =>
		rowMenu.open({ ...at, items, label, attrs });

	const onRowMenu = (key: string, at: MenuAt) => {
		const item = agents.get(key);
		if (!item) return;
		const { agent } = item;
		const label = railItemLabel(item);
		const cwd = railItemCwd(item);
		const node = item.node.info.id;
		const exited = railItemExited(item);
		const section = inbox.placements.get(key)?.section ?? "quiet";
		const sessionId = agent.sessionId;
		const hasPane = canClosePane(key);
		const currentWorkspaceId = effectiveWorkspaceId(item, agentWorkspaceOverrides);
		const assignWorkspace = onAssignAgentWorkspace ? (wid: string | null) => onAssignAgentWorkspace(node, agent.agentId, wid) : undefined;
		const items: MenuEntry[] = ops
			? agentMenu(
					{
						nodeName: item.node.info.name,
						exited,
						hasPane,
						section,
						connected: connected(node),
						...opt({ sessionId: sessionId ? sanitize(sessionId) : undefined, archived: agent.archived }),
						workspaceId: currentWorkspaceId,
						workspaces: workspaces ?? [],
					},
					{
						focus: () => onAgent(key),
						copyCwd: copy(cwd),
						copySessionId: copy(sanitize(sessionId)),
						closePane: () => onClosePane(key),
						kill: () => onKill(key, killNeedsConfirm(section)),
						...opt({
							archive: ops.archiveAgent ? () => ops.archiveAgent!(node, agent.agentId, !agent.archived) : undefined,
							deleteAgent: ops.deleteAgent ? () => ops.deleteAgent!(node, agent) : undefined,
							openBrowser: ops.openBrowser ? () => ops.openBrowser!(node, agent.agentId) : undefined,
							assignWorkspace,
							createWorkspace: onCreateWorkspace,
						}),
					},
				)
			: [
					{ id: "open", label: "Open", icon: "terminal", run: () => onAgent(key) },
					...(assignWorkspace
						? [
								{
									id: "move-workspace",
									label: "Move to Workspace",
									icon: "folder" as const,
									run: () => {},
									submenu: workspaceAssignSubmenu(workspaces ?? [], currentWorkspaceId, assignWorkspace),
								},
							]
						: []),
					...(hasPane ? [{ id: "close-pane", label: "Close Pane", icon: "close" as const, run: () => onClosePane(key) }] : []),
					"separator",
					{ id: "copy-cwd", label: "Copy Working Directory", icon: "copy", run: copy(cwd) },
					"separator",
					{
						id: exited ? "remove" : "kill",
						label: exited ? "Remove…" : "Kill…",
						icon: exited ? "trash" : "kill",
						danger: true,
						run: () => onKill(key, true),
					},
				];
		openMenu(at, items, label, { "data-agent-menu": key });
	};

	const checkoutState = (node: string, checkout: Checkout): CheckoutMenuState => ({
		nodeName: nodeName(node),
		connected: connected(node),
		checkout,
		configured: checkout.source === "configured",
	});
	const checkoutActions = (node: string, checkout: Checkout, renameRow: string): CheckoutMenuActions | undefined =>
		ops && {
			rename: () => setRenaming(renameRow),
			settings: () => ops.checkoutSettings(node, checkout),
			copyPath: copy(checkout.path),
			keep: () => ops.keepCheckout(node, checkout),
			hide: () => ops.hideCheckout(node, checkout),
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
					...nodeCaps(node),
					persisted: project.serverKey !== null,
					collapsed: isCollapsed(node, project),
					worktreeFrom: project.checkouts.map(({ checkout }) => ({ checkout, label: homePath(sanitize(checkout.path), homeOf(node)) })),
					...opt({
						repository: project.repository || undefined,
						branch: primary?.branch || undefined,
						checkout: only ? checkoutState(node, only) : undefined,
					}),
				},
				{
					newWorktree: (checkoutId) => ops.newWorktree(node, checkoutId),
					rename: () => setRenaming(row),
					fold: () => toggleProject(node, project),
					copyRepository: copy(project.repository ?? ""),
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
		const canRemove = Boolean(
			ops?.removeProject &&
				(group.railProjects?.some(({ nodeId }) => connected(nodeId)) || group.agents.some((agent) => connected(agent.node.info.id))),
		);
		openMenu(
			at,
			canonicalProjectMenu(
				{
					folded: prefs.folded.includes(foldKey),
					targets,
					...opt({ repository: group.repository || undefined, projectRoot: group.projectRoot || undefined }),
				},
				{
					fold: () => fold(foldKey),
					...opt({
						newRpcAgent: ops?.newRpcAgent ? (n: string, p: string) => ops.newRpcAgent!(n, p) : undefined,
						newTerminal: ops ? (n: string, p: string) => ops.newTerminal(n, p, false) : undefined,
						copyRepository: group.repository ? copy(group.repository) : undefined,
						copyPath: group.projectRoot ? copy(group.projectRoot) : undefined,
						remove: canRemove ? () => ops!.removeProject!(group) : undefined,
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
					newTerminal: () => ops.newTerminal(node, worktree.place, false),
					newAgent: () => ops.newTerminal(node, worktree.place, true),
					reveal: () => ops.revealPlace(node, worktree.place),
					copyPath: copy(worktree.path),
					copyBranch: copy(worktree.branch ?? ""),
					remove: () => ops.removeWorktree(node, checkout, worktree),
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
					newTerminal: () => ops.newTerminal(node, OTHER, false),
					newAgent: () => ops.newTerminal(node, OTHER, true),
					fold: () => fold(key),
					...opt({ newRpcAgent: newRpc(node, OTHER) }),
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
				{
					...nodeCaps(node),
					canRtc: can(node, "rtc"),
					pinned: Boolean(view?.pin),
					foldable,
					folded: prefs.folded.includes(foldKey),
					...opt({ host, fingerprint }),
				},
				{
					newTerminal: () => ops.newTerminal(node, OTHER, false),
					addCheckout: () => ops.addCheckout(node),
					copyFingerprint: copy(fingerprint ?? ""),
					repair: () => ops.repair(node),
					fold: () => fold(foldKey),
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

	const pickAgentNodeForWorkspace = (workspace: WorkspaceSummary): string | undefined => {
		if (!ops?.newRpcAgent) return undefined;
		if (props.currentNode && connected(props.currentNode) && can(props.currentNode, "agent")) return props.currentNode;
		for (const item of agents.values()) {
			if (effectiveWorkspaceId(item, agentWorkspaceOverrides) !== workspace.id) continue;
			const nid = item.node.info.id;
			if (connected(nid) && can(nid, "agent")) return nid;
		}
		return nodes.find((v) => connected(v.info.id) && can(v.info.id, "agent"))?.info.id;
	};

	const onWorkspaceMenu = (workspace: WorkspaceSummary, at: MenuAt) => {
		const foldKey = `ws:${workspace.id}`;
		const targetNode = pickAgentNodeForWorkspace(workspace);
		openMenu(
			at,
			workspaceGroupMenu(
				{ workspace, folded: prefs.folded.includes(foldKey) },
				{
					...opt({ newRpcAgent: targetNode ? newRpc(targetNode, OTHER, { workspaceId: workspace.id }) : undefined }),
					openChatroom: () => onOpenWorkspaceChatroom?.(workspace),
					rename: () => onRenameWorkspace?.(workspace),
					deleteWorkspace: () => onDeleteWorkspace?.(workspace),
					fold: () => fold(foldKey),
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
				...(onCreateWorkspace
					? ["separator" as const, { id: "create-workspace", label: "New Workspace…", icon: "folder" as const, run: onCreateWorkspace }]
					: []),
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
				{
					nodeName: group.nodeName,
					connected: connected(group.nodeId),
					canAgent: can(group.nodeId, "agent"),
					canReveal,
					folded: prefs.folded.includes(foldKey),
				},
				{
					copyPath: copy(group.cwd),
					fold: () => fold(foldKey),
					...opt({
						newRpcAgent: newRpc(group.nodeId, resolvedPlace, { cwd: group.cwd }),
						newTerminal: ops ? () => ops.newTerminal(group.nodeId, resolvedPlace, false) : undefined,
						reveal: canReveal && ops ? () => ops.revealPlace(group.nodeId, resolvedPlace) : undefined,
					}),
				},
			),
			group.label,
			{ "data-directory-menu": group.key },
		);
	};

	const foldControls = () => {
		const viewFoldPrefix = VIEW_FOLD_PREFIX[prefs.view];
		const expandAll = () => {
			if (prefs.view === "recents") return setPrefs({ collapsed: [] });
			setPrefs({ folded: [] });
			if (ops)
				for (const v of nodes)
					for (const p of railNodeOf(v.info.id)?.projects ?? []) if (p.serverKey && p.collapsed) ops.setCollapsed(p, false);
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
					const raw = sanitize(agent.agent.cwd);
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
		const hasServerCollapsed =
			prefs.view === "project" && nodes.some((v) => railNodeOf(v.info.id)?.projects.some((p) => p.serverKey && p.collapsed));
		const hasFoldedGroups =
			prefs.view === "recents"
				? prefs.collapsed.length > 0
				: hasServerCollapsed ||
					(viewFoldPrefix
						? prefs.folded.some((k) => k.startsWith(viewFoldPrefix) || (prefs.view === "project" && k.includes("\n")))
						: prefs.folded.length > 0);
		return { expandAll, collapseAll, hasFoldedGroups, canCollapseAll: nodes.length > 0 || agents.size > 0 };
	};

	const onRailMenu = (button: HTMLElement) => {
		const node = props.currentNode;
		const info = node && props.currentPlace && props.currentPlace !== OTHER ? railNodeOf(node)?.places.get(props.currentPlace) : undefined;
		const place = info
			? {
					place: info.worktree.place,
					name: info.checkout.checkout.kind === "folder" ? info.project.name : `${info.project.name} · ${info.worktree.label}`,
					checkout: info.checkout.checkout,
				}
			: undefined;
		const connectedNodes = ops
			? nodes.filter((v) => connected(v.info.id)).map((v) => ({ id: v.info.id, name: v.info.name, canAgent: can(v.info.id, "agent") }))
			: [];
		const createItems = railCreateMenu(
			{
				nodes: connectedNodes,
				offline: ops ? nodes.filter((v) => v.pin && !connected(v.info.id)).map((v) => v.info.name) : [],
				unpaired: ops ? nodes.filter((v) => !v.pin).map((v) => ({ id: v.info.id, name: v.info.name })) : [],
				...(node ? { current: { node, ...opt({ place }) } } : {}),
			},
			{
				...opt({
					newRpcAgent: ops?.newRpcAgent ? (target: string, atPlace?: string) => ops.newRpcAgent!(target, atPlace ?? OTHER) : undefined,
					createWorkspace: onCreateWorkspace,
					addCheckout: ops ? (target: string) => ops.addCheckout(target) : undefined,
					cloneCheckout: ops?.cloneCheckout ? (target: string) => ops.cloneCheckout!(target) : undefined,
					newWorktree: ops ? (target: string, checkoutId: string) => ops.newWorktree(target, checkoutId) : undefined,
					newTerminal: ops ? (target: string, atPlace?: string) => ops.newTerminal(target, atPlace ?? OTHER, false) : undefined,
					pair: ops ? (target: string) => onNode(target) : undefined,
					addNode: onAddNode,
				}),
			},
		);
		const { expandAll, collapseAll, hasFoldedGroups, canCollapseAll } = foldControls();
		const optionItems = railOptionsMenu(
			{ hasFoldedGroups, canCollapseAll },
			{ expandAll, collapseAll, ...opt({ manageNodes: onManageNodes }) },
		);
		const items = [...createItems, ...(createItems.length > 0 && optionItems.length > 0 ? ["separator" as const] : []), ...optionItems];
		openMenu(menuBelow(button), items, "Sidebar actions", {
			"data-add-menu": "",
			"data-rail-options-menu": "",
		});
	};

	const checkoutNodes = nodes.filter((view) => connected(view.info.id));

	const commitRename = (row: string, name: string | null) => {
		setRenaming(undefined);
		if (!ops) return;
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

	const focusedRow = () =>
		document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>("[data-sidebar-row]") : null;
	const railActions = useRef({ rename: (): boolean | void => false, remove: (): boolean | void => false });
	railActions.current = {
		rename: () => {
			const row = focusedRow();
			const id = row?.dataset.sidebarRow;
			if (!row || !id || !ops) return false;
			if (row.hasAttribute("data-agent-row")) return false;
			const parsed = parseRow(id);
			if (!parsed || parsed.kind === "place" || !connected(parsed.node)) return false;
			if (parsed.kind === "project") {
				const project = findProject(parsed.node, parsed.rest);
				if (!project || (!project.serverKey && project.checkouts.length !== 1)) return false;
			} else if (!findCheckout(parsed.node, parsed.rest)) return false;
			setRenaming(id);
		},
		remove: () => {
			const rowId = focusedRow()?.dataset.sidebarRow ?? "";
			if (!ops || !rowId) return false;
			if (rowId.startsWith("proj:")) {
				if (!ops.removeProject) return false;
				const projectKey = rowId.slice("proj:".length);
				const group = groupAgentsByProject(nodes, [...agents.values()], railNodeOf, new Map()).find((g) => g.projectKey === projectKey);
				if (!group) return false;
				const canRemove =
					group.railProjects?.some(({ nodeId }) => connected(nodeId)) || group.agents.some((agent) => connected(agent.node.info.id));
				if (!canRemove) return false;
				ops.removeProject(group);
				return;
			}
			const parsed = parseRow(rowId);
			if (!parsed || !connected(parsed.node)) return false;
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
		const { expandAll, collapseAll, hasFoldedGroups, canCollapseAll } = foldControls();
		openMenu(
			at,
			sidebarBackgroundMenu(
				{
					groupBy: prefs.view,
					groupByOptions: AGENT_GROUP_BY_OPTIONS,
					canNewThread: Boolean(onNewThread && canNewThread !== false),
					checkoutNodes: checkoutNodes.map((v) => ({ id: v.info.id, name: v.info.name })),
					hasFoldedGroups,
					canCollapseAll,
				},
				{
					...opt({
						newThread: onNewThread,
						addNode: onAddNode,
						createWorkspace: onCreateWorkspace,
						addCheckout: ops ? (nodeId: string) => ops.addCheckout(nodeId) : undefined,
						cloneCheckout: ops?.cloneCheckout ? (nodeId: string) => ops.cloneCheckout!(nodeId) : undefined,
					}),
					setGroupBy: (next) => {
						if (isAgentGroupBy(next)) setPrefs({ view: next });
					},
					expandAll,
					collapseAll,
				},
			),
			"Agents sidebar",
			{ "data-sidebar-bg-menu": "" },
		);
	};

	const order = useMemo(() => new Map(flatLayout(inbox.layout).map((key, index) => [key, index])), [inbox.layout]);
	const allAgents = useMemo(() => [...agents.values()], [agents]);
	const botNameOf = useMemo(() => createBotNameLookup(props.bots), [props.bots]);
	const [expandedAttentionId, setExpandedAttentionId] = useState<string | null>(null);
	const { attentionLink, attentionItems } = props;
	const openAttentionCount = useMemo(() => countOpenAttention(attentionItems ?? []), [attentionItems]);
	const needsCount = inbox.layout.needs.length + inbox.layout.failed.length + openAttentionCount;
	const recentsNeeds = prefs.view === "recents" && needsCount > 0;
	const scrollRailTop = useCallback(() => {
		if (list.current) list.current.scrollTop = 0;
	}, []);
	useEffect(() => {
		if (prefs.view !== "recents" && needsOpen) scrollRailTop();
	}, [needsOpen, prefs.view, scrollRailTop]);
	useLayoutEffect(() => {
		if (!attentionLink || !attentionItems?.some((item) => item.itemId === attentionLink.itemId && isOpenAttentionItem(item))) return;
		setFilter("");
		setFilterOpen(false);
		setNeedsOpen(true);
		if (prefs.view === "recents" && prefs.collapsed.includes("needs")) {
			setPrefs({ collapsed: prefs.collapsed.filter((section) => section !== "needs") });
		}
		scrollRailTop();
		setExpandedAttentionId(attentionLink.itemId);
	}, [attentionLink, attentionItems, prefs.view, prefs.collapsed, setFilter, setFilterOpen, setPrefs, scrollRailTop]);
	const trimmedFilter = filter.trim();
	const lastSelected = useRef<string | undefined>(props.selected);
	useEffect(() => {
		if (props.selected === lastSelected.current) return;
		lastSelected.current = props.selected;
		const placement = props.selected ? inbox.placements.get(props.selected) : undefined;
		if (placement?.section === "needs" || placement?.section === "failed") setNeedsOpen(true);
	}, [props.selected, inbox.placements]);
	const lastNeedsSignal = useRef(props.needsOpenHandledSignal ?? 0);
	useEffect(() => {
		const signal = props.needsOpenSignal ?? 0;
		const handled = props.needsOpenHandledSignal ?? 0;
		if (signal <= handled || signal <= lastNeedsSignal.current) return;
		lastNeedsSignal.current = signal;
		props.onNeedsOpenSignalHandled?.(signal);
		setFilter("");
		setFilterOpen(false);
		if (prefs.view === "recents" && needsCount > 0) {
			if (prefs.collapsed.includes("needs")) setPrefs({ collapsed: prefs.collapsed.filter((section) => section !== "needs") });
		} else setNeedsOpen(true);
		scrollRailTop();
	}, [
		props.needsOpenSignal,
		props.needsOpenHandledSignal,
		props.onNeedsOpenSignalHandled,
		prefs.view,
		prefs.collapsed,
		needsCount,
		setFilter,
		setFilterOpen,
		setPrefs,
		scrollRailTop,
	]);
	useEffect(() => {
		if (trimmedFilter) setQuietOpen(true);
	}, [trimmedFilter]);
	const visibleAttentionItems = useMemo(
		() =>
			(attentionItems ?? []).filter((item) => isOpenAttentionItem(item) && (!trimmedFilter || attentionMatchesFilter(item, trimmedFilter))),
		[attentionItems, trimmedFilter],
	);
	const quietAgents = useMemo(
		() =>
			allAgents
				.filter((agent) => inbox.placements.get(agent.key)?.section === "quiet" && (!trimmedFilter || agentMatches(agent, trimmedFilter)))
				.sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0)),
		[allAgents, inbox, trimmedFilter, order],
	);
	const viewProps: ViewProps = {
		...props,
		prefs,
		setPrefs,
		order,
		allAgents,
		botNameOf,
		visibleAttentionItems,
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
		pickAgentNodeForWorkspace,
		activeNeedKey:
			expandedAttentionId && visibleAttentionItems.some((item) => item.itemId === expandedAttentionId)
				? `attention:${expandedAttentionId}`
				: props.selected,
		renderAttentionRow: (item, parent) => (
			<AttentionSidebarRow
				key={`attention:${item.itemId}`}
				item={item}
				now={inbox.now}
				expanded={expandedAttentionId === item.itemId}
				onToggle={() => setExpandedAttentionId((cur) => (cur === item.itemId ? null : item.itemId))}
				{...opt({
					parent,
					onReveal: attentionLink?.itemId === item.itemId ? attentionLink.onReveal : undefined,
					onResolve: props.onResolveAttention,
					onAck: props.onAckAttention,
					onOpenDocument: props.onOpenAttentionDocument,
					onOpenBot: props.onOpenAttentionBot,
					onOpenConversation: props.onOpenAttentionConversation,
				})}
			/>
		),
		onSchedulePrefetch: schedulePrefetch,
		onCancelPrefetch: cancelPrefetch,
		isCollapsed,
		toggleProject,
		fold,
		commitRename,
		renaming,
		setRenaming,
		filter: trimmedFilter,
	};
	const needsShown = recentsNeeds ? !prefs.collapsed.includes("needs") : needsOpen;
	const toggleNeeds = () => {
		if (recentsNeeds) {
			const next = toggled(prefs.collapsed, "needs");
			setPrefs({ collapsed: next });
			if (!next.includes("needs")) scrollRailTop();
		} else {
			const next = !needsOpen;
			setNeedsOpen(next);
			if (next) scrollRailTop();
		}
	};
	const newAgentEnabled = Boolean(onNewThread && canNewThread !== false);
	const hasOptionsItems = Boolean(
		onManageNodes ||
			onNewThread ||
			canNewThread !== undefined ||
			onAddNode ||
			onCreateWorkspace ||
			ops ||
			nodes.length > 0 ||
			agents.size > 0,
	);

	return (
		<>
			<SidebarHeader heading="Agents" quiet />

			<SidebarSearch
				inputRef={filterField}
				open={filterOpen}
				value={filter}
				onChange={setFilter}
				onClose={() => setFilterOpen(false)}
				onArrowDown={() => list.current?.querySelector<HTMLElement>("[data-sidebar-row]")?.focus()}
				placeholder="Filter agents, projects, machines…"
				ariaLabel="Filter agents"
				inputAttrs={{ "data-rail-filter": "", "data-agent-filter": "" }}
			/>

			<div className="flex shrink-0 items-center gap-1 px-2 pb-1.5" data-group-by-bar="">
				<DropdownMenu modal={false}>
					<DropdownMenuTrigger
						type="button"
						aria-label={`Group agents by ${groupByLabel(prefs.view)}`}
						data-group-by-trigger=""
						data-group-by-current={prefs.view}
						{...tip(`Group agents by ${groupByLabel(prefs.view)}`)}
						className="inline-flex h-7 min-w-0 items-center gap-1 rounded-sm pr-1 pl-1.5 text-meta font-medium text-muted transition-colors duration-[120ms] outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph"
					>
						<span className="truncate">{SECTION_HEADING_LABELS[prefs.view]}</span>
						<ChevronDown {...uiIcon(14)} className="shrink-0 opacity-65" />
					</DropdownMenuTrigger>
					<DropdownMenuContent side="bottom" align="start" sideOffset={4} className="min-w-[164px]" data-group-by-menu="">
						{AGENT_GROUP_BY_OPTIONS.map((option) => (
							<DropdownMenuItem key={option.id} data-group-by-option={option.id} onClick={() => setPrefs({ view: option.id })}>
								<DropdownMenuIcon>{prefs.view === option.id ? <Icon name="check" {...uiIcon(14)} /> : null}</DropdownMenuIcon>
								<span className={cn(prefs.view === option.id && "font-medium text-ink")}>{option.label}</span>
							</DropdownMenuItem>
						))}
					</DropdownMenuContent>
				</DropdownMenu>

				<div className="ml-auto flex shrink-0 items-center gap-0.5">
					<ToolbarButton
						label={needsShown ? "Hide Needs you" : needsCount > 0 ? `Needs you (${needsCount})` : "Needs you"}
						tipText={needsShown ? "Hide Needs you" : needsCount > 0 ? `Needs you (${needsCount})` : "Needs you"}
						onClick={toggleNeeds}
						className="relative"
						attrs={{
							"aria-pressed": needsShown,
							"data-active": needsShown ? "true" : undefined,
							"data-rail-needs-filter": "",
							"data-needs-toggle": "",
						}}
					>
						<Bell {...uiIcon(14)} className="shrink-0" />
						{needsCount > 0 && (
							<span className="pointer-events-none absolute top-1 right-1 size-[6px] rounded-full bg-yellow-glyph" aria-hidden="true" />
						)}
					</ToolbarButton>
					{props.onOpenProjectManager && (
						<ToolbarButton
							label="Manage projects"
							tipText="Manage projects"
							onClick={() => props.onOpenProjectManager?.()}
							attrs={{ "data-open-project-manager": "" }}
						>
							<FolderCog {...uiIcon(14)} className="shrink-0" />
						</ToolbarButton>
					)}
					<ToolbarButton
						label="New Agent"
						tipText={newAgentEnabled ? "New Agent" : "Connect a machine to start an agent"}
						tipAction={newAgentEnabled ? "agent.new" : undefined}
						disabled={!newAgentEnabled}
						onClick={() => onNewThread?.()}
						attrs={{ "data-new-rpc-agent": "", "data-new-agent-offline": newAgentEnabled ? undefined : "true" }}
					>
						<SquarePen {...uiIcon(14)} className="shrink-0" />
					</ToolbarButton>
					{hasOptionsItems && (
						<IconButton
							label="Sidebar actions"
							variant="ghost"
							size="icon-xs"
							type="button"
							aria-haspopup="menu"
							aria-expanded={rowMenu.openFor === "Sidebar"}
							data-rail-view={prefs.view}
							data-rail-menu=""
							data-rail-add=""
							{...tip("Create or manage sidebar")}
							onClick={(e) => (rowMenu.openFor === "Sidebar" ? rowMenu.close() : onRailMenu(e.currentTarget))}
						>
							<Ellipsis {...uiIcon(14)} className="shrink-0" />
						</IconButton>
					)}
				</div>
			</div>

			<div
				ref={list}
				className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pt-0.5 pb-3"
				data-rail-list={prefs.view}
				data-tip-side="right"
				onPointerEnter={() => props.onHover(true)}
				onPointerLeave={() => props.onHover(false)}
				onContextMenu={(event) => {
					event.preventDefault();
					onSidebarBackgroundMenu(menuAtPointer(event));
				}}
			>
				{needsOpen && (recentsNeeds ? null : needsCount > 0 ? <PinnedNeedsYou {...viewProps} /> : <NeedsYouEmpty />)}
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
				{prefs.view !== "recents" && quietAgents.length > 0 && (
					<QuietSection viewProps={viewProps} agents={quietAgents} open={quietOpen} onOpenChange={setQuietOpen} />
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
	order: ReadonlyMap<string, number>;
	allAgents: readonly RailAgent[];
	botNameOf: (botId: string) => string | undefined;
	visibleAttentionItems: readonly AttentionItem[];
	activeNeedKey: string | undefined;
	renderAttentionRow: (item: AttentionItem, parent?: string) => ReactNode;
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
	pickAgentNodeForWorkspace: (workspace: WorkspaceSummary) => string | undefined;
	onSchedulePrefetch?: (nodeId: string, agentId: string) => void;
	onCancelPrefetch?: () => void;
	isCollapsed: (node: string, project: RailProject) => boolean;
	toggleProject: (node: string, project: RailProject) => void;
	fold: (key: string) => void;
	commitRename: (row: string, name: string | null) => void;
	renaming: Renaming;
	setRenaming: (row: Renaming) => void;
	filter: string;
};

const isFoldOpen = (props: ViewProps, key: string) => Boolean(props.filter) || !props.prefs.folded.includes(key);
const isActiveAgent = (props: ViewProps, agent: RailAgent | undefined): boolean =>
	Boolean(agent) && props.inbox.placements.get(agent!.key)?.section !== "quiet";
const filterAgents = (props: ViewProps) => props.allAgents.filter((agent) => isActiveAgent(props, agent) && shownByFilter(props, agent));

function ToolbarButton({
	label,
	tipText,
	tipAction,
	disabled,
	onClick,
	className,
	attrs,
	children,
}: {
	label: string;
	tipText: string;
	tipAction?: ActionId | undefined;
	disabled?: boolean | undefined;
	onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
	className?: string | undefined;
	attrs?: Record<string, string | boolean | undefined>;
	children: ReactNode;
}) {
	return (
		<IconButton
			label={label}
			variant="ghost"
			size="icon-xs"
			disabled={disabled}
			onClick={onClick}
			{...tip(tipText, tipAction)}
			className={className}
			{...attrs}
		>
			{children}
		</IconButton>
	);
}

function Chevron({ open }: { open: boolean }) {
	return (
		<ChevronRight
			{...uiIcon(14)}
			className={cn("shrink-0 text-subtle transition-transform duration-[140ms] motion-reduce:transition-none", open && "rotate-90")}
		/>
	);
}

interface GroupCardProps {
	label: string;
	open: boolean;
	row: string;
	parent?: string | undefined;
	icon: ReactNode;
	title: ReactNode;
	titleClassName?: string | undefined;
	titleAttrs?: Record<string, string>;
	tipText?: string | undefined;
	onToggle: () => void;
	onMenu?: ((at: MenuAt) => void) | undefined;
	headerOverride?: ReactNode;
	headerExtra?: ReactNode;
	restRight?: ReactNode;
	hoverActions?: ReactNode;
	sectionClassName?: string | undefined;
	sectionAttrs?: Record<string, string | undefined>;
	buttonAttrs?: Record<string, string | undefined>;
	buttonClassName?: string | undefined;
	children?: ReactNode;
}

function GroupCard({
	label,
	open,
	row,
	parent,
	icon,
	title,
	titleClassName = CARD_TITLE,
	titleAttrs,
	tipText,
	onToggle,
	onMenu,
	headerOverride,
	headerExtra,
	restRight,
	hoverActions,
	sectionClassName,
	sectionAttrs,
	buttonAttrs,
	buttonClassName,
	children,
}: GroupCardProps) {
	const inlineRestRight = Boolean(restRight && !headerOverride);
	return (
		<section aria-label={label} className={cn("ws-card", sectionClassName)} {...sectionAttrs} {...(onMenu ? contextMenuOnly(onMenu) : {})}>
			<div className="group relative">
				<div className="relative flex items-center gap-1">
					{headerOverride ?? (
						<Pressable
							type="button"
							aria-expanded={open}
							className={cn(
								CARD_HEADING_BTN,
								Boolean(hoverActions) && "group-has-[:focus-visible]:pr-[52px] group-hover:pr-[52px]",
								buttonClassName,
							)}
							{...(tipText ? tip(tipText) : {})}
							onClick={onToggle}
							{...(onMenu ? menuEvents(onMenu) : {})}
							data-sidebar-row={row}
							data-sidebar-parent={parent}
							{...buttonAttrs}
						>
							<Chevron open={open} />
							{icon}
							<span className={titleClassName} {...titleAttrs}>
								{title}
							</span>
							{headerExtra}
							{inlineRestRight && <span className={cn("ml-auto shrink-0", hoverActions && HOVER_HIDE)}>{restRight}</span>}
						</Pressable>
					)}
					{!inlineRestRight && restRight && (
						<div className="flex shrink-0 items-center gap-0.5 pr-1">
							<span className={cn(hoverActions && HOVER_HIDE)}>{restRight}</span>
						</div>
					)}
					{hoverActions && <span className={cn("absolute inset-y-0 right-1", HOVER_ACTIONS_CLASS)}>{hoverActions}</span>}
				</div>
			</div>
			{open && children}
		</section>
	);
}

function RailEmptyNotice({ filter, empty, showNoThreads = false }: { filter: string; empty: boolean; showNoThreads?: boolean }) {
	if (!empty) return null;
	if (filter)
		return (
			<p className="px-2 py-2 text-talk text-subtle" role="status" data-no-matches="">
				No threads match “{filter}”
			</p>
		);
	return showNoThreads ? (
		<p className="px-2 py-2 text-talk text-subtle" data-empty-threads="">
			No threads yet
		</p>
	) : null;
}

function NeedsYouEmpty() {
	return (
		<p className="px-2 py-2 text-talk text-subtle" role="status" data-no-needs-you="" data-needs-empty="">
			Nothing needs you
		</p>
	);
}

function QuietSection({
	viewProps,
	agents,
	open,
	onOpenChange,
}: {
	viewProps: ViewProps;
	agents: readonly RailAgent[];
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const multiNode = viewProps.nodes.length > 1;
	return (
		<Collapsible open={open} onOpenChange={onOpenChange} className="ws-card" data-quiet-section="">
			<CollapsibleTrigger
				type="button"
				data-sidebar-row="section:quiet"
				data-section-toggle="quiet"
				data-quiet-toggle=""
				className={SECTION_TOGGLE}
			>
				<Chevron open={open} />
				<span className="min-w-0 flex-1 truncate text-muted">Quiet ({agents.length})</span>
			</CollapsibleTrigger>
			<CollapsiblePanel keepMounted className="pb-1">
				<AgentRowList
					viewProps={viewProps}
					agents={agents}
					parent="section:quiet"
					ariaLabel="Quiet agents"
					className="space-y-0.5"
					showNodeBadge={multiNode}
					secondaryTagOf={compactProjectTag}
				/>
			</CollapsiblePanel>
		</Collapsible>
	);
}

function AgentRowList({
	viewProps,
	agents,
	parent,
	indent = "flat",
	id,
	ariaLabel,
	className = "space-y-0.5 p-1",
	showNodeBadge,
	secondaryTagOf,
}: {
	id?: string | undefined;
	viewProps: ViewProps;
	agents: readonly RailAgent[];
	parent: string;
	indent?: RowIndent;
	ariaLabel?: string | undefined;
	className?: string;
	showNodeBadge?: boolean | undefined;
	secondaryTagOf?: ((agent: RailAgent) => string | undefined) | undefined;
}) {
	return (
		<ul id={id} className={className} aria-label={ariaLabel}>
			{agents.map((agent) => {
				const placement = viewProps.inbox.placements.get(agent.key);
				return placement ? (
					<AgentRow
						key={agent.key}
						{...viewProps}
						agent={agent}
						placement={placement}
						parent={parent}
						indent={indent}
						showNodeBadge={showNodeBadge}
						secondaryTag={secondaryTagOf?.(agent)}
					/>
				) : null;
			})}
		</ul>
	);
}

function CardMoreButton({
	label,
	rowKey,
	onClick,
	attrs = { "data-card-more": "" },
}: {
	label: string;
	rowKey: string;
	onClick: (button: HTMLElement) => void;
	attrs?: Record<string, string>;
}) {
	return (
		<RailActionButton label={label} rowKey={rowKey} onClick={onClick} hasPopup attrs={attrs}>
			<Ellipsis {...uiIcon(14)} className="shrink-0" />
		</RailActionButton>
	);
}

function NewThreadButton({
	label,
	rowKey,
	onClick,
	attrs,
}: {
	label: string;
	rowKey: string;
	onClick: () => void;
	attrs: Record<string, string>;
}) {
	return (
		<RailActionButton label={label} rowKey={rowKey} onClick={onClick} attrs={attrs}>
			<Plus {...uiIcon(14)} className="shrink-0" />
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
	return name
		? sanitize(name)
		: agent.where
				?.split(" · ")
				.map((s) => s.trim())
				.filter(Boolean)
				.at(-1);
}

function RunningCountPill({ count }: { count: number }) {
	if (count <= 0) return null;
	return (
		<span
			className="inline-flex shrink-0 items-center gap-1 rounded-full bg-blue-soft px-1.5 py-0.5 text-meta font-medium text-blue tnum"
			data-running-count={count}
		>
			<span className="size-1.5 rounded-full bg-blue-glyph" aria-hidden="true" />
			{count}
		</span>
	);
}

function shownByFilter(props: ViewProps, agent: RailAgent | undefined): boolean {
	return Boolean(agent) && (!props.filter || agentMatches(agent!, props.filter));
}

const SECTION_TOGGLE =
	"flex h-7 w-full items-center gap-1.5 rounded-sm px-2 text-left text-meta font-medium text-subtle transition-colors duration-[120ms] hover:bg-hover hover:text-ink";

/** The same amber dot and number as the Bots row of `ActivityRail`. */
function NeedsCount({ count }: { count: number }) {
	return (
		<span className="flex shrink-0 items-center gap-1.5 text-meta font-medium text-yellow tnum" data-needs-count="">
			<span className="size-1.5 shrink-0 rounded-full bg-yellow-glyph" aria-hidden="true" />
			{count}
		</span>
	);
}

type UnifiedNeedItem =
	| { kind: "agent"; key: string; waitSince: number; agent: RailAgent }
	| { kind: "attention"; key: string; waitSince: number; item: AttentionItem };

function mergeUnifiedNeeds(agents: readonly RailAgent[], attentionItems: readonly AttentionItem[], inbox: Inbox): UnifiedNeedItem[] {
	const agentEntries: UnifiedNeedItem[] = agents.map((agent) => ({
		kind: "agent",
		key: agent.key,
		waitSince: inbox.placements.get(agent.key)?.since ?? agent.agent.createdAt ?? 0,
		agent,
	}));
	if (attentionItems.length === 0) return agentEntries;
	const attentionEntries: UnifiedNeedItem[] = attentionItems.map((item) => ({
		kind: "attention",
		key: `attention:${item.itemId}`,
		waitSince: item.createdAt,
		item,
	}));
	return [...agentEntries, ...attentionEntries].sort((a, b) => a.waitSince - b.waitSince || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

interface NeedsFold<T> {
	shown: readonly T[];
	/** Undefined when nothing is hidden, open or closed. */
	more: { hidden: number; open: boolean; toggle: () => void; listId: string; button: RefObject<HTMLButtonElement | null> } | undefined;
}

/** Folds all but the first few that need the owner. Opening moves the focus to the first row that came in. */
function useNeedsFold<T extends { key: string }>(needs: readonly T[], selected: string | undefined): NeedsFold<T> {
	const [open, setOpen] = useState(false);
	const button = useRef<HTMLButtonElement>(null);
	const listId = useId();
	const toggled = useRef(false);
	const short = new Set(
		shortNeeds(
			needs.map((item) => item.key),
			selected,
		),
	);
	const hidden = needs.length - short.size;
	const firstHidden = needs.findIndex((item) => !short.has(item.key));
	useLayoutEffect(() => {
		if (!toggled.current) return;
		toggled.current = false;
		if (open) document.getElementById(listId)?.children[firstHidden]?.querySelector<HTMLElement>("[data-sidebar-row]")?.focus();
		else button.current?.scrollIntoView({ block: "nearest" });
	}, [open, firstHidden, listId]);
	const toggle = () => {
		toggled.current = true;
		setOpen(!open);
	};
	return {
		shown: open ? needs : needs.filter((item) => short.has(item.key)),
		more: hidden > 0 ? { hidden, open, toggle, listId, button } : undefined,
	};
}

function NeedsMoreRow({
	more,
	parent,
	hasAttention = false,
}: {
	more: NeedsFold<unknown>["more"];
	parent?: string;
	hasAttention?: boolean;
}) {
	if (!more) return null;
	const noun = hasAttention
		? more.hidden === 1
			? "item that needs"
			: "items that need"
		: more.hidden === 1
			? "agent that needs"
			: "agents that need";
	return (
		<Pressable
			ref={more.button}
			type="button"
			aria-expanded={more.open}
			aria-controls={more.listId}
			onClick={more.toggle}
			aria-label={
				more.open ? (hasAttention ? "Fewer items that need you" : "Fewer agents that need you") : `${more.hidden} more ${noun} you`
			}
			data-sidebar-row="needs-more"
			data-sidebar-parent={parent}
			data-needs-more=""
			className={cn("mt-0.5 flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-meta text-subtle ws-nav-row", RING_INSIDE)}
		>
			<span className="inline-flex size-3 shrink-0 items-center justify-center">
				<Chevron open={more.open} />
			</span>
			{more.open ? "Fewer" : `${more.hidden} more`}
		</Pressable>
	);
}

function NeedsSection(
	props: ViewProps & {
		needs: readonly RailAgent[];
		showNodeBadge: boolean;
		secondaryTagOf: ((agent: RailAgent) => string | undefined) | undefined;
	},
) {
	const { needs, visibleAttentionItems, showNodeBadge, secondaryTagOf, prefs, setPrefs, filter, inbox } = props;
	const unified = useMemo(() => mergeUnifiedNeeds(needs, visibleAttentionItems, inbox), [needs, visibleAttentionItems, inbox]);
	const { shown, more } = useNeedsFold(unified, props.activeNeedKey);
	const open = Boolean(filter) || !prefs.collapsed.includes("needs");
	const id = "section:needs";
	const hasAttention = visibleAttentionItems.length > 0;
	return (
		<section aria-label={SECTION_LABELS.needs} data-rail-section="needs" className={cn("overflow-hidden ws-card", NEEDS_GROUND)}>
			<Pressable
				type="button"
				aria-expanded={open}
				onClick={() => setPrefs({ collapsed: toggled(prefs.collapsed, "needs") })}
				data-sidebar-row={id}
				data-section-toggle="needs"
				className={SECTION_TOGGLE}
			>
				<Chevron open={open} />
				<span className="flex-1 truncate text-muted">{SECTION_LABELS.needs}</span>
				<NeedsCount count={unified.length} />
			</Pressable>
			{open && (
				<div className="p-1">
					<ul id={more?.listId} className="space-y-0.5">
						{shown.map((entry) => {
							if (entry.kind === "attention") return props.renderAttentionRow(entry.item, id);
							const placement = inbox.placements.get(entry.agent.key);
							return placement ? (
								<AgentRow
									key={entry.key}
									{...props}
									agent={entry.agent}
									placement={placement}
									parent={id}
									indent="flat"
									showNodeBadge={showNodeBadge}
									secondaryTag={secondaryTagOf?.(entry.agent)}
								/>
							) : null;
						})}
					</ul>
					<NeedsMoreRow more={more} parent={id} hasAttention={hasAttention} />
				</div>
			)}
		</section>
	);
}

function StatusView(props: ViewProps) {
	const { inbox, prefs, setPrefs, filter, nodes, visibleAttentionItems } = props;
	const multiNode = nodes.length > 1;
	const secondaryTagOf = !multiNode ? compactProjectTag : undefined;
	const matching =
		SECTIONS.reduce(
			(count, section) => count + inbox.layout[section].filter((key) => shownByFilter(props, props.agents.get(key))).length,
			0,
		) + visibleAttentionItems.length;
	return (
		<>
			<NodeStrip {...props} />
			<RailEmptyNotice filter={filter} empty={matching === 0} showNoThreads />
			{SECTIONS.map((section) => {
				const sectionAgents = inbox.layout[section]
					.map((key) => props.agents.get(key))
					.filter((a): a is RailAgent => shownByFilter(props, a));
				if (section === "needs") {
					if (sectionAgents.length === 0 && visibleAttentionItems.length === 0) return null;
					return <NeedsSection key={section} {...props} needs={sectionAgents} showNodeBadge={multiNode} secondaryTagOf={secondaryTagOf} />;
				}
				if (sectionAgents.length === 0) return null;
				const open = Boolean(filter) || !prefs.collapsed.includes(section);
				const id = `section:${section}`;
				return (
					<section key={section} aria-label={SECTION_LABELS[section]} data-rail-section={section} className="overflow-hidden ws-card">
						<Pressable
							type="button"
							aria-expanded={open}
							onClick={() => setPrefs({ collapsed: toggled(prefs.collapsed, section) })}
							data-sidebar-row={id}
							data-section-toggle={section}
							className={SECTION_TOGGLE}
						>
							<Chevron open={open} />
							<span className="flex-1 truncate text-muted">{SECTION_LABELS[section]}</span>
							<span className="shrink-0 font-normal text-subtle tnum">{sectionAgents.length}</span>
						</Pressable>
						{open && (
							<AgentRowList
								viewProps={props}
								agents={sectionAgents}
								parent={id}
								showNodeBadge={multiNode}
								secondaryTagOf={secondaryTagOf}
							/>
						)}
					</section>
				);
			})}
		</>
	);
}

function NodeStrip({ nodes, currentNode, onNode, onNodeMenu }: ViewProps) {
	if (!nodes.some((v) => nodeLinkState(v) !== "online")) return null;
	return (
		<nav className="flex flex-wrap items-center gap-1 border-b border-line/60 pb-2" aria-label="Nodes" data-node-strip="">
			{nodes.map((view) => {
				const state = nodeLinkState(view);
				const current = view.info.id === currentNode;
				const showText = state !== "online" && state !== "offline";
				return (
					<Pressable
						key={view.info.id}
						type="button"
						aria-current={current ? "page" : undefined}
						data-active={current ? "true" : undefined}
						className={cn(
							"flex h-6 max-w-full items-center gap-1.5 rounded-sm px-1.5 text-meta ws-nav-row",
							current ? "font-medium text-ink" : "text-muted hover:text-ink",
						)}
						{...tip(`${view.info.name}: ${NODE_STATE_LABELS[state]}${view.info.host ? ` (${view.info.host})` : ""}`)}
						onClick={() => onNode(view.info.id)}
						{...menuEvents((at) => onNodeMenu(view.info.id, at, false))}
						data-node={view.info.id}
						data-node-state={state}
					>
						<NodeGlyph state={state} labelled={showText} />
						<span className="max-w-[108px] truncate">{view.info.name}</span>
						{showText && <span className="shrink-0 text-subtle">{NODE_STATE_LABELS[state]}</span>}
					</Pressable>
				);
			})}
		</nav>
	);
}

/** What the tip of a session says, one line each: its name, actor (when bot-controlled), what it waits for, branch and machine, and its path once. */
function sessionTip(
	agent: RailAgent,
	attention: string | undefined,
	nodeLabel: string,
	home: string,
	botNameOf?: (botId: string) => string | undefined,
): string {
	const cwd = railItemCwd(agent);
	const path = homePath(cwd, home);
	const place = agent.where?.split(" · ").filter((part) => part !== path && part !== cwd) ?? [];
	const actor = deriveAgentActor(agent.agent, botNameOf);
	const actorLine = actor.kind === "bot" ? formatActorDescription(actor) : undefined;
	return [
		railItemLabel(agent),
		actorLine,
		attention,
		unreadBesideCutOff(agent.agent, agent.unread),
		[...place, nodeLabel].join(" · "),
		path,
	]
		.filter(Boolean)
		.join("\n");
}

function PinnedNeedsYou(props: ViewProps) {
	const { inbox, agents, selected, onAgent, onRowMenu, nodes, visibleAttentionItems } = props;
	const needs = [...inbox.layout.needs, ...inbox.layout.failed]
		.map((key) => agents.get(key))
		.filter((a): a is RailAgent => shownByFilter(props, a));
	const unified = useMemo(() => mergeUnifiedNeeds(needs, visibleAttentionItems, inbox), [needs, visibleAttentionItems, inbox]);
	const { shown, more } = useNeedsFold(unified, props.activeNeedKey);
	if (unified.length === 0) return null;
	const multiNode = nodes.length > 1;
	const hasAttention = visibleAttentionItems.length > 0;
	return (
		<section aria-label="Needs you" className={NEEDS_GROUND} data-pinned-needs-you="">
			<div className="flex h-7 items-center justify-between gap-2 px-2">
				<span className="text-meta font-medium text-muted">Needs you</span>
				<NeedsCount count={unified.length} />
			</div>
			<ul id={more?.listId} className="mt-0.5 space-y-0.5">
				{shown.map((entry) => {
					if (entry.kind === "attention") return props.renderAttentionRow(entry.item);
					const { agent } = entry;
					const { key } = agent;
					const placement = inbox.placements.get(key);
					if (!placement) return null;
					const target = agent.agent;
					const current = key === selected;
					const attention = attentionText(target, placement, inbox.now) ?? NEED_LABELS[needKind(target)];
					const tag = multiNode ? agent.node.info.name : compactProjectTag(agent);
					return (
						<li key={key} className="ws-row group relative">
							<Pressable
								type="button"
								aria-current={current ? "true" : undefined}
								data-active={current ? "true" : undefined}
								className={cn("flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left ws-nav-row", RING_INSIDE)}
								{...tip(sessionTip(agent, attention, agent.node.info.name, props.homeOf(agent.node.info.id)))}
								onClick={() => onAgent(key)}
								{...menuEvents((at) => onRowMenu(key, at))}
								data-sidebar-row={`needs:${key}`}
								data-pinned-needs-row={railItemId(agent)}
							>
								<ThreadGlyph mark={sectionMark(placement.section, target, placement.stale)} />
								<span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">{railItemLabel(agent)}</span>
								{tag && <span className={cn(ROW_TAG_ROOM, current ? ROW_TAG_PILL_ACTIVE : ROW_TAG_PILL)}>{tag}</span>}
								<span className="shrink-0 text-meta text-subtle tnum" data-status-slot="">
									<StatusSlot placement={placement} now={inbox.now} />
								</span>
							</Pressable>
						</li>
					);
				})}
			</ul>
			<NeedsMoreRow more={more} hasAttention={hasAttention} />
		</section>
	);
}

function WorkspaceGroupView(props: ViewProps) {
	const {
		nodes,
		order,
		inbox,
		fold,
		filter,
		workspaces = [],
		agentWorkspaceOverrides,
		onCreateWorkspace,
		onOpenWorkspaceChatroom,
		onWorkspaceMenu,
	} = props;
	const matchingAgents = filterAgents(props);
	const { groups, ungrouped } = useMemo(
		() => groupAgentsByWorkspace(matchingAgents, workspaces, order, agentWorkspaceOverrides),
		[matchingAgents, workspaces, order, agentWorkspaceOverrides],
	);
	const lower = filter.toLowerCase();
	const visibleGroups = filter
		? groups.filter(
				(g) => g.agents.length > 0 || g.workspace.name.toLowerCase().includes(lower) || g.workspace.roomName.toLowerCase().includes(lower),
			)
		: groups;
	const multiNode = nodes.length > 1;
	const ungroupedOpen = isFoldOpen(props, "ws:ungrouped");
	const secondaryTagOf = !multiNode ? compactProjectTag : undefined;

	return (
		<>
			<NodeStrip {...props} />
			<RailEmptyNotice filter={filter} empty={visibleGroups.length === 0 && ungrouped.length === 0} />
			{!filter && workspaces.length === 0 && (
				<div className="rounded-sm border border-line p-3 text-meta text-subtle" data-no-workspaces="">
					<p className="mb-1.5 leading-relaxed">Organize coding agents across repositories into Workspaces with dedicated chatrooms.</p>
					{onCreateWorkspace && (
						<Pressable
							type="button"
							onClick={onCreateWorkspace}
							data-empty-create-workspace=""
							className="font-medium text-accent hover:underline"
						>
							Create Workspace…
						</Pressable>
					)}
				</div>
			)}
			{visibleGroups.map(({ workspace, agents: members, activeMemberCount }) => {
				const foldKey = `ws:${workspace.id}`;
				const hasMembers = members.length > 0;
				const open = hasMembers && isFoldOpen(props, foldKey);
				const row = `workspace:${workspace.id}`;
				const running = countRunning(members, inbox);
				const distinctRepos = new Set(members.map((m) => m.agent?.projectKey || m.agent?.projectRoot || m.place).filter(Boolean)).size;
				const unreadDot = workspace.unreadCount > 0 && (
					<span
						className="size-[6px] shrink-0 rounded-full bg-accent"
						aria-label={`${workspace.unreadCount} unread in ${workspace.roomName}`}
						data-workspace-unread=""
					/>
				);
				const targetNode = props.pickAgentNodeForWorkspace(workspace);
				const canCreateAgent = Boolean(targetNode && props.ops?.newRpcAgent);
				const hoverCount = (onOpenWorkspaceChatroom ? 1 : 0) + (canCreateAgent ? 1 : 0) + 1;
				const foldedStrongest =
					!open && hasMembers ? strongestSection(members.map((a) => inbox.placements.get(a.key)?.section ?? "quiet")) : undefined;
				const workspaceTip = [
					workspace.name,
					workspace.roomName,
					`${activeMemberCount} ${activeMemberCount === 1 ? "agent" : "agents"}`,
					distinctRepos > 0 ? `${distinctRepos} ${distinctRepos === 1 ? "repo" : "repos"}` : undefined,
					running > 0 ? `${running} running` : undefined,
				]
					.filter(Boolean)
					.join(" · ");
				const restRight =
					unreadDot || foldedStrongest || running > 0 || activeMemberCount > 0 ? (
						<span className="inline-flex shrink-0 items-center gap-1.5">
							{unreadDot}
							{foldedStrongest ? (
								<ThreadGlyph mark={STRONGEST_MARK[foldedStrongest]} />
							) : running > 0 ? (
								<span
									className="size-1.5 shrink-0 rounded-full bg-blue-glyph"
									aria-label={`${running} running`}
									data-running-count={running}
								/>
							) : null}
							{activeMemberCount > 0 && (
								<span className={cn("text-meta tnum", running > 0 ? "font-medium text-blue" : "text-subtle")} data-workspace-count="">
									{activeMemberCount}
								</span>
							)}
						</span>
					) : undefined;
				return (
					<GroupCard
						key={workspace.id}
						label={workspace.name}
						open={open}
						row={row}
						sectionClassName="ws-tree-group"
						icon={<Layers {...uiIcon(14)} className="shrink-0 text-subtle transition-colors group-hover:text-muted" />}
						title={workspace.name}
						titleAttrs={{ "data-workspace-name": "" }}
						tipText={workspaceTip}
						onToggle={() => {
							if (hasMembers) fold(foldKey);
						}}
						onMenu={(at) => onWorkspaceMenu(workspace, at)}
						sectionAttrs={{ "data-workspace-group": workspace.id, "data-workspace-slug": workspace.slug }}
						buttonClassName={hoverCount >= 3 ? "group-has-[:focus-visible]:pr-[76px] group-hover:pr-[76px]" : undefined}
						buttonAttrs={{ "data-workspace-heading": workspace.id }}
						restRight={restRight}
						hoverActions={
							<>
								{onOpenWorkspaceChatroom && (
									<RailActionButton
										label={`Open ${workspace.name} chatroom`}
										tipText={`Open ${workspace.roomName}`}
										rowKey={row}
										onClick={() => onOpenWorkspaceChatroom(workspace)}
										attrs={{ "data-workspace-open-chatroom": workspace.id }}
									>
										<MessageSquare {...uiIcon(14)} className="shrink-0" />
									</RailActionButton>
								)}
								{canCreateAgent && (
									<NewThreadButton
										label={`New Agent in ${workspace.name}`}
										rowKey={row}
										onClick={() => props.ops!.newRpcAgent!(targetNode!, OTHER, { workspaceId: workspace.id })}
										attrs={{ "data-workspace-new-thread": workspace.id }}
									/>
								)}
								<CardMoreButton
									label={`${workspace.name} actions`}
									rowKey={row}
									onClick={(btn) => onWorkspaceMenu(workspace, menuBelow(btn))}
									attrs={{ "data-workspace-more": workspace.id }}
								/>
							</>
						}
					>
						{hasMembers && (
							<div className={TREE_BRANCH_LIST}>
								<AgentRowList
									viewProps={props}
									agents={members}
									parent={row}
									ariaLabel={`Agents in ${workspace.name}`}
									className="space-y-0.5"
									showNodeBadge={multiNode}
									secondaryTagOf={secondaryTagOf}
								/>
							</div>
						)}
					</GroupCard>
				);
			})}
			{ungrouped.length > 0 && (
				<GroupCard
					label="Ungrouped"
					open={ungroupedOpen}
					row="workspace:ungrouped"
					title="Ungrouped"
					sectionClassName="ws-tree-group"
					icon={<Folder {...uiIcon(14)} className="shrink-0 text-subtle opacity-75" />}
					titleClassName="min-w-0 flex-1 truncate text-ui font-medium text-muted"
					onToggle={() => fold("ws:ungrouped")}
					onMenu={(at) => props.onUngroupedWorkspaceMenu(at)}
					sectionAttrs={{ "data-workspace-group": "ungrouped" }}
					headerExtra={<FoldedSummary list={ungrouped} inbox={inbox} open={ungroupedOpen} />}
					restRight={ungroupedOpen ? <span className="text-meta text-subtle tnum">{ungrouped.length}</span> : undefined}
				>
					<div className={TREE_BRANCH_LIST}>
						<AgentRowList
							viewProps={props}
							agents={ungrouped}
							parent="workspace:ungrouped"
							ariaLabel="Ungrouped agents"
							className="space-y-0.5"
							showNodeBadge={multiNode}
							secondaryTagOf={secondaryTagOf}
						/>
					</div>
				</GroupCard>
			)}
		</>
	);
}

function MachineGroupView(props: ViewProps) {
	const { nodes, order, inbox, fold, filter, currentNode, onNode, onNodeMenu, ops, railNodeOf } = props;
	const matchingAgents = filterAgents(props);
	const groups = useMemo(() => groupAgentsByMachine(nodes, matchingAgents, order), [nodes, matchingAgents, order]);
	const visibleGroups = filter
		? groups.filter((g) => g.agents.length > 0 || g.node.info.name.toLowerCase().includes(filter.toLowerCase()))
		: groups;

	return (
		<>
			<RailEmptyNotice filter={filter} empty={visibleGroups.length === 0} />
			{visibleGroups.map(({ node: view, agents: list }) => {
				const nodeId = view.info.id;
				const state = nodeLinkState(view);
				const foldKey = `machine:${nodeId}`;
				const hasAgents = list.length > 0;
				const open = hasAgents && isFoldOpen(props, foldKey);
				const row = `node:${nodeId}`;
				const repoCount = railNodeOf(nodeId)?.projects.length ?? view.checkouts?.length;
				const running = countRunning(list, inbox);
				const durationLabel = formatNodeDuration(view, state, inbox.now);
				const welcome = view.link.kind === "ready" ? view.link.welcome : undefined;
				const version = welcome?.version ?? view.info.version;
				const distinctHost =
					view.info.host && view.info.host.trim().toLowerCase() !== view.info.name.trim().toLowerCase() ? view.info.host : undefined;
				const online = state === "online";
				const canCreateThread = Boolean(online && ops?.can(nodeId, "agent") && ops.newRpcAgent);
				const machineTip = [
					view.info.name,
					distinctHost ? sanitize(distinctHost) : undefined,
					NODE_STATE_LABELS[state],
					repoCount !== undefined && repoCount > 0 ? `${repoCount} ${repoCount === 1 ? "repo" : "repos"}` : undefined,
					durationLabel,
					version ? `v${sanitize(version)}` : undefined,
				]
					.filter(Boolean)
					.join(" · ");
				const restRight = !online ? (
					<span
						className={cn("text-meta", state === "error" ? "rounded-xs bg-red-soft px-1.5 py-px font-medium text-red" : "text-subtle")}
						data-machine-status-pill={state}
					>
						{NODE_STATE_LABELS[state]}
					</span>
				) : open ? (
					running > 0 ? (
						<RunningCountPill count={running} />
					) : (
						<span className="text-meta text-subtle tnum">{list.length}</span>
					)
				) : undefined;
				return (
					<GroupCard
						key={nodeId}
						label={view.info.name}
						open={open}
						row={row}
						title={view.info.name}
						icon={<NodeGlyph state={state} labelled={!online} />}
						tipText={machineTip}
						onToggle={() => {
							if (hasAgents) fold(foldKey);
							onNode(nodeId);
						}}
						onMenu={ops ? (at) => onNodeMenu(nodeId, at, true, foldKey) : undefined}
						sectionClassName="ws-tree-group"
						sectionAttrs={{ "data-machine-group": nodeId, "data-node-projects": nodeId, "data-node-state": state }}
						buttonClassName={online && canCreateThread ? "group-has-[:focus-visible]:pr-[76px] group-hover:pr-[76px]" : undefined}
						buttonAttrs={{ "aria-current": nodeId === currentNode ? "page" : undefined, "data-node": nodeId, "data-node-state": state }}
						headerExtra={online ? <FoldedSummary list={list} inbox={inbox} open={open} /> : undefined}
						restRight={restRight}
						hoverActions={
							ops && (
								<>
									{online && (
										<RailActionButton
											label={`Add repository on ${view.info.name}`}
											rowKey={row}
											onClick={() => ops.addCheckout(nodeId)}
											attrs={{ "data-machine-add-checkout": nodeId }}
										>
											<FolderPlus {...uiIcon(14)} className="shrink-0" />
										</RailActionButton>
									)}
									{canCreateThread && (
										<NewThreadButton
											label={`New thread on ${view.info.name}`}
											rowKey={row}
											onClick={() => ops.newRpcAgent!(nodeId, OTHER)}
											attrs={{ "data-machine-new-thread": nodeId }}
										/>
									)}
									<CardMoreButton
										label={`${view.info.name} actions`}
										rowKey={row}
										onClick={(btn) => onNodeMenu(nodeId, menuBelow(btn), true, foldKey)}
									/>
								</>
							)
						}
					>
						{hasAgents && (
							<div className={TREE_BRANCH_LIST}>
								<AgentRowList
									viewProps={props}
									agents={list}
									parent={row}
									ariaLabel={`Agents on ${view.info.name}`}
									className="space-y-0.5"
									secondaryTagOf={compactProjectTag}
								/>
							</div>
						)}
					</GroupCard>
				);
			})}
			{props.onAddNode && !filter && (
				<Button
					variant="outline"
					size="sm"
					type="button"
					onClick={props.onAddNode}
					data-machine-add-cta=""
					className="mt-1 flex h-7 w-full items-center justify-center gap-1.5 rounded-sm border border-dashed border-line-strong px-3 text-ui font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
				>
					<Monitor {...uiIcon(14)} className="shrink-0" />
					<span>Add machine</span>
				</Button>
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
			<NodeStrip {...props} />
			<RailEmptyNotice filter={filter} empty={groups.length === 0} showNoThreads />
			{groups.map((group) => {
				const row = `dir:${group.key}`;
				const open = isFoldOpen(props, row);
				const running = countRunning(group.agents, inbox);
				const firstPlace = group.agents[0]?.place;
				const resolvedPlace = firstPlace && firstPlace !== OTHER ? firstPlace : OTHER;
				const branch = firstPlace && firstPlace !== OTHER ? railNodeOf(group.nodeId)?.places.get(firstPlace)?.worktree.branch : undefined;
				const canStartInDir = Boolean(props.ops?.connected(group.nodeId) && props.ops.can(group.nodeId, "agent") && props.ops.newRpcAgent);
				const dirMetaBadge =
					running > 0 ? (
						<RunningCountPill count={running} />
					) : branch && !isDefaultBranch(branch) ? (
						<span className="block max-w-14 shrink-0 truncate font-mono @min-[280px]/sidebar:max-w-[84px] text-meta text-subtle">
							{sanitize(branch)}
						</span>
					) : multiNode ? (
						<span className="max-w-[76px] shrink-0 truncate text-meta text-subtle">{group.nodeName}</span>
					) : (
						<span className="text-meta text-subtle tnum">{group.agents.length}</span>
					);
				const dirTip = [group.cwd, branch ? sanitize(branch) : undefined, group.nodeName].filter(Boolean).join(" · ");
				return (
					<GroupCard
						key={group.key}
						label={group.label}
						open={open}
						row={row}
						sectionClassName="ws-tree-group"
						icon={<Folder {...uiIcon(14)} className="shrink-0 text-subtle transition-colors group-hover:text-muted" />}
						title={group.label}
						titleClassName="min-w-0 flex-1 truncate font-mono text-meta font-medium text-ink"
						titleAttrs={{ "data-directory-label": "" }}
						tipText={dirTip}
						onToggle={() => fold(row)}
						onMenu={(at) => props.onDirectoryMenu(group, at)}
						sectionAttrs={{ "data-directory-group": group.key, "data-directory-cwd": group.cwd }}
						headerExtra={<FoldedSummary list={group.agents} inbox={inbox} open={open} />}
						restRight={open ? dirMetaBadge : undefined}
						hoverActions={
							<>
								{canStartInDir && (
									<NewThreadButton
										label={`New Agent in ${group.label}`}
										rowKey={row}
										onClick={() => props.ops!.newRpcAgent!(group.nodeId, resolvedPlace, { cwd: group.cwd })}
										attrs={{ "data-directory-new-thread": group.cwd }}
									/>
								)}
								<CardMoreButton
									label={`${group.label} actions`}
									rowKey={row}
									onClick={(btn) => props.onDirectoryMenu(group, menuBelow(btn))}
								/>
							</>
						}
					>
						<div className={TREE_BRANCH_LIST}>
							<AgentRowList
								viewProps={props}
								agents={group.agents}
								parent={row}
								ariaLabel={`Agents in ${group.label}`}
								className="space-y-0.5"
							/>
						</div>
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
				<WorkingRing size={14} className="text-subtle" />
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
	label,
	tipText,
	rowKey,
	onClick,
	action,
	hasPopup = false,
	slim = false,
	attrs,
	children,
}: {
	label: string;
	tipText?: string;
	rowKey: string;
	onClick: (button: HTMLElement) => void;
	action?: string;
	hasPopup?: boolean /** Two of them fit in the end of a session's row. */;
	slim?: boolean;
	attrs?: Record<string, string>;
	children: ReactNode;
}) {
	return (
		<IconButton
			label={label}
			variant="ghost"
			size="icon-xs"
			tabIndex={-1}
			aria-haspopup={hasPopup ? "menu" : undefined}
			{...tip(tipText ?? label)}
			onClick={(event) => {
				event.stopPropagation();
				onClick(event.currentTarget);
			}}
			className={slim ? "w-5" : undefined}
			data-sidebar-action-for={rowKey}
			{...(action ? { "data-row-action": action } : {})}
			{...attrs}
		>
			{children}
		</IconButton>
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
	const marks = [worktree.detached && "detached", worktree.locked && "locked", worktree.prunable && "prunable"].filter((m): m is string =>
		Boolean(m),
	);
	return (
		<>
			{marks.map((mark) => (
				<span key={mark} className="ml-1.5 text-meta text-subtle" {...tip(MARK_TIPS[mark])} data-worktree-mark={mark}>
					{mark}
				</span>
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
			if (!isActiveAgent(props, agent)) continue;
			const nodeId = agent.node.info.id;
			let byPlace = map.get(nodeId);
			if (!byPlace) map.set(nodeId, (byPlace = new Map()));
			const list = byPlace.get(agent.place);
			if (list) list.push(agent);
			else byPlace.set(agent.place, [agent]);
		}
		return map;
	}, [allAgents, order, props]);

	const groups = useMemo(
		() => groupAgentsByProject(nodes, allAgents, railNodeOf, order, opt({ nodeId: currentNode, place: currentPlace })),
		[nodes, allAgents, railNodeOf, order, currentNode, currentPlace],
	);

	const lowerFilter = filter.toLowerCase();
	const visibleGroups = useMemo(() => {
		const singleNodeAgentsOf = (g: ProjectGroupItem): RailAgent[] => {
			if (!g.singleNodeProject) return [];
			const byPlace = byPlaceByNode.get(g.singleNodeProject.nodeId);
			if (!byPlace) return [];
			return g.singleNodeProject.project.checkouts.flatMap(({ worktrees }) => worktrees.flatMap((wt) => byPlace.get(wt.place) ?? []));
		};
		const matchesProjectText = (g: ProjectGroupItem): boolean =>
			g.displayName.toLowerCase().includes(lowerFilter) ||
			g.projectKey.toLowerCase().includes(lowerFilter) ||
			Boolean(g.repository?.toLowerCase().includes(lowerFilter)) ||
			Boolean(g.singleNodeProject && projectMatches(g.singleNodeProject.project, filter)) ||
			Boolean(g.railProjects?.some(({ project }) => projectMatches(project, filter)));

		if (filter) {
			const candidates = (g: ProjectGroupItem): RailAgent[] => (g.singleNodeProject ? [...g.agents, ...singleNodeAgentsOf(g)] : g.agents);
			return groups.filter((g) => matchesProjectText(g) || candidates(g).some((agent) => shownByFilter(props, agent)));
		}
		return groups;
	}, [byPlaceByNode, groups, filter, lowerFilter, props]);

	const shownSingleNodeIds = useMemo(
		() => new Set(groups.flatMap((g) => (g.singleNodeProject ? [`${g.singleNodeProject.nodeId}\n${g.singleNodeProject.project.id}`] : []))),
		[groups],
	);

	const shownNodeRepos = useMemo(() => {
		const set = new Set<string>();
		for (const g of groups) {
			if (!g.repository) continue;
			for (const a of g.agents) set.add(`${a.node.info.id}\n${g.repository}`);
		}
		return set;
	}, [groups]);

	const nodesWithAgents = useMemo(() => {
		const set = new Set<string>();
		for (const a of allAgents) set.add(a.node.info.id);
		return set;
	}, [allAgents]);

	const renderProjectBlock = (
		nodeId: string,
		project: RailProject,
		extra: { displayName?: string; qualifier?: string; projectKey?: string } = {},
	) => (
		<ProjectBlock
			key={`${nodeId}\n${project.id}`}
			{...props}
			{...extra}
			node={nodeId}
			home={homeOf(nodeId)}
			project={project}
			showNodeBadge={multiNode}
			byPlace={byPlaceByNode.get(nodeId) ?? new Map<string, RailAgent[]>()}
			active={nodeId === currentNode ? currentPlace : undefined}
		/>
	);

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

	const soleNode = nodes.length === 1 ? nodes[0] : undefined;
	const hasProjectsAbove = visibleGroups.length + otherCards.length > 0;
	const projectContent = (
		<>
			<RailEmptyNotice filter={filter} empty={!hasProjectsAbove} />
			{visibleGroups.map((group) =>
				group.singleNodeProject ? (
					renderProjectBlock(group.singleNodeProject.nodeId, group.singleNodeProject.project, {
						displayName: group.displayName,
						projectKey: group.projectKey,
						...opt({ qualifier: group.qualifier }),
					})
				) : (
					<CanonicalProjectBlock
						key={group.projectKey}
						{...props}
						group={group}
						byPlaceByNode={byPlaceByNode}
						showNodeBadge={group.nodeIds.length > 1}
						multiNode={multiNode}
					/>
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
							(p) => !shownSingleNodeIds.has(`${nodeId}\n${p.id}`) && !(p.repository && shownNodeRepos.has(`${nodeId}\n${p.repository}`)),
						);
				const nodeMeta = (
					<>
						{ready && !rail && (
							<p className="px-2 py-1.5 text-talk text-subtle" role="status">
								Listing repositories…
							</p>
						)}
						{ready && rail && rail.projects.length === 0 && !nodesWithAgents.has(nodeId) && !hasProjectsAbove && !filter && ops && (
							<div className="px-2 py-2 text-meta text-subtle" data-no-projects={nodeId}>
								<div className="space-y-1.5">
									<p>{soleNode ? "No repositories yet." : `No repositories on ${view.info.name} yet.`}</p>
									<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
										<Pressable
											type="button"
											className="font-medium text-accent hover:underline"
											onClick={() => ops.addCheckout(nodeId)}
											data-empty-add-checkout=""
										>
											Add Repository…
										</Pressable>
										{ops.cloneCheckout && (
											<Pressable
												type="button"
												className="text-muted hover:text-ink hover:underline"
												onClick={() => ops.cloneCheckout!(nodeId)}
												data-empty-clone-checkout=""
											>
												Clone or create…
											</Pressable>
										)}
									</div>
								</div>
							</div>
						)}
						{rest.length > 0 && (
							<div className="space-y-2">
								<Pressable
									type="button"
									aria-expanded={more === nodeId}
									onClick={() => setMore(more === nodeId ? undefined : nodeId)}
									data-sidebar-row={`more:${nodeId}`}
									data-more-projects=""
									className="flex h-7 w-full items-center gap-1.5 rounded-sm px-2 text-left text-meta text-subtle ws-nav-row"
								>
									{more === nodeId ? "Fewer projects" : `${rest.length} more ${rest.length === 1 ? "project" : "projects"}`}
								</Pressable>
								{more === nodeId && rest.map((project) => renderProjectBlock(nodeId, project))}
							</div>
						)}
					</>
				);
				return soleNode ? (
					<div key={`node-meta:${nodeId}`} className="space-y-2">
						{nodeMeta}
					</div>
				) : (
					<NodeSection key={`node-meta:${nodeId}`} node={view}>
						{nodeMeta}
					</NodeSection>
				);
			})}
		</>
	);

	return soleNode ? <NodeSection node={soleNode}>{projectContent}</NodeSection> : <>{projectContent}</>;
}

function ProjectTile({ label }: { label: string }) {
	return (
		<span className={PROJECT_TILE} aria-hidden="true" data-project-tile="">
			{projectTileLetter(label)}
		</span>
	);
}

type ProjectCardProps = Omit<GroupCardProps, "icon" | "title" | "titleAttrs" | "buttonAttrs" | "headerExtra" | "restRight"> & {
	qualifier?: string | undefined;
	metaBadge?: ReactNode;
	list: readonly RailAgent[];
	inbox: Inbox;
	hideRight?: boolean | undefined;
};

function ProjectCard({ qualifier, metaBadge, list, inbox, hideRight, hoverActions, sectionClassName, ...card }: ProjectCardProps) {
	return (
		<GroupCard
			{...card}
			title={card.label}
			titleAttrs={{ "data-project-name": "" }}
			sectionClassName={cn("ws-tree-group", sectionClassName)}
			icon={<ProjectTile label={card.label} />}
			buttonAttrs={{ "data-project-heading": "" }}
			headerExtra={
				<>
					{qualifier && (
						<span className="shrink-0 truncate text-meta text-subtle" data-project-qualifier="">
							{qualifier}
						</span>
					)}
					<FoldedSummary list={list} inbox={inbox} open={card.open} />
				</>
			}
			restRight={!hideRight ? metaBadge : undefined}
			hoverActions={!hideRight ? hoverActions : undefined}
		/>
	);
}

function CanonicalProjectBlock(
	props: ViewProps & {
		group: ProjectGroupItem;
		byPlaceByNode: ReadonlyMap<string, Map<string, RailAgent[]>>;
		showNodeBadge: boolean;
		multiNode?: boolean;
	},
) {
	const { group, byPlaceByNode, inbox, filter, fold, homeOf, currentNode, currentPlace, showNodeBadge, multiNode = false, nodes } = props;
	const row = `proj:${group.projectKey}`;
	const open = isFoldOpen(props, row);
	const lowerFilter = filter.toLowerCase();
	const projectHit =
		Boolean(filter) &&
		(group.displayName.toLowerCase().includes(lowerFilter) ||
			group.projectKey.toLowerCase().includes(lowerFilter) ||
			Boolean(group.repository?.toLowerCase().includes(lowerFilter)));
	const list = group.agents.filter((a) => isActiveAgent(props, a) && (!filter || projectHit || agentMatches(a, filter)));
	const matchingWorktreeCards =
		filter && group.railProjects
			? group.railProjects.flatMap(({ nodeId, project }) =>
					project.checkouts.flatMap(({ checkout, worktrees }) =>
						worktrees.length > 1
							? worktrees
									.filter((wt) => [wt.title, wt.meta ?? ""].some((t) => t.toLowerCase().includes(lowerFilter)))
									.map((worktree) => ({ nodeId, checkout, worktree }))
							: [],
					),
				)
			: [];
	const worktreePlaces = new Set(matchingWorktreeCards.map(({ nodeId, worktree }) => `${nodeId}\n${worktree.place}`));
	const flatAgents = list.filter((agent) => !worktreePlaces.has(`${agent.node.info.id}\n${agent.place}`));
	const firstWorktree =
		group.railProjects?.[0]?.project.checkouts[0]?.worktrees.find((wt) => wt.isMain) ??
		group.railProjects?.[0]?.project.checkouts[0]?.worktrees[0];
	const totalWorktrees =
		group.railProjects?.reduce((sum, rp) => sum + rp.project.checkouts.reduce((acc, c) => acc + c.worktrees.length, 0), 0) ?? 0;
	const shortRoot = group.projectRoot && group.nodeIds[0] ? homePath(sanitize(group.projectRoot), homeOf(group.nodeIds[0])) : undefined;
	const cleanRepoSlug = group.repository
		? sanitize(group.repository)
				.replace(/^https?:\/\//i, "")
				.replace(/\.git$/i, "")
		: undefined;
	const quickTarget = (() => {
		const ops = props.ops;
		if (!ops?.newRpcAgent) return undefined;
		const candidates: Array<{ nodeId: string; place: string; cwd?: string }> = [];
		for (const { nodeId, project } of group.railProjects ?? []) {
			if (!ops.connected(nodeId) || !ops.can(nodeId, "agent")) continue;
			const wt = project.checkouts[0]?.worktrees.find((w) => w.isMain) ?? project.checkouts[0]?.worktrees[0];
			if (!wt || wt.prunable) continue;
			candidates.push({ nodeId, place: wt.place });
		}
		if (candidates.length === 0 && group.projectRoot) {
			for (const nodeId of group.nodeIds) {
				if (ops.connected(nodeId) && ops.can(nodeId, "agent")) {
					candidates.push({ nodeId, place: OTHER, cwd: group.projectRoot });
				}
			}
		}
		return candidates.find((c) => c.nodeId === currentNode) ?? candidates[0];
	})();

	const singleNodeName = group.nodeIds.length === 1 && multiNode ? nodes.find((v) => v.info.id === group.nodeIds[0])?.info.name : undefined;
	const canonicalMetaBadge =
		group.nodeIds.length > 1 ? (
			<span className="shrink-0 text-meta text-subtle tnum">{group.nodeIds.length} machines</span>
		) : totalWorktrees > 1 ? (
			<span className="shrink-0 text-meta text-subtle tnum">{totalWorktrees} wt</span>
		) : firstWorktree?.branch && !isDefaultBranch(firstWorktree.branch) ? (
			<span
				className="block max-w-14 shrink-0 truncate font-mono @min-[280px]/sidebar:max-w-[84px] text-meta text-subtle"
				data-project-branch=""
			>
				{sanitize(firstWorktree.branch)}
			</span>
		) : undefined;
	const canonicalTip =
		[group.displayName, singleNodeName, firstWorktree?.branch, shortRoot, cleanRepoSlug].filter(Boolean).join(" · ") || group.projectKey;

	return (
		<ProjectCard
			label={group.displayName}
			open={open}
			row={row}
			qualifier={group.qualifier}
			metaBadge={canonicalMetaBadge}
			list={list}
			inbox={inbox}
			tipText={canonicalTip}
			onToggle={() => fold(row)}
			onMenu={(at) => props.onCanonicalProjectMenu(group, at)}
			sectionAttrs={{ "data-project": group.projectKey, "data-project-key": group.projectKey }}
			hoverActions={
				<>
					{quickTarget && (
						<NewThreadButton
							label={`New Agent in ${group.displayName}`}
							rowKey={row}
							onClick={() =>
								props.ops!.newRpcAgent!(quickTarget.nodeId, quickTarget.place, quickTarget.cwd ? { cwd: quickTarget.cwd } : undefined)
							}
							attrs={{ "data-canonical-project-new-thread": group.projectKey }}
						/>
					)}
					<CardMoreButton
						label={`${group.displayName} actions`}
						rowKey={row}
						onClick={(btn) => props.onCanonicalProjectMenu(group, menuBelow(btn))}
					/>
				</>
			}
		>
			{(flatAgents.length > 0 || matchingWorktreeCards.length > 0) && (
				<div className={cn(TREE_BRANCH_LIST, "space-y-0.5")}>
					{flatAgents.length > 0 && (
						<AgentRowList
							viewProps={props}
							agents={flatAgents}
							parent={row}
							ariaLabel={`Threads in ${group.displayName}`}
							className="space-y-0.5"
							showNodeBadge={showNodeBadge}
						/>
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
		</ProjectCard>
	);
}

type BlockProps = ViewProps & {
	node: string;
	home: string;
	byPlace: ReadonlyMap<string, RailAgent[]>;
	active: string | undefined;
	parent?: string | undefined;
	projectHit?: boolean | undefined;
	showNodeBadge?: boolean | undefined;
};

function FoldedSummary({ list, inbox, open }: { list: readonly RailAgent[]; inbox: Inbox; open: boolean }) {
	if (open) return null;
	const strongest = strongestSection(list.map((agent) => inbox.placements.get(agent.key)?.section ?? "quiet"));
	return (
		<span className="flex shrink-0 items-center gap-1.5 group-has-[:focus-visible]:hidden group-hover:hidden">
			{strongest && <ThreadGlyph mark={STRONGEST_MARK[strongest]} />}
			{list.length > 0 && <span className="text-meta text-subtle tnum">{list.length}</span>}
		</span>
	);
}

function ProjectBlock(
	props: BlockProps & {
		project: RailProject;
		displayName?: string | undefined;
		qualifier?: string | undefined;
		projectKey?: string | undefined;
	},
) {
	const {
		node,
		home,
		nodes,
		project,
		displayName,
		qualifier,
		projectKey,
		showNodeBadge,
		byPlace,
		inbox,
		filter,
		ops,
		renaming,
		setRenaming,
		commitRename,
		isCollapsed,
		toggleProject,
		onProjectMenu,
		parent,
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
	const canStartThread = Boolean(
		ops?.connected(node) && ops.can(node, "agent") && ops.newRpcAgent && primaryWorktree && !primaryWorktree.prunable,
	);
	const editing = renaming === row || renaming === `${row}\ncheckout`;
	const shortPath = only ? homePath(sanitize(only.path), home) : undefined;
	const projectHit = Boolean(filter) && (projectMatches(project, filter) || headingLabel.toLowerCase().includes(filter.toLowerCase()));
	const singleWorktreeAgents = singleWorktree
		? (byPlace.get(singleWorktree.place) ?? []).filter((a) => !filter || projectHit || agentMatches(a, filter))
		: [];
	const nodeLabel = showNodeBadge ? nodes.find((v) => v.info.id === node)?.info.name : undefined;

	const projectMetaBadge =
		totalWorktrees > 1 ? (
			<span className="shrink-0 text-meta text-subtle tnum" data-project-worktrees="">
				{totalWorktrees} wt
			</span>
		) : project.checkouts.length > 1 ? (
			<span className="shrink-0 text-meta text-subtle tnum">{project.checkouts.length} checkouts</span>
		) : primaryWorktree?.branch && !isDefaultBranch(primaryWorktree.branch) ? (
			<span
				className="block max-w-14 shrink-0 truncate font-mono @min-[280px]/sidebar:max-w-[84px] text-meta text-subtle"
				data-project-branch=""
			>
				{sanitize(primaryWorktree.branch)}
			</span>
		) : undefined;
	const projectTip =
		[headingLabel, nodeLabel, primaryWorktree?.branch, shortPath, project.repository].filter(Boolean).join(" · ") || undefined;

	return (
		<ProjectCard
			label={headingLabel}
			open={open}
			row={row}
			parent={parent}
			qualifier={qualifier}
			metaBadge={projectMetaBadge}
			list={list}
			inbox={inbox}
			tipText={projectTip}
			onToggle={() => toggleProject(node, project)}
			onMenu={ops && !editing ? (at) => onProjectMenu(node, project, at) : undefined}
			sectionAttrs={{ "data-project": project.id, ...(projectKey ? { "data-project-key": projectKey } : {}) }}
			hideRight={editing}
			headerOverride={
				editing && ops ? (
					<div className="flex h-7 min-w-0 flex-1 items-center pl-4">
						<InlineRename
							initial={renaming === row && project.serverKey ? project.name : sanitize(only?.name ?? project.name)}
							label={`Rename ${headingLabel}`}
							onCommit={(next) => commitRename(renaming, next)}
							onCancel={() => setRenaming(undefined)}
						/>
					</div>
				) : undefined
			}
			hoverActions={
				ops && (
					<>
						{canStartThread && primaryWorktree && (
							<NewThreadButton
								label={`New thread in ${headingLabel}`}
								rowKey={row}
								onClick={() => ops.newRpcAgent!(node, primaryWorktree.place)}
								attrs={{ "data-project-new-thread": project.id }}
							/>
						)}
						<CardMoreButton
							label={`${headingLabel} actions`}
							rowKey={row}
							onClick={(btn) => onProjectMenu(node, project, menuBelow(btn))}
						/>
					</>
				)
			}
		>
			{singleWorktree ? (
				(singleWorktreeAgents.length > 0 || Boolean(onlyEntry?.checkout.truncated)) && (
					<div className={TREE_BRANCH_LIST}>
						{singleWorktreeAgents.length > 0 && (
							<AgentRowList
								viewProps={props}
								agents={singleWorktreeAgents}
								parent={row}
								ariaLabel={`Threads in ${headingLabel}`}
								className="space-y-0.5"
							/>
						)}
						{onlyEntry?.checkout.truncated && <p className="px-2 py-1 text-meta text-subtle">More worktrees than the node lists</p>}
					</div>
				)
			) : (
				<div className={cn(TREE_BRANCH_LIST, "space-y-0.5")}>
					{project.checkouts.map(({ checkout, worktrees }) => (
						<CheckoutBlock
							key={checkout.id}
							{...props}
							showNodeBadge={false}
							checkout={checkout}
							worktrees={worktrees}
							showPath={project.showPaths}
							parent={row}
							projectHit={projectHit}
						/>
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
							<InlineRename
								initial={sanitize(checkout.name)}
								label={`Rename ${sanitize(checkout.name)} on this node`}
								onCommit={(next) => commitRename(row, next)}
								onCancel={() => setRenaming(undefined)}
							/>
						</div>
					) : (
						<Pressable
							type="button"
							className={cn(
								"flex h-6 w-full items-center gap-1.5 rounded-sm px-2 text-left text-ui text-subtle ws-nav-row",
								ops && "group-has-[:focus-visible]:pr-8 group-hover:pr-8",
							)}
							{...tip(checkout.path)}
							onClick={() => main && onPlace(node, main.place)}
							onDoubleClick={() => ops?.connected(node) && setRenaming(row)}
							{...(ops ? menuEvents((at) => onCheckoutMenu(node, checkout, at)) : {})}
							data-sidebar-row={row}
							data-sidebar-parent={parent}
							data-checkout-row=""
						>
							<Icon name="folder" {...uiIcon(14)} className="shrink-0 text-subtle" />
							<span className="min-w-0 flex-1 truncate font-mono text-meta" data-checkout-path="">
								{path}
							</span>
							{checkout.named && <span className="shrink-0 truncate text-meta">{sanitize(checkout.name)}</span>}
						</Pressable>
					)}
					{ops && renaming !== row && (
						<span className={cn("absolute inset-y-0 right-1", HOVER_ACTIONS_CLASS)}>
							<CardMoreButton label={`${path} actions`} rowKey={row} onClick={(btn) => onCheckoutMenu(node, checkout, menuBelow(btn))} />
						</span>
					)}
				</div>
			)}
			{worktrees.map((worktree) => (
				<WorktreeCard key={worktree.place} {...props} checkout={checkout} worktree={worktree} parent={showPath ? row : parent} />
			))}
			{checkout.truncated && <p className="px-2 py-0.5 text-meta text-subtle">More worktrees than the node lists</p>}
		</div>
	);
}

function WorktreeCard(props: BlockProps & { checkout: Checkout; worktree: RailWorktree }) {
	const { node, home, checkout, worktree, byPlace, active, filter, projectHit, ops, onPlace, onWorktreeMenu, parent } = props;
	const row = placeRow(node, worktree.place);
	const list = (byPlace.get(worktree.place) ?? []).filter((a) => !filter || projectHit || agentMatches(a, filter));
	if (
		filter &&
		!projectHit &&
		list.length === 0 &&
		![worktree.title, worktree.meta ?? ""].some((t) => t.toLowerCase().includes(filter.toLowerCase()))
	)
		return null;
	const current = worktree.place === active;
	const canStartThread = Boolean(ops?.connected(node) && ops.can(node, "agent") && ops.newRpcAgent && !worktree.prunable);
	const hoverRightPad = ops
		? canStartThread
			? "group-has-[:focus-visible]:pr-13 group-hover:pr-13"
			: "group-has-[:focus-visible]:pr-8 group-hover:pr-8"
		: undefined;
	return (
		<section
			aria-label={worktree.title}
			data-worktree-card={worktree.path}
			className="space-y-0.5"
			{...(ops ? contextMenuOnly((at) => onWorktreeMenu(node, checkout, worktree, at)) : {})}
		>
			<div className="group relative flex items-center">
				<Pressable
					type="button"
					aria-current={current ? "true" : undefined}
					data-active={current ? "true" : undefined}
					className={cn(
						"flex h-7 w-full items-center gap-1.5 rounded-sm px-2 text-left text-ui ws-nav-row",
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
					<Icon name={checkout.kind === "folder" ? "folder" : "branch"} {...uiIcon(14)} className="shrink-0 text-subtle" />
					<span className="min-w-0 flex-1 truncate">
						<span className="font-medium" data-worktree-title="" {...(worktree.meta ? { "data-worktree-meta": "" } : {})}>
							{worktree.label}
						</span>
						<WorktreeMarkers worktree={worktree} />
					</span>
				</Pressable>
				{ops && (
					<span className={cn("absolute inset-y-0 right-1", HOVER_ACTIONS_CLASS)}>
						{canStartThread && (
							<NewThreadButton
								label={`New thread in ${worktree.label}`}
								rowKey={row}
								onClick={() => ops.newRpcAgent!(node, worktree.place)}
								attrs={{ "data-worktree-new-thread": worktree.path }}
							/>
						)}
						<CardMoreButton
							label={`${worktree.title} actions`}
							rowKey={row}
							onClick={(btn) => onWorktreeMenu(node, checkout, worktree, menuBelow(btn))}
						/>
					</span>
				)}
			</div>
			{list.length > 0 && (
				<AgentRowList
					viewProps={props}
					agents={list}
					parent={row}
					indent="worktree"
					ariaLabel={`Threads in ${worktree.label}`}
					className="space-y-0.5"
					showNodeBadge={props.showNodeBadge}
				/>
			)}
		</section>
	);
}

function OtherCard(props: BlockProps & { list: readonly RailAgent[] }) {
	const { node, nodes, list, inbox, fold, ops, onOtherMenu, parent, showNodeBadge } = props;
	const active = props.active === OTHER;
	const row = OTHER_ROW(node);
	const foldKey = `${node}\n${OTHER}`;
	const open = isFoldOpen(props, foldKey);
	const canStartThread = Boolean(ops?.connected(node) && ops.can(node, "agent") && ops.newRpcAgent);
	const nodeLabel = showNodeBadge ? nodes.find((v) => v.info.id === node)?.info.name : undefined;
	return (
		<GroupCard
			label="Other"
			open={open}
			row={row}
			parent={parent}
			title="Other"
			sectionClassName="ws-tree-group"
			icon={<Folder {...uiIcon(14)} className="shrink-0 text-subtle opacity-75" />}
			titleClassName="min-w-0 flex-1 truncate text-ui font-medium text-muted"
			tipText={nodeLabel ? `Threads outside listed repositories · ${nodeLabel}` : "Threads outside listed repositories"}
			onToggle={() => fold(foldKey)}
			onMenu={ops ? (at) => onOtherMenu(node, at) : undefined}
			sectionAttrs={{ "data-worktree-card": OTHER }}
			buttonAttrs={{ "aria-current": active ? "true" : undefined, "data-active": active ? "true" : undefined, "data-worktree-open": "" }}
			headerExtra={<FoldedSummary list={list} inbox={inbox} open={open} />}
			hoverActions={
				ops && (
					<>
						{canStartThread && (
							<NewThreadButton
								label="New thread in Home"
								rowKey={row}
								onClick={() => ops.newRpcAgent!(node, OTHER)}
								attrs={{ "data-other-new-thread": "" }}
							/>
						)}
						<CardMoreButton label="Other actions" rowKey={row} onClick={(btn) => onOtherMenu(node, menuBelow(btn))} />
					</>
				)
			}
		>
			{list.length > 0 && (
				<div className={TREE_BRANCH_LIST}>
					<AgentRowList viewProps={props} agents={list} parent={row} ariaLabel="Threads in Other" className="space-y-0.5" />
				</div>
			)}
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
	if (mark === "idle" || mark === "exited") return null;
	return (
		<span
			className="inline-flex size-3 shrink-0 items-center justify-center"
			role="img"
			aria-label={unread ? "Unread" : markLabel(mark)}
			data-pane-mark={mark}
			{...(unread ? { "data-unread": "" } : {})}
		>
			{mark === "working" ? <WorkingRing size={14} /> : <span className={cn("block rounded-full", MARK_DOT_CLASS[mark])} />}
		</span>
	);
}

function StatusSlot({ placement, now }: { placement: Placement; now: number }) {
	if (placement.section === "working" && !placement.stale) return <ElapsedTime since={placement.since} fallbackNow={now} />;
	const at = placement.section === "working" || placement.section === "quiet" ? placement.changedAt : placement.since;
	return <RelativeTime at={at} fallbackNow={now} />;
}

type RowIndent = "flat" | "project" | "worktree";
const ROW_INDENT_CLASS: Record<RowIndent, string> = { flat: "px-2", project: "px-2", worktree: "pr-2 pl-3" };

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
	botNameOf,
	onAgent,
	onOpenChanges,
	onOpenAgentChanges,
	diffStatOf,
	canClosePane,
	onClosePane,
	onKill,
	onRowMenu,
	onSchedulePrefetch,
	onCancelPrefetch,
	ops,
}: ViewProps & {
	agent: RailAgent;
	placement: Placement;
	parent: string;
	indent: RowIndent;
	showNodeBadge?: boolean | undefined;
	secondaryTag?: string | undefined;
}) {
	const { node, key } = agent;
	const target = agent.agent;
	const rowId = railItemId(agent);
	const exited = railItemExited(agent);
	const state = nodeLinkState(node);
	const mark = sectionMark(placement.section, target, placement.stale);
	const current = key === selected;
	const unread = placement.section === "done" && !placement.held;
	// One that is in Done says so by its sign; the others keep their red one.
	const strong = unread || (Boolean(agent.unread) && (placement.section === "failed" || placement.section === "needs"));
	const label = railItemLabel(agent);
	const actor = deriveAgentActor(target, botNameOf);
	const attention =
		attentionText(target, placement, inbox.now) ?? (placement.section === "needs" ? NEED_LABELS[needKind(target)] : undefined);
	const nodeLabel = state !== "online" ? `${node.info.name} (${NODE_STATE_LABELS[state]})` : node.info.name;
	const tooltipText = sessionTip(agent, attention, nodeLabel, homeOf(node.info.id), botNameOf);
	const closable = canClosePane(key);
	const showKillAction = !closable && !exited;
	const scheduleThis = state === "online" ? () => onSchedulePrefetch?.(node.info.id, agent.agent.agentId) : undefined;
	const cancelThis = onCancelPrefetch;
	const modelLabel = agentModelLabel(target.model);
	const diffStat = diffStatOf?.(agent) ?? agent.diffStat;
	const hasDiffLines = typeof diffStat?.added === "number" && typeof diffStat?.removed === "number";
	const diffFiles = typeof diffStat?.files === "number" && diffStat.files > 0 ? diffStat.files : undefined;
	const diffLabel = hasDiffLines
		? `+${diffStat!.added} -${diffStat!.removed}`
		: diffFiles !== undefined
			? `${diffFiles} ${diffFiles === 1 ? "file" : "files"}`
			: undefined;
	const hasLeftMeta = Boolean(modelLabel || showNodeBadge || secondaryTag);
	const hasMeta = hasLeftMeta || Boolean(diffLabel);
	const quietGlyph = mark === "idle" || mark === "exited";

	return (
		<li
			className="ws-row group relative flex flex-col rounded-sm"
			data-terminal={rowId}
			data-pane-state={mark}
			data-section={placement.section}
			data-agent-row={rowId}
			data-active={current ? "true" : undefined}
			{...(state !== "online" ? { "data-row-node-state": state } : {})}
			{...tip(tooltipText)}
			onClick={() => onAgent(key)}
			onMouseEnter={scheduleThis}
			onMouseLeave={cancelThis}
			{...menuEvents((at) => onRowMenu(key, at))}
		>
			<Pressable
				type="button"
				variant="row"
				aria-current={current ? "true" : undefined}
				data-active={current ? "true" : undefined}
				className={cn("ws-nav-row rounded-sm text-left", RING_INSIDE, ROW_INDENT_CLASS[indent], hasMeta ? "pt-1 pb-0.5" : "py-1")}
				onFocus={scheduleThis}
				onBlur={cancelThis}
				data-sidebar-row={key}
				data-sidebar-parent={parent}
			>
				<span className="flex min-w-0 items-center gap-1.5">
					<span className="inline-flex size-3 shrink-0 items-center justify-center">
						{quietGlyph ? (
							<span className="block size-[5px] rounded-full bg-subtle/50" aria-hidden="true" data-quiet-dot="" />
						) : (
							<ThreadGlyph mark={mark} unread={unread} />
						)}
					</span>
					<span
						className={cn(
							"min-w-0 flex-1 truncate text-ui",
							current || strong ? "font-medium text-ink" : "font-normal text-muted group-hover:text-ink",
						)}
						data-agent-label=""
					>
						{label}
					</span>
					<ActorBadge actor={actor} className="max-w-[96px] shrink-0" />
					<RowDraft node={node.info.id} conversation={target.agentId} />
					<span className={ROW_END} data-status-slot="">
						<StatusSlot placement={placement} now={inbox.now} />
					</span>
				</span>
			</Pressable>
			{hasMeta && (
				<div
					className={cn(
						"flex min-w-0 items-center gap-2 pb-1 ws-nav-row",
						ROW_INDENT_CLASS[indent],
						hasLeftMeta ? "justify-between" : "justify-end",
					)}
					data-active={current ? "true" : undefined}
					data-agent-row-meta=""
				>
					{hasLeftMeta && (
						<span className="flex min-w-0 flex-1 items-center gap-1.5 pl-[18px]">
							{showNodeBadge && (
								<span className={cn(ROW_TAG_ROOM, current ? ROW_TAG_PILL_ACTIVE : ROW_TAG_PILL)} data-agent-node-badge={node.info.id}>
									{node.info.name}
								</span>
							)}
							{!showNodeBadge && secondaryTag && (
								<span className={cn(ROW_TAG_ROOM, current ? ROW_TAG_PILL_ACTIVE : ROW_TAG_PILL)} data-agent-project-tag="">
									{secondaryTag}
								</span>
							)}
							{modelLabel && (
								<span className="min-w-0 flex-1 truncate text-meta text-subtle" data-agent-model="">
									{modelLabel}
								</span>
							)}
						</span>
					)}
					{diffLabel && (
						<Pressable
							type="button"
							onClick={(event) => {
								event.stopPropagation();
								if (onOpenAgentChanges) onOpenAgentChanges(agent);
								else onOpenChanges?.(node.info.id, agent.place);
							}}
							aria-label={`Open changes for ${label}: ${diffLabel}`}
							data-agent-diff-stat=""
							data-diff-kind={hasDiffLines ? "lines" : "files"}
							className="inline-flex shrink-0 items-center gap-1 rounded-xs px-1 text-meta tnum text-subtle transition-colors duration-[120ms] outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-blue-glyph"
						>
							{hasDiffLines ? (
								<>
									<span className="text-green">+{diffStat!.added}</span>
									<span className="text-red">-{diffStat!.removed}</span>
								</>
							) : (
								<span>
									{diffFiles} {diffFiles === 1 ? "file" : "files"}
								</span>
							)}
						</Pressable>
					)}
				</div>
			)}
			<span className={cn(ROW_ACTIONS_TOP, HOVER_ACTIONS_CLASS)} data-row-actions="">
				<RailActionButton
					label={`Actions for ${label}`}
					onClick={(btn) => onRowMenu(key, menuBelow(btn))}
					rowKey={key}
					action="more"
					hasPopup
					slim
				>
					<Ellipsis {...uiIcon(14)} className="shrink-0" />
				</RailActionButton>
				{closable && (
					<RailActionButton label={`Close ${label}'s pane`} onClick={() => onClosePane(key)} rowKey={key} action="close-pane" slim>
						<X {...uiIcon(14)} />
					</RailActionButton>
				)}
				{showKillAction && (
					<RailActionButton
						label={`Kill ${label}`}
						onClick={() => onKill(key, ops ? killNeedsConfirm(placement.section) : true)}
						rowKey={key}
						action="kill"
						slim
					>
						<X {...uiIcon(14)} />
					</RailActionButton>
				)}
			</span>
		</li>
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
