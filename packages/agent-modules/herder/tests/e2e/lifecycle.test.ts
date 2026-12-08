import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCK_STALE_MS } from "../../src/config.ts";
import { readLock } from "../../src/run/lock.ts";
import { integrationRef } from "../../src/run/paths.ts";
import { activeRun, listRuns } from "../../src/run/store.ts";
import { FakeRunner } from "../support/fake-runner.ts";
import { useGitFixtures } from "../support/git-fixture.ts";
import {
	approve, checkout, deferred, expectCleanedUp, expectRuntimeViews, expectUntouched, followUps, launchAndWait, openSession, PLAN, refsOf, rules, SCRIPT,
	startRun, until, worktrees, type Session,
} from "./support.ts";

const fixtures = useGitFixtures();
const lockOf = (run: { paths: { lock: string } }) => readLock(run.paths.lock)?.sessionId ?? null;

async function heldLaunch() {
	const fixture = fixtures.create(), before = checkout(fixture), hold = deferred();
	const runner = new FakeRunner(rules(hold.promise)), a = openSession(fixture, runner, fixtures, { sessionId: "session-a" });
	const started = await startRun(a, fixture);
	await approve(a, started); writeFileSync(started.planPath, PLAN);
	await a.tool("herder_workflow", { mode: "run", script: SCRIPT, args: { attempt: 1 } });
	await until(() => runner.callsMatching("Document the greeting").length === 1, "the T2 writer to start");
	expect([started.run.state().tasks.get("T1")?.status, a.statuses.get("herder")]).toEqual(["integrated", "herder: T2 readme · phase: implement · 1/2 tasks"]);
	expectUntouched(fixture, before);
	return { fixture, before, hold, runner, a, ...started };
}

async function relaunch(session: Session, runId: string, scriptPath: string) {
	await session.command(`resume ${runId}`);
	const prompt = session.sent.at(-1).content as string;
	for (const part of [`/herder resume: continue Herder run ${runId}`, "Launch 1 stopped.", `herder_workflow { mode: "run", scriptPath: "${scriptPath}", args: {"attempt":1}, resume: 1 }`, "T1"]) expect(prompt).toContain(part);
	return launchAndWait(session, { scriptPath, args: { attempt: 1 }, resume: 1 });
}

