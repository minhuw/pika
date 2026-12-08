import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { STANDING_APPROVAL_KEY, STANDING_NOTE, standingGrant, standingRegistry, type StandingApproval } from "../../src/adapter/standing.ts";
import { isBlocked, isParked } from "../../src/adapter/status.ts";
import { STATUS_KEY } from "../../src/config.ts";
import { readLock } from "../../src/run/lock.ts";
import { listRuns, openRun, type RunStore } from "../../src/run/store.ts";
import { type GitFixture, useGitFixtures, useTempDirs } from "../support/git-fixture.ts";
import { events, publishGrant } from "../support/helpers.ts";
import { openAdapter, startAndApprove, VALID_GOAL, type AdapterHarness, type HarnessOptions } from "./harness.ts";

const fixtures = useGitFixtures({ beforeCleanup: () => { standingRegistry().grants.clear(); } }), tempDirs = useTempDirs("herder-standing-");
const session = (fixture: GitFixture, options: Partial<HarnessOptions> = {}) => openAdapter(fixtures, { fixture, ...options }).h;
const AUTHORIZATION = "The user lets this session implement and verify Herder runs in this repository while away; delivery waits for their return.";
const grant = (fixture: GitFixture, overrides: Partial<StandingApproval> = {}) =>
	publishGrant(fixture.commonDir, { id: "selfdrive-1", toplevel: fixture.dir, text: AUTHORIZATION, since: new Date(Date.now() - 60_000).toISOString(), ...overrides });
const audit = (h: AdapterHarness, kind: "improve" | "simplify", args = "") => h.commands.get(`herder-${kind}`).handler(args, h.ctx) as Promise<void>;
const runTool = (h: AdapterHarness, action: string, extra: object = {}) => h.tool("herder_run", { action, ...extra });
const lockOf = (run: RunStore) => readLock(run.paths.lock)?.sessionId ?? null;
const other = (fixture: GitFixture, first: string) => listRuns(fixture.commonDir).find((id) => id !== first)!;
const goalEvents = (run: RunStore) => events(run, "goal.approved");
const expectParts = (text: string, has: readonly string[], lacks: readonly string[] = []) => { for (const p of has) expect(text).toContain(p); for (const p of lacks) expect(text).not.toContain(p); };
const start = async (h: AdapterHarness, fixture: GitFixture, goal = "add a greeting to the CLI") => {
	const res = await runTool(h, "start", { goal }), runId = res.details.runId as string;
	return { runId, run: openRun(fixture.commonDir, runId), prompt: res.content[0].text as string };
};
const park = (run: RunStore) => run.journal.append({ t: "verify.completed", head: run.state().integrationHead!, checks: [], verdict: "met", criteria: [], verifierRan: false });
const block = (run: RunStore) => run.journal.append({ t: "verify.completed", head: run.state().integrationHead!, checks: [], verdict: "blocked", criteria: [{ id: "AC-1", status: "not_met", evidence: "WHEN the program runs cannot be satisfied" }], verifierRan: true });
const integrateMove = (run: RunStore) => run.journal.append({ t: "integrate.completed", key: "k", from: run.state().integrationHead!, source: "s", head: "d".repeat(40), tree: "t", message: "m", task: "T1", checks: [] });
const FINDINGS = [
	{ id: "1", title: "Delete the unused parser", summary: "No callers.", recommended: true }, { id: "2", title: "Merge the retry helpers", summary: "Two copies." },
	{ id: "3", title: "Drop the legacy flag", summary: "Only the parser reads it.", dependsOn: ["2"], recommended: true }, { id: "4", title: "Inline the wrapper", summary: "Forwards every call." },
];

