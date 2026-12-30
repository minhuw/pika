import { describe, expect, it } from "vitest";
import type { NodeView } from "../src/nodes/client";
import type { AgentInfo, PendingAgentUIRequest, TerminalInfo } from "../src/nodes/contract";
import {
	agentRawSection,
	attentionText,
	elapsed,
	flatLayout,
	holdLayout,
	type InboxEntry,
	type InboxLayout,
	InboxTracker,
	inboxBadge,
	layoutInbox,
	nextNeeding,
	nodeLinkState,
	rawSection,
	STALE_MS,
	shortAgo,
	stepKey,
	WORKING_EXIT_GRACE_MS,
} from "../src/nodes/workspace/inbox";
import { makeAgent, makeNodeView, makeTerminal } from "./support/workspace";

const terminal = (id: string, extra: Partial<TerminalInfo> = {}): TerminalInfo =>
	makeTerminal(id, { cwd: "/home/me", pid: 1, createdAt: 0, argv: ["zsh"], ...extra });
const termEntry = (id: string, extra?: Partial<TerminalInfo>, node = "n1"): InboxEntry => ({
	key: `${node}\n${id}`,
	terminal: terminal(id, extra),
});
const agent = (id: string, extra: Partial<AgentInfo> = {}): AgentInfo =>
	makeAgent(id, { cwd: "/home/me", createdAt: 0, updatedAt: 0, runState: "idle", ...extra });
const agentEntry = (id: string, extra: Partial<AgentInfo> = {}, opts: { unread?: boolean; node?: string } = {}): InboxEntry => ({
	key: `${opts.node ?? "n1"}\nagent:${id}`,
	agent: agent(id, extra),
	...(opts.unread ? { unread: "finished" as const } : {}),
});
const box = (parts: Partial<InboxLayout> = {}): InboxLayout => ({ needs: [], failed: [], done: [], working: [], quiet: [], ...parts });
const confirmReq = (title: string, createdAt = 1): PendingAgentUIRequest => ({
	id: `req-${createdAt}`,
	method: "confirm",
	title,
	message: title,
	createdAt,
});
const track = () => {
	const t = new InboxTracker(),
		run = (items: InboxEntry[], now: number, sel?: string) => t.observe(items, now, sel);
	return { run, a: (items: InboxEntry[], now: number, sel?: string) => run(items, now, sel).placements.get("n1\nagent:a") };
};

describe("rawSection & agentRawSection", () => {
	it("sorts plain terminals by exit code", () => {
		for (const [t, want] of [
			[terminal("a", { exited: { code: 2, signal: null } }), "failed"],
			[terminal("a", { exited: { code: 0, signal: null } }), "quiet"],
			[terminal("a"), "quiet"],
		] as const)
			expect(rawSection(t)).toBe(want);
	});
	it("puts a terminal that ended by itself or by a signal in quiet", () => {
		expect([
			rawSection(terminal("a", { exited: { code: 0, signal: null } })),
			rawSection(terminal("a", { exited: { code: null, signal: "SIGHUP" } })),
		]).toEqual(["quiet", "quiet"]);
	});
	it("sorts managed agents by approval, failure, running, unread done, and quiet", () => {
		for (const [ag, unread, want] of [
			[agent("a", { runState: "waiting_approval", pendingRequests: [confirmReq("Approve?")] }), false, "needs"],
			[agent("a", { runState: "interrupted" }), false, "failed"],
			[agent("a", { exited: { code: 2, signal: null } }), false, "failed"],
			[agent("a", { runState: "running" }), false, "working"],
			[agent("a", { runState: "idle" }), true, "done"],
			[agent("a", { runState: "idle" }), false, "quiet"],
		] as const)
			expect(agentRawSection(ag, unread ? "finished" : undefined)).toBe(want);
	});
});

