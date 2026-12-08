import { describe, expect, it } from "vitest";
import type { WorkflowJournalEntry } from "../src/workflow/journal.js";
import { buildPhaseGroups, type WorkflowAgentEntry, type WorkflowEntry } from "../src/workflow/progress.js";
import {
	assertBoundarySafe,
	type RunWorkflowOptions,
	runWorkflow,
	WORKFLOW_AGENT_CAP,
	WORKFLOW_ITEM_CAP,
	WORKFLOW_RESOURCE_LIMITS,
	type WorkflowControl,
	type WorkflowHost,
	type WorkflowSpawnRequest,
	type WorkflowSpawnResult,
	workflowConcurrency,
} from "../src/workflow/runtime.js";
import {
	agentEntries,
	deferred,
	WORKFLOW_HEAD as HEAD,
	runWorkflowBody as run,
	sleep,
	stubWorkflowHost as stubHost,
	waitFor,
} from "./helpers/suite-b-fixtures.js";

const runDef = (body: string, opts: Partial<Omit<RunWorkflowOptions, "script">> = {}) => run(body, { host: stubHost().host, ...opts });
const rowsFor = (seen: readonly WorkflowEntry[][], index = 0): WorkflowAgentEntry[] =>
	seen.flat().filter((e): e is WorkflowAgentEntry => e.type === "workflow_agent" && e.index === index);
const until = async (pred: () => boolean, what: string) => {
	if (!(await waitFor(pred, 2_000, 5))) throw new Error(`timed out waiting for ${what}`);
};

function controllableHost() {
	const started: string[] = [];
	const aborted: string[] = [];
	const release = new Map<string, (r: WorkflowSpawnResult) => void>();
	const host: WorkflowHost = {
		spawnAgent(req) {
			started.push(req.agentId);
			return new Promise<WorkflowSpawnResult>((resolve) => release.set(req.agentId, resolve));
		},
		abortAgent(id) {
			aborted.push(id);
			release.get(id)?.({ ok: false, skipped: true, error: "Stopped." });
		},
	};
	return {
		host,
		started: () => started,
		aborted: () => aborted,
		finish: (id: string, text: string) => release.get(id)?.({ ok: true, text }),
	};
}

function startControlled(body: string, opts: Partial<Omit<RunWorkflowOptions, "script" | "host">> = {}) {
	const stub = controllableHost();
	let control: WorkflowControl | undefined;
	const done = run(body, { host: stub.host, ...opts, onControl: (c) => (control = c) });
	return { stub, done, ctrl: () => control };
}

describe("the worker source itself & workflowConcurrency", () => {
	it("parses WORKER_SOURCE as JavaScript", async () => {
		const { WORKER_SOURCE } = await import("../src/workflow/worker-source.js");
		expect(() => new Function(WORKER_SOURCE)).not.toThrow();
	});

	it.each([
		[1, 1],
		[2, 1],
		[3, 1],
		[8, 6],
		[18, 16],
		[64, 16],
	])("workflowConcurrency(%i) === %i", (cpus, expected) => {
		expect(workflowConcurrency(cpus)).toBe(expected);
	});
});

describe("script globals", () => {
	it("runs script, passes args/meta, records phases/logs/console, preserves stack line numbers, and maps failed agent to null", async () => {
		const s1 = stubHost();
		const r1 = await run('const answer = await agent("hello");\nreturn { answer };', { host: s1.host });
		expect(r1).toMatchObject({ status: "completed", value: { answer: "ok:hello" }, agentCount: 1, meta: { name: "probe" } });
		expect(s1.calls).toHaveLength(1);
		expect(s1.calls[0]).toMatchObject({ agentType: "worker", label: "hello" });

		const rArgs = await runDef("return { got: args, name: meta.name };", { args: { files: ["a.ts", "b.ts"], depth: 2 } });
		expect(rArgs.value).toEqual({ got: { files: ["a.ts", "b.ts"], depth: 2 }, name: "probe" });

		const rPhase = await runDef(
			'phase("Scan");\nlog("scanned 41 files");\nconsole.log("a", 1);\nawait agent("one");\nphase("Verify");\nawait agent("two");\nawait agent("three", { phase: "Extra" });\nreturn null;',
			{ concurrency: 4 },
		);
		expect(rPhase.status).toBe("completed");
		expect(rPhase.progress.filter((e) => e.type === "workflow_phase")).toEqual([
			{ type: "workflow_phase", index: 0, title: "Scan" },
			{ type: "workflow_phase", index: 1, title: "Verify" },
			{ type: "workflow_phase", index: 2, title: "Extra" },
		]);
		expect(rPhase.progress.filter((e) => e.type === "workflow_log").map((e) => e.message)).toEqual(["scanned 41 files", "a 1"]);
		const byIdx = new Map(agentEntries(rPhase.progress).map((e) => [e.index, e]));
		expect([byIdx.get(0)?.phaseIndex, byIdx.get(1)?.phaseIndex]).toEqual([0, 1]);
		expect(byIdx.get(2)).toMatchObject({ phaseIndex: 2, phaseTitle: "Extra" });

		expect((await runDef('\nconst here = new Error("x").stack;\nreturn here;')).value).toContain("workflow.js:3:");

		const rFail = await run('return [await agent("bad"), await agent("good")];', {
			host: stubHost((r) => (r.prompt === "bad" ? { ok: false, error: "child exploded" } : { ok: true, text: "fine" })).host,
		});
		expect(rFail).toMatchObject({ status: "completed", value: [null, "fine"] });
		expect(agentEntries(rFail.progress).find((e) => e.state === "error")?.error).toBe("child exploded");
	});

	it.each([
		["explicit effort", 'await agent("deep", { effort: "xhigh" });\nreturn null;', "xhigh"],
		["unset effort", 'await agent("plain");\nreturn null;', undefined],
	])("handles %s", async (_name, body, expected) => {
		const { host, calls } = stubHost();
		expect((await run(body, { host })).status).toBe("completed");
		expect(calls[0].effort).toBe(expected);
	});

	it("rejects an effort level pi does not have", async () => {
		const { host, calls } = stubHost();
		const res = await run('await agent("a", { effort: "ultra" });\nreturn null;', { host });
		expect(res.status).toBe("failed");
		expect(res.error).toContain("agent() opts.effort must be one of");
		expect(calls).toHaveLength(0);
	});
});

