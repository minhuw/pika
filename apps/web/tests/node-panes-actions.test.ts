import { describe, expect, it } from "vitest";
import { NodeRequestError } from "../src/nodes/channel";
import type { NodeEvent, Requests, RequestType, Results, TerminalInfo } from "../src/nodes/contract";
import {
	ClosedPanes,
	closePane,
	keepsPaneOnExit,
	type PaneHost,
	type PaneTab,
	paneEvent,
	removePane,
	rerunPane,
	shellPane,
	splitPane,
	splitSize,
} from "../src/nodes/panes/actions";
import { leaf as L, leaves, type PaneTree } from "../src/nodes/panes/pane-tree";
import { DEFAULT_HOME, makeTerminal } from "./support/workspace";

const info = (id: string, more: Partial<TerminalInfo> = {}) =>
	makeTerminal(id, { title: "bash", cwd: DEFAULT_HOME, cols: 120, rows: 40, pid: 7, createdAt: 1, ...more });
const R = (first: PaneTree, second: PaneTree): PaneTree => ({ type: "split", direction: "row", ratio: 0.5, first, second });
const C = (first: PaneTree, second: PaneTree): PaneTree => ({ type: "split", direction: "column", ratio: 0.5, first, second });
const T = (tree: PaneTree, focused: string): PaneTab => ({ tree, focused });
const ab = R(L("a"), L("b"));
const abc = R(L("a"), C(L("b"), L("c")));
const killCall = (terminalId: string, signal?: "SIGHUP") => ({
	type: "term.kill",
	params: signal ? { terminalId, signal } : { terminalId },
});
const evExit = (terminalId: string, code: number | null = 0, signal: string | null = null): NodeEvent => ({
	type: "term.exit",
	terminalId,
	code,
	signal,
});
const evRm = (terminalId: string, replacedBy?: string): NodeEvent => ({
	type: "term.removed",
	terminalId,
	...(replacedBy ? { replacedBy } : {}),
});
const err = (code: string, message: string) => new NodeRequestError({ code, message });
const tick2 = async () => {
	await Promise.resolve();
	await Promise.resolve();
};

function fakeNode(terminals: TerminalInfo[], live: Record<string, string> = {}) {
	const calls: { type: RequestType; params: unknown }[] = [];
	const gates: (() => void)[] = [];
	const known = new Map(terminals.map((t) => [t.terminalId, t]));
	const exited = new Set<string>();
	let next = 1;
	let hold: RequestType | undefined;
	const request = async <K extends RequestType>(type: K, params: Requests[K]): Promise<Results[K]> => {
		calls.push({ type, params });
		const id = (params as { terminalId?: string }).terminalId;
		let acted: NodeRequestError | undefined;
		if (type === "term.kill" && id) {
			if (!known.has(id)) acted = err("not_found", `no terminal ${id}`);
			else if (exited.has(id)) known.delete(id);
		}
		if (hold === type) await new Promise<void>((r) => gates.push(r));
		if (acted) throw acted;
		if (type === "term.kill") return {} as Results[K];
		if (type === "term.cwd") {
			if (!(id! in live)) throw err("exited", "the terminal has exited");
			return { cwd: live[id!] } as Results[K];
		}
		if (type === "term.create") {
			const { cwd, cols, rows } = params as Requests["term.create"];
			const terminal = info(`new${next++}`, { cwd: cwd ?? DEFAULT_HOME, cols, rows });
			known.set(terminal.terminalId, terminal);
			return { terminal } as Results[K];
		}
		if (type === "term.restart") {
			const old = known.get(id!);
			if (!old) throw err("not_found", `no terminal ${id}`);
			if (!exited.has(id!)) throw err("busy", "the terminal is still running");
			const { exited: _gone, ...rest } = old;
			const terminal = { ...rest, terminalId: `new${next++}` };
			known.delete(id!);
			known.set(terminal.terminalId, terminal);
			return { terminal } as Results[K];
		}
		throw new Error(`unexpected ${type}`);
	};
	return {
		calls,
		channel: { request },
		hold: (type: RequestType = "term.create") => (hold = type),
		release: () => {
			hold = undefined;
			for (const g of gates.splice(0)) g();
		},
		forget: (id: string) => known.delete(id),
		exit: (id: string) => exited.add(id),
		listed: (id: string) => known.has(id),
	};
}

