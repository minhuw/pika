/** Agent rail menu data builders (omit inapplicable actions; disable with teaching reason only for older daemons). */
import type { WorkspaceSummary } from "../../lib/types";
import type { Checkout } from "../contract";
import type { MenuEntry, MenuGlyph, MenuItem } from "../chrome/Menu";
import { actionShortcut } from "../keys";
import type { Section } from "./inbox";
import { makesWorktrees } from "./places";

export const updateNode = (node: string): string => `Update pika-node on ${node} to use this`;
export const notConnected = (node: string): string => `${node} is not connected`;

type Item = MenuItem;
type Options = Partial<Pick<Item, "disabled" | "reason" | "danger" | "shortcut" | "icon" | "hint" | "submenu">>;
type Part = MenuEntry | false | undefined;

interface NodeConn {
	nodeName: string;
	connected: boolean;
}
interface NodeCaps extends NodeConn {
	canCheckouts: boolean;
	canAgent?: boolean;
}

const item = (id: string, label: string, run: () => void, options: Options = {}): Item => ({ id, label, run, ...options });
const unless = (reason: string | undefined): Partial<Item> => (reason ? { disabled: true, reason } : {});
const note = (text: string): MenuEntry => ({ kind: "note", text });
const header = (label: string): MenuEntry => ({ kind: "header", label });
const offlineNote = (connected: boolean, nodeName: string): Part => !connected && note(notConnected(nodeName));
const foldItem = (folded: boolean, run: () => void, id = "fold"): Item => item(id, folded ? "Expand" : "Collapse", run, { icon: "fold" });
const rpcAgentItem = (on: boolean, canAgent: boolean | undefined, run?: () => void): Part =>
	on && canAgent && run && item("new-rpc-agent", "New Agent", run, { icon: "sparkle" });
const shellItem = (on: boolean, label: string, run?: () => void, withShortcut = false): Part =>
	on && run && item("new-terminal", label, run, { icon: "terminal", ...(withShortcut ? shortcut("terminal.new") : {}) });
const revealItem = (on: boolean, run?: () => void): Part => on && run && item("reveal", "Reveal in Explorer", run, { icon: "reveal" });
const copyItem = (id: string, label: string, run: () => void, extra: Options = {}): Item => item(id, label, run, { icon: "copy", ...extra });

const shortcut = (action: "rail.rename" | "rail.remove" | "terminal.new" | "agent.new"): Partial<Item> => {
	const text = actionShortcut(action);
	return text ? { shortcut: text } : {};
};

function groups(...parts: Part[][]): MenuEntry[] {
	const out: MenuEntry[] = [];
	for (const part of parts) {
		const entries = part.filter((entry): entry is MenuEntry => Boolean(entry));
		if (entries.length === 0) continue;
		if (out.length) out.push("separator");
		out.push(...entries);
	}
	return out;
}

function pickOrSubmenu<T>(
	targets: readonly T[],
	id: string,
	label: string,
	icon: MenuGlyph,
	run: (target: T) => void,
	sub: (target: T) => { id: string; label: string; icon?: MenuGlyph },
	options: Options & { singleSuffix?: string } = {},
): Part {
	if (targets.length === 0) return false;
	const { singleSuffix = "", ...opts } = options;
	if (targets.length === 1) return item(id, `${label}${singleSuffix}`, () => run(targets[0]!), { icon, ...opts });
	return item(id, label, () => {}, {
		icon,
		...opts,
		submenu: targets.map((t) => {
			const meta = sub(t);
			return item(`${id}:${meta.id}`, meta.label, () => run(t), { icon: meta.icon ?? "node" });
		}),
	});
}

export interface AgentMenuState extends NodeConn {
	exited: boolean;
	hasPane: boolean;
	unread: boolean;
	section: Section;
	sessionId?: string;
	archived?: boolean;
	canRename: boolean;
	canUnread: boolean;
	isRpc?: boolean;
	workspaceId?: string | null;
	workspaces?: readonly WorkspaceSummary[];
}

