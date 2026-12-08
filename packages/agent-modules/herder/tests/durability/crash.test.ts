import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { baseRef, integrationRef, stepRef } from "../../src/run/paths.ts";
import { createRun, type RunStore } from "../../src/run/store.ts";
import type { LaunchOutcome } from "../../src/steps/launch.ts";
import type { Vcs } from "../../src/types.ts";
import { openVcs } from "../../src/vcs/git.ts";
import { isolateGitConfig } from "../support/env.ts";
import { FakeRunner } from "../support/fake-runner.ts";
import { assertPoolClean, withGitFixture, type GitFixture } from "../support/git-fixture.ts";
import { createTempDir, events } from "../support/helpers.ts";
import {
	CHECKS, CRASH_EXIT, describeFault, FaultError, INTEGRATION_POINTS, launch, MESSAGES, rig, rules, RUN_ID, STEP_POINTS, stepKey, taskOf, TASKS,
	type Fault, type Task,
} from "./support.ts";

isolateGitConfig();

const CHILD = resolve(import.meta.dirname, "child.ts");
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const LOST: ReadonlySet<string> = new Set(["before-worktree", "after-agent", "after-commit"]);
const CASES: Fault[] = [
	...STEP_POINTS.flatMap((point) => TASKS.map((task) => ({ point, task }))),
	...INTEGRATION_POINTS.flatMap((point) => ([1, 2] as const).map((nth) => ({ point, nth }))),
];

interface Env { fixture: GitFixture; vcs: Vcs; store: RunStore; base: string }
const withEnv = <T>(fn: (env: Env) => Promise<T>): Promise<T> => withGitFixture(async (fixture) => {
	const vcs = openVcs(fixture.dir), base = fixture.head();
	const store = createRun(vcs.commonDir(), { title: "durability", base, repo: fixture.dir, runId: RUN_ID });
	store.journal.append({ t: "goal.approved", sha256: "0".repeat(64), checks: CHECKS, approvedBy: "user" });
	vcs.updateRef(baseRef(RUN_ID), base, null);
	vcs.updateRef(integrationRef(RUN_ID), base, null);
	return fn({ fixture, vcs, store, base });
});

const head = (env: Env) => env.vcs.readRef(integrationRef(RUN_ID))!;
const line = (env: Env) => env.vcs.revList(`${env.base}..${head(env)}`);
const tasks = (runner: FakeRunner) => runner.calls.map((c) => taskOf(c.prompt));
const rerun = (f: Fault): Task[] => !("task" in f) ? [] : f.task === "T1" ? (LOST.has(f.point) ? ["T1", "T2"] : ["T2"]) : (LOST.has(f.point) ? ["T2"] : []);
const crashCalls = (f: Fault): Task[] => !("task" in f) || f.point !== "before-worktree" ? ["T1", "T2"] : f.task === "T1" ? ["T2"] : ["T1"];

let baseline: { tree: string; messages: string[]; calls: string[] };

beforeAll(async () => {
	baseline = await withEnv(async (env) => {
		const { faults, runner } = rig(undefined, () => {});
		expect(await launch(env.fixture.dir, runner, faults)).toMatchObject({ launch: 1, status: "completed", new: 2, reused: 0 });
		return { tree: env.vcs.treeOf(head(env)), messages: line(env).map((c) => env.vcs.message(c).trimEnd()), calls: tasks(runner) };
	});
	expect(baseline.messages).toEqual(MESSAGES);
	expect(baseline.calls).toEqual(["T1", "T2"]);
});

async function crashByThrow(env: Env, fault: Fault): Promise<void> {
	const hits: string[] = [];
	const { faults, runner } = rig(fault, (point, key) => { hits.push(`${point}:${key}`); throw new FaultError(point, key); });
	const outcome = await launch(env.fixture.dir, runner, faults);
	expect(hits).toHaveLength(1);
	expect(outcome).toMatchObject({ launch: 1, status: "failed", error: expect.stringContaining("injected crash") });
	expect(tasks(runner).sort()).toEqual(crashCalls(fault));
	expect(events(env.store, "script.settled")).toMatchObject([{ launch: 1, status: "failed" }]);
}

function crashByExit(env: Env, fault: Fault): void {
	const tmp = createTempDir("herder-durability-");
	try {
		const report = join(tmp.dir, "report.json");
		const child = spawnSync(process.execPath, [CHILD, env.fixture.dir, JSON.stringify(fault), report], { env: GIT_ENV, encoding: "utf8", timeout: 30_000 });
		expect(child).toMatchObject({ stderr: "", status: CRASH_EXIT });
		const { point, calls } = JSON.parse(readFileSync(report, "utf8")) as { point: string; calls: string[] };
		expect(point).toBe(fault.point);
		expect(new Set(calls).size).toBe(calls.length);
		if ("task" in fault) expect(calls.includes(fault.task)).toBe(fault.point !== "before-worktree");
		else expect(calls.sort()).toEqual(["T1", "T2"]);
		expect(events(env.store, "script.settled")).toEqual([]);
	} finally { tmp.cleanup(); }
}

