import { describe, expect, it } from "vitest";
import { LIMITS } from "../../src/config.ts";
import type { AgentOptions, IntegrateOptions, IntegrateResult, Limits, StepResult, WorkflowBridge } from "../../src/types.ts";
import { runScript, type ScriptOutcome, startSandbox, syntaxProblem } from "../../src/workflow/sandbox.ts";
import { type Deferred, deferred, until } from "../support/helpers.ts";

const ok = (key: string, extra: Partial<StepResult> = {}): StepResult => ({ status: "ok", key, text: `text ${key}`, reused: false, ...extra });

class FakeBridge implements WorkflowBridge {
	agents: { prompt: string; opts: AgentOptions }[] = []; integrations: { source: StepResult | string; opts: IntegrateOptions }[] = []; events: string[] = [];
	active = 0; maxActive = 0; activeWriters = 0; maxWriters = 0;
	private waiters: { check(): boolean; resolve(): void }[] = [];
	constructor(readonly answer: (prompt: string, opts: AgentOptions, index: number) => Promise<StepResult> | StepResult = (_p, _o, i) => ok(`k${i}`)) {}
	async agent(prompt: string, opts: AgentOptions): Promise<StepResult> {
		const index = this.agents.length, write = opts.write !== false;
		this.agents.push({ prompt, opts }); this.event(`start:${prompt}`);
		this.active++; if (write) this.activeWriters++;
		this.maxActive = Math.max(this.maxActive, this.active); this.maxWriters = Math.max(this.maxWriters, this.activeWriters);
		try { return await this.answer(prompt, opts, index); } finally { this.active--; if (write) this.activeWriters--; this.event(`end:${prompt}`); }
	}
	async integrate(source: StepResult | string, opts: IntegrateOptions): Promise<IntegrateResult> { this.integrations.push({ source, opts }); return { status: "integrated", head: "a".repeat(40) }; }
	log(m: string) { this.event(`log:${m}`); }
	phase(t: string) { this.event(`phase:${t}`); }
	until(check: () => boolean): Promise<void> { return check() ? Promise.resolve() : new Promise((resolve) => this.waiters.push({ check, resolve })); }
	private event(e: string) { this.events.push(e); this.waiters = this.waiters.filter((w) => !(w.check() && (w.resolve(), true))); }
}

const TEST_LIMITS: Limits = { ...LIMITS, concurrentAgents: 4 };
const run = (source: string, bridge: WorkflowBridge = new FakeBridge(), extra: { args?: unknown; limits?: Partial<Limits> } = {}) =>
	runScript({ source, args: extra.args, bridge, limits: { ...TEST_LIMITS, ...extra.limits }, writes: (_role, write) => write !== false });