describe("InboxTracker", () => {
	it("keeps an agent that stops working in Working for the 2 s grace, then returns it to the user", () => {
		const { run, a } = track();
		run([agentEntry("a", { runState: "running" })], 1_000);
		const during = run([agentEntry("a", { runState: "idle" }, { unread: true })], 2_000);
		expect([during.placements.get("n1\nagent:a"), during.nextAt]).toEqual([
			expect.objectContaining({ section: "working", held: true }),
			2_000 + WORKING_EXIT_GRACE_MS,
		]);
		expect(a([agentEntry("a", { runState: "running" })], 3_000)).toMatchObject({ section: "working", held: false, since: 0 });
		run([agentEntry("a", { runState: "idle" }, { unread: true })], 4_000);
		const after = run([agentEntry("a", { runState: "idle" }, { unread: true })], 4_000 + WORKING_EXIT_GRACE_MS);
		expect([after.placements.get("n1\nagent:a"), after.nextAt]).toEqual([
			expect.objectContaining({ section: "done", held: false, since: 4_000 + WORKING_EXIT_GRACE_MS }),
			undefined,
		]);
	});

	it("shows needing the user, a failure, and an exit at once, with no grace", () => {
		const { run } = track();
		run(
			["a", "b", "c"].map((id) => agentEntry(id, { runState: "running" })),
			0,
		);
		const next = run(
			[
				agentEntry("a", { runState: "waiting_approval", pendingRequests: [confirmReq("Approve?")] }),
				agentEntry("b", { runState: "interrupted" }),
				agentEntry("c", { runState: "idle", exited: { code: 0, signal: null } }),
			],
			500,
		);
		expect([["a", "b", "c"].map((id) => next.placements.get(`n1\nagent:${id}`)?.section), next.nextAt]).toEqual([
			["needs", "failed", "quiet"],
			undefined,
		]);
	});

	it("keeps a seen done agent in Done while it is selected, and lets it go when the user moves away", () => {
		const t = new InboxTracker();
		t.observe([agentEntry("a", { runState: "idle" }, { unread: true })], 0, "n1\nagent:a");
		expect([
			t.observe([agentEntry("a", { runState: "idle" }, { unread: false })], 100, "n1\nagent:a").placements.get("n1\nagent:a"),
			t.observe([agentEntry("a", { runState: "idle" }, { unread: false })], 200, "n1\nagent:b").placements.get("n1\nagent:a"),
		]).toMatchObject([
			{ section: "done", held: true, since: 0 },
			{ section: "quiet", held: false, since: 200 },
		]);
	});

	it("does not hold an agent that was not in Done when it was opened", () => {
		const { a } = track();
		a([agentEntry("a", { runState: "idle" })], 0, "n1\nagent:a");
		expect(a([agentEntry("a", { runState: "idle" })], 10, "n1\nagent:a")?.section).toBe("quiet");
	});

	it("dates a first sight from the item's own time, never later than now", () => {
		const { placements } = track().run(
			[
				agentEntry("a", { runState: "waiting_approval", pendingRequests: [confirmReq("Approve?", 5_000)] }),
				termEntry("b", { createdAt: 3_000 }),
				agentEntry("c", { runState: "waiting_approval", pendingRequests: [confirmReq("Approve?", 99_000)] }),
			],
			10_000,
		);
		expect([placements.get("n1\nagent:a")?.since, placements.get("n1\nb")?.since, placements.get("n1\nagent:c")?.since]).toEqual([
			5_000, 3_000, 10_000,
		]);
	});

	it("marks a working agent stale after 30 minutes without a change", () => {
		const { a } = track();
		const busy = agentEntry("a", { runState: "running", generation: 1 });
		const fresh = agentEntry("a", { runState: "running", generation: 2 });
		expect([a([busy], 1_000)?.stale, a([busy], STALE_MS)?.stale, a([fresh], STALE_MS + 1)?.stale]).toEqual([false, true, false]);
	});

	it("forgets agents that are gone", () => {
		const { run, a } = track();
		run([agentEntry("a", { runState: "running" })], 0);
		run([], 10);
		expect(a([agentEntry("a", { runState: "idle" }, { unread: true })], 20)?.section).toBe("done");
	});
});

describe("layoutInbox", () => {
	it("puts first who has waited longest for the owner, counted from the oldest open request", () => {
		const wait = (id: string, ...at: number[]) =>
			agentEntry(id, { runState: "waiting_approval", updatedAt: 900, pendingRequests: at.map((time) => confirmReq("Confirm?", time)) });
		const entries = [wait("late", 500), wait("two", 100, 800), wait("early", 50), wait("unknown")];
		const t = track();
		const keys = ["early", "two", "late", "unknown"].map((id) => `n1\nagent:${id}`);
		expect(layoutInbox(entries, t.run(entries, 1_000).placements).needs).toEqual(keys);
	});
	it("dates the wait from the request also when this page saw it late", () => {
		const { run, a } = track();
		run([agentEntry("a", { runState: "running" })], 10);
		const asks = agentEntry("a", { runState: "waiting_approval", pendingRequests: [confirmReq("Confirm?", 200)] });
		expect([a([asks], 5_000)?.since, a([asks], 6_000)?.since]).toEqual([200, 200]);
	});
	it("orders returns newest first and working by creation", () => {
		const entries = [
			agentEntry("w2", { runState: "running", createdAt: 20 }),
			agentEntry("w1", { runState: "running", createdAt: 10 }),
			agentEntry("d1", { runState: "idle", updatedAt: 100 }, { unread: true }),
			agentEntry("d2", { runState: "idle", updatedAt: 300 }, { unread: true }),
			agentEntry("n1", { runState: "waiting_approval", pendingRequests: [confirmReq("Confirm?", 50)] }, { node: "n2" }),
		];
		const layout = layoutInbox(entries, track().run(entries, 1_000).placements);
		expect([layout, flatLayout(layout)]).toEqual([
			box({ needs: ["n2\nagent:n1"], done: ["n1\nagent:d2", "n1\nagent:d1"], working: ["n1\nagent:w1", "n1\nagent:w2"] }),
			["n2\nagent:n1", "n1\nagent:d2", "n1\nagent:d1", "n1\nagent:w1", "n1\nagent:w2"],
		]);
	});
});

