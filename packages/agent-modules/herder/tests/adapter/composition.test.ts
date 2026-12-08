import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHECK_SLOT, createRuntimeFactory } from "../../src/adapter/runtime.ts";
import { FOLLOW_UP_TYPE } from "../../src/adapter/session.ts";
import { readLock } from "../../src/run/lock.ts";
import { refPrefix } from "../../src/run/paths.ts";
import type { Vcs } from "../../src/types.ts";
import { FakeRunner } from "../support/fake-runner.ts";
import { useGitFixtures } from "../support/git-fixture.ts";
import { builtinRoles, events, makeGoal, refsOf, until } from "../support/helpers.ts";
import { openAdapter, startAndApprove } from "./harness.ts";

const GOAL = makeGoal({ title: "Create done.txt", intent: "The project needs a done marker.", criteria: ["- AC-1: WHEN the work is finished THE SYSTEM SHALL have a done.txt file. verify: check:done"], checks: ["| done | test -f done.txt | 1m | yes |"] });
const fixtures = useGitFixtures();

async function approvedRun(wrap: (vcs: Vcs) => Vcs = (vcs) => vcs) {
	const runner = new FakeRunner([{ match: "create done.txt", files: { "done.txt": "done\n" }, text: "created done.txt" }]), factory = createRuntimeFactory({ roles: builtinRoles });
	const { fixture, h } = openAdapter(fixtures, { options: { createRuntime: (env) => factory({ ...env, vcs: wrap(env.vcs) }), runner: () => runner } });
	const base = fixture.head(), { runId, run } = await startAndApprove(h, fixture, { goal: "create done.txt", goalText: GOAL });
	expect(fixture.git("rev-parse", `${refPrefix(runId)}/base`, `${refPrefix(runId)}/integration`)).toBe(`${base}\n${base}`);
	writeFileSync(run.paths.plan, "- [ ] T1 (AC-1) create done.txt\n");
	return { fixture, h, runner, runId, run, base };
}

describe("real runtime through the adapter", () => {
	it("steps, integrates, checks, verifies, and delivers a series", async () => {
		const { fixture, h, runner, runId, run, base } = await approvedRun();
		const step = await h.tool("herder_step", { prompt: "create done.txt", task: "T1", gate: "done", label: "create" });
		expect([step.details, runner.calls.length]).toMatchObject([{ status: "ok", reused: false, checks: [{ id: "done", passed: true }] }, 1]);
		const integrated = await h.tool("herder_integrate", { source: step.details.key, message: "Add done marker", task: "T1" }), head = integrated.details.head as string;
		expect([integrated.details, fixture.git("rev-parse", `${refPrefix(runId)}/integration`), h.statuses.get("herder"), readFileSync(run.paths.progress, "utf8").includes("T1")])
			.toMatchObject([{ status: "integrated", checks: [{ id: "done", passed: true }] }, head, "herder: ready · 1/1 tasks", true]);
		const checked = await h.tool("herder_check", {});
		expect([checked.details.checks, events(run, "check.completed").filter((e) => e.purpose === "manual").length]).toEqual([[expect.objectContaining({ id: "done", passed: true, commit: head })], 1]);
		await expect(h.tool("herder_check", { commit: base })).resolves.toMatchObject({ details: { checks: [{ id: "done", passed: false }] } });
		expect(existsSync(join(run.paths.worktrees, "check"))).toBe(false);
		await expect(h.tool("herder_verify", {})).resolves.toMatchObject({ details: { verdict: "met", head, verifierRan: false } });
		await expect(h.tool("herder_deliver", { mode: "series" })).resolves.toMatchObject({ details: { status: "delivered", mode: "series", target: "main" } });
		expect(h.confirm).toHaveBeenLastCalledWith(`Deliver Herder run ${runId}?`, expect.stringContaining("Add done marker"), expect.objectContaining({ signal: expect.any(AbortSignal) }));
		expect([
			fixture.git("rev-list", `${base}..HEAD`).split("\n").length, fixture.git("rev-parse", "HEAD^{tree}"), fixture.git("log", "-1", "--format=%B"),
			fixture.read("done.txt"), fixture.status(), refsOf(fixture, runId), run.state().status, readLock(run.paths.lock), h.statuses.has("herder"),
		]).toEqual([1, fixture.git("rev-parse", `${head}^{tree}`), "Add done marker", "done\n", "", "", "delivered", null, false]);
		expect(fixture.git("log", "--format=%B", `${base}..HEAD`)).not.toMatch(/herder-/i);
	});

	it("runs a workflow script in the background and reports it in one follow-up", async () => {
		const { fixture, h, runner, runId, run } = await approvedRun();
		const script = 'const step = await agent("create done.txt", { task: "T1", gate: "done" });\nif (step.status !== "ok") return step.status;\nconst result = await integrate(step, { message: "Add done marker", task: "T1" });\nreturn result.status;';
		await expect(h.tool("herder_workflow", { mode: "validate", script })).resolves.toMatchObject({ details: { ok: true } });
		await expect(h.tool("herder_workflow", { mode: "run", script })).resolves.toMatchObject({ details: { launch: 1 } });
		await until(() => h.sent.some((m) => m.customType === FOLLOW_UP_TYPE), 5_000);
		const followUps = h.sent.filter((m) => m.customType === FOLLOW_UP_TYPE);
		expect(followUps).toHaveLength(1);
		for (const part of [`Herder launch 1 of run ${runId} completed.`, "0 reused, 0 changed, 1 new", "integrated"]) expect(followUps[0].content).toContain(part);
		expect([runner.calls.length, run.state().launches.get(1)?.settled?.status, fixture.git("show", `${refPrefix(runId)}/integration:done.txt`), h.statuses.get("herder"), fixture.status()])
			.toEqual([1, "completed", "done", "herder: ready · 1/1 tasks", ""]);
	});

	it("handles abort cleanup, cleanup failure warnings, and check-worktree removal failures", async () => {
		const r1 = await approvedRun();
		await r1.h.tool("herder_step", { prompt: "create done.txt" });
		expect(refsOf(r1.fixture, r1.runId)).not.toBe("");
		await r1.h.command("abort");
		expect([r1.run.state().status, refsOf(r1.fixture, r1.runId), r1.fixture.status()]).toEqual(["abandoned", "", ""]);

		let fail = false, added = false;
		const r2 = await approvedRun((vcs) => ({ ...vcs, deleteRefs: (prefix) => { if (fail) throw new Error("refs are busy"); vcs.deleteRefs(prefix); } }));
		fail = true; await r2.h.command("abort");
		expect([r2.h.lastNotice(), r2.run.state().status, readLock(r2.run.paths.lock), r2.h.statuses.has("herder")])
			.toMatchObject([{ level: "warning", text: expect.stringContaining(`Abandoned Herder run ${r2.runId}`) }, "abandoned", null, false]);
		expect(r2.h.lastNotice()!.text).toContain("refs are busy");

		const r3 = await approvedRun((vcs) => ({
			...vcs, addWorktree: (p, c) => { vcs.addWorktree(p, c); added = true; },
			removeWorktree: (p) => { if (added && p.endsWith(CHECK_SLOT)) throw new Error("worktree is busy"); vcs.removeWorktree(p); },
		}));
		await expect(r3.h.tool("herder_check", {})).resolves.toMatchObject({ details: { checks: [{ id: "done", passed: false }] } });
		expect(events(r3.run, "check.completed").filter((e) => e.purpose === "manual")).toHaveLength(1);
	});
});
