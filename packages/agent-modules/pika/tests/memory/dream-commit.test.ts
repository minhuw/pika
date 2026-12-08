import { describe, expect, it } from "vitest";
import { timing } from "../../memory/client.ts";
import type { CommitBody } from "../../memory/dream/run.ts";
import type { Answer, Recorded } from "../support/pika-server.ts";
import { sleep } from "../support/runtime.ts";
import { batch, currentDream, dream, emitInput, expectErr, expectHas, fauxAssistantMessage, fauxToolCall, LEASE_ID, SAVE, until, useDreamEnv, UUID } from "./support/dream.ts";

const env = useDreamEnv({ session: true });
const bodyOf = (req: Recorded) => req.body as CommitBody;
const OTHER = { title: "Preference", hook: "short commit messages" };

function idempotentCommits(answer: (n: number) => Partial<Answer> = () => ({})) {
	const [written, rec] = [new Map<string, Answer>(), { writes: 0, requests: 0 }];
	env.pika.routes.set(`POST memory/dream/${LEASE_ID}/commit`, (req) => {
		const body = bodyOf(req); const extra = answer(++rec.requests); const delay = extra.delayMs ? { delayMs: extra.delayMs } : {};
		if (extra.status && extra.status !== 200) return { status: extra.status, body: extra.body ?? {}, ...delay };
		if (written.has(body.commitId)) return { ...written.get(body.commitId)!, ...delay };
		const id = `batch-${String(++rec.writes).padStart(4, "0")}`;
		const changes = body.changes.map((c, i) => ({ noteId: `${String(rec.writes).repeat(6)}${String(i).padStart(6, "0")}`, revision: 1, action: c.op, title: c.op === "save" ? c.title : "", created: c.op === "save" && !c.id }));
		const done: Answer = { body: { batch: batch({ id, sessions: body.sessions, changes }), index: "", indexBytes: 0, indexLines: 0 } };
		written.set(body.commitId, done); return { ...done, ...delay };
	});
	return rec;
}

describe("a commit without a definite answer", () => {
	it("keeps its changes staged, says the outcome is unknown, and a retry with the same commitId is written once", async () => {
		timing.httpTimeoutMs = 200;
		const server = idempotentCommits((n) => n === 1 ? { delayMs: 600 } : {});
		const child = await dream(env); await child.save();
		const first = await child.commit(["s-past-1"], { summary: "the upload fix" });
		expect(first).toMatchObject({ isError: true, details: { unknown: true } });
		expectHas(first.text, [/^could not reach the pika server at .*: no answer within 0\.2 s\./, "The outcome of this commit (1 change and 1 session) is unknown: the server may or may not have written it. Its 1 change is still staged, as sent.", "Call dream_commit again to retry it: that is safe"], ["Nothing was written"]);
		expect(currentDream()).toMatchObject({ staged: [{ op: "save", ...SAVE }], discarded: 0 });
		await env.cmd("status"); expect(env.lastMsg).toContain("1 change staged (1 from a commit whose outcome is unknown)");
		await sleep(600); timing.httpTimeoutMs = 15_000;
		expect(await child.commit()).toMatchObject({ isError: false, text: expect.stringMatching(/^Committed batch batch-0001: 1 note changed, 1 session consolidated\./) });
		expect([env.commits().length, bodyOf(env.commits()[0]!).commitId, env.commits()[1]!.body, server.writes, currentDream()!.pending])
			.toEqual([2, expect.stringMatching(UUID), env.commits()[0]!.body, 1, undefined]);
		expect(env.commits()[0]!.body).toMatchObject({ summary: "the upload fix", sessions: ["s-past-1"], changes: [{ op: "save", ...SAVE }] });
		expect(currentDream()).toMatchObject({ staged: [], discarded: 0, failedCommits: 0 });
		expect([await env.finish(child), env.lastMsg]).toEqual([["completed"], "pika memory: the dream finished: 1 batch committed, 1 note changed."]);
	});
	it.each([500, 502, 504])("treats HTTP %i as an unknown outcome", async (status) => {
		idempotentCommits((n) => n === 1 ? { status, body: { error: "upstream" } } : {});
		const child = await dream(env); await child.save();
		expect((await child.commit([])).text).toMatch(new RegExp(`^unexpected HTTP ${status} \\(upstream\\) from the pika server at .*\\. The outcome of this commit \\(1 change\\) is unknown`));
		expect([currentDream()!.staged.length, currentDream()!.discarded]).toEqual([1, 0]);
	});
	it("is resent as it was before the changes staged after it, which get their own commitId", async () => {
		const server = idempotentCommits((n) => n === 1 ? { status: 502, body: {} } : {});
		const child = await dream(env); await child.save();
		expect((await child.commit(["s-past-1"], { summary: "first" })).details).toMatchObject({ unknown: true });
		expect((await child.save(OTHER)).text).toMatch(/^Staged change 2 \(new note\)/);
		expect(await child.commit(["s-past-1"], { summary: "second" })).toMatchObject({ isError: false, text: expect.stringMatching(/^Committed batch batch-0001: 1 note changed, 1 session consolidated\.[\s\S]*\n\nCommitted batch batch-0002: 1 note changed\./) });
		expect([env.commits().length, env.commits()[1]!.body, server.writes, currentDream()!.batches.map((b) => b.id)]).toEqual([3, env.commits()[0]!.body, 2, ["batch-0001", "batch-0002"]]);
		const last = bodyOf(env.commits()[2]!);
		expect(last.commitId).toMatch(UUID); expect(last.commitId).not.toBe(bodyOf(env.commits()[0]!).commitId);
		expect(last).toMatchObject({ summary: "second", sessions: [], changes: [{ op: "save", ...SAVE, ...OTHER }] });
		expect(currentDream()).toMatchObject({ staged: [], discarded: 0 });
	});
	it("a definite refusal of the resent commit discards only its own changes", async () => {
		idempotentCommits((n) => n === 1 ? { status: 503 } : n === 2 ? { status: 400, body: { error: "bad_request", message: "a save needs 1 to 20 sources" } } : {});
		const child = await dream(env); await child.save(); await child.commit([]); await child.save(OTHER);
		expect((await child.commit([])).text).toContain("Nothing was written, and the 1 staged change was discarded. 1 other staged change is still staged.");
		expect(currentDream()).toMatchObject({ staged: [{ op: "save", ...SAVE, ...OTHER }], discarded: 1, pending: undefined });
	});
	it("still unknown when the dream ends, it is reported as unknown, never as discarded", async () => {
		idempotentCommits(() => ({ status: 504 }));
		const child = await dream(env); await child.save(); await child.save(OTHER); await child.commit();
		await env.cmd("stop"); await env.released();
		expect(currentDream()).toMatchObject({ outcome: "aborted", discarded: 0, uncertain: 2 });
		expect(env.lastMsg).toBe("pika memory: the dream stopped, stopped with /memory stop: 0 batches committed, 0 notes changed; the outcome of a commit of 2 changes is unknown, so the server may have written it.");
		await env.cmd("status"); expect(env.lastMsg).toContain("0 batches committed, 0 notes changed, and the outcome of a commit of 2 changes is unknown.");
	});
});

