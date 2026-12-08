import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readLock } from "../../src/run/lock.ts";
import { integrationRef } from "../../src/run/paths.ts";
import { FakeRunner } from "../support/fake-runner.ts";
import { type GitFixture, useGitFixtures } from "../support/git-fixture.ts";
import { events, makeGoal } from "../support/helpers.ts";
import {
	approve, checkout, expectCleanedUp, expectRuntimeViews, expectUntouched, GOAL, launchAndWait, openSession, PLAN, README, rules, SCRIPT, startRun,
	type Session, type Started,
} from "./support.ts";

const fixtures = useGitFixtures();
const setup = () => {
	const fixture = fixtures.create(), runner = new FakeRunner(rules()), h = openSession(fixture, runner, fixtures);
	return { fixture, runner, h, before: checkout(fixture), base: fixture.head() };
};
const setStatusCalls = (h: Session) => (h.ctx.ui.setStatus as unknown as { mock: { calls: Array<[string, string | undefined]> } }).mock.calls.map(([, text]) => text);

async function verified(h: Session, fixture: GitFixture, before: ReturnType<typeof checkout>): Promise<Started & { head: string }> {
	const started = await startRun(h, fixture);
	await approve(h, started); writeFileSync(started.planPath, PLAN); await launchAndWait(h);
	const outcome = await h.tool("herder_verify", {});
	expect(outcome.details).toMatchObject({ verdict: "met", verifierRan: true });
	expectUntouched(fixture, before);
	return { ...started, head: outcome.details.head as string };
}

