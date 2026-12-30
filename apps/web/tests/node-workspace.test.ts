import { describe, expect, it } from "vitest";
import { menuItems } from "../src/nodes/chrome/Menu";
import { dropZone, zonePreview } from "../src/nodes/workspace/drop-zone";
import {
	buildSplit,
	type GroupTree,
	leaves,
	parseTree,
	placeBeside,
	removeLeaf,
	setRatio,
	siblingOf,
} from "../src/nodes/workspace/layout-tree";
import {
	activate,
	activeTab,
	addTab,
	agentTab,
	browserTab,
	closeOthers,
	closeTab,
	createWorkspace,
	diffTab,
	fileTab,
	groupOf,
	groupOrder,
	moveTab,
	pruneTerminals,
	reopenClosed,
	restoreWorkspace,
	setPanes,
	setPinned,
	splitTab,
	storeWorkspace,
	terminalTab,
	type Workspace,
} from "../src/nodes/workspace/model";
import { placeOpen } from "../src/nodes/workspace/placement";
import { placeKey } from "../src/nodes/workspace/places";
import { NodeWorkspaces, WORKSPACE_KEY_PREFIX } from "../src/nodes/workspace/store";
import { tabMenuItems, type WorkspaceActions } from "../src/nodes/workspace/WorkspaceView";
import { cid } from "./support/checkouts";

const split = (direction: "row" | "column", first: GroupTree, second: GroupTree, ratio = 0.5): GroupTree => ({
	type: "split",
	direction,
	ratio,
	first,
	second,
});
const leaf = (groupId: string): GroupTree => ({ type: "leaf", groupId });
const workspace = (...ids: string[]): Workspace =>
	ids.reduce((ws, id) => addTab(ws, id.startsWith("/") ? fileTab(id) : terminalTab(id, `term:${id}`)), createWorkspace("g1"));
const order = (ws: Workspace, groupId = ws.activeGroupId) => ws.groups[groupId]!.tabOrder;

describe("the group tree", () => {
	const t3 = split("row", leaf("a"), split("column", leaf("b"), leaf("c")));

	it("splits a group to any side, and promotes the sibling when a group goes", () => {
		expect([buildSplit("a", "b", "right"), buildSplit("a", "b", "up")]).toEqual([
			split("row", leaf("a"), leaf("b")),
			split("column", leaf("b"), leaf("a")),
		]);
		const tree = placeBeside(placeBeside(leaf("a"), "b", "a", "right"), "c", "b", "down");
		expect([
			tree,
			leaves(tree),
			siblingOf(tree, "b"),
			siblingOf(tree, "a"),
			removeLeaf(tree, "b"),
			removeLeaf(leaf("a"), "a"),
			placeBeside(tree, "a", "c", "down"),
		]).toEqual([
			t3,
			["a", "b", "c"],
			"c",
			"b",
			split("row", leaf("a"), leaf("c")),
			null,
			split("column", leaf("b"), split("column", leaf("c"), leaf("a"))),
		]);
	});

	it("clamps ratios to 0.15–0.85 and reads back only well-formed trees", () => {
		expect(setRatio(t3, ["second"], 0.99)).toEqual(split("row", leaf("a"), split("column", leaf("b"), leaf("c"), 0.85)));
		expect(setRatio(t3, [], 0.01)).toMatchObject({ ratio: 0.15 });
		expect([
			parseTree(JSON.parse(JSON.stringify(t3))),
			parseTree(split("row", leaf("a"), leaf("a"))),
			parseTree({ type: "split", direction: "diagonal", ratio: 0.5, first: leaf("a"), second: leaf("b") }),
		]).toEqual([t3, undefined, undefined]);
		expect(parseTree({ type: "split", direction: "row", ratio: 3, first: leaf("a"), second: leaf("b") })).toMatchObject({ ratio: 0.85 });
	});
});

describe("drop zones", () => {
	const group = { left: 100, top: 50, width: 400, height: 336 };

	it("reorders on the strip, splits in the body's outer 20%, and moves in the centre", () => {
		for (const [x, y, want] of [
			[300, 60, "strip"],
			[105, 60, "strip"],
			[179, 200, "left"],
			[421, 200, "right"],
			[300, 86 + 59, "up"],
			[300, 86 + 241, "down"],
			[300, 200, "center"],
			[181, 147, "center"],
			[99, 200, undefined],
			[300, 400, undefined],
		] as const)
			expect(dropZone(group, { x, y })).toBe(want);
	});

	it("previews the half of the body a split fills", () => {
		expect([zonePreview("right", group), zonePreview("down", group), zonePreview("center", group)]).toEqual([
			{ left: 200, top: 36, width: 200, height: 300 },
			{ left: 0, top: 186, width: 400, height: 150 },
			{ left: 0, top: 36, width: 400, height: 300 },
		]);
	});
});