function host(node: ReturnType<typeof fakeNode>, tab: PaneTab | undefined, terminals: TerminalInfo[] = [], connected = true) {
	const state = { tab, closed: 0, errors: [] as unknown[] };
	const [byId, client] = [
		new Map(terminals.map((t) => [t.terminalId, t])),
		{ channel: (id: string) => (connected && id === "n1" ? node.channel : undefined) },
	];
	return {
		state,
		host: {
			client,
			node: "n1",
			closed: new ClosedPanes(client, (e) => state.errors.push(e)),
			read: () => state.tab,
			write: (next) => {
				state.tab = next;
			},
			closeTab: () => {
				state.tab = undefined;
				state.closed++;
			},
			terminal: (id) => byId.get(id),
		} satisfies PaneHost,
	};
}
const mkSingle = (more: Partial<TerminalInfo> = {}, live: Record<string, string> = {}, connected = true) => {
	const a = info("a", more);
	const node = fakeNode([a], live);
	return { node, live, ...host(node, T(L("a"), "a"), [a], connected) };
};
const mkPair = (focused = "a", live: Record<string, string> = {}, listTerms = false) => {
	const terms = [info("a"), info("b")];
	const node = fakeNode(terms, live);
	return { node, ...host(node, T(ab, focused), listTerms ? terms : []) };
};

describe("splitting a pane", () => {
	it("starts the new terminal where the focused pane's shell is now, beside it, with focus", async () => {
		const { node, live, host: h, state } = mkSingle({}, { a: "/home/me/src/pika" });
		expect((await splitPane(h, "row"))?.terminalId).toBe("new1");
		expect([node.calls.map((c) => c.type), node.calls[1]!.params, state.tab]).toEqual([
			["term.cwd", "term.create"],
			{ cols: 59, rows: 40, cwd: "/home/me/src/pika" },
			T(R(L("a"), L("new1")), "new1"),
		]);
		live.new1 = "/tmp/work";
		await splitPane(h, "column");
		expect([node.calls.at(-1)!.params, state.tab]).toEqual([
			{ cols: 80, rows: 24, cwd: "/tmp/work" },
			T(R(L("a"), C(L("new1"), L("new2"))), "new2"),
		]);
	});
	it("falls back to where the terminal started when term.cwd has no answer", async () => {
		const { node, host: h, state } = mkSingle({ cwd: "/srv/start" });
		await splitPane(h, "column", "before");
		expect(node.calls[1]!.params).toMatchObject({ cwd: "/srv/start" });
		expect(state.tab).toEqual(T(C(L("new1"), L("a")), "new1"));
	});
	it("goes next to the pane focused now when the source closed while the terminal started", async () => {
		const { node, host: h, state } = mkPair("a", { a: "/x" }, true);
		node.hold();
		const pending = splitPane(h, "column");
		await tick2();
		removePane(h, "a");
		expect(state.tab).toEqual(T(L("b"), "b"));
		node.release();
		await pending;
		expect(state.tab).toEqual(T(C(L("b"), L("new1")), "new1"));
	});
	it("kills the new terminal when the tab closed while it started", async () => {
		const { node, host: h, state } = mkSingle({}, { a: "/x" });
		node.hold();
		const pending = splitPane(h, "row");
		await tick2();
		state.tab = undefined;
		node.release();
		expect([await pending, node.calls.at(-1)]).toEqual([undefined, killCall("new1", "SIGHUP")]);
	});
	it("throws without a connection", async () => {
		await expect(splitPane(mkSingle({}, {}, false).host, "row")).rejects.toThrow(/not connected/);
	});
	it.each([
		[info("a", { cols: 120, rows: 40 }), "row", { cols: 59, rows: 40 }],
		[info("a", { cols: 120, rows: 40 }), "column", { cols: 120, rows: 19 }],
		[info("a", { cols: 30, rows: 8 }), "row", { cols: 20, rows: 8 }],
		[undefined, "row", { cols: 80, rows: 24 }],
	] as const)("sizes the new terminal at about half the source along %s", (src, dir, want) => {
		expect(splitSize(src, dir)).toEqual(want);
	});
});

