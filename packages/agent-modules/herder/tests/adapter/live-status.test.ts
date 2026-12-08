import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { externalAgents } from "../../src/adapter/external-agents.ts";
import { createRuntimeFactory } from "../../src/adapter/runtime.ts";
import { STATUS_KEY } from "../../src/config.ts";
import { activeRun, openRun } from "../../src/run/store.ts";
import { FakeRunner } from "../support/fake-runner.ts";
import { useGitFixtures } from "../support/git-fixture.ts";
import { builtinRoles, deferred, until } from "../support/helpers.ts";
import { openAdapter, startAndApprove, VALID_GOAL, type AdapterHarness, type FakeRuntime } from "./harness.ts";

const fixtures = useGitFixtures();
const status = (h: AdapterHarness) => h.statuses.get(STATUS_KEY) ?? "";
const ready = (h: AdapterHarness) => until(() => status(h) === "herder: ready · 0/3 tasks");
const expectReady = (h: AdapterHarness) => expect(status(h)).toBe("herder: ready · 0/3 tasks");
const launch = (h: AdapterHarness, script = "return 1") => h.tool("herder_workflow", { mode: "run", script });
const spyCheck = (rt: FakeRuntime, gate = deferred()) => { vi.spyOn(rt, "check").mockImplementation(async (_r, _s, report) => { report?.("checking unit"); await gate.promise; return []; }); return gate; };

async function approved(real = false, slowCheck = false) {
	const runner = new FakeRunner([{ match: "make change", files: { "change.txt": "changed\n" } }]);
	const { fixture, h } = openAdapter(fixtures, real ? { options: { createRuntime: createRuntimeFactory({ roles: builtinRoles }), runner: () => runner } } : {});
	const flag = join(fixture.dir, "check-release"), goalText = slowCheck ? VALID_GOAL.replace("| unit | true |", `| unit | while [ ! -f '${flag}' ]; do sleep 0.05; done |`) : VALID_GOAL;
	const { run } = await startAndApprove(h, fixture, { goal: "make change", goalText });
	writeFileSync(run.paths.plan, "- [ ] T1 (AC-1) first\n- [ ] T2 (AC-1) second\n- [ ] T3 (AC-1) third\n");
	return { h, run, fixture, runner, flag };
}

