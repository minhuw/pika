import { describe, expect, it } from "vitest";
import type { NodeView } from "../src/nodes/client";
import type { PaneView, TerminalInfo } from "../src/nodes/contract";
import {
	attentionText, childActivities, elapsed, flatLayout, holdLayout, type InboxEntry, type InboxLayout,
	InboxTracker, inboxBadge, layoutInbox, nextNeeding, nodeLinkState, rawSection, STALE_MS, shortAgo, stepKey, WORKING_EXIT_GRACE_MS,
} from "../src/nodes/workspace/inbox";
import { makeNodeView, makeTerminal } from "./support/workspace";

const terminal = (id: string, status?: Partial<PaneView>, extra: Partial<TerminalInfo> = {}): TerminalInfo =>
	makeTerminal(id, { cwd: "/home/me", pid: 1, createdAt: 0, argv: ["pi"], ...(status ? { status: { state: "idle", bridgeConnected: false, unread: false, ...status } } : {}), ...extra });
const entry = (id: string, status?: Partial<PaneView>, extra?: Partial<TerminalInfo>, node = "n1"): InboxEntry => ({ key: `${node}\n${id}`, terminal: terminal(id, status, extra) });
const box = (parts: Partial<InboxLayout> = {}): InboxLayout => ({ needs: [], failed: [], done: [], working: [], quiet: [], ...parts });
const prog = (state: "working" | "blocked" | "done" | "error", at = 1, extra?: { kind?: "permission"; message?: string }) => ({ state, app: "pi", at, ...extra });
const track = () => {
	const t = new InboxTracker(), run = (items: InboxEntry[], now: number, sel?: string) => t.observe(items, now, sel);
	return { run, a: (items: InboxEntry[], now: number, sel?: string) => run(items, now, sel).placements.get("n1\na") };
};

describe("rawSection", () => {
	it("sorts by what the user has to do", () => {
		for (const [t, want] of [
			[terminal("a", { state: "waiting" }), "needs"], [terminal("a", { state: "waiting", program: prog("blocked", 1, { kind: "permission" }) }), "needs"],
			[terminal("a", { state: "idle", unread: true, program: prog("error") }), "failed"], [terminal("a", {}, { exited: { code: 2, signal: null } }), "failed"],
			[terminal("a", { state: "busy" }), "working"], [terminal("a", { state: "idle", unread: true }), "done"], [terminal("a", { state: "idle" }), "quiet"], [terminal("a"), "quiet"],
		] as const) expect(rawSection(t)).toBe(want);
	});
	it("puts a terminal that ended by itself or by a signal in quiet", () => {
		expect([rawSection(terminal("a", undefined, { exited: { code: 0, signal: null } })), rawSection(terminal("a", undefined, { exited: { code: null, signal: "SIGHUP" } }))]).toEqual(["quiet", "quiet"]);
	});
});