describe("tabs", () => {
	it("insert after the active tab, and closing one shows the most recently used", () => {
		const w0 = workspace("a", "b", "c"),
			w1 = addTab(activate(w0, "term:a"), fileTab("/x"));
		const w2 = closeTab(activate(activate(w1, "term:c"), "file:/x"), "file:/x");
		expect([order(w0), order(w1), activeTab(w2)?.id, activeTab(closeTab(w2, "term:c"))?.id]).toEqual([
			["term:a", "term:b", "term:c"],
			["term:a", "file:/x", "term:b", "term:c"],
			"term:c",
			"term:a",
		]);
	});

	it("keep pinned tabs at the left, through pins, inserts, and moves", () => {
		let ws = setPinned(workspace("a", "b", "c"), "term:c", true);
		for (const [op, want] of [
			[(w: Workspace) => w, ["term:c", "term:a", "term:b"]],
			[(w: Workspace) => addTab(activate(w, "term:c"), fileTab("/x")), ["term:c", "file:/x", "term:a", "term:b"]],
			[(w: Workspace) => moveTab(w, "term:b", "g1", 0), ["term:c", "term:b", "file:/x", "term:a"]],
			[(w: Workspace) => setPinned(w, "term:c", false), ["term:c", "term:b", "file:/x", "term:a"]],
		] as const)
			expect(order((ws = op(ws)))).toEqual(want);
		ws = setPinned(ws, "term:a", true);
		expect([order(ws)[0], order(closeOthers(ws, "file:/x"))]).toEqual(["term:a", ["term:a", "file:/x"]]);
	});

	it("replace the group's preview with the next preview, and keep a preview opened for good", () => {
		let ws = addTab(addTab(workspace("a"), fileTab("/one", true)), fileTab("/two", true));
		expect([order(ws), ws.tabs["file:/one"]]).toEqual([["term:a", "file:/two"], undefined]);
		ws = addTab(ws, fileTab("/two", false));
		expect(ws.tabs["file:/two"]).toMatchObject({ preview: false });
		ws = addTab(ws, fileTab("/three", true));
		expect(order(ws)).toEqual(["term:a", "file:/two", "file:/three"]);
		expect(setPinned(ws, "file:/three", true).tabs["file:/three"]).toMatchObject({ preview: false, pinned: true });
	});

	it("reopen a closed tab at its old place, passing over ones that cannot come back", () => {
		const ws = reopenClosed(closeTab(closeTab(workspace("a", "b", "c"), "term:b"), "term:c"), (tab) => tab.id !== "term:c");
		expect([order(ws), activeTab(ws)?.id, ws.closed, reopenClosed(ws) === ws]).toEqual([["term:a", "term:b"], "term:b", [], true]);
	});

	it("split into a new group on any side, and an emptied group goes unless it is the last", () => {
		let ws = splitTab(workspace("a", "b"), "term:b", "g1", "right", "g2");
		expect([ws.root, order(ws, "g2"), ws.activeGroupId, splitTab(ws, "term:b", "g2", "down", "g3") === ws]).toEqual([
			split("row", leaf("g1"), leaf("g2")),
			["term:b"],
			"g2",
			true,
		]);
		ws = splitTab(ws, "term:a", "g2", "down", "g3");
		expect([ws.groups.g1, ws.root]).toEqual([undefined, split("column", leaf("g2"), leaf("g3"))]);
		ws = closeTab(ws, "term:a");
		const emptied = closeTab(ws, "term:b");
		const reopened = reopenClosed(emptied);
		expect([ws.root, emptied.root, order(emptied, "g2"), order(reopened, "g2"), order(reopenClosed(reopened), "g2")]).toEqual([
			leaf("g2"),
			leaf("g2"),
			[],
			["term:b"],
			["term:b", "term:a"],
		]);
	});

	it("move between groups, and leave a terminal tab when its last pane goes", () => {
		let ws = moveTab(splitTab(workspace("a", "b", "c"), "term:c", "g1", "down", "g2"), "term:a", "g2", 0);
		expect([order(ws, "g2"), groupOf(ws, "term:a")?.id]).toEqual([["term:a", "term:c"], "g2"]);
		ws = setPanes(moveTab(ws, "term:b", "g2"), "term:a", null);
		expect([ws.groups.g1, ws.tabs["term:a"], ws.closed, Object.keys(pruneTerminals(ws, (id) => id !== "c").tabs)]).toEqual([
			undefined,
			undefined,
			[],
			["term:b"],
		]);
	});
});