export interface AgentMenuActions {
	focus: () => void;
	rename: () => void;
	markRead: () => void;
	markUnread: () => void;
	split: (direction: "row" | "column") => void;
	restart: () => void;
	copyCwd: () => void;
	copySessionId: () => void;
	closePane: () => void;
	kill: () => void;
	remove: () => void;
	archive?: () => void;
	deleteAgent?: () => void;
	openBrowser?: () => void;
	assignWorkspace?: (workspaceId: string | null) => void;
	createWorkspace?: () => void;
}

export const killNeedsConfirm = (section: Section): boolean => section === "working" || section === "needs";

export function workspaceAssignSubmenu(
	workspaces: readonly WorkspaceSummary[],
	workspaceId: string | null | undefined,
	assign: (workspaceId: string | null) => void,
	createWorkspace?: () => void,
): MenuEntry[] {
	return groups(
		workspaces.map((ws) => ({ id: `move-workspace:${ws.id}`, label: ws.name, checked: workspaceId === ws.id, run: () => assign(ws.id) })),
		[Boolean(workspaceId) && item("ungroup-workspace", "Ungroup", () => assign(null), { icon: "close" })],
		[createWorkspace && item("create-workspace", "New Workspace…", createWorkspace, { icon: "folder" })],
	);
}

export function agentMenu(state: AgentMenuState, run: AgentMenuActions): MenuEntry[] {
	const on = state.connected;
	const live = !state.exited;
	const update = updateNode(state.nodeName);
	const copyGroup: Part[] = [
		copyItem("copy-cwd", "Copy Working Directory", run.copyCwd),
		state.sessionId !== undefined && copyItem("copy-session", "Copy Session ID", run.copySessionId),
	];
	if (state.isRpc) {
		const workspaceSubmenu = run.assignWorkspace
			? workspaceAssignSubmenu(state.workspaces ?? [], state.workspaceId, run.assignWorkspace, run.createWorkspace)
			: [];
		return groups(
			[
				item("focus", "Focus", run.focus, { icon: "sparkle" }),
				on && run.openBrowser && item("open-browser", "Open BrowserTab", run.openBrowser, { icon: "folder" }),
				workspaceSubmenu.length > 0 && item("move-workspace", "Move to Workspace", () => {}, { icon: "folder", submenu: workspaceSubmenu }),
			],
			copyGroup,
			[
				on && state.hasPane && item("close-pane", "Close Tab", run.closePane, { icon: "close" }),
				on && run.archive && item("archive", state.archived ? "Unarchive" : "Archive", run.archive, { icon: "fold" }),
				on && live && item("kill", killNeedsConfirm(state.section) ? "Stop…" : "Stop", run.kill, { danger: true, icon: "kill" }),
				run.deleteAgent && item("delete", "Delete Session…", run.deleteAgent, { danger: true, icon: "trash" }),
			],
			[offlineNote(on, state.nodeName)],
		);
	}
	return groups(
		[
			item("focus", "Focus", run.focus, { icon: "terminal" }),
			on && item("rename", "Rename…", run.rename, { icon: "pencil", ...shortcut("rail.rename"), ...unless(state.canRename ? undefined : update) }),
			on &&
				(state.unread
					? item("mark-read", "Mark as Read", run.markRead, { icon: "check" })
					: live && item("mark-unread", "Mark as Unread", run.markUnread, { icon: "unread", ...unless(state.canUnread ? undefined : update) })),
		],
		[
			on && live && state.hasPane && item("split-right", "Split Right", () => run.split("row"), { icon: "split-right" }),
			on && live && state.hasPane && item("split-down", "Split Down", () => run.split("column"), { icon: "split-down" }),
			on && state.exited && item("restart", "Restart", run.restart, { icon: "restart" }),
		],
		copyGroup,
		[
			on && live && state.hasPane && item("close-pane", "Close Pane", run.closePane, { icon: "close" }),
			on &&
				(live
					? item("kill", killNeedsConfirm(state.section) ? "Kill…" : "Kill", run.kill, { danger: true, icon: "kill" })
					: item("remove", "Remove", run.remove, { danger: true, icon: "trash" })),
		],
		[offlineNote(on, state.nodeName)],
	);
}

