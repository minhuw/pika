// The swarm coach in real Pi sessions on the faux provider, asserting on what the provider receives.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { SwarmCard } from "../board.ts";
import { blockedText, COACH, contextText, stallText } from "../coach.ts";
import {
	afterPrompt, branchCustomMessages, createDelegationSandbox, createDelegationSession, fauxStep,
	getBoardRegistry, makeBoardCard, publishBoardSnapshot, settle, textOf, waitUntil,
	type CapturedRequest, type DelegationSandbox,
} from "./support/session-harness.ts";

const CONTEXT_WINDOW = 20_000;
const STALL_MS = 10 * 60_000;
const ACTIVE_TOOL_STALL_MS = 25 * 60_000;
type Step = string | AssistantMessage | (() => AssistantMessage | Promise<AssistantMessage>);
const isCoach = (t: string) => t.startsWith("Swarm mode: ");
const coachTexts = (r: CapturedRequest) => r.conversation.map(textOf).filter(isCoach);
const editCall = () => fauxAssistantMessage([fauxToolCall("edit", { path: "notes.txt", edits: [{ oldText: "zzz-not-there", newText: "y" }] })], { stopReason: "toolUse" });

let sandbox: DelegationSandbox;
beforeEach(async () => { sandbox = await createDelegationSandbox("pi-swarm-coach-"); await writeFile(join(sandbox.cwd, "notes.txt"), "a note\n"); });
afterEach(() => sandbox.cleanup());

async function start(clock?: { now: number }) {
	const base = await createDelegationSession({
		sandbox, api: "swarm-coach-test-api", provider: "swarm-coach-test", contextWindow: CONTEXT_WINDOW, ui: "quiet",
		coachOptions: clock ? { stallMs: STALL_MS, checkMs: 5, now: () => clock.now } : undefined,
	});
	const reply = (...steps: Step[]) => base.faux.setResponses([...steps, ...Array.from({ length: 10 }, () => "ok")].map((s) =>
		fauxStep(base.requests, () => (typeof s === "string" ? fauxAssistantMessage(s) : typeof s === "function" ? s() : s)),
	));
	return {
		runtime: base.runtime, requests: base.requests, errors: base.errors, command: base.command, dispose: base.dispose, reply,
		get session() { return base.session; },
		get sessionId() { return base.sessionId; },
		async run(prompt: string, ...steps: Step[]) {
			reply(...steps);
			const before = base.requests.length;
			await base.session.prompt(prompt);
			return base.requests.slice(before);
		},
		emit: (agentId: string, fields: Record<string, unknown> = {}) => base.events.emit("subagents:telemetry", {
			phase: "updated", agentId, status: "running", displayName: "Worker", type: "worker", description: `task ${agentId}`,
			turnCount: 1, toolUses: 0, lifetimeTokens: 0, contextPercent: null, compactionCount: 0, activeTools: [], startedAt: 0, parentSessionId: base.sessionId, ...fields,
		}),
		coachEntries: () => branchCustomMessages(base.session, "swarm-coach"),
		swarmMessages: () => branchCustomMessages(base.session, "swarm").map((e) => e.content),
	};
}
type Harness = Awaited<ReturnType<typeof start>>;

async function waitWake(h: Harness, count: number) {
	await waitUntil(() => h.requests.length === count);
	await h.session.waitForIdle();
	return h.requests[count - 1]!.conversation.map(textOf).at(-1);
}
const tick = async (clock: { now: number }, ms: number) => { clock.now += ms; await settle(); };

