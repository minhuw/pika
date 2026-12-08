// The swarm board in real Pi sessions on the faux provider, with real session files.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatBoardCompact, MAX_BYTES, MAX_CARDS, MAX_NOTE_CHARS, MAX_TITLE_CHARS, pruneSettled, registerBoard, type SwarmBoard, type SwarmCard } from "../board.ts";
import {
	branchCustom, createDelegationSandbox, createDelegationSession, fauxStep, getBoardHook, getBoardRegistry,
	getModeRegistry, makeBoardCard, SESSION_LINK, type DelegationSandbox,
} from "./support/session-harness.ts";

const CHILD_SECTION = 'You are one of several agents sharing a swarm board with your coordinator. Call swarm_board with action "list" before editing files another card may own; post progress with note, set blocked with the reason when you need the coordinator, and add todo cards for follow-up work you find instead of doing it.';

let sandbox: DelegationSandbox;
beforeEach(async () => { sandbox = await createDelegationSandbox("pi-board-"); });
afterEach(async () => { try { await sandbox.cleanup(); } finally { vi.restoreAllMocks(); } });

interface StartOptions { sessionManager?: SessionManager; mode?: ExtensionContext["mode"]; child?: boolean; delegation?: boolean; on?: { value: boolean } }

async function start(options: StartOptions = {}) {
	const on = options.on ?? { value: true };
	const hook = options.child ? getBoardHook() : undefined;
	const base = await createDelegationSession({
		sandbox, sessionManager: options.sessionManager, api: "board-test-api", provider: "board-test",
		settings: { retry: { enabled: false }, compaction: { enabled: false } }, loadExtension: false,
		extensionFactories: [...(!options.child || options.delegation ? [(pi: ExtensionAPI) => registerBoard(pi, () => on.value)] : []), ...(hook ? [hook.extensionFactory] : [])],
		mode: options.mode, bindAsChild: options.child, ui: "none", commandContextActions: false,
	});
	return {
		runtime: base.runtime, faux: base.faux, requests: base.requests, errors: base.errors, on, dispose: base.dispose,
		get events() { return base.events; },
		get session() { return base.session; },
		get sessionId() { return base.sessionId; },
		get board() { return getBoardRegistry().boards.get(base.sessionId); },
		telemetry: (data: Record<string, unknown>) => base.events.emit("subagents:telemetry", { status: "running", type: "worker", description: "", parentSessionId: base.sessionId, ...data }),
		tools: () => base.session.getAllTools().map((t) => t.name),
		async run(prompt = "go") { base.faux.setResponses([fauxStep(base.requests, () => fauxAssistantMessage("ok"))]); await base.session.prompt(prompt); return base.requests.at(-1)!; },
		async call(action: string, rest: Record<string, string | boolean> = {}) {
			const args = { action, ...rest };
			base.faux.setResponses([fauxStep(base.requests, () => fauxAssistantMessage(fauxToolCall("swarm_board", args))), fauxStep(base.requests, () => fauxAssistantMessage("ok"))]);
			await base.session.prompt(`call ${JSON.stringify(args)}`);
			const entry = base.session.sessionManager.getBranch().flatMap((e) => (e.type === "message" && e.message.role === "toolResult" ? [e.message] : [])).at(-1)!;
			return { text: (entry.content as { type: string; text?: string }[]).map((p) => p.text ?? "").join(""), isError: entry.isError };
		},
		snapshots: () => branchCustom<SwarmBoard>(base.session, "swarm-board"),
	};
}
type Harness = Awaited<ReturnType<typeof start>>;

async function startChild(parent: Harness | string, link: Record<string, unknown> = {}, options: Pick<StartOptions, "delegation"> = {}) {
	const manager = SessionManager.create(sandbox.cwd, sandbox.sessionDir);
	manager.appendCustomEntry(SESSION_LINK, { kind: "subagent", parentSessionId: typeof parent === "string" ? parent : parent.sessionId, agentType: "worker", ...link });
	return start({ sessionManager: manager, child: true, ...options });
}

