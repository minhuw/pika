import { describe, expect, it } from "vitest";
import { BUILTIN_ROLES } from "../../src/config.ts";
import { validateScript } from "../../src/workflow/validate.ts";
import { CHECKS, ROLE_NAMES, template, type TemplateName } from "./support.ts";

const validate = (name: TemplateName, args: unknown) => validateScript(template(name), { roles: ROLE_NAMES, checks: CHECKS, args });
const errors = (r: Awaited<ReturnType<typeof validate>>) => r.problems.filter((p) => p.severity === "error").map((p) => p.message);

const seqArgs = { task: "T1", prompt: "Add the config parser.\nAC-1: …", gate: ["unit-tests", "typecheck"], probe: true, maxAttempts: 3, message: "feat(config): add the parser", checks: ["unit-tests"] };
const task = (id: string, owns: string[], extra: object = {}) => ({ id, prompt: `Implement ${id}.`, owns, gate: "unit-tests", message: `feat(${id}): implement`, ...extra });
const disjArgs = { tasks: [task("T1", ["src/a/**", "tests/a/**"]), task("T2", ["src/b/**"]), task("T3", ["src/c.ts", "docs/c.md"], { checks: ["typecheck"] })], maxAttempts: 2 };
const expArgs = { task: "T4", prompt: "Make the cache faster.", variants: 3, approaches: ["an LRU map", "a sorted array", "a trie"], gate: "unit-tests", criteria: "fastest correct", judge: "explorer", message: "perf(cache): faster lookups", checks: ["unit-tests", "typecheck"] };

describe("templates validate against the real runtime", () => {
	it("sees built-in roles and accepts valid sibling paths", async () => {
		expect([...ROLE_NAMES].sort()).toEqual([...BUILTIN_ROLES].sort());
		expect(errors(await validate("disjoint", { tasks: [task("T1", ["src/a.ts", "src/ab/**"]), task("T2", ["src/a.tsx", "src/abc/**", "src/a"])] }))).toEqual([]);
	});

	it.each([
		["sequential with probe", "sequential", seqArgs, 2, 1],
		["sequential without probe", "sequential", { task: "T1", prompt: "Fix the bug.", gate: "unit-tests", message: "fix: the bug" }, 1, 1],
		["disjoint with three tasks", "disjoint", disjArgs, 3, 3],
		["explore with three variants and judge", "explore", expArgs, 4, 1],
		["explore with one variant (no judge)", "explore", { ...expArgs, variants: 1, approaches: undefined }, 1, 1],
	] as const)("%s", async (_label, name, args, agentCalls, integrateCalls) => {
		expect(await validate(name, args)).toMatchObject({ ok: true, problems: [], agentCalls, integrateCalls });
	});

	it.each([
		["sequential", { task: "T1", gate: "unit-tests" }, /args\.prompt is required/],
		["explore", { task: "T1", variants: 2 }, /args\.prompt is required/],
		["explore", { ...expArgs, variants: 0 }, /args\.variants must be a positive integer/],
		["sequential", { ...seqArgs, maxAttempts: -1 }, /args\.maxAttempts must be a non-negative integer/],
		["sequential", { ...seqArgs, probe: undefined, review: true }, /args\.review was removed: use args\.probe/],
		["sequential", { ...seqArgs, gate: undefined }, /args\.probe needs args\.gate/],
		["disjoint", {}, /args\.tasks must be a non-empty array/],
		["disjoint", { tasks: [] }, /args\.tasks must be a non-empty array/],
		["disjoint", { tasks: [{ id: "T1", prompt: "x", message: "m" }] }, /task T1: owns must be a non-empty array of paths/],
		["disjoint", { tasks: [{ id: "T1", owns: ["src/**"] }] }, /task T1: prompt must be a non-empty string/],
		["disjoint", { tasks: [{ prompt: "x", owns: ["src/**"] }] }, /every task needs a string id/],
		["disjoint", { tasks: [task("T1", ["src/a/**"]), task("T1", ["src/b/**"])] }, /duplicate task id "T1"/],
		["disjoint", { ...disjArgs, maxAttempts: 1.5 }, /args\.maxAttempts must be a non-negative integer/],
		["disjoint", { tasks: [task("T1", ["src/a/../b/**"])] }, /task T1: owns path "src\/a\/\.\.\/b\/\*\*" contains "\.\."/],
		["disjoint", { tasks: [task("T1", ["src/a/**"]), task("T2", ["../repo/src/a/x.ts"])] }, /task T2: owns path .* contains "\.\."/],
	] as const)("rejects bad args: %s %j", async (name, args, msg) => {
		const report = await validate(name, args);
		expect(report).toMatchObject({ ok: false, agentCalls: 0 });
		expect(errors(report)).toEqual([expect.stringMatching(msg)]);
	});

	it("rejects overlapping ownership and unknown gates, checks, judge roles, and non-string gates", async () => {
		for (const [a, b] of [[["src/a/**"], ["src/a/b.ts"]], [["src/a"], ["./src/a/deep/x.ts"]], [["src/*.ts"], ["src/b/**"]], [["**"], ["docs/x.md"]], [["src/a.ts"], ["src/a.ts"]], [["lib/"], ["lib/x.js"]]] as const) {
			const r = await validate("disjoint", { tasks: [task("T1", [...a]), task("T2", [...b])] });
			expect(r).toMatchObject({ ok: false, agentCalls: 0 });
			expect(errors(r)).toEqual([expect.stringMatching(/tasks T1 and T2 own overlapping paths/)]);
		}
		for (const [name, args] of [["sequential", { ...seqArgs, probe: undefined, gate: ["unit-tests", "lint"] }], ["disjoint", { tasks: [task("T1", ["src/a/**"], { gate: "lint" })] }], ["explore", { ...expArgs, gate: "lint" }]] as const) {
			const r = await validate(name, args);
			expect(r.ok, name).toBe(false);
			expect(errors(r), name).toEqual([expect.stringMatching(/^agent\(\) opts\.gate names unknown check "lint"\. Known checks: unit-tests, typecheck\.$/)]);
		}
		expect(errors(await validate("sequential", { ...seqArgs, checks: ["e2e"] }))).toEqual([expect.stringMatching(/^integrate\(\) opts\.checks names unknown check "e2e"/)]);
		const badJudge = await validate("explore", { ...expArgs, judge: "oracle" });
		expect(badJudge.ok).toBe(false);
		expect(errors(badJudge)).toEqual([expect.stringMatching(/^agent\(\) role "oracle" is not a known role\. Known roles: /)]);
		const badGate = await validate("sequential", { ...seqArgs, gate: 3 });
		expect(badGate.ok).toBe(false);
		expect(errors(badGate).join("\n")).toMatch(/gate/);
	});
});
