import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createEventBus, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { RUNTIME_REGISTRY_KEYS } from "../../../runtime-registry.ts";
import herderExtension from "../../index.ts";
import { parseCommand, UsageError } from "../../src/adapter/commands.ts";
import { FOLLOW_UP_TYPE } from "../../src/adapter/session.ts";
import { runCheck } from "../../src/checks/runner.ts";
import { ACTIVITY_REQUEST_EVENT, FOLLOWUP_RESULT_LIMIT, LOCK_STALE_MS, MAX_CLARIFYING_QUESTIONS, RUN_EVENT, STATUS_KEY } from "../../src/config.ts";
import { readLock } from "../../src/run/lock.ts";
import { activeRun, listRuns, openRun, type RunStore } from "../../src/run/store.ts";
import { useGitFixtures, useTempDirs } from "../support/git-fixture.ts";
import { deferred, events as journalEvents, withGlobalKey } from "../support/helpers.ts";
import { openAdapter, startAndApprove, VALID_GOAL, type AdapterHarness } from "./harness.ts";

const fixtures = useGitFixtures(), tempDirs = useTempDirs("herder-linked-");
const setup = (options: Parameters<typeof openAdapter>[1] = {}) => openAdapter(fixtures, options);
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const otherLock = (now = new Date()) => `${JSON.stringify({ pid: process.pid + 1, host: "elsewhere", startedAt: now.toISOString(), heartbeatAt: now.toISOString(), sessionId: "session-z#00000000" })}\n`;
const lockOf = (run: RunStore) => readLock(run.paths.lock)?.sessionId ?? null;
const props = (tool: any) => Object.keys(tool.parameters.properties).sort();
const wf = (h: AdapterHarness, mode: "validate" | "run" | "stop", extra: object = {}) => h.tool("herder_workflow", { mode, ...extra });
const runTool = (h: AdapterHarness, action: string, extra: object = {}, signal?: AbortSignal) => h.tool("herder_run", { action, ...extra }, signal);
const expectParts = (text: string, parts: readonly string[]) => { for (const p of parts) expect(text).toContain(p); };
const expectReleased = (h: AdapterHarness, run: RunStore, status: string) => expect([run.state().status, lockOf(run), h.statuses.has(STATUS_KEY)]).toEqual([status, null, false]);
const withAnswers = <T>(responses: unknown[], fn: () => Promise<T>) => withGlobalKey(RUNTIME_REGISTRY_KEYS.structuredUi, { request: vi.fn(async () => responses.shift()) }, fn);
const pendingConfirm = (h: AdapterHarness) => { const d = deferred<boolean>(); h.confirm.mockImplementationOnce(() => d.promise); return d; };
const started = async (options: Parameters<typeof openAdapter>[1] = {}) => {
	const { fixture, h } = setup(options); await h.command("add a greeting to the CLI");
	const runId = activeRun(fixture.commonDir)!; expect(runId).toBeTruthy();
	return { fixture, h, runId, run: openRun(fixture.commonDir, runId) };
};
const approved = async (options: Parameters<typeof openAdapter>[1] = {}) => {
	const { fixture, h } = setup(options), { runId, run } = await startAndApprove(h, fixture);
	expect(run.state().goal).toBeDefined(); return { fixture, h, runId, run };
};

describe("registration and command parsing", () => {
	it("registers commands, tools with documented schemas, /herder completions, and loads real extension cleanly", () => {
		const { h } = setup(), tool = (name: string) => h.tools.get(name);
		expect([[...h.commands.keys()], [...h.tools.keys()].sort()])
			.toEqual([["herder", "herder-improve", "herder-simplify"], ["herder_check", "herder_deliver", "herder_integrate", "herder_pick_findings", "herder_run", "herder_step", "herder_verify", "herder_workflow"]]);
		for (const [name, expectedProps, req] of [
			["herder_run", ["action", "answer", "goal", "question", "runId"], ["action"]], ["herder_workflow", ["args", "mode", "resume", "script", "scriptPath"], undefined],
			["herder_step", ["base", "effort", "fresh", "gate", "id", "label", "phase", "prompt", "role", "schema", "stallMs", "task", "timeoutMs", "write"], ["prompt"]],
			["herder_integrate", ["checks", "message", "source", "task"], ["message", "source"]], ["herder_check", ["checks", "commit"], undefined],
			["herder_verify", [], undefined], ["herder_deliver", ["curate", "mode", "runId"], []], ["herder_pick_findings", ["findings", "title"], undefined],
		] as const) { expect(props(tool(name))).toEqual(expectedProps); if (req) expect([...(tool(name).parameters.required ?? [])].sort()).toEqual(req); }
		expect([tool("herder_run").parameters.properties.action.anyOf.map((i: any) => i.const), tool("herder_workflow").parameters.properties.mode.anyOf.map((i: any) => i.const)])
			.toEqual([["start", "status", "approve_goal", "record_decision", "abort"], ["validate", "run", "stop"]]);
		for (const item of h.tools.values()) expect([item.defaultActive, item.description.length < 400]).toEqual([false, true]);
		const command = h.commands.get("herder"), values = (p: string) => command.getArgumentCompletions(p)?.map((i: { value: string }) => i.value);
		for (const [p, exp] of [
			["", ["status", "resume", "deliver", "abort", "clean", "help"]], ["re", ["resume"]],
			["deliver ", ["deliver series", "deliver branch", "deliver squash", "deliver uncommitted", "deliver --curate"]],
			["deliver squash --c", ["deliver squash --curate"]], ["deliver --curate s", ["deliver --curate series", "deliver --curate squash"]],
		] as const) expect(values(p)).toEqual(exp);
		for (const p of ["status", "abort", "deliver", "deliver squash", "deliver squash --curate", "add pagination"]) expect(values(p), p).toBeUndefined();
		const registered: string[] = [];
		expect(() => herderExtension({ on() {}, registerCommand: (n: string) => registered.push(`/${n}`), registerTool: (t: { name: string }) => registered.push(t.name), events: { on: () => () => {}, emit() {} } } as never)).not.toThrow();
		expect(registered).toEqual(expect.arrayContaining(["/herder", "/herder-improve", "/herder-simplify"]));
		expect(registered).toHaveLength(11);
	});
	it("parses exact first-word subcommands vs goal text", () => {
		for (const [input, expected] of [
			["", { action: "help" }], ["status", { action: "status", runId: undefined }], ["resume 20260101-000000-abcd", { action: "resume", runId: "20260101-000000-abcd" }],
			["deliver --curate squash", { action: "deliver", mode: "squash", curate: true }], ["deliver", { action: "deliver", mode: "series", curate: false }],
			["deliver 20260101-000000-abcd", { action: "deliver", runId: "20260101-000000-abcd", mode: "series", curate: false }],
			["deliver branch --curate 20260101-000000-abcd", { action: "deliver", runId: "20260101-000000-abcd", mode: "branch", curate: true }],
			["clean", { action: "clean" }], ["clean --finished", { action: "clean" }], ["statusbar shows the wrong branch", { action: "start", goal: "statusbar shows the wrong branch" }],
			["-- status page shows stale data", { action: "start", goal: "status page shows stale data" }], ["fix the\nlogin flow", { action: "start", goal: "fix the\nlogin flow" }],
		] as const) expect(parseCommand(input)).toEqual(expected);
	});
	it.each(["status page is broken", "deliver fast", "deliver series branch", "deliver 20260101-000000-abcd 20260101-000000-abce", "deliver 2026-01-01", "deliver --curate --curate", "abort a b", "clean --all", "--fast goal", "--", "help me"])(
		"rejects %s with usage", (args) => { expect(() => parseCommand(args)).toThrow(UsageError); expect(() => parseCommand(args)).toThrow(/Usage:/); },
	);
});

