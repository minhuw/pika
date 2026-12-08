import { describe, expect, it } from "vitest";
import { minimalValue, schemaProblems, validateScript } from "../../src/workflow/validate.ts";

const context = { roles: ["worker", "reviewer"], readOnlyRoles: ["reviewer"], checks: ["unit", "typecheck"] };
const check = (src: string, extra?: Partial<Parameters<typeof validateScript>[1]>) => validateScript(src, { ...context, ...extra });
const linesOf = (r: { problems: { line?: number; message: string }[] }) => r.problems.map((p) => [p.line, p.message]);

describe("validateScript and schema helpers", () => {
	it("accepts valid scripts and reports syntax, runtime, option, and validation errors", async () => {
		expect(await check(`phase("Implement");
			const step = await agent("implement", { gate: "unit", schema: { type: "object", properties: { verdict: { enum: ["pass", "fail"] }, notes: { type: "array", items: { type: "string" } } }, required: ["verdict"] } });
			if (step.data.verdict !== "pass") throw new Error("unexpected " + step.data.verdict);
			const review = await agent("review", { role: "reviewer", write: false }), merged = await integrate(step, { message: "feat: x", checks: ["typecheck"] });
			return { merged: merged.status, review: review.status, notes: step.data.notes.length, commit: step.commit };`))
			.toMatchObject({ ok: true, problems: [], agentCalls: 2, integrateCalls: 1, note: expect.stringMatching(/only the path/) });

		expect(await check(`const a = 1;\nlog("never");\nconst b = ;`)).toMatchObject({ ok: false, agentCalls: 0, problems: [{ message: expect.stringMatching(/^SyntaxError: Unexpected token/), line: 3, column: 11, severity: "error" }] });
		expect(await check(`await agent("x");\nundefinedThing();`)).toMatchObject({ ok: false, problems: [{ message: expect.stringMatching(/dry run failed: undefinedThing is not defined/), line: 2, column: 1, severity: "error" }] });

		const optReport = await check([
			`const a = await agent("one", { role: "nobody", gate: ["unit", "lint"] });`, `const b = await agent("two", { model: "x", timeoutMs: "5" });`,
			`const c = await agent("three", { schema: { type: "list" } });`, `await integrate(a, { message: "m", checks: ["e2e"], extra: 1 });`,
			`for (const n of [1, 2]) await agent("loop", { role: "nobody" });`, `return [a.status, b.status, c.status];`,
		].join("\n"));
		expect(optReport).toMatchObject({ ok: false, agentCalls: 5 });
		expect(linesOf(optReport)).toEqual([
			[1, 'agent() role "nobody" is not a known role. Known roles: worker, reviewer.'], [1, 'agent() opts.gate names unknown check "lint". Known checks: unit, typecheck.'],
			[2, expect.stringMatching(/opts\.model is not a recognised option/)], [2, "agent() opts.timeoutMs must be a positive number."],
			[3, 'agent() opts.schema: schema must have type "object" at its root.'], [3, expect.stringMatching(/unknown type "list"/)],
			[4, expect.stringMatching(/opts\.extra is not a recognised option/)], [4, 'integrate() opts.checks names unknown check "e2e". Known checks: unit, typecheck.'],
			[5, 'agent() role "nobody" is not a known role. Known roles: worker, reviewer.'],
		]);

		const rtReport = await check([
			`for (const p of ["a", "b"]) await agent(p, { id: "impl" });`, `await agent("same", { id: "again" }); await agent("same", { id: "again" });`,
			`await agent("lint");`, `await integrate("abc", { message: "m" });`, `await agent("lint");`,
			`await agent("look", { role: "reviewer", write: true });`, `await agent("x", { effort: "huge" });`, `return 1;`,
		].join("\n"));
		expect(rtReport).toMatchObject({ ok: false, agentCalls: 8 });
		expect(linesOf(rtReport)).toEqual([
			[1, expect.stringMatching(/^agent\(\) id "impl" is already used at line 1 by a call with different inputs/)],
			[5, expect.stringMatching(/same role and prompt as the call at line 3 but a different base/)],
			[6, 'agent() role "reviewer" is read-only; it cannot run with write: true.'], [7, expect.stringMatching(/opts\.effort must be one of off, minimal/)],
		]);
	});

	it("handles synthetic warnings, parallel integrate(), args, timeouts, agent cap, and schema helpers", async () => {
		expect(await check(`const r = await agent("x", { schema: { type: "object", properties: { items: { type: "array" } } } });\nreturn r.data.items[0].name;`))
			.toMatchObject({ ok: true, agentCalls: 1, problems: [{ message: expect.stringMatching(/threw after receiving synthetic results: Cannot read properties of undefined/), line: 2, column: expect.any(Number), severity: "warning" }] });
		expect((await check(`throw new Error("bad args");`)).problems).toMatchObject([{ severity: "error", message: expect.stringMatching(/dry run failed: bad args/) }]);
		for (const read of ["Date.now()", "Math.random()"]) expect(await check(`await agent("x");\nreturn ${read};`), read).toMatchObject({ ok: false, problems: [{ severity: "error", line: 2, message: expect.stringMatching(/is unavailable in Herder scripts/) }] });

		const inside = await check([`await parallel([async () => integrate(await agent("a", { id: "a" }), { message: "a" }), () => agent("b", { id: "b" })]);`, `await pipeline([1], async (n) => integrate(await agent("c" + n, { id: "c" + n }), { message: "c" }));`].join("\n"));
		expect([inside.ok, inside.problems.map((p) => [p.severity, p.line]), inside.problems[0]!.message]).toEqual([true, [["warning", 1], ["warning", 2]], expect.stringMatching(/integrate from the top level/)]);
		expect(await check(`const [a] = await parallel([() => agent("a", { id: "a" })]);\nawait integrate(a, { message: "a" });`)).toMatchObject({ ok: true, problems: [] });
		expect(await check(`await agent("x", { id: "x", base: args.head });\nawait agent("x", { id: "x" });`, { args: { head: "abc123" } })).toMatchObject({ ok: true, problems: [{ severity: "warning", line: 2, message: expect.stringMatching(/Only the base differs/) }] });

		const argScript = `return await parallel(args.tasks.map(task => () => agent("do " + task, { task })));`;
		expect(await check(argScript, { args: { tasks: ["T1", "T2"] } })).toMatchObject({ ok: true, agentCalls: 2 });
		expect((await check(argScript)).ok).toBe(false);
		expect(await check(`await agent("x");\nwhile (true) {}`, { budgetMs: 200 })).toMatchObject({ ok: true, problems: [{ message: expect.stringMatching(/did not finish within 200 ms/), severity: "warning" }] });
		const capped = await check(`while (true) await agent("again");`, { limits: { agentsPerLaunch: 5, agentsPerRun: 5, concurrentAgents: 1, concurrentWriters: 1, itemsPerCall: 10, timeoutMs: 1, stallMs: 1, retryBackoffMs: [], stallRestarts: 0 } });
		expect([capped.ok, capped.agentCalls, capped.problems[0]!.message]).toEqual([false, 5, expect.stringMatching(/limit of 5 agents per launch/)]);

		expect([schemaProblems({ type: "object", properties: { a: { type: "string" } }, required: ["a"] }), schemaProblems([]), schemaProblems({ type: "object", properties: [], required: "a" }), schemaProblems({ type: "object", properties: { a: { type: "array", items: { type: "strng" } } } })])
			.toEqual([[], ["schema must be a JSON Schema object."], ["schema.properties must be an object.", "schema.required must be an array of property names."], ['schema.properties.a.items has unknown type "strng"; use one of object, array, string, number, integer, boolean, null.']]);
		expect(minimalValue({ type: "object", properties: { s: { type: "string" }, n: { type: "integer", minimum: 1 }, b: { type: "boolean" }, e: { enum: ["x", "y"] }, l: { type: "array", minItems: 1, items: { type: "number" } }, o: { type: "object", properties: { z: { type: ["null", "string"] } } } } }))
			.toEqual({ s: "", n: 1, b: false, e: "x", l: [0], o: { z: null } });
	});
});
