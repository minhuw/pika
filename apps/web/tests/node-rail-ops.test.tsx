import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppToastProvider } from "../src/components/ui/toast";
import { type MenuEntry, menuItems } from "../src/nodes/chrome/Menu";
import { AddCheckoutDialog, completionParts, expandHome, matchFolders, UNDO_MS, UndoToast } from "../src/nodes/chrome/RailDialogs";
import { cleanTerminal, paneLabel } from "../src/nodes/client";
import type { AgentInfo, Checkout, TerminalInfo } from "../src/nodes/contract";
import { buildKeymap, focusOf, type PageCommands, resolveKey } from "../src/nodes/keys";
import { agentMatches } from "../src/nodes/workspace/AgentRail";
import { agentsForCheckoutRemoval } from "../src/nodes/workspace/agent-grouping";
import { placeKey, placeOfTerminal, type RailNode } from "../src/nodes/workspace/places";
import {
	type AddMenuState,
	addMenu,
	agentMenu,
	canonicalProjectMenu,
	checkoutMenu,
	directoryMenu,
	nodeMenu,
	otherMenu,
	projectMenu,
	sidebarBackgroundMenu,
	worktreeMenu,
} from "../src/nodes/workspace/rail-menus";
import { OTHER } from "../src/nodes/workspace/store";
import { folderCheckout, gitCheckout, rail, worktree } from "./support/checkouts";
import { DEFAULT_HOME, DEFAULT_REPO, makeAgent, makeNodeView, makeTerminal } from "./support/workspace";
import { makeRailOps, RailHarness, type RailHarnessProps, type RailOpCalls } from "./support/workspaceMount";

const REPO = gitCheckout("a", DEFAULT_REPO, { linked: [worktree(`${DEFAULT_REPO}-fix`, "fix")] });
const RAIL = rail("mac", [REPO]);
const MAIN = placeKey(REPO.id, DEFAULT_REPO);
const FIX = placeKey(REPO.id, `${DEFAULT_REPO}-fix`);
const ALL = ["terminal", "files", "agent"];
const MAC = { id: "m", name: "mac", canAgent: true };
const NODE01 = { id: "n", name: "node01", canAgent: true };
const noop = () => {};

const placedAt = (cwd: string): Partial<TerminalInfo> =>
	cwd.startsWith(`${DEFAULT_REPO}-fix`)
		? { checkoutId: REPO.id, worktreePath: `${DEFAULT_REPO}-fix` }
		: cwd.startsWith(DEFAULT_REPO)
			? { checkoutId: REPO.id, worktreePath: DEFAULT_REPO }
			: {};
const pane = (id: string, extra: Partial<TerminalInfo> = {}): TerminalInfo =>
	makeTerminal(id, { pid: 1, createdAt: 1, argv: ["zsh"], ...placedAt(extra.cwd ?? DEFAULT_REPO), ...extra });
const ag = (id: string, extra: Partial<AgentInfo> = {}): AgentInfo =>
	makeAgent(id, { runState: "running", createdAt: 1, ...placedAt(extra.cwd ?? DEFAULT_REPO), ...extra });
const node = (id: string, agents: AgentInfo[], extra: { host?: string } = {}) => makeNodeView(id, agents, extra);

const q = <T extends Element = HTMLElement>(root: ParentNode, sel: string) => root.querySelector<T>(sel)!;
const menuFor = (attr: string, value: string) => [...document.querySelectorAll(`[${attr}]`)].find((el) => el.getAttribute(attr) === value)!;
const items = (menu: Element) => [...menu.querySelectorAll("[data-menu-item]")].map((el) => el.getAttribute("data-menu-item"));
const attrs = (root: ParentNode, sel: string, attr: string) => [...root.querySelectorAll(sel)].map((el) => el.getAttribute(attr));
const openMenuFor = (row: Element, attr: string, value?: string) => {
	fireEvent.pointerDown(row, { button: 2 });
	fireEvent.contextMenu(row, { clientX: 10, clientY: 10 });
	return value !== undefined ? menuFor(attr, value) : q(document, `[${attr}]`);
};
const expectMenu = (row: Element, attr: string, expected: string[], value?: string) => {
	const m = openMenuFor(row, attr, value);
	expect(items(m)).toEqual(expected);
	return m;
};
const clickItem = (menu: Element, name: RegExp) => fireEvent.click(within(menu as HTMLElement).getByRole("menuitem", { name }));
const typeIn = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const pressKey = (el: Element, key: string) => fireEvent.keyDown(el, { key });
const resolve = (key: string, el: HTMLElement) =>
	resolveKey(buildKeymap(undefined, true), { key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }, focusOf(el));
const menuIds = (entries: readonly MenuEntry[], markSub = false) =>
	entries.map((e) =>
		e === "separator" ? "|" : "kind" in e ? (e.kind === "header" ? `#${e.label}` : `!${e.text}`) : markSub && e.submenu ? `${e.id}>` : e.id,
	);
const findEntry = (entries: readonly MenuEntry[], id: string) => menuItems(entries).find((e) => e.id === id);