export type WorktreeSource = Pick<Checkout, "id" | "kind" | "worktrees">;

export interface CheckoutMenuState extends NodeConn {
	canCheckouts: boolean;
	checkout: WorktreeSource;
	configured: boolean;
}

export interface CheckoutMenuActions {
	rename: () => void;
	settings: () => void;
	reveal: () => void;
	copyPath: () => void;
	keep: () => void;
	hide: () => void;
}

function checkoutParts(state: CheckoutMenuState, run: CheckoutMenuActions): [Part[], Part[], Part[]] {
	const on = state.connected;
	const edit = unless(state.canCheckouts ? undefined : updateNode(state.nodeName));
	return [
		[
			on && item("rename-checkout", `Rename on ${state.nodeName}…`, run.rename, { icon: "pencil", ...edit }),
			on && makesWorktrees(state.checkout) && item("settings", "Worktree Settings…", run.settings, { icon: "branch", ...edit }),
		],
		[revealItem(on, run.reveal), copyItem("copy-path", "Copy Path", run.copyPath)],
		[
			on && !state.configured && item("keep", "Keep in Workspace", run.keep, { icon: "check", ...edit }),
			on && item("hide", "Remove from Workspace", run.hide, { danger: true, icon: "close", ...shortcut("rail.remove"), ...edit }),
		],
	];
}

export function checkoutMenu(state: CheckoutMenuState, run: CheckoutMenuActions): MenuEntry[] {
	const [edit, reach, remove] = checkoutParts(state, run);
	return groups(edit, reach, remove, [offlineNote(state.connected, state.nodeName)]);
}

export interface ProjectMenuState extends NodeCaps {
	persisted: boolean;
	collapsed: boolean;
	repository?: string;
	branch?: string;
	worktreeFrom: readonly { checkout: WorktreeSource; label: string }[];
	checkout?: CheckoutMenuState;
}

export interface ProjectMenuActions {
	newRpcAgent?: () => void;
	newTerminal?: () => void;
	newWorktree: (checkoutId: string) => void;
	rename: () => void;
	fold: () => void;
	copyBranch?: () => void;
	copyRepository: () => void;
	checkout?: CheckoutMenuActions;
}

export function projectMenu(state: ProjectMenuState, run: ProjectMenuActions): MenuEntry[] {
	const on = state.connected;
	const worktree = unless(state.canCheckouts ? undefined : updateNode(state.nodeName));
	const from = state.worktreeFrom.filter(({ checkout }) => makesWorktrees(checkout)).map(({ checkout, label }) => ({ id: checkout.id, label }));
	const [edit, reach, remove] = state.checkout && run.checkout ? checkoutParts(state.checkout, run.checkout) : [[], [], []];
	return groups(
		[
			rpcAgentItem(on, state.canAgent, run.newRpcAgent),
			shellItem(on, "Open Shell", run.newTerminal, true),
			on &&
				pickOrSubmenu(from, "new-worktree", "New Worktree", "branch", (c) => run.newWorktree(c.id), (c) => ({ id: c.id, label: `${c.label}…`, icon: "folder" }), {
					...worktree,
					singleSuffix: "…",
				}),
		],
		[state.persisted && item("rename", "Rename Project…", run.rename, { icon: "pencil", ...shortcut("rail.rename") }), ...edit, foldItem(state.collapsed, run.fold)],
		[
			...reach,
			state.branch !== undefined && run.copyBranch && copyItem("copy-branch", "Copy Branch Name", run.copyBranch),
			state.repository !== undefined && copyItem("copy-repository", "Copy Repository URL", run.copyRepository),
		],
		remove,
		[offlineNote(on, state.nodeName)],
	);
}

export interface WorktreeMenuState extends NodeCaps {
	linked: boolean;
	branch?: string;
	prunable: boolean;
}

export interface WorktreeMenuActions {
	newTerminal: () => void;
	newAgent: () => void;
	newRpcAgent?: () => void;
	reveal: () => void;
	copyPath: () => void;
	copyBranch: () => void;
	remove: () => void;
}

