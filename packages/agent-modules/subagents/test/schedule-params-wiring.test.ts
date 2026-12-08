import { describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
	return { ...actual, runAgent: vi.fn() };
});

import { getDefaultMaxTurns, normalizeMaxTurns } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { resolveStorePath, ScheduleStore } from "../src/schedule-store.js";
import type { ScheduledSubagent } from "../src/types.js";
import { ctx, hermeticDir, makePi, textOf } from "./helpers/suite-b-fixtures.js";

const SESSION_ID = "sched-wiring-session";

async function runSchedule(params: Record<string, unknown>, settings?: Record<string, unknown>) {
	const hermetic = hermeticDir(settings ? { settings } : {});
	const { pi, tools, lifecycle } = makePi();
	try {
		subagentsExtension(pi);
		const c = ctx({ sessionManager: { getSessionId: vi.fn(() => SESSION_ID), getBranch: vi.fn(() => []) } });
		await lifecycle.get("session_start")?.({}, c);
		const args = { prompt: "do the thing", description: "nightly sweep", schedule: "0 3 * * * *", subagent_type: "worker", ...params };
		const reply = textOf(await tools.get("Agent").execute("tc-sched", args, undefined, undefined, c));
		let jobs: ScheduledSubagent[] = [];
		try {
			jobs = new ScheduleStore(resolveStorePath(c.cwd, SESSION_ID)).list();
		} catch {}
		return { reply, jobs };
	} finally {
		await lifecycle.get("session_shutdown")?.();
		hermetic.restore();
	}
}

describe("Agent tool -> persisted scheduled job", () => {
	it.each([
		[
			"run-shaping params",
			{ thinking: "high", isolated: true, isolation: "worktree" },
			{ thinking: "high", isolated: true, isolation: "worktree", prompt: "do the thing", enabled: true },
		],
		["normalized max_turns: 0", { max_turns: 0 }, { max_turns: normalizeMaxTurns(0) }],
		["default max_turns when omitted", {}, { max_turns: normalizeMaxTurns(getDefaultMaxTurns()) }],
		["caller subagent_type without fallback substitution", { subagent_type: "does-not-exist" }, { subagent_type: "does-not-exist" }],
	] as const)("persists %s", async (_label, params, expected) => {
		const { jobs, reply } = await runSchedule(params);
		expect(jobs, `expected one persisted job, reply was: ${reply}`).toHaveLength(1);
		for (const [k, v] of Object.entries(expected)) expect((jobs[0] as any)[k]).toBe(v);
		expect(reply).toContain("Scheduled");
	});
});

describe("Agent tool -> schedule restrictions", () => {
	it.each([
		["resume", { resume: "agent-123" }, undefined, "Cannot combine `schedule` with `resume` — schedules create fresh agents."],
		[
			"inherit_context",
			{ inherit_context: true },
			undefined,
			"Cannot combine `schedule` with `inherit_context` — there is no parent conversation at fire time.",
		],
		[
			"run_in_background: false",
			{ run_in_background: false },
			undefined,
			"Cannot combine `schedule` with `run_in_background: false` — scheduled jobs always run in background.",
		],
		[
			"schedulingEnabled: false",
			{},
			{ schedulingEnabled: false },
			"Scheduling is disabled in this project. Enable via /agents → Settings → Scheduling.",
		],
	] as const)("refuses %s", async (_label, params, settings, expectedReply) => {
		const { reply, jobs } = await runSchedule(params, settings);
		expect(reply).toBe(expectedReply);
		expect(jobs).toHaveLength(0);
	});

	it.each([{ run_in_background: true }, {}])("accepts %j", async (params) => {
		const { reply, jobs } = await runSchedule(params);
		expect(reply).toContain("Scheduled");
		expect(jobs).toHaveLength(1);
	});
});