describe("end to end: series delivery", () => {
	it("creates, approves, launches, verifies, and delivers one commit per task", async () => {
		const { fixture, runner, h, before, base } = setup(), started = await startRun(h, fixture), { run, runId } = started;
		expect([started.prompt.includes("approve_goal"), h.statuses.get("herder")]).toEqual([true, "herder: drafting goal"]);
		expectUntouched(fixture, before);
		writeFileSync(started.goalPath, GOAL);
		const journal = run.journal.read().length;
		h.confirm.mockResolvedValueOnce(false);
		await expect(h.tool("herder_run", { action: "approve_goal" })).resolves.toMatchObject({ details: { approved: false } });
		expect([run.journal.read().length, run.state().goal]).toEqual([journal, undefined]);
		await approve(h, started);
		expect(run.state().goal?.checks).toEqual([{ id: "greeting", command: "grep -q hello greeting.txt", timeoutMs: 60_000, integrate: true }]);
		writeFileSync(started.planPath, PLAN); expectUntouched(fixture, before);

		await expect(h.tool("herder_workflow", { mode: "validate", script: SCRIPT })).resolves.toMatchObject({ details: { ok: true, agentCalls: 2, integrateCalls: 2 } });
		const followUp = await launchAndWait(h), head = fixture.git("rev-parse", integrationRef(runId));
		for (const part of [`Herder launch 1 of run ${runId} completed.`, "Steps: 0 reused, 0 changed, 2 new.", '"result": "both tasks integrated"', '"t1-0"']) expect(followUp).toContain(part);
		expect([
			runner.calls.map((c) => c.prompt), [run.state().tasks.get("T1")?.status, run.state().tasks.get("T2")?.status],
			fixture.git("show", `${head}:greeting.txt`), fixture.git("show", `${head}:README.md`),
			h.statuses.get("herder"), h.snapshots.at(-1), run.state().status === "delivered",
		]).toEqual([["Create greeting.txt saying hello", "Document the greeting in README.md"], ["integrated", "integrated"], "hello", README.trimEnd(), "herder: ready · 2/2 tasks", { source: "herder", activities: [] }, false]);
		expect([setStatusCalls(h).includes("herder: launch 1 · 0/2 tasks"), setStatusCalls(h).some((t) => t?.startsWith("herder: T1 "))]).toEqual([true, true]);
		for (const id of ["step:t1-0", "step:t2-0"]) expect(h.snapshots.some((s) => s.activities.some((r: { id: string }) => r.id === id))).toBe(true);
		expectRuntimeViews(run); expectUntouched(fixture, before);

		await expect(h.tool("herder_verify", {})).resolves.toMatchObject({ details: { verdict: "met", head, verifierRan: true, criteria: [{ id: "AC-1", status: "met" }] } });
		expect([runner.callsMatching("Verify the change").length, runner.calls.at(-1)?.role, h.statuses.get("herder")]).toEqual([1, "verifier", "herder: verified met · 2/2 tasks"]);
		expectRuntimeViews(run); expectUntouched(fixture, before);

		await expect(h.tool("herder_deliver", { mode: "series" })).resolves.toMatchObject({ details: { status: "delivered", mode: "series", target: "main" } });
		expect(h.confirm).toHaveBeenLastCalledWith(`Deliver Herder run ${runId}?`, expect.stringContaining("Document greeting"), expect.anything());
		expect([
			fixture.git("log", "--format=%s", `${base}..HEAD`).split("\n"), fixture.git("rev-parse", "HEAD^{tree}"), fixture.git("rev-parse", "--abbrev-ref", "HEAD"),
			fixture.read("greeting.txt"), fixture.status(), run.state().status, run.state().finished, readLock(run.paths.lock), h.statuses.has("herder"), h.snapshots.at(-1),
		]).toMatchObject([["Document greeting", "Add greeting"], fixture.git("rev-parse", `${head}^{tree}`), "main", "hello\n", "", "delivered", { status: "delivered" }, null, false, { source: "herder", activities: [] }]);
		expect(fixture.git("log", "--format=%B", `${base}..HEAD`)).not.toMatch(/herder-/i);
		expectCleanedUp(fixture, run); expectRuntimeViews(run);
	});

	it("refuses dirty checkout, non-interactive delivery, and every run tool before goal approval", async () => {
		const { fixture, h, before } = setup(), { run, head } = await verified(h, fixture, before), j1 = run.journal.read().length;
		fixture.write("notes.txt", "the user's own work\n");
		await expect(h.tool("herder_deliver", { mode: "series" })).resolves.toMatchObject({ details: { status: "refused", reason: expect.stringContaining("uncommitted or untracked") } });
		expect([h.confirm.mock.calls.length, fixture.status(), checkout(fixture), run.journal.read().length, run.state().status !== "delivered", fixture.git("rev-parse", integrationRef(run.runId))])
			.toEqual([1, "?? notes.txt", before, j1, true, head]);

		const s2 = setup(), v2 = await verified(s2.h, s2.fixture, s2.before), j2 = v2.run.journal.read().length;
		const print = openSession(s2.fixture, s2.runner, fixtures, { sessionId: "session-print", hasUI: false });
		await expect(print.tool("herder_deliver", { mode: "series" })).rejects.toThrow(/interactive session/);
		await expect(print.tool("herder_run", { action: "approve_goal" })).rejects.toThrow();
		expect([print.confirm.mock.calls.length, v2.run.journal.read().length]).toEqual([0, j2]);
		expectUntouched(s2.fixture, s2.before);

		const s3 = setup(), st3 = await startRun(s3.h, s3.fixture), j3 = st3.run.journal.read().length;
		for (const [tool, params] of [
			["herder_workflow", { mode: "validate", script: SCRIPT }], ["herder_workflow", { mode: "run", script: SCRIPT }],
			["herder_step", { prompt: "Create greeting.txt saying hello" }], ["herder_integrate", { source: "HEAD", message: "x" }],
			["herder_check", {}], ["herder_verify", {}], ["herder_deliver", {}],
		] as const) await expect(s3.h.tool(tool, params), tool).rejects.toThrow(/not approved yet/);
		expect([s3.runner.calls, s3.h.confirm.mock.calls.length, st3.run.journal.read().length]).toEqual([[], 0, j3]);
		expectRuntimeViews(st3.run); expectUntouched(s3.fixture, s3.before);
	});
});

