import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COALESCE_MS, createNotifier, describeEvent, MESSAGE_TYPE, type Notifier, QUIET_EVENTS, readyKey } from "../../src/notify.ts";
import { sharedState, withUserStop } from "../../src/state.ts";
import type { ProcessEvent } from "../../src/types.ts";
import { createCtx, createPi, type FakePi, info, resetShared } from "./fakes.ts";

let pi: FakePi;
let ctx: ReturnType<typeof createCtx>;
let notifier: Notifier;
const flush = (ms = COALESCE_MS) => vi.advanceTimersByTime(ms);
const deliver = (...events: ProcessEvent[]) => { for (const e of events) notifier.handle(e); flush(); };
const init = (sid = "session-a") => { [pi, ctx] = [createPi(), createCtx(sid)]; notifier = createNotifier(pi.api, ctx as never, sid); };

beforeEach(() => { resetShared(); vi.useFakeTimers(); init(); });
afterEach(() => vi.useRealTimers());

const ready: ProcessEvent = { type: "ready", via: "auto-url", process: info({ status: "ready", readyAt: 3_100, urls: ["http://127.0.0.1:5173"] }) };
const crash: ProcessEvent = { type: "exit", requested: false, tail: ["building", "Error: boom"], process: info({ name: "build", status: "exited", exitCode: 1, endedAt: 35_000 }) };
const stoppedExit = (overrides = {}) => ({ type: "exit" as const, requested: true, tail: [], process: info({ status: "stopped", signal: "SIGTERM", endedAt: 6_000, ...overrides }) });
const userStopMatch = [{ message: expect.objectContaining({ content: "[process dev] stopped by the user (signal SIGTERM)" }), options: { deliverAs: "steer", triggerTurn: false } }];

describe("describeEvent", () => {
	it("words each event concisely", () => {
		expect(describeEvent(ready)).toBe("[process dev] ready (auto-url) http://127.0.0.1:5173 after 2.1s");
		expect(describeEvent(crash)).toBe("[process build] exited with code 1 after 34s; last lines:\n  building\n  Error: boom");
		expect(describeEvent({ type: "error_output", lines: ["ERR x"], suppressed: 3, process: info() })).toBe("[process dev] error output (3 more suppressed):\n  ERR x");
		expect(describeEvent({ type: "wait_done", waitId: "w_1", until: "match", outcome: "satisfied", line: "compiled", tail: [], process: info() })).toBe("[process dev] wait w_1 (match) matched: compiled");
		expect([describeEvent({ type: "ready_timeout", tail: [], process: info() }, 121_000), describeEvent({ type: "changed", process: info() })]).toEqual(["[process dev] not ready after 2m 00s; still starting", undefined]);
	});
	it("quotes at most 20 tail lines", () => {
		const text = describeEvent({ ...crash, tail: Array.from({ length: 30 }, (_, i) => `line ${i}`) } as ProcessEvent)!;
		expect([text.split("\n").length, text.includes("line 10"), text.includes("line 9\n")]).toEqual([21, true, false]);
	});
});

