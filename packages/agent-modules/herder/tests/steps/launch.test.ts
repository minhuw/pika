import { existsSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createIntegrator } from "../../src/integrate/integrate.ts";
import { sha256Hex } from "../../src/journal/keys.ts";
import { integrationRef, worktreePath } from "../../src/run/paths.ts";
import { type LaunchDeps, launchScript } from "../../src/steps/launch.ts";
import type { FakeRule } from "../support/fake-runner.ts";
import { events } from "../support/helpers.ts";
import { deferred, fakeIntegrator, type Harness, TEST_LIMITS, until, withRun } from "./harness.ts";

const AB_RULES: FakeRule[] = [{ match: "write a.txt", files: { "a.txt": "a\n", "feature.txt": "f\n" } }, { match: "write b.txt", files: { "b.txt": "b\n" } }];
const SEQUENTIAL = `const a = await agent("write a.txt", { id: "a", task: "T1", gate: "has-feature" }); if (a.status !== "ok") return { failed: a.status };
const first = await integrate(a, { message: "add a", task: "T1" }), b = await agent("write b.txt", { id: "b", task: "T2" }), second = await integrate(b, { message: "add b", task: "T2" });
return { a: a.status, b: b.status, head: second.head };`;
const slowIntegrator = (h: Harness) => createIntegrator({ runId: h.store.runId, store: h.store, vcs: h.vcs, checks: [{ id: "slow", command: "sleep 20", timeoutMs: 60_000, integrate: true }] });
const runL = (h: Harness, source: string, req: { args?: unknown; resume?: number } = {}, deps?: Partial<LaunchDeps>) => launchScript(h.launchDeps(deps), { source, ...req });