describe("the context nudge", () => {
	const filler = (pct: number) => "x".repeat(Math.ceil((CONTEXT_WINDOW * 4 * pct) / 100));
	const runNudges = async (h: Harness, prompt: string, ...steps: Step[]) => (await h.run(prompt, ...steps)).map((r) => afterPrompt(r, prompt).filter(isCoach));

	it("steers once at the threshold and again only after a compaction", async () => {
		const h = await start();
		expect(await runNudges(h, "small", editCall(), "done")).toEqual([[], []]);
		expect(h.session.getContextUsage()!.percent!).toBeLessThan(COACH.contextShare);
		const full = await runNudges(h, filler(COACH.contextShare), editCall(), "done");
		expect(full).toEqual([[], [expect.stringMatching(/^Swarm mode: your context is \d+% full\./)]]);
		const pct = Number(/(\d+)%/.exec(full[1]![0]!)![1]);
		expect(pct).toBeGreaterThanOrEqual(COACH.contextShare);
		expect(pct).toBeLessThan(100);
		expect(full[1]).toEqual([contextText(pct)]);
		expect(await runNudges(h, "again", editCall(), editCall(), "done")).toEqual([[], [], []]);
		expect(h.coachEntries()).toHaveLength(1);
		h.reply("summary"); await h.session.compact();
		expect((await runNudges(h, filler(COACH.contextShare + 5), editCall(), "done")).map((t) => t.length)).toEqual([0, 1]);
		expect([h.coachEntries().length, h.errors]).toEqual([2, []]);
	});
	it("waits for a turn that is followed by another rather than add a request", async () => {
		const h = await start();
		expect(await h.run(filler(COACH.contextShare + 5), "done")).toHaveLength(1);
		expect(h.coachEntries()).toEqual([]);
		expect((await runNudges(h, "next", editCall(), "done")).map((t) => t.length)).toEqual([0, 1]);
	});
	it("sends nothing while swarm mode is off", async () => {
		const h = await start();
		await h.command("/swarm off");
		expect([(await h.run(filler(COACH.contextShare + 5), editCall(), "done")).flatMap(coachTexts), h.coachEntries()]).toEqual([[], []]);
	});
	it("re-arms the context nudge after navigating the session tree", async () => {
		const h = await start();
		await h.run("start", "ok");
		const startLeafId = h.session.sessionManager.getLeafId()!;
		const big = filler(COACH.contextShare);
		expect((await runNudges(h, big, editCall(), "done")).map((t) => t.length)).toEqual([0, 1]);
		expect(h.coachEntries()).toHaveLength(1);
		await h.session.navigateTree(startLeafId, { summarize: false });
		expect(h.coachEntries()).toHaveLength(0);
		expect((await runNudges(h, big, editCall(), "done")).map((t) => t.length)).toEqual([0, 1]);
		expect([h.coachEntries().length, h.errors]).toEqual([1, []]);
	});
});

describe("stall detection", () => {
	async function idle() { const clock = { now: 1_000 }; const h = await start(clock); await h.run("start", "ok"); return { h, clock }; }

	it.each([
		[
			"a running agent with no active tool and no telemetry for the stall time",
			(h: Harness) => { h.emit("a1", { phase: "started" }); h.emit("a2", { activeTools: ["bash"] }); },
			STALL_MS, 60_001,
			stallText([{ agentId: "a1", type: "worker", description: "task a1", idleMs: STALL_MS + 60_000 }]),
			(t: string) => expect(t).toBe('Swarm mode: a background agent has run no tool and reported nothing for a while: a1 (worker, "task a1", idle 11 min). Check each with get_subagent_result (pass verbose: true to inspect progress; do not pass wait: true), redirect it with steer_subagent, or drop its card on swarm_board to stop and relaunch it.'),
		],
		[
			"an agent stuck in an active tool after activeToolStallMs",
			(h: Harness) => h.emit("a1", { activeTools: ["bash"] }),
			ACTIVE_TOOL_STALL_MS, 1,
			stallText([{ agentId: "a1", type: "worker", description: "task a1", idleMs: ACTIVE_TOOL_STALL_MS, activeTools: ["bash"] }]),
			(t: string) => { expect(t).toContain("running bash for 25 min"); expect(t).toContain("stuck in a tool call"); },
		],
	] as const)("wakes an idle session once for %s", async (_label, setup, threshold, extraMs, expected, checkText) => {
		const { h, clock } = await idle();
		h.reply("checking"); setup(h);
		await tick(clock, threshold - 1); expect(h.coachEntries()).toEqual([]);
		clock.now += extraMs; checkText(expected);
		expect(await waitWake(h, 2)).toBe(expected);
		expect(h.coachEntries().map(({ display }) => display)).toEqual([false]);
		await tick(clock, threshold);
		expect([h.requests.length, h.coachEntries().length, h.errors]).toEqual([2, 1, []]);
	});
	it("names every agent stalled at once in one message", async () => {
		const { h, clock } = await idle();
		h.reply("checking"); h.emit("a1"); h.emit("a2", { type: "recon", description: "survey" });
		clock.now += STALL_MS; await waitUntil(() => h.coachEntries().length === 1); await h.session.waitForIdle();
		expect(h.coachEntries()[0]!.content).toBe(stallText([{ agentId: "a1", type: "worker", description: "task a1", idleMs: STALL_MS }, { agentId: "a2", type: "recon", description: "survey", idleMs: STALL_MS }]));
		expect(h.coachEntries()[0]!.content).toContain("2 background agents have");
	});
	it("re-arms for an agent only after new telemetry, and forgets a completed one", async () => {
		const { h, clock } = await idle();
		h.reply("checking", "checking again"); h.emit("a1"); clock.now += STALL_MS; await waitWake(h, 2);
		h.emit("a1", { turnCount: 2 }); await tick(clock, STALL_MS - 1); expect(h.coachEntries()).toHaveLength(1);
		clock.now += 1; await waitWake(h, 3);
		h.emit("a1"); h.emit("a1", { phase: "completed", status: "completed", completedAt: clock.now });
		await tick(clock, STALL_MS * 2);
		expect([h.coachEntries().length, h.errors]).toEqual([2, []]);
	});
	it.each([
		["has an active tool", { activeTools: ["bash"] }, false],
		["is queued", { status: "queued" }, false],
		["belongs to another session", { parentSessionId: "other-session" }, false],
		["has an owner", { owner: "workflow" }, false],
		["is nested in another agent", { parentAgentId: "a0" }, false],
		["runs while swarm mode is off", {}, true],
	] as const)("ignores an agent that %s", async (_name, fields, turnOff) => {
		const { h, clock } = await idle();
		if (turnOff) await h.command("/swarm off");
		h.emit("a1", fields); await tick(clock, STALL_MS * 2);
		expect([h.coachEntries(), h.requests.length]).toEqual([[], 1]);
	});
	it("steers a streaming run instead of starting another", async () => {
		const clock = { now: 1_000 };
		const h = await start(clock);
		const made = await h.run("work", async () => { h.emit("a1"); await tick(clock, STALL_MS); return editCall(); }, "done");
		expect(made).toHaveLength(2);
		expect(coachTexts(made[1]!)).toEqual([stallText([{ agentId: "a1", type: "worker", description: "task a1", idleMs: STALL_MS }])]);
		await settle();
		expect([h.coachEntries().length, h.requests.length]).toEqual([1, 2]);
	});
	it("stops checking at shutdown", async () => {
		const { h, clock } = await idle();
		h.emit("a1"); await h.dispose(); await tick(clock, STALL_MS * 2);
		expect(h.requests).toHaveLength(1);
	});
});

