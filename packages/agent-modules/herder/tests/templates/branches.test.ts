import { describe, expect, it } from "vitest";
import { check, runTemplate, ScriptedBridge, sha, type Reply, type TemplateName } from "./support.ts";

const failing = (tail: string): Reply => ({ status: "gate_failed", checks: [check("unit-tests", false, tail)] });
const passing: Reply = { status: "ok", checks: [check("unit-tests", true)] };
const intKeys = (b: ScriptedBridge) => b.integrations.map((c) => (c.source as { key: string }).key);

async function run(name: TemplateName, args: unknown, bridge: ScriptedBridge) {
	const outcome = await runTemplate(name, args, bridge);
	expect(bridge.violations).toEqual([]);
	expect(outcome.status).toBe("completed");
	expect(outcome.error).toBeUndefined();
	expect(JSON.parse(JSON.stringify(outcome.value))).toEqual(outcome.value);
	for (const call of bridge.agents) expect(call.opts.id, call.prompt.slice(0, 40)).toMatch(/^[a-z]+-[A-Za-z0-9-]+$/);
	return outcome.value as Record<string, unknown>;
}

describe("sequential.js", () => {
	const args = { task: "T1", prompt: "Add the parser.", gate: "unit-tests", message: "feat: parser" };

	it.each<{
		name: string; extra?: Record<string, unknown>; replies: Record<string, Reply>; ids?: string[]; integrated: string[];
		expected: (b: ScriptedBridge) => Record<string, unknown>; check?: (b: ScriptedBridge) => void;
	}>([
		{
			name: "fixes one failed gate and integrates", replies: { "impl-T1": failing("FAIL parser.test.ts:12:3 expected 1"), "fix-T1-1": passing },
			ids: ["impl-T1", "fix-T1-1"], integrated: ["fix-T1-1-0"],
			expected: (b) => ({ task: "T1", status: "integrated", attempts: 1, head: b.head }),
			check: (b) => {
				expect(b.call("fix-T1-1").opts).toMatchObject({ base: sha("impl-T1"), gate: "unit-tests", task: "T1" });
				expect(b.call("fix-T1-1").prompt).toContain("FAIL parser.test.ts:12:3 expected 1");
				expect(b.integrations[0]!).toMatchObject({ source: { key: "fix-T1-1-0", commit: sha("fix-T1-1") }, opts: { message: "feat: parser", task: "T1" } });
			},
		},
		{
			name: "stops on repeated normalized failure",
			replies: { "impl-T1": failing("FAIL parser.test.ts:12:3 expected 1 (12ms) at 2026-10-25T10:00:00Z in 1a2b3c4d5e"), "fix-T1-1": failing("FAIL parser.test.ts:12:3 expected 1 (31ms) at 2026-10-25T10:04:12Z in 9f8e7d6c5b") },
			ids: ["impl-T1", "fix-T1-1"], integrated: [],
			expected: () => ({ status: "gate_failed", attempts: 1, failures: ["unit-tests"], note: expect.stringMatching(/same output twice/) }),
		},
		{
			name: "fixes up to maxAttempts cap", extra: { maxAttempts: 2 },
			replies: { "impl-T1": failing("FAIL a.test.ts:1:1"), "fix-T1-1": failing("FAIL a.test.ts:2:1"), "fix-T1-2": failing("FAIL a.test.ts:3:1") },
			ids: ["impl-T1", "fix-T1-1", "fix-T1-2"], integrated: [],
			expected: () => ({ status: "gate_failed", attempts: 2, failures: ["unit-tests"] }),
			check: (b) => expect(b.call("fix-T1-2").opts.base).toBe(sha("fix-T1-1")),
		},
		{
			name: "probes and integrates passing tests", extra: { probe: true }, replies: { "impl-T1": passing, "probe-T1": passing },
			ids: ["impl-T1", "probe-T1"], integrated: ["probe-T1-0"],
			expected: (b) => ({ task: "T1", status: "integrated", attempts: 0, probe: "ok", head: b.head }),
			check: (b) => {
				const p = b.call("probe-T1");
				expect(p.opts).toEqual({ id: "probe-T1", role: "tester", base: sha("impl-T1"), task: "T1", gate: "unit-tests" });
				expect(p.prompt).toContain(`git diff ${sha("impl-T1")}^ HEAD`);
				expect(p.prompt).toContain("The checks unit-tests run your tests");
				expect(p.prompt).toContain("Contract:\nAdd the parser.");
			},
		},
		{
			name: "integrates gated change when probe adds no tests", extra: { probe: true },
			replies: { "impl-T1": failing("FAIL a.test.ts:1:1"), "fix-T1-1": passing, "probe-T1": { status: "no_changes" } },
			ids: ["impl-T1", "fix-T1-1", "probe-T1"], integrated: ["fix-T1-1-0"],
			expected: (b) => ({ task: "T1", status: "integrated", attempts: 1, probe: "no_changes", head: b.head }),
			check: (b) => expect(b.call("probe-T1").opts.base).toBe(sha("fix-T1-1")),
		},
		{
			name: "fixes implementation on top of failing probe tests", extra: { probe: true },
			replies: { "impl-T1": passing, "probe-T1": failing("FAIL parser.test.ts:40:5 drops the last line"), "fix-T1-1": passing },
			ids: ["impl-T1", "probe-T1", "fix-T1-1"], integrated: ["fix-T1-1-0"],
			expected: (b) => ({ task: "T1", status: "integrated", attempts: 1, probe: "gate_failed", head: b.head }),
			check: (b) => {
				const fix = b.call("fix-T1-1");
				expect(fix.opts).toMatchObject({ base: sha("probe-T1"), gate: "unit-tests" });
				expect(fix.prompt).toContain("FAIL parser.test.ts:40:5 drops the last line");
				expect(fix.prompt).toContain(`A tester wrote tests for this task from its contract: \`git diff ${sha("impl-T1")} ${sha("probe-T1")}\``);
			},
		},
		{
			name: "reports failing probe tests when fixes run out", extra: { probe: true, maxAttempts: 1 },
			replies: { "impl-T1": passing, "probe-T1": failing("FAIL a.test.ts:1:1"), "fix-T1-1": failing("FAIL a.test.ts:2:1") },
			ids: ["impl-T1", "probe-T1", "fix-T1-1"], integrated: [],
			expected: () => ({ task: "T1", status: "gate_failed", attempts: 1, probe: "gate_failed", failures: ["unit-tests"] }),
		},
		{
			name: "stops when probe fix changes nothing", extra: { probe: true },
			replies: { "impl-T1": passing, "probe-T1": failing("FAIL a.test.ts:1:1"), "fix-T1-1": { status: "no_changes" } },
			integrated: [], expected: () => ({ task: "T1", status: "no_changes", attempts: 1, probe: "gate_failed", note: "the fix changed nothing" }),
		},
		{
			name: "does not integrate when probe fails", extra: { probe: true },
			replies: { "impl-T1": passing, "probe-T1": { status: "failed", error: { class: "timeout", message: "t" } } },
			integrated: [], expected: () => ({ status: "probe_failed", attempts: 0, probe: "failed", error: { class: "timeout" } }),
			check: (b) => expect(b.call("probe-T1").result.commit).toBeUndefined(),
		},
	])("$name", async ({ extra, replies, ids, integrated, expected, check: verify }) => {
		const bridge = new ScriptedBridge(replies);
		const value = await run("sequential", { ...args, ...extra }, bridge);
		if (ids) expect(bridge.ids()).toEqual(ids);
		expect(intKeys(bridge)).toEqual(integrated);
		expect(value).toMatchObject(expected(bridge));
		verify?.(bridge);
	});
});