describe("end to end: resume in a new session", () => {
	it("stops a launch, refuses a second session while the lock is live, and resumes there after release", async () => {
		const { fixture, before, runner, a, run, runId } = await heldLaunch(), t1Head = fixture.git("rev-parse", integrationRef(runId));
		await expect(a.tool("herder_workflow", { mode: "stop" })).resolves.toMatchObject({ details: { launch: 1, status: "stopped", reused: 0, new: 2 } });
		expect([followUps(a), run.state().launches.get(1)?.settled?.status, fixture.git("rev-parse", integrationRef(runId)), a.snapshots.at(-1), lockOf(run)])
			.toEqual([[], "stopped", t1Head, { source: "herder", activities: [] }, expect.stringMatching(/^session-a#/)]);
		expectRuntimeViews(run); expectUntouched(fixture, before);

		const runnerB = new FakeRunner(rules()), b = openSession(fixture, runnerB, fixtures, { sessionId: "session-b" });
		await b.command(`resume ${runId}`);
		expect([b.lastNotice(), lockOf(run)]).toMatchObject([{ level: "error", text: expect.stringContaining(`Herder run ${runId} is in use`) }, expect.stringMatching(/^session-a#/)]);
		await expect(b.tool("herder_verify", {})).rejects.toThrow(/is in use/);

		await a.shutdown(); expect(lockOf(run)).toBeNull();
		const followUp = await relaunch(b, runId, join(run.paths.scripts, "1.js")), head = fixture.git("rev-parse", integrationRef(runId));
		expect([
			followUp.includes(`Herder launch 2 of run ${runId} completed.`), followUp.includes("Steps: 1 reused, 0 changed, 1 new."),
			lockOf(run), runnerB.callsMatching("Create greeting.txt"), runnerB.callsMatching("Document the greeting").length, runner.callsMatching("Create greeting.txt").length,
			run.state().launches.get(2)?.launched, fixture.git("log", "--format=%s", `${run.state().base}..${head}`).split("\n"), fixture.git("rev-parse", `${head}^`),
		]).toMatchObject([true, true, expect.stringMatching(/^session-b#/), [], 1, 1, { resumes: 1, head: run.state().base }, ["Document greeting", "Add greeting"], t1Head]);
		expectRuntimeViews(run); expectUntouched(fixture, before);

		await expect(b.tool("herder_verify", {})).resolves.toMatchObject({ details: { verdict: "met", head } });
		await expect(b.tool("herder_deliver", {})).resolves.toMatchObject({ details: { status: "delivered", mode: "series" } });
		expect([fixture.git("log", "--format=%s", `${before.head}..HEAD`).split("\n"), fixture.git("rev-parse", "HEAD^{tree}"), fixture.status(), run.state().status, b.statuses.has("herder")])
			.toEqual([["Document greeting", "Add greeting"], fixture.git("rev-parse", `${head}^{tree}`), "", "delivered", false]);
		expectCleanedUp(fixture, run);
	});

	it("resumes after mid-launch shutdown and takes over a lock only once its heartbeat is stale", async () => {
		const { fixture, before, a, run, runId } = await heldLaunch();
		await a.shutdown();
		expect([followUps(a), a.statuses.has("herder"), a.snapshots.at(-1), lockOf(run), run.state().launches.get(1)?.settled?.status, refsOf(fixture, runId).includes("/integration"), worktrees(fixture)])
			.toEqual([[], false, { source: "herder", activities: [] }, null, "stopped", true, [`worktree ${fixture.dir}`]]);
		expectUntouched(fixture, before);
		const runnerB = new FakeRunner(rules()), b = openSession(fixture, runnerB, fixtures, { sessionId: "session-b" });
		const followUp = await relaunch(b, runId, join(run.paths.scripts, "1.js"));
		expect([followUp.includes("Steps: 1 reused, 0 changed, 1 new."), runnerB.callsMatching("Create greeting.txt")]).toEqual([true, []]);
		await expect(b.tool("herder_verify", {})).resolves.toMatchObject({ details: { verdict: "met" } });
		await expect(b.tool("herder_deliver", { mode: "series" })).resolves.toMatchObject({ details: { status: "delivered" } });
		expect(fixture.git("log", "--format=%s", `${before.head}..HEAD`).split("\n")).toEqual(["Document greeting", "Add greeting"]);
		expectCleanedUp(fixture, run);

		const f2 = fixtures.create(), b2 = checkout(f2), r2 = new FakeRunner(rules());
		const sA = openSession(f2, r2, fixtures, { sessionId: "session-a" }), st = await startRun(sA, f2);
		await approve(sA, st);
		const sB = openSession(f2, r2, fixtures, { sessionId: "session-b" });
		await sB.command(`resume ${st.runId}`);
		expect([sB.lastNotice(), lockOf(st.run)]).toMatchObject([{ level: "error", text: expect.stringContaining("is in use") }, expect.stringMatching(/^session-a#/)]);
		const sC = openSession(f2, r2, fixtures, { sessionId: "session-c", lock: { now: () => new Date(Date.now() + LOCK_STALE_MS + 60_000) } });
		await sC.command(`resume ${st.runId}`);
		expect([sC.lastNotice(), lockOf(st.run)]).toMatchObject([{ level: "info", text: `Resumed Herder run ${st.runId}.` }, expect.stringMatching(/^session-c#/)]);
		await expect(sA.tool("herder_check", {})).rejects.toThrow(/lost run/);
		expect([sA.statuses.has("herder"), lockOf(st.run)]).toEqual([false, expect.stringMatching(/^session-c#/)]);
		expectUntouched(f2, b2);
	});
});

describe("end to end: abort and clean", () => {
	it("aborts a held launch, cleans the run, and starts a new one", async () => {
		const { fixture, before, a, run, runId } = await heldLaunch();
		await a.command("abort");
		expect([a.lastNotice(), run.state().status, run.state().finished, run.state().launches.get(1)?.settled?.status, followUps(a), refsOf(fixture, runId), lockOf(run), a.statuses.has("herder"), a.snapshots.at(-1), activeRun(fixture.commonDir)])
			.toMatchObject([{ level: "info", text: `Abandoned Herder run ${runId}.` }, "abandoned", { status: "abandoned", reason: "aborted by the user" }, "stopped", [], "", null, false, { source: "herder", activities: [] }, null]);
		expectCleanedUp(fixture, run); expectRuntimeViews(run); expectUntouched(fixture, before);
		await a.command(`clean ${runId}`);
		expect([a.lastNotice(), existsSync(run.paths.dir)]).toMatchObject([{ text: `Deleted 1 Herder run(s): ${runId}.` }, false]);

		const second = await startRun(a, fixture, "Second goal");
		expect(second.runId).not.toBe(runId);
		await a.command(`abort ${second.runId}`);
		expect(second.run.state().status).toBe("abandoned");
		await a.command("clean --finished");
		expect([a.lastNotice(), listRuns(fixture.commonDir)]).toMatchObject([{ text: `Deleted 1 Herder run(s): ${second.runId}.` }, []]);
		expectUntouched(fixture, before);
		const third = await startRun(a, fixture, "Third goal");
		expect([listRuns(fixture.commonDir), third.run.state().status, a.statuses.get("herder")]).toEqual([[third.runId], "drafting", "herder: drafting goal"]);
		expectUntouched(fixture, before);
	});
});