describe("parallel, pipeline & semaphore", () => {
	it("parallel acts as barrier, folds throwing thunk to null, and enforces itemCap", async () => {
		expect(WORKFLOW_ITEM_CAP).toBe(4096);
		const { host } = stubHost(async (r) => {
			if (r.prompt === "slow") await sleep(60);
			return { ok: true, text: `ok:${r.prompt}` };
		});
		const res = await run(
			'const order = [];\nconst values = await parallel([async () => { const r = await agent("fast"); order.push("fast"); return r; }, async () => { throw new Error("thunk exploded"); }, async () => { const r = await agent("slow"); order.push("slow"); return r; }]);\norder.push("after");\nreturn { values, order };',
			{ host, concurrency: 4 },
		);
		expect(res).toMatchObject({ status: "completed", value: { values: ["ok:fast", null, "ok:slow"], order: ["fast", "slow", "after"] } });

		const capped = await runDef("return await parallel(new Array(9).fill(async () => 1));", { itemCap: 8 });
		expect(capped.status).toBe("failed");
		expect(capped.error).toContain("9 items, over the limit of 8");
	});

	it("pipeline overlaps stages, passes (prev, orig, idx), drops throwing item, and enforces itemCap", async () => {
		const { host } = stubHost(async (r) => {
			if (r.prompt === "s1:B") await sleep(80);
			return { ok: true, text: `ok:${r.prompt}` };
		});
		const overlap = await run(
			'const order = [];\nconst out = await pipeline(["A", "B"], async (v) => { await agent("s1:" + v); order.push("s1-out:" + v); return v; }, async (v, item, i) => { order.push("s2-in:" + item + ":" + i); return v + "!"; });\nreturn { order, out };',
			{ host, concurrency: 4 },
		);
		expect(overlap.status).toBe("completed");
		const { order, out } = overlap.value as { order: string[]; out: string[] };
		expect(out).toEqual(["A!", "B!"]);
		expect(order.indexOf("s2-in:A:0")).toBeGreaterThanOrEqual(0);
		expect(order.indexOf("s1-out:B")).toBeGreaterThanOrEqual(0);
		expect(order.indexOf("s2-in:A:0")).toBeLessThan(order.indexOf("s1-out:B"));
		expect(order).toEqual(["s1-out:A", "s2-in:A:0", "s1-out:B", "s2-in:B:1"]);

		expect(
			(await runDef('return await pipeline(["x", "y"], async (v) => v.toUpperCase(), async (v, item, i) => [v, item, i].join("/"));'))
				.value,
		).toEqual(["X/x/0", "Y/y/1"]);
		expect(
			(
				await runDef(
					'return await pipeline(["keep", "drop"], async (v) => { if (v === "drop") throw new Error("stage failed"); return v; }, async (v) => v + ":done");',
				)
			).value,
		).toEqual(["keep:done", null]);

		const capped = await runDef("return await pipeline(new Array(5).fill(1), async v => v);", { itemCap: 4 });
		expect(capped.status).toBe("failed");
		expect(capped.error).toContain("over the limit of 4");
	});

	it.each([
		["parallel fan-out", 'return (await parallel(new Array(24).fill(0).map((_, i) => () => agent("a" + i)))).length;', 3, 24],
		[
			"overlapping pipeline",
			'return (await pipeline([0, 1, 2, 3, 4, 5], async (i) => await agent("s1:" + i), async (_p, i) => await agent("s2:" + i))).length;',
			2,
			6,
		],
	])("semaphore holds cap for %s", async (_name, body, concurrency, expectedLen) => {
		let active = 0;
		let peak = 0;
		const { host } = stubHost(async () => {
			peak = Math.max(peak, ++active);
			await sleep(5);
			active--;
			return { ok: true, text: "done" };
		});
		expect(await run(body, { host, concurrency })).toMatchObject({ status: "completed", value: expectedLen });
		expect(peak).toBe(concurrency);
	});

	it("queues agents it cannot start yet", async () => {
		const res = await run('return (await parallel(new Array(4).fill(0).map((_, i) => () => agent("a" + i)))).length;', {
			host: stubHost(async () => {
				await sleep(10);
				return { ok: true, text: "done" };
			}).host,
			concurrency: 1,
		});
		expect(agentEntries(res.progress).filter((e) => e.queuedAt != null && e.startedAt == null).length).toBeGreaterThan(0);
	});
});