describe("blocked card alerts", () => {
	const card = (id: string, overrides: Partial<SwarmCard> = {}) =>
		makeBoardCard(id, "blocked", { title: `task ${id}`, agent: "worker", agentId: "a1", note: "need API key", updatedBy: "a1", updatedAt: 2, ...overrides });

	it("wakes an idle session once when a subagent marks a card blocked, and re-alerts on note change or re-block", async () => {
		const h = await start();
		await h.run("start", "ok"); h.reply("unblocking", "unblocking again", "unblocking third");
		publishBoardSnapshot(h.sessionId, [card("c1")]);
		expect(await waitWake(h, 2)).toBe(blockedText([{ id: "c1", title: "task c1", agent: "worker", agentId: "a1", note: "need API key" }]));
		expect(h.coachEntries().map(({ display }) => display)).toEqual([false]);
		publishBoardSnapshot(h.sessionId, [card("c1")]); await settle(); expect(h.requests).toHaveLength(2);
		publishBoardSnapshot(h.sessionId, [card("c1", { note: "still waiting on schema" })]);
		expect(await waitWake(h, 3)).toBe(blockedText([{ id: "c1", title: "task c1", agent: "worker", agentId: "a1", note: "still waiting on schema" }]));
		publishBoardSnapshot(h.sessionId, [card("c1", { status: "doing", note: "resumed" })]); await settle();
		publishBoardSnapshot(h.sessionId, [card("c1", { note: "still waiting on schema" })]);
		await waitWake(h, 4);
		expect([h.coachEntries().length, h.errors]).toEqual([3, []]);
	});
	it("ignores coordinator-blocked cards, other sessions, and swarm-off sessions", async () => {
		const h = await start();
		await h.run("start", "ok");
		publishBoardSnapshot(h.sessionId, [card("c1", { updatedBy: "coordinator" })]);
		publishBoardSnapshot("other-session", [card("c2")]); await settle();
		expect(h.coachEntries()).toEqual([]);
		await h.command("/swarm off"); publishBoardSnapshot(h.sessionId, [card("c3")]); await settle();
		expect([h.coachEntries(), h.requests.length]).toEqual([[], 1]);
	});
	it("seeds already-blocked cards on session_tree and removes its listener on shutdown", async () => {
		const h = await start({ now: 1_000 });
		await h.run("start", "ok");
		const startLeafId = h.session.sessionManager.getLeafId()!;
		await h.command("/swarm off"); publishBoardSnapshot(h.sessionId, [card("c1")]); await settle();
		expect(h.coachEntries()).toEqual([]);
		await h.session.navigateTree(startLeafId, { summarize: false });
		publishBoardSnapshot(h.sessionId, [card("c1")]); await settle();
		expect(h.coachEntries()).toEqual([]);
		const before = getBoardRegistry().listeners.size;
		await h.dispose();
		expect(getBoardRegistry().listeners.size).toBeLessThan(before);
	});
});

it("leaves swarm's own messages unchanged", async () => {
	const h = await start();
	await h.command("/swarm off"); await h.run("one", "ok"); expect(h.swarmMessages()).toEqual([]);
	await h.command("/swarm on"); await h.run("two", "ok");
	await h.command("/swarm off"); await h.run("three", "ok");
	expect([h.swarmMessages().map((t) => (t as string).split(/[:.]/)[0]), h.coachEntries(), COACH]).toEqual([
		["Swarm mode 🐝 is on", "Swarm mode is off"], [], { contextShare: 50, stallMs: 10 * 60_000, activeToolStallMs: 25 * 60_000, checkMs: 60_000 },
	]);
});
