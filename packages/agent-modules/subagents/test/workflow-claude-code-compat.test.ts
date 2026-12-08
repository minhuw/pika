import { describe, expect, it } from "vitest";
import { runWorkflow, type WorkflowHost } from "../src/workflow/runtime.js";

const CC_SCRIPT = `export const meta = {
  name: 'review-changes',
  description: 'Review changed files across dimensions, verify each finding',
  phases: [{ title: 'Review' }, { title: 'Verify' }],
}
const FINDINGS_SCHEMA = { type: 'object', properties: { findings: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, file: { type: 'string' } }, required: ['title'] } } }, required: ['findings'] }
const VERDICT_SCHEMA = { type: 'object', properties: { isReal: { type: 'boolean' } }, required: ['isReal'] }
const DIMENSIONS = [{key: 'bugs', prompt: 'find bugs'}, {key: 'perf', prompt: 'find perf issues'}]
const results = await pipeline(
  DIMENSIONS,
  d => agent(d.prompt, {label: \`review:\${d.key}\`, phase: 'Review', schema: FINDINGS_SCHEMA}),
  review => parallel(review.findings.map(f => () =>
    agent(\`Adversarially verify: \${f.title}\`, {label: \`verify:\${f.file}\`, phase: 'Verify', schema: VERDICT_SCHEMA})
      .then(v => ({...f, verdict: v}))
  ))
)
const confirmed = results.flat().filter(Boolean).filter(f => f.verdict?.isReal)
return { confirmed: confirmed.length, total: results.flat().length }
`;

describe("Claude Code workflow compatibility", () => {
	it("runs the canonical review-changes example unchanged", async () => {
		const host: WorkflowHost = {
			async spawnAgent(req) {
				const text = req.label?.startsWith("verify:")
					? JSON.stringify({ isReal: req.label.includes("a.ts") })
					: JSON.stringify({
							findings: [
								{ title: "t1", file: "a.ts" },
								{ title: "t2", file: "b.ts" },
							],
						});
				return { ok: true, text, outputTokens: 10 };
			},
			abortAgent() {},
		};
		const result = await runWorkflow({ script: CC_SCRIPT, host });
		expect(result.error).toBeUndefined();
		expect(result).toMatchObject({ status: "completed", value: { confirmed: 2, total: 4 }, agentCount: 6 });
	});

	it("runs budget patterns and nested workflow() composition", async () => {
		const host: WorkflowHost = {
			async spawnAgent() {
				return { ok: true, text: "ok", outputTokens: 25 };
			},
			abortAgent() {},
			loadWorkflow: () => ({ ok: true, script: 'export const meta = { name: "sub", description: "d" };\nreturn args.n * 2;\n' }),
		};
		const budgetRes = await runWorkflow({
			script: [
				"export const meta = { name: 'b', description: 'd' };",
				"const found = [];",
				"while (budget.total && budget.remaining() > 50_000) { found.push(await agent('find')); }",
				"const FLEET = budget.total ? Math.floor(budget.total / 100_000) : 5;",
				"return JSON.stringify([found.length, FLEET, budget.spent()]);",
			].join("\n"),
			host,
		});
		expect(JSON.parse(budgetRes.value as string)).toEqual([0, 5, 0]);

		const nestedRes = await runWorkflow({
			script: "export const meta = { name: 'c', description: 'd' };\nreturn await workflow('sub', { n: 21 });",
			host,
		});
		expect(nestedRes.value).toBe(42);
	});
});
