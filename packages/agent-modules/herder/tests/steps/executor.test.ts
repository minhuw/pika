import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { hashGoal, parseGoal } from "../../src/artifacts/goal.ts";
import { INLINE_TEXT_LIMIT } from "../../src/config.ts";
import { cleanupRun } from "../../src/deliver/deliver.ts";
import { Occurrences, stepId, stepKey } from "../../src/journal/keys.ts";
import { stepRef, worktreePath } from "../../src/run/paths.ts";
import { launchScript } from "../../src/steps/launch.ts";
import { AgentError, type AgentOptions, type AgentRunRequest, type FaultPoint } from "../../src/types.ts";
import { verifyRun } from "../../src/verify/verify.ts";
import { fakeRole } from "../support/fake-runner.ts";
import { useTempDirs } from "../support/git-fixture.ts";
import { events, listWorktrees, refsOf } from "../support/helpers.ts";
import { CHECKS, deferred, fakeIntegrator, type Harness, until, withRun } from "./harness.ts";

const FEATURE = { match: "add the feature", files: { "feature.txt": "feature\n" }, text: "added" };
const crashAt = (point: FaultPoint) => ({ hit(at: FaultPoint) { if (at === point) throw new Error(`crash at ${at}`); } });
const slot = (h: Harness, name: string) => worktreePath(h.vcs.commonDir(), h.store.runId, name);
const keyOf = (prompt = "add the feature", role = "worker") => stepKey(stepId("agent", role, prompt), 0);
const refOf = (h: Harness, key = keyOf()) => stepRef(h.store.runId, key);
const doneEvs = (h: Harness) => events(h.store, "step.completed");
const failEvs = (h: Harness) => events(h.store, "step.failed");
const crashAfterRef = (h: Harness, opts?: AgentOptions) => expect(h.executor({ faults: crashAt("after-ref") }).run("add the feature", opts)).rejects.toThrow("crash at after-ref");
const tempDir = useTempDirs("herder-gate-");
const otherBase = (h: Harness, files: Record<string, string> = { "other.txt": "o\n" }) => { const c = h.fixture.commit("second", files); h.fixture.git("reset", "-q", "--hard", h.head); return c; };
const sessionFiles = (dir: string, ...ids: string[]) => { mkdirSync(dir, { recursive: true }); return ids.map((id) => { const f = join(dir, `${id}.jsonl`); writeFileSync(f, `${JSON.stringify({ type: "session", id })}\n`); return f; }); };