describe("the rail's menus as data", () => {
	const agentRun = { focus: noop, copyCwd: noop, copySessionId: noop, closePane: noop, kill: noop };
	const checkoutRun = { rename: noop, settings: noop, reveal: noop, copyPath: noop, keep: noop, hide: noop };
	const worktreeRun = {
		newTerminal: noop,
		newAgent: noop,
		newRpcAgent: noop,
		reveal: noop,
		copyPath: noop,
		copyBranch: noop,
		remove: noop,
	};
	const projectRun = { newWorktree: noop, rename: noop, fold: noop, copyRepository: noop };
	const nodeRun = { newTerminal: noop, addCheckout: noop, copyFingerprint: noop, repair: noop, fold: noop };
	const dirRun = { newRpcAgent: noop, newTerminal: noop, reveal: noop, copyPath: noop, fold: noop };
	const repo = gitCheckout("a", DEFAULT_REPO);
	const clone = gitCheckout("b", `${DEFAULT_HOME}/src/repo`);
	const bare = gitCheckout("c", "/srv/repo.git", { worktrees: [worktree("/srv/repo-fix", "fix")] });
	const notes = folderCheckout("d", `${DEFAULT_HOME}/notes`);
	const baseAgent = { nodeName: "mac", exited: false, hasPane: true, section: "working" as const, sessionId: "s1", connected: true };
	const baseNode = { nodeName: "mac", connected: true, pinned: true, foldable: false, folded: false };
	const checkoutState = { nodeName: "mac", connected: true, checkout: repo, configured: false };
	const projectState = {
		nodeName: "mac",
		connected: true,
		persisted: true,
		collapsed: false,
		repository: "https://github.com/me/repo",
		worktreeFrom: [{ checkout: repo, label: "~/repo" }],
	};

	it("offers a live agent focus, copies, close and stop; an exited one only focus and copies", () => {
		expect(menuIds(agentMenu(baseAgent, agentRun))).toEqual(["focus", "|", "copy-cwd", "copy-session", "|", "close-pane", "kill"]);
		expect(findEntry(agentMenu(baseAgent, agentRun), "kill")).toMatchObject({ label: "Stop…", danger: true });
		expect(findEntry(agentMenu({ ...baseAgent, section: "quiet" }, agentRun), "kill")).toMatchObject({ label: "Stop" });
		const { sessionId: _, ...noSession } = baseAgent;
		const exited = menuIds(agentMenu({ ...noSession, exited: true, hasPane: false }, agentRun));
		expect(exited).toEqual(["focus", "|", "copy-cwd"]);
		for (const dead of ["rename", "mark-read", "mark-unread", "split-right", "split-down", "restart", "remove"])
			expect(exited).not.toContain(dead);
		expect(menuIds(agentMenu({ ...baseAgent, archived: false }, { ...agentRun, archive: noop, deleteAgent: noop }))).toEqual([
			"focus",
			"|",
			"copy-cwd",
			"copy-session",
			"|",
			"close-pane",
			"archive",
			"kill",
			"delete",
		]);
	});

	it("gives a project heading its worktree, rename, folding, and repository URL; with one checkout, the checkout's items too", () => {
		expect(menuIds(projectMenu(projectState, projectRun))).toEqual(["new-worktree", "|", "rename", "fold", "|", "copy-repository"]);
		expect(findEntry(projectMenu(projectState, projectRun), "rename")).toMatchObject({ label: "Rename Project…" });
		expect(menuIds(projectMenu({ ...projectState, persisted: false, repository: undefined, worktreeFrom: [] }, projectRun))).toEqual([
			"fold",
		]);
		const single = projectMenu({ ...projectState, checkout: checkoutState }, { ...projectRun, checkout: checkoutRun });
		expect(menuIds(single)).toEqual([
			"new-worktree",
			"|",
			"rename",
			"rename-checkout",
			"settings",
			"fold",
			"|",
			"reveal",
			"copy-path",
			"copy-repository",
			"|",
			"keep",
			"hide",
		]);
		expect(findEntry(single, "rename-checkout")).toMatchObject({ label: "Rename on mac…" });
		expect(findEntry(single, "hide")).toMatchObject({ label: "Remove from Workspace", danger: true });
		const made: string[] = [];
		const sub = findEntry(
			projectMenu(
				{
					...projectState,
					worktreeFrom: [
						{ checkout: repo, label: "~/repo" },
						{ checkout: clone, label: "~/src/repo" },
					],
				},
				{ ...projectRun, newWorktree: (id) => made.push(id) },
			),
			"new-worktree",
		)!.submenu!;
		expect(menuIds(sub)).toEqual([`new-worktree:${repo.id}`, `new-worktree:${clone.id}`]);
		menuItems(sub)[1]!.run!();
		expect(made).toEqual([clone.id]);
	});

	it("hides New Worktree and Worktree Settings for a folder or a bare repository, which cannot make worktrees", () => {
		const plusRun = { newTerminal: noop, newRpcAgent: noop, addCheckout: noop, newWorktree: noop, pair: noop };
		for (const checkout of [notes, bare]) {
			const alone = projectMenu(
				{ ...projectState, worktreeFrom: [{ checkout, label: "~/x" }], checkout: { ...checkoutState, checkout } },
				{ ...projectRun, checkout: checkoutRun },
			);
			expect(menuIds(alone)).not.toContain("new-worktree");
			expect(menuIds(alone)).not.toContain("settings");
			expect(menuIds(checkoutMenu({ ...checkoutState, checkout }, checkoutRun))).not.toContain("settings");
			expect(
				menuItems(
					addMenu(
						{
							nodes: [MAC],
							offline: [],
							unpaired: [],
							current: { node: "m", place: { place: `${checkout.id}:${checkout.path}`, name: "x", checkout } },
						},
						plusRun,
					),
				).map((e) => e.id),
			).toEqual(["new-rpc-agent", "new-terminal", "add-checkout"]);
		}
		const made: string[] = [];
		const mixed = findEntry(
			projectMenu(
				{
					...projectState,
					worktreeFrom: [
						{ checkout: bare, label: "/srv/repo.git" },
						{ checkout: repo, label: "~/repo" },
						{ checkout: notes, label: "~/notes" },
					],
				},
				{ ...projectRun, newWorktree: (id) => made.push(id) },
			),
			"new-worktree",
		)!;
		expect(mixed).toMatchObject({ label: "New Worktree…" });
		expect(mixed.submenu).toBeUndefined();
		mixed.run!();
		expect(made).toEqual([repo.id]);
	});

	it("gives a checkout its names, settings, place, and Keep or Remove from Workspace; a folder has no settings", () => {
		expect(menuIds(checkoutMenu(checkoutState, checkoutRun))).toEqual([
			"rename-checkout",
			"settings",
			"|",
			"reveal",
			"copy-path",
			"|",
			"keep",
			"hide",
		]);
		expect(menuIds(checkoutMenu({ ...checkoutState, checkout: notes, configured: true }, checkoutRun))).toEqual([
			"rename-checkout",
			"|",
			"reveal",
			"copy-path",
			"|",
			"hide",
		]);
	});

	it("gives a worktree card terminals, its path and branch, and removal only for a linked worktree", () => {
		const linked = { nodeName: "mac", connected: true, canAgent: true, linked: true, branch: "fix", prunable: false };
		expect(menuIds(worktreeMenu(linked, worktreeRun))).toEqual([
			"new-rpc-agent",
			"new-terminal",
			"|",
			"reveal",
			"copy-path",
			"copy-branch",
			"|",
			"remove-worktree",
		]);
		expect(findEntry(worktreeMenu(linked, worktreeRun), "remove-worktree")).toMatchObject({ label: "Remove Worktree…", danger: true });
		expect(menuIds(worktreeMenu({ ...linked, linked: false }, worktreeRun))).toEqual([
			"new-rpc-agent",
			"new-terminal",
			"|",
			"reveal",
			"copy-path",
			"copy-branch",
		]);
		const { branch: _, ...detached } = linked;
		expect(menuIds(worktreeMenu({ ...detached, prunable: true }, worktreeRun))).toEqual(["copy-path", "|", "remove-worktree"]);
		expect(
			menuIds(
				otherMenu(
					{ nodeName: "mac", connected: true, canAgent: true, folded: false },
					{ newTerminal: noop, newAgent: noop, newRpcAgent: noop, fold: noop },
				),
			),
		).toEqual(["new-rpc-agent", "new-terminal", "|", "fold"]);
	});

	it("leaves out what a node that is not connected cannot do, and says so once", () => {
		const offline = { ...baseAgent, nodeName: "node01", connected: false };
		expect(menuIds(agentMenu(offline, agentRun))).toEqual(["focus", "|", "copy-cwd", "copy-session", "|", "!node01 is not connected"]);
		expect(
			menuIds(
				projectMenu(
					{ ...projectState, nodeName: "node01", connected: false, checkout: { ...checkoutState, connected: false } },
					{ ...projectRun, checkout: checkoutRun },
				),
			),
		).toEqual(["rename", "fold", "|", "copy-path", "copy-repository", "|", "!node01 is not connected"]);
		expect(
			menuIds(worktreeMenu({ nodeName: "node01", connected: false, linked: true, branch: "fix", prunable: false }, worktreeRun)),
		).toEqual(["copy-path", "copy-branch", "|", "!node01 is not connected"]);
		expect(menuIds(nodeMenu({ ...baseNode, nodeName: "node01", connected: false }, nodeRun))).toEqual([
			"repair",
			"|",
			"!node01 is not connected",
		]);
		for (const m of [
			agentMenu(offline, agentRun),
			nodeMenu({ ...baseNode, nodeName: "x", connected: false, foldable: true }, nodeRun),
			checkoutMenu({ ...checkoutState, connected: false }, checkoutRun),
		]) {
			expect(menuItems(m).filter((e) => e.disabled)).toEqual([]);
		}
	});

	it("gives a node's menu its terminal, Add Repository, fingerprint, and re-pair", () => {
		expect(menuIds(nodeMenu({ ...baseNode, fingerprint: "ab", foldable: true }, nodeRun))).toEqual([
			"new-terminal",
			"add-checkout",
			"|",
			"copy-fingerprint",
			"repair",
			"|",
			"fold",
		]);
		expect(menuIds(nodeMenu({ ...baseNode, pinned: false }, nodeRun))).toEqual(["new-terminal", "add-checkout"]);
		const full = nodeMenu(
			{ ...baseNode, canAgent: true, host: "mac.local", fingerprint: "ab", foldable: true },
			{ ...nodeRun, newRpcAgent: noop, copyHost: noop, manageNode: noop },
		);
		expect(menuIds(full)).toEqual([
			"new-rpc-agent",
			"new-terminal",
			"add-checkout",
			"|",
			"copy-host",
			"copy-fingerprint",
			"manage-node",
			"repair",
			"|",
			"fold",
		]);
		expect(findEntry(full, "copy-host")).toMatchObject({ hint: "mac.local" });
	});

	it("builds canonicalProjectMenu, directoryMenu, and sidebarBackgroundMenu cleanly", () => {
		const picked: unknown[][] = [];
		const canonical = canonicalProjectMenu(
			{
				folded: false,
				repository: "https://github.com/me/repo",
				projectRoot: DEFAULT_REPO,
				targets: [
					{ nodeId: "mac", nodeName: "mac", place: `a:${DEFAULT_REPO}`, canAgent: true },
					{ nodeId: "linux", nodeName: "linux", place: "b:/srv/repo", canAgent: true },
				],
			},
			{
				newRpcAgent: (n, p) => picked.push(["agent", n, p]),
				newTerminal: (n, p) => picked.push(["shell", n, p]),
				fold: noop,
				copyRepository: noop,
				copyPath: noop,
			},
		);
		expect(menuIds(canonical)).toEqual(["new-rpc-agent", "new-terminal", "|", "fold", "|", "copy-repository", "copy-path"]);
		const canonicalWithRemove = canonicalProjectMenu(
			{ folded: false, repository: "https://github.com/me/repo", projectRoot: DEFAULT_REPO, targets: [] },
			{ fold: noop, copyRepository: noop, copyPath: noop, remove: noop },
		);
		expect(menuIds(canonicalWithRemove)).toEqual(["fold", "|", "copy-repository", "copy-path", "|", "remove"]);
		expect(findEntry(canonicalWithRemove, "remove")).toMatchObject({ label: "Remove from Workspace", danger: true });
		const sub = findEntry(canonical, "new-rpc-agent")!.submenu!;
		expect(menuIds(sub)).toEqual(["new-rpc-agent:mac", "new-rpc-agent:linux"]);
		menuItems(sub)[1]!.run!();
		expect(picked).toEqual([["agent", "linux", "b:/srv/repo"]]);
		expect(menuIds(directoryMenu({ nodeName: "mac", connected: true, canAgent: true, canReveal: true, folded: false }, dirRun))).toEqual([
			"new-rpc-agent",
			"new-terminal",
			"|",
			"reveal",
			"copy-path",
			"|",
			"fold",
		]);
		expect(menuIds(directoryMenu({ nodeName: "mac", connected: false, canAgent: true, canReveal: true, folded: true }, dirRun))).toEqual([
			"copy-path",
			"|",
			"fold",
			"|",
			"!mac is not connected",
		]);
		const bg = sidebarBackgroundMenu(
			{
				groupBy: "project",
				groupByOptions: [
					{ id: "project", label: "Projects" },
					{ id: "machine", label: "Machines" },
				],
				canNewThread: true,
				checkoutNodes: [{ id: "mac", name: "mac" }],
				hasFoldedGroups: true,
				canCollapseAll: true,
			},
			{ newThread: noop, addCheckout: noop, addNode: noop, createWorkspace: noop, setGroupBy: noop, expandAll: noop, collapseAll: noop },
		);
		expect(menuIds(bg)).toEqual([
			"new-thread",
			"add-checkout",
			"add-node",
			"create-workspace",
			"|",
			"group-by",
			"expand-all",
			"collapse-all",
		]);
		expect(menuIds(findEntry(bg, "group-by")!.submenu!)).toEqual(["group-by:project", "group-by:machine"]);
	});
});

