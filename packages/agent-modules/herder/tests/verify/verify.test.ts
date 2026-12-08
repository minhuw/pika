import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkSchema } from "../../src/agents/structured.ts";
import { type Criterion, hashGoal, parseGoal } from "../../src/artifacts/goal.ts";
import { integrationRef, worktreePath } from "../../src/run/paths.ts";
import { createRun, type RunStore } from "../../src/run/store.ts";
import type { CheckResult, Limits, RoleDefinition, Vcs } from "../../src/types.ts";
import { openVcs } from "../../src/vcs/git.ts";
import { computeVerdict, VERIFIER_SCHEMA, verifierNeeded, verifyRun, type VerifyDeps } from "../../src/verify/verify.ts";
import { FakeRunner, fakeRole, type FakeRule } from "../support/fake-runner.ts";
import { assertPoolClean, type GitFixture, withGitFixture } from "../support/git-fixture.ts";
import { events, makeGoal, RUN_ID } from "../support/helpers.ts";

const LIMITS: Limits = { concurrentAgents: 2, concurrentWriters: 1, agentsPerLaunch: 10, agentsPerRun: 10, itemsPerCall: 10, timeoutMs: 5_000, stallMs: 5_000, retryBackoffMs: [], stallRestarts: 0 };
const ROLES: ReadonlyMap<string, RoleDefinition> = new Map([["verifier", fakeRole("verifier")]]);
const goalText = (criteria: string[], checks: string[]) => makeGoal({ title: "Add the feature", intent: "Users want the feature.", criteria, checks });
const CHECK_ONLY = goalText(["- AC-1: WHEN the feature file exists THE SYSTEM SHALL contain ok. verify: check:has-ok"], ["| has-ok | grep -q ok feature.txt | 30s | yes |"]);
const WITH_JUDGE = goalText(["- AC-1: WHEN the feature file exists THE SYSTEM SHALL contain ok. verify: check:has-ok", "- AC-2: THE SYSTEM SHALL keep the README friendly to new users. verify: judge — rubric: \"README greets the reader\""], ["| has-ok | grep -q ok feature.txt | 30s | yes |"]);

interface Setup { fx: GitFixture; vcs: Vcs; run: RunStore; base: string; integrate(files: Record<string, string>, task?: string): string; deps(runner: FakeRunner, extra?: Partial<VerifyDeps>): VerifyDeps }
function setup(fx: GitFixture, goal: string, plan = ""): Setup {
	const vcs = openVcs(fx.dir), base = fx.head(), run = createRun(fx.commonDir, { title: "Add the feature", base, repo: fx.dir, goal, runId: RUN_ID });
	writeFileSync(run.paths.plan, plan);
	run.journal.append({ t: "goal.approved", sha256: hashGoal(goal), checks: parseGoal(goal).checks, approvedBy: "user" });
	let head = base, n = 0;
	return {
		fx, vcs, run, base,
		integrate(files, task) {
			const p = worktreePath(fx.commonDir, RUN_ID, `task-${++n}`);
			vcs.addWorktree(p, head);
			for (const [f, c] of Object.entries(files)) writeFileSync(`${p}/${f}`, c);
			const commit = vcs.snapshot(p, `task ${n}`)!;
			vcs.removeWorktree(p);
			vcs.updateRef(integrationRef(RUN_ID), commit, n === 1 ? null : head);
			run.journal.append({ t: "integrate.completed", key: `k${n}`, from: head, source: commit, head: commit, tree: vcs.treeOf(commit), message: `task ${n}`, ...(task ? { task } : {}), checks: [] });
			return head = commit;
		},
		deps: (runner, extra) => ({ runId: RUN_ID, store: run, vcs, runner, roles: ROLES, checks: parseGoal(goal).checks, limits: LIMITS, ...extra }),
	};
}
const withSetup = (goal: string, fn: (s: Setup) => Promise<void>, plan = "") => withGitFixture(async (fx) => fn(setup(fx, goal, plan)));
const verifierSays = (data: FakeRule["data"], extra: Partial<FakeRule> = {}) => new FakeRunner([{ match: "Verify the change", role: "verifier", data, ...extra }]);
const runWith = (s: Setup, data: FakeRule["data"], extra?: Partial<FakeRule>, depExtra?: Partial<VerifyDeps>) => verifyRun(s.deps(verifierSays(data, extra), depExtra));
const report = (criteria: [string, string][], more: { gaps?: unknown[]; blocked?: unknown[] } = {}) => ({ criteria: criteria.map(([id, status]) => ({ id, status, evidence: `${id} looked at` })), gaps: more.gaps ?? [], blocked: more.blocked ?? [] });
const lastVerify = (run: RunStore) => events(run, "verify.completed").at(-1);
const expectUntouched = (s: Setup) => { assertPoolClean(s.fx, s.vcs, RUN_ID, s.base); expect(existsSync(worktreePath(s.fx.commonDir, RUN_ID, "verify"))).toBe(false); };

