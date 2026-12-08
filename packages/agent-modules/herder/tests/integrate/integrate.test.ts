import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createIntegrator } from "../../src/integrate/integrate.ts";
import { integrationRef, runPaths } from "../../src/run/paths.ts";
import { openRun } from "../../src/run/store.ts";
import type { CheckSpec, FaultPoint, Faults, IntegrateOptions, StepResult } from "../../src/types.ts";
import { hasHerderTrailer } from "../../src/vcs/git.ts";
import { isolateGitConfig } from "../support/env.ts";
import { withGitFixture } from "../support/git-fixture.ts";
import { check, events, listWorktrees, type Run, setupRun, show, stepCommit } from "../support/helpers.ts";

isolateGitConfig();

const step = (commit: string, key = "s-0"): StepResult => ({ status: "ok", key, commit, reused: false });
const integrator = (run: Run, faults?: Faults) => createIntegrator({ runId: run.runId, store: run.store, vcs: run.vcs, checks: run.checks, faults });
const head = (run: Run) => run.vcs.readRef(integrationRef(run.runId))!;
const add = (run: Run, files: Record<string, string>) => stepCommit(run, run.base, files);
const doneEvs = (run: Run) => events(run.store, "integrate.completed");
const worktreesGone = (run: Run) => !existsSync(runPaths(run.fixture.commonDir, run.runId).worktrees) || listWorktrees(run.fixture).length === 1;
const withRun = (fn: (run: Run) => Promise<void>, checks: CheckSpec[] = []) => withGitFixture(async (fx) => fn(setupRun(fx, checks)));
class Crash extends Error {}
const crashAt = (point: FaultPoint): Faults => ({ hit(at) { if (at === point) throw new Crash(point); } });

