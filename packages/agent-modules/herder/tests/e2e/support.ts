import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect } from "vitest";
import { PROMPT_TYPE } from "../../src/adapter/prompts.ts";
import { createRuntimeFactory } from "../../src/adapter/runtime.ts";
import { FOLLOW_UP_TYPE } from "../../src/adapter/session.ts";
import { planTasks } from "../../src/adapter/status.ts";
import { renderProgress } from "../../src/journal/render.ts";
import type { LockOptions } from "../../src/run/lock.ts";
import { openRun, type RunStore } from "../../src/run/store.ts";
import { harness } from "../adapter/harness.ts";
import type { FakeRunner, FakeRule } from "../support/fake-runner.ts";
import type { GitFixture, GitFixtureLifecycle } from "../support/git-fixture.ts";
import { builtinRoles, deferred, listWorktrees, makeGoal, refsOf, until } from "../support/helpers.ts";

export { deferred, refsOf, until, listWorktrees as worktrees };
export type Session = ReturnType<typeof harness>;

export const GOAL = makeGoal({
	title: "Greet the user", intent: "Readers of the project want a greeting.",
	criteria: ["- AC-1: WHEN greeting.txt is read THE SYSTEM SHALL say hello. verify: check:greeting"],
	checks: ["| greeting | grep -q hello greeting.txt | 1m | yes |"],
	constraints: ["- Keep README.md short."], outOfScope: ["- Translations."],
});
export const PLAN = "# Plan\n\n- [ ] T1 (AC-1) Add greeting.txt\n- [ ] T2 (AC-1) Mention the greeting in the README\n";
export const README = "# fixture\n\nSee greeting.txt.\n";
export const SCRIPT = `phase("implement");
const t1 = await agent("Create greeting.txt saying hello", { id: "t1", task: "T1", label: "greeting" });
if (t1.status !== "ok") return { failed: "t1", status: t1.status };
const i1 = await integrate(t1, { message: "Add greeting", task: "T1" });
if (i1.status !== "integrated") return { failed: "i1", status: i1.status };
const t2 = await agent("Document the greeting in README.md", { id: "t2", task: "T2", label: "readme" });
if (t2.status !== "ok") return { failed: "t2", status: t2.status };
const i2 = await integrate(t2, { message: "Document greeting", task: "T2" });
if (i2.status !== "integrated") return { failed: "i2", status: i2.status };
return { result: "both tasks integrated", tasks: [t1.key, t2.key] };
`;
export const VERIFIER_REPORT = { criteria: [{ id: "AC-1", status: "met", evidence: "check greeting passed" }], gaps: [], blocked: [] };

export const rules = (hold?: Promise<unknown>): FakeRule[] => [
	{ match: () => true, role: "verifier", data: VERIFIER_REPORT, text: "verified" },
	{ match: "Create greeting.txt", files: { "greeting.txt": "hello\n" }, text: "created greeting.txt" },
	{ match: "Document the greeting", files: { "README.md": README }, text: "documented", ...(hold ? { waitFor: hold } : {}) },
];

export function openSession(fixture: GitFixture, runner: FakeRunner, fixtures: GitFixtureLifecycle, opts: { sessionId?: string; hasUI?: boolean; lock?: LockOptions } = {}): Session {
	const createRuntime = createRuntimeFactory({ roles: builtinRoles });
	const h = harness({ cwd: fixture.dir, sessionId: opts.sessionId ?? "session-a", hasUI: opts.hasUI ?? true, options: { createRuntime, runner: () => runner, ...(opts.lock ? { lock: opts.lock } : {}) } });
	fixtures.cleanup(h.shutdown);
	return h;
}

export interface Started { runId: string; run: RunStore; goalPath: string; planPath: string; prompt: string }

export async function startRun(h: Session, fixture: GitFixture, goal = "Greet the user"): Promise<Started> {
	const before = h.sent.length;
	await h.command(goal);
	const msg = h.sent.slice(before).find((e) => e.customType === PROMPT_TYPE);
	expect(msg, h.lastNotice()?.text).toBeDefined();
	const prompt = msg.content as string, goalPath = /^- goal\.md: (.+)$/m.exec(prompt)![1]!, planPath = /^- plan\.md: (.+)$/m.exec(prompt)![1]!;
	const runId = msg.details.runId as string;
	expect(goalPath.startsWith(fixture.commonDir)).toBe(true);
	return { runId, run: openRun(fixture.commonDir, runId), goalPath, planPath, prompt };
}

export async function approve(h: Session, started: Started): Promise<void> {
	writeFileSync(started.goalPath, GOAL);
	await expect(h.tool("herder_run", { action: "approve_goal" })).resolves.toMatchObject({ details: { approved: true } });
}

export const followUps = (h: Session) => h.sent.filter((e) => e.customType === FOLLOW_UP_TYPE);

export async function launchAndWait(h: Session, params: Record<string, unknown> = { script: SCRIPT }): Promise<string> {
	const before = followUps(h).length;
	await h.tool("herder_workflow", { mode: "run", ...params });
	await until(() => followUps(h).length > before, "the launch follow-up");
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(followUps(h)).toHaveLength(before + 1);
	return followUps(h).at(-1)!.content as string;
}

export interface Checkout { head: string; branches: string; index: string }
export const checkout = (fixture: GitFixture): Checkout => ({
	head: fixture.head(),
	branches: fixture.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/"),
	index: fixture.git("ls-files", "--stage"),
});

export function expectUntouched(fixture: GitFixture, before: Checkout): void {
	expect(fixture.status()).toBe("");
	expect(checkout(fixture)).toEqual(before);
}

export function expectRuntimeViews(run: RunStore): void {
	expect(readFileSync(run.paths.progress, "utf8")).toBe(renderProgress(run.state(), planTasks(run)));
	const lines = readFileSync(run.paths.journal, "utf8").split("\n");
	expect(lines.pop()).toBe("");
	for (const line of lines) expect(JSON.parse(line)).toMatchObject({ v: 1, t: expect.any(String), at: expect.any(String) });
}

export function expectCleanedUp(fixture: GitFixture, run: RunStore): void {
	expect(refsOf(fixture, run.runId)).toBe("");
	expect(listWorktrees(fixture)).toEqual([`worktree ${fixture.dir}`]);
	expect(existsSync(run.paths.worktrees) ? readdirSync(run.paths.worktrees) : []).toEqual([]);
}