describe("disjoint.js", () => {
	const task = (id: string) => ({ id, prompt: `Implement ${id}.`, owns: [`src/${id.toLowerCase()}/**`], gate: "unit-tests", message: `feat(${id}): implement` });
	const args = { tasks: [task("T1"), task("T2"), task("T3")] };

	it("integrates three disjoint tasks, resolves conflicts, reports unresolvable conflicts, and fixes failed gates", async () => {
		const b1 = new ScriptedBridge({ "impl-T1": passing, "impl-T2": passing, "impl-T3": passing });
		expect(await run("disjoint", args, b1)).toEqual({ head: b1.head, integrated: ["T1", "T2", "T3"], failed: [] });
		expect([...b1.ids()].sort()).toEqual(["impl-T1", "impl-T2", "impl-T3"]);
		expect(b1.call("impl-T2").prompt).toContain("edit only these paths: src/t2/**");
		expect(b1.integrations.map((c) => [(c.source as { key: string }).key, c.opts.message, c.opts.task])).toEqual([
			["impl-T1-0", "feat(T1): implement", "T1"], ["impl-T2-0", "feat(T2): implement", "T2"], ["impl-T3-0", "feat(T3): implement", "T3"],
		]);

		const b2 = new ScriptedBridge(
			{ "impl-T1": passing, "impl-T2": passing, "impl-T3": passing, "resolve-T2": { status: "ok", text: "Kept both sides.", checks: [check("unit-tests", true)] } },
			[{}, { status: "conflict", conflicts: ["src/shared/index.ts"] }],
		);
		expect(await run("disjoint", args, b2)).toEqual({ head: b2.head, integrated: ["T1", "T2", "T3"], failed: [] });
		const headAfterT1 = b2.integrations[0]!.result.head, resolver = b2.call("resolve-T2");
		expect(resolver.opts).toMatchObject({ role: "resolver", base: headAfterT1, task: "T2", gate: "unit-tests" });
		expect(resolver.prompt).toContain("- src/shared/index.ts");
		expect(resolver.prompt).toContain(sha("impl-T2"));
		expect(intKeys(b2)).toEqual(["impl-T1-0", "impl-T2-0", "resolve-T2-0", "impl-T3-0"]);
		expect(b2.integrations[2]!).toMatchObject({ source: { commit: sha("resolve-T2") }, from: headAfterT1 });

		const b3 = new ScriptedBridge(
			{ "impl-T1": passing, "impl-T2": passing, "impl-T3": passing, "resolve-T2": { status: "no_changes", text: "Both sides rewrite the same function; I cannot keep both." } },
			[{}, { status: "conflict", conflicts: ["src/shared/index.ts"] }],
		);
		expect(await run("disjoint", args, b3)).toEqual({
			head: b3.head, integrated: ["T1", "T3"],
			failed: [{ task: "T2", status: "conflict", conflicts: ["src/shared/index.ts"], resolver: "no_changes", note: "Both sides rewrite the same function; I cannot keep both." }],
		});
		expect(intKeys(b3)).toEqual(["impl-T1-0", "impl-T2-0", "impl-T3-0"]);

		const b4 = new ScriptedBridge({ "impl-T1": passing, "impl-T2": failing("FAIL b.test.ts:1:1"), "fix-T2-1": passing, "impl-T3": passing });
		expect(await run("disjoint", args, b4)).toMatchObject({ integrated: ["T1", "T2", "T3"], failed: [] });
		expect(b4.call("fix-T2-1").opts).toMatchObject({ base: sha("impl-T2"), task: "T2" });
		expect(intKeys(b4)).toEqual(["impl-T1-0", "fix-T2-1-0", "impl-T3-0"]);
	});
});