const strip = <T extends object>(v: T) => JSON.parse(JSON.stringify(v)) as T;
const cards = (h: Harness) => h.board?.cards.map(({ id, title, status, agentId, agent, note, createdBy, updatedBy }) => ({ id, title, status, agentId, agent, note, createdBy, updatedBy }));
const cardIds = (h: Harness) => h.board!.cards.map((c) => c.id);
const row = (id: string, title: string, status: SwarmCard["status"], rest: Partial<SwarmCard> = {}) => strip({ id, title, status, createdBy: "coordinator", updatedBy: "coordinator", ...rest });
const seedBoard = (h: Harness, seeded: SwarmCard[], nextId: number, updatedAt = 1000) => getBoardRegistry().boards.set(h.sessionId, { version: 1, sessionId: h.sessionId, updatedAt, cards: seeded, nextId });
const okCall = async (h: Harness, action: string, rest: Record<string, string | boolean> = {}) => { const r = await h.call(action, rest); expect(r.isError).toBe(false); return r.text; };
const expectInvalid = async (h: Harness, cases: readonly (readonly [string, Record<string, string | boolean>])[], needle = "Validation failed") => {
	for (const [a, r] of cases) expect(await h.call(a, r)).toEqual({ isError: true, text: expect.stringContaining(needle) });
};

describe("coordinator", () => {
	it("refuses while swarm mode is off and opens when it is on", async () => {
		const h = await start({ on: { value: false } });
		expect(h.tools()).toContain("swarm_board");
		expect(await h.call("list")).toEqual({ isError: true, text: expect.stringContaining("Swarm mode is off") });
		expect(h.board).toBeUndefined();
		h.on.value = true;
		expect([await h.call("list"), h.errors]).toEqual([{ text: "The swarm board has no cards.", isError: false }, []]);
	});
	it("adds, updates, links, and drops cards and lists them grouped by status", async () => {
		const h = await start();
		expect(await okCall(h, "add", { title: "Parser" })).toContain("Added c1.");
		await h.call("add", { title: "Docs", status: "doing", note: "draft" });
		await h.call("update", { id: "c1", status: "blocked", note: "needs API", agentId: "a1" });
		await h.call("add", { title: "Old" }); await h.call("drop", { id: "c3" });
		expect(cards(h)).toEqual([row("c1", "Parser", "blocked", { agentId: "a1", note: "needs API" }), row("c2", "Docs", "doing", { note: "draft" }), row("c3", "Old", "dropped")]);
		expect(await okCall(h, "list")).toBe("doing:\n- c2 Docs — draft\nblocked:\n- c1 [a1] Parser — needs API\nsettled: 1 dropped");
		expect(await okCall(h, "list", { includeSettled: true })).toBe("doing:\n- c2 Docs — draft\nblocked:\n- c1 [a1] Parser — needs API\ndropped:\n- c3 Old");
		expect(await h.call("update", { id: "c9", status: "done" })).toEqual({ text: "No card c9 on the swarm board.", isError: true });
		expect(await h.call("update", { id: "c2", agentId: "a1" })).toEqual({ text: "Agent a1 is already on card c1.", isError: true });
		await expectInvalid(h, [["note", { note: "mine" }]]);
		expect(h.snapshots().at(-1)!.cards).toEqual(h.board!.cards);
	});
	it("absorbs an unmodified auto-created card when linking agentId on update or add, and normalizes blank optional args", async () => {
		const h = await start();
		await h.call("add", { title: "Planned task", agentId: "  " });
		h.telemetry({ phase: "started", agentId: "a1", type: "worker", description: "Auto title" });
		expect(h.board!.cards).toHaveLength(2);
		await okCall(h, "update", { id: " c1 ", agentId: " a1 " });
		expect(cards(h)).toEqual([row("c1", "Planned task", "doing", { agentId: "a1", agent: "worker" })]);
		h.telemetry({ phase: "started", agentId: "a2", type: "recon", description: "Auto recon" });
		await okCall(h, "add", { title: "Explicit recon", status: "blocked", agentId: "a2", note: "waiting" });
		expect(cards(h)!.find((c) => c.agentId === "a2")).toEqual(row("c4", "Explicit recon", "blocked", { agentId: "a2", agent: "recon", note: "waiting" }));
		await okCall(h, "update", { id: "c4", note: "" });
		expect(cards(h)!.find((c) => c.id === "c4")!.note).toBeUndefined();
		expect(await h.call("update", { id: "   ", status: "done" })).toEqual({ text: "update needs a card id.", isError: true });
		expect(await h.call("add", { title: "Clash blocked", agentId: "a2" })).toEqual({ text: "Agent a2 is already on card c4.", isError: true });
		await h.call("update", { id: "c1", note: "has progress" });
		expect(await h.call("add", { title: "Clash noted", agentId: "a1" })).toEqual({ text: "Agent a1 is already on card c1.", isError: true });
	});
	it("formats compactly by default and prunes settled cards without spurious mutations", async () => {
		const h = await start();
		expect(formatBoardCompact(undefined)).toBe("The swarm board has no cards.");
		for (const [title, status] of [["Open", "doing"], ["Finished", "done"], ["Errored", "failed"], ["Skipped", "dropped"]] as const) await h.call("add", { title, status });
		expect(await okCall(h, "list")).toBe("doing:\n- c1 Open\nsettled: 1 done, 1 failed, 1 dropped");
		expect(await okCall(h, "list", { includeSettled: true })).toContain("done:\n- c2 Finished");
		expect(await okCall(h, "prune")).toBe("Pruned 3 settled card(s).\ndoing:\n- c1 Open");
		expect(cardIds(h)).toEqual(["c1"]);
		const before = h.board!;
		expect(await okCall(h, "prune")).toBe("No settled cards to prune.\ndoing:\n- c1 Open");
		expect([h.board, pruneSettled(h.sessionId)]).toEqual([before, { removed: 0, board: before }]);
		await h.call("update", { id: "c1", status: "done" });
		expect(await okCall(h, "list")).toBe("No open cards.\nsettled: 1 done");
		expect(await okCall(h, "prune")).toBe("Pruned 1 settled card(s).\nThe swarm board has no cards.");
	});
	it("persists each change as a snapshot and restores the latest when the session is reopened", async () => {
		const h = await start();
		await h.call("add", { title: "One" }); await h.call("add", { title: "Two" });
		expect(h.snapshots().map((b) => b.cards.length)).toEqual([1, 2]);
		const [file, id] = [h.session.sessionFile!, h.sessionId];
		await h.dispose(); expect(getBoardRegistry().boards.has(id)).toBe(false);
		const reopened = await start({ sessionManager: SessionManager.open(file, sandbox.sessionDir) });
		expect([reopened.board?.cards.map((c) => c.title), reopened.snapshots().length]).toEqual([["One", "Two"], 2]);
	});
	it("takes the board of the branch /tree lands on", async () => {
		const h = await start();
		await h.call("add", { title: "One" });
		const afterOne = h.session.sessionManager.getLeafId()!;
		await h.call("add", { title: "Two" }); expect(h.board!.cards).toHaveLength(2);
		await h.session.navigateTree(afterOne); expect(h.board!.cards.map((c) => c.title)).toEqual(["One"]);
		await h.call("add", { title: "Three" }); expect(h.board!.cards.map((c) => [c.id, c.title])).toEqual([["c1", "One"], ["c2", "Three"]]);
		await h.session.navigateTree(h.session.sessionManager.getEntries().find((e) => e.type === "message")!.id);
		expect(h.board!.cards).toEqual([]);
	});
	it("gives a print-mode session no board", async () => {
		expect(await (await start({ mode: "print" })).call("list")).toEqual({ text: "This session has no swarm board.", isError: true });
	});
	it("opens an empty board at the run's start so children launched during it find one", async () => {
		const h = await start();
		expect(h.board).toBeUndefined(); await h.run();
		expect([h.board?.cards, h.snapshots()]).toEqual([[], []]);
	});
});