describe("standing-approval registry, approve_goal, and pick_findings", () => {
	it("creates the registry lazily, matches by realpath of git common dir, and ignores malformed entries", () => {
		const fixture = fixtures.create(), g = globalThis as Record<symbol, unknown>, links = tempDirs();
		delete g[STANDING_APPROVAL_KEY];
		expect([standingGrant(fixture.commonDir), g[STANDING_APPROVAL_KEY]]).toEqual([undefined, { grants: new Map() }]);
		symlinkSync(fixture.dir, join(links, "checkout"));
		const value = grant(fixture, { commonDir: join(links, "checkout", ".git") });
		expect([standingGrant(fixture.commonDir), standingGrant(fixtures.create().commonDir)]).toEqual([value, undefined]);
		standingRegistry().grants.set("bad", { id: "bad", commonDir: fixture.commonDir } as StandingApproval);
		standingRegistry().grants.delete(value.id);
		expect(standingGrant(fixture.commonDir)).toBeUndefined();
	});

	it("approves without UI/dialog, validates and freezes goal.md, and skips dialog interactively", async () => {
		const { fixture, h } = openAdapter(fixtures, { hasUI: false }), value = grant(fixture), { run, prompt } = await start(h, fixture);
		expect(prompt).toContain(STANDING_NOTE);
		await expect(runTool(h, "approve_goal")).resolves.toMatchObject({ details: { approved: false, problems: expect.any(Array) } });
		expect(goalEvents(run)).toHaveLength(0);
		writeFileSync(run.paths.goal, VALID_GOAL);
		const res = await runTool(h, "approve_goal");
		expect([res.details, h.confirm.mock.calls.length, h.statuses.get(STATUS_KEY)]).toMatchObject([{ approved: true, approvedBy: "standing", grant: value.id }, 0, "herder: ready"]);
		expectParts(res.content[0].text, ["standing authorization (self-driving mode)", "Delivery still waits for the user"]);
		expect(goalEvents(run)).toEqual([expect.objectContaining({ approvedBy: "standing", authorization: AUTHORIZATION, grant: value.id, checks: [{ id: "unit", command: "true", timeoutMs: 60_000, integrate: true }] })]);
		await expect(runTool(h, "approve_goal")).resolves.toMatchObject({ details: { approved: true } });
		writeFileSync(run.paths.goal, `${VALID_GOAL}\nchanged\n`);
		await expect(runTool(h, "approve_goal")).rejects.toThrow(/frozen/);
		expect(goalEvents(run)).toHaveLength(1);
		const ui = openAdapter(fixtures); grant(ui.fixture);
		const { run: uiRun } = await start(ui.h, ui.fixture); writeFileSync(uiRun.paths.goal, VALID_GOAL);
		await expect(runTool(ui.h, "approve_goal")).resolves.toMatchObject({ details: { approved: true, approvedBy: "standing" } });
		expect(ui.h.confirm).not.toHaveBeenCalled();
	});

	it("ignores a grant for another repository and selects recommended findings under a matching grant", async () => {
		const { fixture, h: headless } = openAdapter(fixtures, { hasUI: false }); grant(fixtures.create());
		const first = await start(headless, fixture);
		expect(first.prompt).not.toContain(STANDING_NOTE);
		writeFileSync(first.run.paths.goal, VALID_GOAL);
		await expect(runTool(headless, "approve_goal")).rejects.toThrow(/interactive/);
		await expect(headless.tool("herder_pick_findings", { title: "Simplify", findings: FINDINGS })).rejects.toThrow(/interactive session/);
		await expect(runTool(headless, "abort")).rejects.toThrow(/interactive/);
		expect(goalEvents(first.run)).toHaveLength(0);
		const interactive = session(fixture, { sessionId: "session-b" });
		await headless.shutdown(); await interactive.command(`resume ${first.runId}`); await runTool(interactive, "approve_goal");
		expect([interactive.confirm.mock.calls.length, goalEvents(first.run)]).toEqual([1, [expect.objectContaining({ approvedBy: "user" })]]);
		expect(goalEvents(first.run)[0]).not.toHaveProperty("grant");
		const pick = openAdapter(fixtures, { hasUI: false }), value = grant(pick.fixture);
		const picked = await pick.h.tool("herder_pick_findings", { title: "Simplify · standard", findings: FINDINGS });
		expect([picked.details, picked.content[0].text, listRuns(pick.fixture.commonDir)])
			.toEqual([{ selected: ["1", "2", "3"], cancelled: false, via: "standing", grant: value.id }, "The user's standing authorization (self-driving mode) took the recommended findings and their dependencies, without asking. Selected 3 of 4: #1, #2, #3.", []]);
		await expect(pick.h.tool("herder_pick_findings", { title: "x", findings: [FINDINGS[0], FINDINGS[0]] })).rejects.toThrow(/Duplicate finding id/);
	});
});