describe("closing a pane & node events", () => {
	it.each([
		["hangs up and focuses freed edge", ["a", "b", "c"], abc, "a", T(C(L("b"), L("c")), "b"), 0],
		["keeps focus when another pane closes", ["a", "b", "c"], abc, "c", T(C(L("b"), L("c")), "c"), 0],
		["closes the tab when its last pane closes", ["a"], L("a"), "a", undefined, 1],
	] as const)("close: %s", async (_, ids, tree, focused, wantTab, closed) => {
		const node = fakeNode(ids.map((id) => info(id)));
		const { host: h, state } = host(node, T(tree, focused));
		await closePane(h, "a");
		expect([node.calls, state.tab, state.closed]).toEqual([[killCall("a", "SIGHUP")], wantTab, closed]);
	});
	it("removes the pane of a terminal the node no longer has, and keeps it on any other failure", async () => {
		const { node, host: h, state } = mkPair("b");
		node.forget("b");
		await closePane(h, "b");
		expect(state.tab).toEqual(T(L("a"), "a"));
		const offline = host(node, T(ab, "a"), [], false);
		await expect(closePane(offline.host, "b")).rejects.toThrow(/not connected/);
		expect(leaves(offline.state.tab!.tree)).toEqual(["a", "b"]);
	});
	it("remove the pane of a terminal that exits on its own, or is removed", () => {
		const { host: h, state } = host(fakeNode([]), T(abc, "b"));
		paneEvent(h, evExit("b"));
		expect(state.tab).toEqual(T(R(L("a"), L("c")), "c"));
		paneEvent(h, evRm("a"));
		expect(state.tab).toEqual(T(L("c"), "c"));
		for (const ev of [{ type: "term.title", terminalId: "c", title: "vim" } as NodeEvent, evExit("elsewhere")]) paneEvent(h, ev);
		expect(state.tab).toEqual(T(L("c"), "c"));
		paneEvent(h, evExit("c", 1));
		expect(state.closed).toBe(1);
	});
	it("events are harmless after a close already removed the pane", async () => {
		const { host: h, state } = mkPair("a");
		await closePane(h, "b");
		for (const ev of [evExit("b", null, "SIGHUP"), evRm("b")]) paneEvent(h, ev);
		expect([state.tab, state.closed]).toEqual([T(L("a"), "a"), 0]);
	});
});

describe("setup terminals", () => {
	const setup = (id: string, more: Partial<TerminalInfo> = {}) =>
		info(id, {
			argv: ["sh", "-c", "npm ci"],
			cwd: "/w/app-fix",
			worktreePath: "/w/app-fix",
			checkoutId: "c".repeat(32),
			role: "setup",
			cols: 100,
			rows: 30,
			...more,
		});
	const exitedSetup = (tree: PaneTree, focused: string, code = 1, extra: TerminalInfo[] = []) => {
		const terms = [setup("s", { exited: { code, signal: null } }), ...extra];
		const node = fakeNode(terms);
		node.exit("s");
		return { node, ...host(node, T(tree, focused), terms) };
	};
	it("keep their pane when they exit; other terminals still lose theirs", () => {
		expect([
			keepsPaneOnExit(setup("s")),
			keepsPaneOnExit(info("a")),
			keepsPaneOnExit(info("a", { role: "later" })),
			keepsPaneOnExit(undefined),
		]).toEqual([true, false, false, false]);
		const { host: h, state } = host(fakeNode([]), T(R(L("s"), L("a")), "s"), [setup("s"), info("a")]);
		paneEvent(h, evExit("s", 1));
		expect(state.tab).toEqual(T(R(L("s"), L("a")), "s"));
		paneEvent(h, evExit("a"));
		expect(state.tab).toEqual(T(L("s"), "s"));
		paneEvent(h, evRm("s"));
		expect(state.closed).toBe(1);
	});
	it("hand their pane to the terminal that replaced them, without taking focus", () => {
		const node = fakeNode([]);
		for (const [tab, terms, want] of [
			[T(R(L("s"), L("a")), "a"), [setup("s"), info("a")], T(R(L("s2"), L("a")), "a")],
			[T(L("s"), "s"), [setup("s")], T(L("s2"), "s2")],
			[T(R(L("s"), L("s2")), "s"), [], T(L("s2"), "s2")],
		] as const) {
			const env = host(node, tab, [...terms]);
			paneEvent(env.host, evRm("s", "s2"));
			expect(env.state.tab).toEqual(want);
		}
	});
	it("rerun in their pane through term.restart, with focus", async () => {
		const { node, host: h, state } = exitedSetup(R(L("a"), L("s")), "a", 1, [info("a")]);
		const want = T(R(L("a"), L("new1")), "new1");
		expect(await rerunPane(h, "s")).toMatchObject({ terminalId: "new1", role: "setup", argv: ["sh", "-c", "npm ci"], cwd: "/w/app-fix" });
		expect([node.calls, state.tab, node.listed("s")]).toEqual([[{ type: "term.restart", params: { terminalId: "s" } }], want, false]);
		paneEvent(h, evRm("s", "new1"));
		await expect(rerunPane(h, "a")).rejects.toMatchObject({ code: "busy" });
		expect(state.tab).toEqual(want);
	});
	it("open a shell in their worktree in their pane, then leave the node's list", async () => {
		const { node, host: h, state } = exitedSetup(C(L("s"), L("a")), "a");
		expect((await shellPane(h, "s"))?.terminalId).toBe("new1");
		expect([node.calls, state.tab, node.listed("s")]).toEqual([
			[{ type: "term.create", params: { cols: 100, rows: 30, cwd: "/w/app-fix" } }, killCall("s")],
			T(C(L("new1"), L("a")), "new1"),
			false,
		]);
	});
	it("keep the exited terminal and hang the shell up when the tab closed while it started", async () => {
		const { node, host: h, state } = exitedSetup(L("s"), "s");
		node.hold();
		const pending = shellPane(h, "s");
		state.tab = undefined;
		node.release();
		expect([await pending, node.calls.at(-1), node.listed("s")]).toEqual([undefined, killCall("new1", "SIGHUP"), true]);
	});
	it("close their pane and leave the node's list", async () => {
		const { node, host: h, state } = exitedSetup(R(L("s"), L("a")), "s", 0, [info("a")]);
		await closePane(h, "s");
		expect([state.tab, node.listed("s")]).toEqual([T(L("a"), "a"), false]);
	});
});