describe("determinism prelude, JSON boundary, caps & validation", () => {
	it("blocks clocks, Math.random, eval, and Function", async () => {
		const rClock = await runDef(
			"const messages = [];\nconst cap = (fn) => { try { fn(); messages.push(null); } catch (e) { messages.push(e.message); } };\ncap(() => Date.now()); cap(() => new Date()); cap(() => Math.random());\nreturn { messages, stamped: new Date(0).getTime() };",
		);
		expect(rClock.status).toBe("completed");
		const { messages, stamped } = rClock.value as { messages: string[]; stamped: number };
		expect(messages).toHaveLength(3);
		for (const m of messages) {
			expect(m).toContain("unavailable in workflow scripts (breaks resume)");
			expect(m).toContain("Stamp results after the workflow returns, or pass timestamps via `args`.");
		}
		expect([messages[0], messages[1], messages[2]]).toEqual([
			expect.stringContaining("Date.now()"),
			expect.stringContaining("new Date()"),
			expect.stringContaining("Math.random()"),
		]);
		expect(stamped).toBe(0);

		const rEval = await runDef(
			'const seen = [];\nconst cap = (fn) => { try { fn(); seen.push("no-throw"); } catch (e) { seen.push(e.name + ":" + (e instanceof EvalError)); } };\ncap(() => eval("1")); cap(() => Function("return 1")); return seen;',
		);
		expect(rEval.value).toEqual(["EvalError:true", "EvalError:true"]);
	});

	it.each([
		["a cycle", "const a = {}; a.self = a; return a;", "a circular structure"],
		["a BigInt", "return { n: 1n };", "a BigInt"],
		["a function", "return () => 1;", "a function"],
		["a Map", "return new Map();", "a non-plain object"],
		["a sparse array", "const a = []; a[2] = 1; return a;", "a sparse array"],
		["NaN", "return { n: 0 / 0 };", "a non-finite number"],
	])("rejects %s across JSON boundary", async (_name, body, expected) => {
		const res = await runDef(body);
		expect(res.status).toBe("failed");
		expect(res.error).toContain(expected);
		expect(res.error).toContain("across the workflow VM boundary");
	});

	it("validates args, agentCap, and thrown script errors", async () => {
		await expect(runDef("return 1;", { args: { when: new Date(0) } })).rejects.toThrow(/across the workflow VM boundary/);
		expect(() => assertBoundarySafe({ a: [1, "two", null, { b: true }] }, "args")).not.toThrow();
		expect(() => assertBoundarySafe(undefined, "args")).not.toThrow();

		expect(WORKFLOW_AGENT_CAP).toBe(1000);
		const { host, calls } = stubHost();
		const seq = await run('const seen = []; for (let i = 0; i < 4; i++) seen.push(await agent("a" + i)); return seen;', {
			host,
			agentCap: 2,
		});
		expect(seq.status).toBe("failed");
		expect(seq.error).toContain("cap of 2 agents");
		expect(calls).toHaveLength(2);

		const par = await runDef('return await parallel([() => agent("a"), () => agent("b"), () => agent("c")]);', {
			agentCap: 1,
			concurrency: 1,
		});
		expect(par.status).toBe("failed");
		expect(par.error).toContain("cap of 1 agents");

		expect(await runDef('throw new Error("script blew up");')).toMatchObject({ status: "failed", error: "script blew up" });
	});

	it.each([
		["control characters", `${HEAD}return "a\u0007b";`, /control characters/],
		["over size limit", `${HEAD}return "${"x".repeat(600_000)}";`, /over the limit of 524288/],
		["no meta block", "return 1;", /must begin with/],
	])("rejects invalid script (%s)", async (_name, script, pattern) => {
		await expect(runWorkflow({ script, host: stubHost().host })).rejects.toThrow(pattern);
	});
});

describe("abort & mid-run effective configuration", () => {
	it("aborts in-flight child, already-aborted signal, and non-yielding infinite loop", async () => {
		const c1 = new AbortController();
		const s1 = stubHost(() => new Promise<WorkflowSpawnResult>(() => {}));
		const running = deferred();
		const p1 = run('await agent("hangs forever");\nreturn "unreachable";', {
			host: s1.host,
			signal: c1.signal,
			onProgress: (e) => {
				if (e.some((x) => x.type === "workflow_agent" && x.startedAt != null)) running.resolve();
			},
		});
		await running.promise;
		c1.abort();
		expect(await p1).toMatchObject({ status: "killed", error: "Workflow aborted." });
		expect(s1.aborted).toEqual(["wf-agent-0"]);

		const s2 = stubHost();
		expect((await run('await agent("never");', { host: s2.host, signal: AbortSignal.abort() })).status).toBe("killed");
		expect(s2.calls).toHaveLength(0);

		const c3 = new AbortController();
		const spinning = deferred();
		const p3 = runDef('await agent("start");\nfor (;;) {}', {
			signal: c3.signal,
			onProgress: (e) => {
				if (e.some((x) => x.type === "workflow_agent" && x.state === "done")) spinning.resolve();
			},
		});
		await spinning.promise;
		const baseline = process.cpuUsage();
		c3.abort();
		expect((await p3).status).toBe("killed");
		await sleep(250);
		const spent = process.cpuUsage(baseline);
		expect((spent.user + spent.system) / 1000).toBeLessThan(150);
	});

	it("reports configured/inherited/clamped/resumed config mid-run and ignores late or absent reports", async () => {
		const runResolved = async (body: string, onSpawn: (req: WorkflowSpawnRequest) => void, onResume?: (cb?: (i: any) => void) => void) => {
			const seen: WorkflowEntry[][] = [];
			const host: WorkflowHost = {
				async spawnAgent(req) {
					onSpawn(req);
					return { ok: true, text: "first", outputTokens: 1 };
				},
				...(onResume
					? {
							async resumeAgent(_id, _p, onRes) {
								onResume(onRes);
								return { ok: true, text: "second", outputTokens: 1 };
							},
						}
					: {}),
				abortAgent() {},
			};
			const result = await run(body, { host, onProgress: (e) => seen.push([...e]) });
			return { result, seen };
		};

		const r1 = await runResolved('return await agent("go", { agentType: "configured" });', (req) =>
			req.onResolved?.({ modelName: "haiku 4.5", modelId: "anthropic/claude-haiku-4-5" }),
		);
		expect(r1.result.status).toBe("completed");
		const rows1 = rowsFor(r1.seen, 0);
		expect(rows1[0]?.model).toBeUndefined();
		const mid = rows1.find((r) => r.model === "haiku 4.5");
		expect(mid).toBeDefined();
		expect(mid?.state).not.toBe("done");
		expect(mid?.modelId).toBe("anthropic/claude-haiku-4-5");
		expect(rows1.at(-1)?.model).toBe("haiku 4.5");

		const r2 = await runResolved('return await agent("go");', (req) => req.onResolved?.({ modelName: "sonnet 4.6", thinking: "high" }));
		expect(rowsFor(r2.seen, 0)[0]?.model).toBeUndefined();
		expect(rowsFor(r2.seen, 0).at(-1)).toMatchObject({ model: "sonnet 4.6", thinking: "high" });

		const r3 = await runResolved('return await agent("go", { effort: "max" });', (req) =>
			req.onResolved?.({ modelName: "haiku 4.5", thinking: "low", requestedThinking: "max" }),
		);
		expect(rowsFor(r3.seen, 0).at(-1)).toMatchObject({ thinking: "low", requestedThinking: "max" });

		const r4 = await runResolved(
			'await agent("go", { label: "impl", agentType: "configured" });\nreturn await agent("again", { resume: "impl" });',
			(req) => req.onResolved?.({ modelName: "haiku 4.5" }),
			(cb) => cb?.({ modelName: "haiku 4.5" }),
		);
		expect(r4.result.status).toBe("completed");
		expect(rowsFor(r4.seen, 1)[0]?.model).toBe("haiku 4.5");
		expect(rowsFor(r4.seen, 1).at(-1)?.model).toBe("haiku 4.5");

		let late: (() => void) | undefined;
		const r5 = await runResolved('return await agent("go");', (req) => {
			late = () => req.onResolved?.({ modelName: "too late" });
		});
		late?.();
		expect(r5.result.status).toBe("completed");
		expect(rowsFor(r5.seen, 0).at(-1)?.state).toBe("done");
		expect(rowsFor(r5.seen, 0).some((r) => r.model === "too late")).toBe(false);

		const seenNone: WorkflowEntry[][] = [];
		await runDef('return await agent("go", { agentType: "configured" });', { onProgress: (e) => seenNone.push([...e]) });
		expect(rowsFor(seenNone, 0).at(-1)?.model).toBeUndefined();
	});
});

