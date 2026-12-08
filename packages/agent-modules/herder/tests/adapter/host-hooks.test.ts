import { describe, expect, it } from "vitest";
import { getHerderHostStop, readActiveDescendantsBySource, subscribeActiveDescendants } from "../../../runtime-registry.ts";
import { useGitFixtures } from "../support/git-fixture.ts";
import { harness, openAdapter, startAndApprove, type AdapterHarness } from "./harness.ts";

const fixtures = useGitFixtures();
const active = () => readActiveDescendantsBySource().herder;
const launch = (h: AdapterHarness) => h.tool("herder_workflow", { mode: "run", script: "await agent('work');" });
const startApprovedRun = async () => {
	const { fixture: repo, h } = openAdapter(fixtures, { options: { stopWaitMs: 2_000 } });
	return { repo, h, ...(await startAndApprove(h, repo, { viaTool: true, goal: "Host hook test" })) };
};

describe("Herder runtime-registry host hooks (RFC-008)", () => {
	it("publishes active launch count and stops an active launch via herderHostStop(herder_launch)", async () => {
		const { h, runId, run } = await startApprovedRun(), totals: number[] = [];
		const unsub = subscribeActiveDescendants((total) => totals.push(total));
		try {
			const hostStop = getHerderHostStop();
			expect([active(), typeof hostStop]).toEqual([0, "function"]);
			expect(await Promise.all([hostStop!({ kind: "herder_launch", runId }), hostStop!({ kind: "herder_launch", runId: "20260101-000000-0000" })])).toEqual([false, false]);
			await launch(h);
			expect([active(), totals.includes(1)]).toEqual([1, true]);
			expect([await hostStop!({ kind: "herder_launch", runId }), h.runtime().launches[0]?.stopped, active(), run.state().status]).toEqual([true, "stopped by host", 0, "approved"]);
		} finally { unsub(); }
	});

	it("aborts and abandons a Herder run via herderHostStop(herder_run) and cleans up on shutdown", async () => {
		const { h, runId, run } = await startApprovedRun();
		await launch(h);
		expect(active()).toBe(1);
		const hostStop = getHerderHostStop()!;
		expect([await hostStop({ kind: "herder_run", runId: "20260101-000000-0000" }), await hostStop({ kind: "herder_run", runId }), active(), run.state().status]).toEqual([false, true, 0, "abandoned"]);
		await h.shutdown();
		expect([getHerderHostStop(), active()]).toEqual([undefined, undefined]);
	});

	it("preserves root activeDescendants and herderHostStop when an in-process child Herder activates and shuts down", async () => {
		const { repo, h, runId } = await startApprovedRun();
		await launch(h);
		expect(active()).toBe(1);
		const child = harness({ cwd: repo.dir, sessionId: "child-session", options: { stopWaitMs: 2_000 } });
		for (const handler of child.handlers.get("session_start") ?? []) await handler({ type: "session_start" }, child.ctx);
		expect([active(), typeof getHerderHostStop()]).toEqual([1, "function"]);
		await child.shutdown();
		const hostStop = getHerderHostStop();
		expect([active(), typeof hostStop]).toEqual([1, "function"]);
		expect([await hostStop!({ kind: "herder_launch", runId }), h.runtime().launches[0]?.stopped, active()]).toEqual([true, "stopped by host", 0]);
	});
});