describe("integrate", () => {
	it("advances head with a trailer-free commit, handles conflicts/failing checks, and validates options", async () => {
		await withRun(async (run) => {
			const before = run.fixture.status(), source = add(run, { "a.txt": "a\n" }), result = await integrator(run).integrate(step(source), { message: "feat: add a", task: "T1" }), commit = head(run);
			expect([result.status, result.head, result.checks?.map((c) => [c.id, c.passed]), run.vcs.parentsOf(commit), run.vcs.message(commit), hasHerderTrailer(run.vcs.message(commit)), show(run, commit, "a.txt"), run.store.state().integrationHead, worktreesGone(run), run.fixture.status()])
				.toEqual(["integrated", commit, [["has-a", true]], [run.base], "feat: add a\n", false, "a", commit, true, before]);
			const [completed] = doneEvs(run);
			expect(completed).toMatchObject({ from: run.base, source, head: commit, tree: run.vcs.treeOf(commit), message: "feat: add a", task: "T1" });
			expect(events(run.store, "check.completed")).toMatchObject([{ checkId: "has-a", commit, purpose: "integrate", key: completed!.key }]);
		}, [check("has-a", "test -f a.txt")]);
		await withRun(async (run) => {
			const integ = integrator(run), first = add(run, { "README.md": "one\n" }), second = add(run, { "README.md": "two\n" });
			expect((await integ.integrate(step(first), { message: "first" })).status).toBe("integrated");
			const at = head(run);
			expect([await integ.integrate(step(second), { message: "second" }), head(run)]).toEqual([{ status: "conflict", conflicts: ["README.md"] }, at]);
			expect(events(run.store, "integrate.failed")).toMatchObject([{ reason: "conflict", conflicts: ["README.md"], from: at, source: second }]);
		});
		await withRun(async (run) => {
			const result = await integrator(run).integrate(step(add(run, { "bad.txt": "x\n" })), { message: "bad" });
			expect([result.status, result.checks?.map((c) => [c.id, c.passed]), head(run), doneEvs(run), worktreesGone(run)]).toEqual(["checks_failed", [["no-bad", false]], run.base, [], true]);
			expect(events(run.store, "integrate.failed")).toMatchObject([{ reason: "checks_failed" }]);
		}, [check("no-bad", "test ! -f bad.txt"), check("manual", "false", false)]);
		await withRun(async (run) => {
			const source = add(run, { "a.txt": "a\n" }), integ = integrator(run);
			for (const [src, opts, re] of [
				[step(source), { message: "x", checks: ["nope"] }, /unknown check "nope"/], [step(source), { message: "" }, /message/],
				[step(source), { message: "x", extra: 1 } as never, /unknown option/], [step(source), { message: "feat: x\n\nHerder-Step: s-0" }, /trailer/],
				[{ status: "failed", key: "s-0", reused: false } as StepResult, { message: "x" }, /failed/],
			] as [StepResult, IntegrateOptions, RegExp][]) await expect(integ.integrate(src, opts)).rejects.toThrow(re);
			const result = await integ.integrate(step(source), { message: "x", checks: ["manual"] });
			expect([result.status, result.checks?.map((c) => c.id)]).toEqual(["integrated", ["manual"]]);
		}, [check("fails", "false"), check("manual", "true", false)]);
	});

	it("handles no_changes, commit-ish sources, replay idempotency, same-tree no-op, concurrency, CAS, and mutex release", async () => {
		await withRun(async (run) => {
			expect([await integrator(run).integrate({ status: "no_changes", key: "s-0", reused: false }, { message: "x" }), doneEvs(run)]).toEqual([{ status: "integrated", head: run.base }, []]);
			const source = add(run, { "a.txt": "a\n" }), ref = `refs/herder/${run.runId}/steps/s-0`;
			run.vcs.updateRef(ref, source);
			expect([(await integrator(run).integrate(ref, { message: "x" })).head, doneEvs(run)[0]?.source]).toEqual([head(run), source]);
		});
		await withRun(async (run) => {
			const a = add(run, { "a.txt": "a\n" }), b = add(run, { "b.txt": "b\n" });
			const first = await integrator(run).integrate(step(a), { message: "a" }), second = await integrator(run).integrate(step(b), { message: "b" }), tip = head(run);
			const fresh = createIntegrator({ runId: run.runId, store: openRun(run.fixture.commonDir, run.runId), vcs: run.vcs, checks: run.checks });
			expect([await fresh.integrate(step(a), { message: "a" }, { from: run.base }), await fresh.integrate(step(b), { message: "b" }, { from: first.head }), head(run), doneEvs(run).length, events(run.store, "check.completed").length, run.vcs.revList(`${run.base}..${tip}`).length])
				.toEqual([first, second, tip, 2, 2, 2]);
			expect([await integrator(run).integrate(step(a), { message: "a again" }), head(run)]).toEqual([{ status: "integrated", head: tip, checks: [] }, tip]);
			expect(doneEvs(run).at(-1)).toMatchObject({ from: tip, head: tip, message: "a again" });
		}, [check("ok", "true")]);
		await withRun(async (run) => {
			const results = await Promise.all(["a", "b", "c"].map((n, i) => integrator(run).integrate(step(add(run, { [`${n}.txt`]: `${n}\n` }), `s${i}-0`), { message: `m${i}` })));
			const line = run.vcs.revList(`${run.base}..${head(run)}`);
			expect([results.map((r) => r.status), line.length, line.map((c) => run.vcs.parentsOf(c).length), ["a", "b", "c"].map((n) => show(run, head(run), `${n}.txt`))]).toEqual([["integrated", "integrated", "integrated"], 3, [1, 1, 1], ["a", "b", "c"]]);
		}, [check("slow", "sleep 0.2")]);
		await withRun(async (run) => {
			const a = add(run, { "a.txt": "a\n" }), other = add(run, { "o.txt": "o\n" });
			await expect(integrator(run, { hit(p) { if (p === "before-ref-advance") run.vcs.updateRef(integrationRef(run.runId), other); } }).integrate(step(a), { message: "a" })).rejects.toThrow(/expected/);
			expect([head(run), doneEvs(run)]).toEqual([other, []]);
		});
		await withRun(async (run) => {
			const a = add(run, { "a.txt": "a\n" });
			await expect(integrator(run, crashAt("after-ref-advance")).integrate(step(a), { message: "a" })).rejects.toBeInstanceOf(Crash);
			const crashed = head(run);
			expect(await integrator(run).integrate(step(a), { message: "a, reworded" }, { from: run.base })).toEqual({ status: "integrated", head: crashed, checks: [] });
			expect(doneEvs(run)).toMatchObject([{ from: crashed, head: crashed, message: "a, reworded" }]);
		});
		await withRun(async (run) => {
			const a = add(run, { "a.txt": "a\n" }), b = add(run, { "b.txt": "b\n" });
			await expect(integrator(run, crashAt("after-merge-commit")).integrate(step(a), { message: "a" })).rejects.toBeInstanceOf(Crash);
			const later = await integrator(run).integrate(step(b, "s-1"), { message: "b" });
			expect([later.status, head(run)]).toEqual(["integrated", later.head]);
		});
	});

	it.each(["after-merge-commit", "before-ref-advance", "after-ref-advance"] as const)("resumes cleanly after a crash at %s", (point) => withRun(async (run) => {
		const a = add(run, { "a.txt": "a\n" }), b = add(run, { "b.txt": "b\n" }), first = await integrator(run).integrate(step(a), { message: "a" });
		await expect(integrator(run, crashAt(point)).integrate(step(b), { message: "b" }, { from: first.head })).rejects.toBeInstanceOf(Crash);
		expect(worktreesGone(run)).toBe(true);
		const crashed = head(run), checksBefore = events(run.store, "check.completed").length;
		const store = openRun(run.fixture.commonDir, run.runId), fresh = createIntegrator({ runId: run.runId, store, vcs: run.vcs, checks: run.checks });
		expect(await fresh.integrate(step(a), { message: "a" }, { from: run.base })).toEqual(first);
		const resumed = await fresh.integrate(step(b), { message: "b" }, { from: first.head }), line = run.vcs.revList(`${run.base}..${head(run)}`);
		expect([resumed.status, resumed.head, line.length, run.vcs.parentsOf(line[1]!), show(run, head(run), "b.txt"), events(store, "integrate.completed").length]).toEqual(["integrated", head(run), 2, [first.head], "b", 2]);
		expect(events(store, "integrate.completed")[1]).toMatchObject({ from: first.head, head: resumed.head, message: "b" });
		if (point === "after-ref-advance") { expect(resumed).toEqual({ status: "integrated", head: crashed, checks: [] }); expect(events(store, "check.completed")).toHaveLength(checksBefore); }
		else expect(resumed.checks?.map((c) => c.id)).toEqual(["ok"]);
		expect([await fresh.integrate(step(b), { message: "b" }, { from: first.head }), events(store, "integrate.completed").length]).toEqual([resumed, 2]);
	}, [check("ok", "true")]));

	it("cancels on call signal, queued call abort, and integrator signal without advancing head", async () => {
		const nothingJournaled = (run: Run) => expect([...doneEvs(run), ...events(run.store, "integrate.failed")]).toEqual([]);
		await withRun(async (run) => {
			const ac = new AbortController(), started = Date.now(), pending = integrator(run).integrate(step(add(run, { "a.txt": "a\n" })), { message: "a" }, { signal: ac.signal });
			setTimeout(() => ac.abort("launch settled"), 200);
			await expect(pending).rejects.toBe("launch settled");
			expect([Date.now() - started < 10_000, head(run), worktreesGone(run)]).toEqual([true, run.base, true]);
			nothingJournaled(run);
		}, [check("slow", "sleep 20")]);
		await withRun(async (run) => {
			const ac = new AbortController(), first = integrator(run).integrate(step(add(run, { "a.txt": "a\n" })), { message: "a" }), second = integrator(run).integrate(step(add(run, { "b.txt": "b\n" }), "s-1"), { message: "b" }, { signal: ac.signal });
			ac.abort("stopped"); await expect(second).rejects.toBe("stopped");
			const done = await first;
			expect([done.status, head(run), doneEvs(run).length]).toEqual(["integrated", done.head, 1]);
		}, [check("brief", "sleep 1")]);
		await withRun(async (run) => {
			const own = new AbortController(), pending = createIntegrator({ runId: run.runId, store: run.store, vcs: run.vcs, checks: run.checks, signal: own.signal }).integrate(step(add(run, { "a.txt": "a\n" })), { message: "a" }, { signal: new AbortController().signal });
			setTimeout(() => own.abort("session shutdown"), 200);
			await expect(pending).rejects.toBe("session shutdown");
			expect(head(run)).toBe(run.base); nothingJournaled(run);
		}, [check("slow", "sleep 20")]);
	});
});