describe("telemetry", () => {
	async function failTimedPersist(h: Harness, shouldFail: () => boolean, extraAdvanceMs = 0) {
		const failure = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const manager = h.session.sessionManager;
		const append = manager.appendCustomEntry.bind(manager);
		const attempted: SwarmBoard[] = [];
		vi.spyOn(manager, "appendCustomEntry").mockImplementation((type, data) => {
			if (type === "swarm-board") { attempted.push(data as SwarmBoard); if (shouldFail()) throw failure; }
			return append(type, data);
		});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			h.telemetry({ phase: "started", agentId: "a1", description: "Fix parser" });
			await vi.advanceTimersByTimeAsync(100);
			if (extraAdvanceMs) await vi.advanceTimersByTimeAsync(extraAdvanceMs);
		} finally { vi.useRealTimers(); }
		return { failure, logged, attempted };
	}

	it("opens doing cards for the session's own agents and settles them", async () => {
		const h = await start();
		h.telemetry({ phase: "started", agentId: "a1", description: "Fix parser" });
		h.telemetry({ phase: "started", agentId: "a2", type: "recon", description: "Map callers" });
		h.telemetry({ phase: "started", agentId: "x9", description: "Elsewhere", parentSessionId: "another-session" });
		h.telemetry({ phase: "updated", agentId: "a3", description: "Not a start" });
		expect(cards(h)).toEqual([row("c1", "Fix parser", "doing", { agentId: "a1", agent: "worker" }), row("c2", "Map callers", "doing", { agentId: "a2", agent: "recon" })]);
		h.telemetry({ phase: "completed", agentId: "a1", status: "completed" });
		h.telemetry({ phase: "completed", agentId: "a2", status: "aborted" });
		expect(h.board!.cards.map((c) => c.status)).toEqual(["done", "failed"]);
		await vi.waitFor(() => expect(h.snapshots().at(-1)?.cards.map((c) => c.status)).toEqual(["done", "failed"]));
		expect(h.snapshots()).toHaveLength(1);
	});
	it("logs a timed persistence failure and retries the unchanged board on a later tool call only once", async () => {
		const h = await start();
		let full = true;
		const { failure, logged, attempted } = await failTimedPersist(h, () => full, 5_000);
		expect(logged).toHaveBeenCalledExactlyOnceWith("swarm board: could not persist:", failure);
		expect([h.snapshots(), attempted]).toEqual([[], [h.board]]);
		const pending = h.board!; full = false;
		await okCall(h, "list");
		expect([h.board, attempted, h.snapshots()]).toEqual([pending, [pending, pending], [pending]]);
		await h.call("list"); await h.dispose();
		expect([attempted.length, h.snapshots().length, h.errors]).toEqual([2, 1, []]);
	});
	it("retries on shutdown and cleans up even when persistence still fails", async () => {
		const h = await start(); await h.run();
		const child = await startChild(h, { agentId: "a1" });
		expect(getBoardRegistry().members?.get(child.sessionId)).toBe(h.sessionId);
		const { failure, logged, attempted } = await failTimedPersist(h, () => true);
		const pending = h.board!;
		await expect(h.dispose()).resolves.toBeUndefined();
		expect(attempted).toEqual([pending, pending]);
		expect(logged).toHaveBeenCalledTimes(2);
		expect(logged).toHaveBeenLastCalledWith("swarm board: could not persist:", failure);
		expect([h.snapshots(), getBoardRegistry().boards.has(h.sessionId), getBoardRegistry().members?.has(child.sessionId), getBoardRegistry().listeners.size, h.errors]).toEqual([[], false, false, 0, []]);
	});
	it("moves a linked todo card to doing, keeps a blocked card blocked on a normal end, and leaves dropped cards", async () => {
		const h = await start();
		await h.call("add", { title: "Planned" }); await h.call("update", { id: "c1", agentId: "a1" });
		await h.call("add", { title: "Gone", status: "doing" }); await h.call("update", { id: "c2", agentId: "a2" }); await h.call("drop", { id: "c2" });
		h.telemetry({ phase: "started", agentId: "a1", description: "Ignored title" });
		h.telemetry({ phase: "started", agentId: "a2", description: "Ignored" });
		expect(h.board!.cards.map((c) => [c.title, c.status])).toEqual([["Planned", "doing"], ["Gone", "dropped"]]);
		await h.call("update", { id: "c1", status: "blocked", note: "which API?" });
		h.telemetry({ phase: "completed", agentId: "a1", status: "steered" }); expect(h.board!.cards[0]!.status).toBe("blocked");
		h.telemetry({ phase: "completed", agentId: "a1", status: "error" }); expect(h.board!.cards[0]!.status).toBe("failed");
		h.telemetry({ phase: "completed", agentId: "a2", status: "completed" }); expect(h.board!.cards[1]!.status).toBe("dropped");
	});
	it("tracks nothing while swarm mode is off", async () => {
		const h = await start({ on: { value: false } });
		h.telemetry({ phase: "started", agentId: "a1", description: "Fix parser" });
		expect(h.board).toBeUndefined();
	});
});