export function worktreeMenu(state: WorktreeMenuState, run: WorktreeMenuActions): MenuEntry[] {
	const on = state.connected;
	const there = on && !state.prunable;
	return groups(
		[rpcAgentItem(there, state.canAgent, run.newRpcAgent), shellItem(there, "Open Shell", run.newTerminal, true)],
		[
			revealItem(there, run.reveal),
			copyItem("copy-path", "Copy Path", run.copyPath),
			state.branch !== undefined && copyItem("copy-branch", "Copy Branch Name", run.copyBranch),
		],
		[
			on &&
				state.linked &&
				item("remove-worktree", "Remove Worktree…", run.remove, {
					danger: true,
					icon: "trash",
					...shortcut("rail.remove"),
					...unless(state.canCheckouts ? undefined : updateNode(state.nodeName)),
				}),
		],
		[offlineNote(on, state.nodeName)],
	);
}

export interface OtherMenuActions {
	newTerminal: () => void;
	newAgent: () => void;
	newRpcAgent?: () => void;
	fold: () => void;
}

export function otherMenu(state: { nodeName: string; connected: boolean; folded: boolean; canAgent?: boolean }, run: OtherMenuActions): MenuEntry[] {
	const on = state.connected;
	return groups(
		[rpcAgentItem(on, state.canAgent, run.newRpcAgent), shellItem(on, "Open Shell in Home", run.newTerminal)],
		[foldItem(state.folded, run.fold)],
		[offlineNote(on, state.nodeName)],
	);
}

export interface NodeMenuState extends NodeCaps {
	canRtc?: boolean;
	host?: string;
	fingerprint?: string;
	pinned: boolean;
	foldable: boolean;
	folded: boolean;
}

export interface NodeMenuActions {
	newRpcAgent?: () => void;
	newTerminal: () => void;
	addCheckout: () => void;
	cloneCheckout?: () => void;
	openDesktop?: () => void;
	copyHost?: () => void;
	copyFingerprint: () => void;
	manageNode?: () => void;
	repair: () => void;
	fold: () => void;
}

export function nodeMenu(state: NodeMenuState, run: NodeMenuActions): MenuEntry[] {
	const on = state.connected;
	const checkouts = unless(state.canCheckouts ? undefined : updateNode(state.nodeName));
	return groups(
		[
			rpcAgentItem(on, state.canAgent, run.newRpcAgent),
			shellItem(on, "Open Shell in Home", run.newTerminal),
			on && item("add-checkout", "Add Repository…", run.addCheckout, { icon: "folder", ...checkouts }),
			on && run.cloneCheckout && item("clone-checkout", "Clone or Create Repository…", run.cloneCheckout, { icon: "branch", ...checkouts }),
			on && state.canRtc && run.openDesktop && item("open-desktop", "Open DesktopTab", run.openDesktop, { icon: "node" }),
		],
		[
			state.host !== undefined && run.copyHost && copyItem("copy-host", "Copy Host", run.copyHost, { hint: state.host }),
			state.fingerprint !== undefined && item("copy-fingerprint", "Copy Node Fingerprint", run.copyFingerprint, { icon: "key" }),
			run.manageNode && item("manage-node", "Manage Node…", run.manageNode, { icon: "settings" }),
			state.pinned && item("repair", "Re-pair…", run.repair, { danger: true, icon: "restart" }),
		],
		[state.foldable && foldItem(state.folded, run.fold)],
		[offlineNote(on, state.nodeName)],
	);
}

export interface AddMenuNode {
	id: string;
	name: string;
	canCheckouts: boolean;
	canAgent?: boolean;
}

export interface AddMenuPlace {
	place: string;
	name: string;
	checkout: WorktreeSource;
}

export interface AddMenuState {
	nodes: readonly AddMenuNode[];
	offline: readonly string[];
	unpaired: readonly { id: string; name: string }[];
	current?: { node: string; place?: AddMenuPlace };
}

export interface AddMenuActions {
	newTerminal: (node: string, place: string | undefined, agent: boolean) => void;
	newRpcAgent?: (node: string, place: string | undefined) => void;
	addCheckout: (node: string) => void;
	newWorktree: (node: string, checkoutId: string) => void;
	pair: (node: string) => void;
}

