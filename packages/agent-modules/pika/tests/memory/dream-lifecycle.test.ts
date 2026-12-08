import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { FakePika, TOKEN } from "../support/pika-server.ts";
import { advance, batch, currentDream, dream, fakeSpawner, fakeTimers, fauxAssistantMessage, lease, LEASE_ID, MINUTE, serveDreams, setCredentials, settle, until, useDreamEnv } from "./support/dream.ts";

const env = useDreamEnv();

describe("cancelling while a lease is requested", () => {
	it.each([
		["/memory stop", async (h: Awaited<ReturnType<typeof env.start>>) => { await env.cmd("stop", h); expect(env.lastMsg).toBe("pika memory: the dream being requested will not start."); }, "pika memory: no dream: stopped with /memory stop."],
		["logging out", () => { setCredentials(undefined); }, "pika memory: no dream: pika logged out."],
	])("%s starts no dream and releases the granted lease as aborted", async (_label, cancel, afterMsg) => {
		const spawner = fakeSpawner(); const h = await env.start();
		env.pika.routes.set("POST memory/dream/lease", { delayMs: 350, body: { lease: lease({ mode: "manual" }), sessions: [] } });
		const cmd = env.cmd("dream", h);
		await env.waitLease(); await cancel(h); await cmd;
		expect([env.lastMsg, await env.released()]).toEqual([afterMsg, ["aborted"]]);
		await settle(); expect([spawner.children, currentDream()]).toEqual([[], undefined]);
	});
});

describe("pika's credentials", () => {
	it.each([
		["logging out", () => { setCredentials(undefined); return undefined; }, "pika logged out", "pika memory: the dream stopped, pika logged out: 0 batches committed, 0 notes changed."],
		["login to another server", async () => { const other = env.addServer(await new FakePika().start()); serveDreams(other); setCredentials(other.url, { token: "pika_other_token" }); return other; }, "pika's server or token changed", undefined],
	])("%s stops the dream as aborted, and its release reaches the server that granted it", async (_label, act, reason, noteMsg) => {
		const child = await dream(await env.start());
		const other = await act();
		expect(currentDream()).toMatchObject({ ended: true, outcome: "aborted", reason });
		expect([await env.released(), env.pika.requestsTo(`memory/dream/${LEASE_ID}/release`)[0]!.authorization, child.aborts > 0]).toEqual([["aborted"], `Bearer ${TOKEN}`, true]);
		if (noteMsg) expect(env.lastMsg).toBe(noteMsg);
		if (other) { await settle(); expect(other.requests).toEqual([]); }
	});
	it("a commit in flight when pika logs out still lands on the server that granted the lease and is recorded", async () => {
		env.serve({ commit: { delayMs: 300, body: { batch: batch(), index: "", indexBytes: 0, indexLines: 0 } } });
		const child = await dream(await env.start()); await child.save();
		const committing = child.commit();
		await until(() => env.commits().length === 1, "the commit request");
		setCredentials(undefined);
		expect((await committing).text).toMatch(/^Committed batch batch-0001/);
		await env.released();
		expect(currentDream()).toMatchObject({ outcome: "aborted", reason: "pika logged out", discarded: 0 });
		expect(currentDream()!.batches).toHaveLength(1);
	});
});

describe("the next dream, in-memory sessions, and ! commands", () => {
	it("asked for right after one stopped, waits for that one's release instead of finding its lease busy", async () => {
		let held = false;
		env.pika.routes.set("POST memory/dream/lease", (req) => held ? { status: 409, body: { error: "dream_busy", expiresAt: "2026-11-08T10:15:00Z" } } : (held = true, { body: { lease: lease({ mode: (req.body as { mode: "auto" | "manual" }).mode }), sessions: [] } }));
		env.pika.routes.set(`POST memory/dream/${LEASE_ID}/release`, () => { setTimeout(() => { held = false; }, 290); return { delayMs: 300, body: {} }; });
		const spawner = fakeSpawner(); const h = await env.start();
		await dream(h, { spawner }); await env.cmd("stop", h); await env.cmd("dream", h);
		expect(env.lastMsg).toBe("pika memory: dreaming over 0 sessions of my-project on memory-test/test.");
		await until(() => spawner.children[1]?.prompts.length === 1, "the second kickoff");
		expect(env.leases()).toHaveLength(2);
	});
	it("in-memory sessions never dream by themselves, and a manual dream keeps its child in memory too", async () => {
		const h = await env.start({ sessionManager: SessionManager.inMemory(env.workspace.cwd) });
		fakeTimers(); await h.run("one"); await advance(60 * MINUTE);
		expect(env.leases()).toEqual([]); vi.useRealTimers();
		expect([await env.realDream([fauxAssistantMessage("Nothing to keep.")], h), currentDream()!.child!.sessionFile, existsSync(join(env.workspace.cwd, ".pi"))]).toEqual([["completed"], undefined, false]);
	});
	it("the idle wait starts over after a ! command", async () => {
		fakeSpawner(); const h = await env.start();
		fakeTimers(); await h.run("one"); await vi.advanceTimersByTimeAsync(15 * MINUTE);
		await h.session.extensionRunner.emitUserBash({ type: "user_bash", command: "git status", excludeFromContext: false, cwd: env.workspace.cwd });
		await advance(10 * MINUTE); expect(env.leases()).toEqual([]);
		await vi.advanceTimersByTimeAsync(10 * MINUTE); await env.waitLease();
	});
});