describe("the rail's + menu", () => {
	const made: unknown[][] = [];
	const rec =
		(k: string) =>
		(...args: unknown[]) =>
			void made.push([k, ...args]);
	const run = {
		newTerminal: rec("terminal"),
		newRpcAgent: rec("agent"),
		addCheckout: rec("add"),
		newWorktree: rec("worktree"),
		pair: rec("pair"),
	};
	const plus = (state: Partial<AddMenuState>) => addMenu({ nodes: [], offline: [], unpaired: [], ...state }, run);
	const trigger = (entries: readonly MenuEntry[], id: string) => findEntry(entries, id)!.run!();
	beforeEach(() => void made.splice(0));

	it("uses the only connected node without asking, and makes things in its home", () => {
		const menu = plus({ nodes: [MAC] });
		expect(menuIds(menu, true)).toEqual(["new-rpc-agent", "new-terminal", "|", "add-checkout"]);
		trigger(menu, "new-terminal");
		expect(made).toEqual([["terminal", "m", undefined, false]]);
	});

	it("defaults to the worktree on screen, names where things land, and offers a new worktree of its checkout", () => {
		const menu = plus({
			nodes: [MAC],
			current: { node: "m", place: { place: "c:/p/atlas", name: "atlas · main", checkout: { ...gitCheckout("c", "/p/atlas"), id: "c" } } },
		});
		expect(menuIds(menu, true)).toEqual(["#atlas · main · mac", "new-rpc-agent", "new-terminal", "new-worktree", "|", "add-checkout"]);
		trigger(menu, "new-rpc-agent");
		trigger(menu, "new-worktree");
		expect(made).toEqual([
			["agent", "m", "c:/p/atlas"],
			["worktree", "m", "c"],
		]);
		expect(
			menuIds(
				plus({
					nodes: [MAC],
					current: { node: "m", place: { place: "f:/p/notes", name: "notes", checkout: folderCheckout("f", "/p/notes") } },
				}),
				true,
			),
		).not.toContain("new-worktree");
	});

	it("groups several connected nodes under their names when none is on screen, so one choice picks both", () => {
		const menu = plus({ nodes: [MAC, NODE01] });
		expect(menuIds(menu, true)).toEqual([
			"#mac",
			"m:new-rpc-agent",
			"m:new-terminal",
			"m:add-checkout",
			"|",
			"#node01",
			"n:new-rpc-agent",
			"n:new-terminal",
			"n:add-checkout",
		]);
		trigger(menu, "n:add-checkout");
		expect(made).toEqual([["add", "n"]]);
		expect(menuIds(plus({ nodes: ["a", "b", "c", "d", "e"].map((id) => ({ ...MAC, id, name: id })) }), true)).toEqual([
			"node:a>",
			"node:b>",
			"node:c>",
			"node:d>",
			"node:e>",
		]);
	});

	it("puts the node on screen first and the other connected nodes in submenus", () => {
		const menu = plus({ nodes: [MAC, NODE01], current: { node: "n" } });
		expect(menuIds(menu, true)).toEqual(["#node01", "new-rpc-agent", "new-terminal", "|", "add-checkout", "|", "#Other nodes", "node:m>"]);
		const other = findEntry(menu, "node:m")!;
		expect(menuIds(other.submenu!, true)).toEqual(["new-rpc-agent", "new-terminal", "|", "add-checkout"]);
		trigger(other.submenu!, "new-rpc-agent");
		expect(made).toEqual([["agent", "m", undefined]]);
	});

	it("offers pairing, or says why, when no node is connected", () => {
		expect(menuIds(plus({ unpaired: [{ id: "m", name: "mac" }] }), true)).toEqual([
			"!No node is paired with this browser yet",
			"|",
			"pair:m",
		]);
		expect(menuIds(plus({ offline: ["mac", "node01"] }), true)).toEqual(["!mac and node01 are not connected"]);
		expect(menuIds(plus({}), true)).toEqual(["!No node is connected"]);
		menuItems(plus({ unpaired: [{ id: "m", name: "mac" }] }))[0]!.run!();
		expect(made).toEqual([["pair", "m"]]);
	});
});