const NODE_GROUPS = 4;
const nameList = (names: readonly string[]): string => (names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

export function addMenu(state: AddMenuState, run: AddMenuActions): MenuEntry[] {
	const { nodes } = state;
	if (nodes.length === 0) {
		const pair = state.unpaired.map((node) => item(`pair:${node.id}`, `Pair ${node.name}…`, () => run.pair(node.id), { icon: "key" }));
		const why = state.offline.length
			? `${nameList(state.offline)} ${state.offline.length === 1 ? "is" : "are"} not connected`
			: pair.length
				? "No node is paired with this browser yet"
				: "No node is connected";
		return groups([note(why)], pair);
	}
	const target = nodes.find((node) => node.id === state.current?.node) ?? (nodes.length === 1 ? nodes[0] : undefined);
	const isCurrent = target !== undefined && target.id === state.current?.node;
	const place = isCurrent ? state.current?.place : undefined;
	const id = (node: AddMenuNode, name: string, prefix: boolean) => (prefix ? `${node.id}:${name}` : name);
	const checkoutsOf = (node: AddMenuNode) => unless(node.canCheckouts ? undefined : updateNode(node.name));
	const create = (node: AddMenuNode, prefix: boolean, here?: AddMenuPlace): Part[] => [
		node.canAgent && run.newRpcAgent && item(id(node, "new-rpc-agent", prefix), "New Agent", () => run.newRpcAgent!(node.id, here?.place), { icon: "sparkle" }),
		item(id(node, "new-terminal", prefix), "Open Shell", () => run.newTerminal(node.id, here?.place, false), {
			icon: "terminal",
			...(here && isCurrent ? shortcut("terminal.new") : {}),
		}),
		here !== undefined &&
			makesWorktrees(here.checkout) &&
			item(id(node, "new-worktree", prefix), "New Worktree…", () => run.newWorktree(node.id, here.checkout.id), { icon: "branch", ...checkoutsOf(node) }),
	];
	const addCheckout = (node: AddMenuNode, prefix: boolean) =>
		item(id(node, "add-checkout", prefix), "Add Repository…", () => run.addCheckout(node.id), { icon: "folder", ...checkoutsOf(node) });
	const asSubmenu = (node: AddMenuNode) =>
		item(`node:${node.id}`, node.name, () => {}, { icon: "node", submenu: groups(create(node, false), [addCheckout(node, false)]) });

	if (target) {
		const others = nodes.filter((node) => node !== target);
		const named = place !== undefined || others.length > 0;
		return groups(
			[named && header(place ? `${place.name} · ${target.name}` : target.name), ...create(target, false, place)],
			[addCheckout(target, false)],
			others.length ? [header("Other nodes"), ...others.map(asSubmenu)] : [],
		);
	}
	return nodes.length <= NODE_GROUPS
		? groups(...nodes.map((node) => [header(node.name), ...create(node, true), addCheckout(node, true)]))
		: groups(nodes.map(asSubmenu));
}

export function workspaceGroupMenu(
	state: { workspace: WorkspaceSummary; folded: boolean },
	run: { openChatroom: () => void; rename: () => void; deleteWorkspace: () => void; fold: () => void },
): MenuEntry[] {
	return groups(
		[item("open-chatroom", `Open #${state.workspace.roomName}`, run.openChatroom, { icon: "sparkle" })],
		[item("rename-workspace", "Rename Workspace…", run.rename, { icon: "pencil" }), foldItem(state.folded, run.fold, "fold-workspace")],
		[item("delete-workspace", "Delete Workspace…", run.deleteWorkspace, { danger: true, icon: "trash" })],
	);
}

export interface CanonicalProjectTarget {
	nodeId: string;
	nodeName: string;
	place: string;
	canAgent: boolean;
}

export function canonicalProjectMenu(
	state: { folded: boolean; repository?: string; projectRoot?: string; targets: readonly CanonicalProjectTarget[] },
	run: { newRpcAgent?: (nodeId: string, place: string) => void; newTerminal?: (nodeId: string, place: string) => void; fold: () => void; copyRepository?: () => void; copyPath?: () => void },
): MenuEntry[] {
	const targetSub = (t: CanonicalProjectTarget) => ({ id: t.nodeId, label: t.nodeName });
	return groups(
		[
			run.newRpcAgent &&
				pickOrSubmenu(state.targets.filter((t) => t.canAgent), "new-rpc-agent", "New Agent", "sparkle", (t) => run.newRpcAgent!(t.nodeId, t.place), targetSub),
			run.newTerminal && pickOrSubmenu(state.targets, "new-terminal", "Open Shell", "terminal", (t) => run.newTerminal!(t.nodeId, t.place), targetSub),
		],
		[foldItem(state.folded, run.fold)],
		[
			state.repository !== undefined && run.copyRepository && copyItem("copy-repository", "Copy Repository URL", run.copyRepository),
			state.projectRoot !== undefined && run.copyPath && copyItem("copy-path", "Copy Path", run.copyPath),
		],
	);
}

export function directoryMenu(
	state: { nodeName: string; connected: boolean; canAgent: boolean; canReveal: boolean; folded: boolean },
	run: { newRpcAgent?: () => void; newTerminal?: () => void; reveal?: () => void; copyPath: () => void; fold: () => void },
): MenuEntry[] {
	const on = state.connected;
	return groups(
		[rpcAgentItem(on, state.canAgent, run.newRpcAgent), shellItem(on, "Open Shell", run.newTerminal)],
		[revealItem(on && state.canReveal, run.reveal), copyItem("copy-path", "Copy Path", run.copyPath)],
		[foldItem(state.folded, run.fold)],
		[offlineNote(on, state.nodeName)],
	);
}

export interface SidebarBackgroundMenuState {
	groupBy: string;
	groupByOptions: readonly { id: string; label: string }[];
	canNewThread: boolean;
	checkoutNodes: readonly { id: string; name: string }[];
	hasFoldedGroups: boolean;
	canCollapseAll: boolean;
}

export interface SidebarBackgroundMenuActions {
	newThread?: () => void;
	addCheckout?: (nodeId: string) => void;
	cloneCheckout?: (nodeId: string) => void;
	addNode?: () => void;
	createWorkspace?: () => void;
	setGroupBy: (id: string) => void;
	expandAll?: () => void;
	collapseAll?: () => void;
}

export function sidebarBackgroundMenu(state: SidebarBackgroundMenuState, run: SidebarBackgroundMenuActions): MenuEntry[] {
	const nodeSub = (n: { id: string; name: string }) => ({ id: n.id, label: n.name });
	return groups(
		[
			state.canNewThread && run.newThread && item("new-thread", "New Thread", run.newThread, { icon: "sparkle", ...shortcut("agent.new") }),
			run.addCheckout && pickOrSubmenu(state.checkoutNodes, "add-checkout", "Add Repository", "folder", (n) => run.addCheckout!(n.id), nodeSub, { singleSuffix: "…" }),
			run.cloneCheckout && pickOrSubmenu(state.checkoutNodes, "clone-checkout", "Clone or Create Repository", "branch", (n) => run.cloneCheckout!(n.id), nodeSub, { singleSuffix: "…" }),
			run.addNode && item("add-node", "Add Machine / Node…", run.addNode, { icon: "node" }),
			run.createWorkspace && item("create-workspace", "New Workspace…", run.createWorkspace, { icon: "folder" }),
		],
		[
			item("group-by", "Group by", () => {}, {
				icon: "fold",
				submenu: state.groupByOptions.map((opt) => ({
					id: `group-by:${opt.id}`,
					label: opt.label,
					checked: state.groupBy === opt.id,
					run: () => run.setGroupBy(opt.id),
				})),
			}),
			state.hasFoldedGroups && run.expandAll && item("expand-all", "Expand All", run.expandAll, { icon: "fold" }),
			state.canCollapseAll && run.collapseAll && item("collapse-all", "Collapse All", run.collapseAll, { icon: "fold" }),
		],
	);
}
