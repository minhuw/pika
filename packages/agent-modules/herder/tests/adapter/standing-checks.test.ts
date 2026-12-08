import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { blockedCheckCommand, standingRegistry } from "../../src/adapter/standing.ts";
import { runCheck } from "../../src/checks/runner.ts";
import { openRun } from "../../src/run/store.ts";
import type { CheckSpec } from "../../src/types.ts";
import { useGitFixtures, useTempDirs } from "../support/git-fixture.ts";
import { events, makeGoal, publishGrant, tempOutputs } from "../support/helpers.ts";
import { openAdapter } from "./harness.ts";

const fixtures = useGitFixtures({ beforeCleanup: () => { standingRegistry().grants.clear(); } });
const tempDirs = useTempDirs("herder-standing-");
const goalWithChecks = (rows: Array<{ id: string; command: string }>) => makeGoal({
	title: "Validate standing checks", intent: "Ensure check commands obey standing-approval limits.",
	criteria: [`- AC-1: WHEN checks run THE SYSTEM SHALL verify the work. verify: check:${rows[0]!.id}`],
	checks: rows.map((row) => `| ${row.id} | ${row.command} | 1m | yes |`),
});
const guardCommand = (c: string): string | undefined =>
	/\bgit\s+push\b/.test(c) ? "Blocked by self-driving mode: git push leaves this machine, and that waits for your user."
	: /\bnpm\s+publish\b/.test(c) ? "Blocked by self-driving mode: npm publish leaves this machine, and that waits for your user." : undefined;

describe("blockedCheckCommand and approve_goal standing check validation", () => {
	it("returns undefined without checkCommand and fails closed when checkCommand throws", () => {
		const fixture = fixtures.create();
		expect(blockedCheckCommand("git push", fixture.dir)).toBeUndefined();
		const plain = publishGrant(fixture.commonDir);
		expect([blockedCheckCommand("git push", fixture.dir, plain), blockedCheckCommand("git push", fixture.dir)]).toEqual([undefined, undefined]);
		const throwing = publishGrant(fixture.commonDir, { id: "selfdrive-throw", checkCommand: () => { throw new Error("guard exploded"); } });
		expect([blockedCheckCommand("echo ok", fixture.dir, throwing), blockedCheckCommand("echo ok", fixture.dir)])
			.toEqual([expect.stringContaining("guard exploded"), expect.stringContaining("guard exploded")]);
	});

	it("refuses disallowed checks under a grant, approves after revising, and leaves user approval unchanged", async () => {
		const { fixture, h } = openAdapter(fixtures, { hasUI: false }), checkCommand = vi.fn((c: string) => guardCommand(c));
		const grant = publishGrant(fixture.commonDir, { checkCommand });
		const run = openRun(fixture.commonDir, (await h.tool("herder_run", { action: "start", goal: "verify checks" })).details.runId as string);
		writeFileSync(run.paths.goal, goalWithChecks([{ id: "ok", command: "echo ok" }, { id: "push", command: "git push origin main" }]));
		const refused = await h.tool("herder_run", { action: "approve_goal" });
		expect(refused.details).toMatchObject({ approved: false, blocked: true, grant: grant.id, blockedChecks: [{ id: "push", command: "git push origin main", reason: expect.stringContaining("git push") }] });
		expect([refused.content[0].text.includes("check push"), refused.content[0].text.includes("git push"), events(run, "goal.approved").length]).toEqual([true, true, 0]);
		expect(checkCommand).toHaveBeenCalledWith("echo ok", run.paths.worktrees);
		expect(checkCommand).toHaveBeenCalledWith("git push origin main", run.paths.worktrees);

		writeFileSync(run.paths.goal, goalWithChecks([{ id: "bad", command: "npm publish" }]));
		await expect(h.tool("herder_run", { action: "approve_goal" })).resolves.toMatchObject({ details: { approved: false, blocked: true } });
		expect(events(run, "goal.approved")).toHaveLength(0);
		writeFileSync(run.paths.goal, goalWithChecks([{ id: "unit", command: "echo ok" }]));
		await expect(h.tool("herder_run", { action: "approve_goal" })).resolves.toMatchObject({ details: { approved: true, approvedBy: "standing", grant: grant.id } });
		expect(events(run, "goal.approved")).toEqual([expect.objectContaining({ approvedBy: "standing", grant: grant.id })]);
		const workDir = tempDirs();
		await expect(runCheck({ id: "unit", command: "echo ok", timeoutMs: 5_000, integrate: true }, { cwd: workDir, commit: "abc123", outputs: tempOutputs(workDir) }))
			.resolves.toMatchObject({ id: "unit", passed: true, exitCode: 0, timedOut: false, tail: "ok" });

		standingRegistry().grants.clear();
		const ui = openAdapter(fixtures, { hasUI: true });
		const uiRun = openRun(ui.fixture.commonDir, (await ui.h.tool("herder_run", { action: "start", goal: "user approved goal" })).details.runId as string);
		writeFileSync(uiRun.paths.goal, goalWithChecks([{ id: "push", command: "git push origin main" }]));
		const approved = await ui.h.tool("herder_run", { action: "approve_goal" }), ev = events(uiRun, "goal.approved");
		expect([ui.h.confirm.mock.calls.length, approved.details, ev]).toMatchObject([1, { approved: true }, [{ approvedBy: "user" }]]);
		expect(approved.details).not.toHaveProperty("approvedBy");
		expect(ev[0]).not.toHaveProperty("grant");
	});
});

describe("runCheck under a standing grant", () => {
	const spec = (command: string, id = "check"): CheckSpec => ({ id, command, timeoutMs: 5_000, integrate: false });

	it("refuses to spawn /bin/sh when an active standing grant blocks the command", async () => {
		const dir = tempDirs(), outputs = tempOutputs(dir), sentinel = join(dir, "ran.txt"), checkCommand = vi.fn((c: string) => guardCommand(c));
		publishGrant(fixtures.create().commonDir, { checkCommand });
		const cmd = `echo ran > "${sentinel}" && git push origin main`, result = await runCheck(spec(cmd, "push"), { cwd: dir, commit: "abc123", outputs });
		expect(checkCommand).toHaveBeenCalledWith(cmd, dir);
		expect([existsSync(sentinel), result]).toMatchObject([false, { id: "push", commit: "abc123", passed: false, exitCode: 126, timedOut: false }]);
		expect([result.tail, outputs.read(result.logRef)]).toEqual([expect.stringContaining("Blocked by self-driving mode: git push"), expect.stringContaining("Blocked by self-driving mode: git push")]);
	});

	it.each([
		["benign commands while a standing grant is active", true, "ok", (s: string) => `echo ok > "${s}" && cat "${s}"`],
		["commands unchanged when no standing grant is active", false, "user", (s: string) => `echo user > "${s}" && echo "git push" >/dev/null && cat "${s}"`],
	])("runs %s", async (_label, withGrant, id, makeCmd) => {
		if (withGrant) publishGrant(fixtures.create().commonDir, { checkCommand: (c) => guardCommand(c) });
		const dir = tempDirs(), sentinel = join(dir, `${id}.txt`), result = await runCheck(spec(makeCmd(sentinel), id), { cwd: dir, commit: "abc123", outputs: tempOutputs(dir) });
		expect([existsSync(sentinel), result]).toMatchObject([true, { id, passed: true, exitCode: 0, timedOut: false, tail: id }]);
	});
});