describe("explore.js & fake bridge step identity", () => {
	const args = { task: "T4", prompt: "Make the cache faster.", variants: 3, gate: "unit-tests", message: "perf: cache" };

	it("judges passing variants, skips judge for single survivor, handles no candidate, and falls back on judge failure", async () => {
		const b1 = new ScriptedBridge({ "variant-T4-1": failing("FAIL cache.test.ts:9:1"), "variant-T4-2": passing, "variant-T4-3": passing, "judge-T4": { status: "ok", data: { winner: 3, rationale: "smaller diff" } } });
		const v1 = await run("explore", args, b1);
		const judge = b1.call("judge-T4");
		expect(judge.opts).toMatchObject({ role: "explorer", schema: { properties: { winner: { enum: [2, 3] } } } });
		expect(judge.result.commit).toBeUndefined();
		expect(judge.prompt).toContain(sha("variant-T4-2"));
		expect(judge.prompt).toContain(sha("variant-T4-3"));
		expect(judge.prompt).not.toContain(sha("variant-T4-1"));
		expect(intKeys(b1)).toEqual(["variant-T4-3-0"]);
		expect(v1).toMatchObject({ task: "T4", status: "integrated", winner: 3, head: b1.head, rationale: "smaller diff", candidates: [{ variant: 1, status: "gate_failed" }, { variant: 2, status: "ok" }, { variant: 3, status: "ok" }] });

		const b2 = new ScriptedBridge({ "variant-T4-1": failing("x"), "variant-T4-2": { status: "failed", error: { class: "timeout", message: "t" } }, "variant-T4-3": passing });
		expect(await run("explore", args, b2)).toMatchObject({ status: "integrated", winner: 3 });
		expect(b2.ids()).not.toContain("judge-T4");
		expect(intKeys(b2)).toEqual(["variant-T4-3-0"]);

		const b3 = new ScriptedBridge({ "variant-T4-1": failing("a"), "variant-T4-2": failing("b"), "variant-T4-3": { status: "no_changes" } });
		expect(await run("explore", args, b3)).toEqual({ task: "T4", status: "no_candidate", candidates: [{ variant: 1, status: "gate_failed" }, { variant: 2, status: "gate_failed" }, { variant: 3, status: "no_changes" }] });
		expect(b3.integrations).toEqual([]);

		const b4 = new ScriptedBridge({ "variant-T4-1": passing, "variant-T4-2": passing, "variant-T4-3": passing, "judge-T4": { status: "failed", error: { class: "invalid_output", message: "x" } } });
		expect(await run("explore", { ...args, approaches: ["a", "b", "c"] }, b4)).toMatchObject({ status: "integrated", winner: 1 });
		expect(b4.call("variant-T4-2").prompt).toContain("Approach for this attempt: b");
		expect(intKeys(b4)).toEqual(["variant-T4-1-0"]);
	});

	it("rejects an explicit id reused with a different prompt", async () => {
		const bridge = new ScriptedBridge({ "impl-T1": passing });
		expect((await runTemplate("disjoint", { tasks: [{ id: "T1", prompt: "a", owns: ["a/**"] }] }, bridge)).status).toBe("completed");
		await bridge.agent("other prompt", { id: "impl-T1" }).catch(() => undefined);
		expect(bridge.violations).toEqual(["id impl-T1 reused with a different call"]);
	});
});