describe("createNotifier", () => {
	it("coalesces the owner's events within the window into one triggering steer", () => {
		notifier.handle(ready);
		flush(COALESCE_MS - 1);
		notifier.handle({ type: "error_output", lines: ["ERR"], suppressed: 0, process: info() });
		expect(pi.sent).toHaveLength(0);
		flush(1);
		expect(pi.sent).toEqual([{ options: { deliverAs: "steer", triggerTurn: true }, message: expect.objectContaining({ customType: MESSAGE_TYPE, display: true, content: "[process dev] ready (auto-url) http://127.0.0.1:5173 after 2.1s\n\n[process dev] error output:\n  ERR" }) }]);
		expect(pi.sent[0]!.message.details.events.map((e: { type: string }) => e.type)).toEqual(["ready", "error_output"]);
		deliver(crash);
		expect(pi.sent).toHaveLength(2);
	});
	it("only notifies the UI about other sessions' processes, without errors or requested exits", () => {
		init("session-b");
		deliver(ready, { type: "error_output", lines: ["ERR"], suppressed: 0, process: info() }, { ...crash, requested: true } as ProcessEvent, crash);
		expect([pi.sent, ctx.ui.notify.mock.calls]).toEqual([[], [[describeEvent(ready), "info"], [describeEvent(crash), "warning"]]]);
	});
	it("skips unattributed requested exits and reports /ps user stops without a turn", async () => {
		deliver(stoppedExit());
		expect(pi.sent).toEqual([]);
		await withUserStop("p_1", async () => notifier.handle(stoppedExit()));
		flush();
		expect([pi.sent, sharedState().userStops.size]).toEqual([userStopMatch, 0]);
		deliver(stoppedExit());
		expect(pi.sent).toHaveLength(1);
	});
	it("counts overlapping withUserStop calls safely and cleans up on error", async () => {
		let release!: () => void;
		const outer = withUserStop("p_1", () => new Promise<void>((_, reject) => { release = () => reject(new Error("boom")); }));
		await withUserStop("p_1", async () => expect(sharedState().userStops.get("p_1")).toBe(2));
		expect(sharedState().userStops.get("p_1")).toBe(1);
		deliver(stoppedExit());
		expect(pi.sent).toEqual(userStopMatch);
		release();
		await expect(outer).rejects.toThrow("boom");
		expect(sharedState().userStops.size).toBe(0);
	});
	it("tells the runs of a restarted process apart by startedAt", () => {
		notifier.handle(crash);
		notifier.handle({ ...crash, process: { ...crash.process, startedAt: 40_000, endedAt: 41_000, restarts: 1 } } as ProcessEvent);
		flush();
		expect(pi.sent[0]!.message.details.events).toMatchObject([
			{ type: "exit", id: "p_1", startedAt: 1_000 },
			{ type: "exit", id: "p_1", startedAt: 40_000 },
		]);
	});
	it("a batch with any unrequested event triggers a turn", () => {
		sharedState().userStops.set("p_1", 1);
		deliver(stoppedExit({ signal: undefined }), crash);
		expect([pi.sent.length, pi.sent[0]!.options.triggerTurn]).toEqual([1, true]);
	});
	it("emits the details of a batch on the bus only when nothing in it triggers a turn", () => {
		const stop = () => notifier.handle({ type: "exit", requested: true, tail: [], process: info({ status: "stopped" }) });
		const seen: { data: unknown; sent: number }[] = [];
		pi.bus.on(QUIET_EVENTS, (data) => seen.push({ data, sent: pi.sent.length }));
		sharedState().userStops.set("p_1", 1);
		stop();
		notifier.handle(crash);
		flush();
		expect(pi.sent[0]!.options.triggerTurn).toBe(true);
		expect(seen).toEqual([]);

		stop();
		flush();
		expect(pi.sent[1]!.options.triggerTurn).toBe(false);
		// The message is out before a listener can start a turn on it.
		expect(seen).toEqual([{ data: { events: [expect.objectContaining({ type: "exit", id: "p_1", startedAt: 1_000 })] }, sent: 2 }]);
		expect(seen[0]!.data).toBe(pi.sent[1]!.message.details);
	});
	it("delivers only the waits this session registered, once", () => {
		const done = (waitId: string): ProcessEvent => ({ type: "wait_done", waitId, until: "exit", outcome: "satisfied", tail: [], process: info({ owner: "session-b", status: "exited", exitCode: 0, endedAt: 3_000 }) });
		sharedState().waits.set("w_mine", "session-a");
		sharedState().waits.set("w_theirs", "session-b");
		deliver(done("w_theirs"), done("w_mine"), done("w_mine"));
		expect([pi.sent.length, pi.sent[0]!.message.content, sharedState().waits.has("w_mine"), sharedState().waits.has("w_theirs")]).toEqual([1, "[process dev] wait w_mine (exit) done: exited with code 0 after 2s", false, true]);
	});
	it("drops a ready event that a start or restart result already reported", () => {
		notifier.handle(ready);
		sharedState().reportedReady.add(readyKey(ready.process));
		flush();
		expect([pi.sent.length, sharedState().reportedReady.size]).toEqual([0, 0]);
	});
	it("drops pending events on dispose", () => {
		notifier.handle(ready);
		notifier.dispose();
		flush();
		expect(pi.sent).toEqual([]);
	});
});
