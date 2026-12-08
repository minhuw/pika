import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createIntegrator } from "../../src/integrate/integrate.ts";
import { integrationRef } from "../../src/run/paths.ts";
import { openRun } from "../../src/run/store.ts";
import { launchScript, type LaunchOutcome } from "../../src/steps/launch.ts";
import type { AgentRunRequest, CheckSpec } from "../../src/types.ts";
import { TEST_LIMITS } from "../steps/harness.ts";
import { isolateGitConfig } from "../support/env.ts";
import { FakeRunner, type FakeRule } from "../support/fake-runner.ts";
import { assertPoolClean, withGitFixture } from "../support/git-fixture.ts";
import { check, events, setupRun, show, type Run } from "../support/helpers.ts";
import { ROLES, template, type TemplateName } from "./support.ts";

isolateGitConfig();

interface Env extends Run { runner: FakeRunner; launch(name: TemplateName, args: unknown, resume?: number): Promise<LaunchOutcome> }

function withEnv(checks: CheckSpec[], rules: FakeRule[], fn: (env: Env) => Promise<void>, files?: Record<string, string>) {
	return withGitFixture(async (fixture) => {
		const run = setupRun(fixture, checks, "templates"), runner = new FakeRunner(rules);
		const env: Env = {
			...run, runner,
			async launch(name, args, resume) {
				const store = openRun(run.vcs.commonDir(), run.runId);
				const integrator = createIntegrator({ runId: run.runId, store, vcs: run.vcs, checks });
				return launchScript({ runId: run.runId, store, vcs: run.vcs, runner, roles: ROLES, checks, limits: TEST_LIMITS, sleep: async () => {}, integrator }, { source: template(name), args, resume }).done;
			},
		};
		await fn(env);
	}, files);
}

const head = (env: Env) => env.vcs.readRef(integrationRef(env.runId))!;
const commitsAbove = (env: Env) => env.fixture.git("rev-list", "--reverse", `${env.base}..${head(env)}`).split("\n").filter(Boolean);
const subjects = (env: Env) => commitsAbove(env).map((c) => env.fixture.git("log", "-1", "--format=%s", c));
const filesAtHead = (env: Env) => env.fixture.git("ls-tree", "-r", "--name-only", head(env)).split("\n").sort();

function assertClean(env: Env) {
	expect(env.fixture.git("log", "--format=%B", `${env.base}..${head(env)}`)).not.toMatch(/Herder-/);
	assertPoolClean(env.fixture, env.vcs, env.runId, env.base);
}

async function assertReplay(env: Env, name: TemplateName, args: unknown, first: LaunchOutcome, steps: number) {
	const calls = env.runner.calls.length, before = head(env);
	const second = await env.launch(name, args, 1);
	expect(second).toMatchObject({ launch: 2, status: "completed", reused: steps, changed: 0, new: 0, value: first.value });
	expect(env.runner.calls).toHaveLength(calls);
	expect(head(env)).toBe(before);
	expect(events(env.store, "script.settled").at(-1)).toMatchObject({ launch: 2, status: "completed", reused: steps, changed: 0, new: 0 });
	assertClean(env);
}

function resolve(cwd: string, request: AgentRunRequest) {
	const cmd = /`(git diff --binary [0-9a-f]{40}\^ [0-9a-f]{40} \| git apply --3way)`/.exec(request.prompt)![1]!;
	try { execFileSync("sh", ["-c", cmd], { cwd, stdio: "ignore" }); } catch {}
	expect(readFileSync(join(cwd, "shared.txt"), "utf8")).toMatch(/^<<<<<<< /m);
	writeFileSync(join(cwd, "shared.txt"), "value = T1 + T2\n");
}

