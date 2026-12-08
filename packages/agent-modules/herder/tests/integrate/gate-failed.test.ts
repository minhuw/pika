import { describe, expect, it } from "vitest";
import { createRuntimeFactory } from "../../src/adapter/runtime.ts";
import type { HerderOptions } from "../../src/adapter/session.ts";
import { createIntegrator } from "../../src/integrate/integrate.ts";
import { integrationRef, refPrefix, stepRef } from "../../src/run/paths.ts";
import type { RunStore } from "../../src/run/store.ts";
import { createStepExecutor } from "../../src/steps/executor.ts";
import { launchScript } from "../../src/steps/launch.ts";
import { openAdapter, startAndApprove } from "../adapter/harness.ts";
import { isolateGitConfig } from "../support/env.ts";
import { FakeRunner, fakeRole, type FakeRule } from "../support/fake-runner.ts";
import { type GitFixture, useGitFixtures, withGitFixture } from "../support/git-fixture.ts";
import { builtinRoles, check, events, makeGoal, type Run, setupRun, show, stepCommit } from "../support/helpers.ts";

isolateGitConfig();

const GATE = check("fixed", "grep -q fixed out.txt", false);
const RULES: FakeRule[] = [
	{ match: "fix out.txt", files: { "out.txt": "fixed\n" } }, { match: "write out.txt", files: { "out.txt": "broken\n", "impl.txt": "impl\n" } },
	{ match: "write it right", files: { "out.txt": "fixed\n" } }, { match: "write other.txt", files: { "other.txt": "other\n" } }, { match: "change nothing" },
];
const ROLES = new Map([["worker", fakeRole()]]);
const stepDeps = (run: Run, runner = new FakeRunner(RULES)) => ({ runId: run.runId, store: run.store, vcs: run.vcs, runner, roles: ROLES, checks: run.checks });
const integrator = (run: Run) => createIntegrator({ runId: run.runId, store: run.store, vcs: run.vcs, checks: run.checks });
const head = (run: Run) => run.vcs.readRef(integrationRef(run.runId))!;
const withGate = (fn: (run: Run) => Promise<void>) => withGitFixture(async (fx) => fn(setupRun(fx, [GATE])));
const integrationState = (fx: GitFixture, store: RunStore) => ({
	head: fx.git("rev-parse", integrationRef(store.runId)), folded: store.state().integrationHead,
	refs: fx.git("for-each-ref", "--format=%(refname) %(objectname)", `${refPrefix(store.runId)}/`),
	journaled: store.journal.read().filter((e) => e.t === "integrate.completed" || e.t === "integrate.failed"),
});
async function assertAllRefused<T>(fx: GitFixture, store: RunStore, sources: T[], call: (s: T) => Promise<unknown>, re: RegExp, expectedBase?: string) {
	const before = integrationState(fx, store);
	for (const s of sources) await expect(call(s), String(s)).rejects.toThrow(re);
	expect(integrationState(fx, store)).toEqual(before);
	if (expectedBase) expect(before).toMatchObject({ head: expectedBase, folded: expectedBase, journaled: [] });
}