describe("run control", () => {
	it("pauses/resumes starting and queued agents, and aborts cleanly while paused", async () => {
		const p1 = startControlled("const a = await agent('one'); const b = await agent('two'); return [a, b].join('|');", { concurrency: 4 });
		await until(() => p1.stub.started().length === 1, "first agent");
		p1.ctrl()?.pause();
		expect(p1.ctrl()?.isPaused()).toBe(true);
		p1.stub.finish("wf-agent-0", "first");
		await sleep(60);
		expect(p1.stub.started()).toEqual(["wf-agent-0"]);
		p1.ctrl()?.resume();
		await until(() => p1.stub.started().length === 2, "second agent");
		p1.stub.finish("wf-agent-1", "second");
		expect((await p1.done).value).toBe("first|second");

		const p2 = startControlled("const r = await parallel([() => agent('a'), () => agent('b')]); return JSON.stringify(r);", {
			concurrency: 1,
		});
		await until(() => p2.stub.started().length >= 1, "queued first");
		expect(p2.stub.started()).toEqual(["wf-agent-0"]);
		p2.ctrl()?.pause();
		p2.stub.finish("wf-agent-0", "first");
		await sleep(80);
		expect(p2.stub.started()).toEqual(["wf-agent-0"]);
		p2.ctrl()?.resume();
		await until(() => p2.stub.started().length >= 2, "queued second");
		p2.stub.finish("wf-agent-1", "second");
		expect((await p2.done).value).toBe('["first","second"]');

		const abort = new AbortController();
		const p3 = startControlled("const a = await agent('one'); return await agent('two');", { signal: abort.signal });
		await until(() => p3.stub.started().length === 1, "abort paused first");
		p3.ctrl()?.pause();
		p3.stub.finish("wf-agent-0", "first");
		await sleep(40);
		abort.abort();
		expect((await p3.done).status).toBe("killed");
	});

	it("skips running/paused agents, retries running agents, and refuses non-live targets", async () => {
		const s1 = startControlled("return await agent('one');");
		await until(() => s1.stub.started().length === 1, "skip running");
		expect(s1.ctrl()?.skip(0)).toBe(true);
		const r1 = await s1.done;
		expect(s1.stub.aborted()).toEqual(["wf-agent-0"]);
		expect(r1.value).toBeNull();
		expect(agentEntries(r1.progress).at(-1)).toMatchObject({ state: "error", skipped: true });

		const s2 = startControlled("const a = await agent('one'); const b = await agent('two'); return JSON.stringify([a, b]);");
		await until(() => s2.stub.started().length === 1, "skip paused");
		s2.ctrl()?.pause();
		s2.stub.finish("wf-agent-0", "first");
		await until(() => s2.ctrl()?.skip(1) === true, "second at gate");
		expect(s2.stub.started()).toEqual(["wf-agent-0"]);
		expect((await s2.done).value).toBe('["first",null]');

		const s3 = startControlled("return await agent('one');");
		await until(() => s3.stub.started().length === 1, "retry first");
		expect(s3.ctrl()?.retry(0)).toBe(true);
		await until(() => s3.stub.started().length === 2, "retry second");
		s3.stub.finish("wf-agent-0", "second time lucky");
		const r3 = await s3.done;
		expect(r3.value).toBe("second time lucky");
		expect(agentEntries(r3.progress).at(-1)).toMatchObject({ state: "done", attempt: 2, lastAttemptReason: "user-retry" });

		const s4 = startControlled("return await agent('one');");
		await until(() => s4.stub.started().length === 1, "non-live start");
		expect([s4.ctrl()?.skip(9), s4.ctrl()?.retry(9)]).toEqual([false, false]);
		s4.stub.finish("wf-agent-0", "done");
		await s4.done;
		expect([s4.ctrl()?.skip(0), s4.ctrl()?.retry(0)]).toEqual([false, false]);
	});
});