describe("sequential.js end to end", () => {
	const args = { task: "T1", prompt: "Write out.txt.", gate: "fixed", message: "feat: out" };
	const rules: FakeRule[] = [{ match: "These checks fail", files: { "out.txt": "fixed\n" } }, { match: "Write out.txt.", files: { "out.txt": "broken\n" } }];

	it("fixes one failed gate, integrates one commit, and replays without agents", () => withEnv([check("fixed", "grep -q fixed out.txt")], rules, async (env) => {
		const first = await env.launch("sequential", args);
		expect(first).toMatchObject({ launch: 1, status: "completed", new: 2, value: { task: "T1", status: "integrated", attempts: 1, head: head(env) } });
		expect(env.runner.calls).toHaveLength(2);
		expect(env.runner.calls[1]!.prompt).toContain("### fixed (exit 1)");
		expect(commitsAbove(env)).toEqual([head(env)]);
		expect(env.fixture.git("log", "-1", "--format=%B", head(env))).toBe("feat: out");
		expect(show(env, head(env), "out.txt")).toBe("fixed");
		expect(filesAtHead(env)).toEqual(["README.md", "out.txt"]);
		assertClean(env);
		await assertReplay(env, "sequential", args, first, 2);
	}));

	it("fixes the change against the tester's failing test and integrates both in one commit", () => withEnv(
		[check("probes", 'for f in probes/*.sh; do [ -e "$f" ] || continue; sh "$f" || exit 1; done')],
		[{ match: "Test the change for task T1", role: "tester", files: { "probes/out.sh": "grep -q fixed out.txt\n" } }, ...rules],
		async (env) => {
			const probeArgs = { ...args, gate: "probes", probe: true };
			const first = await env.launch("sequential", probeArgs);
			expect(first).toMatchObject({ launch: 1, status: "completed", new: 3, value: { task: "T1", status: "integrated", attempts: 1, probe: "gate_failed", head: head(env) } });
			expect(env.runner.calls.map((c) => c.role)).toEqual(["worker", "tester", "worker"]);
			expect(env.runner.calls[2]!.prompt).toContain("### probes (exit 1)");
			expect(commitsAbove(env)).toEqual([head(env)]);
			expect(show(env, head(env), "out.txt")).toBe("fixed");
			expect(show(env, head(env), "probes/out.sh")).toBe("grep -q fixed out.txt");
			assertClean(env);
			await assertReplay(env, "sequential", probeArgs, first, 3);
		},
	));
});