describe("children", () => {
	const notifyModes = (id: string) => { for (const fn of getModeRegistry().listeners) fn(id); };

	it("dynamically registers the child-session hook only while a coordinator is active or a board exists", async () => {
		expect(getBoardHook()).toBeUndefined();
		const off = await start({ on: { value: false } }); expect(getBoardHook()).toBeUndefined();
		off.on.value = true; notifyModes(off.sessionId); expect(getBoardHook()).toBeDefined();
		off.on.value = false; notifyModes(off.sessionId); expect(getBoardHook()).toBeUndefined();
		const active = await start({ on: { value: true } }); expect(getBoardHook()).toBeDefined();
		await off.dispose(); expect(getBoardHook()).toBeDefined();
		await active.dispose(); expect(getBoardHook()).toBeUndefined();
	});
	it("gives a subagent child a board limited to its own card and todo cards, with a static cache-safe section", async () => {
		const coordinator = await start();
		coordinator.telemetry({ phase: "started", agentId: "a1", description: "Fix parser" });
		await coordinator.call("add", { title: "Docs", status: "doing" });
		const child = await startChild(coordinator, { agentId: "a1", description: "Fix parser" });
		expect(child.tools()).toContain("swarm_board");
		expect(await okCall(child, "list")).toBe("Your card: c1.\ndoing:\n- c1 [worker a1] Fix parser\n- c2 Docs");
		const first = child.requests[0]!;
		expect(first.system).toContain(`<swarm-board>\n${CHILD_SECTION}\n</swarm-board>`);
		expect(first.system).not.toContain("Your card: c1.");
		expect(first.system).not.toContain("Open cards:");
		await okCall(child, "note", { note: "halfway" });
		await okCall(child, "note", { status: "blocked", note: "need the schema" });
		await expectInvalid(child, [["note", { status: "done", note: "finished" }], ["drop", { id: "c2" }], ["update", { id: "c2", title: "Renamed" }]], 'Validation failed for tool "swarm_board"');
		expect(await okCall(child, "add", { title: "Follow-up", note: "flaky test" })).toContain("Added c3.");
		expect(cards(coordinator)).toEqual([
			row("c1", "Fix parser", "blocked", { agentId: "a1", agent: "worker", note: "need the schema", updatedBy: "a1" }),
			row("c2", "Docs", "doing"),
			row("c3", "Follow-up", "todo", { note: "flaky test", createdBy: "a1", updatedBy: "a1" }),
		]);
		expect(child.requests.at(-1)!.system).toBe(first.system);
		await vi.waitFor(() => expect(coordinator.snapshots().at(-1)?.cards).toEqual(coordinator.board!.cards));
	});
	it("gives a child loading Delegation the childTool schema (replacing coordinatorTool)", async () => {
		const coordinator = await start();
		coordinator.telemetry({ phase: "started", agentId: "a1", description: "Fix parser" });
		await coordinator.call("add", { title: "Docs" }); await coordinator.call("add", { title: "Done work", status: "done" });
		const child = await startChild(coordinator, { agentId: "a1" }, { delegation: true });
		expect(child.tools().filter((n) => n === "swarm_board")).toHaveLength(1);
		await expectInvalid(child, [["note", { status: "done", note: "finished" }], ["drop", { id: "c2" }], ["update", { id: "c2", title: "Renamed" }], ["prune", {}]]);
		expect(await okCall(child, "list")).toContain("settled: 1 done");
		expect(await okCall(child, "list", { includeSettled: true })).toContain("done:\n- c3 Done work");
		await okCall(child, "note", { note: "progress" }); await okCall(child, "add", { title: "Follow-up" });
		expect(cards(coordinator)!.map((c) => [c.title, c.status, c.updatedBy])).toEqual([["Fix parser", "doing", "a1"], ["Docs", "todo", "coordinator"], ["Done work", "done", "coordinator"], ["Follow-up", "todo", "a1"]]);
		expect(child.requests[0]!.system).toContain(CHILD_SECTION);
	});
	it("creates a child's own card on its first note when it has none, and refuses a dropped one", async () => {
		const coordinator = await start(); await coordinator.run();
		const child = await startChild(coordinator, { agentId: "a7", description: "Write tests" });
		expect(child.requests).toEqual([]);
		await child.call("note", { note: "started" });
		expect(cards(coordinator)).toEqual([row("c1", "Write tests", "doing", { agentId: "a7", agent: "worker", note: "started", createdBy: "a7", updatedBy: "a7" })]);
		expect(child.requests[0]!.system).toContain(CHILD_SECTION);
		await coordinator.call("drop", { id: "c1" });
		expect(await child.call("note", { note: "more" })).toEqual({ text: "The coordinator dropped your card c1; stop and report back.", isError: true });
	});
	it("resolves a nested child to the root coordinator's board", async () => {
		const coordinator = await start();
		coordinator.telemetry({ phase: "started", agentId: "a1", description: "Lead" });
		const child = await startChild(coordinator, { agentId: "a1" });
		const nested = await startChild(child, { agentId: "n1", parentAgentId: "a1", description: "Sub-task" });
		expect(nested.tools()).toContain("swarm_board");
		await nested.call("note", { note: "on it" });
		expect(getBoardRegistry().members?.get(nested.sessionId)).toBe(coordinator.sessionId);
		expect(cards(coordinator)!.map((c) => [c.id, c.agentId, c.createdBy])).toEqual([["c1", "a1", "coordinator"], ["c2", "n1", "n1"]]);
		coordinator.telemetry({ phase: "completed", agentId: "n1", status: "completed", parentSessionId: child.sessionId });
		expect(coordinator.board!.cards[1]!.status).toBe("done");
	});
	it("gives no board to Herder steps, to children of a session without one, or to children without an agent id", async () => {
		const coordinator = await start({ on: { value: false } });
		expect((await startChild(coordinator, { agentId: "a1" })).tools()).not.toContain("swarm_board");
		coordinator.on.value = true; await coordinator.run();
		const herderManager = SessionManager.create(sandbox.cwd, sandbox.sessionDir);
		herderManager.appendCustomEntry(SESSION_LINK, { kind: "herder", parentSessionId: coordinator.sessionId, agentId: "h1" });
		const herder = await start({ sessionManager: herderManager, child: true });
		expect(herder.tools()).not.toContain("swarm_board");
		expect((await startChild(coordinator)).tools()).not.toContain("swarm_board");
		await herder.run(); expect(herder.requests[0]!.system).not.toContain("<swarm-board>");
	});
});