describe("Claude Code option compatibility & budget", () => {
	it.each([
		'{ model: "unknown/no-such-model" }',
		'{ model: "anthropic/very-expensive" }',
		'{ ["mo" + "del"]: "anthropic/very-expensive", agentType: "configured" }',
		'Object.create({ model: "anthropic/very-expensive" })',
		"{ model: undefined }",
		"{ model: null }",
	])("rejects raw model options before spawn: %s", async (opts) => {
		const stub = stubHost();
		const res = await run(`return await agent("go", ${opts});`, { host: stub.host });
		expect(res).toMatchObject({ status: "failed", agentCount: 0 });
		expect(res.error).toContain("Model overrides are unavailable");
		expect(res.error).toContain("agentType");
		expect(stub.calls).toEqual([]);
	});

	it("validates options, preserves pipeline args, and implements budget global", async () => {
		const bad = await runDef("return await agent('go', { agenttype: 'recon' });");
		expect(bad.status).toBe("failed");
		expect(bad.error).toMatch(/agenttype/);
		expect(bad.error).toMatch(/agentType/);

		const stub = stubHost();
		expect(
			(
				await run("return await agent('go', { label: 'L', phase: 'P', agentType: 'worker', effort: 'high', isolation: 'worktree' });", {
					host: stub.host,
				})
			).status,
		).toBe("completed");
		expect(stub.calls[0]).toMatchObject({ label: "L", agentType: "worker", effort: "high" });

		expect(
			(await runDef("return JSON.stringify(await pipeline(['a','b'], (p, item, i) => item + i, (p, item, i) => p + '/' + item + i));"))
				.value,
		).toBe('["a0/a0","b1/b1"]');

		const defaults = await runDef(
			"return JSON.stringify({ noTarget: budget.total === null, unbounded: budget.remaining() === Infinity, spent: budget.spent() });",
		);
		expect(defaults.status).toBe("completed");
		expect(JSON.parse(defaults.value as string)).toEqual({ noTarget: true, unbounded: true, spent: 0 });

		expect(
			(
				await run("await agent('a'); await agent('b'); return budget.spent();", {
					host: stubHost(() => ({ ok: true, text: "x", tokens: 9_000, outputTokens: 300 })).host,
				})
			).value,
		).toBe(600);

		const loopStub = stubHost();
		expect(
			await run(
				"const found = [];\nwhile (budget.total && budget.remaining() > 50_000) { found.push(await agent('find')); }\nreturn found.length;",
				{
					host: loopStub.host,
				},
			),
		).toMatchObject({ status: "completed", value: 0 });
		expect(loopStub.calls).toHaveLength(0);
		expect((await runDef("return budget.total ? Math.floor(budget.total / 100_000) : 5;")).value).toBe(5);
	});
});

describe("structured output", () => {
	const FINDINGS = { type: "object", properties: { findings: { type: "array", items: { type: "string" } } }, required: ["findings"] };
	const schemaLiteral = JSON.stringify(FINDINGS);

	it("parses inside VM realm, passes schema to host, rejects invalid schemas/resume, and protects journal replay", async () => {
		const stub = stubHost(() => ({ ok: true, text: '{"findings":["a","b"]}' }));
		const ok = await run(
			`const r = await agent('go', { schema: ${schemaLiteral} });\nreturn JSON.stringify([typeof r, r instanceof Object, r.findings instanceof Array, r.findings.length]);`,
			{ host: stub.host },
		);
		expect(ok.status).toBe("completed");
		expect(JSON.parse(ok.value as string)).toEqual(["object", true, true, 2]);
		expect(stub.calls[0].schema?.schema).toEqual(FINDINGS);

		for (const bad of ["5", "'x'", "[]", "{ type: 'array' }"]) {
			const s = stubHost();
			const res = await run(`return await agent('go', { schema: ${bad} });`, { host: s.host });
			expect(res.status, `schema ${bad}`).toBe("failed");
			expect(res.error).toMatch(/schema/);
			expect(s.calls, `schema ${bad}`).toHaveLength(0);
		}
		const mutual = await runDef(
			`await agent('first', { label: 'a' });\nreturn await agent('again', { resume: 'a', schema: ${schemaLiteral} });`,
		);
		expect(mutual.status).toBe("failed");
		expect(mutual.error).toMatch(/mutually exclusive/);

		const plain: WorkflowJournalEntry[] = [];
		const schemad: WorkflowJournalEntry[] = [];
		await runDef("return await agent('go');", { journal: { append: (e) => plain.push(e) } });
		await run(`return await agent('go', { schema: ${schemaLiteral} });`, {
			host: stubHost(() => ({ ok: true, text: '{"findings":["old"]}' })).host,
			journal: { append: (e) => schemad.push(e) },
		});
		expect(schemad[0].key).not.toBe(plain[0].key);

		const freshStub = stubHost(() => ({ ok: true, text: '{"findings":["fresh"]}' }));
		const replayed = await run(`return (await agent('go', { schema: ${schemaLiteral} })).findings[0];`, {
			host: freshStub.host,
			journal: { entries: [{ ...schemad[0], text: "not json at all" }] },
		});
		expect(replayed).toMatchObject({ value: "fresh", replayedCount: 0 });
		expect(freshStub.calls).toHaveLength(1);
	});

	it.each([
		["prose", "I found two things.", /not JSON|did not match/],
		["wrong shape", '{"wrong":1}', /findings/],
	])("fails the call when host returns %s", async (_name, text, pattern) => {
		const res = await run(`const r = await agent('go', { schema: ${schemaLiteral} });\nreturn r === null;`, {
			host: stubHost(() => ({ ok: true, text })).host,
		});
		expect(res.value).toBe(true);
		const last = agentEntries(res.progress).at(-1);
		expect(last).toMatchObject({ state: "error" });
		expect(String(last?.error)).toMatch(pattern);
	});
});