describe("launchScript", () => {
	it("runs, integrates on logical head, journals, and reuses every step on resume", () => withRun(async (h) => {
		h.runner.add(...AB_RULES);
		const integrator = fakeIntegrator(h.store, h.vcs), handle = runL(h, SEQUENTIAL, { args: { n: 1 } }, { integrator });
		expect(handle.launch).toBe(1);
		const first = await handle.done, head = h.vcs.readRef(integrationRef(h.store.runId))!;
		expect(first).toMatchObject({ launch: 1, status: "completed", reused: 0, changed: 0, new: 2, value: { a: "ok", b: "ok", head } });
		expect(h.fixture.git("ls-tree", "--name-only", head).split("\n").sort()).toEqual(["README.md", "a.txt", "b.txt", "feature.txt"]);
		const starts = events(h.store, "step.started");
		expect([starts.map((e) => e.base), JSON.parse(h.store.outputs.read(first.resultRef!))]).toEqual([[h.head, h.vcs.parentsOf(head)[0]], first.value]);
		expect(starts[0]).toMatchObject({ launch: 1, task: "T1" });
		expect(events(h.store, "script.launched")[0]).toMatchObject({ launch: 1, head: h.head, args: { n: 1 }, scriptSha256: sha256Hex(SEQUENTIAL) });
		expect(events(h.store, "script.settled")).toMatchObject([{ launch: 1, status: "completed", new: 2 }]);

		const second = await runL(h, SEQUENTIAL, { resume: 1 }, { integrator, store: h.reopen() }).done;
		expect(second).toMatchObject({ launch: 2, status: "completed", reused: 2, changed: 0, new: 0, value: first.value });
		expect([h.runner.calls.length, integrator.calls]).toEqual([2, ["add a", "add b"]]);
		expect(events(h.store, "script.launched").find((e) => e.launch === 2)).toMatchObject({ head: h.head, resumes: 1 });
		h.assertClean();
	}));

	it("handles pipeline resume, changed dependents, and runtime failure vs gate_failed reuse", async () => {
		await withRun(async (h) => {
			h.runner.add({ match: /^write/, delayMs: 50, files: (r) => ({ [`${r.prompt.slice(6, 7)}.txt`]: "x\n" }) });
			const source = `return (await pipeline(["a", "b", "c"], (x) => agent("write " + x, { id: x }), (s, x) => integrate(s, { message: "add " + x }))).map((r) => r.status);`;
			const integrator = fakeIntegrator(h.store, h.vcs), limits = { ...TEST_LIMITS, concurrentAgents: 1 };
			const first = await runL(h, source, {}, { integrator, limits }).done;
			expect(first).toMatchObject({ status: "completed", new: 3, value: ["integrated", "integrated", "integrated"] });
			expect(await runL(h, source, { resume: 1 }, { integrator, limits, store: h.reopen() }).done).toMatchObject({ status: "completed", reused: 3, changed: 0, new: 0, value: first.value });
			expect([h.runner.calls.length, integrator.calls]).toEqual([3, ["add a", "add b", "add c"]]);
			h.assertClean();
		});
		await withRun(async (h) => {
			h.runner.add({ match: /^(explore|summarize)/, text: (r) => `[${r.prompt}]` });
			const source = `const [a, b] = await parallel([() => agent("explore A " + args.topic, { id: "a", role: "explorer" }), () => agent("explore B", { id: "b", role: "explorer" })]);
return [(await agent("summarize " + a.text, { id: "c", role: "explorer" })).text, (await agent("summarize " + b.text, { id: "d", role: "explorer" })).text];`;
			await runL(h, source, { args: { topic: "one" } }).done;
			expect(await runL(h, source, { args: { topic: "two" } }).done).toMatchObject({ status: "completed", reused: 2, changed: 2, new: 0, value: ["[summarize [explore A two]]", "[summarize [explore B]]"] });
			expect(h.runner.calls.map((c) => c.prompt).slice(4).sort()).toEqual(["explore A two", "summarize [explore A two]"]);
			h.assertClean();
		});
		await withRun(async (h) => {
			h.runner.add({ match: "flaky", fail: "transient" }, { match: "gated", files: { "x.txt": "x" } });
			const source = `const f = await agent("flaky", { id: "flaky" }), g = await agent("gated", { id: "gated", gate: "always-fails" }); return [f.status, f.error && f.error.class, g.status];`;
			const first = await runL(h, source).done;
			expect([first.value, h.runner.callsMatching("flaky").length]).toEqual([["failed", "transient", "gate_failed"], 3]);
			expect(await runL(h, source, { resume: 1 }).done).toMatchObject({ value: first.value, reused: 1, new: 1 });
			expect([h.runner.callsMatching("flaky").length, h.runner.callsMatching("gated").length]).toEqual([6, 1]);
			h.assertClean();
		});
	});

	it("journals parallel siblings as each settles and cleans up stopped/orphan agents and integrations", async () => {
		await withRun(async (h) => {
			const slow = deferred(); let fastFirst = false;
			h.runner.add({ match: "slow", waitFor: slow.promise, text: "slow" }, { match: "fast", text: "fast" });
			const outcome = await runL(h, `return await parallel([() => agent("slow", { role: "explorer" }), () => agent("fast", { role: "explorer" })]).then((rs) => rs.map((r) => r.text));`, {}, {
				onProgress() { const t = events(h.store, "step.completed").map((e) => e.text); if (t.length === 1 && t[0] === "fast") { fastFirst = true; slow.resolve(); } },
			}).done;
			expect([fastFirst, outcome.value]).toEqual([true, ["slow", "fast"]]); h.assertClean();
		});
		await withRun(async (h) => {
			h.runner.add({ match: "forever", hang: true });
			const handle = runL(h, `await parallel([() => agent("forever 1"), () => agent("forever 2")]); return "unreachable";`);
			await until(() => h.runner.calls.length === 2); handle.stop("user stop");
			const outcome = await handle.done;
			expect(outcome).toMatchObject({ status: "stopped", error: "user stop" });
			expect([outcome.value, h.types().at(-1)]).toEqual([undefined, "script.settled"]);
			expect(events(h.store, "step.failed")).toMatchObject([{ errorClass: "stopped", final: true }, { errorClass: "stopped", final: true }]);
			h.assertClean();
		});
		await withRun(async (h) => {
			h.runner.add({ match: "orphan", hang: true });
			expect(await runL(h, `agent("orphan"); await new Promise((done) => done()); return 1;`).done).toMatchObject({ status: "failed", error: expect.stringMatching(/never awaited/) });
			expect(h.types().slice(-2)).toEqual(["step.failed", "script.settled"]);
			expect(events(h.store, "step.failed")[0]).toMatchObject({ errorClass: "stopped", final: true });
			h.assertClean();
		});
		await withRun(async (h) => {
			h.runner.add({ match: "write a.txt", files: { "a.txt": "a\n" } });
			const started = Date.now();
			expect(await runL(h, `const a = await agent("write a.txt", { id: "a" }); integrate(a, { message: "add a" }); return 1;`, {}, { integrator: slowIntegrator(h) }).done).toMatchObject({ status: "failed", error: expect.stringMatching(/never awaited/) });
			expect(Date.now() - started).toBeLessThan(10_000);
			expect([h.vcs.readRef(integrationRef(h.store.runId)), h.types().includes("integrate.completed"), h.types().at(-1)]).toEqual([h.head, false, "script.settled"]);
			h.assertClean();
		});
		await withRun(async (h) => {
			h.runner.add({ match: "write a.txt", files: { "a.txt": "a\n" } });
			const handle = runL(h, `const a = await agent("write a.txt", { id: "a" }); return await integrate(a, { message: "add a" });`, {}, { integrator: slowIntegrator(h) });
			await until(() => existsSync(worktreePath(h.vcs.commonDir(), h.store.runId, "integration")));
			handle.stop("user stop");
			expect(await handle.done).toMatchObject({ status: "stopped", error: "user stop" });
			expect([h.vcs.readRef(integrationRef(h.store.runId)), h.types().includes("integrate.completed"), h.types().at(-1)]).toEqual([h.head, false, "script.settled"]);
			h.assertClean();
		});
	});

	it("handles invalid calls, plan.updated deduplication, leftover worktree cleanup, and launch guards", async () => {
		await withRun(async (h) => {
			writeFileSync(h.store.paths.plan, "- [ ] T1 (AC-1) do it\n");
			await runL(h, "return 1;").done; await runL(h, "return 2;").done;
			expect(events(h.store, "plan.updated")).toHaveLength(1);
			expect(events(h.store, "script.launched").find((e) => e.launch === 2)).toBeDefined();
			expect(await runL(h, `await agent("x", { role: "nobody" });`).done).toMatchObject({ status: "failed", error: expect.stringMatching(/unknown role/) });
			expect(events(h.store, "script.settled").at(-1)).toMatchObject({ status: "failed" });
			expect(() => runL(h, "return 1;", { resume: 7 })).toThrow(/no such launch/);
			const gate = deferred(); h.runner.add({ match: "wait", waitFor: gate.promise });
			const first = runL(h, `return (await agent("wait", { role: "explorer" })).status;`);
			expect(() => runL(h, "return 2;")).toThrow(/in progress/);
			gate.resolve();
			expect([(await first.done).value, (await runL(h, "return 3;").done).value]).toEqual(["ok", 3]);
		});
		await withRun(async (h) => {
			h.runner.add(...AB_RULES);
			const first = await runL(h, SEQUENTIAL).done, s = (n: string) => worktreePath(h.vcs.commonDir(), h.store.runId, n);
			for (const ev of events(h.store, "step.completed")) h.vcs.addWorktree(s(`step-${ev.key}`), ev.commit!);
			h.vcs.addWorktree(s("step-gone"), h.head); h.vcs.addWorktree(s("integration"), h.head);
			expect(await runL(h, "return 1;", {}, { store: h.reopen() }).done).toMatchObject({ status: "completed", value: 1 });
			expect([first.status, existsSync(s("integration"))]).toEqual(["completed", true]);
			h.vcs.removeWorktree(s("integration")); h.assertClean();
		});
	});
});
