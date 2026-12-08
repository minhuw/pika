import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { WORKFLOW_AGENT_CAP, WORKFLOW_ITEM_CAP, workflowConcurrency } from "../src/workflow/runtime.js";
import { fullWorkflowToolDescription as description } from "../src/workflow/tool-description.js";

const workerSource = readFileSync(fileURLToPath(new URL("../src/workflow/worker-source.ts", import.meta.url)), "utf8");

function stringArray(name: string): string[] {
	const match = workerSource.match(new RegExp(`const ${name} = \\[(.*?)\\];`, "s"));
	if (!match) throw new Error(`could not find ${name} in worker-source.ts`);
	return [...match[1].matchAll(/"(\w+)"/g)].map((m) => m[1]);
}

const AGENT_OPTIONS = stringArray("AGENT_OPTIONS");
const EFFORT_LEVELS = stringArray("EFFORT_LEVELS");
const RESUME_EXCLUSIONS = [
	...new Set([
		...[...workerSource.matchAll(/opts\.resume and opts\.(\w+) are mutually exclusive/g)].map((m) => m[1]),
		...(workerSource.includes("opts.gate cannot be combined with opts.resume") ? ["gate"] : []),
	]),
];

function documentedAgentOptions(): { keys: Set<string>; efforts: string[]; line: number }[] {
	const found: { keys: Set<string>; efforts: string[]; line: number }[] = [];
	for (const call of description.matchAll(/agent\(/g)) {
		const literal = description.slice(call.index, call.index + 400).match(/\},\s*\{([^{}]*)\}\)|,\s*\{([^{}]*)\}\)/);
		if (!literal) continue;
		const body = literal[1] ?? literal[2];
		found.push({
			keys: new Set([...body.matchAll(/(\w+)\s*:/g)].map((m) => m[1])),
			efforts: [...body.matchAll(/effort:\s*'(\w+)'/g)].map((m) => m[1]),
			line: description.slice(0, call.index).split("\n").length,
		});
	}
	return found;
}

describe("workflow tool description matches runtime contract", () => {
	it("documents exact agent() options, resume exclusions, and effort levels", () => {
		for (const option of AGENT_OPTIONS) expect(description, `agent() opts.${option} is undocumented`).toContain(option);
		const named = [...description.matchAll(/opts\.(\w+)/g)].map((m) => m[1]);
		expect([...new Set(named)].filter((name) => !AGENT_OPTIONS.includes(name))).toEqual([]);

		const resumeLine = description.match(/opts\.resume[^\n]*/)?.[0] ?? "";
		for (const excluded of RESUME_EXCLUSIONS) expect(resumeLine, `resume/${excluded} missing`).toContain(excluded);
		expect(RESUME_EXCLUSIONS.length).toBeGreaterThan(1);

		const listed = description.match(/reasoning effort for this agent call \(([^)]*)\)/)?.[1] ?? "";
		expect([...listed.matchAll(/'(\w+)'/g)].map((m) => m[1])).toEqual(EFFORT_LEVELS);
	});

	it("ships valid agent() examples with legal options, resume combinations, and efforts", () => {
		const examples = documentedAgentOptions();
		expect(examples.length).toBeGreaterThan(4);
		for (const { keys, efforts, line } of examples) {
			expect(
				[...keys].filter((k) => !AGENT_OPTIONS.includes(k)),
				`unknown option at line ${line}`,
			).toEqual([]);
			if (keys.has("resume"))
				expect(
					[...keys].filter((k) => RESUME_EXCLUSIONS.includes(k)),
					`illegal resume at line ${line}`,
				).toEqual([]);
			for (const effort of efforts) expect(EFFORT_LEVELS, `bad effort at line ${line}`).toContain(effort);
		}
	});

	it("quotes live caps, concurrency formula, typeList placeholder, and intact template examples", () => {
		expect(description).toContain(`capped at ${WORKFLOW_AGENT_CAP}`);
		expect(description).toContain(`at most ${WORKFLOW_ITEM_CAP} items`);
		expect(description).toContain("min(16, available CPUs - 2)");
		expect(workflowConcurrency(8)).toBe(6);
		expect(workflowConcurrency(64)).toBe(16);
		expect(description).toContain("{{typeList}}");
		expect(description).not.toContain("[object Object]");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder under test
		expect(description).toContain("${f.title}");
	});
});