describe("nested workflow()", () => {
	const child = (name: string, body: string) => `export const meta = { name: "${name}", description: "d" };\n${body}\n`;
	const nestingHost = (library: Record<string, string>, reply?: (r: WorkflowSpawnRequest) => WorkflowSpawnResult) => {
		const stub = stubHost(reply);
		const asked: unknown[] = [];
		return {
			...stub,
			asked,
			host: {
				...stub.host,
				loadWorkflow(ref: { name?: string; scriptPath?: string }) {
					asked.push(ref);
					const script = ref.name !== undefined ? library[ref.name] : undefined;
					return script !== undefined
						? { ok: true as const, script }
						: { ok: false as const, message: `No saved workflow named "${ref.name}".` };
				},
			} satisfies WorkflowHost,
		};
	};

	it("runs child, shares counter/concurrency/journal, and isolates phase groups", async () => {
		const s1 = nestingHost({ audit: child("audit", "return 'from the child';") });
		expect(await run("return await workflow('audit');", { host: s1.host })).toMatchObject({ status: "completed", value: "from the child" });
		expect(s1.asked).toEqual([{ name: "audit" }]);

		expect(
			JSON.parse(
				(
					await run("return await workflow('audit', { n: 7 });", {
						host: nestingHost({ audit: child("audit", "return JSON.stringify([args.n, meta.name]);") }).host,
					})
				).value as string,
			),
		).toEqual([7, "audit"]);

		const idsRes = await run("await agent('parent'); await workflow('audit'); return 1;", {
			host: nestingHost({ audit: child("audit", "await agent('child-a'); return 1;") }).host,
		});
		expect([...new Set(agentEntries(idsRes.progress).map((e) => e.agentId))]).toEqual(["wf-agent-0", "wf-agent-1"]);
		expect(idsRes.agentCount).toBe(2);

		let live = 0;
		let peak = 0;
		await run("await parallel([() => agent('a'), () => workflow('audit')]); return 1;", {
			host: nestingHost({ audit: child("audit", "await agent('child'); return 1;") }, () => {
				peak = Math.max(peak, ++live);
				live--;
				return { ok: true, text: "x" };
			}).host,
			concurrency: 1,
		});
		expect(peak).toBe(1);

		const p1 = await run("phase('Review'); await agent('a'); await workflow('audit'); return 1;", {
			host: nestingHost({ audit: child("audit", "await agent('scan'); return 1;") }).host,
		});
		const titles = p1.progress
			.filter((e): e is Extract<WorkflowEntry, { type: "workflow_phase" }> => e.type === "workflow_phase")
			.map((e) => e.title);
		expect(titles).toEqual(expect.arrayContaining(["Review", "▸ audit"]));
		const groups = buildPhaseGroups(p1.progress);
		expect(groups.map((g) => g.title)).toEqual(["Review", "▸ audit"]);
		expect(groups[1].agents).toHaveLength(1);

		const p2 = await run("phase('Review'); await workflow('audit'); await agent('after'); return 1;", {
			host: nestingHost({ audit: child("audit", "phase('Scan'); await agent('c'); return 1;") }).host,
		});
		expect(agentEntries(p2.progress).find((e) => e.label === "after")?.phaseTitle).toBe("Review");

		const p3 = await run("phase('Scan'); await agent('p'); await workflow('audit'); return 1;", {
			host: nestingHost({ audit: child("audit", "phase('Scan'); await agent('c'); return 1;") }).host,
		});
		const e3 = agentEntries(p3.progress);
		expect(e3.find((e) => e.label === "p")?.phaseIndex).not.toBe(e3.find((e) => e.label === "c")?.phaseIndex);
		expect(e3.find((e) => e.label === "c")?.phaseTitle).toBe("▸ audit › Scan");

		const entries: WorkflowJournalEntry[] = [];
		const script = "await agent('parent'); await workflow('audit'); return 1;";
		const lib = { audit: child("audit", "await agent('child'); return 1;") };
		await run(script, { host: nestingHost(lib).host, journal: { append: (e) => entries.push(e) } });
		expect(entries.map((e) => e.index)).toEqual([0, 1]);
		const replayHost = nestingHost(lib);
		expect((await run(script, { host: replayHost.host, journal: { entries } })).replayedCount).toBe(2);
		expect(replayHost.calls).toHaveLength(0);
	});

	it.each([
		[
			"depth > 1",
			{ outer: child("outer", "return await workflow('inner');"), inner: child("inner", "return 1;") },
			"outer",
			[/cannot be nested more than one level/, /outer/],
		],
		["unknown name", {}, "nope", [/nope/]],
		["missing meta", { broken: "return 1;" }, "broken", [/meta/i]],
	])("lets scripts catch nested error (%s)", async (_name, library, target, patterns) => {
		const res = await run(`try { await workflow('${target}'); return 'no throw'; } catch (e) { return e.message; }`, {
			host: nestingHost(library).host,
		});
		expect(res.status).toBe("completed");
		for (const p of patterns) expect(String(res.value)).toMatch(p);
	});

	it("treats missing loadWorkflow as fatal (even in parallel) and enforces nestedCap", async () => {
		for (const body of [
			"return await workflow('audit');",
			"const r = await parallel([() => workflow('audit')]); return JSON.stringify(r);",
		]) {
			const res = await runDef(body);
			expect(res.status).toBe("failed");
			expect(res.error).toMatch(/cannot run nested workflows/);
		}
		const capped = await run("for (let i = 0; i < 5; i++) await workflow('audit'); return 'done';", {
			host: nestingHost({ audit: child("audit", "return 1;") }).host,
			nestedCap: 2,
		});
		expect(capped.status).toBe("failed");
		expect(capped.error).toMatch(/cap of 2 nested/);
	});
});