describe("InboxTracker", () => {
	it("keeps an agent that stops working in Working for the 2 s grace, then returns it to the user", () => {
		const { run, a } = track();
		run([entry("a", { state: "busy" })], 1_000);
		const during = run([entry("a", { state: "idle", unread: true })], 2_000);
		expect([during.placements.get("n1\na"), during.nextAt]).toEqual([expect.objectContaining({ section: "working", held: true }), 2_000 + WORKING_EXIT_GRACE_MS]);
		expect(a([entry("a", { state: "busy" })], 3_000)).toMatchObject({ section: "working", held: false, since: 0 });
		run([entry("a", { state: "idle", unread: true })], 4_000);
		const after = run([entry("a", { state: "idle", unread: true })], 4_000 + WORKING_EXIT_GRACE_MS);
		expect([after.placements.get("n1\na"), after.nextAt]).toEqual([expect.objectContaining({ section: "done", held: false, since: 4_000 + WORKING_EXIT_GRACE_MS }), undefined]);
	});

	it("shows needing the user, a failure, and an exit at once, with no grace", () => {
		const { run } = track();
		run(["a", "b", "c"].map((id) => entry(id, { state: "busy" })), 0);
		const next = run([entry("a", { state: "waiting" }), entry("b", { state: "idle", unread: true, program: prog("error") }), entry("c", { state: "idle" }, { exited: { code: 0, signal: null } })], 500);
		expect([["a", "b", "c"].map((id) => next.placements.get(`n1\n${id}`)?.section), next.nextAt]).toEqual([["needs", "failed", "quiet"], undefined]);
	});

	it("keeps a seen done agent in Done while it is selected, and lets it go when the user moves away", () => {
		const { run, a } = track();
		run([entry("a", { state: "idle", unread: true })], 0, "n1\na");
		expect([a([entry("a", { state: "idle" })], 100, "n1\na"), a([entry("a", { state: "idle" })], 200, "n1\nb")]).toMatchObject([{ section: "done", held: true, since: 0 }, { section: "quiet", held: false, since: 200 }]);
	});

	it("does not hold an agent that was not in Done when it was opened", () => {
		const { a } = track();
		a([entry("a", { state: "idle" })], 0, "n1\na");
		expect(a([entry("a", { state: "idle" })], 10, "n1\na")?.section).toBe("quiet");
	});

	it("dates a first sight from the status's own time, never later than now", () => {
		const { placements } = track().run([entry("a", { state: "waiting", program: prog("blocked", 5_000) }), entry("b", { state: "idle" }, { createdAt: 3_000 }), entry("c", { state: "waiting", program: prog("blocked", 99_000) })], 10_000);
		expect(["a", "b", "c"].map((id) => placements.get(`n1\n${id}`)?.since)).toEqual([5_000, 3_000, 10_000]);
	});

	it("marks a working agent stale after 30 minutes without a change", () => {
		const { a } = track();
		const busy = entry("a", { state: "busy", program: prog("working", 0) }), fresh = entry("a", { state: "busy", program: prog("working", STALE_MS) });
		expect([a([busy], 1_000)?.stale, a([busy], STALE_MS)?.stale, a([fresh], STALE_MS + 1)?.stale]).toEqual([false, true, false]);
	});

	it("forgets agents that are gone", () => {
		const { run, a } = track();
		run([entry("a", { state: "busy" })], 0);
		run([], 10);
		expect(a([entry("a", { state: "idle", unread: true })], 20)?.section).toBe("done");
	});
});

describe("layoutInbox", () => {
	it("orders returns newest first and working by creation", () => {
		const entries = [
			entry("w2", { state: "busy" }, { createdAt: 20 }), entry("w1", { state: "busy" }, { createdAt: 10 }),
			entry("d1", { state: "idle", unread: true, program: prog("done", 100) }), entry("d2", { state: "idle", unread: true, program: prog("done", 300) }),
			entry("n1", { state: "waiting", program: prog("blocked", 50) }, {}, "n2"),
		];
		const layout = layoutInbox(entries, track().run(entries, 1_000).placements);
		expect([layout, flatLayout(layout)]).toEqual([
			box({ needs: ["n2\nn1"], done: ["n1\nd2", "n1\nd1"], working: ["n1\nw1", "n1\nw2"] }),
			["n2\nn1", "n1\nd2", "n1\nd1", "n1\nw1", "n1\nw2"],
		]);
	});
});

describe("holdLayout", () => {
	it("keeps placed rows where they were and adds new ones at the end of their section", () => {
		expect(holdLayout(box({ needs: ["a"], done: ["b", "c"], working: ["d"] }), box({ needs: ["d", "a"], done: ["e", "c"], quiet: ["b"] }))).toEqual(box({ needs: ["a"], done: ["b", "c", "e"], working: ["d"] }));
	});
	it("drops rows that are gone", () => { expect(holdLayout(box({ needs: ["a", "b"] }), box({ needs: ["b"] })).needs).toEqual(["b"]); });
});