describe("a closed pane's terminal", () => {
	const hupExit = (id: string) => evExit(id, null, "SIGHUP");
	const settle = () => new Promise((r) => setTimeout(r, 0));
	const feedSettle = async (h: PaneHost, ...evs: NodeEvent[]) => {
		for (const ev of evs) {
			h.closed.event("n1", ev);
			paneEvent(h, ev);
		}
		await settle();
	};
	it("leaves the node's list once it exits after the hang-up", async () => {
		const { node, host: h, state } = mkPair();
		await closePane(h, "a");
		expect(node.listed("a")).toBe(true);
		node.exit("a");
		await feedSettle(h, hupExit("a"));
		expect([node.calls, node.listed("a"), state.tab, state.errors]).toEqual([
			[killCall("a", "SIGHUP"), killCall("a")],
			false,
			T(L("b"), "b"),
			[],
		]);
		await feedSettle(h, hupExit("a"), evRm("a"));
		expect(node.calls).toHaveLength(2);
	});
	it("leaves the list when its exit arrives before the hang-up's reply", async () => {
		const { node, host: h, state } = mkPair();
		node.hold("term.kill");
		const closing = closePane(h, "a");
		node.exit("a");
		await feedSettle(h, hupExit("a"));
		expect([node.calls.map((c) => c.params), node.listed("a")]).toEqual([
			[{ terminalId: "a", signal: "SIGHUP" }, { terminalId: "a" }],
			false,
		]);
		node.release();
		await closing;
		expect([state.tab, state.errors]).toEqual([T(L("b"), "b"), []]);
	});
	it.each([
		["leaves the list when exited before hang-up", "a", false, true, hupExit("a"), [2, false, T(L("b"), "b"), []]],
		["stays listed, exited, when it ends on its own", "b", false, false, evExit("b"), [0, true, T(L("a"), "a"), []]],
		["is not marked when the hang-up failed", "b", true, true, hupExit("b"), [1, false, T(L("a"), "a"), []]],
	] as const)("%s", async (_, id, forget, doClose, ev, [callCount, listed, tab, errors]) => {
		const { node, host: h, state } = mkPair();
		if (forget) node.forget(id);
		else node.exit(id);
		if (doClose) await closePane(h, id);
		if (doClose && !forget) expect(node.listed(id)).toBe(false);
		await feedSettle(h, ev);
		expect([node.calls.length, node.listed(id), state.tab, state.errors]).toEqual([callCount, listed, tab, errors]);
		if (forget) expect(node.calls).toEqual([killCall(id, "SIGHUP")]);
	});
	it("reports a removal that fails", async () => {
		const { host: h, state } = mkPair();
		await closePane(h, "a");
		const failing = new ClosedPanes({ channel: () => ({ request: async () => Promise.reject(new Error("boom")) }) }, (e) =>
			state.errors.push(e),
		);
		failing.mark("n1", "a");
		failing.event("n1", hupExit("a"));
		await settle();
		expect(state.errors.map((e) => (e as Error).message)).toEqual(["boom"]);
	});
});