describe("registry contract", () => {
	it("replaces the board object on every change and calls each listener with it, past a failing one", async () => {
		const failure = vi.spyOn(console, "error").mockImplementation(() => {});
		const seen: SwarmBoard[] = [];
		getBoardRegistry().listeners.add(() => { throw new Error("listener bug"); });
		getBoardRegistry().listeners.add((b) => { seen.push(b); });
		const h = await start();
		await h.call("add", { title: "One" }); const before = h.board!;
		await h.call("update", { id: "c1", status: "doing" });
		expect(h.board).not.toBe(before);
		expect(h.board!.updatedAt).toBeGreaterThan(before.updatedAt);
		expect([before.cards[0]!.status, seen.at(-1), getBoardRegistry().version, Object.keys(h.board!).sort()]).toEqual(["todo", h.board, 1, ["cards", "nextId", "sessionId", "updatedAt", "version"]]);
		expect(h.board).toMatchObject({ version: 1, sessionId: h.sessionId, nextId: 2 });
		expect(h.board!.cards[0]).toEqual({ id: "c1", title: "One", status: "doing", createdBy: "coordinator", updatedBy: "coordinator", createdAt: expect.any(Number), updatedAt: expect.any(Number) });
		expect(failure).toHaveBeenCalledWith("swarm board listener failed:", expect.any(Error));
	});
});

