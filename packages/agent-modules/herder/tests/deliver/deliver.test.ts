import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acceptCuration } from "../../src/deliver/curate.ts";
import { cleanupRun, curatedRef, deliver, type DeliverDeps, type DeliveryRequest } from "../../src/deliver/deliver.ts";
import { createIntegrator } from "../../src/integrate/integrate.ts";
import { integrationRef, runPaths, worktreePath } from "../../src/run/paths.ts";
import { openRun } from "../../src/run/store.ts";
import type { CheckSpec, RoleDefinition, Vcs } from "../../src/types.ts";
import { hasHerderTrailer } from "../../src/vcs/git.ts";
import { isolateGitConfig } from "../support/env.ts";
import { FakeRunner, type FakeRule, fakeRole } from "../support/fake-runner.ts";
import { checkout, type GitFixture, withGitFixture } from "../support/git-fixture.ts";
import { check, events, listWorktrees, refsOf, type Run, setupRun, stepCommit, until } from "../support/helpers.ts";

isolateGitConfig();

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const OLD = "a line long enough\nfor rename detection\nto find it\n";
const roles: ReadonlyMap<string, RoleDefinition> = new Map([["curator", fakeRole("curator")]]);

async function verifiedRun(fixture: GitFixture, checks = [check("ok", "true")]): Promise<Run & { head: string }> {
	const run = setupRun(fixture, checks), integ = createIntegrator({ runId: run.runId, store: run.store, vcs: run.vcs, checks });
	for (const name of ["a", "b"]) {
		const source = stepCommit(run, run.vcs.readRef(integrationRef(run.runId))!, { [`${name}.txt`]: `${name}\n` });
		expect((await integ.integrate(source, { message: `feat: add ${name}`, task: `T-${name}` })).status).toBe("integrated");
	}
	const head = run.vcs.readRef(integrationRef(run.runId))!;
	run.store.journal.append({ t: "verify.completed", head, checks: [], verdict: "met", criteria: [], verifierRan: false });
	return { ...run, head };
}
const withVerified = (fn: (run: Run & { head: string }) => Promise<void>, checks?: CheckSpec[]) => withGitFixture(async (fx) => fn(await verifiedRun(fx, checks)));
async function verifiedEdit(fixture: GitFixture, edit: (dir: string) => void): Promise<Run & { head: string }> {
	const run = setupRun(fixture), path = worktreePath(fixture.commonDir, run.runId, "edit");
	run.vcs.addWorktree(path, run.base); edit(path);
	const source = run.vcs.snapshot(path, "edit", run.base)!;
	run.vcs.removeWorktree(path);
	const head = (await createIntegrator({ runId: run.runId, store: run.store, vcs: run.vcs, checks: [] }).integrate(source, { message: "feat: edit" })).head!;
	run.store.journal.append({ t: "verify.completed", head, checks: [], verdict: "met", criteria: [], verifierRan: false });
	return { ...run, head };
}