describe("disjoint.js end to end", () => {
	const task = (id: string, owns: string) => ({ id, prompt: `Implement ${id}.`, owns: [`${owns}/**`], gate: "present", message: `feat(${id}): implement` });
	const args = { tasks: [task("T1", "a"), task("T2", "b"), task("T3", "c")] };
	const sharedFiles = { "README.md": "# fixture\n", "shared.txt": "value = 0\n" };

	it("integrates three disjoint tasks in task order and replays without agents", () => withEnv(
		[check("present", 'test -n "$(ls a b c 2>/dev/null)"')],
		["T1", "T2", "T3"].map((id, i) => ({ match: `Implement ${id}.`, files: { [`${"abc"[i]}/${id}.txt`]: `${id}\n` } })),
		async (env) => {
			const first = await env.launch("disjoint", args);
			expect([first.value, subjects(env), filesAtHead(env)]).toEqual([{ head: head(env), integrated: ["T1", "T2", "T3"], failed: [] }, ["feat(T1): implement", "feat(T2): implement", "feat(T3): implement"], ["README.md", "a/T1.txt", "b/T2.txt", "c/T3.txt"]]);
			assertClean(env);
			await assertReplay(env, "disjoint", args, first, 3);
		},
	));

	it("resolves an injected conflict with the resolver and integrates the combined content", () => withEnv(
		[check("present", "test -f shared.txt")],
		[
			{ match: "Integrate task T2", role: "resolver", edit: resolve, text: "Kept both sides." },
			{ match: "Implement T1.", files: { "a/T1.txt": "T1\n", "shared.txt": "value = T1\n" } },
			{ match: "Implement T2.", files: { "b/T2.txt": "T2\n", "shared.txt": "value = T2\n" } },
			{ match: "Implement T3.", files: { "c/T3.txt": "T3\n" } },
		],
		async (env) => {
			const first = await env.launch("disjoint", args);
			expect([first.value, subjects(env), show(env, head(env), "shared.txt"), filesAtHead(env)]).toEqual([
				{ head: head(env), integrated: ["T1", "T2", "T3"], failed: [] }, ["feat(T1): implement", "feat(T2): implement", "feat(T3): implement"],
				"value = T1 + T2", ["README.md", "a/T1.txt", "b/T2.txt", "c/T3.txt", "shared.txt"],
			]);
			expect(env.runner.calls.filter((c) => c.role === "resolver").map((c) => c.prompt)).toEqual([expect.stringContaining("- shared.txt")]);
			expect(events(env.store, "integrate.failed")).toMatchObject([{ reason: "conflict", conflicts: ["shared.txt"], task: "T2" }]);
			assertClean(env);
			await assertReplay(env, "disjoint", args, first, 4);
		},
		sharedFiles,
	));

	it("resolves a conflict after a fix iteration with the task's implementation and fix both applied", () => withEnv(
		[check("present", "test -f shared.txt && ! grep -qs broken b/T2.txt")],
		[
			{ match: "Integrate task T2", role: "resolver", edit: resolve, text: "Kept both sides." },
			{ match: (req) => req.prompt.startsWith("Implement T2.") && req.prompt.includes("These checks fail"), files: { "b/T2.txt": "T2 fixed\n", "b/fix.txt": "fix\n" } },
			{ match: "Implement T1.", files: { "a/T1.txt": "T1\n", "shared.txt": "value = T1\n" } },
			{ match: "Implement T2.", files: { "b/T2.txt": "broken\n", "b/impl.txt": "impl\n", "shared.txt": "value = T2\n" } },
			{ match: "Implement T3.", files: { "c/T3.txt": "T3\n" } },
		],
		async (env) => {
			const first = await env.launch("disjoint", args);
			expect(first.value).toEqual({ head: head(env), integrated: ["T1", "T2", "T3"], failed: [] });
			expect(env.runner.calls.map((c) => c.prompt.split("\n")[0])).toContain("Implement T2.");
			expect(env.runner.calls.filter((c) => c.prompt.includes("These checks fail"))).toHaveLength(1);
			expect([show(env, head(env), "shared.txt"), show(env, head(env), "b/T2.txt"), show(env, head(env), "b/impl.txt"), show(env, head(env), "b/fix.txt")]).toEqual(["value = T1 + T2", "T2 fixed", "impl", "fix"]);
			expect(filesAtHead(env)).toEqual(["README.md", "a/T1.txt", "b/T2.txt", "b/fix.txt", "b/impl.txt", "c/T3.txt", "shared.txt"]);
			expect(events(env.store, "integrate.failed")).toMatchObject([{ reason: "conflict", conflicts: ["shared.txt"], task: "T2" }]);
			assertClean(env);
			await assertReplay(env, "disjoint", args, first, 5);
		},
		sharedFiles,
	));
});

describe("explore.js end to end", () => {
	it("judges the two passing variants, integrates exactly the winner, and replays without agents", () => withEnv(
		[check("good", "grep -q good answer.txt")],
		[
			{ match: "Approach for this attempt: one", files: { "answer.txt": "bad\n" } },
			{ match: "Approach for this attempt: two", files: { "answer.txt": "good two\n" } },
			{ match: "Approach for this attempt: three", files: { "answer.txt": "good three\n" } },
			{ match: "Pick the single best one", role: "explorer", data: { winner: 3, rationale: "clearer" } },
		],
		async (env) => {
			const args = { task: "T4", prompt: "Write answer.txt.", variants: 3, approaches: ["one", "two", "three"], gate: "good", message: "feat: answer" };
			const first = await env.launch("explore", args);
			expect(first.value).toEqual({
				task: "T4", status: "integrated", winner: 3, head: head(env), rationale: "clearer",
				candidates: [{ variant: 1, status: "gate_failed" }, { variant: 2, status: "ok" }, { variant: 3, status: "ok" }],
			});
			expect(env.runner.calls.find((c) => c.role === "explorer")!.schema).toMatchObject({ properties: { winner: { enum: [2, 3] } } });
			expect(commitsAbove(env)).toEqual([head(env)]);
			expect(show(env, head(env), "answer.txt")).toBe("good three");
			expect(events(env.store, "integrate.completed")).toHaveLength(1);
			assertClean(env);
			await assertReplay(env, "explore", args, first, 4);
		},
	));
});
