import { expect, it } from "vitest";
import { outcomeOf } from "../../memory/dream/run.ts";
import type { Answer } from "../support/pika-server.ts";
import { batch, currentDream, dream, dreamLimits, type FakeChild, note, useDreamEnv } from "./support/dream.ts";

const OK: Answer = { body: { batch: batch(), index: "", indexBytes: 0, indexLines: 0 } };
const REFUSED: Answer = { status: 400, body: { error: "bad_request", message: "a source names no entry" } };
const CONFLICT: Answer = { status: 409, body: { error: "revision_conflict", details: { note: note({ id: "aaaaaaaaaaaa", revision: 2 }), change: 0 } } };
const env = useDreamEnv({ session: true });
const commit = async (child: FakeChild) => { await child.save(); return !(await child.commit()).isError; };

it.each([
	["every commit refused -> failed", [REFUSED], [false, false], "failed", { outcome: "failed", reason: "finished after a failed commit", failedCommits: 2, discarded: 2 },
		{ message: "pika memory: the dream failed, finished after a failed commit: 0 batches committed, 0 notes changed; discarded 2 uncommitted changes.", type: "warning" }],
	["refused commit followed by written -> completed", [CONFLICT, OK], [false, true], "completed", { outcome: "completed", reason: "finished", failedCommits: 0 }, undefined],
	["refused commit after written left unresolved -> aborted", [OK, REFUSED], [true, false], "aborted", {},
		{ message: "pika memory: the dream stopped, finished after a failed commit: 1 batch committed, 1 note changed; discarded 1 uncommitted change." }],
	["unknown commit outcome at end -> failed", [{ status: 502, body: {} }], [false], "failed", { reason: "finished with a commit whose outcome is unknown", discarded: 0, uncertain: 1 }, undefined],
] as const)("finish outcome: %s", async (_label, answers, results, expectedOutcome, dreamFields, expectedNote) => {
	const child = await dream(env, { answers });
	for (const ok of results) expect(await commit(child)).toBe(ok);
	expect((await env.finish(child))[0]).toBe(expectedOutcome);
	expect(currentDream()).toMatchObject(dreamFields);
	if (expectedNote) expect(env.lastNote).toMatchObject(expectedNote);
});
it("a cap hit after a written batch is released as aborted", async () => {
	dreamLimits.abortTurns = 2;
	const child = await dream(env, { answers: [OK] });
	expect(await commit(child)).toBe(true);
	child.turn(); child.turn();
	expect((await env.released())[0]).toBe("aborted");
	expect(currentDream()).toMatchObject({ outcome: "aborted", ending: "limit", reason: "reached its 2-turn limit" });
});
it("a dream stopped by the user is aborted, whatever it wrote", async () => {
	const child = await dream(env, { answers: [REFUSED] });
	expect(await commit(child)).toBe(false);
	await env.cmd("stop"); expect((await env.released())[0]).toBe("aborted");
});
it("a model failure is failed, even after a written batch", async () => {
	const child = await dream(env, { answers: [OK] });
	expect(await commit(child)).toBe(true);
	expect([(await env.finish(child, { stopReason: "error", errorMessage: "overloaded" }))[0], env.commits().length]).toEqual(["failed", 1]);
});
it("maps every ending to its release outcome", () => {
	for (const [ending, wrote, failed, expected] of [
		["stopped", false, true, "aborted"], ["failed", true, false, "failed"], ["limit", true, true, "aborted"], ["limit", false, false, "failed"],
		["finished", false, false, "completed"], ["finished", true, false, "completed"], ["finished", true, true, "aborted"], ["finished", false, true, "failed"],
	] as const) expect(outcomeOf(ending, wrote, failed)).toBe(expected);
});