describe("the rail's operations", () => {
	let calls: RailOpCalls;
	beforeEach(() => {
		localStorage.clear();
		Element.prototype.scrollIntoView = () => {};
		calls = {};
	});
	afterEach(() => {
		localStorage.clear();
		vi.useRealTimers();
	});

	const mountRail = (
		opts: {
			nodes: RailHarnessProps["nodes"];
			capabilities?: readonly string[];
			railNode?: RailNode;
			railNodeOf?: (id: string) => RailNode;
			place?: string;
		} & Pick<RailHarnessProps, "onNewThread" | "canNewThread" | "workspaces" | "onAddNode" | "onManageNodes" | "onCreateWorkspace">,
	) => {
		const commandsRef: React.RefObject<PageCommands> = { current: {} };
		const { nodes, capabilities = ALL, railNode = RAIL, railNodeOf, place = MAIN, ...cb } = opts;
		const ops = {
			...makeRailOps(calls, capabilities),
			connected: (id: string) => nodes.some((n) => n.info.id === id && n.link.kind === "ready"),
		};
		const view = render(
			<RailHarness
				wrapper="aside"
				nodes={nodes}
				railNodeOf={railNodeOf ?? (() => railNode)}
				currentNode="mac"
				currentPlace={place}
				commandsRef={commandsRef}
				ops={ops}
				{...cb}
				onAgent={(k) => (calls.agent ??= []).push([k])}
				onPlace={(n, at) => (calls.place ??= []).push([n, at])}
				canClosePane={(k) => !k.endsWith("gone")}
				onClosePane={(k) => (calls.closePane ??= []).push([k])}
				onKill={(k: string, confirm?: boolean) => (calls.kill ??= []).push([k, confirm])}
			/>,
		);
		return { ...view, run: (action: keyof PageCommands) => act(() => void commandsRef.current[action]?.()) };
	};

	const switchView = (c: HTMLElement, view: "workspace" | "project" | "machine" | "directory" | "recents") => {
		fireEvent.click(q(c, "[data-group-by-trigger]"));
		fireEvent.click(q(document, `[data-group-by-menu] [data-group-by-option='${view}']`));
	};
	const HEADING = `project:mac\nrepo:${REPO.repository}`;
	const card = (c: HTMLElement, path: string) => q(c, `[data-worktree-card='${path}'] [data-worktree-open]`);

	it("opens an agent's menu in both views and runs its items", () => {
		const { container } = mountRail({
			nodes: [node("mac", [ag("busy"), ag("gone", { runState: "hibernated", exited: { code: 0, signal: null } })])],
		});
		const menu = openMenuFor(q(container, "[data-agent-row='agent:busy']"), "data-agent-menu", "mac\nagent:busy");
		expect(items(menu)).toEqual(expect.arrayContaining(["focus", "kill"]));
		clickItem(menu, /Kill|Stop/);
		expect(calls.kill).toEqual([["mac\nagent:busy", true]]);
		switchView(container, "recents");
		expect(items(openMenuFor(q(container, "[data-agent-row='agent:gone']"), "data-agent-menu", "mac\nagent:gone"))).toEqual(
			expect.arrayContaining(["focus", "copy-cwd"]),
		);
	});

	it("opens inline rename on a project heading with F2", () => {
		const { container, run } = mountRail({ nodes: [node("mac", [ag("busy")])] });
		const heading = q(container, "[data-project-heading]");
		heading.focus();
		expect(resolve("F2", heading)).toBe("rail.rename");
		run("rail.rename");
		const field = q<HTMLInputElement>(container, "[data-inline-rename]");
		expect(field.value).toBe("repo");
		typeIn(field, "Reviewer");
		pressKey(field, "Enter");
		expect(calls.renameProject).toEqual([[RAIL.projects[0], "Reviewer"]]);
		expect(container.querySelector("[data-inline-rename]")).toBeNull();
	});

	it("nests project, worktree cards (main first, branch as meta), and agents; a card opens its place", () => {
		const { container } = mountRail({ nodes: [node("mac", [ag("a"), ag("w", { runState: "running", cwd: `${DEFAULT_REPO}-fix` })])] });
		const project = q(container, "[data-project]");
		expect(q(project, "[data-project-name]").textContent).toBe("repo");
		expect(q(project, "[data-project-heading]").getAttribute("data-tip")).toContain("repo");
		expect(project.querySelector("[data-checkout-row]")).toBeNull();
		fireEvent.click(q(project, "[data-project-new-thread]"));
		expect(calls.newRpcAgent).toEqual([["mac", MAIN]]);
		const cards = [...project.querySelectorAll("[data-worktree-card]")];
		expect(cards.map((c) => c.getAttribute("data-worktree-card"))).toEqual([DEFAULT_REPO, `${DEFAULT_REPO}-fix`]);
		expect(cards.map((c) => c.querySelector("[data-worktree-meta]")?.textContent)).toEqual(["main", "fix"]);
		expect(q(cards[0]!, "[data-worktree-open]").hasAttribute("data-main")).toBe(true);
		expect(attrs(cards[1]!, "[data-agent-row]", "data-agent-row")).toEqual(["agent:w"]);
		expect(card(container, DEFAULT_REPO).getAttribute("aria-current")).toBe("true");
		fireEvent.click(card(container, `${DEFAULT_REPO}-fix`));
		expect(calls.place).toEqual([["mac", FIX]]);
		fireEvent.click(q(project, "[data-project-heading]"));
		expect(calls.setCollapsed).toEqual([[RAIL.projects[0], true]]);
	});

	it("gives the project heading, worktree cards, and Other their menus; F2 renames, Delete removes", () => {
		const { container, run } = mountRail({ nodes: [node("mac", [ag("a"), ag("x", { runState: "running", cwd: "/srv" })])] });
		const heading = q(container, "[data-project-heading]");
		clickItem(
			expectMenu(
				heading,
				"data-project-menu",
				[
					"new-rpc-agent",
					"new-terminal",
					"new-worktree",
					"rename",
					"rename-checkout",
					"settings",
					"fold",
					"reveal",
					"copy-path",
					"copy-branch",
					"copy-repository",
					"keep",
					"hide",
				],
				HEADING,
			),
			/New Worktree/,
		);
		expect(calls.newWorktree).toEqual([["mac", REPO.id]]);
		fireEvent.click(q(container, "[data-project] [data-card-more]"));
		clickItem(q(document, "[data-project-menu]"), /Worktree Settings/);
		expect(calls.checkoutSettings).toEqual([["mac", REPO]]);

		clickItem(
			expectMenu(
				card(container, `${DEFAULT_REPO}-fix`),
				"data-worktree-menu",
				["new-rpc-agent", "new-terminal", "reveal", "copy-path", "copy-branch", "remove-worktree"],
				`place:mac\n${FIX}`,
			),
			/New Agent/,
		);
		expect(calls.newRpcAgent).toEqual([["mac", FIX]]);
		const mainMenu = openMenuFor(card(container, DEFAULT_REPO), "data-worktree-menu", `place:mac\n${MAIN}`);
		expect(items(mainMenu)).not.toContain("remove-worktree");
		pressKey(mainMenu, "Escape");

		const other = q(container, `[data-worktree-card='${OTHER}']`);
		expect(attrs(other, "[data-agent-row]", "data-agent-row")).toEqual(["agent:x"]);
		pressKey(
			expectMenu(q(other, "[data-worktree-open]"), "data-worktree-menu", ["new-rpc-agent", "new-terminal", "fold"], `place:mac\n${OTHER}`),
			"Escape",
		);

		card(container, `${DEFAULT_REPO}-fix`).focus();
		run("rail.remove");
		expect(calls.removeWorktree).toHaveLength(1);
		expect(calls.removeWorktree![0]!.slice(0, 2)).toEqual(["mac", REPO]);
		expect((calls.removeWorktree![0]![2] as { path: string }).path).toBe(`${DEFAULT_REPO}-fix`);
		heading.focus();
		run("rail.remove");
		expect(calls.hideCheckout).toEqual([["mac", REPO]]);
		expect(resolve("F2", heading)).toBe("rail.rename");
		run("rail.rename");
		const field = q<HTMLInputElement>(container, "[data-inline-rename]");
		expect(field.value).toBe("repo");
		typeIn(field, "Atlas");
		pressKey(field, "Enter");
		expect(calls.renameProject).toEqual([[RAIL.projects[0], "Atlas"]]);

		clickItem(openMenuFor(q(container, "[data-project-heading]"), "data-project-menu"), /Rename on mac/);
		const onNode = q<HTMLInputElement>(container, "[data-inline-rename]");
		typeIn(onNode, "repo (mac)");
		fireEvent.blur(onNode);
		expect(calls.renameCheckout).toEqual([["mac", REPO, "repo (mac)"]]);
	});

	it("shows each checkout's path when two checkouts share a project, and git's markers on cards", () => {
		const clone = gitCheckout("b", `${DEFAULT_HOME}/src/repo`, {
			source: "configured",
			linked: [
				worktree(`${DEFAULT_HOME}/src/repo-old`, undefined, { locked: true }),
				worktree(`${DEFAULT_HOME}/src/repo-gone`, "gone", { prunable: true }),
			],
		});
		const two = rail("mac", [REPO, clone]);
		expect(two.projects).toHaveLength(1);
		const { container } = mountRail({ nodes: [node("mac", [ag("a")])], railNode: two });
		const rows = [...container.querySelectorAll("[data-checkout-row]")];
		expect(rows.map((r) => q(r, "[data-checkout-path]").textContent)).toEqual(["~/repo", "~/src/repo"]);
		expect(q(container, "[data-project-heading]").textContent).not.toContain("~/");
		const old = q(container, `[data-worktree-card='${DEFAULT_HOME}/src/repo-old']`);
		expect(attrs(old, "[data-worktree-mark]", "data-worktree-mark")).toEqual(["detached", "locked"]);
		expect(q(old, "[data-worktree-meta]").textContent).toBe("0123456");
		expect(container.querySelector(`[data-worktree-card='${DEFAULT_HOME}/src/repo-gone'] [data-worktree-mark='prunable']`)).not.toBeNull();
		clickItem(
			expectMenu(
				rows[1]!,
				"data-checkout-menu",
				["rename-checkout", "settings", "reveal", "copy-path", "hide"],
				`checkout:mac\n${clone.id}`,
			),
			/Remove from Workspace/,
		);
		expect(calls.hideCheckout).toEqual([["mac", clone]]);
		expectMenu(q(container, "[data-project-heading]"), "data-project-menu", ["new-worktree", "rename", "fold", "copy-repository"], HEADING);
	});

	it("routes Remove from Workspace and rail.remove on a checkout-less canonical project to ops.removeProject", () => {
		const orphan = ag("orphan-1", {
			cwd: `${DEFAULT_HOME}/tokenzhang.com`,
			checkoutId: undefined,
			worktreePath: undefined,
			projectKey: "repo:https://github.com/me/tokenzhang.com",
			projectName: "tokenzhang.com",
			projectRoot: `${DEFAULT_HOME}/tokenzhang.com`,
		});
		const { container, run } = mountRail({ nodes: [node("mac", [orphan])], railNode: rail("mac", []) });
		const heading = q(container, "[data-project-heading]");
		clickItem(
			expectMenu(
				heading,
				"data-canonical-project-menu",
				["fold", "copy-repository", "copy-path", "remove"],
				"repo:https://github.com/me/tokenzhang.com",
			),
			/Remove from Workspace/,
		);
		expect(calls.removeProject).toHaveLength(1);
		expect((calls.removeProject![0]![0] as { projectKey: string }).projectKey).toBe("repo:https://github.com/me/tokenzhang.com");

		heading.focus();
		run("rail.remove");
		expect(calls.removeProject).toHaveLength(2);
	});

	it("matches only the removed checkout's unarchived coding agents without leaking to sibling or nested checkouts", () => {
		const parentFolder: Checkout = {
			id: "c-code",
			kind: "folder",
			path: `${DEFAULT_HOME}/Code`,
			project: "Code",
			name: "Code",
			source: "configured",
			settings: {},
			worktrees: [],
		};
		const childRepo = gitCheckout("c-app", `${DEFAULT_HOME}/Code/app`, { repository: "https://github.com/me/app" });
		const cloneRepo = gitCheckout("c-clone", `${DEFAULT_HOME}/src/app`, { repository: "https://github.com/me/app" });

		const inChild = ag("a-child", {
			cwd: childRepo.path,
			checkoutId: childRepo.id,
			worktreePath: childRepo.path,
			projectKey: `repo:${childRepo.repository}`,
			projectRoot: childRepo.path,
		});
		const inClone = ag("a-clone", {
			cwd: cloneRepo.path,
			checkoutId: cloneRepo.id,
			worktreePath: cloneRepo.path,
			projectKey: `repo:${cloneRepo.repository}`,
			projectRoot: cloneRepo.path,
		});
		const unplacedSameRepo = ag("a-deleted-wt", {
			cwd: `${DEFAULT_HOME}/Code/app-old`,
			checkoutId: undefined,
			worktreePath: undefined,
			projectKey: `repo:${childRepo.repository}`,
			projectRoot: childRepo.path,
		});
		const archivedSame = ag("a-archived", {
			archived: true,
			cwd: childRepo.path,
			checkoutId: childRepo.id,
			worktreePath: childRepo.path,
			projectKey: `repo:${childRepo.repository}`,
			projectRoot: childRepo.path,
		});
		const conv = ag("a-conv", { kind: "conversation", cwd: childRepo.path });
		const inParent = ag("a-parent", {
			cwd: parentFolder.path,
			checkoutId: parentFolder.id,
			worktreePath: parentFolder.path,
			projectRoot: parentFolder.path,
		});
		const inOtherRepo = ag("a-other", {
			cwd: `${DEFAULT_HOME}/Code/other`,
			checkoutId: undefined,
			worktreePath: undefined,
			projectKey: "repo:https://github.com/me/other",
			projectRoot: `${DEFAULT_HOME}/Code/other`,
		});

		const allAgents = [inChild, inClone, unplacedSameRepo, archivedSame, conv, inParent, inOtherRepo];
		const view = node("mac", allAgents);

		const singleRail = rail("mac", [parentFolder, childRepo]);
		const singlePlaceOf = (item: Pick<TerminalInfo, "checkoutId" | "worktreePath">) => placeOfTerminal(singleRail.places, item);
		// Removing parent folder ~/Code must NOT touch ~/Code/app's or other repos' agents.
		expect(agentsForCheckoutRemoval(view, parentFolder, singleRail, singlePlaceOf).map((a) => a.agentId)).toEqual(["a-parent"]);
		// Removing sole listed checkout ~/Code/app matches every unarchived coding agent that would otherwise keep the same repo project card alive, excluding archived, conversations, and other repos.
		expect(agentsForCheckoutRemoval(view, childRepo, singleRail, singlePlaceOf).map((a) => a.agentId)).toEqual([
			"a-child",
			"a-clone",
			"a-deleted-wt",
		]);

		// When two checkouts share the same repository on one node, removing only the second clone must NOT archive the first checkout's threads.
		const multiRail = rail("mac", [childRepo, cloneRepo]);
		const multiPlaceOf = (item: Pick<TerminalInfo, "checkoutId" | "worktreePath">) => placeOfTerminal(multiRail.places, item);
		expect(agentsForCheckoutRemoval(view, cloneRepo, multiRail, multiPlaceOf).map((a) => a.agentId)).toEqual(["a-clone"]);
	});

	it("hides filter at rest with no persistent toggle, reveals and focuses via shortcut, filters cleanly, and collapses on Escape or empty blur", () => {
		const nodes = [
			node("mac", [ag("alpha"), ag("beta", { runState: "waiting_approval", cwd: "/srv/data" })]),
			node("node01", [ag("gamma", { cwd: DEFAULT_REPO })]),
		];
		const { container, run } = mountRail({ nodes });
		expect(container.querySelector("[data-rail-filter-toggle]")).toBeNull();
		expect(container.querySelector("[data-agent-filter]")).toBeNull();
		run("rail.filter");
		const filter = q<HTMLInputElement>(container, "[data-agent-filter]");
		expect(filter.hasAttribute("data-rail-filter")).toBe(true);
		expect(document.activeElement).toBe(filter);

		const shown = () => attrs(container, "[data-agent-row]", "data-agent-row").sort();
		for (const [query, expected] of [
			["alp", ["agent:alpha"]],
			["node01", ["agent:gamma"]],
			["/srv", ["agent:beta"]],
			["repo", ["agent:alpha", "agent:gamma"]],
		] as const) {
			typeIn(filter, query);
			expect(shown()).toEqual(expected);
		}
		typeIn(filter, "zzz");
		expect(q(container, "[data-no-matches]").textContent).toContain("zzz");
		pressKey(filter, "Escape");
		expect(container.querySelector("[data-agent-filter]")).toBeNull();
		expect(shown()).toEqual(["agent:alpha", "agent:beta", "agent:gamma"]);

		run("rail.find");
		const reopened = q<HTMLInputElement>(container, "[data-agent-filter]");
		expect(document.activeElement).toBe(reopened);
		expect(resolve("/", reopened)).toBeUndefined();
		expect(resolve("/", q(container, "[data-agent-row]"))).toBe("rail.find");
		fireEvent.blur(reopened);
		expect(container.querySelector("[data-agent-filter]")).toBeNull();

		const agent = { key: "k", node: nodes[0]!, agent: { ...nodes[0]!.agents![0]!, cwd: "/x" }, place: MAIN, where: "main · repo" };
		expect(agentMatches(agent, "REPO")).toBe(true);
		expect(agentMatches(agent, "MAIN ·")).toBe(true);
		run("rail.filter");
		typeIn(q<HTMLInputElement>(container, "[data-agent-filter]"), "fix");
		expect(container.querySelector(`[data-worktree-card='${DEFAULT_REPO}-fix']`)).not.toBeNull();
	});

	it("offers pure Create menu from + (never Group by, even offline), hides empty Other, and supports Workspace/Directory quick-add", () => {
		const { container, unmount } = mountRail({ nodes: [node("mac", [])], onCreateWorkspace: vi.fn(), onAddNode: vi.fn() });
		fireEvent.click(q(container, "[data-rail-add]"));
		const menu = q(document, "[data-add-menu]");
		expect(menu.textContent).not.toContain("Group by");
		expect(items(menu)).toEqual([
			"new-rpc-agent",
			"create-workspace",
			"add-checkout",
			"new-worktree",
			"new-terminal",
			"add-node",
			"collapse-all",
		]);
		clickItem(menu, /New Worktree/);
		expect(calls.newWorktree).toEqual([["mac", REPO.id]]);
		unmount();

		const onCreateWorkspace = vi.fn();
		const onAddNode = vi.fn();
		const offlineNode = makeNodeView("mini", [], { ready: false, home: DEFAULT_HOME });
		const offlineView = mountRail({
			nodes: [offlineNode],
			railNode: rail("mini", []),
			place: OTHER,
			canNewThread: false,
			onCreateWorkspace,
			onAddNode,
		});
		expect(q<HTMLButtonElement>(offlineView.container, "[data-new-rpc-agent]").disabled).toBe(true);
		expect(q(offlineView.container, "[data-new-rpc-agent]").getAttribute("data-new-agent-offline")).toBe("true");
		fireEvent.click(q(offlineView.container, "[data-rail-add]"));
		const offlineMenu = q(document, "[data-add-menu]");
		expect(offlineMenu.textContent).not.toContain("Group by");
		expect(items(offlineMenu)).toEqual(["new-rpc-agent", "create-workspace", "add-checkout", "add-node", "collapse-all"]);
		expect(q(offlineMenu, "[data-menu-item='new-rpc-agent']").getAttribute("aria-disabled")).toBe("true");
		clickItem(offlineMenu, /New Workspace/);
		expect(onCreateWorkspace).toHaveBeenCalledTimes(1);
		offlineView.unmount();

		const empty = mountRail({ nodes: [node("mac", [])], railNode: rail("mac", []), place: OTHER });
		expect(empty.container.querySelector(`[data-worktree-card='${OTHER}']`)).toBeNull();
		expect(empty.container.querySelector("[data-node]")).toBeNull();
		fireEvent.click(q(empty.container, "[data-rail-add]"));
		const plain = q(document, "[data-add-menu]");
		expect(items(plain)).toEqual(["new-rpc-agent", "add-checkout", "new-terminal", "collapse-all"]);
		clickItem(plain, /Add Existing Repository/);
		expect(calls.addCheckout).toEqual([["mac"]]);
		fireEvent.click(q(empty.container, "[data-empty-add-checkout]"));
		expect(calls.addCheckout).toHaveLength(2);
		empty.unmount();

		const customDir = `${DEFAULT_HOME}/scratch-lab`;
		const ws = {
			id: "ws-1",
			slug: "launch",
			name: "Launch",
			roomName: "ws-launch",
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-01T00:00:00Z",
			memberCount: 0,
			unreadCount: 0,
		};
		const wsRail = mountRail({
			nodes: [node("mac", [ag("custom", { cwd: customDir, checkoutId: undefined, worktreePath: undefined })])],
			railNode: rail("mac", []),
			place: OTHER,
			workspaces: [ws],
		});
		switchView(wsRail.container, "workspace");
		fireEvent.click(q(wsRail.container, "[data-workspace-new-thread='ws-1']"));
		expect(calls.newRpcAgent?.at(-1)).toEqual(["mac", OTHER, { workspaceId: "ws-1" }]);
		switchView(wsRail.container, "directory");
		fireEvent.click(q(wsRail.container, `[data-directory-new-thread='${customDir}']`));
		expect(calls.newRpcAgent?.at(-1)).toEqual(["mac", OTHER, { cwd: customDir }]);
		wsRail.unmount();

		const multi = mountRail({ nodes: [node("mac", []), node("linux", [])], railNode: rail("mac", []), place: OTHER });
		switchView(multi.container, "machine");
		expectMenu(q(multi.container, "[data-node-projects='mac'] [data-node]"), "data-node-menu", [
			"new-rpc-agent",
			"new-terminal",
			"add-checkout",
			"copy-fingerprint",
			"repair",
			"fold",
		]);
	});

	it("opens polished right-click menus across project cards, machine cards, directories, canonical projects, and sidebar background", () => {
		const linuxRepo = gitCheckout("b", "/srv/repo", { repository: REPO.repository });
		const linuxRail = rail("linux", [linuxRepo]);
		const macNode = node("mac", [ag("a")], { host: "mac-studio.local" });
		const linuxNode = node("linux", [ag("b", { cwd: "/srv/repo", checkoutId: linuxRepo.id, worktreePath: "/srv/repo" })], {
			host: "10.0.0.42",
		});
		const onAddNode = vi.fn();

		const single = mountRail({ nodes: [macNode], onNewThread: vi.fn(), onAddNode, onManageNodes: vi.fn(), onCreateWorkspace: vi.fn() });
		const projMenu = openMenuFor(q(single.container, "[data-project-heading]"), "data-project-menu", HEADING);
		expect(document.querySelector("[data-sidebar-bg-menu]")).toBeNull();
		clickItem(projMenu, /New Agent/);
		expect(calls.newRpcAgent).toEqual([["mac", MAIN]]);

		const bgMenu = openMenuFor(q(single.container, "[data-rail-list]"), "data-sidebar-bg-menu");
		expect(items(bgMenu)).toEqual(
			expect.arrayContaining(["new-thread", "add-checkout", "add-node", "create-workspace", "group-by", "collapse-all"]),
		);
		clickItem(bgMenu, /Add Machine/);
		expect(onAddNode).toHaveBeenCalledTimes(1);

		switchView(single.container, "directory");
		clickItem(
			expectMenu(q(single.container, "[data-directory-group]"), "data-directory-menu", [
				"new-rpc-agent",
				"new-terminal",
				"reveal",
				"copy-path",
				"fold",
			]),
			/^Collapse$/,
		);
		expect(single.container.querySelector("[data-agent-row='agent:a']")).toBeNull();

		switchView(single.container, "machine");
		clickItem(
			expectMenu(
				q(single.container, "[data-machine-group='mac'] [data-node='mac']"),
				"data-node-menu",
				["new-rpc-agent", "new-terminal", "add-checkout", "copy-host", "copy-fingerprint", "manage-node", "repair", "fold"],
				"mac",
			),
			/^Collapse$/,
		);
		expect(single.container.querySelector("[data-machine-group='mac'] [data-agent-row='agent:a']")).toBeNull();
		single.unmount();

		localStorage.clear();
		const multi = mountRail({ nodes: [macNode, linuxNode], railNodeOf: (id) => (id === "linux" ? linuxRail : RAIL) });
		expectMenu(q(multi.container, "[data-project-heading]"), "data-canonical-project-menu", [
			"new-rpc-agent",
			"new-terminal",
			"fold",
			"copy-repository",
			"copy-path",
			"remove",
		]);
		multi.unmount();
	});
});