describe("drop stops linked agent", () => {
	function mockStopRpc(h: Harness, reply: (agentId: string) => Record<string, unknown>, asyncReply = false) {
		const calls: string[] = [];
		h.events.on("subagents:rpc:stop", async (raw) => {
			const req = raw as { requestId: string; agentId: string };
			calls.push(req.agentId);
			if (asyncReply) await Promise.resolve();
			h.events.emit(`subagents:rpc:stop:reply:${req.requestId}`, reply(req.agentId));
		});
		return calls;
	}
	it("emits subagents:rpc:stop for a linked agent and reports stopped vs already settled", async () => {
		const h = await start();
		h.telemetry({ phase: "started", agentId: "a1", description: "Long task" });
		h.telemetry({ phase: "started", agentId: "a2", description: "Settled task" });
		await h.call("add", { title: "Unlinked task" });
		const calls = mockStopRpc(h, (id) => (id === "a1" ? { success: true } : { success: false, error: "Agent is not running" }), true);
		expect(await okCall(h, "drop", { id: "c1" })).toContain("Dropped c1 (stopped agent a1).");
		expect(calls).toEqual(["a1"]);
		expect(await okCall(h, "drop", { id: "c2" })).toMatch(/^Dropped c2\.\n/);
		expect(calls).toEqual(["a1", "a2"]);
		expect(await okCall(h, "drop", { id: "c3" })).toMatch(/^Dropped c3\.\n/);
		expect(calls).toHaveLength(2);
	});
	it("does not emit subagents:rpc:stop when another open card shares the same agentId", async () => {
		const h = await start();
		await h.call("add", { title: "Primary", status: "doing", agentId: "a1" });
		const now = h.board!.updatedAt + 1;
		seedBoard(h, [...h.board!.cards, makeBoardCard("c2", "todo", { title: "Secondary", agentId: "a1", createdAt: now, updatedAt: now })], 3, now);
		const calls = mockStopRpc(h, () => ({ success: true }));
		expect(await okCall(h, "drop", { id: "c1" })).toMatch(/^Dropped c1\.\n/); expect(calls).toEqual([]);
		expect(await okCall(h, "drop", { id: "c2" })).toContain("Dropped c2 (stopped agent a1)."); expect(calls).toHaveLength(1);
	});
});