describe("restoring a workspace", () => {
	it("keeps the layout and tabs, drops diffs, and repairs what does not add up", () => {
		const ws = splitTab(
			splitTab(addTab(workspace("a", "/notes.md"), diffTab("/notes.md", "worktree")), "term:a", "g1", "right", "g2"),
			"diff:worktree:/notes.md",
			"g1",
			"down",
			"g3",
		);
		const stored = JSON.parse(JSON.stringify(storeWorkspace(ws)));
		const back = restoreWorkspace(stored)!;
		const twice = {
			...stored,
			tabs: [...stored.tabs, { ...stored.tabs.find((t: { kind: string }) => t.kind === "terminal"), id: "term:again" }],
		};
		twice.groups[0].tabOrder.push("term:again");
		expect([
			back.root,
			groupOrder(back).map((g) => g.tabOrder),
			back.tabs["diff:worktree:/notes.md"],
			restoreWorkspace({ ...stored, root: leaf("nowhere") }),
			Object.keys(restoreWorkspace(twice)!.tabs).sort(),
		]).toEqual([
			split("row", leaf("g1"), leaf("g2")),
			[["file:/notes.md"], ["term:a"]],
			undefined,
			undefined,
			["file:/notes.md", "term:a"],
		]);
	});
});

describe("opening a file beside its source", () => {
	it("goes to the group that has it, an editor group itself, an adjacent editor, a neighbour, or a split", () => {
		const w0 = workspace("a"),
			w1 = addTab(w0, fileTab("/y"));
		const w2 = activate(
			splitTab(
				splitTab(addTab(activate(w1, "term:a"), terminalTab("b", "term:b")), "term:b", "g1", "right", "g2"),
				"file:/y",
				"g2",
				"down",
				"g3",
			),
			"term:a",
		);
		expect([
			placeOpen(w0, "g1", "file:/x"),
			placeOpen(w1, "g1", "file:/x"),
			placeOpen(w2, "g1", "file:/x"),
			placeOpen(w2, "g2", "file:/x"),
			placeOpen(w2, "g1", "file:/y"),
			placeOpen(addTab(w2, terminalTab("c", "term:c"), { groupId: "g3" }), "g1", "file:/x"),
		]).toEqual([{ splitRightOf: "g1" }, { groupId: "g1" }, { groupId: "g3" }, { groupId: "g3" }, { groupId: "g3" }, { groupId: "g2" }]);
	});
});

const memoryStorage = () => {
	const items = new Map<string, string>();
	return {
		getItem: (k: string) => items.get(k) ?? null,
		setItem: (k: string, v: string) => void items.set(k, v),
		removeItem: (k: string) => void items.delete(k),
	};
};