describe("holdLayout", () => {
	it("keeps placed rows where they were and adds new ones at the end of their section", () => {
		expect(
			holdLayout(box({ needs: ["a"], done: ["b", "c"], working: ["d"] }), box({ needs: ["d", "a"], done: ["e", "c"], quiet: ["b"] })),
		).toEqual(box({ needs: ["a"], done: ["b", "c", "e"], working: ["d"] }));
	});
	it("drops rows that are gone", () => {
		expect(holdLayout(box({ needs: ["a", "b"] }), box({ needs: ["b"] })).needs).toEqual(["b"]);
	});
});

describe("moving between agents", () => {
	const layout = box({ needs: ["a", "c"], failed: ["f"], working: ["w"], quiet: ["q"] });
	it("steps in the rail's order, wrapping", () => {
		const order = flatLayout(layout);
		for (const [list, cur, delta, want] of [
			[order, "q", 1, "a"],
			[order, "a", -1, "q"],
			[order, undefined, 1, "a"],
			[order, undefined, -1, "q"],
			[[], undefined, 1, undefined],
		] as const)
			expect(stepKey(list, cur, delta)).toBe(want);
	});
	it("finds the next agent needing the user", () => {
		for (const [cur, want] of [
			[undefined, "a"],
			["a", "c"],
			["c", "a"],
			["w", "a"],
		] as const)
			expect(nextNeeding(layout, cur)).toBe(want);
		expect(nextNeeding({ ...layout, needs: ["a"] }, "a")).toBeUndefined();
	});
});

describe("time", () => {
	it("says ages compactly", () => {
		for (const [ms, want] of [
			[59_000, "now"],
			[5 * 60_000, "5m"],
			[3 * 3_600_000 + 1, "3h"],
			[50 * 3_600_000, "2d"],
		] as const)
			expect(shortAgo(0, ms)).toBe(want);
	});
	it("ticks durations", () => {
		for (const [from, to, want] of [
			[0, 14_000, "14s"],
			[0, 134_000, "2m14s"],
			[0, 3_900_000, "1h05m"],
			[0, 27 * 3_600_000, "1d3h"],
			[10, 0, "0s"],
		] as const)
			expect(elapsed(from, to)).toBe(want);
	});
});

describe("what a row says", () => {
	const placed = (section: "needs" | "failed" | "working", stale = false) => ({ section, since: 0, changedAt: 0, held: false, stale });
	it("names a waiting agent's approval title", () => {
		const waiting = agent("a", { runState: "waiting_approval", pendingRequests: [confirmReq("Import session?")] });
		expect(attentionText(waiting, placed("needs"), 0)).toBe("Import session?");
	});
	it("says why an agent or terminal failed and when a working one went silent", () => {
		expect([
			attentionText(terminal("a", { exited: { code: 3, signal: null } }), placed("failed"), 0),
			attentionText(agent("a", { runState: "running" }), placed("working", true), 34 * 60_000),
			attentionText(agent("a", { runState: "running" }), placed("working"), 0),
		]).toEqual(["Exited with code 3", "No update in 34m", undefined]);
	});
	it("says that a restart cut it off and since when; an older node only says that the worker is gone", () => {
		const cut = agent("a", { runState: "interrupted", updatedAt: 90, interruptedByRestart: { at: 50, doing: "Running bash" } });
		expect(attentionText(cut, placed("needs"), 0)).toBe("Interrupted by a restart · Running bash");
		expect(attentionText(agent("a", { runState: "interrupted" }), placed("failed"), 0)).toBe("Worker exited · click Continue");
		const tracker = new InboxTracker();
		tracker.observe([{ key: "a", agent: agent("a", { runState: "running" }) }], 40);
		expect(tracker.observe([{ key: "a", agent: cut }], 100).placements.get("a")).toMatchObject({ section: "needs", since: 50 });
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
			[view({ kind: "opening" }), "connecting"],
			[view({ kind: "idle" }, false), "offline"],
			[view({ kind: "idle" }, true, false), "unpaired"],
			[view({ kind: "closed", code: "node_key_changed" }), "error"],
			[view({ kind: "closed", code: "disconnected" }), "connecting"],
		] as const)
			expect(nodeLinkState(nv)).toBe(want);
	});
	it("counts what needs the user, else what works", () => {
		expect([
			inboxBadge(box({ needs: ["a"], failed: ["b"], done: ["c"], working: ["d"] })),
			inboxBadge(box({ working: ["d", "e"] })),
			inboxBadge(box({ done: ["c"], quiet: ["q"] })),
		]).toEqual([{ kind: "attention", count: 2 }, { kind: "working", count: 2 }, undefined]);
	});
});