class Crash extends Error {}
const crashing = (vcs: Vcs, method: "fastForward" | "applyDiff" | "updateRef", before = false): Vcs => {
	const real = vcs[method] as (...args: unknown[]) => void;
	return { ...vcs, [method](...args: unknown[]) { if (method === "updateRef" && !String(args[0]).startsWith("refs/heads/")) return real(...args); if (!before) real(...args); throw new Crash(method); } };
};
const reopened = (run: Run): Run => ({ ...run, store: openRun(run.fixture.commonDir, run.runId) });
interface Options { runner?: FakeRunner; confirm?: (summary: string) => boolean | Promise<boolean>; vcs?: Vcs; signal?: AbortSignal }
const run_ = (run: Run, request: DeliveryRequest, options: Options = {}) => {
	const summaries: string[] = [];
	const deps: DeliverDeps = {
		runId: run.runId, store: run.store, vcs: options.vcs ?? run.vcs, signal: options.signal, runner: options.runner ?? new FakeRunner(), roles, checks: run.checks, title: "Add a and b",
		async confirm(summary) { summaries.push(summary); return options.confirm ? options.confirm(summary) : true; },
	};
	return deliver(deps, request).then((outcome) => ({ outcome, summaries }));
};
const refused = async (run: Run, mode: DeliveryRequest["mode"], reason: RegExp, opts?: Options) => {
	const r = await run_(run, { mode }, opts);
	expect(r.outcome).toMatchObject({ status: "refused", reason: expect.stringMatching(reason) });
	return r;
};
const userCommit = (fx: GitFixture, files: Record<string, string> = { "user.txt": "u\n" }) => fx.commit("user work", files);
const completed = (run: Run) => events(run.store, "delivery.completed");
const expectCleanedUp = (run: Run) => expect([refsOf(run.fixture, run.runId), existsSync(runPaths(run.fixture.commonDir, run.runId).worktrees), listWorktrees(run.fixture).length, existsSync(run.store.paths.journal)]).toEqual(["", false, 1, true]);
const noTrailers = (run: Run, commits: string[]) => { for (const c of commits) expect(hasHerderTrailer(run.vcs.message(c))).toBe(false); };
const curator = (opts: { message?: string; extra?: Record<string, string>; merge?: boolean; fail?: boolean } = {}): FakeRule => ({
	match: "Curate", role: "curator", ...(opts.fail ? { fail: "fatal" as const } : {}),
	edit(cwd, req) {
		const head = /Head \(reproduce this tree exactly\): ([0-9a-f]+)/.exec(req.prompt)![1]!;
		gitIn(cwd, "restore", `--source=${head}`, "--staged", "--worktree", ".");
		for (const [f, c] of Object.entries(opts.extra ?? {})) writeFileSync(join(cwd, f), c);
		gitIn(cwd, "add", "-A"); gitIn(cwd, "commit", "-q", "-m", opts.message ?? "feat: add a and b");
		if (opts.merge) { const side = gitIn(cwd, "commit-tree", "-p", "HEAD~1", "-m", "side", gitIn(cwd, "rev-parse", "HEAD~1^{tree}")); gitIn(cwd, "merge", "-q", "--no-ff", "-m", "merge", side); }
	},
});

