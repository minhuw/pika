import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { currentDream, dream, dreamLimits, expectHas, fakeTimers, fauxAssistantMessage, LEASE_ID, lsCall, MINUTE, useDreamEnv, WRAP_UP } from "./support/dream.ts";

const env = useDreamEnv({ session: true });

describe("the token budget", () => {
	it("a dream whose calls re-read a growing cached context runs on, and is told to wrap up once that context passes 120,000 tokens", async () => {
		const child = await dream(env);
		const step = (i: number) => { child.use({ input: 1_000, output: 1_500, cacheWrite: 4_000, cacheRead: 14_000 * i }); child.turn(); };
		for (let i = 1; i <= 8; i++) step(i);
		expect(currentDream()).toMatchObject({ ended: false, turns: 8, tokens: 8 * 6_500 + 1_400 * 36, context: 117_000 });
		expect(child.steers).toEqual([]);
		for (const i of [9, 10]) { step(i); expect(child.steers).toEqual([WRAP_UP]); }
		expect(currentDream()).toMatchObject({ ended: false, tokens: 10 * 6_500 + 1_400 * 55, usage: { input: 10_000, output: 15_000, cacheWrite: 40_000, cacheRead: 14_000 * 55 } });
		await env.cmd("status");
		expectHas(env.lastMsg, ["10 of 43 turns, 142000 of 300000 budget tokens", "Tokens: 10000 input, 15000 output, 770000 cache read, 40000 cache write; budget tokens count cache reads at a tenth; the latest context had 145000."]);
	});
	it("steers a wrap-up once at 70% of the budget tokens, at the next turn that calls tools", async () => {
		const child = await dream(env);
		child.use({ output: 209_999 }); child.turn(); expect(child.steers).toEqual([]);
		child.use({ output: 1 }); expect(child.steers).toEqual([]);
		child.turn(); expect(child.steers).toEqual([WRAP_UP]);
		child.use({ output: 10 }); child.turn();
		expect([child.steers, /limits \(turns, tokens, context, or time\)/.test(WRAP_UP)]).toEqual([[WRAP_UP], true]);
	});
	it("does not steer a final answer, which ends the dream anyway", async () => {
		const child = await dream(env);
		child.use({ input: 250_000 }); child.turn(false);
		expect([child.steers, await env.finish(child)]).toEqual([[], ["completed"]]);
	});
});

describe("the time and turn limits", () => {
	it("steers a wrap-up at 7 of its 10 minutes, so a commit after it is kept, and the cap then releases the dream as aborted", async () => {
		fakeTimers(); const child = await dream(env); await child.save();
		await vi.advanceTimersByTimeAsync(7 * MINUTE - 1_000); expect(child.steers).toEqual([]);
		await vi.advanceTimersByTimeAsync(1_000); expect([child.steers, (await child.commit()).isError]).toEqual([[WRAP_UP], false]);
		await vi.advanceTimersByTimeAsync(3 * MINUTE);
		expect([await env.released(), currentDream()!.batches.length]).toEqual([["aborted"], 1]);
		expect(currentDream()).toMatchObject({ outcome: "aborted", reason: "reached its 10-minute limit", discarded: 0 });
	});
	it("a final answer on the last allowed turn finishes the dream; a turn after it is stopped at its start", async () => {
		dreamLimits.abortTurns = 3; const child = await dream(env);
		child.turn(); child.turn(); child.turn(false);
		expect(currentDream()).toMatchObject({ ended: false, turns: 3 });
		child.emit({ type: "turn_start" });
		expect(currentDream()).toMatchObject({ ended: true, ending: "limit", reason: "reached its 3-turn limit" });
	});
	it("a real child whose final answer lands on the last allowed turn is released as completed", async () => {
		dreamLimits.wrapUpTurns = 100; dreamLimits.abortTurns = 3;
		expect(await env.realDream([lsCall(), lsCall(), fauxAssistantMessage("All done; nothing to keep.")])).toEqual(["completed"]);
		expect(currentDream()).toMatchObject({ outcome: "completed", reason: "finished", turns: 3 });
	});
	it("answers that failed and were retried are no turns", async () => {
		await writeFile(join(env.workspace.agentDir, "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } }));
		dreamLimits.wrapUpTurns = 100; dreamLimits.abortTurns = 3;
		const overloaded = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" });
		await env.realDream([overloaded(), overloaded(), lsCall(), fauxAssistantMessage("Nothing to keep.")]);
		expect([env.h.faux.getPendingResponseCount(), env.pika.requestsTo(`memory/dream/${LEASE_ID}/release`).length]).toEqual([0, 1]);
		expect(currentDream()).toMatchObject({ outcome: "completed", turns: 2 });
	});
});