describe("verify", () => {
	it("skips verifier for small check-only tasks, forces not_met on failing checks, and enforces goal approval", async () => {
		await withSetup(CHECK_ONLY, async (s) => {
			const head = s.integrate({ "feature.txt": "ok\n" }, "T1"), runner = new FakeRunner(); let progressed = 0;
			const outcome = await verifyRun(s.deps(runner, { onProgress: () => progressed++ }));
			expect(outcome).toMatchObject({ verdict: "met", head, verifierRan: false, gaps: [], convergence: 1, criteria: [{ id: "AC-1", status: "met" }], checks: [{ id: "has-ok", commit: head, exitCode: 0, passed: true }] });
			expect(events(s.run, "check.completed")).toMatchObject([{ checkId: "has-ok", commit: head, exitCode: 0, purpose: "verify" }]);
			expect(lastVerify(s.run)).toMatchObject({ head, verdict: "met", verifierRan: false, checks: outcome.checks, criteria: outcome.criteria, gaps: [] });
			expect([runner.calls.length, s.run.state().verification?.verdict, progressed, readFileSync(s.run.paths.plan, "utf8")]).toEqual([0, "met", 1, "# Plan\n\n- [ ] T1 (AC-1) Add the feature\n\n## Convergence 1\n\n- No gaps.\n"]);
			expectUntouched(s);
		}, "# Plan\n\n- [ ] T1 (AC-1) Add the feature\n");
		await withSetup(CHECK_ONLY, async (s) => {
			s.integrate({ "feature.txt": "nope\n" }, "T1");
			const head = s.integrate({ "other.txt": "x\n" }, "T2"), runner = verifierSays(report([["AC-1", "met"]])), outcome = await verifyRun(s.deps(runner));
			expect([runner.calls.length, outcome.reason]).toEqual([1, expect.stringContaining("failed checks: has-ok")]);
			expect(outcome).toMatchObject({ verdict: "not_met", head, verifierRan: true, criteria: [{ id: "AC-1", status: "not_met" }], checks: [{ id: "has-ok", passed: false, exitCode: 1 }], gaps: expect.arrayContaining([expect.objectContaining({ kind: "missing", criteria: ["AC-1"], text: expect.stringContaining("check has-ok failed (exit 1)") })]) });
			expect(lastVerify(s.run)).toMatchObject({ verdict: "not_met", verifierRan: true });
			expectUntouched(s);
		});
		await withGitFixture(async (fx) => {
			const vcs = openVcs(fx.dir), unapproved = createRun(fx.commonDir, { title: "x", base: fx.head(), repo: fx.dir, goal: CHECK_ONLY, runId: "20260101-000000-0001" }), runner = new FakeRunner();
			await expect(verifyRun({ runId: unapproved.runId, store: unapproved, vcs, runner, roles: ROLES, checks: [] })).rejects.toThrow(/not approved/);
			const s = setup(fx, CHECK_ONLY); s.integrate({ "feature.txt": "ok\n" }, "T1");
			writeFileSync(s.run.paths.goal, CHECK_ONLY.replace("contain ok", "contain anything"));
			const journaled = s.run.journal.read().length;
			await expect(verifyRun(s.deps(runner))).rejects.toThrow(/goal\.md changed after approval/);
			expect([s.run.journal.read().length, readFileSync(s.run.paths.plan, "utf8")]).toEqual([journaled, ""]);
			writeFileSync(s.run.paths.goal, `\uFEFF${CHECK_ONLY.replace("## Intent", "## Intent  ")}\n\n`);
			expect([(await verifyRun(s.deps(runner))).verdict, runner.calls.length]).toEqual(["met", 0]);
			expectUntouched(s);
		});
	});

	it("handles cant_tell, omitted criteria, convergence sections, verbatim blocked claims, and verifier failures", async () => {
		const plan = "# Plan\r\n\r\n- [x] T1 (AC-1) Add the feature\r\n- [ ] T2 (AC-2) Polish the README\r\nNotes without a newline";
		await withSetup(WITH_JUDGE, async (s) => {
			s.integrate({ "feature.txt": "ok\n" }, "T1");
			const gaps = [{ kind: "unrequested", criteria: [], text: "edited\nother.txt\n## Heading injection" }, { kind: "missing", criteria: ["AC-2"], text: "README has no greeting" }];
			const first = await runWith(s, report([["AC-1", "met"], ["AC-2", "not_met"]], { gaps })), after = readFileSync(s.run.paths.plan, "utf8");
			expect([after.startsWith(plan), first.convergence, after.slice(plan.length)]).toEqual([true, 1, ["", "", "## Convergence 1", "", "- unrequested: edited other.txt ## Heading injection", "- missing (AC-2): README has no greeting", "- missing (AC-2): not_met: AC-2 looked at", ""].join("\r\n")]);
			expect(await runWith(s, report([["AC-1", "met"], ["AC-2", "cant_tell"]]))).toMatchObject({ verdict: "not_met", criteria: [{ id: "AC-1", status: "met" }, { id: "AC-2", status: "cant_tell" }], gaps: [expect.objectContaining({ kind: "partial", criteria: ["AC-2"] })] });
			const again = readFileSync(s.run.paths.plan, "utf8");
			expect([again.startsWith(after), again.slice(after.length)]).toEqual([true, expect.stringContaining("## Convergence 2")]);
			expect(await runWith(s, report([["AC-1", "met"]]))).toMatchObject({ verdict: "not_met", criteria: [{ id: "AC-1", status: "met" }, { id: "AC-2", status: "cant_tell" }] });
			expect(lastVerify(s.run)?.gaps).toEqual([expect.objectContaining({ kind: "partial", criteria: ["AC-2"] })]);
			expect(await runWith(s, report([["AC-1", "met"], ["AC-2", "met"]]))).toMatchObject({ verdict: "met", verifierRan: true, convergence: 4 });
		}, plan);

		await withSetup(WITH_JUDGE, async (s) => {
			s.integrate({ "feature.txt": "ok\n" }, "T1");
			const claim = (quote: string, id = "AC-2") => report([["AC-1", "met"], ["AC-2", "not_met"]], { blocked: [{ id, quote, reason: "the README is generated" }] });
			expect(await runWith(s, claim("keep the README friendly"))).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("AC-2 cannot be satisfied as written"), gaps: expect.arrayContaining([expect.objectContaining({ kind: "contradicts", criteria: ["AC-2"] })]) });
			for (const data of [claim("keep the readme friendly"), claim("make the README friendly"), claim("  "), claim("keep the README friendly", "AC-1")]) expect((await runWith(s, data)).verdict).toBe("not_met");
			const allMet = report([["AC-1", "met"], ["AC-2", "met"]]);
			for (const [data, extra, reason] of [
				[allMet, { fail: "transient" as const, message: "connection reset" }, /verifier failed: connection reset/],
				[undefined, {}, /no structured result/],
				[{ ...allMet, criteria: [{ id: "AC-1", status: "probably", evidence: "" }, { id: "AC-2", status: "met", evidence: "" }] }, {}, /invalid verifier result/],
				[{ criteria: allMet.criteria }, {}, /invalid verifier result/],
			] as [FakeRule["data"], Partial<FakeRule>, RegExp][]) {
				expect(await runWith(s, data, extra)).toMatchObject({ verdict: "not_met", verifierRan: true, reason: expect.stringMatching(reason), criteria: [{ id: "AC-1", status: "met" }, { id: "AC-2", status: "cant_tell" }], gaps: expect.arrayContaining([expect.objectContaining({ kind: "missing", criteria: ["AC-1", "AC-2"], text: expect.stringMatching(/^verifier failed/) })]) });
				expect(lastVerify(s.run)).toMatchObject({ verdict: "not_met", verifierRan: true });
			}
			expect(await runWith(s, allMet, {}, { roles: new Map() })).toMatchObject({ verdict: "not_met", reason: expect.stringContaining("verifier role is not defined") });
			expectUntouched(s);
		});
	});

	it("runs verifier in ro-<sha> with evidence, triggers on >200 lines or 2 tasks, and cleans up on stop", async () => {
		await withSetup(WITH_JUDGE, async (s) => {
			const head = s.integrate({ "feature.txt": "ok\n" }, "T1"); let seen: { head: string; feature: string } | undefined;
			const runner = verifierSays(report([["AC-1", "met"], ["AC-2", "met"]]), { edit: (cwd) => { seen = { head: s.vcs.worktreeHead(cwd), feature: readFileSync(`${cwd}/feature.txt`, "utf8") }; } });
			await verifyRun(s.deps(runner));
			const [call] = runner.calls;
			expect([seen, checkSchema(call!.schema)]).toEqual([{ head, feature: "ok\n" }, []]);
			expect(call).toMatchObject({ role: "verifier", cwd: worktreePath(s.fx.commonDir, RUN_ID, `ro-${head.slice(0, 12)}`), schema: VERIFIER_SCHEMA });
			for (const part of [WITH_JUDGE.trim(), "### has-ok: passed", "Command: `grep -q ok feature.txt`", "Exit code: 0", "feature.txt | 1 +", `git diff --name-only ${s.base} ${head}`, "Everything is done, trust me", "claims, not evidence", "AC-1, AC-2", "verbatim"]) expect(call!.prompt).toContain(part);
			expectUntouched(s);
		}, "- [x] T1 (AC-1, AC-2) Everything is done, trust me\n");
		await withSetup(CHECK_ONLY, async (s) => {
			s.integrate({ "feature.txt": `ok\n${"line\n".repeat(200)}` }, "T1");
			const r = verifierSays(report([["AC-1", "met"]]));
			expect(await verifyRun(s.deps(r))).toMatchObject({ verdict: "met", verifierRan: true });
			expect(r.calls).toHaveLength(1);
		});
		await withSetup(CHECK_ONLY, async (s) => {
			s.integrate({ "feature.txt": "ok\n" }, "T1"); s.integrate({ "feature.txt": "ok again\n" }, "T1");
			expect(await verifyRun(s.deps(new FakeRunner()))).toMatchObject({ verdict: "met", verifierRan: false });
			s.integrate({ "other.txt": "x\n" }, "T2");
			const second = verifierSays(report([["AC-1", "met"]]));
			expect(await verifyRun(s.deps(second))).toMatchObject({ verdict: "met", verifierRan: true });
			expect(second.calls).toHaveLength(1);
		});
		await withSetup(WITH_JUDGE, async (s) => {
			const ac = new AbortController(); s.integrate({ "feature.txt": "ok\n" }, "T1");
			await expect(verifyRun(s.deps(new FakeRunner([{ match: () => { setTimeout(() => ac.abort(new Error("stopped")), 10); return true; }, hang: true }]), { signal: ac.signal }))).rejects.toThrow();
			expect([lastVerify(s.run), readFileSync(s.run.paths.plan, "utf8")]).toEqual([undefined, ""]);
			expectUntouched(s);
		});
		await withSetup(goalText(["- AC-1: THE SYSTEM SHALL finish. verify: check:slow"], ["| slow | sleep 30 | 60s | yes |"]), async (s) => {
			const ac = new AbortController(), runner = new FakeRunner(); s.integrate({ "feature.txt": "ok\n" }, "T1");
			setTimeout(() => ac.abort(new Error("stopped")), 50);
			await expect(verifyRun(s.deps(runner, { signal: ac.signal }))).rejects.toThrow("stopped");
			expect([runner.calls.length, lastVerify(s.run), readFileSync(s.run.paths.plan, "utf8")]).toEqual([0, undefined, ""]);
			expectUntouched(s);
		});
	});

	it("applies §12 verifierNeeded and computeVerdict check/downgrade/blocked rules", () => {
		const chk = (id: string, passed: boolean): CheckResult => ({ id, commit: "c".repeat(40), exitCode: passed ? 0 : 2, timedOut: false, durationMs: 1, tail: "", logRef: "outputs/x.txt", passed });
		const checkOnly: Criterion[] = [{ id: "AC-1", text: "t", verify: { kind: "check", checks: ["c"] } }];
		const judge: Criterion[] = [...checkOnly, { id: "AC-2", text: "t", verify: { kind: "judge", rubric: "r" } }];
		for (const [input, expected] of [
			[{ integrations: [], changedLines: 0, criteria: checkOnly }, false], [{ integrations: [{ task: "T1" }, { task: "T1" }], changedLines: 200, criteria: checkOnly }, false],
			[{ integrations: [{}], changedLines: 200, criteria: checkOnly }, false], [{ integrations: [{ task: "T1" }], changedLines: 201, criteria: checkOnly }, true],
			[{ integrations: [{ task: "T1" }, { task: "T2" }], changedLines: 1, criteria: checkOnly }, true], [{ integrations: [{}, {}], changedLines: 1, criteria: checkOnly }, true],
			[{ integrations: [{ task: "T1" }, {}], changedLines: 1, criteria: checkOnly }, true], [{ integrations: [], changedLines: 0, criteria: judge }, true],
		] as const) expect(verifierNeeded(input)).toBe(expected);

		const criteria: Criterion[] = [{ id: "AC-1", text: "a", verify: { kind: "check", checks: ["a", "b"] } }, { id: "AC-2", text: "b", verify: { kind: "check", checks: ["c"] } }];
		expect(computeVerdict({ criteria, checks: [chk("a", true), chk("b", true), chk("c", true)], verifier: undefined })).toMatchObject({ verdict: "met", gaps: [] });
		expect(computeVerdict({ criteria, checks: [chk("a", true), chk("b", false), chk("c", true)], verifier: undefined })).toMatchObject({ verdict: "not_met", criteria: [{ id: "AC-1", status: "not_met", evidence: "check a passed; check b failed (exit 2)" }, { id: "AC-2", status: "met" }], gaps: [{ kind: "missing", criteria: ["AC-1"] }, { kind: "missing", criteria: ["AC-1"], text: expect.stringContaining("check b failed") }] });
		expect(computeVerdict({ criteria, checks: [chk("a", true), chk("c", true)], verifier: undefined }).criteria[0]).toMatchObject({ status: "not_met", evidence: "check a passed; check b did not run" });
		expect(computeVerdict({ criteria, checks: [chk("a", true), chk("b", true), chk("c", true), chk("lint", false)], verifier: undefined })).toMatchObject({ verdict: "not_met", gaps: [{ kind: "missing", criteria: [], text: expect.stringContaining("check lint failed") }] });
		expect(computeVerdict({ criteria, checks: [chk("a", true), chk("b", true), chk("c", false)], verifier: { criteria: [{ id: "AC-1", status: "not_met", evidence: "wrong file" }, { id: "AC-2", status: "met", evidence: "fine" }], gaps: [], blocked: [] } }).criteria.map((e) => e.status)).toEqual(["not_met", "not_met"]);

		const judged: Criterion[] = [{ id: "AC-1", text: "WHEN tests run THE SYSTEM SHALL pass them all", verify: { kind: "check", checks: ["test"] } }, { id: "AC-2", text: "THE SYSTEM SHALL keep the README friendly", verify: { kind: "judge", rubric: "r" } }, { id: "AC-3", text: "Be fast", verify: { kind: "judge", rubric: "r" } }];
		const v = (passed: boolean, statuses: [string, string][], blocked: { id: string; quote: string }[]) => computeVerdict({ criteria: judged, checks: [chk("test", passed)], verifier: { criteria: statuses.map(([id, status]) => ({ id, status: status as "met", evidence: "e" })), gaps: [], blocked: blocked.map((c) => ({ ...c, reason: "impossible" })) } });
		const ac2: [string, string][] = [["AC-1", "met"], ["AC-2", "not_met"], ["AC-3", "met"]], ac3: [string, string][] = [["AC-1", "met"], ["AC-2", "met"], ["AC-3", "not_met"]], both: [string, string][] = [["AC-1", "met"], ["AC-2", "not_met"], ["AC-3", "not_met"]];
		expect([v(false, [["AC-1", "met"], ["AC-2", "met"], ["AC-3", "met"]], [{ id: "AC-1", quote: "THE SYSTEM SHALL pass them all" }]).verdict, v(false, ac2, [{ id: "AC-2", quote: "keep the README friendly" }]).verdict]).toEqual(["not_met", "not_met"]);
		expect(v(true, both, [{ id: "AC-2", quote: "keep the README friendly" }])).toMatchObject({ verdict: "not_met", reason: expect.stringContaining("AC-3") });
		for (const q of ["README", "README friendly", " the README "]) expect(v(true, ac2, [{ id: "AC-2", quote: q }]).verdict).toBe("not_met");
		expect([v(true, ac3, [{ id: "AC-3", quote: "fast" }]).verdict, v(true, ac3, [{ id: "AC-3", quote: "Be fast" }]).verdict, v(true, both, [{ id: "AC-2", quote: "keep the README" }, { id: "AC-3", quote: "Be fast" }]).verdict]).toEqual(["not_met", "blocked", "blocked"]);
		expect(v(true, ac2, [{ id: "AC-2", quote: "keep the README" }])).toMatchObject({ verdict: "blocked", reason: "AC-2 cannot be satisfied as written: impossible" });
	});
});