describe("step executor", () => {
	it("commits, pins ref, journals, reuses across reopen, reruns on missing ref, and handles no_changes/squash/long text", () => withRun(async (h) => {
		const long = "x".repeat(INLINE_TEXT_LIMIT + 1);
		h.runner.add(
			FEATURE, { match: "look around", text: "nothing to do" }, { match: "talk a lot", text: long },
			{ match: "commit it", edit(cwd) { writeFileSync(join(cwd, "one.txt"), "1\n"); execFileSync("git", ["add", "-A"], { cwd }); execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "agent commit"], { cwd }); writeFileSync(join(cwd, "two.txt"), "2\n"); } },
		);
		const first = await h.executor().run("add the feature");
		expect(first).toMatchObject({ status: "ok", text: "added", reused: false });
		expect(first.commit).toMatch(/^[0-9a-f]{40}$/);
		expect([h.vcs.readRef(refOf(h, first.key)), h.vcs.parentsOf(first.commit!), h.fixture.git("show", `${first.commit}:feature.txt`), h.runner.calls[0]!.cwd, h.types()])
			.toEqual([first.commit, [h.head], "feature", slot(h, "rw-0"), ["run.started", "step.started", "step.completed"]]);
		expect(h.vcs.trailers(first.commit!)).toMatchObject({ "herder-step": first.key });
		expect(events(h.store, "step.started")[0]).toMatchObject({ key: first.key, occurrence: 0, attempt: 1, role: "worker", write: true, base: h.head });
		expect(doneEvs(h)[0]).toMatchObject({ status: "ok", commit: first.commit, ref: refOf(h, first.key), text: "added" });
		h.assertClean();

		expect(await h.executor({ store: h.reopen() }).run("add the feature")).toEqual({ ...first, reused: true });
		expect(h.runner.calls).toHaveLength(1);
		h.vcs.deleteRefs(refOf(h, first.key));
		const again = await h.executor().run("add the feature");
		expect([again.reused, h.runner.calls.length, h.vcs.readRef(refOf(h, first.key))]).toEqual([false, 2, again.commit]);

		const none = await h.executor().run("look around");
		expect(none).toMatchObject({ status: "no_changes", text: "nothing to do" });
		expect([none.commit, h.vcs.readRef(refOf(h, none.key))]).toEqual([undefined, null]);
		const squashed = await h.executor().run("commit it");
		expect([squashed.status, h.vcs.parentsOf(squashed.commit!), h.fixture.git("ls-tree", "--name-only", squashed.commit!).split("\n").sort()]).toEqual(["ok", [h.head], ["README.md", "one.txt", "two.txt"]]);
		expect((await h.executor().run("talk a lot", { role: "explorer" })).text).toBe(long);
		const ev = doneEvs(h).at(-1)!;
		expect([ev.text, h.store.outputs.read(ev.textRef!), (await h.executor().run("talk a lot", { role: "explorer" })).text]).toEqual([undefined, long, long]);
		h.assertClean();
	}));

	it("handles read-only steps and gates (passing, gate_failed reuse, fingerprint change)", () => withRun(async (h) => {
		let seen: AgentRunRequest | undefined;
		h.runner.add({ match: "review", files: { "oops.txt": "x" }, text: "lgtm", data: { verdict: "ok" } }, { match: "inspect", edit(_c, req) { seen = req; } }, FEATURE);
		const opts = { role: "reviewer", schema: { type: "object" } }, r = await h.executor().run("review", opts);
		expect(r).toMatchObject({ status: "ok", text: "lgtm", data: { verdict: "ok" }, warning: expect.stringMatching(/discarded/) });
		expect([r.commit, doneEvs(h)[0]!.warning, h.runner.calls[0]!.schema]).toEqual([undefined, expect.stringMatching(/discarded/), { type: "object" }]);
		expect(await h.executor().run("review", opts)).toEqual({ ...r, reused: true });
		expect((await h.executor().run("inspect", { write: false })).status).toBe("ok");
		expect(seen!.role).toMatchObject({ name: "worker", write: false, sha256: h.roles.get("worker")!.sha256 });
		expect(events(h.store, "step.started").at(-1)).toMatchObject({ write: false });

		const prev = h.runner.calls.length;
		await h.executor().run("add the feature");
		const gated = await h.executor().run("add the feature", { gate: "has-feature" });
		expect(gated).toMatchObject({ status: "ok", checks: [{ id: "has-feature", passed: true, commit: gated.commit }] });
		expect(events(h.store, "check.completed")[0]).toMatchObject({ checkId: "has-feature", purpose: "gate", key: gated.key, commit: gated.commit });
		const failOpts = { gate: ["has-feature", "always-fails"] }, failed = await h.executor().run("add the feature", failOpts);
		expect([failed.status, failed.checks!.map((c) => c.passed), h.vcs.readRef(refOf(h, failed.key)), failed.checks![1]!.tail.includes("boom")]).toEqual(["gate_failed", [true, false], failed.commit, true]);
		expect(await h.executor().run("add the feature", failOpts)).toEqual({ ...failed, reused: true });
		expect(h.runner.calls).toHaveLength(prev + 3); h.assertClean();
	}));

	it("retries transient failures, exhausts rate_limit, restarts stalls, and marks unexpected errors fatal", async () => {
		await withRun(async (h) => {
			h.runner.add({ match: "add the feature", files: { "junk.txt": "partial" }, fail: "transient", times: 1 }, FEATURE);
			const r = await h.executor().run("add the feature");
			expect([r.status, h.fixture.git("ls-tree", "--name-only", r.commit!).includes("junk.txt"), h.types().slice(1), events(h.store, "step.started").map((e) => e.attempt), h.sleeps, h.store.state().liveAgentStarts])
				.toEqual(["ok", false, ["step.started", "step.failed", "step.started", "step.completed"], [1, 2], [5], 1]);
			expect(failEvs(h)[0]).toMatchObject({ attempt: 1, errorClass: "transient", final: false });
			h.assertClean();
		});
		await withRun(async (h) => {
			h.runner.add({ match: "flaky", fail: "rate_limit", message: "slow down" }, { match: "stuck", fail: "stall" }, { match: "explode", edit() { throw new Error("kaboom"); } });
			expect(await h.executor().run("flaky")).toMatchObject({ status: "failed", error: { class: "rate_limit", message: "slow down" }, reused: false });
			expect([failEvs(h).map((e) => e.final), h.sleeps]).toEqual([[false, false, true], [5, 5]]);
			await h.executor().run("flaky");
			h.sleeps.length = 0;
			expect([h.runner.callsMatching("flaky").length, (await h.executor().run("stuck")).error?.class, h.runner.callsMatching("stuck").length, h.sleeps]).toEqual([6, "stall", 2, []]);
			expect(await h.executor().run("explode")).toMatchObject({ status: "failed", error: { class: "fatal", message: "kaboom" } });
			h.assertClean();
		});
	});

	it.each(["timeout", "auth", "invalid_output", "fatal"] as const)("treats %s as final", (errorClass) => withRun(async (h) => {
		h.runner.add({ match: "bad", fail: errorClass });
		expect(await h.executor().run("bad")).toMatchObject({ status: "failed", error: { class: errorClass } });
		expect(h.runner.calls).toHaveLength(1);
		expect(failEvs(h)).toMatchObject([{ errorClass, final: true, attempt: 1 }]);
		h.assertClean();
	}));

	it("halts a launch and retries on usage_limit, and handles stops during execution or backoff", async () => {
		await withRun(async (h) => {
			h.runner.add({ match: "first", fail: "usage_limit" }, { match: "second" }, { match: "third" });
			const ex = h.executor(), ctx = { launch: 1, occurrences: new Occurrences() };
			expect((await ex.run("first", {}, ctx)).error?.class).toBe("usage_limit");
			expect(await ex.run("second", {}, ctx)).toMatchObject({ status: "failed", error: { class: "usage_limit" } });
			expect([h.runner.calls.length, (await ex.run("third", {}, { launch: 2, occurrences: new Occurrences() })).status]).toEqual([1, "no_changes"]);
		});
		await withRun(async (h) => {
			const limited = deferred();
			h.runner.add({ match: "flaky", fail: "transient", times: 1 }, { match: "flaky" }, { match: "limited", fail: "usage_limit" });
			const ex = h.executor({ sleep: () => limited.promise }), ctx = { launch: 1, occurrences: new Occurrences() }, flaky = ex.run("flaky", {}, ctx);
			expect((await ex.run("limited", {}, ctx)).error?.class).toBe("usage_limit");
			limited.resolve();
			const r = await flaky;
			expect(r).toMatchObject({ status: "failed", error: { class: "usage_limit" } });
			expect(h.runner.callsMatching("flaky")).toHaveLength(1);
			expect(failEvs(h).filter((e) => e.key === r.key)).toMatchObject([{ attempt: 1, errorClass: "transient", final: false }, { attempt: 2, errorClass: "usage_limit", final: true }]);
		});
		await withRun(async (h) => {
			h.runner.add({ match: "forever", hang: true });
			const ac = new AbortController(), pending = h.executor({ signal: ac.signal }).run("forever");
			await until(() => h.runner.calls.length > 0); ac.abort("user stop");
			expect(await pending).toMatchObject({ status: "stopped", reused: false });
			expect(failEvs(h)).toMatchObject([{ errorClass: "stopped", final: true }]);
			await h.executor().run("forever", {}, { signal: AbortSignal.abort() });
			expect(h.runner.calls).toHaveLength(1); h.assertClean();
		});
		await withRun(async (h) => {
			const ac = new AbortController(); h.runner.add({ match: "flaky", fail: "transient" });
			const sleep = (_ms: number, signal?: AbortSignal) => { ac.abort("user stop"); return Promise.reject(signal?.reason); };
			expect([(await h.executor({ signal: ac.signal, sleep }).run("flaky")).status, h.runner.calls.length]).toEqual(["stopped", 1]);
			expect(failEvs(h)).toMatchObject([{ attempt: 1, errorClass: "transient", final: false }, { attempt: 2, errorClass: "stopped", final: true }]);
		});
	});

	it("journals transcripts, step identity, and written session files (omitting unwritten ones)", async () => {
		await withRun(async (h) => {
			let call = 0;
			const ex = h.executor({ runner: { async run() { if (++call === 1) throw new AgentError("fatal", "bad", { transcriptRef: "outputs/failed.txt" }); return { text: "fine", transcriptRef: "outputs/done.txt" }; } } });
			expect((await ex.run("look", { role: "explorer" })).status).toBe("failed");
			expect(failEvs(h)).toMatchObject([{ message: "bad", transcriptRef: "outputs/failed.txt" }]);
			expect((await ex.run("look", { role: "explorer" })).text).toBe("fine");
			expect(doneEvs(h)).toMatchObject([{ transcriptRef: "outputs/done.txt" }]);
		});
		await withRun(async (h) => {
			const steps: AgentRunRequest["step"][] = [], [s1, s2] = sessionFiles(h.store.paths.sessions, "s1", "s2") as [string, string];
			h.runner.add({ match: "add the feature", fail: "transient", times: 1, session: { id: "s1", file: s1 } }, { ...FEATURE, session: { id: "s2", file: s2 }, edit: (_c, req) => { steps.push(req.step); } });
			const r = await h.executor().run("add the feature", { id: "impl", task: "T1" }, { launch: 3 });
			expect([r.status, h.types(), steps]).toEqual(["ok", ["run.started", "step.started", "step.failed", "step.started", "step.completed"], [{ key: r.key, id: "impl", task: "T1", attempt: 2, launch: 3 }]]);
			for (const ev of events(h.store, "step.started")) expect(ev).not.toHaveProperty("sessionId");
			expect(failEvs(h)).toMatchObject([{ attempt: 1, sessionId: "s1", sessionFile: s1 }]);
			expect(doneEvs(h)).toMatchObject([{ sessionId: "s2", sessionFile: s2 }]);
			expect(h.store.state().steps.get(r.key)).toMatchObject({ sessionId: "s2", sessionFile: s2 });
			steps.length = 0;
			const read = await h.executor({ runner: { async run(req) { steps.push(req.step); req.onSession?.({ id: "mem" }); return { text: "seen" }; } } }).run("look", { role: "explorer" });
			expect(steps).toEqual([{ key: read.key, id: stepId("agent", "explorer", "look"), task: undefined, attempt: 1, launch: undefined }]);
			const done = doneEvs(h).at(-1)!; expect(done.sessionId).toBe("mem"); expect(done).not.toHaveProperty("sessionFile");
		});
		await withRun(async (h) => {
			const [written] = sessionFiles(h.store.paths.sessions, "s2");
			h.runner.add({ match: "add the feature", fail: "transient", times: 1, session: { id: "s1", file: join(h.store.paths.sessions, "s1.jsonl") } }, { ...FEATURE, session: { id: "s2", file: written } });
			expect((await h.executor().run("add the feature")).status).toBe("ok");
			const [fail] = failEvs(h); expect(fail).toMatchObject({ attempt: 1, errorClass: "transient" });
			expect(fail).not.toHaveProperty("sessionId"); expect(fail).not.toHaveProperty("sessionFile");
			expect(doneEvs(h)).toMatchObject([{ sessionId: "s2", sessionFile: written }]);
		});
	});

	it("enforces agent caps, option/id rules, fresh: true, base resolution, and in-flight coalescing", async () => {
		await withRun(async (h) => {
			h.runner.add(FEATURE, { match: "more" });
			await h.executor({ maxAgents: 1 }).run("add the feature");
			await expect(h.executor({ maxAgents: 1 }).run("more")).rejects.toThrow(/agent cap/);
			expect([(await h.executor({ maxAgents: 1 }).run("add the feature")).reused, h.runner.calls.length]).toEqual([true, 1]);
		});
		await withRun(async (h) => {
			const gate = deferred();
			h.runner.add({ match: "job", role: "explorer", waitFor: gate.promise });
			const runs = ["job 1", "job 2", "job 3"].map((p) => h.executor({ maxAgents: 2 }).run(p, { role: "explorer" }));
			await until(() => h.runner.calls.length === 2); gate.resolve();
			expect([(await Promise.allSettled(runs)).map((o) => o.status), h.store.state().liveAgentStarts, h.runner.calls.length]).toEqual([["fulfilled", "fulfilled", "rejected"], 2, 2]);
		});
		await withRun(async (h) => {
			const ex = h.executor(), other = otherBase(h), ctx = { launch: 1, occurrences: new Occurrences() };
			for (const [opts, re] of [[{ role: "nobody" }, /unknown role/], [{ gate: "nope" }, /unknown gate/], [{ role: "reviewer", write: true }, /read-only/]] as const) await expect(ex.run("x", opts)).rejects.toThrow(re);
			expect(h.runner.calls).toHaveLength(0);
			h.runner.add({ match: "v" }, { match: "sample", text: (_r, c) => `sample ${c}` }, FEATURE);
			await ex.run("v1", { id: "same", role: "explorer" }, ctx);
			await expect(ex.run("v2", { id: "same", role: "explorer" }, ctx)).rejects.toThrow(/already used/);
			expect((await ex.run("v1", { id: "same", role: "explorer" }, ctx)).key).toBe("same-1");
			await ex.run("sample", { role: "explorer" });
			expect(await ex.run("sample", { role: "explorer", fresh: true })).toMatchObject({ text: "sample 2", reused: false });
			const fromCtx = await ex.run("add the feature", {}, { base: () => other });
			expect([h.vcs.parentsOf(fromCtx.commit!), (await ex.run("add the feature", { base: other.slice(0, 12) })).reused]).toEqual([[other], true]);
			await ex.run("add the feature", {}, ctx);
			await expect(ex.run("add the feature", { gate: "has-feature" }, ctx)).rejects.toThrow(/implicit ids derive from the role and prompt.*explicit id/);
		});
		await withRun(async (h) => {
			const other = otherBase(h), ex = h.executor(), ctx = { launch: 1, occurrences: new Occurrences() };
			h.runner.add(FEATURE);
			const running = ex.run("add the feature", {}, ctx);
			await expect(ex.run("add the feature", { base: other }, ctx)).rejects.toThrow(/implicit ids derive from the role and prompt/);
			expect([(await running).status, h.runner.calls.length]).toEqual(["ok", 1]);
		});
		await withRun(async (h) => {
			const gate = deferred(), ex = h.executor();
			h.runner.add({ ...FEATURE, waitFor: gate.promise });
			const first = ex.run("add the feature"), second = ex.run("add the feature");
			await expect(ex.run("other", { id: stepId("agent", "worker", "add the feature") })).rejects.toThrow(/already running/);
			gate.resolve();
			const [a, b] = await Promise.all([first, second]);
			expect([b === a, h.runner.calls.length]).toEqual([true, 1]); h.assertClean();
		});
	});

	it("adopts pinned refs, cleans leftover slots, and rejects stale/unreadable refs", async () => {
		await withRun(async (h) => {
			h.runner.add(FEATURE); await crashAfterRef(h, { gate: "has-feature" });
			expect(doneEvs(h)).toHaveLength(0); h.assertClean();
			const adopted = await h.executor({ store: h.reopen() }).run("add the feature", { gate: "has-feature" });
			expect(adopted).toMatchObject({ status: "ok", text: "added", reused: true, checks: [{ id: "has-feature", passed: true, commit: adopted.commit }] });
			expect([h.runner.calls.length, (await h.executor().run("add the feature", { gate: "has-feature" })).reused]).toEqual([1, true]); h.assertClean();
		});
		await withRun(async (h) => {
			h.runner.add(FEATURE); const first = await h.executor().run("add the feature");
			h.vcs.addWorktree(slot(h, `step-${first.key}`), first.commit!);
			expect(await h.executor({ store: h.reopen() }).run("add the feature")).toEqual({ ...first, reused: true }); h.assertClean();
		});
		await withRun(async (h) => {
			h.runner.add(FEATURE); await crashAfterRef(h);
			h.vcs.addWorktree(slot(h, `step-${keyOf()}`), h.vcs.readRef(refOf(h))!);
			expect(await h.executor({ store: h.reopen() }).run("add the feature")).toMatchObject({ status: "ok", reused: true });
			expect(h.runner.calls).toHaveLength(1); h.assertClean();
		});
		await withRun(async (h) => {
			h.runner.add({ ...FEATURE, data: { files: 1 } }); await crashAfterRef(h, { schema: { type: "object" } });
			rmSync(join(h.store.paths.dir, h.vcs.trailers(h.vcs.readRef(refOf(h))!)["herder-reply"]!));
			expect(await h.executor().run("add the feature", { schema: { type: "object" } })).toMatchObject({ status: "ok", data: { files: 1 }, reused: false });
			expect(h.runner.calls).toHaveLength(2); h.assertClean();
		});
		await withRun(async (h) => {
			h.runner.add(FEATURE); await crashAfterRef(h);
			const ref = refOf(h), pinned = h.vcs.readRef(ref)!, other = otherBase(h);
			h.vcs.updateRef(ref, h.vcs.commitTree(h.vcs.treeOf(pinned), [other], h.vcs.message(pinned)));
			const r = await h.executor().run("add the feature");
			expect([r.reused, h.vcs.parentsOf(r.commit!), h.runner.calls.length]).toEqual([false, [h.head], 2]);
			const first = await h.executor().run("add the feature", { id: "task" }), changed = await h.executor().run("add the feature", { id: "task", gate: "has-feature" });
			expect([changed.key, changed.reused, h.vcs.readRef(refOf(h, changed.key)), h.runner.calls.length]).toEqual([first.key, false, changed.commit, 4]);
		});
	});

	it("adopts with the agent's reply after a stop during a slow gate", () => withRun(async (h) => {
		const dir = tempDir(), started = join(dir, "started"), release = join(dir, "release");
		const checks = [...CHECKS, { id: "slow", command: `if [ ! -f ${release} ]; then touch ${started}; sleep 30; fi; test -f feature.txt`, timeoutMs: 60_000, integrate: false }];
		h.runner.add({ ...FEATURE, data: { files: 1 }, usage: { input: 3, output: 4 } });
		const ac = new AbortController(), opts = { gate: "slow", schema: { type: "object" } }, pending = h.executor({ checks, signal: ac.signal }).run("add the feature", opts);
		await until(() => existsSync(started)); ac.abort("user stop");
		expect((await pending).status).toBe("stopped");
		writeFileSync(release, "");
		expect(await h.executor({ checks, store: h.reopen() }).run("add the feature", opts)).toMatchObject({ status: "ok", text: "added", data: { files: 1 }, reused: true, checks: [{ id: "slow", passed: true }] });
		expect(doneEvs(h)).toMatchObject([{ text: "added", data: { files: 1 }, usage: { input: 3, output: 4 } }]);
		expect(h.runner.calls).toHaveLength(1); h.assertClean();
	}));

	it.each([["before-worktree", 1], ["after-agent", 2], ["after-commit", 2], ["after-ref", 1], ["after-journal", 1]] as const)("resumes after a crash at %s", (point, runnerCalls) => withRun(async (h) => {
		h.runner.add(FEATURE);
		await expect(h.executor({ faults: crashAt(point) }).run("add the feature")).rejects.toThrow(`crash at ${point}`);
		expect(failEvs(h)).toHaveLength(0); h.assertClean();
		const resumed = await h.executor({ store: h.reopen() }).run("add the feature");
		expect([resumed.status, h.fixture.git("show", `${resumed.commit}:feature.txt`), h.vcs.readRef(refOf(h, resumed.key)), h.runner.calls.length, doneEvs(h).length]).toEqual(["ok", "feature", resumed.commit, runnerCalls, 1]);
		h.assertClean();
	}));

	it("shares ro-<sha> across explorers and verifyRun, leases rw-0/rw-1, and cleans up", async () => {
		await withRun(async (h) => {
			const gate = deferred();
			h.runner.add({ match: /^explore /, role: "explorer", waitFor: gate.promise, text: (r) => r.prompt }, { match: "Verify the change", role: "verifier", data: { criteria: [{ id: "AC-1", status: "met", evidence: "ok" }], gaps: [], blocked: [] } });
			const addSpy = vi.spyOn(h.vcs, "addWorktree"), expectedRo = slot(h, `ro-${h.head.slice(0, 12)}`);
			const handle = launchScript(h.launchDeps(), { source: `return await parallel([() => agent("explore 1", { id: "e1", role: "explorer" }), () => agent("explore 2", { id: "e2", role: "explorer" }), () => agent("explore 3", { id: "e3", role: "explorer" })]).then((rs) => rs.map((r) => r.text));` });
			await until(() => h.runner.calls.length === 3); expect(h.runner.maxConcurrent).toBe(3); gate.resolve();
			expect(await handle.done).toMatchObject({ status: "completed", value: ["explore 1", "explore 2", "explore 3"] });
			expect([h.runner.calls.slice(0, 3).map((c) => c.cwd), addSpy.mock.calls.length]).toEqual([[expectedRo, expectedRo, expectedRo], 1]);
			const goal = "# Goal: Judge\n\n## Intent\nTest.\n\n## Acceptance criteria\n- AC-1: Judge it. verify: judge — rubric: \"ok\"\n";
			writeFileSync(h.store.paths.goal, goal); writeFileSync(h.store.paths.plan, "");
			h.store.journal.append({ t: "goal.approved", sha256: hashGoal(goal), checks: parseGoal(goal).checks, approvedBy: "user" });
			expect(await verifyRun({ runId: h.store.runId, store: h.store, vcs: h.vcs, runner: h.runner, roles: new Map([...h.roles, ["verifier", fakeRole("verifier")]]), checks: [] })).toMatchObject({ verdict: "met", verifierRan: true });
			expect([h.runner.calls[3]!.cwd, addSpy.mock.calls.length]).toEqual([expectedRo, 1]);
			h.assertClean();
		});
		await withRun(async (h) => {
			const gate = deferred();
			h.runner.add({ match: /^write /, waitFor: gate.promise, files: (r) => ({ [`${r.prompt.slice(6)}.txt`]: "x\n" }) }, { match: "explore", role: "explorer", text: "seen" });
			const handle = launchScript(h.launchDeps(), { source: `await parallel([() => agent("write one", { id: "w1" }), () => agent("write two", { id: "w2" }), () => agent("explore", { id: "e1", role: "explorer" })]); return "ok";` });
			await until(() => h.runner.calls.length === 3); gate.resolve();
			expect((await handle.done).status).toBe("completed");
			const roName = `ro-${h.head.slice(0, 12)}`;
			expect([h.runner.calls.filter((c) => c.role === "worker").map((c) => c.cwd).sort(), h.runner.calls.find((c) => c.role === "explorer")!.cwd, readdirSync(h.store.paths.worktrees).sort()])
				.toEqual([[slot(h, "rw-0"), slot(h, "rw-1")].sort(), slot(h, roName), [roName, "rw-0", "rw-1"].sort()]);
			cleanupRun(h.vcs, h.vcs.commonDir(), h.store.runId);
			expect([existsSync(h.store.paths.worktrees), listWorktrees(h.fixture).length, refsOf(h.fixture, h.store.runId)]).toEqual([false, 1, ""]);
		});
	});

	it("reuses rw-0 cleanly via resetWorktree and falls back when resetWorktree is absent", async () => {
		await withRun(async (h) => {
			const baseWithIgnore = otherBase(h, { ".gitignore": "*.log\n" }), integrator = fakeIntegrator(h.store, h.vcs), seen: Record<string, string | boolean>[] = [];
			const probe = (step: string, cwd: string, files: Record<string, string>) => {
				seen.push({ step, hasA: existsSync(join(cwd, "a.txt")), hasB: existsSync(join(cwd, "b.txt")), hasLeak: existsSync(join(cwd, "untracked-leak.txt")), hasIgnored: existsSync(join(cwd, "build.log")) });
				for (const [f, c] of Object.entries(files)) writeFileSync(join(cwd, f), c);
			};
			h.runner.add({ match: "task 1", files: { "untracked-leak.txt": "leak\n", "build.log": "ignored\n" }, fail: "transient", times: 1 }, { match: "task 1", edit: (c) => probe("t1-retry", c, { "a.txt": "a\n", "build.log": "ignored\n" }) }, { match: "task 2", edit: (c) => probe("t2", c, { "b.txt": "b\n" }) }, { match: "task 3", edit: (c) => probe("t3", c, { "c.txt": "c\n" }) });
			const addSpy = vi.spyOn(h.vcs, "addWorktree"), resetSpy = vi.spyOn(h.vcs, "resetWorktree"), removeSpy = vi.spyOn(h.vcs, "removeWorktree"), rw0 = slot(h, "rw-0"), ex = h.executor();
			const r1 = await ex.run("task 1", { id: "t1", base: baseWithIgnore }), i1 = await integrator.integrate(r1, { message: "add a", task: "T1" }), r2 = await ex.run("task 2", { id: "t2", base: i1.head }), r3 = await ex.run("task 3", { id: "t3", base: baseWithIgnore });
			expect([r1.status, i1.status, r2.status, r3.status, h.runner.calls.map((c) => c.cwd), addSpy.mock.calls.length]).toEqual(["ok", "integrated", "ok", "ok", [rw0, rw0, rw0, rw0], 1]);
			expect(seen).toEqual([{ step: "t1-retry", hasA: false, hasB: false, hasLeak: false, hasIgnored: false }, { step: "t2", hasA: true, hasB: false, hasLeak: false, hasIgnored: false }, { step: "t3", hasA: false, hasB: false, hasLeak: false, hasIgnored: false }]);
			expect(resetSpy.mock.calls.length).toBeGreaterThanOrEqual(3); expect(removeSpy).not.toHaveBeenCalledWith(rw0);
			h.assertClean();
		});
		await withRun(async (h) => {
			h.runner.add({ match: "one", files: { "one.txt": "1\n" } }, { match: "two", files: { "two.txt": "2\n" } });
			const { resetWorktree: _omit, ...vcsWithoutReset } = h.vcs, ex = h.executor({ vcs: vcsWithoutReset });
			const first = await ex.run("one", { id: "one" }), second = await ex.run("two", { id: "two" }), rw0 = slot(h, "rw-0");
			expect([first.status, second.status, h.runner.calls.map((c) => c.cwd), h.fixture.git("ls-tree", "--name-only", second.commit!).includes("one.txt")]).toEqual(["ok", "ok", [rw0, rw0], false]);
			h.assertClean();
		});
	});
});