describe("/herder and herder_run", () => {
	it("creates a run, locks it, primes the model, refuses a second run, and reports start failure and usage", async () => {
		const { fixture, h, runId, run } = await started(), prompt = h.sent[0].content as string;
		expect([readFileSync(run.paths.goal, "utf8"), lockOf(run), h.runtime().calls, h.sent.length, h.statuses.get(STATUS_KEY), fixture.status()])
			.toEqual([expect.stringMatching(/^# Goal: add a greeting to the CLI/), expect.stringMatching(/^session-a#[0-9a-f]{8}$/), [["start"]], 1, "herder: drafting goal", ""]);
		expectParts(prompt, [runId, run.paths.goal, run.paths.plan, run.paths.notes, `at most ${MAX_CLARIFYING_QUESTIONS} clarifying questions`, "recommended answer", 'herder_run { action: "approve_goal" }', "# Herder"]);
		expect(prompt).not.toMatch(/^name: herder$/m);
		await h.command("something else");
		expect([h.lastNotice()?.level, listRuns(fixture.commonDir)]).toEqual(["error", [runId]]);
		expectParts(h.lastNotice()!.text, [`/herder resume ${runId}`, `/herder abort ${runId}`, "separate session"]);
		const broken = setup({ options: { createRuntime: () => { throw new Error("not wired yet"); } } });
		await broken.h.command("a goal");
		const failedRun = openRun(broken.fixture.commonDir, listRuns(broken.fixture.commonDir)[0]!);
		expect([broken.h.lastNotice(), activeRun(broken.fixture.commonDir), failedRun.state().status, lockOf(failedRun)]).toEqual([{ text: "not wired yet", level: "error" }, null, "failed", null]);
		const usage = setup(); await usage.h.command("deliver now");
		expect([usage.h.lastNotice()!.text.includes("Usage:"), usage.h.sent.length]).toEqual([true, 0]);
	});
	it("validates goal problems, journals goal.approved only after yes, enforces freeze, and refuses non-interactively", async () => {
		const { h, run } = await started(), invalid = await runTool(h, "approve_goal");
		expect([invalid.details.approved, invalid.details.problems.length > 0, h.confirm.mock.calls.length, run.state().goal]).toEqual([false, true, 0, undefined]);
		writeFileSync(run.paths.goal, VALID_GOAL); h.confirm.mockResolvedValueOnce(false);
		await expect(runTool(h, "approve_goal")).resolves.toMatchObject({ details: { approved: false } });
		expect(journalEvents(run, "goal.approved")).toHaveLength(0);
		await expect(runTool(h, "approve_goal")).resolves.toMatchObject({ details: { approved: true } });
		expect([h.confirm.mock.calls.length, h.confirm.mock.calls[1]![0], h.confirm.mock.calls[1]![1], h.statuses.get(STATUS_KEY)])
			.toEqual([2, expect.stringContaining("Add a greeting"), expect.stringContaining("| unit | true | 1m | yes |"), "herder: ready"]);
		expect(journalEvents(run, "goal.approved")).toEqual([expect.objectContaining({ approvedBy: "user", sha256: expect.stringMatching(/^[0-9a-f]{64}$/), checks: [{ id: "unit", command: "true", timeoutMs: 60_000, integrate: true }] })]);
		await expect(runTool(h, "approve_goal")).resolves.toMatchObject({ details: { approved: true } });
		expect(h.confirm).toHaveBeenCalledTimes(2);
		writeFileSync(run.paths.goal, `${VALID_GOAL}\n## Constraints\n- changed\n`);
		await expect(runTool(h, "approve_goal")).rejects.toThrow(/frozen/);
		const headless = await started({ hasUI: false }); writeFileSync(headless.run.paths.goal, VALID_GOAL);
		await expect(runTool(headless.h, "approve_goal")).rejects.toThrow(/interactive/);
		expect([headless.h.confirm.mock.calls.length, headless.run.state().goal]).toEqual([0, undefined]);
	});
	it("distinguishes dismissed, declined, and rejection-note responses from structured goal approval", async () => {
		const { h, run } = await started(); writeFileSync(run.paths.goal, VALID_GOAL);
		await withAnswers([undefined, { decision: "reject" }, { decision: "reject", note: "  Add a typecheck row to Checks  " }, { decision: "reject", note: "   " }, { decision: "approve" }], async () => {
			for (const [details, text] of [
				[{ approved: false, dismissed: true }, /closed without an answer.*Do not revise it/], [{ approved: false }, /did not approve/],
				[{ approved: false, note: "Add a typecheck row to Checks" }, "The user did not approve the goal: Add a typecheck row to Checks. Revise goal.md accordingly and call approve_goal again."],
				[{ approved: false }, "The user did not approve the goal. Ask what to change, revise goal.md, and call approve_goal again."],
			] as const) {
				const res = await runTool(h, "approve_goal"); expect(res.details).toEqual(details);
				if (typeof text === "string") expect(res.content[0].text).toBe(text); else expect(res.content[0].text).toMatch(text);
			}
			expect(journalEvents(run, "goal.approved")).toHaveLength(0);
			await expect(runTool(h, "approve_goal")).resolves.toMatchObject({ details: { approved: true } });
			expect(h.confirm).not.toHaveBeenCalled();
		});
	});
	it("records decisions, reports status, and aborts interactively after confirmation while stopping a launch", async () => {
		const { h: sH, run: sRun, runId: sId } = await started();
		await runTool(sH, "record_decision", { question: "Which locale?", answer: "en-US" });
		expect(sRun.state().decisions).toEqual([expect.objectContaining({ question: "Which locale?", answer: "en-US" })]);
		await expect(runTool(sH, "record_decision", { question: "q" })).rejects.toThrow(/question and an answer/);
		const status = await runTool(sH, "status");
		expectParts(status.content[0].text, [`Herder run ${sId}`, "Lock: this session"]);
		expect(status.details).toMatchObject({ runId: sId, status: "drafting", goalApproved: false });
		const headless = await started({ hasUI: false });
		await expect(runTool(headless.h, "abort")).rejects.toThrow(/interactive/);
		expect([headless.h.confirm.mock.calls.length, headless.run.state().status]).toEqual([0, "drafting"]);
		const { h, run, runId } = await approved();
		await wf(h, "run", { script: "return 1" }); writeFileSync(run.paths.goal, `${VALID_GOAL}\nchanged\n`);
		await withAnswers([undefined, { decision: "reject" }, { decision: "approve" }], async () => {
			for (const [details, re] of [[{ runId, aborted: false, dismissed: true }, /closed without an answer.*still active/], [{ runId, aborted: false }, /did not abort.*still active/]] as const) {
				const res = await runTool(h, "abort"); expect(res.details).toEqual(details); expect(res.content[0].text).toMatch(re);
			}
			expect([run.state().status, lockOf(run) !== null]).toEqual(["approved", true]);
			const rt = h.runtime(), aborted = await runTool(h, "abort");
			expect([aborted.details, aborted.content[0].text, rt.launches[0]!.stopped, rt.calls.at(-1)])
				.toEqual([{ runId, aborted: true }, `Abandoned Herder run ${runId}.`, "run aborted", ["abandon", "aborted by the user"]]);
			expectReleased(h, run, "abandoned");
			await expect(runTool(h, "abort")).rejects.toThrow(/No active Herder run/);
			await expect(runTool(h, "abort", { runId })).rejects.toThrow(/abandoned/);
		});
	});
});

describe("approved-goal guard and direct tools", () => {
	it.each([
		["herder_workflow", { mode: "validate", script: "return 1" }], ["herder_workflow", { mode: "run", script: "return 1" }],
		["herder_step", { prompt: "do it" }], ["herder_integrate", { source: "abc", message: "m" }], ["herder_check", {}], ["herder_verify", {}], ["herder_deliver", {}],
	])("%s refuses without an approved goal", async (name, params) => {
		const { h } = await started(); await expect(h.tool(name, params)).rejects.toThrow(/not approved yet/); expect(h.runtime().calls).toEqual([["start"]]);
	});
	it("runs direct tools, validates scripts, delivers interactively, and refuses without a run or UI", async () => {
		const empty = setup();
		await expect(empty.h.tool("herder_step", { prompt: "x" })).rejects.toThrow(/No active Herder run/);
		await expect(runTool(empty.h, "status")).resolves.toMatchObject({ content: [{ text: "No Herder runs in this repository." }] });
		const { h, run } = await approved();
		h.runtime().stepActivity = { key: "step-0", label: "implement", task: "T1", phase: "implement" };
		await expect(h.tool("herder_step", { prompt: "implement", task: "T1", gate: "unit", label: "implement" })).resolves.toMatchObject({ details: { status: "ok" } });
		expect(h.runtime().calls[1]).toEqual(["step", "implement", { task: "T1", gate: "unit", label: "implement" }]);
		await expect(h.tool("herder_step", { prompt: "x", gate: ["nope"] })).rejects.toThrow(/Unknown check id/);
		run.journal.append({ t: "step.completed", key: "impl-0", fingerprint: "f", status: "ok", commit: "e".repeat(40) });
		await h.tool("herder_integrate", { source: "impl-0", message: "Add greeting", task: "T1" });
		expect(h.runtime().calls.at(-1)).toEqual(["integrate", "e".repeat(40), { message: "Add greeting", task: "T1" }]);
		run.journal.append({ t: "step.completed", key: "ro-0", fingerprint: "f", status: "no_changes" });
		await expect(h.tool("herder_integrate", { source: "ro-0", message: "m" })).rejects.toThrow(/no commit/);
		await h.tool("herder_check", { checks: ["unit"] }); expect(h.runtime().calls.at(-1)).toEqual(["check", { checks: ["unit"] }]);
		await expect(h.tool("herder_verify", {})).resolves.toMatchObject({ details: { verdict: "met" } });
		await expect(wf(h, "validate", { script: 'const r = await agent("x", { role: "reviewer", gate: "unit" }); return r.status;' })).resolves.toMatchObject({ details: { ok: true } });
		const bad = await wf(h, "validate", { script: 'await agent("x", { role: "ghost", gate: "nope" });' });
		expect([bad.details.ok, bad.content[0].text]).toEqual([false, expect.stringMatching(/ghost/)]);
		await expect(wf(h, "validate")).rejects.toThrow(/exactly one/);
		h.confirm.mockResolvedValueOnce(false);
		await expect(h.tool("herder_deliver", {})).resolves.toMatchObject({ details: { status: "cancelled" } });
		expect(lockOf(run)).not.toBeNull();
		await expect(h.tool("herder_deliver", { mode: "branch" })).resolves.toMatchObject({ details: { status: "delivered", mode: "branch" } });
		expectReleased(h, run, "delivered");
		await expect((await started({ hasUI: false })).h.tool("herder_deliver", {})).rejects.toThrow(/interactive/);
	});
});

describe("background launches, activity, and shutdown", () => {
	it("returns at once, sends one follow-up on settle/failure, and handles stop, goal-change stop, and bad resume", async () => {
		const { h, run } = await approved();
		await expect(wf(h, "run", { script: "return 1", args: { n: 1 } })).resolves.toMatchObject({ details: { launch: 1 } });
		expect(h.statuses.get(STATUS_KEY)).toBe("herder: launch 1");
		await expect(wf(h, "run", { script: "return 2" })).rejects.toThrow(/still running/);
		await expect(h.tool("herder_step", { prompt: "x" })).rejects.toThrow(/waits until launch 1 settles/);
		const before = h.sent.length;
		h.runtime().launches[0]!.settle({ value: "x".repeat(FOLLOWUP_RESULT_LIMIT + 100), reused: 2, changed: 1, new: 3, resultRef: `outputs/${"a".repeat(64)}.txt` });
		await tick();
		const followUps = h.sent.slice(before), text = followUps[0]?.content as string;
		expect([followUps.length, followUps[0]?.customType, h.statuses.get(STATUS_KEY)]).toEqual([1, FOLLOW_UP_TYPE, "herder: ready"]);
		expectParts(text, ["launch 1", "completed", "2 reused, 1 changed, 3 new", join(run.paths.dir, "outputs", `${"a".repeat(64)}.txt`), "x".repeat(FOLLOWUP_RESULT_LIMIT)]);
		expect(text).not.toContain("x".repeat(FOLLOWUP_RESULT_LIMIT + 1));
		expect(h.pi.sendMessage).toHaveBeenLastCalledWith(expect.anything(), { triggerTurn: true, deliverAs: "followUp" });
		await expect(wf(h, "run", { script: "return 2", resume: 1 })).resolves.toMatchObject({ details: { launch: 2 } });
		expect(h.runtime().launches[1]!.request).toEqual({ source: "return 2", args: undefined, resume: 1 });
		h.runtime().launches[1]!.settle({ status: "failed", error: "boom" }); await tick();
		expectParts(h.sent.at(-1).content, ["failed", "Error: boom", "resume: 2"]);
		await expect(wf(h, "run", { script: "return 1", resume: 4 })).rejects.toThrow(/does not exist/);
		const s2 = await approved(); await wf(s2.h, "run", { script: "return 1" }); const b2 = s2.h.sent.length;
		await expect(wf(s2.h, "stop")).resolves.toMatchObject({ details: { launch: 1, status: "stopped" } });
		await tick(); expect(s2.h.sent).toHaveLength(b2);
		await expect(wf(s2.h, "stop")).rejects.toThrow(/No launch/);
		const s3 = await approved(); await wf(s3.h, "run", { script: "return 1" }); writeFileSync(s3.run.paths.goal, `${VALID_GOAL}\nmore\n`);
		await expect(wf(s3.h, "stop")).resolves.toMatchObject({ details: { launch: 1, status: "stopped" } });
		await expect(wf(s3.h, "validate", { script: "return 1" })).rejects.toThrow(/changed after approval/);
	});
	it("publishes running steps, replays on request, and clears everything on shutdown", async () => {
		const { h, run } = await approved(); await wf(h, "run", { script: "return 1" });
		const rt = h.runtime();
		rt.env.onActivity({ key: "impl-0", label: "implement greeting", task: "T2", phase: "integrate", state: "running", startedAt: 1_700_000_000_000 });
		expect([h.snapshots.at(-1), h.statuses.get(STATUS_KEY)])
			.toEqual([{ source: "herder", activities: [{ id: "step:impl-0", label: "Herder T2 · implement greeting", kind: "step", startedAt: 1_700_000_000_000 }] }, "herder: T2 integrate implement greeting"]);
		writeFileSync(run.paths.plan, "- [ ] T1 (AC-1) one\n- [ ] T2 (AC-1) two\n"); rt.env.onProgress();
		const count = h.snapshots.length; h.events.emit(ACTIVITY_REQUEST_EVENT, {});
		expect([h.statuses.get(STATUS_KEY), h.snapshots.length, h.snapshots.at(-1).activities.length]).toEqual(["herder: T2 integrate implement greeting · 0/2 tasks", count + 1, 1]);
		const before = h.sent.length; await h.shutdown();
		expect([rt.launches[0]!.stopped, h.sent.length, h.snapshots.at(-1), h.statuses.has(STATUS_KEY), lockOf(run)])
			.toEqual(["session shutdown", before, { source: "herder", activities: [] }, false, null]);
		expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith(STATUS_KEY, undefined);
		await h.shutdown(); expect(h.snapshots.at(-1)).toEqual({ source: "herder", activities: [] });
	});
});

describe("locks, resume, abort, clean, and run ownership", () => {
	it("takes over only a stale lock and refreshes heartbeat until shutdown", async () => {
		let now = Date.parse("2026-10-25T10:00:00Z");
		const clock = { now: () => new Date(now) }, { fixture, h: a, runId, run } = await started({ options: { lock: clock } });
		const { h: b } = setup({ fixture, sessionId: "session-b", options: { lock: clock } });
		await b.command("resume");
		expect(b.lastNotice()).toMatchObject({ level: "error", text: expect.stringMatching(/in use: run is locked by session session-a/) });
		await expect(runTool(b, "record_decision", { question: "q", answer: "a" })).rejects.toThrow(/in use/);
		expect(lockOf(run)).toMatch(/^session-a#[0-9a-f]{8}$/);
		now += LOCK_STALE_MS - 1_000; await b.command(`resume ${runId}`); expect(lockOf(run)).toMatch(/^session-a#[0-9a-f]{8}$/);
		now += 2_000; await b.command(`resume ${runId}`);
		expect([b.lastNotice(), lockOf(run), b.sent.at(-1).content]).toEqual([{ text: `Resumed Herder run ${runId}.`, level: "info" }, expect.stringMatching(/^session-b#[0-9a-f]{8}$/), expect.stringContaining(`continue Herder run ${runId}`)]);
		await runTool(a, "status"); expect((await runTool(a, "status")).content[0].text).toContain("Lock: session session-b");
		await a.shutdown(); expect(lockOf(run)).toMatch(/^session-b#[0-9a-f]{8}$/);
		let hbNow = Date.parse("2026-10-25T10:00:00Z");
		const hb = await started({ options: { lock: { now: () => new Date(hbNow) }, heartbeatMs: 20 } });
		hbNow += 60_000; await tick(60); expect(readLock(hb.run.paths.lock)?.heartbeatAt).toBe(new Date(hbNow).toISOString());
		await hb.h.shutdown(); expect(lockOf(hb.run)).toBeNull();
	});
	it("resume names unfinished launch, handles nothing to resume, status describes latest run, and abort/clean manage state and refs", async () => {
		const { fixture, h, runId, run } = await approved();
		await wf(h, "run", { script: "return 1", args: { tasks: ["T1"] } }); await h.shutdown();
		const { h: b } = setup({ fixture, sessionId: "session-b" }); await b.command("resume");
		expectParts(b.sent.at(-1).content, ["Launch 1 stopped", `scriptPath: "${join(run.paths.scripts, "1.js")}"`, 'args: {"tasks":["T1"]}', "resume: 1", VALID_GOAL.split("\n")[0]!, `## progress.md (${run.paths.progress})`]);
		expect([lockOf(run), activeRun(fixture.commonDir)]).toEqual([expect.stringMatching(/^session-b#[0-9a-f]{8}$/), runId]);
		const empty = setup();
		for (const args of ["resume", "resume 20200101-000000-abcd"]) { await empty.h.command(args); expect(empty.h.lastNotice()!.text).toMatch(/^nothing to resume/); }
		const st = await started(); await st.h.command("status");
		expectParts(st.h.lastNotice()!.text, [`Herder run ${st.runId}: add a greeting to the CLI`, "goal not approved"]);
		const c1 = await approved();
		await c1.h.command(`clean ${c1.runId}`); expect(c1.h.lastNotice()!.text).toMatch(/unfinished/);
		await wf(c1.h, "run", { script: "return 1" }); const rt = c1.h.runtime();
		mkdirSync(c1.run.paths.sessions, { recursive: true }); writeFileSync(join(c1.run.paths.sessions, "step.jsonl"), "{}\n");
		await c1.h.command("abort");
		expect([rt.launches[0]!.stopped, rt.calls.at(-1), existsSync(join(c1.run.paths.sessions, "step.jsonl"))]).toEqual(["run aborted", ["abandon", "aborted by the user"], true]);
		expectReleased(c1.h, c1.run, "abandoned");
		await c1.h.command("abort"); expect(c1.h.lastNotice()!.text).toMatch(/No unfinished Herder run/);
		await c1.h.command("clean");
		expect([c1.h.lastNotice()!.text.includes(c1.runId), existsSync(c1.run.paths.dir), existsSync(c1.run.paths.sessions), c1.fixture.git("for-each-ref", "refs/herder")]).toEqual([true, false, false, ""]);
		const c2 = await approved(), head = c2.fixture.head(), unrelated = "refs/herder/20260101-000000-ffff/base";
		for (const ref of [`refs/herder/${c2.runId}/base`, `refs/herder/${c2.runId}/integration`, unrelated]) c2.fixture.git("update-ref", ref, head);
		await c2.h.command("abort"); expect([c2.run.state().status, existsSync(c2.run.paths.worktrees)]).toEqual(["abandoned", false]);
		await c2.h.command(`clean ${c2.runId}`);
		expect([c2.h.lastNotice(), c2.fixture.git("for-each-ref", `refs/herder/${c2.runId}`), c2.fixture.git("for-each-ref", unrelated).includes(unrelated), existsSync(c2.run.paths.dir), existsSync(c2.run.paths.worktrees)])
			.toEqual([{ text: `Deleted 1 Herder run(s): ${c2.runId}.`, level: "info" }, "", true, false, false]);
	});
	it("keeps lock until held stop settles, notifies once on lost lock, and enforces ownership/journal/goal guards", async () => {
		const s1 = await approved({ options: { stopWaitMs: 20 } }); await wf(s1.h, "run", { script: "return 1" });
		const rt1 = s1.h.runtime(); rt1.holdOnStop = true; await s1.h.shutdown();
		expect([rt1.launches[0]!.stopped, lockOf(s1.run)]).toEqual(["session shutdown", expect.stringMatching(/^session-a#/)]);
		const { h: reloaded } = setup({ fixture: s1.fixture, sessionId: "session-a" });
		await reloaded.command(`resume ${s1.runId}`); expect(reloaded.lastNotice()).toMatchObject({ level: "error", text: expect.stringMatching(/in use/) });
		rt1.launches[0]!.settle({ status: "stopped" }); await tick(); expect(lockOf(s1.run)).toBeNull();
		await reloaded.command(`resume ${s1.runId}`);
		expect([reloaded.lastNotice(), lockOf(s1.run)]).toEqual([{ text: `Resumed Herder run ${s1.runId}.`, level: "info" }, reloaded.herder.lockId(reloaded.herder.session(reloaded.ctx))]);
		const s2 = await approved({ options: { heartbeatMs: 15 } }); await wf(s2.h, "run", { script: "return 1" });
		const before = s2.h.sent.length; writeFileSync(s2.run.paths.lock, otherLock()); await tick(60);
		const msgs = s2.h.sent.slice(before);
		expect([s2.h.runtime().launches[0]!.stopped, msgs.length, msgs[0], s2.h.lastNotice(), s2.h.runtime().env.signal.aborted, lockOf(s2.run)])
			.toMatchObject(["run lock lost", 1, { customType: FOLLOW_UP_TYPE, details: { launch: 1, status: "stopped" } }, { level: "warning" }, true, "session-z#00000000"]);
		expectParts(msgs[0].content, ["lost the run lock", "session-z#00000000"]);
		await expect(s2.h.tool("herder_step", { prompt: "x" })).rejects.toThrow(/in use/);
		const s3 = await approved(); writeFileSync(s3.run.paths.lock, otherLock());
		await expect(s3.h.tool("herder_step", { prompt: "x" })).rejects.toThrow(/lost run .*session-z/);
		expect([s3.h.runtime().calls.filter(([n]) => n === "step").length, lockOf(s3.run)]).toEqual([0, "session-z#00000000"]);
		let now = Date.parse("2026-10-25T10:00:00Z");
		const s4 = await started({ options: { lock: { now: () => new Date(now) } } });
		writeFileSync(s4.run.paths.journal, `{oops\n${readFileSync(s4.run.paths.journal, "utf8")}`); expect(() => s4.run.state()).toThrow(/corrupt at line 1/);
		writeFileSync(s4.run.paths.lock, otherLock(new Date(now)));
		const holder = readLock(s4.run.paths.lock)!, refs = s4.fixture.git("for-each-ref", "refs/herder");
		now += 5_000; await s4.h.command(`clean ${s4.runId}`);
		expect([s4.h.lastNotice(), existsSync(s4.run.paths.journal), readLock(s4.run.paths.lock), s4.fixture.git("for-each-ref", "refs/herder")])
			.toMatchObject([{ level: "error", text: expect.stringContaining(`Herder run ${s4.runId} is in use: run is locked by session ${holder.sessionId} (pid ${holder.pid} on elsewhere, heartbeat 5s ago)`) }, true, holder, refs]);
		now += LOCK_STALE_MS; await s4.h.command(`clean ${s4.runId}`);
		expect([s4.h.lastNotice(), existsSync(s4.run.paths.dir)]).toEqual([{ text: `Deleted 1 Herder run(s): ${s4.runId}.`, level: "info" }, false]);
		const s5 = await approved(); writeFileSync(s5.run.paths.goal, `${VALID_GOAL}\nmore\n`);
		await expect(s5.h.tool("herder_step", { prompt: "x" })).rejects.toThrow(/changed after approval/);
		await expect(s5.h.tool("herder_verify", {})).rejects.toThrow(/changed after approval/);
		await s5.h.command("abort");
		await expect(runTool(s5.h, "record_decision", { runId: s5.runId, question: "q", answer: "a" })).rejects.toThrow(/abandoned/);
		expect(lockOf(s5.run)).toBeNull();
	});
});

describe("tracked tool calls", () => {
	it("propagates tool-call abort signals to steps and approval dialogs, and cancels running steps on abort/shutdown", async () => {
		const s1 = await approved(), c1 = new AbortController(), gate = deferred(); s1.h.runtime().stepGate = gate.promise;
		const step1 = s1.h.tool("herder_step", { prompt: "x" }, c1.signal); await tick(); c1.abort();
		await expect(step1).resolves.toMatchObject({ details: { status: "stopped" } }); expect(s1.h.runtime().env.signal.aborted).toBe(false); gate.resolve();
		const s2 = await approved(), rt2 = s2.h.runtime(); rt2.stepGate = new Promise(() => {});
		const step2 = s2.h.tool("herder_step", { prompt: "x" }); await tick();
		for (const name of ["herder_deliver", "herder_verify"]) await expect(s2.h.tool(name, {})).rejects.toThrow(/running Herder tool call/);
		await s2.h.command("abort"); await expect(step2).resolves.toMatchObject({ details: { status: "stopped" } });
		const names = rt2.calls.map(([n]) => n);
		expect([names.indexOf("step settled") < names.indexOf("abandon"), s2.run.state().status, lockOf(s2.run)]).toEqual([true, "abandoned", null]);
		const s3 = await approved(); s3.h.runtime().stepGate = new Promise(() => {});
		const step3 = s3.h.tool("herder_step", { prompt: "x" }); await tick(); await s3.h.shutdown();
		await expect(step3).resolves.toMatchObject({ details: { status: "stopped" } }); expect(lockOf(s3.run)).toBeNull();
		const s4 = await started(), c4 = new AbortController(); writeFileSync(s4.run.paths.goal, VALID_GOAL);
		await runTool(s4.h, "approve_goal", {}, c4.signal);
		const sig = s4.h.confirm.mock.calls[0]![2]!.signal!; expect(sig.aborted).toBe(false); c4.abort(); expect(sig.aborted).toBe(true);
	});
	it("coordinates launch startup vs shutdown, delivery confirmation vs tools, checks alongside launch, and abort during approval", async () => {
		const s1 = await approved(), rt1 = s1.h.runtime(), lGate = deferred(); rt1.launchGate = lGate.promise;
		const launch = wf(s1.h, "run", { script: "return 1" }); await tick();
		const shutting = s1.h.shutdown(); lGate.resolve(); await shutting;
		await expect(launch).rejects.toThrow(/stopped/); expect([rt1.launches[0]!.stopped, lockOf(s1.run)]).toEqual(["the session closed", null]);
		const s2 = await approved(), ans2 = pendingConfirm(s2.h), delivery = s2.h.command("deliver"); await tick();
		await expect(wf(s2.h, "run", { script: "return 1" })).rejects.toThrow(/waits until the running Herder tool call finishes/);
		await expect(s2.h.tool("herder_check", {})).rejects.toThrow(/waits until the running Herder tool call finishes/);
		ans2.resolve(true); await delivery;
		const n2 = s2.h.runtime().calls.map(([n]) => n);
		expect([s2.h.lastNotice()?.level, n2.includes("launch"), n2.includes("check"), s2.run.state().status]).toEqual(["info", false, false, "delivered"]);
		const s3 = await approved(); await wf(s3.h, "run", { script: "return 1" });
		await expect(s3.h.tool("herder_check", {})).resolves.toMatchObject({ details: { checks: [] } });
		s3.h.runtime().launches[0]!.settle(); await tick(); s3.h.runtime().stepGate = new Promise(() => {});
		const step = s3.h.tool("herder_step", { prompt: "x" }); await tick();
		await expect(wf(s3.h, "run", { script: "return 2" })).rejects.toThrow(/waits until the running Herder tool call finishes/);
		expect(s3.h.runtime().launches).toHaveLength(1);
		await s3.h.command("abort"); await expect(step).resolves.toMatchObject({ details: { status: "stopped" } });
		const s4 = await started(); writeFileSync(s4.run.paths.goal, VALID_GOAL);
		const ans4 = pendingConfirm(s4.h), approval = runTool(s4.h, "approve_goal"); await tick();
		const abort = s4.h.command("abort"); await tick(); ans4.resolve(true); await abort;
		await expect(approval).rejects.toThrow(/being stopped/);
		expect([s4.h.lastNotice()?.level, journalEvents(s4.run, "goal.approved").length, s4.run.state().status, lockOf(s4.run)]).toEqual(["info", 0, "abandoned", null]);
	});
});

describe("herder:run events and concurrent active runs", () => {
	it("announces runs on start, debounced journal appends, shutdown flush, and resume", async () => {
		const events = createEventBus(), announced: unknown[] = []; events.on(RUN_EVENT, (p) => announced.push(p));
		const { fixture, h, runId, run } = await started({ events, options: { runEventDelayMs: 20 } });
		const expected = { runId, runDir: run.paths.dir, journalPath: run.paths.journal, goalPath: run.paths.goal, planPath: run.paths.plan, repo: basename(fixture.dir), title: "add a greeting to the CLI" };
		expect([announced, run.journal.read()[0], run.state().sessionId]).toMatchObject([[expected], { t: "run.started", sessionId: "session-a" }, "session-a"]);
		const journal = h.runtime().env.run.journal;
		journal.append({ t: "decision.recorded", question: "q1", answer: "a1" }); journal.append({ t: "decision.recorded", question: "q2", answer: "a2" });
		expect(announced).toHaveLength(1); await vi.waitFor(() => expect(announced).toHaveLength(2));
		await tick(60); expect(announced).toHaveLength(2);
		journal.append({ t: "decision.recorded", question: "q3", answer: "a3" }); await h.shutdown(); expect(announced).toHaveLength(3);
		journal.append({ t: "decision.recorded", question: "q4", answer: "a4" }); await tick(60); expect(announced).toHaveLength(3);
		await setup({ fixture, sessionId: "session-b", events }).h.command(`resume ${runId}`);
		expect([announced.length, announced.every((p) => JSON.stringify(p) === JSON.stringify(expected))]).toEqual([4, true]);
	});
	it.each(["linked-worktree", "pika-project"] as const)("names the repo properly for %s", async (mode) => {
		const fixture = fixtures.create(), events = createEventBus(), announced: Array<{ repo: string }> = [];
		events.on(RUN_EVENT, (p) => announced.push(p as { repo: string }));
		let cwd = fixture.dir, expectedRepo = basename(fixture.dir);
		if (mode === "linked-worktree") { cwd = join(realpathSync(tempDirs()), "feature-checkout"); fixture.git("worktree", "add", "-q", "-b", "feature", cwd); }
		else { const d = join(fixture.dir, ".pi", "pika"); mkdirSync(d, { recursive: true }); writeFileSync(join(d, ".gitignore"), "*\n"); writeFileSync(join(d, "project.json"), JSON.stringify({ remote: null, project: "named-app" })); expectedRepo = "named-app"; }
		const { h } = setup({ fixture, cwd, events }); await h.command("add a greeting to the CLI");
		const runId = activeRun(fixture.commonDir)!;
		if (mode === "linked-worktree") { expect(openRun(fixture.commonDir, runId).journal.read()[0]).toMatchObject({ t: "run.started", repo: cwd }); expect(basename(fixture.dir)).not.toBe(basename(cwd)); }
		expect(announced).toEqual([expect.objectContaining({ runId, repo: expectedRepo })]); await h.shutdown();
	});
	it("isolates per-session footers, scopes ActivityBoard by run, and clears only the shutting-down session's run", async () => {
		const peer = (h: AdapterHarness, sessionId: string) => {
			const statuses = new Map<string, string>(), notices: Array<{ text: string; level?: string }> = [];
			const ctx = { mode: "rpc", hasUI: true, cwd: h.ctx.cwd, ui: { notify: vi.fn((t: string, l?: string) => notices.push({ text: t, level: l })), setStatus: vi.fn((k: string, v?: string) => (v ? statuses.set(k, v) : statuses.delete(k))), confirm: vi.fn(async () => true) }, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined }, modelRegistry: {}, model: undefined } as unknown as ExtensionContext;
			const shutdown = async () => { for (const fn of h.handlers.get("session_shutdown") ?? []) await fn({ type: "session_shutdown" }, ctx); };
			fixtures.cleanup(shutdown);
			return { ctx, statuses, shutdown, tool: (name: string, params: unknown, sig?: AbortSignal) => h.tools.get(name).execute("call", params, sig, undefined, ctx) };
		};
		const { fixture, h: a } = setup(), b = peer(a, "session-b"), c = peer(a, "session-c");
		const { runId: r1, run: run1 } = await startAndApprove(a, fixture, { viaTool: true, goal: "first goal" });
		const { runId: r2, run: run2 } = await startAndApprove(b as unknown as AdapterHarness, fixture, { viaTool: true, goal: "second goal" });
		expect(r2).not.toBe(r1);
		await wf(a, "run", { script: "return 1" }); await b.tool("herder_workflow", { mode: "run", script: "return 2" });
		expect([a.statuses.get(STATUS_KEY), b.statuses.get(STATUS_KEY)]).toEqual(["herder: launch 1", "herder: launch 1"]);
		const [rt1, rt2] = [a.runtimes[0]!, a.runtimes[1]!];
		rt1.env.onActivity({ key: "impl-0", label: "implement one", task: "T1", phase: "implement", state: "running", startedAt: 100 });
		expect([a.snapshots.at(-1), a.statuses.get(STATUS_KEY), b.statuses.get(STATUS_KEY)])
			.toEqual([{ source: "herder", activities: [{ id: "step:impl-0", label: "Herder T1 · implement one", kind: "step", startedAt: 100 }] }, "herder: T1 implement implement one", "herder: launch 1"]);
		rt2.env.onActivity({ key: "impl-0", label: "implement two", task: "T2", phase: "verify", state: "running", startedAt: 200 });
		expect([a.snapshots.at(-1), a.statuses.get(STATUS_KEY), b.statuses.get(STATUS_KEY)]).toEqual([
			{ source: "herder", activities: [{ id: `step:${r1}:impl-0`, label: `Herder ${r1} · T1 · implement one`, kind: "step", startedAt: 100 }, { id: `step:${r2}:impl-0`, label: `Herder ${r2} · T2 · implement two`, kind: "step", startedAt: 200 }] },
			"herder: T1 implement implement one", "herder: T2 verify implement two",
		]);
		const beforeIdle = a.snapshots.length; await c.shutdown();
		expect([a.snapshots.length, a.snapshots.at(-1).activities.length]).toEqual([beforeIdle + 1, 2]);
		await a.shutdown();
		const onlyB = { source: "herder", activities: [{ id: "step:impl-0", label: "Herder T2 · implement two", kind: "step", startedAt: 200 }] };
		expect([rt1.launches[0]!.stopped, rt2.launches[0]!.stopped, lockOf(run1), lockOf(run2), a.statuses.has(STATUS_KEY), b.statuses.get(STATUS_KEY), a.snapshots.at(-1)])
			.toEqual(["session shutdown", undefined, null, expect.stringMatching(/^session-b#/), false, "herder: T2 verify implement two", onlyB]);
		await a.shutdown(); expect(a.snapshots.at(-1)).toEqual(onlyB);
	});
	it("aborts only its own live check on shutdown and reports other unfinished runs and lock holders in status", async () => {
		const { fixture, h: a, run: runA } = await approved(), { h: b } = setup({ fixture, sessionId: "session-b" });
		const { run: runB } = await startAndApprove(b, fixture, { viaTool: true, goal: "parallel check goal" });
		const checkA = runCheck({ id: "a-slow", command: "sleep 5", timeoutMs: 10_000, integrate: false }, { cwd: fixture.dir, commit: fixture.head(), outputs: runA.outputs, signal: a.runtime().env.signal });
		const checkB = runCheck({ id: "b-live", command: "sleep 0.25", timeoutMs: 10_000, integrate: false }, { cwd: fixture.dir, commit: fixture.head(), outputs: runB.outputs, signal: b.runtime().env.signal });
		await tick(60); await a.shutdown();
		await expect(checkA).rejects.toThrow(/session shutdown/);
		await expect(checkB).resolves.toMatchObject({ id: "b-live", passed: true, exitCode: 0, timedOut: false });
		const s = setup(), { h: sb } = setup({ fixture: s.fixture, sessionId: "session-b" });
		const r1 = (await runTool(s.h, "start", { goal: "first feature" })).details.runId as string;
		const { runId: r2 } = await startAndApprove(sb, s.fixture, { viaTool: true, goal: "second feature" });
		const lockIdA = s.h.herder.lockId(s.h.herder.session(s.h.ctx));
		await sb.command("status"); const lockedText = sb.lastNotice()!.text, statusTool = await runTool(sb, "status");
		expectParts(lockedText, [`Herder run ${r2}: second feature`, "Other unfinished runs: 1", `  ${r1} first feature — drafting (locked by session ${lockIdA})`]);
		expect([statusTool.content[0].text, statusTool.details]).toMatchObject([lockedText, { runId: r2, parked: [], otherUnfinished: [{ runId: r1, title: "first feature", status: "drafting" }] }]);
		await s.h.shutdown(); await sb.command("status");
		expectParts(sb.lastNotice()!.text, ["Other unfinished runs: 1", `  ${r1} first feature — drafting (unlocked; continue with /herder resume ${r1})`]);
	});
});