describe("end to end: other delivery modes and concurrent sessions", () => {
	it("delivers uncommitted (unstaged) and branch (herder/<runId>) leaving HEAD/index/checkout intact", async () => {
		const u = setup(), { run: uRun, head: uHead } = await verified(u.h, u.fixture, u.before);
		await expect(u.h.tool("herder_deliver", { mode: "uncommitted" })).resolves.toMatchObject({ details: { status: "delivered", mode: "uncommitted", target: u.fixture.dir } });
		expect([u.fixture.head(), checkout(u.fixture), u.fixture.git("diff", "--cached", "--name-only"), u.fixture.status().split("\n").sort(), u.fixture.read("greeting.txt"), u.fixture.read("README.md"), uRun.state().status, u.h.statuses.has("herder")])
			.toEqual([u.before.head, u.before, "", [" M README.md", "?? greeting.txt"], "hello\n", README, "delivered", false]);
		u.fixture.git("add", "-A");
		expect(u.fixture.git("write-tree")).toBe(u.fixture.git("rev-parse", `${uHead}^{tree}`));
		expectCleanedUp(u.fixture, uRun);

		const b = setup(), { run: bRun, runId, head: bHead } = await verified(b.h, b.fixture, b.before);
		await expect(b.h.tool("herder_deliver", { mode: "branch" })).resolves.toMatchObject({ details: { status: "delivered", mode: "branch", target: `herder/${runId}` } });
		const tip = b.fixture.git("rev-parse", `refs/heads/herder/${runId}`);
		expect([b.fixture.git("rev-parse", `${tip}^{tree}`), b.fixture.git("log", "--format=%s", `${b.base}..${tip}`).split("\n"), b.fixture.status(), b.fixture.head(), b.fixture.git("rev-parse", "--abbrev-ref", "HEAD"), b.fixture.git("for-each-ref", "--format=%(refname)", "refs/heads/"), bRun.state().status])
			.toEqual([b.fixture.git("rev-parse", `${bHead}^{tree}`), ["Document greeting", "Add greeting"], "", b.before.head, "main", `refs/heads/herder/${runId}\nrefs/heads/main`, "delivered"]);
		expect(b.fixture.git("log", "--format=%B", `${b.base}..${tip}`)).not.toMatch(/herder-/i);
		expectCleanedUp(b.fixture, bRun);
	});

	it("runs two sessions concurrently from the same base and replays the second series delivery onto the first", async () => {
		const fixture = fixtures.create(), base = fixture.head(), before = checkout(fixture);
		const a = openSession(fixture, new FakeRunner([{ match: "Create greeting.txt", files: { "greeting.txt": "hello\n" }, text: "created greeting.txt" }]), fixtures, { sessionId: "session-a" });
		const b = openSession(fixture, new FakeRunner([{ match: "Create farewell.txt", files: { "farewell.txt": "goodbye\n" }, text: "created farewell.txt" }]), fixtures, { sessionId: "session-b" });
		const stA = await startRun(a, fixture, "Greet the user"), stB = await startRun(b, fixture, "Bid farewell");
		expect(stB.runId).not.toBe(stA.runId);
		await approve(a, stA); writeFileSync(stA.planPath, "- [ ] T1 (AC-1) Add greeting.txt\n");
		writeFileSync(stB.goalPath, makeGoal({ title: "Bid farewell", intent: "Readers of the project want a farewell message.", criteria: ["- AC-1: WHEN farewell.txt is read THE SYSTEM SHALL say goodbye. verify: check:farewell"], checks: ["| farewell | grep -q goodbye farewell.txt | 1m | yes |"] }));
		await expect(b.tool("herder_run", { action: "approve_goal" })).resolves.toMatchObject({ details: { approved: true } });
		writeFileSync(stB.planPath, "- [ ] T1 (AC-1) Add farewell.txt\n");
		const [stepA, stepB] = await Promise.all([a.tool("herder_step", { prompt: "Create greeting.txt", task: "T1", gate: "greeting" }), b.tool("herder_step", { prompt: "Create farewell.txt", task: "T1", gate: "farewell" })]);
		const [intA, intB] = await Promise.all([a.tool("herder_integrate", { source: stepA.details.key, message: "Add greeting", task: "T1" }), b.tool("herder_integrate", { source: stepB.details.key, message: "Add farewell", task: "T1" })]);
		const [verA, verB] = await Promise.all([a.tool("herder_verify", {}), b.tool("herder_verify", {})]);
		expect([stepA.details.status, stepB.details.status, intA.details.status, intB.details.status, verA.details.verdict, verB.details.verdict]).toEqual(["ok", "ok", "integrated", "integrated", "met", "met"]);
		expectUntouched(fixture, before);
		await expect(a.tool("herder_deliver", { mode: "series" })).resolves.toMatchObject({ details: { status: "delivered", mode: "series", target: "main" } });
		const tipA = fixture.head();
		expect([tipA !== base, fixture.read("greeting.txt")]).toEqual([true, "hello\n"]);
		await expect(b.tool("herder_deliver", { mode: "series" })).resolves.toMatchObject({ details: { status: "delivered", mode: "series", target: "main", rebasedOnto: tipA, checks: [expect.objectContaining({ id: "farewell", passed: true })] } });
		expect([events(stB.run, "check.completed").some((e) => e.purpose === "deliver"), fixture.git("log", "--format=%s", `${base}..HEAD`).split("\n"), fixture.read("greeting.txt"), fixture.read("farewell.txt"), fixture.status()])
			.toEqual([true, ["Add farewell", "Add greeting"], "hello\n", "goodbye\n", ""]);
		for (const run of [stA.run, stB.run]) { expect(run.state().status).toBe("delivered"); expectCleanedUp(fixture, run); expectRuntimeViews(run); }
	});
});
