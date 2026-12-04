import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
	getHerderHostStop,
	readActiveDescendantsBySource,
	subscribeActiveDescendants,
} from "../../../runtime-registry.ts";
import { openRun } from "../../src/run/store.ts";
import { createGitFixture } from "../support/git-fixture.ts";
import { harness, VALID_GOAL } from "./harness.ts";

describe("Herder runtime-registry host hooks (RFC-008)", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		while (cleanups.length) await cleanups.pop()!();
	});

	async function startApprovedRun() {
		const repo = createGitFixture();
		cleanups.push(repo.cleanup);
		const h = harness({ cwd: repo.dir, options: { stopWaitMs: 2_000 } });
		cleanups.push(() => h.shutdown());
		const started = await h.tool("herder_run", { action: "start", goal: "Host hook test" });
		const runId = started.details.runId as string;
		const run = openRun(repo.commonDir, runId);
		writeFileSync(run.paths.goal, VALID_GOAL, "utf8");
		await h.tool("herder_run", { action: "approve_goal", runId });
		return { repo, h, runId, run };
	}

	it("publishes active launch count and stops an active launch via herderHostStop(herder_launch)", async () => {
		const { h, runId, run } = await startApprovedRun();
		const totals: number[] = [];
		const unsub = subscribeActiveDescendants((total) => totals.push(total));
		try {
			expect(readActiveDescendantsBySource().herder).toBe(0);
			const hostStop = getHerderHostStop();
			expect(hostStop).toBeTypeOf("function");

			// Stopping when no launch is active returns false.
			expect(await hostStop!({ kind: "herder_launch", runId })).toBe(false);
			expect(await hostStop!({ kind: "herder_launch", runId: "20260101-000000-0000" })).toBe(false);

			// Start background launch -> activeDescendants increments to 1.
			await h.tool("herder_workflow", { mode: "run", script: "await agent('work');" });
			expect(readActiveDescendantsBySource().herder).toBe(1);
			expect(totals).toContain(1);

			// Stop launch via host hook -> launch stops, active count returns to 0, run stays active (not abandoned).
			expect(await hostStop!({ kind: "herder_launch", runId })).toBe(true);
			expect(h.runtime().launches[0]?.stopped).toBe("stopped by host");
			expect(readActiveDescendantsBySource().herder).toBe(0);
			expect(run.state().status).toBe("approved");
		} finally {
			unsub();
		}
	});

	it("aborts and abandons a Herder run via herderHostStop(herder_run) and cleans up on shutdown", async () => {
		const { h, runId, run } = await startApprovedRun();
		await h.tool("herder_workflow", { mode: "run", script: "await agent('work');" });
		expect(readActiveDescendantsBySource().herder).toBe(1);

		const hostStop = getHerderHostStop()!;
		expect(await hostStop({ kind: "herder_run", runId: "20260101-000000-0000" })).toBe(false);
		expect(await hostStop({ kind: "herder_run", runId })).toBe(true);

		expect(readActiveDescendantsBySource().herder).toBe(0);
		expect(run.state().status).toBe("abandoned");

		await h.shutdown();
		expect(getHerderHostStop()).toBeUndefined();
		expect(readActiveDescendantsBySource().herder).toBeUndefined();
	});

	it("preserves root activeDescendants and herderHostStop when an in-process child Herder activates and shuts down", async () => {
		const { repo, h, runId } = await startApprovedRun();
		await h.tool("herder_workflow", { mode: "run", script: "await agent('work');" });
		expect(readActiveDescendantsBySource().herder).toBe(1);

		// Simulate an in-process child subagent with `extensions: true` activating Herder.
		const child = harness({ cwd: repo.dir, sessionId: "child-session", options: { stopWaitMs: 2_000 } });
		for (const handler of child.handlers.get("session_start") ?? []) {
			await handler({ type: "session_start" }, child.ctx);
		}
		expect(readActiveDescendantsBySource().herder).toBe(1);
		expect(getHerderHostStop()).toBeTypeOf("function");

		// Child shuts down without touching Herder: root's count and stop hook must survive intact.
		await child.shutdown();
		expect(readActiveDescendantsBySource().herder).toBe(1);
		const hostStop = getHerderHostStop();
		expect(hostStop).toBeTypeOf("function");

		expect(await hostStop!({ kind: "herder_launch", runId })).toBe(true);
		expect(h.runtime().launches[0]?.stopped).toBe("stopped by host");
		expect(readActiveDescendantsBySource().herder).toBe(0);
	});
});