describe("live Herder status", () => {
	it("reports awaiting confirmations and clears direct verification, integration, and delivery states", async () => {
		const { fixture, h } = openAdapter(fixtures);
		await h.command("make change");
		writeFileSync(openRun(fixture.commonDir, activeRun(fixture.commonDir)!).paths.goal, VALID_GOAL);
		for (const [action, label, answer] of [["approve_goal", "awaiting goal approval", true], ["abort", "awaiting abort confirmation", false]] as const) {
			const pending = deferred<boolean>(); h.confirm.mockImplementationOnce(() => pending.promise);
			const call = h.tool("herder_run", { action });
			await until(() => status(h).includes(label)); pending.resolve(answer); await call;
		}
		const a = await approved(), rt = a.h.runtime(), pending = deferred(), c = new AbortController();
		vi.spyOn(rt, "verify").mockImplementation(async (sig, report) => { report?.("verifying · verifier"); await pending.promise; throw new Error(sig?.aborted ? "cancelled" : "verification failed"); });
		const verification = a.h.tool("herder_verify", {}, c.signal);
		await until(() => status(a.h).includes("verifying · verifier")); c.abort(); pending.resolve();
		await expect(verification).rejects.toThrow("cancelled"); expectReady(a.h);
		vi.spyOn(rt, "integrate").mockRejectedValueOnce(new Error("integration failed"));
		await expect(a.h.tool("herder_integrate", { source: "abc", message: "change", task: "T1" })).rejects.toThrow("integration failed"); expectReady(a.h);
		const conf = deferred<boolean>(); a.h.confirm.mockImplementationOnce(() => conf.promise);
		const delivery = a.h.tool("herder_deliver", {});
		await until(() => status(a.h).includes("awaiting delivery confirmation")); conf.resolve(false);
		await expect(delivery).resolves.toMatchObject({ details: { status: "cancelled" } }); expectReady(a.h);
	});

	it.each(["check", "launch"])("keeps the other work visible when the %s finishes first", async (first) => {
		const { h } = await approved(), rt = h.runtime(), gate = spyCheck(rt);
		await launch(h);
		const p = rt.launchProgress!;
		p.phase("T2: fix");
		p.activity({ key: "a", task: "T1", label: "worker one", phase: "T1: implement", phaseIsGlobal: true, state: "running" });
		p.activity({ key: "b", task: "T2", label: "worker two", phase: "T2: fix", phaseIsGlobal: true, state: "running" });
		p.activity({ key: "c", task: "T3", label: "worker three", phase: "T2: fix", phaseIsGlobal: true, state: "running" });
		const check = h.tool("herder_check", {});
		await until(() => status(h).includes("checking unit"));
		for (const part of ["T1 implement worker one", "T2 fix worker two", "3 steps", "phase: T2: fix"]) expect(status(h)).toContain(part);
		expect(status(h)).toMatch(/ · 0\/3 tasks$/);
		if (first === "check") { gate.resolve(); await check; expect([status(h).includes("T1 implement worker one"), status(h).includes("checking unit")]).toEqual([true, false]); rt.launches[0]!.settle(); }
		else { rt.launches[0]!.settle(); await until(() => !status(h).includes("worker one")); expect(status(h)).toContain("checking unit"); gate.resolve(); await check; }
		await ready(h);
	});

	it("prioritizes checks/steps/gate/log and handles early callbacks, sanitization, stop settlement, and stale callbacks", async () => {
		const s1 = await approved(), rt1 = s1.h.runtime(), g1 = spyCheck(rt1);
		await launch(s1.h);
		const p1 = rt1.launchProgress!;
		p1.log("latest\nmessage"); p1.phase("next phase");
		p1.activity({ key: "a", task: "T1", label: "a very long step description that would hide a gate", phase: "a lengthy phase description", stage: "gate unit", state: "running" });
		p1.activity({ key: "b", task: "T2", label: "another very long step description", state: "running" });
		const check = s1.h.tool("herder_check", {});
		await until(() => status(s1.h).includes("checking unit"));
		expect(status(s1.h)).toMatch(/^herder: checking unit · 2 steps · T1 gate unit · log: latest message/);
		expect([status(s1.h).includes("phase: next phase"), / · 0\/3 tasks$/.test(status(s1.h))]).toEqual([true, true]);
		g1.resolve(); await check; rt1.launches[0]!.settle(); await ready(s1.h);

		const { h, run } = await approved(), rt = h.runtime(), gate = deferred();
		rt.launchGate = gate.promise;
		rt.onLaunching = (p) => { p.phase(`T1: prepare\n\x1b[31m${"p".repeat(100)}`); p.log(`hello\r\n\x07${"x".repeat(100)}`); };
		const starting = launch(h);
		await until(() => status(h).includes("log:"));
		expect([status(h).includes("starting launch"), status(h).includes("phase: T1: prepare"), /[\x00-\x1f\x7f-\x9f]/.test(status(h)), status(h).length < 160]).toEqual([true, true, false, true]);
		const old = rt.launchProgress!; gate.resolve(); await starting; rt.holdOnStop = true;
		old.activity({ key: "a", task: "T1", label: "worker", state: "running", attempt: 1, startedAt: 100, session: {} });
		const agent = externalAgents().agents.get(`herder:${run.runId}:a:1@100`)!; expect(agent.status).toBe("running");
		const stopping = h.tool("herder_workflow", { mode: "stop" });
		await until(() => status(h).includes("stopping launch"));
		old.phase("stale phase"); old.log("stale log"); old.activity({ key: "late", label: "late step", state: "running" });
		expect(status(h)).not.toMatch(/stale|late/);
		old.activity({ key: "a", label: "worker", state: "settled", status: "stopped" });
		expect([externalAgents().agents.get(agent.id)?.status, status(h).includes("worker")]).toEqual(["stopped", false]);
		rt.launches[0]!.settle({ status: "stopped" }); await stopping;
		await launch(h, "return 2"); const before = status(h);
		old.phase("stale again"); old.log("stale again"); old.integrate("T9").update("stale integration");
		expect(status(h)).toBe(before);
	});

	it.each(["completed", "failed", "shutdown", "lost lock"] as const)("ignores launch callbacks after %s", async (event) => {
		const { h, run } = await approved(); await launch(h);
		const rt = h.runtime(), p = rt.launchProgress!; p.phase("working");
		if (event === "completed" || event === "failed") { rt.launches[0]!.settle({ status: event }); await ready(h); }
		else if (event === "shutdown") await h.shutdown();
		else {
			const now = new Date().toISOString();
			writeFileSync(run.paths.lock, JSON.stringify({ pid: process.pid + 1, host: "elsewhere", startedAt: now, heartbeatAt: now, sessionId: "session-z#00000000" }));
			await expect(h.tool("herder_step", { prompt: "x" })).rejects.toThrow(/lost run/);
		}
		p.phase("late"); p.log("late"); p.integrate("T9").update("late"); p.activity({ key: "late", label: "late", state: "running" });
		expect(event === "completed" || event === "failed" ? status(h) : h.statuses.has(STATUS_KEY)).toBe(event === "completed" || event === "failed" ? "herder: ready · 0/3 tasks" : false);
	});

	it("reports real verification cancellation, workflow integration checks, and concurrent manual checks", async () => {
		const v = await approved(true, true), c = new AbortController(), verification = v.h.tool("herder_verify", {}, c.signal);
		await until(() => status(v.h).includes("verifying · check unit"));
		c.abort(new Error("verification cancelled")); await expect(verification).rejects.toThrow("verification cancelled"); expectReady(v.h);

		const w = await approved(true, true), before = w.h.sent.length;
		await launch(w.h, 'phase("T1: integrate"); log("waiting for tests"); const s = await agent("make change", { task: "T1", label: "implement" }); return await integrate(s, { task: "T1", message: "add change" });');
		await until(() => status(w.h).includes("integrating · check unit"));
		expect([status(w.h).includes("phase: T1: integrate"), status(w.h).includes("log: waiting for tests"), / · 0\/3 tasks$/.test(status(w.h)), w.h.sent.length]).toEqual([true, true, true, before]);
		writeFileSync(w.flag, "go"); await until(() => status(w.h) === "herder: ready · 1/3 tasks"); expect(w.h.sent.length).toBe(before + 1);

		const m = await approved(true, true), base = m.run.state().integrationHead!;
		await launch(m.h, 'const s = await agent("make change", { task: "T1" }); return await integrate(s, { task: "T1", message: "add change", checks: [] });');
		const checks = [m.h.tool("herder_check", {}), m.h.tool("herder_check", {})];
		await until(() => existsSync(join(m.run.paths.worktrees, "check")) && existsSync(join(m.run.paths.worktrees, "check-1")));
		await until(() => m.run.state().integrationHead !== base);
		expect([status(m.h).includes("checking unit"), status(m.h).includes("1/3 tasks")]).toEqual([true, true]);
		writeFileSync(m.flag, "go");
		for (const res of await Promise.all(checks)) expect(res.details.checks[0]).toMatchObject({ passed: true, commit: base });
		await until(() => status(m.h) === "herder: ready · 1/3 tasks");
	});
});