describe("deliver", () => {
	it("series: honours decline, fast-forwards trailer-free commits, journals, and cleans up", () => withVerified(async (run) => {
		const fx = run.fixture, before = checkout(fx);
		expect((await run_(run, { mode: "series" }, { confirm: () => false })).outcome.status).toBe("cancelled");
		expect([checkout(fx), completed(run), run.vcs.readRef(integrationRef(run.runId)), run.store.state().finished]).toEqual([before, [], run.head, undefined]);
		let during: ReturnType<typeof checkout> | undefined;
		const { outcome, summaries } = await run_(run, { mode: "series" }, { confirm: () => { during = checkout(fx); return true; } });
		expect([during, fx.head(), fx.git("symbolic-ref", "--short", "HEAD"), run.vcs.treeOf("HEAD"), fx.status(), run.store.state().status]).toEqual([before, run.head, "main", run.vcs.treeOf(run.head), "", "delivered"]);
		expect(outcome).toMatchObject({ status: "delivered", mode: "series", target: "main", tip: run.head, curated: false });
		expect(summaries[0]).toMatch(/series to main/); expect(summaries[0]).toMatch(/feat: add a[\s\S]*feat: add b/);
		expect(summaries[0]).toMatch(/Changes:\n a\.txt +\| +1 \+\n b\.txt +\| +1 \+\n 2 files changed, 2 insertions\(\+\)/);
		const delivered = run.vcs.revList(`${run.base}..HEAD`);
		expect(delivered.map((c) => run.vcs.message(c).trim())).toEqual(["feat: add a", "feat: add b"]);
		noTrailers(run, delivered);
		expect(completed(run)).toMatchObject([{ mode: "series", target: "main", tip: run.head, commits: delivered, curated: false }]);
		expect(completed(run)[0]?.rebasedOnto).toBeUndefined();
		expect(events(run.store, "run.finished")).toMatchObject([{ status: "delivered" }]);
		expectCleanedUp(run);
	}));

	it("refuses dirty/detached/mid-confirm changes, unverified/stale heads, and Herder trailers", async () => {
		await withVerified(async (run) => {
			const fx = run.fixture; fx.write("scratch.txt", "x\n");
			const before = checkout(fx);
			for (const mode of ["series", "squash", "uncommitted"] as const) await refused(run, mode, /uncommitted or untracked/);
			expect(checkout(fx)).toEqual(before); fx.git("clean", "-fq");
			fx.git("checkout", "-q", "--detach"); await refused(run, "series", /detached HEAD/); fx.git("checkout", "-q", "main");
			await refused(run, "series", /switched from main to other/, { confirm: () => { fx.git("checkout", "-q", "-b", "other"); return true; } });
			expect(fx.head()).toBe(run.base); fx.git("checkout", "-q", "main");
			await refused(run, "series", /uncommitted/, { confirm: () => { fx.write("late.txt", "x\n"); return true; } });
			expect([fx.head(), events(run.store, "delivery.completed")]).toEqual([run.base, []]);
		});
		await withGitFixture(async (fx) => {
			const run = setupRun(fx), integ = createIntegrator({ runId: run.runId, store: run.store, vcs: run.vcs, checks: [] });
			const first = await integ.integrate(stepCommit(run, run.base, { "a.txt": "a\n" }), { message: "a" });
			await refused(run, "series", /not been verified/);
			run.store.journal.append({ t: "verify.completed", head: first.head!, checks: [], verdict: "not_met", criteria: [], verifierRan: true });
			await refused(run, "series", /verdict is not_met/);
			run.store.journal.append({ t: "verify.completed", head: first.head!, checks: [], verdict: "met", criteria: [], verifierRan: true });
			await integ.integrate(stepCommit(run, first.head!, { "b.txt": "b\n" }), { message: "b" });
			await refused(run, "series", /verify again/);
			expect(fx.head()).toBe(run.base);
		});
		await withVerified(async (run) => {
			const marked = run.vcs.commitTree(run.vcs.treeOf(run.head), [run.base], "feat: add a and b\n\nHerder-Step: s-0\n");
			run.vcs.updateRef(integrationRef(run.runId), marked);
			run.store.journal.append({ t: "verify.completed", head: marked, checks: [], verdict: "met", criteria: [], verifierRan: false });
			const before = checkout(run.fixture);
			for (const mode of ["series", "branch"] as const) expect((await refused(run, mode, /Herder trailer/)).summaries).toEqual([]);
			expect(checkout(run.fixture)).toEqual(before);
		}, []);
	});

	it("replays onto a moved branch with checks, and refuses replay check failures or conflicts", async () => {
		await withVerified(async (run) => {
			const fx = run.fixture, moved = userCommit(fx), { outcome, summaries } = await run_(run, { mode: "series" }), delivered = run.vcs.revList(`${moved}..HEAD`), tip = fx.head();
			expect(outcome).toMatchObject({ status: "delivered", rebasedOnto: moved }); expect(summaries[0]).toMatch(/replayed onto/);
			expect([run.vcs.parentsOf(delivered[0]!), delivered.map((c) => run.vcs.message(c).trim()), ["a.txt", "b.txt", "user.txt"].every((f) => existsSync(join(fx.dir, f)))]).toEqual([[moved], ["feat: add a", "feat: add b"], true]);
			noTrailers(run, delivered);
			expect(events(run.store, "check.completed").filter((e) => e.purpose === "deliver").map((e) => [e.checkId, e.commit, e.exitCode])).toEqual([["ok", tip, 0], ["has-user", tip, 0]]);
			expect(completed(run)[0]).toMatchObject({ tip, rebasedOnto: moved, commits: delivered, checks: [{ id: "ok", passed: true }, { id: "has-user", passed: true }] });
			expectCleanedUp(run);
		}, [check("ok", "true"), check("has-user", "test -f user.txt", false)]);
		await withVerified(async (run) => {
			userCommit(run.fixture);
			const before = checkout(run.fixture), { summaries } = await refused(run, "series", /checks failed.*no-user/);
			expect([summaries, checkout(run.fixture), existsSync(worktreePath(run.fixture.commonDir, run.runId, "deliver"))]).toEqual([[], before, false]);
		}, [check("no-user", "test ! -f user.txt")]);
		await withVerified(async (run) => {
			userCommit(run.fixture, { "a.txt": "theirs\n" }); const before = checkout(run.fixture);
			expect([(await refused(run, "series", /mode "branch"/)).outcome.conflicts, checkout(run.fixture)]).toEqual([["a.txt"], before]);
		});
	});

	it("branch: delivers without replaying, tolerates dirty/conflicting checkouts, and refuses existing branch", async () => {
		await withVerified(async (run) => {
			const fx = run.fixture; fx.git("checkout", "-q", "-b", "other"); fx.commit("user work", { "a.txt": "theirs\n" });
			const before = checkout(fx), { outcome, summaries } = await run_(run, { mode: "branch" }), commits = run.vcs.revList(`${run.base}..${run.head}`);
			expect(outcome).toMatchObject({ status: "delivered", target: `herder/${run.runId}`, tip: run.head, commits });
			expect([outcome.rebasedOnto, summaries[0]!.includes("replayed"), fx.git("rev-parse", `refs/heads/herder/${run.runId}`), events(run.store, "check.completed").filter((e) => e.purpose === "deliver"), { ...checkout(fx), branches: before.branches }]).toEqual([undefined, false, run.head, [], before]);
			expect(events(run.store, "delivery.completed")[0]).toMatchObject({ mode: "branch", tip: run.head, commits });
			expectCleanedUp(run);
		});
		await withVerified(async (run) => {
			const fx = run.fixture; fx.git("branch", `herder/${run.runId}`);
			await refused(run, "branch", /already exists/);
			fx.git("branch", "-D", `herder/${run.runId}`); fx.write("dirty.txt", "mine\n");
			const before = checkout(fx);
			expect((await run_(run, { mode: "branch" })).outcome).toMatchObject({ status: "delivered", target: `herder/${run.runId}`, tip: run.head });
			expect([fx.git("rev-parse", `refs/heads/herder/${run.runId}`), { ...checkout(fx), branches: before.branches }]).toEqual([run.head, before]);
			expectCleanedUp(run);
		});
	});

	it("squash and uncommitted: deliver clean, empty-diff, moved-HEAD, and complex file changes", async () => {
		await withVerified(async (run) => {
			const fx = run.fixture; expect((await run_(run, { mode: "squash" })).outcome.status).toBe("delivered");
			expect([run.vcs.revList(`${run.base}..HEAD`), run.vcs.message("HEAD"), run.vcs.treeOf("HEAD")]).toEqual([[fx.head()], "Add a and b\n", run.vcs.treeOf(run.head)]);
			expect(completed(run)[0]).toMatchObject({ mode: "squash", commits: [fx.head()], tip: fx.head() }); expectCleanedUp(run);
		});
		await withVerified(async (run) => {
			const moved = run.fixture.commit("user did it", { "a.txt": "a\n", "b.txt": "b\n" });
			expect((await run_(run, { mode: "squash" })).outcome).toMatchObject({ status: "delivered", tip: moved, commits: [], rebasedOnto: moved });
			expect(run.fixture.head()).toBe(moved); expect(completed(run)).toMatchObject([{ mode: "squash", tip: moved, commits: [] }]); expectCleanedUp(run);
		});
		await withVerified(async (run) => {
			const fx = run.fixture; expect((await run_(run, { mode: "uncommitted" })).outcome).toMatchObject({ status: "delivered", target: fx.dir });
			expect([fx.head(), fx.git("diff", "--cached", "--name-only"), fx.status().split("\n").sort(), fx.read("a.txt")]).toEqual([run.base, "", ["?? a.txt", "?? b.txt"], "a\n"]); expectCleanedUp(run);
		});
		await withVerified(async (run) => {
			const fx = run.fixture, moved = userCommit(fx);
			expect((await run_(run, { mode: "uncommitted" })).outcome).toMatchObject({ status: "delivered", rebasedOnto: moved });
			expect([fx.head(), fx.status().split("\n").sort(), fx.read("user.txt")]).toEqual([moved, ["?? a.txt", "?? b.txt"], "u\n"]); expectCleanedUp(run);
		});
		await withGitFixture(async (fx) => {
			const run = await verifiedEdit(fx, (dir) => { writeFileSync(join(dir, "keep.txt"), "kept, changed\n"); gitIn(dir, "mv", "old.txt", "new.txt"); writeFileSync(join(dir, "bin.dat"), Buffer.from([0, 1, 2, 255, 0])); chmodSync(join(dir, "run.sh"), 0o755); gitIn(dir, "rm", "-q", "gone.txt"); });
			expect((await run_(run, { mode: "uncommitted" })).outcome).toMatchObject({ status: "delivered", commits: [] });
			expect([fx.head(), fx.git("diff", "--cached", "--name-only"), fx.status().split("\n").sort(), fx.read("keep.txt"), fx.read("new.txt"), [...readFileSync(join(fx.dir, "bin.dat"))], statSync(join(fx.dir, "run.sh")).mode & 0o100])
				.toEqual([run.base, "", [" D gone.txt", " D old.txt", " M keep.txt", " M run.sh", "?? bin.dat", "?? new.txt"], "kept, changed\n", OLD, [0, 1, 2, 255, 0], 0o100]);
			fx.git("add", "-A"); expect(fx.git("write-tree")).toBe(run.vcs.treeOf(run.head)); expectCleanedUp(run);
		}, { "README.md": "# fixture\n", "keep.txt": "keep\n", "old.txt": OLD, "gone.txt": "bye\n", "run.sh": "#!/bin/sh\necho hi\n" });
	});

	it("handles pre-journaled delivery, cleanup warnings, and cleanupRun isolation", async () => {
		await withVerified(async (run) => {
			const fx = run.fixture; fx.git("merge", "--ff-only", "-q", run.head);
			const commits = run.vcs.revList(`${run.base}..${run.head}`);
			run.store.journal.append({ t: "delivery.completed", mode: "series", target: "main", tip: run.head, commits, curated: false });
			const before = checkout(fx), { outcome, summaries } = await run_(reopened(run), { mode: "squash" });
			expect([summaries, checkout(fx), completed(run).length]).toEqual([[], before, 1]);
			expect(outcome).toMatchObject({ status: "delivered", mode: "series", tip: run.head, commits });
			expect(events(run.store, "run.finished")).toMatchObject([{ status: "delivered" }]); expectCleanedUp(run);
		});
		await withVerified(async (run) => {
			const { outcome } = await run_(run, { mode: "series" }, { vcs: { ...run.vcs, deleteRefs() { throw new Error("disk on fire"); } } });
			expect(outcome).toMatchObject({ status: "delivered", tip: run.head, warning: expect.stringMatching(/disk on fire/) });
			expect([run.fixture.head(), existsSync(runPaths(run.fixture.commonDir, run.runId).worktrees)]).toEqual([run.head, false]);
			expect(events(run.store, "run.finished")).toMatchObject([{ status: "delivered" }]);
		});
		await withVerified(async (run) => {
			const unrelated = "refs/herder/20260101-000000-ffff/base";
			run.vcs.updateRef(`refs/herder/${run.runId}/steps/s-0`, run.head); run.vcs.addWorktree(worktreePath(run.fixture.commonDir, run.runId, "s-0"), run.head); run.vcs.updateRef(unrelated, run.base);
			cleanupRun(run.vcs, run.fixture.commonDir, run.runId); expectCleanedUp(run);
			expect([run.vcs.readRef(unrelated), run.fixture.status()]).toEqual([run.base, ""]);
		});
	});

	it.each([["series", "fastForward", 2], ["squash", "fastForward", 1], ["uncommitted", "applyDiff", 0], ["branch", "updateRef", 2]] as const)("crash after write (%s): records written delivery without writing again", (mode, method, commitCount) => withVerified(async (run) => {
		const fx = run.fixture;
		await expect(run_(run, { mode }, { vcs: crashing(run.vcs, method) })).rejects.toBeInstanceOf(Crash);
		const [started] = events(run.store, "delivery.started");
		expect(started).toMatchObject({ mode, onto: run.base });
		expect([started!.commits.length, completed(run)]).toEqual([commitCount, []]);
		const written = checkout(fx), { outcome, summaries } = await run_(reopened(run), { mode }), tip = mode === "squash" ? fx.head() : started!.tip;
		expect([summaries, checkout(fx), completed(run)[0]?.rebasedOnto]).toEqual([[], written, undefined]);
		expect(outcome).toMatchObject({ status: "delivered", mode, target: started!.target, tip, commits: started!.commits });
		expect(completed(run)).toMatchObject([{ mode, target: started!.target, tip, commits: started!.commits }]);
		expect(events(run.store, "run.finished")).toMatchObject([{ status: "delivered" }]);
		expectCleanedUp(run);
	}));

	it.each([
		["series replay written", "series", "series", "fastForward", false, "before"],
		["series unwritten", "series", "series", "fastForward", true, "none"],
		["series unwritten + user -> branch", "series", "branch", "fastForward", true, "after"],
		["series unwritten + user -> series", "series", "series", "fastForward", true, "after"],
		["squash written + user", "squash", "squash", "fastForward", false, "after"],
		["squash unwritten + user", "squash", "squash", "fastForward", true, "after"],
		["uncommitted unwritten + user", "uncommitted", "uncommitted", "applyDiff", true, "after"],
	] as const)("crash recovery: %s", (_label, crashMode, retryMode, method, beforeCrash, uc) => withVerified(async (run) => {
		const fx = run.fixture, moved = uc === "before" ? userCommit(fx) : undefined;
		await expect(run_(run, { mode: crashMode }, { vcs: crashing(run.vcs, method, beforeCrash) })).rejects.toBeInstanceOf(Crash);
		if (beforeCrash) expect(fx.head()).toBe(run.base);
		const [started] = events(run.store, "delivery.started"), user = uc === "after" ? userCommit(fx) : undefined;
		const { outcome, summaries } = await run_(reopened(run), { mode: retryMode });
		expect(summaries).toHaveLength(beforeCrash ? 1 : 0);
		if (!beforeCrash && uc === "before") {
			const tip = fx.head(), commits = run.vcs.revList(`${moved}..${tip}`);
			expect(commits).toHaveLength(2);
			expect(outcome).toMatchObject({ status: "delivered", tip, commits, rebasedOnto: moved, checks: [{ id: "ok", commit: tip, passed: true }] });
			expect(completed(run)).toMatchObject([{ tip, commits, rebasedOnto: moved, checks: [{ id: "ok", passed: true }] }]);
		} else if (!beforeCrash) {
			expect(outcome).toMatchObject({ status: "delivered", tip: started!.tip, commits: [started!.tip] });
			expect(completed(run)).toMatchObject([{ tip: started!.tip, commits: [started!.tip] }]);
		} else if (!user) {
			expect(outcome).toMatchObject({ status: "delivered", tip: run.head });
			expect([fx.head(), completed(run).length]).toEqual([run.head, 1]);
		} else if (retryMode === "branch") {
			expect(outcome).toMatchObject({ status: "delivered", mode: "branch", tip: run.head });
			expect(fx.head()).toBe(user); expect(completed(run)).toMatchObject([{ mode: "branch" }]);
		} else if (retryMode === "uncommitted") {
			expect(outcome).toMatchObject({ status: "delivered", rebasedOnto: user }); expect(fx.read("a.txt")).toBe("a\n");
		} else {
			expect(outcome).toMatchObject({ status: "delivered", mode: retryMode, rebasedOnto: user, tip: fx.head() });
			if (retryMode === "squash") expect(run.vcs.parentsOf(fx.head())).toEqual([user]);
			expect(completed(run)).toMatchObject([{ mode: retryMode }]);
		}
	}));

	it.each([
		["series retry when HEAD left the line", "series", "fastForward", true, /interrupted/, (r: Run) => r.fixture.git("reset", "-q", "--hard", r.base), (fx: GitFixture) => { userCommit(fx); }],
		["squash when branch holds different commit with same tree", "squash", "fastForward", false, /interrupted/, (r: Run) => r.fixture.git("commit", "-q", "--amend", "-m", "reworded")],
		["uncommitted unwritten with other checkout changes", "uncommitted", "applyDiff", true, /other changes/, (r: Run) => r.fixture.write("a.txt", "something else\n")],
		["uncommitted moved HEAD with dirty checkout", "uncommitted", "applyDiff", true, /interrupted/, (r: Run) => { userCommit(r.fixture); r.fixture.write("user.txt", "v\n"); }],
		["branch pointing elsewhere", "branch", "updateRef", true, /interrupted/, (r: Run) => r.fixture.git("branch", `herder/${r.runId}`, r.base)],
	] as Array<[string, DeliveryRequest["mode"], "fastForward" | "applyDiff" | "updateRef", boolean, RegExp, (run: Run) => void, ((fx: GitFixture) => void)?]>)("crash refusal: %s", (_label, mode, method, beforeCrash, reason, mutate, preCrash) => withVerified(async (run) => {
		preCrash?.(run.fixture);
		await expect(run_(run, { mode }, { vcs: crashing(run.vcs, method, beforeCrash) })).rejects.toBeInstanceOf(Crash);
		mutate(run);
		const before = checkout(run.fixture), { summaries } = await refused(reopened(run), mode, reason);
		expect([summaries, checkout(run.fixture), completed(run), run.vcs.readRef(integrationRef(run.runId))]).toEqual([[], before, [], run.head]);
	}));

	it("curation: delivers accepted curation, checks acceptCuration invariants, and aborts cleanly", async () => {
		await withVerified(async (run) => {
			const runner = new FakeRunner([curator()]); let pinned: string | null = null;
			const { outcome, summaries } = await run_(run, { mode: "series", curate: true }, { runner, confirm: () => { pinned = run.vcs.readRef(curatedRef(run.runId)); return true; } });
			expect([pinned, runner.calls.length]).toEqual([run.fixture.head(), 1]);
			expect(runner.calls[0]!.prompt).toMatch(/feat: add a[\s\S]*feat: add b/); expect(summaries[0]).toMatch(/curated series/);
			expect(outcome).toMatchObject({ status: "delivered", curated: true });
			const delivered = run.vcs.revList(`${run.base}..HEAD`);
			expect([delivered.map((c) => run.vcs.message(c).trim()), run.vcs.treeOf("HEAD")]).toEqual([["feat: add a and b"], run.vcs.treeOf(run.head)]);
			expect(completed(run)[0]).toMatchObject({ curated: true, commits: delivered });
			expectCleanedUp(run);
		});
		await withVerified(async (run) => {
			const tree = run.vcs.treeOf(run.head);
			expect(acceptCuration(run.vcs, run.base, run.head, run.vcs.commitTree(tree, [run.base], "feat: all"))).toEqual({ ok: true });
			expect(acceptCuration(run.vcs, run.base, run.head, run.base).ok).toBe(false);
			expect(acceptCuration(run.vcs, run.base, run.head, run.vcs.commitTree(tree, [run.base], "feat: all\n\nHerder-Fingerprint: x")).reason).toMatch(/trailer/);
			expect(acceptCuration(run.vcs, run.base, run.head, run.vcs.commitTree(tree, [], "orphan")).reason).toMatch(/descend/);
			expect(acceptCuration(run.vcs, run.base, run.head, run.vcs.commitTree(run.vcs.treeOf(run.base), [run.base], "nothing")).reason).toMatch(/tree differs/);
			const ac = new AbortController(), runner = new FakeRunner([{ match: "Curate", role: "curator", hang: true }]);
			const pending = run_(run, { mode: "series", curate: true }, { runner, signal: ac.signal });
			await until(() => runner.calls.length > 0); ac.abort();
			await expect(pending).rejects.toThrow("aborted");
			expect([existsSync(worktreePath(run.fixture.commonDir, run.runId, "curate")), run.vcs.readRef(curatedRef(run.runId)), run.fixture.head(), events(run.store, "delivery.started")]).toEqual([false, null, run.base, []]);
		});
	});

	it.each([
		["changes the tree", curator({ extra: { "extra.txt": "x\n" } }), /tree differs/],
		["leaves a Herder trailer", curator({ message: "feat: add a and b\n\nHerder-Step: s-0" }), /Herder trailer/],
		["creates a merge", curator({ merge: true }), /merge/], ["fails", curator({ fail: true }), /curation failed/],
	] as const)("curation fallback when curator %s", (_name, rule, reason) => withVerified(async (run) => {
		const { outcome, summaries } = await run_(run, { mode: "series", curate: true }, { runner: new FakeRunner([rule]) });
		expect(outcome).toMatchObject({ status: "delivered", curated: false, curation: expect.stringMatching(reason) });
		expect(summaries[0]).toMatch(/Keeping the original series/);
		expect([run.fixture.head(), run.vcs.revList(`${run.base}..HEAD`).length]).toEqual([run.head, 2]);
		noTrailers(run, run.vcs.revList(`${run.base}..HEAD`));
		expectCleanedUp(run);
	}));
});