describe("unblocking on steer and resume", () => {
	it("moves a blocked card to doing and clears blocker note on subagents:steered, then allows completion to settle it", async () => {
		const h = await start();
		h.telemetry({ phase: "started", agentId: "a1", description: "Fix parser" });
		await (await startChild(h, { agentId: "a1" })).call("note", { status: "blocked", note: "need schema decision" });
		expect(h.board!.cards[0]).toMatchObject({ id: "c1", status: "blocked", note: "need schema decision" });
		h.events.emit("subagents:steered", { id: "a1", message: "use v2 schema" });
		expect(h.board!.cards[0]).toMatchObject({ id: "c1", status: "doing", updatedBy: "coordinator" });
		expect(h.board!.cards[0]!.note).toBeUndefined();
		h.telemetry({ phase: "completed", agentId: "a1", status: "completed" });
		expect([h.board!.cards[0]!.status, h.board!.cards[0]!.note]).toEqual(["done", undefined]);
	});
	it("clears stale blocker note when a blocked card's agent restarts via telemetry started", async () => {
		const h = await start();
		await h.call("add", { title: "Blocked work", status: "blocked", agentId: "a1", note: "waiting on API" });
		expect(h.board!.cards[0]!.note).toBe("waiting on API");
		h.telemetry({ phase: "started", agentId: "a1", description: "Blocked work" });
		expect(h.board!.cards[0]).toMatchObject({ id: "c1", status: "doing", updatedBy: "coordinator" });
		expect(h.board!.cards[0]!.note).toBeUndefined();
	});
	it("ignores subagents:steered when swarm mode is off or the card is not blocked", async () => {
		const h = await start();
		await h.call("add", { title: "Active", status: "doing", agentId: "a1", note: "keep this note" });
		const before = h.board!;
		h.events.emit("subagents:steered", { id: "a1", message: "nudge" });
		expect([h.board, h.board!.cards[0]!.note]).toEqual([before, "keep this note"]);
		await h.call("update", { id: "c1", status: "blocked", note: "stuck" });
		h.on.value = false; const beforeOff = h.board!;
		h.events.emit("subagents:steered", { id: "a1", message: "ignored while off" });
		expect([h.board, h.board!.cards[0]!.status]).toEqual([beforeOff, "blocked"]);
	});
});

describe("monotonic IDs", () => {
	it("never reuses card IDs after prune, linkAgent absorption, or session reopen", async () => {
		const h = await start();
		for (const [title, status] of [["Keep", "doing"], ["Done 1", "done"], ["Done 2", "done"]] as const) await h.call("add", { title, status });
		await h.call("prune"); expect([cardIds(h), h.board!.nextId]).toEqual([["c1"], 4]);
		await h.call("add", { title: "After prune" }); expect(cardIds(h)).toEqual(["c1", "c4"]);
		h.telemetry({ phase: "started", agentId: "a1", description: "Auto c5" });
		await h.call("update", { id: "c4", agentId: "a1" });
		h.telemetry({ phase: "started", agentId: "a2", description: "Next agent" });
		expect(cardIds(h)).toEqual(["c1", "c4", "c6"]);
		await h.call("update", { id: "c6", status: "done" }); await h.call("prune");
		const file = h.session.sessionFile!; await h.dispose();
		const reopened = await start({ sessionManager: SessionManager.open(file, sandbox.sessionDir) });
		expect(reopened.board!.nextId).toBe(7);
		await reopened.call("add", { title: "After reopen" }); expect(cardIds(reopened)).toEqual(["c1", "c4", "c7"]);
	});
});