describe("integrate() and a gate_failed step", () => {
	it("refuses gate_failed results/commits/refs, integrates ok fixes and other sources, and rejects stale gate_failed SHAs", async () => {
		await withGate(async (run) => {
			const ex = createStepExecutor(stepDeps(run)), integ = integrator(run), failed = await ex.run("write out.txt", { id: "impl", gate: "fixed" });
			expect(failed).toMatchObject({ status: "gate_failed", key: "impl-0", commit: run.vcs.readRef(stepRef(run.runId, "impl-0")) });
			await assertAllRefused(run.fixture, run.store, [failed, failed.commit!, failed.commit!.slice(0, 12), stepRef(run.runId, "impl-0")], (s) => integ.integrate(s, { message: "feat: out" }), /step impl-0 gate_failed/, run.base);
			const fix = await ex.run("fix out.txt", { id: "fix", base: failed.commit, gate: "fixed" });
			expect([fix.status, run.vcs.parentsOf(fix.commit!)]).toEqual(["ok", [failed.commit]]);
			expect(await integ.integrate(fix, { message: "feat: out" })).toMatchObject({ status: "integrated", head: head(run) });
			expect([run.vcs.parentsOf(head(run)), show(run, head(run), "out.txt"), show(run, head(run), "impl.txt")]).toEqual([[run.base], "fixed", "impl"]);
			expect(events(run.store, "integrate.completed")).toMatchObject([{ source: fix.commit, head: head(run) }]);
		});
		await withGate(async (run) => {
			const ex = createStepExecutor(stepDeps(run)), integ = integrator(run);
			expect((await ex.run("write out.txt", { id: "impl", gate: "fixed" })).status).toBe("gate_failed");
			const right = await ex.run("write it right", { id: "right", gate: "fixed" }), other = await ex.run("write other.txt", { id: "other" });
			expect([right.status, (await integ.integrate(right, { message: "by result" })).status, show(run, head(run), "out.txt")]).toEqual(["ok", "integrated", "fixed"]);
			expect([other.status, (await integ.integrate(other.commit!, { message: "by commit" })).status, show(run, head(run), "other.txt")]).toEqual(["ok", "integrated", "other"]);
			expect([(await integ.integrate(stepCommit(run, head(run), { "loose.txt": "loose\n" }), { message: "no step" })).status, show(run, head(run), "loose.txt"), run.vcs.revList(`${run.base}..${head(run)}`).length]).toEqual(["integrated", "loose", 3]);
			const idle = await ex.run("change nothing", { id: "idle" }), at = head(run);
			expect([idle.status, await integ.integrate(idle, { message: "nothing" }), head(run), events(run.store, "integrate.completed").length]).toEqual(["no_changes", { status: "integrated", head: at }, at, 3]);
		});
		await withGate(async (run) => {
			const runner = new FakeRunner([{ match: "write out.txt", files: { "out.txt": "broken-1\n" }, times: 1 }, { match: "write out.txt", files: { "out.txt": "broken-2\n" }, times: 1 }, { match: "write out.txt", files: { "out.txt": "fixed\n" } }]);
			const ex = createStepExecutor(stepDeps(run, runner)), integ = integrator(run);
			const first = await ex.run("write out.txt", { id: "impl", gate: "fixed" }), second = await ex.run("write out.txt", { id: "impl", gate: "fixed", fresh: true }), third = await ex.run("write out.txt", { id: "impl", gate: "fixed", fresh: true });
			expect([first.status, second.status, third.status, new Set([first.commit, second.commit, third.commit]).size]).toEqual(["gate_failed", "gate_failed", "ok", 3]);
			expect(run.store.state().steps.get("impl-0")).toMatchObject({ status: "ok", completed: { commit: third.commit } });
			await assertAllRefused(run.fixture, run.store, [first.commit!, first.commit!.slice(0, 12), second.commit!, second.commit!.slice(0, 12)], (s) => integ.integrate(s, { message: "feat: stale" }), /step impl-0 gate_failed.*fixed/);
			expect(await integ.integrate(third.commit!, { message: "feat: fixed" })).toMatchObject({ status: "integrated", head: head(run) });
			expect(show(run, head(run), "out.txt")).toBe("fixed");
		});
	});

	it("in a workflow script: fails launch on gate_failed result/commit and integrates the ok fix", () => withGate(async (run) => {
		const SCRIPT = `const impl = await agent("write out.txt", { id: "impl", gate: "fixed" });
if (args.integrate === "result") return await integrate(impl, { message: "feat: out" });
if (args.integrate === "commit") return await integrate(impl.commit, { message: "feat: out" });
const fix = await agent("fix out.txt", { id: "fix", base: impl.commit, gate: "fixed" });
return [impl.status, fix.status, (await integrate(fix, { message: "feat: out" })).status];`;
		const runner = new FakeRunner(RULES), launch = (args: unknown) => launchScript({ ...stepDeps(run, runner), integrator: integrator(run) }, { source: SCRIPT, args }).done;
		for (const form of ["result", "commit"]) {
			expect(await launch({ integrate: form }), form).toMatchObject({ status: "failed", error: expect.stringMatching(/step impl-0 gate_failed/) });
			expect(integrationState(run.fixture, run.store), form).toMatchObject({ head: run.base, folded: run.base, journaled: [] });
		}
		expect(run.store.state().steps.get("impl-0")).toMatchObject({ status: "gate_failed", completed: { commit: expect.any(String) } });
		expect(await launch({})).toMatchObject({ status: "completed", value: ["gate_failed", "ok", "integrated"] });
		expect([runner.callsMatching("write out.txt").length, run.vcs.parentsOf(head(run)), show(run, head(run), "out.txt"), show(run, head(run), "impl.txt")]).toEqual([1, [run.base], "fixed", "impl"]);
	}));
});

