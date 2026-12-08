import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deliver, type DeliverDeps, type DeliveryOutcome } from "../../src/deliver/deliver.ts";
import { createIntegrator } from "../../src/integrate/integrate.ts";
import { integrationRef } from "../../src/run/paths.ts";
import { openRun } from "../../src/run/store.ts";
import type { DeliveryMode, Vcs } from "../../src/types.ts";
import { isolateGitConfig } from "../support/env.ts";
import { FakeRunner } from "../support/fake-runner.ts";
import { checkout, type GitFixture, withGitFixture } from "../support/git-fixture.ts";
import { events, type Run, setupRun, stepCommit } from "../support/helpers.ts";

isolateGitConfig();

const MINE = "mine\n", THEIRS = "theirs\n", FILES = { "README.md": "# fixture\n", ".gitignore": "local.cfg\ncache/\n" };
async function verifiedRun(fixture: GitFixture, files: Record<string, string> = { "local.cfg": THEIRS }): Promise<Run & { head: string }> {
	const run = setupRun(fixture), source = stepCommit(run, run.base, { ".gitignore": "", ...files });
	const head = (await createIntegrator({ runId: run.runId, store: run.store, vcs: run.vcs, checks: [] }).integrate(source, { message: "feat: track the local files" })).head!;
	run.store.journal.append({ t: "verify.completed", head, checks: [], verdict: "met", criteria: [], verifierRan: false });
	return { ...run, head };
}
const reopened = (run: Run): Run => ({ ...run, store: openRun(run.fixture.commonDir, run.runId) });
async function attempt(run: Run, mode: DeliveryMode, options: { vcs?: Vcs; confirm?: () => boolean } = {}) {
	const summaries: string[] = [];
	const deps: DeliverDeps = {
		runId: run.runId, store: run.store, vcs: options.vcs ?? run.vcs, runner: new FakeRunner(), roles: new Map(), checks: run.checks, title: "Track the local files",
		async confirm(summary) { summaries.push(summary); return options.confirm ? options.confirm() : true; },
	};
	return { outcome: await deliver(deps, { mode }), summaries };
}
const snapshot = (fx: GitFixture) => ({ ...checkout(fx), local: existsSync(join(fx.dir, "local.cfg")) ? fx.read("local.cfg") : null });
const remove = (fx: GitFixture, path = "local.cfg") => rmSync(join(fx.dir, path), { recursive: true });
const expectRefused = async (run: Run, mode: DeliveryMode, expectedSnap: ReturnType<typeof snapshot>, expectedSummaries: number, opts?: { vcs?: Vcs; confirm?: () => boolean }) => {
	const r = await attempt(run, mode, opts);
	expect(r.outcome).toMatchObject({ status: "refused", mode, reason: expect.stringMatching(/local\.cfg/) });
	expect([r.summaries.length, snapshot(run.fixture)]).toEqual([expectedSummaries, expectedSnap]);
};
function expectDelivered(run: Run & { head: string }, outcome: DeliveryOutcome) {
	expect(outcome).toMatchObject({ status: "delivered", target: "main", tip: run.fixture.head() });
	expect([run.vcs.treeOf("HEAD"), run.fixture.read("local.cfg"), run.fixture.status(), events(run.store, "delivery.completed").length, reopened(run).store.state().status]).toEqual([run.vcs.treeOf(run.head), THEIRS, "", 1, "delivered"]);
	expect(events(run.store, "run.finished")).toMatchObject([{ status: "delivered" }]);
}

describe("delivery over a file the checkout ignores", () => {
	it.each(["series", "squash"] as const)("%s: refuses before/during/after check, preserves file, and delivers once removed", async (mode) => {
		await withGitFixture(async (fx) => {
			const run = await verifiedRun(fx); fx.write("local.cfg", MINE);
			const before = snapshot(fx);
			expect(before).toMatchObject({ status: "!! local.cfg", head: run.base, local: MINE });
			await expectRefused(run, mode, before, 0);
			remove(fx);
			await expectRefused(run, mode, before, 1, { confirm: () => { fx.write("local.cfg", MINE); return true; } });
			expect([events(run.store, "delivery.started"), run.store.state().finished, run.vcs.readRef(integrationRef(run.runId))]).toEqual([[], undefined, run.head]);
			remove(fx);
			expectDelivered(run, (await attempt(run, mode)).outcome);
		}, FILES);
		await withGitFixture(async (fx) => {
			const run = await verifiedRun(fx), expected = { ...snapshot(fx), status: "!! local.cfg", local: MINE };
			const late: Vcs = { ...run.vcs, fastForward(c) { fx.write("local.cfg", MINE); run.vcs.fastForward(c); } };
			await expectRefused(run, mode, expected, 1, { vcs: late });
			expect([events(run.store, "delivery.started").length, events(run.store, "delivery.completed"), run.store.state().finished]).toEqual([1, [], undefined]);
			await expectRefused(reopened(run), mode, expected, 0);
			remove(fx);
			const retry = await attempt(reopened(run), mode);
			expect(retry.summaries).toHaveLength(1);
			expectDelivered(run, retry.outcome);
		}, FILES);
	});

	it("handles file-vs-dir collisions, >10 ignored files truncation, and uncommitted apply failures", async () => {
		await withGitFixture(async (fx) => {
			const run = await verifiedRun(fx, { "local.cfg/inner.txt": THEIRS }); fx.write("local.cfg", MINE);
			const before = snapshot(fx), { outcome, summaries } = await attempt(run, "series");
			expect(outcome).toMatchObject({ status: "refused", reason: expect.stringMatching(/local\.cfg/) });
			expect([outcome.reason!.includes("inner.txt"), summaries, snapshot(fx)]).toEqual([false, [], before]);
		}, FILES);
		await withGitFixture(async (fx) => {
			const names = Array.from({ length: 12 }, (_, i) => `cache/${String(i).padStart(2, "0")}.txt`);
			const run = await verifiedRun(fx, Object.fromEntries(names.map((n) => [n, THEIRS])));
			for (const n of names) fx.write(n, MINE); fx.write("cache/other.txt", MINE);
			const { outcome, summaries } = await attempt(run, "series");
			expect([outcome.status, summaries, fx.head(), names.map((n) => fx.read(n)), names.slice(0, 10).every((n) => outcome.reason!.includes(n)), [...names.slice(10), "cache/other.txt"].some((n) => outcome.reason!.includes(n))])
				.toEqual(["refused", [], run.base, names.map(() => MINE), true, false]);
			expect(outcome.reason).toMatch(/and 2 more/);
			remove(fx, "cache");
			expect((await attempt(run, "series")).outcome).toMatchObject({ status: "delivered", tip: run.head });
			expect(fx.read(names[11]!)).toBe(THEIRS);
		}, FILES);
		await withGitFixture(async (fx) => {
			const run = await verifiedRun(fx); fx.write("local.cfg", MINE);
			const before = snapshot(fx);
			await expect(attempt(run, "uncommitted")).rejects.toThrow(/local\.cfg: already exists/);
			expect([snapshot(fx), events(run.store, "delivery.completed"), run.store.state().finished]).toEqual([before, [], undefined]);
			remove(fx);
			expect((await attempt(reopened(run), "uncommitted")).outcome).toMatchObject({ status: "delivered", mode: "uncommitted", target: fx.dir });
			expect([fx.head(), fx.read("local.cfg"), fx.status().split("\n").sort(), reopened(run).store.state().status]).toEqual([run.base, THEIRS, [" M .gitignore", "?? local.cfg"], "delivered"]);
		}, FILES);
	});
});