describe("sessions and concurrent commits", () => {
	it("dream_commit refuses a session the lease does not list, sends nothing, and keeps the staged changes", async () => {
		const child = await dream(env); await child.save();
		await expectErr(child.commit(["s-past-1", "s-elsewhere"]), "s-elsewhere is not one of this dream's sessions (s-past-1). Nothing was sent, and the 1 staged change is still staged: name only sessions the task message lists, and commit again.");
		expect([env.commits(), currentDream()!.staged, currentDream()!.discarded, currentDream()!.failedCommits]).toEqual([[], [{ op: "save", ...SAVE }], 0, 0]);
		expect((await child.commit(["s-past-1", "s-past-1"])).isError).toBe(false);
		expect(env.commits()[0]!.body).toMatchObject({ sessions: ["s-past-1"] });
	});
	it("dream_commit runs alone", async () => { expect((await dream(env)).tool("dream_commit").executionMode).toBe("sequential"); });
	it("changes staged while a commit runs survive its refusal, and its answer says so", async () => {
		env.serve({ commit: { status: 400, delayMs: 300, body: { error: "bad_request", message: "nope" } } });
		const child = await dream(env); await child.save(); const committing = child.commit([]);
		await until(() => env.commits().length === 1, "the commit request");
		expect([(await child.save(OTHER)).isError, (await committing).text]).toEqual([false, "the pika server refused the commit (HTTP 400 bad_request): nope. Nothing was written, and the 1 staged change was discarded. 1 other staged change is still staged."]);
		expect(currentDream()).toMatchObject({ staged: [{ op: "save", ...SAVE, ...OTHER }], discarded: 1 });
	});
	it("an answer with dream_commit runs its tool calls one by one in a real child", async () => {
		const stagedAtCommit: number[] = [];
		const route = env.pika.routes.get(`POST memory/dream/${LEASE_ID}/commit`)!;
		env.pika.routes.set(`POST memory/dream/${LEASE_ID}/commit`, (req) => { stagedAtCommit.push(currentDream()!.staged.length); return { ...(typeof route === "function" ? route(req) : route), delayMs: 100 }; });
		expect([await env.realDream([
			fauxAssistantMessage([fauxToolCall("dream_save", SAVE)], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("dream_commit", { sessions: ["s-past-1"] }), fauxToolCall("dream_save", { ...SAVE, ...OTHER })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("dream_commit", { sessions: [] })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Saved two notes."),
		]), stagedAtCommit]).toEqual([["completed"], [0, 0]]);
		expect(env.commits().map((r) => bodyOf(r).changes)).toEqual([[{ op: "save", ...SAVE }], [{ op: "save", ...SAVE, ...OTHER }]]);
	});
	it("a commit in flight when the dream is stopped is not aborted and releases after its answer", async () => {
		env.serve({ commit: { delayMs: 400, body: { batch: batch(), index: "", indexBytes: 0, indexLines: 0 } } });
		let batchesAtRelease: number | undefined;
		const release = env.pika.routes.get(`POST memory/dream/${LEASE_ID}/release`)!;
		env.pika.routes.set(`POST memory/dream/${LEASE_ID}/release`, (req) => { batchesAtRelease = currentDream()?.batches.length; return typeof release === "function" ? release(req) : release; });
		const child = await dream(env); await child.save();
		const signal = new AbortController();
		const pending = child.tool("dream_commit").execute("call-1", { sessions: ["s-past-1"] }, signal.signal, undefined, undefined as never);
		await until(() => env.commits().length === 1, "the commit request");
		await emitInput(env.h); signal.abort();
		expect(currentDream()).toMatchObject({ ended: true, outcome: undefined });
		await env.cmd("status"); expect(env.lastMsg).toContain("Dream of my-project (manual) stopping, the user sent a message: waiting for its commit's answer.");
		expect(((await pending).content[0] as { text: string }).text).toMatch(/^Committed batch batch-0001/);
		expect([await env.released(), batchesAtRelease, env.lastMsg]).toEqual([["aborted"], 1, "pika memory: the dream stopped, the user sent a message: 1 batch committed, 1 note changed."]);
		expect(currentDream()).toMatchObject({ outcome: "aborted", discarded: 0, reason: "the user sent a message" });
	});
});