describe("herder_integrate and a gate_failed step", () => {
	const GOAL = makeGoal({ title: "Write out.txt", intent: "The project needs a fixed out.txt.", criteria: ["- AC-1: WHEN the work is finished THE SYSTEM SHALL have a fixed out.txt. verify: check:fixed"], checks: ["| fixed | grep -q fixed out.txt | 1m | no |"] });
	const fixtures = useGitFixtures();
	async function approvedRun(options: Partial<HerderOptions> = {}) {
		const { fixture, h } = openAdapter(fixtures, { options });
		return { fixture, h, run: (await startAndApprove(h, fixture, { goal: "write out.txt", goalText: GOAL })).run };
	}

	it("refuses gate_failed keys and stale commit SHAs before and on the real runtime", async () => {
		const { h, run } = await approvedRun(), failedCommit = "e".repeat(40), okCommit = "f".repeat(40);
		run.journal.append({ t: "step.completed", key: "impl-0", fingerprint: "f", status: "gate_failed", commit: failedCommit, checks: [{ id: "fixed", commit: failedCommit, exitCode: 1, timedOut: false, durationMs: 5, tail: "", logRef: "outputs/x.txt", passed: false }] });
		run.journal.append({ t: "step.completed", key: "fix-0", fingerprint: "f", status: "ok", commit: okCommit });
		await expect(h.tool("herder_integrate", { source: "impl-0", message: "feat: out" })).rejects.toThrow(/impl-0.*gate_failed/);
		expect(h.runtime().calls.filter(([n]) => n === "integrate")).toEqual([]);
		await h.tool("herder_integrate", { source: "fix-0", message: "feat: out" });
		expect(h.runtime().calls.at(-1)).toEqual(["integrate", okCommit, { message: "feat: out" }]);
		run.journal.append({ t: "step.completed", key: "impl-0", fingerprint: "f", status: "ok", commit: okCommit });
		const prev = h.runtime().calls.length;
		await expect(h.tool("herder_integrate", { source: failedCommit, message: "feat: stale" })).rejects.toThrow(/impl-0.*gate_failed.*fixed/);
		expect(h.runtime().calls).toHaveLength(prev);
		await h.tool("herder_integrate", { source: "impl-0", message: "feat: out" });
		expect(h.runtime().calls.at(-1)).toEqual(["integrate", okCommit, { message: "feat: out" }]);

		const a = await approvedRun({ createRuntime: createRuntimeFactory({ roles: builtinRoles }), runner: () => new FakeRunner(RULES) }), baseA = a.fixture.head();
		const failedA = (await a.h.tool("herder_step", { prompt: "write out.txt", id: "impl", gate: "fixed" })).details;
		expect(failedA).toMatchObject({ status: "gate_failed", key: "impl-0", commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
		await assertAllRefused(a.fixture, a.run, [failedA.key, failedA.commit, failedA.commit.slice(0, 12)], (source) => a.h.tool("herder_integrate", { source, message: "feat: out" }), /impl-0.*gate_failed/, baseA);
		const fix = (await a.h.tool("herder_step", { prompt: "fix out.txt", id: "fix", base: failedA.commit, gate: "fixed" })).details;
		expect(fix).toMatchObject({ status: "ok", key: "fix-0" });
		const intA = (await a.h.tool("herder_integrate", { source: fix.key, message: "feat: out" })).details;
		expect([intA.status, a.fixture.git("rev-parse", integrationRef(a.run.runId)), a.fixture.git("rev-list", `${baseA}..${intA.head}`).split("\n").length, a.fixture.git("show", `${intA.head}:out.txt`), a.fixture.git("show", `${intA.head}:impl.txt`)]).toEqual(["integrated", intA.head, 1, "fixed", "impl"]);

		const r2 = new FakeRunner([{ match: "write out.txt", files: { "out.txt": "broken\n" }, times: 1 }, { match: "write out.txt", files: { "out.txt": "fixed\n" } }]);
		const b = await approvedRun({ createRuntime: createRuntimeFactory({ roles: builtinRoles }), runner: () => r2 }), baseB = b.fixture.head();
		const failedB = (await b.h.tool("herder_step", { prompt: "write out.txt", id: "impl", gate: "fixed" })).details, rerun = (await b.h.tool("herder_step", { prompt: "write out.txt", id: "impl", gate: "fixed", fresh: true })).details;
		expect(failedB).toMatchObject({ status: "gate_failed", key: "impl-0", commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
		expect(rerun).toMatchObject({ status: "ok", key: "impl-0", commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
		expect(rerun.commit).not.toBe(failedB.commit);
		await assertAllRefused(b.fixture, b.run, [failedB.commit, failedB.commit.slice(0, 12)], (source) => b.h.tool("herder_integrate", { source, message: "feat: stale" }), /impl-0.*gate_failed.*fixed/, baseB);
		const intB = (await b.h.tool("herder_integrate", { source: rerun.key, message: "feat: fixed" })).details;
		expect([intB.status, b.fixture.git("rev-parse", integrationRef(b.run.runId)), b.fixture.git("show", `${intB.head}:out.txt`)]).toEqual(["integrated", intB.head, "fixed"]);
	});
});