async function resume(env: Env): Promise<{ outcome: LaunchOutcome; calls: string[] }> {
	const runner = new FakeRunner(rules());
	return { outcome: await launch(env.fixture.dir, runner, { hit() {} }, 1), calls: tasks(runner) };
}

function assertRecovered(env: Env, outcome: LaunchOutcome, calls: string[], rerunTasks: Task[]) {
	const final = head(env), completed = events(env.store, "step.completed"), integrations = events(env.store, "integrate.completed");
	expect(outcome).toMatchObject({ launch: 2, status: "completed", value: { head: final, integrated: ["T1", "T2"], failed: [] }, reused: 2 - rerunTasks.length, changed: 0, new: rerunTasks.length });
	expect(events(env.store, "script.launched").at(-1)).toMatchObject({ launch: 2, resumes: 1 });
	expect(calls.sort()).toEqual(rerunTasks);
	for (const task of TASKS) {
		const records = completed.filter((e) => e.key === stepKey(task));
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({ status: "ok", ref: stepRef(RUN_ID, stepKey(task)) });
		expect(env.vcs.readRef(stepRef(RUN_ID, stepKey(task)))).toBe(records[0]!.commit);
	}
	for (const e of events(env.store, "step.failed")) expect(e.errorClass).toBe("stopped");
	expect(events(env.store, "integrate.failed")).toEqual([]);
	const commits = line(env);
	expect(commits.map((c) => env.vcs.message(c).trimEnd())).toEqual(baseline.messages);
	expect(env.vcs.treeOf(final)).toBe(baseline.tree);
	const heads = new Map<string, Set<string>>();
	for (const e of integrations) heads.set(e.key, (heads.get(e.key) ?? new Set()).add(e.head));
	for (const set of heads.values()) expect(set.size).toBe(1);

	const integrateChecks = CHECKS.filter((c) => c.integrate).map((c) => c.id);
	for (const [i, commit] of commits.entries()) {
		expect(env.vcs.parentsOf(commit)).toEqual([i === 0 ? env.base : commits[i - 1]]);
		const record = integrations.find((e) => e.head === commit);
		expect(record, `integrate.completed for ${commit}`).toBeDefined();
		const passed = record!.checks.length > 0
			? record!.checks.filter((c) => c.passed).map((c) => c.id)
			: events(env.store, "check.completed").filter((e) => e.purpose === "integrate" && e.commit === commit && e.exitCode === 0).map((e) => e.checkId);
		expect([...new Set(passed)].sort()).toEqual(integrateChecks);
		expect(record!.checks.every((c) => c.passed)).toBe(true);
		expect(env.vcs.message(commit)).not.toMatch(/^herder-/im);
	}
	const raw = readFileSync(env.store.paths.journal, "utf8");
	expect(raw.endsWith("\n")).toBe(true);
	for (const text of raw.slice(0, -1).split("\n")) expect(() => JSON.parse(text)).not.toThrow();
	assertPoolClean(env.fixture, env.vcs, RUN_ID, env.base);
}

describe.each(CASES)("crash at $point", (fault) => {
	it(`throw: ${describeFault(fault)} — the launch fails and a fresh runtime resumes it`, () => withEnv(async (env) => {
		await crashByThrow(env, fault);
		const { outcome, calls } = await resume(env);
		assertRecovered(env, outcome, calls, rerun(fault));
	}));

	it(`exit: ${describeFault(fault)} — the process dies and a fresh runtime resumes it`, () => withEnv(async (env) => {
		crashByExit(env, fault);
		const { outcome, calls } = await resume(env);
		assertRecovered(env, outcome, calls, rerun(fault));
	}));
});

describe("torn journal tail", () => {
	it("resumes past a torn final line and does not glue it to the next event", () => withEnv(async (env) => {
		const fault: Fault = { point: "after-agent", task: "T2" };
		crashByExit(env, fault);
		const torn = `{"v":1,"t":"step.completed","key":"${stepKey("T2")}","fingerp`;
		appendFileSync(env.store.paths.journal, torn);
		const { outcome, calls } = await resume(env);
		assertRecovered(env, outcome, calls, rerun(fault));
		expect(readFileSync(env.store.paths.journal, "utf8")).not.toContain(torn);
	}));
});