const outcome = (source: string, bridge?: WorkflowBridge, extra?: { args?: unknown; limits?: Partial<Limits> }): Promise<ScriptOutcome> => run(source, bridge, extra).done;
const fail = async (src: string, match: Record<string, unknown>, b?: WorkflowBridge, extra?: { args?: unknown; limits?: Partial<Limits> }, label?: string) =>
	expect(await outcome(src, b, extra), label).toMatchObject({ status: "failed", ...match });
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe("script runtime", () => {
	it("forwards agent, integrate, log, and phase calls in order and returns structured results", async () => {
		const b1 = new FakeBridge(), res = await outcome(
			`phase("Build"); log("starting");
			const step = await agent("do it", { id: "impl", role: "worker", gate: ["unit"], schema: { type: "object" }, timeoutMs: 5, task: "T1", base: undefined });
			const merged = await integrate(step, { message: "feat: x", task: "T1", checks: ["unit"] }), direct = await integrate("abc123", { message: "raw" });
			return { step, merged, direct, args, isArray: Array.isArray(args.list), proto: Object.getPrototypeOf(step) === Object.prototype };`,
			b1, { args: { list: [1, 2] } },
		);
		expect([res.status, b1.agents, b1.integrations, b1.events.slice(0, 2), res.value]).toEqual([
			"completed", [{ prompt: "do it", opts: { id: "impl", role: "worker", gate: ["unit"], schema: { type: "object" }, timeoutMs: 5, task: "T1" } }],
			[{ source: ok("k0"), opts: { message: "feat: x", task: "T1", checks: ["unit"] } }, { source: "abc123", opts: { message: "raw" } }], ["phase:Build", "log:starting"],
			{ step: ok("k0"), merged: { status: "integrated", head: "a".repeat(40) }, direct: { status: "integrated", head: "a".repeat(40) }, args: { list: [1, 2] }, isArray: true, proto: true },
		]);
		const b2 = new FakeBridge();
		await outcome(`phase("A"); log("1"); log({ n: 2 }); phase("B"); await agent("x"); log("3");`, b2);
		expect(b2.events).toEqual(["phase:A", "log:1", 'log:{"n":2}', "phase:B", "start:x", "end:x", "log:3"]);
	});

	it("enforces determinism, keeps explicit Date, locks down globals/codegen/host, and keeps sandbox constructors", async () => {
		for (const [expr, name] of [
			["Date.now()", "Date.now()"], ["Math.random()", "Math.random()"], ["new Date()", "new Date()"], ["new globalThis.Date()", "new Date()"],
			["new (new Date(0).constructor)()", "new Date()"], ["Date()", "Date()"], ["new (class extends Date {})()", "new Date()"],
		] as const) await fail(`return ${expr};`, { line: 1, error: expect.stringContaining(`${name} is unavailable`) }, undefined, undefined, expr);

		expect(await outcome(`class Day extends Date {}
			return [new Date(0).toISOString(), Date.UTC(2020, 0, 1), new Date("2020-01-02").getTime(), Date.parse("2020-01-02"), new Date(0) instanceof Date, new Date(0).constructor === Date, Date.name, new Day(5).getTime(), new Day(5) instanceof Date, new Date(0).toLocaleDateString("en-US", { timeZone: "UTC" }), Object.getPrototypeOf(Date) === Function.prototype, Object.getPrototypeOf(Date.prototype) === Object.prototype];`))
			.toEqual({ status: "completed", value: ["1970-01-01T00:00:00.000Z", 1577836800000, 1577923200000, 1577923200000, true, true, "Date", 5, true, "1/1/1970", true, true] });
		expect(await outcome(`return ["performance", "crypto", "WeakRef", "FinalizationRegistry", "setInterval", "queueMicrotask", "Atomics", "SharedArrayBuffer"].filter(n => typeof globalThis[n] !== "undefined");`)).toEqual({ status: "completed", value: [] });
		expect(await outcome(`return Object.getOwnPropertyNames(globalThis).filter(n => /Array|Buffer|DataView|Atomics|WebAssembly|Intl|Temporal/.test(n));`)).toEqual({ status: "completed", value: ["Array"] });
		expect((await outcome(`return ["agent", "integrate", "parallel", "pipeline", "phase", "log", "args", "console", "workflow", "budget", "meta"].filter(n => typeof globalThis[n] !== "undefined");`, undefined, { args: {} })).value).toEqual(["agent", "integrate", "parallel", "pipeline", "phase", "log", "args"]);

		for (const expr of [
			"eval('1')", "new Function('return 1')()", "agent.constructor('return 1')()", "log.constructor('return 1')()", "agent('x').constructor.constructor('return 1')()",
			"(await parallel([])).constructor.constructor('return 1')()", "(await agent('x').catch(e => e)).constructor.constructor('return 1')()", "(await agent('', {}).catch(e => e)).constructor.constructor('return 1')()",
			"globalThis.constructor.constructor('return 1')()", "Object.getPrototypeOf(globalThis).constructor.constructor('return 1')()", "(async () => {}).constructor('return 1')()",
		]) await fail(`return ${expr};`, { error: expect.stringMatching(/Code generation from strings disallowed/) }, undefined, undefined, expr);

		for (const [expr, re] of [
			["require('node:fs')", /require is not defined/], ["process.env", /process is not defined/], ["setTimeout(() => {}, 1)", /setTimeout is not defined/], ["fetch('http://example.com')", /fetch is not defined/], ["await import('node:fs')", /./],
		] as const) await fail(`return ${expr};`, { error: expect.stringMatching(re) }, undefined, undefined, expr);

		const bridge = new FakeBridge((p) => { if (p === "reject") throw new Error("host failure"); return ok(p, { data: { nested: [{ deep: true }] }, checks: [] }); });
		expect(await outcome(`const roots = { args, agent, integrate, parallel, pipeline, phase, log, globalThis };
			roots.invalid = await agent("").catch((e) => e); roots.unknown = await agent("x", { nope: 1 }).catch((e) => e); roots.rejected = await agent("reject").catch((e) => e);
			roots.capped = await parallel(Array.from({ length: 3 }, () => () => 1)).catch((e) => e); roots.step = await agent("ok"); roots.pending = agent("ok2"); roots.awaited = await roots.pending;
			roots.merged = await integrate(roots.step, { message: "m" }); roots.fanned = await parallel([() => agent("p"), () => { throw new Error("thunk"); }]);
			roots.piped = await pipeline([1], (prev) => agent("q" + prev)); roots.logged = log("x"); roots.phased = phase("y");
			const seen = new Set(), bad = [], blocked = (fn) => { try { fn("return 1"); return false; } catch (e) { return /Code generation/.test(String(e && e.message)); } };
			const visit = (v, path, d) => {
				if (v === null || (typeof v !== "object" && typeof v !== "function") || seen.has(v) || d > 6) return;
				seen.add(v); let ctor; try { ctor = v.constructor; } catch { ctor = undefined; }
				if (typeof ctor === "function" && !blocked(ctor.constructor)) bad.push(path);
				if (typeof v === "function" && !blocked(v.constructor)) bad.push(path + "()");
				visit(Object.getPrototypeOf(v), path + ".__proto__", d + 1);
				for (const k of Reflect.ownKeys(v)) { let c; try { c = v[k]; } catch { continue; } visit(c, path + "." + String(k), d + 1); }
			};
			visit(roots, "roots", 0); return bad;`, bridge, { args: { list: [{ a: 1 }] }, limits: { itemsPerCall: 2 } })).toEqual({ status: "completed", value: [] });
	});

	it("handles syntax/body isolation, line numbers, error constructors, memory cap, and exception classification", async () => {
		const bridge = new FakeBridge();
		await fail(`import fs from "node:fs";`, { line: 1 });
		await fail(`const a = 1;\nconst b = ;\nreturn a;`, { line: 2, error: expect.stringMatching(/SyntaxError/) });
		await fail(`}); log("outside"); (async () => {`, { error: expect.stringMatching(/^SyntaxError/) }, bridge);
		expect(bridge.events).toEqual([]);
		expect(syntaxProblem(`return 1;\n}\n(async () => {\nreturn 2;`)).toMatchObject({ severity: "error" });
		expect(syntaxProblem(`if (true) {\nlog(1);`)).toMatchObject({ line: 2, message: "SyntaxError: Unexpected end of input" });
		expect(syntaxProblem(`log(1);\n}`)).toMatchObject({ message: "SyntaxError: Unexpected token '}'" });
		await fail(`if (true) {\nlog(1);`, { line: 2 });
		expect(syntaxProblem(`return 1;\n// trailing comment`)).toBeUndefined();
		await fail(`\nthrow new Error("see herder-script.js:99:3");`, { line: 2 });
		expect(await outcome(`const v = { toString: null }; v.self = v; try { log(v); } catch (e) { return [e.name, e instanceof TypeError, e.constructor === TypeError]; }`)).toEqual({ status: "completed", value: ["TypeError", true, true] });

		const oom = startSandbox({ source: `const h = []; while (true) h.push(new Array(100000).fill(1));`, args: undefined, limits: LIMITS, host: { call: async () => undefined, log() {}, phase() {} }, resourceLimits: { maxOldGenerationSizeMb: 16 } });
		expect(await oom.done).toMatchObject({ status: "failed", error: expect.stringMatching(/memory limit/) });
		expect(await outcome(`return 1;`)).toEqual({ status: "completed", value: 1 });

		await fail(`const a = 1;\n\nthrow new Error("boom");`, { line: 3, error: "boom (line 3:7)" });
		await fail(`await agent("x");\nmissing();`, { line: 2 });
		await fail(`throw new TypeError("x");`, { exception: { name: "TypeError", fatal: false } });
		await fail(`throw "plain";`, { exception: { fatal: false } });
		await fail(`await agent("");`, { exception: { name: "Error", fatal: true } });
		expect((await outcome(`agent("x"); return 1;`)).exception).toBeUndefined();
		for (const read of ["Date.now()", "Math.random()", "new Date()"]) await fail(`return ${read};`, { exception: { name: "DeterminismError", fatal: false } }, undefined, undefined, read);
	});

	it("handles stops, bridge rejections, invalid options, non-JSON results, and unawaited calls", async () => {
		const spinning = new FakeBridge(), spinHandle = run(`log("spinning"); while (true) {}`, spinning);
		await spinning.until(() => spinning.events.includes("log:spinning")); spinHandle.stop("user stop");
		expect(await spinHandle.done).toEqual({ status: "stopped", error: "user stop" });
		const late = deferred<StepResult>(), lateBridge = new FakeBridge(() => late.promise), pending = run(`const r = await agent("slow"); log("after"); return r;`, lateBridge);
		await lateBridge.until(() => lateBridge.agents.length === 1); pending.stop(); late.resolve(ok("late"));
		expect(await pending.done).toMatchObject({ status: "stopped" }); await tick(); expect(lateBridge.events).not.toContain("log:after");
		const rejBridge = new FakeBridge(() => { throw new Error("cap breach in executor"); });
		expect(await outcome(`try { await agent("x"); } catch (e) { return [e.message, e instanceof Error]; }`, rejBridge)).toEqual({ status: "completed", value: ["cap breach in executor", true] });
		await fail(`\nawait agent("x");`, { error: "cap breach in executor (line 2:7)", line: 2 }, rejBridge);
		for (const [call, re] of [
			[`await agent("")`, /non-empty string prompt/], [`await agent("x", { model: "gpt" })`, /opts\.model is not a recognised option/],
			[`await agent("x", { gate: 3 })`, /opts\.gate must be/], [`await agent("x", { schema: "x" })`, /opts\.schema must be a JSON Schema object/],
			[`await agent("x", { timeoutMs: -1 })`, /opts\.timeoutMs must be a positive number/], [`await agent("x", { write: "yes" })`, /opts\.write must be a boolean/],
			[`await agent("x", { effort: "huge" })`, /opts\.effort must be one of off, minimal, low, medium, high, xhigh, max/], [`await agent("x", [])`, /expects opts to be an object/],
			[`await integrate({ status: "ok" }, { message: "m" })`, /step result \(with a key\) or a commit/], [`await integrate("abc", {})`, /opts\.message is required/],
			[`await integrate("abc", { message: "m", squash: true })`, /opts\.squash is not a recognised option/], [`await integrate("abc", { message: "m", checks: "unit" })`, /opts\.checks must be an array/],
		] as const) { const b = new FakeBridge(); await fail(`\n${call};`, { line: 2, error: expect.stringMatching(re) }, b, undefined, call); expect(b.agents.length + b.integrations.length, call).toBe(0); }
		await fail(`return new Map();`, { error: expect.stringMatching(/non-plain object/) });
		expect(await outcome(`return undefined;`)).toEqual({ status: "completed" });
		await fail(`agent("x"); return 1;`, { error: expect.stringMatching(/still pending/), line: 1 }, new FakeBridge(() => deferred<StepResult>().promise));
		await fail(`\nagent("");\nawait agent("y");\nreturn 1;`, { line: 2 });
		const unawaitedSrc = `\nagent("x");\nreturn (await agent("y")).key;`, slowGate = deferred<StepResult>();
		const fast = await outcome(unawaitedSrc, new FakeBridge()), slow = await outcome(unawaitedSrc, new FakeBridge((p) => p === "x" ? slowGate.promise : ok("y")));
		expect(fast).toMatchObject({ status: "failed", line: 2, error: expect.stringMatching(/never awaited/) }); expect(slow).toEqual(fast);
		for (const awaited of [
			`const p = agent("x"); await agent("y"); return (await p).key;`, `const [a] = await Promise.all([agent("x"), agent("y")]); return a.key;`,
			`return agent("x").then(r => r.key);`, `await parallel([() => agent("x"), () => agent("y")]); return "k0";`,
		]) expect(await Promise.all([outcome(awaited, new FakeBridge()), outcome(awaited, new FakeBridge(async () => { await tick(5); return ok("k0"); }))]), awaited)
			.toEqual([{ status: "completed", value: "k0" }, { status: "completed", value: "k0" }]);
	});

	it("runs parallel as a barrier, pipeline without stage barriers, and lets fatal errors escape", async () => {
		const pGates = [deferred<StepResult>(), deferred<StepResult>(), deferred<StepResult>()], pBridge = new FakeBridge((p) => pGates[Number(p)]!.promise);
		const pHandle = run(`const results = await parallel([() => agent("0").then(r => (log("got 0"), r)), async () => { throw new Error("thunk failed"); }, () => agent("1").then(r => r.key), () => agent("2").then(r => (log("got 2"), r)), () => { throw new Error("sync failure"); }]); log("after"); return results;`, pBridge);
		await pBridge.until(() => pBridge.agents.length === 3);
		expect(pBridge.agents.map((a) => a.prompt)).toEqual(["0", "1", "2"]);
		pGates[2]!.resolve(ok("c")); pGates[0]!.resolve(ok("a"));
		await pBridge.until(() => pBridge.events.includes("log:got 0") && pBridge.events.includes("log:got 2"));
		expect(pBridge.events).not.toContain("log:after");
		pGates[1]!.resolve(ok("b"));
		expect(await pHandle.done).toEqual({ status: "completed", value: [ok("a"), null, "b", ok("c"), null] });
		expect(pBridge.events).toContain("log:parallel() item 1 failed: thunk failed");

		const gates = new Map<string, Deferred<StepResult>>(), bridge = new FakeBridge((p) => { const g = deferred<StepResult>(); gates.set(p, g); return g.promise; });
		const handle = run(`return await pipeline(["a", "b", "c"], (i, _o, idx) => agent("s1:" + i + ":" + idx), async (prev, i) => { if (i === "c") throw new Error("no"); return agent("s2:" + i + ":" + prev.key); }, (prev, i) => prev.key + "/" + i);`, bridge);
		const started = (p: string) => () => bridge.agents.some((a) => a.prompt === p);
		await bridge.until(() => bridge.agents.length === 3);
		expect([...gates.keys()]).toEqual(["s1:a:0", "s1:b:1", "s1:c:2"]);
		gates.get("s1:a:0")!.resolve(ok("A1")); await bridge.until(started("s2:a:A1"));
		expect([gates.has("s2:a:A1"), gates.has("s2:b:B1")]).toEqual([true, false]);
		gates.get("s2:a:A1")!.resolve(ok("A2")); gates.get("s1:c:2")!.resolve(ok("C1")); gates.get("s1:b:1")!.resolve(ok("B1"));
		await bridge.until(started("s2:b:B1")); gates.get("s2:b:B1")!.resolve(ok("B2"));
		expect(await handle.done).toEqual({ status: "completed", value: ["A2/a", "B2/b", null] });

		await fail(`return await parallel([() => agent("ok"), () => agent("x", { bogus: 1 })]);`, { error: expect.stringMatching(/opts\.bogus/) });
		await fail(`return await pipeline([1], () => integrate("c", {}));`, { error: expect.stringMatching(/opts\.message is required/) });
	});

	it("enforces agent, item, and FIFO concurrency/writer caps, prepares early, and drops queued calls on stop", async () => {
		const capBridge = new FakeBridge(), limits = { itemsPerCall: 2 };
		await fail(`\nfor (let i = 0; i < 5; i++) await agent("a" + i);`, { line: 2, error: expect.stringMatching(/limit of 3 agents per launch/) }, capBridge, { limits: { agentsPerLaunch: 3 } });
		expect(capBridge.agents).toHaveLength(3);
		await fail(`await parallel([() => 1, () => 2, () => 3]);`, { error: expect.stringMatching(/3 items, over the limit of 2/) }, undefined, { limits });
		await fail(`await pipeline([1, 2, 3], x => x);`, { error: expect.stringMatching(/over the limit of 2/) }, undefined, { limits });
		expect(await outcome(`return await parallel([() => 1, () => 2]);`, undefined, { limits })).toEqual({ status: "completed", value: [1, 2] });

		const gates: Deferred<StepResult>[] = [], qBridge = new FakeBridge(() => { const g = deferred<StepResult>(); gates.push(g); return g.promise; });
		const qHandle = run(`return await parallel([() => agent("w1"), () => agent("w2"), () => agent("w3"), () => agent("r1", { write: false }), () => agent("r2", { write: false })]);`, qBridge, { limits: { concurrentAgents: 3, concurrentWriters: 2 } });
		await qBridge.until(() => qBridge.agents.length === 3); expect(qBridge.agents.map((a) => a.prompt)).toEqual(["w1", "w2", "r1"]);
		gates[2]!.resolve(ok("r1")); await qBridge.until(() => qBridge.agents.length === 4); expect(qBridge.agents.map((a) => a.prompt)).toEqual(["w1", "w2", "r1", "r2"]);
		gates[0]!.resolve(ok("w1")); await qBridge.until(() => qBridge.agents.length === 5); expect(qBridge.agents.map((a) => a.prompt)).toEqual(["w1", "w2", "r1", "r2", "w3"]);
		for (const g of gates) g.resolve(ok("x"));
		expect([(await qHandle.done).status, qBridge.maxActive, qBridge.maxWriters]).toEqual(["completed", 3, 2]);

		const pGate = deferred(), prepared: string[] = [], received: unknown[] = []; let state = "before";
		const inner = new FakeBridge(async (p) => { if (p === "a") { await pGate.promise; state = "after"; } return ok(p); });
		const withPrepare: WorkflowBridge = { prepare: (p) => { prepared.push(`${p}:${state}`); return `${p}@${state}`; }, agent: (p, opts, tok) => { received.push(tok); return inner.agent(p, opts); }, integrate: (s, opts) => inner.integrate(s, opts), log: (m) => inner.log(m), phase: (t) => inner.phase(t) };
		const prepHandle = run(`return await parallel([() => agent("a"), () => agent("b")]).then((r) => r.map((x) => x.key));`, withPrepare, { limits: { concurrentAgents: 1 } });
		await until(() => prepared.length >= 2, 5_000);
		expect([prepared, inner.agents.map((c) => c.prompt)]).toEqual([["a:before", "b:before"], ["a"]]);
		pGate.resolve();
		expect([await prepHandle.done, received]).toEqual([{ status: "completed", value: ["a", "b"] }, ["a@before", "b@before"]]);

		const sGate = deferred<StepResult>(), sBridge = new FakeBridge(() => sGate.promise);
		const sHandle = run(`await parallel([() => agent("a"), () => agent("b")]);`, sBridge, { limits: { concurrentAgents: 1 } });
		await sBridge.until(() => sBridge.agents.length === 1);
		sHandle.stop(); sGate.resolve(ok("a")); await sHandle.done; await tick();
		expect(sBridge.agents.map((a) => a.prompt)).toEqual(["a"]);
	});
});