describe("a node's workspaces", () => {
	const P = placeKey(cid("a"), "/p"),
		Q = placeKey(cid("b"), "/q"),
		KEY = `${WORKSPACE_KEY_PREFIX}n1`;
	const term = (terminalId: string, place = P, extra?: { exited?: boolean; keepExited?: boolean }) => ({ terminalId, place, ...extra });
	const openStore = (storage = memoryStorage()) => new NodeWorkspaces("n1", { storage });
	const init = () => {
		const storage = memoryStorage();
		return { storage, store: openStore(storage) };
	};
	const stored = (storage: ReturnType<typeof memoryStorage>) => JSON.parse(storage.getItem(KEY)!);

	it("drops the layouts of version 1, which were keyed by project path", () => {
		const storage = memoryStorage();
		storage.setItem(KEY, JSON.stringify({ version: 1, active: "/p", known: ["t1"], layouts: { "/p": storeWorkspace(workspace("t1")) } }));
		const store = openStore(storage);
		expect([store.getSnapshot().layouts.size, store.active]).toEqual([0, undefined]);
		store.reconcile([term("t1")], true);
		expect(store.placeOf("t1")).toBe(P);
		expect(stored(storage)).toMatchObject({ version: 2, layouts: { [P]: expect.anything() } });
	});

	it("give new terminals a tab in their place, once, and drop gone ones once listed", () => {
		const { storage, store } = init();
		const trio = [term("t2"), term("t1"), term("t3", Q)];
		store.reconcile(trio, false);
		expect(store.getSnapshot().layouts.size).toBe(0);
		store.reconcile(trio, true);
		const p = store.layout(P);
		expect([
			order(p).map((id) => p.tabs[id]!.kind === "terminal" && (p.tabs[id] as { focused: string }).focused),
			activeTab(p)?.id,
		]).toEqual([["t1", "t2"], order(p)[0]]);
		store.update(P, (ws) => closeTab(ws, order(ws)[0]!));
		store.reconcile([term("t2"), term("t1")], true);
		const again = openStore(storage);
		again.reconcile([term("t2"), term("t1")], true);
		expect([order(store.layout(P)).length, order(store.layout(Q)), order(again.layout(P)).length, stored(storage).version]).toEqual([
			1,
			[],
			1,
			2,
		]);
	});

	it("restores the panes of exited setup terminals, but no other exited panes, and opens no tab for them", () => {
		const { storage, store: first } = init();
		for (const id of ["setup", "shell"]) first.reveal(P, id);
		const again = openStore(storage);
		again.reconcile(
			[
				term("setup", P, { exited: true, keepExited: true }),
				term("shell", P, { exited: true }),
				term("old-setup", P, { exited: true, keepExited: true }),
			],
			true,
		);
		expect([again.placeOf("setup"), again.placeOf("shell"), again.placeOf("old-setup")]).toEqual([P, undefined, undefined]);
	});

	it("waits for a terminal it is creating, and moves a revealed terminal between places", () => {
		const store = openStore();
		const release = store.holdNewTerminals();
		store.reconcile([term("t1")], true);
		expect(store.placeOf("t1")).toBeUndefined();
		store.reveal(P, "t1");
		release();
		store.reconcile([term("t1")], true);
		expect([order(store.layout(P)).length, store.getSnapshot().focus]).toEqual([
			1,
			expect.objectContaining({ place: P, terminalId: "t1" }),
		]);
		store.reveal(Q, "t1");
		expect([store.placeOf("t1"), order(store.layout(P)), store.active]).toEqual([Q, [], Q]);
	});

	it("opens files by the placement rule, focusing them only when asked, and forgets restored files that fail", () => {
		const { storage, store } = init();
		store.reveal(P, "t1");
		const focusBefore = store.getSnapshot().focus;
		const group = store.openEditor(P, fileTab("/p/a.ts"));
		const ws = store.layout(P);
		expect([
			leaves(ws.root).length,
			order(ws, group),
			ws.activeGroupId !== group,
			activeTab(ws)?.kind,
			store.getSnapshot().focus === focusBefore,
		]).toEqual([2, ["file:/p/a.ts"], true, "terminal", true]);
		store.openEditor(P, fileTab("/p/b.ts", true), { focus: true });
		expect([order(store.layout(P), group), store.getSnapshot().focus]).toEqual([
			["file:/p/a.ts", "file:/p/b.ts"],
			expect.objectContaining({ tabId: "file:/p/b.ts" }),
		]);

		const again = openStore(storage);
		const restored = [...again.restoredFiles()].sort();
		again.opened("file:/p/a.ts");
		again.failedToOpen("file:/p/a.ts");
		again.failedToOpen("file:/p/b.ts");
		expect([
			restored,
			Object.values(again.layout(P).tabs)
				.map((t) => (t.kind === "terminal" ? `terminal:${t.focused}` : t.id))
				.sort(),
		]).toEqual([
			["file:/p/a.ts", "file:/p/b.ts"],
			["file:/p/a.ts", "terminal:t1"],
		]);
	});

	it("preserves persisted agent and browser tabs without pruning when agent.list is truncated, and resumes pruning once untruncated", () => {
		const { storage, store } = init();
		store.revealAgent(P, "ag-persisted");
		store.update(P, (ws) => addTab(ws, browserTab("ag-browser"), { activate: false }));
		store.update(P, (ws) => closeTab(addTab(ws, agentTab("ag-closed"), { activate: false }), "agent:ag-closed"));

		const reloaded = openStore(storage);
		// Truncated agent.list omits ag-persisted and ag-browser, includes ag-live: NEVER prune persisted tabs or closed history!
		reloaded.reconcileAgents([{ agentId: "ag-live", place: P }], true, { truncated: true });
		const tabsAfterTruncated = Object.keys(reloaded.layout(P).tabs).sort();
		expect(tabsAfterTruncated).toEqual(["agent:ag-live", "agent:ag-persisted", "browser:ag-browser"]);

		// Once an untruncated list arrives, absent tabs are pruned normally.
		reloaded.reconcileAgents([{ agentId: "ag-live", place: P }], true, { truncated: false });
		expect(Object.keys(reloaded.layout(P).tabs)).toEqual(["agent:ag-live"]);
	});
});

describe("a tab's menu", () => {
	const ids = (ws: Workspace, tabId: string) =>
		tabMenuItems(ws, tabId, {} as WorkspaceActions).map((e) => (e === "separator" ? "|" : "id" in e ? e.id : "?"));

	it("leaves out splits for a group's only tab and Close Others with nothing else to close, rather than disabling them", () => {
		const one = workspace("a"),
			two = workspace("a", "/src/x.ts");
		const [terminal, file] = Object.keys(two.tabs) as [string, string];
		expect([
			ids(one, Object.keys(one.tabs)[0]!),
			ids(two, file),
			menuItems(tabMenuItems(two, terminal, {} as WorkspaceActions)).every((e) => !e.disabled),
		]).toEqual([
			["pin", "|", "close"],
			["split-right", "split-left", "split-down", "split-up", "|", "pin", "copy-path", "|", "close", "close-others"],
			true,
		]);
		expect(ids(setPinned(two, file, true), terminal)).not.toContain("close-others");
	});
});