describe("Add Repository", () => {
	it("splits, expands, and matches typed paths", () => {
		for (const [input, out] of [
			["~", DEFAULT_HOME],
			["~/src", `${DEFAULT_HOME}/src`],
			["/srv", "/srv"],
			["src", undefined],
		] as const)
			expect(expandHome(input, DEFAULT_HOME)).toBe(out);
		expect(completionParts("~/co")).toEqual({ dir: "~/", prefix: "co" });
		expect(completionParts("/")).toEqual({ dir: "/", prefix: "" });
		expect(matchFolders(["Code", ".config", "docs"], "c")).toEqual(["Code"]);
		expect(matchFolders(["Code", ".config", "docs"], ".c")).toEqual([".config"]);
	});

	it("completes folders from the node, adds on Enter, and shows the node's error in place", async () => {
		const listed: string[] = [];
		const added: string[] = [];
		render(
			<AddCheckoutDialog
				nodeName="mac"
				home={DEFAULT_HOME}
				onCancel={() => {}}
				listFolders={async (dir) => (
					listed.push(dir), dir === DEFAULT_HOME ? ["Code", "docs", ".cache"] : dir === `${DEFAULT_HOME}/Code` ? ["pika"] : []
				)}
				onAdd={async (path) => {
					added.push(path);
					if (path.endsWith("missing")) throw new Error(`not_found: no directory ${DEFAULT_HOME}/missing`);
				}}
			/>,
		);
		const field = q<HTMLInputElement>(document, "[data-add-checkout-path]");
		await waitFor(() => expect(document.querySelectorAll("[data-folder]")).toHaveLength(2));
		expect(listed).toEqual([DEFAULT_HOME]);
		typeIn(field, "~/C");
		await waitFor(() => expect(attrs(document, "[data-folder]", "data-folder")).toEqual(["Code"]));
		pressKey(field, "Tab");
		expect(field.value).toBe("~/Code/");
		await waitFor(() => expect(document.querySelector("[data-folder='pika']")).not.toBeNull());
		pressKey(field, "ArrowDown");
		pressKey(field, "Enter");
		expect(field.value).toBe("~/Code/pika/");
		pressKey(field, "Enter");
		await waitFor(() => expect(added).toEqual([`${DEFAULT_HOME}/Code/pika`]));
		for (const [val, err] of [
			["~/missing", "no directory"],
			["relative", "absolute path"],
		] as const) {
			typeIn(field, val);
			pressKey(field, "Enter");
			await waitFor(() => expect(q(document, "[data-dialog-error]").textContent).toContain(err));
		}
	});
});

