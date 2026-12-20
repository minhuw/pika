import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { advance, currentDream, dream, dreamLimits, dreamSessionDir, emitInput, expectErr, expectHas, fakeSpawner, fakeTimers, fauxAssistantMessage, lease, lsCall, MINUTE, recordTurn, type SeenTurn, settle, until, useDreamEnv, WRAP_UP } from "./support/dream.ts";

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const env = useDreamEnv();

describe("one dream per process and preemption", () => {
	it("two idle top-level sessions in one process request one lease and start one dream", async () => {
		const spawner = fakeSpawner();
		const [a, b] = [await env.start(), await env.start()];
		fakeTimers(); await a.run("one"); await b.run("one");
		await vi.advanceTimersByTimeAsync(20 * MINUTE);
		await until(() => spawner.children[0]?.prompts.length === 1, "the dream's kickoff");
		await settle();
		expect([env.leases().length, spawner.children.length]).toEqual([1, 1]);
	});
	it("input in another session or from an extension does not preempt; input in parent does", async () => {
		const [parent, other] = [await env.start(), await env.start()];
		await dream(parent);
		await emitInput(other); await emitInput(parent, "from an extension", "extension"); await settle();
		expect([currentDream()!.ended, env.releases()]).toEqual([false, []]);
		await emitInput(parent);
		expect(currentDream()).toMatchObject({ ended: true, outcome: "aborted" });
		expect(await env.released()).toEqual(["aborted"]);
	});
	it("input while the lease request is in flight starts no dream and releases the granted lease as aborted", async () => {
		const spawner = fakeSpawner(); const h = await env.start();
		env.pika.routes.set("POST memory/dream/lease", { delayMs: 400, body: { lease: lease({ mode: "manual" }), sessions: [] } });
		const cmd = env.cmd("dream", h);
		await env.waitLease(); await emitInput(h); await cmd;
		expect(await env.released()).toEqual(["aborted"]); await settle();
		expect([spawner.children, env.ui.status()]).toEqual([[], undefined]);
	});
	it("input discards the staged changes without committing them", async () => {
		const h = await env.start(); const child = await dream(h);
		await child.save(); await child.forget("cccccccccccc"); await emitInput(h);
		expect(await env.released()).toEqual(["aborted"]); await settle();
		expect(currentDream()).toMatchObject({ outcome: "aborted", staged: [], discarded: 2 });
		expect(env.commits()).toEqual([]);
	});
});

describe("the idle trigger ends quietly", () => {
	it.each([
		["dream_busy", async () => env.serve({ lease: { status: 409, body: { error: "dream_busy", details: { expiresAt: "2026-11-08T10:15:00Z" } } } }), true],
		["a server error", async () => env.serve({ lease: { status: 500, body: { error: "internal" } } }), true],
		["unreachable server", async () => { await env.pika.stop(); }, false],
	])("on %s", async (_name, setup, checkRetry) => {
		const spawner = fakeSpawner(); const h = await env.start();
		await setup(); fakeTimers(); await h.run("one"); await vi.advanceTimersByTimeAsync(20 * MINUTE);
		if (checkRetry) { await env.waitLease(); await advance(120 * MINUTE); } else await settle(undefined, 500);
		expect([spawner.children, env.ui.notes, env.ui.status()]).toEqual([[], [], undefined]);
		if (checkRetry) { expect(env.leases()).toHaveLength(1); await h.run("two"); await vi.advanceTimersByTimeAsync(20 * MINUTE); await env.waitLease(2); }
	});
});