describe("moving between agents", () => {
	const layout = box({ needs: ["a", "c"], failed: ["f"], working: ["w"], quiet: ["q"] });
	it("steps in the rail's order, wrapping", () => {
		const order = flatLayout(layout);
		for (const [list, cur, delta, want] of [[order, "q", 1, "a"], [order, "a", -1, "q"], [order, undefined, 1, "a"], [order, undefined, -1, "q"], [[], undefined, 1, undefined]] as const) expect(stepKey(list, cur, delta)).toBe(want);
	});
	it("finds the next agent needing the user", () => {
		for (const [cur, want] of [[undefined, "a"], ["a", "c"], ["c", "a"], ["w", "a"]] as const) expect(nextNeeding(layout, cur)).toBe(want);
		expect(nextNeeding({ ...layout, needs: ["a"] }, "a")).toBeUndefined();
	});
});

describe("time", () => {
	it("says ages compactly", () => {
		for (const [ms, want] of [[59_000, "now"], [5 * 60_000, "5m"], [3 * 3_600_000 + 1, "3h"], [50 * 3_600_000, "2d"]] as const) expect(shortAgo(0, ms)).toBe(want);
	});
	it("ticks durations", () => {
		for (const [from, to, want] of [[0, 14_000, "14s"], [0, 134_000, "2m14s"], [0, 3_900_000, "1h05m"], [0, 27 * 3_600_000, "1d3h"], [10, 0, "0s"]] as const) expect(elapsed(from, to)).toBe(want);
	});
});

describe("what a row says", () => {
	const placed = (section: "needs" | "failed" | "working", stale = false) => ({ section, since: 0, changedAt: 0, held: false, stale });
	it("names a waiting dialog's message or the activity that waits", () => {
		const dialog = terminal("a", { state: "waiting", program: prog("blocked", 1, { kind: "permission", message: "Import session?" }) });
		const activity = terminal("a", { state: "waiting", bridgeConnected: true, bridge: { state: "busy", activities: [{ source: "subagents", id: "s1", label: "reviewer", state: "waiting" }], activityCount: 1, updatedAt: 1 } });
		expect([attentionText(dialog, placed("needs"), 0), attentionText(activity, placed("needs"), 0)]).toEqual(["Import session?", "reviewer is waiting"]);
	});
	it("says why an agent failed and when a working one went silent", () => {
		expect([
			attentionText(terminal("a", undefined, { exited: { code: 3, signal: null } }), placed("failed"), 0),
			attentionText(terminal("a", { state: "busy" }), placed("working", true), 34 * 60_000),
			attentionText(terminal("a", { state: "busy" }), placed("working"), 0),
		]).toEqual(["Exited with code 3", "No update in 34m", undefined]);
	});
	it("lists a live bridge's activities, waiting first, and none from a closed bridge", () => {
		const bridge = { state: "busy" as const, activities: [{ source: "s", id: "1", label: "one" }, { source: "s", id: "2", label: "two", state: "waiting" as const }], activityCount: 2, updatedAt: 1 };
		expect([childActivities(terminal("a", { state: "busy", bridgeConnected: true, bridge })).map((i) => i.id), childActivities(terminal("a", { state: "busy", bridgeConnected: false, bridge }))]).toEqual([["2", "1"], []]);
	});
});

describe("nodes and the badge", () => {
	const view = (link: NodeView["link"], online = true, pin = true): NodeView => {
		const nv = { ...makeNodeView("n", [], { ready: online }), link };
		if (!pin) delete nv.pin;
		return nv;
	};
	it("marks a node by its link", () => {
		for (const [nv, want] of [
			[view({ kind: "opening" }), "connecting"], [view({ kind: "idle" }, false), "offline"], [view({ kind: "idle" }, true, false), "unpaired"],
			[view({ kind: "closed", code: "node_key_changed" }), "error"], [view({ kind: "closed", code: "disconnected" }), "connecting"],
		] as const) expect(nodeLinkState(nv)).toBe(want);
	});
	it("counts what needs the user, else what works", () => {
		expect([
			inboxBadge(box({ needs: ["a"], failed: ["b"], done: ["c"], working: ["d"] })),
			inboxBadge(box({ working: ["d", "e"] })), inboxBadge(box({ done: ["c"], quiet: ["q"] })),
		]).toEqual([{ kind: "attention", count: 2 }, { kind: "working", count: 2 }, undefined]);
	});
});