describe("live tool and token counters", () => {
	it("updates running/resumed/retried rows live, ignores post-settle reports, and keeps live reports out of transition log", async () => {
		const seen1: WorkflowEntry[][] = [];
		let rep1: WorkflowSpawnRequest["onProgress"];
		const fin1 = deferred<WorkflowSpawnResult>();
		const d1 = run("return await agent('go');", {
			host: {
				spawnAgent(req) {
					rep1 = req.onProgress;
					return fin1.promise;
				},
				abortAgent() {},
			},
			onProgress: (e) => seen1.push([...e]),
		});
		await until(() => rep1 !== undefined, "live start");
		rep1?.({ tokens: 120, toolCalls: 1 });
		expect(rowsFor(seen1).at(-1)).toMatchObject({ state: "start", tokens: 120, toolCalls: 1 });
		fin1.resolve({ ok: true, text: "ok", tokens: 150, toolCalls: 2, outputTokens: 30 });
		await d1;
		expect(rowsFor(seen1).at(-1)).toMatchObject({ state: "done", tokens: 150, toolCalls: 2 });
		const beforeLate = seen1.length;
		rep1?.({ tokens: 999, toolCalls: 9 });
		expect(seen1.length).toBe(beforeLate);
		expect(rowsFor(seen1).at(-1)).toMatchObject({ state: "done", tokens: 150, toolCalls: 2 });

		const runBurst = async (n: number) => {
			const seen: WorkflowEntry[][] = [];
			const res = await run("return await agent('go');", {
				host: {
					async spawnAgent(req) {
						for (let i = 1; i <= n; i++) req.onProgress?.({ tokens: i * 10, toolCalls: i });
						return { ok: true, text: "ok", tokens: 1000, toolCalls: 50 };
					},
					abortAgent() {},
				},
				onProgress: (e) => seen.push([...e]),
			});
			return { seen, logged: agentEntries(res.progress) };
		};
		const [quiet, live] = [await runBurst(0), await runBurst(50)];
		expect(rowsFor(live.seen).length - rowsFor(quiet.seen).length).toBe(50);
		expect(live.logged).toHaveLength(quiet.logged.length);
		expect(live.logged.at(-1)).toMatchObject({ state: "done", tokens: 1000, toolCalls: 50 });

		const seenRes: WorkflowEntry[][] = [];
		let repRes: WorkflowSpawnRequest["onProgress"];
		const finRes = deferred<WorkflowSpawnResult>();
		const dRes = run("await agent('go', { label: 'w' }); return await agent('more', { resume: 'w' });", {
			host: {
				async spawnAgent() {
					return { ok: true, text: "first", tokens: 500, toolCalls: 5 };
				},
				resumeAgent(_id, _p, _onRes, onProg) {
					repRes = onProg;
					return finRes.promise;
				},
				abortAgent() {},
			},
			onProgress: (e) => seenRes.push([...e]),
		});
		await until(() => repRes !== undefined, "resume start");
		repRes?.({ tokens: 30, toolCalls: 1 });
		expect(rowsFor(seenRes, 1).at(-1)).toMatchObject({ state: "start", tokens: 30, toolCalls: 1 });
		finRes.resolve({ ok: true, text: "second", tokens: 35, toolCalls: 1 });
		await dRes;
		expect(rowsFor(seenRes, 1).at(-1)).toMatchObject({ state: "done", tokens: 35, toolCalls: 1 });

		const seenRet: WorkflowEntry[][] = [];
		const attempts: Array<{ report?: WorkflowSpawnRequest["onProgress"]; finish: (r: WorkflowSpawnResult) => void }> = [];
		let control: WorkflowControl | undefined;
		const dRet = run("await agent('go'); return budget.spent();", {
			host: {
				spawnAgent: (req) => new Promise((finish) => attempts.push({ report: req.onProgress, finish })),
				abortAgent: () =>
					attempts.at(-1)?.finish({ ok: false, skipped: true, error: "Stopped.", tokens: 100, toolCalls: 2, outputTokens: 10 }),
			},
			onControl: (c) => (control = c),
			onProgress: (e) => seenRet.push([...e]),
		});
		await until(() => attempts.length === 1, "first attempt");
		attempts[0]?.report?.({ tokens: 100, toolCalls: 2 });
		control?.retry(0);
		await until(() => attempts.length === 2, "second attempt");
		attempts[0]?.report?.({ tokens: 5000, toolCalls: 50 });
		attempts[1]?.report?.({ tokens: 40, toolCalls: 1 });
		expect(rowsFor(seenRet).at(-1)).toMatchObject({ attempt: 2, tokens: 140, toolCalls: 3 });
		attempts[1]?.finish({ ok: true, text: "ok", tokens: 50, toolCalls: 1, outputTokens: 5 });
		expect((await dRet).value).toBe(15);
		expect(rowsFor(seenRet).at(-1)).toMatchObject({ state: "done", attempt: 2, tokens: 150, toolCalls: 3 });
	});
});

