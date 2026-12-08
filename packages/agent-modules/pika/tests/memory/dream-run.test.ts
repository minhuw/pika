import { describe, expect, it, vi } from "vitest";
import { dreamRuntime } from "../../memory/dream/index.ts";
import { advance, batch, currentDream, dream, dreamLimits, expectErr, expectHas, fakeTimers, LEASE_ID, MINUTE, note, SAVE, settle, until, useDreamEnv, UUID, WRAP_UP } from "./support/dream.ts";

const env = useDreamEnv({ session: true, spawner: true });

describe("staging and committing", () => {
	it("dream_save and dream_forget only stage; dream_commit sends them once with the sessions it names", async () => {
		const child = await dream(env);
		expect(await child.save({ reason: "seen twice" })).toMatchObject({ isError: false, text: expect.stringMatching(/^Staged change 1 \(new note\) in the project scope: Pitfall — run npm ci first, with 1 source\. 1 change staged\. Nothing is written until dream_commit/) });
		expect((await child.forget("[cccccccccccc]", 2, { reason: "obsolete" })).text).toMatch(/^Staged change 2 \(forget note cccccccccccc at revision 2\)\. 2 changes staged\./);
		expect((await child.save({ id: "dddddddddddd", expectedRevision: 3, scope: "user", category: "feedback" })).text).toContain("Staged change 3 (update of note dddddddddddd at revision 3) in the user scope");
		expect([env.commits(), currentDream()!.staged.length]).toEqual([[], 3]);
		const committed = await child.commit(["s-past-1"], { summary: "pitfalls from the upload fix" });
		expect(committed.isError).toBe(false);
		expectHas(committed.text, ["Committed batch batch-0001: 1 note changed, 1 session consolidated.", "- created [aaaaaaaaaaaa] Pitfall (revision 1)"]);
		expect(env.commits()).toHaveLength(1);
		expect(env.commits()[0]!.body).toEqual({
			commitId: expect.stringMatching(UUID), dreamSessionId: "dream-child-1", summary: "pitfalls from the upload fix", sessions: ["s-past-1"],
			changes: [{ op: "save", ...SAVE, reason: "seen twice" }, { op: "forget", id: "cccccccccccc", expectedRevision: 2, reason: "obsolete" }, { op: "save", ...SAVE, id: "dddddddddddd", expectedRevision: 3, scope: "user", category: "feedback" }],
		});
		expect(currentDream()!.staged).toEqual([]);
		expect((await child.commit()).isError).toBe(false);
		expect(env.commits()[1]!.body).toEqual({ commitId: expect.stringMatching(UUID), dreamSessionId: "dream-child-1", sessions: ["s-past-1"], changes: [] });
		expect((env.commits()[1]!.body as { commitId: string }).commitId).not.toBe((env.commits()[0]!.body as { commitId: string }).commitId);
		await expectErr(child.commit([]), "nothing to commit: no change is staged and no session is named.");
		expect([env.commits().length, await env.finish(child), env.lastMsg]).toEqual([2, ["completed"], "pika memory: the dream finished: 2 batches committed, 2 notes changed."]);
	});
	it("dream_save forwards optional tier (e.g. archival) into staged changes and dream_commit payload", async () => {
		const child = await dream(env);
		expect(await child.save({ tier: "archival", reason: "cold reference" })).toMatchObject({ isError: false, text: expect.stringMatching(/^Staged change 1 \(new note \[archival\]\) in the project scope: Pitfall — run npm ci first, with 1 source\./) });
		expect(await child.save({ id: "dddddddddddd", expectedRevision: 3, tier: "archival" })).toMatchObject({ isError: false, text: expect.stringContaining("Staged change 2 (update of note dddddddddddd at revision 3 [archival]) in the project scope") });
		const expected = [{ op: "save", ...SAVE, tier: "archival", reason: "cold reference" }, { op: "save", ...SAVE, id: "dddddddddddd", expectedRevision: 3, tier: "archival" }];
		expect(currentDream()!.staged).toEqual(expected);
		expect((await child.commit()).isError).toBe(false);
		expect(env.commits()[0]!.body).toMatchObject({ changes: expected });
		await env.finish(child);
	});
	it("rejects dream_save tier: archival before staging and omits archival kickoff guidance on a v25 server without tiers: true", async () => {
		const child = await dream(env, { memory: { body: { scopes: [], notes: [], index: "" } } });
		expect(child.prompts[0]).not.toContain("archival");
		const msg = 'This pika server does not support tier "archival". Keep the note pinned or forget it instead.';
		expect(await expectErr(child.save({ tier: "archival" }), msg)).toMatchObject({ details: { staged: 0, error: msg } });
		expect(currentDream()!.staged).toEqual([]);
		expect([(await child.save()).isError, currentDream()!.staged.length]).toEqual([false, 1]);
	});
	it("a revision conflict returns the conflicting note to the model and discards the staged changes", async () => {
		const stored = note({ id: "cccccccccccc", revision: 5, title: "Stored title", body: "Stored body" });
		env.serve({ commit: { status: 409, body: { error: "revision_conflict", note: stored, change: 1 } } });
		const child = await dream(env);
		await child.save(); await child.forget("cccccccccccc", 2);
		const res = await child.commit();
		expect(res).toMatchObject({ isError: true, details: { discarded: 2, note: stored } });
		expectHas(res.text, ["revision_conflict: change 2 (forget of note cccccccccccc at expected revision 2) no longer matches its note.", "Note cccccccccccc is at revision 5; its current state:", "## [cccccccccccc] Stored title", "Stored body", "Nothing was written, and the 2 staged changes were discarded."]);
		expect(currentDream()).toMatchObject({ staged: [], ended: false });
	});
	it.each([
		["a full index", { status: 422, body: { error: "memory_full", indexBytes: 9000, indexLines: 210, limitBytes: 8192, limitLines: 200 } }, /^memory_full: .* 9000 bytes and 210 lines/],
		["a full user scope", { status: 422, body: { error: "memory_full", budget: "per_scope", indexBytes: 9000, indexLines: 210, limitBytes: 8192, limitLines: 200, project: null } }, /^memory_full: with this note the user scope's memory index alone would be 9000 bytes and 210 lines, over its independent limit of 8192 bytes and 200 lines\. Do not downgrade a user-wide rule into the project scope/],
		["a bad request", { status: 400, body: { error: "bad_request", message: "a save needs 1 to 20 sources" } }, /^the pika server refused the commit \(HTTP 400 bad_request\): a save needs 1 to 20 sources\./],
	])("a commit failing with %s discards the staged changes", async (_name, answer, text) => {
		env.serve({ commit: answer });
		const child = await dream(env); await child.save();
		expectHas((await expectErr(child.commit([]), text)).text, ["Nothing was written, and the 1 staged change was discarded."]);
		expect(currentDream()!.staged).toEqual([]);
	});
	it("a commit answered lease_lost ends the dream as aborted", async () => {
		env.serve({ commit: { status: 409, body: { error: "lease_lost" } } });
		const child = await dream(env); await child.save();
		expect((await child.commit()).text).toMatch(/^lease_lost: this dream no longer holds its lease/);
		expect(currentDream()).toMatchObject({ ended: true, outcome: "aborted", reason: "lost its lease" });
		expect([await env.released(), (await child.save()).text]).toEqual([["aborted"], "the dream has ended (lost its lease); nothing more can be staged."]);
	});
	it("refuses saves without sources and more than 50 staged changes", async () => {
		const child = await dream(env);
		await expectErr(child.save({ sources: [] }), "dream_save needs 1 to 20 sources.");
		for (let i = 0; i < 50; i++) expect((await child.forget(`n${i}`)).isError).toBe(false);
		expect((await child.save()).text).toBe("50 changes are staged already, the most one commit takes; call dream_commit first.");
	});
	it("changes still staged when the dream ends are discarded, never committed", async () => {
		const child = await dream(env); await child.save(); await child.forget("cccccccccccc");
		expect([await env.finish(child), env.commits(), env.lastMsg]).toEqual([["completed"], [], "pika memory: the dream finished: 0 batches committed, 0 notes changed; discarded 2 uncommitted changes."]);
		expect(currentDream()).toMatchObject({ staged: [], discarded: 2 });
	});
});

describe("outcomes", () => {
	it("releases as failed when the model fails", async () => {
		const child = await dream(env);
		expect([await env.finish(child, { stopReason: "error", errorMessage: "overloaded" }), env.lastNote, env.ui.status(), child.shutdowns])
			.toEqual([["failed"], { message: "pika memory: the dream failed, its model failed: overloaded: 0 batches committed, 0 notes changed.", type: "warning" }, undefined, 1]);
	});
	it("releases as failed when its session cannot start", async () => {
		dreamRuntime.spawn = async () => { throw new Error("no such model"); };
		await env.cmd("dream");
		expect([await env.released(), env.ui.status()]).toEqual([["failed"], undefined]);
		expect(currentDream()).toMatchObject({ outcome: "failed", reason: "could not start its session: no such model" });
	});
	it("a dream stopped while its session starts never prompts it", async () => {
		let resolve!: () => void; const gate = new Promise<void>((done) => { resolve = done; });
		const spawn = dreamRuntime.spawn; dreamRuntime.spawn = async (o) => { await gate; return spawn(o); };
		await env.cmd("dream"); await env.cmd("stop"); resolve();
		await until(() => env.spawner.children[0]?.shutdowns === 1, "the child's shutdown");
		expect([env.spawner.children[0]!.prompts, await env.released()]).toEqual([[], ["aborted"]]);
	});
});

describe("caps and the lease", () => {
	it("renews the lease every 5 minutes, steers a wrap-up at 7, and stops at 10 minutes, released as failed with nothing committed", async () => {
		fakeTimers(); const child = await dream(env);
		await advance(5 * MINUTE - 1_000); expect(env.renewals()).toEqual([]);
		await vi.advanceTimersByTimeAsync(1_000); await until(() => env.renewals().length === 1, "the first renewal");
		expect([env.renewals()[0]!.body, child.steers]).toEqual([{}, []]);
		await vi.advanceTimersByTimeAsync(2 * MINUTE); expect(child.steers).toEqual([WRAP_UP]);
		await advance(3 * MINUTE - 1_000); expect([currentDream()!.ended, currentDream()!.lease.expiresAt]).toEqual([false, "2026-11-08T10:20:00Z"]);
		await vi.advanceTimersByTimeAsync(1_000);
		expect([await env.released(), env.ui.status()]).toEqual([["failed"], undefined]);
		expect(currentDream()).toMatchObject({ outcome: "failed", reason: "reached its 10-minute limit" });
		const count = env.renewals().length; await advance(30 * MINUTE); expect(env.renewals()).toHaveLength(count);
	});
	it("aborts when a renewal answers lease_lost, and keeps going after other failures", async () => {
		fakeTimers(); env.serve({ renew: { status: 500, body: { error: "internal" } } }); dreamLimits.maxMs = 60 * MINUTE;
		const child = await dream(env);
		await vi.advanceTimersByTimeAsync(5 * MINUTE); await until(() => env.renewals().length === 1, "the first renewal"); await settle();
		expect(currentDream()!.ended).toBe(false);
		env.pika.routes.set(`POST memory/dream/${LEASE_ID}/renew`, { status: 409, body: { error: "lease_lost" } });
		await vi.advanceTimersByTimeAsync(5 * MINUTE); await env.released();
		expect(currentDream()).toMatchObject({ outcome: "aborted", reason: "lost its lease" });
		expect(child.aborts).toBeGreaterThan(0);
	});
	it("steers the child to wrap up at 40 turns and aborts it at 43, released as failed with nothing committed", async () => {
		const child = await dream(env);
		for (let i = 0; i < 39; i++) child.turn();
		expect(child.steers).toEqual([]); child.turn();
		expect([child.steers, WRAP_UP.includes("dream_commit")]).toEqual([[WRAP_UP], true]);
		child.turn(); child.turn(); expect([currentDream()!.ended, child.steers.length]).toEqual([false, 1]);
		child.turn();
		expect(currentDream()).toMatchObject({ ended: true, outcome: "failed", reason: "reached its 43-turn limit", turns: 43 });
		expect([await env.released(), child.aborts > 0]).toEqual([["failed"], true]);
	});
	it("aborts past 300,000 budget tokens, released as failed when nothing was committed", async () => {
		const child = await dream(env);
		child.use({ input: 200_000 }); child.use({ output: 50_000, cacheWrite: 40_000, cacheRead: 100_000 });
		expect(currentDream()).toMatchObject({ ended: false, tokens: 300_000 });
		child.use({ output: 1 });
		expect(currentDream()).toMatchObject({ ended: true, outcome: "failed", reason: "used more than 300000 budget tokens", tokens: 300_001 });
		expect(await env.released()).toEqual(["failed"]);
	});
});

it("only one dream runs per process", async () => {
	await dream(env); await env.cmd("dream");
	expect([env.lastMsg, env.leases().length, batch().id]).toEqual(["pika memory: no dream: a dream is already running in this pi process; /memory stop stops it.", 1, "batch-0001"]);
});