describe("source and body limits", () => {
	it("dream_save and dream_forget refuse more than 20 sources and stage nothing", async () => {
		const child = await dream(await env.start());
		const many = Array.from({ length: 21 }, (_, seq) => ({ sessionId: "s-past-1", seq }));
		expect([(await child.save({ sources: many })).isError, (await child.forget("cccccccccccc", 1, { sources: many })).isError, currentDream()!.staged]).toEqual([true, true, []]);
		expect([(await child.save({ sources: many.slice(0, 20) })).isError, currentDream()!.staged.length]).toEqual([false, 1]);
	});
	it("dream_save refuses a body over 600 characters and stages nothing", async () => {
		const child = await dream(await env.start());
		expect(await expectErr(child.save({ body: "x".repeat(601) }), /^body_too_long: the body is 601 characters, over the limit of 600\. Nothing was staged\./)).toMatchObject({ details: { staged: 0 } });
		expect(currentDream()!.staged).toEqual([]);
		expect([(await child.save({ body: "x".repeat(600) })).isError, currentDream()!.staged.length]).toEqual([false, 1]);
	});
});

describe("a real dream child", () => {
	it("is steered to wrap up at the wrap-up turn and aborted at the abort turn, released as failed with nothing committed", async () => {
		dreamLimits.wrapUpTurns = 2; dreamLimits.abortTurns = 5;
		const h = await env.start(); const seen: SeenTurn[] = [];
		expect(await env.realDream([...Array.from({ length: 6 }, () => recordTurn(seen, lsCall)), recordTurn(seen, () => fauxAssistantMessage("done"))], h)).toEqual(["failed"]);
		expect(currentDream()).toMatchObject({ outcome: "failed", reason: "reached its 5-turn limit", turns: 5 });
		const steeredAt = seen.findIndex((r) => r.userTexts.some((t) => t.includes(WRAP_UP)));
		expect([steeredAt >= 2, steeredAt < 5, seen.length <= 6]).toEqual([true, true, true]);
	});
	it("counts input, output, and cache writes in full and cache reads at a tenth from the child's answers", async () => {
		const h = await env.start(); const seen: SeenTurn[] = [];
		expect(await env.realDream([recordTurn(seen, lsCall), recordTurn(seen, lsCall), recordTurn(seen, () => fauxAssistantMessage("Nothing to keep."))], h)).toEqual(["completed"]);
		const dir = dreamSessionDir(env.workspace.cwd);
		const file = readdirSync(dir, { recursive: true }).map(String).find((n) => n.endsWith(".jsonl"))!;
		const usages = readFileSync(join(dir, file), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; message?: { role: string; usage?: Record<string, number> } })
			.flatMap((e) => e.type === "message" && e.message?.role === "assistant" && e.message.usage ? [e.message.usage] : []);
		const total = usages.reduce((s, u) => s + (u.input ?? 0) + (u.output ?? 0) + (u.cacheWrite ?? 0) + Math.ceil((u.cacheRead ?? 0) / 10), 0);
		expect([usages.length, usages.slice(1).every((u) => (u.cacheRead ?? 0) > 0), total > 0]).toEqual([3, true, true]);
		const sum = (k: string) => usages.reduce((a, u) => a + (u[k] ?? 0), 0);
		const last = usages.at(-1)!;
		expect(currentDream()).toMatchObject({ tokens: total, turns: 3, context: (last.input ?? 0) + (last.cacheRead ?? 0) + (last.cacheWrite ?? 0), usage: { input: sum("input"), output: sum("output"), cacheRead: sum("cacheRead"), cacheWrite: sum("cacheWrite") } });
	});
	it("is aborted once its tokens pass the cap", async () => {
		dreamLimits.maxTokens = 1;
		expect([await env.realDream([lsCall(), lsCall(), fauxAssistantMessage("done")], await env.start()), env.ui.status()]).toEqual([["failed"], undefined]);
		expect(currentDream()).toMatchObject({ outcome: "failed", reason: "used more than 1 budget tokens" });
	});
});

it("the pika README documents /memory, the memory settings, and dream behaviour", () => {
	expectHas(readFileSync(join(ROOT, "packages/agent-modules/pika/README.md"), "utf8"), [
		"/memory dream", "/memory stop", "/memory status", "autoDream", "dreamIdleMinutes", "dreamModel",
		/lease/i, /40 turns/, /300,000 budget tokens/, /commitId/, /10 minutes/, /preempt/i, /web UI/, /revert|undo/i,
	]);
});