describe("the undo notice", () => {
	afterEach(() => vi.useRealTimers());

	it("offers Undo for five seconds, held while hovered", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const done = vi.fn();
		render(
			<AppToastProvider>
				<UndoToast notice={{ id: 1, message: "Removed repo from Workspace", undo: vi.fn() }} onDone={done} />
			</AppToastProvider>,
		);
		const toast = q(document, "[data-undo-notice]");
		expect(toast.textContent).toContain("Removed repo from Workspace");
		act(() => vi.advanceTimersByTime(UNDO_MS - 1_000));
		const viewport = toast.closest<HTMLElement>("[data-slot='toast-viewport']")!;
		fireEvent.mouseEnter(viewport);
		act(() => vi.advanceTimersByTime(10_000));
		expect(done).not.toHaveBeenCalled();
		fireEvent.mouseLeave(viewport);
		act(() => vi.advanceTimersByTime(1_100));
		expect(done).toHaveBeenCalledTimes(1);
	});

	it("runs the undo and closes", async () => {
		const done = vi.fn();
		const undo = vi.fn(async () => {});
		render(
			<AppToastProvider>
				<UndoToast notice={{ id: 2, message: "Removed", undo }} onDone={done} />
			</AppToastProvider>,
		);
		fireEvent.click(q(document, "[data-undo]"));
		await waitFor(() => expect(done).toHaveBeenCalled());
		expect(undo).toHaveBeenCalledTimes(1);
	});
});

describe("terminal names", () => {
	it("puts the user's name first and cleans it", () => {
		const named = cleanTerminal(pane("t", { title: "zsh", label: "Mine\u001b[31m" }));
		expect(named.label).toBe("Mine");
		expect(paneLabel(named)).toBe("Mine");
		expect(paneLabel(cleanTerminal({ ...named, label: "" }))).toBe("zsh");
	});
});