describe("abort, deliver, and prompts under a standing authorization", () => {
	it("abandons standing-approved and post-grant runs without confirmation, but refuses older user-approved runs", async () => {
		const s1 = openAdapter(fixtures, { hasUI: false }), value = grant(s1.fixture), r1 = await startAndApprove(s1.h, s1.fixture, { viaTool: true }), rt1 = s1.h.runtime();
		const res1 = await runTool(s1.h, "abort");
		expect([res1.details, s1.h.confirm.mock.calls.length, rt1.calls.at(-1), r1.run.state().status, lockOf(r1.run)])
			.toEqual([{ runId: r1.runId, aborted: true, grant: value.id }, 0, ["abandon", `aborted under the user's standing authorization (grant ${value.id})`], "abandoned", null]);
		expect(res1.content[0].text).toContain("under the user's standing authorization");
		const s2 = openAdapter(fixtures), r2 = await startAndApprove(s2.h, s2.fixture, { viaTool: true });
		grant(s2.fixture, { since: new Date(Date.parse(r2.run.journal.read()[0]!.at)).toISOString() });
		await expect(runTool(s2.h, "abort")).resolves.toMatchObject({ details: { runId: r2.runId, aborted: true } });
		expect([s2.h.confirm.mock.calls.length, r2.run.state().status]).toEqual([1, "abandoned"]);
		const s3 = openAdapter(fixtures), r3 = await startAndApprove(s3.h, s3.fixture, { viaTool: true });
		grant(s3.fixture, { since: new Date(Date.now() + 60_000).toISOString() });
		await expect(runTool(s3.h, "abort")).rejects.toThrow(`Herder run ${r3.runId} predates the user's standing authorization (self-driving mode) and its goal was not approved under it, so abandoning it needs the user, who is away: leave the run as it is; they can abort it with /herder abort ${r3.runId}.`);
		expect([s3.h.confirm.mock.calls.length, r3.run.state().status]).toEqual([1, "approved"]);
		await s3.h.shutdown();
		const headless = session(s3.fixture, { hasUI: false, sessionId: "session-b" });
		await expect(runTool(headless, "abort")).rejects.toThrow(/predates the user's standing authorization/);
		expect([headless.confirm.mock.calls.length, r3.run.state().status]).toEqual([0, "approved"]);
		await headless.command(`abort ${r3.runId}`); expect(r3.run.state().status).toBe("abandoned");
	});

	it("refuses herder_deliver under a standing grant while /herder deliver still asks, and adapts prompts", async () => {
		const { fixture, h } = openAdapter(fixtures), { runId, run } = await startAndApprove(h, fixture, { viaTool: true });
		park(run);
		const value = grant(fixture), refusal = `herder_deliver is refused under the user's standing authorization (self-driving mode, grant ${value.id}): the user is away and delivery waits for them. Leave the verified run parked and report it; they deliver it with /herder deliver <runId> when they return.`;
		for (const call of [h.tool("herder_deliver", {}), h.tool("herder_deliver", { runId, mode: "branch" }), session(fixture, { hasUI: false, sessionId: "session-b" }).tool("herder_deliver", { runId })]) await expect(call).rejects.toThrow(refusal);
		expect([h.confirm.mock.calls.length, h.runtime().calls.some(([n]) => n === "deliver"), isParked(run.state())]).toEqual([1, false, true]);
		await h.command(`deliver ${runId}`);
		expect([h.confirm.mock.calls.length, run.state().status]).toEqual([2, "delivered"]);
		const plain = openAdapter(fixtures); await plain.h.command("add a greeting to the CLI");
		expectParts(plain.h.sent.at(-1).content, ["clarifying questions, only ones", "The user confirms the goal"], [STANDING_NOTE]);
		const p = openAdapter(fixtures); grant(p.fixture); await p.h.command("add a greeting to the CLI");
		expectParts(p.h.sent.at(-1).content, [STANDING_NOTE, "1. Read the relevant code. Ask the user nothing: they are away.", "The standing authorization approves the goal without asking"], ["clarifying questions, only ones", "The user confirms the goal"]);
		const pId = listRuns(p.fixture.commonDir).at(-1)!, pRun = openRun(p.fixture.commonDir, pId);
		await p.h.command(`resume ${pId}`);
		expectParts(p.h.sent.at(-1).content, ["The goal is not approved yet: ask the user nothing (they are away)"], ["finish clarifying"]);
		writeFileSync(pRun.paths.goal, VALID_GOAL); await runTool(p.h, "approve_goal"); await p.h.command(`resume ${pId}`);
		expectParts(p.h.sent.at(-1).content, ["then herder_verify; leave the verified run parked for the user (never call herder_deliver)."], ["herder_verify and herder_deliver"]);
		await p.h.command("abort"); await audit(p.h, "simplify", "--lang");
		expectParts(p.h.sent.at(-1).content, [STANDING_NOTE, "--lang was given without a language and the user is away: use the user's conversation language"], ["ask the user which language"]);
	});
});

describe("parked runs", () => {
	async function parkedRun(options: Partial<HarnessOptions> = {}) {
		const { fixture, h } = openAdapter(fixtures, options), { runId, run } = await startAndApprove(h, fixture);
		park(run); expect(isParked(run.state())).toBe(true);
		return { fixture, h, runId, run };
	}

	it("lets parked runs yield to new runs/audits, while unparked runs block and blocked runs yield only under a grant", async () => {
		const { fixture, h, runId: first, run } = await parkedRun(), lockId = h.herder.lockId(h.herder.session(h.ctx));
		expect(lockOf(run)).toBe(lockId);
		await audit(h, "improve"); expect(h.lastNotice()).toEqual({ level: "info", text: "Started the read-only /herder-improve audit." });
		await h.command("second goal");
		const second = other(fixture, first);
		expect([h.lastNotice(), second !== first, lockOf(run), lockOf(openRun(fixture.commonDir, second)), run.state().status, isParked(run.state()), h.statuses.get(STATUS_KEY)])
			.toMatchObject([{ level: "info", text: expect.stringContaining("Started Herder run") }, true, null, lockId, "approved", true, "herder: drafting goal"]);
		await audit(h, "simplify"); expect(h.lastNotice()).toMatchObject({ level: "error", text: expect.stringContaining(`/herder resume ${second}`) });
		await h.command(`resume ${first}`); expect(lockOf(openRun(fixture.commonDir, second))).toBeNull();
		await h.command(`resume ${second}`);
		expect([h.lastNotice(), lockOf(run), isParked(run.state())]).toEqual([{ text: `Resumed Herder run ${second}.`, level: "info" }, null, true]);

		const u = await parkedRun(); integrateMove(u.run); expect(isParked(u.run.state())).toBe(false);
		await u.h.command("second goal");
		expect(u.h.lastNotice()).toEqual({ level: "error", text: `Herder run ${u.runId} is unfinished in this session. Continue it with /herder resume ${u.runId}, abandon it with /herder abort ${u.runId}, or start another run in a separate session.` });
		await expect(runTool(u.h, "start", { goal: "another goal" })).rejects.toThrow(`/herder resume ${u.runId}`);
		await audit(u.h, "improve");
		expect([u.h.lastNotice(), listRuns(u.fixture.commonDir)]).toMatchObject([{ level: "error", text: expect.stringContaining(`/herder abort ${u.runId}`) }, [u.runId]]);
		park(u.run); expect(isParked(u.run.state())).toBe(true);
		u.run.journal.append({ t: "delivery.started", mode: "series", target: "main", tip: "d".repeat(40), onto: "e".repeat(40), commits: [] });
		expect(isParked(u.run.state())).toBe(false);
		await u.h.command("second goal"); expect(u.h.lastNotice()).toMatchObject({ level: "error" });

		const b = openAdapter(fixtures), { runId: b1, run: r1 } = await startAndApprove(b.h, b.fixture, { viaTool: true });
		block(r1); expect([isBlocked(r1.state()), isParked(r1.state())]).toEqual([true, false]);
		await b.h.command("second goal"); expect(b.h.lastNotice()).toMatchObject({ level: "error", text: expect.stringContaining(`/herder resume ${b1}`) });
		await expect(runTool(b.h, "start", { goal: "second goal" })).rejects.toThrow(`/herder resume ${b1}`);
		await audit(b.h, "improve");
		expect([b.h.lastNotice(), listRuns(b.fixture.commonDir)]).toMatchObject([{ level: "error", text: expect.stringContaining(`/herder abort ${b1}`) }, [b1]]);
		grant(b.fixture); await audit(b.h, "improve"); expect(b.h.lastNotice()).toEqual({ level: "info", text: "Started the read-only /herder-improve audit." });
		const { runId: b2, run: r2 } = await start(b.h, b.fixture, "second goal");
		expect([b2 !== b1, lockOf(r1), lockOf(r2), r1.state().status, isBlocked(r1.state())]).toEqual([true, null, b.h.herder.lockId(b.h.herder.session(b.h.ctx)), "approved", true]);
		writeFileSync(r2.paths.goal, VALID_GOAL); await runTool(b.h, "approve_goal"); block(r2); integrateMove(r2);
		expect(isBlocked(r2.state())).toBe(false);
		await expect(runTool(b.h, "start", { goal: "third goal" })).rejects.toThrow(`/herder resume ${b2}`);
	});

	it("refuses ambiguous unfinished runs until an id is given, lists parked runs in status, and delivers by id", async () => {
		const { fixture, h, runId: first, run } = await parkedRun();
		await h.command("status"); expect(h.lastNotice()!.text).toContain("Parked runs (verified, waiting for delivery): 1");
		await h.command("fix the login flow");
		const second = other(fixture, first), head = run.state().verification!.head;
		await h.command("status");
		const text = h.lastNotice()!.text, statusTool = await runTool(h, "status");
		expectParts(text, [`Herder run ${second}: fix the login flow`, `  ${first} add a greeting to the CLI — verified met at ${head.slice(0, 12)}; deliver with /herder deliver ${first}`], [`  ${second} fix`]);
		expect([statusTool.content[0].text, statusTool.details]).toMatchObject([text, { runId: second, parked: [{ runId: first, title: "add a greeting to the CLI", head }] }]);
		const b = session(fixture, { sessionId: "session-b" });
		await b.command(`deliver ${second}`);
		expect(b.lastNotice()).toMatchObject({ level: "error", text: expect.stringMatching(/in use: run is locked by session session-a/) });
		await h.shutdown();
		const listed = (t: string) => expectParts(t, ["2 Herder runs are unfinished", `${first} add a greeting to the CLI — parked (verified met, waiting for delivery)`, `${second} fix the login flow — not parked (drafting)`, "/herder deliver <runId>"]);
		for (const [name, params] of [["herder_step", { prompt: "x" }], ["herder_integrate", { source: "a", message: "m" }], ["herder_verify", {}], ["herder_check", {}], ["herder_deliver", {}], ["herder_run", { action: "record_decision", question: "q", answer: "a" }]] as const) {
			const err = await b.tool(name, params).then(() => undefined, (caught: Error) => caught);
			expect(err, name).toBeInstanceOf(Error); listed(err!.message);
		}
		for (const cmd of ["deliver", "resume", "abort"]) { await b.command(cmd); expect(b.lastNotice()).toMatchObject({ level: "error" }); listed(b.lastNotice()!.text); }
		expect([lockOf(run), lockOf(openRun(fixture.commonDir, second))]).toEqual([null, null]);
		await b.command(`resume ${second}`); expect(b.lastNotice()).toEqual({ text: `Resumed Herder run ${second}.`, level: "info" });
		await expect(runTool(b, "record_decision", { question: "q", answer: "a" })).resolves.toMatchObject({ details: { runId: second } });
		await b.command(`deliver ${first} branch`);
		expect([b.lastNotice(), b.confirm.mock.calls.length, b.runtime().calls.at(-1), run.state().status, lockOf(run), lockOf(openRun(fixture.commonDir, second))])
			.toMatchObject([{ level: "info" }, 1, ["deliver", { mode: "branch", curate: false }], "delivered", null, null]);
		await b.command("status"); expect(b.lastNotice()!.text).not.toContain("Parked runs");
		await expect(runTool(b, "record_decision", { question: "q", answer: "a" })).resolves.toMatchObject({ details: { runId: second } });
		const p2 = await parkedRun(); await p2.h.command("fix the login flow");
		await expect(p2.h.tool("herder_deliver", { runId: p2.runId, mode: "squash", curate: true })).resolves.toMatchObject({ details: { status: "delivered", mode: "squash" } });
		expect([p2.h.runtime().calls.at(-1), p2.run.state().status, listRuns(p2.fixture.commonDir).length]).toEqual([["deliver", { mode: "squash", curate: true }], "delivered", 2]);
		await expect(p2.h.tool("herder_deliver", { runId: p2.runId })).rejects.toThrow(/delivered/);
	});
});