describe("VM realm isolation and resource limits", () => {
	const child = (name: string, body: string) => `export const meta = { name: ${JSON.stringify(name)}, description: "child" };\n${body}`;
	const VM_WALKER = `
		const seen = new Set(), bad = [];
		const blocked = (fn) => { try { fn("return process"); return false; } catch (e) { return /Code generation/.test(String(e && e.message)); } };
		const visit = (v, path, d) => {
			if (v === null || (typeof v !== "object" && typeof v !== "function") || seen.has(v) || d > 6) return;
			seen.add(v);
			let ctor; try { ctor = v.constructor; } catch { ctor = undefined; }
			if (typeof ctor === "function" && !blocked(ctor.constructor)) bad.push(path);
			if (typeof v === "function" && !blocked(v.constructor)) bad.push(path + "()");
			visit(Object.getPrototypeOf(v), path + ".__proto__", d + 1);
			for (const k of Reflect.ownKeys(v)) { let n; try { n = v[k]; } catch { continue; } visit(n, path + "." + String(k), d + 1); }
		};
	`;
	const isolationHost = (): WorkflowHost => {
		const library: Record<string, string> = {
			child: child("child", "return { ok: true, items: [args?.n ?? 0] };"),
			probe: child(
				"probe",
				`${VM_WALKER}
				const roots = { agent, phase, log, workflow, console, args, globalThis, pending: agent("nested-ok"), depthError: await workflow("child").catch((e) => e) };
				roots.resolved = await roots.pending;
				visit(roots, "child", 0);
				return bad;`,
			),
		};
		return {
			async spawnAgent(req) {
				return req.schema !== undefined
					? { ok: true, text: JSON.stringify({ findings: [{ id: 1, title: req.prompt }] }) }
					: { ok: true, text: `ok:${req.prompt}` };
			},
			abortAgent() {},
			loadWorkflow(ref) {
				const script = ref.name ? library[ref.name] : undefined;
				return script ? { ok: true, script } : { ok: false, message: `Unknown workflow ${ref.name}` };
			},
		};
	};

	it.each([
		"globalThis.constructor.constructor('return process')()",
		"Object.getPrototypeOf(globalThis).constructor.constructor('return process')()",
		"agent.constructor('return process')()",
		"parallel.constructor('return process')()",
		"pipeline.constructor('return process')()",
		"phase.constructor('return process')()",
		"log.constructor('return process')()",
		"workflow.constructor('return process')()",
		"budget.constructor.constructor('return process')()",
		"budget.spent.constructor('return process')()",
		"budget.remaining.constructor('return process')()",
		"console.constructor.constructor('return process')()",
		"console.log.constructor('return process')()",
		"console.error.constructor('return process')()",
		"meta.constructor.constructor('return process')()",
		"args.constructor.constructor('return process')()",
		"args.nested[0].constructor.constructor('return process')()",
		"agent('x').constructor.constructor('return process')()",
		"parallel([]).constructor.constructor('return process')()",
		"pipeline([]).constructor.constructor('return process')()",
		"workflow('child').constructor.constructor('return process')()",
		"(await parallel([() => 1])).constructor.constructor('return process')()",
		"(await pipeline([1], x => x)).constructor.constructor('return process')()",
		"(await workflow('child')).constructor.constructor('return process')()",
		"(await agent('x', { schema: { type: 'object', properties: { findings: { type: 'array' } }, required: ['findings'] } })).constructor.constructor('return process')()",
		"(await agent('').catch(e => e)).constructor.constructor('return process')()",
		"(await parallel('bad').catch(e => e)).constructor.constructor('return process')()",
		"(await workflow('missing').catch(e => e)).constructor.constructor('return process')()",
		"(() => { try { phase(''); } catch (e) { return e.constructor.constructor('return process')(); } })()",
	])("blocks constructor-chain escape: %s", async (expression) => {
		const res = await run(`return ${expression};`, { host: isolationHost(), args: { nested: [{ a: 1 }] } });
		expect(res.status).toBe("failed");
		expect(res.error).toMatch(/Code generation from strings disallowed/);
	});

	it("preserves VM-realm errors, reachable object graph, Error.prepareStackTrace isolation, and bounded OOM limits", async () => {
		const errRes = await run(
			`const circular = { toString: null }; circular.self = circular;
			let logErr, consoleErr, phaseErr;
			try { log(circular); } catch (e) { logErr = e; }
			try { console.log(circular); } catch (e) { consoleErr = e; }
			try { phase(""); } catch (e) { phaseErr = e; }
			const agentErr = await agent("").catch((e) => e), capErr = await parallel(Array.from({ length: 3 }, () => () => 1)).catch((e) => e);
			const info = (e, Ctor) => [e.name, e instanceof Ctor, e.constructor === Ctor];
			return { logType: info(logErr, TypeError), consoleType: info(consoleErr, TypeError), phaseType: info(phaseErr, Error), agentType: info(agentErr, Error), capType: info(capErr, Error) };`,
			{ host: isolationHost(), itemCap: 2 },
		);
		expect(errRes).toMatchObject({
			status: "completed",
			value: {
				logType: ["TypeError", true, true],
				consoleType: ["TypeError", true, true],
				phaseType: ["Error", true, true],
				agentType: ["Error", true, true],
				capType: ["Error", true, true],
			},
		});

		const graphRes = await run(
			`const roots = { globalThis, agent, parallel, pipeline, phase, log, workflow, budget, console, meta, args };
			roots.pendingAgent = agent("ok"); roots.agentText = await roots.pendingAgent;
			roots.structured = await agent("structured", { schema: { type: "object", properties: { findings: { type: "array" } }, required: ["findings"] } });
			roots.fanned = await parallel([() => agent("p"), () => { throw new Error("thunk"); }]);
			roots.piped = await pipeline([1], (prev) => agent("q" + prev));
			roots.nestedResult = await workflow("child", { n: 42 });
			roots.invalidAgent = await agent("").catch((e) => e);
			roots.unknownWorkflow = await workflow("missing").catch((e) => e);
			roots.cappedParallel = await parallel([() => 1, () => 2, () => 3]).catch((e) => e);
			try { phase(""); } catch (e) { roots.invalidPhase = e; }
			${VM_WALKER}
			visit(roots, "roots", 0);
			return { bad, childBad: await workflow("probe", { nested: [{ deep: true }] }) };`,
			{ host: isolationHost(), args: { list: [{ a: 1 }] }, itemCap: 2 },
		);
		expect(graphRes).toMatchObject({ status: "completed", value: { bad: [], childBad: [] } });

		const stackRes = await run(
			`const escaped = [];
			Error.prepareStackTrace = (_err, frames) => {
				for (const frame of frames) {
					for (const method of ["getThis", "getFunction"]) {
						const t = frame[method]();
						if (t && (typeof t === "object" || typeof t === "function")) { try { t.constructor("return process")(); escaped.push(method); } catch {} }
					}
					try { frame.constructor.constructor("return process")(); escaped.push("frame"); } catch {}
				}
				return "inspected";
			};
			try { phase(""); } catch (e) { void e.stack; }
			void (await agent("").catch((e) => e)).stack;
			return escaped;`,
			{ host: isolationHost() },
		);
		expect(stackRes).toMatchObject({ status: "completed", value: [] });

		expect(WORKFLOW_RESOURCE_LIMITS.maxOldGenerationSizeMb).toBeGreaterThan(0);
		expect(WORKFLOW_RESOURCE_LIMITS.maxYoungGenerationSizeMb).toBeGreaterThan(0);
		expect(WORKFLOW_RESOURCE_LIMITS.stackSizeMb).toBeGreaterThan(0);
		const oom = await runDef("const hoard = []; while (true) hoard.push(new Array(100000).fill(1));", {
			resourceLimits: { maxOldGenerationSizeMb: 16 },
		});
		expect(oom.status).toBe("failed");
		expect(oom.error).toMatch(/memory limit/i);
		expect(await runDef("return 42;")).toMatchObject({ status: "completed", value: 42 });
	});
});