describe("bounds and truncation", () => {
	const trunc = (ch: string, max: number) => `${ch.repeat(max - 1)}…`;
	it("truncates long titles and notes with trailing ellipsis across coordinator, child, and telemetry paths", async () => {
		const h = await start();
		await h.call("add", { title: "T".repeat(MAX_TITLE_CHARS + 50), note: "N".repeat(MAX_NOTE_CHARS + 50) });
		expect(h.board!.cards[0]).toMatchObject({ title: trunc("T", MAX_TITLE_CHARS), note: trunc("N", MAX_NOTE_CHARS) });
		await h.call("update", { id: "c1", title: "U".repeat(MAX_TITLE_CHARS + 20), note: "M".repeat(MAX_NOTE_CHARS + 20) });
		expect(h.board!.cards[0]).toMatchObject({ title: trunc("U", MAX_TITLE_CHARS), note: trunc("M", MAX_NOTE_CHARS) });
		h.telemetry({ phase: "started", agentId: "a1", description: "D".repeat(MAX_TITLE_CHARS + 30) });
		expect(h.board!.cards[1]!.title).toBe(trunc("D", MAX_TITLE_CHARS));
		const child = await startChild(h, { agentId: "a1" });
		await child.call("note", { note: "C".repeat(MAX_NOTE_CHARS + 10) });
		expect(h.board!.cards[1]!.note).toBe(trunc("C", MAX_NOTE_CHARS));
		await child.call("add", { title: "F".repeat(MAX_TITLE_CHARS + 10), note: "R".repeat(MAX_NOTE_CHARS + 10) });
		expect(h.board!.cards[2]).toMatchObject({ title: trunc("F", MAX_TITLE_CHARS), note: trunc("R", MAX_NOTE_CHARS) });
	});
	it("evicts oldest settled cards when exceeding MAX_CARDS while preserving open cards", async () => {
		const h = await start(); await h.run();
		seedBoard(h, [
			makeBoardCard("c1", "doing", { title: "Open oldest", createdAt: 1, updatedAt: 1 }),
			makeBoardCard("c2", "done", { title: "Settled oldest tie A", createdAt: 2, updatedAt: 10 }),
			makeBoardCard("c3", "failed", { title: "Settled oldest tie B", createdAt: 3, updatedAt: 10 }),
			...Array.from({ length: MAX_CARDS - 3 }, (_, i) => makeBoardCard(`c${i + 4}`, "done", { title: `Done ${i + 4}`, createdAt: i + 4, updatedAt: 104 + i })),
		], MAX_CARDS + 1);
		await h.call("add", { title: "New open" });
		expect([h.board!.cards.length, ["c1", "c2", "c3"].map((id) => cardIds(h).includes(id)), cardIds(h).at(-1)]).toEqual([MAX_CARDS, [true, false, true], `c${MAX_CARDS + 1}`]);
	});
	it("evicts oldest settled cards when exceeding MAX_BYTES and never deletes open cards", async () => {
		const h = await start(); await h.run();
		const big = { title: "X".repeat(MAX_TITLE_CHARS), note: "Y".repeat(MAX_NOTE_CHARS) };
		seedBoard(h, Array.from({ length: 100 }, (_, i) => makeBoardCard(`c${i + 1}`, i < 5 ? "doing" : "done", { ...big, createdAt: i + 1, updatedAt: i + 1 })), 101);
		await h.call("add", { title: "Trigger trim" });
		const bytes = Buffer.byteLength(JSON.stringify({ version: 1, sessionId: h.sessionId, updatedAt: h.board!.updatedAt, cards: h.board!.cards }), "utf8");
		expect(bytes).toBeLessThanOrEqual(MAX_BYTES);
		const ids = cardIds(h);
		expect(["c1", "c2", "c3", "c4", "c5", "c6", "c100"].map((id) => ids.includes(id))).toEqual([true, true, true, true, true, false, true]);
		seedBoard(h, Array.from({ length: 90 }, (_, i) => makeBoardCard(`c${i + 1}`, "todo", { ...big, createdAt: i + 1, updatedAt: i + 1 })), 91, 2000);
		await h.call("add", { title: "Keep all open" });
		expect(h.board!.cards).toHaveLength(91);
	});
});
